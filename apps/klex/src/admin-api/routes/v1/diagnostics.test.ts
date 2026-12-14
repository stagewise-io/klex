import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { RootLogger } from '@stagewise/logger';

import {
  createDiagnostics,
  DiagnosticsTokenError,
  type DiagnosticsTokenVerifier,
} from '@/diagnostics';

import {
  getDiagnosticsAccess,
  getDiagnosticsAccessRoute,
  getDiagnosticsDebugLog,
  getDiagnosticsDebugLogRoute,
  getDiagnosticsIssues,
  getDiagnosticsIssuesRoute,
  putDiagnosticsAccess,
  putDiagnosticsAccessRoute,
} from './diagnostics';
import { setupTestApp } from './test-utils';

const silent = {
  child: () => ({ debug() {}, info() {}, warn() {}, error() {} }),
} as unknown as RootLogger;

const directories: string[] = [];
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  await Promise.all(
    directories.splice(0).map((d) => rm(d, { recursive: true, force: true })),
  );
});

/** Accepts `Bearer admin`, rejects `Bearer user` for scope, anything else as invalid. */
const tokens: DiagnosticsTokenVerifier & { calls: number } = {
  calls: 0,
  async verify(authorization) {
    tokens.calls += 1;
    if (authorization === 'Bearer admin')
      return {
        adminId: 'admin-1',
        adminEmail: null,
        reason: 'Ticket 7',
        tokenId: 'jti-7',
      };
    if (authorization === 'Bearer user')
      throw new DiagnosticsTokenError('insufficient_scope', 'Not an admin');
    if (authorization === 'Bearer offline')
      throw new DiagnosticsTokenError('unavailable', 'Keys unavailable');
    throw new DiagnosticsTokenError('invalid_token', 'Invalid token');
  },
};

async function app(options: { managed: boolean; disabledLocally?: boolean }) {
  const directory = await mkdtemp(join(tmpdir(), 'klex-diagnostics-routes-'));
  directories.push(directory);
  const diagnostics = createDiagnostics({
    logging: silent,
    dataDirectory: directory,
    managed: options.managed,
    disabledLocally: () => options.disabledLocally ?? false,
  });
  await diagnostics.start();
  closers.push(() => diagnostics.close());
  tokens.calls = 0;
  const deps = { diagnostics, diagnosticsTokens: tokens };
  return {
    directory,
    app: setupTestApp((app) => {
      app
        .openapi(getDiagnosticsAccessRoute, getDiagnosticsAccess(deps))
        .openapi(putDiagnosticsAccessRoute, putDiagnosticsAccess(deps))
        .openapi(getDiagnosticsIssuesRoute, getDiagnosticsIssues(deps))
        .openapi(getDiagnosticsDebugLogRoute, getDiagnosticsDebugLog(deps));
    }),
  };
}

const get = (path: string, authorization?: string) =>
  new Request(`http://bot${path}`, {
    headers: authorization ? { authorization } : {},
  });
const put = (body: unknown) =>
  new Request('http://bot/v1/diagnostics/access', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

describe('diagnostics routes', () => {
  it('return 403 while access is off, before looking at the token', async () => {
    const { app: api } = await app({ managed: false });
    for (const path of [
      '/v1/diagnostics/issues',
      '/v1/diagnostics/debug-log',
    ]) {
      const response = await api.request(get(path, 'Bearer admin'));
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({
        code: 'diagnostics_access_disabled',
      });
    }
    expect(tokens.calls).toBe(0);
  });

  it('distinguish invalid tokens from tokens without the admin grant', async () => {
    const { app: api } = await app({ managed: true });
    const missing = await api.request(get('/v1/diagnostics/issues'));
    expect(missing.status).toBe(401);
    expect(missing.headers.get('www-authenticate')).toContain('invalid_token');
    expect(await missing.json()).toMatchObject({ code: 'invalid_token' });
    const user = await api.request(
      get('/v1/diagnostics/debug-log', 'Bearer user'),
    );
    expect(user.status).toBe(403);
    expect(user.headers.get('www-authenticate')).toContain(
      'insufficient_scope',
    );
    expect(await user.json()).toMatchObject({ code: 'insufficient_scope' });
    const offline = await api.request(
      get('/v1/diagnostics/issues', 'Bearer offline'),
    );
    expect(offline.status).toBe(503);
    expect(offline.headers.get('www-authenticate')).toBeNull();
    expect(await offline.json()).toMatchObject({
      code: 'diagnostics_keys_unavailable',
    });
  });

  it('serve admins and audit every read', async () => {
    const { app: api, directory } = await app({ managed: true });
    const issues = await api.request(
      get('/v1/diagnostics/issues?limit=5', 'Bearer admin'),
    );
    expect(issues.status).toBe(200);
    expect(await issues.json()).toMatchObject({
      issues: [],
      accessLog: [{ adminId: 'admin-1', reason: 'Ticket 7', route: 'issues' }],
    });
    const log = await api.request(
      get('/v1/diagnostics/debug-log?tail=10&minLevel=info', 'Bearer admin'),
    );
    expect(log.status).toBe(200);
    expect(await log.json()).toMatchObject({ entries: [], truncated: false });
    const audit = (
      await readFile(join(directory, 'diagnostics', 'issues.jsonl'), 'utf8')
    )
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(audit).toMatchObject([
      { type: 'diagnostics_access', route: 'issues', tokenId: 'jti-7' },
      { type: 'diagnostics_access', route: 'debug_log', tokenId: 'jti-7' },
    ]);
    const invalid = await api.request(
      get('/v1/diagnostics/debug-log?tail=0', 'Bearer admin'),
    );
    expect(invalid.status).toBe(400);
  });

  it('fail closed without data when the audit entry cannot be written', async () => {
    const { app: api, directory } = await app({ managed: true });
    await mkdir(join(directory, 'diagnostics', 'issues.jsonl'), {
      recursive: true,
    });
    for (const path of [
      '/v1/diagnostics/issues',
      '/v1/diagnostics/debug-log',
    ]) {
      const response = await api.request(get(path, 'Bearer admin'));
      expect(response.status).toBe(500);
      const body = await response.text();
      expect(body).not.toContain('entries');
      expect(body).not.toContain('accessLog');
    }
  });

  it('set permanent and time-boxed grants, and report the local override', async () => {
    const { app: api } = await app({ managed: false });
    expect(
      await (await api.request(get('/v1/diagnostics/access'))).json(),
    ).toMatchObject({
      enabled: false,
      source: 'default',
    });
    const permanent = await api.request(put({ enabled: true }));
    expect(await permanent.json()).toMatchObject({
      enabled: true,
      mode: 'permanent',
      source: 'cloud',
    });
    const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
    const boxed = await api.request(put({ enabled: true, expiresAt }));
    expect(await boxed.json()).toMatchObject({
      enabled: true,
      mode: 'time_boxed',
      expiresAt,
    });
    expect(
      (await api.request(get('/v1/diagnostics/issues', 'Bearer admin'))).status,
    ).toBe(200);
    const past = await api.request(
      put({ enabled: true, expiresAt: '2020-01-01T00:00:00Z' }),
    );
    expect(past.status).toBe(400);
    expect((await api.request(put({ enabled: true, extra: 1 }))).status).toBe(
      400,
    );
    const off = await api.request(put({ enabled: false }));
    expect(await off.json()).toMatchObject({ enabled: false, mode: 'off' });

    const { app: locked } = await app({ managed: true, disabledLocally: true });
    const forced = await locked.request(put({ enabled: true }));
    expect(forced.status).toBe(200);
    expect(await forced.json()).toMatchObject({
      enabled: false,
      source: 'local_override',
      disabledLocally: true,
      grant: { enabled: true },
    });
    expect(
      (await locked.request(get('/v1/diagnostics/issues', 'Bearer admin')))
        .status,
    ).toBe(403);
  });
});
