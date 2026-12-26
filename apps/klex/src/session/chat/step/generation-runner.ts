import type { JSONObject, LanguageModelV4CallOptions } from '@ai-sdk/provider';
import type { Span } from '@opentelemetry/api';
import {
  type FinishReason,
  getToolName,
  isToolUIPart,
  type LanguageModel,
  type LanguageModelUsage,
  type ModelMessage,
} from 'ai';

import type { ModuleLogger } from '@stagewise/logger';

import type { ActiveToolCalls } from '@/session/interaction';
import {
  type GenerationFailure,
  summarizeGenerationFailure,
} from '@/session-history/generation-health';
import type { TelemetryMetrics } from '@/telemetry-metrics';
import {
  classifyGenerationError,
  type GenerationErrorClassification,
  type GenerationStallError,
  isContextOverflowError,
} from '@/utils/llm';

import type { ToolCallInfo } from '../extensions/extension-api';
import type { ExtendedUIMessage } from '../message-types';
import type { AgentTools } from '../tools';
import { EmptyStopError } from '../utils/empty-stop-error';
import type { ModelFallbackManager } from '../utils/model-fallback-manager';
import {
  extractMissingOpenAIItemId,
  extractReplayFailureCode,
  stripOpenAIItemReferences,
  stripResponsesReplay,
} from '../utils/repair-missing-item-references';
import { repairPartialMessage } from '../utils/repair-partial-message';
import { stampMessageProducer } from '../utils/replay-scope';
import { runStreamedGeneration } from '../utils/run-streamed-generation';
import { startChildSpan } from '../utils/tracing';
import type { StepResult } from './step';
import {
  resolveStreamDeadlines,
  type StreamDeadlines,
} from './stream-deadlines';
import { StreamWatchdog } from './stream-watchdog';
import { ToolDispatcher } from './tool-dispatcher';

export interface GenerationRunnerDependencies {
  allowEmptyStop?: boolean;
  logger: ModuleLogger;
  sessionId: string;
  /** Advances and returns the bounded conversation epoch for each generation attempt. */
  beginConversationGeneration?: () => string;
  telemetryMetrics?: TelemetryMetrics;
  /** Session-wide record of the tool calls in flight. */
  activeToolCalls?: ActiveToolCalls;
  stepSpan: Span;
  modelMessages: ModelMessage[];
  messages: ExtendedUIMessage[];
  tools: AgentTools;
  fallbackManager: ModelFallbackManager;
  /**
   * The fallback index at the start of the turn. Previously used for
   * turn-level wrap-around detection; now retained for observability
   * and potential future use. The fallback loop no longer terminates
   * on wrap-around — the session-level backoff loop handles continuous
   * retry across all configured models.
   */
  turnInitialFallbackIndex: number;
  compacted: boolean;
  /** Initial model to use for the first attempt. */
  model: LanguageModel;
  /** Explicit configured-provider identity forwarded to telemetry. */
  modelContext: {
    providerType: string;
    providerId: string;
    modelId: string;
  };
  /** Provider-specific options resolved from the model selection entry. */
  providerOptions?: Record<string, JSONObject>;
  reasoning?: LanguageModelV4CallOptions['reasoning'];
  /**
   * No-progress budgets for each attempt, resolved from the model entry and
   * applied effort. Defaults to the policy for an unknown model.
   */
  streamDeadlines?: StreamDeadlines;
  /**
   * System prompt parts collected from extensions at the beginning of
   * the step. Appended to the base system prompt (separated by blank
   * lines) before each generation attempt.
   */
  extensionSystemPromptParts: string[];
  /**
   * Base system prompt forwarded to each generation attempt.
   */
  basePrompt: string;
  /**
   * Context window of the resolved model in tokens. A request clearly
   * larger is refused locally as a context overflow.
   */
  contextSize?: number;
  /** The model's own maximum window, when the provider reports it. */
  maxContextSize?: number;
  /** The provider's advice for giving the model a bigger window. */
  contextSizeRemediation?: string;
  /** The provider cuts a too-long prompt without an error. */
  silentlyTruncatesInput?: boolean;
}

/** Outcome of a single generation attempt inside the retry loop. */
type GenerationOutcome =
  | 'done'
  | 'fatal'
  | 'salvage'
  | 'aborted'
  | 'fallback_new_step'
  | 'request_rejected'
  | 'generation_failed';

/**
 * Coarse decision from {@link decideOutcome}. Refined to a
 * {@link GenerationOutcome} by {@link applyOutcome} after performing side
 * effects (e.g. model fallback).
 */
type CoarseOutcome =
  | 'fatal'
  | 'salvage'
  | 'aborted'
  | 'model_error'
  | 'request_rejected'
  | 'generation_failed';

/**
 * Runs the generation retry loop for a single step.
 *
 * Owns the retry loop, model fallback, error classification, message salvage,
 * stream progress tracking, and tool dispatch coordination. The Step creates
 * a GenerationRunner after preparing the history and fetching the initial
 * model, then delegates to {@link run}.
 *
 * When a model error occurs with no content, the runner advances the
 * fallback manager and returns with `modelFallbackOccurred: true` instead
 * of retrying in-loop. The turn creates a new step that re-runs the
 * transformation pipeline with the new model, since transformations are
 * bound to specific model capabilities.
 *
 * When the provider rejects the request itself (4xx request rejection)
 * with no content, the runner does NOT advance the fallback manager. It
 * returns `requestRejected: true` so extensions can degrade the content
 * they injected and the turn decides whether to retry or fall back.
 */
export class GenerationRunner {
  private generationAbortController: AbortController | null = null;
  private toolDispatcher: ToolDispatcher | null = null;
  private repairedMissingItems = false;
  private repairedReplay = false;

  constructor(private readonly deps: GenerationRunnerDependencies) {}

  async run(): Promise<StepResult> {
    const { stepSpan, fallbackManager } = this.deps;
    const allowEmptyStop =
      this.deps.allowEmptyStop ?? this.isPostToolContinuation();
    let emptyStop = false;

    let activeConversationEpoch: string | undefined;
    const toolDispatcher = new ToolDispatcher({
      logger: this.deps.logger,
      tools: this.deps.tools,
      modelMessages: this.deps.modelMessages,
      sessionId: this.deps.sessionId,
      getConversationEpoch: () => activeConversationEpoch,
      recordToolCall: (toolName, success, durationMs, errorType) =>
        this.deps.telemetryMetrics?.recordToolCall(
          this.deps.sessionId,
          toolName,
          success,
          durationMs,
          errorType,
        ),
      ...(this.deps.activeToolCalls !== undefined && {
        activeToolCalls: this.deps.activeToolCalls,
      }),
    });
    this.toolDispatcher = toolDispatcher;

    let latestMessage: ExtendedUIMessage | null = null;

    const MAX_GENERATION_ATTEMPTS = 20;
    let attempt = 0;
    let forceNextStep = false;
    let fatalError = false;
    let generationFailure: GenerationFailure | null = null;
    let generationCause: unknown;
    let fatalErrorReason: string | null = null;
    let generationFailed = false;
    let modelFallbackOccurred = false;
    let unexpectedEmptyStop = false;
    let requestRejected = false;
    let salvagedRejection = false;
    let contextOverflow = false;

    const model = this.deps.model;
    let lastUsage: LanguageModelUsage | null = null;
    let lastFinishReason: FinishReason | null = null;
    let lastModelId: string | null = null;
    const deadlines =
      this.deps.streamDeadlines ??
      resolveStreamDeadlines({
        providerType: this.deps.modelContext.providerType,
      });

    while (attempt < MAX_GENERATION_ATTEMPTS) {
      attempt++;
      const generationAbortController = new AbortController();
      this.generationAbortController = generationAbortController;

      const currentModelEntry = fallbackManager.getChatModelEntry();
      const currentModelId = currentModelEntry?.modelId ?? 'unknown';
      stepSpan.addEvent('step.generation_attempt', {
        'generation.attempt': attempt,
        'generation.modelId': currentModelId,
        'generation.modelFallbackIndex': fallbackManager.getFallbackIndex(),
      });

      let outcome: GenerationOutcome = 'done';
      let lastClassification: GenerationErrorClassification | null = null;

      // Track stream progress to make the gap between handing off
      // to the SDK and the first chunk arriving visible in traces.
      let firstChunkReceived = false;
      let chunkCount = 0;

      stepSpan.addEvent('step.generation_invoked', {
        'generation.attempt': attempt,
        'generation.deadline.firstOutputMs': deadlines.firstOutputMs,
        'generation.deadline.idleMs': deadlines.idleMs,
      });
      const watchdog = new StreamWatchdog(deadlines);
      activeConversationEpoch = this.deps.beginConversationGeneration?.();

      try {
        const response = await runStreamedGeneration({
          allowEmptyStop,
          model,
          modelMessages: this.deps.modelMessages,
          tools: this.deps.tools,
          abortSignal: AbortSignal.any([
            generationAbortController.signal,
            watchdog.signal,
          ]),
          stallSignal: watchdog.signal,
          onProgress: (progress) => {
            if (!watchdog.record(progress)) return;
            stepSpan.addEvent('step.first_output_received', {
              'generation.attempt': attempt,
              ...timingAttributes(watchdog),
            });
          },
          logger: this.deps.logger,
          modelContext: {
            ...this.deps.modelContext,
            modelId: currentModelId,
          },
          sessionId: this.deps.sessionId,
          ...(activeConversationEpoch !== undefined && {
            conversationEpoch: activeConversationEpoch,
          }),
          compacted: this.deps.compacted,
          extensionSystemPromptParts: this.deps.extensionSystemPromptParts,
          basePrompt: this.deps.basePrompt,
          ...(this.deps.contextSize !== undefined && {
            contextSize: this.deps.contextSize,
          }),
          ...(this.deps.maxContextSize !== undefined && {
            maxContextSize: this.deps.maxContextSize,
          }),
          ...(this.deps.contextSizeRemediation !== undefined && {
            contextSizeRemediation: this.deps.contextSizeRemediation,
          }),
          ...(this.deps.silentlyTruncatesInput && {
            silentlyTruncatesInput: true,
          }),
          hasStartedToolCalls: (message) =>
            toolDispatcher.hasStartedCalls(message),
          ...(this.deps.providerOptions !== undefined && {
            providerOptions: this.deps.providerOptions,
          }),
          ...(this.deps.reasoning !== undefined && {
            reasoning: this.deps.reasoning,
          }),
          onUpdate: (msg) => {
            chunkCount++;
            if (!firstChunkReceived) {
              firstChunkReceived = true;
              stepSpan.addEvent('step.first_chunk_received', {
                'generation.attempt': attempt,
                'generation.chunkCount': 1,
                'generation.partCount': msg.parts.length,
              });
            }
            latestMessage = msg;
            toolDispatcher.onUpdate(msg);
          },
        });
        stepSpan.setAttribute('step.chunkCount', chunkCount);
        latestMessage = response.message;

        stepSpan.addEvent('step.generation_finished', {
          'generation.finishReason': response.finishReason,
          'generation.usage.inputTokens': response.usage.inputTokens,
          'generation.usage.outputTokens': response.usage.outputTokens,
          'generation.attempt': attempt,
          ...timingAttributes(watchdog),
        });
        stepSpan.setAttribute('step.finishReason', response.finishReason);
        stepSpan.setAttribute(
          'step.toolCallCount',
          toolDispatcher.dispatchedCount,
        );

        // Good finish — we're done.
        if (
          response.finishReason === 'stop' ||
          response.finishReason === 'tool-calls'
        ) {
          emptyStop =
            allowEmptyStop &&
            response.finishReason === 'stop' &&
            response.message.parts.length === 0;
          if (!emptyStop) this.pushMessage(response.message);
          fallbackManager.recordSuccessfulGeneration();
          lastUsage = response.usage;
          lastFinishReason = response.finishReason;
          lastModelId = currentModelId;
          // outcome stays 'done' — will break below.
        } else {
          // Non-good finish — check for abort first, then classify.
          const isAborted = generationAbortController.signal.aborted;
          const stall = isAborted ? undefined : watchdog.stall;
          if (stall) this.recordStall(stall, attempt, currentModelId, watchdog);
          const responseError = stall ?? response.error;
          latestMessage = dropCutReply(
            response.message,
            responseError,
            toolDispatcher,
          );
          const hasContent =
            !stalledBeforeOutput(stall) &&
            latestMessage !== null &&
            latestMessage.parts.length > 0;
          if (
            !isAborted &&
            !stall &&
            !hasUsableOutput(latestMessage) &&
            this.repairReplayedItems(responseError, attempt, currentModelId)
          ) {
            latestMessage = null;
            generationFailure = null;
            generationCause = undefined;
            continue;
          }
          const classification =
            stall || response.finishReason === 'error'
              ? classifyGenerationError(responseError)
              : null;
          lastClassification = classification;
          contextOverflow =
            classification !== null && isContextOverflowError(responseError);
          if (!isAborted && !classification?.isAbort) {
            generationFailure = summarizeGenerationFailure(
              responseError,
              this.deps.modelContext,
              classification?.reason,
            );
            generationCause = responseError;
          }
          const coarse = this.decideOutcome(
            classification,
            hasContent,
            isAborted,
          );
          outcome = this.applyOutcome(
            coarse,
            attempt,
            classification,
            latestMessage,
            response.finishReason,
          );
        }
      } catch (thrown) {
        const isAborted = generationAbortController.signal.aborted;
        // A stalled stream can reject with an SDK abort error; report the stall.
        const stall = isAborted ? undefined : watchdog.stall;
        const e = stall ?? thrown;
        stepSpan.setAttribute('step.chunkCount', chunkCount);
        stepSpan.recordException(e as Error);
        stepSpan.setAttribute('step.error', String(e));
        this.deps.logger.error({ attempt }, 'Generation failed', e);
        if (stall) this.recordStall(stall, attempt, currentModelId, watchdog);

        latestMessage = dropCutReply(latestMessage, e, toolDispatcher);
        const hasContent =
          !stalledBeforeOutput(stall) &&
          latestMessage !== null &&
          latestMessage.parts.length > 0;
        if (
          !isAborted &&
          !stall &&
          !hasUsableOutput(latestMessage) &&
          this.repairReplayedItems(e, attempt, currentModelId)
        ) {
          latestMessage = null;
          generationFailure = null;
          generationCause = undefined;
          continue;
        }
        const classification = classifyGenerationError(e);
        lastClassification = classification;
        contextOverflow = !classification.isAbort && isContextOverflowError(e);
        if (!isAborted && !classification.isAbort) {
          generationFailure = summarizeGenerationFailure(
            e,
            this.deps.modelContext,
            classification.reason,
          );
          generationCause = e;
        }
        const coarse = this.decideOutcome(
          classification,
          hasContent,
          isAborted,
        );
        outcome = this.applyOutcome(
          coarse,
          attempt,
          classification,
          latestMessage,
          'exception',
        );
        unexpectedEmptyStop =
          outcome === 'fallback_new_step' && e instanceof EmptyStopError;
      } finally {
        watchdog.stop();
      }

      // Shared outcome handling.
      if (outcome === 'done') break;
      if (outcome === 'fatal') {
        fatalError = true;
        fatalErrorReason = lastClassification?.reason ?? 'unknown fatal error';
        break;
      }
      if (outcome === 'salvage') {
        forceNextStep = true;
        modelFallbackOccurred = lastClassification?.isModelError === true;
        // A rejection after partial content still means the request was
        // rejected: report it so extensions drop the content that caused
        // it and the turn counts it against the failure budget.
        salvagedRejection = lastClassification?.isRequestRejected === true;
        break;
      }
      if (outcome === 'aborted') {
        // Abort is not a failure — the generation was intentionally
        // cancelled (inbox interrupt, session shutdown, etc.). Salvage
        // any partial content and stop the step without triggering
        // fallback or marking the step as failed.
        forceNextStep =
          latestMessage !== null && latestMessage.parts.length > 0;
        break;
      }
      if (outcome === 'generation_failed') {
        generationFailed = true;
        break;
      }
      if (outcome === 'request_rejected') {
        requestRejected = true;
        break;
      }
      // fallback_new_step — break out so the turn creates a new step
      // that re-fetches the model and re-runs the transformation pipeline.
      modelFallbackOccurred = true;
      break;
    }

    // Request rejected with no content: no tools were dispatched, so skip
    // the tool sweep and report the rejection to the turn.
    if (requestRejected) {
      return {
        generationFailure,
        generationCause,
        shouldContinue: true,
        forceNextStep: false,
        fatalError: false,
        fatalErrorReason: null,
        generationFailed: true,
        generation: null,
        toolCalls: [],
        modelFallbackOccurred: false,
        requestRejected: true,
        ...(contextOverflow && { contextOverflow: true }),
      };
    }

    // If the retry loop exited due to hitting the attempt cap (not via
    // break), no message was pushed and forceNextStep is still false.
    if (generationFailed || attempt >= MAX_GENERATION_ATTEMPTS) {
      stepSpan.addEvent('step.generation_attempts_exhausted', {
        'generation.attempt': attempt,
      });
      this.deps.logger.error(
        { attempt },
        'Generation attempts exhausted — stopping step',
      );
      return {
        generationFailure,
        generationCause,
        shouldContinue: false,
        forceNextStep: false,
        fatalError: false,
        fatalErrorReason: null,
        generationFailed: true,
        generation: null,
        toolCalls: [],
        modelFallbackOccurred: false,
        requestRejected: false,
        ...(contextOverflow && { contextOverflow: true }),
      };
    }

    // Post-generation tool sweep: catch tool calls that were fully
    // streamed but not yet dispatched (e.g. due to abort mid-stream).
    const sweptToolCount = toolDispatcher.sweep(latestMessage);
    if (sweptToolCount > 0) {
      stepSpan.addEvent('step.tools_swept', {
        'step.sweptToolCount': sweptToolCount,
      });
      this.deps.logger.debug(
        { sweptToolCount },
        'Post-generation tool sweep dispatched additional tool calls',
      );
    }

    // Wait for all in-flight tool executions to finish before step ends.
    await toolDispatcher.settle();
    toolDispatcher.reconcile(latestMessage);
    stepSpan.addEvent('step.tools_settled', {
      'step.toolCallCount': toolDispatcher.inFlightCount,
    });

    // Extract ToolCallInfo[] from the latest assistant message after all
    // tools have settled. Only includes tool calls in a terminal state.
    const toolCalls = extractToolCalls(latestMessage);

    stepSpan.setAttribute('step.forceNextStep', forceNextStep);
    if (forceNextStep) {
      stepSpan.addEvent('step.force_continue', {});
    }

    return {
      generationFailure,
      generationCause,
      shouldContinue: !emptyStop,
      forceNextStep,
      fatalError,
      fatalErrorReason,
      generationFailed,
      generation:
        lastUsage !== null && lastFinishReason !== null && lastModelId !== null
          ? {
              modelId: lastModelId,
              finishReason: lastFinishReason,
              usage: lastUsage,
            }
          : null,
      toolCalls,
      modelFallbackOccurred,
      ...(unexpectedEmptyStop && { unexpectedEmptyStop: true }),
      requestRejected: salvagedRejection,
      ...(contextOverflow && { contextOverflow: true }),
    };
  }

  private pushMessage(message: ExtendedUIMessage): void {
    stampMessageProducer(message, this.deps.modelContext);
    this.deps.messages.push(message);
  }

  /**
   * Heals history that the provider cannot replay before any output was
   * produced, so the same model can be retried once instead of falling back
   * with the same poisoned history. A missing item id first strips only item
   * references; a failure that replayed state can cause (such as reasoning
   * encrypted by another deployment) strips all replayable reasoning and
   * item ids. Each repair runs at most once per step, and only when it
   * actually removed something.
   */
  private repairReplayedItems(
    error: unknown,
    attempt: number,
    modelId: string,
  ): boolean {
    const { messages, modelMessages, stepSpan, logger } = this.deps;
    if (!this.repairedMissingItems) {
      const missingItemId = extractMissingOpenAIItemId(error);
      if (
        missingItemId !== null &&
        stripOpenAIItemReferences(messages, modelMessages)
      ) {
        this.repairedMissingItems = true;
        stepSpan.addEvent('step.missing_item_repaired', {
          'generation.attempt': attempt,
          'generation.modelId': modelId,
          'error.missingItemId': missingItemId,
        });
        logger.warn(
          { attempt, modelId, missingItemId },
          'Provider reported missing OpenAI item reference — stripped item references from history and retrying generation',
        );
        return true;
      }
    }
    if (this.repairedReplay || isContextOverflowError(error)) return false;
    const code = extractReplayFailureCode(error);
    if (code === null || !stripResponsesReplay(messages, modelMessages))
      return false;
    this.repairedReplay = true;
    stepSpan.addEvent('step.replayed_items_repaired', {
      'generation.attempt': attempt,
      'generation.modelId': modelId,
      'error.code': code,
    });
    logger.warn(
      { attempt, modelId, code },
      'Provider failed before output while history replayed reasoning or item ids — stripped them from history and retrying generation on the same model',
    );
    return true;
  }

  private isPostToolContinuation(): boolean {
    const lastMessage = this.deps.messages.at(-1);
    const toolParts =
      lastMessage?.role === 'assistant'
        ? lastMessage.parts.filter(isToolUIPart)
        : [];
    return (
      (toolParts.length > 0 &&
        toolParts.every(
          (part) =>
            part.state === 'output-available' ||
            part.state === 'output-denied' ||
            part.state === 'output-error' ||
            part.state === 'approval-responded',
        )) ||
      this.deps.modelMessages.at(-1)?.role === 'tool'
    );
  }

  private recordStall(
    stall: GenerationStallError,
    attempt: number,
    modelId: string,
    watchdog: StreamWatchdog,
  ): void {
    this.deps.stepSpan.addEvent('step.generation_stalled', {
      'generation.attempt': attempt,
      'generation.modelId': modelId,
      'generation.stall.stage': stall.stage,
      'generation.stall.elapsedMs': stall.elapsedMs,
      'generation.stall.budgetMs': stall.budgetMs,
      ...timingAttributes(watchdog),
    });
    this.deps.logger.warn(
      {
        attempt,
        modelId,
        stage: stall.stage,
        elapsedMs: stall.elapsedMs,
        budgetMs: stall.budgetMs,
      },
      'Generation made no usable progress within its deadline — aborting the attempt',
    );
  }

  abort(reason?: string): void {
    this.generationAbortController?.abort();
    this.deps.stepSpan.addEvent('step.generation_aborted', {
      'step.abortReason': reason ?? 'unknown',
    });
  }

  /** Abort all in-flight tool executions. Use during session shutdown. */
  abortTools(): void {
    this.toolDispatcher?.abortTools();
  }

  // ---------------------------------------------------------------------------
  // Generation failure handling
  // ---------------------------------------------------------------------------

  /**
   * Pure decision function: maps classification + content state to a coarse
   * outcome without performing any side effects. The caller passes the
   * result to {@link applyOutcome}, which refines it into a final
   * {@link GenerationOutcome} after performing side effects.
   */
  private decideOutcome(
    classification: GenerationErrorClassification | null,
    hasContent: boolean,
    isAborted: boolean,
  ): CoarseOutcome {
    // Abort — never trigger fallback. Salvage partial content if any,
    // otherwise stop cleanly.
    if (isAborted || classification?.isAbort) return 'aborted';

    // Fatal — terminate immediately, no salvage.
    if (classification?.isFatal) return 'fatal';

    // Provider rejected this request with no content — no model fallback;
    // the turn decides how to proceed (degrade content, then fall back).
    // With partial content the rejection is salvaged below and still
    // reported as `requestRejected` on the step result.
    if (classification?.isRequestRejected && !hasContent) {
      return 'request_rejected';
    }

    // Content produced (even partial) — salvage, force next step.
    if (hasContent) return 'salvage';

    // No content + non-fatal → treat as model error to trigger fallback.
    // The session-level backoff loop handles continuous retry across all
    // configured models with exponential backoff.
    return 'model_error';
  }

  /**
   * Performs side effects for a coarse outcome (span attributes, message
   * salvage + push, model fallback) and returns the refined
   * {@link GenerationOutcome}.
   *
   * The `model_error` coarse outcome always advances the fallback manager
   * and returns `fallback_new_step`. The session-level backoff loop
   * handles continuous retry across all configured models with
   * exponential backoff — no wrap-around termination here.
   */
  private applyOutcome(
    coarse: CoarseOutcome,
    attempt: number,
    classification: GenerationErrorClassification | null,
    message: ExtendedUIMessage | null,
    trigger: string,
  ): GenerationOutcome {
    const { stepSpan, fallbackManager } = this.deps;

    if (classification) {
      stepSpan.setAttribute('step.errorClassification', classification.reason);
    }

    switch (coarse) {
      case 'fatal': {
        stepSpan.setAttribute('step.fatalError', true);
        this.deps.logger.error(
          { reason: classification?.reason },
          'Fatal generation error — session should be terminated',
        );
        return 'fatal';
      }

      case 'aborted': {
        stepSpan.setAttribute('step.aborted', true);
        if (message && message.parts.length > 0) {
          const salvaged = this.traceMessageRepair(message, trigger, attempt);
          if (salvaged) {
            this.pushMessage(message);
            stepSpan.setAttribute('step.salvaged', true);
          }
        }
        this.deps.logger.info(
          { attempt, reason: classification?.reason ?? 'aborted' },
          'Generation aborted — not triggering fallback',
        );
        return 'aborted';
      }

      case 'salvage': {
        if (message) {
          const salvaged = this.traceMessageRepair(message, trigger, attempt);
          if (salvaged) {
            this.pushMessage(message);
            stepSpan.setAttribute('step.salvaged', true);
          } else {
            stepSpan.setAttribute('step.salvageFailed', true);
          }
        }
        if (classification?.isModelError) {
          fallbackManager.fallbackToNextModel();
          stepSpan.setAttribute('step.modelFallbackTriggered', true);
        }
        return 'salvage';
      }

      case 'model_error': {
        fallbackManager.fallbackToNextModel();
        stepSpan.setAttribute('step.modelFallbackTriggered', true);

        stepSpan.addEvent('step.fallback_new_step', {
          'error.classification': classification?.reason,
          'generation.attempt': attempt,
        });
        this.deps.logger.debug(
          { attempt, reason: classification?.reason },
          'No content received, falling back to next model in a new step',
        );
        return 'fallback_new_step';
      }

      case 'request_rejected': {
        stepSpan.setAttribute('step.requestRejected', true);
        stepSpan.addEvent('step.request_rejected', {
          'error.classification': classification?.reason,
          'generation.attempt': attempt,
        });
        this.deps.logger.warn(
          { attempt, reason: classification?.reason },
          'Provider rejected the request — not triggering model fallback',
        );
        return 'request_rejected';
      }

      case 'generation_failed': {
        return 'generation_failed';
      }
    }
  }

  /**
   * Runs repairPartialMessage under a dedicated span and returns whether the
   * message was salvaged.
   */
  private traceMessageRepair(
    message: ExtendedUIMessage,
    trigger: string,
    attempt: number,
  ): boolean {
    const beforeParts = message.parts.length;
    const span = startChildSpan('message_repair', {
      attributes: {
        'repair.type': 'partial_message',
        'repair.trigger': trigger,
        'repair.attempt': attempt,
        'repair.beforePartCount': beforeParts,
      },
    });
    const salvaged = repairPartialMessage(message);
    const afterParts = message.parts.length;
    span.setAttributes({
      'repair.salvaged': salvaged,
      'repair.afterPartCount': afterParts,
      'repair.removedPartCount': beforeParts - afterParts,
    });
    span.end();
    return salvaged;
  }
}

/**
 * Extracts settled tool call information from an assistant message's parts.
 * Only includes tool UI parts in a terminal state (`output-available`,
 * `output-error`, or `output-denied`). Returns an empty array when the
 * message is null or contains no settled tool calls.
 */
function extractToolCalls(message: ExtendedUIMessage | null): ToolCallInfo[] {
  if (!message) return [];
  const toolCalls: ToolCallInfo[] = [];
  for (const part of message.parts) {
    if (!isToolUIPart(part)) continue;
    if (
      part.state !== 'output-available' &&
      part.state !== 'output-error' &&
      part.state !== 'output-denied'
    ) {
      continue;
    }
    const info: ToolCallInfo = {
      toolCallId: part.toolCallId,
      toolName: getToolName(part),
      input: part.input,
      state: part.state,
    };
    if (part.state === 'output-available' && part.output !== undefined) {
      info.output = part.output;
    }
    if (part.state === 'output-error' && part.errorText !== undefined) {
      info.errorText = part.errorText;
    }
    toolCalls.push(info);
  }
  return toolCalls;
}

/**
 * Whether a failed attempt produced anything worth keeping. Step boundaries
 * and empty text or reasoning blocks opened before a `response.failed` event
 * are not output, so they must not block a history repair.
 */
function hasUsableOutput(message: ExtendedUIMessage | null): boolean {
  return (
    message?.parts.some(
      (part) =>
        part.type !== 'step-start' &&
        !(
          (part.type === 'text' || part.type === 'reasoning') &&
          part.text.length === 0
        ),
    ) ?? false
  );
}

/**
 * Before its first usable output a stalled message holds at most empty parts
 * (e.g. an opened reasoning block), so it is discarded rather than salvaged.
 */
function stalledBeforeOutput(stall: GenerationStallError | undefined): boolean {
  return stall !== undefined && stall.stage !== 'idle';
}

/**
 * A reply to a prompt that did not fit was written without part of it, so
 * it is dropped and the overflow goes to compaction. A reply whose tool calls
 * already ran is kept, because a retry would run them again. Dropping it
 * here also keeps the tool sweep from running a call it only asked for.
 */
function dropCutReply(
  message: ExtendedUIMessage | null,
  error: unknown,
  tools: ToolDispatcher,
): ExtendedUIMessage | null {
  return isContextOverflowError(error) && !tools.hasStartedCalls(message)
    ? null
    : message;
}

function timingAttributes(watchdog: StreamWatchdog): Record<string, number> {
  const { timeToResponseMs, timeToFirstOutputMs } = watchdog;
  return {
    ...(timeToResponseMs !== undefined && {
      'generation.timeToResponseMs': timeToResponseMs,
    }),
    ...(timeToFirstOutputMs !== undefined && {
      'generation.timeToFirstOutputMs': timeToFirstOutputMs,
    }),
  };
}

/**
 * Creates a GenerationRunner instance.
 *
 * Note: Unlike Step/Turn, this does not use the createXxx pattern with a
 * factory function because the class is exported directly for test access.
 */
export function createGenerationRunner(
  deps: GenerationRunnerDependencies,
): GenerationRunner {
  return new GenerationRunner(deps);
}
