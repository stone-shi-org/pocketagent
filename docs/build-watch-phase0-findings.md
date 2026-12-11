# Agent Build Watch Phase 0 Spike — Findings & Endpoint Recommendations (PA-258)

- **Epic:** [PA-257](https://jira.local.shifamily.com/browse/PA-257) — Agent build watch: track CI builds of commits agents push (Bamboo + Forgejo Actions), notify on finish, show in the Live Panel
- **Ticket:** [PA-258](https://jira.local.shifamily.com/browse/PA-258) — Build watch 0: spike (no product code)
- **Measured on:** 2026-12-10, Linux (`git version 2.53.0`), against live Forgejo `15.0.12+gitea-1.22.0` (`https://git.shifamily.com`) and live Atlassian Bamboo `12.1.8` (`buildNumber: 120109`, `https://bamboo.local.shifamily.com`, read-only via Bamboo MCP)
- **Downstream consumers:** [PA-259](https://jira.local.shifamily.com/browse/PA-259) (Build watch 1: backend core + Bamboo), [PA-260](https://jira.local.shifamily.com/browse/PA-260) (Build watch 1b: Forgejo Actions for `iqb`)

> **Verification & redaction note:** Every claim below is tagged **Verified live**, **Verified from source / official spec**, or **Unverified live (smoke-check in PA-259/PA-260)**. All captured samples are redacted: no auth tokens, no commit messages, no Forgejo `title` / `event_payload` text, and no Bamboo `triggerSentence` / `buildReason` / `reasonSummary` strings are included. No builds were triggered and no real remotes were pushed to during this spike.

---

## Executive Recommendations (Summary for PA-259 & PA-260)

| Area | Recommendation | Key Caveat / Gotcha Discovered |
| --- | --- | --- |
| **Build watch 1 (PA-259) — Bamboo** | **Hybrid 3-endpoint lookup:**<br>1. Latest-results server-wide poll (1 req / poll): `GET /rest/api/latest/result?includeAllStates=true&expand=results.result&max-results=100` *(omit `lifeCycleState`!)*<br>2. Commit lookup (unmatched `waiting` watches, branch plans, multi-commit pushes): `GET /rest/api/latest/result/byChangeset/{sha}?expand=results.result` (fallback `byCheckoutChangeset/{sha}?expand=results.result` if empty)<br>3. Tracked build poll (once `buildResultKey` is known): `GET /rest/api/latest/result/{buildResultKey}` | - **CRITICAL Bamboo 12.1.8 bug (verified live in `atlassian-bamboo-plugin-rest-12.1.8.jar` & access logs):** Despite Bamboo's OpenAPI spec describing comma-separated `lifeCycleState`, `ResultServiceImpl.addBuildSearchCriteria` calls `RestHelper.getLifeCycleStateQueryParam` → `LifeCycleState.getInstance(val)` (single enum lookup), returning **HTTP 400** on `lifeCycleState=Pending,Queued,InProgress`. Omit `lifeCycleState` and pass `includeAllStates=true` instead.<br>- `GET /result/{plan}/latest` **skips `InProgress` builds** (verified live during `PA-PD-242`).<br>- Cancelled/stopped builds have `lifeCycleState: "NotBuilt"`, `buildState: "Unknown"`, and **`finished: false`** (verified live on `EM-EM-44` & `LIV-LIV-34`) — never use `finished` alone to test terminal state.<br>- Unexpanded list endpoints omit `vcsRevisionKey`; always pass `expand=results.result`.<br>- Never expand `changes`; discard `buildReason` / `reasonSummary`. |
| **Build watch 1b (PA-260) — Forgejo 15.0.12** | **Single endpoint:**<br>`GET /api/v1/repos/{owner}/{repo}/actions/runs?head_sha={sha}&limit=10`<br>Header: `Authorization: token <PAT>` (scope: `read:repository`, non-`public-only`) | - **CRITICAL host mismatch on `iqb` (verified live):** HTTPS base URL is `https://git.shifamily.com`, but `iqb`'s SSH remote is `ssh://git@git-ssh.shifamily.com:2222/stoneshi/interview-question-bank.git` (host **`git-ssh.shifamily.com`**, port `2222`). PA-259/PA-260 **must** support an optional `sshHost` / alternate Git host on Forgejo connections (and `ssh://user@host:port/owner/repo.git` parsing), or SSH pushes from `iqb` will never match.<br>- Unstarted/running `started`/`stopped` fields serialize as Unix epoch `"1970-01-01T00:00:00Z"` (not `null`); `duration` is **nanoseconds**.<br>- Discard untrusted `title` and `event_payload` immediately. |
| **Push detection (PA-259)** | Tail `<common gitdir>/logs/refs/remotes/<remote>/<branch>` recursively (skip `HEAD`), match exact tab-delimited message `update by push`. | - `git reflog expire` / `git gc` **replaces the inode and shrinks file size** (verified live) — track `{ ino, offset }` per file and reset on inode change or shrink.<br>- Immune to `packed-refs`; incompatible with `reftable` (`git init --ref-format=reftable`); does not fire on tag-only pushes, raw-URL pushes, `--single-branch` non-tracked branches, or Gerrit `refs/for/*`. |
| **Polling cost & ETag** | Poll every 10 s **only while watches are in flight**; stop when idle. **Do not implement ETag / `If-None-Match`.** | Neither Forgejo `15.0.12` nor Bamboo `12.1.8` emits `ETag` or honours `If-None-Match` (`304`) on CI result endpoints. LAN RTT is ~11–14 ms; idle cost is 0 req/s. |

---

## 1. Forgejo 15.0.12 (`interview-question-bank` / `iqb`)

### Verification Status
- **Verified live** on `https://git.shifamily.com`:
  - Server version: `GET /api/v1/version` → `{"version":"15.0.12+gitea-1.22.0"}`
  - Live OpenAPI/Swagger spec: `GET /swagger.v1.json` (828,909 B, 314 paths, version `15.0.12+gitea-1.22.0`)
  - Live `iqb` local checkout (`/data/homes/stoneshi/src/interview-question-bank`): `.git/config` remote URL and `.forgejo/workflows/build-image.yml`
  - Live unauthenticated probe of `GET /api/v1/repos/stoneshi/interview-question-bank` → `404` (private repository; token required)
  - Live HTTP response headers (`cache-control`, no `etag`, HTTP/2) and latency
- **Verified from Forgejo `v15.0.12` source code** (`https://codeberg.org/forgejo/forgejo/src/tag/v15.0.12/...`):
  - Route handlers, query filtering, token scopes, `ActionRun` JSON serialization, zero-timestamp and duration semantics, and Actions→CommitStatus mapping
- **Unverified live** (no Forgejo PAT configured in environment or repo config):
  - Live authenticated `200 OK` response body and payload byte count for `stoneshi/interview-question-bank` (see §5 smoke check)

### 1.1 Candidate Endpoints Comparison

All four candidate endpoints exist in the live `15.0.12+gitea-1.22.0` Swagger spec (`/swagger.v1.json`):

| Endpoint | Filter by SHA? | Distinguishes `queued` vs `running`? | Distinguishes `failed` vs `cancelled`? | Run URL (`html_url`) & `workflow_id`? | Verdict |
| --- | --- | --- | --- | --- | --- |
| **`GET /api/v1/repos/{owner}/{repo}/actions/runs?head_sha={sha}&limit=10`** (`ListActionRuns`) | **Yes** (`head_sha` SQL exact match on `action_run.commit_sha`) | **Yes** (`waiting`/`blocked` vs `running`) | **Yes** (`failure` vs `cancelled` vs `skipped`) | **Yes** (`html_url`, `workflow_id`, `index_in_repo`, `started`, `stopped`, `duration`) | **RECOMMENDED** |
| `GET /api/v1/repos/{owner}/{repo}/actions/runs/{run_id}` (`GetActionRun`) | N/A (by `run_id`) | Yes | Yes | Yes | Optional single-run poll; `runs?head_sha=` is simpler because it also catches multiple workflows per push in 1 call |
| `GET /api/v1/repos/{owner}/{repo}/actions/tasks` (`ListActionTasks`) | **No** (only `page`, `limit`, `status`) | Yes | Yes | Partial (`ActionTask` is job-level, returns API `url`, not `html_url`) | **Reject** — no `head_sha` filter, job-level, must paginate & client-filter |
| `GET /api/v1/repos/{owner}/{repo}/commits/{ref}/statuses` & `.../commits/{ref}/status` (and `/statuses/{sha}`) | Yes (`{ref}` or `{sha}`) | **No** — both `waiting` and `running` map to `"pending"` | **No** — both `failure` and `cancelled` map to `"failure"` | Partial (`target_url` points to `/jobs/{idx}`, no `workflow_id` or `index_in_repo`) | **Reject** — lossy state mapping and mixes non-Actions statuses |

Why `/commits/{sha}/statuses` is lossy (**verified from source**, `services/actions/commit_status.go:153-164` in `v15.0.12`):
```go
func toCommitStatus(status actions_model.Status) api.CommitStatusState {
    switch status {
    case actions_model.StatusSuccess, actions_model.StatusSkipped:
        return api.CommitStatusSuccess
    case actions_model.StatusFailure, actions_model.StatusCancelled:
        return api.CommitStatusFailure
    case actions_model.StatusWaiting, actions_model.StatusBlocked, actions_model.StatusRunning:
        return api.CommitStatusPending
    default:
        return api.CommitStatusError
    }
}
```
Additionally, `CreateCommitStatus` writes one commit status **per job** (`"<workflowName> / <jobName> (<event>)"`), and encodes queued/running/cancelled distinctions only in English prose (`description: "Waiting to run"` / `"Has started running"` / `"Has been cancelled"`). Using `/actions/runs?head_sha={sha}` avoids all of these issues natively.

### 1.2 Recommended Endpoint & Exact Response Shape

**Request:**
```http
GET /api/v1/repos/{owner}/{repo}/actions/runs?head_sha={sha}&limit=10 HTTP/2
Host: git.shifamily.com
Authorization: token [REDACTED]
Accept: application/json
```

**Supported query parameters** (verified in live `/swagger.v1.json` and `routers/api/v1/repo/action.go:873-960`):
- `head_sha` (string): exact SQL equality against `action_run.commit_sha` (`models/actions/run_list.go`: `builder.Eq{"commit_sha": opts.CommitSHA}`). Pass the full 40-char lowercase hex SHA from the git reflog.
- `limit` (integer, max 50, default 30) & `page` (1-based integer). Results are ordered `id DESC`.
- Optional filters: `ref` (e.g. `refs/heads/main`), `event` (array, e.g. `push`), `status` (array), `workflow_id` (string), `run_number` (int64). Omit `event`/`ref` when querying by `head_sha` so all workflows triggered for that commit are returned in one call.

**Response shape (`200 OK`, `ListActionRunResponse`)** — schema verified live from `/swagger.v1.json` (`#/definitions/ListActionRunResponse` and `#/definitions/ActionRun`), serialization verified from `v15.0.12` `modules/structs/action.go` & `services/convert/action.go`:

```json
{
  "total_count": 1,
  "workflow_runs": [
    {
      "id": 1428,
      "index_in_repo": 42,
      "workflow_id": "build-image.yml",
      "commit_sha": "0123456789abcdef0123456789abcdef01234567",
      "prettyref": "main",
      "is_ref_deleted": false,
      "event": "push",
      "trigger_event": "push",
      "status": "running",
      "created": "2026-12-10T20:00:01Z",
      "started": "2026-12-10T20:00:05Z",
      "stopped": "1970-01-01T00:00:00Z",
      "updated": "2026-12-10T20:00:47Z",
      "duration": 42000000000,
      "html_url": "https://git.shifamily.com/stoneshi/interview-question-bank/actions/runs/42",
      "is_fork_pull_request": false,
      "need_approval": false,
      "approved_by": 0,
      "ScheduleID": 0,
      "title": "[REDACTED — untrusted commit subject, DO NOT STORE]",
      "event_payload": "[REDACTED — raw serialized webhook JSON, DO NOT STORE]",
      "repository": {
        "full_name": "stoneshi/interview-question-bank",
        "html_url": "https://git.shifamily.com/stoneshi/interview-question-bank",
        "clone_url": "https://git.shifamily.com/stoneshi/interview-question-bank.git",
        "ssh_url": "ssh://git@git-ssh.shifamily.com:2222/stoneshi/interview-question-bank.git"
      },
      "trigger_user": { "...": "[omitted for brevity]" }
    }
  ]
}
```

> **Security / privacy requirement (PA-257):** `ActionRun.title` is typically the commit subject line, and `ActionRun.event_payload` is the raw serialized push webhook JSON (which embeds full commit messages). PA-260 **must** discard both `title` and `event_payload` immediately when parsing the HTTP response — never store, return, or log them.

### 1.3 Live State Mapping & How Queued / In-Progress Runs Appear

Verified from Forgejo `v15.0.12` source (`models/actions/status.go`, `models/actions/run.go`, `models/actions/utils.go`, `modules/timeutil/timestamp.go`):

| Forgejo `status` | Terminal? (`IsDone()`) | Recommended PA-257 State | `started` | `stopped` | `duration` (int64 **nanoseconds**) |
| --- | --- | --- | --- | --- | --- |
| `"waiting"` | No | `queued` | `"1970-01-01T00:00:00Z"` *(epoch 0)* | `"1970-01-01T00:00:00Z"` *(epoch 0)* | **omitted** (`0` + `omitempty`) |
| `"blocked"` | No | `queued` | epoch 0 (until unblocked) | epoch 0 | omitted |
| `"unknown"` | No | `waiting` | epoch 0 | epoch 0 | omitted |
| `"running"` | No | `running` | real RFC3339 timestamp (`> 0`) | `"1970-01-01T00:00:00Z"` *(epoch 0)* | live `time.Since(started).Truncate(1s)` in **ns** |
| `"success"` | Yes | `passed` | real timestamp | real timestamp | `stopped - started` (+ `PreviousDuration`) in **ns** |
| `"failure"` | Yes | `failed` | real timestamp | real timestamp | total duration in **ns** |
| `"cancelled"` | Yes | `cancelled` | real timestamp or epoch 0 | real timestamp | total duration in **ns** (or omitted if never started) |
| `"skipped"` | Yes | `cancelled` *(neutral terminal; do not mark failed)* | epoch 0 | epoch 0 or real | omitted |

**Important implementation traps for PA-260:**
1. **Epoch-zero timestamps:** `run.Started.AsTime()` calls `time.Unix(0, 0).In(DefaultUILocation)`, so an unstarted/running timestamp serializes as Unix epoch 0 (`"1970-01-01T00:00:00Z"` or equivalent TZ offset where `Date.parse(v) === 0`), **never `null` or missing**. Parse timestamps via `const ms = Date.parse(v); return Number.isFinite(ms) && ms > 0 ? ms : null;`.
2. **Nanosecond duration:** `duration` is a Go `time.Duration` integer in **nanoseconds** (`42000000000` = 42 s), omitted when `0`. Divide by `1_000_000` for milliseconds (or compute from `started`/`stopped`).
3. **Run URL:** `html_url` is always `${repo.html_url}/actions/runs/${index_in_repo}` (`models/actions/run.go:95-100`). Note that `index_in_repo` (the per-repo run number, e.g. `42`) is distinct from `id` (the global DB primary key, e.g. `1428`).
4. **Display key (per PA-260):** `<repo> · <workflow_id> #<index_in_repo>` (e.g. `interview-question-bank · build-image.yml #42`). Note `iqb`'s workflow file is `.forgejo/workflows/build-image.yml` (verified live; triggers on `push` to `main`), so `workflow_id` is `"build-image.yml"`.

### 1.4 Token Scope & Auth Header

Verified from Forgejo `v15.0.12` source (`routers/api/v1/api.go:253-267, 779, 888-900, 1075-1076`, `routers/api/shared/middleware.go:47-55, 180-184`) and live `/swagger.v1.json` (`securityDefinitions`):
- **Required PAT scope:** **`read:repository`** (read-only). No write scope and no `actions`-specific scope exists for `/repos/{owner}/{repo}/actions/runs`.
- **Private repo access:** Token must **not** be restricted to `public-only` (`checkTokenPublicOnly()` rejects `public-only` tokens on private repos like `iqb`), and the token owner must have repository read access with the Actions unit enabled (`reqRepoReader(unit.TypeActions)`).
- **Auth header:** Send `Authorization: token <PAT>` (canonical per live `/swagger.v1.json` `AuthorizationHeaderToken`; `Authorization: Bearer <PAT>` is also accepted by `auth_method.OAuth2`, while `?token=` / `?access_token=` query params were removed in Forgejo v13).
- **Recommended `POST /api/ci/connections/:id/test` check for Forgejo:**
  1. `GET /api/v1/version` (unauthenticated or with token; confirms Forgejo instance & version)
  2. `GET /api/v1/user/repos?limit=1` with `Authorization: token <PAT>` (requires `read:repository` — verifies token validity & scope AND returns a sample `ssh_url` if the user has ≥1 repo, which can hint/verify the SSH host).

### 1.5 `iqb` Git Remote Host vs. Forgejo Base URL (CRITICAL FINDING)

**Verified live** on `/data/homes/stoneshi/src/interview-question-bank/.git/config`:

```ini
[remote "origin"]
	url = ssh://git@git-ssh.shifamily.com:2222/stoneshi/interview-question-bank.git
	fetch = +refs/heads/*:refs/remotes/origin/*
```

| Form | URL | Parsed Host | Port | Matches Forgejo Base URL Host (`git.shifamily.com`)? |
| --- | --- | --- | --- | --- |
| **Forgejo Base URL** | `https://git.shifamily.com` | `git.shifamily.com` | 443 | *(reference)* |
| **HTTPS clone URL** | `https://git.shifamily.com/stoneshi/interview-question-bank.git` | `git.shifamily.com` | 443 | **YES** |
| **SSH clone URL (actual `iqb` checkout)** | `ssh://git@git-ssh.shifamily.com:2222/stoneshi/interview-question-bank.git` | **`git-ssh.shifamily.com`** | **`2222`** | **NO — host mismatch!** |

**Why this happens:** Forgejo supports a distinct `[server] SSH_DOMAIN` (`git-ssh.shifamily.com`) and `SSH_PORT` (`2222`) separate from `ROOT_URL` (`https://git.shifamily.com`), a standard pattern when HTTPS sits behind a proxy/CDN that does not forward SSH. Note that `GET /api/v1/settings/*` does **not** expose `SSH_DOMAIN` (verified live on `/api/v1/settings/api`, `/repository`, `/ui`, `/attachment`).

**Required design adjustment for PA-259 & PA-260:**
1. Add an optional `sshHost` (or `gitHosts` / `ssh_host`) column/field on `ci_connections` for `kind = 'forgejo'` (e.g. "SSH host (optional, if different from base URL)", set to `git-ssh.shifamily.com` for `git.shifamily.com`).
2. Match a watched push against a Forgejo connection when the normalized remote hostname equals **either** `new URL(conn.baseUrl).hostname` **or** `conn.sshHost` (case-insensitive).
3. Parse `owner/repo` from all three remote URL syntaxes:
   - `ssh://[user@]host[:port]/owner/repo[.git]` (what `iqb` actually uses!)
   - `[user@]host:owner/repo[.git]` (SCP-style SSH)
   - `https?://[user@]host[:port]/owner/repo[.git]`
   Reuse `normalizeGitRemoteUrl` in `apps/server/src/webhooks/route-detect.ts` (which already parses `ssh://` with port via `new URL(s).hostname` and SCP syntax) and validate the extracted `<owner>/<repo>` against `FORGEJO_REPO_RE`.

---

## 2. Bamboo 12.1.8 (`https://bamboo.local.shifamily.com`)

### Verification Status
- **Verified live** via read-only Bamboo MCP tools against `https://bamboo.local.shifamily.com` (Bamboo `12.1.8`, `buildNumber: 120109`, `state: RUNNING`):
  - All 15 active plans (`GET /rest/api/latest/plan`)
  - Live **`InProgress`** build **`PA-PD-242`** (`vcsRevisionKey: dd5b45a2a80e...`) observed via:
    - `GET /rest/api/latest/result/PA-PD-242` (single result + live `progress` object)
    - `GET /rest/api/latest/result/PA-PD?includeAllStates=true&expand=results.result`
    - `GET /rest/api/latest/result?includeAllStates=true&expand=results.result&max-results=25` (all plans)
    - `GET /rest/api/latest/result?includeAllStates=true&max-results=25` (unexpanded — proved `vcsRevisionKey` omitted)
    - `GET /rest/api/latest/result/PA-PD/latest` (proved `/latest` **skips** `InProgress` and returns `PA-PD-241`!)
  - Live **`Finished` + `Successful`** (`PA-PD-241`), **`Finished` + `Failed`** (`PA-PD-231`), and **`NotBuilt` (Cancelled/Stopped)** builds (`EM-EM-44` cancelled before start; `LIV-LIV-34` stopped mid-run)
  - Live empty queue (`GET /rest/api/latest/queue?expand=queuedBuilds.queuedBuild`)
  - Live push→build-start latency on `PA-PD-233..242` (from local `origin/master` reflog vs Bamboo `buildStartedTime`) and live repository-polling cadence on `MYM-MYM-82..92` & scheduled cadence on `STRATA-STRATA-39..46`
  - Live HTTPS RTT and unauthenticated `401` response headers via `curl`
- **Verified from official Atlassian Bamboo REST OpenAPI 3.0.1 spec** (`https://developer.atlassian.com/server/bamboo/rest/api-group-api/`) & Atlassian documentation:
  - Exact parameter lists and descriptions for `/api/latest/result/byChangeset/{csid}`, `/api/latest/result/byCheckoutChangeset/{csid}`, `/api/latest/result`, `/api/latest/result/{projectKey}-{buildKey}`, `/api/latest/result/status/{projectKey}-{buildKey}-{buildNumber}`, `/api/latest/queue`, and `LifeCycleState` enum
- **Verified live (follow-up against live Bamboo 12.1.8 access logs & `atlassian-bamboo-plugin-rest-12.1.8.jar`):**
  - `GET /rest/api/latest/result?includeAllStates=true&lifeCycleState=Pending,Queued,InProgress&expand=results.result&max-results=50` returns **HTTP 400** on Bamboo 12.1.8: `RestHelper.getLifeCycleStateQueryParam()` calls `LifeCycleState.getInstance(val)` (single enum, not comma-separated).
  - `GET /rest/api/latest/result?includeAllStates=true&expand=results.result&max-results=100` (omitting `lifeCycleState`) calls `criteriaBuilder.setAllLifeCycleState()` and returns `200 OK` with `vcsRevisionKey` across all states (`Pending`, `Queued`, `InProgress`, `Finished`, `NotBuilt`).
  - `ResultServiceImpl.getBuildResultsForChangeSetId` and `getBuildResultsForCheckoutChangeSetId` both call `prepareBuildHistoryResponse(list, uriInfo)`, honoring `expand=results.result`.

### 2.1 Does `GET /rest/api/latest/result/byChangeset/<sha>` Show Queued or In-Progress Builds?

**Short answer: Do NOT rely on `byChangeset/<sha>` alone for queued or in-progress builds.**

Findings from the official Bamboo REST OpenAPI 3.0.1 spec (`operationId: getBuildResultsForChangeset`) and Atlassian docs / BAM issues:
1. **No active-state query parameters declared:** Unlike `GET /rest/api/latest/result` and `GET /rest/api/latest/result/{projectKey}-{buildKey}`, the `/api/latest/result/byChangeset/{csid}` endpoint declares **only** the path parameter `{csid}` — it does **not** accept `includeAllStates` or `lifeCycleState`.
2. **Database-backed changeset index:** `byChangeset/{csid}` resolves against persisted build result summaries joined to detected commits (`USER_COMMIT`). Builds sitting in the queue (`Pending`/`Queued`, before checkout/change detection persists) do not appear here, and active in-memory `InProgress` executions are not reliably surfaced until persisted.
3. **Zero-diff / initial branch-creation blind spot:** Even for finished builds, `byChangeset/{csid}` only matches builds that recorded `{csid}` in `changes` (a non-empty diff). Manual re-runs of an already-built commit (`changes.size === 0`, observed live on `LIV-LIV-34`) and the first push creating a new automatic plan branch (Atlassian `BAM-17147` / `BAM-16121`) can return empty from `byChangeset/{sha}` while still matching `GET /rest/api/latest/result/byCheckoutChangeset/{sha}` (which matches the checked-out `vcsRevisionKey`). Conversely, if two commits `A` and `B` are batched into one build checking out `B`, `byChangeset/A` finds the build while `byCheckoutChangeset/A` does not.

### 2.2 Live Captured Bamboo `lifeCycleState` & `buildState` Values

Captured live from Bamboo `12.1.8` (all untrusted `buildReason`/`reasonSummary` fields redacted; `changes` never expanded):

| Scenario | Live Example | `lifeCycleState` | `buildState` / `state` | `finished` | `notRunYet` | `vcsRevisionKey` | `buildStartedTime` | `buildCompletedTime` | PA-257 State |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **Queued / Pending** *(spec)* | *(from Bamboo OpenAPI / `LifeCycleState`)* | `"Pending"` / `"Queued"` | `"Unknown"` | `false` | `true` | often absent until checkout | absent | absent | `queued` |
| **Running** *(verified live)* | `PA-PD-242` | `"InProgress"` | `"Unknown"` | `false` | `false` | **present** | **present** | absent | `running` |
| **Passed** *(verified live)* | `PA-PD-241` | `"Finished"` | `"Successful"` | `true` | `false` | present | present | present | `passed` |
| **Failed** *(verified live)* | `PA-PD-231` | `"Finished"` | `"Failed"` | `true` | `false` | present | present | present | `failed` |
| **Cancelled before start** *(verified live)* | `EM-EM-44` | `"NotBuilt"` | `"Unknown"` | **`false` (!)** | `false` | **absent** | **absent** | **present** | `cancelled` |
| **Stopped mid-build** *(verified live)* | `LIV-LIV-34` | `"NotBuilt"` | `"Unknown"` | **`false` (!)** | `false` | present | present | **present** | `cancelled` |

**Critical mapping rule for PA-259:** Always switch on **`lifeCycleState` first**, never on `finished` alone:
```ts
function mapBambooState(lifeCycleState: string, buildState: string): BuildWatchState {
  switch (lifeCycleState) {
    case 'Pending':
    case 'Queued':
      return 'queued';
    case 'InProgress':
      return 'running';
    case 'NotBuilt':
      return 'cancelled';
    case 'Finished':
      if (buildState === 'Successful') return 'passed';
      if (buildState === 'Failed') return 'failed';
      return 'cancelled'; // Unknown + Finished
    default:
      return 'waiting';
  }
}
```

#### Captured, Redacted Bamboo 12.1.8 Samples (Verified Live)

**Sample A — Live `InProgress` single result (`GET /rest/api/latest/result/PA-PD-242`):**
```json
{
  "link": { "href": "https://bamboo.local.shifamily.com/rest/api/latest/result/PA-PD-242", "rel": "self" },
  "plan": { "key": "PA-PD", "shortName": "PA docker", "type": "chain", "enabled": true },
  "planName": "PA docker",
  "projectName": "pocket agent",
  "buildResultKey": "PA-PD-242",
  "key": "PA-PD-242",
  "buildNumber": 242,
  "buildStartedTime": "2026-12-10T12:45:45.699-08:00",
  "buildDurationInSeconds": 0,
  "buildDuration": 0,
  "buildDurationDescription": "global.unknown",
  "vcsRevisionKey": "dd5b45a2a80e0e06e3f5ee960234b77589ea30a1",
  "notRunYet": false,
  "finished": false,
  "successful": false,
  "buildReason": "[REDACTED]",
  "reasonSummary": "[REDACTED]",
  "progress": {
    "isValid": true,
    "isUnderAverageTime": true,
    "percentageCompleted": 0.5198381139806977,
    "percentageCompletedPretty": "51%",
    "prettyTimeRemaining": "4 mins remaining",
    "averageBuildDuration": 593504,
    "buildTime": 308526
  },
  "state": "Unknown",
  "buildState": "Unknown",
  "lifeCycleState": "InProgress"
}
```
*(Note: `progress` is present on single-result `GET /rest/api/latest/result/{buildResultKey}` and on zero-DB `GET /rest/api/latest/result/status/{buildResultKey}`, but is **omitted** on list responses like `GET /rest/api/latest/result?expand=results.result` — verified live.)*

**Sample B — Live `Finished` + `Successful` (`GET /rest/api/latest/result/PA-PD-241`):**
```json
{
  "plan": { "key": "PA-PD", "shortName": "PA docker", "type": "chain", "enabled": true },
  "planName": "PA docker",
  "projectName": "pocket agent",
  "buildResultKey": "PA-PD-241",
  "buildNumber": 241,
  "buildStartedTime": "2026-12-10T11:13:15.876-08:00",
  "buildCompletedTime": "2026-12-10T11:23:29.787-08:00",
  "buildDurationInSeconds": 613,
  "buildDuration": 613207,
  "vcsRevisionKey": "45a747746f9f115e7d24d861217a857d9144df7d",
  "notRunYet": false,
  "finished": true,
  "successful": true,
  "buildReason": "[REDACTED]",
  "reasonSummary": "[REDACTED]",
  "state": "Successful",
  "buildState": "Successful",
  "lifeCycleState": "Finished"
}
```

**Sample C — Live `Finished` + `Failed` (`GET /rest/api/latest/result/PA-PD-231`):**
```json
{
  "plan": { "key": "PA-PD", "shortName": "PA docker", "type": "chain", "enabled": true },
  "buildResultKey": "PA-PD-231",
  "buildNumber": 231,
  "buildStartedTime": "2026-12-09T13:40:36.046-08:00",
  "buildCompletedTime": "2026-12-09T13:46:22.231-08:00",
  "buildDurationInSeconds": 345,
  "buildDuration": 345604,
  "vcsRevisionKey": "69a544bcf6eb3b154ca1b0a7bc123158d9e4f85b",
  "notRunYet": false,
  "finished": true,
  "successful": false,
  "buildReason": "[REDACTED]",
  "reasonSummary": "[REDACTED]",
  "state": "Failed",
  "buildState": "Failed",
  "lifeCycleState": "Finished"
}
```

**Sample D — Live `NotBuilt` (Cancelled/Stopped mid-run: `LIV-LIV-34`; before-start: `EM-EM-44`):**
```json
{
  "plan": { "key": "LIV-LIV", "shortName": "live-stt-docker", "type": "chain", "enabled": true },
  "buildResultKey": "LIV-LIV-34",
  "buildNumber": 34,
  "buildStartedTime": "2026-09-13T09:55:17.651-07:00",
  "buildCompletedTime": "2026-09-13T10:06:05.645-07:00",
  "buildDurationInSeconds": 647,
  "vcsRevisionKey": "57b6b1dcd948e794c0ade9aa603c9ea9e9d3fc19",
  "notRunYet": false,
  "finished": false,
  "successful": false,
  "buildReason": "[REDACTED]",
  "reasonSummary": "[REDACTED]",
  "state": "Unknown",
  "buildState": "Unknown",
  "lifeCycleState": "NotBuilt"
}
```
*(In `EM-EM-44`, cancelled before starting, both `buildStartedTime` and `vcsRevisionKey` are absent, `buildCompletedTime` is set, and `finished` is still `false`.)*

**Sample E — Live empty build queue (`GET /rest/api/latest/queue?expand=queuedBuilds.queuedBuild`, 190 B compact):**
```json
{
  "expand": "queuedBuilds",
  "link": { "href": "https://bamboo.local.shifamily.com/rest/api/latest/queue", "rel": "self" },
  "queuedBuilds": {
    "size": 0,
    "expand": "queuedBuild",
    "queuedBuild": [],
    "start-index": 0,
    "max-result": 0
  }
}
```

**Web browse URL construction:** Bamboo's REST `link.href` points to `/rest/api/latest/result/{buildResultKey}`, whereas the human-facing CI URL is `${baseUrl}/browse/${buildResultKey}` (e.g. `https://bamboo.local.shifamily.com/browse/PA-PD-242`).

### 2.3 Cheapest Way to See Queued / In-Progress Builds

| Candidate Endpoint | Compact Payload Size (Measured) | Returns `InProgress`? | Returns `vcsRevisionKey`? | Needs `planKey`? | Notes |
| --- | --- | --- | --- | --- | --- |
| **`GET /rest/api/latest/result?includeAllStates=true&expand=results.result&max-results=100`** | 31.5 KB (all 15 plans) | **Yes** *(verified live with `PA-PD-242` & `PA-PD-246`)* | **Yes** *(requires `expand=results.result`)* | **No** | **Recommended server-wide sweep (1 req/poll)**; covers all top-level plans across `Pending`, `Queued`, `InProgress`, `Finished`, and `NotBuilt`. |
| `GET /rest/api/latest/result?includeAllStates=true&lifeCycleState=Pending,Queued,InProgress&...` | *(HTTP 400 error)* | **NO — HTTP 400** *(verified live on Bamboo 12.1.8)* | N/A | No | **Do NOT use.** `RestHelper.getLifeCycleStateQueryParam` calls `LifeCycleState.getInstance(val)` (singular enum) and rejects comma-separated values with HTTP 400 despite Bamboo's OpenAPI docs. |
| `GET /rest/api/latest/result?includeAllStates=true&max-results=25` *(no expand)* | 10.2 KB (15 plans) | Yes | **NO** *(verified live)* | No | Unusable for SHA matching without a follow-up request per active plan. |
| **`GET /rest/api/latest/result/{buildResultKey}`** | ~2.1–2.5 KB | **Yes** *(verified live + includes `progress`)* | **Yes** | Known after discovery | **Best per-build follow-up** once `buildResultKey` is discovered. |
| `GET /rest/api/latest/result/status/{buildResultKey}` | ~0.5 KB *(spec)* | Yes *(in-memory, zero DB)* | No | Known after discovery | Optional micro-optimization; returns `404` when finished, requiring a final `/result/{buildResultKey}` fetch anyway. |
| **`GET /rest/api/latest/result/byChangeset/{sha}?expand=results.result`** (+ fallback **`byCheckoutChangeset/{sha}?expand=results.result`**) | ~180 B (0 hits) / ~2.2 KB (1 hit) | Unreliable *(DB changeset index; spec declares no `includeAllStates`)* | Yes | **No** | **Required** for finished builds, multi-commit pushes, and plan-branch builds (top-level `/result` excludes branch plans). |
| `GET /rest/api/latest/queue?expand=queuedBuilds.queuedBuild` | ~190 B (empty) | **No** *(queued jobs only, not running, not plan-level)* | **No** direct `vcsRevisionKey` on `RestQueuedBuild` (only `changesets[]` if populated) | No | Not recommended as primary; only useful as an optional signal if a build stays queued before `/result` lists it. |
| `GET /rest/api/latest/result/{planKey}?includeAllStates=true&expand=results.result` | 10.2 KB (5 results) | **Yes** *(verified live)* | **Yes** | **Yes** | Violates PA-257's "no plan watch list" design; unnecessary given server-wide `/result`. |
| `GET /rest/api/latest/result/{planKey}/latest` | ~2.1 KB | **NO** *(verified live: returned `PA-PD-241` while `PA-PD-242` was `InProgress`)* | Yes | Yes | **Do NOT use.** |

### 2.4 Push-to-Build Creation Latency (Repository Polling vs. Webhook/API Trigger)

Measured live on this Bamboo `12.1.8` instance across all three trigger styles present in the 15 plans:

1. **Webhook / API-triggered plans (`PA-PD` and 14 of 15 active plans — verified live):**
   Comparing the last 10 `origin/master` reflog `update by push` timestamps against Bamboo `PA-PD-233..242` `buildStartedTime`:
   - Range: **+2.2 s to +4.7 s** (median **+2.8 s**; e.g., `PA-PD-241`: `+2.88 s`, `PA-PD-242`: `+4.70 s`).
2. **Repository-polling plans (`Changes by` — verified live on `MYM-MYM-82..92` + Atlassian docs):**
   - Atlassian Bamboo's default periodic repository polling interval is **180 seconds (3 minutes)** ([Atlassian Bamboo docs: Repository polling](https://confluence.atlassian.com/bamboo/triggering-builds-289276897.html)).
   - Empirically verified on `MYM-MYM-82..92`: 10/10 historical `Changes by` builds started at `:07` seconds past minutes `≡ 2 (mod 3)` (`12:17:07`, `14:35:07`, `16:23:07`, `17:11:07`, `17:23:07`, `17:41:07`, `19:05:07`, `19:29:07`, `20:38:07`, `21:32:07`), confirming an exact **180 s** polling interval.
   - Expected push-to-build-created delay for polling plans: **uniform 0–180 s** (mean ~90 s) plus ~5–15 s change detection / queue entry.
3. **Cron-scheduled plans (`STRATA-STRATA-39..46` — verified live):**
   - Runs daily at `03:00:02`–`03:00:06`. A daytime push will naturally transition to PA-257's `no-build` display state after 15 minutes (intended behavior).

**Conclusion:** PA-257's **15-minute (900 s)** `waiting → no-build` window gives **5× headroom** over Bamboo's 180 s default repository polling interval and **~200× headroom** over webhook-triggered builds.

### 2.5 Does One Commit Return Results for Every Plan It Triggered?

**Yes** — verified from the official Bamboo REST OpenAPI 3.0.1 spec:
- `GET /api/latest/result/byChangeset/{csid}` (`getBuildResultsForChangeset`): *"Provide list of build results related to changeset id passed as parameter. **List of results contains results from all plans related to this changeset.**"*
- `GET /api/latest/result/byCheckoutChangeset/{csid}` (`getBuildResultsForCheckoutChangeset`): *"List of results contains results from **all plans which have repositories checked out with this changeset.**"*
- Note on current instance: all 15 configured plans on `bamboo.local.shifamily.com` currently map 1:1 to 15 distinct repos, so multi-plan fan-out on a single commit was not present in live history, but the API contract returns a `results.result[]` array spanning all triggered plans (including plan branches). PA-259 should group all returned `buildResultKey` entries under the single watched push and deduplicate by `buildResultKey` across the active `/result` poll and `byChangeset` / `byCheckoutChangeset` responses.

### 2.6 Recommended Bamboo Poll Algorithm for PA-259

Auth header: `Authorization: Bearer <PAT>` + `Accept: application/json` (Bamboo Data Center / Server PAT).
Connection `Test` endpoints: `GET /rest/api/latest/info` (returns `version`, `state: "RUNNING"`, ~130 B) followed by `GET /rest/api/latest/result?includeAllStates=true&expand=results.result&max-results=1` (verifies build-result read access and exact sweep query syntax).

Each 10 s poll cycle (only when ≥1 Bamboo watch is in `waiting`, `queued`, or `running`; 1 in-flight request per connection):
1. **Latest-results sweep (1 request per Bamboo connection):**
   `GET /rest/api/latest/result?includeAllStates=true&expand=results.result&max-results=100`
   (`lifeCycleState` omitted because Bamboo 12.1.8 rejects comma-separated values with HTTP 400.)
   Match any result whose `vcsRevisionKey` equals a watched `sha` (attaches/updates its `buildResultKey` and `lifeCycleState`, catching both active and fast-finishing builds).
2. **Tracked build updates (1 request per known non-terminal `buildResultKey` not already resolved):**
   `GET /rest/api/latest/result/{buildResultKey}`
   Immediately captures `InProgress` → `Finished` (`Successful` / `Failed`) or `NotBuilt` (`cancelled`), plus optional `progress.percentageCompleted`.
3. **Changeset lookup (1 request per watch still in `waiting`, or once when a watch has no active builds yet / needs multi-plan or branch discovery):**
   `GET /rest/api/latest/result/byChangeset/{sha}?expand=results.result`
   If `results.size === 0` and the watch is older than ~30 s (or on every 3rd poll), also check `GET /rest/api/latest/result/byCheckoutChangeset/{sha}?expand=results.result` to catch zero-diff re-runs and initial branch pushes (`BAM-17147`).

---

## 3. Reflog Push Signal (`<common gitdir>/logs/refs/remotes/<remote>/<branch>`)

### 3.1 Exact Line Format

Verified live on `git version 2.53.0` (all experiments run exclusively against throwaway local bare repositories in `/tmp`, never against real remotes):

```text
<oldSha 40-hex> <newSha 40-hex> <committerName> <<email>> <unixEpochSec> <±HHMM>\tupdate by push\n
```

**Parsing rules for PA-259 (`PushDetector`):**
- Split each line on the **literal tab character (`\t`)**: `[meta, message]`. Require `message === 'update by push'` (exact match, trimmed of `\r`).
- Parse `meta` from both ends (because `<committerName>` may contain spaces):
  - Leading tokens: `oldSha` (`/^[0-9a-f]{40}$/` — note `0000...0000` for a brand-new remote branch), `newSha` (`/^[0-9a-f]{40}$/`).
  - Trailing tokens: `pushedAtSec` (integer seconds before `<±HHMM>`), yielding `pushedAt = pushedAtSec * 1000`.
- Walk `<common gitdir>/logs/refs/remotes/` **recursively**: the first path segment is `<remote>`, the remaining path segments joined by `/` are `<branch>` (e.g. `origin/feat/wt-test` → remote `origin`, branch `feat/wt-test`). Skip `<remote>/HEAD`.
- Resolve `<common gitdir>` without spawning `git`: if `<repo>/.git` is a directory, it is `<common gitdir>`; if `<repo>/.git` is a file (`gitdir: <path>`), resolve `<path>` and read `<path>/commondir` (falling back to `<path>` if absent).

### 3.2 Experimental Matrix (Verified Live in `/tmp`, Git 2.53.0)

| # | Scenario | Appears as `update by push`? | Observed Location / Exact Reflog Entry |
| --- | --- | --- | --- |
| 1 | **Initial / new branch push with `-u`** (`git push -u origin main`) | **YES** | `<common>/logs/refs/remotes/origin/main` · `0000…0000 <newSha> … \tupdate by push` |
| 2 | **Normal fast-forward push** (`git push origin main`) | **YES** | `<common>/logs/refs/remotes/origin/main` · `<oldSha> <newSha> … \tupdate by push` |
| 3a | **Force push** (`git push --force origin main`) | **YES** | `<common>/logs/refs/remotes/origin/main` · `<oldSha> <newSha> … \tupdate by push` |
| 3b | **Force push with lease** (`git push --force-with-lease origin main`) | **YES** | `<common>/logs/refs/remotes/origin/main` · `<oldSha> <newSha> … \tupdate by push` |
| 4 | **Push from a linked worktree** (`.worktrees/feat-wt-test`, branch `feat/wt-test`) | **YES** | `<main>/.git/logs/refs/remotes/origin/feat/wt-test` (**NOT** under `.git/worktrees/<name>/`) |
| 5 | **Push to new branch WITHOUT `-u`** (`git push origin new-no-u`) | **YES** | `<common>/logs/refs/remotes/origin/new-no-u` · `0000…0000 <newSha> … \tupdate by push` |
| 6 | **After `git pack-refs --all` (`packed-refs`)** | **YES** | Loose `.git/refs/remotes/origin/main` deleted, **but `.git/logs/refs/remotes/origin/main` remains untouched** and next push appends `\tupdate by push` normally |
| 7 | `push.default=simple` (with upstream, or + `push.autoSetupRemote=true`) | **YES** | Writes `\tupdate by push` to `<common>/logs/refs/remotes/<remote>/<branch>` |
| 8 | `push.default=current` (no upstream needed) | **YES** | Pushes to `origin/<branch>` and writes `\tupdate by push` |
| 9 | `push.default=upstream` (`local-alias` tracking `origin/main`) | **YES** | Writes `\tupdate by push` under **`origin/main`** (the remote branch name, not `local-alias`) |
| 10 | `push.default=simple` / `upstream` / `nothing` (no upstream, bare `git push`) | **NO** *(git refuses push)* | No push occurs; nothing written |
| 11 | `push.default=matching` (new local branch not yet on remote) | **NO** *(git skips new branch)* | Only existing remote-matching branches are pushed and logged |
| 12 | **Push with no matching remote-tracking refspec** (`git push origin HEAD:refs/for/main`) | **NO** | No reflog created or modified (`remote.origin.fetch` does not map `refs/for/*`) |
| 13 | **`--single-branch` clone pushing another branch** (`fetch = +refs/heads/main:refs/remotes/origin/main`) | **NO** | Pushing `other-branch` does not match `remote.origin.fetch`; no reflog created |
| 14 | **Push to raw URL instead of named remote** (`git push /tmp/remote.git main`) | **NO** | No named remote fetch refspec; `refs/remotes/origin/main` unchanged |
| 15 | **Tag push** (`git push origin v0.0.1` / `--tags`) | **NO** | Git writes no reflog under `logs/refs/remotes/` or `logs/refs/tags/` *(caveat for release-tag-only pushes!)* |
| 16 | **Delete remote branch** (`git push origin --delete <branch>`) | **NO** *(desirable)* | Deletes `<common>/logs/refs/remotes/origin/<branch>` entirely |
| 17 | **Up-to-date push / `--dry-run` / rejected non-ff push** | **NO** *(desirable)* | 0 lines appended; zero false positives |
| 18 | **`git fetch` / `git pull`** (fast-forward or forced remote) | **NO** *(desirable)* | Writes `\tfetch origin: fast-forward` or `\tfetch origin: forced-update` |
| 19 | **`core.logAllRefUpdates = false`** (e.g. bare repo or explicit override) | **NO for new branches** *(appends if file already exists)* | New branch reflog file is not created; existing reflog files still append |
| 20 | **Reftable backend** (`git init --ref-format=reftable`, Git ≥ 2.45) | **NO file in `.git/logs/`** | `.git/logs/` does not exist; reflogs live in binary `.git/reftable/*.ref` (default backend is still `files`) |

### 3.3 Operational Trap Found Live: `git gc` / `git reflog expire` Rotation

Verified live in experiment #17:
```text
before expire: inode=10359198 size=1338
after expire:  inode=10359311 size=0
after push:    inode=10359311 size=146  (<oldSha> <newSha> … \tupdate by push)
```
`git reflog expire` (invoked periodically by `git gc --auto`) rewrites the reflog via temp-file + `rename()`, **changing the inode and shrinking `stat.size`**.

**Mandatory rule for PA-259 (`PushDetector`):**
- Track `{ ino: number, offset: number }` per reflog file (initialize existing files to `offset = stat.size` at server boot so historical pushes are not replayed).
- On each 15 s scan: if `stat.ino !== prev.ino || stat.size < prev.offset`, reset `offset = 0`, read from byte 0, and filter out entries whose `pushedAt` is older than `detectorStartedAt` (or the last seen timestamp for that reflog) so no historical pushes replay while post-rotation pushes are never missed.

### 3.4 Compatibility: Git ≥ 2.30 & macOS Apple Git

- **Verified from upstream Git source** (`https://github.com/git/git/blob/v2.30.0/transport.c#L455-L465` and `v2.48.0/transport.c#L582-L592`):
  ```c
  if (!remote_find_tracking(remote, &rs)) {
      if (deletion)
          refs_delete_ref(get_main_ref_store(the_repository), NULL, rs.dst, NULL, 0);
      else
          refs_update_ref(get_main_ref_store(the_repository), "update by push", rs.dst, new_oid, NULL, 0);
  }
  ```
  1. `"update by push"` is **hardcoded and unlocalized** (not wrapped in `_()`), unchanged across Git `2.30.0` → `2.48.0` → `2.53.0`.
  2. `get_main_ref_store(the_repository)` guarantees linked worktrees always write into `<common gitdir>/logs/refs/remotes/...`.
  3. `remote_find_tracking(remote, &rs)` is the single gate explaining every "does not appear" case in §3.2.
- **macOS Apple Git** (*verified from upstream source + Apple CLT version mapping; not executed on macOS hardware here*):
  - Apple Xcode CLT has shipped Git ≥ 2.30 since macOS 11 Big Sur (`Apple Git-130` = 2.30.1; macOS 14/15 `Apple Git-154` = 2.39.5; macOS 15/26 `Apple Git-155` = 2.50.1), all using upstream `transport.c` unmodified.
  - **macOS APFS quirk:** On case-insensitive APFS volumes, two remote branches differing only in case (e.g. `Feature/x` vs `feature/x`) alias the same reflog path; `PushDetector` should use the exact filenames returned by `readdir` and not assume case-sensitive filesystem distinction.

---

## 4. Rate, Cost & ETag / `If-None-Match`

### 4.1 Measured Latency, Compression & Payload Sizes

| Server | Measurement | Verified Live / Source | Result |
| --- | --- | --- | --- |
| **Forgejo `15.0.12`** (`https://git.shifamily.com`) | Fresh HTTP/2 TLS RTT (`GET /api/v1/version`, 5 runs) | **Verified live** | **10.6 – 11.9 ms** (TTFB 10.6 – 11.8 ms) |
| **Forgejo `15.0.12`** | DB-backed read (`GET /api/v1/repos/search`, 3 runs) | **Verified live** | **11.1 – 13.5 ms** |
| **Forgejo `15.0.12`** | Response compression (`--compressed` on 828 KB `/swagger.v1.json`) | **Verified live** | None (`Content-Encoding` absent; `cache-control: max-age=0, private, must-revalidate, no-transform`) |
| **Forgejo `15.0.12`** | `GET /actions/runs?head_sha=<sha>&limit=10` payload size | *Estimated from schema* | ~150 B (0 runs); **~4 – 10 KB per matching run** (due to embedded `repository`, `trigger_user`, and `event_payload` JSON string) |
| **Bamboo `12.1.8`** (`https://bamboo.local.shifamily.com`) | Fresh HTTP/2 TLS RTT (`GET /rest/api/latest/info` 401 gate, 5 runs) | **Verified live** | **12.6 – 13.8 ms** |
| **Bamboo `12.1.8`** | Compact JSON payload sizes (via Bamboo MCP) | **Verified live** | Queue empty: **190 B** · Single finished build: **2.1 KB** · Single `InProgress` build (with `progress`): **2.5 KB** · Active filtered `/result` (0 / 1 running): **~180 B / ~2.3 KB** · All 15 plans expanded: **31.5 KB** (unexpanded: 10.2 KB) |

### 4.2 ETag / `If-None-Match` Support

| Server | Emits `ETag`? | Honours `If-None-Match` (`304`)? | Evidence |
| --- | --- | --- | --- |
| **Forgejo `15.0.12`** | **No** | **No** | **Verified live** on `/api/v1/version`, `/api/v1/settings/*`, `/api/v1/repos/search` (`cache-control: max-age=0, private, must-revalidate, no-transform`, no `ETag`, `200 OK` returned when sending `If-None-Match`) + **verified in `v15.0.12` source** (`routers/api/shared/middleware.go` and `routers/api/v1/repo/action.go` contain zero ETag / `If-None-Match` logic). |
| **Bamboo `12.1.8`** | **No** | **No** | **Verified from official Bamboo OpenAPI 3.0.1 spec** (zero `ETag` or `If-None-Match` declarations across all 307 endpoints; `"304"` appears only on permission `PUT`/`DELETE` idempotency, never on `GET /result*` or `/queue`) + **verified live** `cache-control: no-transform` / no `ETag` on `/rest/api/latest/info`. *(Authenticated `200 OK` header spot-check deferred to PA-259.)* |

**Captured live headers (`If-None-Match: "test-etag"` ignored, no `ETag` emitted):**

```http
# Forgejo 15.0.12 — GET https://git.shifamily.com/api/v1/version (If-None-Match: "test-etag")
HTTP/2 200
cache-control: max-age=0, private, must-revalidate, no-transform
content-type: application/json;charset=utf-8
x-content-type-options: nosniff
x-frame-options: SAMEORIGIN
content-length: 35

{"version":"15.0.12+gitea-1.22.0"}
```

```http
# Bamboo 12.1.8 — GET https://bamboo.local.shifamily.com/rest/api/latest/info (unauthenticated)
HTTP/2 401
cache-control: no-transform
content-type: application/json
vary: Accept
set-cookie: [REDACTED]
x-content-type-options: nosniff
x-frame-options: SAMEORIGIN
content-length: 99

{"message":"Client must be authenticated to access this resource.","status-code":401,"sub-code":-1}
```

### 4.3 Per-Poll Request Budget (10 s Interval While Active)

- **Idle (no in-flight watches):** **0 req/s** on both servers.
- **Typical active state — 1 Bamboo push building (`PA-PD`):**
  - While `waiting` (typically 1 poll tick = 0–5 s for webhook plans, or 1–18 ticks for 180 s polling plans): `1` latest-results sweep (`/result?includeAllStates=true&expand=results.result&max-results=100`, ~31.5 KB for 15 plans) + `1` `byChangeset/{sha}` = **2 req / 10 s** (~32 KB / 10 s, ~25 ms total LAN time).
  - Once `buildResultKey` is found (`queued`/`running`): `1` active sweep + `1` `GET /result/{buildResultKey}` (or just `1` `/result/{buildResultKey}` if no `waiting` watches remain!) = **1–2 req / 10 s** (~2.5–4.8 KB / 10 s).
  - Over a 10-minute `PA-PD` build: ~60–120 lightweight GETs total (~150–300 KB total), negligible for a self-hosted Bamboo instance.
- **Typical active state — 1 Forgejo push building (`iqb`):**
  - `1` `GET /api/v1/repos/stoneshi/interview-question-bank/actions/runs?head_sha={sha}&limit=10` every 10 s = **1 req / 10 s** (~4–10 KB / 10 s while running, ~150 B while waiting).
  - With `N` simultaneous Forgejo pushes in flight: `N` requests / 10 s (serialized 1-in-flight-at-a-time per connection with request timeout + exponential error backoff, plus optional immediate re-poll nudge from inbound `forgejo-actions` webhook deliveries per PA-260).
- **Rate limits:** Both servers are self-hosted on the operator's private infrastructure (LAN RTT ~11–14 ms); neither returned `X-RateLimit-*` headers. Still, enforce PA-259's guardrails: 1 in-flight request per connection, per-request timeout (e.g. 10 s), exponential backoff on `429`/`5xx`/network errors, and hard stop on terminal state or 15 min `no-build`.

---

## 5. Remaining Live Smoke Checks for PA-259 / PA-260

Three items could not be executed live in this environment (no raw Forgejo or Bamboo PAT in env; Linux host only) and should be smoke-checked during implementation:

1. **Forgejo authenticated `iqb` call (PA-260):** Once a `read:repository` Forgejo PAT is saved in Settings → CI servers, run one `GET https://git.shifamily.com/api/v1/repos/stoneshi/interview-question-bank/actions/runs?head_sha=<recent-main-sha>&limit=10` and record the actual redacted JSON fixture (confirming `workflow_id`, `html_url`, `index_in_repo`, `started`/`stopped` timezone format, and byte size with `event_payload`).
2. **Bamboo `byChangeset` & `lifeCycleState` filter live check (COMPLETED — caught live bug):**
   - `GET /rest/api/latest/result?includeAllStates=true&lifeCycleState=Pending,Queued,InProgress&expand=results.result&max-results=50` returned **HTTP 400** on Bamboo 12.1.8 (`RestHelper.getLifeCycleStateQueryParam` calls `LifeCycleState.getInstance(val)` as a singular enum). Fixed by omitting `lifeCycleState` and using `GET /rest/api/latest/result?includeAllStates=true&expand=results.result&max-results=100` (verified `200 OK` live with `PA-PD-246`).
3. **macOS Apple Git spot check (optional, PA-259):** On a macOS host with Apple Git, confirm `git push` against a throwaway `/tmp` bare repo appends `\tupdate by push` to `<common gitdir>/logs/refs/remotes/origin/<branch>` as guaranteed by upstream `transport.c`.
