# The Hub and fleet

Detail moved out of `CLAUDE.md`, which holds the short core. "Above" and "below" may refer to a sibling doc.

### The Hub (PA-66)

`apps/hub` is the third deployable and the only component that knows more than one backend
exists. It is one origin: the browser loads the same `apps/web` bundle from it and reaches
each backend under `/h/<hostId>/api/**`, with `/api/hub/*` for the registry and `/api/auth/*`
for the Hub's own session.

**One origin rather than CORS, and that is a constraint rather than a preference.** A frontend
talking to N backend origins needs `SameSite=None; Secure` cookies and Safari blocks
third-party cookies outright, so the obvious design fails silently on the primary target.
Path-routing keeps the existing `SameSite=Strict` HttpOnly cookie unchanged, needs no CORS,
makes WSS a plain upgrade proxy and leaves one TLS endpoint. It is the same conclusion
`HostEndpoint`'s "a base *path*, not a base URL" comment reaches from the client side (PA-60) —
the Hub inherits that constraint rather than lifting it.

**The credential-concentration objection was overruled, not forgotten.** This file used to say
a front server "concentrates credentials for every registered machine in one process — treat it
as a design problem, not a feature request". PA-66 knowingly overrules it, and PA-63 is the
mitigation that makes it defensible: the Hub never holds a master token (it exchanges one, once,
per host and discards it), everything it does hold is full-access but *revocable from the
backend side*, and `hub_hosts.credential_enc` is a `secret-box` ciphertext rather than a token
in the clear. The accepted residual cost is real and worth stating: the Hub is one process that
can reach every bound machine, and it is a single point of failure for *reaching* them — though
not for their state, since each backend stays directly usable with no Hub involved. Furthermore,
what remains true is that a Hub compromise can still write configuration to every bound host
(create Pocket Agents, MCP registries, providers, skills, and repoint LLM endpoints; or revoke
sibling credentials), though it cannot mint new credentials or bypass per-host audit logging.

**`packages/node-kit` exists because of this ticket.** The Hub needs `secret-box` and the
token/origin helpers, and reaching them through `@pocketagent/server` would drag node-pty, the
Claude Agent SDK and the MCP SDK into a gateway image. So the primitives where two
implementations drifting is a *security* bug moved into a Node-only leaf package that both
services depend on; `apps/server` re-exports them from their original paths, which is what kept
the move pure enough for the existing suite to be its regression guard. What deliberately did
not move: `AuthService` (a session store is bound to its own table in its own schema — a Hub
session grants "reach every bound host", a backend session grants "terminal access on this
machine", and they must never be the same row) and `openDatabase` (the server's carries a long
positional `MIGRATIONS` array plus `PRAGMA table_info` repair blocks that exist to heal branch
drift in a schema with years of history; a schema whose first migration ships today must not
inherit that scaffolding).

**The proxy is a positive allowlist with an explicitly tested deny list**
(`proxy/allowlist.ts`). Two shapes are proxied under a host prefix — `/h/<id>/api/**` and
`/h/<id>/health` — and nothing else, because `hostUrl()` only ever asks a host for those two and
a backend answers any other path with its own copy of the SPA shell. The deny list is the
statable invariant below. Path handling **decides on the decoded path and forwards the raw
one**: deciding on the raw string alone waves `/api/%68ooks/foo` straight through (a real bug,
caught by `proxy-allowlist.test.ts` against the first cut), and forwarding a re-encoded path
would corrupt a legitimate `%3A` in an agent id. `%25` is refused outright so "decode once" is
the final word rather than one step of an unbounded loop.

**One host is the *default* and is also mounted at the bare `/api/*` root.** Without it the Hub
would serve a UI that cannot talk to anything: `DEFAULT_HOST.basePath` is `''`, so the
unmodified bundle asks the Hub itself for `/api/projects`. With it, every existing browser demo
can be pointed at the Hub and must behave identically — which is the broadest regression test
the proxy has, and is why `HubHostEntry.isDefault` exists rather than the Hub picking one
implicitly.

**Occupancy of a host row is read per request; live sockets are tracked separately.** The
registry row is re-read from SQLite on every proxied request with no cache — the same "read the
row fresh" discipline `HubCredentialStore.validate` follows, and the reason removing or
disabling a host takes effect with no restart. That is not sufficient for a WebSocket, which
outlives the request that created it, so `SocketRegistry` holds the socket *handles* (and
nothing about the traffic — no buffer, no byte counter, deliberately no foothold for
inspection) so a removal can destroy them.

**Health polling is one self-rescheduling loop per host**, modelled on `TelegramPollerService`
rather than `CronService`'s shared tick, because one hung machine must not delay every other
dot. It is unauthenticated — `/health` is public precisely so a Hub can judge a backend
*before* it holds a credential — which is what makes "add by base URL, then bind" a two-step
flow with visible progress. `negotiateProtocol` from `packages/protocol` renders the verdict;
a second copy of that arithmetic is the thing `protocol-negotiation.ts` already forbids.

**A backend's 401 becomes the Hub's 502.** `App.tsx` drops the whole app to the login screen on
any 401, so passing one through would sign the operator out of every host because one
credential was revoked. `host_credential_rejected` names the host instead.

**Two accepted costs, stated because they are real.** The Hub will connect to any `http(s)`
origin an operator registers, and `PATCH`ing a bound host's `base_url` and then deleting it
sends the stored credential to whatever is listening — so an operator can recover a credential
the API otherwise only ever shows as a 12-character prefix. That is not an escalation (the same
operator holds the master token that minted it, and re-binding produces a fresh one), but it
does defeat the "no reveal path" posture, so it is a known property rather than a hole to be
surprised by. And `/h/<id>/health` is proxied even though `/health` is in the backend's
`PUBLIC_API_PATHS` — a deliberate exception to the rule above, because the browser's own
protocol negotiation needs the range and a version number is the one thing in that set with no
security content. It still requires a Hub session, so the Hub is not an unauthenticated
reachability scanner for whoever can reach the port.

Packaging: a `hub-runtime` stage in the *same* `docker/Dockerfile`, a fourth `docker/build.sh`
target, and a second **image name** (`pocketagent-hub`) rather than a tag suffix —
`scripts/release-tags.mjs` grew a per-target `{ image, suffix }` table for it, because
`pocketagent-server:1.2.3-hub` would be actively misleading to whoever pulled it. The image
ships `apps/web/dist` (the Hub is the origin the browser loads from) and no agent CLI, no PTY
and no git. Its dependencies come from a **`hub-deps` stage built on a clean base**, not from
`prod-deps` and — the part that is easy to get wrong — not layered on `deps` either:
`pnpm install --filter` does not garbage-collect what an earlier install already materialised
in `node_modules/.pnpm`, so a filtered install on top of the shared stage still shipped the
291 MB Claude Agent SDK and 60 MB of node-pty. Measured, not reasoned about — the image stayed
at 796 MB until the stage started from scratch, and is 273 MB now.

### Hub config templates and provisioning (PA-70)

Define a Pocket Agent, an MCP registry, a skill, a provider or a planner endpoint once, and
instantiate it onto any bound host. `apps/hub/src/templates/` holds all of it —
`store.ts` (`hub_templates` plus the provisioning ledger), `kinds.ts` (payload → backend
calls), `provisioner.ts` (the run) — alongside `routes/templates.ts` and
`packages/protocol/src/hub-templates.ts`.

**Provisioning is the Hub being an API client, not a new contract.** Every path `kinds.ts`
emits already exists on a backend and is already validated there: `POST
/api/planner/workspaces` plus its `/tools` follow-ups, `POST /api/mcp-registries`, `POST
/api/custom-claude-providers`, `PATCH /api/planner/settings` with `POST /api/planner/models`.
That is the same rule PA-56 recorded for the planner's settings tools — *the same validation
the route does, never a second copy* — and a `POST /api/provision` taking five resource kinds
would have been five re-implementations of five validators, the first of which to drift would
have drifted silently on every bound host at once. It also gets "logged on both sides" for
free, because each of those routes writes its own audit line.

**A template is instantiated and then diverges freely.** No reconciliation, no desired state:
editing one bumps `hub_templates.revision` and touches nothing, and the ledger keeps whichever
revision each host actually received so the UI can say "dev01 has r3, this is r5". Showing
that is the obligation the no-sync model takes on in exchange for never correcting drift —
without it, "which hosts are behind?" is unanswerable. A drift-correcting loop would also fight
the per-host editors that already exist for every one of these resources.

**Two classes of hole, not one.** *Secret-shaped* holes (a provider key, an MCP token, the
planner LLM key) are declared by the template and filled per run; see the invariant below for
why nothing is stored. *Host-shaped* holes are the ones this ticket discovered:
`planner_workspaces.path` is `UNIQUE`, absolute, and since PA-62 lives under that host's own
`POCKETAGENT_DATA_DIR`, so a template carries no `path` at all — the fields are **absent from
the schema**, not rejected at runtime. Carrying one would be wrong on every machine but the one
it was typed on, and carrying it as an optional override would let a single Hub action grant an
agent's `write_file`/`exec_command`/`rmdir` tools full trust over arbitrary directories across
a fleet. The general rule: a template field is portable only if its *value* means the same thing
on every host. Absolute paths and host-local minted ids (`global:<slug>`, `mcp:<slug>-<hex>`)
do not qualify; tool names do, and so — surprisingly — does `defaultModelId`, which is the
provider's own model *name* rather than a `planner_models` row id.

**"Already provisioned" is a ledger answer, never a name match.** No backend table constrains a
Pocket Agent's, a registry's or a provider's name, so two may legitimately share one — matching
on names could therefore overwrite something a human made on that machine, which is exactly the
implicit overwrite the ticket forbids. `hub_provisionings` is keyed `(template, host)` and holds
the `remote_id`; a row whose id no longer resolves on the host is *dropped* and the run creates
afresh, because that is the deleted-by-hand case and patching a vanished id would strand the
template forever. Skills are the one kind where the host does enforce uniqueness (the slug is a
directory name), so a pre-existing skill at that slug is a **`conflict`** that no `overwrite`
flag replaces.

**Nothing is written until the host has answered a read.** Every run starts with a `GET` of the
target collection: a `404` is `unsupported` (that build has no such route) and the host is never
written to, a `401`/`403` becomes "rebind this host" rather than "provisioning failed" — the
same translation PA-66 makes for a proxied 401. Feature detection is deliberately a *probe*
rather than a version comparison, because a backport, a dev build or `0.0.0-dev` makes a semver
a lie about which routes exist; PA-69's drift badge stays advisory. Hosts are done one at a time
so a partial run reads in order, and one dead host fails alone.

`planner-provider` (PA-148, replacing the old singleton `planner-endpoint` kind) provisions one
OpenAI-compatible Pocket Agent provider and its models onto a host (`apiKey` as the optional
secret hole, ledgered by the created provider's `remote_id`, overwrite confirmed before
re-provisioning). It replaces only *that* provider's model catalog (`DELETE
/api/planner/models?providerId=<remoteId>`) when `models` is non-empty (`models: []` leaves the
provider's existing models alone), and never carries `yoloEnabled`. Legacy `planner-endpoint`
rows in `hub_templates` and exported JSON files still parse and map to a `planner-provider`
named after the template.

Skills needed the one new backend route, `POST /api/planner/skills/import`: the existing `POST
/api/planner/skills` takes a filesystem path *on the receiving host*, and no protocol type
carried a skill's body at all. v1 provisions global skills only, one `SKILL.md`, no auxiliary
files — a template that silently dropped them would be worse than one that refuses.

Deliberately out of scope, each for a reason on the ticket: **webhooks** (a slug, an HMAC secret
and a delivery URL Jira points at one host — cloning to three means one is real and two are dead
config), **cron jobs** (three machines run the nightly job three times) and
**`planner_tool_approvals`** (a record of a *decision made*, so templating one would manufacture
consent nobody gave on that host). Known limitation: a per-host secret is re-entered on every
re-provisioning, which is the deliberate cost of the invariant below.

### Hub credentials (PA-63)

The second credential class, and the first addition to `auth/` since the session cookie.
`POCKETAGENT_AUTH_TOKEN` is the *root* credential — it exchanges for a session, and a session is
terminal access as this user — so a Hub fronting five backends by storing five master tokens is
five machines rooted permanently by one Hub compromise, with no revocation short of editing five
`.env` files and re-pairing everything. `POST /api/auth/hub-bind` takes the master token once
and returns a named, revocable credential; `GET /api/auth/hubs` and `DELETE /api/auth/hubs/:id`
are the property the master token cannot offer, which is visibility and a way to cut one off.

**It is not a permissions model, and saying so is part of the design** — a hub credential is
full-access, exactly like a session, and narrowing what one may *do* was explicitly ruled out of
scope on the ticket rather than forgotten. What follows from that is the one accepted cost: a
Hub can revoke its siblings, because it can reach every route. That is denial of service, not
escalation, and it still cannot *mint* — `hub-bind` takes the master token only, so a compromised
Hub cannot give itself a credential that survives the revocation of the one it was holding.

Three things make it cheap, and each is load-bearing rather than incidental. The check lives in
`app.ts`'s **single** `onRequest` gate beside `validateSession`, so no route learns a second auth
path and the WebSocket upgrade — a Hub proxying a terminal is the whole point — is covered for
free. The carrier is `Authorization: Bearer`, which is *already* on `REDACT_PATHS`, so "nothing
logs the credential" holds by construction rather than by a rule someone has to remember. And
`hub_credentials` stores `sha256(token)` rather than a `crypto/secret-box.ts` ciphertext, which
is a deliberate divergence from the ticket's own wording, approved on it: secret-box exists for
secrets this process must read back in plaintext (a provider's `ANTHROPIC_AUTH_TOKEN`, a bot
token it must send to Telegram), and the backend only ever *verifies* a hub credential. The
**Hub** side is the one that must replay it, so secret-box is right there — and since PA-66 it
is literally the same module, moved into `packages/node-kit` so both processes share one
implementation. Consequently there is no reveal
route and not even a reveal *decision*: past the bind response there is nothing to reveal, and
`token_prefix` — the leading characters kept in the clear — is what lets a list row be matched
against the token in hand.

### Hub Web Push fan-out (PA-73)

The browser's service worker registration is per-origin: a browser visiting the Hub connects
to the Hub's origin, not to individual backend hosts. Having each backend manage its own
push subscriptions and VAPID keys meant only the default backend or whichever host matched the
origin could deliver notifications, leaving multi-host setups without notifications for background
approvals or session updates.

**Option A architecture: The Hub owns push subscriptions and relays notifications.**
- **The Hub owns the VAPID keypair and subscription store:** `apps/hub` generates and persists
  its own VAPID keys in `hub_push_keys` and stores client push subscriptions in `hub_push_subscriptions`
  (migration #2). The browser registers for push via the Hub's native `/api/push/*` routes (`/api/push/key`,
  `/api/push/subscribe`, `/api/push/unsubscribe`, `/api/push/status`, `/api/push/test`).
- **Backends expose a push events stream:** `GET /api/push/events` on `apps/server` provides an
  authenticated Server-Sent Events (SSE) stream (protected by bearer token or `pah_` hub credential).
  To ensure notifications are not missed across reconnections or Hub restarts, connecting clients
  receive an immediate replay of all currently pending approvals, followed by live broadcasts.
  A 15-second heartbeat comment keeps proxy connections alive.
- **Push Notification Relay:** In `apps/hub/src/push/relay.ts`, `PushNotificationRelay` maintains
  persistent SSE connections to all bound backends using their encrypted host credentials.
  When an event is received from a backend:
  - Deep links (`url`) are rewritten from `/#/s/<sessionId>` to `/#/h/<hostId>/s/<sessionId>` so clicking
    the notification navigates directly to the relevant session on that host.
  - Notification tags are namespaced as `<hostId>-<tag>` to avoid accidental collision or dismissal
    across different hosts.
  - Notification titles are prefixed with `[<hostLabel>]` so the operator immediately recognizes which
    machine needs attention.
  - Connection health per host (`connected`, `reconnecting`, `unsupported`, `unauthorized`, `unbound`,
    `disabled`) is reported by `GET /api/push/status`. The UI's `PushToggle` component displays a warning
    badge if any bound host is offline or unsupported, ensuring push gaps are never silent.
- **Backward compatibility:** In standalone deployments without a Hub, `apps/server` continues to handle
  VAPID keys and push subscriptions via its existing `/api/push/*` endpoints.

### The Hub's own view, and network discovery (PA-110)

A Hub used to have no UI of its own: it served the backend bundle unmodified, so a Hub with no
hosts rendered "New chat", Settings, Cron and the rest, every one of them talking to a default
host that did not exist. The fix is a **third selection** beside "all hosts" and "one host": the
Hub itself — a **Hub** tile first in `HostRail`, the first entry in `HostSheet`, and a
host-less `#/hub` route (`HubPage`) beside the existing `#/hub/templates`.

**`hosts/hub-view.ts` is the one place both layouts ask.** `hubViewActive(source, hostCount,
route)` is true only behind a Hub, and then either for a Hub route or for **a Hub with no hosts
at all** — there every host surface is a dead end, so the Hub page is the home screen. That case
is also *written to the URL* (`App`'s hostless effect navigates to `#/hub`), not merely rendered
as a fallback: otherwise adding the first host from that very page flips the view to "all hosts"
mid-task, which the browser demo caught. With the Hub selected the desktop sidebar is
`HubSidebar` (Overview, Config templates, the host list as a way out) and the tab strip is not
rendered on a hostless Hub, since a restored tab there has nothing to talk to.

**The overflow menu follows the selection, and `overflowMenuItems` decides it.** Hub selected:
Hub items only (hosts overview, add host, templates). A host selected: that server's items only
— which in hub mode means *no* "Hosts…", because host management is the Hub's and a server menu
offering it again is the mixing the ticket asked to end; a standalone install keeps "Hosts…",
since it has no Hub tile and it is the only way a single-host desktop registers a second.
`OverflowMenu` renders from that list with a handler map and skips any id without a handler, so
the rule is one tested function rather than two components' JSX. The Hub's config-templates card
moved off the *host's* Settings page onto `HubPage` for the same reason; the host Settings'
"Hubs" section stays, because it is that backend's own list of Hubs bound to it.

`HubPage` talks only to the Hub origin (`api/hub.ts`, `HostDirectory`) — never a host-scoped
client, since there may be no host. It shows each registry row as a card with the verdicts the
rail already computes plus the two only the Hub knows (credential held, push relay connected),
the host-management actions that used to live only in the sheet, templates, and a test push.

**Discovery is mDNS/DNS-SD, hand-rolled in `packages/node-kit/src/mdns.ts`.** Both halves live
there because the service type (`_pocketagent._tcp`), the TXT keys (`MDNS_TXT_KEYS` in
`packages/protocol/src/hub-discovery.ts`) and the TTLs are one contract between an advertiser in
`apps/server` and a browser in `apps/hub`. Hand-rolled for the `cron-expr.ts` reason: the subset
is small and fully specified, and no probing or conflict resolution is needed — instance names
are unique by construction (hostname *and* port). Four things were found against a real avahi
on stone-dev01 and are load-bearing:

- **Sends are serialised.** `dgram.send` is asynchronous while `setMulticastInterface` is not, so
  "set interface, send" in a loop sent every copy out of the *last* interface — a Docker bridge
  — and nothing on the LAN heard it. `close()` also drains the queue, or the goodbye is dropped.
- **Each multicast copy carries only its own interface's A record** (`MdnsPayload`'s builder
  form). Listing every address told LAN peers to dial `172.22.0.1`.
- **The SRV target is a name the advertiser owns** (`pocketagent-<host>-<port>.local`), never
  `<hostname>.local`: avahi publishes that, and a second publisher with a different address set
  is a conflict avahi resolves by renaming the machine.
- **The Hub ranks addresses** (`usableAddresses`/`preferredAddress`): avahi-style responders
  advertise `127.0.0.1`, `::1` and link-local IPv6 beside the LAN address. Link-local is never
  offered (no URL can carry a zone id); loopback is a last resort; an advertised address a
  packet actually arrived from wins, since that is evidence of a route. On the advertiser side,
  `localIpv4Addresses` demotes Linux (`docker`, `br-`, `veth`, `virbr`, `cni`, `flannel`,
  `tailscale`, `utun`) and macOS (`awdl`, `llw`, `anpi`, `bridge`, `ap`, `gif`, `stf`, `xhc`)
  virtual/peer-to-peer interfaces behind physical ones (`en0`), and `reuseAddr: true` sets
  `SO_REUSEPORT` via libuv (`uv__udp_bind`) on Darwin/BSDs so UDP 5353 coexists with macOS
  `mDNSResponder` (PA-126).

The backend's advertiser is started from `server.ts` after `listen` (never `buildApp`, so no
test multicasts), is off by default, refuses a loopback bind with a warning, and advertises only
the bound address for a specific `HOST`. The Hub's `DiscoveryService` is on by default, and a
socket it cannot open is a `failed` *state* with a sentence, never a boot error. Discovered rows
are computed on read and never stored; `registeredHostId` matches a row on port, scheme and any
name the backend is known by. Known limitations: no IPv6 transport, no probing, and mDNS does
not cross routers or Tailscale — across a tailnet, hosts are still added by address. In Docker,
containers on one user-defined network hear each other with no host networking (verified on
stone-test01's `home-net`); the trap found there was Compose, not multicast: a project `.env`
only fills `${…}` in the compose file and is never passed into a container, so the variable
must be in the service's `environment:` (`docker/compose.hub.yaml` wires it as
`${PA_MDNS_ADVERTISE:-false}`), and a backend with no `hostname:` advertises its container id.

### Host capability cards (PA-133, PA-174)

Each backend describes what it can do in a single `HostCapabilities` card (`packages/protocol/src/capabilities.ts`, `capabilitiesVersion: 1`), exposed at `GET /api/capabilities` (authenticated) and as the `get_capabilities` MCP tool (`scope: 'read'`, calling the route through `InternalApiClient` so both surfaces return the exact same shape).

- **Measured facts, computed with zero subprocesses on read.** `routes/capabilities.ts` (`buildHostCapabilities`) reads `platform`, `arch` and `os.release()`; catalog agents (`INSTALLABLE_AGENT_IDS`) with their `AgentSetupState` derived via `deriveSetupState` from filesystem `available` plus the cached `agent_defaults.last_auth_*` columns (never spawning an auth probe on read); notable executables from the closed `NOTABLE_EXECUTABLES` list (`xcodebuild`, `swift`, `xcrun`, `playwright-cli`, `docker`, `git`, `node`, `python3`, `cargo`, `go`, `libreoffice`) resolved through `resolveExecutable` / `executableSearchDirs`, with `DARWIN_ONLY_EXECUTABLES` (`xcodebuild`, `xcrun`) skipped on non-`darwin` hosts; project folders (`path`, `label`, and `gitRemote` parsed directly from `<folder>/.git/config` or a linked worktree's `gitdir:` `.git` file without spawning `git`); Pocket Agents (`id`, `name`, `identityPrompt`, effective `enabledTools` from `PlannerChatService.enabledToolNamesFor`, and `skillNames` from `PlannerSkillService.listAvailableSkills`); `hasWorkspaceIndex: boolean` (`docWorkspaces.hasAnyWorkspaceIndex()`, reporting only whether a document workspace index exists on the host, never workspace names, paths, or contents — PA-144); and `hardware` (`capabilities/hardware.ts` — PA-174).
- **Auto-detected hardware (`hardware?: HostCapabilityHardware`, PA-174).** Reports `cpu` (`os.cpus()[0].model`, `os.availableParallelism()`, and `limitThreads` from cgroup v2 `cpu.max` with v1 `cpu.cfs_quota_us` fallback), `memory` (`os.totalmem()` and `limitBytes` from cgroup v2 `memory.max` with v1 `memory.limit_in_bytes` fallback, treating `max` or kernel `>= 1 PiB` sentinels as `null`), `gpus` (Linux NVIDIA from `/proc/driver/nvidia/gpus/*/information` cross-checked against `/dev/nvidia<minor>` so unexposed container GPUs are never advertised, merged with cached VRAM from the fixed-argv `nvidia-smi --query-gpu=name,memory.total --format=csv,noheader,nounits` probe run at boot and on explicit Refresh `POST /api/agents/refresh` / `POST /api/capabilities/refresh`; Linux AMD/Intel from `/sys/class/drm/card*/device` `vendor`/`device`/`mem_info_vram_total` with a PCI-id table and raw hex fallback; macOS from `os.cpus()` with unified memory and one `apple` GPU entry with `vramBytes: null`), and `containerized` (`/.dockerenv`, `/run/.containerenv`, or container cgroup markers). Static facts (CPU model, host total RAM, static GPU inventory, and the `nvidia-smi` VRAM probe) are computed at boot and on Refresh; cgroup limits and `/dev/nvidia<minor>` device presence are re-read per request. Passed through by the Hub's `get_host_capabilities` tool and rendered on `HubPage` (`formatHardwareSummary`).
- **Operator-declared fields.** `hostDescription` (free text, up to 500 chars) and `hostTags` (up to 20 lowercase slugs matching `^[a-z0-9][a-z0-9._:-]{0,31}$`) live in `settings` (`host_description`, `host_tags` JSON), are editable in Settings (`PATCH /api/settings` and `update_settings`), and are audited through `auditConfigChange` like other runtime settings.
- **Hub polling, caching, and fallback.** `HealthPollService.tick()` (`apps/hub/src/registry/health.ts`) probes `GET /api/capabilities` alongside `/health` for bound online hosts using their `pah_` credential (`probeBackendCapabilities`, also called immediately on bind) and caches the `HubHostCapabilities` union in memory on `HostRegistry` (`recordCapabilities` / `capabilitiesFor`, surfaced on `HubHostEntry.capabilities`) with `fetchedAt`. An older backend without the route answers 404, which is cached as `{ status: 'unavailable', fetchedAt }` and shown on `HubPage` as `"Capabilities unavailable (upgrade host)"` rather than as an error — feature detection by probing, never by version comparison, the same rule PA-70 uses.

### The Fleet agent: a Hub-level `/mcp` and a coordinator Pocket Agent (PA-134)

A Pocket Agent that finds the right host for a task and dispatches it there. **There is no LLM loop
in the Hub** (option B on the ticket): the chat is an ordinary Pocket Agent on one backend, the
*coordinator*, so memory, skills, personas, Telegram, Gemini Live and the PA-121/122 loop all apply
unchanged, and the Hub keeps holding no upstream LLM key. The Hub is the switchboard: it serves its
own MCP endpoint at **`/mcp`** (`apps/hub/src/mcp/`), and the coordinator reaches it through an
ordinary MCP registry. This is the "Hub-level `/mcp`" PA-118 listed as a follow-up.

**Six tools, and every one is the target host's own `/mcp`** (`mcp/tools.ts` over
`mcp/backend-client.ts`): `list_hosts`, `get_host_capabilities`, `dispatch_pocket_task`
(`create_pocket_chat` then `send_pocket_message`, timeout 0), `dispatch_coding_task`
(`start_session`), `wait` (`wait_for_turn` / `wait_for_pocket_turn`, by the `session:`/`chat:` ref
prefix, same states), `list_pending_approvals` (fanned out, with deep links, naming hosts it could not
ask). The PA-70 rule applied to dispatch — no new backend contract — so a dispatch inherits the
target's validation, caps (3 live sessions per client, the reserved human slots), ownership and
approval gate untouched. The Hub calls only `BACKEND_TOOL_ALLOWLIST`, by name in code, so nothing a
model writes can name a backend tool. The endpoint is a narrowed port of the backend's (both eras,
the SDK's classifier, per-principal modern handlers, principal-bound legacy sessions, the principal
re-read on every call) rather than a node-kit module: moving it would drag Fastify and both MCP SDKs
into the leaf package that holds the security primitives. Logged per call: tool, principal, target
host, era, duration, outcome — never arguments or results.

**Two credential directions, both scoped.** *Hub → backend*: enabling mints a `pam_` token on every
bound host through that host's own `POST /api/mcp/tokens` (with the `pah_` credential, so the
backend audits it as `hub:<label>`), scopes `HUB_FLEET_BACKEND_SCOPES` (`read`, `sessions`,
`planner`, never `admin`), stored as `secret-box` ciphertext in `hub_hosts.mcp_credential_enc`.
The Hub then **asks the new token** (`get_host_info`) which scopes it holds and revokes it on the
spot if they are not exactly those — it does not rely on the route's decision unseen. Dispatch
never uses `pah_`. A host bound later gets one on bind; removing a host revokes it first.
*Coordinator → Hub*: a `phm_` token (`hub_mcp_tokens`, `sha256` only, no expiry, no reveal, read
fresh per request), minted by the enable flow behind the operator's cookie and handed to the
provisioner as the registry's bearer secret hole — it exists in plaintext for that one request.

**Setup is ordinary PA-70 provisioning** (`fleet/service.ts`): two system templates
(`system-fleet-agent`, `system-fleet-registry`; hidden from the template list, refused by its
edit/delete/instantiate routes) go through the same `Provisioner`, so they land in
`hub_provisionings`. The agent is created once and never overwritten (it is the operator's from
then on); the registry is always rewritten (new bearer). Refused up front, naming the problem, when
the coordinator has no Pocket Agent LLM endpoint or model, or has MCP switched off. `hubUrl` is
entered by the operator (prefilled with the browser's origin) because the Hub cannot know the
address the *coordinator* reaches it by; the real test is the coordinator's own registry
connection check, read back, and a failure rolls back what the run created. Moving provisions the
new host, revokes the old `phm_` and removes the old registry, and keeps the old Fleet agent with
its chats. Note the registry is global on the coordinator: any MCP-enabled Pocket Agent there can
use it, which is the reason for the dedicated coordinator in `docker/compose.hub.yaml`.

**The approval gate learned one thing: "remember for this host".** A tool may declare
`_meta[MCP_APPROVAL_SCOPE_ARG_META_KEY] = '<arg>'` (the Hub's `dispatch_*` declare `host`), read by
`McpClient.listTools` as `approvalScopeArg`. `effectiveMcpToolIdentity` then makes the approval
subject `<qualifiedName>@host:<value>` from the call's own arguments, so a decision remembered for
host A is a different `planner_tool_approvals` row from host B. Such a call offers only "this agent
and target" (`PermissionRequestEvent.rememberScopes: ['workspace']`, honoured by the web card and
Telegram's keyboard) and `resolveApproval` refuses `allow_global` for it; a call whose target
argument is missing can only be allowed once. A chat pre-approved by its trigger
(`skipToolApprovalsEnabled`) is **not** pre-approved to dispatch; yolo, the operator's own switch,
still applies. This is the prompt-injection defence — text from host A telling the model to
dispatch to host B still stops for a human — and the fence is the second line: every free-text
field a host returns reaches the coordinator inside a per-call nonce fence (`mcp/fence.ts`,
`sanitizeUntrustedText`), which lowers the hit rate and is not a boundary.

**Target-host approvals reach a human by push.** A Pocket Agent approval used to push nothing,
since its own tab shows the card. A chat an MCP client created (a Fleet dispatch, or any PA-118
client) has no tab, so `push/planner-approvals.ts` pushes `/#/planner/<chatId>` for those and
replays any still parked to a Hub that connects; the PA-73 relay rewrites it to
`/#/h/<host>/planner/<chatId>`, the link `wait` reports. A human's own chat is not pushed.

**Loop guard and caps.** The incoming `_meta[MCP_DEPTH_META_KEY]` is read and forwarded unchanged
(the coordinator already counted the hop), and dispatch is refused at `MAX_MCP_CALL_DEPTH`. The
Hub caps dispatch/wait calls in flight at 6 overall and 3 per host (`DispatchLimiter`).

**Web.** `FleetAgentCard` on `HubPage` (enable / move / repair / disable, each confirmed with what it
will write; per-host token state; each step's outcome), and a **Fleet** entry in `HubSidebar` and
the host sheet (`hosts/fleet.ts`) that opens the newest human chat in the Fleet agent — or makes one
— through the existing proxy, or says "coordinator <host> unreachable — move role?". `HostInfo`
carries `platform`/`arch` alongside PA-133's full `HostCapabilities` card (`get_capabilities` on the
backend, with a fallback to `get_host_info`/`list_projects`/`list_pocket_agents` when talking to an
older backend without `get_capabilities`).

### Hub MCP client tokens: the Hub's `/mcp` for coding agents (PA-169)

A coding agent (Claude Code, Codex, any MCP client) used to need one `pam_` token and one MCP entry
per backend: about 40 tools per host, and nothing to help it pick one. Now it adds **one** entry,
the Hub's `/mcp` with a `phm_` **client** token, and picks the host itself by passing `host`.

**Two kinds of `phm_` token, one table, one gate.**
- **Schema.** Migration #5 adds `kind` (`coordinator` | `client`), `scopes_json` and `hosts_json`
  to `hub_mcp_tokens`. Both JSON columns default to NULL, and `kind` defaults to `coordinator`.
  That is exactly what every PA-134 row is: the Fleet coordinator's token, with every scope and
  every host. So the migration changes nothing about a token that already exists.
- **Client tokens.**
  - Minted only by the cookie-only `POST /api/hub/mcp/tokens`, from the **MCP clients** card on
    `HubPage` (`HubMcpClientsCard`). There are also `PATCH` and `DELETE` routes, and a list.
  - Stored as `sha256` plus a prefix. No reveal and no expiry.
  - Shown once, with a copyable `mcpServers` snippet and a `claude mcp add` line.
  - Logged by label and prefix, at `warn`.
- **The coordinator token** is listed on that card, but a 409 refuses editing or revoking it
  there: its lifecycle is the Fleet card's.
- **The gate in `app.ts` is unchanged.** Either kind is accepted on exact `/mcp` and nowhere else.
- **Unreadable rows fail closed.** A client row whose JSON will not parse has no scopes and no
  hosts. Only a coordinator row with NULL columns means "everything".

**Scopes and a host allowlist, enforced by the Hub on every call** (`mcp/scope.ts`).
- **Scopes.** `HUB_FLEET_TOOL_SCOPES` (protocol) is a `Record` over the catalog, so a new tool
  without a scope is a type error. The three scopes are:
  - `read`: `list_hosts`, `get_host_capabilities`, `list_pending_approvals`, `fleet_*`.
  - `dispatch`: `dispatch_*` and `wait`.
  - `admin`: the Tier 2 tools. Off by default.
- **Two scope checks.** The catalog a session is built with is filtered by scope, but that is
  presentation. The check in `registerTool`'s handler, on the principal re-read for the call, is
  the enforcement. So narrowing a token bites on its next call, even inside an open legacy
  session.
- **Two host layers.**
  - `hostRefusal` refuses any `host`/`hosts` argument outside the list before the handler runs,
    so before any backend is dialed. It uses one sentence for a forbidden host and an unknown one,
    so a narrowed token cannot probe which machines exist.
  - `scopedRegistry` is a Proxy over `HostRegistry` whose `getRow`/`listRows`/`list`/`resolve`
    hide rows outside the list. So `list_hosts`, every fan-out, `list_pending_approvals` and the
    provisioner see only allowed hosts, and no code path in `tools.ts` has to remember to filter.
- **Why the allowlist exists.** The coordinator's planner gate can remember a decision per host
  (`approvalScopeArg`). A coding agent has only its own client's prompt, which in Claude Code is
  tool-wide ("always allow" is every host), and a skip-permissions session has none at all.

**A client token works with no Fleet agent enabled.** A client's first call to a host whose
PA-134 dispatch token was never minted mints it (`FleetService.ensureDispatchTokenFor`). It uses
the same scopes and the same "ask the token what it holds" verification, serialised per host.
That is the client's path only: `depsFor` withholds it from a coordinator, which keeps PA-134's
rule that a host without a token is reported, not quietly fixed. Disabling the Fleet agent keeps
the per-host dispatch tokens while any client token exists, and says so in its steps.

**Phase 3: "attach Fleet MCP" for sessions a human starts on a backend** (`mcp/attach.ts` on the
Hub, `mcp-server/fleet-attach.ts` and `routes/fleet-mcp.ts` on the backend).
- **Offering it.** "Offer to sessions" on the card gives each bound backend its own client token
  (`read` + `dispatch`, every host, never `admin`). The Hub hands it over once, with its `pah_`
  credential, to `POST /api/fleet-mcp`. It is tracked in `hub_mcp_attach` (CASCADE from the
  host) and offered to hosts bound later too.
- **Storing it.** The backend keeps it as `secret-box` ciphertext in `settings`: no reveal, and
  unavailable without `POCKETAGENT_SETTINGS_ENC_KEY`. Only a cookie session or a Hub may write
  it; an MCP principal is a 403.
- **Using it.** `CreateSessionRequest.attachFleetMcp` is the composer's "Attach Fleet MCP"
  checkbox. It is shown only for a new structured Claude-family session on a host that has the
  token, and is off every time. It reaches the Agent SDK as an `mcpServers` entry
  (`FLEET_MCP_SERVER_NAME`): in memory only, never in the child's environment, never written
  into the repo.
- **Refusals.** A terminal session or another engine is a 400. A host with nothing to attach is
  a 409.
- **Disclosure.** `SessionInfo.fleetMcpAttached` is a standing banner on every visit, like the
  bypass banner.
- **The loop guard.** `POST /api/sessions` refuses `attachFleetMcp` from any MCP principal, and
  no MCP tool input has the field. A test pins that, so a session the Hub dispatched has no Fleet
  tools: A → B → A stops at B.
- **Known limitation.** The flag is not persisted, so a finished session's history row does not
  record it. It cannot dispatch once finished, so there is nothing left to disclose.

### Webhook routing through the Hub (PA-171)

A third `phm_` kind, `webhook`, lets one backend's webhooks dispatch runs to other hosts. The
backend half (routing, settling, per-issue) is in "Inbound webhooks" above. The Hub's half:
- **`WebhookRoutingService`** (`mcp/webhook-routing.ts`) is `HubMcpAttachService`'s shape. The
  "Webhook routing" card on `HubPage` turns it on per *source* backend with an allowlist of target
  hosts (`PUT /api/hub/webhook-routing/:hostId`, `DELETE` to switch off, behind the cookie). Each
  source gets its own `webhook` token (`mintWebhook`: scopes `['dispatch']`, the allowed hosts),
  handed over once with `pah_` to `POST /api/webhook-routing` with the Hub's `/mcp` URL, the
  source's own host id, and the target labels for its editor. `hub_webhook_routing` (migration #6,
  CASCADE from the source host) tracks it. Changing the allowlist re-mints, because the Hub holds
  only the digest and the backend needs the labels. The MCP clients card lists the token but
  refuses to edit or revoke it (409 `webhook_routing_token`). Removing a host withdraws it as a
  source and drops it from every allowlist.
- **The token's kind is what states the origin.** On a `dispatch_*` call from a `webhook`
  principal, the Fleet tools add `MCP_DISPATCH_ORIGIN_META_KEY` (`{kind: 'webhook', sourceHostId,
  sourceLabel}`, from the Hub's own routing row) to the backend call's `_meta`. That is the only
  `_meta` the Hub writes beyond the depth, and nothing from the caller is forwarded. A webhook
  token whose routing row has gone is refused rather than dispatched as a plain client. Whether
  the origin lets a run skip approvals is the target's setting alone (the eighth override).
- **`dispatch_prompt(host, ref, prompt)`** (scope `dispatch`, target-scoped like every
  `dispatch_*`) is the per-issue follow-up. It calls the target's `send_prompt` (now on
  `BACKEND_TOOL_ALLOWLIST`) or `send_pocket_message`, and returns the new ref when the target
  resumed a finished session. `dispatch_coding_task` accepts optional `branchName`
  (exact branch to create or reuse, e.g. a Jira component `feature/<component>`)
  and `branchBase` (readable base for a newly minted branch), passed through to
  `start_session`.
- **A webhook token dispatches with the per-host tokens a client uses.** `depsFor` gives it
  first-use minting, and the Fleet agent's disable keeps them while one exists.

### Fleet administration in three tiers (PA-135)

Beyond task dispatch (PA-134), fleet administration is split across three tiers that follow the
existing invariants without widening the dispatch token or exposing agent install or server restart
to an agent:

- **Tier 1: Read-only fleet views (`read` scope, approval-exempt).** Seven Hub `/mcp` tools (`fleet_versions`, `fleet_drain_state`, `fleet_agent_status`, `fleet_health`, `fleet_attention`, `fleet_usage`, plus `fleet_search_notes` from PA-196) fan out across registered hosts (`hosts?: string[]`, defaulting to all bound hosts) using the existing PA-134 per-host `read`-scoped dispatch token and return per-host results alongside separate `errors` (and `unsupported` for `fleet_search_notes`) so one dead or token-less host never fails the call. `fleet_versions` calls `hostVersionStatus` from `packages/protocol/src/version-drift.ts` directly against `latestRelease` (never a second copy of semver comparison). `fleet_drain_state` calls `get_drain_state` (`GET /api/admin/drain-state`, `scope: 'read'`). `fleet_agent_status` reads `list_agents` (`setupState`, `installedVersion`, `latestVersion`, `hasUpdate`, `resolvedPath`, `officialInstall`, `otherCopies`). `fleet_health` reports live reachability, PA-73 push relay status, and credential state (`hubBind`, `dispatchToken`, `adminToken`). `fleet_attention` calls `get_attention_snapshot` (`scope: 'read'`) and returns pending approvals, failed/throttled webhook deliveries, stalled working-tree queues, and failed cron runs, each with a Hub-origin deep link (`/#/h/<hostId>/...`) and untrusted strings fenced via `fenceHostText`. `fleet_search_notes` calls `search_notes` (`BACKEND_TOOL_ALLOWLIST`), merges normalized `[0, 1]` scores with a per-host cap, reports 404/unknown-tool hosts as `unsupported`, fences all host-supplied text fields with `fenceHostText`, and emits `/#/h/<hostId>/notes/<vaultId>/<path>` deep links.
- **Tier 2: Gated, audited config changes (separate `admin`-scoped token).** Six Hub `/mcp` tools (`create_webhook`, `update_webhook`, `update_cron_job`, `update_custom_claude_provider`, `update_planner_settings`, `provision_template`) expose only the backend's existing validated routes (`POST /api/webhooks`, `PATCH /api/webhooks/:id`, `PATCH /api/cron/jobs/:id`, `PATCH /api/custom-claude-providers/:id`, `PATCH /api/planner/settings`, and the PA-70 `Provisioner` over an MCP-backed `ProvisionTransport` calling `provision_request`). Every Tier 2 tool is mutating (`readOnlyHint: false`) and carries `_meta[MCP_APPROVAL_SCOPE_ARG_META_KEY] = 'host'` (or `'hosts'` for `provision_template`, which `PlannerChatService.effectiveMcpToolIdentity` expands into one per-host subject per entry so a batch approval must be granted for every target host in `hosts[]`, with per-host `rememberScopes: ['workspace']` only). Tier 2 never widens the PA-134 dispatch token (`HUB_FLEET_BACKEND_SCOPES` stays `['read', 'sessions', 'planner']`); instead, `FleetService.ensureAdminToken` lazily mints and verifies a separate `pam_` token with `HUB_FLEET_ADMIN_SCOPES = ['admin']` (`label: "Hub fleet admin"`), stored in `hub_hosts.mcp_admin_*` (migration #4) and revoked alongside the dispatch token on unbind/disable. Each backend route writes an `auditConfigChange` line at `warn` naming `mcp:Hub fleet admin`. Forbidden input fields (`skipPermissionsEnabled`, `skipPermissions`, `yoloEnabled`, and any secret field such as `apiKey`, `botToken`, `secret`, `token`, `embeddingApiKey`, `webSearchApiKey`, `urlFetchApiKey`, `bearerToken`, `headerValue`) and deleting webhooks or creating/deleting cron jobs are refused outright at both the Hub and backend MCP layers. `create_webhook` (PA-227) returns the server-generated one-time `secret` (and `token` for `bearer` auth) alongside `webhook` so an agent can finish configuring Jira, Forgejo, or Bamboo.
- **Tier 3: Human-only maintenance actions on `HubPage` (no MCP tool).** Per PA-68/104 and PA-69, server restart and coding-agent installation/update remain unreachable from any agent (`apps/hub/tests/fleet-mcp-tools.test.ts` greps the Hub `/mcp` catalog to assert no restart, install, agent-update, skip-permissions, `yoloEnabled`, `force`, or secret tool or field exists). Instead, `FleetMaintenanceSection` on `HubPage` provides two operator buttons: **"Restart drained hosts"** (calls `POST /api/admin/restart` with `{ force: false }` per selected host, displays any `409 drain_blocked` blockers with deep links, and requires a separate, explicit per-host confirmation before sending `force: true`) and **"Update [agent] on hosts…"** (calls `POST /api/agents/install` with `{ id, action: 'update' }` sequentially one host at a time, streaming each host's install log).

## Invariants

- **A hub credential is a second principal, never a second root** (PA-63). `POST
  /api/auth/hub-bind` is the only new way to obtain one, it takes the *master* token (rate-limited
  and Origin-checked exactly as `login` is, since `PUBLIC_API_PATHS` skips the gate for both), and
  what it returns is full-access — deliberately, because the win is revocability rather than
  least-privilege. Four things hold it in place. The master token is **never** accepted as a
  bearer credential, or the unrevocable root credential this removes would be straight back. The
  gate is `app.ts`'s one `onRequest` hook, so every route including `/api/ws` accepts a hub
  credential and none of them knows it exists. The stored form is `sha256(token)` and nothing
  else — no ciphertext, no reveal route, so a copied `pocketagent.db` yields nothing presentable,
  and an audit line (`hubId`/`label`, never the token) is not one step from recovering one.
  And **validation reads the row on every request with no cache**, which is the whole reason
  revocation is immediate with no restart: an in-memory roster would be a faster wrong answer,
  the same "read the flag fresh" discipline `setGlobalSkipPermissions` follows. A hub credential
  has no `expires_at` (revocation is its only lifecycle, so no sweep may delete one) and lives in
  its own table, so nothing that clears sessions touches it. The accepted cost, stated because it
  is a real one: a compromised Hub can revoke its siblings — denial of service, not escalation,
  since it cannot mint. All of it is asserted in `apps/server/tests/hub-credentials.test.ts`.
- **The Hub never proxies a backend's unauthenticated surface, and `/api/hooks/*` is the
  entry that matters** (PA-66). `PROXY_DENY_PREFIXES` (`apps/hub/src/proxy/allowlist.ts`)
  covers every member of the backend's own `PUBLIC_API_PATHS` plus the dynamic `/api/hooks/`
  prefix, so the statable rule is *nothing unauthenticated on a backend is reachable through
  `/h/`*. Hooks is listed separately with its own reason because its reason is different and
  larger: re-exposing it would break the standing guarantee that `grep '/api/hooks/'`
  enumerates the whole dynamic unauthenticated surface, and would make the Hub inherit the
  entire slug-enumeration-oracle design — one indistinguishable response for unknown slug,
  disabled webhook and bad signature, HMAC over raw bytes, a dummy-key hash on the unknown
  path. None of that is reimplemented in the Hub because none of it is reachable there: Jira
  delivers straight to the backend. The check **decides on the decoded path and forwards the
  raw one** — deciding on the raw string alone lets `/api/%68ooks/foo` through — and refuses
  `%25`, a backslash or a dot segment outright rather than canonicalizing. Asserted in
  `apps/hub/tests/proxy-allowlist.test.ts`, including that the backend is never *dialed*
  rather than merely that the status is 404. A path check is only half of it, though: the
  **body has to be framed explicitly** or the allowlist can be walked straight past. Stripping
  the client's `content-length`/`transfer-encoding` (both per-hop, so stripping is right) and
  piping the body leaves framing to Node, which does not add chunked encoding for `GET`,
  `HEAD`, `DELETE`, `OPTIONS` or `TRACE` — so the body goes out unframed on a pooled keep-alive
  socket and the backend reads it as the *next* request. A body of
  `POST /api/hooks/evil HTTP/1.1…` then executes having passed through no deny list and
  carrying no credential. `bodyFramingFor` (`proxy/headers.ts`) states the framing on every
  request instead, and `proxy-headers.test.ts` reproduces the smuggle. The host id is likewise
  parsed from *both* spellings and required to match, because taking it from the decoded path
  and slicing the raw one with that offset desynchronises the path that was checked from the
  path that is sent.
- **The Hub is a dumb pipe for the WebSocket, as a property of the code rather than a rule**
  (PA-66). "Terminal I/O is never logged or persisted" has to hold in a second process, so
  `proxy/ws.ts` splices at the TCP level: it dials the backend with `node:http`, relays the raw
  101 head, and `pipe()`s the two sockets. There is **no WebSocket library on that path** — no
  frame parser, no `permessage-deflate` negotiation of its own (the extension header passes
  through, so compression is agreed end to end and the Hub could not decompress a frame if it
  tried), no buffering and nothing that could log one. What *is* rewritten is stated rather
  than hidden: the handshake head, because the Hub must strip `Cookie`/`Origin` and attach the
  host credential. Two mistakes here are silent and were both made and caught:
  `clientSocket.unshift(upstreamHead)` instead of `upstreamSocket.unshift(upstreamHead)` sends
  the backend's first frame back to the backend, and destroying the peer socket on `close`
  rather than letting `pipe()` end it truncates the close frame — which turns PA-61's 4001
  protocol mismatch into a 1006 and silently restores "reconnect forever". Both are asserted in
  `apps/hub/tests/ws-splice.test.ts`, alongside byte identity for a 1 MB binary frame and a
  compressed one.
- **The Hub strips `Origin` upstream, so the CSRF boundary moves rather than disappearing**
  (PA-66). `isOriginAllowed` falls back to comparing the Origin's host against the `Host` the
  request was routed to, which for a proxied request is the backend's — so forwarding the
  browser's Origin 403s every non-GET while every read keeps working, a failure that presents
  as a permissions bug. Stripping it lands the request in the "no Origin, not a browser" branch
  the backend's gate already documents as the Hub's case. The check itself is run by the Hub's
  own single `onRequest` gate, which is where the ambient cookie actually is. `Cookie` is
  stripped for the same one-way reason, and `Set-Cookie` is stripped on the way back.
- **The Hub holds no root credential and answers to one bearer, on one path** (PA-66, amended by
  PA-134). A master token exists
  in the bind request body, is spent on exactly one call to that backend, and is never
  persisted — `bind.test.ts` scans every column of every row to prove it. What is stored is the
  minted `pah_` credential as a `secret-box` ciphertext plus its prefix in the clear; a row that
  will not decrypt (a rotated `POCKETAGENT_SETTINGS_ENC_KEY`) is **listed, marked unbound and
  refused** rather than dropped from the list or dialed without a credential. The Hub itself
  accepts its own session cookie and, since PA-134, exactly one bearer class: a `phm_` token
  (PA-169: of two kinds, the Fleet coordinator's with every scope and host, and an operator-minted
  `client` held by the Hub to its own scopes and host allowlist on every call; PA-171 adds a third,
  a backend's `webhook` routing token, `dispatch` only and host-limited like a client), on the exact path
  `/mcp` and nowhere else. A `phm_` token is minted only behind the Hub's cookie, so no MCP
  principal can mint, widen or revoke one — checked before the gate's early return, by
  exact match (`/mcpx`, `/mcp/x` stay the shell), with the cookie counting for nothing there. A
  `phm_` token on `/api/hub/*`, `/h/**`, the WebSocket upgrade or push is a 401, so there is still
  no bearer path to front the registry or the proxy with (asserted in
  `apps/hub/tests/fleet-mcp-gate.test.ts`). `/api/mcp` is deliberately *not* that alias on the Hub:
  the bare `/api/*` root is the default host's mount. `POCKETAGENT_HUB_AUTH_TOKEN` is deliberately a
  different variable from any backend's `POCKETAGENT_AUTH_TOKEN`. Removing a host *attempts*
  revocation on the backend and reports whether it worked, but never blocks on it: a machine
  that is down is precisely when an operator most wants it gone.
- **A template never carries a secret, and the Hub never stores one** (PA-70). The template
  tables have **no column a secret could go in** — not a plaintext one and not a
  `secret-box` ciphertext — so "no secret value is ever stored in a template" is a property of
  the schema rather than a rule someone has to keep remembering, and
  `apps/hub/tests/templates-secrets.test.ts` proves it by scanning every column of every row.
  A template declares its *secret-shaped holes*; the values arrive in one instantiate request
  body (redacted wholesale by the Hub's pino config, which is what makes `req.body` on
  `REDACT_PATHS` load-bearing rather than decorative), reach one outbound call each, and are
  gone when the response returns. The rejected alternative was storing the filled holes
  encrypted per `(template, host)` so re-provisioning is one click: that moves the Hub from
  "holds a revocable credential per host" to "holds every upstream key the fleet uses" — none of
  them revocable from this product — and makes one `POCKETAGENT_SETTINGS_ENC_KEY` the only thing
  between a Hub compromise and every third-party account behind it. The accepted cost is
  re-typing a key on re-provisioning, which is already the shape both editors use (blank keeps
  the stored one). Provisioning is also **logged on both sides**: the Hub writes one line per
  host per run, and the backend writes its own through `auditConfigChange` naming
  `hub:<label>` — that second one is the record that survives a compromise of the Hub that
  wrote the first, which is the threat the ticket's own security note names. The *level*
  depends on the principal: a Hub's change is `warn`, so it survives a deployment running at
  `LOG_LEVEL=warn`, while the same change made by a browser session is `info` — the agent
  editor auto-saves on every field change, and a `warn` per keystroke would bury the remote
  lines under local ones. Neither line ever carries a secret or a request body; they carry ids,
  names and field *names* only, the same "an audit line must not be one step away from
  recovering a credential" rule provider mutations already follow.
- **A template is provisioned, never synchronised, and an overwrite is always confirmed**
  (PA-70). There is no reconciliation loop anywhere: editing a template bumps its revision and
  writes to no host, and `hub_provisionings` keeps the revision each host actually received so
  staleness is *displayed* rather than corrected. Re-provisioning without an explicit
  `overwrite` is `skipped` and writes **nothing**; with it, the ledger's own `remote_id` is
  patched in place rather than a duplicate created. What `overwrite` never does is replace
  something this Hub did not put there — that is a `conflict` regardless of the flag, because
  no backend table constrains these resources' names and a name match could otherwise destroy
  work a human did on that machine. And nothing is written before a `GET` of the target
  collection has succeeded, so a build without the route is `unsupported` rather than
  half-provisioned. All four are asserted in `apps/hub/tests/templates-*.test.ts` and
  demonstrated end to end by `pnpm demo:provision`.
- **Web Push fan-out is owned by the Hub; the backend exposes an SSE push events stream**
  (PA-73). Browser push subscriptions are scoped to an origin, so a multi-host setup fronted
  by a Hub cannot have the browser subscribe to each backend directly. The Hub owns the VAPID
  keypair and browser push subscriptions (`hub_push_subscriptions`). Backends provide an
  authenticated SSE stream `GET /api/push/events` that replays pending approvals upon connection
  and broadcasts new ones. `PushNotificationRelay` maintains connections to each bound host,
  rewriting deep links to `/#/h/<hostId>/s/...`, namespacing notification tags (`<hostId>-`),
  prefixing titles (`[<label>]`), and tracking per-host push stream health. Disconnected or
  unauthorized hosts are reported at `GET /api/push/status` and surfaced as warning badges in
  the UI rather than silently dropping notifications. Crucially, terminal I/O is never sent or
  stored over this mechanism — only high-level approval/message notification metadata.
- **A Fleet dispatch is approved on the coordinator, per host, and never by the Hub** (PA-134). The
  Hub's `/mcp` has no approve tool and no decision, `skipPermissions`, `force`, executable or argv
  field (asserted by grepping its catalog in `apps/hub/tests/fleet-mcp-tools.test.ts`), and calls
  only allowlisted backend tools with a scoped, verified `pam_` token that never holds `admin`.
  A `dispatch_*` call is mutating and target-scoped: it parks for a human on the coordinator unless
  that agent was told it may use *that host*, it can never be remembered globally, a trigger's
  `skipToolApprovals` does not cover it, and an approval it then needs on the target is answered
  there, by a person, from a push deep link. Asserted in
  `apps/server/tests/planner-mcp-host-approval.test.ts` (including the prompt-injection case) and
  end to end by `pnpm demo:fleet`.
- **A Hub MCP client token is held to its scopes and hosts by the Hub, on every call** (PA-169).
  A coding agent's own permission prompt is tool-wide, and a skip-permissions session has none,
  so per-host control has to be the Hub's.
  - **Re-read per call.** The token's row is read on every call. A revoked token is a 401, and a
    narrowed one is refused or filtered on its next call, with no restart.
  - **Hosts.** A host outside the allowlist is refused, naming it, before any backend is dialed.
    Enumerating tools never see it.
  - **Phase 3 attachment.** A Hub-offered token on a backend reaches a session only as an SDK
    `mcpServers` entry, on a human's explicit per-session opt-in, disclosed on every visit. No MCP
    principal can ask for it, so dispatched work never dispatches onward.
  - Asserted in `apps/hub/tests/hub-mcp-clients.test.ts`, `apps/server/tests/fleet-mcp-attach.test.ts`
    and `pnpm demo:fleet`.
- **Fleet administration is split into read-only views, gated config mutations on a separate
  `admin`-scoped token, and human-only restart/install UI buttons** (PA-135). Tier 1 tools
  (`fleet_versions`, `fleet_drain_state`, `fleet_agent_status`, `fleet_health`, `fleet_attention`,
  `fleet_usage`, plus `fleet_search_notes` from PA-196) use the `read` scope on the PA-134 dispatch
  token and return per-host results with errors kept separate so a dead host never fails the call. Tier 2 config tools (`create_webhook`, `update_webhook`,
  `update_cron_job`, `update_custom_claude_provider`, `update_planner_settings`,
  `provision_template`) never widen the dispatch token (`HUB_FLEET_BACKEND_SCOPES` stays without
  `admin`); they use a separate per-host `pam_` token with `HUB_FLEET_ADMIN_SCOPES = ['admin']`
  (`hub_hosts.mcp_admin_*`), require coordinator approval per host (or per host in `hosts[]`), hit
  only existing validated backend routes that emit `warn` `auditConfigChange` lines naming
  `mcp:Hub fleet admin`, and refuse `skipPermissions*`, `yoloEnabled`, client-supplied secrets,
  deleting webhooks, and creating or deleting cron jobs. Tier 3 actions (**"Restart drained hosts"** and **"Update [agent] on
  hosts…"**) live only on `HubPage` (`FleetMaintenanceSection.tsx`) and never in the `/mcp` catalog
  (asserted by catalog grep in `apps/hub/tests/fleet-mcp-tools.test.ts` and UI tests in
  `apps/web/src/pages/HubPage.test.tsx`).
- **An mDNS advertisement carries nothing `/health` does not, and discovery never registers
  anything** (PA-110). `advertisedTxt` is a version, a protocol range, a role, a scheme and a
  TXT format number — `/health`'s budget — and `mdns-advertise.test.ts` asserts the exact key
  set, because an advertisement reaches every machine on the LAN whether or not it can connect.
  Advertising is off by default and refused on a loopback bind: binding to a network address
  and announcing it are two separate disclosures, and each must be deliberate. On the Hub side a
  discovered backend is only ever a suggestion — rows are computed per read and never stored,
  "Add…" is the ordinary `POST /api/hub/hosts` with its URL validation, and binding still takes
  that backend's master token — so a forged advertisement (mDNS is unauthenticated by nature)
  can at worst put a wrong row in front of a human. `GET /api/hub/discovery` sits behind the
  Hub session like every other `/api/hub/*` route, and its refresh is a POST so the Origin
  check covers it.
- **A capability card is behind authentication, spawns no subprocess on read, and probes only a closed
  list of executables** (PA-133, PA-174). A tool, agent, hardware and project inventory is a machine fingerprint, so
  nothing in `/health` and nothing in the mDNS TXT record may carry it (`health.test.ts` and
  `mdns-advertise.test.ts` pin both key sets). `GET /api/capabilities` and `get_capabilities`
  compute `HostCapabilities` exclusively from filesystem/procfs/sysfs checks (`resolveExecutable` over the
  closed `NOTABLE_EXECUTABLES` list in `packages/protocol/src/capabilities.ts`, reading
  `.git/config` directly for git origin URLs, and reading cgroup v1/v2 limits plus `/proc/driver/nvidia`
  cross-checked against `/dev/nvidia<minor>` and `/sys/class/drm`) plus cached boot/refresh probe state
  (`agent_defaults.last_auth_*` via `deriveSetupState` and the cached fixed-argv
  `nvidia-smi --query-gpu=name,memory.total --format=csv,noheader,nounits` VRAM probe in
  `capabilities/hardware.ts`) — never spawning a subprocess on read (only a boot or explicit Refresh
  probe may spawn the fixed-argv `nvidia-smi` call), never exposing secrets, env values or full `PATH`,
  and never accepting a path, executable name or argv from the caller. Asserted in
  `apps/server/tests/capabilities.test.ts`.
