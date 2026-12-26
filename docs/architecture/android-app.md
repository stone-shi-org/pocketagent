# Native Android app: toolchain, architecture, and workflow

The universal native Android (Phone, Foldable & Tablet) shell lives in [apps/android](../../apps/android/README.md) (`com.shifamily.pocketagent`, Kotlin + Jetpack Compose + Material 3 + Chromium `WebView`, `minSdk 31`, `compileSdk`/`targetSdk 37`). It mirrors the iOS architecture in [ios-app.md](ios-app.md) and contains **zero `package.json` files** so `pnpm` workspaces, `pnpm version:set`, `./test.sh`, and Docker builds ignore it.

## Where things run

The Android SDK (`platforms/android-37.0`, `build-tools/37.0.0`), JDK 17, Gradle caches, and headless emulators are installed on **homesrv**, not in the agent container. Use the transparent wrapper binaries in PATH (`android-gradle`, `android`, `adb`, `android-emu`), which run the matching tools on homesrv in the same shared `/data/homes/stoneshi/src/...` directory.

- Any file path passed to `android-gradle`, `android`, or `adb` must live under `/data/homes/stoneshi/src/...` (e.g. `apps/android/build/emu-qa/*.png`, which is gitignored) so both the container and homesrv see the same path. `/tmp` is container-local.
- Never install local Android SDKs or JDKs inside the container; always invoke `android-gradle` from `apps/android/`.

## The `homesrv` dev/test/emulator loop

| Step | Command |
| --- | --- |
| Fast pure-JVM `:core` tests | `cd apps/android && android-gradle :core:test` |
| Assemble debug APK | `cd apps/android && android-gradle :app:assembleDebug` |
| Emulator status | `android-emu status` |
| Start/stop emulators | `android-emu start\|stop\|restart pixel\|fold\|tablet` |
| Foldable posture (`fold` only) | `android-emu posture open\|half\|closed` |
| Install debug APK | `adb -s <serial> install -r apps/android/app/build/outputs/apk/debug/app-debug.apk` |
| Launch app | `adb -s <serial> shell am start -W -n com.shifamily.pocketagent/.MainActivity` |
| Inspect Compose/WebView UI tree | `android layout --device=<serial>` |
| Capture PNG screenshot | `android screen capture --device=<serial> -o apps/android/build/emu-qa/<name>.png` |

Fixed emulator serials on homesrv:
- `pixel` — `emulator-5554` (Phone, `1080x2424`)
- `fold` — `emulator-5556` (Foldable, `2076x2152` open / `1080x2364` closed)
- `tablet` — `emulator-5558` (Tablet, `2560x1600`)

Before finishing a UI or layout change, verify it on `pixel`, `fold` (`open` and `closed`), and `tablet`, visually inspecting captured screenshots (`read_file` on the PNG) and layout trees (`android layout`). Stop emulators you started when finished, and clear any temporary lockscreen PINs (`adb -s <serial> shell locksettings clear --old <pin>`).

## Multi-module Gradle architecture (`apps/android/`)

Built with Gradle 9.1.0 Kotlin DSL (`settings.gradle.kts`, `gradle/libs.versions.toml`, AGP 9.0.1, Kotlin 2.3.20, Compose BOM 2026.03.01):

### `:core` (`com.shifamily.pocketagent.core`)

Pure Kotlin/JVM library with zero Android framework dependencies, testable in seconds via `android-gradle :core:test`:

- **`OriginGuard.kt`** — `Origin` (`scheme`, `host`, `effectivePort`) and `OriginGuard` enforcing exact main-frame origin boundaries, `isSameOriginNavigation`, and `allowedOriginRules()` for `WebViewCompat`.
- **`ServerProfile.kt`** — `ServerKind` (`UNKNOWN`, `STANDALONE`, `HUB`), `ServerURLNormalizer` (`http:`/`https:` only, rejects credentials/query/fragment/bad ports, strips default `:80`/`:443` and trailing slashes), `LocalNetworkClassifier`, and `ServerProfile`.
- **`ServerStore.kt`** — Thread-safe `StateFlow`-backed server list CRUD, active selection, `ServerStorePersistence` abstraction, and `ServerLifecycleCleanupPolicy`.
- **`SameOriginRedirect.kt`** — `SameOriginRedirectPolicy` and `UrlConnectionHttpTransport` (`instanceFollowRedirects = false`) refusing cross-origin HTTP `3xx` redirects.
- **`HealthProbe.kt`** — `HealthProbeClient` probing `GET /health` (`ProtocolRange`, `HealthPayload`, unknown fields ignored) and separating Hub vs standalone via `GET /api/auth/hub-bind` (404/405 = standalone, 401 `unauthorized` = Hub), plus Android-specific `TransportNotice` and TLS/network failure guidance.
- **`BridgeMessage.kt`** — `BridgePlatform` (`android`, `android-tablet`), `BridgeCapabilities` (21 flags mirroring `apps/web/src/native-bridge.ts`), `BridgeBootstrapConfig`, and `BridgeMessageDecoder` (64 KB UTF-8 cap, main-frame + `OriginGuard` check, strict key allowlists).
- **`DeepLink.kt`** — `PocketAgentDeepLink` (`pocketagent://`) parser enforcing zero-secret QR pairing and never auto-connecting untrusted URLs.
- **`AppLockPolicy.kt`** — Exhaustive gating over `BridgeMessage`, `PocketAgentDeepLink`, and `AppLockGatedEvent`, bounded capacity-1 `DeferredUnlockBuffer`, toggle authentication requirements, and `shouldSetFlagSecure(isLocked)`.

### `:app` (`com.shifamily.pocketagent`)

Single-activity (`MainActivity : AppCompatActivity`) Jetpack Compose + Material 3 shell:

- **Form-factor & foldable continuity**: `MainActivity` declares `android:resizeableActivity="true"` and `android:configChanges="orientation|screenSize|screenLayout|smallestScreenSize|keyboard|keyboardHidden|uiMode|density"` so folding/unfolding or rotating preserves the live `WebView` and active terminal/chat connections without reload. `DeviceFormFactor` uses Jetpack WindowManager (`WindowMetricsCalculator` + `WindowInfoTracker`) to classify `< 600dp` as `android` and `>= 600dp` as `android-tablet`, toggling `html.android-native-tablet` live on fold/unfold.
- **Keystore-backed encrypted `ServerStore`**: `EncryptedServerStorePersistence` uses Google Tink AEAD (`AES256_GCM`) with an Android Keystore master key (`android-keystore://pocketagent_server_store_master_key`), storing wrapped keysets in `pocketagent_tink_keyset_prefs` and ciphertext atomically in `noBackupFilesDir/server_store.enc`. `AndroidManifest.xml` sets `android:allowBackup="false"` alongside explicit exclusions in `res/xml/backup_rules.xml` and `res/xml/data_extraction_rules.xml` covering Tink keysets, App Lock prefs, and Chromium WebView cookies/storage.
- **Biometric App Lock & `FLAG_SECURE`**: `AppLockManager` uses `BiometricPrompt` with `BIOMETRIC_STRONG | DEVICE_CREDENTIAL` (requiring fresh authentication to both enable and disable App Lock), locks automatically via `ProcessLifecycleOwner` `ON_STOP` (ignoring configuration changes and BiometricPrompt focus shifts), and coordinates `WindowManager.LayoutParams.FLAG_SECURE` in `MainActivity` whenever locked (and proactively on `onUserLeaveHint()` when enabled) so screenshots and Recents thumbnails never leak content. `LockScreenOverlay` blocks touches and absorbs hardware/gesture Back presses.
- **Origin-locked persistent Chromium `WebView`**: `PocketWebViewController` configures `CookieManager` (`setAcceptCookie(true)`, `setAcceptThirdPartyCookies(webView, false)`, explicit `flush()` on `onPageFinished`, `setAuthenticated`, `onPause`, and `onStop`), installs `assets/BridgeScript.js` via `WebViewCompat.addDocumentStartJavaScript` strictly on `originGuard.allowedOriginRules()`, and listens via `WebViewCompat.addWebMessageListener` (`__pocketAgentAndroidChannel`) strictly on `originGuard.allowedOriginRules()`. External HTTP(S) links and cross-origin redirects are handed off to Chrome Custom Tabs (`CustomTabsIntent`, denied while locked); non-HTTP(S) schemes are blocked. `onReceivedSslError` always cancels and renders `ConnectionBanner` with User CA setup guidance; `res/xml/network_security_config.xml` trusts both `system` and `user` CAs.

## Shared Web Bridge & CSS Generalization (`apps/web/`)

- `NativePlatform` in `apps/web/src/native-bridge.ts` includes `'ios' | 'ipados' | 'macos' | 'android' | 'android-tablet'`. Regular browsers remain a strict zero-overhead no-op (`window.__pocketAgentNative === undefined`).
- `apps/android/app/src/main/assets/BridgeScript.js` tags `document.documentElement` with `android-native` (and `android-native-tablet` on tablet / unfolded foldable layouts) strictly on the allowed main-frame origin at document start. Web source files never add `ios-native` or `android-native`.
- `apps/web/src/styles.css` generalizes bottom-dock clearance (`--native-dock-inset` + `--safe-bottom`) for both `html.ios-native[data-native-dock='visible']` and `html.android-native[data-native-dock='visible']`, and `getNativeDockBottomReserve()` in `apps/web/src/components/annotations/helpers.ts` supports both hosts so future Android native chrome overlays share the exact same Notes/floating-UI clearance without affecting desktop or mobile browsers.

## Invariants

- `apps/android/` must never contain a `package.json`.
- Never auto-approve tool approvals, permissions, or untrusted deep-link server connections.
- Never bypass TLS (`SslErrorHandler.proceed()` is forbidden); rely on Android User Certificates via `network_security_config.xml`.
- Keep zero secrets in Android logs, notifications, backups, or `ServerProfile` metadata.
- Every new `BridgeMessage` subclass must be explicitly classified in `AppLockPolicy.evaluate(bridgeMessage, isLocked)` (exhaustive `when`, no `else` fallback).
- Subsequent Wave 1 tickets (PA-369..PA-386) should place pure business logic, validators, and state machines in `:core` (`com.shifamily.pocketagent.core`) with fast `:core:test` coverage, and keep Android/Compose UI in `:app` (`com.shifamily.pocketagent`).
