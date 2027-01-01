# PocketAgent for iOS & iPadOS

Native universal iPhone and iPad shell (`com.shifamily.pocketagent`, iOS 17 / iPadOS 17) that connects to a PocketAgent Hub or standalone server inside a persistent, chromeless `WKWebView`.

This directory is a pure Swift project with **no `package.json`**, so `pnpm-workspace.yaml`, `pnpm version:set`, `./test.sh`, and Docker builds ignore it.

## Layout

```text
apps/ios/
├── Package.swift                 # SwiftPM package for xtool / x86sim and `swift test`
├── xtool.yml                     # xtool bundle ID, Info.plist, and AppIcon wiring
├── project.yml                   # XcodeGen spec (FreeDev / FreeRelease / PaidRelease, PocketAgentPaid + PocketAgentMac/Paid)
├── scripts/
│   ├── generate.sh               # Generates PocketAgent.xcodeproj via XcodeGen
│   ├── install-device.sh         # macOS-only (mbp) CLI build + Wi-Fi/USB install via xcodebuild & devicectl
│   ├── build-macos.sh            # macOS-only (mbp) PocketAgentMac build (ad-hoc or free Personal Team, zero paid entitlements)
│   ├── test-macos.sh             # macOS-only (mbp) PocketAgentMac xcodebuild test + bundle/entitlements smoke verifier
│   ├── archive-macos-release.sh  # macOS-only (mbp) PocketAgentMacPaid Developer ID archive, notarization & DMG script (PA-427/PA-428)
│   ├── verify-macos-paid-config.sh # Cross-platform static lint/plist/entitlements/project.yml verifier for PA-427 & PA-428
│   ├── archive-testflight.sh     # macOS-only (mbp) PaidRelease archive & TestFlight export/upload
│   └── x86sim-qa.mjs             # PA-365 dependency-free x86sim visual/UI QA harness (scratch server, DOM/PNG probes, JSON report)
├── MacApp/                       # PA-364..PA-427 (macOS 14+ companion app; excluded from Package.swift & iOS targets)
│   ├── PocketAgentMacApp.swift   # @main WindowGroup + MenuBarExtra + Settings + macOS menu commands (⌘N/⌘K/⌘R/⌘⇧S)
│   ├── MacAppState.swift         # Shared store, live WidgetSummary/AttentionInbox polling, SMAppService Launch at Login
│   ├── MacMenuBarView.swift      # MenuBarExtra popover: live counts, explicit Allow/Deny, CI failures, Hub hosts, quick links
│   ├── MacShellWindowView.swift  # Multi-window chromeless WKWebView + Native Fast-Path shell
│   ├── MacPreferencesView.swift  # Settings window (General, Shortcuts, Integrations, Servers, Fleet Admin)
│   ├── FastPath/ Terminal/ Notes/ Ops/ Browser/ Voice/ Platform/ # Feature modules incl. Platform/MacSharedKeychain.swift
│   ├── Info.plist                # Free PocketAgentMac Info.plist (zero paid placeholders)
│   ├── Info-PaidRelease.plist    # PaidRelease PocketAgentMacPaid Info.plist (adds $(AppIdentifierPrefix) & export flag)
│   ├── PocketAgentMac-PaidRelease.entitlements # Hardened Runtime, App Sandbox, App Group, Keychain access group (PaidRelease only)
│   ├── PrivacyInfo.xcprivacy     # macOS PaidRelease privacy manifest (CA92.1/1C8F.1 UserDefaults, C617.1 timestamps, 35F9.1 uptime)
│   └── Assets.xcassets/
├── Resources/
│   ├── Info.plist                # Multiple scenes, ATS local networking, Live Activities, pocketagent://
│   ├── Info-PaidRelease.plist    # PaidRelease Info.plist (adds $(AppIdentifierPrefix) & version vars)
│   ├── PocketAgent-PaidRelease.entitlements  # APNs, App Group, Keychain access group, iCloud KVS (PaidRelease only)
│   ├── ExportOptions-TestFlight.plist.template # iOS TestFlight template rendered into build/ (no Team ID or secrets)
│   ├── ExportOptions-MacPaidRelease.plist.template # macOS Developer ID template rendered into build/macos-release/ (PA-427)
│   ├── PrivacyInfo.xcprivacy     # Apple required-reason API manifest (CA92.1 UserDefaults, C617.1 file timestamps)
│   └── Assets.xcassets/          # AccentColor (#0a66ff) and 1024x1024 opaque AppIcon
├── Extensions/                   # Wired only into `PocketAgentPaid` / `PocketAgentMacPaid` (PaidRelease); excluded from Package.swift
│   ├── ShareExtension/           # com.shifamily.pocketagent.share (iOS capture, offline queue, PrivacyInfo.xcprivacy)
│   ├── WidgetExtension/          # com.shifamily.pocketagent.widgets (iOS interactive widgets, StandBy desk monitor,
│   │                             #   iOS 18 controls, Live Activities, PrivacyInfo.xcprivacy)
│   ├── MacWidgetExtension/       # com.shifamily.pocketagent.macos.widgets (PA-428 macOS Desktop & Notification Center widgets)
│   └── MacShareExtension/        # com.shifamily.pocketagent.macos.share (PA-428 macOS Safari/Finder Share Extension)
├── WatchApp/                     # PA-354 (PaidRelease only; excluded from Package.swift & FreeDev)
│   ├── PocketAgentWatchApp.swift # com.shifamily.pocketagent.watchkitapp (watchOS 10+, pure SwiftUI, zero WebView)
│   ├── WatchSessionManager.swift # Watch-side WCSession client & counts-only complication store updater
│   ├── WatchStatusView.swift     # Glanceable reachability, counts & minimal pending approval cards
│   ├── WatchApprovalDetailView.swift # Explicit Allow/Deny confirmation (watchOS 11+ double-tap on Allow only)
│   ├── WatchVoiceCaptureView.swift   # Native watchOS dictation -> Daily Note / Inbox via iPhone queue
│   ├── Info.plist / WatchApp.entitlements / PrivacyInfo.xcprivacy / Assets.xcassets/
│   └── Widgets/                  # com.shifamily.pocketagent.watchkitapp.widgets (accessoryCircular/Rectangular/Inline)
│       ├── WatchComplication.swift
│       └── Info.plist / WatchWidgets.entitlements / PrivacyInfo.xcprivacy
├── Sources/
│   ├── PocketAgentCore/          # Foundation-only: ServerProfile, ServerStore, HealthProbe, OriginGuard,
│   │                             #   DeepLink, DeepLinkRouter, BridgeMessage, WindowLaunchRequest, NativeInk,
│   │                             #   NativePdfInk, DocumentScanner, LiveTextScanner, SpotlightIndex, HardwareKeyCatalog,
│   │                             #   NativePush, AssetPrefetcher, ThemeSurface, NativeChrome, NetworkPathState,
│   │                             #   BonjourDiscovery, ToastPayload, WindowTitleSync, KeepAwakePolicy,
│   │                             #   TerminalPinchZoom, AppGroupContainer, SharePayload, OfflineCaptureQueue,
│   │                             #   WidgetSummary, WidgetInteractivity, LiveActivity, VoiceMemoStaging,
│   │                             #   HeadlessClient, QuickLook, CommandPalette, DropPayload, OfflineNotesCache,
│   │                             #   WatchCompanion, WatchPhoneCoordinator, VoiceMode, SpokenCuePolicy,
│   │                             #   OnDeviceSpeechPolicy, AttentionInbox, QRPairing, HomeQuickActions,
│   │                             #   HandoffManager, PiPStatusPolicy, ExternalDisplayLayout,
│   │                             #   DiagnosticsSnapshot, StandByWidgetModel, MacCompanion,
│   │                             #   MacCompanion, MeetingRecorderStore, PocketAgentEntityCache,
│   │                             #   GitDiffParser, DiffViewerModels, TerminalMacroStore,
│   │                             #   FastPathRouter, NativeFleetClient, NativeHomeStore,
│   │                             #   NativeChatClient, NativeChatStore, MTLSChallengeHandler,
│   │                             #   ClientIdentityStore, ICloudProfileSync, HostColorTag,
│   │                             #   RouteHandoffQR, NativePromptQueueStore, OnDeviceSummaryPolicy,
│   │                             #   NativeNotesClient, NativeStudyDeckStore,
│   │                             #   NativeFileBrowserClient, NativeOpsClient,
│   │                             #   TerminalBufferEngine, NativeTerminalClient,
│   │                             #   NativeSessionLauncher, NativeMissionControlStore, NativeUsageClient
│   ├── PocketAgentUI/            # SwiftUI/UIKit/WebKit shell: WKWebView, NativeBridgeHandler, WebUIDelegate,
│   │   │                         #   AssetPrefetchRunner (WebCacheManager), LaunchSkeletonView, DiagnosticsView,
│   │   │                         #   NativeChromeStore, NativeBottomDockView, ApprovalBannerView, VoiceHUDView,
│   │   │                         #   VoiceModeView, SpokenCueService, OnDeviceSpeechRecognizer,
│   │   │                         #   AttentionInboxStore, AttentionInboxView, QRPairingScannerView,
│   │   │                         #   HomeQuickActionsManager, LiveStatusPillView, PiPStatusMonitor,
│   │   │                         #   ToastOverlayView, NetworkPathObserver, BonjourBrowser, KeepAwakeManager,
│   │   │                         #   HapticsManager, HardwareKeyRouter, PocketAgentMenuCommands,
│   │   │                         #   DocumentScannerView, LiveTextScannerView, SpotlightIndexManager,
│   │   │                         #   NativeQuickCaptureView, VoiceMemoRecorder, LongFormAudioRecorder,
│   │   │                         #   MeetingRecorderView, PocketAgentEntities, HeadlessPocketAgentIntents,
│   │   │                         #   QuickLookPresenter, CommandPaletteStore, CommandPaletteView,
│   │   │                         #   DropTargetController, OfflineNotesStore, OfflineReaderView,
│   │   │                         #   TerminalMacroBarView, NativeDiffViewerView,
│   │   │                         #   NativeHomeView, IOSSharedChatHostView, SharedChat/, ICloudProfileSyncManager,
│   │   │                         #   HostColorBadgeView, RouteHandoffQRView, OnDeviceSummaryService,
│   │   │                         #   NativeNotesBrowserView, NativeNoteReaderView, NativeFlashcardStudyView,
│   │   │                         #   NativeCodeReaderView, NativeCiLogView, NativeCronWebhooksView,
│   │   │                         #   NativeTerminalView, NativeNewSessionSheet, NativePdfInkView,
│   │   │                         #   NativeMissionControlView, NativeUsageView,
│   │   │                         #   WatchConnectivityBridge (#if PAID_RELEASE), AudioSessionManager, ...
│   │   ├── PencilSpike/          # PA-336 (guarded `#if canImport(PencilKit)`): NativeInkSheetView,
│   │   │                         #   NativeInkCanvasRepresentable (PKCanvasView + PKToolPicker), NativeInkExporter
│   │   └── Resources/
│   │       └── BridgeScript.js   # Injected at document start (main frame only, exact origin)
│   └── PocketAgent/              # Minimal @main entry point with WindowGroup(for: WindowLaunchRequest.self)
└── Tests/
    └── PocketAgentCoreTests/     # XCTest suite (URL validation, store CRUD/reorder, OriginGuard, health probe,
                                  #   DeepLinkRouterTests, BridgeMessageTests, AppLockPolicyTests,
                                  #   AssetPrefetcherTests, NativeChromeTests, HardwareKeyRouterTests,
                                  #   NativeInkTests, NativePdfInkTests, NativePushTests, HeadlessClientTests,
                                  #   VoiceMemoStagingTests, QuickLookTests, CommandPaletteTests,
                                  #   DropPayloadValidatorTests, OfflineNotesCacheTests,
                                  #   WidgetAndLiveActivityTests, WidgetInteractivityTests,
                                  #   WatchCompanionTests, VoiceModeTests, SpokenCuePolicyTests,
                                  #   OnDeviceSpeechPolicyTests, AttentionInboxTests, QRPairingTests,
                                  #   HomeQuickActionsTests, HandoffManagerTests,
                                  #   DiagnosticsSnapshotTests, StandByWidgetModelTests,
                                  #   MacCompanionTests, MeetingRecorderStoreTests,
                                  #   PocketAgentEntitiesTests, GitDiffParserTests,
                                  #   TerminalMacroStoreTests, NativeFastPathTests,
                                  #   MTLSChallengePolicyTests, ICloudProfileSyncTests,
                                  #   HostColorTagTests, RouteHandoffQRTests,
                                  #   NativePromptQueueStoreTests, OnDeviceSummaryPolicyTests,
                                  #   NativeNotesClientTests, NativeStudyDeckStoreTests,
                                  #   NativeFileBrowserAndOpsTests, NativeTerminalTests,
                                  #   NativeSessionLauncherTests, NativeMissionControlStoreTests,
                                  #   NativeUsageClientTests, NativeNotesAndDocsBatch8DTests,
                                  #   WorkspaceSplitAndWorktreeTests, NativeBrowserTests, ...)
```

### Key shell behaviors

- **Native PDFView + PencilKit 120 Hz PDF Annotator & Apple Pencil Pro Gestures (PA-355, `FreeDev` / `FreeRelease` / `PaidRelease`, iPad only, zero paid entitlements):**
  - **Core Geometry, Vector Round-Trip & Staging (`Sources/PocketAgentCore/NativePdfInk.swift`):** Foundation-only bidirectional coordinate transforms (`PdfInkCoordinateTransform`, `PdfPageGeometry`) between unrotated bottom-left `PDFPage` crop-box coordinates (including non-zero origins), upright normalized `[0, 1]` coordinates, `InkNotebookView` Schema v2 top-left PDF points, and zoomed per-page `PKCanvasView` overlays across `0° / 90° / 180° / 270°` rotations and zoom scales. Reuses PA-336's `NativeInkNormalizer` via `PdfInkVectorCodec` to preserve existing stroke IDs, emit tombstones for erased strokes, round-trip W3C `tiltX`/`tiltY` ↔ PencilKit altitude/azimuth, and convert cleanly to/from `.annotations/` Schema v1 (`NoteAnnotationInkV1Data`) and Ink Notebook Schema v2. `PdfInkTempStaging` validates `%PDF-` headers and the 50 MiB cap (`PdfInkLimits.maxPdfBytes`), isolates downloaded PDFs under `<tmp>/PocketAgentPdfInk/<uuid>/` with iOS file protection, and wipes them immediately on close, cancel, save, App Lock, logout, or server switch.
  - **Synchronized Per-Page `PKCanvasView` & Apple Pencil Pro Gestures (`Sources/PocketAgentUI/NativePdfInkView.swift`):** Guarded strictly under `#if canImport(PDFKit) && canImport(PencilKit)` (`capabilities.pdfInk = true` on iPad only; `false` on iPhone, macOS, and regular browsers). Downloads authenticated same-origin vault PDFs via ephemeral `URLSession` (`OriginGuard` + cross-origin redirect refusal + `MTLSChallengeHandler` + WebView cookies, `urlCache = nil`), attaches per-page transparent `PKCanvasView` overlays via `PDFPageOverlayViewProvider` for 120 Hz predicted-touch ink and native palm rejection (gating drawing per page via `PdfPageSeedTracker` while remote seeds load so existing strokes are never lost, merging additively with `seedComplete: false` on transient fetch failure, and restricting the tool picker to the whole-stroke vector eraser while also respecting `PKStroke.maskedPathRanges` as defense-in-depth so erased segments never reappear on save; partial-stroke splitting remains available in web `InkNotebookView`), and wires `UIPencilInteraction` (iPadOS 17.5+ squeeze) to a compact PocketAgent action palette (**Highlight → Annotate**, **Ask AI about circled region**, **Fast AI Translate**, **Tool Picker**) while preserving native hover preview and double-tap eraser toggle. Strictly denied and wiped while App Lock is active (`AppLockPolicy.allowsNativePdfInkPresentation`, `allowsNativePdfInkDownload`, `allowsPencilProSqueezeAction`).
  - **Web Round-Trip & Non-Destructive Sidecar Sync (`apps/web/src/notes/native-pdf-ink.ts`, `InkNotebookView.tsx`, `NotesVaultPage.tsx`):** Exposes `openNativePdfInk` / `pocketagent:native-pdf-ink-result` (strict no-op in regular browsers) in PDF-backed `InkNotebookView` notebooks and standalone vault PDFs (e.g. Knowledge Studio arXiv papers). Never modifies underlying `.pdf` bytes; saves per-page strokes to `<name>.ink/page-NNNN.json` (aligned 1:1 in desktop Chrome `InkNotebookView`) and Highlight → Annotate / ink sidecars to `.annotations/` with `baseVersion` 409 retry and read-only invalid-sidecar refusal.

- **Native Fleet Admin Console — PA-224 Device Approval, Host Health/Restart, Closed-Enum Agent CLI Updater & Zero-Secret Providers/MCP Inspector (PA-403, `FreeDev` / `FreeRelease` / `PaidRelease` / `PocketAgentMac`, zero paid entitlements):**
  - **PA-224 Pending Device Approval (`NativeDeviceApprovalClient.swift`, `NativeDeviceApprovalView.swift`):** Reachable from `ServerSwitcherView`, `AttentionInboxView`, `NativeFleetAdminView`, and `PocketAgentMac` Settings → **Fleet Admin**. Looks up `XXXX-XXXX` codes strictly on the root origin (`POST /api/auth/device/lookup`, JSON body only), shows device label, raw User-Agent, IP, and live expiry countdown, lists/revokes active sessions via SHA-256 public IDs, and requires explicit human + fresh `LAContext` biometric/passcode confirmation before approving or denying (never auto-approving).
  - **Host Health, Drain/Restart & Closed-Enum CLI Updater (`NativeFleetAdminClient.swift`, `NativeFleetAdminView.swift`, `MacFleetAdminView.swift`):** Renders Hub/standalone host online status, protocol compatibility vs semver drift badges, active sessions, drain state, and per-host `HostColorTag` safety badges. `POST [/h/<hostId>]/api/admin/restart` sends strictly `{ force }` ONLY behind a 2-step destructive confirmation flow, and post-restart polling probes live `GET [/h/<hostId>]/health` requiring proof of a new process (uptime reset or observed down-then-up). Closed-enum CLI updates (`claude`, `codex`, `opencode`, `agy`, `pi`) stream live SSE progress scoped strictly per host (discarding stale cross-host responses on Hub host switch) and never send raw executables or argv.
  - **Zero-Secret Providers, Models & MCP Health Inspector (`NativeProvidersHealthView.swift`):** Read-only view of configured LLM providers, custom Claude profiles, default models, and outbound MCP server connection health (`connected`/`degraded`/`cooldown`/`disabled`/tool count) with `ZeroSecretRedactor` scrubbing secret patterns from URLs, errors, and logs. Strictly memory-only and wiped immediately on App Lock, logout (including `PocketAgentMac`), server switch, or deletion.

- **Native Markdown Quick-Editor & Personal Annotations, Knowledge Studio Import Triage Queue & Native Document Workspaces Browser (PA-402, `FreeDev` / `FreeRelease` / `PaidRelease`, zero paid entitlements, reuses existing `/api/notes/vaults/:id/*` & `/api/doc-workspaces*` endpoints):**
  - **Native Markdown Quick-Editor & Personal Annotations (`NativeNoteEditorStore.swift`, `NativeNoteEditorView.swift`, `NativeAnnotationsClient.swift`):** Toggles inside `NativeNoteReaderView` (`Read` ↔ `Quick Edit`) with a CJK/IME-safe syntax-tinted Markdown text view (`NativeMarkdownIMESyncPolicy`), formatting toolbar (Headings, `- [ ]` task, live `[[wikilink]]` autocomplete from cached vault index, code fences, on-device voice dictation), and `baseVersion` optimistic concurrency that parks HTTP `409` conflicts for explicit Reload vs Keep-Mine resolution (strictly matching `(vaultID, hostID, path)`, preserving dirty drafts and parked conflicts across vault/Hub-host switches with Resume/Discard banners and explicit discard confirmations while wiping unconditionally on App Lock/logout/server switch/deletion, recording exact sent wire snapshots on save, and never writing under `.obsidian/`). Loads color-coded personal Highlights & Remarks (`GET/POST/PATCH/DELETE [/h/<hostId>]/api/notes/vaults/:id/annotations`), enforces read-only invalid-sidecar guards, and offers 1-tap **Ask Vault AI** pre-fill with the quoted anchor (never auto-sending).
  - **Knowledge Studio Import Triage Queue (`NativeImportTriageClient.swift`, `NativeImportTriageView.swift`):** Swipeable triage deck and list view inside `NativeNotesBrowserView` and `AttentionInboxView` backed by `/api/notes/vaults/:id/imports*` (`GET`, `POST .../sync`, `PATCH .../batch`, `POST .../classify`, `POST .../materialize`, `GET .../jobs/:jobId`) to approve, skip, restore, re-target, classify, and materialize queued clips, PDFs, and meeting transcripts with local transition validation and live job progress.
  - **Native Document Workspaces Browser (`NativeDocWorkspacesClient.swift`, `NativeDocWorkspacesView.swift`):** Added to `NativeHomeView` over `/api/doc-workspaces*` (`GET`, `/files`, `/search`, `/files/preview`, `/files/download`) for sanitized folder browsing, instant search, and 1-tap native `QuickLookPresenter` preview (with Apple Pencil Markup on PDFs/images and per-preview temp-dir wipe on dismiss or App Lock). All editor drafts, annotations, import queues, and document workspace caches stay strictly in memory and wipe immediately on App Lock, logout, server switch, or deletion.

- **iPad & Mac Side-by-Side IDE Workspace Inspector Split Pane & Native Git Worktree Manager (PA-401, `FreeDev` / `FreeRelease` / `PaidRelease` / `PocketAgentMac`, zero paid entitlements, reuses existing `/api/projects/worktree*` endpoints):**
  - **Docked Side-by-Side Inspector Split Pane (`WorkspaceSplitLayout.swift`, `NativeWorkspaceSplitView.swift`, `MacWorkspaceInspectorView.swift`):** Toggled via one-tap toolbar button or `⌘⌥I` inside `NativeChatView`, `NativeTerminalView`, and `MacShellWindowView` (key-window-scoped on macOS). Renders a resizable side-by-side inspector on regular-width iPad (landscape & portrait wide) and macOS—clamping split ratios (`0.35...0.72`) and persisting only non-secret tab/ratio preferences per device class—and collapses cleanly to a sheet on compact iPhone and narrow iPad Split View. Hosts embedded **Live Git Diff** (auto-refresh on chat turn completion, line-tap **Ask Agent** pre-fill only — never auto-sending), **Workspace Code Reader** (inline search/preview with line-tap **Ask Agent** pre-fill), **Paired PTY Terminal** (attaching to or launching a workspace shell with `skipPermissions: false`), and **Session Artifacts**.
  - **Native Git Worktree Manager (`NativeWorktreeClient.swift`, `NativeWorktreeManagerView.swift`, `MacWorktreeManagerView.swift`):** Accessible from `NativeHomeView` project context menus, `NativeNewSessionSheet`, `NativeWorkspaceSplitView`, and `PocketAgentMac` (with Hub target-host picker and visible host badge). Shows active worktrees, branch names, dirty/ahead/behind status, and live session occupancy (respecting the one-agent-per-working-tree invariant); supports creating a branch/worktree and launching a session from the host's loaded agent list (with `forcesSkipPermissions` disclosure when forced, and exact `prefillCwd` preservation for sessionless worktrees without silently switching repos); and gates local and remote branch deletions behind explicit destructive confirmation dialogs showing exact branch names and dirty-file warnings. Strictly memory-only and wiped immediately on App Lock, logout, server switch, or deletion.

- **Native 60 fps Shared Browser Live Viewer & Human-Help Handoff (PA-400, `FreeDev` / `FreeRelease` / `PaidRelease`, zero paid entitlements, reuses existing `/api/browsers*` & `/api/browser/:id/ws?v=1` endpoints):**
  - **Screencast Client & Memory-Only Store (`NativeBrowserClient.swift`, `NativeBrowserStore.swift`):** Connects directly to cookie/Hub-authenticated `/api/browsers*` and `/api/browser/:id/ws?v=1` via `OriginGuard` + `SameOriginRedirectDelegate` (`urlCache = nil`, same-origin `Origin` + `Cookie` headers). Keeps strictly a single in-memory JPEG frame (`currentFrame`, zero disk/cache/log persistence) wiped immediately on dismiss, backgrounding while locked, App Lock, logout, server switch, or deletion. Routes all outbound events through one serial FIFO `AsyncStream` per connection, grows exponential reconnect backoff (`0.5 s` → `10 s`) until the first server `hello`/`frame` arrives, halts on fatal close codes (`4403`/`4404`/`4001`), maps handshake HTTP `401` to `.unauthorized` (re-login required, zero retries), and forwards strictly explicit manual user interactions (never automating CAPTCHAs or clicks).
  - **Native Touch Viewer & Handoff Wiring (`NativeBrowserView.swift`):** Renders the live shared Chromium viewport with `1x–5x` pinch-to-zoom, clamped pan, accurate `pageScaleFactor`-aware tap mapping, Scroll/Drag toggle, soft & hardware keyboard forwarding (`UIKeyInput` proxy + quick-key bar), host safety color badge, compact Back/Forward/Reload/URL/Keyboard toolbar, 1-tap **Full Web View** fallback, and a prominent **"Done — Hand Back to Agent"** button resolving `POST /api/browsers/:id/help/:helpId`. Wired into inline `browser_help_request` cards in `NativeChatView`, `AttentionInboxView`, `NativeMissionControlView`, and `NativeHomeView`.

- **Unified 120 Hz Native Global Search across Fleet Chat Transcripts & Notes Vaults (PA-399, `FreeDev` / `FreeRelease` / `PaidRelease` / `PocketAgentMac`, zero paid entitlements, zero new backend endpoints):**
  - **Parallel Search Client & Memory-Only Store (`NativeGlobalSearchClient.swift`, `NativeGlobalSearchStore.swift`):** Queries existing cookie/Hub endpoints (`POST [/api/hub]/api/transcripts/search`, `GET [/h/<hostId>]/api/transcripts/search/status`, `POST [/api/hub]/api/notes/search`) in parallel with 200 ms debounce, cancellation, `OriginGuard` + `SameOriginRedirectDelegate`, structured filter chips (scope `All | Chats | Notes`, Hub host, agent, vault, date window, sort), safe plain-text `<mark>…</mark>` snippet parsing, and partial-host / partial-source failure resilience. Strictly memory-only (never written to `UserDefaults`, disk, Spotlight, or logs) and wiped immediately on dismiss, App Lock, logout, server switch, or deletion.
  - **Global Search UI, Jump-to-Turn & `⌘⇧F` Integration (`NativeGlobalSearchView.swift`, `MacGlobalSearchView.swift`):** Launchable from `NativeHomeView` toolbar/search entry, `⌘K` Command Palette (*"Search all transcripts & notes…"*), and `⌘⇧F` (`HardwareKeyCatalog` + `PocketAgentMenuCommands`, key-window-scoped on `PocketAgentMac`; blocked while App Lock is active). Displays grouped transcript & note results with highlighted snippets, `HostColorBadgePill`, timestamps, and 1-tap jump straight into the matched turn in `NativeChatView` (persisting pending jump targets across closed/reopened chats) or matched note in `NativeNoteReaderView` (with 1-tap *Full Web View* / *Full Editor* fallbacks).

- **Native SwiftUI Agent Mission Control (Kanban), New Session/Chat Launcher & 120 Hz Usage & Quota Rings (PA-393, `FreeDev` / `FreeRelease` / `PaidRelease`, zero new backend endpoints):**
  - **Native New Session / New Chat Launcher (`NativeSessionLauncher.swift`, `NativeNewSessionSheet.swift`):** Launchable from `NativeHomeView` toolbar (`+ New Session` / `+ New Chat`), project context menus, and `NativeMissionControlView`. Uses existing authenticated `/api/{workspaces,capabilities,agents,planner/workspaces,planner/models,projects}`, `POST /api/sessions`, `POST /api/planner/chats`, and `POST /api/projects/worktree` endpoints (and `/h/<hostId>/...` on Hub) via `OriginGuard` + `SameOriginRedirectDelegate`. Chooses Host, Workspace/Worktree, Agent (`claude`, `codex`, `gemini`, `agy`, `shell`, or Pocket Agent), Transport (`structured` vs `terminal`), Model, and optional in-memory initial prompt, routing directly into `NativeChatView`, PA-394 `.terminalSession` (`NativeTerminalView`), or `WKWebView`. Strictly enforces `skipPermissions == false` by default with explicit disclosure banners (never quietly enabled).
  - **120 Hz Agent Mission Control / Kanban (`NativeMissionControlStore.swift`, `NativeMissionControlView.swift`):** Accessible from `NativeHomeView` and the Bottom Dock **Agents** tab in Fast-Path mode (with 1-tap **Full Web** toggle). Buckets standalone and Hub coding sessions & Pocket Agent chats into **Needs You** (pinned at top), **Running** (live elapsed timer + model badge), and **Idle / Recent** columns (segmented/swipeable on iPhone, 3-column board on iPad, with Hub host filter pills). Supports fail-closed inline explicit **Allow / Deny** on approval cards (zero timers, never auto-approving, HTTP `409` → Full View), **Stop** with confirmation dialog, and 1-tap Open / PTY / Diff / Files.
  - **120 Hz Usage & Quota Rings (`NativeUsageClient.swift`, `NativeUsageView.swift`):** Fetches and aggregates `GET [/h/<hostId>]/api/usage` (cleanly ignoring unknown providers), rendering crisp concentric SwiftUI rings matching `UsageBar.tsx` in `NativeHomeView`'s header card with tap-to-expand detail sheet (`NativeUsageDetailSheet`) showing per-provider windows, live reset countdowns, and spend/token breakdown. All launcher, Mission Control, and usage state is strictly memory-only and wiped immediately on App Lock, logout, server switch, or deletion.

- **Native 120 Hz SwiftUI/CoreText PTY terminal renderer (PA-394, `FreeDev` / `FreeRelease` / `PaidRelease`, zero new backend endpoints):**
  - **Pure-Swift VT100/ANSI Buffer & Direct PTY WebSocket Client (`TerminalBufferEngine.swift`, `NativeTerminalClient.swift`):** Connects directly to existing cookie-authenticated `WS [/h/<hostId>]/api/ws?v=21` (`attach`, `input`, `resize`, `signal`, `detach`, `ping`/`pong` with `afterSeq`+`epoch` replay on `NetworkPathObserver` recovery, `OriginGuard` + `SameOriginRedirectDelegate` + mTLS). Supports VT100/xterm-256color/24-bit truecolor rendering matching `#0b0e13` GitHub Dark, alternate screen buffer (`vim`/`tmux`/`htop`), bracketed paste, write-only OSC 52 clipboard toast + light haptic (refusing `?` reads, never logging payloads), exact `cols × rows` resize negotiation, and a 5,000-line strictly memory-only circular scrollback buffer wiped immediately on dismiss, App Lock, logout, server switch, or deletion.
  - **120 Hz CoreText Terminal View & Touch Ergonomics (`NativeTerminalView.swift`):** Full `#0b0e13` dark chrome + automatic white status bar, `9...28 pt` pinch-to-zoom (`TerminalPinchQuantizer`), hardware keyboard pass-through (`Esc`, `Ctrl+C/D/Z/L/R`, arrows, `Tab`, `Meta`), native `UIInputView` accessory unifying `TerminalMacroBarView` + 1-finger Touch Trackpad without WebView overlap, Native Touch Selection Mode (long-press or **Select** freezes scrollback into a colorized `UITextView` with native handles/loupe + detected URL/commit-hash quick-copy chips), top toolbar (`Select`, `Pad`, `Diff`, `Wake`, `Web` 1-tap `xterm.js` fallback, `QR`, `Stop` confirm dialog), and opt-in **Native PTY Terminal** toggle in `ServerSwitcherView` (default ON when Native Fast-Path is enabled, switchable anytime).

- **Native Workspace File Browser, syntax-highlighted Code Reader, CI Build Log Viewer & Cron/Webhook Ops Console (PA-395, `FreeDev` / `FreeRelease` / `PaidRelease`):**
  - **Workspace File Browser & Code Reader (`NativeFileBrowserClient.swift`, `NativeCodeReaderView.swift`):** Accessible from `NativeHomeView` projects, `NativeChatView`, `TerminalMacroBarView` (**Files**), and `NativeDiffViewerView` over read-only, strictly `resolveWorkspacePath`-contained `GET [/h/<hostId>]/api/sessions/:id/{files,file}` and `/api/workspaces/{files,file}` (`<= 256 KiB`, `Cache-Control: no-store`, cookie/Hub-only, skipping `.git/`/`node_modules/` and rejecting escaping symlinks, binary files, and `.env`/secret key files). Features iPad split-view / iPhone push tree navigation, breadcrumbs, fuzzy filename search, syntax-highlighted read-only code reading with line numbers, wrap toggle, copy snippet, and tap-any-line **Ask Agent** pre-filling `NativeChatView` / `PromptBox` without ever auto-sending.
  - **CI Build Log Viewer & Cron/Webhook Ops Console (`NativeOpsClient.swift`, `NativeCiLogView.swift`, `NativeCronWebhooksView.swift`):** Searchable CI build failure log stream (`GET [/h/<hostId>]/api/ci/agent-builds/:id/logs`, `no-store`) with Jump-to-Error chip, Copy Excerpt, and 1-tap **Send Failure to Agent** (accessible from `AttentionInboxView` and Ops Console). Cron & Webhook Console (`GET /api/cron/jobs`, `/runs`, `PATCH /api/cron/jobs/:id`, `POST /api/cron/jobs/:id/run`, `GET /api/webhooks`, `/deliveries`) supports host filtering, run/delivery history, pause/resume (strictly `{"enabled": ...}`, never altering `skipPermissions`), and explicit confirmation before manual runs while never revealing webhook secrets. All caches are strictly memory-only and wipe immediately on dismiss, App Lock, logout, server switch, or deletion.

- **Online + offline Native Fast-Path Notes Reader & 120 Hz Knowledge Studio Flashcards (PA-396, `FreeDev` / `FreeRelease` / `PaidRelease`):**
  - **Native Notes Reader (`NativeNotesClient.swift`, `NativeNotesBrowserView.swift`, `NativeNoteReaderView.swift`):** Accessible from `NativeHomeView`'s Notes Vaults section and Fast-Path bottom dock (`Home | Notes | Study`), reusing existing `/api/notes/vaults`, `/tree`, `/index/notes`, `/note`, `/tasks/toggle`, `/capture`, and `/search` endpoints (zero new backend endpoints) with automatic `OfflineNotesCache` fallback when offline. Features an adaptive folder tree, instant search, light-mode Markdown reader (YAML frontmatter pills, aligned GFM tables, dark `#0B0E13` syntax-tinted code cards with 1-tap Copy, foldable Obsidian callouts, native Obsidian wikilink navigation, live tappable `- [ ]` checkboxes with `baseVersion` 409 conflict auto-reload), Quick Append Bullet / dictation / voice memo bar (online capture or `OfflineCaptureQueueStore` offline), and persistent 1-tap **Full Editor / Ink** handoff into the exact note in the pre-warmed `WKWebView`. Strictly obeys the `.obsidian/` no-write/read-only invariant, persists to disk ONLY when PA-352's opt-in **Cache Recent Notes Offline** toggle is enabled, and wipes memory immediately on App Lock, logout, server switch, or deletion.
  - **120 Hz Swipeable Flashcard & Study Deck (`NativeStudyDeckStore.swift`, `NativeFlashcardStudyView.swift`):** Launchable from `NativeNotesBrowserView`, `NativeNoteReaderView`, `AttentionInboxView` (*Due Reviews*), and upgraded `OfflineReaderView` (which now shares `NativeNoteMarkdownView` and 1-tap Full Editor handoff). Loads due Knowledge Studio lessons (`GET .../learning/status` + cached metadata) into a 120 Hz swipeable 3D-flip card stack with subtle haptics, progress bar, and explicit **Again / Hard / Good / Easy** buttons; syncs immediately via `PATCH .../learning/mastery` when online or queues into `OfflineStudySyncQueue` when offline (handling `409 version_conflict` with explicit user confirmation).

- **Dogfooding UI overlap polish, native Prompt Queue & draft recovery, per-host safety color badges, zero-secret route QR handoff & opt-in iOS 26+ Apple Intelligence summaries (PA-397, `FreeDev` / `FreeRelease` / `PaidRelease`):**
  - **Overlap-free `< Native Home` bar & automated `x86sim-qa.mjs check-overlaps`:** Dedicated 38 pt `nativeReturnHeaderBar` above `WebShellView` eliminates iPad/iPhone collisions with web `.tab-bar`, `.topbar`, and detached `.floating-sidebar-panel`; `x86sim-qa.mjs` adds `webChromeBounds` and AABB `check-overlaps` (`--self-test` + live `ax_inspect` & JSON inputs).
  - **Native Prompt Queue & in-memory draft recovery (`NativePromptQueueStore.swift`, `NativeChatView.swift`):** Shows queued follow-up prompts above the composer with edit/reorder/force/cancel backed by existing Pocket Agent & `PromptQueueService` endpoints, and recovers unsent per-session drafts strictly in RAM while unlocked (immediately wiped on App Lock, logout, server switch, or deletion).
  - **Per-host safety color badges (`HostColorTag.swift`, `HostColorBadgeView.swift`):** Optional 6-color non-secret tag (`Blue`, `Green`, `Amber`, `Red`, `Purple`, `Slate`) per server and Hub host (preserved in `ICloudProfileSync`), rendered across headers, return bar, approval cards, and `TerminalMacroBarView`.
  - **Zero-secret route QR handoff (`RouteHandoffQR.swift`, `RouteHandoffQRView.swift`):** **Share View as QR** in `ServerSwitcherView`, `NativeChatView`, `NativeDiffViewerView`, and the return bar generates strictly `pocketagent://handoff?url=<origin>&route=<#/...>` QRs (zero tokens, cookies, prompts, or secrets; denied while locked).
  - **Opt-in on-device Apple Intelligence summaries (`OnDeviceSummaryPolicy.swift`, `OnDeviceSummaryService.swift`):** Default-OFF toggle in `ServerSwitcherView` guarded by `#if canImport(FoundationModels)` + `@available(iOS 26, macOS 26, *)` + `SystemLanguageModel.default.isAvailable` for 1-tap memory-only summaries of terminal error logs, Git diffs, and offline/voice notes (denied while locked, never auto-sending or executing actions).

- **Automated `x86sim` visual/UI regression suite, mTLS client-certificate auth & `PaidRelease` iCloud non-secret profile/macro sync (PA-365):**
  - **Automated `x86sim` QA harness (`scripts/x86sim-qa.mjs`, `FreeDev`):** Dependency-free Node ESM script (no `package.json` under `apps/ios/`) that starts an isolated throwaway scratch server (`POCKETAGENT_DATA_DIR` outside workspace roots, deterministic `fake-claude` structured session + live PTY shell session), exposes deterministic `web_eval` DOM/color/contrast/dock probes (`AgentPage` `#ffffff` surface & WCAG AA contrast >= 4.5 on inline `<code>`, pinned prompt bar, and `PromptBox`; `.terminal-page--pty` `#0b0e13` dark surface; `NativeBottomDockView` clearance & hiding in Chat/Terminal and when soft keyboard opens), inspects captured PNGs with zero-dependency `node:zlib`, scans Diagnostics summaries for zero leaked secrets/cookies, and writes screenshots + JSON pass/fail report under gitignored `apps/ios/build/qa-report/`.
  - **Optional mTLS client-certificate auth (`MTLSChallengeHandler.swift`, `ClientIdentityStore.swift`, `ServerOnboardingView.swift`; `FreeDev` + `PaidRelease`):** Import a `.p12` / `.pfx` client identity per `ServerProfile` via Files.app (`UIDocumentPickerViewController`) + passphrase prompt into the device-only Keychain (`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`, `kSecAttrSynchronizable = false` — never synced to iCloud, never exported/logged, passphrase zeroed via `memset_s`). Reference-counts shared Keychain `SecIdentity` items across server profiles (`MTLSIdentityLifecyclePolicy.shouldDeleteKeychainIdentity`, so removing one profile never breaks another sharing the same `.p12`) and revokes only stale-origin identities on URL edit (`MTLSIdentityLifecyclePolicy.shouldRevokeStoredIdentity`, preserving a replacement `.p12` re-imported before Save). Handles `NSURLAuthenticationMethodClientCertificate` in both `WKNavigationDelegate` (`PocketWebViewController` + macOS `MacShellWindowView`) and all native `URLSession` clients (`HealthProbe`, `HeadlessClient`, `AttentionInbox`, `OfflineCaptureQueue`, `WidgetSummary`, `NativeFleetClient`, `NativeChatClient`, `SessionDiffAPIClient`, `MeetingRecorderStore`, `QuickLookPresenter`, `AssetPrefetchRunner`, `RemotePushManager`, `LiveActivityManager`, `SharedContainerCoordinator.refreshCaptureHints`, and `ShareComposeView`) strictly matching exact `OriginGuard` `(https, host, port)` while preserving standard OS TLS server-trust verification. **Share Extension Keychain decision:** `FreeDev`/`FreeRelease` stay 100% free of `keychain-access-groups` and omit Share Extension; `PaidRelease` (`PocketAgentPaid` + `PocketAgentShareExtension` + `PocketAgentWidgetsExtension`) shares `$(AppIdentifierPrefix)com.shifamily.pocketagent.shared` (passed as `kSecAttrAccessGroup` by `ClientIdentityStore`). If an mTLS profile's identity is inaccessible from the Share Extension process (tracked via non-secret `SharedServerSnapshot.mtlsProfileIDs` or TLS `-1205`/`-1206` errors), `ShareComposeView` fails fast with an explicit *"open PocketAgent to send"* message instead of failing silently.
  - **Multi-device iCloud non-secret profile & macro sync (`ICloudProfileSync.swift`, `ICloudProfileSyncManager.swift`, `Resources/PocketAgent-PaidRelease.entitlements`; `PaidRelease` only):** Guarded strictly under `#if PAID_RELEASE` with `com.apple.developer.ubiquity-kvstore-identifier` ONLY in `PocketAgent-PaidRelease.entitlements` (`FreeDev`/`FreeRelease` stay 100% free of iCloud entitlements). Opt-in **Sync Server List & Macros via iCloud** toggle in `ServerSwitcherView` (default **OFF** with explicit privacy disclosure, blocked while App Lock is active) merges ONLY normalized `ServerProfile` URLs + display labels and custom `TerminalMacroStore` snippets via deterministic last-write-wins, preserving explicit macro drag reorder (`sortOrder`/`orderUpdatedAtEpochMs`), recording tombstones for removed custom macros on `resetToDefaults()`, and pruning tombstones after 30 days (`ICloudSyncMerger`). **Profile reconciliation & unsent-data preservation policy (`ServerLifecycleCleanupPolicy`):** same-URL (normalized origin + path) iCloud ID differences keep the existing local profile ID via device-local canonical ID aliasing (treated as a rename with zero delete cleanup so mTLS certificates and local state are never wiped); same-origin label/path edits revoke and discard nothing; true deletions and real origin changes (local or iCloud-synced) revoke credentials and read-only caches (mTLS cert, cookies, push, cached note bodies, hints, entity cache, Spotlight, Command Palette, Handoff, WebKit cache) while **never silently deleting** unsent offline captures, active or pending meeting audio recordings, or queued Knowledge Studio study updates — instead detaching them to their original server label & origin so they can never flush to a different origin and stay visible for Export Audio / explicit user Discard. Strict zero-secret schema validation (`ICloudSyncSchemaGuard`, sharing `TerminalMacroValidator.looksLikeSecret` 1:1 with local macro validation so locally accepted macros are never silently dropped) guarantees cookies, session IDs, tokens, APNs tokens, mTLS identities, Spotlight indexes, notes, transcripts, and offline captures are never written to iCloud.
- **Redesigned Wide iPad Mac-Style Layout, Shared Chat, Session Tabs, Inspector & Default-On for iPad (PA-442..PA-446, `FreeDev` / `FreeRelease` / `PaidRelease`):**
  On regular-width iPad windows (`IPadWideShellView`, `Sources/PocketAgentUI/IPad/`, `Sources/PocketAgentUI/SharedChat/`), PocketAgent launches directly into the quiet macOS-aligned native layout (**Native Fast-Path Home & Chat** and **Native PTY Terminal** are **ON by default on iPad only**, respecting any prior explicit opt-out in `UserDefaults` via `object(forKey:) != nil`; iPhone remains **OFF** by default and compact/narrow iPad windows keep `NativeHomeView` unchanged). Includes the Mac-aligned sidebar (`IPadWideSidebarView` + pinned `IPadSidebarUsageFooterView`), one-row toolbar (`IPadWideToolbarView`), shared Mac/iPad streaming chat (`MacNativeChatView` + `IPadSharedChatHostView` with offline Mermaid & KaTeX — clean `xtool`/`x86sim` builds require `apps/ios/scripts/stage-macos-renderers.sh` after `pnpm install`), per-window session tabs (`IPadSessionTabBarView` + shared `MacSessionTabStore`, 48 pt capsule track / 52 pt total height with ≥ 44 pt tap & close targets), 5-tab docked/sheet Workspace Inspector (`NativeWorkspaceSplitView` `.wideIPad` + `IPadWorkspaceInspectorInfoView` with ≥ 44 pt drag divider, trackpad column-resize pointer, and portrait sheet deferred-action queue), non-clashing Mac hardware keyboard shortcuts in iPadOS menus and the hold-`⌘` HUD (`⌃⌘S` sidebar, `⌥⌘I` inspector, `⌘T`/`⌘W`/`⌘⇧[`/`⌘⇧]` tabs, `⌘⇧N`/`⌥⌘N`/`⌥⌘K`/`⌥⌘V`/`⌥⌘R` New actions, `⌘⇧D` Diff, `⌘⇧O` Files, `⌥⌘W` Full Web — all blocked under App Lock), ≥ 44×44 pt touch targets on iOS/iPadOS (`chatPlatformTouchTarget()`, no-op on macOS), adaptive Light/Dark/Increase Contrast/Reduce Transparency/Reduce Motion/Dynamic Type on wide iPad (`SceneAppearanceWindowHost` `.unspecified` + dynamic `PocketTheme` tokens, while iPhone and compact iPad stay `.light` with a fixed-white `LaunchBackground` launch screen except dark Voice Mode/terminal surfaces), pre-render per-target store resolution on iPad (iPhone stays on single non-pooled stores) preserving active sessions, live streams, drafts, in-RAM scroll memory, and pooled terminal scrollback across wide ↔ narrow resizes (transient view-local popovers reset on layout-class change), 1-tap Full Web fallback, and automated portrait/landscape QA checks via `apps/ios/scripts/x86sim-qa.mjs check-ipad-wide`.
- **Zero-WebView cold-start native SwiftUI Home/Fleet browser & 120 Hz streaming Chat fast-path (PA-361, PA-446, `FreeDev` / `FreeRelease` / `PaidRelease`):**
  **Native Fast-Path Home & Chat** toggle in `ServerSwitcherView` (`FastPathRouter.swift`, persisting only the boolean preference in `UserDefaults`; **default ON on iPad** when unset, **default OFF on iPhone**, preserving explicit user choices) launches straight into pure SwiftUI Home/Chat (`IPadWideShellView` on regular-width iPad, `NativeHomeView` push stack on iPhone and compact iPad) while silently pre-warming `PocketWebViewController` off-screen after frame 1 for instant 1-tap handoff into PTY terminals, Notes vaults, Ink notebooks, Excalidraw, `/code/`, and Full View (with a compact **Native Home** return trigger). `NativeFleetClient.swift` + `NativeHomeStore.swift` fetch cookie-authenticated Hub (`/api/hub/hosts`, `/h/<hostId>/api/...`) and standalone endpoints via `OriginGuard` + `SameOriginRedirectDelegate` (HTTP `401` hands off cleanly to WebView login and returns automatically on auth), supporting Pending Approvals, Hosts, Coding Agents/Sessions (+ Shells), Pocket Agents, Notes Vaults, Projects, pull-to-refresh, instant local `.searchable`, swipe actions (Pin, Stop with confirmation dialog, Open in Terminal), and context menus (Open Native Chat, Open Full Web View, Open in New iPad Window, View Diff → PA-362 `NativeDiffViewerView`). `NativeChatClient.swift` + `NativeChatStore.swift` + `NativeChatView.swift` / `MacNativeChatView.swift` stream Pocket Agent chats (SSE) and live structured coding sessions (WS `/api/ws?v=21`) with selectable Markdown, syntax-tinted code blocks with 1-tap Copy (+haptic), collapsible Thinking & Tool-Call pills, inline explicit-only Approval Cards (never auto-approving, zero timers, `409`/questions → Full View), a floating Liquid Glass composer (text, on-device dictation/Voice Mode, Photos/Camera, VisionKit Document Scan, Live Text OCR via `/api/attachments`), persistent **Full View** toolbar jump, and **View Diff** / **Ask Agent** pre-fill (never auto-sending). Strictly memory-only (zero transcript or list persistence) and immediately hidden & cleared on App Lock (`AppLockPolicy`), logout, server switch, or deletion.
- **Top-level document & persistent cookies:** Loads the configured Hub/server URL as a top-level document (preserving `X-Frame-Options: DENY` and `APP_CSP`) using `WKWebsiteDataStore.default()`, so `HttpOnly` session cookies (`pocketagent_sid` / `pocketagent_hub_sid`) and sliding expiry survive force-quit and relaunch.
- **Keyboard & gesture compatibility:** Applies `.ignoresSafeArea(.keyboard)` on `WebShellView` so WebKit shrinks `window.visualViewport` cleanly for `useVisualViewportBox` and `MobileKeyBar` without double-shrinking, and disables `allowsBackForwardNavigationGestures` so Notes sidebar swipes and Ink canvas gestures are unaffected.
- **Origin-scoped JS↔Swift bridge:** `BridgeScript.js` is injected via `WKUserContentController` at `.atDocumentStart` (main frame only, outside page CSP `script-src`) tagging `document.documentElement` with `ios-native` (plus `ios-native-ipad` on iPad) on the allowed origin only and exposing `window.__pocketAgentNative` (`platform`, `appVersion`, `serverId`, `capabilities`, `setAudioActive`, `notify`, `openWindow`, `setTerminalFocused`, `openServerSwitcher`, `setAuthenticated`, `openNativeInkSheet`, `openNativePdfInk`, `syncLiveActivity`, `endLiveActivity`, `openDocumentScanner`, `syncSpotlightItems`, `haptic`, `setSwipeBackEnabled`, `setThemeSurface`, `syncNavState`, `showApprovalBanner`, `dismissApprovalBanner`, `syncVoiceState`, `showToast`, `setWindowTitle`, `setKeepAwake`, `openQuickLook`, `syncCommandPaletteIndex`, `syncOfflineNote`, `openVoiceMode`, `announceStatusCue`, `openAttentionInbox`, `openLiveTextScanner`, `setPiPMonitor`, `syncPiPStatus`, `openDiffViewer`, `setTerminalTrackpadMode`; also aliased as `window.pocketAgentNative` on the allowed main-frame origin). `NativeBridgeHandler` validates every message against `frameInfo.isMainFrame == true` and `OriginGuard` (exact active server/Hub origin, rejecting subframes, cross-origin frames, and unsafe/cross-origin URLs). Native → Web events (`pocketagent:native-key`, `pocketagent:navigate`, `pocketagent:native-ink-result`, `pocketagent:native-pdf-ink-result`, `pocketagent:native-scan-result`, `pocketagent:native-live-text-result`, `pocketagent:native-quicklook-result`, `pocketagent:native-spotlight-resync`, `pocketagent:native-command-palette-resync`, `pocketagent:native-drop`, `pocketagent:native-offline-notes-resync`, `pocketagent:native-chrome-action`, `pocketagent:attention-inbox-action`, `pocketagent:native-diff-ask-agent`, `pocketagent:network-change`, `pocketagent:terminal-zoom`) are only dispatched when the committed main-frame URL matches `OriginGuard`. `apps/web/src/native-bridge.ts` is a strict no-op with zero listeners in regular browsers.
- **iPadOS multi-window & breakout routing:** `WindowGroup(id:for: WindowLaunchRequest.self)` opens independent `UIWindowScene`s on iPadOS Split View / Stage Manager sharing `WKWebsiteDataStore.default()` cookies. `window.open` / `target="_blank"` is intercepted in `PocketWebUIDelegate`: same-origin URLs (including `#/breakout/notes/...`, `#/breakout/ink/...`, `#/h/<id>/...`, `/code/`) open a new window on iPad, or an in-app sheet (with *Open in Main* / *Done*) or in-place navigation on iPhone; external `http(s)` links open in `SFSafariViewController`.
- **Hardware keyboard capture, iPad hold-`⌘` Shortcut HUD & native menu bar (PA-335 / PA-349):** `HardwareKeyCatalog` (Foundation-only) and `HardwareKeyRouter` register `UIKeyCommand`s with non-empty `discoverabilityTitle` and `wantsPriorityOverSystemBehavior = true` alongside SwiftUI `PocketAgentMenuCommands` (`.commands` in `PocketAgentApp.swift`) and UIKit `UIMenuBuilder` menus grouped into **PocketAgent**, **Navigation** (`⌘K` Quick Search / Command, `⌘R` Reload, `⌘⇧S` Server Switcher, `⌘[` Back), **Session** (`Esc` Escape, `Ctrl+C` Interrupt, `Ctrl+D` EOF, `Ctrl+Z` Suspend, `Ctrl+L` Clear, `Ctrl+R` History Search), and **Window** (`⌘N` New Window on iPad). Holding **`⌘`** on an iPad Magic Keyboard displays Apple's native shortcut HUD overlay; all menu items and key commands obey `AppLockPolicy` (blocked while locked). While `TerminalPage` holds focus (`setTerminalFocused(true)`), `PocketWKWebView` hides iOS's Undo/Redo/Paste `inputAssistantItem` shortcut bar so `MobileKeyBar` stays unobstructed.
- **VisionKit document & whiteboard scanner (PA-349, `FreeDev` + `PaidRelease`):** `DocumentScannerView.swift` (`#if canImport(VisionKit)`, zero paid entitlements, reuses `NSCameraUsageDescription`) advertises `capabilities.documentScanner` (`VNDocumentCameraViewController.isSupported`) and handles `openDocumentScanner({ requestId, outputFormat: 'pdf' | 'jpeg', maxPages?: number })` (capped at 1..20 pages and 12 MiB total in-memory payload). Scanned pages are normalized and rendered strictly in memory into a multi-page PDF or JPEG page array, returned over `pocketagent:native-scan-result` after re-checking `OriginGuard`, and never written to disk; Cancel leaves UI untouched and App Lock denies opening (or dismisses active scans cleanly). `NotesQuickCaptureSheet` and `PromptBox`'s `AttachButton` picker expose **Scan Document** only when `capabilities.documentScanner === true` (strict no-op in regular browsers).
- **Opt-in on-device CoreSpotlight indexing (PA-349, `FreeDev` + `PaidRelease`):** `SpotlightIndexManager.swift` (`#if canImport(CoreSpotlight)`, strictly on-device with zero iCloud sync and zero paid entitlements) is controlled by the **Index Titles in Spotlight** toggle in `ServerSwitcherView` (off by default, clearly disclosed as on-device only). `syncSpotlightItems({ serverId, items })` (capped at 100 items and 64 KB UTF-8 JSON per sync, with web-side opaque SHA-256 item IDs and lowest-priority tail trimming) indexes **only** non-sensitive titles & opaque `#/...` routes (saved Server/Hub display names, recent Note titles, Project/Workspace names) under per-server `domainIdentifier` `com.shifamily.pocketagent.server.<serverId>`, strictly rejecting payloads containing disallowed body/content/transcript/prompt/secret/terminalOutput fields and skipping individual invalid/oversized/secret-like entries so one bad item never drops valid siblings. While App Lock is active or the toggle is off, `SpotlightSyncState` buffers only the latest validated request per server strictly in memory (never persisted, never indexed while locked) and applies it — plus dispatches an `OriginGuard`-checked `pocketagent:native-spotlight-resync` event — once enabled and unlocked. Disabling the toggle, logging out (`setAuthenticated(false)`), or deleting a server wipes the server's Spotlight domain immediately (`deleteSearchableItems(withDomainIdentifiers:)`), clears buffered syncs, and prevents later server-list edits from re-indexing logged-out servers. Tapping a Spotlight result delivers `CSSearchableItemActionType` into `RootShellView` → `DeepLinkRouter` (deferred in `DeferredUnlockBuffer` until unlock when App Lock is active).
- **Tactile haptics, `html.ios-native` frosted glass, View Transitions & smart swipe-back (PA-347, `FreeDev` + `PaidRelease`):**
  - `HapticsManager.swift` wraps pre-prepared `UIImpactFeedbackGenerator`, `UISelectionFeedbackGenerator`, and `UINotificationFeedbackGenerator`, exposed via `capabilities.haptics = true` and `haptic(style)` over a strict closed enum (`light` | `medium` | `heavy` | `selection` | `success` | `warning` | `error`), denied while App Lock is active and a zero-overhead no-op in regular browsers. Wired into `MobileKeyBar`, `PromptBox` (submit + push-to-talk), `ApprovalSheet`/`PlannerChatPane` approvals & turn completions, `NotesQuickCaptureSheet` clips/captures, tab/segment switches, and Ink shape-snap lock.
  - `BridgeScript.js` adds `ios-native` (and `ios-native-ipad` on iPad) to `document.documentElement` at `.atDocumentStart` on the allowed main-frame origin only (never added by `apps/web`). `apps/web/src/styles.css` scopes frosted-glass surfaces (`-webkit-backdrop-filter: blur(24px) saturate(200%)`, `0.5px` inner specular border, floating capsule geometry) strictly under `html.ios-native` for `PromptBox`, `.transcript-glass-panel`/`.turn-header.pinned.docked` (preserving the single-panel non-nested `backdrop-filter` invariant), `InkFloatingActionBar`, bottom sheets, and dialogs while honoring `prefers-reduced-transparency` and `prefers-reduced-motion`.
  - `useHashRoute.ts` + `apps/web/src/agent/ios-navigation.ts` wrap single-column top-level ↔ detail route transitions with direction-aware `document.startViewTransition` (`cubic-bezier(0.32, 0.72, 0, 1)`, 260 ms) under `html.ios-native` while keeping tab switches, Notes tree selection, Ink drawing, and Terminal interactions instantaneous. `PocketWebViewController` keeps `WKWebView.allowsBackForwardNavigationGestures = false` globally and adds a left-edge `UIScreenEdgePanGestureRecognizer` controlled by `setSwipeBackEnabled(enabled)` (denied while locked, strictly disabled on Notes vaults, Ink notebooks/breakouts, `xterm.js` terminals, `/code/`, and top-level home routes) with a subtle native edge-chevron indicator and `light` threshold haptic dispatching `pocketagent:navigate` (`action: 'back'`).
- **Persistent `URLCache`, asset prefetch, launch crossfade & surface sync (PA-346, `FreeDev` + `PaidRelease`):**
  - Paired with server/Hub immutable asset caching (`Cache-Control: public, max-age=31536000, immutable` on `/assets/*`; `max-age=604800` on `/fonts/*`, `/excalidraw-assets/*`, `/pdfjs-assets/*`, `/icon-packs/*`; `no-store` on `/`, `/sw.js`, `/api/*`, `/h/*`, `/code/*`) and Brotli/Gzip compression (`@fastify/compress`, 1 KB threshold, bypassing SSE, WebSockets, `/code/*`, `/h/*`, and already-compressed binaries), `WebCacheManager.configureSharedCache()` installs a persistent `16 MiB` memory / `100 MiB` disk `URLCache.shared` at app launch without moving `WKWebView` onto a custom `WKURLSchemeHandler` URL.
  - After `index.html` finishes loading on the configured origin (`OriginGuard` enforced), `AssetPrefetcher` extracts same-origin `<script src="/assets/...">`, `<link rel="stylesheet" href="/assets/...">`, `<link rel="modulepreload" href="/assets/...">`, and `<link rel="preload" href="/fonts/...">` URLs (strictly rejecting cross-origin, `/api/*`, traversal, and query URLs) and warms uncached assets via a cookie-free, redirect-blocking `URLSession`. Deleting a server profile evicts its cached assets, and **Clear Web Cache** in `ServerSwitcherView` clears `URLCache.shared` and WebKit's disk/memory/fetch caches while preserving `HttpOnly` login cookies.
  - `LaunchSkeletonView` displays generic PocketAgent-palette placeholder chrome (never stale session or terminal text, hidden whenever App Lock is active) while the initial document commits, crossfading smoothly into `WKWebView` on first paint (honoring Reduce Motion).
  - `setThemeSurface({ surface: 'light' | 'dark' | 'terminal', backgroundHex: '#rrggbb' })` (strict key allowlist & `#RRGGBB` validation, allowed while locked in `AppLockPolicy` as non-UI visual sync, strict no-op in regular browsers) updates `WKWebView.underPageBackgroundColor`, `scrollView.backgroundColor`, container/safe-area backgrounds, and `preferredStatusBarStyle` when entering single-column dark `TerminalPage` (`#0b0e13`) vs light Chat/Notes.
- **Native SwiftUI glass chrome, Voice HUD with AirPods controls & iPad live status pill (PA-348, `FreeDev` + `PaidRelease`):**
  - Uses `.ultraThinMaterial` (with `#available(iOS 26, *) .glassEffect()` where compiled against the iOS 26+ SDK, and opaque high-contrast fallback under Reduce Transparency) via `PocketGlassSurfaceModifier`, driven by Foundation-only state machines in `Sources/PocketAgentCore/NativeChrome.swift` and scene-scoped `NativeChromeStore`.
  - **Privacy-minimal bridge (`capabilities.nativeChrome = true`):** `syncNavState({ routeKind, isHub, activeTab, pendingApprovals, runningAgents, showDock })`, `showApprovalBanner({ approvalId, sessionId, hostId, agentKind, url })`, `dismissApprovalBanner({ approvalId })`, `syncVoiceState({ active, mode, muted, level })`, and Native → Web `pocketagent:native-chrome-action` carry strictly closed enums, bounded counts, opaque IDs, and relative hash routes (never shell commands, diffs, prompts, transcripts, or file paths). All overlays stay hidden and interactive actions are denied while App Lock is active (incoming `showApprovalBanner` events defer until unlock unless dismissed/cleared; logout and server switch clear all state immediately).
  - **`NativeBottomDockView`:** floating glass capsule tab bar (**Home**, **Agents** with live pending-approval red badge, **Notes**, **Hub** when connected to a Hub, integrated **`...`** Server Switcher, and **Quick `+`** opening Notes Quick Capture) on top-level views; collapses automatically with spring animation on Chat, Terminal, Ink/Notes Breakout, or when the soft keyboard opens; sets `html.ios-native[data-native-dock='visible']` via an `OriginGuard`-checked script to reserve matching bottom safe-area clearance (`--ios-native-dock-inset`) strictly while visible.
  - **`ApprovalBannerView`:** spring-animated translucent glass top banner with a `warning` haptic when an approval arrives while viewing Notes, Ink, or another session; displays only fixed generic copy (*"Coding Agent — Approval needed"* / *"Pocket Agent — Approval needed"*) with explicit **Open**, **Allow**, and **Deny** buttons routed through the existing session/planner approval endpoints (never auto-approves, zero timers, HTTP `409` question prompts fall back to opening the session in-app).
  - **`VoiceHUDView` & `AudioSessionManager` (`MPNowPlayingInfoCenter` + `MPRemoteCommandCenter`):** compact floating glass pill with 5 reactive level bars, **Mute/Unmute** (for `gemini-live`, `live-listen`, and `dictation`), and **Stop**; wires `togglePlayPauseCommand`, `pauseCommand`, `playCommand`, and `stopCommand` strictly while a voice lease is held so AirPods stem squeeze and Lock Screen controls mute/unmute or end the voice turn hands-free, and clears Now Playing metadata and remote command targets immediately when the lease releases (while App Lock is active, only mute/stop on an existing lease is permitted — unmuting is denied).
  - **`LiveStatusPillView` (iPad):** draggable, collapsible corner glass status pill rendered in iPad Notes and Ink Breakout windows whenever `runningAgents > 0` or `pendingApprovals > 0` (*"1 agent running"* / *"1 approval waiting"*); tapping opens Agents/Approvals in a second iPad Split View window (or jumps in-place when multi-window is unavailable).
- **Instant reconnect, Bonjour LAN discovery, Stage Manager window titles, OSC52 toast, keep-awake & terminal pinch-to-zoom (PA-350, `FreeDev` + `PaidRelease`):**
  - **Instant network-switch reconnect (`NetworkPathState.swift`, `NetworkPathObserver.swift`):** observes `Network.NWPathMonitor` (`satisfied` ↔ `unsatisfied`, Wi-Fi ↔ cellular ↔ VPN/Tailscale `utun`, including underlying Wi-Fi↔cellular changes beneath an active `utun` tunnel) with 250 ms debounce and dispatches `OriginGuard`-checked `pocketagent:network-change` (`{ online, interfaceType, generation }`, deferred while App Lock is active) on recovery or interface switch. `TerminalConnection` and `ConversationWatchConnection` (`apps/web/src/api/ws-client.ts`) immediately cancel exponential backoff, replace wedged `CONNECTING` sockets, and probe open sockets with `{ type: 'ping' }` (reconnecting with `afterSeq` replay if stale), while SSE hooks (`useVaultEvents`, `useBrowserContext`, `subscribePlannerChatEvents`) reset backoff and reconnect immediately (strict no-op in regular browsers).
  - **Zero-typing Bonjour LAN discovery (`BonjourDiscovery.swift`, `BonjourBrowser.swift`, `ServerOnboardingView.swift`):** adds `NSBonjourServices = ["_pocketagent._tcp"]` and `NSLocalNetworkUsageDescription` to both `Resources/Info.plist` and `Resources/Info-PaidRelease.plist`; browses via `NWBrowser` strictly while `ServerOnboardingView` is open (stopping immediately on dismiss), validates TXT metadata (`role`, `label`, `version`, `proto`, `scheme`, `port`) and URLs (rejecting unsafe schemes/ports/hosts), and renders a **"Nearby on this network"** picker that pre-fills the form and probes `GET /health` without ever auto-connecting (`apps/server` already advertises `_pocketagent._tcp` behind opt-in `POCKETAGENT_MDNS_ADVERTISE=true`; Hub-side advertising remains a follow-up).
  - **OSC52 clipboard toast (`ToastPayload.swift`, `ToastOverlayView.swift`, `osc52.ts`, `create-terminal.ts`):** adds `showToast({ kind: 'clipboard' | 'info' | 'success', message })` (length-capped at 120 scalars, denied/cleared while App Lock is active); OSC52 copies inside the native shell trigger a `light` haptic and a transient frosted-glass pill (*"Copied from terminal"*, auto-dismissing in 1.6 s) without ever logging, persisting, or sending clipboard contents across the bridge.
  - **iPad Stage Manager / App Switcher window titles (`WindowTitleSync.swift`, `window-title.ts`, `App.tsx`):** `setWindowTitle({ title, subtitle? })` strips control characters, caps lengths safely, and updates `UIWindowScene.title`/`subtitle` per scene (e.g. *"Notes · ML Wiki"*, *"homesrv · Claude"*). Allowed as non-UI scene metadata in `AppLockPolicy`, while `WindowTitleStateMachine` and `SceneLockWindowHost` strictly redact to `"PocketAgent"` (empty subtitle) whenever App Lock is active or on logout so locked App Switcher previews never leak session or note titles.
  - **Smart keep-awake (`KeepAwakePolicy.swift`, `KeepAwakeManager.swift`, `ServerSwitcherView.swift`):** manages `UIApplication.shared.isIdleTimerDisabled` through ref-counted leases combining a **Keep Screen Awake** toggle in `ServerSwitcherView` (default off; resets on App Lock, whole-app background, logout, or active server switch/delete) and optional per-scene web leases via `setKeepAwake(active)` / `acquireNativeKeepAwake()` (active voice sessions, or user opt-in on a live terminal or active CI build watch). Observes app-level `UIApplication` background/foreground notifications so minimizing one iPad window never turns off Keep Awake in another visible window; always keeps the idle timer enabled while locked, whole-app backgrounded, or offline while retaining requested web leases in memory (deferring `setKeepAwake(true)` while locked) so unlock/foreground/reconnect re-applies them automatically; permanently clears affected leases on logout, server switch, server delete, per-scene load error, and scene teardown.
  - **Native terminal pinch-to-zoom (`TerminalPinchZoom.swift`, `PocketWebViewController.swift`, `TerminalPage.tsx`, `terminal-font-pref.ts`):** `UIPinchGestureRecognizer` enabled strictly while a PTY terminal is focused or open (`setTerminalFocused(true)` / `routeKind == .terminal`, disabled on Notes, Ink, Chat, `/code/`, and while locked) steps terminal font size in discrete 1 pt increments clamped to `9...28` pt with a `selection` haptic detent per step, emitting `pocketagent:terminal-zoom` so `xterm.js` updates `fontSize`, runs `fit.fit()`, and persists to `localStorage`.
- **Zero-load native Quick Capture & voice memos, headless Siri/Shortcuts `AppIntents`, and Quick Look + Apple Pencil Markup (PA-351, `FreeDev` + `PaidRelease`):**
  - **Zero-load native Quick Capture (`NativeQuickCaptureView.swift`, `VoiceMemoRecorder.swift`, `VoiceMemoStaging.swift`):** launchable immediately from the Bottom Dock `+`, offline `ConnectionBannerView`, Action Button / Shortcut (`OpenNativeQuickCaptureIntent`), or `pocketagent://native-capture` without waiting for `WKWebView` to load or connect. Compact frosted-glass SwiftUI composer supports text/URLs, PhotosPicker, Camera (`UIImagePickerController`), VisionKit document scanning (reusing PA-349), and native `AVAudioRecorder` M4A/AAC voice memos (live elapsed timer + level meter, `AudioSessionManager` lease, stored transiently under `VoiceMemoStagingStore` and deleted immediately after confirmed upload, enqueue handoff, discard, or App Lock). Picks **Notes Clip**, **Daily Note**, **Inbox**, or **Pocket Agent** using cached host/vault hints (`SharedContainerCoordinator`), uploads directly via the Keychain-mirrored session cookie (`SharedSessionKeychain`, using app-private Keychain on `FreeDev` and the shared Keychain access group on `PaidRelease`) with same-origin redirect blocking, or falls back immediately into `OfflineCaptureQueueStore` with a confirmation toast and haptic. Strictly gated by `AppLockPolicy` (`pocketagent://native-capture` is deferred in `DeferredUnlockBuffer` until unlock; open sheets dismiss and discard staged media on lock).
  - **Headless Siri & Shortcuts `AppIntents` (`HeadlessPocketAgentIntents.swift`, `HeadlessClient.swift`):** adds background intents (`openAppWhenRun = false`) calling the active server/Hub via `URLSession` with the stored Keychain session cookie and `SameOriginRedirectDelegate` (refusing cross-origin redirects so the cookie is never sent elsewhere). All headless intents refuse with `"Unlock PocketAgent to continue"` when App Lock is enabled and locked or when signed out, and can never approve tool calls or run raw shell commands:
    - `CaptureToPocketAgentIntent` (text, optional URL, destination `daily` | `inbox` | `clip`): clips/captures directly to cached Notes vaults (`POST /api/notes/vaults/:id/{clip,capture}`) or queues offline via `OfflineCaptureQueueStore`.
    - `CheckPocketAgentStatusIntent`: queries existing counts-only `GET /api/agents/summary` or `GET /api/hub/agents/summary` (Hub) and speaks only aggregate counts (e.g. *"2 agents running, 1 waiting for approval"*) — zero private prompts or commands.
    - `AskPocketAgentIntent` (prompt + optional agent name): creates/reuses a Pocket Agent chat (`GET /api/planner/workspaces`, `POST /api/planner/chats`, `POST /api/planner/chats/:id/messages`), reads SSE frames without ever auto-approving (`permission_request` / `browser_help_request` reports *"Approval needed — open PocketAgent to review."*), and returns a concise Unicode-safe response snippet.
  - **Native Quick Look & Apple Pencil Markup (`QuickLook.swift`, `QuickLookPresenter.swift`, `apps/web/src/agent/quick-look.ts`):** guarded `#if canImport(QuickLook)`, advertises `capabilities.quickLook = true`, and handles `openQuickLook({ requestId, url, filename, mimeType, allowMarkup? })` validated with strict key allowlist, `OriginGuard` same-origin enforcement, `FilenameSanitizer`, and MIME allowlist (denied while App Lock is active). Fetches the authenticated artifact via `URLSession` (reusing WebView cookies, refusing cross-origin redirects, 20 MiB download cap) into an isolated per-preview temporary directory cleaned up immediately on dismiss/lock/teardown, and presents `QLPreviewController`. When `allowMarkup == true` on supported images/PDFs and the user taps Done after annotating, returns the modified file in memory (12 MiB raw cap) over `OriginGuard`-checked `pocketagent:native-quicklook-result` (Cancel leaves UI untouched). Wired into Chat (`SentFileChips`, `PlannerChatPane` artifacts, `SessionArtifactsPanel`) and Notes (`NotesVaultPage` image/PDF preview) as a strict no-op in regular browsers.
- **iPad SwiftUI `⌘K` Command Palette, Split-View drag-and-drop & opt-in Offline Reader (PA-352, `FreeDev` + `PaidRelease`):**
  - **Native SwiftUI `⌘K` Command Palette (`CommandPalette.swift`, `CommandPaletteStore.swift`, `CommandPaletteView.swift`, `apps/web/src/agent/command-palette.ts`):** triggered by `⌘K` via `HardwareKeyCatalog` (falling back to web `⌘K` in embedded sheets where the palette is unavailable), the iPad dock `⌘K` button, or `ServerSwitcherView`. Renders a hardware-composited floating glass modal (`.pocketGlassSurface`, spring animation, full `↑`/`↓`/`⏎`/`⌘⏎`/`Esc` keyboard navigation) with instant fuzzy ranking across saved servers, hosts, recent sessions, notes, Pocket Agents, and built-in quick actions (*Quick Capture*, *Switch Server*, *New iPad Window*, *Open Approvals*, and *Open Offline Reader*). Populated strictly in memory via `syncCommandPaletteIndex({ serverId, items })` (`capabilities.commandPalette = true`, carrying only non-sensitive titles, optional short labels, closed kinds `server|host|session|note|agent|action`, and opaque hash routes; per-item skip, SHA-256 opaque IDs, surrogate-safe 64 KB trimming; deferred strictly in memory while locked and wiped immediately on logout, server switch, or deletion). Routes via `DeepLinkRouter` or opens a new iPad window via `⌘⏎`.
  - **Native iPad Split-View drag-and-drop (`DropPayload.swift`, `DropTargetController.swift`, `apps/web/src/agent/native-drop.ts`):** attaches a `UIDropInteraction` to `PocketWebViewController` accepting raster images (`public.image`, excluding SVG), PDFs (`com.adobe.pdf`), plain text (`public.plain-text`), and HTTP(S) URLs (`public.url`) from Photos, Files, Safari, and Mail (max 5 items, 20 MiB per file / cumulative cap, strict filename sanitization, size-checked before reading into RAM with immediate cleanup of temp copies). Displays a translucent native drop-zone highlight overlay while hovering (strictly denied while App Lock is active or off-origin/`/code/`), handing off in-memory payloads via `OriginGuard`-checked `callAsyncJavaScript` (`pocketagent:native-drop`, `capabilities.nativeDrop = true`, zero raw string interpolation). On Chat (`PromptBox`) attaches images/PDFs or inserts URLs/text into the active draft; on Notes (`NotesVaultPage`) opens lazy `NotesQuickCaptureSheet` pre-filled to clip dropped URLs or stage dropped images/PDFs/text. Strict no-op in regular browsers.
  - **Opt-in Offline Notes & Knowledge Studio Reader (`OfflineNotesCache.swift`, `OfflineNotesStore.swift`, `OfflineReaderView.swift`, `apps/web/src/notes/offline-cache.ts`):** gated behind **Cache Recent Notes Offline** in `ServerSwitcherView` (**OFF** by default with clear privacy disclosure). Scoped per `serverId` (cap 50 recent notes / 10 MiB LRU) inside app-private Application Support with iOS `.completeFileProtection` and `isExcludedFromBackup = true` (never stored in the App Group); wiped immediately on logout, server deletion, or toggle-off. `syncOfflineNote` (`capabilities.offlineNotes = true`) stores strictly Markdown notes & Knowledge Studio lesson metadata (rejecting `.obsidian/`, non-Markdown paths, and disallowed fields; surrogate-safe 56 KB markdown / 64 KB JSON trimming; ignored when off and denied while locked; resynced via `pocketagent:native-offline-notes-resync`). When unreachable, `ConnectionBannerView` offers **Open Offline Reader** (`OfflineReaderView`, dismissed and unreadable while locked) with native SwiftUI Markdown rendering, interactive study checklist, mastery/review updates queued into `OfflineStudySyncQueue` (flushing `PATCH /api/notes/vaults/:id/learning/mastery` with `baseVersion` conflict awareness and `SameOriginRedirectDelegate`), and offline quick-note appends via `OfflineCaptureQueueStore`.
- **Voice & `AVAudioSession`:** `AudioSessionManager` activates `.playAndRecord` (`[.allowBluetooth, .allowBluetoothA2DP, .defaultToSpeaker]`, `UIBackgroundModes: audio`) only while at least one active voice lease is held via `acquireNativeAudioSession()` in `apps/web/src/audio/audio-context.ts` (live-listen, Gemini Live, push-to-talk, note dictation, and TTS playback), deactivating with `.notifyOthersOnDeactivation` when idle or when a scene closes/crashes. Handles AirPods route changes, phone-call interruptions, and media-services resets.
- **Downloads:** `DownloadHandler` implements `WKDownloadDelegate` with sanitized filenames (`FilenameSanitizer`) in isolated temp directories, presenting `UIActivityViewController` (Share Sheet / Save to Files, anchored as a popover on iPad) and cleaning up on dismissal.
- **Deep links & `AppIntents`:** `DeepLinkRouter` maps `pocketagent://` links and `PocketAgentShortcuts` (`AppIntents` for Action Button / Siri / Shortcuts, no paid entitlement) onto `apps/web/src/hooks/useHashRoute.ts` exact hash routes:
  - `Open Agents & Approvals` / `pocketagent://agents` → `#/hub/agents` (Hub), `#/agents` (standalone), or `#/h/<id>/agents` when `host=` is given.
  - `Quick Capture` / `pocketagent://native-capture` → opens the zero-load native Quick Capture & voice memo sheet immediately without waiting for `WKWebView` (deferred while App Lock is active).
  - `Voice Assist` / `pocketagent://voice` → opens the active/preferred Pocket Agent chat and starts or offers Gemini Live / live-listen voice mode (strictly deferred in `DeferredUnlockBuffer` while App Lock is active — never starts the microphone while locked).
  - `Open Daily Note` / `pocketagent://daily-note` → opens `#/notes/<vaultId>?date=today` (using cached vault hints or resolving the first vault on load, deferred while locked).
  - `Quick Capture to Notes` / `pocketagent://quick-capture` → opens `#/` and triggers `NotesQuickCaptureSheet`.
  - Headless Siri / Shortcuts intents (`CaptureToPocketAgentIntent`, `CheckPocketAgentStatusIntent`, `AskPocketAgentIntent`) run in the background (`openAppWhenRun = false`) when unlocked and signed in.
  - `Open Ink Notebook` / `pocketagent://ink` → reopens the last visited `#/breakout/ink/...` (or `#/h/<id>/breakout/ink/...`), opening a new window on iPad.
  - `pocketagent://open?route=<encoded>[&host=<id>]` → navigates to any safe relative hash route (legacy `#/notes-breakout/` and `#/ink-breakout/` aliases are normalized to `#/breakout/notes/` and `#/breakout/ink/`).
  - `pocketagent://switch` opens the Server Switcher; `pocketagent://connect?url=<encoded>&name=<optional>` pre-fills the Add Server form (never auto-connects without confirmation).
- **Local notification fallback & native APNs push (PA-337):** Because `window.Notification` is unavailable inside `WKWebView`, `apps/web/src/agent/notifications.ts` falls back to `nativeBridge.notify(...)` when hidden (background-audio mode) or unfocused (iPad Split View) without affecting desktop/Safari Web Push. On `PaidRelease` builds, `PocketAgentAppDelegate` and `RemotePushManager` register for APNs (storing the opaque hex token in Keychain) and sync it with `POST /api/push/native/{register,unregister}` on login, token refresh, server switch, logout, or server removal. `LocalNotificationService` registers `APPROVAL_CATEGORY` with `Allow` (`.authenticationRequired`), `Deny` (`[.authenticationRequired, .destructive]`), and `Open` (`.foreground`), submitting authenticated lock-screen decisions with `approvalId` directly via `URLSession` (falling back to deep-linking `#/h/<hostId>/s/<sessionId>` when re-auth is needed or no `approvalId` is present; never auto-approving).
- **Origin-scoped media permissions:** `OriginGuard` enforces an exact `(scheme, host, port)` match on the main frame only (rejecting subdomains, mismatched ports, and subframes) for `WKUIDelegate` camera/microphone auto-grant and the JS↔Swift bridge.
- **Server onboarding & switcher:** First-run onboarding validates `http://` / `https://` URLs (stripping trailing slashes, preserving custom ports) and runs a live `GET /health` probe with Hub vs standalone detection and TLS / `POCKETAGENT_COOKIE_SECURE` guidance for plain-HTTP local connections. Tap the draggable floating `...` button on the screen edge (or press `⌘⇧S` on a hardware keyboard) to reload, copy the current URL, switch/add/edit/reorder/delete servers, or toggle optional Face ID / Touch ID App Lock (which renders in a dedicated per-scene window above all sheets/modals, requires device authentication to enable or disable, and enforces `AppLockPolicy` while locked: route/quick-action/prefill deep links and window user activities are deferred in a latest-wins buffer until unlock—never executed while locked, never auto-connecting unsaved `.prefillServer` URLs, and cleared on background/re-lock/disable—while `.openSwitcher` is denied; hardware key commands and UI/capture bridge messages such as `openWindow`, `openServerSwitcher`, `openNativeInkSheet`, `openNativePdfInk`, `openDocumentScanner`, `openQuickLook`, `haptic`, `setAudioActive(true)`, `setTerminalFocused(true)`, and `setSwipeBackEnabled(true)` are denied, `showApprovalBanner` and `syncSpotlightItems` are deferred in memory until unlock (never shown or indexed while locked), whereas non-UI background bridge messages—`notify` whose tap routing stays deferred until unlock, `setAuthenticated`, `syncLiveActivity`, `endLiveActivity`, `setThemeSurface`, `syncNavState`, `dismissApprovalBanner`, `syncVoiceState`, `setAudioActive(false)`, `setTerminalFocused(false)`, and `setSwipeBackEnabled(false)`—pass through).
- **App Transport Security:** `Resources/Info.plist`, `Resources/Info-PaidRelease.plist`, and both extension `Info.plist` files set `NSAllowsLocalNetworking = true` with no `NSExceptionDomains` exceptions (keeping App Store builds free of broad ATS overrides). Per Apple's ATS rules, plain `http://` is allowed only for local/Tailscale IP literals (e.g. `192.168.x.x`, `10.x.x.x`, `100.64.x.y`, `fd7a:...`), unqualified single-label hostnames (including Tailscale MagicDNS short names), and `.local` (mDNS) names — with `POCKETAGENT_COOKIE_SECURE=false` required on the server for plain-HTTP cookies (production/Docker default is `true`). Qualified domains such as `.ts.net`, `.lan`, `.home`, `.home.arpa`, and `.internal` are **not** covered by `NSAllowsLocalNetworking` and require `https://` (for example via `tailscale serve` / `tailscale cert`) or connecting by IP / unqualified name / `.local`.
- **App Group, Keychain access group & offline capture queue (PA-338, `PaidRelease`):** `PocketAgentPaid`, `PocketAgentShareExtension` (`com.shifamily.pocketagent.share`), and `PocketAgentWidgetsExtension` (`com.shifamily.pocketagent.widgets`) share App Group `group.com.shifamily.pocketagent` and Keychain access group `$(AppIdentifierPrefix)com.shifamily.pocketagent.shared`. The App Group stores **only** non-secret `ServerProfile` metadata (`shared-servers.json`), cached host/vault IDs (`capture-hints.json`), counts-only widget snapshots (`widget-summary.json`), and queued offline captures (`capture-queue/`, deleted immediately upon flush/discard). **Terminal logs, chat transcripts, chat titles, and secrets are never written to the shared container.** Session cookies (`pocketagent_sid` / `pocketagent_hub_sid`) are mirrored strictly into the shared Keychain access group (`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`) on `PaidRelease` and cleared immediately on logout or server removal. `OfflineCaptureQueueStore` synchronizes cross-process access with `NSLock` + POSIX `flock` on `capture-queue/queue.lock` (re-reading `queue.json` under the lock on every mutation), prunes orphaned attachment files under the same lock with a 5-minute (300 s) grace period (aborting when the index is corrupt/unreadable), quarantines corrupt `queue.json` files to `queue.corrupt-<epochMs>-<shortUUID>.json` rather than silently resetting to empty, and recovers interrupted uploads only after a 180 s stale window so an active sibling-process upload is not stolen. On `FreeDev` and `x86sim`/`xtool`, `AppGroupContainerResolver` falls back cleanly to a local sandbox folder and `kSecAttrAccessGroup` is omitted.
- **Share Sheet extension (PA-338, `PaidRelease`):** Accepts `http(s)` URLs, plain text (including embedded URLs), images/screenshots, PDFs, and files (up to 5 files, 20 MB each) via an App Store–safe dictionary `NSExtensionActivationRule`. Users pick **Notes Clip** (`POST /api/notes/vaults/:id/clip`), **Daily Note** / **Inbox** (`POST /api/notes/vaults/:id/capture` with `captureId` idempotency and `POST /api/attachments` staging), or **Pocket Agent** (new or live-fetched active chat; chat titles stay strictly in memory). When unreachable or signed out, items queue into the shared App Group container with an immediate toast — preserving the exact `captureID`, any already-created `plannerChatID`, and already-uploaded `uploadedAttachmentID`s (clearing stale IDs on `404` / `attachment_not_found`) so retries after lost responses stay idempotent — and flush automatically (FIFO, deduped, exponential backoff) when PocketAgent reconnects (with a **Pending Captures** sync control inside the Server Switcher whenever items are queued). Connectivity failures (offline, timeout, unreachable host; excluding TLS certificate errors) back off and pause the flush without counting toward the 5-attempt retry cap.
- **Home & Lock Screen interactive widgets & iOS 18+ Control Center / Lock Screen controls (PA-338 / PA-353, `PaidRelease`):**
  - `PocketAgentStatusWidget` supports Lock Screen circular/rectangular and Home Screen small/medium via `AppIntentConfiguration` (`PocketAgentStatusWidgetConfigurationIntent`), backed by existing counts-only authenticated endpoints (`GET /api/agents/summary` standalone, `GET /api/hub/agents/summary` Hub). Displays pending approvals, active coding/Pocket agents, and reachability (`Online`, `Partial`, `Offline`, `Sign in`, `Set up`, `Locked`) — never prompts, commands, or note content, and never one-tap Approve/Deny buttons.
  - **Interactive Refresh (`RefreshPocketAgentSummaryIntent`):** iOS 17 `Button(intent:)` wired through Foundation-only `WidgetSummaryRefreshCoordinator` (`WidgetInteractivity.swift`) using `OriginGuard` + `SameOriginRedirectDelegate` (never sending the Keychain session cookie across origins), `SharedAppLockStateChecker` (fail-closed refusal and zeroed counts when App Lock is enabled and locked or signed out), 15 s manual-refresh throttling (clock-skew safe), and sanitized error/offline feedback before calling `WidgetCenter.shared.reloadTimelines(ofKind:)`.
  - **Quick Capture & optional Pinned Shortcut:** opens `pocketagent://native-capture` (`WidgetDeepLinks.nativeCaptureURL()`) and lets the user pin ONE safe read/open action from a closed allowlist (`None` default, `Open Approvals` → `pocketagent://agents`, `Open Daily Note` → `pocketagent://daily-note`, or `Open Ink Notebook` → `pocketagent://ink`).
  - **iOS 18+ Control Center & Lock Screen corner controls (`Extensions/WidgetExtension/PocketAgentControls.swift`):** guarded `#if canImport(WidgetKit) && canImport(AppIntents)` and `@available(iOS 18.0, *)` inside `PocketAgentWidgetBundle` (keeping the iOS 17.0 deployment target and `FreeDev`/`Package.swift` unaffected): `QuickCaptureControl` (`pocketagent://native-capture`), `VoiceAssistControl` (`pocketagent://voice`), and `AgentsStatusControl` (`pocketagent://agents`). Each control only opens the app via `OpenURLIntent` — never running actions or opening the microphone while locked (App Lock enforcement stays in `RootShellView` via `DeferredUnlockBuffer`).
- **Live Activities & Dynamic Island (PA-338, `PaidRelease`):** `PocketAgentLiveActivityWidget` renders elapsed time and approval highlights for active coding/Pocket Agent turns and progress/outcomes (`queued → running → passed/failed/cancelled`) for CI Build Watch runs. `apps/web/src/agent/live-activity.ts` starts/updates/ends activities from `AgentPane`, `PlannerChatPane`, `App`, and `DesktopShell` (strict no-op outside the native bridge; fixed generic titles `Coding Agent`, `Pocket Agent`, `CI Build`; active CI activities capped at 4). `LiveActivityManager` stays Swift 6 `Sendable`-safe (confining `Activity` handles inside `nonisolated static` helpers and passing only `activityID: String` across tasks), observes `Activity.pushTokenUpdates`, and registers tokens with `POST /api/push/native/live-activity/{register,unregister}` (cookie/Hub only, refused for external tokens and `/mcp`, cleared on logout/revocation/12 h TTL; Hub normalizes omitted or `'local'` `hostId` to its default host registry ID). Remote APNs updates reuse the Phase 2A ES256 HTTP/2 / stateless relay channel (`apns-push-type: liveactivity`, topic `<bundleId>.push-type.liveactivity`, deduplicating identical consecutive updates) and are driven directly by lifecycle transitions (`PushService.emitLiveActivity` and named `event: live-activity` SSE frames on `/api/push/events` to connected Hubs) independently of Web Push notification rules — including approval resolved → `running`, turn complete/exit even when clients are attached, and CI state changes including expiry to `no-build` and `>= 10%` running progress deltas. Payloads send **only** fixed generic `statusLabel` strings, closed-enum phases, and numeric counts/timestamps — never commands, diffs, prompts, titles, branch names, or file paths.
- **Apple Watch companion app, complications, wrist Approve/Deny & voice capture (PA-354, `PaidRelease` only):**
  - Pure-SwiftUI watchOS 10+ companion (`apps/ios/WatchApp/`, zero WebView, zero credentials) wired strictly into `PocketAgentPaid` (`PaidRelease`) in `project.yml` as `PocketAgentWatchCore` (compiling only `WatchCompanion.swift`), `PocketAgentWatchApp` (`com.shifamily.pocketagent.watchkitapp`), and `PocketAgentWatchWidgets` (`com.shifamily.pocketagent.watchkitapp.widgets`), leaving `FreeDev` and `Package.swift`/`xtool` completely unaffected.
  - **Privacy-minimal `WatchConnectivity` pairing (`WatchCompanion.swift`, `WatchPhoneCoordinator.swift`, `WatchConnectivityBridge.swift`):** Versioned envelope (`v == 1`, closed `WatchMessageType`, strict key allowlists, 16 KiB cap, 12-card cap, per-item bad-card skipping, secret/command rejection) relays only counts-only summaries, reachability, opaque server labels, and minimal pending approval cards (`approvalId`, generic `"Coding Agent"` / `"Pocket Agent"`, sanitized `hostLabel`) — never terminal logs, transcripts, commands, file bodies, cookies, tokens, or Keychain secrets. The Watch never talks to a server directly; iPhone retains the latest summary in memory to resync upon session activation/reachability and pushes an immediate empty/neutral/locked context on App Lock engage, logout, server switch, or server delete.
  - **Complications (`WatchComplication.swift`):** Supports `accessoryCircular`, `accessoryRectangular`, and `accessoryInline` with counts-only pending approvals & running agents, showing a locked/neutral state whenever iPhone App Lock is active or no data has synced.
  - **Wrist Approve/Deny (`WatchApprovalDetailView.swift`):** Tapping a card in `WatchStatusView` opens an explicit confirmation screen with **Allow** (watchOS 11+ `handGestureShortcut(.primaryAction)` double-tap on Allow only) and **Deny** — never auto-approving, never timing out into Allow, and never placing Allow/Deny on the list or complications. iPhone refuses fail-closed when App Lock is locked or signed out, enforces 120 s expiry & nonce replay protection, checks `approvalId` membership in the active pending set, verifies `serverId`/origin binding via `NativePushServerMatcher`, and submits through existing `/api/sessions/:id/permissions/:requestId` or `/api/planner/chats/:id/approvals/:approvalId` with `SameOriginRedirectDelegate`.
  - **Wrist Voice Capture (`WatchVoiceCaptureView.swift`):** Uses watchOS 10+ native `TextField` dictation to send a surrogate-safe, code-point-capped (2,000 scalars) note over `WCSession` to iPhone's `OfflineCaptureQueueStore` (**Daily Note** or **Inbox**), refusing while App Lock is locked or signed out.
- **Full-screen native Voice Mode, AirPods spoken status cues & on-device offline dictation (PA-356, `FreeDev` + `PaidRelease`):**
  - **Full-screen Voice Mode (`VoiceMode.swift`, `VoiceModeView.swift`, `apps/web/src/native-bridge.ts`, `apps/web/src/audio/`):** Dedicated full-screen native SwiftUI overlay launched from the `VoiceHUDView` expand button, `NativeBottomDockView` waveform trigger, Home Screen App Icon Quick Action / `OpenVoiceModeIntent` (`pocketagent://voice-mode`), or `window.__pocketAgentNative.openVoiceMode(...)` (`capabilities.voiceMode = true`, denied while App Lock is active). Renders a 120 Hz reactive orb & harmonic radial waveform (`TimelineView` + `Canvas`, honoring Reduce Motion) driven by live mic (`level`) and assistant playback (`playbackLevel`) updates over `syncVoiceState`, a strictly in-memory bounded active-turn caption feed (cleared immediately on close, lock, logout, server switch, or session end — never persisted to disk, `UserDefaults`, or logs), giant eyes-free tap-anywhere Push-to-Talk / Interrupt control, large Mute and End buttons, turn-boundary haptics (`light` on speech start, `success` on turn complete, `warning` on pending approval), and an automatic `KeepAwakeManager` native lease while open.
  - **Opt-in AirPods spoken status cues (`SpokenCuePolicy.swift`, `SpokenCueService.swift`, `ServerSwitcherView.swift`):** Gated behind **Announce Status on Headphones** in `ServerSwitcherView` (strictly **OFF** by default, plus an optional **Allow Cues While App Locked** sub-toggle, also **OFF** by default). When enabled, authenticated, unlocked (or explicitly opted into locked cues), connected to wired or Bluetooth headphones (`.headphones`, `.bluetoothA2DP`, `.bluetoothHFP`, or `.bluetoothLE` only — never built-in speaker/receiver), and no active voice/dictation audio lease is held, speaks strictly generic fixed templates via `AVSpeechSynthesizer` with `.duckOthers` background-music ducking: *"Agent finished"* / *"Agent finished on \<hostLabel\>"*, *"Approval needed"* / *"Approval needed on \<hostLabel\>"*, *"Build failed"*, and *"Build passed"*. Rejects raw shell commands, prompts, file paths, diffs, secrets, and disallowed bridge fields (`announceStatusCue`, `capabilities.spokenCues = true`); stops immediately if headphones unplug or a voice session starts.
  - **On-device offline speech-to-text (`OnDeviceSpeechPolicy.swift`, `OnDeviceSpeechRecognizer.swift`, `Info.plist`, `Info-PaidRelease.plist`):** Guarded with `#if canImport(Speech)` (zero paid entitlements; declares `NSSpeechRecognitionUsageDescription` in both plists). Prefers `SFSpeechAudioBufferRecognitionRequest.requiresOnDeviceRecognition = true` when supported on device and explicitly discloses when the on-device model is unavailable rather than silently shipping audio to Apple cloud. Wired into **Zero-Load Native Quick Capture** (`NativeQuickCaptureView.swift`, offline dictation into note text even in Airplane Mode) and the **Native `⌘K` Command Palette** (`CommandPaletteView.swift`, voice search), coordinating single-mic ownership via `AudioSessionManager` (`AudioMicOwnershipState`) and stopping immediately on cancel, background, or App Lock.
- **Apple Handoff Continuity, VisionKit Live Text OCR, iPad pointer/external display polish & FreeDev PiP mini-monitor (PA-358, `FreeDev` + `PaidRelease`):**
  - **Apple Handoff Continuity (`HandoffManager.swift`, `Info.plist`, `Info-PaidRelease.plist`, `ServerSwitcherView.swift`):** Declares `NSUserActivityTypes = ["com.shifamily.pocketagent.view-route"]` in both plists and is gated behind an opt-in **Share Active Route via Handoff** toggle in `ServerSwitcherView` (**OFF** by default). Publishes `NSUserActivity` (`isEligibleForHandoff = true`, `webpageURL` = active same-origin `#/...` route, fixed generic title such as `"PocketAgent — Notes"` or `"PocketAgent — Session"`) strictly when enabled, authenticated, connected, and unlocked — never embedding tokens, cookies, credentials, prompts, or terminal content (rejecting sensitive query parameters, `/code/` paths, and secret-like segments). Immediately calls `resignCurrent()` and `invalidate()` on App Lock, logout, disconnect, server switch/delete, or toggle-off. Incoming Handoff activities route via `RootShellView` → `DeepLinkRouter` and validate against saved `ServerStore` profiles via `OriginGuard` (never auto-connecting unknown URLs, deferred in `DeferredUnlockBuffer` until unlock while App Lock is active).
  - **VisionKit Live Text camera OCR (`LiveTextScanner.swift`, `LiveTextScannerView.swift`, `apps/web/src/agent/live-text-scanner.ts`):** Guarded with `#if canImport(VisionKit)` using `DataScannerViewController` (reuses `NSCameraUsageDescription`, zero paid entitlements). Advertises `capabilities.liveTextScanner` whenever `DataScannerViewController.isSupported` and camera authorization is `.notDetermined` (fresh install) or `.authorized` (hidden when `.denied`, `.restricted`, or unsupported); `openLiveTextScanner({ requestId, mode: 'text' | 'barcode' | 'all' })` requests `AVCaptureDevice.requestAccess(for: .video)` off-main when undetermined, then re-checks App Lock, request ID, busy state, and `isAvailable` before presenting (returning a requestId-correlated `denied`/`unavailable` result if blocked), with live tap-to-capture and **Capture All** controls delivering sanitized text strictly in memory over `OriginGuard`-verified `pocketagent:native-live-text-result` (never written to disk, denied/dismissed while App Lock is active, strict no-op in regular browsers). Wired into `PromptBox` (`AttachButton` menu + standalone button when `!canAttach`) and `NotesQuickCaptureSheet`.
  - **iPad trackpad pointer effects & external display polish (`Theme.swift`, `ExternalDisplayLayout.swift`, `DownloadHandler.swift`, `WebUIDelegate.swift`):** Adds `.pocketPointerEffect(.lift / .highlight)` across interactive SwiftUI glass controls (`NativeBottomDockView`, `ApprovalBannerView`, `VoiceHUDView`, `VoiceModeView`, `LiveStatusPillView`, `CommandPaletteView`, `AttentionInboxView`, and the floating `...` control) and adaptive `ExternalDisplayLayout` metrics so Stage Manager and wide external-display windows avoid cramped fixed-width overlays and anchor sheets and `UIActivityViewController` popovers cleanly inside safe bounds.
  - **FreeDev PiP floating mini-monitor (`PiPStatusPolicy.swift`, `PiPStatusMonitor.swift`, `LiveStatusPillView.swift`, `AudioSessionManager.swift`):** Guarded `#if canImport(AVKit)` (zero paid entitlements; `FreeDev` + `PaidRelease` compatible). Opt-in toggle on the iPad `LiveStatusPillView` and Agents headers (`capabilities.pipStatusMonitor`, `setPiPMonitor`, `syncPiPStatus`) renders a 480×160 in-memory status canvas into `AVSampleBufferDisplayLayer` + `AVPictureInPictureController.ContentSource` displaying strictly fixed generic labels (`"Coding Agent · Running 1m 20s"`, `"Approval Needed"`, `"CI Build · Running/Failed/Passed"`) — never capturing screen or terminal content. Tears down immediately when idle, when App Lock engages, on logout, or on server switch/delete; `AudioSessionManager.setPiPPlaybackLease` uses `.playback` + `.mixWithOthers` only when no voice/mic lease is held so voice sessions always take priority.
- **On-device Diagnostics & Network Inspector sheet (`FreeDev` + `PaidRelease`) and iOS StandBy desk monitor widget (`PaidRelease`, PA-359):**
  - **Diagnostics & Network Inspector (`DiagnosticsSnapshot.swift`, `DiagnosticsView.swift`, `ServerSwitcherView.swift`):** Accessible from `ServerSwitcherView` → **Diagnostics** (`AppLockPolicy.allowsDiagnosticsPresentation` denies opening and dismisses immediately while App Lock is active, and `RootShellView`'s shared sheet coordinator cleanly dismisses Diagnostics before presenting Inbox, Quick Capture, Voice Mode, deep links, or notifications). Displays four strictly sanitized sections with zero secrets, cookies, raw tokens, `Authorization` headers, terminal logs, transcripts, or note content:
    - **Connectivity & Server:** origin-only active server URL (`DiagnosticsSanitizer.originOnly`), Hub vs standalone mode, live `/health` probe status & round-trip latency (`HealthProbeSuccess.latencyMs`), server vs app version, live `NWPathMonitor` state (`Wi-Fi` / `Cellular` / `VPN/Tailscale` / `Wired` / `Offline`), and interface-switch/recovery reconnect counter (`NetworkPathObserver.reconnectCount`).
    - **Cache & Offline:** `URLCache.shared` memory/disk usage + prefetch cache hits for the current launch (`WebCacheManager.urlCacheHitCount`), `AssetPrefetcher` last run status, active-server-scoped `OfflineCaptureQueueStore` count (`ScopedCaptureQueueCounts`) with **Retry Now** and confirmation-gated **Discard** (plus a separate label for captures queued on other servers), and `OfflineNotesCache` note count & byte size with **Clear Cache**.
    - **Push & Capabilities:** active `BuildTier` (`FreeDev` / `FreeRelease` / `PaidRelease`), `UNUserNotificationCenter` authorization status, APNs registration state with strictly an 8-hex-character prefix (`a1b2c3d4…`) + active-server-scoped last-registered timestamp (never the full device token), active Live Activity count (`LiveActivityManager.activeActivityCount`), and enabled native capabilities (`haptics`, `pencilKit`, `documentScanner`, `liveTextScanner`, `quickLook`).
    - **Copy Sanitized Summary:** one-tap copy of a deterministic, defense-in-depth scrubbed plain-text bug-triage report (`DiagnosticsSnapshot.formattedSanitizedReport()` + boundary-anchored `DiagnosticsSanitizer.scrubReportText`).
  - **iOS StandBy Desk Monitor Widget (`StandByWidgetModel.swift`, `Extensions/WidgetExtension/PocketAgentStandByWidget.swift`, `PaidRelease` only):** Registered in `PocketAgentWidgetBundle` alongside `PocketAgentStatusWidget` (keeping `Package.swift` and `FreeDev` completely unaffected). High-contrast, oversized-typography `systemSmall` and `systemMedium` layouts inspect `@Environment(\.showsWidgetContainerBackground)` and `@Environment(\.widgetRenderingMode)` to drop opaque card slabs, emphasize border strokes, apply `.widgetAccentable(...)` to hero urgency cues, and pair distinct SF Symbols with fixed uppercase badges so StandBy Night Mode's monochrome red tint remains immediately legible. Maps counts-only `WidgetSummarySnapshot` (extended with backward-compatible counts-only CI build totals from existing `/api/ci/agent-builds` / `/api/hub/ci/agent-builds` endpoints—counting unseen failures via `unseenFailedCount`/`unseen`, checking Hub `hosts[].status` so unreachable/unavailable hosts with zero reported failures never turn into `"CI OK"` while failures from `ok` hosts stay visible, discarding all repo/branch/title strings, and tracking `ciStatusKnown`/`ciFetchedAt` so failed/incomplete CI fetches retain the same server's prior known status with age or hide the CI badge) onto `approval-needed` / `ci-failed` / `running` / `idle` / `offline` / `locked` states with zero private strings, reuses PA-353's `RefreshPocketAgentSummaryIntent` (reloading both status and StandBy timelines), and deep-links to `pocketagent://inbox` (approvals / CI failures) and `pocketagent://agents` (fleet overview).
- **Native PencilKit ink latency spike (PA-336, iPad opt-in):** `Sources/PocketAgentUI/PencilSpike/` (`NativeInkSheetView`, `NativeInkCanvasRepresentable`, `NativeInkExporter`) is guarded with `#if canImport(PencilKit)` (and requires zero paid entitlements, so `FreeDev` stays free Apple ID compatible). `capabilities.pencilKit` is `true` only on iPad when `PencilKit` is importable, exposing an experimental **Native Ink** entry in `InkNotebookView`'s floating action bar and a sketch button in `NotesQuickCaptureSheet` (hidden / strict no-op in regular browsers and on iPhone). On **Done**, the drawing is rasterized purely in memory to a high-DPI 8-bit sRGB PNG (base64, `data:image/png;base64,...` compatible with `APP_CSP`) plus optional normalized vector stroke JSON (coordinates, pressure, W3C `tiltX`/`tiltY` derived from `altitude`/`azimuth`, tool metadata, compatible with `InkNotebookStroke`) and returned over `pocketagent:native-ink-result` after re-checking `OriginGuard`. Raw drawings are **never** written to disk; **Cancel** (or dismissing/switching servers) discards the `PKDrawing` immediately without mutating the open note.
- **Crash-safe background Meeting & Lecture recorder & dynamic `AppEntity` Siri/Shortcuts pickers (PA-363, `FreeDev` / `FreeRelease` / `PaidRelease`):**
  - **Long-form Meeting & Lecture recorder (`MeetingRecorderStore.swift`, `LongFormAudioRecorder.swift`, `MeetingRecorderView.swift`):** Opens from `ServerSwitcherView` → **Meeting Recorder**, `NativeQuickCaptureView` → **Meeting**, `pocketagent://meeting-recorder`, or `OpenMeetingRecorderIntent`. Reuses `UIBackgroundModes: audio` and coordinates single-mic ownership via `AudioSessionManager` (`.meetingRecorder`) to record 5–90 minute meetings/lectures with the screen locked. Writes sequential 5-minute truncation-tolerant AAC-in-CAF (`.caf`) chunks (capped at 120 minutes total / 128 MiB disk budget) inside app-private staging (`FileProtectionType.completeUnlessOpen`, `isExcludedFromBackup = true`) backed by an atomic `manifest.json` (deferring manifest read failures while the device is locked without quarantining or sweeping orphans, reloading on `protectedDataDidBecomeAvailable`, and quarantining `manifest.corrupt-*` only on JSON decode failure) so OS kills, battery drops, and phone-call interruptions (auto-pause on `.began`, resume or close chunk cleanly on `.ended`) never lose completed segments. On stop, `NetworkPathObserver` reconnect, or device unlock (`protectedDataDidBecomeAvailable`) when App Lock is unlocked, OS protected data is available, and the active server matches the recording's originating server profile (refusing cross-server uploads and re-checking App Lock & protected-data availability dynamically before every chunk/ingest/follow-up step), transcodes chunks sequentially in memory to 16 kHz mono PCM16, treats file-open/permission errors as retryable while keeping audio intact, replaces confirmed corrupt crash-recovered segments with `"[audio segment N unrecoverable]"` when other segments decode (never auto-deleting non-crash chunks or saving placeholder-only notes when zero chunks decode), uploads chronologically to `POST /api/voice/transcribe` (per-chunk `Idempotency-Key` headers, continuity prompt tails, idempotent partial-failure retry, and HTTP 413 sub-slice fallback), stitches timestamped Markdown into the chosen Notes vault (**Daily Note** / **Notes Inbox** with deterministic ordered multi-part splitting under the `128 Ki` char cap, or **Knowledge Studio `raw/`**), optionally triggers a follow-up prompt (*"Summarize & extract action items"*) to a vault-attached Pocket Agent (never auto-approving edits), and deletes all local audio chunks immediately upon confirmed upload or explicit discard (with **Retry**, **Export Audio**, and **Delete** controls in **Pending Recordings**). Strictly gated by `AppLockPolicy` while allowing an already-running background recording to stay active safely until unlocked/stopped without leaking transcript text.
  - **Dynamic `AppEntity` Siri & Shortcuts pickers (`PocketAgentEntityCache.swift`, `PocketAgentEntities.swift`, `HeadlessPocketAgentIntents.swift`):** Exposes real Hub Hosts (`PocketAgentHostEntity`), Pocket Agents (`PocketAgentBotEntity`), and Notes vaults (`PocketAgentVaultEntity`) via `AppEntity` + `EntityStringQuery`, backed strictly by sanitized non-sensitive metadata (`id`, `displayName`, `kind`, optional host label) refreshed on foreground and cleared immediately on logout, server switch, or server delete. Upgrades `CheckPocketAgentStatusIntent`, `CaptureToPocketAgentIntent`, and `AskPocketAgentIntent` to accept typed `AppEntity` pickers and return structured text outputs for Apple Shortcuts chaining while preserving never-auto-approve and `AppLockPolicy` refusal when locked or signed out.
- **App icon:** `Resources/Assets.xcassets/AppIcon.appiconset/AppIcon.png` is an opaque 1024×1024 icon generated from `apps/web/public/apple-touch-icon.png`'s `#0b0b0d` palette and matching `>_` prompt geometry (no alpha channel or pre-rounded corners, since iOS applies its own mask).

---

## Workflow 1: `x86sim` simulators on `homesrv` (Linux)

The Swift 6.4.4 / iOS SDK / `xtool` toolchain lives on `homesrv`, not inside the agent container. See [docs/architecture/ios-app.md](../../docs/architecture/ios-app.md) for the full toolchain reference.

Use the `x86sim` MCP server with the absolute path to `apps/ios` (under `/data/homes/stoneshi/src`, which maps identically on host and container):

1. **Check toolchain readiness:** `dev_status` (`ready_sim: true`).
2. **Stage offline Mermaid & KaTeX renderers (optional, required for rendered iPad diagrams/math):**
   Because `mermaid.min.js` (~5.5 MB) and inlined KaTeX assets are gitignored under `apps/ios/Sources/PocketAgentUI/Resources/RichRenderers/`, a clean `xtool`/`x86sim` build falls back to showing raw source until staged. Run once after `pnpm install` at the repo root (worktrees automatically fall back to the main checkout's `apps/web/node_modules`, or pass `POCKETAGENT_WEB_NODE_MODULES=...`):
   ```bash
   apps/ios/scripts/stage-macos-renderers.sh
   ```
3. **Compile only:** `dev_build(project="<repo>/apps/ios", platform="ios")`.
4. **Run unit tests:** `xctest_run(spm="<repo>/apps/ios", phone="iphone")`.
5. **Build, install, launch & smoke-test:**
   - `dev_test(project="<repo>/apps/ios", phone="iphone")`
   - `dev_test(project="<repo>/apps/ios", phone="ipad")`
6. **Test against a scratch server:** `localhost` inside the simulator points to `homesrv`, not the container. Start a throwaway PocketAgent server bound to `0.0.0.0` with a temporary `POCKETAGENT_DATA_DIR` and `POCKETAGENT_COOKIE_SECURE=false`, then connect to `http://<container-ip>:<port>` (check `hostname -i`).
7. **Inspect & verify:** Use `snapshot`, `screenshot`, `sim_orientation` (`portrait` / `landscapeLeft` on iPad), and `app_terminate` + `app_launch` to confirm session cookies survive force-quit.

Build artifacts (`.build/`, `build/`, `xtool/`) are gitignored (and ignored by `eslint.config.js`) and excluded from Docker contexts. Never call `dev_ship` or pass `accept_risk` on Linux.

### Automated `x86sim` visual & UI regression QA suite (PA-365)

Run the dependency-free QA harness against a throwaway scratch server and live `x86sim` simulators (`iphone` and `ipad`, portrait & landscape):

```bash
# 1) Start an isolated throwaway scratch server (outside workspace roots, deterministic fake-claude + PTY shell):
node apps/ios/scripts/x86sim-qa.mjs start-server &
QA_SRV=$!

# 2) Print the repeatable MCP/homesrv runbook & deterministic web_eval DOM probes:
node apps/ios/scripts/x86sim-qa.mjs runbook
node apps/ios/scripts/x86sim-qa.mjs probes

# 3) Inspect captured simulator screenshots (zero-dependency PNG pixel checks) & scan Diagnostics for zero leaks:
node apps/ios/scripts/x86sim-qa.mjs inspect-png apps/ios/build/qa-report/iphone-structured-chat.png --expect=light-chat
node apps/ios/scripts/x86sim-qa.mjs inspect-png apps/ios/build/qa-report/iphone-pty-terminal.png --expect=dark-terminal
node apps/ios/scripts/x86sim-qa.mjs inspect-png apps/ios/build/qa-report/iphone-app-lock.png --expect=lock-screen
node apps/ios/scripts/x86sim-qa.mjs check-leaks --text-file=/tmp/diag.txt --token=<scratch-token>

# 4) Write deterministic JSON pass/fail report into gitignored apps/ios/build/qa-report/report.json:
node apps/ios/scripts/x86sim-qa.mjs write-report --input=/tmp/results.json --output=apps/ios/build/qa-report/report.json

# 5) Stop ONLY the scratch server by exact PID (never pkill -f dist/server.js):
kill "$QA_SRV"
```

All generated PNGs and `report.json` live under gitignored `apps/ios/build/qa-report/`.

### Pre-`mbp` `PAID_RELEASE` compile sanity check (Linux / `x86sim`)

Because `Package.swift` omits `-D PAID_RELEASE` and the extension targets to keep `FreeDev` free of paid entitlements,
you can catch Swift 6 / `ActivityKit` / `WidgetKit` compile errors before moving to `mbp` by staging two temporary
`xtool` packages inside gitignored `apps/ios/build/paid-check/` (separate packages because `PocketAgent` and
`PocketAgentWidgetBundle` each declare `@main`) and compiling them with `x86sim dev_build`:

```bash
# Run from the repository root (must live under /data/homes/stoneshi/src so homesrv sees it)
rm -rf apps/ios/build/paid-check
mkdir -p apps/ios/build/paid-check/app/Sources apps/ios/build/paid-check/widget/Sources

# 1) App + ShareExtension check (with -D PAID_RELEASE)
cp -a apps/ios/Sources/PocketAgentCore apps/ios/Sources/PocketAgentUI apps/ios/Sources/PocketAgent \
  apps/ios/build/paid-check/app/Sources/
mkdir -p apps/ios/build/paid-check/app/Sources/ShareExtensionCheck
cp apps/ios/Extensions/ShareExtension/*.swift apps/ios/Sources/PocketAgentUI/SharedSessionKeychain.swift \
  apps/ios/build/paid-check/app/Sources/ShareExtensionCheck/
cp -a apps/ios/Resources apps/ios/xtool.yml apps/ios/build/paid-check/app/
cat <<'EOF' > apps/ios/build/paid-check/app/Package.swift
// swift-tools-version: 6.0
import PackageDescription
let paid: [SwiftSetting] = [.define("PAID_RELEASE")]
let package = Package(
    name: "PocketAgentPaidCheck",
    platforms: [.iOS(.v17)],
    products: [.library(name: "PocketAgent", targets: ["PocketAgent"])],
    targets: [
        .target(name: "PocketAgentCore", swiftSettings: paid),
        .target(name: "PocketAgentUI", dependencies: ["PocketAgentCore"], resources: [.copy("Resources/BridgeScript.js")], swiftSettings: paid),
        .target(name: "ShareExtensionCheck", dependencies: ["PocketAgentCore"], swiftSettings: paid),
        .target(name: "PocketAgent", dependencies: ["PocketAgentUI", "ShareExtensionCheck"], swiftSettings: paid),
    ]
)
EOF

# 2) WidgetExtension + LiveActivityWidget check (with -D PAID_RELEASE)
cp -a apps/ios/Sources/PocketAgentCore apps/ios/build/paid-check/widget/Sources/
mkdir -p apps/ios/build/paid-check/widget/Sources/WidgetExtensionCheck
cp apps/ios/Extensions/WidgetExtension/*.swift apps/ios/Sources/PocketAgentUI/SharedSessionKeychain.swift \
  apps/ios/build/paid-check/widget/Sources/WidgetExtensionCheck/
cp -a apps/ios/Resources apps/ios/xtool.yml apps/ios/build/paid-check/widget/
cat <<'EOF' > apps/ios/build/paid-check/widget/Package.swift
// swift-tools-version: 6.0
import PackageDescription
let paid: [SwiftSetting] = [.define("PAID_RELEASE")]
let package = Package(
    name: "PocketAgentWidgetCheck",
    platforms: [.iOS(.v17)],
    products: [.library(name: "PocketAgent", targets: ["WidgetExtensionCheck"])],
    targets: [
        .target(name: "PocketAgentCore", swiftSettings: paid),
        .target(name: "WidgetExtensionCheck", dependencies: ["PocketAgentCore"], swiftSettings: paid),
    ]
)
EOF
```

Then run `dev_build(project="<repo>/apps/ios/build/paid-check/app", platform="ios")` and
`dev_build(project="<repo>/apps/ios/build/paid-check/widget", platform="ios")` via `x86sim`, and clean up with
`rm -rf apps/ios/build/paid-check`. This verifies Swift 6 compilation against the iOS simulator SDK's `ActivityKit` and
`WidgetKit` modules only — XcodeGen/`project.yml` wiring, entitlements, App Groups, widget/Live Activity rendering,
signing, and TestFlight still require Xcode on `mbp`.

---

## Workflow 2: Xcode on `mbp` (free Apple ID / real device)

Installing onto a physical iPhone or iPad uses Xcode on macOS with the XcodeGen spec in `project.yml`.

### Prerequisites

- macOS with Xcode 16+ (Swift 6 / iOS 17+ SDK)
- [XcodeGen](https://github.com/yonaskolb/XcodeGen): `brew install xcodegen`
- A free Apple ID signed into Xcode (**Settings → Accounts**) — no paid Apple Developer Program membership is required for `FreeDev` (7-day Personal Team provisioning).

### Generate, test, and install

1. **Generate `PocketAgent.xcodeproj` (also stages offline Mermaid & KaTeX renderers for iPad & macOS when `apps/web/node_modules` is installed):**
   ```bash
   cd apps/ios
   ./scripts/generate.sh
   open PocketAgent.xcodeproj
   ```
   `PocketAgent.xcodeproj` is gitignored; re-run `./scripts/generate.sh` after adding or removing Swift files (or after running `pnpm install` at the repo root so `./scripts/stage-macos-renderers.sh` populates gitignored `Sources/PocketAgentUI/Resources/RichRenderers/` for offline iPad and macOS diagram/math rendering).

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

4. **Build and run on a physical iPhone or iPad (Debug or Non-Debug Release, USB or Wi-Fi):**
   - Connect your device via USB **once** (with **Developer Mode** enabled in **Settings → Privacy & Security → Developer Mode**) and trust `mbp`.
   - **Enable Wi-Fi installs (one-time per device):** In Xcode open **Window → Devices and Simulators** (`⇧⌘2`), select your iPhone/iPad, and verify **Connect via network** is enabled (on iOS 17+ / Xcode 15+, CoreDevice enables Wi-Fi pairing automatically on the same LAN once paired via USB). Unplug USB — the device stays visible over Wi-Fi.
   - **Xcode GUI (optimized non-debug build on free Apple ID):** Select the **`PocketAgentFreeRelease`** scheme (`FreeRelease`: `-O`, `wholemodule`, no `DEBUG`, debugger detached, zero paid entitlements) — or `PocketAgent` (`FreeDev`) when debugging — pick your Wi-Fi iPhone/iPad in the destination picker, and press **`⌘R`**.
   - **1-command CLI over Wi-Fi (no Xcode GUI needed):**
     ```bash
     cd apps/ios
     ./scripts/install-device.sh --list                     # list paired Wi-Fi/USB devices & Team IDs
     ./scripts/install-device.sh --device "Stone's iPhone"  # build FreeRelease (-O) & install over Wi-Fi
     ./scripts/install-device.sh --all                      # build once & install onto BOTH iPhone and iPad
     ```
     Pass `--config FreeDev` or `--config PaidRelease` to switch configurations, or `DEVELOPMENT_TEAM=<10-CHAR-ID>` if multiple Apple Development identities exist in Keychain.
   - On first install, trust your Personal Team developer profile in **Settings → General → VPN & Device Management**.
   - Note: free Personal Team profiles expire after 7 days; re-run `./scripts/install-device.sh --all` (or `⌘R` in Xcode) over Wi-Fi to refresh.

5. **Paid releases (`PaidRelease`):**
   - `project.yml` defines a separate `PocketAgentPaid` target & scheme (built with `PaidRelease`) that embeds
     `PocketAgentShareExtension`, `PocketAgentWidgetsExtension`, and `PocketAgentWatchApp` (with embedded
     `PocketAgentWatchWidgets`) and applies `Resources/PocketAgent-PaidRelease.entitlements` (`aps-environment`,
     `com.apple.developer.usernotifications.time-sensitive`, `group.com.shifamily.pocketagent`, and
     `$(AppIdentifierPrefix)com.shifamily.pocketagent.shared`) with `PAID_RELEASE` defined. The `PocketAgent`
     (`FreeDev`) target remains a single-target app with zero paid entitlements (1 App ID for 7-day Personal Team).
   - Select your paid Apple Developer Team under **Signing & Capabilities** (or pass `DEVELOPMENT_TEAM=<TEAM_ID>` to
     `xcodebuild` / `scripts/archive-testflight.sh` on `mbp`). Never commit a Team ID, signing identity, or `.p8` key.
   - Optionally pass `APNS_RELAY_URL=https://...` to `scripts/archive-testflight.sh` (or set `PocketAgentAPNsRelayURL`
     in `Info.plist`) for builds targeting a stateless APNs relay, or configure direct `.p8` signing on your
     server/Hub via `POCKETAGENT_APNS_*` / `POCKETAGENT_HUB_APNS_*` (see `.env.example`).

- **Native macOS 14+ menu-bar & multi-window companion app (`apps/ios/MacApp/`, PA-364, zero paid entitlements):**
  - Reuses the Foundation-only `PocketAgentCore` library (`MacCompanion.swift`, compiled for macOS via `PocketAgentCoreMac` in `project.yml`) to deliver a standalone native macOS 14+ companion app (`com.shifamily.pocketagent.macos`) on `mbp` with zero paid Apple Developer entitlements.
  - **Menu-Bar Status Extra (`MacMenuBarView.swift`):** Displays live counts from `WidgetSummary` / `AttentionInboxStore` (pending approvals badge prioritized over failing CI builds and running agents; unknown CI never fabricated as `"CI OK"`). Clicking opens a native popover listing pending approvals with explicit **Allow** / **Deny** buttons (human click required, never auto-approving), failing CI builds (**Send** / **Open**), active agents across Hub hosts, offline capture sync, and quick links (**Open Main Window**, **Quick Capture**, **Command Palette**, **Switch Server**, **Preferences**, **Quit**). Includes optional **Launch at Login** (`SMAppService.mainApp`) in Preferences.
  - **Global Hotkey Quick Capture & Command Palette (`MacGlobalHotkey.swift`, `MacQuickCapturePanel.swift`):** Opt-in configurable global shortcuts (default **`⌥Space`** Quick Capture, **`⌥⌘K`** Command Palette; OFF by default in **Preferences → Shortcuts**) registered via Carbon `RegisterEventHotKey` (**zero Accessibility permission required**) and validated by `MacHotkeyValidator` against bare keys, Shift-only bindings, reserved macOS system shortcuts (`⌘Space`, `⌘Tab`, `⌘Q`, etc.), and duplicate assignments. Opens floating translucent `NSPanel`s (`.hudWindow`, `[.canJoinAllSpaces, .fullScreenAuxiliary]`) above full-screen apps/IDEs: type a note, paste a URL or screenshot from `NSPasteboard`, record a transient `.m4a` voice memo (`VoiceMemoStagingStore`), or dictate with on-device `SFSpeechRecognizer`, delivering to **Notes Clip**, **Daily Note**, **Inbox**, or **Pocket Agent** (reusing `OfflineCaptureQueueStore`).
  - **Multi-Window Chromeless `WKWebView` Shell (`MacShellWindowView.swift`):** Dedicated macOS windows sharing persistent `WKWebsiteDataStore.default()` cookies (`⌘N`, breakouts `#/breakout/notes`, `#/breakout/ink`, `/code/`), origin-scoped `BridgeScript.js` (`platform: 'macos'`, tagging `html.macos-native` instead of `html.ios-native`), native macOS menu bar commands (`⌘N`, `⌘K`, `⌘R`, `⌘⇧S`, `⌘[`), `NSSavePanel` download handling, and `NSOpenPanel` uploads. Never persists terminal output or raw chat transcripts to disk, iCloud, Spotlight, or logs.
  - **Strict separation from `helpers/macos-desktop/`:** `PocketAgentMac` (`apps/ios/MacApp/`, bundle ID `com.shifamily.pocketagent.macos`) is solely the user-facing macOS menu-bar and window companion client. `helpers/macos-desktop/` (`com.pocketagent.desktophelper`) remains the separate headless MCP stdio desktop-control helper spawned by `apps/server` — they do not share binaries, build scripts, or TCC permissions.

### Building & running on macOS (`mbp`, PA-364 / PA-427 / PA-428 / PA-429)

#### macOS Free vs Paid Build Matrix

| Dimension | Free (`PocketAgentMac`) | Paid (`PocketAgentMacPaid`, PA-427 / PA-428 / PA-429) |
| --- | --- | --- |
| **Target / Scheme** | `PocketAgentMac` | `PocketAgentMacPaid` |
| **Configurations** | `FreeDev`, `FreeRelease` | `PaidRelease` (`-D PAID_RELEASE`) |
| **Apple Account** | None (`--ad-hoc`) or free Personal Team | Paid $99/yr Apple Developer Program |
| **Hardened Runtime** | `NO` | `YES` (app + embedded `.appex` extensions) |
| **App Sandbox** | `NO` (`ENABLE_APP_SANDBOX: NO`) | `YES` (`com.apple.security.app-sandbox`) |
| **Entitlements** | None (zero paid entitlements) | `MacApp/PocketAgentMac-PaidRelease.entitlements` (Sandbox, network client, App Group `group.com.shifamily.pocketagent`, shared Keychain `$(AppIdentifierPrefix)com.shifamily.pocketagent.shared`, `com.apple.developer.aps-environment = production`, `com.apple.developer.usernotifications.time-sensitive`, `com.apple.developer.ubiquity-kvstore-identifier = $(TeamIdentifierPrefix)com.shifamily.pocketagent`) + per-extension `.entitlements` (Sandbox/App Group/Keychain only) |
| **Embedded Extensions** | None (zero WidgetKit/Share targets) | `PocketAgentMacWidgetsExtension` (`com.shifamily.pocketagent.macos.widgets`) & `PocketAgentMacShareExtension` (`com.shifamily.pocketagent.macos.share`) |
| **iCloud KVS & APNs Push** | Excluded (zero `NSUbiquitousKeyValueStore` or APNs calls) | Opt-in default-OFF iCloud KVS non-secret server/macro sync (shared with iOS) + native macOS APNs push (`com.shifamily.pocketagent.macos`, lock-gated explicit Allow/Deny actions) |
| **App Group / Keychain** | Local `Application Support/PocketAgentShared` + app-private Keychain | `group.com.shifamily.pocketagent` (with safe fallback) + macOS Data Protection Keychain access group |
| **Info.plist / Privacy** | `MacApp/Info.plist` + `Resources/PrivacyInfo.xcprivacy` | `MacApp/Info-PaidRelease.plist` + `MacApp/PrivacyInfo.xcprivacy` + per-extension `Info.plist` & `PrivacyInfo.xcprivacy` |
| **Build / Release Script** | `./scripts/build-macos.sh [--ad-hoc]` & `./scripts/test-macos.sh` | `./scripts/archive-macos-release.sh` (Developer ID sign, optional `APNS_RELAY_URL`, app + `.appex` verification, Apple notarization, stapled DMG) |

#### Free local builds (`FreeDev` / `FreeRelease`, zero paid account)

```bash
cd apps/ios

# Run Foundation-only unit tests directly on macOS:
swift test --filter PocketAgentCoreTests

# Build a runnable PocketAgent.app (FreeRelease -O, auto-detects Personal Team or falls back to ad-hoc signing):
./scripts/build-macos.sh

# Force ad-hoc signing (zero Apple ID required), run tests first, and launch:
./scripts/build-macos.sh --ad-hoc --test --open

# Optional: copy built app to ~/Applications/PocketAgent.app:
./scripts/build-macos.sh --install
```

#### Paid Developer ID release, notarization & DMG (`PaidRelease`, macOS `mbp` ONLY, PA-427 / PA-428 / PA-429)

> **Strictly macOS (`mbp`) only.** Requires a paid $99/yr Apple Developer Program membership, a **Developer ID
> Application** signing certificate, and three macOS App IDs sharing App Group `group.com.shifamily.pocketagent`
> in the Apple Developer Portal (`com.shifamily.pocketagent.macos` with Push Notifications, Time Sensitive
> Notifications, iCloud Key-Value Storage sharing `$(TeamIdentifierPrefix)com.shifamily.pocketagent`, App Groups,
> and Keychain Sharing; plus `com.shifamily.pocketagent.macos.widgets` and `com.shifamily.pocketagent.macos.share`
> with App Groups and Keychain Sharing only). Direct server/Hub APNs automatically accepts both
> `com.shifamily.pocketagent` and `com.shifamily.pocketagent.macos` under a single team `.p8` key (override via
> optional `POCKETAGENT_APNS_MACOS_BUNDLE_ID` / `POCKETAGENT_HUB_APNS_MACOS_BUNDLE_ID`, or pass optional
> `APNS_RELAY_URL=https://...` to `archive-macos-release.sh`). Never commit Team IDs, certificates, notary
> keychain profiles, passwords, or `.p8` keys.

```bash
cd apps/ios

# One-time setup on mbp to store notarytool credentials in your login Keychain:
xcrun notarytool store-credentials "pocketagent-notary" \
  --apple-id "<you@example.com>" \
  --team-id "<10-CHAR-TEAM-ID>" \
  --password "<app-specific-password>"

# Archive, Developer ID sign, verify entitlements/Hardened Runtime, notarize & staple .app + .dmg:
DEVELOPMENT_TEAM=<10-CHAR-TEAM-ID> \
NOTARY_KEYCHAIN_PROFILE=pocketagent-notary \
./scripts/archive-macos-release.sh

# Headless / CI notarization using an App Store Connect API key (never committed):
DEVELOPMENT_TEAM=<10-CHAR-TEAM-ID> \
MARKETING_VERSION=1.0.0 \
CURRENT_PROJECT_VERSION=42 \
ASC_API_KEY_PATH=~/secrets/AuthKey_XXXXXXXXXX.p8 \
ASC_API_KEY_ID=XXXXXXXXXX \
ASC_API_ISSUER_ID=00000000-0000-0000-0000-000000000000 \
./scripts/archive-macos-release.sh

# Archive + Developer ID export + local verification without submitting to Apple Notary:
DEVELOPMENT_TEAM=<10-CHAR-TEAM-ID> ./scripts/archive-macos-release.sh --skip-notarize

# Cross-platform static verification of plists, entitlements, project.yml, and script syntax:
./scripts/verify-macos-paid-config.sh
```

---

## Workflow 3: TestFlight & App Store Distribution (macOS `mbp` ONLY)

> **Strictly macOS (`mbp`) only.** All real-device signing, provisioning, archiving, TestFlight uploads, and App Store
> submissions MUST run on Apple hardware (`mbp`) with Xcode. **Never** run `x86sim dev_ship` or pass `accept_risk` on
> Linux — `archive-testflight.sh` refuses to execute on non-Darwin hosts.

### Prerequisites (one-time in Apple Developer Portal)

1. Paid Apple Developer Program membership ($99/yr).
2. Register the App Group `group.com.shifamily.pocketagent` and five App IDs sharing it (Xcode Automatic Signing
   can create them automatically when signed into your paid team):
   - `com.shifamily.pocketagent` (capabilities: Push Notifications, Time Sensitive Notifications, App Groups, Keychain Sharing)
   - `com.shifamily.pocketagent.share` (capabilities: App Groups, Keychain Sharing)
   - `com.shifamily.pocketagent.widgets` (capabilities: App Groups, Keychain Sharing)
   - `com.shifamily.pocketagent.watchkitapp` (capabilities: App Groups — watch-local counts-only complication store only; zero Keychain/APNs)
   - `com.shifamily.pocketagent.watchkitapp.widgets` (capabilities: App Groups)
3. Create the app record (`com.shifamily.pocketagent`) in App Store Connect.

### Repeatable TestFlight archive & export (`mbp`)

```bash
cd apps/ios

# Export a signed IPA to apps/ios/build/export/ (gitignored) without uploading:
DEVELOPMENT_TEAM=<10-CHAR-TEAM-ID> ./scripts/archive-testflight.sh

# Or override version/build and upload directly to App Store Connect / TestFlight:
DEVELOPMENT_TEAM=<10-CHAR-TEAM-ID> \
MARKETING_VERSION=1.0.0 \
CURRENT_PROJECT_VERSION=42 \
./scripts/archive-testflight.sh --upload

# Optional headless CI upload using an App Store Connect API key (never committed):
DEVELOPMENT_TEAM=<10-CHAR-TEAM-ID> \
ASC_API_KEY_PATH=~/secrets/AuthKey_XXXXXXXXXX.p8 \
ASC_API_KEY_ID=XXXXXXXXXX \
ASC_API_ISSUER_ID=00000000-0000-0000-0000-000000000000 \
./scripts/archive-testflight.sh --upload
```

- `Resources/ExportOptions-TestFlight.plist.template` contains zero Team IDs or secrets; the script renders a
  gitignored copy into `apps/ios/build/ExportOptions-TestFlight.plist`.
- **Internal testers** (up to 100 App Store Connect users) receive builds with zero Apple review.
- **External testers** (up to 10,000) require one-time Beta App Review per minor version.
- For private single-owner use, TestFlight internal testing on iPhone and iPad avoids public App Store review entirely.

### Optional Public BYO-Server App Store Submission Checklist

If distributing publicly on the App Store as a bring-your-own-server client:

- [ ] **BYO-server positioning (App Store metadata):** Clearly state in the subtitle, description, and first onboarding
      screen that PocketAgent is a native companion client for a self-hosted PocketAgent server or Hub (open-source /
      operator-managed; no accounts, subscriptions, or SaaS hosting sold in-app).
- [ ] **Guideline 2.1 (App Completeness — Reviewer Demo Access):** Provide App Review with a publicly reachable HTTPS
      demo server/Hub URL, dedicated **read-only** or sandboxed credentials (never a production host with terminal
      access!), step-by-step instructions to connect, open a sample session/note, test Share Sheet capture, and inspect
      a widget. Keep the demo server online throughout the review window.
- [ ] **Guideline 4.2 (Minimum Functionality — Native Features Summary):** In App Review Notes, highlight native iOS/iPadOS
      functionality beyond a browser wrapper: Share Sheet capture extension with offline App Group queue, Home & Lock
      Screen WidgetKit status widgets, ActivityKit Live Activities & Dynamic Island progress tracking, native APNs push
      with Face ID/Touch ID–authenticated lock-screen approval actions, Face ID/Touch ID App Lock, iPadOS multi-window
      Split View/Stage Manager scenes, hardware keyboard (`Esc`/`Ctrl+*`/`Cmd+*`) routing, `AVAudioSession` voice
      backgrounding, `AppIntents` / Action Button shortcuts, and opt-in iPad PencilKit ink capture.
- [ ] **Privacy Manifests & Nutrition Labels (App Store Connect):**
      - Confirm the five `PrivacyInfo.xcprivacy` manifests (`Resources/`, `Extensions/ShareExtension/`,
        `Extensions/WidgetExtension/`, `WatchApp/`, `WatchApp/Widgets/`) stay bundled via `project.yml` (`buildPhase: resources`, not `Package.swift`),
        declaring `NSPrivacyTracking = false` and Apple required-reason APIs `CA92.1` (`UserDefaults`) and `C617.1`
        (file timestamps). If you add new required-reason APIs (e.g. disk space or system boot time), update all three.
      - Declare **Data Not Collected** if shipping with zero telemetry/analytics and self-hosted direct APNs (all traffic
        stays between the user's device and their own server/Hub).
      - If bundling a hosted stateless APNs relay URL (`PocketAgentAPNsRelayURL`), disclose the opaque **Device ID**
        (APNs push token, transmitted transiently for app functionality — not linked to identity, not used for tracking)
        and publish a matching Privacy Policy URL covering the relay's zero-retention, generic-payload behavior.
- [ ] **Export Compliance:** Add `ITSAppUsesNonExemptEncryption = NO` (or answer the App Store Connect prompt) — only
      standard OS HTTPS/TLS and APNs JWT signing are used.
- [ ] **Permissions & Strings:** Verify `NSMicrophoneUsageDescription`, `NSCameraUsageDescription`, and
      `NSFaceIDUsageDescription` in `Resources/Info.plist` accurately explain each prompt, and confirm Share Extension
      uses the dictionary `NSExtensionActivationRule` (never `TRUEPREDICATE`).
- [ ] **Real-Device Verification on iPhone & iPad (`mbp` Xcode / TestFlight):**
      - [ ] Safari URL share clips directly into Notes; repeats cleanly in Airplane Mode (offline toast) and flushes
            automatically on reconnect with no duplicate entry.
      - [ ] Plain text, photo/screenshot, and PDF shares land in Daily Note / Inbox and Pocket Agent chat.
      - [ ] Home Screen (Small/Medium) and Lock Screen (Circular/Rectangular) widgets render live approval/agent counts
            and reachability, and deep-link to `#/hub/agents` (or `#/agents`) and Quick Capture.
      - [ ] Live Activity & Dynamic Island update across turn start → waiting for approval → completion and CI build
            `queued → running → passed/failed` while backgrounded/suspended via APNs push-to-update.
      - [ ] TestFlight wireless install succeeds on both physical iPhone and iPad, with zero secrets or terminal logs
            present in `group.com.shifamily.pocketagent`.
      - [ ] Paired Apple Watch (`PocketAgentWatchApp` + `PocketAgentWatchWidgets`, `PaidRelease` on `mbp`):
            archive embeds the watch app cleanly; watch face complications (`accessoryCircular`,
            `accessoryRectangular`, `accessoryInline`) update counts and switch to locked/neutral when iPhone App Lock
            engages; wrist **Allow** / **Deny** resolves a live pending approval (and refuses when iPhone App Lock is
            locked); wrist voice dictation lands in PocketAgent Daily Note / Inbox.
      - [ ] Full-screen Voice Mode, AirPods spoken status cues & offline dictation (PA-356, `FreeDev` on `mbp`):
            run Gemini Live inside full-screen Voice Mode with AirPods (verify 120 Hz orb, live transient captions,
            eyes-free Interrupt/Mute/End, AirPods stem controls, and immediate caption wipe on minimize/lock), enable
            **Announce Status on Headphones** and verify completion/approval/build cues duck music cleanly on AirPods
            while staying silent on the phone speaker, and dictate a note inside Native Quick Capture in Airplane Mode
            using on-device `SFSpeechRecognizer`.
      - [ ] Attention & Triage Inbox, zero-secret QR pairing & Home Screen Quick Actions (PA-357, `FreeDev` on `mbp`):
            scan the desktop `Settings → Approve a device` QR code from `ServerOnboardingView` (**Scan QR from Desktop**),
            confirm the probed server, enter the displayed `XXXX-XXXX` code on desktop to finish PA-224 Device Auth with
            zero URL or token typing (verify over both LAN HTTP with `POCKETAGENT_COOKIE_SECURE=false` and HTTPS);
            long-press the Home Screen app icon to verify all four Quick Actions (**Quick Capture**, **Voice Mode**,
            **Attention Inbox**, **Scan Document**) on cold and warm launch plus App Lock deferral; swipe-right Allow /
            swipe-left Deny a live blocking tool approval with haptics, tap **Send failure to agent** on a failed CI
            build, and toggle a Knowledge Studio `inbox/digest-*.md` checkbox natively at 120 Hz.
      - [ ] Apple Handoff Continuity, Live Text camera OCR, iPad pointer/external display polish & FreeDev PiP mini-monitor (PA-358, `FreeDev` on `mbp`):
            enable **Share Active Route via Handoff** in `ServerSwitcherView` on iPhone (signed into the same Apple ID
            on iPad and `mbp`) and verify the Handoff icon appears in the iPad App Switcher and `mbp` macOS Dock with a
            generic title (`"PocketAgent — Session"` / `"PocketAgent — Notes"`), opens the exact same-origin route on
            iPad (and Safari on `mbp`), vanishes immediately when App Lock engages or on logout/disconnect, and rejects
            unknown origins; tap **Scan Live Text** inside `PromptBox` and `NotesQuickCaptureSheet` to capture a printed
            stack trace or QR code directly into the input with zero disk persistence; connect an iPad trackpad/mouse
            and external display (Stage Manager) to verify `.hoverEffect(.lift/.highlight)` magnetism across the bottom
            dock, approval banner, Voice HUD, live status pill, command palette, attention inbox, and floating `...`
            button plus clean popover/sheet anchoring; tap the PiP button on the iPad `LiveStatusPillView` or Agents
            header during an active coding run or CI build, switch to Safari to confirm the floating PiP mini-monitor
            renders only generic status/elapsed labels and tears down automatically when idle, locked, or logged out.
      - [ ] On-device Diagnostics & iOS StandBy desk monitor widget (PA-359, physical device on `mbp`):
            - (`FreeDev` / `PaidRelease` on physical iPhone & iPad): open `ServerSwitcherView` → **Diagnostics** over
              Wi-Fi, Cellular, and Tailscale/VPN to verify live `NWPathMonitor` transitions increment the Reconnect
              Counter, verify live `/health` round-trip latency, `URLCache` disk/hit counters, `OfflineCaptureQueueStore`
              Retry Now & confirmation-gated Discard, `OfflineNotesCache` Clear Cache, and confirm **Copy Sanitized
              Summary** pastes strictly redacted plain text with zero tokens, cookies, or user content (and that APNs
              on `PaidRelease` displays only the 8-hex prefix + last-synced timestamp, never the full device token).
            - (`PaidRelease` on physical iPhone): regenerate `PocketAgent.xcodeproj` (`./scripts/generate.sh`), build
              `PocketAgentPaid`, add **PocketAgent StandBy** (`systemSmall` and `systemMedium`), dock the iPhone
              sideways on a charger in iOS StandBy mode, and confirm high-contrast fleet active agent count, blocking
              approval alert (color + icon), CI pass/fail badge, relative timestamp, `RefreshPocketAgentSummaryIntent`
              tap, `pocketagent://inbox` / `pocketagent://agents` deep-linking, App Lock redaction (`.locked` hides all
              counts), and legibility in StandBy **Night Mode** (red ambient tint with transparent card backgrounds).
      - [ ] Native macOS 14+ menu-bar companion app (`PocketAgentMac`, PA-364 on `mbp`, zero paid entitlements):
            run `swift test --filter PocketAgentCoreTests` and `./scripts/build-macos.sh --ad-hoc --open` (or Personal
            Team signing) to confirm a runnable `PocketAgent.app` without any paid developer account; verify the
            `MenuBarExtra` badge updates live for running agents / pending approvals / failing CI builds, clicking
            **Allow** / **Deny** resolves a pending approval (explicit click only), enabling **Global Shortcuts** in
            Preferences registers `⌥Space` (Quick Capture) and `⌥⌘K` (Command Palette) via Carbon without prompting for
            Accessibility permission and floats the translucent `NSPanel` above full-screen Xcode/Terminal (pasting a
            URL/screenshot or recording a voice memo into Notes / Pocket Agent / offline queue), `⌘N` and breakout links
            (`#/breakout/notes`, `#/breakout/ink`, `/code/`) open independent macOS windows sharing
            `WKWebsiteDataStore.default()` cookies with `platform === 'macos'`, `NSSavePanel` handles downloads cleanly,
            and **Launch at Login** (`SMAppService.mainApp`) toggles cleanly in Preferences.
      - [ ] Crash-safe background Meeting & Lecture recorder & dynamic `AppEntity` Siri/Shortcuts pickers (PA-363,
            physical iPhone/iPad via `mbp` using `FreeRelease` or `PaidRelease`):
            - Regenerate `PocketAgent.xcodeproj` (`./scripts/generate.sh`), install `FreeRelease` onto a physical iPhone
              via `./scripts/install-device.sh`, sign in, and wait ~5 seconds on foreground so `PocketAgentEntityCache`
              populates Hosts, Pocket Agents, and Notes vaults.
            - **Background chunked recording & crash recovery:** Open `ServerSwitcherView` → **Meeting Recorder** (or
              `pocketagent://meeting-recorder`), enter a title, choose a Notes vault (`Daily Note`, `Inbox`, or
              `Knowledge Studio (raw/)`), start recording, lock the iPhone screen, and record across at least one
              5-minute chunk boundary (or simulate an incoming phone call to verify `.began` auto-pause and `.ended`
              resume / safe close without losing prior segments). Optionally force-quit mid-recording and relaunch to
              confirm crash recovery restores completed segments in **Pending Recordings**.
            - **Offline → reconnect auto-ingest & cleanup:** Record a multi-chunk session in Airplane Mode, stop
              recording (verify it lands in **Pending Recordings** with **Retry**, **Export Audio**, and **Delete**
              controls), turn off Airplane Mode, and verify sequential `POST /api/voice/transcribe` upload stitches a
              timestamped Markdown transcript into the chosen Notes vault (and optional **Summarize & Extract Action
              Items** starts a vault Pocket Agent turn without auto-approving edits) and immediately deletes all local
              `.caf` audio chunk files from app-private staging.
            - **App Lock behavior:** Enable Face ID / passcode App Lock, verify starting/viewing/exporting/uploading is
              refused while locked, and confirm an already-running background meeting recording continues safely while
              locked without leaking transcript text.
            - **Dynamic Apple Shortcuts `AppEntity` pickers:** Open Apple's **Shortcuts** app, create a multi-step
              shortcut using **Check PocketAgent Status** (pick a live Hub Host), **Ask PocketAgent** (pick a live
              Pocket Agent), and **Capture to PocketAgent** (pick a live Notes Vault, chaining the structured output
              from Ask → Capture). Verify live dropdown pickers populate real Hosts/Agents/Vaults, tool approvals
              report *"Approval needed — open PocketAgent to review."* (never auto-approving), engaging App Lock causes
              pickers and intents to refuse with *"Unlock PocketAgent to continue."*, and logging out or switching
              servers clears cached entities immediately.
      - [ ] Native terminal touch trackpad, custom command macro strip & SwiftUI Git Diff / artifact reviewer (PA-362,
            physical iPhone & iPad via `mbp` using `FreeDev` / `FreeRelease` / `PaidRelease`):
            - Regenerate `PocketAgent.xcodeproj` (`./scripts/generate.sh`), install onto physical iPhone and iPad via
              `./scripts/install-device.sh --all`, and connect to a live PocketAgent server or Hub (`FreeDev`/
              `FreeRelease` require zero paid entitlements).
            - **Touch Trackpad Mode (`TerminalPage`):** Open a live PTY terminal session, toggle **Trackpad** ON (via
              the `Pad` header pill or the native macro bar), slide one finger horizontally/vertically in **Arrows**
              mode (`\x1b[A/B/C/D`) to confirm discrete cursor moves with crisp `.selection` haptic detents, then switch
              to **Scroll** mode inside `tmux` copy-mode (`Ctrl+B [`) to verify smooth scroll steps. Navigate to Notes,
              Ink, and Structured Chat to confirm Trackpad Mode automatically disables and never hijacks normal
              scrolling or drawing.
            - **Custom Command Macro Strip & Editor:** Verify the compact native pill bar renders above `MobileKeyBar`
              without occluding terminal rows (both with soft keyboard hidden and visible). Tap default macros
              (`git status`, `git diff`, `tmux ls`, `Ctrl+B [`, `Ctrl+C`) and verify execution in `xterm.js`. Open
              **Edit**, add a custom command macro, reorder and delete macros, close and relaunch the app to verify
              local persistence, and confirm secret-like inputs (e.g. `Authorization: Bearer ...` / `sk-...`) are
              rejected.
            - **Native SwiftUI Git Diff & Artifact Reviewer:** On a session with staged, unstaged, renamed, new,
              deleted, and binary changes, tap **Diff** in `TerminalPage`, `AgentPane`, or `AttentionInboxView` (or open
              `pocketagent://diff?session=<id>[&host=<hostId>]`). Verify unified diff rendering with colored gutter line
              numbers, file jumper, and Prev/Next hunk controls on iPhone; on iPad (portrait & landscape), toggle
              **Side-by-Side** split view and verify aligned old/new gutters. Tap any diff line and choose **Ask Agent
              about this line** — verify PocketAgent routes to the session and pre-fills `PromptBox` with
              `<file>:<line>` + snippet **without auto-sending**. Switch to the **Artifacts** tab and open a session or
              planner artifact in native Quick Look.
            - **App Lock & Zero Persistence:** Enable Face ID / passcode App Lock while `NativeDiffViewerView` is open
              and while `Trackpad` is active; verify the diff viewer dismisses immediately, memory caches clear,
              trackpad turns off, `pocketagent://diff` defers until unlock, and neither terminal output nor diff content
              is written to disk, `UserDefaults`, App Group, Spotlight, or iCloud.
      - [ ] Zero-WebView cold-start native SwiftUI Home/Fleet browser & 120 Hz streaming Chat fast-path (PA-361,
            physical iPhone & iPad via `mbp` using `FreeDev` / `FreeRelease` / `PaidRelease`):
            - Regenerate `PocketAgent.xcodeproj` (`./scripts/generate.sh`), install onto physical iPhone and iPad via
              `./scripts/install-device.sh --all`, and sign in to a live Hub or standalone server (`FreeDev` /
              `FreeRelease` require zero paid entitlements).
            - **Zero-WebView cold start & off-screen pre-warm:** On fresh iPad installs, **Native Fast-Path Home & Chat**
              is already ON by default (verify relaunch lands directly in `IPadWideShellView` on regular-width iPad and
              turning it OFF in `ServerSwitcherView` stays OFF across relaunches); on iPhone (default OFF), open
              `ServerSwitcherView`, toggle **Native Fast-Path Home & Chat** ON, force-quit PocketAgent, and relaunch.
              Verify frame 0 lands directly in pure SwiftUI (`IPadWideShellView` on regular-width iPad; `NativeHomeView`
              push stack on iPhone and compact iPad) with no React/WebKit splash delay, and confirm the
              placeholder/handoff indicator transitions to *"Full WebView pre-warmed and ready"* silently in the background.
            - **Home/Fleet browser & actions:** On a Hub server, verify Pending Approvals, Hosts (live online/offline &
              switching hosts), Coding Agents & Sessions (+ Shells), Pocket Agents, Notes Vaults, and Projects. Test
              pull-to-refresh, instant `.searchable` filtering, swipe-leading **Pin**, swipe-trailing **Stop** (confirm
              dialog terminates session) and **Terminal**, and long-press context menus (**Open Native Chat**, **Open
              Full Web View**, **Open in New iPad Window**, **View Diff** → PA-362 `NativeDiffViewerView`). Verify
              tapping a PTY terminal or Notes vault transitions instantaneously into the pre-warmed `WKWebView` on that
              exact route and that the **Native Home** glass pill returns immediately.
            - **120 Hz streaming Chat, inline Approvals & composer:** Open both a Pocket Agent chat (SSE) and a live
              structured coding session (WS `/api/ws?v=21`). Stream a multi-paragraph response with fenced code blocks
              and tool calls; confirm smooth ProMotion scrolling, selectable Markdown, 1-tap **Copy** (+haptic) on code
              blocks, collapsible thinking/tool-call pills, and explicit **Allow** / **Deny** on an inline Approval Card
              (confirming zero auto-approval and that `AskUserQuestion` routes cleanly to **Full View**). Exercise the
              floating composer across text send (and busy `/queue` follow-up), on-device dictation / Voice Mode,
              Photos/Camera, VisionKit Document Scan, and Live Text OCR; tap **Full View** to verify instant handoff to
              `#/h/<hostId>/s/<id>` or `#/planner/<id>` and **View Diff** → **Ask Agent about this line** to verify
              native composer pre-fill without auto-sending.
            - **401 login handoff, App Lock & memory-only privacy:** Expire/clear the server session cookie to confirm
              HTTP `401` hands off cleanly to `WKWebView` sign-in and returns to Native Home once authenticated. Engage
              Face ID / passcode App Lock while viewing a live chat and confirm the native UI hides and wipes all
              in-memory messages, approvals, and home lists immediately (and refuses approvals while locked). Verify
              logout, server switch, and toggling Fast-Path OFF clear all in-memory state and leave zero chat
              transcripts or home lists in `UserDefaults`, disk caches, App Group, Spotlight, or logs.
      - [ ] Native `PDFView` + `PencilKit` 120 Hz annotation layer & Apple Pencil Pro gestures (PA-355, manual verification protocol on iPad Simulator & physical iPad via `mbp` using `FreeDev` / `FreeRelease` / `PaidRelease` — not yet executed on hardware):
            - **Build & launch:** Regenerate `PocketAgent.xcodeproj` on `mbp` (`./scripts/generate.sh`), install `FreeDev` (or `PaidRelease`) onto a physical iPad (and optionally iPad Simulator for layout/bridge smoke tests), connect to a PocketAgent server with a Notes vault containing both a multi-page PDF-backed ink notebook (`*.ink.md` + `*.pdf`) and a standalone Knowledge Studio arXiv PDF (`raw/*.pdf`). Confirm `capabilities.pdfInk === true` on iPad and `false` on iPhone / macOS / desktop browsers.
            - **Multi-page 120 Hz annotation & palm rejection:** Open the multi-page PDF ink notebook in `InkNotebookView`, tap **PDF Pencil** (`ink-nb-fab-extra-pdf-ink`), scroll and pinch-zoom across at least 3 pages (including rotated `90°`/`270°` pages if available), write and highlight with Apple Pencil at 120 Hz with **Pencil only** enabled while resting your palm on the screen, then tap **Save**.
            - **Desktop Chrome alignment verification:** Open the same `.ink.md` notebook in desktop Chrome (`InkNotebookView`) and verify every stroke (pen + highlighter, widths, colors, and erased-stroke tombstones) renders aligned to the exact PDF positions across all annotated pages without altering the underlying `.pdf` file.
            - **Standalone arXiv PDF & non-destructive `.annotations/` sync:** Open a standalone vault PDF (`raw/*.pdf`) in `NotesVaultPage`, tap **Annotate PDF (Apple Pencil)** (`notes-pdf-native-ink-btn`), annotate pages, tap **Save**, and confirm the original `.pdf` bytes are unchanged while a non-destructive companion `<stem>.ink.md` + `<stem>.ink/page-NNNN.json` is created and viewable in desktop Chrome.
            - **Apple Pencil Pro squeeze, hover & double-tap (physical iPad + Apple Pencil Pro on iPadOS 17.5+):**
              - Hover the Pencil tip over a page to verify native hover preview remains intact.
              - Double-tap the barrel to verify eraser ↔ previous tool toggle works cleanly.
              - Squeeze the barrel (or tap the toolbar **Actions** `sparkles` button on non-Pro hardware / Simulator) to open the compact **PocketAgent Actions** palette near the hover point and test all 4 actions:
                1. **Highlight → Annotate:** Confirm excerpt (or region-only highlight with no selected text) & optional remark save non-destructively into `.annotations/<note>.json`, dismiss both the confirm sheet and annotator cleanly, and appear in `InkNotebookView`'s **Annotations** panel with a working `Page N` jump button.
                2. **Ask AI about circled region:** Circle an equation/figure, choose **Ask AI about circled region**, and verify Vault AI Chat opens with the cropped PDF+ink PNG and page prompt pre-filled (never auto-sending).
                3. **Fast AI Translate:** Circle or select a text passage, choose **Fast AI Translate**, and verify `TranslatePopover` streams the translation.
                4. **Tool Picker:** Verify the floating `PKToolPicker` toggles visibility cleanly.
            - **App Lock refusal & zero permanent PDF persistence:** Engage Face ID / passcode App Lock while `NativePdfInkView` is open (and before invoking `openNativePdfInk`); verify the annotator immediately dismisses, refuses squeeze/double-tap gestures while locked, wipes in-memory drawings, and leaves zero leftover files under `<tmp>/PocketAgentPdfInk/` (and zero copies in App Group, `UserDefaults`, or `URLCache`).
      - [ ] Optional mTLS client-certificate auth & `PaidRelease` iCloud non-secret profile/macro sync (PA-365,
            physical iPhone & iPad via `mbp`):
            - **mTLS `.p12`/`.pfx` against a local mTLS test proxy (`FreeDev` / `FreeRelease` / `PaidRelease`):**
              - Stand up a local HTTPS reverse proxy (Nginx `ssl_verify_client on;`, Caddy `client_auth`, or Cloudflare
                Zero Trust mTLS) fronting a PocketAgent server with a private test CA + client `.p12` bundle.
              - Install and trust the private test CA root profile on the physical iPhone/iPad (**Settings → General →
                VPN & Device Management**, then enable under **About → Certificate Trust Settings**).
              - Open **Add Server** (`ServerOnboardingView`), enter the `https://<host>:<port>` URL, tap **Test
                Connection** first without a certificate and confirm a clear `"Client certificate required"` error.
              - Tap **Import .p12 / .pfx from Files…**, choose the `.p12` file, enter the wrong passphrase once to
                confirm a clean error (and zero crash), then enter the real passphrase to import into the device-only
                Keychain (confirming Common Name + SHA-256 prefix badge displays).
              - Tap **Test Connection** (`HealthProbe`) and **Connect** — verify `WKWebView`, Native Quick Capture
                (`OfflineCaptureQueue`), Attention Inbox, Diagnostics `/health`, Native Fast-Path Home/Chat, Diff
                Viewer, and Headless Siri intents all authenticate cleanly over mTLS.
              - Verify standard TLS server-trust validation is never weakened: point to an untrusted/mismatched HTTPS
                host and confirm connection fails with a TLS trust error (and that the client identity is NEVER sent to
                a different host, subdomain, or port).
              - Edit the server's URL to a different origin (confirm the old identity is revoked automatically) and
                delete the server profile from `ServerSwitcherView` (confirm the `SecIdentity` is immediately deleted
                from Keychain and a freshly re-added profile requires re-importing the `.p12`).
            - **Multi-device iCloud KVS non-secret profile & macro sync (`PaidRelease` only on `mbp`):**
              - Regenerate `PocketAgent.xcodeproj` (`./scripts/generate.sh`), verify `com.apple.developer.ubiquity-kvstore-identifier`
                appears ONLY in `Resources/PocketAgent-PaidRelease.entitlements` (absent from `FreeDev` / `FreeRelease`),
                and install `PocketAgentPaid` on both a physical iPhone and a physical iPad signed into the same Apple ID
                with iCloud Drive / Key-Value Storage enabled.
              - Open `ServerSwitcherView` on both devices and confirm **Sync Server List & Macros via iCloud** defaults
                to **OFF** with the explicit zero-secret privacy disclosure (and is disabled while App Lock is active).
              - Enable the toggle on both devices; add a new server profile and a custom terminal macro on iPhone, wait
                for `NSUbiquitousKeyValueStore` propagation (or tap **Sync Now**), and confirm both appear on iPad.
              - Rename a server on iPad while offline and edit a different macro on iPhone, then reconnect both and
                verify conflict-free last-write-wins convergence; delete a server profile and a custom macro on iPad and
                confirm deletion tombstones remove them on iPhone without resurrection.
              - Inspect both devices to verify strict zero-secret isolation: iPad must still prompt to sign in (no
                cookies/session IDs synced), APNs tokens and mTLS `.p12` identities stay strictly device-local, and zero
                Spotlight indexes, notes, transcripts, or offline captures transfer via iCloud.

---

## PencilKit Ink Latency Spike (PA-336): Findings & Go/No-Go

> **Status: Pending real-iPad evaluation.**
> PA-336 was implemented and verified against the Linux/`x86sim` toolchain (SwiftPM build, unit tests, and simulator checks). Real Apple Pencil latency, ProMotion 120 Hz predicted touches, physical palm rejection, Apple Pencil Pro hover/squeeze feel, and `mbp` Xcode builds **cannot be measured in this environment**. Do not treat the blank template below as completed results — run the protocol on a physical iPad first and fill in observed numbers before making a go/no-go decision.

### Test Protocol (Physical iPad)

1. **Build & install (`FreeDev`):** Generate `PocketAgent.xcodeproj` on `mbp` (`./scripts/generate.sh`), build/install onto the target iPad using a free Personal Team Apple ID (`FreeDev`, no paid entitlements), and connect to a PocketAgent server (note LAN/Tailscale/Wi-Fi).
2. **Record test environment:**
   - **Tester / Date:** `_TBD_`
   - **iPad model & display refresh rate (60 Hz / 120 Hz ProMotion):** `_TBD_`
   - **iPadOS version:** `_TBD_`
   - **Apple Pencil model (1st / 2nd / USB-C / Pro):** `_TBD_`
   - **App commit / build config:** `_TBD_ (FreeDev)`
   - **Server connection (LAN / Tailscale / TLS):** `_TBD_`
3. **Run paired trials** alternating between **WebKit** (`apps/web/src/components/InkNotebookView.tsx` on a blank paper page, zoom 100%) and **Native PencilKit** (`InkFloatingActionBar` → **Native Ink**):
   - **T1 — Ink-to-tip lag (fast strokes):** Draw rapid diagonal strokes and figure-8 loops across the canvas. If possible, film with a second phone at 240 fps slow-motion and count frames between Pencil tip movement and rendered ink pixel (~4.2 ms/frame); also record perceived responsiveness (1–5).
   - **T2 — Small cursive & quick taps:** Write a dense paragraph of small cursive with dotted `i`s, crossed `t`s, and quick punctuation. Note dropped dots, corner clipping, or initial-stroke wake delay.
   - **T3 — Sustained writing (60 s):** Write continuously for 60 seconds (~200–500 strokes). Watch for frame drops, jitter, heat, or WebKit scroll/zoom hiccups.
   - **T4 — Palm rejection:** Rest the heel of the writing hand firmly on the screen before and during strokes, with **Pencil only** ON and OFF. Count stray marks and accidental scrolls.
   - **T5 — Pressure & tilt fidelity:** Vary light-to-heavy pressure and tilt angle with pen and highlighter/marker. Note whether imported vector strokes retain usable geometry when clicking **Insert strokes**.
   - **T6 — Apple Pencil gestures:** Test hover preview (if supported), double-tap eraser toggle, and Apple Pencil Pro squeeze palette inside the native sheet vs WebKit canvas.
   - **T7 — Export & bridge round-trip:** Tap **Done** on ~10 strokes, ~100 strokes, and ~500 strokes. Record the `exportDurationMs` and PNG byte size shown in the preview dialog, perceived delay until the dialog renders, and verify **Download PNG**, **Save to vault**, **Ask AI**, and **Insert strokes** (and **Quick Capture** sketch attach).
   - **T8 — Cancel & zero persistence:** Draw strokes, tap **Cancel**, and confirm the open notebook page and save status (`Np saved`) are untouched and the app's sandbox container has no leftover raw `PKDrawing` files.

### Side-by-Side Results Template

| Metric / Trial | WebKit (`InkNotebookView`) | Native PencilKit (`NativeInkSheetView`) | Notes |
| --- | --- | --- | --- |
| **T1: Fast-stroke lag (240 fps frames / ~ms)** | `_TBD_` | `_TBD_` | |
| **T1: Perceived lag rating (1 = sluggish, 5 = instant)** | `_TBD_` | `_TBD_` | |
| **T2: Small cursive & dot/tap accuracy** | `_TBD_` | `_TBD_` | |
| **T3: 60 s sustained smoothness / dropped frames** | `_TBD_` | `_TBD_` | |
| **T4: Stray palm marks (Pencil only ON / OFF)** | `_TBD_` | `_TBD_` | |
| **T5: Pressure & tilt fidelity** | `_TBD_` | `_TBD_` | |
| **T6: Hover / double-tap / Pencil Pro squeeze** | `_TBD_` | `_TBD_` | |
| **T7: Export (10 / 100 / 500 strokes: ms & KB)** | N/A | `_TBD_ / _TBD_ / _TBD_` | |
| **T7: Vector import visual fidelity** | N/A | `_TBD_` | |
| **T8: Cancel leaves note & disk untouched** | N/A | `_TBD_ (Pass/Fail)` | |

### Decision Rubric & Go/No-Go Recommendation

- **Go (invest in deeper native ink overlay/editor):** Choose if native PencilKit is noticeably lower-latency or markedly cleaner in T1/T2/T4 on real hardware (e.g. >= 2 frames / ~8–16+ ms better ink-to-tip lag or materially fewer stray palm marks) *and* the team wants to justify maintaining a synchronized native PDF/ink renderer alongside `InkNotebookView.tsx`.
- **Hybrid (keep opt-in native scratchpad sheet):** Choose if PencilKit feels noticeably better for freehand sketching/quick capture, while WebKit `InkNotebookView` remains sufficient for inline PDF annotation, lasso/stickers/text boxes, and cross-platform parity.
- **No-Go (stay on WebKit canvas / archive spike):** Choose if WebKit `InkNotebookView` is within ~1–2 frames of PencilKit with acceptable palm rejection, or if bridge/sync complexity outweighs the perceived gain.

- **Recommendation:** `_TBD — pending real-iPad test run (Go / Hybrid / No-Go)_`
- **Rationale & follow-up ticket(s):** `_TBD_`
