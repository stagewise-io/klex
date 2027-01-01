import { context, type Span, trace } from '@opentelemetry/api';
import type { ModelMessage } from 'ai';

import type { ModelSelectionEntry } from '@/config';
import { isCheckpointHeader } from '@/session/chat/checkpoint';
import {
  COMPACTION_SUMMARY_MAX_CHARACTERS,
  CONTEXT_SUMMARY_KEY,
  createCompactionTranscriptView,
} from '@/session/chat/utils/history-view';
import { assembleInferenceInstructions } from '@/session/chat/utils/system-prompt';

import type { ExtendedUIMessage } from '../../message-types';
import { convertToModelMessagesExtended } from '../../utils/convert-to-model-messages';
import { startChildSpan } from '../../utils/tracing';
import { collectMedia } from '../content-adaptation/media-projection';
import type { GenerateTextResult } from '../extension-api';
import {
  type Extension,
  type ExtensionDeps,
  type ExtensionFactory,
  isDataPartOf,
  type StepCompleteEvent,
} from '../extension-api';
import compactionPrompt from './compaction-prompt.md';
import { summaryRejectionReason } from './summary-validation';

const COMPACTION_SYSTEM_PROMPT =
  assembleInferenceInstructions(compactionPrompt);

/**
 * Hard upper bound for the compaction threshold in tokens. The dynamic
 * threshold will never exceed this value regardless of model context sizes.
 */
export const MAX_COMPACTION_THRESHOLD = 100_000;

/**
 * Fraction of the model's max context size at which compaction triggers.
 * The threshold is 50% of the smallest context size among the models the
 * session generates with, fallbacks included.
 */
export const CONTEXT_SIZE_THRESHOLD_RATIO = 0.5;

/**
 * Fallback threshold used when no models are configured or context sizes
 * cannot be resolved. Also serves as the default in tests that don't
 * provide model context sizes.
 */
export const FALLBACK_COMPACTION_THRESHOLD = 10_000;

/**
 * Hysteresis margin for post-compaction re-triggering. After a
 * checkpoint was applied, the inputTokens of the first subsequent
 * step become the post-compaction baseline. The next compaction
 * only triggers when the latest step's inputTokens exceed this
 * baseline by at least this fraction (0.1 = 10% growth), preventing
 * repeated compaction of a context that is already compact but
 * still large. Both the absolute threshold AND this hysteresis
 * check must be satisfied to trigger.
 */
export const COMPACTION_HYSTERESIS_RATIO = 0.1;

/**
 * Share of the compaction threshold that the raw tail (messages kept
 * verbatim after the checkpoint) may occupy.
 */
export const RAW_TAIL_THRESHOLD_RATIO = 0.2;

/**
 * Share of the compaction threshold that the raw tail may occupy when it
 * is extended back to the latest substantive user input. Beyond this the
 * input is summarized with the rest, so a long autonomous run since the
 * last user message cannot keep the window above the context limit.
 */
export const PINNED_TAIL_THRESHOLD_RATIO = 0.5;

/**
 * Delay before threshold-triggered compaction may run again after a failed
 * attempt. Doubles with each consecutive failure up to
 * {@link COMPACTION_RETRY_MAX_DELAY_MS}; a committed checkpoint resets it.
 * Overflow-forced compaction ignores the delay because the turn cannot
 * continue without it.
 */
export const COMPACTION_RETRY_BASE_DELAY_MS = 30_000;

/** Upper bound for {@link COMPACTION_RETRY_BASE_DELAY_MS} backoff. */
export const COMPACTION_RETRY_MAX_DELAY_MS = 30 * 60_000;

/**
 * Failed overflow-forced compactions in a row after which older messages are
 * dropped behind a checkpoint without a new summary.
 */
export const OVERFLOW_FALLBACK_AFTER_FAILURES = 2;

/**
 * Smallest output limit for asking again after a summary was cut off. Some
 * providers report no token count, or leave thinking out of it, so twice the
 * reported tokens alone could be below the limit that was just reached.
 */
const MIN_CUT_OFF_RETRY_OUTPUT_TOKENS = 4_096;

/** The summary text of a checkpoint header, if it has one. */
function checkpointSummary(
  header: ExtendedUIMessage | undefined,
): string | null {
  for (const part of (header?.parts ?? []) as Array<{
    type: string;
    data?: unknown;
  }>) {
    if (
      isDataPartOf<typeof CONTEXT_SUMMARY_KEY, { summary?: unknown }>(
        CONTEXT_SUMMARY_KEY,
        part,
      ) &&
      typeof part.data.summary === 'string'
    )
      return part.data.summary;
  }
  return null;
}

/**
 * The parts of a child session's task message that compaction keeps
 * verbatim: its text and files. Data parts are session state, which their
 * own extensions carry.
 */
function isTaskContent(part: { type: string }): boolean {
  return part.type === 'text' || part.type === 'file';
}

/** Rough serialized-characters-per-token ratio for raw tail sizing. */
export const RAW_TAIL_CHARS_PER_TOKEN = 4;

/**
 * Token allowance for a file part referenced by URL. Its serialized size
 * is only the URL, but providers bill images and documents by content.
 */
export const RAW_TAIL_MEDIA_TOKENS = 1_500;

const MEDIA_TYPES = new Set([
  'file',
  'image',
  'media',
  'image-url',
  'file-url',
]);

/** Counts media referenced by URL anywhere in a part, including tool outputs. */
function countUrlMedia(value: unknown, depth = 0): number {
  if (depth > 20 || typeof value !== 'object' || value === null) return 0;
  if (Array.isArray(value))
    return value.reduce<number>(
      (sum, item) => sum + countUrlMedia(item, depth + 1),
      0,
    );
  const record = value as Record<string, unknown>;
  let count = 0;
  const url = record.url ?? record.image;
  if (
    typeof url === 'string' &&
    /^[a-z][a-z0-9+.-]*:/i.test(url) &&
    !/^data:/i.test(url) &&
    (typeof record.mediaType === 'string' ||
      (typeof record.type === 'string' && MEDIA_TYPES.has(record.type)))
  )
    count++;
  for (const child of Object.values(record))
    count += countUrlMedia(child, depth + 1);
  return count;
}

/**
 * Session bookkeeping stored in messages. The model never receives these
 * parts, so they must not use up the raw tail budget. The only text made from
 * them is a short notice about the newest `memoryLoadingStatus`, which is
 * rendered per request under the memory token budget.
 */
const BOOKKEEPING_PARTS: ReadonlySet<string> = new Set([
  'data-activeSkills',
  'data-mcpInvocations',
  'data-memoryLoadingStatus',
]);

function estimateMessageChars(message: ExtendedUIMessage): number {
  const parts = message.parts.filter(
    (part) => !BOOKKEEPING_PARTS.has(part.type),
  );
  return (
    JSON.stringify({ ...message, parts }).length +
    countUrlMedia(parts) * RAW_TAIL_MEDIA_TOKENS * RAW_TAIL_CHARS_PER_TOKEN
  );
}

/**
 * Picks the checkpoint anchor: the message right before the raw tail.
 *
 * The raw tail is the newest run of messages whose cumulative estimated
 * size stays within `maxTailChars`. It includes the last assistant onward
 * and, when the tail from it stays within `maxPinnedTailChars`, the latest
 * substantive user input whenever earlier raw messages can be summarized.
 * Otherwise, a non-empty suffix at a UI message boundary keeps tool calls
 * and their results together while freeing some space.
 * Returns `null` when fewer than two raw messages remain.
 */
export function selectCheckpointAnchor(
  window: readonly ExtendedUIMessage[],
  maxTailChars: number,
  maxPinnedTailChars = Number.POSITIVE_INFINITY,
): { anchorIndex: number } | null {
  const firstRawIndex = isCheckpointHeader(window[0]) ? 1 : 0;
  if (window.length - firstRawIndex < 2) return null;

  const lastAssistant = window.findLastIndex(
    (message, index) => index >= firstRawIndex && message.role === 'assistant',
  );
  // Minimal tail: the last assistant onward, else only the newest message.
  const minimalStart = Math.max(
    firstRawIndex + 1,
    lastAssistant !== -1 ? lastAssistant : window.length - 1,
  );

  // UI tool parts contain both call and result, so message boundaries are
  // atomic. Keep the initiating user input too, even for a long tool loop.
  // Metadata-only user messages (time, reminders, summaries) are not turns.
  const latestUser = window.findLastIndex(
    (message, index) =>
      index >= firstRawIndex &&
      message.role === 'user' &&
      message.parts.some(
        (part) =>
          part.type === 'file' ||
          part.type === 'data-context' ||
          (part.type === 'text' &&
            !/<(?:todo-reminder|resource|time|timezone)>/.test(part.text)),
      ),
  );
  // Both budgets measure suffixes. Stop serializing once neither can grow.
  let tailStart = minimalStart;
  let tailChars = 0;
  let pinUser = false;
  for (let i = window.length - 1; i >= firstRawIndex; i--) {
    tailChars += estimateMessageChars(window[i]!);
    if (i === latestUser) pinUser = tailChars <= maxPinnedTailChars;
    if (tailChars <= maxTailChars) tailStart = Math.min(tailStart, i);
    else if (
      latestUser < firstRawIndex ||
      i <= latestUser ||
      tailChars > maxPinnedTailChars
    )
      break;
  }
  if (tailStart === firstRawIndex) tailStart = minimalStart;
  // Defer if the active input is first: no raw anchor can preserve that turn.
  if (pinUser) tailStart = Math.min(tailStart, latestUser);

  const anchorIndex = tailStart - 1;
  if (anchorIndex < firstRawIndex) return null;
  return { anchorIndex };
}

class ContextCompactionExt implements Extension {
  /**
   * inputTokens from the most recent step — used as a proxy for
   * current context size. Unlike a cumulative sum (which grows
   * quadratically because each step's inputTokens includes the
   * full history), this reflects the actual context consumption at
   * the latest point in time.
   */
  private lastStepInputTokens = 0;

  /**
   * After a checkpoint was applied, the inputTokens of the first
   * subsequent step are captured as the post-compaction baseline.
   * The next compaction requires the latest step's inputTokens to
   * exceed this baseline by at least {@link COMPACTION_HYSTERESIS_RATIO},
   * preventing immediate re-compaction of an already-compact context.
   * Set to 0 before the first compaction or after a failed/skipped
   * compaction (no baseline → only the absolute threshold applies).
   */
  private postCompactionBaseline = 0;

  /**
   * Anchor of the last checkpoint this extension committed. While set,
   * {@link onStepComplete} waits for the window to start with a header
   * covering this anchor, captures inputTokens of that step as the
   * baseline, and clears it. Cleared without a baseline once core no
   * longer holds the checkpoint as pending but never applied it.
   */
  private awaitingCheckpointAnchor: string | null = null;

  private compacting = false;
  /** Set by the attempt in progress when no model produced a summary. */
  private attemptFailed = false;
  /** Failed overflow compactions since the last checkpoint commit. */
  private overflowFailures = 0;
  private consecutiveFailures = 0;
  /** Epoch ms before which threshold-triggered compaction stays paused. */
  private retryNotBefore = 0;
  private inFlight: Promise<void> | null = null;
  private lastLoggedThreshold: number | null = null;
  private latestSummary: string | null = null;

  constructor(private readonly deps: ExtensionDeps) {}

  /**
   * Computes the compaction threshold as the minimum of
   * {@link MAX_COMPACTION_THRESHOLD} and 50% of the smallest context size
   * among the models this session generates with, fallbacks included: the
   * window has to fit whichever of them a request is sent to. Falls back to
   * {@link FALLBACK_COMPACTION_THRESHOLD} when no model has a usable size.
   *
   * Session models and their resolved sizes can change between steps.
   */
  private getCompactionThreshold(): number {
    const modelIds = this.deps.getSessionModels();

    let contextSize = Infinity;
    // We take the lowest context size of all configured models as a base
    // for calculating the relative limit.
    for (const modelId of modelIds) {
      try {
        const ctxSize =
          this.deps.modelResolver.resolveModelInfo(modelId).contextSize;
        // A zero, negative or non-finite size says nothing about the window.
        if (Number.isFinite(ctxSize) && ctxSize > 0 && ctxSize < contextSize)
          contextSize = ctxSize;
      } catch {
        // Model resolution failed — skip this model.
      }
    }

    if (contextSize === Infinity) {
      this.lastLoggedThreshold = null;
      return FALLBACK_COMPACTION_THRESHOLD;
    }

    const dynamicThreshold = Math.floor(
      contextSize * CONTEXT_SIZE_THRESHOLD_RATIO,
    );
    const threshold = Math.min(dynamicThreshold, MAX_COMPACTION_THRESHOLD);
    if (threshold !== this.lastLoggedThreshold) {
      this.lastLoggedThreshold = threshold;
      this.deps.logger.info(
        {
          threshold,
          modelContextSize: contextSize,
          modelCount: modelIds.length,
          config: {
            maxTokenThreshold: MAX_COMPACTION_THRESHOLD,
            relativeThresholdRatio: CONTEXT_SIZE_THRESHOLD_RATIO,
          },
        },
        'Compaction threshold computed from model context sizes',
      );
    }
    return threshold;
  }

  introspect(): Record<string, unknown> {
    return {
      status: this.compacting ? 'compacting' : 'idle',
      latestSummary: this.latestSummary,
    };
  }

  /**
   * A child whose creator sets `firstMessageIsTask` is started for one task,
   * given as its first user message (the memory writer's request and source
   * material, a recall question). Summarizing that message would leave the
   * child working without it, so compaction keeps it verbatim:
   * {@link getCheckpointCarry} copies its content into every new checkpoint
   * header, and summaries cover only the work after it. A long-lived child
   * fed a stream of requests (memory retrieval) leaves the flag unset: its
   * first request is summarized like any other message.
   */
  private pinsTask(): boolean {
    const { kind, firstMessageIsTask } = this.deps.sessionContext;
    return kind === 'child' && firstMessageIsTask === true;
  }

  /** Index of the not-yet-compacted task message in `window`, or -1. */
  private taskIndex(window: readonly ExtendedUIMessage[]): number {
    const first = window[0];
    return this.pinsTask() &&
      first !== undefined &&
      !isCheckpointHeader(first) &&
      first.role === 'user'
      ? 0
      : -1;
  }

  /**
   * Keeps a child session's task in the new header. `dropped` starts with
   * the task message itself, or with the previous header that already
   * carries it.
   */
  getCheckpointCarry(
    dropped: readonly ExtendedUIMessage[],
  ): ExtendedUIMessage['parts'] {
    const first = dropped[0];
    if (!this.pinsTask() || first === undefined) return [];
    if (!isCheckpointHeader(first) && first.role !== 'user') return [];
    return first.parts.filter(isTaskContent);
  }

  /**
   * The covered messages a summary has to describe: the pinned task is
   * kept verbatim instead, both as a raw first message and as content
   * carried in a header.
   */
  private toSummarize(
    covered: readonly ExtendedUIMessage[],
    taskIndex: number,
  ): ExtendedUIMessage[] {
    if (!this.pinsTask()) return [...covered];
    return covered.flatMap((message, index) => {
      if (index === taskIndex) return [];
      if (!isCheckpointHeader(message)) return [message];
      return [
        { ...message, parts: message.parts.filter((p) => !isTaskContent(p)) },
      ];
    });
  }

  async onStepComplete(event: StepCompleteEvent): Promise<void> {
    // A rejected request reports no usage, so the threshold below can never
    // fire once the window no longer fits. The step awaits this hook, and
    // the turn applies the checkpoint at the boundary before its retry.
    if (event.contextOverflow) {
      await this.compactAfterOverflow();
      return;
    }
    if (event.generation === null) return;

    const inputTokens = event.generation.usage.inputTokens ?? 0;
    this.lastStepInputTokens = inputTokens;

    // The first step whose window starts with our checkpoint establishes
    // the post-compaction baseline: the measured context size after the
    // trim. The trigger check is skipped for this step because it IS the
    // baseline. Until the checkpoint is applied (core applies it at the
    // next step boundary), keep waiting.
    if (this.awaitingCheckpointAnchor !== null) {
      if (!this.windowCovers(this.awaitingCheckpointAnchor)) {
        const anchorId = this.awaitingCheckpointAnchor;
        if (!this.deps.checkpoints.isPending(anchorId)) {
          // Core dropped the checkpoint on re-validation (anchor rolled
          // back, tail removed, ...) or a newer one replaced it; re-arm
          // the trigger without a baseline.
          this.awaitingCheckpointAnchor = null;
          this.deps.logger.warn(
            { anchorId },
            'Committed checkpoint was not applied — re-arming compaction',
          );
          return;
        }
        this.deps.logger.debug(
          { inputTokens },
          'Awaiting baseline but checkpoint is not applied yet — deferring',
        );
        return;
      }
      this.postCompactionBaseline = inputTokens;
      this.awaitingCheckpointAnchor = null;
      this.deps.logger.info(
        { postCompactionBaseline: this.postCompactionBaseline },
        'Post-compaction baseline established from first step after checkpoint',
      );
      return;
    }

    // Trigger compaction only when BOTH conditions are met:
    //   1. inputTokens >= absolute threshold (50% of context window)
    //   2. inputTokens >= baseline * (1 + hysteresis) — at least 10%
    //      growth above the post-compaction baseline (if a baseline
    //      exists; before the first compaction, only condition 1
    //      applies since baseline is 0 → hysteresis threshold is 0).
    const threshold = this.getCompactionThreshold();
    const hysteresisThreshold =
      this.postCompactionBaseline > 0
        ? this.postCompactionBaseline * (1 + COMPACTION_HYSTERESIS_RATIO)
        : 0;

    if (
      !this.compacting &&
      this.lastStepInputTokens >= threshold &&
      this.lastStepInputTokens >= hysteresisThreshold
    ) {
      const retryInMs = this.retryNotBefore - Date.now();
      if (retryInMs > 0) {
        this.deps.logger.debug(
          {
            consecutiveFailures: this.consecutiveFailures,
            retryInMs,
          },
          'Compaction threshold exceeded — backing off after failures',
        );
        return;
      }
      this.deps.logger.info(
        {
          lastStepInputTokens: this.lastStepInputTokens,
          postCompactionBaseline: this.postCompactionBaseline,
          threshold,
          hysteresisThreshold,
        },
        'Context size threshold exceeded — triggering compaction',
      );
      void this.startCompaction('threshold');
    }
  }

  private async compactAfterOverflow(): Promise<void> {
    if (this.inFlight) await this.inFlight;
    const anchorId = this.awaitingCheckpointAnchor;
    if (anchorId !== null && this.deps.checkpoints.isPending(anchorId)) {
      this.deps.logger.info(
        { anchorId },
        'Context window exceeded — pending checkpoint applies before retry',
      );
      return;
    }
    this.deps.logger.warn(
      { historyLength: this.deps.getHistory().length },
      'Context window exceeded — forcing compaction',
    );
    await this.startCompaction('context-overflow');
    if (this.awaitingCheckpointAnchor !== null) {
      this.overflowFailures = 0;
      return;
    }
    if (this.attemptFailed) this.overflowFailures++;
    if (this.overflowFailures >= OVERFLOW_FALLBACK_AFTER_FAILURES)
      this.commitUnsummarizedCheckpoint();
  }

  /**
   * Last resort when the window no longer fits and no model can summarize
   * it: drop older messages behind a checkpoint that keeps the previous
   * summary and says what was lost. Without it every turn fails until an
   * operator intervenes.
   */
  private commitUnsummarizedCheckpoint(): void {
    const history = this.deps.getHistory();
    const thresholdChars =
      this.getCompactionThreshold() * RAW_TAIL_CHARS_PER_TOKEN;
    const selection = selectCheckpointAnchor(
      history,
      thresholdChars * RAW_TAIL_THRESHOLD_RATIO,
      thresholdChars * PINNED_TAIL_THRESHOLD_RATIO,
    );
    const anchorId = selection ? history[selection.anchorIndex]?.id : undefined;
    if (!selection || anchorId === undefined) return;
    const header = history[0];
    const hasHeader = isCheckpointHeader(header);
    // A pinned task is carried into the new header, so it is not lost.
    const dropped = this.toSummarize(
      history.slice(0, selection.anchorIndex + 1),
      this.taskIndex(history),
    ).filter((message) => !isCheckpointHeader(message)).length;
    if (dropped === 0) return;
    const note = `[${dropped} earlier messages were removed from context without a summary: the conversation no longer fit the model's context window and summarizing it failed ${this.overflowFailures} times in a row. Ask the user about anything that seems missing.]`;
    const summary = [hasHeader ? checkpointSummary(header) : null, note]
      .filter((part): part is string => !!part)
      .join('\n\n');
    const span = startChildSpan('context_compaction', {
      attributes: {
        'compaction.trigger': 'overflow-fallback',
        'compaction.overflowFailures': this.overflowFailures,
        'compaction.droppedMessages': dropped,
      },
    });
    try {
      const committed = this.commitCheckpoint(summary, anchorId, span);
      if (committed === null) return;
      this.awaitingCheckpointAnchor = committed;
      this.overflowFailures = 0;
      this.postCompactionBaseline = 0;
      this.deps.logger.warn(
        { anchorId, droppedMessages: dropped },
        'Compaction keeps failing on an overflowing window — dropped older messages without a summary',
      );
    } finally {
      span.end();
    }
  }

  private startCompaction(
    trigger: 'threshold' | 'context-overflow',
  ): Promise<void> {
    const run = this.runCompaction(trigger).finally(() => {
      if (this.inFlight === run) this.inFlight = null;
    });
    this.inFlight = run;
    return run;
  }

  /** True when the window header covers the given anchor. */
  private windowCovers(anchorId: string): boolean {
    const header = this.deps.getHistory()[0];
    if (!isCheckpointHeader(header)) return false;
    return (
      header?.parts.some(
        (part: { type: string; data?: unknown }) =>
          isDataPartOf<
            typeof CONTEXT_SUMMARY_KEY,
            { coversThroughMessageId?: string }
          >(CONTEXT_SUMMARY_KEY, part) &&
          part.data.coversThroughMessageId === anchorId,
      ) ?? false
    );
  }

  private async runCompaction(
    trigger: 'threshold' | 'context-overflow',
  ): Promise<void> {
    this.compacting = true;
    this.attemptFailed = false;

    let span: Span | null = null;
    let committedAnchor: string | null = null;
    try {
      const childSpan = startChildSpan('context_compaction', {
        attributes: {
          'compaction.trigger': trigger,
          'compaction.lastStepInputTokens': this.lastStepInputTokens,
          'compaction.postCompactionBaseline': this.postCompactionBaseline,
          'compaction.threshold': this.getCompactionThreshold(),
        },
      });
      span = childSpan;

      committedAnchor = await context.with(
        trace.setSpan(context.active(), childSpan),
        async () => this.runCompactionInner(childSpan),
      );
    } catch (error) {
      this.attemptFailed = true;
      this.deps.logger.error(
        { error },
        'Compaction failed with unexpected error',
      );
      span?.addEvent('compaction.error', { error: String(error) });
    } finally {
      this.compacting = false;
      this.recordAttemptOutcome(committedAnchor !== null, span);
      // On failure, skip, or rejection the baseline resets so the next
      // step can re-trigger without hysteresis. On success, the baseline
      // is measured once the checkpoint is applied.
      this.postCompactionBaseline = 0;
      this.awaitingCheckpointAnchor = committedAnchor;
      if (committedAnchor !== null) {
        span?.setAttribute('compaction.awaitingBaseline', true);
      }
      span?.end();
    }
  }

  private recordAttemptOutcome(committed: boolean, span: Span | null): void {
    if (committed) {
      this.overflowFailures = 0;
      this.consecutiveFailures = 0;
      this.retryNotBefore = 0;
      return;
    }
    if (!this.attemptFailed) return;
    this.consecutiveFailures++;
    const retryInMs = Math.min(
      COMPACTION_RETRY_BASE_DELAY_MS * 2 ** (this.consecutiveFailures - 1),
      COMPACTION_RETRY_MAX_DELAY_MS,
    );
    this.retryNotBefore = Date.now() + retryInMs;
    span?.setAttribute(
      'compaction.consecutiveFailures',
      this.consecutiveFailures,
    );
    span?.setAttribute('compaction.retryInMs', retryInMs);
    this.deps.logger.warn(
      { consecutiveFailures: this.consecutiveFailures, retryInMs },
      'Compaction failed — backing off before the next attempt',
    );
  }

  /** Returns the committed anchor ID, or `null` when nothing was committed. */
  private async runCompactionInner(span: Span): Promise<string | null> {
    let modelIds = this.deps.config.getModelSelection('compaction');

    // Tracks whether modelIds was already set to chat models because
    // no compaction models were configured. When true, the post-failure
    // chat-model fallback is skipped — retrying with the same models
    // that just failed would be a wasted API call.
    let usedChatFallback = false;

    if (modelIds.length === 0) {
      const chatModelIds = this.deps.config.getModelSelection('chat');
      if (chatModelIds.length === 0) {
        this.deps.logger.warn(
          'No compaction or chat models configured — skipping',
        );
        span.addEvent('compaction.skipped', { reason: 'no-models' });
        return null;
      }
      this.deps.logger.warn(
        'No compaction models configured — falling back to chat models',
      );
      span.addEvent('compaction.fallback_to_chat_models');
      modelIds = chatModelIds;
      usedChatFallback = true;
    }

    span.setAttribute('compaction.modelCount', modelIds.length);
    const history = this.deps.getHistory();
    span.setAttribute('compaction.historyLength', history.length);

    const thresholdChars =
      this.getCompactionThreshold() * RAW_TAIL_CHARS_PER_TOKEN;
    const selection = selectCheckpointAnchor(
      history,
      thresholdChars * RAW_TAIL_THRESHOLD_RATIO,
      thresholdChars * PINNED_TAIL_THRESHOLD_RATIO,
    );
    if (!selection) {
      this.deps.logger.info(
        { totalHistory: history.length },
        'No checkpoint anchor available — skipping compaction',
      );
      span.addEvent('compaction.skipped', { reason: 'no-anchor' });
      return null;
    }

    // The slice includes a previous header, so the transcript view starts
    // at its summary and the new summary covers everything up to the anchor.
    const slice = history.slice(0, selection.anchorIndex + 1);
    span.setAttribute('compaction.sliceLength', slice.length);
    span.setAttribute(
      'compaction.rawTailLength',
      history.length - slice.length,
    );

    const covered = this.toSummarize(slice, this.taskIndex(history));
    if (!covered.some((message) => !isCheckpointHeader(message))) {
      // Only the pinned task would leave the window, and the header would
      // carry it straight back: nothing to gain, so wait for more work.
      this.deps.logger.info(
        { totalHistory: history.length },
        'Only the pinned task is compactable — skipping compaction',
      );
      span.addEvent('compaction.skipped', { reason: 'only-pinned-task' });
      return null;
    }

    const transcript = createCompactionTranscriptView(
      this.deps.getDataPartTransformers?.(),
    ).render(covered).text;
    span.setAttribute('compaction.transcriptLength', transcript.length);

    const previousSummary = checkpointSummary(covered[0]);
    if (
      previousSummary !== null &&
      previousSummary.length > COMPACTION_SUMMARY_MAX_CHARACTERS
    ) {
      this.deps.logger.warn(
        {
          previousSummaryLength: previousSummary.length,
          limit: COMPACTION_SUMMARY_MAX_CHARACTERS,
        },
        'Previous summary is over the compaction cap; its middle is cut',
      );
      span.addEvent('compaction.previous_summary_cut', {
        'compaction.previousSummaryLength': previousSummary.length,
      });
    }

    if (transcript.trim().length === 0) {
      this.deps.logger.debug('Empty transcript — skipping compaction');
      span.addEvent('compaction.skipped', { reason: 'empty-transcript' });
      return null;
    }

    span.addEvent('compaction.transcript_ready', {
      'compaction.transcriptLength': transcript.length,
      'compaction.sliceLength': slice.length,
    });

    const anchorMessage = slice.at(-1);
    if (!anchorMessage) {
      throw new Error('Cannot record an empty compaction slice');
    }
    const anchorId = anchorMessage.id;
    span.setAttribute('compaction.lastSliceMessageId', anchorId);

    const media: ModelMessage[] = [];
    for (const message of covered) {
      const converted = await convertToModelMessagesExtended([message], {});
      const attachments = collectMedia(converted);
      if (attachments.length > 0)
        media.push({
          role: 'user',
          content: [
            {
              type: 'text',
              text: `Attachments from history message ${message.id}:`,
            },
            ...attachments,
          ],
        });
    }

    const validate = (result: GenerateTextResult): GenerateTextResult => {
      if (!result.success) return result;
      const reason =
        result.finishReason === 'length'
          ? 'cut-off'
          : summaryRejectionReason(result.text);
      if (!reason) return result;
      this.deps.logger.warn(
        { modelId: result.modelId, reason },
        'Compaction summary rejected',
      );
      span.addEvent('compaction.summary_rejected', { reason });
      return { success: false, failureReason: 'all-models-failed' };
    };
    const summarize = async (
      candidates: readonly ModelSelectionEntry[],
    ): Promise<GenerateTextResult> => {
      let result: GenerateTextResult = {
        success: false,
        failureReason: 'no-models',
      };
      for (const candidate of candidates) {
        try {
          const adapt = media.length
            ? (await import('../content-adaptation/content-adaptation'))
                .adaptContent
            : null;
          let messages = adapt
            ? await adapt(media, this.deps, {
                modelId: candidate.modelId,
                inputCapabilities:
                  this.deps.modelResolver.resolveModelInfo(candidate)
                    .inputCapabilities,
              })
            : undefined;
          const generate = async (
            attachments?: ModelMessage[],
          ): Promise<GenerateTextResult> => {
            const request = {
              modelIds: [candidate],
              system: COMPACTION_SYSTEM_PROMPT,
              ...(attachments
                ? {
                    messages: [
                      { role: 'user' as const, content: transcript },
                      ...attachments,
                    ],
                  }
                : { prompt: transcript }),
            };
            const first = await this.deps.generateText(request);
            if (!first.success || first.finishReason !== 'length') return first;
            // No limit was sent, so the provider applied its own. Ask once
            // more with a larger one.
            const maxOutputTokens = Math.max(
              (first.usage.outputTokens || 0) * 2,
              MIN_CUT_OFF_RETRY_OUTPUT_TOKENS,
            );
            span.addEvent('compaction.retry_with_larger_output_limit', {
              maxOutputTokens,
            });
            const second = await this.deps.generateText({
              ...request,
              maxOutputTokens,
            });
            // When the larger limit itself fails, the candidate's answer is
            // still the cut one: reporting the failure instead would read as
            // a problem with the attachments.
            return second.success || second.failureReason === 'aborted'
              ? second
              : first;
          };
          let generated = await generate(messages);
          if (!generated.success && generated.requestRejected && messages) {
            // A rejected request with attachments is most often unreadable
            // media; without the retry one bad image blocks compaction for good.
            span.addEvent('compaction.retry_without_media', {
              failureDetails: generated.failureDetails ?? '',
            });
            messages = undefined;
            generated = await generate();
          }
          result = validate(generated);
          const hasNativeMedia = messages?.some(
            (message) =>
              Array.isArray(message.content) &&
              message.content.some(
                (part) => part.type === 'file' || part.type === 'image',
              ),
          );
          if (
            !result.success &&
            (generated.success ||
              generated.failureReason === 'content-filter') &&
            adapt &&
            hasNativeMedia
          ) {
            // One bounded retry through the existing helper projection. Always
            // re-project originals; a refusal must never become source context.
            span.addEvent('compaction.retry_with_derived_media');
            const derived = await adapt(media, this.deps, {
              modelId: candidate.modelId,
              inputCapabilities: {},
            });
            result = validate(await generate(derived));
          }
          if (result.success || result.failureReason === 'aborted')
            return result;
        } catch (error) {
          if (error instanceof Error && error.cause === 'aborted')
            return { success: false, failureReason: 'aborted' };
          this.deps.logger.warn(
            { error },
            'Could not adapt compaction candidate',
          );
          result = { success: false, failureReason: 'all-models-failed' };
        }
      }
      return result;
    };
    const result = await summarize(modelIds);

    if (!result.success) {
      if (result.failureReason === 'aborted') return null;
      if (result.failureReason === 'content-filter') {
        this.deps.logger.warn(
          { failureDetails: result.failureDetails },
          'Compaction models returned content-filter — refusing to inject refusal text as summary',
        );
        span.addEvent('compaction.content_filter', {
          failureDetails: result.failureDetails ?? '',
        });
      }

      // All compaction models failed (or content-filtered) — try
      // chat models as a last resort, but only if we haven't already
      // fallen back to chat models above (no compaction models
      // configured). Retrying with the same chat models that just
      // failed would be a wasted call.
      if (!usedChatFallback) {
        const chatModelIds = this.deps.config.getModelSelection('chat');
        if (chatModelIds.length > 0) {
          this.deps.logger.warn(
            'All compaction models failed — falling back to chat models',
          );
          span.addEvent('compaction.fallback_to_chat_models_after_failure');
          const fallbackResult = await summarize(chatModelIds);

          if (!fallbackResult.success) {
            if (fallbackResult.failureReason === 'aborted') return null;
            if (fallbackResult.failureReason === 'content-filter') {
              this.deps.logger.warn(
                'Chat model fallback also returned content-filter — compaction aborted',
              );
            }
            this.attemptFailed = true;
            this.deps.logger.warn(
              {
                failureReason: fallbackResult.failureReason,
                failureDetails: fallbackResult.failureDetails,
              },
              'Compaction failed — no model produced a summary',
            );
            this.reportFailure(
              fallbackResult.failureReason,
              fallbackResult.failureDetails,
              true,
            );
            span.addEvent('compaction.failed', {
              reason: 'all-models-failed-including-chat',
              failureReason: fallbackResult.failureReason,
              failureDetails: fallbackResult.failureDetails ?? '',
            });
            return null;
          }

          return this.commitCheckpoint(fallbackResult.text, anchorId, span);
        }
      }

      this.attemptFailed = true;
      this.deps.logger.warn(
        {
          failureReason: result.failureReason,
          failureDetails: result.failureDetails,
        },
        'Compaction failed — no model produced a summary',
      );
      this.reportFailure(
        result.failureReason,
        result.failureDetails,
        usedChatFallback,
      );
      span.addEvent('compaction.failed', {
        reason: 'all-models-failed',
        failureReason: result.failureReason,
        failureDetails: result.failureDetails ?? '',
      });
      return null;
    }

    return this.commitCheckpoint(result.text, anchorId, span);
  }

  /** Shared by `reportFailure` and the resolve on a committed checkpoint. */
  private issueScope(): string {
    return `compaction:${this.deps.sessionContext.kind}:${this.deps.sessionContext.name}`;
  }

  /** Without a summary the window keeps growing until it overflows. */
  private reportFailure(
    failureReason: string,
    failureDetails: string | undefined,
    triedChatModels: boolean,
  ): void {
    this.deps.issues?.report({
      kind: 'compaction_failed',
      severity: 'degraded',
      component: 'context-compaction',
      scope: this.issueScope(),
      category: failureReason,
      detail: failureDetails ?? null,
      context: {
        sessionKind: this.deps.sessionContext.kind,
        sessionName: this.deps.sessionContext.name,
        triedChatModels,
      },
    });
  }

  /** Hands the summary to core; returns the anchor when it was accepted. */
  private commitCheckpoint(
    summary: string,
    anchorId: string,
    span: Span,
  ): string | null {
    const result = this.deps.checkpoints.commit({
      coversThroughMessageId: anchorId,
      summary,
    });

    if (result.status === 'rejected') {
      // Retried on the next threshold check with a fresh anchor.
      this.deps.logger.warn(
        { anchorId, reason: result.reason },
        'Checkpoint rejected — summary dropped',
      );
      span.addEvent('compaction.checkpoint_rejected', {
        reason: result.reason,
      });
      return null;
    }

    this.latestSummary = summary;
    this.deps.issues?.resolve(this.issueScope());
    span.setAttribute('compaction.summaryLength', summary.length);
    span.addEvent('compaction.checkpoint_committed');
    this.deps.logger.info(
      { summaryLength: summary.length, anchorId },
      'Compaction summary committed as checkpoint',
    );
    return anchorId;
  }
}

/**
 * Compacts long session histories while preserving durable conversational
 * context. The threshold follows the models of the session it runs in.
 */
export const createContextCompactionExt: ExtensionFactory = {
  identifier: 'io.stagewise/context-compaction',
  displayName: 'Context Compaction',
  create: (deps) => new ContextCompactionExt(deps),
};
