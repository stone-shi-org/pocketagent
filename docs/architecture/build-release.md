# Build, Docker and release

Detail moved out of `CLAUDE.md`, which holds the short core. "Above" and "below" may refer to a sibling doc.

## Commands

```bash
pnpm install            # compiles node-pty and better-sqlite3 from source
pnpm dev                # API on :8787 + Vite on :5173 (use the Vite URL; /api and /health are proxied)
pnpm build              # protocol -> server -> web, in that order
pnpm start              # production: one process serves API, WebSocket, and the built frontend
pnpm lint               # eslint
pnpm typecheck          # tsc --noEmit across all packages
pnpm test               # vitest run
pnpm generate-token     # writes POCKETAGENT_AUTH_TOKEN into .env (mode 600)
pnpm helper:windows:check  # Windows desktop helper (C#): dotnet build + unit tests, on Linux too; skips without a .NET SDK
pnpm zhihu-bridge:check    # standalone Zhihu Bridge sidecar (services/zhihu-bridge): cached npm ci, vitest (JUnit XML), typecheck

docker/build.sh            # images: thin | claude | all (PA-64) | hub (PA-66)
scripts/build-zhihu-bridge.sh  # content-hashed sidecar build & independent publish (PA-344); skips when :src-<hash12> exists
pnpm demo:docker        # the backend image's whole contract, against a real container
pnpm demo:docker-holder # PA-293: two-container split (runner + server), mid-turn Claude + PTY terminal surviving server recreate + volume holder upgrade
pnpm demo:hub           # PA-66's acceptance criteria: two real backends, a real Hub
pnpm demo:hub-ui        # PA-110: the Hub's own UI and mDNS discovery, in real Chrome
pnpm demo:mcp           # PA-118: /mcp as an external agent sees it, against a scratch server
pnpm demo:attachments-ui  # PA-136/137: PDF/xlsx/md attached in real Chrome, both chat kinds, both viewports, text read
pnpm demo:fleet           # PA-134/169/171: Hub /mcp + Fleet agent + client token + webhook routed to another host — real Chrome
pnpm demo:browser-view    # PA-178: a login handed to a person through the live browser view, phone and desktop — real Chrome + Chromium
pnpm demo:notes-ui        # PA-194: Obsidian-style CodeMirror 6 live preview, wikilink navigation, image paste, desktop + phone — real Chrome
pnpm demo:knowledge-ui    # PA-332 (Epic PA-326): opt-in Knowledge Studio — Vault Settings enable/scaffold/feed-test/cron, Quick Capture blog & arXiv clip, Knowledge Hub 4 tabs (digest checkbox triage -> Ingest, Learning Path, Feeds Scout, Health -> worktree lint diff), Lesson Header Strip & Study dock/sheet mastery update, wiki prerequisite bridge, Hub /h/<id>/... proxy, desktop + phone — real Chrome
pnpm demo:annotations-ui  # PA-282..PA-286: Notes Read + Live/Source annotations, live offset mapping & batch write-back, Ask AI → Annotate, agent create_note_annotation approval, CDP Apple Pencil swipe-to-highlight & diagram/sketch/prose ink, context-aware Fast AI Translate — real Chrome
pnpm demo:notes-capture-ui  # PA-195: phone & desktop quick capture to daily note or inbox, staged photo, push-to-talk, git sync — real Chrome
pnpm demo:notes-hub       # PA-196: two real backends + a real Hub; fleet_search_notes + Hub search UI + killed-host degradation — real Chrome
pnpm demo:transcripts-hub # PA-324/PA-325: two real backends + a real Hub; Hub cross-machine chat search (#/hub/chats), fleet_search_transcripts MCP (full + narrowed tokens), filters, turn jump, killed-host degradation — real Chrome
pnpm demo:page-watch      # PA-215/216: scratch server + fake LLM + stubbed live-stt + local test page + unpacked Chrome extension; pairing, DOM + speech watch, filler drop, single-call streaming, capture teardown — real Chrome
pnpm demo:passkeys-ui     # PA-225: WebAuthn passkeys via Chrome virtual authenticator on backend & Hub, phone & desktop viewports, plain-HTTP notice
pnpm demo:device-auth-ui  # PA-224: device approval ("sign in with another device") & active session revocation over plain HTTP on backend & Hub, phone & desktop viewports
pnpm demo:code-server-ui  # PA-228/PA-238: /code/ & Hub /h/<id>/code/ SSO reverse proxy against Unix-socket fake code-server over plain HTTP LAN and HTTPS reverse proxy, desktop & phone, revocation/removal teardown
pnpm demo:autocomplete-ui  # PA-242..PA-247: server-side prompt history migration, cross-device sync, inline ghost-text completion (zero network requests while typing when unset), frecency ranking, n-gram next-word predictor, mid-word vocabulary completion, 500-entry benchmark, model continuation via /api/complete + Autocomplete model, Request type (Auto probe / Plain / Chat) & Context (Basic / Rich) settings card, nonce-fenced rich context prompt order, async metrics counters & 7-day table + JSONL event log download/clear + opt-in log-text switch, Ctrl+Right/Tab/Ctrl+Z/Esc, phone Use button, picker delete, Settings clear — real Chrome
pnpm demo:build-watch     # PA-260..PA-262 (Epic PA-257): two scratch backends + Hub + stub Bamboo & Forgejo + local bare git remotes (incl. sshHost iqb) + RFC 8291 push receiver; Settings CI test, scripted agent pushes -> Bamboo queued/running/failed & passed + Forgejo running/passed & failed in Hub Live Panel, LIVE dock ▼ badge, #/hub/agents Builds card, PA-262 "Send failure to agent" (Bamboo + Forgejo log endpoints -> fenced user message in pushing chat), phone sheet, deep-link open, offline host degradation — real Chrome
pnpm demo:session-holder  # PA-290 (Epic PA-287): real pa-holder + scratch backend; held Claude session header badge & tooltip, server restart mid-turn (same PID, replay), SIGKILL mid-approval (re-raised approval card -> Allow -> write on disk), setting OFF -> direct badge & tooltip, explicit Stop kills via holder — real Chrome

scripts/macos/pocketagent-launchagent.sh install [--keep-awake]  # macOS: per-user LaunchAgent (GUI session, your $HOME), not a LaunchDaemon; also status|logs|restart|uninstall|render
scripts\windows\pocketagent-task.ps1 install [-KeepAwake] [-WithToConsole]  # Windows: per-user interactive logon task + supervisor loop (conhost --headless, exit-75 restart), not a service; also status|logs|restart|uninstall|render|install-to-console|to-console

pnpm version:set 1.2.3  # the repo's semver, written to all six package.json files (PA-65, PA-66)
./test.sh               # CI: install --frozen-lockfile, vitest (JUnit XML), lint, typecheck
./build.sh -p           # CI: build every image target; publish only from a release tag
```

**Docker is the deployment mechanism; `git pull && pnpm build` is the dev path** (PA-64).
`docker/Dockerfile` is multi-stage and `docker/build.sh` is the entry point rather than a bare
`docker build`, because it is what reads `docker/agent-versions.env` (one file pins the agent
CLI versions for this repo and for CI) and what stamps `POCKETAGENT_BUILD_VERSION` into *both*
the server and the web bundle — `apps/web/vite.config.ts` cannot fall back to `git rev-parse`
inside a build context that correctly excludes `.git`. Three things about the image are
load-bearing and easy to undo by accident:

- **The runtime image preserves the repo layout under `/app`.** `REPO_ROOT` is
  `resolve(dirname(import.meta.url), '../../../..')`, so `dist/config/` has to sit four levels
  below the root. `pnpm deploy`'s flattened output silently re-points `REPO_ROOT` at `/`,
  taking `.env` loading, the `webDistPath` default and the data-dir default with it.
- **`/etc/profile.d/10-pocketagent-path.sh` is not redundant with `ENV PATH`.** Debian's
  `/etc/profile` overwrites `PATH` unconditionally, and `exec_command` runs `$SHELL -lc`, so
  without it an agent installed into `$HOME` is invisible to exactly the surface most likely to
  look for it. Its order is `agents/registry.ts`'s search order — official agent directories,
  system `PATH`, `~/.cargo/bin`, the npm prefix last (PA-104) — and `agent-install.test.ts`
  fails if `ENV PATH`, the two login-shell snippets and the resolver disagree.
  `docker-smoke.mjs` asserts the login-shell `PATH`.
- **A baked-in agent CLI is an official install under `/opt/pocketagent-agents`, linked into
  `/usr/local/bin` — never anything under `$HOME`** (PA-104). The `claude`/`all` targets run each
  vendor's *official* installer (the same one Settings runs), and every official location is under
  `$HOME`, which is a *mount point* at run time — an install there is hidden by the volume on
  first run, which is how the old npm version of this stage shipped broken once. So each
  installer runs with a build-time `HOME=/opt/pocketagent-agents` (`AGENT_IMAGE_HOME`), keeping
  the official layout under a different home, and its launcher is linked into `/usr/local/bin`.
  Each block ends with checks that fail the build — `test -x`, the `readlink -f` target inside
  the official layout, the pinned version — because `claude --version` passes wherever the
  binary landed. A run-time update writes into the *real* `$HOME`, whose official directories
  precede `/usr/local/bin` for the server and a login shell alike, so both move to it together.
  **Every command in those stages runs under the build-time `HOME`, `--version` checks included,
  and each stage fails the build if anything under `/home/pocketagent` is not the app user's.**
  Docker copies an image directory into an *empty named volume* on first mount, so a root-owned
  file there lands in the operator's home volume: the first cut of the `all` stage ran
  `opencode --version`/`codex --version` as root with the image's `HOME`, shipped root-owned
  `~/.local`, `~/.config`, `~/.codex` and `~/.cache`, and `claude update` from Settings then
  failed on a brand-new test01 deployment. `docker-smoke.mjs` checks every locally built tag.
- **The `all` image carries a headless browser, `playwright-cli`, and it follows the same rules.**
  Microsoft's `@playwright/cli` (pinned as `PLAYWRIGHT_CLI_VERSION` in `docker/agent-versions.env`,
  the one non-agent pin, which `agent-install.test.ts` names explicitly) plus the Chromium revision
  its *bundled* playwright-core expects, installed by that copy in the same layer, under
  `PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers` (outside `$HOME`). About 760 MB uncompressed, so it is
  not in `runtime` or `claude`. Found by running it: it needs full Chromium (`--no-shell`) and
  `PLAYWRIGHT_MCP_BROWSER=chromium` or it looks for Google Chrome; it blocks `file://` unless
  `PLAYWRIGHT_MCP_ALLOW_UNRESTRICTED_FILE_ACCESS=true` (which grants nothing to callers that already
  have a shell); and without `NO_UPDATE_NOTIFIER=1` every run checks npm and caches the answer in
  `~/.cache` — the first cut ran `--version` as root and leaked that file into `/home/pocketagent`,
  which the layer's own ownership check caught. The build renders a page as the app user;
  `docker-smoke.mjs` renders one again with `$HOME` mounted. There is no browser *tool*: agents use
  the CLI from `bash`, and a Pocket Agent's base prompt mentions it only when `resolveExecutable`
  finds it. The `all` stage also installs `libreoffice-calc` (`--no-install-recommends`) and
  `python3-openpyxl` (PA-140) so `sheet_check` and `sheet_edit` can recalculate formula caches
  headlessly (`soffice --headless --convert-to xlsx` with an isolated `-env:UserInstallation=file://…`
  profile) and agents can build brand-new `.xlsx` files from scratch when needed; both are checked
  at image build time and by `docker-smoke.mjs`. It also installs `poppler-utils` so `pdftotext` is
  the shell's PDF text extractor (outside a document workspace `read_file` refuses a PDF as binary,
  and `libreoffice-calc` has no PDF import filter); a Pocket Agent's base prompt names it only when
  it resolves on `PATH`, like `playwright-cli`.
- **Every image tag ships `pa-holder` and `pa-holder-runner`, in the `runtime` stage (PA-293).**
  A dedicated `holder-build` stage (`rust:alpine`) compiles the static musl `pa-holder` binary
  into `/usr/local/bin/pa-holder`, alongside `/usr/local/bin/pa-holder-runner` (`docker/pa-holder-runner.sh`)
  and an empty `0700` `/run/pocketagent` socket directory. Both single-container (`docker/compose.yaml`)
  and two-container (`docker/compose.holder.yaml`) deployments use the exact same `pocketagent-server`
  image — no new image or CI target. In `compose.holder.yaml`, `runner` runs `pa-holder-runner`
  (picking the newest valid `pa-holder-*` in `/run/pocketagent/bin/` with regular-file, owner-UID,
  non-group/world-writable, and `--self-test` checks, else `/usr/local/bin/pa-holder`, passing
  `--image-version "$POCKETAGENT_BUILD_VERSION"`) and owns the published port; `server` uses
  `network_mode: "service:runner"`, shares `$HOME`, workspace roots, and `/run/pocketagent`, and
  sets `POCKETAGENT_HOLDER_SOCKET=/run/pocketagent/holder.sock`. `docker-entrypoint.sh` checks
  writability of the holder socket directory with the same no-chown / exit-78 rule when
  `POCKETAGENT_HOLDER_SOCKET` is set. `docker-smoke.mjs` verifies the runner shim and socket
  permissions; `pnpm demo:docker-holder` verifies the full two-container upgrade flow.
- **Every image tag ships `ripgrep` and `fd-find`, in the `runtime` stage.** `grep_files` and
  `find_files` prefer them and fall back to grep/find, and before this every container ran the
  fallback: the less exercised engine, where the PA-188 review rounds kept finding false zeros
  and dropped dotfiles. Ubuntu names the fd binary `fdfind`; the tools resolve either name, and
  the stage links `/usr/local/bin/fd` for a person or agent typing `fd`. The stage runs both
  `--version` checks, and `docker-smoke.mjs` checks both resolve from a login shell.

The entrypoint's own rule: **it never chowns a mounted volume.** It remaps the `pocketagent`
account to `PUID`/`PGID` (so `git` can match the owner of a bind-mounted repo — a uid mismatch
is not just untidy ownership, it makes git refuse the repository), chowns only paths still
part of the image, and otherwise exits 78 naming the `chown` to run on the host. Two defaults
differ from a bare-metal install and are disclosed in the README rather than quietly assumed:
`HOST=0.0.0.0` (loopback in a namespace means unreachable, so the deliberate act moves to
publishing the port) and `NODE_ENV=production`, which makes the auth cookie `Secure` and so
breaks login over plain HTTP until `POCKETAGENT_COOKIE_SECURE=false`.

**A release is a tag, and the tag is the only thing that publishes** (PA-65). The root
`package.json` `version` is the repo's semver and the single source for `/health`, the web
bundle's `__APP_VERSION__` and the image tags; the other five `package.json` files are kept
identical by `pnpm version:set` and a test fails if they drift — numbers allowed to
disagree would mean "the repo's version" depended on which file you opened, which is the
ambiguity the old hardcoded `VERSION = '0.1.0'` created. It also matters across *components*
since PA-66: a Hub and a backend cut from one release report the same string, which is what
lets the version-drift check compare them without knowing which is which. `./build.sh` publishes only when HEAD
carries a tag parsing as `1.2.3` (no `v`), and refuses when that tag disagrees with the
committed version: one of the two is wrong, and guessing publishes an image whose `/health`
contradicts its own tag. A commit with no release tag still builds every target — a broken
Dockerfile should fail on the commit that broke it — and pushes nothing, which is what lets
`:latest` mean "the most recent release" rather than "whatever built last night". **A
prerelease moves nothing**: `1.2.3-rc.1` publishes its own exact tags and never `:1.2` or
`:latest`, because those two are what an operator gets when they have *not* pinned. The tag
matrix lives in `scripts/release-tags.mjs` rather than in bash, because the prerelease rule is
a decision and a decision deserves a test.

Everything CI does is `./test.sh` then `./build.sh -p`, both runnable locally: the Bamboo job
is a checkout, one script task and a JUnit parser, which is the shape every other plan on that
server has, and it keeps the logic in the repo where it can be diffed. Two details are
load-bearing rather than stylistic. `test.sh` runs vitest **first** and collects failures
instead of aborting, because the parser globs `test-reports/*.xml` and a run that died in
`lint` would report "no test results found" instead of naming anything. And the plan's
creation is **manual** — this Bamboo has no plan-creation REST endpoint — so `bamboo-specs.yaml`
is the reviewable definition plus the one-time UI steps, and the webhook URL in it is
deliberately blank: `POST /api/hooks/:slug` is the only unauthenticated route here, so a
committed slug is a published endpoint. `docker/build.sh` has a fourth target, `hub`, which builds
`apps/hub` into a *separate image name* (`pocketagent-hub`) rather than a suffixed tag of
the server's: `pocketagent-server:1.2.3-hub` would be actively misleading to anyone who
pulled it. `scripts/release-tags.mjs` owns that table, so the tag matrix and the build
driver cannot disagree about which image a target publishes.

**`packages/protocol` must be built before anything else works.** It is consumed as
compiled output, not source, so `lint`, `typecheck`, and `test` each run `pnpm protocol`
first — which since PA-66 also builds `packages/node-kit`, the Node-only sibling holding the
security primitives `apps/server` and `apps/hub` share. When editing protocol types, run `pnpm protocol` (or a full `pnpm build`) before you
trust a typecheck in `apps/server` or `apps/web`.

## Zhihu Bridge sidecar CI & independent publish (PA-344)

`services/zhihu-bridge` is a self-contained Docker sidecar (PA-343) kept strictly isolated from
PocketAgent's pnpm workspace, `scripts/set-version.mjs` (`VERSIONED_PACKAGES`), root ESLint
(`eslint.config.js`), root Vitest (`vitest.config.ts`), and the root Docker build context
(`.dockerignore`).

- **Test hook (`scripts/zhihu-bridge-check.sh`, wired into `./test.sh`):** computes the sidecar
  content hash via `scripts/zhihu-bridge-hash.mjs`, runs `npm ci --include=dev --no-audit --no-fund`
  cached by `package-lock.json` SHA-256 + `node -v` (`services/zhihu-bridge/node_modules/.pa-lockfile-hash`,
  skipped with `--no-install`), runs `vitest` first emitting `test-reports/zhihu-bridge-junit.xml`
  (picked up by Bamboo's `test-reports/*.xml` JUnit parser), and then runs `npm run typecheck`.
- **Content-hashed change detection (`scripts/zhihu-bridge-hash.mjs`, `scripts/build-zhihu-bridge.sh`):**
  computes a deterministic SHA-256 over sorted POSIX relative paths and file bytes under
  `services/zhihu-bridge/**` (excluding `node_modules/`, `dist/`, `data/`, and `.env*`), forming
  the immutable tag `src-<hash12>` on
  `${PA_REGISTRY:-registry.shifamily.com/homestack}/pocketagent-zhihu-bridge`.
  - **Registry fast-path skip & rollback-safe `:latest` retag:** unless `--force` is passed,
    `build-zhihu-bridge.sh` runs `docker manifest inspect <image>:src-<hash12>` before building.
    - On non-push runs, if `:src-<hash12>` exists in the registry, it logs
      `zhihu-bridge unchanged (src-<hash12>); skipping build & push.` and exits 0 immediately
      with **zero Docker builds and zero pushes**.
    - On `--push` runs, when `:src-<hash12>` already exists, it compares the manifest digests of
      `:src-<hash12>` and `:latest` via `docker buildx imagetools inspect` (with
      `docker manifest inspect -v` fallback). If both digests match, it takes the same pure fast
      skip (exit 0, zero build, zero retag, zero push). If `:latest` points to a different digest
      (for example after publishing A, then B, then reverting to A) or is missing, it retags
      `:latest` to the existing `:src-<hash12>` manifest via `docker buildx imagetools create`
      **without rebuilding**, writes the digest to `zhihu-bridge-digest.txt`, and appends to
      `release-digests.txt` when present. With `--dry-run`, it reports the planned retag and exits
      without executing it.
  - **Local hash marker cache:** for local non-push runs with no registry configured (`-r ""` or
    `PA_REGISTRY=""`), it checks and writes `${HOME}/.cache/pocketagent-zhihu-bridge/.built` so
    repeated local builds skip unchanged sources too.
- **Independent publish in Bamboo (`bamboo-specs.yaml`):** unlike `./build.sh -p` (which requires
  a PocketAgent semver git tag on `HEAD`), `./scripts/build-zhihu-bridge.sh --push` publishes
  `:src-<hash12>` and `:latest` (or retags `:latest` on rollback) whenever `services/zhihu-bridge/**`
  changes on `master` (or a tagged commit) without cutting a PocketAgent release. Non-default plan
  branches invoke `./scripts/build-zhihu-bridge.sh` without `--push` so Dockerfile edits are
  verified locally without publishing. Pushing uses the `pocketagent-builder` `docker-container`
  buildx builder (matching `docker/build.sh`'s split-horizon DNS handling), writes the pushed or
  retagged digest from `--metadata-file` to `zhihu-bridge-digest.txt` (declared as an optional
  job-level Bamboo artifact with `required: false`), and appends the digest lines to
  `release-digests.txt` when present.
  - **Note on untagged `master` builds (`build.sh -p` pre-existing limitation):** `./build.sh -p`
    exits 1 when `HEAD` carries no release tag (PA-65). Because `./scripts/build-zhihu-bridge.sh --push`
    runs *before* `./build.sh -p` in `bamboo-specs.yaml`, any sidecar publish or `:latest` rollback
    retag and its `zhihu-bridge-digest.txt` file already complete before `./build.sh -p` runs, and
    Bamboo collects job-level `artifacts:` even when a later step fails; however, the script task
    itself still exits non-zero on untagged commits (and non-final tasks listed after it, such as
    `test-parser`, do not execute on that exit) unless the Bamboo plan invokes `./build.sh` without
    `-p` for untagged builds.

### Manual commands

```bash
pnpm zhihu-bridge:check                                   # cached npm ci + vitest (JUnit XML) + typecheck
./scripts/build-zhihu-bridge.sh --dry-run                 # check registry skip status and print planned tags
./scripts/build-zhihu-bridge.sh --dry-run --push          # same, planning a push of :src-<hash12> + :latest
./scripts/build-zhihu-bridge.sh -r ""                     # local-only build using ~/.cache/pocketagent-zhihu-bridge/.built
./scripts/build-zhihu-bridge.sh --force --push            # bypass skip check and force rebuild + publish
PA_PLATFORM=linux/amd64 ./scripts/build-zhihu-bridge.sh -r registry.example.com/ns --push
```

## Android APK build in Bamboo

`apps/android/` stays outside the pnpm workspace (no `package.json`), `./test.sh`, and server/hub Docker contexts (excluded in `.dockerignore`). Bamboo builds Android Phone + Wear OS APKs on the existing Linux Docker agent (`system.docker.executable`) via two files:

- **`docker/Dockerfile.android-builder`:** `eclipse-temurin:21-jdk-noble` with pinned Android `cmdline-tools` 24.0 (`17093898`, SHA-1 verified), `platform-tools`, `platforms;android-37.0`, and `build-tools;36.0.0` + `build-tools;37.0.0` (matching `homesrv`). Built with zero build context (`docker build -t ... - < docker/Dockerfile.android-builder`).
- **`scripts/build-android.sh`:** Docker-outside-of-Docker-safe wrapper matching `scripts/build-holder.sh` (`tar | docker cp` in, named volume `pocketagent-android-gradle-cache` for Gradle, `docker cp` out).
  - **Content-hashed reuse:** hashes `apps/android/**` (excluding `build/`, `.gradle/`, `.kotlin/`, and secret files) plus `docker/Dockerfile.android-builder` into `${HOME}/.cache/pocketagent-android/<key>/`. Implicit `bamboo_buildNumber` is excluded from the cache key so unrelated commits skip Gradle in under a second while still advancing `versionCode` whenever Android sources change (or on `--force` / `--version-code`).
  - **Modes (`--mode auto|debug|release|unsigned`):** `auto` (default) builds signed release APKs via `apps/android/scripts/build-release.sh` when `POCKETAGENT_KEYSTORE_PATH` (or `POCKETAGENT_KEYSTORE_BASE64` / Bamboo `bamboo_POCKETAGENT_KEYSTORE_BASE64_SECRET`) plus `POCKETAGENT_KEYSTORE_PASSWORD` and `POCKETAGENT_KEY_ALIAS` are provided; otherwise it builds directly installable debug APKs. Signing secrets are delivered strictly via a `0600` `--env-file` (and `docker cp` for the keystore, deleted on exit) — never in CLI argv or image layers.
  - **Outputs:** `android-artifacts/pocketagent-<ver>-<code>-<mode>.apk`, `pocketagent-wear-<ver>-<code>-<mode>.apk`, `SHA256SUMS.txt`, and `test-reports/android-{core,app}-TEST-*.xml` (extracted even on test failure so Bamboo's JUnit parser reports the failing tests).
- **Bamboo plans:** wired into `bamboo-specs.yaml` (`./scripts/build-android.sh` + `android-artifacts` artifact) and also provided as a standalone non-blocking spec `bamboo-specs-android.yaml` (`PA-PAAND`, mirroring `bamboo-specs-windows.yaml`). Because this Bamboo server has no plan-creation REST endpoint and `PA-PD` is UI-managed, adding the script call + artifact definition in `PA-PD` (or creating `PA-PAAND`) is a one-time Bamboo UI step.
