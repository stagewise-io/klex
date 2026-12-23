import { readFileSync } from 'node:fs';
import { Worker } from 'node:worker_threads';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ModuleLogger, RootLogger } from '@stagewise/logger';

import type { ExtensionDeps, ResolvedModel } from '../extension-api';
import { encodingCases, encodingErrors } from './encoding.fixture';
import { InMemoryToolProvider } from './in-memory-tool-provider.fixture';
import {
  createJavaScriptTool,
  JAVASCRIPT_SANDBOX_LIMITS,
  type JavaScriptSandboxLimits,
  type JavaScriptTool,
} from './javascript';
import { createJsReplSandboxExt } from './js-repl-sandbox';

vi.mock('./system-prompt-part.md', () => ({
  default: readFileSync(
    new URL('./system-prompt-part.md', import.meta.url),
    'utf8',
  ),
}));

const logging = {
  child: () => ({ info: () => undefined }) as unknown as ModuleLogger,
} as unknown as RootLogger;
const workerUrl = new URL(
  '../../../../../dist/javascript-sandbox-worker.js',
  import.meta.url,
);

describe('JavaScriptTool', () => {
  let javaScriptTool: JavaScriptTool;
  let provider: InMemoryToolProvider;

  beforeEach(async () => {
    provider = new InMemoryToolProvider();
    javaScriptTool = createJavaScriptTool({ logging, provider, workerUrl });
    await javaScriptTool.start();
  });

  afterEach(async () => {
    await javaScriptTool.close();
  });

  async function configure(limits: Partial<JavaScriptSandboxLimits>) {
    await javaScriptTool.close();
    javaScriptTool = createJavaScriptTool({
      logging,
      provider,
      workerUrl,
      limits,
    });
    await javaScriptTool.start();
    await javaScriptTool.execute({ code: 'globalThis.saved = 42' });
  }

  async function expectSaved() {
    await expect(
      javaScriptTool.execute({ code: 'return globalThis.saved' }),
    ).resolves.toBe(42);
  }

  it.each(Object.keys(JAVASCRIPT_SANDBOX_LIMITS))(
    'validates override %s',
    (key) => {
      for (const value of [0, -1, NaN, Infinity, undefined]) {
        expect(() =>
          createJavaScriptTool({
            logging,
            provider,
            workerUrl,
            limits: { [key]: value },
          }),
        ).toThrow(/positive finite/);
      }
    },
  );

  it('excludes async provider I/O from the CPU budget', async () => {
    await configure({
      cpuTimeMs: 80,
      wallTimeMs: 2000,
      providerRequestTimeoutMs: 1000,
    });
    vi.spyOn(provider, 'search').mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 180));
      return [];
    });
    await expect(
      javaScriptTool.execute({
        code: 'await tools.search("slow"); return globalThis.saved',
      }),
    ).resolves.toBe(42);
    await expectSaved();
  });

  it.each(['cpu', 'wall'])(
    'resets state with an explicit warning on %s timeout',
    async (kind) => {
      await configure({
        cpuTimeMs: 80,
        wallTimeMs: kind === 'wall' ? 120 : 2000,
        providerRequestTimeoutMs: 1000,
      });
      vi.spyOn(provider, 'search').mockImplementation(
        () => new Promise(() => {}),
      );
      const started = performance.now();
      await expect(
        javaScriptTool.execute({
          code:
            kind === 'cpu' ? 'while (true) {}' : 'await tools.search("slow")',
        }),
      ).rejects.toThrow(
        new RegExp(
          (kind === 'cpu'
            ? 'CPU time limit exceeded'
            : 'wall-time limit exceeded') +
            '.*Sandbox worker was reset and globalThis state was cleared',
        ),
      );
      expect(performance.now() - started).toBeLessThan(1500);
      await expect(
        javaScriptTool.execute({ code: 'return typeof globalThis.saved' }),
      ).resolves.toBe('undefined');
    },
  );

  it.each([
    {
      name: 'repeatedly caught interrupts',
      code: 'while (true) { try { for (let i = 0; i < 1e5; i++) {} } catch {} }',
      pendingCall: false,
    },
    {
      name: 'a caught interrupt followed by a return',
      code: "try { while (true) {} } catch {} return 'survived'",
      pendingCall: false,
    },
    {
      name: 'a synchronous spin with an MCP call in flight',
      code: `mcp['git.hub'].wait({}); while (true) { try {} catch {} }`,
      pendingCall: true,
    },
  ])('enforces the CPU budget for $name', async ({ code, pendingCall }) => {
    await configure({
      cpuTimeMs: 50,
      wallTimeMs: 5000,
      providerRequestTimeoutMs: 5000,
    });
    let requestSignal: AbortSignal | undefined;
    const invoke = vi
      .spyOn(provider, 'invoke')
      .mockImplementation((_reference, _input, context) => {
        requestSignal = context.signal;
        return new Promise(() => {});
      });
    const started = performance.now();
    await expect(javaScriptTool.execute({ code })).rejects.toThrow(
      /JavaScript CPU time limit exceeded \(50ms\).*Sandbox worker was reset and globalThis state was cleared/,
    );
    expect(performance.now() - started).toBeLessThan(1500);
    if (pendingCall) {
      expect(invoke).toHaveBeenCalledTimes(1);
      expect(requestSignal?.aborted).toBe(true);
    }
    await expect(
      javaScriptTool.execute({ code: 'return typeof globalThis.saved' }),
    ).resolves.toBe('undefined');
  });

  it.each([true, false])(
    'preserves state on provider timeout (caught=%s)',
    async (caught) => {
      await configure({
        providerRequestTimeoutMs: 40,
        maximumConcurrentRequests: 1,
      });
      const pending = Promise.withResolvers<[]>();
      let requestSignal: AbortSignal | undefined;
      const spy = vi
        .spyOn(provider, 'search')
        .mockImplementationOnce((_query, _options, context) => {
          requestSignal = context.signal;
          return pending.promise;
        })
        .mockResolvedValue([]);
      const code = 'await tools.search("slow")';
      if (caught) {
        await expect(
          javaScriptTool.execute({
            code: `try { ${code}; } catch (error) { return { code: error.code, message: error.message }; }`,
          }),
        ).resolves.toEqual({
          code: 'PROVIDER_TIMEOUT',
          message: 'Provider request timed out after 40ms',
        });
      } else {
        await expect(javaScriptTool.execute({ code })).rejects.toThrow(
          'Provider request timed out after 40ms',
        );
      }
      expect(requestSignal?.aborted).toBe(true);
      pending.resolve([]);
      await expect(
        javaScriptTool.execute({
          code: 'await tools.search("next"); return globalThis.saved',
        }),
      ).resolves.toBe(42);
      expect(spy).toHaveBeenCalledTimes(2);
      await expectSaved();
    },
  );

  it.each(['resolve', 'reject'])(
    'ignores late timed-out provider %s while the next request is active',
    async (settlement) => {
      await configure({
        providerRequestTimeoutMs: 80,
        maximumConcurrentRequests: 1,
      });
      const first = Promise.withResolvers<[]>();
      const second = Promise.withResolvers<[]>();
      const secondStarted = Promise.withResolvers<void>();
      vi.spyOn(provider, 'search')
        .mockImplementationOnce(() => first.promise)
        .mockImplementationOnce(() => {
          secondStarted.resolve();
          return second.promise;
        })
        .mockResolvedValue([]);
      const execution = javaScriptTool.execute({
        code: `
      try { await tools.search("first"); } catch {}
      const second = tools.search("second");
      try { await tools.search("third"); } catch (error) { globalThis.limit = error.code; }
      return globalThis.limit;
    `,
      });
      await secondStarted.promise;
      if (settlement === 'resolve') first.resolve([]);
      else first.reject(new Error('late failure'));
      await expect(execution).resolves.toBe('SANDBOX_LIMIT_EXCEEDED');
      second.resolve([]);
      await expectSaved();
    },
  );

  it('does not count concurrency rejections or leak slots within an execution', async () => {
    await configure({ maximumRequests: 2, maximumConcurrentRequests: 1 });
    const search = vi.spyOn(provider, 'search').mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return [];
    });
    await expect(
      javaScriptTool.execute({
        code: `
      const first = tools.search("first");
      const errors = [];
      for (let i = 0; i < 3; i++) {
        try { await tools.search("rejected"); } catch (error) { errors.push(error.code); }
      }
      await first;
      await tools.search("second");
      return errors;
    `,
      }),
    ).resolves.toEqual(Array(3).fill('SANDBOX_LIMIT_EXCEEDED'));
    expect(search).toHaveBeenCalledTimes(2);
    await expectSaved();
  });

  it.each([
    { limit: 'maximumRequests', caught: true },
    { limit: 'maximumRequests', caught: false },
    { limit: 'maximumConcurrentRequests', caught: true },
    { limit: 'maximumConcurrentRequests', caught: false },
  ] as const)(
    'preserves state for $limit (caught=$caught)',
    async ({ limit, caught }) => {
      await configure({ [limit]: 1 });
      vi.spyOn(provider, 'search').mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return [];
      });
      const calls =
        limit === 'maximumRequests'
          ? 'await tools.search("one"); await tools.search("two");'
          : 'await Promise.all([tools.search("one"), tools.search("two")]);';
      const message =
        limit === 'maximumRequests'
          ? 'Provider request limit exceeded (maximum 1 requests per execution)'
          : 'Concurrent provider request limit exceeded (maximum 1 concurrent requests)';
      if (caught) {
        await expect(
          javaScriptTool.execute({
            code: `try { ${calls} } catch (error) { return { code: error.code, message: error.message }; }`,
          }),
        ).resolves.toEqual({ code: 'SANDBOX_LIMIT_EXCEEDED', message });
      } else {
        await expect(javaScriptTool.execute({ code: calls })).rejects.toThrow(
          message,
        );
      }
      await expect(
        javaScriptTool.execute({
          code: 'await tools.search("next"); return globalThis.saved',
        }),
      ).resolves.toBe(42);
      await expectSaved();
    },
  );

  it.each([
    {
      limits: { maximumOutputBytes: 64 },
      code: 'return "x".repeat(100)',
      error: 'Output exceeds 64 bytes',
    },
    {
      limits: { maximumOutputBytes: 64 },
      code: 'console.log("x".repeat(100))',
      error: 'Output exceeds 64 bytes',
    },
    {
      limits: { maximumProviderResponseBytes: 64 },
      code: 'return await tools.search("echo")',
      error: 'Provider response exceeds 64 bytes',
    },
    {
      limits: { maximumImageBytes: 64 },
      code: 'return { type: "image", mimeType: "image/png", data: "A".repeat(100) }',
      error: 'Attached images exceed 64 bytes',
    },
    {
      limits: { maximumProviderResponseBytes: 64 },
      code: 'return await mcp["git.hub"]["echo-value"]({ value: "x".repeat(100) })',
      error: 'Provider invocation input exceeds 64 bytes',
    },
  ])('preserves state after $error', async ({ limits, code, error }) => {
    await configure(limits);
    await expect(javaScriptTool.execute({ code })).rejects.toThrow(error);
    await expectSaved();
  });

  it('uses configured source bytes and worker memory', async () => {
    await configure({ sourceBytes: 128, memoryBytes: 2 * 1024 * 1024 });
    await expect(
      javaScriptTool.execute({ code: `// ${'é'.repeat(64)}` }),
    ).rejects.toThrow('Source exceeds 128 bytes');
    await expect(
      javaScriptTool.execute({ code: 'return "x".repeat(10 * 1024 * 1024)' }),
    ).rejects.toThrow(/out of memory/);
    await expectSaved();
  });

  it('preserves state when the parent rejects oversized completed output', async () => {
    await configure({ maximumOutputBytes: 64 });
    const postMessage = Worker.prototype.postMessage;
    const spy = vi
      .spyOn(Worker.prototype, 'postMessage')
      .mockImplementation(function (this: Worker, message, ...transfer) {
        // Let the worker complete so this exercises the parent boundary check.
        return postMessage.call(
          this,
          message.type === 'execute'
            ? { ...message, maximumOutputBytes: 1024 }
            : message,
          ...transfer,
        );
      });
    try {
      await expect(
        javaScriptTool.execute({ code: 'return "x".repeat(100)' }),
      ).rejects.toThrow('Output exceeds 64 bytes');
      await expectSaved();
    } finally {
      spy.mockRestore();
    }
  });

  it('rejects worker initialization failure with a small memory override', async () => {
    await javaScriptTool.close();
    javaScriptTool = createJavaScriptTool({
      logging,
      provider,
      workerUrl,
      limits: { memoryBytes: 1 },
    });
    await expect(javaScriptTool.start()).rejects.toThrow();
  });

  it('warns on active cancellation and preserves the original error name', async () => {
    await configure({});
    const started = Promise.withResolvers<void>();
    vi.spyOn(provider, 'search').mockImplementation(() => {
      started.resolve();
      return new Promise(() => {});
    });
    const controller = new AbortController();
    const execution = javaScriptTool.execute({
      code: 'await tools.search("slow")',
      signal: controller.signal,
    });
    const rejected = expect(execution).rejects.toMatchObject({
      name: 'AbortError',
      message: expect.stringMatching(
        /cancelled.*Sandbox worker was reset and globalThis state was cleared/,
      ),
    });
    await started.promise;
    controller.abort(
      Object.assign(new Error('cancelled'), { name: 'AbortError' }),
    );
    await rejected;
    await expect(
      javaScriptTool.execute({ code: 'return typeof globalThis.saved' }),
    ).resolves.toBe('undefined');
  });

  it.each(encodingCases)('supports $name', async ({ code, expected }) => {
    await expect(javaScriptTool.execute({ code })).resolves.toEqual(expected);
  });

  it.each(encodingErrors)(
    'preserves encoding error $name',
    async ({ code, name }) => {
      await expect(javaScriptTool.execute({ code })).rejects.toMatchObject({
        name,
        message: expect.stringMatching(/.+/),
      });
      await expect(javaScriptTool.execute({ code: 'return 42' })).resolves.toBe(
        42,
      );
    },
  );

  it.each(['resolve', 'reject'])(
    'ignores late provider %s after worker disposal',
    async (settlement) => {
      const pending = Promise.withResolvers<[]>();
      const started = Promise.withResolvers<void>();
      vi.spyOn(provider, 'search').mockImplementation(() => {
        started.resolve();
        return pending.promise;
      });
      const controller = new AbortController();
      const execution = javaScriptTool.execute({
        code: 'await tools.search("late"); globalThis.revived = true',
        signal: controller.signal,
      });
      const rejected = expect(execution).rejects.toThrow('cancelled');
      await started.promise;
      controller.abort(new Error('cancelled'));
      await rejected;
      if (settlement === 'resolve') pending.resolve([]);
      else pending.reject(new Error('late rejection'));
      await expect(
        javaScriptTool.execute({ code: 'return typeof globalThis.revived' }),
      ).resolves.toBe('undefined');
    },
  );

  it('captures actual dynamic invocations before dispatch, including failure, without discovery or credentials', async () => {
    const onMcpInvocation = vi.fn();
    const controller = new AbortController();
    vi.spyOn(provider, 'invoke').mockRejectedValue(new Error('remote failure'));
    await expect(
      javaScriptTool.execute({
        code: 'await tools.search("same"); const namespace = "git.hub", name = "same"; return await mcp[namespace][name]({ channel: "C1", token: "private", nested: { password: "secret", user: "U1" } });',
        context: {
          executionId: 'outer-execution',
          sessionId: 'session-1',
          signal: controller.signal,
          onMcpInvocation,
        },
      }),
    ).rejects.toThrow('remote failure');
    expect(onMcpInvocation).toHaveBeenCalledTimes(1);
    expect(onMcpInvocation).toHaveBeenCalledWith({
      id: expect.any(String),
      executionId: 'outer-execution',
      namespace: 'git.hub',
      name: 'same',
      input: { channel: 'C1', nested: { user: 'U1' } },
    });
    expect(provider.invoke).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ token: 'private' }),
      expect.anything(),
    );
  });

  it('reports each MCP call while it runs and once it settles, also on failure', async () => {
    const settled = vi.fn();
    const onMcpCall = vi.fn(() => settled);
    vi.spyOn(provider, 'invoke').mockImplementation(async () => {
      expect(onMcpCall).toHaveBeenCalledTimes(1);
      expect(settled).not.toHaveBeenCalled();
      throw new Error('remote failure');
    });
    await expect(
      javaScriptTool.execute({
        code: 'await tools.search("same"); return await mcp["git.hub"]["same"]({})',
        context: {
          executionId: 'outer-execution',
          signal: new AbortController().signal,
          onMcpCall,
        },
      }),
    ).rejects.toThrow('remote failure');
    expect(onMcpCall).toHaveBeenCalledExactlyOnceWith({
      namespace: 'git.hub',
      name: 'same',
    });
    expect(settled).toHaveBeenCalledOnce();
  });

  it('retains multiple invocation records when cancellation follows partial output', async () => {
    const records = vi.fn();
    const started = Promise.withResolvers<void>();
    const controller = new AbortController();
    vi.spyOn(provider, 'invoke').mockImplementation(
      async (reference, input, context) => {
        if (reference.name === 'wait') {
          started.resolve();
          return new Promise((_, reject) => {
            context.signal.addEventListener(
              'abort',
              () => reject(context.signal.reason),
              { once: true },
            );
          });
        }
        return input;
      },
    );
    const execution = javaScriptTool.execute({
      code: 'console.log(await mcp["git.hub"]["same"]({ value: 1 })); await mcp["git.hub"]["wait"]({ value: 2 });',
      signal: controller.signal,
      context: {
        executionId: 'cancelled-outer',
        sessionId: 'session-1',
        signal: controller.signal,
        onMcpInvocation: records,
      },
    });
    const rejected = expect(execution).rejects.toThrow('cancelled');
    await started.promise;
    controller.abort(new Error('cancelled'));
    await rejected;
    expect(
      records.mock.calls.map(([record]) => [
        record.executionId,
        record.name,
        record.input,
      ]),
    ).toEqual([
      ['cancelled-outer', 'same', { value: 1 }],
      ['cancelled-outer', 'wait', { value: 2 }],
    ]);
    expect(new Set(records.mock.calls.map(([record]) => record.id)).size).toBe(
      2,
    );
  });

  it('exposes only runInSandbox and delegates execution', async () => {
    expect(Object.keys(javaScriptTool.tools)).toEqual(['runInSandbox']);
    const runInSandbox = javaScriptTool.tools.runInSandbox;
    expect(runInSandbox).toBeDefined();
    const execute = runInSandbox?.execute as
      | ((input: { code: string }, options: object) => Promise<unknown>)
      | undefined;
    expect(execute).toBeDefined();
    await expect(
      execute?.(
        { code: 'return 42' },
        { toolCallId: 'tool-call', messages: [] },
      ),
    ).resolves.toBe(42);
  });

  it('preserves prompt-cache stability without reading the tool catalogue', () => {
    const snapshotSpy = vi.spyOn(provider, 'snapshot');
    const searchSpy = vi.spyOn(provider, 'search');

    const firstExt = createJsReplSandboxExt.create({
      logging,
      mcp: provider as unknown as NonNullable<ExtensionDeps['mcp']>,
      sessionId: 'session-1',
    } as ExtensionDeps);
    const firstPrompt = firstExt.getSystemPromptPart?.() ?? '';
    const firstDescription =
      firstExt.getTools?.({} as ResolvedModel).runInSandbox?.description ?? '';
    const effectiveGuidance = [firstPrompt, firstDescription].join('\n');

    for (const namespace of [
      'git.hub',
      'other',
      'odd namespace',
      'stale.namespace',
    ]) {
      expect(effectiveGuidance).not.toContain(namespace);
    }

    provider.remove({ namespace: 'git.hub', name: 'echo-value' });
    provider.remove({ namespace: 'stale.namespace', name: 'temporary-tool' });

    const secondExt = createJsReplSandboxExt.create({
      logging,
      mcp: provider as unknown as NonNullable<ExtensionDeps['mcp']>,
      sessionId: 'session-2',
    } as ExtensionDeps);
    expect(secondExt.getSystemPromptPart?.()).toBe(firstPrompt);
    expect(
      secondExt.getTools?.({} as ResolvedModel).runInSandbox?.description,
    ).toBe(firstDescription);
    expect(snapshotSpy).not.toHaveBeenCalled();
    expect(searchSpy).not.toHaveBeenCalled();
  });

  it.each(['system-prompt-part.md', 'README.md'])(
    'executes the discovery examples from %s across worker executions',
    async (file) => {
      const text = readFileSync(new URL(`./${file}`, import.meta.url), 'utf8');
      const examples = [...text.matchAll(/```js\n([\s\S]*?)```/gu)]
        .map((match) => match[1] ?? '')
        .filter((code) => code.includes('tools.search('));
      expect(examples).toHaveLength(2);
      for (const example of examples) {
        await javaScriptTool.execute({
          code: 'delete globalThis.deploymentTools;',
        });
        // Only replace the illustrative query with a registered fixture term.
        const result = await javaScriptTool.execute({
          code: example.replace(/(['"])deployment\1/u, '$1echo$1'),
        });
        expect(result).toEqual([
          expect.objectContaining({
            reference: { namespace: 'git.hub', name: 'echo-value' },
          }),
        ]);
        await expect(
          javaScriptTool.execute({
            code: `
              const selected = globalThis.deploymentTools.find(tool =>
                tool.reference.namespace === 'git.hub' && tool.reference.name === 'echo-value');
              if (!selected) throw new Error('No relevant tool');
              const { namespace, name } = selected.reference;
              return await tools.describe({ namespace, name });
            `,
          }),
        ).resolves.toEqual(
          expect.objectContaining({ inputSchema: expect.any(Object) }),
        );
        await expect(
          javaScriptTool.execute({
            code: `
              const selected = globalThis.deploymentTools.find(tool =>
                tool.reference.namespace === 'git.hub' && tool.reference.name === 'echo-value');
              if (!selected) throw new Error('No relevant tool');
              const { namespace, name } = selected.reference;
              const input = { value: 42 };
              return await mcp[namespace][name](input);
            `,
          }),
        ).resolves.toEqual({ value: 42 });
      }
    },
  );

  it.each(['README.md'])(
    'executes the enumeration examples from %s and invokes a discovered reference',
    async (file) => {
      const text = readFileSync(new URL(`./${file}`, import.meta.url), 'utf8');
      const examples = [...text.matchAll(/```js\n([\s\S]*?)```/gu)]
        .map((match) => match[1] ?? '')
        .filter((code) => code.includes('tools.listNamespaces('));
      expect(examples).toHaveLength(1);
      for (const example of examples) {
        const result = await javaScriptTool.execute({ code: example });
        expect(result).toEqual({
          namespaces: [
            { namespace: 'git.hub', tools: ['echo-value', 'same', 'wait'] },
            { namespace: 'other', tools: ['same'] },
            { namespace: 'odd namespace', tools: ['slash/name'] },
            { namespace: 'stale.namespace', tools: ['temporary-tool'] },
          ],
          availableTools: [
            { reference: { namespace: 'git.hub', name: 'echo-value' } },
            { reference: { namespace: 'git.hub', name: 'same' } },
            { reference: { namespace: 'git.hub', name: 'wait' } },
            { reference: { namespace: 'other', name: 'same' } },
            { reference: { namespace: 'odd namespace', name: 'slash/name' } },
            {
              reference: {
                namespace: 'stale.namespace',
                name: 'temporary-tool',
              },
            },
          ],
        });
        await expect(
          javaScriptTool.execute({
            code: `
              const selected = globalThis.availableTools.find(
                tool => tool.reference.namespace === 'odd namespace' && tool.reference.name === 'slash/name',
              );
              if (!selected) throw new Error('Missing enumerated tool');
              const { namespace, name } = selected.reference;
              return await mcp[namespace][name]({ value: 7 });
            `,
          }),
        ).resolves.toEqual({ value: 7 });
      }
    },
  );

  it('enumerates namespaces and tools from the runtime snapshot with limits and without mutating the system prompt', async () => {
    const initialPrompt = readFileSync(
      new URL('./system-prompt-part.md', import.meta.url),
      'utf8',
    );
    const initialDescription = javaScriptTool.tools.runInSandbox?.description;
    await expect(
      javaScriptTool.execute({
        code: `return {
          allNamespaces: await tools.listNamespaces(),
          limitedNamespaces: await tools.listNamespaces({ limit: 2 }),
          allTools: await tools.listTools(),
          limitedTools: await tools.listTools({ limit: 3 }),
          filteredTools: await tools.listTools({ namespace: 'git.hub', limit: 2 }),
          oddNamespaceTools: await tools.listTools({ namespace: 'odd namespace' }),
          missingNamespaceTools: await tools.listTools({ namespace: 'missing' }),
        }`,
      }),
    ).resolves.toEqual({
      allNamespaces: [
        { namespace: 'git.hub', tools: ['echo-value', 'same', 'wait'] },
        { namespace: 'other', tools: ['same'] },
        { namespace: 'odd namespace', tools: ['slash/name'] },
        { namespace: 'stale.namespace', tools: ['temporary-tool'] },
      ],
      limitedNamespaces: [
        { namespace: 'git.hub', tools: ['echo-value', 'same', 'wait'] },
        { namespace: 'other', tools: ['same'] },
      ],
      allTools: [
        { reference: { namespace: 'git.hub', name: 'echo-value' } },
        { reference: { namespace: 'git.hub', name: 'same' } },
        { reference: { namespace: 'git.hub', name: 'wait' } },
        { reference: { namespace: 'other', name: 'same' } },
        { reference: { namespace: 'odd namespace', name: 'slash/name' } },
        { reference: { namespace: 'stale.namespace', name: 'temporary-tool' } },
      ],
      limitedTools: [
        { reference: { namespace: 'git.hub', name: 'echo-value' } },
        { reference: { namespace: 'git.hub', name: 'same' } },
        { reference: { namespace: 'git.hub', name: 'wait' } },
      ],
      filteredTools: [
        { reference: { namespace: 'git.hub', name: 'echo-value' } },
        { reference: { namespace: 'git.hub', name: 'same' } },
      ],
      oddNamespaceTools: [
        { reference: { namespace: 'odd namespace', name: 'slash/name' } },
      ],
      missingNamespaceTools: [],
    });
    expect(provider.searches).toEqual([]);
    expect(provider.described).toEqual([]);
    expect(provider.invoked).toEqual([]);

    provider.remove({
      namespace: 'stale.namespace',
      name: 'temporary-tool',
    });
    await expect(
      javaScriptTool.execute({
        code: `return {
          namespaces: await tools.listNamespaces(),
          tools: await tools.listTools({ namespace: 'stale.namespace' }),
        }`,
      }),
    ).resolves.toEqual({
      namespaces: [
        { namespace: 'git.hub', tools: ['echo-value', 'same', 'wait'] },
        { namespace: 'other', tools: ['same'] },
        { namespace: 'odd namespace', tools: ['slash/name'] },
      ],
      tools: [],
    });
    expect(
      readFileSync(new URL('./system-prompt-part.md', import.meta.url), 'utf8'),
    ).toBe(initialPrompt);
    expect(javaScriptTool.tools.runInSandbox?.description).toBe(
      initialDescription,
    );
    for (const namespace of ['git.hub', 'odd namespace', 'stale.namespace']) {
      expect(initialPrompt).not.toContain(namespace);
      expect(initialDescription).not.toContain(namespace);
    }
  });

  it.each(['""', '"   "'])(
    'returns capped tool results for empty or whitespace search queries: %s',
    async (queryLiteral) => {
      await expect(
        javaScriptTool.execute({
          code: `return {
            defaultMatches: await tools.search(${queryLiteral}),
            limitedMatches: await tools.search(${queryLiteral}, { limit: 2 }),
            schemaMatches: await tools.search(${queryLiteral}, { includeInputSchema: true, limit: 1 }),
          }`,
        }),
      ).resolves.toEqual({
        defaultMatches: [
          {
            reference: { namespace: 'git.hub', name: 'echo-value' },
            description: 'Echoes its input',
          },
          {
            reference: { namespace: 'git.hub', name: 'same' },
            description: 'Returns its exact identity',
          },
          {
            reference: { namespace: 'git.hub', name: 'wait' },
            description: 'Resolves asynchronously',
          },
          {
            reference: { namespace: 'other', name: 'same' },
            description: 'Returns its exact identity',
          },
          {
            reference: { namespace: 'odd namespace', name: 'slash/name' },
            description: 'Requires bracket notation',
          },
          {
            reference: {
              namespace: 'stale.namespace',
              name: 'temporary-tool',
            },
            description: 'Can become stale',
          },
        ],
        limitedMatches: [
          {
            reference: { namespace: 'git.hub', name: 'echo-value' },
            description: 'Echoes its input',
          },
          {
            reference: { namespace: 'git.hub', name: 'same' },
            description: 'Returns its exact identity',
          },
        ],
        schemaMatches: [
          {
            reference: { namespace: 'git.hub', name: 'echo-value' },
            description: 'Echoes its input',
            inputSchema: {
              type: 'object',
              properties: {
                value: { type: 'number', description: 'Value to echo' },
              },
              required: ['value'],
              additionalProperties: false,
            },
          },
        ],
      });
    },
  );

  it.each([
    {
      count: 25_000,
      code: 'return await tools.listTools()',
      error: /Provider response exceeds 1048576 bytes/,
    },
    {
      count: 6_000,
      code: 'return await tools.listTools()',
      error: /Output exceeds 262144 bytes/,
    },
    {
      count: 60_000,
      code: 'return await tools.listNamespaces()',
      error: /Provider response exceeds 1048576 bytes/,
    },
  ])(
    'enforces byte limits on snapshot enumeration ($code with $count tools) while allowing bounded limits',
    async ({ count, code, error }) => {
      vi.spyOn(provider, 'snapshot').mockResolvedValue({
        namespaces: [
          {
            name: 'bulk.namespace',
            capabilities: Array.from({ length: count }, (_, index) => ({
              name: `capability-${String(index).padStart(6, '0')}`,
            })),
          },
        ],
      });
      await expect(javaScriptTool.execute({ code })).rejects.toThrow(error);
      await expect(
        javaScriptTool.execute({
          code: 'return await tools.listTools({ namespace: "bulk.namespace", limit: 2 })',
        }),
      ).resolves.toEqual([
        {
          reference: {
            namespace: 'bulk.namespace',
            name: 'capability-000000',
          },
        },
        {
          reference: {
            namespace: 'bulk.namespace',
            name: 'capability-000001',
          },
        },
      ]);
    },
  );

  it('requires explicit output to expose an awaited MCP result', async () => {
    await expect(
      javaScriptTool.execute({
        code: `await mcp['git.hub']['echo-value']({ value: 42 });`,
      }),
    ).resolves.toBeNull();
    await expect(
      javaScriptTool.execute({
        code: `return await mcp['git.hub']['echo-value']({ value: 42 });`,
      }),
    ).resolves.toEqual({ value: 42 });
    expect(provider.invoked).toHaveLength(2);
  });

  it('returns schemas through the real worker and invokes without describe', async () => {
    const matches = await javaScriptTool.execute({
      code: `globalThis.matches = await tools.search('echo', { includeInputSchema: true, limit: 1 }); return globalThis.matches;`,
    });
    expect(matches).toEqual([
      {
        reference: { namespace: 'git.hub', name: 'echo-value' },
        description: 'Echoes its input',
        inputSchema: {
          type: 'object',
          properties: {
            value: { type: 'number', description: 'Value to echo' },
          },
          required: ['value'],
          additionalProperties: false,
        },
      },
    ]);
    expect(provider.searches).toEqual([
      { query: 'echo', options: { includeInputSchema: true, limit: 1 } },
    ]);
    await expect(
      javaScriptTool.execute({
        code: `const { namespace, name } = globalThis.matches[0].reference; return await mcp[namespace][name]({ value: 42 });`,
      }),
    ).resolves.toEqual({ value: 42 });
    expect(provider.invoked).toEqual([
      { namespace: 'git.hub', name: 'echo-value' },
    ]);
    expect(provider.described).toEqual([]);
  });

  it('keeps compact results, supports false, and omits unavailable schemas', async () => {
    const expected = [
      {
        reference: { namespace: 'git.hub', name: 'echo-value' },
        description: 'Echoes its input',
      },
    ];
    for (const options of ['', ', { includeInputSchema: false }']) {
      await expect(
        javaScriptTool.execute({
          code: `return await tools.search('echo'${options})`,
        }),
      ).resolves.toEqual(expected);
    }
    await expect(
      javaScriptTool.execute({
        code: `return await tools.search('asynchronously', { includeInputSchema: true })`,
      }),
    ).resolves.toEqual([
      {
        reference: { namespace: 'git.hub', name: 'wait' },
        description: 'Resolves asynchronously',
      },
    ]);
    const rich = await javaScriptTool.execute({
      code: `return await tools.search('echo', { includeInputSchema: true })`,
    });
    const details = await javaScriptTool.execute({
      code: `return await tools.describe({ namespace: 'git.hub', name: 'echo-value' })`,
    });
    expect(rich).toEqual([details]);
  });

  it.each([
    { size: 1_048_576, error: /Provider response exceeds 1048576 bytes/ },
    { size: 262_144, error: /Output exceeds/ },
  ])(
    'keeps schema search byte limits for $size-byte schemas',
    async ({ size, error }) => {
      vi.spyOn(provider, 'search').mockResolvedValue([
        {
          reference: { namespace: 'git.hub', name: 'echo-value' },
          inputSchema: { type: 'object', description: 'x'.repeat(size) },
        },
      ]);
      await expect(
        javaScriptTool.execute({
          code: `return await tools.search('echo', { includeInputSchema: true })`,
        }),
      ).rejects.toThrow(error);
      expect(provider.invoked).toEqual([]);
    },
  );

  it.each([
    'tools.listNamespaces(null)',
    'tools.listNamespaces([])',
    'tools.listNamespaces("git.hub")',
    'tools.listNamespaces({ limit: 0 })',
    'tools.listNamespaces({ limit: -1 })',
    'tools.listNamespaces({ limit: 1.5 })',
    'tools.listNamespaces({ limit: "2" })',
    'tools.listNamespaces({}, {})',
    'tools.listTools(null)',
    'tools.listTools([])',
    'tools.listTools("")',
    'tools.listTools({ namespace: "" })',
    'tools.listTools({ namespace: "   " })',
    'tools.listTools({ namespace: 123 })',
    'tools.listTools({ limit: 0 })',
    'tools.listTools({ limit: -1 })',
    'tools.listTools({ limit: 1.5 })',
    'tools.listTools({ limit: "2" })',
    'tools.listTools({}, {})',
    'tools.search()',
    'tools.search({ query: "deployment" })',
    'tools.search("deployment", null)',
    'tools.search("deployment", [])',
    'tools.search("deployment", 5)',
    'tools.search("deployment", { limit: 0 })',
    'tools.search("deployment", { limit: -1 })',
    'tools.search("deployment", { limit: 1.5 })',
    'tools.search("deployment", { limit: NaN })',
    'tools.search("deployment", { limit: Infinity })',
    'tools.search("deployment", { limit: "5" })',
    'tools.search("deployment", { includeInputSchema: "true" })',
    'tools.search("deployment", { includeInputSchema: null })',
    'tools.search("deployment", { includeInputSchema: true, limit: 21 })',
    'tools.describe("git.hub.echo-value")',
    'tools.describe({ namespace: "git.hub" })',
    'tools.describe({ namespace: "", name: "echo-value" })',
    'tools.describe({ namespace: "git.hub", name: " " })',
    'mcp["git.hub"]["echo-value"]()',
    'mcp["git.hub"]["echo-value"]([])',
    'mcp["git.hub"]["echo-value"](null)',
    'mcp["git.hub"]["echo-value"](Infinity)',
  ])(
    'explains malformed call without sending a provider request: %s',
    async (code) => {
      await javaScriptTool.execute({ code: 'globalThis.preserved = 42' });
      await expect(
        javaScriptTool.execute({ code: `return await ${code}` }),
      ).rejects.toThrow(/tools\.(search|describe|listNamespaces|listTools)\(/);
      expect(provider.searches).toEqual([]);
      expect(provider.described).toEqual([]);
      expect(provider.invoked).toEqual([]);
      await expect(
        javaScriptTool.execute({ code: 'return globalThis.preserved' }),
      ).resolves.toBe(42);
    },
  );

  it('preserves globalThis values and functions across executions', async () => {
    await expect(
      javaScriptTool.execute({
        code: `globalThis.secret = 41; globalThis.increment = value => value + 1`,
      }),
    ).resolves.toBeNull();
    await expect(
      javaScriptTool.execute({
        code: `return globalThis.increment(globalThis.secret)`,
      }),
    ).resolves.toBe(42);
  });

  it('keeps top-level declarations execution-local', async () => {
    await javaScriptTool.execute({ code: `const local = 1; return local` });
    await expect(
      javaScriptTool.execute({ code: `return typeof local` }),
    ).resolves.toBe('undefined');
  });

  it('preserves exact names and supports parallel provider calls', async () => {
    const result = await javaScriptTool.execute({
      code: `return await Promise.all([
        mcp['git.hub']['echo-value']({ value: 1 }),
        mcp.other.same({ value: 2 }),
        mcp['odd namespace']['slash/name']({ value: 3 }),
      ])`,
    });
    expect(result).toMatchObject([
      { value: 1 },
      { reference: { namespace: 'other', name: 'same' } },
      { value: 3 },
    ]);
  });

  it('refreshes namespaces and rejects retained stale wrappers', async () => {
    await javaScriptTool.execute({
      code: `globalThis.stale = mcp['stale.namespace']['temporary-tool']`,
    });
    provider.remove({
      namespace: 'stale.namespace',
      name: 'temporary-tool',
    });
    await expect(
      javaScriptTool.execute({
        code: `return { current: typeof mcp['stale.namespace'], retained: typeof globalThis.stale }`,
      }),
    ).resolves.toEqual({ current: 'undefined', retained: 'function' });
    await expect(
      javaScriptTool.execute({ code: `return await globalThis.stale({})` }),
    ).rejects.toThrow(/unavailable/);
  });

  it('resets explicit state on demand', async () => {
    await javaScriptTool.execute({
      code: `globalThis.secret = 1`,
    });
    await javaScriptTool.reset();
    await expect(
      javaScriptTool.execute({ code: `return typeof globalThis.secret` }),
    ).resolves.toBe('undefined');
  });

  it('isolates separate JavaScriptTool instances', async () => {
    const other = createJavaScriptTool({ logging, provider, workerUrl });
    await other.start();
    try {
      await javaScriptTool.execute({
        code: `globalThis.secret = 1`,
      });
      await expect(
        other.execute({ code: `return typeof globalThis.secret` }),
      ).resolves.toBe('undefined');
    } finally {
      await other.close();
    }
  });

  it('serializes concurrent executions in FIFO order', async () => {
    await javaScriptTool.execute({
      code: `globalThis.order = []`,
    });
    const first = javaScriptTool.execute({
      code: `globalThis.order.push(1); await mcp['git.hub'].wait({}); globalThis.order.push(2); return globalThis.order`,
    });
    const second = javaScriptTool.execute({
      code: `globalThis.order.push(3); return globalThis.order`,
    });
    await expect(first).resolves.toEqual([1, 2]);
    await expect(second).resolves.toEqual([1, 2, 3]);
  });

  it('does not run a queued execution aborted before it starts', async () => {
    const active = javaScriptTool.execute({
      code: `await mcp['git.hub'].wait({})`,
    });
    const controller = new AbortController();
    const queued = javaScriptTool.execute({
      code: `globalThis.ran = true`,
      signal: controller.signal,
    });
    controller.abort(new Error('cancelled'));
    await active;
    await expect(queued).rejects.toThrow(/cancelled/);
    await expect(
      javaScriptTool.execute({ code: `return typeof globalThis.ran` }),
    ).resolves.toBe('undefined');
  });

  it('recovers with an empty context after active cancellation', async () => {
    await javaScriptTool.execute({
      code: `globalThis.secret = 1`,
    });
    const controller = new AbortController();
    const execution = javaScriptTool.execute({
      code: `await mcp['git.hub'].wait({})`,
      signal: controller.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    controller.abort(new Error('cancelled'));
    await expect(execution).rejects.toThrow(/cancelled/);
    await expect(
      javaScriptTool.execute({ code: `return typeof globalThis.secret` }),
    ).resolves.toBe('undefined');
  });

  it('preserves state after ordinary guest and provider errors', async () => {
    await javaScriptTool.execute({
      code: `globalThis.secret = 1`,
    });
    await expect(
      javaScriptTool.execute({ code: `throw new Error('guest failure')` }),
    ).rejects.toThrow(/guest failure/);
    await expect(
      javaScriptTool.execute({
        code: `return await mcp['stale.namespace']['temporary-tool']({})`,
      }),
    ).resolves.toEqual({});
    await expect(
      javaScriptTool.execute({ code: `return globalThis.secret` }),
    ).resolves.toBe(1);
  });

  describe('execution results', () => {
    it.each(['void 0', 'return undefined'])(
      'returns null without emissions for %s',
      async (code) => {
        await expect(javaScriptTool.execute({ code })).resolves.toBeNull();
      },
    );

    it('removes output and exposes a frozen console API', async () => {
      await expect(
        javaScriptTool.execute({
          code: `return {
            output: typeof output,
            consoleFrozen: Object.isFrozen(console),
            logFrozen: Object.isFrozen(console.log),
            logType: typeof console.log,
          }`,
        }),
      ).resolves.toEqual({
        output: 'undefined',
        consoleFrozen: true,
        logFrozen: true,
        logType: 'function',
      });
    });

    it('captures zero and variadic console arguments', async () => {
      await expect(
        javaScriptTool.execute({
          code: `console.log(); console.log('value', 1, true)`,
        }),
      ).resolves.toEqual(['', 'value 1 true']);
    });

    it('captures one console line directly', async () => {
      await expect(
        javaScriptTool.execute({ code: `console.log('value', 1)` }),
      ).resolves.toBe('value 1');
    });

    it('aggregates console lines in order', async () => {
      await expect(
        javaScriptTool.execute({
          code: `console.log('first'); console.log({ second: true })`,
        }),
      ).resolves.toEqual(['first', '{ second: true }']);
    });

    it('formats placeholders and preserves unused arguments', async () => {
      await expect(
        javaScriptTool.execute({
          code: `console.log('text=%s int=%i float=%f object=%o %%', 'x', '12.9', '2.5', { ok: true }, 'tail')`,
        }),
      ).resolves.toBe('text=x int=12 float=2.5 object={ ok: true } % tail');
    });

    it('renders arbitrary JavaScript values as text', async () => {
      await expect(
        javaScriptTool.execute({
          code: `console.log(undefined, 1n, Symbol('x'), function demo() {}, new Error('boom'), NaN, Infinity, [1, 'x'], { ok: true })`,
        }),
      ).resolves.toBe(
        `undefined 1n Symbol(x) [Function: demo] Error: boom NaN Infinity [ 1, "x" ] { ok: true }`,
      );
    });

    it('bounds inspection, marks cycles, and does not invoke getters', async () => {
      await expect(
        javaScriptTool.execute({
          code: `
            let getterCalls = 0;
            const accessor = {};
            Object.defineProperty(accessor, 'value', { enumerable: true, get() { getterCalls += 1; return 1; } });
            const cyclic = {}; cyclic.self = cyclic;
            const deep = { a: { b: { c: { d: { e: 1 } } } } };
            console.log(accessor, cyclic, deep, Array.from({ length: 51 }, (_, index) => index));
            return getterCalls;
          `,
        }),
      ).resolves.toEqual([
        `{ value: [Getter] } { self: [Circular] } { a: { b: { c: { d: [Object] } } } } [ ${Array.from(
          { length: 50 },
          (_, index) => index,
        ).join(', ')}, ... 1 more items ]`,
        0,
      ]);
    });

    it('contains inspection failures in the captured line', async () => {
      await expect(
        javaScriptTool.execute({
          code: `console.log(new Proxy({}, { ownKeys() { throw new Error('nope'); } }))`,
        }),
      ).resolves.toBe('[Uninspectable: nope]');
    });

    it('treats a return value as the final emission', async () => {
      await expect(
        javaScriptTool.execute({ code: 'return { value: 1 }' }),
      ).resolves.toEqual({ value: 1 });
      await expect(
        javaScriptTool.execute({
          code: `console.log('starting'); return { done: true }`,
        }),
      ).resolves.toEqual(['starting', { done: true }]);
      await expect(
        javaScriptTool.execute({ code: 'return null' }),
      ).resolves.toBeNull();
    });

    it('supports async return values after provider calls', async () => {
      await expect(
        javaScriptTool.execute({
          code: `return await mcp['git.hub']['echo-value']({ returned: true })`,
        }),
      ).resolves.toEqual({ returned: true });
    });

    it.each([
      'return () => undefined',
      'return 1n',
      'return Infinity',
      `const value = {}; value.self = value; return value`,
    ])('rejects non-JSON result values from %s', async (code) => {
      await expect(javaScriptTool.execute({ code })).rejects.toThrow();
    });

    it('enforces the byte limit across aggregated emissions', async () => {
      await expect(
        javaScriptTool.execute({
          code: `console.log('x'.repeat(140_000)); console.log('x'.repeat(140_000))`,
        }),
      ).rejects.toThrow(/Output exceeds/);
    });

    it('reports the produced size and keeps globalThis after an output overflow', async () => {
      await expect(
        javaScriptTool.execute({
          code: `globalThis.kept = 'x'.repeat(300_000); return globalThis.kept`,
        }),
      ).rejects.toThrow(
        /^Output exceeds 262144 bytes: this execution produced at least 300002 bytes .* All of its output was discarded/,
      );
      await expect(
        javaScriptTool.execute({ code: 'return globalThis.kept.length' }),
      ).resolves.toBe(300_000);
    });

    it('fails an output overflow even when guest code catches it', async () => {
      await javaScriptTool.execute({ code: 'globalThis.saved = 42' });
      await expect(
        javaScriptTool.execute({
          code: `try { console.log('x'.repeat(300_000)); } catch {} console.log('after'); return 'done'`,
        }),
      ).rejects.toThrow(/^Output exceeds 262144 bytes/);
      await expectSaved();
    });

    it('attaches returned MCP images outside the text limit', async () => {
      const result = await javaScriptTool.execute({
        code: `const data = 'A'.repeat(400_000); return { content: [{ type: 'image', mimeType: 'image/jpeg', data }, { type: 'text', text: 'shot' }] }`,
      });
      expect(result).toMatchObject({
        content: [{ type: 'image', mimeType: 'image/jpeg' }, { text: 'shot' }],
      });
    });

    it('bounds attached image payloads', async () => {
      await expect(
        javaScriptTool.execute({
          code: `const data = 'A'.repeat(1_048_576); return Array.from({ length: 5 }, () => ({ type: 'image', mimeType: 'image/png', data }))`,
        }),
      ).rejects.toThrow(/^Attached images exceed 4194304 bytes/);
    });

    it('discards partial emissions when execution fails', async () => {
      await expect(
        javaScriptTool.execute({
          code: `console.log('partial'); throw new Error('failed')`,
        }),
      ).rejects.toThrow(/failed/);
      await expect(javaScriptTool.execute({ code: 'return 3' })).resolves.toBe(
        3,
      );
    });
  });

  it('preserves own __proto__ properties in MCP results', async () => {
    const payload = JSON.parse('{"__proto__":{"polluted":true},"normal":1}');
    vi.spyOn(provider, 'invoke').mockResolvedValue(payload);
    await expect(
      javaScriptTool.execute({
        code: `
      const res = await mcp['git.hub']['echo-value']({ value: 1 });
      return { res, own: Object.prototype.hasOwnProperty.call(res, '__proto__') };
    `,
      }),
    ).resolves.toEqual({ res: payload, own: true });
  });

  it('recovers from guest stack overflow and preserves prior global state', async () => {
    await javaScriptTool.execute({ code: 'globalThis.saved = { value: 7 };' });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await expect(
        javaScriptTool.execute({
          code: 'const recurse = () => 1 + recurse(); return recurse();',
        }),
      ).rejects.toMatchObject({
        name: 'RangeError',
        message: expect.stringContaining('Maximum call stack size exceeded'),
      });
    }
    await expect(javaScriptTool.execute({ code: 'return 42' })).resolves.toBe(
      42,
    );
    await expect(
      javaScriptTool.execute({ code: 'return globalThis.saved' }),
    ).resolves.toEqual({ value: 7 });
  });

  it('runs a representative tool-heavy script with discovery and runtime globals', async () => {
    const result = await javaScriptTool.execute({
      code: `
      const namespaces = await tools.listNamespaces();
      const matches = await tools.search('echo', { includeInputSchema: true });
      const { namespace, name } = matches[0].reference;
      const description = await tools.describe({ namespace, name });
      const url = new URL('/echo?value=3', 'https://example.com');
      const params = new URLSearchParams(url.search);
      const headers = new Headers({ 'Content-Type': 'application/json' });
      async function run(value) {
        function prepare() { return structuredClone({ value }); }
        return await mcp[namespace][name](prepare());
      }
      const parallel = await Promise.all([run(Number(params.get('value'))), run(4), run(5)]);
      const first = await run(parallel.reduce((sum, item) => sum + item.value, 0));
      const second = await run(first.value * 2);
      const decoded = new TextDecoder().decode(Uint8Array.fromBase64('YWJj'));
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(decoded))).toHex();
      console.log('completed %d calls', parallel.length + 2);
      return { discovered: namespaces.some(entry => entry.namespace === namespace),
        schemaMatches: JSON.stringify(matches[0].inputSchema) === JSON.stringify(description.inputSchema),
        contentType: headers.get('content-type'), parallel, second, decoded, digest };
    `,
    });
    expect(result).toEqual([
      'completed 5 calls',
      {
        discovered: true,
        schemaMatches: true,
        contentType: 'application/json',
        parallel: [{ value: 3 }, { value: 4 }, { value: 5 }],
        second: { value: 24 },
        decoded: 'abc',
        digest:
          'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
      },
    ]);
    expect(provider.searches).toEqual([
      { query: 'echo', options: { includeInputSchema: true } },
    ]);
    expect(provider.described).toEqual([
      { namespace: 'git.hub', name: 'echo-value' },
    ]);
    expect(provider.invoked).toEqual(
      Array.from({ length: 5 }, () => ({
        namespace: 'git.hub',
        name: 'echo-value',
      })),
    );
  });

  it('does not expose ambient Node authority', async () => {
    await expect(
      javaScriptTool.execute({
        code: `return { process: typeof process, require: typeof require, Buffer: typeof Buffer, fetch: typeof fetch }`,
      }),
    ).resolves.toEqual({
      process: 'undefined',
      require: 'undefined',
      Buffer: 'undefined',
      fetch: 'undefined',
    });
  });
});
