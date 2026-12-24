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
│   ├── PocketAgentCore/          # Foundation-only: ServerProfile, ServerStore, HealthProbe, OriginGuard,
│   │                             #   DeepLink, DeepLinkRouter, BridgeMessage, WindowLaunchRequest
│   ├── PocketAgentUI/            # SwiftUI/UIKit/WebKit shell: WKWebView, NativeBridgeHandler, WebUIDelegate,
│   │   │                         #   HardwareKeyRouter, AudioSessionManager, DownloadHandler,
│   │   │                         #   LocalNotificationService, PocketAgentIntents, onboarding, switcher, AppLock
│   │   └── Resources/
│   │       └── BridgeScript.js   # Injected at document start (main frame only, exact origin)
│   └── PocketAgent/              # Minimal @main entry point with WindowGroup(for: WindowLaunchRequest.self)
└── Tests/
    └── PocketAgentCoreTests/     # XCTest suite (URL validation, store CRUD/reorder, OriginGuard, health probe,
                                  #   DeepLinkRouterTests, BridgeMessageTests)
```

### Key shell behaviors

- **Top-level document & persistent cookies:** Loads the configured Hub/server URL as a top-level document (preserving `X-Frame-Options: DENY` and `APP_CSP`) using `WKWebsiteDataStore.default()`, so `HttpOnly` session cookies (`pocketagent_sid` / `pocketagent_hub_sid`) and sliding expiry survive force-quit and relaunch.
- **Keyboard & gesture compatibility:** Applies `.ignoresSafeArea(.keyboard)` on `WebShellView` so WebKit shrinks `window.visualViewport` cleanly for `useVisualViewportBox` and `MobileKeyBar` without double-shrinking, and disables `allowsBackForwardNavigationGestures` so Notes sidebar swipes and Ink canvas gestures are unaffected.
- **Origin-scoped JS↔Swift bridge:** `BridgeScript.js` is injected via `WKUserContentController` at `.atDocumentStart` (main frame only, outside page CSP `script-src`) exposing `window.__pocketAgentNative` (`platform`, `appVersion`, `capabilities`, `setAudioActive`, `notify`, `openWindow`, `setTerminalFocused`, `openServerSwitcher`). `NativeBridgeHandler` validates every message against `frameInfo.isMainFrame == true` and `OriginGuard` (exact active server/Hub origin, rejecting subframes, cross-origin frames, and unsafe/cross-origin URLs). Native → Web events (`pocketagent:native-key`, `pocketagent:navigate`) are only dispatched when the committed main-frame URL matches `OriginGuard`. `apps/web/src/native-bridge.ts` is a strict no-op with zero listeners in regular browsers.
- **iPadOS multi-window & breakout routing:** `WindowGroup(id:for: WindowLaunchRequest.self)` opens independent `UIWindowScene`s on iPadOS Split View / Stage Manager sharing `WKWebsiteDataStore.default()` cookies. `window.open` / `target="_blank"` is intercepted in `PocketWebUIDelegate`: same-origin URLs (including `#/breakout/notes/...`, `#/breakout/ink/...`, `#/h/<id>/...`, `/code/`) open a new window on iPad, or an in-app sheet (with *Open in Main* / *Done*) or in-place navigation on iPhone; external `http(s)` links open in `SFSafariViewController`.
- **Hardware keyboard capture & shortcut bar suppression:** `HardwareKeyRouter` registers `UIKeyCommand`s with `wantsPriorityOverSystemBehavior = true` for `Esc`, `Ctrl+C/D/Z/L/R`, `Cmd+K` (forwarded via `pocketagent:native-key` into `xterm.js` and falling back to synthetic `keydown` for CodeMirror 6 / focused controls), `Cmd+R` (reload), `Cmd+N` (new iPad window), and `Cmd+Shift+S` (server switcher). While `TerminalPage` holds focus (`setTerminalFocused(true)`), `PocketWKWebView` hides iOS's Undo/Redo/Paste `inputAssistantItem` shortcut bar so `MobileKeyBar` stays unobstructed.
- **Voice & `AVAudioSession`:** `AudioSessionManager` activates `.playAndRecord` (`[.allowBluetooth, .allowBluetoothA2DP, .defaultToSpeaker]`, `UIBackgroundModes: audio`) only while at least one active voice lease is held via `acquireNativeAudioSession()` in `apps/web/src/audio/audio-context.ts` (live-listen, Gemini Live, push-to-talk, note dictation, and TTS playback), deactivating with `.notifyOthersOnDeactivation` when idle or when a scene closes/crashes. Handles AirPods route changes, phone-call interruptions, and media-services resets.
- **Downloads:** `DownloadHandler` implements `WKDownloadDelegate` with sanitized filenames (`FilenameSanitizer`) in isolated temp directories, presenting `UIActivityViewController` (Share Sheet / Save to Files, anchored as a popover on iPad) and cleaning up on dismissal.
- **Deep links & `AppIntents`:** `DeepLinkRouter` maps `pocketagent://` links and `PocketAgentShortcuts` (`AppIntents` for Action Button / Siri / Shortcuts, no paid entitlement) onto `apps/web/src/hooks/useHashRoute.ts` exact hash routes:
  - `Open Agents & Approvals` / `pocketagent://agents` → `#/hub/agents` (Hub), `#/agents` (standalone), or `#/h/<id>/agents` when `host=` is given.
  - `Quick Capture to Notes` / `pocketagent://quick-capture` → opens `#/` and triggers `NotesQuickCaptureSheet`.
  - `Open Ink Notebook` / `pocketagent://ink` → reopens the last visited `#/breakout/ink/...` (or `#/h/<id>/breakout/ink/...`), opening a new window on iPad.
  - `pocketagent://open?route=<encoded>[&host=<id>]` → navigates to any safe relative hash route (legacy `#/notes-breakout/` and `#/ink-breakout/` aliases are normalized to `#/breakout/notes/` and `#/breakout/ink/`).
  - `pocketagent://switch` opens the Server Switcher; `pocketagent://connect?url=<encoded>&name=<optional>` pre-fills the Add Server form (never auto-connects without confirmation).
- **Local notification fallback & native APNs push (PA-337):** Because `window.Notification` is unavailable inside `WKWebView`, `apps/web/src/agent/notifications.ts` falls back to `nativeBridge.notify(...)` when hidden (background-audio mode) or unfocused (iPad Split View) without affecting desktop/Safari Web Push. On `PaidRelease` builds, `PocketAgentAppDelegate` and `RemotePushManager` register for APNs (storing the opaque hex token in Keychain) and sync it with `POST /api/push/native/{register,unregister}` on login, token refresh, server switch, logout, or server removal. `LocalNotificationService` registers `APPROVAL_CATEGORY` with `Allow` (`.authenticationRequired`), `Deny` (`[.authenticationRequired, .destructive]`), and `Open` (`.foreground`), submitting authenticated lock-screen decisions with `approvalId` directly via `URLSession` (falling back to deep-linking `#/h/<hostId>/s/<sessionId>` when re-auth is needed or no `approvalId` is present; never auto-approving).
- **Origin-scoped media permissions:** `OriginGuard` enforces an exact `(scheme, host, port)` match on the main frame only (rejecting subdomains, mismatched ports, and subframes) for `WKUIDelegate` camera/microphone auto-grant and the JS↔Swift bridge.
- **Server onboarding & switcher:** First-run onboarding validates `http://` / `https://` URLs (stripping trailing slashes, preserving custom ports) and runs a live `GET /health` probe with Hub vs standalone detection and TLS / `POCKETAGENT_COOKIE_SECURE` guidance for plain-HTTP LAN/Tailscale connections. Tap the draggable floating `...` button on the screen edge (or press `⌘⇧S` on a hardware keyboard) to reload, copy the current URL, switch/add/edit/reorder/delete servers, or toggle optional Face ID / Touch ID App Lock.
- **App Transport Security:** Sets `NSAllowsLocalNetworking = true` so LAN IP and Tailscale HTTP servers work while keeping remote internet hosts HTTPS-only. For plain HTTP over LAN/Tailscale, start the server with `POCKETAGENT_COOKIE_SECURE=false` (production/Docker default is `true`).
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
   - `project.yml` defines a separate `PaidRelease` configuration (used by the scheme's **Archive** action) with
     `CODE_SIGN_ENTITLEMENTS: Resources/PocketAgent-PaidRelease.entitlements` (`aps-environment` +
     `com.apple.developer.usernotifications.time-sensitive`) and `PAID_RELEASE` defined. `FreeDev` remains free of
     paid entitlements.
   - Select your paid Apple Developer Team under **Signing & Capabilities** (or pass `DEVELOPMENT_TEAM=<TEAM_ID>` to
     `xcodebuild` on `mbp`). Never commit a Team ID, signing identity, or `.p8` APNs key.
   - Optionally set `PocketAgentAPNsRelayURL` in `Info.plist` for TestFlight/App Store builds targeting a stateless
     APNs relay, or configure direct `.p8` signing on your server/Hub via `POCKETAGENT_APNS_*` / `POCKETAGENT_HUB_APNS_*`
     (see `.env.example`).
