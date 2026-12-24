# Restarts, durable turns and the session holder

Detail moved out of `CLAUDE.md`, which holds the short core. "Above" and "below" may refer to a sibling doc.

### Version drift and drain-then-exit restart (PA-69)

The safe shape of "the frontend can upgrade the backend": **the frontend detects and reports,
a supervisor applies.** The server never downloads or replaces its own code, and no request can
name what to install — `RestartRequest` carries one boolean and `admin-restart.test.ts` asserts
the schema has no other key, because a server that could be told which image to run would turn
"restart this host" into a grant strictly larger than the terminal access this app already
hands out, and one that survives every later revocation.

**The exit status is deliberately non-zero, and that is the load-bearing detail.** The ticket
assumed `Restart=always`; this repo's README recommends `Restart=on-failure` (systemd),
`restart: unless-stopped` (Docker), and `KeepAlive` with `SuccessfulExit=false` (macOS
`launchd`), under which a clean `exit(0)` is a *successful* exit that the supervisor ignores —
so `POST /api/admin/restart` would have been a remote off switch on every deployment following
our own documentation. `RESTART_EXIT_CODE` is 75 (`EX_TEMPFAIL`, beside the 78 `EX_CONFIG`
already used for a bad config), which restarts under every supervisor policy that restarts at
all. The cost is one misleading "failed" line in the journal, so the drain logs why first.

`AdminService` (`admin/index.ts`) decides; `server.ts` acts. The split exists because
`buildApp` is what every test calls, so a `process.exit` reachable from it would kill the
runner: the *act* is a hook installed after construction (`setRestartHook`), the same
after-construction wiring `PlannerChatService.attachRunServices` uses. No hook means the route
answers 501 rather than pretending — a server that drains into no supervisor stays down until
somebody reaches the machine, which is the one failure here an operator cannot undo remotely.
The hook waits `RESPONSE_FLUSH_GRACE_MS` before closing, because `app.close()` tears down the
HTTP server and a 202 written after that reaches nobody.

**Occupancy is asked of two sources, because only one of them is a session.**
`SessionManager.midTurnSessions` shares its predicate — now the module-level `isMidTurn` — with
`busyTreeRoots`, so a drain and the run queue cannot disagree about what "busy" means; a drain
that was stricter would refuse forever, and one that was laxer would exit cleanly mid-turn.
`PlannerChatService.inFlightTurns` is the other, and it closes a real gap: a Pocket Agent turn
has no session, no cwd and no worktree (exactly why `RunQueue` never keys on one), so a check
consulting only the session manager would report "nothing in the way" and then destroy a live
webhook- or Telegram-driven turn with nobody watching. Its `activeTurns` map is a *count*
incremented past the synchronous preconditions and released in a `finally`; over-counting
refuses a clean restart, which `force` escapes, while under-counting silently kills work, so
the error direction is chosen. A turn parked on an approval blocks too, from `pendingTurns` —
sharper than for a session, since that map is in-memory only, so restarting does not pause the
turn and let someone answer later, it destroys the approval outright.

What is deliberately **not** a blocker, each because the work is in no danger: a queued webhook
delivery (`queued_spec_json`) and a queued human prompt (`session_prompt_queue`) are persisted
and left alone by the boot sweeps, so counting them would refuse a restart to protect work that
resumes anyway; and a terminal session, which has no end-of-turn signal, so an idle shell would
otherwise block every restart forever.

`GET /api/admin/drain-state` exists because the POST cannot be used to *look*: on a host with
nothing running, asking what is blocking would restart the server. The 409 carries `blockers`
for a `curl` caller, while the browser re-reads drain-state, since `ApiError` deliberately
carries only a code and a message.

**Drift is advisory; protocol incompatibility is blocking; they must stay distinguishable.**
`version-drift.ts` lives in the protocol package beside `protocol-negotiation.ts` and for the
identical reason — the browser's host list and `apps/hub`'s own will both draw this badge, and
a second copy of semver comparison is a second set of prerelease edge cases. `hostVersionStatus`
is the single place their precedence is decided (incompatible wins), because an unusable host
has a problem an "update available" badge would bury. Build metadata is ignored per semver §11,
which matters concretely: CI stamps a git sha there, so two hosts on one release must not read
as drifting. `0.0.0-dev` sorts below every real release by construction, which is why
`resolveServerVersion` chose it.

"Latest known release" has two sources: `HubHostListResponse.latestRelease` when a Hub reports
one, else `latestKnownVersion` over the hosts in the list — *evidence*, not authority, so a
standalone install and a uniformly-stale fleet both report no drift. That is honest, and the
alternative is this app querying a release feed on the internet. `withVersionDrift` fills
`HostRecord.drift` in a second pass, because drift is a property of the list and
`hostRecordFor` sees one host.

### Durable turns and persistent subagent state (PA-199)

In-flight structured coding sessions (`SessionManager` / `StructuredLikeSession`) and Pocket
Agent turns (`PlannerChatService`) — along with subagent watches (`planner_subagent_watches`),
the subagent mailbox (`planner_mailbox`), and `check_back_in` timers (`planner_timers`) — are
recorded durably in SQLite (`active_turns`) so a server restart or crash automatically
re-activates interrupted work rather than leaving unattended webhook, cron, MCP, subagent,
Telegram, or interactive turns stranded until a human notices.

- **Graceful shutdown parity:** `app.ts`'s `onClose` stops non-turn background services first
  (including `await notesSync.stop()`), runs the synchronous shutdown cut-off (`plannerChats.beginShutdown(...)`,
  `sessions.beginShutdown(...)` — snapshotting live mid-turn sessions and flushing background-command
  names — plus `cron.beginShutdown()` and `webhooks.beginShutdown()` to block new triggers while
  keeping existing watchers attached), then runs `await browsers.shutdown()`, then detaches remaining
  watchers (`cron.stop(...)`, `webhooks.stop(...)`), and finally runs
  `await Promise.all([plannerChats.shutdown(), sessions.shutdown()])`. That order preserves both
  PA-178 (Chromium closes cleanly before the session manager) and durable-turn integrity: a turn
  snapshotted at the cutoff that completes cleanly **without error** before `terminate()` / abort
  leaves the preserved set (`shutdownInterruptedIds` / `shutdownPreservedChats`) and settles normally
  (reply persisted, `active_turns` deleted, trigger settled once), while turns that error as Chromium
  closes or remain active when `terminate()` / abort runs stay preserved with `active_turns` intact
  and `status = 'interrupted'` (identical to `SIGKILL`).
- **In-place session reuse (`SessionManager.reactivate(row)`):** Re-activating a structured coding
  session re-creates the live process **in place under its existing `sessions.id`** (same
  `resumeAgentSessionId`, `forkSession: false`, re-validated `cwd` through containment, restored
  agent/model/effort/caller-explicit `skipPermissions`/agy mode/`plannerChatId`/Fleet MCP, and a
  brand-new `epoch` so attached clients get a clean full replay via `onSessionReactivated` in
  `ws/index.ts`). Before spawning, `SessionManager` refuses if any live structured session already
  holds the same `sessions.id` or `agent_session_id` (`409 session_running`, checked before and
  after async `resolveWorkspacePath`, ignoring `forkSession: true` siblings whose new transcript
  belongs to a separate conversation — R9-N2 — so two agents can never write one transcript and
  edit one checkout), resets every per-process cache for that id
  (`busySince`, `lastTurnEndedAt`, `pendingPermissions` and approval timers, `attachCounts`,
  `voiceModeSessions`/TTS, output/event buffers, and any stale `RunQueue` grant via `releaseById`),
  then flips `interrupted` back to `running`. Because the session id never changes, `webhook_deliveries`,
  `webhook_issue_sessions`, `cron_runs`, `session_prompt_queue`, `mcp_owned_work`, MCP waiters,
  subagent maps, push links, open tabs, and PA-198/PA-200 ledgers continue working with no
  re-pointing indirection. Once a webhook/cron turn completes, `SessionManager` clears its trigger
  IDs from `lastTurnContext` and webhook/cron reattach & settlement refuse to overwrite already-
  settled rows.
- **Prompt-delivery split & boot-gate-first order (PA-199 Round 7 revised C1–C3, R7-4 – R7-5, Round 8 S1 / R8-N1 / R8-N2):**
  - **Human prompts reach a session through the queue; machine prompts go direct, and while a
    session is resuming they refuse or stay a queued delivery; neither ever bypasses the boot
    gate.**
    - *Human/interactive prompts* (WS `prompt`, web UI, MCP `send_prompt`) always flow through
      `PromptQueueService.submit(...)` (or `submitForResumingSession(...)` while resuming).
      `PromptQueueService` rejects machine origins (`'webhook' | 'cron' | 'subagent'`) at both
      compile time and runtime, and `markSessionReactivationFailed` asserts only human/MCP-origin
      rows exist in `session_prompt_queue`. When `submit()` hits a full queue while the target
      session is resuming, it returns `{ queued: false, sent: false, full: true }` so both WS
      (`bad_message`) and MCP (`queue_full`) report queue-full rather than misreporting "session not
      running" / `session_ended` (R8-N1).
    - *Machine prompts* (`planner/tools.ts` `send_instruction` / `start_subagent_session`, and
      `runs/executor.ts` `followUp` for webhook `per-issue` follow-ups) **never enter
      `session_prompt_queue`**. When the session is **not resuming**, they go direct (exact
      pre-PA-199 behaviour: `directoryPolicy: 'allow'`, `skip-queue` label, and live steering work
      immediately). When the session **is resuming** (boot gate, `reactivate()`'s spawn window, or
      sibling session rows sharing `agent_session_id`), `send_instruction` refuses cleanly
      (*"Session `<id>` is resuming after a server restart; try again shortly (check_back_in)."*)
      without tracking or recording an action, and webhook `per-issue` follow-ups park in
      `webhook_deliveries` (`status: 'queued'`, `queued_spec_json`, keyed on the resuming session's
      working tree) so they survive restarts with full provenance.
    - *Structural AST enforcement (C3):* `apps/server/tests/prompt-chokepoint.test.ts` walks the
      TypeScript AST with `TypeChecker` (catching `.prompt()`, `prompt?.()`, `['prompt']()`,
      `.call/.apply/.bind`, aliasing, and destructuring) and enforces the 5 documented allowlisted
      callers (`sessions/prompt-queue.ts`, `runs/durable-turns.ts`, `runs/executor.ts`
      `start()`/`followUp()`, `planner/tools.ts` `send_instruction`/`start_subagent_session`, and
      `sessions/agy-session.ts` `resolvePermission`).
  - **Every entry point checks the boot gate BEFORE checking for a live session (C2):**
    During `SessionManager.reactivate()`'s boot spawn window (until the resume prompt is delivered),
    `sessions.get(id)` already exists in `sessions.live` before the resume prompt is sent. Every
    entry point (WS `attach`/`prompt`/`interrupt`/`signal` including sibling tabs, MCP
    `sendPrompt`/`interruptSession`/`waitForTurn`, `SessionManager.terminate`, `send_instruction`,
    webhook `per-issue`, and `PromptQueueService.submit`) checks `DurableTurnsService`'s boot gate
    first.
  - **Turn-completion ordering & `pendingTurnContext` hygiene (R7-4 / R7-5 / R8-N2 / R9-3 / R9-4):**
    `SessionManager.setPendingTurnContext` and `PromptQueueService.sendNow` consult each structured
    backend's `startsNewTurnOnPrompt()` predicate (false while an active prompt turn or parked
    `ask_question` is running; true when idle OR when a Claude `StructuredSession` / `AgySession`
    is kept `busy` solely by background work or wake-grace), and `clearCompletedSessionTurn` deletes
    any leftover `pendingTurnContext` so later self-woken turns never inherit stale provenance. When
    a Claude `StructuredSession` or `AgySession` kept `busy` solely by background tasks or
    wake-grace receives `prompt()`, it starts a new turn without a `busy: false -> true` transition
    and emits `turn_started`, allowing `SessionManager` to consume `pendingTurnContext` — or fall
    back to `defaultTurnContext(session)` with trigger IDs cleared when unstamped (R9-4) — and
    update `active_turns` + `lastTurnContext` with the new turn's origin and cleared trigger IDs
    (R8-N2 / R9-3). Both `session.on('idle')` and `SessionManager.onTurnComplete` defer
    `notifyTreeIdle` via a coalesced `queueMicrotask` (`scheduleTreeIdle`) so every `'event'`
    listener on `session` (WS tabs, MCP `wait_for_turn`, `RunExecutor.watch`, `SubagentSupervisor`)
    processes Turn N's `turn_complete` strictly before `RunQueue.pump()` delivers Turn N+1; and
    `SubagentSupervisor` guards async completion with a monotonic `watchGeneration`.
- **Boot gate ("resuming", not racing), boot-reservation invariant, and every-entry-point rule:** At
  `prepareBoot()`, every coding session and Pocket Agent chat with a resumable `active_turns` row
  enters a **resuming** state (`SessionInfo.resuming` / `resumingReason`, `ChatSummary.resuming` /
  `resumingReason`) that ends only when its resume turn is actually under way (resume prompt
  delivered directly -> session busy, or `sendMessage` past `beginTurn` -> chat busy), or through
  `failReactivation`. **Invariant: every entry point into a session or Pocket Agent chat consults
  the boot gate** (`DurableTurnsService.isResuming(kind, id)` — which for `'session'` matches the
  resuming `sessions.id`, its `agent_session_id`, and any sibling session row sharing that
  `agent_session_id`).
  - *Coding session:* its working tree gets a **boot reservation** (`reservedTreeRoots()`) from boot
    start until the coordinator delivers its resume prompt **directly** (`session.prompt(...)`,
    **never** as a `session_prompt_queue` row — so a person cannot cancel it, it cannot deadlock in
    `RunQueue`, and it cannot survive a second restart as a stray human prompt). Prompts a person
    sends to a resuming session are ordinary queued prompts (`session_prompt_queue` rows) for that
    same id: visible with `waitingForResume: true`, positioned, cancellable, refusing `force` while
    resuming, and delivered after the resume turn under `origin: 'human'`. Once the resume turn
    starts, `PromptQueueService.submit` still queues any new prompt behind earlier
    `session_prompt_queue` rows for that session (strict order: `resume, P1, P2`), `deliver()`
    re-keys any stale-tree prompt onto the reservation's tree root instead of dropping it, and
    `notifyReactivated` fires only **after** removing the session from `resumingSessions` so live WS
    tabs never stay stuck on `"waiting for session to resume"`. If two interrupted sessions share a
    tree, each receives its resume prompt directly — restoring pre-restart occupancy without
    deadlock. **Invariant: a boot reservation only ever restores pre-restart occupancy; it is not a
    second override of tree occupancy.**
  - *No duplicate sessions on a resuming or live conversation:* `SessionManager.create` refuses
    `resumeAgentSessionId` (`409 session_resuming`) whenever that conversation is in the boot gate,
    and refuses non-fork (`forkSession !== true`) resumes (`409 session_running`, naming the live
    session) whenever any live non-fork structured session already holds that conversation (R9-1 /
    R9-N2); `SessionManager.reactivate` enforces the same live-holder check (`409 session_running`,
    ignoring `forkSession: true` siblings); `McpWorkService.sendPrompt` and WS `prompt` queue onto
    the resuming id across siblings, `send_instruction` (`planner/tools.ts`) refuses cleanly with
    `check_back_in` (no tracking, no queue row), and webhook `per-issue` follow-ups park in
    `webhook_deliveries` (`status: 'queued'`); `POST /api/chats/remove`, `clear-finished`,
    `projects/hide`, and worktree deletion treat resuming sessions as active;
    `ProjectService.representativeSessions` prefers the resuming row; and `ProjectList` opens
    resuming Claude chats directly in `AgentPane` rather than `ChatPreview`.
  - *Pocket Agent chat & Gemini Live:* a resuming chat **is busy** (`isBusy(chatId) === true`)
    during the boot gate. Web chat and Telegram queue follow-up messages behind the resume turn via
    `planner_prompt_queue` (PA-122), unattended triggers get 409, Gemini Live token mint / tool
    calls / transcript writes return 409 `busy` (`busyWithPlannerLoop`), and boot re-activation
    defers while `isLiveActive(chatId)` and wakes on `endLive`. A `check_back_in` timer firing
    during the boot gate (`!hasLiveTurn`) lands in `planner_mailbox` (matching overdue-at-boot
    timers) rather than being dropped.
  - *Always escapable:* stopping or interrupting a resuming coding session (`DELETE /api/sessions/:id`,
    WS `interrupt`/`signal` including sibling tabs, MCP `interrupt_session`/`stop_session`) or
    Pocket Agent chat (`POST /api/planner/chats/:id/interrupt`, chat deletion/clear — passing
    `{ drain: false }` so `failReactivation` never starts a stray queued/mailbox turn right before
    removal or history clear) routes through `DurableTurnsService.cancelResuming` ->
    `failReactivation(row, reason)` (which also tears down any spawning child process from
    `reactivate()`'s spawn window).
  - *Attach at start, not before:* trigger watchers (`webhooks`, `cron`), subagent trackers
    (`SubagentSupervisor`), and the Telegram reply relay (`TelegramBridge.reattachRelayForChat`)
    attach only in the same synchronous step that starts the resume turn — never while a subject is
    still waiting in the boot gate.
  - *MCP & Hub remote waiters:* `McpWorkService.waitForTurn` and `waitForPocketTurn` (and therefore
    the Hub remote waiter) report `state: 'queued'` (`"resuming after a server restart"`) while a
    session or chat is in the boot gate, never `'ended'`, and exclude persisted `failed_reason`
    queue rows from pending work so `wait_for_turn` after a failed boot re-activation reports
    `state: 'ended'` with the failure reason instead of polling `'queued'` forever.
- **Full session restoration, unattended checks, and failed re-activation invariant:** Resumed
  coding sessions restore `agent`, `model`, `effort` (`effort_set`), `mode`, `plannerChatId`,
  `explicit_skip_permissions` (strictly the caller's creation-time `input.skipPermissions` opt-in —
  never `globalSkipPermissions`, `adapter.forcesSkipPermissions`, or `agy`'s sticky
  `skip_permissions` disclosure — so turning off `globalSkipPermissions` before a restart resumes
  supervised and `agy` is never escalated to `--dangerously-skip-permissions`), and
  `attach_fleet_mcp` (emitting a `warn` notice if Fleet MCP is unavailable at boot). Unattended
  trigger origins (`webhook`, `cron`, `mcp`) re-check `structuredAgentProblem` and
  `unattendedPlannerModelProblem` against the exact model candidate `resolveModelId` chooses
  (pinning `modelId` only for gated origins so non-gated `human`/`telegram`/`subagent` chats pick up
  model switches made during spacing). Resumed Pocket Agent turns preserve `is_wake` and
  `preserveStartedAt`. **Invariant: a failed re-activation loses nothing silently and reports
  once.** Every boot refusal, user cancellation, and throw for both kinds routes through a single
  idempotent `failReactivation(row, reason)` path (with `pump()` wrapping each item in `try/catch`):
  - *Queued human prompts preserved (server-side "Continue in chat", no in-place manual re-activation — Round 8 S1 / Round 9 R9-1 & R9-2):*
    `PromptQueueService.markSessionReactivationFailed(sessionId, reason)` persists `failed_reason`
    directly onto `session_prompt_queue` (never inferred from `sessions.status === 'error'`) and
    forgets the prompt from `RunQueue` (so the working tree is freed immediately) **without
    deleting its `session_prompt_queue` row** — it remains persisted and visible (`forSession`,
    `queuedByTree`, WS `prompt_queued` with `failedReason` and kept `text`) with explicit
    **"Continue in chat"** and **"Cancel"** actions. There is **no in-place manual re-activation**
    (WS `queued_prompt` `action: 'force'` is refused on failed rows): **"Continue in chat"** runs
    server-side via `POST /api/sessions/:id/queued-prompts/:promptId/continue` (single-flight per
    prompt, boot-gate-checked): if a live non-fork session already holds the conversation, it routes
    the kept prompt directly to that live holder (never spawning a second session); otherwise it
    creates a continuation session via `sessions.create` (`resumeAgentSessionId`, `forkSession:
    false`, workspace containment validated). `PromptQueueService.handoffKeptPrompt` atomically
    re-keys the row onto the target session (`failed_reason = NULL`), enqueues it into `RunQueue`,
    and pumps immediately — the row **remains durably persisted in SQLite until delivery is
    confirmed** (`sendNow` returns `true`), so a reload, closed tab, or unmounted client never loses
    the message.
  - *Open tabs told & cleaned up:* `onSessionGateEnded` pushes `{ type: 'status', sessionId, status, session }`
    (clearing `resuming`) to attached WS tabs and removes their boot-reactivation listener so panes
    immediately leave `"Resuming…"`.
  - *Parent told once:* `prepareBoot` passes deferred-failure ids into `restoreWatchesAtBoot` so
    failed-at-boot workers are not flushed as stale `"exited"`, `reactivateSession`'s catch untracks
    the subagent before calling `sessions.terminate()`, and `SubagentSupervisor` guards against
    duplicate parent delivery (`deliveredToParentKeys`).
  - *Pre-spawn attempt accounting:* `active_turns.attempts` is incremented **before**
    `SessionManager.reactivate()` (matching the Pocket Agent path) so a crash during agent spawn
    still trips `MAX_DURABLE_TURN_ATTEMPTS`, while a `too_many_sessions` admission race rolls back
    the attempt (`rollbackActiveTurnAttempt`) so waiting for a free slot never trips the cap.
- **Mailbox commit-on-completion, watches, and timers:** `planner_mailbox` rows are unclaimed at
  boot (`unclaimAllPlannerMailbox`), claimed on wake-turn start (`claimed_by_turn_id`), and deleted
  atomically with `active_turns` on turn *completion* (`completePlannerTurnAndCommitMailbox`), so a
  cut-off wake turn re-receives its messages on resume. `planner_subagent_watches` tracks awaited
  workers so boot flushes already-finished undelivered workers into `planner_mailbox` once without
  re-delivering historical subagents (leaving resumable workers untracked until their resume starts).
  `planner_timers` persists `check_back_in` deadlines and re-arms them at boot (overdue ones fire
  once, or land in `planner_mailbox` for resuming chats). All three tables always persist across
  restarts regardless of the two re-activation switches.
- **Admission caps, spacing, and ordering:** Boot re-activation honours `maxSessions`, webhook
  global/per-hook concurrency caps, and MCP caps — over-cap turns stay visibly resuming
  (`"Resuming — waiting for a free session slot"`) until a slot opens. Launches are spaced apart
  (`DEFAULT_DURABLE_TURN_SPACING_MS = 2500`, `0` in tests) and ordered **workers before parents**
  (descending spawn depth, coding subagents first, oldest `started_at` first, preserving logical
  `started_at` across restarts). `RunQueue.init()` starts immediately with all boot reservations
  active (deduplicating live-enqueued/granted items), so unrelated trees drain right away while work
  for reserved trees stays visible and queued.
- **Guards and two switches:** Two live settings switches (both default ON, editable without
  restart) independently govern re-activation of interrupted interactive (`durableTurnsHumanEnabled`:
  `human`, `telegram`) and unattended (`durableTurnsUnattendedEnabled`: `webhook`, `cron`, `mcp`,
  `subagent`) turns; persistent mailboxes, timers, and subagent watches remain active regardless.
  Terminal sessions and Gemini Live sessions are out of scope. `POST /api/admin/restart` still
  blocks on mid-turn work unless `force: true` and `RestartRequest` keeps `{ force }` only.

### Session holder (`pa-holder`, PA-289, PA-290, PA-291, PA-292 & PA-293)

A small, protocol-agnostic Rust daemon (`holder/`, static musl binary on Linux `x86_64`/`aarch64`
plus macOS `arm64`/`x86_64`) owns held coding-agent child processes outside the Node server so they
can survive PocketAgent restarts and container updates (epic PA-287; Phase 1 / PA-289 shipped the
daemon, installers, server client, and Settings controls; Phase 2 / PA-290 moved structured `claude`
and `custom-claude:*` sessions onto it; Phase 3 / PA-291 extends held mode and boot reattach to the
remaining four structured engines — `opencode`, `codex`, `pi`, and `agy`; Phase 4 / PA-292 adds
automatic in-place `execve` holder upgrades with idle-restart fallback and 3-version additive
protocol compatibility; Phase 5 / PA-293 adds the Docker two-container split, holder `pty` mode for
terminal sessions in Docker, volume-staged holder upgrades, and runner-side probes/installers):

- **Holder daemon (`holder/`):** NDJSON over a Unix domain socket only (`0600` inside a `0700`
  directory, checked per connection with `SO_PEERCRED` on Linux / `getpeereid` on macOS — refusing
  any other UID). Operations: `hello` (version + additive-only protocol range), `spawn` (mode
  `pipe`; `pty` reserved for phase 5), `attach` (newest attach wins; replays strictly after
  `fromSeq` with `OutputBuffer`-matching eviction/truncation reporting, then live), `write`, `eof`,
  `signal` (to `-pgid`, the child's own process group created via `setpgid(0, 0)`), `list`,
  `forget`. In-memory bounded output ring buffer (default 8 MiB/process, never written to disk) and
  retained exit status (default 24 h). Configured via CLI flags only (no config file, no `.env`,
  no reload). Logs lifecycle metadata only (`id`, `pid`, `pgid`, `label`, executable basename,
  `exitCode`, `signal`) — never stdio bytes, `argv[1..]`, or `env`.
- **Supervision & install:** independent Linux systemd user unit
  (`scripts/linux/pocketagent-holder.service`, socket `%t/pocketagent/holder.sock`), independent
  macOS LaunchAgent (`com.pocketagent.holder` via `scripts/macos/pocketagent-launchagent.sh holder …`,
  documenting the macOS TCC responsible-process caveat — Desktop MCP helper stays under `node`),
  `pnpm holder:install` (`scripts/holder-install.mjs`, downloads prebuilt binary with mandatory
  SHA-256 verification; `cargo` optional via `--build`), and cached CI builds
  (`scripts/build-holder.sh`, hashes `holder/**` and reuses cached artifacts when unchanged).
- **PA client & mixed held/direct modes (`apps/server/src/holder/`):**
  - `POCKETAGENT_HOLDER_SOCKET` is strictly boot-time only (never in `SETTINGS_FIELDS`, Unix socket
    paths only — TCP/HTTP URLs and relative paths fail boot). Unset or unreachable falls back to
    direct spawn, logged once per outage.
  - `HolderClient` validates wire protocol compatibility via PA-61's `negotiateProtocol`;
    `HolderSpawnedProcess` implements the Claude Agent SDK's `SpawnedProcess` interface and supports
    `detach()` / `setDetachOnClose(true)` so graceful PA shutdown leaves children running.
  - Holder status (version, protocol range, live process count, reachability, held vs direct live
    session counts) is reported on authenticated `GET /api/hosts` and Settings — **never** on
    unauthenticated `/health`.
  - Runtime setting `"Keep agents running across restarts"` (`keepAgentsRunningAcrossRestarts`,
    `SETTINGS_FIELDS` live, default on when a holder is available) applies to new sessions only, is
    audited on change, and is refused (`403` / refusal string) from MCP principals and the planner's
    `update_settings` tool.
  - Each session records its own mode on `sessions.holder_process_id` (`null` = direct, string =
    held) as the single source of truth; `POST /api/admin/holder/stop-all` ("Stop all held agents"
    in Settings, confirmed and audited, refused for MCP principals) terminates only holder children.
- **Claude held sessions, reattach & mixed mode (`apps/server/src/holder/claude-process.ts`, PA-290):**
  - `SUPPORTED_HOLDER_ENGINES` includes `'claude'` (covering both stock `claude` and `custom-claude:*`
    provider variants). `StructuredSession` passes `spawnClaudeCodeProcess` through `pa-holder` when
    held, always resolving `executablePath` to the official install (PA-104 search order, never the
    SDK-bundled binary inside `node_modules`).
  - Per-session holder state persisted on `sessions`: `holder_process_id`, `holder_last_seq`
    (advanced strictly *after* `EventBuffer` handles each line, never on raw chunk arrival),
    `holder_init_reply_json` (saved `initialize` `control_response`), `holder_pending_control_requests_json`
    (unanswered CLI `control_request`s `{ requestId, seq, line }`), `holder_seen_uuids_json` (bounded
    ring of durable message UUIDs for cross-restart deduplication), `holder_direct_reason`, and
    `additional_directories_json`.
  - **Boot reattach (`SessionManager.reattachHeldSessions`):** lists `pa-holder` processes, matches
    by label `pa:session:<sessionId>`, constructs a new SDK `query()` backed by
    `ClaudeHolderProcess.attach()` that answers `initialize` locally from the saved reply (never
    forwarded), re-injects unanswered CLI control requests (so parked `can_use_tool` approvals
    re-raise with no timeout), replays buffered output after `holder_last_seq` (including
    `includePartialMessages: true` `stream_event`s and final output if Claude exited while detached),
    dedupes by message `uuid`, issues a fresh `epoch`, and reconstructs live state (`busySince` /
    turn-active, background tasks, held `turn_complete`). Held sessions that reattach live are skipped
    by PA-199 (no resume prompt, no attempts bump, no lost-approval warning) while keeping their open
    webhook/cron/subagent watches attached. Rows whose holder is unreachable or whose process died
    fall back to PA-199 with a visible notice. Live holder processes with no matching session row are
    reported in `HostHolderStatus.orphanCount`, logged, and terminated only after `orphanGraceMs`
    (default 30 s).
  - **Mixed mode & drain:** every path reads each session's recorded mode (`holder_process_id`).
    `AdminService.blockers()` (`POST /api/admin/restart`) skips held mid-turn sessions while still
    blocking on direct mid-turn sessions and Pocket Agent turns; `RunQueue.busyTreeRoots()` still
    counts held mid-turn sessions as occupying their working tree. During PA shutdown,
    `StructuredSession.detachProcess()` flips `detachOnClose = true` so SDK stdin-end and `kill()`
    detach cleanly; explicit Stop / `DELETE /api/sessions/:id` still signals the holder process group.
  - **Per-session HTTP MCP tokens across restarts:** `session_mcp_tokens` stores only one-way
    `sha256(token)` digests (zero plaintext on disk, no `POCKETAGENT_SETTINGS_ENC_KEY` required) for
    Notes (`pan_`), Browser (`pab_`), and Desktop (`pad_`) MCP attachments so held Claude processes
    keep authenticating after PA restarts; tokens are pruned at boot for any non-live session and
    revoked immediately on stop/exit.
  - **UI & MCP visibility:** `SessionInfo` and MCP `get_session` expose `holderMode` (`held` | `direct`),
    `holderProcessId`, and `holderDirectReason`; `AgentPane` and `AgentCard` display a Held/Direct
    indicator chip with a tooltip explaining why. Pinned by CI handshake + real-holder tests in
    `apps/server/tests/session-holder-claude.test.ts` (opt-in `PA_HOLDER_REAL_CLAUDE=1` for real
    `claude`) and `pnpm demo:session-holder`.
- **Remaining structured engines (`opencode`, `codex`, `pi`, `agy` — PA-291):**
  - `SUPPORTED_HOLDER_ENGINES` includes all five structured engines (`claude`, `opencode`, `codex`,
    `pi`, `agy`). Shared newline-delimited JSON-RPC held process lifecycle (`JsonRpcHolderProcess`,
    `apps/server/src/holder/jsonrpc-process.ts`) splits strictly on `\n` (never U+2028/U+2029,
    preserving `pi` RPC safety), advances `processedSeq` strictly *after* each line is handled,
    defers replay until listeners/handlers are registered (`attach()` + `drainReplay()`), and detaches
    on PA shutdown without killing the held child. Shared held daemon metadata (`opencode`, `codex`)
    lives in `holder_shared_servers` (`engine`, `holder_process_id`, `pid`, `last_seq`, `state_json`).
  - **`opencode` (`opencode serve` v1 & v2):** spawned once via `pa-holder` with label
    `pa:server:opencode`; persists `baseUrl`, `apiVersion`, and v2 `password` (never logged) in
    `holder_shared_servers`. Mode is per server instance — held and direct `opencode serve` daemons
    are never both live simultaneously; toggling `keepAgentsRunningAcrossRestarts` takes effect when
    the next `opencode serve` starts. On boot, probes HTTP (`/api/command` for v2, `/command` for v1),
    attaches to the holder process for exit monitoring, reconnects SSE per workspace directory first,
    backfills missed messages via HTTP (`fetchHistory`), and reconciles live busy state
    (`GET /api/session/active` on v2 / `GET /session/status` on v1) plus live & persisted pending
    permissions (`GET /api/session/:id/permission` on v2 / `GET /permission` on v1).
  - **`codex` (`codex app-server`):** spawned via `pa-holder` (`pa:server:codex`) separately from
    direct `codexServerDirect` so held and direct Codex sessions run side-by-side in mixed mode.
    On boot, `CodexServerManager.reattach()` attaches without sending a second `initialize` or
    `thread/start`, waits until every surviving `CodexSession` registers its `threadId`, then
    `finishReattachReplay()` re-injects persisted unanswered server approval requests and drains
    buffered stdout after `holder_shared_servers.last_seq`. Tracks outbound in-flight requests
    (`id -> method`, never re-sent if mutating) so late `turn/start` replies reconcile cleanly.
  - **`pi` (`pi --mode rpc`):** per-session `JsonRpcHolderProcess` (`pa:session:<id>`). Persists
    `PiHeldState` (`nextRequestId`, `messageSeq`, `currentModel`, `currentThinkingLevel`,
    `outboundInFlight`) in `sessions.holder_init_reply_json`, replays buffered stdout after
    `holder_last_seq`, matches late replies to in-flight outbound requests without re-sending
    mutating RPCs (`prompt`/`steer`/`abort`), and runs read-only `get_state` reconciliation.
  - **`agy` (`agy acp`):** per-session `JsonRpcHolderProcess` (`pa:session:<id>`). Persists
    `AgyHeldState` (handshake capabilities, model/mode catalogs, PA-183 `inFlightToolCalls` /
    `reactivePhase` / `pendingTurnComplete` / `childSpawnedAt` / `bypassedBySettings` /
    `everBypassedBySettings`, PA-184 `everAutoApprovedByMode`, PA-185 `supportsSystemPromptAppend` /
    `appliedSystemPromptAppend`, and `outboundInFlight`) plus unanswered `session/request_permission`
    and `ask_question` items (`heldQuestionTurnComplete`). On boot, attaches without a new
    `initialize`/`session/new`/`session/resume`, re-raises parked permissions (answered on the same
    process with the same RPC id) and `ask_question` cards, gates queued prompts on any in-flight
    reattached `session/prompt`, and preserves PA-183 background-command wakeups across restarts.
  - **Buffer sizing & tests:** `pa-holder` continuously drains stdout/stderr into its 8 MiB per-process
    in-memory ring buffer (configurable via `--buffer-bytes`) while keeping child stdin open, so chatty
    JSON-RPC engines never block or hit `EPIPE` during PA downtime; truncation is surfaced cleanly.
    Pinned by fake-agent, mixed-mode, real-`SIGKILL`, and opt-in real-binary tests
    (`PA_HOLDER_REAL_ENGINES=1` or per-engine `PA_HOLDER_REAL_{OPENCODE,CODEX,PI,AGY}=1`) in
    `apps/server/tests/session-holder-engines.test.ts`.
- **Automatic in-place holder upgrade & idle-restart fallback (`holder/src/handoff.rs`, `apps/server/src/holder/upgrade.ts`, PA-292):**
  - **Protocol v2 (strictly additive):** bumps `pa-holder` to `0.2.0` (`protocol 1..=2`), adding
    `upgrade` (`{ op: "upgrade", binaryPath }`), `shutdown` (`{ op: "shutdown", onlyIfIdle, exitCode }`),
    `upgrade_starting` event, and additive `hello` fields (`supportsInPlaceUpgrade`, `lastUpgrade`).
    Server supports the current protocol version plus two previous additive versions
    (`HOLDER_PROTOCOL_SUPPORTED_RANGE = { min: Math.max(1, CURRENT - 2), max: CURRENT }`); CI runs
    the full reattach suites against the oldest supported protocol (`scripts/holder-compat-test.sh`
    via `pnpm holder:compat` and `bamboo-specs.yaml`).
  - **In-place `execve` handoff:** before touching any live state, the holder validates `binaryPath`
    and runs `new-binary --self-test` as a separate process (checking round-trip state serialization,
    memory-only fd support, and state-version compatibility); any failure refuses the upgrade, leaves
    the old holder and all children untouched, and reports why. On self-test pass, the holder pauses
    its unified `poll(2)` I/O and `waitpid` reaper loops, drains ready pipe bytes, serializes the
    versioned `HandoffState` (process table, ring buffers, seqs, labels, exit records, listener fd)
    into a **memory-only fd** (`memfd_create` on Linux; `#[cfg(target_os = "macos")]` unlinked
    `shm_open` + `mmap` on macOS — never touches disk), clears `FD_CLOEXEC` on `state_fd`,
    `listener_fd`, and live child pipe fds, emits `upgrade_starting`, and calls `execv` (`execve`).
    Same PID, children stay children, pipes stay open, systemd/launchd see no restart. If `execve`
    fails, `FD_CLOEXEC` is restored, workers resume, and the old image keeps running untouched; if
    state import fails in the new image, orphaned fds are closed and the new holder binds empty so
    affected PA sessions fall back cleanly to PA-199.
  - **Automatic boot trigger & idle-restart fallback:** on boot (before `reattachHeldSessions()`),
    `HolderService.maybeAutoUpgradeOnBoot()` compares the shipped binary version
    (`holder-artifacts/pa-holder-<platform>`, obtained with SHA-256 verification via
    `scripts/holder-fetch.mjs` at `pnpm build`, or optional boot-time `POCKETAGENT_HOLDER_SHIPPED_BIN`)
    against `hello.holderVersion`. Newer shipped + `upgradeHolderAutomatically` (default `true`,
    persisted in `settings`, audited, human-only — refused for MCP principals and planner
    `update_settings`) upgrades automatically and records `lastUpgrade` in `settings` and Settings UI
    (`"0.3 → 0.4, 12 processes kept"`). Self-test refusals never trigger an idle restart; when
    in-place upgrade is unavailable (e.g. protocol v1 holder), PA verifies `--self-test` on the new
    binary, stages it atomically at the installed path, and restarts the holder only once it has 0
    live processes — surfacing `"Holder upgrade pending until idle"` in Settings until then. Pinned
    by Rust integration tests (`holder/tests/upgrade_handoff.rs`), server tests
    (`apps/server/tests/holder-upgrade.test.ts`), and `SettingsPage.test.tsx`.

  - **Docker two-container split, PTY mode & runner-side probes (`holder/src/pty.rs`, `apps/server/src/backends/holder-pty.ts`, `apps/server/src/holder/exec-resolver.ts`, `docker/compose.holder.yaml`, PA-293):**
    - **Protocol v3 (`pa-holder` `0.3.0`, `protocol 1..=3`, strictly additive):** adds `mode: "pty"`
      with optional `cols`/`rows` on `spawn`, `{ op: "resize", id, cols, rows }`, `mode` on
      `ProcessSummary`, and additive `hello` fields (`supportsPty`, `runnerImageVersion` via
      `--image-version` preserved across `execve`). PTY master fds and geometry survive PA-292
      in-place `execve` handoffs (same `memfd`/unlinked-shm state mechanism, never touching disk;
      Linux + `#[cfg]`-gated macOS `openpty`/`TIOCSCTTY`). Both `pa-holder` (`verify_new_binary_self_test`)
      and `docker/pa-holder-runner.sh` reject upgrade/shim binaries that are not regular files
      (symlinks refused), not owned by the holder's UID, or group/world-writable (`mode & 0o022 != 0`).
    - **Docker volume holder upgrade & runner image lag:** when the holder runs in a container
      (`--image-version` advertised) or its install path is not shared, `HolderService` stages
      `server`'s shipped binary into `<socketDir>/bin/pa-holder-<version>` (mode `0700`, atomic
      rename, removed if `--self-test` rejects it) and triggers `upgrade` / `idle_restart`.
      `HostHolderStatus` exposes `runnerImageVersion` and `runnerImageReleasesBehind` (shown as
      informational `"Runner image N releases behind"` in Settings; never blocks or auto-restarts
      `runner`). PA never gets the Docker socket.
    - **Holder PTY terminal backend (`HolderPtyBackend`):** used for terminal (`shell`) sessions
      when `HolderService.shouldUseForTerminals()` is true — automatically on in the Docker
      two-container split (`runnerImageVersion !== null`, or opt-in `POCKETAGENT_HOLDER_TERMINALS=true`,
      never overriding `POCKETAGENT_BACKEND=tmux` on native installs). Terminal sessions recover
      across server recreates in `reattachHeldSessions()` (and are protected from orphan reaping)
      with scrollback replay and live `resize`.
    - **Probes, installers & executable resolution through the holder:** when the holder is
      reachable, `RunnerExecutableResolver` resolves agent binaries inside `runner` (PA-104 search
      order + `runner`'s own `PATH`), `probeAgentVersions` / `probeAgentAuth` / `probeAgentModels`
      and `AgentInstallService` (official installers + `claude update`, staging downloaded scripts
      in `<socketDir>/tmp/` since `/tmp` is not shared between containers) execute through
      `pa-holder`, so Settings reports and updates what `runner` actually runs. Pocket Agent loops,
      git/worktree/notes sync, and shared Chromium stay in `server`. Pinned by Rust PTY + handoff
      tests (`holder/tests/upgrade_handoff.rs`), server tests
      (`apps/server/tests/holder-docker-split.test.ts`), `docker-smoke.mjs`, and
      `pnpm demo:docker-holder`.

## Invariants

- **The server never replaces its own code, and no request may name what to install** (PA-69).
  A process that replaces itself has no supervisor left to replace it, so `POST
  /api/admin/restart` only ever *drains and exits* and something outside starts it again on
  whatever image its unit already pointed at. `RestartRequest` has exactly one field, `force`,
  and a test asserts that — the update source is fixed at deploy time, and a UI that could name
  an image would be a larger and less revocable grant than terminal access. Three things hold
  the rest of it up. The exit status is **non-zero** (`RESTART_EXIT_CODE`, 75), because
  `Restart=on-failure` — the README's own unit, and production's — ignores a clean exit, so
  `exit(0)` would make this a remote off switch; with no restart hook installed the route
  answers 501 instead of exiting into nothing. A restart **refuses by default while anything is
  mid-turn and names it**, asking both `SessionManager.midTurnSessions` (sharing `isMidTurn`
  with the run queue, so the two cannot disagree) and `PlannerChatService.inFlightTurns` (a
  Pocket Agent turn has no session and is invisible to the first). And there is **no timeout**:
  a blocked request keeps refusing until the work ends or a human passes `force`, which is the
  same single override `force` has on a queued prompt and the same no-decay rule every approval
  path here follows. Asserted in `apps/server/tests/admin-restart.test.ts`.
- **Durable turns never grant a lost approval, never crash-loop indefinitely, and never override tree occupancy** (PA-199,
  `runs/durable-turns.ts`). A Pocket Agent turn parked on `permission_request` or
  `browser_help_request` when the server restarts resolves the orphaned request as `deny` /
  `cancel` with a synthetic `tool_result(isError: true)` for every unmatched `tool_use` before
  waking; a structured coding session parked on an approval or question records `parked_kind`
  (`'approval'` / `'question'`) on `active_turns` and appends an explicit lost-approval/question
  warning telling the agent to ask again and not proceed as if approved. An interrupted approval
  is never treated as granted (preserving the no-decay rule), and the resume prompt explicitly
  tells the model to check real state (including stopped background commands for coding sessions;
  held background commands are also named in the visible boot notice). Structured coding sessions
  re-activate **in place** under their existing `sessions.id` with a fresh `epoch` and cleared
  per-process caches (`SessionManager.reactivate(row)`), incrementing `active_turns.attempts` on
  the single row; past 2 attempts (`MAX_DURABLE_TURN_ATTEMPTS`), boot stops resuming, marks the
  session `error` / appends an error notice, fails linked webhook/cron runs with
  `interrupted repeatedly; not resumed`, notifies any parent chat, and sends a privacy-safe Web
  Push (title + deep link only, never prompt text). `active_turns.attempts` is counted **before**
  `SessionManager.reactivate()` (matching Pocket Agent) so spawn crashes still trip the cap, and
  rolled back on a `too_many_sessions` race so waiting for a slot never counts as an attempt.
  Resumable subjects enter a boot gate (`resuming`) from `prepareBoot()` until their resume turn is
  actually under way or routed through `failReactivation(row, reason)`:
  **every entry point consults the boot gate** (`isResuming(kind, id)` covering sibling session rows
  sharing `agent_session_id` and `reactivate()`'s spawn window — blocking duplicate
  `POST /api/sessions` resumes with `409 session_resuming`, refusing non-fork `create()` and
  `reactivate()` with `409 session_running` if any live non-fork structured session already holds
  `agent_session_id` while ignoring `forkSession: true` siblings, queueing
  human/MCP prompts onto the resuming id with distinct queue-full error reporting on both WS and
  MCP, refusing `send_instruction` with `check_back_in` without tracking, parking webhook
  `per-issue` follow-ups in `webhook_deliveries`, opening resuming Claude chats in `AgentPane`,
  refusing Gemini Live while resuming and deferring resume while Gemini Live is active, keeping
  `PromptQueueService.submit` strictly behind queued prompts, routing `check_back_in` timers into
  `planner_mailbox` during the gate, re-keying stale-tree prompts in `deliver()`, firing
  `notifyReactivated` after gate exit, and routing stop/interrupt escape hatches through
  `failReactivation`); coding sessions hold a tree boot reservation and receive their resume prompt
  directly (never as a `session_prompt_queue` row; *a boot reservation only ever restores
  pre-restart occupancy; it is not a second override of tree occupancy*); watchers/trackers/relay
  attach only at resume start; and **a failed re-activation loses nothing silently and reports
  once** (queued human prompts are never deleted — they stay persisted and visible with
  `failedReason` and explicit **"Continue in chat"** / **"Cancel"** actions while freeing the
  tree, with **no in-place manual re-activation**: **"Continue in chat"** runs server-side via
  `POST /api/sessions/:id/queued-prompts/:promptId/continue`, routing to any live conversation
  holder or creating a new continuation session, atomically re-keying the kept row onto the target,
  and keeping the row durably in SQLite until delivery is confirmed; open WS tabs receive
  `{ type: 'status' }` leaving `"Resuming…"` and drop their reactivation listener; and parents are
  notified at most once across both `restoreWatchesAtBoot` and post-reactivate throws). On graceful
  shutdown, a turn that completes cleanly without error before `terminate()` / abort leaves the
  preserved set and settles normally. Every boot re-activation re-validates `cwd` through
  `workspaces.resolveWorkspacePath` and (for unattended origins) `allow_unattended` via
  `structuredAgentProblem` / `unattendedPlannerModelProblem`, emits a visible transcript notice
  (`Server restarted, resumed (attempt N).`), and logs one structured line containing ids, origin,
  and attempt only (never prompt text). **Human prompts reach a session through the queue
  (`PromptQueueService`); machine prompts (`send_instruction`, webhook `followUp`) go direct, and
  while a session is resuming they refuse or stay a queued delivery; neither ever bypasses the boot
  gate** — enforced via TypeScript AST + `TypeChecker` in
  `apps/server/tests/prompt-chokepoint.test.ts`. `SessionManager.setPendingTurnContext` and
  `PromptQueueService.sendNow` consult `startsNewTurnOnPrompt()` across all structured backends, a
  new prompt into a Claude `StructuredSession` or `AgySession` kept busy only by background work or
  wake-grace emits `turn_started` to record the new turn's origin (falling back to
  `defaultTurnContext` with cleared trigger IDs when unstamped), `clearCompletedSessionTurn` clears
  any unconsumed pending context, and `SessionManager` defers `notifyTreeIdle` via a coalesced
  microtask (`scheduleTreeIdle`) so every `'event'` listener processes `turn_complete` before
  `RunQueue.pump()` starts the next queued prompt. Asserted in
  `apps/server/tests/prompt-chokepoint.test.ts`, `apps/server/tests/durable-turns.test.ts` (both
  graceful `app.close()` and `SIGKILL` snapshots, Rounds 4–9 tests, and the combined multi-restart
  busy-boot acceptance test with SQLite status-write audit triggers),
  `apps/server/tests/structured-session-background.test.ts`,
  `apps/web/src/pages/SessionRoute.test.tsx`, and `apps/web/src/components/ProjectList.test.tsx`.
- **Session holder boundaries (`pa-holder`, PA-289, PA-290, PA-291, PA-292 & PA-293):** the holder listens **exclusively on
  a Unix domain socket** (`0600` inside a `0700` directory, never TCP, never proxied through a Hub)
  and enforces peer UID matching (`SO_PEERCRED` / `getpeereid`) on every connection; PA never gets
  the Docker socket; its per-process
  output ring buffer and in-place upgrade handoff state (`memfd_create` on Linux, unlinked
  `shm_open`+`mmap` on macOS) are **memory-only** (never written to disk) and neither the holder
  nor PA logs stdio bytes, `argv[1..]`, child `env`, or `opencode` v2 server passwords;
  `POCKETAGENT_HOLDER_SOCKET`, `POCKETAGENT_HOLDER_SHIPPED_BIN`, and `POCKETAGENT_HOLDER_TERMINALS`
  are boot-time only (never in
  `SETTINGS_FIELDS`); holder status and upgrade history are never exposed on unauthenticated
  `/health`; `keepAgentsRunningAcrossRestarts`, `upgradeHolderAutomatically`, and
  `POST /api/admin/holder/stop-all` are human/Hub-operator only (refused from MCP principals and
  planner `update_settings`); in-place upgrades and `pa-holder-runner` always require a regular
  non-symlink file owned by the holder's UID with no group/world write bits (`0o022`), run
  `new-binary --self-test` first, and
  verify optional `.sha256` sidecars (a failed self-test never restarts or replaces the running
  holder); each session's `sessions.holder_process_id` (`null` = direct) is the single source of
  truth for its mode (drain blockers skip held sessions while `RunQueue` still enforces one agent
  per working tree; `opencode` mode is per server instance so held and direct `opencode serve`
  daemons are never both live); re-raised approvals (`claude` `can_use_tool`, `opencode` v1/v2
  permissions, `codex` approval requests, `agy` `session/request_permission` and `ask_question`)
  keep the standing no-timeout / no-decay rule, and in-flight mutating outbound requests are never
  re-sent on reattach; held Claude spawns always pass the PA-104 resolved official `executablePath`
  (never `node_modules`); and `session_mcp_tokens` stores only one-way `sha256` digests (never
  plaintext) pruned on boot for any non-live session.
