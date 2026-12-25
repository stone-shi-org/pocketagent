# Live demos

Detail moved out of `CLAUDE.md`, which holds the short core. "Above" and "below" may refer to a sibling doc.

### Live demos

The unit suite cannot cover xterm rendering, a real agent, a real tmux server, or a layout
decision. Twenty-six demo scripts do; all but ten run against a *running* server:

```bash
pnpm demo:protocol        # terminal transport over HTTP+WS
pnpm demo:browser         # terminal UI in real Chrome at iPhone viewport
pnpm demo:agent           # structured transport: events, approvals, reconnect mid-approval
pnpm demo:native-ui       # native UI in real Chrome: tool cards, diffs, approval sheet
PA_TOKEN=... pnpm demo:resume-adopt      # resume + tmux attach over the API
PA_TOKEN=... pnpm demo:resume-adopt-ui   # both pickers and confirmations in a browser
PA_TOKEN=... pnpm demo:home-ui           # projects screen and composer, phone viewport
PA_TOKEN=... pnpm demo:resume-history    # resuming a real transcript, with its history
PA_TOKEN=... pnpm demo:desktop-ui        # two-pane shell, and the width/pointer switch
PA_TOKEN=... pnpm demo:copy-ui           # copy-to-clipboard fallback over plain HTTP
PA_TOKEN=... pnpm demo:cron-ui           # scheduled jobs: picker, preview, tree badge
PA_TOKEN=... pnpm demo:webhook-ui        # webhooks: secret panel, signed delivery, filtered row
PA_DEEPSEEK_KEY=... pnpm demo:deepseek-variant   # cross-provider resume: one transcript, two providers
PA_DEEPSEEK_KEY=... pnpm demo:provider-ui        # provider CRUD, picker, disclosure banner, "Continue as…"
pnpm demo:hub             # PA-66: two real backends + a real Hub, started by the script
pnpm demo:provision       # PA-70: templates provisioned onto two real backends, checked on each
pnpm demo:hub-ui          # PA-110: Hub view, server-only/Hub-only menus, real mDNS discovery
PA_TOKEN=... pnpm demo:multi-host-ui     # multi-host: rail, sheet, aggregate home, deep links, both viewports
PA_TOKEN=... pnpm demo:agent-install-ui  # agent setup dialog: four states, streamed install, phone viewport
PA_TOKEN=... PA_GEMINI_KEY=... pnpm demo:gemini-live-ui  # PA-96: real speech → Gemini Live → tool → approval card, phone viewport
pnpm demo:mcp             # PA-118: scratch server + SDK client; PA_MCP_REAL_AGENT=1 / PA_MCP_CLAUDE_CLIENT=1 add real claude
pnpm demo:attachments-ui  # PA-136/137: scratch server + fake LLM; files attached in real Chrome, phone and desktop
pnpm demo:fleet           # PA-134/169/171: two real backends + a real Hub + fake LLM and push service; real Chrome
pnpm demo:browser-view    # PA-178: scratch server + fake LLM + a local login site; the viewer in real Chrome, a real shared Chromium
pnpm demo:notes-ui        # PA-194: scratch server + fixture vault; CodeMirror 6 live preview, wikilink navigation, image paste, phone fallback
pnpm demo:knowledge-ui    # PA-332 (Epic PA-326): in-process scratch backend + stub HTTP server + fake LLM + bound Hub; opt-in Knowledge Hub (5 tabs), Vault Settings Wiki & Learning + live feed tester + Cron shortcuts, Quick Capture blog/arXiv clip, Study dock/sheet mastery update, wiki prerequisite bridge, worktree lint diff review, Hub /h/<id>/... proxy, desktop + phone — real Chrome
pnpm demo:knowledge-import # PA-345 (Epic PA-339): in-process scratch backend (`POCKETAGENT_TRUSTED_FEED_ORIGINS`) + stub JSON Feed 1.1 / WebP `/media/` sidecar + fake LLM + bound Hub; Vault Settings `json_feed` + write-only Bearer token + `adminUrl` + collection routing, paginated backfill + `auth_required` Re-authenticate banner + resume, `Import JSON…` push, inline `+ New Category`, LLM `Auto-Classify Pending`, bulk triage, batch materialize (local WebP image + GitHub `index.md` catalog + single scoped git commit + `Ingest in AI Chat`), Hub `/h/<id>/...` routing across desktop, phone & iPad viewports — real Chrome
pnpm demo:annotations-ui  # PA-282..PA-286: scratch server + fixture vault + fake LLM; Read-mode annotations, Live/Source CodeMirror 6 decorations + live mapping + batch write-back + byte-identical no-op, match-all, inline cards, Annotations dock/sheet, outside-edit re-anchor, rename, Ask AI → Annotate, agent create_note_annotation approval, CDP pen (`pointerType: 'pen'`) swipe-to-highlight + diagram markup + PNG Ask AI attachment + sketch card + page ink + Live "✎ ink" widgets + phone narrow-viewport chip/modal, context-aware Fast AI TranslatePopover (Read/Live/Phone + unconfigured error), unanchored re-attach, invalid sidecar banner, desktop + phone (plain textarea)
pnpm demo:notes-capture-ui  # PA-195: scratch server + bare git remote + Obsidian clone + stub live-stt; phone & desktop quick capture — real Chrome
pnpm demo:notes-hub       # PA-196: two real backends + a real Hub; fleet_search_notes (full + narrowed tokens), Hub Notes search UI, killed-host error — real Chrome
pnpm demo:transcripts-hub # PA-324/PA-325: two real backends + a real Hub; fleet_search_transcripts MCP (full + narrowed tokens), coding-agent & Pocket Agent search (#/hub/chats), host/type filters, turn jump, killed-host notice — real Chrome
pnpm demo:page-watch      # PA-215/216: scratch server + fake LLM + stubbed live-stt + local test page + unpacked extension; pairing, DOM + speech, single-call streaming, capture teardown — real Chrome
pnpm demo:passkeys-ui     # PA-225: scratch backend + Hub; WebAuthn passkeys via CDP virtual authenticator, phone & desktop, plain-HTTP notice, /h/** isolation — real Chrome
pnpm demo:device-auth-ui  # PA-224: scratch backend (plain HTTP) + Hub; device approval via overflow menu & Settings, Deny, active login sessions & per-session sign-out — real Chrome
pnpm demo:code-server-ui  # PA-228/PA-238: Unix-socket fake code-server + plain-HTTP & HTTPS backends and Hubs; signed-out redirect/no-dial, desktop & phone SSO + WS echo (standalone, Hub default & named hosts), logout/revoke/host-removal WS teardown — real Chrome
pnpm demo:autocomplete-ui  # PA-242..PA-247: scratch backend + fake LLM; legacy localStorage one-time migration, zero-network inline ghost-text mirror, frecency + n-gram + mid-word vocabulary completion, 500-entry benchmark, PA-244/PA-245/PA-247 Autocomplete model, Request type & Context (Basic / Rich) picker + OmniRoute-like auto-detection + updated disclosure + warm-up + cache-friendly nonce-fenced rich model continuation, PA-246 async metrics counters & 7-day Settings table (basic vs rich rows) + JSONL event log download/clear + opt-in log-text switch, Ctrl+Right/Tab/Ctrl+Z/Esc, cross-device Desktop → Phone sync, phone Use button, picker delete, Settings clear — real Chrome
pnpm demo:build-watch     # PA-260..PA-262 (Epic PA-257): two scratch backends + Hub + stub Bamboo & Forgejo + local bare git remotes (incl. sshHost iqb) + RFC 8291 push receiver; Settings CI test, scripted agent pushes -> Bamboo queued/running/failed & passed + Forgejo running/passed & failed in Hub Live Panel, LIVE dock ▼ badge, #/hub/agents Builds card, PA-262 "Send failure to agent" (Bamboo + Forgejo log endpoints -> fenced user message in pushing chat), phone sheet, deep-link open, decrypted pass/fail push, offline host unreachable — real Chrome
```

The first four read the token from `.env` and default to `:8787`. The rest expect a
*scratch* server (`PA_BASE`) with a throwaway workspace root — they create files, start
agents, and kill tmux servers. **Never point them at the real database.** Until PA-62 that was
structural: the path was always `<checkout>/data/pocketagent.db` and a second checkout was the
only way to get an isolated one. A containerised backend cannot live with that (the checkout is
in the image, the state has to outlive it), so `POCKETAGENT_DATA_DIR` now moves the whole data
root — database, `planner-workspaces/`, `planner-skills/` — and **a scratch server isolates
itself by setting it**, to a throwaway directory outside every workspace root. It is absent by
default, so an existing install is unaffected and the old rule still holds wherever nobody sets
it. Two things replace what the structure used to guarantee: `loadConfig` refuses a data root
*inside* a workspace root (an agent working there can delete the database, which holds webhook
signing secrets and encrypted provider API keys), and every boot logs the data root it opened —
check that line first when a demo behaves as though it has someone else's state.

**Kill a scratch server by pid, never by pattern.** `pkill -f dist/server.js` — or any
pattern of that shape, `node apps/server`, `pnpm start` — matches the full argv of *every*
process this user owns in *every* checkout, including the production unit, whose `ExecStart`
is `node apps/server/dist/server.js`. That is exactly how prod went down on 2026-09-17: an
agent finished a browser verification and ran that pattern to clean up its own server.
Because pkill sends SIGTERM, the graceful shutdown path runs and the process exits 0, so the
journal shows nothing but a clean stop and it does not read as an incident at all. The unit
is `Restart=always`, so it does come back — but every live session is still interrupted and
every unattended run in flight still dies with it. Record the pid instead:

```bash
node apps/server/dist/server.js & SRV=$!
# ...
kill "$SRV"
```

`pnpm demo:hub` needs no running server either, and is where PA-66's acceptance criteria live:
it starts two real backends and a real Hub with throwaway state, binds them through the actual
`hub-bind` handshake, drives a terminal session and a reconnect-with-replay through the splice,
and checks that `/h/<id>/api/hooks/*` is refused, that a dead backend does not affect its
neighbour, and that a backend reached directly with no Hub behaves exactly as before.

`pnpm demo:provision` is the third that starts its own processes, and it is where PA-70's
acceptance criteria live: two real backends plus a Hub, bound through the real handshake, then a
Pocket Agent, a provider and a skill template provisioned onto both — with every result checked
against *each backend's own API* rather than through the Hub, since "the Hub believes it worked"
is what a demo must not accept as evidence. It also reads each backend's stdout, because the
backend's own audit line naming the Hub is a deliverable rather than a side effect.

`pnpm demo:hub-ui` is the fourth, and where PA-110's acceptance criteria live: a real Hub, then
a real backend started with `POCKETAGENT_MDNS_ADVERTISE=true`, driven in Chrome at desktop and
phone viewports — a hostless Hub shows the Hub page with Hub-only menu items, the backend
appears under "On this network" over *real* multicast, "Add…" registers and binds it with the
address prefilled, selecting it shows server-only items, and stopping it removes it via its
goodbye. The backend binds a container-bridge address when the machine has one, so the scratch
server is never LAN-reachable; multicast loopback still carries the advertisement to a Hub on
the same machine. The unit suites run mDNS over an in-memory bus instead, so this is the only
place real multicast is exercised.

`pnpm demo:mcp` is the fifth that starts its own process, and where PA-118's acceptance
criteria live: a scratch backend, a token minted through a real browser-session login, then the
SDK's real clients over real HTTP — both protocol eras (a legacy v1 client and a v2 client
auto-negotiating 2026-07-28, seeing the identical catalog; an unknown revision's `-32022`), the 401s (no token, the master token as a bearer, an MCP token
on the REST API), the scope-filtered catalog, the structured-only and containment refusals, and
revocation ending an open MCP session. Two opt-in steps use real agents:
`PA_MCP_REAL_AGENT=1` runs `run_coding_task` against a real `claude` (with your real `HOME`, so it
can sign in, which files one transcript under the scratch path), and `PA_MCP_CLAUDE_CLIENT=1` has
a real Claude Code call `get_host_info` through `--mcp-config` — PocketAgent as the server end.

`pnpm demo:attachments-ui` is the sixth, and where PA-136's acceptance criteria live: a scratch
backend plus a fake OpenAI-compatible endpoint (so no LLM is called), then real Chrome at phone
and desktop viewports attaching a PDF, an `.xlsx` and a `.md` through the real picker to a
structured `claude` session and to a Pocket Agent chat. Each file is checked *on disk* in its
documented directory, the agent's prompt is checked for each path, an image is checked to still
go inline, an oversized file to be refused visibly, and a drop on the composer to attach. The
`claude` there runs with a scratch `HOME` and is not signed in, which does not matter: the files
land and the prompt is handed over before it answers. If Playwright cannot find its browser,
`PLAYWRIGHT_BROWSERS_PATH` is pointing at a directory without the revision it wants. PA-137 made
the documents real (a PDF with a text layer, an xlsx with cells, both built by
`tests/helpers-documents.ts`, which the demo imports as TypeScript): the Pocket Agent's model must
receive their extracted text and the Markdown inline, fenced, with a sidecar `.txt` beside each
document and a "text read" chip, and the claude session must get no sidecar.

`pnpm demo:fleet` is the seventh, and where PA-134's acceptance criteria live: two real backends
and a real Hub, a fake OpenAI-compatible endpoint that plays both the coordinator (reading the real
tool results the Hub returns, so routing is decided from what the hosts report) and the target's
Xcode Pocket Agent, and a fake Web Push service over a self-signed `https://` that the Hub alone
trusts (`NODE_EXTRA_CA_CERTS`, so verification stays on) and that **decrypts** what it receives
(RFC 8291). In real Chrome: the Fleet agent is enabled from the Hub page; each backend's own API is
checked for exactly one `read, sessions, planner` token and the `hub:` audit line; "Build the iOS
app" routes to mac01 and parks for approval on the coordinator with no "Allow globally"; the
target's approval arrives as a push whose deep link is `/#/h/mac01/planner/…` and is answered in a
second tab; and the coordinator's `wait` reports `complete`. A darwin capability card is PA-133's,
so the demo routes on the Pocket Agent the host advertises. PA-169's criteria follow in the same
run. A Hub MCP client token is created on the Hub page, limited to mac01, and shown once with a
copyable `mcpServers` snippet. A real MCP SDK client, which is what a coding agent is, then:
- sees only mac01 in `list_hosts`;
- is refused on dev01, naming it, before any backend is dialed;
- dispatches to mac01 itself, gets the target's approval as a push, and `wait`s to `complete`.

Revoking the token on the page stops its very next call. PA-171's criteria follow. Webhook routing
is turned on for dev01 → mac01, and dev01 then shows:
- one Jira webhook (PA → dev01's folder, XY → mac01) running PA locally and XY on mac01, checked
  on mac01's own API;
- a Pocket Agent webhook routed to mac01 that stays `running` on mac01's approval, gets it by push
  deep-linked to mac01, settles `succeeded` once answered there, and continues the same chat on
  the issue's next delivery;
- routing switched off, and then the Hub killed, each failing a delivery with its own reason and
  nothing run on dev01.

Like `demo:attachments-ui`, it needs `PLAYWRIGHT_BROWSERS_PATH` pointing at a directory with the
revision Playwright wants.

`pnpm demo:browser-view` is the eighth, and where PA-178's acceptance criteria live: a scratch
backend, a fake OpenAI-compatible endpoint whose model calls `request_browser_help`, and a local
login site, all on loopback. In real Chrome at phone and desktop viewports: the chat shows the
handoff card and "Open browser" opens the viewer on the page the agent named; a person signs in by
tapping the frame and typing (the soft-keyboard textarea on the phone, captured keys on the
desktop); `playwright-cli attach --cdp=…` + `goto` is then already signed in; the URL bar refuses
`file://`; a `confirm()` is answered from the viewer; frames stop while the page is hidden; Done
resumes the turn; the login survives a server restart; and neither the password nor a frame
reaches the log. It needs a Playwright Chromium for the shared browser and one for its own Chrome;
`PA_SHARED_BROWSERS_PATH` names the first when the two differ (the image's `/opt/pw-browsers`
against a dev cache). Three things it found, each now a comment where it bites: a `blob:` frame is
blocked by the app's `img-src 'self' data:` (taps still landed, mapped from the element's box, so
only a decode check catches it); `Emulation.setTouchEmulationEnabled` refuses `maxTouchPoints: 0`;
and `Input.dispatchMouseEvent` does not return while a `confirm()` it opened is showing.

`pnpm demo:notes-ui` is the ninth, and where PA-194's acceptance criteria live: a scratch backend
with a fixture Obsidian vault (`.obsidian/app.json`, frontmatter, headings, bold/italic/code,
checkboxes, quirky list markers, uneven GFM table, fenced code block, wikilinks, image and note
embeds) driven in real Chrome at desktop (`1440×900`) and phone (`iPhone 13`) viewports. Desktop
checks the three-mode `Read | Live | Source` switch, CodeMirror 6 live preview (hidden syntax off
the active line, revealed on click/cursor, Properties frontmatter block, `--console` /
`--console-text` code blocks, click-to-edit GFM table, single-byte checkbox toggle, `[[` wikilink
and `#` tag autocomplete, Obsidian shortcuts including `Ctrl+O` Quick Switcher, wikilink click
navigation inside Live Preview, image paste landing in `.obsidian/app.json`'s `Assets/` folder and
rendering inline, and byte-identical open/edit/undo/save); phone checks that the desktop-only gate
keeps the Notes 1 plain `<textarea>` with no CodeMirror mounted.

`pnpm demo:knowledge-import` covers PA-345 (Epic PA-339)'s acceptance criteria in real Chrome across
desktop (`1440×900`), phone (`iPhone 13`, `390×844`), and iPad (`820×1180` portrait / `1180×820`
landscape) viewports against an in-process scratch backend configured with
`POCKETAGENT_TRUSTED_FEED_ORIGINS`, a local stub JSON Feed 1.1 + authenticated WebP `/media/`
sidecar, a fake OpenAI-compatible LLM, and a bound scratch Hub (`import01`): Vault Settings
`json_feed` source + `adminUrl` + write-only encrypted Bearer token (verified absent from
`vault.json` and DOM, showing only `"Saved"` + Replace/Clear) and per-collection routing (`Casual
Memes` → `skip`); Knowledge Hub **Imports** tab paginated backfill with mid-backfill `503` +
`X-Bridge-Auth-Required: 1` warning banner + `"Re-authenticate →"` link, cursor-preserving resume
after simulated re-auth, local JSON Feed upload (`Import JSON…`), inline `+ New Category` persisted
straight to `vault.json`, batched LLM `Auto-Classify Pending`, `Approve High-Confidence (>= 0.8)` +
one-tap category chips, batch materialization with live progress bar landing content-addressed WebP
bytes under `Assets/imports/`, enriched `resources/github-repos/index.md` catalog, single scoped git
commit, post-import `"Ingest in AI Chat"` for `raw/` items, and Hub `/h/import01/...` proxy routing
with zero horizontal overflow.

`pnpm demo:notes-capture-ui` covers PA-195's acceptance criteria in real Chrome at phone (`iPhone 13`)
and desktop (`1440×900`) viewports against a scratch backend, a real bare git remote with a simulated
Obsidian desktop clone, and a local stub `live-stt` server: the Capture button on Notes home (usable
even when Notes is collapsed, without opening a vault), remembered vault picker across reloads, live
daily-note destination preview from `.obsidian/daily-notes.json`, staged photo cancellation leaving
zero vault files, standalone `POST /api/voice/transcribe` push-to-talk dictation, daily-note template
creation + timestamped append + `![[...]]` photo embed synced to the Obsidian desktop clone, inbox
capture into `doc_workspaces.inbox_dir`, and direct Open navigation from the confirmation banner.

`pnpm demo:notes-hub` is the tenth, and where PA-196's acceptance criteria live: two real backends
(`dev01` and `mac01`, each with its own Notes vault and indexed notes) bound behind a real Hub. Over
real MCP SDK clients against the Hub's `/mcp`, it verifies that `fleet_search_notes` returns
score-interleaved, per-host-capped, nonce-fenced results from both hosts with Hub-origin deep links
(`/#/h/<hostId>/notes/<vaultId>/<path>`), and that a PA-169 client token limited to `mac01` returns
only `mac01` hits and refuses `hosts: ["dev01"]` before dialing `dev01`. In real Chrome at desktop
(`1440×900`) and phone (`iPhone 13`) viewports, it exercises the Notes home search box and the
dedicated `#/hub/notes` search page (grouped by host, clicking a result opens the note on its host
through the Hub proxy, including default-host `/#/h/<defaultHostId>/notes/...` deep links), then
kills `mac01` and verifies that both `fleet_search_notes` and the Hub UI still return `dev01`'s
results alongside a clear error entry for `mac01`. Like `demo:fleet`, it needs
`PLAYWRIGHT_BROWSERS_PATH` pointing at a directory with the Chromium revision Playwright expects.

`pnpm demo:transcripts-hub` covers PA-324 and PA-325's acceptance criteria against two real scratch
backends (`dev01` "Dev Box" and `mac01` "Mac Runner", each seeded with both multi-turn Claude
coding-agent transcripts and multi-turn Pocket Agent chats) bound behind a real Hub. It verifies the
`POST /api/hub/transcripts/search` fair-capped merge contract and `phm_` MCP bearer token refusal
(`401`), exercises `fleet_search_transcripts` on Hub `/mcp` via a real MCP SDK client with both a
full `read` token (fair per-host capping, backend `<<<FILE …>>>` fence unwrapping + `fenceHostText`
re-fencing, Hub deep links) and a PA-169 `mac01`-narrowed token (returns only `mac01` hits, refuses
explicit `dev01`), then drives real Chrome at desktop (`1440×900`) and phone (`iPhone 13`)
viewports: multi-host home compact entry alongside intact `HubNotesSearch`, `#/hub/chats` +
`HubSidebar` navigation, host-grouped vs. ranked views, host chip & type filtering, click-through
turn jump (`?turn=2`) through the Hub proxy for both `mac01` and the default-host `dev01`
`hubHostId` alias, and graceful degradation showing surviving `dev01` hits alongside a fenced MCP
error entry and calm offline UI notice after killing `mac01`.

`pnpm demo:page-watch` covers PA-215 and PA-216's acceptance criteria in real Chrome for Testing
with the built unpacked MV3 extension (`apps/extension/dist`), a scratch PocketAgent backend
(`POCKETAGENT_EXTENSION_ID` pinned to the discovered extension ID, `POCKETAGENT_LIVE_STT_URL`
pointed at a local **stubbed** `live-stt` server — clearly labeled as stubbed, not real-STT
latency), a fake OpenAI-compatible streaming LLM, and a local test page serving recorded WAV clips:
signs in via the real web UI, mints a short pairing code in Settings → Page Watch, pairs the
extension for a `pax_` token, starts watching the test page (`allFrames: true`, visible `ON` badge),
mounts `/embed/#/planner/<chatId>` in the side-panel iframe alongside the same chat in a phone
viewport (`390×844`), verifies DOM redaction, collapsible `page_delta` rendering, live `text_delta`
streaming in both viewports, Re-baseline now, Phase 2 speech (80 ms thump rejected by shared VAD,
filler `"yeah"` dropped by shared `judgeUtterance`, real 1.5 s LibriSpeech question clip uploaded
to `POST /api/page-watch/:id/audio` → speaker-tagged `tab-audio`/`other` `page_delta` → single-call
speech streaming within PA-214's 2.0 s p50 target with stubbed STT, optional mic toggle with
visible capture indicator & live sources), zero audio/page/speech text in server logs, and capture
teardown on Stop Watch, Tab Close, and immediate `pax_` revocation.

`pnpm demo:passkeys-ui` covers PA-225's acceptance criteria in real Chrome using CDP
`WebAuthn.addVirtualAuthenticator` against a scratch backend and a scratch Hub at both desktop
(`1440×900`) and phone (`iPhone 13`, `390×844`) viewports: fresh install requires the master token
for the first session, Settings → Passkeys registers, renames, and deletes a passkey, Login signs in
via both the explicit "Sign in with passkey" button and background conditional UI (`autocomplete="current-password webauthn"`),
plain-HTTP non-loopback access (`window.isSecureContext === false`) and raw `127.0.0.1` render calm
explanations pointing to device approval rather than a broken button or error alert, and the Hub
manages its own passkeys on `#/hub` while refusing every `/h/<id>/api/auth/passkeys*` path with 404.

`pnpm demo:device-auth-ui` covers PA-224's acceptance criteria in real Chrome at desktop (`1440×900`)
and phone (`iPhone 13`, `390×844`) viewports against a scratch backend served over plain HTTP (LAN
IP when present) and a scratch Hub: the plain-HTTP passkey notice links directly to device approval;
Phone clicks "Sign in with another device" to display an `XXXX-XXXX` code; Desktop opens the
overflow menu's prominent "Approve a device…" entry, reviews Phone's User-Agent/IP/timestamp, and
approves; Phone finishes signing in automatically on its next poll with zero master token typed;
Settings → "Active login sessions" lists both devices and revoking Phone causes an immediate `401`
on Phone's next request; Phone approves Desktop via Settings → "Approve a device" (and Deny stops an
unwanted request immediately); and the Hub runs the same flow on `#/hub` while refusing every
`/h/<id>/api/auth/{device,sessions}*` path with `404`.

`pnpm demo:code-server-ui` covers PA-228 and PA-238's acceptance criteria in real Chrome at desktop (`1440×900`)
and phone (`iPhone 13`, `390×844`) viewports against fake code-server instances listening strictly on
private mode-0700 Unix domain sockets (never network-reachable), tested over both plain HTTP on a
LAN IP and a local HTTPS reverse proxy (simulating Traefik with `POCKETAGENT_COOKIE_SECURE=true`
and `POCKETAGENT_TRUST_PROXY=true`) on **both** standalone backends and a real Hub fronting a default
host (`alpha`) and a named host (`beta`): signed-out navigations to `/code/?folder=...` and
`/h/<id>/code/?folder=...` redirect to `/` and signed-out WebSocket upgrades fail with **0**
requests/connections reaching code-server while `/codex` and `/codefoo` stay on the public SPA
shell; signed-in desktop and phone users click "Open in code-server" (`/code/?folder=...` standalone;
`/h/<hostId>/code/?folder=...` on the Hub for both default and named hosts) to reach code-server and
exchange live WebSocket frames with no password prompt, no PocketAgent/Hub cookie or `pah_`
credential forwarded, and code-server's rogue `Set-Cookie` stripped; revoking the Phone session from
Desktop's Settings / Hub Active login sessions immediately closes Phone's live code-server
WebSocket (and reloading redirects to login without dialing code-server); removing a host from the
Hub immediately closes its live code-server WebSocket without disturbing sibling hosts; and logging
out Desktop immediately closes Desktop's remaining live code-server WebSockets.

`pnpm demo:autocomplete-ui` covers PA-242, PA-243, PA-244, PA-245, PA-246, and PA-247's acceptance criteria in real Chrome at desktop (`1440×900`)
and phone (`iPhone 13`, `390×844`) viewports against a scratch backend and fake OpenAI-compatible LLM:
pre-existing PA-119 `localStorage` prompt history uploads once oldest-first without duplicates and
marks the scope migrated; typing in `PromptBox` renders the inline ghost-text mirror with **zero**
network requests during typing while `autocompleteModelId` is unset (showing rest-of-line + `…` for multi-line prompts); `Ctrl+Right`
accepts the next word (fish-shell style), `Tab` accepts the full multi-line prompt, `Ctrl+Z` undoes
an accept, and `Esc` dismisses until text changes; a prompt submitted on Desktop syncs to a fresh
Phone context for inline completion (with the coarse-pointer "Use" button labelled with the
remainder), Up-arrow recall, and the recent-prompts picker; deleting an entry from the picker removes
it on the server; PA-243 model-free prediction ranks frequent prompts ahead of newer one-offs via
frecency, predicts 1–3 next words via the history n-gram table (suppressing low-confidence contexts),
completes mid-word project files (`fix the Prom` → `ptBox.tsx` on both Desktop and Phone), Jira keys,
branches, and slash commands with zero typing requests (plus `GET /api/prompt-history/vocabulary` on
a git repo and a 500-entry n-gram build benchmark well under one 16.67 ms frame); PA-244 configures
the Autocomplete model in Settings → Providers and Models, verifies the base URL + drafts/context
disclosure, fires the focus warm-up call and persists `autocompleteModelLatencyMs`, fills an empty
ghost after a 300 ms typing pause via `POST /api/complete` (`data-source="model"`), confirms a
model suggestion never replaces a phase 1–2 ghost, and clears the setting when the model row is
deleted; PA-246 verifies zero network requests per keystroke, batched metrics counters after Tab
full accepts and Ctrl+Right partial accepts (`context_level: 'basic'`), the 7-day Settings table
per source and model (including server-side `/api/complete` request stats & latency p50/p95),
JSONL event log download (with `typedText`/`suggestionText` strictly `null` by default), the
`autocompleteLogText` opt-in switch & disclosure, PA-247's `autocompleteContextLevel` (`Basic` /
`Rich`) picker & updated disclosure (file names, recent prompts, last reply, base URL), a `rich`
upstream completion in cache-friendly order with a nonce-fenced conversation tail separated onto its
own `context_level = 'rich'` metrics row, and Clear emptying both counters and events;
and Settings → "Clear prompt history" clears all server-side history.

`pnpm demo:build-watch` covers PA-260, PA-261, and PA-262's acceptance criteria in real Chrome at desktop (`1440×900`)
and phone (`390×844`) viewports against two scratch backends (`dev01`, `mac01`), a scratch Hub,
local bare git remotes (including a Forgejo-style `interview-question-bank` repo using
`ssh://git@forgejo-ssh.demo.local:2222/...` with `remote.origin.pushurl` pointing at a local bare
remote to exercise `sshHost` matching), a stub Bamboo 12.1.8 server (including `stages.stage.results.result`
and job `logEntries` log-tail endpoints), a stub Forgejo Actions server (including `/actions/runs/{run_id}/jobs`
and `/actions/jobs/{job_id}/logs` log-tail endpoints), a fake OpenAI-compatible LLM, and a self-signed
HTTPS Web Push receiver with RFC 8291 decryption:
verifies Settings → CI servers Forgejo display and live Test button; scripted agent turns push
commits so Bamboo transitions `queued → running → failed` on `dev01` and `passed` on `mac01` while
Forgejo transitions `interview-question-bank · build-image.yml #42` `running → passed` and `#43`
`failed` on `dev01` (verifying Bamboo and Forgejo each query only their own pushes); verifies each
Hub Live Panel state with host chips, the Hub `LIVE` dock tile `▼` badge while a failure is unseen
(clearing after viewing fans out `/api/hub/ci/agent-builds/seen`), decrypted pass and fail push
notifications (`[host]` title prefix and `/#/h/<hostId>/planner/…` deep link), the `#/hub/agents`
Builds card, PA-262's `"Send failure to agent"` button (rendered only on failed items, pressing it on
failed Bamboo `PA-DEMO-1` and failed Forgejo `#43` fetches failing job log tails, opens the pushing
chat on `dev01`, verifies the sanitized, nonce-fenced `<<<CI …>>>` prompt appears as a `user_prompt`
in the transcript, and verifies the in-chat failed CI banner), opening the pushing chat from the deep
link and phone `AgentStatusSheet`, stopped-host `unreachable` reporting (never "no builds"), and zero
leaked tokens, commit messages, Bamboo `triggerSentence`, Forgejo `title`/`event_payload`, or CI
failure log text across API responses, DOM, push payloads, and server/Hub logs.

`pnpm demo:docker` is the other odd one out: it needs no running server and no `PA_BASE`, because it
builds the image and starts its own container with a throwaway data root, HOME and git
workspace. It is where PA-64's acceptance criteria live — a host-owned file written by a
session, `git` inside the mount, the login-shell `PATH`, state surviving `docker restart`, the
extension example, and that the auth token is in no image layer.

**Rebuild then restart** before running a browser demo against a built server: the server
caches `index.html` at boot, so a fresh bundle on disk is not the one being served, and the
page loads blank with a 404 for the old asset.
