import { OpenAPIHono } from '@hono/zod-openapi';

import type { ModuleLogger } from '@stagewise/logger';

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

import { createErrorHandler, notFoundHandler, validationHook } from './errors';
import {
  enrollCloud,
  enrollCloudRoute,
  getCloudStatus,
  getCloudStatusRoute,
} from './routes/v1/cloud';
import {
  getDiagnosticsAccess,
  getDiagnosticsAccessRoute,
  getDiagnosticsDebugLog,
  getDiagnosticsDebugLogRoute,
  getDiagnosticsIssues,
  getDiagnosticsIssuesRoute,
  putDiagnosticsAccess,
  putDiagnosticsAccessRoute,
} from './routes/v1/diagnostics';
import {
  listEpisodeSummaries,
  listEpisodeSummariesRoute,
} from './routes/v1/episode-summaries';
import { getHealth, healthRoute } from './routes/v1/health';
import {
  getIntrospectionPathHandler,
  getIntrospectionRoot,
  introspectionRootRoute,
  registerIntrospectionPathRoute,
} from './routes/v1/introspection';
import {
  approveMcpServer,
  approveMcpServerRoute,
  createMcpServer,
  createMcpServerRoute,
  deleteMcpServer,
  deleteMcpServerRoute,
  getMcpServer,
  getMcpServerRoute,
  getMcpServers,
  getMcpServersRoute,
  getMcpToolCallHistory,
  getMcpToolCallHistoryRoute,
  updateMcpServer,
  updateMcpServerRoute,
} from './routes/v1/mcp';
import {
  cancelAuthorization,
  cancelAuthorizationRoute,
  completeAuthorization,
  completeAuthorizationRoute,
  startAuthorization,
  startAuthorizationRoute,
} from './routes/v1/mcp.authorization';
import {
  getMemoryEntity,
  getMemoryEntityRoute,
  getMemoryGraph,
  getMemoryGraphRoute,
  listMemoryEntities,
  listMemoryEntitiesRoute,
  listMemoryRelationshipTypes,
  listMemoryRelationshipTypesRoute,
  listMemoryTags,
  listMemoryTagsRoute,
} from './routes/v1/memory';
import {
  validateModel,
  validateModelRoute,
} from './routes/v1/model-validation';
import {
  canAddProvider,
  canAddProviderRoute,
  createKnownModel,
  createKnownModelRoute,
  createProvider,
  createProviderRoute,
  deleteKnownModel,
  deleteKnownModelRoute,
  deleteProvider,
  deleteProviderRoute,
  getProviderModels,
  getProviderModelsRoute,
  getProviders,
  getProvidersRoute,
  getProviderTypes,
  getProviderTypesRoute,
  getProviderVoices,
  getProviderVoicesRoute,
  testProvider,
  testProviderRoute,
  updateKnownModel,
  updateKnownModelRoute,
  updateProvider,
  updateProviderRoute,
} from './routes/v1/providers';
import {
  cancelProviderAuthorization,
  cancelProviderAuthorizationRoute,
  deleteProviderCredentials,
  deleteProviderCredentialsRoute,
  startProviderAuthorization,
  startProviderAuthorizationRoute,
} from './routes/v1/providers.authorization';
import {
  getSessionHistory,
  getSessionHistoryMessages,
  getSessionHistoryMessagesRoute,
  getSessionHistoryRoute,
  listSessionHistory,
  listSessionHistoryRoute,
} from './routes/v1/sessions';
import {
  getAgentIdentity,
  getAgentIdentityRoute,
  getAiDisclosureSettings,
  getAiDisclosureSettingsRoute,
  getMcpSettings,
  getMcpSettingsRoute,
  getModelSelection,
  getModelSelectionRoute,
  getTimezone,
  getTimezoneRoute,
  patchAgentIdentity,
  patchAgentIdentityRoute,
  patchAiDisclosureSettings,
  patchAiDisclosureSettingsRoute,
  patchMcpSettings,
  patchMcpSettingsRoute,
  patchModelSelection,
  patchModelSelectionRoute,
} from './routes/v1/settings';
import {
  deleteLegacySkill,
  deleteLegacySkillRoute,
  deleteSkill,
  deleteSkillReference,
  deleteSkillReferenceRoute,
  deleteSkillRoute,
  getLegacySkill,
  getLegacySkillRoute,
  getSkill,
  getSkillReference,
  getSkillReferenceRoute,
  getSkillRoute,
  listSkills,
  listSkillsRoute,
  putSkill,
  putSkillReference,
  putSkillReferenceRoute,
  putSkillRoute,
  replaceTemplateSkills,
  replaceTemplateSkillsRoute,
  updateLegacySkill,
  updateLegacySkillRoute,
  updateSkill,
  updateSkillRoute,
} from './routes/v1/skills';
import {
  createSoul,
  createSoulRoute,
  getSoul,
  getSoulRoute,
  getSoulStatus,
  getSoulStatusRoute,
  patchSoul,
  patchSoulRoute,
  putSoul,
  putSoulRoute,
} from './routes/v1/soul';
import {
  createTodo,
  createTodoRoute,
  deleteTodo,
  deleteTodoRoute,
  listTodos,
  listTodosRoute,
  updateTodo,
  updateTodoRoute,
} from './routes/v1/todos';
import { getUsage, getUsageRoute } from './routes/v1/usage';

export interface AdminAppDependencies {
  entityStore?: EntityStore;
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
  soulAbortSignal?: AbortSignal;
  logger: ModuleLogger;
  localPort: number | undefined;
  timezone: string;
}

export function createAdminApp(deps: AdminAppDependencies) {
  const app = new OpenAPIHono({
    defaultHook: validationHook,
  });

  app.use('*', async (c, next) => {
    deps.logger.debug(
      { method: c.req.method, path: c.req.path },
      'Admin API request',
    );
    await next();
  });

  app.onError(
    createErrorHandler((error) => {
      deps.logger.error({ error }, 'Unhandled error in admin API');
    }),
  );
  app.notFound(notFoundHandler);

  const routedApp = app
    .openapi(listMemoryEntitiesRoute, listMemoryEntities(deps))
    .openapi(getMemoryEntityRoute, getMemoryEntity(deps))
    .openapi(listMemoryTagsRoute, listMemoryTags(deps))
    .openapi(
      listMemoryRelationshipTypesRoute,
      listMemoryRelationshipTypes(deps),
    )
    .openapi(getMemoryGraphRoute, getMemoryGraph(deps))
    .openapi(healthRoute, getHealth())
    .openapi(getSoulRoute, getSoul(deps))
    .openapi(getSoulStatusRoute, getSoulStatus(deps))
    .openapi(createSoulRoute, createSoul(deps))
    .openapi(patchSoulRoute, patchSoul(deps))
    .openapi(putSoulRoute, putSoul(deps))
    .openapi(getCloudStatusRoute, getCloudStatus(deps))
    .openapi(enrollCloudRoute, enrollCloud(deps))
    .openapi(getDiagnosticsAccessRoute, getDiagnosticsAccess(deps))
    .openapi(putDiagnosticsAccessRoute, putDiagnosticsAccess(deps))
    .openapi(getDiagnosticsIssuesRoute, getDiagnosticsIssues(deps))
    .openapi(getDiagnosticsDebugLogRoute, getDiagnosticsDebugLog(deps))
    .openapi(getAiDisclosureSettingsRoute, getAiDisclosureSettings(deps))
    .openapi(patchAiDisclosureSettingsRoute, patchAiDisclosureSettings(deps))
    .openapi(getMcpSettingsRoute, getMcpSettings(deps))
    .openapi(patchMcpSettingsRoute, patchMcpSettings(deps))
    .openapi(approveMcpServerRoute, approveMcpServer(deps))
    .openapi(getAgentIdentityRoute, getAgentIdentity(deps))
    .openapi(patchAgentIdentityRoute, patchAgentIdentity(deps))
    .openapi(getModelSelectionRoute, getModelSelection(deps))
    .openapi(patchModelSelectionRoute, patchModelSelection(deps))
    .openapi(getTimezoneRoute, getTimezone(deps))
    .openapi(
      introspectionRootRoute,
      getIntrospectionRoot({ introspector: deps.introspector }),
    )
    .openapi(getMcpServersRoute, getMcpServers(deps))
    .openapi(getMcpServerRoute, getMcpServer(deps))
    .openapi(createMcpServerRoute, createMcpServer(deps))
    .openapi(updateMcpServerRoute, updateMcpServer(deps))
    .openapi(deleteMcpServerRoute, deleteMcpServer(deps))
    .openapi(getMcpToolCallHistoryRoute, getMcpToolCallHistory(deps))
    .openapi(startAuthorizationRoute, startAuthorization(deps))
    .openapi(cancelAuthorizationRoute, cancelAuthorization(deps))
    .openapi(completeAuthorizationRoute, completeAuthorization(deps))
    .openapi(listSessionHistoryRoute, listSessionHistory(deps))
    .openapi(getSessionHistoryRoute, getSessionHistory(deps))
    .openapi(getSessionHistoryMessagesRoute, getSessionHistoryMessages(deps))
    .openapi(getUsageRoute, getUsage(deps))
    .openapi(listSkillsRoute, listSkills(deps))
    .openapi(getSkillRoute, getSkill(deps))
    .openapi(updateSkillRoute, updateSkill(deps))
    .openapi(putSkillRoute, putSkill(deps))
    .openapi(deleteSkillRoute, deleteSkill(deps))
    .openapi(getSkillReferenceRoute, getSkillReference(deps))
    .openapi(putSkillReferenceRoute, putSkillReference(deps))
    .openapi(deleteSkillReferenceRoute, deleteSkillReference(deps))
    .openapi(replaceTemplateSkillsRoute, replaceTemplateSkills(deps))
    // LEGACY(skill-registry): bare-name skill routes, see `routes/v1/skills.ts`.
    .openapi(getLegacySkillRoute, getLegacySkill(deps))
    .openapi(updateLegacySkillRoute, updateLegacySkill(deps))
    .openapi(deleteLegacySkillRoute, deleteLegacySkill(deps))
    .openapi(listEpisodeSummariesRoute, listEpisodeSummaries(deps))
    .openapi(listTodosRoute, listTodos(deps))
    .openapi(createTodoRoute, createTodo(deps))
    .openapi(updateTodoRoute, updateTodo(deps))
    .openapi(deleteTodoRoute, deleteTodo(deps))
    .openapi(getProviderTypesRoute, getProviderTypes(deps))
    .openapi(canAddProviderRoute, canAddProvider(deps))
    .openapi(getProvidersRoute, getProviders(deps))
    .openapi(createProviderRoute, createProvider(deps))
    .openapi(updateProviderRoute, updateProvider(deps))
    .openapi(deleteProviderRoute, deleteProvider(deps))
    .openapi(testProviderRoute, testProvider(deps))
    .openapi(startProviderAuthorizationRoute, startProviderAuthorization(deps))
    .openapi(
      cancelProviderAuthorizationRoute,
      cancelProviderAuthorization(deps),
    )
    .openapi(deleteProviderCredentialsRoute, deleteProviderCredentials(deps))
    .openapi(validateModelRoute, validateModel(deps))
    .openapi(getProviderModelsRoute, getProviderModels(deps))
    .openapi(getProviderVoicesRoute, getProviderVoices(deps))
    .openapi(createKnownModelRoute, createKnownModel(deps))
    .openapi(updateKnownModelRoute, updateKnownModel(deps))
    .openapi(deleteKnownModelRoute, deleteKnownModel(deps));

  registerIntrospectionPathRoute(app);

  // OpenAPI spec endpoint
  app.doc('/v1/openapi.json', {
    openapi: '3.0.0',
    info: {
      title: 'Klex Bot Admin API',
      version: '1.0.0',
      description:
        'Observability and management API for the Klex Bot admin plane. Provides session state, token consumption, MCP connection status, tool call history, and configuration management.',
    },
    // Only advertise a local server when the dangerous opt-in is enabled.
    ...(deps.localPort === undefined
      ? {}
      : { servers: [{ url: `http://127.0.0.1:${deps.localPort}` }] }),
  });

  const appWithIntrospection = routedApp.get(
    '/v1/introspect/:path{.+}',
    getIntrospectionPathHandler({ introspector: deps.introspector }),
  );

  return appWithIntrospection;
}

export type AdminApp = ReturnType<typeof createAdminApp>;
