import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { encodingCases, encodingErrors } from './encoding.fixture';
import {
  createQuickJsRuntime,
  FatalQuickJsError,
  type PersistentQuickJsRuntime,
  type QuickJsExecutionOptions,
} from './quickjs-runtime';

describe('QuickJS error ownership', () => {
  let runtime: PersistentQuickJsRuntime;

  beforeEach(async () => {
    runtime = await createQuickJsRuntime({
      memoryBytes: 64 * 1024 * 1024,
      stackBytes: 256 * 1024,
    });
  });

  afterEach(() => {
    runtime.dispose();
  });

  function execute(
    source: string,
    request: QuickJsExecutionOptions['request'] = async () => null,
  ) {
    return runtime.execute({
      source,
      snapshot: { namespaces: [] },
      deadline: Date.now() + 5_000,
      cpuTimeMs: 80,
      maximumOutputBytes: 262_144,
      maximumImageBytes: 4 * 1024 * 1024,
      request,
    });
  }

  it('excludes asynchronous I/O waits from the CPU budget', async () => {
    await expect(
      execute(
        'globalThis.saved = 42; await tools.search("slow"); return globalThis.saved',
        async () => {
          await new Promise((resolve) => setTimeout(resolve, 180));
          return [];
        },
      ),
    ).resolves.toBe(42);
    await expect(execute('return globalThis.saved')).resolves.toBe(42);
  });

  it('accumulates CPU slices across asynchronous waits', async () => {
    await expect(
      execute(
        `
      for (let i = 0; i < 4; i++) {
        const start = Date.now();
        while (Date.now() - start < 30) {}
        await tools.search("pause");
      }
    `,
        async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
          return [];
        },
      ),
    ).rejects.toThrow('JavaScript CPU time limit exceeded (80ms)');
  });

  it('interrupts synchronous CPU loops', async () => {
    const started = performance.now();
    await expect(execute('while (true) {}')).rejects.toThrow(
      'JavaScript CPU time limit exceeded (80ms)',
    );
    expect(performance.now() - started).toBeLessThan(1500);
  });

  it.each(['', 'await Promise.resolve();'])(
    'reports a caught fatal interrupt once and rejects its return (%s)',
    async (prefix) => {
      const onFatalLimit = vi.fn();
      const execution = runtime.execute({
        source: `${prefix} try { while (true) {} } catch {} return 'survived'`,
        snapshot: { namespaces: [] },
        deadline: Date.now() + 5000,
        cpuTimeMs: 50,
        maximumOutputBytes: 262_144,
        maximumImageBytes: 4 * 1024 * 1024,
        request: async () => null,
        onFatalLimit,
      });
      await expect(execution).rejects.toThrow(
        'JavaScript CPU time limit exceeded (50ms)',
      );
      expect(onFatalLimit).toHaveBeenCalledTimes(1);
      const error = onFatalLimit.mock.calls[0]?.[0];
      expect(error).toBeInstanceOf(FatalQuickJsError);
      await expect(execution).rejects.toBe(error);
    },
  );

  it('preserves own __proto__ properties in provider results', async () => {
    const payload = JSON.parse('{"__proto__":{"polluted":true},"normal":1}');
    await expect(
      execute(
        `const res = await tools.search('example');
      return { res, own: Object.prototype.hasOwnProperty.call(res, '__proto__') };`,
        async () => payload,
      ),
    ).resolves.toEqual({ res: payload, own: true });
  });

  it('recovers from guest stack overflow', async () => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await expect(
        execute('const recurse = () => 1 + recurse(); return recurse();'),
      ).rejects.toMatchObject({
        name: 'RangeError',
        message: expect.stringContaining('Maximum call stack size exceeded'),
      });
    }
    await expect(execute('return 42')).resolves.toBe(42);
  });

  it('recovers from guest out-of-memory errors', async () => {
    runtime.dispose();
    runtime = await createQuickJsRuntime({
      memoryBytes: 2 * 1024 * 1024,
      stackBytes: 256 * 1024,
    });
    await expect(
      execute(`return 'x'.repeat(10 * 1024 * 1024);`),
    ).rejects.toMatchObject({
      name: 'InternalError',
      message: expect.stringContaining('out of memory'),
    });
    await expect(execute('return 42')).resolves.toBe(42);
  });

  it('preserves syntax errors and accepts a subsequent execution', async () => {
    const request = vi.fn(async () => null);
    await expect(execute('return ();', request)).rejects.toMatchObject({
      name: 'SyntaxError',
      message: expect.stringContaining("unexpected token in expression: ')'"),
    });
    expect(request).not.toHaveBeenCalled();
    await expect(execute('return 42;')).resolves.toBe(42);
  });

  it.each(encodingCases)('supports $name', async ({ code, expected }) => {
    await expect(execute(code)).resolves.toEqual(expected);
  });

  it.each(encodingErrors)(
    'preserves encoding error $name',
    async ({ code, name }) => {
      await expect(execute(code)).rejects.toMatchObject({
        name,
        message: expect.stringMatching(/.+/),
      });
      await expect(execute('return 42')).resolves.toBe(42);
    },
  );

  it.each(['resolve', 'reject'])(
    'ignores late host %s after VM disposal',
    async (settlement) => {
      const pending = Promise.withResolvers<null>();
      const started = Promise.withResolvers<void>();
      const execution = execute('await tools.search("late")', () => {
        started.resolve();
        return pending.promise;
      });
      const rejected = expect(execution).rejects.toThrow('disposed');
      await started.promise;
      runtime.dispose();
      if (settlement === 'resolve') pending.resolve(null);
      else pending.reject(new Error('late rejection'));
      await rejected;
      await expect(execute('return 42')).rejects.toThrow('disposed');
    },
  );

  it.each(['resolve', 'reject'])(
    'rejects unawaited deferreds on late host %s after execution finishes',
    async (settlement) => {
      const pending = Promise.withResolvers<null>();
      await expect(
        execute(
          'globalThis.unawaited = tools.search("late"); return "done";',
          () => pending.promise,
        ),
      ).resolves.toBe('done');
      if (settlement === 'resolve') pending.resolve(null);
      else pending.reject(new Error('late rejection'));
      await new Promise((resolve) => setTimeout(resolve, 0));
      await expect(
        execute('return await globalThis.unawaited'),
      ).rejects.toMatchObject({
        name: 'Error',
        message: 'Execution finished',
      });
    },
  );

  it('preserves primitive rejection strings', async () => {
    await expect(execute(`throw 'primitive failure'`)).rejects.toMatchObject({
      name: 'Error',
      message: 'primitive failure',
    });
  });

  it('preserves pending-job exceptions and accepts a subsequent execution', async () => {
    const request = vi.fn(async () => null);
    await expect(
      execute(
        `
        const promise = Promise.resolve();
        // A throwing species resolve function escapes the reaction job itself,
        // unlike a normal .then callback that only rejects another promise.
        promise.constructor = {
          [Symbol.species]: function(executor) {
            executor(
              () => { throw new Error('pending job failure'); },
              () => { throw new Error('pending job failure'); },
            );
          },
        };
        promise.then(() => 42);
      `,
        request,
      ),
    ).rejects.toMatchObject({
      name: 'Error',
      message: 'pending job failure',
    });
    expect(request).not.toHaveBeenCalled();
    await expect(execute('return 42;')).resolves.toBe(42);
  });

  it('preserves asynchronous provider rejections and accepts a subsequent execution', async () => {
    const request = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      throw new Error('provider unavailable');
    });
    await expect(
      execute('return await tools.search("example");', request),
    ).rejects.toThrow('provider unavailable');
    expect(request).toHaveBeenCalledExactlyOnceWith({
      operation: 'search',
      query: 'example',
    });
    await expect(execute('return 42;')).resolves.toBe(42);
  });
});
