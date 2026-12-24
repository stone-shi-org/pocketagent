# Agent installation

Detail moved out of `CLAUDE.md`, which holds the short core. "Above" and "below" may refer to a sibling doc.

### On-demand agent installation (PA-68)

What makes the thin image usable: it ships no agent CLIs, so a freshly bound backend can run
nothing until one is installed. `agents/catalog.ts` declares what may be installed,
`agents/install.ts` does it, `routes/agent-install.ts` exposes it, and the whole id-only posture
is the "browser never supplies an executable or argv" invariant — see the invariants list, which
is where the security reasoning lives rather than here.

**Official installers, official locations (PA-104).** PA-68 installed every agent with
`npm install --prefix ~/.npm-global`, and PA-92 then put that prefix *first* in
`resolveExecutable`. On stone-dev01 that produced two independent sets of CLIs: the server ran the
npm copies, a human's login shell (`~/.opencode/bin:~/.local/bin:…`, no `~/.npm-global/bin` at
all) ran the vendors' official installs, the official copies updated themselves and the npm copy
never did — so a Settings "upgrade" reported success and changed nothing a human at the same shell
could see. Three things replaced that, and each is load-bearing:

- **Resolution follows a login shell, not the service's `PATH`.** `executableSearchDirs`
  (`agents/registry.ts`) is the one search order everything uses — sessions, probes, `available`,
  post-install verification: the official directories (`~/.opencode/bin`, `~/.local/bin`,
  `~/.pi/agent/bin`) first, then `PATH` (augmented on `darwin` with `/opt/homebrew/bin` and
  `/usr/local/bin` via `darwinSystemBinDirs` when `PATH` carries `/usr/bin`, so a `launchd`
  service with a minimal system `PATH` still finds Homebrew `tmux`, `git`, and `node`), then
  `~/.cargo/bin`, then the install prefix (`~/.npm-global/bin` plus the configured
  `agentInstallPrefix`) **last**, removed from wherever `PATH` put it. Official-first rather than
  `PATH`-first because a systemd `PATH` carries `/usr/bin`, where stale system-npm copies live
  (`/usr/bin/codex` 0.147.0 beside an official 0.157.0). And because `exec_command`/`bash` spawns
  `$SHELL -lc`, where macOS `/etc/zprofile` (`/usr/libexec/path_helper -s`) and Debian
  `/etc/profile` reorder or overwrite `PATH` after the process starts, `wrapLoginShellCommand`
  re-applies `executableSearchDirs` inside the login shell before running the user command
  (PA-126). Prefix-last is "no `~/.npm-global` copy may shadow the official one" stated as an
  ordering: such a copy runs only when nothing else exists, and is otherwise *reported*.
- **Install and update use the vendor's own path.** `agents/catalog.ts` holds, per agent, the
  official installer's fixed `https://` URL, its interpreter, the arguments that read off the
  script itself (claude's `[stable|latest|VERSION]`, codex's `--release`, opencode's `--version`;
  agy's and pi's take none), and how an update works: `claude update`, `agy update`,
  `pi update --self` on the *resolved official binary*, or re-running the installer for codex and
  opencode, whose installers update in place and whose own update subcommands could not be
  verified to run without a terminal. `update` on an agent with no official copy is a fresh
  official install, never an update of a stray one. The installer runs in its own session
  (`detached`) with no controlling terminal — codex's and pi's installers prompt on `/dev/tty`
  when they can open one, and a server started from a terminal would otherwise hand them one to
  wait on — plus `CODEX_NON_INTERACTIVE=1`, under which codex's installer also declines its own
  offer to `npm uninstall` a conflicting copy. `NPM_CONFIG_PREFIX` is unset for every official
  job (the image sets it, and pi's legacy `npm -g` would land in the old prefix). The installer's
  `PATH` is login-like on purpose (`officialInstallerPath`): the prefix removed (opencode's
  installer no-ops when *any* `opencode` on PATH has the version; pi's refuses to pass a pi it
  does not manage), `~/.local/bin` added (pi links into the first candidate directory on PATH),
  and the vendor directories *not* added — found by running the real installer: with
  `~/.opencode/bin` listed, opencode's installer decided the shell was configured and never wrote
  its PATH line.
- **Verification is the rule, not a log line.** After every job the copy that runs must pass
  `isOfficialInstallPath` — a path fragment matched against the *real* path
  (`/.local/share/claude/versions/`, `/.codex/packages/standalone/`, …), so one rule covers
  `$HOME` and the image's build-time home — or the job **fails** naming the copy that runs
  instead. PA-68 only logged that case as a warning; it fired for pi on 2026-09-23 and nobody saw
  it. `GET /api/agents` reports `resolvedPath`, `officialInstall` and `otherCopies` for catalog
  agents (filesystem reads only, the budget `available` already spends; never for the shell or a
  variant, since this list exposes no command line), and the setup dialog can remove an
  `install-prefix` copy with an argv-only `npm uninstall --prefix=<that prefix>` behind a
  confirmation. Any other copy (`/usr/bin/codex`) is report-only. Nothing is ever deleted
  silently. The container image's own baked-in copy is a third kind, `image` (its real path is
  under `AGENT_IMAGE_HOME`): the image layer is read-only, so the first Update in a container
  necessarily writes a second copy into the mounted `$HOME`, which then runs for the server and
  a login shell alike and survives restarts and image pulls. The baked-in copy is a superseded
  baseline, shown as such — the first cut told test01's operator to "remove it on the host",
  which cannot be done to an image layer. Consequence worth knowing: once `$HOME` holds an
  updated copy, pulling a newer image does not change which copy runs; the agents' own
  self-update is what keeps that copy current.
- **An unwritable official location is refused up front, with the fix named**
  (`homeWritabilityProblem`). Before an official install or update runs, the `$HOME`
  directories its catalog entry declares (`homeDirs`) must be writable by this process — a
  missing one judged by its nearest existing parent — or the request is a 409
  `home_not_writable` naming the directory, its owner and the exact `chown`, persisted to the
  row. The installer's own failure is opaque *and partial* (test01's `claude update` downloaded
  2.1.283, then exited 1 unable to create `~/.local/bin`), and the container entrypoint
  deliberately never chowns a mounted volume, so naming the fix is the only honest move. A
  failed job's persisted error also carries the tail of the command's own output
  (`outputTail`): "exited with code 1, see the log above" is useless once the dialog is closed.

**Pins exist only for image builds** (PA-104). Every agent updates itself, so a Settings pin stops
being true within a day of the first run; Settings installs the vendor's current release, and the
npm registry survives only as a *version-number source* for the "update available" hint (these
vendors publish the same numbers there). `docker/agent-versions.env` pins only agents whose
installer accepts a version, and `agent-install.test.ts` fails in both directions if the file and
the catalog's `imagePinVar` disagree. `agy` is installable now — it was excluded only for having
no npm package — and is disclosed as unpinnable, as is pi. The installer script itself is not
hash-pinned: vendors edit them without notice and they fetch "latest" themselves (verifying the
artifact against a checksum from the same release), so the log and the audit line record the
sha256 of what actually ran instead.

(`~/.opencode/bin` was added to the search list in PA-68: opencode's own installer puts the binary
there and nothing else does, so a host with a perfectly working `opencode` reported it missing.)

What was *not* free is that **installed is not authenticated**. `AgentSetupState` has four values,
not the three the ticket asked for, and the fourth is the interesting one. Each of the five coding
CLIs is probed non-interactively — `claude auth status` answers JSON in ~0.2s, `codex login status`
a line of text in ~0.1s, `opencode auth list --standalone --format json` a JSON array of
authenticated integrations in ~0.2s (PA-159; v1 only printed an ANSI-decorated table),
`pi --offline --list-models` a `provider`/`model` table in ~0.35s when any credential or provider
env var is active and `"No models available"` when none are (PA-160; `pi auth check` requires an
explicit `--provider` or `--model`), and `agy models` (PA-146; `agy` has no `auth`/`login`
subcommand, so its probe runs `agy models`, which exits 0 with `<id>\t<label>` model lines when
signed in, exits 1 in ~0.4s with `"Please sign in"` when signed out, and maps any network error or
unexpected output to `unknown`) — while an unprobed agent or an unrecognised/failed probe output
reports `unknown` as a real answer rather than a gap. Rounding it to `ready`
would recreate exactly the "sees claude ✓, first session fails cryptically" failure the feature
exists to prevent, and rounding it to `signed-out` would nag an operator authenticated through
`ANTHROPIC_API_KEY` (a real third path: opencode reads `HF_TOKEN` the same way) or offline when
`agy models` cannot reach the network, which is also why reading a credential file is the wrong
probe in both directions. `AgentAdapter.authProbe` is therefore *declarative* — argv plus a pure
`interpret` — so the part that actually breaks when a CLI changes its output is a function a unit
test drives with recorded output instead of a real credentialed CLI.

**The probe is cached and never runs on a GET.** `GET /api/agents` recomputes `available`
synchronously on every request and is fetched on mount by six components, so spawning a CLI there
would turn a cheap list into N subprocesses per page load. Results live in `agent_defaults`'s
`last_auth_*` columns beside `last_refresh_*`, refreshed by the existing Settings "Refresh" button
and immediately after an install — so the state half adds **no new routes**, and `deriveSetupState`
is the single place the rule lives, with `available` winning outright (a cached `ready` for a
binary since deleted must read `not-installed`). Deliberately *not* reused: `usage/claude-source.ts`
already makes an authenticated call, but it exists for only three of five agents, conflates a
missing binary with a signed-out one, and `claude -p /usage` is a headless agent invocation that
files a transcript — the whole reason `usage/probe-cwd.ts` exists.

**An install is a job; the SSE stream is only a view of it.** The existing
`streamPlannerEvents` has no heartbeat, no disconnect handling and no abort, which a 30-second
chat turn can afford and a multi-minute install cannot: a phone locking its screen or a proxy
idle timeout would otherwise abort an install halfway through a package tree, or leave it writing
to a dead socket forever. So `AgentInstallService` owns the work, the response subscribes to it,
closing the stream detaches without cancelling, and re-`POST`ing the same id attaches to the
install already in flight and replays its log from `afterSeq` — the same sequence-numbered
`OutputBuffer` a terminal session uses, which already reports its own eviction. This is
`RunExecutor`'s "the drain is the pump, not the sensor" split. `routes/sse.ts` is the one SSE
writer both routes now share; the heartbeat and close handler are opt-in so the planner's stream
keeps its tested behaviour, with `x-accel-buffering: no` the one unconditional change (nginx
buffers proxied responses by default, which defeats SSE for both).

An installer's exit code is necessary but not sufficient, which is the whole verification rule
above; a zero exit into the wrong place is exactly what `docker/Dockerfile`'s own checks exist to
catch, having shipped broken once. `prefixDetectable` now gates only the npm fallback, which no
catalogued agent uses.

Timeouts: the installer is bounded at 10 minutes and one install runs at a time (a second for a
different agent is refused, not queued — `RunQueue` keys on working trees and an install has
none). A subprocess timeout here is *not* a breach of the standing no-decay rule: that rule is
about an approval, which is a decision a human has not made yet, whereas a wedged installer is
nobody's decision and holds the only install slot.

Known limitation: an installer decides where to write its PATH line, not this server. opencode's
writes to `~/.bashrc` for bash, and a stock Ubuntu `.bashrc` returns early for non-interactive
shells, so `bash -lc opencode` misses it while an interactive login finds the same copy the server
runs (the server searches `~/.opencode/bin` regardless). Also: no catalogued agent lets its
official location be chosen, so an agent whose official location is not under `$HOME` would need
a catalog entry of its own shape.

## Invariants

- **The browser never supplies an executable or argv.** Adoption and resume both take their
  `cwd` from the server-validated target. **PA-68 extends this to installing one**, which is the
  sharpest case yet: `POST /api/agents/install` takes an id out of a closed set plus an *action*
  out of another (`install` | `update` | `remove-prefix-copy`, PA-104) and nothing else — never a
  package name, version, registry, URL or path. Both sets live in
  `packages/protocol/src/agent-install.ts` precisely so the request schema is two `z.enum`s, so an
  arbitrary package or URL is refused by *request validation* rather than by a handler check a
  future refactor could drop; `agents/catalog.ts` is the only thing that turns an id into an argv,
  and it is a frozen table with no create/edit route. Worth being exact about what that buys,
  because an enum reads like a safety proof and is not one: since PA-104 an install runs the
  vendor's *official installer script*, which downloads and runs a vendor binary as the server's
  user — arbitrary code execution *by design*, exactly as npm's `postinstall` was before it. The
  id check bounds **which** vendor's code runs, not what it may do. **PA-104 deliberately amends
  "argv-only with no shell anywhere"**: the script *is* a shell program, so the rule is now that
  nothing this server builds is a shell command — the script is fetched from the catalog's fixed
  `https://` URL (the final URL after redirects must be `https:` too, and the body must start
  `#!`), written to a private temp file, its sha256 recorded, and run as
  `[interpreter, file, ...fixedArgs]` with no `-c`, no pipeline and no client value anywhere in
  it. An update runs the *resolved* binary with fixed arguments, and a removal is
  `npm uninstall --prefix=<install prefix>` of a copy the server itself found there — never a
  system npm directory. The real boundary is still the frozen catalog plus a human deliberately
  pressing the button — which is why no unattended trigger and no planner tool can reach
  `AgentInstallService`, and why there is no lazy auto-install on session start (a typo in an
  agent id must never become an installation; the composer offers the setup dialog instead).
  Versions are no longer pinned for Settings installs (every agent updates itself, so a pin
  would lie within a day); `docker/agent-versions.env` pins the image where the installer can.
