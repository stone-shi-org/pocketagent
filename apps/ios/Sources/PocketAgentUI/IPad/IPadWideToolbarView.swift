#if canImport(UIKit)
import Foundation
import PocketAgentCore
import SwiftUI
import UIKit

// MARK: - One-Row Wide iPad Toolbar (PA-443)

/// Single-row Mac-style iPad toolbar driven by `MacToolbarModel`, used across chat,
/// terminal, notes, document workspaces, Mission Control, and Full Web.
///
/// Layout (matches landscape.png, portrait.png, landscape_inspector.png):
/// - Leading: floating 44x44 pt glass sidebar button (when sidebar is hidden),
///   followed by left-aligned Title + Subtitle (`MacToolbarModel.resolveTitle`).
/// - Middle (only while active): labelled standing notices (`Desktop control`,
///   `Provider notice`, terminal `Auto-approve`, `Edits auto-approved`) and live
///   audio indicators (`Recording`, `Mic Live`, etc.) from `MacToolbarModel`.
/// - Trailing: floating glass controls (>= 44x44 pt each):
///   1. `New` menu (`square.and.pencil`: New Coding Session, New Pocket Agent Chat,
///      Quick Capture, Voice Mode, Meeting Recorder)
///   2. Grouped `Diff` + `More` capsule (`MacToolbarModel.resolveCapabilities`)
///   3. `Inspector` toggle (`sidebar.right`)
public struct IPadWideToolbarView: View {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast

    public let titlePresentation: MacToolbarTitlePresentation
    public let capabilities: MacToolbarCapabilities
    public let attentionItems: [MacToolbarAttentionItem]
    public let hostColorBadge: HostColorBadgeInfo?
    public let isSidebarOpen: Bool
    public let isInspectorOpen: Bool
    public let isInspectorSupported: Bool
    public let showsInspectorToggleButton: Bool
    public let isLocked: Bool
    public let isMultiWindowSupported: Bool
    public let isKeepAwakeActive: Bool
    public let canEnableKeepAwake: Bool
    public let isMeetingRecording: Bool
    public let meetingElapsedText: String
    public let isStoppingSession: Bool

    // Surface-specific More menu context
    public let availableAgentModes: [NativeAgentModeInfo]
    public let currentAgentModeID: String?
    public let isChatConnected: Bool
    public let canShowChatSummarize: Bool
    public let canShowTerminalSummarize: Bool
    public let isTerminalTrackpadEnabled: Bool
    public let isTerminalSelectionModeActive: Bool
    public let hasActiveNotesVault: Bool
    public let canShareRouteQR: Bool
    public let canOpenInNewWindow: Bool

    // Callbacks
    public let onToggleSidebar: () -> Void
    public let onNewCodingSession: () -> Void
    public let onNewPocketAgentChat: () -> Void
    public let onOpenQuickCapture: () -> Void
    public let onOpenVoiceMode: () -> Void
    public let onOpenMeetingRecorder: () -> Void
    public let onOpenDiff: () -> Void
    public let onBrowseFiles: () -> Void
    public let onViewArtifacts: () -> Void
    public let onOpenSharedBrowser: (NativeChatSharedBrowserScope) -> Void
    public let onOpenParentChat: (String) -> Void
    public let onSelectAgentMode: (String) -> Void
    public let onCopyConversationMarkdown: (() -> Void)?
    public let onExportConversationMarkdown: (() -> Void)?
    public let onSummarizeConversation: (() -> Void)?
    public let onToggleTerminalSelect: () -> Void
    public let onToggleTerminalTrackpad: () -> Void
    public let onOpenTerminalMacros: () -> Void
    public let onSummarizeTerminalLog: () -> Void
    public let onToggleNotesTree: () -> Void
    public let onStartFlashcardStudy: () -> Void
    public let onOpenImportTriage: () -> Void
    public let onOpenInkBreakout: () -> Void
    public let onRefreshDocuments: () -> Void
    public let onReloadWebPage: () -> Void
    public let onOpenFullWeb: () -> Void
    public let onReturnToNativeHome: () -> Void
    public let onOpenInNewWindow: () -> Void
    public let onShareRouteQR: () -> Void
    public let onToggleKeepAwake: () -> Void
    public let onOpenWorktreeManager: () -> Void
    public let onOpenCommandPalette: () -> Void
    public let onOpenGlobalSearch: () -> Void
    public let onOpenOpsConsole: () -> Void
    public let onOpenServerSwitcher: () -> Void
    public let onRequestStopSession: () -> Void
    public let onToggleInspector: () -> Void

    @State private var inspectedNoticeItem: MacToolbarAttentionItem?

    public init(
        titlePresentation: MacToolbarTitlePresentation,
        capabilities: MacToolbarCapabilities,
        attentionItems: [MacToolbarAttentionItem],
        hostColorBadge: HostColorBadgeInfo?,
        isSidebarOpen: Bool,
        isInspectorOpen: Bool,
        isInspectorSupported: Bool,
        showsInspectorToggleButton: Bool = true,
        isLocked: Bool,
        isMultiWindowSupported: Bool,
        isKeepAwakeActive: Bool,
        canEnableKeepAwake: Bool,
        isMeetingRecording: Bool,
        meetingElapsedText: String,
        isStoppingSession: Bool,
        availableAgentModes: [NativeAgentModeInfo],
        currentAgentModeID: String?,
        isChatConnected: Bool,
        canShowChatSummarize: Bool = false,
        canShowTerminalSummarize: Bool,
        isTerminalTrackpadEnabled: Bool,
        isTerminalSelectionModeActive: Bool,
        hasActiveNotesVault: Bool,
        canShareRouteQR: Bool,
        canOpenInNewWindow: Bool,
        onToggleSidebar: @escaping () -> Void,
        onNewCodingSession: @escaping () -> Void,
        onNewPocketAgentChat: @escaping () -> Void,
        onOpenQuickCapture: @escaping () -> Void,
        onOpenVoiceMode: @escaping () -> Void,
        onOpenMeetingRecorder: @escaping () -> Void,
        onOpenDiff: @escaping () -> Void,
        onBrowseFiles: @escaping () -> Void,
        onViewArtifacts: @escaping () -> Void,
        onOpenSharedBrowser: @escaping (NativeChatSharedBrowserScope) -> Void,
        onOpenParentChat: @escaping (String) -> Void,
        onSelectAgentMode: @escaping (String) -> Void,
        onCopyConversationMarkdown: (() -> Void)? = nil,
        onExportConversationMarkdown: (() -> Void)? = nil,
        onSummarizeConversation: (() -> Void)? = nil,
        onToggleTerminalSelect: @escaping () -> Void,
        onToggleTerminalTrackpad: @escaping () -> Void,
        onOpenTerminalMacros: @escaping () -> Void,
        onSummarizeTerminalLog: @escaping () -> Void,
        onToggleNotesTree: @escaping () -> Void,
        onStartFlashcardStudy: @escaping () -> Void,
        onOpenImportTriage: @escaping () -> Void,
        onOpenInkBreakout: @escaping () -> Void,
        onRefreshDocuments: @escaping () -> Void,
        onReloadWebPage: @escaping () -> Void,
        onOpenFullWeb: @escaping () -> Void,
        onReturnToNativeHome: @escaping () -> Void,
        onOpenInNewWindow: @escaping () -> Void,
        onShareRouteQR: @escaping () -> Void,
        onToggleKeepAwake: @escaping () -> Void,
        onOpenWorktreeManager: @escaping () -> Void,
        onOpenCommandPalette: @escaping () -> Void,
        onOpenGlobalSearch: @escaping () -> Void,
        onOpenOpsConsole: @escaping () -> Void,
        onOpenServerSwitcher: @escaping () -> Void,
        onRequestStopSession: @escaping () -> Void,
        onToggleInspector: @escaping () -> Void
    ) {
        self.titlePresentation = titlePresentation
        self.capabilities = capabilities
        self.attentionItems = attentionItems
        self.hostColorBadge = hostColorBadge
        self.isSidebarOpen = isSidebarOpen
        self.isInspectorOpen = isInspectorOpen
        self.isInspectorSupported = isInspectorSupported
        self.showsInspectorToggleButton = showsInspectorToggleButton
        self.isLocked = isLocked
        self.isMultiWindowSupported = isMultiWindowSupported
        self.isKeepAwakeActive = isKeepAwakeActive
        self.canEnableKeepAwake = canEnableKeepAwake
        self.isMeetingRecording = isMeetingRecording
        self.meetingElapsedText = meetingElapsedText
        self.isStoppingSession = isStoppingSession
        self.availableAgentModes = availableAgentModes
        self.currentAgentModeID = currentAgentModeID
        self.isChatConnected = isChatConnected
        self.canShowChatSummarize = canShowChatSummarize
        self.canShowTerminalSummarize = canShowTerminalSummarize
        self.isTerminalTrackpadEnabled = isTerminalTrackpadEnabled
        self.isTerminalSelectionModeActive = isTerminalSelectionModeActive
        self.hasActiveNotesVault = hasActiveNotesVault
        self.canShareRouteQR = canShareRouteQR
        self.canOpenInNewWindow = canOpenInNewWindow
        self.onToggleSidebar = onToggleSidebar
        self.onNewCodingSession = onNewCodingSession
        self.onNewPocketAgentChat = onNewPocketAgentChat
        self.onOpenQuickCapture = onOpenQuickCapture
        self.onOpenVoiceMode = onOpenVoiceMode
        self.onOpenMeetingRecorder = onOpenMeetingRecorder
        self.onOpenDiff = onOpenDiff
        self.onBrowseFiles = onBrowseFiles
        self.onViewArtifacts = onViewArtifacts
        self.onOpenSharedBrowser = onOpenSharedBrowser
        self.onOpenParentChat = onOpenParentChat
        self.onSelectAgentMode = onSelectAgentMode
        self.onCopyConversationMarkdown = onCopyConversationMarkdown
        self.onExportConversationMarkdown = onExportConversationMarkdown
        self.onSummarizeConversation = onSummarizeConversation
        self.onToggleTerminalSelect = onToggleTerminalSelect
        self.onToggleTerminalTrackpad = onToggleTerminalTrackpad
        self.onOpenTerminalMacros = onOpenTerminalMacros
        self.onSummarizeTerminalLog = onSummarizeTerminalLog
        self.onToggleNotesTree = onToggleNotesTree
        self.onStartFlashcardStudy = onStartFlashcardStudy
        self.onOpenImportTriage = onOpenImportTriage
        self.onOpenInkBreakout = onOpenInkBreakout
        self.onRefreshDocuments = onRefreshDocuments
        self.onReloadWebPage = onReloadWebPage
        self.onOpenFullWeb = onOpenFullWeb
        self.onReturnToNativeHome = onReturnToNativeHome
        self.onOpenInNewWindow = onOpenInNewWindow
        self.onShareRouteQR = onShareRouteQR
        self.onToggleKeepAwake = onToggleKeepAwake
        self.onOpenWorktreeManager = onOpenWorktreeManager
        self.onOpenCommandPalette = onOpenCommandPalette
        self.onOpenGlobalSearch = onOpenGlobalSearch
        self.onOpenOpsConsole = onOpenOpsConsole
        self.onOpenServerSwitcher = onOpenServerSwitcher
        self.onRequestStopSession = onRequestStopSession
        self.onToggleInspector = onToggleInspector
    }

    private var isDark: Bool {
        colorScheme == .dark
    }

    private var isIncreaseContrast: Bool {
        colorSchemeContrast == .increased
    }

    public var body: some View {
        HStack(spacing: 8) {
            if !isSidebarOpen {
                Button {
                    HapticsManager.shared.trigger(.light, isLocked: isLocked)
                    onToggleSidebar()
                } label: {
                    Image(systemName: "sidebar.leading")
                        .font(.body.weight(.medium))
                        .foregroundStyle(.primary)
                        .frame(
                            width: IPadWideLayoutPolicy.minTapTargetSize,
                            height: IPadWideLayoutPolicy.minTapTargetSize
                        )
                        .contentShape(Circle())
                }
                .buttonStyle(.plain)
                .pocketGlassSurface(in: Circle(), interactive: true, isDarkSurface: isDark)
                .pocketPointerEffect(.lift, in: Circle())
                .disabled(isLocked)
                .layoutPriority(3)
                .accessibilityLabel("Show Sidebar")
                .accessibilityIdentifier("ipadWide.toolbar.sidebarButton")
            }

            if capabilities.canReturnToNativeHome && !isLocked {
                Button {
                    HapticsManager.shared.trigger(.light, isLocked: isLocked)
                    onReturnToNativeHome()
                } label: {
                    Image(systemName: "chevron.left")
                        .font(.body.weight(.semibold))
                        .foregroundStyle(.primary)
                        .frame(
                            width: IPadWideLayoutPolicy.minTapTargetSize,
                            height: IPadWideLayoutPolicy.minTapTargetSize
                        )
                        .contentShape(Circle())
                }
                .buttonStyle(.plain)
                .pocketGlassSurface(in: Circle(), interactive: true, isDarkSurface: isDark)
                .pocketPointerEffect(.lift, in: Circle())
                .layoutPriority(3)
                .accessibilityLabel("Return to Native Home")
                .accessibilityIdentifier("ipadWide.toolbar.returnNativeButton")
            }

            titleBlock
                .frame(minWidth: 72, maxWidth: .infinity, alignment: .leading)
                .layoutPriority(0)

            if !attentionItems.isEmpty && !isLocked {
                attentionStrip
                    .layoutPriority(2)
            }

            if !isLocked {
                trailingControlGroups
                    .layoutPriority(3)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 4)
        .frame(minHeight: IPadWideLayoutPolicy.toolbarHeight)
        .background(Color(.systemBackground))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("ipadWide.toolbar")
        .onChange(of: isLocked) { _, locked in
            if locked {
                inspectedNoticeItem = nil
            }
        }
    }

    // MARK: - Title & Subtitle

    private var titleBlock: some View {
        VStack(alignment: .leading, spacing: 1) {
            HStack(spacing: 6) {
                Text(titlePresentation.title)
                    .font(.headline)
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .accessibilityAddTraits(.isHeader)
                    .accessibilityIdentifier("ipadWide.toolbar.title")

                if let badge = hostColorBadge, !isLocked {
                    HostColorBadgePill(
                        badge: badge,
                        isDarkSurface: isDark,
                        compact: true
                    )
                    .fixedSize(horizontal: true, vertical: false)
                    .accessibilityIdentifier("ipadWide.toolbar.hostColorBadge")
                }
            }

            if let subtitle = titlePresentation.subtitle, !subtitle.isEmpty, !isLocked {
                Text(subtitle)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .accessibilityIdentifier("ipadWide.toolbar.subtitle")
            }
        }
        .frame(minWidth: 0, alignment: .leading)
    }

    // MARK: - Always-Visible Notices & Live Mic / Recording Badges

    private var attentionStrip: some View {
        // Degrade gracefully when sidebar + inspector + several standing notices compete
        // for horizontal room: keep every standing notice and live mic/recording indicator
        // visible without ever pushing trailing toolbar controls off-screen.
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 6) {
                ForEach(attentionItems) { item in
                    attentionPill(for: item, compact: false)
                }
            }
            .fixedSize(horizontal: true, vertical: false)

            HStack(spacing: 4) {
                ForEach(attentionItems) { item in
                    attentionPill(for: item, compact: true)
                }
            }
            .fixedSize(horizontal: true, vertical: false)

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 4) {
                    ForEach(attentionItems) { item in
                        attentionPill(for: item, compact: true)
                    }
                }
            }
            .frame(minWidth: 120)
        }
    }

    private func attentionPill(for item: MacToolbarAttentionItem, compact: Bool) -> some View {
        let tint: Color = item.tone == .red ? Color(.systemRed) : Color(.systemOrange)
        return Button {
            HapticsManager.shared.trigger(.light, isLocked: isLocked)
            switch item.kind {
            case .meetingRecording, .meetingRecordingPaused:
                onOpenMeetingRecorder()
            case .liveVoiceMic:
                onOpenVoiceMode()
            case .autoApprove, .editsAutoApproved, .desktopControl, .providerNotice:
                inspectedNoticeItem = item
            }
        } label: {
            HStack(spacing: compact ? 3 : 5) {
                Image(systemName: item.systemImage)
                    .font((compact ? Font.caption2 : Font.caption).weight(.semibold))
                Text(item.label)
                    .font((compact ? Font.caption2 : Font.caption).weight(.semibold))
                    .lineLimit(1)
                    .minimumScaleFactor(compact ? 0.85 : 1.0)
            }
            .foregroundStyle(tint)
            .padding(.horizontal, compact ? 7 : 10)
            .frame(minHeight: compact ? 30 : 34)
            .background(
                tint.opacity(isIncreaseContrast ? 0.22 : 0.14),
                in: Capsule()
            )
            .overlay(
                Capsule()
                    .strokeBorder(tint.opacity(isIncreaseContrast ? 0.75 : 0.35), lineWidth: isIncreaseContrast ? 1 : 0.75)
            )
            .frame(minHeight: IPadWideLayoutPolicy.minTapTargetSize)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .pocketPointerEffect(.highlight, in: Capsule())
        .accessibilityLabel(item.label)
        .accessibilityHint(item.detail)
        .accessibilityIdentifier("ipadWide.toolbar.attention.\(item.id)")
        .popover(
            isPresented: Binding(
                get: { inspectedNoticeItem?.id == item.id && !isLocked },
                set: { if !$0 { inspectedNoticeItem = nil } }
            ),
            arrowEdge: .top
        ) {
            VStack(alignment: .leading, spacing: 8) {
                Label(item.label, systemImage: item.systemImage)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(tint)
                Text(item.detail)
                    .font(.callout)
                    .foregroundStyle(.primary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(16)
            .frame(maxWidth: 320, alignment: .leading)
        }
    }

    // MARK: - Trailing Floating Glass Groups (New, Diff+More, Inspector)

    private var trailingControlGroups: some View {
        HStack(spacing: 8) {
            newMenuButton
            diffAndMoreCapsule
            if showsInspectorToggleButton {
                inspectorButton
            }
        }
        .fixedSize(horizontal: true, vertical: false)
    }

    private var newMenuButton: some View {
        Menu {
            Button {
                HapticsManager.shared.trigger(.light, isLocked: isLocked)
                onNewCodingSession()
            } label: {
                Label("New Coding Session…", systemImage: "terminal")
            }

            Button {
                HapticsManager.shared.trigger(.light, isLocked: isLocked)
                onNewPocketAgentChat()
            } label: {
                Label("New Pocket Agent Chat…", systemImage: "sparkles")
            }

            Divider()

            Button {
                HapticsManager.shared.trigger(.light, isLocked: isLocked)
                onOpenQuickCapture()
            } label: {
                Label("Quick Capture…", systemImage: "square.and.pencil")
            }

            Button {
                HapticsManager.shared.trigger(.light, isLocked: isLocked)
                onOpenVoiceMode()
            } label: {
                Label("Voice Mode…", systemImage: "waveform.circle")
            }

            Button {
                HapticsManager.shared.trigger(.light, isLocked: isLocked)
                onOpenMeetingRecorder()
            } label: {
                Label(
                    isMeetingRecording ? "Meeting Recorder (\(meetingElapsedText))…" : "Meeting Recorder…",
                    systemImage: isMeetingRecording ? "record.circle.fill" : "waveform.badge.mic"
                )
            }
        } label: {
            Image(systemName: "square.and.pencil")
                .font(.body.weight(.medium))
                .foregroundStyle(.primary)
                .frame(
                    width: IPadWideLayoutPolicy.minTapTargetSize,
                    height: IPadWideLayoutPolicy.minTapTargetSize
                )
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .pocketGlassSurface(in: Circle(), interactive: true, isDarkSurface: isDark)
        .pocketPointerEffect(.lift, in: Circle())
        .accessibilityLabel("New Session, Chat, Quick Capture, or Voice")
        .accessibilityIdentifier("ipadWide.toolbar.newMenu")
    }

    private var diffAndMoreCapsule: some View {
        HStack(spacing: 0) {
            Button {
                HapticsManager.shared.trigger(.light, isLocked: isLocked)
                onOpenDiff()
            } label: {
                Image(systemName: "doc.badge.plus")
                    .font(.body.weight(.medium))
                    .foregroundStyle(capabilities.canShowDiff ? Color.primary : Color.secondary.opacity(0.45))
                    .frame(
                        width: IPadWideLayoutPolicy.minTapTargetSize,
                        height: IPadWideLayoutPolicy.minTapTargetSize
                    )
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(!capabilities.canShowDiff)
            .pocketPointerEffect(.highlight, in: Capsule())
            .accessibilityLabel("Diff")
            .accessibilityHint(capabilities.canShowDiff ? "View Git Diff" : "Open a session to view its Git Diff")
            .accessibilityIdentifier("ipadWide.toolbar.diffButton")

            Divider()
                .frame(height: 20)

            moreMenuButton
        }
        .pocketGlassSurface(in: Capsule(), interactive: true, isDarkSurface: isDark)
    }

    private var moreMenuButton: some View {
        let surface = capabilities.surface
        let isChatSurface = surface == .codingSession || surface == .plannerChat || surface == .conversation
        let hasModeSubmenu = surface == .codingSession && !availableAgentModes.isEmpty
        let hasViewSpecificItems = capabilities.canBrowseFiles
            || capabilities.canShowArtifacts
            || capabilities.sharedBrowser != nil
            || capabilities.parentChatID != nil
            || hasModeSubmenu
            || isChatSurface
            || surface == .terminal
            || (surface == .notes && hasActiveNotesVault)
            || surface == .docWorkspace
            || surface == .fullWeb

        return Menu {
            if capabilities.canBrowseFiles {
                Button {
                    onBrowseFiles()
                } label: {
                    Label("Browse Files…", systemImage: "folder")
                }
            }

            if capabilities.canShowArtifacts {
                Button {
                    onViewArtifacts()
                } label: {
                    Label(
                        capabilities.artifactsCount > 0
                            ? "View Artifacts (\(capabilities.artifactsCount))…"
                            : "View Artifacts…",
                        systemImage: "doc.richtext"
                    )
                }
            }

            if let browser = capabilities.sharedBrowser {
                Button {
                    onOpenSharedBrowser(browser)
                } label: {
                    Label(
                        browser.isRunning ? "Open Shared Browser (Running)" : "Open Shared Browser",
                        systemImage: "globe"
                    )
                }
            }

            if let parentChatID = capabilities.parentChatID {
                Button {
                    onOpenParentChat(parentChatID)
                } label: {
                    Label("Open Parent Chat", systemImage: "arrow.uturn.up")
                }
            }

            if hasModeSubmenu {
                Menu {
                    ForEach(availableAgentModes) { mode in
                        Button {
                            onSelectAgentMode(mode.id)
                        } label: {
                            if mode.id == currentAgentModeID {
                                Label(mode.name, systemImage: "checkmark")
                            } else {
                                Text(mode.name)
                            }
                        }
                        .disabled(!isChatConnected)
                    }
                } label: {
                    Label("Agent Mode", systemImage: "slider.horizontal.3")
                }
            }

            if isChatSurface {
                if let onCopyConversationMarkdown {
                    Button {
                        onCopyConversationMarkdown()
                    } label: {
                        Label("Copy Conversation as Markdown", systemImage: "doc.on.doc")
                    }
                }
                if let onExportConversationMarkdown {
                    Button {
                        onExportConversationMarkdown()
                    } label: {
                        Label("Export Conversation as Markdown…", systemImage: "square.and.arrow.up")
                    }
                }
                if canShowChatSummarize, let onSummarizeConversation {
                    Button {
                        onSummarizeConversation()
                    } label: {
                        Label("Summarize Conversation…", systemImage: "sparkles")
                    }
                }
            }

            if surface == .terminal {
                Button {
                    onToggleTerminalSelect()
                } label: {
                    Label(
                        isTerminalSelectionModeActive ? "Done Selecting Text" : "Select Terminal Text",
                        systemImage: isTerminalSelectionModeActive ? "checkmark.circle.fill" : "selection.pin.in.out"
                    )
                }

                Button {
                    onToggleTerminalTrackpad()
                } label: {
                    Label(
                        isTerminalTrackpadEnabled ? "Touch Trackpad (On)" : "Touch Trackpad",
                        systemImage: isTerminalTrackpadEnabled ? "checkmark" : "hand.draw"
                    )
                }

                Button {
                    onOpenTerminalMacros()
                } label: {
                    Label("Edit Command Macros…", systemImage: "slider.horizontal.3")
                }

                if canShowTerminalSummarize {
                    Button {
                        onSummarizeTerminalLog()
                    } label: {
                        Label("Summarize Terminal Log…", systemImage: "sparkles")
                    }
                }
            } else if surface == .notes && hasActiveNotesVault {
                Button {
                    onToggleNotesTree()
                } label: {
                    Label("Toggle Vault Sidebar", systemImage: "sidebar.left")
                }

                Button {
                    onStartFlashcardStudy()
                } label: {
                    Label("Flashcard Study…", systemImage: "rectangle.stack")
                }

                Button {
                    onOpenImportTriage()
                } label: {
                    Label("Import Triage…", systemImage: "tray.and.arrow.down")
                }

                Button {
                    onOpenInkBreakout()
                } label: {
                    Label("Open Ink Breakout", systemImage: "pencil.and.scribble")
                }
            } else if surface == .docWorkspace {
                Button {
                    onRefreshDocuments()
                } label: {
                    Label("Refresh Documents", systemImage: "arrow.clockwise")
                }
            } else if surface == .fullWeb {
                Button {
                    onReloadWebPage()
                } label: {
                    Label("Reload Page", systemImage: "arrow.clockwise")
                }
            }

            if hasViewSpecificItems {
                Divider()
            }

            if capabilities.canOpenFullWeb {
                Button {
                    onOpenFullWeb()
                } label: {
                    Label(
                        surface == .terminal ? "Open in Web Terminal" : "Open in Full Web",
                        systemImage: "safari"
                    )
                }
            } else if capabilities.canReturnToNativeHome {
                Button {
                    onReturnToNativeHome()
                } label: {
                    Label("Return to Native Home", systemImage: "sidebar.left")
                }
            }

            if isMultiWindowSupported && canOpenInNewWindow {
                Button {
                    onOpenInNewWindow()
                } label: {
                    Label("Open in New Window", systemImage: "rectangle.badge.plus")
                }
            }

            if canShareRouteQR {
                Button {
                    onShareRouteQR()
                } label: {
                    Label("Share View as QR…", systemImage: "qrcode")
                }
            }

            Button {
                onToggleKeepAwake()
            } label: {
                Label(
                    isKeepAwakeActive ? "Keep Screen Awake (On)" : "Keep Screen Awake",
                    systemImage: isKeepAwakeActive ? "checkmark" : "sun.max"
                )
            }
            .disabled(!canEnableKeepAwake)

            Button {
                onOpenWorktreeManager()
            } label: {
                Label("Git Worktrees…", systemImage: "arrow.triangle.branch")
            }

            Divider()

            Button {
                onOpenCommandPalette()
            } label: {
                Label("Command Palette…", systemImage: "command")
            }

            Button {
                onOpenGlobalSearch()
            } label: {
                Label("Global Search…", systemImage: "doc.text.magnifyingglass")
            }

            Button {
                onOpenOpsConsole()
            } label: {
                Label("Ops Console…", systemImage: "clock.badge.checkmark")
            }

            Button {
                onOpenServerSwitcher()
            } label: {
                Label("Servers & Settings…", systemImage: "server.rack")
            }

            if capabilities.canStopSession {
                Divider()
                Button(role: .destructive) {
                    onRequestStopSession()
                } label: {
                    Label(capabilities.stopSessionLabel, systemImage: "stop.circle")
                }
                .disabled(isStoppingSession)
            }
        } label: {
            Image(systemName: "ellipsis")
                .font(.body.weight(.medium))
                .foregroundStyle(.primary)
                .frame(
                    width: IPadWideLayoutPolicy.minTapTargetSize,
                    height: IPadWideLayoutPolicy.minTapTargetSize
                )
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .pocketPointerEffect(.highlight, in: Capsule())
        .accessibilityLabel("More")
        .accessibilityIdentifier("ipadWide.toolbar.moreMenu")
    }

    private var inspectorButton: some View {
        let isActive = isInspectorSupported && isInspectorOpen
        return Button {
            HapticsManager.shared.trigger(.selection, isLocked: isLocked)
            onToggleInspector()
        } label: {
            Image(systemName: "sidebar.right")
                .font(.body.weight(.medium))
                .foregroundStyle(
                    isInspectorSupported
                        ? (isActive ? Color.accentColor : Color.primary)
                        : Color.secondary.opacity(0.45)
                )
                .frame(
                    width: IPadWideLayoutPolicy.minTapTargetSize,
                    height: IPadWideLayoutPolicy.minTapTargetSize
                )
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .pocketGlassSurface(in: Circle(), interactive: true, isDarkSurface: isDark)
        .pocketPointerEffect(.lift, in: Circle())
        .disabled(!isInspectorSupported)
        .accessibilityLabel(isActive ? "Hide Inspector" : "Show Inspector")
        .accessibilityValue(isActive ? "Shown" : "Hidden")
        .accessibilityIdentifier("ipadWide.toolbar.inspectorButton")
    }
}
#endif
