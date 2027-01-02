# Native iOS app: toolchain and workflow

The native iPhone/iPad client lives in `apps/ios` (`com.shifamily.pocketagent`, iOS 17 / iPadOS 17, universal). It is
built and tested on Linux through the `x86sim` MCP server during development; Xcode on macOS (`project.yml` +
`scripts/generate.sh`) handles real-device installs (`FreeDev`, free Personal Team) and releases (`PaidRelease`).
Everything marked *verified* was run on homesrv on 2026-12-23.

## Where things run

The toolchain (Swift 6.4.4, the iOS 27.3 SDK, xtool, the simulators) is installed on **homesrv**, not in the
agent container. `swift`, `xcodebuild`, `xcrun` and `x86sim` do not exist in the container, so do not look for or
install them: use the MCP tools. They run on homesrv, so every path must exist there too. Anything under
`/data/homes/stoneshi/src` has the same path on both sides; `/tmp` and `/home/pocketagent` do not.

## The loop

| Step | MCP tool |
| --- | --- |
| Is the toolchain ready? | `dev_status` (`ready_sim`) |
| Boot a device that is off | `sim_start` |
| Compile only | `dev_build` with `project` |
| Build, install, launch | `dev_run` with `project` (absolute path) and `phone` |
| Unit tests | `xctest_run` with `spm` (the package path) and `phone` |
| Read and drive the screen | `snapshot`, `tap`, `type`, `scroll_to`, `wait_for`, `screenshot` |
| Crash or unexpected exit | `app_logs` with `bundle_id` |

Devices are `iphone` and `ipad`; pass `phone` on every call. They are shared with other agents, see the x86sim
section of `CLAUDE.md`. Before calling a UI change done: run it, exercise it, and look at it on `iphone`, then on
`ipad` in portrait and landscape. Report anything that was not checked.

## Project layout

Use a SwiftPM package with an `xtool.yml`, not an `.xcodeproj`. Swift Build, which `.xcodeproj` needs, is not
installed.

- **Keep the `@main` target nearly empty and put everything else in library targets** (*verified*). A test target
  that depends on the target containing `@main` fails to link with `duplicate symbol: main`. Tests depend on the
  library targets only.
- The package has exactly one library *product*, the app; other targets are plain targets, not products.
- Swift Testing (`import Testing`, `@Test`) works (*verified*). The "Executed 0 tests" line in the output is
  XCTest's own count; read the `Test session results` summary instead.
- Give controls an `accessibilityIdentifier`. `snapshot` and `tap` use it, and VoiceOver support comes with it.
- Bundled resources used by both toolchains (such as `Sources/PocketAgentUI/Resources/BridgeScript.js`) are declared via
  `resources: [.copy(...)]` in `Package.swift` (loaded via `Bundle.module` under `#if SWIFT_PACKAGE`) and explicitly
  excluded from the static library / added with `buildPhase: resources` on the app target in `project.yml` (loaded
  via `Bundle.main` in Xcode builds).
- Do not commit `.build/` or `xtool/`; both are build output.

A minimal working example is in `/data/x86sim/samples/HelloApp` on homesrv (not visible from the container).

## Talking to the server

- `packages/protocol` stays the single source of truth. Swift cannot import the Zod schemas, so Swift models are a
  second copy: when a frame or body changes, change both in the same piece of work, and test the Swift decoding
  against JSON produced from the protocol package. Unknown event types must be ignored, not crash the app.
- Follow the protocol version rules in [sessions.md](sessions.md). A mismatch is a per-host state.
- The approval invariants in [approvals.md](approvals.md) apply unchanged: no default answer, no timeout, and
  skipped approvals are always disclosed. That includes notification actions and widgets.
- **Native APNs push & lock-screen actions (PA-337):**
  - `Resources/PocketAgent-PaidRelease.entitlements` enables `aps-environment` and
    `com.apple.developer.usernotifications.time-sensitive` on the `PaidRelease` Xcode configuration only;
    `FreeDev` and `xtool.yml` remain free of paid entitlements.
  - `PocketAgentAppDelegate` forwards APNs tokens to `RemotePushManager`, which persists the hex token, opaque
    per-server `serverId` mappings (fetched from `GET /api/push/status` `native.serverId`), and any failed
    unregister retries in Keychain (never `UserDefaults` or logs), syncing via `POST /api/push/native/{register,unregister}`
    using the active server's `HttpOnly` session cookie from `WKWebsiteDataStore.default().httpCookieStore`. Logging out,
    revoking a session, switching servers, or deleting a server unregisters the token (retrying transient failures).
  - `APPROVAL_CATEGORY` defines `Allow` (`.authenticationRequired`), `Deny` (`[.authenticationRequired, .destructive]`),
    and `Open` (`.foreground`) for remote approvals carrying an `approvalId`. Approval alerts without an `approvalId`
    (web-originated local notifications and remote `AskUserQuestion` prompts) use `APPROVAL_OPEN_CATEGORY` (foreground
    `Open` only) so tapping always brings the app forward instead of silently stalling. After Face ID / Touch ID /
    passcode authentication, `Allow` / `Deny` submits directly over `URLSession` ONLY when the payload's opaque
    `serverId` (or local `origin`) matches a saved, non-detaching server; HTTP `404` is treated as `.alreadyResolved`
    only when server identity matched. Mismatches, unverified payloads, re-auth (`401`/`403`), `AskUserQuestion` (`409`),
    and missing `approvalId` fall back to deep-linking (gated by `AppLockPolicy`) plus a background notice without
    dismissing the approval as resolved.
  - Backend and Hub (`packages/node-kit/src/apns.ts`) support direct HTTP/2 APNs (ES256 JWT cached 50 min from a
    boot-time `.p8` key) and stateless HTTPS relay forwarding, auto-prune `410 Unregistered` / `BadDeviceToken`, and
    strip all dynamic alert text (only fixed generic strings + opaque `url`, `hostId`, `sessionId`, `approvalId`, `kind`).
- **Share Sheet, Widgets, Live Activities & TestFlight (PA-338, `PaidRelease`):**
  - `project.yml` adds `PocketAgentShareExtension` (`com.shifamily.pocketagent.share`), `PocketAgentWidgetsExtension`
    (`com.shifamily.pocketagent.widgets`), and the `PocketAgentPaid` distribution target/scheme (`PaidRelease` only).
    The `PocketAgent` target/scheme (`FreeDev`) and `Package.swift`/`xtool` remain single-target and free of paid
    entitlements.
  - App Group `group.com.shifamily.pocketagent` holds only non-secret `ServerProfile` metadata, cached host/vault IDs,
    counts-only widget snapshots, and queued offline captures (`capture-queue/`, deleted immediately after flush/discard).
    **Never** store terminal logs, chat transcripts, chat titles, or secrets there. Session cookies are mirrored strictly
    into Keychain access group `$(AppIdentifierPrefix)com.shifamily.pocketagent.shared`
    (`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`) on `PaidRelease` and cleared on logout or server removal.
  - `OfflineCaptureQueueStore` synchronizes mutations across the main app and Share Extension with `NSLock` + POSIX
    `flock` on `capture-queue/queue.lock`, re-reading `queue.json` under the lock on every mutation. Orphaned attachment
    pruning runs under the same lock with a 300 s grace period and aborts when the index is unreadable/corrupt; corrupt
    `queue.json` files are quarantined to `queue.corrupt-<epochMs>-<shortUUID>.json` instead of being treated as empty.
    Interrupted uploads are recovered only after a 180 s stale window so active sibling-process uploads are not stolen.
    Queued retries preserve `captureID`, `plannerChatID`, and already-uploaded `uploadedAttachmentID`s (clearing stale
    IDs on `404` / `attachment_not_found`), and connectivity failures (offline, timeout, unreachable host; excluding TLS
    errors) back off and pause flush without counting toward the 5-attempt cap.
  - Widgets reuse the existing lightweight counts-only authenticated endpoints `GET /api/agents/summary` (standalone)
    and `GET /api/hub/agents/summary` (Hub) — zero new summary endpoints, zero drift from the Kanban board.
  - Live Activities are driven from `apps/web/src/agent/live-activity.ts` (strict no-op outside the native bridge;
    fixed generic titles `Coding Agent`, `Pocket Agent`, `CI Build`; active CI activities capped at 4) via
    `AgentPane`, `PlannerChatPane`, `App`, and `DesktopShell`. `LiveActivityManager` stays Swift 6 `Sendable`-safe by
    confining non-`Sendable` `Activity` handles inside `nonisolated static` helpers and passing only `activityID: String`
    across tasks. Remote push-to-update adds `POST /api/push/native/live-activity/{register,unregister}` (cookie/Hub only,
    refused for external tokens and `/mcp`, never proxied via `/h/<id>/api/push/*`, 12 h TTL, cleared on logout/session
    revocation; Hub normalizes omitted or `'local'` `hostId` to the default host registry ID) backed by
    `native_live_activity_tokens` and reusing `NativePushService` (`apns-push-type: liveactivity`, topic
    `<bundleId>.push-type.liveactivity`, coalescing duplicate consecutive updates). Non-notifying lifecycle transitions
    (approval requested/resolved → `running`, turn complete/exit even when clients are attached, CI state changes
    including expiry to `no-build` and `>= 10%` running progress deltas) emit over `PushService.emitLiveActivity` /
    `subscribeLiveActivities` (separate from `subscribeEvents` alerts) and stream as named `event: live-activity` SSE
    frames on `GET /api/push/events` parsed by Hub `PushNotificationRelay`. Payloads carry only fixed generic
    `statusLabel` strings, closed-enum phases, and numeric counts/Unix-epoch-second timestamps.
  - Required-reason API manifests (`PrivacyInfo.xcprivacy`, declaring `NSPrivacyTracking = false`, `CA92.1` for
    `UserDefaults`, and `C617.1` for file timestamps) live in `Resources/`, `Extensions/ShareExtension/`, and
    `Extensions/WidgetExtension/` and are wired into `project.yml` as `buildPhase: resources` only (never bundled by
    `Package.swift`/`xtool`).
  - `apps/ios/scripts/archive-testflight.sh` + `Resources/ExportOptions-TestFlight.plist.template` automate repeatable
    `mbp` `PaidRelease` archive/export (macOS-only guard; never `x86sim dev_ship`; no committed Team IDs or secrets).
    See `apps/ios/README.md` for the temporary `apps/ios/build/paid-check/` `x86sim dev_build` sanity check that compiles
    `PAID_RELEASE`-guarded sources and both extensions against the iOS simulator SDK's `ActivityKit`/`WidgetKit` before
    moving to `mbp` (it checks Swift compilation only, not XcodeGen/`project.yml` wiring, entitlements, or rendering).
- **Native PencilKit ink latency spike (PA-336):**
  - `Sources/PocketAgentUI/PencilSpike/` (`NativeInkSheetView`, `NativeInkCanvasRepresentable`, `NativeInkExporter`) is
    guarded with `#if canImport(PencilKit)` (no paid entitlements; `FreeDev` compatible) and `Sources/PocketAgentCore/NativeInk.swift`
    holds the Foundation-only request validation, export geometry, and W3C `tiltX`/`tiltY` normalization logic.
  - `capabilities.pencilKit` is `true` only on iPad when `PencilKit` is importable. `openNativeInkSheet` returns a
    high-DPI 8-bit sRGB PNG (`data:image/png;base64,...` to match `APP_CSP` `img-src 'self' data:`) plus optional
    normalized vector stroke JSON over `pocketagent:native-ink-result` after re-checking `OriginGuard`. Raw drawings stay
    strictly in memory and are never written to disk; **Cancel** leaves note state untouched. Real-iPad benchmark
    protocol and unfilled findings/go-no-go template live in `apps/ios/README.md`.
- **Native `PDFView` + `PencilKit` 120 Hz annotation layer & Apple Pencil Pro gestures (PA-355, `FreeDev` + `PaidRelease`):**
  - *Gate note:* The PA-336 real-iPad benchmark gate was waived by the user on 2026-12-28 (without fabricating physical hardware numbers or modifying the PA-336 results template in `apps/ios/README.md`).
  - *Foundation-only Core (`Sources/PocketAgentCore/NativePdfInk.swift`):* Implements exact bidirectional coordinate transforms (`PdfPageGeometry`, `PdfInkCoordinateTransform`) mapping between raw unrotated bottom-left `PDFPage.bounds(for: .cropBox)` (supporting non-zero origins), upright normalized `[0, 1]` coordinates, `InkNotebookView` Schema v2 top-left PDF points, and zoomed per-page `PKCanvasView` overlays across `0°/90°/180°/270°` rotations and arbitrary zoom scales (`0.25×–16×`), including stroke-width zoom invariance, bounding-rect conversion for `PDFPage.selection(for:)`, and exact `tiltX`/`tiltY` ↔ `altitudeRad`/`azimuthRad` round-trips. `PdfInkVectorCodec` reuses PA-336's `NativeInkNormalizer` to reconcile strokes against seeded pages (preserving original stroke IDs, generating fresh IDs for new strokes, and emitting `deletedStrokeIds` tombstones for erased strokes) and converts cleanly to/from `.annotations/` Schema v1 (`NoteAnnotationInkV1Data`) and Ink Notebook Schema v2. `PencilProGestureStateMachine` and `PdfSqueezePaletteLayout` model squeeze phases, hover poses, double-tap eraser toggles (with 120 ms dual-delegate deduplication), viewport clamping, and strict `AppLockPolicy` refusal (`allowsNativePdfInkPresentation`, `allowsNativePdfInkDownload`, `allowsPencilProSqueezeAction`). `PdfInkTempStaging` validates `%PDF-` magic headers and the 50 MiB cap (`PdfInkLimits.maxPdfBytes`), writes transient files strictly inside `<tmp>/PocketAgentPdfInk/<uuid>/` with `.completeFileProtectionUntilFirstUserAuthentication` / `0600` permissions, and removes them immediately on close, cancel, save, App Lock, logout, server switch, or startup orphan sweep.
  - *iPad UI & Bridge (`Sources/PocketAgentUI/NativePdfInkView.swift`, `NativeBridgeHandler.swift`, `PocketWebViewController.swift`, `BridgeScript.js`, `MacApp/MacShellWindowView.swift`):* Guarded with `#if canImport(PDFKit) && canImport(PencilKit)` (iPad only; `capabilities.pdfInk = true` on iPad, `false` on iPhone/macOS/regular browsers; zero paid entitlements). Downloads authenticated vault PDFs strictly same-origin (`OriginGuard` + cross-origin redirect refusal + `MTLSChallengeHandler` + WebView session cookies, `URLSessionConfiguration.ephemeral`, `urlCache = nil`), mounts transparent per-page `PKCanvasView` overlays via `PDFPageOverlayViewProvider` with `PDFView.isInMarkupMode = true` for 120 Hz predicted-touch ink and native palm rejection (`PdfPageSeedTracker` pauses drawing on unseeded remote pages until `GET [/h/<hostId>]/api/notes/vaults/:id/notebooks/page` finishes, blocks editing on `state == "invalid"` pages, and falls back to additive-only `seedComplete: false` export on transient fetch error so unseen existing strokes are never deleted), restricts `PKToolPicker` to the whole-stroke vector eraser (`PKToolPickerEraserItem(type: .vector)` on iPadOS 18+ plus runtime coercion on iPadOS 17.x, with `PKStroke.maskedPathRanges` defense-in-depth on export) so erased ink never reappears after round-trip sync, and attaches `UIPencilInteraction` (`#available(iOS 17.5, *)` squeeze → compact PocketAgent action palette with **Highlight → Annotate**, **Ask AI about circled region**, **Fast AI Translate**, and **Tool Picker**; double-tap preserves eraser toggle; passive `UIHoverGestureRecognizer` tracks hover location without disrupting native hover preview). `PdfInkSessionBox` uses `NativePdfInkCompletionGate.beginFinish()` before dismissing via `host.presentingViewController` so both child confirm sheets and the full-screen annotator dismiss atomically without `viewDidDisappear` pre-empting the saved result. Multi-page results and optional 8-bit sRGB cropped region PNGs return via `OriginGuard`-checked `callAsyncJavaScript` (`BridgeJSON.safeAsyncDispatchScriptBody`, event `pocketagent:native-pdf-ink-result`), keeping per-window modal state isolated in `PocketWebViewController`.
  - *Web Round-Trip (`apps/web/src/native-bridge.ts`, `apps/web/src/notes/native-pdf-ink.ts`, `InkNotebookView.tsx`, `NotesVaultPage.tsx`):* Strict no-op in regular browsers. Wired into PDF-backed `InkNotebookView` notebooks (**PDF Pencil**, plus an **Annotations** side panel displaying `.annotations/` highlights/remarks with `Page N` jump buttons) and standalone vault PDF previews in `NotesVaultPage` (**Annotate PDF (Apple Pencil)**, e.g. Knowledge Studio arXiv papers). Never modifies underlying `.pdf` files; derives standalone companion `.ink.md` candidates via `buildNewInkNotebookPaths`, verifies each candidate's manifest (`background.kind === 'pdf'` resolving to the exact PDF path, preserving exact on-disk casing and falling back to suffixed `<title> (2).ink.md` on paper/planner/other-PDF/normalized-name collisions including 409 retries), merges strokes by ID (preserving existing strokes unless explicitly listed in `deletedStrokeIds` with `seedComplete !== false`), persists pages through `InkPageSaveQueue` (preserving stickers, text boxes, and all tombstone arrays with 409 merge-and-retry and honest partial-failure reporting), and persists schema-valid `anchorType: 'text'` Highlight → Annotate entries (including non-empty region descriptions for region-only highlights) into `.annotations/` with `baseVersion` optimistic concurrency, 409 refetch-and-retry, and fail-closed `state === 'invalid'` protection. Manual real-iPad & Simulator verification checklist lives in `apps/ios/README.md`.
- **VisionKit document scanner, on-device CoreSpotlight & iPad hold-`⌘` shortcut HUD (PA-349, `FreeDev` + `PaidRelease`):**
  - `DocumentScanner.swift` (Core validation/sizing) + `DocumentScannerView.swift` (`#if canImport(VisionKit)`, zero
    paid entitlements, reuses `NSCameraUsageDescription`) advertise `capabilities.documentScanner` and convert scanned
    pages strictly in memory to bounded PDF or JPEG payloads (max 20 pages, 12 MiB raw bytes) returned over
    `pocketagent:native-scan-result` after re-checking `OriginGuard`. Never writes raw scans to disk; Cancel leaves UI
    untouched; denied (or dismissed cleanly) while App Lock is active. Wired into `NotesQuickCaptureSheet` and
    `PromptBox`'s `AttachButton` picker (hidden / strict no-op in regular browsers).
  - `SpotlightIndex.swift` (Core validation, domain codec, activity parser, in-memory `SpotlightSyncState`) +
    `SpotlightIndexManager.swift` (`#if canImport(CoreSpotlight)`, strictly on-device, zero iCloud sync) are gated
    behind the opt-in **Index Titles in Spotlight** toggle in `ServerSwitcherView` (off by default).
    `syncSpotlightItems({ serverId, items })` (max 100 items, 64 KB UTF-8 JSON budget with web-side opaque SHA-256
    item IDs and lowest-priority tail trimming) accepts **only** `{ id, kind, title, route }` for saved servers, recent
    note titles, and project/workspace names under `com.shifamily.pocketagent.server.<serverId>`, rejecting payloads
    with disallowed body/secret/transcript/prompt/terminal fields and skipping invalid/oversized/secret-like items
    per-entry so one bad entry never discards valid siblings. When disabled or locked, native buffers only the latest
    validated request per server strictly in memory (never persisted, never indexed while locked) and flushes it plus
    dispatches `OriginGuard`-checked `pocketagent:native-spotlight-resync` once enabled and unlocked. Wipes the
    server's domain, clears buffered syncs, and skips logged-out servers immediately on logout, server deletion, or
    disabling the toggle. `CSSearchableItemActionType` activities route via `DeepLinkRouter` and defer in
    `DeferredUnlockBuffer` while locked.
  - `HardwareKeyCatalog.swift` (Core) + `HardwareKeyRouter.swift` + `PocketAgentMenuCommands.swift` (wired in
    `PocketAgentApp.swift`) annotate every shortcut with a non-empty `discoverabilityTitle` and group them into native
    *PocketAgent*, *Navigation* (`⌘K`, `⌘R`, `⌘⇧S`, `⌘[`), *Session* (`Esc`, `Ctrl+C/D/Z/L/R`), and *Window* (`⌘N`,
    iPad) menus for iPadOS's hold-`⌘` shortcut HUD and menu bar, all blocked while App Lock is active.
- **Native haptics, `html.ios-native` frosted glass, View Transitions & smart swipe-back (PA-347, `FreeDev` + `PaidRelease`):**
  - `HapticsManager.swift` (pre-prepared `UIImpactFeedbackGenerator` / `UISelectionFeedbackGenerator` /
    `UINotificationFeedbackGenerator`) handles `haptic(style)` over a strict 7-value closed enum (`light`, `medium`,
    `heavy`, `selection`, `success`, `warning`, `error`), advertised via `capabilities.haptics = true`, denied while
    App Lock is active, and zero-overhead no-op in regular browsers.
  - `BridgeScript.js` tags `document.documentElement` with `ios-native` (and `ios-native-ipad` on iPad) at
    `.atDocumentStart` on the allowed main-frame origin only (never added inside `apps/web`). All frosted-glass rules
    (`-webkit-backdrop-filter: blur(24px) saturate(200%)`, `0.5px` inner specular highlight, capsule geometry,
    `prefers-reduced-transparency` and `prefers-reduced-motion`) live strictly under `html.ios-native` in
    `apps/web/src/styles.css`, preserving the single-panel non-nested `backdrop-filter` invariant on
    `.transcript-glass-panel` / `.turn-header.pinned.docked`.
  - `apps/web/src/agent/ios-navigation.ts` + `useHashRoute.ts` wrap single-column top-level ↔ detail hash transitions
    with direction-aware `document.startViewTransition` (`cubic-bezier(0.32, 0.72, 0, 1)`, 260 ms) under
    `html.ios-native`, keeping internal tab switches, Notes tree selection, Ink drawing, and Terminal interactions
    instantaneous. `PocketWebViewController` keeps `WKWebView.allowsBackForwardNavigationGestures = false` globally and
    drives a left-edge `UIScreenEdgePanGestureRecognizer` (with native edge-chevron indicator and `light` threshold
    haptic dispatching `pocketagent:navigate` `action: 'back'`) via `setSwipeBackEnabled(enabled)` — enabled on safe
    detail routes (Chat, Agent detail, Settings, Providers, Cron/Webhook editor, Search), strictly disabled on Notes
    vaults, Ink notebooks/breakouts, `xterm.js` terminals, `/code/`, home screens, and while App Lock is active.
- **Immutable static asset caching, HTTP compression, persistent `URLCache`, asset prefetch & launch crossfade (PA-346, `FreeDev` + `PaidRelease`):**
  - `packages/node-kit/src/static-caching.ts` shares the `@fastify/static` `setHeaders` policy (`cacheControl: false`;
    `/assets/*` → `public, max-age=31536000, immutable`; `/fonts/*`, `/excalidraw-assets/*`, `/pdfjs-assets/*`,
    `/icon-packs/*` → `public, max-age=604800`; `/`, `/index.html`, `/sw.js`, `/api/*`, `/h/*`, `/code/*` → `no-store`)
    and `@fastify/compress` configuration (Brotli quality 4 + Gzip, 1 KB threshold, `globalDecompression: false`,
    explicitly bypassing SSE streams, WebSockets, `/code/*`, `/h/*`, `/mcp`, and already-compressed binaries such as
    images, PDFs, and `.woff2`) across both `apps/server` and `apps/hub`.
  - `WebCacheManager.configureSharedCache()` installs a persistent 16 MiB memory / 100 MiB disk `URLCache.shared` at
    app launch without moving `WKWebView` onto a custom `WKURLSchemeHandler` URL (preserving `HttpOnly` cookies,
    WebAuthn, relative `/api/` & `/code/` routing, and `OriginGuard`). After `index.html` loads on the configured
    origin, `AssetPrefetcher` (Foundation-only in `PocketAgentCore`) + `WebCacheManager` warm same-origin `/assets/*`
    and `/fonts/*` tags over a cookie-free, redirect-blocking `URLSession`, rejecting `/api/*` and cross-origin URLs.
    Deleting a server evicts its cached assets, and `ServerSwitcherView` exposes **Clear Web Cache** (evicting
    `URLCache.shared` and WebKit disk/memory/fetch caches while preserving `HttpOnly` login cookies).
  - `LaunchSkeletonView` renders generic PocketAgent-palette placeholder chrome (never stale session or terminal text,
    hidden whenever App Lock is active or an error banner shows) and crossfades smoothly into `WKWebView` after the
    first paint frame. `setThemeSurface({ surface: 'light' | 'dark' | 'terminal', backgroundHex: '#rrggbb' })` (strict
    key allowlist and `#RRGGBB` hex validation, allowed while locked as non-UI visual sync) updates
    `WKWebView.underPageBackgroundColor`, `scrollView.backgroundColor`, container/safe-area backgrounds, and
    `preferredStatusBarStyle` when entering single-column dark `TerminalPage` (`#0b0e13`) vs light Chat/Notes.
- **Native SwiftUI glass chrome, Voice HUD with AirPods controls & iPad live status pill (PA-348, `FreeDev` + `PaidRelease`):**
  - Foundation-only validators and state machines live in `Sources/PocketAgentCore/NativeChrome.swift`
    (`NativeDockStateMachine`, `NativeApprovalBannerQueue`, `NativeVoiceHUDStateMachine`,
    `NativeLiveStatusPillStateMachine`), backed in `PocketAgentUI` by `NativeChromeStore`, `PocketGlassSurfaceModifier`
    (`.ultraThinMaterial`, `#if compiler(>=6.2) && os(iOS)` `#available(iOS 26, *) .glassEffect()`, Reduce Transparency
    fallback), `NativeBottomDockView`, `ApprovalBannerView`, `VoiceHUDView`, and `LiveStatusPillView`.
  - Extends `window.__pocketAgentNative` (`capabilities.nativeChrome = true`, strict no-op in regular browsers) with
    strict-allowlist, privacy-minimal messages (`syncNavState`, `showApprovalBanner`, `dismissApprovalBanner`,
    `syncVoiceState`) and `OriginGuard`-checked Native → Web `pocketagent:native-chrome-action` dispatch. Only fixed
    generic labels, closed enums, bounded counts (`0...999`), opaque IDs (`<= 128` chars), and safe relative hash routes
    cross the bridge — never shell commands, diffs, prompts, transcripts, or file paths.
  - `NativeBottomDockView` renders a floating glass capsule (**Home**, **Agents** with pending-approval red badge,
    **Notes**, **Hub** when connected to a Hub, integrated **`...`** Server Switcher, and **Quick `+`** for Notes Quick
    Capture) on authenticated top-level views, collapsing via spring animation on Chat, Terminal, Notes/Ink Breakout,
    soft keyboard open, load error, or App Lock, while syncing `html.ios-native[data-native-dock='visible']` bottom
    safe-area inset clearance strictly while visible.
  - `ApprovalBannerView` slides down at the top with a `warning` haptic when a tool approval arrives while viewing
    Notes, Ink, or another session, displaying fixed generic copy (*"Coding Agent — Approval needed"* /
    *"Pocket Agent — Approval needed"*) with explicit **Open**, **Allow**, and **Deny** buttons wired through existing
    `POST /api/sessions/:id/permissions/:requestId` and `POST /api/planner/chats/:id/approvals/:approvalId` endpoints
    (never auto-approves, zero timers, HTTP `409` question prompts open in-app).
  - `VoiceHUDView` + `AudioSessionManager` (`MPNowPlayingInfoCenter` + `MPRemoteCommandCenter`:
    `togglePlayPauseCommand`, `pauseCommand`, `playCommand`, `stopCommand`) display reactive audio-level bars with
    **Mute/Unmute** and **Stop** and route AirPods stem squeeze / Lock Screen controls strictly while a voice lease is
    held, clearing Now Playing metadata and remote command targets immediately on lease release.
  - `LiveStatusPillView` (iPad) renders a draggable, collapsible corner glass pill inside Notes and Ink Breakout windows
    whenever `runningAgents > 0` or `pendingApprovals > 0`, opening Agents/Approvals in a second iPad Split View window
    (or jumping in-place when multi-window is unavailable).
- **Instant reconnect, Bonjour LAN discovery, Stage Manager titles, OSC52 toast, keep-awake & terminal pinch zoom (PA-350, `FreeDev` + `PaidRelease`):**
  - `NetworkPathState.swift` (Foundation-only `NetworkPathClassifier` + `NetworkPathTransitionTracker`, 250 ms debounce)
    + `NetworkPathObserver.swift` (`Network.NWPathMonitor`) track `satisfied` ↔ `unsatisfied` and interface/route
    switches (Wi-Fi ↔ cellular ↔ VPN/Tailscale `utun`, including underlying interface changes beneath `utun`),
    dispatching `OriginGuard`-checked `pocketagent:network-change` (`{ online, interfaceType, generation }`, deferred
    while App Lock is active) on recovery or switch. `TerminalConnection` & `ConversationWatchConnection`
    (`apps/web/src/api/ws-client.ts`) cancel backoff immediately, replace wedged `CONNECTING` sockets, and probe open
    sockets with `{ type: 'ping' }` (reconnecting with `afterSeq` replay if stale); SSE hooks (`useVaultEvents`,
    `useBrowserContext`, `subscribePlannerChatEvents`) reset backoff and reconnect immediately (strict no-op in regular
    browsers).
  - `BonjourDiscovery.swift` (Foundation-only TXT parser matching `MDNS_TXT_KEYS` + optional `label`/`port` and strict
    URL normalizer rejecting unsafe schemes/ports/hosts) + `BonjourBrowser.swift` (`NWBrowser` for `_pocketagent._tcp`)
    run strictly while `ServerOnboardingView` is open (stopping on dismiss) using `NSBonjourServices` and
    `NSLocalNetworkUsageDescription` declared in both `Info.plist` and `Info-PaidRelease.plist`. Tapping a discovered
    entry pre-fills the URL/name and probes `GET /health` without ever auto-connecting (`apps/server` already
    advertises `_pocketagent._tcp` via opt-in `POCKETAGENT_MDNS_ADVERTISE=true`; Hub advertisement is a follow-up).
  - `ToastPayload.swift` + `ToastOverlayView.swift` handle `showToast({ kind: 'clipboard' | 'info' | 'success', message })`
    (strict allowlist, 120-scalar cap, denied and cleared while App Lock is active). `handleOsc52ClipboardWrite`
    (`apps/web/src/terminal/osc52.ts` / `create-terminal.ts`) fires a `light` haptic and shows a transient 1.6 s
    frosted-glass pill (*"Copied from terminal"*) inside the native shell without ever logging or sending clipboard text.
  - `WindowTitleSync.swift` (`WindowTitleValidator`, `WindowTitleStateMachine`) + `apps/web/src/agent/window-title.ts`
    + `App.tsx` wire `setWindowTitle({ title, subtitle? })` (control chars stripped, 80-scalar cap) to per-scene
    `UIWindowScene.title`/`subtitle`. Allowed as non-UI scene metadata while locked, but strictly redacted to
    `"PocketAgent"` (empty subtitle) by `WindowTitleStateMachine` and `SceneLockWindowHost` whenever App Lock is active
    or on logout.
  - `KeepAwakePolicy.swift` (`KeepAwakeState`) + `KeepAwakeManager.swift` manage `UIApplication.shared.isIdleTimerDisabled`
    via ref-counted leases from the **Keep Screen Awake** toggle in `ServerSwitcherView` (default off; resets on lock,
    whole-app background, logout, or active server switch/delete) and per-scene `setKeepAwake(active)` /
    `acquireNativeKeepAwake()` web leases (live voice sessions, opt-in live terminal or active CI build watch). Observes
    app-level `UIApplication` background/foreground notifications (not per-scene `scenePhase`) so minimizing/closing
    one iPad window never disables Keep Awake in another visible window. Always re-enables the idle timer while locked,
    whole-app backgrounded, or offline while retaining requested web leases in memory (deferring `setKeepAwake(true)`
    while locked) so unlock / foreground / reconnect restores them automatically; logout, server switch, server delete,
    per-scene load error, and scene teardown permanently clear affected leases.
  - `TerminalPinchZoom.swift` (`TerminalPinchQuantizer`) + `PocketWebViewController` (`UIPinchGestureRecognizer`) are
    active strictly while a PTY terminal is focused or open (disabled on Notes, Ink, Chat, `/code/`, and while locked),
    emitting discrete 1 pt `pocketagent:terminal-zoom` steps clamped to `9...28` pt with a `selection` haptic detent
    per step; `TerminalPage.tsx` updates `xterm.js` `fontSize`, triggers `fit.fit()`, and persists via
    `apps/web/src/agent/terminal-font-pref.ts`.
- **Zero-load native Quick Capture & voice memos, headless Siri/Shortcuts `AppIntents`, and Quick Look + Apple Pencil Markup (PA-351, `FreeDev` + `PaidRelease`):**
  - `VoiceMemoStaging.swift` (Foundation-only staging store with path containment, size cap, immediate cleanup, and stale
    orphan sweep) + `VoiceMemoRecorder.swift` (`AVAudioRecorder` M4A/AAC, live elapsed timer + level meter,
    `AudioSessionManager` lease) + `NativeQuickCaptureView.swift` provide a zero-load frosted-glass SwiftUI capture sheet
    launchable from Bottom Dock `+`, offline `ConnectionBannerView`, `OpenNativeQuickCaptureIntent`, or
    `pocketagent://native-capture` without waiting for `WKWebView`. Reuses `OfflineCaptureQueueStore`, cached host/vault
    hints (`SharedContainerCoordinator`), and Keychain-mirrored session cookies (`SharedSessionKeychain` stores in
    app-private Keychain on `FreeDev` with `accessGroup == nil` and in the shared Keychain access group on `PaidRelease`).
    Supports text/URLs, PhotosPicker, Camera, VisionKit scans, and M4A voice memos across **Notes Clip**, **Daily Note**,
    **Inbox**, and **Pocket Agent**; uploads directly (with `SameOriginRedirectDelegate`) when online or queues offline
    with an instant toast + haptic, deleting staged audio/attachment files immediately after confirmed upload, queue
    handoff, discard, or App Lock.
  - `HeadlessClient.swift` (Foundation-only) + `HeadlessPocketAgentIntents.swift` add background `AppIntents`
    (`openAppWhenRun = false`) — `CaptureToPocketAgentIntent`, `CheckPocketAgentStatusIntent`, and `AskPocketAgentIntent`
    — calling only existing server/Hub endpoints (`GET /api/agents/summary`, `GET /api/hub/agents/summary`,
    `GET /api/hub/hosts`, `GET /api/notes/vaults`, `POST /api/notes/vaults/:id/{clip,capture}`,
    `GET /api/planner/workspaces`, `POST /api/planner/chats`, `POST /api/planner/chats/:id/messages`) over `URLSession`
    with the Keychain session cookie and `SameOriginRedirectDelegate` (refusing cross-origin redirects so cookies are
    never leaked). All headless intents check `AppLockPolicy.allowsHeadlessExecution(...)` + runtime lock state and
    refuse with `"Unlock PocketAgent to continue"` when locked or signed out; `AskPocketAgentIntent` never auto-approves
    tool calls (`permission_request` / `browser_help_request` stops and reports `"Approval needed — open PocketAgent to
    review."`) and headless intents never run raw shell commands.
  - `QuickLook.swift` (Core validation/sanitization/temp-dir helpers) + `QuickLookPresenter.swift`
    (`#if canImport(QuickLook)`, `QLPreviewController`) + `apps/web/src/agent/quick-look.ts` expose
    `capabilities.quickLook = true` and `openQuickLook({ requestId, url, filename, mimeType, allowMarkup? })` validated
    with strict key allowlist, `OriginGuard` same-origin enforcement, `FilenameSanitizer`, and MIME allowlist. Downloads
    the authenticated artifact via `URLSession` (WebView cookies, cross-origin redirect refusal, 20 MiB cap) into an
    isolated per-preview temporary directory wiped immediately on dismiss/lock/teardown; when `allowMarkup == true` on
    images/PDFs and the user marks up and taps Done, returns the annotated file in memory (12 MiB raw cap) over
    `OriginGuard`-checked `pocketagent:native-quicklook-result` (Cancel leaves UI untouched). Wired into Chat
    (`SentFileChips`, `PlannerChatPane` artifacts, `SessionArtifactsPanel`) and Notes (`NotesVaultPage` image/PDF
    preview) as a strict no-op in regular browsers.
- **iPad `⌘K` Command Palette, Split-View drag-and-drop & opt-in Offline Reader (PA-352, `FreeDev` + `PaidRelease`):**
  - `CommandPalette.swift` (Foundation-only validator, fuzzy matcher, strictly in-memory `CommandPaletteIndexState`) +
    `CommandPaletteStore.swift` + `CommandPaletteView.swift` render a hardware-composited floating glass modal
    (`.pocketGlassSurface`, spring animation, full `↑`/`↓`/`⏎`/`⌘⏎`/`Esc` navigation) triggered by `⌘K` (integrated into
    `HardwareKeyCatalog` as `.openCommandPalette`, falling back to `HardwareKeyCatalog.cmdKFallbackWebPayload` in embedded
    sheets where the palette is unavailable), iPad bottom dock `⌘K`, or `ServerSwitcherView`. Populated via
    `syncCommandPaletteIndex({ serverId, items })` (`capabilities.commandPalette = true`, strict allowlist carrying only
    titles, optional short labels, closed kinds `server|host|session|note|agent|action`, and opaque `#/...` routes —
    never note bodies, transcripts, or terminal logs; per-item skip, SHA-256 opaque IDs, surrogate-safe 64 KB trimming
    in TS and `BridgeScript.js`; deferred strictly in memory while locked, hidden while locked, resynced via
    `pocketagent:native-command-palette-resync`, and wiped immediately on logout/server switch/delete). Routes via
    `DeepLinkRouter` or opens a new iPad window via `⌘⏎`.
  - `DropPayload.swift` (Foundation-only `DropPayloadValidator`) + `DropTargetController.swift` (`UIDropInteraction`)
    accept images (`public.image`, raster allowlist excluding SVG), PDFs (`com.adobe.pdf`), plain text
    (`public.plain-text`), and HTTP(S) URLs (`public.url`) from Photos, Files, Safari, and Mail (max 5 items, 20 MiB
    per file / cumulative drop cap, strict filename sanitization, translucent drop-zone overlay denied while locked or
    off-origin/`/code/`, size-checked before reading into RAM with immediate cleanup of temporary copies). Hands off via
    `OriginGuard`-checked `callAsyncJavaScript` (`BridgeJSON.safeAsyncDispatchScriptBody`, zero raw string interpolation)
    as `pocketagent:native-drop` (`capabilities.nativeDrop = true`) to `PromptBox` (attaches files or inserts URL/text)
    and `NotesVaultPage` (opens lazy `NotesQuickCaptureSheet` in clip or daily-note mode with staged files) as a strict
    no-op in regular browsers.
  - `OfflineNotesCache.swift` (Foundation-only `OfflineNotesCache` + `OfflineStudySyncQueue`) + `OfflineNotesStore.swift`
    + `OfflineReaderView.swift` + `apps/web/src/notes/offline-cache.ts` provide an opt-in offline Markdown reader and
    Knowledge Studio study checklist behind **Cache Recent Notes Offline** in `ServerSwitcherView` (strictly **OFF** by
    default with clear privacy disclosure). Scoped per `serverId` (cap 50 notes / 10 MiB LRU) inside app-private
    Application Support with `.completeFileProtection` and `isExcludedFromBackup = true` (never in the App Group);
    wiped immediately on logout, server deletion, or toggle-off. `syncOfflineNote` (`capabilities.offlineNotes = true`)
    accepts strictly Markdown notes & Knowledge Studio lesson metadata (`.md`/`.markdown`, rejecting `.obsidian/`,
    disallowed fields, and non-Markdown paths; surrogate-safe 56 KB markdown / 64 KB JSON trimming; ignored when toggle
    is OFF and denied while App Lock is active; resynced via `pocketagent:native-offline-notes-resync`). When offline,
    `ConnectionBannerView` exposes **Open Offline Reader** (`OfflineReaderView`, dismissed and unreadable while locked);
    mastery/review updates queue in `OfflineStudySyncQueue` and flush via `PATCH /api/notes/vaults/:id/learning/mastery`
    (with Hub `/h/<hostId>` prefix, `baseVersion` conflict awareness parking HTTP `409 version_conflict` for explicit
    user confirmation, and `SameOriginRedirectDelegate`), while appended quick notes queue into `OfflineCaptureQueueStore`.
- **Interactive Home Screen widgets & iOS 18+ Control Center / Lock Screen controls (PA-353, `PaidRelease`):**
  - Foundation-only logic lives in `Sources/PocketAgentCore/WidgetInteractivity.swift` (`WidgetPinnedShortcut`,
    `WidgetStatusConfiguration`, `WidgetDeepLinks`, `WidgetRefreshThrottleState`, `WidgetSummaryRefreshCoordinator`,
    `SharedPendingLaunchStore`) and `SharedAppLockStateStore` / `SharedAppLockStateChecker` in
    `AppGroupContainer.swift` (non-secret `app-lock-state.json` mirrored by `AppLockManager`, fail-closed on corrupt
    files). `FreeDev` and `Package.swift` remain completely unaffected and free of paid entitlements.
  - `Extensions/WidgetExtension/PocketAgentStatusWidget.swift` upgrades `PocketAgentStatusWidget` (Small & Medium Home
    Screen + Lock Screen circular/rectangular) to `AppIntentConfiguration` (`PocketAgentStatusWidgetConfigurationIntent`)
    with iOS 17 `Button(intent: RefreshPocketAgentSummaryIntent())` calling `WidgetSummaryRefreshCoordinator`
    (`GET /api/agents/summary` or `GET /api/hub/agents/summary` via `URLSessionHeadlessTransport` + `OriginGuard` +
    `SameOriginRedirectDelegate`, 15 s manual-refresh throttling with backward clock-skew safety, App Lock / signed-out
    refusal hiding counts behind `.locked`, sanitized error/offline labels, and `WidgetCenter.shared.reloadTimelines`),
    a Quick Capture action (`pocketagent://native-capture`), and an optional Pinned Shortcut slot restricted to a closed
    read/open enum (`None` default, `Open Approvals` → `pocketagent://agents`, `Open Daily Note` →
    `pocketagent://daily-note`, `Open Ink Notebook` → `pocketagent://ink`). Never displays prompts, commands, or note
    content, and never exposes one-tap Approve/Deny controls.
  - `Extensions/WidgetExtension/PocketAgentControls.swift` (`#if canImport(WidgetKit) && canImport(AppIntents)`,
    `@available(iOS 18.0, *)`, registered in `PocketAgentWidgetBundle` while keeping `IPHONEOS_DEPLOYMENT_TARGET: 17.0`)
    exposes `QuickCaptureControl` (`pocketagent://native-capture`), `VoiceAssistControl` (`pocketagent://voice`), and
    `AgentsStatusControl` (`pocketagent://agents`) as `ControlWidgetButton`s delegating strictly to `OpenURLIntent`
    (never executing actions or starting audio inside the extension; `pocketagent://voice` and `pocketagent://daily-note`
    route through `DeepLinkRouter` → `AppLockPolicy`/`DeferredUnlockBuffer` → `native-bridge.ts`/`App.tsx`/
    `PlannerChatPane.tsx`, deferred until unlock so the microphone never starts while locked).
- **Apple Watch companion app, complications, wrist Approve/Deny & voice capture (PA-354, `PaidRelease` only):**
  - Strictly wired into `PocketAgentPaid` (`PaidRelease`) in `project.yml` as `PocketAgentWatchCore` (compiling only
    Foundation-only `Sources/PocketAgentCore/WatchCompanion.swift`, so zero networking or Keychain code enters the
    watch binary), `PocketAgentWatchApp` (`com.shifamily.pocketagent.watchkitapp`, watchOS 10+, pure SwiftUI, zero
    WebView), and `PocketAgentWatchWidgets` (`com.shifamily.pocketagent.watchkitapp.widgets`, `accessoryCircular` /
    `accessoryRectangular` / `accessoryInline`). `FreeDev` (`PocketAgent` target/scheme) and `Package.swift`/`xtool`
    remain completely unaffected and free of paid entitlements (`WatchApp.entitlements` and `WatchWidgets.entitlements`
    enable only watch-local App Group `group.com.shifamily.pocketagent` in `PaidRelease` for counts-only complication
    snapshots — zero Keychain access group, zero APNs, zero credentials on the watch).
  - `Sources/PocketAgentCore/WatchCompanion.swift` implements the strict versioned `WatchConnectivity` wire envelope
    (`v == 1`, closed `WatchMessageType`, per-type key allowlists, 16 KiB envelope cap, 12-card cap, per-item bad-card
    skipping, secret/command pattern rejection, surrogate-safe Unicode scalar truncation to 2,000 code points,
    `WatchComplicationSnapshot` / `WatchComplicationMapper` / `WatchComplicationSnapshotStore`, and `WatchCompanionState`).
    `Sources/PocketAgentCore/WatchPhoneCoordinator.swift` + `Sources/PocketAgentUI/WatchConnectivityBridge.swift`
    (guarded `#if PAID_RELEASE && canImport(WatchConnectivity)`, with a zero-overhead no-op stub on `FreeDev`) relay
    ONLY counts-only summaries, server reachability, opaque server labels, and minimal pending approval cards
    (`approvalId`, closed `agentKind`, sanitized `hostLabel`, `createdAtEpochSec` — never `sessionId`, `url`, commands,
    logs, transcripts, file bodies, cookies, or secrets).
  - **Wrist Approve/Deny:** `WatchStatusView` navigates to `WatchApprovalDetailView` for explicit **Allow** and **Deny**
    confirmation (watchOS 11+ `handGestureShortcut(.primaryAction)` on **Allow** strictly on the detail confirmation
    screen; never auto-approves, never times out into Allow, never exposes Allow/Deny on list cards or complications).
    On iPhone, `WatchPhoneCoordinator.handleApprovalDecision` fails closed when App Lock is locked (via both
    `AppLockRuntimeTracker` and `SharedAppLockStateChecker`) or signed out, enforces 120 s expiry and bounded nonce
    replay protection, validates `approvalId` against the authoritative in-memory pending set (rejecting stale/unknown
    IDs), verifies `serverId` + origin via `NativePushServerMatcher` (matching PA-337 lock-screen actions), and posts to
    existing `POST [/h/<hostId>]/api/sessions/:id/permissions/:requestId` or
    `POST [/h/<hostId>]/api/planner/chats/:id/approvals/:approvalId` via `HeadlessHTTPTransport` +
    `SameOriginRedirectDelegate`.
  - **Wrist Voice Capture:** `WatchVoiceCaptureView` uses watchOS 10+ native SwiftUI `TextField` dictation to send a
    bounded, surrogate-safe text note (max 2,000 code points) over `WCSession` to iPhone, where
    `WatchPhoneCoordinator.handleVoiceCapture` refuses while App Lock is locked or signed out and enqueues into
    `OfflineCaptureQueueStore` (Daily Note or Inbox, reusing existing cached/live vault hints).
  - **Wipe & defer-or-resync:** iPhone retains the latest outbound summary in memory and pushes via
    `WCSession.updateApplicationContext` (plus `sendMessage` when reachable) once activated/reachable, re-checking App
    Lock before resync. Engaging App Lock, logging out, switching servers, or deleting a server immediately clears
    iPhone's tracked pending approvals and pushes a neutral/locked/unauthenticated/unconfigured summary (zero counts,
    empty cards) that clears Watch cards and overwrites the watch complication snapshot.
- **Full-screen native Voice Mode, AirPods spoken status cues & on-device offline dictation (PA-356, `FreeDev` + `PaidRelease`):**
  - `VoiceMode.swift` (`VoiceModeState`, `VoiceModeValidator`, bounded strictly in-memory active-turn captions) +
    `VoiceModeView.swift` (`TimelineView(.animation(minimumInterval: 1/120))` + `Canvas` reactive orb, giant eyes-free
    Push-to-Talk/Interrupt surface, Mute/End/Minimize controls, turn-boundary haptics `.light`/`.success`/`.warning`,
    and automatic `KeepAwakeManager` native lease) launch from `VoiceHUDView` expand, `NativeBottomDockView`,
    Home Screen Quick Action / `OpenVoiceModeIntent` (`pocketagent://voice-mode`), or `openVoiceMode(...)`
    (`capabilities.voiceMode = true`, denied while locked in `AppLockPolicy`; captions wiped immediately on dismiss,
    App Lock, logout, server switch, or session end). `syncVoiceState` optionally carries bounded `playbackLevel`,
    `phase`, `caption`, and `turnEvent` while keeping `transcript` and `prompt` strictly disallowed.
  - `SpokenCuePolicy.swift` + `SpokenCueService.swift` gate **Announce Status on Headphones** (default OFF in
    `ServerSwitcherView`, plus default-OFF locked-cue opt-in) strictly to connected `.headphones`, `.bluetoothA2DP`,
    `.bluetoothHFP`, or `.bluetoothLE` routes with zero active voice/dictation leases, ducking music with `.duckOthers`
    and enforcing strictly fixed generic templates (`"Agent finished"` / `"Approval needed"` + optional validated host
    label, `"Build failed"`, `"Build passed"`) while rejecting commands, prompts, paths, diffs, and secrets.
  - `OnDeviceSpeechPolicy.swift` (`AudioMicOwnershipState` single-mic ownership) + `OnDeviceSpeechRecognizer.swift`
    (`#if canImport(Speech)`, `NSSpeechRecognitionUsageDescription` in both plists) prefer
    `requiresOnDeviceRecognition = true` (explicitly disclosing when the on-device model is unavailable rather than
    silently sending audio to Apple cloud), powering offline dictation in `NativeQuickCaptureView` and voice search in
    `CommandPaletteView` and stopping immediately on cancel, background, or App Lock.
- **Native 120 Hz Attention & Triage Inbox, zero-secret QR pairing & Home Screen Quick Actions (PA-357, `FreeDev` + `PaidRelease`):**
  - **Attention & Triage Inbox:** `AttentionInbox.swift` + `AttentionInboxStore.swift` + `AttentionInboxView.swift` open
    as a native SwiftUI sheet from the Bottom Dock, `pocketagent://inbox` Quick Action, approval/CI/digest notification
    taps, or the JS bridge `openAttentionInbox` (`capabilities.attentionInbox = true`, denied while locked in
    `AppLockPolicy`, strict no-op in regular browsers). State is strictly in memory (never written to disk,
    `UserDefaults`, App Group, or Keychain) and cleared immediately with a monotonic `stateGeneration` guard on App Lock,
    logout, server switch, or server deletion. Pending tool approvals (standalone `GET /api/agents/summary` or Hub
    `GET /api/hub/agents/summary`) support pull-to-refresh, tap-to-open session, and non-full-swipe swipe-right Allow /
    swipe-left Deny with confirmation haptics — strictly gated by `explicitUserAction == true` (zero timers, never
    auto-approves, refused while App Lock is active; interactive/409 prompts open in `WKWebView`). Failed CI builds
    (`GET [/api/hub]/api/ci/agent-builds`) support one-tap **Send failure to agent** and **Open session**; Knowledge
    Studio due reviews (`GET /api/notes/vaults/:id/learning/status`) and latest `inbox/digest-*.md` checklist tasks
    toggle live via `POST /api/notes/vaults/:id/tasks/toggle` (handling `baseVersion` 409 conflicts by reloading) and
    notify the active `WKWebView` via `OriginGuard`-checked `pocketagent:attention-inbox-action`.
  - **Zero-secret QR onboarding with PA-224 Device Auth:** `apps/web/src/agent/qr-pairing.ts` +
    `apps/web/src/agent/qr-code.ts` + `apps/web/src/components/DeviceAuthSection.tsx` (mounted in `SettingsPage` and
    `HubPage` alongside `ApproveDevicePanel`) render a pure-TS ISO/IEC 18004 inline SVG QR code encoding **only**
    `pocketagent://pair?url=<encoded_origin>&name=<optional_label>` — never master tokens, bearer credentials, device
    secrets, or session cookies. On iOS, `QRPairingScannerView` (`AVFoundation` metadata scanner reusing
    `NSCameraUsageDescription`, with manual paste fallback when camera is unavailable) and `ServerOnboardingView`
    ("Scan QR from Desktop") validate the URL via `QRPairingParser` / `ServerURLNormalizer` / `OriginGuard` (rejecting
    non-`http(s)`, embedded userinfo, secret query keys, and token-like fragments), run a live `GET /health` probe,
    require explicit user confirmation before saving, and drive PA-224 Device Auth (`POST /api/auth/device/start` →
    display short `XXXX-XXXX` verification code → poll `POST /api/auth/device/poll` → extract same-origin `HttpOnly`
    `pocketagent_sid` / `pocketagent_hub_sid` cookie → inject into `WKWebsiteDataStore.default().httpCookieStore` and
    `SharedSessionKeychain`).
  - **Home Screen Quick Actions:** `HomeQuickActions.swift` + `HomeQuickActionsManager.swift` + static
    `UIApplicationShortcutItems` in both `Info.plist` and `Info-PaidRelease.plist` register all four App Icon shortcuts
    (extending PA-356's Voice Mode item rather than duplicating it): **Quick Capture** (`pocketagent://native-capture`),
    **Voice Mode** (`pocketagent://voice-mode`), **Attention Inbox** (`pocketagent://inbox`), and **Scan Document**
    (`pocketagent://scan-document`). Cold launch (`connectionOptions.shortcutItem`) and warm launch
    (`windowScene(_:performActionFor:completionHandler:)`) route through `PendingIntentRouter` and `DeepLinkRouter` and
    are deferred in `DeferredUnlockBuffer` until unlock while App Lock is active.
- **Apple Handoff Continuity, VisionKit Live Text OCR, iPad pointer/external display polish & FreeDev PiP mini-monitor (PA-358, `FreeDev` + `PaidRelease`):**
  - **Handoff Continuity (`HandoffManager.swift`, `Info.plist`, `Info-PaidRelease.plist`, `DeepLinkRouter.swift`):**
    Declares `NSUserActivityTypes = ["com.shifamily.pocketagent.view-route"]` in both plists. Opt-in
    (`HandoffManager.isEnabled`, default OFF in `ServerSwitcherView`); `HandoffCodec` builds same-origin SPA
    `webpageURL`s with fixed generic titles (`"PocketAgent — Session"`, `"PocketAgent — Notes"`, etc.) and rejects
    cross-origin URLs, `/code/` paths, credentials, sensitive query keys, and secret-like path segments. Per-scene
    `HandoffManager` mirrors onto `UIWindowScene.userActivity` and immediately invokes `resignCurrent()` +
    `invalidate()` on App Lock, logout, disconnect, load error, off-origin navigation, server switch/delete, or
    toggle-off. Incoming activities pass through `RootShellView.onContinueUserActivity` → `DeepLinkRouter.resolve`
    validated against saved `ServerStore` profiles via `OriginGuard` (never auto-connecting unknown URLs, deferred in
    `DeferredUnlockBuffer` while locked).
  - **VisionKit Live Text OCR (`LiveTextScanner.swift`, `LiveTextScannerView.swift`, `apps/web/src/agent/live-text-scanner.ts`):**
    `#if canImport(VisionKit)` `DataScannerViewController` (reusing `NSCameraUsageDescription`, zero paid
    entitlements) advertises `capabilities.liveTextScanner` via `LiveTextScannerPolicy.shouldAdvertiseCapability`
    whenever `DataScannerViewController.isSupported` and camera authorization is `.notDetermined` or `.authorized`
    (hidden when `.denied`, `.restricted`, or unsupported). `openLiveTextScanner({ requestId, mode: 'text' | 'barcode' | 'all' })`
    (strict top-level allowlist) requests `AVCaptureDevice.requestAccess(for: .video)` off-main when undetermined and
    re-checks App Lock, request ID, busy state, permission outcome, and `isAvailable` via
    `LiveTextScannerPolicy.evaluatePostAuthorization` before presenting (returning a requestId-correlated `denied` /
    `unavailable` result if blocked). Delivers sanitized text strictly in memory over `OriginGuard`-checked
    `pocketagent:native-live-text-result` into `PromptBox` and `NotesQuickCaptureSheet` (denied/dismissed while locked,
    strict no-op in regular browsers).
  - **iPad trackpad pointer effects & external display scaling (`Theme.swift`, `ExternalDisplayLayout.swift`, `DownloadHandler.swift`, `WebUIDelegate.swift`):**
    Adds `.pocketPointerEffect(.lift / .highlight)` (`.contentShape(.hoverEffect, ...)` + `.hoverEffect(...)`) to
    interactive controls in `NativeBottomDockView`, `ApprovalBannerView`, `VoiceHUDView`, `VoiceModeView`,
    `LiveStatusPillView`, `CommandPaletteView`, `AttentionInboxView`, and `FloatingShellMenuButton`.
    `ExternalDisplayLayout` (Foundation-only) scales overlay widths, sheet `preferredContentSize`, and
    `UIActivityViewController` popover anchor rects cleanly for Stage Manager and wide external displays.
  - **FreeDev PiP mini-monitor (`PiPStatusPolicy.swift`, `PiPStatusMonitor.swift`, `LiveStatusPillView.swift`, `AudioSessionManager.swift`):**
    `#if canImport(AVKit)` opt-in PiP (`capabilities.pipStatusMonitor`, `setPiPMonitor`, `syncPiPStatus`) renders a
    480×160 in-memory `CVPixelBuffer`/`CMSampleBuffer` status card into `AVSampleBufferDisplayLayer` +
    `AVPictureInPictureController.ContentSource` using strictly closed enums and fixed generic templates
    (`"Coding Agent · Running 1m 20s"`, `"Pocket Agent · Running ..."`, `"Approval Needed"`,
    `"CI Build · Running/Failed/Passed"`). Never captures screen/terminal content; tears down immediately when idle,
    locked, logged out, or on server switch/delete; `AudioSessionManager.setPiPPlaybackLease` yields to any active
    voice/mic lease.
- **On-device Diagnostics & Network Inspector sheet (`FreeDev` + `PaidRelease`) and iOS StandBy desk monitor widget (`PaidRelease`, PA-359):**
  - **Diagnostics & Network Inspector (`DiagnosticsSnapshot.swift`, `DiagnosticsView.swift`, `ServerSwitcherView.swift`):**
    `BuildTier` (`FreeDev` / `FreeRelease` / `PaidRelease`), `DiagnosticsSnapshot`, and `DiagnosticsSanitizer` live
    Foundation-only in `PocketAgentCore`, surfaced from `ServerSwitcherView` → **Diagnostics** via `DiagnosticsView`
    (strictly gated by `AppLockPolicy.allowsDiagnosticsPresentation`, dismissed on lock and via `RootShellView`'s shared
    native sheet coordinator whenever another native sheet, overlay, deep link, or notification is routed). Shows
    Connectivity & Server (origin-only URL, Hub vs standalone, `/health` latency via `HealthProbeSuccess.latencyMs`,
    server vs app version, live `NWPathMonitor` state `Wi-Fi`/`Cellular`/`VPN/Tailscale`/`Wired`/`Offline`, and
    `NetworkPathObserver.reconnectCount`), Cache & Offline (`URLCache.shared` memory/disk + this-launch prefetch hit
    count `WebCacheManager.urlCacheHitCount` & `lastPrefetchStatus`, active-server-scoped `OfflineCaptureQueueStore`
    counts via `ScopedCaptureQueueCounts` with Retry Now & confirmation-gated Discard plus a separate other-servers
    count, `OfflineNotesCache` count & bytes with Clear Cache), Push & Capabilities (`BuildTier`,
    `UNUserNotificationCenter` auth, APNs state with strictly 8-hex-char prefix + active-server-scoped
    `lastRegisteredAt` timestamp — never full token, `LiveActivityManager.activeActivityCount`, and
    `haptics`/`pencilKit`/`documentScanner`/`liveTextScanner`/`quickLook`), plus **Copy Sanitized Summary** passed
    through boundary-anchored `DiagnosticsSanitizer.scrubReportText` so zero tokens, cookies, `Authorization` headers,
    credentials, or user content can appear without mangling hostnames such as `desk-host`.
  - **iOS StandBy Desk Monitor Widget (`StandByWidgetModel.swift`, `Extensions/WidgetExtension/PocketAgentStandByWidget.swift`, `PaidRelease` only):**
    High-contrast, oversized-typography `systemSmall` / `systemMedium` widget registered in `PocketAgentWidgetBundle`
    (`com.shifamily.pocketagent.standby`; `Package.swift` / `FreeDev` unaffected). `StandByWidgetModel` (Foundation-only)
    maps counts-only `WidgetSummarySnapshot` (extended with backward-compatible counts-only `ciRunningCount`,
    `ciPassedCount`, `ciFailedCount`, `ciStatusKnown`, and `ciFetchedAt` from existing `/api/ci/agent-builds` /
    `/api/hub/ci/agent-builds` endpoints—counting unseen failures, inspecting Hub `hosts[].status` so unreachable or
    unavailable hosts with zero reported failures never show `"CI OK"` while failures from `ok` hosts are still
    reported, discarding all private strings, and retaining the same server's previous known CI counts with age or
    hiding the CI badge on fetch failure/degradation) onto `approval-needed` / `ci-failed` / `running` / `idle` / `offline` / `locked`
    states with distinct SF Symbols + uppercase badges and `StandByRenderPolicy` adapting to
    `@Environment(\.showsWidgetContainerBackground)` and `@Environment(\.widgetRenderingMode)` for StandBy Night Mode
    red tint (transparent card fills, emphasized strokes, `.widgetAccentable` hero cues, zero private strings). Reuses
    PA-353's `RefreshPocketAgentSummaryIntent` (reloading both status and StandBy timelines) and deep-links to
    `pocketagent://inbox` and `pocketagent://agents`.
- **Native macOS 14+ menu-bar companion app (`PocketAgentMac`, PA-364, zero paid entitlements):**
  - Reuses Foundation-only `PocketAgentCore` (`HandoffManager.swift` guards iOS/watchOS-only `isEligibleForPrediction`
    with `#if os(iOS) || os(watchOS)`; `LiveActivityAttributes.swift` guards with `#if os(iOS) && canImport(ActivityKit) && PAID_RELEASE`;
    new `MacCompanion.swift` holds pure Foundation menu-bar status formatting, Carbon hotkey parsing/conflict validation,
    and macOS window/bridge routing). `Package.swift` and `x86sim` iOS builds stay completely untouched and `apps/ios/`
    still has **no `package.json`**.
  - `apps/ios/project.yml` defines `PocketAgentCoreMac` (`PRODUCT_MODULE_NAME: PocketAgentCore`), `PocketAgentMac`
    (`com.shifamily.pocketagent.macos`, macOS 14+, zero paid entitlements, zero App Sandbox/Hardened Runtime signing
    blockers for local ad-hoc or Personal Team builds), and `PocketAgentCoreMacTests`. Built locally on `mbp` via
    `apps/ios/scripts/build-macos.sh` (macOS-only guard; supports Personal Team or `--ad-hoc` signing).
  - **Menu-Bar Status Extra (`MacMenuBarView.swift`, `MacAppState.swift`):** `MenuBarExtra` (`.window`) renders live
    counts from `WidgetSummaryClient` + `AttentionInboxStore` (pending approvals badge prioritized over CI failures and
    running agents, unknown CI never fabricated as `"CI OK"`), explicit-click **Allow** / **Deny** on pending approvals
    (strictly requiring `explicitUserAction == true` — never auto-approving), failing CI builds with **Send** / **Open**,
    active agents across Hub hosts (`MacHubHostSummaryDecoder` reading `/api/hub/agents/summary`), offline capture sync,
    quick links, and optional **Launch at Login** (`SMAppService.mainApp`) in `MacPreferencesView.swift`.
  - **Opt-in Global Shortcuts & Floating `NSPanel`s (`MacGlobalHotkey.swift`, `MacQuickCapturePanel.swift`):** Opt-in
    (`isEnabled == false` by default) configurable shortcuts (default `⌥Space` Quick Capture, `⌥⌘K` Command Palette)
    registered via Carbon `RegisterEventHotKey` (requiring **zero Accessibility permission**) and validated by
    `MacHotkeyValidator` (rejecting bare keys, Shift-only shortcuts, reserved macOS system shortcuts, and duplicate
    bindings). Opens translucent `.hudWindow` floating `NSPanel`s (`[.canJoinAllSpaces, .fullScreenAuxiliary]`) above
    full-screen apps/IDEs: Quick Capture accepts typed notes, clipboard URLs/screenshots (`NSPasteboard`), AAC `.m4a`
    voice memos (`VoiceMemoStagingStore`, cleaned immediately on upload/queue/cancel), and on-device `SFSpeechRecognizer`
    dictation (explicit cloud disclosure if unavailable), sending via `URLSessionCaptureTransport` / `OfflineCaptureQueueStore`.
  - **Multi-Window macOS `WKWebView` Shell (`MacShellWindowView.swift`):** Chromeless `WindowGroup(for: WindowLaunchRequest.self)`
    windows sharing `WKWebsiteDataStore.default()` cookies (`⌘N`, breakouts `#/breakout/notes`, `#/breakout/ink`, `/code/`),
    origin-scoped `BridgeScript.js` (`platform: 'macos'`, tagging `html.macos-native` instead of `html.ios-native`),
    native macOS menu commands (`⌘N`, `⌘K`, `⌘R`, `⌘⇧S`, `⌘[`), `NSSavePanel` download handling (`MacDownloadHandler`),
    and `NSOpenPanel` uploads. Never persists terminal output or raw chat transcripts to disk, iCloud, Spotlight, or logs.
  - **Separation from `helpers/macos-desktop/`:** `PocketAgentMac` (`apps/ios/MacApp/`) is strictly the end-user macOS
    GUI companion client; `helpers/macos-desktop/` remains the standalone headless MCP stdio desktop-control helper
    spawned by `apps/server`. They share no bundle ID, executable, or TCC grants.
  - **M1A Baseline Gate, Touch ID App Lock & Shell Essentials (PA-417):** `apps/ios/MacApp/` is organized into
    `FastPath/`, `Terminal/`, `Notes/`, `Ops/`, and `Platform/` subfolders (`**/.gitkeep` excluded in `project.yml`,
    still zero `package.json` under `apps/ios/`), with `apps/ios/scripts/test-macos.sh` wrapping `xcodegen`,
    `xcodebuild test -scheme PocketAgentMac` (ad-hoc signed), and a post-build `.app` bundle/entitlements smoke check
    (plus optional `--launch-smoke`). `MacAppLockManager` (`Platform/`) enforces optional Touch ID / macOS account
    password locking via `LAContext`, `AppLockPolicy`, configurable HID idle timeout (`MacAppLockIdleTimeout` /
    `MacAppLockIdleEvaluator`, zero Accessibility permission), display/system sleep (`NSWorkspace.screensDidSleepNotification`,
    `willSleepNotification`, `sessionDidResignActiveNotification`, `com.apple.screenIsLocked`), fail-closed startup,
    opaque `MacLockScreenView` overlays across windows, `Settings`, and `MenuBarExtra`, immediate memory-only store
    wipes (`memoryWipeSequence`), floating panel dismissal, and window title redaction (`"PocketAgent"`).
    `MacWebCacheManager` installs a `0700` backup-excluded 16 MiB memory / 100 MiB disk `URLCache.shared` plus
    cookie-free `AssetPrefetcher` warming and per-origin eviction; `MacNetworkPathObserver` (`NWPathMonitor`, 250 ms
    debounce) dispatches `OriginGuard`-checked `pocketagent:network-change` (deferred while locked); `setThemeSurface`
    syncs `underPageBackgroundColor` and `NSWindow.appearance`; `MacBonjourBrowser` discovers `_pocketagent._tcp` in
    `MacServerOnboardingView` (prefills + `/health` probes, never auto-connects); `MacMTLSCertificateSection` &
    `MacServerEditSheet` import `.p12`/`.pfx` via `NSOpenPanel` -> `ClientIdentityStore` (passphrase and raw bytes
    zeroed, revoked on server removal or real origin edit via `ServerLifecycleCleanupPolicy`); `MacKeepAwakeManager`
    holds ref-counted `ProcessInfo.beginActivity` assertions via `KeepAwakeState` (released on lock/logout/offline);
    `PocketAgentMacWebView` intercepts drag-and-drop through `DropPayloadValidator` (`pocketagent:native-drop`,
    `capabilities.nativeDrop = true`, denied while locked/off-origin); `MacHostColorBadgePill` /
    `MacHostColorTagPicker` render per-server and per-Hub-host tags; `MacRouteHandoffQRView` generates zero-secret
    `pocketagent://handoff` QRs (denied while locked); and `MacDiagnosticsView` renders/copies `DiagnosticsSnapshot`
    scrubbed summaries (denied while locked). `MacFileProtection` (`AppGroupContainer.swift`) enforces `0700`
    directories, `0600` files, and `isExcludedFromBackup = true` on macOS wherever `#if os(iOS)` `FileProtectionType`
    is skipped across Core on-disk cache/staging helpers (and inline in standalone `WatchCompanion.swift`).
  - **M1B Native Fast-Path Home Sidebar & Streaming Chat (PA-418):** Opt-in **Native Fast-Path Home & Chat** toggle
    in `Settings` (`⌘,`, `MacPreferencesView`, default **OFF**, preserving `WKWebView` as the default) backed by
    `FastPathRouter` (`FastPathRouter.enabledPreferenceKey` is the sole persisted boolean; zero transcripts, queues,
    or drafts are written to disk). Each `MacShellWindowView` owns a per-window `FastPathRouter` synced with
    `MacAppState.fastPathRouter.isFastPathEnabled` (using `MacFastPathPolicy.shouldStartInWebView` so `⌘N` root windows
    start in Native Home while breakout/deep-route windows start in `WKWebView`), mounts `MacNativeHomeView`
    (`NavigationSplitView` persistent sidebar, structured like the web `DesktopShell`; see **Sidebar structure**
    below; with `.searchable`, pull/button/`⌘R` refresh, swipe & context menus for Pin,
    Stop with confirmation dialog, Open Native Chat, Open Full Web, Open in New Window, and View Diff, plus a
    persistent `Full Web` footer/toolbar toggle and non-overlapping `< Native Home` return bar above `WKWebView`), and
    silently pre-warms `WKWebView` off-screen after frame 1 (suppressing web load-error banners, drops, `⌘R`/`⌘[`, and
    window appearance/title clobbering while hidden, while queueing any `navigate` issued before `didFinish`).
    `MacNativeChatView` reuses `NativeChatStore`, `NativeChatClient`, and `NativePromptQueueStore` for Pocket Agent
    chats (SSE) and structured coding sessions (WS `/api/ws?v=21`): selectable Markdown (`NativeMarkdownBlockParser`),
    syntax-tinted dark code cards (`NativeCodeHighlighter`) with 1-click Copy, collapsible thinking/tool-call pills,
    inline explicit-only Approval Cards (never auto-approving, zero timers, fail-closed on unloaded/truncated inputs,
    409/questions -> Full Web via `onRequiresFullView`), Prompt Queue manager & strictly in-memory draft recovery,
    `NSOpenPanel` attachments + `MacDropHostingView` drag-and-drop (`DropPayloadValidator`, max 5 items / 20 MiB),
    `MacSpeechDictationController` on-device dictation (explicit cloud disclosure), skip-permissions disclosure banner,
    and docked `MacWorkspaceInspectorView` sync (`effectiveInspectorURL`, `diffAutoRefreshToken` refresh on turn end,
    and **Ask Agent** pre-fill only via `MacFastPathPolicy.resolveAskAgentTarget` — never auto-sending). HTTP `401`
    hands off cleanly to `WKWebView` login (`.webView(.authRequired)`) and automatically returns to Native Home after
    Keychain cookie sync (`MacAppState.authLoginSequence` / `lastAuthenticatedProfileID`). All home lists, transcripts,
    queues, and drafts remain strictly memory-only and wipe immediately on App Lock, logout, server switch, or
    deletion.
  - **Sidebar structure (macOS follows the web, not iOS):** the first native Mac sidebar was a port of the iPhone/iPad
    `NativeHomeView`, so the same person had to learn two desktop layouts. `MacNativeHomeView` now uses the categories
    and order from [home-screen.md](home-screen.md): Pocket Agents (with scheduled chats and document workspaces),
    Shell, Notes, Projects. iPhone and iPad keep their own layout. Rules, in `MacSidebarModel.swift` (pure, tested):
    - Coding chats appear only inside their project or worktree; there is no flat "Coding Agents" list. Placement comes
      from `/api/projects`; the matching `/api/sessions` row supplies pin, stop and the auto-approve shield.
    - `NativeFleetClient` files every PTY under `shells`. Only adopted panes and `agent == "shell"` are Shell rows (the
      server's `isShellSession`); a coding agent in a terminal goes under its project.
    - A live or waiting session that no project claims goes to its directory's project, else to **Other Sessions**.
      Finished ones stay out, because the server omits chats the user removed. If the project request failed,
      every session is listed.
    - Five chats per project and five projects before "Show more", like the web. Active rows never count as hidden.
    - The list setting its selection to nil (selected row collapsed or filtered out) must not close the open chat.
  - **macOS layout (Option A — PA-432, PA-433, PA-434, PA-435, PA-436, PA-437, PA-438, PA-439, PA-440, PA-441):** Replaces stacked chat headers and chip strips with a single
    native macOS window toolbar (`.windowToolbarStyle(.unified(showsTitle: true))`, pure rules in
    `Sources/PocketAgentCore/MacToolbarModel.swift`) paired with a quiet HIG-aligned source-list sidebar + bottom usage
    line (`MacNativeHomeView.swift`, `MacUsageView.swift`, `MacSidebarModel.swift`), the Workspace Inspector **Info** tab
    (`MacWorkspaceInspectorInfoView` / `WorkspaceInspectorInfo.swift`, docked or sheet in narrow windows), a calmer
    centered transcript + floating composer (`MacNativeChatView.swift` + `MacTranscriptActivityModel.swift`), and a quiet
    main-area session tab strip (`MacSessionTabModel.swift`, `MacSessionTabStore.swift`, `MacSessionTabBarView.swift`):
    - **One-row toolbar across all views:** `MacShellWindowView` sets `.navigationTitle` to the active chat/terminal/note/view
      title and `.navigationSubtitle` to project and branch (or workspace/vault context) — never the app name while unlocked,
      while still redacting strictly to `"PocketAgent"` with an empty subtitle under App Lock. `MacNativeChatView` drops
      `chatHeaderBar` and `agentStripBar`; embedded `MacNativeTerminalView`, `MacNotesBrowserView`/`MacNoteReaderView`,
      `MacDocWorkspacesView`, and Full Web (`WKWebView`, dropping `nativeReturnHeaderBar`) share the same window toolbar
      without duplicate headers or buttons, relying on macOS system overflow at the 720 pt minimum window width.
    - **At most three monochrome trailing groups when quiet:** `New` (Coding Session, Pocket Agent Chat, Voice Mode, Meeting
      Recorder), `Diff` + `More` (`…`, hosting current-view actions: Files, Artifacts, Shared Browser, Parent Chat, Agent Mode,
      Copy/Export Conversation as Markdown, Terminal Meta/Zoom/Links/Summarize, Notes Sidebar/Back/Quick Edit/Annotations/
      Refresh Vault/Study/Imports/Ink/Summarize, Refresh Documents, Full Web / Return to Native Home, Open in New Window,
      Share View as QR, Keep Display Awake, Git Worktrees, and destructive Stop Session with confirmation), and the `Inspector`
      toggle (`⌘⌥I`). Every moved and toolbar action exists in `MacMenuCommands` keeping its existing shortcut without
      conflicting with PA-437 tab shortcuts or in-view shortcuts: `Window → Open in New Window`, `Navigation → Open Parent
      Chat` (plus `View Artifacts…`, `Stop Session…`, and existing Navigation commands), and `Tools` (`Agent Mode`,
      Copy/Export Conversation as Markdown, `Terminal` Meta/Zoom/Links/Summarize, `Notes` Sidebar/Back/Quick Edit/Annotations/
      Refresh Vault/Ink Breakout/Summarize, and `Refresh Documents`), all enabled/disabled per active surface on the key window
      via `MacWindowToolbarMenuCapabilities` (`MacToolbarModel.swift`) and `MacShellWindowBridgeController` (and failing closed
      to `.empty` under App Lock, attached sheets, logout, or server switches).
    - **Quiet source-list sidebar & always-visible usage line (PA-435):**
      - Keeps `MacSidebarModel`'s exact categories, order, and nesting (`Pocket Agents` with Scheduled + Document Workspaces,
        `Shell`, `Notes`, `Projects` with nested worktrees and coding chats) while adopting native macOS source-list metrics
        (no fixed point sizes or custom row heights, so rows follow System Settings → Appearance → Sidebar icon size).
      - *Top layout:* full-width left-aligned host switcher row (`.menuStyle(.button)` + `.buttonStyle(.plain)`, aligned on
        the same leading edge as the search field and sidebar rows below, separated from search by 9 pt; server name, address,
        Refresh, Switch Server…, and Global Search… live inside the host menu; an approval waiting on any other Hub host
        surfaces as an orange count + dot directly on the switcher row without opening the menu), followed by a quiet search
        bar, then **Inbox** (showing a count when something waits and an orange dot when approvals/browser help/CI failures
        need you) and **Activity** (Mission Control, showing the running count). Inline approval cards are removed from the
        sidebar; Allow and Deny remain in the open chat, in Attention Inbox, and in Mission Control.
      - *One-line rows, web-matched icons & dot priority (PA-435, PA-438):* coding chat rows (both live sessions and project
        chat references) omit the chat bubble icon and keep their title indented cleanly under their parent project/worktree
        title while providing explicit VoiceOver labels (`MacSidebarRowFormatter.codingSessionAccessibilityLabel` /
        `projectChatAccessibilityLabel`); worktree/branch rows and Pocket Agent chat rows render the web's `branch` and
        `agent-generic` (robot face) 24 px paths from `apps/web/src/components/Icon.tsx` as resolution-independent template
        `NSImage`s so they follow accent color, selection emphasis, light/dark mode, and System Settings → Appearance → Sidebar
        icon size; folder, terminal, notes, Inbox, and Activity icons stay. Full path, agent, model, git branch, and relative
        time live in hover tooltips (`MacSidebarRowFormatter`). Each row shows at most one status dot
        (`NativeChatStatusDotState` / `MacSidebarTrailingDot` rendered via shared `NativeChatStatusDot`, unified across
        iPhone, iPad, and macOS in PA-463 to match Web PA-165) with strict priority **orange pulsing (`0.9s` approval) >
        blue pulsing (`1.2s` running) > green pulsing (`1.6s` unread reply) > yellow steady (`#D9A300` live & idle) >
        none (finished / read non-live)**, Reduce Motion / Increase Contrast / disappear & background pause safety, and
        explicit VoiceOver labels (`"Waiting for approval"`, `"Running"`, `"Unread reply"`, `"Live, idle"`); collapsed
        project and scheduled folders summarize their subtree into the highest-priority single dot. Auto-approve is disclosed as one quiet secondary `bolt.shield` icon (never a pill
        and never orange in the sidebar; the open chat composer and terminal toolbar keep orange disclosure), so with nothing
        waiting there is zero orange or red anywhere in the sidebar.
      - *Removed chrome & attention-only tools:* removes the sidebar New Session / New Chat buttons (toolbar + `File` menu),
        the tool icon strip, the circular usage rings, the always-shown Shared Browsers section, and the `"Web ready"` / Full
        Web footer (`More` + `Navigation` menu). **Ops Console** (`⌘⌥O`), **Shared Browsers** (`⌘⌥B`), **Flashcard Study**
        (`⌘⇧L`), and **Offline Reader** live in `MacMenuCommands` (`Navigation` menu) and appear as a quiet one-line sidebar
        row strictly when they need attention (`MacSidebarTopSummary`: failed CI builds, browser help requests, due flashcards,
        offline cached notes while offline, or pending/conflicted offline study sync updates).
      - *Always-visible bottom usage line (Option 1):* `MacUsageView` sits at the bottom of the sidebar showing provider name,
        percentage, and a thin gray horizontal bar (`MacSidebarUsageLineBuilder`), picking the open chat's provider and its
        fullest limit window (or the fullest reporting provider when no chat is open or the open chat's provider does not
        report usage). At or above the shared 80% threshold (`WorkspaceInspectorInfoBuilder.meterWarningThresholdPercent`), it
        turns orange and displays the reset time, staying consistent with `MacToolbarModel.buildComposerStatusLine`'s
        `.usageWarning` line above the chat composer. Clicking opens `MacUsageDetailPopover` listing every provider, all limit
        windows with thin meters and reset times, and **Today's Cost**. Hidden completely when App Lock is active or when no
        provider reports usage.
    - **Calmer transcript & pinned prompts (PA-436, PA-438):**
      - Centered readable text column (~680 pt) using system text styles throughout (no fixed point sizes) and zero tinted
        capsules in finished turns.
      - Neutral user prompt bubbles and single-fill light/dark code blocks (adaptive syntax colors, no contrasting dark header
        bar). Preserves PA-430 3-slot pinned prompts, turn layout, and copy actions; copy buttons appear on hover and stay
        keyboard-focusable (`@FocusState`) and VoiceOver-reachable.
      - *Explicit Liquid Glass exception for pinned prompts back panel (PA-438):* `dockedMaterialBackPanel` in
        `MacNativeChatView` intentionally uses Liquid Glass on macOS 26 (`#available(macOS 26, *)`,
        `.glassEffect(.regular, in: Rectangle())` with a light readability scrim over scrolled text/code), `.regularMaterial`
        on macOS 14/15, an opaque `windowBackgroundColor` surface under Reduce Transparency, and a clear bottom edge under
        Increase Contrast. This is the user's explicit choice and a permanent exception to the Option A "glass only on controls"
        rule — do not revert it to `.regularMaterial` on macOS 26. Keep strictly **one glass layer**: prompt bubbles inside the
        panel (`MacPromptHeaderRow`) never apply `.glassEffect` or materials.
      - Tool calls and thinking render as one plain gray line with a disclosure arrow (no border, fill, or `"Done"` badge).
        Consecutive completed (`.ok`) tool calls are grouped by `MacTranscriptActivityGrouper` into a single expandable summary
        line (e.g. `"Read 4 files, ran 2 searches"`), while failures (`.error` / `.denied`) remain visible in red with explicit
        `"Failed"` / `"Denied"` text labels and running calls stay live. VoiceOver reads each activity line's state and
        disclosure state (`MacTranscriptActivityFormatter`).
      - *One floating composer & neutral approval cards (PA-436, PA-439):*
      - One rounded floating field (`RoundedRectangle`, Liquid Glass on macOS 26 over scrollable transcript content,
        `.regularMaterial` on macOS 14/15, solid fill under Reduce Transparency) holding **Attach**, **Approval mode**,
        one quiet **Model & effort** control (`MacComposerModelButton`), **Dictate**, and **Send / Stop** (Send becomes Stop
        while a turn runs with no draft, and queues when a draft exists) — zero extra composer rows.
      - Approval cards use a neutral card frame with one prominent **Allow** button and a plain **Deny** button; the full
        command stays visible without 3-line clipping, and **Allow** stays fail-closed disabled for truncated or unloaded
        (`isInputLoaded == false`) inputs alongside **Open Full Web**. Coding-session `AskUserQuestion` prompts render
        natively via `MacQuestionApprovalFormView` (single/multi-select + `"Other"` text, explicit Submit/Decline over WS
        `permission`, zero timers, never auto-answered; falls back to **Answer in Full Web** when disconnected).
    - **Resizable docked inspector divider (PA-438):**
      - `MacShellWindowView` renders a 1 pt hairline seam (`WorkspaceSplitLayoutCalculator.macDividerWidth`) with an overlaid
        9 pt `MacInspectorResizeDivider` carrying a small vertical grip (strengthening on hover/drag), balanced
        `NSCursor.resizeLeftRight` push/pop, double-click reset to `defaultPrimaryRatio`, and VoiceOver
        `accessibilityAdjustableAction` increment/decrement (`WorkspaceSplitLayoutCalculator.steppedRatio` /
        `WorkspaceInspectorStore.adjustInspectorWidth`).
      - `DragGesture` measures in the stationary outer split container's named coordinate space (`macShell.workspaceSplit`) so
        moving the divider never collapses or oscillates `translation`; primary and inspector panes clip cleanly, and
        `MacDividerDragShieldView` shields `WKWebView` and AppKit views during active drags so cursor rects and pointer events
        are never stolen over chat, terminal, notes, or Full Web. Ratio limits (`0.35...0.72`), minimum widths (`280` / `260` pt),
        narrow-window sheet fallback (`< 880` pt with sidebar), and `UserDefaults` persistence across restarts
        (`WorkspaceInspectorStore(initialDeviceClass: .mac)`) stay intact.
    - **Native chat parity with web (PA-439):** Shared Foundation-only parsers and policy rules live in `PocketAgentCore`
      (`NativeChatSlashCommands.swift`, `NativeChatImageRefs.swift`, `NativeChatParityModels.swift`, extended
      `NativeChatHeaderModels.swift`, `NativeChatClient.swift`, `NativeChatStore.swift`, `MacSessionTabModel.swift`,
      `MacToolbarModel.swift`) so iPhone/iPad (`PocketAgentUI`) stay unchanged while keeping the core logic reusable:
      - *Floating "Latest" button:* `MacScrollViewPositionTracker` tracks pin-to-bottom across every chat (including
        programmatic scroll-to-bottom grace window); `MacNativeChatView` shows a floating glass capsule **Latest** button
        above the composer strictly when scrolled away from the end (`NativeChatLatestScrollPolicy`), respecting Reduce
        Motion and Reduce Transparency.
      - *Model, effort & thinking picker:* Single quiet `MacComposerModelButton` next to approval mode in the composer.
        `NativeChatModelInfo` parses `supportsEffort`, free-form `supportedEffortLevels` (never hard-coded), `description`,
        `group`, and `imageOnly`; `NativeChatEventParser` handles `effort_changed` (including explicit `null` for Default).
        Effort and Thinking controls hide automatically when `!supportsEffort`. Coding sessions switch via WS `model` and
        `effort` (and explicitly state *"Changes apply to the next prompt."*), while ended/conversation targets store
        pre-resume overrides (`NativeResumeModelResolver`) when in-place resume is enabled. Pocket Agent chats load
        `GET [/h/<hostId>]/api/planner/models` + `/providers` (`NativePlannerModelMapper`, returning row IDs and excluding
        image-only models by default) and persist via `PATCH [/h/<hostId>]/api/planner/chats/:id` (`modelId`, `effort`,
        `thinking`).
      - *Resume finished chats & past conversations (macOS & wide-iPad opt-in):* In-place resume is opt-in on
        `NativeChatStore` via `supportsInPlaceResume` / `setMacNativeChatOptIns(_:)` (default `false`, preserving iPhone
        and compact iPad `NativeChatView` read-only ended-session and `.conversation` behavior unchanged; enabled on
        macOS by `MacSessionTabStore(enablesMacNativeChatOptIns: true)` and `MacNativeChatView`, and on regular-width
        iPad exclusively while `MacNativeChatView` is mounted). On iOS/iPadOS, `RootShellView` initializes
        `MacSessionTabStore` with `enablesMacNativeChatOptIns: false`, and `NativeChatView` explicitly calls
        `chatStore.setMacNativeChatOptIns(false)` on appear/task and guards Send on `chatStore.sessionIsLive` so ended
        sessions keep Send disabled on both the iPhone fallback path and the compact-iPad pooled path (including after
        a wide → compact layout switch). When opted
        in, ended coding sessions with an `agentSessionId` and `.conversation` targets keep the composer enabled
        (`NativeChatResumePolicy`). Sending uploads any staged attachments, guards against double sends via
        `NativeResumeSingleFlightGuard`, creates a session via `POST [/h/<hostId>]/api/sessions` with
        `resumeAgentSessionId`, `forkSession: false`, `transport: "structured"`, the same agent, folder, clamped title,
        optional chosen model/effort, and exact approval carry-over (`skipPermissions` strictly mirrors the ended session's
        own setting and is always `false` for `.conversation`, with the orange `"Auto-approve"` notice visible beforehand).
        On success, `MacSessionTabStore.replaceTabWithResumedSession` replaces the tab in place, updates sidebar selection,
        and delivers the prompt + uploaded attachment IDs to the new live session; on failure before or after the resumed
        session opens, draft text, staged attachments, and any already-uploaded attachment IDs
        (`pendingUploadedAttachmentIDs`, persisted per session strictly in RAM inside `NativePromptQueueStore` and carried
        by `MacMovedTabWindowPayload` under the macOS opt-in `preservesStagedAttachmentsInMemory` flag so tab switches, LRU
        eviction/reconnection, and Move to New Window never lose them before retry; cleared on success, discard, tab close,
        App Lock, logout, server switch, or server delete, while iPhone/iPad keep the default `false`) remain intact for
        retry with the error reason. While `resuming == true` after a server restart, the composer waits instead of creating
        a duplicate session; non-resumable sessions explain why in the status line and placeholder.
      - *Slash commands & local-command interception:* Typing `/` at the start opens `MacSlashCommandPickerView` with name,
        argument hint, description, source, Full-Web-only cue, and dimmed non-selectable terminal-only entries with reasons.
        Keyboard navigation (`↑`, `↓`, `Return`, `Tab`, `Escape`) and multi-step single-line prompt history (`↑`/`↓`,
        managed by Foundation-only `NativeChatPromptHistoryNavigator`, resetting history position only on real user edits
        and clearing `sentPromptHistory` when switching chats) run through `MacComposerKeyEventMonitor`, gated strictly on
        the composer text field's `@FocusState` (`isComposerInputFocused`) plus `hasMarkedText()` CJK IME safety and Swift 6
        `Sendable`-safe `Bool` return out of `MainActor.assumeIsolated`, so sidebar search and question form fields are never
        intercepted. `commands_available` replaces the entire live list (not a merge), falling back to
        `GET [/h/<hostId>]/api/agents/:id/commands` before live commands arrive and on ended sessions; Pocket Agent chats use
        `PLANNER_SLASH_COMMANDS`. `NativeSlashCommandEngine.interceptCodingSessionSend` / `interceptPlannerChatSend`
        guarantee web-local and terminal-only commands never reach the agent as plain text:
        - *All coding agents:* `/artifact` (`/artifacts`) → native (when artifacts enabled/present or Agy).
        - *Claude (`claude`, `custom-claude:*`):* `/model` (`/models`), `/mode`, `/permissions` (bare), `/copy`, `/export` →
          native; `/permissions <args>`, `/status`, `/agents`, `/mcp`, `/tasks` (`/bashes`), `/cost`, `/help`,
          `/reload-skills`, `/reload-plugins`, `/add-dir` (bare) → server WS `local_command` (live only); `/resume`,
          `/add-dir <dir>` → Full Web only. (CLI built-ins like `/compact`, `/context`, `/init`, `/review` remain agent
          commands per `local-commands.ts`.)
        - *Codex:* `/model` (`/models`), `/new`, `/export` → native; `/resume`, `/fork`, `/mention` → Full Web only.
        - *OpenCode:* `/models` (`/model`) → native; `/init`, `/compact` (`/summarize`), `/undo`, `/redo`, `/help` → server
          WS `local_command`; `/sessions` (`/resume`, `/continue`), `/share` → Full Web only.
        - *Pi:* `/model` (`/models`), `/new`, `/copy` → native; `/thinking`, `/compact`, `/session`, `/stats` → server WS
          `local_command`; `/export` (HTML) → Full Web only.
        - *Agy:* `/model`, `/mode`, `/artifact` → native; `/resume` → Full Web only.
        - *Pocket Agent:* `/clear` (`/reset`), `/compact`, `/mcp`, `/add` (`/attach`, `/photo`, `/file`) → native;
          `/context` → Full Web only.
      - *Inline images & memory-only cache:* Assistant Markdown replies split prose around `![alt](href)` (ignoring inline
        code backticks) via `NativeChatImageRefParser` (mirroring `session-image-refs.ts` and `artifact-refs.ts`), resolving
        relative, absolute, and `file://` paths to `GET [/h/<hostId>]/api/sessions/:id/file?path=` or
        `/api/conversations/:id/file?path=` and Pocket Agent `artifact:`/`artifacts/` refs to
        `/api/planner/chats/:id/artifacts/file?name=`, refusing `..` traversal, backslashes, control chars, and foreign
        `file://` URLs. Remote `http(s)://` images are never fetched automatically and render as quiet clickable links.
        `user_prompt.image` renders below the prompt bubble and `tool_result.image` renders inside the expanded tool row.
        `MacChatImageCache` enforces `OriginGuard` + `SameOriginRedirectDelegate` on an ephemeral `URLSession` (`urlCache = nil`),
        caps downloads at 12 MiB, decodes/downsamples bitmaps off the main thread (`ImageIO`), opens any image in Quick Look
        via `MacQuickLookPresenter.presentInlineData` (staging `0700`/`0600` temp files wiped on panel close/lock), uses alt
        text for VoiceOver, displays filenames on missing images, and wipes completely from RAM across all 10 lifecycle wipe
        sites (App Lock, explicit logout, `.unauthenticated` poll, server switch, origin edit, server delete, iCloud sync
        active-server delete/origin edit, last shell window closed, and app termination in `MacAppState` +
        `MacServicesAndDockMenu`), alongside `NativeChatStore`'s command lists, image maps, pending uploaded attachment IDs,
        compaction summaries, prompt history, and suggestions.
      - *Queued-prompt edit slash-command check (PA-440):* `NativeChatStore.editQueuedPrompt` runs the same slash-command
        check as a new message (`NativeSlashCommandEngine.validateQueuedCodingPromptEdit` / `validateQueuedPlannerPromptEdit`,
        delegating to `interceptCodingSessionSend` / `interceptPlannerChatSend`) when opted in via
        `NativeChatStore.validatesSlashCommandsOnQueuedEdit = true` (enabled on macOS by `MacSessionTabStore` and
        `MacNativeChatView`; defaults to `false` so iPhone/iPad `PocketAgentUI` behave unchanged). Editing a queued coding
        follow-up or Pocket Agent prompt to a Full-Web-only, terminal-only, or local command leaves the original queued prompt
        untouched without cancelling or sending on the server/socket, returns `false`, keeps the user's edit open in
        `MacNativeChatView`'s sheet, and displays the reason inline; normal prompts and agent-handled slash commands (such as
        Claude `/compact` or `/review`) pass through.
      - *Additional Part 6 parity shipped in PA-439:* Native `AskUserQuestion` form, collapsible compaction summaries
        preserving `context_compaction.summary` (`MacCompactionSummaryRow`), monospaced `command_output` blocks
        (`MacCommandOutputRow`), Copy / Export Conversation as Markdown (`/export` + window More menu + `Tools` key-window
        menu bar via PA-433 `MacWindowToolbarMenuCapabilities` and `NativeChatTranscriptExporter`), follow-up suggestion
        chips (`turn_suggestions` / `prompt_suggestion`), and multi-step Up/Down prompt history.
    - **Native chat parity, part 2 (PA-441):** Extends macOS native chat with four opt-in, strictly memory-only
      features backed by Foundation-only `PocketAgentCore` parsers/policies (`NativeChatTurnChangedFiles.swift`,
      `NativeChatFileMentions.swift`, `NativeChatRichContent.swift`, `NativeChatPageDelta.swift`) so iPhone and iPad
      (`PocketAgentUI`) keep their unchanged defaults (`tracksTurnChangedFiles`, `supportsFileMentions`,
      `capturesPageDeltaEvents` all default to `false` on `NativeChatStore`):
      - *1. Per-turn changed files & Undo this turn:* Under a finished turn that modified files, `MacTurnChangedFilesRow`
        renders one quiet collapsed line (e.g. `"3 files changed, +24 -6"`, using system text styles) that expands to a
        clickable file list; clicking any file calls `WorkspaceInspectorStore.openDiffFile(_:)` to open and focus that file
        in the Inspector's **Changes** tab (live Git diff for coding sessions; turn changed-files view for Pocket Agent
        chats). Pocket Agent turns read `turn_complete.{turnId, changedFiles, undone}`; coding-agent turns derive changed
        files and LCS line stats from completed (`.ok`) mutating tool calls (`Edit`, `Write`, `MultiEdit`, `NotebookEdit`,
        `apply_patch`, `fileChange`, `write_file`, `edit_file`, etc.), skipping failed/denied/running calls and rejecting
        `..` traversal or `.git`/`.obsidian`/`.pocketagent` metadata paths. **Undo this turn** (`NativeTurnUndoPolicy`) is
        shown strictly when matching the web's `ChangedFilesBox` conditions: (a) target is a Pocket Agent chat
        (`POST [/h/<hostId>]/api/planner/chats/:id/turns/:turnId/undo`), (b) the turn has server-reported document-workspace
        `changedFiles`, (c) the turn has a non-empty `turnId`, and (d) `undone == false` (showing a quiet `"Undone"` label
        once undone; disabled while streaming, locked, or in-flight). Clicking asks for explicit confirmation, runs behind
        a synchronous single-flight guard (`NativeTurnUndoSingleFlightGuard`), prompts a second confirmation dialog when
        the server returns post-turn `skippedConflicts` (`{ "confirm": true }`), and surfaces the server's exact error
        message inline on failure without marking the turn undone.
      - *2. `@` workspace file mentions:* Typing `@` at the start or after whitespace opens `MacFileMentionPickerView`
        above the composer (`NativeFileMentionEngine`, exact parity with `PromptBox.tsx`: trigger `(?:^|\s)@"?([^\s@"]*)$`,
        case-insensitive full-path/basename prefix-before-substring ranking capped at `MAX_MENTION_RESULTS = 8`, bare
        `@path ` vs whitespace-quoted `@"path with spaces" ` insertion). Reuses the existing containment-enforced endpoints
        lazily on first `@`: `GET [/h/<hostId>]/api/sessions/:id/files?recursive=1&limit=500` (falling back to
        `/api/workspaces/files?cwd=...&recursive=1&limit=500` for ended sessions and `.conversation` targets) and
        `GET [/h/<hostId>]/api/doc-workspaces/:id/files` for Pocket Agent chats with an attached workspace. Keyboard
        navigation (`↑`, `↓`, `Return`, `Tab`, `Escape`) shares `MacComposerKeyEventMonitor`'s composer-focus and CJK IME
        (`hasMarkedText()`) guard so composing text is never hijacked.
      - *3. Mermaid diagrams & LaTeX math — recorded renderer choice & reasons:*
        - **Chosen renderer:** A **single shared, strictly sandboxed off-screen `WKWebView` snapshot pipeline**
          (`MacSandboxedRichRenderer` in `MacApp/FastPath/MacSandboxedRichRenderer.swift`) running the bundled offline
          **Mermaid** (`mermaid.min.js`) and **KaTeX** (`katex.min.js` + font-inlined `katex-inlined.min.css`) engines to
          produce cached 2× Retina `NSImage` snapshots rendered natively in SwiftUI (`MacMermaidDiagramCardView`,
          `MacMathBlockCardView`, `MacInlineMathProseView`).
        - **Reasons for this choice over native Swift libraries or inline per-block `WKWebView`s:** (a) No mature native
          Swift Mermaid layout engine covers Mermaid's diagram types (flowchart/ELK/dagre, sequence, state, class, ER,
          gantt, mindmap, gitGraph), and native Swift math packages (`SwiftMath`) would introduce external SwiftPM
          dependencies into the zero-external-SPM-dependency `Package.swift`/`project.yml` setup while diverging from
          KaTeX parity with `apps/web/src/agent/math.ts`; (b) rendering through one shared off-screen sandboxed `WKWebView`
          into cached native `NSImage` bitmaps avoids spawning dozens of WebContent views in long chats, prevents scroll
          wheel hijacking inside SwiftUI `ScrollView`/`LazyVStack`, supports inline `$...$` math inside flowing SwiftUI
          `Text`, renders cleanly in Light/Dark/Increase Contrast with click-to-Quick-Look on diagrams and `"Copy source"`
          on every diagram/math block, and falls back smoothly to monospaced source while streaming, if assets are absent,
          or if rendering fails.
        - **Untrusted-content sandbox invariants:** `WKWebsiteDataStore.nonPersistent()` (zero access to
          `WKWebsiteDataStore.default()` session cookies, zero disk cache); fail-closed `WKContentRuleList`
          (`com.shifamily.pocketagent.macos.rich-renderer.block-all-network.v2`) emitting **four separate
          disjunction-free block rules** (`^https?://`, `^wss?://`, `^ftp://`, `^file://`, `url-filter-is-case-sensitive: false`,
          `action.type = "block"`) because WebKit's `URLFilterParser` rejects regex disjunctions (`|`), lookarounds,
          backreferences, non-greedy quantifiers, and `{m,n}` bounds (compile errors are logged via `os.Logger` with
          non-private domain/code/reason metadata only, and rendering fails closed to source); per-session random
          128-bit hex nonce CSP (`default-src 'none'; script-src 'nonce-<hex>'; style-src 'unsafe-inline'; img-src data:;
          font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; media-src 'none'; form-action 'none';
          base-uri 'none';`, with **no `'unsafe-eval'`**); `WKNavigationDelegate` allowing strictly the single initial
          `about:blank` load and cancelling every subsequent navigation; `WKUIDelegate` denying popups/JS panels; zero
          `WKScriptMessageHandler`s (one-way `callAsyncJavaScript` binding untrusted source as arguments, never
          HTML-interpolated); Mermaid `securityLevel: 'strict'` + `htmlLabels: false` + post-render SVG DOM stripping
          (`<script>`, `<foreignObject>`, `on*`, external `href`/`src`); KaTeX `trust: false`, `throwOnError: true`,
          `maxSize: 500`, `maxExpand: 1000`; source size caps (`32 KiB` Mermaid, `8 KiB` LaTeX) and 5-second hard
          timeout tearing down the WebView on hang. Streaming turns skip diagram/math splitting completely
          (`NativeChatRichMarkdownSplitter.parseBlocks(_, isStreaming: true)`), keeping streaming overhead at zero.
        - **CSP / `'unsafe-eval'` verification note for `mbp`:** Static inspection of pinned
          `apps/web/node_modules/katex/dist/katex.min.js` (v0.16.47) found zero `eval` / `Function` calls, and pinned
          `mermaid/dist/mermaid.min.js` (v12.4.1) found zero `eval(` / `new Function` calls and only 3 lodash
          `freeGlobal || freeSelf || Function("return this")()` fallbacks (short-circuited in `WKWebView` where `self`
          is defined), so the strict CSP keeps `'unsafe-eval'` forbidden. Live verification on `mbp` across Mermaid
          diagram types is still required; if any Mermaid code path triggers a CSP `EvalError` at runtime, `try/catch`
          inside `callAsyncJavaScript` returns `{ ok: false }` immediately (fast fallback to monospaced source without
          waiting for the 5-second timeout), and any decision to permit `'unsafe-eval'` for the isolated Mermaid shell
          (which still has no network, no cookies, nonce-only scripts, and argument-bound source) must be made
          explicitly rather than weakening CSP silently.
        - **Offline asset staging (macOS & iPad):** To avoid committing the 5.5 MB `mermaid.min.js` blob to git,
          `apps/ios/Sources/PocketAgentUI/Resources/RichRenderers/` carries a tracked `.gitkeep` placeholder while `apps/ios/.gitignore`
          ignores only the three staged files (`mermaid.min.js`, `katex.min.js`, `katex-inlined.min.css`), so fresh
          checkouts always have the folder referenced by `Package.swift` (`.copy("Resources/RichRenderers")`) and `project.yml`
          (`type: folder`, `buildPhase: resources` on both iOS targets `PocketAgent` / `PocketAgentPaid` and macOS targets
          `PocketAgentMac` / `PocketAgentMacPaid`). `apps/ios/scripts/stage-macos-renderers.sh` creates the directory before
          its `--if-available` early exit (with a git worktree fallback to the main checkout's `apps/web/node_modules`),
          copying `mermaid.min.js` and `katex.min.js` and generating `katex-inlined.min.css` (inlining KaTeX's `.woff2`
          fonts as `data:font/woff2;base64,...`) from `apps/web/node_modules/{mermaid,katex}/dist/` when installed.
          `apps/ios/scripts/generate.sh` (invoked by `build-ios-ipa.sh`, `archive-testflight.sh`, `install-device.sh`,
          `build-macos.sh`, `test-macos.sh`, and `archive-macos-release.sh`) runs `stage-macos-renderers.sh --if-available`
          automatically; for clean `xtool`/`x86sim` builds or direct Xcode builds without re-running `generate.sh`, run
          `apps/ios/scripts/stage-macos-renderers.sh` first after `pnpm install` at the repo root (if unstaged, builds
          still succeed and native chat falls back cleanly to showing source).
        - **Memory-only wipe:** `MacSandboxedRichRenderer.shared.wipeAll()` cancels active jobs, tears down the sandboxed
          `WKWebView` and off-screen host view/window, and clears the bounded LRU snapshot cache (60 entries / 32 MiB) at all
          10 lifecycle wipe sites in `MacAppState` and `MacServicesAndDockMenu` (macOS) and across App Lock, logout,
          Fast-Path toggle off, server switch, server delete, and active server URL edit in `RootShellView` and
          `IPadWideShellView` (iOS/iPadOS).
      - *4. Page Watch `page_delta` notes:* `NativeChatPageDeltaItem` parses `page_delta` events (`dom`, `tab-audio`,
        `mic`, speaker tags, tab title, region label, added/updated/removed counts, host label) and strips C0/C1 control
        characters and Unicode BiDi override scalars (`NativePageDeltaSanitizer`). `MacPageDeltaRow` renders collapsed by
        default as one quiet line matching web `PageDeltaCard`, using strictly `Text(verbatim:)` everywhere (plain text
        only — zero Markdown, zero clickable links, zero HTML rendering) and omitting raw `page_delta` cards from Markdown
        transcript export (`NativeChatTranscriptExporter`). All `page_delta`, changed-files, undo, and mention caches stay
        strictly in memory and wipe immediately on App Lock, logout, server switch, origin edit, and server delete.
    - **Always-visible rules (never hidden solely in the inspector or a menu):**
      - *Auto-approve / auto-approved edits:* always visible inside the chat composer as `"Ask first"` (neutral) or
        `"Auto-approve"` / `"Edits auto-approved"` in orange with its shield icon (`MacToolbarModel.resolveComposerApprovalMode`,
        with click-to-explain popover + explicit mode selection strictly where live backend modes are already supported;
        never adds a new bypass toggle), plus Info tab details. Terminal sessions (which have no chat composer) keep
        `Auto-approve` in the window toolbar.
      - *Desktop control attached, provider notices, and live microphone or active/paused meeting recording:* labelled toolbar
        items (orange for notices/paused, red for live mic/recording), shown strictly while active.
      - *Errors, connection, resuming, rate limits, usage warnings (>= 80% context or scoped provider quota), and recovered
        unsent drafts:* at most one quiet line directly above the floating composer (`MacToolbarModel.buildComposerStatusLine`,
        strict priority order: errors > disconnected/reconnecting > resuming > rate limit > usage >= 80% > recovered draft;
        terminal sessions keep their status line above the macro bar).
      - *Host color tag:* shown in the toolbar whenever configured by the user (and on approval/browser-help cards).
    - **Session tabs in the main area (PA-437):**
      - *Design decision 1 — Custom quiet tab bar inside the main detail area (chosen) vs. native macOS window tabs (`NSWindow.tabbingMode`):*
        Each native `NSWindow` tab would instantiate a full `MacShellWindowView` scene — duplicating the sidebar,
        `NativeHomeStore` fleet poller, usage/mission stores, inspector, and off-screen `WKWebView` across every open tab
        (10× redundant polling and WebContent memory at 10 tabs) while preventing single-click preview-tab replacement and
        custom `MacSidebarTrailingDot` indicators. Placing a quiet custom tab strip (`MacSessionTabBarView`) at the top of
        `MacNativeHomeView`'s detail column keeps one shared sidebar, toolbar, inspector, and pre-warmed `WKWebView` per
        window, stays 100% hidden when fewer than two items are open (`MacSessionTabState.shouldShowTabBar`), uses system
        text styles with zero glass (glass stays on floating controls only), and preserves full macOS multi-window support
        via **Move to New Window** (`WindowLaunchRequest` + strictly in-memory `MacMovedTabWindowPayload`).
      - *Design decision 2 — Bounded per-window connected-tab LRU pool (`MacSessionTabLimits.defaultMaxConnectedTabs = 4`):*
        `MacSessionTabStore` keeps at most **4** tabs live-connected per window (the active tab plus the 3 most-recently-used
        background tabs) with warm `NativeChatStore` (via `resumeOrOpen` / `detachViewKeepingStreamWarm`), `NativeTerminalStore`
        (disconnecting only `CADisplayLink` while off-screen so background GPU rendering is zero while PTY output stays
        buffered), `NativeNotesBrowserStore`, and `NativeDocWorkspacesStore` instances. Opening or selecting a 5th tab evicts
        the least-recently-used non-active tab's live store (`disconnectAndWipePreservingSharedDraftStore(saveActiveDraftFirst: true)` /
        `disconnectAndWipe()`), freeing its WebSocket/SSE stream, timeline, and 5,000-line terminal scrollback while
        retaining strictly in RAM: (a) tab order/metadata, (b) `MacTabScrollState` (`scrollOffsetY`, `isPinnedToBottom`,
        active note path, vault sidebar state via `MacScrollViewPositionTracker` & `MacCoreTextTerminalContainerView`),
        (c) unsent chat drafts and staged composer attachments (`NativeChatComposerAttachment`, pure in-memory bytes with
        zero disk writes; opt-in via `NativeChatStore.preservesStagedAttachmentsInMemory = true` set by macOS
        `MacSessionTabStore` / `MacNativeChatView` so iPhone/iPad keep their unchanged default of clearing staged
        attachments on chat switch) in the window's shared `NativePromptQueueStore`, and (d) live running, unread, and needs-you
        status dots computed from `NativeHomeStore` + `AttentionInboxStore` via `MacSessionTabStatusResolver` (strictly
        reusing `NativeChatStatusDotState` / `MacSidebarTrailingDot`'s 4-state priority and VoiceOver copy). Re-selecting an evicted tab
        reconnects seamlessly and restores its draft, staged attachments, and scroll position; **Move to New Window**
        carries the draft, staged attachments, and scroll state in `MacMovedTabWindowPayload` (strictly in RAM) and clears
        the source window's copy immediately.
      - *In-flight resume & initial-prompt LRU eviction protection (PA-440):* Tabs whose `NativeChatStore` has a finished-chat
        resume (`POST /api/sessions` / pre-resume attachment upload) or a launch/post-resume first prompt in flight
        (`hasInFlightResumeOrInitialPrompt`, plus `pendingLaunchPrompts` in `MacSessionTabStore`) are passed in
        `evictionProtectedIDs` to `MacSessionTabState`. LRU trimming skips protected tabs and may briefly exceed
        `maxConnectedTabs = 4` when all non-active connected tabs are protected, then automatically trims excess unprotected
        tabs back down to the cap via `evictExcessConnectedTabs` once the resume or initial prompt finishes or fails.
        Background resume completion replaces the tab in place without stealing focus (`preserveActiveIfInactive: true`) and
        delivers the first prompt once via a store-owned `ensureOpenForPendingInitialPrompt` task (unaffected by SwiftUI view
        switching and reused by `resumeOrOpen`). If a resume or first prompt fails in the background, the draft, staged
        attachments, and any pre-uploaded attachment IDs remain intact in RAM for return; App Lock, logout, server switch,
        and server delete still wipe every tab and in-flight task immediately with zero protection bypass.
      - *Web parity, interactions & unsaved-note close guard:* Tabs hold chats (Pocket Agent, coding sessions, transcripts),
        PTY terminals, Notes vaults, and Document Workspaces, deduplicated by host-qualified `FastPathTargetSelection.id`
        (host labels appear on tabs strictly when open tabs span multiple Hub hosts). Single-clicking a sidebar row reuses
        the single italicized preview slot in place (never overwriting a preview tab holding unsaved note edits); double-clicking
        a sidebar row or preview tab promotes/pins it permanently in place (typing a draft, sending terminal input, entering
        note Quick Edit, or opening via New Session / Mission Control / Context Menu / Global Search also opens or promotes
        permanently). Drag-to-reorder uses `MacSessionTabDragLayout` midpoint crossing (matching `TabBar.tsx`, with zero
        external drag/pasteboard payload exposure). Tab context menus provide **Keep Tab Open** (preview only), **Close**,
        **Close Others**, and **Move to New Window**, plus a leading overflow chevron menu listing all open tabs. Closing a
        tab never stops its server session; closing or moving a Notes tab with unsaved edits or a parked HTTP 409 conflict
        (`MacSessionTabClosePlanner`) focuses that tab and prompts **Save & Close/Move** (when `canSave`), **Discard &
        Close/Move**, or **Cancel**.
      - *Mac tab shortcuts & conflict check (`PocketAgentMacApp.swift` + `MacSessionTabShortcutMatcher`):* Audited every
        existing menu and view binding (`⌘N`, `⌘⇧N`, `⌘⌥N`, `⌘K`, `⌘⇧F`, `⌘R`, `⌘⇧S`, `⌘[` Back, `⌘E` Quick Edit, `⌘⇧A`
        Annotations, `MacTerminalKeyMapper`, `MacBrowserPolicy`, global hotkeys):
        - `⌘T` — **File → New Tab** (no main-window conflict; modal Shared Browser sheet keeps its own `⌘T` isolated while
          its surface is first responder).
        - `⌘W` — **File → Close Tab** (enabled strictly via `MacWindowTabMenuCapabilities.canCloseTab` when the key shell
          window has `>= 2` tabs or a single dirty note tab, is not showing Activity/Mission Control, and has no attached
          sheet, letting AppKit's native `File → Close` handle `⌘W` for Activity, Settings, Quick Capture, modal sheets, and
          single clean windows) paired with `⌘⇧W` (**Close Window**). While Activity (`isShowingMissionControl`) covers the
          tab area, all tab commands (`Close Tab`, `Close Other Tabs`, `Keep Tab Open`, `Move Tab to New Window`, `⌘⇧[`/`⌘⇧]`,
          and `⌃Tab`/`⌃⇧Tab`) disable via `MacWindowTabMenuCapabilities` and re-sync when leaving Activity.
        - `⌘⇧[` / `⌘⇧]` — **Window → Show Previous Tab / Show Next Tab** (zero conflict; leaves `⌘[` intact as Back),
          alongside `Keep Tab Open`, `Close Other Tabs`, and `Move Tab to New Window` in the native **Window** menu.
        - `⌃Tab` / `⌃⇧Tab` — secondary tab cycling in `MacShellWindowRegistrar`'s local key monitor via
          `MacSessionTabShortcutMatcher` strictly when the shell window is key, unlocked, has no attached sheet, and has
          `>= 2` open tabs (passing through untouched otherwise).
      - *Privacy, App Lock & `mbp` 10-tab verification protocol:* Open tabs, scroll positions, drafts, staged composer
        attachments, and staged Move-to-New-Window payloads live strictly in memory (zero disk or `UserDefaults` writes).
        Engaging App Lock hides and wipes all tabs, pooled stores, drafts, and staged attachments immediately; logout, HTTP
        401, server switch, origin edit, and server deletion close and wipe all tabs, drafts, and staged attachments
        immediately. Because this container is Linux without macOS/Xcode, 10-tab resource numbers
        must be recorded on `mbp`: build via `apps/ios/scripts/test-macos.sh` & `build-macos.sh --ad-hoc`, open 10 mixed
        tabs (e.g. 5 coding/Pocket Agent chats, 3 PTY terminals, 2 Notes vaults), capture Activity Monitor / `vmmap` /
        `top` RSS memory and idle + streaming CPU% before and after cycling through all 10 tabs (confirming live
        connections remain capped at `<= 4` and background terminals consume ~0% render CPU), and attach Light + Dark
        screenshots showing single-tab quiet mode vs. 2+ tab strip with status dots.
  - **M1C Mission Control, New Session Launcher, Attention Inbox & Usage Rings (PA-419):** Mirrors iOS Batch 7A
    (PA-393) and Batch 5B (PA-357) with zero new backend endpoints by reusing Foundation-only `AttentionInboxStore`,
    `NativeMissionControlStore`, `NativeSessionLauncherStore` / `NativeSessionLauncherClient`, and
    `NativeUsageStore` / `NativeUsageClient` (plus `MacFastPathPolicy` helpers and host-state isolation in
    `NativeSessionLauncherStore.switchHost`):
    - `MacAttentionInboxView` (`MacApp/Ops/`): reachable from `MacNativeHomeView` sidebar, `MenuBarExtra` (footer +
      clickable Approvals/CI summary tiles), toolbar button, `Navigation → Attention Inbox…` (`⌘⇧I`),
      `pocketagent://inbox` deep link, and `openAttentionInbox` web bridge (`BridgeCapabilities.macOSDefault().attentionInbox = true`).
      Renders memory-only pending tool approvals (explicit **Allow / Deny** clicks + non-full-swipe actions, zero
      timers, never auto-approving), browser-help handoffs, failed CI builds (**Send failure**, optional **Diff**,
      **Open**), Knowledge Studio due reviews, and interactive `inbox/digest-*.md` checkboxes.
    - `MacMissionControlView` (`MacApp/FastPath/`): reachable from sidebar, `MenuBarExtra`, `Navigation → Mission Control`
      (`⌘⇧M`), and `#/agents` / `#/hub/agents` when Fast-Path is enabled (opens full-width inline via
      `FastPathRouter.isShowingMissionControl`, or as a sheet when Fast-Path is OFF). Renders a 3-column Kanban board
      (**Needs You** pinned leftmost with fail-closed, rendered-ID-bound inline Allow/Deny and partial-fetch / offline
      Hub host warnings via `MacFastPathPolicy.effectiveMissionControlWarnings`, **Running** with display-only 1 s
      elapsed timer and model badge, **Idle / Recent**), Stop/Interrupt/Detach confirmation dialog, 1-click
      **Open / PTY / Diff / Files** actions (wiring into the docked `MacWorkspaceInspectorView` or WebView PTY), and
      **Full Web** toggle.
    - `MacNewSessionSheet` (`MacApp/FastPath/`): reachable from sidebar `+ New Session` / `+ New Chat`, project context
      menus, Mission Control `+ New`, toolbar, `MenuBarExtra`, `File → New Session…` (`⌘⇧N`), and
      `New Pocket Agent Chat…` (`⌘⌥N`). Supports coding sessions (with optional git worktree creation) and Pocket Agent
      chats; enforces `skipPermissions == false` by default with explicit disclosure banner (resetting on agent, host,
      or mode switch, and clearing host-scoped options on `switchHost` failure); queues optional initial prompts
      strictly in memory via `NativeChatStore.queueInitialPromptForLaunch` when Fast-Path is enabled; and routes into
      `MacNativeChatView`, `MacNativeTerminalView`, or `WKWebView` via `MacFastPathPolicy.resolveNewSessionDestination`
      (honoring `FastPathRouter.shouldUseNativeTerminal`).
    - `MacUsageView` (`MacApp/FastPath/`): concentric SwiftUI quota rings (`MacUsageRingGauge`) embedded in
      `MacNativeHomeView`'s sidebar header plus an expandable detail `.popover` (`MacUsageDetailPopover`) showing
      per-host/per-provider windows, live reset countdowns (display-only 30 s `TimelineView`), and spend/token
      breakdown (ignoring unknown providers cleanly via `NativeUsageParser`).
    - All stores, popovers, sheets, and pending shell presentations (`MacPendingShellPresentation`) remain strictly
      memory-only and wipe/dismiss immediately on App Lock, logout, server switch, origin edit, or server deletion.
  - **M1D True Native 120 Hz PTY Terminal Renderer & Macro Strip (PA-420):** Mirrors iOS Batch 7B (PA-394) and Batch 6B
    macro strip (PA-362) with zero new backend endpoints, zero paid entitlements (`CoreText.framework` and
    `QuartzCore.framework` linked in `apps/ios/project.yml` under `PocketAgentMac`), and `apps/ios/MacApp/Terminal/`:
    - `MacTerminalInput.swift` (`PocketAgentCore`, Foundation-only): `MacTerminalPreferencesStore` (non-secret
      `optionAsMetaEnabled` boolean, default `false`), `MacTerminalFontZoom` (`9...28 pt`, default `13 pt`),
      `MacTerminalPasteSanitizer` (strips `\x1b[200~`/`\x1b[201~` markers, `ESC`, `C0` except `\t`/`\r`/`\n`, `DEL`,
      and `C1` `0x80...0x9F`, normalizing `\r\n`/`\n` to `\r` before optional bracketed paste wrapping),
      `MacTerminalIMEBuffer` (`NSTextInputClient` composing text state machine preventing premature emission and
      duplicate commits), `MacTerminalKeyMapper` (Option-as-Meta vs macOS accents, Ctrl/Cmd shortcuts, arrows in normal
      and DECCKM modes, F1–F12, AppKit PUA `0xF700...0xF8FF` rejection, App Lock refusal), `MacTerminalSelection`
      (drag/word/line selection with soft-wrap joining, wide CJK handling, and scrollback eviction adjustment), and
      `MacTerminalTokenHitTester` (column-aware URL and Git commit-hash hit testing).
    - `MacCoreTextTerminalView.swift` (`MacApp/Terminal/`): `NSView` + CoreText `CTLineDraw` renderer paced by
      `NSView.displayLink(target:selector:)` (`CADisplayLink`, 60–120 Hz via `WeakDisplayLinkProxy`, restarted on screen
      changes) inside an `NSScrollView` over `TerminalBufferEngine` (VT100/xterm-256color/truecolor, 5,000-line bounded
      memory-only scrollback, alternate screen, bracketed paste, write-only OSC 52) and `NativeTerminalClient`
      (`WS [/h/<hostId>]/api/ws?v=21`, `afterSeq`/`epoch` replay on `MacNetworkPathObserver` recovery). Implements
      `NSTextInputClient` (inline composing overlay + `firstRect` cursor anchor), `NSUserInterfaceValidations`
      (`copy:`/`paste:`/`selectAll:`), `⌘+`/`⌘-`/`⌘0` zoom, native mouse drag/double-click/triple-click selection with
      edge auto-scroll, `⌘`-click URL/commit-hash copy (`⇧⌘`-click opens `http(s)` URL), and context menu.
    - `MacNativeTerminalView.swift` & `MacTerminalMacroBarView.swift` (`MacApp/Terminal/`): dark `#0b0e13` chrome,
      write-only OSC 52 toast (`"Copied from terminal"`, never logging clipboard, refusing `?` reads), toolbar controls
      (**⌥ Meta**, **Links** copy popover, **Diff**, **Files**, **Inspector**, **Wake** ref-counted `MacKeepAwakeManager`
      lease, 1-click **Web** xterm.js fallback, **Stop** confirmation dialog), editable `TerminalMacroStore` macro strip
      & native macOS editor sheet (non-secret local commands only), and shared `MacCompactTerminalView` upgrading the
      **Terminal** tab in `MacWorkspaceInspectorView` (replacing the plain-text snapshot and single-line command field).
    - Preferences & PTY routing: **Native PTY Terminal (120 Hz CoreText)** (defaults ON when Fast-Path is enabled via
      `FastPathRouter.shouldUseNativeTerminal`) and **Use Option (⌥) as Meta Key** toggles in `MacPreferencesView` /
      `MacAppState`; sidebar PTY entries, project PTY rows, `MacMissionControlView`, and `MacNewSessionSheet` route PTY
      sessions into `MacNativeTerminalView` when enabled and fall back to `WKWebView` otherwise. Strictly memory-only
      buffers (plus IME & selection state) wipe immediately on dismiss, App Lock, logout, server switch, origin edit,
      or deletion (including disabling Fast-Path or Native Terminal).
  - **M1E Full-Window Git Diff Viewer, Code Reader, Quick Look & Ops Console (PA-421):** Mirrors iOS Batch 6B diff
    viewer (PA-362), Batch 7C code/ops (PA-395), and Batch 4 Quick Look (PA-351) with zero new backend endpoints, zero
    paid entitlements (`QuickLook.framework` and `QuickLookUI.framework` linked in `apps/ios/project.yml` under
    `PocketAgentMac`, `BridgeCapabilities.macOSDefault()` advertising `diffViewer: true` and `quickLook: true`), and
    `Package.swift` / `PocketAgentUI` untouched:
    - `MacOpsPolicy.swift` (`PocketAgentCore`, Foundation + Combine): `MacOpsConsoleTab`, `MacOpsConsoleRequest`,
      strictly memory-only `MacDiffViewerStore` (backed by `DiffViewerMemoryCache` and monotonic generation tokens with
      post-await lock/auth guards), and pure `MacOpsPolicy` helpers (session/project/Mission Control/URL request
      resolution, hunk wrapping, Shift-click/range line selection, terminal Ask Agent gating, same-origin MIME-checked
      `QuickLookRequest` builder, and explicit Hub host resolution). `QuickLookTempStaging` in `QuickLook.swift` also
      protects its parent `PocketAgentQuickLook/` directory (`0700` + `isExcludedFromBackup = true`), removes failed
      staging directories on write error, and adds `removeAll()`.
    - `MacQuickLookPresenter.swift` (`MacApp/Platform/`): native AppKit `QLPreviewPanel` integration with
      `PocketAgentMacAppDelegate` responder-chain ownership (`@NSApplicationDelegateAdaptor`), `OriginGuard` same-origin
      redirect refusal, `MTLSChallengeHandler`, `MacSessionCookieProvider` on an ephemeral `URLSession`, 20 MiB streaming
      cap, and isolated per-preview temp dirs (`0700`/`0600`, excluded from backup) wiped immediately on panel close,
      replacement, dismiss, App Lock, logout, server switch/origin edit/delete, and app termination. Also replaces
      `NSWorkspace.shared.open` in `MacWorkspaceInspectorView`'s **Artifacts** tab and handles `WKWebView`
      `openQuickLook` bridge messages (returning `pocketagent:native-quicklook-result`).
    - `MacNativeDiffViewerView.swift` (`MacApp/Ops/`): dedicated full-size sheet (default side-by-side split, toggleable
      to unified) reusing `GitDiffParser` with collapsible changed-files rail, file-jumper menu, prev/next hunk
      navigation, line-level **Ask Agent** pre-fill (native chat draft, sanitized non-executing bracketed paste via
      `NativeTerminalStore.insertSanitizedPromptReference` for active PTY terminals, or `WKWebView`
      `pocketagent:native-diff-ask-agent` — never auto-sending), open-file jump to Code Reader, zero-secret Route Handoff
      QR, and session/planner **Artifacts** tab opening in `QLPreviewPanel`. Wired from `pocketagent://diff` (deferred
      while locked), `WKWebView` `openDiffViewer`, `MacAttentionInboxView`, `MacNativeChatView`, `MacNativeTerminalView`,
      `MacMissionControlView`, `MacWorkspaceInspectorView` (expand button), and `⌘⇧D`.
    - `MacNativeCodeReaderView.swift` (`MacApp/Ops/`): split-pane `MacNativeFileBrowserView` + `MacNativeCodeReaderView`
      reusing `NativeFileBrowserStore` / `NativeFileBrowserClient` / `CodeReaderSyntaxHighlighter` with breadcrumb tree
      navigation, recursive fuzzy filename search, dark `#0b0e13` syntax-highlighted viewer with line numbers, font size
      controls, wrap toggle, copy snippet/file, and click/Shift-click line-range **Ask Agent** pre-fill (never
      auto-sending). Wired from `MacNativeHomeView` (sessions, terminals, projects), `MacNativeChatView`,
      `MacNativeTerminalView`, `MacNativeDiffViewerView`, `MacMissionControlView`, `MacWorkspaceInspectorView`, and `⌘⇧O`.
    - `MacNativeCiLogView.swift` & `MacNativeCronWebhooksView.swift` (`MacApp/Ops/`): reusing `NativeCiLogStore`,
      `NativeOpsConsoleStore`, and `NativeOpsClient` for searchable CI build logs with **Jump to Error**, **Copy
      Excerpt**, and explicit 1-click **Send Failure to Agent** (`explicitUserAction: true`, never auto-sending), plus
      the Cron / Webhooks / CI Ops Console (explicit Hub host selection, pause/resume sending strictly `{"enabled": ...}`
      without altering `skipPermissions`, persistent `skipPermissionsEnabled` disclosure, explicit confirmation dialog
      for manual runs, zero webhook secret reveal). Wired from `MacNativeHomeView` sidebar, `MacShellWindowView` toolbar,
      `MacAttentionInboxView` CI rows (`Logs` + `Ops Console`), `MacMenuBarView` (`Logs` + `Ops Console…`), and `⌘⌥O`.
    - Strictly memory-only caches wipe immediately on dismiss, App Lock, logout, `memoryWipeSequence`, server switch,
      origin edit, or deletion, with all privileged actions denied while locked.
  - **M2A Native Notes Browser, Markdown Reader, Quick-Editor & Annotations (PA-422):** Mirrors iOS Batch 7D (PA-396)
    and Batch 8D (PA-402) inside `apps/ios/MacApp/Notes/` with zero new backend endpoints, zero paid entitlements
    (`ENABLE_APP_SANDBOX: NO`), and `Package.swift` / `PocketAgentUI` untouched:
    - `MacNotesPolicy.swift` (`PocketAgentCore`, Foundation-only): `MacNotesOpenRequest`, `MacNotesEditorLayoutMode`,
      `MacAnnotationKindFilter`, `MacParsedNotesRoute`, and pure helpers (hash-route parsing rejecting `.obsidian/`,
      `.git/`, `.annotations/`, `.worktrees/`, `.pocketagent-notes/`, and `..` traversal while deferring `?date=today`,
      breakouts, `.ink`, `.excalidraw`, `.canvas`, `.pdf`, and images to WebView; quick-edit eligibility; dirty-draft
      switch guard; read-only `OfflineNotesCache` vault synthesis strictly when M2B's opt-in toggle is enabled; default
      vault resolution; **Ask Vault AI** chat matching; anchor-passage extraction; Quick Capture refresh matching).
      `PocketAgentDeepLink.parse` also accepts `pocketagent://note` and `pocketagent://notes` (query or path form,
      strictly validated against `.obsidian/` and traversal) mapping onto existing `.openRoute` (deferred while locked,
      no enum-case change).
    - `MacNotesBrowserView.swift`: collapsible folder tree rail, instant local + debounced online vault search reusing
      `NativeNotesBrowserStore` / `NativeNotesClient`, read-only `OfflineNotesCache` fallback when M2B's opt-in cache is
      enabled (M2A never enables caching), and top **Resume / Discard** banner whenever a dirty draft or parked HTTP 409
      conflict is held on another note, vault, or Hub host.
    - `MacNoteReaderView.swift`: shared `MacNoteMarkdownView` (GFM pipe tables, dark `#0b0e13` syntax-tinted code cards
      reusing `CodeReaderSyntaxHighlighter` with 1-click Copy, foldable Obsidian callouts, clickable `[[wikilinks]]` /
      `#tags`, and live `- [ ]` checkbox toggling with `baseVersion` HTTP 409 conflict reload), wikilink history back
      (`⌘[`), **Quick Edit** (`⌘E`), **Annotations** toggle (`⌘⇧A`), zero-secret Route Handoff QR, **Quick Append** bar
      (text, on-device dictation via `MacSpeechDictationController`, voice memo via `MacVoiceMemoRecorder`, plus vault-
      scoped Quick Capture handoff), and 1-click Full Web / Ink / Excalidraw handoff menu.
    - `MacNoteEditorView.swift`: native AppKit `NSTextView` (`MacMarkdownNSTextView`, TextKit 1) with CJK IME safety
      (`hasMarkedText()` via `NativeMarkdownIMESyncPolicy`), in-place `NSTextStorage` syntax tinting preserving native
      undo/redo, formatting toolbar + shortcuts (`⌘1`–`⌘3`, `⌘B`, `⌘I`, `⌘E`, `⌥⌘C`, `⌘⇧X`, `⌘L`, `⌘S`, `⌘⇧P`), live
      `[[wikilink]]` autocomplete, optional side-by-side live preview (`HSplitView`), on-device dictation with explicit
      cloud disclosure, `baseVersion`-checked saves with parked HTTP 409 side-by-side comparison sheet (**Reload Server**
      vs explicit **Overwrite with Mine**), and strict `.obsidian/` no-write enforcement.
    - `MacNoteAnnotationsPanel.swift`: collapsible side/inline panel reusing `NativeAnnotationsStore` /
      `NativeAnnotationsClient` (Highlights, Remarks, Callouts, kind filters, Add/Edit/Delete with confirmation, fail-
      closed read-only banner for `.invalid` sidecars, and 1-click **Ask Vault AI** pre-fill — never auto-sending).
    - Wired into `MacNativeHomeView`'s Notes Vaults section (with sidebar dirty-draft Resume/Discard banner preserved
      across vault/host switches), `MacShellWindowView` (in-place when Fast-Path is enabled, full-size sheet when off,
      plus toolbar button and Quick Capture commit refresh), `MacMenuCommands` (`⌘⇧B`), `MacMenuBarView`, and
      `pocketagent://note` / `pocketagent://notes` / `pocketagent://daily-note` deep links (deferred while locked).
      Strictly memory-only unless M2B's opt-in cache is enabled; all stores wipe immediately on App Lock, logout,
      `memoryWipeSequence`, server switch, origin edit, server deletion, or sheet/window close (and `MacAppState` wipes
      `offlineNotesCache.wipeServer` on logout, origin edit, and server delete).
- **Crash-safe background Meeting & Lecture recorder + dynamic `AppEntity` Siri/Shortcuts pickers (PA-363, `FreeDev` / `FreeRelease` / `PaidRelease`):**
  - **Chunked crash-safe staging (`MeetingRecorderStore.swift` in `PocketAgentCore`, iOS 17+ & macOS 14+ compatible):**
    Stages sequential bounded truncation-tolerant AAC-in-CAF (`.caf`) segments (default 5-minute chunks, capped at
    120 min total duration and 128 MiB total disk budget, max 24 pending sessions; legacy `.m4a` filenames in existing
    manifests remain supported) inside app-private Application Support (`PocketAgentMeetingStaging/`,
    `isExcludedFromBackup = true`, `#if os(iOS)` `FileProtectionType.completeUnlessOpen` on directory, chunks, and
    atomic `manifest.json` — never in App Group, iCloud, Spotlight, or logs). Writes `manifest.json` atomically before
    opening each segment and on every rollover, interruption pause/resume, and upload checkpoint so an OS kill, battery
    drop, or phone call never loses completed segments (relaunch promotes non-empty in-flight segments to `.staged` with
    `recoveredFromCrash = true` and sweeps 0-byte stubs). Manifest read failures (e.g., background launch while iOS
    protected data is unavailable) are treated as retryable — keeping `manifest.json` untouched, skipping the orphan
    sweep, refusing overwrites while deferred, and reloading via `reloadIfManifestDeferred()` when
    `UIApplication.protectedDataDidBecomeAvailableNotification` fires. Only readable `manifest.json` bytes that fail
    JSON decoding are quarantined to `manifest.corrupt-<epochMs>-<id>.json` (skipping the orphan directory sweep on
    that and subsequent launches while any quarantined manifest exists).
  - **Background capture & interruption handling (`LongFormAudioRecorder.swift`, `MeetingRecorderView.swift`):**
    Reuses `UIBackgroundModes: audio` and coordinates exclusive single-mic ownership via
    `AudioSessionManager.acquireMicLease(..., owner: .meetingRecorder)`. Auto-pauses cleanly on
    `AVAudioSession.interruptionNotification` `.began` (closing the current segment safely) and resumes into the next
    sequential chunk on `.ended` when `.shouldResume` is set (or remains safely paused until user action). Accessible
    from `ServerSwitcherView`, `NativeQuickCaptureView`, `pocketagent://meeting-recorder`, and `OpenMeetingRecorderIntent`,
    with a pending-recordings list offering **Retry**, **Export Audio** (`UIActivityViewController`), and
    confirmation-gated **Delete**.
  - **Sequential transcription upload, Notes auto-ingest & guaranteed cleanup (`MeetingRecorderUploader`):**
    On stop, `NetworkPathObserver` reconnect, or `UIApplication.protectedDataDidBecomeAvailableNotification` (strictly
    when App Lock is unlocked, OS protected data is available via `ProtectedDataAvailabilityChecker` /
    `ProtectedDataRuntimeTracker`, and the active server matches the recording's originating `ServerProfile.id` —
    cross-server uploads are refused with `serverProfileMismatch` and left pending),
    `AVFoundationMeetingAudioTranscoder` first probes file readability via `FileHandle` (throwing retryable
    `fileAccessUnavailable` on any open/permission/Data Protection error so audio is never misclassified as corrupt or
    deleted), then decodes each `.caf` (or legacy `.m4a`) segment in memory to 16 kHz mono Int16 PCM and uploads
    sequentially in chronological order to `POST [/h/<hostId>]/api/voice/transcribe` (with per-chunk
    `Idempotency-Key` headers, `target: "note"`, continuity prompt tails `<= 240` chars, and
    `apps/server/src/routes/voice.ts` `bodyLimit` matching `VoiceAudioUpload`'s 10 MiB cap plus automatic HTTP 413
    20-second sub-slicing fallback for older servers). Cleanly closed chunks (`recoveredFromCrash == false`) are never
    auto-deleted on decode errors; crash-recovered chunks that fail decoding due to confirmed content corruption
    (`corruptAudioSegment`) are marked `.unrecoverable` (`"[audio segment N unrecoverable]"`) while keeping all audio
    intact if zero chunks decode (`noDecodableAudio`, never saving a placeholder-only note). Live App Lock and
    protected-data availability are re-checked dynamically before every chunk, sub-slice, Notes ingest part, and
    follow-up step so locking mid-upload pauses cleanly back to `.pendingUpload`. Retries after partial failure or lock
    pause skip already-transcribed chunks and already-saved capture parts idempotently. `MeetingTranscriptStitcher`
    builds timestamped Markdown (`### [MM:SS – MM:SS]`) and saves to the chosen Notes vault via
    `POST /api/notes/vaults/:id/capture` (`daily` / `inbox`, automatically splitting transcripts exceeding the server's
    `128 Ki` character cap into ordered `<= 120,000` UTF-16 code-unit parts with deterministic per-part `captureId`s and
    `"(part i/n)"` headings/titles) or Knowledge Studio `raw/` (`GET /config` `knowledge.folders.raw` + `POST /note`
    deterministic path handling `409` idempotently). Deletes every local audio chunk file immediately once server save is
    confirmed (or on explicit user discard). Optional user-selected **Summarize & Extract Action Items** toggle creates a
    vault-attached Pocket Agent chat (`docWorkspaceId`) and sends the follow-up prompt without ever auto-approving edits.
  - **Dynamic `AppEntity` Siri & Shortcuts pickers (`PocketAgentEntityCache.swift`, `PocketAgentEntities.swift`, `HeadlessPocketAgentIntents.swift`):**
    Exposes `PocketAgentHostEntity` (Hub hosts), `PocketAgentBotEntity` (Pocket Agents), and `PocketAgentVaultEntity`
    (Notes vaults) as `AppEntity` + `EntityStringQuery` types (composite `hostID::itemID` IDs prevent multi-host Hub
    collisions), backed strictly by sanitized non-sensitive metadata (`id`, `displayName`, `kind`, optional host label)
    stored in `entity-cache.json` (`isExcludedFromBackup = true`), refreshed on foreground/auth by
    `PocketAgentEntityRefresher`, and cleared immediately on logout (`setAuthenticated(false)` / HTTP 401/403), server
    switch, or server deletion. Upgrades `CheckPocketAgentStatusIntent`, `CaptureToPocketAgentIntent`, and
    `AskPocketAgentIntent` to accept typed `AppEntity` pickers and return structured `String` values for Shortcuts
    chaining while preserving never-auto-approve and `AppLockPolicy` refusal when locked or signed out.
- **Native terminal touch trackpad, custom command macro strip & SwiftUI Git Diff / artifact reviewer (PA-362, `FreeDev` / `FreeRelease` / `PaidRelease`):**
  - **Shared read-only Git Diff endpoint (`packages/protocol/src/session.ts`, `apps/server/src/sessions/diff.ts`, `apps/server/src/routes/sessions.ts`):**
    Extracts `readSessionGitDiff` from MCP `get_session_diff` (re-validating `info.cwd` via `workspaces.resolveWorkspacePath`
    on every call, running `execSafeGit` for `status --porcelain=v1 --branch` and `diff HEAD --no-color --no-ext-diff --no-textconv`
    with unborn-`HEAD` `--cached` fallback, clamping `maxChars` to `500...200_000`) and exposes
    `GET /api/sessions/:id/diff` (`Cache-Control: no-store`, browser cookie or bound Hub `pah_` auth only via
    `refuseDisallowedPrincipal`, transparently proxied by the Hub under `/h/<hostId>/api/sessions/:id/diff`).
  - **Touch Trackpad Mode & Custom Command Macro Strip (`TerminalMacroStore.swift`, `TerminalMacroBarView.swift`, `PocketWebViewController.swift`, `TerminalPage.tsx`):**
    Opt-in 1-finger `UIPanGestureRecognizer` active strictly on PTY terminal routes (`routeKind == .terminal`, disabled on
    Notes/Ink/Chat/`/code/` and while locked) quantizes horizontal/vertical movement via `TerminalTrackpadQuantizer` into
    discrete arrow-key (`\x1b[A/B/C/D`) or tmux scroll steps with `.selection` haptics and dispatches origin-scoped
    `pocketagent:native-key` (`source: 'trackpad'`). `TerminalMacroBarView` docks a compact 38 pt scrollable pill strip
    above `MobileKeyBar` (signaling `html.ios-native[data-native-macro-bar='visible']` so terminal rows are never occluded)
    with default macros (`git status`, `git diff`, `tmux ls`, `Ctrl+B [`, `Ctrl+C`) and a SwiftUI `TerminalMacroEditorSheet`
    (add/edit/reorder/delete/reset). `TerminalMacroStore` persists non-secret commands locally (`UserDefaults`, schema v1,
    deterministic IDs, sync-friendly for PA-365 without iCloud sync yet) and rejects secret/token-like sequences. Terminal
    output is never persisted.
  - **Pure-Swift Git Diff parser & `NativeDiffViewerView` (`GitDiffParser.swift`, `DiffViewerModels.swift`, `NativeDiffViewerView.swift`, `native-bridge.ts`):**
    `GitDiffParser` (Foundation-only in `PocketAgentCore`, iOS 17+ & macOS 14+ compatible) parses multi-file unified diffs
    (renames, new/deleted/untracked files, binary markers, `@@ -a,b +c,d @@` hunk line numbers, side-by-side alignment
    rows, bounded file/line/hunk caps, truncation indicators). `NativeDiffViewerView` opens from
    `window.__pocketAgentNative.openDiffViewer` (also aliased on `window.pocketAgentNative` on the allowed main-frame
    origin only), `pocketagent://diff?...`, `AttentionInboxView` (approval & CI rows), `AgentPane`, and `TerminalPage`.
    Renders unified diff with colored gutter line numbers, a file jumper, and prev/next hunk controls on iPhone, plus a
    toggleable side-by-side split view on iPad regular width. Tapping or context-menuing any diff line triggers **Ask Agent
    about this line** (or **Insert** for terminal-transport sessions, plus an explicit **Copy** action with inline confirmation),
    routing to the session and pre-filling `PromptBox` / `NativeChatView` — or inserting into a live connected PTY `TerminalPage`
    via sanitized bracketed paste (`\x1b[200~ ... \x1b[201~`, neutralizing newlines/escapes/controls so it never executes, and
    surfacing an explicit Copy fallback notice on exited terminals) via `OriginGuard`-checked `pocketagent:native-diff-ask-agent`
    — **never auto-sending** and never silently dismissing on delivery failure. The **Artifacts** tab fetches
    `GET [/h/<hostId>]/api/sessions/:id/artifacts` (or `/api/planner/chats/:id/artifacts`) and opens entries in the
    existing `QuickLookPresenter` (`allowMarkup: false`). `DiffViewerMemoryCache` and `NativeDiffViewerStore` are strictly
    in-memory (zero disk/UserDefaults/App Group/iCloud/Spotlight/log persistence) and cleared immediately on dismiss, App
    Lock, logout, server switch, or server delete.
- **Zero-WebView cold-start native SwiftUI Home/Fleet browser & 120 Hz streaming Chat fast-path (PA-361, `FreeDev` / `FreeRelease` / `PaidRelease`):**
  - **Fast-Path Router & silent WKWebView pre-warming (`FastPathRouter.swift`, `ServerSwitcherView.swift`, `RootShellView.swift`):**
    Controlled by the **Native Fast-Path Home & Chat** toggle in `ServerSwitcherView` (persisting strictly the single
    boolean `com.shifamily.pocketagent.fastPathEnabled.v1` in `UserDefaults`; as of PA-446, defaults to `true` on iPad
    when unset via `FastPathRouter.defaultFastPathEnabled(isPad:)` and remains `false` by default on iPhone, always
    honoring an explicit stored choice). When enabled, cold-start renders pure SwiftUI (`IPadWideShellView` on
    regular-width iPad, `NativeHomeView` on iPhone and compact iPad) on frame 0 with `shouldMountWebView == false`
    (zero WebView/React blocking), then triggers `beginDeferredWebViewPrewarm` ~120 ms after frame 1 to mount
    `PocketWebViewController` silently off-screen (`opacity(0)`, `allowsHitTesting(false)`). Tapping a PTY terminal,
    Notes vault, Ink notebook, `/code/`, or **Full View** switches immediately to the already-warm WebView on that exact
    hash route alongside a compact **Native Home** return trigger.
  - **Native `NavigationSplitView` Home / Fleet & Sessions browser (`NativeFleetClient.swift`, `NativeHomeStore.swift`, `NativeHomeView.swift`):**
    Pure SwiftUI `NavigationSplitView` (persistent sidebar on iPad, push stack on iPhone) backed by existing
    cookie-authenticated endpoints via `HeadlessHTTPTransport` + `OriginGuard` + `SameOriginRedirectDelegate` (`GET /api/hub/hosts`,
    `GET /api/hub/agents/summary`, `GET [/h/<hostId>]/api/projects`, `GET [/h/<hostId>]/api/sessions`,
    `GET [/h/<hostId>]/api/planner/chats`, `GET [/h/<hostId>]/api/notes/vaults`). Any HTTP `401` clears in-memory state
    and transitions cleanly into `WKWebView` login, returning to Native Home once `setAuthenticated(true)` fires. Renders
    Pending Approvals (enriched up to 5 per refresh from `GET [/h/<hostId>]/api/sessions/:id/permissions` for coding
    sessions — cookie/bound Hub `pah_` auth only, `Cache-Control: no-store`, `SessionPendingPermissionsResponse` — and
    `GET [/h/<hostId>]/api/planner/chats/:id/history` for Pocket Agents; shows tool name + expandable bounded
    command/input preview up to 16 KiB and strictly fail-closed disables inline Allow — offering only Deny + Full View —
    whenever the preview is not loaded, fails to load, exceeds the enrichment budget, has questions, or is truncated),
    Hosts (Hub online/offline & running counts), Coding Agents &
    Sessions (plus live Shells), Pocket Agents, Notes Vaults, and Projects, with pull-to-refresh, instant local
    `.searchable`, swipe actions (Pin via `POST /api/chats/pin`, Stop with `.confirmationDialog` via
    `DELETE /api/sessions/:id`, Open in Terminal), and context menus (Open Native Chat, Open Full Web View, Open in New
    iPad Window, View Diff wired directly to PA-362's `NativeDiffViewerView`).
  - **120 Hz Native Streaming Chat (`NativeChatClient.swift`, `NativeChatStore.swift`, `NativeChatView.swift`):**
    Supports both Pocket Agent chats (`GET /api/planner/chats/:id/history`, long-lived SSE `GET .../events`,
    `POST .../messages` SSE, busy fallback `POST .../queue`, `POST .../approvals/:approvalId`, `POST .../interrupt`) and
    live structured coding-agent sessions (`GET /api/sessions/:id/history`, `ws(s)://...[/h/<hostId>]/api/ws?v=21` via
    `URLSessionWebSocketTask` configured with `maximumMessageSize = 72 MiB` to cover the server's max 64 MiB
    `OUTPUT_BUFFER_BYTES` replay plus 8 MiB JSON/envelope headroom, `Cookie` auth, no `Origin` header, `afterSeq`/`epoch`
    replay, close `4003` → 401 handoff, close `4001` → Full View notice, and `POST /api/sessions/:id/permissions/:requestId`).
    Automatically re-establishes dropped streams with capped exponential backoff (`1s → 30s`) and immediately on scene
    foreground or `NetworkPathObserver` recovery/switch — resuming structured sessions with `afterSeq`/`epoch` (clearing
    stale timeline on epoch change or truncated replay) and refetching history then re-attaching SSE for Pocket Agent
    chats — strictly gated by `AppLockPolicy` (never reconnecting while locked or after clear/logout/server switch/dismiss).
    Uses deterministic FIFO `AsyncStream` event folding with active-turn vs observer SSE deduplication so `text_delta` /
    `thinking_delta` merge smoothly without token doubling. Renders selectable Markdown prose + syntax-tinted code blocks
    with 1-tap Copy (+haptic), collapsible Thinking & Tool-Call pills, inline native Approval Cards strictly requiring
    explicit human confirmation (never auto-approving, zero expiration timers; expandable/scrollable command preview up
    to 16 KiB with **Show full command** toggle; if truncated beyond 16 KiB or flagged truncated, strictly disables
    Allow / Always / Allow for Agent / Allow Globally in both UI and `NativeChatStore` and offers only **Deny** +
    **Full View**; `AskUserQuestion` / HTTP `409` routes cleanly to Full View), a floating `.pocketGlassSurface` composer (text, on-device dictation via `OnDeviceSpeechRecognizer` + Voice
    Mode, `PhotosPicker`, Camera, VisionKit `DocumentScannerView`, and `LiveTextScannerView` uploading via
    `POST [/h/<hostId>]/api/attachments`), a persistent **Full View** toolbar jump (`#/h/<hostId>/s/<id>` or
    `#/planner/<id>`), and **View Diff** / **View Artifacts** wired into PA-362 (`Ask Agent` pre-fills the native
    composer without ever auto-sending). All Core files (`FastPathRouter`, `NativeFleetClient`, `NativeHomeStore`,
    `NativeChatClient`, `NativeChatStore`, `LastUsedHostStore`) remain Foundation/Combine-only so `PocketAgentCoreMac`
    stays compatible on macOS 14+.
  - **Per-Device Last-Used Hub Host (`LastUsedHostStore.swift`, PA-465):** `NativeHomeStore` persists **only** the
    opaque `selectedHostID` keyed by `serverProfile.id` in strictly app-private, device-local `UserDefaults`
    (`UserDefaultsLastUsedHostStore.shared`, never App Group, never iCloud KVS, never Spotlight) across iPhone, iPad,
    and macOS. Cold launches and App Lock lock → unlock cycles restore the remembered host while still wiping all live
    in-memory fleet state while locked; stale or disabled hosts cleanly fall back via `NativeFleetClient` and update
    the stored host; logout (`setAuthenticated(false)`), server deletion (`handleServerDeleted()`), and server
    URL/origin edits clear the server's entry while isolating other profiles; standalone servers remain unaffected.
  - **Strict Memory-Only & App Lock Invariants:** Neither home lists nor chat transcripts, tool outputs, drafts, or
    staged attachments are ever written to disk, `UserDefaults`, App Group, iCloud, Spotlight, or logs. Engaging App
    Lock (`AppLockPolicy.allowsFastPathPresentation` / `allowsFastPathNetworkActivity` /
    `allowsFastPathApprovalDecision`), logging out, switching servers, deleting a server, or toggling Fast-Path OFF
    immediately cancels active SSE/WS streams, bumps monotonic `stateGeneration`, and wipes all in-memory state.
- **Automated `x86sim` visual/UI QA suite, optional mTLS client-certificate auth & `PaidRelease` iCloud non-secret profile/macro sync (PA-365):**
  - **Automated `x86sim` visual & UI regression suite (`apps/ios/scripts/x86sim-qa.mjs`, `FreeDev`):**
    Dependency-free Node ESM harness (no `package.json` under `apps/ios/`) managing an isolated throwaway scratch
    PocketAgent server (`POCKETAGENT_DATA_DIR` outside workspace roots, `POCKETAGENT_COOKIE_SECURE=false`, deterministic
    `fake-claude` structured session + live PTY shell session, cleaned up by exact PID), self-contained `web_eval`
    DOM/color/contrast/dock probes (`AgentPage` `#ffffff` surface & WCAG AA contrast >= 4.5:1 on inline `<code>`,
    pinned turn header, and `PromptBox` to prevent `b08795e0`-style dark `--console` bleed; `#root > .terminal-page.terminal-page--pty`
    `#0b0e13` dark chrome; `NativeBottomDockView` clearance & hiding inside Chat/Terminal and on soft keyboard open),
    zero-dependency 8-bit PNG pixel verification (`node:zlib`), Diagnostics secret-leak scanning, and deterministic
    JSON/PNG reporting under gitignored `apps/ios/build/qa-report/`.
  - **Optional mTLS client-certificate auth (`MTLSChallengeHandler.swift`, `ClientIdentityStore.swift`, `ServerOnboardingView.swift`; `FreeDev` + `PaidRelease`):**
    `MTLSChallengePolicy` (Foundation-only in `PocketAgentCore`, iOS 17+ & macOS 14+ compatible) enforces strict
    `OriginGuard` exact `(https, host, port)` matching before presenting any client identity, rejects wrong hosts,
    subdomains, ports, and plain HTTP, cancels after prior client-cert failure (`previousFailureCount > 0`), and ALWAYS
    returns `.performDefaultHandling` for `NSURLAuthenticationMethodServerTrust` (never weakening OS TLS verification).
    `ClientIdentityStore` (`#if canImport(Security)`) imports `.p12`/`.pfx` bundles picked via `UIDocumentPickerViewController`
    into device-only Keychain (`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`, `kSecAttrSynchronizable = false` —
    never synced to iCloud, never exported/logged), zeroes passphrase UTF-8 buffers immediately via `memset_s`, reference-counts
    shared Keychain `SecIdentity` items across server profiles (`MTLSIdentityLifecyclePolicy.shouldDeleteKeychainIdentity`)
    so removing one profile never breaks another profile using the same `.p12`, and revokes only identities bound to a
    stale origin on URL edit (`MTLSIdentityLifecyclePolicy.shouldRevokeStoredIdentity`, preserving a replacement `.p12`
    already imported for the new origin before Save). Wired into `WKNavigationDelegate` (`PocketWebViewController` +
    macOS `MacShellWindowView`) and all native `URLSession` transports via `SameOriginRedirectDelegate` (including
    `SharedContainerCoordinator.refreshCaptureHints` and `ShareComposeView`). **Share Extension Keychain decision:**
    `FreeDev`/`FreeRelease` targets remain 100% free of `keychain-access-groups` and embed no Share Extension;
    `PaidRelease` (`PocketAgentPaid` + `PocketAgentShareExtension` + `PocketAgentWidgetsExtension`) shares
    `$(AppIdentifierPrefix)com.shifamily.pocketagent.shared`, which `ClientIdentityStore` passes as `kSecAttrAccessGroup`
    so the Share Extension can present the client identity directly on signed `PaidRelease` installs. Whenever an mTLS
    profile's identity is inaccessible from the Share Extension process (tracked via non-secret `SharedServerSnapshot.mtlsProfileIDs`
    or TLS `-1205`/`-1206` errors), `ShareComposeView` fails fast with an explicit *"open PocketAgent to send"* message
    instead of failing silently.
  - **Multi-device non-secret profile & macro sync via iCloud KVS (`ICloudProfileSync.swift`, `ICloudProfileSyncManager.swift`, `PocketAgent-PaidRelease.entitlements`; `PaidRelease` only):**
    `com.apple.developer.ubiquity-kvstore-identifier` lives strictly in `Resources/PocketAgent-PaidRelease.entitlements`
    (`FreeDev` / `FreeRelease` remain 100% free of iCloud entitlements and never reference `NSUbiquitousKeyValueStore`).
    Pure Foundation models, strict zero-secret schema validator (`ICloudSyncSchemaGuard`, sharing the exact same
    `TerminalMacroValidator.looksLikeSecret` rules as local macro validation so locally accepted macros are never silently
    dropped on sync), and commutative/idempotent last-write-wins + 30-day tombstone pruning merger (`ICloudSyncMerger`,
    preserving explicit macro drag order via independent `sortOrder`/`orderUpdatedAtEpochMs` LWW and recording tombstones
    for removed custom macros on `resetToDefaults()`) live unguarded in `PocketAgentCore` (macOS 14+ & `x86sim`
    unit-testable), while `UbiquitousICloudKeyValueStore`, external-change observation, `ServerProfileLifecycleCleanup`
    (cleaning up credentials and read-only caches via `ServerLifecycleCleanupPolicy` on true deletions and real origin
    changes: revoking stale mTLS identities, mirrored cookies, APNs push registration, Live Activities, cached note
    bodies, hints, entity cache, Spotlight, Command Palette, Handoff, Diagnostics, and WebKit cache, while treating
    same-URL iCloud ID reconciliation as a non-destructive rename that preserves the local profile ID via device-local
    canonical ID aliasing, treating same-origin label/path edits as strict no-ops, and **never silently deleting**
    unsent offline captures, active/pending meeting audio recordings, or queued Knowledge Studio study updates —
    detaching them to their original server label & origin so they can never flush to a different origin and stay
    available for Export Audio / explicit user Discard), and the opt-in
    **Sync Server List & Macros via iCloud** toggle in `ServerSwitcherView` (strictly OFF by default, disabled while
    App Lock is active) are compiled strictly under `#if PAID_RELEASE`. Syncs ONLY normalized `ServerProfile` URLs +
    display labels/kinds/optional safety color tags and validated `TerminalMacroStore` snippets — cookies, session IDs,
    tokens, APNs tokens, mTLS identities, Spotlight indexes, notes, transcripts, and offline captures can never be
    serialized into KVS.
- **Dogfooding UI overlap polish, native Prompt Queue & draft recovery, per-host safety color badges, zero-secret route QR handoff & opt-in iOS 26+ Apple Intelligence summaries (PA-397, `FreeDev` / `FreeRelease` / `PaidRelease`):**
  - **Non-overlapping `< Native Home` return header & automated overlap regression checks (`RootShellView.swift`, `scripts/x86sim-qa.mjs`):**
    Relocated `shell.returnToNativeHomePill` out of the `WKWebView` `ZStack` overlay into a dedicated 38 pt
    `nativeReturnHeaderBar` (`VStack(spacing: 0)` strictly above `WebShellView` and `nativeChromeOverlays`, with
    `webContainerBounds` measured inside the inner `ZStack`), eliminating collisions with iPad web `.tab-bar`,
    `.topbar`, and detached `.floating-sidebar-panel`. Extended `apps/ios/scripts/x86sim-qa.mjs` with the
    `webChromeBounds` DOM probe and `check-overlaps` AABB bounding-box verifier (supporting both JSON snapshots and
    raw `x86sim ax_inspect` text records + `web_eval` envelopes, plus `--self-test`).
  - **Native Prompt Queue Manager & in-memory draft recovery (`NativePromptQueueStore.swift`, `NativeChatClient.swift`, `NativeChatStore.swift`, `NativeChatView.swift`):**
    Displays queued follow-up prompts above the composer when an agent is mid-turn with edit, reorder (preserving order
    via cancel + re-queue on text-only Pocket Agent items while protecting media-bearing items), force-send, and cancel
    controls backed by existing Pocket Agent (`/api/planner/chats/:id`, `POST /queue`, `DELETE /queue/:promptId`) and
    coding-session (`PromptQueueService` WS `prompt` / `prompt_queued` / `queued_prompt` + `DELETE /api/sessions/:id/queued-prompts/:promptId`)
    endpoints. Retains unsent per-session drafts strictly in RAM while unlocked (recovered on accidental navigation or
    sheet dismiss with a subtle **Recovered unsent draft** banner and Clear button; wiped immediately along with queued
    items and monotonic generation bump on App Lock, logout, server switch, or server delete).
  - **Per-host safety color badges (`HostColorTag.swift`, `HostColorBadgeView.swift`, `ServerProfile.swift`, `ICloudProfileSync.swift`):**
    Closed 6-color `HostColorTag` (`blue`, `green`, `amber`, `red`, `purple`, `slate`) stored as optional non-secret
    metadata on `ServerProfile` (`colorTag` and per-Hub-host `hostColorTags`, synced optionally in `PaidRelease` iCloud
    KVS with strict `ICloudSyncSchemaGuard` validation), selectable in `ServerOnboardingView` and Hub host context menus,
    and rendered as subtle light/dark-aware `HostColorBadgePill`s across navigation headers, return bar, inline & top
    approval cards, `AttentionInboxView`, `NativeQuickCaptureView`, and `TerminalMacroBarView`.
  - **Cross-device zero-secret route QR handoff (`RouteHandoffQR.swift`, `RouteHandoffQRView.swift`, `DeepLink.swift`):**
    **Share View as QR** in `ServerSwitcherView`, `NativeChatView`, `NativeDiffViewerView`, and `nativeReturnHeaderBar`
    generates a strictly zero-secret `pocketagent://handoff?url=<origin>&route=<#/...>` QR code validated by
    `RouteHandoffQRBuilder` / `RouteHandoffQRParser` (rejecting tokens, cookies, credentials, prompts, `/code/`, path
    traversal, outer fragments, and unknown route query params; denied and dismissed on App Lock). Opening a scanned
    handoff link switches to a matching saved server origin and routes via `DeepLinkRouter`, or pre-fills onboarding for
    explicit confirmation for unknown servers (never auto-connecting).
  - **Opt-in on-device Apple Intelligence summaries (`OnDeviceSummaryPolicy.swift`, `OnDeviceSummaryService.swift`, `ServerSwitcherView.swift`):**
    Default-OFF **On-Device Summaries (Apple Intelligence)** toggle compiled under `#if canImport(FoundationModels)` and
    runtime-gated by `@available(iOS 26, macOS 26, *)` + `SystemLanguageModel.default.isAvailable` (hidden / strict
    no-op on older OSes and simulators). Provides 1-tap, zero-tool, read-only on-device summarization of long terminal
    error logs (ANSI-stripped, tail-preserving), multi-file Git diffs, and offline/voice notes — strictly memory-only,
    gated by `AppLockPolicy.allowsOnDeviceSummary`, wiped on lock/logout/switch, and never auto-sending or executing
    actions.
- **Online + offline Native Fast-Path Notes Reader & 120 Hz Knowledge Studio Flashcards (PA-396, `FreeDev` / `FreeRelease` / `PaidRelease`, zero new backend endpoints):**
  - **Native Notes Reader (`NativeNotesClient.swift`, `NativeNotesBrowserView.swift`, `NativeNoteReaderView.swift`):**
    Accessible from `NativeHomeView`'s Notes Vaults section, Fast-Path bottom dock (`Home | Notes | Study`), and
    `NativeBottomDockView`'s Notes tab in Fast-Path mode. Reuses existing cookie-authenticated standalone and Hub
    endpoints (`GET [/h/<hostId>]/api/notes/vaults`, `GET .../tree`, `GET .../index/notes`, `GET .../note`,
    `POST .../tasks/toggle`, `POST .../capture`, `POST .../search`) via `OriginGuard` + `SameOriginRedirectDelegate`
    and falls back cleanly to PA-352's `OfflineNotesCache` when offline. Provides an adaptive folder tree (side-by-side
    collapsible 264 pt tree on wide iPad layouts `>= 620 pt`; crisp single-pane tree ↔ reader switcher on compact iPhone
    and narrow iPad portrait), instant local + online search, light-mode rich Markdown (`NativeNoteMarkdownView` shared
    with upgraded `OfflineReaderView`: YAML frontmatter pills, headings with anchor slugs, aligned GFM pipe tables,
    dark `#0B0E13` syntax-tinted code cards with 1-tap Copy, foldable Obsidian callouts, clickable wikilinks resolved
    via `NativeWikilinkResolver` matching `wikilink-resolver.ts`, live tappable `- [ ]` checkboxes with `baseVersion`
    HTTP `409` auto-reload & conflict banner), bottom Quick Append Bullet + dictation + voice memo bar (`POST .../capture`
    online or `OfflineCaptureQueueStore` offline), and persistent 1-tap **Full Editor / Ink** handoff to the exact
    `#/notes/<vaultId>/<path>` route in the pre-warmed `WKWebView`. Strictly enforces `NativeNotesPathPolicy`
    (no reads or writes under `.obsidian/`, `.git/`, `.worktrees/`, `.annotations/`, `.pocketagent-notes/`, or traversal
    paths) and writes to disk ONLY when PA-352's opt-in **Cache Recent Notes Offline** toggle is enabled.
  - **120 Hz Swipeable Knowledge Studio Flashcard & Study Deck (`NativeStudyDeckStore.swift`, `NativeFlashcardStudyView.swift`, `AttentionInboxView.swift`, `OfflineReaderView.swift`):**
    Launchable from `NativeNotesBrowserView`, `NativeNoteReaderView`, `NativeHomeView`'s Study dock button,
    `AttentionInboxView` (*Due Reviews*), and `OfflineReaderView`. Fetches due lessons via
    `GET [/h/<hostId>]/api/notes/vaults/:id/learning/status` (with lazy `GET .../note` body prefetch and `OfflineNotesCache`
    fallback when offline), extracts front recall questions and back Markdown notes (`StudyFlashcardExtractor`), and
    renders a 120 Hz swipeable 3D Y-axis flip card stack with depth preview, haptics, live progress bar, and explicit
    **Again / Hard / Good / Easy** rating buttons (`StudyCardScheduler`, UTC Gregorian ISO intervals + `.again` session
    requeue). Syncs mastery immediately via `PATCH [/h/<hostId>]/api/notes/vaults/:id/learning/mastery` when online,
    queues into `OfflineStudySyncQueue` when offline (only when opt-in offline caching is enabled; zero disk writes when
    OFF), and surfaces HTTP `409 version_conflict` with explicit user confirmation (**Reload Latest** or **Keep My Rating**).
- **Native Workspace File Browser, syntax-highlighted Code Reader, CI Build Log Viewer & Cron/Webhook Ops Console (PA-395, `FreeDev` / `FreeRelease` / `PaidRelease`):**
  - **Read-Only Contained Backend Endpoints (`apps/server/src/sessions/workspace-files.ts`, `routes/sessions.ts`, `routes/ci.ts`, `ci/index.ts`):**
    `GET /api/sessions/:id/files` and `GET /api/workspaces/files` return bounded directory listings (default 500, max 2000 entries, optional `recursive=1` up to depth 8) skipping `.git/`, `node_modules/`, secret `.env`/key files, and symlinks escaping the workspace. `GET /api/sessions/:id/file` (preserving backward-compatible raw inline image streaming for image extensions unless `mode=text` is passed) and `GET /api/workspaces/file` return bounded `<= 256 KiB` UTF-8 text previews (`WorkspaceFilePreviewResponse`) via `workspaces.resolveWorkspacePath` + `fs.realpath` + `openNoFollowAsync`, rejecting `..` traversal, escaping symlinks, binary files (HTTP 415), and secret files (HTTP 403). `GET /api/ci/agent-builds/:id/logs` reuses `apps/server/src/ci/failure-logs.ts` (`fetchFailedBuildLogs` + `capCiLogTail`) for bounded ANSI-stripped failure tails without logging raw log text or PATs. All new routes send `Cache-Control: no-store`, refuse non-browser/non-Hub principals (`refuseDisallowedPrincipal`), and proxy cleanly through Hub `/h/<hostId>/api/...`.
  - **Workspace File Browser & Syntax-Highlighted Code Reader (`NativeFileBrowserClient.swift`, `NativeCodeReaderView.swift`):**
    Accessible from `NativeHomeView` projects, `NativeChatView`, `TerminalMacroBarView` (**Files** pill parsed from `#/s/<id>` / `#/h/<hostId>/s/<id>`), and `NativeDiffViewerView` (toolbar + per-file jump). Uses adaptive `NavigationSplitView` on iPad and push stack on iPhone, breadcrumbs, camelCase-aware fuzzy filename search (`WorkspaceFileFuzzyMatcher`), syntax-tinted `#0B0E13` code view (`CodeReaderSyntaxHighlighter`) with line numbers, wrap toggle, copy snippet, multi-line selection (`+5 L`), and tap-any-line **Ask Agent** (`CodeReaderAskAgentFormatter`) pre-filling `NativeChatView` / `PromptBox` / PTY terminal (never auto-sending).
  - **CI Build Log Viewer & Cron/Webhook Ops Console (`NativeOpsClient.swift`, `NativeCiLogView.swift`, `NativeCronWebhooksView.swift`):**
    `NativeCiLogView` renders a searchable build log stream (`CiLogAnalyzer`) with Jump-to-Error cycling, Copy Excerpt, and explicit 1-tap **Send Failure to Agent** (`POST [/h/<hostId>]/api/ci/agent-builds/:id/send-failure`), launchable from `NativeCronWebhooksView` and `AttentionInboxView` (*CI Build Failures* → **Logs**). `NativeCronWebhooksView` (accessible from `NativeHomeView` and `ServerSwitcherView`) manages Cron Jobs, read-only Webhooks, and CI Builds across standalone or Hub hosts: inspect schedules & recent runs/deliveries, pause/resume jobs via `PATCH /api/cron/jobs/:id` with strictly `{"enabled": ...}` (never modifying `skipPermissions`), and trigger manual runs (`POST /api/cron/jobs/:id/run`) only after an explicit confirmation dialog disclosing supervision/permissions. Zero webhook secrets are ever fetched or displayed. All file trees, previews, CI logs, cron runs, and webhook deliveries stay strictly in RAM and clear immediately on dismiss, App Lock (`AppLockPolicy.allowsFileBrowser*`, `allowsCiLogViewerPresentation`, `allowsOpsConsolePresentation`, `allowsOpsMutation`), logout, server switch, or deletion.
- **Native 120 Hz SwiftUI/CoreText PTY terminal renderer (PA-394, `FreeDev` / `FreeRelease` / `PaidRelease`, zero new backend endpoints):**
  - **VT100 / ANSI / xterm-256color / truecolor Screen Buffer & Direct PTY WebSocket Client (`TerminalBufferEngine.swift`, `NativeTerminalClient.swift` in Foundation-only `PocketAgentCore`):**
    Speaks directly to existing cookie-authenticated `WS [/h/<hostId>]/api/ws?v=21` (`packages/protocol/src/ws.ts`: `attach`, `input`, `resize`, `signal`, `detach`, `ping`/`pong`) via `OriginGuard` + `SameOriginRedirectDelegate` (with `MTLSChallengeHandler` client-cert support and `72 MiB` frame headroom). Handles `afterSeq` + `epoch` replay, `seq <= lastSeq` dedup, truncated replay reset, adopted-pane size mirroring before replay (with explicit user takeover), and `NetworkPathObserver` recovery (2.5 s `ping` probe → immediate reconnect). `TerminalBufferEngine` implements an incremental VT100/ANSI/xterm state machine with exact GitHub-Dark `#0b0e13` palette matching `apps/web/src/terminal/create-terminal.ts`, SGR 16/256/24-bit colors (`;` and ITU `:` forms), `DECSTBM` scroll regions, alternate screen buffer (`?47`/`?1047`/`?1049` for `vim`/`tmux`/`htop`), `DECCKM` application cursor keys, bracketed paste (`?2004`, stripping `\x1b[201~` breakout attempts), East Asian wide/combining characters, OSC 0/2 title updates, DSR `CSI 6 n` reply strictly suppressed during `isReplay`, write-only OSC 52 clipboard decoding (`TerminalOSC52Parser`, refusing `?` read queries and never logging clipboard payloads), exact `cols × rows` grid clamping (`2...1000 × 2...500`), URL/commit-hash token detection, and a 5,000-line bounded O(1) strictly memory-only circular scrollback ring buffer wiped immediately on dismiss, App Lock, logout, server switch, or deletion.
  - **120 Hz CoreText Terminal View & Touch Ergonomics (`NativeTerminalView.swift`, `FastPathRouter.swift`, `NativeHomeView.swift`, `ServerSwitcherView.swift`, `RootShellView.swift`):**
    Opt-in **Native PTY Terminal** toggle in `ServerSwitcherView` (`FastPathRouter.isNativeTerminalEnabled`, default ON when Native Fast-Path is enabled, switchable anytime) opens PTY shell sessions in pure native `#0b0e13` dark chrome with automatic white status bar, `CADisplayLink` 60–120 Hz CoreText `CTLine` rendering inside a viewport-pinned `UIScrollView`, `9...28 pt` pinch-to-zoom (`TerminalPinchQuantizer`, persisting only numeric font size in `NativeTerminalFontPreferenceStore`), full hardware keyboard pass-through (`Esc`, `Ctrl+C/D/Z/L/R`, arrows honoring `DECCKM`, `Tab`, `Meta`), and a unified native `UIInputView` keyboard accessory hosting `TerminalMacroBarView` + 1-finger Touch Trackpad (`TerminalTrackpadQuantizer`) without WebView chrome overlap or duplicate docked bars. Long-press or tapping **Select** enters Native Touch Selection Mode (freezing scrollback into a real colorized `UITextView` with native iOS selection handles, loupe, link detection, and quick-copy URL/commit-hash chips). Adaptive width-aware top toolbar provides **Select**, **Pad**, **Diff** (`NativeDiffViewerView` + non-executing **Ask Agent** text insertion), **Wake** (`KeepAwakeManager`), **Web** (1-tap switch to `WKWebView` `xterm.js`), **QR** (`RouteHandoffQRView`), and **Stop** (explicit confirmation dialog calling `DELETE [/h/<hostId>]/api/sessions/:id`). Verified via `xctest_run` (`NativeTerminalTests.swift`) and `x86sim` on `iphone` and `ipad` (portrait + landscape) plus `x86sim-qa.mjs check-overlaps`.
- **Native SwiftUI Agent Mission Control (Kanban), New Session/Chat Launcher & 120 Hz Usage & Quota Rings (PA-393, `FreeDev` / `FreeRelease` / `PaidRelease`, zero new backend endpoints):**
  - **Native New Session / New Chat Launcher (`NativeSessionLauncher.swift`, `NativeNewSessionSheet.swift`):**
    Launchable from `NativeHomeView` toolbar (`+ New Session` / `+ New Chat`) and project context menus (plus `NativeMissionControlView` toolbar). Loads Host (Hub), Workspace/Worktree (with optional git worktree creation via `POST [/h/<hostId>]/api/projects/worktree`), Agent (`claude`, `codex`, `gemini`, `agy`, `shell`, or Pocket Agent), Transport (`structured` vs `terminal`), and Model from existing cookie-authenticated `GET [/h/<hostId>]/api/{workspaces,capabilities,agents,planner/workspaces,planner/models,projects}` via `OriginGuard` + `SameOriginRedirectDelegate`, creating sessions via `POST .../api/sessions` and chats via `POST .../api/planner/chats`. `NativeSessionLauncherValidator` strictly enforces `skipPermissions == false` by default with explicit disclosure banners (never quietly enabled; refused on unsupported agents and `shell`; omitted on Pocket Agent chats). Optional initial prompts are queued strictly in memory via `NativeChatStore.queueInitialPromptForLaunch` (dropped on terminal transport, wiped on App Lock/logout/switch/delete) and routing opens `NativeChatView`, PA-394 `.terminalSession` (`NativeTerminalView`), or `WKWebView` immediately.
  - **120 Hz Native Agent Mission Control / Kanban (`NativeMissionControlStore.swift`, `NativeMissionControlView.swift`, `FastPathRouter.swift`):**
    Accessible from `NativeHomeView` and the Bottom Dock **Agents** tab (and `pocketagent://agents`) when Native Fast-Path is enabled, with a 1-tap **Full Web** toggle. Aggregates standalone and multi-host Hub sessions & Pocket Agent chats into **Needs You** (pending approvals, pinned at top), **Running** (live 1 s `TimelineView` elapsed timer + model badge), and **Idle / Recent** columns (segmented/swipeable on compact iPhone, 3-column board on regular iPad portrait & landscape, plus Hub host filter pills). Approval cards fail closed (Allow disabled until full non-truncated, non-question approval preview loads from `/api/sessions/:id/permissions` or `/api/planner/chats/:id/history`, zero timers, never auto-approving, HTTP `409` → Full View); **Stop** requires an explicit confirmation dialog; cards provide 1-tap Open (`NativeChatView` / `NativeTerminalView`), **Diff** (`NativeDiffViewerView`), and **Files** (`NativeCodeReaderView`).
  - **120 Hz Usage & Quota Gauges (`NativeUsageClient.swift`, `NativeUsageView.swift`):**
    Fetches existing `GET [/h/<hostId>]/api/usage` (aggregating across Hub hosts via `NativeUsageClient`), cleanly ignores unknown providers/fields (`NativeUsageParser`), and renders crisp 120 Hz concentric SwiftUI quota rings matching `UsageBar.tsx` (2-ring 5h/weekly for Claude/Codex; 4-ring model tiers for `agy`) in `NativeHomeView`'s header card, with tap-to-expand `NativeUsageDetailSheet` showing per-provider windows, live reset countdowns, and spend/token breakdown. Strictly memory-only and hidden/wiped immediately on App Lock, logout, server switch, or deletion.
- **Native Fleet Admin Console — PA-224 Device Approval, Host Health/Drain/Restart, Closed-Enum Agent CLI Updater & Zero-Secret Providers/MCP Inspector (PA-403, `FreeDev` / `FreeRelease` / `PaidRelease` / `PocketAgentMac`, zero paid entitlements):**
  - **PA-224 Pending Device Approval (`NativeDeviceApprovalClient.swift`, `NativeDeviceApprovalView.swift`):** Reachable from `ServerSwitcherView`, `AttentionInboxView`, `NativeFleetAdminView`, and `PocketAgentMac` Settings → **Fleet Admin**. Formats `XXXX-XXXX` codes, looks up requests strictly on the root origin (`POST /api/auth/device/lookup`, code in JSON body only, never proxied under `/h/<hostId>/`), renders device label + raw User-Agent + IP + live expiry countdown, lists/revokes active sessions via SHA-256 public IDs (`GET/DELETE /api/auth/sessions`), and requires explicit human + fresh `LAContext` biometric/passcode confirmation (`DeviceApprovalConfirmationGate`) before calling `/approve` or `/deny` (never auto-approving; expired codes always refused).
  - **Host Health, Drain/Restart & Closed-Enum Agent CLI Updater (`NativeFleetAdminClient.swift`, `NativeFleetAdminView.swift`, `MacFleetAdminView.swift`):** Combines Hub `GET /api/hub/hosts` + per-host `GET [/h/<hostId>]/api/admin/drain-state` + live `GET [/h/<hostId>]/health` with `FleetSemver`/`FleetProtocolNegotiator` (protocol incompatibility strictly wins over advisory version drift) and per-host `HostColorBadgePill`. `POST [/h/<hostId>]/api/admin/restart` sends strictly `{ force }` ONLY behind a 2-step destructive confirmation gate (`FleetRestartConfirmationGate`), and post-restart polling probes live `GET [/h/<hostId>]/health` via `FleetRestartLivenessTracker` requiring proof of a new process (strict uptime reset or observed down-then-up) rather than trusting Hub's 30 s cached `online` flag or a still-draining process. Agent CLI updates use closed-enum `InstallableAgentCLIID` (`claude`, `codex`, `opencode`, `agy`, `pi`) + `AgentInstallAction` (`install`/`update`/`remove-prefix-copy`) over `GET [/h/<hostId>]/api/agents/installable` and SSE `POST .../api/agents/install` (never raw executables or argv); in-flight loads and install jobs are strictly host-scoped so switching Hub hosts discards stale responses and isolates per-host progress.
  - **Zero-Secret Providers, Models & MCP Health Inspector (`NativeProvidersHealthView.swift`):** Read-only view of configured LLM providers, custom Claude profiles, default models, and outbound MCP server health (`connected`/`degraded`/`cooldown`/`disabled`/tool count) with `ZeroSecretRedactor` scrubbing any secret patterns from URLs, errors, and logs. All Fleet Admin and Device Approval data is strictly memory-only and immediately wiped on App Lock (`AppLockPolicy.allowsDeviceApproval*` / `allowsFleetAdmin*` / `allowsProvidersHealthPresentation`), logout (including macOS `MacAppState.authLogoutSequence` / `isAuthenticated`), server switch, or deletion.
- **Native Markdown Quick-Editor & Personal Annotations, Knowledge Studio Import Triage Queue & Native Document Workspaces Browser (PA-402, `FreeDev` / `FreeRelease` / `PaidRelease`, zero paid entitlements, reuses existing `/api/notes/vaults/:id/*` & `/api/doc-workspaces*` endpoints):**
  - **Native Markdown Quick-Editor (`NativeNoteEditorStore.swift`, `NativeNoteEditorView.swift`, `NativeNoteReaderView.swift`, `NativeNotesBrowserView.swift`):** Toggles inline inside `NativeNoteReaderView` (`Read` ↔ `Quick Edit`) with `SyntaxTintedMarkdownTextView` (strictly skipping text/selection binding writes while `UITextView.markedTextRange != nil` via `NativeMarkdownIMESyncPolicy` so CJK/IME composition is never disrupted), formatting toolbar (Headings, `- [ ]` tasks, live `[[wikilink]]` autocomplete excluding `.obsidian/`, code fences, and on-device voice dictation), and `baseVersion` optimistic concurrency (`PUT [/h/<hostId>]/api/notes/vaults/:id/note`) that parks HTTP `409 version_conflict` responses for explicit Compare / Reload Server / Overwrite with Mine resolution. Strictly scopes editor state and `applyQuickEditorSave` by `(vaultID, hostID, path)`, clears only clean (no unsaved edits, no parked conflict) editor sessions on vault or Hub host switches while keeping dirty drafts and parked conflicts in memory (reachable via Resume/Discard banners and protected by explicit discard-confirmation prompts in `openFile` / Quick Edit, while still wiping unconditionally on App Lock, logout, server switch, or deletion), refuses silent replacement of dirty drafts or parked conflicts (`beginEditing` requires explicit confirmation), records exact sent wire payloads (`NativeNoteSavedSnapshot`) so concurrent keystrokes typed during an in-flight `PUT` stay dirty, and refuses all `.obsidian/` paths.
  - **Personal Highlights & Remarks (`NativeAnnotationsClient.swift`, `NativeNoteEditorView.swift`):** Loads and mutates personal note annotations via `GET/POST/PATCH/DELETE [/h/<hostId>]/api/notes/vaults/:id/annotations`, renders color-coded highlight and remark/callout cards inside `NativeNoteReaderView`, enforces read-only guards when sidecar `state == "invalid"` (zero write requests allowed), and provides 1-tap **Ask Vault AI** pre-fill (`NativeAnnotationsAskAIFormatter`) with the quoted anchor without ever auto-sending.
  - **Knowledge Studio Import Triage Queue (`NativeImportTriageClient.swift`, `NativeImportTriageView.swift`):** Swipeable triage deck and list view reachable from `NativeNotesBrowserView` and `AttentionInboxView` over `/api/notes/vaults/:id/imports*` (`GET .../imports`, `POST .../imports/sync`, `PATCH .../imports/batch`, `POST .../imports/classify`, `POST .../imports/materialize`, `GET .../imports/jobs/:jobId`), validating batch state transitions locally (`NativeImportTriageTransitionValidator`), preserving sync/classify/materialize errors across follow-up refreshes, and polling materialization jobs cleanly until completion.
  - **Native Document Workspaces Browser (`NativeDocWorkspacesClient.swift`, `NativeDocWorkspacesView.swift`, `NativeHomeView.swift`):** Document Workspaces section in `NativeHomeView` over `GET [/h/<hostId>]/api/doc-workspaces`, `/files`, `/search`, `/files/preview`, and `/files/download` with strict relative-path sanitization (`NativeDocWorkspacePathPolicy` blocking traversal, `.obsidian/`, `.git/`, `.worktrees/`, `.pocketagent/`, and `.annotations/`), folder navigation, search, and 1-tap `QuickLookPresenter` preview (enabling Apple Pencil Markup on PDFs/images) with immediate per-preview temp-directory wipe on dismiss or App Lock.
  - **macOS Native Knowledge Studio Flashcards, Offline Reader, Import Triage & Document Workspaces (`PA-423`, `PocketAgentMac`, `apps/ios/MacApp/Notes/`):** Mirrors iOS Batch 4C (`PA-352`), Batch 7D (`PA-396`), and Batch 8D (`PA-402`) reusing Foundation-only `NativeStudyDeckStore`, `OfflineNotesCache`, `OfflineStudySyncQueue`, `NativeImportTriageClient`, and `NativeDocWorkspacesClient` with zero new backend endpoints and zero paid entitlements. `MacFlashcardStudyView` adds 3D Y-axis flip animation (honoring Reduce Motion), `Space` flip and `1`–`4` rating shortcuts via `MacFlashcardKeyboardRouter`, strict `baseVersion` enforcement (`card.canRate`, refusing ratings until note version loads), automatic stale disk-queue pruning (`OfflineStudySyncQueue.removeForNote`) on online mastery success prior to auto-flush, explicit HTTP `409` confirmation, and launch hooks from Notes, Attention Inbox (*Due Reviews*), Offline Reader, menu bar, and Navigation menu (`⌘⇧L`). `MacOfflineNotesStore` + `MacOfflineReaderView` expose an opt-in **Cache Recent Notes Offline** toggle in `MacPreferencesView` (strictly **OFF** by default; per-server 50 notes / 10 MiB LRU; `0600` file / `0700` dir POSIX permissions via `MacFileProtection` + `isExcludedFromBackup = true`; wiped immediately on toggle OFF, logout, server deletion, or origin edit; `BridgeCapabilities.macOSDefault().offlineNotes = true`). `MacImportTriageView` and `MacDocWorkspacesView` (wired into `MacNativeHomeView`'s sidebar, Navigation menu, Notes, Attention Inbox, and `MacQuickLookPresenter.shared`) enforce App Lock gating and immediate lock/logout/switch/delete wipes.
- **iPad & Mac Side-by-Side IDE Workspace Inspector Split Pane & Native Git Worktree Manager (PA-401, `FreeDev` / `FreeRelease` / `PaidRelease` / `PocketAgentMac`, zero paid entitlements, reuses existing `/api/workspaces`, `/api/projects`, and `/api/projects/worktree*` endpoints):**
  - **Docked Side-by-Side Inspector Split Pane (`WorkspaceSplitLayout.swift`, `NativeWorkspaceSplitView.swift`, `MacWorkspaceInspectorView.swift`):** Available on regular-width iPad (landscape & portrait wide, auto-collapsing the outer Home sidebar when needed) and `PocketAgentMac` inside `NativeChatView`, `NativeTerminalView`, and `MacShellWindowView` via a one-tap toolbar button and `⌘⌥I` (`Toggle Inspector`, key-window-scoped on macOS). Clamps split ratios (`0.35...0.72` with minimum pane pixel widths), persists ONLY non-secret last tab and split ratio per `WorkspaceDeviceClass`, and collapses cleanly to sheet presentation on compact iPhone and narrow iPad Split View. Hosts embedded **Live Git Diff** (auto-refreshing on adjacent chat turn completion, line-tap **Ask Agent** pre-filling only — never auto-sending), **Workspace Code Reader** (inline embedded search/reader without leaking chrome into the outer navigation bar, line-tap **Ask Agent** pre-fill), **Paired PTY Terminal** (dedicated `NativeTerminalStore` attaching to workspace shells or launching a shell with `skipPermissions: false`), and **Session Artifacts** (`QuickLookPresenter` on iOS/iPadOS; same-origin ephemeral temp preview on macOS).
  - **Native Git Worktree Manager (`NativeWorktreeClient.swift`, `NativeWorktreeManagerView.swift`, `MacWorktreeManagerView.swift`):** Accessible from `NativeHomeView` project context menus, `NativeNewSessionSheet`, `NativeWorkspaceSplitView`, and `PocketAgentMac` (**Navigation → Git Worktrees…** / Inspector header, key-window-scoped with explicit Hub target-host picker & badge). Backed strictly by existing cookie/Hub endpoints (`GET [/h/<hostId>]/api/workspaces`, `GET .../api/projects`, `POST .../api/projects/worktree`, `POST .../worktree/delete`, `POST .../worktree/delete-remote`, and `POST .../api/sessions`) via `OriginGuard` + `SameOriginRedirectDelegate`. Displays active worktrees, branch names, dirty/unpushed/ahead/behind status, and live session occupancy (respecting the one-agent-per-working-tree invariant). Supports creating a worktree and launching a coding session using the host's loaded agent catalog (disclosing `forcesSkipPermissions` whenever an agent forces unattended mode, and preserving exact `prefillCwd` for sessionless `.worktrees/*` checkouts without ever silently falling back to another repository). Local worktree deletion and optional follow-up remote-branch deletion require separate explicit destructive confirmation dialogs naming the exact branch and dirty-file warnings; stale in-flight delete responses arriving after a server/host switch, logout, or App Lock are discarded cleanly.
- **Native 60 fps Shared Browser Live Viewer & Human-Help Handoff (PA-400, `FreeDev` / `FreeRelease` / `PaidRelease`, zero paid entitlements, reuses existing `/api/browsers*` and `/api/browser/:id/ws?v=1` endpoints):**
  - **Screencast & Input Client (`NativeBrowserClient.swift`, `NativeBrowserStore.swift`):** Consumes existing cookie/Hub-authenticated `GET [/h/<hostId>]/api/browsers`, `POST /api/browsers/:id/{start,stop}`, `POST /api/browsers/:id/help/:helpId`, and `WS [/h/<hostId>]/api/browser/:id/ws?v=1` (sending same-origin `Origin` + `Cookie` headers over `OriginGuard` + `SameOriginRedirectDelegate` with `urlCache = nil`). Holds a strictly memory-only bounded single-frame JPEG buffer (`currentFrame`, zero disk/cache/log persistence) that wipes immediately on dismiss, backgrounding while locked, App Lock, logout, server switch, or server delete. Uses a single per-connection serial FIFO outbound `AsyncStream` so consecutive typed characters, drag events, and key pairs never reorder; enforces exponential-backoff reconnects (`0.5 s` → `10 s`) that reset `reconnectAttempt` strictly after the first server `hello` or `frame` is received, halting permanently on fatal close codes (`4403`/`4404`/`4001`) and mapping handshake HTTP `401` to `.unauthorized` (re-login prompt, zero retry loop). Forwards strictly explicit manual user actions (`explicitUserAction == true`) with pure zoom/pan/`pageScaleFactor` coordinate mapping (`NativeBrowserCoordinateTransform`) and `http(s)`-only omnibox resolution (`NativeBrowserOmnibox`); zero CAPTCHA or click automation.
  - **Touch-Friendly 60 fps SwiftUI Viewer (`NativeBrowserView.swift`):** Hardware-composited UIKit/SwiftUI canvas supporting `1x–5x` pinch-to-zoom, clamped pan, single-tap click mapping, Scroll/Drag toggle, long-press pointer drag, invisible `UIKeyInput` soft & hardware keyboard forwarding with quick-key accessory strip, page JS dialog alerts (`alert`/`confirm`/`prompt`/`beforeunload`), host safety color badge (`HostColorBadgePill`), compact Back/Forward/Reload/URL/Keyboard toolbar, 1-tap **Full Web View** fallback, and a prominent **"Done — Hand Back to Agent"** resolution banner. Wired into inline `browser_help_request` cards in `NativeChatView`, `AttentionInboxView`, `NativeMissionControlView`, and `NativeHomeView` (plus **Shared Browsers** rows and project context menus).
  - **macOS 60 fps Shared Browser Live Viewer & Human-Help Handoff (`PA-424`, `PocketAgentMac`, `apps/ios/MacApp/Browser/` & `MacBrowserPolicy.swift`):** Mirrors PA-400 for desktop macOS 14+ reusing Foundation-only `NativeBrowserClient`, `NativeBrowserStore` (extended with desktop mouse button/clickCount/modifier forwarding, normalized scroll-wheel deltas, general key pairs, and serial FIFO `{ type: "copy" }` → `⌘C`/`⌘X` clipboard shortcuts), and `MacBrowserPolicy`/`MacBrowserInputMapper`/`MacBrowserIMEBuffer`. `MacBrowserSurfaceView` (`NSView` + `@preconcurrency NSTextInputClient`) drives a 60 fps `CADisplayLink` hardware-composited `CALayer` decoding JPEG frames strictly in RAM (`NSBitmapImageRep`, zero disk caching or logging) with top-left coordinates (`isFlipped = true`), 60 Hz hover coalescing, left/right/middle click & drag, trackpad/mouse wheel scrolling, trackpad pinch-to-zoom, CJK/dead-key IME composition, `⌘C`/`⌘X`/`⌘V` clipboard forwarding (preserving `⌃C` for web terminals), and window-occlusion streaming pause. `MacNativeBrowserView` provides Human-Help Handoff (take control + explicit confirmation alerts before handing back or cancelling `browser_help_request`, zero timers/auto-confirm), browser tab strip, `http(s)`-only omnibox (`⌘L`), scope picker (`GET [/h/<hostId>]/api/browsers`), JS dialog alerts, Stop confirmation, and 1-click **Full Web** fallback. Wired into `MacNativeHomeView` (sidebar **Shared Browsers**, Overview row, Pending Approvals browser-help rows, project context menus), `MacNativeChatView`, `MacMissionControlView`, `MacAttentionInboxView`, `MacMenuBarView`, Navigation menu (`⌘⌥B`), and `pocketagent://browser/<id>` / `#/browser/<id>` deep links with `FastPathRouter` gating (Full Web fallback when Fast-Path is off) and immediate frame-buffer wipe & socket teardown on dismiss, App Lock, logout, server switch, or deletion.
  - **macOS Native Voice Mode, Headphone Spoken Cues & Crash-Safe Meeting Recorder (`PA-425`, `PocketAgentMac`, `apps/ios/MacApp/Voice/` & `MacVoicePolicy.swift`):** Mirrors iOS Batch 5A (`PA-356`) and Batch 6C (`PA-363`) for desktop macOS 14+ with zero new backend endpoints and zero paid entitlements (`BridgeCapabilities.macOSDefault()` enables `audioSession`, `nativeChrome`, `voiceMode`, and `spokenCues`; `CoreAudio.framework` and `MediaPlayer.framework` linked in `project.yml`). `MacAudioCoordinator` replaces `AVAudioSession` on macOS: coordinates exclusive single-mic leases (`AudioMicOwnershipState`) across Quick Capture dictation (`MacSpeechDictationController`), voice memos (`MacVoiceMemoRecorder`), Voice Mode / web voice (`setAudioActive`), and Meeting Recorder (`.meetingRecorder`); inspects CoreAudio default output/input devices and built-in data sources (`MacAudioRouteClassifier`: wired `'hdpn'` headphones, Bluetooth headphones/AirPods, and USB headsets only — failing closed on built-in speakers, HDMI/DisplayPort, AirPlay, Line Out, and Bluetooth room speakers); and registers `MPNowPlayingInfoCenter` + `MPRemoteCommandCenter` media-key targets strictly while a web voice lease is active (cleaned up immediately on release, allowing mute/stop while locked and denying unmute via `AppLockPolicy.resolveRemoteVoiceCommand`). `MacVoiceModeView` + `MacVoiceModeStore` + compact `MacVoiceHUDView` render a 120 Hz reactive `Canvas` orb (`TimelineView`), Push-to-Talk / Interrupt / Mute / End controls (`Space`, `M`, `Esc`, `⌘.` via `MacVoiceModeKeyboardRouter`), explicit live mic/route badges, automatic `MacKeepAwakeManager` lease, and strictly in-memory active-turn captions cleared immediately on dismiss, App Lock, logout, server switch, or deletion. Opt-in `MacSpokenCueService` (**Preferences → General → Voice & Headphones**, default OFF) speaks strictly fixed generic `SpokenCuePolicy` templates + optional sanitized host label via `AVSpeechSynthesizer` on headphones only (halting immediately on voice lease start, headphone disconnect, logout, server switch, or App Lock unless explicitly opted into `allowWhileLocked`), driven by both `WKWebView` bridge events and `MacSpokenCueEventDetector` background transitions. `MacLongFormAudioRecorder` + `MacMeetingRecorderView` reuse `MeetingRecorderStore` (`0600`/`0700` POSIX permissions via `MacFileProtection`, `isExcludedFromBackup = true`, 5-minute truncation-tolerant AAC-in-CAF chunks, 120-min / 128 MiB caps, atomic manifest crash recovery, `MacAVFoundationMeetingAudioTranscoder` 16 kHz mono PCM16 + HTTP 413 sub-slice fallback for `POST /api/voice/transcribe`, ordered multi-part capture or Knowledge Studio `raw/` ingest, optional non-auto-approving vault Pocket Agent follow-up, and immediate deletion of local audio on confirmed upload or discard); already-running recordings continue safely across App Lock and display sleep (holding `.idleSystemSleepDisabled`), finalize cleanly before full Mac system sleep (`NSWorkspace.willSleepNotification`, never auto-resuming on wake per `MacMeetingSleepPolicy`), roll over cleanly on CoreAudio input device switches, and dynamically re-check `MacAppLockRuntimeTracker` before every chunk, ingest part, and follow-up step (`ScreenCaptureKit` system-audio capture remains out of scope).
  - **macOS Shortcuts `AppIntents`, On-Device CoreSpotlight, Handoff, Floating Mini-Monitor, Services, Dock Menu & Apple Intelligence (`PA-426`, `PocketAgentMac`, `apps/ios/MacApp/Platform/` & `MacSystemIntegrationsPolicy.swift`):** Mirrors iOS Batches 4A–B (`PA-349`, `PA-351`), 5C (`PA-358`), 6C entities (`PA-363`), and 7E AI summaries (`PA-397`), plus native macOS OS hooks, with zero new backend endpoints and zero paid Apple entitlements (`AppIntents.framework` and `CoreSpotlight.framework` linked in `project.yml`; `BridgeCapabilities.macOSDefault()` enables `spotlight` and `pipStatusMonitor`; `ENABLE_APP_SANDBOX: NO`; no App Group or AppIntents extension target).
    - *In-App Shortcuts / Siri `AppIntents` & Dynamic `AppEntity` Pickers (`MacAppIntents.swift`):* Runs strictly as in-app `AppIntents` (no extension target / App Group required so free ad-hoc builds work out of the box). Exposes `CaptureToPocketAgentIntent`, `CheckPocketAgentStatusIntent`, and `AskPocketAgentIntent` over `HeadlessClient` (`ServerStore.loadPersistedActiveProfile()`, app-private `SharedSessionKeychain`, `URLSessionHeadlessTransport` refusing cross-origin redirects, `MacAppLockRuntimeTracker.shared` fail-closed lock refusal, never auto-approving) wired with dynamic `PocketAgentHostEntity`, `PocketAgentBotEntity`, and `PocketAgentVaultEntity` pickers (`PocketAgentEntityQueryEngine` over `PocketAgentEntityCacheStore` — strictly non-sensitive IDs/names/kinds only, refreshed on sign-in/active polling, cleared on logout/switch/origin-edit/delete, refused while locked), plus `PocketAgentShortcuts` (`AppShortcutsProvider`) and foreground openers routed via `MacPendingIntentRouter` + `DeferredUnlockBuffer`.
    - *Opt-In On-Device CoreSpotlight (`MacSpotlightIndexManager.swift`, `SpotlightOpaqueIDBuilder`):* Strictly **OFF** by default in **Preferences → Integrations**. Indexes only non-sensitive titles and opaque `#/...` hash routes under per-server domain `com.shifamily.pocketagent.server.<serverId>` with deterministic opaque SHA-256 item IDs (`<kind>:<32-hex>`, matching `apps/web/src/agent/spotlight.ts`) and fixed generic category descriptions — never note bodies, transcripts, prompts, terminal output, or secrets. Handles both `WKWebView` `syncSpotlightItems` (+ `pocketagent:native-spotlight-resync`) and Native Fast-Path projects/vaults/servers; defers strictly in memory via `SpotlightSyncState` while App Lock is active; wipes immediately on logout, server deletion, origin change, or toggling off; routes incoming `CSSearchableItemActionType` activities through `DeferredUnlockBuffer`.
    - *Opt-In Handoff Continuity (`HandoffManager` in `MacAppState` / `MacShellWindowView`):* Strictly **OFF** by default in **Preferences → Integrations**. Publishes `com.shifamily.pocketagent.view-route` (`NSUserActivityTypes` in `MacApp/Info.plist`) with fixed generic titles (`HandoffCodec.genericTitle`) and same-origin SPA URLs across both `WKWebView` and Native Fast-Path surfaces; validates incoming iPhone/iPad Handoff routes strictly against saved `ServerStore` profiles via `OriginGuard` (never auto-connecting to unknown servers, deferred while locked and re-verified on unlock); invalidates immediately on App Lock, logout, disconnect, server switch/delete, toggle off, closing all windows, or app termination.
    - *Opt-In Floating Mini-Monitor / PiP (`MacFloatingMiniMonitor.swift`, `MacFloatingMiniMonitorStateMachine`):* Strictly **OFF** by default in **Preferences → Integrations**. Always-on-top compact non-activating translucent `NSPanel` status pill above full-screen apps driven by `PiPStatusStateMachine` (both Native summary counts and `WKWebView` `syncPiPStatus`/`setPiPMonitor`/`syncNavState`) displaying strictly fixed generic count/duration templates (`PiPStatusDisplaySnapshot`) — never prompts, commands, diffs, or titles. Explicitly clicking the WebView **PiP Monitor** button (`setPiPMonitor(true)`) opts in and shows the pill (and brings it to front) only when unlocked, authenticated, and active; when idle or signed out it leaves the persisted preference unchanged and surfaces an explanatory toast. Torn down immediately when idle, locked, logged out, server switched/deleted, disabled, or terminated.
    - *Opt-In macOS 26 On-Device AI Summaries (`MacOnDeviceSummaryService.swift`):* Strictly **OFF** by default in **Preferences → Integrations**, doubly guarded with `#if canImport(FoundationModels)` and `if #available(macOS 26, *)` so macOS 14 SDK builds compile cleanly and degrade gracefully. Reuses `OnDeviceSummaryPolicy` across native PTY terminal logs (`MacNativeTerminalView`), CI build logs (`MacNativeCiLogView`), Git diffs (`MacNativeDiffViewerView`), and Notes (`MacNoteReaderView`, `MacOfflineReaderView`) using a zero-tool read-only `LanguageModelSession` held strictly in RAM, gated by App Lock, never auto-sending, and wiped immediately on dismiss, lock, logout, server switch/delete, or toggle off.
    - *macOS Services Menu & Dock Icon Menu (`MacServicesAndDockMenu.swift`, `MacApp/Info.plist`):* Registers `NSServices` (`Send to PocketAgent (Quick Capture)` → `captureSelectionToPocketAgent`) on `NSApp.servicesProvider` via `MacServicesCapturePolicy` (fails closed before reading `NSPasteboard` while App Lock is active; pre-fills floating Quick Capture without ever auto-sending). Implements `applicationDockMenu(_:)` on `PocketAgentMacAppDelegate` via `MacDockMenuPolicy` exposing Quick Capture, Attention Inbox, New Window, and Voice Mode (macOS equivalent of iOS Home Screen Quick Actions), collapsing strictly to `"Unlock PocketAgent…"` and refusing execution while App Lock is active.
  - **M3A macOS `PaidRelease` Target, Hardened Runtime, App Group & Notarization (`PA-427`, `PocketAgentMacPaid`):** Mirrors iOS PA-338 paid target isolation so Waves 1–2 (`PocketAgentMac`, `FreeDev` / `FreeRelease`) stay unsandboxed (`ENABLE_APP_SANDBOX: NO`, `ENABLE_HARDENED_RUNTIME: NO`) with zero paid entitlements while isolating `$99/yr` Apple Developer capabilities strictly to `PocketAgentMacPaid` (`PaidRelease` only):
    - *Target, Scheme & Entitlements Isolation (`project.yml`, `MacApp/PocketAgentMac-PaidRelease.entitlements`, `MacApp/Info-PaidRelease.plist`, `MacApp/PrivacyInfo.xcprivacy`):* `PocketAgentMacPaid` (`com.shifamily.pocketagent.macos`) enables `ENABLE_HARDENED_RUNTIME: YES`, `ENABLE_APP_SANDBOX: YES`, `CODE_SIGN_INJECT_BASE_ENTITLEMENTS: NO`, and `CODE_SIGN_ENTITLEMENTS: MacApp/PocketAgentMac-PaidRelease.entitlements` (`com.apple.security.app-sandbox`, `com.apple.security.network.client`, `com.apple.security.files.user-selected.read-write`, `com.apple.security.device.microphone`, `com.apple.security.device.audio-input`, App Group `group.com.shifamily.pocketagent`, shared Keychain access group `$(AppIdentifierPrefix)com.shifamily.pocketagent.shared`, and PA-429 `com.apple.developer.aps-environment = production`, `com.apple.developer.usernotifications.time-sensitive = true`, and `com.apple.developer.ubiquity-kvstore-identifier = $(TeamIdentifierPrefix)com.shifamily.pocketagent`) strictly under `PaidRelease` (`DEVELOPMENT_TEAM: ""` in repo). `MacApp/Info-PaidRelease.plist` adds `ITSAppUsesNonExemptEncryption = false` and `PocketAgentAppIdentifierPrefix = $(AppIdentifierPrefix)` (never added to free `MacApp/Info.plist`); `MacApp/PrivacyInfo.xcprivacy` declares `NSPrivacyTracking = false`, `CA92.1` + `1C8F.1` (`UserDefaults`), `C617.1` (file timestamps), and `35F9.1` (`ProcessInfo.systemUptime` hover coalescing). Free `PocketAgentMac` explicitly excludes all three paid files from its `MacApp` source glob.
    - *macOS App Group & Data Protection Keychain Wiring (`AppGroupContainer.swift`, `MacApp/Platform/MacSharedKeychain.swift`, `MacAppState.swift`, `MacAppIntents.swift`, `MacDiagnosticsView.swift`):* `MacAppState` and `MacHeadlessIntentRuntime` resolve via `AppGroupContainerResolver.resolve()` (which checks `AppGroupConfig.isPaidRelease`: `false` on `FreeDev`/`FreeRelease` -> local `Application Support/PocketAgentShared` fallback; `true` on `PaidRelease` -> `group.com.shifamily.pocketagent` with safe fallback if unsigned) and `MacSharedSessionKeychain.shared` (imports only `Foundation`, `PocketAgentCore`, `Security`). Because macOS honors `kSecAttrAccessGroup` strictly in the Data Protection Keychain, `MacSharedSessionKeychain` passes `kSecUseDataProtectionKeychain = true` ONLY when `SharedKeychainQuerySpec.usesDataProtectionKeychainOnMacOS` (`accessGroup != nil` on `PaidRelease` with expanded `PocketAgentAppIdentifierPrefix`), leaving `FreeDev`/`FreeRelease` on the app-private legacy Keychain with zero entitlement errors. Provisioning note: on macOS 14+/15+, register App Group `group.com.shifamily.pocketagent` on the `com.shifamily.pocketagent.macos` App ID in the Apple Developer Portal so Developer ID / Mac provisioning profiles authorize it cleanly.
    - *Developer ID Archive, Notarization & DMG Script (`apps/ios/scripts/archive-macos-release.sh`, `Resources/ExportOptions-MacPaidRelease.plist.template`, `apps/ios/scripts/verify-macos-paid-config.sh`):* Strict Darwin-only (`mbp`) release script parameterized entirely via runtime env vars (`DEVELOPMENT_TEAM`, optional `DEVELOPER_ID_IDENTITY` / `PROVISIONING_PROFILE_SPECIFIER`, and exactly one notarization auth mode: `NOTARY_KEYCHAIN_PROFILE`, `ASC_API_KEY_PATH`/`ID`/`ISSUER_ID`, or `APPLE_ID`/`APPLE_APP_SPECIFIC_PASSWORD`; `--skip-notarize`, `--skip-dmg`, `--archive-only`). Never commits or logs Team IDs, certificates, passwords, or `.p8` keys. Verifies exported `.app` bundle ID, expanded `PocketAgentAppIdentifierPrefix`, `PrivacyInfo.xcprivacy`, `codesign --verify --deep --strict`, Hardened Runtime `runtime` flag, Developer ID authority, required sandbox/App Group/Keychain entitlements, and absence of `com.apple.security.get-task-allow`; notarizes & staples `.app` (via temp zip) and then packs, Developer ID–signs (`--timestamp`), notarizes, staples, `spctl`-verifies, and SHA-256 checksums the compressed `.dmg`. `verify-macos-paid-config.sh` runs cross-platform shell/plist/entitlements/`project.yml` isolation checks without credentials.
    - *macOS Free vs Paid Build Matrix:*

      | Dimension | Free (`PocketAgentMac`) | Paid (`PocketAgentMacPaid`, PA-427 / PA-428 / PA-429) |
      | --- | --- | --- |
      | **Xcode Target & Scheme** | `PocketAgentMac` | `PocketAgentMacPaid` |
      | **Build Configurations** | `FreeDev` (debug), `FreeRelease` (`-O`) | `PaidRelease` (`-O`, `-D PAID_RELEASE`) |
      | **Apple Developer Account** | None (ad-hoc `-`) or free Personal Team | Paid $99/yr Apple Developer Program |
      | **Signing & Distribution** | Local ad-hoc or Apple Development | Developer ID Application + Apple Notary + stapled DMG |
      | **Hardened Runtime** | `NO` | `YES` (`ENABLE_HARDENED_RUNTIME: YES` on app & embedded `.appex`) |
      | **App Sandbox** | `NO` (`ENABLE_APP_SANDBOX: NO`) | `YES` (`com.apple.security.app-sandbox`) |
      | **Entitlements File** | None (zero paid entitlements) | `MacApp/PocketAgentMac-PaidRelease.entitlements` (adds `com.apple.developer.aps-environment`, `com.apple.developer.usernotifications.time-sensitive`, `com.apple.developer.ubiquity-kvstore-identifier`) + per-extension `.entitlements` (Sandbox/App Group/Keychain only) |
      | **Embedded Extensions** | None (zero WidgetKit/Share targets) | `PocketAgentMacWidgetsExtension` (`com.shifamily.pocketagent.macos.widgets`) + `PocketAgentMacShareExtension` (`com.shifamily.pocketagent.macos.share`) |
      | **App Group Storage** | Local `Application Support/PocketAgentShared` | `group.com.shifamily.pocketagent` (safe fallback) |
      | **Session Cookie Keychain** | App-private legacy Keychain (`accessGroup == nil`) | `$(AppIdentifierPrefix)com.shifamily.pocketagent.shared` (Data Protection Keychain) |
      | **Info.plist & Privacy Manifest** | `MacApp/Info.plist` + `Resources/PrivacyInfo.xcprivacy` | `MacApp/Info-PaidRelease.plist` + `MacApp/PrivacyInfo.xcprivacy` + per-extension `Info.plist` & `PrivacyInfo.xcprivacy` |
      | **Build / Release Scripts** | `./scripts/build-macos.sh [--ad-hoc]`, `./scripts/test-macos.sh` | `./scripts/archive-macos-release.sh` (macOS `mbp` only; optional `APNS_RELAY_URL`; verifies app + `.appex` signatures/entitlements) |
      | **Wave 3 Cloud / Push** | Excluded (zero `NSUbiquitousKeyValueStore` / APNs calls) | PA-428 Desktop Widgets & Share; PA-429 opt-in iCloud KVS (`$(TeamIdentifierPrefix)com.shifamily.pocketagent`) & native macOS APNs push (`com.shifamily.pocketagent.macos`) |
  - **M3B macOS Desktop WidgetKit Widgets & Share Extension (`PA-428`, `PocketAgentMacPaid` only):** Mirrors iOS PA-338 & PA-353 while keeping free `PocketAgentMac` (`FreeDev`/`FreeRelease`), `Package.swift`, and `x86sim` iOS builds completely unaffected:
    - *Desktop & Notification Center Widgets (`Extensions/MacWidgetExtension/`, `PocketAgentMacWidgetsExtension`, `com.shifamily.pocketagent.macos.widgets`):* Embedded strictly into `PocketAgentMacPaid` with least-privilege `PaidRelease` entitlements (App Sandbox, `network.client`, App Group `group.com.shifamily.pocketagent`, shared Keychain access group `$(AppIdentifierPrefix)com.shifamily.pocketagent.shared`, Hardened Runtime, `APPLICATION_EXTENSION_API_ONLY: YES`). Supports `.systemSmall`, `.systemMedium`, and `.systemLarge` across Desktop (including monochrome/dimmed `widgetRenderingMode`) and Notification Center, driven by Foundation-only `MacWidgetDisplayModel` & `MacWidgetPinnedShortcutPolicy` (`MacPaidExtensionsPolicy.swift`). Displays strictly counts-only summaries (pending approvals, active coding/pocket agents, optional Hub host count and known CI counts — never prompts, commands, transcripts, chat titles, or secrets), provides an interactive Refresh `Button(intent: MacRefreshPocketAgentSummaryIntent())` via `WidgetSummaryRefreshCoordinator` (15 s throttle, `OriginGuard` + `SameOriginRedirectDelegate`, `MacSharedSessionKeychain.shared`, fail-closed `SharedAppLockStateChecker` hiding counts and server label while locked or signed out), Quick Capture (`pocketagent://native-capture`), and a `WidgetConfigurationIntent` closed-allowlist pinned shortcut (`None` | `Open Approvals` | `Open Daily Note` | `Open Ink Notebook` — explicitly refusing Approve/Deny/mutating actions). On macOS 15+, Small widget buttons launch URLs via `OpenURLIntent`; on macOS 14, they persist strictly allowlisted quick-action URLs to `SharedPendingLaunchStore` consumed by `MacAppState` through `DeferredUnlockBuffer` / `AppLockPolicy`.
    - *macOS Share Extension (`Extensions/MacShareExtension/`, `PocketAgentMacShareExtension`, `com.shifamily.pocketagent.macos.share`):* Embedded strictly into `PocketAgentMacPaid` with App Sandbox, `network.client`, App Group, shared Keychain access group, Hardened Runtime, and `NSExtensionPrincipalClass = $(PRODUCT_MODULE_NAME).MacShareViewController` (`NSViewController` + `NSHostingView`). Shares text, URLs, images, PDFs, and Finder files (`MacShareExtensionPolicy.validateLocalFile` rejects Finder folders and `> 20 MiB` files before loading bytes into memory; max 5 attachments) directly when unlocked/online (with automatic fallback to `OfflineCaptureQueueStore`) or straight into `OfflineCaptureQueueStore` / main-app handoff (`extensionContext?.open(...)`). Fails closed BEFORE reading shared items or Keychain cookies while App Lock is active (or `app-lock-state.json` is corrupt), disables live network fetches/chat listing while signed out (offering offline queue or Open PocketAgent handoff), detects mTLS-only servers (`MTLSIdentityLifecyclePolicy.extensionAccessError`), and keeps live Pocket Agent chat titles strictly in RAM (zero logs, transcripts, chat titles, or secrets written to the App Group container).
    - *Main-App Shared Container Sync (`MacAppState.swift`, `MacAppLockManager.swift`, `PocketAgentMacApp.swift`):* Mirrors non-secret `SharedServerSnapshot` (including `mtlsProfileIDs`), `SharedAppLockState` (synchronously on lock, unlock, and App Lock enable/disable), and fail-closed counts-only `WidgetSummarySnapshot` (`MacSharedWidgetSyncPlanner`) into `AppGroupContainerResolver.resolve().paths`; clears mirrored session cookies from `MacSharedSessionKeychain` on logout, HTTP `401`, server origin edit, server deletion, or empty server list; consumes `SharedPendingLaunchStore` and flushes queued Share Extension captures on `NSApplication.didBecomeActiveNotification`; and reloads timelines strictly under `#if PAID_RELEASE && canImport(WidgetKit)` (free `PocketAgentMac` never links `WidgetKit.framework`).
  - **M3C macOS `PaidRelease` iCloud KVS Profile/Macro Sync & Native APNs Push (`PA-429`, `PocketAgentMacPaid` only):** Mirrors iOS PA-337 & PA-365 strictly under `#if PAID_RELEASE` while keeping free `PocketAgentMac` (`FreeDev`/`FreeRelease`), both macOS extensions, `Package.swift`, and `x86sim` iOS builds free of iCloud and APNs entitlements:
    - *Cross-Device Non-Secret iCloud KVS Sync (`MacICloudProfileSyncManager.swift`, `ICloudProfileSync.swift`, `MacApp/PocketAgentMac-PaidRelease.entitlements`):* Declares `com.apple.developer.ubiquity-kvstore-identifier = $(TeamIdentifierPrefix)com.shifamily.pocketagent` strictly in `PocketAgentMac-PaidRelease.entitlements` (matching iOS `PocketAgentPaid` so iPhone, iPad, and Mac share the exact same KVS namespace). Exposes an opt-in, default-**OFF** **Sync Server List & Macros via iCloud** toggle in **Preferences → Integrations** (compiled strictly under `#if PAID_RELEASE`, refused while App Lock is active) reusing Foundation-only `ICloudProfileSyncEngine`, `ICloudSyncSchemaGuard`, and `ICloudSyncMerger` to sync ONLY normalized server URLs, display labels, `HostColorTag`/`hostColorTags`, and validated `TerminalMacroStore` snippets via LWW + 30-day tombstone pruning. Conforms `MacAppState` to `ServerProfileCleanupHandling` so remote deletions and origin edits run full credential/cache revocation while preserving local profile IDs on same-URL reconciliation and never silently deleting unsent offline captures or meeting recordings. Cookies, tokens, APNs tokens, mTLS client certificates, Spotlight indexes, notes, transcripts, and offline captures never enter KVS.
    - *Native macOS APNs Push & Fail-Closed Notification Actions (`MacPaidSyncAndPushPolicy.swift`, `MacRemotePushManager.swift`, `MacServicesAndDockMenu.swift`, `MacDiagnosticsView.swift`):* Declares macOS APNs entitlement `com.apple.developer.aps-environment = production` and `com.apple.developer.usernotifications.time-sensitive = true` strictly in `PocketAgentMac-PaidRelease.entitlements`. `PocketAgentMacAppDelegate` forwards APNs token callbacks under `#if PAID_RELEASE` into `MacRemotePushManager` (persisting the hex token, opaque per-server `serverId` map, and failed unregister retry queue strictly in app-private Keychain with `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly` — never `UserDefaults`, App Group, iCloud KVS, or logs). Registers with existing `POST /api/push/native/{register,unregister}` and `GET /api/push/status` (zero new backend endpoints) using `bundleId = com.shifamily.pocketagent.macos` (and optional `PocketAgentAPNsRelayURL` via `archive-macos-release.sh`'s `APNS_RELAY_URL`), unregistering automatically on logout, HTTP `401`, server switch, server origin change, server deletion, and token rotation. `MacLocalNotificationManager` registers `APPROVAL_CATEGORY` (`Allow` `.authenticationRequired`, `Deny` `[.authenticationRequired, .destructive]`, `Open` `.foreground`) and `APPROVAL_OPEN_CATEGORY` (`Open` only, used for local notifications & prompts lacking `approvalId`) and routes clicks via `MacNotificationActionPolicy` — never auto-approving, failing closed under App Lock (deferring to `DeferredUnlockBuffer` + opening the unlock window rather than posting Allow/Deny while locked), and verifying server identity via `NativePushServerMatcher` before submitting decisions. `MacDiagnosticsView` surfaces sanitized APNs state, strictly 8-hex-char redacted token prefix, and iCloud KVS toggle status.
    - *Backend & Hub Multi-Topic Direct APNs Support (`packages/protocol/src/push.ts`, `packages/node-kit/src/apns.ts`, `apps/server/src/config/index.ts`, `apps/hub/src/config.ts`):* Adds `DEFAULT_MACOS_BUNDLE_ID` (`com.shifamily.pocketagent.macos`) and optional boot-time `POCKETAGENT_APNS_MACOS_BUNDLE_ID` / `POCKETAGENT_HUB_APNS_MACOS_BUNDLE_ID` (defaulting to `<bundleId>.macos`). `resolveDirectApnsTopic` allows both the operator's iOS and macOS bundle IDs under a single team-wide `.p8` key while continuing to pin any unknown/spoofed `bundleId` back to `direct.bundleId` — zero breaking changes to iOS or relay mode.
- **Unified 120 Hz Native Global Search across Fleet Chat Transcripts & Notes Vaults (PA-399, `FreeDev` / `FreeRelease` / `PaidRelease` / `PocketAgentMac`, zero paid entitlements, zero new backend endpoints):**
  - **Parallel Search Client & Strictly Memory-Only Store (`NativeGlobalSearchClient.swift`, `NativeGlobalSearchStore.swift`):** Queries existing cookie/Hub-authenticated `POST /api/transcripts/search` (or `POST /api/hub/transcripts/search`), `GET [/h/<hostId>]/api/transcripts/search/status`, and `POST /api/notes/search` (or `POST /api/hub/notes/search`) concurrently with 200 ms debounce, task cancellation, monotonic generation guards, `OriginGuard` + `SameOriginRedirectDelegate` (`URLSessionHeadlessTransport`, `urlCache = nil`), and partial-host / partial-source failure resilience so offline/unsupported hosts never discard healthy results. Supports structured filter chips (scope `All | Chats | Notes`, Hub host, agent, vault, date window, sort) and safe plain-text `<mark>…</mark>` snippet tokenization (`GlobalSearchSnippetParser`, zero HTML parsing).
  - **120 Hz Global Search UI, Turn-Jump & Keyboard Integration (`NativeGlobalSearchView.swift`, `MacGlobalSearchView.swift`, `HardwareKeyCatalog.swift`, `CommandPalette.swift`, `NativeChatStore.swift`, `NativeChatView.swift`):** Launchable from `NativeHomeView`'s toolbar/search entry, `CommandPaletteView` (`⌘K` → *"Search all transcripts & notes…"*), and `⌘⇧F` (`HardwareKeyCatalog` + `PocketAgentMenuCommands` on iOS/iPadOS, key-window-scoped `MacMenuCommands` on macOS; blocked while App Lock is active). Renders grouped results with highlighted snippets, `HostColorBadgePill`, relative timestamps, and 1-tap jump into `NativeChatView` (retaining pending turn/event jump targets across closed/reopened views and scrolling/highlighting the matched turn, with 1-tap *Full Web View* fallback) or `NativeNoteReaderView` (with monotonic `openNoteRequestNonce` so repeated taps re-open the note, plus 1-tap *Full Editor*). Queries and snippets stay strictly in memory (never written to `UserDefaults`, disk, Spotlight, or logs) and wipe immediately on dismiss, App Lock, logout, server switch, or deletion.
- **Authentication for a native client is not designed yet.** Existing credential classes work only on their own
  surface, so do not reuse one or embed the master token. Get a human decision first, then record it in
  [auth.md](auth.md). Store whatever is chosen in the Keychain, never in `UserDefaults` or logs.
- `localhost` on the simulator is homesrv, where production listens on 8787. Point the app at a scratch server on
  the container's IP (`hostname -i`), bound to `0.0.0.0`, with a throwaway `POCKETAGENT_DATA_DIR`.
- **App Lock (`AppLockPolicy`, PA-334):** Optional Face ID / Touch ID / passcode lock renders in a dedicated per-scene
  `UIWindow` (`.alert + 1`) above all sheets/modals, dismisses open sheets/modals on lock, and requires fresh device-owner
  authentication to both enable and disable. While locked, nothing executes visibly: `.openRoute`, `.quickAction`
  (including all four Home Screen Quick Actions: `native-capture`, `voice-mode`, `inbox`, `scan-document`),
  `.prefillServer`, and `.pairServer` deep links (from `onOpenURL`, Quick Actions, widgets, and Live Activities) plus
  window, Spotlight (`CSSearchableItemActionType`), and Handoff (`com.shifamily.pocketagent.view-route`) user
  activities are held in a latest-wins `DeferredUnlockBuffer`
  until unlock (with `.prefillServer` and `.pairServer` still opening the confirmation sheet for unsaved URLs, incoming
  Handoff activities re-validated against saved `ServerStore` profiles via `OriginGuard`, and the
  buffer cleared on background/re-lock/disable), while `.openSwitcher` is denied. Origin-authorized JS↔Swift bridge
  messages are gated per type: UI/capture messages (`openWindow`, `openServerSwitcher`, `openNativeInkSheet`,
  `openDocumentScanner`, `openLiveTextScanner`, `openQuickLook`, `openVoiceMode`, `openAttentionInbox`,
  `openDiffViewer`, `setTerminalTrackpadMode(enabled: true)`, `setPiPMonitor(true)`, `syncOfflineNote`, `haptic`,
  `showToast`, `setAudioActive(true)`, `setTerminalFocused(true)`, `setSwipeBackEnabled(true)`) are denied;
  `pocketagent://native-capture`, `pocketagent://inbox`, and `pocketagent://diff` are deferred in `DeferredUnlockBuffer`
  until unlock while any open `NativeQuickCaptureView`, `AttentionInboxView`, or `NativeDiffViewerView` sheet is
  dismissed and staged voice/media files and in-memory inbox/diff caches are wiped on lock (and terminal macro/trackpad
  dispatch is strictly denied via `AppLockPolicy.allowsTerminalMacroDispatch` / `allowsTerminalTrackpad`); any published Handoff activity is immediately resigned/invalidated and any active PiP
  mini-monitor is torn down on lock, logout, disconnect, or server switch; headless Siri/Shortcuts `AppIntents` check `AppLockPolicy.allowsHeadlessExecution(...)` and
  refuse with `"Unlock PocketAgent to continue"` whenever App Lock is active or signed out;
  `showApprovalBanner` (in `NativeApprovalBannerQueue`), `syncSpotlightItems` (in bounded in-memory
  `SpotlightSyncState`), `syncCommandPaletteIndex` (in strictly in-memory `CommandPaletteIndexState`), and
  `setKeepAwake(true)` (in strictly in-memory `KeepAwakeState`, keeping `isIdleTimerDisabled = false` until unlock) are
  deferred until unlock (hidden/silent and never indexed/shown/applied while locked, cleared by `dismissApprovalBanner`,
  `setKeepAwake(false)`, logout, disable, server delete, or server switch; interactive Open/Allow/Deny actions,
  `CommandPaletteView`, `DropTargetController`, and `OfflineReaderView` are strictly denied/dismissed while locked);
  `DiagnosticsView` is strictly denied and dismissed while locked via `AppLockPolicy.allowsDiagnosticsPresentation`;
  `MeetingRecorderView` presentation, starting/resuming recordings, audio export, and server uploads are strictly denied
  while locked (`AppLockPolicy.allowsMeetingRecorderPresentation` / `allowsMeetingRecordingStart` /
  `allowsMeetingRecordingUpload`), while an already-running background recording stays active safely until unlocked or
  stopped without leaking transcript text (`allowsMeetingRecordingBackgroundContinuation`), and all dynamic `AppEntity`
  queries (`AppLockPolicy.allowsEntityQuery`) refuse with `"Unlock PocketAgent to continue."` while locked;
  Native Fast-Path Home & Streaming Chat presentation, network/SSE/WS activity, and inline approval decisions are
  strictly denied while locked (`AppLockPolicy.allowsFastPathPresentation` / `allowsFastPathNetworkActivity` /
  `allowsFastPathApprovalDecision`) with immediate in-memory wipe of `FastPathRouter.selectedTarget`, `NativeHomeStore`,
  and `NativeChatStore` on lock, logout, server switch, or server deletion;
  Native Notes Reader & Flashcard Study presentation and network activity are strictly denied while locked
  (`AppLockPolicy.allowsNativeNotesPresentation` / `allowsNativeNotesNetworkActivity` /
  `allowsFlashcardStudyPresentation`) with immediate in-memory wipe of `NativeNotesBrowserStore` and
  `NativeStudyDeckStore` (tree, open notes, search results, quick-append draft, cards, and conflict state) on App Lock,
  logout, server switch, or server deletion;
  Native PTY Terminal presentation, WebSocket I/O, keystroke/macro input, and OSC 52 clipboard writes are strictly
  denied while locked (`AppLockPolicy.allowsNativeTerminalPresentation` / `allowsNativeTerminalNetworkActivity` /
  `allowsNativeTerminalInput` / `allowsNativeTerminalClipboardWrite`), immediately disconnecting the socket and wiping
  `NativeTerminalStore` (primary/alternate screen cells, 5,000-line scrollback, selection snapshot, and OSC title) with
  a monotonic `stateGeneration` bump on App Lock, dismiss, logout, server switch, or server deletion;
  Native Session Launcher, Agent Mission Control Kanban (including inline Allow/Deny approvals), and Usage & Quota
  presentation and network activity are strictly denied while locked (`AppLockPolicy.allowsSessionLauncher*`,
  `allowsMissionControl*`, `allowsUsage*`), dismissing open sheets and wiping `NativeSessionLauncherStore`,
  `NativeMissionControlStore`, `NativeUsageStore`, `FastPathRouter.isShowingMissionControl`, and any queued initial
  launch prompt in `NativeChatStore` immediately on App Lock, logout, server switch, or server deletion;
  Native Fleet Admin Console, PA-224 Device Approval, and Zero-Secret Providers/MCP Inspector presentation, reads, and
  mutations are strictly denied while locked (`AppLockPolicy.allowsDeviceApproval*`, `allowsFleetAdmin*`,
  `allowsProvidersHealthPresentation`), immediately dismissing open sheets and wiping `NativeDeviceApprovalStore` and
  `NativeFleetAdminStore` (including per-host install jobs and post-restart polls) on App Lock, logout, server switch,
  or server deletion;
  Native Markdown Quick-Editor, Personal Annotations, Knowledge Studio Import Triage Queue, and Document Workspaces
  Browser presentation, reads, and mutations are strictly denied while locked (`AppLockPolicy.allowsNoteEditor*`,
  `allowsAnnotations*`, `allowsImportTriage*`, `allowsDocWorkspaces*`), immediately dismissing open sheets/Quick Look
  temp files and wiping `NativeNoteEditorStore`, `NativeAnnotationsStore`, `NativeImportTriageStore`, and
  `NativeDocWorkspacesStore` in memory on App Lock, logout, server switch, or server deletion;
  Docked Workspace Inspector Split Pane and Native Git Worktree Manager presentation, reads, and mutations are strictly
  denied while locked (`AppLockPolicy.allowsWorkspaceInspectorPresentation`, `allowsWorktreeManagerPresentation`,
  `allowsWorktreeMutation`), immediately closing the inspector/sheet and wiping `WorkspaceInspectorStore`,
  `pairedTerminalStore`, `inspectorDiffStore`, `inspectorFileBrowserStore`, and `NativeWorktreeManagerStore` (including
  pending delete confirmations and remote-branch offers) in memory on App Lock, logout (including `PocketAgentMac`),
  server switch, or server deletion;
  Native Shared Browser Live Viewer presentation, network activity, input forwarding, and human-help resolution are
  strictly denied while locked (`AppLockPolicy.allowsNativeBrowserPresentation`,
  `allowsNativeBrowserNetworkActivity`, `allowsNativeBrowserInput`, `allowsNativeBrowserHelpResolution`), immediately
  dismissing `NativeBrowserView`, tearing down the WebSocket, and wiping `NativeBrowserStore`'s strictly memory-only
  single-frame JPEG buffer on App Lock, backgrounding while locked, dismiss, logout, server switch, or server deletion;
  Unified Native Global Search presentation, `⌘⇧F` shortcut, and search/status network activity are strictly denied
  while locked (`AppLockPolicy.allowsGlobalSearchPresentation`, `allowsGlobalSearchNetworkActivity`), immediately
  dismissing `NativeGlobalSearchView` and wiping `NativeGlobalSearchStore` (queries, filters, result snippets, index
  status, and warnings) plus pending chat jump targets on dismiss, App Lock, logout (including `PocketAgentMac`),
  server switch, or server deletion;
  non-UI lifecycle/"off" messages (`notify`, `setAuthenticated`, `syncLiveActivity`, `endLiveActivity`,
  `setThemeSurface`, `setWindowTitle` — always redacted to `"PocketAgent"` while locked/logged out and restored on
  unlock, `syncNavState`, `dismissApprovalBanner`, `syncVoiceState`, `syncPiPStatus`, `setPiPMonitor(false)`,
  `setAudioActive(false)`, `setTerminalFocused(false)`, `setSwipeBackEnabled(false)`,
  `setTerminalTrackpadMode(enabled: false)`, `setKeepAwake(false)`) pass
  through (notification tap
  routing remains deferred until unlock via `PendingIntentRouter`, `pocketagent:network-change` defers latest-wins while
  locked, all native chrome/toast overlays stay hidden and `isIdleTimerDisabled` stays `false` while locked, and
  hardware remote media controls while locked permit only muting/stopping an existing active voice lease — never
  unmuting).
- **Wide iPad Mac-Style Shell Frame, Quiet Sidebar, One-Row Toolbar & Bottom Usage Line (PA-443, `FreeDev` / `FreeRelease` / `PaidRelease`, `Sources/PocketAgentUI/IPad/`):**
  - **Activation, Appearance & Scope (`IPadWideLayoutPolicy`, `RootShellView`, `Theme.swift`):** Activates strictly when `UIDevice.current.userInterfaceIdiom == .pad`, `horizontalSizeClass == .regular`, `FastPathRouter.isFastPathEnabled == true` (on by default on iPad as of PA-446; OFF by default on iPhone), a server profile is active, App Lock is inactive, and the shell is not showing WebView auth login or disabled Fast-Path. Compact iPad widths (Slide Over, narrow Split View) continue using `NativeHomeView`, and iPhone screens remain completely unchanged: both `Info.plist` and `Info-PaidRelease.plist` pin `UILaunchScreen.UIColorName` to a fixed-white `LaunchBackground` asset color set (Any + Dark = `#FFFFFF`) so dark-mode iPhones never flash a black launch screen, `PocketAgentAppDelegate` sets `UIWindow.appearance().overrideUserInterfaceStyle = .light` on `.phone`, and `RootShellView`'s `SceneAppearanceWindowHost` applies per-window `UIUserInterfaceStyle` (`.unspecified` on wide iPad so light, dark, Increase Contrast, Reduce Transparency, Reduce Motion, and Dynamic Type adapt natively; `.light` on iPhone and compact iPad except dark Voice Mode/terminal surfaces). `PocketTheme` tokens resolve dynamically (`UIColor` trait provider) so embedded Notes (reader, syntax-tinted quick editor, annotations, conflict sheet), Document Workspaces (browser + inline preview), and Activity/Mission Control render natively in dark mode on wide iPad while keeping exact light hex tokens on iPhone and compact iPad.
  - **Quiet Mac-Style Sidebar (`IPadWideSidebarView`, `IPadSidebarUsageFooterView`, `IPadWebSidebarIcon`):** Reuses `MacSidebarModel` (`projectLines`, `isShell`, `MacSidebarTrailingDot`, `MacSidebarTopSummary`, `MacSidebarRowFormatter`, `MacSidebarUsageLineBuilder`) for exact Mac order, nesting, icons, and single-trailing-dot priority (Host Picker menu, Search pill, **Inbox**, **Activity** with running count, conditional attention-only rows, then **Pocket Agents** with Scheduled & Document Workspaces, **Shell**, **Notes**, **Projects**). Every row is one line at least 44 pt high, preserves all swipe actions and long-press context menus from `NativeHomeView`, and uses explicit selection buttons so a disappearing row (collapsed folder or search filter) never closes the open chat. The bottom usage line stays pinned via `.safeAreaInset(edge: .bottom)` so the sidebar list scrolls behind it, turns orange with reset countdown at ≥ 80%, and opens an adaptive `IPadUsageDetailPopover` listing all providers, limit windows, and Today's Cost.
  - **One-Row Toolbar, Dock Suppression & Embedded Detail Views (`IPadWideToolbarView`, `IPadWideShellView`, `NativeChromeStore`):** Reuses `MacToolbarModel` (`resolveSurface`, `resolveTitle`, `buildAttentionItems`, `resolveCapabilities`) to render one consistent 56 pt toolbar across chat, terminal, notes, documents, Activity, and Full Web (title + subtitle, always-visible standing notices and live mic/recording pills degrading cleanly via `ViewThatFits` + layout priorities so trailing controls never overflow when sidebar, inspector, and multiple notices are open, and ≥ 44×44 pt floating glass controls for **New** [Session, Chat, Quick Capture, Voice Mode, Meeting Recorder], grouped **Diff + More**, and **Inspector**). Detail views (`IPadSharedChatHostView` / `MacNativeChatView` in PA-444, `NativeTerminalView` with connecting/disconnected status + Reconnect control when embedded, `NativeNotesBrowserView`, `NativeDocWorkspacesView`, `NativeMissionControlView` with inline search/clear/refresh controls when embedded, and `WebShellView`) embed inside the frame with zero second header and zero bottom dock: `NativeChromeStore.setDockSuppressedForWideLayout(_:)` clears `isEffectiveDockVisible` and `shouldReserveDockBottomInset` (ensuring Full Web clears `data-native-dock` instead of reserving bottom dock space), and `RootShellView` removes the 57 pt bottom padding on `TerminalMacroBarView` in the wide layout.
  - **Orientation, Safe Areas, Gestures, Continuity & Security (`IPadSidebarVisibilityState`, `NativeChatScrollMemory`):** Hosted in a single stable `ZStack(alignment: .leading)` strictly inside the top safe area with extra top margin so the status bar clock never overlaps or touches the sidebar corner or toolbar. Landscape starts docked open (hideable); portrait starts hidden, opens via the toolbar button or a safe left-edge swipe (`IPadWideLayoutPolicy.allowsSidebarEdgeSwipe` strictly disables edge swipe on Terminal, Full Web, Notes/Ink/PDF, locked state, and modal overlays), and closes automatically after picking a destination row. Single-`ZStack` layout plus per-window strictly in-memory `NativeChatScrollMemory` (passed to `NativeHomeView` on iPad only so iPhone retains unconditional streaming auto-follow in `NativeChatView`) and stream retention across wide ↔ narrow transitions preserve the open chat, unsent draft, and scroll position on rotation/resizing; each iPad window owns independent router/chat/sidebar/scroll state; App Lock covers and redacts sidebar, titles, and usage while logout and server switch wipe all transient state immediately.
- **Shared Mac/iPad Native Chat Views & Regular-Width iPad Integration (PA-444, `FreeDev` / `FreeRelease` / `PaidRelease`, `Sources/PocketAgentUI/SharedChat/` & `Sources/PocketAgentUI/IPad/IPadSharedChatHostView.swift`):**
  - **Single Shared Source Folder (`Sources/PocketAgentUI/SharedChat/`):** Moved `MacNativeChatView.swift`, `MacChatComposerControls.swift`, `MacChatHeaderChrome.swift`, `MacChatImageView.swift`, `MacChatTurnExtrasViews.swift`, and `MacSandboxedRichRenderer.swift` (plus the staged offline `Resources/RichRenderers/` folder for `mermaid.min.js`, `katex.min.js`, and `katex-inlined.min.css`) out of `MacApp/FastPath/` into `PocketAgentUI`, compiled by both the macOS targets (`PocketAgentMac` / `PocketAgentMacPaid` via `MacApp/FastPath/MacNativeChatAppHost.swift`) and the iOS UI targets (`PocketAgent` / `PocketAgentPaid`) in both `Package.swift` and `project.yml`. Platform-specific APIs (text input, pasteboard, open/save panels, cursors, image types, drag-and-drop, Quick Look, glass/material surfaces, scroll-position tracking, and off-screen rich-renderer `WKWebView` hosting) are isolated in `ChatPlatformBridge.swift`, `ChatPlatformSupport+macOS.swift`, and `ChatPlatformSupport+iOS.swift` rather than scattering `#if os(...)` blocks through the views.
  - **Shared iOS / iPadOS Chat Host (`IOSSharedChatHostView`, `IPadComposerKeyboardPolicy`, generalized across iPhone & compact iPad in PA-449):** Replaces `IPadSharedChatHostView` and legacy `NativeChatView.swift` across `IPadWideShellView`, `NativeHomeView` (iPhone & compact iPad), and `RootShellView`'s Global Search sheet. Renders the centered readable transcript, grouped tool-call lines, neutral approval cards (fail-closed `Allow` disabled when command input is truncated or unloaded; zero auto-approval or timeout), inline question form, Liquid Glass back panel behind pinned prompts (matching PA-438 with `.regularMaterial` / opaque Reduce Transparency / Increase Contrast fallbacks), floating composer (attach, approval mode, model & effort, dictate, Send/Stop), Latest pill, in-place resume, slash commands, inline images, changed files with undo, `@` file mentions, Page Watch rows, and offline sandboxed Mermaid + KaTeX rendering without `unsafe-eval`.
  - **iPad-Specific Touch, Capture, Keyboard & Privacy Preservation:** Preserves all existing iPad chat features via the composer `+` attach menu and toolbar `More` menu (Photo Library, Camera, Files, VisionKit Document Scan, Live Text OCR, full-screen Voice Mode, Copy/Export Markdown, on-device conversation summaries via `OnDeviceSummarySheet`, prompt queue, and in-memory draft recovery). Every touch control across the transcript, queued-prompt actions, status-line actions, attachment chips, copy/chevron buttons, popovers, and rich cards meets ≥ 44×44 pt hit targets on iOS/iPadOS via `chatPlatformTouchTarget()` (no-op on macOS so desktop spacing stays unchanged), and hover-revealed Mac actions (copy buttons on prompts, replies, code blocks, math, and Mermaid cards) are always visible and duplicated in touch-only long-press `.chatPlatformTouchContextMenu` menus (no-op on macOS so desktop right-click text-selection menus remain untouched). The iPad composer `UITextView` carries an explicit VoiceOver label (`accessibilityLabel`) and hint while hiding the visual placeholder from VoiceOver. Hardware keyboards submit on unmodified Return and insert a newline on Shift-Return while on-screen software Return always inserts a newline and Return never submits during CJK/dead-key IME composition (`markedTextRange != nil`). `ChatIOSFloatingKeyboardLiftModifier` + `IPadComposerKeyboardPolicy.floatingKeyboardExtraLift` lift the composer cleanly above docked, floating, and split on-screen keyboards, while `ChatPlatformTouchTrayScrollContainer` wraps pending browser-help, approval/question-form, and queued-prompt trays in ONE stable `ScrollView` (never swapping `ViewThatFits` branches) so `AskUserQuestion` `@State` answers and "Other…" text-field focus survive keyboard show/hide and rotation while staying capped cleanly above the keyboard. `ChatPlatformDropContainer` on iOS uses native SwiftUI `.onDrop(of:delegate:)` directly on the chat container backed by `DropTargetController.extractValidatedBatch` so dropped images, PDFs, plain text, and URLs anywhere over the transcript or composer reach the composer strictly in memory and fail closed while locked. On iOS, `ChatPlatformRichWebHost` hosts its non-persistent, network-blocked off-screen `WKWebView` inside the window below the status bar safe area (`y: 100`, index 0, `alpha: 0.01`) with a `width=device-width` viewport meta tag so Retina snapshots render cleanly with zero safe-area artifact (note: clean `xtool`/`x86sim` builds require running `apps/ios/scripts/stage-macos-renderers.sh` after `pnpm install` to bundle offline Mermaid/KaTeX; `generate.sh` and Xcode build scripts stage them automatically when available). Picked Files copies (`UIDocumentPickerViewController(..., asCopy: true)`) are read into memory and immediately deleted from `tmp`/`Inbox` on both success and failure (`ChatPlatformFilePanels.cleanupTemporaryPickedFile`), share-sheet export temp directories are purged on completion and lock/logout/switch (`ChatPlatformFilePanels.wipeAllTemporaryFiles`), and `MacChatImageCache`, `MacSandboxedRichRenderer`, `ChatPlatformQuickLook`, and `NativeChatScrollMemory` remain strictly in RAM and are wiped across App Lock, logout, Fast-Path toggle off, server switch, server delete, and active server URL edit in `RootShellView` and `IPadWideShellView`.
- **Wide iPad Session Tabs & Docked/Sheet Workspace Inspector (PA-445, `FreeDev` / `FreeRelease` / `PaidRelease` / `PocketAgentMac`, `PocketAgentCore/MacSessionTabStore.swift`, `PocketAgentUI/IPad/IPadSessionTabBarView.swift`, `IPadWorkspaceInspectorInfoView.swift`, `NativeWorkspaceSplitView.swift`):**
  - **Shared Cross-Platform Session Tab Pool (`MacSessionTabStore` in `PocketAgentCore`):** Moved `MacSessionTabStore` out of `MacApp/FastPath/` into Foundation-only `PocketAgentCore` (keeping macOS-only `refreshMatchingNotesTabsAfterQuickCapture` in `MacApp/FastPath/MacSessionTabStore+macOS.swift`) so both macOS and regular-width iPad share one `MacSessionTabModel`-backed tab pool (`open`, `replace`, `close`, `closeOthers`, `moveTab`, `pinPreviewTab`, and bounded connected-store eviction). Each iPad window owns its own `@StateObject` `MacSessionTabStore` in `RootShellView` with independent open tabs, drafts, and per-tab scroll state. On iOS/iPadOS, `RootShellView` passes `enablesMacNativeChatOptIns: false` so fallback and newly pooled `NativeChatStore` instances never opt into Mac-only in-place resume on iPhone or compact iPad (while macOS keeps `enablesMacNativeChatOptIns: true` by default and regular-width iPad opts in only while `MacNativeChatView` is mounted; `NativeChatView` explicitly opts back out via `setMacNativeChatOptIns(false)` on wide → compact switches). `setLocked(false)` and `setAuthenticated(true)` forward to all pooled stores as well as fallback stores. On iPad (`protectsActiveTurnDraftAndQueueFromEviction: true`), `evictionProtectedTabIDs` refuses silent eviction of any tab with an active running turn (`isStreaming`), unsent draft or staged/uploaded attachments, queued prompts (either in the live chat store or `PromptQueueStore`), or an in-flight resume/launch prompt, re-checking eviction automatically once the tab finishes and clears; macOS passes `protectsActiveTurnDraftAndQueueFromEviction: false` in `MacShellWindowView` so the Mac keeps its original strict `<= 4` connected-tab LRU policy unchanged. When returning to Home in compact width and then widening back to regular width, `IPadWideShellView` reconciles `FastPathRouter.selectedTarget` with `tabStore.activeTarget` so sidebar selection, toolbar title, and detail content stay in sync. Nothing about open tabs or session content is ever written to disk.
  - **Pooled Terminal Scrollback Retention (`NativeTerminalView.shouldKeepConnectionOnDisappear`):** Pooled iPad terminals (in `IPadWideShellView`, `NativeHomeView` / `RootShellView` during wide ↔ narrow layout swaps, and `NativeWorkspaceSplitView`'s paired terminal during docked ↔ sheet rotation) pass `shouldKeepConnectionOnDisappear` so `NativeTerminalView.onDisappear` keeps the live WebSocket and 5,000-line emulator scrollback intact while the tab or paired inspector terminal remains open and unlocked. Real tab closes, LRU eviction, iPhone Back-to-Home navigation, App Lock, logout, Fast-Path off, server switch, active server URL edit, and server delete continue to disconnect and wipe all terminal buffers unconditionally.
  - **Quiet iPad Session Tab Bar (`IPadSessionTabBarView`, `ChatPlatformScrollTracker`):** Hidden automatically when `<= 1` tab is open; `ChatPlatformScrollTracker` tracks `isTabBarVisible` through `ChatTabBarScrollCompensationState` and limits `UIScrollView.bounds` `contentOffset.y` compensation strictly to the 0.35 s window following tab-bar appearance/disappearance (matching sign and `32...76 pt` height delta), avoiding unwanted scroll shifts when the composer grows by a line. Reuses `MacSessionTabStatusResolver` / `MacSidebarTrailingDot` status dots, provides ≥ 44 pt tall tab selection targets inside the 48 pt capsule track (52 pt bar height, zero content jump) alongside ≥ 44×44 pt close buttons, double-tap preview pinning, long-press `.contextMenu` (**Keep Tab Open**, **Close**, **Close Others**, **Open in New Window**), unsaved-note close confirmation (`MacSessionTabClosePlanner`), and drag-to-reorder (direct horizontal `DragGesture` when 2–3 equal-width tabs fit; native UIKit `.onDrag` + `.onDrop` with a private `.ownProcess` UTType `com.shifamily.pocketagent.internal.session-tab-reorder` declared in `Resources/Info.plist` and `Resources/Info-PaidRelease.plist` `UTExportedTypeDeclarations` carrying empty `Data()` and zero session/plain-text data when 4–10+ tabs scroll in the horizontal `ScrollView`—accepted exclusively by tab drop targets via `IPadTabReorderDragState`, rejected by `ChatPlatformDropContainer` and `DropTargetController`, rejecting plain-text drags over the tab bar, and resetting drag visual state automatically on cancel/end/dismissal/lock/tab-removal via the `NSItemProvider` lifetime token—plus VoiceOver `"Move Tab Left"` / `"Move Tab Right"` actions) — adapting cleanly to light, dark, Increase Contrast, Reduce Transparency, Reduce Motion, and Dynamic Type.
  - **Extended `NativeWorkspaceSplitView` (`.wideIPad` style), Sheet Deferred-Action Queue & `IPadWorkspaceInspectorInfoView`:** Extends the existing `NativeWorkspaceSplitView` rather than adding a second split system, leaving `.legacyCompact` unchanged for iPhone and narrow iPad (`NativeHomeView`). Exposes all five Mac inspector tabs (**Info**, **Changes**, **Files**, **Artifacts**, **Terminal**), defaulting to **Info** on iPad (`WorkspaceSplitPreferencesStore`) with `IPadWorkspaceInspectorInfoView` driven by `WorkspaceInspectorInfoBuilder` and embedded `NativeDiffViewerView` / `NativeCodeReaderView` adapted for native dark mode without altering iPhone's light sheet chrome. Actions triggered from the portrait/narrow inspector sheet (Subagent and Parent Chat navigation, Git Worktrees, Shared Browser, Voice Mode, Document Workspaces, Full Web, and Macro Editor) queue onto `WorkspaceInspectorStore`'s `WorkspaceInspectorPendingActionQueue` (`WorkspaceInspectorDeferredAction`), dismiss the sheet cleanly, and execute in `onDismiss` only after re-validating lock/profile/target state so destinations never open behind or collide with the inspector sheet; **Ask Agent** from **Changes**, **Files**, and **Artifacts** likewise dismisses the inspector sheet on delivery. In landscape with sufficient width (`>= 660 pt` detail area via `IPadWideLayoutPolicy.inspectorPresentationMode`), the inspector docks beside chat, terminal, or Full Web (`wideIPadDockedTrailingInset` resizes `WebShellView`) at a 0.62 default primary ratio so sidebar + chat + inspector fit cleanly together on an 11-inch iPad; when the window shrinks, the inspector transitions to a sheet first (`< 660 pt` detail) before the sidebar collapses (`< 760 pt` window). The docked divider pairs a 1 pt hairline seam and visible capsule grip with a ≥ 44 pt drag target (`zIndex(40)` plus a transparent drag shield at `zIndex(35)`) for smooth 1:1 resizing over chat, terminal, and web content, double-tap width reset, VoiceOver `accessibilityAdjustableAction` + `"Reset inspector width"` custom action, and non-secret width preference persistence. Rotating between portrait (sheet) and landscape (docked) preserves the open state (`isProgrammaticSheetDismiss` guards programmatic sheet dismissal), active tab (`WorkspaceInspectorStore.updateDeviceClass`), and strictly in-RAM per-tab scroll offsets (`InspectorScrollOffsetTracker`). App Lock, logout, Fast-Path off, server switch, active server URL edit, pinned-window unpin/switch/handoff, and server delete immediately hide and wipe all tabs, drafts, scroll memories, pooled terminals/stores, caches, and inspector stores via `ActiveServerContextTransition` / `ActiveServerContextKey` in `RootShellView` (evaluated per window's effective context, reconciling stale `pinnedProfileID` references when a pinned profile is deleted, running wipes synchronously before `dispatchResolvedRoute` on cross-server handoff/Spotlight/deep-link/notification transitions with `lastHandledServerContext` deduplication so dispatched routes are never wiped afterwards, using the prior context's URL for `LiveActivityManager.endAll`, and restoring `.native` via `fastPathRouter.handleServerSwitched()` without sheet dismissal when transitioning from zero servers to a first server while respecting explicit Fast-Path OFF).
- **Wide iPad Keyboard, Trackpad, Multitasking, Accessibility, Performance Polish & Default-On for iPad (PA-446, `FreeDev` / `FreeRelease` / `PaidRelease`, `HardwareKeyCatalog.swift`, `PocketAgentMenuCommands.swift`, `MacSessionTabStore.swift`, `FastPathRouter.swift`, `scripts/x86sim-qa.mjs`):**
  - **iPad Mac Keyboard Shortcuts & Menus:** Extends `HardwareKeyCatalog` + `HardwareKeyRouter` + `PocketAgentMenuCommands` (and forwards shell shortcuts from `PocketWebViewController` when `WKWebView` has focus) with non-clashing iPad-only Mac shortcuts across *Navigation*, *Session*, and *Window* — Sidebar (`⌃⌘S`), Tabs (`⌘T`, `⌘W`, `⌘⇧[`, `⌘⇧]`, plus menu actions **Keep Tab Open** and **Close Other Tabs**), Inspector (`⌥⌘I`, supported on chat, terminal, and Full Web), New (`⌘⇧N` Coding Session, `⌥⌘N` Pocket Agent Chat, `⌥⌘K` Quick Capture, `⌥⌘V` Voice Mode, `⌥⌘R` Meeting Recorder), Diff (`⌘⇧D`), Files (`⌘⇧O`), Attention Inbox (`⌘⇧I`), Activity (`⌘⇧M`), Ops Console (`⌥⌘O`), and Toggle Full Web (`⌥⌘W`). Every shortcut carries a non-empty `discoverabilityTitle` for iPadOS's hold-`⌘` shortcut HUD and native menus, and all are strictly blocked while App Lock is active.
  - **Trackpad, Mouse & Resize Pointer:** Attaches `IPadResizePointerOverlay` (`UIPointerInteraction` returning `.verticalBeam(length: 24)` with `.arrow(.left)`/`.arrow(.right)` accessories, disabled under App Lock) to the wide iPad split divider, adds `.pocketPointerEffect` / `chatPlatformPointerEffect` hover magnetism across toolbar notices, tab close buttons, inspector tabs/controls, sidebar headers, usage popover buttons, and shared chat controls, and ensures every list/tab/inspector detail row exposes secondary-click `.contextMenu` actions.
  - **Multitasking, Store Resolution, External Displays, Accessibility & Performance:** iPhone does **not** use the multi-tab `MacSessionTabStore` pool (`usesSessionTabPool == false` in `RootShellView`, always binding the single non-pooled `fallback*Store` instances and never calling `openPreview`, keeping pre-PA-445 iPhone behavior untouched). On iPad (both wide and compact), `RootShellView` and `IPadWideShellView` resolve the per-target pooled store (`resolveChatStore`, `resolveTerminalStore`, `resolveNotesStore`, `resolveAnnotationsStore`, `resolveDocWorkspacesStore`) **before** the first render, and detail views (`NativeChatView`, `MacNativeChatView`, `NativeTerminalView`, `NativeNotesBrowserView`, `NativeDocWorkspacesView`) key their open/attach lifecycle on store identity (`ObjectIdentifier`) alongside profile and target so first-open chats and Chat A→B→A switches always load transcripts and enable Send without races. On iPad, Split View / Slide Over / Stage Manager transitions between compact (`NativeHomeView` / `NativeChatView`) and wide (`IPadWideShellView` / `MacNativeChatView`) sync `FastPathRouter.selectedTarget` into `MacSessionTabStore` and retain connected pooled chat streams (`shouldKeepChatStreamOnDisappear` + `resumeOrOpen`), unsent drafts, in-RAM scroll memory, and pooled terminal scrollback (`shouldKeepConnectionOnDisappear`) without interrupting running turns (transient view-local popovers/sheets reset on layout-class change). Centers share-sheet popovers via `ExternalDisplayLayout.centeredPopoverAnchor` for 13-inch iPad and external displays. Sets explicit VoiceOver sort priority (sidebar before detail when docked; detail hidden behind portrait overlay scrim), adds `.isHeader` traits and vertical AX Dynamic Type stacking in `IPadWorkspaceInspectorInfoView`, uses flexible `minHeight` on toolbars/tabs/popovers for AX5 text sizes, and strengthens `PocketGlassSurfaceModifier` under Increase Contrast + Reduce Transparency. Moves `MacNativeChatView` scroll-geometry / header-height caches out of `@State` (coalescing streaming bottom scroll on touch) and filters `MacSessionTabStore` observations through `MacTabChatChromeSignature` and `MacTabTerminalChromeSignature` — covering every Info-tab, toolbar, and Mac-menu property (`docWorkspaces`, `attachedDocWorkspaceFileCount`, `geminiLiveStatus`, full `backgroundTasks`, full `touchedFiles`, full `availableModes`/`availableModels`, `sessionStatusBadge`, `connectionBadgeState`, inspector busy flags, `turnChangedFilesByFooterID`, and terminal `cols`/`rows`/`isSessionAlive`/`exitCode`/`exitSignal`/`adopted`/`takeOverAdoptedSize`) while excluding high-frequency `streamTick`, `draftText`, `timeline` text deltas, and terminal `bufferRevision` so long streaming chats and 10 open tabs stay smooth without stale Info tabs or stale Mac `"Text Size (cols×rows)"` menus.
  - **On by Default on iPad Only (`FastPathRouter.defaultFastPathEnabled(isPad:)`):** **Native Fast-Path Home & Chat** defaults to **ON** on iPad when `UserDefaults.object(forKey: FastPathRouter.enabledPreferenceKey) == nil` and stays **OFF** by default on iPhone (and macOS). Existing iPads where the user explicitly turned the switch off keep `false` across relaunches; **Native PTY Terminal** (`isNativeTerminalEnabled`, default `true` when unset) follows the Fast-Path switch via `shouldUseNativeTerminal`. First-time sign-in routes HTTP `401` (including via `nativeHomeStore.requiresWebLogin`) directly to full-screen `WebShellView` login and returns automatically to the native layout once authenticated, with Full Web always one tap away.
  - **Automated Wide iPad QA (`scripts/x86sim-qa.mjs check-ipad-wide`):** Adds `check-ipad-wide` (plus `--self-test`) verifying zero overlapping or clipped controls, status-bar clearance, ≥ 44×44 pt touch targets, and sidebar/inspector docking across both portrait and landscape orientations.
- **Automatic `ServerKind` self-healing across iOS, iPadOS, and macOS (PA-448, `ServerStore.swift`, `NativeFleetClient.swift`, `PocketWebViewController.swift`, `RootShellView.swift`, `ServerOnboardingView.swift`, `NativeHomeView.swift`, `IPadWideShellView.swift`, `MacShellWindowView.swift`, `MacAppState.swift`, `MacNativeHomeView.swift`, `MacPreferencesView.swift`):**
  - `ServerKindReconciliationPolicy` + `ServerStore.reconcileKindFromNavState` (Foundation-only in `PocketAgentCore`) persist `.hub` whenever an authenticated, origin-matching `syncNavState` reports `isHub == true`, and promote `.unknown -> .standalone` on non-empty `isHub == false` payloads (ignoring unauthenticated frames, origin mismatches, and `NavStateSyncPayload.empty` logout resets, and never downgrading a known `.hub`). Wired from `PocketWebViewController` (`onNavStateSynced` tracking `isWebAuthenticated` and resetting on `load(profile:)` / `teardown()`) through `WebShellView` into `RootShellView`, and in `MacShellWindowView`'s `syncNavState` bridge handler.
  - `NativeFleetClient.fetchHomeSnapshot` performs an authenticated, `OriginGuard`-checked `GET /api/hub/hosts` probe (refusing cross-origin redirects) whenever `profile.kind == .unknown`: a valid 200 `{ hosts: [...] }` payload upgrades the fetch to Hub mode (including sibling-host pending-approval scanning) and invokes `onDetectedServerKind(profile.id, .hub)` to persist `.hub` in `ServerStore` and sync `SharedContainerCoordinator`; HTTP `404` persists `.standalone`; `401`, cross-origin redirects, and malformed responses never misclassify the server.
  - Lightweight non-blocking background `HealthProbeClient` reconciliation runs in `RootShellView` (`.task(id: unknownKindProbeTaskID)` + network recovery) and `MacAppState.refreshAll()` whenever an unlocked active profile has `kind == .unknown` (including servers saved without pressing **Test Connection**, macOS quick-add paths, origin-changing edits, and legacy `.unknown` profiles). `NativeHomeView`, `IPadWideShellView`, and `MacNativeHomeView` react to `profile.kind` promotions and `selectedHostID` switches by refreshing hosts, usage rings, and document workspaces immediately, and `NativeHomeView` shows the Hub host switcher whenever `profile.kind == .hub && !homeStore.hosts.isEmpty`.
- **Persisted per-vault Native Notes tree state & last-opened note (`PA-455`, `NativeNotesTreePreferences.swift`, `NativeNotesClient.swift`, `NativeNotesBrowserView.swift`, `IPadWideShellView.swift`, `MacNotesBrowserView.swift`, `MacAppState.swift`, `PocketWebViewController.swift`, `RootShellView.swift`, `ICloudProfileSyncManager.swift`, `ServerOnboardingView.swift`):**
  - Removed unconditional `autoExpandTopFolders()` (`treeNodes.prefix(4)`) from both iOS/iPadOS `NativeNotesBrowserView` and macOS `MacNotesBrowserView` (including macOS manual Refresh handlers). Brand-new vaults start with all folders collapsed — never force-opening `artifacts/` or other top-level folders — and expand only ancestor folders of an explicitly opened, user-selected, or restored note (`NativeNotesTreePathHelper.ancestorFolders(of:)`).
  - Added Foundation-only `NativeNotesTreePreferences` in `PocketAgentCore` (shared across iOS, iPadOS, and macOS via app-private `UserDefaults` — never App Group or iCloud KVS) scoped strictly by `(serverID, hostID, vaultID)` with a 64-vault bounded LRU cap (`NativeNotesTreePreferencesLimits.defaultMaxVaults`). Persists `expandedFolderPaths` (sanitized via `NativeNotesPathPolicy`), `lastOpenedNotePath`, and `showsTreeSidebar`, plus pure folder/note rename & delete path remapping helpers (`remapPathsForRename`, `removePathsUnderDeleted`) and `NativeNotesInitialNoteResolver` (reopening `lastOpenedNotePath` when `initialNotePath` is unspecified and the note still exists in the loaded tree, pruning stale last-opened paths only when an online, non-truncated, error-free tree confirms deletion).
  - Wired `expandAncestors(of:)` and ≥ 44 pt tree row targets in `NativeNotesBrowserView`, and wired `isManagedByTabPool`, `initialScrollState`, `onActiveNotePathChanged`, and `onShowsSidebarChanged` in `IPadWideShellView` back into `MacSessionTabStore` (`MacTabScrollState`).
  - **Security & privacy invariants:** `NativeNotesTreePreferences` fails closed under App Lock (`load` returns `.empty` and mutations no-op while `isLocked == true`; browser views wipe transient folder/selection state immediately on lock). Per-server persisted tree & last-note metadata is wiped immediately on logout (`PocketWebViewController`, `RootShellView`, `MacAppState`), server deletion (`ServerProfileLifecycleCleanup`, `MacAppState`), and URL/origin edits (`ServerProfileLifecycleCleanup`, `ServerOnboardingView`, `RootShellView`, `MacAppState`), with `wipeAll()` on full sign-out or when the final server profile is removed.
- **Native Notes `SharedNotes/` Extraction, File/Folder CRUD, Pin/Star, Trash, Uploads & Vault SSE Live Reload (`PA-456`, `Sources/PocketAgentUI/SharedNotes/`, `NativeNotesLifecycleAndSSE.swift`, `NativeNotesClient.swift`, `NativeNoteEditorStore.swift`, `NativeNotesBrowserView.swift`, `NativeNoteEditorView.swift`, `MacNotesBrowserView.swift`, `MacNoteEditorView.swift`, `project.yml`):**
  - **Shared Cross-Platform Notes Module (`Sources/PocketAgentUI/SharedNotes/`):** Extracted shared SwiftUI Notes components compiled by both `PocketAgentUI` (iOS/iPadOS) and `PocketAgentMac` / `PocketAgentMacPaid` (via `project.yml`), mirroring `SharedChat/`: `NotesPlatformBridge.swift`, `NotesPlatformSupport+iOS.swift` (≥ 44 pt touch targets, `PocketTheme`, `UIPasteboard`, haptics), `NotesPlatformSupport+macOS.swift` (`NSColor`, `NSPasteboard`), `SharedNoteMarkdownView.swift` (unified cross-platform Markdown renderer), `SharedNotesTreeChrome.swift` (search, tree rows, empty state), `SharedNotesSheets.swift` (`SharedNotesModalContainer`, `SharedNoteConflictComparisonSheet`, `SharedNotesInspectorMetadataView`), `SharedNotesCRUDSheets.swift` (filter/CRUD action bar, 1-tap undo toast, remote-update banner, folder/file context menus, Create Note/Folder sheet, Rename/Move sheet with wikilink-rewrite preview, Vault Trash sheet), and `SharedNotesAttachmentSupport.swift` (RAM-only file/drop loader, zero-temp-file `SharedNotesIOSCameraPicker`, `SharedNotesMacAttachmentPanel`).
  - **File/Folder Lifecycle CRUD, Pin/Star, Trash & Attachment Upload (`NativeNotesLifecycleAndSSE.swift`, `NativeNoteEditorStore.swift`):** Implemented authenticated standalone + Hub-proxied (`/h/<hostId>`) clients and store mutations with client-side `NativeNotesPathPolicy` validation (strictly refusing `..`, `.obsidian`, `.git`, `.worktrees`, `.annotations`, `.pocketagent-notes`, absolute paths, and moving a folder into itself): Create Note (`POST /api/notes/vaults/:id/note`), Create Folder (`POST /api/doc-workspaces/:id/files/mkdir`), Rename/Move with wikilink-rewrite preview (`POST .../rename/preview` -> confirmation -> `POST .../rename`) + 1-tap Undo toast (`POST .../changes/:id/undo` with conflict-retry prompt) remapping `NativeNotesTreePreferences`, Soft-delete to Trash (`DELETE /api/doc-workspaces/:id/files`) pruning persisted tree state + Vault Trash sheet (`GET .../trash`, Restore `POST .../trash/restore` with 409 overwrite guard, Purge `DELETE .../trash/:versionId`, Empty `DELETE .../trash`), Pin & Star toggles (`POST .../pin`, `POST .../star`) + virtual `All` / `Starred` / `Pinned` browser filter, and RAM-bounded (≤ 20 MiB) attachment upload (`POST .../attachments`) from Files, Photos, Camera, or drag-and-drop inserting `![[filename]]` at cursor via `NativeMarkdownEditorFormatter.insertAttachmentEmbed`.
  - **Vault SSE Live Reload (`GET [/h/<hostId>]/api/notes/vaults/:id/events`):** Pure Foundation `NativeVaultSSEParser` + authenticated `OriginGuard` / `SameOriginRedirectDelegate` streaming subscription on `NativeNotesBrowserStore` (`sseTransport = NativeChatClient.defaultStreamingTransport()`) with exponential-backoff reconnect (`1s / 2s / 5s / 10s`) and network-recovery reconnect (`NetworkPathObserver` / `MacNetworkPathObserver`). Tracks per-vault `(serverID, hostID, vaultID)` prior connection state strictly in memory (`sseConnectedVaultKeys`, wiped on `clearAll()` / App Lock / logout / server switch / server delete / 401): the first connect per vault skips spurious resync, while any re-subscribe after backgrounding, sleep/wake, hide/unhide, offline gaps, or stream drops silently refreshes the vault tree (preserving persisted expand/collapse state and selection), reloads a clean open note in place without toggling `isLoadingNote` (preserving scroll position and syncing clean Quick Editor state via `syncCleanExternalUpdate`), and checks dirty open notes to surface the non-destructive `"Updated remotely — Reload / Compare"` banner + comparison sheet when changed remotely without clobbering the draft. Skips self-save version echoes, disconnects SSE immediately on vault close, view disappear, backgrounding (`scenePhase != .active` on iOS; `NSApplication.didHideNotification` / `NSWorkspace.willSleepNotification` on macOS, restarting on `NSApplication.didUnhideNotification` and `NSWorkspace.didWakeNotification` when unlocked and online), App Lock, logout, server switch, active URL edit, and server deletion.
- **Native Notes Backlinks Panel, Tags Tree, 1-Tap Daily Note, Vault Quick Switcher & Git Sync (`PA-458`, `NativeNotesPKMAndSync.swift`, `NativeNotesClient.swift`, `NativeNotesLifecycleAndSSE.swift`, `MacNotesPolicy.swift`, `Sources/PocketAgentUI/SharedNotes/SharedNotes{BacklinksPanel,TagsTreeView,QuickSwitcherSheet,GitSyncPill}.swift`, `SharedNoteMarkdownView.swift`, `NativeNoteReaderView.swift`, `NativeNotesBrowserView.swift`, `RootShellView.swift`, `MacApp/Notes/*`, `MacAppState.swift`, `PocketAgentMacApp.swift`, `MacShellWindowView.swift`):**
  - **Core PKM & Git Sync (`NativeNotesPKMAndSync.swift`, `NativeNotesClient.swift`, `NativeNotesLifecycleAndSSE.swift`):** Added Foundation-only models, standalone & Hub-proxied (`/h/<hostId>`) authenticated request builders and `NativeNotesClient` / `NativeNotesBrowserStore` operations against existing endpoints (`GET .../backlinks`, `GET .../links`, `GET .../tags[?tag=...]`, `GET .../index/notes`, `POST .../calendar/periodic-note`, `GET/POST .../sync`, `PATCH .../vaults/:id` `{"syncPaused":...}`, `GET .../sync/conflicts`), `ParsedNativeMarkdownDocument.blockLineRanges` / `blockIndex(forLine:)` for scroll-to-match, `NativeTagTreeBuilder` (nested `#area/subtopic` hierarchy with count/A–Z sorting and parent-preserving filtering), `NativeNotesFuzzyMatcher` (matching web `fuzzy-match.ts` across titles, aliases, and vault paths with recent notes first), `NativeDailyNoteDateFormatter` / `NativeDailyNoteRoutingPolicy` (native Fast-Path routing for `pocketagent://daily-note` and `#/notes/<id>?date=today`), and `NativeVaultSyncFormatter` plus full `NativeVaultSyncStatus` decoding on Vault SSE `sync_status` events.
  - **Shared Cross-Platform UI (`SharedNotes/` + iOS/iPadOS & macOS wiring):** Added collapsible Backlinks panel (docked right on wide iPad/macOS, sheet on compact iPhone, `⌘⇧B`) with linked mentions, unlinked mentions, outgoing links count, and tap-to-open + scroll-to-line highlight; segmented `Files | Tags` sidebar switcher with nested tags tree, note counts, and inline `#tag` jump straight to that tag filter; persistent 1-tap `Today` Daily Note toolbar action (`⌘J`) + native `pocketagent://daily-note` interception in `RootShellView` / `MacAppState` when Fast-Path Notes is active; `⌘O` Vault Quick Switcher modal with Up/Down/Enter/Esc keyboard navigation; and compact Git Sync status pill + control sheet (branch, ahead/behind/clean/paused/conflict state, last sync time, 1-tap Sync Now, Pause/Resume toggle, and Full Web conflict resolver handoff).
  - **Security & privacy invariants:** All backlinks, local links, tags, index notes, recent paths, pending daily-note triggers, and git sync status/conflict data stay strictly memory-only, hide under App Lock, and wipe completely on App Lock, logout, server switch, active URL edit, and server delete. All iOS controls maintain ≥ 44 pt touch targets with no hover-only actions. (Note: macOS targets share `SharedNotes/` and are guarded/audited clean of UIKit symbols; Xcode/macOS compilation runs on Apple hardware.)
- **Native Notes Rich Native Reader: Inline Vault Images, Nested Note Embeds, Offline Mermaid/KaTeX, Outline/TOC, In-Note Find & Back/Forward History (`PA-457`, `NativeNotesRichReader.swift`, `NativeNotesClient.swift`, `NativeNotesLifecycleAndSSE.swift`, `NativeChatRichContent.swift`, `Sources/PocketAgentUI/SharedNotes/{SharedNotesVaultImageAndEmbedView,SharedNotesOutlinePanel,SharedNotesFindBar,SharedNotesBreadcrumbBar,SharedNoteMarkdownView}.swift`, `SharedChat/MacSandboxedRichRenderer.swift`, `NativeNoteReaderView.swift`, `NativeNoteEditorView.swift`, `NativeNotesBrowserView.swift`, `MacApp/Notes/*`, `MacAppState.swift`, `MacShellWindowView.swift`, `PocketAgentMacApp.swift`):**
  - **Core Models & Exact Line Preservation (`NativeNotesRichReader.swift`, `NativeNotesClient.swift`, `NativeNotesLifecycleAndSSE.swift`):** Added Foundation-only `NativeVaultImageResolver` resolving Obsidian `![[image.png]]`, `![[image.png|width]]`, and relative `![alt](path)` embeds to `GET [/h/<hostId>]/api/doc-workspaces/:id/files/download?path=...&inline=1` (validated by `OriginGuard` and `NativeNotesPathPolicy`, refusing `..` traversal and `.obsidian/` / `.git/` paths, and resolving remote `http(s)` images strictly as quiet clickable links that never auto-fetch), `NativeNoteEmbedResolver` for nested Markdown embeds `![[Other Note]]` / `![[Other Note#Heading]]` with bounded depth `<= 3`, cycle detection, and heading-section extraction, `NativeNoteScrollIDNamespace` keeping parent depth-0 `ScrollViewReader` block/heading IDs (`note-block-N`, `headingID`/`anchorSlug`) unchanged while strictly namespacing nested embed IDs (`note-embed:...`) by hierarchical path/heading/depth/slot so Find, Outline, anchor, and Backlink jumps always target the parent note, `NativeNoteRichDocumentParser` preserving exact 1-based source line numbers across frontmatter, Mermaid, and display math blocks (for live checklist toggling, Backlinks jumps, Outline scrolling, and Find), `NativeNoteOutlineExtractor` (ATX + Setext H1–H6 headings skipping frontmatter & code fences with hierarchy and collapse helpers), `NativeNoteFindEngine` (case-insensitive non-overlapping matching for Read & Edit modes with wrap-around navigation and `3 / 12` formatting), and `NativeNoteNavHistory` + `NativeNotePathBreadcrumbBuilder` upgrading `NativeNotesBrowserStore` to full Back/Forward navigation with rename remapping, delete pruning, and cycle-safe memory-only embed prefetching (`loadEmbeddedNotes`, automatically retrying failed embeds when connectivity returns).
  - **Shared Cross-Platform UI (`SharedNotes/` + iOS/iPadOS & macOS wiring):** Upgraded `SharedNoteMarkdownView` to render inline vault images via RAM-only `MacChatImageCache.shared` (with Quick Look inspection on tap), nested note embeds recursively with clickable headers to open target notes/headings, offline sandboxed Mermaid diagrams & display/inline KaTeX math via `MacSandboxedRichRenderer.shared` (adding PNG snapshot + Quick Look tap-to-zoom on `MacMathBlockCardView`, Copy source, light/dark support, and source fallback), and shared `CodeReaderSyntaxHighlighter` code cards (parity across iOS, iPadOS, and macOS). Added collapsible Outline/TOC panel (`SharedNotesOutlinePanel`, `⌘⇧O`, docked right on wide iPad/macOS, sheet on compact iPhone), in-note Find bar (`SharedNotesFindBar`, `⌘F`, `⌘G`/`⌘⇧G`, `Esc`) with case-insensitive yellow/orange highlighting and smooth scroll-to-match in both Read mode and CJK/IME-safe Edit mode (`SyntaxTintedMarkdownTextView` on iOS and `MacMarkdownNSTextView` on macOS, plus rich Live Preview), and `SharedNotesBreadcrumbBar` (`⌘[` Back / `⌘]` Forward + clickable `Vault › Folder › Note` breadcrumbs revealing the folder tree).
  - **Security & privacy invariants:** Reusing `MacChatImageCache.shared`, `MacSandboxedRichRenderer.shared`, and `ChatPlatformQuickLook` ensures all decoded vault images, rendered diagram/math bitmaps, and temporary preview files stay strictly memory-only (or transient preview-scoped) and wipe on App Lock, logout, server switch, URL edit, and server delete alongside `NativeNotesBrowserStore`'s `navHistory`, `embeddedNoteContents`, and transient Find state. All iOS interactive controls maintain ≥ 44 pt touch targets with zero hover-only actions. (macOS targets share `SharedNotes/` via `project.yml` and are platform-guarded + diff-audited; Xcode/`test-macos.sh` builds run on Apple hardware.)
- **Native Notes Tier 2: Inline Highlights, Fast AI Translate, Direct iPad PDF+Ink, Knowledge Studio, Split Preview, Version History, Autosave, Vault Settings & Embedded Vault Chat (`PA-459`, `NativeNotesTier2.swift`, `NativeNotesTier2Stores.swift`, `NativeNoteEditorStore.swift`, `NativeChatStore.swift`, `NativeNotesClient.swift`, `AppLockPolicy.swift`, `Sources/PocketAgentUI/SharedNotes/{SharedNoteMarkdownView,SharedNotesAnnotationInspectPopover,SharedNotesTranslateSheet,SharedNotesKnowledgeViews,SharedNotesVersionHistorySheet,SharedNotesVaultSettingsSheet,SharedNotesVaultChatDrawer}.swift`, `NativeNoteReaderView.swift`, `NativeNoteEditorView.swift`, `NativeNotesBrowserView.swift`, `RootShellView.swift`, `MacApp/Notes/{MacNoteReaderView,MacNoteEditorView,MacNotesBrowserView}.swift`):**
  - **Core Models & Strictly Memory-Only Stores (`NativeNotesTier2.swift`, `NativeNotesTier2Stores.swift`, `NativeNoteEditorStore.swift`, `NativeChatStore.swift`):** Added Foundation-only `NativeNoteInlineAnnotationMatcher` (context-aware prefix/suffix disambiguation and non-overlapping spans for inline personal Highlight/Remark/Callout highlights), `NativeTranslateCatalog` (14 server target languages) + `NativeNoteTranslateParser` (SSE JSON + `SOURCE_LANG:` header parser + markdown surrounding-context extractor), `NativeDirectPdfCompanionResolver` + `NativeDirectPdfInkNotebookCodec` + `NativeDirectPdfHighlightCodec` (verified standalone `.pdf` companion `.ink.md` resolution/creation with 409 manifest checks, `baseVersion`-carried page saves with 1× 409 merge-retry, `stickers`/`textBoxes`/tombstone preservation, `state == "invalid"` refusal, and `.annotations/` `pdf-page:<N>` highlight persistence), `NativeVaultChatDisclosureHelper`, Knowledge Studio models (`GET .../learning/status`, `PATCH .../learning/mastery` with `baseVersion` 409 conflict surfacing, `GET .../health`), File Version History models + `NativePreloadedVersionDiffService: DiffViewerService` (`GET .../doc-workspaces/:id/files/versions`, `versions/compare`, `versions/:id/restore`), Vault Settings & Knowledge config models + `NativeVaultKnowledgeFolderValidator` (`GET/PATCH .../vaults/:id`, `GET/PATCH .../config`, `POST .../retry-index`, `POST .../rescan`), Embedded Vault Chat models + `NativeNotePromptContextFormatter` (`GET .../chats`, `POST /api/planner/chats`), opt-in debounced autosave on `NativeNoteEditorStore` (default OFF; drops the debounce task handle before entering `save(profile:)` so `performSave` never cancels its own autosave, resets `isSaving` in `defer`, and cancels on 409 conflict, manual save, lock, logout, server switch, or edit exit — never silently overwrites), and `NativeChatStore.activeNotePromptContext` (cleared on lock/logout/switch).
  - **Shared Cross-Platform UI (`SharedNotes/` + iOS/iPadOS & macOS wiring):**
    - *Inline Highlights + Tap-to-Inspect*: `SharedNoteMarkdownView` paints personal Highlight/Remark/Callout highlights inline via `AttributedString` + clickable `pocketagent-note-ann://` links and renders inline `callout` cards below matching prose; tapping opens `SharedNotesAnnotationInspectPopover` (View/Edit/Delete/Translate/Ask Vault AI, keeping `.invalid` sidecars strictly read-only).
    - *Fast AI Translate (`POST .../translate` SSE)*: Reader selection / toolbar action and Quick Editor selection chip open `SharedNotesTranslateSheet` streaming across all 14 target languages with Copy, Retry, and **Save as Remark** via `NativeAnnotationsStore` (`baseVersion` + `.invalid` read-only safe).
    - *Direct iPad `.pdf` & PDF-Backed `.ink.md` Launch*: Tapping a `.pdf` or PDF-backed `.ink.md` in `NativeNotesBrowserView` on iPad opens 120 Hz `NativePdfInkView` directly via `NativePdfInkPresenter` without bouncing through WebView (while preserving macOS Quick Look / WebView fallback). Standalone `.pdf` notes resolve or create a verified companion `.ink.md` (loading existing ink when present), persist strokes with `baseVersion` + 409 merge-retry + non-stroke extras preservation, and save Apple Pencil Pro **Highlight → Annotate** to `.annotations/` sidecars. Any failed/conflicted pages or highlight actions are retained per `(serverID, hostID, vaultID, pdfPath, notebookPath)` in the window-lived, strictly memory-only `NativePendingPdfInkSessionStore` owned by `MacSessionTabStore.pendingPdfInkStore` (injected into `IPadWideShellView`, `NativeHomeView`, and `RootShellView`'s Global Search sheet): saves serialize through a FIFO queue per PDF target scope (with reference-counted saving state, `waitForIdle` before reopen, and idempotent highlight fingerprints), every retained page carries a monotonic `editSequence` merged strictly in edit order (superseding only when the canvas was seeded from that exact `editSequence`, otherwise merging additively by stroke ID so unseeded edits or older unresolved standalone sessions never discard newer ink), standalone launches remember their verified companion so transient lookup failures still recover and seed the right companion without crossing into unrelated notebooks, and both the **Retry Save / Reopen PDF / Discard** banner and in-flight failures survive `NativeNotesBrowserView` destruction/recreation on tab switches.
    - *Knowledge Studio & Vault Health*: `SharedNotesLessonHeaderStrip` renders prerequisites (clickable), mastery badge, and 1-tap `L1`–`L4` picker with 409 conflict banner; `SharedNotesVaultHealthSheet` surfaces broken wikilinks, orphans, stale notes, and uningested `raw/` sources with 1-tap file navigation.
    - *Quick Editor Polish*: Optional side-by-side Split Preview on wide iPad (`>= 720 pt`; macOS already uses `HSplitView`), opt-in Debounced Autosave toggle (default OFF), `SharedNotesVersionHistorySheet` reusing `NativeDiffViewerView` (iOS) / `MacNativeDiffViewerView` (macOS) with explicit Restore confirmation (plus an unsaved-draft warning and explicit **Discard Draft & Restore** gate when `editorStore.hasUnsavedChanges` is true so unsaved Quick Edit drafts are never silently overwritten), and `SharedNotesVaultSettingsSheet` covering General, Embeddings (explicit confirmation), Sync, and Knowledge config with the `Auto-approve` toggle permanently badged in **orange**, never silently enabled, and gated by explicit confirmation.
    - *Embedded Vault AI Chat Drawer*: `SharedNotesVaultChatDrawer` reuses `SharedChat/` (`MacNativeChatView`) as a collapsible trailing side-panel on wide iPad/macOS or sheet on compact widths, renders the always-visible standing notice strip (`MacToolbarAttentionButton` + `NativeVaultChatDisclosureHelper` surfacing Auto-approve, Edits auto-approved, Desktop control, and Provider notices), attaches **visible, dismissible** current-note and selected-passage context chips (never hidden), and shows per-turn changed files with 1-tap navigation.
  - **Security & privacy invariants:** All Tier 2 stores (`NativeNotesTier2Store`, window-lived `MacSessionTabStore.pendingPdfInkStore`, `NativeNoteTranslateStore`, embedded `NativeChatStore`), autosave timers, version diffs, settings cache, and staged PDF files wipe immediately on App Lock, logout, server switch, URL edit, and server delete (`MacSessionTabStore` security wipes increment `pendingPdfInkStore.securityGeneration` so stale in-flight failures cannot resurrect wiped strokes; `RootShellView.wipeSharedChatCaches` posts `.pocketAgentNativeNotesSecurityWipe` and invokes `NativePdfInkPresenter.removeAllStagedFiles()`). Never auto-approves; all iOS controls maintain ≥ 44 pt touch targets with zero hover-only actions. (macOS targets share `SharedNotes/` and `MacApp/Notes/` with `#if os(macOS)` guards; audited statically for API parity and zero UIKit leaks — macOS Xcode/`test-macos.sh` builds run on Apple hardware.)
- **iPhone & Compact iPad Native Chat Parity via `SharedChat/` & Legacy `NativeChatView` Retirement (`PA-449`, `IOSSharedChatHostView.swift`, `SharedChat/`, `NativeHomeView.swift`, `RootShellView.swift`, `NativeWorkspaceSplitView.swift`, `WorkspaceSplitLayout.swift`, `NativeChatStore.swift`, `NativeChatTranscriptLayout.swift`):**
  - **Unified Host & Legacy Retirement (`IOSSharedChatHostView.swift`):** Generalized `IPadSharedChatHostView` into `IOSSharedChatHostView` and routed iPhone (`NativeHomeView`), compact iPad, wide iPad (`IPadWideShellView`), and the Global Search sheet (`RootShellView`) to the shared `SharedChat/` (`MacNativeChatView`) implementation, retiring legacy `NativeChatView.swift` (~2,293 LOC) and `IPad/IPadSharedChatHostView.swift`. Every PA-430–PA-441/PA-444 capability (calm turn layout, grouped tool calls, Copy buttons, fail-closed neutral approval cards, inline `AskUserQuestion` form, priority composer status line, floating Latest pill, model/effort/thinking selector, `/` slash commands, `@` file mentions, RAM-cached inline images + Quick Look, per-turn changed files + Pocket Agent turn undo, `page_delta`, compaction/command-output/suggestions, Copy/Export Markdown, and offline sandboxed Mermaid & KaTeX) now runs on iPhone and compact iPad from a single codebase shared with wide iPad and macOS.
  - **Compact Sticky Pinned Prompts & Touch Ergonomics (`MacNativeChatView.swift`, `ChatPlatformSupport+{iOS,macOS}.swift`):** Upgraded `ChatPlatformWindowHeightReader` to report full viewport `CGSize` and exposed `ChatPlatformCapabilities.isPhone` (`UIDevice.current.userInterfaceIdiom == .phone` on iOS, `false` on macOS) so `NativeChatStickyPromptLayout.effectiveStickyWindow(...)` enforces Core's phone cap (1–2 slots) and landscape `< 600 pt` suppression while keeping 3 slots on wide iPad and macOS. Added `.chatPlatformScrollDismissesKeyboardInteractively()` (`.scrollDismissesKeyboard(.interactively)` on iOS, no-op on macOS) on the transcript `ScrollView`.
  - **Compact Floating Composer & Adaptive Sheets (`NativeChatCompactComposerPolicy`, `MacChatComposerControls.swift`, `MacChatHeaderChrome.swift`, `MacChatTurnExtrasViews.swift`):** Synced `EnvironmentValues.chatIsCompactWidth` from `horizontalSizeClass == .compact` on iOS (`false` on regular iPad and macOS). On compact portrait widths (375–402 pt), `NativeChatCompactComposerPolicy.resolveLayout(...)` separates Approval Mode + Model/Effort into a quiet secondary chip row above the ≥ 44×44 pt `+` / Dictate / Send-Stop action bar (stacking chips vertically at Accessibility Dynamic Type or narrow widths so orange `Auto-approve` / `Edits auto-approved` warnings never truncate), while compact landscape widths (~700+ pt) collapse back into a single 5-control row to maximize vertical reading room. Replaced fixed 310–340 pt / 500×420 popovers/sheets with `chatPlatformPopoverOrCompactSheet` (`.sheet` with `.presentationDetents([.medium, .large])` and `.presentationDragIndicator(.visible)` when compact on iOS; native `.popover` on regular iPad and macOS) and capped `/` and `@` picker heights dynamically via `NativeChatCompactComposerPolicy.maxPickerHeight(...)`.
  - **Compact Top Toolbar, Always-Visible Standing Notices & iPhone Inspector `.info` Tab (`IOSSharedChatHostView.swift`, `NativeWorkspaceSplitView.swift`, `WorkspaceSplitLayout.swift`):** When `showsCompactNavigationChrome == true`, wraps `MacNativeChatView` in a compact navigation bar (App-Lock-redacted title, live dot, host color badge, Diff/Inspector button, `...` More menu for Info/Diff/Files/Artifacts/Shared Browser/Parent Chat/Copy & Export Markdown/Summarize/QR/Full Web/Stop) plus an always-visible `compactStandingNoticeStrip` driven by `MacToolbarModel.buildAttentionItems` observing `AudioSessionManager.shared` and `LongFormAudioRecorder.shared` (so desktop control, provider notices, live mic, and active/paused meeting recording remain visible on every visit even when `nativeChromeOverlays` are hidden during Fast-Path). Removed the `.iphone` exclusion in `WorkspaceSplitPreferencesStore.loadTab(for:)` and added `hasInfo: Bool` to `WorkspaceSplitLayoutCalculator.availableTabs(...)` so iPhone's modal `NativeWorkspaceSplitView` sheet exposes and defaults to the `.info` tab (`IPadWorkspaceInspectorInfoView`) alongside `Changes`, `Files`, `Terminal`, and `Artifacts` with ≥ 44×44 pt touch targets.
  - **Single-Store In-Place Resume, Haptics, Per-Tool On-Device Summaries & Memory Wipes (`NativeChatStore.swift`, `OnDeviceSummaryPolicy.swift`, `IOSSharedChatHostView.swift`, `MacNativeChatView.swift`, `NativeHomeView.swift`, `RootShellView.swift`):** Kept `usesSessionTabPool == false` on iPhone while enabling all SharedChat opt-ins via `setMacNativeChatOptIns(true, preservesStagedAttachmentsInMemory: isManagedByTabPool)` so single-store iPhone and Global Search sheets never leak staged attachments across normal chat switches while pooled iPad/macOS tabs retain per-tab staged attachments in RAM. Wired `onSessionResumed` in `NativeHomeView` (and `RootShellView` for pooled compact iPad and Global Search sheet) to switch `FastPathRouter.selectedTarget` in place without duplicate sessions, clear stale `NativeChatScrollMemory`, hand off initial prompt + uploaded attachment IDs via `queueInitialPromptForLaunch`, and refresh `homeStore`. `IOSSharedChatHostView` wires lock-gated `chatStore.onApprovalHaptic` to `HapticsManager.shared.trigger(...)` and passes an optional per-tool `onSummarizeToolOutput` callback into `MacNativeChatView` (default `nil` so macOS and wide iPad stay unchanged) restoring PA-397's `"Summarize Error Log On Device"` button on expanded error / `>= 240`-char tool outputs when Apple Intelligence summaries are enabled and unlocked. App Lock, logout (`chatStore.requiresWebLogin`), server switch, active server URL edit (`profile.urlString`), server deletion, target switch, view disappear, and dictation cancel wipe transcripts, drafts, `OnDeviceSpeechRecognizer` dictation transcripts/errors (`handleAppLock()` / `cancel()`), `OnDeviceSummaryManager` state, scroll memory, `MacChatImageCache`, `MacSandboxedRichRenderer`, and temporary file exports immediately.
- **Native Prompt Box Inline Autocomplete (`PA-460`, `NativePromptAutocompleteEngine.swift`, `NativePromptAutocompleteController.swift`, `NativeAutocompleteMetrics.swift`, `NativeChatClient.swift`, `NativeChatStore.swift`, `AppLockPolicy.swift`, `Sources/PocketAgentCore/Resources/english-words.txt`, `SharedChat/{ChatPlatformSupport+iOS,ChatPlatformSupport+macOS,MacChatComposerControls,MacNativeChatView}.swift`, `ServerSwitcherView.swift`, `MacApp/{MacPreferencesView,MacAppState}.swift`, `RootShellView.swift`):**
  - **Shared 5-layer engine (`PocketAgentCore`):** Implements web PA-241–PA-247/PA-254 parity across macOS, iPadOS, and iOS: cross-device prompt history (`GET/POST/DELETE [/h/<hostId>]/api/prompt-history`, `code:<cwd>` with `/.worktrees/` rollup and `planner`, human-only writes, seeding `↑`/`↓` recall), frecency ranking, project & transcript vocabulary (`GET /api/prompt-history/vocabulary`, frozen while streaming), 1–3 word n-gram prediction, lazily loaded bundled `english-words.txt` (shared globally via `NativeWordDictionaryCache`, gated by `NativeWordCompletionPreference` — default ON), debounced single-flight `POST /api/complete` + focus warm-up (`warmup: true`) when `autocompleteModelId` is configured in `GET /api/planner/settings`, and batched async `POST /api/autocomplete/metrics` (`desktop` / `tablet` / `phone`).
  - **Unified `SharedChat` composer UX & settings:** Renders pixel-aligned inline ghost text via synchronized mirror `UITextView` (iOS/iPadOS) and `NSTextView` (macOS) without modifying `textStorage`, undo history, or CJK/dead-key IME composition (`markedTextRange != nil` / `hasMarkedText()`). Supports hardware `Tab` (accept all), `Ctrl+→` / `Option+→` (accept next word), empty-box `→` (accept `promptSuggestion`), and `Esc` (dismiss); compact touch completion pill (`MacComposerInlineCompletionBar`: tap, swipe-right, `+ Word`, dismiss) on iOS/iPadOS; searchable recent-prompts popover/sheet (`MacComposerRecentPromptsButton` / `MacRecentPromptsPopover`) with per-entry `DELETE`; and the **English Word Completion** toggle in `ServerSwitcherView` (iOS/iPadOS) and `MacPreferencesView` (macOS).
  - **Privacy & App Lock wipes:** Gated by `AppLockPolicy.allowsPromptAutocompleteNetworkActivity` and `allowsPromptHistoryPickerPresentation`; `NativePromptAutocompleteSharedCache.shared.clearAll()` is invoked in `NativeChatStore.clearAll()`, `RootShellView.wipeSharedChatCaches`, and every `MacAppState` lock/logout/switch/URL-edit/delete path so zero cached prompts, vocabulary, settings, or pending metrics survive security boundaries. (macOS AppKit/SwiftUI views share `SharedChat/` and are `#if os(macOS)`-guarded and audited; Xcode macOS compilation runs on Apple hardware.)
- iOS blocks plain HTTP by default (App Transport Security). `Resources/Info.plist`, `Resources/Info-PaidRelease.plist`,
  and the extension plists set `NSAllowsLocalNetworking = true` (no `NSExceptionDomains`), which per Apple's rules covers
  local/Tailscale IP literals (`100.x`, `fd7a:`, RFC 1918), unqualified hostnames (including MagicDNS short names), and
  `.local` (mDNS) names — not qualified domains like `.ts.net`, `.lan`, `.home`, `.home.arpa`, or `.internal`, which
  require `https://` (or an IP / unqualified name / `.local`).

## What this setup cannot do

- **Release.** Never call `dev_ship` or pass `accept_risk`. Signing, TestFlight and App Store builds are made on
  Apple hardware: Apple licenses Xcode and its SDKs only for Apple computers.
- **Real devices.** xtool's Apple ID sign-in is currently broken (HTTP 503), so device installs do not work. Do not
  retry it in a loop; that can lock the account.
- **Real push delivery, camera and performance.** `sim_push` simulates a notification. Confirm these on a phone.
