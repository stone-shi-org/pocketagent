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
- **`BridgeMessage.kt`** — `BridgePlatform` (`android`, `android-tablet`), `BridgeCapabilities` (21 flags mirroring `apps/web/src/native-bridge.ts`; `forAndroidPhase1(supportsMultiWindow, supportsNativeInk)` enables `localNotify`, `audioSession`, live `multiWindow`, and live `pencilKit`), `BridgeBootstrapConfig`, and `BridgeMessageDecoder` (64 KB UTF-8 cap, main-frame + `OriginGuard` check, strict key allowlists, including `openNativeInkSheet`).
- **`NativeInkPolicy.kt`** — Pure-JVM validation (`NativeInkRequestValidator`), padded/pixel-capped export geometry (`NativeInkExportGeometry`), W3C `tiltX`/`tiltY` + pressure normalization (`NativeInkNormalizer`), tablet/foldable/stylus support classification (`NativeInkDeviceSupportPolicy`), palm rejection rules (`NativeInkPalmRejectionPolicy`), and bounded in-memory undo/redo history (`NativeInkHistoryStack`) for PA-370.
- **`DeviceLayoutPolicy.kt`** — `DeviceLayoutClassifier` and `DeviceLayoutProfile` mapping WindowManager bounds and `FoldingFeature` (`FLAT`, `HALF_OPENED` tabletop/book) across `pixel`, `fold` (`closed`/`open`/`half`), and `tablet` layouts to drive live `capabilities.multiWindow` and `platform`.
- **`WindowLaunchRequest.kt`** — `WindowLaunchRequest` and `URLRoutingPolicy` classifying `window.open` / `target="_blank"` / bridge `openWindow` into adjacent Split-Screen launches (`OpenAdjacentWindow`), phone in-app sheets (`PresentInAppSheet`), in-place navigation, Chrome Custom Tabs, or system `mailto:`/`tel:` handoff.
- **`HardwareKeyCatalog.kt`** — Closed hardware shortcut catalog (`Esc`, `Ctrl+C/D/Z/L/R`, `Ctrl+K`, `Ctrl+R`, `Ctrl+Shift+S`, `Ctrl+[`, `Ctrl+N`, plus `Meta` aliases for Bluetooth keyboards) with `isTerminalFocused` context resolution for `Ctrl+R` / `Ctrl+K`, non-empty discoverability titles, and full App Lock blocking.
- **`DeepLink.kt` & `DeepLinkRouter.kt`** — `PocketAgentDeepLink` (`pocketagent://`) parser (zero-secret QR pairing, never auto-connecting), `DeepLinkRouter` mapping `agents`, `notes`, `daily-note`, `ink`, `native-capture`, `voice`, `inbox`, and legacy `#/notes-breakout/` / `#/ink-breakout/` routes to safe canonical `#/...` hash routes, and per-server `LastRouteStore`.
- **`AudioFocusPolicy.kt`** — Thread-safe `AudioFocusLeaseTracker` ref-counting voice/mic leases across independent windows (`MainActivity` + `BreakoutActivity`) with `releaseAll()` on App Lock.
- **`DownloadPolicy.kt`** — `FilenameSanitizer` (path-traversal stripping, RFC 5987 `filename*=` + `filename=` `Content-Disposition` parsing, 200-char extension-preserving cap) and `DownloadRequestValidator` enforcing same-origin + unlocked download gates.
- **`NotificationPolicy.kt`** — `NotificationChannelSpec` (`pocketagent_approvals`, `pocketagent_sessions`) and `NotificationPolicy.buildGenericAlert` enforcing strictly generic notification text (zero commands, diffs, prompts, transcripts, or file paths) and API 33+ `POST_NOTIFICATIONS` checks.
- **`AppLockPolicy.kt`** — Exhaustive gating over `BridgeMessage`, `PocketAgentDeepLink`, and `AppLockGatedEvent` (including `DOWNLOAD`, `KEY_COMMAND`, `WINDOW_CREATION`), bounded capacity-1 `DeferredUnlockBuffer` (`DeepLink` + `NotificationTap`), toggle authentication requirements, and `shouldSetFlagSecure(isLocked)`.

### `:app` (`com.shifamily.pocketagent`)

Multi-window Jetpack Compose + Material 3 shell (`MainActivity` + non-exported `BreakoutActivity`, both `: AppCompatActivity`):

- **Tablet & foldable multi-window breakouts / posture tracking (PA-369)**: Both `MainActivity` and `BreakoutActivity` declare `android:resizeableActivity="true"` and `android:configChanges="orientation|screenSize|screenLayout|smallestScreenSize|keyboard|keyboardHidden|uiMode|density"` so folding/unfolding, rotating, or entering Split-Screen preserves the live `WebView` without reload. `rememberDeviceLayoutProfile()` observes Jetpack `WindowInfoTracker` (`FoldingFeature`) + `WindowMetricsCalculator` (current & max display bounds) to classify `phone` / `fold-closed` / `fold-open` / `fold-tabletop` / `fold-book` / `tablet`, toggling `html.android-native-tablet`, `data-android-posture`, `bridge.platform`, and `capabilities.multiWindow` live via `__pa_android_layout_sync`. `MultiWindowLauncher` opens Notes/Ink Breakouts and Agent sessions in adjacent Split-Screen windows (`FLAG_ACTIVITY_LAUNCH_ADJACENT | FLAG_ACTIVITY_NEW_TASK | FLAG_ACTIVITY_MULTIPLE_TASK`) on tablets and unfolded foldables, falling back to a dismissible `InAppWebSheet` on phones / closed foldables.
- **Hardware keyboard capture (PA-369)**: `HardwareKeyRouter` wires the closed `HardwareKeyCatalog` into `Activity.dispatchKeyEvent`, `Activity.onKeyShortcut`, Compose `Modifier.onPreviewKeyEvent`, and Android's `Meta+/` `onProvideKeyboardShortcuts` HUD with per-event deduplication, dispatching `OriginGuard`-checked `pocketagent:native-key` (`cancelable: true`) with web fallback and blocking all routing (plus clearing WebView focusability) while App Lock is active.
- **AudioFocus & voice routing (PA-369)**: Process-scoped `AudioFocusManager` manages ref-counted `audioSession` leases per window using `AudioFocusRequest` (`USAGE_VOICE_COMMUNICATION`, `CONTENT_TYPE_SPEECH`, `AUDIOFOCUS_GAIN_TRANSIENT`), `MODE_IN_COMMUNICATION`, and API 31+ `availableCommunicationDevices` / `setCommunicationDevice` (preferring BLE Audio -> Bluetooth SCO -> USB/wired headset -> speaker), cleanly releasing on window teardown or App Lock.
- **Authenticated downloads (PA-369)**: `WebView.setDownloadListener` routes same-origin downloads through `AuthenticatedDownloadManager` (`OkHttp` with `followRedirects(false)`, manual `SameOriginRedirectPolicy` checks before attaching Chromium `CookieManager` cookies on every hop, and `FilenameSanitizer`) streaming atomically into scoped `MediaStore.Downloads` (`IS_PENDING`) with a 1-tap `"Save As…"` Android SAF (`ACTION_CREATE_DOCUMENT`) export action in `DownloadBanner`. Cross-origin downloads never receive PocketAgent session cookies and are handed off to Chrome Custom Tabs.
- **Deep links & local notifications (PA-369)**: `MainActivity` routes `pocketagent://` VIEW intents and notification tap intents through `DeepLinkRouter` + `DeferredUnlockBuffer` (deferring safely while App Lock is active). `LocalNotificationManager` registers `pocketagent_approvals` (HIGH) and `pocketagent_sessions` (DEFAULT) channels (`VISIBILITY_PRIVATE`), enforces strictly generic text via `NotificationPolicy` (never auto-approving), and requests `POST_NOTIFICATIONS` once on API 33+.
- **Optional Jetpack Ink stylus benchmark sheet (PA-370)**: `ink/` (`NativeInkSheet`, `NativeInkCanvasView`, `NativeInkExporter`, `StylusCapabilityDetector`) uses `androidx.ink:1.0.0` (`InProgressStrokesView` front-buffered rendering, `StockBrushes`, `CanvasStrokeRenderer`, `Intersection.intersects`) + `androidx.input:input-motionprediction:1.0.0` (`MotionEventPredictor`) with stylus palm rejection, pen/highlighter/eraser tools, and undo/redo. Advertises `capabilities.pencilKit` live on tablets, unfolded/half-opened foldables, and stylus-equipped devices (wired into `RootShellScreen`, `BreakoutActivity`, and `InAppWebSheet`); exports strictly in-memory 8-bit sRGB PNG (`Bitmap.Config.ARGB_8888`, `ColorSpace.Named.SRGB`) + normalized vector JSON over `OriginGuard`-checked `pocketagent:native-ink-result`, never writes raw drawings to disk, leaves note state untouched on Cancel, and is denied/dismissed immediately while App Lock is active.
- **Keystore-backed encrypted `ServerStore`**: `EncryptedServerStorePersistence` uses Google Tink AEAD (`AES256_GCM`) with an Android Keystore master key (`android-keystore://pocketagent_server_store_master_key`), storing wrapped keysets in `pocketagent_tink_keyset_prefs` and ciphertext atomically in `noBackupFilesDir/server_store.enc`. `AndroidManifest.xml` sets `android:allowBackup="false"` alongside explicit exclusions in `res/xml/backup_rules.xml` and `res/xml/data_extraction_rules.xml` covering Tink keysets, App Lock prefs, and Chromium WebView cookies/storage.
- **Biometric App Lock & `FLAG_SECURE`**: `AppLockManager` uses `BiometricPrompt` with `BIOMETRIC_STRONG | DEVICE_CREDENTIAL` (requiring fresh authentication to both enable and disable App Lock), locks automatically via `ProcessLifecycleOwner` `ON_STOP` (ignoring configuration changes, Split-Screen launches, and BiometricPrompt focus shifts), releases `AudioFocusManager` + cancels active downloads, and coordinates `WindowManager.LayoutParams.FLAG_SECURE` across both `MainActivity` and `BreakoutActivity`. `LockScreenOverlay` blocks touches and absorbs hardware/gesture Back presses.
- **Origin-locked persistent Chromium `WebView`**: `PocketWebViewController` configures `CookieManager` (`setAcceptCookie(true)`, `setAcceptThirdPartyCookies(webView, false)`, explicit `flush()` on `onPageFinished`, `setAuthenticated`, `onPause`, and `onStop`), installs `assets/BridgeScript.js` via `WebViewCompat.addDocumentStartJavaScript` and `WebViewCompat.addWebMessageListener` (`__pocketAgentAndroidChannel`) strictly on `originGuard.allowedOriginRules()` **once per `(profileId, allowedOrigin)`** (never removing/re-adding mid-navigation on posture updates, which triggers a Chromium WebView 149 native `SIGSEGV` in `libwebviewchromium.so`), captures `window.open` / `target="_blank"` via `WebView.WebViewTransport` + temporary JS-disabled `WebView`, hands external HTTP(S) links to Chrome Custom Tabs (denied while locked), blocks non-HTTP(S) schemes, and strictly cancels `onReceivedSslError` (`network_security_config.xml` trusts `system` + `user` CAs).

## Shared Web Bridge & CSS Generalization (`apps/web/`)

- `NativePlatform` in `apps/web/src/native-bridge.ts` includes `'ios' | 'ipados' | 'macos' | 'android' | 'android-tablet'`. Regular browsers remain a strict zero-overhead no-op (`window.__pocketAgentNative === undefined`).
- `apps/android/app/src/main/assets/BridgeScript.js` tags `document.documentElement` with `android-native` (and `android-native-tablet` on tablet / unfolded foldable layouts) strictly on the allowed main-frame origin at document start. Web source files never add `ios-native` or `android-native`.
- `apps/web/src/styles.css` generalizes bottom-dock clearance (`--native-dock-inset` + `--safe-bottom`) for both `html.ios-native[data-native-dock='visible']` and `html.android-native[data-native-dock='visible']`, and `getNativeDockBottomReserve()` in `apps/web/src/components/annotations/helpers.ts` supports both hosts so future Android native chrome overlays share the exact same Notes/floating-UI clearance without affecting desktop or mobile browsers.

## Invariants

- `apps/android/` must never contain a `package.json`.
- Never auto-approve tool approvals, permissions, or untrusted deep-link server connections.
- Never bypass TLS (`SslErrorHandler.proceed()` is forbidden); rely on Android User Certificates via `network_security_config.xml`.
- Keep zero secrets in Android logs, notifications, backups, or `ServerProfile` metadata.
- Never remove/re-add `WebViewCompat` `WebMessageListener` or `DocumentStartJavaScript` during active navigations for layout/posture updates on the same origin; register once per `(profileId, allowedOrigin)` and sync posture/capabilities live via `__pa_android_layout_sync`.
- Every new `BridgeMessage` subclass must be explicitly classified in `AppLockPolicy.evaluate(bridgeMessage, isLocked)` (exhaustive `when`, no `else` fallback).
- Subsequent Wave 1 tickets (PA-369..PA-386) should place pure business logic, validators, and state machines in `:core` (`com.shifamily.pocketagent.core`) with fast `:core:test` coverage, and keep Android/Compose UI in `:app` (`com.shifamily.pocketagent`).
