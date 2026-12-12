import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

import {
  OAuthClientFlowError,
  OAuthError,
  type ReadResourceResult,
  type Resource,
  type ResourceTemplateType,
  SdkHttpError,
  UnauthorizedError,
} from '@modelcontextprotocol/client';
import { z } from 'zod';

import type { ModuleLogger, RootLogger } from '@stagewise/logger';
import type {
  EventDescriptor,
  EventOccurrence,
} from '@stagewise/mcp-extension-events';
import type {
  PushNotification,
  PushNotificationNotification,
} from '@stagewise/mcp-extension-push-notifications';
import {
  type RealtimeMediaClientAcceptResult,
  type RealtimeMediaExtensionCapability,
  type RealtimeMediaNotification,
  realtimeMediaVideoNegotiated,
} from '@stagewise/mcp-extension-realtime-media';

import type { BotIssueReporter } from '@/bot-issues';
import type { CloudConnectivity } from '@/cloud-connectivity';
import {
  type Config,
  ConfigValidationError,
  type HttpServerConfig,
  type McpEventSubscription,
  type McpServerConfig,
} from '@/config';
import {
  createInboundEventSourceRegistry,
  type InboundEvent,
  type InboundEventSourceRegistry,
} from '@/mcp/inbound-event';
import {
  createInMemoryPushNotificationInbox,
  type PushNotificationInbox,
} from '@/mcp/push-notification-inbox';
import {
  type JsonObject,
  type JsonValue,
  parseToolSearchOptions,
  type ToolDescription,
  type ToolProvider,
  type ToolReference,
  type ToolRequestContext,
  type ToolSearchOptions,
  type ToolSearchResult,
  type ToolSnapshot,
  toolSearchLimit,
} from '@/tool-provider';

import {
  connectMcpServer,
  McpAuthorizationRequiredError,
  type McpConnection,
  type McpConnectionFactory,
  type McpServerMetadata,
  shouldUseAutomaticOAuth,
} from './connection';
import {
  createEventsSource,
  type EventSubscriptionStatus,
  type EventsSource,
} from './events-source';
import type { OAuthAuthorizationSessionFactory } from './oauth/callback';
import {
  cloudCallbackUrl,
  createAgentClientMetadataUrlResolver,
  createCloudOAuthAuthorizationSessionFactory,
} from './oauth/cloud-callback';
import { LocalOAuthAuthorizationCoordinator } from './oauth/coordinator';
import { LocalOAuthCallbackReceiver } from './oauth/local-callback';
import {
  McpPendingAuthorizationRegistry,
  type PendingAuthorization,
} from './oauth/pending-authorizations';
import { LocalBrowserOAuthPresenter } from './oauth/presenter';
import {
  type RegisteredOAuthClient,
  saveRegisteredOAuthClient,
} from './oauth/register-client';
import { revokeOAuthCredentials } from './oauth/revocation';
import { McpDraftOAuthStore, McpOAuthStore } from './oauth/store';
import {
  buildMcpRegistry,
  canonicalConfigSignature,
  type McpRegistry,
  normalizeCallToolResult,
} from './registry';

const RETRY_INITIAL_MS = 1_000;
const RETRY_MAX_MS = 30_000;
/**
 * Post-connect 401 reconnects allowed within the window before the server is
 * marked `authorization_required`. A successful connect resets the regular
 * backoff, so a server that accepts `initialize` but rejects every request
 * would otherwise reconnect every second.
 */
const MAX_UNAUTHORIZED_RECONNECTS = 3;
const UNAUTHORIZED_RECONNECT_WINDOW_MS = 10 * 60_000;
const EVENT_PAGE_SIZE = 100;
/**
 * How long `requestAuthorization` waits for a connection attempt to reach the
 * authorization step and publish a pending entry.
 */
const AUTHORIZATION_MATERIALIZE_TIMEOUT_MS = 15_000;
/**
 * Upper bound on a draft's life. Its first attempt ends sooner on its own
 * (a parked authorization expires after 15 minutes); this also ends drafts
 * nobody started or retried.
 */
const DRAFT_TTL_MS = 20 * 60_000;

export interface McpPushNotification {
  namespace: string;
  event: PushNotification;
  /** Original semantic event, excluding delivery bookkeeping at rendering time. */
  occurrence?: EventOccurrence;
}

export type McpPushNotificationListener = (
  event: McpPushNotification,
) => void | Promise<void>;

export interface McpRealtimeMediaNotification {
  namespace: string;
  notification: RealtimeMediaNotification;
}

export interface McpResourceUpdatedNotification {
  /** MCP server namespace that fired the update. */
  namespace: string;
  /** URI of the resource that was updated. */
  uri: string;
}

export type McpResourceUpdatedListener = (
  event: McpResourceUpdatedNotification,
) => void | Promise<void>;

export type McpRealtimeMediaNotificationListener = (
  event: McpRealtimeMediaNotification,
) => void | Promise<void>;

export interface McpRealtimeMediaAvailability {
  namespace: string;
  available: boolean;
}

export type McpRealtimeMediaAvailabilityListener = (
  event: McpRealtimeMediaAvailability,
) => void | Promise<void>;

/**
 * Connection status of an MCP server.
 * - `connected` — connection is active and tools are available.
 * - `connecting` — a connection attempt is in progress.
 * - `authorization_required` — OAuth consent is required but could not be completed.
 * - `approval_required` — Saved by the bot, awaiting human approval before connecting.
 * - `authorizing` — an interactive OAuth authorization is in progress.
 * - `error` — the connection failed and is awaiting retry.
 * - `disconnected` — the server is not configured or was removed.
 */
export type McpConnectionStatus =
  | 'connected'
  | 'connecting'
  | 'authorization_required'
  | 'approval_required'
  | 'authorizing'
  | 'error'
  | 'disconnected';

/** A single MCP server with its config and connection status. */
export interface McpServerInfo extends McpServerMetadata {
  /** Unique namespace / server name. */
  name: string;
  /** Current connection status. */
  status: McpConnectionStatus;
  /** Number of tools exposed by this server (0 if not connected). */
  toolCount: number;
  /** Prompt count when known (pending servers expose none). */
  promptCount?: number;
  /** Combined count of resources and resource templates (0 if not connected or not yet fetched). */
  resourceCount: number;
  /** Whether the server supports Push Notifications. */
  supportsPushNotifications: boolean;
  supportsEvents?: boolean;
  eventSubscriptions?: EventSubscriptionStatus[];
  /** Whether the server supports Realtime Media. */
  supportsRealtimeMedia: boolean;
  /** Whether the server supports resource subscriptions. */
  supportsResourceSubscription: boolean;
  /** Server type: stdio or http. */
  transport: 'stdio' | 'http';
  /** Configured server URL when transport is 'http'. */
  url?: string;
  /** Configured HTTP header names. Values are never exposed. */
  headerNames: string[];
  /**
   * Whether this server can be authorized interactively at all — an HTTP
   * server without explicitly configured credentials.
   */
  usesInteractiveOAuth: boolean;
  /**
   * Live cloud authorization waiting for a relayed callback, if any. `null`
   * while `status` is `authorizing` means the local browser flow is driving it.
   * Never carries the authorization URL or the OAuth `state`.
   */
  authorization: McpServerAuthorizationInfo | null;
  /** Last connection failure, sanitized. Cleared on a successful connect. */
  lastError: McpServerErrorInfo | null;
  /** ISO timestamp of the next scheduled reconnect attempt, if one is armed. */
  nextRetryAt: string | null;
  /**
   * First successful connect to this name and URL (ISO), persisted with the
   * server's OAuth state. Survives revocation; a URL change or removal resets
   * it. Always null for stdio servers.
   */
  connectedAt: string | null;
  /** When the server was added to the config (ISO). Null for older entries. */
  addedAt: string | null;
}

/** Authorization state embedded in an MCP server status. */
export interface McpServerAuthorizationInfo {
  /** Opaque identifier, safe to expose. */
  id: string;
  createdAt: string;
  expiresAt: string;
}

/** Sanitized description of the last failed connection attempt. */
export interface McpServerErrorInfo {
  name: string;
  message: string;
  /** ISO timestamp of the failure. */
  at: string;
}

/** Record of a tool call made to an MCP server. */
export interface McpToolCallRecord {
  /** Unique record ID. */
  id: string;
  /** MCP server namespace. */
  namespace: string;
  /** Tool name that was called. */
  toolName: string;
  /** Input arguments passed to the tool. */
  input: JsonObject;
  /** Result returned by the tool (null if the call has not completed yet). */
  result: JsonValue | null;
  /** True if the tool call resulted in an error. */
  isError: boolean;
  /** Session ID that initiated the call, if known. */
  sessionId: string | null;
  /** ISO timestamp when the call was initiated. */
  startedAt: string;
  /** ISO timestamp when the call completed, if it has. */
  finishedAt: string | null;
}

export interface McpEventWatch extends EventSubscriptionStatus {
  watchId: string;
  server: string;
}

export interface Mcp extends ToolProvider {
  listMcpEvents(
    server: string,
    options?: { name?: string; cursor?: string; signal?: AbortSignal },
  ): Promise<{ events: EventDescriptor[]; nextCursor?: string }>;
  watchMcpEvents(
    server: string,
    name: string,
    args?: Record<string, unknown>,
  ): Promise<{ watch: McpEventWatch; alreadyExisted: boolean }>;
  unwatchMcpEvents(watchId: string): Promise<{ removed: boolean }>;
  getEventWatches(): McpEventWatch[];
  start(): Promise<void>;
  /**
   * Holds an HTTP server in memory until its first connect, driven by
   * `requestAuthorization`, succeeds; then it is written to the config. Any
   * other end of that first attempt discards it with its OAuth state. A draft
   * is not listed, has no tools, and does not survive a restart. Re-adding a
   * draft's name replaces it.
   */
  addDraftServer(name: string, server: HttpServerConfig): Promise<void>;
  /** Removes configuration, cancels authorization, and forgets/revokes OAuth credentials. */
  removeServer(namespace: string): Promise<void>;
  onPushNotification(listener: McpPushNotificationListener): () => void;
  /**
   * Whether Push Notifications were delivered to listeners but not yet
   * acknowledged to their server. Delivery is at-least-once: events stay
   * unacknowledged until the agent handled them.
   */
  hasUnacknowledgedEvents(): boolean;
  /**
   * Acknowledges every delivered Push Notification. Call only once the agent
   * finished handling them (no running turn anywhere), so a crash before this
   * point makes the server redeliver them instead of losing them. Events of a
   * disconnected server stay pending until a later call.
   */
  acknowledgeDeliveredEvents(): Promise<void>;
  /**
   * Stops accepting Push Notifications for the rest of the process lifetime.
   * New events are neither delivered nor acknowledged, so the server keeps
   * them for the next process. Used before an update restart.
   */
  pausePushDelivery(): void;
  onRealtimeMediaNotification(
    listener: McpRealtimeMediaNotificationListener,
  ): () => void;
  onRealtimeMediaAvailability(
    listener: McpRealtimeMediaAvailabilityListener,
  ): () => void;
  /** Subscribes to resource-updated notifications from all MCP servers. */
  onResourceUpdated(listener: McpResourceUpdatedListener): () => void;
  /** Subscribes to change notifications for a resource on a specific server. */
  subscribeResource(
    namespace: string,
    uri: string,
    signal: AbortSignal,
  ): Promise<void>;
  /** Unsubscribes from change notifications for a resource on a specific server. */
  unsubscribeResource(
    namespace: string,
    uri: string,
    signal: AbortSignal,
  ): Promise<void>;
  /** Whether a server supports resource subscriptions. */
  supportsResourceSubscription(namespace: string): boolean;
  acceptRealtimeMediaSession(
    namespace: string,
    sessionId: string,
  ): Promise<RealtimeMediaClientAcceptResult>;
  /** True when both Klex and the server advertise realtime video. */
  realtimeMediaVideoNegotiated(namespace: string): boolean;
  rejectRealtimeMediaSession(
    namespace: string,
    sessionId: string,
  ): Promise<void>;
  endRealtimeMediaSession(namespace: string, sessionId: string): Promise<void>;
  close(): Promise<void>;

  /** Returns the current status of all configured MCP servers. */
  getServerStatuses(): McpServerInfo[];
  /** Returns the recorded history of tool calls to MCP servers. */
  getToolCallHistory(): McpToolCallRecord[];

  /**
   * Produces an authorization request for a configured MCP server, re-driving a
   * connection attempt when no request is pending. An explicit client replaces
   * credentials and restarts authorization; otherwise a live request is reused.
   */
  requestAuthorization(
    serverName: string,
    client?: RegisteredOAuthClient,
  ): Promise<RequestAuthorizationResult>;
  /** Delivers OAuth callback parameters for a pending authorization. */
  completeAuthorization(
    state: string,
    params: URLSearchParams,
  ): 'accepted' | 'unknown';
  /**
   * Cancels the pending authorization of a server. Returns false when the
   * server has none.
   */
  cancelAuthorization(serverName: string): boolean;
  /** Lists resources and resource templates from the given MCP server.
   * When `cursor` is provided, returns a single page of resources plus
   * `nextCursor` for the next page. When omitted, auto-aggregates all pages.
   * Resource templates are always auto-aggregated (typically few in number). */
  listResources(
    namespace: string,
    cursor?: string,
  ): Promise<{
    resources: Resource[];
    resourceTemplates: ResourceTemplateType[];
    nextCursor?: string;
  }>;
  /** Reads a single resource by URI from the given MCP server. */
  readResource(namespace: string, uri: string): Promise<ReadResourceResult>;
}

export type RequestAuthorizationResult =
  | { outcome: 'pending'; authorization: PendingAuthorization }
  /** No such MCP server is configured. */
  | { outcome: 'not_found' }
  /** The server requires approval before connecting. */
  | { outcome: 'approval_required' }
  /** A stdio server, which never speaks OAuth. */
  | { outcome: 'unsupported_transport' }
  /** The server carries an explicitly configured `Authorization` header. */
  | { outcome: 'manual_credentials' }
  /** The server is already connected, so nothing needs authorizing. */
  | { outcome: 'already_connected' }
  /** The MCP module is not running, so no attempt can be driven. */
  | { outcome: 'not_running' }
  /** The cloud authorization channel is not usable right now. */
  | { outcome: 'unavailable' }
  /** The connection attempt did not reach the authorization step in time. */
  | { outcome: 'timeout' }
  /**
   * The attempt failed before it produced an authorization. `message` is a
   * fixed public sentence, never upstream text.
   */
  | { outcome: 'connect_failed'; message: string };

export interface McpDependencies {
  logging: RootLogger;
  config: Config;
  realtimeMediaCapability?: RealtimeMediaExtensionCapability;
  dataDirectory: string;
  connect?: McpConnectionFactory;
  cloudConnectivity?: CloudConnectivity;
  /**
   * Injection seam for tests that replace `connect`: a supplied registry lets a
   * fake connection factory park authorizations the way the real one does.
   */
  pendingAuthorizations?: McpPendingAuthorizationRegistry;
  /** Injection seam for tests that replace `connect`: the persistent OAuth store. */
  oauthStore?: McpOAuthStore;
  issues?: BotIssueReporter;
}

interface PushNotificationWorker {
  connection: McpConnection;
  controller: AbortController;
  notifications: PushNotificationNotification[];
  queue: Promise<void>;
  recovered: boolean;
  /**
   * Recovery left events pending: a page whose events were all still in
   * flight, or events no listener handled. Recovery resumes after the next
   * acknowledgement flush or listener registration.
   */
  recoveryBlocked: boolean;
  /** A listener registered while the initial recovery was still running. */
  listenerAddedDuringRecovery: boolean;
}

interface RealtimeMediaWorker {
  connection: McpConnection;
  controller: AbortController;
}

interface McpConnectionAttempt {
  controller: AbortController;
  /**
   * Resolves when the attempt ends: `connected`, `superseded`, or the error
   * it failed with.
   */
  settled?: Promise<unknown>;
  /** Connected, not yet published: a draft is being saved. */
  connection?: McpConnection;
  /** `connection` closed before it was published. */
  disconnected?: boolean;
}

interface McpDraftServer {
  /** As submitted, environment placeholders kept, for the config write. */
  raw: HttpServerConfig;
  /** Environment-resolved, for the runtime. */
  config: HttpServerConfig;
  /** Memory-only OAuth state until the draft is saved. */
  oauthStore: McpDraftOAuthStore;
  expiry: ReturnType<typeof setTimeout>;
  /**
   * Its config write was accepted: it ends with its attempt, saved or (when
   * the write fails) dropped, not with a cancel, expiry or deadline.
   */
  saving?: boolean;
}

interface ResourceCatalogBudget {
  entries: number;
  bytes: number;
}

interface ResourceSubscriptionEntry {
  count: number;
  operation: Promise<void>;
  subscribedConnection: McpConnection | undefined;
  retryAttempt: number;
  retryTimer: ReturnType<typeof setTimeout> | undefined;
}

interface McpServerRuntime {
  namespace: string;
  config: McpServerConfig;
  signature: string;
  status: Exclude<McpConnectionStatus, 'disconnected'>;
  connection?: McpConnection;
  attempt?: McpConnectionAttempt;
  /** Aborted with the runtime so a removed server gets no late client writes. */
  clientSetup?: AbortController;
  retryAttempt: number;
  retryTimer?: ReturnType<typeof setTimeout>;
  unauthorizedReconnects?: number;
  lastUnauthorizedAt?: number;
  lastError?: McpServerErrorInfo;
  nextRetryAt?: string;
  /** Cached combined count of resources + resource templates, refreshed after connect. */
  resourceCount: number;
  /** Set while this runtime drives a draft's first attempt. */
  draft?: McpDraftServer;
}

class McpModule implements Mcp {
  private readonly servers = new Map<string, McpServerRuntime>();
  private readonly removals = new Map<string, Promise<void>>();
  private readonly eventsSources = new Map<
    string,
    { source: EventsSource; unregister: () => void }
  >();
  private readonly eventWorkers = new Map<string, PushNotificationWorker>();
  /** Serializes deduplication and delivery across worker replacement. */
  private readonly eventCommitQueues = new Map<string, Promise<void>>();
  private readonly eventListeners = new Set<McpPushNotificationListener>();
  /** Per namespace: event ids delivered to listeners but not acknowledged. */
  private readonly deliveredUnacked = new Map<string, Set<string>>();
  private pushDeliveryPaused = false;
  /**
   * Every inbound event source (Push Notifications today) registers here, so
   * quiescence flushing and pausing treat all origins equally.
   */
  private readonly inboundSources: InboundEventSourceRegistry =
    createInboundEventSourceRegistry();
  private readonly realtimeWorkers = new Map<string, RealtimeMediaWorker>();
  private readonly realtimeListeners =
    new Set<McpRealtimeMediaNotificationListener>();
  private readonly realtimeAvailabilityListeners =
    new Set<McpRealtimeMediaAvailabilityListener>();
  private readonly resourceUpdatedListeners =
    new Set<McpResourceUpdatedListener>();
  /** Tracks reference-counted desired subscriptions. Survives disconnects. */
  private readonly resourceSubscriptions = new Map<
    string,
    Map<string, ResourceSubscriptionEntry>
  >();
  private readonly realtimeAvailableNamespaces = new Set<string>();
  private registry: McpRegistry = new Map();
  private started = false;
  private readonly drafts = new Map<string, McpDraftServer>();
  /** First-connect times by OAuth store key (`namespace\0url`). */
  private readonly connectedAt = new Map<string, string>();
  /** In-flight first-connect writes and draft saves; `close()` waits for them. */
  private readonly stamping = new Set<Promise<unknown>>();
  private readonly authorizationRequests = new Map<
    string,
    Promise<RequestAuthorizationResult>
  >();
  private unsubscribe: (() => void) | undefined;
  /** Recorded tool call history (newest first). */
  private readonly toolCallHistory: McpToolCallRecord[] = [];
  /** Maximum number of tool call records to keep. */
  private static readonly MAX_TOOL_CALL_HISTORY = 500;
  /** Protects automatic resource aggregation from a server with endless cursors. */
  private static readonly MAX_RESOURCE_PAGES = 10_000;
  private static readonly MAX_RESOURCE_CATALOG_ENTRIES = 10_000;
  private static readonly MAX_RESOURCE_CATALOG_BYTES = 5 * 1024 * 1024;

  constructor(
    private readonly deps: {
      logger: ModuleLogger;
      config: Config;
      pushNotificationInbox: PushNotificationInbox;
      realtimeMediaCapability: RealtimeMediaExtensionCapability | undefined;
      connect: McpConnectionFactory;
      cloudConnectivity: CloudConnectivity | undefined;
      pendingAuthorizations: McpPendingAuthorizationRegistry;
      issues?: BotIssueReporter;
      removeOAuth: (namespace: string) => Promise<number>;
      closeOAuth: () => Promise<void>;
      loadConnectedAt: (
        at: string,
        legacyKeys: ReadonlySet<string>,
      ) => Promise<Map<string, string>>;
      markConnected: (storeKey: string, at: string) => Promise<string>;
      clearConnectedAt: (namespace: string) => Promise<void>;
      createDraftOAuthStore: () => McpDraftOAuthStore;
      discardDraftOAuth: (namespace: string, store: McpDraftOAuthStore) => void;
      configureOAuthClient: (
        serverName: string,
        serverUrl: string,
        client: RegisteredOAuthClient,
        signal: AbortSignal,
        store?: McpOAuthStore,
      ) => Promise<void>;
    },
  ) {
    this.inboundSources.register({
      origin: 'push-notifications',
      hasUnsettled: () => this.hasUnacknowledgedPushEvents(),
      settleDelivered: () => this.acknowledgeDeliveredPushEvents(),
      pause: () => this.pausePushSource(),
    });
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    try {
      // Servers saved without `addedAt` predate the stamp; only their token
      // entries may count as connected without a connect.
      const legacyKeys = new Set(
        Object.entries(this.deps.config.getMcpServers()).flatMap(
          ([name, server]) =>
            'url' in server && !server.addedAt
              ? [oauthStoreKey(name, server.url)]
              : [],
        ),
      );
      const loaded = await this.deps.loadConnectedAt(
        new Date().toISOString(),
        legacyKeys,
      );
      for (const [key, at] of loaded)
        if (!this.connectedAt.has(key)) this.connectedAt.set(key, at);
    } catch (error) {
      this.deps.logger.warn(
        { error: safeDiagnosticError(error) },
        'MCP connect history could not be read',
      );
    }
    if (!this.started) return;
    this.unsubscribe = this.deps.config.subscribe(() => {
      this.scheduleReconcile(this.deps.config.getMcpServers());
    });
    const configuredServerCount = Object.keys(
      this.deps.config.getMcpServers(),
    ).length;
    this.scheduleReconcile(this.deps.config.getMcpServers());
    this.deps.logger.info(
      { configuredServerCount },
      'MCP started; environment reconciliation continues in background',
    );
  }

  async addDraftServer(name: string, server: HttpServerConfig): Promise<void> {
    if (!shouldUseAutomaticOAuth(server) || server.approvalRequired === true)
      throw new ConfigValidationError(
        'A draft MCP server must use automatic OAuth and need no approval',
      );
    await this.removals.get(name)?.catch(() => undefined);
    const persisted = this.deps.config.get?.()?.mcpServers ?? {};
    if (
      Object.hasOwn(persisted, name) ||
      Object.hasOwn(this.deps.config.getMcpServers(), name)
    )
      throw new ConfigValidationError(`MCP server '${name}' already exists`, {
        code: 'already_exists',
      });
    const previous = this.drafts.get(name);
    if (previous) this.dropDraft(name, previous);
    const raw = structuredClone(server);
    const draft: McpDraftServer = {
      raw,
      config: this.deps.config.resolveEnvironment(raw),
      oauthStore: this.deps.createDraftOAuthStore(),
      expiry: setTimeout(() => {
        this.dropDraft(name, draft);
        this.deps.logger.info({ namespace: name }, 'MCP server draft expired');
      }, DRAFT_TTL_MS),
    };
    draft.expiry.unref?.();
    this.drafts.set(name, draft);
  }

  removeServer(namespace: string): Promise<void> {
    const draft = this.drafts.get(namespace);
    if (draft && !this.deps.config.getMcpServers()[namespace]) {
      this.dropDraft(namespace, draft);
      return Promise.resolve();
    }
    const pending = this.removals.get(namespace);
    if (pending) return pending;
    const removal = Promise.resolve()
      .then(async () => {
        let notFound: ConfigValidationError | undefined;
        try {
          await this.deps.config.removeMcpServer(namespace);
        } catch (error) {
          if (
            !(error instanceof ConfigValidationError) ||
            error.code !== 'not_found'
          )
            throw error;
          notFound = error;
        }
        this.cancelPendingAuthorization(namespace);
        const runtime = this.servers.get(namespace);
        if (runtime) {
          const connection = this.invalidateRuntime(runtime);
          if (connection) this.closeConnection(connection, namespace);
        }
        this.publishRegistry();
        const removed = await this.deps.removeOAuth(namespace);
        this.forgetConnectedAt(namespace);
        // A failed credential write can be retried after configuration removal.
        if (notFound && removed === 0) throw notFound;
      })
      .finally(() => {
        this.removals.delete(namespace);
        // A replacement with the same name must wait until old credentials are gone.
        this.scheduleReconcile(this.deps.config.getMcpServers());
      });
    this.removals.set(namespace, removal);
    return removal;
  }

  /**
   * Ends a draft at once: its attempt, client setup and parked authorization
   * stop, and its memory-only OAuth state is dropped (tokens are revoked in
   * the background). Nothing of a draft is on disk, so nothing can fail. A
   * draft whose config entry is already being written is no longer listed in
   * `drafts`; only its own failed save drops it then.
   */
  private dropDraft(name: string, draft: McpDraftServer): void {
    if (this.drafts.get(name) === draft) this.drafts.delete(name);
    clearTimeout(draft.expiry);
    const runtime = this.servers.get(name);
    if (runtime?.draft === draft) {
      this.cancelPendingAuthorization(name);
      const connection = this.invalidateRuntime(runtime);
      if (connection) this.closeConnection(connection, name);
    }
    this.deps.discardDraftOAuth(name, draft.oauthStore);
    this.publishRegistry();
  }

  /** Forgets every first-connect time of a namespace, in memory and on disk. */
  private forgetConnectedAt(namespace: string): void {
    let known = false;
    for (const key of [...this.connectedAt.keys()])
      if (key.startsWith(`${namespace}\u0000`)) {
        this.connectedAt.delete(key);
        known = true;
      }
    if (!known) return;
    const clearing = this.deps
      .clearConnectedAt(namespace)
      .catch((error: unknown) =>
        this.deps.logger.warn(
          { error: safeDiagnosticError(error), namespace },
          'MCP connect history could not be cleared',
        ),
      )
      .finally(() => this.stamping.delete(clearing));
    this.stamping.add(clearing);
  }

  onPushNotification(listener: McpPushNotificationListener): () => void {
    this.eventListeners.add(listener);
    // Events left pending during a listener gap have no delivered id to
    // flush, so a new listener is what re-drives their recovery.
    for (const worker of this.eventWorkers.values()) {
      if (!worker.recovered) worker.listenerAddedDuringRecovery = true;
      else if (worker.recoveryBlocked) this.scheduleRecovery(worker);
    }
    let subscribed = true;
    return () => {
      if (!subscribed) return;
      subscribed = false;
      this.eventListeners.delete(listener);
    };
  }

  hasUnacknowledgedEvents(): boolean {
    return this.inboundSources.hasUnsettled();
  }

  acknowledgeDeliveredEvents(): Promise<void> {
    return this.inboundSources.settleAll();
  }

  pausePushDelivery(): void {
    this.inboundSources.pauseAll();
  }

  private hasUnacknowledgedPushEvents(): boolean {
    for (const [namespace, ids] of this.deliveredUnacked) {
      // A removed server can never receive the ACK; it must not block.
      if (ids.size > 0 && this.servers.has(namespace)) return true;
    }
    return false;
  }

  private async acknowledgeDeliveredPushEvents(): Promise<void> {
    const flushes: Promise<void>[] = [];
    for (const [namespace, ids] of this.deliveredUnacked) {
      if (ids.size === 0) continue;
      const worker = this.eventWorkers.get(namespace);
      if (!worker || !this.isCurrentWorker(worker)) continue;
      // Snapshot synchronously: the caller checked quiescence in this tick.
      const eventIds = [...ids];
      // Keep these ids in flight until ACK succeeds. Concurrent recovery
      // must not mistake a pending flush for an already-acknowledged event.
      const flush = worker.queue.then(async () => {
        await this.acknowledgeEvents(worker, eventIds);
        if (!this.isCurrentWorker(worker)) return;
        for (const eventId of eventIds) ids.delete(eventId);
        if (worker.recoveryBlocked && !this.pushDeliveryPaused) {
          await this.recoverEvents(worker).catch((error: unknown) => {
            this.deps.logger.warn(
              { error, namespace },
              'Push Notification recovery after acknowledgement failed',
            );
            this.retryRecoveryLater(worker, 1);
          });
        }
      });
      worker.queue = flush.catch(() => undefined);
      flushes.push(flush);
    }
    await Promise.all(flushes);
  }

  /**
   * Re-runs recovery on the worker queue, serialized with ingestion. A
   * failed run retries with backoff: events left pending during a listener
   * gap have no delivered id, so no ACK flush would re-drive them.
   */
  private scheduleRecovery(worker: PushNotificationWorker, attempt = 0): void {
    // Before the initial recovery, the worker loop recovers on its own.
    if (!worker.recovered) return;
    worker.queue = worker.queue.then(async () => {
      if (
        !this.isCurrentWorker(worker) ||
        !worker.recoveryBlocked ||
        this.pushDeliveryPaused
      ) {
        return;
      }
      await this.recoverEvents(worker).catch((error: unknown) => {
        this.deps.logger.warn(
          { error, namespace: worker.connection.namespace, attempt },
          'Push Notification recovery failed; retrying',
        );
        this.retryRecoveryLater(worker, attempt + 1);
      });
    });
  }

  /** Schedules a recovery retry off the queue so ingestion is not blocked. */
  private retryRecoveryLater(
    worker: PushNotificationWorker,
    attempt: number,
  ): void {
    // The failed page may have stopped mid-way; keep recovery armed.
    worker.recoveryBlocked = true;
    void abortableDelay(
      Math.min(RETRY_INITIAL_MS * 2 ** (attempt - 1), RETRY_MAX_MS),
      worker.controller.signal,
    )
      .then(() => {
        if (this.isCurrentWorker(worker)) {
          this.scheduleRecovery(worker, attempt);
        }
      })
      .catch(() => undefined);
  }

  private pausePushSource(): void {
    if (this.pushDeliveryPaused) return;
    this.pushDeliveryPaused = true;
    for (const worker of this.eventWorkers.values()) {
      worker.notifications.length = 0;
    }
    this.deps.logger.info(
      'Push Notification delivery paused; new events stay on their servers',
    );
  }

  private markDelivered(namespace: string, eventIds: readonly string[]): void {
    let ids = this.deliveredUnacked.get(namespace);
    if (!ids) {
      ids = new Set();
      this.deliveredUnacked.set(namespace, ids);
    }
    for (const id of eventIds) ids.add(id);
  }

  onRealtimeMediaNotification(
    listener: McpRealtimeMediaNotificationListener,
  ): () => void {
    this.realtimeListeners.add(listener);
    let subscribed = true;
    return () => {
      if (!subscribed) return;
      subscribed = false;
      this.realtimeListeners.delete(listener);
    };
  }

  onRealtimeMediaAvailability(
    listener: McpRealtimeMediaAvailabilityListener,
  ): () => void {
    this.realtimeAvailabilityListeners.add(listener);
    let subscribed = true;
    return () => {
      if (!subscribed) return;
      subscribed = false;
      this.realtimeAvailabilityListeners.delete(listener);
    };
  }

  onResourceUpdated(listener: McpResourceUpdatedListener): () => void {
    this.resourceUpdatedListeners.add(listener);
    let subscribed = true;
    return () => {
      if (!subscribed) return;
      subscribed = false;
      this.resourceUpdatedListeners.delete(listener);
    };
  }

  async subscribeResource(
    namespace: string,
    uri: string,
    signal: AbortSignal,
  ): Promise<void> {
    const connection = this.requireConnection(namespace);
    if (!connection.supportsResourceSubscription) {
      throw new Error(
        `MCP server '${namespace}' does not support resource subscriptions`,
      );
    }

    const subscriptions = this.getResourceSubscriptions(namespace);
    let entry = subscriptions.get(uri);
    if (!entry) {
      entry = {
        count: 0,
        operation: Promise.resolve(),
        subscribedConnection: undefined,
        retryAttempt: 0,
        retryTimer: undefined,
      };
      subscriptions.set(uri, entry);
    }

    entry.count++;
    try {
      await this.queueResourceSubscriptionTransition(
        namespace,
        uri,
        entry,
        signal,
      );
    } catch (error) {
      entry.count--;
      void this.queueResourceSubscriptionTransition(
        namespace,
        uri,
        entry,
        AbortSignal.timeout(30_000),
      ).catch(() => undefined);
      throw error;
    }
  }

  async unsubscribeResource(
    namespace: string,
    uri: string,
    signal: AbortSignal,
  ): Promise<void> {
    const entry = this.resourceSubscriptions.get(namespace)?.get(uri);
    if (!entry || entry.count === 0) return;
    entry.count--;
    await this.queueResourceSubscriptionTransition(
      namespace,
      uri,
      entry,
      signal,
    );
  }

  supportsResourceSubscription(namespace: string): boolean {
    return this.requireConnection(namespace).supportsResourceSubscription;
  }

  async acceptRealtimeMediaSession(
    namespace: string,
    sessionId: string,
  ): Promise<RealtimeMediaClientAcceptResult> {
    return this.requireRealtimeConnection(namespace).realtimeMedia.accept(
      sessionId,
    );
  }

  realtimeMediaVideoNegotiated(namespace: string): boolean {
    return realtimeMediaVideoNegotiated(
      this.deps.realtimeMediaCapability,
      this.requireRealtimeConnection(
        namespace,
      ).realtimeMedia.serverCapability(),
    );
  }

  async rejectRealtimeMediaSession(
    namespace: string,
    sessionId: string,
  ): Promise<void> {
    await this.requireRealtimeConnection(namespace).realtimeMedia.reject(
      sessionId,
    );
  }

  async endRealtimeMediaSession(
    namespace: string,
    sessionId: string,
  ): Promise<void> {
    await this.requireRealtimeConnection(namespace).realtimeMedia.end(
      sessionId,
    );
  }

  async close(): Promise<void> {
    if (!this.started) return;
    this.started = false;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    // Drafts do not survive a restart. Their OAuth state was never on disk; a
    // draft already being saved finishes below, config and credentials both.
    for (const [name, draft] of [...this.drafts]) this.dropDraft(name, draft);
    await this.deps.closeOAuth();
    await Promise.allSettled(this.removals.values());
    const connections = [...this.servers.values()].flatMap((runtime) => {
      const connection = this.invalidateRuntime(runtime);
      return connection ? [connection] : [];
    });
    this.publishRegistry();
    await Promise.allSettled(
      connections.map((connection) => connection.close()),
    );
    await Promise.allSettled([...this.stamping]);
    for (const subscriptions of this.resourceSubscriptions.values()) {
      for (const entry of subscriptions.values()) {
        if (entry.retryTimer) clearTimeout(entry.retryTimer);
      }
    }
    this.resourceSubscriptions.clear();
    this.deps.logger.info('MCP stopped');
  }

  async snapshot(_context: ToolRequestContext): Promise<ToolSnapshot> {
    return {
      namespaces: [...this.registry.entries()].map(([name, namespace]) => ({
        name,
        capabilities: [...namespace.tools.keys()].map((capability) => ({
          name: capability,
        })),
      })),
    };
  }

  async search(
    query: string,
    options: ToolSearchOptions,
    _context: ToolRequestContext,
  ): Promise<ToolSearchResult[]> {
    const parsedOptions = parseToolSearchOptions(options);
    const terms = query.toLocaleLowerCase().split(/\s+/u).filter(Boolean);
    const matches = [...this.registry.entries()].flatMap(
      ([namespace, registeredNamespace]) =>
        [...registeredNamespace.tools.values()].filter((entry) => {
          const id = `${namespace}.${entry.tool.name}`;
          const haystack =
            `${id} ${entry.tool.title ?? ''} ${entry.tool.description ?? ''}`.toLocaleLowerCase();
          return terms.every((term) => haystack.includes(term));
        }),
    );
    return matches
      .slice(0, toolSearchLimit(parsedOptions, query) ?? matches.length)
      .map((entry) => ({
        reference: entry.descriptor.reference,
        ...(entry.tool.description
          ? { description: entry.tool.description }
          : {}),
        ...(parsedOptions.includeInputSchema && entry.descriptor.inputSchema
          ? { inputSchema: entry.descriptor.inputSchema }
          : {}),
      }));
  }

  async describe(
    reference: ToolReference,
    _context: ToolRequestContext,
  ): Promise<ToolDescription> {
    return this.getTool(reference).descriptor;
  }

  async invoke(
    reference: ToolReference,
    input: JsonObject,
    context: ToolRequestContext,
  ): Promise<JsonValue> {
    const { connection, tool } = this.getTool(reference);
    const record: McpToolCallRecord = {
      id: randomUUID(),
      namespace: reference.namespace,
      toolName: reference.name,
      input: structuredClone(input),
      result: null,
      isError: false,
      sessionId: context.sessionId ?? null,
      startedAt: new Date().toISOString(),
      finishedAt: null,
    };
    this.addToolCallRecord(record);
    try {
      const result = await connection.invoke(tool, input, context.signal);
      const normalized = normalizeCallToolResult(result);
      record.result = normalized;
      record.isError = Boolean(result.isError);
      record.finishedAt = new Date().toISOString();
      return normalized;
    } catch (error) {
      record.isError = true;
      record.result = {
        error: error instanceof Error ? error.message : String(error),
      };
      record.finishedAt = new Date().toISOString();
      throw error;
    }
  }

  private getTool(reference: ToolReference) {
    const namespace = this.registry.get(reference.namespace);
    const tool = namespace?.tools.get(reference.name);
    if (!namespace || !tool)
      throw new Error(
        `Unknown MCP tool: ${reference.namespace}.${reference.name}`,
      );
    return { connection: namespace.connection, ...tool };
  }

  private scheduleReconcile(
    servers: Readonly<Record<string, McpServerConfig>>,
  ): void {
    if (!this.started) return;
    this.reconcile(structuredClone(servers));
  }

  async listMcpEvents(
    server: string,
    options: { name?: string; cursor?: string; signal?: AbortSignal } = {},
  ): Promise<{ events: EventDescriptor[]; nextCursor?: string }> {
    if (options.name !== undefined && options.cursor !== undefined)
      throw new Error('name and cursor cannot be combined');
    const connection = this.servers.get(server)?.connection;
    if (!connection?.supportsEvents || !connection.events)
      throw new Error('Events server unavailable or unsupported');
    const signal = options.signal ?? AbortSignal.timeout(30000);
    const events: EventDescriptor[] = [];
    let cursor = options.cursor;
    const seen = new Set<string>();
    for (let page = 0; page < 100; page++) {
      const result = await connection.events.listEventsPage(cursor, {
        request: { signal },
      });
      if (signal.aborted || this.servers.get(server)?.connection !== connection)
        throw new Error('Events connection changed');
      if (options.name !== undefined) {
        const descriptor = result.events.find(
          (item) => item.name === options.name,
        );
        if (descriptor) {
          if (Buffer.byteLength(JSON.stringify(descriptor)) > 65536)
            throw new Error('Event descriptor exceeds limit');
          return { events: [descriptor] };
        }
      } else {
        events.push(
          ...result.events.map(({ name, description, delivery }) => ({
            name,
            description,
            delivery,
          })),
        );
        if (Buffer.byteLength(JSON.stringify(events)) > 65536)
          throw new Error('Events catalogue summary exceeds limit');
        return {
          events,
          ...(result.nextCursor ? { nextCursor: result.nextCursor } : {}),
        };
      }
      if (!result.nextCursor) throw new Error('Event descriptor not found');
      if (seen.has(result.nextCursor))
        throw new Error('Events catalogue pagination did not advance');
      seen.add(result.nextCursor);
      cursor = result.nextCursor;
    }
    throw new Error('Events catalogue lookup exceeded limit');
  }

  getEventWatches(): McpEventWatch[] {
    const watches = new Map<string, McpEventWatch>();
    const raw =
      this.deps.config.get?.()?.mcpServers ?? this.deps.config.getMcpServers();
    for (const [server, config] of Object.entries(raw)) {
      for (const subscription of config.events ?? []) {
        const sourceKey = canonicalConfigSignature({
          name: subscription.name,
          arguments: subscription.arguments ?? {},
        });
        const runtimeSubscription =
          this.deps.config.resolveEnvironment(subscription);
        const runtimeKey = canonicalConfigSignature({
          name: runtimeSubscription.name,
          arguments: runtimeSubscription.arguments ?? {},
        });
        const state = this.eventsSources
          .get(server)
          ?.source.statuses()
          .find((item) => item.sourceKey === runtimeKey);
        const connection = this.servers.get(server)?.connection;
        const watchId = canonicalConfigSignature({ server, sourceKey });
        watches.set(watchId, {
          name: subscription.name,
          sourceKey,
          server,
          watchId,
          status:
            state?.status ??
            (connection
              ? connection.supportsEvents
                ? 'starting'
                : 'terminated'
              : 'disconnected'),
          gap: state?.gap ?? false,
          ...(state?.delivery ? { delivery: state.delivery } : {}),
          ...(state?.reason
            ? { reason: state.reason }
            : connection && !connection.supportsEvents
              ? { reason: 'unsupported-events' as const }
              : !connection
                ? { reason: 'transport' as const }
                : {}),
        });
      }
    }
    return [...watches.values()].sort((a, b) =>
      a.watchId.localeCompare(b.watchId),
    );
  }

  async watchMcpEvents(
    server: string,
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<{ watch: McpEventWatch; alreadyExisted: boolean }> {
    const subscription: McpEventSubscription = { name, arguments: args };
    if (!name || Buffer.byteLength(JSON.stringify(subscription)) > 65536)
      throw new Error('Invalid or oversized Events watch');
    const resolved = this.deps.config.resolveEnvironment(subscription);
    const connection = this.servers.get(server)?.connection;
    const descriptor = (
      await this.listMcpEvents(server, { name: resolved.name })
    ).events[0];
    if (!descriptor) throw new Error('Event descriptor not found');
    try {
      if (descriptor.inputSchema)
        z.fromJSONSchema(descriptor.inputSchema).parse(
          resolved.arguments ?? {},
        );
      if (descriptor.payloadSchema) z.fromJSONSchema(descriptor.payloadSchema);
    } catch {
      throw new Error('Events arguments invalid or schema unsupported');
    }
    if (
      !descriptor.delivery.some(
        (mode) =>
          mode === 'poll' || (mode === 'push' && connection?.eventsStream),
      )
    )
      throw new Error('No supported Events delivery mode');
    const key = canonicalConfigSignature({ name, arguments: args });
    let alreadyExisted = false;
    await this.deps.config.mutate((config) => {
      if (this.servers.get(server)?.connection !== connection)
        throw new Error('Events connection changed');
      const current = config.mcpServers[server];
      if (!current) throw new Error('MCP server removed');
      alreadyExisted = (current.events ?? []).some(
        (item) =>
          canonicalConfigSignature({
            name: item.name,
            arguments: item.arguments ?? {},
          }) === key,
      );
      if (alreadyExisted) return config;
      if ((current.events?.length ?? 0) >= 32)
        throw new Error('Events watch limit reached');
      return {
        ...config,
        mcpServers: {
          ...config.mcpServers,
          [server]: {
            ...current,
            events: [...(current.events ?? []), subscription],
          },
        },
      };
    });
    const watchId = canonicalConfigSignature({ server, sourceKey: key });
    const watch = this.getEventWatches().find(
      (item) => item.watchId === watchId,
    );
    if (!watch) throw new Error('Events watch removed concurrently');
    return { watch, alreadyExisted };
  }

  async unwatchMcpEvents(watchId: string): Promise<{ removed: boolean }> {
    let removed = false;
    await this.deps.config.mutate((config) => {
      const mcpServers = { ...config.mcpServers };
      for (const [server, current] of Object.entries(mcpServers)) {
        const events = current.events?.filter((item) => {
          const sourceKey = canonicalConfigSignature({
            name: item.name,
            arguments: item.arguments ?? {},
          });
          return canonicalConfigSignature({ server, sourceKey }) !== watchId;
        });
        if (events && events.length !== current.events?.length) {
          removed = true;
          mcpServers[server] = { ...current, events };
        }
      }
      return removed ? { ...config, mcpServers } : config;
    });
    return { removed };
  }

  private reconcile(servers: Readonly<Record<string, McpServerConfig>>): void {
    if (!this.started) return;
    this.deps.logger.debug(
      { configuredServerCount: Object.keys(servers).length },
      'MCP reconciliation started',
    );

    // A configured server supersedes a same-name draft before it starts, so
    // it never shares the draft's runtime, authorization or credentials.
    for (const [name, draft] of [...this.drafts])
      if (Object.hasOwn(servers, name)) this.dropDraft(name, draft);

    for (const runtime of [...this.servers.values()]) {
      if (this.removals.has(runtime.namespace)) continue;
      const draft = runtime.draft;
      const next =
        servers[runtime.namespace] ??
        (draft && this.drafts.get(runtime.namespace) === draft
          ? draft.config
          : undefined);
      // Each URL edit starts a new connect history.
      const previousUrl =
        'url' in runtime.config ? runtime.config.url : undefined;
      if (next && previousUrl && (!('url' in next) || next.url !== previousUrl))
        this.forgetConnectedAt(runtime.namespace);
      if (next && runtime.signature === signature(next)) {
        if (
          canonicalConfigSignature(runtime.config.events ?? []) !==
          canonicalConfigSignature(next.events ?? [])
        ) {
          runtime.config = next;
          const source = this.eventsSources.get(runtime.namespace)?.source;
          if (source)
            void source
              .updateSubscriptions(next.events ?? [])
              .catch(() => undefined);
        }
        continue;
      }
      const reason = next ? 'configuration-changed' : 'configuration-removed';
      const connection = this.invalidateRuntime(runtime);
      if (connection) this.closeConnection(connection, runtime.namespace);
      this.deps.logger.info(
        { namespace: runtime.namespace, reason },
        'MCP server disconnected',
      );
    }
    this.publishRegistry();

    for (const [namespace, config] of Object.entries(servers)) {
      if (this.servers.has(namespace) || this.removals.has(namespace)) continue;
      this.activateRuntime(this.createRuntime(namespace, config));
    }

    this.deps.logger.debug(
      { configuredServerCount: this.servers.size },
      'MCP reconciliation completed',
    );
  }

  private createRuntime(
    namespace: string,
    config: McpServerConfig,
  ): McpServerRuntime {
    const runtime: McpServerRuntime = {
      namespace,
      config,
      signature: signature(config),
      status: 'connecting',
      retryAttempt: 0,
      resourceCount: 0,
    };
    this.servers.set(namespace, runtime);
    return runtime;
  }

  private activateRuntime(runtime: McpServerRuntime): void {
    if (
      !this.isCurrentRuntime(runtime) ||
      runtime.connection ||
      runtime.attempt
    )
      return;
    runtime.status = 'connecting';
    this.connectRuntime(runtime);
  }

  /**
   * `interactive` attempts were asked for by `requestAuthorization` and may
   * park a cloud authorization; others fail into `authorization_required`.
   */
  private connectRuntime(runtime: McpServerRuntime, interactive = false): void {
    if (
      !('command' in runtime.config) &&
      runtime.config.approvalRequired === true
    ) {
      runtime.status = 'approval_required';
      return;
    }
    if (
      !this.isCurrentRuntime(runtime) ||
      runtime.connection ||
      runtime.attempt
    )
      return;
    const attempt: McpConnectionAttempt = {
      controller: new AbortController(),
    };
    runtime.attempt = attempt;
    runtime.status = 'connecting';
    const cloudConnectivity = this.deps.cloudConnectivity;
    attempt.settled = this.deps
      .connect({
        namespace: runtime.namespace,
        config: runtime.config,
        signal: attempt.controller.signal,
        interactiveAuthorization: interactive,
        ...(runtime.draft ? { oauthStore: runtime.draft.oauthStore } : {}),
        realtimeMediaCapability: this.deps.realtimeMediaCapability,
        ...(cloudConnectivity
          ? {
              cloudAuth: {
                getAccessToken: (resource: string, scopes: string[]) =>
                  cloudConnectivity.getAccessToken(resource, scopes),
                invalidate: (resource: string) =>
                  cloudConnectivity.invalidateAccessToken(resource),
                isTrustedAuthorizationServer: (issuer: string) =>
                  cloudConnectivity.isTrustedAuthorizationServer(issuer),
              },
            }
          : {}),
        onToolsChanged: (changed) => {
          if (!this.isCurrentConnection(runtime, changed)) return;
          this.publishRegistry();
          this.deps.logger.info(
            { namespace: runtime.namespace, toolCount: changed.tools.length },
            'MCP server tools updated',
          );
        },
        onEventsChanged: (changed) => {
          if (!this.isCurrentConnection(runtime, changed)) return;
          void this.eventsSources
            .get(changed.namespace)
            ?.source.refresh()
            .catch(() => undefined);
        },
        onPushNotification: (changed, notification) =>
          this.enqueuePushNotification(changed, notification),
        onRealtimeMediaNotification: (changed, notification) =>
          this.publishRealtimeNotification(changed, notification),
        onResourceUpdated: async (changed, uri) => {
          if (!this.isCurrentConnection(runtime, changed)) return;
          await this.publishResourceUpdated(changed, uri);
        },
        onAuthorizationStatus: (status) => {
          if (!this.isCurrentAttempt(runtime, attempt)) return;
          runtime.status = status;
          this.publishRegistry();
        },
        onDisconnect: (disconnected, reason) => {
          if (attempt.connection === disconnected) attempt.disconnected = true;
          if (!this.isCurrentConnection(runtime, disconnected)) return;
          runtime.connection = undefined;
          if (reason === 'unauthorized' && this.exhaustUnauthorized(runtime))
            return;
          runtime.status = 'error';
          runtime.lastError = {
            name: 'McpDisconnectedError',
            message: 'MCP server closed the connection unexpectedly',
            at: new Date().toISOString(),
          };
          this.reportUnavailable(runtime, runtime.lastError, 'disconnected');
          this.stopEventWorker(runtime.namespace);
          this.stopRealtimeWorker(runtime.namespace);
          this.publishRegistry();
          this.deps.logger.warn(
            { namespace: runtime.namespace },
            'MCP server disconnected unexpectedly',
          );
          this.scheduleReconnect(runtime);
        },
      })
      .then(async (connection) => {
        if (!this.isCurrentAttempt(runtime, attempt)) {
          this.closeConnection(connection, runtime.namespace);
          return 'superseded';
        }
        const draft = runtime.draft;
        if (draft) {
          attempt.connection = connection;
          try {
            await this.saveDraft(runtime.namespace, draft);
          } catch (error) {
            this.closeConnection(connection, runtime.namespace);
            const dropped = !this.isCurrentAttempt(runtime, attempt);
            this.dropDraft(runtime.namespace, draft);
            if (dropped) return 'superseded';
            this.deps.logger.warn(
              {
                error: safeDiagnosticError(error),
                namespace: runtime.namespace,
              },
              'MCP server draft could not be saved after connecting',
            );
            return error;
          }
          runtime.draft = undefined;
          attempt.connection = undefined;
          if (!this.isCurrentAttempt(runtime, attempt)) {
            this.closeConnection(connection, runtime.namespace);
            return 'superseded';
          }
          if (attempt.disconnected) {
            // Saved, but closed before it was published: reconnect as any
            // configured server would after a disconnect.
            runtime.attempt = undefined;
            runtime.status = 'error';
            runtime.lastError = {
              name: 'McpDisconnectedError',
              message: 'MCP server closed the connection unexpectedly',
              at: new Date().toISOString(),
            };
            this.publishRegistry();
            this.scheduleReconnect(runtime);
            return 'connected';
          }
        } else if (!('command' in runtime.config)) {
          void this.markConnected(runtime.namespace, runtime.config.url).catch(
            (error: unknown) =>
              this.deps.logger.warn(
                {
                  error: safeDiagnosticError(error),
                  namespace: runtime.namespace,
                },
                'MCP connect time could not be saved',
              ),
          );
        }
        runtime.attempt = undefined;
        runtime.connection = connection;
        runtime.status = 'connected';
        runtime.lastError = undefined;
        this.deps.issues?.resolve(mcpIssueScope(runtime.namespace));
        this.clearRetry(runtime);
        this.publishRegistry();
        if (connection.supportsPushNotifications)
          this.startEventWorker(connection);
        if (connection.supportsEvents) {
          const source = createEventsSource({
            connection,
            subscriptions: runtime.config.events ?? [],
            logger: this.deps.logger,
            publish: async (event, occurrence) => {
              if (
                this.servers.get(connection.namespace)?.connection !==
                  connection ||
                this.pushDeliveryPaused
              )
                return false;
              const listeners = [...this.eventListeners];
              if (listeners.length === 0) return false;
              const results = await Promise.all(
                listeners.map(async (listener) => {
                  try {
                    await listener({
                      namespace: connection.namespace,
                      event: structuredClone(event),
                      occurrence: structuredClone(occurrence),
                    });
                    return true;
                  } catch {
                    // Listener errors may contain untrusted payloads or secrets.
                    this.deps.logger.warn(
                      { namespace: connection.namespace },
                      'MCP Events listener failed',
                    );
                    return false;
                  }
                }),
              );
              return results.every(Boolean);
            },
          });
          const unregister = this.inboundSources.register(source);
          this.eventsSources.set(connection.namespace, { source, unregister });
          void source
            .start()
            .catch(() =>
              this.deps.logger.warn(
                { namespace: connection.namespace },
                'MCP Events source could not start',
              ),
            );
        }
        if (connection.supportsRealtimeMedia)
          this.startRealtimeWorker(connection);
        this.deps.logger.info(
          {
            namespace: runtime.namespace,
            toolCount: connection.tools.length,
            supportsPushNotifications: connection.supportsPushNotifications,
            supportsRealtimeMedia: connection.supportsRealtimeMedia,
          },
          'MCP server connected',
        );
        this.resubscribeResources(runtime, connection);
        // Fetch resource count in the background — don't block connection.
        void this.refreshResourceCount(runtime, connection);
        return 'connected';
      })
      .catch((error: unknown) => {
        if (!this.isCurrentAttempt(runtime, attempt)) return 'superseded';
        runtime.attempt = undefined;
        if (runtime.draft) {
          // A draft exists only while its first attempt runs: a cancelled,
          // denied, expired or failed sign-in leaves nothing behind.
          this.dropDraft(runtime.namespace, runtime.draft);
          this.deps.logger.info(
            { namespace: runtime.namespace, error: safeDiagnosticError(error) },
            'MCP server draft discarded after its first attempt failed',
          );
          return error;
        }
        const authorizationRequired =
          error instanceof McpAuthorizationRequiredError;
        runtime.status = authorizationRequired
          ? 'authorization_required'
          : 'error';
        if (authorizationRequired) {
          runtime.lastError = undefined;
          runtime.nextRetryAt = undefined;
          this.deps.logger.info(
            { namespace: runtime.namespace },
            'MCP server requires authorization',
          );
          return error;
        }
        const diagnostic = safeDiagnosticError(error);
        runtime.lastError = { ...diagnostic, at: new Date().toISOString() };
        const isRetry = runtime.retryAttempt > 0;
        // Retries count as occurrences of the same open issue.
        this.reportUnavailable(runtime, error, 'connect_failed');
        if (isRetry) {
          this.deps.logger.debug(
            {
              error: diagnostic,
              namespace: runtime.namespace,
              retryAttempt: runtime.retryAttempt,
            },
            'MCP connection retry failed',
          );
        } else {
          this.deps.logger.warn(
            {
              error: diagnostic,
              namespace: runtime.namespace,
            },
            'MCP connection failed — will retry with exponential backoff',
          );
        }
        this.scheduleReconnect(runtime);
        return error;
      });
  }

  /**
   * Writes the draft's config entry, then hands its OAuth state, stamped
   * `connectedAt`, to the persistent store. The in-memory stamp comes first,
   * so the server is never listed without it. Once the config mutator has
   * accepted the draft it is out of `drafts`: cancel, expiry, supersession
   * and shutdown no longer reach it, and `close()` waits for the save.
   */
  private saveDraft(namespace: string, draft: McpDraftServer): Promise<void> {
    const key = oauthStoreKey(namespace, draft.config.url);
    const at = new Date().toISOString();
    const save = (async () => {
      if (!this.started) throw new Error('MCP is stopping');
      this.connectedAt.set(key, at);
      try {
        await this.deps.config.mutate((current) => {
          if (this.drafts.get(namespace) !== draft)
            throw new Error('MCP server draft was discarded');
          if (Object.hasOwn(current.mcpServers, namespace))
            throw new ConfigValidationError(
              `MCP server '${namespace}' already exists`,
              { code: 'already_exists' },
            );
          this.drafts.delete(namespace);
          draft.saving = true;
          clearTimeout(draft.expiry);
          return {
            ...current,
            mcpServers: {
              ...current.mcpServers,
              [namespace]: { ...draft.raw, addedAt: at },
            },
          };
        });
      } catch (error) {
        if (this.connectedAt.get(key) === at) this.connectedAt.delete(key);
        throw error;
      }
      try {
        await draft.oauthStore.promote(key, at);
      } catch (error) {
        // The server is saved and connected; its credentials stay in memory
        // and a restart asks for sign-in again.
        this.deps.logger.warn(
          { error: safeDiagnosticError(error), namespace },
          'MCP server credentials could not be saved',
        );
      }
      this.publishRegistry();
    })();
    this.stamping.add(save);
    void save.catch(() => undefined).finally(() => this.stamping.delete(save));
    return save;
  }

  private markConnected(namespace: string, url: string): Promise<void> {
    const key = oauthStoreKey(namespace, url);
    if (this.connectedAt.has(key)) return Promise.resolve();
    const stamp = this.deps
      .markConnected(key, new Date().toISOString())
      .then((at) => {
        this.connectedAt.set(key, at);
      })
      .finally(() => this.stamping.delete(stamp));
    this.stamping.add(stamp);
    return stamp;
  }

  private invalidateRuntime(
    runtime: McpServerRuntime,
  ): McpConnection | undefined {
    if (this.servers.get(runtime.namespace) === runtime)
      this.servers.delete(runtime.namespace);
    runtime.attempt?.controller.abort();
    runtime.attempt = undefined;
    runtime.clientSetup?.abort();
    this.clearRetry(runtime);
    this.stopEventWorker(runtime.namespace);
    this.stopRealtimeWorker(runtime.namespace);
    const connection = runtime.connection;
    runtime.connection = undefined;
    return connection;
  }

  private isCurrentRuntime(runtime: McpServerRuntime): boolean {
    return this.started && this.servers.get(runtime.namespace) === runtime;
  }

  private isCurrentAttempt(
    runtime: McpServerRuntime,
    attempt: McpConnectionAttempt,
  ): boolean {
    return this.isCurrentRuntime(runtime) && runtime.attempt === attempt;
  }

  private isCurrentConnection(
    runtime: McpServerRuntime,
    connection: McpConnection,
  ): boolean {
    return this.isCurrentRuntime(runtime) && runtime.connection === connection;
  }

  private closeConnection(connection: McpConnection, namespace: string): void {
    void connection.close().catch((error: unknown) => {
      this.deps.logger.warn(
        { error, namespace },
        'MCP connection close failed',
      );
    });
  }

  private startEventWorker(connection: McpConnection): void {
    this.stopEventWorker(connection.namespace);
    const worker: PushNotificationWorker = {
      connection,
      controller: new AbortController(),
      notifications: [],
      queue: Promise.resolve(),
      recovered: false,
      recoveryBlocked: false,
      listenerAddedDuringRecovery: false,
    };
    this.eventWorkers.set(connection.namespace, worker);
    void this.runEventWorker(worker);
  }

  private async runEventWorker(worker: PushNotificationWorker): Promise<void> {
    let attempt = 0;
    while (this.isCurrentWorker(worker)) {
      try {
        worker.recovered = false;
        worker.listenerAddedDuringRecovery = false;
        // Only listen is era-gated; pending recovery and ACKs are negotiated
        // through the push capability, including on legacy connections.
        const subscription =
          worker.connection.metadata.protocolEra === 'modern'
            ? await worker.connection.pushNotifications.listen(undefined, {
                request: { signal: worker.controller.signal },
              })
            : undefined;
        await this.recoverEvents(worker);
        worker.recovered = true;
        // A listener registered mid-recovery may have missed skipped events.
        if (worker.listenerAddedDuringRecovery) {
          worker.listenerAddedDuringRecovery = false;
          this.scheduleRecovery(worker);
        }
        this.drainNotifications(worker);
        if (!subscription) return;
        attempt = 0;
        await subscription.closed;
        await worker.queue;
        if (this.isCurrentWorker(worker)) {
          throw new Error('Push Notifications subscription closed');
        }
      } catch (error) {
        if (!this.isCurrentWorker(worker)) return;
        this.deps.logger.warn(
          { error, namespace: worker.connection.namespace },
          'Push Notifications subscription or recovery failed',
        );
        attempt += 1;
        await abortableDelay(
          Math.min(RETRY_INITIAL_MS * 2 ** (attempt - 1), RETRY_MAX_MS),
          worker.controller.signal,
        ).catch(() => undefined);
      }
    }
  }

  private async recoverEvents(worker: PushNotificationWorker): Promise<void> {
    let unhandled = false;
    while (this.isCurrentWorker(worker) && !this.pushDeliveryPaused) {
      const page = await worker.connection.pushNotifications.getEvents(
        { limit: EVENT_PAGE_SIZE },
        { request: { signal: worker.controller.signal } },
      );
      if (page.events.length === 0 && page.hasMore) {
        throw new Error(
          'Push Notifications returned an empty non-terminal page',
        );
      }
      const result = await this.commitEvents(worker, page.events);
      unhandled ||= result.unhandled;
      if (!page.hasMore) {
        // Unhandled events stay on the server; the next flush recovers them.
        worker.recoveryBlocked = unhandled;
        return;
      }
      // Pages hold the oldest unacknowledged events. When all of them are
      // still in flight, the next page would be identical, so wait for the
      // acknowledgement flush instead of looping.
      if (!result.progressed) {
        worker.recoveryBlocked = true;
        return;
      }
    }
  }

  private enqueuePushNotification(
    connection: McpConnection,
    notification: PushNotificationNotification,
  ): void {
    if (this.pushDeliveryPaused) return;
    const worker = this.eventWorkers.get(connection.namespace);
    if (!worker || worker.connection !== connection) return;
    worker.notifications.push(notification);
    if (worker.recovered) this.drainNotifications(worker);
  }

  private drainNotifications(worker: PushNotificationWorker): void {
    const notifications = worker.notifications.splice(0);
    for (const notification of notifications) {
      worker.queue = worker.queue
        .then(async () => {
          await this.commitEvents(worker, [notification.params.event]);
        })
        .catch((error: unknown) => {
          if (this.isCurrentWorker(worker))
            this.deps.logger.error(
              { error, namespace: worker.connection.namespace },
              'Push Notification ingestion failed',
            );
        });
    }
  }

  /**
   * Delivers new events to listeners and records them as delivered. They are
   * acknowledged later by `acknowledgeDeliveredEvents()`. Duplicates that
   * were already acknowledged (a lost ACK) are acknowledged again right away;
   * duplicates still in flight are skipped.
   */
  private commitEvents(
    worker: PushNotificationWorker,
    events: readonly PushNotification[],
  ): Promise<{ progressed: boolean; unhandled: boolean }> {
    const namespace = worker.connection.namespace;
    const previous = this.eventCommitQueues.get(namespace) ?? Promise.resolve();
    const run = previous.then(() => this.commitEventBatch(worker, events));
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    this.eventCommitQueues.set(namespace, settled);
    void settled.then(() => {
      if (this.eventCommitQueues.get(namespace) === settled)
        this.eventCommitQueues.delete(namespace);
    });
    return run;
  }

  private async commitEventBatch(
    worker: PushNotificationWorker,
    events: readonly PushNotification[],
  ): Promise<{ progressed: boolean; unhandled: boolean }> {
    if (!this.isCurrentWorker(worker) || this.pushDeliveryPaused) {
      return { progressed: false, unhandled: false };
    }
    const namespace = worker.connection.namespace;
    const inFlight = this.deliveredUnacked.get(namespace);
    const fresh = events.filter((event) => !inFlight?.has(event.eventId));
    if (fresh.length === 0) return { progressed: false, unhandled: false };

    const accepted = await this.deps.pushNotificationInbox.commit(
      namespace,
      fresh,
    );
    if (!this.isCurrentWorker(worker) || this.pushDeliveryPaused) {
      // A stale or paused commit has not delivered these events. Release
      // its reservations before the replacement worker can inspect them.
      this.deps.pushNotificationInbox.release(
        namespace,
        accepted.map((event) => event.eventId),
      );
      return { progressed: false, unhandled: false };
    }
    const acceptedIds = new Set(accepted.map((event) => event.eventId));
    let handledCount = 0;
    let pausedCount = 0;
    for (const [index, event] of accepted.entries()) {
      if (!this.isCurrentWorker(worker) || this.pushDeliveryPaused) {
        // A previous listener may have yielded through shutdown or reconnect.
        // Release the rest before a replacement attempts recovery.
        const remaining = accepted.slice(index).map((rest) => rest.eventId);
        this.deps.pushNotificationInbox.release(namespace, remaining);
        pausedCount = remaining.length;
        break;
      }
      if (await this.publishPushNotification(worker, event)) {
        this.markDelivered(namespace, [event.eventId]);
        handledCount += 1;
        continue;
      }
      // No listener took the event (e.g. the default session is being
      // replaced, or its inbox is closed). It stays unacknowledged on the
      // server; forget it locally so recovery after the next flush or
      // reconnect delivers it again.
      this.deps.pushNotificationInbox.release(namespace, [event.eventId]);
      worker.recoveryBlocked = true;
      this.deps.logger.warn(
        { namespace, eventId: event.eventId },
        'Push Notification not handled; left unacknowledged for redelivery',
      );
    }
    const reacknowledge = fresh
      .filter((event) => !acceptedIds.has(event.eventId))
      .map((event) => event.eventId);
    if (reacknowledge.length > 0) {
      await this.acknowledgeEvents(worker, reacknowledge);
    }
    return {
      progressed: handledCount > 0 || reacknowledge.length > 0,
      unhandled: handledCount + pausedCount < accepted.length,
    };
  }

  private async acknowledgeEvents(
    worker: PushNotificationWorker,
    eventIds: string[],
  ): Promise<void> {
    let attempt = 0;
    while (this.isCurrentWorker(worker)) {
      try {
        await worker.connection.pushNotifications.acknowledgeEvents(
          { eventIds },
          { request: { signal: worker.controller.signal } },
        );
        return;
      } catch (error) {
        if (!this.isCurrentWorker(worker)) return;
        attempt += 1;
        this.deps.logger.warn(
          { error, eventIds, namespace: worker.connection.namespace },
          'Push Notification acknowledgement failed',
        );
        await abortableDelay(
          Math.min(RETRY_INITIAL_MS * 2 ** (attempt - 1), RETRY_MAX_MS),
          worker.controller.signal,
        ).catch(() => undefined);
      }
    }
  }

  /**
   * Publishes an event to all listeners.
   *
   * @returns `true` only when at least one listener exists and none failed.
   */
  private async publishPushNotification(
    worker: PushNotificationWorker,
    event: PushNotification,
  ): Promise<boolean> {
    if (!this.isCurrentWorker(worker)) return false;
    const inbound: InboundEvent = {
      namespace: worker.connection.namespace,
      origin: 'push-notifications',
      sourceKey: 'identity-queue',
      eventId: event.eventId,
      type: event.type,
      content: event.content,
      data: event.data,
      receipt: {
        settle: () => this.acknowledgeEvents(worker, [event.eventId]),
      },
    };
    const listeners = [...this.eventListeners];
    if (listeners.length === 0) return false;
    const results = await Promise.all(
      listeners.map(async (listener) => {
        try {
          await listener({
            namespace: inbound.namespace,
            event: structuredClone(event),
          });
          return true;
        } catch (error) {
          this.deps.logger.error(
            { error, namespace: worker.connection.namespace },
            'MCP Push Notification listener failed',
          );
          return false;
        }
      }),
    );
    return results.every(Boolean);
  }

  private async publishResourceUpdated(
    connection: McpConnection,
    uri: string,
  ): Promise<void> {
    await Promise.allSettled(
      [...this.resourceUpdatedListeners].map(async (listener) => {
        try {
          await listener({ namespace: connection.namespace, uri });
        } catch (error) {
          this.deps.logger.error(
            { error, namespace: connection.namespace, uri },
            'MCP resource-updated listener failed',
          );
        }
      }),
    );
  }

  private stopEventWorker(namespace: string): void {
    const events = this.eventsSources.get(namespace);
    if (events) {
      events.source.close();
      events.unregister();
      this.eventsSources.delete(namespace);
    }
    const worker = this.eventWorkers.get(namespace);
    if (!worker) return;
    this.eventWorkers.delete(namespace);
    worker.controller.abort();
    worker.notifications.length = 0;
  }

  private isCurrentWorker(worker: PushNotificationWorker): boolean {
    return (
      this.started &&
      !worker.controller.signal.aborted &&
      this.servers.get(worker.connection.namespace)?.connection ===
        worker.connection &&
      this.eventWorkers.get(worker.connection.namespace) === worker
    );
  }

  private requireRealtimeConnection(namespace: string): McpConnection & {
    realtimeMedia: NonNullable<McpConnection['realtimeMedia']>;
  } {
    if (!this.deps.realtimeMediaCapability)
      throw new Error('Realtime Media is disabled in Klex configuration');
    const connection = this.servers.get(namespace)?.connection;
    if (!connection) throw new Error(`MCP server is unavailable: ${namespace}`);
    if (!connection.supportsRealtimeMedia || !connection.realtimeMedia) {
      throw new Error(
        `MCP server does not support Realtime Media: ${namespace}`,
      );
    }
    return connection as McpConnection & {
      realtimeMedia: NonNullable<McpConnection['realtimeMedia']>;
    };
  }

  private startRealtimeWorker(connection: McpConnection): void {
    this.stopRealtimeWorker(connection.namespace);
    const worker: RealtimeMediaWorker = {
      connection,
      controller: new AbortController(),
    };
    this.realtimeWorkers.set(connection.namespace, worker);
    this.publishRealtimeAvailability(connection.namespace, true);
    void this.runRealtimeWorker(worker);
  }

  private async runRealtimeWorker(worker: RealtimeMediaWorker): Promise<void> {
    try {
      const realtimeMedia = worker.connection.realtimeMedia;
      if (!realtimeMedia)
        throw new Error('Realtime Media client is unavailable');
      const subscription = await realtimeMedia.listen(undefined, {
        request: { signal: worker.controller.signal },
      });
      await subscription.closed;
      if (this.isCurrentRealtimeWorker(worker)) {
        throw new Error('Realtime Media subscription closed');
      }
    } catch (error) {
      if (!this.isCurrentRealtimeWorker(worker)) return;
      const runtime = this.servers.get(worker.connection.namespace);
      if (!runtime || runtime.connection !== worker.connection) return;
      this.deps.logger.warn(
        { error, namespace: worker.connection.namespace },
        'Realtime Media subscription failed; reconnecting MCP server',
      );
      runtime.connection = undefined;
      runtime.status = 'error';
      runtime.lastError = {
        ...safeDiagnosticError(error),
        at: new Date().toISOString(),
      };
      this.reportUnavailable(runtime, error, 'realtime_subscription_failed');
      this.stopRealtimeWorker(runtime.namespace);
      this.stopEventWorker(runtime.namespace);
      this.publishRegistry();
      this.closeConnection(worker.connection, runtime.namespace);
      this.scheduleReconnect(runtime);
    }
  }

  private publishRealtimeNotification(
    connection: McpConnection,
    notification: RealtimeMediaNotification,
  ): void {
    const worker = this.realtimeWorkers.get(connection.namespace);
    if (!worker || worker.connection !== connection) return;
    for (const listener of this.realtimeListeners) {
      void Promise.resolve(
        listener({
          namespace: connection.namespace,
          notification: structuredClone(notification),
        }),
      ).catch((error: unknown) => {
        this.deps.logger.error(
          { error, namespace: connection.namespace },
          'MCP Realtime Media listener failed',
        );
      });
    }
  }

  private stopRealtimeWorker(namespace: string): void {
    const worker = this.realtimeWorkers.get(namespace);
    if (!worker) return;
    this.realtimeWorkers.delete(namespace);
    worker.controller.abort();
    this.publishRealtimeAvailability(namespace, false);
  }

  private publishRealtimeAvailability(
    namespace: string,
    available: boolean,
  ): void {
    const wasAvailable = this.realtimeAvailableNamespaces.has(namespace);
    if (wasAvailable === available) return;
    if (available) this.realtimeAvailableNamespaces.add(namespace);
    else this.realtimeAvailableNamespaces.delete(namespace);
    for (const listener of this.realtimeAvailabilityListeners) {
      void Promise.resolve(listener({ namespace, available })).catch(
        (error: unknown) => {
          this.deps.logger.error(
            { error, namespace },
            'MCP Realtime Media availability listener failed',
          );
        },
      );
    }
  }

  private isCurrentRealtimeWorker(worker: RealtimeMediaWorker): boolean {
    return (
      this.started &&
      !worker.controller.signal.aborted &&
      this.servers.get(worker.connection.namespace)?.connection ===
        worker.connection &&
      this.realtimeWorkers.get(worker.connection.namespace) === worker
    );
  }

  private scheduleReconnect(runtime: McpServerRuntime): void {
    if (!this.isCurrentRuntime(runtime) || runtime.retryTimer) return;
    runtime.retryAttempt += 1;
    const delay = Math.min(
      RETRY_INITIAL_MS * 2 ** (runtime.retryAttempt - 1),
      RETRY_MAX_MS,
    );
    const timer = setTimeout(() => {
      if (!this.isCurrentRuntime(runtime) || runtime.retryTimer !== timer)
        return;
      runtime.retryTimer = undefined;
      runtime.nextRetryAt = undefined;
      this.activateRuntime(runtime);
    }, delay);
    timer.unref?.();
    runtime.retryTimer = timer;
    runtime.nextRetryAt = new Date(Date.now() + delay).toISOString();
  }

  /**
   * Counts a post-connect 401 reconnect. Returns true once the budget is spent
   * and the server has been moved to `authorization_required`.
   */
  private exhaustUnauthorized(runtime: McpServerRuntime): boolean {
    const now = Date.now();
    if (
      now - (runtime.lastUnauthorizedAt ?? 0) >
      UNAUTHORIZED_RECONNECT_WINDOW_MS
    )
      runtime.unauthorizedReconnects = 0;
    runtime.lastUnauthorizedAt = now;
    const count = (runtime.unauthorizedReconnects ?? 0) + 1;
    runtime.unauthorizedReconnects = count;
    if (count <= MAX_UNAUTHORIZED_RECONNECTS) {
      // Grow the backoff across connects instead of restarting at 1s.
      runtime.retryAttempt = count - 1;
      return false;
    }
    runtime.unauthorizedReconnects = 0;
    runtime.status = 'authorization_required';
    runtime.lastError = undefined;
    runtime.nextRetryAt = undefined;
    this.stopEventWorker(runtime.namespace);
    this.stopRealtimeWorker(runtime.namespace);
    this.publishRegistry();
    this.deps.logger.warn(
      { namespace: runtime.namespace, unauthorizedReconnects: count - 1 },
      'MCP server keeps rejecting requests after connect; authorization required',
    );
    return true;
  }

  private clearRetry(runtime: McpServerRuntime): void {
    if (runtime.retryTimer) clearTimeout(runtime.retryTimer);
    runtime.retryTimer = undefined;
    runtime.retryAttempt = 0;
    runtime.nextRetryAt = undefined;
  }

  private reportUnavailable(
    runtime: McpServerRuntime,
    /** The raw error where one exists, so the cause chain keeps stack, code and cause. */
    error: unknown,
    phase: 'connect_failed' | 'disconnected' | 'realtime_subscription_failed',
  ): void {
    this.deps.issues?.report({
      kind: 'mcp_unavailable',
      severity: 'degraded',
      component: 'mcp',
      scope: mcpIssueScope(runtime.namespace),
      category: phase,
      error,
      context: {
        mcpServer: runtime.namespace,
        retryAttempt: runtime.retryAttempt,
      },
    });
  }

  private publishRegistry(): void {
    const connections = new Map<string, McpConnection>();
    for (const runtime of this.servers.values()) {
      if (runtime.connection && !runtime.draft)
        connections.set(runtime.namespace, runtime.connection);
    }
    this.registry = buildMcpRegistry(connections);
  }

  getServerStatuses(): McpServerInfo[] {
    const configured = this.deps.config.getMcpServers();
    const persisted = this.deps.config.get?.()?.mcpServers ?? {};
    const allNames = new Set<string>([
      ...Object.keys(configured),
      ...this.servers.keys(),
    ]);
    const statuses: McpServerInfo[] = [];
    for (const name of [...allNames].sort()) {
      if (this.servers.get(name)?.draft && !Object.hasOwn(configured, name))
        continue;
      const runtime = this.servers.get(name);
      const config = configured[name] ?? runtime?.config;
      const persistedConfig = persisted[name];
      const connection = runtime?.connection;
      const transport = config && 'command' in config ? 'stdio' : 'http';
      const pending = this.deps.pendingAuthorizations.findByServer(name);
      statuses.push({
        ...connection?.metadata,
        name,
        status:
          config && !('command' in config) && config.approvalRequired === true
            ? 'approval_required'
            : (runtime?.status ?? 'disconnected'),
        toolCount: connection?.tools.length ?? 0,
        ...(!connection ? { promptCount: 0 } : {}),
        resourceCount: runtime?.resourceCount ?? 0,
        supportsPushNotifications:
          connection?.supportsPushNotifications ?? false,
        supportsEvents: connection?.supportsEvents ?? false,
        eventSubscriptions: this.getEventWatches().filter(
          (item) => item.server === name,
        ),
        supportsRealtimeMedia: connection?.supportsRealtimeMedia ?? false,
        supportsResourceSubscription:
          connection?.supportsResourceSubscription ?? false,
        transport,
        ...(transport === 'http' &&
        persistedConfig &&
        !('command' in persistedConfig) &&
        typeof persistedConfig.url === 'string'
          ? {
              url: persistedConfig.url,
            }
          : {}),
        headerNames:
          transport === 'http' && config && !('command' in config)
            ? Object.keys(config.headers ?? {}).sort()
            : [],
        usesInteractiveOAuth:
          transport === 'http' &&
          config !== undefined &&
          !('command' in config) &&
          config.approvalRequired !== true &&
          shouldUseAutomaticOAuth(config),
        authorization: pending
          ? {
              id: pending.id,
              createdAt: pending.createdAt,
              expiresAt: pending.expiresAt,
            }
          : null,
        lastError: runtime?.lastError ?? null,
        nextRetryAt: runtime?.nextRetryAt ?? null,
        connectedAt:
          config && !('command' in config)
            ? (this.connectedAt.get(oauthStoreKey(name, config.url)) ?? null)
            : null,
        addedAt: persistedConfig?.addedAt ?? null,
      });
    }
    return statuses;
  }

  getToolCallHistory(): McpToolCallRecord[] {
    return [...this.toolCallHistory];
  }

  requestAuthorization(
    serverName: string,
    client?: RegisteredOAuthClient,
  ): Promise<RequestAuthorizationResult> {
    const pending = this.authorizationRequests.get(serverName);
    if (pending) {
      if (!client) return pending;
      return pending
        .catch(() => undefined)
        .then(() => this.requestAuthorization(serverName, client));
    }
    const request = this.startAuthorization(serverName, client).finally(() =>
      this.authorizationRequests.delete(serverName),
    );
    this.authorizationRequests.set(serverName, request);
    return request;
  }

  private async startAuthorization(
    serverName: string,
    client?: RegisteredOAuthClient,
  ): Promise<RequestAuthorizationResult> {
    // One deadline for client setup and the attempt alike.
    const deadline = Date.now() + AUTHORIZATION_MATERIALIZE_TIMEOUT_MS;
    if (this.removals.has(serverName)) return { outcome: 'unavailable' };
    const configured = this.deps.config.getMcpServers()[serverName];
    const draft = configured ? undefined : this.drafts.get(serverName);
    const config = configured ?? draft?.config;
    if (!config) return { outcome: 'not_found' };
    if ('command' in config) return { outcome: 'unsupported_transport' };
    if (config.approvalRequired === true)
      return { outcome: 'approval_required' };
    if (!shouldUseAutomaticOAuth(config)) {
      return { outcome: 'manual_credentials' };
    }
    // Resume an existing flow unless the caller explicitly replaces its client.
    // A corrected secret or scope can still have the same client ID.
    const existing = this.deps.pendingAuthorizations.findByServer(serverName);
    if (existing && !client)
      return { outcome: 'pending', authorization: existing };

    if (!isCloudAuthorizationAvailable(this.deps.cloudConnectivity)) {
      return { outcome: 'unavailable' };
    }

    let runtime = this.servers.get(serverName);
    if (!runtime && draft) {
      if (!this.started) return { outcome: 'not_running' };
      runtime = this.createRuntime(serverName, draft.config);
      runtime.draft = draft;
    }
    if (!runtime) {
      this.scheduleReconcile(this.deps.config.getMcpServers());
      runtime = this.servers.get(serverName);
      // `scheduleReconcile` is a no-op before `start()`, so a missing runtime
      // here means the module is not running — not a slow connection attempt.
      if (!runtime) return { outcome: 'not_running' };
    }
    // Only drop a parked grant once the replacement can actually start.
    if (existing) this.deps.pendingAuthorizations.cancel(existing.id);
    if (runtime.connection && !client) return { outcome: 'already_connected' };

    const connection = runtime.connection;
    if (connection) {
      runtime.connection = undefined;
      runtime.status = 'authorization_required';
      this.stopEventWorker(serverName);
      this.stopRealtimeWorker(serverName);
      this.publishRegistry();
      await connection.close();
      if (!this.isCurrentRuntime(runtime)) return { outcome: 'not_found' };
    }

    this.clearRetry(runtime);
    // New authorization means new credentials; earlier 401s no longer count.
    runtime.unauthorizedReconnects = 0;
    runtime.attempt?.controller.abort();
    runtime.attempt = undefined;
    if (client) {
      runtime.status = 'authorization_required';
      this.publishRegistry();
      const setup = new AbortController();
      runtime.clientSetup?.abort();
      runtime.clientSetup = setup;
      const expired = new AbortController();
      const timer = setTimeout(
        () => expired.abort(new Error('MCP OAuth client setup timed out')),
        Math.max(0, deadline - Date.now()),
      );
      try {
        await this.deps.configureOAuthClient(
          serverName,
          config.url,
          client,
          AbortSignal.any([setup.signal, expired.signal]),
          runtime.draft?.oauthStore,
        );
      } catch (error) {
        if (setup.signal.aborted) return { outcome: 'not_found' };
        // A draft ends with its failed setup, relayed client included.
        if (runtime.draft) this.dropDraft(serverName, runtime.draft);
        // A failed setup must not leave the server down without a retry;
        // reconnect with whatever credentials are still stored.
        else if (this.isCurrentRuntime(runtime)) this.connectRuntime(runtime);
        if (expired.signal.aborted) return { outcome: 'timeout' };
        throw error;
      } finally {
        clearTimeout(timer);
        if (runtime.clientSetup === setup) runtime.clientSetup = undefined;
      }
      if (!this.isCurrentRuntime(runtime)) return { outcome: 'not_found' };
    }
    this.connectRuntime(runtime, true);

    // Whichever comes first: a parked authorization, or the attempt ending.
    // Re-read: `connectRuntime` replaced the attempt cleared above.
    const attempt = runtime.attempt as McpConnectionAttempt | undefined;
    const settled: Promise<unknown> =
      attempt?.settled ?? Promise.resolve(undefined);
    let outcome:
      | { authorization: PendingAuthorization | undefined }
      | {
          result: unknown;
        } = await Promise.race([
      this.deps.pendingAuthorizations
        .waitForServer(serverName, Math.max(0, deadline - Date.now()))
        .then((authorization) => ({ authorization })),
      settled.then((result: unknown) => ({ result })),
    ]);
    if ('authorization' in outcome) {
      if (outcome.authorization)
        return { outcome: 'pending', authorization: outcome.authorization };
      if (runtime.connection) return { outcome: 'already_connected' };
      const draft = runtime.draft;
      // A draft whose config write was accepted ends with its attempt, saved
      // or dropped; answer with that instead of discarding a saved server.
      if (!draft?.saving) {
        // Nobody will learn this draft's authorization URL any more.
        if (draft) this.dropDraft(serverName, draft);
        return { outcome: 'timeout' };
      }
      outcome = { result: await settled };
    }
    // The attempt may also have parked just before failing or connecting.
    const parked = this.deps.pendingAuthorizations.findByServer(serverName);
    if (parked) return { outcome: 'pending', authorization: parked };
    // Connected outright (cached or refreshed token, or no OAuth at all). A
    // draft is in the config by now.
    if (outcome.result === 'connected') return { outcome: 'already_connected' };
    if (outcome.result === 'superseded' || outcome.result === undefined)
      return { outcome: 'not_found' };
    return {
      outcome: 'connect_failed',
      message: connectFailureMessage(outcome.result),
    };
  }

  completeAuthorization(
    state: string,
    params: URLSearchParams,
  ): 'accepted' | 'unknown' {
    return this.deps.pendingAuthorizations.complete(state, params);
  }

  /**
   * A draft ends with its sign-in at any stage, also before its authorization
   * is parked or while its code is exchanged; a draft whose save has begun is
   * saved and answers false.
   */
  cancelAuthorization(serverName: string): boolean {
    const draft = this.drafts.get(serverName);
    if (draft && !this.deps.config.getMcpServers()[serverName]) {
      this.dropDraft(serverName, draft);
      return true;
    }
    return this.cancelPendingAuthorization(serverName);
  }

  private cancelPendingAuthorization(serverName: string): boolean {
    const pending = this.deps.pendingAuthorizations.findByServer(serverName);
    if (!pending) return false;
    return this.deps.pendingAuthorizations.cancel(pending.id);
  }

  private getResourceSubscriptions(
    namespace: string,
  ): Map<string, ResourceSubscriptionEntry> {
    let subscriptions = this.resourceSubscriptions.get(namespace);
    if (!subscriptions) {
      subscriptions = new Map();
      this.resourceSubscriptions.set(namespace, subscriptions);
    }
    return subscriptions;
  }

  private queueResourceSubscriptionTransition(
    namespace: string,
    uri: string,
    entry: ResourceSubscriptionEntry,
    signal: AbortSignal,
  ): Promise<void> {
    const operation = entry.operation
      .catch(() => undefined)
      .then(async () => {
        const subscriptions = this.resourceSubscriptions.get(namespace);
        if (subscriptions?.get(uri) !== entry) return;

        if (entry.count === 0) {
          const subscribedConnection = entry.subscribedConnection;
          entry.subscribedConnection = undefined;
          if (subscribedConnection) {
            await subscribedConnection.unsubscribeResource(uri, signal);
          }
          if (entry.count === 0 && subscriptions.get(uri) === entry) {
            subscriptions.delete(uri);
            if (subscriptions.size === 0) {
              this.resourceSubscriptions.delete(namespace);
            }
          }
          return;
        }

        const connection = this.requireConnection(namespace);
        if (!connection.supportsResourceSubscription) {
          throw new Error(
            `MCP server '${namespace}' does not support resource subscriptions`,
          );
        }
        if (entry.subscribedConnection === connection) return;
        await connection.subscribeResource(uri, signal);
        entry.subscribedConnection = connection;
        entry.retryAttempt = 0;
        if (entry.retryTimer) {
          clearTimeout(entry.retryTimer);
          entry.retryTimer = undefined;
        }
      });
    entry.operation = operation;
    return operation;
  }

  /** Re-subscribes all positively referenced URIs after reconnect. */
  private resubscribeResources(
    runtime: McpServerRuntime,
    connection: McpConnection,
  ): void {
    const subscriptions = this.resourceSubscriptions.get(runtime.namespace);
    if (
      !subscriptions ||
      subscriptions.size === 0 ||
      !connection.supportsResourceSubscription
    ) {
      return;
    }
    for (const [uri, entry] of subscriptions) {
      if (entry.count === 0) continue;
      if (entry.retryTimer) {
        clearTimeout(entry.retryTimer);
        entry.retryTimer = undefined;
      }
      entry.retryAttempt = 0;
      this.resubscribeResource(runtime, connection, uri, entry);
    }
  }

  private resubscribeResource(
    runtime: McpServerRuntime,
    connection: McpConnection,
    uri: string,
    entry: ResourceSubscriptionEntry,
  ): void {
    void this.queueResourceSubscriptionTransition(
      runtime.namespace,
      uri,
      entry,
      AbortSignal.timeout(30_000),
    ).then(
      () => {
        this.deps.logger.debug(
          { namespace: runtime.namespace, uri },
          'Re-subscribed to resource after reconnect',
        );
      },
      (error: unknown) => {
        if (
          entry.count === 0 ||
          entry.retryTimer ||
          !this.isCurrentConnection(runtime, connection)
        ) {
          return;
        }
        const delay = Math.min(30_000, 1_000 * 2 ** entry.retryAttempt);
        entry.retryAttempt++;
        entry.retryTimer = setTimeout(() => {
          entry.retryTimer = undefined;
          if (this.isCurrentConnection(runtime, connection)) {
            this.resubscribeResource(runtime, connection, uri, entry);
          }
        }, delay);
        this.deps.logger.warn(
          { delay, error, namespace: runtime.namespace, uri },
          'Failed to re-subscribe to resource after reconnect; retry scheduled',
        );
      },
    );
  }

  private requireConnection(namespace: string): McpConnection {
    const connection = this.servers.get(namespace)?.connection;
    if (!connection) throw new Error(`MCP server is unavailable: ${namespace}`);
    return connection;
  }

  /** Fetches the combined resource + template count for a server and caches it. */
  private async refreshResourceCount(
    runtime: McpServerRuntime,
    connection: McpConnection,
  ): Promise<void> {
    try {
      const budget: ResourceCatalogBudget = { entries: 0, bytes: 0 };
      const resourceResult = await this.listAllResources(connection, budget);
      const resourceTemplates = await this.listAllResourceTemplates(
        connection,
        budget,
      );
      if (!this.isCurrentConnection(runtime, connection)) return;
      runtime.resourceCount =
        resourceResult.resources.length + resourceTemplates.length;
      this.publishRegistry();
    } catch {
      // Resource count is best-effort; failures don't affect connection status.
    }
  }

  async listResources(
    namespace: string,
    cursor?: string,
  ): Promise<{
    resources: Resource[];
    resourceTemplates: ResourceTemplateType[];
    nextCursor?: string;
  }> {
    const connection = this.requireConnection(namespace);
    const budget: ResourceCatalogBudget = { entries: 0, bytes: 0 };
    const resourceResult =
      cursor === undefined
        ? await this.listAllResources(connection, budget)
        : await this.listResourcePage(connection, cursor, budget);
    const resourceTemplates = await this.listAllResourceTemplates(
      connection,
      budget,
    );
    // Update cached count for this server.
    const runtime = this.servers.get(namespace);
    if (runtime) {
      runtime.resourceCount =
        resourceResult.resources.length + resourceTemplates.length;
    }
    return {
      resources: resourceResult.resources,
      resourceTemplates,
      ...(resourceResult.nextCursor
        ? { nextCursor: resourceResult.nextCursor }
        : {}),
    };
  }

  private async listResourcePage(
    connection: McpConnection,
    cursor: string,
    budget: ResourceCatalogBudget,
  ): Promise<{
    resources: Resource[];
    nextCursor?: string;
  }> {
    const result = await connection.listResources(
      AbortSignal.timeout(30_000),
      cursor,
    );
    this.consumeResourceCatalogBudget(budget, result.resources);
    return result;
  }

  private async listAllResources(
    connection: McpConnection,
    budget: ResourceCatalogBudget,
  ): Promise<{
    resources: Resource[];
    nextCursor?: string;
  }> {
    const resources: Resource[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < McpModule.MAX_RESOURCE_PAGES; page++) {
      const result = await connection.listResources(
        AbortSignal.timeout(30_000),
        cursor,
      );
      this.consumeResourceCatalogBudget(budget, result.resources);
      resources.push(...result.resources);
      if (!result.nextCursor) return { resources };
      if (seenCursors.has(result.nextCursor)) {
        throw new Error('MCP resource pagination returned a repeated cursor');
      }
      seenCursors.add(result.nextCursor);
      cursor = result.nextCursor;
    }
    throw new Error('MCP resource pagination exceeded the page safety limit');
  }

  private async listAllResourceTemplates(
    connection: McpConnection,
    budget: ResourceCatalogBudget,
  ): Promise<ResourceTemplateType[]> {
    const resourceTemplates: ResourceTemplateType[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < McpModule.MAX_RESOURCE_PAGES; page++) {
      const result = await connection.listResourceTemplates(
        AbortSignal.timeout(30_000),
        cursor,
      );
      this.consumeResourceCatalogBudget(budget, result.resourceTemplates);
      resourceTemplates.push(...result.resourceTemplates);
      if (!result.nextCursor) return resourceTemplates;
      if (seenCursors.has(result.nextCursor)) {
        throw new Error(
          'MCP resource-template pagination returned a repeated cursor',
        );
      }
      seenCursors.add(result.nextCursor);
      cursor = result.nextCursor;
    }
    throw new Error(
      'MCP resource-template pagination exceeded the page safety limit',
    );
  }

  private consumeResourceCatalogBudget(
    budget: ResourceCatalogBudget,
    entries: unknown[],
  ): void {
    const nextEntryCount = budget.entries + entries.length;
    const nextByteCount =
      budget.bytes + Buffer.byteLength(JSON.stringify(entries), 'utf8');
    if (nextEntryCount > McpModule.MAX_RESOURCE_CATALOG_ENTRIES) {
      throw new Error('MCP resource catalog exceeded the total-entry limit');
    }
    if (nextByteCount > McpModule.MAX_RESOURCE_CATALOG_BYTES) {
      throw new Error(
        'MCP resource catalog exceeded the serialized-size limit',
      );
    }
    budget.entries = nextEntryCount;
    budget.bytes = nextByteCount;
  }

  async readResource(
    namespace: string,
    uri: string,
  ): Promise<ReadResourceResult> {
    const connection = this.requireConnection(namespace);
    return connection.readResource(uri, AbortSignal.timeout(30_000));
  }

  private addToolCallRecord(record: McpToolCallRecord): void {
    this.toolCallHistory.unshift(record);
    if (this.toolCallHistory.length > McpModule.MAX_TOOL_CALL_HISTORY) {
      this.toolCallHistory.length = McpModule.MAX_TOOL_CALL_HISTORY;
    }
  }
}

/**
 * Cloud-managed agents must keep OAuth on the cloud channel even while the
 * tunnel is connecting or temporarily unavailable. Choosing the local channel
 * from transient tunnel state can open a browser on the agent host and creates
 * a loopback callback that a remote user cannot complete.
 */
export function shouldUseCloudAuthorization(
  cloudConnectivity: CloudConnectivity | undefined,
): boolean {
  return Boolean(
    cloudConnectivity?.isCloudEnabled() && cloudConnectivity.isEnrolled(),
  );
}

/**
 * A dashboard request can start authorization only while the callback delivery
 * channel is usable. Existing pending authorizations are returned before this
 * check so they survive a tunnel interruption.
 */
export function isCloudAuthorizationAvailable(
  cloudConnectivity: CloudConnectivity | undefined,
): boolean {
  return Boolean(
    cloudConnectivity?.isCloudEnabled() &&
      cloudConnectivity.isEnrolled() &&
      cloudConnectivity.getTunnelState() === 'connected',
  );
}

export function createMcp(deps: McpDependencies): Mcp {
  const logger = deps.logging.child({
    name: 'mcp',
    bindings: { module: 'mcp' },
  });
  const localPresenter = new LocalBrowserOAuthPresenter();
  const coordinator = new LocalOAuthAuthorizationCoordinator((url) =>
    localPresenter.present(url),
  );
  const store =
    deps.oauthStore ??
    new McpOAuthStore(
      join(deps.dataDirectory, 'credentials', 'mcp-oauth.json'),
    );
  const localSessionFactory: OAuthAuthorizationSessionFactory = {
    // The local receiver is per-authorization: it binds an ephemeral loopback
    // port, so the server context is irrelevant here.
    start: async () => {
      const receiver = await LocalOAuthCallbackReceiver.start();
      return {
        redirectUrl: receiver.redirectUrl,
        authorize: (options) => coordinator.authorize({ ...options, receiver }),
        close: () => receiver.close(),
      };
    },
  };
  const pendingAuthorizations =
    deps.pendingAuthorizations ?? new McpPendingAuthorizationRegistry();
  const cloudConnectivity = deps.cloudConnectivity;
  const cloudSessionFactory = createCloudOAuthAuthorizationSessionFactory({
    registry: pendingAuthorizations,
    getCloudBaseUrl: () => {
      const cloudConnectivity = deps.cloudConnectivity;
      if (!cloudConnectivity)
        throw new Error('Cloud connectivity is not configured');
      return cloudConnectivity.getCloudBaseUrl();
    },
    resolveAgentClientMetadataUrl: cloudConnectivity
      ? createAgentClientMetadataUrlResolver({
          getAccessToken: (resource, scopes) =>
            cloudConnectivity.getAccessToken(resource, scopes),
          onError: (error) =>
            logger.warn(
              { error: safeDiagnosticError(error) },
              'Could not resolve the agent OAuth client, using the shared Klex client',
            ),
        })
      : undefined,
  });
  const sessionFactory: OAuthAuthorizationSessionFactory = {
    start: (context) =>
      shouldUseCloudAuthorization(deps.cloudConnectivity)
        ? cloudSessionFactory.start(context)
        : localSessionFactory.start(context),
  };
  const connect: McpConnectionFactory = deps.connect
    ? deps.connect
    : (options) =>
        connectMcpServer({
          ...options,
          oauth: {
            clientName: () => deps.config.get?.()?.officialName,
            logger,
            sessionFactory,
            store: options.oauthStore ?? store,
          },
        });
  return new McpModule({
    logger,
    config: deps.config,
    pushNotificationInbox: createInMemoryPushNotificationInbox(),
    realtimeMediaCapability: deps.realtimeMediaCapability,
    connect,
    cloudConnectivity: deps.cloudConnectivity,
    pendingAuthorizations,
    issues: deps.issues,
    removeOAuth: async (namespace) => {
      const credentials = await store.removeServer(namespace);
      await revokeOAuthCredentials(credentials, namespace, logger);
      return credentials.length;
    },
    configureOAuthClient: (serverName, serverUrl, client, signal, target) => {
      const cloud = deps.cloudConnectivity;
      if (!cloud) throw new Error('Cloud authorization unavailable');
      return saveRegisteredOAuthClient(
        target ?? store,
        serverName,
        serverUrl,
        cloudCallbackUrl(cloud.getCloudBaseUrl()),
        client,
        { signal },
      );
    },
    closeOAuth: async () => {
      pendingAuthorizations.closeAll();
      await coordinator.close();
    },
    loadConnectedAt: (at, legacyKeys) =>
      store.connectedAtByServer(at, legacyKeys),
    markConnected: (storeKey, at) => store.markConnected(storeKey, at),
    clearConnectedAt: (namespace) => store.clearConnectedAt(namespace),
    createDraftOAuthStore: () => new McpDraftOAuthStore(store),
    discardDraftOAuth: (namespace, draftStore) => {
      const credentials = draftStore.discard();
      if (credentials.length === 0) return;
      void revokeOAuthCredentials(credentials, namespace, logger).catch(
        () => undefined,
      );
    },
  });
}

function oauthStoreKey(namespace: string, url: string): string {
  return `${namespace}\u0000${url}`;
}

/**
 * A fixed public sentence per failure class. Upstream exception text can
 * carry secrets or signed URLs and goes only to the local log.
 */
export function connectFailureMessage(error: unknown): string {
  if (
    error instanceof McpAuthorizationRequiredError ||
    error instanceof UnauthorizedError ||
    error instanceof OAuthError ||
    error instanceof OAuthClientFlowError
  )
    return 'The server’s sign-in could not be started.';
  if (error instanceof SdkHttpError)
    return 'The server rejected the connection.';
  // Undici reports network, DNS and TLS failures as `TypeError: fetch failed`.
  if (error instanceof TypeError) return 'The server could not be reached.';
  return 'The connection attempt failed.';
}

function signature(config: McpServerConfig): string {
  const { events: _events, addedAt: _addedAt, ...transport } = config;
  return canonicalConfigSignature(transport);
}

function mcpIssueScope(namespace: string): string {
  return `mcp:${namespace}`;
}

function safeDiagnosticError(error: unknown): {
  name: string;
  message: string;
} {
  const name = error instanceof Error ? error.name : 'Error';
  const message = error instanceof Error ? error.message : String(error);
  return {
    name,
    message: message
      .replace(/Bearer\s+[^\s,;]+/gi, 'Bearer [REDACTED]')
      .replace(
        /(["']?(?:authorization|access_token|client_assertion)["']?\s*[:=]\s*["']?)[^\s,"';]+/gi,
        '$1[REDACTED]',
      ),
  };
}

function abortableDelay(
  durationMs: number,
  signal: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, durationMs);
    timer.unref?.();
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
