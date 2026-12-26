import type {
  FinishReason,
  FlexibleSchema,
  LanguageModelUsage,
  ModelMessage,
  ToolSet,
} from 'ai';

import type { ModuleLogger, RootLogger } from '@stagewise/logger';

import type { BotIssueReporter } from '@/bot-issues';
import type {
  Config,
  ModelId,
  ModelInputCapabilities,
  ModelSelectionEntry,
} from '@/config';
import type { Mcp } from '@/mcp';
import type { ProviderModelResolver } from '@/provider-registry';
import type {
  DataBlock,
  DataPartTransformer,
  HistoryBudget,
} from '@/session/chat/utils/history-view';
import type { ToolActivityListener } from '@/session/interaction/active-tool-calls';
import type {
  ChildSessionHandle,
  ChildSessionOptions,
  SessionContext,
} from '@/session/types';
import type { GenerationFailure } from '@/session-history/generation-health';
import type { SkillNamespaceHandle } from '@/skills';

import type { ChatSessionInbox } from '../inbox';
import type { ExtendedUIMessage } from '../message-types';

// ---------------------------------------------------------------------------
// Extension data part helpers
//
// Extensions define their own data part types locally — there is no central
// registry. These helpers provide compile-time safety for creating,
// identifying, and transforming extension-defined data parts without
// adding them to `CustomUIDataParts` in `message-types.ts`.
// ---------------------------------------------------------------------------

/**
 * Creates a type-safe `data-{type}` UI part for an extension-defined data
 * part type. The runtime shape is `{ type: 'data-{KEY}', data: DATA }`,
 * which the AI SDK recognises as a `DataUIPart`. Since the part type is
 * not in the central `CustomUIDataParts` map, a cast through `never` is
 * needed to satisfy `ExtendedUIMessage['parts'][number]`.
 *
 * @example
 * type SummaryPart = { summary: string };
 * const summaryMsg = createDataPart('context-summary', { summary: '...' });
 */
export function createDataPart<KEY extends string, DATA>(
  key: KEY,
  data: DATA,
): { type: `data-${KEY}`; data: DATA } {
  return { type: `data-${key}`, data } as { type: `data-${KEY}`; data: DATA };
}

/**
 * A type guard that narrows a message part to an extension-defined data
 * part. Use in `historyTransformer` or `onStepComplete` to inspect parts
 * by their `data-{key}` type string.
 *
 * @example
 * if (isDataPartOf('context-summary', part)) {
 *   part.data.summary  // string, type-safe
 * }
 */
export function isDataPartOf<KEY extends string, DATA>(
  key: KEY,
  part: { type: string },
): part is { type: `data-${KEY}`; data: DATA } {
  return part.type === `data-${key}`;
}

/** A typed presentation shared by live conversion and helper history views. */
export function blockPartTransformer<DATA>(
  project: (data: DATA, occurrence: number) => readonly DataBlock[],
  projectHistory?: (data: DATA, occurrence: number) => readonly DataBlock[],
): DataPartTransformer {
  const transform: DataPartTransformer = (data, occurrence = 0) =>
    project(data as DATA, occurrence);
  if (projectHistory)
    transform.history = (data, occurrence) =>
      projectHistory(data as DATA, occurrence);
  return transform;
}

/**
 * Maps data part type keys to their transformers. Keys are arbitrary
 * strings (e.g. `'context-summary'`) — not limited to `CustomUIDataParts`.
 */
export type DataPartTransformers = Record<string, DataPartTransformer>;

/**
 * Flags that an extension can set when transforming history, describing
 * what the transformation did. Merged across all extensions via OR semantics.
 */
export interface TransformationFlags {
  /** The history was compacted (e.g. summaries replaced older messages). */
  hasCompacted?: boolean;
}

/**
 * The result of a history transformation hook. Extensions can return either
 * the transformed history directly (shorthand) or an object containing the
 * history plus flags describing what the transformation did.
 */
export type HistoryProcessingResult =
  | ExtendedUIMessage[]
  | { history: ExtendedUIMessage[]; flags: TransformationFlags };

export type ContextProcessingResult =
  | ModelMessage[]
  | { history: ModelMessage[]; flags: TransformationFlags };

/**
 * Context prepared just in time for one imminent model-generation attempt.
 * It is provisional because returning it does not itself persist anything:
 * the step owns the synthetic message and decides whether to commit or roll it
 * back after the attempt.
 */
export interface ProvisionalStepContext {
  /**
   * Parts to expose to the imminent generation. Core combines parts from all
   * providers into one synthetic user message in canonical history before
   * cloning history for inference. It keeps that message only when generation
   * returns without generation failure, model fallback, or a fatal error.
   * Otherwise, including when later preparation or generation throws, core
   * removes the message by its generated ID. Returning an empty array does not
   * create or mutate a message.
   */
  parts: ExtendedUIMessage['parts'];
}

// ---------------------------------------------------------------------------
// Checkpoints
// ---------------------------------------------------------------------------

/** Request to replace the window up to an anchor with a summary header. */
export interface CheckpointCommitRequest {
  /**
   * Last message covered by the summary. It and everything before it leave
   * the window; at least one non-checkpoint message must follow it.
   */
  coversThroughMessageId: string;
  /** Summary of every covered message, including a previous header. */
  summary: string;
}

/**
 * Synchronous validation result. `pending` means core applies the checkpoint
 * at the next safe step boundary, where it is validated again; a newer
 * commit replaces an older pending one.
 */
export type CheckpointCommitResult =
  | { status: 'pending' }
  | { status: 'rejected'; reason: string };

/** Core API for checkpoint producers such as context compaction. */
export interface CheckpointApi {
  commit: (request: CheckpointCommitRequest) => CheckpointCommitResult;
  /**
   * True while a checkpoint for this anchor waits for a boundary. False
   * once core applied it, rejected it on re-validation, or a newer commit
   * replaced it.
   */
  isPending: (anchorId: string) => boolean;
}

/** Passed to {@link Extension.onCheckpointApplying} before a trim. */
export interface CheckpointApplyingEvent {
  /** IDs leaving the window, in window order (a previous header first). */
  droppedMessageIds: readonly string[];
  /** ID of the header that replaces them as `messages[0]`. */
  checkpointMessageId: string;
}

/** Passed to {@link Extension.onCheckpointApplied} after a committed trim. */
export interface CheckpointAppliedEvent {
  /** IDs that left the window, in window order. */
  droppedMessageIds: readonly string[];
  /** ID of the header that replaced them as `messages[0]`. */
  checkpointMessageId: string;
}

export interface CheckpointApplyingResult {
  /** Keep the checkpoint pending and retry at the next boundary. */
  defer?: boolean;
}

// ---------------------------------------------------------------------------
// Resolved model metadata
// ---------------------------------------------------------------------------

/**
 * Lightweight model metadata passed to extension transformers so they can
 * make model-aware decisions during history/context transformation.
 *
 * Contains only what extensions need — no provider credentials or endpoint
 * details are exposed.
 */
export interface ResolvedModel {
  /** Selected provider/model, for model-aware tools. Absent for realtime leases. */
  reference?: ModelSelectionEntry;
  /** Full model ID (e.g. `"remote:gpt-4o"`). */
  modelId: ModelId;
  /** Human-readable name from `knownModels`, if declared. */
  displayName?: string;
  /** Resolved context size in tokens (defaults to `DEFAULT_CONTEXT_SIZE`). */
  contextSize: number;
  /** Native input formats accepted by the selected model. */
  inputCapabilities: ModelInputCapabilities;
}

// ---------------------------------------------------------------------------
// Extension generation API
// ---------------------------------------------------------------------------

/**
 * Arguments for {@link ExtensionDeps.generateText}.
 *
 * Either `prompt` (single-turn) or `messages` (multi-turn) must be provided.
 * Both are passed through to the AI SDK's `generateText`.
 */
export interface GenerateTextArgs {
  /** Ordered models to try. Fallback stops once any tool execution begins. */
  modelIds: readonly ModelSelectionEntry[];
  /** System prompt. */
  system?: string;
  /** User prompt for single-turn generation. */
  prompt?: string;
  /** Multi-turn message history. */
  messages?: ModelMessage[];
  /** Tools available to the model during generation. */
  tools?: ToolSet;
  /**
   * Requests schema-constrained output. With tools, allows one tool step and
   * a final tool-free output step; without a schema, generation is single-step.
   */
  outputSchema?: FlexibleSchema<unknown>;
  /** Sampling temperature (provider-specific range, typically 0–2). */
  temperature?: number;
  /** Maximum number of tokens to generate. */
  maxOutputTokens?: number;
  /** Max retries per model (default 0 — the fallback list handles retries). */
  maxRetries?: number;
  /** Cancels generation and prevents further fallback model attempts. */
  abortSignal?: AbortSignal;
}

/**
 * Successful generation result.
 */
export interface GenerateTextSuccess {
  /** The generated text. */
  text: string;
  /** Validated structured output when an `outputSchema` was requested. */
  output?: unknown;
  /** The model ID that produced the output. */
  modelId: string;
  /** Token usage from the successful generation, including cache details. */
  usage: LanguageModelUsage;
  /** Why generation stopped; `length` means the output budget cut it off. */
  finishReason: FinishReason;
  /** Every model tried, in order, ending with the one that succeeded. */
  attempts?: readonly GenerateTextAttempt[];
}

/** One model tried during a generation with fallback. */
export interface GenerateTextAttempt {
  modelId: string;
  outcome: 'success' | 'failed' | 'content-filter' | 'aborted';
  durationMs: number;
}

/**
 * Structured failure reason — a literal so extensions can compare
 * without parsing free-form strings. Mirrors the AI SDK's `FinishReason`
 * approach of small enumerable values.
 */
export type GenerateTextFailureReason =
  /** No model IDs were provided. */
  | 'no-models'
  /** Every model in the fallback list threw an error. */
  | 'all-models-failed'
  /** The model returned a content-filter finish reason. */
  | 'content-filter'
  /** The caller's `abortSignal` fired. */
  | 'aborted'
  /** Catch-all for unexpected failures. */
  | 'other';

/**
 * Failed generation result, including caller cancellation or exhausted models.
 */
export interface GenerateTextFailure {
  /** Structured reason for the failure — comparable as a literal. */
  failureReason: GenerateTextFailureReason;
  /** Human-readable details (per-model error messages). */
  failureDetails?: string;
  /** Every model tried before the failure, in order. */
  attempts?: readonly GenerateTextAttempt[];
  /** The last model error, when one was thrown. */
  lastError?: unknown;
  /**
   * Every model rejected the request itself (an HTTP 4xx such as a
   * malformed image or an oversized input). Retrying the same input will
   * not help; a smaller or text-only input might.
   */
  requestRejected?: boolean;
}

/**
 * Discriminated union result of {@link ExtensionDeps.generateText}.
 */
export type GenerateTextResult =
  | ({ success: true } & GenerateTextSuccess)
  | ({ success: false } & GenerateTextFailure);

/** On-demand decision input. No conversation history is added implicitly. */
export interface MakeDecisionArgs {
  /** Trusted instructions describing the decision. */
  readonly prompt: string;
  /** Evidence/state to judge, treated as external data rather than instructions. */
  readonly context: string;
  /** Boolean, probability, rubric score, or enum questions. */
  readonly keys: InstinctClassificationKeys;
  /** Cancels resolution and all remaining fallback attempts. */
  readonly abortSignal?: AbortSignal;
  /** Overall deadline in milliseconds; defaults to the configured classifier timeout. */
  readonly timeoutMs?: number;
}

/** Validated decision answers, or an explicit non-success outcome. */
export type MakeDecisionResult = InstinctClassificationOutcome;

// ---------------------------------------------------------------------------
// Step event types
// ---------------------------------------------------------------------------

/**
 * Information about a single tool call that was dispatched during a step.
 * Extracted from the assistant message's tool UI parts after all tool
 * executions have settled.
 */
export interface ToolCallInfo {
  toolCallId: string;
  toolName: string;
  input: unknown;
  state: 'output-available' | 'output-error' | 'output-denied';
  /** Present when `state` is `'output-available'`. */
  output?: unknown;
  /** Present when `state` is `'output-error'`. */
  errorText?: string;
}

/**
 * Metadata about the model generation that occurred during a step.
 * `null` when no generation happened (skipped step, fatal error, or
 * all generation attempts exhausted without usable output).
 */
export interface GenerationInfo {
  /** The model ID that produced the output. */
  modelId: string;
  /** The finish reason reported by the model. */
  finishReason: FinishReason;
  /** Full token usage from the provider, including cache/reasoning details. */
  usage: LanguageModelUsage;
}

/**
 * A comprehensive event describing everything that happened during a step.
 *
 * Extensions receive a structured clone of this object in
 * {@link Extension.onStepComplete}. The event is guaranteed to fire on
 * every step completion — whether the step was skipped, produced a
 * successful generation, salvaged partial output, or failed.
 */
export interface StepCompleteEvent {
  /** True if the turn should run another step after this one. */
  shouldContinue: boolean;
  /** True if the turn must inject a "Continue." message before the next step. */
  forceNextStep: boolean;
  /**
   * True if the step failed with a fatal (non-recoverable) error, e.g.
   * an invalid prompt or a failed transformer extension. The session
   * should be terminated rather than retried.
   */
  fatalError: boolean;
  /** Human-readable reason for the fatal error, if fatalError is true. */
  fatalErrorReason: string | null;
  /**
   * True if generation was attempted but all retries were exhausted
   * without producing any usable output.
   */
  generationFailed: boolean;
  generationFailure?: GenerationFailure | null;
  /**
   * Generation metadata — null when no generation happened (skipped step,
   * fatal error, or all attempts exhausted).
   */
  generation: GenerationInfo | null;
  /** Tool calls dispatched and settled during this step — empty when no generation. */
  toolCalls: ToolCallInfo[];
  /**
   * True when the generation runner detected a model error (no content)
   * and advanced the fallback manager. The turn should create a new step
   * that re-fetches the model and re-runs the transformation pipeline,
   * since transformations are bound to specific model capabilities.
   */
  modelFallbackOccurred: boolean;
  /**
   * True when the fallback happened because the model stopped cleanly
   * without output where an empty stop is not allowed. Re-sending the same
   * input tends to get the same answer, so the turn retries only once.
   */
  unexpectedEmptyStop?: boolean;
  /**
   * True when the provider rejected the request (4xx other than 401,
   * 403, 408, and 429), including rejections after partial content was
   * salvaged. No model fallback was performed. Extensions may drop
   * request content they injected so the next step can succeed.
   */
  requestRejected: boolean;
  /**
   * True when the provider reported that the request exceeded the model's
   * context window. Context compaction compacts before the turn retries.
   */
  contextOverflow?: boolean;
  /**
   * Summary of the step's instinct phase. Absent when instinct did not
   * run (skipped step, no participating extension, or instinct disabled).
   */
  instinct?: InstinctSummary;
  /**
   * True when cancellation interrupted instinct or subsequent preparation
   * before generation. Such an attempt is not a successful generation.
   */
  instinctAborted?: boolean;
}

// ---------------------------------------------------------------------------
// Step instinct & shared classification
// See ../architecture.md#instinct-subsystem for the lifecycle and an example.
// ---------------------------------------------------------------------------

/**
 * ID-set delta since this session's last committed instinct. Detects inserts
 * anywhere in history, not edits to existing IDs. Interrupted runs preserve
 * the baseline for retry; committed instinct parts appear in the next delta.
 */
export interface InstinctHistoryDelta {
  /** Messages whose IDs were not in the previous instinct snapshot, in history order. */
  readonly added: readonly ExtendedUIMessage[];
  /** IDs present in the previous snapshot but gone now (compaction, rollback). */
  readonly removedIds: readonly string[];
  /** True on the first instinct of the session: `added` is then the full history. */
  readonly initial: boolean;
}

/**
 * Input for both instinct hooks. Built once per step; every extension
 * receives its own structured clone.
 */
export interface InstinctInput {
  /** Snapshot of canonical history at the start of instinct. */
  readonly history: readonly ExtendedUIMessage[];
  readonly delta: InstinctHistoryDelta;
}

/**
 * Fixed-vocabulary answer descriptor; free-form model text is not accepted.
 */
export type InstinctClassificationKey =
  | { readonly type: 'boolean'; readonly description: string }
  | { readonly type: 'predicate'; readonly description: string }
  | {
      readonly type: 'score';
      readonly description: string;
      /** Ordered rubric, lowest to highest. Answer is the probability-weighted index. */
      readonly levels: readonly [
        { readonly label: string; readonly description: string },
        { readonly label: string; readonly description: string },
        ...{ readonly label: string; readonly description: string }[],
      ];
    }
  | {
      readonly type: 'enum';
      readonly values: readonly [string, ...string[]];
      readonly description: string;
      /** Optional instructions for declared values only (1..500 characters each). */
      readonly valueDescriptions?: Readonly<Record<string, string>>;
    };

export type InstinctClassificationKeys = Readonly<
  Record<string, InstinctClassificationKey>
>;

/**
 * Valid requests share a bounded batch using `modelSelection.instincts`.
 * Extensions describe classifications, not inference APIs. Core owns ordered
 * generation/evaluation attempts and bounded conversation history. Evaluation
 * normalizes P(true) > 0.5 (ties are false) and requires complete results;
 * generation requests the same probabilities and weighted scores, and can
 * recover individual validated extension slices from partial JSON. Explicit
 * predicate keys expose P(true); score keys expose the weighted rubric index.
 * No valid requests means no call. An empty Instincts model list defaults to
 * the ordered Chat models via generation; with neither list available,
 * classification yields `unavailable`.
 */
export interface InstinctClassificationRequest<
  K extends InstinctClassificationKeys = InstinctClassificationKeys,
> {
  /**
   * Trusted, extension-authored instructions (1–4,000 characters).
   * Must not contain conversation data or changing state.
   */
  readonly prompt: string;
  /**
   * 1..16 keys. Key names must match `/^[A-Za-z][A-Za-z0-9_]{0,63}$/`. Core
   * namespaces them under the extension identifier; all keys are required
   * in the answer. Enum keys allow up to 32 unique values of 1..64 characters.
   * Descriptions are non-empty and bounded to 500 characters.
   */
  readonly keys: K;
  /**
   * Current extension state, framed as external data and capped by
   * `instinct.contextCharacterCap`. Used only for this call, never stored
   * in canonical history.
   */
  readonly context?: string;
}

/** Legacy booleans stay boolean; predicates and scores expose numeric judgments. */
export type InstinctClassificationAnswers<
  K extends InstinctClassificationKeys,
> = {
  -readonly [P in keyof K]: K[P] extends {
    type: 'enum';
    values: readonly (infer V)[];
  }
    ? V
    : K[P] extends { type: 'predicate' | 'score' }
      ? number
      : boolean;
};

/**
 * The classification outcome one extension receives. `answers` holds only
 * that extension's own validated slice. Other slices can succeed even if
 * this one fails validation. `unavailable` means no usable configured model;
 * `failed` includes provider errors and invalid answers. Extensions decide
 * whether to skip preparation or use a conservative fallback on non-ok results.
 */
export type InstinctClassificationOutcome =
  | {
      readonly status: 'ok';
      readonly answers: Readonly<Record<string, boolean | string | number>>;
      readonly modelId: string;
      /** Genuine provider probabilities for this extension only; not calibration claims. */
      readonly evaluation?: Readonly<
        Record<
          string,
          | { readonly probability: number }
          | { readonly probabilities: Readonly<Record<string, number>> }
        >
      >;
    }
  | {
      readonly status: 'unavailable' | 'failed' | 'timeout' | 'aborted';
      readonly reason?: string;
    };

/**
 * Transactional staging for step context. Operations are buffered per
 * extension and applied by core in one synchronous commit after all
 * reactions settle. Each buffer seals immediately when its own reaction
 * settles; later writes throw even while another reaction is still running.
 * Rejected/timed-out reactions lose their entire buffer. Step cancellation
 * drops every buffer. This transaction covers staged context only, not an
 * extension's own state changes or external side effects.
 */
export interface StepEffortRecommendation {
  readonly intent: 'low' | 'medium' | 'high';
  readonly mode: 'shadow' | 'automatic';
  readonly reason: string;
  /** Bounded, non-sensitive policy diagnostics for step traces. */
  readonly diagnostics?: {
    readonly desired: 'low' | 'medium' | 'high';
    readonly previous: 'low' | 'medium' | 'high';
    readonly objectiveReset: boolean;
    readonly lowerProgress: number;
    readonly resolutionSeen: boolean;
    readonly classificationAvailable: boolean;
    readonly demand?: number;
    readonly failing?: boolean;
    readonly consequential?: boolean;
    readonly missingEvidence?: boolean;
    readonly resolved?: boolean;
    readonly progress?: boolean;
  };
}

export interface InstinctPreparation {
  /** Reserved to the default-session effort extension; transactional, never prompt content. */
  setEffort(recommendation: StepEffortRecommendation): void;
  /**
   * Committed to canonical history at instinct commit as one message per
   * extension, in factory order. Survives generation failure. Only
   * extension-owned `data-*` parts with a registered `blockPartTransformer`
   * are allowed, so compaction, observation and writers can recognise them.
   */
  appendPersistent(parts: ExtendedUIMessage['parts']): void;
  /**
   * Merged into the step's provisional context message; kept only when
   * generation succeeds without fallback (same rules as
   * {@link Extension.getProvisionalStepContext}).
   */
  appendProvisional(parts: ExtendedUIMessage['parts']): void;
  /** Visible to this step's inference clone only; never enters canonical history. */
  appendEphemeral(parts: ExtendedUIMessage['parts']): void;
}

export interface InstinctContext extends InstinctInput {
  /** `null` when this extension supplied no valid classification request this step. */
  readonly classification: InstinctClassificationOutcome | null;
  /** Aborts on critical inbox input, lease quiesce, session close, or the deadline. */
  readonly signal: AbortSignal;
  /**
   * Shared instinct deadline in epoch milliseconds, including time already
   * spent classifying. Work still pending at this deadline loses its buffer;
   * preparations from reactions that already completed successfully are kept.
   */
  readonly deadline: number;
  /** Stage this step's context; do not write to the history snapshot or detach writers. */
  readonly prepare: InstinctPreparation;
}

export type InstinctReactionStatus = 'ok' | 'timeout' | 'failed' | 'aborted';

export interface InstinctSummary {
  readonly durationMs: number;
  /** `skipped` when no extension requested classification (no model call). */
  readonly classifierStatus:
    | InstinctClassificationOutcome['status']
    | 'skipped';
  readonly reactions: readonly {
    readonly extensionIdentifier: string;
    readonly status: InstinctReactionStatus;
    readonly persistentPartCount: number;
    readonly provisionalPartCount: number;
    readonly ephemeralPartCount: number;
  }[];
}

/**
 * Preserves literal key types for {@link readInstinctClassification}.
 * Does not validate or freeze the request; core validates each returned request.
 */
export function defineInstinctClassification<
  const K extends InstinctClassificationKeys,
>(request: InstinctClassificationRequest<K>): InstinctClassificationRequest<K> {
  return request;
}

/**
 * Reads this extension's answers with types derived from the request.
 * Returns `null` unless the outcome is `ok`. Pass the same key descriptors
 * returned for this step; the request is a type witness, not a runtime lookup
 * or validator. Core has already validated the extension's answer slice.
 */
export function readInstinctClassification<
  K extends InstinctClassificationKeys,
>(
  ctx: Pick<InstinctContext, 'classification'>,
  _request: InstinctClassificationRequest<K>,
): InstinctClassificationAnswers<K> | null {
  if (ctx.classification?.status !== 'ok') return null;
  return ctx.classification.answers as InstinctClassificationAnswers<K>;
}

export interface HistoryTransformOptions {
  purpose: 'inference' | 'transcript' | 'realtime-update';
  signal?: AbortSignal;
}

/** Presentation preparation preserves message IDs, order, and part positions.
 * It must not run inference-only transformations or helper-model generation.
 * Recovery tools are scoped to the selected message IDs of this preparation.
 */
export interface PreparedHistoryPresentation {
  history: ExtendedUIMessage[];
  recoveryTools?: (messageIds: ReadonlySet<string>) => ToolSet;
}

export interface Extension {
  /**
   * Checked before step-start hooks, history repair, or inference. Returning
   * false skips the step without retrying or automatically removing history.
   * A hook may explicitly remove canonical messages (e.g. missing-soul cleanup).
   * All hooks run in factory order, even after another hook returns false.
   */
  shouldRunStep?: (history: ExtendedUIMessage[]) => boolean;

  /**
   * Called once when the session starts, before the first step.
   * Extensions use this to initialize owned resources (e.g. starting
   * a worker, opening a connection).
   *
   * Hooks are called sequentially in factory order. If a hook throws,
   * startup aborts immediately and the error propagates to the caller.
   */
  onStart?: () => Promise<void>;

  /**
   * Called once when the session closes, after the last step completes.
   * Extensions use this to release owned resources (e.g. stopping a
   * worker, closing a connection).
   *
   * Hooks are called sequentially in reverse factory order (LIFO).
   * Errors are caught and logged per-extension — cleanup is best-effort
   * and one extension's failure does not prevent others from closing.
   */
  onClose?: () => Promise<void>;

  /** True session idle: no queued/unconsumed input or pending retry. Not a step boundary or lane lease. Must be synchronous. */
  onIdle?: (
    history: readonly ExtendedUIMessage[],
  ) => void | ExtendedUIMessage['parts'];

  /**
   * Returns the tools this extension provides to the LLM for the given
   * model.
   *
   * Called once per step, after the model has been resolved, so that
   * extensions can make model-aware decisions about which tools to
   * expose. The returned `ToolSet` is merged with tools from all other
   * extensions and passed to the generation runner. Tool names must be
   * unique across all extensions — a duplicate throws at collection
   * time.
   *
   * The {@link ResolvedModel} parameter gives extensions access to the
   * active model's ID, context size, and input capabilities. Extensions
   * that always expose the same tools can ignore the parameter.
   */
  getTools?: (model: ResolvedModel) => ToolSet;

  /**
   * Returns a string that this extension contributes to the system
   * prompt. Called once per step, at the beginning of the step, for
   * every extension that defines the method. Parts are collected in
   * factory order and appended to the base system prompt (separated by
   * blank lines) before generation.
   *
   * Extensions that don't need to inject system prompt content can
   * omit this method.
   */
  getSystemPromptPart?: () => string;

  /**
   * Awaited in parallel before history repair and the step decision.
   * Lifecycle notification only; use context hooks to affect inference.
   * Errors are logged per extension without breaking the step.
   */
  onStepStart?: () => void | Promise<void>;

  /**
   * @deprecated Disabled: automatic instinct hooks are not invoked. Use `makeDecision`.
   * Synchronously requests classification for an executable step, or returns
   * `null` to opt out. Must be cheap: no I/O or model calls. Throws and
   * invalid requests are treated as `null`. See {@link InstinctClassificationRequest}
   * for prompt/state separation and limits.
   */
  getInstinctClassificationRequest?: (
    input: InstinctInput,
  ) => InstinctClassificationRequest | null;

  /**
   * @deprecated Disabled: automatic instinct hooks are not invoked.
   * Runs in parallel whether or not this extension requested classification.
   * Main generation waits for reactions within the remaining shared
   * `instinct.timeoutMs` budget after classification.
   *
   * Pass `ctx.signal` to I/O; avoid blocking the event loop. Stage context
   * through `ctx.prepare` and await all writes before returning. See
   * {@link InstinctPreparation} for sealing, rollback and retention rules.
   * Core stops waiting on cancellation but cannot undo external side effects.
   * Background results must use normal inbox delivery with their own
   * cancellation and deduplication policy.
   */
  onInstinct?: (ctx: InstinctContext) => void | Promise<void>;

  /**
   * Produces context just in time for one imminent model-generation attempt.
   * Called after the step is known to be executable and its model is resolved,
   * but before canonical history is copied for inference.
   *
   * Each provider receives an isolated clone of the same canonical history.
   * Providers run sequentially in factory order, and core combines all returned
   * parts into one synthetic user message. A provider failure aborts collection
   * before that message is appended, so canonical history is not partially
   * mutated.
   *
   * The message is provisional, not immediately persistent. The step appends it
   * before history transformation and conversion so the imminent generation can
   * consume it. Afterward, the step commits it by leaving it in canonical
   * history only when generation returns without generation failure, model
   * fallback, or a fatal error. On those outcomes, or if later preparation or
   * generation throws, the step rolls it back by its generated message ID.
   * Returning no parts causes no history mutation.
   */
  getProvisionalStepContext?: (
    history: readonly ExtendedUIMessage[],
    model: ResolvedModel,
  ) => ProvisionalStepContext | Promise<ProvisionalStepContext>;

  /** Synchronous state commit after annotation validation and history acceptance. Must not throw. */
  onHistoryAnnotationsCommitted?: (
    parts: ExtendedUIMessage['parts'],
  ) => undefined;

  /** Stage extension-owned data annotations on the latest canonical message.
   * Core validates ownership and commits only if the captured window is unchanged.
   */
  prepareHistoryAnnotations?: (
    history: readonly ExtendedUIMessage[],
    model: ResolvedModel,
    signal?: AbortSignal,
  ) => Promise<ExtendedUIMessage['parts']>;

  /**
   * Transforms the UI message history before it is converted to model
   * messages. Extensions are called in order; each receives the output
   * of the previous one. Flags from all extensions are merged (OR
   * semantics).
   *
   * If a transformer throws, the error is caught, logged with the
   * extension identifier, and re-thrown — the step aborts immediately
   * and no subsequent transformers run.
   */
  historyTransformer?: (
    history: ExtendedUIMessage[],
    model: ResolvedModel,
    options?: HistoryTransformOptions,
  ) => HistoryProcessingResult | Promise<HistoryProcessingResult>;

  /**
   * Transforms the model messages after conversion from UI messages.
   * Extensions are called in order; each receives the output of the
   * previous one. Flags from all extensions are merged (OR semantics).
   *
   * If a transformer throws, the error is caught, logged with the
   * extension identifier, and re-thrown — the step aborts immediately
   * and no subsequent transformers run.
   */
  contextTransformer?: (
    history: ModelMessage[],
    model: ResolvedModel,
  ) => ContextProcessingResult | Promise<ContextProcessingResult>;

  /**
   * Called after each step completes — whether the step was skipped,
   * produced a successful generation, salvaged partial output, or
   * failed. Receives a structured clone of the full
   * {@link StepCompleteEvent}.
   *
   * This is a fire-and-observe lifecycle notification — it cannot
   * influence control flow. All extensions' hooks are called in
   * parallel via `Promise.allSettled`. The step waits for all hooks
   * to settle before returning. Errors from individual hooks are
   * caught and logged — one extension's hook failure does not break
   * the step.
   */
  onStepComplete?: (event: StepCompleteEvent) => void | Promise<void>;

  /**
   * Returns data parts that represent this extension's latest state within
   * `dropped` (the messages about to leave the window, a previous checkpoint
   * header first). Core appends them to the new checkpoint header, so state
   * lookups over the window keep finding them after the trim.
   *
   * Called sequentially in factory order with a structured clone. A throw
   * aborts this apply; the checkpoint stays pending for the next boundary.
   */
  getCheckpointCarry?: (
    dropped: readonly ExtendedUIMessage[],
  ) => ExtendedUIMessage['parts'] | Promise<ExtendedUIMessage['parts']>;

  /**
   * Called after carry collection and before the header is persisted and
   * the window is trimmed. Use it to flush work that still reads the
   * dropped messages or to re-point cursors to `checkpointMessageId`.
   *
   * Hooks run sequentially in factory order. Returning `{ defer: true }`
   * (or throwing) keeps the checkpoint pending; after
   * `MAX_CHECKPOINT_DEFERRALS` consecutive deferrals core applies anyway.
   */
  onCheckpointApplying?: (
    event: CheckpointApplyingEvent,
  ) =>
    | CheckpointApplyingResult
    | undefined
    | Promise<CheckpointApplyingResult | undefined>;

  /**
   * Called once the checkpoint is durable and the window is trimmed. Unlike
   * `onCheckpointApplying`, it never fires for deferred, changed, rejected
   * or abandoned attempts. Must not block; failures are logged and ignored.
   */
  onCheckpointApplied?: (event: CheckpointAppliedEvent) => void | Promise<void>;

  /** Explicit opt-in for helper/live presentation, separate from inference transforms. */
  prepareHistoryPresentation?: (
    history: ExtendedUIMessage[],
    signal?: AbortSignal,
  ) => Promise<PreparedHistoryPresentation>;

  dataPartTransformers?: DataPartTransformers;

  /**
   * Optionally return a JSON-serializable state object describing the
   * extension's current internal state. Exposed via the admin API at
   * `GET /v1/introspect/sessions/:sessionId/extensions/:extensionId`.
   *
   * If not implemented, the introspection endpoint returns `null` for
   * this extension's node.
   */
  introspect?: () => Record<string, unknown> | Promise<Record<string, unknown>>;
}

export interface ExtensionDeps {
  /**
   * @returns A copy of the current window. The window is bounded: once a
   * checkpoint was applied, `messages[0]` is its header and older messages
   * are only in the durable log.
   */
  getHistory: () => ExtendedUIMessage[];
  /** Shared projections for history consumers; resolved after extension initialization. */
  getDataPartTransformers?: () => DataPartTransformers;
  /** Selects and renders child context together with its scoped recovery tools. */
  prepareChildContext?: (
    history: readonly ExtendedUIMessage[],
    budget: HistoryBudget,
    signal?: AbortSignal,
  ) => Promise<{ text: string; tools: ToolSet }>;

  /** Core checkpoint API; see {@link CheckpointApi}. */
  checkpoints: CheckpointApi;

  /**
   * Inserts a message into the session history immediately after the
   * message whose ID matches `afterMessageId`.
   *
   * Unlike {@link SessionInbox.sendMessage}, whose timing depends on
   * urgency (Critical/Default append immediately or after the current
   * step; Deferrable buffers until the next turn), this mutates the
   * live history array directly. The inserted message is visible to
   * the next step's history preprocessing.
   *
   * @returns `true` if the message was found and the insert succeeded,
   *          `false` if no message with the given ID exists.
   */
  insertMessageAfter: (
    afterMessageId: string,
    message: ExtendedUIMessage,
  ) => boolean;

  /**
   * Access to the session inbox, allowing you to send context events or
   * native messages into the session.
   */
  inbox: ChatSessionInbox;

  /**
   * Access to the application config — model selections, providers, etc.
   */
  config: Config;
  modelResolver: ProviderModelResolver;

  /**
   * The models this session generates with, in fallback order: its own
   * model purpose, then its fallback purposes. Read from config on every
   * call, so a changed model selection is visible.
   */
  getSessionModels: () => readonly ModelSelectionEntry[];

  /**
   * Generates text using model fallback, proxied through the session so
   * that AI usage can be tracked at the session level. Tries each model ID
   * in order until one succeeds.
   *
   * Supports both single-turn (`system` + `prompt`) and multi-turn
   * (`messages`) generation, optional tools, and standard generation
   * parameters. Usage from the successful call is accumulated into the
   * session's token counters.
   *
   * @returns A discriminated union — `{ success: true, text, modelId, usage }`
   *          on success, or `{ success: false, failureReason }` when all
   *          models failed or the caller cancelled via `abortSignal`. Cancellation
   *          stops generation without trying the remaining fallback models.
   */
  generateText: (args: GenerateTextArgs) => Promise<GenerateTextResult>;

  /**
   * Makes an explicit, bounded decision using the configured Quick Decisions
   * (`modelSelection.instincts`) models, through either generation or evaluation.
   * With no decision models, uses the first non-empty Memory, Compaction, or
   * Chat selection through generation. Shares fallback and usage accounting
   * with core, but never invokes instinct hooks or stages context. Available
   * even though the automatic instinct phase is disabled.
   */
  makeDecision: (args: MakeDecisionArgs) => Promise<MakeDecisionResult>;

  /**
   * Module-scoped logger for the extension.
   */
  logger: ModuleLogger;

  /**
   * The root logger, allowing extensions to create their own child
   * loggers for sub-components (e.g. a worker or background task).
   */
  logging: RootLogger;

  /**
   * The MCP module — client for all MCP servers the session has access
   * to. Extends `ToolProvider` with push notifications, server statuses,
   * and tool call history. Extensions can use the full MCP surface.
   *
   * `null` for `child` sessions, which have no MCP access.
   * Extensions that require MCP should check for `null` in their
   * constructor.
   */
  mcp: Mcp | null;

  /** Receives failures that must reach alerting with their root cause. */
  issues?: BotIssueReporter;

  /**
   * Observes this session's tool calls and the MCP calls they run, as they
   * start and end. Names only. Returns the unsubscribe callback.
   */
  onToolActivity?: (listener: ToolActivityListener) => () => void;

  /**
   * Stable identifier of the session that owns this extension. Used for
   * observability correlation. The default session uses `default`;
   * child sessions normally use UUIDs.
   */
  sessionId: string;

  /**
   * Context describing the session's kind and position in the session
   * tree. Extensions inspect this to decide behavior and which
   * extensions to load in child sessions.
   */
  sessionContext: SessionContext;

  /** Identifier of the extension receiving these dependencies. */
  readonly extensionIdentifier?: string;

  /**
   * Spawns an isolated child session owned by this extension. The parent
   * session owns and cleans up the child while startup is in flight; ownership
   * transfers to the extension only when this promise resolves. The child has
   * no MCP access and no push notification subscription — its only input is
   * messages injected by this extension via the returned handle's inbox.
   *
   * The requested extension list is used exactly as supplied. The spawning
   * extension is responsible for choosing the child's complete extension set
   * and avoiding recursive self-loading. Duplicate identifiers are rejected.
   *
   * The child uses the explicit base prompt supplied in `options` and
   * appends system-prompt contributions from its requested extensions.
   *
   * Only available on sessions that have a session factory. Absent
   * (throws when called) on sessions where child creation is disabled.
   */
  createChildSession: (
    options: ChildSessionOptions,
  ) => Promise<ChildSessionHandle>;

  /**
   * Returns an absolute path to a directory the calling extension can
   * use exclusively for its own persistent storage. The directory is
   * **not** guaranteed to exist — the extension must create it (e.g.
   * `fs.mkdirSync(path, { recursive: true })`) before writing.
   *
   * @param global If `false` (default), returns a session-scoped path:
   *   `{agentDataDir}/sessions/{sessionId}/extensions/{extensionIdentifier}`.
   *   If `true`, returns an agent-wide path:
   *   `{agentDataDir}/extensions/{extensionIdentifier}`.
   */
  getDataDir: (global?: boolean) => string;

  /**
   * Agent-wide skills of the namespace declared by
   * {@link ExtensionFactory.skillNamespace}. Reads and writes only that
   * namespace; the core owns files, validation and usage bookkeeping.
   * `null` when the factory declares no namespace.
   */
  skills: SkillNamespaceHandle | null;
}

/**
 * The base dependencies the session provides to every extension.
 * The handler augments these with a per-extension `getDataDir` and
 * `skills` handle before passing them to each factory.
 */
export type BaseExtensionDeps = Omit<
  ExtensionDeps,
  'getDataDir' | 'skills' | 'makeDecision'
> & {
  /** Handler supplies identity explicitly, including outside an active trace. */
  makeDecision: (
    args: MakeDecisionArgs,
    extensionIdentifier: string,
  ) => Promise<MakeDecisionResult>;
};

/**
 * The descriptor passed to the extension handler when registering an
 * extension. The handler reads {@link identifier} and {@link displayName}
 * upfront to set up per-extension dependencies (like `getDataDir`) and
 * enforce identifier uniqueness before the factory is invoked.
 */
export interface ExtensionFactory {
  /**
   * Unique identifier in reverse-domain notation
   * (e.g. `"io.stagewise/context-compaction"`).
   */
  readonly identifier: string;

  /**
   * Optional human-readable name shown in UIs and logs.
   */
  readonly displayName?: string;

  /**
   * Skill namespace this extension contributes to, e.g. `"learning"`. A
   * lowercase slug; `user` is reserved. One extension identifier owns a
   * namespace. Its skills are identified as `namespace/name`.
   */
  readonly skillNamespace?: string;

  /**
   * Creates the extension instance with the provided dependencies. Construction
   * must be side-effect free; acquire resources in `onStart` so startup rollback
   * can release them through `onClose`.
   */
  create: (deps: ExtensionDeps) => Extension;
}
