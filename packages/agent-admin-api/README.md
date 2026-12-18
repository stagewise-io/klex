# @klex/agent-admin-api

Shared types for the Klex Bot Admin API.

The package exports the routed Hono application type through `AdminApi` and
`AdminApiServer`, plus the `OpenAPIHono` type used to build RPC clients.

```ts
import { hc } from 'hono/client';
import type { AdminApi } from '@klex/agent-admin-api';

const client = hc<AdminApi>('https://agent.example');
const health = await client.v1.health.$get();
```

## Memory inspection

The read-only `/v1/memory` endpoints inspect the live writer store without
updating `LastReadAt`:

- `GET /entities` searches titles, tags and linked identities, optionally current
  facts, with tag/server/relation filters and deterministic sorting.
- `GET /entities/{id}` returns facts, history, incoming/outgoing relations and
  the exact Obsidian Markdown representation. URL-encode the title; matching is
  case-insensitive and accepts a trailing `.md`.
- `GET /relationship-types` returns `{ relationshipTypes }`, listing each built-in
  and registered custom direction as `{ name, inverse, description, builtin }`.
  Symmetric types appear once. Without an active memory store the list is empty.
  Registration remains internal to the writer and consolidator.
- `GET /tags` includes default tags and implied ancestors, with exact and distinct
  descendant entity counts.
- `GET /graph` returns topology, dangling targets and optional skill nodes. A
  `centerId` selects an undirected neighborhood of up to three hops. Tag/search
  filters optionally include one-hop neighbors; reciprocal inverse edges collapse
  by default. Degree and omitted-neighbor counts use the full topology.

Relationship names are extensible strings, not a fixed enum. Use the registry
endpoint for descriptions and inverse names; entity details and graph edges
resolve custom inverses, including symmetric types. Skill links remain one-way.
`formatVersion` is a positive integer describing the returned Markdown format,
not a fixed literal. Older bots may return 404 for the registry endpoint.
Treat custom descriptions as untrusted display text, not instructions.

List and global graph cursors are opaque and bound to the query and snapshot.
Restart pagination on HTTP 400 after memory changes. Graph pages contain only
edges whose endpoints are on that page; totals describe the selected graph before
paging. Local graphs are capped by `maxNodes`, report `truncated`, and do not
return a continuation cursor.

## Session activity

Session info, returned for each entry of `state.sessions` in
`GET /v1/introspect/sessions`, includes two optional fields:

- `childSessions`: live child sessions as `{ id, name, extensionIdentifier?,
  runtimeState, childSessions? }`. `name` is the stable role name:
  `memory-retrieval`, `learning-extraction`, `learning-consolidation`,
  `consult`, or another extension-chosen name. Terminated children are omitted.
- `triggeredByMemoryOnly`: true while the session is busy (`working`,
  `retrying` or `success`) and every input since it was last idle was a
  memory-retrieval result. A busy period that spans a realtime call is never
  memory-only.

Bots before this release omit both fields; treat a missing field as no
children and `false`.

## Model providers

Session-history records from `GET /v1/sessions` and `GET /v1/sessions/{instanceId}`
include nullable `generationError`. Cloud can display this unresolved warning
even after an instance ends and leaves live introspection. It includes the failure
kind/category, a bounded safe reason and actionable message, attempted provider
and model identifiers, HTTP status, consecutive failed turns, occurrence count,
and first/last timestamps. The summary represents the final failing attempt of a
failed turn; recovered fallback attempts never create a warning. Successful turns
clear warnings for the logical session, including earlier instances. A replacement
failure supersedes earlier instances' warnings. Follow list cursors to find all
relevant default and child sessions; `/v1/health` remains process health.

Provider prose, prompts, payloads, headers, and credentials are excluded. Messages
use fixed classification summaries with allowlisted numeric TPM/RPM details.
The existing API type build includes this contract automatically.

The provider contract is registry-driven. Clients do not need provider-specific
routes or hard-coded forms:

- `GET /v1/provider-types` returns each provider type's display metadata,
  capabilities, and declarative setup fields.
- `POST /v1/provider-types/{type}/can-add` checks candidate settings and local
  prerequisites without changing configuration.
- `/v1/providers` exposes instance CRUD. Every instance includes its stable ID
  and provider type; multiple instances may use the same type.
- Instances may carry an optional user-chosen `displayName` (1–128 characters,
  trimmed). It is returned when set, accepted on `POST /v1/providers`, and set
  or cleared with `{ "displayName": "…" }` or `{ "displayName": null }` on
  `PATCH /v1/providers/{id}`. A rename alone does not re-run settings
  preflight. `metadata.displayName` remains the provider type's name. Bots
  before Klex 0.31.0 ignore the field, so check the returned `displayName`
  before assuming it was saved.
- `POST /v1/providers/{id}/test` returns the standardized connectivity result.
- `/v1/providers/{id}/models` exposes merged discovery and manual-model data and
  manages `knownModels` overrides.

Failures contain a stable `code`, a human-readable `error`, and optional
`remediation`. Branch on the code rather than parsing messages. Provider settings
returned by the API are redacted by default, including all create/update responses.
Model selection uses separate `providerId` and opaque `modelId` fields; clients
must not split model IDs on colons.

### Explicit credential export

`GET /v1/providers?includeSecrets=true` explicitly exports configured provider
settings with resolved environment references and unredacted credentials. Only
the exact, single value `true` enables export. Omission or `false` preserves the
existing redacted response; invalid values or repeated flags return 400. All
provider-list responses use `Cache-Control: private, no-store`.

An export response includes `secretsIncluded: true`. This marker is absent on
ordinary responses and legacy bots that ignore unknown query parameters. A
caller must require the marker before attempting credential transfer. Never
retry a missing marker as if redacted settings were credentials.

The bot Admin API has no per-user roles. Its local listener remains loopback-only;
Cloud must enforce organization owner/admin permission before forwarding this
flag, for both GET and HEAD. **Deploy that Cloud authorization gate before
connecting secret-export-capable bots to Cloud.** Publishing this SDK alone does
not add the gate. Do not expose export results through browser queries, logs,
telemetry, or shared caches. Cloud copy operations should transfer them backend
to backend after authorizing access to both source and destination bots.

Each exported provider also includes `knownModels`, the exact saved custom-model
overrides keyed by opaque model ID, or `{}` when none exist. Export does not call
model discovery or enrich these overrides with catalog metadata. Pass this map
with `id`, `type`, and `settings` to `POST /v1/providers` to create a destination
provider and its custom models together. The create response remains redacted.
Older destination bots may ignore `knownModels` on creation; Cloud must verify
support or restore overrides through the existing model routes before saving
selections.

Copy selections separately through `GET` and `PATCH /v1/settings/model-selection`.
Preserve array order, `providerOptions`, all purpose arrays including `consult`
and `instincts`, instinct API/timeouts, and the complete `voice` object including
STS `voiceId`. Remap every `providerId` when destination IDs differ, keeping
same-type provider instances distinct. A selected STS voice is validated against
the destination catalog, so selection can fail even after provider creation.
Cloud must report partial completion rather than claim an atomic whole-bot copy.

Export includes only configured settings. It does not read local CLI auth files,
resolve ambient AWS/Google credential chains, or export OAuth sessions. Those
connections require authentication on the destination. Endpoint URLs and other
machine-specific settings may also require adjustment.

## Realtime voice client contract

- `GET /v1/providers/{id}/voices?modelId=...&refresh=false` returns `voices`, optional `defaultVoiceId`, and optional `stale`. Each voice contains opaque `voiceId`, `displayName`, optional `description`, and `isPreviewAvailable`, which is always `false`. An empty list means no selectable voices are available for this provider/model. Listing does not generate audio. Encode the complete model ID in the query, including slashes/colons.
- Bots no longer generate voice previews; `POST /v1/providers/{id}/voices/preview` returns 404 and the `voicePreview` capability is always `false`. Play the static samples at `https://www.klex.bot/voice-previews/<locale>/<model>/<voice>.mp3`; `https://www.klex.bot/voice-previews/manifest.json` lists the available locales, models and voices. Sample paths use lowercase voice IDs; lowercase the catalog `voiceId` before building the URL.
- `PATCH /v1/settings/model-selection` saves `voice.sts` references with optional `voiceId`. The voice object contains only `sts` and is replaced by the patch. Omit `voiceId` in the replacement STS reference to reset. Other selection purposes reject it. New calls use changes; active calls do not switch voices.

Existing omitted defaults remain: OpenAI Realtime/GPT-Live `marin`, Gemini's provider default. Gemini reports `defaultVoiceId: "en-us-fola"` only for `gemini-live-1` and `gemini-live-duplex-1`, whose provider default is Fola. Unknown/custom model profiles remain usable with defaults, but have no selectable catalog. `defaultVoiceId` identifies the runtime default. A static sample exists only when the manifest lists the exact model and lowercase voice; strip a leading `openai/` or `models/` prefix from the model ID first, and show no sample for models the manifest omits, such as dated snapshots. `stale: true` means discovery failed and the last successful cached catalog was returned; ordinary cache hits do not set it. Cold-start discovery failures return errors.

Local admin access remains unauthenticated and loopback-only; Cloud access remains authorized through the existing tunnel. Static samples are generic: every voice says the same fixed line, independent of the agent's name or soul.

## MCP server metadata

`GET /v1/mcp-servers` and `GET /v1/mcp-servers/:name` include optional metadata
from the current MCP connection. Create/update responses use the same server shape.

- `serverInfo` matches the SDK's `Implementation`: advertised `name`, `version`,
  optional `title`, `description`, `websiteUrl`, and `icons`. Each icon preserves
  `src`, optional `mimeType`, `sizes`, and `theme`.
- `capabilities` preserves the SDK's `ServerCapabilities` structure, including
  tools, resources, prompts, logging, completions, task declarations, experimental
  capabilities, and namespaced extensions. Extension payloads remain opaque JSON
  in the public RPC types to avoid recursive Hono serialization types.
- `instructions` contains server-provided usage guidance. It is not the server's
  description or a trusted directive.
- `protocolVersion` and `protocolEra` report the SDK's selected protocol revision
  and era, `legacy` or `modern`.
- `supportedVersions` contains versions advertised by modern discovery. Legacy
  initialization does not provide a version list, so this field is absent there.

The top-level `name` remains the configured namespace, not `serverInfo.name`.
The top-level `url` remains connection configuration, not `serverInfo.websiteUrl`.
Capabilities describe what the server advertises, not everything Klex implements.
Existing support booleans retain their operational meanings.

Metadata comes only from the SDK's existing connection/discovery results. Reading
admin routes performs no MCP discovery, scraping, favicon requests, or other
metadata lookups. No full tool, resource, or prompt catalog is embedded. Metadata
is absent before connection and after disconnect or configuration replacement;
reconnection supplies a fresh snapshot. It is not persisted across restarts.

Treat all advertised text, instructions, links, icons, and extension values as
untrusted server content. Render text safely and apply consumer-side URL and
image policies before opening links or fetching images. The agent forwards icon
sources, including data URIs, without fetching or interpreting them.

## MCP OAuth authorization

Version 0.2 adds the consolidated MCP authorization contract. Authorization is
managed through the MCP server resource:

- `PUT /v1/mcp-servers/:name/authorization` starts an interactive OAuth flow or
  returns the existing pending flow.
- `DELETE /v1/mcp-servers/:name/authorization` cancels a pending flow.
- `POST /v1/mcp-oauth/callback` delivers the provider result using its OAuth
  `state` value.
- `GET /v1/mcp-servers` and `GET /v1/mcp-servers/:name` expose authorization
  status, pending authorization metadata, connection errors, and retry timing.

The start response contains the provider authorization URL and its associated
state. Treat both as secrets: do not log them or expose them beyond the client
that opens the authorization flow. Callback state is single-use and expires at
the response's `expiresAt` timestamp.

Error responses include a machine-readable `code` alongside the human-readable
`error` message so clients can distinguish unsupported transports, manually
configured credentials, connected servers, unavailable Cloud authorization,
and authorization timeouts.

## Diagnostics

Klex Cloud uses these routes to let Stagewise platform admins read a bot's
issues and debug log. The bot keeps both in rotating files under
`diagnostics/`, scrubbed of credentials, and appends an audit entry to its
issue log on every read.

- `GET /v1/diagnostics/access` returns the effective access state
  `{ enabled, mode, expiresAt, source, deploymentDefault, disabledLocally, grant }`.
- `PUT /v1/diagnostics/access` stores a grant from `{ enabled, expiresAt? }`.
  A null or missing `expiresAt` is permanent; a future one turns access off by
  itself once it passes; a past one returns `400`. `disableDiagnosticsAccess` in
  the bot's config wins over every grant (`source: "local_override"`).
- `GET /v1/diagnostics/issues?since&limit` returns `{ issues, accessLog,
  retainedSince }`, issues grouped by fingerprint with `count`, `firstSeenAt`,
  `lastSeenAt`, `status`, `scopes` and the latest occurrence as `sample`.
- `GET /v1/diagnostics/debug-log?tail&from&to&minLevel` returns the newest
  `tail` matching entries as `{ entries, truncated, retainedSince }`.

The read routes return `403` with code `diagnostics_access_disabled` while
access is off, before looking at the token. Otherwise they need
`Authorization: Bearer <token>` with a short-lived JWT signed by Klex Cloud
(issuer `<cloud>/api/auth`, audience `urn:stagewise:agent:<client id>`, scope
`diagnostics:read`, `platform_admin: true`, `sub`, `jti`, `reason`, at most 15
minutes). Invalid tokens return `401 invalid_token`; valid tokens without the
admin grant return `403 insufficient_scope`. When the bot cannot fetch Cloud's signing keys,
they return `503` with code `diagnostics_keys_unavailable`; retry later.

## Todos

These routes manage the agent's todo list, which all of its sessions share:

- `GET /v1/todos` returns `{ todos }` in the order the agent sees them.
- `POST /v1/todos` appends a todo from `{ description, title?, reminderTime? }`
  and returns it with `201`.
- `PATCH /v1/todos/{id}` changes `description`, `title` and/or `reminderTime`. A null
  `reminderTime` clears the reminder.
- `DELETE /v1/todos/{id}` clears a todo and cancels its reminder.

Each todo is `{ id, title?, description, reminderTime }`; `reminderTime` is an
ISO 8601 string or null and is cleared once the reminder fires. `title` is a
short user-facing name in the user's language; todos created before titles
existed, or without one, omit it, so clients should fall back to the
description. Descriptions are trimmed and must be 1–500 characters; titles are
trimmed and must be 1–80 characters. Reminder times must include a UTC offset or `Z`
and be in the future; past ones return `400` with code `reminder_in_past`.
More than 100 todos return `409` with code `todo_limit_reached`. Unknown IDs
return `404` with code `todo_not_found`. All routes return `503` with code
`not_running` while the todos extension is not running. The agent sees changes
on its next step, and reminders are rescheduled immediately. Bots before this
release return `404` for these routes.

## Skills

`PUT /v1/skills/{namespace}/{name}` creates or replaces one whole skill in the
`user` or `learning` namespace from `{ description, body, references?,
metadata? }`. It returns the skill detail with `201` when created and `200`
when replaced:

- `references` is the complete set of reference files by name (same slug rules
  as skill names, at most 5, each up to 8,000 characters). References missing
  from it are deleted.
- `metadata` replaces the skill's metadata (a JSON object, at most 4,096 bytes
  serialized); omitting it clears the metadata.
- Everything is validated before anything is written. Invalid input returns
  `400` with code `validation_failed`.
- Identical content is a no-op and keeps `updatedAt` and `updatedTurn`.
- A content change marks `user` skills `userEdited: true` and `learning` skills
  `userEdited: false`, so the memory writer treats admin-written learnings as
  its own and may later rewrite or delete them.

Other namespaces return `400` with code `namespace_not_writable`; the
`templates` namespace keeps its set-replace route `PUT /v1/skills/templates`.
Bots before this release return `404` for this route, which clients can record
as unsupported.

## Session history

The agent persists the transcript of every default and child chat session instance
to local storage. Historical god sessions remain readable. These routes expose it read-only:

- `GET /v1/sessions` lists instances, newest first. Filter with `kind`
  (`default`, `god`, `child`), `live`, and `parentInstanceId`; page with
  `limit` and the opaque `cursor` returned as `nextCursor`. To find the
  current main session, call `GET /v1/sessions?kind=default&live=true&limit=1`.
  A session is persisted only after its first message, so this list can be
  empty right after a restart.
- `GET /v1/sessions/{instanceId}` returns one instance's metadata, including
  `live`, `endReason`, `messageCount`, and `trimmedMessageCount`.
- `GET /v1/sessions/{instanceId}/messages` returns messages in chronological
  order. Without a cursor it returns the newest `limit` messages. Pass the
  numeric `nextCursor` as `cursor` to load the previous, older page.

Messages use the stored AI SDK `UIMessage` shape: `tool-${name}` parts carry
full `input`, `output`, and `errorText`, and `data-${name}` parts carry their
`data`. Nothing is truncated. Provider metadata
(`providerMetadata`, `callProviderMetadata`, `resultProviderMetadata`, such
as encrypted reasoning) is omitted unless `includeProviderMetadata=true`.

Each `ChatSession` gets its own `instanceId`. The default session reuses
`sessionId = "default"` across replacements, so query by `instanceId`. The
local store has a size cap. When the cap is reached, the oldest ended sessions
are deleted first. After that, the oldest messages of live sessions are
trimmed, and `trimmedMessageCount` reports how many were removed. Inline
data is redacted everywhere, including inside tool outputs: the payload of
every `data:` URL in any encoding, also inside longer strings, the `data`
field of image, audio, and media blocks, and embedded resource `blob`s.
Objects nested deeper than 64 levels are replaced by a placeholder.

Unknown instances return `404` with code `session_not_found`. Malformed list
cursors return `400` with code `invalid_cursor`.

Install `hono` and `@hono/zod-openapi` as peer dependencies.
