import type { OpenAPIHono } from '@hono/zod-openapi';
import { describe, expect, it, vi } from 'vitest';

import type { ModuleLogger } from '@stagewise/logger';

import { type Config, ConfigValidationError, type KlexConfig } from '@/config';
import { defaultInstinctConfig } from '@/config/config.test-fixtures';
import type { ProviderRegistry } from '@/provider-registry';

import {
  getAgentIdentity,
  getAgentIdentityRoute,
  getAiDisclosureSettings,
  getAiDisclosureSettingsRoute,
  getMcpSettings,
  getMcpSettingsRoute,
  getModelSelection,
  getModelSelectionRoute,
  patchAgentIdentity,
  patchAgentIdentityRoute,
  patchAiDisclosureSettings,
  patchAiDisclosureSettingsRoute,
  patchMcpSettings,
  patchMcpSettingsRoute,
  patchModelSelection,
  patchModelSelectionRoute,
  type SettingsRouteDependencies,
} from './settings';
import { setupTestApp } from './test-utils';

const logger = { error: () => undefined } as unknown as ModuleLogger;
const reference = { providerId: 'openai-main', modelId: 'org:model:v2' };
const baseConfig: KlexConfig = {
  configVersion: 2,
  allowAutonomousMcpServers: true,
  disableDiagnosticsAccess: false,
  aiDisclosure: false,
  instinct: defaultInstinctConfig,
  officialName: 'Agent',
  providers: {
    'openai-main': {
      type: 'openai',
      settings: { apiKey: '${env:OPENAI_API_KEY}' },
      knownModels: { 'org:model:v2': { displayName: 'Model' } },
    },
  },
  modelSelection: {
    chat: [reference],
    consult: [],
    compaction: [],
    memory: [],
    imageVision: [],
    audioListening: [],
    instincts: [],
    voice: { sts: [] },
  },
  mcpServers: {},
  timezone: 'UTC',
  extensions: {
    memory: {
      episodes: {
        maxCharacters: 50_000,
        maxDurationMs: 3_600_000,
        idleTimeoutMs: 600_000,
      },
    },
  },
};

function app(
  config: Config,
  providerRegistry: Partial<ProviderRegistry> = {},
): OpenAPIHono {
  const deps: SettingsRouteDependencies = {
    config,
    logger,
    timezone: 'UTC',
    providerRegistry: providerRegistry as ProviderRegistry,
  };
  return setupTestApp((route) => {
    route.openapi(getAiDisclosureSettingsRoute, getAiDisclosureSettings(deps));
    route.openapi(
      patchAiDisclosureSettingsRoute,
      patchAiDisclosureSettings(deps),
    );
    route.openapi(getMcpSettingsRoute, getMcpSettings(deps));
    route.openapi(patchMcpSettingsRoute, patchMcpSettings(deps));
    route.openapi(getAgentIdentityRoute, getAgentIdentity(deps));
    route.openapi(patchAgentIdentityRoute, patchAgentIdentity(deps));
    route.openapi(getModelSelectionRoute, getModelSelection(deps));
    route.openapi(patchModelSelectionRoute, patchModelSelection(deps));
  });
}

describe('settings routes', () => {
  it('gets and patches agent identity', async () => {
    const config = {
      get: () => baseConfig,
      mutate: vi.fn(async (fn) => fn(baseConfig)),
    } as unknown as Config;
    const settingsApp = app(config);

    const getResponse = await settingsApp.request('/v1/settings/agent');
    expect(await getResponse.json()).toEqual({
      officialName: 'Agent',
      allowAutonomousMcpServers: true,
    });
    const patchResponse = await settingsApp.request('/v1/settings/agent', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ officialName: 'Renamed' }),
    });
    expect(patchResponse.status).toBe(200);
    expect(await patchResponse.json()).toEqual({
      officialName: 'Renamed',
      allowAutonomousMcpServers: true,
    });
  });

  it('no longer exposes telemetry settings', async () => {
    const config = { get: () => baseConfig } as unknown as Config;
    const response = await app(config).request('/v1/settings/telemetry');
    expect(response.status).toBe(404);
  });

  it('returns explicit provider/model references without colon parsing', async () => {
    const response = await app({ get: () => baseConfig } as Config).request(
      '/v1/settings/model-selection',
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      chat: [reference],
      voice: { sts: [] },
      audioListening: [],
    });
  });

  it('updates STS voices without TTS/STT lists and preserves Audio Listening', async () => {
    const audioListening = [{ ...reference, modelId: 'gpt-audio-1.5' }];
    let selection = { ...baseConfig.modelSelection, audioListening };
    const voice = {
      sts: [{ ...reference, modelId: 'gpt-realtime', voiceId: 'cedar' }],
    };
    const updateModelSelection = vi.fn(async (patch) => {
      selection = { ...selection, ...patch };
      return {
        ok: true as const,
        code: 'available' as const,
        value: { selection, warnings: [] },
      };
    });
    const response = await app({ get: () => baseConfig } as Config, {
      updateModelSelection,
    }).request('/v1/settings/model-selection', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ voice }),
    });
    expect(response.status).toBe(200);
    expect(updateModelSelection).toHaveBeenCalledWith({ voice });
    const body = (await response.json()) as {
      voice: unknown;
      audioListening: unknown;
    };
    expect(body.voice).toEqual(voice);
    expect(body.audioListening).toEqual(audioListening);
  });

  it.each(['chat', 'instincts'] as const)(
    'updates %s references whose native model ID contains colons',
    async (purpose) => {
      let current = baseConfig;
      const config = { get: () => current } as unknown as Config;
      const next = {
        providerId: 'openai-main',
        modelId: 'namespace:model:latest',
      };
      const response = await app(config, {
        updateModelSelection: vi.fn(async (patch) => {
          current = {
            ...current,
            modelSelection: { ...current.modelSelection, ...patch },
          };
          return {
            ok: true as const,
            code: 'available' as const,
            value: { selection: current.modelSelection, warnings: [] },
          };
        }),
      }).request('/v1/settings/model-selection', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ [purpose]: [next] }),
      });
      expect(response.status).toBe(200);
      expect(current.modelSelection[purpose]).toEqual([
        purpose === 'instincts' ? { ...next, api: 'generation' } : next,
      ]);
    },
  );

  it('rejects unknown provider instance IDs', async () => {
    const config = { get: () => baseConfig } as unknown as Config;
    const response = await app(config, {
      updateModelSelection: vi.fn(async () => ({
        ok: false as const,
        code: 'referential_integrity' as const,
        message: "Model selection 'chat' references unknown provider 'missing'",
      })),
    }).request('/v1/settings/model-selection', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        chat: [{ providerId: 'missing', modelId: 'model' }],
      }),
    });
    expect(response.status).toBe(400);
  });
});

it('shares MCP policy between dedicated and agent settings and validates input', async () => {
  let state = structuredClone(baseConfig);
  const config = {
    get: () => state,
    mutate: vi.fn(async (fn) => {
      state = fn(state);
      return state;
    }),
  } as unknown as Config;
  const api = app(config);
  expect(await (await api.request('/v1/settings/mcp')).json()).toEqual({
    allowAutonomousMcpServers: true,
  });
  for (const path of ['/v1/settings/mcp', '/v1/settings/agent']) {
    const response = await api.request(path, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ allowAutonomousMcpServers: false }),
    });
    expect(response.status).toBe(200);
    expect(state.allowAutonomousMcpServers).toBe(false);
    expect(state.officialName).toBe('Agent');
  }
  expect(await (await api.request('/v1/settings/mcp')).json()).toEqual({
    allowAutonomousMcpServers: false,
  });
  expect(
    (
      await api.request('/v1/settings/mcp', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ allowAutonomousMcpServers: 'false' }),
      })
    ).status,
  ).toBe(400);
});

it('gets default AI disclosure and persists both toggle values', async () => {
  let current = { ...baseConfig };
  const config = {
    get: () => current,
    mutate: vi.fn(async (fn) => {
      current = fn(current);
      return current;
    }),
  } as unknown as Config;
  const api = app(config);
  expect(
    await (await api.request('/v1/settings/ai-disclosure')).json(),
  ).toEqual({ aiDisclosure: false });
  for (const aiDisclosure of [true, false]) {
    const response = await api.request('/v1/settings/ai-disclosure', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ aiDisclosure }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ aiDisclosure });
    expect(
      await (await api.request('/v1/settings/ai-disclosure')).json(),
    ).toEqual({ aiDisclosure });
    expect(current).toEqual({ ...baseConfig, aiDisclosure });
  }
});
it.each([{}, { aiDisclosure: 'true' }, { aiDisclosure: null }])(
  'rejects invalid disclosure body %j before mutation',
  async (body) => {
    const mutate = vi.fn();
    const response = await app({
      get: () => baseConfig,
      mutate,
    } as unknown as Config).request('/v1/settings/ai-disclosure', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    expect(response.status).toBe(400);
    expect(mutate).not.toHaveBeenCalled();
  },
);
it.each([
  [new ConfigValidationError('Invalid config'), 400, 'invalid_request'],
  [new Error('write failed'), 500, 'internal_error'],
])('handles disclosure update failure %s', async (error, status, code) => {
  const config = {
    get: () => baseConfig,
    mutate: vi.fn().mockRejectedValue(error),
  } as unknown as Config;
  const response = await app(config).request('/v1/settings/ai-disclosure', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ aiDisclosure: true }),
  });
  expect(response.status).toBe(status);
  expect(await response.json()).toMatchObject({ code });
});
