import { dirname } from 'node:path';

import type {
  OAuthDiscoveryState,
  StoredOAuthClientInformation,
  StoredOAuthTokens,
} from '@modelcontextprotocol/client';
import { z } from 'zod';

import {
  type JsonStoreDefinition,
  type LocalDataMetadata,
  readCurrentJsonStore,
  writeJsonStoreDocument,
} from '@/local-data';
import { KLEX_VERSION } from '@/release';

const DEFAULT_ISSUER = '__default__';
export type McpOAuthClientInformation = StoredOAuthClientInformation & {
  klex_registered?: boolean;
};

const storedOAuthTokensSchema: z.ZodType<StoredOAuthTokens> = z
  .object({
    access_token: z.string(),
    expires_in: z.coerce.number().optional(),
    id_token: z.string().optional(),
    issuer: z.string().optional(),
    refresh_token: z.string().optional(),
    scope: z.string().optional(),
    token_type: z.string(),
  })
  .passthrough();

const storedOAuthClientInformationSchema: z.ZodType<McpOAuthClientInformation> =
  z
    .object({
      application_type: z.string().optional(),
      client_id: z.string(),
      client_id_issued_at: z.number().optional(),
      client_name: z.string().optional(),
      client_secret: z.string().optional(),
      client_secret_expires_at: z.number().optional(),
      client_uri: z.url().optional(),
      contacts: z.array(z.string()).optional(),
      grant_types: z.array(z.string()).optional(),
      issuer: z.string().optional(),
      jwks: z.unknown().optional(),
      jwks_uri: z.url().optional(),
      logo_uri: z.union([z.url(), z.literal('')]).optional(),
      policy_uri: z.string().optional(),
      redirect_uris: z.array(z.url()).optional(),
      response_types: z.array(z.string()).optional(),
      scope: z.string().optional(),
      software_id: z.string().optional(),
      software_statement: z.string().optional(),
      software_version: z.string().optional(),
      token_endpoint_auth_method: z.string().optional(),
      tos_uri: z.union([z.url(), z.literal('')]).optional(),
    })
    .passthrough();

const oauthDiscoveryStateSchema: z.ZodType<OAuthDiscoveryState> = z
  .object({
    authorizationServerUrl: z.string(),
    resourceMetadataUrl: z.string().optional(),
  })
  .passthrough();

const serverOAuthStateSchema = z
  .object({
    clientInformationByIssuer: z
      .record(z.string(), storedOAuthClientInformationSchema)
      .default({}),
    clientRedirectUrlsByIssuer: z.record(z.string(), z.url()).default({}),
    codeVerifier: z.string().optional(),
    /**
     * First successful connect to this namespace and URL (ISO). Kept through
     * `invalidate()`, so a revoked server still reads as connected once.
     */
    connectedAt: z.string().optional(),
    discoveryState: oauthDiscoveryStateSchema.optional(),
    lastTokenIssuer: z.string().optional(),
    tokensByIssuer: z.record(z.string(), storedOAuthTokensSchema).default({}),
  })
  .passthrough();

export type ServerOAuthState = z.infer<typeof serverOAuthStateSchema>;

const oauthStoreSchema = z
  .object({
    servers: z.record(z.string(), serverOAuthStateSchema).default({}),
  })
  .passthrough();

type OAuthStoreData = z.infer<typeof oauthStoreSchema>;

export const MCP_OAUTH_STORE_DEFINITION: JsonStoreDefinition = {
  kind: 'json',
  id: 'mcp-oauth',
  relativePath: 'credentials/mcp-oauth.json',
  required: false,
  schemaVersion: 1,
  compatibilityVersion: 1,
  minimumKlexVersion: '0.3.0',
  legacySchemaVersion: 1,
  versions: [{ version: 1, schema: oauthStoreSchema }],
  migrations: [],
};

export type OAuthCredentialScope =
  | 'all'
  | 'client'
  | 'tokens'
  | 'verifier'
  | 'discovery';

export interface InvalidateOptions {
  /**
   * Evaluated inside the mutation queue. Returning false keeps stored tokens,
   * e.g. when a concurrent refresh already replaced the rejected token set.
   */
  shouldClearTokens?: (tokens: StoredOAuthTokens | undefined) => boolean;
  signal?: AbortSignal;
}

export interface InvalidateResult {
  /** False when token removal was requested but skipped by `shouldClearTokens`. */
  tokensCleared: boolean;
}

/** `superseded`: the refreshed token set is no longer stored, so nothing was written. */
export type RefreshedTokenPersistence = 'saved' | 'superseded';

/** Secret-free summary of stored OAuth state for diagnostics. */
export interface OAuthStoreSummary {
  hasServerEntry: boolean;
  hasTokens: boolean;
  hasRefreshToken: boolean;
  hasClientInformation: boolean;
  hasCodeVerifier: boolean;
  hasDiscoveryState: boolean;
  tokenIssuerCount: number;
}

export function parseTokenResponse(
  value: unknown,
): StoredOAuthTokens | undefined {
  const result = storedOAuthTokensSchema.safeParse(value);
  return result.success ? result.data : undefined;
}

export class McpOAuthStore {
  private mutationQueue: Promise<void> = Promise.resolve();
  private metadata: LocalDataMetadata | undefined;
  private readonly dataDirectory: string;

  public constructor(private readonly filePath: string) {
    this.dataDirectory = dirname(dirname(filePath));
  }

  public async clientInformation(
    serverName: string,
    redirectUrl: string,
    issuer?: string,
  ): Promise<McpOAuthClientInformation | undefined> {
    const server = await this.readServer(serverName);
    const issuerKey = issuer ?? DEFAULT_ISSUER;
    if (server?.clientRedirectUrlsByIssuer[issuerKey] !== redirectUrl)
      return undefined;
    return server.clientInformationByIssuer[issuerKey];
  }

  public async codeVerifier(serverName: string): Promise<string | undefined> {
    return (await this.readServer(serverName))?.codeVerifier;
  }

  public async discoveryState(
    serverName: string,
  ): Promise<OAuthDiscoveryState | undefined> {
    return (await this.readServer(serverName))?.discoveryState;
  }

  public async invalidate(
    serverName: string,
    scope: OAuthCredentialScope,
    options: InvalidateOptions | AbortSignal = {},
  ): Promise<InvalidateResult> {
    const { shouldClearTokens, signal } =
      options instanceof AbortSignal ? { signal: options } : options;
    const result: InvalidateResult = {
      tokensCleared: scope === 'all' || scope === 'tokens',
    };
    await this.mutate((data) => {
      const server = data.servers[serverName];
      if (!server) return;

      if (scope === 'all' || scope === 'client') {
        server.clientInformationByIssuer = {};
        server.clientRedirectUrlsByIssuer = {};
      }
      if (scope === 'all' || scope === 'tokens') {
        const current = server.lastTokenIssuer
          ? server.tokensByIssuer[server.lastTokenIssuer]
          : undefined;
        if (shouldClearTokens && !shouldClearTokens(current)) {
          result.tokensCleared = false;
        } else {
          server.tokensByIssuer = {};
          delete server.lastTokenIssuer;
        }
      }
      if (scope === 'all' || scope === 'verifier') delete server.codeVerifier;
      if (scope === 'all' || scope === 'discovery')
        delete server.discoveryState;
    }, signal);
    return result;
  }

  /**
   * Persists a refresh response only while the refresh token it replaced is
   * still stored and, when given, the access token observed before the request
   * is unchanged. Intentionally ignores connection signals: a rotated refresh
   * token that is not written is lost, while a removed or replaced token set
   * is never restored.
   */
  public async replaceRefreshedTokens(
    serverName: string,
    previousRefreshToken: string,
    tokens: StoredOAuthTokens,
    expectedAccessToken?: string,
  ): Promise<RefreshedTokenPersistence> {
    let persistence: RefreshedTokenPersistence = 'superseded';
    await this.mutate((data) => {
      const server = data.servers[serverName];
      if (!server) return false;
      for (const [issuerKey, current] of Object.entries(
        server.tokensByIssuer,
      )) {
        if (current.refresh_token !== previousRefreshToken) continue;
        if (
          expectedAccessToken !== undefined &&
          current.access_token !== expectedAccessToken
        )
          continue;
        server.tokensByIssuer[issuerKey] = {
          ...tokens,
          refresh_token: tokens.refresh_token ?? previousRefreshToken,
          ...(current.issuer ? { issuer: current.issuer } : {}),
        };
        server.lastTokenIssuer = issuerKey;
        persistence = 'saved';
        return undefined;
      }
      return false;
    });
    return persistence;
  }

  /** Records the first successful connect once and returns the stored time. */
  public async markConnected(serverName: string, at: string): Promise<string> {
    let connectedAt = at;
    await this.mutate((data) => {
      const server = this.getOrCreateServer(data, serverName);
      if (server.connectedAt) {
        connectedAt = server.connectedAt;
        return false;
      }
      server.connectedAt = at;
    });
    return connectedAt;
  }

  /**
   * Lists first-connect times by store key. `legacyKeys` name entries of
   * servers configured before `connectedAt` existed: those count as connected
   * when they still hold tokens and are stamped with `at` once, so the fact
   * survives a later revocation. Every other entry is stamped only by a
   * successful connect.
   */
  public async connectedAtByServer(
    at: string,
    legacyKeys: ReadonlySet<string> = new Set(),
  ): Promise<Map<string, string>> {
    const result = new Map<string, string>();
    await this.mutate((data) => {
      let changed = false;
      for (const [key, server] of Object.entries(data.servers)) {
        if (
          !server.connectedAt &&
          legacyKeys.has(key) &&
          server.lastTokenIssuer &&
          server.tokensByIssuer[server.lastTokenIssuer]
        ) {
          server.connectedAt = at;
          changed = true;
        }
        if (server.connectedAt) result.set(key, server.connectedAt);
      }
      if (!changed) return false;
    });
    return result;
  }

  /** Forgets the first-connect time of every URL used by this namespace. */
  public async clearConnectedAt(namespace: string): Promise<void> {
    await this.mutate((data) => {
      let changed = false;
      for (const [key, server] of Object.entries(data.servers)) {
        if (!key.startsWith(`${namespace}\u0000`) || !server.connectedAt)
          continue;
        delete server.connectedAt;
        changed = true;
      }
      if (!changed) return false;
    });
  }

  public async summarize(serverName: string): Promise<OAuthStoreSummary> {
    const server = await this.readServer(serverName);
    const current = server?.lastTokenIssuer
      ? server.tokensByIssuer[server.lastTokenIssuer]
      : undefined;
    return {
      hasServerEntry: server !== undefined,
      hasTokens: current !== undefined,
      hasRefreshToken: Boolean(current?.refresh_token),
      hasClientInformation:
        Object.keys(server?.clientInformationByIssuer ?? {}).length > 0,
      hasCodeVerifier: Boolean(server?.codeVerifier),
      hasDiscoveryState: server?.discoveryState !== undefined,
      tokenIssuerCount: Object.keys(server?.tokensByIssuer ?? {}).length,
    };
  }

  /** Removes every URL used by this namespace, including legacy unscoped entries. */
  public async removeServer(namespace: string): Promise<ServerOAuthState[]> {
    const removed: ServerOAuthState[] = [];
    await this.mutate((data) => {
      for (const [key, server] of Object.entries(data.servers)) {
        if (key !== namespace && !key.startsWith(`${namespace}\u0000`))
          continue;
        removed.push(server);
        delete data.servers[key];
      }
      if (removed.length === 0) return false;
    });
    return removed;
  }

  public async saveClientInformation(
    serverName: string,
    redirectUrl: string,
    clientInformation: McpOAuthClientInformation,
    issuer?: string,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.mutate((data) => {
      const server = this.getOrCreateServer(data, serverName);
      const issuerKey = issuer ?? clientInformation.issuer ?? DEFAULT_ISSUER;
      server.clientInformationByIssuer[issuerKey] = clientInformation;
      server.clientRedirectUrlsByIssuer[issuerKey] = redirectUrl;
    }, signal);
  }

  public async saveCodeVerifier(
    serverName: string,
    codeVerifier: string,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.mutate((data) => {
      this.getOrCreateServer(data, serverName).codeVerifier = codeVerifier;
    }, signal);
  }

  public async saveDiscoveryState(
    serverName: string,
    discoveryState: OAuthDiscoveryState,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.mutate((data) => {
      this.getOrCreateServer(data, serverName).discoveryState = discoveryState;
    }, signal);
  }

  public async saveTokens(
    serverName: string,
    tokens: StoredOAuthTokens,
    issuer?: string,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.mutate((data) => {
      const server = this.getOrCreateServer(data, serverName);
      const issuerKey = issuer ?? tokens.issuer ?? DEFAULT_ISSUER;
      server.tokensByIssuer[issuerKey] = tokens;
      server.lastTokenIssuer = issuerKey;
    }, signal);
  }

  public async tokens(
    serverName: string,
    issuer?: string,
  ): Promise<StoredOAuthTokens | undefined> {
    const server = await this.readServer(serverName);
    if (!server) return undefined;

    const issuerKey = issuer ?? server.lastTokenIssuer;
    return issuerKey ? server.tokensByIssuer[issuerKey] : undefined;
  }

  private getOrCreateServer(
    data: OAuthStoreData,
    serverName: string,
  ): ServerOAuthState {
    const existing = data.servers[serverName];
    if (existing) return existing;

    const created: ServerOAuthState = {
      clientInformationByIssuer: {},
      clientRedirectUrlsByIssuer: {},
      tokensByIssuer: {},
    };
    data.servers[serverName] = created;
    return created;
  }

  /** Lets a draft store forward to the persistent store it was promoted to. */
  protected static forwardMutation(
    store: McpOAuthStore,
    update: (data: OAuthStoreData) => undefined | false,
    signal?: AbortSignal,
  ): Promise<void> {
    return store.mutate(update, signal);
  }

  protected static forwardRead(
    store: McpOAuthStore,
    serverName: string,
  ): Promise<ServerOAuthState | undefined> {
    return store.readServer(serverName);
  }

  protected async mutate(
    update: (data: OAuthStoreData) => undefined | false,
    signal?: AbortSignal,
  ): Promise<void> {
    const mutation = this.mutationQueue.then(async () => {
      const data = await this.read();
      // Check inside the queue so a closed connection cannot restore deleted credentials.
      signal?.throwIfAborted();
      if (update(data) === false) return;
      await this.write(data);
    });
    this.mutationQueue = mutation.catch(() => undefined);
    await mutation;
  }

  private async read(): Promise<OAuthStoreData> {
    const document = await readCurrentJsonStore<OAuthStoreData>(
      this.filePath,
      MCP_OAUTH_STORE_DEFINITION,
      this.dataDirectory,
    );
    if (!document) return { servers: {} };
    this.metadata = document.metadata;
    return document.payload;
  }

  protected async readServer(
    serverName: string,
  ): Promise<ServerOAuthState | undefined> {
    await this.mutationQueue;
    return (await this.read()).servers[serverName];
  }

  private async write(data: OAuthStoreData): Promise<void> {
    this.metadata = await writeJsonStoreDocument(
      this.filePath,
      MCP_OAUTH_STORE_DEFINITION,
      data,
      KLEX_VERSION,
      this.metadata,
    );
  }
}

/**
 * OAuth state of a draft MCP server: held in memory only, so an interrupted or
 * abandoned sign-in leaves no client secret or token on disk. `promote` hands
 * the state to the persistent store in one write; afterwards every read and
 * write goes there, so the live connection keeps its refreshed tokens. After
 * `discard` the state is gone and late writes land nowhere.
 */
export class McpDraftOAuthStore extends McpOAuthStore {
  private data: OAuthStoreData | undefined = { servers: {} };
  private promoted = false;
  private queue: Promise<void> = Promise.resolve();

  public constructor(private readonly persistent: McpOAuthStore) {
    // Never read or written: every access goes through the overrides below.
    super('draft/credentials/mcp-oauth.json');
  }

  /**
   * Writes the held state to the persistent store in one write, replacing
   * whatever an earlier owner of the name left under `serverName`, and stamps
   * that entry `connectedAt`. Rejects once discarded.
   */
  public promote(serverName: string, connectedAt: string): Promise<void> {
    const promotion = this.queue.then(async () => {
      const held = this.data;
      if (!held) throw new Error('MCP OAuth draft was discarded');
      await McpOAuthStore.forwardMutation(this.persistent, (data) => {
        Object.assign(data.servers, held.servers);
        data.servers[serverName] = {
          clientInformationByIssuer: {},
          clientRedirectUrlsByIssuer: {},
          tokensByIssuer: {},
          ...held.servers[serverName],
          connectedAt,
        };
      });
      this.data = undefined;
      this.promoted = true;
    });
    this.queue = promotion.catch(() => undefined);
    return promotion;
  }

  /** Drops the held state and returns it, e.g. for token revocation. */
  public discard(): ServerOAuthState[] {
    if (this.promoted || !this.data) return [];
    const states = Object.values(this.data.servers);
    this.data = undefined;
    return states;
  }

  protected override async mutate(
    update: (data: OAuthStoreData) => undefined | false,
    signal?: AbortSignal,
  ): Promise<void> {
    const mutation = this.queue.then(async () => {
      if (this.promoted)
        return McpOAuthStore.forwardMutation(this.persistent, update, signal);
      signal?.throwIfAborted();
      if (!this.data) return;
      const next = structuredClone(this.data);
      if (update(next) !== false && this.data) this.data = next;
    });
    this.queue = mutation.catch(() => undefined);
    await mutation;
  }

  protected override async readServer(
    serverName: string,
  ): Promise<ServerOAuthState | undefined> {
    await this.queue;
    if (this.promoted)
      return McpOAuthStore.forwardRead(this.persistent, serverName);
    const server = this.data?.servers[serverName];
    return server ? structuredClone(server) : undefined;
  }
}
