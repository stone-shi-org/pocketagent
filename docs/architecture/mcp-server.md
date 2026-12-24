# The MCP server

Detail moved out of `CLAUDE.md`, which holds the short core. "Above" and "below" may refer to a sibling doc.

### The MCP server (PA-118)

PocketAgent is an MCP *client* (`planner/mcp/`, PA-37 — a Pocket Agent calling someone else's
tools) and, since PA-118, an MCP *server*: another agent — Claude Code, Codex, a CI job, another
PocketAgent — connects to `/mcp` over Streamable HTTP and uses this machine the way a person
does. `apps/server/src/mcp-server/` holds all of it (`server.ts` the endpoint and its sessions,
`tools.ts` the catalog, `work.ts` the work-starting half, `internal-api.ts` the in-process route
client), beside `auth/mcp-tokens.ts`, `routes/mcp-server.ts` and
`packages/protocol/src/mcp-server.ts`. The tools are listed in `MCP_TOOLS`: `read` (projects,
sessions, transcripts, conversations, Pocket Agents, cron, webhooks, usage, worktrees, pending
approvals, a session's git diff), `sessions` (`start_session`, `send_prompt`, `wait_for_turn`,
`run_coding_task`, interrupt, stop), `planner` (create, message, wait on and interrupt a Pocket
Agent chat; `run_pocket_task`) and `admin` (project folders, worktrees, hiding and clearing
chats). Transcripts are also subscribable MCP resources, and the global skills are MCP prompts.

**`/mcp` is outside `/api/`, which is exactly what made it dangerous.** The gate's first line
returns early for every non-`/api/` path — that is how the SPA shell stays public — so a route
added at `/mcp` would have been unauthenticated remote code execution, and the not-found handler
would have answered its neighbours with a 200. The gate therefore names `/mcp` (and the
`/api/mcp` alias) by **exact match**, never a prefix: `/mcp/x` and `/mcpx` are still the shell,
and a test pins both directions. The alias exists only because a Hub proxies `/h/<id>/api/**`;
through a Hub it carries the Hub's own credential, so a remote agent connects to the backend
directly. `PUBLIC_API_PATHS` and `/api/hooks/` still enumerate the unauthenticated surface
exactly — `/mcp` is authenticated, it just had to be told so.

**A third credential class, scoped, and accepted on one endpoint only.** `pam_` tokens are
`hub_credentials`' twin (`sha256(token)`, a clear prefix, no expiry, no reveal, read fresh on
every request so revocation needs no restart, minted by a cookie session and never by an MCP
principal so a leaked token cannot mint its successor). Two things differ. A token carries
**scopes** (`read`/`sessions`/`planner`/`admin`, admin off by default) — a permissions model,
which PA-63 declined for hub credentials, justified here by who holds the token: a Hub is the
operator's own infrastructure, an MCP token is pasted into a third party's config file. And a
`pam_` token is accepted **only on the MCP endpoint**: on `/api/projects` it is a 401, or every
token would also be a full REST credential and its scopes would mean nothing. The master token
is never an MCP credential, and a cookie is not either (no MCP client holds one, and an ambient
credential on an endpoint that starts agents is CSRF surface for nothing). A hub credential is
accepted on `/mcp` with full scopes, since it is already full-access.

**Dual-era: MCP 2026-07-28 and every 2025-era revision, on one endpoint.** Revision
2026-07-28 ("modern") made MCP stateless — no `initialize`, no `Mcp-Session-Id`; every request
carries its version and client capabilities in `_meta`, `server/discover` advertises the server,
an unsupported version is a `-32022` error naming the supported ones (the client retries), and
change notifications moved to a `subscriptions/listen` POST stream. Every earlier revision
("legacy", 2025-11-25 back to 2024-10-07) negotiates once in `initialize` and holds a session.
Claude Code and most clients in the field are still legacy, so the server serves both, on the
**v2 SDK** (`@modelcontextprotocol/server`, and `@modelcontextprotocol/client` for the outbound
side below; v1 `@modelcontextprotocol/sdk` remains a dependency only for test fixtures, the legacy client in `pnpm demo:mcp` and the
zod→JSON-Schema helper). The routing decision is the SDK's own classifier
(`isLegacyRequest` — the exact code `createMcpHandler` runs), never a second copy here. Modern
requests go to a `createMcpHandler(..., { legacy: 'reject' })` held **per principal**, which is
what lets a revocation close that principal's listen streams and nobody else's. Legacy requests
keep stateful sessions on v2's sessionful `WebStandardStreamableHTTPServerTransport` — deliberately
*not* the SDK's stateless legacy fallback, which answers the session `GET` with 405 and would
silently break `resources/subscribe` for every legacy client. Both eras build their `McpServer`
from one `buildServer`, so a tool cannot exist in one era and not the other; the catalog's zod
shapes are converted to JSON Schema once (`fromJsonSchema`) so both validate identically. Two
SDK behaviours worth knowing: `initialize` echoes a requested legacy version it supports and
counter-offers `2025-11-25` otherwise, and `server/discover`'s `supportedVersions` (and the
`-32022` list) name only the modern revisions, even in the SDK's own dual-era mode — legacy ones
are negotiated in `initialize`, not advertised. `mcp-server.test.ts` runs every behavioural block
in both eras (v1 client for legacy, v2 pinned to 2026-07-28 for modern) plus wire-level
negotiation tests. A legacy session id is never a credential on its own: every request still
passes the gate with its own bearer, and one whose principal differs from the session's is
answered as if the session did not exist. Every tool call (either era) re-reads the principal, so
a revoked token or narrowed scope stops working on its next call, and revocation closes the
principal's sessions and listen streams immediately (`McpServerService.revoke`). Legacy sessions
are capped per principal and expire idle; none of it holds work, which is why `preClose` simply
closes everything.

**Tools that mirror a route call the route** (`InternalApiClient`). PA-70's rule — provisioning
is the Hub being an API client, not a new contract — applied from inside the process:
`delete_worktree` sits on forty lines of route logic, and a second copy is the thing that drifts.
The call is `app.inject()` with a single-use 256-bit nonce, registered against the MCP principal
and consumed by the gate, which honours it **only when `request.raw` is not an
`http.IncomingMessage`** — only `light-my-request`'s synthetic request qualifies, so a network
request carrying the header gets nothing. The principal is the MCP client's own, so a route's
`auditConfigChange` writes `mcp:<label>` at `warn`, as it does for a Hub. Tools with no route
(prompting, waiting, interrupting, Pocket Agent turns) compose services directly.

**Work goes through the paths that already exist, with nothing relaxed.** `start_session`
reuses `structuredAgentProblem` (structured only; an attended-only provider refused unless it
allows unattended use), re-resolves the cwd for containment, mints any branch name, and sends the
prompt through `PromptQueueService.submit` — so a prompt into a tree another session is mid-turn
in queues visibly behind it, and there is no `force`. Prompting a session a human is using is
allowed (decided on the ticket); stopping or interrupting one is not — only the client that
started a session may (`mcp_owned_work`, which is also the home screen's `mcp` badge). Pocket
Agent turns follow `startPocketAgent`'s observe-before-`next()` shape, never pass
`skipToolApprovals`, and inherit the planner's gate unchanged. Caps: three live sessions per
client, and all MCP sessions together stay below `maxSessions` minus the two slots webhooks
already reserve for a human. A depth guard (`MAX_MCP_CALL_DEPTH`) stops PocketAgent calling
itself through its own MCP registry in a loop — PocketAgent's client sends the depth in each
`tools/call`'s `_meta` (it connects once per call but serves many chats, so depth belongs to the
call). It is a loop guard, not a boundary; the caps are what bound a hostile caller.

**`wait_for_turn` has a timeout; a turn never does.** States are `complete`,
`awaiting_approval`, `queued`, `still_running` and `ended`. `still_running` ends the *wait*.
`awaiting_approval` names the tool and says a human must answer — there is no approve tool, no
decision field anywhere in the catalog (`mcp-server.test.ts` greps the input schemas for one),
and the turn stays parked until a person answers in PocketAgent.

Nothing about a tool call's arguments or results is logged — prompts and transcripts sit with
terminal I/O. Each call logs its name, principal, era, duration and outcome. Known limitations: no
OAuth (clients send a static bearer header, which Claude Code and Codex both accept); a coding agent started over MCP that is itself
configured to call `/mcp` sends no depth, so only the caps bound that loop.

**The outbound client negotiates too, and caches the answer** (`planner/mcp/client.ts`,
`McpRegistryService`). A Pocket Agent's MCP registries use the v2 client with
`versionNegotiation: 'auto'` on `streamable_http`: a definitive modern `server/discover` answer
selects 2026-07-28, anything else falls back to `initialize`, byte-equivalent to the old v1
client, so no server that worked before stops working. `sse` is the deprecated HTTP+SSE
transport, legacy by definition, and never probes. Because `McpClient` is one connection per tool
call, probing every time would put a round trip in front of every call; the spec says a client
SHOULD cache the era per server, so the verdict is stored on the registry row
(`protocol_era`/`protocol_version`/`protocol_discover_json`/`protocol_checked_at`) and handed back
as the SDK's `prior` — a cached modern verdict adopts the stored `DiscoverResult` with zero round
trips, a cached legacy one skips the probe. The cache is a cache: Test/Refresh always re-probe; a
URL, transport or auth change clears it; a modern verdict that fails to connect is dropped and the
connection retried on a fresh probe (connecting runs no tool, so that is always safe); and a
legacy verdict expires after `LEGACY_ERA_VERDICT_TTL_MS` (a day), because — the SDK's own warning —
a stale modern verdict fails loudly but a stale legacy one succeeds silently forever, so an
upgraded server would otherwise never be noticed. A `tools/call` that fails under a cached modern
verdict clears it, and is retried **only** when the error proves the server refused the protocol
(`ERA_REJECTION`: `-32022`, method not found, or the 400 `Bad Request: Server not initialized` a
real 2025-era SDK server answers a handshake-less request with) — any other failure may have
happened after the tool ran, and a mutating tool must never run twice because a retry guessed.
The negotiated revision is shown on the registry row in Settings. `mcp-client-negotiation.test.ts`
drives both directions against real servers: this app's own dual-era `/mcp`, and the v1 test
server in `helpers-mcp-server.ts`, a genuine 2025-era server.

## Invariants

- **An MCP client can see an approval and can never answer one** (PA-118). `/mcp` exposes no
  tool that resolves a permission, and no tool input carries `skipPermissions`, `force`, a
  decision, an executable or an argv — asserted by grepping `MCP_TOOLS` in
  `apps/server/tests/mcp-server.test.ts`. A turn that needs approval reports
  `awaiting_approval` and waits, with no timeout, for a human in PocketAgent; `wait_for_turn`'s
  own timeout ends the wait, never the turn. An MCP-started session obeys exactly the approval
  gate a human-started one does, and an MCP-created Pocket Agent chat is never pre-approved —
  with one exception, which is the target host's own decision rather than the caller's: PA-171's
  `webhookDispatchSkipApprovals` (the eighth override, above), for a Hub-stated webhook run on a
  Hub-minted token only. The
  planner's raw `exec_command`/`bash`/`write_file`/`rmdir` are not re-exported: MCP has no
  pause/resume, so they would be a remote shell with no gate. Agent installation and server
  restart stay unreachable from it, like from every other unattended trigger.
- **`/mcp` is authenticated by exact match, and a `pam_` token is accepted nowhere else**
  (PA-118). Both protocol eras pass this gate before the SDK sees anything — a modern request's
  `_meta` envelope authenticates nothing. The gate's early return for non-`/api/` paths would otherwise make `/mcp` public, so
  `MCP_SERVER_PATH`/`MCP_SERVER_API_ALIAS` are named exactly — a prefix would gate the SPA, and
  forgetting the line would expose an endpoint that starts agents. On the MCP endpoint only a
  bearer credential counts (an MCP token, or a hub credential); the master token and a cookie are
  401. Off it, a `pam_` token is a 401, so scopes mean something. Tokens are `sha256` digests,
  read fresh per request, minted only by a cookie session or a Hub — never by an MCP principal.
- **An MCP tool's in-process route call cannot be forged from the network** (PA-118).
  `InternalApiClient` authenticates `app.inject()` with a single-use nonce that the gate honours
  only when `request.raw` is not an `http.IncomingMessage`; a real request carrying the header
  falls through to ordinary authentication (asserted). The principal it resolves to is the MCP
  client's, so audit lines say `mcp:<label>`.
