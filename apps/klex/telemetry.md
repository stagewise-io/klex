# Klex telemetry

Telemetry is **off by default** and there is no default endpoint. It is configured only per process through CLI arguments or environment variables; it is not part of `config.json`, the settings UI, or the Admin API. Legacy `telemetry` entries in existing config files are ignored. CLI values take precedence over environment values.

Aggregate product analytics are a separate, on-by-default system with their own opt-out; see [product-analytics.md](./product-analytics.md).

| Setting | CLI | Environment |
| --- | --- | --- |
| OTLP base URL (enables telemetry) | `--telemetry-endpoint <url>` | `KLEX_TELEMETRY_ENDPOINT` |
| Level: `basic`, `advanced`, or `debug` (requires endpoint) | `--telemetry-level <level>` | `KLEX_TELEMETRY_LEVEL` |
| Debug telemetry (requires endpoint) | `--telemetry-debug` | `KLEX_TELEMETRY_DEBUG=1` |
| Allow plain HTTP on any host | `--telemetry-allow-insecure` | `KLEX_TELEMETRY_ALLOW_INSECURE=1` |
| Force off (overrides everything) | `--disable-telemetry` | `KLEX_DISABLE_TELEMETRY=1` |
| Extra OTLP headers (JSON object) | — | `KLEX_TELEMETRY_HEADERS` |

Levels:

- `no` (default): no OTLP logs, traces, or metrics are exported or collected.
- `basic` (endpoint and explicit level): process and aggregate usage metrics with bounded, low-cardinality dimensions, plus sanitized WARN-and-above logs and `klex.bot_issue` records (fingerprint, cause chain types and frames; see [the schema](telemetry-schema.md#bot-issues)). No traces, session IDs, names, or discrete event logs are exported. Intended for fleet health and crash diagnosis (memory, heap headroom, CPU, uptime).
- `advanced` (endpoint set): lifecycle, aggregate usage, process metrics, operational span detail, bounded error diagnostics, and identity-bearing per-session metrics for active-session state, history size, tool calls, and last-call token/cache usage, with sanitized WARN-and-above logs plus the discrete event logs below. It excludes AI content and raw stack traces; bot issues carry at most eight bounded frames per cause. Session IDs, names, parent relationships, and tool names make advanced exports sensitive operational data.
- `debug` (endpoint and explicit opt-in): adds all log levels (TRACE and above), arbitrary structured log fields, and content-enabled tracing. **Debug traces export chat content, prompts, tool payloads, and other PII.** Logs leave them out; see [Log content](#log-content). All exported log messages are best-effort sanitized for credentials, secrets, and URLs; debug additionally preserves arbitrary structured fields after recursively redacting sensitive field names. Use only with a collector you control. Passing `--telemetry-debug` without an endpoint is a startup error.

Without an explicit level, an endpoint selects `advanced`, and the debug flag selects `debug`. An explicit level without an endpoint, an unknown level name, or the debug flag combined with `basic` or `advanced` is a startup error. `--disable-telemetry` overrides every other setting.

While telemetry is active, Klex shows a persistent warning naming the endpoint: a yellow banner in the interactive UI (and a framed notice on stderr in headless mode) for `basic` and `advanced`, and a red, high-contrast banner for `debug`. The warning also states when telemetry is sent unencrypted over HTTP.

The telemetry identity is a random UUID generated per process. It does not include hostnames, usernames, network addresses, or machine fingerprints.

## Log content

Logs on every sink (stdout, `diagnostics/debug.jsonl`, OTLP at any level) leave out what people and models write in log fields. The root logger applies one rule by field name, so a new tool is covered without an entry anywhere:

- Content fields such as `input`, `result`, `message`, `text`, `title` or `description` are replaced by their shape: field names, types and lengths. Numbers, booleans and generated IDs stay. `{ chatId: 7, text: 'hi' }` is logged as `{ chatId: 7, text: 'string(2)' }`.
- Errors in local logs keep name, code, status, URL, stack frames and causes; OTLP exports keep what their level allows. What a message quotes from its input becomes `[N characters]`; names of fields, models and tools stay.

Bot issues and the termination log use the same rule for error messages. The rule cannot recognize content that an error message contains without quotes, and it does not check the log message itself. So quote interpolated content in errors, and never interpolate it into a log message.

## Model content format

AI SDK spans come from [`@ai-sdk/otel`](https://www.npmjs.com/package/@ai-sdk/otel), pinned to the version matching `ai`. Each call produces an `invoke_agent` span with `step` (`gen_ai.operation.name=agent_step`) and `chat` children. Every span of a call carries Klex operational attributes (`klex.call.source`, `klex.extension.id`, `klex.model.*`); Agent Observability recording identity (`gen_ai.agent.id`, `gen_ai.agent.name`, `gen_ai.conversation.id`) is attached only to `chat` (`languageModel`) and `execute_tool` spans.

Klex executes tools itself, so `execute_tool {tool}` spans come from the session tool executor, not from `@ai-sdk/otel`. They carry `gen_ai.tool.*`, `klex.session.id`, and `klex.outcome`; at `debug` also `gen_ai.tool.call.arguments` and `gen_ai.tool.call.result` (each bounded to 4 KiB).

At `debug`, content is recorded in the [OpenTelemetry GenAI semantic-convention](https://opentelemetry.io/docs/specs/semconv/gen-ai/) parts format. Below `debug`, content is not captured at all:

- `gen_ai.system_instructions`: JSON array of `{ type: 'text', content }` parts.
- `gen_ai.input.messages`: JSON array of `{ role, parts }`. Parts are `text`, `reasoning`, `tool_call`, `tool_call_response`, `uri`, and `blob`. Inline `blob` bytes are removed at export; `modality` and `mime_type` are kept.
- `gen_ai.output.messages`: JSON array of `{ role, parts, finish_reason }`.
- `gen_ai.tool.definitions`: JSON array of tool definitions on `chat` spans.

System instructions, input, output, and tool definitions are each limited to 512 KiB of serialized JSON. When input messages exceed the limit, the oldest are dropped (the last message is always kept) and `klex.telemetry.input_messages_dropped` records the count. When a document still exceeds it, the largest part payloads are shortened (by UTF-8 bytes), then the largest remaining strings, and `klex.telemetry.content_truncated=true` is set. A document that still cannot fit is exported as an empty placeholder (`[]`). The exported value is valid JSON in every case: debug credential redaction runs on each string inside the document, not on the serialized text.

## Grafana Agent Observability

AI SDK spans are built for [Grafana Agent Observability](https://grafana.com/docs/grafana-cloud/monitor-applications/ai-observability/). Only `chat` (`languageModel`) and `execute_tool` (`tool`) spans carry `agento11y.record=true`, `gen_ai.conversation.id`, `gen_ai.agent.id`, and an explicit `gen_ai.agent.name`; wrapper spans (`invoke_agent`, `agent_step`) and background housekeeping extension calls (`context-compaction`, `episode-summary`, `core:instinct-classifier`) carry `agento11y.record=false` so they remain visible in Tempo without duplicating Sigil generations or cluttering user conversations. Klex-owned GenAI spans (`execute_tool`) receive `agento11y.record=true`, `gen_ai.agent.id`, `gen_ai.agent.name`, and the active bounded `gen_ai.conversation.id` from a span processor at span start.

Agent Observability groups conversations by `gen_ai.conversation.id` alone, across all agents in a stack, and loads an entire conversation unpaginated. Every agent's default session has the internal session id `default`, so its conversation id is exported as `default:{agentId}:{epochId}` (using the enrolled cloud client id, or the per-process `service.instance.id` while not enrolled). Long-lived `memory-retrieval` child sessions similarly export `{sessionId}:{epochId}`. Epochs rotate on compaction checkpoints, after 100 recorded generations, or after 45 minutes of inactivity, keeping every exported conversation bounded and at most 255 characters long. Short-lived child session ids are exported unchanged. `klex.session.id` always keeps the internal session id.

- `advanced`: Agent Observability records metadata only (model, provider, token usage, latency, errors, agent and conversation ids).
- `debug`: Agent Observability also records the content described above, including tool calls and tool results.

The marker only routes data that the selected level already exports; it does not raise the level. Other OTLP backends ignore it.

## Export and shutdown timing

Metrics export every 30 seconds by default. Traces and logs use five-second batch intervals. These are operational choices, not universal OpenTelemetry requirements: the OpenTelemetry JavaScript metrics examples commonly use 60 seconds, while shorter intervals such as 15 seconds are also documented for push-based metrics. Klex uses 30 seconds to reduce short-process loss without creating a request per sample.

Counters and histograms are recorded when events happen and observable metrics are collected at export time; the 30-second interval only controls delivery. Logs and completed spans are batched every five seconds. On shutdown, Klex stops runtime producers, explicitly force-flushes metrics and traces, then disposes providers and logs. The default shutdown budget is 15 seconds, configurable with `KLEX_SHUTDOWN_TIMEOUT_MS` from 1,000 to 120,000 ms. The budget must exceed the exporter timeout on deployments with slow or distant backends.

Advanced and debug also emit structured logs (INFO, exported despite the WARN threshold at advanced) for every session state transition, lifecycle event, inbox change, retry, completed tool call, and completed model call. Use these discrete events for timelines and event lists. Do not infer exact transition times from 30-second gauge samples.

## Grafana state-transition timeline

Create a dashboard variable named `session` using the Loki data source and a query-result variable. The following query returns sessions that emitted a transition during the selected dashboard range:

```logql
sum by (klex_session_id) (
  count_over_time(
    {service_name="klex"}
      | event_name="session.state_changed"
    [$__range]
  )
)
```

Set the variable regex to `/klex_session_id="([^"]+)"/`. Grafana Loki normalizes dots in OTLP attribute names to underscores, so source attribute `klex.session.id` is queried as `klex_session_id`. If your Collector promotes `service.name` under a different Loki label, replace `service_name` with that label.

Add a **State timeline** panel with the Loki data source. Select **Range** rather than **Instant**, use **Logs** as the query type, and use:

```logql
{service_name="klex"}
  | event_name="session.state_changed"
  | klex_session_id="$session"
  | line_format "{{.klex_session_state_value}}"
```

Apply these panel transformations in order:

1. **Convert field type**: convert `Line` to number. The Loki `Time` field must remain unchanged.
2. **Organize fields by name**: keep `Time` and `Line`, hide unrelated metadata, and rename `Line` to `State`.
3. If required by the installed Grafana version, add **Prepare time series** with **Multi-frame time series**.
4. Select **State timeline** visualization and enable **Connect null values: Always** so each event's value persists until the next transition.

Configure value mappings: `0 = Idle`, `1 = Working`, `2 = Retrying`, `3 = Leased`, `4 = Success`, and `5 = Terminated`. Use exact-value color mappings for stable colors. Keep the query as a logs/table query; wrapping it in `last_over_time` or another range aggregation reintroduces time buckets and can hide short transitions. Registration emits an initial state event, so the timeline has a defined starting value whenever the session is registered inside the selected range.

For a transition table alongside the graph, remove `line_format` and keep timestamp, `klex_session_state_from`, `klex_session_state_to`, `klex_session_name`, and `klex_session_id`. Sort ascending by timestamp. These are Loki's normalized forms of the dotted OTLP attributes. This table remains the authoritative exact sequence if two transitions share the same rendered pixel in the timeline.

## Local development and deployments

For development builds, CI environments, and deployments that require a local telemetry backend, we recommend the [`grafana/otel-lgtm`](https://github.com/grafana/docker-otel-lgtm) Docker container. It provides a local OpenTelemetry Collector with Grafana, Loki, Tempo, and Prometheus-compatible storage, so logs, traces, and metrics can be inspected without sending them to Grafana Cloud.

Start it with the published image and expose the OTLP HTTP and Grafana ports:

```bash
docker run --rm --name klex-otel-lgtm \
  -p 3000:3000 \
  -p 4318:4318 \
  -p 4317:4317 \
  grafana/otel-lgtm:latest
```

The container's Grafana UI is available at `http://localhost:3000`. For a deployment, keep the container on the private network and put it behind an authenticated HTTPS reverse proxy. Klex requires telemetry endpoints to use HTTPS in deployments. For local development only, plain HTTP is allowed for `localhost`, `127.0.0.1`, and `::1`; do not use the container's plain HTTP listener outside loopback.

`--telemetry-allow-insecure` / `KLEX_TELEMETRY_ALLOW_INSECURE=1` accepts plain `http:` for any host. It exists for collectors on a trusted private network, such as an in-cluster collector reached through a Kubernetes service. Klex refuses to start if `KLEX_TELEMETRY_HEADERS` is set together with a non-loopback HTTP endpoint, so collector tokens are never sent in cleartext; the in-network collector must authenticate upstream itself. Set the proxy URL with `KLEX_TELEMETRY_ENDPOINT` or `--telemetry-endpoint`; Klex appends `/v1/logs`, `/v1/traces`, and `/v1/metrics` for the OTLP HTTP exporters.

Treat the local LGTM instance as sensitive operational data. Apply the same retention, access-control, and debug-mode rules as any other telemetry backend, and use `no` telemetry when a build or deployment must not export telemetry at all.

Telemetry collection is not a legal privacy guarantee. Product documentation, user consent and disclosure, Grafana Cloud retention/access controls, processor agreements, and jurisdiction-specific requirements must be handled operationally.
