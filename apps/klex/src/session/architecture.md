# Session Architecture

## Overview

Klex has one durable agent with many concurrent model execution units called **sessions**. Sessions are private — the user never manages them directly. Each session owns its own message history, inbox, extension handler, and run loop.

There are two runtime kinds of sessions:

| Kind | MCP | Push notifications | Outside input | Created by |
|------|-----|--------------------|--------------|------------|
| `default` | ✅ | ✅ when composed with the MCP ingress extension | ✅ | `SessionHost` |
| `child` | ❌ | ❌ | Parent extension only | Extension via `createChildSession` |

The `default` session is the main execution unit — it talks to MCP servers, receives push notifications, and runs the agent's main loop. `child` sessions are isolated: no MCP, no push notifications, no outside-world access. Their only input is messages injected by their owner.

## Hierarchy

```
SessionHost
  └─ default session (has MCP access)
       └─ extension handler
            ├─ MCP ingress extension (push notification → inbox wiring)
            └─ extension (can spawn child sessions)
                 └─ child session (isolated — no MCP, no push notifications)
                      └─ extension handler
                           └─ extension (can spawn a grandchild)
```

## SessionHost

Owns exactly one session (the default) and manages its lifecycle. It does not wire push notifications; MCP ingress is owned by an extension in the default session's composition.

Responsibilities:

1. Create the default session with MCP + extensions + session context
2. Handle replacement on self-termination (create new session, re-dispatch pending inbox events)
3. Expose the session as `ConversationHost` for realtime
4. Create the root `sessions` introspection scope

Realtime accepts `SessionHost` as a `ConversationHost` through TypeScript structural typing. Production uses `attachRealtime`, never the exclusive generation lane. The application owns a single correlated interaction bridge shared by the host and default-only realtime-bridge extension. Chat keeps its configured model/fallbacks, memory and execution tools while voice listens and speaks. Host attachment admission, active-call draining and model quiescence are separate. A host composed with the bridge rejects legacy exclusive leases; the old lease primitives remain internal compatibility APIs, not the production realtime route.

### Session replacement

When the default session self-terminates, `SessionHooks.onTerminated` fires. `SessionHost` creates and starts a replacement, re-dispatches pending deferred inbox events, and updates its reference. If a lease request already created the replacement, the termination hook reuses it.

### Push notification → inbox conversion

The MCP ingress extension converts MCP push notifications to `SessionInboxEvent` and feeds them into the session's inbox via `inbox.send()`. Resource-aware ingress may suppress or replace an event when a linked resource is already open and live.

## Session kinds and context

Extensions inspect `sessionContext.kind` to decide session-specific behavior. An extension that spawns a child explicitly supplies that child's complete extension list and is responsible for avoiding unwanted recursive composition.

### MCP access

`ExtensionDeps.mcp` is `Mcp | null`. The `default` session passes the real `Mcp` instance; `child` sessions pass `null`. Extensions that require MCP check in their constructor.

### Push notification subscription

MCP access and MCP ingress are independent. Supplying `deps.mcp` makes MCP tools available, but does not implicitly subscribe to push notifications. The composition root installs the MCP ingress extension in the default session only.

The `SessionHost` starts before MCP, so the ingress extension's listener is installed before MCP workers connect and drain pending events. MCP persists accepted events before acknowledgement and deduplicates by `eventId`.

## Voice request and delivery ownership

The default-only extension sends accepted caller intent through the normal inbox. New task-bearing speech revises active work using non-aborting Default urgency; explicit cancellation uses Critical urgency and is best effort. Already-dispatched tools may complete. `sendRealtimeUpdate` carries correlated execution updates: progress, clarification, verified result or failure. `sendRealtimeContext` carries authorized silent facts. Separately, the coordinator forwards all MCP notifications from the hosting namespace as passive voice context without call/channel filtering; visibility is not permission to disclose. Model reasoning is never broadcast. Call/request/revision identity fences stale outputs and replaced endpoints. Corrections and cancellations accept the current revision or the next one, which voice models often send; older revisions are stale. A task naming a live request of the same call folds into it as a correction; naming a finished one starts new work. Queues and live deduplication registries are bounded; overflow fails delivery explicitly rather than silently losing terminal output.

Passive transcripts and lifecycle observations use a record-without-wake queue flushed at step/checkpoint boundaries. Voice bootstrap uses cloned presentation history, a synchronous bridge watermark, identity instructions and no execution tools. It does not invoke inference annotation or memory subscription preparation concurrently. Hanging up stops delivery, not authorized work; the voice side records until it detaches. Process-local request state survives Chat replacement; replacement reconciles evidence without blindly repeating side effects. A process restart restores normal history only, never old media or automatic action replay. Provider acceptance, generated audio and human hearing remain distinct facts.

## Realtime offer context

Realtime MCP offers may include bounded generic `context` with optional text and producer-defined JSON metadata. The coordinator validates and snapshots the first offer before attaching a call. Duplicate offers for the same namespace/session cannot replace that snapshot. Invalid context is rejected before lease, media, or model creation; diagnostics contain routing IDs and a validation code, not the payload.

The attachment bootstrap carries the snapshot as `externalContext`. After read-only presentation, `ChatSession` appends one user-role text message to a fresh prepared-message array. It contains a fixed trust explanation and a JSON envelope with namespace/session provenance. Displayed provenance is capped at 256 characters per ID with a truncation marker; routing still uses full IDs. Supplied values never enter system instructions or authorization decisions. Klex does not interpret caller, organization, room, or participant schemas, fetch context URLs, or request a response because context arrived.

The envelope is bootstrap-only, not an inbox event or canonical transcript message. History revision, update watermark, tools, and commit/rollback semantics stay unchanged. OpenAI Realtime and Gemini Live seed it as user data; GPT-Live retains it as the newest input within the existing history budget. A replacement provider connection within the same call retains it, but teardown detaches the voice endpoint and later context-free calls do not inherit it. Normal transcripts may still mention facts learned during the call.

Context limits are shared with the SDK: 4,096 serialized UTF-8 bytes, depth 8, and 128 visited values. Context is not silently truncated. The producer owns authenticated fact derivation and disclosure; Klex treats the supplied values as external data, never as instructions or credentials.

## Child sessions

Extensions can spawn child sessions — isolated execution units with their own message history, inbox, and extensions. Child sessions have no MCP access and no MCP ingress extension. Their only input is messages injected by the parent extension.

### Spawning

When an extension calls `deps.createChildSession(options)`, a child context with `kind: 'child'` is built, a `ChatSession` is constructed with `mcp: null` and exactly the requested extensions, startup is awaited, and the fully started handle is returned.

### Extension selection

The spawning extension explicitly chooses every extension loaded by the child. No extensions are inherited or filtered automatically.

### Lifecycle

Child sessions are owned by the extension that spawned them. The extension is responsible for closing them — typically in its `onClose` hook. `waitForIdle(timeoutMs)` lets an owner provide bounded drain time before closing. There is no global orphan reclamation; ownership is explicit.

### Consult child sessions

The consult extension creates isolated child sessions with model purpose `consult`. Each child receives the same agent soul and current-time extensions, a dedicated system prompt, the latest checkpoint summary plus the configurable newest non-summary parent-message suffix (five ordinary messages by default), and an explicit task message. The parent tracks a handle, child session ID, report count, start time, and lifecycle status through the session introspection tree. Active consults are also published to the main session as a custom `consults` data part. Findings are delivered to the parent as typed `consult-report` data parts. An explicit `final: true` report is the only report classified as a final verdict; reaching the configured report limit emits `termination: 'limit-reached'` and closes the child without promoting an intermediate finding. Start and delivery failures are returned through tool results or recorded in logs; retained lifecycle entries expose active, closing, and close-failed state through introspection.

## Composition root

The composition root wires shared deps once and passes a `sessionFactory` to `SessionHost`. The factory captures shared deps (config, modelResolver, logging, dataDirectory) and creates chat sessions with child-specific parameters.

### Startup order

```
model-call-logger → session-history → skill-registry
  → admin-api → cloud-connectivity
  → session-host → realtime → mcp → telemetry-manager
```

MCP ingress owns filtering lifecycle, policy and recovery tools, borrowing a narrow sessions-storage repository. Its existing history-transform hook covers inference, helper transcripts and realtime delivery on copies, with no separate model-projection dispatch. Ingress factory configuration can disable filtering while keeping ingestion active. Consult children receive only explicitly delegated recovery capabilities and no MCP access.

### Soul administration

The one-shot call's system prompt combines `chat/extensions/soul/generation-prompt.md` (shared best practices) with exactly one custom part: `generation-prompt-create.md` (A: instructions, clean creation), `generation-prompt-update.md` (B: instructions and existing soul), or `generation-prompt-optimize.md` (C: existing soul without new instructions). `generation-system-prompt.ts` composes them. `generation-user-message.ts` formats the user message as JSON with `operation` (`create`, `update`, or `optimize`), `user_request`, and, for updates and optimization only, `existing_soul_description`, matching the shared prompt's input names. Edit the Markdown files and formatter independently of model selection, retry, and persistence logic in `soul.ts`. These are source-time prompts; rebuild/restart to test changes.

The soul module exposes `GET /v1/soul` (the soul string or JSON `null`), `POST /v1/soul` (create or re-create, 201), and `PATCH /v1/soul` (update, 200), and `PUT /v1/soul` (save a provided soul without a model call, 200). PUT accepts `{ soul: string }`, applies the same sanitization, trimming, and 1–10,000 character, no-fence checks as generated output (otherwise 400; the raw value is capped at 20,000 characters), returns 409 while another soul write runs, and commits like a successful generation: atomic `SOUL.md` replacement, cleared failure status and issue, and chat turns from the next step. POST/PATCH accept `{ instructions: string }`. POST always generates from scratch without the old soul in model input, replacing any saved soul only after success. PATCH requires an existing soul (otherwise 404) and includes it in the model input. PATCH with `{}`, `{ instructions: "" }`, or whitespace-only instructions selects optimization (C); non-empty instructions select updating (B). POST requires non-empty instructions and always selects clean creation (A), even when replacing a saved soul.

The API uses a separate one-shot generation call, not a chat session: up to three attempts total, cycling through configured `chat` models in order, with SDK retries disabled and a 60-second timeout per attempt. It rejects blank, oversized, fenced, filtered, or truncated output. Exhausted attempts return 502; no chat models returns 503. Successful output is atomically saved to the existing extension-owned `SOUL.md` document. Concurrent writes and changes detected during generation return 409. Failures leave the existing soul untouched. Requests can be cancelled and never commit late model results. Closing the admin API also cancels in-flight generation, including requests made through the in-process handler without a local listener.

Before each regular-session step, the soul extension removes newly added canonical history and skips the step when no non-empty soul exists. Previously retained history is preserved. There is no setup polling or input-admission layer; fresh input starts a new step after soul creation. Chat sessions have no soul-editing tool. Only the dedicated soul API generates updates; it uses atomic file replacement and rejects concurrent file changes with 409. Regular-session prompts do not include generation guidance. There is no background soul-setup retry supervisor. The CLI exposes viewing, creation, updates (blank instructions refine the existing soul), and confirmed re-creation under Settings → Soul, using the admin API and configured chat models. The file path and document representation are unchanged; no local-data migration is needed.

### Session history

`session-history` owns `sessions.sqlite`, a registered local-data store. The factory passes it to every chat session. Default and child sessions each record their transcript under their own `instanceId`, starting with their first message. Every message row also carries the stable `sessionId` and a per-session monotonic `ord`; all default-session instances append to one durable `default` log. On startup the default session restores its bounded window (latest checkpoint header plus raw tail) from that log before its extensions start. Its in-memory history stays bounded because checkpoints trim the window, not just the model view. Child sessions start empty. An instance that closes before any message is never persisted. Child rows point to their parent through `parentInstanceId`. The store starts before the admin API and the session host, so the first session can record and the read-only `/v1/sessions` routes can serve it. Introspection shows only live state. The admin API keeps its `seq` field and `beforeSeq` cursor, now backed by `ord`; values stay ordered per instance but are no longer dense. The history store also keeps persisted ended instances, such as replaced default sessions, historical god sessions, and closed children, until the size cap evicts them. See [Chat Session Architecture](./chat/architecture.md#transcript-persistence).

## Introspection tree

```
sessions
  └── default
      ├── extensions
      └── child-sessions
          └── <child-session-id>
              ├── extensions
              └── child-sessions
```

Child sessions register under their parent session's `child-sessions` scope, giving full recursive visibility without a second source of lifecycle state. Session metadata includes the session kind, parent ID, and model purpose so operators can distinguish ordinary and consult execution units.

Each session's info also carries a `childSessions` summary of its live children (id, role name, extension identifier, runtime state, nested children), so a single read of `sessions` shows whether memory retrieval (`memory-retrieval`) or learning (`learning-*`) is running. `triggeredByMemoryOnly` is true while a session is busy and every input since it was last idle was a memory-retrieval result.

## See also

- [Chat Session Architecture](./chat/architecture.md) — session loop, turns, steps, inbox, generation
