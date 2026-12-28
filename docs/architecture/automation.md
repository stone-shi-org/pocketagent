# Cron, webhooks and the run queue

Detail moved out of `CLAUDE.md`, which holds the short core. "Above" and "below" may refer to a sibling doc.

### Scheduled jobs

`cron/index.ts` (`CronService`) is one of two things in the server that start agent work with
no human present — see "Inbound webhooks" below for the other, which shares its run pipeline.
A job is a saved spec — directory, agent, worktree policy, model, effort,
prompt, schedule — and a *run* is one firing of it: one prompt, one turn.

The ticker is modelled on `SessionManager`'s sweep timer, deliberately not on a chain of
`setTimeout(nextRunAt - now)`: one long timer is what a laptop suspend or an NTP step breaks
silently. A fixed 30s poll against the clock recovers from both for free, and makes a forward
clock jump indistinguishable from the server having been down — which is why there is one
catch-up policy rather than two. `next_run_at` is materialized on write, so a tick is one
indexed query no matter how many jobs exist, and the UI gets "next run" for free.

**The schedule solver lives in `packages/protocol/src/cron-expr.ts`**, not in the server,
because both sides need the same answer: the server decides when a job fires, and the editor
shows a live "next runs" preview while you type. Duplicating it in `apps/web` guarantees the
preview eventually lies. It is hand-rolled (no npm dep) and only ever converts
instant → wall-clock via `Intl.DateTimeFormat`, never the reverse — the ambiguous direction is
the only genuinely hard part of time zones, and avoiding needing it is what makes a dep-free
implementation correct rather than approximately correct. Consequences worth knowing:
a local time that does not exist (spring forward) simply does not fire that day, and a
repeated hour (fall back) fires once, on the earlier instant. Both are covered in
`cron-schedule.test.ts`, which is where the real risk in this feature lives.

`cron_expr` is the single source of truth and the only thing the scheduler reads.
`preset_json` is a write-only-by-the-UI descriptor of *which picker built it*, kept so the
editor re-opens the picker rather than dumping you into raw cron; every write recompiles the
expression from it, so the two cannot drift, and switching a job to a hand-typed expression
drops the preset because it genuinely is no longer "weekly at 09:00".

A run reaches its transcript through three tiers, in order: `#/s/<sessionId>` while live;
still `#/s/<sessionId>` once finished (`GET /api/sessions/:id/history` resolves via
`SessionManager.resumedConversationId`'s row fallback, **for every agent**); and
`#/c/<agentSessionId>` only once the session row itself has been pruned — which resolves for
`claude` alone, since `ConversationStore` is the one reader that can find a conversation with
no session. So the client rule is "prefer `sessionId`, fall back to `agentSessionId`, else no
link", and no new transcript viewer was needed.

Known limitation: per-run worktrees are **not** garbage-collected. A nightly job leaves a
tree per run under `<project>/.worktrees/`. Deleting them after a run would destroy the very
output the job was scheduled to produce, so the editor says so instead.

**Vault-attached Pocket Agent cron jobs (PA-328).** A scheduled `pocketagent` job may optionally
carry `docWorkspaceId` (`cron_jobs.doc_workspace_id TEXT NULL`, repaired idempotently in
`openDatabase`) referencing a Notes vault or document workspace (`doc_workspaces.id`). Protocol
refinements (`packages/protocol/src/cron.ts`), `POST`/`PATCH /api/cron/jobs`, `resolveCronJobUpdatePatch`
(shared with the `update_cron_job` planner/MCP tools), and `CronService` enforce that
`docWorkspaceId` is only valid when `agent === 'pocketagent'` (returning 400 for coding agents,
whose `cwd` already points at the project/vault directory), that the referenced workspace exists
(404 otherwise) and passes `WorkspaceRegistry` containment (400 otherwise), and that patching a
job from `pocketagent` to a coding agent clears any lingering `docWorkspaceId`. The column is
deliberately **not** an `ON DELETE SET NULL` foreign key: if the operator deletes a vault after
scheduling a job against it, `CronService.startPlannerRun` re-verifies existence and containment
right before creating the chat and fails the run cleanly with a descriptive `last_error` rather
than throwing or silently detaching into an unattached run. When valid, `startPlannerRun` passes
`docWorkspaceId` to `plannerChats.create(...)` so each scheduled turn injects `<vault>/WORKSPACE.md`
via `readBriefForPrompt`, defaults vault file/search/annotation tools to that vault, appears in
`GET /api/notes/vaults/:id/chats` (`VaultChatPanel`), and registers in `plannerChats.busyDocWorkspaceIds()`
so `NotesSyncService` defers git sync mid-turn and commits with Pocket Agent attribution on turn end.
`CronJobEditorPage` exposes the optional selector via `useHostApi().listDocWorkspaces()` only when
`agent === 'pocketagent'` (clearing it when switching agents), and `CronJobsPage` surfaces a compact
`CronJobVaultBadge` (`docWorkspaceName` composed server-side in `CronService.toJob`).

### Inbound webhooks

`webhooks/index.ts` (`WebhookService`) is the second thing that starts agent work with no
human present, and the only one whose trigger comes from **outside this machine**. A webhook
is a saved spec — path, type, filter, directory, agent, prompt template, conversation mode —
and a *delivery* is one firing of it.

Downstream of the trigger, a webhook and a cron job are the same thing, so they share
`runs/executor.ts`: **the worktree → session → prompt composite lives there**, extracted from
`CronService` when the second caller appeared. It reports progress through a `RunSink`, so one
implementation writes `cron_runs` and another writes `webhook_deliveries` without the executor
knowing either table exists. The subtle parts of that composite — watch before prompting, one
`onSettled` per run, liveness asked of the session rather than a timer — are why a second copy
was not acceptable.

**`POST /api/hooks/:slug` is the only unauthenticated route in the server**, and everything
unusual about it follows from that. It lives under `/api/` because the not-found handler
answers anything *outside* `/api/` with the SPA shell and a 200, which would make an unknown
slug distinguishable from a known one — a slug enumeration oracle. It has its own flat
namespace rather than sitting under `/api/webhooks/`, because that path also holds management
CRUD and an exemption that has to tell a slug from an `:id` is one bad `startsWith` from
opening `DELETE /api/webhooks/:id` to the internet. `grep '/api/hooks/'` must therefore
enumerate the entire *dynamic* unauthenticated surface, forever — and `PUBLIC_API_PATHS`
(`app.ts`) the entire static one, which PA-63 widened from three entries to four
(`/api/auth/hub-bind`). That guarantee is worth something only while both lists are exhaustive,
so a route added to either is a decision to state here, not a line of code.

`routes/webhook-delivery.ts` is its own Fastify plugin scope for one reason: HMAC has to be
computed over the exact bytes the sender signed, and Fastify's JSON parser hands back an object
whose re-serialization is **not** byte-identical (key order survives `JSON.stringify`, but
whitespace, unicode escaping and number formatting do not). Content-type parsers are
encapsulated per plugin scope, so `removeAllContentTypeParsers()` plus a buffer passthrough
there leaves every sibling plugin — including the webhook management routes that register it —
parsing JSON as before. A test POSTs JSON to a management route from inside the same app to
prove the encapsulation held, and another signs `{"a":1}` and sends `{ "a" : 1 }` expecting a
401: that one fails the moment anyone reintroduces the parser.

The handler order is the security design: look up the slug → verify over the raw buffer →
parse → check the payload's own `timestamp` for freshness → **claim idempotency by inserting
the row** → evaluate the filter → check the caps → run. Nothing answers 5xx once the body has
been read, because Jira Data Center does not retry and a 5xx loses the event permanently.

`webhooks/jira.ts` holds payload extraction and filter evaluation, both pure, for the `jira`
webhook type; `webhooks/bamboo.ts` is the parallel module for `bamboo`, and `webhooks/index.ts`
branches on `hook.type` (`WebhookType` in `packages/protocol/src/webhooks.ts`) to pick between
them. The filter's semantics are OR within a category and AND across categories, with empty
meaning *no constraint* — so an empty filter matches everything, which is the footgun of the
feature and is why the editor warns rather than the code choosing a different default. Every
non-match records a human-readable reason; "why isn't my webhook firing" is the only support
question this feature generates, and that string is the answer.

**Self-echo suppression for shared agent accounts (PA-197).** `JiraWebhookFilter.excludeActors`
used to be an unconditional block-list to stop a webhook run from re-triggering itself when it
comments on its own issue — which also dropped legitimate comments posted under the same shared
bot account by a *different*, human-started session (e.g. a review comment meant to resume the
issue's `per-issue` conversation). Its semantics are now **echo-scoped** in place (so existing
webhooks keep working with no migration): an event from a listed actor on issue X is filtered
only when a webhook delivery for X is currently open (running or parked on an approval, including
a remote run via `remote_ref`) or settled within `echoGraceSeconds` (default
`DEFAULT_ECHO_GRACE_SECONDS`, 120 s; configurable per webhook, with `0` disabling the post-settle
window). `WebhookService.issueRunActivityFor` queries `webhook_deliveries` for X across *every*
webhook on this server — excluding the current delivery's own `starting` row, noise rows,
`queued` rows, and pre-start failures that never launched an agent — and passes that
`JiraIssueRunActivity` snapshot into `evaluateJiraFilter` so filter evaluation stays pure.
Outside the echo window the event runs through the normal filter, leaving `labels` (e.g.
`agent-ready`) intact as the fail-safe; human actors are unaffected.

**The prompt renderer lives in `packages/protocol/src/webhook-template.ts`**, not in the
server, for the same reason `cron-expr.ts` does: the server renders the prompt that runs and the
editor previews it, and duplicating the renderer in `apps/web` guarantees the preview eventually
lies about what the agent will be told. One exported array drives both the substitution and the
editor's variable chips, so a variable existing in one but not the other is impossible.

**Each delivery says what it did, not just which issue it is** (PA-114). A `per-issue`
conversation receives every round of a ticket — triage, approval, review comments — and each
prompt used to open with the same `[KEY] Summary`, so the chat read as one turn repeated.
`describeJiraChange` (same file) turns the payload into one line (`Ada approved`, `Ada: still
broken on 2.1`, `Ada moved To Do → In Review`) exposed as `{{change.headline}}`, and
`promptHeadline` shows it after the key as `[KEY] Summary — Ada approved`, keeping the change
and shortening the summary when space runs out (the chat title already names the issue). Two details are deliberate. It is
**fenced prose**, found by its fence marker, because it carries a display name and comment text
— a bare first line would put Jira text outside the fence. And "approved" is reported only for a
label the approval presets accept: a "go ahead" *comment* stays a comment line, so the
headline never claims an approval the workflow text would judge differently. Saved webhooks
keep their own copy of the template, so an existing webhook shows it only once the preset is
re-selected (or the two-line `Latest activity:` block is added); without it the bar is
unchanged.

**A failed delivery can be retried by a human, as a new delivery** (PA-125). `POST
/api/webhooks/:id/deliveries/:deliveryId/retry` is `test`'s sibling: it re-runs the row's stored
payload through `dispatch` with auth skipped, as a fresh row with `trigger: 'retry'`,
`retry_of` pointing back, and a null `body_hash`. The original row is left alone, and a retry
never touches the idempotency claim, because the replay rule is about network deliveries.
It is judged against the webhook's *current* config, filter, caps, overlap, directory queue,
prompt, agent and skip-permissions included. So a retry is a delivery, not an override, and a
throttled one retried under a full cap is throttled again. `RETRYABLE_DELIVERY_STATUSES`
(`failed`, `throttled`, `skipped`) is the one list. `retryProblem` is the one rule (status,
payload not stored, payload truncated), surfaced on each `WebhookDelivery` so the button's
disabled reason and the route's 409 cannot disagree. With `storePayloads` off, nothing was
kept, so nothing can be retried.

**A webhook's agent may be a Pocket Agent, not only a coding agent** (PA-10, reporter: "Today,
webhook can only select code agent, need add 'pocket agent' agents in there too. The Jira tag
should support pocket agent too."). The two halves of that request forced one design decision:
a Pocket Agent occupies the *same* `agent` value space as a coding agent, under the reserved
prefix `pocket:<plannerWorkspaceId>` (`POCKET_AGENT_ID_PREFIX` and friends in
`packages/protocol/src/planner.ts`, so the server and the editor cannot disagree about the
shape). The alternative — an `agentKind` discriminator plus a sibling `plannerWorkspaceId` —
would have added two fields whose either/or invariant no type could express, and every existing
reader of `agent` would have had to learn about it; worse, it could not express the second half
at all, since `resolveLabelOverrides` reads *one string* out of one Jira label. The prefix
contains a `:` precisely because no `AgentRegistry` id can, making a collision impossible
rather than merely unlikely. A Jira label names one by a slug of its display name
(`agent:pocket-release-notes`), because a uuid is untypeable and the label regex stops at the
second separator.

Downstream, a pocket run is a **different composite**, not a relaxed one:
`RunExecutor.startPocketAgent` replaces worktree → session → prompt with chat → watch → prompt,
reporting through the same `RunSink` (plus one optional `onPlannerChat`). There is no
directory to re-validate, no branch to mint, no session, and so no `effort` — the editor hides
the rows that do not apply and `worktreeMode` is saved as `none` rather than persisting a
setting the run ignores. Two subtleties carry the design. First, `sendMessage` is a generator,
so *nothing happens* until its first `next()`; subscribing before that call is the only way to
be sure no event is missed, which is a sharper version of the executor's existing "watch before
prompt" rule. Second, the run is settled by a **chat observer**
(`PlannerChatService.observe`, notified from `emit`), not by draining the generator — a turn
parked on an approval ends its generator while genuinely still running, and when a human
answers in the Pocket Agent UI the continuation streams to *their* browser, so without the
observer the delivery row would sit in `running` forever holding a concurrency slot. Draining
still happens; it is the pump, not the sensor. `webhook_deliveries.planner_chat_id` is the
pocket counterpart of `session_id` (the delivery links to `#/planner/<chatId>`), and
`webhook_issue_sessions.planner_chat_id` is what makes `per-issue` mode work for a chat rather
than a session.

**A `per-issue` conversation belongs to the agent that has been having it** (PA-26, reporter:
"If jira ticket changed tag for agent, webhook should horner that"). `webhook_issue_sessions`
answers "what is this issue already being handled in", and `per-issue` resumes it — but it never
recorded *who* was handling it, so an `agent:<other>` label added after the first delivery was
honoured for the run's spec and then ignored for its conversation: the new agent resumed the old
agent's transcript. That is not merely surprising, it cannot work — an `agentSessionId` is one
agent's own identifier, so handing agy's to codex resumes nothing. The row now carries an
`agent` column and `issueConversationFor` is the single place that decides whether there is a
conversation to continue, used by `startRun` *and* `queueKeyFor` so the directory the run waits
for cannot disagree with the directory it enters. Three details are load-bearing. `NULL` means
*unknown*, not "no agent", so upgrading the server does not abandon every live per-issue
conversation on its next delivery. The comparison is on the **agent only** — a `model:` label is
a mid-conversation model switch sessions already support (PA-17's `model_changed`), and
restarting the chat for it would discard history nobody asked to lose. And a stale row is
*deleted* rather than updated (`deleteWebhookIssueSession`), because `upsertWebhookIssueSession`
COALESCEs `agent_session_id`/`planner_chat_id` and an update would leave the abandoned agent's
ids in the row for the next delivery to resume. The overlap gate is deliberately untouched: it
asks whether work for this subject is *in progress*, which is true regardless of who is doing
it. Both directions are covered — coding→coding in `webhooks.test.ts`, pocket→pocket in
`webhooks-pocket.test.ts`, where the label names a whole other Pocket Agent's tools and
workspace.

One pre-existing bug had to be fixed to make this correct: `blankRow` copies the webhook's
*configured* agent, because the row must exist (it is the idempotency claim) before the filter
has matched — so with `autoSelectAgentModel` on, a label-overridden delivery used to keep
describing the agent that did not run. `recordEffectiveAgent` now corrects it, which matters
far more once the override can cross between a coding agent and a Pocket Agent, since
`agentDisplayName` and the row's transcript link both key off it.

**Auto-detected project/plan → workspace routing (`webhook_route_cache`, PA-170).** Once
`projectMap` or `planMap` is non-empty, an unmapped key is filtered rather than falling back to
the webhook's `cwd`. `webhooks/route-detect.ts` infers candidate mappings from evidence already
on disk, caches them in `webhook_route_cache` (`ON DELETE CASCADE`, like
`webhook_issue_sessions`), and lets a human confirm them without relaxing the "unmapped or
ambiguous → filtered" rule:
- **Signals (priority order):** (1) `git-history` — for Jira, counts `<KEY>-\d+` mentions across
  each workspace folder and linked worktree (`treeRootOf`) in `git log -n 2000 --since=180.days.ago`
  and `git for-each-ref` branch names (`execFile` argv-only, `buildChildEnv`, `realpath` +
  containment re-checked before spawning, worktree hits rolled up to the main checkout); for
  Bamboo, matches the payload's `repositoryUrl` against each folder's `.git/config` origin URL
  (`readGitOriginUrl`, zero `git` subprocesses); (2) `history` — past `webhook_deliveries` and
  `webhook_issue_sessions` runs for the same key. A candidate is `'unambiguous'` only when it has
  at least 3 mentions (or an exact Bamboo remote match) and at least 3× the runner-up's score
  (for low counts 3–9, the runner-up must be 0).
- **When detection runs:** in the background after an unmapped delivery is recorded and answered
  2xx, from `POST /api/webhooks/:id/routes/detect` ("Re-detect" in the editor), and in the
  background when a project folder is added or removed (`onWorkspacesChanged`). **Never on a GET
  or page render** — list views read only `webhook_route_cache` and prune stale entries
  synchronously via `realpathSync` + `isContained` and `readGitOriginUrlSync` against the stored
  `git_remote` with zero subprocesses.
- **Policy (`autoRoute: 'off' | 'suggest' | 'auto'`):** defaults to `'suggest'` for new webhooks
  (`CreateWebhookRequest`) and `'off'` for existing ones (column default `'off'`). Precedence:
  explicit `projectMap`/`planMap` row → confirmed cache entry (`confirmed_at IS NOT NULL`) →
  `autoRoute` policy for unconfirmed entries. Under `'suggest'`, the delivery is still filtered
  with the suggestion in `reason` (`no mapping for XY; suggested <cwd> (<evidence>)`) and
  surfaced on `WebhookDelivery.routeSuggestion`; **Accept** (`POST .../routes/:routeKey/accept`)
  writes the explicit `projectMap`/`planMap` row, stamps `confirmed_at`/`confirmed_by`, and
  writes an `auditConfigChange` line, while **Dismiss** (`POST .../routes/:routeKey/dismiss`)
  suppresses the suggestion. Under `'auto'`, only an `'unambiguous'` match routes automatically
  (recording `auto-routed via <source>: <cwd> (<evidence>)` on the delivery row and auditing the
  first auto-route); anything `'ambiguous'` falls back to `'suggest'`.

**A mapping row can name another agent server** (PA-171). One webhook and one Jira URL can now
reach several machines. `JiraProjectMapEntry` / `BambooPlanMapEntry` carry an optional `hostId`
(a Hub host id; absent means this server, so every existing row is unchanged), and so does the
webhook's top-level target (`webhooks.host_id`). Everything up to the route is exactly as before:
signature over raw bytes, freshness, the idempotency insert, filter, route, caps, overlap, render.
Past that, a remote route runs a different composite: `RemoteRunExecutor` (`runs/remote.ts`)
calls the Hub's `/mcp` through `HubDispatchClient` (`runs/hub-dispatch.ts`):
- `dispatch_coding_task` starts a coding run, or `dispatch_pocket_task` for a `pocket:` agent on
  that host.
- `dispatch_prompt` sends a per-issue follow-up.
- A loop of short `wait` polls settles it, reporting into the same row through a sink.

The credential is a `webhook`-kind Hub MCP token the Hub mints for this backend, `dispatch` only,
limited to the hosts allowed on the Hub page. It is stored as `secret-box` ciphertext by
`WebhookRoutingStore`, written only by the Hub or a cookie session to `POST /api/webhook-routing`,
and never returned. The rules that carry the design:
- **Containment is the target's.** A remote `cwd` cannot be checked here. The route checks that it
  is an absolute path and that the host is on the Hub's list for this server
  (`remote_host_not_allowed`). The target's own `start_session` re-resolves it against its own
  folders. A row naming this server's own Hub id is local, containment included. The agent is
  checked locally only when some target is local. `current-branch` cannot cross
  (`remote_worktree_mode`), because the target creates its own worktrees: a Jira
  component-shared `feature/<component>` branch (already sanitized by
  `resolveComponentBranchName`) is passed as an explicit `branchName` so the target
  creates or reuses `.worktrees/feature-<component>` (serialized by the target's
  `promptQueue`); without a component, `branchBase` is minted here from the webhook
  name and the *validated* subject key and the target mints a fresh suffixed branch.
- **No local fallback.** A dispatch can fail because routing is not set up here, the Hub is
  unreachable, it rejects the token, it refuses the host, or the target refuses the folder. Each
  fails the delivery with its own reason, answered 2xx and retryable (PA-125). "Route XY to mac01"
  and "mac01 is down" are different situations, for the reason an unmapped project is filtered
  rather than run in the default `cwd`. A refusal that names a cap (the target's per-client
  session cap, the Hub's `DispatchLimiter`, matched by `remoteCapRefusal`) is `throttled`.
- **Settling asks the target, never a clock.** `awaiting_approval` keeps the delivery `running`
  (`remoteState`) with no timeout, like a local run parked on an approval. A transport failure
  backs off and asks again, because the Hub restarting says nothing about the work on the target.
  Only `complete`, `ended`, a gone session or routing switched off settles it. The polls are short
  (a one-second `wait`, then a sleep) because the Hub's `DispatchLimiter` counts wait calls in
  flight: a held 60-second wait per remote run would lock the Fleet coordinator out of a busy
  host.
- **A restart resumes waiting.** `remote_ref` (`session:` / `chat:` on `remote_host_id`) is
  persisted before the loop starts. `markStaleWebhookDeliveriesFailed` leaves a row that has one,
  `init()` re-attaches a waiter, and the 30 s sweep is the backstop. A row with a host and no ref
  that is not mid-dispatch never reached its target and is failed.
- **Caps.** A remote run counts against its own webhook's `max_concurrent` (`isRunActive` is true
  while its row is open) but not the global webhook budget. That budget keeps *local* session
  slots free for a human, and a remote run holds none here. The target's caps and the Hub's
  limiter apply on top.
- **per-issue.** `webhook_issue_sessions.host_id` joins PA-26's agent rule in `ownsConversation`:
  a conversation lives on one host, so a host change drops the row and starts fresh (logged as
  such), and NULL means this server. The next delivery on the same host is `dispatch_prompt`
  into the cached `session:` / `chat:` ref; the target's `send_prompt` resumes a finished session
  itself and returns the new id, which becomes the issue's conversation. A ref the target no
  longer has (`No session …`) is forgotten and the run starts fresh.
- **Approval is the target's** (see the eighth override in the invariants list). Nothing here
  carries the webhook's `skipPermissions` across: the remote run starts with
  `skip_permissions_enabled = 0` on its row, and only the target's own answer
  (`StartSessionResult.skipPermissionsEnabled`) can set it. So history never claims a bypass that
  did not happen.

The delivery's `sessionId` / `plannerChatId` are ids *on that host*, linked through the Hub at
`#/h/<remoteHostId>/s/<id>`. A Pocket Agent model id is a `planner_models` row on *this* server
and so is not sent; the remote Pocket Agent's own default runs. Known limitations: PA-170's
detection only ever proposes local folders, so `hostId` is set by hand; a Jira `agent:` label is
still resolved against this server's own registry; and `effort` does not cross the Hub's
`dispatch_coding_task`.

Known limitations, both inherited and made worse: per-delivery worktrees are not
garbage-collected either, and a busy Jira project creates them far faster than a nightly job
does — the editor says so. And `webhook_issue_sessions` is a cache, so a pruned row means the
next event on that issue starts a fresh conversation rather than continuing one — as does an
agent change (PA-26), which drops the row: it holds one conversation per subject, so switching
the label back later starts a third rather than rejoining the first. A pocket run
inherits none of the worktree problem (a planner workspace is app-owned scratch space, reused
rather than multiplied) but does inherit the cache one: a pruned row starts a fresh chat.

#### Review-loop orchestration for a single ticket (PA-198)

A local Jira webhook can opt into an automated coding → review → rework loop driven by a Pocket
Agent **orchestrator** (`webhooks/review-loop.ts`, `ReviewLoopService`, config on
`WebhookConfig.reviewLoop` persisted in `webhooks.review_loop_json`), without using Jira
transitions as a signaling channel:

- **When it engages:** only when `reviewLoop.enabled` is true AND the Jira ticket carries the
  configured trigger label (default `ai-review`), `agent-ready`, AND implementation approval (an
  `approve`/`approved`/`approval` label or a non-agent human comment matching `"go ahead"`,
  `"approve"`, `"approved"`, or `"fix it"`, rejecting negations, conditionals, and questions such as
  `"Should I approve this ticket?"`). Without `ai-review` or before approval, deliveries follow the
  standard webhook path unchanged.
- **Worktree and worker reuse:** `WebhookService.dispatchReviewLoop` resolves the ticket's
  worktree identically to a standard `per-issue` coding delivery and keeps `webhook_issue_sessions`
  pointed at the coding worker (never the orchestrator chat). If a pre-approval coding conversation
  already exists for the ticket, its session ID is passed to the orchestrator to continue via
  `send_instruction` rather than spawning a second worker — except when `workersInheritSkipPermissions`
  is off and the pre-approval session already ran with `skipPermissionsEnabled`, in which case a
  fresh supervised worker is started instead; rework rounds likewise reuse that same worker session.
- **Cross-family reviewer selection:** `packages/protocol/src/model-family.ts` (`inferModelFamily`,
  `selectReviewLoopReviewer`) picks the first entry in the webhook's ordered reviewer list whose
  model family differs from the worker's (classifying custom Claude providers strictly by model,
  never assuming Anthropic). Selection is authoritative on the server: `beforeStartCodingSubagent`
  confines every role (worker and reviewer) to `loop.worktree_cwd`, pins the worker to
  `loop.worker_agent`, pins the reviewer to the server-selected entry from `cfg.reviewers`, and
  re-checks `structuredAgentProblem` (`allow_unattended`) on every spawn. If none differs in family,
  the first entry runs and `onBeforeDeliverCodingSubagent` enforces the opening bold warning
  `**⚠ Same-model-family review: <reviewer> reviews <worker>.**`.
  A reviewer's verdict is judged from its **whole** final message (`lastMessageFullText`, passed
  to `onBeforeDeliverCodingSubagent` as `fullText`), never from `lastMessageSummary`'s `## RESULT`
  section alone: every subagent prompt carries PA-76's `## RESULT` trailer, a reviewer writes its
  verdicts above it, and judging the trailer alone dropped every verdict (PA-213, both review loops).
- **Durable ledger & server-enforced caps:** `review_loops` (keyed by `(webhook_id, issue_key)`)
  stores the orchestrator chat ID, worktree path, worker and reviewer session IDs, `round` /
  `max_rounds`, durable `actions_used` / `max_actions` (`(maxRounds + 1) × 2`, replacing the
  3-action wake-turn cap), `state`, `last_reviewer_family`, `last_review_verdict`, `max_rounds_hit`,
  `workers_skip_permissions` (updated bidirectionally from the worker session's actual
  `skipPermissionsEnabled` flag), `current_labels_json`, `bot_comment_ids_json`,
  `jira_transitioned_in_review`, `jira_removed_agent_ready`, and the pre-review git baseline
  (`reviewer_baseline_head`, `reviewer_baseline_status`, `reviewer_baseline_refs`). The orchestrator
  reads it via the read-only `get_review_loop` tool so it survives compaction and PA-199 restarts.
  `start_subagent_session` refuses `kind: 'pocket_agent'`, refuses any spawn once the loop is in a
  terminal state, always runs reviewers supervised (`skipPermissions: false`, never inheriting
  `workersInheritSkipPermissions`), and refuses reviewer spawns past `maxRounds` (whether
  `role: 'reviewer'` or `role` omitted once a worker exists); `send_instruction` refuses terminal
  states, refuses while `state === 'awaiting_reviewer'`, and allows ONLY `loop.worker_session_id`
  (or a session sharing `worker_agent_session_id` in the same worktree and pinned agent). Final
  `max_rounds_reached` vs `completed` state is derived durably from `max_rounds_hit` and
  `round >= max_rounds && last_review_verdict !== 'approved'`; when Jira MCP tools are enabled on the
  orchestrator workspace and the loop finishes without removing `agent-ready`, the server removes it
  itself (`removeAgentReadyLabel`: reads the live labels and status with `jira_get_issue`, updates
  `jira_transitioned_in_review` when the status is reported, writes back all but `agent-ready` with
  `jira_update_issue`, honours `jiraMcpRegistryId`, and fails closed if the registry is ambiguous or
  the labels cannot be read, because `labels` replaces the whole list). The delivery
  stays open meanwhile so the bot's own label change falls inside PA-197's echo window, and an `info`
  notice says the server did it, so the person can re-add the label for a fresh loop without removing it
  first. Whatever it could not complete (the `In Review` transition is still the model's) gets a visible
  `warn` notice and a warning on the delivery row.
- **Read-only reviewer verification:** before every reviewer run, the server records `HEAD`,
  `git status --porcelain --untracked-files=all`, and a worktree-aware ref snapshot (`symbolic-ref HEAD`,
  `git worktree list --porcelain`, and `git for-each-ref`) through `execSafeGit` (`git/safe-git.ts`) and
  **refuses** to start the reviewer if no baseline can be captured. Post-review diffing (`diffGitTreeRefs`)
  ignores local branches checked out in *sibling* worktrees (at baseline or after, never ignoring the
  reviewed worktree's own branch) and unrelated remote-tracking refs (`refs/remotes/*` other than the
  reviewed branch's own short name) so concurrent epics, review loops, commits, worktree operations, or
  `git fetch`/`push` in other worktrees of the same repository never cause false-positive halts, while
  still catching `HEAD` detachment/switching, pushing or mutating the reviewed branch, and rogue branch,
  tag, note, or stash mutations (naming the changed ref(s) in the halt reason). While
  `state === 'awaiting_reviewer'`, `RunQueue` holds the worktree occupied
  (`reviewLoops.awaitingReviewerTreeRoots()`) so queued work cannot enter the tree during async
  post-review verification. Any mismatch immediately halts the loop (`state = 'reviewer_modified_tree'`),
  suppresses the mailbox wake, appends an error notice to the orchestrator chat, sends a
  privacy-safe Web Push, and settles the delivery as `failed`.
- **PA-197 echo, live-loop human forwarding & PA-199 restart integration:** enabling `reviewLoop`
  requires a non-empty `filter.excludeActors` at the route so orchestrator Jira activity is
  suppressed as echoes during live loops and within post-settle `echoGraceSeconds`. Live-loop
  detection and synchronous dispatch claiming (`ReviewLoopService.tryClaimDispatch`) run **before**
  async routing and `capReason`, so human updates during a live loop are never throttled even under
  `maxConcurrent: 1`, and concurrent qualifying deliveries race cleanly into a single orchestrator
  chat with zero orphaned chats. Forwarded human Jira updates are sanitized via
  `sanitizeUntrustedText`, fence every untrusted field (`actor`, `changedFields`, `labels`, and
  `comment.body`) inside nonce-delimited `<<<JIRA …>>>` blocks, and are delivered through the
  durable idle **`planner_mailbox`** (`kind: 'jira_event'`), never steering `planner_prompt_queue`
  (preserving the PA-122 invariant). `ReviewLoopService.onOrchestratorTurnFinished` fires from
  `PlannerChatService.drainNext` after `endTurn()` clears `activeTurns`;
  `DurableTurnsService.prepareBoot()` preserves open review-loop delivery IDs and reconciles
  unresumable orphaned loops (including any loop stranded in `awaiting_reviewer` with no watch row,
  releasing `awaitingReviewerTreeRoots()`) after boot recovery.

#### Epic orchestration mode on a Jira webhook (PA-200)

A Jira webhook can also opt into **Epic orchestration** mode (`webhooks/epic-orchestration.ts`,
`EpicOrchestrationService`, config on `WebhookConfig.epicOrchestration` persisted in
`webhooks.epic_orchestration_json`), extending PA-198's orchestrator/mailbox/ledger core across all
child tickets of an Epic:

- **When it engages & explicit failure on misconfiguration:** engages for `Epic` issue-type
  deliveries carrying `agent-ready` AND implementation approval (`approve`/`approved`/`approval`
  label or non-agent human approval comment). Before approval, today's Epic planning template
  (`JIRA_PROMPT_TEMPLATE_EPIC`) runs unchanged. Checked before PA-198 `reviewLoop` and before
  remote-host routing so an approved Epic with `ai-review` never falls into single-ticket review
  mode, and an approved Epic routed to a remote host or missing `orchestratorAgent` fails
  explicitly instead of falling through to a standard coding run. Enabling `epicOrchestration`
  requires non-empty `filter.excludeActors` (re-validated on `PATCH` even when only `filter`
  changes), and `epicLinkFieldId` is validated strictly as `Epic Link` (default, querying
  `"Epic Link" = KEY OR parent = KEY` and automatically retrying once with `parent = KEY` if the
  first page errors on a Cloud-style Jira that has no `"Epic Link"` field), `parent`
  (`parent = KEY`), or `customfield_<digits>` (`cf[<N>] = KEY OR parent = KEY`).
- **Server-minted epic worktree, fresh `base_commit`, & one-agent-per-tree concurrency:**
  `WebhookService.dispatchEpicOrchestration` always creates or reuses a `new-branch` worktree whose
  branch (`epic/<key>`) is minted strictly from the validated `epicKey` (`mintEpicBranchName`) —
  never from Jira summary, component, or model text — and always re-captures `base_commit` from
  current `HEAD` on every new run (including reused worktrees) so prior-run commits are never
  re-attributed. The orchestrator runs in its own Pocket Agent workspace; only child workers and the
  epic reviewer run inside the epic worktree sequentially. Both `beforeStartCodingSubagent` and
  `beforeSendInstruction` refuse in terminal states, while `awaiting_worker` / `awaiting_reviewer`,
  or whenever `busyTreeRoots()` / `awaitingReviewerTreeRoots()` includes the epic tree. Live-epic
  detection runs **before** `evaluateJiraFilter` (applying `excludeActors` echo filtering first) and
  `capReason`, syncing `current_labels_json` (`syncObservedLabelsForLiveEpic`) on live webhook
  deliveries (`trigger === 'delivery'`, skipped on `retry` / `test` triggers so stale replayed
  payloads cannot overwrite observed labels) even when a human removes `agent-ready` mid-epic,
  while synchronous dispatch claiming (`tryClaimDispatch`) prevents concurrent qualifying deliveries
  (`Promise.all`) from racing into duplicate chats. Forwarded human updates are sanitized via
  `sanitizeUntrustedText`, fully fenced inside `<<<JIRA …>>>` blocks, and delivered via the durable
  idle `planner_mailbox` (`kind: 'jira_event'`) rather than steering `planner_prompt_queue`
  (preserving PA-122). While an epic orchestration or review loop is live,
  `buildWorkflowAuthorizationNote` (`planner/chats.ts`) injects a server-authored authorization note
  strictly from server-owned DB rows into the `system` prompt (and `context-preview`), so the model
  never confuses server-verified pre-authorization with untrusted `<<<JIRA …>>>` content in the
  `user` turn or lets general interactive-chat confirmation preferences pause a bot-reported ticket.
- **Server-side Jira prefetch (`prefetchMode: 'verified'`) vs. visible unverified fallback:** when
  a Jira MCP registry exposing `jira_search` is available to the orchestrator workspace (bound via
  `jiraMcpRegistryId`, or the sole enabled Jira MCP registry when unset),
  `prefetchChildrenFromJira()` builds the JQL from `epicLinkFieldId` (retrying once with
  `parent = KEY` when the default `"Epic Link" = KEY OR parent = KEY` query errors on page 0) and
  pages with `limit: 50` + `start_at` BEFORE Turn 1. It parses both `mcp-atlassian` snake_case
  (`inward_issue` / `outward_issue`, flattened fields, `status.category === 'Done'`) and raw Jira
  REST camelCase shapes, fails the delivery explicitly if `total > MAX_EPIC_ORCHESTRATION_CHILDREN`
  (50), if results truncate, or if Jira returns **zero children** (naming the JQL in the error,
  since an approved epic with 0 children is almost certainly a misconfigured `epicLinkFieldId`), and
  builds the orchestrator prompt **after** prefetch so verified runs (`jira_verified = 1`,
  `plan_locked = 1`) are instructed not to call `setPlan`. Done takes precedence over `agent-ready`
  so dependents of an already-Done child are never blocked forever. Blockers pointing to issues
  **outside** the epic are checked against their link status: Done outside blockers are treated as
  satisfied, while open outside blockers mark the child `blocked` (`Blocked externally by <KEYS>`)
  so it is refused on dispatch and reported on the child & epic while independent children proceed
  unblocked. When an epic settles with any `blocked` child or any `pending` child waiting on a
  blocked/unfinished dependency, `onOrchestratorTurnFinished` settles with a **partial-outcome
  warning reason** (persisted on `epic_orchestrations.error`, `webhook_deliveries.reason`, and an
  orchestrator chat `warn` notice — never a clean `reason: null` `succeeded`), posts the blocked
  children and blockers directly on the epic ticket via Jira MCP (`postBlockedChildrenSummaryOnEpic`),
  and suppresses the `In Review` handoff warning so the epic is not closed out prematurely; a
  blocked child needs a fresh run by re-adding `agent-ready` on the epic once its blocker is Done.
  When Jira MCP prefetch is unavailable or errors (`prefetch_mode = 'unverified'`, `jira_verified = 0`), the
  server sanitizes `prefetch_note` (fencing it in `get_epic_ledger`, the prompt, and the chat `warn`
  notice), logs a warning, and records the reason on the ledger and delivery: in **unverified mode**,
  initial child keys, labels, and `dependsOn` come from the model (not server-verified against Jira),
  while neither `setPlan` nor `childUpdates` may set `skipped_done` (server-only from observed Jira
  Done), `skipped_agent_ready` is terminal, `childUpdates` cannot forge server-owned states
  (`pending`, `skipped_done`, `in_progress`, `awaiting_worker`, `in_review`), mark
  `complete`/`needs_changes` without a finished worker, or clear `failed`, cross-project keys and
  missing `dependsOn` keys are refused, and `max_actions` (`children × (maxRounds + 1) × 2`) freezes
  after initial `setPlan` (allowing shrinks only). Commits are detected strictly on the epic branch
  via `git log <baseCommit>..HEAD --fixed-strings --grep='[<CHILD-KEY>]'`, worker turns ending with
  `turn_complete.isError === true` mark the child `failed`, and `get_epic_ledger` fences untrusted
  child summaries, `prefetchNote`, and error text with a per-call nonce.
- **Scoped Jira MCP allowlist & handoff warning:** mirrors PA-198 Round 3 — mutating Jira MCP calls
  are refused in terminal states, use strict `mcp-atlassian` parameter allowlists (`body` on
  comment/edit, `transition_id` + `comment` on transitions, `fields.labels` on updates), and are
  scoped strictly to `epic_key` + server-verified children in verified mode, or to **`epic_key`
  only** in unverified mode (never unconfirmed model-supplied children). `jira_update_issue`
  unconditionally refuses including `agent-ready` in proposed labels and refuses adding any other
  protected trigger/approval label (`approve`, `reviewTriggerLabel`) not already present in
  server-observed labels; `jira_edit_comment` is restricted to `bot_comment_ids_json` authored by
  this orchestrator during the current run; and settling without `In Review` transition or
  `agent-ready` removal on the epic (when Jira MCP is enabled) appends a visible `warn` notice and
  delivery warning reason.
- **A re-run continues the previous run's delivered work (carry-over).** Re-adding `agent-ready`
  (the documented way past an external blocker) starts a fresh run that clears the ledger, and the
  prefetch used to rebuild every child from Jira alone, where only *Done* counts as finished — so
  children the last run had delivered (Jira *In Review*) came back `pending` with no commits, gated
  their dependents forever, and could not be repaired (`in_review` is server-owned, and the settled
  run's ledger is frozen). `openOrResetOrchestration` now snapshots the previous run's `in_review` /
  `complete` children (in memory, `carryoverChildren`, along with the previous run's `base_commit`)
  and the verified prefetch keeps one — state, commits, worker session/agent/model and verdict —
  unless it is Done or `agent-ready` in Jira (Jira's "To Do" is not consulted: workers never
  transition children, so delivered ones stay To Do), and only while delivery is still evidenced in
  the epic worktree's `HEAD`: first by exact ancestor check (`git merge-base --is-ancestor`), and
  when a branch was rebased/merged between runs (rewriting SHAs, prod PA-280), by scanning
  `<merge-base(prevBaseCommit|prevSha, HEAD)>..HEAD` (excluding merges and `Revert` commits) for
  `[<childKey>]` or an exact subject match against the previous run's commits, replacing
  `commits_json` with the live rebased SHAs. A reset/discarded branch matches neither and drops it,
  and the `merge-base` lower bound ensures pre-epic commits on the base branch are never matched.
  Carried children count toward the action budget (a review can send them back for rework) and
  are never re-dispatched. `base_commit` still advances per run; the carried commit lists are what
  keep the epic-wide review pointed at the earlier children. Unverified mode does not carry over.
- **An orchestrator turn that ends with nothing in flight is not a finished epic.** If children
  are still deliverable (`pending` with every dependency finished, or `needs_changes`) and the
  action budget is not spent, `onOrchestratorTurnFinished` keeps the run `running` and the
  delivery open. It appends a `warn` notice (`Epic <KEY> is waiting: …`) and sends a push to
  `/#/planner/<chatId>`. A reply in the chat continues the same run, and interrupting the chat
  (including `POST /api/planner/chats/:id/interrupt` while idle via
  `interruptWaitingOrchestration`) ends it (`failed`). The boot orphan sweep leaves such an epic
  alone. It used to settle as `completed`: on prod (PA-264, 2026-12-11) the orchestrator stopped
  to ask for confirmation, the epic closed with all 15 children `pending`, and the person's reply
  was refused.
- **Parked approvals on the shared worktree:** when a child worker pauses on a human tool
  approval, `onWorkerPermissionChange` records `pending_approval = 1` in the child ledger, posts an
  info notice in the orchestrator chat, and sends a privacy-safe Web Push linking to
  `/#/s/<id>` (coalesced via `tag: approval-<id>`) without timing out or auto-approving. Because all
  workers share one epic worktree, independent children wait until a human answers or terminates the
  parked worker.
- **Optional epic-wide review loop (`ai-review`):** if the epic carries `ai-review` (or
  `reviewTriggerLabel`), the server authoritatively selects one read-only cross-family reviewer
  from `cfg.reviewers` (`selectEpicReviewer` across all participating child workers, with PA-198's
  bold same-model-family fallback warning) after children finish. Reviewers NEVER inherit
  `workersInheritSkipPermissions` (`skipPermissions: false`), fail closed if the pre-review
  `execSafeGit` snapshot (`HEAD`, `git status --porcelain --untracked-files=all`,
  `git for-each-ref`) cannot be captured or is missing on delivery, are matched strictly by
  `reviewer_session_id === sessionId` (with late-finishing earlier-round reviewers recorded in
  `reviewer_session_ids_json` ignored so they never take the worker branch), halt with
  `reviewer_modified_tree` on any change, and persist `max_rounds_hit` + `last_review_verdict` in
  SQLite so `max_rounds_reached` survives restarts. Without `ai-review`, starting a reviewer is
  refused and the epic finalizes directly to `In Review` with `agent-ready` removed.
- **PA-197 echo & PA-199 restart integration:** `epic_orchestration_echo_keys` records the epic and
  every prefetched/registered child (pruning settled rows older than 24 h via
  `pruneSettledEpicEchoKeys`), preserving prior-run settled timestamps across re-runs without
  blocking child deliveries under `overlapPolicy: 'skip'`. `DurableTurnsService` preserves live epic
  deliveries across boot, re-activates the active child worker or reviewer, reconciles any epic
  stranded in `awaiting_reviewer` without a watch row (releasing `awaitingReviewerTreeRoots()`), and
  wakes the orchestrator via the persistent mailbox.

### The directory queue (PA-11)

`runs/queue.ts` (`RunQueue`) serializes work that would otherwise share one **working tree**.
Two agents editing one checkout corrupt each other — a hazard `CronOverlapPolicy`'s own doc
comment recorded long before anything enforced it, and one the webhook path hits for real: a
Jira **component** maps to a *fixed* branch (`feature/<component>`), so two different issues in
one component deliberately resolve to the same worktree, and `worktreeMode: 'none'` runs every
delivery straight in the project folder.

It lives in `runs/` beside the executor, and for the same reason: **the directory does not
belong to the webhook.** A cron job, the planner's `send_instruction` and a human typing in a
chat all start work in the same trees, so a queue owned by one trigger could not see the others
— and observing every session is the entire point. Producers register a `QueueStore` (a
`RunSink`-shaped split: `WebhookService` writes `webhook_deliveries`, `PromptQueueService`
writes `session_prompt_queue`, and `RunQueue` never touches a table). One instance is shared;
`WebhookService` happens to construct it and exposes it as `runQueue`.

**The key is the working tree, and it is not a containment test.** `treeRootOf`
(`git/worktree-paths.ts`) rolls a cwd up to its worktree root, so a session in
`<tree>/apps/server` occupies `<tree>` — but a run in `<project>` does *not* block one in
`<project>/.worktrees/x`. Those are separate checkouts, and blocking across them would
serialize the very parallelism worktrees exist to provide. Same tree, or no conflict. Runs that
mint their own directory (`current-branch`, or `new-branch` with a per-run minted name) get **no
key at all** and never queue. Neither does a run routed to another host (PA-171): its tree is on
that machine, whose own `start_session` goes through *its* `PromptQueueService`. The delivery shows
`queued (remote)` when the target says so, and a key here would only block a local tree the run
never touches. `worktreePathFor` is exported and used by both
`WorktreeService.create` and the key computation, because the queue names a directory before it
exists and two copies of that formula would eventually disagree.

**Occupancy is derived, never leased.** A tree is busy because a live structured session rooted
in it is mid-turn (`SessionManager.busyTreeRoots`, from `busySince`), not because a row says so.
Three things follow: a crash cannot strand a lock (after a restart nothing is mid-turn, so every
tree is free); "concludes" means exactly `turn_complete`, so a session that is alive but waiting
for you is *not* a holder — which is the boundary the ticket asked for; and the start-window
grant that `tryAcquire` records is handed back by `RunQueue.started` the moment a session
exists, because a grant that outlived a session killed unnoticed would block the tree with
nothing left to release it. `tryAcquire` is synchronous from check to claim and **must stay
that way** — an `await` between the two hands one tree to two runs.

**There is no timeout, anywhere.** A run parked on an unanswered approval is genuinely still
working, so it keeps its tree and the queue waits indefinitely. That is the standing
no-decay-into-allow rule, not a bug: the answer is that every waiter is visible in the project
tree and individually cancellable. Depth caps (`DEFAULT_MAX_QUEUED_PER_KEY`,
`DEFAULT_MAX_QUEUED_TOTAL`) bound a bulk-edit burst; the pump runs on a session going idle
(`SessionManager.onTreeIdle`) with the existing 30s webhook sweep as the guaranteed backstop, so
a queue can be late but never stuck.

`WebhookDeliveryStatus` gains `queued`, and it is a **third class** of row — in neither
`OPEN_DELIVERY` nor `NOISE_STATUSES`. Every consumer of those two had to be checked: a waiter
holds no session so it must not count against `capReason` (a queue that throttles itself), must
not be force-failed by `markStaleWebhookDeliveriesFailed` at boot, and must never be pruned
(that would discard work already answered 202) — but it *must* be visible to
`hasActiveRunFor`, or a third delivery jumps the line. `queued_spec_json` freezes the fully
resolved run, prompt included, because `storePayloads` may be false and re-resolving later would
re-decide the agent, model and branch. Per-webhook `directoryPolicy` (`queue` | `allow`)
governs the gate, defaulting to `queue` **and backfilled to it for existing webhooks** — a
deliberate behaviour change approved on the ticket, on the grounds that the previous behaviour
was the absence of any check rather than a considered `allow`, and that queueing loses nothing.
It is orthogonal to `overlapPolicy` (which gained `queue` as a third value, webhook-only): that
one is scoped to a webhook's own conversation, this one to a directory anything can be working
in. The gate order is `filter → route → caps → overlap → render → directory → run`.

**A human's own prompt queues too, under stricter rules.** `sessions/prompt-queue.ts`
intercepts `case 'prompt'` in `ws/index.ts`: if a *different* session is mid-turn in the same
tree, the message is persisted, the client is told (`prompt_queued`, replayed on attach beside
`pendingPermissions`), and it goes in when the tree frees. It must never be silent, never be
lost, and always be escapable — `force` sends it anyway and is the **only** override of tree
occupancy in the app, deliberately available only here, where a person is present to own the
consequence. A webhook's "run next" merely reorders waiters. A full queue *sends* a human's
message rather than dropping it: the cap exists to bound a machine-generated burst, and a person
pressing send is not that. An attached image is not persisted — `ws/index.ts` has already
written it into the workspace and named it in the prompt text, and a 7 MB base64 row does not
belong in a database that otherwise holds metadata.

`ProjectInfo.queued` surfaces waiters as a synthetic, collapsible **"Queued"** group in the
project tree, modelled on `ProjectList`'s existing "Deleted worktrees" group rather than on a
`ProjectInfo` — a waiter is not a directory and has no chats. It is filed against the tree that
is actually blocked, so a queue behind a component worktree appears under that worktree's row,
and it vanishes on its own when the array empties. `debounceSeconds` was **removed** in the same
work: it was stored, editable and displayed, and delayed nothing whatsoever (its timer map was
only ever cleared, never populated), and the queue now covers the burst it was meant to smooth.

## Invariants

- **A scheduled job is always a structured session.** Enforced at the route
  (`routes/cron.ts` rejects an agent whose `transports` lacks `structured`), not merely
  defaulted, and `CreateCronJobRequest` has no `transport` field at all. Delivering a prompt to
  a terminal session means writing keystrokes into a TUI with no readiness signal and no way to
  tell a finished turn from a hung one — exactly the judgement `terminal/classifier.ts` is
  forbidden from making.
- **The scheduler never catches up on a backlog.** A firing more than `CATCH_UP_GRACE_MS`
  (1 hour) late records **one** coalesced `skipped` run and rolls forward from now
  (`cron/index.ts`). A week offline for an hourly job would otherwise fire 168 agents at boot —
  which is what the obvious `while (next <= now)` loop does — and recording all 168 as rows just
  moves the storm from processes into the run list. Inside the grace window it fires once, so a
  `systemctl restart` at 08:59:58 does not lose the 09:00 run.
- **A wedged run is detected by asking whether its session is alive, never by a timeout.** The
  overlap check counts only runs whose session is still `starting`/`running`. A "stale run"
  timeout would kill a legitimately long turn, and a run parked on an unanswered approval is
  *genuinely still running* — force-failing it is the same disrespect for an undecided decision
  the no-timeout rule exists to prevent.
- **A repeating job must never store a literal git branch name.** `branchMode: 'new'` with a
  fixed name succeeds exactly once and then throws `branch_exists` forever, so
  `cron/index.ts` mints `<slug>-<YYYYMMDD-HHmm>-<hex>` per run, stamped in the job's own zone.
- **Deleting a scheduled job keeps its run history.** `cron_runs.job_id` is `ON DELETE SET
  NULL`, and `job_name`/`agent` are copied onto every run row so an orphan still describes
  itself — the same discipline that stops "Remove" from deleting a transcript. `session_id` is
  deliberately *not* a foreign key: `pruneOldSessions` and `SessionManager.forget` delete
  session rows out from under it, so a CASCADE would quietly destroy history and a RESTRICT
  would make pruning fail.
- **A webhook's `agent` has one value space, and only the route knows what is in it.** A
  coding-agent id and a Pocket Agent (`pocket:<plannerWorkspaceId>`) are both legal values of the
  same string (PA-10), so nothing downstream may infer the run kind from the *saved* `hook.agent`:
  a Jira `agent:` label can move a single delivery across that boundary in either direction, and
  `WebhookService.resolveAgent` is the one place that decides. The schema still validates only a
  bounded string, because which coding agents exist lives in the registry and which Pocket Agents
  exist lives in `planner_workspaces` — `webhookAgentProblem` checks whichever applies, and it is
  a *branch*, not a relaxation: the structured-transport requirement is meaningless for a planner
  chat, so what replaces it is "this planner workspace still exists". Cron is deliberately **not**
  widened; `CreateCronJobRequest` still accepts a coding agent only, and doing otherwise is its
  own decision with its own disclosure work. PA-26 adds the downstream half of this: a
  `per-issue` conversation is **owned by the agent that has been having it**, recorded in
  `webhook_issue_sessions.agent`, and a delivery whose effective agent differs starts a fresh one
  rather than resuming — an `agentSessionId` (or a Pocket Agent chat) is not portable across
  agents, so the old behaviour ignored the label exactly where it mattered most. `NULL` there
  means *unknown* and continues as before, never "mismatch".
- **A webhook delivery is authenticated over the raw request bytes, in constant time.**
  HMAC-SHA256 of the body exactly as received — never of a re-serialized parse, which validates
  cleanly in a unit test with canonical JSON and then fails on every real Jira payload, because
  `JSON.stringify` preserves key order but not whitespace, unicode escaping or number
  formatting. `routes/webhook-delivery.ts` therefore replaces its own content-type parsers
  inside its own plugin scope, and comparison goes through `safeTokenEqual`, which sha256s both
  sides first so a truncated or non-hex signature is a mismatch rather than a throw out of
  `timingSafeEqual`. The bearer fallback exists for senders that cannot sign, is off unless
  chosen per webhook, and authenticates nothing about the body.
- **Unknown slug, disabled webhook and bad signature are one response.** Same status, same
  body, and an HMAC against a dummy key on the unknown-slug path so timing does not answer what
  the status refuses to. `filtered` and `duplicate`, by contrast, answer 2xx: they succeeded,
  and a 4xx only makes Jira retry harder. Nothing here answers 5xx once the body has been read,
  because Jira Data Center does not retry and a 5xx loses the event permanently.
- **Replay is stopped by the body, never by the header.** `X-Atlassian-Webhook-Identifier` sits
  *outside* the signature, so keying idempotency on it means a captured delivery replays forever
  with a fresh identifier: the HMAC still verifies, the uniqueness index never fires, and an
  agent starts every time. The key is `sha256(rawBody)`, unique per webhook, and the insert *is*
  the claim — no read-then-write race, and durable across a restart as an in-memory set is not.
  The payload's own `timestamp` *is* inside the signature, so it is trustworthy where present;
  it is checked against a window with the observed skew logged on rejection, because
  "webhooks stopped working" with no diagnostic is the failure mode of a clock check.
- **Jira text is data, and it is fenced as data.** Only an enumerated allowlist of fields
  reaches the renderer — never a generic path walker, or any Jira admin, custom field or
  marketplace plugin could push content into the prompt through a path nobody reviewed. Free
  text is stripped of control, zero-width and bidi characters, truncated, and wrapped in a
  per-delivery nonce fence whose opener is removed from the content *first*, which is what makes
  the fence unclosable from inside. **The fence lowers the hit rate; it is not a boundary** —
  the boundary is the approval toggle and the worktree. Untrusted text reaches the prompt body
  and nothing else: not the branch name (minted server-side from the *validated* issue key, for
  the reason the repeating-job invariant already gives), not a path, not a session title, not a
  command.
- **Jira can never consume the last of `maxSessions`.** A webhook has no natural rate ceiling
  the way a cron ticker does: one bulk edit is hundreds of signed, filtered, entirely legitimate
  deliveries. Per-webhook and global caps hold the total strictly below `maxSessions` with slots
  reserved for a human, and a delivery over a cap is recorded and answered 2xx rather than 429 —
  a 429 provokes Jira's retry storm and eventually gets the webhook disabled at Jira's end.
  Both caps exclude the asking delivery's own row, because unlike a cron firing that row is
  inserted *before* the caps are checked (the insert is the idempotency claim), and counting it
  made every delivery throttle itself.
- **Deleting a webhook keeps its delivery history.** `webhook_deliveries.webhook_id` is
  `ON DELETE SET NULL`, with `webhook_name`/`agent`/`skip_permissions_enabled` copied onto every
  row so an orphan still describes itself, and `session_id` deliberately not a foreign key — the
  same reasoning `cron_runs` records. `webhook_issue_sessions` and `webhook_route_cache` (PA-170)
  are the webhook tables that CASCADE, because both are caches rather than history.
- **The webhook secret exists in the database in plaintext and must not exist anywhere else.**
  HMAC is a keyed MAC, so verification needs the key material and "shown once" is a UX choice
  rather than a cryptographic one: it is returned at creation and from an explicit,
  rate-limited, logged `POST …/secret/reveal`, and never from a list or a get. Reveal and rotate
  are POSTs specifically so the Origin check covers them. The render context handed to the
  template engine has no field for it, and `x-hub-signature` plus the whole request body are on
  the logger's redact list — with bracket-quoted paths, because pino silently ignores a dotted
  path containing a dash.
- **A remote webhook run never falls back to this server, and approval is never carried across**
  (PA-171). A mapping row that names a host runs there or not at all. Not set up, Hub unreachable,
  token refused, host not allowed and folder refused by the target each fail the delivery with its
  own reason, answered 2xx and retryable. Its row starts with `skip_permissions_enabled = 0`, and
  only the target's report can change that. While its row is open it counts against its own
  webhook's cap, settles only on what the target reports, and survives a restart from
  `remote_ref`. Asserted in `apps/server/tests/webhooks-remote.test.ts` and `pnpm demo:fleet`.
- **One agent per working tree, and occupancy is derived rather than leased.** `RunQueue`
  (`runs/queue.ts`) keys on `treeRootOf` — the working tree, so a cwd below a tree root rolls up
  to it, and a run in `<project>` deliberately does **not** conflict with one in
  `<project>/.worktrees/x` (separate checkouts; blocking across them would serialize the
  parallelism worktrees exist for). A tree is busy because a live structured session in it is
  mid-turn (`busySince`), never because a row says so, so a crash cannot strand a lock and
  "concludes" means exactly `turn_complete` — a session that is alive but waiting for you holds
  nothing. The only stated claim is the start-window grant, handed back by `RunQueue.started` as
  soon as a session exists; keeping it would block a tree whose session died unnoticed.
  `tryAcquire` is synchronous from check to claim and must stay so — an `await` between the two
  gives one tree to two runs. Runs that mint their own directory take no key and never queue, and
  neither does a **Pocket Agent** delivery (PA-10): it has no cwd, no worktree and no session, so
  there is no checkout to contend for and nothing this queue's derived occupancy could observe.
  Two pocket runs in one planner workspace can still touch the same scratch files; serializing
  that would need occupancy derived from in-flight pocket runs rather than sessions. A run routed
  to another host (PA-171) takes no key here either; the target's own queue serialises it.
- **A queued delivery is a third class of row, in neither `OPEN_DELIVERY` nor
  `NOISE_STATUSES`.** It holds no session, so counting it in `capReason` makes a queue throttle
  itself, force-failing it in `markStaleWebhookDeliveriesFailed` destroys work already answered
  202, and pruning it discards that work silently — but it *must* be visible to
  `hasActiveRunFor`, or a third delivery jumps the line. All four are asserted in
  `apps/server/tests/webhooks.test.ts`. Queueing answers **2xx immediately** and never holds the
  connection: Jira Data Center does not retry usefully, and a held connection is a timeout in
  disguise.
- **The queue has no timeout, and exactly one override.** A run parked on an unanswered approval
  is genuinely still working, so it keeps its tree and waiters wait indefinitely — the same
  no-decay rule the approval invariants state, which is why every waiter is visible in the
  project tree and individually cancellable. A webhook's "run next" only reorders waiters;
  the sole bypass of tree occupancy anywhere is `force` on a *human's own* queued prompt
  (`sessions/prompt-queue.ts`), available only where a person is present to own it (and refused
  while the target session is still in the PA-199 boot gate). **A PA-199 boot reservation only ever
  restores pre-restart occupancy; it is not a second override of tree occupancy** — direct resume
  delivery restores sessions that were already active before restart without creating new contention. A queued
  human prompt must never be silent (`prompt_queued`, replayed on attach), never be lost (it is
  persisted), and a full queue *sends* it rather than dropping it — the depth cap exists to bound
  a machine burst, and a person pressing send is not that.
- **Review-loop orchestration approvals, tool subset, target confinement, round cap, and read-only
  reviewer check are server-enforced (PA-198).** A review-loop orchestrator chat inherits the
  webhook's `skipPermissions` via the existing fifth override (`PlannerChat.skipToolApprovalsEnabled`),
  but its tool surface is restricted strictly to read-only tools, `coding_agent` subagent
  orchestration (`start_subagent_session` refuses `kind: 'pocket_agent'`, `send_instruction`,
  `stop_subagent`), and strictly allowlisted Jira mutating MCP tools (`jira_add_comment`,
  `jira_edit_comment`, `jira_transition_issue`, and labels-only `jira_update_issue`) bound to the
  operator-designated `jiraMcpRegistryId` (or sole enabled Jira registry when unset) — never `bash`,
  `write_file`, `jira_delete_issue`/`jira_create_issue`, or non-Jira mutating MCP tools even when
  pre-approved. Every mutating Jira MCP call must target `loop.issue_key` while the loop is live
  (refusing cross-ticket mutations and any mutating Jira call in terminal states);
  `jira_update_issue` accepts labels only inside `fields.labels` (refusing top-level/dual `labels`),
  unconditionally refuses setting or re-adding `agent-ready`, and refuses adding any other protected
  trigger/approval label (`approve`/`approved`/`approval`, `triggerLabel`) not already present on
  the ticket (with non-echo human Jira updates refreshing `current_labels_json` and forwarding into
  `planner_mailbox` before `evaluateJiraFilter` can drop label-removal events);
  `jira_transition_issue` allows only `{ issue_key, transition_id, comment? }` (refusing `fields`,
  `update_data`, and non-schema keys, and detecting `In Review` from `transition_id` or the JSON
  result's structured `status` field rather than description text); observing a structured `In Review`
  status on the target issue from an authorized Jira MCP registry via `jira_get_issue` or a labels-only
  `jira_update_issue` (e.g. on a re-run while the ticket is already `In Review`) also sets
  `jira_transitioned_in_review = 1`, while observing a non-`In Review` status (via MCP result, a
  non-`In Review` transition, or a live human Jira webhook) clears it back to `0` so an earlier read
  cannot stay stale; `jira_add_comment` allows only
  `{ issue_key, body, visibility? }`; and `jira_edit_comment` allows only
  `{ issue_key, comment_id, body, visibility? }` for comment IDs authored by this orchestrator
  during the current loop (`review_loops.bot_comment_ids_json`, extracted strictly from top-level
  comment ID fields). `get_review_loop` also exposes live `pendingApproval` /
  `workerPendingApproval` / `reviewerPendingApproval` status. Every
  coding subagent spawn is confined to `loop.worktree_cwd`, pinned to `loop.worker_agent` or the
  server-selected reviewer from `cfg.reviewers`, and re-checked via `structuredAgentProblem`
  (`allow_unattended`); `send_instruction` is refused in terminal states and during
  `awaiting_reviewer` and may target ONLY `loop.worker_session_id` (or a session sharing
  `worker_agent_session_id` in the ticket worktree). Subagents **never** accept a `skipPermissions`
  tool argument from the LLM: **workers** inherit `skipPermissions` only when **both** the webhook's
  `skipPermissions` AND the explicit, off-by-default `reviewLoop.workersInheritSkipPermissions`
  opt-in are enabled (refusing to reuse bypassed pre-approval workers when off, and recording actual
  worker bypass status bidirectionally on `review_loops`), while **reviewers always run supervised**
  (`skipPermissions: false`). Reviewer spawns fail closed when no git baseline can be captured and
  past `maxRounds` (with `max_rounds_reached` derived durably from `max_rounds_hit` and
  `last_review_verdict`); `RunQueue` holds the worktree while `state === 'awaiting_reviewer'`; any
  change to `HEAD`, `git status --porcelain --untracked-files=all`, or `git for-each-ref` (via
  `execSafeGit`) immediately halts the loop (`state = 'reviewer_modified_tree'`), suppresses mailbox
  delivery, appends an error notice, sends a privacy-safe Web Push, and settles the delivery as
  `failed`; and boot reconciliation clears any loop stranded in `awaiting_reviewer` with no watch
  row so `awaitingReviewerTreeRoots()` cannot hold the tree indefinitely. Enabling `reviewLoop`
  requires non-empty `filter.excludeActors`; live-loop forwarding and synchronous dispatch claims
  run before `capReason` (so human updates are never throttled under `maxConcurrent: 1` and
  concurrent qualifying deliveries never race into duplicate chats), delivering sanitized,
  fully-fenced (`<<<JIRA …>>>`) updates through the durable idle `planner_mailbox`
  (`kind: 'jira_event'`) rather than steering `planner_prompt_queue` (preserving PA-122); and
  finishing without `In Review` transition or `agent-ready` removal when Jira MCP is enabled emits
  a warning notice and delivery warning reason. Asserted in `apps/server/tests/review-loop.test.ts`
  and `apps/server/tests/webhook-template.test.ts`.
- **Epic orchestration branch minting, one-agent-per-tree locking, Jira MCP prefetch / unverified
  disclosure, scoped Jira allowlist, and epic+child echo suppression (PA-200).** Epic worktree
  branches (`epic/<key>`) are minted solely from the validated Jira epic key (`mintEpicBranchName`),
  never from Jira prose, component names, or model text, with `base_commit` freshly captured from
  `HEAD` on every run (including reused worktrees) so commit attribution is strictly scoped to
  `<baseCommit>..HEAD`. When a Jira MCP registry exposing `jira_search` is available (bound via
  `jiraMcpRegistryId` or the sole enabled Jira registry), the server pages (`limit: 50`, `start_at`)
  with validated `epicLinkFieldId` JQL (default `"Epic Link" = KEY OR parent = KEY`, retrying once
  with `parent = KEY` if page 0 errors on Cloud-style Jira; or explicit `parent = KEY` /
  `cf[<N>] = KEY OR parent = KEY`) BEFORE Turn 1, parsing both `mcp-atlassian` snake_case
  (`inward_issue` / `outward_issue`, flattened fields, `status.category === 'Done'`) and raw Jira
  REST camelCase shapes (`jira_verified = 1`, `plan_locked = 1`), giving Done precedence over
  `agent-ready`, treating Done outside-epic blockers as satisfied while marking children with open
  outside-epic blockers `blocked` (and settling with a partial-outcome warning reason + server-posted
  epic Jira comment without pushing an `In Review` handoff whenever any `blocked` or dependent-waiting
  child remains — re-adding `agent-ready` once the blocker is Done starts a fresh run), and failing
  explicitly if `total > 50`, truncated, or 0 children match (naming the JQL). When Jira prefetch is unavailable or errors, the run enters **explicitly
  disclosed unverified mode** (`prefetch_mode = 'unverified'`, sanitized & fenced `prefetch_note`
  in chat `warn` notice / prompt / ledger, delivery reason, server log): initial child keys, labels,
  and `dependsOn` come from the model (not server-verified against Jira), while **neither `setPlan`
  nor `childUpdates`** may set `skipped_done`, `skipped_agent_ready` is terminal, `childUpdates`
  cannot forge server-owned states or unworked child verdicts, missing `dependsOn` and cross-project
  keys are refused, `max_actions` (`children × (maxRounds + 1) × 2`) freezes after initial `setPlan`
  (allowing shrinks only), and mutating Jira MCP calls are scoped strictly to **`epic_key` only**
  (never unconfirmed model-supplied children). In verified mode, mutating Jira MCP calls target
  `{ epic_key, ...serverVerifiedChildren }` under PA-198 Round 3's terminal-state guard, strict
  parameter allowlists, unconditional `agent-ready` refusal, bot-authored `jira_edit_comment` check,
  and finish handoff warning; `get_epic_ledger` fences untrusted child summaries, `prefetchNote`,
  and worker errors. Both `start_subagent_session` (coding agents only; `pocket_agent` refused) and
  `send_instruction` (confined to registered child workers in `worktree_cwd`) refuse in terminal
  states, while `awaiting_worker` / `awaiting_reviewer`, or when `busyTreeRoots()` /
  `awaitingReviewerTreeRoots()` holds the epic tree; reviewers are selected authoritatively from
  `cfg.reviewers`, never inherit `workersInheritSkipPermissions` (`skipPermissions: false`), fail
  closed if the `execSafeGit` baseline (`HEAD`, `status`, `refs`) is missing or uncapturable, are
  matched strictly by `reviewer_session_id === sessionId` (ignoring late-finishing prior-round
  reviewers in `reviewer_session_ids_json`), and halt with `reviewer_modified_tree` on any change.
  Pre-filter live-epic / live-loop label sync (`syncObservedLabelsForLiveEpic` /
  `syncObservedLabelsForLiveLoop`, gated strictly to live `trigger === 'delivery'` webhooks so
  `retry` and `test` payloads cannot overwrite observed labels with stale data), forwarding, and
  synchronous dispatch claims (`tryClaimDispatch`) run before webhook label filters and `capReason`,
  delivering
  sanitized, fully-fenced (`<<<JIRA …>>>`) updates through `planner_mailbox` (`kind: 'jira_event'`)
  rather than `planner_prompt_queue`; parked approvals link to `/#/s/<id>`; enabling
  `epicOrchestration` requires non-empty `filter.excludeActors`; `epic_orchestration_echo_keys`
  suppresses PA-197 echoes across re-runs (pruned after 24 h); approved remote-host or
  orchestrator-less Epics fail explicitly; `max_rounds_hit` + `last_review_verdict` persist in
  SQLite; and boot reconciliation clears epics stranded in `awaiting_reviewer`. Asserted in
  `apps/server/tests/epic-orchestration.test.ts` and `apps/server/tests/webhook-template.test.ts`.
