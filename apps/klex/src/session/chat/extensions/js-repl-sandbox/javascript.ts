import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getAsset, isSea } from 'node:sea';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';

import type { ToolSet } from 'ai';
import z from 'zod';

import type { ModuleLogger, RootLogger } from '@stagewise/logger';

import { MAX_PROJECTED_SANDBOX_IMAGES } from '@/session/chat/utils/project-sandbox-media';
import { isAlwaysForbiddenTelemetryAttribute } from '@/telemetry-policy';
import {
  assertJsonValue,
  type JsonValue,
  type ToolProvider,
  type ToolRequestContext,
  type ToolSnapshot,
} from '@/tool-provider';

import { assertOutputWithinLimits } from './output-budget';
import {
  type ProviderRequest,
  parseWorkerMessage,
  type WorkerMessage,
} from './protocol';
import { assertSerializedSize, toSerializedError } from './serialization';

export const JAVASCRIPT_SANDBOX_LIMITS = Object.freeze({
  cpuTimeMs: 10_000,
  providerRequestTimeoutMs: 45_000,
  wallTimeMs: 180_000,
  memoryBytes: 64 * 1024 * 1024,
  stackBytes: 256 * 1024,
  sourceBytes: 64 * 1024,
  maximumRequests: 50,
  maximumConcurrentRequests: 8,
  maximumProviderResponseBytes: 1024 * 1024,
  maximumOutputBytes: 256 * 1024,
  maximumImageBytes: 4 * 1024 * 1024,
  workerOldGenerationMb: 64,
  workerStackMb: 2,
});

export type JavaScriptSandboxLimits = {
  [Key in keyof typeof JAVASCRIPT_SANDBOX_LIMITS]: number;
};

export interface JavaScriptExecution {
  code: string;
  context?: ToolRequestContext;
  signal?: AbortSignal;
}

/**
 * A session-owned JavaScript tool with serialized executions and strict JSON
 * results. Explicit `globalThis` assignments persist until reset, fatal
 * recovery, or close. Executions normalize zero emissions to `null`, return one
 * emission directly, and aggregate multiple emissions in order.
 *
 * See this module's `README.md` for the guest API, lifecycle, and isolation model.
 */
export interface JavaScriptTool {
  start(): Promise<void>;
  execute(input: JavaScriptExecution): Promise<JsonValue>;
  reset(): Promise<void>;
  readonly tools: ToolSet;
  close(): Promise<void>;
  /** Sets the session ID for associating tool calls with sessions. */
  sessionId: string | undefined;
}

export interface JavaScriptToolDependencies {
  logging: RootLogger;
  provider: ToolProvider;
  workerUrl?: URL;
  limits?: Partial<JavaScriptSandboxLimits>;
}

class JavaScriptToolModule implements JavaScriptTool {
  private worker: Worker | undefined;
  private workerTempDir: string | undefined;
  private activeAbort: AbortController | undefined;
  private queue: Promise<void> = Promise.resolve();
  private started = false;
  private closed = false;
  sessionId: string | undefined;

  readonly tools: ReturnType<JavaScriptToolModule['createTools']>;

  private createTools() {
    return {
      runInSandbox: {
        description:
          'Run JavaScript. Top-level await and return work. Discovery and MCP calls return Promises; await them. console.log captures text; return emits JSON. Awaiting a call alone does not expose its result to you: return the result or log the information you need. Top-level declarations are execution-local; persist state explicitly on globalThis between calls. Enumerate connected MCP namespaces and their tool names from the current runtime snapshot with tools.listNamespaces(options?: { limit?: number }), which resolves to [{ namespace, tools: [name, ...] }], or enumerate every available tool reference with tools.listTools(options?: { namespace?: string, limit?: number }), which resolves to [{ reference: { namespace, name } }]. Those exact namespace and name strings are the references used with tools.describe({ namespace, name }) and mcp[namespace][name](input). When you have a search term, discover with tools.search(query: string, options?: { limit?: number, includeInputSchema?: boolean }), e.g. globalThis.deploymentTools = await tools.search("deployment", { limit: 5, includeInputSchema: true }); return globalThis.deploymentTools; Search resolves to [{ reference: { namespace, name }, description?, inputSchema? }]; input schemas are omitted by default. Empty-query search defaults to 20 results (prefer tools.listNamespaces() or tools.listTools() for lightweight enumeration without descriptions); schema-inclusive search defaults to 5 results, maximum 20; limits must be positive integers. Inspect returned results. If none is relevant, refine the query or enumerate with tools.listNamespaces() / tools.listTools(). In a later execution select a relevant reference from globalThis.deploymentTools and assign its exact namespace and name in that execution. Inspect inputSchema to skip describe; use return await tools.describe({ namespace, name }) for missing schemas, full details or outputSchema. To invoke, assign the selected reference fields to namespace and name and construct input in that execution, then use return await mcp[namespace][name](input) with a JSON object matching the schema. Never guess names or arguments, pass schemas as inputs, or blindly invoke the first match. ' +
          `Console text plus returned JSON is capped at ${this.limits.maximumOutputBytes / 1024} KiB per execution; up to ${MAX_PROJECTED_SANDBOX_IMAGES} returned MCP images (${this.limits.maximumImageBytes / 1024 / 1024} MiB of base64 in total) are attached outside that cap, and further images count as text. Exceeding a cap fails the execution and discards all its output, so return only the fields, counts or slices you need. ` +
          `Limits: ${this.limits.cpuTimeMs / 1000}s cumulative synchronous JavaScript CPU time (MCP I/O waits excluded), ${this.limits.providerRequestTimeoutMs / 1000}s per MCP call, and ${this.limits.wallTimeMs / 1000}s overall wall time. MCP responses over ${this.limits.maximumProviderResponseBytes / 1024 / 1024} MiB reject that call. Normal errors and recoverable limits, including output overflows and per-call timeouts, preserve globalThis. Output overflows fail the execution even if caught. Fatal worker resets clear globalThis and explicitly warn in the error message.`,
        inputSchema: z.object({
          code: z
            .string()
            .max(this.limits.sourceBytes)
            .refine(
              (code) =>
                Buffer.byteLength(code, 'utf8') <= this.limits.sourceBytes,
              `Source exceeds ${this.limits.sourceBytes} bytes`,
            )
            .describe(
              `JavaScript to execute, at most ${this.limits.sourceBytes} bytes.`,
            ),
        }),
        outputSchema: z
          .json()
          .describe('Console lines and returned JSON, in execution order.'),
        execute: async ({ code }, options) =>
          this.execute({
            code,
            signal: options.abortSignal,
            context: options.context as ToolRequestContext | undefined,
          }),
      },
    } satisfies ToolSet;
  }

  constructor(
    private readonly deps: {
      logger: ModuleLogger;
      provider: ToolProvider;
      workerUrl?: URL;
    },
    private readonly limits: JavaScriptSandboxLimits,
  ) {
    this.tools = this.createTools();
  }

  async start(): Promise<void> {
    if (this.started) return;
    if (this.closed) throw new Error('JavaScript tool is closed');
    this.started = true;
    try {
      await this.ensureWorker();
      this.deps.logger.info('JavaScript tool started');
    } catch (error) {
      this.started = false;
      await this.invalidateWorker();
      throw error;
    }
  }

  execute(input: JavaScriptExecution): Promise<JsonValue> {
    if (!this.started || this.closed)
      return Promise.reject(new Error('JavaScript tool is not started'));
    if (Buffer.byteLength(input.code, 'utf8') > this.limits.sourceBytes) {
      return Promise.reject(
        new Error(`Source exceeds ${this.limits.sourceBytes} bytes`),
      );
    }
    return this.enqueue(() => this.executeNow(input));
  }

  reset(): Promise<void> {
    if (!this.started || this.closed)
      return Promise.reject(new Error('JavaScript tool is not started'));
    return this.enqueue(async () => {
      await this.invalidateWorker();
      await this.ensureWorker();
      this.deps.logger.info('JavaScript tool reset');
    });
  }

  async close(): Promise<void> {
    if (!this.started) return;
    this.closed = true;
    this.started = false;
    this.activeAbort?.abort(new Error('JavaScript tool closed'));
    await this.queue.catch(() => undefined);
    await this.invalidateWorker();
    this.deps.logger.info('JavaScript tool stopped');
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation, operation);
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async ensureWorker(): Promise<Worker> {
    if (this.worker) return this.worker;
    const { url, tempDir } = this.deps.workerUrl
      ? { url: this.deps.workerUrl, tempDir: undefined }
      : resolveWorkerUrl();
    this.workerTempDir = tempDir;
    const worker = new Worker(url, {
      resourceLimits: {
        maxOldGenerationSizeMb: this.limits.workerOldGenerationMb,
        stackSizeMb: this.limits.workerStackMb,
      },
    });
    this.worker = worker;
    try {
      await new Promise<void>((resolve, reject) => {
        const cleanup = () => {
          worker.off('message', onMessage);
          worker.off('error', onError);
          worker.off('exit', onExit);
        };
        const fail = (error: unknown) => {
          cleanup();
          reject(error);
        };
        const onError = (error: Error) => fail(error);
        const onExit = (code: number) =>
          fail(new Error(`JavaScript sandbox Worker exited with code ${code}`));
        const onMessage = (value: unknown) => {
          try {
            const message = parseWorkerMessage(value);
            if (message.type === 'failure') {
              fail(
                Object.assign(new Error(message.error.message), {
                  name: message.error.name,
                }),
              );
              return;
            }
            if (message.type !== 'ready') return;
            cleanup();
            resolve();
          } catch (error) {
            fail(error);
          }
        };
        worker.on('message', onMessage);
        worker.once('error', onError);
        worker.once('exit', onExit);
        worker.postMessage({
          type: 'initialize',
          memoryBytes: this.limits.memoryBytes,
          stackBytes: this.limits.stackBytes,
        });
      });
      return worker;
    } catch (error) {
      await this.invalidateWorker();
      throw error;
    }
  }

  private async invalidateWorker(): Promise<void> {
    const worker = this.worker;
    this.worker = undefined;
    // Capture and clear temp-dir ownership synchronously before awaiting
    // terminate(). A fatal execution fires invalidateWorker() without
    // awaiting it (see finish() in runExecution). The queue then advances to
    // the next execution, which calls ensureWorker() and assigns a new
    // temp dir to this.workerTempDir. If we read this.workerTempDir after
    // the await, we would delete the replacement worker's directory.
    const tempDir = this.workerTempDir;
    this.workerTempDir = undefined;
    if (worker) await worker.terminate();
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  }

  private async executeNow(input: JavaScriptExecution): Promise<JsonValue> {
    if (this.closed) throw new Error('JavaScript tool is closed');
    if (input.signal?.aborted) throw input.signal.reason;
    const executionId = randomUUID();
    const abort = new AbortController();
    const onAbort = () => abort.abort(input.signal?.reason);
    input.signal?.addEventListener('abort', onAbort, { once: true });
    const context = {
      executionId,
      signal: abort.signal,
      ...(this.sessionId ? { sessionId: this.sessionId } : {}),
    };
    this.activeAbort = abort;
    try {
      const snapshot = await this.deps.provider.snapshot(context);
      assertJsonValue(snapshot);
      if (abort.signal.aborted) throw abort.signal.reason;
      const worker = await this.ensureWorker();
      if (abort.signal.aborted) throw abort.signal.reason;
      return await this.runExecution(
        worker,
        executionId,
        input.code,
        snapshot,
        abort,
        input.context,
      );
    } finally {
      if (this.activeAbort === abort) this.activeAbort = undefined;
      input.signal?.removeEventListener('abort', onAbort);
      abort.abort(new Error('Execution finished'));
    }
  }

  private runExecution(
    worker: Worker,
    executionId: string,
    source: string,
    snapshot: ToolSnapshot,
    abort: AbortController,
    outerContext?: ToolRequestContext,
  ): Promise<JsonValue> {
    return new Promise((resolve, reject) => {
      let settled = false;
      let requests = 0;
      let concurrent = 0;
      const deadline = Date.now() + this.limits.wallTimeMs;
      const pendingCleanups = new Set<() => void>();
      const cleanup = () => {
        clearTimeout(timer);
        for (const cancel of pendingCleanups) cancel();
        pendingCleanups.clear();
        worker.off('message', onMessage);
        worker.off('error', onError);
        worker.off('exit', onExit);
        abort.signal.removeEventListener('abort', onAbort);
      };
      const finish = (
        error?: unknown,
        result?: JsonValue,
        invalidate = false,
      ) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (invalidate) {
          const original =
            error instanceof Error ? error : new Error(String(error));
          error = Object.assign(
            new Error(
              original.message +
                ' (Sandbox worker was reset and globalThis state was cleared.)',
              { cause: original },
            ),
            { name: original.name },
          );
          void this.invalidateWorker();
        }
        error === undefined ? resolve(result ?? null) : reject(error);
      };
      const invalidate = (error: unknown) => finish(error, undefined, true);
      const timer = setTimeout(() => {
        abort.abort(new Error('JavaScript execution wall-time limit exceeded'));
        invalidate(new Error('JavaScript execution wall-time limit exceeded'));
      }, this.limits.wallTimeMs);
      const onAbort = () => invalidate(abort.signal.reason);
      const onError = (error: Error) => invalidate(error);
      const onExit = (code: number) =>
        invalidate(
          new Error(`JavaScript sandbox Worker exited with code ${code}`),
        );
      const onMessage = (value: unknown) => {
        let message: WorkerMessage;
        try {
          message = parseWorkerMessage(value);
        } catch (error) {
          invalidate(error);
          return;
        }
        if (message.type === 'ready' || message.executionId !== executionId)
          return;
        if (message.type === 'failure') {
          finish(
            Object.assign(new Error(message.error.message), {
              name: message.error.name,
            }),
            undefined,
            message.fatal,
          );
          return;
        }
        if (message.type === 'complete') {
          try {
            assertOutputWithinLimits(message.result, this.limits);
            finish(undefined, message.result);
          } catch (error) {
            finish(error);
          }
          return;
        }
        const sendError = (error: unknown, code = 'PROVIDER_ERROR') => {
          if (settled) return;
          worker.postMessage({
            type: 'provider-error',
            executionId,
            requestId: message.requestId,
            error: toSerializedError(error, code),
          });
        };
        if (requests >= this.limits.maximumRequests) {
          sendError(
            new Error(
              `Provider request limit exceeded (maximum ${this.limits.maximumRequests} requests per execution)`,
            ),
            'SANDBOX_LIMIT_EXCEEDED',
          );
          return;
        }
        if (concurrent >= this.limits.maximumConcurrentRequests) {
          sendError(
            new Error(
              `Concurrent provider request limit exceeded (maximum ${this.limits.maximumConcurrentRequests} concurrent requests)`,
            ),
            'SANDBOX_LIMIT_EXCEEDED',
          );
          return;
        }
        requests += 1;
        concurrent += 1;
        const requestAbort = new AbortController();
        const interrupted = Promise.withResolvers<never>();
        const cancelRequest = () => {
          requestAbort.abort(
            abort.signal.reason ?? new Error('Execution finished'),
          );
          interrupted.reject(requestAbort.signal.reason);
          release();
        };
        const requestTimer = setTimeout(() => {
          const error = Object.assign(
            new Error(
              `Provider request timed out after ${this.limits.providerRequestTimeoutMs}ms`,
            ),
            { code: 'PROVIDER_TIMEOUT' },
          );
          // Reject the race before notifying a cooperative provider.
          interrupted.reject(error);
          requestAbort.abort(error);
        }, this.limits.providerRequestTimeoutMs);
        let released = false;
        const release = () => {
          if (released) return;
          released = true;
          clearTimeout(requestTimer);
          abort.signal.removeEventListener('abort', cancelRequest);
          pendingCleanups.delete(cancelRequest);
          concurrent -= 1;
        };
        pendingCleanups.add(cancelRequest);
        abort.signal.addEventListener('abort', cancelRequest, { once: true });
        void Promise.race([
          this.dispatch(message.request, {
            ...contextFrom(executionId, requestAbort, this.sessionId),
            executionId: outerContext?.executionId ?? executionId,
            onMcpInvocation: outerContext?.onMcpInvocation,
            onMcpCall: outerContext?.onMcpCall,
          }),
          interrupted.promise,
        ])
          .then((result) => {
            release();
            if (settled) return;
            assertJsonValue(result);
            assertSerializedSize(
              result,
              this.limits.maximumProviderResponseBytes,
              'Provider response',
            );
            worker.postMessage({
              type: 'provider-response',
              executionId,
              requestId: message.requestId,
              result,
            });
          })
          .catch((error: unknown) => {
            release();
            sendError(error);
          });
      };

      abort.signal.addEventListener('abort', onAbort, { once: true });
      worker.on('message', onMessage);
      worker.once('error', onError);
      worker.once('exit', onExit);
      worker.postMessage({
        type: 'execute',
        executionId,
        source,
        snapshot,
        deadline,
        cpuTimeMs: this.limits.cpuTimeMs,
        maximumOutputBytes: this.limits.maximumOutputBytes,
        maximumImageBytes: this.limits.maximumImageBytes,
      });
    });
  }

  private async dispatch(
    request: ProviderRequest,
    context: ToolRequestContext,
  ): Promise<JsonValue> {
    let result: unknown;
    switch (request.operation) {
      case 'search':
        result = await this.deps.provider.search(
          request.query,
          {
            limit: request.limit,
            includeInputSchema: request.includeInputSchema,
          },
          context,
        );
        break;
      case 'describe':
        result = await this.deps.provider.describe(request.reference, context);
        break;
      case 'invoke':
        // Validate and bound the complete input before dispatch. Never store a
        // truncated argument as complete evidence. Credential leaves are absent.
        assertJsonValue(request.input);
        assertSerializedSize(
          request.input,
          this.limits.maximumProviderResponseBytes,
          'Provider invocation input',
        );
        context.signal.throwIfAborted();
        context.onMcpInvocation?.({
          id: randomUUID(),
          executionId: context.executionId,
          namespace: request.reference.namespace,
          name: request.reference.name,
          input: withoutCredentials(request.input) as typeof request.input,
        });
        {
          const settled = context.onMcpCall?.(request.reference);
          try {
            result = await this.deps.provider.invoke(
              request.reference,
              request.input,
              context,
            );
          } finally {
            settled?.();
          }
        }
        break;
    }
    assertJsonValue(result);
    return result;
  }
}

function withoutCredentials(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map(withoutCredentials);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !isAlwaysForbiddenTelemetryAttribute(key))
        .map(([key, entry]) => [key, withoutCredentials(entry)]),
    );
  return value;
}

function contextFrom(
  executionId: string,
  abort: AbortController,
  sessionId?: string,
): ToolRequestContext {
  return {
    executionId,
    signal: abort.signal,
    ...(sessionId ? { sessionId } : {}),
  };
}

function resolveWorkerUrl(): { url: URL; tempDir?: string } {
  if (isSea()) {
    const source = getAsset('javascript-sandbox-worker.js', 'utf8');
    // Node's Worker constructor rejects data: URLs (ERR_WORKER_PATH).
    // Write the embedded worker to a temp .mjs file so it can be loaded as ESM.
    const dir = mkdtempSync(join(tmpdir(), 'klex-worker-'));
    const workerPath = join(dir, 'javascript-sandbox-worker.mjs');
    writeFileSync(workerPath, source, 'utf8');
    return { url: pathToFileURL(workerPath), tempDir: dir };
  }
  return { url: new URL('./javascript-sandbox-worker.js', import.meta.url) };
}

export function createJavaScriptTool(
  deps: JavaScriptToolDependencies,
): JavaScriptTool {
  const limits = { ...JAVASCRIPT_SANDBOX_LIMITS, ...deps.limits };
  for (const [name, value] of Object.entries(limits)) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0)
      throw new TypeError(`${name} must be a positive finite number`);
  }
  return new JavaScriptToolModule(
    {
      logger: deps.logging.child({
        name: 'javascript-tool',
        bindings: { module: 'javascript-tool' },
      }),
      provider: deps.provider,
      workerUrl: deps.workerUrl,
    },
    limits,
  );
}
