import { type ServerType, serve } from '@hono/node-server';

import type { ModuleLogger, RootLogger } from '@stagewise/logger';

import type { CloudConnectivity } from '@/cloud-connectivity';
import type { Config } from '@/config';
import type { Diagnostics, DiagnosticsTokenVerifier } from '@/diagnostics';
import type { Introspector } from '@/introspection';
import type { Mcp } from '@/mcp';
import type { ModelCallLogger } from '@/model-call-logger';
import type { ProviderRegistry } from '@/provider-registry';
import type { EpisodeSummaryLog } from '@/session/chat/extensions/episode-summary/summary-log';
import type { EntityStore } from '@/session/chat/extensions/memory/writer/entities';
import type { Soul } from '@/session/chat/extensions/soul';
import type { TodoList } from '@/session/chat/extensions/todos/todo-list';
import type { SessionHistory } from '@/session-history';
import type { SkillRegistry } from '@/skills';

import { createAdminApp } from './server';

export interface AdminApiDependencies {
  entityStore?: EntityStore;
  logging: RootLogger;
  config: Config;
  mcp: Mcp;
  introspector: Introspector;
  modelCallLogger: ModelCallLogger;
  providerRegistry: ProviderRegistry;
  cloudConnectivity: CloudConnectivity;
  diagnostics: Diagnostics;
  diagnosticsTokens: DiagnosticsTokenVerifier;
  sessionHistory: SessionHistory;
  skillRegistry: SkillRegistry;
  episodeSummaryLog: EpisodeSummaryLog;
  todoList: TodoList;
  soul: Soul;
  localPort: number | undefined;
  timezone: string;
}

export interface AdminApi {
  start(): Promise<void>;
  close(): Promise<void>;
  handle(request: Request): Response | Promise<Response>;
}

class AdminApiModule implements AdminApi {
  private server: ServerType | null = null;
  private app: ReturnType<typeof createAdminApp> | null = null;
  private started = false;
  private readonly shutdown = new AbortController();

  constructor(
    private readonly deps: {
      entityStore?: EntityStore;
      logger: ModuleLogger;
      config: Config;
      mcp: Mcp;
      introspector: Introspector;
      modelCallLogger: ModelCallLogger;
      providerRegistry: ProviderRegistry;
      cloudConnectivity: CloudConnectivity;
      diagnostics: Diagnostics;
      diagnosticsTokens: DiagnosticsTokenVerifier;
      sessionHistory: SessionHistory;
      skillRegistry: SkillRegistry;
      episodeSummaryLog: EpisodeSummaryLog;
      todoList: TodoList;
      soul: Soul;
      localPort: number | undefined;
      timezone: string;
    },
  ) {}

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;

    this.app = createAdminApp({
      entityStore: this.deps.entityStore,
      config: this.deps.config,
      mcp: this.deps.mcp,
      introspector: this.deps.introspector,
      modelCallLogger: this.deps.modelCallLogger,
      providerRegistry: this.deps.providerRegistry,
      cloudConnectivity: this.deps.cloudConnectivity,
      diagnostics: this.deps.diagnostics,
      diagnosticsTokens: this.deps.diagnosticsTokens,
      sessionHistory: this.deps.sessionHistory,
      skillRegistry: this.deps.skillRegistry,
      episodeSummaryLog: this.deps.episodeSummaryLog,
      todoList: this.deps.todoList,
      soul: this.deps.soul,
      soulAbortSignal: this.shutdown.signal,
      logger: this.deps.logger,
      localPort: this.deps.localPort,
      timezone: this.deps.timezone,
    });

    if (this.deps.localPort === undefined) {
      this.deps.logger.info('AdminAPI running without a local port');
      return;
    }

    // Loopback only: the admin API has no authentication middleware and its
    // routes expose configuration and provider data. Binding 0.0.0.0 exposed
    // that to the whole local network under `--no-cloud`. Use the IPv4
    // literal rather than 'localhost', which can resolve to IPv6 ::1 only.
    const app = this.app;
    this.server = await new Promise<ServerType>((resolve) => {
      const server = serve(
        {
          fetch: app.fetch,
          port: this.deps.localPort,
          hostname: '127.0.0.1',
        },
        (info) => {
          this.deps.logger.warn(
            { address: info.address, port: info.port },
            'DANGER: unauthenticated Admin API is available on a local port',
          );
          resolve(server);
        },
      );
    });
  }

  handle(request: Request): Response | Promise<Response> {
    if (!this.app) throw new Error('Admin API is not started');
    return this.app.fetch(request);
  }

  async close(): Promise<void> {
    if (!this.started) return;
    // Cancel one-shot soul calls even when requests use the in-process tunnel
    // handler and there is no local listener to close.
    this.shutdown.abort();
    const server = this.server;
    if (!server) return;

    await new Promise<void>((resolve) => server.close(() => resolve()));
    this.server = null;
    this.deps.logger.info('AdminAPI stopped');
  }
}

export function createAdminApi(deps: AdminApiDependencies): AdminApi {
  return new AdminApiModule({
    entityStore: deps.entityStore,
    logger: deps.logging.child({
      name: 'admin-api',
      bindings: { module: 'admin-api' },
    }),
    config: deps.config,
    mcp: deps.mcp,
    introspector: deps.introspector,
    modelCallLogger: deps.modelCallLogger,
    providerRegistry: deps.providerRegistry,
    cloudConnectivity: deps.cloudConnectivity,
    diagnostics: deps.diagnostics,
    diagnosticsTokens: deps.diagnosticsTokens,
    sessionHistory: deps.sessionHistory,
    skillRegistry: deps.skillRegistry,
    episodeSummaryLog: deps.episodeSummaryLog,
    todoList: deps.todoList,
    soul: deps.soul,
    localPort: deps.localPort,
    timezone: deps.timezone,
  });
}
