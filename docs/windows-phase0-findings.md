# Windows native backend: phase-0 spike findings

Date: 2026-12-11. Commit under test: `d746bd0` (unmodified, from a git bundle).

## Environment

| | |
|---|---|
| VM | `win11-spike` on homesrv (KVM/libvirt), dataset `ssd02a/vmssd02` |
| OS | Windows 11 Pro 25H2, build 26200, unactivated (generic install key) |
| Hardware | 6 vCPU (1 socket × 6 cores), 12 GB, 100 GB virtio disk, UEFI Secure Boot, swtpm TPM 2.0 |
| Network | Bridged on `br0`, 10.100.101.51 |
| Toolchain | Git 2.56.1, Node 22.24.0, pnpm 12.3.4 (corepack), pwsh 7.7.1, Python 3.12.10, VS 2022 Build Tools (VCTools) |
| Agents | Claude Code 2.1.345 (official installer, `~\.local\bin\claude.exe`; the installer does not add it to PATH), signed in with `CLAUDE_CODE_OAUTH_TOKEN` |
| Access | OpenSSH key-only for `pa`; console via `virsh screenshot`; QEMU guest agent |
| Snapshots | `@clean` (OS + SSH), `@tooling` (toolchain), `@built` (repo built, 6-core topology) |

The VM is provisioned unattended: `autounattend.xml` + `pa-setup.ps1` on a
setup ISO (local admin with auto-logon, Developer Mode, long paths, OpenSSH,
virtio drivers, guest agent). Scripts are in `.pocketagent/win11-spike/` (not
committed). The account password is in `/data/vmssd02/win11-spike/credentials.txt`.

Two VM gotchas worth keeping:
- **Windows 11 client uses at most 2 CPU sockets.** libvirt's default topology
  is N one-core sockets, so a 6-vCPU guest saw 2 processors until the topology
  was set to 1 socket × 6 cores.
- **Watch the desktop through the hypervisor console, not RDP.** An RDP
  disconnect locks the session; screenshots and input then go nowhere.

## Results

| # | Check | Result | Evidence |
|---|---|---|---|
| 1 | `pnpm install && pnpm build` | **Pass, after a repo fix** | Fails out of the box (finding A). With LF checkout: install compiles nothing (node-pty and better-sqlite3 use Windows prebuilds; node-pty ships `conpty.dll`/`OpenConsole.exe`), build 92 s. |
| 2 | Server boots unmodified | **Pass** | Boots, listens on 0.0.0.0, `/health` reachable from the LAN, login works, data root `C:\pa-data`. |
| 3 | `resolveExecutable('claude')` | **Fail** | `claude.exe` in `~\.local\bin` (an official dir) reports `not-installed`; capability card lists **no** executables although git/node/python are on PATH (finding B). |
| 4 | Structured Claude session + approval | **Pass** (with `claudeBin` set to the `.exe`, finding B) | Agent SDK spawns `claude.exe`; a Bash turn completes; approval **deny** → "user declined", no file written; **allow** → file written; resume with `resumeAgentSessionId` continues the same conversation (recalled the earlier answer). Stopping leaves no `claude.exe` behind. A read-only `git log` ran without a prompt — Claude Code's own read-only auto-allow, same as on Linux. Claude's Bash tool runs through Git Bash. Auth by `CLAUDE_CODE_OAUTH_TOKEN` (`claude setup-token`) in the user environment. |
| 5 | Transcript discovery | **Fail** | Claude writes `~\.claude\projects\C--src-pocketagent`; server encodes `C:\src\pocketagent` unchanged; `/api/conversations` returns `[]` and a finished session's history has 0 events, with real conversations on disk (finding C). |
| 6 | Terminal session (pwsh) | **Pass, after config** | Prompt, input, resize to 132×40, Ctrl+C via PTY, `SIGINT` frame all work over `/api/ws`. Fails out of the box (finding D). |
| 7 | Stop kills the process tree | **Fail** | `DELETE /api/sessions/:id` → 200, but the shell and its child keep running and the session stays `running` (finding E). |
| 8 | Containment | **Pass** | Junctions and dir symlinks escaping a root are caught after `realpath`; drive-letter and case differences are handled by `path.win32.relative`; UNC/`\\?\` forms fail closed. Caveats in finding F. |
| 9 | `O_NOFOLLOW`, file modes | **Fail** | `fs.constants.O_NOFOLLOW` is `undefined`; opening a symlink with it reads the target. `mode: 0o600` files inherit ACLs: Authenticated Users get Modify (finding G). |
| 10 | git: `hooksPath=/dev/null`, long-path worktrees | **Pass** | Git for Windows maps `/dev/null`; a failing pre-commit hook is skipped with the override and blocks without it. 120-char worktree names work with `core.longpaths`. git prints `C:/` forward-slash paths. |
| 11 | Hub bind, WS splice, push relay | Not run | Needs a decision about binding to the real Hub. |
| 12 | Live browser view (Chrome for Testing) | **Fail** | Playwright installs `%LOCALAPPDATA%\ms-playwright\chromium-1247\chrome-win64\chrome.exe`; server reports no Chromium (finding H). |
| 13 | Supervisor + exit-75 restart | **Pass, with a wrapper** | Task Scheduler never restarts a task that exits non-zero (measured: exit 75, no retry in 3 min). A logon task running a pwsh loop works: `POST /api/admin/restart` → exit 75 → back in ~4 s, still in the interactive session (session 1). |
| 14 | Defender cost | **Minor** | Warm store: install 11 s → 8 s, build 88 s → 77 s with the repo and pnpm store excluded. Cold first install: 146 s (mostly download). |
| 15 | Screen capture by context | **Pass, with constraints** | From the logged-in session (session 1, via a logon/on-demand task): real 1280×800 GDI capture matching the hypervisor's screenshot. From SSH (session 0): fake 1024×768 screen, no input desktop, `CopyFromScreen` → "handle is invalid". While locked or while a UAC prompt is up: the input desktop is the secure desktop and capture fails the same way; the server keeps serving. After an RDP session is **disconnected** (window closed): session `Disc`, console shows the sign-in screen, no input desktop, capture fails, metrics report the RDP client's 2800×1790. `tscon <id> /dest:console` run as SYSTEM (a scheduled task; no password) returns the session to the console and capture works again. |
| 16 | `SendInput` + DPI | **Pass, if DPI-aware** | Click into Notepad + Unicode typing land (read back via UIA, visible on the console) at 100% and 150%. A DPI-**unaware** process at 150% sees an 853×533 screen and its capture is the **top-left 853×533 of the real screen, cropped, not scaled** (finding J). |
| 17 | UAC, UIPI | **Blocked, as intended** | An unelevated helper cannot see the consent prompt (capture fails) or click it (`SendInput` → 0, error 5). Input to an elevated window is dropped **silently**: `SendInput` reports success, nothing arrives, the cursor does not move (finding K). |
| 18 | UI Automation | **Pass** | Native apps expose rich trees: File Explorer 131 elements (61 invokable), Notepad 43 (Document with TextPattern — used to read typed text back), taskbar buttons named. Full walk of every top-level window ≈ 0.7 s. |
| 19 | Capture → click → capture | **Pass** | 20 rounds: capture ≈ 63 ms, click ≈ 4 ms, round trip avg 130 ms / max 194 ms (1280×800, GDI, 6 vCPU). The model, not the loop, will set the pace. |

## Findings

**A. CRLF breaks `pnpm install`.** Git for Windows defaults to
`core.autocrlf=true` and the repo has no `.gitattributes`, so
`patches/*.patch` check out with CRLF and pnpm refuses them
(`ERR_PNPM_INVALID_PATCH … invalid char in unquoted filename`). Fix: a
`.gitattributes` with `* text=auto eol=lf` (shell scripts need LF too).

**B. Executable lookup ignores PATHEXT.** `findExecutableCandidates`
(`agents/registry.ts`) joins `dir + name` and checks `X_OK`, which on Windows
only proves existence, so a bare `claude` never matches `claude.exe`.
Every agent reads as not installed and `NOTABLE_EXECUTABLES` probing finds
nothing. Fix: on win32 try each `PATHEXT` extension; prefer `.exe` over
`.cmd`, because a `.cmd` shim needs `cmd.exe /c` to spawn.

**C. Claude transcript folder encoding differs on Windows.**
`encodeProjectDir` (`conversations/index.ts`) replaces `/` and `.`; Claude
Code on Windows also replaces `\` and `:` (`C:\src\pocketagent` →
`C--src-pocketagent`). The rule "the encoding is lossy and never inverted"
still holds; the forward rule needs the Windows character set.

**D. Default shell and its flag.** `shell` is a seed-once database setting
taken from `$SHELL` at first boot. A server first started from an OpenSSH
session inherits `SHELL=…\WindowsPowerShell\v1.0\powershell.exe` (OpenSSH
sets it), and the shell adapter always passes `-i`, which Windows PowerShell
5.1 rejects (`-i` is `-InputFormat` there; exit `-196608` = `0xFFFD0000`) — so
every terminal session died in ~1.5 s. pwsh 7 accepts `-i`. Fix: on win32
default to `pwsh.exe`, then `powershell.exe`, ignore `$SHELL`, and pass `-i`
only to POSIX shells (`-NoLogo` for PowerShell).

**E. Stopping a terminal session is a no-op.** node-pty's Windows `kill()`
throws `Signals not supported on windows.` whenever a signal is passed;
`DirectProcessHandle.kill` (`backends/direct.ts`) always passes one and
swallows the error as "already gone". Fix: on win32 call `proc.kill()` with no
argument, and kill the tree (`taskkill /T /F /PID` or a Job Object), since
`process.kill(-pid)` (used in `agents/install.ts`, `planner/tools.ts`,
`browser/chromium.ts`) throws `ESRCH` and the `child.kill()` fallbacks kill
only the direct child.

**F. Path identity caveats.** Containment decisions are right, but strings
used as identity are not canonical: `fs.realpathSync` keeps the caller's
case (`C:\PA-TEST\FS\WS` stays upper case; `realpathSync.native` returns the
on-disk case) and git emits `C:/…`. Anything keying a `Map`/`Set`/SQL row on
a path (`treeRootOf`/`RunQueue`, workspace rows) needs a win32 normalizer
(native realpath, backslashes, consistent drive-letter case). Filename
sanitizers should also refuse `:` (NTFS alternate data streams:
`a.txt:hidden` is writable), reserved device names (`CON`, `NUL`…), and
trailing dots/spaces (`b.txt.` is created as a distinct, hard-to-delete file).

**G. Symlink and permission protections silently vanish.** About 30 call
sites OR in `fs.constants.O_NOFOLLOW`; on Windows it is `undefined`, so
`flags | undefined === flags` — no crash and no protection (measured: a
symlink to a file outside the root opened and read). `O_EXCL` still refuses
to create over an existing link. Fix: on win32, `lstat` before open and
compare the opened handle's `fstat` (ino/dev) with the `lstat`. Separately,
`mode: 0o600`/`0o700` reports `666` and the file inherits the parent ACL —
under `C:\pa-data` that is Authenticated Users: Modify. Fix: put the data
root under `%LOCALAPPDATA%` (user-only ACL) or set an explicit ACL.

**H. Chromium discovery has no Windows layout.** `findChromiumExecutable`
(`browser/chromium.ts`) knows the macOS and Linux roots and layouts only.
Fix: add root `%LOCALAPPDATA%\ms-playwright` and layout
`chrome-win64\chrome.exe`. Stopping already uses `Browser.close` first; its
SIGKILL fallback uses `process.kill(-pid)` (finding E).

**I. Supervisor.** Task Scheduler is the right place (a service runs in
session 0, which cannot see the desktop), but its restart-on-failure does not
look at exit codes. The deliverable is a logon task plus a small loop
(`pa-supervise.ps1`): exit 75 or a crash restarts after 5 s, exit 0 stays
stopped. This mirrors the macOS LaunchAgent.

**J. Desktop helpers must be per-monitor DPI aware (v2).** At 150% an
unaware process is handed virtualized 853×533 metrics, and `CopyFromScreen`
returns only the top-left 853×533 physical pixels — a third of the screen is
silently missing and click coordinates are off by 1.5×. Declare
`PerMonitorV2` (manifest or `SetProcessDpiAwarenessContext(-4)`); then
screenshot pixels, UIA rectangles and `SendInput` absolute coordinates all
share physical pixels (verified at 150%).

**K. Integrity boundaries fail silently.** Input aimed at an elevated window
is dropped by UIPI while `SendInput` returns success. A desktop helper must
check the target's integrity level (or diff the screen after acting) and
report "can't control an elevated window" instead of believing it acted. The
UAC prompt itself is unreachable by design — the right behaviour; a person
answers it.

**L. Desktop session lifecycle.** Computer use needs a live, unlocked,
logged-in console session: auto-logon applies only at boot (after a sign-out
Windows waits at the password screen and the logon task does not run), and a
lock or a disconnected RDP session hides the desktop from capture. After
someone uses RDP, the session has to be moved back with
`tscon <id> /dest:console` run as SYSTEM (no password) — worth shipping as a
one-click action on such a host. Console programs started by a task open
a visible Windows Terminal window unless launched through
`conhost.exe --headless`; the PocketAgent supervisor should be launched that
way too (`-WindowStyle Hidden` still leaves a Terminal entry on the taskbar).
Node's `detached: true` spawns on Windows also open a new console window
unless `windowsHide: true`.

## What works unchanged

Server boot, config, SQLite, Fastify/WebSocket, login, the data root,
the structured Claude transport (Agent SDK, approvals, resume),
node-pty/ConPTY, the terminal transport end to end once the shell is right,
realpath containment, git through `safe-git.ts`, worktrees, and the
exit-75 restart contract. tmux was not attempted: the direct backend is the
only Windows backend.

## Go / no-go

**Go for a "lite" native backend.** Every failure found is a contained,
well-understood portability fix (A–I), mostly a win32 branch in one
function; none is architectural. Size estimate for spike 4's scope: about
1–2 weeks including tests, before structured-session and desktop work.

The structured transport — the path that matters most — already works end to
end (check 4) once the executable is found.

**Go for desktop control (spike 5).** Capture, input, UI Automation and
latency all work from a helper running in the user's session; the
constraints are known and mostly by design (J–L). The helper must be a
per-monitor-DPI-aware process started inside the logged-in session — never
a service — and must treat the secure desktop (lock screen, UAC) and
elevated windows as visible limits to report, not errors to retry.

Skipped: 11 (Hub bind) — the Hub's proxy is OS-agnostic. Every other check ran.
