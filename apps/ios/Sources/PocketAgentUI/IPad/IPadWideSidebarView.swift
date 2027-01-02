#if canImport(UIKit)
import Foundation
import PocketAgentCore
import SwiftUI
import UIKit

// MARK: - Quiet Mac-Style iPad Sidebar (PA-443)

/// Mac-style source-list sidebar for regular-width iPad windows, driven by
/// `MacSidebarModel`:
/// - Top: collapse button, plain Host Picker menu, Search field
/// - Navigation rows: **Inbox**, **Activity** (`N running`), and conditional
///   attention-only tool rows (`MacSidebarTopSummary`)
/// - Sections: **Pocket Agents** (with Scheduled & Document Workspaces), **Shell**,
///   **Notes**, **Projects** (`MacSidebarModel.projectLines`)
/// - Fixed bottom usage line (`IPadSidebarUsageFooterView`); the list scrolls behind it.
///
/// Touch & accessibility guarantees:
/// - One-line rows at least 44 pt high, at most one trailing dot (`MacSidebarTrailingDot`),
///   system text styles (Dynamic Type), light/dark/Increase Contrast/Reduce Transparency.
/// - Preserves every swipe action and long-press context menu from `NativeHomeView`.
/// - Disappearing rows (collapsed folder or search filter) never clear `router.selectedTarget`.
public struct IPadWideSidebarView: View {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @ObservedObject public var profileStore: ServerStore
    @ObservedObject public var appLock: AppLockManager
    @ObservedObject public var router: FastPathRouter
    @ObservedObject public var homeStore: NativeHomeStore
    @ObservedObject public var chatStore: NativeChatStore
    @ObservedObject public var noteEditorStore: NativeNoteEditorStore
    @ObservedObject public var docWorkspacesStore: NativeDocWorkspacesStore
    @ObservedObject public var usageStore: NativeUsageStore
    @ObservedObject public var attentionInboxStore: AttentionInboxStore
    @ObservedObject private var offlineNotesStore = OfflineNotesStore.shared
    @ObservedObject private var networkObserver = NetworkPathObserver.shared

    public let profile: ServerProfile
    public let isMultiWindowSupported: Bool
    @Binding public var collapsedProjectIDs: Set<String>
    @Binding public var showAllChatsProjectIDs: Set<String>
    @Binding public var showsAllProjects: Bool
    @Binding public var isScheduledChatsExpanded: Bool
    @Binding public var isDocWorkspacesExpanded: Bool

    public let onToggleSidebar: () -> Void
    public let onSelectTarget: (FastPathTargetSelection) -> Void
    public let onOpenTargetInNewTab: ((FastPathTargetSelection) -> Void)?
    public let onOpenAttentionInbox: (AttentionInboxSection?) -> Void
    public let onOpenActivity: () -> Void
    public let onOpenWebRoute: (String, WebViewHandoffReason) -> Void
    public let onOpenInNewWindow: (String) -> Void
    public let onOpenDiffViewer: (DiffViewerOpenRequest) -> Void
    public let onOpenFileBrowser: (FileBrowserOpenRequest) -> Void
    public let onOpenBrowser: (NativeBrowserOpenRequest) -> Void
    public let onOpenWorktreeManager: (String?, String?) -> Void
    public let onOpenOpsConsole: (NativeOpsConsoleTab, String?) -> Void
    public let onOpenNewSession: (NativeSessionLaunchKind, String?, String?) -> Void
    public let onOpenServerSwitcher: () -> Void
    public let onOpenCommandPalette: () -> Void
    public let onOpenGlobalSearch: (String?) -> Void
    public let onOpenOfflineReader: () -> Void
    public let onOpenFleetAdmin: (String?) -> Void
    public let onStartFlashcardStudy: (String, String, String?, String?) -> Void
    public let onOpenImportTriage: (String, String, String?) -> Void
    public let onRequestStopSession: (FleetSessionItem) -> Void
    public let onRequestReattachSession: ((FleetSessionItem) -> Void)?
    public let onRequestDiscardNoteDraft: () -> Void
    public let onResumeUnsavedNoteDraft: (String, String?, String, String) -> Void
    public let onRefreshAll: () -> Void

    @State private var collapsedSections: Set<SidebarSection> = []

    private enum SidebarSection: Hashable {
        case pocketAgents, shell, notes, projects
    }

    public init(
        profileStore: ServerStore,
        appLock: AppLockManager,
        router: FastPathRouter,
        homeStore: NativeHomeStore,
        chatStore: NativeChatStore,
        noteEditorStore: NativeNoteEditorStore,
        docWorkspacesStore: NativeDocWorkspacesStore,
        usageStore: NativeUsageStore,
        attentionInboxStore: AttentionInboxStore,
        profile: ServerProfile,
        isMultiWindowSupported: Bool,
        collapsedProjectIDs: Binding<Set<String>>,
        showAllChatsProjectIDs: Binding<Set<String>>,
        showsAllProjects: Binding<Bool>,
        isScheduledChatsExpanded: Binding<Bool>,
        isDocWorkspacesExpanded: Binding<Bool>,
        onToggleSidebar: @escaping () -> Void,
        onSelectTarget: @escaping (FastPathTargetSelection) -> Void,
        onOpenTargetInNewTab: ((FastPathTargetSelection) -> Void)? = nil,
        onOpenAttentionInbox: @escaping (AttentionInboxSection?) -> Void,
        onOpenActivity: @escaping () -> Void,
        onOpenWebRoute: @escaping (String, WebViewHandoffReason) -> Void,
        onOpenInNewWindow: @escaping (String) -> Void,
        onOpenDiffViewer: @escaping (DiffViewerOpenRequest) -> Void,
        onOpenFileBrowser: @escaping (FileBrowserOpenRequest) -> Void,
        onOpenBrowser: @escaping (NativeBrowserOpenRequest) -> Void,
        onOpenWorktreeManager: @escaping (String?, String?) -> Void,
        onOpenOpsConsole: @escaping (NativeOpsConsoleTab, String?) -> Void,
        onOpenNewSession: @escaping (NativeSessionLaunchKind, String?, String?) -> Void,
        onOpenServerSwitcher: @escaping () -> Void,
        onOpenCommandPalette: @escaping () -> Void,
        onOpenGlobalSearch: @escaping (String?) -> Void,
        onOpenOfflineReader: @escaping () -> Void,
        onOpenFleetAdmin: @escaping (String?) -> Void,
        onStartFlashcardStudy: @escaping (String, String, String?, String?) -> Void,
        onOpenImportTriage: @escaping (String, String, String?) -> Void,
        onRequestStopSession: @escaping (FleetSessionItem) -> Void,
        onRequestReattachSession: ((FleetSessionItem) -> Void)? = nil,
        onRequestDiscardNoteDraft: @escaping () -> Void,
        onResumeUnsavedNoteDraft: @escaping (String, String?, String, String) -> Void,
        onRefreshAll: @escaping () -> Void
    ) {
        self.profileStore = profileStore
        self.appLock = appLock
        self.router = router
        self.homeStore = homeStore
        self.chatStore = chatStore
        self.noteEditorStore = noteEditorStore
        self.docWorkspacesStore = docWorkspacesStore
        self.usageStore = usageStore
        self.attentionInboxStore = attentionInboxStore
        self.profile = profile
        self.isMultiWindowSupported = isMultiWindowSupported
        self._collapsedProjectIDs = collapsedProjectIDs
        self._showAllChatsProjectIDs = showAllChatsProjectIDs
        self._showsAllProjects = showsAllProjects
        self._isScheduledChatsExpanded = isScheduledChatsExpanded
        self._isDocWorkspacesExpanded = isDocWorkspacesExpanded
        self.onToggleSidebar = onToggleSidebar
        self.onSelectTarget = onSelectTarget
        self.onOpenTargetInNewTab = onOpenTargetInNewTab
        self.onOpenAttentionInbox = onOpenAttentionInbox
        self.onOpenActivity = onOpenActivity
        self.onOpenWebRoute = onOpenWebRoute
        self.onOpenInNewWindow = onOpenInNewWindow
        self.onOpenDiffViewer = onOpenDiffViewer
        self.onOpenFileBrowser = onOpenFileBrowser
        self.onOpenBrowser = onOpenBrowser
        self.onOpenWorktreeManager = onOpenWorktreeManager
        self.onOpenOpsConsole = onOpenOpsConsole
        self.onOpenNewSession = onOpenNewSession
        self.onOpenServerSwitcher = onOpenServerSwitcher
        self.onOpenCommandPalette = onOpenCommandPalette
        self.onOpenGlobalSearch = onOpenGlobalSearch
        self.onOpenOfflineReader = onOpenOfflineReader
        self.onOpenFleetAdmin = onOpenFleetAdmin
        self.onStartFlashcardStudy = onStartFlashcardStudy
        self.onOpenImportTriage = onOpenImportTriage
        self.onRequestStopSession = onRequestStopSession
        self.onRequestReattachSession = onRequestReattachSession
        self.onRequestDiscardNoteDraft = onRequestDiscardNoteDraft
        self.onResumeUnsavedNoteDraft = onResumeUnsavedNoteDraft
        self.onRefreshAll = onRefreshAll
    }

    private var isDark: Bool {
        colorScheme == .dark
    }

    private var isIncreaseContrast: Bool {
        colorSchemeContrast == .increased
    }

    private var sidebarSurfaceColor: Color {
        isDark
            ? Color(.secondarySystemBackground)
            : Color(uiColor: UIColor(red: 0xF6 / 255.0, green: 0xF6 / 255.0, blue: 0xF8 / 255.0, alpha: 1.0))
    }

    private var selectedRowFill: Color {
        if isIncreaseContrast {
            return Color.accentColor.opacity(isDark ? 0.28 : 0.18)
        }
        return isDark
            ? Color(.tertiarySystemFill)
            : Color(.systemGray5)
    }

    private var topSummary: MacSidebarTopSummary {
        let homeToolApprovals = homeStore.pendingApprovals.filter { $0.browserID == nil }.count
        let homeBrowserHelpCount = max(
            homeStore.browsers.reduce(0) { $0 + $1.pendingHelp },
            homeStore.pendingApprovals.filter { $0.browserID != nil }.count
        )
        return MacSidebarTopSummary.build(
            isLocked: appLock.isLocked,
            isHub: profile.kind == .hub,
            hosts: homeStore.hosts,
            selectedHostID: homeStore.selectedHostID,
            sessions: homeStore.sessions,
            plannerChats: homeStore.plannerChats,
            homePendingApprovalsCount: homeToolApprovals,
            inboxApprovalsCount: attentionInboxStore.approvals.count,
            inboxBrowserHelpsCount: attentionInboxStore.browserHelps.count,
            homeBrowsersPendingHelpCount: homeBrowserHelpCount,
            failedCICount: attentionInboxStore.ciFailures.count,
            dueReviewsCount: attentionInboxStore.dueReviews.count,
            uncheckedDigestCount: attentionInboxStore.digest?.uncheckedCount ?? 0,
            isOnline: networkObserver.isOnline,
            isOfflineReaderEnabled: offlineNotesStore.isEnabled,
            offlineCachedNoteCount: offlineNotesStore.stats.noteCount,
            offlinePendingMasteryCount: offlineNotesStore.pendingMasteryCount,
            offlineConflictMasteryCount: offlineNotesStore.conflictMasteryCount
        )
    }

    private var openChatUsageContext: (hostID: String?, agentID: String?, modelID: String?) {
        guard !appLock.isLocked, let target = router.selectedTarget else {
            return (nil, nil, nil)
        }
        switch target {
        case .codingSession(let sessionID, let hostID, _, let agentDisplayName, _, _, _):
            let meta = (chatStore.sessionMetadata?.id == sessionID) ? chatStore.sessionMetadata : nil
            let session = homeStore.sessions.first { $0.sessionID == sessionID && $0.hostID == hostID }
            return (hostID, meta?.agent ?? session?.agent ?? agentDisplayName, meta?.model ?? session?.model)
        case .terminalSession(let sessionID, let hostID, _, let agentDisplayName, _, _, _, _):
            let session = (homeStore.shells + homeStore.sessions).first {
                $0.sessionID == sessionID && $0.hostID == hostID
            }
            return (hostID, session?.agent ?? agentDisplayName, session?.model)
        case .conversation(_, let hostID, _, let agentDisplayName, _):
            return (hostID, agentDisplayName, nil)
        case .plannerChat(let chatID, let hostID, _, _, _):
            let meta = (chatStore.plannerMetadata?.id == chatID) ? chatStore.plannerMetadata : nil
            let chat = homeStore.plannerChats.first { $0.chatID == chatID && $0.hostID == hostID }
            return (hostID, nil, meta?.lastModelId ?? chat?.lastModelID)
        case .notesVault, .docWorkspace:
            return (nil, nil, nil)
        }
    }

    private var pendingPlannerApprovalKeys: Set<String> {
        Set(
            homeStore.pendingApprovals
                .filter { $0.agentKind == .pocket }
                .map { "\($0.hostID ?? "local"):\($0.sessionID)" }
        )
    }

    private var projectSessions: [FleetSessionItem] {
        guard !appLock.isLocked else { return [] }
        return homeStore.sessions + homeStore.shells.filter { !MacSidebarModel.isShell($0) }
    }

    private var shellRows: [FleetSessionItem] {
        homeStore.filteredShells.filter(MacSidebarModel.isShell)
    }

    private var effectiveVaults: [FleetVaultItem] {
        let offlineEnabled = offlineNotesStore.isEnabled
        let cached = (offlineEnabled && !appLock.isLocked)
            ? offlineNotesStore.cachedNotes
            : []
        return MacNotesPolicy.effectiveVaults(
            onlineVaults: homeStore.filteredVaults,
            offlineNotes: cached,
            isOfflineCacheEnabled: offlineEnabled,
            isLocked: appLock.isLocked,
            searchQuery: homeStore.searchQuery
        )
    }

    private var filteredDocWorkspaces: [NativeDocWorkspace] {
        docWorkspacesStore.filteredWorkspaces(matching: homeStore.searchQuery)
    }

    private var projectLines: [MacSidebarProjectLine] {
        guard !appLock.isLocked else { return [] }
        return MacSidebarModel.projectLines(
            projects: homeStore.projects,
            sessions: projectSessions,
            searchQuery: homeStore.searchQuery,
            collapsedProjectIDs: collapsedProjectIDs,
            showAllChatsProjectIDs: showAllChatsProjectIDs,
            showAllProjects: showsAllProjects
        )
    }

    public var body: some View {
        let lines = projectLines
        let summary = topSummary
        let usageContext = openChatUsageContext
        let isEmpty = homeStore.filteredPlannerChats.isEmpty
            && filteredDocWorkspaces.isEmpty
            && shellRows.isEmpty
            && effectiveVaults.isEmpty
            && lines.isEmpty

        VStack(alignment: .leading, spacing: 0) {
            sidebarTopChrome(summary: summary)

            List {
                topNavigationRows(summary: summary)

                if !appLock.isLocked && homeStore.isSearching {
                    searchAllTranscriptsRow
                }

                if !appLock.isLocked && noteEditorStore.hasUnsavedChanges {
                    unsavedNoteDraftBannerRow
                }

                if let error = homeStore.errorMessage, !homeStore.requiresWebLogin {
                    errorBannerRow(error)
                }

                if !homeStore.partialWarnings.isEmpty {
                    ForEach(homeStore.partialWarnings, id: \.self) { warning in
                        Label(warning, systemImage: "info.circle")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .listRowInsets(EdgeInsets(top: 4, leading: 14, bottom: 4, trailing: 14))
                            .listRowBackground(Color.clear)
                            .listRowSeparator(.hidden)
                    }
                }

                if !homeStore.filteredPlannerChats.isEmpty || !filteredDocWorkspaces.isEmpty {
                    pocketAgentsSection
                }

                if !shellRows.isEmpty {
                    shellSection
                }

                if !effectiveVaults.isEmpty {
                    notesVaultsSection
                }

                if !lines.isEmpty {
                    projectsSection(lines)
                }

                if homeStore.hasLoadedOnce && isEmpty && homeStore.errorMessage == nil {
                    emptyStateRow
                } else if !homeStore.hasLoadedOnce && homeStore.isLoading {
                    loadingStateRow
                }
            }
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .environment(\.defaultMinListRowHeight, IPadWideLayoutPolicy.minTapTargetSize)
            .refreshable {
                guard !appLock.isLocked else { return }
                HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                await homeStore.refresh(for: profile)
                await usageStore.refresh(for: profile, knownHosts: homeStore.hosts, silent: true)
                await docWorkspacesStore.refreshWorkspaces(
                    profile: profile,
                    hostID: profile.kind == .hub ? homeStore.selectedHostID : nil,
                    hostLabel: homeStore.selectedHostLabel
                )
            }
            .accessibilityIdentifier("ipadWide.sidebar.list")
            .safeAreaInset(edge: .bottom, spacing: 0) {
                IPadSidebarUsageFooterView(
                    appLock: appLock,
                    usageStore: usageStore,
                    profile: profile,
                    selectedHostID: homeStore.selectedHostID,
                    openChatHostID: usageContext.hostID,
                    openChatAgentID: usageContext.agentID,
                    openChatModelID: usageContext.modelID,
                    knownHosts: homeStore.hosts,
                    observedSessionSpend: chatStore.observedSpendSummary
                )
            }
        }
        .background(sidebarSurfaceColor)
        .clipShape(RoundedRectangle(cornerRadius: IPadWideLayoutPolicy.sidebarCornerRadius, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: IPadWideLayoutPolicy.sidebarCornerRadius, style: .continuous)
                .strokeBorder(
                    Color(.separator).opacity(isIncreaseContrast ? 0.95 : (isDark ? 0.55 : 0.45)),
                    lineWidth: isIncreaseContrast ? 1.0 : 0.75
                )
        )
        .shadow(
            color: Color.black.opacity(isDark ? 0.38 : 0.10),
            radius: 14,
            x: 0,
            y: 4
        )
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("ipadWide.sidebar")
    }

    // MARK: - Top Header (Sidebar Toggle, Host Picker, Search)

    private func sidebarTopChrome(summary: MacSidebarTopSummary) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                Spacer(minLength: 0)
                Button {
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    onToggleSidebar()
                } label: {
                    Image(systemName: "sidebar.left")
                        .font(.body.weight(.medium))
                        .foregroundStyle(.secondary)
                        .frame(
                            width: IPadWideLayoutPolicy.minTapTargetSize,
                            height: IPadWideLayoutPolicy.minTapTargetSize
                        )
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .pocketPointerEffect(.highlight, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .disabled(appLock.isLocked)
                .accessibilityLabel("Hide Sidebar")
                .accessibilityIdentifier("ipadWide.sidebar.toggleButton")
            }
            .padding(.top, 2)
            .padding(.horizontal, 6)

            hostSwitcherRow(summary: summary)

            sidebarSearchField
                .padding(.bottom, 6)
        }
    }

    private func hostSwitcherRow(summary: MacSidebarTopSummary) -> some View {
        let allHosts = homeStore.hosts
        let activeHost = allHosts.first(where: { $0.id == homeStore.selectedHostID })
            ?? allHosts.first(where: \.isDefault)
            ?? allHosts.first
        let displayTitle: String = {
            if profile.kind == .hub, let label = activeHost?.label, !label.isEmpty {
                return label
            }
            return profile.name
        }()
        let isOffline = (profile.kind == .hub && activeHost?.online == false)
            || !networkObserver.isOnline
        let otherApprovals = summary.otherHubHostApprovalsCount
        let serverAddress = profile.origin?.host ?? profile.urlString

        return Menu {
            Text(profile.name)
            if serverAddress != profile.name {
                Text(serverAddress)
            }

            if profile.kind == .hub && !allHosts.isEmpty {
                Divider()
                ForEach(allHosts) { host in
                    let isSelected = host.id == activeHost?.id
                    Button {
                        guard host.enabled else { return }
                        HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                        Task {
                            await homeStore.selectHost(host.id, profile: profile)
                        }
                    } label: {
                        if isSelected {
                            Label(FleetSessionRowFormatter.hostMenuLabel(for: host), systemImage: "checkmark")
                        } else {
                            Text(FleetSessionRowFormatter.hostMenuLabel(for: host))
                        }
                    }
                    .disabled(!host.enabled)
                    .accessibilityIdentifier("ipadWide.sidebar.host.\(host.id)")
                }

                if let activeHost {
                    Divider()
                    Button {
                        onOpenWebRoute(FastPathRouteBuilder.homeHash(hostID: activeHost.id), .fullWebView)
                    } label: {
                        Label("Open \(activeHost.label) in Web", systemImage: "safari")
                    }
                    if isMultiWindowSupported {
                        Button {
                            onOpenInNewWindow(FastPathRouteBuilder.homeHash(hostID: activeHost.id))
                        } label: {
                            Label("Open in New Window", systemImage: "rectangle.badge.plus")
                        }
                    }
                    Menu {
                        Button {
                            profileStore.setHostColorTag(nil, forHostID: activeHost.id, onServerID: profile.id)
                        } label: {
                            Label(
                                "None",
                                systemImage: profile.hostColorTags[activeHost.id] == nil ? "checkmark" : "nosign"
                            )
                        }
                        ForEach(HostColorTag.allCases) { tag in
                            Button {
                                profileStore.setHostColorTag(tag, forHostID: activeHost.id, onServerID: profile.id)
                            } label: {
                                Label(
                                    tag.displayName,
                                    systemImage: profile.hostColorTags[activeHost.id] == tag ? "checkmark.circle.fill" : "circle.fill"
                                )
                            }
                        }
                    } label: {
                        Label("Safety Color Tag", systemImage: "tag")
                    }
                }
            }

            Divider()

            Button {
                HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                onRefreshAll()
            } label: {
                Label("Refresh", systemImage: "arrow.clockwise")
            }
            .disabled(appLock.isLocked || homeStore.isLoading)

            Button {
                onOpenServerSwitcher()
            } label: {
                Label("Switch Server & Settings…", systemImage: "server.rack")
            }
            .disabled(appLock.isLocked)

            Button {
                onOpenCommandPalette()
            } label: {
                Label("Command Palette…", systemImage: "command")
            }
            .disabled(appLock.isLocked)

            Button {
                onOpenGlobalSearch(homeStore.searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : homeStore.searchQuery)
            } label: {
                Label("Global Search…", systemImage: "doc.text.magnifyingglass")
            }
            .disabled(appLock.isLocked)

            Button {
                onOpenOpsConsole(.cron, homeStore.selectedHostID)
            } label: {
                Label("Ops Console…", systemImage: "clock.badge.checkmark")
            }
            .disabled(appLock.isLocked)

            if profile.kind == .hub {
                Button {
                    onOpenFleetAdmin(homeStore.selectedHostID)
                } label: {
                    Label("Fleet Admin…", systemImage: "cpu")
                }
                .disabled(appLock.isLocked)
            }

            if offlineNotesStore.isEnabled {
                Button {
                    onOpenOfflineReader()
                } label: {
                    Label("Offline Reader…", systemImage: "book.pages")
                }
                .disabled(appLock.isLocked)
            }
        } label: {
            HStack(spacing: 10) {
                Image(systemName: profile.kind == .hub ? "server.rack" : "desktopcomputer")
                    .font(.body)
                    .foregroundStyle(isOffline ? Color.secondary : Color(.secondaryLabel))
                    .frame(width: 22)

                Text(displayTitle)
                    .font(.body.weight(.medium))
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                    .truncationMode(.tail)

                if isOffline {
                    Text("Offline")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }

                Spacer(minLength: 4)

                if homeStore.isLoading && !homeStore.hasLoadedOnce {
                    ProgressView()
                        .controlSize(.small)
                }

                if otherApprovals > 0 {
                    HStack(spacing: 4) {
                        Text("\(otherApprovals)")
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(Color(.systemOrange))
                        NativeChatStatusDot(
                            state: .approval,
                            size: 8,
                            includeAccessibilityLabel: false
                        )
                    }
                    .accessibilityElement(children: .combine)
                    .accessibilityLabel("\(otherApprovals) waiting on another host")
                }

                Image(systemName: "chevron.up.chevron.down")
                    .font(.caption.weight(.medium))
                    .foregroundStyle(.secondary)
            }
            .padding(.horizontal, 14)
            .frame(minHeight: IPadWideLayoutPolicy.minTapTargetSize)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .pocketPointerEffect(.highlight, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .disabled(appLock.isLocked)
        .accessibilityLabel(
            otherApprovals > 0
                ? "\(displayTitle), \(otherApprovals) waiting on another host"
                : displayTitle
        )
        .accessibilityIdentifier("ipadWide.sidebar.hostPicker")
    }

    private var sidebarSearchField: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass")
                .font(.subheadline)
                .foregroundStyle(.secondary)

            TextField("Search", text: $homeStore.searchQuery)
                .font(.subheadline)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled(true)
                .disabled(appLock.isLocked)
                .accessibilityLabel("Filter sidebar")
                .accessibilityIdentifier("ipadWide.sidebar.searchField")

            if !homeStore.searchQuery.isEmpty {
                Button {
                    homeStore.searchQuery = ""
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .frame(
                            width: IPadWideLayoutPolicy.minTapTargetSize,
                            height: IPadWideLayoutPolicy.minTapTargetSize
                        )
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .pocketPointerEffect(.highlight, in: Circle())
                .accessibilityLabel("Clear search")
                .accessibilityIdentifier("ipadWide.sidebar.clearSearchButton")
            }
        }
        .padding(.horizontal, 12)
        .frame(minHeight: 38)
        .background(
            reduceTransparency
                ? Color(.tertiarySystemBackground)
                : Color(.tertiarySystemFill),
            in: Capsule()
        )
        .overlay(
            Capsule()
                .strokeBorder(
                    Color(.separator).opacity(isIncreaseContrast ? 0.9 : 0.0),
                    lineWidth: isIncreaseContrast ? 1.0 : 0
                )
        )
        .padding(.horizontal, 12)
    }

    // MARK: - Top Navigation Rows (Inbox, Activity, Conditional Attention Rows)

    @ViewBuilder
    private func topNavigationRows(summary: MacSidebarTopSummary) -> some View {
        sidebarRowButton(
            isSelected: false,
            accessibilityLabel: summary.inboxAccessibilityLabel,
            identifier: "ipadWide.sidebar.inboxRow",
            action: {
                HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                onOpenAttentionInbox(nil)
            }
        ) {
            HStack(spacing: 10) {
                Image(systemName: summary.inboxCount > 0 ? "tray.full" : "tray")
                    .font(.body)
                    .foregroundStyle(Color.accentColor)
                    .frame(width: 22)
                Text("Inbox")
                    .font(.body)
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                Spacer(minLength: 6)
                if summary.inboxCount > 0 {
                    Text(summary.inboxCount > 99 ? "99+" : "\(summary.inboxCount)")
                        .font(.subheadline.monospacedDigit())
                        .foregroundStyle(summary.inboxNeedsYou ? Color(.systemOrange) : .secondary)
                }
                sidebarDotView(summary.inboxDot)
            }
        }

        let isActivitySelected = router.isShowingMissionControl && router.activeSurface.isNative
        sidebarRowButton(
            isSelected: isActivitySelected,
            accessibilityLabel: summary.activityAccessibilityLabel,
            identifier: "ipadWide.sidebar.activityRow",
            action: {
                HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                onOpenActivity()
            }
        ) {
            HStack(spacing: 10) {
                Image(systemName: "waveform.path.ecg")
                    .font(.body)
                    .foregroundStyle(Color.accentColor)
                    .frame(width: 22)
                Text("Activity")
                    .font(.body)
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                Spacer(minLength: 6)
                if summary.activityRunningCount > 0 {
                    Text("\(summary.activityRunningCount) running")
                        .font(.subheadline.monospacedDigit())
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
            }
        }

        ForEach(summary.attentionRows) { row in
            sidebarRowButton(
                isSelected: false,
                accessibilityLabel: row.accessibilityLabel,
                identifier: attentionRowIdentifier(for: row.kind),
                action: {
                    HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                    handleAttentionRowTap(row.kind)
                }
            ) {
                HStack(spacing: 10) {
                    Image(systemName: row.systemImage)
                        .font(.body)
                        .foregroundStyle(Color.accentColor)
                        .frame(width: 22)
                    Text(row.title)
                        .font(.body)
                        .foregroundStyle(.primary)
                        .lineLimit(1)
                    Spacer(minLength: 6)
                    if let detail = row.detailLabel, !detail.isEmpty {
                        Text(detail)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    } else if row.count > 0 {
                        Text(row.count > 99 ? "99+" : "\(row.count)")
                            .font(.subheadline.monospacedDigit())
                            .foregroundStyle(row.dot.tone == .orange ? Color(.systemOrange) : .secondary)
                    }
                    sidebarDotView(row.dot)
                }
            }
        }
    }

    private func attentionRowIdentifier(for kind: MacSidebarAttentionToolKind) -> String {
        switch kind {
        case .opsConsole: return "ipadWide.sidebar.opsConsoleRow"
        case .sharedBrowsers: return "ipadWide.sidebar.sharedBrowsersRow"
        case .flashcards: return "ipadWide.sidebar.flashcardsRow"
        case .offlineReader: return "ipadWide.sidebar.offlineReaderRow"
        }
    }

    private func handleAttentionRowTap(_ kind: MacSidebarAttentionToolKind) {
        switch kind {
        case .opsConsole:
            guard AppLockPolicy.allowsOpsConsolePresentation(isLocked: appLock.isLocked) else { return }
            onOpenOpsConsole(.ciBuilds, homeStore.selectedHostID)
        case .sharedBrowsers:
            guard AppLockPolicy.allowsNativeBrowserPresentation(isLocked: appLock.isLocked) else { return }
            if let waitingBrowser = homeStore.browsers.first(where: { $0.pendingHelp > 0 }) {
                onOpenBrowser(waitingBrowser.openRequest)
            } else {
                onOpenAttentionInbox(.approvals)
            }
        case .flashcards:
            guard AppLockPolicy.allowsFlashcardStudyPresentation(isLocked: appLock.isLocked) else { return }
            if let firstDue = attentionInboxStore.dueReviews.first {
                onStartFlashcardStudy(firstDue.vaultID, firstDue.vaultName, firstDue.hostID, firstDue.path)
            } else if let firstVault = effectiveVaults.first {
                onStartFlashcardStudy(firstVault.vaultID, firstVault.name, firstVault.hostID, nil)
            }
        case .offlineReader:
            guard AppLockPolicy.allowsNativeNotesPresentation(isLocked: appLock.isLocked) else { return }
            onOpenOfflineReader()
        }
    }

    private var searchAllTranscriptsRow: some View {
        sidebarRowButton(
            isSelected: false,
            accessibilityLabel: "Search all transcripts and notes",
            identifier: "ipadWide.sidebar.searchAllRow",
            action: {
                HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                onOpenGlobalSearch(homeStore.searchQuery)
            }
        ) {
            HStack(spacing: 10) {
                Image(systemName: "doc.text.magnifyingglass")
                    .font(.body)
                    .foregroundStyle(Color.accentColor)
                    .frame(width: 22)
                Text("Search all transcripts & notes")
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(Color.accentColor)
                    .lineLimit(1)
                Spacer(minLength: 4)
                Image(systemName: "chevron.right")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(.secondary)
            }
        }
    }

    private var unsavedNoteDraftBannerRow: some View {
        let draftSummary = noteEditorStore.unsavedDraftSummary ?? "an open note"
        let hasConflict = noteEditorStore.parkedConflict != nil
        let draftVaultID = noteEditorStore.vaultID
        let draftHostID = noteEditorStore.hostID
        let draftVaultName = noteEditorStore.vaultName ?? draftVaultID ?? "Notes"
        let draftPath = noteEditorStore.notePath

        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Image(systemName: hasConflict ? "exclamationmark.triangle.fill" : "pencil.and.ellipsis.rectangle")
                    .foregroundStyle(Color(.systemOrange))
                VStack(alignment: .leading, spacing: 1) {
                    Text(hasConflict ? "Unsaved Note Conflict" : "Unsaved Note Draft")
                        .font(.footnote.weight(.semibold))
                    Text(draftSummary)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
                Spacer(minLength: 4)
            }
            HStack(spacing: 8) {
                if let draftVaultID, let draftPath {
                    Button("Resume") {
                        onResumeUnsavedNoteDraft(draftVaultID, draftHostID, draftVaultName, draftPath)
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                }
                Button("Discard", role: .destructive) {
                    onRequestDiscardNoteDraft()
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .listRowInsets(EdgeInsets())
        .listRowBackground(Color.clear)
        .listRowSeparator(.hidden)
        .accessibilityIdentifier("ipadWide.sidebar.unsavedNoteDraftBanner")
    }

    private func errorBannerRow(_ error: String) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Image(systemName: "exclamationmark.triangle.fill")
                    .foregroundStyle(Color(.systemOrange))
                Text(error)
                    .font(.caption)
                    .foregroundStyle(.primary)
            }
            HStack(spacing: 8) {
                Button("Retry") {
                    onRefreshAll()
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                Button("Full Web") {
                    onOpenWebRoute(
                        FastPathRouteBuilder.homeHash(hostID: homeStore.selectedHostID),
                        .fullWebView
                    )
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .listRowInsets(EdgeInsets())
        .listRowBackground(Color.clear)
        .listRowSeparator(.hidden)
        .accessibilityIdentifier("ipadWide.sidebar.errorBanner")
    }

    // MARK: - Section Headers & Collapsing

    private func isSectionExpanded(_ section: SidebarSection) -> Bool {
        homeStore.isSearching || !collapsedSections.contains(section)
    }

    private func toggleSection(_ section: SidebarSection) {
        HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
        let update = {
            if collapsedSections.contains(section) {
                collapsedSections.remove(section)
            } else {
                collapsedSections.insert(section)
            }
        }
        if reduceMotion {
            update()
        } else {
            withAnimation(.easeInOut(duration: 0.16)) {
                update()
            }
        }
    }

    private func sectionHeader(
        _ title: String,
        section: SidebarSection,
        showAutoApproveShield: Bool = false
    ) -> some View {
        let expanded = isSectionExpanded(section)
        return Button {
            toggleSection(section)
        } label: {
            HStack(spacing: 6) {
                Text(title)
                    .font(.footnote.weight(.medium))
                    .foregroundStyle(.secondary)
                Spacer(minLength: 4)
                if showAutoApproveShield {
                    quietAutoApproveShield(accessibilityLabel: "Auto-approve enabled for \(title)")
                }
                if !expanded {
                    Image(systemName: "chevron.right")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(.secondary)
                }
            }
            .padding(.horizontal, 14)
            .padding(.top, 14)
            .padding(.bottom, 4)
            .frame(minHeight: 36)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .pocketPointerEffect(.highlight, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        .accessibilityAddTraits(.isHeader)
        .accessibilityValue(expanded ? "Expanded" : "Collapsed")
        .accessibilityHint(expanded ? "Double-tap to collapse section" : "Double-tap to expand section")
        .listRowInsets(EdgeInsets())
        .listRowBackground(Color.clear)
        .listRowSeparator(.hidden)
    }

    // MARK: - Pocket Agents Section

    @ViewBuilder
    private var pocketAgentsSection: some View {
        let partition = homeStore.partitionedPlannerChats
        let autoApproveMode = FleetSessionRowFormatter.autoApproveDisclosure(
            flags: homeStore.plannerChats.map(\.skipToolApprovalsEnabled)
        )
        let pendingKeys = pendingPlannerApprovalKeys
        let pendingChatIDs = Set(
            homeStore.pendingApprovals
                .filter { $0.agentKind == .pocket && $0.hostID == homeStore.selectedHostID }
                .map(\.sessionID)
        )
        let isScheduledOpen = homeStore.isSearching || isScheduledChatsExpanded
        let scheduledDot = MacSidebarTrailingDot.forCollapsedScheduledFolder(
            partition,
            isExpanded: isScheduledOpen,
            pendingApprovalChatIDs: pendingChatIDs
        )
        let isDocWSOpen = homeStore.isSearching || isDocWorkspacesExpanded

        sectionHeader(
            "Pocket Agents",
            section: .pocketAgents,
            showAutoApproveShield: autoApproveMode == .sectionHeader
        )

        if isSectionExpanded(.pocketAgents) {
            ForEach(partition.regular) { chat in
                plannerChatRow(
                    chat,
                    showAutoApproveShield: autoApproveMode == .perRow && chat.skipToolApprovalsEnabled,
                    hasPendingApprovalOverride: pendingKeys.contains("\(chat.hostID ?? "local"):\(chat.chatID)")
                )
            }

            if !partition.scheduled.isEmpty {
                sidebarRowButton(
                    isSelected: false,
                    accessibilityLabel: "Scheduled, \(partition.scheduled.count) chats",
                    identifier: "ipadWide.sidebar.scheduledFolder",
                    action: {
                        HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                        isScheduledChatsExpanded.toggle()
                    }
                ) {
                    HStack(spacing: 10) {
                        Image(systemName: "clock")
                            .font(.body)
                            .foregroundStyle(Color.accentColor)
                            .frame(width: 22)
                        Text("Scheduled")
                            .font(.body)
                            .foregroundStyle(.primary)
                            .lineLimit(1)
                        Spacer(minLength: 6)
                        if !isScheduledOpen {
                            Text("\(partition.scheduled.count)")
                                .font(.subheadline.monospacedDigit())
                                .foregroundStyle(.secondary)
                        }
                        sidebarDotView(scheduledDot)
                    }
                }

                if isScheduledOpen {
                    ForEach(partition.scheduled) { chat in
                        plannerChatRow(
                            chat,
                            showAutoApproveShield: autoApproveMode == .perRow && chat.skipToolApprovalsEnabled,
                            hasPendingApprovalOverride: pendingKeys.contains("\(chat.hostID ?? "local"):\(chat.chatID)"),
                            indent: 16
                        )
                    }
                }
            }

            if !filteredDocWorkspaces.isEmpty {
                sidebarRowButton(
                    isSelected: false,
                    accessibilityLabel: "Document Workspaces, \(filteredDocWorkspaces.count)",
                    identifier: "ipadWide.sidebar.docWorkspacesFolder",
                    action: {
                        HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                        isDocWorkspacesExpanded.toggle()
                    }
                ) {
                    HStack(spacing: 10) {
                        Image(systemName: "doc.on.doc")
                            .font(.body)
                            .foregroundStyle(Color.accentColor)
                            .frame(width: 22)
                        Text("Document Workspaces")
                            .font(.body)
                            .foregroundStyle(.primary)
                            .lineLimit(1)
                        Spacer(minLength: 6)
                        Image(systemName: isDocWSOpen ? "chevron.down" : "chevron.right")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(.secondary)
                    }
                }

                if isDocWSOpen {
                    ForEach(filteredDocWorkspaces) { ws in
                        docWorkspaceRow(ws)
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func plannerChatRow(
        _ chat: FleetPlannerChatItem,
        showAutoApproveShield: Bool,
        hasPendingApprovalOverride: Bool,
        indent: CGFloat = 0
    ) -> some View {
        let target = chat.nativeChatTarget
        let isSelected = !router.isShowingMissionControl && router.activeSurface.isNative && router.selectedTarget == target
        let dot = MacSidebarTrailingDot.forPlannerChat(
            chat,
            hasPendingApprovalOverride: hasPendingApprovalOverride
        )

        sidebarRowButton(
            isSelected: isSelected,
            accessibilityLabel: [
                chat.displayTitle,
                "Pocket Agent",
                chat.pinned ? "Pinned" : nil,
                showAutoApproveShield ? "Auto-approve enabled" : nil,
                dot.accessibilityLabel,
            ].compactMap { $0 }.joined(separator: ", "),
            identifier: "ipadWide.sidebar.planner.\(chat.chatID)",
            action: {
                HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                onSelectTarget(target)
            }
        ) {
            HStack(spacing: 10) {
                IPadWebSidebarIcon(.pocketAgent)
                    .foregroundStyle(Color.accentColor)
                    .frame(width: 22, height: 22)
                Text(chat.displayTitle)
                    .font(.body)
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                    .truncationMode(.tail)
                Spacer(minLength: 6)
                if chat.pinned {
                    quietPinIcon
                }
                if showAutoApproveShield {
                    quietAutoApproveShield()
                }
                sidebarDotView(dot)
            }
            .padding(.leading, indent)
        }
        .swipeActions(edge: .leading, allowsFullSwipe: true) {
            Button {
                HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                Task { await homeStore.togglePinPlannerChat(chat, profile: profile) }
            } label: {
                Label(chat.pinned ? "Unpin" : "Pin", systemImage: chat.pinned ? "pin.slash" : "pin")
            }
            .tint(.accentColor)
        }
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            Button {
                onOpenWebRoute(chat.hashRoute, .fullWebView)
            } label: {
                Label("Full View", systemImage: "safari")
            }
            .tint(.indigo)
        }
        .contextMenu {
            Button {
                onSelectTarget(target)
            } label: {
                Label("Open Native Chat", systemImage: "bubble.left.and.bubble.right")
            }
            if let onOpenTargetInNewTab {
                Button {
                    onOpenTargetInNewTab(target)
                } label: {
                    Label("Open in New Tab", systemImage: "plus.square.on.square")
                }
            }
            Button {
                onOpenWebRoute(chat.hashRoute, .fullWebView)
            } label: {
                Label("Open Full Web View", systemImage: "safari")
            }
            if isMultiWindowSupported {
                Button {
                    onOpenInNewWindow(chat.hashRoute)
                } label: {
                    Label("Open in New iPad Window", systemImage: "rectangle.badge.plus")
                }
            }
            if let diffReq = chat.diffViewerRequest {
                Button {
                    onOpenDiffViewer(diffReq)
                } label: {
                    Label("View Artifacts", systemImage: "doc.richtext")
                }
            }
            Divider()
            Button {
                Task { await homeStore.togglePinPlannerChat(chat, profile: profile) }
            } label: {
                Label(chat.pinned ? "Unpin" : "Pin", systemImage: chat.pinned ? "pin.slash" : "pin")
            }
        }
    }

    private func docWorkspaceRow(_ ws: NativeDocWorkspace) -> some View {
        let target = FastPathTargetSelection.docWorkspace(
            workspaceID: ws.workspaceID,
            hostID: ws.hostID,
            name: ws.name
        )
        let isSelected = !router.isShowingMissionControl && router.activeSurface.isNative && router.selectedTarget == target

        return sidebarRowButton(
            isSelected: isSelected,
            accessibilityLabel: ws.autoApproveEdits ? "\(ws.name), Document Workspace, edits auto-approved" : "\(ws.name), Document Workspace",
            identifier: "ipadWide.sidebar.docWorkspace.\(ws.workspaceID)",
            action: {
                HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                onSelectTarget(target)
            }
        ) {
            HStack(spacing: 10) {
                Image(systemName: "doc.text")
                    .font(.body)
                    .foregroundStyle(Color.accentColor)
                    .frame(width: 22)
                Text(ws.name)
                    .font(.body)
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                    .truncationMode(.tail)
                Spacer(minLength: 6)
                if ws.autoApproveEdits {
                    quietAutoApproveShield(accessibilityLabel: "Edits auto-approved")
                }
            }
            .padding(.leading, 16)
        }
        .contextMenu {
            Button {
                onSelectTarget(target)
            } label: {
                Label("Browse Documents", systemImage: "doc.on.doc")
            }
            if let onOpenTargetInNewTab {
                Button {
                    onOpenTargetInNewTab(target)
                } label: {
                    Label("Open in New Tab", systemImage: "plus.square.on.square")
                }
            }
            Button {
                onOpenWebRoute(target.fullWebHashRoute, .fullWebView)
            } label: {
                Label("Open Full Web View", systemImage: "safari")
            }
        }
    }

    // MARK: - Shell Section

    @ViewBuilder
    private var shellSection: some View {
        let rows = shellRows
        let autoApproveMode = FleetSessionRowFormatter.autoApproveDisclosure(
            flags: rows.map(\.skipPermissionsEnabled)
        )

        sectionHeader(
            "Shell",
            section: .shell,
            showAutoApproveShield: autoApproveMode == .sectionHeader
        )

        if isSectionExpanded(.shell) {
            ForEach(rows) { shell in
                terminalShellRow(
                    shell,
                    showAutoApproveShield: autoApproveMode == .perRow && shell.skipPermissionsEnabled
                )
            }
        }
    }

    @ViewBuilder
    private func terminalShellRow(
        _ shell: FleetSessionItem,
        showAutoApproveShield: Bool = false,
        indent: CGFloat = 0
    ) -> some View {
        let nativeTarget = shell.nativeTerminalTarget
        let useNative = router.shouldUseNativeTerminal && nativeTarget != nil
        let isSelected = useNative
            && !router.isShowingMissionControl
            && router.activeSurface.isNative
            && router.selectedTarget == nativeTarget
        let dot = MacSidebarTrailingDot.forSession(shell)

        sidebarRowButton(
            isSelected: isSelected,
            accessibilityLabel: [
                shell.displayTitle,
                "Terminal",
                shell.pinned ? "Pinned" : nil,
                showAutoApproveShield ? "Auto-approve enabled" : nil,
                dot.accessibilityLabel,
            ].compactMap { $0 }.joined(separator: ", "),
            identifier: "ipadWide.sidebar.terminal.\(shell.sessionID)",
            action: {
                HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                if useNative, let nativeTarget {
                    onSelectTarget(nativeTarget)
                } else {
                    onOpenWebRoute(shell.hashRoute, .terminal)
                }
            }
        ) {
            HStack(spacing: 10) {
                Image(systemName: "terminal")
                    .font(.body)
                    .foregroundStyle(Color.accentColor)
                    .frame(width: 22)
                Text(shell.displayTitle)
                    .font(.body)
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                    .truncationMode(.tail)
                Spacer(minLength: 6)
                if shell.pinned {
                    quietPinIcon
                }
                if showAutoApproveShield {
                    quietAutoApproveShield()
                }
                sidebarDotView(dot)
            }
            .padding(.leading, indent)
        }
        .swipeActions(edge: .leading, allowsFullSwipe: true) {
            Button {
                HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                Task { await homeStore.togglePinSession(shell, profile: profile) }
            } label: {
                Label(shell.pinned ? "Unpin" : "Pin", systemImage: shell.pinned ? "pin.slash" : "pin")
            }
            .tint(.accentColor)
        }
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            if shell.isLive {
                Button(role: .destructive) {
                    onRequestStopSession(shell)
                } label: {
                    Label(shell.adopted ? "Detach" : "Stop", systemImage: shell.adopted ? "rectangle.portrait.and.arrow.right" : "stop.circle")
                }
            } else if let targetID = shell.adoptTargetID, !targetID.isEmpty, let onRequestReattachSession {
                Button {
                    onRequestReattachSession(shell)
                } label: {
                    Label("Re-attach", systemImage: "arrow.triangle.2.circlepath")
                }
                .tint(.accentColor)
            }
            Button {
                onOpenWebRoute(shell.hashRoute, .terminal)
            } label: {
                Label("Web Terminal", systemImage: "safari")
            }
            .tint(.indigo)
        }
        .contextMenu {
            if let nativeTarget {
                Button {
                    onSelectTarget(nativeTarget)
                } label: {
                    Label("Open Native Terminal", systemImage: "terminal")
                }
                if let onOpenTargetInNewTab {
                    Button {
                        onOpenTargetInNewTab(nativeTarget)
                    } label: {
                        Label("Open in New Tab", systemImage: "plus.square.on.square")
                    }
                }
            }
            Button {
                onOpenWebRoute(shell.hashRoute, .terminal)
            } label: {
                Label("Open Web Terminal (xterm.js)", systemImage: "safari")
            }
            if isMultiWindowSupported {
                Button {
                    onOpenInNewWindow(shell.hashRoute)
                } label: {
                    Label("Open in New iPad Window", systemImage: "rectangle.badge.plus")
                }
            }
            if let diffReq = shell.diffViewerRequest {
                Button {
                    onOpenDiffViewer(diffReq)
                } label: {
                    Label("View Diff", systemImage: "doc.text.magnifyingglass")
                }
            }
            Button {
                onOpenFileBrowser(FileBrowserOpenRequest(
                    source: .session(
                        sessionID: shell.sessionID,
                        hostID: shell.hostID,
                        title: shell.displayTitle,
                        cwd: shell.cwd.isEmpty ? nil : shell.cwd,
                        transport: .terminal
                    )
                ))
            } label: {
                Label("Browse Files", systemImage: "folder")
            }
            Divider()
            Button {
                Task { await homeStore.togglePinSession(shell, profile: profile) }
            } label: {
                Label(shell.pinned ? "Unpin" : "Pin", systemImage: shell.pinned ? "pin.slash" : "pin")
            }
            if shell.isLive {
                Button(role: .destructive) {
                    onRequestStopSession(shell)
                } label: {
                    Label(shell.adopted ? "Detach…" : "Stop Session…", systemImage: shell.adopted ? "rectangle.portrait.and.arrow.right" : "stop.circle")
                }
            } else if let targetID = shell.adoptTargetID, !targetID.isEmpty, let onRequestReattachSession {
                Button {
                    onRequestReattachSession(shell)
                } label: {
                    Label("Re-attach", systemImage: "arrow.triangle.2.circlepath")
                }
            }
        }
    }

    // MARK: - Notes Section

    @ViewBuilder
    private var notesVaultsSection: some View {
        sectionHeader("Notes", section: .notes)

        if isSectionExpanded(.notes) {
            ForEach(effectiveVaults) { vault in
                let target = FastPathTargetSelection.notesVault(
                    vaultID: vault.vaultID,
                    hostID: vault.hostID,
                    name: vault.name
                )
                let isSelected = !router.isShowingMissionControl && router.activeSurface.isNative && router.selectedTarget?.id == target.id

                sidebarRowButton(
                    isSelected: isSelected,
                    accessibilityLabel: "\(vault.name), Notes vault",
                    identifier: "ipadWide.sidebar.vault.\(vault.vaultID)",
                    action: {
                        HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                        onSelectTarget(target)
                    }
                ) {
                    HStack(spacing: 10) {
                        Image(systemName: "book.closed")
                            .font(.body)
                            .foregroundStyle(Color.accentColor)
                            .frame(width: 22)
                        Text(vault.name)
                            .font(.body)
                            .foregroundStyle(.primary)
                            .lineLimit(1)
                            .truncationMode(.tail)
                        Spacer(minLength: 4)
                    }
                }
                .contextMenu {
                    Button {
                        onSelectTarget(target)
                    } label: {
                        Label("Open Native Notes Reader", systemImage: "book.pages")
                    }
                    if let onOpenTargetInNewTab {
                        Button {
                            onOpenTargetInNewTab(target)
                        } label: {
                            Label("Open in New Tab", systemImage: "plus.square.on.square")
                        }
                    }
                    Button {
                        onStartFlashcardStudy(vault.vaultID, vault.name, vault.hostID, nil)
                    } label: {
                        Label("Flashcard Study Mode", systemImage: "rectangle.stack")
                    }
                    Button {
                        onOpenImportTriage(vault.vaultID, vault.name, vault.hostID)
                    } label: {
                        Label("Knowledge Import Triage", systemImage: "tray.and.arrow.down")
                    }
                    Divider()
                    Button {
                        let inkRoute = MacNotesPolicy.resolveInkBreakoutHashRoute(
                            vaultID: vault.vaultID,
                            hostID: vault.hostID
                        )
                        onOpenWebRoute(inkRoute, .notes)
                    } label: {
                        Label("Open Ink Breakout", systemImage: "pencil.and.scribble")
                    }
                    Button {
                        onOpenWebRoute(vault.hashRoute, .notes)
                    } label: {
                        Label("Open Full Editor / Ink", systemImage: "safari")
                    }
                    if isMultiWindowSupported {
                        Button {
                            onOpenInNewWindow(vault.hashRoute)
                        } label: {
                            Label("Open in New iPad Window", systemImage: "rectangle.badge.plus")
                        }
                    }
                }
            }
        }
    }

    // MARK: - Projects Section (Driven by `MacSidebarModel`)

    @ViewBuilder
    private func projectsSection(_ lines: [MacSidebarProjectLine]) -> some View {
        let sessions = projectSessions
        let autoApproveMode = FleetSessionRowFormatter.autoApproveDisclosure(
            flags: sessions.map(\.skipPermissionsEnabled)
        )

        sectionHeader(
            "Projects",
            section: .projects,
            showAutoApproveShield: autoApproveMode == .sectionHeader
        )

        if isSectionExpanded(.projects) {
            ForEach(lines) { line in
                projectLineRow(
                    line,
                    sessions: sessions,
                    autoApproveMode: autoApproveMode
                )
            }
        }
    }

    @ViewBuilder
    private func projectLineRow(
        _ line: MacSidebarProjectLine,
        sessions: [FleetSessionItem],
        autoApproveMode: FleetAutoApproveDisclosure
    ) -> some View {
        switch line {
        case .folder(let project, let depth, let isExpanded, let chatCount, let awaitingApproval):
            projectFolderRow(
                project,
                sessions: sessions,
                depth: depth,
                isExpanded: isExpanded,
                chatCount: chatCount,
                awaitingApproval: awaitingApproval
            )
        case .chat(.session(let session), let depth):
            codingSessionRow(
                session,
                showAutoApproveShield: autoApproveMode == .perRow && session.skipPermissionsEnabled,
                depth: depth
            )
        case .chat(.reference(let ref), let depth):
            projectChatRefRow(ref, depth: depth)
        case .moreChats(let projectID, let hidden, let depth):
            moreRow("Show \(hidden) more", depth: depth, identifier: "ipadWide.sidebar.moreChats.\(projectID)") {
                showAllChatsProjectIDs.insert(projectID)
            }
        case .moreProjects(let hidden):
            moreRow(
                "Show \(hidden) more project\(hidden == 1 ? "" : "s")",
                depth: 0,
                identifier: "ipadWide.sidebar.moreProjects"
            ) {
                showsAllProjects = true
            }
        case .otherSessionsHeader:
            Text("Other Sessions")
                .font(.footnote.weight(.medium))
                .foregroundStyle(.secondary)
                .padding(.horizontal, 14)
                .padding(.top, 10)
                .padding(.bottom, 2)
                .listRowInsets(EdgeInsets())
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
        }
    }

    private func projectFolderRow(
        _ project: FleetProjectItem,
        sessions: [FleetSessionItem],
        depth: Int,
        isExpanded: Bool,
        chatCount: Int,
        awaitingApproval: Bool
    ) -> some View {
        let collapsedDot = MacSidebarTrailingDot.forCollapsedProject(
            project,
            sessions: sessions,
            isExpanded: isExpanded,
            awaitingApproval: awaitingApproval
        )

        return sidebarRowButton(
            isSelected: false,
            accessibilityLabel: [
                project.name,
                depth > 0 ? "Worktree" : "Project",
                isExpanded ? "Expanded" : "Collapsed",
                !isExpanded && chatCount > 0 ? "\(chatCount) chats" : nil,
                collapsedDot.accessibilityLabel,
            ].compactMap { $0 }.joined(separator: ", "),
            identifier: "ipadWide.sidebar.project.\(project.name)",
            action: {
                HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                if chatCount == 0 && project.worktrees.isEmpty {
                    onOpenFileBrowser(projectFileBrowserRequest(for: project))
                } else if isExpanded {
                    collapsedProjectIDs.insert(project.id)
                } else {
                    collapsedProjectIDs.remove(project.id)
                }
            }
        ) {
            HStack(spacing: 10) {
                Group {
                    if depth > 0 {
                        IPadWebSidebarIcon(.branch)
                            .foregroundStyle(Color.accentColor)
                    } else {
                        Image(systemName: "folder")
                            .font(.body)
                            .foregroundStyle(Color.accentColor)
                    }
                }
                .frame(width: 22, height: 22)

                Text(project.name)
                    .font(.body)
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                    .truncationMode(.tail)

                Spacer(minLength: 6)

                sidebarDotView(collapsedDot)

                if chatCount > 0 || !project.worktrees.isEmpty {
                    if !isExpanded {
                        Text("\(chatCount)")
                            .font(.subheadline.monospacedDigit())
                            .foregroundStyle(.secondary)
                    }
                    Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(.secondary)
                }
            }
            .padding(.leading, CGFloat(depth) * 14)
        }
        .contextMenu {
            Button {
                onOpenNewSession(.codingSession, project.hostID ?? homeStore.selectedHostID, project.cwd)
            } label: {
                Label("New Session Here…", systemImage: "plus.circle")
            }
            if project.isGitRepo {
                Button {
                    onOpenWorktreeManager(project.hostID ?? homeStore.selectedHostID, project.cwd)
                } label: {
                    Label("Manage Git Worktrees…", systemImage: "arrow.triangle.branch")
                }
            }
            Button {
                onOpenFileBrowser(projectFileBrowserRequest(for: project))
            } label: {
                Label("Browse Workspace Files", systemImage: "folder")
            }
            if let browserID = project.browserID {
                Button {
                    onOpenBrowser(NativeBrowserOpenRequest(
                        browserID: browserID,
                        hostID: project.hostID ?? homeStore.selectedHostID,
                        hostLabel: project.hostLabel ?? homeStore.selectedHostLabel,
                        label: project.name
                    ))
                } label: {
                    Label("Open Shared Browser", systemImage: "globe")
                }
            }
            Button {
                onOpenWebRoute(project.composeHashRoute, .compose)
            } label: {
                Label("New Session in Web View", systemImage: "safari")
            }
            if isMultiWindowSupported {
                Button {
                    onOpenInNewWindow(project.composeHashRoute)
                } label: {
                    Label("Open in New iPad Window", systemImage: "rectangle.badge.plus")
                }
            }
        }
    }

    @ViewBuilder
    private func codingSessionRow(
        _ session: FleetSessionItem,
        showAutoApproveShield: Bool,
        depth: Int
    ) -> some View {
        if let target = session.nativeChatTarget {
            let isSelected = !router.isShowingMissionControl && router.activeSurface.isNative && router.selectedTarget == target
            let dot = MacSidebarTrailingDot.forSession(session)
            let a11yLabel = MacSidebarRowFormatter.codingSessionAccessibilityLabel(
                for: session,
                showAutoApproveShield: showAutoApproveShield,
                dot: dot
            )
            // Coding chat rows omit the chat bubble icon (PA-438) and align under
            // their parent project or worktree title.
            let leadingIndent: CGFloat = depth > 0 ? (22 + 10 + CGFloat(depth - 1) * 14) : 0

            sidebarRowButton(
                isSelected: isSelected,
                accessibilityLabel: a11yLabel,
                identifier: "ipadWide.sidebar.session.\(session.sessionID)",
                action: {
                    HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                    onSelectTarget(target)
                }
            ) {
                HStack(spacing: 8) {
                    Text(session.displayTitle)
                        .font(.body)
                        .foregroundStyle(.primary)
                        .lineLimit(1)
                        .truncationMode(.tail)
                    Spacer(minLength: 6)
                    if session.pinned {
                        quietPinIcon
                    }
                    if showAutoApproveShield {
                        quietAutoApproveShield()
                    }
                    sidebarDotView(dot)
                }
                .padding(.leading, leadingIndent)
            }
            .swipeActions(edge: .leading, allowsFullSwipe: true) {
                Button {
                    HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                    Task { await homeStore.togglePinSession(session, profile: profile) }
                } label: {
                    Label(session.pinned ? "Unpin" : "Pin", systemImage: session.pinned ? "pin.slash" : "pin")
                }
                .tint(.accentColor)
            }
            .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                if session.isLive {
                    Button(role: .destructive) {
                        onRequestStopSession(session)
                    } label: {
                        Label("Stop", systemImage: "stop.circle")
                    }
                }
                Button {
                    onOpenWebRoute(session.hashRoute, .terminal)
                } label: {
                    Label("Terminal", systemImage: "terminal")
                }
                .tint(.indigo)
            }
            .contextMenu {
                Button {
                    onSelectTarget(target)
                } label: {
                    Label("Open Native Chat", systemImage: "bubble.left.and.bubble.right")
                }
                if let onOpenTargetInNewTab {
                    Button {
                        onOpenTargetInNewTab(target)
                    } label: {
                        Label("Open in New Tab", systemImage: "plus.square.on.square")
                    }
                }
                Button {
                    onOpenWebRoute(session.hashRoute, .fullWebView)
                } label: {
                    Label("Open Full Web View", systemImage: "safari")
                }
                if isMultiWindowSupported {
                    Button {
                        onOpenInNewWindow(session.hashRoute)
                    } label: {
                        Label("Open in New iPad Window", systemImage: "rectangle.badge.plus")
                    }
                }
                if let diffReq = session.diffViewerRequest {
                    Button {
                        onOpenDiffViewer(diffReq)
                    } label: {
                        Label("View Diff", systemImage: "doc.text.magnifyingglass")
                    }
                }
                Button {
                    onOpenFileBrowser(FileBrowserOpenRequest(
                        source: .session(
                            sessionID: session.sessionID,
                            hostID: session.hostID,
                            title: session.displayTitle,
                            cwd: session.cwd.isEmpty ? nil : session.cwd,
                            transport: .structured
                        )
                    ))
                } label: {
                    Label("Browse Files", systemImage: "folder")
                }
                Divider()
                Button {
                    Task { await homeStore.togglePinSession(session, profile: profile) }
                } label: {
                    Label(session.pinned ? "Unpin" : "Pin", systemImage: session.pinned ? "pin.slash" : "pin")
                }
                if session.isLive {
                    Button(role: .destructive) {
                        onRequestStopSession(session)
                    } label: {
                        Label("Stop Session…", systemImage: "stop.circle")
                    }
                }
            }
        } else {
            terminalShellRow(
                session,
                showAutoApproveShield: showAutoApproveShield,
                indent: CGFloat(depth) * 14
            )
        }
    }

    @ViewBuilder
    private func projectChatRefRow(_ ref: FleetProjectChatRef, depth: Int) -> some View {
        let dot = MacSidebarTrailingDot.forProjectChat(ref)
        let selectedTarget: FastPathTargetSelection? = ref.nativeChatTarget
            ?? (router.shouldUseNativeTerminal ? ref.nativeTerminalTarget : nil)
        let isSelected = selectedTarget != nil
            && !router.isShowingMissionControl
            && router.activeSurface.isNative
            && router.selectedTarget == selectedTarget
        let a11yLabel = MacSidebarRowFormatter.projectChatAccessibilityLabel(for: ref, dot: dot)
        let leadingIndent: CGFloat = ref.isTerminal
            ? CGFloat(depth) * 14
            : (depth > 0 ? (22 + 10 + CGFloat(depth - 1) * 14) : 0)

        sidebarRowButton(
            isSelected: isSelected,
            accessibilityLabel: a11yLabel,
            identifier: "ipadWide.sidebar.projectChat.\(ref.id)",
            action: {
                HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                if let target = ref.nativeChatTarget {
                    onSelectTarget(target)
                } else if router.shouldUseNativeTerminal, let termTarget = ref.nativeTerminalTarget {
                    onSelectTarget(termTarget)
                } else {
                    onOpenWebRoute(ref.hashRoute, .terminal)
                }
            }
        ) {
            HStack(spacing: 8) {
                if ref.isTerminal {
                    Image(systemName: "terminal")
                        .font(.body)
                        .foregroundStyle(Color.accentColor)
                        .frame(width: 22)
                }
                Text(ref.title)
                    .font(.body)
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                    .truncationMode(.tail)
                Spacer(minLength: 6)
                if ref.pinned {
                    quietPinIcon
                }
                sidebarDotView(dot)
            }
            .padding(.leading, leadingIndent)
        }
        .contextMenu {
            if let target = ref.nativeChatTarget {
                Button {
                    onSelectTarget(target)
                } label: {
                    Label("Open Native Chat", systemImage: "bubble.left.and.bubble.right")
                }
                if let onOpenTargetInNewTab {
                    Button {
                        onOpenTargetInNewTab(target)
                    } label: {
                        Label("Open in New Tab", systemImage: "plus.square.on.square")
                    }
                }
            } else if let termTarget = ref.nativeTerminalTarget {
                Button {
                    onSelectTarget(termTarget)
                } label: {
                    Label("Open Native Terminal", systemImage: "terminal")
                }
                if let onOpenTargetInNewTab {
                    Button {
                        onOpenTargetInNewTab(termTarget)
                    } label: {
                        Label("Open in New Tab", systemImage: "plus.square.on.square")
                    }
                }
            }
            Button {
                onOpenWebRoute(ref.hashRoute, ref.isTerminal ? .terminal : .fullWebView)
            } label: {
                Label("Open Full Web View", systemImage: "safari")
            }
            if isMultiWindowSupported {
                Button {
                    onOpenInNewWindow(ref.hashRoute)
                } label: {
                    Label("Open in New iPad Window", systemImage: "rectangle.badge.plus")
                }
            }
            if let diffReq = selectedTarget?.diffViewerRequest {
                Button {
                    onOpenDiffViewer(diffReq)
                } label: {
                    Label("View Diff", systemImage: "doc.text.magnifyingglass")
                }
            }
        }
    }

    private func moreRow(
        _ title: String,
        depth: Int,
        identifier: String,
        action: @escaping () -> Void
    ) -> some View {
        let leadingIndent: CGFloat = depth > 0 ? (22 + 10 + CGFloat(depth - 1) * 14) : 0
        return sidebarRowButton(
            isSelected: false,
            accessibilityLabel: title,
            identifier: identifier,
            action: {
                HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                action()
            }
        ) {
            Text(title)
                .font(.footnote)
                .foregroundStyle(.secondary)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.leading, leadingIndent)
        }
    }

    private var emptyStateRow: some View {
        VStack(spacing: 8) {
            Image(systemName: homeStore.searchQuery.isEmpty ? "tray" : "magnifyingglass")
                .font(.title3)
                .foregroundStyle(.secondary)
            Text(homeStore.searchQuery.isEmpty ? "Nothing active yet" : "No matching items")
                .font(.subheadline.weight(.medium))
                .foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 28)
        .listRowInsets(EdgeInsets())
        .listRowBackground(Color.clear)
        .listRowSeparator(.hidden)
    }

    private var loadingStateRow: some View {
        HStack(spacing: 8) {
            ProgressView()
            Text("Loading fleet & sessions…")
                .font(.subheadline)
                .foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 28)
        .listRowInsets(EdgeInsets())
        .listRowBackground(Color.clear)
        .listRowSeparator(.hidden)
    }

    // MARK: - Shared Row Chrome & Quiet Indicators

    private func sidebarRowButton<Content: View>(
        isSelected: Bool,
        accessibilityLabel: String,
        identifier: String,
        action: @escaping () -> Void,
        @ViewBuilder content: () -> Content
    ) -> some View {
        Button(action: action) {
            content()
                .padding(.horizontal, 10)
                .frame(minHeight: IPadWideLayoutPolicy.minTapTargetSize)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .fill(isSelected ? selectedRowFill : Color.clear)
                )
                .contentShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        }
        .buttonStyle(.plain)
        .pocketPointerEffect(.highlight, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .padding(.horizontal, 6)
        .listRowInsets(EdgeInsets(top: 1, leading: 0, bottom: 1, trailing: 0))
        .listRowBackground(Color.clear)
        .listRowSeparator(.hidden)
        .accessibilityElement(children: .combine)
        .accessibilityLabel(accessibilityLabel)
        .accessibilityAddTraits(isSelected ? [.isSelected] : [])
        .accessibilityIdentifier(identifier)
    }

    private var quietPinIcon: some View {
        Image(systemName: "pin.fill")
            .font(.caption2)
            .foregroundStyle(.secondary)
            .accessibilityLabel("Pinned")
    }

    private func quietAutoApproveShield(
        accessibilityLabel: String = "Auto-approve enabled"
    ) -> some View {
        Image(systemName: "bolt.shield")
            .font(.caption)
            .foregroundStyle(Color(.systemOrange))
            .accessibilityLabel(accessibilityLabel)
    }

    @ViewBuilder
    private func sidebarDotView(_ dot: MacSidebarTrailingDot) -> some View {
        NativeChatStatusDot(state: dot, size: 8)
    }

    private func projectFileBrowserRequest(for project: FleetProjectItem) -> FileBrowserOpenRequest {
        let activeRef = project.chats.first(where: { $0.isLive && $0.sessionID != nil })
            ?? project.chats.first(where: { $0.sessionID != nil })
        let transport: DiffViewerSessionTransport? = activeRef.map {
            $0.isTerminal ? .terminal : .structured
        }
        return FileBrowserOpenRequest(
            source: .workspace(
                cwd: project.cwd,
                hostID: project.hostID ?? homeStore.selectedHostID,
                name: project.name,
                askAgentSessionID: activeRef?.sessionID,
                askAgentTransport: transport
            )
        )
    }
}
#endif
