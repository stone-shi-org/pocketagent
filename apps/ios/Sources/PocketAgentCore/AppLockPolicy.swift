import Foundation

/// Interactive entry points gated by App Lock while `isLocked` is true.
public enum AppLockGatedEvent: String, Equatable, Hashable, Sendable, CaseIterable {
    case deepLink
    case userActivity
    case pendingIntent
    case keyCommand
    case bridgeAction
    case modalPresentation
    case externalNavigation
    case mediaCapture
    case windowCreation
}

/// Disposition for an incoming event evaluated against App Lock state.
public enum AppLockAction: Equatable, Sendable {
    case allow
    case deny
    case deferUntilUnlocked
}

/// Whether toggling App Lock requires fresh device-owner authentication.
public enum AppLockAuthRequirement: Equatable, Sendable {
    case noChange
    case requireAuthentication
}

/// Resulting App Lock state after an enable/disable toggle attempt resolves.
public struct AppLockState: Equatable, Sendable {
    public var isEnabled: Bool
    public var isLocked: Bool

    public init(isEnabled: Bool, isLocked: Bool) {
        self.isEnabled = isEnabled
        self.isLocked = isLocked
    }
}

/// A launch/navigation event received via `onOpenURL` or `onContinueUserActivity`
/// while App Lock was active, held until the user unlocks.
public enum DeferredUnlockEvent: Equatable, Sendable {
    case deepLink(PocketAgentDeepLink)
    case userActivity(WindowLaunchRequest)
    case spotlightActivity(SpotlightActivityTarget)
    case handoffActivity(HandoffActivityTarget)
}

/// Bounded (capacity 1, latest-wins) holder for `DeferredUnlockEvent`s.
///
/// Storing only the most recent deferrable event prevents unbounded growth
/// while locked and avoids replaying a stale chain of navigations after unlock.
/// Denied events (such as `pocketagent://switch`) do not overwrite a valid
/// previously deferred event.
public struct DeferredUnlockBuffer: Equatable, Sendable {
    public static let capacity = 1

    public private(set) var pending: DeferredUnlockEvent?

    public init(pending: DeferredUnlockEvent? = nil) {
        self.pending = pending
    }

    @discardableResult
    public mutating func enqueue(_ event: DeferredUnlockEvent, isLocked: Bool) -> AppLockAction {
        let action: AppLockAction
        switch event {
        case .deepLink(let link):
            action = AppLockPolicy.evaluate(deepLink: link, isLocked: isLocked)
        case .userActivity, .spotlightActivity, .handoffActivity:
            action = AppLockPolicy.evaluate(.userActivity, isLocked: isLocked)
        }
        switch action {
        case .deferUntilUnlocked:
            pending = event
        case .allow, .deny:
            break
        }
        return action
    }

    public mutating func takeIfUnlocked(isLocked: Bool) -> DeferredUnlockEvent? {
        guard !isLocked, let event = pending else { return nil }
        pending = nil
        return event
    }

    public mutating func clear() {
        pending = nil
    }
}

/// Pure, Foundation-only App Lock gating rules shared across `PocketAgentUI`
/// and unit-tested directly in `PocketAgentCoreTests`.
public enum AppLockPolicy {
    /// Returns whether an event may execute immediately.
    public static func allows(_ event: AppLockGatedEvent, isLocked: Bool) -> Bool {
        evaluate(event, isLocked: isLocked) == .allow
    }

    /// Classifies how a coarse event should be handled while locked vs unlocked.
    ///
    /// Deep links (`onOpenURL`), window user activities (`onContinueUserActivity`),
    /// and queued intents (`PendingIntentRouter`) are deferred until the user
    /// unlocks so widget/Live Activity taps and notifications are not lost while
    /// executing nothing under the lock. Hardware key commands, unclassified
    /// bridge actions (use `evaluate(bridgeMessage:isLocked:)` for per-type gating),
    /// modal presentations, external navigations, media capture prompts, and
    /// new-window requests are denied while locked.
    public static func evaluate(_ event: AppLockGatedEvent, isLocked: Bool) -> AppLockAction {
        guard isLocked else { return .allow }
        switch event {
        case .deepLink, .userActivity, .pendingIntent:
            return .deferUntilUnlocked
        case .keyCommand,
             .bridgeAction,
             .modalPresentation,
             .externalNavigation,
             .mediaCapture,
             .windowCreation:
            return .deny
        }
    }

    /// Per-deep-link gating rule.
    ///
    /// While locked, `.openRoute`, `.quickAction`, and `.prefillServer` are
    /// deferred until unlock (nothing is shown or executed while locked, and
    /// `.prefillServer` still only opens the confirmation sheet for unsaved URLs
    /// after unlock — never auto-connecting). `.openSwitcher` is denied while
    /// locked so an external link cannot queue popping the Server Switcher.
    public static func evaluate(
        deepLink: PocketAgentDeepLink,
        isLocked: Bool
    ) -> AppLockAction {
        guard isLocked else { return .allow }
        switch deepLink {
        case .openRoute, .quickAction, .prefillServer, .pairServer, .handoffRoute, .openDiffViewer:
            return .deferUntilUnlocked
        case .openSwitcher:
            return .deny
        }
    }

    public static func allows(
        deepLink: PocketAgentDeepLink,
        isLocked: Bool
    ) -> Bool {
        evaluate(deepLink: deepLink, isLocked: isLocked) == .allow
    }

    /// Per-message gating rule for origin-authorized JS<->Swift bridge messages.
    ///
    /// Exhaustive over `BridgeMessage` (no `default:`) so adding a new message
    /// requires an explicit classification. Messages that open UI or start
    /// capture are denied while locked; `.showApprovalBanner` and
    /// `.syncSpotlightItems` are deferred in memory until unlock (never shown
    /// or indexed while locked, and cleared on logout/disable/server switch);
    /// non-UI state/lifecycle updates and "off" messages pass through because
    /// the app locks on background and the web client does not resend one-shot
    /// transitions.
    public static func evaluate(
        bridgeMessage: BridgeMessage,
        isLocked: Bool
    ) -> AppLockAction {
        guard isLocked else { return .allow }
        switch bridgeMessage {
        case .setAudioActive(let active):
            return active ? .deny : .allow
        case .setTerminalFocused(let focused):
            return focused ? .deny : .allow
        case .setSwipeBackEnabled(let enabled):
            return enabled ? .deny : .allow
        case .setKeepAwake(let active):
            return active ? .deferUntilUnlocked : .allow
        case .setPiPMonitor(let active):
            return active ? .deny : .allow
        case .setTerminalTrackpadMode(let request):
            return request.enabled ? .deny : .allow
        case .notify,
             .setAuthenticated,
             .syncLiveActivity,
             .endLiveActivity,
             .setThemeSurface,
             .setWindowTitle,
             .syncNavState,
             .dismissApprovalBanner,
             .syncVoiceState,
             .announceStatusCue,
             .syncPiPStatus:
            return .allow
        case .showApprovalBanner,
             .syncSpotlightItems,
             .syncCommandPaletteIndex:
            return .deferUntilUnlocked
        case .openWindow,
             .openServerSwitcher,
             .openNativeInkSheet,
             .openNativePdfInk,
             .openDocumentScanner,
             .openLiveTextScanner,
             .openQuickLook,
             .syncOfflineNote,
             .openVoiceMode,
             .openAttentionInbox,
             .openDiffViewer,
             .haptic,
             .showToast:
            return .deny
        }
    }

    /// Native SwiftUI Git Diff & Artifact Viewer may never open or retain cached diff
    /// content while App Lock is active (PA-362).
    public static func allowsDiffViewerPresentation(isLocked: Bool) -> Bool {
        allows(.modalPresentation, isLocked: isLocked)
    }

    /// Native PDFView + PencilKit annotator (`PA-355`) may never present or retain
    /// transient PDF files or in-memory strokes while App Lock is active.
    public static func allowsNativePdfInkPresentation(isLocked: Bool) -> Bool {
        allows(.modalPresentation, isLocked: isLocked)
    }

    /// Downloading authenticated vault PDFs for native PencilKit annotation is strictly
    /// refused while App Lock is active (`PA-355`).
    public static func allowsNativePdfInkDownload(isLocked: Bool) -> Bool {
        !isLocked
    }

    /// Apple Pencil Pro squeeze palette and double-tap tool gestures (`PA-355`) are
    /// strictly denied while App Lock is active.
    public static func allowsPencilProSqueezeAction(isLocked: Bool) -> Bool {
        !isLocked && allows(.bridgeAction, isLocked: isLocked)
    }

    /// Native SwiftUI Fast-Path Home/Fleet & Streaming Chat views must stay hidden
    /// and strictly cleared from memory while App Lock is active (PA-361).
    public static func allowsFastPathPresentation(isLocked: Bool) -> Bool {
        allows(.modalPresentation, isLocked: isLocked)
    }

    /// Native Fast-Path network fetches, SSE observers, and WebSocket streams are
    /// strictly refused while App Lock is active (PA-361).
    public static func allowsFastPathNetworkActivity(isLocked: Bool) -> Bool {
        !isLocked
    }

    /// Native prompt-box autocomplete network requests (prompt history sync, project
    /// vocabulary, model continuation, focus warmup, and batched metrics) are strictly
    /// refused while App Lock is active (PA-460).
    public static func allowsPromptAutocompleteNetworkActivity(isLocked: Bool) -> Bool {
        !isLocked
    }

    /// Native recent-prompts picker sheet/popover presentation is strictly denied
    /// while App Lock is active (PA-460).
    public static func allowsPromptHistoryPickerPresentation(isLocked: Bool) -> Bool {
        allows(.modalPresentation, isLocked: isLocked)
    }

    /// Native Fast-Path inline approval Allow/Deny decisions require explicit human
    /// confirmation and are strictly denied while App Lock is active (PA-361).
    public static func allowsFastPathApprovalDecision(isLocked: Bool) -> Bool {
        allows(chromeAction: .approvalAllow, isLocked: isLocked)
    }

    /// Native prompt queue edits, reorders, cancellations, and in-memory draft saves
    /// are strictly denied while App Lock is active (PA-397).
    public static func allowsPromptQueueMutation(isLocked: Bool) -> Bool {
        !isLocked
    }

    /// Cross-device zero-secret route QR handoff presentation is strictly denied while
    /// App Lock is active (PA-397).
    public static func allowsRouteHandoffQR(isLocked: Bool) -> Bool {
        allows(.modalPresentation, isLocked: isLocked)
    }

    /// Opt-in on-device Apple Intelligence summarization (`#if canImport(FoundationModels)`)
    /// is strictly denied while App Lock is active (PA-397).
    public static func allowsOnDeviceSummary(isLocked: Bool) -> Bool {
        !isLocked
    }

    /// Native online + offline Notes Browser & Reader (`PA-396`) must stay hidden and
    /// strictly wiped from memory while App Lock is active.
    public static func allowsNativeNotesPresentation(isLocked: Bool) -> Bool {
        allows(.modalPresentation, isLocked: isLocked)
    }

    /// Native Notes API calls (tree, read, task toggle, quick capture) are strictly
    /// refused while App Lock is active (PA-396).
    public static func allowsNativeNotesNetworkActivity(isLocked: Bool) -> Bool {
        !isLocked
    }

    /// Fast AI Selection Translate (`PA-459`) must stay hidden and strictly wiped
    /// from memory while App Lock is active.
    public static func allowsNativeNotesTranslate(isLocked: Bool) -> Bool {
        allows(.modalPresentation, isLocked: isLocked)
    }

    /// File Version History & diff compare/restore (`PA-459`) must stay hidden and
    /// strictly wiped from memory while App Lock is active.
    public static func allowsNativeNotesVersionHistory(isLocked: Bool) -> Bool {
        allows(.modalPresentation, isLocked: isLocked)
    }

    /// Vault Settings & Knowledge config (`PA-459`) must stay hidden and strictly
    /// wiped from memory while App Lock is active.
    public static func allowsNativeNotesVaultSettings(isLocked: Bool) -> Bool {
        allows(.modalPresentation, isLocked: isLocked)
    }

    /// Embedded Vault AI Chat drawer (`PA-459`) must stay hidden and strictly wiped
    /// from memory while App Lock is active.
    public static func allowsNativeNotesVaultChat(isLocked: Bool) -> Bool {
        allows(.modalPresentation, isLocked: isLocked)
    }

    /// 120 Hz Knowledge Studio Flashcard Study Mode (`PA-396`) must stay hidden and
    /// wiped from memory while App Lock is active.
    public static func allowsFlashcardStudyPresentation(isLocked: Bool) -> Bool {
        allows(.modalPresentation, isLocked: isLocked)
    }

    /// Native Workspace File Browser & syntax-highlighted Code Reader (`PA-395`) must
    /// stay hidden and strictly wiped from memory while App Lock is active.
    public static func allowsFileBrowserPresentation(isLocked: Bool) -> Bool {
        allows(.modalPresentation, isLocked: isLocked)
    }

    /// Native Workspace File Browser directory/preview fetches are strictly refused
    /// while App Lock is active (`PA-395`).
    public static func allowsFileBrowserNetworkActivity(isLocked: Bool) -> Bool {
        !isLocked
    }

    /// Native CI Build Log Viewer (`PA-395`) must stay hidden and strictly wiped
    /// from memory while App Lock is active.
    public static func allowsCiLogViewerPresentation(isLocked: Bool) -> Bool {
        allows(.modalPresentation, isLocked: isLocked)
    }

    /// Native Cron & Webhook Ops Console (`PA-395`) must stay hidden and strictly
    /// wiped from memory while App Lock is active.
    public static func allowsOpsConsolePresentation(isLocked: Bool) -> Bool {
        allows(.modalPresentation, isLocked: isLocked)
    }

    /// Native Ops Console network reads and mutations (pause/resume, manual run,
    /// send CI failure) are strictly refused while App Lock is active (`PA-395`).
    public static func allowsOpsMutation(isLocked: Bool) -> Bool {
        !isLocked
    }

    /// Native 120 Hz CoreText PTY Terminal view (`PA-394`) must stay hidden and
    /// strictly wiped from memory while App Lock is active.
    public static func allowsNativeTerminalPresentation(isLocked: Bool) -> Bool {
        allows(.modalPresentation, isLocked: isLocked)
    }

    /// Native PTY WebSocket connections, reconnects, and stop calls are strictly
    /// refused while App Lock is active (`PA-394`).
    public static func allowsNativeTerminalNetworkActivity(isLocked: Bool) -> Bool {
        !isLocked
    }

    /// Native PTY keyboard, macro, trackpad, paste, and signal dispatch are strictly
    /// refused while App Lock is active (`PA-394`).
    public static func allowsNativeTerminalInput(isLocked: Bool) -> Bool {
        allows(.bridgeAction, isLocked: isLocked)
    }

    /// OSC 52 clipboard writes from a remote PTY are strictly refused while App Lock
    /// is active (`PA-394`).
    public static func allowsNativeTerminalClipboardWrite(isLocked: Bool) -> Bool {
        !isLocked
    }

    /// Native New Session / New Chat launcher (`PA-393`) must stay hidden and
    /// strictly wiped from memory while App Lock is active.
    public static func allowsSessionLauncherPresentation(isLocked: Bool) -> Bool {
        allows(.modalPresentation, isLocked: isLocked)
    }

    /// Native Session Launcher metadata fetches and creation POSTs are strictly
    /// refused while App Lock is active (`PA-393`).
    public static func allowsSessionLauncherNetworkActivity(isLocked: Bool) -> Bool {
        !isLocked
    }

    /// Native 120 Hz Agents Mission Control / Kanban (`PA-393`) must stay hidden and
    /// strictly wiped from memory while App Lock is active.
    public static func allowsMissionControlPresentation(isLocked: Bool) -> Bool {
        allows(.modalPresentation, isLocked: isLocked)
    }

    /// Native Mission Control polling, stop/interrupt, and approval fetches are
    /// strictly refused while App Lock is active (`PA-393`).
    public static func allowsMissionControlNetworkActivity(isLocked: Bool) -> Bool {
        !isLocked
    }

    /// Native Mission Control inline Allow / Deny decisions require explicit human
    /// action and are strictly refused while App Lock is active (`PA-393`).
    public static func allowsMissionControlApprovalDecision(isLocked: Bool) -> Bool {
        allows(chromeAction: .approvalAllow, isLocked: isLocked)
    }

    /// Native 120 Hz Usage & Quota rings and detail sheet (`PA-393`) must stay
    /// hidden and wiped from memory while App Lock is active.
    public static func allowsUsagePresentation(isLocked: Bool) -> Bool {
        allows(.modalPresentation, isLocked: isLocked)
    }

    /// Native Usage & Quota API fetches are strictly refused while App Lock is active (`PA-393`).
    public static func allowsUsageNetworkActivity(isLocked: Bool) -> Bool {
        !isLocked
    }

    /// Native PA-224 Pending Device Approval sheet (`PA-403`) must stay hidden and
    /// strictly wiped from memory while App Lock is active.
    public static func allowsDeviceApprovalPresentation(isLocked: Bool) -> Bool {
        allows(.modalPresentation, isLocked: isLocked)
    }

    /// PA-224 device lookup, approval, denial, and session revocation are strictly
    /// refused while App Lock is active (`PA-403`).
    public static func allowsDeviceApprovalAction(isLocked: Bool) -> Bool {
        !isLocked
    }

    /// Native Fleet Admin Console (`PA-403`) must stay hidden and strictly wiped
    /// from memory while App Lock is active.
    public static func allowsFleetAdminPresentation(isLocked: Bool) -> Bool {
        allows(.modalPresentation, isLocked: isLocked)
    }

    /// Native Fleet Admin host health, drain state, CLI catalog, and provider/MCP
    /// fetches are strictly refused while App Lock is active (`PA-403`).
    public static func allowsFleetAdminNetworkActivity(isLocked: Bool) -> Bool {
        !isLocked
    }

    /// Native Fleet Admin destructive/state-changing actions (drain/restart, CLI
    /// install/update) are strictly refused while App Lock is active (`PA-403`).
    public static func allowsFleetAdminMutation(isLocked: Bool) -> Bool {
        !isLocked
    }

    /// Zero-Secret Providers, Models & MCP Health Inspector (`PA-403`) must stay
    /// hidden and strictly wiped from memory while App Lock is active.
    public static func allowsProvidersHealthPresentation(isLocked: Bool) -> Bool {
        allows(.modalPresentation, isLocked: isLocked)
    }

    /// Native Markdown Quick-Editor (`PA-402`) must stay hidden and strictly clear
    /// unsaved drafts & conflict buffers from memory while App Lock is active.
    public static func allowsNoteEditorPresentation(isLocked: Bool) -> Bool {
        allows(.modalPresentation, isLocked: isLocked)
    }

    /// Native Markdown Quick-Editor saves (`PUT .../note`) are strictly refused
    /// while App Lock is active (`PA-402`).
    public static func allowsNoteEditorMutation(isLocked: Bool) -> Bool {
        !isLocked
    }

    /// Personal Note Annotations (`PA-402`) must stay hidden and strictly wiped
    /// from memory while App Lock is active.
    public static func allowsAnnotationsPresentation(isLocked: Bool) -> Bool {
        allows(.modalPresentation, isLocked: isLocked)
    }

    /// Personal Note Annotation mutations (`POST`/`PATCH`/`DELETE .../annotations`)
    /// are strictly refused while App Lock is active (`PA-402`).
    public static func allowsAnnotationsMutation(isLocked: Bool) -> Bool {
        !isLocked
    }

    /// Knowledge Studio Import Triage Queue (`PA-402`) must stay hidden and wiped
    /// from memory while App Lock is active.
    public static func allowsImportTriagePresentation(isLocked: Bool) -> Bool {
        allows(.modalPresentation, isLocked: isLocked)
    }

    /// Import Triage sync, batch updates, AI classify, and materialization calls
    /// are strictly refused while App Lock is active (`PA-402`).
    public static func allowsImportTriageMutation(isLocked: Bool) -> Bool {
        !isLocked
    }

    /// Native Document Workspaces Browser & Quick Look preview (`PA-402`) must stay
    /// hidden, dismiss any active Quick Look temp dir, and wipe memory on App Lock.
    public static func allowsDocWorkspacesPresentation(isLocked: Bool) -> Bool {
        allows(.modalPresentation, isLocked: isLocked)
    }

    /// Document Workspaces listing, search, preview, and download requests are
    /// strictly refused while App Lock is active (`PA-402`).
    public static func allowsDocWorkspacesNetworkActivity(isLocked: Bool) -> Bool {
        !isLocked
    }

    /// Docked side-by-side Workspace Inspector split pane (`PA-401`) must stay hidden
    /// and clear transient session/terminal state from memory while App Lock is active.
    public static func allowsWorkspaceInspectorPresentation(isLocked: Bool) -> Bool {
        allows(.modalPresentation, isLocked: isLocked)
    }

    /// Native Git Worktree Manager (`PA-401`) must stay hidden and strictly wipe
    /// worktree/repository lists and pending confirmations from memory while App Lock is active.
    public static func allowsWorktreeManagerPresentation(isLocked: Bool) -> Bool {
        allows(.modalPresentation, isLocked: isLocked)
    }

    /// Native Git Worktree create/delete/delete-remote mutations and fetches are
    /// strictly refused while App Lock is active (`PA-401`).
    public static func allowsWorktreeMutation(isLocked: Bool) -> Bool {
        !isLocked
    }

    /// Native 60 fps Shared Browser Live Viewer (`PA-400`) must stay hidden and
    /// immediately wipe its strictly in-memory frame buffer while App Lock is active.
    public static func allowsNativeBrowserPresentation(isLocked: Bool) -> Bool {
        allows(.modalPresentation, isLocked: isLocked)
    }

    /// Native Shared Browser REST & WebSocket network activity (list, start/stop,
    /// screencast WS, reconnect) is strictly refused while App Lock is active (`PA-400`).
    public static func allowsNativeBrowserNetworkActivity(isLocked: Bool) -> Bool {
        !isLocked
    }

    /// Explicit manual user input forwarding (taps, drags, scrolling, typing,
    /// navigation) to the shared browser is strictly refused while App Lock is active (`PA-400`).
    public static func allowsNativeBrowserInput(isLocked: Bool) -> Bool {
        allows(.bridgeAction, isLocked: isLocked)
    }

    /// Resolving a `browser_help_request` ("Done — Hand Back to Agent" / Cancel)
    /// requires explicit human confirmation and is strictly refused while App Lock is active (`PA-400`).
    public static func allowsNativeBrowserHelpResolution(isLocked: Bool) -> Bool {
        allows(.bridgeAction, isLocked: isLocked)
    }

    /// Unified 120 Hz Native Global Search (`PA-399`) must stay hidden and
    /// immediately wipe all queries and result snippets from memory while App Lock is active.
    public static func allowsGlobalSearchPresentation(isLocked: Bool) -> Bool {
        allows(.modalPresentation, isLocked: isLocked)
    }

    /// Global Search network requests (`/api/transcripts/search*`, `/api/notes/search`,
    /// `/api/hub/{transcripts,notes}/search`) are strictly refused while App Lock is active (`PA-399`).
    public static func allowsGlobalSearchNetworkActivity(isLocked: Bool) -> Bool {
        !isLocked
    }

    /// Custom terminal macro pill dispatch via `pocketagent:native-key` is strictly
    /// denied while App Lock is active (PA-362).
    public static func allowsTerminalMacroDispatch(isLocked: Bool) -> Bool {
        allows(.bridgeAction, isLocked: isLocked)
    }

    /// Touch Trackpad Mode gesture capture & key dispatch is strictly denied while
    /// App Lock is active (PA-362).
    public static func allowsTerminalTrackpad(isLocked: Bool) -> Bool {
        allows(.bridgeAction, isLocked: isLocked)
    }

    /// VisionKit Live Text camera OCR may never open while App Lock is active.
    public static func allowsLiveTextScanner(isLocked: Bool) -> Bool {
        allows(.modalPresentation, isLocked: isLocked) && allows(.mediaCapture, isLocked: isLocked)
    }

    /// FreeDev Picture-in-Picture status mini-monitor is strictly denied and torn down while App Lock is active.
    public static func allowsPiPMonitor(isLocked: Bool) -> Bool {
        !isLocked
    }

    /// Handoff Continuity `NSUserActivity` publication is immediately invalidated while App Lock is active.
    public static func allowsHandoffPublish(isLocked: Bool) -> Bool {
        !isLocked
    }

    /// Native Attention & Triage Inbox may never open or display items while App Lock is active.
    public static func allowsAttentionInboxPresentation(isLocked: Bool) -> Bool {
        allows(.modalPresentation, isLocked: isLocked)
    }

    /// On-device Diagnostics & Network Inspector sheet may never open or copy summaries while App Lock is active.
    public static func allowsDiagnosticsPresentation(isLocked: Bool) -> Bool {
        allows(.modalPresentation, isLocked: isLocked)
    }

    /// Meeting & Lecture Recorder sheet (viewing pending recordings, exporting audio,
    /// starting new recordings) is strictly denied while App Lock is active.
    public static func allowsMeetingRecorderPresentation(isLocked: Bool) -> Bool {
        allows(.modalPresentation, isLocked: isLocked)
    }

    /// Starting a new meeting/lecture recording is strictly denied while App Lock is active.
    public static func allowsMeetingRecordingStart(isLocked: Bool) -> Bool {
        allows(.modalPresentation, isLocked: isLocked) && allows(.mediaCapture, isLocked: isLocked)
    }

    /// Uploading staged meeting recordings or reading transcript output is strictly denied
    /// while App Lock is active (queues safely until unlocked).
    public static func allowsMeetingRecordingUpload(isLocked: Bool) -> Bool {
        !isLocked
    }

    /// An already-running background meeting recording stays active safely while the device
    /// or App Lock is locked until unlocked or stopped, without exposing transcript text.
    public static func allowsMeetingRecordingBackgroundContinuation(
        isActivelyRecording: Bool
    ) -> Bool {
        isActivelyRecording
    }

    /// Dynamic AppEntity (`EntityQuery`) lookups for Siri & Shortcuts strictly refuse while
    /// App Lock is enabled and locked so cached host/agent/vault names are never leaked.
    public static func allowsEntityQuery(state: AppLockState) -> Bool {
        allowsHeadlessExecution(state: state)
    }

    public static func allowsEntityQuery(isLocked: Bool) -> Bool {
        allowsHeadlessExecution(isLocked: isLocked)
    }

    /// Evaluates App Lock disposition for a Home Screen app-icon Quick Action.
    /// Strictly deferred until unlock while App Lock is active.
    public static func evaluate(
        homeQuickAction: HomeQuickAction,
        isLocked: Bool
    ) -> AppLockAction {
        evaluate(deepLink: homeQuickAction.deepLink, isLocked: isLocked)
    }

    /// Full-screen native Voice Mode may never open or remain visible while App Lock is active.
    public static func allowsVoiceModePresentation(isLocked: Bool) -> Bool {
        allows(.modalPresentation, isLocked: isLocked) && allows(.mediaCapture, isLocked: isLocked)
    }

    /// Spoken headphone status cues are muted while App Lock is active unless the user
    /// explicitly opted into locked cues.
    public static func allowsSpokenCue(isLocked: Bool, allowWhileLocked: Bool) -> Bool {
        !isLocked || allowWhileLocked
    }

    /// Headless Siri / Shortcuts `AppIntents` may never execute while App Lock is
    /// enabled and locked.
    public static func allowsHeadlessExecution(state: AppLockState) -> Bool {
        !(state.isEnabled && state.isLocked)
    }

    public static func allowsHeadlessExecution(isLocked: Bool) -> Bool {
        !isLocked
    }

    /// Returns the effective `UIWindowScene` title metadata for the given lock
    /// state — always redacting to `"PocketAgent"` (empty subtitle) while App
    /// Lock is active so locked App Switcher previews never leak session or note titles.
    public static func effectiveWindowTitle(
        _ requested: WindowTitlePayload,
        isLocked: Bool
    ) -> WindowTitlePayload {
        isLocked ? .defaultTitle : requested
    }

    public static func allows(
        bridgeMessage: BridgeMessage,
        isLocked: Bool
    ) -> Bool {
        evaluate(bridgeMessage: bridgeMessage, isLocked: isLocked) == .allow
    }

    /// Gating rule for interactive native chrome UI actions (dock taps, approval
    /// banner Open/Allow/Deny, Voice HUD buttons, Live Status Pill tap).
    ///
    /// Every interactive chrome action — especially approval Allow/Deny — is
    /// strictly denied while App Lock is active (never deferred, never auto-executed).
    public static func evaluate(
        chromeAction: NativeChromeActionKind,
        isLocked: Bool
    ) -> AppLockAction {
        guard isLocked else { return .allow }
        switch chromeAction {
        case .dockTab,
             .quickCapture,
             .approvalOpen,
             .approvalAllow,
             .approvalDeny,
             .voiceToggleMute,
             .voiceMute,
             .voiceUnmute,
             .voiceStop,
             .voiceInterrupt,
             .voicePttToggle,
             .voiceStart,
             .voiceModeClose,
             .statusPillOpenAgents:
            return .deny
        }
    }

    public static func allows(
        chromeAction: NativeChromeActionKind,
        isLocked: Bool
    ) -> Bool {
        evaluate(chromeAction: chromeAction, isLocked: isLocked) == .allow
    }

    /// Resolves hardware AirPods / Lock Screen `MPRemoteCommandCenter` controls
    /// while a voice lease is held.
    ///
    /// - Without an active voice lease, every command is refused (`nil`).
    /// - When App Lock is not active (`isLocked == false`), all four commands work
    ///   so AirPods stem squeeze / Lock Screen buttons control voice hands-free
    ///   while the iOS screen is locked in a pocket.
    /// - While App Lock IS active (`isLocked == true`), only silencing/stopping
    ///   (`stop`, `pause`, or `togglePlayPause` when currently unmuted) is allowed;
    ///   unmuting (`play` or `togglePlayPause` when muted) is strictly denied.
    public static func resolveRemoteVoiceCommand(
        _ command: NativeRemoteMediaCommand,
        isLocked: Bool,
        isMuted: Bool,
        hasActiveAudioLease: Bool
    ) -> NativeChromeActionKind? {
        guard hasActiveAudioLease else { return nil }
        switch command {
        case .stop:
            return .voiceStop
        case .pause:
            return .voiceMute
        case .play:
            return isLocked ? nil : .voiceUnmute
        case .togglePlayPause:
            if !isLocked {
                return .voiceToggleMute
            }
            return isMuted ? nil : .voiceMute
        }
    }

    /// Both enabling and disabling App Lock require device-owner authentication
    /// so neither a stray toggle tap nor a bypass path can disable protection.
    public static func authenticationRequirement(
        currentEnabled: Bool,
        requestedEnabled: Bool
    ) -> AppLockAuthRequirement {
        currentEnabled == requestedEnabled ? .noChange : .requireAuthentication
    }

    /// Rejects toggle attempts while locked or while another authentication
    /// prompt is already in flight.
    public static func shouldAllowToggleAttempt(
        state: AppLockState,
        requestedEnabled: Bool,
        isAuthenticating: Bool
    ) -> Bool {
        guard !state.isLocked, !isAuthenticating else { return false }
        return state.isEnabled != requestedEnabled
    }

    /// Computes the next `AppLockState` after an authentication prompt finishes.
    ///
    /// If the app became locked while the prompt was open (e.g. backgrounded),
    /// or if authentication failed/was cancelled, the current state is preserved.
    public static func resolveToggle(
        stateAfterAuth: AppLockState,
        requestedEnabled: Bool,
        authenticationSucceeded: Bool
    ) -> AppLockState {
        guard authenticationSucceeded, !stateAfterAuth.isLocked else {
            return stateAfterAuth
        }
        return AppLockState(isEnabled: requestedEnabled, isLocked: false)
    }

    /// Locks whenever App Lock is enabled and the app moves to the background,
    /// including if a disable/enable authentication prompt was still open.
    public static func shouldLockOnBackground(isEnabled: Bool) -> Bool {
        isEnabled
    }

    /// Prevents queued SwiftUI follow-up sheets (e.g. Add Server after switcher
    /// dismissal) from promoting when the switcher was dismissed due to locking.
    public static func shouldPromotePendingSheet(isLocked: Bool, hasPendingSheet: Bool) -> Bool {
        !isLocked && hasPendingSheet
    }

    /// Controls whether a queued `PendingIntentRouter` link may execute once unlocked.
    /// Switcher and prefill links are never executed through the deferred intent path.
    public static func shouldConsumePendingIntent(
        deepLink: PocketAgentDeepLink,
        isLocked: Bool
    ) -> Bool {
        guard !isLocked else { return false }
        switch deepLink {
        case .openRoute, .quickAction, .openDiffViewer, .handoffRoute:
            return true
        case .openSwitcher, .prefillServer, .pairServer:
            return false
        }
    }
}
