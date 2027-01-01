# CLAUDE.md

Guidance for every AI coding assistant in this repository. `AGENTS.md` only points here.

**This file is a short core; the detail lives in `docs/architecture/`.** Before changing a subsystem, read its
doc from the table below (`grep` the big ones for the file, symbol or `PA-nnn` you are touching). Those docs
record rules that are not visible in the code, many of which were bugs first.

**Keep this file small (under ~25 KB): it is loaded into every session.** Document new features, invariants and
demos in the matching `docs/architecture/` file. Add a line here only for a rule that someone working on an
unrelated area could break.

## Commands

```bash
pnpm install            # compiles node-pty and better-sqlite3 from source
pnpm dev                # API on :8787 + Vite on :5173 (use the Vite URL)
pnpm build              # protocol -> server -> web, in that order
pnpm start              # production: one process serves API, WebSocket and the built frontend
pnpm lint               # eslint
pnpm typecheck          # tsc --noEmit across all packages
pnpm test               # vitest run
pnpm protocol           # rebuild packages/protocol + node-kit
pnpm generate-token     # writes POCKETAGENT_AUTH_TOKEN into .env
pnpm version:set 1.2.3  # the repo's semver, in all six package.json files
./test.sh               # CI: install --frozen-lockfile, vitest, lint, typecheck
./build.sh -p           # CI: build every image; publishes only from a release tag
docker/build.sh         # images: thin | claude | all | hub (never a bare `docker build`)
```

- **`packages/protocol` must be built before anything else works.** It is consumed as compiled output. After
  editing protocol types run `pnpm protocol` before trusting a typecheck in `apps/server` or `apps/web`.
- Docker is the deployment mechanism; `git pull && pnpm build` is the dev path. A release is a git tag `1.2.3`
  (no `v`) matching the committed version, and only a tag publishes.
- The container entrypoint never chowns a mounted volume, and nothing in an image build may leave files under
  `/home/pocketagent` that the app user does not own.

### Running a single test

Vitest has three projects, `server`, `hub` and `web`:

```bash
pnpm exec vitest run apps/server/tests/sessions.test.ts     # one file
pnpm exec vitest run --project server                       # one project
pnpm exec vitest run -t 'detaches on request'               # one test by name
```

Server and hub tests spawn real PTYs, tmux servers, SQLite handles and sockets. tmux suites skip without `tmux`.

### Live demos and scratch servers

`pnpm demo:*` scripts cover what unit tests cannot (real Chrome, real agents, a real Hub). See
[live-demos.md](docs/architecture/live-demos.md) for which one covers what, and run the relevant one after a UI
or cross-process change.

- **Never point a demo or scratch server at the real database.** Set `POCKETAGENT_DATA_DIR` to a throwaway
  directory outside every workspace root, and check the data root logged at boot.
- **Kill a scratch server by pid, never by pattern.** `pkill -f dist/server.js` also matches production on this
  machine, and took it down on 2026-09-17. Use `node apps/server/dist/server.js & SRV=$!`, then `kill "$SRV"`.
  Never stop or restart a server you did not start.
- **Rebuild, then restart** before a browser demo: the server caches `index.html` at boot.

### Checking the web UI in real iOS Safari (x86sim)

The browser demos emulate an iPhone viewport in Chrome; they do not run WebKit. When a change
affects phone or tablet layout, touch, the on-screen keyboard, safe areas or PWA behaviour, also check it in
iOS Safari through the `x86sim` MCP tools (when that server is available) before saying it is done:

- Two devices exist; pass one as `phone` on every call: `iphone` (iPhone 17 Pro, 402 pt wide) and
  `ipad` (iPad Air 11-inch, 820 pt portrait / 1180 pt landscape). Start one that is off with
  `sim_start`. They are shared: if another agent is using one, wait or add a separate device
  instead of tapping over that agent's work.
- iPad is a supported target. For layout changes check `iphone`, then `ipad` in **both**
  orientations (`sim_orientation` with `set`: `portrait` or `landscapeLeft`): portrait and landscape fall on opposite sides of the 960px and
  1023px breakpoints. Return it to portrait afterwards.
- The simulator runs on homesrv, not in this container, so `localhost` on the device is the wrong
  machine. Bind the scratch server to `0.0.0.0` and open `http://<container IP>:<port>` with
  `open_url`; `hostname -i` prints the IP, which can change when the container is recreated.
- That URL is plain HTTP and not a secure context, so passkeys, service workers and Web Push need
  an HTTPS origin.
- Read the screen with `snapshot`; use `screenshot` for layout and colour. Say so if you skipped
  this check.

### Native iOS app

The universal iOS/iPadOS shell lives in [apps/ios](apps/ios/README.md) (`com.shifamily.pocketagent`, iOS 17+). It has
**no `package.json`** so `pnpm` workspaces, `pnpm version:set`, `./test.sh`, and Docker builds ignore it. Read
[ios-app.md](docs/architecture/ios-app.md) before any Swift work. The short version:

- Build, run and test with the `x86sim` MCP tools (`dev_build`, `dev_run`, `dev_test`, `xctest_run`, `snapshot`). The
  toolchain is on homesrv; do not look for or install `swift` or `xcodebuild` in this container.
- Dual build sharing `Sources/`: `Package.swift` + `xtool.yml` for `x86sim`, and `project.yml` + `scripts/generate.sh`
  (XcodeGen, `FreeDev` / `PaidRelease`) for Xcode on macOS. Keep `Sources/PocketAgent` (`@main`) minimal; tests link
  against `PocketAgentCore` only.
- `apps/web/src/native-bridge.ts` wraps the origin-scoped `window.__pocketAgentNative` bridge injected at document start
  (strict no-op in regular browsers). Any new native bridge message or notification action must keep the main-frame
  `OriginGuard` check and the never-auto-approve invariant (`.authenticationRequired` + explicit user action).
- Native APNs push (PA-337): `POST /api/push/native/{register,unregister}` (cookie/Hub only, refused on `/mcp` and proxy
  `/h/<id>/api/push/*`) stores tokens in `native_push_devices` and fans out via `PushService.subscribeEvents` / Hub
  `PushNotificationRelay`. APNs alerts carry only generic text and opaque routing metadata (`url`, `hostId`, `sessionId`,
  `approvalId`, `kind`) — never commands, diffs, prompts, or file paths. `.p8` keys are strictly boot-time env vars and
  must never be committed or bundled in images; `FreeDev` stays free of paid entitlements (`aps-environment` lives only
  in `Resources/PocketAgent-PaidRelease.entitlements`).
- Never call `dev_ship` or pass `accept_risk`. Releases and real-device installs are built on Apple hardware via Xcode.
- Share Sheet, widgets, Live Activities & TestFlight (PA-338): `PocketAgentPaid` (scheme/target in `project.yml`,
  `PaidRelease` only) embeds `com.shifamily.pocketagent.share` and `com.shifamily.pocketagent.widgets` sharing App Group
  `group.com.shifamily.pocketagent` and Keychain access group `$(AppIdentifierPrefix)com.shifamily.pocketagent.shared`.
  Never write terminal logs, transcripts, chat titles, or secrets to the App Group; secrets (mirrored session cookies)
  belong strictly in the Keychain access group and are cleared on logout/server delete. Live Activity push-to-update
  uses `POST /api/push/native/live-activity/{register,unregister}` (same cookie/Hub-only auth, generic payloads only);
  lifecycle transitions flow over `PushService.emitLiveActivity` and named `event: live-activity` SSE frames on
  `/api/push/events` (separate from `PushService.subscribeEvents` alerts). `PrivacyInfo.xcprivacy` manifests for the
  app and both extensions are wired only in `project.yml` (not `Package.swift`).
  Use `apps/ios/scripts/archive-testflight.sh` on macOS (`mbp`) only; never commit Team IDs or `.p8` keys.
- Native PDFView + PencilKit 120 Hz annotation layer & Apple Pencil Pro gestures (PA-355, `FreeDev` + `PaidRelease`):
  `NativePdfInk.swift` (Core coordinate transforms across `0°/90°/180°/270°` rotations & zoom scales, PA-336 `NativeInkNormalizer` vector round-trip codec, `PencilProGestureStateMachine`, `PdfInkTempStaging`) + `NativePdfInkView.swift` (`#if canImport(PDFKit) && canImport(PencilKit)`, iPad only, `capabilities.pdfInk`) load same-origin vault PDFs (`OriginGuard` + redirect refusal + `MTLSChallengeHandler`, transient temp dir wiped immediately on close/cancel/lock/logout) into `PDFView` with per-page transparent `PKCanvasView` overlays (`PDFPageOverlayViewProvider`), map Apple Pencil Pro squeeze (`UIPencilInteraction`, iPadOS 17.5+) to **Highlight → Annotate**, **Ask AI about circled region**, **Fast AI Translate**, and **Tool Picker** while preserving hover preview and double-tap eraser, and round-trip strokes non-destructively into `<notebook>.ink/page-NNNN.json` (`InkNotebookView`) and `.annotations/` sidecars via `apps/web/src/notes/native-pdf-ink.ts` (strictly denied while App Lock is active, strict no-op in browsers).
- VisionKit document scanner, on-device CoreSpotlight & iPad shortcut HUD (PA-349, `FreeDev` + `PaidRelease`):
  `openDocumentScanner` (`#if canImport(VisionKit)`) converts scans strictly in memory to bounded PDF/JPEG payloads
  returned over `pocketagent:native-scan-result` (re-checking `OriginGuard`, denied while App Lock active, never
  written to disk). Opt-in on-device CoreSpotlight (`#if canImport(CoreSpotlight)`, off by default in
  `ServerSwitcherView`) indexes **only** non-sensitive titles & opaque hash routes under
  `com.shifamily.pocketagent.server.<serverId>` using opaque SHA-256 item IDs (rejecting payloads with disallowed
  body/secret/transcript/prompt/terminal fields, skipping invalid/oversized/secret-like items per-entry and trimming
  to the 64 KB bridge cap; `syncSpotlightItems` is deferred in bounded in-memory `SpotlightSyncState` while locked or
  disabled and resynced via `OriginGuard`-checked `pocketagent:native-spotlight-resync` once enabled/unlocked; wiped
  immediately and pending buffers cleared on logout, server delete, or toggle off; `CSSearchableItemActionType`
  deferred while locked via `AppLockPolicy`). `HardwareKeyCatalog` / `HardwareKeyRouter` + `PocketAgentMenuCommands`
  expose every shortcut with a non-empty `discoverabilityTitle` across native *PocketAgent*, *Navigation*, *Session*,
  and *Window* menus (all blocked while locked).
- Native haptics, `html.ios-native` frosted glass, View Transitions & smart swipe-back (PA-347, `FreeDev` + `PaidRelease`):
  `HapticsManager` exposes `capabilities.haptics = true` and `haptic(style)` over a closed 7-style enum
  (`light`..`error`, denied while locked via `AppLockPolicy`, no-op in regular browsers). `BridgeScript.js` tags
  `document.documentElement` with `ios-native` (and `ios-native-ipad` on iPad) at `.atDocumentStart` on the allowed
  origin only (never added by `apps/web`); all frosted-glass rules live under `html.ios-native` preserving the
  single-panel non-nested `backdrop-filter` invariant on `.transcript-glass-panel`/`.turn-header.pinned.docked` and
  honoring `prefers-reduced-transparency`/`prefers-reduced-motion`. `useHashRoute` wraps single-column top-level↔detail
  hops with `document.startViewTransition` (`ios-native` only), while `PocketWebViewController` keeps
  `allowsBackForwardNavigationGestures = false` and runs a left-edge `UIScreenEdgePanGestureRecognizer` controlled by
  `setSwipeBackEnabled(enabled)` (denied while locked, strictly disabled on Notes/Ink/xterm terminals/`/code/`).
- Immutable static asset caching, HTTP compression, persistent `URLCache`, asset prefetch & launch crossfade (PA-346,
  `FreeDev` + `PaidRelease`): `packages/node-kit/src/static-caching.ts` wires `@fastify/static` (`cacheControl: false`,
  `setHeaders`: `/assets/*` → `public, max-age=31536000, immutable`; `/fonts/*`, `/excalidraw-assets/*`,
  `/pdfjs-assets/*`, `/icon-packs/*` → `public, max-age=604800`; `/`, `/index.html`, `/sw.js`, `/api/*`, `/h/*`,
  `/code/*` → `no-store`) and `@fastify/compress` (Brotli + Gzip, 1 KB threshold, `globalDecompression: false`,
  explicitly bypassing SSE streams, WebSockets, `/code/*`, `/h/*`, `/mcp`, and already-compressed binaries) on both
  `apps/server` and `apps/hub`. `apps/ios` installs a 16 MB memory / 100 MB disk `URLCache.shared` at launch, warms
  same-origin `/assets/*` and `/fonts/*` via cookie-free `AssetPrefetcher` / `WebCacheManager` (evicted on server
  delete or **Clear Web Cache** in `ServerSwitcherView`), crossfades a generic `LaunchSkeletonView` (never displaying
  session/terminal text while App Lock is active) into `WKWebView` on first paint, and syncs under-page/safe-area
  backgrounds & status bar polarity via `setThemeSurface({ surface, backgroundHex })` (allowed while locked in
  `AppLockPolicy`, strict `#RRGGBB` + key allowlist, `#0b0e13` on single-column `TerminalPage`, no-op in browsers).
- Native SwiftUI glass chrome, Voice HUD & AirPods controls (PA-348, `FreeDev` + `PaidRelease`):
  `NativeChrome.swift` (Foundation-only state machines/validators) + `NativeChromeStore` + `NativeBottomDockView` /
  `ApprovalBannerView` / `VoiceHUDView` / `LiveStatusPillView` layer `.ultraThinMaterial` (and `#available(iOS 26, *)`
  `.glassEffect()`) over top-level views, approvals, active voice sessions, and iPad Notes/Ink Breakout windows via
  origin-scoped, strict-allowlist `syncNavState`, `showApprovalBanner`, `dismissApprovalBanner`, `syncVoiceState`, and
  `pocketagent:native-chrome-action` (only closed enums, counts, opaque IDs, and relative hash routes — never commands,
  diffs, prompts, or file paths; `html.ios-native[data-native-dock='visible']` reserves bottom safe-area clearance only
  while the dock is visible; all overlays hidden and interactive actions denied while App Lock is active, with incoming
  approval banners deferred until unlock and state cleared on logout/server switch; never auto-approves).
  `AudioSessionManager` wires `MPNowPlayingInfoCenter` + `MPRemoteCommandCenter` (`togglePlayPause`/`pause`/`play`/`stop`)
  strictly while a voice lease is held and cleans them up immediately on lease release.
- Instant reconnect, Bonjour discovery, Stage Manager titles, OSC52 toast, keep-awake & terminal pinch zoom (PA-350,
  `FreeDev` + `PaidRelease`): `NetworkPathObserver` (`NWPathMonitor`, 250 ms debounce) dispatches `OriginGuard`-checked
  `pocketagent:network-change` on recovery/interface switches (Wi-Fi↔cellular↔VPN/`utun`, deferred while locked) so
  `ws-client.ts` (`TerminalConnection`/`ConversationWatchConnection`, probing open sockets with `{ type: 'ping' }`) and
  SSE hooks (`useVaultEvents`, `useBrowserContext`, `subscribePlannerChatEvents`) immediately reset backoff and
  reconnect. `BonjourBrowser` (`NWBrowser` for `_pocketagent._tcp`, `NSBonjourServices` +
  `NSLocalNetworkUsageDescription` in both plists) runs strictly while `ServerOnboardingView` is open and pre-fills +
  probes `/health` without auto-connecting (`apps/server` already advertises `_pocketagent._tcp` via opt-in
  `POCKETAGENT_MDNS_ADVERTISE`). `showToast` (denied while locked, OSC52 `"Copied from terminal"` pill + `light`
  haptic, never logging clipboard), `setWindowTitle` (updates per-scene `UIWindowScene.title`/`subtitle`, strictly
  redacted to `"PocketAgent"` while locked and on logout), `KeepAwakeManager` (`setKeepAwake` ref-counted leases +
  `ServerSwitcherView` toggle, app-level backgrounding so iPad multi-window stays independent, idle timer always enabled
  while locked/backgrounded/offline with deferred web leases restored on recovery and cleared on logout/switch/delete),
  and `UIPinchGestureRecognizer`
  (`pocketagent:terminal-zoom` 1 pt discrete steps + `selection` haptic, active strictly on PTY terminals and persisted
  in `terminal-font-pref.ts`) remain strict no-ops in regular browsers.
- Zero-load Quick Capture, headless Siri `AppIntents` & Quick Look Markup (PA-351, `FreeDev` + `PaidRelease`):
  `NativeQuickCaptureView` + `VoiceMemoRecorder` (M4A/AAC, transient `VoiceMemoStagingStore` wiped on upload/discard)
  open instantly from Bottom Dock `+`, offline banner, or `pocketagent://native-capture` (deferred while locked)
  reusing `OfflineCaptureQueueStore` + Keychain session cookies. Headless intents (`CaptureToPocketAgentIntent`,
  `CheckPocketAgentStatusIntent`, `AskPocketAgentIntent`) use `HeadlessClient` (refuses cross-origin redirects,
  locked/signed-out states, and never auto-approves). `QuickLookPresenter` (`#if canImport(QuickLook)`,
  `openQuickLook` → `pocketagent:native-quicklook-result`) fetches same-origin artifacts into per-preview temp dirs
  cleaned on dismiss, returning Apple Pencil markup in memory (strict no-op in browsers).
- iPad `⌘K` Command Palette, Split-View drag-and-drop & opt-in Offline Reader (PA-352, `FreeDev` + `PaidRelease`):
  `CommandPaletteView` + `CommandPaletteStore` (`CommandPalette.swift`) open on `⌘K` (falling back to web `⌘K` in
  embedded sheets) or iPad dock / Server Switcher, populated strictly in memory by `syncCommandPaletteIndex` (titles,
  closed kinds `server|host|session|note|agent|action`, opaque routes only; per-item skip, surrogate-safe 64 KB cap,
  deferred while locked, wiped on logout/switch; `⌘⏎` opens a new iPad window). `DropTargetController` +
  `DropPayloadValidator` attach `UIDropInteraction` (images/PDFs/plain text/HTTP(S) URLs, max 5 items / 20 MiB cap,
  denied while locked) dispatching `OriginGuard`-checked `pocketagent:native-drop` to `PromptBox` and `NotesVaultPage`.
  `OfflineNotesCache` + `OfflineStudySyncQueue` + `OfflineReaderView` are gated behind **Cache Recent Notes Offline**
  (default **OFF**; per-server 50 notes / 10 MiB LRU with `.completeFileProtection` + `isExcludedFromBackup`, wiped on
  logout/delete/toggle-off; `syncOfflineNote` strictly Markdown + Knowledge Studio metadata, denied while locked/off;
  flushes mastery via `PATCH /api/notes/vaults/:id/learning/mastery` with `baseVersion` conflict awareness and
  `SameOriginRedirectDelegate`, quick notes via `OfflineCaptureQueueStore`).
- Interactive Home Screen widgets & iOS 18+ Control Center / Lock Screen controls (PA-353, `PaidRelease` /
  `PocketAgentWidgetsExtension`; `FreeDev`/`Package.swift` unaffected): `PocketAgentStatusWidget` adds iOS 17
  `Button(intent: RefreshPocketAgentSummaryIntent())` (counts-only `GET /api/agents/summary` or
  `/api/hub/agents/summary` via `WidgetSummaryRefreshCoordinator` with 15 s throttling, `OriginGuard` +
  `SameOriginRedirectDelegate`, and fail-closed `SharedAppLockStateChecker` refusing & hiding counts while locked or
  signed out), Quick Capture (`pocketagent://native-capture`), and an optional `WidgetConfigurationIntent` pinned
  shortcut (`None` | `Open Approvals` | `Open Daily Note` → `pocketagent://daily-note` | `Open Ink Notebook`; never
  Approve/Deny). `PocketAgentControls.swift` (`#if canImport(WidgetKit)`, `@available(iOS 18.0, *)`) registers
  `QuickCaptureControl` (`pocketagent://native-capture`), `VoiceAssistControl` (`pocketagent://voice`, deferred while
  locked so the mic never starts under lock), and `AgentsStatusControl` (`pocketagent://agents`), opening the app only.
- Apple Watch companion app, complications, wrist Approve/Deny & voice capture (PA-354, `PaidRelease` only;
  `FreeDev`/`Package.swift` unaffected): `PocketAgentWatchApp` (`com.shifamily.pocketagent.watchkitapp`, watchOS 10+,
  zero WebView, zero credentials) and `PocketAgentWatchWidgets` (`com.shifamily.pocketagent.watchkitapp.widgets`,
  `accessoryCircular`/`accessoryRectangular`/`accessoryInline`) embed strictly into `PocketAgentPaid` in `project.yml`.
  `WatchCompanion.swift` + `WatchPhoneCoordinator.swift` + `#if PAID_RELEASE` `WatchConnectivityBridge` relay only
  counts-only summaries, reachability, opaque server labels, and minimal pending approval cards over a strict
  versioned `WCSession` envelope; wrist Allow/Deny (explicit detail confirmation screen, watchOS 11+ double-tap on
  Allow only, never auto-approving) and wrist dictation (surrogate-safe 2,000-code-point cap → `OfflineCaptureQueueStore`
  Daily Note / Inbox) are proxied by iPhone with fail-closed App Lock refusal, nonce replay/expiry checks, pending-set
  & `serverId`-bound resolution (`SameOriginRedirectDelegate`), and immediate watch wipes on lock/logout/server switch/delete.
- Full-screen native Voice Mode, AirPods spoken status cues & on-device offline dictation (PA-356, `FreeDev` + `PaidRelease`):
  `VoiceModeView` (`pocketagent://voice-mode`, `openVoiceMode`, Voice HUD expand, Bottom Dock & App Icon Quick Action)
  renders a 120 Hz orb, eyes-free Push-to-Talk/Interrupt/Mute/End controls, haptic turn boundaries, automatic Keep Awake
  lease, and strictly in-memory active-turn captions cleared on dismiss/lock/logout/switch. Opt-in `SpokenCueService`
  (**Announce Status on Headphones**, default OFF) speaks strictly fixed generic templates + optional sanitized host
  label on wired/Bluetooth headphones only (ducking with `.duckOthers`, suppressed during active voice leases and App
  Lock unless explicitly opted in). `OnDeviceSpeechRecognizer` (`#if canImport(Speech)`, `requiresOnDeviceRecognition = true`
  preferred with explicit cloud disclosure) powers offline dictation in `NativeQuickCaptureView` and `CommandPaletteView`
  with single-mic `AudioSessionManager` coordination. See [apps/ios/README.md](apps/ios/README.md) & [ios-app.md](docs/architecture/ios-app.md).
- Attention & Triage Inbox, zero-secret QR pairing & Home Screen Quick Actions (PA-357, `FreeDev` + `PaidRelease`):
  `AttentionInboxView` / `AttentionInboxStore` (`pocketagent://inbox`, Bottom Dock, `openAttentionInbox`, notification
  taps) renders strictly memory-only pending tool approvals (swipe-right Allow / swipe-left Deny, explicit human action
  only, never auto-approving, cleared/hidden on App Lock/logout/server switch), failed CI builds (Send failure / Open),
  and Knowledge Studio due reviews + `inbox/digest-*.md` checkbox toggles. `DeviceAuthSection.tsx` +
  `QRPairingScannerView` encode strictly zero-secret `pocketagent://pair?url=<origin>&name=<label>` QR codes into
  `/health` probe → explicit user confirmation → PA-224 `/api/auth/device/start` + `poll` → `WKWebsiteDataStore` cookie
  injection. `HomeQuickActions` registers all 4 App Icon shortcuts (`native-capture`, `voice-mode`, `inbox`,
  `scan-document`) routed through `DeepLinkRouter` with App Lock deferral.
- Handoff, Live Text OCR, iPad polish & FreeDev PiP mini-monitor (PA-358, `FreeDev` + `PaidRelease`): opt-in `HandoffManager` (`com.shifamily.pocketagent.view-route`, generic titles, `OriginGuard`-validated incoming routes, invalidated on lock/logout/disconnect), `#if canImport(VisionKit)` `openLiveTextScanner` → `pocketagent:native-live-text-result` (in-memory, denied while locked), `.pocketPointerEffect` + `ExternalDisplayLayout` scaling, and `#if canImport(AVKit)` `PiPStatusMonitor` (generic status-only canvas, torn down when idle/locked/logged out). See [apps/ios/README.md](apps/ios/README.md) & [ios-app.md](docs/architecture/ios-app.md).
- On-device Diagnostics & StandBy desk widget (PA-359): `DiagnosticsView` / `DiagnosticsSnapshot` (`ServerSwitcherView` → **Diagnostics**, `FreeDev` + `PaidRelease`, denied while locked, origin-only/8-hex APNs prefix/scrubbed summary — zero secrets or user content) and `PaidRelease`-only `PocketAgentStandByWidget` / `StandByWidgetModel` (Night Mode red-tint aware, counts-only `WidgetSummary` + CI counts, `RefreshPocketAgentSummaryIntent`, `pocketagent://inbox` & `pocketagent://agents`). See [apps/ios/README.md](apps/ios/README.md) & [ios-app.md](docs/architecture/ios-app.md).
- Native macOS 14+ menu-bar companion app (PA-364, PA-427, PA-428, PA-429): free `PocketAgentMac` (`com.shifamily.pocketagent.macos`, `FreeDev`/`FreeRelease`, unsandboxed `ENABLE_APP_SANDBOX: NO`, zero paid entitlements, built on `mbp` via `apps/ios/scripts/build-macos.sh [--ad-hoc]` & `test-macos.sh`) in `apps/ios/MacApp/` + `PocketAgentCoreMac` in `apps/ios/project.yml` (`Package.swift` / `x86sim` iOS unaffected, still no `package.json`). Optional `PaidRelease`-only `PocketAgentMacPaid` target/scheme (PA-427/PA-428/PA-429, requires paid $99/yr Apple Developer account) isolates Hardened Runtime, App Sandbox, App Group `group.com.shifamily.pocketagent`, shared Keychain access group `$(AppIdentifierPrefix)com.shifamily.pocketagent.shared` (`MacSharedSessionKeychain` Data Protection Keychain), `MacApp/Info-PaidRelease.plist`, `MacApp/PrivacyInfo.xcprivacy`, embedded `PocketAgentMacWidgetsExtension` (`com.shifamily.pocketagent.macos.widgets` — Desktop & Notification Center counts-only status widgets with interactive Refresh, Quick Capture, and closed-allowlist pinned shortcut, failing closed on lock/sign-out and never exposing Approve/Deny), embedded `PocketAgentMacShareExtension` (`com.shifamily.pocketagent.macos.share` — Safari/Finder share into `OfflineCaptureQueueStore` or main-app handoff, fail-closed under App Lock, zero secrets/logs/transcripts/chat titles in App Group), opt-in default-OFF iCloud KVS non-secret server/macro sync (`com.apple.developer.ubiquity-kvstore-identifier = $(TeamIdentifierPrefix)com.shifamily.pocketagent`, `MacICloudProfileSyncManager` + `ICloudSyncSchemaGuard`, zero secrets), native macOS APNs push (`com.apple.developer.aps-environment = production`, `MacRemotePushManager` reusing `POST /api/push/native/{register,unregister}` with `bundleId = com.shifamily.pocketagent.macos` supported alongside iOS in `packages/node-kit/src/apns.ts` via optional `POCKETAGENT_[HUB_]APNS_MACOS_BUNDLE_ID`, lock-gated explicit Allow/Deny actions only, unregistering on logout/server delete), and macOS-only `apps/ios/scripts/archive-macos-release.sh` (Developer ID archive/sign/notarize/staple/DMG via runtime env vars — never commit Team IDs, certificates, notary profiles, or `.p8` keys). Strictly separate from `helpers/macos-desktop/` (headless MCP stdio desktop-control helper). See [apps/ios/README.md](apps/ios/README.md) & [ios-app.md](docs/architecture/ios-app.md).
- Crash-safe background Meeting & Lecture recorder + dynamic `AppEntity` Siri/Shortcuts pickers (PA-363, `FreeDev` / `FreeRelease` / `PaidRelease`): `MeetingRecorderStore.swift` (Core, app-private staging with `FileProtectionType.completeUnlessOpen`, `isExcludedFromBackup = true`, 5-min truncation-tolerant AAC-in-CAF `.caf` chunks, 120-min / 128 MiB caps, atomic manifest crash recovery that defers read failures while protected data is unavailable without quarantining or sweeping orphans and quarantines `manifest.corrupt-*` only on JSON decode failure) + `LongFormAudioRecorder.swift` + `MeetingRecorderView.swift` (`pocketagent://meeting-recorder`, `AudioSessionManager` `.meetingRecorder` lease, phone-call interruption pause/resume, `UIApplication.shared.isProtectedDataAvailable` + `protectedDataDidBecomeAvailable` reload/retry) transcode sequentially to 16 kHz mono PCM16 for `POST /api/voice/transcribe` (route `bodyLimit` raised to match `VoiceAudioUpload`'s 10 MiB cap, HTTP 413 sub-slice fallback, retryable file-open/permission errors keeping audio intact, confirmed corrupt crash-recovered chunks replaced with `"[audio segment N unrecoverable]"` when other segments decode while never auto-deleting non-crash chunks or saving placeholder-only notes), stitch timestamped Markdown into Notes (`capture` with deterministic ordered multi-part splitting under the `128 Ki` char cap, or Knowledge Studio `raw/`), refuse cross-server profile mismatches, re-check App Lock & protected data availability dynamically before every chunk/ingest/follow-up step, optionally kick off a non-auto-approving vault Pocket Agent follow-up prompt, and delete local audio immediately on confirmed upload or discard (strictly gated by `AppLockPolicy`, allowing an already-running background recording to continue safely while locked). `PocketAgentEntityCache.swift` + `PocketAgentEntities.swift` expose `PocketAgentHostEntity`, `PocketAgentBotEntity`, and `PocketAgentVaultEntity` (`EntityStringQuery`, non-sensitive IDs/names/kinds only, refreshed on foreground, cleared on logout/server switch/delete, refused while locked) wired into `AskPocketAgentIntent`, `CaptureToPocketAgentIntent`, and `CheckPocketAgentStatusIntent`. See [apps/ios/README.md](apps/ios/README.md) & [ios-app.md](docs/architecture/ios-app.md).

- Native terminal touch trackpad, custom command macro strip & SwiftUI Git Diff / artifact reviewer (PA-362, `FreeDev` / `FreeRelease` / `PaidRelease`):
  `GET /api/sessions/:id/diff` (`apps/server/src/sessions/diff.ts` shared `readSessionGitDiff` helper also backing MCP `get_session_diff`; `?maxChars=` clamped `500..200_000`, `Cache-Control: no-store`, `resolveWorkspacePath` containment, browser cookie / bound Hub `pah_` auth only, transparently proxied under `/h/<hostId>/api/sessions/:id/diff`) returns `{ cwd, status, files, diff, truncated }`. `TerminalMacroStore.swift` (Codable, versioned, deterministic IDs for future iCloud sync, non-secret local-only commands) + `TerminalMacroBarView.swift` + `PocketWebViewController.swift` add an opt-in 1-finger PTY touch trackpad (arrow keys / tmux scroll + `.selection` haptics, disabled on Notes/Ink/Chat) and compact scrollable macro strip with an Edit Macros sheet dispatching origin-scoped `pocketagent:native-key`. `GitDiffParser.swift` (Core, iOS 17+ & macOS 14+) + `NativeDiffViewerView.swift` (iPhone unified / iPad toggleable side-by-side, file jumper, prev/next hunk, line-level **Ask Agent** pre-filling `PromptBox` via `pocketagent:native-diff-ask-agent` — never auto-sending — plus session/planner Artifacts tab opening in `QuickLookPresenter`) open via `window.__pocketAgentNative.openDiffViewer` (`window.pocketAgentNative` alias), `pocketagent://diff`, `AttentionInboxView`, `AgentPane`, and `TerminalPage`, with strictly memory-only diff caching cleared on dismiss/lock/logout and denied while App Lock is active. See [apps/ios/README.md](apps/ios/README.md) & [ios-app.md](docs/architecture/ios-app.md).
- Zero-WebView cold-start native SwiftUI Home/Fleet browser & 120 Hz streaming Chat fast-path (PA-361, PA-442..PA-446, `FreeDev` / `FreeRelease` / `PaidRelease`):
  **Native Fast-Path Home & Chat** toggle in `ServerSwitcherView` (`FastPathRouter.swift`, persisting only the boolean preference in `UserDefaults`; **default ON on iPad** when unset via `FastPathRouter.defaultFastPathEnabled(isPad:)`, **default OFF on iPhone**, preserving any explicit stored user choice; Native PTY Terminal defaults ON and follows the Fast-Path switch) launches directly into pure SwiftUI `IPadWideShellView` on regular-width iPad (Mac-aligned sidebar, one-row toolbar, shared Mac/iPad chat, per-window session tabs, 5-tab docked/sheet inspector, adaptive light/dark appearance via `SceneAppearanceWindowHost`) or `NativeHomeView` on iPhone and compact iPad (light theme preserved with fixed-white `LaunchBackground`, single non-pooled store on iPhone) while silently pre-warming `PocketWebViewController` off-screen after frame 1 for instant 1-tap handoff to PTY terminals, Notes/Ink, Excalidraw, `/code/`, and Full View (with a compact **Native Home** return trigger). `NativeFleetClient.swift` + `NativeHomeStore.swift` load cookie-authenticated Hub (`/api/hub/hosts`, `/h/<hostId>/api/...`) and standalone endpoints (`projects`, `sessions`, `planner/chats`, `notes/vaults`) via `OriginGuard` + `SameOriginRedirectDelegate` (HTTP `401` hands off to WebView login and returns automatically on auth), providing Pending Approvals, Hosts, Coding Agents/Sessions, Pocket Agents, Notes Vaults, Projects, pull-to-refresh, instant `.searchable`, swipe actions (Pin, Stop with confirm dialog, Open in Terminal), and context menus (Open Native Chat, Open Full Web View, Open in New iPad Window, View Diff → PA-362 `NativeDiffViewerView`). `NativeChatClient.swift` + `NativeChatStore.swift` + `NativeChatView.swift` stream Pocket Agent chats (`history` + SSE `/events` + `POST /messages` / `/queue` / `/approvals/:id`) and live structured coding sessions (`history` + WS `/api/ws?v=21` + `POST /permissions/:requestId`) with selectable Markdown, syntax-tinted code cards + 1-tap Copy, collapsible thinking/tool-call pills, inline explicit-only Approval Cards (never auto-approving, zero timers, `409`/questions → Full View), floating Liquid Glass composer (text, on-device dictation/Voice Mode, Photos/Camera, VisionKit scan, Live Text OCR via `/api/attachments`), persistent **Full View** jump, and **View Diff** / **Ask Agent** pre-fill (never auto-sending). Strictly memory-only (zero transcript/list persistence) and immediately hidden & wiped on App Lock (`AppLockPolicy.allowsFastPathPresentation` / `allowsFastPathNetworkActivity` / `allowsFastPathApprovalDecision`), logout, server switch, active server URL edit, pinned-window server switch/unpin/delete (`ActiveServerContextTransition` per-window effective context in `RootShellView`, clearing stale pins and wiping synchronously before cross-server route dispatch), or deletion. See [apps/ios/README.md](apps/ios/README.md) & [ios-app.md](docs/architecture/ios-app.md).

- Automated `x86sim` visual/UI QA suite, optional mTLS client-certificate auth & `PaidRelease` iCloud non-secret profile/macro sync (PA-365):
  `apps/ios/scripts/x86sim-qa.mjs` (dependency-free Node ESM, no `package.json` under `apps/ios/`) drives throwaway scratch-server fixtures (fake-claude structured chat + PTY shell), `web_eval` DOM/color/contrast/dock probes, zero-dependency PNG pixel inspection (`#ffffff` structured `AgentPage` vs `#0b0e13` `.terminal-page--pty`), Diagnostics secret-leak scanning, and deterministic JSON/PNG reports under gitignored `apps/ios/build/qa-report/`. `MTLSChallengeHandler.swift` + `ClientIdentityStore.swift` (`FreeDev` + `PaidRelease`, macOS 14+ compatible in Core) import per-profile `.p12`/`.pfx` identities via Files.app into device-only Keychain (`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`, `kSecAttrSynchronizable = false`, passphrase zeroed via `memset_s`, revoked on server removal or origin edit) and wire `NSURLAuthenticationMethodClientCertificate` into `WKNavigationDelegate` (iOS & macOS) and all native `URLSession` clients strictly matching `OriginGuard` host/port while preserving OS TLS server-trust validation. `ICloudProfileSync.swift` + `ICloudProfileSyncManager.swift` (`#if PAID_RELEASE`; `com.apple.developer.ubiquity-kvstore-identifier` strictly in `Resources/PocketAgent-PaidRelease.entitlements`, zero iCloud entitlements in `FreeDev`/`FreeRelease`) add an opt-in default-OFF **Sync Server List & Macros via iCloud** toggle syncing ONLY normalized server URLs/labels and non-secret `TerminalMacroStore` snippets via LWW + 30-day tombstone pruning under strict zero-secret schema validation (`ICloudSyncSchemaGuard`). See [apps/ios/README.md](apps/ios/README.md) & [ios-app.md](docs/architecture/ios-app.md).
- Dogfooding UI overlap polish, native Prompt Queue & draft recovery, per-host color badges, route QR handoff & opt-in iOS 26+ Apple Intelligence summaries (PA-397, `FreeDev` + `PaidRelease`):
  `RootShellView` places `< Native Home` in a dedicated 38 pt header above `WKWebView` (zero overlap with web tabs/sidebars, verified by `x86sim-qa.mjs check-overlaps`). `NativePromptQueueStore` manages mid-turn queued prompts over existing endpoints + strictly in-memory per-session draft recovery (wiped on App Lock/logout/switch/delete). `HostColorTag` adds optional non-secret server/Hub-host accent pills (`ServerProfile` + `ICloudProfileSync`). `RouteHandoffQR` generates strictly zero-secret `pocketagent://handoff?url=<origin>&route=<#/...>` QRs (never tokens/cookies/prompts; denied while locked). `OnDeviceSummaryService` (`#if canImport(FoundationModels)`, `@available(iOS 26, macOS 26, *)`, `SystemLanguageModel.default.isAvailable`) adds a default-OFF on-device summary toggle for terminal logs, Git diffs, and voice/offline notes (memory-only, lock-gated, never auto-sending). See [apps/ios/README.md](apps/ios/README.md) & [ios-app.md](docs/architecture/ios-app.md).
- Native Fast-Path Notes Reader & 120 Hz Knowledge Studio Flashcards (PA-396, `FreeDev` + `PaidRelease`, zero new backend endpoints):
  `NativeNotesClient` / `NativeNotesBrowserView` / `NativeNoteReaderView` add online + offline (`OfflineNotesCache` fallback) Markdown reading over existing `/api/notes/vaults/:id/{tree,index/notes,note,tasks/toggle,capture}` and `/api/notes/search` routes (folder tree, instant search, GFM tables, dark syntax-tinted code cards, foldable callouts, Obsidian wikilink resolution, live `- [ ]` checkboxes with `baseVersion` 409 reload, Quick Append Bullet/Voice bar, 1-tap **Full Editor / Ink** WebView handoff, strict `.obsidian/` no-write invariant). `NativeStudyDeckStore` / `NativeFlashcardStudyView` add 120 Hz 3D-flip Knowledge Studio flashcards (`GET .../learning/status`, `PATCH .../learning/mastery`, `OfflineStudySyncQueue` + explicit 409 confirmation), launchable from Notes, `AttentionInboxView` (*Due Reviews*), and upgraded `OfflineReaderView`. Strictly memory-only unless PA-352's opt-in offline cache is enabled; wiped immediately on App Lock (`AppLockPolicy.allowsNativeNotes*` / `allowsFlashcardStudyPresentation`), logout, server switch, or delete. See [apps/ios/README.md](apps/ios/README.md) & [ios-app.md](docs/architecture/ios-app.md).
- Native Workspace File Browser, syntax-highlighted Code Reader, CI Build Log Viewer & Cron/Webhook Ops Console (PA-395, `FreeDev` + `PaidRelease`):
  Read-only backend endpoints (`GET /api/sessions/:id/files`, `GET /api/sessions/:id/file` with `mode=text` bounded `<= 256 KiB` JSON preview while preserving raw inline image streaming, `GET /api/workspaces/{files,file}`, and `GET /api/ci/agent-builds/:id/logs` reusing `ci/failure-logs.ts`) enforce `resolveWorkspacePath` + `fs.realpath` + `O_NOFOLLOW` containment (skipping `.git/`/`node_modules/`, rejecting `..` traversal, escaping symlinks, binary files, and `.env`/secret key files), `Cache-Control: no-store`, cookie / bound Hub `pah_` auth only (`refuseDisallowedPrincipal`, transparently proxied via `/h/<hostId>/api/...`). `NativeFileBrowserClient` / `NativeCodeReaderView` add tree navigation, fuzzy filename search, syntax-highlighted code reading with line numbers, copy snippet, and tap-any-line **Ask Agent** pre-fill (never auto-sending) from `NativeHomeView`, `NativeChatView`, `TerminalMacroBarView`, and `NativeDiffViewerView`. `NativeOpsClient` / `NativeCiLogView` / `NativeCronWebhooksView` add searchable CI build logs with jump-to-error & 1-tap **Send Failure to Agent** plus Cron/Webhook ops (pause/resume strictly `{"enabled": ...}` without altering `skipPermissions`, explicit confirmation dialog for manual runs, zero webhook secret reveal). Strictly memory-only caches wiped immediately on dismiss, App Lock (`AppLockPolicy.allowsFileBrowser*` / `allowsCiLogViewerPresentation` / `allowsOpsConsolePresentation` / `allowsOpsMutation`), logout, server switch, or delete. See [apps/ios/README.md](apps/ios/README.md) & [ios-app.md](docs/architecture/ios-app.md).
- Native 120 Hz SwiftUI/CoreText PTY terminal renderer (PA-394, `FreeDev` + `PaidRelease`, zero new backend endpoints):
  `TerminalBufferEngine.swift` (Foundation-only VT100/xterm-256color/truecolor screen buffer, 5,000-line bounded O(1) strictly memory-only scrollback, alternate screen, bracketed paste, write-only OSC 52 parser refusing `?` reads and never logging clipboard payloads) + `NativeTerminalClient.swift` (direct cookie-authenticated `WS [/h/<hostId>]/api/ws?v=21` over `OriginGuard` + `SameOriginRedirectDelegate` with `attach`/`input`/`resize`/`signal`/`detach`/`ping`/`pong`, `afterSeq`+`epoch` replay on `NetworkPathObserver` recovery, and adopted-pane size mirroring) + `NativeTerminalView.swift` (`#0b0e13` dark chrome, automatic white status bar, `CADisplayLink` CoreText canvas, `9...28 pt` pinch-to-zoom, hardware keyboard pass-through, unified `UIInputView` `TerminalMacroBarView` + 1-finger Touch Trackpad without WebView overlap, Native Touch Selection Mode with native `UITextView` loupe/handles + URL/commit-hash quick-copy chips, top toolbar with `Select`/`Pad`/`Diff`/`Wake`/`Web` 1-tap xterm.js fallback/`Stop` confirm dialog, and opt-in **Native PTY Terminal** toggle in `ServerSwitcherView` defaulting ON when Fast-Path is enabled). Strictly memory-only terminal buffers wiped immediately on dismiss, App Lock (`AppLockPolicy.allowsNativeTerminal*`), logout, server switch, or deletion. See [apps/ios/README.md](apps/ios/README.md) & [ios-app.md](docs/architecture/ios-app.md).
- Native Agent Mission Control (Kanban), New Session/Chat Launcher & 120 Hz Usage & Quota Rings (PA-393, `FreeDev` + `PaidRelease`, zero new backend endpoints):
  `NativeSessionLauncher.swift` + `NativeNewSessionSheet.swift` launch coding sessions (`POST [/h/<hostId>]/api/sessions` + optional worktree via `/api/projects/worktree`) and Pocket Agent chats (`POST [/h/<hostId>]/api/planner/chats`) from `NativeHomeView` (`+ New Session` / `+ New Chat` / project context menus) using existing `/api/{workspaces,capabilities,agents,planner/workspaces,planner/models,projects}` endpoints via `OriginGuard` + `SameOriginRedirectDelegate`, strictly enforcing `skipPermissions == false` by default with explicit disclosure banners (never quietly enabled), queuing optional initial prompts strictly in memory (`NativeChatStore.queueInitialPromptForLaunch`), and routing straight into `NativeChatView`, PA-394 `.terminalSession` (`NativeTerminalView`), or `WKWebView`. `NativeMissionControlStore.swift` + `NativeMissionControlView.swift` open from `NativeHomeView` and the Bottom Dock **Agents** tab (with 1-tap **Full Web** toggle), grouping standalone and Hub sessions/chats into **Needs You** (pinned, fail-closed inline Allow/Deny with zero timers, never auto-approving, HTTP `409` → Full View), **Running** (live elapsed timer + model badge), and **Idle** columns (segmented/swipeable on iPhone, 3-column board on iPad; Stop with confirmation dialog; 1-tap Open/PTY/Diff/Files). `NativeUsageClient.swift` + `NativeUsageView.swift` aggregate `GET [/h/<hostId>]/api/usage` (ignoring unknown providers cleanly) into 120 Hz concentric SwiftUI quota rings matching `UsageBar.tsx` in `NativeHomeView`'s header card + tap-to-expand detail sheet (windows, reset countdowns, spend/token breakdown). Strictly memory-only and wiped immediately on App Lock (`AppLockPolicy.allowsSessionLauncher*` / `allowsMissionControl*` / `allowsUsage*`), logout, server switch, or deletion. See [apps/ios/README.md](apps/ios/README.md) & [ios-app.md](docs/architecture/ios-app.md).

## Architecture

PocketAgent runs normally-installed agent CLIs on this machine and drives them from a browser, usually a phone.

- `packages/protocol`: Zod schemas for every HTTP body and WebSocket frame, plus logic both sides must agree on
  (cron solver, webhook templates, protocol negotiation). The single source of truth.
- `packages/node-kit`: Node-only security primitives shared by server and Hub.
- `apps/server`: the Fastify backend. `apps/web`: the React frontend. `apps/hub`: one origin fronting many backends.
- `apps/extension`: Page Watch Chrome extension. `apps/ios`: pure Swift native iOS/iPadOS/macOS shell (no `package.json`).
  `apps/android`: Kotlin + Jetpack Compose + Material 3 universal Android Phone/Foldable/Tablet shell (no `package.json`; Gradle `:core` + `:app`, built via homesrv `android-gradle` / `android` / `adb` / `android-emu`). Includes Phase 4F native multi-page `PdfRenderer` + front-buffered Jetpack Ink (`androidx.ink`) PDF annotation layer (`PA-382`, stylus hover/barrel-button gestures, zero-unencrypted-temp-file proxy FD, `baseVersion` Notes sidecar persistence, strict App Lock redaction & RAM wipe; see [apps/android/README.md](apps/android/README.md) & [android-app.md](docs/architecture/android-app.md)).
  `holder/`: Rust daemon that keeps agent processes alive across restarts. `helpers/`: Windows and macOS desktop helpers.

Two independent dimensions shape sessions. **Transport**: `terminal` (node-pty to xterm.js, works with any CLI)
or `structured` (SDK/RPC engines normalised to `AgentEvent`). **Process backend**: `direct`, `tmux`, or held by
`pa-holder`. A *Pocket Agent* (`planner*` in code) is a separate chat loop over a configured LLM endpoint, with
its own tools and approval gate.

### Read before you change

Each doc ends with the full invariants for its area.

| Area | Doc |
| --- | --- |
| Approval gate, all eight skip-permissions overrides | [approvals.md](docs/architecture/approvals.md) |
| Transports, slash commands, Claude providers, process backends, resume/adopt, wire protocol, agy, workspaces | [sessions.md](docs/architecture/sessions.md) |
| Restart/drain, version drift, durable turns, `pa-holder` | [durability.md](docs/architecture/durability.md) |
| Installing/updating agent CLIs, executable search order, auth probes | [agent-install.md](docs/architecture/agent-install.md) |
| Cron, inbound webhooks, review loop, epic orchestration, directory queue | [automation.md](docs/architecture/automation.md) |
| Pocket Agent (`planner*`) loop, tools, skills, compaction, LLM providers, artifacts, Telegram | [pocket-agent.md](docs/architecture/pocket-agent.md) |
| Live-listen, talk-back (`<speak>`), Gemini Live | [voice.md](docs/architecture/voice.md) |
| Home screen, project list, status dots, host switching UI, hiding chats | [home-screen.md](docs/architecture/home-screen.md) |
| Attachments, text extraction, sheet/doc tools, document workspaces | [documents.md](docs/architecture/documents.md) |
| Notes vaults, sync, editor, annotations, dictation, Knowledge Studio | [notes.md](docs/architecture/notes.md) |
| Hub proxy, templates, credentials, push, discovery, capability cards, Fleet agent, Hub MCP tokens | [hub.md](docs/architecture/hub.md) |
| The `/mcp` endpoint, tokens, and the outbound MCP client | [mcp-server.md](docs/architecture/mcp-server.md) |
| `/health`, passkeys, device approval, sliding sessions, code-server proxy | [auth.md](docs/architecture/auth.md) |
| Shared Chromium, browser tools, Windows/macOS desktop helpers | [browser-desktop.md](docs/architecture/browser-desktop.md) |
| Native iOS app: toolchain, project layout, limits | [ios-app.md](docs/architecture/ios-app.md) |
| Native Android app: Gradle `:core`/`:app`, homesrv workflow, invariants | [android-app.md](docs/architecture/android-app.md) |
| Chrome extension, `/embed/`, page and speech pipeline | [page-watch.md](docs/architecture/page-watch.md) |
| Prompt history, ghost text, model completion, metrics | [autocomplete.md](docs/architecture/autocomplete.md) |
| CI connections, push detection, build tracking | [build-watch.md](docs/architecture/build-watch.md) |
| Chat transcript search, standalone and Hub | [transcript-search.md](docs/architecture/transcript-search.md) |
| Full command list, Docker images, release tags, CI | [build-release.md](docs/architecture/build-release.md) |
| Every `demo:*` script and what it verifies | [live-demos.md](docs/architecture/live-demos.md) |
| Full coding and frontend conventions | [conventions.md](docs/architecture/conventions.md) |
| Deployment topologies, volumes, TLS/reverse proxy, environment variable tables | [deployment.md](docs/architecture/deployment.md) |
| Reasoning behind environment variables, mounts, macOS | [environment.md](docs/architecture/environment.md) |

## Invariants

The rules most easily broken from elsewhere. Full text and reasoning are in the linked docs.

**Approvals** ([approvals.md](docs/architecture/approvals.md))
- Never answer a prompt for the user. There is **no timeout** on a pending approval, anywhere; an unanswered one
  never decays into an allow. `terminal/classifier.ts` gives hints only.
- Skipping approvals is opt-in and disclosed on every visit, not just at creation. There are exactly eight
  documented overrides. Never add a ninth or flip a default quietly.
- Cron's skip-permissions default is on; a webhook's is off, because strangers write part of its prompt.
- No MCP client, model or unattended trigger can approve anything. MCP inputs never carry `skipPermissions`,
  `force`, a decision, an executable or an argv.

**Work and restarts**
- One agent per working tree. Occupancy is derived from live mid-turn sessions, never leased; `tryAcquire` stays
  synchronous; waiters have no timeout.
- Human prompts reach a session through `PromptQueueService`. Machine prompts go direct, or refuse/stay queued
  while it resumes. Every entry point checks the boot gate first.
- The scheduler never replays a backlog. Cron and webhook runs are structured sessions or Pocket Agent chats,
  never terminal sessions.
- The server never replaces its own code. `RestartRequest` has only `force`, and the restart exit code is non-zero.

**Trust boundaries**
- Containment is `fs.realpath` + `path.relative`, never a string prefix.
- The browser never supplies an executable, an argv or a file landing path. Agent install takes ids from closed enums.
- `POCKETAGENT_*` is stripped from every child environment.
- Terminal I/O, prompts, note text, page text, audio, browser frames and secrets are never logged. Terminal
  buffers stay in memory.
- Unauthenticated routes are exactly `PUBLIC_API_PATHS`, `/api/hooks/*` and `/health`. Adding one, or a field to
  `/health`, is a deliberate decision. Non-`/api/` paths skip the auth gate unless named in it (`/mcp`, `/code/`).
- Each credential class (cookie, `pah_`, `pam_`, `pan_`, `phm_`, `pax_`, `pab_`, `pad_`) works only on its own
  surface. The master token is never a bearer. Validate from the database on every request, with no cache.
- Stored API keys, tokens and passwords have no reveal route (a webhook's secret is the one exception) and never
  appear in responses, logs or Hub templates.
- Text from Jira, web pages, files, notes or other hosts is data: `sanitizeUntrustedText` plus a nonce fence. The
  fence lowers the hit rate; the approval gate is the boundary.
- The Hub never proxies `/api/hooks/*` or any other unauthenticated backend route except `/health`, and never
  parses WebSocket frames.

**Data**
- "Remove" never deletes a transcript, and deleting a job or webhook keeps its run history.
- Notes: never write under `.obsidian/`, never force-push, never silently overwrite a stale edit (`baseVersion`),
  and run server git only through `git/safe-git.ts`.
- A protocol mismatch is a per-host state, never a global failure. Bump `PROTOCOL_VERSION` in `ws.ts` when frames change.

## Conventions

Full list: [conventions.md](docs/architecture/conventions.md).

- ESM throughout; relative imports carry `.js`, even in `.ts` sources.
- Comments explain *why*, especially where something was verified empirically or broke once. Do not narrate code.
- Frontend: hand-rolled React state and hash routing, plain CSS in `apps/web/src/styles.css`. No new state or
  router library. Use the tokens at the top of that file; no raw hex elsewhere.
- In `pages/` and `components/`, get the API from `useHostApi()` and sockets from `useHostEndpoint()`, never the
  module-level `api` or `window.location`. Otherwise it silently talks to the wrong host.
- Two layouts, chosen by `matchMedia` in `useMediaQuery.ts`, never the user agent. Both render the same shared
  home-screen categories in the same order.
- The theme is light. Anything using `--console` as a background must also set `color: var(--console-text)`.
- Copy through `agent/clipboard.ts`: the app often runs over plain HTTP, where secure-context APIs are missing.
- Icons go in `components/Icon.tsx` (inline SVG, 24px grid, `currentColor`).
- Web tests run in Node without jsdom; use `renderToStaticMarkup` for what gets rendered.
- Add new browser-driving scripts to the browser-globals list in `eslint.config.js`.

## Environment

`.env` needs `POCKETAGENT_AUTH_TOKEN` (24+ chars) and `POCKETAGENT_WORKSPACE_ROOTS`; the server refuses to start
without both. `.env.example` documents every setting; [environment.md](docs/architecture/environment.md) has the reasoning.

- The default bind is `127.0.0.1`. This app grants terminal access as your user, so exposing it is a deliberate act.
- `POCKETAGENT_DATA_DIR` must not resolve inside a workspace root.
- A workspace root must be mounted in a container at its host path, or existing conversations disappear.
- `POCKETAGENT_HUB_*` is read only by `apps/hub`.
- If another binary owns a path under `$HOME`, mount it rather than making it configurable.

## Confluence documentation

The project is documented in Confluence space `PA` (https://confluence.local.shifamily.com/spaces/PA/), through
the `mcp-atlassian` tools: Architecture Overview, Transports & Process Backends, Key Workflows, Invariants &
Security Model, Development Guide, Conventions & Environment, Installation & Deployment.

When a change touches something a page describes, update that page in the same piece of work. Read it first with
`confluence_get_page`, then save with `confluence_update_page` and `content_format: "markdown"`, which handles escaping.
