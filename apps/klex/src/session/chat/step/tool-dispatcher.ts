import type { ModelMessage } from 'ai';
import { type DynamicToolUIPart, getToolName, isToolUIPart } from 'ai';

import type { ModuleLogger } from '@stagewise/logger';

import { createDataPart } from '@/session/chat/extensions/extension-api';
import {
  type ActiveToolCalls,
  normalizeJsonValue,
  ToolExecutor,
} from '@/session/interaction';
import { createInvocationEvidence } from '@/tool-provider';

import type { ExtendedUIMessage } from '../message-types';
import type { AgentTools } from '../tools';
import { markMessageChanged } from '../utils/message-revision';

/**
 * Owns at-most-once tool dispatch, tool execution, in-flight tracking, and
 * post-generation sweep logic.
 *
 * Created by the GenerationRunner. Stream updates are fed via
 * {@link onUpdate}. After generation completes (or aborts), {@link sweep}
 * catches any tool calls that were fully streamed but not yet dispatched,
 * and {@link settle} awaits all in-flight executions.
 *
 * Tools always run to completion even if the generation is aborted — the
 * internal `toolAbortController` is never aborted by this class. It is
 * exposed via {@link abortTools} for session-level shutdown only.
 */
export class ToolDispatcher {
  private readonly dispatchedToolCallIds = new Set<string>();
  private readonly toolExecutions: Promise<void>[] = [];
  private readonly terminalParts = new Map<
    string,
    | { state: 'output-available'; output: unknown }
    | { state: 'output-error'; errorText: string }
  >();
  private readonly toolExecutor: ToolExecutor;
  private readonly invocations = createInvocationEvidence();

  constructor(
    private readonly deps: {
      logger: ModuleLogger;
      tools: AgentTools;
      modelMessages: ModelMessage[];
      /** Per-tool execution timeout in ms. Defaults to 30 seconds. */
      toolTimeoutMs?: number;
      /** UUID of the session that owns this dispatcher. */
      sessionId: string;
      /** Active bounded conversation epoch for `execute_tool` spans. */
      getConversationEpoch?: () => string | undefined;
      recordToolCall?: (
        toolName: string,
        success: boolean,
        durationMs: number,
        errorType?: string,
      ) => void;
      /** Session-wide record of the calls in flight. */
      activeToolCalls?: ActiveToolCalls;
    },
  ) {
    this.toolExecutor = new ToolExecutor({
      logger: deps.logger,
      tools: deps.tools,
      modelMessages: deps.modelMessages,
      sessionId: deps.sessionId,
      ...(deps.activeToolCalls !== undefined && {
        activeToolCalls: deps.activeToolCalls,
      }),
      ...(deps.getConversationEpoch !== undefined && {
        getConversationEpoch: deps.getConversationEpoch,
      }),
      ...(deps.toolTimeoutMs !== undefined && {
        timeoutMs: deps.toolTimeoutMs,
      }),
      recordToolCall: deps.recordToolCall,
    });
  }

  /** Number of tool calls dispatched so far. */
  get dispatchedCount(): number {
    return this.dispatchedToolCallIds.size;
  }

  /**
   * Whether a tool call of this message ran or is running, so a retry would
   * run it again. A part alone cannot tell: a call can end in an error, or
   * have its whole input, without ever running.
   */
  hasStartedCalls(message: ExtendedUIMessage | null): boolean {
    return (
      message?.parts.some(
        (part) =>
          isToolUIPart(part) &&
          (part.providerExecuted
            ? part.state !== 'input-streaming'
            : this.dispatchedToolCallIds.has(part.toolCallId)),
      ) ?? false
    );
  }

  /** Number of in-flight tool executions. */
  get inFlightCount(): number {
    return this.toolExecutions.length;
  }

  /**
   * Processes a streamed message update. Dispatches any tool call parts
   * that have reached `input-available` state and haven't been dispatched yet.
   */
  onUpdate(msg: ExtendedUIMessage): void {
    this.reconcile(msg);
    for (const part of msg.parts) {
      this.dispatchToolCall(part);
    }
  }

  /**
   * Copies completed tool results onto the latest streamed message snapshot.
   * `readUIMessageStream` replaces tool-part objects as chunks arrive, so the
   * object originally dispatched may no longer be the one retained in history.
   */
  reconcile(message: ExtendedUIMessage | null): void {
    if (!message) return;
    let changed = false;
    if (this.invocations.values().length) {
      changed = true;
      message.parts = message.parts.filter(
        (part) => part.type !== ('data-mcpInvocations' as string),
      );
      message.parts.push(
        createDataPart('mcpInvocations', [
          ...this.invocations.values(),
        ]) as ExtendedUIMessage['parts'][number],
      );
    }
    for (const part of message.parts) {
      if (!isToolUIPart(part)) continue;
      const terminal = this.terminalParts.get(part.toolCallId);
      if (!terminal) continue;
      changed = true;
      if (terminal.state === 'output-available') {
        Object.assign(part, terminal);
        delete (part as DynamicToolUIPart).errorText;
      } else {
        Object.assign(part, terminal);
        delete (part as DynamicToolUIPart).output;
      }
    }
    // Tool results land after the message is pushed to history.
    if (changed) markMessageChanged(message);
  }

  /**
   * Sweeps the final message for tool calls that were fully streamed but
   * not yet dispatched (e.g. due to abort mid-stream). Returns the number
   * of additional tool calls dispatched.
   */
  sweep(message: ExtendedUIMessage | null): number {
    if (!message) return 0;
    const before = this.dispatchedToolCallIds.size;
    for (const part of message.parts) {
      this.dispatchToolCall(part);
    }
    return this.dispatchedToolCallIds.size - before;
  }

  /**
   * Waits for all in-flight tool executions to finish.
   * Includes tools dispatched during streaming AND tools dispatched by sweep.
   */
  async settle(): Promise<void> {
    await Promise.all(this.toolExecutions);
  }

  /** Aborts all in-flight tool executions. Use only during session shutdown. */
  abortTools(): void {
    this.toolExecutor.abort();
  }

  /** The abort signal passed to tool executions. */
  get toolAbortSignal(): AbortSignal {
    return this.toolExecutor.signal;
  }

  /**
   * Dispatch a single tool call for execution if it hasn't been
   * dispatched yet. Executes the tool in place — mutates the part's
   * state, output, and error fields directly on the original object.
   *
   * Guards (at-most-once execution):
   * - Not a tool UI part → skip
   * - Provider-executed → skip
   * - Not in 'input-available' state → skip (already executing or done)
   * - Already in dispatchedToolCallIds → skip (race protection)
   */
  private dispatchToolCall = (
    part: ExtendedUIMessage['parts'][number],
  ): void => {
    if (!isToolUIPart(part)) return;
    if (part.providerExecuted) return;
    if (part.state !== 'input-available') return;
    if (this.dispatchedToolCallIds.has(part.toolCallId)) return;

    // Mark as dispatched before starting execution to prevent races
    this.dispatchedToolCallIds.add(part.toolCallId);

    const toolName = getToolName(part);
    this.deps.logger.debug(
      { toolName, toolCallId: part.toolCallId, input: part.input },
      'Tool execution started',
    );

    this.toolExecutions.push(
      this.executeTool(part as DynamicToolUIPart, toolName).catch((error) => {
        // Only reached for unexpected errors that escape ToolExecutor.
        this.deps.logger.error(
          {
            toolName,
            toolCallId: part.toolCallId,
            error,
          },
          'Tool execution failed',
        );
      }),
    );
  };

  /**
   * Execute a single tool call part in place. Mutates the part's state,
   * output, and error fields directly on the original object so that
   * changes are visible in the message's parts array.
   */
  private async executeTool(
    part: DynamicToolUIPart,
    toolName: string,
  ): Promise<void> {
    const input = normalizeJsonValue(part.input);
    if (input === undefined) {
      // ToolExecutor never runs for this call, so record the failure here to
      // keep tool-call metrics complete.
      try {
        this.deps.recordToolCall?.(toolName, false, 0, 'invalid-input');
      } catch {
        // Telemetry must never change the tool result.
      }
      const terminal = {
        state: 'output-error' as const,
        errorText: 'The tool input cannot be represented as JSON.',
      };
      this.terminalParts.set(part.toolCallId, terminal);
      Object.assign(part, terminal);
      return;
    }
    const result = await this.toolExecutor.execute({
      executionId: part.toolCallId,
      name: toolName,
      input,
    });
    for (const invocation of result.mcpInvocations ?? [])
      this.invocations.add(invocation);
    if (result.status === 'success') {
      const terminal = {
        output: result.output,
        state: 'output-available' as const,
      };
      this.terminalParts.set(part.toolCallId, terminal);
      Object.assign(part, terminal);
      return;
    }
    const terminal = {
      state: 'output-error' as const,
      errorText: result.error,
    };
    this.terminalParts.set(part.toolCallId, terminal);
    Object.assign(part, terminal);
  }
}
