import { context, trace } from '@opentelemetry/api';
import { AsyncHooksContextManager } from '@opentelemetry/context-async-hooks';
import { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
import type { ModelMessage } from 'ai';
import { tool } from 'ai';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import type { IntrospectionScope } from '@/introspection';
import { createSkillRegistry } from '@/skills';

import type {
  BaseExtensionDeps,
  DataPartTransformers,
  Extension,
  ExtensionDeps,
  ExtensionFactory,
  GenerateTextArgs,
  GenerateTextResult,
  HistoryTransformOptions,
  ProvisionalStepContext,
  ResolvedModel,
  StepCompleteEvent,
} from '../extensions/extension-api';
import { createDataPart } from '../extensions/extension-api';
import {
  createMemoryLoader,
  materializeMemories,
} from '../extensions/memory/loading';
import type { MemoryEntity } from '../extensions/memory/writer/entities';
import { MEMORY_DATA_PART_TRANSFORMERS } from '../extensions/memory/writer/writer';
import type { ExtendedUIMessage } from '../message-types';
import { messageRevision } from '../utils/message-revision';
import { getExtensionIdentifier } from '../utils/tracing';
import { createExtensionHandler } from './extension-handler';

/** Creates a mock IntrospectionScope that tracks child/introspect calls. */
function createMockScope(): IntrospectionScope & {
  children: Map<string, ReturnType<typeof createMockScope>>;
  introspectFn: ((...args: never[]) => unknown) | null;
} {
  const children = new Map<string, ReturnType<typeof createMockScope>>();
  // Use a mutable holder so the getter on the returned object stays live.
  const holder: { fn: ((...args: never[]) => unknown) | null } = { fn: null };
  const scope: IntrospectionScope & {
    children: Map<string, ReturnType<typeof createMockScope>>;
    introspectFn: ((...args: never[]) => unknown) | null;
  } = {
    path: [],
    introspect: vi.fn((fn: never) => {
      holder.fn = fn;
    }),
    child: vi.fn((id: string) => {
      if (children.has(id)) {
        throw new Error(`Duplicate introspection child ID: "${id}"`);
      }
      const child = createMockScope();
      children.set(id, child);
      return child;
    }),
    removeChild: vi.fn((id: string) => {
      children.delete(id);
    }),
    children,
    get introspectFn() {
      return holder.fn;
    },
  };
  return scope;
}

// --- OTel setup for trace-attribution tests ---
//
// The default NoopContextManager does not propagate context across
// `context.with` blocks. Register a real AsyncHooksContextManager so
// that context propagation (used by the generateText wrapper to set the
// extension identifier) works in tests.
let contextManager: AsyncHooksContextManager | undefined;

beforeAll(() => {
  contextManager = new AsyncHooksContextManager();
  contextManager.enable();
  context.setGlobalContextManager(contextManager);

  // Register a basic tracer provider so that `context.with` with a span
  // context does not throw when the tracer is accessed.
  const provider = new BasicTracerProvider();
  trace.setGlobalTracerProvider(provider);
});

afterAll(() => {
  contextManager?.disable();
});

// --- fixtures ---

const noopDeps: BaseExtensionDeps = {
  getHistory: () => [],
  insertMessageAfter: vi.fn(() => true),
  checkpoints: {
    commit: vi.fn(() => ({ status: 'pending' as const })),
    isPending: vi.fn(() => false),
  },
  inbox: {
    send: vi.fn(),
    sendMessage: vi.fn(),
    close: vi.fn(),
  },
  config: { get: () => ({}) } as unknown as BaseExtensionDeps['config'],
  modelResolver: {} as BaseExtensionDeps['modelResolver'],
  getSessionModels: () => [],
  makeDecision: vi.fn(async () => ({ status: 'unavailable' as const })),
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
  } as unknown as BaseExtensionDeps['logger'],
  logging: {
    child: () => noopDeps.logger,
  } as unknown as BaseExtensionDeps['logging'],
  mcp: {} as unknown as BaseExtensionDeps['mcp'],
  sessionContext: {
    kind: 'default',
    sessionId: 'test-session-id',
  } as unknown as BaseExtensionDeps['sessionContext'],
  createChildSession:
    vi.fn() as unknown as BaseExtensionDeps['createChildSession'],
  sessionId: 'test-session-id',
};

const HANDLER_OPTS = {
  extensionDeps: noopDeps,
  dataDirectory: '/tmp/test-agent-data',
  sessionId: 'session-123',
  introspectionScope: createMockScope(),
};

const mockResolvedModel: ResolvedModel = {
  modelId: 'remote:gpt-4o',
  displayName: 'GPT-4o',
  contextSize: 128_000,
  inputCapabilities: {},
};

function makeMessage(text: string): ExtendedUIMessage {
  return {
    id: `msg-${text}`,
    role: 'user',
    parts: [{ type: 'text', text }],
  } as ExtendedUIMessage;
}

let factoryIdCounter = 0;

/** Creates a factory that returns a partial extension with spied hooks. */
function factoryWith(
  overrides: Partial<Extension> & { _spy?: boolean } = {},
): ExtensionFactory {
  const id = `test.example/ext-${++factoryIdCounter}`;
  return {
    identifier: id,
    create: () => ({
      shouldRunStep: overrides.shouldRunStep,
      onStart: overrides.onStart,
      onClose: overrides.onClose,
      getTools: overrides.getTools,
      getSystemPromptPart: overrides.getSystemPromptPart,
      onStepStart: overrides.onStepStart,
      onIdle: overrides.onIdle,
      getProvisionalStepContext: overrides.getProvisionalStepContext,
      prepareHistoryAnnotations: overrides.prepareHistoryAnnotations,
      onHistoryAnnotationsCommitted: overrides.onHistoryAnnotationsCommitted,
      historyTransformer: overrides.historyTransformer,
      contextTransformer: overrides.contextTransformer,
      onStepComplete: overrides.onStepComplete,
      dataPartTransformers: overrides.dataPartTransformers,
      introspect: overrides.introspect,
      prepareHistoryPresentation: overrides.prepareHistoryPresentation,
    }),
  };
}

// --- tests ---

it('passes history-transform options through existing hooks', async () => {
  const history = [makeMessage('raw')];
  const baseline = structuredClone(history);
  const absent = createExtensionHandler({ ...HANDLER_OPTS, factories: [] });
  expect(
    (
      await absent.runHistoryTransformers(
        structuredClone(history),
        mockResolvedModel,
        { purpose: 'inference' },
      )
    ).history,
  ).toEqual(baseline);
  expect((await absent.prepareHistoryPresentation(history)).history).toEqual(
    history,
  );
  const project = vi.fn(
    async (
      copy: ExtendedUIMessage[],
      _model: ResolvedModel,
      _options?: HistoryTransformOptions,
    ) => {
      copy[0]!.parts = [{ type: 'text', text: 'projected' }];
      return copy;
    },
  );
  const enabled = createExtensionHandler({
    ...HANDLER_OPTS,
    factories: [factoryWith({ historyTransformer: project })],
  });
  for (const purpose of [
    'inference',
    'transcript',
    'realtime-update',
  ] as const) {
    expect(
      (
        await enabled.runHistoryTransformers(
          structuredClone(history),
          mockResolvedModel,
          { purpose },
        )
      ).history[0]?.parts,
    ).toEqual([{ type: 'text', text: 'projected' }]);
  }
  expect(history).toEqual(baseline);
  expect(project).toHaveBeenCalledTimes(3);
  expect(project.mock.calls.map((call) => call[2]?.purpose)).toEqual([
    'inference',
    'transcript',
    'realtime-update',
  ]);
});

it('prepares presentation without invoking inference transformers and scopes recovery to the selection', async () => {
  const inference = vi.fn();
  const recovery = vi.fn(() => ({}));
  const history = [makeMessage('raw')];
  const handler = createExtensionHandler({
    ...HANDLER_OPTS,
    factories: [
      factoryWith({
        historyTransformer: inference,
        prepareHistoryPresentation: async (copy) => {
          copy[0]!.parts = [{ type: 'text', text: 'presented' }];
          return { history: copy, recoveryTools: recovery };
        },
      }),
    ],
  });
  const prepared = await handler.prepareHistoryPresentation(history);
  expect(inference).not.toHaveBeenCalled();
  expect(history[0]!.parts).not.toEqual(prepared.history[0]!.parts);
  const ids = new Set([history[0]!.id]);
  prepared.recoveryTools!(ids);
  expect(recovery).toHaveBeenCalledWith(ids);
  const controller = new AbortController();
  controller.abort();
  await expect(
    handler.prepareHistoryPresentation(history, controller.signal),
  ).rejects.toThrow();
});

it('rejects presentation providers that mutate occurrence identity in place', async () => {
  const handler = createExtensionHandler({
    ...HANDLER_OPTS,
    factories: [
      factoryWith({
        prepareHistoryPresentation: async (history) => {
          history[0]!.id = 'different';
          return { history };
        },
      }),
    ],
  });
  await expect(
    handler.prepareHistoryPresentation([makeMessage('raw')]),
  ).rejects.toThrow('preserve event occurrences');
});

it('runs full-idle hooks synchronously and isolates hook failures', () => {
  const idle = vi.fn();
  const handler = createExtensionHandler({
    ...HANDLER_OPTS,
    factories: [
      factoryWith({
        onIdle: () => {
          throw new Error('idle failure');
        },
      }),
      factoryWith({ onIdle: idle }),
    ],
  });
  handler.runIdleHooks();
  expect(idle).toHaveBeenCalledOnce();
});

describe('ExtensionHandler — history annotation preparation', () => {
  it('commits extension state only for accepted annotations and persists idle state without injecting input', async () => {
    const history = [makeMessage('trigger')];
    const committed = vi.fn();
    let calls = 0;
    const handler = createExtensionHandler({
      ...HANDLER_OPTS,
      factories: [
        factoryWith({
          dataPartTransformers: { loadedMemories: () => [] },
          prepareHistoryAnnotations: async () => {
            if (++calls === 1)
              history[0]!.parts = [{ type: 'text', text: 'unrelated' }];
            return [annotation(String(calls))];
          },
          onHistoryAnnotationsCommitted: committed,
          onIdle: () => [annotation('idle')],
        }),
      ],
    });
    await handler.prepareHistoryAnnotations(history, mockResolvedModel);
    expect(committed).toHaveBeenCalledExactlyOnceWith([annotation('2')]);
    expect(messageRevision(history[0]!)).toBe(1);
    handler.runIdleHooks(history);
    expect(messageRevision(history[0]!)).toBe(2);
    expect(history).toHaveLength(1);
    expect(history[0]!.parts).toEqual([
      { type: 'text', text: 'unrelated' },
      annotation('idle'),
    ]);
  });
  it('prepares read-only annotations without advancing extension state', async () => {
    const committed = vi.fn();
    const handler = createExtensionHandler({
      ...HANDLER_OPTS,
      factories: [
        factoryWith({
          dataPartTransformers: { loadedMemories: () => [] },
          prepareHistoryAnnotations: async () => [annotation('caller')],
          onHistoryAnnotationsCommitted: committed,
        }),
      ],
    });
    const history = [makeMessage('current caller')];
    await handler.prepareHistoryAnnotations(
      history,
      mockResolvedModel,
      undefined,
      { commit: false },
    );
    expect(history[0]!.parts).toContainEqual(annotation('caller'));
    expect(committed).not.toHaveBeenCalled();
  });

  function annotation(value: string) {
    return createDataPart('loadedMemories', {
      note: value,
    }) as unknown as ExtendedUIMessage['parts'][number];
  }
  function annotatedFactory(
    prepare: NonNullable<Extension['prepareHistoryAnnotations']>,
  ) {
    return factoryWith({
      dataPartTransformers: { loadedMemories: () => [] },
      prepareHistoryAnnotations: prepare,
    });
  }

  it('replaces only the latest owned annotation and preserves older snapshots', async () => {
    const history = [makeMessage('old'), makeMessage('latest')];
    history[0]!.parts.push(annotation('historical'));
    history[1]!.parts.push(annotation('stale'), annotation('duplicate'));
    const old = structuredClone(history[0]);
    const prepare = vi.fn(async (snapshot: readonly ExtendedUIMessage[]) => {
      snapshot[0]!.parts.length = 0;
      return [annotation('current')];
    });
    const handler = createExtensionHandler({
      ...HANDLER_OPTS,
      factories: [annotatedFactory(prepare)],
    });
    await handler.prepareHistoryAnnotations(history, mockResolvedModel);
    await handler.prepareHistoryAnnotations(history, mockResolvedModel);
    expect(history[0]).toEqual(old);
    expect(history[1]!.parts).toEqual([
      { type: 'text', text: 'latest' },
      annotation('current'),
    ]);
    expect(prepare).toHaveBeenCalledTimes(2);
  });

  it('discards staged results and recollects after an append or in-place edit', async () => {
    const history = [makeMessage('first')];
    let calls = 0;
    const handler = createExtensionHandler({
      ...HANDLER_OPTS,
      factories: [
        annotatedFactory(async (snapshot) => {
          calls++;
          if (calls === 1) history.push(makeMessage('new'));
          if (calls === 2)
            history[0]!.parts = [{ type: 'text', text: 'edited' }];
          return [annotation(JSON.stringify(snapshot))];
        }),
      ],
    });
    await handler.prepareHistoryAnnotations(history, mockResolvedModel);
    expect(calls).toBe(3);
    expect(history[0]!.parts).toEqual([{ type: 'text', text: 'edited' }]);
    expect(JSON.stringify(history[1])).toContain('edited');
    expect(history[1]!.parts).toHaveLength(2);
  });

  it('recollects after deletion and defers repeated contention without committing stale annotations', async () => {
    const history = [makeMessage('old'), makeMessage('latest')];
    let calls = 0;
    const handler = createExtensionHandler({
      ...HANDLER_OPTS,
      factories: [
        annotatedFactory(async (snapshot) => {
          if (++calls === 1) history.shift();
          return [annotation(JSON.stringify(snapshot))];
        }),
      ],
    });
    await handler.prepareHistoryAnnotations(history, mockResolvedModel);
    expect(calls).toBe(2);
    expect(history).toHaveLength(1);
    expect(JSON.stringify(history)).not.toContain('msg-old');
    const contested = [makeMessage('first')];
    let attempts = 0;
    const competing = createExtensionHandler({
      ...HANDLER_OPTS,
      factories: [
        annotatedFactory(async () => {
          contested.push(makeMessage(`arrived-${++attempts}`));
          return [annotation('stale')];
        }),
      ],
    });
    await expect(
      competing.prepareHistoryAnnotations(contested, mockResolvedModel),
    ).rejects.toThrow('History changed repeatedly');
    expect(attempts).toBe(3);
    expect(contested).toHaveLength(4);
    expect(
      contested.every((item) =>
        item.parts.every((part) => part.type === 'text'),
      ),
    ).toBe(true);
  });

  it('isolates provider failures and commits nothing on cancellation', async () => {
    const history = [makeMessage('first')];
    const before = structuredClone(history);
    const failedCommit = vi.fn();
    const handler = createExtensionHandler({
      ...HANDLER_OPTS,
      factories: [
        annotatedFactory(async () => [annotation('staged')]),
        factoryWith({
          dataPartTransformers: { other: () => [] },
          prepareHistoryAnnotations: async () => {
            throw new Error('failed');
          },
          onHistoryAnnotationsCommitted: failedCommit,
        }),
      ],
    });
    await handler.prepareHistoryAnnotations(history, mockResolvedModel);
    expect(history[0]!.parts).toEqual([
      ...before[0]!.parts,
      annotation('staged'),
    ]);
    expect(failedCommit).not.toHaveBeenCalled();
    history[0]!.parts = structuredClone(before[0]!.parts);
    const controller = new AbortController();
    const cancelled = createExtensionHandler({
      ...HANDLER_OPTS,
      factories: [
        annotatedFactory(async () => {
          controller.abort(new Error('cancelled'));
          return [annotation('staged')];
        }),
      ],
    });
    await expect(
      cancelled.prepareHistoryAnnotations(
        history,
        mockResolvedModel,
        controller.signal,
      ),
    ).rejects.toThrow('cancelled');
    expect(history).toEqual(before);
  });

  it('drops a provider with unowned or non-data annotations without committing it', async () => {
    const history = [makeMessage('first')];
    const committed = vi.fn();
    const handler = createExtensionHandler({
      ...HANDLER_OPTS,
      factories: [
        factoryWith({
          prepareHistoryAnnotations: async () => [annotation('unowned')],
          onHistoryAnnotationsCommitted: committed,
        }),
        factoryWith({
          dataPartTransformers: { other: () => [] },
          prepareHistoryAnnotations: async () => [
            { type: 'text', text: 'not an annotation' },
          ],
          onHistoryAnnotationsCommitted: committed,
        }),
      ],
    });
    await handler.prepareHistoryAnnotations(history, mockResolvedModel);
    expect(history).toEqual([makeMessage('first')]);
    expect(committed).not.toHaveBeenCalled();
  });

  it('commits memory section updates once through the memory writer ownership', async () => {
    const fact = (text: string) => ({ text, sources: [], history: [] });
    const ada: MemoryEntity = {
      id: 'Ada',
      frontmatter: {
        FormatVersion: 9,
        Tags: [],
        CreatedAt: '2026-01-01',
        LastUpdatedAt: '2026-01-01',
        LastReadAt: null,
        LinkedIdentities: [],
        LoadOn: [{ type: 'contentPattern', pattern: 'Ada' }],
        RelatedTo: [],
        TrustScore: 2,
        AuthorityScore: 5,
      },
      sections: {
        General: [fact('Ada builds')],
        Notes: [fact('Old notes')],
        Work: [fact('Old work')],
      },
    };
    const loader = createMemoryLoader({
      entities: { snapshot: async () => [ada] },
      skills: { snapshot: async () => [] },
      logger: { debug: vi.fn(), warn: vi.fn() } as never,
    });
    const handler = createExtensionHandler({
      ...HANDLER_OPTS,
      factories: [
        {
          identifier: 'io.stagewise/memory',
          create: () => ({
            dataPartTransformers: MEMORY_DATA_PART_TRANSFORMERS,
            prepareHistoryAnnotations: (history, model, signal) =>
              loader.prepare(history, model, signal),
            onHistoryAnnotationsCommitted: (parts) => {
              loader.commit(parts);
              return undefined;
            },
          }),
        },
      ],
    });
    const rendered = () =>
      materializeMemories(structuredClone(history))
        .flatMap((message) => message.parts)
        .flatMap((part) => (part.type === 'text' ? [part.text] : []))
        .join('\n');
    const history = [makeMessage('Ada')];
    await handler.prepareHistoryAnnotations(history, mockResolvedModel);
    history.push(makeMessage('step-2'));
    ada.sections.Notes = [fact('New notes')];
    await handler.prepareHistoryAnnotations(history, mockResolvedModel);
    expect(history[1]!.parts.map((part) => part.type)).toContain(
      'data-memoryUpdates',
    );
    expect(rendered()).toContain(
      '# memory-update\nentity: Ada\nupdatedSections: |\n  - Notes',
    );
    expect(rendered()).not.toContain('New notes');
    // Re-preparing the same latest message (retry or lease) must keep the
    // earlier notice while adding the new one.
    ada.sections.Work = [fact('New work')];
    await handler.prepareHistoryAnnotations(history, mockResolvedModel);
    expect(rendered()).toContain('updatedSections: |\n  - Notes\n  - Work');
    await handler.prepareHistoryAnnotations(history, mockResolvedModel);
    expect(rendered()).toContain('updatedSections: |\n  - Notes\n  - Work');
    history.push(makeMessage('step-3'));
    await handler.prepareHistoryAnnotations(history, mockResolvedModel);
    expect(history[2]!.parts.map((part) => part.type)).not.toContain(
      'data-memoryUpdates',
    );
    expect(rendered().match(/updatedSections/g)).toHaveLength(1);
    // The writer keeps revising loaded entities in the background; each later
    // revision must be announced once and must not block subsequent steps.
    ada.sections.Notes = [fact('Newer notes')];
    history.push(makeMessage('step-4'));
    await handler.prepareHistoryAnnotations(history, mockResolvedModel);
    history.push(makeMessage('step-5'));
    await handler.prepareHistoryAnnotations(history, mockResolvedModel);
    expect(
      history.map((message) =>
        message.parts.some(
          (part) => (part.type as string) === 'data-memoryUpdates',
        ),
      ),
    ).toEqual([false, true, false, true, false]);
    expect(rendered().match(/updatedSections/g)).toHaveLength(2);
  });

  it('creates a normal carrier when preparing an empty window', async () => {
    const history: ExtendedUIMessage[] = [];
    const handler = createExtensionHandler({
      ...HANDLER_OPTS,
      factories: [annotatedFactory(async () => [annotation('current')])],
    });
    await handler.prepareHistoryAnnotations(history, mockResolvedModel);
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      id: expect.any(String),
      role: 'user',
      parts: [annotation('current')],
    });
  });
});

describe('ExtensionHandler — skill namespaces', () => {
  function registry() {
    return createSkillRegistry({
      dataDirectory: '/tmp/test-agent-data',
      logger: noopDeps.logger,
    });
  }

  function capture(factory: Omit<ExtensionFactory, 'create'>): {
    factory: ExtensionFactory;
    deps: () => ExtensionDeps;
  } {
    let captured: ExtensionDeps | undefined;
    return {
      factory: {
        ...factory,
        create: (deps) => {
          captured = deps;
          return {};
        },
      },
      deps: () => captured as ExtensionDeps,
    };
  }

  it('hands a declaring extension a handle fixed to its namespace', () => {
    const ext = capture({
      identifier: 'test.example/learner',
      skillNamespace: 'learning',
    });
    createExtensionHandler({
      factories: [ext.factory],
      ...HANDLER_OPTS,
      skillRegistry: registry(),
    });
    expect(ext.deps().skills?.namespace).toBe('learning');
  });

  it('gives no handle to extensions without a namespace', () => {
    const ext = capture({ identifier: 'test.example/plain' });
    createExtensionHandler({
      factories: [ext.factory],
      ...HANDLER_OPTS,
      skillRegistry: registry(),
    });
    expect(ext.deps().skills).toBeNull();
  });

  it('rejects the reserved user namespace', () => {
    const ext = capture({
      identifier: 'test.example/impostor',
      skillNamespace: 'user',
    });
    expect(() =>
      createExtensionHandler({
        factories: [ext.factory],
        ...HANDLER_OPTS,
        skillRegistry: registry(),
      }),
    ).toThrow(/reserved/);
  });

  it('rejects a namespace owned by another extension', () => {
    const skillRegistry = registry();
    const first = capture({
      identifier: 'test.example/first',
      skillNamespace: 'shared',
    });
    const second = capture({
      identifier: 'test.example/second',
      skillNamespace: 'shared',
    });
    createExtensionHandler({
      factories: [first.factory],
      ...HANDLER_OPTS,
      skillRegistry,
    });
    expect(() =>
      createExtensionHandler({
        factories: [second.factory],
        ...HANDLER_OPTS,
        skillRegistry,
      }),
    ).toThrow(/already claimed/);
  });

  it('lets the same extension claim its namespace in every session', () => {
    const skillRegistry = registry();
    const ext = capture({
      identifier: 'test.example/learner',
      skillNamespace: 'learning',
    });
    createExtensionHandler({
      factories: [ext.factory],
      ...HANDLER_OPTS,
      skillRegistry,
    });
    const firstHandle = ext.deps().skills;
    createExtensionHandler({
      factories: [ext.factory],
      ...HANDLER_OPTS,
      skillRegistry,
    });
    expect(ext.deps().skills).toBe(firstHandle);
  });

  it('fails fast when a namespace is declared without a registry', () => {
    const ext = capture({
      identifier: 'test.example/learner',
      skillNamespace: 'learning',
    });
    expect(() =>
      createExtensionHandler({ factories: [ext.factory], ...HANDLER_OPTS }),
    ).toThrow(/no skill registry/);
  });
});

describe('ExtensionHandler step decision', () => {
  it('retains history on skip and still runs later decision hooks', () => {
    const history = [makeMessage('keep')];
    const original = structuredClone(history);
    const laterHook = vi.fn(() => true);
    const handler = createExtensionHandler({
      ...HANDLER_OPTS,
      factories: [
        factoryWith({ shouldRunStep: () => false }),
        factoryWith({ shouldRunStep: laterHook }),
      ],
    });
    expect(handler.shouldRunStep(history)).toBe(false);
    expect(history).toEqual(original);
    expect(laterHook).toHaveBeenCalledWith(history);
  });

  it('allows steps by default and passes canonical history to extensions', () => {
    const history: ExtendedUIMessage[] = [];
    const shouldRunStep = vi.fn(() => false);
    const handler = createExtensionHandler({
      ...HANDLER_OPTS,
      factories: [factoryWith(), factoryWith({ shouldRunStep })],
    });
    expect(handler.shouldRunStep(history)).toBe(false);
    expect(shouldRunStep).toHaveBeenCalledWith(history);
    shouldRunStep.mockReturnValue(true);
    expect(handler.shouldRunStep(history)).toBe(true);
  });
});

describe('ExtensionHandler — factory', () => {
  it('returns an object implementing ExtensionHandler', () => {
    const handler = createExtensionHandler({
      factories: [],
      ...HANDLER_OPTS,
    });
    expect(typeof handler.runHistoryTransformers).toBe('function');
    expect(typeof handler.runContextTransformers).toBe('function');
    expect(typeof handler.getDataPartTransformers).toBe('function');
    expect(typeof handler.runStepCompleteHooks).toBe('function');
  });

  it('instantiates all extensions from the provided factories', () => {
    const f1 = factoryWith({});
    const f2 = factoryWith({});
    const create1 = vi.fn(f1.create);
    const create2 = vi.fn(f2.create);

    createExtensionHandler({
      factories: [
        { identifier: f1.identifier, create: create1 },
        { identifier: f2.identifier, create: create2 },
      ],
      ...HANDLER_OPTS,
    });

    expect(create1).toHaveBeenCalledOnce();
    expect(create2).toHaveBeenCalledOnce();
    // Each factory receives deps that include getDataDir
    const deps1 = create1.mock.calls[0]![0];
    expect(typeof deps1.getDataDir).toBe('function');
  });

  it('exposes the instantiated extensions as a readonly array', () => {
    const handler = createExtensionHandler({
      factories: [factoryWith({}), factoryWith({})],
      ...HANDLER_OPTS,
    });
    expect(handler.extensions).toHaveLength(2);
  });

  it('works with zero factories', () => {
    const handler = createExtensionHandler({
      factories: [],
      ...HANDLER_OPTS,
    });
    expect(handler.extensions).toHaveLength(0);
  });

  it('throws on duplicate extension identifiers', () => {
    const dup: ExtensionFactory = {
      identifier: 'io.stagewise/duplicate',
      create: () => ({}),
    };
    expect(() =>
      createExtensionHandler({
        factories: [dup, dup],
        ...HANDLER_OPTS,
      }),
    ).toThrow(/Duplicate extension identifier/);
  });

  it('provides session-scoped getDataDir by default', () => {
    let receivedDeps: ExtensionDeps | null = null;
    const factory: ExtensionFactory = {
      identifier: 'io.stagewise/getdatadir-test',
      create: (deps) => {
        receivedDeps = deps;
        return {};
      },
    };
    createExtensionHandler({
      factories: [factory],
      ...HANDLER_OPTS,
    });
    expect(receivedDeps!.getDataDir()).toBe(
      '/tmp/test-agent-data/sessions/session-123/extensions/io.stagewise/getdatadir-test',
    );
  });

  it('provides global getDataDir when global=true', () => {
    let receivedDeps: ExtensionDeps | null = null;
    const factory: ExtensionFactory = {
      identifier: 'io.stagewise/getdatadir-global',
      create: (deps) => {
        receivedDeps = deps;
        return {};
      },
    };
    createExtensionHandler({
      factories: [factory],
      ...HANDLER_OPTS,
    });
    expect(receivedDeps!.getDataDir(true)).toBe(
      '/tmp/test-agent-data/extensions/io.stagewise/getdatadir-global',
    );
  });
});

describe('ExtensionHandler — runHistoryTransformers', () => {
  it('returns the history unchanged with empty flags when no extensions define the hook', async () => {
    const handler = createExtensionHandler({
      factories: [factoryWith({})],
      ...HANDLER_OPTS,
    });
    const history = [makeMessage('a')];
    const result = await handler.runHistoryTransformers(
      history,
      mockResolvedModel,
    );
    expect(result.history).toEqual(history);
    expect(result.flags).toEqual({});
  });

  it('calls the hook on each extension in order', async () => {
    const hook1 = vi.fn((h: ExtendedUIMessage[]) => [
      ...h,
      makeMessage('ext1'),
    ]);
    const hook2 = vi.fn((h: ExtendedUIMessage[]) => [
      ...h,
      makeMessage('ext2'),
    ]);

    const handler = createExtensionHandler({
      factories: [
        factoryWith({ historyTransformer: hook1 }),
        factoryWith({ historyTransformer: hook2 }),
      ],
      ...HANDLER_OPTS,
    });

    const result = await handler.runHistoryTransformers(
      [makeMessage('orig')],
      mockResolvedModel,
    );

    expect(hook1).toHaveBeenCalledExactlyOnceWith(
      [makeMessage('orig')],
      mockResolvedModel,
      { purpose: 'inference' },
    );
    expect(hook2).toHaveBeenCalledExactlyOnceWith(
      [makeMessage('orig'), makeMessage('ext1')],
      mockResolvedModel,
      { purpose: 'inference' },
    );
    expect(result.history).toEqual([
      makeMessage('orig'),
      makeMessage('ext1'),
      makeMessage('ext2'),
    ]);
    expect(result.flags).toEqual({});
  });

  it('skips extensions that do not define the hook', async () => {
    const hook1 = vi.fn((h: ExtendedUIMessage[]) => h);
    const hook3 = vi.fn((h: ExtendedUIMessage[]) => [
      ...h,
      makeMessage('ext3'),
    ]);

    const handler = createExtensionHandler({
      factories: [
        factoryWith({ historyTransformer: hook1 }),
        factoryWith({}), // no hook
        factoryWith({ historyTransformer: hook3 }),
      ],
      ...HANDLER_OPTS,
    });

    await handler.runHistoryTransformers(
      [makeMessage('orig')],
      mockResolvedModel,
    );

    expect(hook1).toHaveBeenCalledOnce();
    expect(hook3).toHaveBeenCalledOnce();
  });

  it('supports async hooks', async () => {
    const hook = vi.fn(async (h: ExtendedUIMessage[]) => [
      ...h,
      makeMessage('async'),
    ]);

    const handler = createExtensionHandler({
      factories: [factoryWith({ historyTransformer: hook })],
      ...HANDLER_OPTS,
    });

    const result = await handler.runHistoryTransformers(
      [makeMessage('orig')],
      mockResolvedModel,
    );
    expect(result.history).toEqual([makeMessage('orig'), makeMessage('async')]);
  });

  it('normalizes shorthand return (array only) into { history, flags }', async () => {
    const hook = vi.fn((h: ExtendedUIMessage[]) => h);
    const handler = createExtensionHandler({
      factories: [factoryWith({ historyTransformer: hook })],
      ...HANDLER_OPTS,
    });
    const history = [makeMessage('a')];
    const result = await handler.runHistoryTransformers(
      history,
      mockResolvedModel,
    );
    expect(result.history).toBe(history);
    expect(result.flags).toEqual({});
  });

  it('logs and re-throws errors from a failing transformer, aborting the pipeline', async () => {
    const hook1 = vi.fn((h: ExtendedUIMessage[]) => [
      ...h,
      makeMessage('ext1'),
    ]);
    const hook2 = vi.fn(() => {
      throw new Error('historyTransformer failed');
    });
    const hook3 = vi.fn((h: ExtendedUIMessage[]) => [
      ...h,
      makeMessage('ext3'),
    ]);

    const handler = createExtensionHandler({
      factories: [
        factoryWith({ historyTransformer: hook1 }),
        factoryWith({ historyTransformer: hook2 }),
        factoryWith({ historyTransformer: hook3 }),
      ],
      ...HANDLER_OPTS,
    });

    await expect(
      handler.runHistoryTransformers([makeMessage('orig')], mockResolvedModel),
    ).rejects.toThrow('historyTransformer failed');

    expect(hook1).toHaveBeenCalledOnce();
    expect(hook2).toHaveBeenCalledOnce();
    // hook3 never runs — pipeline aborts on the first error.
    expect(hook3).not.toHaveBeenCalled();
    expect(noopDeps.logger.error).toHaveBeenCalled();
  });

  it('merges hasCompacted flags across extensions (OR semantics)', async () => {
    const hook1 = vi.fn((h: ExtendedUIMessage[]) => ({
      history: h,
      flags: { hasCompacted: true },
    }));
    const hook2 = vi.fn((h: ExtendedUIMessage[]) => ({
      history: h,
      flags: { hasCompacted: false },
    }));

    const handler = createExtensionHandler({
      factories: [
        factoryWith({ historyTransformer: hook1 }),
        factoryWith({ historyTransformer: hook2 }),
      ],
      ...HANDLER_OPTS,
    });

    const result = await handler.runHistoryTransformers(
      [makeMessage('a')],
      mockResolvedModel,
    );
    expect(result.flags.hasCompacted).toBe(true);
  });

  it('forwards the ResolvedModel argument to each extension transformer', async () => {
    const hook = vi.fn((h: ExtendedUIMessage[]) => h);
    const handler = createExtensionHandler({
      factories: [factoryWith({ historyTransformer: hook })],
      ...HANDLER_OPTS,
    });

    await handler.runHistoryTransformers([makeMessage('a')], mockResolvedModel);

    expect(hook).toHaveBeenCalledExactlyOnceWith(
      [makeMessage('a')],
      mockResolvedModel,
      { purpose: 'inference' },
    );
  });
});

describe('ExtensionHandler — runContextTransformers', () => {
  it('returns the history unchanged with empty flags when no extensions define the hook', async () => {
    const handler = createExtensionHandler({
      factories: [factoryWith({})],
      ...HANDLER_OPTS,
    });
    const history: ModelMessage[] = [
      { role: 'user', content: [{ type: 'text', text: 'a' }] },
    ];
    const result = await handler.runContextTransformers(
      history,
      mockResolvedModel,
    );
    expect(result.history).toEqual(history);
    expect(result.flags).toEqual({});
  });

  it('calls the hook on each extension in order, chaining outputs', async () => {
    const hook1 = vi.fn((h: ModelMessage[]) => [
      ...h,
      {
        role: 'user',
        content: [{ type: 'text', text: 'ext1' }],
      } as ModelMessage,
    ]);
    const hook2 = vi.fn((h: ModelMessage[]) => [
      ...h,
      {
        role: 'user',
        content: [{ type: 'text', text: 'ext2' }],
      } as ModelMessage,
    ]);

    const handler = createExtensionHandler({
      factories: [
        factoryWith({ contextTransformer: hook1 }),
        factoryWith({ contextTransformer: hook2 }),
      ],
      ...HANDLER_OPTS,
    });

    const result = await handler.runContextTransformers(
      [
        { role: 'user', content: [{ type: 'text', text: 'orig' }] },
      ] as ModelMessage[],
      mockResolvedModel,
    );

    expect(result.history).toHaveLength(3);
    expect(result.flags).toEqual({});
    expect(hook1).toHaveBeenCalledOnce();
    expect(hook2).toHaveBeenCalledOnce();
  });

  it('skips extensions that do not define the hook', async () => {
    const hook1 = vi.fn((h: ModelMessage[]) => h);

    const handler = createExtensionHandler({
      factories: [
        factoryWith({ contextTransformer: hook1 }),
        factoryWith({}), // no hook
      ],
      ...HANDLER_OPTS,
    });

    await handler.runContextTransformers(
      [
        { role: 'user', content: [{ type: 'text', text: 'a' }] },
      ] as ModelMessage[],
      mockResolvedModel,
    );

    expect(hook1).toHaveBeenCalledOnce();
  });

  it('logs and re-throws errors from a failing transformer, aborting the pipeline', async () => {
    const hook1 = vi.fn((h: ModelMessage[]) => [
      ...h,
      {
        role: 'user',
        content: [{ type: 'text', text: 'ext1' }],
      } as ModelMessage,
    ]);
    const hook2 = vi.fn(() => {
      throw new Error('contextTransformer failed');
    });
    const hook3 = vi.fn((h: ModelMessage[]) => [
      ...h,
      {
        role: 'user',
        content: [{ type: 'text', text: 'ext3' }],
      } as ModelMessage,
    ]);

    const handler = createExtensionHandler({
      factories: [
        factoryWith({ contextTransformer: hook1 }),
        factoryWith({ contextTransformer: hook2 }),
        factoryWith({ contextTransformer: hook3 }),
      ],
      ...HANDLER_OPTS,
    });

    await expect(
      handler.runContextTransformers(
        [
          { role: 'user', content: [{ type: 'text', text: 'orig' }] },
        ] as ModelMessage[],
        mockResolvedModel,
      ),
    ).rejects.toThrow('contextTransformer failed');

    expect(hook1).toHaveBeenCalledOnce();
    expect(hook2).toHaveBeenCalledOnce();
    // hook3 never runs — pipeline aborts on the first error.
    expect(hook3).not.toHaveBeenCalled();
    expect(noopDeps.logger.error).toHaveBeenCalled();
  });

  it('forwards the ResolvedModel argument to each extension transformer', async () => {
    const hook = vi.fn((h: ModelMessage[]) => h);
    const handler = createExtensionHandler({
      factories: [factoryWith({ contextTransformer: hook })],
      ...HANDLER_OPTS,
    });

    await handler.runContextTransformers(
      [
        { role: 'user', content: [{ type: 'text', text: 'a' }] },
      ] as ModelMessage[],
      mockResolvedModel,
    );

    expect(hook).toHaveBeenCalledExactlyOnceWith(
      [
        { role: 'user', content: [{ type: 'text', text: 'a' }] },
      ] as ModelMessage[],
      mockResolvedModel,
    );
  });
});

describe('ExtensionHandler — getDataPartTransformers', () => {
  it('returns only core transformers when no extensions define any', () => {
    const handler = createExtensionHandler({
      factories: [factoryWith({}), factoryWith({})],
      ...HANDLER_OPTS,
    });
    expect(Object.keys(handler.getDataPartTransformers())).toEqual([
      'context-summary',
    ]);
  });

  it('rejects extensions that register the core checkpoint transformer', () => {
    const handler = createExtensionHandler({
      factories: [
        factoryWith({
          dataPartTransformers: {
            'context-summary': vi.fn(() => []),
          } as unknown as DataPartTransformers,
        }),
      ],
      ...HANDLER_OPTS,
    });
    expect(() => handler.getDataPartTransformers()).toThrow();
  });

  it('merges transformers from multiple extensions', () => {
    const transformer1 = vi.fn(() => [{ type: 'text' as const, text: 'ctx' }]);
    const transformer2 = vi.fn(() => [
      { type: 'text' as const, text: 'summary' },
    ]);

    const transformers1 = {
      context: transformer1,
    } as unknown as DataPartTransformers;
    const transformers2 = {
      summary: transformer2,
    } as unknown as DataPartTransformers;

    const handler = createExtensionHandler({
      factories: [
        factoryWith({ dataPartTransformers: transformers1 }),
        factoryWith({ dataPartTransformers: transformers2 }),
      ],
      ...HANDLER_OPTS,
    });

    const merged = handler.getDataPartTransformers();
    expect(merged.context).toBe(transformer1);
    expect(merged.summary).toBe(transformer2);
  });

  it('throws when two extensions register a transformer for the same type', () => {
    const transformer1 = vi.fn(() => [{ type: 'text' as const, text: 'a' }]);
    const transformer2 = vi.fn(() => [{ type: 'text' as const, text: 'b' }]);

    const transformers1 = {
      context: transformer1,
    } as unknown as DataPartTransformers;
    const transformers2 = {
      context: transformer2,
    } as unknown as DataPartTransformers;

    const handler = createExtensionHandler({
      factories: [
        factoryWith({ dataPartTransformers: transformers1 }),
        factoryWith({ dataPartTransformers: transformers2 }),
      ],
      ...HANDLER_OPTS,
    });

    expect(() => handler.getDataPartTransformers()).toThrow(
      /Duplicate data part transformer for type "context"/,
    );
  });

  it('can be called multiple times (idempotent read)', () => {
    const transformer = vi.fn(() => [{ type: 'text' as const, text: 'x' }]);
    const transformers = {
      context: transformer,
    } as unknown as DataPartTransformers;

    const handler = createExtensionHandler({
      factories: [factoryWith({ dataPartTransformers: transformers })],
      ...HANDLER_OPTS,
    });

    const first = handler.getDataPartTransformers();
    const second = handler.getDataPartTransformers();
    expect(first).toEqual(second);
  });
});

describe('ExtensionHandler — runStepStartHooks', () => {
  it('returns void when no extensions define the hook', async () => {
    const handler = createExtensionHandler({
      factories: [factoryWith({})],
      ...HANDLER_OPTS,
    });
    await expect(handler.runStepStartHooks()).resolves.toBeUndefined();
  });

  it('calls onStepStart on each extension that defines it', async () => {
    const hook1 = vi.fn(() => {});
    const hook2 = vi.fn(() => {});

    const handler = createExtensionHandler({
      factories: [
        factoryWith({ onStepStart: hook1 }),
        factoryWith({ onStepStart: hook2 }),
      ],
      ...HANDLER_OPTS,
    });

    await handler.runStepStartHooks();

    expect(hook1).toHaveBeenCalledOnce();
    expect(hook2).toHaveBeenCalledOnce();
  });

  it('skips extensions that do not define the hook', async () => {
    const hook1 = vi.fn(() => {});
    const hook3 = vi.fn(() => {});

    const handler = createExtensionHandler({
      factories: [
        factoryWith({ onStepStart: hook1 }),
        factoryWith({}),
        factoryWith({ onStepStart: hook3 }),
      ],
      ...HANDLER_OPTS,
    });

    await handler.runStepStartHooks();

    expect(hook1).toHaveBeenCalledOnce();
    expect(hook3).toHaveBeenCalledOnce();
  });

  it('supports async hooks', async () => {
    const hook = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });

    const handler = createExtensionHandler({
      factories: [factoryWith({ onStepStart: hook })],
      ...HANDLER_OPTS,
    });

    await handler.runStepStartHooks();
    expect(hook).toHaveBeenCalledOnce();
  });

  it('catches and logs errors from individual extensions without breaking other hooks', async () => {
    vi.clearAllMocks();
    const hook1 = vi.fn(() => {
      throw new Error('hook1 failed');
    });
    const hook2 = vi.fn(() => {});

    const handler = createExtensionHandler({
      factories: [
        factoryWith({ onStepStart: hook1 }),
        factoryWith({ onStepStart: hook2 }),
      ],
      ...HANDLER_OPTS,
    });

    await handler.runStepStartHooks();

    expect(hook1).toHaveBeenCalledOnce();
    expect(hook2).toHaveBeenCalledOnce();
    expect(noopDeps.logger.error).toHaveBeenCalled();
  });

  it('preserves `this` binding for class-based extensions', async () => {
    vi.clearAllMocks();

    class StatefulExtension implements Extension {
      readonly identifier = 'test.example/start-stateful';
      readonly displayName = 'StartStateful';
      private stepCount = 0;

      onStepStart() {
        this.stepCount++;
      }

      getStepCount() {
        return this.stepCount;
      }
    }

    const ext = new StatefulExtension();
    const factory: ExtensionFactory = {
      identifier: 'test.example/start-stateful',
      create: () => ext,
    };

    const handler = createExtensionHandler({
      factories: [factory],
      ...HANDLER_OPTS,
    });

    await handler.runStepStartHooks();
    await handler.runStepStartHooks();

    expect(ext.getStepCount()).toBe(2);
    expect(noopDeps.logger.error).not.toHaveBeenCalled();
  });
});

describe('ExtensionHandler — getProvisionalStepContext', () => {
  const fakePart = { type: 'data-time', data: { timestamp: 100, tz: 'UTC' } };

  it('returns empty parts when no extensions define the hook', async () => {
    const handler = createExtensionHandler({
      factories: [factoryWith({})],
      ...HANDLER_OPTS,
    });
    const result = await handler.getProvisionalStepContext(
      [makeMessage('hi')],
      mockResolvedModel,
    );
    expect(result).toEqual({ parts: [] });
  });

  it('collects parts from all extensions that define the hook, in factory order', async () => {
    const hook1 = vi.fn(
      () => ({ parts: [fakePart] }) as ProvisionalStepContext,
    );
    const hook2 = vi.fn(
      () => ({ parts: [fakePart] }) as ProvisionalStepContext,
    );

    const handler = createExtensionHandler({
      factories: [
        factoryWith({ getProvisionalStepContext: hook1 }),
        factoryWith({ getProvisionalStepContext: hook2 }),
      ],
      ...HANDLER_OPTS,
    });

    const history = [makeMessage('hi')];
    const result = await handler.getProvisionalStepContext(
      history,
      mockResolvedModel,
    );

    expect(result.parts).toHaveLength(2);
    expect(hook1).toHaveBeenCalledExactlyOnceWith(history, mockResolvedModel);
    expect(hook2).toHaveBeenCalledExactlyOnceWith(history, mockResolvedModel);
    expect((hook1.mock.calls as unknown[][])[0]?.[0]).not.toBe(history);
    expect((hook2.mock.calls as unknown[][])[0]?.[0]).not.toBe(history);
  });

  it('skips extensions that do not define the hook', async () => {
    const hook1 = vi.fn(
      () => ({ parts: [fakePart] }) as ProvisionalStepContext,
    );

    const handler = createExtensionHandler({
      factories: [
        factoryWith({ getProvisionalStepContext: hook1 }),
        factoryWith({}),
      ],
      ...HANDLER_OPTS,
    });

    const result = await handler.getProvisionalStepContext(
      [makeMessage('hi')],
      mockResolvedModel,
    );

    expect(result.parts).toHaveLength(1);
    expect(hook1).toHaveBeenCalledOnce();
  });

  it('isolates canonical history from provider mutations', async () => {
    const history = [makeMessage('original')];
    const hook = vi.fn((snapshot: readonly ExtendedUIMessage[]) => {
      snapshot[0]?.parts.splice(0);
      return { parts: [] };
    });
    const handler = createExtensionHandler({
      factories: [factoryWith({ getProvisionalStepContext: hook })],
      ...HANDLER_OPTS,
    });

    await handler.getProvisionalStepContext(history, mockResolvedModel);

    expect(history[0]?.parts).toEqual([{ type: 'text', text: 'original' }]);
  });

  it('logs and re-throws when an extension hook throws', async () => {
    vi.clearAllMocks();
    const hook = vi.fn(() => {
      throw new Error('provisional context failed');
    });

    const handler = createExtensionHandler({
      factories: [factoryWith({ getProvisionalStepContext: hook })],
      ...HANDLER_OPTS,
    });

    await expect(
      handler.getProvisionalStepContext([makeMessage('hi')], mockResolvedModel),
    ).rejects.toThrow('provisional context failed');

    expect(noopDeps.logger.error).toHaveBeenCalled();
  });
});

describe('ExtensionHandler — runStepCompleteHooks', () => {
  const stepEvent: StepCompleteEvent = {
    shouldContinue: true,
    forceNextStep: false,
    fatalError: false,
    fatalErrorReason: null,
    generationFailed: false,
    generation: {
      modelId: 'test-model',
      finishReason: 'stop',
      usage: {
        inputTokens: 100,
        outputTokens: 50,
      } as never,
    },
    toolCalls: [],
    modelFallbackOccurred: false,
    requestRejected: false,
  };

  it('resolves with void when no extensions define the hook', async () => {
    const handler = createExtensionHandler({
      factories: [factoryWith({})],
      ...HANDLER_OPTS,
    });
    await expect(
      handler.runStepCompleteHooks(stepEvent),
    ).resolves.toBeUndefined();
  });

  it('calls onStepComplete on each extension', async () => {
    const hook1 = vi.fn(() => {});
    const hook2 = vi.fn(() => {});

    const handler = createExtensionHandler({
      factories: [
        factoryWith({ onStepComplete: hook1 }),
        factoryWith({ onStepComplete: hook2 }),
      ],
      ...HANDLER_OPTS,
    });

    await handler.runStepCompleteHooks(stepEvent);

    // Each hook receives a structured clone with the same values.
    expect(hook1).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining(stepEvent),
    );
    expect(hook2).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining(stepEvent),
    );
  });

  it('skips extensions that do not define the hook', async () => {
    const hook1 = vi.fn(() => {});
    const hook3 = vi.fn(() => {});

    const handler = createExtensionHandler({
      factories: [
        factoryWith({ onStepComplete: hook1 }),
        factoryWith({}),
        factoryWith({ onStepComplete: hook3 }),
      ],
      ...HANDLER_OPTS,
    });

    await handler.runStepCompleteHooks(stepEvent);

    expect(hook1).toHaveBeenCalledOnce();
    expect(hook3).toHaveBeenCalledOnce();
  });

  it('supports async hooks', async () => {
    const hook = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });

    const handler = createExtensionHandler({
      factories: [factoryWith({ onStepComplete: hook })],
      ...HANDLER_OPTS,
    });

    await handler.runStepCompleteHooks(stepEvent);
    expect(hook).toHaveBeenCalledOnce();
  });

  it('passes a structured clone so extensions cannot mutate the original event or affect following extensions', async () => {
    const hook1 = vi.fn((event: StepCompleteEvent) => {
      // Mutate both top-level and nested fields. A shallow copy would
      // leak the nested mutation to the original and to hook2.
      event.shouldContinue = false;
      event.generation!.usage.inputTokens = 999;
      event.generation!.usage.outputTokens = 999;
    });
    const hook2 = vi.fn((event: StepCompleteEvent) => {
      // Should see the original, unmutated values — including nested.
      expect(event.shouldContinue).toBe(true);
      expect(event.generation!.usage).toEqual({
        inputTokens: 100,
        outputTokens: 50,
      });
    });

    const handler = createExtensionHandler({
      factories: [
        factoryWith({ onStepComplete: hook1 }),
        factoryWith({ onStepComplete: hook2 }),
      ],
      ...HANDLER_OPTS,
    });

    await handler.runStepCompleteHooks(stepEvent);

    // The original object passed to the handler is unmutated.
    expect(stepEvent.shouldContinue).toBe(true);
    expect(stepEvent.generation!.usage).toEqual({
      inputTokens: 100,
      outputTokens: 50,
    });
    expect(hook1).toHaveBeenCalledOnce();
    expect(hook2).toHaveBeenCalledOnce();
  });

  it('catches and logs errors from individual extensions without breaking other hooks', async () => {
    const hook1 = vi.fn(() => {
      throw new Error('hook1 failed');
    });
    const hook2 = vi.fn(() => {});

    const handler = createExtensionHandler({
      factories: [
        factoryWith({ onStepComplete: hook1 }),
        factoryWith({ onStepComplete: hook2 }),
      ],
      ...HANDLER_OPTS,
    });

    await handler.runStepCompleteHooks(stepEvent);

    expect(hook1).toHaveBeenCalledOnce();
    expect(hook2).toHaveBeenCalledOnce();
    expect(noopDeps.logger.error).toHaveBeenCalled();
  });

  it('preserves `this` binding for class-based extensions', async () => {
    // Regression: extracting the method reference (ext.onStepComplete)
    // and calling it as a bare function loses `this`, causing
    // "Cannot read properties of undefined" for any extension that
    // relies on instance state.
    vi.clearAllMocks();

    class StatefulExtension implements Extension {
      readonly identifier = 'test.example/stateful';
      readonly displayName = 'Stateful';
      private accumulatedTokens = 0;

      onStepComplete(event: StepCompleteEvent) {
        const usage = event.generation?.usage;
        if (usage) {
          this.accumulatedTokens +=
            (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
        }
      }

      getAccumulatedTokens() {
        return this.accumulatedTokens;
      }
    }

    const ext = new StatefulExtension();
    const factory: ExtensionFactory = {
      identifier: 'test.example/stateful',
      create: () => ext,
    };

    const handler = createExtensionHandler({
      factories: [factory],
      ...HANDLER_OPTS,
    });

    await handler.runStepCompleteHooks(stepEvent);

    // If `this` was undefined, onStepComplete would have thrown and
    // accumulatedTokens would still be 0.
    expect(ext.getAccumulatedTokens()).toBe(150);
    expect(noopDeps.logger.error).not.toHaveBeenCalled();
  });
});

describe('ExtensionHandler — introspection scope registration', () => {
  it('registers a child scope for each extension with introspect()', () => {
    const scope = createMockScope();
    const f1: ExtensionFactory = {
      identifier: 'io.stagewise/ext-a',
      create: () => ({ introspect: () => ({ name: 'A' }) }),
    };
    const f2: ExtensionFactory = {
      identifier: 'io.stagewise/ext-b',
      create: () => ({ introspect: () => ({ name: 'B' }) }),
    };
    createExtensionHandler({
      factories: [f1, f2],
      extensionDeps: noopDeps,
      dataDirectory: '/tmp/test',
      sessionId: 's1',
      introspectionScope: scope,
    });
    expect(scope.children.has('io.stagewise/ext-a')).toBe(true);
    expect(scope.children.has('io.stagewise/ext-b')).toBe(true);
  });

  it('does not register a child scope for extensions without introspect()', () => {
    const scope = createMockScope();
    const f1: ExtensionFactory = {
      identifier: 'io.stagewise/no-introspect',
      create: () => ({}),
    };
    createExtensionHandler({
      factories: [f1],
      extensionDeps: noopDeps,
      dataDirectory: '/tmp/test',
      sessionId: 's1',
      introspectionScope: scope,
    });
    expect(scope.children.has('io.stagewise/no-introspect')).toBe(false);
  });

  it('registers a state provider that delegates to the extension introspect()', async () => {
    const scope = createMockScope();
    const factory: ExtensionFactory = {
      identifier: 'io.stagewise/sync-state',
      create: () => ({
        introspect: () => ({ count: 42, label: 'active' }),
      }),
    };
    createExtensionHandler({
      factories: [factory],
      extensionDeps: noopDeps,
      dataDirectory: '/tmp/test',
      sessionId: 's1',
      introspectionScope: scope,
    });
    const childScope = scope.children.get('io.stagewise/sync-state')!;
    expect(childScope.introspectFn).not.toBeNull();
    const result = await childScope.introspectFn!();
    expect(result).toEqual({ count: 42, label: 'active' });
  });

  it('registers a state provider for async introspect()', async () => {
    const scope = createMockScope();
    const factory: ExtensionFactory = {
      identifier: 'io.stagewise/async-state',
      create: () => ({
        introspect: () => Promise.resolve({ pending: 3, completed: 10 }),
      }),
    };
    createExtensionHandler({
      factories: [factory],
      extensionDeps: noopDeps,
      dataDirectory: '/tmp/test',
      sessionId: 's1',
      introspectionScope: scope,
    });
    const childScope = scope.children.get('io.stagewise/async-state')!;
    const result = await childScope.introspectFn!();
    expect(result).toEqual({ pending: 3, completed: 10 });
  });

  it('registers only extensions with introspect() among mixed registrations', () => {
    const scope = createMockScope();
    const f1: ExtensionFactory = {
      identifier: 'io.stagewise/with-state',
      create: () => ({ introspect: () => ({ ok: true }) }),
    };
    const f2: ExtensionFactory = {
      identifier: 'io.stagewise/without-state',
      create: () => ({}),
    };
    createExtensionHandler({
      factories: [f1, f2],
      extensionDeps: noopDeps,
      dataDirectory: '/tmp/test',
      sessionId: 's1',
      introspectionScope: scope,
    });
    expect(scope.children.has('io.stagewise/with-state')).toBe(true);
    expect(scope.children.has('io.stagewise/without-state')).toBe(false);
  });

  it('registers no children when no extensions are registered', () => {
    const scope = createMockScope();
    createExtensionHandler({
      factories: [],
      extensionDeps: noopDeps,
      dataDirectory: '/tmp/test',
      sessionId: 's1',
      introspectionScope: scope,
    });
    expect(scope.children.size).toBe(0);
  });
});

describe('ExtensionHandler — generateText wrapper trace attribution', () => {
  /**
   * Builds a fresh set of deps with a spied generateText that captures
   * the extension identifier from the OTel context at call time.
   */
  function depsWithCapture(): {
    deps: BaseExtensionDeps;
    capturedIds: () => (string | undefined)[];
    generateTextSpy: ReturnType<typeof vi.fn>;
  } {
    const captured: (string | undefined)[] = [];
    const generateTextSpy = vi.fn((_args: GenerateTextArgs) => {
      captured.push(getExtensionIdentifier());
      return Promise.resolve({
        success: true as const,
        text: 'ok',
        modelId: 'test-model',
        usage: { inputTokens: 10, outputTokens: 5 },
      });
    });
    const deps: BaseExtensionDeps = {
      ...noopDeps,
      generateText:
        generateTextSpy as unknown as BaseExtensionDeps['generateText'],
    };
    return { deps, capturedIds: () => captured, generateTextSpy };
  }

  it('sets the extension identifier in the OTel context for generateText calls', async () => {
    const { deps, capturedIds } = depsWithCapture();

    let receivedDeps: ExtensionDeps | null = null;
    const factory: ExtensionFactory = {
      identifier: 'io.stagewise/trace-test',
      create: (d) => {
        receivedDeps = d;
        return {};
      },
    };

    createExtensionHandler({
      factories: [factory],
      extensionDeps: deps,
      dataDirectory: '/tmp/test',
      sessionId: 's1',
      introspectionScope: createMockScope(),
    });

    await receivedDeps!.generateText({
      modelIds: [{ providerId: 'test', modelId: 'model' }],
      prompt: 'hello',
    });

    expect(capturedIds()).toEqual(['io.stagewise/trace-test']);
  });

  it('does not leak the identifier outside the generateText call', async () => {
    const { deps } = depsWithCapture();

    let receivedDeps: ExtensionDeps | null = null;
    const factory: ExtensionFactory = {
      identifier: 'io.stagewise/no-leak',
      create: (d) => {
        receivedDeps = d;
        return {};
      },
    };

    createExtensionHandler({
      factories: [factory],
      extensionDeps: deps,
      dataDirectory: '/tmp/test',
      sessionId: 's1',
      introspectionScope: createMockScope(),
    });

    // Before the call — no identifier in the ambient context.
    expect(getExtensionIdentifier()).toBeUndefined();

    await receivedDeps!.generateText({
      modelIds: [{ providerId: 'test', modelId: 'model' }],
      prompt: 'hello',
    });

    // After the call — still no identifier in the ambient context.
    expect(getExtensionIdentifier()).toBeUndefined();
  });

  it('sets the correct identifier per extension when multiple extensions call generateText', async () => {
    const { deps, capturedIds } = depsWithCapture();

    const depsMap = new Map<string, ExtensionDeps>();
    const makeFactory = (id: string): ExtensionFactory => ({
      identifier: id,
      create: (d) => {
        depsMap.set(id, d);
        return {};
      },
    });

    createExtensionHandler({
      factories: [
        makeFactory('io.stagewise/ext-a'),
        makeFactory('io.stagewise/ext-b'),
      ],
      extensionDeps: deps,
      dataDirectory: '/tmp/test',
      sessionId: 's1',
      introspectionScope: createMockScope(),
    });

    // Call generateText from ext-a, then ext-b.
    await depsMap.get('io.stagewise/ext-a')!.generateText({
      modelIds: [{ providerId: 'test', modelId: 'a' }],
      prompt: 'a',
    });
    await depsMap.get('io.stagewise/ext-b')!.generateText({
      modelIds: [{ providerId: 'test', modelId: 'b' }],
      prompt: 'b',
    });

    expect(capturedIds()).toEqual(['io.stagewise/ext-a', 'io.stagewise/ext-b']);
  });

  it('passes the original args through to the underlying generateText unchanged', async () => {
    const { deps, generateTextSpy } = depsWithCapture();

    let receivedDeps: ExtensionDeps | null = null;
    const factory: ExtensionFactory = {
      identifier: 'io.stagewise/args-passthrough',
      create: (d) => {
        receivedDeps = d;
        return {};
      },
    };

    createExtensionHandler({
      factories: [factory],
      extensionDeps: deps,
      dataDirectory: '/tmp/test',
      sessionId: 's1',
      introspectionScope: createMockScope(),
    });

    const args: GenerateTextArgs = {
      modelIds: [
        { providerId: 'test', modelId: 'model-1' },
        { providerId: 'test', modelId: 'model-2' },
      ],
      system: 'you are a test',
      prompt: 'say hello',
      temperature: 0.7,
      maxOutputTokens: 100,
    };

    await receivedDeps!.generateText(args);

    expect(generateTextSpy).toHaveBeenCalledExactlyOnceWith(args);
  });

  it('still invokes onExtensionUsage on success', async () => {
    const onExtensionUsage = vi.fn();
    const { deps } = depsWithCapture();

    let receivedDeps: ExtensionDeps | null = null;
    const factory: ExtensionFactory = {
      identifier: 'io.stagewise/usage-test',
      create: (d) => {
        receivedDeps = d;
        return {};
      },
    };

    createExtensionHandler({
      factories: [factory],
      extensionDeps: deps,
      dataDirectory: '/tmp/test',
      sessionId: 's1',
      introspectionScope: createMockScope(),
      onExtensionUsage,
    });

    await receivedDeps!.generateText({
      modelIds: [{ providerId: 'test', modelId: 'm' }],
      prompt: 'hi',
    });

    expect(onExtensionUsage).toHaveBeenCalledExactlyOnceWith(
      'io.stagewise/usage-test',
      {
        inputTokens: 10,
        outputTokens: 5,
        inputCacheWriteTokens: 0,
        inputCacheReadTokens: 0,
      },
    );
  });

  it('does not invoke onExtensionUsage when generateText fails', async () => {
    const onExtensionUsage = vi.fn();
    const failingGenText = vi.fn((_args: GenerateTextArgs) =>
      Promise.resolve({
        success: false as const,
        failureReason: 'all-models-failed' as const,
      } satisfies GenerateTextResult),
    );
    const deps: BaseExtensionDeps = {
      ...noopDeps,
      generateText:
        failingGenText as unknown as BaseExtensionDeps['generateText'],
    };

    let receivedDeps: ExtensionDeps | null = null;
    const factory: ExtensionFactory = {
      identifier: 'io.stagewise/usage-fail',
      create: (d) => {
        receivedDeps = d;
        return {};
      },
    };

    createExtensionHandler({
      factories: [factory],
      extensionDeps: deps,
      dataDirectory: '/tmp/test',
      sessionId: 's1',
      introspectionScope: createMockScope(),
      onExtensionUsage,
    });

    await receivedDeps!.generateText({
      modelIds: [{ providerId: 'test', modelId: 'm' }],
      prompt: 'hi',
    });

    expect(onExtensionUsage).not.toHaveBeenCalled();
  });
});

// --- start / close / getTools lifecycle ---

describe('ExtensionHandler — start()', () => {
  it('calls onStart in factory order', async () => {
    const calls: string[] = [];
    const f1 = factoryWith({
      onStart: async () => {
        calls.push('f1');
      },
    });
    const f2 = factoryWith({
      onStart: async () => {
        calls.push('f2');
      },
    });

    const handler = createExtensionHandler({
      ...HANDLER_OPTS,
      factories: [f1, f2],
    });

    await handler.start();

    expect(calls).toEqual(['f1', 'f2']);
  });

  it('skips extensions without onStart', async () => {
    const calls: string[] = [];
    const f1 = factoryWith({
      onStart: async () => {
        calls.push('f1');
      },
    });
    const f2 = factoryWith({});

    const handler = createExtensionHandler({
      ...HANDLER_OPTS,
      factories: [f1, f2],
    });

    await handler.start();

    expect(calls).toEqual(['f1']);
  });

  it('does nothing when no extensions define onStart', async () => {
    const handler = createExtensionHandler({
      ...HANDLER_OPTS,
      factories: [factoryWith({}), factoryWith({})],
    });

    await expect(handler.start()).resolves.toBeUndefined();
  });

  it('propagates the first error and stops calling subsequent extensions', async () => {
    const calls: string[] = [];
    const f1 = factoryWith({
      onStart: async () => {
        calls.push('f1');
        throw new Error('boom');
      },
    });
    const f2 = factoryWith({
      onStart: async () => {
        calls.push('f2');
      },
    });

    const handler = createExtensionHandler({
      ...HANDLER_OPTS,
      factories: [f1, f2],
    });

    await expect(handler.start()).rejects.toThrow('boom');
    expect(calls).toEqual(['f1']);
  });

  it('rolls back every attempted extension in reverse order on startup failure', async () => {
    const calls: string[] = [];
    const f1 = factoryWith({
      onStart: async () => {
        calls.push('start-f1');
      },
      onClose: async () => {
        calls.push('close-f1');
      },
    });
    const f2 = factoryWith({
      onStart: async () => {
        calls.push('start-f2');
        throw new Error('partial startup');
      },
      onClose: async () => {
        calls.push('close-f2');
      },
    });

    const handler = createExtensionHandler({
      ...HANDLER_OPTS,
      factories: [f1, f2],
    });

    await expect(handler.start()).rejects.toThrow('partial startup');
    expect(calls).toEqual(['start-f1', 'start-f2', 'close-f2', 'close-f1']);

    await handler.close();
    expect(calls).toHaveLength(4);
  });
});

describe('ExtensionHandler — close()', () => {
  it('calls onClose in reverse factory order (LIFO)', async () => {
    const calls: string[] = [];
    const f1 = factoryWith({
      onClose: async () => {
        calls.push('f1');
      },
    });
    const f2 = factoryWith({
      onClose: async () => {
        calls.push('f2');
      },
    });

    const handler = createExtensionHandler({
      ...HANDLER_OPTS,
      factories: [f1, f2],
    });

    await handler.close();

    expect(calls).toEqual(['f2', 'f1']);
  });

  it('skips extensions without onClose', async () => {
    const calls: string[] = [];
    const f1 = factoryWith({});
    const f2 = factoryWith({
      onClose: async () => {
        calls.push('f2');
      },
    });

    const handler = createExtensionHandler({
      ...HANDLER_OPTS,
      factories: [f1, f2],
    });

    await handler.close();

    expect(calls).toEqual(['f2']);
  });

  it('logs errors from individual extensions but continues closing others', async () => {
    const calls: string[] = [];
    const f1 = factoryWith({
      onClose: async () => {
        calls.push('f1');
      },
    });
    const f2 = factoryWith({
      onClose: async () => {
        calls.push('f2');
        throw new Error('close-boom');
      },
    });

    const handler = createExtensionHandler({
      ...HANDLER_OPTS,
      factories: [f1, f2],
    });

    await handler.close();

    expect(calls).toEqual(['f2', 'f1']);
    expect(noopDeps.logger.error).toHaveBeenCalled();
  });

  it('does nothing when no extensions define onClose', async () => {
    const handler = createExtensionHandler({
      ...HANDLER_OPTS,
      factories: [factoryWith({}), factoryWith({})],
    });

    await expect(handler.close()).resolves.toBeUndefined();
  });
});

describe('ExtensionHandler — getTools()', () => {
  const dummyTool = tool({
    description: 'dummy',
    inputSchema: z.object({}),
    execute: async () => 'ok' as const,
  });

  it('merges tools from all extensions that define getTools', () => {
    const t1 = tool({
      description: 't1',
      inputSchema: z.object({}),
      execute: async () => '1' as const,
    });
    const t2 = tool({
      description: 't2',
      inputSchema: z.object({}),
      execute: async () => '2' as const,
    });

    const handler = createExtensionHandler({
      ...HANDLER_OPTS,
      factories: [
        factoryWith({ getTools: () => ({ tool1: t1 }) }),
        factoryWith({ getTools: () => ({ tool2: t2 }) }),
      ],
    });

    const tools = handler.getTools(mockResolvedModel);

    expect(Object.keys(tools).sort()).toEqual(['tool1', 'tool2']);
  });

  it('skips extensions without getTools', () => {
    const handler = createExtensionHandler({
      ...HANDLER_OPTS,
      factories: [
        factoryWith({}),
        factoryWith({ getTools: () => ({ dummy: dummyTool }) }),
      ],
    });

    const tools = handler.getTools(mockResolvedModel);

    expect(Object.keys(tools)).toEqual(['dummy']);
  });

  it('returns empty object when no extensions define getTools', () => {
    const handler = createExtensionHandler({
      ...HANDLER_OPTS,
      factories: [factoryWith({}), factoryWith({})],
    });

    expect(handler.getTools(mockResolvedModel)).toEqual({});
  });

  it('throws on duplicate tool names', () => {
    const handler = createExtensionHandler({
      ...HANDLER_OPTS,
      factories: [
        factoryWith({ getTools: () => ({ dup: dummyTool }) }),
        factoryWith({ getTools: () => ({ dup: dummyTool }) }),
      ],
    });

    expect(() => handler.getTools(mockResolvedModel)).toThrow(
      'Duplicate tool name "dup"',
    );
  });

  it('passes the resolved model to each extension getTools', () => {
    const spy = vi.fn(() => ({ dummy: dummyTool }));
    const handler = createExtensionHandler({
      ...HANDLER_OPTS,
      factories: [factoryWith({ getTools: spy })],
    });

    handler.getTools(mockResolvedModel);
    expect(spy).toHaveBeenCalledOnce();
    expect(spy).toHaveBeenCalledWith(mockResolvedModel);
  });
});

describe('ExtensionHandler — getSystemPromptParts()', () => {
  it('returns an empty array when no extensions define the hook', () => {
    const handler = createExtensionHandler({
      ...HANDLER_OPTS,
      factories: [factoryWith({}), factoryWith({})],
    });
    expect(handler.getSystemPromptParts()).toEqual([]);
  });

  it('collects parts from all extensions that define the hook, in factory order', () => {
    const part1 = '# Part 1\n\nFirst extension prompt.';
    const part2 = '# Part 2\n\nSecond extension prompt.';

    const handler = createExtensionHandler({
      ...HANDLER_OPTS,
      factories: [
        factoryWith({ getSystemPromptPart: () => part1 }),
        factoryWith({ getSystemPromptPart: () => part2 }),
      ],
    });

    expect(handler.getSystemPromptParts()).toEqual([part1, part2]);
  });

  it('skips extensions that do not define the hook', () => {
    const part1 = '# Only me';

    const handler = createExtensionHandler({
      ...HANDLER_OPTS,
      factories: [
        factoryWith({ getSystemPromptPart: () => part1 }),
        factoryWith({}),
        factoryWith({ getSystemPromptPart: () => '# Three' }),
      ],
    });

    expect(handler.getSystemPromptParts()).toEqual([part1, '# Three']);
  });

  it('filters out empty and whitespace-only strings', () => {
    const handler = createExtensionHandler({
      ...HANDLER_OPTS,
      factories: [
        factoryWith({ getSystemPromptPart: () => '   \n\n  ' }),
        factoryWith({ getSystemPromptPart: () => '# Real content' }),
        factoryWith({ getSystemPromptPart: () => '' }),
      ],
    });

    expect(handler.getSystemPromptParts()).toEqual(['# Real content']);
  });

  it('catches and logs errors from individual extensions without breaking collection', () => {
    vi.clearAllMocks();
    const handler = createExtensionHandler({
      ...HANDLER_OPTS,
      factories: [
        factoryWith({
          getSystemPromptPart: () => {
            throw new Error('prompt part failed');
          },
        }),
        factoryWith({ getSystemPromptPart: () => '# OK' }),
      ],
    });

    expect(handler.getSystemPromptParts()).toEqual(['# OK']);
    expect(noopDeps.logger.error).toHaveBeenCalled();
  });
});
