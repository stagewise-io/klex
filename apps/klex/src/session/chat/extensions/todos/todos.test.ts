import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stringify } from 'yaml';

import type { ModuleLogger } from '@stagewise/logger';

import { createDataPartDispatcher } from '@/session/chat/utils/history-view';
import { DEFAULT_SESSION_ID } from '@/session/types';

import { SessionInboxUrgency } from '../../inbox';
import type { ExtendedUIMessage } from '../../message-types';
import {
  createDataPart,
  type ExtensionDeps,
  type ExtensionFactory,
} from '../extension-api';
import { createTodoList, type TodoListHub } from './todo-list';
import {
  createTodosExt,
  TODOS_KEY,
  type Todo,
  type TodosDataUIPart,
} from './todos';

vi.mock('./system-prompt.md', () => ({
  default:
    '# Todos\n\nTrack short-term work in <todos> blocks with self-contained descriptions. Keep at most 20 active todos. Use `reminderTime` and `changeTodoReminder`; due work arrives in <todo-reminder>. Prefer an external calendar for recurring events.',
}));

// ---------------------------------------------------------------------------
// Test harness
// ---------------------------------------------------------------------------

const temporaryDirectories: string[] = [];

function createMockDeps(
  initialHistory: ExtendedUIMessage[] = [],
  dataDirectory = mkdtempSync(join(tmpdir(), 'todos-ext-test-')),
  sessionId = 'test-session-id',
): {
  deps: ExtensionDeps;
  sendMessage: ReturnType<typeof vi.fn>;
  setHistory: (history: ExtendedUIMessage[]) => void;
} {
  temporaryDirectories.push(dataDirectory);
  let currentHistory = initialHistory;
  const sendMessage = vi.fn();
  const deps = {
    getHistory: () => currentHistory,
    insertMessageAfter: vi.fn(() => true),
    checkpoints: {
      commit: vi.fn(() => ({ status: 'pending' as const })),
      isPending: vi.fn(() => false),
    },
    inbox: {
      send: vi.fn(),
      sendMessage,
      close: vi.fn(),
    },
    config: { get: () => ({}) } as unknown as ExtensionDeps['config'],
    generateText: vi.fn(() =>
      Promise.resolve({
        success: false as const,
        failureReason: 'no-models' as const,
      }),
    ),
    logger: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
      trace: vi.fn(),
    } as unknown as ModuleLogger,
    logging: {
      child: () =>
        ({
          info: vi.fn(),
          warn: vi.fn(),
          error: vi.fn(),
          debug: vi.fn(),
          trace: vi.fn(),
        }) as unknown as ModuleLogger,
    } as unknown as ExtensionDeps['logging'],
    mcp: {} as unknown as ExtensionDeps['mcp'],
    sessionContext: {
      kind: 'default',
      sessionId,
    } as unknown as ExtensionDeps['sessionContext'],
    createChildSession:
      vi.fn() as unknown as ExtensionDeps['createChildSession'],
    sessionId,
    getDataDir: vi.fn(() => dataDirectory),
  } as unknown as ExtensionDeps;

  return {
    deps,
    sendMessage,
    setHistory: (history: ExtendedUIMessage[]) => {
      currentHistory = history;
    },
  };
}

function getTool(ext: ReturnType<ExtensionFactory['create']>, name: string) {
  const tools = ext.getTools?.({} as never);
  if (!tools) throw new Error('Extension has no getTools');
  const tool = tools[name];
  if (!tool) throw new Error(`Tool ${name} not found`);
  return tool;
}

async function callTool(
  ext: ReturnType<ExtensionFactory['create']>,
  name: string,
  input: Record<string, unknown>,
) {
  const tool = getTool(ext, name);
  const execute = ('execute' in tool ? tool.execute : undefined) as unknown as (
    input: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>;
  if (!execute) throw new Error(`Tool ${name} has no execute`);
  return execute(input);
}

/** Generated ids such as `4850` or `true` are quoted in YAML-rendered diffs. */
function yamlScalar(value: string): string {
  return stringify(value).trimEnd();
}

function makeTodo(overrides: Partial<Todo> = {}): Todo {
  return {
    id: overrides.id ?? 'test',
    description: overrides.description ?? 'Test todo',
    reminderTime: overrides.reminderTime ?? null,
  };
}

function createTodosMessage(todos: Todo[], id?: string): ExtendedUIMessage {
  return {
    id: id ?? randomUUID(),
    role: 'user',
    parts: [createDataPart(TODOS_KEY, { todos } as TodosDataUIPart)],
  } as unknown as ExtendedUIMessage;
}

function createTextMessage(
  role: 'user' | 'assistant',
  text: string,
  id?: string,
): ExtendedUIMessage {
  return {
    id: id ?? randomUUID(),
    role,
    parts: [{ type: 'text', text }],
  } as unknown as ExtendedUIMessage;
}

function extractTextParts(msg: ExtendedUIMessage): string {
  return msg.parts
    .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
    .map((p) => p.text)
    .join('');
}

function introspect(
  ext: ReturnType<ExtensionFactory['create']>,
): Record<string, unknown> {
  if (!ext.introspect) throw new Error('Extension has no introspection');
  return ext.introspect() as Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('Todos extension', () => {
  let todoList: TodoListHub;
  let todosExt: ExtensionFactory;

  beforeEach(() => {
    todoList = createTodoList();
    todosExt = createTodosExt({ todoList });
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2025-03-15T10:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
    for (const directory of temporaryDirectories.splice(0)) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  // -------------------------------------------------------------------------
  // Tool exposure
  // -------------------------------------------------------------------------

  it('exposes todo and reminder management tools', () => {
    const { deps } = createMockDeps();
    const ext = todosExt.create(deps);
    const tools = ext.getTools?.({} as never);
    if (!tools) throw new Error('Extension has no getTools');
    expect(tools).toHaveProperty('createTodo');
    expect(tools).toHaveProperty('changeTodoReminder');
    expect(tools).toHaveProperty('clearTodo');
  });

  // -------------------------------------------------------------------------
  // createTodo
  // -------------------------------------------------------------------------

  it('createTodo returns a 4-char id and the todo in the list', async () => {
    const { deps } = createMockDeps();
    const ext = todosExt.create(deps);
    const result = await callTool(ext, 'createTodo', {
      description: 'Check deploy status',
    });
    expect(result.id).toBeTypeOf('string');
    expect((result.id as string).length).toBe(4);
    const todos = result.todos as Todo[];
    expect(todos).toHaveLength(1);
    expect(todos[0]!.description).toBe('Check deploy status');
  });

  it('createTodo requires a short title and exposes it', async () => {
    const { deps } = createMockDeps();
    const ext = todosExt.create(deps);
    const schema = getTool(ext, 'createTodo').inputSchema as {
      safeParse: (input: unknown) => { success: boolean };
    };
    const description = `Complete CLOUD-305 (Linear 92268373-1f0b-4c47-9a5e-0d2b6c1e7a44) for Ana in thread C0123/1700000000.000100. ${'Context. '.repeat(20)}`;
    expect(schema.safeParse({ description }).success).toBe(false);
    expect(
      schema.safeParse({ title: 'x'.repeat(81), description }).success,
    ).toBe(false);
    expect(
      schema.safeParse({ title: 'Finish the onboarding fix', description })
        .success,
    ).toBe(true);

    const result = await callTool(ext, 'createTodo', {
      title: 'Finish the onboarding fix',
      description,
    });
    expect(result.todos).toEqual([
      expect.objectContaining({
        title: 'Finish the onboarding fix',
        description,
      }),
    ]);
    expect(ext.introspect?.()).toMatchObject({
      todos: [{ title: 'Finish the onboarding fix', description }],
    });
    const logged = JSON.stringify(vi.mocked(deps.logger.debug).mock.calls);
    expect(logged).toContain('Todo created');
    expect(logged).toContain('"title":"string(25)"');
    expect(logged).not.toContain('onboarding');
    expect(logged).not.toContain('CLOUD-305');
  });

  it.each([
    ['null', null],
    ['an empty string', ''],
    ['whitespace', '   '],
  ])('createTodo treats after=%s as append', async (_label, after) => {
    const { deps } = createMockDeps();
    const ext = todosExt.create(deps);
    const tool = getTool(ext, 'createTodo');
    const schema = tool.inputSchema as {
      safeParse: (input: unknown) => { success: boolean };
    };

    expect(
      schema.safeParse({ title: 'First', description: 'First todo', after })
        .success,
    ).toBe(true);
    const result = await callTool(ext, 'createTodo', {
      description: 'First todo',
      after,
    });

    expect(result.todos).toEqual([
      expect.objectContaining({ description: 'First todo' }),
    ]);
  });

  it('createTodo stores and schedules an optional reminder', async () => {
    const { deps } = createMockDeps();
    const ext = todosExt.create(deps);
    const result = await callTool(ext, 'createTodo', {
      description: 'Check deployment',
      reminderTime: '2025-03-15T11:00:00Z',
    });

    expect(result.todos).toEqual([
      expect.objectContaining({ reminderTime: '2025-03-15T11:00:00Z' }),
    ]);
    expect(introspect(ext).todos).toEqual([
      expect.objectContaining({
        reminderTime: '2025-03-15T11:00:00Z',
        reminderTimeReadable: 'Sat, 15 Mar 2025 11:00:00 GMT',
      }),
    ]);
  });

  it('createTodo stores a past reminder time as null', async () => {
    const { deps, sendMessage } = createMockDeps();
    const ext = todosExt.create(deps);
    const result = await callTool(ext, 'createTodo', {
      description: 'Already elapsed',
      reminderTime: '2025-03-15T09:00:00Z',
    });

    expect(result.todos).toEqual([
      expect.objectContaining({ reminderTime: null }),
    ]);
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('createTodo appends to end of list by default', async () => {
    const { deps } = createMockDeps();
    const ext = todosExt.create(deps);
    await callTool(ext, 'createTodo', { description: 'First' });
    await callTool(ext, 'createTodo', { description: 'Second' });
    await callTool(ext, 'createTodo', { description: 'Third' });
    const todos = introspect(ext).todos as Todo[];
    expect(todos.map((t) => t.description)).toEqual([
      'First',
      'Second',
      'Third',
    ]);
  });

  it('createTodo with after inserts after the specified todo', async () => {
    const { deps } = createMockDeps();
    const ext = todosExt.create(deps);
    const r1 = await callTool(ext, 'createTodo', {
      description: 'First',
    });
    await callTool(ext, 'createTodo', { description: 'Second' });
    const r3 = await callTool(ext, 'createTodo', {
      description: 'Inserted after First',
      after: r1.id,
    });
    const todos = introspect(ext).todos as Todo[];
    expect(todos.map((t) => t.description)).toEqual([
      'First',
      'Inserted after First',
      'Second',
    ]);
    // The inserted todo should be at index 1
    expect(todos[1]!.id).toBe(r3.id);
  });

  it('createTodo with after at end of list', async () => {
    const { deps } = createMockDeps();
    const ext = todosExt.create(deps);
    const _r1 = await callTool(ext, 'createTodo', {
      description: 'First',
    });
    const r2 = await callTool(ext, 'createTodo', {
      description: 'Second',
    });
    await callTool(ext, 'createTodo', {
      description: 'After Second',
      after: r2.id,
    });
    const todos = introspect(ext).todos as Todo[];
    expect(todos.map((t) => t.description)).toEqual([
      'First',
      'Second',
      'After Second',
    ]);
  });

  it('createTodo with unknown after id throws', async () => {
    const { deps } = createMockDeps();
    const ext = todosExt.create(deps);
    await callTool(ext, 'createTodo', { description: 'First' });
    await expect(
      callTool(ext, 'createTodo', {
        description: 'Should fail',
        after: 'zzzz',
      }),
    ).rejects.toThrow(/not found/);
  });

  it('createTodo persists without sending inbox input', async () => {
    const { deps, sendMessage } = createMockDeps();
    const ext = todosExt.create(deps);
    await callTool(ext, 'createTodo', { description: 'Test' });
    expect(sendMessage).not.toHaveBeenCalled();
    const context = await ext.getProvisionalStepContext?.([], {} as never);
    const part = context?.parts[0];
    expect(part?.type).toBe('data-todos');
    const data = (part as unknown as { data: TodosDataUIPart }).data;
    expect(data.todos).toEqual([
      expect.objectContaining({ description: 'Test' }),
    ]);
  });

  it('createTodo rejects empty description via zod schema', async () => {
    const { deps } = createMockDeps();
    const ext = todosExt.create(deps);
    const tool = getTool(ext, 'createTodo');
    const schema = tool.inputSchema as {
      safeParse: (input: unknown) => { success: boolean };
    };
    const result = schema.safeParse({ description: '' });
    expect(result.success).toBe(false);
  });

  it('createTodo rejects description > 500 chars via zod schema', async () => {
    const { deps } = createMockDeps();
    const ext = todosExt.create(deps);
    const tool = getTool(ext, 'createTodo');
    const schema = tool.inputSchema as {
      safeParse: (input: unknown) => { success: boolean };
    };
    const result = schema.safeParse({ description: 'x'.repeat(501) });
    expect(result.success).toBe(false);
  });

  it('createTodo rejects after onClose', async () => {
    const { deps } = createMockDeps();
    const ext = todosExt.create(deps);
    await ext.onClose?.();
    await expect(
      callTool(ext, 'createTodo', {
        description: 'Should fail',
      }),
    ).rejects.toThrow(/closed/);
  });

  it('createTodo rejects when MAX_TODOS (100) is reached', async () => {
    const { deps } = createMockDeps();
    const ext = todosExt.create(deps);
    for (let i = 0; i < 100; i++) {
      await callTool(ext, 'createTodo', {
        description: `Todo ${i}`,
      });
    }
    await expect(
      callTool(ext, 'createTodo', {
        description: 'Should fail',
      }),
    ).rejects.toThrow(/maximum of 100/i);
  });

  it('allows creating a new todo after clearing one at the limit', async () => {
    const { deps } = createMockDeps();
    const ext = todosExt.create(deps);
    const first = await callTool(ext, 'createTodo', {
      description: 'First',
    });
    for (let i = 0; i < 99; i++) {
      await callTool(ext, 'createTodo', {
        description: `Todo ${i}`,
      });
    }
    await callTool(ext, 'clearTodo', { id: first.id });
    const result = await callTool(ext, 'createTodo', {
      description: 'After clear',
    });
    expect(result.id).toBeTypeOf('string');
  });

  it('generates unique 4-char ids with collision detection', async () => {
    const { deps } = createMockDeps();
    const ext = todosExt.create(deps);
    const ids = new Set<string>();
    for (let i = 0; i < 20; i++) {
      const result = await callTool(ext, 'createTodo', {
        description: `Todo ${i}`,
      });
      const id = result.id as string;
      expect(id.length).toBe(4);
      expect(ids.has(id)).toBe(false);
      ids.add(id);
    }
    expect(ids.size).toBe(20);
  });

  // -------------------------------------------------------------------------
  // changeTodoReminder
  // -------------------------------------------------------------------------

  it('updates, clears, and reports a todo reminder', async () => {
    const { deps } = createMockDeps();
    const ext = todosExt.create(deps);
    const created = await callTool(ext, 'createTodo', {
      description: 'Check deploy',
    });

    const updated = await callTool(ext, 'changeTodoReminder', {
      id: created.id,
      reminderTime: '2025-03-15T11:00:00Z',
    });
    expect(updated).toEqual({
      updated: true,
      todos: [
        expect.objectContaining({ reminderTime: '2025-03-15T11:00:00Z' }),
      ],
    });

    const cleared = await callTool(ext, 'changeTodoReminder', {
      id: created.id,
      reminderTime: null,
    });
    expect(cleared).toEqual({
      updated: true,
      todos: [expect.not.objectContaining({ reminderTime: expect.anything() })],
    });

    const elapsed = await callTool(ext, 'changeTodoReminder', {
      id: created.id,
      reminderTime: '2025-03-15T09:00:00Z',
    });
    expect(elapsed).toEqual({
      updated: true,
      todos: [expect.objectContaining({ reminderTime: null })],
    });

    expect(
      await callTool(ext, 'changeTodoReminder', {
        id: 'zzzz',
        reminderTime: '2025-03-15T11:00:00Z',
      }),
    ).toMatchObject({ updated: false });
  });

  it('supports reminders beyond the native timer delay limit', async () => {
    const { deps, sendMessage } = createMockDeps();
    const ext = todosExt.create(deps);
    const created = await callTool(ext, 'createTodo', {
      description: 'Review monthly report',
      reminderTime: '2025-04-15T10:00:00Z',
    });

    await vi.advanceTimersByTimeAsync(30 * 24 * 60 * 60 * 1_000);
    expect(sendMessage).not.toHaveBeenCalled();
    expect(introspect(ext).todos).toEqual([
      expect.objectContaining({
        id: created.id,
        reminderTime: '2025-04-15T10:00:00Z',
      }),
    ]);

    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1_000);
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));
    expect(introspect(ext).todos).toEqual([
      expect.not.objectContaining({ reminderTime: expect.anything() }),
    ]);
  });

  it('fires a due todo reminder once and clears its timestamp', async () => {
    const { deps, sendMessage } = createMockDeps();
    const ext = todosExt.create(deps);
    const created = await callTool(ext, 'createTodo', {
      description: 'Check deploy',
      reminderTime: '2025-03-15T10:00:01Z',
    });

    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));

    expect(sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: { replyOptional: true },
        parts: [
          expect.objectContaining({
            type: 'data-todos',
            data: expect.objectContaining({ reminderTodoId: created.id }),
          }),
        ],
      }),
      SessionInboxUrgency.Default,
    );
    expect(introspect(ext).todos).toEqual([
      expect.not.objectContaining({ reminderTime: expect.anything() }),
    ]);
  });

  it('restores a reminder when the extension closes during delivery', async () => {
    const { deps, sendMessage } = createMockDeps();
    const ext = todosExt.create(deps);
    await callTool(ext, 'createTodo', {
      description: 'Check deploy',
      reminderTime: '2025-03-15T10:00:01Z',
    });

    // Fire the timer synchronously, then close while the store update that
    // clears the reminder is still in flight.
    vi.advanceTimersByTime(1_000);
    await ext.onClose?.();

    // onClose awaits the restore, so it is persisted once close resolves.
    expect(introspect(ext).todos).toEqual([
      expect.objectContaining({ reminderTime: '2025-03-15T10:00:01Z' }),
    ]);
    expect(sendMessage).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // clearTodo
  // -------------------------------------------------------------------------

  it('clearTodo on existing id returns cancelled: true and updated list', async () => {
    const { deps } = createMockDeps();
    const ext = todosExt.create(deps);
    const created = await callTool(ext, 'createTodo', {
      description: 'To be cleared',
    });
    const result = await callTool(ext, 'clearTodo', {
      id: created.id,
    });
    expect(result.cancelled).toBe(true);
    expect(result.todos as Todo[]).toEqual([]);
  });

  it('clearTodo preserves order of remaining todos', async () => {
    const { deps } = createMockDeps();
    const ext = todosExt.create(deps);
    const r1 = await callTool(ext, 'createTodo', {
      description: 'First',
    });
    await callTool(ext, 'createTodo', { description: 'Second' });
    const r3 = await callTool(ext, 'createTodo', {
      description: 'Third',
    });
    await callTool(ext, 'clearTodo', { id: r1.id });
    const todos = introspect(ext).todos as Todo[];
    expect(todos.map((t) => t.description)).toEqual(['Second', 'Third']);
    await callTool(ext, 'clearTodo', { id: r3.id });
    const todos2 = introspect(ext).todos as Todo[];
    expect(todos2.map((t) => t.description)).toEqual(['Second']);
  });

  it('clearTodo on unknown id returns cancelled: false with unchanged list', async () => {
    const { deps } = createMockDeps();
    const ext = todosExt.create(deps);
    await callTool(ext, 'createTodo', {
      description: 'Existing',
    });
    const result = await callTool(ext, 'clearTodo', {
      id: 'zzzz',
    });
    expect(result.cancelled).toBe(false);
    expect(result.todos as Todo[]).toHaveLength(1);
  });

  it('clearTodo never sends inbox input', async () => {
    const { deps, sendMessage } = createMockDeps();
    const ext = todosExt.create(deps);
    const created = await callTool(ext, 'createTodo', {
      description: 'To clear',
    });
    await callTool(ext, 'clearTodo', { id: 'zzzz' });
    await callTool(ext, 'clearTodo', { id: created.id });
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('clearTodo rejects after onClose', async () => {
    const { deps } = createMockDeps();
    const ext = todosExt.create(deps);
    await ext.onClose?.();
    await expect(callTool(ext, 'clearTodo', { id: 'aaaa' })).rejects.toThrow(
      /closed/,
    );
  });

  // -------------------------------------------------------------------------
  // onStart
  // -------------------------------------------------------------------------

  it('onStart with no todos does not inject a data part', async () => {
    const { deps, sendMessage } = createMockDeps();
    const ext = todosExt.create(deps);
    await ext.onStart?.();
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('triggers the default session once on startup when todos are open', async () => {
    const dataDirectory = mkdtempSync(join(tmpdir(), 'todos-ext-startup-'));
    const seed = createMockDeps([], dataDirectory);
    const seedExt = todosExt.create(seed.deps);
    await callTool(seedExt, 'createTodo', {
      description: 'Resume pending work',
    });

    const defaultSession = createMockDeps(
      [],
      dataDirectory,
      DEFAULT_SESSION_ID,
    );
    const defaultSessionExt = todosExt.create(defaultSession.deps);
    await defaultSessionExt.onStart?.();

    expect(defaultSession.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        role: 'user',
        metadata: { replyOptional: true },
        parts: [expect.objectContaining({ type: 'data-todos' })],
      }),
      SessionInboxUrgency.Default,
    );

    const replacement = createMockDeps([], dataDirectory, DEFAULT_SESSION_ID);
    const replacementExt = todosExt.create(replacement.deps);
    await replacementExt.onStart?.();
    expect(replacement.sendMessage).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: 'the same list is still unanswered',
      change: false,
      answered: false,
      sends: false,
    },
    {
      name: 'the list changed since',
      change: true,
      answered: false,
      sends: true,
    },
    {
      name: 'the list was answered',
      change: false,
      answered: true,
      sends: true,
    },
  ])(
    'startup trigger when $name: sends $sends',
    async ({ change, answered, sends }) => {
      const dataDirectory = mkdtempSync(join(tmpdir(), 'todos-ext-repeat-'));
      const seed = createMockDeps([], dataDirectory);
      const seedExt = todosExt.create(seed.deps);
      const created = await callTool(seedExt, 'createTodo', {
        description: 'Resume pending work',
      });
      const pending = {
        id: 'previous-trigger',
        role: 'user',
        parts: [{ type: 'data-todos', data: { todos: created.todos } }],
      } as unknown as ExtendedUIMessage;
      const context = {
        id: 'context',
        role: 'user',
        metadata: { replyOptional: true },
        parts: [{ type: 'text', text: 'context' }],
      } as ExtendedUIMessage;
      const reply = {
        id: 'reply',
        role: 'assistant',
        parts: [{ type: 'text', text: 'ok' }],
      } as ExtendedUIMessage;
      if (change) {
        await callTool(seedExt, 'createTodo', { description: 'New work' });
      }

      const session = createMockDeps(
        answered ? [pending, context, reply] : [pending, context],
        dataDirectory,
        DEFAULT_SESSION_ID,
      );
      await todosExt.create(session.deps).onStart?.();
      expect(session.sendMessage).toHaveBeenCalledTimes(sends ? 1 : 0);
    },
  );

  it('does not trigger an ad-hoc session when persisted todos are open', async () => {
    const dataDirectory = mkdtempSync(join(tmpdir(), 'todos-ext-adhoc-'));
    const seed = createMockDeps([], dataDirectory);
    const seedExt = todosExt.create(seed.deps);
    await callTool(seedExt, 'createTodo', {
      description: 'Resume pending work',
    });

    const adHoc = createMockDeps([], dataDirectory, 'ad-hoc-session');
    const adHocExt = todosExt.create(adHoc.deps);
    await adHocExt.onStart?.();
    expect(adHoc.sendMessage).not.toHaveBeenCalled();
  });

  it('shares persisted todos across session instances without inbox input', async () => {
    const dataDirectory = mkdtempSync(join(tmpdir(), 'todos-ext-shared-'));
    const first = createMockDeps([], dataDirectory);
    const second = createMockDeps([], dataDirectory);
    const firstExt = todosExt.create(first.deps);
    const secondExt = todosExt.create(second.deps);
    await Promise.all([firstExt.onStart?.(), secondExt.onStart?.()]);
    await callTool(firstExt, 'createTodo', { description: 'Shared' });
    const context = await secondExt.getProvisionalStepContext?.(
      [],
      {} as never,
    );
    if (!context) throw new Error('Expected provisional todo context');
    const data = (context.parts[0] as unknown as { data: TodosDataUIPart })
      .data;
    expect(data.todos).toEqual([
      expect.objectContaining({ description: 'Shared' }),
    ]);
    expect(first.sendMessage).not.toHaveBeenCalled();
    expect(second.sendMessage).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // historyTransformer
  // -------------------------------------------------------------------------

  it('historyTransformer returns history unchanged when no data-todos parts exist', () => {
    const { deps, setHistory } = createMockDeps();
    const ext = todosExt.create(deps);
    const history = [
      createTextMessage('user', 'Hello'),
      createTextMessage('assistant', 'Hi there'),
    ];
    setHistory(history);
    const result = ext.historyTransformer?.(
      history,
      {} as never,
    ) as ExtendedUIMessage[];
    expect(result).toBe(history);
  });

  it('historyTransformer renders first data-todos part as full list', () => {
    const { deps, setHistory } = createMockDeps();
    const ext = todosExt.create(deps);
    const t1 = makeTodo({
      id: 'aaaa',
      description: 'Task A',
      reminderTime: '2025-03-15T11:00:00Z',
    });
    const history = [
      createTextMessage('user', 'Set a todo'),
      createTodosMessage([t1]),
      createTextMessage('assistant', 'Done'),
    ];
    setHistory(history);
    const result = ext.historyTransformer?.(
      history,
      {} as never,
    ) as ExtendedUIMessage[];
    expect(result).toHaveLength(3);
    // The second message (index 1) should have its data-todos part replaced with text
    const text = extractTextParts(result[1]!);
    expect(text).toContain('todos\n');
    expect(text).toContain('  - id: aaaa\n    description: Task A');
    expect(text).toContain('reminderTime: 2025-03-15T11:00:00Z');
    expect(
      text
        .split('\n')
        .slice(2)
        .every((line) => line.startsWith('  ')),
    ).toBe(true);
    expect(text).not.toContain('New todo added');
    expect(text).not.toContain('removed: |\n  - id: aaaa');
  });

  it.each([false, true])(
    'separates reminder records in history with a diff base: %s',
    (hasBase) => {
      const { deps } = createMockDeps();
      const ext = todosExt.create(deps);
      const todo = makeTodo({ id: 'aaaa', description: 'Task A' });
      const reminder = {
        id: 'reminder',
        role: 'user',
        parts: [
          createDataPart(TODOS_KEY, { todos: [todo], reminderTodoId: todo.id }),
        ],
      } as unknown as ExtendedUIMessage;
      const history = hasBase
        ? [createTodosMessage([todo]), reminder]
        : [reminder];

      const result = ext.historyTransformer?.(
        history,
        {} as never,
      ) as ExtendedUIMessage[];
      const renderedReminder = result.at(-1);
      if (!renderedReminder) throw new Error('Expected a rendered reminder');
      const text = extractTextParts(renderedReminder);
      expect(text.split('\n\n')).toEqual([
        hasBase
          ? '# todos-diff\nadded: []\nremoved: []\ndescriptionUpdated: []\ntitleUpdated: []\nreminderUpdated: []'
          : '# todos\n  - id: aaaa\n    description: Task A\n    reminderTime: null',
        '# todo-reminder\ntodoId: aaaa',
      ]);
    },
  );

  it('historyTransformer renders subsequent parts as diffs', () => {
    const { deps, setHistory } = createMockDeps();
    const ext = todosExt.create(deps);
    const t1 = makeTodo({ id: 'aaaa', description: 'Task A' });
    const t2 = makeTodo({
      id: 'bbbb',
      description: 'Task B',
      reminderTime: '2025-04-15T10:00:00Z',
    });
    const history = [
      createTextMessage('user', 'Start'),
      createTodosMessage([t1]),
      createTextMessage('assistant', 'Set'),
      createTodosMessage([t1, t2]),
      createTextMessage('assistant', 'Added B'),
      createTodosMessage([t2]),
      createTextMessage('assistant', 'Cleared A'),
    ];
    setHistory(history);
    const result = ext.historyTransformer?.(
      history,
      {} as never,
    ) as ExtendedUIMessage[];
    // Part 1 (index 1): full list
    const text1 = extractTextParts(result[1]!);
    expect(text1).toContain('todos\n');
    expect(text1).not.toContain('New todo added');
    // Part 2 (index 3): diff — added bbbb
    const text2 = extractTextParts(result[3]!);
    expect(text2).toContain('added: |\n  - id: bbbb');
    expect(text2).toContain('bbbb');
    expect(text2).toContain('reminderTime: 2025-04-15T10:00:00Z');
    expect(text2).not.toContain('todos\n');
    // Part 3 (index 5): diff — cleared aaaa
    const text3 = extractTextParts(result[5]!);
    expect(text3).toContain('removed: |\n  - id: aaaa');
    expect(text3).toContain('aaaa');
    expect(text3).not.toContain('todos\n');
  });

  it('getCheckpointCarry carries the last dropped todo list without reminder', async () => {
    const { deps } = createMockDeps();
    const ext = todosExt.create(deps);
    const t1 = makeTodo({ id: 'aaaa', description: 'Task A' });
    const t2 = makeTodo({ id: 'bbbb', description: 'Task B' });
    const dropped = [
      createTextMessage('user', 'Start'),
      createTodosMessage([t1]),
      createTextMessage('assistant', 'Set A'),
      createTodosMessage([t1, t2]),
    ];

    const carry = (await ext.getCheckpointCarry?.(dropped)) ?? [];

    expect(carry).toHaveLength(1);
    const part = carry[0] as unknown as { type: string; data: TodosDataUIPart };
    expect(part.type).toBe('data-todos');
    expect(part.data.todos.map((todo) => todo.id)).toEqual(['aaaa', 'bbbb']);
    expect(part.data.reminderTodoId).toBeUndefined();
  });

  it('getCheckpointCarry carries nothing when no todo parts were dropped', async () => {
    const { deps } = createMockDeps();
    const ext = todosExt.create(deps);
    const carry = await ext.getCheckpointCarry?.([
      createTextMessage('user', 'Start'),
    ]);
    expect(carry).toEqual([]);
  });

  it('historyTransformer renders the carried list as base and later parts as diffs', async () => {
    const { deps } = createMockDeps();
    const ext = todosExt.create(deps);
    const t1 = makeTodo({ id: 'aaaa', description: 'Task A' });
    const t2 = makeTodo({ id: 'bbbb', description: 'Task B' });
    const carry =
      (await ext.getCheckpointCarry?.([createTodosMessage([t1, t2])])) ?? [];
    const checkpoint = {
      id: 'checkpoint',
      role: 'user',
      parts: carry,
    } as unknown as ExtendedUIMessage;
    const msg = createTextMessage('user', 'After checkpoint');
    const todos = createTodosMessage([t2]);

    const result = ext.historyTransformer?.(
      [checkpoint, msg, todos],
      {} as never,
    ) as ExtendedUIMessage[];

    expect(result).toHaveLength(3);
    const baseText = extractTextParts(result[0]!);
    expect(baseText).toContain('todos\n');
    expect(baseText).toContain('aaaa');
    expect(baseText).toContain('bbbb');
    expect(result[1]).toBe(msg);
    const diffText = extractTextParts(result[2]!);
    expect(diffText).toContain('removed: |\n  - id: aaaa');
    expect(diffText).toContain('aaaa');
    expect(diffText).not.toContain('todos\n');
  });

  it('historyTransformer handles empty todos list in a data part', () => {
    const { deps, setHistory } = createMockDeps();
    const ext = todosExt.create(deps);
    const t1 = makeTodo({ id: 'aaaa', description: 'Task A' });

    const history = [
      createTodosMessage([t1]),
      createTextMessage('assistant', 'Set'),
      createTodosMessage([]), // cleared all
    ];
    setHistory(history);

    const result = ext.historyTransformer?.(
      history,
      {} as never,
    ) as ExtendedUIMessage[];

    // Part 0: full list with t1
    const text1 = extractTextParts(result[0]!);
    expect(text1).toContain('aaaa');
    // Part 2: diff — cleared t1
    const text2 = extractTextParts(result[2]!);
    expect(text2).toContain('removed: |\n  - id: aaaa');
    expect(text2).toContain('aaaa');
  });

  // -------------------------------------------------------------------------
  // dataPartTransformers (fallback)
  // -------------------------------------------------------------------------

  it('dataPartTransformers produces full list text for the todos key', () => {
    const { deps } = createMockDeps();
    const ext = todosExt.create(deps);
    const transformers = ext.dataPartTransformers;
    if (!transformers) throw new Error('No dataPartTransformers');
    const transformer = (data: unknown) =>
      createDataPartDispatcher(transformers).materialize(TODOS_KEY, data, 0);
    if (!transformer) throw new Error(`No transformer for ${TODOS_KEY}`);

    const t1 = makeTodo({ id: 'aaaa', description: 'Task A' });
    const result = transformer({ todos: [t1] } as TodosDataUIPart);
    expect(result).toHaveLength(1);
    expect(result[0]!.type).toBe('text');
    expect((result[0] as { text: string }).text).toContain('todos\n');
    expect((result[0] as { text: string }).text).toContain(
      '  - id: aaaa\n    description: Task A',
    );
  });

  it.each([
    { todos: [] },
    { todos: [makeTodo({ id: 'aaaa', description: 'Task A' })] },
  ])('separates fallback reminder records for $todos', ({ todos }) => {
    const { deps } = createMockDeps();
    const ext = todosExt.create(deps);
    const transformer = (data: unknown) =>
      createDataPartDispatcher(ext.dataPartTransformers ?? {}).materialize(
        TODOS_KEY,
        data,
        0,
      );
    if (!transformer) throw new Error(`No transformer for ${TODOS_KEY}`);

    const result = transformer({
      todos,
      reminderTodoId: 'aaaa',
    } as TodosDataUIPart);
    const text = result.map((part) => (part as { text: string }).text).join('');
    expect(text.trimEnd().split('\n\n')).toEqual([
      todos.length
        ? '# todos\n  - id: aaaa\n    description: Task A\n    reminderTime: null'
        : '# todos\n[]',
      '# todo-reminder\ntodoId: aaaa',
    ]);
  });

  it('dataPartTransformers handles empty todos list', () => {
    const { deps } = createMockDeps();
    const ext = todosExt.create(deps);
    const transformers = ext.dataPartTransformers;
    if (!transformers) throw new Error('No dataPartTransformers');
    const transformer = (data: unknown) =>
      createDataPartDispatcher(transformers).materialize(TODOS_KEY, data, 0);
    if (!transformer) throw new Error(`No transformer for ${TODOS_KEY}`);

    const result = transformer({ todos: [] } as TodosDataUIPart);
    expect(result).toHaveLength(1);
    expect((result[0] as { text: string }).text).toBe('# todos\n[]\n\n');
  });

  // -------------------------------------------------------------------------
  // introspect
  // -------------------------------------------------------------------------

  it('introspect returns todo count and todo entries', async () => {
    const { deps } = createMockDeps();
    const ext = todosExt.create(deps);
    await callTool(ext, 'createTodo', {
      description: 'Test todo',
    });
    const state = introspect(ext);
    expect(state.todoCount).toBe(1);
    const todos = state.todos as Array<Record<string, unknown>>;
    expect(todos).toHaveLength(1);
    expect(todos[0]!.id).toBeTypeOf('string');
    expect(todos[0]!.description).toBe('Test todo');
  });

  it('introspect returns empty state when no todos are active', () => {
    const { deps } = createMockDeps();
    const ext = todosExt.create(deps);
    const state = introspect(ext);
    expect(state.todoCount).toBe(0);
    expect(state.todos).toEqual([]);
  });

  it('introspect returns todos in insertion order', async () => {
    const { deps } = createMockDeps();
    const ext = todosExt.create(deps);
    const r1 = await callTool(ext, 'createTodo', {
      description: 'First',
    });
    await callTool(ext, 'createTodo', { description: 'Second' });
    await callTool(ext, 'createTodo', {
      description: 'After First',
      after: r1.id,
    });
    const state = introspect(ext);
    const todos = state.todos as Array<Record<string, unknown>>;
    expect(todos).toHaveLength(3);
    expect(todos[0]!.description).toBe('First');
    expect(todos[1]!.description).toBe('After First');
    expect(todos[2]!.description).toBe('Second');
  });

  // -------------------------------------------------------------------------
  // Shared todo list (admin API and session writes)
  // -------------------------------------------------------------------------

  async function latestTodosPart(
    ext: ReturnType<ExtensionFactory['create']>,
    history: ExtendedUIMessage[] = [],
  ): Promise<TodosDataUIPart | undefined> {
    const context = await ext.getProvisionalStepContext?.(history, {} as never);
    const part = context?.parts[0] as unknown as
      | { data: TodosDataUIPart }
      | undefined;
    return part?.data;
  }

  it('is available only while an extension is running', async () => {
    const { deps } = createMockDeps();
    const ext = todosExt.create(deps);
    expect(todoList.isAvailable()).toBe(false);
    await ext.onStart?.();
    expect(todoList.isAvailable()).toBe(true);
    await ext.onClose?.();
    expect(todoList.isAvailable()).toBe(false);
  });

  it('shows list writes to the model on its next step', async () => {
    const { deps } = createMockDeps();
    const ext = todosExt.create(deps);
    await ext.onStart?.();

    const { todo } = await todoList.create({
      description: 'Added by the operator',
      reminderTime: null,
    });
    const snapshot = await latestTodosPart(ext);
    expect(snapshot?.todos).toEqual([todo]);

    await todoList.update(todo.id, { description: 'Edited by the operator' });
    const history = [createTodosMessage(snapshot?.todos ?? [])];
    const edited = await latestTodosPart(ext, history);
    expect(edited?.todos).toEqual([
      { ...todo, description: 'Edited by the operator' },
    ]);

    const rendered = ext.historyTransformer?.(
      [...history, createTodosMessage(edited?.todos ?? [])],
      {} as never,
    ) as ExtendedUIMessage[];
    const diff = rendered.at(1);
    if (!diff) throw new Error('Expected a rendered todos diff');
    expect(extractTextParts(diff)).toBe(
      `# todos-diff\nadded: []\nremoved: []\ndescriptionUpdated: |\n  - id: ${yamlScalar(todo.id)}\n    description: Edited by the operator\n    reminderTime: null\ntitleUpdated: []\nreminderUpdated: []`,
    );
  });

  it('shows title-only edits to the model on its next step', async () => {
    const { deps } = createMockDeps();
    const ext = todosExt.create(deps);
    await ext.onStart?.();

    const { todo } = await todoList.create({
      title: 'Check the deploy',
      description: 'Check CLOUD-305 deploy for Ana',
      reminderTime: null,
    });
    const history = [createTodosMessage([todo])];
    expect(await latestTodosPart(ext, history)).toBeUndefined();

    await todoList.update(todo.id, { title: 'Deploy check' });
    const edited = await latestTodosPart(ext, history);
    expect(edited?.todos).toEqual([{ ...todo, title: 'Deploy check' }]);

    const rendered = ext.historyTransformer?.(
      [...history, createTodosMessage(edited?.todos ?? [])],
      {} as never,
    ) as ExtendedUIMessage[];
    const diff = rendered.at(1);
    if (!diff) throw new Error('Expected a rendered todos diff');
    expect(extractTextParts(diff)).toBe(
      `# todos-diff\nadded: []\nremoved: []\ndescriptionUpdated: []\ntitleUpdated: |\n  - id: ${yamlScalar(todo.id)}\n    description: Check CLOUD-305 deploy for Ana\n    title: Deploy check\n    reminderTime: null\nreminderUpdated: []`,
    );
  });

  it('quotes all-digit ids in diffs so they stay strings', async () => {
    const { deps } = createMockDeps();
    const ext = todosExt.create(deps);
    await ext.onStart?.();

    const digitOne = 27.5 / 36;
    const random = vi.spyOn(Math, 'random').mockReturnValue(digitOne);
    const { todo } = await todoList
      .create({ description: 'Numeric id', reminderTime: null })
      .finally(() => random.mockRestore());
    expect(todo.id).toBe('1111');
    const history = [createTodosMessage([todo])];

    await todoList.update(todo.id, { title: 'Numeric' });
    const edited = await latestTodosPart(ext, history);
    const rendered = ext.historyTransformer?.(
      [...history, createTodosMessage(edited?.todos ?? [])],
      {} as never,
    ) as ExtendedUIMessage[];
    const diff = rendered.at(1);
    if (!diff) throw new Error('Expected a rendered todos diff');
    expect(extractTextParts(diff)).toContain(
      'titleUpdated: |\n  - id: "1111"\n',
    );
  });

  it('treats untitled todos as unchanged until a title is set', async () => {
    const { deps } = createMockDeps();
    const ext = todosExt.create(deps);
    await ext.onStart?.();

    const { todo } = await todoList.create({
      description: 'Legacy todo',
      reminderTime: null,
    });
    const history = [createTodosMessage([{ ...todo }])];
    expect(await latestTodosPart(ext, history)).toBeUndefined();

    await todoList.update(todo.id, { title: 'Old task' });
    const titled = await latestTodosPart(ext, history);
    expect(titled?.todos).toEqual([{ ...todo, title: 'Old task' }]);

    const rendered = ext.historyTransformer?.(
      [...history, createTodosMessage(titled?.todos ?? [])],
      {} as never,
    ) as ExtendedUIMessage[];
    const diff = rendered.at(1);
    if (!diff) throw new Error('Expected a rendered todos diff');
    expect(extractTextParts(diff)).toContain(
      `titleUpdated: |\n  - id: ${yamlScalar(todo.id)}\n`,
    );
  });

  it('arms a reminder created through the list', async () => {
    const { deps, sendMessage } = createMockDeps();
    const ext = todosExt.create(deps);
    await ext.onStart?.();

    const { todo } = await todoList.create({
      description: 'Call back',
      reminderTime: '2025-03-15T10:00:05Z',
    });
    await vi.advanceTimersByTimeAsync(5_000);

    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));
    expect(sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        parts: [
          expect.objectContaining({
            data: expect.objectContaining({ reminderTodoId: todo.id }),
          }),
        ],
      }),
      SessionInboxUrgency.Default,
    );
    expect(todoList.getTodos()).toEqual([{ ...todo, reminderTime: null }]);
  });

  it('re-arms a model reminder moved through the list', async () => {
    const { deps, sendMessage } = createMockDeps();
    const ext = todosExt.create(deps);
    await ext.onStart?.();
    const created = await callTool(ext, 'createTodo', {
      description: 'Check deploy',
      reminderTime: '2025-03-15T10:00:05Z',
    });

    await todoList.update(created.id as string, {
      reminderTime: '2025-03-15T10:00:20Z',
    });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sendMessage).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(10_000);
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));
  });

  it('disarms reminders cleared or deleted through the list', async () => {
    const { deps, sendMessage } = createMockDeps();
    const ext = todosExt.create(deps);
    await ext.onStart?.();
    const cleared = await callTool(ext, 'createTodo', {
      description: 'Cleared reminder',
      reminderTime: '2025-03-15T10:00:05Z',
    });
    const deleted = await callTool(ext, 'createTodo', {
      description: 'Deleted todo',
      reminderTime: '2025-03-15T10:00:05Z',
    });

    await todoList.update(cleared.id as string, { reminderTime: null });
    await todoList.delete(deleted.id as string);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(sendMessage).not.toHaveBeenCalled();
    expect(todoList.getTodos()).toEqual([
      { id: cleared.id, description: 'Cleared reminder', reminderTime: null },
    ]);
  });

  it('serializes concurrent tool and list writes without losing any', async () => {
    const { deps } = createMockDeps();
    const ext = todosExt.create(deps);
    await ext.onStart?.();

    await Promise.all(
      Array.from({ length: 10 }, (_, index) => [
        callTool(ext, 'createTodo', { description: `Model ${index}` }),
        todoList.create({ description: `Admin ${index}`, reminderTime: null }),
      ]).flat(),
    );

    const todos = await todoList.list();
    expect(todos).toHaveLength(20);
    expect(new Set(todos.map((todo) => todo.id)).size).toBe(20);

    const reloaded = createTodoList();
    reloaded.bind(deps.getDataDir(true));
    expect(await reloaded.list()).toEqual(todos);
  });

  it('enforces the limit across concurrent tool and list writes', async () => {
    const { deps } = createMockDeps();
    const ext = todosExt.create(deps);
    await ext.onStart?.();
    for (let i = 0; i < 99; i++) {
      await todoList.create({ description: `Todo ${i}`, reminderTime: null });
    }

    const results = await Promise.allSettled([
      callTool(ext, 'createTodo', { description: 'Model' }),
      todoList.create({ description: 'Admin', reminderTime: null }),
    ]);

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const [rejected] = results.filter((r) => r.status === 'rejected');
    expect((rejected as PromiseRejectedResult).reason).toMatchObject({
      code: 'todo_limit_reached',
      message: expect.stringMatching(/maximum of 100/i),
    });
    expect(todoList.getTodos()).toHaveLength(100);
  });

  it('delivers a reminder once when a list write races its delivery', async () => {
    const { deps, sendMessage } = createMockDeps();
    const ext = todosExt.create(deps);
    await ext.onStart?.();
    const { todo } = await todoList.create({
      description: 'Racing reminder',
      reminderTime: '2025-03-15T10:00:01Z',
    });

    vi.advanceTimersByTime(1_000);
    await todoList.update(todo.id, { description: 'Edited while firing' });
    await vi.advanceTimersByTimeAsync(10_000);

    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));
    expect(todoList.getTodos()).toEqual([
      { id: todo.id, description: 'Edited while firing', reminderTime: null },
    ]);
  });
});
