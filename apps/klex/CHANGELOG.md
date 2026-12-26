# Changelog

All notable Klex changes are documented here.

## 0.53.1 (2026-12-26)

### Bug Fixes

- stop runaway memory on cancelled requests with Node 26.15.1 (7036ebb)
- stop reading the whole program file for a log line at startup (b667264)
- keep checked batch items in compaction summaries (ecaf5f0)
- drop finished items from compaction summaries and aim for 600 words (0b10eba)
- keep the previous summary whole in the compaction transcript (e4b45a6)

### Other Changes

- cover compaction keeping the previous summary whole (11d503c)

## 0.53.0 (2026-12-22)

### Features

- show and load MCP skills omitted by a cap (9865cf8)
- serve MCP server skills (SEP-2640) (37ae86e)
- add MCP skills trust and limits config with v19 migration (0d409c7)
- add PUT /v1/soul to save a provided soul without a model call (7303bac)

### Bug Fixes

- keep clipped omitted-skill pages external in history (646f0c5)
- mark a refused MCP skill's reason as external data (dcc9a23)
- keep leading slashes when matching refused MCP skills (9262a06)
- match refused MCP skills whose name or URI holds a slash (9facab7)
- pin a child's task only when its creator says so (009d945)
- size memory compaction by the models the session runs on (2671298)
- redact MCP diagnostic errors with the shared credential scrubber (0d59fd0)
- hydrate MCP skills after matching, retry failed listings, and redact listing errors (6bee129)
- cap MCP skill references by the file limit and isolate shared read aborts (35fc447)
- upgrade MCP SDK to 2.6.0 (5bd658c)
- strip nested soul tags until stable when loading the soul (0bfe18f)
- apply the PUT soul length limit after sanitization (b06b609)

### Other Changes

- drop the unused trust flag on refused MCP skills (16f4039)

## 0.52.2 (2026-12-21)

### Bug Fixes

- give tunneled soul writes Klex Cloud's 190 s budget (CLOUD-419) (e36384e)

## 0.52.1 (2026-12-21)

### Bug Fixes

- refresh changed MCP tool lists only with the push capability (b04e522)
- declare push on legacy-era MCP tool requests (2d7f19d)

## 0.52.0 (2026-12-18)

### Features

- add gpt-live-1.2 with WebRTC camera and screen video (cdc8a77)
- report Fola as the default voice for Gemini Live 1 and Duplex 1 (01c7f41)
- run Gemini Live Duplex 1 on the Live Interactions API (126d735)
- support Gemini Live 1 realtime voice (55a5841)

### Bug Fixes

- keep GPT-Live silence sample-contiguous across stalls (a397c09)
- keep GPT-Live RTP time across silence stalls (852a53c)
- pace GPT-Live silence on the RTP clock and catch every media failure (9ae7d95)
- keep GPT-Live WebRTC audio flowing and tighten media fallback (9cf25d5)
- let todo triggers end silently and stop empty stops from failing turns (916cd04)
- reset Duplex intake pause and wait for the dropped socket on reconnect (63ae40d)
- bound Gemini Live Duplex output playout near 250 ms (bb34e86)
- wait for a pending reconnect to close before detached completion (dd91c69)
- harden the Gemini Live Interactions session (a79beb6)

### Other Changes

- assert empty-stop decision precedes instinct commit (8d3a5b3)
- finish the retried detached completion (a3bdd8b)
- scope the Live Interactions completion guarantee (c3e0830)

## 0.51.0 (2026-12-18)

### Features

- add opt-in per-bot AI disclosure toggle (85e8c05)
- batch voice transcripts into one open message per call (595e1c1)
- align learned skill prompts with problem and outcome context (2fc0a49)

### Bug Fixes

- keep Gemini resumes, reasoning leaks and segment joins out of voice transcripts (7b4fd61)
- use real timezone abbreviations instead of initials (74746b3)
- answer MCP config errors by error code, not by route (4be02aa)
- record voice observations until the attachment is released (5411c2d)
- log resumed installs and state update limits precisely in docs (8e57d8c)
- address review findings on update holds and macOS scan (4ed1dd3)
- prune old installs and hold updates during calls and on full disks (6a33461)
- pair history references in both directions when comparing (742ef17)
- compare non-plain history values by structured serialization (b39f0bf)
- compare history snapshots by structured-clone semantics (7492f24)
- copy history messages holding non-plain values instead of comparing them (0846e0a)
- bound memory caches and keep non-plain history values exact (1f2b936)
- treat null-prototype history objects as plain when comparing snapshots (d091164)
- address review findings on bounded log output (3ca2eb1)
- bound console and diagnostics log output so it never blocks (9008a45)
- count each discarded Gemini frame once and copy kept trimmed audio (2812eef)
- trim caller silence only while a single source is attached (c99cda4)
- keep silence trimming active at the mixer memory bound (622afba)
- keep caller speech through event-loop stalls in realtime calls (5b6ac4c)

### Other Changes

- give the all-zone timezone checks a longer timeout (494a4b8)
- cover timezone abbreviations in winter and without a CLDR name (e81a559)
- cover MCP route answers for every config error code (e63865e)
- skip skill rule edits in the memory fixture when it has no skills (d2ce7af)
- make memory annotation incremental in message count (a722e02)
- record a golden memory loading scenario with voice fragments, rule changes and idle, and benchmark a long voice call (7e9e6a4)
- skip re-hashing unchanged messages in history sync (c0d9dba)
- fix CI for update deferral mock and multi-call sleep holder (983fab9)
- make per-step memory loading and history preparation incremental (3d79b60)
- pin rendered memory context on a realistic session and add a step benchmark (73a2637)
- note which realtime adapters record audio span events (b2292f8)
- give OpenAI realtime test loggers an info method (75e323e)

## 0.50.0 (2026-12-15)

### Features

- stop turns only after 500 steps without todo progress (bbb4235)
- add --no-update-check and KLEX_NO_UPDATE_CHECK (b75f97d)
- call Gemini natively on Klex Cloud and describe org models by catalog type (82bd64e)
- catalog GPT-6.3 Astra (2e55a83)
- route Klex Cloud Gemini Live through the gateway with the gateway token (8774ec2)
- add reviewed Gemini reasoning effort profiles (b2e2d98)

### Bug Fixes

- never record a todo progress stall as a generation failure (84fe503)
- disable background thinking only when the output cap is too tight (423f743)
- disable thinking when a tight cap cannot fit a low budget (a6071ac)
- keep non-reasoning output_config settings when lowering effort (080240a)
- fit background thinking budgets into the call output cap (d63aabf)
- run soul and extension one-shot generations at low reasoning effort (6d5016f)
- request input filter selection without nested array bounds (a0121ab)
- accept Gemini Live voices on Klex Cloud and match google/ case-insensitively (ff3a68e)
- end Gemini Live calls on terminal gateway closes after an error frame (58151c1)
- leave requests with a user token to the SDK's OAuth flow (a16e0d7)
- use interactive OAuth when Klex Cloud refuses agent credentials for an MCP (859a011)
- send sandbox images natively on Chat Completions and bound history images (d618ae6)
- keep sandbox overflows fatal when guest code catches them (a4c18be)
- explain sandbox output overflows and attach images outside the text cap (54c405e)

### Other Changes

- align klex-cloud notes with the google-generative protocol (1723b5e)
- fix type errors in klex-cloud catalog type tests (9f6d4ea)
- note why GPT-6.3 Astra declares no audio input (9e9a1ad)

## 0.49.0 (2026-12-10)

### Features

- route realtime work through the default session (02f0077)

### Bug Fixes

- keep voice delegations, capacity and calls alive under PR 474 risks (7f02cd8)
- keep non-blocking delegation and idle delivery with Gemini Live background reasoning (61002de)
- fall back instead of missing pickup when the voice briefing fails (bd0a8a6)
- isolate voice memories and preserve visual context (d5a903e)
- isolate realtime caller context and call lifecycle (b0e83ed)
- prevent interrupt loops and stale video replay (c497de6)
- address realtime bridge review findings (f0e40a6)
- keep Gemini Live reasoning state consistent across interrupts and idle switches (c377874)
- send the required Gemini Live thinking level for extended-thinking models (146a286)

### Other Changes

- reproduce PR 474 voice merge risks (7ffc355)

## 0.48.0 (2026-12-09)

### Features

- strengthen system prompt data integrity and compaction state (f405d2d)

### Bug Fixes

- gate undecodable image passthrough on declared maxBytes only (5936fa9)
- pass through only images the local decoder rejects (5f0cfae)
- send locally undecodable images to models declaring their type (3f02a24)
- compact past images no decoder can read (b328994)
- refuse only citation links in memory fact text (b01a5ea)

### Other Changes

- note canDecodeImage failure classification trade-off (ca619cd)
- cover memory facts that contain the word history (81d8055)

## 0.47.3 (2026-12-09)

### Bug Fixes

- stop replaying expired readAttachment URLs (530e023)

## 0.47.2 (2026-12-09)

### Bug Fixes

- keep unreadable images and oversized requests from reaching providers (36b9fda)

## 0.47.1 (2026-12-08)

### Bug Fixes

- repair tool calls in userless history and describe omitted inputs accurately (ee7bad3)
- bound parsed tool arguments and multi-part tool results as a whole (d52049a)
- keep the raw arguments of a repaired tool call in its error text (fe5a939)
- cap replayed tool calls and results at the provider length limit (c78c6b0)
- repair replayed tool-call arguments that are not a JSON object (fe47a64)

## 0.47.0 (2026-12-08)

### Features

- add platform-admin diagnostics access to bot issues and debug log (c851c15)
- report every bot error as a fingerprinted klex.bot_issue (43a9e92)

### Bug Fixes

- drop landed lines from retries and stop diagnostics writes after close (ddfd581)
- hold unwritten issue counts, order late lines by time and report unavailable Cloud keys as 503 (1874b6a)
- keep oversized and dropped issue lines countable and avoid duplicate retries (9a2250e)
- keep diagnostics lines until written and repair partial tails (1f32a3b)
- symbolicate Windows executable paths with spaces (53a1501)
- gate free-text issue reasons and symbolicate executable frames (038478e)
- scrub unquoted authorization and client_assertion fields (1fe9d45)
- address bot issue review feedback (ce86910)
- keep bot issue scopes, cause JSON and MCP causes intact (45278f0)
- report deadline-capped instinct attempts as timeout (f42b1b3)
- read memory notes and skills re-saved with CRLF or a BOM (7697937)

### Other Changes

- history writes survive a throwing bot issue sink (24e15ad)
- organize generation-runner imports (33bf028)
- format expected todo ids as YAML scalars (e1d12d0)
- press Ink keys only after mounted input handlers attach (2994ab3)

## 0.46.0 (2026-12-07)

### Features

- let memory writer expand activity previews (19ec653)
- catalog Claude 5.5, Claude Fable 5.2 and Gemini 4 models (d484956)
- catalog GPT-6.2 Sol and Astra (27570a6)

### Bug Fixes

- exempt configured tools' temporary file links from the public-data warning (76556e5)
- show saved structured setup values in editable form (cf76fd9)
- clear provider form validation on final submit (2280368)
- mount provider setup inputs with their field value (4f4cf57)
- catalog Gemini 4 Argon as deprecated with full metadata (bdc9acc)
- leave deprecated Gemini 4 Argon to the family rule (6e9a0bd)
- cap audio chunk overlap at maxLengthSeconds and report out-of-range listenAudio windows (KLEX-119) (0c713a9)
- chunk long audio recordings for full-duration listening (KLEX-119) (3054141)

### Other Changes

- include audio chunking exports in context-compaction audio mock (KLEX-119) (39276be)

## 0.45.0 (2026-12-06)

### Features

- add autobiographical self memory MVP and soul guardrails (KLEX-105) (2475750)
- update Mistral, DeepSeek, and open-model vision catalogs (KLEX-95) (5cfceda)
- publish static voice previews and remove generated previews (08abdf9)

### Bug Fixes

- skip replay repair for overflow, auth and quota failures (88bda07)
- tighten replay repair triggers (3a61f25)
- repair unreplayable Responses history before falling back (d37ed6b)
- cap the GPT-Live underrun margin at one 120 ms step (29123fb)
- keep GPT-Live playback smooth through stalls and late deltas (b5426b8)
- preserve over-limit tag check on mergeEntities while capping self create/update tags (KLEX-105) (0e4e47e)
- cap reserved self entity tags at 20 (KLEX-105) (0c20cd2)
- keep self memory cache-safe through diffs (f5e2ce1)
- cover versioned mistral-large-4 model IDs (KLEX-95) (3e82d80)

### Other Changes

- describe replayed Responses state handling (cc4f7b6)
- qualify GPT-Live playout bounds by the underrun margin (9a085d6)

## 0.44.0 (2026-12-02)

### Features

- add per-bot autonomous MCP server policy and approval flow (KLEX-71) (05425b7)

### Bug Fixes

- keep custom array prototypes when normalizing model input (7adee9d)
- normalize every model-bound field and harden error masking (1634afd)
- never send lone surrogates to providers and back off failed compaction (ba461cc)
- return 409 approval_required when requesting OAuth for pending MCP server (KLEX-71) (38eb2f9)
- preserve approval policy merge adjustments after rebase (f84a935)
- return complete config in MCP ingress test mock (ddb2b9f)
- require approval for all autonomous HTTP MCP variants (a13cf9c)

### Other Changes

- read live config schema version from store definition (KLEX-71) (88e9425)

## 0.43.0 (2026-12-02)

### Features

- support gpt-live-1.1 alongside gpt-live-1 (357542d)
- add user-facing todo titles (d055864)
- expose custom memory relationship types (33bcdb2)
- support registered custom memory relationships (bda8d66)
- add teaching and introduction memory relationships (b219413)

### Bug Fixes

- cut GPT-Live playout buffering to one delta plus margin (0dbbe04)
- resume owed mixer slots after event-loop stalls (4bb06a1)
- keep Gemini Live thought parts out of transcripts (ef41a4d)
- include todo titles in snapshot equality and todos diff (76e537c)
- load skill bodies when models pass a placeholder reference (5281f22)
- address memory relationship review findings (3281413)
- validate memory relationship registry before mutation (823a3c4)

### Other Changes

- isolate entity storage in startup continuity tests (6895080)

## 0.42.0 (2026-12-01)

### Features

- add intentional asynchronous learning tools (00259b9)
- require quality review before delivering authored work (908d8b9)
- serve gpt-live realtime voice through klex-cloud (8f05177)
- add memory introspection admin API endpoints (KLEX-98) (b9321c8)

### Bug Fixes

- count LiveKit inbound drops and qualify playout trimming docs (0f107a5)
- bound realtime call audio delay (e75ba55)
- bound learning jobs and preserve evidence provenance (491b604)
- admit memory update notices from the notice reserve (ff3c1bf)
- charge memory update notices to the memory budget (d0ba490)
- keep memory update notices across re-preparation (22aa31c)
- stage memory section updates as owned annotations (86e6fa8)
- resolve gpt-live delegation model per namespace field (edec4ef)
- type and simplify memory admin API tests (KLEX-98) (69a741d)

### Other Changes

- sort telemetry imports (d7abd4c)
- release 0.41.0 (7371c2c)
- note gateway accepts client delegation for previews (b626e75)

## 0.41.0 (2026-12-01)

### Features

- serve gpt-live realtime voice through klex-cloud (8f05177)
- add memory introspection admin API endpoints (KLEX-98) (b9321c8)

### Bug Fixes

- admit memory update notices from the notice reserve (ff3c1bf)
- charge memory update notices to the memory budget (d0ba490)
- keep memory update notices across re-preparation (22aa31c)
- stage memory section updates as owned annotations (86e6fa8)
- resolve gpt-live delegation model per namespace field (edec4ef)
- type and simplify memory admin API tests (KLEX-98) (69a741d)

### Other Changes

- note gateway accepts client delegation for previews (b626e75)

## 0.40.0 (2026-12-01)

### Features

- resolve klex-cloud model metadata from catalogs (b6f87bc)

## 0.39.0 (2026-11-30)

### Features

- add persistent MCP input filtering and recovery (f130493)
- create and replace skills in the user and learning namespaces (02ae187)
- disable instincts and add explicit extension decisions (1e13e2c)
- report in-flight tool calls in session info (c36abf9)
- add Klex Cloud provider type (e1b982a)
- add idle memory consolidator (e930bd0)
- preload writer memory and unify memory read formatting (a6f5cdb)

### Bug Fixes

- stop unvalidated context disclaimers and verbose reiteration (KLEX-104) (5002bbd)
- preserve classified SoulError when failure persistence fails (CLOUD-244) (5523021)
- preserve failures for existing soul updates (CLOUD-244) (12076ed)
- ignore stale soul failure state once a soul is saved (CLOUD-244) (b34c21c)
- persist safe soul generation failures (4dcbd0d)
- diff individual memory relationship targets (da97782)
- distinguish names from memory representation (0f066b0)
- keep memory internals out of recalled answers (3877b5f)
- add safe provider rejection diagnostics (d146110)
- keep dated gpt-live models out of klex-cloud discovery (380566a)
- treat realtime base URLs as API roots and keep wss endpoints secure (55321c8)
- align Klex Cloud audio routing and discovery kinds (eb38a19)
- address recall review findings (f7fdf34)
- load recall evidence and enforce answer completion (b82f8f3)
- address memory writer review findings (20a0bec)
- remove semantic memory write restrictions (b7f4ffd)
- remove tag-based memory validation (14a1f35)
- make linked identities optional for issue entities (b978647)
- restrict linked identities to actors (0281cc6)
- address consolidator review findings (9aae62c)
- correct skill read hints and enforce memory preload cap (1b6d756)

### Other Changes

- avoid guessing external identities (b93519f)
- bound recall and separate memory context delivery (c457391)
- unify model context and history rendering (e5940d6)
- qualify when active tool calls leave the record (aaa15fe)

## 0.38.2 (2026-11-24)

### Features

- add snapshot memory loading, skill subscriptions and on-demand read-only recall (27a501e6)
- deduplicate persisted memory snapshots and migrate event data matchers (27a501e6)

## 0.38.1 (2026-11-24)

### Bug Fixes

- harden memory writer provider schemas (ca538c4)
- open fresh conversation epoch suffix on restart (d54ff44)
- deduplicate Agent O11y spans and bound conversation ids (041f49e)
- ignore hidden memory metadata directories (9d3fedc)
- migrate memory documents before application services (7c5a587)
- migrate memory to curated relationship lists (8054c51)
- correct writer relation examples and migrate old person sections (009f076)
- describe writer input times, clipping and self records (8aeeb77)
- tighten memory writer prompt for relations and style (28b08eb)

### Other Changes

- mock startup memory migration in CLI tests (52b620b)
- align telemetry-schema span names with chat (47a4f06)

## 0.38.0 (2026-11-24)

### Features

- store memory relations as Obsidian links (a972209)
- support nested memory names (c53cc88)
- replace random memory IDs with title-based filenames (c2a2ddf)
- teach memory writer roles and product knowledge (1d05707)
- add memory entity merge and revisable entity types (70001fa)
- enforce memory writer output quality in tools (fa35d96)
- rework memory writer facts, view and skills (61e4947)
- add skill reference files (470d219)
- replace learning runtime with durable memory writer (645a89f)
- fall back across instinct models with per-model timers (75824d3)

### Bug Fixes

- separate <mcp-servers> connection status from approval (2fe3447)
- narrow third-party service rules in base system prompts (0a5b803)
- match data URLs case-insensitively in tail sizing (66bfdf9)
- report every detected context overflow and charge nested URL media (efc7918)
- recover from context-window rejections and bound the compaction tail (95f658b)
- scope reasoning signatures to tool calls (53b55b5)
- preserve OpenRouter Gemini reasoning details (3dfd5ab)
- gate MCP push listen by negotiated protocol era (ff6b686)
- tighten memory writer view and skill checks (4234a73)
- harden memory writer merge and relation sync (bc5357a)
- address memory writer review findings (9f88391)

### Other Changes

- assert exact untrusted-content bullets in prompt parity test (84e9328)
- remove god messages (95e797d)
- keep KLEX-91 test coverage in apps/klex (b161e41)
- align memory writer tool list and search docs (18232ee)
- raise memory writer chunk size and first-run window (326d188)
- clarify single-list instinct fallback wording (cb1b1dd)

## 0.37.0 (2026-11-17)

### Features

- attach MCP images from sandbox results as image parts (f45a9ab)

### Bug Fixes

- make recursive tool inputs Gemini Live-safe (c032f2f)
- make recursive MCP inputs Gemini-safe (c4ddb91)

## 0.36.0 (2026-11-16)

### Features

- add admin API for bot todos (525c72f)
- add durable MCP event watch tools (b3040d0)
- add Events (f8d6613)

### Bug Fixes

- preserve Events delivery across catalogue refreshes (51b87ed)
- address MCP Events review findings (3ad69a0)
- harden MCP Events delivery and history (84be7ba)
- harden unused bot rollback and admin startup (0fb5cd8)
- remove unused bots after startup failure (d36b9a5)
- estimate effort via Chat models without an Instinct model (cb66496)

## 0.35.1 (2026-11-15)

### Bug Fixes

- bound GPT-Live thinking appends by tokens (793902d)
- add push notifications to live calls without requesting a reply (ddd5e9c)

## 0.35.0 (2026-11-15)

### Features

- tile every published video track into one frame (1ea0daf)
- let Gemini Live calls see shared screens (9f11c7b)

### Bug Fixes

- send the first composite of a reopened video source (51f82a7)
- free tiles of muted video and keep label kinds (b486689)
- bound how long video notes wait for an owed response (1523621)
- close video sources that lose a focus race (7f29d55)
- keep the Gemini close reason when writes race the close (694b3a4)
- send Gemini video media resolution as an object (a08e584)
- require audio in media capabilities (86bc85b)
- load sharp in non-SEA ESM builds (3af70ee)

## 0.34.0 (2026-11-13)

### Features

- make Gemini Live sessions durable across connection resets (59b7a91)
- tell the bot when it has no voice model (81e7cb4)
- add dynamic effort policy and shadow traces (16c4685)

### Bug Fixes

- count mid-turn input when it enters history (35497ae)
- skip redundant check-retry turn when mid-turn input was already consumed (f8f26c0)
- abort generations that make no usable progress (50f2df6)
- abort generations that stall without initial visible progress (ea3c230)
- skip the Gemini settle delay once the handle is gone (e3bd7da)
- let Gemini release the session before resuming (78fd5ff)
- await a terminated Gemini socket before resuming (742c0e6)
- wait for the old Gemini socket and retry resume conflicts (834a63b)
- keep fresh Gemini seed history ahead of gap audio (0cd6a5f)
- complete Gemini reconnect turns after gap audio (c884727)
- harden Gemini Live resumption edge cases (ca4aa0c)
- recover chat sessions from missing OpenAI reasoning items (KLEX-87) (8f29261)
- count a misconfigured voice model as missing (c3237ae)
- keep the voice model hint free of Klex Cloud (a7c8c6d)
- keep flat GPT-Live error fields (25d3be9)
- parse any GPT-Live error event shape and log call failures (4e5fecc)
- address dynamic effort review findings (647f5db)
- skip consolidation after shutdown (2ef43f6)
- address learning review comments (bfd12de)

### Other Changes

- report the forced Gemini close in the terminate test (714fe1a)
- release 0.33.0 (b1efe6a)
- cover range reads, consolidation cadence and shutdown (9e0c8c0)
- queue one learning job per compaction (a0ab23c)
- run learning on context compaction (66b6484)

## 0.33.0 (2026-11-13)

### Features

- add dynamic effort policy and shadow traces (16c4685)

### Bug Fixes

- keep flat GPT-Live error fields (25d3be9)
- parse any GPT-Live error event shape and log call failures (4e5fecc)
- address dynamic effort review findings (647f5db)
- skip consolidation after shutdown (2ef43f6)
- address learning review comments (bfd12de)

### Other Changes

- cover range reads, consolidation cadence and shutdown (9e0c8c0)
- queue one learning job per compaction (a0ab23c)
- run learning on context compaction (66b6484)

## 0.32.0 (2026-11-12)

### Features

- expose child session activity in session info (c9cbf28)

### Bug Fixes

- clarify MCP messaging and follow-up rules (c21fc56)

### Other Changes

- release 0.31.1 (2df8983)
- give voice sessions a dedicated system prompt (484e9f6)

## 0.31.1 (2026-11-12)

### Bug Fixes

- clarify MCP messaging and follow-up rules (c21fc56)

### Other Changes

- give voice sessions a dedicated system prompt (484e9f6)

## 0.31.0 (2026-11-11)

### Features

- add optional provider instance display names (875e7b3)

### Bug Fixes

- refine bot communication and collaboration rules (8f16547)

### Other Changes

- assert renamed provider display name in PATCH response (9f2bcd3)

## 0.30.1 (2026-11-07)

### Bug Fixes

- keep rotated refresh tokens and reset 401 budget on re-auth (0c111aa)
- address MCP OAuth review findings (ff81bac)
- coordinate MCP OAuth refresh and log token failures (58d3905)

## 0.30.0 (2026-11-06)

### Features

- show setup handoff after cloud enrollment (025fa4f)
- create and enroll agents noninteractively (16579c8)
- use agent-specific CIMD client metadata URL (917ed69)
- identify cloud MCP OAuth clients with Klex Cloud's CIMD (1db2b4a)
- support customer-registered MCP OAuth clients (d0668c2)

### Bug Fixes

- complete enrollment teardown after cleanup failures (f1e0899)
- release cancelled enrollment resources and use bot naming (3c19f33)
- bound agent CIMD lookup to a 3s budget (54baa7e)
- keep searching OAuth discovery documents for revocation (863d5a2)
- stop registered OAuth client setup when removing MCP servers (8e94238)
- preserve OIDC revocation metadata (ac153eb)
- clean up OAuth credentials when removing MCP servers (aebacf1)
- keep MCP authorization usable when a client replacement fails (ecf6154)
- document 400 for invalid OAuth client bodies (34f2e65)
- keep released MCP OAuth store schema unchanged (36b4ae0)
- invalidate truncated resource baselines across generations (dd74f0f)
- preserve identity in bounded resource updates (cc004b1)
- preserve MCP resource baselines across compaction (5d24f89)

## 0.29.0 (2026-11-04)

### Features

- sign in to ChatGPT Codex via device code without the CLI (8d24deb)

### Bug Fixes

- classify sign-in errors behind status-less API errors (68185a0)
- classify missing sign-in and guard sign-out races (27da99c)

## 0.28.2 (2026-11-03)

### Bug Fixes

- bound episodic search index rebuild memory (2c8e99e)
- optimize episodic search index reconciliation (a3dae52)
- complete turn on silent stop after resolved tool calls (f10eea0)
- exclude readAttachment remote URLs from compaction media projection (9e7f8a3)

## 0.28.1 (2026-11-03)

### Bug Fixes

- set canonical activity storage floor to 0.28.1 (1e84d7d)
- report which provider settings failed validation (120f0c0)
- harden activity generation and deferred retries (65dbe2c)
- harden canonical activity consumers (0c6768a)
- persist stable activity revisions (2777dfd)

### Other Changes

- generate structured activity titles (27e57d5)
- derive episodic memory from SQLite history (c8073fe)

## 0.28.0 (2026-11-02)

### Features

- add template skill namespace and sync route (8834e4f)
- add soul management API and CLI (363814f)
- nudge prompt to acknowledge, queue, and prioritize concurrent requests (KLEX-76) (c08d038)
- add central namespaced skill registry (fd74f1c)
- greet user on call connect and report startup errors (KLEX-75) (caf933e)

### Bug Fixes

- enforce soul checks during realtime bootstrap (4ba233d)
- clarify voice vs MCP output visibility during live voice calls (KLEX-77) (cde7a4a)
- keep import seeds and pause learning on failed imports (04c16c8)
- harden legacy skill import and registry writes (27ffcad)
- send initial realtime greeting before forwarding queued inbox updates (KLEX-75) (33dffab)
- preserve tool media and reject invalid compaction summaries (443dbb6)
- preserve structured-only MCP tool results (c905a7f)
- recognize MCP structuredContent and resource blocks in tool results (4770f77)
- tighten MCP tool envelope check and propagate adaptation aborts (50d0e41)

### Other Changes

- isolate migration restart checks from owner writes (7a98fe2)
- keep resolveName out of the legacy removal set (6157299)
- tag skill registry compatibility code for removal (a2aecd9)
- use typed deterministic lease in greeting ordering test (4cb40ae)

## 0.27.2 (2026-10-30)

### Bug Fixes

- limit provider cleanup deadlines to startup rollback (11ff391)
- preserve shutdown ordering and cleanup failures (99ffea8)
- run automatic updates before agent startup (9ee2847)
- preserve released config serialization order (953b308)
- freeze local data migration history (ca10508)

### Other Changes

- isolate migrations by store and version (470beec)

## 0.27.1 (2026-10-29)

### Fix existing config startup

Fixes the startup failure introduced in 0.27.0 when loading existing configs. Supports both legacy schema-6 configs and STS-only configs written by 0.27.0. The migration removes obsolete TTS/STT model selections while preserving STS voices, provider options, audio-listening selections, providers, and instinct settings.

### Bug Fixes

- migrate legacy voice selections without breaking startup (e610aa1)

### Other Changes

- simplify release notes and clarify migration rules (29670bf)

## 0.27.0 (2026-10-29)

### Features

- remove TTS/STT model selections and fix gpt-audio-* audio listening (835f843)
- preserve custom models in provider copies (603f99a)
- add opt-in provider credential export (6f43186)
- forward advertised MCP server metadata (205c74a)

### Bug Fixes

- scope provider export env resolution (00f1c97)
- redact resolved MCP server URLs (86f60a9)
- preserve configured MCP URL in status (ce27193)

## 0.26.0 (2026-10-27)

### Features

- use bot officialName as MCP OAuth DCR client_name (58fa981)
- allow bots to add remote HTTP MCP servers (KLEX-70) (4797106)

### Bug Fixes

- relay OAuth issuer in MCP callbacks (329b7d2)

## 0.25.1 (2026-10-26)

### Bug Fixes

- move GenerationHealthErrorSchema to generation-health (764118b)
- guard generation health persistence and add end-to-end turn test (d6d3771)
- add StepCompleteEvent.generationFailure and preserve rate-limit/quota classification (c1fa6c9)
- preserve rate_limit and quota categories over incidental auth/config wording (bf29bf2)
- restore swapped no-soul prompts for default and god sessions (fb84187)

## 0.25.0 (2026-10-23)

### Features

- allow editing and deleting learned skills (KLEX-68) (1971894)

### Bug Fixes

- serialize catalog mutations and restore userEdited on failed write (7ddf346)
- persist skill file before saving state during catalog update (fc20d82)
- persist edit protection before skill file write (7545656)

## 0.24.0 (2026-10-22)

### Features

- reduce --auto-update check interval to 5m (f1aaa8f)

### Bug Fixes

- harden core system prompt with immediate acknowledgment rule and fix Ground rules typo (21de7df)

### Other Changes

- update README (202b429)

## 0.23.0 (2026-10-21)

### Features

- wire remaining quickjs-wasi extensions, fix __proto__ bridge, and add stack/OOM tests (cf9e08d)
- port JavaScript sandbox to quickjs-wasi with Encoding (76c69bd)
- bound default-session memory with core checkpoints (36e634c)

### Bug Fixes

- settle late bridge promises on live VMs and skip handle disposal after VM disposal (9d4fa26)
- cap guest stack at 256 KiB so QuickJS unwinds before V8 stack overflow (2d8651d)
- hold deferred checkpoints until the window changes (3776237)
- retry raced idle checkpoint applies and settle them on close (dc01aa8)
- re-arm compaction when core drops its checkpoint (ec13ea7)
- address checkpoint review findings (73abc20)
- read start time before creating lock file (ca75509)
- detect reused PIDs in directory lock (db160a2)

## 0.22.0 (2026-10-20)

### Features

- add shared instinct classification backends (04439d5)
- make JavaScript sandbox MCP gateway guidance explicit (KLEX-63) (d665dfe)
- allow empty-query tools.search with default 20-result cap (02a2f42)
- expose MCP namespace and tool enumeration in JavaScript sandbox (c0a1e9f)

### Bug Fixes

- align instinct telemetry with shared privacy policy (fd2949f)
- export traces using OTLP HTTP Protobuf (9d71182)
- support Codex streaming transport for generation (b53a6ee)
- keep system-prompt-part.md unchanged in KLEX-64 (218ef0b)

### Other Changes

- streamline instinct and usage reporting (05df041)
- align agent picker with shared CLI components (fc2df37)

## 0.21.1 (2026-10-20)

### Bug Fixes

- clamp maxHistoryTokens overrides at conservative 7000-token cap (88ab79e)
- cap GPT-Live initial items below 8192-token limit (97fe7fc)
- preserve Gemini tool result schema refs (420783b)
- preserve QuickJS evaluation errors (440f688)

## 0.21.0 (2026-10-19)

### Features

- add selectable basic telemetry level and http opt-in (1e98d1e)

## 0.20.0 (2026-10-19)

### Features

- export GenAI parts format and Agent Observability opt-in (c3af123)

### Bug Fixes

- enforce GenAI content budget in bytes (ae4a621)
- mark tool spans for Agent Observability (72607b7)

### Other Changes

- use @ai-sdk/otel for GenAI trace export (b0eddc8)
- always mark model spans for Agent Observability (08bddd6)

## 0.19.0 (2026-10-17)

### Features

- improve recall scope and tool discovery (a6c4085)

### Bug Fixes

- encode recall fields to preserve message boundaries (c7d2a93)
- clarify sandbox results and cross-call state (6ff444c)

## 0.18.0 (2026-10-17)

### Features

- include assembled context instructions in gpt-live speaking session (f68ee17)
- preserve compaction summary and raise gpt-live history budget to 32k (d3fac86)

### Bug Fixes

- preserve tool argument validation errors (144b4a9)
- match compaction summary when merged with extension context (cbcc3cd)

### Other Changes

- format and adjust token budget for prepended summary test (f0cb568)

## 0.17.0 (2026-10-16)

### Features

- add episode summary log (5690c71)

### Bug Fixes

- handle reasoning model episode summaries (9f5ae43)
- address episode summary review findings (b59ad5c)

## 0.16.1 (2026-10-14)

### Bug Fixes

- adopt cloud SDK heartbeat recovery (3d8b9e4)

## 0.16.0 (2026-10-14)

### Features

- add call-local context (a16847b)

### Bug Fixes

- recognize multiple scopes in stable release history (33d6571)

### Other Changes

- simplify voice catalog contract (b1a514c)

## 0.15.1 (2026-10-12)

### Bug Fixes

- align Gemini previews with live connection URLs (8e5e9b9)
- discover Gemini voices from the live catalog (cdab02b)
- allow trailing Live silence at the preview audio cap (be18392)
- preserve selected GPT-Live snapshots (33a4acc)

## 0.15.0 (2026-10-09)

### Features

- submit agent-grounded learnings through validated tools (c9b741d)
- drive learning by episode activity (cda211e)

### Bug Fixes

- simplify skill deletion and clarify submission retries (b727ef9)
- harden learning bookkeeping and episode truncation (c3af0a0)
- address learning review findings (5880e08)
- address learning and notification review findings (ce2254d)
- retain complete records at tail scan boundaries (27f57b9)
- preserve learning progress and episode evidence (848a679)
- keep skill reads on rollback and cap overflow row (1a04b69)
- harden learned skill writes and episode ordering (c0f56e3)

### Other Changes

- run learning investigations in child sessions (5a750d8)

## 0.14.0 (2026-10-08)

### Features

- add isolated HTTP health probes (c773ed7)
- add container image and smoke test (bb36e0f)
- drain current work on SIGTERM in headless mode (6af295a)
- add --auto-update with graceful drain (8c18121)

### Bug Fixes

- close cancelled probes and handle listener errors (beac03b)
- address container image review findings (f1938bd)
- replace stale directory lock that carries our own PID (ac9715e)
- document SIGINT drain bypass and deflake model picker test (ecf5c38)
- keep tracking children whose rollback close failed (7fdfd7b)
- close drain races in child start, god messages, MCP pages (5c37b63)
- keep closing sessions busy and retry recovery (bdad5b1)
- close remaining auto-update drain gaps (0becee8)
- redeliver pending push events to newly registered listeners (6543fb1)
- address review findings for push ack and todos close (0e31803)
- ack push notifications only after handling (3ed861c)

### Other Changes

- document the container contract (5f6ca55)
- publish multi-arch klex image to GHCR (c0e7827)
- avoid leaking a session in failed-rollback mock (8f7a505)

## 0.13.3 (2026-10-05)

### Bug Fixes

- redact long-header data URLs with a linear scanner (38528db)
- bound data URL header to keep redaction linear (d78b446)

## 0.13.2 (2026-10-05)

### Bug Fixes

- preserve selected agent on update restart (1ae5fa5)

## 0.13.1 (2026-10-05)

### Bug Fixes

- keep agent awake across async work (4280e72)

### Other Changes

- cover mid-turn input at session level (a85b50b)

## 0.13.0 (2026-10-03)

### Features

- accept more remote media types (271b3c6)

### Bug Fixes

- classify stream errors hidden by empty output (6cb9fc6)
- resume salvaged rejections and review mid-turn input (ebdfd52)

## 0.12.0 (2026-10-03)

### Features

- infer remote attachment media types (296ffe0)
- add dynamic remote attachment input (30ef1b1)

### Bug Fixes

- preserve attachments across compaction (58c5be9)
- expire remote attachment injection after one turn (11b2d70)

## 0.11.0 (2026-09-30)

### Features

- render JSONL episodes as compact history text (14d7f39)
- record episodes as deterministic JSONL history (82de2c1)

### Bug Fixes

- create parent directories for new SQLite stores (e02d189)
- harden episode writes and long-step idle tracking (1e62341)

### Other Changes

- cover retrieval over recorder-written episodes (c71932b)
- separate history-view fitting from rendering (5bf5525)

## 0.10.0 (2026-09-25)

### Features

- add enrollment analytics and gate start on agent open (ff7888c)
- add analytics start event, deployment label and debug logs (db8b61c)
- add anonymous aggregate product analytics (84a2d9c)
- add episodic memory retrieval (bed9edd)
- keep resource link URIs in push notification context (0f403f3)
- add deep-thinker extension (6d6b5a3)

### Bug Fixes

- start usage windows at agent start and flush reliably (678725a)
- keep enrollment outcome tied to the request result (bd2e368)
- run one dev process per build (1bb257a)
- let CLI flags override env for deployment and headless (57d9cee)
- harden memory retrieval batching, startup, and recall routing (29b3131)
- harden telemetry and session lifecycle (712a619)
- migrate legacy telemetry levels (8a1834d)

### Other Changes

- pass PostHog key and host as repository variables (c3760b5)
- remove deprecated reset-telemetry-identity flag (2c55559)
- unify history projection in history-view util (105f5aa)
- stabilize slow and timing-sensitive tests (f98ae15)
- rename deep thinker extension to consult (4943140)
- enforce named extension-owned sessions (a1669d9)

## 0.9.1 (2026-09-22)

### Bug Fixes

- preserve span context during telemetry scrubbing (254755e)

## 0.9.0 (2026-09-22)

### Features

- expose optional model creation timestamps (5e25abe)

### Bug Fixes

- bundle production React reconciler (6ac5ec7)

## 0.8.0 (2026-09-21)

### Features

- add episodic memory writer (a5d4267)

### Bug Fixes

- cap timeout configs, simplify architecture docs, and harden memory extension (375453b)
- convert memorize time to UTC from agent timezone (f17392a)
- preserve streamed tool outcomes (802e463)
- bound serialized tool results (72fef3c)

### Other Changes

- cover default oversized result limit (bf63def)
- restructure soul extension and update system prompts (bccb0c4)

## 0.7.1 (2026-09-16)

### Bug Fixes

- accept JSON Schema tools in Gemini Live (e0543c9)

## 0.7.0 (2026-09-16)

### Features

- replace router with session-based architecture (c4f71c1)

### Bug Fixes

- use canonical realtime session ID (1e40144)
- harden session lifecycle recovery (708d764)

### Other Changes

- stabilize package release checks (175e419)

## 0.6.1 (2026-09-15)

### Bug Fixes

- bound realtime session teardown (98f76d2)
- stabilize realtime audio buffering (cef56e9)

## 0.6.0 (2026-09-15)

### Features

- add GPT-Live responses delegation (5d3b68b)
- add persistent todos with reminders (a788b22)

### Bug Fixes

- resolve PromiseLike jsonSchema before property access (aaf54a3)
- address final GPT Live review findings (e37c57a)
- harden GPT Live protocol boundaries (ab9a3e0)
- address GPT-Live review findings (fa8251b)
- prevent PCM mixer playout drift (7499b64)
- harden extension prompt handling (75721e8)

### Other Changes

- streamline extension prompts (eb15492)

## 0.5.0 (2026-09-10)

### Features

- add timezone-aware time context (f10f6e8)
- support concurrent realtime audio sources (7ccf2dc)

## 0.4.0 (2026-09-09)

### Features

- improve CLI model management (d8cd2a1)
- add local data migration foundation (4d3d101)

### Bug Fixes

- harden local data migrations (579cf82)
- wrap god messages within terminal (af2df9f)

## Unreleased

### Breaking Changes

- replace preset/manual endpoints and string model references with configuration v2 typed provider instances and explicit `{ providerId, modelId }` selections

### Features

- add one registry contract for provider metadata, declarative setup, lifecycle preflight and hooks, automatic model discovery, connectivity tests, and runtime resolution
- add generic Admin API and CLI provider management for OpenAI, Anthropic, Gemini, Vertex, Bedrock, Azure OpenAI, OpenRouter, compatible vendors and coding plans, ChatGPT Codex Subscription transport, custom protocol endpoints, and Ollama
- add atomic v1 configuration migration with environment-placeholder, provider-option, voice-selection, known-model capability, and opaque model-ID preservation

## 0.3.0 (2026-09-07)

### Features

- add interactive self-update (be7ff97)
- add god session monitoring TUI (80f13d8)
- add god session observability and reset (b56433c)
- add god-managed soul and identity (3005b3e)
- add god messages admin TUI (cb88578)
- add god message session and admin API (d7a1f80)

### Bug Fixes

- speed up Windows downloads (2b7c32b)
- support piped installs with lockf (bc94fe5)
- correct Windows lock path trimming (998b4be)
- address self-update review findings (7f486c3)
- harden self-update shutdown (d18da25)
- return success from Windows lock test (bed4e16)
- harden agent identity and soul validation (63c6bdf)

### Other Changes

- simplify prompts and soul updates (aea5f6c)

## 0.2.0 (2026-09-05)

### Breaking Changes

- **BREAKING** resolve the data directory from KLEX_HOME (2aa0850)

### Features

- add interactive agent setup and CLI diagnostics (c23863d)
- automate stable releases (f6aa7d0)
- expose MCP OAuth relay endpoints on the admin API (94b08b0)
- route MCP OAuth consent through Klex Cloud (0eb7828)
- add pending MCP OAuth authorization registry (940eb65)
- make local Admin API exposure opt-in (fbb64d1)
- integrate managed cloud tunnel (228952d)
- prove native addons load with --verify-native (8450dd2)
- connect bundled UI to in-process admin API (b05b044)
- integrate published cloud API (49d2958)
- add MCP OAuth authentication (b65d4db)
- add cloud connectivity and directory lock (cd97fca)
- add persistent model-call usage logging and admin API (e616a3c)
- add OpenAI realtime voice processing (ed4530d)
- add minimal first realtime echo (34676c4)
- add configurable audio length truncation (9444d29)
- add audio-input-optimizer extension (9004e6f)
- expose reminder entries in introspection (dd2b78d)
- add reminders extension with router-routed one-shot timers (cd776f9)
- force agent to refuse non-soul requests (03d89e4)
- add soul chat session extension (17b73c1)
- add per-extension system prompt parts (2d17c48)
- rename vision-input-optimizer to image-input-optimizer with vision fallback (f7266c0)
- add per-model providerOptions and effort levels in model selection (0458022)
- add configurable telemetry levels for OTel logs and traces (57e5fac)
- add VisionInputOptimizer session extension (0d5d7fd)
- validate model selection providers/endpoints and warn on unknown models (12e5815)
- add CRUD endpoints for providers, endpoints, and known models (f3790c4)
- add introspection to context compaction extension (8604b9b)
- add extension list endpoint (cf0fa22)
- add per-extension introspection state API (e64362b)
- add audio-support to core agent (bf14747)
- add image-support to core agent (bec7fde)
- remove max steps per turn cap (288c2c8)

### Bug Fixes

- keep enrolled OAuth flows on cloud channel (dc87624)
- address MCP authorization review findings (4dc209f)
- harden agent startup and diagnostics (b91138a)
- align release preparation pnpm version (98f5fa5)
- make stable release retries idempotent (0138c0c)
- harden stable release publication (aa02216)
- honour KLEX_CHANNEL and KLEX_VERSION in the Unix installer (28c538b)
- accept extra params on the relayed OAuth callback (afbe0e1)
- report cloud OAuth authorization outcomes accurately (bff7795)
- release pending OAuth waiters on shutdown (87fb0f7)
- create the agent data directory on first run (7e4f97b)
- embed the release version in SEA builds (3eeb79b)
- make the piped PowerShell installer one-liner work (87bcafe)
- treat blank data-directory values as unset (1128c95)
- unwrap the shimmed sharp default export (49ecc9a)
- pin pnpm 11 in main workflow (db7f765)
- align CI with Node 26 and pnpm 11 (16d9a74)
- preserve typed admin API routes (bbb48d6)
- redact credentials in unquoted diagnostic text (f0771e9)
- harden credential redaction in token diagnostics (7578207)
- bind the admin API to loopback (c06bb0a)
- report HTTP diagnostics on token response failure (4cf136a)
- tolerate UTF-8 BOM in config file (a98a81c)
- invalidate stale cloud tunnel attempts (c63b7df)
- handle UI and cloud mutation failures (9e0b299)
- resolve fetcher at request time (6601d78)
- restore generic MCP OAuth and transport type config (7972b84)
- preserve Node runtime entitlements on macOS (7176a62)
- load sharp in ESM development builds (9a83aa5)
- preserve response ordering, fix deferrable check-retry, fix docs (4ed825e)
- handle all event edge cases and document insertion lifecycle (129235c)
- start turn for immediate events arriving while idle (755bfa2)
- increase ffprobe timeout for Rosetta and fix warning text (5aba64c)
- externalize sharp in SEA builds and lazy-load with graceful degradation (e6e46c7)
- resolve six audio-input-optimizer bugs and remove ffmpeg test dependency (fe93cfd)
- treat empty SOUL.md as no soul across all checks (05bdab2)
- fix three image-input-optimizer edge cases (3ef195e)
- validate providerOptions namespaces as objects (ce29771)
- enable transport-level reconnection for HTTP MCP servers (60cc6c6)
- tighten input-capability schemas and fill test gaps (d838a02)
- thread inputCapabilities through known-model CRUD and add missing 500 response (956d503)
- resolve provider API data-loss, race conditions, and schema mismatches (c8f8f9e)
- resolve provider API race conditions, data-loss, and credential exposure (caa676e)
- use typed error codes and 409 for referential integrity (48e6806)

### Other Changes

- fold MCP OAuth into the mcp-servers resource (86b8710)
- fail fast when a tunneled response is lost (c22b42a)
- document both MCP OAuth authorization channels (33ad043)
- cover tunnel frame dispatch into the admin API (309b377)
- update cloud API to 1.2.0 (c450d10)
- consume published @klex/cloud-api 1.1.0 (ed8c72d)
- simplify usage tracing and logger ingestion (d4547d0)
- add OpenAPI descriptions for usage endpoint schemas (8d07e9b)
- remove realtime connector registry (16b59e8)
- simplify dependencies and file structure (e67cb48)
- remove hardcoding from live-kit transport-profile (fb0a64b)
- add realtime-config and remove non-prod code (1de40fc)
- attribute realtime audio sources (b545120)
- include data-check in converter core type comments (6274d5f)
- replace inbox priority system with 3-state urgency enum (fcefc4d)
- bundle native deps for SEA via createRequire shims (f508533)
- extract shared utilities from input optimizers (93600dd)
- tighten no-soul prompt wording (63d6e13)
- split image-input-optimizer tests into 3 files (38706da)
- split image-input-optimizer into 3 focused modules (53a9e05)
- clarify viewImage tool must only be used for image placeholders (81b417f)
- rename vision-tool-prompt and make lookFor mandatory (048269a)
- remove redundant image-input-optimizer tests (3edbbc1)
- add providerOptions flow tests at step level (4dfd31b)
- remove effort abstraction in favor of raw providerOptions (53d3867)
- simplify push notification handling and align content types with MCP (e8852a0)
- replace router-mediated extension API with generic introspector module (3ac0580)
- make javascript tool use console.log (28889ef)
- extract js sandbox into extension and remove hardcoded tools (dda598b)
- apply review fixes to extension system and tests (3da0c19)
- consolidate model metadata into resolveModelInfo (7459833)
- extract config file name into CONFIG_FILE_NAME constant (82befe3)
- rename config file path from .klex.json to config.json (38ae5cb)
- rename fluid to klex and internalize push-notification inbox (66bcfe1)
