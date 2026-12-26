import type { SpanContext } from '@opentelemetry/api';

import type { ModelPurpose } from '@/config';
import type { IntrospectionScope } from '@/introspection';
import type { Mcp } from '@/mcp';

import type { ExtensionFactory } from './chat/extensions/extension-api';
import type { ChatSessionInbox } from './chat/inbox';
import type { ExtendedUIMessage } from './chat/message-types';
import type { SessionInboxEvent } from './inbox';
import type {
  ActiveToolCall,
  ConversationHost,
  InteractionLeaseRequest,
  PreparedInferenceContextHandle,
} from './interaction';
import type { RealtimeTranscriptLine } from './interaction/realtime-transcript';

/** Stable identifier assigned to the default session. */
export const DEFAULT_SESSION_ID = 'default';

/**
 * Lifecycle status of a session, queryable by its owner.
 *
 * - `active` — the session is alive and accepting input via its inbox.
 * - `terminated` — the session has shut itself down (e.g. fatal error).
 *   The inbox is closed; the owner must not send new input.
 */
export type SessionStatus = 'active' | 'terminated';

/**
 * Fine-grained runtime state of a session, queryable for observability.
 *
 * - `working` — a turn is currently executing (generation in progress).
 * - `retrying` — all models failed; waiting in exponential backoff before retry.
 * - `success` — the most recent turn completed successfully.
 * - `idle` — inbox is empty; no turn is active.
 * - `leased` — the generation lane is held by another interaction mode
 *   (e.g. an active realtime call); chat generation is suspended.
 * - `terminated` — the session has shut down (fatal error or graceful close).
 */
export type SessionRuntimeState =
  | 'working'
  | 'retrying'
  | 'success'
  | 'idle'
  | 'leased'
  | 'terminated';

/** Active model information for a session. */
export interface SessionModelInfo {
  /** The model ID currently in use (may be a fallback model). */
  id: string | null;
  /** True when the session is on a fallback model (fallbackIndex > 0). */
  isFallback: boolean;
  /** Current fallback index (0 = default model). */
  fallbackIndex: number;
}

/**
 * Token usage with cache breakdown. Used for both per-generation (latest)
 * and cumulative (total) usage tracking.
 */
export interface Usage {
  inputTokens: number;
  outputTokens: number;
  inputCacheWriteTokens: number;
  inputCacheReadTokens: number;
}

/** A latest + total usage pair. */
export interface UsagePair {
  latest: Usage | null;
  total: Usage;
}

/** Aggregated session information exposed for observability. */
export interface SessionInfo {
  /** Stable human-readable session name used in the UI and observability. */
  name: string;
  /** Owning extension identifier for child sessions. */
  extensionIdentifier?: string;
  /** Session kind, including historical god sessions for stored transcripts. */
  kind: SessionKind;
  /** Parent session identifier for child sessions. */
  parentId: string | null;
  /** Model-selection purpose used by this session. */
  modelPurpose: ModelPurpose;
  /** Unique session identifier. The default session uses `default`. */
  id: string;
  /** Coarse lifecycle status. */
  status: SessionStatus;
  /** Fine-grained runtime state. */
  runtimeState: SessionRuntimeState;
  /** Currently active model and fallback state. */
  model: SessionModelInfo;
  /** Token usage broken down by chat generations and per-extension calls. */
  usage: {
    chat: UsagePair;
    extensions: Record<string, UsagePair>;
  };
  /** Total number of turns completed. */
  turns: number;
  /** Total number of steps executed across all turns. */
  steps: number;
  /** Tool calls running right now, oldest first. Names only, no inputs. */
  activeTools?: ActiveToolCall[];
  /** Number of messages in the session history. */
  messageCount: number;
  /** ISO timestamp of session creation. */
  createdAt: string;
  /** Live (non-terminated) child sessions spawned by this session's extensions. */
  childSessions?: ChildSessionSummary[];
  /**
   * True while the session is busy and every input since it was last idle
   * was a memory-retrieval result, i.e. memory alone woke it.
   */
  triggeredByMemoryOnly?: boolean;
}

/**
 * Activity of a child session. `name` is the stable role name, e.g.
 * `memory-retrieval`, `learning-extraction`, `learning-consolidation` or
 * `consult`.
 */
export interface ChildSessionSummary {
  id: string;
  name: string;
  extensionIdentifier?: string;
  runtimeState: SessionRuntimeState;
  childSessions?: ChildSessionSummary[];
}

/**
 * Information passed to {@link SessionHooks.onTerminated} when a session
 * shuts itself down (e.g. fatal error). The owner uses this to create a
 * replacement session and re-dispatch pending inbox events.
 */
export interface SessionTerminationInfo {
  sessionId: string;
  reason: string;
  /**
   * Inbox events that were pending (not yet consumed by a turn) when the
   * session terminated. The owner re-dispatches these to the replacement
   * session so the user does not lose input.
   */
  pendingEvents: SessionInboxEvent[];
}

/**
 * Hooks that the owner registers on a session at creation time.
 * The session fires these callbacks at lifecycle transition points.
 * All types here depend only on types already in this file, so there is
 * no circular dependency with the owner.
 */
export interface SessionHooks {
  /**
   * Called when a session self-terminates (e.g. fatal generation error).
   * NOT called during owner-initiated graceful shutdown.
   */
  onTerminated?(info: SessionTerminationInfo): void | Promise<void>;
}

/**
 * Extended {@link AgentSession} handle that exposes chat-specific capabilities.
 *
 * Owners interact with sessions through the narrow {@link AgentSession}
 * interface. Owners that need to send native messages use this wider handle to access {@link ChatSessionInbox.sendMessage}
 * and the session ID.
 */
export interface ChatSessionHandle extends AgentSession {
  /** Inbox with `sendMessage` for injecting native messages. */
  inbox: ChatSessionInbox;
  /** Unique session identifier (UUID). */
  readonly sessionId: string;
  /** Snapshot of the session's message history (shallow copy). */
  getMessages(): readonly ExtendedUIMessage[];
  /** Creates and fully starts an isolated child session. */
  createChildSession(options: ChildSessionOptions): Promise<ChildSessionHandle>;
  /** Waits until the session reaches its idle boundary or the timeout expires. */
  waitForIdle(timeoutMs: number): Promise<boolean>;
}

/**
 * This is the interface that AgentSessions must implement in order to become
 * controllable by their owner.
 *
 * Every session is a {@link ConversationHost}: the owner delegates
 * interaction-lease acquisition to the current default session.
 */
export interface AgentSession extends ConversationHost {
  /** Records passive voice evidence at a safe history boundary without waking generation. */
  recordRealtimeObservation(message: ExtendedUIMessage): void;
  /**
   * Adds a spoken line to the call's open transcript message without waking
   * generation. The message is written in place while main is idle and
   * closed at the next main step.
   */
  recordRealtimeTranscript(callId: string, line: RealtimeTranscriptLine): void;
  /** Closes the call's open transcript message, writing pending lines. */
  closeRealtimeTranscript(callId: string): void;
  /** Read-only, tool-free voice snapshot; does not acquire the generation lane. */
  prepareRealtimeContext(
    request: InteractionLeaseRequest,
    captureWatermark?: () => number,
  ): Promise<PreparedInferenceContextHandle>;
  /**
   * Current lifecycle status. The owner checks this before acquiring a lease
   * and may replace a terminated session.
   */
  readonly status: SessionStatus;

  /**
   * Start the session — spins up owned resources (e.g. the JavaScript
   * sandbox worker). Called by the owner after creation. Idempotent.
   */
  start(): Promise<void>;

  /**
   * Gracefully shut down the session — ends the session trace span and
   * releases any resources. Called by the owner during shutdown.
   *
   * After this call, `status` becomes `'terminated'`.
   */
  close(): Promise<void>;

  /**
   * Re-dispatch pending inbox events into this session. Called by the
   * owner when replacing a terminated session — the events that were
   * pending in the old session are forwarded so the user does not lose
   * input.
   */
  restorePendingEvents(events: SessionInboxEvent[]): void;

  /**
   * Snapshot of the session's current state for observability.
   * Used by the owner to aggregate session info in the introspection tree.
   */
  getSessionInfo(): SessionInfo;

  /**
   * Synchronous check that the session does no work: runtime state `idle`
   * and every live child session recursively quiescent. A terminated session
   * is quiescent. Used to acknowledge handled Push Notifications and to drain
   * before an update restart.
   */
  isQuiescent(): boolean;
}

// ---------------------------------------------------------------------------
// Session kinds and context
// ---------------------------------------------------------------------------

/**
 * The kind of session, determining its isolation level and capabilities.
 *
 * - `default` — the main execution unit. Has MCP access, subscribes to
 *   push notifications, and receives outside input.
 * - `god` — historical kind retained only for persisted transcript readers.
 * - `child` — a session spawned by an extension. No MCP, no push
 *   notifications. Input comes only from the parent extension.
 */
export type SessionKind = 'default' | 'god' | 'child';

/**
 * Context describing the session's identity and position in the session tree.
 * Extensions inspect this to decide session-specific behavior.
 */
export interface SessionContext {
  /**
   * Isolation/capability classification. Exported as `klex.session.kind`
   * at advanced telemetry and above.
   */
  kind: SessionKind;
  /**
   * Stable low-cardinality role name (`main`, `consult`, ...). The
   * session root span is named `session {name}`; per-instance identity
   * belongs in `sessionId`.
   */
  name: string;
  sessionId: string;
  /** Parent session ID (child sessions only). */
  parentId?: string;
  /**
   * Parent `ChatSession` instance ID (child sessions only). Links child
   * transcripts to the exact parent instance in `sessions.sqlite`.
   */
  parentInstanceId?: string;
  /** Extension identifier that owns a child session. */
  extensionIdentifier?: string;
  /**
   * Rotate `gen_ai.conversation.id` across bounded epochs (compaction
   * checkpoints, generation cap, and idle gap). Enabled automatically for
   * `default` and `memory-retrieval` sessions.
   */
  boundedConversation?: boolean;
  /**
   * The child's first user message is its whole task, as declared by its
   * creator. Context compaction keeps that message verbatim instead of
   * summarizing it.
   */
  firstMessageIsTask?: boolean;
}

/**
 * Options for creating a child session.
 */
export interface ChildSessionOptions {
  /**
   * Stable role name for the child (root span `session {name}`, metric
   * label). Must not contain per-instance values such as handles or IDs.
   */
  name: string;
  /** Set internally from the calling extension's identifier. */
  extensionIdentifier: string;
  extensions: ExtensionFactory[];
  /** Configured model list this child session uses. Defaults to `chat`. */
  modelPurpose?: ModelPurpose;
  /** Additional configured model lists tried after the primary list is unavailable. */
  fallbackModelPurposes?: readonly ModelPurpose[];
  /**
   * Base system prompt for the child session. Every child session must
   * explicitly declare its base prompt. Pass an empty string to suppress
   * the base prompt entirely (e.g. for a session that should only use
   * extension-contributed system prompt parts).
   */
  basePrompt: string;
  /** Lifecycle callbacks owned by the extension that spawned the child. */
  hooks?: SessionHooks;
  /**
   * Rotate exported `gen_ai.conversation.id` epochs for long-lived child
   * sessions so telemetry stays well below backend conversation limits.
   */
  boundedConversation?: boolean;
  /**
   * Set when the first user message sent to this child is its whole task
   * (one job per child). Context compaction then keeps that message
   * verbatim. Leave unset for a long-lived child that receives a stream of
   * requests: its first one is not a standing task.
   */
  firstMessageIsTask?: boolean;
}

/**
 * Handle to a child session, owned by the extension that spawned it.
 */
export interface ChildSessionHandle {
  readonly sessionId: string;
  inbox: ChatSessionInbox;
  getMessages(): readonly ExtendedUIMessage[];
  getSessionInfo(): SessionInfo;
  close(): Promise<void>;
  /** Waits until the child reaches its idle boundary or the timeout expires. */
  waitForIdle(timeoutMs: number): Promise<boolean>;
  /** See {@link AgentSession.isQuiescent}. */
  isQuiescent(): boolean;
  /** Creates and fully starts an isolated grandchild session. */
  createChildSession(options: ChildSessionOptions): Promise<ChildSessionHandle>;
}

/**
 * Per-session parameters passed to a {@link SessionFactory} when creating a
 * session. Shared deps (logging, config, modelResolver, dataDirectory) are
 * captured by the factory closure itself.
 */
export interface SessionFactoryParams {
  mcp: Mcp | null;
  sessionContext: SessionContext;
  extensionFactories: ExtensionFactory[];
  introspectionScope: IntrospectionScope;
  hooks?: SessionHooks;
  /** Configured model list this session uses. Defaults to `chat`. */
  modelPurpose?: ModelPurpose;
  /** Additional configured model lists tried after the primary list is unavailable. */
  fallbackModelPurposes?: readonly ModelPurpose[];
  /** Base system prompt for this session. */
  basePrompt: string;
  /**
   * Span that spawned the session (child sessions only). The new session's
   * root span links to it.
   */
  parentSpanContext?: SpanContext;
}

/**
 * Factory that creates a {@link ChatSessionHandle} from per-session parameters.
 * The composition root creates one closure that captures shared deps; callers
 * supply only session-specific options.
 */
export type SessionFactory = (
  params: SessionFactoryParams,
) => ChatSessionHandle;
