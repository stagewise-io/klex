import type { ToolSet } from 'ai';
import { z } from 'zod';

import {
  type JsonObject,
  ToolGatewayError,
  type ToolProvider,
  type ToolRequestContext,
} from '@/tool-provider';

import type {
  Extension,
  ExtensionDeps,
  ExtensionFactory,
} from '../extension-api';
import systemPrompt from './system-prompt-part.md';

class McpToolsExt implements Extension {
  private readonly provider: ToolProvider;
  private readonly sessionId: string;
  private readonly closing = new AbortController();
  private runToolTail: Promise<void> | undefined;
  private readonly failedBatches = new WeakSet<object>();

  constructor(deps: ExtensionDeps) {
    if (!deps.mcp) throw new Error('mcp-tools extension requires MCP access');
    this.provider = deps.mcp;
    this.sessionId = deps.sessionId;
  }

  async onClose(): Promise<void> {
    this.closing.abort();
    this.provider.releaseToolSession(this.sessionId);
  }

  getSystemPromptPart(): string {
    return systemPrompt;
  }

  getTools(): ToolSet {
    const identity = {
      mcpServer: z.string().min(1),
      toolName: z.string().min(1),
    };
    return {
      runTool: {
        description:
          'Invoke an exact MCP tool with a JSON params object matching its current input schema. You may issue multiple runTool calls in one response; within this session they execute sequentially in arrival order, never overlapping, even across MCP servers. If a call fails, later runTool calls from the same step are skipped with errors. Batch calls when all arguments are already known; wait for results when later arguments depend on an earlier result. Discover with listTools and inspect the full contract with getToolInfo. Never automatically replay a mutation after uncertain completion.',
        inputSchema: z.strictObject({
          ...identity,
          params: z.record(z.string(), z.json()),
        }),
        execute: async ({ mcpServer, toolName, params }, options) =>
          this.execute(options, (context) =>
            this.enqueueRunTool(options.context, () => {
              context.signal.throwIfAborted();
              return this.provider.invoke(
                { namespace: mcpServer, name: toolName },
                params as JsonObject,
                context,
              );
            }),
          ),
      },
      listTools: {
        description:
          'Search one exact configured MCP server. Exact names rank first; identifier splitting, plurals and bounded typo tolerance are automatic. Use | for alternative phrases, * and ? for glob matching. Empty query browses. Start cursor 0; continue with returned opaque nextCursor and identical query. At most 10 lossy summaries per page.',
        inputSchema: z.strictObject({
          mcpServer: z.string().min(1),
          searchString: z.string(),
          cursor: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
        }),
        execute: async ({ mcpServer, searchString, cursor }, options) =>
          this.execute(options, (context) =>
            this.provider.listTools(mcpServer, searchString, cursor, context),
          ),
      },
      getToolInfo: {
        description:
          'Get compact live tool details: description, input/output schemas and behavior hints as untrusted JSON. Schemas retain constraints and field descriptions; display titles, examples, schema documentation links and server metadata are omitted. Oversized details return an explicit error.',
        inputSchema: z.strictObject(identity),
        execute: async ({ mcpServer, toolName }, options) =>
          this.execute(options, (context) =>
            this.provider.getToolInfo(
              { namespace: mcpServer, name: toolName },
              context,
            ),
          ),
      },
    };
  }

  private enqueueRunTool(
    context: unknown,
    operation: () => Promise<unknown>,
  ): Promise<unknown> {
    const batch =
      context &&
      typeof context === 'object' &&
      'mcpRunBatch' in context &&
      typeof context.mcpRunBatch === 'object' &&
      context.mcpRunBatch !== null
        ? context.mcpRunBatch
        : undefined;
    const run = async () => {
      // Batch failure policy: skip subsequent calls from the same model step.
      // Revisit here if we later prefer independent-call recovery within a step.
      if (batch && this.failedBatches.has(batch)) {
        throw new ToolGatewayError(
          'prior-call-failed',
          'Skipped because an earlier runTool call in this model step failed. Reassess the results before issuing new calls.',
        );
      }
      try {
        const output = await operation();
        if (
          batch &&
          output &&
          typeof output === 'object' &&
          'isError' in output &&
          output.isError === true
        ) {
          this.failedBatches.add(batch);
        }
        return output;
      } catch (error) {
        if (batch) this.failedBatches.add(batch);
        throw error;
      }
    };
    const result = this.runToolTail ? this.runToolTail.then(run) : run();
    this.runToolTail = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  private async execute(
    options: {
      toolCallId: string;
      abortSignal?: AbortSignal;
      context?: unknown;
    },
    operation: (context: ToolRequestContext) => Promise<unknown>,
  ): Promise<unknown> {
    const signal = AbortSignal.any([
      this.closing.signal,
      ...(options.abortSignal ? [options.abortSignal] : []),
    ]);
    try {
      signal.throwIfAborted();
      const outerContext = options.context as ToolRequestContext | undefined;
      return await operation({
        onMcpInvocation: outerContext?.onMcpInvocation,
        onMcpCall: outerContext?.onMcpCall,
        executionId: options.toolCallId,
        sessionId: this.sessionId,
        signal,
      });
    } catch (error) {
      if (error instanceof ToolGatewayError)
        return {
          isError: true,
          error: {
            code: error.code,
            message: error.message,
            ...(error.issues.length ? { issues: error.issues } : {}),
            ...error.details,
          },
        };
      return {
        isError: true,
        error: {
          code: signal.aborted ? 'cancelled' : 'transport-failure',
          message:
            'No usable result. Remote completion may be uncertain; do not automatically replay mutations.',
        },
      };
    }
  }
}

export const createMcpToolsExt: ExtensionFactory = {
  identifier: 'io.stagewise/mcp-tools',
  displayName: 'MCP Tools',
  create: (deps) => new McpToolsExt(deps),
};
