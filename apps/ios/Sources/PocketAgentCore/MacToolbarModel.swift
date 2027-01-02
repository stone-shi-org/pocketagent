import Foundation

// MARK: - Native macOS One-Row Toolbar & Always-Visible Status Models (PA-433)

/// Active content surface rendered inside a `MacShellWindowView` window.
public enum MacToolbarSurfaceKind: String, Equatable, Hashable, Sendable {
    case codingSession
    case plannerChat
    case conversation
    case terminal
    case notes
    case docWorkspace
    case missionControl
    case home
    case fullWeb
    case onboarding
}

/// Resolved native macOS toolbar title and subtitle for a window.
///
/// Invariants (PA-433):
/// - While unlocked, `title` is the active chat/terminal/note/view title and `subtitle`
///   is project and branch (or workspace/vault context) — never the app name `"PocketAgent"`.
/// - While App Lock is active (`isLocked == true`), strictly redacts to `"PocketAgent"`
///   with a `nil` subtitle via `AppLockPolicy`.
public struct MacToolbarTitlePresentation: Equatable, Hashable, Sendable {
    public let title: String
    public let subtitle: String?
    public let tooltip: String?

    public init(title: String, subtitle: String? = nil, tooltip: String? = nil) {
        self.title = title
        self.subtitle = subtitle
        self.tooltip = tooltip
    }

    public var windowTitlePayload: WindowTitlePayload {
        WindowTitlePayload(title: title, subtitle: subtitle)
    }

    public static let lockedRedacted = MacToolbarTitlePresentation(
        title: WindowTitleConstants.defaultTitle,
        subtitle: nil,
        tooltip: nil
    )
}

/// Semantic accent tone for always-visible labelled toolbar items (PA-433).
/// Matches the epic design rule: orange = needs attention / bypass / notice,
/// red = live microphone or active recording.
public enum MacToolbarAttentionTone: String, Equatable, Hashable, Sendable {
    case orange
    case red
}

/// Category of an always-visible labelled toolbar item (only shown while active).
public enum MacToolbarAttentionKind: String, Equatable, Hashable, Sendable {
    case autoApprove
    case editsAutoApproved
    case desktopControl
    case providerNotice
    case liveVoiceMic
    case meetingRecording
    case meetingRecordingPaused

    public var isStandingNotice: Bool {
        switch self {
        case .autoApprove, .editsAutoApproved, .desktopControl, .providerNotice:
            return true
        case .liveVoiceMic, .meetingRecording, .meetingRecordingPaused:
            return false
        }
    }

    public var isLiveAudio: Bool {
        !isStandingNotice
    }
}

/// One labelled toolbar item that stays visible strictly while active (PA-433 / PA-436):
/// - Auto-approve on terminal sessions (chat auto-approve / edits auto-approved live in the composer)
/// - Desktop control attached (orange, text label)
/// - Provider notices (orange, text label)
/// - Live microphone or active/paused meeting recording (red / orange, text label)
public struct MacToolbarAttentionItem: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let kind: MacToolbarAttentionKind
    public let label: String
    public let systemImage: String
    public let tone: MacToolbarAttentionTone
    public let detail: String
    public let tooltip: String

    public init(
        id: String,
        kind: MacToolbarAttentionKind,
        label: String,
        systemImage: String,
        tone: MacToolbarAttentionTone,
        detail: String,
        tooltip: String? = nil
    ) {
        self.id = id
        self.kind = kind
        self.label = label
        self.systemImage = systemImage
        self.tone = tone
        self.detail = detail
        self.tooltip = tooltip ?? detail
    }
}

/// Visual tone for the single-line status bar rendered directly above the chat composer.
public enum MacComposerStatusTone: String, Equatable, Hashable, Sendable {
    case orange
    case red
    case secondary
}

/// Priority-ordered notice categories for the single line above the floating composer
/// (PA-433 / PA-436): errors > connection > resuming > rate limit > usage >= 80% > recovered draft.
public enum MacComposerStatusKind: String, Equatable, Hashable, Sendable {
    case chatError
    case dictationError
    case disconnected
    case reconnecting
    case resuming
    case rateLimit
    case usageWarning
    case cannotResume
    case recoveredDraft
}

/// Single-line status presentation rendered directly above the chat composer ONLY while
/// an error, connection problem, resume, rate limit, usage warning (>= 80%), or recovered
/// unsent draft applies — always choosing the single most important notice first (PA-436).
public struct MacComposerStatusLine: Equatable, Hashable, Sendable {
    public let id: String
    public let kind: MacComposerStatusKind
    public let text: String
    public let systemImage: String
    public let tone: MacComposerStatusTone
    public let showProgress: Bool
    public let showsScheduleContinue: Bool
    public let isContinueScheduled: Bool
    public let showsStopAction: Bool
    public let showsOpenFullWebAction: Bool
    public let showsDismissDictationError: Bool
    public let showsOpenInspectorInfoAction: Bool
    public let showsClearRecoveredDraftAction: Bool
    public let showsDismissRecoveredDraftAction: Bool

    public init(
        id: String,
        kind: MacComposerStatusKind = .chatError,
        text: String,
        systemImage: String,
        tone: MacComposerStatusTone,
        showProgress: Bool = false,
        showsScheduleContinue: Bool = false,
        isContinueScheduled: Bool = false,
        showsStopAction: Bool = false,
        showsOpenFullWebAction: Bool = false,
        showsDismissDictationError: Bool = false,
        showsOpenInspectorInfoAction: Bool = false,
        showsClearRecoveredDraftAction: Bool = false,
        showsDismissRecoveredDraftAction: Bool = false
    ) {
        self.id = id
        self.kind = kind
        self.text = text
        self.systemImage = systemImage
        self.tone = tone
        self.showProgress = showProgress
        self.showsScheduleContinue = showsScheduleContinue
        self.isContinueScheduled = isContinueScheduled
        self.showsStopAction = showsStopAction
        self.showsOpenFullWebAction = showsOpenFullWebAction
        self.showsDismissDictationError = showsDismissDictationError
        self.showsOpenInspectorInfoAction = showsOpenInspectorInfoAction
        self.showsClearRecoveredDraftAction = showsClearRecoveredDraftAction
        self.showsDismissRecoveredDraftAction = showsDismissRecoveredDraftAction
    }
}

/// Effective approval mode rendered inside the floating chat composer (PA-436).
/// Replaces the temporary toolbar Auto-approve / Edits auto-approved label on chat surfaces.
public enum MacComposerApprovalModeKind: String, Equatable, Hashable, Sendable {
    case askFirst
    case editsAutoApproved
    case autoApprove
}

/// Always-visible composer presentation of the active chat/session's real approval setting (PA-436).
///
/// Invariants:
/// - Shows `"Ask first"` (neutral) or `"Auto-approve"` / `"Edits auto-approved"` in orange with its icon.
/// - Reflects the session's real server/metadata setting (with target fallback before metadata loads).
/// - Never introduces a new bypass toggle; `supportsModeSelection` is true strictly where live
///   agent mode selection is already supported by the backend (`availableModes` on a live connected
///   coding session).
public struct MacComposerApprovalModePresentation: Equatable, Hashable, Sendable {
    public let kind: MacComposerApprovalModeKind
    public let label: String
    public let systemImage: String
    public let isWarning: Bool
    public let headline: String
    public let explanation: String
    public let additionalDetails: [String]
    public let supportsModeSelection: Bool
    public let currentModeID: String?
    public let currentModeLabel: String?
    public let skipPermissionsEnabled: Bool

    public init(
        kind: MacComposerApprovalModeKind,
        label: String,
        systemImage: String,
        isWarning: Bool,
        headline: String,
        explanation: String,
        additionalDetails: [String] = [],
        supportsModeSelection: Bool = false,
        currentModeID: String? = nil,
        currentModeLabel: String? = nil,
        skipPermissionsEnabled: Bool = false
    ) {
        self.kind = kind
        self.label = label
        self.systemImage = systemImage
        self.isWarning = isWarning
        self.headline = headline
        self.explanation = explanation
        self.additionalDetails = additionalDetails
        self.supportsModeSelection = supportsModeSelection
        self.currentModeID = currentModeID
        self.currentModeLabel = currentModeLabel
        self.skipPermissionsEnabled = skipPermissionsEnabled
    }

    public var accessibilityLabel: String {
        "Approval mode"
    }

    public var accessibilityValue: String {
        switch kind {
        case .askFirst:
            if let mode = currentModeLabel,
               !mode.isEmpty,
               mode.caseInsensitiveCompare("Default") != .orderedSame {
                return "Ask first, \(mode) mode, approvals required"
            }
            return "Ask first, approvals required"
        case .editsAutoApproved:
            return "Edits auto-approved"
        case .autoApprove:
            if let mode = currentModeLabel,
               !mode.isEmpty,
               NativeDisclosureBuilder.isAutoApprovingAgentMode(currentModeID) {
                return "Auto-approve, \(mode) mode, approvals bypassed"
            }
            return "Auto-approve, approvals bypassed"
        }
    }

    public var accessibilityHint: String {
        supportsModeSelection
            ? "Click to inspect approval setting or change agent mode"
            : "Click to inspect approval setting"
    }
}

/// Action availability snapshot for the single window toolbar and its More menu.
public struct MacToolbarCapabilities: Equatable, Sendable {
    public let surface: MacToolbarSurfaceKind
    public let diffRequest: DiffViewerOpenRequest?
    public let fileBrowserRequest: FileBrowserOpenRequest?
    public let artifactsRequest: DiffViewerOpenRequest?
    public let artifactsCount: Int
    public let canStopSession: Bool
    public let stopSessionLabel: String
    public let canOpenFullWeb: Bool
    public let canReturnToNativeHome: Bool
    public let sharedBrowser: NativeChatSharedBrowserScope?
    public let parentChatID: String?

    public init(
        surface: MacToolbarSurfaceKind,
        diffRequest: DiffViewerOpenRequest? = nil,
        fileBrowserRequest: FileBrowserOpenRequest? = nil,
        artifactsRequest: DiffViewerOpenRequest? = nil,
        artifactsCount: Int = 0,
        canStopSession: Bool = false,
        stopSessionLabel: String = "Stop Session…",
        canOpenFullWeb: Bool = false,
        canReturnToNativeHome: Bool = false,
        sharedBrowser: NativeChatSharedBrowserScope? = nil,
        parentChatID: String? = nil
    ) {
        self.surface = surface
        self.diffRequest = diffRequest
        self.fileBrowserRequest = fileBrowserRequest
        self.artifactsRequest = artifactsRequest
        self.artifactsCount = max(0, artifactsCount)
        self.canStopSession = canStopSession
        self.stopSessionLabel = stopSessionLabel
        self.canOpenFullWeb = canOpenFullWeb
        self.canReturnToNativeHome = canReturnToNativeHome
        self.sharedBrowser = sharedBrowser
        self.parentChatID = parentChatID
    }

    public var canShowDiff: Bool {
        diffRequest != nil
    }

    public var canBrowseFiles: Bool {
        fileBrowserRequest != nil
    }

    public var canShowArtifacts: Bool {
        artifactsRequest != nil
    }

    public static let locked = MacToolbarCapabilities(surface: .onboarding)
}

/// Pure Foundation-only formatting, grouping, and visibility rules for the macOS
/// one-row toolbar (Option A, PA-433).
public enum MacToolbarModel {
    // MARK: - Surface Classification

    public static func resolveSurface(
        hasActiveProfile: Bool,
        isShowingNativeFastPath: Bool,
        isShowingMissionControl: Bool,
        selectedTarget: FastPathTargetSelection?
    ) -> MacToolbarSurfaceKind {
        guard hasActiveProfile else { return .onboarding }
        guard isShowingNativeFastPath else { return .fullWeb }
        if isShowingMissionControl { return .missionControl }
        guard let selectedTarget else { return .home }
        switch selectedTarget {
        case .codingSession: return .codingSession
        case .plannerChat: return .plannerChat
        case .conversation: return .conversation
        case .terminalSession: return .terminal
        case .notesVault: return .notes
        case .docWorkspace: return .docWorkspace
        }
    }

    // MARK: - Window Title & Subtitle ("Never the app name" while unlocked)

    public static func resolveTitle(
        isLocked: Bool,
        hasActiveProfile: Bool,
        profileName: String?,
        profileHost: String?,
        selectedHostLabel: String?,
        isHub: Bool,
        isShowingNativeFastPath: Bool,
        isShowingMissionControl: Bool,
        selectedTarget: FastPathTargetSelection?,
        sessionMetadata: NativeChatSessionMetadata? = nil,
        plannerMetadata: NativeChatPlannerMetadata? = nil,
        attachedDocWorkspace: NativeChatAttachedDocWorkspace? = nil,
        terminalSessionID: String? = nil,
        terminalTitle: String? = nil,
        activeNoteVaultID: String? = nil,
        activeNoteHostID: String? = nil,
        activeNoteTitle: String? = nil,
        activeVaultName: String? = nil,
        activeVaultGitBranch: String? = nil,
        activeDocWorkspaceID: String? = nil,
        activeDocWorkspaceName: String? = nil,
        activeDocWorkspaceFolder: String? = nil,
        projects: [FleetProjectItem] = [],
        webWindowTitle: WindowTitlePayload? = nil,
        webHandoffReason: WebViewHandoffReason? = nil
    ) -> MacToolbarTitlePresentation {
        guard !isLocked else { return .lockedRedacted }

        let surface = resolveSurface(
            hasActiveProfile: hasActiveProfile,
            isShowingNativeFastPath: isShowingNativeFastPath,
            isShowingMissionControl: isShowingMissionControl,
            selectedTarget: selectedTarget
        )

        switch surface {
        case .onboarding:
            return MacToolbarTitlePresentation(title: "Connect Server", subtitle: nil)

        case .fullWeb:
            return normalizeWebWindowTitle(
                webWindowTitle,
                profileName: profileName,
                profileHost: profileHost,
                handoffReason: webHandoffReason,
                isLocked: false
            )

        case .missionControl:
            let subtitle = (isHub ? nonEmpty(selectedHostLabel) : nil)
                ?? scrubAppName(profileName)
                ?? nonEmpty(profileHost)
            return MacToolbarTitlePresentation(title: "Mission Control", subtitle: subtitle)

        case .home:
            let title = scrubAppName(profileName) ?? nonEmpty(profileHost) ?? "Home"
            let candidateSub = isHub ? nonEmpty(selectedHostLabel) : nonEmpty(profileHost)
            let subtitle = (candidateSub?.caseInsensitiveCompare(title) == .orderedSame) ? nil : candidateSub
            return MacToolbarTitlePresentation(title: title, subtitle: subtitle)

        case .codingSession:
            guard case .codingSession(let sessionID, _, _, let fallbackAgent, let targetCwd, _, _) = selectedTarget else {
                return MacToolbarTitlePresentation(title: "Session", subtitle: nil)
            }
            let matchingMeta = (sessionMetadata?.id == sessionID) ? sessionMetadata : nil
            let title = scrubAppName(matchingMeta?.title)
                ?? scrubAppName(selectedTarget?.displayTitle)
                ?? scrubAppName(fallbackAgent)
                ?? "Session"
            let context = resolveProjectAndBranch(
                cwd: nonEmpty(matchingMeta?.cwd) ?? nonEmpty(targetCwd),
                workspaceLabel: matchingMeta?.workspaceLabel,
                sessionMetadata: matchingMeta,
                projects: projects
            )
            let subtitle = formatProjectBranchSubtitle(
                projectName: context.projectName,
                branchName: context.branchName,
                fallback: nonEmpty(matchingMeta?.agentDisplayName) ?? nonEmpty(fallbackAgent)
            )
            let tooltip = NativeChatHeaderFormatter.formatTitleTooltip(
                title: title,
                workspaceLabel: matchingMeta?.workspaceLabel ?? context.projectName,
                cwd: matchingMeta?.cwd ?? targetCwd
            )
            return MacToolbarTitlePresentation(
                title: title,
                subtitle: subtitle,
                tooltip: nonEmpty(tooltip)
            )

        case .conversation:
            guard case .conversation(_, _, _, let fallbackAgent, let targetCwd) = selectedTarget else {
                return MacToolbarTitlePresentation(title: "Transcript", subtitle: nil)
            }
            let title = scrubAppName(selectedTarget?.displayTitle)
                ?? scrubAppName(fallbackAgent)
                ?? "Transcript"
            let context = resolveProjectAndBranch(
                cwd: nonEmpty(targetCwd),
                workspaceLabel: nil,
                sessionMetadata: nil,
                projects: projects
            )
            let subtitle = formatProjectBranchSubtitle(
                projectName: context.projectName,
                branchName: context.branchName,
                fallback: nonEmpty(fallbackAgent)
            )
            return MacToolbarTitlePresentation(
                title: title,
                subtitle: subtitle,
                tooltip: nonEmpty(targetCwd)
            )

        case .plannerChat:
            guard case .plannerChat(let chatID, _, _, let fallbackWorkspace, _) = selectedTarget else {
                return MacToolbarTitlePresentation(title: "Pocket Agent", subtitle: nil)
            }
            let matchingMeta = (plannerMetadata?.id == chatID) ? plannerMetadata : nil
            let title = scrubAppName(matchingMeta?.title)
                ?? scrubAppName(selectedTarget?.displayTitle)
                ?? "Pocket Agent"
            let wsName = nonEmpty(matchingMeta?.workspaceName)
                ?? nonEmpty(fallbackWorkspace)
                ?? "Pocket Agent"
            let docName = nonEmpty(attachedDocWorkspace?.name) ?? nonEmpty(matchingMeta?.docWorkspaceName)
            let subtitle: String?
            if let docName, docName.caseInsensitiveCompare(wsName) != .orderedSame {
                subtitle = "\(wsName) · \(docName)"
            } else {
                subtitle = wsName
            }
            let tooltip = NativeChatHeaderFormatter.formatTitleTooltip(
                title: title,
                workspaceLabel: wsName,
                cwd: attachedDocWorkspace?.path
            )
            return MacToolbarTitlePresentation(
                title: title,
                subtitle: subtitle,
                tooltip: nonEmpty(tooltip)
            )

        case .terminal:
            guard case .terminalSession(let sessionID, _, _, let fallbackAgent, let targetCwd, _, _, _) = selectedTarget else {
                return MacToolbarTitlePresentation(title: "Terminal", subtitle: nil)
            }
            let liveTitle = (terminalSessionID == sessionID) ? scrubAppName(terminalTitle) : nil
            let title = liveTitle
                ?? scrubAppName(selectedTarget?.displayTitle)
                ?? scrubAppName(fallbackAgent)
                ?? "Terminal"
            let context = resolveProjectAndBranch(
                cwd: nonEmpty(targetCwd),
                workspaceLabel: nil,
                sessionMetadata: nil,
                projects: projects
            )
            let subtitle = formatProjectBranchSubtitle(
                projectName: context.projectName,
                branchName: context.branchName,
                fallback: "Terminal"
            )
            return MacToolbarTitlePresentation(
                title: title,
                subtitle: subtitle,
                tooltip: nonEmpty(targetCwd)
            )

        case .notes:
            guard case .notesVault(let vaultID, let hostID, let fallbackVaultName, _) = selectedTarget else {
                return MacToolbarTitlePresentation(title: "Notes", subtitle: nil)
            }
            let vaultLabel = scrubAppName(activeVaultName) ?? scrubAppName(fallbackVaultName) ?? "Notes"
            let noteMatchesVault = (activeNoteVaultID == nil || activeNoteVaultID == vaultID)
                && (activeNoteHostID == hostID || activeNoteVaultID == nil)
            if noteMatchesVault, let noteTitle = scrubAppName(activeNoteTitle) {
                let subtitle = joinNonEmpty([vaultLabel, nonEmpty(activeVaultGitBranch)])
                return MacToolbarTitlePresentation(title: noteTitle, subtitle: subtitle)
            }
            let branch = nonEmpty(activeVaultGitBranch)
            let subtitle = branch ?? (vaultLabel.caseInsensitiveCompare("Notes") == .orderedSame ? nil : "Notes")
            return MacToolbarTitlePresentation(title: vaultLabel, subtitle: subtitle)

        case .docWorkspace:
            guard case .docWorkspace(let workspaceID, _, let fallbackName) = selectedTarget else {
                return MacToolbarTitlePresentation(title: "Documents", subtitle: nil)
            }
            let name = (activeDocWorkspaceID == nil || activeDocWorkspaceID == workspaceID)
                ? (scrubAppName(activeDocWorkspaceName) ?? scrubAppName(fallbackName) ?? "Documents")
                : (scrubAppName(fallbackName) ?? "Documents")
            let folder = (activeDocWorkspaceID == nil || activeDocWorkspaceID == workspaceID)
                ? nonEmpty(activeDocWorkspaceFolder)
                : nil
            return MacToolbarTitlePresentation(
                title: name,
                subtitle: folder ?? "Document Workspace"
            )
        }
    }

    /// Normalizes a `WKWebView` `setWindowTitle` payload so the unlocked macOS toolbar
    /// never shows `"PocketAgent"` as title or subtitle while keeping App Lock redaction intact.
    public static func normalizeWebWindowTitle(
        _ payload: WindowTitlePayload?,
        profileName: String?,
        profileHost: String?,
        handoffReason: WebViewHandoffReason?,
        isLocked: Bool
    ) -> MacToolbarTitlePresentation {
        guard !isLocked else { return .lockedRedacted }
        let safeProfile = scrubAppName(profileName)
        let safeHost = nonEmpty(profileHost)

        if let payload {
            let cleanTitle = scrubAppName(payload.title)
            let cleanSub = scrubAppName(payload.subtitle)
            if let cleanTitle {
                let subtitle = (cleanSub?.caseInsensitiveCompare(cleanTitle) == .orderedSame) ? nil : cleanSub
                return MacToolbarTitlePresentation(title: cleanTitle, subtitle: subtitle)
            }
            if let cleanSub {
                let fallbackSub = (safeProfile?.caseInsensitiveCompare(cleanSub) == .orderedSame) ? nil : safeProfile
                return MacToolbarTitlePresentation(title: cleanSub, subtitle: fallbackSub)
            }
        }

        let title = safeProfile ?? safeHost ?? "Home"
        let reasonLabel = handoffReason.flatMap { reason -> String? in
            switch reason {
            case .fastPathDisabled, .route: return safeHost
            default: return MacFastPathPolicy.handoffReasonLabel(reason)
            }
        }
        let subtitle: String?
        if let reasonLabel, reasonLabel.caseInsensitiveCompare(title) != .orderedSame {
            subtitle = reasonLabel
        } else if let safeHost, safeHost.caseInsensitiveCompare(title) != .orderedSame {
            subtitle = safeHost
        } else {
            subtitle = nil
        }
        return MacToolbarTitlePresentation(title: title, subtitle: subtitle)
    }

    /// Resolves `(projectName, branchName)` from session metadata and polled `projects`,
    /// working even before session REST metadata finishes loading.
    public static func resolveProjectAndBranch(
        cwd: String?,
        workspaceLabel: String?,
        sessionMetadata: NativeChatSessionMetadata?,
        projects: [FleetProjectItem]
    ) -> (projectName: String?, branchName: String?) {
        if let sessionMetadata,
           let git = NativeChatHeaderFormatter.resolveGitContext(session: sessionMetadata, projects: projects) {
            let project = nonEmpty(git.projectName)
                ?? nonEmpty(workspaceLabel)
                ?? lastPathComponent(nonEmpty(sessionMetadata.cwd) ?? cwd)
            let branch = nonEmpty(git.gitBranch) ?? nonEmpty(git.branchDisplayLabel)
            return (project, branch)
        }

        if let cwd = nonEmpty(cwd), !projects.isEmpty {
            let normCwd = normalizePath(cwd)
            if let matched = matchProject(normCwd: normCwd, projects: projects) {
                let branch = nonEmpty(matched.entry.gitBranch)
                return (nonEmpty(matched.owner.name) ?? lastPathComponent(cwd), branch)
            }
        }

        let project = nonEmpty(workspaceLabel) ?? lastPathComponent(cwd)
        let branch = nonEmpty(sessionMetadata?.gitBranch)
        return (project, branch)
    }

    // MARK: - Always-Visible Labelled Toolbar Items (Only While Active)

    /// Builds the ordered list of always-visible labelled toolbar items for the current window.
    /// Returns an empty array when nothing needs attention (so the toolbar shows at most its
    /// three standard monochrome groups) and when App Lock is active.
    public static func buildAttentionItems(
        isLocked: Bool,
        surface: MacToolbarSurfaceKind,
        selectedTarget: FastPathTargetSelection?,
        sessionMetadata: NativeChatSessionMetadata? = nil,
        effectiveModeID: String? = nil,
        currentModeLabel: String? = nil,
        plannerMetadata: NativeChatPlannerMetadata? = nil,
        attachedDocWorkspace: NativeChatAttachedDocWorkspace? = nil,
        terminalSessionID: String? = nil,
        terminalSkipPermissionsEnabled: Bool = false,
        hasActiveWebVoiceLease: Bool = false,
        activeMicOwner: AudioMicOwnerKind? = nil,
        isMeetingRecording: Bool = false,
        isMeetingRecordingPaused: Bool = false,
        meetingElapsedText: String? = nil
    ) -> [MacToolbarAttentionItem] {
        guard !isLocked else { return [] }

        var items: [MacToolbarAttentionItem] = []

        // 1. Standing toolbar notices that stay in the toolbar:
        //    - Desktop control & provider notices on coding sessions
        //    - Auto-approve on terminal sessions (terminals have no chat composer)
        //    (Chat auto-approve & edits auto-approved live inside the composer per PA-436.)
        switch surface {
        case .codingSession:
            if case .codingSession(let sessionID, _, _, let fallbackAgent, _, _, let fallbackSkip) = selectedTarget {
                let matchingMeta = (sessionMetadata?.id == sessionID) ? sessionMetadata : nil
                let modeID = (matchingMeta != nil) ? effectiveModeID : nil
                let modeLabel = (matchingMeta != nil) ? currentModeLabel : nil
                let disclosures = NativeDisclosureBuilder.buildCodingSessionDisclosures(
                    session: matchingMeta,
                    currentModeID: modeID,
                    currentModeLabel: modeLabel,
                    fallbackSkipPermissions: fallbackSkip,
                    fallbackAgentDisplayName: fallbackAgent
                )
                for notice in disclosures {
                    switch notice.id {
                    case "desktop-mcp":
                        items.append(MacToolbarAttentionItem(
                            id: "toolbar.desktopControl",
                            kind: .desktopControl,
                            label: "Desktop control",
                            systemImage: "laptopcomputer",
                            tone: .orange,
                            detail: notice.detail
                        ))
                    case "provider-disclosure":
                        items.append(MacToolbarAttentionItem(
                            id: "toolbar.providerNotice",
                            kind: .providerNotice,
                            label: "Provider notice",
                            systemImage: "info.circle",
                            tone: .orange,
                            detail: notice.detail
                        ))
                    default:
                        break
                    }
                }
            }

        case .plannerChat:
            // Auto-approve and Edits auto-approved for Pocket Agent chats live in the composer (PA-436).
            break

        case .terminal:
            if case .terminalSession(let sessionID, _, _, _, _, _, _, let fallbackSkip) = selectedTarget {
                let skipActive = (terminalSessionID == sessionID) ? terminalSkipPermissionsEnabled : fallbackSkip
                if skipActive {
                    items.append(MacToolbarAttentionItem(
                        id: "toolbar.autoApprove",
                        kind: .autoApprove,
                        label: "Auto-approve",
                        systemImage: "exclamationmark.shield.fill",
                        tone: .orange,
                        detail: "Approvals are bypassed for this terminal session — commands run unattended."
                    ))
                }
            }

        case .conversation, .notes, .docWorkspace, .missionControl, .home, .fullWeb, .onboarding:
            break
        }

        // 2. Live microphone or recording (always visible across every view while active)
        if isMeetingRecording {
            let elapsed = nonEmpty(meetingElapsedText)
            let label = elapsed.map { "Recording \($0)" } ?? "Recording"
            items.append(MacToolbarAttentionItem(
                id: "toolbar.meetingRecording",
                kind: .meetingRecording,
                label: label,
                systemImage: "record.circle.fill",
                tone: .red,
                detail: "Meeting Recorder is actively capturing audio. Click to open Meeting Recorder."
            ))
        } else if isMeetingRecordingPaused {
            let elapsed = nonEmpty(meetingElapsedText)
            let label = elapsed.map { "Paused \($0)" } ?? "Paused"
            items.append(MacToolbarAttentionItem(
                id: "toolbar.meetingRecordingPaused",
                kind: .meetingRecordingPaused,
                label: label,
                systemImage: "pause.circle.fill",
                tone: .orange,
                detail: "Meeting recording is paused. Click to open Meeting Recorder."
            ))
        }

        if hasActiveWebVoiceLease || activeMicOwner == .webVoice {
            items.append(MacToolbarAttentionItem(
                id: "toolbar.liveVoiceMic",
                kind: .liveVoiceMic,
                label: "Mic Live",
                systemImage: "mic.fill",
                tone: .red,
                detail: "Voice Mode microphone is active. Click to open Voice Mode."
            ))
        } else if activeMicOwner == .onDeviceDictation {
            items.append(MacToolbarAttentionItem(
                id: "toolbar.dictationMic",
                kind: .liveVoiceMic,
                label: "Dictating",
                systemImage: "mic.fill",
                tone: .red,
                detail: "Dictation microphone is currently listening."
            ))
        } else if activeMicOwner == .voiceMemo {
            items.append(MacToolbarAttentionItem(
                id: "toolbar.voiceMemoMic",
                kind: .liveVoiceMic,
                label: "Recording Memo",
                systemImage: "mic.fill",
                tone: .red,
                detail: "Voice memo microphone is actively recording."
            ))
        }

        return items
    }

    // MARK: - Composer Approval Mode (Always-Visible on Chat Surfaces, PA-436)

    /// Resolves the active session or Pocket Agent chat's real approval setting for
    /// display inside the floating composer. Returns `nil` while App Lock is active or
    /// on surfaces without a chat approval setting (`.conversation`, `.terminalSession`, etc.).
    public static func resolveComposerApprovalMode(
        isLocked: Bool,
        target: FastPathTargetSelection?,
        sessionMetadata: NativeChatSessionMetadata? = nil,
        effectiveModeID: String? = nil,
        currentModeLabel: String? = nil,
        plannerMetadata: NativeChatPlannerMetadata? = nil,
        attachedDocWorkspace: NativeChatAttachedDocWorkspace? = nil,
        sessionIsLive: Bool = false,
        connectionState: NativeChatConnectionBadgeState = .disconnected,
        availableModes: [NativeAgentModeInfo] = []
    ) -> MacComposerApprovalModePresentation? {
        guard !isLocked, let target else { return nil }

        switch target {
        case .codingSession(let sessionID, _, _, let fallbackAgent, _, _, let fallbackSkip):
            let matchingMeta = (sessionMetadata?.id == sessionID) ? sessionMetadata : nil
            let skipPermissions = matchingMeta?.skipPermissionsEnabled ?? fallbackSkip
            let modeID = (matchingMeta != nil) ? nonEmpty(effectiveModeID) : nil
            let modeLabel = (matchingMeta != nil) ? (nonEmpty(currentModeLabel) ?? modeID) : nil
            let modeAutoApproves = NativeDisclosureBuilder.isAutoApprovingAgentMode(modeID)
            let canChangeMode = sessionIsLive
                && connectionState == .connected
                && !availableModes.isEmpty

            let disclosures = NativeDisclosureBuilder.buildCodingSessionDisclosures(
                session: matchingMeta,
                currentModeID: modeID,
                currentModeLabel: modeLabel,
                fallbackSkipPermissions: fallbackSkip,
                fallbackAgentDisplayName: fallbackAgent
            )
            let autoApproveNotice = disclosures.first(where: { $0.id == "auto-approve" })
            let editsNotice = disclosures.first(where: { $0.id == "approval-disclosure" })

            if skipPermissions || modeAutoApproves {
                var extra: [String] = []
                if skipPermissions && modeAutoApproves {
                    extra.append(NativeDisclosureBuilder.skipPermissionsModeNote)
                }
                if let editsNotice {
                    extra.append(editsNotice.detail)
                }
                return MacComposerApprovalModePresentation(
                    kind: .autoApprove,
                    label: "Auto-approve",
                    systemImage: "exclamationmark.shield.fill",
                    isWarning: true,
                    headline: autoApproveNotice?.label ?? "Auto-approve",
                    explanation: autoApproveNotice?.detail
                        ?? "Approvals are bypassed for this session — tool calls run unattended.",
                    additionalDetails: extra,
                    supportsModeSelection: canChangeMode,
                    currentModeID: modeID,
                    currentModeLabel: modeLabel,
                    skipPermissionsEnabled: skipPermissions
                )
            }

            if let editsNotice {
                return MacComposerApprovalModePresentation(
                    kind: .editsAutoApproved,
                    label: "Edits auto-approved",
                    systemImage: "exclamationmark.shield.fill",
                    isWarning: true,
                    headline: editsNotice.label,
                    explanation: editsNotice.detail,
                    additionalDetails: [],
                    supportsModeSelection: canChangeMode,
                    currentModeID: modeID,
                    currentModeLabel: modeLabel,
                    skipPermissionsEnabled: false
                )
            }

            var extra: [String] = []
            if let modeID, modeID.lowercased() == "plan" {
                let title = modeLabel ?? "Plan"
                extra.append("Current mode: \(title) — planning only; file edits and commands still require approval.")
            }
            return MacComposerApprovalModePresentation(
                kind: .askFirst,
                label: "Ask first",
                systemImage: "checkmark.shield",
                isWarning: false,
                headline: "Ask first",
                explanation: "This session asks for your approval before running tools or making changes. PocketAgent never auto-approves requests on a timer.",
                additionalDetails: extra,
                supportsModeSelection: canChangeMode,
                currentModeID: modeID,
                currentModeLabel: modeLabel,
                skipPermissionsEnabled: false
            )

        case .plannerChat(let chatID, _, _, _, let fallbackSkip):
            let matchingMeta = (plannerMetadata?.id == chatID) ? plannerMetadata : nil
            let matchingDocWS = (matchingMeta != nil) ? attachedDocWorkspace : nil
            let disclosures = NativeDisclosureBuilder.buildPlannerChatDisclosures(
                chat: matchingMeta,
                attachedDocWorkspace: matchingDocWS,
                fallbackSkipToolApprovals: fallbackSkip
            )
            let skipNotice = disclosures.first(where: { $0.id == "skip-tool-approvals" })
            let editsNotice = disclosures.first(where: { $0.id == "workspace-auto-approve-edits" })

            if let skipNotice {
                return MacComposerApprovalModePresentation(
                    kind: .autoApprove,
                    label: "Auto-approve",
                    systemImage: "exclamationmark.shield.fill",
                    isWarning: true,
                    headline: "Auto-approve",
                    explanation: skipNotice.detail,
                    additionalDetails: editsNotice.map { [$0.detail] } ?? [],
                    supportsModeSelection: false,
                    skipPermissionsEnabled: true
                )
            }

            if let editsNotice {
                return MacComposerApprovalModePresentation(
                    kind: .editsAutoApproved,
                    label: "Edits auto-approved",
                    systemImage: "exclamationmark.shield.fill",
                    isWarning: true,
                    headline: editsNotice.label,
                    explanation: editsNotice.detail,
                    additionalDetails: [],
                    supportsModeSelection: false,
                    skipPermissionsEnabled: false
                )
            }

            return MacComposerApprovalModePresentation(
                kind: .askFirst,
                label: "Ask first",
                systemImage: "checkmark.shield",
                isWarning: false,
                headline: "Ask first",
                explanation: "This Pocket Agent asks for your approval before running tools or modifying files. PocketAgent never auto-approves requests on a timer.",
                additionalDetails: [],
                supportsModeSelection: false,
                skipPermissionsEnabled: false
            )

        case .conversation:
            return MacComposerApprovalModePresentation(
                kind: .askFirst,
                label: "Ask first",
                systemImage: "checkmark.shield",
                isWarning: false,
                headline: "Ask first",
                explanation: "Continuing this conversation starts a new session that asks for your approval before running tools or making changes. PocketAgent never auto-approves requests on a timer.",
                additionalDetails: [],
                supportsModeSelection: false,
                skipPermissionsEnabled: false
            )

        case .terminalSession, .notesVault, .docWorkspace:
            return nil
        }
    }

    // MARK: - Single Status Line Above the Chat Message Box

    /// Builds at most ONE concise line above the floating chat composer, strictly
    /// choosing the most important active notice first (PA-433 / PA-436):
    /// 1. Chat error (red)
    /// 2. Dictation error (red)
    /// 3. Disconnected (red) / Reconnecting (orange) — merges active rate limit
    /// 4. Resuming after restart (orange)
    /// 5. Rate limit reached (orange)
    /// 6. Usage close to a limit (>= 80% context or provider quota, orange)
    /// 7. Recovered unsent draft (secondary)
    public static func buildComposerStatusLine(
        isLocked: Bool,
        isCodingSession: Bool,
        isPlannerChat: Bool,
        sessionIsLive: Bool,
        connectionState: NativeChatConnectionBadgeState,
        isReconnecting: Bool,
        isResuming: Bool,
        resumingReason: String?,
        rateLimit: NativeRateLimitInfo?,
        rateLimitScheduledSuccess: Bool,
        chatErrorMessage: String?,
        dictationErrorMessage: String?,
        contextUsage: NativeContextUsage? = nil,
        usageProviders: [NativeUsageProviderSnapshot] = [],
        isHub: Bool = false,
        selectedHostID: String? = nil,
        activeAgentID: String? = nil,
        activeModelID: String? = nil,
        hasRecoveredDraft: Bool = false,
        now: Date = Date(),
        locale: Locale = .current,
        timeZone: TimeZone = .current,
        cannotResumeReason: String? = nil
    ) -> MacComposerStatusLine? {
        guard !isLocked else { return nil }

        if let chatErr = nonEmpty(chatErrorMessage) {
            return MacComposerStatusLine(
                id: "error.chat",
                kind: .chatError,
                text: chatErr,
                systemImage: "exclamationmark.circle.fill",
                tone: .red,
                showsOpenFullWebAction: true
            )
        }

        if let dictErr = nonEmpty(dictationErrorMessage) {
            return MacComposerStatusLine(
                id: "error.dictation",
                kind: .dictationError,
                text: dictErr,
                systemImage: "mic.slash.fill",
                tone: .red,
                showsDismissDictationError: true
            )
        }

        let tracksLiveConnection = isPlannerChat || (isCodingSession && sessionIsLive)
        let activeLimit = isCodingSession ? rateLimit : nil

        if tracksLiveConnection && (connectionState == .disconnected || connectionState == .reconnecting || isReconnecting) {
            let isDisconnected = connectionState == .disconnected && !isReconnecting
            let baseText = isDisconnected ? "Disconnected" : "Reconnecting…"
            let fullText: String
            if let activeLimit {
                fullText = "\(baseText) · \(activeLimit.detailText(locale: locale, timeZone: timeZone))"
            } else {
                fullText = isDisconnected ? "Disconnected — waiting to reconnect" : "Reconnecting…"
            }
            return MacComposerStatusLine(
                id: isDisconnected ? "connection.disconnected" : "connection.reconnecting",
                kind: isDisconnected ? .disconnected : .reconnecting,
                text: fullText,
                systemImage: isDisconnected ? "wifi.slash" : "arrow.triangle.2.circlepath",
                tone: isDisconnected ? .red : .orange,
                showProgress: !isDisconnected,
                showsScheduleContinue: activeLimit != nil,
                isContinueScheduled: rateLimitScheduledSuccess,
                showsOpenFullWebAction: isDisconnected && activeLimit == nil
            )
        }

        if isCodingSession && isResuming {
            let text = nonEmpty(resumingReason) ?? "Resuming after a server restart…"
            return MacComposerStatusLine(
                id: "session.resuming",
                kind: .resuming,
                text: text,
                systemImage: "arrow.clockwise",
                tone: .orange,
                showProgress: true,
                showsStopAction: true
            )
        }

        if let activeLimit {
            return MacComposerStatusLine(
                id: "session.rateLimit",
                kind: .rateLimit,
                text: activeLimit.detailText(locale: locale, timeZone: timeZone),
                systemImage: "clock.badge.exclamationmark",
                tone: .orange,
                showsScheduleContinue: true,
                isContinueScheduled: rateLimitScheduledSuccess
            )
        }

        if tracksLiveConnection,
           let usageWarningText = buildUsageWarningText(
               isCodingSession: isCodingSession,
               contextUsage: contextUsage,
               usageProviders: usageProviders,
               isHub: isHub,
               selectedHostID: selectedHostID,
               activeAgentID: activeAgentID,
               activeModelID: activeModelID,
               now: now
           ) {
            return MacComposerStatusLine(
                id: "session.usageWarning",
                kind: .usageWarning,
                text: usageWarningText,
                systemImage: "gauge.with.dots.needle.67percent",
                tone: .orange,
                showsOpenInspectorInfoAction: true
            )
        }

        if let cannotReason = nonEmpty(cannotResumeReason) {
            return MacComposerStatusLine(
                id: "session.cannotResume",
                kind: .cannotResume,
                text: cannotReason,
                systemImage: "info.circle",
                tone: .secondary,
                showsOpenFullWebAction: true
            )
        }

        if hasRecoveredDraft {
            return MacComposerStatusLine(
                id: "draft.recovered",
                kind: .recoveredDraft,
                text: "Recovered unsent draft",
                systemImage: "arrow.uturn.backward.circle",
                tone: .secondary,
                showsClearRecoveredDraftAction: true,
                showsDismissRecoveredDraftAction: true
            )
        }

        return nil
    }

    private static func buildUsageWarningText(
        isCodingSession: Bool,
        contextUsage: NativeContextUsage?,
        usageProviders: [NativeUsageProviderSnapshot],
        isHub: Bool,
        selectedHostID: String?,
        activeAgentID: String?,
        activeModelID: String?,
        now: Date
    ) -> String? {
        let threshold = MacSidebarUsageLineBuilder.warningThresholdPercent

        let contextWarningPercent: Int? = {
            guard let contextUsage, contextUsage.contextWindow > 0 else { return nil }
            let pct = NativeChatHeaderFormatter.formatContextUsage(contextUsage).percent
            return Double(pct) >= threshold ? pct : nil
        }()

        let providerWarning: (label: String, percent: Int, reset: String?)? = {
            guard let selection = MacSidebarUsageLineBuilder.selectProviderAndWindow(
                providers: usageProviders,
                isHub: isHub,
                selectedHostID: selectedHostID,
                openChatAgentID: isCodingSession ? activeAgentID : nil,
                openChatModelID: activeModelID,
                fallbackToFullestWhenPreferredUnavailable: !isCodingSession
            ),
                  selection.window.percentUsed >= threshold else {
                return nil
            }

            let compactWindow = MacSidebarUsageLineBuilder.compactWindowName(for: selection.window.label)
            let subject: String
            if compactWindow.localizedCaseInsensitiveContains(selection.provider.displayName) {
                subject = compactWindow
            } else {
                subject = "\(selection.provider.displayName) \(compactWindow)"
            }
            let reset = WorkspaceInspectorInfoBuilder.formatResetDetail(for: selection.window, now: now)
            return (subject, selection.window.roundedPercentUsed, reset)
        }()

        switch (contextWarningPercent, providerWarning) {
        case let (cPct?, pWarn?):
            if pWarn.percent >= cPct {
                return "\(pWarn.label) \(pWarn.percent)% · Context \(cPct)%"
            }
            return "Context \(cPct)% · \(pWarn.label) \(pWarn.percent)%"
        case let (cPct?, nil):
            return "Context \(cPct)% full"
        case let (nil, pWarn?):
            if let reset = pWarn.reset {
                return "\(pWarn.label) \(pWarn.percent)% used · \(reset)"
            }
            return "\(pWarn.label) \(pWarn.percent)% used"
        case (nil, nil):
            return nil
        }
    }

    // MARK: - Toolbar Action Availability

    public static func resolveCapabilities(
        isLocked: Bool,
        hasActiveProfile: Bool,
        isFastPathEnabled: Bool,
        isShowingNativeFastPath: Bool,
        canReturnToNativeHome: Bool,
        isShowingMissionControl: Bool,
        selectedTarget: FastPathTargetSelection?,
        effectiveInspectorURL: URL?,
        sessionMetadata: NativeChatSessionMetadata? = nil,
        sessionIsLive: Bool = false,
        plannerMetadata: NativeChatPlannerMetadata? = nil,
        sharedBrowser: NativeChatSharedBrowserScope? = nil,
        artifactsSupported: Bool = false,
        artifactsTotalCount: Int = 0,
        primaryArtifactCount: Int = 0,
        terminalSessionID: String? = nil,
        terminalIsAlive: Bool = false,
        terminalAdopted: Bool = false
    ) -> MacToolbarCapabilities {
        guard !isLocked, hasActiveProfile else { return .locked }

        let surface = resolveSurface(
            hasActiveProfile: hasActiveProfile,
            isShowingNativeFastPath: isShowingNativeFastPath,
            isShowingMissionControl: isShowingMissionControl,
            selectedTarget: selectedTarget
        )

        let diffReq = MacOpsPolicy.resolveDiffRequest(
            fromInspectorURL: effectiveInspectorURL,
            selectedTarget: selectedTarget,
            isShowingNativeFastPath: isShowingNativeFastPath
        )

        let fileReq = MacOpsPolicy.resolveFileBrowserRequest(
            fromInspectorURL: effectiveInspectorURL,
            selectedTarget: selectedTarget,
            isShowingNativeFastPath: isShowingNativeFastPath
        )

        let artifactsReq: DiffViewerOpenRequest?
        let artifactsCount: Int
        switch surface {
        case .codingSession:
            if let base = diffReq, (artifactsSupported || artifactsTotalCount > 0 || base.kind == .session) {
                artifactsReq = DiffViewerOpenRequest(
                    sessionId: base.sessionId,
                    hostId: base.hostId,
                    initialPath: base.initialPath,
                    kind: base.kind,
                    initialTab: .artifacts,
                    transport: base.transport
                )
                artifactsCount = primaryArtifactCount > 0 ? primaryArtifactCount : artifactsTotalCount
            } else {
                artifactsReq = nil
                artifactsCount = 0
            }
        case .plannerChat:
            if let base = diffReq {
                artifactsReq = DiffViewerOpenRequest(
                    sessionId: base.sessionId,
                    hostId: base.hostId,
                    initialPath: base.initialPath,
                    kind: .plannerChat,
                    initialTab: .artifacts,
                    transport: base.transport
                )
                artifactsCount = artifactsTotalCount
            } else {
                artifactsReq = nil
                artifactsCount = 0
            }
        case .fullWeb:
            if let base = diffReq {
                artifactsReq = DiffViewerOpenRequest(
                    sessionId: base.sessionId,
                    hostId: base.hostId,
                    initialPath: base.initialPath,
                    kind: base.kind,
                    initialTab: .artifacts,
                    transport: base.transport
                )
                artifactsCount = 0
            } else {
                artifactsReq = nil
                artifactsCount = 0
            }
        default:
            artifactsReq = nil
            artifactsCount = 0
        }

        let canStop: Bool
        let stopLabel: String
        switch surface {
        case .codingSession:
            if case .codingSession(let sid, _, _, _, _, let fallbackLive, _) = selectedTarget {
                let matches = sessionMetadata?.id == sid
                let live = matches ? (sessionIsLive || sessionMetadata?.resuming == true) : fallbackLive
                canStop = live
            } else {
                canStop = false
            }
            stopLabel = "Stop Session…"
        case .terminal:
            let isAdopted: Bool
            if case .terminalSession(let sid, _, _, _, _, let fallbackLive, let fallbackAdopted, _) = selectedTarget {
                let matches = (terminalSessionID == sid)
                canStop = matches ? terminalIsAlive : fallbackLive
                isAdopted = matches ? (terminalAdopted || fallbackAdopted) : fallbackAdopted
            } else {
                canStop = false
                isAdopted = terminalAdopted
            }
            stopLabel = isAdopted ? "Detach…" : "Stop Terminal…"
        default:
            canStop = false
            stopLabel = "Stop Session…"
        }

        let activeSharedBrowser: NativeChatSharedBrowserScope?
        let activeParentChatID: String?
        switch surface {
        case .codingSession:
            if case .codingSession(let sid, _, _, _, _, _, _) = selectedTarget,
               sessionMetadata?.id == sid {
                activeSharedBrowser = sharedBrowser
            } else {
                activeSharedBrowser = nil
            }
            activeParentChatID = nil
        case .plannerChat:
            if case .plannerChat(let cid, _, _, _, _) = selectedTarget,
               plannerMetadata?.id == cid {
                activeSharedBrowser = sharedBrowser
                activeParentChatID = nonEmpty(plannerMetadata?.parentChatId)
            } else {
                activeSharedBrowser = nil
                activeParentChatID = nil
            }
        default:
            activeSharedBrowser = nil
            activeParentChatID = nil
        }

        return MacToolbarCapabilities(
            surface: surface,
            diffRequest: diffReq,
            fileBrowserRequest: fileReq,
            artifactsRequest: artifactsReq,
            artifactsCount: artifactsCount,
            canStopSession: canStop,
            stopSessionLabel: stopLabel,
            canOpenFullWeb: isShowingNativeFastPath,
            canReturnToNativeHome: isFastPathEnabled && !isShowingNativeFastPath && canReturnToNativeHome,
            sharedBrowser: activeSharedBrowser,
            parentChatID: activeParentChatID
        )
    }

    // MARK: - Helpers

    private static func formatProjectBranchSubtitle(
        projectName: String?,
        branchName: String?,
        fallback: String?
    ) -> String? {
        let joined = joinNonEmpty([projectName, branchName])
        return joined ?? nonEmpty(fallback)
    }

    private static func joinNonEmpty(_ parts: [String?]) -> String? {
        var unique: [String] = []
        for raw in parts {
            guard let clean = nonEmpty(raw) else { continue }
            if !unique.contains(where: { $0.caseInsensitiveCompare(clean) == .orderedSame }) {
                unique.append(clean)
            }
        }
        return unique.isEmpty ? nil : unique.joined(separator: " · ")
    }

    private static func scrubAppName(_ raw: String?) -> String? {
        guard let clean = nonEmpty(raw) else { return nil }
        if clean.caseInsensitiveCompare(WindowTitleConstants.defaultTitle) == .orderedSame {
            return nil
        }
        return clean
    }

    private static func nonEmpty(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty else {
            return nil
        }
        return trimmed
    }

    private static func lastPathComponent(_ raw: String?) -> String? {
        guard let clean = nonEmpty(raw) else { return nil }
        let normalized = normalizePath(clean)
        guard normalized != "/" else { return "/" }
        return normalized.split(separator: "/").last.map(String.init)
    }

    private static func normalizePath(_ p: String) -> String {
        let unified = p.replacingOccurrences(of: "\\", with: "/")
        if unified.count > 1 {
            return unified.replacingOccurrences(of: "/+$", with: "", options: .regularExpression)
        }
        return unified
    }

    private static func matchProject(
        normCwd: String,
        projects: [FleetProjectItem]
    ) -> (owner: FleetProjectItem, entry: FleetProjectItem)? {
        for project in projects {
            for wt in project.worktrees where normalizePath(wt.cwd) == normCwd {
                return (project, wt)
            }
            if normalizePath(project.cwd) == normCwd {
                return (project, project)
            }
        }
        var best: (owner: FleetProjectItem, entry: FleetProjectItem, length: Int)?
        for project in projects {
            for wt in project.worktrees {
                let wtNorm = normalizePath(wt.cwd)
                if isDescendantPath(parent: wtNorm, child: normCwd),
                   best == nil || wtNorm.count > best!.length {
                    best = (project, wt, wtNorm.count)
                }
            }
            let projNorm = normalizePath(project.cwd)
            if isDescendantPath(parent: projNorm, child: normCwd),
               best == nil || projNorm.count > best!.length {
                best = (project, project, projNorm.count)
            }
        }
        if let best {
            return (best.owner, best.entry)
        }
        return nil
    }

    private static func isDescendantPath(parent: String, child: String) -> Bool {
        guard !parent.isEmpty, !child.isEmpty else { return false }
        if parent == "/" { return child.hasPrefix("/") }
        return child.hasPrefix("\(parent)/")
    }
}

// MARK: - Key-Window Surface Menu Bar Capabilities & Actions (PA-433)

/// Key-window menu bar actions mirroring every surface-specific action in the
/// window toolbar's `More` menu so every toolbar action also exists as a menu bar
/// command across Chat, Terminal, Notes, and Document Workspace views (PA-433).
public enum MacToolbarMenuAction: Equatable, Hashable, Sendable {
    case openParentChat
    case selectAgentMode(String)
    case copyConversationAsMarkdown
    case exportConversationAsMarkdown
    case openCurrentInNewWindow
    case refreshDocuments
    case terminalZoomIn
    case terminalZoomOut
    case terminalZoomReset
    case terminalShowLinks
    case terminalSummarize
    case notesToggleSidebar
    case notesNavigateBack
    case notesQuickEdit
    case notesToggleAnnotations
    case notesRefreshVault
    case notesOpenInkBreakout
    case notesSummarizeNote
}

/// Key-window surface menu capability snapshot powering `MacMenuCommands`
/// (`PocketAgentMacApp`) so surface-specific toolbar commands are enabled strictly
/// on their matching surface and fail closed to `.empty` whenever App Lock is active,
/// no server profile is loaded, no shell window is key, or a sheet is attached (PA-433).
public struct MacWindowToolbarMenuCapabilities: Equatable, Sendable {
    public let surface: MacToolbarSurfaceKind?
    public let canOpenParentChat: Bool
    public let availableAgentModes: [NativeAgentModeInfo]
    public let currentAgentModeID: String?
    public let canSelectAgentMode: Bool
    public let canExportConversation: Bool
    public let canOpenCurrentInNewWindow: Bool
    public let canRefreshDocuments: Bool

    public let isTerminalSurface: Bool
    public let terminalFontSizePt: Int
    public let terminalCols: Int
    public let terminalRows: Int
    public let canTerminalZoomIn: Bool
    public let canTerminalZoomOut: Bool
    public let canTerminalZoomReset: Bool
    public let canTerminalShowLinks: Bool
    public let canTerminalSummarize: Bool

    public let isNotesSurface: Bool
    public let notesShowsSidebar: Bool
    public let canNotesToggleSidebar: Bool
    public let canNotesNavigateBack: Bool
    public let canNotesQuickEdit: Bool
    public let canNotesToggleAnnotations: Bool
    public let notesShowsAnnotations: Bool
    public let notesAnnotationCount: Int
    public let canNotesRefreshVault: Bool
    public let canNotesOpenInkBreakout: Bool
    public let canNotesSummarize: Bool

    public static let empty = MacWindowToolbarMenuCapabilities()

    public init(
        surface: MacToolbarSurfaceKind? = nil,
        canOpenParentChat: Bool = false,
        availableAgentModes: [NativeAgentModeInfo] = [],
        currentAgentModeID: String? = nil,
        canSelectAgentMode: Bool = false,
        canExportConversation: Bool = false,
        canOpenCurrentInNewWindow: Bool = false,
        canRefreshDocuments: Bool = false,
        isTerminalSurface: Bool = false,
        terminalFontSizePt: Int = MacTerminalFontZoom.defaultFontSizePt,
        terminalCols: Int = 0,
        terminalRows: Int = 0,
        canTerminalZoomIn: Bool = false,
        canTerminalZoomOut: Bool = false,
        canTerminalZoomReset: Bool = false,
        canTerminalShowLinks: Bool = false,
        canTerminalSummarize: Bool = false,
        isNotesSurface: Bool = false,
        notesShowsSidebar: Bool = true,
        canNotesToggleSidebar: Bool = false,
        canNotesNavigateBack: Bool = false,
        canNotesQuickEdit: Bool = false,
        canNotesToggleAnnotations: Bool = false,
        notesShowsAnnotations: Bool = false,
        notesAnnotationCount: Int = 0,
        canNotesRefreshVault: Bool = false,
        canNotesOpenInkBreakout: Bool = false,
        canNotesSummarize: Bool = false
    ) {
        self.surface = surface
        self.canOpenParentChat = canOpenParentChat
        self.availableAgentModes = availableAgentModes
        self.currentAgentModeID = currentAgentModeID
        self.canSelectAgentMode = canSelectAgentMode
        self.canExportConversation = canExportConversation
        self.canOpenCurrentInNewWindow = canOpenCurrentInNewWindow
        self.canRefreshDocuments = canRefreshDocuments
        self.isTerminalSurface = isTerminalSurface
        self.terminalFontSizePt = terminalFontSizePt
        self.terminalCols = terminalCols
        self.terminalRows = terminalRows
        self.canTerminalZoomIn = canTerminalZoomIn
        self.canTerminalZoomOut = canTerminalZoomOut
        self.canTerminalZoomReset = canTerminalZoomReset
        self.canTerminalShowLinks = canTerminalShowLinks
        self.canTerminalSummarize = canTerminalSummarize
        self.isNotesSurface = isNotesSurface
        self.notesShowsSidebar = notesShowsSidebar
        self.canNotesToggleSidebar = canNotesToggleSidebar
        self.canNotesNavigateBack = canNotesNavigateBack
        self.canNotesQuickEdit = canNotesQuickEdit
        self.canNotesToggleAnnotations = canNotesToggleAnnotations
        self.notesShowsAnnotations = notesShowsAnnotations
        self.notesAnnotationCount = notesAnnotationCount
        self.canNotesRefreshVault = canNotesRefreshVault
        self.canNotesOpenInkBreakout = canNotesOpenInkBreakout
        self.canNotesSummarize = canNotesSummarize
    }

    public var hasAgentModes: Bool {
        !availableAgentModes.isEmpty
    }

    public var notesToggleSidebarLabel: String {
        notesShowsSidebar ? "Hide Vault Sidebar" : "Show Vault Sidebar"
    }

    public var notesAnnotationsLabel: String {
        notesAnnotationCount > 0 ? "Annotations (\(notesAnnotationCount))" : "Annotations"
    }

    public var terminalTextSizeLabel: String {
        guard isTerminalSurface, terminalCols > 0, terminalRows > 0 else {
            return "Text Size"
        }
        return "Text Size (\(terminalCols)×\(terminalRows) · \(terminalFontSizePt)pt)"
    }

    public static func build(
        isLocked: Bool,
        hasActiveProfile: Bool,
        hasAttachedSheet: Bool = false,
        toolbarCapabilities: MacToolbarCapabilities,
        sessionIsLive: Bool = false,
        isChatConnected: Bool = false,
        availableAgentModes: [NativeAgentModeInfo] = [],
        currentAgentModeID: String? = nil,
        hasConversationTimeline: Bool = false,
        hasNewWindowRoute: Bool = false,
        terminalFontSizePt: Int = MacTerminalFontZoom.defaultFontSizePt,
        terminalCols: Int = 0,
        terminalRows: Int = 0,
        hasTerminalZoomInHandler: Bool = false,
        hasTerminalZoomOutHandler: Bool = false,
        hasTerminalZoomResetHandler: Bool = false,
        hasTerminalShowLinksHandler: Bool = false,
        hasTerminalSummarizeHandler: Bool = false,
        canShowSummaryAction: Bool = false,
        hasNotesVaultTarget: Bool = false,
        hasActiveNoteDocument: Bool = false,
        notesShowsSidebar: Bool = true,
        hasNotesToggleSidebarHandler: Bool = false,
        notesCanNavigateBack: Bool = false,
        hasNotesNavigateBackHandler: Bool = false,
        notesCanQuickEdit: Bool = false,
        hasNotesQuickEditHandler: Bool = false,
        notesShowsAnnotations: Bool = false,
        notesAnnotationCount: Int = 0,
        hasNotesToggleAnnotationsHandler: Bool = false,
        hasNotesRefreshHandler: Bool = false,
        notesCanSummarize: Bool = false,
        hasNotesSummarizeHandler: Bool = false,
        hasDocWorkspaceRefreshHandler: Bool = false
    ) -> MacWindowToolbarMenuCapabilities {
        guard !isLocked, hasActiveProfile, !hasAttachedSheet else {
            return .empty
        }

        let surface = toolbarCapabilities.surface
        let canOpenParentChat = (surface == .plannerChat) && (toolbarCapabilities.parentChatID != nil)

        let modesEligible = (surface == .codingSession) && sessionIsLive && !availableAgentModes.isEmpty
        let resolvedModes = modesEligible ? availableAgentModes : []
        let resolvedModeID = modesEligible ? currentAgentModeID : nil
        let canSelectAgentMode = modesEligible && isChatConnected

        let isChatSurface = (surface == .codingSession || surface == .plannerChat || surface == .conversation)
        let canExportConversation = isChatSurface && hasConversationTimeline
        let canRefreshDocuments = (surface == .docWorkspace) && hasDocWorkspaceRefreshHandler

        let isTerm = (surface == .terminal)
        let clampedFont = MacTerminalFontZoom.clamp(terminalFontSizePt)
        let canTermZoomIn = isTerm && hasTerminalZoomInHandler && clampedFont < MacTerminalFontZoom.maxFontSizePt
        let canTermZoomOut = isTerm && hasTerminalZoomOutHandler && clampedFont > MacTerminalFontZoom.minFontSizePt
        let canTermZoomReset = isTerm && hasTerminalZoomResetHandler && clampedFont != MacTerminalFontZoom.defaultFontSizePt
        let canTermLinks = isTerm && hasTerminalShowLinksHandler
        let canTermSummarize = isTerm && canShowSummaryAction && hasTerminalSummarizeHandler

        let isNotes = (surface == .notes) && hasNotesVaultTarget
        let activeNoteVisible = isNotes && hasActiveNoteDocument
        let resolvedAnnotationCount = activeNoteVisible ? max(0, notesAnnotationCount) : 0
        let resolvedShowsAnnotations = activeNoteVisible && notesShowsAnnotations

        return MacWindowToolbarMenuCapabilities(
            surface: surface,
            canOpenParentChat: canOpenParentChat,
            availableAgentModes: resolvedModes,
            currentAgentModeID: resolvedModeID,
            canSelectAgentMode: canSelectAgentMode,
            canExportConversation: canExportConversation,
            canOpenCurrentInNewWindow: hasNewWindowRoute,
            canRefreshDocuments: canRefreshDocuments,
            isTerminalSurface: isTerm,
            terminalFontSizePt: isTerm ? clampedFont : MacTerminalFontZoom.defaultFontSizePt,
            terminalCols: isTerm ? max(0, terminalCols) : 0,
            terminalRows: isTerm ? max(0, terminalRows) : 0,
            canTerminalZoomIn: canTermZoomIn,
            canTerminalZoomOut: canTermZoomOut,
            canTerminalZoomReset: canTermZoomReset,
            canTerminalShowLinks: canTermLinks,
            canTerminalSummarize: canTermSummarize,
            isNotesSurface: isNotes,
            notesShowsSidebar: isNotes ? notesShowsSidebar : true,
            canNotesToggleSidebar: isNotes && hasNotesToggleSidebarHandler,
            canNotesNavigateBack: isNotes && notesCanNavigateBack && hasNotesNavigateBackHandler,
            canNotesQuickEdit: isNotes && notesCanQuickEdit && hasNotesQuickEditHandler,
            canNotesToggleAnnotations: activeNoteVisible && hasNotesToggleAnnotationsHandler,
            notesShowsAnnotations: resolvedShowsAnnotations,
            notesAnnotationCount: resolvedAnnotationCount,
            canNotesRefreshVault: isNotes && hasNotesRefreshHandler,
            canNotesOpenInkBreakout: isNotes,
            canNotesSummarize: isNotes && notesCanSummarize && canShowSummaryAction && hasNotesSummarizeHandler
        )
    }
}
