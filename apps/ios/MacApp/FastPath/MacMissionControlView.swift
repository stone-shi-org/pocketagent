#if os(macOS)
import AppKit
import Foundation
import PocketAgentCore
import SwiftUI

/// Native macOS 14+ 3-column Agent Mission Control Kanban board (PA-419,
/// mirrors iOS PA-393 `NativeMissionControlView`).
///
/// Organizes coding sessions, PTY terminals, and Pocket Agent chats across
/// standalone servers and Hub fleets into three columns:
/// - **Needs You** (pinned leftmost): inline explicit **Allow / Deny** bound to
///   the exact rendered approval ID (zero timers, never auto-approves, fail-closed
///   on unloaded/truncated/collapsed inputs, HTTP 409 -> Full Web), plus browser
///   help handoffs.
/// - **Running**: active turns with a display-only 1-second elapsed timer and
///   model badge.
/// - **Idle / Recent**: unread finished turns, live idle sessions, and recent chats.
///
/// Strictly memory-only: wiped immediately on App Lock, logout, server switch,
/// or server deletion.
public struct MacMissionControlView: View {
    @ObservedObject var appState: MacAppState
    @ObservedObject var missionStore: NativeMissionControlStore
    @ObservedObject var bridgeController: MacShellWindowBridgeController

    public let profile: ServerProfile
    public let knownHosts: [FleetHostItem]
    public let isPresentedAsSheet: Bool
    public let useNativeTerminal: Bool
    public let onBackToHome: () -> Void
    public let onOpenNativeTarget: (FastPathTargetSelection) -> Void
    public let onOpenWebRoute: (String, WebViewHandoffReason) -> Void
    public let onOpenBrowser: ((NativeBrowserOpenRequest) -> Void)?
    public let onOpenInspector: (MissionControlCard, WorkspaceInspectorTab) -> Void
    public let onOpenNewSession: (NativeSessionLaunchKind, String?) -> Void
    public let onApprovalResolved: (String, String?) -> Void

    /// Keyed by `card.approvalBindingKey` (`"\(card.id)::\(approvalID)"`) so a new
    /// approval on the same card always starts collapsed and requires explicit inspection.
    @State private var expandedApprovalKeys: Set<String> = []
    @State private var cardPendingStop: MissionControlCard?

    public init(
        appState: MacAppState,
        missionStore: NativeMissionControlStore,
        bridgeController: MacShellWindowBridgeController,
        profile: ServerProfile,
        knownHosts: [FleetHostItem] = [],
        isPresentedAsSheet: Bool = false,
        useNativeTerminal: Bool = false,
        onBackToHome: @escaping () -> Void,
        onOpenNativeTarget: @escaping (FastPathTargetSelection) -> Void,
        onOpenWebRoute: @escaping (String, WebViewHandoffReason) -> Void,
        onOpenBrowser: ((NativeBrowserOpenRequest) -> Void)? = nil,
        onOpenInspector: @escaping (MissionControlCard, WorkspaceInspectorTab) -> Void,
        onOpenNewSession: @escaping (NativeSessionLaunchKind, String?) -> Void,
        onApprovalResolved: @escaping (String, String?) -> Void = { _, _ in }
    ) {
        self.appState = appState
        self.missionStore = missionStore
        self.bridgeController = bridgeController
        self.profile = profile
        self.knownHosts = knownHosts
        self.isPresentedAsSheet = isPresentedAsSheet
        self.useNativeTerminal = useNativeTerminal
        self.onBackToHome = onBackToHome
        self.onOpenNativeTarget = onOpenNativeTarget
        self.onOpenWebRoute = onOpenWebRoute
        self.onOpenBrowser = onOpenBrowser
        self.onOpenInspector = onOpenInspector
        self.onOpenNewSession = onOpenNewSession
        self.onApprovalResolved = onApprovalResolved
    }

    private var buckets: MissionControlBuckets {
        missionStore.buckets
    }

    private var effectiveWarnings: [String] {
        MacFastPathPolicy.effectiveMissionControlWarnings(
            storeWarnings: missionStore.partialWarnings,
            hosts: missionStore.hosts,
            isHub: profile.kind == .hub
        )
    }

    private var fullWebAgentsRoute: String {
        FastPathRouteBuilder.agentsHash(
            serverKind: profile.kind,
            hostID: missionStore.selectedHostFilterID
        )
    }

    public var body: some View {
        VStack(spacing: 0) {
            headerBar
            Divider()

            if profile.kind == .hub && !missionStore.hosts.isEmpty {
                hostFilterStrip
                Divider()
            }

            if let error = missionStore.errorMessage, !missionStore.requiresWebLogin {
                errorBanner(error)
                Divider()
            }

            if !effectiveWarnings.isEmpty {
                partialWarningsBanner(effectiveWarnings)
                Divider()
            }

            if appState.isLocked {
                VStack(spacing: 10) {
                    Image(systemName: "lock.fill")
                        .font(.system(size: 32, weight: .semibold))
                        .foregroundStyle(.secondary)
                    Text("Unlock PocketAgent to view Agent Mission Control.")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                threeColumnBoard
            }
        }
        .background(Color(nsColor: .windowBackgroundColor))
        .accessibilityIdentifier("macMissionControl.root")
        .confirmationDialog(
            "\(cardPendingStop?.stopVerb ?? "Stop") \"\(cardPendingStop?.displayTitle ?? "")\"?",
            isPresented: Binding(
                get: { cardPendingStop != nil && !appState.isLocked },
                set: { if !$0 { cardPendingStop = nil } }
            ),
            titleVisibility: .visible
        ) {
            if let card = cardPendingStop {
                Button(card.stopVerb, role: .destructive) {
                    cardPendingStop = nil
                    Task { @MainActor in
                        let stopped = await missionStore.stopCard(
                            cardID: card.id,
                            confirmedByUser: true,
                            profile: profile
                        )
                        if stopped {
                            await appState.refreshAll()
                        }
                    }
                }
            }
            Button("Cancel", role: .cancel) {
                cardPendingStop = nil
            }
        } message: {
            if let card = cardPendingStop {
                if card.kind == .pocketAgent {
                    Text("This interrupts the current Pocket Agent turn. Conversation history stays saved.")
                } else if card.kind == .terminalSession && card.adopted {
                    Text("Detaches PocketAgent from the tmux pane. The underlying tmux session keeps running.")
                } else {
                    Text("The running process will be stopped. Transcript history remains saved.")
                }
            }
        }
        .task(id: "\(profile.id.uuidString):\(profile.urlString)") {
            guard AppLockPolicy.allowsMissionControlPresentation(isLocked: appState.isLocked) else {
                missionStore.clearAll()
                return
            }
            await missionStore.refresh(for: profile, knownHosts: knownHosts)
            // Board status polling only — NEVER triggers or decays any approval decision.
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 5_000_000_000)
                guard !Task.isCancelled, !appState.isLocked else { break }
                await missionStore.refresh(for: profile, knownHosts: knownHosts, silent: true)
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: .pocketAgentMacReloadActiveWindow)) { _ in
            guard (bridgeController.isKeyWindow || isPresentedAsSheet), !appState.isLocked else { return }
            Task { @MainActor in
                await missionStore.refresh(for: profile, knownHosts: knownHosts)
            }
        }
        .onChange(of: appState.isLocked) { _, locked in
            if locked {
                clearTransientState()
                missionStore.clearAll()
            }
        }
        .onChange(of: appState.memoryWipeSequence) { _, _ in
            clearTransientState()
        }
        .onChange(of: appState.authLogoutSequence) { _, _ in
            clearTransientState()
        }
        .onChange(of: missionStore.allCards) { _, cards in
            let activeKeys = Set(cards.compactMap(\.approvalBindingKey))
            expandedApprovalKeys.formIntersection(activeKeys)
        }
        .onDisappear {
            clearTransientState()
        }
    }

    private func clearTransientState() {
        cardPendingStop = nil
        expandedApprovalKeys.removeAll()
    }

    // MARK: - Header, Host Filter & Warning Banners

    private var headerBar: some View {
        HStack(spacing: 10) {
            Button {
                onBackToHome()
            } label: {
                if isPresentedAsSheet {
                    Text("Done")
                } else {
                    Label("Home", systemImage: "chevron.left")
                        .font(.caption.weight(.semibold))
                }
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .accessibilityIdentifier("macMissionControl.backHomeButton")

            HStack(spacing: 6) {
                Image(systemName: "rectangle.split.3x1.fill")
                    .foregroundStyle(Color.accentColor)
                Text("Mission Control")
                    .font(.headline)
                    .lineLimit(1)
            }

            HStack(spacing: 6) {
                summaryChip(count: buckets.needsYou.count, label: "Needs You", color: .orange)
                summaryChip(count: buckets.running.count, label: "Running", color: .accentColor)
                summaryChip(count: buckets.idleRecent.count, label: "Idle", color: .green)
            }

            Spacer(minLength: 8)

            HStack(spacing: 5) {
                Image(systemName: "magnifyingglass")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                TextField("Filter agents, projects, models", text: $missionStore.searchQuery)
                    .textFieldStyle(.plain)
                    .font(.caption)
                    .frame(minWidth: 130, maxWidth: 200)
                if !missionStore.searchQuery.isEmpty {
                    Button {
                        missionStore.searchQuery = ""
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .stroke(Color(nsColor: .separatorColor), lineWidth: 0.75)
            )
            .accessibilityIdentifier("macMissionControl.searchField")

            if isPresentedAsSheet {
                Menu {
                    Button {
                        onOpenNewSession(.codingSession, missionStore.selectedHostFilterID)
                    } label: {
                        Label("New Coding Session…", systemImage: "terminal")
                    }
                    Button {
                        onOpenNewSession(.pocketAgent, missionStore.selectedHostFilterID)
                    } label: {
                        Label("New Pocket Agent Chat…", systemImage: "sparkles")
                    }
                } label: {
                    Label("New", systemImage: "plus")
                        .font(.caption.weight(.semibold))
                }
                .menuStyle(.borderedButton)
                .controlSize(.small)
                .disabled(appState.isLocked)
                .accessibilityIdentifier("macMissionControl.newSessionMenu")
            }

            Button {
                guard !appState.isLocked else { return }
                Task { @MainActor in
                    await missionStore.refresh(for: profile, knownHosts: knownHosts)
                }
            } label: {
                if missionStore.isLoading {
                    ProgressView().controlSize(.mini)
                } else {
                    Image(systemName: "arrow.clockwise")
                }
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .disabled(appState.isLocked || missionStore.isLoading)
            .help("Refresh Mission Control (⌘R)")
            .accessibilityLabel("Refresh Mission Control")
            .accessibilityIdentifier("macMissionControl.refreshButton")

            if isPresentedAsSheet {
                Button {
                    onOpenWebRoute(fullWebAgentsRoute, .fullWebView)
                } label: {
                    Label("Full Web", systemImage: "safari")
                        .font(.caption.weight(.semibold))
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(appState.isLocked)
                .help("Switch to the full web Agents view")
                .accessibilityIdentifier("macMissionControl.fullWebButton")
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 9)
        .background(Color(nsColor: .controlBackgroundColor).opacity(0.6))
    }

    private func summaryChip(count: Int, label: String, color: Color) -> some View {
        HStack(spacing: 4) {
            Circle()
                .fill(color)
                .frame(width: 6, height: 6)
            Text("\(count)")
                .font(.caption2.weight(.bold).monospacedDigit())
            Text(label)
                .font(.caption2)
                .foregroundStyle(.secondary)
                .lineLimit(1)
        }
        .padding(.horizontal, 7)
        .padding(.vertical, 3)
        .background(Color(nsColor: .controlBackgroundColor), in: Capsule())
        .overlay(
            Capsule().stroke(Color(nsColor: .separatorColor), lineWidth: 0.5)
        )
    }

    private var hostFilterStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                hostPillButton(title: "All Hosts", hostID: nil, tag: nil, online: true)
                ForEach(missionStore.hosts.filter(\.enabled)) { host in
                    hostPillButton(
                        title: host.label,
                        hostID: host.id,
                        tag: profile.hostColorTags[host.id],
                        online: host.online
                    )
                }
                Spacer(minLength: 8)
                Toggle("Show Terminals", isOn: $missionStore.includeTerminals)
                    .toggleStyle(.checkbox)
                    .controlSize(.small)
                    .font(.caption)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 6)
        }
        .background(Color(nsColor: .windowBackgroundColor))
        .accessibilityIdentifier("macMissionControl.hostFilterStrip")
    }

    private func hostPillButton(
        title: String,
        hostID: String?,
        tag: HostColorTag?,
        online: Bool
    ) -> some View {
        let isSelected = missionStore.selectedHostFilterID == hostID
        return Button {
            missionStore.selectedHostFilterID = hostID
        } label: {
            HStack(spacing: 5) {
                if let tag {
                    Circle()
                        .fill(tag.swiftUIColor())
                        .frame(width: 6, height: 6)
                } else if hostID != nil {
                    Circle()
                        .fill(online ? Color.green : Color.secondary.opacity(0.45))
                        .frame(width: 6, height: 6)
                }
                Text(online || hostID == nil ? title : "\(title) (Offline)")
                    .font(.caption.weight(isSelected ? .semibold : .regular))
                    .lineLimit(1)
            }
            .foregroundStyle(isSelected ? Color.white : Color.primary)
            .padding(.horizontal, 9)
            .padding(.vertical, 3.5)
            .background(
                isSelected ? Color.accentColor : Color(nsColor: .controlBackgroundColor),
                in: Capsule()
            )
            .overlay(
                Capsule().stroke(isSelected ? Color.clear : Color(nsColor: .separatorColor), lineWidth: 0.75)
            )
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("macMissionControl.hostFilter.\(hostID ?? "all")")
    }

    private func errorBanner(_ message: String) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "exclamationmark.triangle.fill")
                .foregroundStyle(.red)
            Text(message)
                .font(.caption)
                .lineLimit(2)
            Spacer()
            Button("Retry") {
                Task { @MainActor in
                    await missionStore.refresh(for: profile, knownHosts: knownHosts)
                }
            }
            .controlSize(.mini)
            Button("Full Web") {
                onOpenWebRoute(fullWebAgentsRoute, .fullWebView)
            }
            .controlSize(.mini)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 7)
        .background(Color.red.opacity(0.08))
        .accessibilityIdentifier("macMissionControl.errorBanner")
    }

    private func partialWarningsBanner(_ warnings: [String]) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            ForEach(warnings, id: \.self) { warning in
                HStack(alignment: .top, spacing: 6) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.caption2)
                        .foregroundStyle(.orange)
                        .padding(.top, 1)
                    Text(warning)
                        .font(.caption2)
                        .foregroundStyle(.primary)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 14)
        .padding(.vertical, 6)
        .background(Color.orange.opacity(0.10))
        .accessibilityIdentifier("macMissionControl.partialWarningsBanner")
    }

    // MARK: - 3-Column Kanban Board

    private var threeColumnBoard: some View {
        GeometryReader { proxy in
            let needsHorizontalScroll = proxy.size.width < 760
            let boardContent = HStack(alignment: .top, spacing: 12) {
                ForEach(MissionControlColumn.allCases) { column in
                    columnView(column)
                        .frame(
                            minWidth: needsHorizontalScroll ? 250 : 210,
                            maxWidth: .infinity,
                            maxHeight: .infinity
                        )
                        .background(
                            Color(nsColor: .controlBackgroundColor).opacity(column == .needsYou ? 0.65 : 0.45),
                            in: RoundedRectangle(cornerRadius: 12, style: .continuous)
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 12, style: .continuous)
                                .stroke(
                                    column == .needsYou && !buckets.needsYou.isEmpty
                                        ? Color.orange.opacity(0.45)
                                        : Color(nsColor: .separatorColor),
                                    lineWidth: column == .needsYou && !buckets.needsYou.isEmpty ? 1.25 : 0.75
                                )
                        )
                        .accessibilityElement(children: .contain)
                        .accessibilityIdentifier("macMissionControl.column.\(column.rawValue)")
                }
            }
            .padding(12)

            if needsHorizontalScroll {
                ScrollView(.horizontal) {
                    boardContent
                        .frame(minWidth: 786, minHeight: proxy.size.height)
                }
            } else {
                boardContent
                    .frame(width: proxy.size.width, height: proxy.size.height)
            }
        }
    }

    private func columnView(_ column: MissionControlColumn) -> some View {
        let cards = buckets.cards(for: column)
        let accent = columnAccentColor(column)
        return VStack(spacing: 0) {
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Circle()
                        .fill(accent)
                        .frame(width: 8, height: 8)
                    Text(column.title)
                        .font(.subheadline.weight(.bold))
                    Text("\(cards.count)")
                        .font(.caption2.weight(.bold).monospacedDigit())
                        .foregroundStyle(accent)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1.5)
                        .background(accent.opacity(0.14), in: Capsule())
                    Spacer()
                    if column == .needsYou {
                        Image(systemName: "pin.fill")
                            .font(.caption2)
                            .foregroundStyle(.orange)
                            .help("Pinned column — pending approvals require explicit review")
                    }
                }
                Text(column.subtitle)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 9)

            Divider()

            ScrollView {
                LazyVStack(spacing: 9) {
                    if !missionStore.hasLoadedOnce && missionStore.isLoading && cards.isEmpty {
                        HStack(spacing: 6) {
                            ProgressView().controlSize(.mini)
                            Text("Loading…")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                        .padding(.vertical, 28)
                    } else if cards.isEmpty {
                        emptyColumnPlaceholder(column)
                    } else {
                        ForEach(cards) { card in
                            missionCardView(card)
                        }
                    }
                }
                .padding(10)
            }
        }
    }

    private func emptyColumnPlaceholder(_ column: MissionControlColumn) -> some View {
        VStack(spacing: 6) {
            Image(systemName: emptyColumnIcon(column))
                .font(.title3)
                .foregroundStyle(.secondary.opacity(0.7))
            Text(emptyColumnCopy(column))
                .font(.caption)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 30)
        .padding(.horizontal, 10)
        .accessibilityIdentifier("macMissionControl.empty.\(column.rawValue)")
    }

    // MARK: - Kanban Card

    private func missionCardView(_ card: MissionControlCard) -> some View {
        let isBusyAction = missionStore.inFlightCardIDs.contains(card.id)
        let accent = columnAccentColor(card.column)

        return VStack(alignment: .leading, spacing: 8) {
            Button {
                openCard(card)
            } label: {
                VStack(alignment: .leading, spacing: 5) {
                    HStack(alignment: .top, spacing: 7) {
                        Circle()
                            .fill(accent)
                            .frame(width: 7, height: 7)
                            .padding(.top, 5)

                        VStack(alignment: .leading, spacing: 2) {
                            Text(card.displayTitle)
                                .font(.subheadline.weight(.semibold))
                                .lineLimit(2)
                                .multilineTextAlignment(.leading)

                            HStack(spacing: 4) {
                                Text(card.agentDisplayName)
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                                if let proj = card.projectName, !proj.isEmpty, proj != card.agentDisplayName {
                                    Text("· \(proj)")
                                        .font(.caption2)
                                        .foregroundStyle(.secondary)
                                        .lineLimit(1)
                                } else if !card.workspaceLabel.isEmpty && card.workspaceLabel != card.agentDisplayName {
                                    Text("· \(card.workspaceLabel)")
                                        .font(.caption2)
                                        .foregroundStyle(.secondary)
                                        .lineLimit(1)
                                }
                            }
                        }

                        Spacer(minLength: 4)

                        if card.column == .running {
                            // Display-only 1-second elapsed timer (never triggers an approval decision).
                            TimelineView(.periodic(from: .now, by: 1.0)) { context in
                                let elapsed = card.formattedElapsed(now: context.date) ?? "live"
                                HStack(spacing: 3) {
                                    Image(systemName: "timer")
                                        .font(.system(size: 9, weight: .semibold))
                                    Text(elapsed)
                                        .font(.caption2.weight(.semibold).monospacedDigit())
                                }
                                .foregroundStyle(Color.accentColor)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(Color.accentColor.opacity(0.12), in: Capsule())
                                .accessibilityIdentifier("macMissionControl.timer.\(card.itemID)")
                            }
                        } else if let rel = card.formattedRelativeUpdated() {
                            Text(rel)
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                        }
                    }

                    cardMetadataBadges(card)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if card.column == .needsYou {
                approvalControlsSection(card, isBusyAction: isBusyAction)
            }

            // 1-click Open / PTY / Diff / Files + Stop confirmation dialog
            HStack(spacing: 5) {
                if card.kind != .terminalSession {
                    cardActionButton(title: "Open", systemImage: "bubble.left.and.bubble.right", isPrimary: true) {
                        openCard(card)
                    }
                    .accessibilityIdentifier("macMissionControl.open.\(card.itemID)")
                }

                if card.kind == .terminalSession {
                    cardActionButton(title: "PTY", systemImage: "terminal", isPrimary: true) {
                        openCard(card)
                    }
                    .accessibilityIdentifier("macMissionControl.pty.\(card.itemID)")
                } else if card.kind == .codingSession {
                    cardActionButton(title: "PTY", systemImage: "terminal", isPrimary: false) {
                        onOpenInspector(card, .terminal)
                    }
                    .help("Open paired terminal in Workspace Inspector")
                    .accessibilityIdentifier("macMissionControl.pty.\(card.itemID)")
                }

                if card.kind != .pocketAgent, card.diffViewerRequest != nil {
                    cardActionButton(title: "Diff", systemImage: "doc.text.magnifyingglass", isPrimary: false) {
                        onOpenInspector(card, .diff)
                    }
                    .help("Inspect Git diff")
                    .accessibilityIdentifier("macMissionControl.diff.\(card.itemID)")
                }

                if card.diffViewerRequest != nil {
                    cardActionButton(
                        title: "Files",
                        systemImage: card.kind == .pocketAgent ? "doc.richtext" : "folder",
                        isPrimary: false
                    ) {
                        onOpenInspector(card, card.kind == .pocketAgent ? .artifacts : .code)
                    }
                    .help(card.kind == .pocketAgent ? "Inspect artifacts" : "Browse workspace files")
                    .accessibilityIdentifier("macMissionControl.files.\(card.itemID)")
                }

                Spacer(minLength: 2)

                if card.canStop {
                    Button(role: .destructive) {
                        cardPendingStop = card
                    } label: {
                        HStack(spacing: 3) {
                            Image(systemName: "stop.circle")
                                .font(.system(size: 10, weight: .semibold))
                            Text(card.stopVerb)
                                .font(.caption2.weight(.semibold))
                        }
                        .foregroundStyle(.red)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 3.5)
                        .background(Color.red.opacity(0.10), in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(isBusyAction || appState.isLocked)
                    .accessibilityIdentifier("macMissionControl.stop.\(card.itemID)")
                }
            }
        }
        .padding(10)
        .background(Color(nsColor: .textBackgroundColor), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .stroke(
                    card.column == .needsYou ? Color.orange.opacity(0.55) : Color(nsColor: .separatorColor),
                    lineWidth: card.column == .needsYou ? 1.25 : 0.75
                )
        )
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("macMissionControl.card.\(card.itemID)")
    }

    private func cardActionButton(
        title: String,
        systemImage: String,
        isPrimary: Bool,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: 3) {
                Image(systemName: systemImage)
                    .font(.system(size: 9.5, weight: .semibold))
                Text(title)
                    .font(.caption2.weight(.semibold))
                    .lineLimit(1)
            }
            .foregroundStyle(isPrimary ? Color.accentColor : Color.primary)
            .padding(.horizontal, 6.5)
            .padding(.vertical, 3.5)
            .background(
                isPrimary ? Color.accentColor.opacity(0.12) : Color(nsColor: .controlBackgroundColor),
                in: Capsule()
            )
            .overlay(
                Capsule().stroke(
                    isPrimary ? Color.clear : Color(nsColor: .separatorColor),
                    lineWidth: 0.5
                )
            )
        }
        .buttonStyle(.plain)
        .disabled(appState.isLocked)
    }

    private func cardMetadataBadges(_ card: MissionControlCard) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 5) {
                if let badge = HostColorTagResolver.resolveBadge(
                    for: profile,
                    hostID: card.hostID,
                    hostLabel: card.hostLabel
                ) {
                    MacHostColorBadgePill(badge: badge, compact: true)
                } else if let hostLabel = card.hostLabel, !hostLabel.isEmpty {
                    pillTag(hostLabel, tint: .secondary, bg: Color(nsColor: .controlBackgroundColor))
                }

                if let model = card.model, !model.isEmpty {
                    pillTag(model, tint: .primary, bg: Color(nsColor: .controlBackgroundColor), monospaced: true)
                        .accessibilityIdentifier("macMissionControl.model.\(card.itemID)")
                }

                if let branch = card.gitBranch, !branch.isEmpty {
                    pillTag(branch, tint: .green, bg: Color.green.opacity(0.10), monospaced: true)
                }

                if card.kind == .terminalSession {
                    pillTag(card.adopted ? "tmux" : "PTY", tint: .secondary, bg: Color(nsColor: .controlBackgroundColor))
                } else if card.kind == .pocketAgent {
                    pillTag("Pocket Agent", tint: .accentColor, bg: Color.accentColor.opacity(0.10))
                }

                if card.unread && card.column == .idleRecent {
                    pillTag("Unread", tint: .green, bg: Color.green.opacity(0.12))
                }

                if card.skipPermissionsEnabled {
                    pillTag("Auto-approve", tint: .orange, bg: Color.orange.opacity(0.14))
                }
            }
        }
    }

    private func pillTag(_ text: String, tint: Color, bg: Color, monospaced: Bool = false) -> some View {
        Text(text)
            .font(monospaced ? .caption2.monospaced() : .caption2.weight(.medium))
            .foregroundStyle(tint)
            .lineLimit(1)
            .padding(.horizontal, 6)
            .padding(.vertical, 1.5)
            .background(bg, in: Capsule())
    }

    // MARK: - Inline Fail-Closed Approval Controls (Never Auto-Approves)

    @ViewBuilder
    private func approvalControlsSection(_ card: MissionControlCard, isBusyAction: Bool) -> some View {
        if let browserReq = card.browserHelpOpenRequest {
            VStack(alignment: .leading, spacing: 6) {
                Label("Browser help needed", systemImage: "globe.badge.chevron.backward")
                    .font(.caption2.weight(.bold))
                    .foregroundStyle(.orange)
                if let reason = card.pendingBrowserHelpReason, !reason.isEmpty {
                    Text(reason)
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                HStack(spacing: 6) {
                    if let onOpenBrowser {
                        Button {
                            guard AppLockPolicy.allowsNativeBrowserPresentation(isLocked: appState.isLocked) else { return }
                            onOpenBrowser(browserReq)
                        } label: {
                            Label("Take Over Browser", systemImage: "cursorarrow.click.2")
                                .font(.caption2.weight(.semibold))
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(.orange)
                        .controlSize(.mini)
                        .disabled(appState.isLocked)
                        .accessibilityIdentifier("macMissionControl.browserHelp.takeOver.\(card.itemID)")

                        Button {
                            onOpenWebRoute(browserReq.fullWebHashRoute, .fullWebView)
                        } label: {
                            Label("Full Web", systemImage: "safari")
                                .font(.caption2.weight(.medium))
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.mini)
                        .disabled(appState.isLocked)
                        .accessibilityIdentifier("macMissionControl.browserHelp.fullWeb.\(card.itemID)")
                    } else {
                        Button {
                            onOpenWebRoute(browserReq.fullWebHashRoute, .fullWebView)
                        } label: {
                            Label("Open Browser in Full Web", systemImage: "safari")
                                .font(.caption2.weight(.semibold))
                        }
                        .buttonStyle(.borderedProminent)
                        .controlSize(.mini)
                        .disabled(appState.isLocked)
                    }
                }
            }
            .padding(8)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color.orange.opacity(0.10), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
        } else {
            let renderedApprovalID = card.pendingApprovalID
            let bindingKey = card.approvalBindingKey
            let isExpanded = bindingKey.map { expandedApprovalKeys.contains($0) } ?? false
            let needsExpand = card.approvalPreviewNeedsExpansion
            let canAllowNow = card.allowsInlineApproval(isInputExpanded: isExpanded)

            VStack(alignment: .leading, spacing: 6) {
                if let tool = card.approvalToolName, !tool.isEmpty {
                    HStack(spacing: 4) {
                        Image(systemName: "wrench.and.screwdriver.fill")
                            .font(.caption2)
                            .foregroundStyle(.orange)
                        Text(tool)
                            .font(.caption2.weight(.semibold).monospaced())
                    }
                }

                if let preview = card.approvalInputPreview, !preview.isEmpty {
                    VStack(alignment: .leading, spacing: 4) {
                        if !needsExpand {
                            Text(preview)
                                .font(.caption2.monospaced())
                                .fixedSize(horizontal: false, vertical: true)
                                .textSelection(.enabled)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(6)
                                .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 5))
                        } else if isExpanded {
                            ScrollView(.vertical) {
                                Text(preview)
                                    .font(.caption2.monospaced())
                                    .fixedSize(horizontal: false, vertical: true)
                                    .textSelection(.enabled)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                            }
                            .frame(maxHeight: 200)
                            .padding(6)
                            .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 5))
                        } else {
                            Text(preview)
                                .font(.caption2.monospaced())
                                .lineLimit(MissionControlCard.collapsedPreviewMaxLines)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(6)
                                .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 5))
                        }

                        if needsExpand, let bindingKey {
                            Button {
                                if isExpanded {
                                    expandedApprovalKeys.remove(bindingKey)
                                } else {
                                    expandedApprovalKeys.insert(bindingKey)
                                }
                            } label: {
                                Label(
                                    isExpanded ? "Hide full input" : "Show full input (\(card.approvalInputLineCount) lines · \(preview.count) chars)",
                                    systemImage: isExpanded ? "chevron.up" : "chevron.down"
                                )
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(Color.accentColor)
                            }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("macMissionControl.approval.toggleFull.\(card.itemID)")
                        }
                    }
                } else if card.isApprovalPreviewLoaded {
                    Text("No tool arguments")
                        .font(.caption2.monospaced())
                        .foregroundStyle(.secondary)
                }

                if card.hasHiddenOrTruncatedInput {
                    let totalSuffix = card.approvalInputTotalChars.map { " (\($0) chars)" } ?? ""
                    Text("Input exceeds inline preview limit\(totalSuffix) and is truncated — inspect in Full Web before allowing.")
                        .font(.caption2)
                        .foregroundStyle(.orange)
                } else if !card.isApprovalPreviewLoaded && card.canDecideDirectly && !card.approvalHasQuestions {
                    Text("Open chat or Full Web to inspect command before allowing.")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                } else if needsExpand && !isExpanded && card.canDecideDirectly && !card.approvalHasQuestions {
                    Text("Expand and inspect the full input before allowing.")
                        .font(.caption2)
                        .foregroundStyle(.orange)
                }

                HStack(spacing: 6) {
                    if !card.canDecideDirectly || card.approvalHasQuestions || renderedApprovalID == nil {
                        Button("Review in Full Web") {
                            onOpenWebRoute(card.fullWebHashRoute, .fullWebView)
                        }
                        .buttonStyle(.borderedProminent)
                        .controlSize(.mini)
                    } else if let approvalID = renderedApprovalID {
                        if canAllowNow {
                            Button("Allow") {
                                submitApproval(card: card, approvalID: approvalID, allow: true, isExpanded: isExpanded)
                            }
                            .buttonStyle(.borderedProminent)
                            .tint(.green)
                            .controlSize(.mini)
                            .disabled(isBusyAction || appState.isLocked)
                            .accessibilityIdentifier("macMissionControl.approval.allow.\(card.itemID)")
                        } else if needsExpand && !isExpanded && !card.hasHiddenOrTruncatedInput && card.isApprovalPreviewLoaded,
                                  let bindingKey {
                            Button("Inspect Input") {
                                expandedApprovalKeys.insert(bindingKey)
                            }
                            .buttonStyle(.borderedProminent)
                            .controlSize(.mini)
                            .disabled(isBusyAction || appState.isLocked)
                            .accessibilityIdentifier("macMissionControl.approval.inspect.\(card.itemID)")
                        } else {
                            Button("Full Web") {
                                onOpenWebRoute(card.fullWebHashRoute, .fullWebView)
                            }
                            .buttonStyle(.borderedProminent)
                            .controlSize(.mini)
                        }

                        Button("Deny", role: .destructive) {
                            submitApproval(card: card, approvalID: approvalID, allow: false, isExpanded: isExpanded)
                        }
                        .buttonStyle(.bordered)
                        .tint(.red)
                        .controlSize(.mini)
                        .disabled(isBusyAction || appState.isLocked)
                        .accessibilityIdentifier("macMissionControl.approval.deny.\(card.itemID)")
                    }

                    Spacer()

                    if isBusyAction {
                        ProgressView().controlSize(.mini)
                    }
                }
            }
            .padding(8)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color.orange.opacity(0.08), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
        }
    }

    private func submitApproval(
        card: MissionControlCard,
        approvalID: String,
        allow: Bool,
        isExpanded: Bool
    ) {
        guard !appState.isLocked else { return }
        Task { @MainActor in
            let outcome = await missionStore.resolveApproval(
                cardID: card.id,
                expectedApprovalID: approvalID,
                allow: allow,
                explicitUserAction: true,
                isInputExpanded: isExpanded,
                profile: profile
            )
            switch outcome {
            case .resolved(let resolvedID, _), .alreadyResolved(let resolvedID):
                onApprovalResolved(resolvedID, card.hostID)
            case .requiresInApp(let route):
                onOpenWebRoute(route, .fullWebView)
            case .deniedWhileLocked, .requiresExplicitUserAction, .notPending, .staleGeneration, .needsReauth, .failed:
                break
            }
        }
    }

    // MARK: - Helpers

    private func openCard(_ card: MissionControlCard) {
        guard !appState.isLocked else { return }
        if !isPresentedAsSheet, let chatTarget = card.nativeChatTarget {
            onOpenNativeTarget(chatTarget)
        } else if !isPresentedAsSheet, useNativeTerminal, let termTarget = card.nativeTerminalTarget {
            onOpenNativeTarget(termTarget)
        } else {
            onOpenWebRoute(card.fullWebHashRoute, card.kind == .terminalSession ? .terminal : .fullWebView)
        }
    }

    private func columnAccentColor(_ column: MissionControlColumn) -> Color {
        switch column {
        case .needsYou: return .orange
        case .running: return .accentColor
        case .idleRecent: return .green
        }
    }

    private func emptyColumnIcon(_ column: MissionControlColumn) -> String {
        switch column {
        case .needsYou: return "checkmark.shield"
        case .running: return "bolt.circle"
        case .idleRecent: return "tray"
        }
    }

    private func emptyColumnCopy(_ column: MissionControlColumn) -> String {
        switch column {
        case .needsYou: return "No pending approvals right now."
        case .running: return "No agents actively running."
        case .idleRecent: return "No idle or recent agents."
        }
    }
}
#endif
