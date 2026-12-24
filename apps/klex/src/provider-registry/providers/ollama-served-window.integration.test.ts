import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { RootLogger } from '@stagewise/logger';

import {
  CONFIG_FILE_NAME,
  CONFIG_STORE_DEFINITION,
  createConfig,
} from '@/config';
import { completeV4StoredConfig } from '@/config/config.test-fixtures';
import { createLocalData } from '@/local-data';
import { KLEX_VERSION } from '@/release';

import {
  createProviderRegistry,
  type ProviderRegistry,
} from '../provider-registry';
import { ollamaProviderDefinition } from './ollama';

const logging = {
  child: () => ({
    error: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    debug: () => undefined,
    trace: () => undefined,
  }),
} as unknown as RootLogger;

interface FakeOllama {
  /** Models `api/ps` reports as loaded, with their served window. */
  loaded: { name: string; model?: string; context_length?: unknown }[];
  /** `api/show` maximum per model; absent means no `model_info`. */
  maximum: Record<string, { key: string; value: number }>;
  /** Window a `/v1` warm-up loads a model with; undefined loads nothing. */
  warmupLoads?: number;
  psDelayMs?: number;
  psBody?: string;
  calls: { ps: number; warmup: number; show: number };
}

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

async function fakeOllama(state: Partial<FakeOllama>): Promise<{
  state: FakeOllama;
  baseUrl: string;
  stop: () => Promise<void>;
}> {
  const full: FakeOllama = {
    loaded: [],
    maximum: {},
    calls: { ps: 0, warmup: 0, show: 0 },
    ...state,
  };
  const server: Server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => {
      body += chunk;
    });
    request.on('end', async () => {
      const json = (value: unknown) => {
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify(value));
      };
      if (request.url === '/api/ps') {
        full.calls.ps += 1;
        if (full.psDelayMs)
          await new Promise((resolve) => setTimeout(resolve, full.psDelayMs));
        if (full.psBody !== undefined) {
          response.setHeader('content-type', 'text/html');
          response.end(full.psBody);
          return;
        }
        json({ models: full.loaded });
        return;
      }
      if (request.url === '/api/show') {
        full.calls.show += 1;
        const { model } = JSON.parse(body || '{}') as { model: string };
        const maximum = full.maximum[model];
        json({
          capabilities: ['completion', 'tools'],
          ...(maximum && { model_info: { [maximum.key]: maximum.value } }),
        });
        return;
      }
      if (request.url === '/api/tags') {
        json({ models: [] });
        return;
      }
      if (request.url === '/v1/chat/completions') {
        full.calls.warmup += 1;
        const { model } = JSON.parse(body || '{}') as { model: string };
        if (full.warmupLoads !== undefined)
          full.loaded.push({
            name: model.includes(':') ? model : `${model}:latest`,
            context_length: full.warmupLoads,
          });
        json({
          id: 'warmup',
          object: 'chat.completion',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: '.' },
              finish_reason: 'length',
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        });
        return;
      }
      response.statusCode = 404;
      response.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const stop = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  cleanup.push(stop);
  const { port } = server.address() as AddressInfo;
  return { state: full, baseUrl: `http://127.0.0.1:${port}/v1`, stop };
}

async function registryFor(baseUrl: string): Promise<ProviderRegistry> {
  const path = await mkdtemp(join(tmpdir(), 'klex-ollama-window-'));
  await writeFile(
    join(path, CONFIG_FILE_NAME),
    JSON.stringify({
      configVersion: 2,
      officialName: 'Ollama Window Agent',
      providers: {},
      modelSelection: completeV4StoredConfig.modelSelection,
      mcpServers: {},
    }),
  );
  await createLocalData({
    logging,
    dataDirectory: path,
    klexVersion: KLEX_VERSION,
    stores: [CONFIG_STORE_DEFINITION],
  }).start();
  const config = createConfig({ logging, dataDirectory: path, env: {} });
  await config.start();
  const registry = createProviderRegistry({
    logging,
    config,
    definitions: [ollamaProviderDefinition],
  });
  await registry.start();
  cleanup.push(async () => {
    await registry.close();
    await config.close();
    await rm(path, { recursive: true, force: true });
  });
  const added = await registry.addInstance({
    id: 'ollama',
    type: 'ollama',
    settings: { baseUrl },
  });
  expect(added).toMatchObject({ ok: true });
  return registry;
}

type MaybeRefreshing = ProviderRegistry & {
  refreshServedContextSize?: (reference: {
    providerId: string;
    modelId: string;
  }) => Promise<void>;
};

async function windowOf(registry: ProviderRegistry, modelId: string) {
  const reference = { providerId: 'ollama', modelId };
  await (registry as MaybeRefreshing).refreshServedContextSize?.(reference);
  const { contextSize, contextSizeSource } = registry.resolveModel(reference);
  return { contextSize, contextSizeSource };
}

const served = (contextSize: number) => ({
  contextSize,
  contextSizeSource: 'served',
});
const guessed = { contextSize: 200_000, contextSizeSource: 'default' };

describe('Ollama served window (step 7)', () => {
  it('learns the window of a model that is not loaded yet, by loading it the way requests do (T1, O15)', async () => {
    const ollama = await fakeOllama({ warmupLoads: 4_096 });
    const registry = await registryFor(ollama.baseUrl);

    expect(await windowOf(registry, 'llama3.2:3b')).toEqual(served(4_096));
    expect(ollama.state.calls.warmup).toBe(1);
  });

  it('uses the window Ollama serves, not the model maximum from api/show (T2)', async () => {
    const ollama = await fakeOllama({
      loaded: [{ name: 'llama3.2:3b', context_length: 4_096 }],
      maximum: {
        'llama3.2:3b': { key: 'llama.context_length', value: 131_072 },
      },
    });
    const registry = await registryFor(ollama.baseUrl);
    await registry.listModels('ollama');

    expect(await windowOf(registry, 'llama3.2:3b')).toEqual(served(4_096));
    expect(ollama.state.calls.warmup).toBe(0);
  });

  it('caps the served window by a smaller model maximum, whatever the family key (O17, O18)', async () => {
    const ollama = await fakeOllama({
      loaded: [{ name: 'qwen3:8b', context_length: 8_192 }],
      maximum: { 'qwen3:8b': { key: 'qwen3.context_length', value: 4_096 } },
    });
    const registry = await registryFor(ollama.baseUrl);

    expect(await windowOf(registry, 'qwen3:8b')).toEqual(served(4_096));
  });

  it('uses the served window when api/show has no model_info (O17)', async () => {
    const ollama = await fakeOllama({
      loaded: [{ name: 'gemma3:4b', context_length: 8_192 }],
    });
    const registry = await registryFor(ollama.baseUrl);

    expect(await windowOf(registry, 'gemma3:4b')).toEqual(served(8_192));
  });

  it.each([
    [
      'a bare name matches its :latest entry (O10)',
      'llama3.2',
      'llama3.2:latest',
    ],
    [
      'a registry port is not a tag (O12)',
      'host:5000/ns/model',
      'host:5000/ns/model:latest',
    ],
    [
      'a quantization tag is kept (O13)',
      'hf.co/user/repo:Q4_K_M',
      'hf.co/user/repo:Q4_K_M',
    ],
    ['spaces around a name are ignored (O14)', 'llama3.2', ' llama3.2:latest '],
  ])('%s', async (_name, selected, listed) => {
    const ollama = await fakeOllama({
      loaded: [{ name: listed, context_length: 16_384 }],
    });
    const registry = await registryFor(ollama.baseUrl);

    expect(await windowOf(registry, selected)).toEqual(served(16_384));
  });

  it('matches the model field of api/ps as well as the name (O10)', async () => {
    const ollama = await fakeOllama({
      loaded: [
        { name: 'alias', model: 'llama3.2:latest', context_length: 16_384 },
      ],
    });
    const registry = await registryFor(ollama.baseUrl);

    expect(await windowOf(registry, 'llama3.2')).toEqual(served(16_384));
  });

  it('does not take the window of another tag of the same model (O11)', async () => {
    const ollama = await fakeOllama({
      loaded: [{ name: 'llama3.2:1b', context_length: 4_096 }],
    });
    const registry = await registryFor(ollama.baseUrl);

    expect(await windowOf(registry, 'llama3.2:3b')).toEqual(guessed);
  });

  it('keeps the guess when api/ps has no context_length (O16)', async () => {
    const ollama = await fakeOllama({
      loaded: [{ name: 'llama3.2:3b' }],
      maximum: {
        'llama3.2:3b': { key: 'llama.context_length', value: 131_072 },
      },
    });
    const registry = await registryFor(ollama.baseUrl);

    expect(await windowOf(registry, 'llama3.2:3b')).toEqual(guessed);
  });

  it('ignores a bad context_length in api/ps', async () => {
    const ollama = await fakeOllama({
      loaded: [{ name: 'llama3.2:3b', context_length: '4096' }],
    });
    const registry = await registryFor(ollama.baseUrl);

    expect(await windowOf(registry, 'llama3.2:3b')).toEqual(guessed);
  });

  it('changes nothing and does not throw when Ollama is not running (O19)', async () => {
    const ollama = await fakeOllama({});
    const registry = await registryFor(ollama.baseUrl);
    await ollama.stop();

    expect(await windowOf(registry, 'llama3.2:3b')).toEqual(guessed);
  });

  it('gives up on a slow api/ps without throwing (O20)', async () => {
    const ollama = await fakeOllama({
      psDelayMs: 4_000,
      loaded: [{ name: 'llama3.2:3b', context_length: 4_096 }],
    });
    const registry = await registryFor(ollama.baseUrl);
    const started = Date.now();

    expect(await windowOf(registry, 'llama3.2:3b')).toEqual(guessed);
    expect(Date.now() - started).toBeLessThan(3_900);
  }, 15_000);

  it('ignores an api/ps answer that is not JSON (O21)', async () => {
    const ollama = await fakeOllama({ psBody: '<html>proxy error</html>' });
    const registry = await registryFor(ollama.baseUrl);

    expect(await windowOf(registry, 'llama3.2:3b')).toEqual(guessed);
  });

  it('uses the first valid entry when api/ps lists a name twice (O22)', async () => {
    const ollama = await fakeOllama({
      loaded: [
        { name: 'llama3.2:3b', context_length: 0 },
        { name: 'llama3.2:3b', context_length: 8_192 },
        { name: 'llama3.2:3b', context_length: 2_048 },
      ],
    });
    const registry = await registryFor(ollama.baseUrl);

    expect(await windowOf(registry, 'llama3.2:3b')).toEqual(served(8_192));
  });

  it('asks Ollama at most once per 15 seconds per model, then picks up a new window (O23, O24)', async () => {
    const ollama = await fakeOllama({
      loaded: [{ name: 'llama3.2:3b', context_length: 4_096 }],
    });
    const registry = await registryFor(ollama.baseUrl);
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      for (let index = 0; index < 50; index += 1) {
        expect(await windowOf(registry, 'llama3.2:3b')).toEqual(served(4_096));
        now += 200;
      }
      expect(ollama.state.calls.ps).toBe(1);

      ollama.state.loaded = [{ name: 'llama3.2:3b', context_length: 32_768 }];
      now += 15_000;
      expect(await windowOf(registry, 'llama3.2:3b')).toEqual(served(32_768));
      expect(ollama.state.calls.ps).toBe(2);
    } finally {
      clock.mockRestore();
    }
  });

  it('keeps the last served window when a later check fails', async () => {
    const ollama = await fakeOllama({
      loaded: [{ name: 'llama3.2:3b', context_length: 4_096 }],
    });
    const registry = await registryFor(ollama.baseUrl);
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      expect(await windowOf(registry, 'llama3.2:3b')).toEqual(served(4_096));
      ollama.state.psBody = '<html>busy</html>';
      now += 15_000;
      expect(await windowOf(registry, 'llama3.2:3b')).toEqual(served(4_096));
      expect(ollama.state.calls.ps).toBe(2);
    } finally {
      clock.mockRestore();
    }
  });

  it('tells the owner how to give an Ollama model a bigger window (step 8)', async () => {
    const ollama = await fakeOllama({
      loaded: [{ name: 'llama3.2:3b', context_length: 4_096 }],
      maximum: {
        'llama3.2:3b': { key: 'llama.context_length', value: 131_072 },
      },
    });
    const registry = await registryFor(ollama.baseUrl);
    const reference = { providerId: 'ollama', modelId: 'llama3.2:3b' };
    await (registry as MaybeRefreshing).refreshServedContextSize?.(reference);

    const resolved = registry.resolveModel(reference) as {
      maxContextSize?: number;
      contextSizeRemediation?: string;
    };
    expect(resolved.maxContextSize).toBe(131_072);
    expect(resolved.contextSizeRemediation).toMatch(/OLLAMA_CONTEXT_LENGTH/);
    expect(resolved.contextSizeRemediation).toMatch(/num_ctx/);
    expect(resolved).toMatchObject({ silentlyTruncatesInput: true });
  });

  it('lets a served window cap a larger typed-in window, and keeps a smaller one', async () => {
    const ollama = await fakeOllama({
      loaded: [
        { name: 'big:latest', context_length: 4_096 },
        { name: 'small:latest', context_length: 8_192 },
      ],
    });
    const registry = await registryFor(ollama.baseUrl);
    await registry.addKnownModel('ollama', 'big', { contextSize: 200_000 });
    await registry.addKnownModel('ollama', 'small', { contextSize: 2_048 });

    expect(await windowOf(registry, 'big')).toEqual(served(4_096));
    expect(await windowOf(registry, 'small')).toEqual({
      contextSize: 2_048,
      contextSizeSource: 'user',
    });
  });
});

describe('review: only a check that read a window counts as a check', () => {
  type Refreshing = ProviderRegistry & {
    refreshServedContextSize(
      reference: { providerId: string; modelId: string },
      signal?: AbortSignal,
    ): Promise<void>;
  };
  const reference = { providerId: 'ollama', modelId: 'llama3.2:3b' };

  it('checks again at the next step after a check that read nothing', async () => {
    const ollama = await fakeOllama({
      psBody: '<html>busy</html>',
      loaded: [{ name: 'llama3.2:3b', context_length: 4_096 }],
    });
    const registry = await registryFor(ollama.baseUrl);
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      expect(await windowOf(registry, 'llama3.2:3b')).toEqual(guessed);
      ollama.state.psBody = undefined;
      now += 200;
      expect(await windowOf(registry, 'llama3.2:3b')).toEqual(served(4_096));
      expect(ollama.state.calls.ps).toBe(2);
    } finally {
      clock.mockRestore();
    }
  });

  it('checks again at the next step after a check the step cancelled', async () => {
    const ollama = await fakeOllama({
      loaded: [{ name: 'llama3.2:3b', context_length: 4_096 }],
    });
    const registry = (await registryFor(ollama.baseUrl)) as Refreshing;
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      await registry.refreshServedContextSize(reference, AbortSignal.abort());
      expect(registry.resolveModel(reference)).toMatchObject(guessed);
      now += 200;
      expect(await windowOf(registry, 'llama3.2:3b')).toEqual(served(4_096));
    } finally {
      clock.mockRestore();
    }
  });

  it('keeps the last window through failed checks and checks again each time (odd input)', async () => {
    const ollama = await fakeOllama({
      loaded: [{ name: 'llama3.2:3b', context_length: 4_096 }],
    });
    const registry = await registryFor(ollama.baseUrl);
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      expect(await windowOf(registry, 'llama3.2:3b')).toEqual(served(4_096));
      now += 15_000;
      ollama.state.psBody = 'not json';
      for (let index = 0; index < 3; index += 1) {
        expect(await windowOf(registry, 'llama3.2:3b')).toEqual(served(4_096));
        now += 200;
      }
      expect(ollama.state.calls.ps).toBe(4);
      ollama.state.psBody = undefined;
      ollama.state.loaded = [{ name: 'llama3.2:3b', context_length: 8_192 }];
      expect(await windowOf(registry, 'llama3.2:3b')).toEqual(served(8_192));
      expect(ollama.state.calls.ps).toBe(5);
    } finally {
      clock.mockRestore();
    }
  });
});
