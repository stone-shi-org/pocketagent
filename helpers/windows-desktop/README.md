# PocketAgent Windows Desktop Helper (PA-278)

Self-contained .NET 8 C# MCP server running inside the logged-in interactive Windows user session (spawned lazily as a child of the PocketAgent server started via `scripts/windows/pocketagent-task.ps1` — never from a Windows service).

See [`docs/desktop-helper-contract.md`](../../docs/desktop-helper-contract.md) for the full cross-platform contract shared with macOS (PA-279).

## Build (Windows 10/11 with .NET 8 SDK)

```powershell
pwsh -File helpers/windows-desktop/build.ps1
```

Outputs `helpers/windows-desktop/dist/pocketagent-desktop-helper.exe` (single-file, self-contained `win-x64`). Do not commit compiled binaries.

## Unit Tests

```powershell
dotnet test helpers/windows-desktop/PocketAgent.DesktopHelper.sln
```

## Key Invariants

- **Manifest:** `PerMonitorV2`, `longPathAware`, Windows 10/11 `supportedOS`, `asInvoker` (never elevates, never handles UAC).
- **Startup DPI check:** Asserts Per-Monitor DPI v2 awareness before serving capture or input.
- **Honest error reporting:** Detects and reports `secure_desktop`, `target_elevated` (UIPI integrity level check), `session_disconnected` / `not_on_console` (WTS APIs), and `password_field_refused` (UIA `IsPassword`).
- **No logging of frames or typed text:** `stdout` carries JSON-RPC 2.0 responses only; `stderr` logs only lifecycle events and tool name + ok/error code.
