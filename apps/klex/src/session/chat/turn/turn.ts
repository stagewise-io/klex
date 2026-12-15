import { randomUUID } from 'node:crypto';

import { type Context, context, type Span, trace } from '@opentelemetry/api';
import { isToolUIPart } from 'ai';

import type { ModuleLogger } from '@stagewise/logger';

import type { Config } from '@/config';
import type { PlanLimits } from '@/plan-limits';
import type { ProviderModelResolver } from '@/provider-registry';
import type { ActiveToolCalls } from '@/session/interaction';
import type { Usage } from '@/session/types';
import type { GenerationFailure } from '@/session-history';
import type { TelemetryMetrics } from '@/telemetry-metrics';

import type { ExtensionHandler } from '../extension-handler';
import type { SessionInboxBuffer } from '../inbox';
import type { InstinctRunner } from '../instinct';
import type { ExtendedUIMessage } from '../message-types';
import { createStep, type Step, type StepResult } from '../step';
import { inboxDrainAttributes } from '../utils/inbox-drain-attributes';
import type { ModelFallbackManager } from '../utils/model-fallback-manager';
import { tracer } from '../utils/tracing';
import { extractUsage } from '../utils/usage';

/**
 * Consecutive steps a turn may run without a todo-list revision. Turns have
 * no absolute step cap: long work continues as long as the todo list keeps
 * changing. Only a loop that stops making visible progress is cut off.
 */
export const MAX_STEPS_WITHOUT_TODO_PROGRESS = 500;

/** Why a turn's step loop ended. Exposed for observability. */
export type TurnStopReason =
  | 'completed'
  | 'failure_budget_exhausted'
  | 'todo_progress_stalled'
  | 'yielded'
  | 'fatal'
  | 'plan_blocked';

export interface TurnDependencies {
  logger: ModuleLogger;
  sessionId: string;
  /** Advances and returns the bounded conversation epoch for each generation attempt. */
  beginConversationGeneration?: () => string;
  telemetryMetrics?: TelemetryMetrics;
  /** Session-wide record of the tool calls in flight. */
  activeToolCalls?: ActiveToolCalls;
  sessionContext: Context;
  sessionSpan: Span;
  messages: ExtendedUIMessage[];
  inbox: SessionInboxBuffer;
  extensionHandler: ExtensionHandler;
  modelResolver: ProviderModelResolver;
  fallbackManager: ModelFallbackManager;
  config: Config;
  /**
   * When true, the turn injects a "Continue." user message before the
   * first step if the last message is not already a user message. Used by
   * the session's backoff retry to ensure generation is actually retried
   * even when the inbox is empty.
   */
  forceContinue?: boolean;
  /**
   * When true, the turn injects a `data-check` user message before the
   * first step if the last message is an assistant message without tool
   * calls. Used by the session's check-retry to prompt the model to
   * review new input that arrived during the previous turn.
   */
  forceCheck?: boolean;
  /**
   * Snapshot input available before a step starts. The returned callback marks
   * only that input consumed when the step succeeds cleanly.
   */
  beginStepInputWindow?: () => () => void;
  /**
   * Called after each step commits its response to messages[]. Flushes
   * any immediate (Critical/Default) events that were queued during the
   * step's generation, preserving response-before-new-input ordering.
   */
  flushPendingImmediate?: () => void;
  /**
   * Called after each step committed and pending input was flushed — the
   * safe boundary at which core applies a pending checkpoint. Must not
   * reject.
   */
  atStepBoundary?: () => Promise<void>;
  /** Stops the turn after the current step reaches its commit boundary. */
  shouldYieldGenerationLane?: () => boolean;
  /**
   * Base system prompt forwarded to each step.
   */
  basePrompt: string;
  /** Session-scoped instinct runner forwarded to each step. */
  instinctRunner?: InstinctRunner;
  /**
   * Revision of the agent-wide todo list. Any change resets the stall
   * counter. Without it, no step counts as progress.
   */
  getTodoRevision?: () => number;
  /** Process-wide record of models the Klex Cloud plan refuses. */
  planLimits?: PlanLimits;
  /** One-time plan notice appended to each step's system prompt while pending. */
  getPlanNotice?: () => string | null;
}

export interface TurnResult {
  /** Safe summary of the last step's failed attempt, if any. */
  generationFailure?: GenerationFailure | null;
  /** Raw error behind `generationFailure`; for issue reporting only. */
  generationCause?: unknown;
  /**
   * True if the turn ended because every step failed with a fatal
   * (non-recoverable) error. The session should be terminated.
   */
  fatalError: boolean;
  /** Human-readable reason for the fatal error, if fatalError is true. */
  fatalErrorReason: string | null;
  /**
   * True if the turn did not finish: either no step had a successful
   * generation, or the turn ended on a failed step (e.g. the failure
   * budget ran out after earlier steps succeeded). The loop should apply
   * backoff before retrying (unless fatalError is also true, in which
   * case the session is terminated).
   */
  completeFailure: boolean;
  /**
   * True if the last failing step of the turn was a provider request
   * rejection (4xx) without salvaged content. Retrying the same request
   * will not help, so the session must not apply backoff retries for this
   * turn. A salvaged rejection reports false: its partial work is in
   * history and the rejected content was dropped, so a backoff retry can
   * finish it.
   */
  requestRejected: boolean;
  /**
   * True when the turn stopped because the plan refuses every configured
   * chat model. Also reported as `requestRejected`, so it is not retried.
   */
  planBlocked: boolean;
  /** Why the step loop ended. */
  stopReason: TurnStopReason;
  /** Total number of steps executed in this turn. */
  stepCount: number;
  /** Token usage from the last successful generation in this turn, if any. */
  usage: Usage | null;
}

export interface Turn {
  run(): Promise<TurnResult>;
  abortGeneration(reason?: string): void;
  /** Abort all in-flight tool executions. Use during session shutdown. */
  abortTools(): void;
}

class TurnModule implements Turn {
  private readonly id = randomUUID();

  private turnSpan: Span | null = null;

  private currentStep: Step | null = null;

  constructor(private readonly deps: TurnDependencies) {}

  async run(): Promise<TurnResult> {
    // Lazy span creation: spans are created at run() time to prevent
    // span leaks if run() is never called.
    const turnSpan = tracer.startSpan(
      'turn',
      {
        attributes: {
          'turn.id': this.id,
          'klex.session.id': this.deps.sessionId,
          'klex.session.message_count': this.deps.messages.length,
        },
      },
      this.deps.sessionContext,
    );
    this.turnSpan = turnSpan;
    const turnContext = trace.setSpan(this.deps.sessionContext, turnSpan);

    this.deps.sessionSpan.addEvent('session.turn_started', {
      'turn.id': this.id,
    });
    this.deps.logger.info({ turnId: this.id }, 'Turn started');

    let fatalError = false;
    let generationFailure: GenerationFailure | null = null;
    let generationCause: unknown;
    let fatalErrorReason: string | null = null;
    let hadAnySuccess = false;
    let hadAnyFailure = false;
    let lastUsage: Usage | null = null;
    let totalStepCount = 0;
    let lastFailureWasRejection = false;
    let lastStepFailed = false;
    let stopReason: TurnStopReason = 'completed';
    let planBlocked = false;

    try {
      await context.with(turnContext, async () => {
        // 2.1: Drain deferred inbox inputs (Deferrable urgency only).
        // Critical and Default urgency items were already appended to
        // messages[] immediately on arrival.
        const drainedDeferred = this.deps.inbox.drain(
          this.deps.messages,
          this.deps.logger,
        );
        turnSpan.addEvent(
          'turn.inbox_drained',
          inboxDrainAttributes(drainedDeferred, 'turn'),
        );

        // 2.2: Run steps until no more generation is needed
        let stepResult: StepResult = {
          shouldContinue: true,
          forceNextStep: false,
          fatalError: false,
          fatalErrorReason: null,
          generationFailed: false,
          generation: null,
          toolCalls: [],
          modelFallbackOccurred: false,
          requestRejected: false,
        };
        let stepCount = 0;

        // Consecutive failed-step budget: one full rotation through all
        // configured models plus one retry with degraded content (after a
        // request rejection, extensions drop injected content).
        const failureBudget =
          Math.max(1, this.deps.fallbackManager.getChatModelCount()) + 1;
        let consecutiveFailedSteps = 0;
        let rejectedSteps = 0;

        // Capture the fallback index at the start of the turn for
        // turn-level wrap-around detection. Model fallback now spans
        // multiple steps, so wrap-around must be relative to this index.
        const turnInitialFallbackIndex =
          this.deps.fallbackManager.getFallbackIndex();

        // Unified "Continue." injection: a single needsContinue flag is
        // set by either the session's backoff retry (forceContinue) or
        // by a step's forceNextStep result (salvage). Both produce the
        // same action — inject a "Continue." user message before the
        // next step.
        let needsContinue = this.deps.forceContinue ?? false;
        let needsCheck = this.deps.forceCheck ?? false;

        let todoRevision = this.deps.getTodoRevision?.();
        let stepsWithoutTodoProgress = 0;

        while (stepResult.shouldContinue) {
          if (stepsWithoutTodoProgress >= MAX_STEPS_WITHOUT_TODO_PROGRESS) {
            stopReason = 'todo_progress_stalled';
            turnSpan.addEvent('turn.todo_progress_stalled', {
              'turn.steps': stepCount,
              'turn.stepsWithoutTodoProgress': stepsWithoutTodoProgress,
              'turn.maxStepsWithoutTodoProgress':
                MAX_STEPS_WITHOUT_TODO_PROGRESS,
            });
            this.deps.logger.error(
              { turnId: this.id, stepCount, stepsWithoutTodoProgress },
              'Turn stopped: no todo progress',
            );
            break;
          }
          // Check injection (before continue injection — a check-retry
          // turn needs the prompt before the first step). The check
          // message tells the model to review new input and decide
          // whether to do more. Only injected once (consumed on first
          // iteration), same guard as Continue: only when the last
          // message is an assistant without tool calls.
          if (needsCheck) {
            const lastMsg = this.deps.messages[this.deps.messages.length - 1];
            const shouldInjectCheck =
              lastMsg?.role === 'assistant' &&
              !lastMsg.parts.some((p) => isToolUIPart(p));
            if (shouldInjectCheck) {
              this.deps.messages.push({
                id: randomUUID(),
                role: 'user',
                parts: [{ type: 'data-check', data: {} }],
              });
              turnSpan.addEvent('turn.force_check_injected', {});
              this.deps.logger.debug(
                { turnId: this.id, stepCount },
                'Forced check message injected',
              );
            }
            needsCheck = false;
          }

          if (needsContinue) {
            // Continue is only useful when the last message is an assistant
            // message without tool calls — the model needs an explicit prompt
            // to continue a text-only response. If the last message is a user
            // message, an assistant with tool calls (tool results prompt
            // continuation naturally), or anything else, Continue is redundant.
            const lastMsg = this.deps.messages[this.deps.messages.length - 1];
            const shouldInject =
              lastMsg?.role === 'assistant' &&
              !lastMsg.parts.some((p) => isToolUIPart(p));
            if (shouldInject) {
              this.deps.messages.push({
                id: randomUUID(),
                role: 'user',
                parts: [{ type: 'data-continue', data: {} }],
              });
              turnSpan.addEvent('turn.force_continue_injected', {});
              this.deps.logger.debug(
                { turnId: this.id, stepCount },
                'Forced continue message injected',
              );
            }
            needsContinue = false;
          }

          const step = createStep({
            logger: this.deps.logger,
            turnContext,
            messages: this.deps.messages,
            extensionHandler: this.deps.extensionHandler,
            modelResolver: this.deps.modelResolver,
            fallbackManager: this.deps.fallbackManager,
            config: this.deps.config,
            turnInitialFallbackIndex,
            sessionId: this.deps.sessionId,
            ...(this.deps.beginConversationGeneration !== undefined && {
              beginConversationGeneration:
                this.deps.beginConversationGeneration,
            }),
            telemetryMetrics: this.deps.telemetryMetrics,
            ...(this.deps.activeToolCalls !== undefined && {
              activeToolCalls: this.deps.activeToolCalls,
            }),
            basePrompt: this.deps.basePrompt,
            ...(this.deps.instinctRunner !== undefined && {
              instinctRunner: this.deps.instinctRunner,
            }),
            ...(this.deps.planLimits !== undefined && {
              planLimits: this.deps.planLimits,
            }),
            ...(this.deps.getPlanNotice !== undefined && {
              getPlanNotice: this.deps.getPlanNotice,
            }),
          });
          this.currentStep = step;
          const markConsumed = this.deps.beginStepInputWindow?.();

          try {
            stepResult = await step.run();
            generationFailure = stepResult.generationFailure ?? null;
            generationCause = stepResult.generationCause;
          } finally {
            this.currentStep = null;
          }

          // Flush any immediate events that were queued during the
          // step's generation. This ensures new input appears after
          // the assistant response, preserving correct ordering.
          this.deps.flushPendingImmediate?.();
          await this.deps.atStepBoundary?.();

          stepCount++;
          totalStepCount = stepCount;
          const nextTodoRevision = this.deps.getTodoRevision?.();
          if (nextTodoRevision !== todoRevision) {
            todoRevision = nextTodoRevision;
            stepsWithoutTodoProgress = 0;
          } else {
            stepsWithoutTodoProgress++;
          }

          if (stepResult.generation?.usage) {
            lastUsage = extractUsage(stepResult.generation.usage);
          }
          if (this.deps.shouldYieldGenerationLane?.()) {
            stopReason = 'yielded';
            turnSpan.addEvent('turn.generation_lane_yielded');
            break;
          }

          // Fatal error — stop the turn immediately.
          if (stepResult.fatalError) {
            fatalError = true;
            fatalErrorReason = stepResult.fatalErrorReason;
            stopReason = 'fatal';
            this.deps.logger.error(
              { turnId: this.id, stepCount, reason: fatalErrorReason },
              'Turn aborted due to fatal step error',
            );
            break;
          }

          // No request was sent: retrying could only be refused again.
          if (stepResult.planBlocked) {
            planBlocked = true;
            hadAnyFailure = true;
            lastStepFailed = true;
            lastFailureWasRejection = true;
            stopReason = 'plan_blocked';
            turnSpan.addEvent('turn.plan_blocked', { 'turn.steps': stepCount });
            this.deps.logger.warn(
              { turnId: this.id, stepCount },
              'Turn stopped: the plan refuses every configured chat model',
            );
            break;
          }

          // Track whether any step succeeded or failed.
          if (
            (stepResult.shouldContinue || stepResult.generation !== null) &&
            !stepResult.instinctAborted &&
            !stepResult.forceNextStep &&
            !stepResult.modelFallbackOccurred &&
            !stepResult.generationFailed &&
            !stepResult.requestRejected
          ) {
            hadAnySuccess = true;
            markConsumed?.();
          }
          const stepFailed =
            stepResult.generationFailed ||
            stepResult.modelFallbackOccurred ||
            stepResult.requestRejected;
          lastStepFailed = stepFailed;
          if (stepFailed) {
            hadAnyFailure = true;
            consecutiveFailedSteps++;
            // A salvaged rejection kept partial work and extensions dropped
            // the rejected content, so a session retry can finish it.
            lastFailureWasRejection =
              stepResult.requestRejected && !stepResult.forceNextStep;
          } else {
            // A clean step resets both counters, so a later first
            // rejection again retries on the same model with degraded
            // content before falling back.
            consecutiveFailedSteps = 0;
            rejectedSteps = 0;
          }

          if (stepFailed && consecutiveFailedSteps >= failureBudget) {
            stopReason = 'failure_budget_exhausted';
            turnSpan.addEvent('turn.failure_budget_exhausted', {
              'turn.steps': stepCount,
              'turn.consecutiveFailedSteps': consecutiveFailedSteps,
              'turn.failureBudget': failureBudget,
              'turn.rejectedSteps':
                rejectedSteps + (stepResult.requestRejected ? 1 : 0),
            });
            this.deps.logger.error(
              {
                turnId: this.id,
                stepCount,
                consecutiveFailedSteps,
                failureBudget,
                requestRejected: stepResult.requestRejected,
              },
              'Turn stopped: consecutive step failure budget exhausted',
            );
            break;
          }

          // Request rejected: the first rejection is retried on the same
          // model (extensions degrade injected content in onStepComplete).
          // Further rejections fall back so a bad model ID still reaches
          // the configured backup models.
          if (stepResult.requestRejected) {
            rejectedSteps++;
            if (rejectedSteps >= 2) {
              this.deps.fallbackManager.fallbackToNextModel();
              turnSpan.addEvent('turn.request_rejected_fallback', {
                'turn.rejectedSteps': rejectedSteps,
              });
            }
          }

          // If the step salvaged content, inject "Continue." before the next step.
          if (stepResult.forceNextStep) {
            needsContinue = true;
          }
        }

        turnSpan.setAttribute('turn.stepCount', stepCount);
        turnSpan.setAttribute('turn.stopReason', stopReason);
        turnSpan.addEvent('turn.complete', {
          'turn.id': this.id,
          'turn.steps': stepCount,
        });
        this.deps.sessionSpan.addEvent('session.turn_completed', {
          'turn.id': this.id,
          'turn.steps': stepCount,
        });
        this.deps.logger.info({ turnId: this.id, stepCount }, 'Turn finished');
      });
    } finally {
      this.turnSpan?.end();
    }

    return {
      generationFailure,
      generationCause,
      fatalError,
      fatalErrorReason,
      completeFailure: hadAnyFailure && (!hadAnySuccess || lastStepFailed),
      requestRejected: lastFailureWasRejection,
      planBlocked,
      stopReason,
      stepCount: totalStepCount,
      usage: lastUsage,
    };
  }

  abortGeneration(reason?: string): void {
    this.currentStep?.abortGeneration(reason);
  }

  abortTools(): void {
    this.currentStep?.abortTools();
  }
}

export function createTurn(deps: TurnDependencies): Turn {
  return new TurnModule(deps);
}
