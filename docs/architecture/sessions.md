# Transports, backends and sessions

Detail moved out of `CLAUDE.md`, which holds the short core. "Above" and "below" may refer to a sibling doc.

### Transports — how the agent is presented

Chosen per session; both live behind one session abstraction in `sessions/manager.ts`
(`ManagedSession = PtySession | StructuredSession`).

- **`terminal`** (`sessions/pty-session.ts`) — node-pty → xterm.js. Byte-exact CLI
  fidelity, answered with keystrokes. Works for *any* agent, including ones this codebase
  knows nothing about. `terminal/classifier.ts` produces non-binding UI *hints* only; it
  must never answer a prompt.
- **`structured`** (`sessions/structured-session.ts`) — the Claude Agent SDK. The SDK's ~40
  message types are collapsed by `sessions/normalize.ts` into the 11-event union in
  `packages/protocol/src/agent-events.ts`, so SDK shapes never reach the browser. Adding
  agent-side features means work here *and* in the React renderer — that is the price of a
  native feel.

`normalize.ts` is a pure function and returns `[]` for unknown message types; that is where
SDK upgrades should land first.

**PocketAgent-handled ("local") slash commands on structured sessions (PA-232, PA-233, PA-234, PA-235, PA-236, PA-237).** Headless/RPC
modes omit or refuse many interactive CLI slash commands, while PocketAgent can answer them
directly (via browser UI such as `/artifact`, `/resume`, `/export`, `/add-dir`, or via a server-side
SDK/RPC call returning `command_output`). Shared descriptors, merge/dedupe rules (agent's own entry
wins its slot, labelled `source: 'pocketagent'`), the per-agent `'terminal-only'` table
(`availability` / `availabilityReason`), and `isNoContextSlashCommand` integration live in
`packages/protocol/src/local-commands.ts` and `note-context.ts`; concrete registries live in
`apps/web/src/agent/local-commands.ts` (`LocalCommandRegistry`, wired in `AgentPane`) and
`apps/server/src/sessions/local-commands.ts` (`ServerLocalCommandRegistry`, wired into
`EventBuffer.setEventTransform` via `SessionManager.wire`, `GET /api/agents/:id/commands`, and
`ws/index.ts`). Server-side local commands travel on the dedicated `local_command` WS frame
(`PROTOCOL_VERSION` 20) — and matching raw `prompt` frames are also intercepted in `ws/index.ts`
before `promptQueue.submit` — so local commands never queue behind a busy working tree, never
reach the model, and never produce a `user_prompt` event. For Claude Code (and every
`custom-claude:*` provider, PA-233), `apps/server/src/sessions/claude-local-commands.ts` and
`StructuredSession` back `/permissions` (SDK `setPermissionMode` + the shared `modes_available` /
`mode_changed` / `SetModeMessage` control and skip-permissions disclosure rules), `/status`
(`accountInfo()`, `getContextUsage()`), `/agents` (`supportedAgents()`), `/mcp` (`mcpServerStatus`,
`reconnectMcpServer`, `toggleMcpServer`), `/tasks` / `/bashes` (tracked background tasks +
`stopTask`), `/cost`, `/help`, `/reload-skills` (`reloadSkills()`), and `/reload-plugins`
(`reloadPlugins()`), while `AgentPane` backs `/resume` (conversation picker), `/export` (Markdown
transcript download), bare `/permissions` (mode picker), and `/add-dir` (workspace-root validation
via `POST /api/sessions/:id/validate-dir` + confirmation to restart with spawn-time
`Options.additionalDirectories`); interactive TUI-only commands (`/theme`, `/vim`, `/ide`,
`/terminal-setup`, …) live in `TERMINAL_ONLY_COMMANDS_BY_AGENT.claude`. For Codex (PA-234, re-mapped
against `codex app-server generate-json-schema --experimental` on `codex-cli` v0.174.0),
`CodexSession` maps `/plan` onto `collaborationMode/list` + `thread/settings/update` / `turn/start`
`collaborationMode` (also driving `modes_available` / `mode_changed` / `setMode` and degrading
`/plan` to `'terminal-only'` if an older app-server omits `plan`), `/init` onto Codex's standard
`AGENTS.md` prompt turn, `/experimental` (`experimentalFeature/list` & `enablement/set`), `/clean`
and `/ps clean|terminate` (`thread/backgroundTerminals/clean|terminate`), `/mcp reload`
(`config/mcpServer/reload`), `/memories` status (`memory/status`, `thread/memory/read`),
`/permissions <profile>` (`thread/settings/update`), per-skill picker entries from `skills/list`
(expanding to `$skill` mentions + `UserInput::Skill`), and per-file custom prompts from
`<codexHome>/prompts/*.md` (`apps/server/src/sessions/codex-prompts.ts`, server-side single-pass
`$1`..`$9`/`$ARGUMENTS`/`$NAME` expansion); `AgentPane` + `CODEX_BROWSER_LOCAL_COMMANDS` back
`/new`, `/resume` (Codex session picker), `/fork` (`thread/fork` via `POST /api/sessions`),
`/mention` (existing `@` file picker), and `/export`, while remaining composer-only commands
(`/vim`, `/theme`, `/keymap`, `/statusline`, `/exit`, …) live in
`TERMINAL_ONLY_COMMANDS_BY_AGENT.codex`. For OpenCode (PA-235, verified live against `opencode`
v2.4.4 and v2.0.29 OpenAPI specs plus mocked v1 fixtures), `apps/server/src/sessions/opencode-local-commands.ts`
and `OpencodeSession` surface built-ins omitted from `GET /command` (`GET /api/command` on v2) and
back them with OpenCode's version-appropriate HTTP routes — `/init` (`POST /session/:id/init` on v1;
`POST /api/session/:id/command` `{ name: 'init' }` on v2, which has no `/api/session/:id/init`),
`/compact` / `/summarize` (`POST /session/:id/summarize` on v1; `POST /api/session/:id/compact` on v2),
`/undo` (`POST /session/:id/revert` on v1; `POST /api/session/:id/revert/stage` on v2),
`/redo` (`POST /session/:id/unrevert` on v1; stepping forward or `DELETE /api/session/:id/revert` on v2),
`/share` (`POST /session/:id/share` on v1 with publication disclosure, and a clear unsupported notice
on v2 where no share route exists), and `/help` (merged list) — while `AgentPane` +
`OPENCODE_BROWSER_LOCAL_COMMANDS` back `/models` (model picker), `/sessions` (opencode session resume
picker), and `/share`'s publication-disclosure confirmation dialog. Custom commands from `GET /command`
keep routing through `POST /session/:id/command` (`POST /api/session/:id/command` on v2), `OpencodeSession.prompt()`
also guards built-ins defensively so `/undo` never reaches the model as chat text, and TUI-only commands
(`/themes`, `/editor`, `/connect`, `/details`, `/exit`) live in `TERMINAL_ONLY_COMMANDS_BY_AGENT.opencode`.
For pi (PA-236, verified live in isolated temp dirs against `pi` v1.8.0 RPC with no paid model turns),
`apps/server/src/sessions/pi-local-commands.ts` and `PiSession` expose RPC-backed built-ins omitted
from `get_commands` (which returns extension commands, prompt templates, and skills only): `/model`
(`set_model` + `AgentPane`'s existing model picker), `/thinking` (`get_available_thinking_levels` +
`set_thinking_level` + `get_state` readback so silent clamping on non-reasoning models is reported
honestly), `/compact` (`compact` with optional `customInstructions`), `/new` (starts a new PocketAgent
pi session in `AgentPane`; `new_session` RPC + `session_started` persistence on server/raw WS),
`/session` and `/stats` (`get_state` / `get_session_stats`), `/export` (`export_html` written into
`<cwd>/.pocketagent/attachments/` via `POST /api/sessions/:id/export` and downloaded via
`GET /api/sessions/:id/attachments/file` with `Content-Disposition: attachment`, `ARTIFACT_CSP`, and
symlink-safe containment), and `/copy` (last assistant text via `apps/web/src/agent/clipboard.ts` in
the browser, `get_last_assistant_text` RPC on server). `LocalCommandRegistry.tryIntercept` and
`PiSession.prompt()` also guard built-ins and `TERMINAL_ONLY_COMMANDS_BY_AGENT.pi` (`/settings`,
`/hotkeys`, `/theme`, `/login`, `/logout`, `/scoped-models`, `/tree`, `/reload`, `/changelog`, `/quit`)
defensively so none of them ever reach the model as plain text while `get_commands` entries (`/llama`,
`/mcp`, skills) continue routing through `prompt`. For Google Antigravity (`agy`, PA-237), `agy acp`
already pushes its prompt-level commands and skills via `available_commands_update`, while
`AGY_LOCAL_SLASH_COMMAND_DESCRIPTORS` + `AGY_BROWSER_LOCAL_COMMANDS` +
`apps/server/src/sessions/agy-local-commands.ts` surface PocketAgent's existing UI controls alongside
them with `source: 'pocketagent'` (ACP entries winning their slot on name collision): `/model`
(model picker or ACP `session/set_model`), `/mode` (mode picker or ACP `session/set_mode`, preserving
PA-184 auto-approval disclosure and sticky latch), `/resume` (agy session resume picker via
`api.listSessions()`), plus the cross-agent `/artifact` viewer already on the registry;
`TERMINAL_ONLY_COMMANDS_BY_AGENT.agy` remains empty because no agy TUI commands are verified
unreachable over ACP without an authenticated session.

**A transport is not a provider.** A *custom Claude provider*
(`agents/claude-provider.ts`, PA-19; user-managed since PA-28) is the *same* `claude` binary on
the *same* SDK path, with `ANTHROPIC_BASE_URL` and friends set by `buildCommand`'s `env` — the
swap happens below the CLI. That is what lets a conversation rate-limited on Anthropic be
continued on a third party: Claude Code derives its transcript path from the cwd rather than
from which API it talked to, so `resumeAgentSessionId` + `forkSession: false` appends the new
turns to the same `.jsonl`. It is the only cross-provider continuation the architecture can
offer, because `resumeAgentSessionId` is agent-namespaced everywhere else — hence
`usesClaudeTranscripts` in `packages/protocol/src/session.ts`, the single rule both sides read
(the server to decide who may resume a conversation, the browser to decide who to offer in the
"Continue as…" picker and which finished chats have a transcript to preview). A variant must
never gain a `structuredKind`: routing it to another engine silently breaks the shared
transcript, which is the only reason the feature exists. `AgentAdapter.staticModels` exists for
the same reason in reverse — the CLI reports *Anthropic's* catalog whatever the base URL is, so
for a variant its answer is actively wrong, and the declared list replaces it rather than
merging with it.

**Providers are rows, not env vars, and the registry is dynamic for exactly one thing** (PA-28).
There were two compiled-in variants (`claude-deepseek` / `claude-omniroute`) built from
`POCKETAGENT_DEEPSEEK_*` / `POCKETAGENT_OMNIROUTE_*` into a fully static `AgentRegistry`. They
are now rows in `custom_claude_providers`, created from Settings, and
`agents/custom-providers-store.ts` is what keeps the live registry in step: it hydrates every
row at construction and each mutation writes the row *and* calls
`AgentRegistry.registerCustomProvider` synchronously in the same request, so the very next
`GET /api/agents` reflects it — no restart, no cache-invalidation window. That is the whole
payoff of keeping the change inside `AgentAdapter`/`AgentRegistry` rather than inventing a
parallel UI path: the composer's model row, the "Continue as…" picker and the cron/webhook agent
selectors all pick a new provider up unmodified.

A provider occupies the reserved `custom-claude:` prefix in the *existing* agent id value space
(`CUSTOM_CLAUDE_PROVIDER_ID_PREFIX` and friends in `packages/protocol/src/session.ts`, the exact
`pocket:` pattern PA-10 established and for the same reason). That is what let
`usesClaudeTranscripts` stop being a hardcoded array — a user-created id is minted at runtime and
is not enumerable at compile time — while keeping every existing reader of `agent` unchanged.
`AgentRegistry.list` splices custom providers in immediately *after* `claude`, so PA-19's "read
together in the picker, never before stock claude" ordering survives a provider that arrives
long after boot.

The API key is the first encrypted-at-rest secret here (`crypto/secret-box.ts`, AES-256-GCM,
`base64(iv || tag || ciphertext)`). `POCKETAGENT_SETTINGS_ENC_KEY` unset **disables the feature
rather than failing the boot** — an existing deployment must not stop starting because it has
never generated a key — but set-but-invalid throws, since a typo would silently turn off a
feature the operator thinks they just enabled. There is no reveal route and no reveal action:
unlike a webhook's HMAC secret, which the *sender* must also hold, nothing outside this server
needs to read this key back, so editing a provider re-enters it or leaves the field blank to keep
the stored one. A row that cannot be decrypted is registered with a null key — listed, greyed
out, and logged — rather than skipped, so a rotated key is visible instead of looking like a
provider that vanished.

The old env vars are read exactly once, from raw `process.env` (deliberately *not* through the
`Config` schema — they are no longer configuration), by
`CustomClaudeProviderStore.migrateLegacyEnvProviders`: one row per configured legacy variant, then
a `legacy_claude_providers_migrated` settings flag so it never runs again. Flag-gated rather than
"the table is empty", the same discipline `workspaces_seeded` uses, so deleting the imported
provider does not resurrect it. With no encryption key the import is *deferred* and the flag is
**not** written — consuming the one-shot with nothing to encrypt with would mean it silently never
happens.

### Process backends — where the process lives

`backends/types.ts` defines `ProcessBackend`/`ProcessHandle`; everything above it (routes,
WebSocket, replay, persistence) is written against a handle.

- **`direct`** — child of this server. Dies with it.
- **`tmux`** — a tmux server on a private socket (`-L pocketagent -f /dev/null`) that
  outlives restarts; sessions are re-adopted on boot from `listRecoverable()`.

Structured sessions bypass backends entirely (the SDK owns the process). What is durable
there is the *conversation*, not the process.

### The two "take over existing work" paths

- `conversations/index.ts` — discovers Claude Code transcripts under
  `~/.claude/projects/<encoded-cwd>/<id>.jsonl`. The directory-name encoding
  (`/` → `-`) is **lossy and must never be inverted**: containment is decided by a
  forward-encoded prefix filter plus the `cwd` recorded *inside* the transcript. Resuming
  defaults to `forkSession: false` so continuing a conversation appends in-place without creating duplicate chats.
  Reading a transcript and resuming it into a session are deliberately separate: tapping a
  finished chat opens `ChatPreviewPage`, which reads history straight off disk via `GET
  /api/conversations/:id/history` — no session, no agent process. `POST /api/sessions` with
  `resumeAgentSessionId` only fires once a prompt is actually sent from there (same
  `setPendingPrompt` handoff `ComposerPage` and `AgentPage`'s own resume-after-finish use).
  Resuming eagerly on tap used to spawn a subprocess per idle look at old history, and made
  that chat's row read as live (see the home screen's merge rule below) before anyone had
  said anything to it.
  **Not every transcript is a conversation.** Any headless `claude -p <something>` files one,
  so `readTranscriptMeta` flags a transcript holding a local slash command with no reply and
  nothing a human typed (`localCommandOnly`) and `list()` skips it — *without* consuming the
  caller's limit, or a directory full of them answers `list(40)` with nothing while every real
  chat sits just past the window. This is the second half of a fix whose first half is
  `usage/probe-cwd.ts`: the rate-limit poller ran `claude -p "/usage"` every five minutes from
  `workspaceRoots[0] ?? process.cwd()`, so it filed 288 transcripts a day *inside a workspace*
  and the project tree grew a project named after that directory, full of chats titled
  `/usage`. The poller now probes from `fs.realpathSync(os.tmpdir())` (realpath'd so macOS
  `/var/folders/...` symlinks match `/private/var/folders/...`), which is outside every workspace
  root by construction. Anything else that shells out to an agent must pick its cwd the same way.
  `listRunningAgentCwds()` detects live `claude` processes outside PocketAgent (for the "something
  is running here" warning): on Linux via `/proc/<pid>/cmdline` + `/proc/<pid>/cwd`, on macOS
  (`darwin`) via `ps -axo pid=,comm=` + `lsof -a -d cwd -p <pids> -Fn` (argv-only, no shell), and
  on any other platform by logging an explicit warning once rather than silently returning `[]`
  (PA-126).
- `adopt/index.ts` — attaches to a pane on a *foreign* tmux socket. Off unless
  `POCKETAGENT_ADOPT_TMUX_SOCKET` is set. The browser only ever sends an opaque
  sha256-derived id; the server builds the argv. Adopted sessions always use the direct
  backend, because what we spawn is a tmux *client* and killing it must only ever detach.

### Wire protocol

`packages/protocol` is the single source of truth: Zod schemas for every HTTP body and
WebSocket frame, shared by both sides. Bump `PROTOCOL_VERSION` in `ws.ts` when frames
change; the client sends it as `?v=` and a version outside the server's range is rejected
at connect.

**The handshake tests a range, and the range is deliberately narrow** (PA-61). With one
lockstep-deployed backend, "the version I speak" and "the version I accept" were the same
number and an equality check was right; with a Hub fronting several independently-upgraded
backends, version skew is the *steady state*, so a lagging host has to be one unusable row
rather than a dead app. `SERVER_PROTOCOL_RANGE` (`[PROTOCOL_MIN_SUPPORTED, PROTOCOL_VERSION]`)
is what `/api/ws` enforces *and* what `/health` and `HostInfo.protocol` advertise — one
constant, because a client told it was compatible and then closed on anyway is worse than
one refused up front. `PROTOCOL_MIN_SUPPORTED` equals `PROTOCOL_VERSION` today, so the
handshake is exactly as strict as the equality check it replaced: **widening the floor is a
per-version decision, and the version history in `ws.ts` is the argument it has to beat** —
v10 through v15 exist *specifically* to force an old bundle to reconnect, because an unknown
enum value or discriminant fails the whole frame's Zod schema rather than being ignored. What
PA-61 delivers is the mechanism, not a wider window.

**The verdict is the client's, never the server's.** A host reports facts (`version`, a real
semver from the build; `protocol`, the range) and `negotiateProtocol`
(`packages/protocol/src/protocol-negotiation.ts`) decides — it lives in the protocol package
for the same reason `cron-expr.ts` does, since the server, the browser and the Hub's own host
list all need the same answer and a second copy guarantees the list eventually disagrees with
what the handshake does. It is a point-in-interval test rather than a range intersection
because a bundle speaks exactly one version and cannot choose to emit an older frame set on
request. `describeIncompatibility` is the one place the sentence is worded, and the three
reasons get genuinely different advice: a stale *bundle* is fixed by reloading, a stale *host*
by upgrading that machine, and an `unreachable` one by neither. `CLOSE_PROTOCOL_MISMATCH`
still stops reconnecting — retrying is "Reconnecting…" forever — but it now yields a
`FatalClose` carrying the `hostId`, and `fatalCloseMessage` only says "reload the page" for
the host that *served this bundle*: for any other host reloading re-fetches the same bundle
from the same origin and changes nothing.

`version` and `protocol` are independent on purpose. One is build identity, for humans and
version-drift detection; the other is the machine-checkable gate. A patch release must not
imply a protocol change, and conflating them is how "can this bundle talk to that host?"
becomes unanswerable again — which is what the hardcoded `VERSION = '0.1.0'` made it.
`resolveServerVersion` (`apps/server/src/version.ts`) reads `POCKETAGENT_BUILD_VERSION` →
`package.json` → `0.0.0-dev`, from raw `process.env` rather than through `Config` because an
operator does not *choose* their build number; a malformed stamp warns at boot rather than
failing it.

Output replay is byte-oriented with monotonic sequence numbers (`terminal/output-buffer.ts`,
and `terminal/event-buffer.ts` for structured events). Each stream also has an **epoch**:
seq numbers are only meaningful within one run, so a resume with a stale epoch forces a
truncated full replay rather than splicing a corrupt ANSI stream.

## Invariants

- **A protocol mismatch is a per-host state, never a global fatal.** One incompatible host
  must leave every other host, and everything already on screen, fully usable — so the
  incompatibility renders as a notice above the three home-screen categories (both layouts)
  plus a third `host-dot` state, never in place of the list. `FatalClose.hostId` is what makes
  that possible, and `ConversationWatchConnection` had to be fixed to honour it: it shipped
  with no `PROTOCOL_MISMATCH` branch at all and reconnected forever on a backoff, invisibly,
  because a chat preview draws no connection state.
- **Containment is decided with `fs.realpath` + `path.relative`, never a string prefix**
  (`workspaces/index.ts`). Resolve the whole path first, *then* test containment, or a
  symlink inside a root escapes it.
- **A session's cwd must still resolve inside a workspace folder** — but that list is now
  user-managed (`workspaces` table, seeded once from config) rather than fixed in the
  environment. Adding a folder via `POST /api/workspaces/add` is the moment access is
  granted, and it is logged. `GET /api/browse` is read-only and can see any directory the
  server's user can; that is a deliberate widening and the cost of picking any folder.
- **A third-party provider variant is disclosed, and is unattended only by explicit
  per-provider opt-in** (PA-19; the opt-in is PA-28). This is an override of the *attended-use*
  rule, not of the approval rule — `skipPermissions` is untouched by it, and a provider running
  a cron job still obeys whatever that job's own toggle says. A `custom-claude:` variant is the same binary with a different
  `ANTHROPIC_BASE_URL`, so nothing about *how* it runs is visible from the agent id alone —
  which makes two things load-bearing. `AgentAdapter.providerDisclosure` is surfaced through
  `SessionInfo.providerDisclosure` and rendered on **every visit**, following
  `skipPermissionsEnabled`'s "not just at the moment it was created" rule, and it names the
  provider *and its base URL* and says the cost figures are wrong (they are computed with
  Anthropic pricing; a trivial DeepSeek turn reports ~$0.26). And
  `AgentAdapter.requiresAttendedUse` makes `structuredAgentProblem` reject it for scheduled jobs
  and inbound webhooks — a structured transport is necessary but no longer sufficient there.
  PA-28 lifts that block for one provider at a time, through
  `custom_claude_providers.allow_unattended`, which flows straight into that same field: **off by
  default in the column, in the create request and in the editor**, warned about inline, and
  surfaced on the provider row rather than only at creation. So `routes/shared.ts` and
  `routes/cron.ts` need no branch for it — the per-provider decision arrives through the field
  they already check, which is the whole reason the toggle was shaped this way rather than as a
  global switch or a route exemption. A provider with it *off* is refused exactly as PA-19
  refused both variants; turning it on is a deliberate act with its own disclosure, and turning
  it back off re-tightens immediately with no restart.
  What that flag does **not** cover, and deliberately: the planner's `send_instruction`
  resuming a session that is *already* a variant (it passes `info.agent` through, so it
  continues a choice a human made attended, rather than selecting a provider on its own).
  Refusing there would strand a legitimately created variant session with no way to be
  continued by a tool that can continue every other kind.
  The API key is decrypted from the row and emitted as `ANTHROPIC_AUTH_TOKEN`; it is never
  returned by any route, in plaintext or ciphertext, and there is no reveal endpoint.
  `ANTHROPIC_API_KEY` is blanked rather than left alone, so an operator's own exported key
  cannot change how the variant behaves. Nothing that logs a provider mutation includes the key
  or the ciphertext — an audit line must not be one step away from recovering a credential.
- **A project is an added folder, or a directory inside one.** Chats in a directory outside
  every folder are not listed, so removing a folder actually removes it. Nothing is deleted;
  re-adding brings its chats back.
- **An `agy` session is one long-lived ACP process (`agy acp`), and a turn ending must never end it.**
  `AgySession` drives the CLI over its Agent Client Protocol stdio server (`agy acp --add-dir <cwd>`),
  speaking newline-delimited JSON-RPC 2.0 on one child process that outlives every turn (replacing
  the older `--input-format stream-json` headless print-mode driver in PA-181). Four properties are
  load-bearing:
  1. **Real approval gate (off by default) and honest disclosure:** `--dangerously-skip-permissions`
     is passed *only* when `spec.skipPermissions` is true (`agents/agy.ts` no longer sets
     `forcesSkipPermissions`). When off, `agy acp` sends server-initiated `session/request_permission`
     requests that park indefinitely in `AgySession.pending` until answered via `resolvePermission`
     — no timeout. Two upstream `agy` policies are enforced/disclosed in code rather than left
     silent:
     - `agy acp`'s `default` mode still honours `~/.gemini/antigravity-cli/settings.json` (and
       `session/set_mode(default)` does not override it). At spawn (and on respawn),
       `readAgySettingsAutoApprove` reads `settings.json` read-only and fails closed: any
       configured `toolPermission` other than known supervised values (`"request-review"`,
       `"strict"`, or unset) sets `bypassedBySettings` for honest disclosure
       (`skipPermissionsEnabled: true`, persisted `skip_permissions = 1`, and a startup warning
       naming the file and key) **without** adding `--dangerously-skip-permissions` to `agy`'s
       argv (preserving e.g. `proceed-in-sandbox` bounds). Persisted `sessions.skip_permissions`
       is **sticky** (PA-183): `AgySession.everBypassedBySettings` latches `true` and
       `SessionManager.persist()` uses `MAX(skip_permissions, ?)` so tightening `toolPermission`
       mid-session may clear the live badge on respawn without rewriting historical bypass to
       supervised.
     - Confirmed live against `agy acp` v1.5.14 (PA-183): both unset `toolPermission` and
       `"request-review"` (even with `"agentMode": ""`) auto-approve in-workspace file edits
       without sending `session/request_permission` (gating terminal commands and non-workspace
       file access), whereas `"strict"` gates in-workspace file edits and every other tool
       action (and ignores allow rules). `createAgyAdapter` therefore exposes a dynamic
       `approvalDisclosure` (separate from `providerDisclosure`, which stays reserved for
       third-party provider data-routing disclosures) via `resolveAgyApprovalDisclosure()`:
       present under default/`request-review`/non-supervised policies and `null` under `"strict"`.
     - **Known limitation (project configs & allowlists, PA-183):** `agy` CLI has no
       workspace-local `settings.json`; shared project configs live in
       `~/.gemini/config/projects/<id>.json` and were verified live not to override `agy acp`
       `toolPermission` as of `agy` v1.5.14. However, `agy`'s own fine-grained
       `permissions.allow` rules in `~/.gemini/antigravity-cli/settings.json` and Permission
       Grants can auto-approve matching commands or tools under `request-review` without
       PocketAgent seeing a `session/request_permission` prompt (`strict` ignores allow rules).
     - **Per-session agent mode (`session/set_mode`, PA-184):** `agy acp` advertises modes
       (`default`, `accept-edits`, `auto`, `plan`) on `session/new` / `session/resume` and
       switches them live via `session/set_mode` without respawning (`modes_available` /
       `mode_changed` events and `ClientMessage` `type: 'mode'`, protocol v18). Confirmed live
       against `agy acp` v1.5.14 across `mode × settings.json toolPermission`: `auto`
       auto-approves both file edits and terminal commands under unset/`"request-review"` (zero
       prompts); `accept-edits` overrides `"strict"` to auto-approve in-workspace edits; `plan`
       is read-only planning (still prompts on commands). Only `default` and `plan` are treated
       as non-escalating (`isAutoApprovingAgentMode` in `packages/protocol/src/agent-events.ts`
       fails closed on `accept-edits`, `auto`, and any unknown future mode). Entering an
       auto-approving mode sets `AgySession.autoApprovedByMode` (surfacing `agentMode` and
       `skipPermissionsEnabled: true` persistently on `SessionInfo` and the topbar disclosure
       badge) and latches sticky `everAutoApprovedByMode` into `sessions.skip_permissions = 1`
       (`MAX(skip_permissions, ?)`). Auto-approving modes are unreachable from MCP (omitted from
       MCP tool schemas; `POST /api/sessions` returns `403 mode_forbidden` when
       `request.mcpPrincipal` requests one) and refused by `RunExecutor` for unattended triggers
       unless `spec.skipPermissions` is already true.
     - `--dangerously-skip-permissions` is spawn-time only so `applyGlobalSkipPermissions` is a
       no-op (same posture as terminal sessions).
  2. **Background tasks survive turns, defer `turn_complete`, and keep `busy` honest across
     reactive wakeups:** `agy acp` resolves `session/prompt` with `end_turn` while a background
     task (`run_command`, `schedule`, `invoke_subagent`, `run_workflow`) is still running, keeps
     the task alive because the process stays up, and pushes reactive `session/update`
     notifications asynchronously when it finishes. `AgySession` tracks in-flight tool calls
     (`inFlightToolCalls`, storing `kind`, `name`, and `title`, retaining only genuinely
     background-capable calls — `run_command`, `schedule`, `invoke_subagent`, `run_workflow`, or
     unnamed non-MCP `execute` calls — across `end_turn` while pruning synchronous calls including
     `read`/`edit`/`search` and synchronous `call_mcp_tool` / `MCP Tool …` calls even when ACP
     classifies them under `kind: "execute"`, as well as pruning any non-background-capable entries
     restored on idle reattach and clearing all entries on turn error/retry so stale ids cannot
     strand `busy`; found on prod session `tTWdjQUTXMvX`, 2026-12-31, where an `MCP Tool swipe`
     call without a terminal `tool_call_update` survived `end_turn` and held the PA-442 epic
     orchestrator). When background-capable tool
     calls remain at `end_turn`, `AgySession` **defers `turn_complete`** (`pendingTurnComplete`)
     instead of emitting it early (so `RunExecutor` does not settle a webhook/cron run while
     background work is still running) and drives an explicit reactive state machine
     (`awaiting_background` → `awaiting_llm` → `running_tool` / `settling` → `idle`). After a
     background or reactive tool completes, `AgySession` stays `busy` in `awaiting_llm` across
     multi-second silent LLM thinking gaps (with a 120s total-silence safety watchdog, reset on
     any update and never armed while a tool or approval is active) rather than using a short
     500ms idle timer — settling only after `usage_update` (emitted at the end of every `agy acp`
     LLM step, 2–15ms before any follow-up `tool_call`, with a 750ms confirmation window and a
     2.5s `agent_message_chunk` fallback for older binaries). Only when reactive work genuinely
     settles does `AgySession` emit the deferred `turn_complete` and flip `busy` `true -> false`
     (`'idle'`), which `SessionManager` maps to `notifyTreeIdle` so `RunQueue` wakes the next
     waiter only after the checkout is actually free. `POST /api/admin/restart` drain
     (`midTurnSessions`) sees the session as busy while background/reactive work runs, and
     `interrupt()` cancels reactive work and parked permissions (emitting `permission_resolved`
     and the deferred `turn_complete` as `cancelled`).
     - **A quiet window is not proof the reactive turn is over; agy's own state is asked first.**
       Found on prod session `nL1vy9VTsPJP` (2026-11-30): a background task finished *while a step
       was still generating*. agy sent the completion, flushed that stale step's text and
       `usage_update`, and only then started the step that reacts, which took longer than 750 ms to
       emit anything. The deferred `turn_complete` fired in that silence, PA-188's delivery settled,
       and the queued PA-190 run was granted the same worktree, so two agents were editing one
       checkout. `sessions/agy-wake-state.ts` therefore reads agy's
       `brain/<conversation>/.system_generated/` before settling: an unread wake in `messages/`
       (absent from `read.json`) or a last `logs/transcript.jsonl` record after which agy must run
       another step (`USER_INPUT`, `SYSTEM_MESSAGE`, `GENERIC`, or a `PLANNER_RESPONSE` with
       `tool_calls`) keeps the session busy, re-asked every 500 ms and bounded by the 120 s watchdog.
       The mailbox is also checked when `session/prompt` resolves with nothing in flight.
       Measured on v1.5.14 and v1.5.20. A missing file or an unknown record type answers "not owed",
       so a future agy layout regresses to the timing rule rather than stranding `busy`.
     - **Known limitation & decision (long-running background commands, PA-183):** A dev server or
       file watcher started in the background never finishes, so it intentionally keeps `busy`
       true (blocking `RunQueue` on that working tree and `POST /api/admin/restart` until `force`)
       — we never add a timeout that releases an active checkout. Instead, `AgySession.backgroundCommands`
       surfaces the in-flight `execute` command title(s) on `SessionInfo.backgroundCommands` (shown
       on `AgentPage` with a direct Interrupt button) and on `DrainBlocker.detail`, so a human can
       see what is holding the session and interrupt it knowingly.
  2a. **agy's `ask_question` becomes the same question card as Claude's `AskUserQuestion`.**
     Measured against agy acp 1.5.20, with and without `--dangerously-skip-permissions`, and with
     elicitation advertised, ACP has no interactive channel for it. The call is left `pending`, the
     questions are streamed as plain text (`\n<question>\n- [n] <option>\n`…), and `session/prompt`
     ends `end_turn`. The **next prompt is the answer**: agy marks the call completed and carries
     on. Seen on prod as a session asking in plain text (`HZipfqGGd73f`, 2026-11-30).
     - `AgySession.raiseQuestion` raises a `permission_request` with `questions` (and no RPC id),
       right after the call's `tool_use`. The existing card, the amber status dot, the push and
       MCP's `awaiting_approval` all follow with no web or protocol change.
     - agy's own text echo is matched exactly (`renderAgyQuestionEcho`) and hidden. Anything that
       does not match is shown.
     - The session stays busy and holds its tree while it waits, with no timeout, like any approval.
       The turn's `turn_complete` is held, so a webhook or cron run does not settle on a question
       nobody answered.
     - The card's answer is sent as the next prompt (`Question\n→ Answer`, visible in the
       transcript as the person's message). A message typed into the chat answers it just the same.
       Either way the held `turn_complete` is dropped, because the answer's turn continues the asking
       one. Interrupt, exit or a respawn release it.
     - An input shape other than the measured one raises no card and leaves agy's text visible.

     Asserted in `agy-session.test.ts` (`ASK_QUESTION` in `fake-agy.mjs` replays the real frames).
  3. **Bounded handshake and no leaked children:** `initialize` and `session/new` / `session/resume`
     are bounded by `handshakeTimeoutMs` (default 15s), and any failed or timed-out handshake
     immediately kills the spawned child process.
  4. **Live session API & workspace binding:** `session/new` / `session/resume` provide the
     conversation UUID (matching `~/.gemini/antigravity-cli/brain/<id>/`), model catalog, and
     mode catalog; `available_commands_update` advertises slash commands; `session/set_model` and
     `session/set_mode` switch models and modes live without respawning (re-applied on respawn);
     `_meta.antigravity.systemPrompt.append` delivers PA-84's spoken-summary instruction on
     `session/new` / `session/resume` instead of prompt text (PA-185, toggled between turns on the
     same process via `session/resume` for OFF → ON and `session/close` + `session/resume` for
     ON → OFF only when `inFlightToolCalls.size === 0`);
     `session_info_update` pushes AI-generated titles live (also persisted to
     `annotations/<id>.pbtxt` and `conversation_summaries.db`); `usage_update` emits generic
     `context_usage` (`{ usedTokens, contextWindow }`) for the live context-window meter;
     `session/prompt` returns per-turn token usage directly; and `--add-dir <cwd>` binds agy to
     the session's directory. Conversation listing and `/history` remain file-based in
     `AgyTranscriptStore` (PA-184 No-Go on `session/list` / `session/load`: `session/list` ignores
     `{ cwd }`, takes ~835–940 ms cold, and returns raw truncated first prompts, while
     `session/load` would require a long-lived daemon to avoid spawning on `GET`).
     Asserted in `apps/server/tests/agy-session.test.ts` and `apps/server/tests/sessions.test.ts`
     against a long-lived fake ACP stdio server fixture.
- **A Claude session is busy while its background work lives, and through the turns it starts by
  itself** (`sessions/structured-session.ts`). Found on prod session `oow6hmdO4i2_` (2026-11-30):
  the Agents view and the status dot said "done" while background sub-agents ran. `busy` used to
  be set only by `prompt()` and cleared by any `turn_complete`. But a turn can end with
  `run_in_background` work still live, and when that work finishes Claude wakes *itself* to deliver
  its `<task-notification>`, with no prompt from us, so that whole turn ran with `busy` false.
  Measured against CLI 2.1.328:
  - `session_state_changed: idle` is **not** enough. It fires while a background Bash is still
    running.
  - So `busy` is `turnActive || liveBackgroundTasks || wake grace`. `liveBackgroundTasks` replaces
    its set on each `background_tasks_changed`, the SDK's level signal.
  - A turn nobody prompted is marked active by `session_state_changed: running`, which is emitted
    only with `CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS=1` (set in the SDK `env`). On a CLI without
    it, the turn's first assistant output marks it instead.
  - When the last task ends with no turn running, a `WAKE_GRACE_MS` (10 s) window holds the tree:
    the wake comes about 80 ms later. A wake that never comes settles at the bound rather than
    stranding `busy`.
  - `turn_complete` is **held** while background work lives. `RunExecutor` settles a run on the
    first one, and the UI would show the turn as finished. It is emitted once, when the session
    goes idle (also on exit or `terminate`), and `'idle'` is emitted then so the run queue wakes.
  - Live tasks are `backgroundCommands`, the field agy uses, so the session page and the drain
    blockers name them.
  - With no turn running, Interrupt stops them (`Query.stopTask`). The PA-183 decision carries
    over: a dev server left running in the background keeps the tree busy by design.

  Asserted in `apps/server/tests/structured-session-background.test.ts`, which replays the recorded
  message timeline.
- **`cols`/`rows` are `nonnegative()`, not `positive()`** — a structured session has no
  character grid and reports 0. Requiring a positive value silently invalidated every
  `attached` frame for structured sessions.
- **tmux format strings use `|` as the separator, parsed right-to-left.** A literal tab is
  not passed through a tmux format unchanged; every line collapsed into one field and the
  poller concluded that all sessions had vanished. Session names may contain `|`, hence
  right-to-left.
- **Adopted panes are not resized** unless the user explicitly opts in — tmux sizes a window
  to its most recent client, so a phone would shrink someone's desktop.
- **Terminal I/O is never logged or persisted.** SQLite holds session metadata only; buffers
  are in-memory.
- **Read-only session Git Diff (`GET /api/sessions/:id/diff`, PA-362).** `apps/server/src/sessions/diff.ts`
  exposes the shared `readSessionGitDiff` helper used by both the MCP `get_session_diff` tool and
  `GET /api/sessions/:id/diff` (optional `?maxChars=` integer clamped to `500..200_000`, default
  `40_000`; `packages/protocol/src/session.ts` defines `SessionDiffResponse` and `SessionDiffFile`).
  Every call re-validates `info.cwd` against `workspaces.resolveWorkspacePath` (refusing removed or
  escaped workspaces with `403`, missing sessions with `404`, and non-git directories with `422`),
  invokes `execSafeGit` for `status --porcelain=v1 --branch` and `diff HEAD --no-color --no-ext-diff --no-textconv`
  (falling back to `git diff --cached` on unborn `HEAD`), returns `Cache-Control: no-store`, and
  enforces browser cookie or bound Hub `pah_` session auth only via `refuseDisallowedPrincipal`
  (refusing external bearer tokens and in-process MCP principals on the REST route; transparently
  proxied by the Hub under `/h/<hostId>/api/sessions/:id/diff`).
- **`POCKETAGENT_*` is stripped from every child environment** (`sessions/env.ts`) so the
  master token cannot leak into an agent.
