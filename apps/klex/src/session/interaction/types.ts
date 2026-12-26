import type { JSONValue } from '@ai-sdk/provider';
import type { ModelMessage, ToolSet } from 'ai';

import type { ModelInputCapabilities } from '@/config';
import type { SessionInboxEvent } from '@/session/inbox';
import type { McpInvocation } from '@/tool-provider';

import type { RealtimeAttachment } from './interaction';

export type InteractionMode = 'realtime';

export interface InteractionModelMetadata {
  readonly modelId: string;
  readonly displayName?: string;
  readonly contextSize: number;
  readonly inputCapabilities: ModelInputCapabilities;
}

export interface InteractionToolDescriptor {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

export interface PreparedInferenceContext {
  /** Synthetic provider-local user hello; never actual caller speech. */
  readonly startupUserGreeting?: string;
  readonly instructions: string;
  readonly messages: readonly ModelMessage[];
  readonly tools: readonly InteractionToolDescriptor[];
  readonly model: InteractionModelMetadata;
  readonly historyRevision: number;
  readonly updateWatermark: number;
}

export interface PreparedInferenceContextHandle {
  readonly context: PreparedInferenceContext;
  commit(): void;
  rollback(): void;
}

export interface InteractionUpdateEnvelope {
  readonly modelText?: string;
  readonly source?: { readonly messageId: string; readonly partIndex: number };
  readonly sequence: number;
  readonly eventId: string;
  readonly event: SessionInboxEvent;
  readonly requestResponse: boolean;
}

export interface InteractionToolRequest {
  readonly executionId: string;
  readonly name: string;
  readonly input: JSONValue;
}

export type InteractionToolResult = {
  readonly mcpInvocations?: McpInvocation[];
  readonly toolName?: string;
} & (
  | {
      readonly executionId: string;
      readonly status: 'success';
      readonly output: JSONValue;
    }
  | {
      readonly executionId: string;
      readonly status: 'error';
      readonly code:
        | 'tool-not-found'
        | 'tool-not-implemented'
        | 'timeout'
        | 'aborted'
        | 'execution-failed'
        | 'invalid-input'
        | 'invalid-output'
        | 'result-too-large';
      readonly error: string;
      readonly retryable: boolean;
    }
);

export type RealtimeCommitEvent =
  | {
      readonly type: 'session-started' | 'session-ended';
      readonly eventId: string;
      readonly timestamp: string;
      readonly reason?: string;
    }
  | {
      readonly type: 'user-transcript' | 'assistant-transcript';
      readonly eventId: string;
      readonly timestamp: string;
      readonly text: string;
      readonly interrupted?: boolean;
      /** A provider delta that carries its own spacing and may split words. */
      readonly delta?: boolean;
    }
  | {
      readonly type: 'tool-call';
      readonly eventId: string;
      readonly timestamp: string;
      readonly request: InteractionToolRequest;
    }
  | {
      readonly type: 'tool-result';
      readonly eventId: string;
      readonly timestamp: string;
      readonly result: InteractionToolResult;
    }
  | {
      readonly type: 'approximate-transcript-group';
      readonly eventId: string;
      readonly timestamp: string;
      readonly speaker: 'user' | 'assistant';
      readonly text: string;
      readonly startMs: number;
      readonly endMs: number;
    };

export type InteractionLeaseClosure =
  | { readonly type: 'released'; readonly reason?: string }
  | {
      readonly type: 'revoked';
      readonly reason:
        | 'default-session-closed'
        | 'default-session-terminated'
        | 'update-overflow';
    }
  | { readonly type: 'failed'; readonly error: unknown };

export interface InteractionLease {
  prepareUpdate?: (
    update: InteractionUpdateEnvelope,
    signal?: AbortSignal,
  ) => Promise<InteractionUpdateEnvelope>;
  readonly id: string;
  readonly sessionId: string;
  readonly mode: InteractionMode;
  readonly closed: Promise<InteractionLeaseClosure>;
  readonly updates: AsyncIterable<InteractionUpdateEnvelope>;
  bootstrap(): Promise<PreparedInferenceContextHandle>;
  acknowledgeUpdate(sequence: number): void;
  executeTool(request: InteractionToolRequest): Promise<InteractionToolResult>;
  commit(
    event: RealtimeCommitEvent,
  ): Promise<void | { readonly contextText: string }>;
  release(reason?: string, finalEvent?: RealtimeCommitEvent): Promise<void>;
}

export type ExternalInteractionContextValue =
  | string
  | number
  | boolean
  | null
  | readonly ExternalInteractionContextValue[]
  | { readonly [key: string]: ExternalInteractionContextValue };

/** Ephemeral producer-defined data, not instructions or authorization. */
export interface ExternalInteractionContext {
  readonly text?: string;
  readonly metadata?: Readonly<Record<string, ExternalInteractionContextValue>>;
}

export interface InteractionLeaseRequest {
  readonly mode: InteractionMode;
  readonly externalSessionId: string;
  readonly externalContext?: ExternalInteractionContext;
  readonly namespace: string;
  readonly signal: AbortSignal;
  readonly model: InteractionModelMetadata;
  /** Epoch ms by which the prepared context must be ready for pickup. */
  readonly deadline?: number;
}

export interface RealtimeConversationAttachment extends RealtimeAttachment {
  bootstrap(): Promise<PreparedInferenceContextHandle>;
  record(event: RealtimeCommitEvent): void;
}

export interface ConversationHost {
  attachRealtime?(
    request: InteractionLeaseRequest,
  ): Promise<RealtimeConversationAttachment>;
  acquireInteractionLease(
    request: InteractionLeaseRequest,
  ): Promise<InteractionLease>;
}

export interface SessionToolRuntime {
  readonly tools: ToolSet;
  execute(request: InteractionToolRequest): Promise<InteractionToolResult>;
}
