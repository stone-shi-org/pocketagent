#if canImport(UIKit)
import PocketAgentCore
import SwiftUI

/// Pure SwiftUI 120 Hz Agent Mission Control Kanban board (PA-393).
///
/// Organizes live coding sessions, PTY terminals, and Pocket Agent chats across
/// standalone and Hub hosts into three columns:
/// - **Needs You**: pending tool approvals pinned at top with inline explicit
///   **Allow / Deny** (zero timers, never auto-approves, HTTP 409 -> Full View).
/// - **Running**: active turns with live 1-second elapsed timer & model badge.
/// - **Idle / Recent**: finished unread turns, live idle agents, and recent chats.
///
/// Adaptive layout:
/// - **iPhone** (`.compact`): segmented column tabs + horizontal swipeable `TabView`.
/// - **iPad** (`.regular`, portrait & landscape): full 3-column horizontal Kanban board.
public struct NativeMissionControlView: View {
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass

    @ObservedObject public var missionStore: NativeMissionControlStore
    @ObservedObject public var appLock: AppLockManager

    public let profile: ServerProfile
    public let knownHosts: [FleetHostItem]
    public let useNativeTerminal: Bool
    public let isEmbeddedInWideFrame: Bool
    public let onBackToHome: () -> Void
    public let onOpenNativeTarget: (FastPathTargetSelection) -> Void
    public let onOpenWebRoute: (String, WebViewHandoffReason) -> Void
    public let onOpenDiffViewer: (DiffViewerOpenRequest) -> Void
    public let onOpenBrowser: ((NativeBrowserOpenRequest) -> Void)?
    public let onOpenNewSession: (NativeSessionLaunchKind, String?) -> Void

    @State private var selectedColumn: MissionControlColumn = .needsYou
    @State private var didAutoSelectInitialColumn = false
    /// Keyed by `card.approvalBindingKey` (`"\(card.id)::\(approvalID)"`) so a new
    /// approval on the same card starts collapsed and requires explicit inspection.
    @State private var expandedApprovalKeys: Set<String> = []
    @State private var cardPendingStop: MissionControlCard?

    public init(
        missionStore: NativeMissionControlStore,
        appLock: AppLockManager,
        profile: ServerProfile,
        knownHosts: [FleetHostItem] = [],
        useNativeTerminal: Bool = true,
        isEmbeddedInWideFrame: Bool = false,
        onBackToHome: @escaping () -> Void,
        onOpenNativeTarget: @escaping (FastPathTargetSelection) -> Void,
        onOpenWebRoute: @escaping (String, WebViewHandoffReason) -> Void,
        onOpenDiffViewer: @escaping (DiffViewerOpenRequest) -> Void,
        onOpenBrowser: ((NativeBrowserOpenRequest) -> Void)? = nil,
        onOpenNewSession: @escaping (NativeSessionLaunchKind, String?) -> Void
    ) {
        self.missionStore = missionStore
        self.appLock = appLock
        self.profile = profile
        self.knownHosts = knownHosts
        self.useNativeTerminal = useNativeTerminal
        self.isEmbeddedInWideFrame = isEmbeddedInWideFrame
        self.onBackToHome = onBackToHome
        self.onOpenNativeTarget = onOpenNativeTarget
        self.onOpenWebRoute = onOpenWebRoute
        self.onOpenDiffViewer = onOpenDiffViewer
        self.onOpenBrowser = onOpenBrowser
        self.onOpenNewSession = onOpenNewSession
    }

    private var buckets: MissionControlBuckets {
        missionStore.buckets
    }

    private var fullWebAgentsRoute: String {
        FastPathRouteBuilder.agentsHash(
            serverKind: profile.kind,
            hostID: missionStore.selectedHostFilterID
        )
    }

    public var body: some View {
        Group {
            if isEmbeddedInWideFrame {
                VStack(spacing: 0) {
                    embeddedControlsBar

                    if profile.kind == .hub && !missionStore.hosts.isEmpty {
                        hostFilterStrip
                    }

                    if let error = missionStore.errorMessage, !missionStore.requiresWebLogin {
                        errorBanner(error)
                    }

                    regularThreeColumnBoard
                }
                .background(PocketTheme.elevated)
            } else {
                NavigationStack {
                    VStack(spacing: 0) {
                        if horizontalSizeClass != .compact {
                            headerStrip
                        }

                        if profile.kind == .hub && !missionStore.hosts.isEmpty {
                            hostFilterStrip
                        }

                        if let error = missionStore.errorMessage, !missionStore.requiresWebLogin {
                            errorBanner(error)
                        }

                        if horizontalSizeClass == .compact {
                            compactKanbanView
                        } else {
                            regularThreeColumnBoard
                        }
                    }
                    .background(PocketTheme.elevated)
                    .navigationTitle(horizontalSizeClass == .compact ? "Agents" : "Mission Control")
                    .navigationBarTitleDisplayMode(.inline)
                    .searchable(
                        text: $missionStore.searchQuery,
                        placement: .navigationBarDrawer(displayMode: .automatic),
                        prompt: "Filter agents, projects, models"
                    )
                    .toolbar {
                        ToolbarItem(placement: .topBarLeading) {
                            Button {
                                HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                                onBackToHome()
                            } label: {
                                Label("Home", systemImage: "chevron.left")
                                    .font(.subheadline.weight(.semibold))
                            }
                            .accessibilityIdentifier("missionControl.backHomeButton")
                        }

                        ToolbarItemGroup(placement: .topBarTrailing) {
                            Menu {
                                Button {
                                    onOpenNewSession(.codingSession, missionStore.selectedHostFilterID)
                                } label: {
                                    Label("New Coding Session", systemImage: "terminal")
                                }
                                Button {
                                    onOpenNewSession(.pocketAgent, missionStore.selectedHostFilterID)
                                } label: {
                                    Label("New Pocket Agent Chat", systemImage: "sparkles")
                                }
                            } label: {
                                Image(systemName: "plus.circle.fill")
                                    .foregroundStyle(PocketTheme.accent)
                            }
                            .accessibilityLabel("New Session or Chat")
                            .accessibilityIdentifier("missionControl.newSessionMenu")

                            Button {
                                HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                                Task {
                                    await missionStore.refresh(for: profile, knownHosts: knownHosts)
                                }
                            } label: {
                                Image(systemName: "arrow.clockwise")
                            }
                            .disabled(missionStore.isLoading)
                            .accessibilityLabel("Refresh Mission Control")
                            .accessibilityIdentifier("missionControl.refreshButton")

                            Button {
                                HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                                onOpenWebRoute(fullWebAgentsRoute, .fullWebView)
                            } label: {
                                Text("Full Web")
                                    .font(.caption.weight(.semibold))
                                    .lineLimit(1)
                                    .fixedSize(horizontal: true, vertical: false)
                            }
                            .foregroundStyle(PocketTheme.accent)
                            .accessibilityLabel("Open Full Web Agents View")
                            .accessibilityIdentifier("missionControl.fullWebButton")
                        }
                    }
                }
                .tint(PocketTheme.accent)
                .preferredColorScheme(.light)
            }
        }
        .accessibilityIdentifier("missionControl.root")
        .confirmationDialog(
            "\(cardPendingStop?.stopVerb ?? "Stop") \"\(cardPendingStop?.displayTitle ?? "")\"?",
            isPresented: Binding(
                get: { cardPendingStop != nil && !appLock.isLocked },
                set: { if !$0 { cardPendingStop = nil } }
            ),
            titleVisibility: .visible
        ) {
            if let card = cardPendingStop {
                Button(card.stopVerb, role: .destructive) {
                    cardPendingStop = nil
                    HapticsManager.shared.trigger(.warning, isLocked: appLock.isLocked)
                    Task {
                        _ = await missionStore.stopCard(
                            cardID: card.id,
                            confirmedByUser: true,
                            profile: profile
                        )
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
        .task(id: profile.id) {
            guard AppLockPolicy.allowsMissionControlPresentation(isLocked: appLock.isLocked) else {
                missionStore.clearAll()
                return
            }
            await missionStore.refresh(for: profile, knownHosts: knownHosts)
            if !didAutoSelectInitialColumn {
                selectedColumn = missionStore.buckets.preferredInitialColumn
                didAutoSelectInitialColumn = true
            }
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 5_000_000_000)
                guard !Task.isCancelled, !appLock.isLocked else { break }
                await missionStore.refresh(for: profile, knownHosts: knownHosts, silent: true)
            }
        }
        .onChange(of: appLock.isLocked) { _, locked in
            if locked {
                cardPendingStop = nil
                expandedApprovalKeys.removeAll()
                missionStore.clearAll()
            }
        }
        .onChange(of: missionStore.allCards) { _, cards in
            let activeKeys = Set(cards.compactMap(\.approvalBindingKey))
            expandedApprovalKeys.formIntersection(activeKeys)
        }
        .onDisappear {
            expandedApprovalKeys.removeAll()
        }
    }

    // MARK: - Header & Host Filter Strip

    private var embeddedControlsBar: some View {
        HStack(spacing: 10) {
            HStack(spacing: 6) {
                Image(systemName: "magnifyingglass")
                    .font(.subheadline)
                    .foregroundStyle(PocketTheme.textDim)
                TextField("Filter agents, projects, models", text: $missionStore.searchQuery)
                    .font(.subheadline)
                    .foregroundStyle(PocketTheme.text)
                    .autocorrectionDisabled()
                    .textInputAutocapitalization(.never)
                    .accessibilityIdentifier("missionControl.embeddedSearchField")
                if !missionStore.searchQuery.isEmpty {
                    Button {
                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                        missionStore.searchQuery = ""
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(.subheadline)
                            .foregroundStyle(PocketTheme.textDim)
                            .frame(minWidth: 32, minHeight: 32)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Clear search filter")
                    .accessibilityIdentifier("missionControl.embeddedClearSearchButton")
                }
            }
            .padding(.horizontal, 10)
            .frame(minHeight: 40)
            .background(PocketTheme.elevated, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .stroke(PocketTheme.border, lineWidth: 0.75)
            )
            .frame(maxWidth: 360)

            Spacer(minLength: 8)

            Button {
                HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                Task {
                    await missionStore.refresh(for: profile, knownHosts: knownHosts)
                }
            } label: {
                Group {
                    if missionStore.isLoading {
                        ProgressView()
                            .controlSize(.small)
                    } else {
                        Label("Refresh", systemImage: "arrow.clockwise")
                            .font(.subheadline.weight(.medium))
                    }
                }
                .foregroundStyle(PocketTheme.text)
                .padding(.horizontal, 10)
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(missionStore.isLoading)
            .accessibilityLabel("Refresh Activity")
            .accessibilityIdentifier("missionControl.embeddedRefreshButton")
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 6)
        .background(PocketTheme.background)
        .overlay(alignment: .bottom) {
            Rectangle()
                .fill(PocketTheme.border)
                .frame(height: 0.5)
        }
        .accessibilityIdentifier("missionControl.embeddedControlsBar")
    }

    private var headerStrip: some View {
        HStack(spacing: 10) {
            summaryChip(
                count: buckets.needsYou.count,
                label: "Needs You",
                color: PocketTheme.warn,
                id: "missionControl.summary.needsYou"
            )
            summaryChip(
                count: buckets.running.count,
                label: "Running",
                color: PocketTheme.accent,
                id: "missionControl.summary.running"
            )
            summaryChip(
                count: buckets.idleRecent.count,
                label: "Idle",
                color: PocketTheme.ok,
                id: "missionControl.summary.idle"
            )
            Spacer(minLength: 4)
            if missionStore.isLoading {
                ProgressView()
                    .controlSize(.small)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(PocketTheme.background)
        .overlay(alignment: .bottom) {
            Rectangle()
                .fill(PocketTheme.border)
                .frame(height: 0.5)
        }
    }

    private func summaryChip(count: Int, label: String, color: Color, id: String) -> some View {
        HStack(spacing: 5) {
            Circle()
                .fill(color)
                .frame(width: 7, height: 7)
            Text("\(count)")
                .font(.caption.weight(.bold).monospacedDigit())
                .foregroundStyle(PocketTheme.text)
            Text(label)
                .font(.caption2.weight(.medium))
                .foregroundStyle(PocketTheme.textDim)
                .lineLimit(1)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 4)
        .background(PocketTheme.elevated, in: Capsule())
        .accessibilityIdentifier(id)
    }

    private var hostFilterStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                hostPillButton(title: "All Hosts", hostID: nil, tag: nil)
                ForEach(missionStore.hosts.filter(\.enabled)) { host in
                    hostPillButton(
                        title: host.label,
                        hostID: host.id,
                        tag: profile.hostColorTags[host.id],
                        online: host.online
                    )
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 8)
        }
        .background(PocketTheme.background)
        .overlay(alignment: .bottom) {
            Rectangle()
                .fill(PocketTheme.border)
                .frame(height: 0.5)
        }
        .accessibilityIdentifier("missionControl.hostFilterStrip")
    }

    private func hostPillButton(
        title: String,
        hostID: String?,
        tag: HostColorTag?,
        online: Bool = true
    ) -> some View {
        let isSelected = missionStore.selectedHostFilterID == hostID
        return Button {
            HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
            missionStore.selectedHostFilterID = hostID
        } label: {
            HStack(spacing: 5) {
                if let tag {
                    Circle()
                        .fill(tag.swiftUIColor())
                        .frame(width: 7, height: 7)
                } else if hostID != nil {
                    Circle()
                        .fill(online ? PocketTheme.ok : PocketTheme.borderStrong)
                        .frame(width: 7, height: 7)
                }
                Text(title)
                    .font(.caption.weight(isSelected ? .semibold : .medium))
                    .lineLimit(1)
            }
            .foregroundStyle(isSelected ? .white : PocketTheme.text)
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .background(
                isSelected ? PocketTheme.accent : PocketTheme.elevated,
                in: Capsule()
            )
            .overlay(
                Capsule()
                    .stroke(isSelected ? Color.clear : PocketTheme.border, lineWidth: 0.75)
            )
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("missionControl.hostFilter.\(hostID ?? "all")")
    }

    private func errorBanner(_ message: String) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "exclamationmark.triangle.fill")
                .foregroundStyle(PocketTheme.warn)
            Text(message)
                .font(.caption)
                .foregroundStyle(PocketTheme.text)
                .lineLimit(2)
            Spacer()
            Button("Full Web") {
                onOpenWebRoute(fullWebAgentsRoute, .fullWebView)
            }
            .font(.caption.weight(.semibold))
            .foregroundStyle(PocketTheme.accent)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(PocketTheme.warn.opacity(0.10))
        .accessibilityIdentifier("missionControl.errorBanner")
    }

    // MARK: - Compact iPhone Layout (Segmented + Swipeable Columns)

    private var compactKanbanView: some View {
        VStack(spacing: 0) {
            HStack(spacing: 6) {
                ForEach(MissionControlColumn.allCases) { column in
                    let isSelected = selectedColumn == column
                    let count = buckets.cards(for: column).count
                    Button {
                        HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                        withAnimation(.spring(response: 0.28, dampingFraction: 0.85)) {
                            selectedColumn = column
                        }
                    } label: {
                        HStack(spacing: 5) {
                            Circle()
                                .fill(columnAccentColor(column))
                                .frame(width: 7, height: 7)
                            Text(column.compactTitle)
                                .font(.caption.weight(isSelected ? .bold : .medium))
                                .lineLimit(1)
                            Text("\(count)")
                                .font(.caption2.weight(.bold).monospacedDigit())
                                .padding(.horizontal, 5)
                                .padding(.vertical, 1)
                                .background(
                                    isSelected
                                        ? columnAccentColor(column).opacity(0.18)
                                        : PocketTheme.border.opacity(0.65),
                                    in: Capsule()
                                )
                        }
                        .foregroundStyle(isSelected ? PocketTheme.text : PocketTheme.textDim)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 8)
                        .background(
                            isSelected ? PocketTheme.background : Color.clear,
                            in: RoundedRectangle(cornerRadius: 9, style: .continuous)
                        )
                        .shadow(color: isSelected ? Color.black.opacity(0.06) : .clear, radius: 3, x: 0, y: 1)
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("missionControl.segment.\(column.rawValue)")
                }
            }
            .padding(4)
            .background(PocketTheme.border.opacity(0.45), in: RoundedRectangle(cornerRadius: 11, style: .continuous))
            .padding(.horizontal, 12)
            .padding(.vertical, 8)

            TabView(selection: $selectedColumn) {
                ForEach(MissionControlColumn.allCases) { column in
                    columnScrollBody(column: column, showColumnHeader: false)
                        .tag(column)
                }
            }
            .tabViewStyle(.page(indexDisplayMode: .never))
            .accessibilityIdentifier("missionControl.compactPager")
        }
    }

    // MARK: - Regular iPad Layout (3-Column Horizontal Board)

    private var regularThreeColumnBoard: some View {
        HStack(alignment: .top, spacing: 12) {
            ForEach(MissionControlColumn.allCases) { column in
                columnScrollBody(column: column, showColumnHeader: true)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(
                        PocketTheme.background.opacity(0.55),
                        in: RoundedRectangle(cornerRadius: 14, style: .continuous)
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 14, style: .continuous)
                            .stroke(PocketTheme.border, lineWidth: 1)
                    )
                    .accessibilityElement(children: .contain)
                    .accessibilityIdentifier("missionControl.column.\(column.rawValue)")
            }
        }
        .padding(12)
        .accessibilityIdentifier("missionControl.ipadBoard")
    }

    // MARK: - Column Body & Cards

    private func columnScrollBody(column: MissionControlColumn, showColumnHeader: Bool) -> some View {
        let cards = buckets.cards(for: column)
        return VStack(spacing: 0) {
            if showColumnHeader {
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 7) {
                        Circle()
                            .fill(columnAccentColor(column))
                            .frame(width: 9, height: 9)
                        Text(column.title)
                            .font(.subheadline.weight(.bold))
                            .foregroundStyle(PocketTheme.text)
                        Text("\(cards.count)")
                            .font(.caption.weight(.bold).monospacedDigit())
                            .foregroundStyle(columnAccentColor(column))
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2)
                            .background(columnAccentColor(column).opacity(0.14), in: Capsule())
                        Spacer()
                    }
                    Text(column.subtitle)
                        .font(.caption2)
                        .foregroundStyle(PocketTheme.textDim)
                        .lineLimit(1)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
                .background(PocketTheme.background)
                .overlay(alignment: .bottom) {
                    Rectangle()
                        .fill(PocketTheme.border)
                        .frame(height: 0.5)
                }
            }

            ScrollView {
                LazyVStack(spacing: 10) {
                    if cards.isEmpty {
                        emptyColumnPlaceholder(column)
                    } else {
                        ForEach(cards) { card in
                            missionCardView(card)
                        }
                    }
                }
                .padding(10)
            }
            .refreshable {
                guard !appLock.isLocked else { return }
                HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                await missionStore.refresh(for: profile, knownHosts: knownHosts)
            }
        }
    }

    private func emptyColumnPlaceholder(_ column: MissionControlColumn) -> some View {
        VStack(spacing: 8) {
            Image(systemName: emptyColumnIcon(column))
                .font(.title3)
                .foregroundStyle(PocketTheme.textDim.opacity(0.7))
            Text(emptyColumnCopy(column))
                .font(.caption)
                .foregroundStyle(PocketTheme.textDim)
                .multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 32)
        .padding(.horizontal, 12)
        .accessibilityIdentifier("missionControl.empty.\(column.rawValue)")
    }

    private func missionCardView(_ card: MissionControlCard) -> some View {
        let isBusyAction = missionStore.inFlightCardIDs.contains(card.id)
        let accent = columnAccentColor(card.column)

        return VStack(alignment: .leading, spacing: 8) {
            // Card top row: status dot, title, host color badge, elapsed timer / relative time.
            Button {
                openCard(card)
            } label: {
                VStack(alignment: .leading, spacing: 5) {
                    HStack(alignment: .top, spacing: 8) {
                        Circle()
                            .fill(accent)
                            .frame(width: 8, height: 8)
                            .padding(.top, 5)

                        VStack(alignment: .leading, spacing: 2) {
                            Text(card.displayTitle)
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(PocketTheme.text)
                                .lineLimit(2)
                                .multilineTextAlignment(.leading)

                            HStack(spacing: 4) {
                                Text(card.agentDisplayName)
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(PocketTheme.textDim)
                                    .lineLimit(1)
                                    .fixedSize(horizontal: true, vertical: false)
                                if let proj = card.projectName, !proj.isEmpty, proj != card.agentDisplayName {
                                    Text("· \(proj)")
                                        .font(.caption2)
                                        .foregroundStyle(PocketTheme.textDim)
                                        .lineLimit(1)
                                        .truncationMode(.tail)
                                } else if !card.workspaceLabel.isEmpty && card.workspaceLabel != card.agentDisplayName {
                                    Text("· \(card.workspaceLabel)")
                                        .font(.caption2)
                                        .foregroundStyle(PocketTheme.textDim)
                                        .lineLimit(1)
                                        .truncationMode(.tail)
                                }
                            }
                        }

                        Spacer(minLength: 4)

                        if card.column == .running {
                            TimelineView(.periodic(from: .now, by: 1.0)) { context in
                                let elapsed = card.formattedElapsed(now: context.date) ?? "live"
                                HStack(spacing: 3) {
                                    Image(systemName: "timer")
                                        .font(.system(size: 10, weight: .semibold))
                                    Text(elapsed)
                                        .font(.caption2.weight(.semibold).monospacedDigit())
                                }
                                .foregroundStyle(PocketTheme.accent)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(PocketTheme.accent.opacity(0.12), in: Capsule())
                                .accessibilityIdentifier("missionControl.timer.\(card.itemID)")
                            }
                        } else if let rel = card.formattedRelativeUpdated() {
                            Text(rel)
                                .font(.caption2)
                                .foregroundStyle(PocketTheme.textDim)
                        }
                    }

                    // Metadata badges: Host color tag, Model badge, Git branch, Kind, Auto-approve warning.
                    cardMetadataBadges(card)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            // Needs You: inline bounded approval details & explicit Allow / Deny controls.
            if card.column == .needsYou {
                approvalControlsSection(card, isBusyAction: isBusyAction)
            }

            // Action footer: Open, View Diff/Artifacts, Stop (with confirm dialog).
            HStack(spacing: 6) {
                Button {
                    openCard(card)
                } label: {
                    HStack(spacing: 3) {
                        Image(systemName: card.kind == .terminalSession ? "terminal" : "bubble.left.and.bubble.right")
                            .font(.system(size: 10, weight: .semibold))
                        Text(card.kind == .terminalSession ? "PTY" : "Open")
                            .font(.caption2.weight(.semibold))
                            .lineLimit(1)
                            .fixedSize(horizontal: true, vertical: false)
                    }
                    .foregroundStyle(PocketTheme.accent)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 5)
                    .background(PocketTheme.accent.opacity(0.10), in: Capsule())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(card.kind == .terminalSession ? "Open Terminal" : "Open Chat")
                .accessibilityIdentifier("missionControl.open.\(card.itemID)")

                if let diffReq = card.diffViewerRequest {
                    Button {
                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                        onOpenDiffViewer(diffReq)
                    } label: {
                        HStack(spacing: 3) {
                            Image(systemName: card.kind == .pocketAgent ? "doc.richtext" : "doc.text.magnifyingglass")
                                .font(.system(size: 10, weight: .semibold))
                            Text(card.kind == .pocketAgent ? "Files" : "Diff")
                                .font(.caption2.weight(.semibold))
                                .lineLimit(1)
                                .fixedSize(horizontal: true, vertical: false)
                        }
                        .foregroundStyle(PocketTheme.text)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 5)
                        .background(PocketTheme.elevated, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(card.kind == .pocketAgent ? "View Artifacts" : "View Diff")
                    .accessibilityIdentifier("missionControl.diff.\(card.itemID)")
                }

                Spacer(minLength: 2)

                if card.canStop {
                    Button(role: .destructive) {
                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                        cardPendingStop = card
                    } label: {
                        HStack(spacing: 3) {
                            Image(systemName: "stop.circle")
                                .font(.system(size: 10, weight: .semibold))
                            Text(card.stopVerb)
                                .font(.caption2.weight(.semibold))
                                .lineLimit(1)
                                .fixedSize(horizontal: true, vertical: false)
                        }
                        .foregroundStyle(PocketTheme.danger)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 5)
                        .background(PocketTheme.danger.opacity(0.10), in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(isBusyAction || appLock.isLocked)
                    .accessibilityIdentifier("missionControl.stop.\(card.itemID)")
                }
            }
        }
        .padding(11)
        .background(PocketTheme.background, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .stroke(
                    card.column == .needsYou ? PocketTheme.warn.opacity(0.55) : PocketTheme.border,
                    lineWidth: card.column == .needsYou ? 1.25 : 1
                )
        )
        .shadow(color: Color.black.opacity(0.04), radius: 4, x: 0, y: 1)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("missionControl.card.\(card.itemID)")
    }

    private func cardMetadataBadges(_ card: MissionControlCard) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 5) {
                if let badge = HostColorTagResolver.resolveBadge(
                    for: profile,
                    hostID: card.hostID,
                    hostLabel: card.hostLabel
                ) {
                    HostColorBadgePill(badge: badge, compact: true)
                } else if let hostLabel = card.hostLabel, !hostLabel.isEmpty {
                    pillTag(hostLabel, tint: PocketTheme.textDim, bg: PocketTheme.elevated)
                }

                if let model = card.model, !model.isEmpty {
                    pillTag(model, tint: PocketTheme.text, bg: PocketTheme.elevated, monospaced: true)
                        .accessibilityIdentifier("missionControl.model.\(card.itemID)")
                }

                if let branch = card.gitBranch, !branch.isEmpty {
                    pillTag(branch, tint: PocketTheme.ok, bg: PocketTheme.ok.opacity(0.10), monospaced: true)
                }

                if card.kind == .terminalSession {
                    pillTag(card.adopted ? "tmux" : "PTY", tint: PocketTheme.textDim, bg: PocketTheme.elevated)
                } else if card.kind == .pocketAgent {
                    pillTag("Pocket Agent", tint: PocketTheme.accent, bg: PocketTheme.accent.opacity(0.10))
                }

                if card.unread && card.column == .idleRecent {
                    pillTag("Unread", tint: PocketTheme.ok, bg: PocketTheme.ok.opacity(0.12))
                }

                if card.skipPermissionsEnabled {
                    pillTag("Auto-approve", tint: PocketTheme.warn, bg: PocketTheme.warn.opacity(0.14))
                }
            }
        }
    }

    private func pillTag(
        _ text: String,
        tint: Color,
        bg: Color,
        monospaced: Bool = false
    ) -> some View {
        Text(text)
            .font(monospaced ? .caption2.monospaced() : .caption2.weight(.medium))
            .foregroundStyle(tint)
            .lineLimit(1)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(bg, in: Capsule())
    }

    @ViewBuilder
    private func approvalControlsSection(_ card: MissionControlCard, isBusyAction: Bool) -> some View {
        if let browserReq = card.browserHelpOpenRequest {
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 5) {
                    Image(systemName: "globe.badge.chevron.backward")
                        .font(.caption2)
                        .foregroundStyle(PocketTheme.warn)
                    Text("Browser help needed")
                        .font(.caption2.weight(.bold))
                        .foregroundStyle(PocketTheme.text)
                }
                if let reason = card.pendingBrowserHelpReason, !reason.isEmpty {
                    Text(reason)
                        .font(.caption2)
                        .foregroundStyle(PocketTheme.textDim)
                        .fixedSize(horizontal: false, vertical: true)
                }
                HStack(spacing: 8) {
                    if let onOpenBrowser {
                        Button {
                            guard AppLockPolicy.allowsNativeBrowserPresentation(isLocked: appLock.isLocked) else { return }
                            HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                            onOpenBrowser(browserReq)
                        } label: {
                            Label("Take Over Browser", systemImage: "hand.tap.fill")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(.white)
                                .padding(.horizontal, 11)
                                .padding(.vertical, 6)
                                .background(PocketTheme.accent, in: Capsule())
                        }
                        .buttonStyle(.plain)
                        .disabled(appLock.isLocked)
                        .accessibilityIdentifier("missionControl.browserHelp.takeOver.\(card.itemID)")
                    }
                    Button {
                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                        onOpenWebRoute(browserReq.fullWebHashRoute, .fullWebView)
                    } label: {
                        Label("Full Web View", systemImage: "safari")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(PocketTheme.accent)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .background(PocketTheme.elevated, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(appLock.isLocked)
                    .accessibilityIdentifier("missionControl.browserHelp.fullWeb.\(card.itemID)")
                }
            }
            .padding(8)
            .background(PocketTheme.warn.opacity(0.10), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .accessibilityIdentifier("missionControl.browserHelp.card.\(card.itemID)")
        } else {
        let renderedApprovalID = card.pendingApprovalID
        let bindingKey = card.approvalBindingKey
        let isExpanded = bindingKey.map { expandedApprovalKeys.contains($0) } ?? false
        let needsExpand = card.approvalPreviewNeedsExpansion
        let canAllowNow = card.allowsInlineApproval(isInputExpanded: isExpanded)

        VStack(alignment: .leading, spacing: 6) {
            if let tool = card.approvalToolName, !tool.isEmpty {
                HStack(spacing: 5) {
                    Image(systemName: "wrench.and.screwdriver.fill")
                        .font(.caption2)
                        .foregroundStyle(PocketTheme.warn)
                    Text(tool)
                        .font(.caption2.weight(.semibold).monospaced())
                        .foregroundStyle(PocketTheme.text)
                }
            }

            if let preview = card.approvalInputPreview, !preview.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    if !needsExpand {
                        // Short input: render in full with NO line limit so every character is visible.
                        Text(preview)
                            .font(.caption2.monospaced())
                            .foregroundStyle(PocketTheme.text)
                            .fixedSize(horizontal: false, vertical: true)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(6)
                            .background(PocketTheme.elevated, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                    } else if isExpanded {
                        // Expanded long/multi-line input: render the COMPLETE unclipped text inside a
                        // scrollable viewport (NO line limit) so lines past line 12 are fully inspectable.
                        ScrollView(.vertical, showsIndicators: true) {
                            Text(preview)
                                .font(.caption2.monospaced())
                                .foregroundStyle(PocketTheme.text)
                                .fixedSize(horizontal: false, vertical: true)
                                .textSelection(.enabled)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                        .frame(maxHeight: 220)
                        .padding(6)
                        .background(PocketTheme.elevated, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                        .accessibilityIdentifier("missionControl.approval.fullInputScroll.\(card.itemID)")
                    } else {
                        // Collapsed teaser only — inline Allow stays strictly disabled until expanded.
                        Text(preview)
                            .font(.caption2.monospaced())
                            .foregroundStyle(PocketTheme.text)
                            .lineLimit(MissionControlCard.collapsedPreviewMaxLines)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(6)
                            .background(PocketTheme.elevated, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                    }

                    if needsExpand, let bindingKey {
                        Button {
                            HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                            if isExpanded {
                                expandedApprovalKeys.remove(bindingKey)
                            } else {
                                expandedApprovalKeys.insert(bindingKey)
                            }
                        } label: {
                            HStack(spacing: 4) {
                                Image(systemName: isExpanded ? "chevron.up" : "chevron.down")
                                    .font(.caption2.weight(.semibold))
                                Text(isExpanded ? "Hide full input" : "Show full input (\(card.approvalInputLineCount) lines · \(preview.count) chars)")
                                    .font(.caption2.weight(.semibold))
                            }
                            .foregroundStyle(PocketTheme.accent)
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("missionControl.approval.toggleFull.\(card.itemID)")
                    }
                }
            } else if card.isApprovalPreviewLoaded {
                Text("No tool arguments")
                    .font(.caption2.monospaced())
                    .foregroundStyle(PocketTheme.textDim)
            }

            if card.hasHiddenOrTruncatedInput {
                let totalSuffix = card.approvalInputTotalChars.map { " (\($0) chars)" } ?? ""
                Text("Input exceeds inline preview limit\(totalSuffix) and is truncated — inspect in Full View before allowing.")
                    .font(.caption2)
                    .foregroundStyle(PocketTheme.warn)
            } else if !card.isApprovalPreviewLoaded && card.canDecideDirectly && !card.approvalHasQuestions {
                Text("Open chat or Full View to inspect command before allowing.")
                    .font(.caption2)
                    .foregroundStyle(PocketTheme.textDim)
            } else if needsExpand && !isExpanded && card.canDecideDirectly && !card.approvalHasQuestions {
                Text("Expand and inspect the full input before allowing.")
                    .font(.caption2)
                    .foregroundStyle(PocketTheme.warn)
            }

            // Explicit human Allow / Deny buttons — bound to `renderedApprovalID`,
            // zero timers, never auto-approves, never offers Allow for unseen input.
            HStack(spacing: 8) {
                if !card.canDecideDirectly || card.approvalHasQuestions || renderedApprovalID == nil {
                    Button {
                        onOpenWebRoute(card.fullWebHashRoute, .fullWebView)
                    } label: {
                        Label("Review in Full View", systemImage: "arrow.up.right.square")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.white)
                            .padding(.horizontal, 11)
                            .padding(.vertical, 6)
                            .background(PocketTheme.accent, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("missionControl.approval.fullView.\(card.itemID)")
                } else if let approvalID = renderedApprovalID {
                    if canAllowNow {
                        Button {
                            HapticsManager.shared.trigger(.success, isLocked: appLock.isLocked)
                            Task {
                                let outcome = await missionStore.resolveApproval(
                                    cardID: card.id,
                                    expectedApprovalID: approvalID,
                                    allow: true,
                                    explicitUserAction: true,
                                    isInputExpanded: isExpanded,
                                    profile: profile
                                )
                                if case .requiresInApp(let route) = outcome {
                                    onOpenWebRoute(route, .fullWebView)
                                }
                            }
                        } label: {
                            HStack(spacing: 4) {
                                Image(systemName: "checkmark")
                                    .font(.caption2.weight(.bold))
                                Text("Allow")
                                    .font(.caption.weight(.semibold))
                                    .lineLimit(1)
                                    .fixedSize(horizontal: true, vertical: false)
                            }
                            .foregroundStyle(.white)
                            .padding(.horizontal, 11)
                            .padding(.vertical, 6)
                            .background(PocketTheme.ok, in: Capsule())
                        }
                        .buttonStyle(.plain)
                        .disabled(isBusyAction || appLock.isLocked)
                        .accessibilityIdentifier("missionControl.approval.allow.\(card.itemID)")
                    } else if needsExpand && !isExpanded && !card.hasHiddenOrTruncatedInput && card.isApprovalPreviewLoaded,
                              let bindingKey {
                        Button {
                            HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                            expandedApprovalKeys.insert(bindingKey)
                        } label: {
                            HStack(spacing: 4) {
                                Image(systemName: "doc.text.magnifyingglass")
                                    .font(.caption2.weight(.semibold))
                                Text("Inspect Input")
                                    .font(.caption.weight(.semibold))
                                    .lineLimit(1)
                                    .fixedSize(horizontal: true, vertical: false)
                            }
                            .foregroundStyle(.white)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .background(PocketTheme.accent, in: Capsule())
                        }
                        .buttonStyle(.plain)
                        .disabled(isBusyAction || appLock.isLocked)
                        .accessibilityIdentifier("missionControl.approval.inspect.\(card.itemID)")
                    } else {
                        Button {
                            onOpenWebRoute(card.fullWebHashRoute, .fullWebView)
                        } label: {
                            HStack(spacing: 4) {
                                Image(systemName: "arrow.up.right.square")
                                    .font(.caption2.weight(.semibold))
                                Text("Full View")
                                    .font(.caption.weight(.semibold))
                                    .lineLimit(1)
                                    .fixedSize(horizontal: true, vertical: false)
                            }
                            .foregroundStyle(.white)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .background(PocketTheme.accent, in: Capsule())
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("missionControl.approval.fullView.\(card.itemID)")
                    }

                    Button(role: .destructive) {
                        HapticsManager.shared.trigger(.warning, isLocked: appLock.isLocked)
                        Task {
                            let outcome = await missionStore.resolveApproval(
                                cardID: card.id,
                                expectedApprovalID: approvalID,
                                allow: false,
                                explicitUserAction: true,
                                isInputExpanded: isExpanded,
                                profile: profile
                            )
                            if case .requiresInApp(let route) = outcome {
                                onOpenWebRoute(route, .fullWebView)
                            }
                        }
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "xmark")
                                .font(.caption2.weight(.bold))
                            Text("Deny")
                                .font(.caption.weight(.semibold))
                                .lineLimit(1)
                                .fixedSize(horizontal: true, vertical: false)
                        }
                        .foregroundStyle(PocketTheme.danger)
                        .padding(.horizontal, 11)
                        .padding(.vertical, 6)
                        .background(PocketTheme.danger.opacity(0.14), in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(isBusyAction || appLock.isLocked)
                    .accessibilityIdentifier("missionControl.approval.deny.\(card.itemID)")
                }

                Spacer(minLength: 4)

                if isBusyAction {
                    ProgressView().controlSize(.small)
                }
            }
        }
        .padding(8)
        .background(PocketTheme.warn.opacity(0.08), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        }
    }

    // MARK: - Helpers

    private func openCard(_ card: MissionControlCard) {
        HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
        if let chatTarget = card.nativeChatTarget {
            onOpenNativeTarget(chatTarget)
        } else if useNativeTerminal, let termTarget = card.nativeTerminalTarget {
            onOpenNativeTarget(termTarget)
        } else {
            onOpenWebRoute(card.fullWebHashRoute, card.kind == .terminalSession ? .terminal : .fullWebView)
        }
    }

    private func columnAccentColor(_ column: MissionControlColumn) -> Color {
        switch column {
        case .needsYou: return PocketTheme.warn
        case .running: return PocketTheme.accent
        case .idleRecent: return PocketTheme.ok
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
