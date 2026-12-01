# Model provider registry

The provider registry is the single integration point for language-model transports in Klex. A provider **type** defines metadata, setup fields, validation, lifecycle hooks, model discovery, connectivity testing, and runtime model creation. A configured provider **instance** supplies a stable `providerId`, a type, settings, and optional manual model metadata. Multiple instances can use the same type.

## Supported provider types

| Type | Service or protocol | Automatic discovery |
| --- | --- | --- |
| `openai` | OpenAI | Yes |
| `anthropic` | Anthropic | Yes |
| `google-gemini` | Google Gemini API | Yes |
| `google-vertex` | Google Vertex AI | No |
| `amazon-bedrock` | Amazon Bedrock | No |
| `azure-openai` | Microsoft Azure OpenAI | No |
| `openrouter` | OpenRouter | Yes |
| `langdock` | Langdock (OpenAI, Anthropic, Google protocols) | Yes |
| `klex-cloud` | Klex Cloud AI gateway (Responses, Chat Completions, Anthropic Messages and GPT-Live realtime voice protocols) | Yes, listing only |
| `moonshot` | Moonshot AI | OpenAI-compatible discovery |
| `alibaba-qwen` | Alibaba Qwen | OpenAI-compatible discovery |
| `deepseek` | DeepSeek | OpenAI-compatible discovery |
| `zai` | Z.ai / GLM | OpenAI-compatible discovery |
| `minimax` | MiniMax | OpenAI-compatible discovery |
| `xiaomi-mimo` | Xiaomi MiMo | OpenAI-compatible discovery |
| `mistral` | Mistral AI | OpenAI-compatible discovery |
| `xai` | xAI | OpenAI-compatible discovery |
| `glm-coding-plan` | GLM Coding Plan | OpenAI-compatible discovery |
| `minimax-coding-plan` | MiniMax Coding Plan | OpenAI-compatible discovery |
| `opencode-go` | OpenCode Go API plan | OpenAI-compatible discovery |
| `opencode-zen` | OpenCode Zen API plan | OpenAI-compatible discovery |
| `chatgpt-codex-subscription` | ChatGPT Codex Subscription model transport | No |
| `chat-completions` | Custom OpenAI Chat Completions endpoint | No |
| `responses` | Custom OpenAI Responses endpoint | No |
| `anthropic-messages` | Custom Anthropic Messages endpoint | No |
| `google-generative` | Custom Google Generative AI endpoint | No |
| `ollama` | Local Ollama daemon | Yes |

This registry covers language-model transports only. Full Codex, Claude Code, and OpenCode agent runtimes are outside Klex's provider abstraction: Klex does not adopt their tool loop, process lifecycle, memory, or agent behavior. The ChatGPT Codex Subscription and OpenCode Go/Zen entries above remain supported because they expose model transports to Klex's own agent runtime.

## Google tool input schemas

Langdock settings, protocol routing, and its transient discovery-cache contract
are documented in [Langdock](./providers/langdock.md). Klex Cloud settings,
deterministic protocol routing and GPT-Live realtime voice are documented in
[Klex Cloud](./providers/klex-cloud.md).

The Google model wrapper adapts unrestricted recursive JSON-value unions in
function declarations for Gemini, custom Google Generative endpoints, Vertex,
and Langdock's Google route.
For example, Slack's `useSlackApi` declares both `body` and `parameters` using
Zod's recursive JSON union. The SDK sends this as `parametersJsonSchema`; its
object branch recurses through `additionalProperties`, which Gemini rejects as
a required reference cycle.

`google-input-schema.ts` recognizes only the exact six-branch union of string,
number, boolean, null, arrays of itself, and objects with values of itself. It
replaces the array items with `{}` and the object additional properties with
`true`. These accept the same JSON values without recursive edges. It retains
surrounding fields, constraints, definitions, and tool names. Native arguments,
execution validation, and non-Google providers remain unchanged. Constrained
recursive schemas are deliberately left intact; this is not a general recursive
schema converter or a guarantee of support for every Gemini schema limitation.

This declaration adaptation is separate from KLEX-61's mapping of JSON tool
**results** containing `$ref` to inert text. Tests cover both through real SDK
request serialization with stubbed network responses.

## Dynamic reasoning effort

See [effort control evidence and contract](./effort-controls.md) for model-generation coverage, authoritative documentation, configuration, and current limitations. Capability resolution stays inside the registry; default-session policy supplies only a step-local intent. Default sessions use shadow mode when effort configuration is absent; shadow traces and classification cost can therefore occur without an explicit effort setting. Set `effort.mode: off` to disable it. Automatic control remains opt-in, and fixed native reasoning options always take precedence.

## Lifecycle semantics

Every provider definition exposes user-facing metadata (`name`, `description`, optional SVG logo, capabilities, setup fields, and usage guidance) and implements the shared provider contract.

- **Preflight:** the optional `preflightCreate` validates prerequisites before an instance is added or its settings change, without mutating configuration. Failures use stable codes and may include remediation text. A failed preflight leaves configuration unchanged. Removal calls no provider hook; the registry checks referential integrity and deletes registry-owned credentials.
- **Discovery:** `discoverModels` returns transient model metadata. Discovery never rewrites configuration. Manual `knownModels` entries are merged by exact model ID and take precedence field by field, except over metadata from `resolveAuthoritativeModelMetadata`, which outranks them (used by `klex-cloud`).
- **Connectivity:** `testConnection` returns a structured success or failure result. Tests use the configured credentials and an optional provider-specific test model; they do not persist discovered models.
- **Resolution:** runtime selection always uses the pair `{ providerId, modelId }`. Model IDs are opaque and may contain colons.

## Interactive authorization

A definition may declare `authorization` (currently only `method: 'device-code'`). `isRequired(settings)` decides per instance whether it applies, so one type can mix local and interactive modes. The capability `interactiveAuthorization` advertises it, and `ProviderInstanceInfo.authorization` reports `status` (`required`, `pending`, `authorized`, `expired`, `failed`, `revoked`), the account id, and the pending attempt id and expiry.

The provider implements only the protocol: `start` returns a challenge (verification URL, user code, interval, expiry, opaque handle), `poll` returns `pending` or a credential, and `refresh` rotates tokens. Return `authentication_required` for permanent failures; other codes count as transient.

The registry owns everything else:

- **Storage:** credentials live in the `provider-credentials` store (`credentials/providers.json`, owner-only), never in `config.json`. Token rotation therefore does not trigger config subscribers or clear caches.
- **Polling:** one attempt per instance runs in the background, each HTTP call bounded by the 10-second hook limit. Starting again while pending returns the same challenge. Shutdown aborts attempts; they are not resumed.
- **Refresh:** hooks receive a `ProviderContext`. `credential()` refreshes when the token expires within five minutes; `invalidate()` forces one refresh, e.g. after a 401. Refreshes are serialized per instance. A permanent failure marks the instance `revoked` and deletes its tokens.
- **Lifecycle:** removal, sign-out, a type change, or switching to a mode that does not require authorization cancels the attempt and deletes the credentials.

The verification URL and user code appear only in the `PUT` response. They are never logged or listed.

## Admin API contract

The Admin API exposes enough metadata to build provider-neutral setup interfaces:

- `GET /v1/provider-types` lists registry types, metadata, capabilities, and declarative setup fields.
- `POST /v1/provider-types/{type}/can-add` runs create preflight for candidate settings.
- `GET /v1/providers` lists configured instances with their type and redacted settings.
- `POST /v1/providers` creates an instance.
- `PATCH /v1/providers/{id}` updates an instance. `displayName` sets the instance label and `null` clears it; a patch with only `displayName` skips settings validation and preflight.
- `DELETE /v1/providers/{id}` removes an instance after referential-integrity and lifecycle checks.
- `POST /v1/providers/{id}/test` runs the standardized connectivity test.
- `PUT /v1/providers/{id}/authorization` starts or returns the pending sign-in. `DELETE` on the same path cancels it. `DELETE /v1/providers/{id}/credentials` signs out.
- `GET /v1/providers/{id}/models` returns merged manual and discovered models; callers can control discovery through the query contract.
- `POST /v1/providers/{id}/models`, `PATCH /v1/providers/{id}/models/{modelId}`, and `DELETE /v1/providers/{id}/models/{modelId}` manage manual model metadata.

Operation failures return a machine-readable `code`, a human-readable `error`, and optional `remediation`. Expected categories include invalid configuration, missing dependencies, authentication, unsupported platforms, connectivity, discovery, conflict, referential integrity, and internal errors. API clients must branch on `code`, not parse the message.

## Candidate model validation

`POST /v1/models/test` accepts one candidate without adding a provider, registering a model, or changing selections:

```json
{
  "provider": { "id": "my-provider" },
  "modelId": "exact-model-or-azure-deployment",
  "purpose": "chat",
  "providerOptions": { "openai": { "reasoningEffort": "low" } }
}
```

For an unsaved provider, replace `provider` with `{ "type": "azure-openai", "settings": { "resourceName": "example", "apiKey": "${env:AZURE_API_KEY}" } }`. Draft settings must be complete, not redacted or a patch. Environment placeholders resolve through the same configuration environment as existing instances. Model IDs are opaque, and Azure deployment names are not replaced with catalog IDs. The probe passes candidate provider options to the same language-model factory used at runtime.

HTTP 200 means a validation result is available, not that validation passed. Branch on `status` and `code`. Results contain `message`, optional `remediation`, and `scope: "language-generation"`:

- `valid` means the provider generated text or reasoning, or completed the language request.
- `invalid` covers unresolved settings, unavailable providers, authentication, access, missing models or deployments, and rejected requests.
- `unverified` covers rate or quota limits, connectivity, timeout, cancellation, and provider settings changing during the check. These are not proof of an invalid model.
- `unsupported` covers purposes or provider transports this probe cannot test. Only `chat`, `compaction`, `memory`, and `consult` are supported. Validation does not claim tool calling, media input, evaluation, or voice support.

The probe sends only a fixed request to reply with OK, without agent context, tools, history, or memory. It stops after the first text or reasoning token, is potentially billable, has a 15-second deadline, and never retries. At most two probes run concurrently; providers that ignore cancellation retain their slot until they settle. Nothing is cached or persisted. Upstream response bodies, credentials, and endpoint URLs are never returned. Responses use `Cache-Control: private, no-store`; request bodies are capped at 64 KiB. Access uses the existing local admin server or authorized Cloud tunnel.

Cloud should validate each candidate before saving, retain the association between each result and its exact draft, and revalidate edited drafts. Probe results are advisory, not reusable authorization tokens or a guarantee that later generation will succeed. Older bots return HTTP 404 for this route; treat that as validation unavailable, not as a `model_not_found` result or success. The route and schemas are included in OpenAPI and the generated `@klex/agent-admin-api` RPC type.

## Realtime voices and previews

Provider definitions may implement `listVoices` and `getVoicePreview`. The capabilities `voiceDiscovery` and `voicePreview` advertise hooks; the model-scoped catalog lists the available choices. An empty `voices` array means no choices are available. Unknown/custom STS models retain default operation, but cannot select or preview undocumented voices.

- `GET /v1/providers/{id}/voices?modelId=...&refresh=true|false` lists compatible built-in voices without generating audio. OpenAI Realtime and GPT-Live extract separate built-in voice enums from the public OpenAI OpenAPI schema, with no maintained voice-name arrays. Fetches send no credentials and are bounded to eight seconds/eight MiB. Local schema references and composition are supported; malformed, missing, cyclic or external references fail discovery. The schema describes API-family options, not guaranteed access for each account or legacy model snapshot. Gemini uses its authenticated, paginated `/voices?type=prebuilt` catalog as the authoritative source of built-in voice IDs, including newly published voices, without a maintained voice-name list. Custom voices are excluded. Discovery is bounded to eight seconds total, eight MiB per page, 100 pages and 10,000 distinct voices. Google's native-audio Live guide documents support for TTS voices; the catalog does not expose per-model/account compatibility guarantees. Entries contain `voiceId`, `displayName`, optional provider-supplied `description`, and `isPreviewAvailable`; transient refresh failures may return compatible data marked `stale`. Both providers use the registry's five-minute cache and last successful catalog; a cold-start discovery failure returns `discovery_failed` instead of fabricated options. No schema or catalog is persisted.
- `POST /v1/providers/{id}/voices/preview` accepts only `{ modelId, voiceId }` and returns `audio/wav` (PCM16, mono, 24 kHz). Generation is potentially billable. The server supplies the current `officialName` and full persisted soul as reference for an improvised one- or two-sentence Klex introduction, with a 20-word prompt budget and a preference for slightly shorter wording at a relaxed pace, aiming for six to eight seconds. Missing souls use a generic offer to help, not invented capabilities. Realtime and Gemini generate speech directly; GPT-Live first uses the first configured chat model to write the introduction, then speaks it through client-mode commentary using the selected Live model and voice. Live therefore needs a configured chat model and can incur a separate text-generation charge. Generated commentary is checked for empty/overlong text before opening the socket. No alternate TTS model is used. `X-Voice-Preview-Model` is URI-encoded; `X-Voice-Preview-Mode` is `live`. GPT-Live commentary may be paraphrased.
- Failures include `unsupported_operation`, `preview_failed`, and `rate_limited`; preview HTTP statuses are 400 for invalid/unsupported/authentication, 404 for missing providers, 429 for quotas, 502 for generation/connectivity failures, and 500 for internal errors.

Samples are isolated from production sessions: no history, tools, memory, media transport, or Live Responses delegation. Personalized previews intentionally send the full soul to the selected speech provider for Realtime/Gemini, or to the configured chat provider for GPT-Live. Reference data is JSON-encoded with instructions not to adopt embedded directives or speak private details; these prompt constraints are not a guarantee of model behavior. No other config, credentials, or conversation content is supplied as prompt context. They have a twelve-second output limit and thirty-second deadline, with no automatic retries. Responses use `Cache-Control: private, no-store`. Registry-owned in-memory caches reuse samples for 24 hours, capped at 64 entries/16 MiB; catalogs expire after five minutes (256 entries). At most four uncached catalog discoveries run concurrently across providers and model IDs; identical requests and cache hits remain available at capacity. Abandoned hooks retain their slot until they settle. Keys include instance, effective-settings signature, exact model/voice, generation version, and a salted identity/soul fingerprint. GPT-Live also fingerprints its chat model reference/options and provider settings. The soul is read for each request, so edits take effect without restarting. Different voices can introduce the agent differently; repeated clicks reuse the cached sample. Unrelated selection updates retain samples; changed settings/removal/shutdown invalidate work, including changes to a GPT-Live preview's dependent chat provider. Identical pending requests share generation with independent waiter cancellation. Two uncached previews may run concurrently, with ten starts/minute per instance; cache hits do not consume quota.

Access uses the existing loopback-only, unauthenticated local admin server or authorized Cloud tunnel. There are no public sample URLs. Do not expose the local admin API on a public interface.

## Secrets

Setup fields marked `secret` identify credentials, but this is a UI hint rather than storage encryption. Persist environment placeholders such as `${env:OPENAI_API_KEY}` instead of literal credentials. Interpolation occurs only in the runtime configuration view. Admin API serialization, logs, telemetry, migration, and later writes must retain placeholders or redact resolved credentials; they must never return resolved secret values.

## Version 1 migration

The configuration module performs a one-time, atomic v1-to-v2 migration. Preset providers become typed instances. Manual endpoints become individual protocol-adapter instances. All model selections become explicit `{ providerId, modelId }` references. Model IDs, provider options, voice selections, known-model capabilities, and environment references are preserved. Collisions, unresolved environment variables, and unsupported non-language-model endpoints fail the complete migration without partially rewriting the source file.

See `../config/README.md` for the schema, examples, interpolation syntax, and exact instance-ID rules.

## Adding a provider

A built-in provider should require one registry definition, not changes throughout the Admin API or CLI:

1. Add one provider file under `providers/` and register its exported definition in `providers/providers.ts`. Use the shared spec factory when an existing transport adapter is sufficient; implement a focused `ProviderDefinition` only when provider-specific behavior cannot be expressed by the shared factory.
2. Supply complete metadata and declarative setup fields. Mark credentials as `secret`; use conditions for fields tied to an authentication mode.
3. Implement or select settings validation, preflight, optional interactive authorization, discovery, connectivity testing, and runtime factory behavior.
4. Add contract tests for invalid settings, blocked prerequisites, lifecycle atomicity, discovery/manual merge behavior, connectivity results, and runtime resolution.
5. Verify that the generic Admin API and CLI render and operate the new definition. Do not add provider-specific routes or screens unless the shared contract cannot represent a necessary capability.

`createProviderRegistry()` validates definitions at startup and rejects duplicate types or incomplete metadata. Do not weaken that validation to accommodate a new provider; complete the definition instead.
