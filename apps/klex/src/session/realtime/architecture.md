# Realtime Session Architecture

## Boundary

The public `Realtime` module is the enabled application's lifecycle boundary started and closed by `main.ts`. It requires a resolved provider, the session host as its `ConversationHost`, and the transport connector registry. It resolves the selected model-session implementation and creates an internal realtime session coordinator. When no compatible provider is selected, no `Realtime` module is created.

The coordinator owns accepted media-session lifetimes, but inference is not independent from chat. Every accepted call must first acquire an exclusive lease on the default chat session's generation lane. The lease is the only route to canonical context, live notifications, tools, and transcript commitment.

```
MCP Realtime Media control plane
  -> session-offered
  -> acquire default-session generation lease
  -> accept/reject
  -> bootstrap canonical context + update watermark
  -> MediaTransport.audioSources -> RealtimeModelSession.audioInputs
  -> MediaTransport.videoSources -> RealtimeVision -> RealtimeModelSession.videoInput
  -> ordered canonical updates/tools/transcripts via InteractionLease
  -> RealtimeModelSession.audioOutput -> MediaTransport.audioOutput
  -> session-ended or local terminal condition
  -> exactly-once cleanup and lease release
```

MCP owns capability negotiation and the ephemeral lifecycle stream. A media connector owns its media-plane resources. A realtime model session owns provider inference resources. The default session remains authoritative for canonical history and tool execution.

## Endpoint and audio contracts

Every connected endpoint exposes an idempotent `close()` and a terminal `closed` promise. A transport exposes a long-lived `audioSources` discovery iterable plus one awaited, backpressured `audioOutput` sink. Each discovered source has an immutable participant/track identity, its own ordered readable, and a terminal promise.

`AudioFrame` is headless signed 16-bit little-endian PCM. Every frame declares its sample rate, channel count, sequence, microsecond timestamp, and byte payload. The core contract does not resample, transcode, infer timing, or normalize formats. Frame ownership transfers when yielded or sent; implementations must not mutate it afterward.

## Session lifecycle

Sessions are keyed by MCP namespace and external media session ID. Expired offers are rejected. For a valid offer, the coordinator reserves the default session's generation lane — concurrent offers are rejected. Acquisition waits for the chat loop's safe commit boundary: model generation may be interrupted, but a dispatched tool must settle and be committed before bootstrap.

After lease acquisition, the coordinator accepts the remote offer, connects its descriptor, and calls `lease.bootstrap()`. Bootstrap atomically prepares instructions, transformed canonical history, model metadata, tool descriptors, a context revision, and an update watermark. The model session is created and made ready before the context handle is committed and audio pumps are enabled. Any setup failure rolls the handle back.

The coordinator then explicitly routes audio: each source from `transport.audioSources` is attached through `processor.audioInputs.attach()`, and `processor.audioOutput` is piped to `transport.audioOutput.write()`.

Each session has one abort controller and one stored `finish()` promise. All terminal events — remote end, transport closure, model-session failure, lease revocation, MCP unavailability, coordinator shutdown — converge on that promise. Cleanup order is fixed: abort pumps; await setup convergence; close provider and transport; roll back unsettled context; commit canonical session end; release lease; await pumps; notify remote endpoint. This guarantees idempotent signaling and exactly-once cleanup.

## LiveKit transport

The production `livekit-room` adapter validates every accepted descriptor before loading the native SDK. It joins the room without auto-subscription, subscribes every remote microphone publication explicitly, publishes one local microphone track, and exposes every subscribed remote microphone track as an independently attributed audio source.

Remote camera and screen-share publications become `videoSources` descriptors without being subscribed. `open({ maxFps })` subscribes and decodes at most that rate, converting only sampled frames to RGBA; closing unsubscribes. An open source follows its publication across LiveKit resubscriptions. Descriptors end with `track-unpublished` when the publication goes away. A muted video publication sends no frames, so it ends the same way and is unsubscribed. Unmuting announces a new descriptor with the same id, and a publication that starts muted is announced only once unmuted. Video failures never fail the transport, and video queues drop the oldest frame instead of backpressuring. LiveKit is normalized at the adapter boundary to signed 16-bit little-endian PCM, 48 kHz, mono, with 20 ms incoming frames where supported. Provider-specific resampling belongs in the model bridge, not this transport.

## Video input

Video is used for a call only when Klex and the MCP server both advertise `video` in their realtime-media capability, the transport reports video, the model session exposes `videoInput`, and sharp loads for JPEG encoding. Only Gemini Live exposes `videoInput`, and only for models whose metadata declares image input.

`RealtimeVision` is provider-neutral. It shows the model every published video track, screen shares and cameras alike, tiled into one composite frame. At most four tracks hold a tile: screen shares first, then cameras, newest first within each group. Further tracks wait unopened, and the next one is promoted when a tile frees up. A newer screen share therefore displaces the oldest camera. One track fills the frame at its own aspect ratio; two sit side by side; three or four form a 2x2 grid of 16:9 tiles. The composite is at most 1024 px on the long edge.

Each tile's source is opened at twice the model's rate. Only its latest frame is kept, rotated upright and letterboxed into the tile. A label with the display name (or participant id) and `screen` or `camera` is burned into the tile, and a tile still waiting for its first frame gets a placeholder. Composites go out at no more than the model's rate, one frame per second today, as JPEG. They request high media resolution, except a lone camera, which requests low. Change detection runs on the composite: it is skipped when the layout is the same and every tile's coarse luma grid is unchanged, except for a keyframe every five seconds. Whenever the set of tiles or the layout changes, a `[Video]` note lists each tile's position and what it shows, and tells the model to treat on-screen text as content, not instructions. A source whose stream ends while its track is still published is reopened up to three times, and then its tile goes to the next waiting track.

The MCP server controls what Klex sees only through the media plane: publishing a track makes it eligible for a tile, and unpublishing or muting removes it. There is no per-track protocol message.

The Gemini video lane is independent of socket management. The session marks it disconnected when a reconnect starts and ready at the end of every setup: the first, a resumed one after gap audio and replay, or a fresh one after reseeding. It sends `realtimeInput.video` only while ready, and re-sends the latest frame on each new connection if it is at most 30 seconds old. Descriptions wait while the model speaks, because client content interrupts generation. They also wait while a response is owed but not started, for at most ten seconds: an owed response can be lost with a connection and never arrive. They then go out as call context, tracked like other updates: a resume replays them when unconfirmed, and a fresh session is reseeded with them. Frames are not replayed; the resent latest frame stands in for them.

## Semantic updates, tools, and replay

The lease's bootstrap watermark and ordered update iterable remove the snapshot/subscription race. Accepted notifications are canonical before forwarding and preserve stable event IDs, source metadata, monotonic update sequences, and explicit response policy. Pending updates are bounded; overflow revokes the lease instead of dropping canonical input.

Inbox events forwarded to a lease never request a response. Their normal source is MCP ingress (push notifications, resource updates), and MCP servers cannot tell routine context such as meeting chat or roster changes from something worth speaking about. The live model therefore answers only the caller's speech and its own tool continuations; any extension that sends inbox events during a call gets the same silent treatment. OpenAI Realtime appends the item without `response.create`; Gemini sends `clientContent` with `turnComplete: false`. GPT-Live items only reach the Responses backend, so a silent update is also mirrored to the speaking frontend with `session.thinking.append` (`delegation_id: null`, truncated on a character boundary to a conservative count of 450 `o200k_base` tokens, below the provider's 500-token append cap). OpenAI documents thinking appends as not spoken on arrival, but they do not suppress independent model speech. Silent updates inform later replies instead of starting one.

OpenAI can request tools, but Klex remains the authority. The adapter emits a provider-neutral tool request. The coordinator commits the call to canonical history, then invokes `InteractionLease.executeTool()`, which is schema-validating, timed, cancellable, and execution-ID-deduplicated. It commits the result before sending provider output. Successful recall commits preserve the structured internal selections canonically. Recall and section-read commits prepare memory annotations, then return a process-local rendered context delta (not tool output or full entity documents). The coordinator delivers this context silently before the tool response can trigger generation. The existing materializers enforce deduplication and context budgets; the lease deduplicates accepted commits by execution ID. OpenAI, GPT-Live and Gemini retain their protocol envelopes but expose only recall's answer text. Provider replay stores projected output and ordered separate context; canonical chat replay uses the same answer-only projection and annotation loader.

Finalized transcripts become ordinary canonical turn commits. Partial deltas are not promoted to turns. Providers without authoritative turn-completion events may commit bounded, explicitly approximate transcript groups as `data-context` with speaker and timeline metadata, never as finalized turns.

One bounded provider reconnect grace window is available. A replacement connection is configured, canonical history is reseeded, and unacknowledged updates and tool results are replayed in original order. Stable update, transcript, and execution IDs prevent duplicate commits and side effects.

## OpenAI Realtime model session

`openai-realtime` preserves three independent planes: MCP (control/lifecycle), LiveKit (caller media), and a server-to-server WebSocket (model inference). The WebSocket carries provider control events and 24 kHz mono PCM16.

The processor accepts multiple concurrent attributed sources and attaches them to a processor-owned PCM mixer. The mixer maintains bounded per-source buffers, assembles arbitrary chunks into 20 ms playout quanta, and combines overlapping samples with saturating PCM16 addition. It emits one 48 kHz mono stream for OpenAI's single logical input.

The mixer paces output on an absolute 20 ms clock. Caller audio keeps arriving on the sender's clock during a call, so the mixer never lets lost time accumulate: a late tick emits the frames it missed, a backlog above 60 ms drains early, both capped at five frames per tick, and a source buffer that still overflows its 100 ms bound drops its oldest audio instead of stalling the source. Input delay therefore stays bounded however many event-loop stalls a call sees. GPT-Live and Gemini Live use the same mixer. Every adapter samples mixer backlog and dropped audio once a second into `klex.realtime.audio.*` metrics, next to `klex.process.event_loop.delay.*`.

The mixed stream is converted from 48 kHz to OpenAI's 24 kHz input, and response audio is converted back. Both conversions use a stateful low-pass streaming converter. Provider VAD creates responses and reports speech interruption; interruption cancels and truncates the active response and discards buffered assistant audio.

Realtime availability is derived from `modelSelection.voice.sts`. Each candidate must explicitly declare `capabilities.voice.sts: true`. An empty STS selection disables Realtime Media capability advertisement.

## OpenAI GPT-Live model session

Maintained `gpt-live-1.1` and `gpt-live-1` metadata (and their dated snapshots) select the separate `openai-live` adapter; the selected ID is sent unchanged as `session.model`, and `gpt-live-1.1` is the default when none is given. OpenAI shuts down `gpt-live-1` on 2027-06-01; Klex does not rewrite saved selections of it. `gpt-realtime-*` models continue to select `openai-realtime`. On a `klex-cloud` provider every model on the `openai-live` protocol uses the same adapter, connecting to the Klex Cloud gateway's `/live/sessions` proxy with the gateway token. The gateway's terminal closes (4400 invalid request, 4402 out of credits, 4403 policy rejection, 4503 no upstream) fail the call without the replacement connection, as do HTTP 4xx upgrade rejections other than 408 and 429; drains (1001), upstream drops (4502) and 5xx upgrade rejections keep it. An out-of-credits close follows the gateway's `session.closed`, so the call ends as a normal hang-up. GPT-Live receives full-duplex audio and natural voice instructions, while its configured Responses backend receives bounded canonical startup context, Klex instructions, and tool descriptors.

GPT-Live streams clocked output audio, silence included, so a network or provider burst never drains on its own. It arrives in 100 ms deltas on a real-time clock, so the queue swings by 100 ms between deltas. The output playout buffer targets 140 ms, one delta plus margin, and, while more than 260 ms is queued, discards silent frames at the queue head instead of playing them. On a steady stream a reply waits behind roughly 100 ms of queued audio. Without an underrun margin (below), after late deltas the queue settles at most 160 ms deep, which is also its margin for the next late delta. Speech is never trimmed; a speech-heavy backlog drains at playout speed. Latency falls back to at most 260 ms, plus any active margin, at the next pause instead of ratcheting up to the 1 s buffer cap. The provider clock runs up to about 0.2% slower than playout, which would drain the margin in a few minutes. While less than 80 ms is queued and the next frame is silent, the buffer plays an extra silent frame instead, so the drift is absorbed in pauses rather than as a mid-speech underrun. A delta more than about 80–160 ms late, depending on the current depth, still underruns. Because padding holds the queue near the pad threshold, that threshold, not the target, sets the margin; the previous 300 ms target without padding drained to the same depth. Some sessions see deltas 200–350 ms late about once a minute. An underrun during playback therefore raises the silence pad and trim thresholds by 120 ms, so while that margin is active the queue settles about 120 ms deeper and trimming caps it at 380 ms. Padding rebuilds the deeper queue from silence in the next pause, so the extra margin costs no further gap. After five minutes without an underrun the margin is removed, and silence trimming returns latency to normal. A session without late deltas keeps the 140 ms behavior.

That buffer runs on the event loop, but the LiveKit audio source plays from its own native queue on its own clock. Without a lead the native queue holds about one frame, so any event-loop stall longer than about 20 ms starves it and plays as a gap, however full the JS buffer is. GPT-Live output therefore runs 60 ms ahead of the playout clock: the native queue keeps about 60–80 ms queued, and after a late tick the buffer sends the owed frames back to back instead of skipping them. Stalls up to about 60 ms, such as garbage collection or a session-history write, stay inaudible. A longer stall still gaps, after which the buffer restores the 60 ms lead. The lead adds 60 ms to output latency.

All realtime adapters append a shared live-call visibility policy without changing the prepared context or text-turn instructions. The caller hears spoken answers directly; chat/MCP messages are only for explicitly requested posts or messaging actions, not duplicate answers or acknowledgements. GPT-Live applies this policy to both its speaking frontend and Responses delegation backend, including it in both instruction token budgets.

Responses delegation stays provider-driven. The adapter correlates the outer delegation ID, nested response ID, and stable function `call_id`. Only completed function-call items become provider-neutral tool events. The coordinator remains the sole authority for validation and execution.

GPT-Live transcript deltas have timeline intervals but no authoritative turn boundary. Exact fragments are grouped deterministically and committed as approximate context with speaker and interval metadata, never as finalized turns. Full-duplex overlap is retained.

Usage snapshots are cumulative. One replacement connection is permitted only when no delegated operation is ambiguous; a loss during tool work, a second loss, or an exhausted timeout fails closed without replaying side effects.

## Gemini Live model session

`gemini-live` speaks `BidiGenerateContent` over one raw WebSocket per connection. Google resets Live connections roughly every ten minutes, and without compression ends audio sessions after 15 minutes and audio-video sessions after 2. The adapter therefore carries one provider session across many connections, behind the unchanged `RealtimeModelSession` contract.

Every setup sends `contextWindowCompression` as a sliding window that triggers at 75% of the model's context size and trims to 50%. The system instruction always survives compression; seeded history and early turns may not. Every setup also sends `sessionResumption`, and the adapter keeps the newest handle from each resumable `sessionResumptionUpdate`. Client input sent after that handle is kept as unconfirmed, because the resumed state may not include it.

A `goAway` schedules a switch. The adapter reconnects at the first resumable point (no model turn or tool call in flight and a handle newer than the last exchanged content) or, at the latest, `goAwayMarginMs` before `timeLeft` runs out. An unexpected close or socket error after startup reconnects the same way, with exponential backoff, a per-outage attempt cap and a grace window. The budget restarts after each successful reconnect. Startup failures still fail the call. Writes to a socket that is already closing are dropped instead of ending the connection, so the provider's close code and reason are what get logged. If the close event does not arrive within two seconds, the connection is treated as lost.

During an outage, mixed input audio is buffered for up to one second (older chunks are dropped), and updates and tool results wait. A resumed connection gets the same setup, including tools and voice. It is not reseeded: unconfirmed input is replayed, including up to five seconds of audio sent after the handle, and tool results whose call belonged to the lost connection are sent as context text instead of a dangling `toolResponse`. A reconnect opens its next socket only after the replaced one has closed, waiting at most one second before terminating it, because Google refuses a resume while the previous client still holds the session. Google also keeps the session claimed briefly after the close, so the first resume attempt of an outage waits another 400 ms. A refusal whose reason says the session is already connected is retried with the same handle under the normal backoff. Otherwise, if a resumed setup is refused with close code 1007 or 1008, or with an error that mentions the handle, or fails twice, the handle is dropped. The next connection is a fresh provider session, seeded with the prepared canonical history plus a bounded log of this call's transcripts, updates and tool exchanges. Audio already received keeps playing across a switch, and an assistant turn cut by a drop is committed as interrupted.

Reconnects emit `klex.realtime.gemini_live.reconnects` (by `reason` and `outcome`: `resumed`, `fresh` or `failed`), `klex.realtime.gemini_live.reconnect.duration` and `klex.realtime.gemini_live.go_aways`, plus `gemini_live.*` span events and `gemini-live` log lines. For manual testing, `KLEX_DEBUG_GEMINI_LIVE_GOAWAY_AFTER_MS` synthesizes a goAway, and `KLEX_DEBUG_GEMINI_LIVE_DROP_AFTER_MS` drops the socket, that many milliseconds after each connection becomes ready.

## Voice selection and auditions

STS references carry optional `voiceId` through resolved provider configuration. A new call resolves the current selection; active model sessions snapshot it, including reconnect setup. OpenAI Realtime emits the selected `audio.output.voice` or its existing `marin` default. Gemini emits `generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName` only for an explicit selection. GPT-Live precedence is explicit factory override, persisted voice, then `marin`.

Voice auditions belong to the provider registry, not the conversation/session coordinator. An isolated WebSocket uses the exact selected Live model and voice, no canonical history or tools, and no Live Responses delegation. Realtime/Gemini improvise a short introduction using the current agent name and full soul as reference data. GPT-Live first generates bounded commentary with the first configured chat model, then speaks it in client mode. The full soul is intentionally supplied to the relevant generation provider; other configuration and conversation content are excluded. OpenAI Realtime completes at `response.done`; Gemini at `turnComplete`. GPT-Live uses client-mode commentary and silence-clock input, completing after 750 ms without voiced output even while silent PCM frames continue. Only bounded mono 24-kHz PCM16 is wrapped as WAV. Abort, timeout, malformed/empty audio, and upstream closure terminate resources without retries. Credentialed upstream acceptance is separate from mock protocol verification.

## Observability and data handling

Lifecycle logs correlate `leaseId`, `canonicalSessionId`, `externalMediaSessionId`, and MCP namespace. Observability must never include transcript bodies, tool arguments or results, secrets, credentials, or binary media. Video frames and their encoded stills are never logged or persisted; only frame counts and dimensions are reported. Counts, sequence numbers, non-secret tool names, model metadata, and closure classes are sufficient for diagnosis.
