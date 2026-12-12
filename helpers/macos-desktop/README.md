# PocketAgent macOS Desktop Helper (`helpers/macos-desktop`, PA-279)

Native Swift desktop control helper for macOS, speaking the shared cross-platform MCP stdio JSON-RPC 2.0 contract defined in [docs/desktop-helper-contract.md](../../docs/desktop-helper-contract.md).

## Runtime Model

- Spawned lazily by `apps/server` (`DesktopHelperService`) as a direct child process inside the logged-in user's Aqua GUI session — **run PocketAgent via `scripts/macos/pocketagent-launchagent.sh install`** (a LaunchDaemon cannot access the desktop or hold TCC grants).
- Communicates exclusively over anonymous stdin/stdout pipes (NDJSON, zero open TCP ports).
- Uses **ScreenCaptureKit** for Retina-aware screenshots, **CGEvent** for pointer/keyboard input, and **Accessibility (`AXUIElement`)** for UI tree inspection and pattern invocation (preferred over raw pixels).
- Never logs or persists frames, typed text, or element values.
- Always refuses typing into `AXSecureTextField` password controls (`password_field_refused`) and refuses keyboard input while macOS Secure Event Input (`IsSecureEventInputEnabled()`) is active (`secure_input_enabled`).

## Building & Code Signing

Requires macOS 13+ with Xcode or Xcode Command Line Tools (`swift`, `lipo`, `codesign`).

### Stable Signing Identity (Strongly Recommended)

macOS binds **Screen Recording** and **Accessibility** TCC permissions to the helper's code signature (`CFBundleIdentifier = com.pocketagent.desktophelper`, hardened runtime). If you rebuild with an ad-hoc signature, the cdhash changes on every build and macOS silently invalidates previous TCC grants.

Set `POCKETAGENT_CODESIGN_IDENTITY` to a stable certificate in your Keychain (either an Apple Developer ID Application certificate or a local self-signed Code Signing certificate created in **Keychain Access → Certificate Assistant → Create a Certificate**):

```bash
# List available code-signing identities:
security find-identity -v -p codesigning

# Build universal (arm64 + x86_64) release binary and sign:
POCKETAGENT_CODESIGN_IDENTITY="PocketAgent Local Dev" helpers/macos-desktop/build.sh
```

Running `helpers/macos-desktop/build.sh` without `POCKETAGENT_CODESIGN_IDENTITY` falls back to ad-hoc signing (`--sign -`) with a loud warning.

The signed universal executable is placed at:

```text
helpers/macos-desktop/dist/pocketagent-desktop-helper
```

Compiled binaries are gitignored and must never be committed.

## Granting TCC Permissions (Once Per Machine)

The helper **never** attempts to grant or request TCC permissions itself (no `tccutil`, no AppleScript prompts, no TCC database edits, and only non-prompting `CGPreflightScreenCaptureAccess()` / `AXIsProcessTrusted()` checks).

Grant both permissions once in System Settings for `helpers/macos-desktop/dist/pocketagent-desktop-helper`:

1. **Screen Recording:** `System Settings > Privacy & Security > Screen Recording`
2. **Accessibility:** `System Settings > Privacy & Security > Accessibility`

Missing permissions are surfaced distinctly (`permission_missing`) with these exact paths on the host's capability card, the Hub host list, and **Settings → Desktop Control**.

## Running Unit Tests

On macOS:

```bash
swift test --package-path helpers/macos-desktop
```
