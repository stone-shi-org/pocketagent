# PocketAgent Desktop Helper Contract (PA-278 / PA-279)

This document defines the shared contract between the PocketAgent backend server (`apps/server`) and platform-native desktop control helpers:

- **Windows (PA-278):** `helpers/windows-desktop/` — C# (.NET 8, self-contained single-file `win-x64`, `PerMonitorV2` manifest, `asInvoker`)
- **macOS (PA-279):** `helpers/macos-desktop/` — Swift package (universal `arm64` + `x86_64`, ScreenCaptureKit + `CGEvent` + `AXUIElement`, signed with `com.pocketagent.desktophelper` and hardened runtime)

Agents (Pocket Agents via `PLANNER_TOOLS` and opt-in structured Claude sessions via loopback `/mcp/desktop`) see **one unified tool surface** across platforms.

---

## 1. Process Model & Transport

1. **Interactive user session only — never a service.**
   - On Windows, the server is launched by the PA-273 per-user interactive logon task (`scripts/windows/pocketagent-task.ps1`), and spawns the desktop helper as a direct child process (`windowsHide: true`, no shell).
   - On macOS, the server runs under the per-user LaunchAgent (`scripts/macos/pocketagent-launchagent.sh`).
   - Child environment is sanitized via `buildChildEnv` (all `POCKETAGENT_*` variables stripped).
2. **Transport: MCP JSON-RPC 2.0 over stdio (NDJSON).**
   - Each request/response is a single UTF-8 JSON line (`\n`-delimited) on `stdin`/`stdout`.
   - Zero TCP port bindings, zero firewall prompts, zero token-in-argv/env exposure — only the parent server holds the child's anonymous stdio pipes.
   - Helpers write **only** JSON-RPC 2.0 messages to `stdout`. Minimal lifecycle/error-code diagnostics may go to `stderr`, **never** frames, typed text, or element values.
3. **Lazy lifecycle:**
   - The server starts the helper lazily on first use (or explicit capability probe while enabled).
   - When the last attached coding session ends (and no tool call is in flight), or after idle timeout for Pocket Agent usage, or when `desktopControlEnabled` is turned off, or on server shutdown, the server closes stdin and terminates the helper process cleanly.

### Required JSON-RPC Methods

| Method | Direction | Purpose |
| --- | --- | --- |
| `initialize` | server → helper | Standard MCP handshake; returns server info + capabilities (`tools: {}`). |
| `notifications/initialized` | server → helper | Standard MCP initialized notification. |
| `desktop/health` | server → helper | Lightweight status check (Windows: DPI awareness, WTS session state, input desktop `"Default"`, integrity level; macOS: console/login/lock state, non-prompting TCC preflight for Screen Recording & Accessibility, display sleep, Secure Event Input). Returns `{ ok, state, code?, message?, hint?, missingPermissions?, dpiAware, ... }`. |
| `tools/list` | server → helper | Returns the closed list of desktop tools with schemas and `readOnlyHint` annotations. |
| `tools/call` | server → helper | Invokes one tool by canonical `desktop_*` name with JSON arguments. |

---

## 2. Canonical Tool Surface (`packages/protocol/src/desktop.ts`)

### Read-Only Tools (`readOnlyHint: true`, exempt from approval gate)

| Tool | Purpose | Key Arguments |
| --- | --- | --- |
| `desktop_screenshot` | Capture one monitor (or primary), scaled and size-capped (`<= 1280×1280`, `<= 1.5 MB`). | `monitor?`, `format?` (`jpeg`\|`png`), `quality?` (30–95), `maxWidth?`, `maxHeight?` |
| `desktop_list_windows` | List visible top-level windows with bounds, process info, focus state, and `elevated` flag. | `includeMinimized?` |
| `desktop_ui_tree` | Walk UI Automation (Windows) / Accessibility (macOS) tree of foreground or named window, returning short refs (`u1`, `u2`, …) and supported patterns. Redacts password values (`isPassword: true`, `value: null`). | `windowId?`, `maxDepth?` (default 6, max 12), `maxNodes?` (default 250, max 600) |
| `desktop_ui_find` | Find matching UI elements by `name` (case-insensitive substring), `controlType`, and/or `automationId`. | `windowId?`, `name?`, `controlType?`, `automationId?`, `maxResults?` |

### Mutating Tools (`readOnlyHint: false`, behind the approval gate)

| Tool | Purpose | Key Arguments |
| --- | --- | --- |
| `desktop_click` | Click at physical virtual-desktop screen coordinates `(x, y)`. | `x`, `y`, `button?` (`left`\|`right`\|`middle`), `clickCount?` (1–3) |
| `desktop_move` | Move pointer to physical coordinates `(x, y)`. | `x`, `y` |
| `desktop_scroll` | Scroll wheel at `(x, y)` (or current cursor) by `deltaX` / `deltaY`. | `x?`, `y?`, `deltaX?`, `deltaY?` |
| `desktop_type` | Type Unicode text (max 2000 chars) into the focused control. **Refuses password fields.** On Windows, `method: "auto"` (default) pastes through the clipboard with delayed rendering (so the helper knows the target read it), skips clipboard history, restores the person's clipboard afterwards, and turns each newline into an Enter press; a target that does not paste falls back to paced keystrokes (~15 ms/char, max 800 chars). `method: "keys"` forces paced keystrokes, for targets where Ctrl+V is not paste. The result reports `method: paste \| keys \| mixed`. | `text`, `submit?`, `method?` |
| `desktop_key` | Press a key or modifier chord (`Return`, `Tab`, `Escape`, `Ctrl+S`, `Alt+F4`, etc.). | `key` |
| `desktop_ui_invoke` | Execute a UIA/AX pattern on a ref from `desktop_ui_tree`/`desktop_ui_find` (`invoke`, `set_value`, `toggle`, `expand`, `collapse`, `select`, `focus`). Prefer over raw clicks. **Refuses `set_value` on password fields.** | `ref`, `action?`, `value?` |
| `desktop_focus_window` | Bring a window from `desktop_list_windows` to the foreground. | `windowId` |

---

## 3. Typed Error Codes (`DesktopErrorCode`)

Helpers MUST detect and report boundary conditions explicitly rather than failing silently or dropping input. When a tool call fails with a structured desktop error, the helper returns a JSON-RPC `tools/call` result with `isError: true` and structured error payload `{ code, message, hint? }`:

| Code | Meaning | Expected Human Sentence / Remediation |
| --- | --- | --- |
| `secure_desktop` | UAC consent prompt or lock screen active (`OpenInputDesktop` failed or desktop name != `"Default"`). | A UAC prompt or lock screen is active and needs a person at the machine. Never retry or attempt to elevate. |
| `target_elevated` | UIPI boundary: target window's process integrity level > helper's integrity level. | Cannot send input to an elevated (Administrator) window from the unelevated desktop helper. A person at the machine must interact with it. |
| `session_disconnected` | Interactive session is disconnected (e.g. RDP window closed). | Use **Settings → This Host → Return to console** (PA-273 `POST /api/admin/return-to-console` / `tscon`) to restore the console session. |
| `not_on_console` | Running in session 0 (Windows service or SSH) or non-interactive session. | Start PocketAgent via the interactive logon task (`scripts/windows/pocketagent-task.ps1 install`) or use Return to console. |
| `dpi_unaware` | Startup assertion failed: process is not Per-Monitor DPI v2 aware. | Rebuild with `app.manifest` declaring `PerMonitorV2`. |
| `password_field_refused` | Target/focused control is a password field (`UIA IsPassword` / `AXSecureTextField`). | Ask a person at the machine to enter credentials directly. |
| `permission_denied` | macOS (PA-279): Screen Recording or Accessibility TCC permission missing. Includes `missingPermissions` array (`[{ id, label, settingsPath }]`) and maps to capability state `permission_missing`. | Grant access in `System Settings > Privacy & Security > Screen Recording` and/or `System Settings > Privacy & Security > Accessibility`. Never auto-granted or prompted by the helper. |
| `screen_locked` | macOS (PA-279): Screen is locked (`CGSSessionScreenIsLocked`). | Unlock the Mac directly at the console before retrying. |
| `login_window` | macOS (PA-279): Mac is at the login window (`kCGSessionLoginDoneKey` false). | Log in at the Mac console (or enable automatic login) so the LaunchAgent runs in an active Aqua session. |
| `secure_input_enabled` | macOS (PA-279): Secure Event Input is active (`IsSecureEventInputEnabled()`). | Ask a person at the machine to finish the password/keychain prompt or disable Secure Keyboard Entry. |
| `display_asleep` | macOS (PA-279): Display is asleep (`CGDisplayIsAsleep`). | Wake the display or install the LaunchAgent with `--keep-awake`. |
| `helper_not_installed` | Helper binary not found on disk. | Build the helper (`pwsh -File helpers/windows-desktop/build.ps1` on Windows, `helpers/macos-desktop/build.sh` on macOS). |
| `helper_disabled` | Host setting `desktopControlEnabled` is off. | Enable Desktop Control in Settings. |
| `helper_unavailable` | Helper failed to start, exited unexpectedly, or timed out. | Check helper logs / rebuild helper. |
| `unsupported_platform` | Platform has no desktop helper (e.g. Linux). | Desktop control is supported on Windows and macOS hosts only. |
| `element_not_found` | Element ref is stale or element disappeared. | Re-run `desktop_ui_tree` or `desktop_ui_find`. |
| `pattern_unsupported` | Element does not expose the requested UIA/AX pattern. | Inspect `patterns` on the element or fall back to `desktop_click`. |
| `window_not_found` | Window handle/id no longer exists. | Re-run `desktop_list_windows`. |
| `invalid_input` | Arguments failed schema validation. | Fix arguments per tool schema. |
| `action_failed` | OS API call failed for another reason. | Report OS error code without leaking secrets. |

---

## 4. Coordinate Space & DPI / Retina Rules

- **Windows:** Declares `PerMonitorV2` in `app.manifest` and asserts it at startup. All screen coordinates (`desktop_click`, `desktop_move`, `desktop_scroll`, `DesktopBounds`) are in **physical virtual-desktop pixels** (origin `(0, 0)` at the primary monitor's top-left; secondary monitors to the left or above have negative coordinates). `SendInput` maps physical `(x, y)` across the virtual screen using `MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK` over `SM_XVIRTUALSCREEN..SM_XVIRTUALSCREEN+SM_CXVIRTUALSCREEN-1`.
- **macOS:** Quartz global display coordinates (`CGDisplayBounds`, `CGEvent`, `CGWindowListCopyWindowInfo`, and `AXUIElement`) all share a top-left origin `(0, 0)` at the primary display in display points (`+X` right, `+Y` down; secondary displays to the left/above have negative coordinates). ScreenCaptureKit captures Retina backing pixels (`points × backingScaleFactor`) capped to `maxWidth × maxHeight` (`<= 1280×1280`), while reporting `monitorBounds` in Quartz display points and `scale = imageWidth / monitorBounds.width`.
- On **both** platforms, converting a pixel `(px, py)` in a scaled screenshot back to `desktop_click` / `desktop_move` coordinates uses the identical formula:
  ```
  screenX = monitorBounds.x + px / scale
  screenY = monitorBounds.y + py / scale
  ```
- **Scroll delta semantics (Windows & macOS):** Positive `deltaY` scrolls **down** and positive `deltaX` scrolls **right** (matching DOM wheel conventions). On both platforms, small magnitudes (`|delta| <= 20`) are interpreted as wheel notches / lines, and larger magnitudes (`|delta| > 20`) are interpreted as pixel deltas at `40 px` per notch/line, clamped to `[-50, 50]` notches per call. Windows converts notches to `WHEEL_DELTA` (`120 × notches`, negated for vertical); macOS converts notches to Quartz `.line` scroll wheel units (negated on both axes so positive `deltaY` scrolls down and positive `deltaX` scrolls right). **Known platform difference:** macOS Quartz `.line` scroll events are integer lines, so small non-zero deltas (`0 < |delta| < 0.5`) round up to at least 1 line (`±1`) on macOS, whereas Windows `WHEEL_DELTA` can represent fractional notches.

---

## 5. Privacy & Security Invariants

1. **Never auto-elevate, never handle UAC:** Manifest declares `asInvoker` (`uiAccess="false"`).
2. **Never log or persist frames or typed text:**
   - Neither the helper nor the PocketAgent server logs screenshot base64 payloads, `desktop_type.text`, `desktop_ui_invoke.value`, or UI tree text.
   - Pocket Agent transcripts on disk strip `desktop_screenshot` image bytes and redact `desktop_type`/`desktop_ui_invoke` typed text.
3. **Off by default at two layers:**
   - Host-wide setting `desktopControlEnabled` defaults to `false` (and cannot be flipped by an MCP client or Pocket Agent `update_settings`).
   - Per-session opt-in `attachDesktopMcp` defaults to `false`, is refused for MCP principals (`403`), non-structured/non-Claude sessions (`400`), and when disabled/unavailable (`409`), and is persistently disclosed in the session header (`desktopMcpAttached`).
4. **Helper binary is never browser-supplied:** Configured only via boot-time `POCKETAGENT_DESKTOP_HELPER_BIN` or auto-discovered from fixed repository/dist build locations.

---

## 6. Building the Windows Helper

On a Windows 10/11 machine with the .NET 8 SDK installed:

```powershell
pwsh -File helpers/windows-desktop/build.ps1
```

This publishes a self-contained single-file binary to:

```text
helpers/windows-desktop/dist/pocketagent-desktop-helper.exe
```

To run the helper's C# unit tests on Windows (or anywhere .NET 8 SDK is installed):

```powershell
dotnet test helpers/windows-desktop/PocketAgent.DesktopHelper.sln
```

---

## 7. Building & Signing the macOS Helper (PA-279)

On a macOS 13+ machine with Xcode or Command Line Tools installed:

```bash
POCKETAGENT_CODESIGN_IDENTITY="Your Stable Code Signing Identity" helpers/macos-desktop/build.sh
```

This runs `swift test`, builds a universal (`arm64` + `x86_64`) release binary with embedded `Info.plist` (`CFBundleIdentifier = com.pocketagent.desktophelper`), signs it with hardened runtime (`--options runtime`), and places it at:

```text
helpers/macos-desktop/dist/pocketagent-desktop-helper
```

- **TCC responsible process & security trade-off (current stdio-child model):** Because `apps/server` spawns `pocketagent-desktop-helper` directly as a stdio child of `node` under `scripts/macos/pocketagent-launchagent.sh`, macOS TCC evaluates Screen Recording and Accessibility grants against the **responsible process launched by `launchd`** (reported as `desktopControl.responsibleBinary`), **not** against `pocketagent-desktop-helper`. Under the current LaunchAgent script, `node` is launched directly by `launchd` in both normal and `--keep-awake` modes (`--keep-awake` sets `POCKETAGENT_KEEP_AWAKE=1` so the server spawns `/usr/bin/caffeinate -i -w <node pid>` as a child rather than wrapping `node`). If an older plist still wraps `node` in `/usr/bin/caffeinate`, the server walks parent PIDs up to `launchd` and honestly reports `/usr/bin/caffeinate` with a hint to re-run `scripts/macos/pocketagent-launchagent.sh install --keep-awake`. Signing `pocketagent-desktop-helper` with a stable `POCKETAGENT_CODESIGN_IDENTITY` is still recommended for hardened-runtime hygiene and future `.app`-bundle compatibility, but it does **not** isolate TCC attribution under stdio spawning. Grant both permissions to the **exact path shown on the capability card / Settings** (`realpath(process.execPath)`, which on Homebrew Macs is the real Cellar path such as `/opt/homebrew/Cellar/node/22.x.x/bin/node`, not the `/opt/homebrew/bin/node` symlink) in:
  - `System Settings > Privacy & Security > Screen Recording`
  - `System Settings > Privacy & Security > Accessibility`
  - **Broad-grant trade-off & Node upgrades:** Granting Screen Recording and Accessibility to that `node` binary grants those permissions to **every** script executed by that same `node` binary under the user's account, and Homebrew Node upgrades move to a new versioned Cellar path requiring the grant to be re-added. Operators must accept this trade-off (or dedicate a separate `node` binary to PocketAgent) when enabling Desktop Control on macOS today.
- **Recommended follow-up (isolated `.app` bundle):** To scope TCC grants exclusively to `com.pocketagent.desktophelper` (so rebuilding with a stable `POCKETAGENT_CODESIGN_IDENTITY` preserves grants without granting `node` globally), package the helper as a signed `PocketAgentDesktopHelper.app` bundle launched as its own responsible process — either via LaunchServices (`open -a`) or a dedicated per-user `launchd` LaunchAgent job — communicating with `apps/server` over a `0600` user-private Unix domain socket carrying the exact same NDJSON JSON-RPC 2.0 protocol with a per-launch ephemeral bearer token.
- **Non-prompting TCC checks:** The helper checks both `CGPreflightScreenCaptureAccess()` and `AXIsProcessTrusted()` without prompting or attempting any self-grant (no `tccutil`, no AppleScript, no TCC database access).
- **LaunchAgent:** PocketAgent must run in the logged-in Aqua GUI session via `scripts/macos/pocketagent-launchagent.sh install` (optionally `--keep-awake` so the server spawns `caffeinate -i -w <node pid>` as a child while keeping `node` as the launchd job and TCC responsible process).

To run the Swift unit tests on macOS:

```bash
swift test --package-path helpers/macos-desktop
```
