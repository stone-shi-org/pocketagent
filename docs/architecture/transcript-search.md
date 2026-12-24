# Transcript search

Detail moved out of `CLAUDE.md`, which holds the short core. "Above" and "below" may refer to a sibling doc.

### Chat transcript search (PA-320, PA-321, PA-322, PA-323, PA-324, PA-325)

Unified search across Coding Agents (`claude`, `agy`, `codex`, `opencode`, `pi`) and Pocket Agents
(`planner`), strictly separate from Notes Search (PA-196):

- **Standalone engine, embeddings & UI (PA-321, PA-322, PA-323):** Derived SQLite FTS5 index + turn
  chunker (`apps/server/src/transcript-search/`), opt-in semantic embeddings + hybrid BM25/cosine
  ranking configured in Settings, `POST /api/transcripts/search` (plus `/status` and `/reindex`),
  standalone UI (`#/search/chats`, `TranscriptSearch.tsx`, `TranscriptSearchPage.tsx`), and
  `?turn=&event=` jump-to-turn highlighting inside `Transcript.tsx`.
- **Hub cross-machine fan-out & UI (PA-324):**
  - Protocol DTOs in `packages/protocol/src/transcript-search.ts` (`HubTranscriptSearchRequest`,
    `HubTranscriptSearchHit`, `HubTranscriptSearchHostStatus`, `HubTranscriptSearchUnsupportedHost`,
    `HubTranscriptSearchErrorHost`, `HubTranscriptSearchResponse`).
  - Stateless fan-out orchestrator in `apps/hub/src/transcripts/search.ts`
    (`runFleetTranscriptSearch`, `mergeFleetTranscriptHits`, `deepLinkTranscriptHit`) wired into
    `POST /api/hub/transcripts/search` (`apps/hub/src/routes/transcripts.ts`) behind browser-session
    cookie + CSRF `Origin` checks (rejecting `phm_` tokens with `401`, `cache-control: no-store`),
    using a dedicated `transcriptSearchLimiter` isolated from dispatch/wait and Notes search.
  - Hub UI at `#/hub/chats` (`#/hub/chats/<encodedQuery>`, `isHubRoute` in `hub-view.ts`):
    `HubTranscriptSearch.tsx` + `HubTranscriptSearchPage.tsx` with host filter chips, type tags
    (`All | Coding Agents | Pocket Agents`), agent pills, date range, sort (`Relevance / Newest`),
    `Grouped by host` vs. `Ranked` toggle, `[Host]` pills + match badges + safely parsed `<mark>`
    snippets, calm inline `errors`/`unsupported` notices, "Search chats" beside "Search notes" in
    `HubSidebar` and Hub overflow menu, and a compact all-hosts search entry on multi-host home
    without disturbing `HubNotesSearch`.
- **MCP tools & Pocket Agent tool (PA-325):**
  - Standalone `/mcp` `search_transcripts` (`apps/server/src/mcp-server/tools.ts`, `read` scope,
    `readOnly: true`, `limit` default 10 / max 30, `includeHidden: false`): enforces
    `WorkspaceRegistry` containment, excludes hidden chats and PTY/shell buffers, fences untrusted
    fields (`snippet`, `title`, `toolSummary`, `workspaceLabel`, `plannerWorkspaceName`) with
    `wrapUntrustedFileFence`, and logs zero query/snippet content.
  - Pocket Agent built-in `search_transcripts` (`apps/server/src/planner/tools.ts`, wired via
    `PlannerChatService.attachTranscriptSearchService` in `chats.ts`/`app.ts`, metadata in
    `apps/web/src/agent/planner-tools-metadata.ts`): read-only, parallel-safe, no approval gate,
    automatically respects `planner_global_disabled_tools` and `planner_agent_disabled_tools`, and
    wraps all returned titles/snippets/tool summaries inside `wrapUntrustedFileFence`.
  - Hub `/mcp` `fleet_search_transcripts` (`packages/protocol/src/hub-fleet.ts` `read` scope,
    `'search_transcripts'` in `BACKEND_TOOL_ALLOWLIST`, `apps/hub/src/mcp/tools.ts`, referenced in
    `FLEET_AGENT_IDENTITY_PROMPT` in `apps/hub/src/fleet/service.ts` so the Hub Fleet Agent gains
    access automatically): enforces PA-169 per-host client token allowlists before dialing any
    backend, reuses `runFleetTranscriptSearch` with `fenceHostFields: true` and
    `transcriptSearchLimiter`, handles probe-not-version `unsupported` vs. `errors` (with single
    stale-verdict retry on cached MCP era rejection), and returns Hub-origin deep links. Verified
    end-to-end over real MCP SDK clients (full + narrowed tokens) and real Chrome (desktop + phone)
    by `pnpm demo:transcripts-hub`.

## Invariants

- **Hub chat transcript search is strictly read-only, stateless, isolated, and uses probe-not-version
  for older backends** (PA-324 & PA-325, Epic PA-320). `apps/hub/src/transcripts/search.ts`
  (`runFleetTranscriptSearch`) never stores transcripts or embeddings on the Hub; it fans out via
  each bound host's scoped `pah_` credential (`POST /api/transcripts/search`) for browser UI or
  scoped `pam_` dispatch token (`search_transcripts`, allowlisted in `BACKEND_TOOL_ALLOWLIST`) for
  `/mcp` (`fleet_search_transcripts`, `read` scope, PA-169 per-host token allowlists enforced before
  dialing any backend) through a dedicated
  FIFO-queued `transcriptSearchLimiter` (`HUB_MAX_CONCURRENT_TRANSCRIPT_SEARCHES = 4`,
  `HUB_MAX_TRANSCRIPT_SEARCHES_PER_HOST = 2`, `HUB_TRANSCRIPT_SEARCH_MAX_QUEUED = 32`, capped at
  `HUB_TRANSCRIPT_SEARCH_WORKERS_PER_REQUEST = 2` workers per request — completely isolated from
  both Hub `dispatch_*`/`wait` slots and PA-196's `notesSearchLimiter`) with a short per-host
  timeout (`DEFAULT_TRANSCRIPT_SEARCH_TIMEOUT_MS = 5000`) and client-disconnect `AbortController`
  propagation. Probe-not-version: HTTP `404`, an unexpected payload, or an MCP unknown-tool rejection
  (`isSearchTranscriptsUnsupportedError`, after a single stale-verdict retry on cached era rejection
  `isSearchTranscriptsEraRejectionError`) from an older backend lands in `unsupported`, never
  `errors`; offline/5xx/timeout hosts land in `errors` while surviving hosts still return hits. Both
  `sort: 'relevance'` and `sort: 'recent'` apply fair per-host floor/ceil caps + backfill
  (`mergeFleetTranscriptHits`) with deterministic tie-breaking, and every hit carries a Hub-origin
  proxy deep link (`/#/h/<hostId>/s/<sessionId>`, `/#/h/<hostId>/chat/<conversationId>`, or
  `/#/h/<hostId>/planner/<chatId>` with `?turn=&event=`). `fenceHostFields: true` unwraps any
  matching outer backend `<<<FILE …>>>` fence and re-fences all host-supplied free-text fields with
  `fenceHostText` for `fleet_search_transcripts`, while `POST /api/hub/transcripts/search` is
  strictly browser-session cookie + CSRF `Origin` gated (refusing `phm_` tokens with `401`), returns
  `cache-control: no-store`, and never logs query text or transcript snippets. Standalone `/mcp`
  `search_transcripts` (`read` scope, `limit` default 10 / max 30, `includeHidden: false`) and the
  Pocket Agent built-in `search_transcripts` tool (read-only, parallel-safe, respecting
  `planner_global_disabled_tools` and `planner_agent_disabled_tools`) enforce `WorkspaceRegistry`
  containment, exclude hidden chats and PTY/shell buffers, wrap untrusted text with
  `wrapUntrustedFileFence`, and log zero query/snippet content. Asserted in
  `apps/server/tests/transcript-search-mcp.test.ts`, `apps/server/tests/planner-tools.test.ts`,
  `apps/hub/tests/fleet-transcript-search.test.ts`, `apps/hub/tests/fleet-mcp-tools.test.ts`,
  `apps/hub/tests/fleet-mcp-gate.test.ts`, `apps/web/src/components/HubTranscriptSearch.test.tsx`,
  `apps/web/src/hosts/hub-view.test.ts`, `apps/web/src/hooks/useHashRoute.test.ts`, and end to end
  over MCP + real Chrome by `pnpm demo:transcripts-hub`.
