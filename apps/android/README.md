# PocketAgent for Android (Phone, Foldable & Tablet)

Universal native Android shell (`com.shifamily.pocketagent`, Kotlin + Jetpack Compose + Material 3 + Chromium `WebView`, `minSdk 31`, `compileSdk`/`targetSdk 37`) for PocketAgent Hub and standalone servers.

This directory intentionally contains **zero `package.json` files** so `pnpm` workspaces, `pnpm version:set`, `./test.sh`, and Docker image builds ignore it completely.

## Module Layout

- **`:core`** (`apps/android/core/`) — Pure Kotlin/JVM library (`com.shifamily.pocketagent.core`):
  - `OriginGuard` & `Origin` — Exact `(scheme, host, port)` + main-frame boundary enforcement and `WebViewCompat` origin rules.
  - `ServerProfile`, `ServerKind`, `ServerURLNormalizer`, `LocalNetworkClassifier` — URL validation/normalization and local/remote network classification.
  - `ServerStore`, `ServerStorePersistence`, `ServerLifecycleCleanupPolicy` — Saved server profiles CRUD and cleanup classification.
  - `HealthProbeClient`, `HealthPayload`, `TransportNotice`, `SameOriginRedirectPolicy`, `UrlConnectionHttpTransport` — Live `GET /health` probing, Hub vs standalone detection (`GET /api/auth/hub-bind`), and cross-origin redirect refusal.
  - `BridgeMessage`, `BridgeBootstrapConfig`, `BridgeCapabilities`, `BridgeMessageDecoder` — Strict origin-verified, allowlisted JS ↔ Kotlin bridge codec (Phase 1 enables `localNotify`, `audioSession`, and live `multiWindow`).
  - `DeviceLayoutPolicy`, `WindowLaunchRequest`, `URLRoutingPolicy` — Jetpack WindowManager `FoldingFeature` posture classification (`phone`, `fold-closed`, `fold-open`, `fold-tabletop`, `fold-book`, `tablet`) and Split-Screen / in-app sheet routing.
  - `HardwareKeyCatalog` — Closed hardware keyboard shortcut catalog (`Esc`, `Ctrl+C/D/Z/L/R`, `Ctrl+K`, `Ctrl+R`, `Ctrl+Shift+S`, `Ctrl+[`, `Ctrl+N`) with App Lock blocking.
  - `PocketAgentDeepLink`, `DeepLinkRouter`, `LastRouteStore` — Zero-secret `pocketagent://` URI parser and safe `#/...` hash router (`agents`, `notes`, `daily-note`, `ink`, `native-capture`, `voice`, `inbox`).
  - `AudioFocusPolicy`, `DownloadPolicy` (`FilenameSanitizer`, `DownloadRequestValidator`), `NotificationPolicy` — Ref-counted audio lease tracker, download sanitization/origin checks, and strictly generic local notification alerts.
  - `AppLockPolicy`, `DeferredUnlockBuffer` — Exhaustive App Lock gating rules for deep links, notification taps, bridge messages, hardware shortcuts, downloads, toggles, and `FLAG_SECURE`.
- **`:app`** (`apps/android/app/`) — Android application (`com.shifamily.pocketagent`):
  - `MainActivity.kt` & `BreakoutActivity.kt` + `multiwindow/MultiWindowLauncher.kt` — Adjacent Split-Screen breakout windows (`FLAG_ACTIVITY_LAUNCH_ADJACENT | FLAG_ACTIVITY_NEW_TASK | FLAG_ACTIVITY_MULTIPLE_TASK`) on tablets and unfolded foldables, plus `InAppWebSheet` on phones / closed foldables.
  - `input/HardwareKeyRouter.kt` — Activity (`dispatchKeyEvent`, `onKeyShortcut`, `onProvideKeyboardShortcuts`) + Compose (`onPreviewKeyEvent`) hardware keyboard capture dispatching `OriginGuard`-checked `pocketagent:native-key` (`cancelable: true`).
  - `audio/AudioFocusManager.kt` — Process-scoped `AudioFocusRequest` (`USAGE_VOICE_COMMUNICATION`, BLE Audio / Bluetooth SCO routing via API 31+ `setCommunicationDevice`) with clean release on teardown/lock.
  - `download/AuthenticatedDownloadManager.kt` — `OkHttp` authenticated downloads (same-origin cookies, `SameOriginRedirectPolicy`, `FilenameSanitizer`) into scoped `MediaStore.Downloads` with 1-tap Android SAF `ACTION_CREATE_DOCUMENT` ("Save As…").
  - `notifications/LocalNotificationManager.kt` — Notification Channels (`pocketagent_approvals`, `pocketagent_sessions`), strictly generic text (never auto-approving), and API 33+ `POST_NOTIFICATIONS` permission flow.
  - `security/EncryptedServerStorePersistence.kt` — Android Keystore + Google Tink AEAD (`AES256_GCM`) encrypted `ServerStore` storage in `noBackupFilesDir`, excluded from Auto Backup via `backup_rules.xml` and `data_extraction_rules.xml`.
  - `security/AppLockManager.kt` — Opt-in `BiometricPrompt` (`BIOMETRIC_STRONG | DEVICE_CREDENTIAL`), process-lifecycle background locking, and `WindowManager.LayoutParams.FLAG_SECURE` when locked.
  - `webview/PocketWebView.kt` + `assets/BridgeScript.js` — Persistent Chromium `WebView` with flushed `CookieManager` (`HttpOnly` cookies), origin-scoped `WebViewCompat` document-start script & `WebMessageListener`, `WebViewTransport` `onCreateWindow`, `setDownloadListener`, Chrome Custom Tabs external link handoff, and strict TLS verification (`network_security_config.xml` trusting system + user CAs).
  - `ui/screens/` — Responsive Phone/Foldable/Tablet `ServerOnboardingScreen`, `ServerSwitcherSheet`, `ConnectionBanner`, `DownloadBanner`, `InAppWebSheet`, `LockScreenOverlay`, and `RootShellScreen`.
  - `ui/layout/DeviceFormFactor.kt` — Live Jetpack WindowManager `WindowInfoTracker` (`FoldingFeature`) & `WindowMetricsCalculator` posture and multi-window tracking.

## Development Workflow on `homesrv`

The Android SDK (`platforms/android-37.0`), JDK 17, Gradle caches, and headless emulators live on `homesrv` and are exposed via transparent SSH wrapper commands in PATH: `android-gradle`, `android`, `adb`, and `android-emu`. Both sides share `/data/homes/stoneshi/src/...`.

### Fast Unit Tests (`:core:test`, no emulator required)

```bash
cd apps/android
android-gradle :core:test
```

### Build Debug APK

```bash
cd apps/android
android-gradle :app:assembleDebug
# Output: apps/android/app/build/outputs/apk/debug/app-debug.apk
```

### Headless Emulators (`pixel`, `fold`, `tablet`)

```bash
android-emu status
android-emu start pixel          # emulator-5554 (Phone)
android-emu start fold           # emulator-5556 (Foldable)
android-emu posture open         # fold only: open | half | closed
android-emu posture closed       # fold only
android-emu start tablet         # emulator-5558 (Tablet)
android-emu stop pixel           # stop when done to free RAM on homesrv
```

### Install, Run & Inspect UI

```bash
adb -s emulator-5554 install -r apps/android/app/build/outputs/apk/debug/app-debug.apk
adb -s emulator-5554 shell am start -W -n com.shifamily.pocketagent/.MainActivity

# Inspect accessibility/Compose layout tree
android layout --device=emulator-5554

# Capture a screenshot to a shared workspace path (gitignored under build/)
mkdir -p apps/android/build/emu-qa
android screen capture --device=emulator-5554 -o apps/android/build/emu-qa/screen.png
```

### Testing Against a Throwaway Scratch Server

Never point an emulator test at the real database. Start a throwaway scratch server bound to `0.0.0.0` on a custom port, then connect from the emulator to `http://<container-ip>:<port>` (check `hostname -i`):

```bash
mkdir -p /tmp/pa-android-data /tmp/pa-android-ws
HOST=0.0.0.0 PORT=18787 \
  POCKETAGENT_DATA_DIR=/tmp/pa-android-data \
  POCKETAGENT_WORKSPACE_ROOTS=/tmp/pa-android-ws \
  POCKETAGENT_AUTH_TOKEN=replace_with_24_plus_char_test_token \
  POCKETAGENT_COOKIE_SECURE=false \
  node apps/server/dist/server.js &
SRV=$!
# ... run emulator tests ...
kill "$SRV"
```

## Security Invariants

- **Never auto-approve anything**: No timers, no auto-allow defaults, no background bypasses.
- **Origin-locked WebView bridge**: `BridgeScript.js` and `WebMessageListener` are registered strictly on `OriginGuard.allowedOriginRules()` (main frame only); subframes and third-party origins are rejected in both JS and Kotlin.
- **Zero secrets in backups or logs**: `EncryptedServerStorePersistence` stores Keystore-backed Tink AEAD ciphertext in `noBackupFilesDir`, and `backup_rules.xml` / `data_extraction_rules.xml` exclude Tink keysets, App Lock prefs, and WebView cookies from cloud backup and device transfer.
- **Screen protection under App Lock**: `MainActivity` sets `WindowManager.LayoutParams.FLAG_SECURE` whenever locked (and on `onUserLeaveHint` when App Lock is enabled) so screenshots and Recents thumbnails never leak content.
- **Strict TLS verification**: `WebViewClient.onReceivedSslError` always calls `handler.cancel()`. Private/self-signed CAs are supported cleanly via Android User Certificates trusted in `res/xml/network_security_config.xml`.

See [docs/architecture/android-app.md](../../docs/architecture/android-app.md) for full architecture details.
