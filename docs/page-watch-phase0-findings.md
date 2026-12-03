# Page Watch Phase 0 Spike — Findings & Go/No-Go Decisions (PA-214)

- **Epic:** [PA-213](https://jira.local.shifamily.com/browse/PA-213) — Page Watch: real-time AI responder for other browser tabs
- **Ticket:** [PA-214](https://jira.local.shifamily.com/browse/PA-214) — Phase 0 spike
- **Measured on:** 2026-12-03, Linux, Node v22.23.5, Google Chrome for Testing `155.0.8059.12` (`--headless=new` with real unpacked MV3 extension)
- **Harnesses:** [`apps/extension/scripts/spike-bench.mjs`](../apps/extension/scripts/spike-bench.mjs), [`apps/extension/scripts/audio-latency-bench.mjs`](../apps/extension/scripts/audio-latency-bench.mjs)

---

## Executive Decisions (Exit Criteria)

| Decision | Verdict | Key Rationale |
| --- | --- | --- |
| **Side-panel `/embed/` iframe** | **GO (with required `host_permissions`)** | Empirically verified in Chrome 155: `SameSite=Strict` cookies, login inside the iframe, active-turn SSE, observer SSE (`/events`), and `PlannerChatPane` at 360–400 px all work **when the extension has `host_permissions` for the PocketAgent server origin**. Without `host_permissions` (control group), Chrome strips the cookie on every request. |
| **DOM diff viability** | **GO for standard DOM / chat / captions / SPAs; Partial for Monaco; NO for Google Docs canvas** | Incremental deltas are tiny (159–302 B) once volatile clocks/timestamps are filtered (cutting idle noise from 20–50/min to 0–20/min). Virtualised editors (Monaco) miss off-viewport lines and burst ~2.2 KB on scroll; canvas apps (Google Docs) emit zero document body text and must rely on Tab Audio (Phase 2) or vision fallback (Phase 4). |
| **Two-stage vs. single-call (speech presets)** | **Single merged call for speech; keep two-stage for DOM** | Speech turns cannot afford a serial Stage-1 JSON extraction round-trip (`TTFT_fast + T_gen_json` adds ~600–1,000+ ms before Stage 2 even starts). A single streaming call with an explicit `NO_QUESTION` sentinel (buffering only the first ~12 chars) cuts a full network+decode hop. DOM presets retain two-stage because multi-block page deltas are noisier and tolerate 2–4 s latency. |
| **Proposed Phase 2 latency target** | **≤ 2.0 s p50 / ≤ 3.5 s p95** (end-of-speech → first answer token, fast model, 500 ms VAD hangover) | Local WebAudio/VAD/resample/WAV/harness overhead is **< 10 ms**; VAD hangover (500 ms vs 800 ms default), LAN `live-stt` inference, and LLM TTFT are the entire budget. *(Real `live-stt` and LLM numbers must still be confirmed manually against the operator's deployment — see §5.)* |

---

## 1. Extension Skeleton (`apps/extension`)

Built a working MV3 + Vite + TypeScript extension in [`apps/extension/`](../apps/extension/) consuming shared Zod wire schemas from [`packages/protocol/src/page-watch.ts`](../packages/protocol/src/page-watch.ts):

- **Manifest (`public/manifest.json`):** MV3 with `activeTab`, `sidePanel`, `offscreen`, `tabCapture`, `storage`, `scripting`, `host_permissions` (`http://127.0.0.1/*`, `http://localhost/*`), and `optional_host_permissions` (`https://*/*`, `http://*/*`). No auto-injected `<all_urls>` content scripts — watching begins only on explicit user gesture via `chrome.scripting.executeScript`.
- **Service Worker (`src/background.ts`):** Manages side-panel behavior, user-gesture DOM watch start/stop with visible `ON` / `REC` action badge, offscreen document lifecycle, and telemetry status updates (never logs page text or audio).
- **Content Script (`src/content.ts` + `src/dom-diff.ts`):** Bundled as a self-contained classic IIFE (`dist/content.js`, 6.32 kB) so `chrome.scripting.executeScript` injects cleanly with zero ES module import errors.
- **Side Panel (`sidepanel.html` + `src/sidepanel.ts`):** Compact control bar showing extension ID, active sources, and live telemetry over `<iframe id="pa-frame" src="<server>/embed/#/planner/<chatId>">`.
- **Offscreen Document (`offscreen.html` + `src/offscreen.ts` + `src/audio-pipeline.ts` + `public/pcm-worklet-processor.js`):** Accepts `chrome.tabCapture` stream ID, immediately re-routes `MediaStreamAudioSourceNode -> AudioContext.destination` so the tab stays audible, taps 128-sample Float32 frames via `AudioWorkletNode`, runs PocketAgent's `SpeechEndpointer` + 16 kHz mono PCM16 encoder + `judgeUtterance`.
- **Verification:** `pnpm -F @pocketagent/extension build` produces `apps/extension/dist/` (loadable unpacked in `chrome://extensions`), loaded cleanly in Chrome 155 (`--load-extension`), with 6 unit tests passing in `vitest --project extension`.

---

## 2. Side-Panel `/embed/` Framing, `SameSite=Strict` Cookies, SSE & Narrow Layout

### Server & Web Changes
- [`apps/server/src/security-headers.ts`](../apps/server/src/security-headers.ts): Added strict `CHROME_EXTENSION_ID_RE = /^[a-p]{32}$/` and `buildEmbedCsp(extensionId)` (identical to `APP_CSP`, changing only `frame-ancestors chrome-extension://<id>`).
- [`apps/server/src/config/index.ts`](../apps/server/src/config/index.ts): Added optional `POCKETAGENT_EXTENSION_ID` (validated at boot; unset = fail-closed).
- [`apps/server/src/app.ts`](../apps/server/src/app.ts): Only exact `GET /embed` and `GET /embed/` receive `embedCsp` and omit `X-Frame-Options: DENY`. All other routes (`/`, `/health`, `/api/*`, `/embed/other`, `/embedded`) keep `APP_CSP` (`frame-ancestors 'none'`) + `X-Frame-Options: DENY`. Verified by [`apps/server/tests/embed-framing.test.ts`](../apps/server/tests/embed-framing.test.ts) (4/4 passing).
- [`apps/web/src/App.tsx`](../apps/web/src/App.tsx) & [`apps/web/src/pages/PlannerChatPage.tsx`](../apps/web/src/pages/PlannerChatPage.tsx): When `window.location.pathname` is `/embed` or `/embed/`, suppresses `DesktopShell` and mounts `PlannerChatPane` with `embedded={true}`.

### Empirical Results in Chrome 155 (`spike-bench.mjs`)

| Scenario | Extension `host_permissions` | Result (Measured in Chrome 155) | Observed Server Headers |
| --- | --- | --- | --- |
| **1A. Login inside iframe + reload** | `["http://127.0.0.1/*", "http://localhost/*"]` | **PASS** — Login form renders inside iframe; `POST /api/auth/login` sets `SameSite=Strict` cookie; reload immediately authenticates without re-login. | `/embed/`: `Sec-Fetch-Site: cross-site`, `Sec-Fetch-Dest: iframe`; `/api/auth/me`: `hasCookie: true`, `Sec-Fetch-Site: same-origin` |
| **1B. Pre-existing top-level session cookie** | `["http://127.0.0.1/*", "http://localhost/*"]` | **PASS** — Opening `/embed/#/planner/<chatId>` in iframe immediately sends the existing `SameSite=Strict` cookie and skips the login screen. | `/api/auth/me`: `hasCookie: true` |
| **1C. Control — NO `host_permissions`** | `[]` | **FAIL (expected control)** — Chrome strips `SameSite=Strict` cookie on every request from the iframe (`hasCookie: false` on all `/api/auth/me` calls). Even logging in inside the iframe does NOT persist across reload. | `/api/auth/me`: `hasCookie: false` (3/3 calls) |
| **1D. Active-turn SSE & observer SSE (`/events`)** | `["http://127.0.0.1/*", "http://localhost/*"]` | **PASS** — Both `POST /api/planner/chats/:id/messages` streaming tokens and out-of-band server turns pushed over `GET /api/planner/chats/:id/events` render live inside the iframe. | `/api/planner/chats/:id/events`: `hasCookie: true`, `Sec-Fetch-Site: same-origin` |
| **1E. Negative framing check (`/` inside same extension)** | `["http://127.0.0.1/*", "http://localhost/*"]` | **PASS (blocked)** — Navigating an iframe to `/` is refused by Chrome (`observedFrameUrl: ""`, never commits `index.html`). | `/` responds with `X-Frame-Options: DENY` + `frame-ancestors 'none'` |

### `PlannerChatPane` Usability at 360–400 px (`embedded={true}`)

Measured inside the live `<iframe id="pa-frame">` in Chrome 155 at 800 px panel height (iframe height = 711 px below extension bar):

| Side Panel Width | `innerWidth` | Horizontal Overflow | Header (`w × h`) | Composer Textarea (`w × h`) | Visible Buttons | Clipped Buttons |
| --- | --- | --- | --- | --- | --- | --- |
| **360 px** | 360 px | **0 px** | 360 × 51 px | 316 × 38 px | 13 | **0** |
| **380 px** | 380 px | **0 px** | 380 × 51 px | 336 × 38 px | 13 | **0** |
| **400 px** | 400 px | **0 px** | 400 × 51 px | 356 × 38 px | 13 | **0** |

### Go/No-Go & Phase 1 Requirements
- **Decision: GO on `/embed/` iframe side panel.** No need to fall back to a side-by-side tab as the primary UX (keep `#/planner/<chatId>` as an explicit "Open in tab" fallback if host permission is denied).
- **Mandatory Phase 1 implementation detail:** Because the control test proved `SameSite=Strict` fails completely without `host_permissions`, the Phase 1 pairing flow MUST call `chrome.permissions.request({ origins: [`${serverOrigin}/*`] })` for any remote/Tailscale HTTPS server URL (covered by `optional_host_permissions`).
- **Manual checks still required:**
  1. Load `apps/extension/dist` unpacked in desktop Chrome and open the native `chrome.sidePanel` drawer (verifies Chrome UI chrome + keyboard shortcuts / clipboard paste inside native side panel).
  2. Test against an HTTPS PocketAgent backend (e.g. Tailscale Serve) with `POCKETAGENT_COOKIE_SECURE=true` and `optional_host_permissions` granted at runtime.

---

## 3. DOM Snapshot + Diff Measurements

Tested [`DomWatchObserver`](../apps/extension/src/dom-diff.ts) (`debounceMs: 400`, observing `childList` + `subtree` + `characterData`, deliberately omitting `attributes`) in Chrome 155 across 5 local HTML fixtures modeled on each target site's real DOM architecture. Idle noise was measured over a 6-second idle window and scaled linearly to changes/min (raw vs. `suppressVolatileClockUpdates: true`).

> **Measurement caveat:** These numbers are **measured on local Chrome 155 fixtures**, NOT authenticated live sessions of Slack, CoderPad, Google Docs, Google Meet, or Zoom (which require interactive accounts/meetings). See §5 for the manual live-site checklist.

### Per-Site Table

| Site Category (Fixture) | Status | Baseline (blocks / bytes) | Substantive Delta Size | Idle Noise Raw (diffs/min) | Idle Noise Filtered (diffs/min) | What Is Missing / Caveats |
| --- | --- | --- | --- | --- | --- | --- |
| **Chat app** (Slack/Discord/Teams style) | **Works** | 52 blocks / 4,235 B | **260 B** (+2 add, 1 rm) | 20 / min (avg 138 B) | **10 / min** | Relative timestamps (`2m ago`→`3m ago`) suppressed completely. Remaining 10/min came from `Alice is typing...` node insertion/removal (fixable in Phase 1 by ignoring `role="status"` typing indicators). Redaction verified (`redactedCount: 6`: password, `cc-number`, and active input excluded). Off-screen scrollback history not in DOM. |
| **Monaco / CoderPad editor** (virtualised 120-line file, 20-line viewport) | **Partial** | 23 blocks / 2,048 B (`virtualizedDetected: true`) | **159 B** (1 line edit); **2,204 B** (+20/-20 on scroll) | 50 / min (avg 91 B) | **0 / min** | Blinking cursor (`style.opacity`) generated 0 noise because `attributes` is not observed; countdown timer filtered cleanly. **Missing:** 100 of 120 lines (83%) outside the virtualised viewport are invisible until scrolled; scrolling emits a ~2.2 KB add/remove burst unless Phase 1 maintains a per-tab seen-line cache keyed by line offset. |
| **Google Docs** (canvas `.kix-canvas-tile-content` + DOM comments) | **No** *(body)* / **Partial** *(comments)* | 3 blocks / 257 B (`canvasDetected: true`) | **192 B** (sidebar comment only) | 10 / min (avg 97 B) | **10 / min** | **100% of canvas-rendered document body text is missed** (`canvasTextMissed: true`). `Saving...` ↔ `Saved to Drive` churn caused 10/min noise. `canvasDetected: true` reliably fires so Phase 1 can warn the user immediately and direct them to Tab Audio (Phase 2) or vision fallback (Phase 4). |
| **Meet / Zoom web chat** (in-call chat + live captions + meeting clock) | **Works** *(when open)* | 8 blocks / 630 B | **302 B** (+2 add, 1 upd) | 50 / min (avg 109 B) | **0 / min** | Meeting clock filtered to 0 noise; speaking-ring class toggles ignored because `attributes` is unobserved. **Missing:** chat messages disappear from DOM when the in-call chat sidebar is closed; spoken audio requires live captions or Phase 2 Tab Audio. |
| **Long-scrolling SPA** (220-card feed + live ticker + rotating promo banner) | **Works** *(with caps & churn damper)* | 662 blocks / **51,243 B** | **294 B** (+3 add) | 50 / min (avg 150 B) | **20 / min** | `Updated Ns ago` ticker filtered completely; rotating promo banner still emits 20/min. **Missing:** lazy-loaded content below infinite-scroll fold. **Phase 1 takeaway:** cap initial baseline payload (e.g. viewport + top 8–16 KB) and add a per-key churn damper that mutes keys mutating repeatedly while idle. |

---

## 4. Tab-Audio Pipeline, Latency Measurements & Architecture Decisions

### What Was Measured Locally
1. **Chrome 155 Offscreen Audio Graph (`spike-bench.mjs`):**
   - Loaded `chrome-extension://<id>/offscreen.html` in Chrome 155, loaded `pcm-worklet-processor.js`, connected a 48 kHz synthetic `MediaStream` to **both** `AudioContext.destination` (un-muting playback for the user) and `AudioWorkletNode('pcm-capture-processor')` (VAD tap).
   - Verified `workletLoaded: true`, `routedToDestination: true`, 40 frames received, `peakRms: 0.1871`.
2. **Deterministic Local Pipeline Overhead (`audio-latency-bench.mjs`, 5 runs each, real 1.5 s LibriSpeech PCM16 fixture upsampled to 48 kHz):**

| VAD `hangoverMs` | Structural Hangover Wait | VAD + 48→16 kHz Resample + PCM16/Base64 CPU (p50 / p95) | Loopback WAV + HTTP + `judgeUtterance` (p50 / p95) | PCM16 Payload | Harness Verdict |
| --- | --- | --- | --- | --- | --- |
| **800 ms** *(live-listen default)* | 800 ms | 5.76 ms / 7.30 ms | 2.29 ms / 19.01 ms | 55,894 B | `send` |
| **500 ms** *(proposed speech-watch)* | 500 ms | 1.95 ms / 2.18 ms | 1.86 ms / 2.95 ms | 46,250 B | `send` |
| **400 ms** *(aggressive)* | 400 ms | 1.84 ms / 1.97 ms | 1.20 ms / 2.12 ms | 43,008 B | `send` |

**Key takeaway:** Client-side audio processing, resampling, WAV framing, and `judgeUtterance` add **< 10 ms total**. Almost 100% of user-perceived latency comes from three configurable/external components:
`T_total = T_hangover + T_live_stt + T_llm_first_token`.

### What Could NOT Be Measured Here (Not Fabricated)
- **`live-stt` inference latency (`T_live_stt`):** **Not measured** — no `live-stt` server is configured in `.env` or this isolated environment.
- **Fast vs. Strong LLM latency (`T_llm_first_token`, two-stage vs. single merged call):** **Not measured** — no PocketAgent LLM provider/API key is configured in this environment.
- **Real `chrome.tabCapture.getMediaStreamId` + speaker re-routing quality:** **Not measured** — requires an interactive Chrome tab playing real audio and an audible output device to verify no echo/stutter during a real Meet/Zoom call.

### Decision: Two-Stage vs. Single Merged Call for Speech Presets
- **Recommendation: Use a single merged streaming call for real-time speech presets; retain two-stage (`fast extract → main answer`) for DOM presets.**
- **Structural justification:**
  - In a **two-stage** flow, Stage 1 must emit a complete, valid JSON object (`{"questions":[...]}`) before Stage 2 can even open its HTTP request:
    `TTFT_two_stage = TTFT_fast + T_json_decode_fast + T_http_overhead + TTFT_answer_model`
    This strictly adds a full fast-model completion (~600–1,000+ ms on typical hosted models) to every spoken question.
  - In a **single merged call** for speech, the system prompt instructs the model to reply with exact sentinel `NO_QUESTION` if the utterance is banter/non-question, or immediately stream a concise bulleted answer. Buffering only the first ~12 characters (~3 tokens) to suppress `NO_QUESTION` yields:
    `TTFT_single = TTFT_model + ~50–100 ms`
    saving a full round-trip and making real-time conversational assistance viable.
  - For **DOM deltas**, a single batch often contains noisy page chrome or multiple independent items; two-stage extraction prevents running expensive strong-model turns on non-question DOM churn and is acceptable because DOM watching does not have sub-2-second conversational turn pressure.

### Proposed Phase 2 Latency Target (Acceptance Criteria)
Assuming speech-watch defaults `hangoverMs = 500 ms` (configurable 350–1,000 ms, shorter than mic live-listen's 800 ms because remote speakers in meetings/interviews have cleaner end-of-question pauses):

| Metric | Proposed Target (p50 / p95) | Notes |
| --- | --- | --- |
| **End-of-speech → transcript ready** | **≤ 1.0 s / ≤ 1.5 s** | 500 ms hangover + LAN `live-stt` + <15 ms local overhead (shift +300 ms if using 800 ms hangover). |
| **Transcript → first answer token (fast model, single call)** | **≤ 0.8 s / ≤ 1.5 s** | Single merged streaming prompt with `NO_QUESTION` sentinel. |
| **Transcript → first answer token (strong model, single call)** | **≤ 1.5 s / ≤ 2.5 s** | Single merged streaming prompt; validate against actual provider in §5. |
| **End-to-end: end-of-speech → first answer token visible** | **≤ 2.0 s / ≤ 3.5 s** *(fast)* · **≤ 2.8 s / ≤ 4.5 s** *(strong)* | Includes forwarding `text_delta` over `GET /api/planner/chats/:id/events` (planned in PA-213). |

---

## 5. Manual Verification Steps for the Operator

Run these checks on a desktop machine with Chrome, your real `live-stt` service, and your PocketAgent LLM gateway to close the items that cannot run in this headless sandbox:

1. **Real `live-stt` + LLM latency numbers (two-stage vs. single-call, fast vs. strong):**
   ```bash
   node apps/extension/scripts/audio-latency-bench.mjs \
     --live-stt-url http://<your-live-stt-host>:8000 \
     --llm-base-url https://<your-llm-gateway>/v1 \
     --llm-api-key "$YOUR_API_KEY" \
     --fast-model <your-fast-model-id> \
     --strong-model <your-strong-model-id> \
     --runs 5
   ```
2. **Unpacked extension in desktop Chrome (`chrome.sidePanel` + `chrome.tabCapture` + HTTPS cookie):**
   - Run `pnpm build`, open `chrome://extensions`, enable Developer Mode, click **Load unpacked** → select `apps/extension/dist`, and copy the assigned 32-char extension ID.
   - Start PocketAgent with `POCKETAGENT_EXTENSION_ID=<copied-id>` (over HTTPS / Tailscale Serve if testing `Secure` cookies).
   - Click the extension icon to open the native Chrome Side Panel; verify login, SSE streaming, and 360–400 px layout.
   - Click **Tab Audio** on a tab playing YouTube / Google Meet audio; verify (a) you still hear the tab audio cleanly without echo or clipping, and (b) `STT <ms>` telemetry updates in the side-panel header.
3. **Live-site DOM watch spot check:**
   - Click **Watch Tab** on live Slack/Discord, CoderPad/Monaco, Google Docs, Google Meet/Zoom web chat, and a long scrolling SPA; verify delta counts while idle for 60 s and confirm sensitive fields (passwords, credit cards, active composer input) never trigger deltas.
