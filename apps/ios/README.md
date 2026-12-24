# PocketAgent for iOS & iPadOS

Native universal iPhone and iPad shell (`com.shifamily.pocketagent`, iOS 17 / iPadOS 17) that connects to a PocketAgent Hub or standalone server inside a persistent, chromeless `WKWebView`.

This directory is a pure Swift project with **no `package.json`**, so `pnpm-workspace.yaml`, `pnpm version:set`, `./test.sh`, and Docker builds ignore it.

## Layout

```text
apps/ios/
├── Package.swift                 # SwiftPM package for xtool / x86sim and `swift test`
├── xtool.yml                     # xtool bundle ID, Info.plist, and AppIcon wiring
├── project.yml                   # XcodeGen spec (FreeDev / PaidRelease) for Xcode on macOS
├── scripts/generate.sh           # Generates PocketAgent.xcodeproj via XcodeGen
├── Resources/
│   ├── Info.plist                # Multiple scenes, ATS local networking, privacy keys, pocketagent://
│   └── Assets.xcassets/          # AccentColor (#0a66ff) and 1024x1024 opaque AppIcon
├── Sources/
│   ├── PocketAgentCore/          # Foundation-only: ServerProfile, ServerStore, HealthProbe, OriginGuard, DeepLink
│   ├── PocketAgentUI/            # SwiftUI/UIKit/WebKit shell: WKWebView, onboarding, switcher, banner, AppLockManager
│   └── PocketAgent/              # Minimal @main entry point (kept empty so tests link PocketAgentCore cleanly)
└── Tests/
    └── PocketAgentCoreTests/     # XCTest suite (URL validation, store CRUD/reorder, OriginGuard, health probe, deep links)
```

### Key shell behaviors

- **Top-level document & persistent cookies:** Loads the configured Hub/server URL as a top-level document (preserving `X-Frame-Options: DENY` and `APP_CSP`) using `WKWebsiteDataStore.default()`, so `HttpOnly` session cookies (`pocketagent_sid` / `pocketagent_hub_sid`) and sliding expiry survive force-quit and relaunch.
- **Keyboard & gesture compatibility:** Applies `.ignoresSafeArea(.keyboard)` on `WebShellView` so WebKit shrinks `window.visualViewport` cleanly for `useVisualViewportBox` and `MobileKeyBar` without double-shrinking, and disables `allowsBackForwardNavigationGestures` so Notes sidebar swipes and Ink canvas gestures are unaffected.
- **Origin-scoped media permissions:** `OriginGuard` enforces an exact `(scheme, host, port)` match on the main frame only (rejecting subdomains, mismatched ports, and subframes) for `WKUIDelegate` camera/microphone auto-grant, and is structured for reuse by the upcoming JS↔Swift bridge.
- **Server onboarding & switcher:** First-run onboarding validates `http://` / `https://` URLs (stripping trailing slashes, preserving custom ports) and runs a live `GET /health` probe with Hub vs standalone detection and TLS / `POCKETAGENT_COOKIE_SECURE` guidance for plain-HTTP LAN/Tailscale connections. Tap the draggable floating `...` button on the screen edge (or press `⌘⇧S` on a hardware keyboard) to reload, copy the current URL, switch/add/edit/reorder/delete servers, or toggle optional Face ID / Touch ID App Lock.
- **App Transport Security:** Sets `NSAllowsLocalNetworking = true` so LAN IP and Tailscale HTTP servers work while keeping remote internet hosts HTTPS-only. For plain HTTP over LAN/Tailscale, start the server with `POCKETAGENT_COOKIE_SECURE=false` (production/Docker default is `true`).
- **Custom URL scheme:** `pocketagent://switch` opens the Server Switcher; `pocketagent://connect?url=<encoded>&name=<optional>` pre-fills the Add Server form (never auto-connects to an unsaved URL without confirmation).
- **App icon:** `Resources/Assets.xcassets/AppIcon.appiconset/AppIcon.png` is an opaque 1024×1024 icon generated from `apps/web/public/apple-touch-icon.png`'s `#0b0b0d` palette and matching `>_` prompt geometry (no alpha channel or pre-rounded corners, since iOS applies its own mask).

---

## Workflow 1: `x86sim` simulators on `homesrv` (Linux)

The Swift 6.4.4 / iOS SDK / `xtool` toolchain lives on `homesrv`, not inside the agent container. See [docs/architecture/ios-app.md](../../docs/architecture/ios-app.md) for the full toolchain reference.

Use the `x86sim` MCP server with the absolute path to `apps/ios` (under `/data/homes/stoneshi/src`, which maps identically on host and container):

1. **Check toolchain readiness:** `dev_status` (`ready_sim: true`).
2. **Compile only:** `dev_build(project="<repo>/apps/ios", platform="ios")`.
3. **Run unit tests:** `xctest_run(spm="<repo>/apps/ios", phone="iphone")`.
4. **Build, install, launch & smoke-test:**
   - `dev_test(project="<repo>/apps/ios", phone="iphone")`
   - `dev_test(project="<repo>/apps/ios", phone="ipad")`
5. **Test against a scratch server:** `localhost` inside the simulator points to `homesrv`, not the container. Start a throwaway PocketAgent server bound to `0.0.0.0` with a temporary `POCKETAGENT_DATA_DIR` and `POCKETAGENT_COOKIE_SECURE=false`, then connect to `http://<container-ip>:<port>` (check `hostname -i`).
6. **Inspect & verify:** Use `snapshot`, `screenshot`, `sim_orientation` (`portrait` / `landscapeLeft` on iPad), and `app_terminate` + `app_launch` to confirm session cookies survive force-quit.

Build artifacts (`.build/`, `xtool/`) are gitignored and excluded from Docker contexts. Never call `dev_ship` or pass `accept_risk` on Linux.

---

## Workflow 2: Xcode on `mbp` (free Apple ID / real device)

Installing onto a physical iPhone or iPad uses Xcode on macOS with the XcodeGen spec in `project.yml`.

### Prerequisites

- macOS with Xcode 16+ (Swift 6 / iOS 17+ SDK)
- [XcodeGen](https://github.com/yonaskolb/XcodeGen): `brew install xcodegen`
- A free Apple ID signed into Xcode (**Settings → Accounts**) — no paid Apple Developer Program membership is required for `FreeDev` (7-day Personal Team provisioning).

### Generate, test, and install

1. **Generate `PocketAgent.xcodeproj`:**
   ```bash
   cd apps/ios
   ./scripts/generate.sh
   open PocketAgent.xcodeproj
   ```
   `PocketAgent.xcodeproj` is gitignored; re-run `./scripts/generate.sh` after adding or removing Swift files.

2. **Run SwiftPM unit tests from the terminal (optional):**
   ```bash
   cd apps/ios
   swift test --filter PocketAgentCoreTests
   ```
   (Or run the `PocketAgent` scheme's tests in Xcode with `⌘U`.)

3. **Configure signing for `FreeDev` (free Personal Team):**
   - Select the `PocketAgent` project → **PocketAgent** target → **Signing & Capabilities**.
   - Ensure **Automatically manage signing** is checked and select your **Personal Team** under **Team**.
   - If Xcode reports that `com.shifamily.pocketagent` is unavailable for your Personal Team, temporarily change **Bundle Identifier** to a unique reverse-DNS string (e.g. `com.<yourname>.pocketagent`).
   - Do **not** add paid capabilities (Push Notifications, App Groups, Associated Domains, iCloud) to `FreeDev`. `FreeDev` intentionally has no `CODE_SIGN_ENTITLEMENTS`; `UIBackgroundModes = ["audio"]` is allowed on free Apple IDs.

4. **Build and run on a physical iPhone or iPad:**
   - Connect your device via USB (with **Developer Mode** enabled in **Settings → Privacy & Security → Developer Mode**).
   - Select the `PocketAgent` scheme (its **Run** action uses `FreeDev`) and your device, then press `⌘R`.
   - On first install, trust your Personal Team developer profile in **Settings → General → VPN & Device Management**.
   - Note: free Personal Team profiles expire after 7 days; re-run from Xcode to refresh.

5. **Paid releases (`PaidRelease`):**
   - `project.yml` defines a separate `PaidRelease` configuration (used by the scheme's **Archive** action) where paid entitlements (such as `aps-environment` in future phases) and your paid Apple Developer Team should be attached.
