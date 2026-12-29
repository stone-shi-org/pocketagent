# Home screen and composer

Detail moved out of `CLAUDE.md`, which holds the short core. "Above" and "below" may refer to a sibling doc.

### The home screen

`projects/index.ts` composes `GET /api/projects`: live sessions and on-disk conversations
merged into one chat list per directory. Two rules live here — a session that resumed a
transcript hides that transcript's row (they are one chat, and the session is the live view
of it), and a chat's timestamp falls back through `lastActivityAt → startedAt → createdAt`
so a brand new one does not sort last.

**The home screen has four top-level categories, not one list**: "Pocket Agents"
(`PocketAgentsSection`), "Shell" (`ShellSection`), "Notes" (`NotesSection`, PA-188), then
"Projects" (`ProjectList`), in that exact order in both desktop and phone layouts. **Shell is a category, not a project** (PA-25): `isShellSession`
(adopted, or `agent === 'shell'`) diverts a session out of `byCwd` entirely and
`ProjectService.shells` returns it as `ProjectsResponse.shells` — a flat,
`ShellSessionSummary[]` sibling of `projects`. This replaced a synthetic `ProjectInfo` with
`cwd: 'virtual:shell'` that had to lie about six fields to look like a folder and forced
every consumer of the project list to learn to skip a cwd that is not a path (the two
editor pickers, the containment filter, the worktree fold, `clear-finished`). Two
consequences worth knowing: a directory whose only activity was a shell no longer gets a
project card at all, and a shell row carries its own `cwd`/`cwdLabel`/`adopted` because
there is no card above it to inherit them from. Clearing is `POST
/api/shells/clear-finished` — no body, because the category has no directory to name — and
`SessionManager.forgetFinishedShells`'s two SQL clauses must keep mirroring
`isShellSession`, or the category lists rows that "Clear finished" silently leaves behind.
`virtual:webhooks` is still a synthetic project and is untouched by this. Known limitation:
the category is flat and unpaginated — no `CHAT_PAGE_SIZE` "show more" row — so "Clear
finished" is the answer to a long list rather than a page size.

**Every chat row carries one status dot, and it has four states** (PA-165,
`packages/protocol/src/chat-status.ts`): blue pulsing while a turn runs, amber pulsing while a
tool call waits on a human, green pulsing when a turn finished after anyone last looked, and a
steady yellow (the Agents view's idle colour) for a coding session that is alive, idle and
read. Approval beats running beats unread. The reporter's draft flashed the idle-read state
too; it is steady because most live sessions sit there, and it had no approval state at all,
which is the one where nothing happens until you act. A Pocket Agent chat has no process, so it
has no idle state — an idle one draws nothing. `chatDotState`/`plannerChatDotState` are the one
rule; `ChatStatusDot` draws it for the project tree, Pocket Agents, Shell and the desktop tab
strip, each with a label so colour is never the only signal. The facts are the server's:
`ChatSummary`/`PlannerChat` gain `awaitingApproval` and `unread`. **Read state is server-side**
(`chat_read_marks`, `chats/read-marks.ts`), so reading on the phone clears the desktop too: a
page that is on screen (`active` *and* `document.visibilityState`, via `useMarkChatRead`) posts
`POST /api/chats/read` on open, on becoming visible and on each `turn_complete`, and the server
stamps its own clock. Unread compares a turn-end time against the mark: for a coding session
`SessionManager.lastTurnEndedAt` (in memory, structured only — a terminal never settles — so a
restart reads as "nothing unread", the safe direction), for a Pocket Agent chat
`lastActivityAt`, which only a finished turn moves (creation, `/clear` and a Gemini Live turn
stamp a mark in the same breath). A chat with no mark is read up to `chat_read_marks_epoch`,
written once when the table first exists, so the upgrade lit nothing up. Orphaned marks are
swept at boot. The Agents view's busy dot is blue now too, so green means one thing everywhere.

Inbound webhooks surface the same way, as `ProjectInfo.webhooks`, and the argument for it is a
sharper version of the one below: a cron job will fire tonight whether or not anyone looks,
whereas "configured but never fired" is a webhook's *most likely* steady state — a wrong URL, a
mistyped secret, a proxy that is not forwarding. A row that only appeared after the first
delivery would hide precisely the case that needs attention, so `never fired` is shown as
information rather than as an empty state. `ChatSummary.webhookId` badges the chats a delivery
started, keyed on the conversation id for the same `representativeSessions` reason — and it
matters more here, because `per-issue` mode deliberately maps many deliveries onto one
conversation, making the badge a boolean about the conversation rather than a count.

Scheduled jobs also surface here, as `ProjectInfo.cronJobs` rather than folded into `chats`:
a job is a *spec*, not a conversation — it exists before it has ever run and survives every
run it starts — so it has no transcript to open and tapping it opens its editor instead. A
directory that only has a job in it still gets a project row, or a job configured in a
subdirectory with no chats yet would be invisible until its first run, which defeats the
point of listing it. Runs, in contrast, *are* chats: `ChatSummary.cronJobId` badges them,
keyed on the **conversation** id because `representativeSessions` collapses several session
rows sharing one `agentSessionId` and a session-keyed badge would vanish with the collapse.

`HostInfo` is first-class, and `GET /api/hosts` on a backend still answers with exactly one
entry: itself. A backend must not claim to know about its peers — the same reasoning that stops
it asserting its own external origin — so the *list* of machines comes from somewhere else: the
Hub (PA-66, below). The Hub is exactly that front server. This was a **knowing reversal** of the
previous posture ("No such front server exists... treat it as a design problem, not a feature request").
The mitigation that made it defensible is scoped hub credentials (PA-63): no master tokens are stored
on the Hub (exchanged once at bind time and discarded), and credentials are full-access but
individually revocable per host from the backend side (`Settings → Hubs`). What remains true and
accepted is that a Hub compromise can still write configuration to every bound host (e.g. provisioning
templates, LLM endpoint replacement, or revoking sibling credentials).

**Host is a grouping dimension on the home screen, not a mode** (PA-67). The client is
host-parameterised (`HostEndpoint`, PA-60), so the aggregated "all hosts" home is the default
*list* view: one `HostGroup` heading per host, wrapping **the same three category components in
the same order**. Nothing inside `PocketAgentsSection`, `ShellSection` or `ProjectList` knows a
host exists, which is what keeps them shared between the layouts — and with one registered host
the heading is not rendered at all, so a standalone install's home screen is byte-identical to
the pre-PA-67 one. That is the property the whole feature is shaped around: `HostRail` (desktop)
appears only when there is something to switch between, `HostSheet` (phone, opened from the
header chip) is the same switcher without spending scarce width, and the rail is *chrome, not a
category*, so it is a third grid column rather than anything inside the sidebar.

The host list has two sources and exactly one is live, chosen once at boot and never merged
(`hosts/directory.ts`): a **Hub** answering `GET /api/hub/hosts` (PA-66, whose registry types
live in `packages/protocol/src/hub-registry.ts` so the two tickets cannot invent different
shapes), or a **local** list in `localStorage` — the host that served the bundle plus whatever
same-origin path prefixes this browser has been told about. The local source is not a stub: with
a reverse proxy already publishing two backends on one origin it is a working registry, and it is
what makes the feature reviewable and demoable a ticket ahead of the service. It also cannot
become a hole — a registered host is a *base path*, and `normalizeBasePath` cannot produce an
absolute URL, so a hand-edited value can only make same-origin requests that 404.

**Polling is tiered, and no socket is ever opened for a merely-registered host**
(`hosts/poll-policy.ts`). The single-host home already ran two 5 s pollers issuing three
requests; repeating that per host is 3N requests every five seconds on a phone. So: the selected
host and any host with an open tab poll at the old 5 s; an expanded but unwatched group polls at
15 s; a collapsed group is not polled at all and still shows a dot and a running count, because
those come from one cheap `GET /api/hosts` per host per 30 s (that is what
`HostInfo.runningSessions` is for). A failing host backs off to a minute, and every probe has an
8 s `AbortController` — `request()` itself stays timeout-free, but a poll that hangs forever is
the "spinner that never resolves" an offline host must never become.

**A host's id is generated once; its name is what the user typed** (PA-107). The Add dialog
asks for a name and an address only. `generateHostId` (`hosts/registry.ts`) turns the name into
the routing slug: NFKD-folded, lowercase, `-`-joined, at most 40 characters, `-2`/`-3`/… past
any id the directory already holds, and `host-<random>` when nothing slug-able survives. The
**browser** mints it rather than the Hub, on purpose: local mode has no server to ask, so the
generator is needed anyway, and `CreateHubHostRequest.id` stays required so the schema and old
bundles are untouched. A Hub 409 re-derives the id against a fresh registry read and retries
once. The id never changes after that. A rename edits `label` only, because bookmarks,
`t:<hostId>:…` tabs and Hub-push deep links all key on the id. `HostRecord.label` is therefore
the registered name everywhere a host is named. It used to be `HostInfo.name ?? label`, so the
name field was a no-op once a probe answered. The hostname is `reportedName`, which is
secondary text and tooltips (`hostTitle`), and it replaces only the local-mode default host's
placeholder `local` (`labelIsPlaceholder`). The version line under the sidebar brand names its
component (`BuildVersions`): **Server** is the selected host's `HostInfo.version` (a summary in
the all-hosts view), and **Hub** comes from the Hub's own bare `/health` and appears only in hub
mode, where that URL is the Hub's rather than a backend's. The web bundle's
`formatBuildInfo()` moved to the tooltip. It used to be the whole line, unlabelled, and so read
as the server's version even behind a Hub, which serves the bundle itself.

**Tab identity is host-qualified, and that was the sharpest bug in the feature.** `tabIdFor`
emits `t:<hostId>:<sessionId>` (and one admin-page singleton *per host*), because two machines
can hand out the same session id and an unqualified id renders one host's transcript in the
other's tab — a failure that typechecks perfectly. `open-tabs-pref` migrates a pre-PA-67 entry
onto the default host rather than discarding the strip. Every tab panel stays mounted and is
wrapped in its own `HostProvider`, which is what lets a live session on one machine keep
streaming while the sidebar shows another.

**The client side of that shape is `HostEndpoint`** (`apps/web/src/api/host.ts`, PA-60). Before
it, the origin *was* the host identity: `request()` fetched relative paths and `wsUrl()` read
`window.location.host`, so "which backend am I talking to" was answered by the page's own URL
and could only be changed by a full page load. An endpoint (id + base path) is threaded through
`createApiClient` and both socket classes instead, and `useHashRoute` parses an optional
`#/h/<hostId>/` prefix — stripped *before* the route cascade runs, so the "detail route before
the generic one" ordering inside it is untouched. Still exactly one host: `DEFAULT_HOST`'s base
path is empty, every emitted URL is byte-identical to before, and a hash with no host segment
stays bare rather than being rewritten to `#/h/local/...`.

Two things there are load-bearing. **A base *path*, not a base URL**: `credentials:
'same-origin'` against an HttpOnly cookie survives a same-origin prefix untouched, whereas a
cross-origin base URL would need `credentials: 'include'`, a credentialed CORS allowlist and
`SameSite=None; Secure` — none of which the loopback-bind-over-plain-HTTP posture can provide.
So a second host is reachable only through a same-origin reverse proxy, and that is a constraint
the Hub inherits rather than one to lift by widening the type. And **the host rides alongside
`Route`, not inside it**: putting `hostId` on all 14 variants would make every `navigate({ ... })`
call site responsible for threading it, where one that forgot would silently move the user to
another machine while still typechecking. `navigate` preserves the current host unless explicitly
given one; a call site with no `navigate` in scope uses `hashForCurrentHost` rather than
assigning `window.location.hash` by hand, which drops the segment.

### The composer's fourth row

Reads `/api/projects`, not `/api/conversations`, so it shows exactly what the home screen
shows — live sessions included, removed and hidden ones left out. It matches the selected
directory *or any below it*, and a picked chat supplies its own `cwd`; resuming a
conversation in a directory it did not belong to would point the agent at the wrong tree.
Picking a chat that is already live navigates to it instead of creating anything.

### Hiding and removing

Nothing in the UI deletes a transcript. "Remove" means: drop the session row
(`SessionManager.forget`, refused for a running session) and record the conversation id in
`hidden_chats` so the next disk scan does not resurrect it. `project_visibility` stores
*decisions* rather than a hidden list, because build directories are hidden by default and
an unhide has to be storable too — an explicit row always wins over `AUTO_HIDDEN_DIRS`.

**Recycle bin** (`routes/chat-trash.ts`, `#/trash`, `RecycleBinPage`):
- **Pocket Agent chats** are soft-deleted by setting `planner_chats.deleted_at` (their JSONL
  transcript under `<workspace>/.transcripts/<id>.jsonl` is already kept on disk). Cron
  retention cleanup passes `{ permanent: true }` to `PlannerChatService.remove` so expired
  automated runs are still hard-deleted instead of cluttering the bin. Soft-deleted planner
  chats are excluded from normal reads, subagent watch mailbox delivery, and coding-chat
  parent badge links, and restored via `PlannerChatService.restore` (which marks the chat
  read and fires `onChatRestored` for transcript-search re-indexing).
- **Coding-agent chats** removed through `POST /api/chats/remove` or
  `POST /api/projects/clear-finished` (excluding shell sessions and sessions without an
  `agent_session_id`, whose terminal buffers live strictly in memory) snapshot their
  `sessions` row into `trashed_sessions` (deduplicated by `conversation_id`). That lets
  non-Claude agents (`codex`, `agy`, `pi`, `opencode`) — whose transcripts are not scanned
  directly from disk by `ProjectService.list` — return to the sidebar with their original
  metadata and resumable conversation id. Disk-only hidden Claude Code conversations in
  `hidden_chats` (including those removed before the recycle bin existed) are also listed
  and restored by calling `unhideChat`.
- Both `GET /api/chats/trash` and `POST /api/chats/trash/restore` enforce browser cookie or
  bound Hub `pah_` authentication (`refuseDisallowedPrincipal`), `Cache-Control: no-store`,
  and workspace containment for coding-agent entries. In the UI, the trash icon sits on the
  right edge of `HomeFilterToggles` (both desktop and phone) and opens a per-host singleton
  tab (`r:trash:<hostId>`) on desktop or a full-screen view on phone.
