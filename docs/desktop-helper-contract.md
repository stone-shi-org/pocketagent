# PocketAgent Desktop Helper Contract (PA-278 / PA-279)

This document defines the shared contract between the PocketAgent backend server (`apps/server`) and platform-native desktop control helpers:

- **Windows (PA-278):** `helpers/windows-desktop/` — C# (.NET 8, self-contained single-file `win-x64`, `PerMonitorV2` manifest, `asInvoker`)
- **macOS (PA-279):** `helpers/macos-desktop/` — Swift helper (implements this exact same contract)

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
| `desktop/health` | server → helper | Lightweight status check (DPI awareness, WTS session state, input desktop `"Default"`, helper integrity level). Returns `{ ok, state, code?, message?, dpiAware, sessionId?, integrityLevel? }`. |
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
| `desktop_type` | Type Unicode text (max 2000 chars) into the focused control. **Refuses password fields.** | `text`, `submit?` |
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
| `permission_denied` | macOS (PA-279): Screen Recording or Accessibility permission missing. | Grant Screen Recording / Accessibility permission in System Settings → Privacy & Security. |
| `helper_not_installed` | Helper binary not found on disk. | Build the helper (e.g. `pwsh -File helpers/windows-desktop/build.ps1`). |
| `helper_disabled` | Host setting `desktopControlEnabled` is off. | Enable Desktop Control in Settings. |
| `helper_unavailable` | Helper failed to start, exited unexpectedly, or timed out. | Check helper logs / rebuild helper. |
| `unsupported_platform` | Platform has no desktop helper (e.g. Linux). | Desktop control is supported on Windows and macOS hosts only. |
| `element_not_found` | Element ref is stale or element disappeared. | Re-run `desktop_ui_tree` or `desktop_ui_find`. |
| `pattern_unsupported` | Element does not expose the requested UIA/AX pattern. | Inspect `patterns` on the element or fall back to `desktop_click`. |
| `window_not_found` | Window handle/id no longer exists. | Re-run `desktop_list_windows`. |
| `invalid_input` | Arguments failed schema validation. | Fix arguments per tool schema. |
| `action_failed` | OS API call failed for another reason. | Report OS error code without leaking secrets. |

---

## 4. Coordinate Space & DPI Rules

- Windows helper declares `PerMonitorV2` in `app.manifest` and asserts it at startup.
- All screen coordinates (`desktop_click`, `desktop_move`, `desktop_scroll`, `DesktopBounds`) are in **physical virtual-desktop pixels** (origin `(0, 0)` at the primary monitor's top-left; secondary monitors to the left or above have negative coordinates).
- `desktop_screenshot` returns `monitorBounds` (physical pixels) and `scale` (`imageWidth / monitorBounds.width`). To convert a pixel `(px, py)` in a scaled screenshot back to physical screen coordinates:
  ```
  screenX = monitorBounds.x + px / scale
  screenY = monitorBounds.y + py / scale
  ```
- `SendInput` maps physical `(x, y)` across the virtual screen using `MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK` over `SM_XVIRTUALSCREEN..SM_XVIRTUALSCREEN+SM_CXVIRTUALSCREEN-1`.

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
