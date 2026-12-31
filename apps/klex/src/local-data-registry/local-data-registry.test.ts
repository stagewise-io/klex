import { describe, expect, it } from 'vitest';

import { validateLocalDataRegistry } from '@/local-data';
import { LOCAL_DATA_MIGRATIONS } from '@/local-data-migrations';

import { KLEX_LOCAL_DATA_STORES } from './local-data-registry';

describe('Klex local-data registry', () => {
  it('contains the complete structured store inventory', () => {
    expect(KLEX_LOCAL_DATA_STORES.map((store) => store.id)).toEqual([
      'config',
      'model-calls',
      'mcp-oauth',
      'provider-credentials',
      'cloud-identity-metadata',
      'cloud-enrollment',
      'todos-extension-todos',
      'episodic-search-index',
      'learning-extension-state',
      'episode-summaries',
      'sessions',
      'skill-registry',
      'memory-writer-state',
      'memory-relationships',
      'memory-consolidator-state',
      'soul-extension-state',
      'diagnostics-access',
    ]);
  });

  it('returns a valid registry with unique IDs and paths', () => {
    const registry = KLEX_LOCAL_DATA_STORES;
    expect(() => validateLocalDataRegistry(registry)).not.toThrow();
    expect(new Set(registry.map((store) => store.id)).size).toBe(
      registry.length,
    );
    expect(new Set(registry.map((store) => store.relativePath)).size).toBe(
      registry.length,
    );
  });

  it('uses frozen history directly and declares the actual latest version', () => {
    for (const [id, history] of Object.entries(LOCAL_DATA_MIGRATIONS)) {
      const store = KLEX_LOCAL_DATA_STORES.find(
        (candidate) => candidate.id === id,
      );
      expect(store, id).toBeDefined();
      expect(store?.migrations, id).toBe(history.migrations);
      expect(store?.schemaVersion, id).toBe(history.migrations.at(-1)?.to);
      if (store?.kind === 'json' && 'versions' in history) {
        expect(store.versions, id).toBe(history.versions);
      }
    }
    for (const store of KLEX_LOCAL_DATA_STORES) {
      if (store.migrations.length > 0)
        expect(Object.hasOwn(LOCAL_DATA_MIGRATIONS, store.id), store.id).toBe(
          true,
        );
    }
  });

  it('declares a current schema and contiguous migrations for every store', () => {
    for (const store of KLEX_LOCAL_DATA_STORES) {
      if (store.kind === 'json') {
        expect(
          store.versions.some(({ version }) => version === store.schemaVersion),
        ).toBe(true);
      }
      for (let index = 1; index < store.migrations.length; index += 1) {
        expect(store.migrations[index]?.from).toBe(
          store.migrations[index - 1]?.to,
        );
      }
    }
  });
});
