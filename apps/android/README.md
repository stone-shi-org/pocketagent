# PocketAgent for Android (Phone, Foldable & Tablet)

Universal native Android shell (`com.shifamily.pocketagent`, Kotlin + Jetpack Compose + Material 3 + Chromium `WebView`, `minSdk 31`, `compileSdk`/`targetSdk 37`) for PocketAgent Hub and standalone servers.

This directory intentionally contains **zero `package.json` files** so `pnpm` workspaces, `pnpm version:set`, `./test.sh`, and Docker image builds ignore it completely.

## Module Layout

- **`:core`** (`apps/android/core/`) — Pure Kotlin/JVM library (`com.shifamily.pocketagent.core`):
  - `OriginGuard` & `Origin` — Exact `(scheme, host, port)` + main-frame boundary enforcement and `WebViewCompat` origin rules.
  - `ServerProfile`, `ServerKind`, `ServerURLNormalizer`, `LocalNetworkClassifier` — URL validation/normalization and local/remote network classification.
  - `ServerStore`, `ServerStorePersistence`, `ServerLifecycleCleanupPolicy` — Saved server profiles CRUD and cleanup classification.
  - `HealthProbeClient`, `HealthPayload`, `TransportNotice`, `SameOriginRedirectPolicy`, `UrlConnectionHttpTransport` — Live `GET /health` probing, Hub vs standalone detection (`GET /api/auth/hub-bind`), and cross-origin redirect refusal.
  - `BridgeMessage`, `BridgeBootstrapConfig`, `BridgeCapabilities`, `BridgeMessageDecoder` — Strict origin-verified, allowlisted JS ↔ Kotlin bridge codec (Phase 5C enables `localNotify`, `audioSession`, live `multiWindow`, live `pencilKit`, `liveActivities`, `haptics`, `nativeChrome`, `documentScanner`, `spotlight`, `quickLook`, `commandPalette`, `nativeDrop`, `offlineNotes`, `voiceMode`, `spokenCues`, `attentionInbox`, live `liveTextScanner`, and `pipStatusMonitor`).
  - `GitDiffParser`, `DiffViewerModels`, & extended `TerminalMacroStore` — Pure-JVM unified/multi-hunk/rename/binary/truncation diff parser, side-by-side row builder, ANSI-safe `GitDiffPromptFormatter`, strictly memory-only `DiffViewerMemoryCache`/per-viewer `DiffViewerStore` + `DiffViewerStoreRegistry` fan-out wipes, `SessionDiffApiClient` (`GET [/h/<hostId>]/api/sessions/:id/diff` & `/artifacts`), `TerminalTrackpadQuantizer`, `TerminalTrackpadEligibilityPolicy`, and escape-notation codec preserving PA-391 backup/sync compatibility (PA-388).
  - `MeetingRecorderStore` & `PocketAgentEntityCache` — Pure-JVM crash-safe long-form meeting staging (`MeetingStagingCipher`, 5-min truncation-tolerant AAC/M4A chunks, 120-min / 128 MiB caps, atomic manifest recovery & JSON-only `manifest.corrupt-*` quarantine, HTTP 413 sub-slice fallback, deterministic multi-part Markdown capture splitting under 128 Ki chars, Knowledge Studio `raw/`, cross-server mismatch refusal, immediate audio wipe) and strictly in-memory Hosts/Agents/Vaults entity cache + `DynamicEntityShortcutPlanner` wiped on App Lock/logout/switch/delete (PA-389).
  - `BubblePolicy` & `DesktopWindowPolicy` — Pure-JVM opt-in Floating Notification Bubbles (`BubbleMetadataSanitizer`, `BubbleApprovalPolicy`, `BubbleStateMachine`: default OFF, zero-secret metadata, App Lock redaction, explicit-only Allow/Deny with zero timers, instant dismissal on logout/server switch) and Android Desktop Mode / Samsung DeX / ChromeOS multi-window isolation (`DesktopWindowRegistry`, `DesktopChromePolicy`, `Ctrl+1..4` tab parity) (PA-390).
  - `MTLSChallengeHandler`, `ClientIdentityStore`, `TerminalMacroStore`, & `ProfileSyncSchemaGuard` — Pure-JVM per-profile mTLS exact `(https, host, port)` `OriginGuard` matching, passphrase/raw-byte zeroization, Keystore lifecycle cleanup, minimal versioned non-secret terminal macro catalog, and opt-in encrypted profile/macro backup & sync (PBKDF2-HMAC-SHA256 + AES-256-GCM, commutative LWW merge, 30-day tombstone pruning, strict zero-secret schema validation) (PA-391).
  - `DiagnosticsSnapshot` & `DeskMonitorWidgetModel` — Pure-JVM strictly scrubbed diagnostics snapshot & report formatter (`DiagnosticsSanitizer` stripping URL paths/queries/userinfo to origin-only, 8-hex scrubbed push token prefixes, rejecting cookies, bearer/credential prefixes, JWTs, PEMs, filesystem paths, and multi-line notes/prompts) and counts-only large-format Desk Monitor state machine (`DeskMonitorLightingPolicy` ambient lux hysteresis + night hours, burn-in drift bounds, fail-closed App Lock redaction, strictly `pocketagent://inbox` & `pocketagent://agents` deep links — never Allow/Deny) (PA-386).
  - `LiveTextScannerPolicy`, `ExternalDisplayLayout`, & `PiPStatusPolicy` — Pure-JVM ML Kit Live Text OCR validation/sanitization/64-item & 16,384-code-point cap policy (`openLiveTextScanner` → `pocketagent:native-live-text-result`), external monitor / Samsung DeX / Desktop Mode font & density scaling + overlay sizing bounds, and counts-only Picture-in-Picture state machine (`OPEN_AGENTS` / `TOGGLE_VOICE` RemoteActions only, App Lock `FLAG_SECURE` auto-enter suppression & immediate lock/idle/logout redaction) (PA-385).
  - `AttentionInbox`, `AttentionInboxStore`, `QRPairing`, & `HomeQuickActions` — Pure-JVM memory-only Attention & Triage Inbox client/store (`stateGeneration` invalidation, explicit-action-only Allow/Deny with zero timers, CI failures, Knowledge Studio due reviews, `inbox/digest-*.md` toggle with 409 reload), zero-secret `pocketagent://pair` QR parser + PA-224 Device Auth state machine + multi-`Set-Cookie` extractor + deferred profile committer, and 4-shortcut App Icon catalog with `DeferredUnlockBuffer` lock deferral (PA-384).
  - `VoiceModeState`, `SpokenCuePolicy`, & `OnDeviceSpeechPolicy` — Pure-JVM full-screen Voice Mode state machine (memory-only active-turn captions cleared on dismiss/lock/logout/switch/session end, turn-boundary haptics, automatic Keep Awake lease, `openVoiceMode` validation), opt-in headphone spoken cues policy (default OFF, fixed generic templates, secret/command/path/diff rejection, wired/Bluetooth headphone-only route gating, 4 s cooldown), and on-device offline speech policy (preferring Android 13+ `createOnDeviceSpeechRecognizer`, explicit cloud fallback disclosure, and single-mic `AudioMicOwnershipState` arbitration) (PA-383).
  - `CommandPalette`, `DropPayloadValidator`, `OfflineNotesCache`, & `OfflineStudySyncQueue` — Pure-JVM in-memory Command Palette validator/fuzzy matcher (64 KB UTF-8 surrogate-safe trimming, per-item skip), split-screen drop payload validator (raster allowlist excluding SVG, magic bytes, 5 items / 20 MiB cap, `FilenameSanitizer`), encrypted per-server Markdown + Knowledge Studio LRU cache (default OFF, 50 notes / 10 MiB, `.obsidian/` rejection), Markdown block parser, and `PATCH /api/notes/vaults/:id/learning/mastery` sync queue with `409 version_conflict` parking (PA-379).
  - `VoiceMemoStaging`, `HeadlessClient`, `HeadlessAutomationPolicy`, & `QuickLookPolicy` — Pure-JVM voice memo canonical-path containment & orphan sweep, default-OFF external automation caller authorization (`automation_key` constant-time verification + explicit confirmation fallback for `CREATE_NOTE` + zero unverified `AskPocketAgent` return), fail-closed headless capture/status/`AskPocketAgent` client (rejecting shell commands & never auto-approving), and strict `openQuickLook` MIME/origin/20 MiB download/12 MiB markup return validation & per-preview temp dir cleanup (PA-378).
  - `DocumentScannerPolicy` & `AppSearchIndexPolicy` — Pure-JVM ML Kit scanner request/bounds/MIME/12 MiB cap/cache-containment validation (`openDocumentScanner` → `pocketagent:native-scan-result`) and opt-in local-only Android AppSearch allowlist validation, per-entry bad-item skipping, surrogate-safe truncation, opaque SHA-256 IDs, and locked deferral/wipe state machine (`syncSpotlightItems` → `pocketagent:native-spotlight-resync`) (PA-376).
  - `NetworkPathState`, `NsdDiscovery`, `WindowTitleSync`, `ToastPayload`, `KeepAwakePolicy`, & `TerminalPinchQuantizer` — Pure-JVM 250 ms debounced network-transition tracker (`pocketagent:network-change`), `_pocketagent._tcp` mDNS TXT/URL validation (`MDNS_TXT_KEYS`), redacted task-title state machine (`setWindowTitle`), strict 120-code-point toast validator (`showToast`), ref-counted Keep Awake lease state machine (`setKeepAwake` + manual toggle), and discrete `9..28 pt` PTY pinch quantizer + route eligibility policy (`pocketagent:terminal-zoom`) (PA-377).
  - `NativeChrome` (`NativeDockStateMachine`, `NativeApprovalBannerQueue`, `NativeVoiceHUDStateMachine`, `NativeLiveStatusPillStateMachine`, `NativeChromeValidator`, `NativeChromeLimits`) — Pure-JVM Material 3 adaptive Bottom Dock / NavigationRail, FIFO Approval Banner queue (never auto-approving), Voice HUD / `MediaSession` controls, and Breakout Live Status Pill state machines with strict allowlist validation (PA-375).
  - `HapticsPolicy` & `PredictiveBackPolicy` — Pure-JVM 7-style haptic mapping/App Lock gating and Android 14+ Predictive Back route safety & edge-gesture exclusion policy (PA-374).
  - `SharePayload` (`CaptureDestination`, `SharePayloadExtractor`, `CaptureDestinationPolicy`) & `OfflineCaptureQueue` (`OfflineCaptureQueueStore`, `CaptureRetryPolicy`, `CaptureQueueFlusher`, `HttpCaptureTransport`) — File-locked atomic offline capture queue with corrupt-index quarantine, exponential backoff, idempotent `captureId`/`uploadedAttachmentId` retries, and origin-change detaching (PA-372).
  - `WidgetSummary` & `WidgetInteractivity` (`WidgetSummarySnapshot`, `WidgetSummaryMapper`, `WidgetSummaryRedactor`, `WidgetSummarySnapshotStore`, `WidgetSummaryClient`, `WidgetPinnedShortcut`, `WidgetDeepLinks`, `WidgetRefreshThrottleState`, `WidgetRefreshThrottleStore`, `PersistedWidgetAppLockChecker`, `WidgetSummaryRefreshCoordinator`, `AgentsStatusTilePresentation`) — Counts-only interactive Home Screen widget model with zero-secret sanitization, 15 s clock-skew-safe manual throttling, closed read/open pinned shortcut enum, and fail-closed App Lock redaction (PA-372 / PA-380).
  - `LiveUpdatePolicy` (`LiveUpdateLabel`, `LiveUpdateCoalescer`, `LiveUpdateNotificationModel`) — Fixed-generic-label Live Update state machine, 4-CI cap, coalescing, and clear-on-completion (PA-372).
  - `AssetPrefetcher` (`AssetCacheConfig`, `PrefetchAssetTarget`, `AssetPrefetcher`, `PrefetchedAssetIndex`) & `ThemeSurface` (`NativeThemeSurfaceKind`, `ThemeSurfaceRgb`, `ThemeSurfacePayload`, `ThemeSurfaceValidator`, `ShellSurfacePolicy`) — Origin-filtered `/assets/*` & `/fonts/*` HTML tag extraction, `/api/*` & cross-origin rejection, strict `#RRGGBB` + allowlist validation, and launch-skeleton / edge-to-edge surface policies (PA-373).
  - `NativeInkPolicy` (`NativeInkRequestValidator`, `NativeInkExportGeometry`, `NativeInkNormalizer`, `NativeInkDeviceSupportPolicy`, `NativeInkPalmRejectionPolicy`, `NativeInkHistoryStack`) — Pure-JVM validation, padded/pixel-capped export geometry, W3C `tiltX`/`tiltY` + pressure normalization, stylus palm rejection, and bounded in-memory undo/redo history (PA-370).
  - `DeviceLayoutPolicy`, `WindowLaunchRequest`, `URLRoutingPolicy` — Jetpack WindowManager `FoldingFeature` posture classification (`phone`, `fold-closed`, `fold-open`, `fold-tabletop`, `fold-book`, `tablet`) and Split-Screen / in-app sheet routing.
  - `HardwareKeyCatalog` — Closed hardware keyboard shortcut catalog (`PocketAgent`, `Navigation`, `Session`, `Window`: `Ctrl+/` / `Meta+/`, `Ctrl+Shift+L`, `Esc`, `Ctrl+C/D/Z/L/R`, `Ctrl+K`, `Ctrl+R`, `Ctrl+Shift+S`, `Ctrl+[`, `Ctrl+N`) with HUD section formatting and App Lock blocking (PA-369 / PA-376).
  - `PocketAgentDeepLink`, `DeepLinkRouter`, `LastRouteStore` — Zero-secret `pocketagent://` URI parser and safe `#/...` hash router (`agents`, `notes`, `daily-note`, `ink`, `native-capture`, `voice`, `inbox`).
  - `AudioFocusPolicy`, `DownloadPolicy` (`FilenameSanitizer`, `DownloadRequestValidator`), `NotificationPolicy` — Ref-counted audio lease tracker, download sanitization/origin checks, and Android notification channel specs (`Approvals`, `Agent Activity`, `CI Builds`, `Background Live Connection`).
  - `NativePush` (`NativePushSanitizer`, `ApprovalActionSpec`, `NativePushServerMatcher`, `ApprovalActionExecutor`, `PushEventsSseParser`, `PushSseConnectionPolicy`, `UnifiedPushTokenFactory`, `FcmClientConfig`, `NativePushPayloadDecoder`, `RemotePushReceiverPolicy`, `LiveActivityStatusTracker`, `NativePushRegistrationState`) — Generic-only push sanitization, lock-screen `authenticationRequired` action specs, non-detaching server identity matching, `404`/`409`/`401`/`403` handling, SSE frame parsing & 45 s watchdog timeout, UnifiedPush/FCM decoding, and never-auto-approve invariants (PA-371).
  - `AppLockPolicy`, `DeferredUnlockBuffer` — Exhaustive App Lock gating rules for deep links, notification taps, background approval actions, live connection pausing, watch companion execution, bridge messages, hardware shortcuts, downloads, toggles, and `FLAG_SECURE`.
  - `WatchCompanion` & `WatchPhoneCoordinator` — Versioned (`v = 1`) Wearable Data Layer wire protocol (strict per-type key allowlists, 16 KiB / 12-card caps, per-item bad-card skipping, secret/command rejection, surrogate-safe 2,000-code-point cap, counts-only complication/tile snapshots) and fail-closed phone coordinator reusing `ApprovalActionExecutor`/`NativePushServerMatcher`, `OfflineCaptureQueueStore`, and `WidgetSummary` (PA-381).
- **`:app`** (`apps/android/app/`) — Android application (`com.shifamily.pocketagent`):
  - `MainActivity.kt` & `BreakoutActivity.kt` + `multiwindow/MultiWindowLauncher.kt` — Adjacent Split-Screen breakout windows (`FLAG_ACTIVITY_LAUNCH_ADJACENT | FLAG_ACTIVITY_NEW_TASK | FLAG_ACTIVITY_MULTIPLE_TASK`) on tablets and unfolded foldables, plus `InAppWebSheet` on phones / closed foldables.
  - `input/HardwareKeyRouter.kt` & `ui/screens/KeyboardShortcutHudOverlay.kt` — Activity (`dispatchKeyEvent`, `onKeyShortcut`, `onProvideKeyboardShortcuts`) + Compose (`onPreviewKeyEvent`) hardware keyboard capture dispatching `OriginGuard`-checked `pocketagent:native-key` (`cancelable: true`) plus the in-app `Ctrl+/` / `Meta+/` Keyboard Shortcut Discoverability HUD (`PocketAgent`, `Navigation`, `Session`, `Window`), blocked under App Lock (PA-369 / PA-376).
  - `scanner/DocumentScannerLauncher.kt` — Turnkey ML Kit Document Scanner (`GmsDocumentScanning`) with Play Services fallback, strictly in-memory PDF/JPEG conversion (max 20 pages, 12 MiB raw cap), immediate temp cache deletion, and App Lock denial (PA-376).
  - `search/AppSearchIndexManager.kt` — Opt-in app-private, local-only Android AppSearch (`LocalStorage`, zero cloud sync, not exposed to system-wide OS search) behind the default-OFF **Index Titles for Quick Search** toggle in `ServerSwitcherSheet`, powering the **Indexed Titles (Local)** results inside `Ctrl+K` `CommandPaletteDialog` (`searchTitleHits` / `searchTitles`) and storing strictly `{ id, kind, title, route }` with opaque SHA-256 IDs, RAM deferral while disabled/locked, `pocketagent:native-spotlight-resync`, and immediate wipe on logout, server delete, or toggle off (PA-376).
  - `network/ConnectivityObserver.kt`, `network/NsdBrowser.kt`, `display/KeepAwakeManager.kt`, `ui/screens/ToastOverlay.kt`, & `ui/theme/WindowTitleSyncEffect.kt` — `ConnectivityManager` 250 ms debounced instant reconnect (`pocketagent:network-change`, deferred while locked), onboarding-scoped `NsdManager` `_pocketagent._tcp.` LAN discovery (API 34+ `ServiceInfoCallback`, API 37 `ACCESS_LOCAL_NETWORK` non-blocking scan CTA, pre-fill + `/health` probe without auto-connect), ref-counted `FLAG_KEEP_SCREEN_ON` (**Display → Keep Screen Awake** toggle + `setKeepAwake` deferred leases), 1.6 s floating OSC52 pill toast (denied/cleared while locked, zero clipboard logging), redacted `ActivityManager.TaskDescription` / header titles, and PTY-only `ScaleGestureDetector` terminal pinch-to-zoom (`pocketagent:terminal-zoom`) (PA-377).
  - `audio/` (`AudioFocusManager.kt`, `SpokenCueService.kt`, `OnDeviceSpeechRecognizer.kt`) & `ui/voice/VoiceModeScreen.kt` — Process-scoped `AudioFocusRequest` + single-mic `AudioMicOwnershipState` arbitration + lease-scoped `MediaSession` Bluetooth controls, full-screen 120 Hz eyes-free `VoiceModeScreen` (draw-only reactive orb + 36 harmonic spokes, Push-to-Talk/Interrupt/Mute/End/Minimize, memory-only active-turn captions, automatic Keep Awake lease, launchable from VoiceHUD expand, Dock/Rail, `voice_mode` App Icon Shortcut, Quick Settings Tile `pocketagent://voice-mode`, or `openVoiceMode`), default-OFF `SpokenCueService` (`TextToSpeech` + `AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK` strictly on wired/Bluetooth headphones with fixed generic templates), and `OnDeviceSpeechRecognizer` (Android 13+ on-device preference with explicit cloud disclosure) wired into `NativeQuickCaptureSheet` and `CommandPaletteDialog` (PA-369 / PA-375 / PA-383).
  - `ink/` (`NativeInkSheet.kt`, `NativeInkCanvasView.kt`, `NativeInkExporter.kt`, `StylusCapabilityDetector.kt`) — Optional Phase 1.5 Jetpack Ink (`androidx.ink`) low-latency stylus benchmark sheet (`InProgressStrokesView` front-buffered rendering + `MotionEventPredictor`, stylus palm rejection, pen/highlighter/eraser, undo/redo, strictly in-memory 8-bit sRGB PNG + normalized vector JSON export, denied under App Lock).
  - `download/AuthenticatedDownloadManager.kt` — `OkHttp` authenticated downloads (same-origin cookies, `SameOriginRedirectPolicy`, `FilenameSanitizer`) into scoped `MediaStore.Downloads` with 1-tap Android SAF `ACTION_CREATE_DOCUMENT` ("Save As…").
  - `notifications/` (`LocalNotificationManager.kt`, `LiveUpdateNotificationManager.kt`, `PushEventsForegroundService.kt`, `UnifiedPushManager.kt`, `PocketAgentUnifiedPushService.kt`, `FcmPushManager.kt`, `PocketAgentFirebaseMessagingService.kt`, `ApprovalActionReceiver.kt`, `NativePushCoordinator.kt`) — Notification Channels (`pocketagent_approvals`, `pocketagent_sessions`, `pocketagent_ci_builds`, `pocketagent_live_connection`, `pocketagent_live_updates`), zero-cloud opt-in **Background Live Connection** SSE `ForegroundService` over LAN/Tailscale (`/api/push/events` with 45 s socket read timeout for 15 s server heartbeats, pausing/clearing on logout, server delete, or App Lock), full **UnifiedPush** distributor registration & generic receipt (`org.unifiedpush.android:connector:3.3.6`), compile-safe optional **FCM** service (dormant in credential-free builds; enabled only when self-hosters build with `POCKETAGENT_FCM_*` or an untracked `google-services.json`), Android 16/17 promoted Live Updates (`Notification.ProgressStyle` on API 36+, standard progress fallback on API 31–35), and non-exported `ApprovalActionReceiver` handling `setAuthenticationRequired(true)` Allow/Deny actions with `serverId`/origin verification and `404`/`409`/`401`/`403` fallback (never auto-approving, zero timeouts).
  - `capture/` (`ShareCaptureActivity.kt`, `ShareIntentParser.kt`, `CaptureQueueCoordinator.kt`, `CaptureUploadWorker.kt`, `CaptureTargetMetadataCache.kt`, `VoiceMemoRecorder.kt`, `NativeQuickCaptureSheet.kt`, `QuickCaptureTileService.kt`) — System-wide `ACTION_SEND` / `ACTION_SEND_MULTIPLE` Share Sheet capture AND zero-load native Quick Capture sheet (Bottom Dock/Rail `+`, offline `ConnectionBanner`, App Shortcut, Quick Settings Tile, `pocketagent://native-capture`) with Photo Picker, lock-aware runtime `CAMERA`-permission-gated Camera (`TakePicture` with graceful denial & immediate temp wipe), ML Kit Document Scanner, and M4A/AAC voice memos (`MediaRecorder` + live timer/level meter + `AudioFocusManager`), direct online OkHttp upload + `OfflineCaptureQueueStore`/WorkManager offline fallback, and immediate temp-file wipe on upload, handoff, discard, or App Lock (PA-372 / PA-378).
  - `actions/` (`OkHttpHeadlessTransport.kt`, `PocketAgentAppActions.kt`) & `security/ExternalAutomationManager.kt` — Default-OFF opt-in **Tasker & Intent Automation** (`ServerSwitcherSheet`, Keystore + Tink AEAD per-install 256-bit `automation_key` in backup-excluded storage, wiped on disable/logout/all-servers-deleted; `PocketAgentAppActionsReceiver` disabled at `PackageManager` level while OFF) plus minimal exported `PocketAgentAppActionsActivity` for Google App Actions `actions.intent.CREATE_NOTE` (requiring explicit interactive confirmation with zero pre-confirm side effects and zero result data returned to unverified callers; never returning `ASK_POCKET_AGENT` / `CHECK_STATUS` to unverified callers; fail-closed App Lock, zero raw shell commands, never auto-approving) (PA-378).
  - `viewer/` (`ArtifactFetcher.kt`, `ArtifactMarkupExporter.kt`, `NativeArtifactViewerScreen.kt`) — In-app PDF (`PdfRenderer`), image, and text viewer handling `openQuickLook` (`capabilities.quickLook = true`) with 20 MiB isolated per-preview staging (wiped immediately on dismiss/App Lock), optional Jetpack Ink markup returning marked-up output strictly in memory (`<= 12 MiB`) over `pocketagent:native-quicklook-result`, and `FileProvider` Share / Open-With (PA-378).
  - `widget/` (`PocketAgentGlanceWidget.kt`, `PocketAgentDeskMonitorWidget.kt`, `PocketAgentWidgetConfigActivity.kt`, `PocketAgentWidgetCoordinator.kt`, `WidgetRefreshWorker.kt`), `dream/` (`DeskMonitorScreen.kt`, `PocketAgentDeskMonitorDreamService.kt`), & `tiles/` (`QuickSettingsTileHelper.kt`, `VoiceAssistTileService.kt`, `AgentsStatusTileService.kt`) + `capture/QuickCaptureTileService.kt` — Interactive Small (2×2), Medium (4×2), and large-format 4×3 Desk Monitor (`widgetCategory="home_screen|keyguard"`) Jetpack Glance widgets with one-tap Refresh `ActionCallback` (15 s throttled via `WidgetSummaryRefreshCoordinator` including counts-only `/api[/hub]/ci/agent-builds`), Quick Capture (`pocketagent://native-capture`), Desk Monitor OLED Dim-Night styling & `pocketagent://inbox` / `pocketagent://agents` deep links, Android `DreamService` charging-stand / Hub-Mode desk monitor (`Sensor.TYPE_LIGHT` + night-hour auto-dimming, burn-in drift, `FLAG_SECURE` when locked), reconfigurable `PocketAgentWidgetConfigActivity` (closed read/open `WidgetPinnedShortcut` enum: `None`, `Open Approvals`, `Open Daily Note`, `Open Ink Notebook`), fail-closed App Lock badge redaction (never Allow/Deny), plus all 3 Quick Settings shade `TileService` controls (`QuickCaptureTileService`, `VoiceAssistTileService`, `AgentsStatusTileService`) (PA-372 / PA-378 / PA-380 / PA-386).
  - `ui/terminal/TerminalMacroBar.kt`, `ui/diff/NativeDiffViewerScreen.kt`, & extended `ui/chrome/TabletopControlDeck.kt` — Opt-in 1-finger Compose `pointerInput` PTY touch trackpad, scrollable custom command macro strip + `TerminalMacroEditorSheet` (`pocketagent:native-key`), Foldable Half-Open Tabletop Terminal mode (live terminal above hinge; macro strip + quick keybar + touch trackpad below hinge), and 120 Hz Compose Git Diff & Artifact Reviewer (unified on phones, toggleable side-by-side Split on tablets/unfolded foldables, file jumper, prev/next hunk nav, line-level Ask Agent pre-fill via `pocketagent:native-diff-ask-agent` without auto-sending, Artifacts tab opening in `NativeArtifactViewerScreen`, strictly memory-only cache wiped on dismiss/lock/logout/switch) (PA-388).
  - `meeting/` (`MeetingRecorderService.kt`, `MeetingRecorderCoordinator.kt`, `MeetingUploadWorker.kt`, `MediaCodecMeetingAudioTranscoder.kt`, `TinkMeetingStagingCipher.kt`, `MeetingRecorderScreen.kt`) & `shortcuts/PocketAgentEntityCoordinator.kt` — Crash-safe `foregroundServiceType="microphone"` background meeting recorder (survives screen-off/Doze/process kill, phone-call AudioFocus pause/resume, App Lock safe background continuation, WorkManager 16 kHz mono PCM16 transcode & Notes auto-ingest, immediate audio wipe) plus in-memory dynamic entity shortcuts for Hosts, Pocket Agents, and Notes Vaults (PA-389).
  - `bubble/` (`BubbleNotificationManager.kt`, `BubbleActivity.kt`) & `ui/chrome/DesktopAdaptiveChrome.kt` — Default-OFF opt-in Floating Approval & Chat Bubbles (`NotificationCompat.BubbleMetadata`, `allowEmbedded="true"`, `resizeableActivity="true"`, App Lock redaction, explicit-only Allow/Deny, zero-secret metadata, instant logout/server-switch dismissal) plus Android Desktop Mode / Samsung DeX / ChromeOS collapsible sidebar, compact window header bar (Quick Capture / Command Palette / Diff / Reload / New Window), hover tooltips, right-click context menus, `Ctrl+1..4` tab shortcuts, and multi-instance isolated windows (`DesktopWindowRegistry`) (PA-390).
  - `security/AndroidClientIdentityBackend.kt`, `network/MTLSNetworkConfig.kt`, `sync/ProfileBackupManager.kt`, & `ui/chrome/TabletopControlDeck.kt` — Device-only non-exportable `AndroidKeyStore` `.p12`/`.pfx` mTLS storage wired into `WebViewClient.onReceivedClientCertRequest` and all native OkHttp SSLContext clients (preserving OS TLS server-trust verification; immediate revocation + `WebView.clearClientCertPreferences` / OkHttp pool eviction on delete or origin edit), default-OFF encrypted SAF export/import + optional E2EE Android Block Store sync carrying strictly non-secret server URLs/labels and `TerminalMacroStore` snippets, and hinge-aware Half-Fold Tabletop Split control deck (PA-391).
  - `diagnostics/` (`DiagnosticsHealthTracker.kt`, `DiagnosticsScreen.kt`) — On-device Diagnostics & Network Inspector sheet accessible from `ServerSwitcherSheet` → **Diagnostics** (denied & dismissed immediately while App Lock is active), displaying strictly scrubbed active server origin (never query/token/path), Chromium WebView version, Android API level & foldable posture, live `/health` latency, network interface & reconnect count, OkHttp + WebView disk cache sizes, active-server scoped offline queue counts, push transport state & 8-hex scrubbed token prefix, and one-tap **Copy Redacted Summary** (zero cookies, keys, bearer prefixes, paths, prompts, or note content) (PA-386).
  - `security/EncryptedServerStorePersistence.kt`, `security/EncryptedPushStatePersistence.kt`, & `security/EncryptedSessionCookieMirror.kt` — Android Keystore + Google Tink AEAD (`AES256_GCM`) encrypted `ServerStore`, native push state, and zero-load filtered session cookie mirror in `noBackupFilesDir`, excluded from Auto Backup via `backup_rules.xml` and `data_extraction_rules.xml`.
  - `security/AppLockManager.kt` — Opt-in `BiometricPrompt` (`BIOMETRIC_STRONG | DEVICE_CREDENTIAL`), process-lifecycle background locking, and `WindowManager.LayoutParams.FLAG_SECURE` when locked.
  - `cache/WebCacheManager.kt` — Persistent 100 MiB OkHttp disk cache + cookie-free, redirect-blocking static asset prefetcher and same-origin `WebView` `/assets/*` & `/fonts/*` serving, with server-deletion eviction and cookie-preserving **Clear Web Cache** (PA-373).
  - `haptics/HapticsManager.kt` & `ui/screens/PredictiveBackOverlay.kt` — Android 7-style tactile haptics (`HapticFeedbackConstants` + API 31+ `VibrationEffect`, denied while locked) and Android 14+ Predictive Back (`OnBackPressedDispatcher` / `PredictiveBackHandler`, `android:enableOnBackInvokedCallback="true"`, edge progress indicator, OS `setSystemGestureExclusionRects` on Notes/Ink/xterm/`/code/`, and `pocketagent:navigate` `action: 'back'` on safe detail routes) (PA-374).
  - `webview/PocketWebView.kt` + `assets/BridgeScript.js` — Persistent Chromium `WebView` (`LOAD_DEFAULT` disk cache + `WebCacheManager` static asset serving, `postVisualStateCallback` first-paint crossfade, flushed `CookieManager` `HttpOnly` cookies, origin-scoped `WebViewCompat` document-start script & `WebMessageListener`, `WebViewTransport` `onCreateWindow`, `setDownloadListener`, Chrome Custom Tabs external link handoff, and strict TLS verification via `network_security_config.xml`).
  - `palette/` (`CommandPaletteStore.kt`, `CommandPaletteDialog.kt`), `drop/NativeDropTarget.kt`, & `offline/` (`TinkOfflineNotesCipher.kt`, `OfflineStudySyncWorker.kt`, `OfflineNotesCoordinator.kt`, `OfflineReaderScreen.kt`) — Compose `Ctrl+K` Command Palette (`↑`/`↓`/`Enter`/`Ctrl+Enter` adjacent multi-window/`Esc`, combining strictly in-memory live web items with opt-in local-only AppSearch **Indexed Titles (Local)** hits when enabled and unlocked), Compose `Modifier.dragAndDropTarget` split-screen drop handling (`pocketagent:native-drop`, denied while locked or on `/code/`), and default-OFF Tink AEAD encrypted Offline Notes & Knowledge Studio Reader in backup-excluded `noBackupFilesDir/offline-notes/` with WorkManager mastery sync, `409 version_conflict` confirmation, and `OfflineCaptureQueueStore` quick notes (PA-379 / PA-376).
  - `ui/chrome/` (`NativeChromeStore.kt`, `AdaptiveNavigationChrome.kt`, `ApprovalBanner.kt`, `VoiceHUD.kt`, `LiveStatusPill.kt`) — Native Compose Material 3 adaptive floating Bottom Dock (compact phone / closed fold) & persistent `NavigationRail` (tablet / unfolded fold), top `ApprovalBanner` (fixed generic copy, explicit Open/Deny/Allow, never auto-approving), reactive `VoiceHUD` (compact + expanded), and draggable 4-corner Breakout `LiveStatusPill` synced to `WindowInsets.ime`, `AppLockPolicy`, and `html.android-native[data-native-dock='visible']` (PA-375).
  - `ui/screens/` & `ui/theme/SystemBarSurfaceSync.kt` — Responsive Phone/Foldable/Tablet `ServerOnboardingScreen`, `ServerSwitcherSheet` (with **Clear Web Cache**), `LaunchSkeleton` crossfade overlay, `SystemBarSurfaceSyncEffect` (`WindowInsetsControllerCompat` light/dark system bar icons + `#ffffff`/`#0b0e13` edge-to-edge sync), `ConnectionBanner`, `DownloadBanner`, `InAppWebSheet`, `LockScreenOverlay`, and `RootShellScreen`.
  - `ui/inbox/AttentionInboxScreen.kt`, `ui/onboarding/QRPairingScannerScreen.kt`, & `shortcuts/AppShortcutsManager.kt` — Native 120 Hz Material 3 Attention & Triage Inbox (`PullToRefreshBox`, `SwipeToDismissBox` swipe-right Allow / swipe-left Deny strictly gated on `explicitUserAction = true`, failed CI builds, Knowledge Studio due reviews, `inbox/digest-*.md` native checklist toggles, `pocketagent:attention-inbox-action`, memory-only wiped on lock/logout/switch/delete), CameraX + bundled ML Kit QR scanner with manual paste fallback + PA-224 Device Auth (`/api/auth/device/start` → `XXXX-XXXX` → `/api/auth/device/poll` → `CookieManager` & Keystore mirror + deferred profile commit), and `ShortcutManagerCompat` registration of all 4 App Icon Shortcuts (`Quick Capture`, `Voice Mode`, `Attention Inbox`, `Scan Document`, all deferred while locked) (PA-384).
  - `scanner/LiveTextScannerScreen.kt`, `ui/theme/PointerAndFocusPolish.kt`, `ui/layout/ExternalDisplayDetector.kt`, & `pip/` (`PiPStatusCoordinator.kt`, `PiPActionReceiver.kt`, `PiPStatusScreen.kt`) — CameraX + bundled on-device ML Kit Text Recognition v2 (`openLiveTextScanner` → in-memory `pocketagent:native-live-text-result`, denied while locked, zero disk/log persistence), `Modifier.hoverable` + pointer-hand + keyboard focus traversal rings and external monitor / Samsung DeX / Android Desktop Mode scaling (`ExternalDisplayScaleWrapper`), and true Android `PictureInPictureParams` mini-monitor rendering counts-only running agents + pending approvals + generic phase with strictly **Open Agents** / **Toggle Voice** `RemoteAction`s (never Allow/Deny), immediately redacting & exiting on idle, logout, or App Lock without bypassing `FLAG_SECURE` / Recents redaction (PA-385).
  - `watch/` (`WatchDataLayerBridge.kt`, `PhoneWearableListenerService.kt`) — Phone-side Wearable Data Layer bridge syncing counts-only summaries/minimal approval cards to `:wear`, proxying explicit wrist Approve/Deny and voice capture, and pushing immediate wipe summaries on App Lock, logout, server switch, or deletion (PA-381).
  - `ui/layout/DeviceFormFactor.kt` — Live Jetpack WindowManager `WindowInfoTracker` (`FoldingFeature`) & `WindowMetricsCalculator` posture and multi-window tracking.
- **`:wear`** (`apps/android/wear/`) — Standalone Wear OS 4 companion application (`com.shifamily.pocketagent.wear` namespace, `com.shifamily.pocketagent` applicationId for Wearable Data Layer pairing, `minSdk 33`, zero WebView, zero `INTERNET` permission, zero credentials on watch) (PA-381):
  - `datalayer/` (`WatchSessionManager.kt`, `WatchDataLayerListenerService.kt`) — Wearable Data Layer client (`DataClient` / `MessageClient` / `CapabilityClient`) validating all envelopes via `:core`'s `WatchMessageCodec` and persisting strictly counts-only complication/tile snapshots in `noBackupFilesDir`.
  - `ui/` (`WatchMainActivity.kt`, `WatchStatusScreen.kt`, `WatchApprovalDetailScreen.kt`, `WatchVoiceCaptureScreen.kt`) — Compose for Wear OS status overview, explicit **Allow** / **Deny** detail confirmation (never auto-approving, never exposed on list cards/tiles/complications), and Wear OS dictation (`RecognizerIntent`) sending 2,000-code-point-bounded notes to the phone's `OfflineCaptureQueueStore` (Daily Note / Inbox).
  - `complication/PocketAgentComplicationService.kt` & `tile/PocketAgentTileService.kt` — Counts-only Watch Face Complications (`SuspendingComplicationDataSourceService`: `SHORT_TEXT`, `RANGED_VALUE`, `LONG_TEXT`) and ProtoLayout Wear Tile (`TileService`), hiding counts and showing neutral Locked/Sign-in states whenever phone App Lock is active or signed out.

## Development Workflow on `homesrv`

The Android SDK (`platforms/android-37.0`), JDK 17, Gradle caches, and headless emulators live on `homesrv` and are exposed via transparent SSH wrapper commands in PATH: `android-gradle`, `android`, `adb`, and `android-emu`. Both sides share `/data/homes/stoneshi/src/...`.

### Fast Unit Tests (`:core:test`, no emulator required)

```bash
cd apps/android
android-gradle :core:test
```

### Build Debug APKs (`:app` & `:wear`)

```bash
cd apps/android
android-gradle :app:assembleDebug
# Output: apps/android/app/build/outputs/apk/debug/app-debug.apk
android-gradle :wear:assembleDebug
# Output: apps/android/wear/build/outputs/apk/debug/wear-debug.apk
```

### Signed Release APK / AAB & Device Install (`scripts/`)

```bash
# Signed Release APK + AAB (run on Android SDK host / CI; never commit .jks/.keystore files)
POCKETAGENT_KEYSTORE_PATH=/secure/pocketagent-release.jks \
POCKETAGENT_KEYSTORE_PASSWORD='...' \
POCKETAGENT_KEY_ALIAS=pocketagent \
POCKETAGENT_KEY_PASSWORD='...' \
  ./apps/android/scripts/build-release.sh

# Unsigned release smoke build (CI / container check)
./apps/android/scripts/build-release.sh --unsigned

# Install onto USB or Wi-Fi Wireless Debugging device(s)
./apps/android/scripts/install-device.sh --list
./apps/android/scripts/install-device.sh --connect 192.168.1.50:42123
./apps/android/scripts/install-device.sh --device <serial>
```

### Automated `android-emu` Visual & UI QA Suite (`scripts/android-emu-qa.mjs`)

```bash
# Full end-to-end QA across pixel, fold (closed/open/half tabletop), and tablet
# Outputs deterministic JSON + PNG report under gitignored apps/android/build/qa-report/
node apps/android/scripts/android-emu-qa.mjs

# Optional targeted device subset or subcommands
node apps/android/scripts/android-emu-qa.mjs --devices=pixel,fold,tablet --skip-build
node apps/android/scripts/android-emu-qa.mjs check-overlaps --self-test
node apps/android/scripts/android-emu-qa.mjs inspect-png apps/android/build/qa-report/pixel-structured-chat.png --expect=light-chat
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
- **Screen protection under App Lock**: `MainActivity` sets `WindowManager.LayoutParams.FLAG_SECURE` whenever locked (and on `onUserLeaveHint` when App Lock is enabled) so screenshots and Recents thumbnails never leak content. Auto-PiP is disabled whenever App Lock is enabled, and engaging App Lock while in PiP immediately redacts to a neutral placeholder, clears `RemoteAction`s, applies `FLAG_SECURE`, and exits PiP.
- **Zero-secret Diagnostics & Desk Monitor (PA-386)**: `DiagnosticsScreen` and **Copy Redacted Summary** emit strictly scrubbed `DiagnosticsSnapshot` values (origin-only URLs, 8-hex push token prefixes, zero cookies/keys/bearer prefixes/paths/prompts/note content) and are denied/dismissed immediately while App Lock is active; the Glance Desk Monitor widget (`home_screen|keyguard`) and `PocketAgentDeskMonitorDreamService` display counts-only status + CI badge, redact fail-closed under App Lock (`FLAG_SECURE` on the Dream window), and offer only Refresh and `pocketagent://inbox` / `pocketagent://agents` deep links (never Allow/Deny).
- **In-memory Live Text OCR & PiP privacy (PA-385)**: ML Kit Text Recognition v2 frames and extracted strings remain strictly in RAM (zero disk persistence, zero logs, `Cancel` leaves web state untouched, denied under App Lock); PiP displays counts + generic phase only (never prompts, commands, diffs, or transcripts) and exposes only **Open Agents** / **Toggle Voice** `RemoteAction`s (never Allow/Deny).
- **Strict TLS verification**: `WebViewClient.onReceivedSslError` always calls `handler.cancel()`. Private/self-signed CAs are supported cleanly via Android User Certificates trusted in `res/xml/network_security_config.xml`.
- **In-memory native ink spike (PA-370)**: Raw Jetpack Ink strokes and rasterized PNGs live strictly in RAM (never written to disk, cache, or MediaStore), **Cancel** leaves web note state untouched, and `openNativeInkSheet` is denied (and any open sheet dismissed & wiped) whenever App Lock is active.

---

## Jetpack Ink Latency Spike (PA-370): Benchmark Protocol & Go/No-Go Template

> **Status: Pending physical tablet/stylus evaluation.**
> PA-370 has been built and verified on the headless `homesrv` Android toolchain (`:core:test`, `:app:assembleDebug`, and `android-emu` `tablet` & `fold` smoke/bridge checks). Real hardware front-buffered latency (`GLFrontBufferedRenderer`), 120 Hz display motion prediction (`MotionEventPredictor`), physical palm rejection, S Pen / USI 2.0 / OnePlus Stylo tilt & pressure feel, and slow-motion ink-to-tip lag **cannot be measured in an emulator**. Run the protocol below on physical Android tablet/foldable hardware and fill in observed numbers before deciding on Phase 4F.

### Test Protocol (Physical Android Tablet / Foldable + Stylus)

1. **Build & install Debug/Release APK onto target device:**
   ```bash
   cd apps/android
   android-gradle :app:assembleDebug
   adb -s <device-serial> install -r app/build/outputs/apk/debug/app-debug.apk
   ```
   Connect to a PocketAgent server or Hub (record LAN / Tailscale / TLS details), open a blank **Ink Notebook** page (`zoom: 100%`), and verify `window.__pocketAgentNative.capabilities.pencilKit === true` and the **Native Ink** button appears in the Ink Floating Action Bar (and in **Quick Capture**).
2. **Record test environment:**
   - **Tester / Date:** `_TBD_`
   - **Device model & display refresh rate (60 Hz / 90 Hz / 120 Hz):** `_TBD_` (e.g., Galaxy Tab S9 / Z Fold / Pixel Tablet / OnePlus Pad)
   - **Android version & Chromium WebView version (`chrome://version` / Android System WebView):** `_TBD_`
   - **Stylus model & protocol (S Pen / USI 2.0 / OnePlus Stylo / Bluetooth):** `_TBD_`
   - **App commit / build type:** `_TBD_`
   - **Server connection (LAN / Tailscale / TLS):** `_TBD_`
3. **Run paired trials** alternating between **Chromium WebView Canvas** (`InkNotebookView.tsx`, blank page, 100% zoom) and **Native Jetpack Ink** (`InkFloatingActionBar` → **Native Ink**):
   - **T1 — Ink-to-tip lag (fast strokes):** Draw rapid diagonal strokes and figure-8 loops across the canvas. Film with a second phone at 240 fps slow-motion and count frames between stylus tip movement and rendered ink pixel (~4.2 ms/frame); also record perceived responsiveness (1–5).
   - **T2 — Small cursive & quick taps:** Write a dense paragraph of small cursive with dotted `i`s, crossed `t`s, and quick punctuation. Note dropped dots, corner clipping, or initial-stroke wake delay.
   - **T3 — Sustained writing (60 s):** Write continuously for 60 seconds (~200–500 strokes). Watch for frame drops, jitter, thermal throttling, front-buffer flicker on pen-up (`onStrokesFinished` → dry layer handoff), or WebView scroll/zoom hiccups.
   - **T4 — Palm rejection & stylus-only mode:** Rest the heel of the writing hand firmly on the screen before and during strokes with **Stylus only** ON and OFF. Count stray marks, OS `FLAG_CANCELED` palm cancellations, and accidental gestures.
   - **T5 — Pressure, tilt & tool fidelity:** Vary light-to-heavy pressure and tilt angle with **Pen** (`StockBrushes.pressurePen()`) and **Highlighter** (`StockBrushes.highlighter()`), plus **Eraser** (and stylus tail eraser button if supported) and **Undo/Redo**. Click **Insert strokes** in the preview dialog and verify normalized vector geometry + W3C `tiltX`/`tiltY`/pressure round-trip.
   - **T6 — Foldable posture & Split-Screen:** On a foldable (e.g. Z Fold / Pixel Fold) or tablet Split-Screen, open Ink Breakout in an adjacent window (`BreakoutActivity`), rotate portrait ↔ landscape, and fold/unfold (confirming `capabilities.pencilKit` updates live without reloading WebView).
   - **T7 — Export & bridge round-trip:** Tap **Done** on ~10 strokes, ~100 strokes, and ~500 strokes. Record `exportDurationMs` and PNG byte size shown in the preview dialog, perceived delay until the dialog renders, and verify **Download PNG**, **Save to vault**, **Ask AI**, **Copy JSON**, **Insert strokes**, and **Quick Capture** sketch attach.
   - **T8 — Cancel, App Lock & zero disk persistence:** Draw strokes, tap **Cancel**, and confirm the open notebook page and save status are untouched. Engage Biometric App Lock while the sheet is open (confirm immediate dismissal + RAM wipe) and verify `adb shell run-as com.shifamily.pocketagent ls -R` shows zero persisted raw stroke or exported PNG files on disk.

### Side-by-Side Results Template

| Metric / Trial | Chromium WebView (`InkNotebookView`) | Native Jetpack Ink (`NativeInkSheet`) | Notes |
| --- | --- | --- | --- |
| **T1: Fast-stroke lag (240 fps frames / ~ms)** | `_TBD_` | `_TBD_` | |
| **T1: Perceived lag rating (1 = sluggish, 5 = instant)** | `_TBD_` | `_TBD_` | |
| **T2: Small cursive & dot/tap accuracy** | `_TBD_` | `_TBD_` | |
| **T3: 60 s sustained smoothness & wet→dry handoff** | `_TBD_` | `_TBD_` | |
| **T4: Stray palm marks (Stylus only ON / OFF)** | `_TBD_` | `_TBD_` | |
| **T5: Pressure, tilt, eraser & vector import fidelity** | `_TBD_` | `_TBD_` | |
| **T6: Foldable posture / Split-Screen Breakout** | `_TBD_` | `_TBD_` | |
| **T7: Export (10 / 100 / 500 strokes: ms & KB)** | N/A | `_TBD_ / _TBD_ / _TBD_` | |
| **T8: Cancel, App Lock & zero disk persistence** | N/A | `_TBD_ (Pass/Fail)` | |

### Decision Rubric & Go/No-Go Recommendation

- **Go (commit to full Phase 4F native PDF + Jetpack Ink layer):** Choose if Jetpack Ink `InProgressStrokesView` delivers noticeably lower ink-to-tip latency or cleaner palm rejection in T1/T2/T4 on real hardware (e.g. ≥ 2 frames / ~8–16+ ms faster than Chromium WebView Canvas or materially fewer stray palm marks) *and* justifies maintaining a native PDF + ink annotation layer alongside `InkNotebookView.tsx`.
- **Hybrid (keep opt-in native Jetpack Ink scratchpad sheet):** Choose if Jetpack Ink feels noticeably better for quick freehand sketching/capture, while WebView `InkNotebookView` remains sufficient for inline PDF annotation, lasso/stickers/text boxes, and cross-platform parity.
- **No-Go (stay on WebView Canvas / archive spike):** Choose if Chromium WebView's low-latency canvas (`desynchronized` / stylus prediction) stays within ~1–2 frames of Jetpack Ink with acceptable palm rejection, or if native sync complexity outweighs the gain.

- **Recommendation:** `_TBD — pending physical Android tablet/stylus benchmark run (Go / Hybrid / No-Go)_`
- **Rationale & follow-up ticket(s):** `_TBD_`

See [docs/architecture/android-app.md](../../docs/architecture/android-app.md) for full architecture details.
