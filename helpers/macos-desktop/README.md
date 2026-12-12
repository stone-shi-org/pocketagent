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

### Code Signing

Set `POCKETAGENT_CODESIGN_IDENTITY` to a stable certificate in your Keychain (either an Apple Developer ID Application certificate or a local self-signed Code Signing certificate created in **Keychain Access → Certificate Assistant → Create a Certificate**) to sign the universal binary with `CFBundleIdentifier = com.pocketagent.desktophelper` and hardened runtime (`--options runtime`):

```bash
# List available code-signing identities:
security find-identity -v -p codesigning

# Build universal (arm64 + x86_64) release binary and sign:
POCKETAGENT_CODESIGN_IDENTITY="PocketAgent Local Dev" helpers/macos-desktop/build.sh
```

Running `helpers/macos-desktop/build.sh` without `POCKETAGENT_CODESIGN_IDENTITY` falls back to ad-hoc signing (`--sign -`) with a warning.

The signed universal executable is placed at:

```text
helpers/macos-desktop/dist/pocketagent-desktop-helper
```

Compiled binaries are gitignored and must never be committed.

## Granting TCC Permissions (Responsible Process & Security Trade-Off)

The helper **never** attempts to grant or request TCC permissions itself (no `tccutil`, no AppleScript prompts, no TCC database edits, and only non-prompting `CGPreflightScreenCaptureAccess()` / `AXIsProcessTrusted()` checks).

**Important — which binary to add in System Settings:**
Because `apps/server` spawns `pocketagent-desktop-helper` as a stdio child of `node` under the per-user LaunchAgent (`scripts/macos/pocketagent-launchagent.sh`), macOS TCC attributes Screen Recording and Accessibility checks to the **responsible parent binary launched by `launchd`** (not `pocketagent-desktop-helper`). With the current LaunchAgent script, `node` is launched directly by `launchd` in **both** normal and `--keep-awake` modes (`--keep-awake` sets `POCKETAGENT_KEEP_AWAKE=1` so the server spawns `/usr/bin/caffeinate -i -w <node pid>` as a child rather than wrapping `node`). If you still have an older plist that wrapped `node` in `/usr/bin/caffeinate`, re-run `scripts/macos/pocketagent-launchagent.sh install --keep-awake` so `node` becomes the launchd job directly (otherwise the capability card will honestly report `/usr/bin/caffeinate`). Signing `pocketagent-desktop-helper` alone does **not** change TCC attribution under this stdio-child model.

Grant both permissions once in System Settings for the **exact binary path shown on the host's capability card / Settings → Desktop Control** (resolved via `realpath` from `process.execPath` — on Homebrew Macs this is the real Cellar path such as `/opt/homebrew/Cellar/node/22.x.x/bin/node`, rather than the `/opt/homebrew/bin/node` symlink):

1. **Screen Recording:** `System Settings > Privacy & Security > Screen Recording` → add the exact path shown on the capability card
2. **Accessibility:** `System Settings > Privacy & Security > Accessibility` → add the exact path shown on the capability card

**Security trade-off & Node upgrades:** Granting Screen Recording and Accessibility to that `node` executable grants those permissions to **every** script executed by that same `node` binary under your user account. Additionally, because Homebrew upgrades install Node into a new versioned `Cellar/node/<ver>/bin/node` directory, upgrading Homebrew Node requires re-granting the new binary path in System Settings (unless using a fixed non-Cellar Node path). Operators who want tighter isolation should either dedicate a separate Node binary to PocketAgent or track the planned standalone `.app` bundle follow-up documented in [docs/desktop-helper-contract.md](../../docs/desktop-helper-contract.md).

Missing permissions are surfaced distinctly (`permission_missing`, along with `responsibleBinary` and `missingPermissions`) on the host's capability card, the Hub host list, and **Settings → Desktop Control**.

## Running Unit Tests

On macOS:

```bash
swift test --package-path helpers/macos-desktop
```
