# Agent build watch

Detail moved out of `CLAUDE.md`, which holds the short core. "Above" and "below" may refer to a sibling doc.

### Agent Build Watch (PA-257, PA-258, PA-259, PA-260, PA-261, PA-262)

Tracks CI builds of commits pushed by PocketAgent agents with zero project/plan watch lists — each
attributed agent push becomes a watched commit that ages out after 24 h (capped at 100 rows):

- **CI server connections (`apps/server/src/ci/connections-store.ts`, `routes/ci.ts`):** Stored in
  `ci_connections` (`kind`: `bamboo` | `forgejo`, plus optional `ssh_host` for Forgejo instances
  whose SSH hostname differs from their HTTPS `base_url`, per `docs/build-watch-phase0-findings.md`).
  Managed from **Settings → CI servers** (`CiServersSection.tsx`) via `/api/ci/connections` and
  `POST /api/ci/connections/:id/test`. Tokens are encrypted with `POCKETAGENT_SETTINGS_ENC_KEY`
  (`secret-box`), write-only with no reveal route, and unavailable (not a boot failure) when the
  key is unset. Only browser cookie sessions and bound Hub credentials (`pah_`) may read or write;
  `pam_`/`pan_`/`phm_`/`pax_` tokens, in-process MCP principals, `isAllowedProvisionRoute`, `/mcp`,
  and planner `update_settings` are refused.
- **Zero-subprocess push detection & attribution (`apps/server/src/ci/push-detector.ts`):** Every
  15 s, `PushDetector` stats and tails `<common gitdir>/logs/refs/remotes/<remote>/<branch>` across
  added project folders (excluding Notes vaults), tracking `{ ino, offset }` per file so only newly
  appended lines are parsed and `git reflog expire`/`git gc` inode rotations never replay history or
  miss new pushes. Only exact tab-delimited `update by push` entries count. A push is kept only if a
  structured session (`SessionManager.recentStructuredTurnActivity`, backed by `isMidTurn`/`busySince`
  and bounded turn history) or a Pocket Agent turn (`PlannerChatService.recentTurnActivity`) was
  active in a working tree sharing `<common gitdir>` within ±30 s of `pushedAt` (breaking worktree
  ties via `<gitdir>/HEAD`); human pushes are dropped.
- **Bamboo & Forgejo Actions build tracking & Web Push (`apps/server/src/ci/bamboo.ts`,
  `apps/server/src/ci/forgejo.ts`, `build-tracker.ts`):**
  Implements PA-258's 3-endpoint Bamboo lookup (server-wide active sweep `Pending,Queued,InProgress`,
  per-build `GET /rest/api/latest/result/{buildResultKey}`, and `byChangeset/{sha}` with
  `byCheckoutChangeset/{sha}` fallback), mapping `lifeCycleState` first so `NotBuilt` cancelled
  builds with `finished: false` map cleanly to `cancelled`. For Forgejo 15.0.12 (PA-260),
  `matchForgejoConnection` parses `ssh://[user@]host[:port]/owner/repo[.git]`, SCP
  `[user@]host:owner/repo[.git]`, and `https?://` remotes, validates `<owner>/<repo>` with
  `FORGEJO_REPO_RE`, and matches when the remote host equals the connection's `baseUrl` hostname
  or optional `sshHost` (e.g. `git-ssh.shifamily.com` vs `https://git.shifamily.com`). Matched
  pushes query `GET /api/v1/repos/{owner}/{repo}/actions/runs?head_sha={sha}&limit=10` with
  `Authorization: token <PAT>` (`read:repository` scope), map `waiting`/`blocked` → `queued`,
  `running` → `running`, `success` → `passed`, `failure` → `failed`, `cancelled`/`skipped` →
  `cancelled`, normalize epoch-zero `"1970-01-01T00:00:00Z"` timestamps to `null`, convert
  nanosecond `duration` to ms, format display keys as `<repo> · <workflow_id> #<index_in_repo>`,
  discard untrusted `title`/`event_payload` immediately, and test connections via
  `GET /api/v1/version` + `GET /api/v1/user/repos?limit=1`. Forgejo-matched pushes are never sent
  to Bamboo and non-Forgejo pushes are never sent to Forgejo. Authenticated inbound
  `forgejo-actions` webhook deliveries optionally nudge `BuildTracker.nudgeForgejo(repoFullName, sha)`
  for an immediate re-poll (nudge only; Forgejo REST polling stays authoritative). Multiple
  triggered plans/workflows group under one push displaying its worst state (`failed` > `running` >
  `queued` > `waiting` > `cancelled` > `passed`, or display-only `no-build` after 15 min). Polls
  every 10 s while in flight, stops when idle, serializes 1 in-flight request sequence per
  connection with fetch timeouts and exponential backoff, persists redacted metadata in `ci_watches`
  across restarts, exposes `GET /api/ci/agent-builds` and `POST /api/ci/agent-builds/seen`
  (server-side read state), and delivers Web Push notifications on every pass and fail
  (`Build passed|failed · <buildKey>`, `<branch> — <chat title>`, deep link `/#/s/<sessionId>` or
  `/#/planner/<chatId>`, tag `ci-<watchId>`) through `PushService` and `/api/push/events` so the
  PA-73 Hub relay works unchanged.
- **Hub probing, aggregation, deduplication & push relay (`apps/hub/src/registry/health.ts`,
  `apps/hub/src/routes/ci-builds.ts`, `apps/hub/src/push/relay.ts`, `packages/protocol/src/ci-builds.ts`):**
  `HealthPoller` probes each bound host's `GET /api/ci/agent-builds` with its `pah_` credential on
  the 30 s health tick, immediately on bind, and alongside PA-250's ~5 s summary tick whenever any
  build on that host is in flight or browser demand on `GET /api/hub/ci/agent-builds` is active
  (`noteCiBuildsDemand`), with independent exponential backoff so a `404` on CI builds never slows
  `/api/agents/summary`. Probe-not-version: `404` caches `unavailable` ("upgrade host") and offline/
  error caches `unreachable` (never shown as "no builds"). `GET /api/hub/ci/agent-builds` (Hub
  cookie only; `phm_` returns `401`) aggregates items across online bound hosts via
  `aggregateHubAgentBuilds`, tagging each row with `hostId`, `label`/`hostLabel`, and Hub deep link
  `chatUrl` (`/#/h/<hostId>/…`), and deduplicating watches sharing a normalized CI base URL plus
  Bamboo build key or Forgejo `<owner>/<repo>` + run id (retaining fresher terminal status and all
  owning `(hostId, watchId)` pairs in `sources`). `POST /api/hub/ci/agent-builds/seen` (Hub cookie
  only) fans out to every owning host (including deduped siblings) and updates the Hub cache in
  place. `PushNotificationRelay` always prefixes `[host]` and rewrites `/#/h/<hostId>/…` for `ci-`
  tagged notifications on both default and non-default hosts.
- **Web UI (`CiBuildMark.tsx`, `CiBuildFailureBanner.tsx`, `useCiBuilds.ts`, `useHubCiBuilds.ts`,
  `AgentStatusMiniPanel.tsx`, `AgentLiveDock.tsx`, `HubAgentsDashboardPage.tsx`, `ProjectList.tsx`,
  `PocketAgentsSection.tsx`, `AgentPane.tsx`, `ChatPreviewPane.tsx`, `PlannerChatPane.tsx`):**
  Shape-coded accessible markers (`▲` passed, `▼` failed, `▶` pulsing running, `△` hollow
  queued/waiting, `◆` cancelled/no-build) with an off-corner blue pip for unseen finished builds; a
  "Builds" section in `AgentStatusPanelBody` and phone `AgentStatusSheet` (with summary strip, host
  chips and `/#/h/<hostId>/…` links in Hub mode, degraded-host `upgrade host`/`unreachable` notes,
  row→chat navigation, and `↗` CI link in a new tab); `▼` failed-build badge on the `LIVE` pill and
  Hub `HostRail` dock tile while unseen failures exist; a Builds card on the Hub Agents dashboard
  (`#/hub/agents`) backed by the shared ~5 s `useHubCiBuilds` poller; per-chat latest push markers
  across hosts in both desktop and phone lists; and PA-262's `"Send failure to agent"` button shown
  strictly on `failed` watch items (Live Panel row, phone sheet, Hub Agents dashboard Builds card,
  and in-chat `CiBuildFailureBanner` in `AgentPane`/`ChatPreviewPane`/`PlannerChatPane`), routed via
  host-scoped `useHostApi()` / `clientFor(...)` (`/h/<hostId>/api/ci/agent-builds/:id/send-failure`
  in Hub mode, never the module-level `api` singleton).
- **Human-triggered "Send failure to agent" (PA-262 — `apps/server/src/ci/failure-logs.ts`,
  `bamboo.ts`, `forgejo.ts`, `ci/index.ts`, `routes/ci.ts`):**
  `POST /api/ci/agent-builds/:id/send-failure` is strictly human-triggered — never automatic, never
  exposed as a `/mcp` tool, excluded from `isAllowedProvisionRoute`, and restricted to browser cookie
  sessions or bound Hub `pah_` credentials (`pam_`/`pan_`/`phm_`/`pax_` get `401`, in-process MCP
  principals get `403`). On press, the server fetches the failing job's log tail:
  - **Bamboo:** `GET /rest/api/latest/result/{buildResultKey}?expand=stages.stage.results.result` to
    find failed jobs, then `GET /rest/api/latest/result/{jobKey}?expand=logEntries[-200:]&max-results=200`
    preferring plain `unstyledLog` (`stages.stage.results.result`, `expand=logEntries[-N:]`, and
    `unstyledLog` verified live on Bamboo 12.1.8 `PA-PD-231`/`PA-PD-JOB1-231`; `&max-results=200`
    follows the Atlassian Bamboo REST API pagination docs, unverified live with a raw PAT), with a
    best-effort bounded same-origin `logFiles[0]` fallback when `logEntries` is empty.
  - **Forgejo:** `GET /api/v1/repos/{owner}/{repo}/actions/runs/{run_id}/jobs` (using stored
    `externalRunId` or falling back to `runs?head_sha=`) followed by
    `GET /api/v1/repos/{owner}/{repo}/actions/jobs/{job_id}/logs` (`text/plain`, streamed via
    `readBoundedTailText`), implemented per upstream Forgejo source (`routers/api/v1/api.go` &
    `routers/api/v1/repo/action.go`, Forgejo 16+). **Unverified live** — no Forgejo PAT is configured
    and `https://git.shifamily.com` currently runs Forgejo `15.0.12` whose live `/swagger.v1.json`
    does not yet expose `/actions/runs/{run_id}/jobs` or `/actions/jobs/{job_id}/logs` (and whose
    `OAuth2.Verify` rejects PAT auth on web log download routes); a `404` surfaces a clear Forgejo
    16+ message.
  The fetched tail is sanitized with `sanitizeUntrustedText`, capped strictly to the last **200 lines
  and 32 KB UTF-8**, defanged against marker/nonce injection, wrapped in a fresh per-delivery
  `<<<CI <buildKey> <nonce>>>>` … `<<<END <nonce>>>>` data fence, and delivered as the person's own
  message (`user_prompt`, transparently visible in the transcript): coding sessions go through
  `PromptQueueService.submit` (visibly queuing without forcing when the working tree is busy, and
  resuming finished sessions via `sessions.create({ resumeAgentSessionId, forkSession: false })` just
  like existing "continue" paths); Pocket Agent chats go through `PlannerChatService.sendMessage`
  when idle or `PlannerChatService.queuePrompt` when busy. Raw log text and prompt content are never
  written to server or Hub logs or returned in HTTP responses.

## Invariants

- **Agent build watch security, privacy, and polling invariants (PA-257, PA-259, PA-260, PA-261).** CI server
  connections (`ci_connections`, `apps/server/src/ci/connections-store.ts`) encrypt access tokens
  at rest with `crypto/secret-box.ts`, are write-only (blank/omitted on `PATCH` keeps the stored
  token; no reveal route), degrade cleanly without failing boot when `POCKETAGENT_SETTINGS_ENC_KEY`
  is unset (PA-28 rule), and audit every mutation via `auditConfigChange` with IDs/names only —
  tokens never appear in any HTTP response or log line. All `/api/ci/*` routes accept ONLY browser
  cookie sessions or bound Hub credentials (`pah_`), refusing `pam_`/`pan_`/`phm_`/`pax_` tokens
  with `401` and in-process MCP principals (`InternalApiClient`) with `403`, and are excluded from
  `isAllowedProvisionRoute`, `/mcp`, and planner `update_settings`. On the Hub,
  `GET /api/hub/ci/agent-builds` and `POST /api/hub/ci/agent-builds/seen` (`apps/hub/src/routes/ci-builds.ts`)
  accept Hub browser cookie sessions only (refusing `phm_` and `pah_` bearers with `401`), probe
  each bound host's `/api/ci/agent-builds` by capability rather than version (`404` → `unavailable`,
  offline/error → `unreachable`, never collapsed into "no builds"), dedupe builds across hosts by
  normalized CI base URL + build key (Bamboo) or repo + run id (Forgejo), rewrite chat links to
  `/#/h/<hostId>/…`, and fan out `/seen` to all owning hosts (including deduped sibling hosts).
  `PushNotificationRelay` (`apps/hub/src/push/relay.ts`) always applies the `[host]` title prefix
  and `/#/h/<hostId>/…` deep-link rewrite for `ci-` tagged notifications on both default and
  non-default hosts. `PushDetector` (`apps/server/src/ci/push-detector.ts`) reads remote-tracking
  reflogs without spawning `git`, tracks `{ ino, offset }` across `git reflog expire`/`git gc`
  rotations, excludes Notes vaults, and drops any push not attributed to a structured session
  (`isMidTurn`/`busySince` + recent turn history) or Pocket Agent turn active in a tree of that
  repo within ±30 s. `BuildTracker` (`apps/server/src/ci/build-tracker.ts`) maps Bamboo states by
  switching on `lifeCycleState` first (`NotBuilt` with `finished: false` maps to `cancelled`),
  routes Forgejo pushes exclusively by matching the parsed remote hostname against `baseUrl` or
  `sshHost` (validated via `FORGEJO_REPO_RE`) so Bamboo-only and Forgejo-only pushes are each
  queried only where they apply, normalizes Forgejo epoch-zero timestamps and nanosecond durations,
  accepts authenticated inbound `forgejo-actions` webhook deliveries as a re-poll nudge only
  (polling stays authoritative), persists only IDs/keys/states/timing/sanitized URLs in `ci_watches`
  (never commit messages, Bamboo `triggerSentence`/`buildReason`/`reasonSummary`, or Forgejo
  `title`/`event_payload`), polls at 10 s only while watches are in flight (stopping when idle,
  strictly 1 in-flight sequence per connection with per-fetch timeouts and error backoff),
  transitions unmatched watches to the display-only `no-build` state after 15 min (never an
  approval timeout), and delivers pass/fail Web Push notifications through `PushService` /
  `/api/push/events` carrying build key, branch, and chat title only. Asserted in
  `apps/server/tests/ci-push-detector.test.ts`, `apps/server/tests/ci-build-tracker.test.ts`,
  `apps/server/tests/ci-forgejo.test.ts`, `apps/server/tests/ci-routes.test.ts`,
  `apps/hub/tests/ci-builds.test.ts`, `apps/hub/tests/push-relay.test.ts`,
  `apps/hub/tests/fleet-mcp-gate.test.ts`, `apps/web/src/components/CiBuildMark.test.tsx`,
  `apps/web/src/components/HubCiBuilds.test.tsx`, and `pnpm demo:build-watch`.
