import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { RootLogger } from '@stagewise/logger';

import { createLocalData } from '@/local-data';
import {
  migrateConfigV1ToV2,
  migrateConfigV3ToV4,
  migrateConfigV4ToV5,
} from '@/local-data-migrations';
import { KLEX_VERSION } from '@/release';

import {
  CONFIG_FILE_NAME,
  type ConfigValidationError,
  createConfig,
  geminiLiveApi,
  geminiLiveInteractionsWebSocketUrl,
  geminiLiveWebSocketUrl,
  interpolateEnvironment,
  openAILiveSessionsUrl,
  openAILiveWebSocketUrl,
  openAIRealtimeWebSocketUrl,
} from './config';
import {
  completeV2Config,
  completeV4StoredConfig,
  completeV5StoredConfig,
  completeV6StoredConfig,
  emptyModelSelection,
} from './config.test-fixtures';
import {
  getProviderSettingsJsonSchema,
  klexConfigSchema,
  parseKlexConfig,
  providerSettingKeysForAuthMode,
} from './schema';
import { CONFIG_STORE_DEFINITION } from './storage-definition';

const directories: string[] = [];
const logging = {
  child: () => ({
    error: () => undefined,
    info: () => undefined,
    warn: () => undefined,
  }),
} as unknown as RootLogger;

async function prepareConfigStore(dataDirectory: string): Promise<void> {
  await createLocalData({
    logging,
    dataDirectory,
    klexVersion: KLEX_VERSION,
    stores: [CONFIG_STORE_DEFINITION],
  }).start();
}

async function directory(withConfig = false): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'klex-config-v2-'));
  directories.push(path);
  if (withConfig) {
    await writeFile(
      join(path, CONFIG_FILE_NAME),
      JSON.stringify({
        configVersion: 2,
        officialName: 'Agent',
        providers: {},
        modelSelection: completeV4StoredConfig.modelSelection,
        mcpServers: {},
      }),
    );
    await prepareConfigStore(path);
  }
  return path;
}

afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true })),
  );
});

describe('config v2', () => {
  it('upgrades compatibility 6 metadata only and rejects older writers with a saved voice', async () => {
    const dataDirectory = await directory(true);
    const file = join(dataDirectory, CONFIG_FILE_NAME);
    const original = JSON.parse(await readFile(file, 'utf8'));
    original._klex.compatibilityVersion = 6;
    original._klex.minimumKlexVersion = '0.9.2';
    await writeFile(file, JSON.stringify(original));
    await prepareConfigStore(dataDirectory);
    const upgraded = JSON.parse(await readFile(file, 'utf8'));
    expect(upgraded._klex.compatibilityVersion).toBe(8);
    expect({ ...upgraded, _klex: undefined }).toEqual({
      ...original,
      _klex: undefined,
    });
    upgraded.modelSelection.voice.sts = [
      { providerId: 'saved', modelId: 'gpt-realtime', voiceId: 'cedar' },
    ];
    await writeFile(file, JSON.stringify(upgraded));
    const before = await readFile(file);
    await expect(
      createLocalData({
        logging,
        dataDirectory,
        klexVersion: '0.9.2',
        stores: [
          {
            ...CONFIG_STORE_DEFINITION,
            compatibilityVersion: 6,
            minimumKlexVersion: '0.9.2',
          },
        ],
      }).start(),
    ).rejects.toThrow(/compatibility/);
    expect(await readFile(file)).toEqual(before);
  });
  it('accepts a voice only for current STS entries and retains historical schemas', () => {
    const entry = {
      providerId: 'openai-primary',
      modelId: 'gpt-realtime',
      voiceId: 'cedar',
    };
    const value = {
      ...completeV2Config,
      modelSelection: {
        ...emptyModelSelection,
        voice: { sts: [entry] },
      },
    };
    expect(parseKlexConfig(value).modelSelection.voice.sts[0]?.voiceId).toBe(
      'cedar',
    );
    for (const voiceId of ['', ' cedar', 'cedar ', 12])
      expect(() =>
        parseKlexConfig({
          ...value,
          modelSelection: {
            ...emptyModelSelection,
            voice: { sts: [{ ...entry, voiceId }] },
          },
        }),
      ).toThrow();
    for (const purpose of ['chat', 'consult'])
      expect(() =>
        parseKlexConfig({
          ...completeV2Config,
          modelSelection: { ...emptyModelSelection, [purpose]: [entry] },
        }),
      ).toThrow();
    for (const purpose of ['tts', 'stt'])
      expect(() =>
        parseKlexConfig({
          ...completeV2Config,
          modelSelection: {
            ...emptyModelSelection,
            voice: { ...emptyModelSelection.voice, [purpose]: [entry] },
          },
        }),
      ).toThrow();
    for (const version of CONFIG_STORE_DEFINITION.versions.filter(
      (item) => item.version >= 2 && item.version <= 4,
    ))
      expect(() =>
        version.schema.parse({
          ...completeV4StoredConfig,
          modelSelection: value.modelSelection,
        }),
      ).toThrow();
  });

  it('round-trips and resets STS voices without discovery for all realtime configs', async () => {
    const dataDirectory = await directory(true);
    const config = createConfig({ logging, dataDirectory });
    await config.start();
    for (const [type, modelId, voiceId, kind] of [
      ['openai', 'gpt-realtime', 'cedar', 'openai-realtime'],
      ['openai', 'gpt-live-1', 'quartz', 'openai-live'],
      ['google-gemini', 'gemini-3.1-flash-live-preview', 'Puck', 'gemini-live'],
    ] as const) {
      await config.writeProviderInstance('voice', {
        type,
        settings: { apiKey: 'key' },
      });
      await config.writeModelSelection({
        ...emptyModelSelection,
        voice: {
          sts: [{ providerId: 'voice', modelId, voiceId }],
        },
      });
      expect(config.resolveRealtimeProvider()).toMatchObject({
        kind,
        config: { voiceId },
      });
      const persisted = JSON.parse(
        await readFile(join(dataDirectory, CONFIG_FILE_NAME), 'utf8'),
      );
      expect(persisted.modelSelection.voice.sts[0].voiceId).toBe(voiceId);
      await config.close();
      await config.start();
      expect(config.get().modelSelection.voice.sts[0]?.voiceId).toBe(voiceId);
      await config.writeModelSelection({
        ...emptyModelSelection,
        voice: { sts: [{ providerId: 'voice', modelId }] },
      });
      expect(config.resolveRealtimeProvider()?.config).not.toHaveProperty(
        'voiceId',
      );
    }
    await config.close();
  });

  it('advances compatibility metadata for consult model selection', async () => {
    expect(CONFIG_STORE_DEFINITION.compatibilityVersion).toBe(8);
    expect(CONFIG_STORE_DEFINITION.minimumKlexVersion).toBe('0.51.0');

    const dataDirectory = await directory();
    await writeFile(
      join(dataDirectory, CONFIG_FILE_NAME),
      JSON.stringify({
        configVersion: 2,
        officialName: 'Agent',
        providers: {},
        modelSelection: {
          ...completeV4StoredConfig.modelSelection,
          consult: [{ providerId: 'remote', modelId: 'reasoner' }],
        },
        mcpServers: {},
      }),
    );
    await prepareConfigStore(dataDirectory);

    const persisted = JSON.parse(
      await readFile(join(dataDirectory, CONFIG_FILE_NAME), 'utf8'),
    ) as {
      _klex: { compatibilityVersion: number; minimumKlexVersion: string };
    };
    expect(persisted._klex).toMatchObject({
      compatibilityVersion: 8,
      minimumKlexVersion: CONFIG_STORE_DEFINITION.minimumKlexVersion,
    });
  });

  it('rejects a consult config for an older reader before mutation', async () => {
    const dataDirectory = await directory();
    await writeFile(
      join(dataDirectory, CONFIG_FILE_NAME),
      JSON.stringify({
        configVersion: 2,
        officialName: 'Agent',
        providers: {},
        modelSelection: {
          ...completeV4StoredConfig.modelSelection,
          consult: [{ providerId: 'remote', modelId: 'reasoner' }],
        },
        mcpServers: {},
      }),
    );
    await prepareConfigStore(dataDirectory);
    const configPath = join(dataDirectory, CONFIG_FILE_NAME);
    const beforeDowngrade = await readFile(configPath);

    const olderDefinition = {
      ...CONFIG_STORE_DEFINITION,
      compatibilityVersion: 5,
      minimumKlexVersion: '0.7.0',
    };
    await expect(
      createLocalData({
        logging,
        dataDirectory,
        klexVersion: '0.7.0',
        stores: [olderDefinition],
      }).start(),
    ).rejects.toThrow(/compatibility/);

    expect(await readFile(configPath)).toEqual(beforeDowngrade);
  });
  it('migrates schema 5 and round-trips Gateway Jev with downgrade protection', async () => {
    const dataDirectory = await directory();
    const configPath = join(dataDirectory, CONFIG_FILE_NAME);
    await writeFile(
      configPath,
      JSON.stringify({
        ...completeV5StoredConfig,
        _klex: {
          store: 'config',
          schemaVersion: 5,
          compatibilityVersion: 7,
          minimumKlexVersion: '0.13.0',
          writtenByKlexVersion: '0.13.0',
        },
      }),
    );
    await prepareConfigStore(dataDirectory);
    const migrated = JSON.parse(await readFile(configPath, 'utf8'));
    expect(migrated._klex).toMatchObject({
      schemaVersion: CONFIG_STORE_DEFINITION.schemaVersion,
      compatibilityVersion: 8,
    });
    expect(migrated.modelSelection).toEqual(completeV2Config.modelSelection);
    const config = createConfig({
      logging,
      dataDirectory,
      env: {
        OPENAI_PRIMARY_KEY: 'synthetic',
        OPENAI_SECONDARY_KEY: 'synthetic',
        INTERNAL_OPENAI_KEY: 'synthetic',
        CUSTOM_API_KEY: 'synthetic',
        AI_GATEWAY_API_KEY: 'synthetic',
      },
    });
    await config.start();
    try {
      await config.replace({
        ...config.get(),
        providers: {
          ...config.get().providers,
          gateway: {
            type: 'vercel-ai-gateway',
            settings: {
              apiKey: '${env:AI_GATEWAY_API_KEY}',
              teamIdOrSlug: 'team_test',
            },
          },
        },
        modelSelection: {
          ...config.get().modelSelection,
          instincts: [
            {
              providerId: 'gateway',
              modelId: 'typesafe-ai/jev',
              api: 'evaluation',
            },
          ],
        },
      });
      const persisted = JSON.parse(await readFile(configPath, 'utf8'));
      expect(
        parseKlexConfig(persisted).modelSelection.instincts[0],
      ).toMatchObject({
        modelId: 'typesafe-ai/jev',
        api: 'evaluation',
      });
      expect(
        CONFIG_STORE_DEFINITION.versions
          .find(({ version }) => version === 5)!
          .schema.safeParse(config.get()).success,
      ).toBe(false);
      const older = {
        ...CONFIG_STORE_DEFINITION,
        schemaVersion: 5,
        compatibilityVersion: 7,
        versions: CONFIG_STORE_DEFINITION.versions.filter(
          ({ version }) => version <= 5,
        ),
        migrations: CONFIG_STORE_DEFINITION.migrations.filter(
          ({ to }) => to <= 5,
        ),
      };
      const before = await readFile(configPath, 'utf8');
      await expect(
        createLocalData({
          logging,
          dataDirectory,
          klexVersion: '0.13.0',
          stores: [older],
        }).start(),
      ).rejects.toThrow();
      expect(await readFile(configPath, 'utf8')).toBe(before);
    } finally {
      await config.close();
    }
  });

  it('freezes historical API/kind/provider shapes and round-trips evaluation selections', () => {
    const entry = {
      providerId: 'openai-primary',
      modelId: 'gpt-4.1',
      api: 'evaluation',
      attemptTimeoutMs: 1500,
    };
    const input = {
      ...completeV2Config,
      modelSelection: { ...emptyModelSelection, instincts: [entry] },
    };
    expect(parseKlexConfig(input).modelSelection.instincts).toEqual([entry]);
    const historical = CONFIG_STORE_DEFINITION.versions.find(
      ({ version }) => version === 5,
    )!.schema;
    expect(historical.safeParse(input).success).toBe(false);
    expect(
      historical.safeParse({
        ...completeV2Config,
        providers: {
          native: { type: 'typesafe-ai', settings: { apiKey: 'test' } },
        },
      }).success,
    ).toBe(false);
    expect(
      historical.safeParse({
        ...completeV2Config,
        providers: {
          ...completeV2Config.providers,
          'openai-primary': {
            ...completeV2Config.providers['openai-primary'],
            knownModels: { 'gpt-4.1': { kind: 'evaluation' } },
          },
        },
      }).success,
    ).toBe(false);
    expect(() =>
      parseKlexConfig({
        ...input,
        modelSelection: { ...input.modelSelection, chat: [entry] },
      }),
    ).toThrow();
  });
  it('accepts legacy telemetry settings only in stored schemas before 4', () => {
    for (const telemetry of [
      { level: 'off' },
      { level: 'minimum' },
      { level: 'advanced', instanceId: randomUUID() },
      { level: 'debug', debugUntil: '2099-01-01T00:00:00.000Z' },
    ]) {
      const input: Record<string, unknown> = {
        ...completeV4StoredConfig,
        telemetry,
      };
      for (const { version, schema } of CONFIG_STORE_DEFINITION.versions) {
        if (version === 1) continue;
        if (version >= 4) {
          expect(() => schema.parse(input)).toThrow();
        } else {
          expect(() => schema.parse(input)).not.toThrow();
        }
      }
      expect(migrateConfigV3ToV4(input)).not.toHaveProperty('telemetry');
    }
  });

  it('removes telemetry from a schema 3 config file during migration', async () => {
    const dataDirectory = await directory();
    const configPath = join(dataDirectory, CONFIG_FILE_NAME);
    await writeFile(
      configPath,
      JSON.stringify({
        _klex: {
          store: 'config',
          schemaVersion: 3,
          compatibilityVersion: 6,
          minimumKlexVersion: '0.8.0',
          writtenByKlexVersion: '0.9.1',
        },
        ...completeV4StoredConfig,
        telemetry: { level: 'advanced', instanceId: randomUUID() },
      }),
    );

    await prepareConfigStore(dataDirectory);

    const persisted = JSON.parse(await readFile(configPath, 'utf8')) as Record<
      string,
      unknown
    >;
    expect(persisted).not.toHaveProperty('telemetry');
    expect(persisted._klex).toMatchObject({
      store: 'config',
      schemaVersion: CONFIG_STORE_DEFINITION.schemaVersion,
    });
    expect(persisted.extensions).toEqual({
      memory: {
        episodes: {
          maxCharacters: 50_000,
          maxDurationMs: 3_600_000,
          idleTimeoutMs: 450_000,
        },
      },
    });
  });

  it('nests the memory settings of a schema 4 config file during migration', async () => {
    const dataDirectory = await directory();
    const configPath = join(dataDirectory, CONFIG_FILE_NAME);
    await writeFile(
      configPath,
      JSON.stringify({
        _klex: {
          store: 'config',
          schemaVersion: 4,
          compatibilityVersion: 6,
          minimumKlexVersion: '0.9.2',
          writtenByKlexVersion: '0.9.2',
        },
        ...completeV4StoredConfig,
        episodeFinishIdleTriggerTimeMs: 300_000,
        memoryWriteIntervalMs: 12_000,
        memoryWriteStepInterval: 7,
      }),
    );

    await prepareConfigStore(dataDirectory);

    const persisted = JSON.parse(await readFile(configPath, 'utf8')) as Record<
      string,
      unknown
    >;
    expect(persisted._klex).toMatchObject({
      schemaVersion: CONFIG_STORE_DEFINITION.schemaVersion,
    });
    expect(persisted).not.toHaveProperty('episodeFinishIdleTriggerTimeMs');
    expect(persisted).not.toHaveProperty('memoryWriteIntervalMs');
    expect(persisted).not.toHaveProperty('memoryWriteStepInterval');
    expect(persisted.extensions).toEqual({
      memory: {
        episodes: {
          maxCharacters: 50_000,
          maxDurationMs: 3_600_000,
          idleTimeoutMs: 300_000,
        },
      },
    });
    expect(persisted.officialName).toBe(completeV2Config.officialName);
  });

  it('fills the historical memory defaults for a schema 4 config without them', () => {
    const {
      episodeFinishIdleTriggerTimeMs: _idle,
      memoryWriteIntervalMs: _interval,
      memoryWriteStepInterval: _steps,
      ...withoutMemoryKeys
    } = completeV4StoredConfig;
    expect(
      migrateConfigV4ToV5(withoutMemoryKeys).extensions.memory.episodes,
    ).toEqual({
      maxCharacters: 50_000,
      maxDurationMs: 3_600_000,
      idleTimeoutMs: 300_000,
    });
  });

  it('rejects the old root memory keys in schema 5 and `extensions` before schema 5', () => {
    const current = CONFIG_STORE_DEFINITION.versions.find(
      ({ version }) => version === 5,
    );
    const v4 = CONFIG_STORE_DEFINITION.versions.find(
      ({ version }) => version === 4,
    );
    expect(() => current?.schema.parse(completeV4StoredConfig)).toThrow();
    expect(() => v4?.schema.parse(completeV2Config)).toThrow();
    expect(() => current?.schema.parse(completeV5StoredConfig)).not.toThrow();
    expect(() => v4?.schema.parse(completeV4StoredConfig)).not.toThrow();
  });

  it('migrates released schema 5 to instinct defaults and STS-only voice selection', async () => {
    const dataDirectory = await directory();
    const configPath = join(dataDirectory, CONFIG_FILE_NAME);
    const sts = [
      {
        providerId: 'openai-primary',
        modelId: 'gpt-realtime',
        voiceId: 'cedar',
        providerOptions: { openai: { speed: 1.1 } },
      },
    ];
    const audioListening = [
      { providerId: 'openai-primary', modelId: 'gpt-audio-1.5' },
    ];
    const oldSelection = {
      ...completeV5StoredConfig.modelSelection,
      audioListening,
      voice: {
        sts,
        tts: [{ providerId: 'openai-primary', modelId: 'tts-1' }],
        stt: [{ providerId: 'openai-primary', modelId: 'whisper-1' }],
      },
    };
    await writeFile(
      configPath,
      JSON.stringify({
        ...completeV5StoredConfig,
        modelSelection: oldSelection,
        _klex: {
          store: 'config',
          schemaVersion: 5,
          compatibilityVersion: 7,
          minimumKlexVersion: '0.16.0',
          writtenByKlexVersion: '0.17.0',
        },
      }),
    );
    await prepareConfigStore(dataDirectory);
    const bytes = await readFile(configPath, 'utf8');
    const migrated = JSON.parse(bytes);
    expect(migrated.instinct).toEqual(completeV2Config.instinct);
    expect(migrated.providers).toEqual(completeV5StoredConfig.providers);
    expect(migrated.modelSelection).toEqual({
      ...oldSelection,
      instincts: [],
      voice: { sts },
    });
    expect(migrated.extensions).toEqual(completeV5StoredConfig.extensions);
    expect(migrated._klex).toMatchObject({
      schemaVersion: CONFIG_STORE_DEFINITION.schemaVersion,
      compatibilityVersion: 8,
    });
    await prepareConfigStore(dataDirectory);
    expect(await readFile(configPath, 'utf8')).toBe(bytes);
  });

  it.each(['populated', 'empty', 'absent'] as const)(
    'migrates schema 6 with %s legacy voice lists and protects against downgrade',
    async (shape) => {
      const dataDirectory = await directory();
      const configPath = join(dataDirectory, CONFIG_FILE_NAME);
      const sts = [
        {
          providerId: 'openai-primary',
          modelId: 'gpt-realtime',
          voiceId: 'cedar',
          providerOptions: { openai: { speed: 1.1 } },
        },
      ];
      const audioListening = [
        { providerId: 'openai-primary', modelId: 'gpt-audio-1.5' },
      ];
      const voice =
        shape === 'absent'
          ? { sts }
          : {
              sts,
              tts:
                shape === 'empty'
                  ? []
                  : [{ providerId: 'openai-primary', modelId: 'tts-1' }],
              stt:
                shape === 'empty'
                  ? []
                  : [{ providerId: 'openai-primary', modelId: 'whisper-1' }],
            };
      const original = {
        ...completeV6StoredConfig,
        modelSelection: {
          ...completeV6StoredConfig.modelSelection,
          audioListening,
          voice,
        },
        _klex: {
          store: 'config',
          schemaVersion: 6,
          compatibilityVersion: 8,
          minimumKlexVersion: '0.18.0',
          writtenByKlexVersion: shape === 'absent' ? '0.27.0' : '0.26.0',
        },
      };
      await writeFile(configPath, JSON.stringify(original));
      await prepareConfigStore(dataDirectory);
      const bytes = await readFile(configPath, 'utf8');
      expect(JSON.parse(bytes)).toEqual({
        ...original,
        aiDisclosure: false,
        modelSelection: { ...original.modelSelection, voice: { sts } },
        // Custom timers stay; schema 12 only adds the new fields.
        instinct: {
          ...original.instinct,
          attemptTimeoutMs: 5_000,
          fallbackResetIdleMs: 600_000,
        },
        _klex: {
          ...original._klex,
          schemaVersion: CONFIG_STORE_DEFINITION.schemaVersion,
          minimumKlexVersion: CONFIG_STORE_DEFINITION.minimumKlexVersion,
          writtenByKlexVersion: KLEX_VERSION,
        },
      });
      await prepareConfigStore(dataDirectory);
      expect(await readFile(configPath, 'utf8')).toBe(bytes);
      const config = createConfig({
        logging,
        dataDirectory,
        env: {
          OPENAI_PRIMARY_KEY: 'test',
          OPENAI_SECONDARY_KEY: 'test',
          INTERNAL_OPENAI_KEY: 'test',
          CUSTOM_API_KEY: 'test',
        },
      });
      await config.start();
      expect(config.get().modelSelection.voice).toEqual({ sts });
      await config.close();
      const before = await readFile(configPath, 'utf8');
      await expect(
        createLocalData({
          logging,
          dataDirectory,
          klexVersion: '0.26.0',
          stores: [
            {
              ...CONFIG_STORE_DEFINITION,
              schemaVersion: 6,
              minimumKlexVersion: '0.18.0',
              versions: CONFIG_STORE_DEFINITION.versions.filter(
                ({ version }) => version <= 6,
              ),
              migrations: CONFIG_STORE_DEFINITION.migrations.filter(
                ({ to }) => to <= 6,
              ),
            },
          ],
        }).start(),
      ).rejects.toThrow(/schema/i);
      expect(await readFile(configPath, 'utf8')).toBe(before);
    },
  );

  it('keeps the released 5→6 migration and schema-6 voice selections intact', () => {
    const step = CONFIG_STORE_DEFINITION.migrations.find(
      ({ from }) => from === 5,
    )!;
    const input = {
      ...completeV5StoredConfig,
      modelSelection: {
        ...completeV5StoredConfig.modelSelection,
        voice: {
          sts: [],
          tts: [{ providerId: 'openai-primary', modelId: 'tts-1' }],
          stt: [{ providerId: 'openai-primary', modelId: 'whisper-1' }],
        },
      },
    };
    const migrated = step.up(input);
    expect(migrated).toEqual({
      ...input,
      // Released 5→6 output keeps the schema-6 instinct defaults.
      instinct: {
        enabled: true,
        timeoutMs: 8_000,
        classifierTimeoutMs: 4_000,
        historyCharacterCap: 16_000,
        messageCharacterCap: 2_000,
        contextCharacterCap: 2_000,
      },
      modelSelection: { ...input.modelSelection, instincts: [] },
    });
    const schema = CONFIG_STORE_DEFINITION.versions.find(
      ({ version }) => version === 6,
    )!.schema;
    expect(schema.parse(migrated)).toEqual(migrated);
  });

  it.each([6, 8])(
    'leaves invalid or newer schema %s configs untouched',
    async (schemaVersion) => {
      const dataDirectory = await directory();
      const configPath = join(dataDirectory, CONFIG_FILE_NAME);
      const original = JSON.stringify({
        ...completeV6StoredConfig,
        modelSelection: {
          ...completeV6StoredConfig.modelSelection,
          voice: {
            sts: [],
            tts: schemaVersion === 6 ? 'invalid' : [],
            stt: [],
          },
        },
        _klex: {
          store: 'config',
          schemaVersion,
          compatibilityVersion: 8,
          minimumKlexVersion: '0.18.0',
          writtenByKlexVersion: '0.26.0',
        },
      });
      await writeFile(configPath, original);
      await expect(prepareConfigStore(dataDirectory)).rejects.toThrow();
      expect(await readFile(configPath, 'utf8')).toBe(original);
    },
  );

  it('restores the schema-6 config after migration failure and retries successfully', async () => {
    const dataDirectory = await directory();
    const configPath = join(dataDirectory, CONFIG_FILE_NAME);
    const original = JSON.stringify({
      ...completeV6StoredConfig,
      _klex: {
        store: 'config',
        schemaVersion: 6,
        compatibilityVersion: 8,
        minimumKlexVersion: '0.18.0',
        writtenByKlexVersion: '0.26.0',
      },
    });
    await writeFile(configPath, original);
    await expect(
      createLocalData({
        logging,
        dataDirectory,
        klexVersion: KLEX_VERSION,
        stores: [
          {
            ...CONFIG_STORE_DEFINITION,
            migrations: CONFIG_STORE_DEFINITION.migrations.map((step) =>
              step.from === 6
                ? {
                    ...step,
                    up: () => {
                      throw new Error('injected voice migration failure');
                    },
                  }
                : step,
            ),
          },
        ],
      }).start(),
    ).rejects.toThrow(/original data was restored/);
    expect(await readFile(configPath, 'utf8')).toBe(original);
    await prepareConfigStore(dataDirectory);
    expect(
      JSON.parse(await readFile(configPath, 'utf8'))._klex.schemaVersion,
    ).toBe(CONFIG_STORE_DEFINITION.schemaVersion);
  });

  it.each(['tts', 'stt'])(
    'rejects the removed %s selection in schema 7, including empty lists',
    (purpose) => {
      expect(parseKlexConfig({}).modelSelection.voice).toEqual({ sts: [] });
      for (const entries of [[], [{ providerId: 'voice', modelId: 'model' }]]) {
        expect(() =>
          parseKlexConfig({
            ...completeV2Config,
            modelSelection: {
              ...emptyModelSelection,
              voice: { sts: [], [purpose]: entries },
            },
          }),
        ).toThrow();
      }
    },
  );

  it('keeps model selection in stored schemas 1–4 frozen', () => {
    for (const version of [1, 2, 3, 4]) {
      const schema = CONFIG_STORE_DEFINITION.versions.find(
        (entry) => entry.version === version,
      )!.schema;
      expect(schema.safeParse(completeV4StoredConfig).success).toBe(true);
      expect(
        schema.parse({
          ...completeV4StoredConfig,
          modelSelection: {
            ...completeV4StoredConfig.modelSelection,
            voice: {
              sts: [],
              tts: [{ providerId: 'openai-primary', modelId: 'tts-1' }],
              stt: [{ providerId: 'openai-primary', modelId: 'whisper-1' }],
            },
          },
        }),
      ).toMatchObject({
        modelSelection: {
          voice: {
            tts: [{ providerId: 'openai-primary', modelId: 'tts-1' }],
            stt: [{ providerId: 'openai-primary', modelId: 'whisper-1' }],
          },
        },
      });
      for (const purpose of ['classifier', 'instincts']) {
        expect(
          schema.safeParse({
            ...completeV4StoredConfig,
            modelSelection: {
              ...(completeV4StoredConfig.modelSelection as object),
              [purpose]: [],
            },
          }).success,
        ).toBe(false);
      }
    }
    expect(
      migrateConfigV3ToV4(completeV4StoredConfig).modelSelection,
    ).not.toHaveProperty('classifier');
    expect(
      migrateConfigV3ToV4(completeV4StoredConfig).modelSelection,
    ).not.toHaveProperty('instincts');
  });

  it('keeps schema 5 frozen and rejects unreleased history controls in current config', () => {
    const oldSchema = CONFIG_STORE_DEFINITION.versions.find(
      ({ version }) => version === 5,
    )!.schema;
    expect(oldSchema.safeParse(completeV5StoredConfig).success).toBe(true);
    expect(oldSchema.safeParse(completeV2Config).success).toBe(false);
    expect(completeV5StoredConfig).not.toHaveProperty('preflight');
    expect(completeV5StoredConfig.modelSelection).not.toHaveProperty(
      'classifier',
    );
    for (const key of ['recentMessageCount', 'deltaMessageCap']) {
      expect(() =>
        parseKlexConfig({
          ...completeV2Config,
          instinct: { ...completeV2Config.instinct, [key]: 5 },
        }),
      ).toThrow();
    }
  });

  it('rejects instinct config for the previous schema 5 reader without mutation', async () => {
    const dataDirectory = await directory(true);
    const configPath = join(dataDirectory, CONFIG_FILE_NAME);
    const before = await readFile(configPath);
    const olderDefinition = {
      ...CONFIG_STORE_DEFINITION,
      schemaVersion: 5,
      compatibilityVersion: 7,
      versions: CONFIG_STORE_DEFINITION.versions.slice(0, 5),
      migrations: CONFIG_STORE_DEFINITION.migrations.slice(0, 4),
    };
    await expect(
      createLocalData({
        logging,
        dataDirectory,
        klexVersion: '0.11.0',
        stores: [olderDefinition],
      }).start(),
    ).rejects.toThrow(/newer Klex version/);
    expect(await readFile(configPath)).toEqual(before);
  });

  it.each([5])(
    'restores config after a failed migration from schema %s and succeeds on retry',
    async (from) => {
      const dataDirectory = await directory();
      const configPath = join(dataDirectory, CONFIG_FILE_NAME);
      await writeFile(
        configPath,
        JSON.stringify({
          ...completeV5StoredConfig,
          _klex: {
            store: 'config',
            schemaVersion: 5,
            compatibilityVersion: 7,
            minimumKlexVersion: '0.9.2',
            writtenByKlexVersion: '0.11.0',
          },
        }),
      );
      const before = await readFile(configPath);
      const failingDefinition = {
        ...CONFIG_STORE_DEFINITION,
        migrations: CONFIG_STORE_DEFINITION.migrations.map((migration) =>
          migration.from === from
            ? {
                ...migration,
                up: () => {
                  throw new Error('instinct migration failed');
                },
              }
            : migration,
        ),
      };
      await expect(
        createLocalData({
          logging,
          dataDirectory,
          klexVersion: KLEX_VERSION,
          stores: [failingDefinition],
        }).start(),
      ).rejects.toThrow(/original data was restored/);
      expect(await readFile(configPath)).toEqual(before);
      await prepareConfigStore(dataDirectory);
      expect(JSON.parse(await readFile(configPath, 'utf8')).instinct).toEqual(
        completeV2Config.instinct,
      );
    },
  );

  it('leaves invalid released schema 5 settings untouched', async () => {
    const dataDirectory = await directory();
    const configPath = join(dataDirectory, CONFIG_FILE_NAME);
    await writeFile(
      configPath,
      JSON.stringify({
        ...completeV5StoredConfig,
        extensions: { memory: { episodes: { idleTimeoutMs: -1 } } },
        _klex: {
          store: 'config',
          schemaVersion: 5,
          compatibilityVersion: 7,
          minimumKlexVersion: '0.9.2',
          writtenByKlexVersion: '0.11.0',
        },
      }),
    );
    const before = await readFile(configPath);
    await expect(prepareConfigStore(dataDirectory)).rejects.toThrow();
    expect(await readFile(configPath)).toEqual(before);
  });

  it('leaves an invalid schema 4 config file untouched', async () => {
    const dataDirectory = await directory();
    const configPath = join(dataDirectory, CONFIG_FILE_NAME);
    await writeFile(
      configPath,
      JSON.stringify({
        _klex: {
          store: 'config',
          schemaVersion: 4,
          compatibilityVersion: 6,
          minimumKlexVersion: '0.9.2',
          writtenByKlexVersion: '0.9.2',
        },
        ...completeV4StoredConfig,
        episodeFinishIdleTriggerTimeMs: 0,
      }),
    );
    const before = await readFile(configPath);

    await expect(prepareConfigStore(dataDirectory)).rejects.toThrow();

    expect(await readFile(configPath)).toEqual(before);
  });

  it('rejects a current config for a schema 4 reader before mutation', async () => {
    const dataDirectory = await directory(true);
    const configPath = join(dataDirectory, CONFIG_FILE_NAME);
    const beforeDowngrade = await readFile(configPath);

    const olderDefinition = {
      ...CONFIG_STORE_DEFINITION,
      schemaVersion: 4,
      versions: CONFIG_STORE_DEFINITION.versions.slice(0, 4),
      migrations: CONFIG_STORE_DEFINITION.migrations.slice(0, 3),
    };
    await expect(
      createLocalData({
        logging,
        dataDirectory,
        klexVersion: '0.9.2',
        stores: [olderDefinition],
      }).start(),
    ).rejects.toThrow(/newer Klex version/);

    expect(await readFile(configPath)).toEqual(beforeDowngrade);
  });

  it('rejects a current config for a schema 3 reader before mutation', async () => {
    const dataDirectory = await directory(true);
    const configPath = join(dataDirectory, CONFIG_FILE_NAME);
    const beforeDowngrade = await readFile(configPath);

    const olderDefinition = {
      ...CONFIG_STORE_DEFINITION,
      schemaVersion: 3,
      versions: CONFIG_STORE_DEFINITION.versions.slice(0, 3),
      migrations: CONFIG_STORE_DEFINITION.migrations.slice(0, 2),
    };
    await expect(
      createLocalData({
        logging,
        dataDirectory,
        klexVersion: '0.9.1',
        stores: [olderDefinition],
      }).start(),
    ).rejects.toThrow(/newer Klex version/);

    expect(await readFile(configPath)).toEqual(beforeDowngrade);
  });

  it('records the current config compatibility metadata', async () => {
    expect(CONFIG_STORE_DEFINITION.compatibilityVersion).toBe(8);
    expect(CONFIG_STORE_DEFINITION.minimumKlexVersion).toBe('0.51.0');

    const dataDirectory = await directory();
    await writeFile(
      join(dataDirectory, CONFIG_FILE_NAME),
      JSON.stringify({
        configVersion: 2,
        officialName: 'Agent',
        providers: {},
        modelSelection: {
          ...(completeV4StoredConfig.modelSelection as object),
          consult: [{ providerId: 'remote', modelId: 'reasoner' }],
        },
        mcpServers: {},
      }),
    );
    await prepareConfigStore(dataDirectory);

    const persisted = JSON.parse(
      await readFile(join(dataDirectory, CONFIG_FILE_NAME), 'utf8'),
    ) as {
      _klex: { compatibilityVersion: number; minimumKlexVersion: string };
    };
    expect(persisted._klex).toMatchObject({
      compatibilityVersion: 8,
      minimumKlexVersion: CONFIG_STORE_DEFINITION.minimumKlexVersion,
    });
  });

  it('rejects a consult config for an older reader before mutation', async () => {
    const dataDirectory = await directory();
    await writeFile(
      join(dataDirectory, CONFIG_FILE_NAME),
      JSON.stringify({
        configVersion: 2,
        officialName: 'Agent',
        providers: {},
        modelSelection: {
          ...(completeV4StoredConfig.modelSelection as object),
          consult: [{ providerId: 'remote', modelId: 'reasoner' }],
        },
        mcpServers: {},
      }),
    );
    await prepareConfigStore(dataDirectory);
    const configPath = join(dataDirectory, CONFIG_FILE_NAME);
    const beforeDowngrade = await readFile(configPath);

    const olderDefinition = {
      ...CONFIG_STORE_DEFINITION,
      compatibilityVersion: 5,
      minimumKlexVersion: '0.7.0',
    };
    await expect(
      createLocalData({
        logging,
        dataDirectory,
        klexVersion: '0.7.0',
        stores: [olderDefinition],
      }).start(),
    ).rejects.toThrow(/compatibility/);

    expect(await readFile(configPath)).toEqual(beforeDowngrade);
  });

  it('marks OpenRouter attribution settings as provider-managed', () => {
    expect(getProviderSettingsJsonSchema('openrouter')).toMatchObject({
      properties: {
        httpReferer: { readOnly: true },
        appName: { readOnly: true },
      },
    });
  });

  it('requires an explicitly provisioned config file', async () => {
    const dataDirectory = await directory();
    const config = createConfig({ logging, dataDirectory });
    await expect(config.start()).rejects.toThrow(
      'Required config file not found',
    );
  });

  it('accepts a complete v2 config with multiple same-type instances, custom routing, and manual model overrides', () => {
    const parsed = klexConfigSchema.parse(completeV2Config);

    expect(parsed.configVersion).toBe(2);
    expect(parsed.extensions.memory.episodes.idleTimeoutMs).toBe(600_000);
    expect(parsed.providers['openai-primary']?.type).toBe('openai');
    expect(parsed.providers['openai-secondary']?.type).toBe('openai');
    expect(parsed.providers['openai-internal']?.settings).toMatchObject({
      baseUrl: 'https://models.internal.example/v1',
    });
    expect(parsed.providers['custom-chat']).toMatchObject({
      type: 'chat-completions',
      settings: { baseUrl: 'https://inference.example/v1' },
      knownModels: {
        'org:model:v2': {
          displayName: 'Manually overridden name',
          contextSize: 65_536,
        },
      },
    });
    expect(parsed.modelSelection.chat[1]).toEqual({
      providerId: 'custom-chat',
      modelId: 'org:model:v2',
      providerOptions: { openai: { reasoningEffort: 'high' } },
    });
  });

  it('defaults and validates the timezone', () => {
    const base = {
      configVersion: 2,
      officialName: 'Agent',
      providers: {},
      modelSelection: emptyModelSelection,
      mcpServers: {},
    };

    expect(klexConfigSchema.parse(base).timezone).toBe('UTC');
    expect(
      klexConfigSchema.parse({ ...base, timezone: ' Europe/Berlin ' }).timezone,
    ).toBe('Europe/Berlin');
    expect(() =>
      klexConfigSchema.parse({ ...base, timezone: 'Fake/Zone' }),
    ).toThrow('Timezone must be a valid IANA identifier');
  });

  it('defaults and validates the episode rotation limits', () => {
    const base = {
      configVersion: 2,
      officialName: 'Agent',
      providers: {},
      modelSelection: emptyModelSelection,
      mcpServers: {},
    };
    const withEpisodes = (episodes: Record<string, unknown>) => ({
      ...base,
      extensions: { memory: { episodes } },
    });

    expect(klexConfigSchema.parse(base).extensions).toEqual({
      memory: {
        episodes: {
          maxCharacters: 50_000,
          maxDurationMs: 3_600_000,
          idleTimeoutMs: 600_000,
        },
      },
    });
    expect(
      klexConfigSchema.parse(withEpisodes({ maxCharacters: 10_000 })).extensions
        .memory.episodes,
    ).toEqual({
      maxCharacters: 10_000,
      maxDurationMs: 3_600_000,
      idleTimeoutMs: 600_000,
    });
    for (const invalid of [
      { maxCharacters: 0 },
      { maxCharacters: 1.5 },
      { maxDurationMs: -1 },
      { maxDurationMs: 2_147_483_648 },
      { idleTimeoutMs: 0 },
      { idleTimeoutMs: 1.5 },
      { unknown: 1 },
    ]) {
      expect(() => klexConfigSchema.parse(withEpisodes(invalid))).toThrow();
    }
    expect(() =>
      klexConfigSchema.parse({ ...base, extensions: { unknown: {} } }),
    ).toThrow();
    expect(() =>
      klexConfigSchema.parse({
        ...base,
        extensions: { memory: { unknown: 1 } },
      }),
    ).toThrow();
  });

  it('accepts an optional session-history size override without defaulting it', () => {
    const base = {
      configVersion: 2,
      officialName: 'Agent',
      providers: {},
      modelSelection: emptyModelSelection,
      mcpServers: {},
    };

    const parsed = klexConfigSchema.parse(base);
    expect(parsed.sessionHistory).toBeUndefined();
    expect('sessionHistory' in JSON.parse(JSON.stringify(parsed))).toBe(false);
    expect(
      klexConfigSchema.parse({ ...base, sessionHistory: {} }),
    ).toMatchObject({ sessionHistory: {} });
    expect(
      klexConfigSchema.parse({
        ...base,
        sessionHistory: { maxBytes: 64 * 1024 * 1024 },
      }).sessionHistory,
    ).toEqual({ maxBytes: 64 * 1024 * 1024 });
    for (const invalid of [
      { maxBytes: 1024 },
      { maxBytes: 64 * 1024 * 1024 + 0.5 },
      { maxBytes: '64MB' },
      { unknown: 1 },
    ]) {
      expect(() =>
        klexConfigSchema.parse({ ...base, sessionHistory: invalid }),
      ).toThrow();
    }
  });

  it('does not write a session-history key into a stored config', async () => {
    const dataDirectory = await directory(true);
    await prepareConfigStore(dataDirectory);
    const config = createConfig({ logging, dataDirectory, env: {} });
    await config.start();
    expect(config.get().sessionHistory).toBeUndefined();
    const persisted = JSON.parse(
      await readFile(join(dataDirectory, CONFIG_FILE_NAME), 'utf8'),
    ) as Record<string, unknown>;
    expect('sessionHistory' in persisted).toBe(false);
    await config.close();
  });

  it('migrates preset and single-endpoint v1 providers once and preserves native model colons', async () => {
    const dataDirectory = await directory();
    await writeFile(
      join(dataDirectory, CONFIG_FILE_NAME),
      JSON.stringify({
        officialName: 'Migration',
        providers: {
          remote: {
            preset: 'openai',
            auth: { apiKey: '${env:OPENAI_API_KEY}' },
            knownModels: { 'org:model:v2': { displayName: 'Model' } },
          },
          local: {
            endpoints: {
              ollama: {
                url: 'http://localhost:11434/v1',
                format: 'chat-completions',
                auth: {},
                knownModels: { 'model:8b': {} },
              },
            },
          },
        },
        modelSelection: {
          chat: ['remote:org:model:v2', 'local:ollama:model:8b'],
          compaction: [],
          memory: [],
          imageVision: [],
          audioListening: [],
          voice: {
            sts: ['remote:gpt-realtime'],
            tts: ['remote:tts-1'],
            stt: ['remote:whisper-1'],
          },
        },
        mcpServers: {},
      }),
    );
    await prepareConfigStore(dataDirectory);
    const config = createConfig({
      logging,
      dataDirectory,
      env: { OPENAI_API_KEY: 'secret' },
    });
    await config.start();

    expect(config.get().extensions.memory.episodes).toEqual({
      maxCharacters: 50_000,
      maxDurationMs: 3_600_000,
      idleTimeoutMs: 300_000,
    });
    expect(config.get().providers.remote).toMatchObject({
      type: 'openai',
      settings: { apiKey: '${env:OPENAI_API_KEY}' },
    });
    expect(config.get().modelSelection.voice).toEqual({
      sts: [{ providerId: 'remote', modelId: 'gpt-realtime' }],
    });
    expect(config.get().providers.local).toMatchObject({
      type: 'chat-completions',
      settings: { baseUrl: 'http://localhost:11434/v1' },
    });
    expect(config.get().modelSelection.chat).toEqual([
      { providerId: 'remote', modelId: 'org:model:v2' },
      { providerId: 'local', modelId: 'model:8b' },
    ]);
    expect(
      config.resolveModel({ providerId: 'remote', modelId: 'org:model:v2' })
        .settings,
    ).toMatchObject({ apiKey: 'secret' });
    const persisted = JSON.parse(
      await readFile(join(dataDirectory, CONFIG_FILE_NAME), 'utf8'),
    );
    expect(persisted).toMatchObject(
      JSON.parse(JSON.stringify(config.get())) as Record<string, unknown>,
    );
    expect(persisted._klex).toMatchObject({
      store: 'config',
      schemaVersion: CONFIG_STORE_DEFINITION.schemaVersion,
    });
    expect(parseKlexConfig(persisted).configVersion).toBe(2);
    await config.close();
  });

  it('assigns deterministic instance IDs when migrating a multi-endpoint provider', () => {
    const parsed = migrateConfigV1ToV2({
      officialName: 'Migration',
      providers: {
        remote: {
          endpoints: {
            primary: {
              url: 'https://primary.example/v1',
              format: 'chat-completions',
              auth: {},
            },
            fallback: {
              url: 'https://fallback.example/v1',
              format: 'open-responses',
              auth: {},
            },
          },
        },
      },
      modelSelection: {
        chat: [
          {
            model: 'remote:primary:org:model:v2',
            providerOptions: { openai: { reasoningEffort: 'medium' } },
          },
          'remote:fallback:org:model:v3',
        ],
      },
    });

    expect(Object.keys(parsed.providers).sort()).toEqual([
      'remote--fallback',
      'remote--primary',
    ]);
    expect(parsed.modelSelection.chat).toEqual([
      {
        providerId: 'remote--primary',
        modelId: 'org:model:v2',
        providerOptions: { openai: { reasoningEffort: 'medium' } },
      },
      { providerId: 'remote--fallback', modelId: 'org:model:v3' },
    ]);
  });

  it('preserves complete legacy provider, model, selection, and environment semantics', () => {
    const parsed = migrateConfigV1ToV2({
      officialName: 'Complete migration',
      providers: {
        cloud: {
          preset: 'anthropic',
          auth: { apiKey: '{env:ANTHROPIC_KEY}' },
          knownModels: {
            'claude:model:v1': {
              displayName: 'Claude override',
              contextSize: 100_000,
              capabilities: { voice: { tts: true } },
            },
          },
        },
        gateways: {
          endpoints: {
            primary: {
              url: 'https://primary.example/v1',
              format: 'chat-completions',
              auth: {
                headers: {
                  Authorization: 'Bearer {env:GATEWAY_TOKEN}',
                  'X-Literal': '$${env:DO_NOT_RESOLVE}',
                },
              },
              knownModels: {
                'org:model:v2': {
                  capabilities: {
                    input: {
                      image: {
                        mediaTypes: ['image/png'],
                        maxBytes: 1024,
                      },
                    },
                  },
                },
              },
            },
            fallback: {
              url: 'https://fallback.example/v1',
              format: 'messages',
              auth: {},
            },
          },
        },
      },
      modelSelection: {
        chat: [
          {
            model: 'gateways:primary:org:model:v2',
            providerOptions: { openai: { reasoningEffort: 'high' } },
          },
        ],
        compaction: ['cloud:claude:model:v1'],
        memory: [],
        imageVision: ['gateways:primary:org:model:v2'],
        audioListening: [],
        voice: {
          sts: [],
          tts: ['cloud:claude:model:v1'],
          stt: ['gateways:fallback:voice:model:v3'],
        },
      },
      mcpServers: {},
    });

    expect(parsed.providers.cloud).toMatchObject({
      type: 'anthropic',
      settings: { apiKey: '${env:ANTHROPIC_KEY}' },
      knownModels: {
        'claude:model:v1': {
          displayName: 'Claude override',
          contextSize: 100_000,
          capabilities: { voice: { tts: true } },
        },
      },
    });
    expect(parsed.providers['gateways--primary']).toMatchObject({
      type: 'chat-completions',
      settings: {
        headers: {
          Authorization: 'Bearer ${env:GATEWAY_TOKEN}',
          'X-Literal': '$${env:DO_NOT_RESOLVE}',
        },
      },
      knownModels: {
        'org:model:v2': {
          capabilities: { input: { image: { maxBytes: 1024 } } },
        },
      },
    });
    expect(parsed.providers['gateways--fallback']?.type).toBe(
      'anthropic-messages',
    );
    expect(parsed.modelSelection).toMatchObject({
      chat: [
        {
          providerId: 'gateways--primary',
          modelId: 'org:model:v2',
          providerOptions: { openai: { reasoningEffort: 'high' } },
        },
      ],
      compaction: [{ providerId: 'cloud', modelId: 'claude:model:v1' }],
      imageVision: [
        { providerId: 'gateways--primary', modelId: 'org:model:v2' },
      ],
      voice: {
        tts: [{ providerId: 'cloud', modelId: 'claude:model:v1' }],
        stt: [
          {
            providerId: 'gateways--fallback',
            modelId: 'voice:model:v3',
          },
        ],
      },
    });
  });

  it('migrates legacy OpenAI-compatible voice endpoints without blocking startup', () => {
    const parsed = migrateConfigV1ToV2({
      officialName: 'Voice migration',
      providers: {
        voice: {
          endpoints: {
            realtime: {
              url: 'https://voice.example/v1',
              format: 'realtime',
              auth: { apiKey: '{env:VOICE_KEY}' },
            },
          },
        },
      },
      modelSelection: {
        voice: { sts: ['voice:realtime:voice:model'] },
      },
      mcpServers: {},
    });
    expect(parsed.providers.voice).toMatchObject({
      type: 'openai',
      settings: {
        baseUrl: 'https://voice.example/v1',
        apiKey: '${env:VOICE_KEY}',
      },
    });
    expect(parsed.modelSelection.voice.sts).toEqual([
      { providerId: 'voice', modelId: 'voice:model' },
    ]);
  });

  it('commits structural migration before runtime environment validation', async () => {
    const dataDirectory = await directory();
    const input = {
      officialName: 'Atomic migration',
      providers: {
        remote: {
          preset: 'openai',
          auth: { apiKey: '{env:MISSING}' },
        },
      },
      modelSelection: { chat: ['remote:model'] },
      mcpServers: {},
    };
    const configPath = join(dataDirectory, CONFIG_FILE_NAME);
    await writeFile(configPath, JSON.stringify(input));
    await prepareConfigStore(dataDirectory);
    const config = createConfig({ logging, dataDirectory, env: {} });

    await expect(config.start()).rejects.toThrow(
      "Required environment variable 'MISSING' is not defined",
    );
    expect(JSON.parse(await readFile(configPath, 'utf8'))).toMatchObject({
      configVersion: 2,
      providers: {
        remote: {
          type: 'openai',
          settings: { apiKey: '${env:MISSING}' },
        },
      },
      modelSelection: {
        chat: [{ providerId: 'remote', modelId: 'model' }],
      },
    });
  });

  it('fails migration instead of overwriting colliding instance IDs', () => {
    expect(() =>
      migrateConfigV1ToV2({
        officialName: 'Migration',
        providers: {
          remote: {
            endpoints: {
              primary: {
                url: 'https://primary.example/v1',
                format: 'chat-completions',
                auth: {},
              },
              fallback: {
                url: 'https://fallback.example/v1',
                format: 'chat-completions',
                auth: {},
              },
            },
          },
          'remote--primary': {
            preset: 'openai',
            auth: {},
          },
        },
      }),
    ).toThrow("Provider migration ID collision at 'remote--primary'");
  });

  it('interpolates environment variables recursively without changing persisted placeholders', async () => {
    const dataDirectory = await directory(true);
    const config = createConfig({
      logging,
      dataDirectory,
      env: { HOST: 'example.test', TENANT: 'acme', TOKEN: 'resolved' },
    });
    await config.start();
    await config.writeProviderInstance('custom', {
      type: 'chat-completions',
      settings: {
        baseUrl: 'https://${env:HOST}/v1/${env:TENANT}',
        headers: {
          Authorization: 'Bearer ${env:TOKEN}',
          'X-Literal': '$${env:DO_NOT_RESOLVE}',
        },
      },
    });

    expect(
      config.resolveModel({ providerId: 'custom', modelId: 'model' }).settings,
    ).toMatchObject({
      baseUrl: 'https://example.test/v1/acme',
      headers: {
        Authorization: 'Bearer resolved',
        'X-Literal': '${env:DO_NOT_RESOLVE}',
      },
    });
    expect(config.get().providers.custom?.settings).toMatchObject({
      baseUrl: 'https://${env:HOST}/v1/${env:TENANT}',
      headers: {
        Authorization: 'Bearer ${env:TOKEN}',
        'X-Literal': '$${env:DO_NOT_RESOLVE}',
      },
    });
    await config.close();
  });

  it('interpolates nested arrays without interpolating object keys', () => {
    expect(
      interpolateEnvironment(
        {
          nested: [{ value: 'prefix-${env:TOKEN}-suffix' }],
          '${env:KEY_IS_NOT_INTERPOLATED}': 'value',
        },
        { TOKEN: 'resolved', KEY_IS_NOT_INTERPOLATED: 'changed' },
      ),
    ).toEqual({
      nested: [{ value: 'prefix-resolved-suffix' }],
      '${env:KEY_IS_NOT_INTERPOLATED}': 'value',
    });
  });

  it('rejects unresolved environment references', async () => {
    const dataDirectory = await directory(true);
    const config = createConfig({ logging, dataDirectory, env: {} });
    await config.start();
    const update = config.writeProviderInstance('custom', {
      type: 'openai',
      settings: { apiKey: '${env:MISSING}' },
    });
    await expect(update).rejects.toMatchObject({
      name: 'ConfigValidationError',
      code: 'environment_missing',
      message: "Required environment variable 'MISSING' is not defined",
    } satisfies Partial<ConfigValidationError>);
    expect(config.get().providers.custom).toBeUndefined();
    await config.close();
  });

  it('keeps replacement atomic and notifies subscribers after serialized mutations', async () => {
    const config = createConfig({
      logging,
      dataDirectory: await directory(true),
      env: { API_KEY: 'resolved' },
    });
    await config.start();
    const notifications: string[] = [];
    const unsubscribe = config.subscribe((value) => {
      notifications.push(value.officialName);
    });

    const original = config.get();
    await expect(
      config.replace({ configVersion: 2, officialName: '' }),
    ).rejects.toThrow();
    expect(config.get()).toEqual(original);

    await Promise.all([
      config.mutate((current) => ({ ...current, officialName: 'Updated' })),
      config.addMcpServer('local', { command: 'node', args: ['server.js'] }),
      config.writeProviderInstance('openai-main', {
        type: 'openai',
        settings: { apiKey: '${env:API_KEY}' },
      }),
    ]);
    expect(config.getMcpServers()).toEqual({
      local: { command: 'node', args: ['server.js'] },
    });
    expect(config.get().providers['openai-main']).toMatchObject({
      type: 'openai',
      settings: { apiKey: '${env:API_KEY}' },
    });
    expect(notifications).toHaveLength(3);

    await config.updateMcpServer('local', { command: 'bun' });
    await config.writeModelSelection({
      ...emptyModelSelection,
      chat: [{ providerId: 'openai-main', modelId: 'gpt-test' }],
    });
    expect(config.getModelSelection('chat')).toEqual([
      { providerId: 'openai-main', modelId: 'gpt-test' },
    ]);
    await config.removeMcpServer('local');
    await config.deleteProviderInstance('openai-main');
    expect(config.getMcpServers()).toEqual({});
    expect(config.get().providers).toEqual({});

    unsubscribe();
    await config.mutate((current) => ({ ...current, officialName: 'Ignored' }));
    expect(notifications).toHaveLength(7);
    await config.close();
  });

  it.each([undefined, 'http', 'streamable-http'] as const)(
    'evaluates autonomous MCP approval for %s against the serialized current config',
    async (type) => {
      const config = createConfig({
        logging,
        dataDirectory: await directory(true),
        env: {},
      });
      await config.start();
      const policyUpdate = config.mutate((current) => ({
        ...current,
        allowAutonomousMcpServers: false,
      }));

      const serverUpdate = config.addMcpServer(
        'pending',
        {
          ...(type === undefined ? {} : { type }),
          url: 'https://pending.example/mcp',
        },
        { requireApprovalForAutonomousHttp: true },
      );
      await policyUpdate;
      const updated = await serverUpdate;

      expect(updated.mcpServers.pending).toEqual({
        ...(type === undefined ? {} : { type }),
        url: 'https://pending.example/mcp',
        approvalRequired: true,
      });
      await config.close();
    },
  );

  it.each([undefined, 'stdio'] as const)(
    'does not require autonomous MCP approval for %s command servers',
    async (type) => {
      const config = createConfig({
        logging,
        dataDirectory: await directory(true),
        env: {},
      });
      await config.start();
      await config.mutate((current) => ({
        ...current,
        allowAutonomousMcpServers: false,
      }));
      const server = {
        ...(type === undefined ? {} : { type }),
        command: 'node',
        args: ['server.js'],
      };

      const updated = await config.addMcpServer('local', server, {
        requireApprovalForAutonomousHttp: true,
      });

      expect(updated.mcpServers.local).toEqual(server);
      await config.close();
    },
  );

  it.each([undefined, 'http', 'streamable-http'] as const)(
    'preserves autonomous MCP policy and explicit approval for %s servers',
    async (type) => {
      const config = createConfig({
        logging,
        dataDirectory: await directory(true),
        env: {},
      });
      await config.start();
      const server = {
        ...(type === undefined ? {} : { type }),
        url: 'https://example.com/mcp',
      };

      for (const allowAutonomousMcpServers of [false, true]) {
        await config.mutate((current) => ({
          ...current,
          allowAutonomousMcpServers,
        }));
        for (const requireApprovalForAutonomousHttp of [
          undefined,
          false,
          true,
        ]) {
          for (const approvalRequired of [undefined, false, true]) {
            const name = `server-${allowAutonomousMcpServers}-${requireApprovalForAutonomousHttp}-${approvalRequired}`;
            const input = {
              ...server,
              ...(approvalRequired === undefined ? {} : { approvalRequired }),
            };
            const updated = await config.addMcpServer(name, input, {
              requireApprovalForAutonomousHttp,
            });

            expect(updated.mcpServers[name]).toEqual(
              requireApprovalForAutonomousHttp && !allowAutonomousMcpServers
                ? { ...input, approvalRequired: true }
                : input,
            );
          }
        }
      }
      await config.close();
    },
  );

  it('resolves realtime providers with non-secret model metadata separated from credentials', async () => {
    const dataDirectory = await directory(true);
    const config = createConfig({
      logging,
      dataDirectory,
      env: { REALTIME_KEY: 'sk-realtime' },
    });
    await config.start();
    await config.writeProviderInstance('openai-voice', {
      type: 'openai',
      settings: { apiKey: '${env:REALTIME_KEY}' },
      knownModels: {
        'gpt-realtime': {
          displayName: 'Realtime Voice',
          contextSize: 32_000,
          capabilities: {
            voice: { sts: true },
            input: { audio: { mediaTypes: ['audio/pcm'] } },
          },
        },
      },
    });
    await config.writeModelSelection({
      ...emptyModelSelection,
      voice: {
        ...emptyModelSelection.voice,
        sts: [{ providerId: 'openai-voice', modelId: 'gpt-realtime' }],
      },
    });

    const resolved = config.resolveRealtimeProvider();

    expect(resolved).toMatchObject({
      kind: 'openai-realtime',
      model: {
        modelId: 'gpt-realtime',
        displayName: 'Realtime Voice',
        contextSize: 32_000,
        inputCapabilities: { audio: { mediaTypes: ['audio/pcm'] } },
      },
      config: { modelId: 'gpt-realtime', apiKey: 'sk-realtime' },
    });
    // Credentials and endpoints stay confined to the provider construction slice.
    expect(resolved?.model).not.toHaveProperty('apiKey');
    expect(resolved?.model).not.toHaveProperty('websocketUrl');
    await config.close();
  });

  it.each([
    'gpt-live-1.2',
    'gpt-live-1.2-2027-03-01',
    'gpt-live-1.1',
    'gpt-live-1.1-2027-01-15',
    'gpt-live-1',
    'gpt-live-1-2026-10-01',
  ])(
    'resolves %s through the Live adapter with its selected voice',
    async (modelId) => {
      const config = createConfig({
        logging,
        dataDirectory: await directory(true),
      });
      await config.start();
      try {
        await config.writeProviderInstance('voice', {
          type: 'openai',
          settings: { apiKey: 'live-key' },
          knownModels: {
            [modelId]: { capabilities: { voice: { sts: true } } },
          },
        });
        await config.writeModelSelection({
          ...emptyModelSelection,
          voice: {
            ...emptyModelSelection.voice,
            sts: [
              {
                providerId: 'voice',
                modelId,
                voiceId: 'meridian',
              },
            ],
          },
        });
        expect(config.resolveRealtimeProvider()).toMatchObject({
          kind: 'openai-live',
          model: { modelId },
          config: { modelId, voiceId: 'meridian' },
        });
      } finally {
        await config.close();
      }
    },
  );

  it('resolves GPT-Live speech eagerness and the video opt-out', async () => {
    const config = createConfig({
      logging,
      dataDirectory: await directory(true),
    });
    await config.start();
    try {
      await config.writeProviderInstance('voice', {
        type: 'openai',
        settings: { apiKey: 'live-key' },
      });
      const select = (live: Record<string, unknown>) =>
        config.writeModelSelection({
          ...emptyModelSelection,
          voice: {
            ...emptyModelSelection.voice,
            sts: [
              {
                providerId: 'voice',
                modelId: 'gpt-live-1.2',
                providerOptions: { openai: { live } },
              },
            ],
          },
        });
      await select({ speechEagerness: 'high', video: false });
      expect(config.resolveRealtimeProvider()).toMatchObject({
        kind: 'openai-live',
        config: { speechEagerness: 'high', video: false },
      });
      await select({});
      const resolved = config.resolveRealtimeProvider();
      expect(resolved?.config).not.toHaveProperty('speechEagerness');
      expect(resolved?.config).not.toHaveProperty('video');
      await select({ speechEagerness: 'eager' });
      expect(() => config.resolveRealtimeProvider()).toThrow(
        'GPT-Live speechEagerness must be one of low, medium, high',
      );
      await select({ video: 'yes' });
      expect(() => config.resolveRealtimeProvider()).toThrow(
        'GPT-Live video must be a boolean',
      );
    } finally {
      await config.close();
    }
  });

  it('resolves GPT-Live with Responses delegation options', async () => {
    const config = createConfig({
      logging,
      dataDirectory: await directory(true),
      env: { REALTIME_KEY: 'sk-live' },
    });
    await config.start();
    await config.writeProviderInstance('openai-voice', {
      type: 'openai',
      settings: {
        apiKey: '${env:REALTIME_KEY}',
        baseUrl: 'https://openai.example/v1',
      },
      knownModels: {
        'gpt-live-1': {
          contextSize: 128_000,
          capabilities: { voice: { sts: true }, input: { audio: {} } },
        },
      },
    });
    await config.writeModelSelection({
      ...emptyModelSelection,
      voice: {
        ...emptyModelSelection.voice,
        sts: [
          {
            providerId: 'openai-voice',
            modelId: 'gpt-live-1',
            providerOptions: {
              openai: { live: { responsesModelId: 'gpt-5.6-terra' } },
            },
          },
        ],
      },
    });

    expect(config.resolveRealtimeProvider()).toMatchObject({
      kind: 'openai-live',
      model: { modelId: 'gpt-live-1', contextSize: 128_000 },
      config: {
        modelId: 'gpt-live-1',
        apiKey: 'sk-live',
        baseUrl: 'https://openai.example/v1',
      },
    });
    expect(config.resolveRealtimeProvider()?.model).not.toHaveProperty(
      'apiKey',
    );

    await config.writeModelSelection({
      ...emptyModelSelection,
      voice: {
        ...emptyModelSelection.voice,
        sts: [{ providerId: 'openai-voice', modelId: 'gpt-live-1' }],
      },
    });
    expect(config.resolveRealtimeProvider()).toMatchObject({
      kind: 'openai-live',
      config: { modelId: 'gpt-live-1' },
    });
    await config.writeProviderInstance('gemini-voice', {
      type: 'google-gemini',
      settings: { apiKey: 'sk-gemini-test' },
      knownModels: {
        'gemini-3.8-live': {
          displayName: 'Gemini 3.8 Live',
          contextSize: 131_072,
          capabilities: {
            voice: { sts: true },
          },
        },
      },
    });
    await config.writeModelSelection({
      ...emptyModelSelection,
      voice: {
        ...emptyModelSelection.voice,
        sts: [{ providerId: 'gemini-voice', modelId: 'gemini-3.8-live' }],
      },
    });
    expect(config.resolveRealtimeProvider()).toMatchObject({
      kind: 'gemini-live',
      model: {
        modelId: 'gemini-3.8-live',
        displayName: 'Gemini 3.8 Live',
        contextSize: 131_072,
      },
      config: {
        modelId: 'gemini-3.8-live',
        apiKey: 'sk-gemini-test',
        websocketUrl:
          'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=sk-gemini-test',
      },
    });

    await config.writeProviderInstance('gemini-voice', {
      type: 'google-gemini',
      settings: { apiKey: 'sk-gemini-test' },
      knownModels: {
        'gemini-live-duplex-1': { capabilities: { voice: { sts: true } } },
      },
    });
    await config.writeModelSelection({
      ...emptyModelSelection,
      voice: {
        ...emptyModelSelection.voice,
        sts: [{ providerId: 'gemini-voice', modelId: 'gemini-live-duplex-1' }],
      },
    });
    const duplex = config.resolveRealtimeProvider();
    expect(duplex).toMatchObject({
      kind: 'gemini-live',
      config: {
        modelId: 'gemini-live-duplex-1',
        api: 'live-interactions',
        websocketUrl:
          'wss://generativelanguage.googleapis.com/v1beta/interactions/live',
        headers: { 'x-goog-api-key': 'sk-gemini-test' },
      },
    });
    expect(
      duplex?.kind === 'gemini-live' && duplex.config.websocketUrl,
    ).not.toContain('sk-gemini-test');
    await config.close();
  });

  it('resolves and validates the Gemini Live thinking level option', async () => {
    const config = createConfig({
      logging,
      dataDirectory: await directory(true),
      env: {},
    });
    await config.start();
    await config.writeProviderInstance('gemini-voice', {
      type: 'google-gemini',
      settings: { apiKey: 'sk-gemini-test' },
      knownModels: {
        'gemini-3.8-live-extended-thinking': {
          capabilities: { voice: { sts: true } },
        },
      },
    });
    const select = (
      providerOptions?: Record<string, Record<string, unknown>>,
    ) =>
      config.writeModelSelection({
        ...emptyModelSelection,
        voice: {
          ...emptyModelSelection.voice,
          sts: [
            {
              providerId: 'gemini-voice',
              modelId: 'gemini-3.8-live-extended-thinking',
              ...(providerOptions && { providerOptions }),
            },
          ],
        },
      });

    await select();
    expect(config.resolveRealtimeProvider()?.config).not.toHaveProperty(
      'thinkingLevel',
    );
    await select({ google: { live: { thinkingLevel: 'MEDIUM' } } });
    expect(config.resolveRealtimeProvider()).toMatchObject({
      kind: 'gemini-live',
      config: { thinkingLevel: 'medium' },
    });
    await select({ google: { live: { thinkingLevel: 'xhigh' } } });
    expect(() => config.resolveRealtimeProvider()).toThrow(
      'Gemini Live thinkingLevel must be one of minimal, low, medium, high',
    );
    await select({ google: { live: 'low' } });
    expect(() => config.resolveRealtimeProvider()).toThrow(
      'Gemini Live provider option must be an object',
    );
    await config.close();
  });

  it('ignores legacy GPT-Live Responses model options', async () => {
    const config = createConfig({
      logging,
      dataDirectory: await directory(true),
      env: {},
    });
    await config.start();
    await config.writeProviderInstance('openai-voice', {
      type: 'openai',
      settings: { apiKey: 'test-key' },
      knownModels: {
        'gpt-live-1': { capabilities: { voice: { sts: true } } },
      },
    });
    await config.writeModelSelection({
      ...emptyModelSelection,
      voice: {
        ...emptyModelSelection.voice,
        sts: [
          {
            providerId: 'openai-voice',
            modelId: 'gpt-live-1',
            providerOptions: {
              openai: { live: { responsesModelId: ' ' } },
            },
          },
        ],
      },
    });

    const resolved = config.resolveRealtimeProvider();
    expect(resolved).toMatchObject({
      kind: 'openai-live',
      config: { modelId: 'gpt-live-1' },
    });
    expect(resolved?.config).not.toHaveProperty('responsesModelId');
    await config.close();
  });

  it('resolves Klex Cloud gpt-live through the gateway live endpoint', async () => {
    const config = createConfig({
      logging,
      dataDirectory: await directory(true),
      env: {},
    });
    await config.start();
    const selectVoice = (
      modelId: string,
      providerOptions?: Record<string, Record<string, unknown>>,
    ) =>
      config.writeModelSelection({
        ...emptyModelSelection,
        voice: {
          ...emptyModelSelection.voice,
          sts: [
            {
              providerId: 'stagewise-managed-cloud',
              modelId,
              voiceId: 'marin',
              ...(providerOptions && { providerOptions }),
            },
          ],
        },
      });
    const writeProvider = (settings: Record<string, unknown> = {}) =>
      config.writeProviderInstance('stagewise-managed-cloud', {
        type: 'klex-cloud',
        settings: {
          baseUrl: 'https://gateway.example/v1',
          apiKey: 'sk_sw_synthetic',
          ...settings,
        },
        knownModels: {
          'gpt-live-1': { capabilities: { voice: { sts: true } } },
          'vendor/voice': { capabilities: { voice: { sts: true } } },
        },
      });
    try {
      await writeProvider();
      await selectVoice('gpt-live-1');
      expect(config.resolveRealtimeProvider()).toEqual({
        kind: 'openai-live',
        model: expect.objectContaining({ modelId: 'gpt-live-1' }),
        config: {
          voiceId: 'marin',
          modelId: 'gpt-live-1',
          apiKey: 'sk_sw_synthetic',
          baseUrl: 'https://gateway.example/v1',
        },
      });

      await selectVoice('gpt-live-1', {
        openai: { live: { responsesModelId: 'gpt-6-terra' } },
      });
      expect(config.resolveRealtimeProvider()?.config).not.toHaveProperty(
        'responsesModelId',
      );
      await selectVoice('gpt-live-1', {
        openai: { live: { responsesModelId: 'gpt-6-terra' } },
        'klex-cloud': { live: {} },
      });
      expect(config.resolveRealtimeProvider()?.config).not.toHaveProperty(
        'responsesModelId',
      );
      await selectVoice('gpt-live-1', {
        openai: { live: { responsesModelId: 'gpt-6-terra' } },
        'klex-cloud': { live: { responsesModelId: 'gpt-6-luna' } },
      });
      expect(config.resolveRealtimeProvider()?.config).not.toHaveProperty(
        'responsesModelId',
      );

      await writeProvider({ realtimeBaseUrl: 'wss://live.example/v1' });
      expect(config.resolveRealtimeProvider()?.config).toMatchObject({
        baseUrl: 'wss://live.example/v1',
      });

      await selectVoice('vendor/voice');
      expect(() => config.resolveRealtimeProvider()).toThrow(
        "Klex Cloud realtime speech requires a model on the 'openai-live' or 'gemini-live' protocol",
      );
      await writeProvider({ protocols: { 'vendor/voice': 'openai-live' } });
      expect(config.resolveRealtimeProvider()).toMatchObject({
        kind: 'openai-live',
        config: { modelId: 'vendor/voice' },
      });
    } finally {
      await config.close();
    }
  });

  it('resolves Klex Cloud Gemini Live through the gateway with bearer auth', async () => {
    const config = createConfig({
      logging,
      dataDirectory: await directory(true),
      env: {},
    });
    await config.start();
    const selectVoice = (
      modelId: string,
      providerOptions?: Record<string, Record<string, unknown>>,
    ) =>
      config.writeModelSelection({
        ...emptyModelSelection,
        voice: {
          ...emptyModelSelection.voice,
          sts: [
            {
              providerId: 'stagewise-managed-cloud',
              modelId,
              voiceId: 'Kore',
              ...(providerOptions && { providerOptions }),
            },
          ],
        },
      });
    try {
      await config.writeProviderInstance('stagewise-managed-cloud', {
        type: 'klex-cloud',
        settings: {
          baseUrl: 'https://gateway.example/v1',
          apiKey: 'sk_sw_synthetic',
        },
        knownModels: {
          'gemini-3.8-live': { capabilities: { voice: { sts: true } } },
          'google/gemini-3.1-flash-live-preview': {
            capabilities: { voice: { sts: true } },
          },
          'gemini-4-live-translate': { capabilities: { voice: { sts: true } } },
          'google/gemini-live-duplex-1': {
            capabilities: { voice: { sts: true } },
          },
        },
      });
      await selectVoice('gemini-3.8-live', {
        google: { live: { thinkingLevel: 'low' } },
      });
      const resolved = config.resolveRealtimeProvider();
      expect(resolved).toEqual({
        kind: 'gemini-live',
        model: expect.objectContaining({ modelId: 'gemini-3.8-live' }),
        config: {
          voiceId: 'Kore',
          modelId: 'gemini-3.8-live',
          apiKey: 'sk_sw_synthetic',
          websocketUrl:
            'wss://gateway.example/v1/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent',
          headers: { Authorization: 'Bearer sk_sw_synthetic' },
          thinkingLevel: 'low',
        },
      });
      expect(
        resolved?.kind === 'gemini-live' && resolved.config.websocketUrl,
      ).not.toContain('sk_sw_');

      await selectVoice('google/gemini-3.1-flash-live-preview');
      expect(config.resolveRealtimeProvider()).toMatchObject({
        kind: 'gemini-live',
        config: { modelId: 'google/gemini-3.1-flash-live-preview' },
      });

      await selectVoice('google/gemini-live-duplex-1');
      expect(config.resolveRealtimeProvider()).toEqual({
        kind: 'gemini-live',
        model: expect.objectContaining({
          modelId: 'google/gemini-live-duplex-1',
        }),
        config: {
          voiceId: 'Kore',
          modelId: 'google/gemini-live-duplex-1',
          apiKey: 'sk_sw_synthetic',
          api: 'live-interactions',
          websocketUrl: 'wss://gateway.example/v1/v1beta/interactions/live',
          headers: { Authorization: 'Bearer sk_sw_synthetic' },
        },
      });

      await selectVoice('gemini-4-live-translate');
      expect(() => config.resolveRealtimeProvider()).toThrow(
        "requires a model on the 'openai-live' or 'gemini-live' protocol",
      );
    } finally {
      await config.close();
    }
  });

  it('validates explicit object references for voice and arbitrary model IDs', () => {
    const parsed = klexConfigSchema.parse({
      configVersion: 2,
      officialName: 'Agent',
      providers: {
        p: {
          type: 'openai',
          settings: { apiKey: 'test-key' },
          knownModels: { 'org:model:v3': {} },
        },
      },
      modelSelection: {
        chat: [{ providerId: 'p', modelId: 'org:model:v3' }],
        compaction: [],
        memory: [],
        imageVision: [],
        audioListening: [],
        voice: {
          sts: [{ providerId: 'p', modelId: 'voice:model' }],
        },
      },
      mcpServers: {},
    });
    expect(parsed.modelSelection.voice.sts[0]?.modelId).toBe('voice:model');
  });
});

describe('providerSettingKeysForAuthMode', () => {
  it('resolves the keys of discriminated and plain auth-mode unions', () => {
    expect([
      ...(providerSettingKeysForAuthMode('amazon-bedrock', 'api-key') ?? []),
    ]).toEqual(['region', 'testModelId', 'authMode', 'apiKey']);
    expect(
      [
        ...(providerSettingKeysForAuthMode(
          'google-vertex',
          'service-account',
        ) ?? []),
      ].sort(),
    ).toEqual([
      'authMode',
      'googleCredentials',
      'location',
      'project',
      'testModelId',
    ]);
    expect(
      [
        ...(providerSettingKeysForAuthMode(
          'chatgpt-codex-subscription',
          'managed',
        ) ?? []),
      ].sort(),
    ).toEqual(['authMode', 'baseUrl', 'testModelId']);
    expect(providerSettingKeysForAuthMode('openai', 'api-key')).toBeUndefined();
    expect(
      providerSettingKeysForAuthMode('amazon-bedrock', 'unknown'),
    ).toBeUndefined();
  });
});

describe('realtime WebSocket URLs', () => {
  it.each([
    ['https://gateway.example/v1', 'wss://gateway.example/v1/live/sessions'],
    ['https://gateway.example/v1/', 'wss://gateway.example/v1/live/sessions'],
    ['wss://gateway.example/v1', 'wss://gateway.example/v1/live/sessions'],
    ['http://127.0.0.1:3000/v1', 'ws://127.0.0.1:3000/v1/live/sessions'],
    ['ws://127.0.0.1:3000/v1', 'ws://127.0.0.1:3000/v1/live/sessions'],
    [
      'wss://gateway.example/v1/live/sessions',
      'wss://gateway.example/v1/live/sessions',
    ],
    [
      'https://gateway.example/v1/live/sessions/',
      'wss://gateway.example/v1/live/sessions',
    ],
  ])('resolves the gpt-live endpoint for %s', (root, expected) => {
    expect(openAILiveWebSocketUrl(root)).toBe(expected);
  });

  it.each([
    ['https://api.openai.com/v1', 'https://api.openai.com/v1/live/sessions'],
    [
      'wss://gateway.example/byok/key-1/v1',
      'https://gateway.example/byok/key-1/v1/live/sessions',
    ],
    ['ws://127.0.0.1:3000/v1', 'http://127.0.0.1:3000/v1/live/sessions'],
    [
      'https://gateway.example/v1/live/sessions/',
      'https://gateway.example/v1/live/sessions',
    ],
  ])(
    'resolves the gpt-live WebRTC session endpoint for %s',
    (root, expected) => {
      expect(openAILiveSessionsUrl(root)).toBe(expected);
    },
  );

  it.each([
    [
      'https://gateway.example/v1',
      'wss://gateway.example/v1/realtime?model=gpt-realtime-2',
    ],
    [
      'wss://gateway.example/v1',
      'wss://gateway.example/v1/realtime?model=gpt-realtime-2',
    ],
    [
      'http://127.0.0.1:3000/v1',
      'ws://127.0.0.1:3000/v1/realtime?model=gpt-realtime-2',
    ],
    [
      'wss://gateway.example/v1/realtime?model=other',
      'wss://gateway.example/v1/realtime?model=gpt-realtime-2',
    ],
  ])('resolves the OpenAI realtime endpoint for %s', (root, expected) => {
    expect(openAIRealtimeWebSocketUrl(root, 'gpt-realtime-2')).toBe(expected);
  });

  it('keeps secure Gemini Live roots and does not repeat the service path', () => {
    const path =
      '/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';
    expect(geminiLiveWebSocketUrl('wss://gemini.example', 'key')).toBe(
      `wss://gemini.example${path}?key=key`,
    );
    expect(geminiLiveWebSocketUrl(`https://gemini.example${path}`, 'key')).toBe(
      `wss://gemini.example${path}?key=key`,
    );
  });

  it('resolves Live Interactions roots without repeating the path or keeping a query', () => {
    expect(
      geminiLiveInteractionsWebSocketUrl(
        'https://generativelanguage.googleapis.com',
      ),
    ).toBe('wss://generativelanguage.googleapis.com/v1beta/interactions/live');
    expect(
      geminiLiveInteractionsWebSocketUrl(
        'https://gateway.example/byok/google/v1/?debug=1',
      ),
    ).toBe('wss://gateway.example/byok/google/v1/v1beta/interactions/live');
    expect(
      geminiLiveInteractionsWebSocketUrl(
        'wss://gemini.example/v1beta/interactions/live',
      ),
    ).toBe('wss://gemini.example/v1beta/interactions/live');
  });

  it.each([
    ['gemini-live-duplex-1', 'live-interactions'],
    ['models/gemini-live-duplex-1', 'live-interactions'],
    ['google/gemini-live-duplex-1', 'live-interactions'],
    ['gemini-live-1', 'bidi-generate-content'],
    ['gemini-4-live', 'bidi-generate-content'],
  ] as const)('routes %s over %s', (modelId, api) => {
    expect(geminiLiveApi(modelId)).toBe(api);
  });
});
