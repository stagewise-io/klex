import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';

import {
  JSException,
  type JSValueHandle,
  MAX_STACK_SIZE,
  QuickJS,
  type QuickJSOptions,
} from 'quickjs-wasi';

import type { JsonValue } from '@/tool-provider';

import { createNamespaceController, type NamespaceBridge } from './namespace';
import { OutputBudget, type OutputLimits } from './output-budget';
import type { ProviderRequest, ToolSnapshotMessage } from './protocol';

export interface QuickJsExecutionOptions extends OutputLimits {
  source: string;
  snapshot: ToolSnapshotMessage;
  deadline: number;
  cpuTimeMs: number;
  isAborted?(): boolean;
  onFatalLimit?(error: FatalQuickJsError): void;
  request(request: ProviderRequest): Promise<JsonValue>;
}

export interface PersistentQuickJsRuntime {
  execute(options: QuickJsExecutionOptions): Promise<JsonValue>;
  dispose(): void;
}

export interface QuickJsRuntimeOptions {
  memoryBytes: number;
  stackBytes: number;
}

export class FatalQuickJsError extends Error {}

// This Node-only project excludes DOM types; declare just the WASM compiler.
declare const WebAssembly: {
  compile(bytes: Uint8Array): Promise<QuickJSOptions['wasm']>;
};
let compiledModules:
  | Promise<{
      wasm: QuickJSOptions['wasm'];
      extensions: QuickJSOptions['extensions'];
    }>
  | undefined;
function loadModules() {
  compiledModules ??= (async () => {
    let wasm: Uint8Array;
    let encoding: Uint8Array;
    let url: Uint8Array;
    let crypto: Uint8Array;
    let structuredClone: Uint8Array;
    let headers: Uint8Array;
    try {
      // Literal requires let esbuild embed all binaries. Never use ESM WASM
      // imports: Node's native loader tries to resolve the guest 'env' import.
      wasm = require('quickjs-wasi/quickjs.wasm');
      encoding = require('quickjs-wasi/encoding.so');
      url = require('quickjs-wasi/url.so');
      crypto = require('quickjs-wasi/crypto.so');
      structuredClone = require('quickjs-wasi/structured-clone.so');
      headers = require('quickjs-wasi/headers.so');
    } catch {
      const require = createRequire(import.meta.url);
      [wasm, encoding, url, crypto, structuredClone, headers] =
        await Promise.all([
          readFile(require.resolve('quickjs-wasi/quickjs.wasm')),
          readFile(require.resolve('quickjs-wasi/encoding.so')),
          readFile(require.resolve('quickjs-wasi/url.so')),
          readFile(require.resolve('quickjs-wasi/crypto.so')),
          readFile(require.resolve('quickjs-wasi/structured-clone.so')),
          readFile(require.resolve('quickjs-wasi/headers.so')),
        ]);
    }
    return {
      wasm: await WebAssembly.compile(wasm),
      extensions: await Promise.all(
        [
          { name: 'encoding', bytes: encoding },
          { name: 'url', bytes: url },
          { name: 'crypto', bytes: crypto },
          { name: 'structured-clone', bytes: structuredClone },
          { name: 'headers', bytes: headers },
        ].map(async ({ name, bytes }) => ({
          name,
          wasm: await WebAssembly.compile(bytes),
        })),
      ),
    };
  })();
  return compiledModules;
}

export async function createQuickJsRuntime(
  options: QuickJsRuntimeOptions,
): Promise<PersistentQuickJsRuntime> {
  const { wasm, extensions } = await loadModules();
  let interrupt: (() => boolean) | null = null;
  const vm = await QuickJS.create({
    memoryLimit: options.memoryBytes,
    maxStackSize: Math.min(options.stackBytes, MAX_STACK_SIZE),
    wasm,
    extensions,
    interruptHandler: () => interrupt?.() ?? false,
  });
  return new PersistentQuickJsRuntimeModule(
    vm,
    createNamespaceController(vm),
    (handler) => {
      interrupt = handler;
    },
  );
}

class PersistentQuickJsRuntimeModule implements PersistentQuickJsRuntime {
  private active = false;
  private disposed = false;

  constructor(
    private readonly context: QuickJS,
    private readonly namespace: ReturnType<typeof createNamespaceController>,
    private readonly setInterruptHandler: (
      handler: (() => boolean) | null,
    ) => void,
  ) {}

  async execute(options: QuickJsExecutionOptions): Promise<JsonValue> {
    if (this.disposed)
      throw new FatalQuickJsError('QuickJS runtime is disposed');
    if (this.active) throw new FatalQuickJsError('QuickJS runtime is busy');
    this.active = true;
    let cpuElapsedMs = 0;
    let cpuSliceStart: number | undefined;
    let fatalLimit: FatalQuickJsError | undefined;
    const limitError = (): FatalQuickJsError | undefined => {
      if (fatalLimit) return fatalLimit;
      if (options.isAborted?.() === true)
        return new FatalQuickJsError('JavaScript execution cancelled');
      if (Date.now() >= options.deadline)
        return new FatalQuickJsError(
          'JavaScript execution wall-time limit exceeded',
        );
      if (
        cpuElapsedMs +
          (cpuSliceStart === undefined
            ? 0
            : performance.now() - cpuSliceStart) >=
        options.cpuTimeMs
      )
        return new FatalQuickJsError(
          `JavaScript CPU time limit exceeded (${options.cpuTimeMs}ms)`,
        );
      return undefined;
    };
    const runSync = <T>(operation: () => T): T => {
      if (cpuSliceStart !== undefined) return operation();
      cpuSliceStart = performance.now();
      try {
        return operation();
      } finally {
        cpuElapsedMs += performance.now() - cpuSliceStart;
        cpuSliceStart = undefined;
      }
    };
    let fatalReported = false;
    this.setInterruptHandler(() => {
      const exceeded = limitError();
      if (!exceeded) return false;
      fatalLimit = exceeded;
      if (!fatalReported) {
        fatalReported = true;
        options.onFatalLimit?.(exceeded);
      }
      return true;
    });
    const output = new OutputBudget(options);
    let wake: (() => void) | undefined;
    const bridge: NamespaceBridge = {
      runSync,
      request: (request) => {
        const promise = options.request(request);
        void promise.then(
          () => wake?.(),
          () => wake?.(),
        );
        return promise;
      },
      emit: (value) => {
        output.append(value);
      },
      notify: () => {
        wake?.();
      },
    };

    try {
      runSync(() => this.namespace.activate(options.snapshot, bridge));
      const source = createExecutionSource(options.source);
      const promiseHandle = runSync(() =>
        this.context.evalCode(source, 'sandbox.js'),
      );
      try {
        while (true) {
          if (this.disposed)
            throw new FatalQuickJsError('QuickJS runtime is disposed');
          const exceeded = limitError();
          if (exceeded) throw exceeded;
          runSync(() => executeJobs(this.context));
          const status = runSync(() => promiseHandle.promiseState);
          if (status !== 0) {
            const state = await runSync(() =>
              this.context.resolvePromise(promiseHandle),
            );
            if ('error' in state) {
              try {
                throw runSync(() => extractError(this.context, state.error));
              } finally {
                state.error.dispose();
              }
            }
            try {
              runSync(() => {
                const serializedReturn = this.context.dump(state.value);
                if (serializedReturn !== undefined) {
                  if (typeof serializedReturn !== 'string')
                    throw new Error('Invalid serialized return value');
                  output.append(JSON.parse(serializedReturn));
                }
              });
            } finally {
              state.value.dispose();
            }
            break;
          }
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 5);
            wake = () => {
              clearTimeout(timer);
              resolve();
            };
          });
          wake = undefined;
        }
      } finally {
        promiseHandle.dispose();
      }

      const exceeded = limitError();
      if (exceeded) throw exceeded;
      return output.result();
    } catch (caught) {
      let error = caught;
      if (error instanceof JSException) {
        const exception = error;
        try {
          error = extractError(this.context, exception.handle);
        } finally {
          exception.dispose();
        }
      }
      const exceeded = limitError();
      if (exceeded) throw exceeded;
      if (error instanceof FatalQuickJsError) throw error;
      if (
        (error instanceof Error &&
          error.name === 'InternalError' &&
          error.message === 'interrupted') ||
        Date.now() >= options.deadline
      )
        throw new FatalQuickJsError('JavaScript execution interrupted');
      throw error;
    } finally {
      this.namespace.deactivate();
      if (!this.disposed) this.setInterruptHandler(null);
      this.active = false;
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.namespace.dispose();
    this.context.dispose();
  }
}

function createExecutionSource(source: string): string {
  return `(async () => {
    const value = await (async () => { "use strict";\n${source}\n})();
    if (value === undefined) return undefined;
    const seen = new Set();
    const validate = (node, path) => {
      if (node === null || typeof node === 'string' || typeof node === 'boolean') return;
      if (typeof node === 'number') {
        if (Number.isFinite(node)) return;
        throw new TypeError(path + ' must contain a finite number');
      }
      if (typeof node !== 'object')
        throw new TypeError(path + ' contains unsupported type ' + typeof node);
      if (seen.has(node)) throw new TypeError(path + ' contains a cycle');
      seen.add(node);
      if (Array.isArray(node)) {
        for (let index = 0; index < node.length; index += 1)
          validate(node[index], path + '[' + index + ']');
      } else {
        const prototype = Object.getPrototypeOf(node);
        if (prototype !== Object.prototype && prototype !== null)
          throw new TypeError(path + ' must be a plain object');
        for (const key of Object.keys(node)) validate(node[key], path + '.' + key);
      }
      seen.delete(node);
    };
    validate(value, '$');
    return JSON.stringify(value);
  })()`;
}

function executeJobs(vm: QuickJS): void {
  // executePendingJobs currently drops negative return values from the C API.
  const exports = (
    vm as unknown as {
      _getExports(): {
        qjs_is_job_pending(): number;
        qjs_execute_pending_job(): number;
      };
    }
  )._getExports();
  while (exports.qjs_is_job_pending()) {
    if (exports.qjs_execute_pending_job() < 0) {
      const handle = vm.getException();
      try {
        throw extractError(vm, handle);
      } finally {
        handle.dispose();
      }
    }
  }
}

function extractError(vm: QuickJS, handle: JSValueHandle): Error {
  if (vm.typeof(handle) === 'object' && !handle.isNull) {
    const name = handle.getProp('name');
    const message = handle.getProp('message');
    try {
      return Object.assign(
        new Error(
          vm.typeof(message) === 'string'
            ? message.toString()
            : 'JavaScript execution failed',
        ),
        {
          name: vm.typeof(name) === 'string' ? name.toString() : 'Error',
        },
      );
    } finally {
      name.dispose();
      message.dispose();
    }
  }
  return Object.assign(new Error(handle.toString()), { name: 'Error' });
}
