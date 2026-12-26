import { randomUUID } from 'node:crypto';

import type { JSONObject, LanguageModelV4CallOptions } from '@ai-sdk/provider';
import {
  APICallError,
  asSchema,
  EmptyResponseBodyError,
  type FinishReason,
  InvalidToolInputError,
  type LanguageModel,
  type LanguageModelUsage,
  type ModelMessage,
  NoOutputGeneratedError,
  readUIMessageStream,
  streamText,
  type TextStreamPart,
  toUIMessageStream,
} from 'ai';

import type { ModuleLogger } from '@stagewise/logger';

import { assembleInferenceInstructions } from '@/session/interaction';
import { toWellFormedDeep } from '@/shared-utilities/text';

import type { ExtendedUIMessage } from '../message-types';
import type { AgentTools } from '../tools';
import { EmptyStopError } from './empty-stop-error';
import { guardOutgoingMessages } from './outgoing-request-guard';
import { boundToolInputErrorText } from './tool-call-input';
import { toolsWithoutExecute } from './tools-without-execute';

export type StreamedGenerationOutput = {
  message: ExtendedUIMessage;
  finishReason: FinishReason;
  error?: unknown;
  usage: LanguageModelUsage;
};

/**
 * Stream liveness reported to {@link RunStreamedGenerationParams.onProgress}.
 * `response`: the provider started streaming. `output`: the model produced
 * usable output (non-empty text or reasoning, tool input, a tool call or a
 * file). Empty deltas and part boundaries are not output.
 */
export type StreamProgress = 'response' | 'output';

export interface RunStreamedGenerationParams {
  allowEmptyStop?: boolean;
  model: LanguageModel;
  modelMessages: ModelMessage[];
  tools: AgentTools;
  onUpdate: (msg: ExtendedUIMessage) => void;
  onProgress?: (progress: StreamProgress) => void;
  abortSignal: AbortSignal;
  /**
   * Once aborted, pending stream reads reject with its reason right away,
   * even if the provider ignores the abort. Also abort `abortSignal`.
   */
  stallSignal?: AbortSignal;
  logger: ModuleLogger;
  modelContext: {
    providerType: string;
    providerId: string;
    modelId: string;
  };
  /** UUID of the session instance — passed to telemetry via runtimeContext. */
  sessionId: string;
  /** Active bounded conversation epoch forwarded to telemetry for `gen_ai.conversation.id`. */
  conversationEpoch?: string;
  /** Whether the history was compacted by an extension before this generation. */
  compacted: boolean;
  /** Provider-specific options resolved from the model selection entry. */
  providerOptions?: Record<string, JSONObject>;
  reasoning?: LanguageModelV4CallOptions['reasoning'];
  /**
   * System prompt parts collected from extensions at the beginning of
   * the step. Appended to the base system prompt (separated by blank
   * lines) before generation.
   */
  extensionSystemPromptParts?: string[];
  /**
   * Base system prompt for this generation. Required — every session
   * must explicitly declare its base prompt.
   */
  basePrompt: string;
  /**
   * The model's context window in tokens. A request estimated well above
   * it is not sent; it fails locally like a provider context overflow.
   */
  contextSize?: number;
  /** The model's own maximum window, when the provider reports it. */
  maxContextSize?: number;
  /** The provider's advice for giving the model a bigger window. */
  contextSizeRemediation?: string;
  /**
   * The provider cuts a prompt longer than its window without an error, so
   * a reply that counted far fewer input tokens than were sent is a cut.
   */
  silentlyTruncatesInput?: boolean;
  /**
   * Whether a tool call of the reply already ran. A cut reply is then kept,
   * because a retry would run the call again. Absent: no call runs.
   */
  hasStartedToolCalls?: (message: ExtendedUIMessage) => boolean;
}

/**
 * Margin over the context window before a request is refused locally. The
 * estimate is rough, so only a request that clearly cannot fit is refused.
 */
const CONTEXT_ESTIMATE_MARGIN = 1.2;
/** Window left for the conversation once the system prompt and tools fit. */
const MIN_MESSAGE_ROOM = 2_048;
const MIN_SUGGESTED_CONTEXT_SIZE = 16_384;

function contextOverflow(message: string): APICallError {
  return new APICallError({
    message,
    url: 'klex://context-preflight',
    requestBodyValues: {},
    statusCode: 400,
    isRetryable: false,
    data: { error: { code: 'context_length_exceeded' } },
  });
}

/**
 * Fails with a context-overflow error, without contacting the provider,
 * when the estimated input clearly exceeds the context window. Compaction
 * reacts to it as to a provider overflow.
 */
function assertFitsContext(estimatedTokens: number, contextSize: number): void {
  if (
    !(contextSize > 0) ||
    estimatedTokens <= contextSize * CONTEXT_ESTIMATE_MARGIN
  )
    return;
  throw contextOverflow(
    `Request not sent: its input (about ${estimatedTokens} tokens) exceeds the model's maximum context length of ${contextSize} tokens.`,
  );
}

/**
 * Compaction shrinks the conversation, never the system prompt or the
 * tools. When those alone leave no room in the window, no compaction can
 * help, so the error says which window the model needs instead.
 */
function assertFixedPartFits(
  fixedTokens: number,
  params: Pick<
    RunStreamedGenerationParams,
    'maxContextSize' | 'contextSizeRemediation'
  > & { contextSize: number },
): void {
  const { contextSize } = params;
  if (
    !(contextSize > 0) ||
    fixedTokens + MIN_MESSAGE_ROOM <= contextSize * CONTEXT_ESTIMATE_MARGIN
  )
    return;
  let needed = MIN_SUGGESTED_CONTEXT_SIZE;
  while (needed < fixedTokens * 2) needed *= 2;
  const advice =
    params.maxContextSize !== undefined && params.maxContextSize < needed
      ? `The model supports at most ${params.maxContextSize} tokens; choose a model with a bigger window.`
      : [
          `Give the model a window of at least ${needed} tokens.`,
          params.contextSizeRemediation,
        ]
          .filter(Boolean)
          .join(' ');
  throw contextOverflow(
    `Request not sent: the system prompt and tools alone need about ${fixedTokens} tokens, which leaves too little of the model's ${contextSize}-token window for the conversation. Compaction cannot make them smaller. ${advice}`,
  );
}

/**
 * A provider that cuts silently reports only the tokens it kept. Klex's
 * estimate runs above the real count, by 1.3x to 1.9x in live Ollama runs
 * (1.9x for a JSON-heavy prompt), while a live cut counted 6.6x fewer. So
 * only a reply that counted at most a third of the text sent, and at least
 * 1,000 tokens fewer, is taken as cut. The count is trusted only when the
 * reply also says how much of the prompt came from cache: an older server
 * that omits it may count only the tokens it did not have cached.
 */
function isSilentlyTruncated(
  sentTextTokens: number,
  usage: LanguageModelUsage,
): boolean {
  const reported = usage.inputTokens;
  if (reported === undefined || !(reported > 0)) return false;
  if (usage.inputTokenDetails?.cacheReadTokens === undefined) return false;
  return sentTextTokens >= reported * 3 && sentTextTokens - reported >= 1_000;
}

/**
 * Rough token count of the tool definitions sent with a request, at the
 * same 4 characters per token as the rest of the estimate. A schema that
 * cannot be turned into JSON is counted by its name and description only.
 */
async function estimateToolTokens(tools: AgentTools): Promise<number> {
  let characters = 0;
  for (const [name, tool] of Object.entries(tools)) {
    characters += name.length + (tool.description?.length ?? 0);
    try {
      const schema = await asSchema(tool.inputSchema).jsonSchema;
      characters += JSON.stringify(schema)?.length ?? 0;
    } catch {}
  }
  return Math.ceil(characters / 4);
}

/**
 * Runs a single model generation: streams text, converts to UI message
 * stream, and returns the final message + finish metadata.
 *
 * The generation span is created by the custom Telemetry integration
 * (registered in `tracing.ts`) — it nests under the active OTel context
 * (the step context) automatically. No manual span management needed here.
 */
export async function runStreamedGeneration(
  params: RunStreamedGenerationParams,
): Promise<StreamedGenerationOutput> {
  const id = randomUUID();
  params.logger.trace(
    {
      'event.name': 'generation.started',
      generationId: id,
      sessionId: params.sessionId,
      providerType: params.modelContext.providerType,
      modelId: params.modelContext.modelId,
      messageCount: params.modelMessages.length,
    },
    'Generation started',
  );

  let message: ExtendedUIMessage = {
    id: id,
    role: 'assistant',
    parts: [],
  };

  // The AI SDK reports provider failures that occur inside the stream
  // (e.g. a 404 for an unreachable file URI) only through `onError`; the
  // error it throws afterwards is a cause-less NoOutputGeneratedError.
  // Capture the original so the classifier sees the real APICallError.
  let streamError: unknown;

  // Extensions may rewrite model messages after conversion; recheck here.
  const guard = guardOutgoingMessages(params.modelMessages);
  const modelMessages = guard.messages;
  const { repairedToolCallIds } = guard;
  if (repairedToolCallIds.length > 0) {
    params.logger.warn(
      {
        'event.name': 'generation.tool_call_repaired',
        generationId: id,
        sessionId: params.sessionId,
        toolCallIds: repairedToolCallIds,
      },
      'Repaired replayed tool calls the provider would reject',
    );
  }
  if (guard.omittedMedia.length > 0 || guard.shortenedTexts > 0) {
    params.logger.warn(
      {
        'event.name': 'generation.request_guarded',
        generationId: id,
        sessionId: params.sessionId,
        omittedMedia: guard.omittedMedia,
        shortenedTexts: guard.shortenedTexts,
      },
      'Replaced unreadable media or shortened text the provider would reject',
    );
  }

  const instructions = assembleInferenceInstructions(
    params.basePrompt,
    params.extensionSystemPromptParts ?? [],
  );
  const fixedTokens =
    Math.ceil(instructions.length / 4) +
    (await estimateToolTokens(params.tools));
  if (params.contextSize !== undefined) {
    assertFixedPartFits(fixedTokens, {
      ...params,
      contextSize: params.contextSize,
    });
    assertFitsContext(guard.estimatedTokens + fixedTokens, params.contextSize);
  }

  const result = streamText({
    model: params.model,
    tools: toWellFormedDeep(toolsWithoutExecute(params.tools)),
    instructions: {
      role: 'system',
      content: toWellFormedDeep(instructions),
    },
    telemetry: {
      isEnabled: true,
      functionId: 'chat-session',
      // The AI SDK's restricted telemetry dispatcher strips runtime
      // context keys unless they are explicitly allow-listed here.
      includeRuntimeContext: {
        'conversation.id': true,
        ...(params.conversationEpoch !== undefined && {
          'conversation.epoch': true,
        }),
        'conversation.compacted': true,
        'conversation.providerType': true,
        'conversation.providerId': true,
        'conversation.modelId': true,
      },
    },
    runtimeContext: {
      'conversation.id': params.sessionId,
      ...(params.conversationEpoch !== undefined && {
        'conversation.epoch': params.conversationEpoch,
      }),
      'conversation.compacted': params.compacted,
      'conversation.providerType': params.modelContext.providerType,
      'conversation.providerId': params.modelContext.providerId,
      'conversation.modelId': params.modelContext.modelId,
    },
    abortSignal: params.abortSignal,
    onError: ({ error }) => {
      streamError ??= error;
    },
    ...(params.onProgress !== undefined && {
      onChunk: ({ chunk }: { chunk: TextStreamPart<AgentTools> }) => {
        if (chunk.type === 'start-step') params.onProgress?.('response');
        else if (isOutputChunk(chunk)) params.onProgress?.('output');
      },
    }),
    maxRetries: 0,
    ...(params.reasoning !== undefined && { reasoning: params.reasoning }),
    messages: toWellFormedDeep(modelMessages),
    ...(params.providerOptions !== undefined && {
      providerOptions: toWellFormedDeep(params.providerOptions),
    }),
  });

  const toolInputErrors = new Map<string, string>();
  const uiMsgChunkStream = toUIMessageStream<AgentTools, ExtendedUIMessage>({
    stream: result.stream,
    generateMessageId: randomUUID,
    tools: params.tools,
    // This stream also becomes model history. Keep argument feedback so the
    // model can correct its call, without exposing unrelated server errors.
    onError: (error) => {
      if (InvalidToolInputError.isInstance(error)) {
        // The SDK emits the typed error first, then a tool-error containing
        // error.toString(). Preserve both, or the second chunk hides the first.
        const errorText = boundToolInputErrorText(error.message);
        toolInputErrors.set(error.toString(), errorText);
        return errorText;
      }
      return (
        (typeof error === 'string' ? toolInputErrors.get(error) : undefined) ??
        'An error occurred.'
      );
    },
  });
  const uiMsgUpdateStream = readUIMessageStream<ExtendedUIMessage>({
    stream: uiMsgChunkStream,
    message: message,
  });

  let finishReason: FinishReason;
  let rawFinishReason: unknown;
  let usage: LanguageModelUsage;
  const iterator = uiMsgUpdateStream[Symbol.asyncIterator]();
  let iteratorDone = false;
  const read = <T>(pending: PromiseLike<T>) =>
    untilAborted(pending, params.stallSignal);
  try {
    for (;;) {
      const next = await read(iterator.next());
      if (next.done) {
        iteratorDone = true;
        break;
      }
      message = next.value;
      params.onUpdate?.(next.value);
    }

    finishReason = await read(result.finishReason);
    rawFinishReason = await read(result.rawFinishReason);
    usage = await read(result.usage);
    const warnings = await read(result.warnings);
    for (const warning of warnings ?? []) {
      if (warning.type === 'unsupported' || warning.type === 'compatibility') {
        params.logger.warn(
          { type: warning.type, feature: warning.feature },
          'Generation setting was unsupported or coerced',
        );
      }
    }
  } catch (e) {
    throw attachStreamError(e, streamError);
  } finally {
    // Not awaited: a stalled stream may never settle its return().
    if (!iteratorDone) void Promise.resolve(iterator.return?.()).catch(noop);
  }

  const sentTextTokens = guard.estimatedTextTokens + fixedTokens;
  // A failure the provider reports itself is not a silent cut. Calling it one
  // would hide the real error, such as a bad key or a rate limit.
  const reportedFailure = streamError !== undefined || finishReason === 'error';
  if (
    params.silentlyTruncatesInput &&
    !reportedFailure &&
    isSilentlyTruncated(sentTextTokens, usage)
  ) {
    const cut = `Input was cut by the provider: it counted ${usage.inputTokens} input tokens, but about ${sentTextTokens} were sent.`;
    if (!params.hasStartedToolCalls?.(message)) throw contextOverflow(cut);
    params.logger.warn(
      {
        'event.name': 'generation.input_cut',
        generationId: id,
        sessionId: params.sessionId,
        reportedInputTokens: usage.inputTokens,
        sentTextTokens,
      },
      `${cut} The reply already called tools, so it is kept.`,
    );
  }

  // UI stream conversion may consume an error chunk without throwing. Preserve
  // the provider failure instead of misclassifying it as an empty response.
  if (message.parts.length === 0 && streamError !== undefined)
    throw streamError;

  if (message.parts.length === 0 && finishReason === 'stop') {
    if (!params.allowEmptyStop) throw new EmptyStopError();
  } else if (message.parts.length === 0) {
    throw new EmptyResponseBodyError({
      message: 'No content received during generation.',
    });
  }

  const response: StreamedGenerationOutput = {
    message: message,
    finishReason: finishReason,
    error: finishReason === 'error' ? rawFinishReason : undefined,
    usage: usage,
  };

  params.logger.trace(
    {
      'event.name': 'generation.finished',
      generationId: id,
      sessionId: params.sessionId,
      finishReason,
      partCount: message.parts.length,
      hasError: response.error !== undefined,
    },
    'Generation finished',
  );
  return response;
}

function isOutputChunk(chunk: TextStreamPart<AgentTools>): boolean {
  switch (chunk.type) {
    case 'text-delta':
    case 'reasoning-delta':
      return chunk.text.length > 0;
    case 'tool-input-delta':
      return chunk.delta.length > 0;
    case 'tool-call':
    case 'file':
    case 'reasoning-file':
      return true;
    default:
      return false;
  }
}

function untilAborted<T>(
  pending: PromiseLike<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (signal === undefined) return Promise.resolve(pending);
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(pending)
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', onAbort));
  });
}

function noop(): void {}

/**
 * Re-wraps a cause-less NoOutputGeneratedError with the error captured
 * from the stream, so classification can recurse into the provider error.
 */
export function attachStreamError(
  thrown: unknown,
  streamError: unknown,
): unknown {
  if (
    streamError instanceof Error &&
    NoOutputGeneratedError.isInstance(thrown) &&
    thrown.cause == null
  ) {
    return new NoOutputGeneratedError({
      message: thrown.message,
      cause: streamError,
    });
  }
  return thrown;
}
