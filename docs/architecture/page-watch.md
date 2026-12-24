# Page Watch

Detail moved out of `CLAUDE.md`, which holds the short core. "Above" and "below" may refer to a sibling doc.

### Page Watch (PA-213 / PA-214 / PA-215 / PA-216 / PA-217)

A thin Chrome MV3 extension (`apps/extension`) that watches user-selected browser tabs, sends
incremental redacted DOM diffs and live speech utterances (tab audio + optional mic) to
PocketAgent, extracts or single-call-answers questions using preset skills, and streams answers
live in a Chrome Side Panel (`<iframe src="<server>/embed/#/planner/<chatId>">`) and any other
browser/phone viewing the same chat.

- **A watch is a Pocket Agent chat:** `PageWatchService` (`apps/server/src/page-watch/service.ts`)
  creates a real Pocket Agent chat for each watch (`page_watches` table), inheriting models,
  streaming, compaction, phone view, status dot, and approvals. Watch chats are restricted to
  `readOnly` tools (`PlannerChatService.setPageWatchChatChecker`, enforced in both `toolsFor` and
  `gateToolCall`), and `skipToolApprovalsEnabled` is never set.
- **Display (`/embed/` iframe side panel):** Phase 0 (`docs/page-watch-phase0-findings.md`) gave a
  GO on framing `PlannerChatPane` (`embedded={true}`) at 360–400 px inside the side panel. Exact
  `GET /embed` and `GET /embed/` omit `X-Frame-Options: DENY` and send `buildEmbedCsp(extensionId)`
  (`frame-ancestors chrome-extension://<POCKETAGENT_EXTENSION_ID>`). When `POCKETAGENT_EXTENSION_ID`
  is unset, `/embed/` stays fail-closed (`frame-ancestors 'none'` + `DENY`). Because Chrome strips
  `SameSite=Strict` iframe cookies without `host_permissions`, the extension's pairing button
  requests `chrome.permissions.request({ origins: ['<serverOrigin>/*'] })` inside the user gesture
  and retains an explicit `#/planner/<chatId>` "Open in tab" fallback.
- **Fourth credential class (`pax_`):** `PageWatchTokenStore` (`apps/server/src/auth/page-watch-tokens.ts`)
  and `routes/page-watch.ts` split Settings management (`/api/auth/page-watch/*`, cookie-authenticated;
  `POST /api/auth/page-watch/pair-code` strictly requires a real browser cookie session and rejects
  Hub/MCP/`pax_` credentials) from extension runtime routes (`/api/page-watch/*`). Pairing exchanges
  a short-lived single-use code (`XXXX-XXXX`, 5 min TTL, in-memory, rate-limited 8/min) for a `pax_`
  token stored as `sha256(token)` + clear 12-char prefix (no reveal, no expiry, read fresh per
  request for immediate revocation). The extension holds no LLM API key.
- **Two-stage DOM pipeline & preset skills:** Non-baseline deltas persist a planner-only
  `page_delta` event (`PageDeltaEvent` in `packages/protocol/src/agent-events.ts`, rendered in
  `Transcript.tsx` as a collapsible plain-text "Page changed" card and ignored by
  `eventsToLlmMessages`). Stage 1 (`page-watch/fence.ts` + `PlannerChatService.completeFastPrompt`)
  fences page blocks with `sanitizeUntrustedText` + per-delivery random nonce and extracts
  `{ id, text, sourceRefs, confidence }` JSON via the fast model (`titleModelId` fallback); seen
  questions are deduplicated by sha256 fingerprint in `page_watch_seen_questions` (zero page text in
  SQLite) plus in-memory token overlap; each new question becomes a normal Pocket Agent turn fenced
  with a fresh nonce. Two built-in preset skills (`Interview practice` and `General Q&A`, each with
  `## Extraction` and `## Answer` sections) are seeded once via `seedDefaultSkills`
  (`PLANNER_PAGE_WATCH_PRESETS_SEEDED_KEY`) and read live from `SkillRegistryService` so edits and
  Hub provisioning take effect immediately.
- **Observer `text_delta` streaming:** `PlannerChatService.driveLoop` forwards transient
  `text_delta` events to per-chat `observe()` listeners (never persisted to JSONL, never sent to
  `observeAll`), and `GET /api/planner/chats/:id/events` uses `openSseStream` with a 15 s heartbeat
  (`routes/sse.ts`) and `preClose` teardown. `PlannerChatPane.tsx` tracks active tab-owned POST
  streams (`activeStreamCountRef`) so observer `text_delta` streams live for externally started
  turns without duplicating tokens for turns started in the same tab.
- **Phase 2 speech — shared audio module, `POST /api/page-watch/:id/audio`, speaker tags & single-call mode (PA-216):**
  The pure VAD endpointer (`SpeechEndpointer`, `rms`, `PAGE_WATCH_SPEECH_VAD_OPTIONS` with PA-214's
  500 ms hangover), PCM resampling/encoding helpers, and `judgeUtterance` utterance harness live in
  `packages/protocol/src/audio/{vad,pcm,utterance-harness}.ts` and are re-exported by
  `apps/web/src/audio/*` and imported directly by `apps/extension/src/audio-pipeline.ts` and
  `apps/server/src/routes/page-watch.ts` (one shared module, never copied). `apps/extension/src/offscreen.ts`
  captures `chrome.tabCapture` (`USER_MEDIA` + `AUDIO_PLAYBACK`) and immediately routes tab audio
  to `AudioContext.destination` so the tab is never muted, plus optional microphone capture in the
  same offscreen document (never routed to `destination`), tagging utterances `tab-audio`/`other`
  and `mic`/`user`. The service worker (`watch-lifecycle.ts`) uploads utterances to
  `POST /api/page-watch/:id/audio` (under the pinned extension Origin + `pax_` gate), which reuses
  `transcribeVoiceAudioInput` from `routes/voice.ts` (`live-stt`), drops filler/hallucinations via
  shared `judgeUtterance` before any `page_delta` or LLM call, and records passing transcripts as
  speaker-tagged `page_delta` events. Speech presets (`speech_mode: single-call`, default for
  speech) skip Stage-1 JSON extraction and run one streaming turn via `PlannerChatService.sendMessage`
  with `suppressIfSentinel: 'NO_QUESTION'` (`SentinelStreamGate` buffers only while the opening
  prefix could still match `NO_QUESTION` — 0 ms delay on immediate answers — and suppresses
  `user_prompt`, `text_delta`, `text`, and `turn_complete` completely when `NO_QUESTION` is returned).
  The side panel displays a visible, non-stealthy capture indicator and live sources (tab, mic
  on/off), and Stop Watch, Tab Close, or `401` token revocation all immediately stop capture and
  close the offscreen document.
- **Phase 3 — multi-tab watches, custom presets in Settings, region picker, "Answer this" & pin/dismiss (PA-217):**
  Multiple tabs (both DOM and tab audio) can feed one active watch via explicit per-tab user
  gestures (`+ Add Tab` / `ADD_TAB_TO_WATCH`; each watched tab gets its own `ON`/`REC` badge and
  appears with a per-tab remove button in `#live-sources`). Integer tab IDs are tracked in
  `page_watch_tabs` (zero page text in SQLite), and every delta carries its sanitized tab label
  inside the per-delivery nonce fence (`[TAB tab=#N title="…" url="…"]`) and on the plain-text
  `PageDeltaCard` in `Transcript.tsx`. Custom presets (global `SKILL.md` skills with both
  `## Extraction` and `## Answer` sections + `speech_mode` YAML frontmatter, read via
  `SkillRegistryService.loadSkillRaw`) are validated (`validatePageWatchPresetInput` /
  `validatePageWatchPresetMarkdown` — both sections required, min/max section & total size caps,
  valid `speech_mode`, safe slug) and editable in **Settings → Page Watch**
  (`/api/auth/page-watch/presets`, cookie/operator-authenticated; refuses `pax_` and MCP), appearing
  immediately in the extension preset picker. The click-to-pick **Region Picker** (`content.ts` +
  `DomWatchObserver.setRootElement`) limits DOM snapshots and `MutationObserver` strictly to the
  picked subtree, ignores its own `data-pa-region-picker` overlay, and tags deltas with a safe
  structural descriptor (`section#feed`, never page text). Right-click context menu
  (`PocketAgent: Answer this`) and side-panel **Answer Selection** submit highlighted text to
  `POST /api/page-watch/watches/:id/questions/manual`, bypassing Stage-1 extraction while keeping
  full `sanitizeUntrustedText` + fresh per-delivery nonce fencing. Tracked questions appear in the
  side panel's **Questions** strip with **Pin** and **Dismiss** controls
  (`/api/page-watch/watches/:id/questions{,/:qid/pin,/:qid/dismiss}`, pinned Origin + `pax_` gate):
  pin/dismiss state is stored as `state` (`active | pinned | dismissed`) alongside the sha256 digest
  in `page_watch_seen_questions` (zero page text in SQLite), and dismissed questions (exact digest
  and near-duplicate token overlap) are never re-extracted or dispatched to the LLM.

## Invariants

- **`pax_` credential class (PA-215).** Page Watch extension tokens (`page_watch_tokens`,
  `auth/page-watch-tokens.ts`) are stored as `sha256(token)` + clear prefix only (no reveal, no
  expiry), read fresh from SQLite on every request for immediate revocation, and minted **only** by
  a real browser cookie session via a short-lived one-time pairing code (`POST /api/auth/page-watch/pair-code`
  refuses Hub credentials, MCP tokens, and `pax_` tokens). A `pax_` token is accepted **only** on
  `/api/page-watch/*` with the Origin gate accepting only `chrome-extension://<POCKETAGENT_EXTENSION_ID>`
  (fail-closed when unset; exact Origin required on every non-GET/HEAD request and any non-matching
  Origin rejected on GET/HEAD). A `pax_` token on any route outside `/api/page-watch/*` is always
  a `401`. Asserted in `apps/server/tests/page-watch-auth.test.ts`.
- **`/embed/` framing exception (PA-214 / PA-215).** Exact `GET /embed` and `GET /embed/` are the
  sole routes that omit `X-Frame-Options: DENY` and send `frame-ancestors chrome-extension://<POCKETAGENT_EXTENSION_ID>`
  (validated strictly against `/^[a-p]{32}$/`). When `POCKETAGENT_EXTENSION_ID` is unset they remain
  unframeable, and every other route (`/`, `/health`, `/api/*`, `/embed/other`, `/embedded`) keeps
  `frame-ancestors 'none'` + `X-Frame-Options: DENY`. Asserted in `apps/server/tests/embed-framing.test.ts`.
- **`page_delta` & Page Watch untrusted-input / privacy invariants (PA-215 / PA-216 / PA-217).** `page_delta`
  is a planner-only `AgentEvent` (never reaches `/api/ws`, no `PROTOCOL_VERSION` bump) skipped by
  `eventsToLlmMessages`; `text_delta` forwarded to per-chat `observe()` listeners is never persisted
  to JSONL transcripts. Page/speech text, manually selected "Answer this" text, and tab titles/URLs
  used as labels are all untrusted: always passed through `sanitizeUntrustedText` and wrapped in a
  per-delivery cryptographic nonce fence (`apps/server/src/page-watch/fence.ts`), never reach a file
  path, branch name, or shell command, and are **never logged** (log watch id, delta/PCM/text byte
  sizes, and counts only) or stored in SQLite (only sha256 dedup digests + `active|pinned|dismissed`
  state in `page_watch_seen_questions` and integer tab IDs in `page_watch_tabs`; deltas live only in
  the chat's JSONL history and die with the chat). Audio bytes uploaded to
  `POST /api/page-watch/:id/audio` live only in memory for the `live-stt` request and are **never
  stored or logged**; only passing transcript lines reach the chat. Watch chats are restricted to
  `readOnly` tools and never set `skipToolApprovalsEnabled` (no new approval override). Watching
  (including every additional tab added to a multi-tab watch), region picking, manual "Answer this",
  and audio capture start only from explicit user gestures (`activeTab` / `tabCapture` /
  `contextMenus`), display a visible `ON`/`REC` badge on every watched tab and a non-stealthy
  side-panel capture indicator with live sources while active, terminate immediately on Stop Watch,
  last Tab Close, or `401` token revocation, redact passwords, `autocomplete="cc-*"`, and
  actively-typed fields in the browser before sending, hold no LLM key in the extension, and include
  no stealth or proctoring-evasion features. Asserted in `apps/server/tests/page-watch-pipeline.test.ts`,
  `apps/server/tests/page-watch-speech.test.ts`, `apps/server/tests/page-watch-phase3.test.ts`,
  `apps/extension/src/dom-diff.test.ts`, `apps/extension/src/audio-pipeline.test.ts`, and
  `apps/extension/src/watch-lifecycle.test.ts`.
