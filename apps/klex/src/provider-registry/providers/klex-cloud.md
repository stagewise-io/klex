# Klex Cloud

The `klex-cloud` type connects a bot to the Klex Cloud AI gateway with one
provider entry and one per-bot `sk_sw_` gateway token. Klex Cloud writes it for
managed bots; the CLI lists it under **Gateways & plans**. Use a provider ID with
the `stagewise-managed-` prefix (for example `stagewise-managed-cloud`) so
Cloud's managed-inference guards apply.

```json
{
  "type": "klex-cloud",
  "displayName": "Klex Cloud",
  "settings": {
    "baseUrl": "https://gateway.example/v1",
    "apiKey": "sk_sw_…",
    "protocols": {
      "openai/gpt-audio-mini": "chat-completions",
      "anthropic/claude-sonnet-5": "anthropic-messages"
    }
  }
}
```

The same provider serves text, audio input and GPT-Live realtime voice, so a
managed bot needs no second provider.

| Setting | Required | Notes |
| --- | --- | --- |
| `baseUrl` | Yes | Literal URL including `/v1`. Environment references are rejected, so an environment change cannot send the token to another endpoint. |
| `apiKey` | Yes | Gateway token, sent as `Authorization: Bearer` (as `x-goog-api-key` on `google-generative`). Secret. |
| `protocols` | No | Map from exact model ID to `responses`, `chat-completions`, `anthropic-messages`, `openai-live` or `google-generative`. |
| `catalogType` | No | Provider type whose model catalog and reviewed effort controls apply, such as `google-gemini`; see [Catalog types](#catalog-types). Read-only in setup forms. |
| `realtimeBaseUrl` | No | Literal API root URL for realtime voice (`https://`, `wss://`, `http://` or `ws://`), for example `https://gateway.example/v1`. Defaults to `baseUrl`. Read-only in setup forms. |

There is no `headers` setting.

## Routing

Each model uses exactly one protocol, chosen in this order:

1. `settings.protocols[modelId]` (exact, case-sensitive match).
2. Name rules: `gpt-live-*`, with or without a vendor prefix, uses
   `openai-live`. `gemini-*` IDs containing `live` or `native-audio`, with or
   without a `google/` prefix and excluding translate and transcribe models,
   use `gemini-live`. `gemini-live` is a name rule only and cannot be set in
   `protocols`, because released Klex versions reject unknown values there.
   `gpt-audio-*`, with or without a vendor prefix, uses Chat
   Completions, matching the `openai` type and its audio catalog entries.
   `anthropic/*` and `claude-*` use Anthropic Messages.
3. Everything else uses Responses.

`google-generative` has no name rule. Cloud sets it per model for organization
Gemini keys whose models the gateway serves only over Google's native API,
which reads provider options from `providerOptions.google`, not the
`klex-cloud` namespace.

| Protocol | Adapter | Request |
| --- | --- | --- |
| `responses` | `createOpenResponses` with non-strict function tools | `POST {baseUrl}/responses` |
| `chat-completions` | `createOpenAICompatible` | `POST {baseUrl}/chat/completions` |
| `anthropic-messages` | `createAnthropic({ authToken })` with prompt caching | `POST {baseUrl}/messages` |
| `google-generative` | `createGoogle` with remote-input mapping, as the `google-generative` type | `POST {baseUrl}/models/{modelId}:generateContent` (or `:streamGenerateContent`) with the token as `x-goog-api-key` |
| `openai-live` | GPT-Live realtime session | WebSocket `{realtimeBaseUrl ?? baseUrl}/live/sessions`; with video, WebRTC offer `POST` to the same path over HTTP(S) |
| `gemini-live` | Gemini Live session (voice only) | WebSocket `{realtimeBaseUrl ?? baseUrl}/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent` |

Responses function tools carry `strict: false` unless a tool sets `strict`, as
in the `openai` type. An omitted `strict` lets OpenAI normalize the schema into
strict mode, which makes every optional tool argument required. The `responses`
and `chatgpt-codex-subscription` types use the same adapter wrapper.

A model on `openai-live` or `gemini-live` cannot be used for language generation; see
[Realtime voice](#realtime-voice).

Discovery never affects routing. Its cache is filled only when models are
listed and is lost on restart, so routing from it could switch a model's wire
format in the middle of a session. Model IDs are sent unchanged
(`openai/gpt-6-luna`). The name rules assume OpenRouter-style IDs; use
`protocols` for any other naming.

Every adapter except `google-generative` uses the `klex-cloud`
provider-options namespace, so `providerOptions['klex-cloud']` applies to
those protocols. Anthropic Messages
merges call-level `providerOptions.anthropic` and `providerOptions['klex-cloud']`
(including `thinking` and `cacheControl`); the SDK reads message- and
part-level cache breakpoints only from `providerOptions.anthropic`. Effort
control stays `unknown`, as for the `responses` type, unless a catalog type
supplies it (see Catalog types).

## Discovery and metadata

`GET {baseUrl}/models` lists models and backs connectivity checks; neither runs
inference. The gateway returns only `id`, `object`, `created` and `owned_by`,
so other metadata comes from Klex's OpenAI and Anthropic catalogs (by vendor
prefix) and the provider's `knownModels`.

Klex's catalogs are the source of truth for model capabilities, so Cloud may
send model IDs only: `knownModels` entries may be empty (`{}`), and an empty or
missing `knownModels` lists whatever the gateway returns. `knownModels` adds
models to the list but never hides gateway models. Metadata layers, from
lowest to highest precedence:

1. Catalog family rules (for example `gpt-*` or `claude-*`) for IDs without
   an exact entry.
2. Discovery (adds only `createdAt`).
3. `knownModels`.
4. Exact catalog entries: Klex's OpenAI and Anthropic catalogs after the vendor
   prefix is removed (`openai/gpt-6-luna` uses `gpt-6-luna`), and the shared
   open-model catalog.

Layers merge field by field, and `capabilities` merges deeply. An exact entry
therefore replaces every field it sets, including `tools: true` or
`reasoning: false`. `knownModels` can still add fields the entry leaves out,
such as an image `maxBytes` limit. Stale stored `knownModels`, such as a
"(Managed)" display name or an outdated context size, are overridden without
rewriting the config. For new IDs that only a family rule matches, `knownModels`
wins, so Cloud can offer a model before Klex catalogs it. IDs that nothing
matches stay listed and use the safe defaults: no `kind`, no capabilities, and
the default 200,000-token context.

The exact entries for the managed models are `gpt-6.3-astra`, `gpt-6.2-astra`,
`gpt-6.2-sol`, `gpt-6.1-sol`, `gpt-6.1-terra`, `gpt-6-astra` and `gpt-6-luna`
(1,050,000 context, image input, tools, reasoning) and `gpt-audio-mini` (128,000 context, `audio/mpeg` and `audio/wav`
input, tools, no reasoning). Other provider types keep the `knownModels`-wins
order in `config/README.md`.

Models on the `openai-live` protocol are listed only when the catalog knows
them as speech-to-speech: `gpt-live-1.2`, `gpt-live-1.1`, `gpt-live-1` and their dated
snapshots (which resolve to the base model's entry), with or without the
`openai/` prefix. IDs are sent
unchanged, so a prefixed ID works only if the gateway token allows it. They carry
`kind: "speech-to-speech"` and `voice.sts`, so they appear as voice models, not
language models. Other `openai-live` IDs, such as `gpt-live-transcribe` or
`gpt-live-*` IDs the catalog does not know yet, are left out. Models on
`gemini-live` use Klex's Google catalog (after removing `google/`) and are
listed only when it knows them as speech-to-speech. For other
protocols, IDs matching the shared non-language filter (embedding, TTS,
Whisper, `realtime`, moderation and image models) and IDs the catalogs classify
as another kind, such as speech-to-text models, are left out. Uncatalogued IDs
stay listed.

## Catalog types

Cloud writes one `klex-cloud` entry per organization key, pointed at
`{gateway}/byok/{keyId}/v1`. Those models use bare upstream IDs (`gpt-5`,
`gemini-4-carbon`), so `catalogType` names the provider type whose catalog
describes them. Klex then resolves metadata from that type's catalog instead of
the gateway rules above, at every layer that uses them, including the exact
entries that outrank `knownModels`. A `catalogType` this release does not know
is ignored, so Cloud can name a newer type without breaking older bots.

Reviewed effort controls come from the same type, but only where the protocol's
adapter reads that type's provider options: Google controls (from
`google-gemini` or `google-vertex`) on `google-generative`, and Anthropic
controls on `anthropic-messages`. Responses and Chat Completions read the
`klex-cloud` namespace, so their effort stays `unknown`.

## Realtime voice

`modelSelection.voice.sts` accepts a `klex-cloud` model on the `openai-live`
or `gemini-live` protocol that declares `voice.sts` (the catalogs do for
`gpt-live-1.2`, `gpt-live-1.1`, `gpt-live-1` and the Gemini Live models). Other
`klex-cloud` models are rejected for realtime speech. A GPT-Live call reuses
the `openai` GPT-Live session:

- It connects to `{realtimeBaseUrl ?? baseUrl}/live/sessions`. `https://` maps
  to `wss://` and `http://` to `ws://`; `wss://` and `ws://` roots are kept as
  given, and a root that already ends with `/live/sessions` is not extended
  again. The only header is `Authorization: Bearer <apiKey>`.
- `session.model` is the selected model ID, unchanged.
- The Responses delegation model is
  `providerOptions['klex-cloud'].live.responsesModelId`, then
  `providerOptions.openai.live.responsesModelId`, then `gpt-6-luna`, the
  gateway's default delegation model. It is sent unchanged and runs on the
  same gateway token.

```json
{
  "providerId": "stagewise-managed-cloud",
  "modelId": "gpt-live-1.1",
  "voiceId": "marin",
  "providerOptions": {
    "klex-cloud": { "live": { "responsesModelId": "gpt-6-luna" } }
  }
}
```

The gateway checks `session.model` and the delegation model against the
token's allowed models by exact ID, so the selection must use the IDs the
token allows. Klex Cloud allows the bare `gpt-live-1.2`, `gpt-live-1.1`,
`gpt-live-1` and `gpt-6-luna`. New selections should use `gpt-live-1.2`: OpenAI shuts down
`gpt-live-1` on 2027-06-01, after which a saved `gpt-live-1` selection fails
until it is changed.

Gateway closes map as follows:

| Close | Klex behavior |
| --- | --- |
| `session.closed`, then 4402 (out of credits) | The call ends as a normal hang-up. |
| 4400, 4402, 4403, 4503 without `session.closed` | The call fails. No replacement connection is opened. Policy rejections also send an `error` frame first. |
| 1001 (drain), 4502 (upstream dropped) | One replacement connection, as for any lost GPT-Live socket. |
| HTTP 4xx on the upgrade (401 bad token, 402 out of credits), except 408 and 429 | The call fails with the handshake status and body. No replacement connection is opened. |
| HTTP 5xx on the upgrade (503 draining) | One replacement connection. |

A `gpt-live-1.2` call that can carry video uses WebRTC instead: `POST
{realtimeBaseUrl ?? baseUrl}/live/sessions` (`wss://` maps to `https://`) with
OpenAI's body, `{session, transport: {type: "webrtc", sdp}}`, and the same
bearer token. Media then flows directly to OpenAI, so the bot needs UDP egress
to OpenAI's media servers; when media cannot connect, the call continues
audio-only on the WebSocket. Rejections fail the call with a message naming
the cause and no replacement: 400 (invalid setup), 401, 402 (out of credits),
403 (policy, such as video on `gpt-live-1` or `gpt-live-1.1`) and OpenAI's
other passed-through 4xx except 408 and 429. 502 (sideband attach failed) and
other 5xx get one replacement. Set `providerOptions.openai.live.video` to
`false` to keep a channel's calls on the audio-only WebSocket and its rate.

A Gemini Live model on `gemini-live` reuses the `gemini` Live session instead.
It connects to the gateway's `BidiGenerateContent` path on the same root with
`Authorization: Bearer <apiKey>` and no Google key. The gateway pins
`setup.model` to the routed model, allows only function tools, and relays
Google's own close codes so session resumption works as with a direct key.
Its 4400, 4402, 4403 and 4503 closes fail the call without a replacement
connection.

GPT-Live voices come from the public OpenAI schema, as for the `openai` type, and
previews use the same endpoint and token. A preview speaks commentary written
by the first chat model in client delegation mode (`delegation.type:
"client"`), which the gateway accepts alongside `responses` delegation.

## Config storage

Config storage advances from schema 16 to 17 for the `google-generative`
protocol and `catalogType`, compatibility 8 (unchanged), minimum Klex 0.50.0.
The released v16 baseline is `v0.49.0`; its migration files are unchanged. The
transition validates both versions and preserves the valid v16 payload, so
existing configs need no manual recovery. Older binaries reject v17 during
local-data preflight, so they never strip the new settings.

Realtime voice needs no schema change: schema 14 already accepted
`openai-live` and `realtimeBaseUrl`.

Config storage advances from schema 13 to 14, compatibility 8, minimum Klex
0.36.0 (preserved, as for schemas 12 and 13). The released v13 baseline is
`v0.38.2-nightly20261125c001`; its migration files are unchanged. The new
frozen transition validates both versions and preserves the valid v13 payload.
Existing configs need no manual recovery. Older binaries reject v14 during
local-data preflight.
