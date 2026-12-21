import {
  type AgentTunnelHandle,
  type CloudApiClient,
  createCloudApiClient,
  startAgentTunnel,
} from '@klex/cloud-api';
import type WebSocket from 'ws';

import type { ModuleLogger, RootLogger } from '@stagewise/logger';

import {
  loadEnrollmentState,
  performEnrollment,
  saveEnrollmentState,
} from './enrollment';
import { importPrivateKey, loadOrCreateIdentity } from './identity';
import { createTokenClient, type TokenClient } from './token-client';
import type {
  CloudConnectivity,
  CloudIdentity,
  EnrollmentResult,
  EnrollmentState,
  TunnelState,
} from './types';

export interface CloudConnectivityDependencies {
  logging: RootLogger;
  dataDirectory: string;
  cloudEnabled: boolean;
  cloudBaseUrl: string;
  enrollmentToken: string | undefined;
  allowDangerousUnsecureCloud: boolean;
  /**
   * Observes token enrollment. Called only when a token enrollment request is
   * actually made, i.e. a token was supplied and the agent was not enrolled.
   */
  onTokenEnrollment?: () => TokenEnrollmentObserver;
}

/** Structural subset of the product-analytics enrollment tracker. */
export interface TokenEnrollmentObserver {
  attemptFailed(): void;
  finish(outcome: 'enrolled' | 'failed'): void;
}

const CLOUD_API_SCOPES = ['agent:access'];

/** The OAuth `resource` parameter for all token requests. Both tunnel and
 * public API tokens are scoped to the cloud API surface at `/v1`. */
const API_RESOURCE_PATH = '/v1';
const RETRY_INITIAL_MS = 1_000;
const RETRY_MAX_MS = 30_000;
/** Upper bound for the WebSocket close handshake after GOAWAY. Shutdown must
 * not hang on an unresponsive cloud, but it must give the close frame a chance
 * to reach the server before the process exits. */
const TUNNEL_CLOSE_TIMEOUT_MS = 3_000;
/** Klex Cloud waits up to 190 s for soul writes: three 60 s model attempts. */
const SOUL_TUNNEL_REQUEST_TIMEOUT_MS = 190_000;
/** The tunnel package's default, kept for every other route. */
const TUNNEL_REQUEST_TIMEOUT_MS = 30_000;

function tunnelRequestTimeoutMs(request: Request): number {
  return new URL(request.url).pathname === '/v1/soul' &&
    (request.method === 'POST' || request.method === 'PATCH')
    ? SOUL_TUNNEL_REQUEST_TIMEOUT_MS
    : TUNNEL_REQUEST_TIMEOUT_MS;
}

/** Aborts the request and rejects once its route's budget runs out. */
async function dispatchWithTimeout(
  request: Request,
  handler: (request: Request) => Response | Promise<Response>,
): Promise<Response> {
  const timeout = new AbortController();
  let expire!: (error: Error) => void;
  const expired = new Promise<never>((_, reject) => {
    expire = reject;
  });
  const timer = setTimeout(() => {
    const error = new Error('Agent request timed out');
    timeout.abort(error);
    expire(error);
  }, tunnelRequestTimeoutMs(request));
  try {
    return await Promise.race([
      handler(
        new Request(request, {
          signal: AbortSignal.any([request.signal, timeout.signal]),
        }),
      ),
      expired,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

class CloudConnectivityModule implements CloudConnectivity {
  private identity: CloudIdentity | null = null;
  private enrollment: EnrollmentState | null = null;
  private tokenClient: TokenClient | null = null;
  private cloudApiClient: CloudApiClient | null = null;
  private tunnel: AgentTunnelHandle | null = null;
  /** Socket of the most recent tunnel connection attempt, captured so
   * shutdown can await the close handshake the package does not expose. */
  private tunnelSocket: WebSocket | null = null;
  /** Set once shutdown was announced; prevents any further (re)connects. */
  private tunnelDisconnected = false;
  private tunnelRequestHandler:
    | ((request: Request) => Response | Promise<Response>)
    | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryAttempt = 0;
  private connecting = false;
  private connectionGeneration = 0;
  private started = false;
  private tunnelState: TunnelState = 'disconnected';

  constructor(
    private readonly deps: {
      logger: ModuleLogger;
      dataDirectory: string;
      cloudEnabled: boolean;
      cloudBaseUrl: string;
      enrollmentToken: string | undefined;
      allowDangerousUnsecureCloud: boolean;
      onTokenEnrollment?: () => TokenEnrollmentObserver;
    },
  ) {}

  setTunnelRequestHandler(
    handler: (request: Request) => Response | Promise<Response>,
  ): void {
    this.tunnelRequestHandler = handler;
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;

    // Identity is always created, regardless of cloud mode
    this.identity = await loadOrCreateIdentity(
      this.deps.dataDirectory,
      this.deps.logger,
    );

    if (!this.deps.cloudEnabled) {
      this.deps.logger.info(
        { kid: this.identity.kid },
        'Cloud connectivity disabled — identity keypair ready',
      );
      return;
    }

    // Validate cloud base URL scheme
    if (!this.deps.cloudBaseUrl.startsWith('https://')) {
      if (this.deps.allowDangerousUnsecureCloud) {
        this.deps.logger.warn(
          { cloudBaseUrl: this.deps.cloudBaseUrl },
          'Using an unsecure (http) cloud base URL — a secure (https) connection is strongly preferred. Token and key material may be exposed to network interception.',
        );
      } else {
        throw new Error(
          `Cloud base URL must use https:// (got: ${this.deps.cloudBaseUrl}). Use --allow-dangerous-unsecure-cloud to override at your own risk.`,
        );
      }
    }

    // Cloud enabled — load enrollment state
    this.enrollment = await loadEnrollmentState(
      this.deps.dataDirectory,
      this.identity.kid,
    );

    if (this.enrollment.clientId === null) {
      // Not enrolled — try headless enrollment if a token was provided.
      // Interactive enrollment is handled by the CLI UI; we do not block
      // startup with a readline prompt here.
      if (this.deps.enrollmentToken) {
        await this.enrollHeadless(this.identity);
        if (this.enrollment.clientId === null) {
          return;
        }
      } else {
        this.deps.logger.warn(
          { kid: this.identity.kid },
          'Not enrolled in Klex Cloud and no enrollment token provided. Cloud features will be unavailable. To enroll, use the CLI UI or restart with --cloud-enroll-token.',
        );
        return;
      }
    }

    // Enrolled — initialize token client
    const privateKey = await importPrivateKey(this.identity);
    this.tokenClient = createTokenClient({
      logger: this.deps.logger,
      cloudBaseUrl: this.deps.cloudBaseUrl,
      clientId: this.enrollment.clientId,
      privateKey,
      privateKeyKid: this.identity.kid,
      allowDangerousUnsecureCloud: this.deps.allowDangerousUnsecureCloud,
    });

    this.cloudApiClient = createCloudApiClient(this.deps.cloudBaseUrl, {
      headers: async () => ({
        authorization: `Bearer ${await this.getAccessToken(this.apiResource(), CLOUD_API_SCOPES)}`,
      }),
    });

    this.deps.logger.info(
      { clientId: this.enrollment.clientId },
      'Klex Cloud connectivity enabled',
    );

    // Token acquisition and tunnel establishment are best-effort background
    // work and must never block the rest of application startup.
    void this.connectTunnel();
  }

  private async connectTunnel(): Promise<void> {
    if (
      !this.started ||
      this.tunnelDisconnected ||
      this.connecting ||
      !this.tokenClient
    ) {
      return;
    }
    this.connecting = true;
    const generation = this.connectionGeneration;

    const tokenClient = this.tokenClient;
    try {
      this.tunnelState = 'connecting';
      const tunnel = await startAgentTunnel({
        baseUrl: this.apiResource(),
        accessToken: () =>
          tokenClient.getAccessToken(this.apiResource(), CLOUD_API_SCOPES),
        reconnect: true,
        reconnectDelayMs: RETRY_INITIAL_MS,
        maxReconnectDelayMs: RETRY_MAX_MS,
        // The package applies one budget to every request; onRequest narrows
        // it per route.
        requestTimeoutMs: SOUL_TUNNEL_REQUEST_TIMEOUT_MS,
        // ws hands over the socket of every (re)connect attempt here. The
        // callback owns ending the upgrade request.
        finishRequest: (upgradeRequest, socket) => {
          this.tunnelSocket = socket;
          upgradeRequest.end();
        },
        onRequest: async (request) => {
          const handler = this.tunnelRequestHandler;
          if (!handler) {
            return new Response('Admin API is not initialized', {
              status: 503,
            });
          }
          this.deps.logger.debug(
            { method: request.method, path: new URL(request.url).pathname },
            'Klex Cloud tunnel request dispatched to Admin API',
          );
          try {
            const response = await dispatchWithTimeout(request, handler);
            this.deps.logger.debug(
              {
                method: request.method,
                path: new URL(request.url).pathname,
                status: response.status,
              },
              'Klex Cloud tunnel request handled by Admin API',
            );
            return response;
          } catch (error) {
            this.deps.logger.debug(
              {
                error,
                method: request.method,
                path: new URL(request.url).pathname,
              },
              'Klex Cloud tunnel request failed in Admin API',
            );
            throw error;
          }
        },
        onConnect: () => {
          if (!this.started || generation !== this.connectionGeneration) return;
          this.retryAttempt = 0;
          this.tunnelState = 'connected';
          this.deps.logger.info(
            { clientId: this.enrollment?.clientId },
            'Klex Cloud tunnel connected',
          );
        },
        onError: (error) => {
          if (!this.started || generation !== this.connectionGeneration) return;
          this.tunnelState = 'error';
          tokenClient.invalidate(this.apiResource());
          this.deps.logger.error(
            { error },
            'Klex Cloud tunnel error; package reconnect remains active',
          );
        },
        onClose: (code, reason) => {
          if (!this.started || generation !== this.connectionGeneration) return;
          this.tunnelState = 'error';
          tokenClient.invalidate(this.apiResource());
          this.deps.logger.warn(
            { code, reason },
            'Klex Cloud tunnel disconnected; package reconnect scheduled',
          );
        },
      });
      if (!this.started || generation !== this.connectionGeneration) {
        await tunnel.stop();
        await this.awaitTunnelSocketClosed();
        return;
      }
      this.tunnel = tunnel;
    } catch (error) {
      if (!this.started || generation !== this.connectionGeneration) return;
      this.tunnelState = 'error';
      tokenClient.invalidate(this.apiResource());
      const retryDelayMs = this.scheduleReconnect();
      this.deps.logger.error(
        { error, retryAttempt: this.retryAttempt, retryDelayMs },
        'Klex Cloud tunnel connection failed; retrying',
      );
    } finally {
      if (generation === this.connectionGeneration) {
        this.connecting = false;
      }
    }
  }

  private scheduleReconnect(): number | null {
    if (!this.started || this.retryTimer) return null;
    const delay = Math.min(
      RETRY_INITIAL_MS * 2 ** this.retryAttempt,
      RETRY_MAX_MS,
    );
    this.retryAttempt += 1;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.connectTunnel();
    }, delay);
    this.retryTimer.unref?.();
    return delay;
  }

  private async enrollHeadless(identity: CloudIdentity): Promise<void> {
    const enrollmentToken = this.deps.enrollmentToken;
    if (!enrollmentToken) return;

    this.deps.logger.info('Enrolling agent in Klex Cloud (headless mode)');
    const observer = this.deps.onTokenEnrollment?.();
    try {
      const clientId = await performEnrollment(
        this.deps.cloudBaseUrl,
        enrollmentToken,
        identity,
      );
      await this.persistEnrollment(clientId, identity.kid);
      observer?.finish('enrolled');
    } catch (error) {
      observer?.attemptFailed();
      observer?.finish('failed');
      this.deps.logger.error({ error }, 'Headless cloud enrollment failed');
      throw new Error(
        `Headless enrollment failed: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  }

  async enroll(enrollmentCode: string): Promise<EnrollmentResult> {
    if (!this.identity) {
      throw new Error('Cloud connectivity has not been started');
    }
    if (!this.deps.cloudEnabled) {
      throw new Error('Cloud connectivity is disabled');
    }

    const clientId = await performEnrollment(
      this.deps.cloudBaseUrl,
      enrollmentCode,
      this.identity,
    );
    await this.resetCloudSession();
    await this.persistEnrollment(clientId, this.identity.kid);
    await this.initTokenClient();

    this.cloudApiClient = createCloudApiClient(this.deps.cloudBaseUrl, {
      headers: async () => ({
        authorization: `Bearer ${await this.getAccessToken(this.apiResource(), CLOUD_API_SCOPES)}`,
      }),
    });

    void this.connectTunnel();

    return {
      clientId,
      enrolledAt: this.enrollment?.enrolledAt ?? new Date().toISOString(),
    };
  }

  private async persistEnrollment(
    clientId: string,
    kid: string,
  ): Promise<void> {
    this.enrollment = {
      clientId,
      enrolledAt: new Date().toISOString(),
      kid,
    };
    await saveEnrollmentState(this.deps.dataDirectory, this.enrollment);
    this.deps.logger.info({ clientId }, 'Enrollment successful');
  }

  /**
   * Closes the tunnel gracefully (GOAWAY + WebSocket close 1000) and waits,
   * bounded, for the close handshake so the cloud learns about the shutdown
   * instead of detecting a dropped connection later.
   */
  private async stopTunnel(): Promise<void> {
    this.connectionGeneration += 1;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.retryAttempt = 0;
    this.connecting = false;
    const tunnel = this.tunnel;
    this.tunnel = null;
    if (tunnel) {
      await tunnel.stop();
    } else {
      // A connection attempt may still be in its handshake; close it too.
      try {
        this.tunnelSocket?.close(1000, 'stopped');
      } catch {
        // Socket already gone.
      }
    }
    await this.awaitTunnelSocketClosed();
    this.tunnelState = 'disconnected';
  }

  private async awaitTunnelSocketClosed(): Promise<void> {
    const socket = this.tunnelSocket;
    this.tunnelSocket = null;
    if (!socket || socket.readyState === socket.CLOSED) return;
    const closed = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), TUNNEL_CLOSE_TIMEOUT_MS);
      socket.once('close', () => {
        clearTimeout(timer);
        resolve(true);
      });
    });
    if (!closed) {
      this.deps.logger.warn(
        { timeoutMs: TUNNEL_CLOSE_TIMEOUT_MS },
        'Klex Cloud did not acknowledge tunnel close in time; terminating socket',
      );
      socket.terminate();
    }
  }

  async disconnect(): Promise<void> {
    if (this.tunnelDisconnected) return;
    this.tunnelDisconnected = true;
    const wasOpen = this.tunnel !== null || this.tunnelSocket !== null;
    await this.stopTunnel();
    if (wasOpen) {
      this.deps.logger.info('Klex Cloud tunnel closed for shutdown');
    }
  }

  private async resetCloudSession(): Promise<void> {
    await this.stopTunnel();
    this.cloudApiClient = null;
    this.tokenClient?.close();
    this.tokenClient = null;
  }

  private async initTokenClient(): Promise<void> {
    if (!this.identity || !this.enrollment?.clientId) return;
    const privateKey = await importPrivateKey(this.identity);
    this.tokenClient = createTokenClient({
      logger: this.deps.logger,
      cloudBaseUrl: this.deps.cloudBaseUrl,
      clientId: this.enrollment.clientId,
      privateKey,
      privateKeyKid: this.identity.kid,
      allowDangerousUnsecureCloud: this.deps.allowDangerousUnsecureCloud,
    });
  }

  getEnrollmentState(): EnrollmentState {
    if (this.enrollment) {
      return { ...this.enrollment };
    }
    return {
      clientId: null,
      enrolledAt: null,
      kid: this.identity?.kid ?? '',
    };
  }

  getCloudBaseUrl(): string {
    return this.deps.cloudBaseUrl;
  }

  async getAccessToken(resource: string, scopes: string[]): Promise<string> {
    if (!this.deps.cloudEnabled) {
      throw new Error('Cloud connectivity is disabled');
    }
    if (!this.tokenClient) {
      throw new Error('Agent is not enrolled in Klex Cloud');
    }
    return this.tokenClient.getAccessToken(resource, scopes);
  }

  invalidateAccessToken(resource: string): void {
    this.tokenClient?.invalidate(resource);
  }

  getApiClient(): CloudApiClient {
    if (!this.cloudApiClient) {
      throw new Error('Klex Cloud API client is not initialized');
    }
    return this.cloudApiClient;
  }

  isEnrolled(): boolean {
    return this.enrollment?.clientId != null;
  }

  isCloudEnabled(): boolean {
    return this.deps.cloudEnabled;
  }

  isTrustedAuthorizationServer(issuer: string): boolean {
    try {
      const expectedIssuer = new URL(
        '/api/auth',
        this.deps.cloudBaseUrl,
      ).toString();
      return new URL(issuer).toString() === expectedIssuer;
    } catch {
      return false;
    }
  }

  getTunnelState(): TunnelState {
    return this.tunnelState;
  }

  private apiResource(): string {
    return `${this.deps.cloudBaseUrl.replace(/\/$/, '')}${API_RESOURCE_PATH}`;
  }

  async close(): Promise<void> {
    if (!this.started) return;
    this.started = false;
    this.tunnelDisconnected = true;

    await this.resetCloudSession();

    this.identity = null;
    this.enrollment = null;

    this.deps.logger.info('Cloud connectivity stopped');
  }
}

export function createCloudConnectivity(
  deps: CloudConnectivityDependencies,
): CloudConnectivity {
  return new CloudConnectivityModule({
    logger: deps.logging.child({
      name: 'cloud-connectivity',
      bindings: { module: 'cloud-connectivity' },
    }),
    dataDirectory: deps.dataDirectory,
    cloudEnabled: deps.cloudEnabled,
    cloudBaseUrl: deps.cloudBaseUrl,
    enrollmentToken: deps.enrollmentToken,
    allowDangerousUnsecureCloud: deps.allowDangerousUnsecureCloud,
    onTokenEnrollment: deps.onTokenEnrollment,
  });
}
