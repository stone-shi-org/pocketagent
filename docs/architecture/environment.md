# Environment

Detail moved out of `CLAUDE.md`, which holds the short core. "Above" and "below" may refer to a sibling doc.

## Environment

A custom Claude provider is the one thing here that changes *where your data goes*: it routes
prompts and repository contents to a gateway the `claude` adapter has never talked to. Since
PA-28 it is not an env var at all — it is created in Settings and stored (key encrypted) in the
database, so `POCKETAGENT_SETTINGS_ENC_KEY` is the only related setting left in `.env`. Unset
disables the feature rather than failing the boot; the old `POCKETAGENT_DEEPSEEK_*` /
`POCKETAGENT_OMNIROUTE_*` variables are read exactly once to import an existing setup and then
ignored forever. Rotating the encryption key without re-entering every provider's key greys them
out — the README's security section says all of this out loud rather than leaving it to a
variable name.

`POCKETAGENT_BUILD_VERSION` is build identity rather than configuration: the image build
stamps the semver that `/health` and `HostInfo.version` report (PA-61), falling back to
`package.json` and then `0.0.0-dev`. It is read from raw `process.env` for the same reason the
legacy provider variables are — an operator does not choose their build number, and a
deployment that overrode it by hand would be lying about which code is running.

`POCKETAGENT_DATA_DIR` is the app-owned data root (PA-62) — `pocketagent.db`,
`planner-workspaces/`, `planner-skills/`. Unset it is `<checkout>/data`, which is what keeps
an existing install unaffected; it exists so a containerised backend can put every mutable
directory on one mounted volume. It is refused if it resolves *inside* a workspace root, since
an agent working in that tree could delete the database; the reverse (a project folder inside
the data root) is allowed on purpose, because one volume holding both repos and state is a
reasonable container layout. Only the roots *seeded* from the environment are checked — a
folder added later from the UI can still come to contain the data root, and nothing re-checks.

`POCKETAGENT_CODE_SERVER_SOCKET` enables PocketAgent's built-in SSO reverse proxy for code-server
at `/code/` (PA-228) and via a bound Hub at `/h/<hostId>/code/` (PA-238). Accepts an absolute Unix
domain socket path (preferred, e.g. `/run/user/1000/code-server.sock` or `unix:///...`) or a plain
`http://` loopback origin (`http://127.0.0.1:8080`, `http://localhost:8080`, `http://[::1]:8080`);
non-loopback targets and relative paths fail boot with exit 78. Deliberately boot-time only (not in
`SETTINGS_FIELDS`), so neither a Hub nor an MCP client can repoint `/code/` at another local socket
or service. When set, `HostInfo.codeServerBaseUrl` advertises `/code/` (taking precedence over any
legacy external `POCKETAGENT_CODE_SERVER_URL`), which standalone UIs open at `/code/?folder=...` and
Hub UIs open at `/h/<hostId>/code/?folder=...` for both default and named hosts. Run code-server with
`--auth none --abs-proxy-base-path /code` (or `--abs-proxy-base-path /h/<hostId>/code` for Hub-only
`/absproxy/<port>` previews) only once it is reachable solely through PocketAgent.

**`POCKETAGENT_HOLDER_SOCKET` (PA-289) is strictly boot-time only** (never in `SETTINGS_FIELDS`),
accepting only an absolute Unix domain socket path (or `unix:///...`); TCP/HTTP URLs and relative
paths fail boot with exit 78. Unset or unreachable falls back cleanly to direct spawn (logged once).
Stopping PocketAgent does not stop processes held by `pa-holder`; stop the holder service too
(`systemctl --user stop pocketagent-holder` / `scripts/macos/pocketagent-launchagent.sh holder
uninstall`) or use **Settings → Session Holder → Stop all held agents**.

**`POCKETAGENT_HUB_*` is read by `apps/hub` and by nothing else** (PA-66). A backend ignores
every one of them, which is what keeps "a backend needs no Hub-specific configuration" true.
Two are required and both refuse the boot when missing, with exit 78 like any other config
error. `POCKETAGENT_HUB_AUTH_TOKEN` is the Hub's own operator credential and is deliberately a
*different variable* from `POCKETAGENT_AUTH_TOKEN`: one name for both would mean a compose file
could hand the Hub's login password the power of a backend master token, which is the exact
concentration PA-63 exists to remove. `POCKETAGENT_SETTINGS_ENC_KEY` is shared by name with the
backend but not by policy — there, unset disables an optional feature and booting anyway is
right; on the Hub every stored backend credential depends on it, so unset is fatal rather than
a failure deferred to the operator's first bind. `POCKETAGENT_HUB_DATA_DIR` is likewise its own
variable rather than `POCKETAGENT_DATA_DIR`: one name for two unrelated schemas is a trap in
the one deployment where it matters, a compose file running both. The Hub has no workspace
roots, so PA-62's "refuse a data root inside a workspace root" check has nothing to check here
and is absent rather than quietly dropped. `POCKETAGENT_HUB_MDNS` (PA-110) defaults to *on*,
unlike the backend's `POCKETAGENT_MDNS_ADVERTISE`, which defaults to off: hearing an
advertisement discloses and grants nothing, announcing a terminal-access service to a LAN does.

**Everything else the process reads outside the checkout is `$HOME`, and the rule is: if
another binary owns the path, mount it rather than making it configurable.** The three
transcript stores read other programs' private state — `~/.claude/projects`
(`conversations/index.ts`), `~/.gemini/antigravity-cli/brain` (`conversations/agy.ts`),
`~/.pi/agent/sessions` (`conversations/pi.ts`) — and a config knob there would only let this
server look somewhere the owning CLI never writes, which fails as "no history" rather than as
an error; each already takes a constructor override, which is how tests point at a fixture.
`agents/registry.ts`'s `~/.opencode/bin`, `~/.local/bin`, `~/.pi/agent/bin`, `~/.cargo/bin` and
`~/.npm-global/bin` are not a mount decision at all — they are PATH discovery for agent binaries,
in that order with the npm prefix last (PA-104). The first three are the agents' *official*
install locations, all inside `$HOME` and so already on the documented volume, which is what makes
an agent installed or self-updated from Settings survive a container restart with nothing extra to
mount. `POCKETAGENT_AGENT_INSTALL_PREFIX` (default `~/.npm-global`) is now only the npm-fallback
prefix and where pre-PA-104 installs left copies, which Settings reports and can remove.

**A workspace root must be mounted at the same absolute path it has on the host.** Claude Code
derives a transcript directory name from the cwd (`~/.claude/projects/<encoded-cwd>/`, `/` →
`-`, lossy and never inverted), so a repo mounted at a different path inside a container gets
different encoded directory names and *every existing conversation silently becomes
undiscoverable* — no error, just an empty history. The same applies to the pi and agy stores,
and absolute `cwd` values are persisted in the database itself (session rows,
`webhook_issue_sessions`), so a relocated data volume and a relocated workspace mount can break
each other too.

`.env` (gitignored) is required: `POCKETAGENT_AUTH_TOKEN` (min 24 chars, never
auto-generated) and `POCKETAGENT_WORKSPACE_ROOTS` (no default — unset must never mean the
whole filesystem). The server refuses to start without both. `.env.example` documents every
setting; the README covers deployment, the security model, and known limitations.

**macOS source-checkout support (`process.platform === 'darwin'`, PA-126):** Where behaviour is
Linux-specific, the code branches on `darwin` or refuses explicitly rather than silently
degrading. `POCKETAGENT_TMUX_SESSION_SCOPE_SLICE` (`systemd-run --user --scope`) is refused at
config load, `PATCH /api/settings` and `update_settings` (`tmuxSessionScopeSliceProblem`) on
non-Linux platforms rather than failing when a tmux session spawns. `POCKETAGENT_SHELL` defaults
to `$SHELL`, then `/bin/zsh` on `darwin` and `/bin/bash` on Linux. On macOS, `/tmp` →
`/private/tmp` and `/var` → `/private/var` are symlinks and APFS is case-insensitive
(case-preserving) by default: `fs.realpath` resolves both symlinks and the canonical on-disk
casing (`F_GETPATH`), so containment (`workspaces/index.ts`), `treeRootOf` (`RunQueue`) and
`PlannerWorkspaceRegistry` work on canonicalized paths, while `resolveDataDir` compares paths
case-insensitively on `darwin` before the directories exist on disk.

Default bind is `127.0.0.1`. This grants terminal access as your user, so exposing it is a
deliberate act — prefer Tailscale over `0.0.0.0`.

An inbound webhook inverts the direction of that posture: it requires that a machine you do not
control can open a connection to this process. **The server has no reliable notion of its own
external origin** — the bind is loopback and `Host`/`X-Forwarded-*` are attacker-supplied
claims — so it returns only `Webhook.deliveryPath` and the browser composes the URL, labelling
which origin it used. Nothing claims the URL is reachable from Jira; the first received delivery
is the only evidence, and the UI shows its absence as `never fired` rather than hiding it. The
recommended posture is Jira on the same tailnet; a reverse proxy forwarding only `/api/hooks/*`
is the acceptable second, and **not enforceable by the app** — the server cannot tell a proxied
request from a direct one.
