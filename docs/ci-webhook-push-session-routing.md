# Design & Implementation Plan: Route CI Build-Failure Webhooks to the Pushing Agent Session

## 1. Problem & Motivation

Today, PocketAgent has two separate paths for handling CI build failures (Forgejo Actions and Bamboo):

1. **Automated webhook path** (`WebhookService`, `apps/server/src/webhooks/index.ts`):
   - When a `forgejo-actions` or `bamboo` webhook fires on a failed build, PocketAgent either spawns a brand-new session (`conversationMode: 'per-delivery'`) or reuses a generic webhook-owned conversation (`conversationMode: 'per-issue'`, keyed on `owner/repo:workflow` or `planKey`).
   - Either way, the receiving agent has **no memory of why the failing commit was written**, what trade-offs or invariants the author had in mind, or which local worktree/branch holds the work-in-progress state.
   - If the original agent is still open in the same working tree, the webhook delivery also collides with it in `RunQueue`.
2. **Manual build-watch path** (`CiBuildWatchService.sendFailureToAgent`, PA-257 / PA-262):
   - `PushDetector` (`apps/server/src/ci/push-detector.ts`) + `BuildTracker` (`apps/server/src/ci/build-tracker.ts`) already attribute every agent git push to the exact pushing coding session (or Pocket Agent chat) and persist it in `ci_watches`.
   - Clicking **"Send failure to agent"** fetches the failing log tail (Bamboo or Forgejo 16+/17), sanitizes + nonce-fences it (`apps/server/src/ci/failure-logs.ts`), and sends or resumes it in the pushing session — but **only when a human clicks the button**.

### Goal
Allow `forgejo-actions` and `bamboo` build webhooks to **opt into hybrid routing**:
- **Primary path:** When a failed build matches an attributed agent push in `ci_watches` *and* passes strict safety/freshness guardrails, dispatch the failure directly to that pushing coding session (with the sanitized failing step log tail pre-attached).
- **Fallback path:** Whenever the push is external (e.g., human push from laptop), the session moved on, the worktree is gone, permissions don't match, or the auto-fix retry cap is reached, fall back cleanly to the webhook's normal session creation/reuse path and record the exact fallback reason on the delivery row.

### Non-Goals
- Never relax `PA-262`'s manual boundary on `POST /api/ci/watches/:id/send-failure` (that endpoint remains human-only and refused from MCP principals).
- Never automatically route CI webhooks into Pocket Agent (`planner`) chats in v1 (scope to structured coding sessions first; planner chats have no repository worktree or `RunQueue` ownership).
- Never mutate `skipPermissionsEnabled` on an existing session.
- Never route across remote Hub hosts in v1 (local-host pushing sessions only; remote webhook targets fall back to normal behavior).

---

## 2. Architecture Overview

```
Inbound CI Webhook (forgejo-actions / bamboo)
   │
   ├─ Parse facts (repoFullName, run.sha, run.id / build.resultKey, buildState, branch)
   ├─ Evaluate webhook filters & repo/plan route (existing)
   ├─ Nudge BuildTracker if Forgejo (existing)
   │
   ├─ Is pushSessionRouting.enabled === true AND buildState === 'Failed'?
   │     │
   │     ├─ NO  ──► Normal webhook session dispatch (existing)
   │     │
   │     └─ YES ──► Resolve attributed watch in BuildTracker:
   │                  • Forgejo: match (sha, repoFullName / repoPath) in `ci_watches`
   │                  • Bamboo:  match `build.resultKey` in `ci_watches.builds_json`
   │                             (fallback: match `sha` if present in payload)
   │                │
   │                ├─ Evaluate Eligibility Guardrails (§4)
   │                │    ├─ Eligible ──► Fetch & fence failing log tail (best-effort)
   │                │    │               Increment auto-fix attempt counter
   │                │    │               Deliver / resume into pushing session
   │                │    │               via `RunExecutor.followUp`/`start` & `RunQueue`
   │                │    │               Record `routedToPushingSession = true`
   │                │    │
   │                │    └─ Ineligible ─► Record `pushRoutingFallbackReason`
   │                │                     Fall back to normal webhook session
   │                │                     (still optionally attach fenced log tail!)
```

### Handling `Recovered` / `Successful` Follow-Up Events
- When a follow-up `Recovered` / `Successful` delivery arrives for a build whose prior `Failed` delivery was routed to a pushing session (and the webhook filter accepts `Recovered` / `Successful`), route the short confirmation message to the **same pushing session** if it is still alive/idle (or skip/normal-dispatch per existing filter), and reset/mark the failure chain resolved so the session receives its completion signal cleanly.

---

## 3. Protocol & Configuration Schema (`packages/protocol`)

### 3.1 Webhook Config (`packages/protocol/src/webhooks.ts`)

Add an optional `pushSessionRouting` block to both `BambooWebhookConfig` and `ForgejoActionsWebhookConfig` (no `.default()` inside `WebhookFields`/PATCH schemas; defaults applied only at creation or read-time normalization per existing `webhooks.ts` Zod rules):

```ts
export const CiPushSessionRoutingConfig = z.object({
  /** Opt-in: route failed builds back to the coding session that pushed the commit. */
  enabled: z.boolean().default(false),
  /** Maximum consecutive automated failure dispatches to the same pushing session for one branch/watch chain (1–5). */
  maxAutoFixAttempts: z.number().int().min(1).max(5).default(2),
  /** Ignore push attributions older than this window (minutes, 5–1440). */
  maxPushAgeMinutes: z.number().int().min(5).max(1440).default(60),
  /** Best-effort: fetch the failing job/step log tail via configured CI connection and embed it in a nonce fence. */
  attachFailureLogs: z.boolean().default(true),
  /** When the pushing session is busy mid-turn: 'queue' (wait on WebhookService's RunQueue) or 'fallback' (spawn normal webhook session). */
  whenBusy: z.enum(['queue', 'fallback']).default('fallback'),
});
```

### 3.2 Delivery Observability (`WebhookDelivery` + DB migration)

Add nullable audit columns on `webhook_deliveries` and fields on `WebhookDelivery`:
- `routedToPushingSession: boolean` (`routed_to_pushing_session INTEGER NOT NULL DEFAULT 0`)
- `pushWatchId: string | null` (`push_watch_id TEXT`) — links back to `ci_watches.id`
- `pushRoutingFallbackReason: string | null` (`push_routing_fallback_reason TEXT`) — short human-readable reason whenever `pushSessionRouting.enabled` was on and routing fell back (e.g., `"No matching agent push found for commit"`, `"Pushing session moved on to newer user prompt"`, `"Auto-fix attempt limit reached (2/2)"`, `"Pushing session branch changed (expected main, got feat/other)"`).

---

## 4. Eligibility Guardrails (All Must Pass)

A pushing session is selected **only** when every check below passes. If any check fails, the delivery falls back to normal webhook dispatch and records the exact reason in `pushRoutingFallbackReason`:

1. **Watch match & age:**
   - A `ci_watches` row matches the failed build (by `sha` + repository for Forgejo; by `buildKey` in `builds_json` or `sha` for Bamboo).
   - `watch.chatKind === 'session'` (skip `planner` chats in v1).
   - `now - watch.pushedAt <= config.maxPushAgeMinutes * 60_000`.
2. **Structured coding session exists or is resumable:**
   - Either a live structured session (`transport === 'structured'`), a durable-turn resuming session, or a persisted structured session with a saved `agentSessionId` / `conversationId` that can be resumed.
   - PTY/terminal sessions are ineligible (invariant: webhooks are always structured).
3. **Working tree & branch still match:**
   - `cwd` passes `workspaces.resolveWorkspacePath(cwd)` (existing `fs.realpath` + `path.relative` containment check).
   - The directory still exists (deleted temporary worktrees fall back cleanly).
   - When the failed build carries a branch name (`run.branch` or Bamboo branch), verify current `git rev-parse --abbrev-ref HEAD` in `cwd` equals that branch (detached HEAD or switched branch → fall back so we never commit fixes onto the wrong branch).
4. **Session has not moved on to unrelated work:**
   - Check the session's last human-authored turn timestamp (`lastHumanPromptAt`, or `lastActivityAt` for non-CI turns). If a human sent a **new prompt after `watch.pushedAt`** (excluding prior auto-routed CI failure prompts for this same watch chain), treat the session as having moved on and fall back.
5. **Busy policy (`whenBusy`):**
   - If the session is currently mid-turn (`busy === true`):
     - `whenBusy === 'fallback'` (default) → fall back to normal webhook behavior (which still respects `directoryPolicy: 'queue'`).
     - `whenBusy === 'queue'` → park on `WebhookService`'s durable `RunQueue` (`webhook_deliveries`, `status = 'queued'`, keyed on `treeRootOf(cwd)`), never in `PromptQueueService` (`session_prompt_queue`), preserving PA-199's invariant that machine prompts go direct via `RunExecutor.followUp`/`start` rather than through the human/MCP prompt queue.
6. **Permission posture invariant (never silently elevate):**
   - **Never** flip `skipPermissionsEnabled` on an existing session.
   - If the webhook is configured with `skipPermissionsEnabled === true` (unattended auto-fix) and the pushing session has `skipPermissionsEnabled === false`, treat as ineligible and fall back to a fresh webhook session (reason: `"Pushing session requires interactive approvals; falling back to unattended webhook session"`).
   - If the webhook itself has `skipPermissionsEnabled === false`, routing to a non-skip-permissions pushing session is allowed (it will pause for human approval as expected).
7. **Loop protection (auto-fix retry cap):**
   - Track consecutive automated CI-failure dispatches per `(webhookId, targetSessionId, branch)` (or watch chain where each fix push creates a new `ci_watches` row attributed to the same `session_id` + `branch`).
   - Count recent `webhook_deliveries` where `webhook_id = ? AND session_id = ? AND routed_to_pushing_session = 1 AND received_at >= <last non-CI human turn or 2h window>`.
   - Once `count >= config.maxAutoFixAttempts`, stop routing to the pushing session and **fall back to a fresh webhook session** (a fresh pair of eyes with a clean context window — or if the webhook also caps total failures, avoid infinite loops).
   - Note: a fresh webhook session that pushes a fix creates its own push attribution; its `routed_to_pushing_session` deliveries are also bounded by `maxAutoFixAttempts` so the overall chain cannot run away indefinitely. Consider a hard global ceiling (e.g., `maxChainFailures = maxAutoFixAttempts + 1`) across a repo+branch within a 30-minute window as a belt-and-suspenders guard.

---

## 5. Failing Log Pre-Attachment & Forgejo v17 Step Filtering

### 5.1 Shared Log-Fetching Service
Extract the log-fetching + fencing logic currently private to `CiBuildWatchService.fetchFailedBuildLogs` (`apps/server/src/ci/index.ts`) into a reusable internal helper callable by both:
- `CiBuildWatchService.sendFailureToAgent` (human-triggered UI button, unchanged security boundary)
- `WebhookService` (when `pushSessionRouting.attachFailureLogs` is true — works both when routed to the pushing session *and* optionally when falling back to a fresh webhook session!)

### 5.2 Upgrade Forgejo Log Fetcher to Use v17 Step Filtering (`apps/server/src/ci/forgejo.ts`)
Currently `fetchForgejoFailureLogs` fetches the tail of the entire job log (`GET /api/v1/repos/{owner}/{repo}/actions/jobs/{job_id}/logs`). On Forgejo 17+, the last 200 lines of the full job log are often dominated by post-checkout / artifact-upload steps rather than the failing test step itself.

Enhance `fetchForgejoFailureLogs`:
1. Call `GET /api/v1/repos/{owner}/{repo}/actions/runs/{run_id}/jobs` to find failing job(s).
2. For each failing job, call `GET /api/v1/repos/{owner}/{repo}/actions/jobs/{job_id}` to inspect `steps[]` and locate the first step with `status === 'failure'` (ignoring `Complete job`).
3. If a failing step number is found, fetch `GET /api/v1/repos/{owner}/{repo}/actions/jobs/{job_id}/logs?step={number}`.
4. Fall back gracefully to the full job log (`.../jobs/{job_id}/logs` without `?step=`) if Forgejo is on v16 (where `steps` or `?step=` may be absent) or returns 400/404.
5. Pass through `capCiLogTail` (`<= 200` lines / `<= 32 KB`) and `formatCiFailurePrompt` (`sanitizeUntrustedText` + per-delivery `<<<CI … <nonce>>>>` fence).
6. **Best-effort:** if no CI connection is configured or log download fails/times out, still deliver the webhook prompt without failing the delivery (append a one-line note that logs could not be pre-fetched and the agent can query the API directly).

---

## 6. Prompt Composition When Routed to the Pushing Session

When a delivery is routed to the pushing session:
- Use the webhook's rendered prompt template (preserving all existing template variables and `<<<FORGEJO …>>>` / `<<<BAMBOO …>>>` prose fences), prefixed with a short header noting that the commit **this session pushed** failed CI, and—when `attachFailureLogs` succeeded—appending the separately nonce-fenced `<<<CI …>>>` failing step log tail.
- Never log the fetched log text or rendered prompt (preserving PA-262's privacy invariant).
- Tag the submitted prompt / delivery metadata so the UI shows a clear webhook badge (`Auto-routed CI failure`) and distinguishes automated CI follow-ups from human turns (required for Guardrail #4).

---

## 7. Phased Implementation Plan

### Phase 1 — Protocol, DB Schema & BuildTracker Lookup
- **Files:**
  - `packages/protocol/src/webhooks.ts` — add `CiPushSessionRoutingConfig` to `BambooWebhookConfig` & `ForgejoActionsWebhookConfig`, add observability fields to `WebhookDelivery`.
  - `apps/server/src/db/index.ts` (and migrations) — add `routed_to_pushing_session`, `push_watch_id`, `push_routing_fallback_reason` columns to `webhook_deliveries`; add index on `ci_watches(sha)` if absent.
  - `apps/server/src/ci/build-tracker.ts` — add read helpers:
    - `findLatestByForgejoSha(sha: string, repoPathOrFullName?: string): AgentBuildWatch | null`
    - `findLatestByBambooBuildKey(buildKey: string, sha?: string): AgentBuildWatch | null`
- **Tests:** Protocol schema parse/patch round-trip; `BuildTracker` lookup tests for Forgejo SHA and Bamboo `buildKey`.

### Phase 2 — Forgejo v17 Step-Filtered Logs & Shared Fetcher
- **Files:**
  - `apps/server/src/ci/forgejo.ts` — enhance `fetchForgejoFailureLogs` to inspect `GET .../actions/jobs/{job_id}` for failing step number and fetch `?step={number}` with fallback to full job log.
  - `apps/server/src/ci/index.ts` — expose an internal (non-HTTP, non-MCP) `fetchFailureLogsForWebhook(...)` helper reusing `fetchFailedBuildLogs` + `formatCiFailurePrompt` while keeping `sendFailureToAgent` strictly manual/non-MCP.
- **Tests:** Unit tests in `apps/server/tests/ci-forgejo.test.ts` covering v17 failing-step log selection, fallback on v16/no-steps, and log tail capping/fencing.

### Phase 3 — Webhook Push-Session Routing & Guardrails
- **Files:**
  - `apps/server/src/webhooks/push-routing.ts` (new pure/focused module) — eligibility evaluator implementing all 7 guardrails (§4), returning `{ eligible: true, targetSessionId, resumeConversationId, cwd, watchId }` or `{ eligible: false, reason, watchId }`.
  - `apps/server/src/webhooks/index.ts` — wire `CiBuildWatchService` lookup + `evaluatePushSessionRouting` into `bamboo` and `forgejo-actions` delivery execution; deliver/resume directly into the pushing session via `RunExecutor.followUp`/`start` and park busy `whenBusy: 'queue'` deliveries via `WebhookService`'s durable `RunQueue` (`parkDelivery`, preserving PA-199's human/MCP-only `PromptQueueService` invariant); persist `routed_to_pushing_session`, `push_watch_id`, `push_routing_fallback_reason`; handle `Recovered` confirmation.
  - `apps/server/src/app.ts` — inject `ci` lookup/log-fetch callbacks into `WebhookService` (same pattern as `setForgejoActionsBuildNudge`).
- **Tests:** Comprehensive unit & integration tests in `apps/server/tests/webhook-push-routing.test.ts`:
  - Eligible idle live session → routed directly with fenced log tail; `routedToPushingSession: true`.
  - Eligible finished resumable session → resumed cleanly with `agentSessionId`.
  - Human push (no watch) → falls back to fresh webhook session with clear reason.
  - Stale push (`> maxPushAgeMinutes`) → falls back.
  - Switched branch or deleted worktree → falls back.
  - Human sent newer prompt after push ("moved on") → falls back.
  - Busy session: `whenBusy: 'fallback'` falls back; `whenBusy: 'queue'` parks on `WebhookService`'s durable `RunQueue` (`webhook_deliveries`, never `session_prompt_queue`) and delivers directly via `RunExecutor.followUp`/`start` once the tree is free.
  - Permission mismatch (`webhook.skipPermissionsEnabled && !session.skipPermissionsEnabled`) → falls back; existing session's `skipPermissionsEnabled` is never mutated.
  - Retry cap (`maxAutoFixAttempts`) reached → falls back to fresh webhook session.
  - `PA-262` regression check: MCP callers remain refused from `POST /api/ci/watches/:id/send-failure`.

### Phase 4 — Web UI (`apps/web`)
- **Files:**
  - `apps/web/src/pages/WebhookEditorPage.tsx` — add **"Route failures to pushing session"** collapsible settings section for `forgejo-actions` and `bamboo` webhooks (toggle, max attempts, max push age, attach logs toggle, busy policy selector).
  - Delivery history row UI — show a badge when a delivery was routed to the pushing session (linking to the session + watch) and display `pushRoutingFallbackReason` when it fell back.
- **Tests:** Frontend component/config serialization tests + full `pnpm build && pnpm typecheck && pnpm lint && pnpm test`.

---

## 8. Key Risks & Mitigations

| Risk | Mitigation |
| --- | --- |
| Infinite `push → fail → auto-fix → push` loop on flaky CI/infra | `maxAutoFixAttempts` per session+branch + fallback to fresh session + hard window ceiling |
| Hijacking a session the user already repurposed | Check `lastHumanPromptAt > watch.pushedAt`, branch check via `git rev-parse --abbrev-ref HEAD`, and `maxPushAgeMinutes` window |
| Bamboo webhook arrives before `BuildTracker` 10 s poll maps `buildKey` to `ci_watches` | Add a one-shot `nudgeBamboo(buildKey)` lookup (analogous to `nudgeForgejo`) or match by `vcsRevisionKey` from `fetchBambooBuildResult(buildKey)` before declaring "no matching watch" |
| Silent permission escalation on interactive sessions | Hard invariant: never mutate `skipPermissionsEnabled`; fall back when webhook is unattended and pushing session is interactive |
| Prompt injection via untrusted CI logs | Always run `sanitizeUntrustedText` + cap (`200` lines / `32 KB`) + per-delivery `<<<CI … <nonce>>>>` fence; never log raw CI logs |
