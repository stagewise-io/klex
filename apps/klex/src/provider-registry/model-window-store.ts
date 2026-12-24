import { dirname } from 'node:path';

import { z } from 'zod';

import type { ModuleLogger } from '@stagewise/logger';

import {
  type JsonStoreDefinition,
  type LocalDataMetadata,
  readCurrentJsonStore,
  writeJsonStoreDocument,
} from '@/local-data';
import { KLEX_VERSION } from '@/release';

import { isValidContextSize } from './model-metadata';

const MAX_ENDPOINTS = 64;
const MAX_MODELS_PER_ENDPOINT = 5_000;

const storedWindowSchema = z
  .object({ contextSize: z.number(), learnedAt: z.string() })
  .passthrough();

const storedEndpointSchema = z
  .object({
    providerType: z.string(),
    updatedAt: z.string(),
    models: z.record(z.string(), storedWindowSchema),
  })
  .passthrough();

const modelWindowStoreSchema = z
  .object({
    endpoints: z.record(z.string(), storedEndpointSchema).default({}),
  })
  .passthrough();

type ModelWindowStoreData = z.infer<typeof modelWindowStoreSchema>;
type StoredEndpoint = z.infer<typeof storedEndpointSchema>;

export const PROVIDER_MODEL_WINDOWS_STORE_DEFINITION: JsonStoreDefinition = {
  kind: 'json',
  id: 'provider-model-windows',
  relativePath: 'cache/provider-model-windows.json',
  required: false,
  schemaVersion: 1,
  compatibilityVersion: 1,
  minimumKlexVersion: '0.54.0',
  legacySchemaVersion: 1,
  versions: [{ version: 1, schema: modelWindowStoreSchema }],
  migrations: [],
};

/**
 * Context windows learned from provider model lists, kept per endpoint so a
 * restart knows them before the next list arrives. The endpoint key carries
 * no secret. Losing the file is harmless: the windows are learned again.
 */
export class ProviderModelWindowStore {
  private data: ModelWindowStoreData = { endpoints: {} };
  private metadata: LocalDataMetadata | undefined;
  private writeQueue: Promise<void> = Promise.resolve();
  private readonly dataDirectory: string;

  public constructor(
    private readonly filePath: string,
    private readonly logger: Pick<ModuleLogger, 'warn'>,
  ) {
    this.dataDirectory = dirname(dirname(filePath));
  }

  public async load(): Promise<void> {
    try {
      const document = await readCurrentJsonStore<ModelWindowStoreData>(
        this.filePath,
        PROVIDER_MODEL_WINDOWS_STORE_DEFINITION,
        this.dataDirectory,
      );
      this.data = document?.payload ?? { endpoints: {} };
      this.metadata = document?.metadata;
    } catch (error) {
      this.logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'Could not read saved model windows; learning them again',
      );
    }
  }

  public get(endpointKey: string, modelId: string): number | undefined {
    const contextSize =
      this.data.endpoints[endpointKey]?.models[modelId]?.contextSize;
    return isValidContextSize(contextSize) ? contextSize : undefined;
  }

  /** Never rejects: a failed write is logged and the window stays in memory. */
  public async record(
    endpointKey: string,
    providerType: string,
    models: readonly { modelId: string; contextSize?: number }[],
  ): Promise<void> {
    const now = new Date().toISOString();
    const endpoint: StoredEndpoint = this.data.endpoints[endpointKey] ?? {
      providerType,
      updatedAt: now,
      models: {},
    };
    let changed = endpoint.providerType !== providerType;
    for (const { modelId, contextSize } of models) {
      if (!isValidContextSize(contextSize)) continue;
      if (endpoint.models[modelId]?.contextSize === contextSize) continue;
      endpoint.models[modelId] = { contextSize, learnedAt: now };
      changed = true;
    }
    if (!changed) return;
    endpoint.providerType = providerType;
    endpoint.updatedAt = now;
    endpoint.models = newest(
      endpoint.models,
      MAX_MODELS_PER_ENDPOINT,
      (model) => model.learnedAt,
    );
    this.data.endpoints = newest(
      { ...this.data.endpoints, [endpointKey]: endpoint },
      MAX_ENDPOINTS,
      (entry) => entry.updatedAt,
    );
    await this.enqueueWrite();
  }

  /** Waits for writes already queued. */
  public async flush(): Promise<void> {
    await this.writeQueue;
  }

  private enqueueWrite(): Promise<void> {
    const write = this.writeQueue.then(async () => {
      try {
        this.metadata = await writeJsonStoreDocument(
          this.filePath,
          PROVIDER_MODEL_WINDOWS_STORE_DEFINITION,
          this.data,
          KLEX_VERSION,
          this.metadata,
        );
      } catch (error) {
        this.logger.warn(
          { error: error instanceof Error ? error.message : String(error) },
          'Could not save learned model windows',
        );
      }
    });
    this.writeQueue = write;
    return write;
  }
}

/** Keeps the `limit` entries with the latest timestamps, in their order. */
function newest<T>(
  entries: Record<string, T>,
  limit: number,
  timestamp: (entry: T) => string,
): Record<string, T> {
  const list = Object.entries(entries);
  if (list.length <= limit) return entries;
  const kept = new Set(
    [...list]
      .sort(([, left], [, right]) =>
        timestamp(right).localeCompare(timestamp(left)),
      )
      .slice(0, limit)
      .map(([key]) => key),
  );
  return Object.fromEntries(list.filter(([key]) => kept.has(key)));
}
