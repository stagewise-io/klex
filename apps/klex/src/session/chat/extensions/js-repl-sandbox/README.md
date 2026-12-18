# JavaScript Tool

The JavaScript tool is the Klex Bot's session-owned orchestration environment. It exposes external tools through a narrow JSON-only `ToolProvider` port without adding every external tool to the model's native AI SDK tool list.

## Ownership and lifecycle

One `JavaScriptTool` owns one Node Worker, QuickJS runtime, and QuickJS context while started.

- `start()` creates the Worker and waits for QuickJS readiness.
- `execute()` queues work in FIFO order; one context never evaluates two executions concurrently.
- `reset()` replaces the Worker/runtime/context and clears guest state while keeping the JavaScript tool usable.
- `close()` aborts active work and disposes owned resources. The injected tool provider and logger are borrowed and are never closed by the JavaScript tool.

Fatal failures such as cancellation, CPU or overall wall-time timeout, Worker exit, malformed protocol, or unrecoverable QuickJS failure invalidate the context. The next execution starts with a fresh empty context and the failed source is not retried. Fatal reset errors explicitly warn that the sandbox worker was reset and globalThis state was cleared. Ordinary guest exceptions, provider rejections (including per-request timeouts), request-count/concurrency limits, and oversized inputs, responses, or output preserve the context. Provider errors are catchable with try/catch; uncaught rejections fail only that execution.

## Persistent state

Guest source is wrapped in an async function. Top-level `await` and `return` work, but top-level declarations are execution-local. Persist state explicitly on `globalThis`:

```js
globalThis.cache = { count: 1 };
globalThis.increment = (value) => value + 1;
return globalThis.cache;
```

Explicit global state survives subsequent `execute()` calls until reset, fatal recovery, or close. Separate `JavaScriptTool` instances remain isolated.

## Guest API

Every execution receives a fresh tool snapshot. The JavaScript tool replaces `globalThis.mcp` with frozen namespaces and wrappers generated from that snapshot. Retained wrappers still pass through the live provider, which remains responsible for authorization and can reject removed capabilities.

```ts
tools.listNamespaces(
  options?: { limit?: number },
): Promise<{ namespace: string; tools: string[] }[]>;

tools.listTools(
  options?: { namespace?: string; limit?: number },
): Promise<{ reference: { namespace: string; name: string } }[]>;

tools.search(
  query: string,
  options?: { limit?: number; includeInputSchema?: boolean },
): Promise<ToolSearchResult[]>;

tools.describe(
  reference: { namespace: string; name: string },
): Promise<ToolDescription>;

mcp[namespace][capability](input: JsonObject): Promise<JsonValue>;

console.log(...data: unknown[]): void;
```

When no search term is known yet, enumerate connected namespaces and tools directly from the per-execution snapshot:

```js
globalThis.namespaces = await tools.listNamespaces();
globalThis.availableTools = await tools.listTools({ limit: 20 });
return {
  namespaces: globalThis.namespaces,
  availableTools: globalThis.availableTools,
};
```

Use bracket notation for tool names so punctuation, dots, slashes, and other exact names are preserved:

```js
const matches = await tools.search('deployment', {
  limit: 5,
  includeInputSchema: true,
});
globalThis.deploymentTools = matches;
return matches;
```

Search takes a positional string, not an object. MCP search matches all query words against names, titles, and descriptions. Compact search returns `{ reference: { namespace, name }, description? }`, omitting schemas by default and retaining its unlimited default result count for non-empty queries (empty or whitespace queries default to 20 results). With `includeInputSchema: true`, results additionally contain the complete registered `inputSchema` when available; the default count is 5, maximum 20. Supplied limits must be positive finite integers, and the flag must be a boolean.

Inspect the returned schemas before calling a tool in a later execution. Select a relevant result from `globalThis.deploymentTools`. Assign its exact reference fields to `namespace` and `name`, and construct `input` with actual arguments matching the schema in the invocation execution. Use `return await mcp[namespace][name](input)` to execute the tool and receive its result. Awaiting a call alone does not expose its result to the model: return the result or log the information needed. Never pass the schema as input or blindly invoke the first match. No extra describe call is needed when the returned input schema is sufficient.

Alternatively, discover without schemas:

```js
globalThis.deploymentTools = await tools.search('deployment', { limit: 5 });
return globalThis.deploymentTools;
```

Inspect the returned results. If none is relevant, refine the query instead of invoking a tool. In a later execution, select the relevant reference from `globalThis.deploymentTools` and assign its exact fields to `namespace` and `name`. Use `return await tools.describe({ namespace, name })` to receive `{ reference, description?, inputSchema?, outputSchema? }`. Top-level declarations from the discovery execution do not survive, but the explicitly persisted results do. Describe remains useful for full details, output schemas, or absent input schemas. Schemas come from the live registry without extra remote calls. Schema contents are never truncated. Existing byte limits still apply; narrow queries or lower result limits if responses are too large.

The frozen `mcp`, `tools`, namespace, and wrapper objects are presentation APIs over the `ToolProvider`;  the Worker does not contain MCP-specific transport or policy logic.

## Execution results

Each `console.log(...data)` call produces one captured text line. Calls accept zero or more normal JavaScript values: arguments are rendered safely and joined with spaces, cycles and deep or large collections are visibly truncated, and getters are not invoked. A leading format string supports `%%`, `%s`, `%d`, `%i`, `%f`, `%o`, and `%O`. Console lines are buffered until execution completes; they do not stream.

A non-`undefined` resolved return value is appended after preceding console lines.

| Results | Tool result |
| --- | --- |
| None, including implicit or explicit `undefined` return | `null` |
| One | The value directly |
| Two or more | An array in execution order |

```js
console.log('starting %s', 'work');
return { done: true };
```

returns:

```json
["starting work", { "done": true }]
```

`console.log()` emits an empty string. `return null` emits JSON `null`; `return undefined` emits nothing. Falling off the end emits nothing, and the last expression is not an implicit result.

Only returned values must be strict JSON: null, booleans, strings, finite numbers, arrays, or plain objects containing only strict JSON. Functions, symbols, bigint, `undefined`, non-finite numbers, cycles, and prototype-bearing objects fail return serialization. Console arguments may contain these values because they are rendered as text. If evaluation throws, captured console lines are discarded and the execution rejects.

## Isolation and limits

QuickJS receives no ambient Node authority: no `process`, `require`, module loader, filesystem, network, environment, credentials, timers, streams, host objects, or shared memory. External actions are possible only through injected capability wrappers.

Default limits are exported as `JAVASCRIPT_SANDBOX_LIMITS`:

- 10 seconds cumulative synchronous JavaScript CPU execution time, excluding async provider I/O waits.
- 45 seconds per async provider request.
- 180 seconds overall execution wall time.
- 64 MiB QuickJS memory.
- 256 KiB QuickJS stack.
- 64 KiB source code.
- 50 provider requests per execution.
- 8 concurrent provider requests.
- 1 MiB serialized provider response or invocation input.
- 256 KiB normalized execution result, excluding attached image payloads.
- 4 MiB of base64 image payloads attached as native images.
- 64 MiB Worker old-generation V8 heap and constrained Worker stack.

The result limit applies to the normalized aggregate so repeated small `console.log()` calls cannot bypass it. MCP image blocks and image resource blobs that the chat attaches as native image parts (at most 8 per result) count toward the image limit instead; further images stay JSON text and count as text. A request replays at most the newest 16 sandbox images from history; older payloads are dropped. Chat Completions adapters receive the images as a user message after the tool results, because their tool messages carry only text. Exceeding either limit rejects the execution with an error naming the bytes produced, and discards all of its output. JSON validation and byte limits are enforced at Worker and parent boundaries. Worker resource limits are defense in depth; QuickJS and the tool-provider boundary provide the primary guest isolation and authority control.

Dependencies may supply partial `JavaScriptSandboxLimits` overrides; every resolved limit must be a positive finite number. Request-count and concurrency rejections carry code `SANDBOX_LIMIT_EXCEEDED`; individual request timeouts carry `PROVIDER_TIMEOUT`. Timed-out requests are aborted and late results are ignored, even if the provider ignores cancellation.
