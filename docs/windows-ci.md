# Windows CI (PA-276)

This document describes the repository-side Windows CI setup added in PA-276 to prevent Windows regressions (findings A–H in [`docs/windows-phase0-findings.md`](./windows-phase0-findings.md)) from returning.

> [!NOTE]
> The Windows test subset and `test.ps1` were authored without access to a live Windows CI runner. Expect to tune the server test subset on the first real Windows run as any remaining POSIX assumptions surface.

---

## Entry Point: `test.ps1`

[`test.ps1`](../test.ps1) mirrors [`test.sh`](../test.sh) for Windows agents:

```powershell
# Full Windows CI run (install, Windows test subset, build, lint, typecheck)
pwsh -NoProfile -NonInteractive -ExecutionPolicy Bypass -File .\test.ps1

# Reuse warm node_modules (skip pnpm install --frozen-lockfile)
pwsh -NoProfile -File .\test.ps1 -NoInstall

# Experimental: run full vitest.config.ts instead of vitest.windows.config.ts
pwsh -NoProfile -File .\test.ps1 -Full
```

### Deliberate CI invariants (matching `test.sh`)

1. **`--frozen-lockfile` aborts on failure.** A failed install aborts immediately before running tests or builds.
2. **Protocol builds before anything else.** `pnpm protocol` compiles `@pocketagent/protocol` and `@pocketagent/node-kit` before Vitest, `pnpm build`, `pnpm lint`, or `pnpm typecheck`.
3. **Tests run before build/lint/typecheck.** Vitest writes JUnit XML to `test-reports/junit.xml` even when tests fail, so Bamboo's JUnit parser (`test-reports/*.xml`) always finds results instead of reporting "no test results found".
4. **No early abort after `pnpm protocol`.** Failures from Vitest, `pnpm build`, `pnpm lint`, and `pnpm typecheck` are collected and reported together at the end of the run.

---

## Required Windows Build Agent Toolchain

Based on the phase-0 spike ([`docs/windows-phase0-findings.md`](./windows-phase0-findings.md)), configure the Windows Bamboo remote agent with:

| Tool | Recommended Version | Notes |
| --- | --- | --- |
| **OS** | Windows 11 Pro / Windows Server 2022+ (x64) | Enable `core.longpaths` and Windows long paths (`LongPathsEnabled = 1`). |
| **Git for Windows** | 2.40+ | Repo `.gitattributes` enforces `* text=auto eol=lf` (plus explicit LF for `*.patch` and `*.sh`), so `core.autocrlf=true` will not corrupt patches. |
| **Node.js** | 22 LTS (`>=22`) | Matches `package.json` `engines.node`. |
| **pnpm** | `12.3.4` | Enable via `corepack enable` (reads `packageManager` from `package.json`). |
| **PowerShell** | 7+ (`pwsh`) | Required by `test.ps1` and live `render` checks in `apps/server/tests/windows-task.test.ts`. |
| **Python** | 3.12 | Used by `node-gyp` if native prebuilds are unavailable. |
| **VS 2022 Build Tools** | `Microsoft.VisualStudio.Workload.VCTools` + Windows 11 SDK | `node-pty` and `better-sqlite3` normally use Windows prebuilds on Node 22 (zero compilation), but VCTools + Python are required whenever a Node ABI bump or patch triggers a source compile. |
| **Developer Mode (optional)** | Enabled on agent | Allows unprivileged file symlink creation in `apps/server/tests/windows-real.test.ts`; without it, the real NTFS directory junction test still runs and the file-symlink test cleanly skips on `EPERM`. |

### Recommended Windows Defender Exclusions

Exclude these directories on the build agent to reduce install/build latency and avoid transient AV file-lock races during `pnpm install` and SQLite temp-file cleanup:

- Bamboo build working directory (checkout root)
- pnpm content-addressable store (`%LOCALAPPDATA%\pnpm\store`)
- Agent temp directory (`%TEMP%`)

---

## Explicit Windows Test Subset (`vitest.windows.config.ts`)

[`vitest.windows.config.ts`](../vitest.windows.config.ts) defines the explicit Windows test subset and can also be run locally on Linux/macOS or Windows via:

```bash
pnpm test:windows
```

### What is included

- **`web`** (`apps/web/src/**/*.test.{ts,tsx}`): all frontend unit and SSR tests.
- **`extension`** (`apps/extension/src/**/*.test.ts`): all extension unit tests.
- **`hub`** (`apps/hub/tests/**/*.test.ts`): all Hub gateway/proxy/template/fleet tests (the single POSIX Unix-socket `describe` in `code-server-proxy.test.ts` is guarded with `describe.skipIf(process.platform === 'win32')`).
- **`server-windows`** (`WINDOWS_SERVER_TESTS` in `vitest.windows.config.ts`):
  - **Windows & cross-platform regression suites (PA-265..PA-276):** `windows-invariants.test.ts`, `windows-real.test.ts`, `fs-safe.test.ts`, `windows-acl.test.ts`, `windows-task.test.ts`, `windows-console.test.ts`, `path-identity.test.ts`, `process-tree.test.ts`, `shell.test.ts`, `conversations.test.ts`, `host-profile.test.ts`, `browser-service.test.ts`.
  - **Pure unit suites** with no tmux, bash/sh, POSIX modes, or symlink dependencies.
  - **Core HTTP/DB suites** (`health`, `auth`, `admin-restart`, `hub-credentials`, `hub-audit`, `settings-fields`, `device-auth`, `passkeys`, `push-events`, `mcp-*`, `webhooks-bamboo`, `webhooks-forgejo`, etc.).
- **`packages/protocol` and `packages/node-kit`:** neither package currently contains standalone `*.test.ts` files; both are built by `pnpm protocol`, checked by `pnpm typecheck` and `pnpm lint`, and exercised at runtime by the server, hub, and web suites.

### Guarded Platform-Specific Suites

- **Skipped on Windows (`describe.skipIf(process.platform === 'win32')`):**
  - `tmux-backend.test.ts` (`TmuxBackend` and POSIX bash `DirectPtyBackend`)
  - `tmux-restart.test.ts`
  - `adopt.test.ts` (tmux adoption block)
  - `adopt-scope.test.ts` (Linux tmux + `systemd-run`)
  - `systemd-scope.test.ts` (`scopedCommandOrPlain` POSIX `#!/bin/sh` lookup)
  - `macos-launchagent.test.ts` (spawns `bash`)
  - `sessions.test.ts` (`PTY lifecycle` POSIX bash block)
  - `websocket.test.ts` (POSIX bash PTY transport)
  - `fs-safe.test.ts` (real-filesystem POSIX `O_NOFOLLOW` symlink block)
  - `shell.test.ts` (`#!/bin/sh` arg-printer stub test)
  - `apps/hub/tests/code-server-proxy.test.ts` (POSIX Unix domain socket block)
- **Run only on real Windows (`describe.skipIf(process.platform !== 'win32')`):**
  - `apps/server/tests/windows-real.test.ts`:
    - Real `openNoFollow` / `openNoFollowAsync` against an unprivileged NTFS directory junction (and a real file symlink when Developer Mode / `SeCreateSymbolicLinkPrivilege` is enabled).
    - Real `killProcessTree` spawning a parent + grandchild `node.exe` tree and terminating both via real `taskkill.exe /T /F /PID`.
    - Real `PATHEXT` lookup (`findExecutableCandidates` / `resolveExecutable`) with `.cmd` and `.exe` fixtures on a real `PATH` plus built-in `cmd.exe`.
    - Real `canonicalPathKey` / `canonicalizePath` against mixed-case NTFS directories via `fs.realpathSync.native`.

### Growing the Subset

To add another server test file after verifying it on a Windows agent, append its path (e.g. `'tests/my-suite.test.ts'`) to `WINDOWS_SERVER_TESTS` in [`vitest.windows.config.ts`](../vitest.windows.config.ts). `windows-invariants.test.ts` verifies that every entry exists and has no duplicates.

---

## Guard Invariants

Two repo-wide invariants are always included in the Windows subset (and enforced by `windows-invariants.test.ts`):

1. **CRLF / `.gitattributes` guard (`apps/server/tests/windows-invariants.test.ts`):**
   - `.gitattributes` exists, has LF endings, and enforces `* text=auto eol=lf` plus explicit `eol=lf` for `*.patch` and `*.sh`.
   - Every `patches/*.patch`, `*.sh`, `scripts/macos/*`, and `test.ps1` file contains zero CR (`0x0d`) bytes.
2. **No raw `O_NOFOLLOW` outside `apps/server/src/fs-safe.ts`:**
   - Enforced both by the repo-wide Vitest invariant in `apps/server/tests/fs-safe.test.ts` and by the `no-restricted-properties` rule in [`eslint.config.js`](../eslint.config.js).

---

## Bamboo Plan Configuration (`bamboo-specs-windows.yaml`)

The repository already tracks Bamboo YAML Specs v2 in [`bamboo-specs.yaml`](../bamboo-specs.yaml) (`PA-PA`, the Linux Docker build and release plan).

Windows CI is defined in a **separate plan spec**: [`bamboo-specs-windows.yaml`](../bamboo-specs-windows.yaml) (`PA-PAWIN`, `pocketagent-windows-ci`).

Why a separate plan instead of a second stage in `bamboo-specs.yaml`:

- Bamboo YAML Specs v2 has no non-blocking `allow_failure` flag on a stage or job; a failing Windows job inside `PA-PA` would fail Linux builds and block tagged releases.
- A job inside `PA-PA` requiring a Windows agent capability would stall `PA-PA` whenever no Windows agent is online.
- Keeping `PA-PAWIN` separate lets it run automatically on commits (180 s polling) and report JUnit results without gating Linux releases until it is consistently green.

### Agent Capability Setup

1. Install and start a Bamboo remote agent on the Windows machine with the toolchain above.
2. On that agent in Bamboo Administration -> Agents -> Capabilities, add custom capability `pocketagent.windows.agent` (value `true`).
3. Import/create plan `PA-PAWIN` from `bamboo-specs-windows.yaml`.
4. Do not commit webhook URLs or secrets; configure notifications in the Bamboo UI only.
