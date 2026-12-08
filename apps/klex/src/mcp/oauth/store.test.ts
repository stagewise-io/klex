import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { McpDraftOAuthStore, McpOAuthStore } from './store';

const temporaryDirectories: string[] = [];

async function createStore(): Promise<{
  filePath: string;
  store: McpOAuthStore;
}> {
  const directory = await mkdtemp(join(tmpdir(), 'klex-oauth-store-'));
  temporaryDirectories.push(directory);
  const filePath = join(directory, 'oauth.json');
  return { filePath, store: new McpOAuthStore(filePath) };
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

describe('McpOAuthStore', () => {
  it('removes legacy and URL-scoped credentials without touching other namespaces', async () => {
    const { filePath, store } = await createStore();
    for (const name of [
      'clay',
      'clay\u0000https://old.example/mcp',
      'clay\u0000https://new.example/mcp',
      'clay-other\u0000https://new.example/mcp',
    ]) {
      await store.saveTokens(name, {
        access_token: name,
        token_type: 'Bearer',
      });
      await store.saveCodeVerifier(name, 'verifier');
    }
    const document = JSON.parse(await readFile(filePath, 'utf8'));
    document.futureField = { retained: true };
    await writeFile(filePath, JSON.stringify(document));
    const removed = await store.removeServer('clay');
    expect(removed).toHaveLength(3);
    const saved = JSON.parse(await readFile(filePath, 'utf8'));
    expect(Object.keys(saved.servers)).toEqual([
      'clay-other\u0000https://new.example/mcp',
    ]);
    expect(saved.futureField).toEqual({ retained: true });
    expect(saved._klex).toEqual(document._klex);
    expect((await stat(filePath)).mode & 0o777).toBe(0o600);
    await expect(
      new McpOAuthStore(filePath).tokens('clay'),
    ).resolves.toBeUndefined();
    await expect(store.removeServer('clay')).resolves.toEqual([]);
  });

  it('rejects queued writes from an aborted connection before deleting credentials', async () => {
    const { store } = await createStore();
    await store.saveTokens('clay', {
      access_token: 'old',
      token_type: 'Bearer',
    });
    const controller = new AbortController();
    const saving = store.saveTokens(
      'clay',
      { access_token: 'late', token_type: 'Bearer' },
      undefined,
      controller.signal,
    );
    controller.abort();
    const rejected = expect(saving).rejects.toThrow();
    await store.removeServer('clay');
    await rejected;
    await expect(store.tokens('clay')).resolves.toBeUndefined();
  });

  it('persists tokens per issuer and returns the most recently saved tokens without context', async () => {
    const { store } = await createStore();
    await store.saveTokens('qonto', {
      access_token: 'first-access',
      issuer: 'https://first.example.com',
      token_type: 'Bearer',
    });
    await store.saveTokens('qonto', {
      access_token: 'second-access',
      issuer: 'https://second.example.com',
      refresh_token: 'second-refresh',
      token_type: 'Bearer',
    });

    await expect(
      store.tokens('qonto', 'https://first.example.com'),
    ).resolves.toMatchObject({
      access_token: 'first-access',
    });
    await expect(store.tokens('qonto')).resolves.toMatchObject({
      access_token: 'second-access',
      refresh_token: 'second-refresh',
    });
  });

  it('persists client information, verifier, and discovery state across store instances', async () => {
    const { filePath, store } = await createStore();
    await store.saveClientInformation(
      'qonto',
      'http://127.0.0.1:12345/oauth/callback',
      { client_id: 'dynamic-client', issuer: 'https://auth.example.com' },
      'https://auth.example.com',
    );
    await store.saveCodeVerifier('qonto', 'verifier');
    await store.saveDiscoveryState('qonto', {
      authorizationServerUrl: 'https://auth.example.com',
      resourceMetadataUrl:
        'https://mcp.example.com/.well-known/oauth-protected-resource',
    });

    const restored = new McpOAuthStore(filePath);
    await expect(
      restored.clientInformation(
        'qonto',
        'http://127.0.0.1:12345/oauth/callback',
        'https://auth.example.com',
      ),
    ).resolves.toMatchObject({
      client_id: 'dynamic-client',
    });
    await expect(restored.codeVerifier('qonto')).resolves.toBe('verifier');
    await expect(restored.discoveryState('qonto')).resolves.toMatchObject({
      authorizationServerUrl: 'https://auth.example.com',
    });
  });

  it('does not reuse client information for a different redirect URI', async () => {
    const { store } = await createStore();
    await store.saveClientInformation(
      'qonto',
      'http://127.0.0.1:12345/oauth/callback',
      { client_id: 'dynamic-client' },
    );

    await expect(
      store.clientInformation('qonto', 'http://127.0.0.1:54321/oauth/callback'),
    ).resolves.toBeUndefined();
  });

  it('preserves supplied-client and unknown metadata through ordinary token writes', async () => {
    const { filePath, store } = await createStore();
    const client = {
      client_id: 'customer-app',
      klex_registered: true,
      future_metadata: 'preserved',
    };
    const redirect = 'https://cloud.test/callback';
    const issuer = 'https://login.salesforce.com';
    await store.saveClientInformation('salesforce', redirect, client, issuer);
    const restored = new McpOAuthStore(filePath);
    await restored.saveTokens(
      'salesforce',
      { access_token: 'token', token_type: 'Bearer' },
      issuer,
    );
    expect(
      await restored.clientInformation('salesforce', redirect, issuer),
    ).toEqual(client);
  });

  it('does not reuse legacy client information without redirect metadata', async () => {
    const { filePath, store } = await createStore();
    await writeFile(
      filePath,
      JSON.stringify({
        _klex: {
          store: 'mcp-oauth',
          schemaVersion: 1,
          compatibilityVersion: 1,
          minimumKlexVersion: '0.3.0',
          writtenByKlexVersion: '0.3.0',
        },
        servers: {
          qonto: {
            clientInformationByIssuer: {
              __default__: { client_id: 'legacy-client' },
            },
            tokensByIssuer: {},
          },
        },
      }),
    );

    await expect(
      store.clientInformation('qonto', 'http://127.0.0.1:12345/oauth/callback'),
    ).resolves.toBeUndefined();
  });

  it('writes credential storage with owner-only permissions', async () => {
    const { filePath, store } = await createStore();
    await store.saveTokens('qonto', {
      access_token: 'secret',
      token_type: 'Bearer',
    });

    expect((await stat(filePath)).mode & 0o777).toBe(0o600);
    expect(await readFile(filePath, 'utf8')).toContain('secret');
  });

  it('invalidates only the requested credential scope', async () => {
    const { store } = await createStore();
    await store.saveCodeVerifier('qonto', 'verifier');
    await store.saveTokens('qonto', {
      access_token: 'secret',
      token_type: 'Bearer',
    });

    await store.invalidate('qonto', 'tokens');

    await expect(store.tokens('qonto')).resolves.toBeUndefined();
    await expect(store.codeVerifier('qonto')).resolves.toBe('verifier');
  });

  it('serializes concurrent updates without losing credentials', async () => {
    const { store } = await createStore();
    await Promise.all([
      store.saveCodeVerifier('qonto', 'verifier'),
      store.saveTokens('qonto', {
        access_token: 'secret',
        token_type: 'Bearer',
      }),
      store.saveClientInformation(
        'qonto',
        'http://127.0.0.1:12345/oauth/callback',
        { client_id: 'dynamic-client' },
      ),
    ]);

    await expect(store.codeVerifier('qonto')).resolves.toBe('verifier');
    await expect(store.tokens('qonto')).resolves.toMatchObject({
      access_token: 'secret',
    });
    await expect(
      store.clientInformation('qonto', 'http://127.0.0.1:12345/oauth/callback'),
    ).resolves.toMatchObject({ client_id: 'dynamic-client' });
  });

  it('records the first connect once and keeps it through invalidation', async () => {
    const { filePath, store } = await createStore();
    const key = 'clay\u0000https://mcp.example/mcp';
    await expect(
      store.markConnected(key, '2026-12-01T10:00:00.000Z'),
    ).resolves.toBe('2026-12-01T10:00:00.000Z');
    const written = await stat(filePath);
    await expect(
      store.markConnected(key, '2026-12-02T10:00:00.000Z'),
    ).resolves.toBe('2026-12-01T10:00:00.000Z');
    // A repeated connect does not rewrite the file.
    expect((await stat(filePath)).mtimeMs).toBe(written.mtimeMs);
    await store.saveTokens(key, { access_token: 'a', token_type: 'Bearer' });
    await store.invalidate(key, 'all');
    expect(
      JSON.parse(await readFile(filePath, 'utf8')).servers[key],
    ).toMatchObject({
      connectedAt: '2026-12-01T10:00:00.000Z',
      tokensByIssuer: {},
    });
    await expect(
      new McpOAuthStore(filePath).connectedAtByServer('2026-12-03T00:00:00Z'),
    ).resolves.toEqual(new Map([[key, '2026-12-01T10:00:00.000Z']]));
    await store.removeServer('clay');
    await expect(
      store.connectedAtByServer('2026-12-03T00:00:00Z'),
    ).resolves.toEqual(new Map());
  });

  it('stamps entries written before connectedAt existed only when they hold tokens', async () => {
    const { filePath, store } = await createStore();
    const connected = 'notion\u0000https://notion.example/mcp';
    const abandoned = 'apollo\u0000https://apollo.example/mcp';
    await store.saveTokens(connected, {
      access_token: 'a',
      token_type: 'Bearer',
    });
    await store.saveCodeVerifier(abandoned, 'verifier');
    const at = '2026-12-08T09:00:00.000Z';
    const legacy = new Set([connected, abandoned]);
    // Only servers configured before the stamp existed may be backfilled.
    await expect(store.connectedAtByServer(at)).resolves.toEqual(new Map());
    await expect(store.connectedAtByServer(at, legacy)).resolves.toEqual(
      new Map([[connected, at]]),
    );
    const saved = JSON.parse(await readFile(filePath, 'utf8'));
    expect(saved.servers[connected].connectedAt).toBe(at);
    expect(saved.servers[abandoned].connectedAt).toBeUndefined();
    // Stamped once: a later load keeps the first time and writes nothing.
    const written = await stat(filePath);
    await expect(
      store.connectedAtByServer('2026-12-09T09:00:00.000Z', legacy),
    ).resolves.toEqual(new Map([[connected, at]]));
    expect((await stat(filePath)).mtimeMs).toBe(written.mtimeMs);
  });

  it('keeps a draft in memory until promotion and drops late writes after discard', async () => {
    const { filePath, store } = await createStore();
    const key = 'draft\u0000https://mcp.example/mcp';
    const orphan = 'draft\u0000https://old.example/mcp';
    await store.saveCodeVerifier(key, 'left-over');
    await store.saveCodeVerifier(orphan, 'other-url');
    const draft = new McpDraftOAuthStore(store);
    await draft.saveClientInformation(
      key,
      'https://cloud.example/cb',
      { client_id: 'c', client_secret: 'secret' },
      'https://auth.example',
    );
    await draft.saveTokens(key, { access_token: 'a', token_type: 'Bearer' });
    expect(await readFile(filePath, 'utf8')).not.toContain('secret');
    await expect(draft.tokens(key)).resolves.toMatchObject({
      access_token: 'a',
    });

    await draft.promote(key, '2026-12-08T10:00:00.000Z');
    const saved = JSON.parse(await readFile(filePath, 'utf8')).servers;
    // Replaces what an earlier owner left under the key; other URLs untouched.
    expect(saved[key]).toMatchObject({
      connectedAt: '2026-12-08T10:00:00.000Z',
      tokensByIssuer: { __default__: { access_token: 'a' } },
    });
    expect(saved[key].codeVerifier).toBeUndefined();
    expect(saved[orphan].codeVerifier).toBe('other-url');
    // After promotion the draft store forwards to the persistent one.
    await draft.saveTokens(key, { access_token: 'b', token_type: 'Bearer' });
    await expect(store.tokens(key)).resolves.toMatchObject({
      access_token: 'b',
    });
    expect(draft.discard()).toEqual([]);

    const dropped = new McpDraftOAuthStore(store);
    const other = 'gone\u0000https://mcp.example/mcp';
    await dropped.saveTokens(other, {
      access_token: 'x',
      token_type: 'Bearer',
    });
    expect(dropped.discard()).toHaveLength(1);
    await dropped.saveTokens(other, {
      access_token: 'y',
      token_type: 'Bearer',
    });
    await expect(dropped.tokens(other)).resolves.toBeUndefined();
    await expect(dropped.promote(other, 'now')).rejects.toThrow('discarded');
    expect(
      JSON.parse(await readFile(filePath, 'utf8')).servers[other],
    ).toBeUndefined();
  });
});
