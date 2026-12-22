import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  attachDiagnosticLogTransport,
  createLogger,
  type RootLogger,
} from '@stagewise/logger';

import { type BotIssueRecord, createBotIssues } from '@/bot-issues';
import { createLocalData } from '@/local-data';

import { DIAGNOSTICS_ACCESS_STORE_DEFINITION } from './access';
import {
  createDiagnostics,
  DIAGNOSTICS_DIRECTORY,
  DiagnosticsAccessDisabledError,
} from './diagnostics';
import type { Diagnostics, DiagnosticsReader } from './types';

const directories: string[] = [];
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  await Promise.all(
    directories.splice(0).map((d) => rm(d, { recursive: true, force: true })),
  );
});

const silent = {
  child: () => ({
    trace() {},
    debug() {},
    info() {},
    warn() {},
    error() {},
    fatal() {},
  }),
} as unknown as RootLogger;

const reader: DiagnosticsReader = {
  adminId: 'admin-1',
  adminEmail: 'ops@stagewise.io',
  reason: 'Customer reports the bot stopped answering',
  tokenId: 'token-1',
};

async function dataDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'klex-diagnostics-'));
  directories.push(directory);
  return directory;
}

async function setup(
  options: {
    managed?: boolean;
    disabledLocally?: () => boolean;
    directory?: string;
    clock?: { now: Date };
    limits?: { debugLogBytes?: number; issueLogBytes?: number };
  } = {},
) {
  const directory = options.directory ?? (await dataDirectory());
  const clock = options.clock ?? { now: new Date('2026-12-07T10:00:00Z') };
  const diagnostics = createDiagnostics({
    logging: silent,
    dataDirectory: directory,
    managed: options.managed ?? true,
    disabledLocally: options.disabledLocally ?? (() => false),
    now: () => clock.now,
    limits: options.limits,
  });
  await diagnostics.start();
  closers.push(() => diagnostics.close());
  return { diagnostics, directory, clock };
}

async function issueLines(directory: string): Promise<unknown[]> {
  const text = await readFile(
    join(directory, DIAGNOSTICS_DIRECTORY, 'issues.jsonl'),
    'utf8',
  );
  return text
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
}

function reporter(diagnostics: Diagnostics, clock: { now: Date }) {
  return createBotIssues({
    logging: silent,
    exportMessages: () => true,
    sinks: [diagnostics.issueSink],
    now: () => clock.now,
  });
}

describe('diagnostics access flag', () => {
  it('defaults on for managed bots and off for self-hosted bots', async () => {
    expect(
      await (await setup({ managed: true })).diagnostics.getAccess(),
    ).toMatchObject({
      enabled: true,
      mode: 'permanent',
      source: 'default',
      deploymentDefault: true,
    });
    const selfHosted = (await setup({ managed: false })).diagnostics;
    expect(await selfHosted.getAccess()).toMatchObject({
      enabled: false,
      mode: 'off',
      source: 'default',
      deploymentDefault: false,
    });
    await expect(
      selfHosted.readIssues(reader, { limit: 10 }),
    ).rejects.toBeInstanceOf(DiagnosticsAccessDisabledError);
    await expect(
      selfHosted.readDebugLog(reader, { minLevel: 'debug', tail: 10 }),
    ).rejects.toBeInstanceOf(DiagnosticsAccessDisabledError);
  });

  it('persists permanent grants across restarts through the registered store', async () => {
    const directory = await dataDirectory();
    const first = await setup({ managed: false, directory });
    await first.diagnostics.setAccess({ enabled: true, expiresAt: null });
    await first.diagnostics.close();
    const local = createLocalData({
      logging: silent,
      dataDirectory: directory,
      klexVersion: '0.47.0',
      stores: [DIAGNOSTICS_ACCESS_STORE_DEFINITION],
    });
    await local.start();
    await local.close();
    const stored = JSON.parse(
      await readFile(join(directory, 'diagnostics', 'access.json'), 'utf8'),
    );
    expect(stored).toMatchObject({
      _klex: { store: 'diagnostics-access', schemaVersion: 1 },
      enabled: true,
      expiresAt: null,
    });
    const second = await setup({ managed: false, directory });
    expect(await second.diagnostics.getAccess()).toMatchObject({
      enabled: true,
      mode: 'permanent',
      source: 'cloud',
    });
    // Cloud turning a managed bot off overrides its default.
    const managed = await setup({ managed: true, directory });
    await managed.diagnostics.setAccess({ enabled: false, expiresAt: null });
    expect(await managed.diagnostics.getAccess()).toMatchObject({
      enabled: false,
      source: 'cloud',
    });
  });

  it('turns a time-boxed grant off once it expires', async () => {
    const { diagnostics, clock } = await setup({ managed: false });
    const state = await diagnostics.setAccess({
      enabled: true,
      expiresAt: '2026-12-07T11:00:00.000Z',
    });
    expect(state).toMatchObject({
      enabled: true,
      mode: 'time_boxed',
      expiresAt: '2026-12-07T11:00:00.000Z',
    });
    clock.now = new Date('2026-12-07T10:59:59Z');
    await expect(
      diagnostics.readIssues(reader, { limit: 1 }),
    ).resolves.toBeDefined();
    clock.now = new Date('2026-12-07T11:00:00Z');
    expect(await diagnostics.getAccess()).toMatchObject({
      enabled: false,
      mode: 'off',
      expiresAt: null,
      source: 'cloud',
      grant: { enabled: true, expiresAt: '2026-12-07T11:00:00.000Z' },
    });
    await expect(
      diagnostics.readIssues(reader, { limit: 1 }),
    ).rejects.toBeInstanceOf(DiagnosticsAccessDisabledError);
  });

  it('lets the local override win over the default and every Cloud grant', async () => {
    let disabled = true;
    const { diagnostics } = await setup({
      managed: true,
      disabledLocally: () => disabled,
    });
    expect(await diagnostics.getAccess()).toMatchObject({
      enabled: false,
      source: 'local_override',
      disabledLocally: true,
    });
    const state = await diagnostics.setAccess({
      enabled: true,
      expiresAt: null,
    });
    expect(state).toMatchObject({
      enabled: false,
      source: 'local_override',
      grant: { enabled: true, expiresAt: null },
    });
    await expect(
      diagnostics.readDebugLog(reader, { minLevel: 'debug', tail: 1 }),
    ).rejects.toBeInstanceOf(DiagnosticsAccessDisabledError);
    disabled = false;
    expect(await diagnostics.getAccess()).toMatchObject({
      enabled: true,
      source: 'cloud',
    });
  });
});

describe('issues.jsonl', () => {
  it('groups occurrences by fingerprint with resolution status and audits every read', async () => {
    const { diagnostics, directory, clock } = await setup();
    const issues = reporter(diagnostics, clock);
    const failure = new Error(
      'Provider rejected Bearer sk-secretsecretsecret1234',
    );
    issues.report({
      kind: 'turn_failed',
      severity: 'blocking',
      component: 'generation',
      scope: 'session:a',
      error: failure,
      context: { sessionName: 'main' },
    });
    clock.now = new Date('2026-12-07T10:00:10Z');
    // Throttled: counted, not written.
    issues.report({
      kind: 'turn_failed',
      severity: 'blocking',
      component: 'generation',
      scope: 'session:a',
      error: failure,
    });
    clock.now = new Date('2026-12-07T10:00:20Z');
    issues.resolve('session:a');
    clock.now = new Date('2026-12-07T10:01:00Z');
    issues.report({
      kind: 'mcp_unavailable',
      severity: 'degraded',
      component: 'mcp',
      scope: 'mcp:slack',
      detail: 'Connection refused',
    });
    issues.report({
      kind: 'process_crashed',
      severity: 'blocking',
      component: 'process',
      detail: 'Out of memory',
    });

    const result = await diagnostics.readIssues(reader, { limit: 10 });
    expect(result.issues.map((group) => [group.kind, group.status])).toEqual([
      ['mcp_unavailable', 'open'],
      ['process_crashed', 'unscoped'],
      ['turn_failed', 'resolved'],
    ]);
    const turn = result.issues.find((group) => group.kind === 'turn_failed');
    expect(turn).toMatchObject({
      count: 2,
      firstSeenAt: '2026-12-07T10:00:00.000Z',
      lastResolvedAt: '2026-12-07T10:00:20.000Z',
      scopes: ['session:a'],
    });
    expect(result.accessLog).toEqual([
      {
        at: '2026-12-07T10:01:00.000Z',
        adminId: 'admin-1',
        adminEmail: 'ops@stagewise.io',
        reason: 'Customer reports the bot stopped answering',
        tokenId: 'token-1',
        route: 'issues',
      },
    ]);

    await diagnostics.readDebugLog(reader, { minLevel: 'debug', tail: 1 });
    const raw = await readFile(
      join(directory, DIAGNOSTICS_DIRECTORY, 'issues.jsonl'),
      'utf8',
    );
    expect(raw).not.toContain('sk-secretsecretsecret1234');
    const audits = (await issueLines(directory)).filter(
      (line) => (line as { type: string }).type === 'diagnostics_access',
    );
    expect(audits.map((line) => (line as { route: string }).route)).toEqual([
      'issues',
      'debug_log',
    ]);
    const since = await diagnostics.readIssues(reader, {
      since: new Date('2026-12-07T10:00:30Z'),
      limit: 1,
    });
    expect(since.issues.map((group) => group.kind)).toEqual([
      'mcp_unavailable',
    ]);
  });

  it('writes throttled counts on close so restarts keep the totals', async () => {
    const directory = await dataDirectory();
    const first = await setup({ directory });
    const issues = reporter(first.diagnostics, first.clock);
    for (let index = 0; index < 5; index += 1)
      issues.report({
        kind: 'soul_failed',
        severity: 'degraded',
        component: 'soul',
        scope: 'soul',
        detail: 'Model timed out',
      });
    await first.diagnostics.close();
    const second = await setup({ directory });
    const result = await second.diagnostics.readIssues(reader, { limit: 10 });
    expect(result.issues[0]).toMatchObject({
      kind: 'soul_failed',
      count: 5,
      status: 'open',
    });
  });

  it('keeps oversized occurrences countable without their detail', async () => {
    const { diagnostics, directory } = await setup({
      limits: { issueLogBytes: 4_096 },
    });
    const issue: BotIssueRecord = {
      fingerprint: 'f-large',
      kind: 'turn_failed',
      severity: 'blocking',
      component: 'generation',
      scope: 'session:a',
      category: 'provider_error',
      code: 500,
      cause: [{ type: 'Error', message: 'x'.repeat(8_000), frames: [] }],
      context: { attempt: 1 },
      count: 1,
      firstSeenAt: '2026-12-07T10:00:00.000Z',
      lastSeenAt: '2026-12-07T10:00:00.000Z',
      reopened: false,
    };
    diagnostics.issueSink.record(issue, null);
    const result = await diagnostics.readIssues(reader, { limit: 10 });
    expect(result.issues).toMatchObject([
      { fingerprint: 'f-large', count: 1, sample: { cause: [], context: {} } },
    ]);
    expect(await issueLines(directory)).toMatchObject([
      { type: 'bot_issue', omittedBytes: expect.any(Number) },
      { type: 'diagnostics_access' },
    ]);
  });

  it('caps issues.jsonl at two generations of the configured size', async () => {
    const { diagnostics, directory, clock } = await setup({
      limits: { issueLogBytes: 4_096 },
    });
    const issues = reporter(diagnostics, clock);
    for (let index = 0; index < 200; index += 1) {
      clock.now = new Date(Date.UTC(2026, 11, 7, 10, index));
      issues.report({
        kind: 'mcp_unavailable',
        severity: 'degraded',
        component: 'mcp',
        scope: `mcp:server-${index}`,
        detail: `Server ${index} unreachable`,
      });
      if (index % 5 === 0) await new Promise((r) => setImmediate(r));
    }
    const result = await diagnostics.readIssues(reader, { limit: 10 });
    const files = await readdir(join(directory, DIAGNOSTICS_DIRECTORY));
    expect(files.sort()).toEqual(['issues.1.jsonl', 'issues.jsonl']);
    for (const name of files)
      expect(
        (await stat(join(directory, DIAGNOSTICS_DIRECTORY, name))).size,
      ).toBeLessThanOrEqual(4_096);
    expect(result.issues[0]?.scopes[0]).toBe('mcp:server-199');
    expect(result.retainedSince).not.toBe('2026-12-07T10:00:00.000Z');
  });
});

describe('debug.jsonl', () => {
  function logger(diagnostics: Diagnostics) {
    const root = createLogger({
      name: 'klex',
      verbose: false,
      console: false,
      minLevel: 'TRACE',
    });
    const detach = attachDiagnosticLogTransport(root, (entry) =>
      diagnostics.recordLog(entry),
    );
    closers.push(async () => detach());
    return root.child({ name: 'session-host', bindings: {} });
  }

  it('keeps chat, memory and to-do text out, also when an error quotes it', async () => {
    const { diagnostics, directory } = await setup();
    const log = logger(diagnostics);
    const text = 'Lena starts chemo on Friday';
    log.debug({ toolName: 'sendMessage', input: { text } }, 'Tool started');
    log.debug({ title: text, description: text }, 'Todo created');
    log.warn(
      {
        error: Object.assign(new Error(`Bad Gateway for "${text}"`), {
          statusCode: 502,
        }),
      },
      'Tool failed',
    );
    reporter(diagnostics, { now: new Date() }).report({
      kind: 'turn_failed',
      severity: 'blocking',
      component: 'generation',
      error: new Error(`No contact named "${text}"`),
    });

    const { entries } = await diagnostics.readDebugLog(reader, {
      minLevel: 'debug',
      tail: 10,
    });
    expect(entries[0]?.fields).toMatchObject({
      'gen_ai.tool.name': 'sendMessage',
      input: { text: 'string(27)' },
    });
    expect(entries[2]?.fields.error).toMatchObject({
      message: 'Bad Gateway for [27 characters]',
      statusCode: 502,
    });
    for (const file of await readdir(join(directory, DIAGNOSTICS_DIRECTORY)))
      expect(
        await readFile(join(directory, DIAGNOSTICS_DIRECTORY, file), 'utf8'),
      ).not.toContain('Lena');
  });

  it('records debug and up, scrubbed of credentials, and returns a window or tail', async () => {
    const { diagnostics, directory } = await setup();
    const log = logger(diagnostics);
    log.trace({ step: 'trace' }, 'Too verbose');
    log.debug(
      {
        apiKey: 'sk-live-abcdefghijklmnop',
        url: 'https://user:pw@example.com/x',
      },
      'Calling provider with Bearer abc.def.ghi',
    );
    log.info({ sessionId: 's-1' }, 'Session started');
    log.error({ error: new Error('token=supersecret failed') }, 'Turn failed');

    const all = await diagnostics.readDebugLog(reader, {
      minLevel: 'debug',
      tail: 100,
    });
    expect(all.entries.map((entry) => entry.level)).toEqual([
      'DEBUG',
      'INFO',
      'ERROR',
    ]);
    const raw = await readFile(
      join(directory, DIAGNOSTICS_DIRECTORY, 'debug.jsonl'),
      'utf8',
    );
    for (const secret of [
      'sk-live-abcdefghijklmnop',
      'abc.def.ghi',
      'pw@',
      'supersecret',
    ])
      expect(raw).not.toContain(secret);
    expect(all.entries[0]).toMatchObject({
      logger: 'session-host',
      message: 'Calling provider with Bearer [REDACTED]',
      fields: { api_key: '[REDACTED]' },
    });

    const tail = await diagnostics.readDebugLog(reader, {
      minLevel: 'debug',
      tail: 1,
    });
    expect(tail).toMatchObject({ truncated: true });
    expect(tail.entries.map((entry) => entry.message)).toEqual(['Turn failed']);
    const errors = await diagnostics.readDebugLog(reader, {
      minLevel: 'warn',
      tail: 100,
    });
    expect(errors.entries.map((entry) => entry.message)).toEqual([
      'Turn failed',
    ]);
    const empty = await diagnostics.readDebugLog(reader, {
      from: new Date('2030-01-01T00:00:00Z'),
      minLevel: 'debug',
      tail: 100,
    });
    expect(empty.entries).toEqual([]);
  });

  it('caps debug.jsonl at two generations of the configured size', async () => {
    const { diagnostics, directory } = await setup({
      limits: { debugLogBytes: 8_192 },
    });
    const log = logger(diagnostics);
    for (let index = 0; index < 400; index += 1) {
      log.debug({ index }, 'Tick');
      if (index % 10 === 0) await new Promise((r) => setImmediate(r));
    }
    const result = await diagnostics.readDebugLog(reader, {
      minLevel: 'debug',
      tail: 5_000,
    });
    for (const name of ['debug.jsonl', 'debug.1.jsonl'])
      expect(
        (await stat(join(directory, DIAGNOSTICS_DIRECTORY, name))).size,
      ).toBeLessThanOrEqual(8_192);
    const indexes = result.entries
      .filter((entry) => entry.message === 'Tick')
      .map((entry) => entry.fields.index);
    expect(indexes.at(-1)).toBe(399);
    expect(indexes[0]).not.toBe(0);
  });
});
