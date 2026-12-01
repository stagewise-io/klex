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

| Setting | Required | Notes |
| --- | --- | --- |
| `baseUrl` | Yes | Literal URL including `/v1`. Environment references are rejected, so an environment change cannot send the token to another endpoint. |
| `apiKey` | Yes | Gateway token, sent as `Authorization: Bearer`. Secret. |
| `protocols` | No | Map from exact model ID to `responses`, `chat-completions`, `anthropic-messages` or the reserved `openai-live`. |
| `realtimeBaseUrl` | No | Reserved, unused. Literal API root URL (`https://`, `wss://`, `http://` or `ws://`), for example `https://gateway.example/v1`. |

There is no `headers` setting.

## Routing

Each model uses exactly one protocol, chosen in this order:

1. `settings.protocols[modelId]` (exact, case-sensitive match).
2. Name rules: `gpt-audio-*`, with or without a vendor prefix, uses Chat
   Completions, matching the `openai` type and its audio catalog entries.
   `anthropic/*` and `claude-*` use Anthropic Messages.
3. Everything else uses Responses.

| Protocol | Adapter | Request |
| --- | --- | --- |
| `responses` | `createOpenResponses` | `POST {baseUrl}/responses` |
| `chat-completions` | `createOpenAICompatible` | `POST {baseUrl}/chat/completions` |
| `anthropic-messages` | `createAnthropic({ authToken })` with prompt caching | `POST {baseUrl}/messages` |

Discovery never affects routing. Its cache is filled only when models are
listed and is lost on restart, so routing from it could switch a model's wire
format in the middle of a session. Model IDs are sent unchanged
(`openai/gpt-6-luna`). The name rules assume OpenRouter-style IDs; use
`protocols` for any other naming.

All adapters use the `klex-cloud` provider-options namespace, so
`providerOptions['klex-cloud']` applies to every protocol. Anthropic Messages
merges call-level `providerOptions.anthropic` and `providerOptions['klex-cloud']`
(including `thinking` and `cacheControl`); the SDK reads message- and
part-level cache breakpoints only from `providerOptions.anthropic`. Effort
control stays `unknown`, as for the `responses` type.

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

The exact entries for the managed models are `gpt-6.1-sol`, `gpt-6.1-terra`,
`gpt-6-astra` and `gpt-6-luna` (1,050,000 context, image input, tools,
reasoning) and `gpt-audio-mini` (128,000 context, `audio/mpeg` and `audio/wav`
input, tools, no reasoning). Other provider types keep the `knownModels`-wins
order in `config/README.md`.

IDs matching the shared
non-language filter (embedding, TTS, Whisper, `realtime`, moderation and image
models) are left out of the list, and so are all `gpt-live-*` IDs (including
dated snapshots and IDs the catalog does not know yet) and IDs the catalogs
classify as another kind, such as speech-to-text models. Dated `gpt-live-1`
snapshots resolve to the `gpt-live-1` catalog entry. Uncatalogued IDs stay
listed.

## Reserved realtime fields

Schema 14 reserves the live voice surface so adding managed voice later does
not need another config schema version:

- `openai-live` is an accepted `protocols` value, intended for `gpt-live-*`.
- `realtimeBaseUrl` is an accepted optional literal URL. It is read-only in
  setup forms. It is an API root like `baseUrl` (for example
  `https://gateway.example/v1`), not a full endpoint. Klex appends the realtime
  path (`/live/sessions` for gpt-live, `/realtime?model=…` for OpenAI
  Realtime) and maps `https://` to `wss://` and `http://` to `ws://`; `wss://`
  and `ws://` roots are kept as given. A root that already ends with the
  realtime path is not extended again.

Both validate and persist, but nothing reads them. A model mapped to
`openai-live` cannot be used for language generation. Realtime speech still
requires an `openai` or `google-gemini` provider, so `klex-cloud` is rejected
for `modelSelection.voice.sts`.

## Config storage

Config storage advances from schema 13 to 14, compatibility 8, minimum Klex
0.36.0 (preserved, as for schemas 12 and 13). The released v13 baseline is
`v0.38.2-nightly20261125c001`; its migration files are unchanged. The new
frozen transition validates both versions and preserves the valid v13 payload.
Existing configs need no manual recovery. Older binaries reject v14 during
local-data preflight.
