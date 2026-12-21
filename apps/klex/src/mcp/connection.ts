import {
  type CallToolResult,
  Client,
  type Implementation,
  type Tool as McpToolDefinition,
  type OAuthClientProvider,
  type ProtocolEra,
  type ReadResourceResult,
  type Resource,
  type ResourceTemplateType,
  SdkErrorCode,
  SdkHttpError,
  type ServerCapabilities,
  StreamableHTTPClientTransport,
  type Transport,
  UnauthorizedError,
  type VersionNegotiationOptions,
} from '@modelcontextprotocol/client';
import {
  SKILLS_EXTENSION_ID,
  type Skill,
  type SkillFile,
  type SkillListing,
  SkillsClient,
} from '@modelcontextprotocol/client/ext/skills';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

import type { ModuleLogger } from '@stagewise/logger';
import { EventsListChangedParamsSchema } from '@stagewise/mcp-extension-events';
import {
  createRequestIdTap,
  createSdkStreamPort,
  type RegisteredEventsClient,
  registerEventsClient,
  type StreamPort,
} from '@stagewise/mcp-extension-events/client';
import type { PushNotificationNotification } from '@stagewise/mcp-extension-push-notifications';
import { withPushNotificationsClientCapability } from '@stagewise/mcp-extension-push-notifications';
import {
  type RegisteredPushNotificationsClient,
  registerPushNotificationsClient,
} from '@stagewise/mcp-extension-push-notifications/client';
import type {
  RealtimeMediaExtensionCapability,
  RealtimeMediaNotification,
} from '@stagewise/mcp-extension-realtime-media';
import {
  type RegisteredRealtimeMediaClient,
  registerRealtimeMediaClient,
} from '@stagewise/mcp-extension-realtime-media/client';

import type { McpServerConfig } from '@/config';
import type { JsonObject } from '@/tool-provider';

import type {
  OAuthAuthorizationSession,
  OAuthAuthorizationSessionFactory,
} from './oauth/callback';
import {
  createDiscoveryAuthenticatedFetch,
  type DiscoveryCloudAuthProvider,
} from './oauth/protected-resource';
import { McpOAuthProvider } from './oauth/provider';
import type { McpOAuthStore } from './oauth/store';
import {
  createOAuthTokenEndpointFetch,
  type OAuthTokenEndpointFetchOptions,
} from './oauth/token-endpoint';

export class McpAuthorizationRequiredError extends Error {
  public constructor(cause: unknown) {
    super('MCP server authorization is required', { cause });
    this.name = 'McpAuthorizationRequiredError';
  }
}

/** Protocol-provided metadata, without connection configuration or external enrichment. */
export interface McpServerMetadata {
  /** Server-advertised identity, distinct from the configured namespace. */
  serverInfo?: Implementation;
  /** Advertised capabilities, not a promise that Klex implements every feature. */
  capabilities?: ServerCapabilities;
  /** Server-provided usage guidance, not a display description or trusted directive. */
  instructions?: string;
  /** Protocol version selected by the SDK for this connection. */
  protocolVersion?: string;
  /** SDK protocol era for the selected version. */
  protocolEra?: ProtocolEra;
  /** Versions advertised by modern discovery; absent for legacy initialization. */
  supportedVersions?: string[];
}

/** Host side of the MCP Skills extension (SEP-2640) for one connection. */
export interface McpSkillsClient {
  list(signal: AbortSignal): Promise<SkillListing>;
  /** Reads one file of `skill` and verifies its size, digest and frontmatter. */
  read(
    skill: Skill,
    ref: string | undefined,
    signal: AbortSignal,
  ): Promise<SkillFile>;
}

export interface McpConnection {
  /** A detached snapshot of metadata learned by the SDK during connection. */
  readonly metadata: McpServerMetadata;
  readonly namespace: string;
  readonly tools: readonly McpToolDefinition[];
  readonly pushNotifications: RegisteredPushNotificationsClient;
  readonly supportsPushNotifications: boolean;
  readonly events?: RegisteredEventsClient;
  readonly eventsStream?: StreamPort;
  readonly supportsEvents?: boolean;
  readonly realtimeMedia: RegisteredRealtimeMediaClient | undefined;
  readonly supportsRealtimeMedia: boolean;
  /** Whether the server supports resource subscriptions (`resources.subscribe`). */
  readonly supportsResourceSubscription: boolean;
  /** Present when the server declares the Skills extension. */
  readonly skills?: McpSkillsClient;
  invoke(
    tool: McpToolDefinition,
    input: JsonObject,
    signal: AbortSignal,
  ): Promise<CallToolResult>;
  listResources(
    signal: AbortSignal,
    cursor?: string,
  ): Promise<{ resources: Resource[]; nextCursor?: string }>;
  listResourceTemplates(
    signal: AbortSignal,
    cursor?: string,
  ): Promise<{
    resourceTemplates: ResourceTemplateType[];
    nextCursor?: string;
  }>;
  readResource(uri: string, signal: AbortSignal): Promise<ReadResourceResult>;
  /** Subscribes to change notifications for a resource. */
  subscribeResource(uri: string, signal: AbortSignal): Promise<void>;
  /** Unsubscribes from change notifications for a resource. */
  unsubscribeResource(uri: string, signal: AbortSignal): Promise<void>;
  close(): Promise<void>;
}

export type CloudAuthProvider = DiscoveryCloudAuthProvider;

export interface ConnectMcpServerOptions {
  namespace: string;
  config: McpServerConfig;
  signal: AbortSignal;
  realtimeMediaCapability?: RealtimeMediaExtensionCapability;
  cloudAuth?: CloudAuthProvider;
  onToolsChanged(connection: McpConnection): void;
  onEventsChanged?(connection: McpConnection): void;
  onPushNotification(
    connection: McpConnection,
    notification: PushNotificationNotification,
  ): void | Promise<void>;
  onRealtimeMediaNotification(
    connection: McpConnection,
    notification: RealtimeMediaNotification,
  ): void | Promise<void>;
  onResourceUpdated(
    connection: McpConnection,
    uri: string,
  ): void | Promise<void>;
  /** `notifications/resources/list_changed`, the Skills extension's refresh signal. */
  onResourcesListChanged?(connection: McpConnection): void;
  /** `unauthorized` when closed after a post-connect 401 the SDK could not fix. */
  onDisconnect(connection: McpConnection, reason?: 'unauthorized'): void;
  onAuthorizationStatus?(
    status: 'authorization_required' | 'authorizing' | 'connecting',
  ): void;
  oauth?: {
    clientName?: string | (() => string | undefined);
    logger?: ModuleLogger;
    sessionFactory?: OAuthAuthorizationSessionFactory;
    store: McpOAuthStore;
  };
}

export type McpConnectionFactory = (
  options: ConnectMcpServerOptions,
) => Promise<McpConnection>;

class McpServerConnection implements McpConnection {
  private closed = false;
  readonly skills?: McpSkillsClient;

  constructor(
    readonly namespace: string,
    private readonly client: Client,
    private readonly onUnauthorized: (error: UnauthorizedError) => void,
    readonly pushNotifications: RegisteredPushNotificationsClient,
    readonly supportsPushNotifications: boolean,
    readonly realtimeMedia: RegisteredRealtimeMediaClient | undefined,
    readonly supportsRealtimeMedia: boolean,
    readonly supportsResourceSubscription: boolean,
    private currentTools: readonly McpToolDefinition[],
    private readonly serverMetadata: McpServerMetadata,
    readonly events: RegisteredEventsClient,
    readonly eventsStream: StreamPort,
    readonly supportsEvents: boolean,
    skills: SkillsClient,
  ) {
    if (skills.supported)
      this.skills = {
        list: (signal) =>
          this.request(() => skills.list({}, { signal, timeout: 30_000 })),
        read: (skill, ref, signal) =>
          this.request(() =>
            skills.read(skill, ref, { signal, timeout: 30_000 }),
          ),
      };
  }

  get metadata(): McpServerMetadata {
    return structuredClone(this.serverMetadata);
  }

  get tools(): readonly McpToolDefinition[] {
    return this.currentTools;
  }

  replaceTools(tools: readonly McpToolDefinition[]): void {
    this.currentTools = tools;
  }

  /** Post-connect auth failures cannot recover in place; surface them for reconnect. */
  private async request<T>(operation: () => Promise<T>): Promise<T> {
    if (this.closed)
      throw new Error(`MCP server is unavailable: ${this.namespace}`);
    try {
      return await operation();
    } catch (error) {
      if (error instanceof UnauthorizedError) this.onUnauthorized(error);
      throw error;
    }
  }

  async invoke(
    tool: McpToolDefinition,
    input: JsonObject,
    signal: AbortSignal,
  ): Promise<CallToolResult> {
    return this.request(() =>
      this.client.callTool(
        {
          name: tool.name,
          arguments: input,
          ...legacyPushCapabilityParams(this.client),
        },
        { signal, toolDefinition: tool },
      ),
    );
  }

  async listResources(
    signal: AbortSignal,
    cursor?: string,
  ): Promise<{ resources: Resource[]; nextCursor?: string }> {
    const result = await this.request(() =>
      this.client.listResources(cursor ? { cursor } : undefined, { signal }),
    );
    return {
      resources: result.resources,
      ...(result.nextCursor ? { nextCursor: result.nextCursor } : {}),
    };
  }

  async listResourceTemplates(
    signal: AbortSignal,
    cursor?: string,
  ): Promise<{
    resourceTemplates: ResourceTemplateType[];
    nextCursor?: string;
  }> {
    const result = await this.request(() =>
      this.client.listResourceTemplates(cursor ? { cursor } : undefined, {
        signal,
      }),
    );
    return {
      resourceTemplates: result.resourceTemplates,
      ...(result.nextCursor ? { nextCursor: result.nextCursor } : {}),
    };
  }

  async readResource(
    uri: string,
    signal: AbortSignal,
  ): Promise<ReadResourceResult> {
    return this.request(() => this.client.readResource({ uri }, { signal }));
  }

  async subscribeResource(uri: string, signal: AbortSignal): Promise<void> {
    await this.request(() =>
      this.client.subscribeResource({ uri }, { signal }),
    );
  }

  async unsubscribeResource(uri: string, signal: AbortSignal): Promise<void> {
    await this.request(() =>
      this.client.unsubscribeResource({ uri }, { signal }),
    );
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.client.close();
  }
}

export async function connectMcpServer(
  options: ConnectMcpServerOptions,
): Promise<McpConnection> {
  try {
    return await connectMcpServerOnce(options);
  } catch (error) {
    if (
      !isProbeServerError(error) ||
      resolveVersionNegotiation(options.config).mode !== 'auto'
    )
      throw error;
    // Cloud's mcp-proxy answers the probe with 503 for a sleeping machine and
    // serves the legacy handshake instead, but the SDK treats 5xx as fatal.
    return connectMcpServerOnce({
      ...options,
      config: { ...options.config, versionNegotiation: 'legacy' },
    });
  }
}

function isProbeServerError(error: unknown): boolean {
  return (
    error instanceof SdkHttpError &&
    error.code === SdkErrorCode.EraNegotiationFailed &&
    error.status >= 500
  );
}

async function connectMcpServerOnce(
  options: ConnectMcpServerOptions,
): Promise<McpConnection> {
  let connection: McpServerConnection | undefined;
  let expectedClose = false;
  const client = new Client(
    { name: 'klex', version: '1.0.0' },
    {
      versionNegotiation: resolveVersionNegotiation(options.config),
      listChanged: {
        tools: {
          // The SDK's own refetch would omit the legacy push capability.
          autoRefresh: false,
          onChanged: (error, _tool) => {
            if (error || !connection) return;
            void client
              .listTools(legacyPushCapabilityParams(client), {
                cacheMode: 'refresh',
              })
              .then((result) => {
                if (!connection) return;
                connection.replaceTools(result.tools);
                options.onToolsChanged(connection);
              })
              .catch(() => undefined);
          },
        },
        resources: {
          autoRefresh: false,
          onChanged: (error) => {
            if (error || !connection) return;
            options.onResourcesListChanged?.(connection);
          },
        },
      },
    },
  );
  client.registerCapabilities({
    extensions: { [SKILLS_EXTENSION_ID]: {} },
  });
  // Invalid entries are reported per entry instead of failing the listing.
  const skills = new SkillsClient(client, { skipInvalid: true });
  const events = registerEventsClient(client);
  const pushNotifications = registerPushNotificationsClient(client, {
    notifications: () =>
      connection?.supportsEvents ? { eventsListChanged: true } : {},
    onEvent: async (notification) => {
      if (connection)
        await options.onPushNotification(connection, notification);
    },
  });
  client.setNotificationHandler(
    'notifications/events/list_changed' as never,
    { params: EventsListChangedParamsSchema },
    async () => {
      if (connection) options.onEventsChanged?.(connection);
    },
  );
  const realtimeMedia = options.realtimeMediaCapability
    ? registerRealtimeMediaClient(client, {
        capability: options.realtimeMediaCapability,
        onNotification: async (notification) => {
          if (connection)
            await options.onRealtimeMediaNotification(connection, notification);
        },
      })
    : undefined;
  // Register a notification handler for resource updates. The SDK dispatches
  // `notifications/resources/updated` to this handler when the server fires
  // it (either via legacy unsolicited delivery or via a subscriptions/listen
  // stream — the handler is era-transparent per the SDK design).
  client.setNotificationHandler(
    'notifications/resources/updated',
    async (notification) => {
      if (connection)
        await options.onResourceUpdated(connection, notification.params.uri);
    },
  );
  const logger = options.oauth?.logger;
  const oauthLifetime = new AbortController();
  const oauth = await createOAuthTransportOptions(
    {
      ...options,
      signal: AbortSignal.any([options.signal, oauthLifetime.signal]),
    },
    () => connection !== undefined,
  );
  let transport = createTransport(
    options.config,
    oauth?.provider,
    options.cloudAuth,
    oauth?.tokenEndpoint,
  );
  let eventsTap = createRequestIdTap(transport);
  client.onclose = () => {
    if (connection) {
      oauthLifetime.abort();
      if (!expectedClose)
        options.onDisconnect(
          connection,
          reconnectingAfterUnauthorized ? 'unauthorized' : undefined,
        );
    }
  };
  let reconnectingAfterUnauthorized = false;
  const handleUnauthorized = (error: UnauthorizedError) => {
    if (!connection || expectedClose || reconnectingAfterUnauthorized) return;
    reconnectingAfterUnauthorized = true;
    logger?.warn(
      { error, namespace: options.namespace },
      'MCP request unauthorized after connect; reconnecting',
    );
    // An unexpected close reaches `onDisconnect`, which schedules a reconnect
    // that refreshes tokens or requests authorization with a live callback.
    void client.close().catch(() => undefined);
  };
  client.onerror = (error) => {
    if (error instanceof UnauthorizedError) handleUnauthorized(error);
  };

  const onAbort = () => void client.close();
  options.signal.addEventListener('abort', onAbort, { once: true });
  try {
    try {
      await client.connect(transport, { signal: options.signal });
    } catch (error) {
      if (!(error instanceof UnauthorizedError) || !oauth?.callback)
        throw error;
      options.onAuthorizationStatus?.('authorizing');
      let callback: URLSearchParams;
      try {
        callback = await oauth.callback;
      } catch (callbackError) {
        throw new McpAuthorizationRequiredError(callbackError);
      }
      if (!(transport instanceof StreamableHTTPClientTransport)) {
        throw new Error('OAuth requires an HTTP MCP transport');
      }
      try {
        await transport.finishAuth(callback);
      } catch (finishError) {
        throw new McpAuthorizationRequiredError(finishError);
      }
      transport = createTransport(
        options.config,
        oauth.provider,
        options.cloudAuth,
        oauth.tokenEndpoint,
      );
      eventsTap = createRequestIdTap(transport);
      options.onAuthorizationStatus?.('connecting');
      await client.connect(transport, { signal: options.signal });
    }
    const capabilities = client.getServerCapabilities();
    const supportsResourceSubscription =
      capabilities?.resources?.subscribe === true;
    const [supportsPushNotifications, supportsRealtimeMedia, result] =
      await Promise.all([
        pushNotifications.serverSupportsPushNotifications({
          request: { signal: options.signal },
        }),
        realtimeMedia
          ? realtimeMedia.serverSupportsRealtimeMedia({
              request: { signal: options.signal },
            })
          : false,
        client.listTools(legacyPushCapabilityParams(client), {
          signal: options.signal,
        }),
      ]);
    const supportsEvents = await events.serverSupportsEvents({
      request: { signal: options.signal },
    });
    connection = new McpServerConnection(
      options.namespace,
      client,
      handleUnauthorized,
      pushNotifications,
      supportsPushNotifications,
      realtimeMedia,
      supportsRealtimeMedia,
      supportsResourceSubscription,
      result.tools,
      readServerMetadata(client),
      events,
      createSdkStreamPort(client, eventsTap),
      supportsEvents,
      skills,
    );
    const originalClose = connection.close.bind(connection);
    connection.close = async () => {
      expectedClose = true;
      oauthLifetime.abort();
      await originalClose();
    };
    return connection;
  } catch (error) {
    expectedClose = true;
    oauthLifetime.abort();
    await client.close().catch(() => undefined);
    const connectionError =
      error instanceof UnauthorizedError
        ? new McpAuthorizationRequiredError(error)
        : error;
    if (connectionError instanceof McpAuthorizationRequiredError) {
      logger?.warn(
        { error: connectionError, namespace: options.namespace },
        'MCP OAuth connection attempt ended without authorization',
      );
      options.onAuthorizationStatus?.('authorization_required');
    }
    throw connectionError;
  } finally {
    await oauth?.session.close().catch(() => undefined);
    options.signal.removeEventListener('abort', onAbort);
  }
}

/**
 * Legacy-era requests carry no per-request client capability envelope, and
 * servers such as klex-machine list and accept push-only tools (watchers) only
 * when the request itself declares the Push Notifications capability.
 */
function legacyPushCapabilityParams(
  client: Client,
): { _meta: Record<string, unknown> } | undefined {
  return client.getProtocolEra() === 'legacy'
    ? { _meta: withPushNotificationsClientCapability({}) }
    : undefined;
}

function readServerMetadata(client: Client): McpServerMetadata {
  const serverInfo = client.getServerVersion();
  const capabilities = client.getServerCapabilities();
  const instructions = client.getInstructions();
  const protocolVersion = client.getNegotiatedProtocolVersion();
  const protocolEra = client.getProtocolEra();
  const supportedVersions = client.getDiscoverResult()?.supportedVersions;
  return structuredClone({
    ...(serverInfo !== undefined ? { serverInfo } : {}),
    ...(capabilities !== undefined ? { capabilities } : {}),
    ...(instructions !== undefined ? { instructions } : {}),
    ...(protocolVersion !== undefined ? { protocolVersion } : {}),
    ...(protocolEra !== undefined ? { protocolEra } : {}),
    ...(supportedVersions !== undefined ? { supportedVersions } : {}),
  });
}

export function resolveVersionNegotiation(
  config: McpServerConfig,
): VersionNegotiationOptions {
  return { mode: config.versionNegotiation ?? 'auto' };
}

async function createOAuthTransportOptions(
  options: ConnectMcpServerOptions,
  isConnected: () => boolean,
): Promise<
  | {
      callback?: Promise<URLSearchParams>;
      provider: OAuthClientProvider;
      session: OAuthAuthorizationSession;
      tokenEndpoint: OAuthTokenEndpointFetchOptions;
    }
  | undefined
> {
  if (
    'command' in options.config ||
    !shouldUseAutomaticOAuth(options.config) ||
    !options.oauth?.sessionFactory
  ) {
    return undefined;
  }

  const session = await options.oauth.sessionFactory.start({
    serverName: options.namespace,
    serverUrl: options.config.url,
  });
  let callback: Promise<URLSearchParams> | undefined;
  const logger = options.oauth.logger;
  const serverName = `${options.namespace}\u0000${options.config.url}`;
  const provider = new McpOAuthProvider({
    clientName: options.oauth.clientName,
    onAuthorizationRedirect: (authorizationUrl) => {
      // The callback session closes once connect settles, so a redirect from
      // an established connection could never complete. Fail the request and
      // let the reconnect path authorize with a live session instead.
      if (isConnected()) {
        throw new UnauthorizedError(
          'MCP OAuth authorization is required after connect',
        );
      }
      const state = authorizationUrl.searchParams.get('state');
      if (!state)
        throw new Error('OAuth authorization URL did not include state');
      const pending = session.authorize({
        authorizationUrl,
        signal: options.signal,
        state,
      });
      // Connect may fail before awaiting the callback; an unobserved timeout
      // rejection must not terminate the process.
      pending.catch((error: unknown) => {
        logger?.info(
          { error, namespace: options.namespace },
          'MCP OAuth authorization callback did not complete',
        );
      });
      callback = pending;
    },
    redirectUrl: session.redirectUrl,
    clientMetadataUrl: session.clientMetadataUrl,
    serverName,
    store: options.oauth.store,
    signal: options.signal,
    ...(logger ? { logger } : {}),
  });
  return {
    get callback() {
      return callback;
    },
    provider,
    session,
    tokenEndpoint: {
      ...(logger ? { logger } : {}),
      namespace: options.namespace,
      serverName,
      serverUrl: options.config.url,
      store: options.oauth.store,
    },
  };
}

export function shouldUseAutomaticOAuth(config: McpServerConfig): boolean {
  return (
    !('command' in config) &&
    !Object.keys(config.headers ?? {}).some(
      (header) => header.toLowerCase() === 'authorization',
    )
  );
}

export function createTransport(
  config: McpServerConfig,
  authProvider?: OAuthClientProvider,
  cloudAuth?: CloudAuthProvider,
  tokenEndpoint?: OAuthTokenEndpointFetchOptions,
): Transport {
  if ('command' in config) {
    return new StdioClientTransport({
      command: config.command,
      ...(config.args ? { args: config.args } : {}),
      ...(config.env ? { env: config.env } : {}),
    });
  }
  const cloudFetch =
    cloudAuth && shouldUseAutomaticOAuth(config)
      ? createDiscoveryAuthenticatedFetch(cloudAuth, config.url)
      : undefined;
  const transportFetch = tokenEndpoint
    ? createOAuthTokenEndpointFetch(
        cloudFetch ?? ((input, init) => fetch(input, init)),
        tokenEndpoint,
      )
    : cloudFetch;
  return new StreamableHTTPClientTransport(new URL(config.url), {
    ...(authProvider ? { authProvider } : {}),
    ...(config.headers
      ? { requestInit: { headers: new Headers(config.headers) } }
      : {}),
    ...(transportFetch ? { fetch: transportFetch } : {}),
    reconnectionOptions: {
      initialReconnectionDelay: 1_000,
      maxReconnectionDelay: 30_000,
      reconnectionDelayGrowFactor: 2,
      maxRetries: 5,
    },
  });
}
