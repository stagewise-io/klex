/** An MCP tool that a running tool call is waiting on. */
export interface ActiveMcpCall {
  namespace: string;
  name: string;
  /** ISO timestamp of when the call started. */
  startedAt: string;
}

/** A tool call that is running right now. */
export interface ActiveToolCall {
  toolCallId: string;
  /** The tool the model called, e.g. `runInSandbox`. */
  name: string;
  /** ISO timestamp of when execution started. */
  startedAt: string;
  /** MCP tools this call is running right now, oldest first. */
  mcpCalls: ActiveMcpCall[];
}

/** A start or end of a tool call or of an MCP call it runs. Names only. */
export type ToolActivityEvent =
  | {
      readonly type: 'tool-started' | 'tool-ended';
      readonly toolCallId: string;
      readonly name: string;
    }
  | {
      readonly type: 'mcp-started' | 'mcp-ended';
      readonly toolCallId: string;
      readonly namespace: string;
      readonly name: string;
    };

export type ToolActivityListener = (event: ToolActivityEvent) => void;

/** Matches an `mcp-ended` event to its `mcp-started` event. */
export function mcpCallKey(event: {
  toolCallId: string;
  namespace: string;
  name: string;
}): string {
  return JSON.stringify([event.toolCallId, event.namespace, event.name]);
}

interface Entry {
  call: Omit<ActiveToolCall, 'mcpCalls'>;
  mcpCalls: Map<number, ActiveMcpCall>;
}

/**
 * The session's tool calls in flight, for live observers such as the admin
 * UI and voice-call ambience. Holds only names and start times, never inputs
 * or results.
 */
export class ActiveToolCalls {
  private readonly entries = new Map<number, Entry>();
  private readonly listeners = new Set<ToolActivityListener>();
  private nextKey = 0;

  /** Records a started tool call until its handle ends it. */
  start(toolCallId: string, name: string): ActiveToolCallHandle {
    const key = this.nextKey++;
    const entry: Entry = {
      call: { toolCallId, name, startedAt: new Date().toISOString() },
      mcpCalls: new Map(),
    };
    this.entries.set(key, entry);
    this.emit({ type: 'tool-started', toolCallId, name });
    return {
      startMcp: (reference) => {
        const mcpKey = this.nextKey++;
        entry.mcpCalls.set(mcpKey, {
          namespace: reference.namespace,
          name: reference.name,
          startedAt: new Date().toISOString(),
        });
        const event = {
          toolCallId,
          namespace: reference.namespace,
          name: reference.name,
        };
        this.emit({ type: 'mcp-started', ...event });
        return () => {
          if (entry.mcpCalls.delete(mcpKey))
            this.emit({ type: 'mcp-ended', ...event });
        };
      },
      end: () => {
        if (!this.entries.delete(key)) return;
        for (const call of entry.mcpCalls.values())
          this.emit({
            type: 'mcp-ended',
            toolCallId,
            namespace: call.namespace,
            name: call.name,
          });
        entry.mcpCalls.clear();
        this.emit({ type: 'tool-ended', toolCallId, name });
      },
    };
  }

  /** The calls in flight, oldest first. */
  snapshot(): ActiveToolCall[] {
    return [...this.entries.values()].map(({ call, mcpCalls }) => ({
      ...call,
      mcpCalls: [...mcpCalls.values()],
    }));
  }

  /** Observes starts and ends until the returned callback is called. */
  subscribe(listener: ToolActivityListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: ToolActivityEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Observers must never change tool execution.
      }
    }
  }
}

export interface ActiveToolCallHandle {
  /** Records an MCP call made on behalf of this tool call. */
  startMcp(reference: { namespace: string; name: string }): () => void;
  end(): void;
}
