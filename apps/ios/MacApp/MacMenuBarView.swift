#if os(macOS)
import AppKit
import PocketAgentCore
import SwiftUI

/// Compact label displayed directly in the macOS menu bar (`MenuBarExtra`).
public struct MacMenuBarLabelView: View {
    @ObservedObject var appState: MacAppState

    public init(appState: MacAppState) {
        self.appState = appState
    }

    public var body: some View {
        let status = appState.menuBarStatus
        HStack(spacing: 4) {
            Image(systemName: status.symbolName)
                .symbolRenderingMode(.hierarchical)
            if !status.badgeText.isEmpty {
                Text(status.badgeText)
                    .font(.system(size: 11, weight: .semibold, design: .rounded))
                    .monospacedDigit()
            }
        }
        .accessibilityLabel(status.accessibilityLabel)
    }
}

/// Native macOS `MenuBarExtra` popover displaying live status counts, pending
/// approvals (explicit Allow / Deny click required — NEVER auto-approving),
/// failing CI builds, active agents across Hub hosts, and quick links.
public struct MacMenuBarView: View {
    @ObservedObject var appState: MacAppState
    @Environment(\.openWindow) private var openWindow
    @Environment(\.openSettings) private var openSettings
    @State private var actionFeedback: String?

    public init(appState: MacAppState) {
        self.appState = appState
    }

    public var body: some View {
        let status = appState.menuBarStatus
        Group {
            if appState.isLocked {
                VStack(spacing: 0) {
                    MacLockScreenView(appLock: appState.appLock, compact: true)
                    Divider()
                    menuRow(title: "Quit PocketAgent", systemImage: "power", shortcut: "⌘Q") {
                        NSApp.terminate(nil)
                    }
                    .padding(8)
                }
                .frame(width: 300)
            } else {
                unlockedBody(status: status)
            }
        }
        .onAppear {
            wireWindowOpener()
            if !appState.isLocked {
                Task { @MainActor in
                    await appState.refreshAll()
                }
            }
        }
        .onChange(of: appState.isLocked) { _, locked in
            if locked { actionFeedback = nil }
        }
    }

    private func unlockedBody(status: MacMenuBarStatusModel) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            headerSection(status: status)
            Divider()

            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    summaryPills(status: status)

                    if let feedback = actionFeedback {
                        Text(feedback)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(.quaternary.opacity(0.6), in: RoundedRectangle(cornerRadius: 6))
                    }

                    if appState.meetingRecorder.isRecording || appState.meetingRecorder.isPaused {
                        activeMeetingBanner
                    }

                    if !appState.attentionInboxStore.browserHelps.isEmpty {
                        browserHelpsSection
                    }

                    if !appState.attentionInboxStore.approvals.isEmpty {
                        approvalsSection
                    }

                    if !appState.attentionInboxStore.ciFailures.isEmpty {
                        ciFailuresSection
                    }

                    if !appState.hubHosts.isEmpty {
                        hubHostsSection
                    } else if let profile = appState.serverStore.activeProfile,
                              status.tone == .running || status.tone == .idle {
                        standaloneAgentsRow(profile: profile, status: status)
                    }

                    if appState.pendingCaptureCount > 0 || appState.failedCaptureCount > 0 {
                        offlineCapturesBanner
                    }

                    if let err = appState.attentionInboxStore.errorMessage, !err.isEmpty {
                        Text(err)
                            .font(.caption)
                            .foregroundStyle(.orange)
                    }
                }
                .padding(12)
            }
            .frame(maxHeight: 420)

            Divider()
            quickLinksFooter
        }
        .frame(width: 360)
    }

    private func wireWindowOpener() {
        appState.openWindowAction = { request in
            if let request {
                openWindow(id: WindowLaunchRequest.sceneID, value: request)
            } else {
                openWindow(id: WindowLaunchRequest.sceneID)
            }
        }
    }

    // MARK: - Header

    private func headerSection(status: MacMenuBarStatusModel) -> some View {
        HStack(spacing: 10) {
            Image(systemName: status.symbolName)
                .font(.title3)
                .foregroundStyle(toneColor(status.tone))

            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(appState.serverStore.activeProfile?.name ?? "PocketAgent")
                        .font(.headline)
                        .lineLimit(1)
                    if let profile = appState.serverStore.activeProfile,
                       let tag = profile.colorTag {
                        MacHostColorBadgePill(tag: tag, label: tag.displayName, compact: true)
                    }
                    if let kind = appState.serverStore.activeProfile?.kind, kind != .unknown {
                        Text(kind == .hub ? "Hub" : "Server")
                            .font(.caption2.weight(.medium))
                            .padding(.horizontal, 5)
                            .padding(.vertical, 1)
                            .background(.secondary.opacity(0.15), in: Capsule())
                    }
                }
                Text(status.statusHeadline)
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            Spacer()

            Button {
                Task { @MainActor in
                    await appState.refreshAll()
                }
            } label: {
                if appState.isRefreshing {
                    ProgressView()
                        .controlSize(.small)
                } else {
                    Image(systemName: "arrow.clockwise")
                }
            }
            .buttonStyle(.borderless)
            .help("Refresh status")
            .accessibilityLabel("Refresh status")

            Button {
                NSApp.activate(ignoringOtherApps: true)
                openSettings()
            } label: {
                Image(systemName: "gearshape")
            }
            .buttonStyle(.borderless)
            .help("Preferences (⌘,)")
            .accessibilityLabel("Preferences")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
    }

    // MARK: - Summary Pills

    private func summaryPills(status: MacMenuBarStatusModel) -> some View {
        HStack(spacing: 8) {
            Button {
                wireWindowOpener()
                appState.openMissionControlInWindow()
            } label: {
                statusMetricTile(
                    title: "Agents",
                    value: "\(status.runningAgents)",
                    icon: "bolt.fill",
                    tint: status.runningAgents > 0 ? .blue : .secondary
                )
            }
            .buttonStyle(.plain)
            .disabled(appState.serverStore.activeProfile == nil)

            Button {
                wireWindowOpener()
                appState.openAttentionInboxInWindow(section: .approvals)
            } label: {
                statusMetricTile(
                    title: "Approvals",
                    value: "\(status.pendingApprovals)",
                    icon: "exclamationmark.shield.fill",
                    tint: status.pendingApprovals > 0 ? .red : .secondary
                )
            }
            .buttonStyle(.plain)
            .disabled(appState.serverStore.activeProfile == nil)

            Button {
                wireWindowOpener()
                appState.openAttentionInboxInWindow(section: .ci)
            } label: {
                statusMetricTile(
                    title: "CI",
                    value: status.ciSummaryText ?? "—",
                    icon: status.ciFailedCount > 0 ? "xmark.octagon.fill" : "checkmark.circle",
                    tint: status.ciFailedCount > 0 ? .red : (status.ciStatusKnown ? .green : .secondary)
                )
            }
            .buttonStyle(.plain)
            .disabled(appState.serverStore.activeProfile == nil)
        }
    }

    private func statusMetricTile(title: String, value: String, icon: String, tint: Color) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 4) {
                Image(systemName: icon)
                    .font(.caption2)
                    .foregroundStyle(tint)
                Text(title)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }
            Text(value)
                .font(.caption.weight(.semibold))
                .lineLimit(1)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 8)
        .padding(.vertical, 6)
        .background(.quaternary.opacity(0.45), in: RoundedRectangle(cornerRadius: 8))
    }

    // MARK: - Shared Browser Help Needed

    private var browserHelpsSection: some View {
        VStack(alignment: .leading, spacing: 6) {
            Label("Browser Help Needed", systemImage: "globe.badge.chevron.backward")
                .font(.caption.weight(.semibold))
                .foregroundStyle(.orange)

            ForEach(appState.attentionInboxStore.browserHelps.prefix(4)) { item in
                VStack(alignment: .leading, spacing: 6) {
                    VStack(alignment: .leading, spacing: 2) {
                        HStack(spacing: 6) {
                            Text(item.chatTitle)
                                .font(.subheadline.weight(.medium))
                                .lineLimit(1)
                            if let host = item.hostLabel, !host.isEmpty {
                                Text("· \(host)")
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                            }
                        }
                        Text(item.reason)
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                            .lineLimit(2)
                    }
                    HStack(spacing: 8) {
                        Button("Take Over") {
                            wireWindowOpener()
                            appState.openSharedBrowserInWindow(item.openRequest)
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(.orange)
                        .controlSize(.small)

                        Spacer()

                        Button("Full Web") {
                            wireWindowOpener()
                            appState.openRouteInWindow(item.route, preferNewWindow: false)
                        }
                        .buttonStyle(.borderless)
                        .controlSize(.small)
                    }
                }
                .padding(8)
                .background(.orange.opacity(0.09), in: RoundedRectangle(cornerRadius: 8))
            }
        }
    }

    // MARK: - Pending Approvals (Explicit Click Required — Never Auto-Approves)

    private var approvalsSection: some View {
        VStack(alignment: .leading, spacing: 6) {
            Label("Pending Approvals", systemImage: "exclamationmark.shield.fill")
                .font(.caption.weight(.semibold))
                .foregroundStyle(.red)

            ForEach(appState.attentionInboxStore.approvals) { item in
                let isBusy = appState.attentionInboxStore.inFlightApprovalIDs.contains(item.id)
                VStack(alignment: .leading, spacing: 6) {
                    HStack(alignment: .top, spacing: 6) {
                        Image(systemName: item.agentKind == .pocket ? "sparkles" : "terminal")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .padding(.top, 2)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(item.title)
                                .font(.subheadline.weight(.medium))
                                .lineLimit(2)
                            HStack(spacing: 6) {
                                Text(item.agentKind == .pocket ? "Pocket Agent" : "Coding Agent")
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                                if let host = item.hostLabel, !host.isEmpty {
                                    if let badge = HostColorTagResolver.resolveBadge(
                                        for: appState.serverStore.activeProfile,
                                        hostID: item.hostID,
                                        hostLabel: host
                                    ) {
                                        MacHostColorBadgePill(badge: badge, compact: true)
                                    } else {
                                        Text("· \(host)")
                                            .font(.caption2)
                                            .foregroundStyle(.secondary)
                                    }
                                }
                            }
                        }
                        Spacer()
                    }

                    HStack(spacing: 8) {
                        if item.canSwipeDecide {
                            Button("Allow") {
                                Task { @MainActor in
                                    let outcome = await appState.resolveApproval(
                                        itemID: item.id,
                                        decision: .allow,
                                        explicitUserAction: true
                                    )
                                    actionFeedback = describeApprovalOutcome(outcome)
                                }
                            }
                            .buttonStyle(.borderedProminent)
                            .tint(.green)
                            .controlSize(.small)
                            .disabled(isBusy)

                            Button("Deny") {
                                Task { @MainActor in
                                    let outcome = await appState.resolveApproval(
                                        itemID: item.id,
                                        decision: .deny,
                                        explicitUserAction: true
                                    )
                                    actionFeedback = describeApprovalOutcome(outcome)
                                }
                            }
                            .buttonStyle(.bordered)
                            .tint(.red)
                            .controlSize(.small)
                            .disabled(isBusy)
                        }

                        Spacer()

                        Button("Open") {
                            wireWindowOpener()
                            appState.openRouteInWindow(item.route, preferNewWindow: false)
                        }
                        .buttonStyle(.borderless)
                        .controlSize(.small)
                    }
                }
                .padding(8)
                .background(.red.opacity(0.07), in: RoundedRectangle(cornerRadius: 8))
            }
        }
    }

    // MARK: - Failing CI Builds

    private var ciFailuresSection: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Label("Failing CI Builds", systemImage: "xmark.octagon.fill")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.red)
                Spacer()
                Button("Clear all") {
                    guard !appState.isLocked else { return }
                    Task { @MainActor in
                        _ = await appState.attentionInboxStore.clearAllCIFailures(
                            profile: appState.serverStore.activeProfile
                        )
                    }
                }
                .buttonStyle(.borderless)
                .font(.caption2.weight(.semibold))
                .foregroundStyle(.secondary)
                .disabled(appState.isLocked || appState.attentionInboxStore.isClearingAllCIFailures)
                .help("Mark all failed CI builds as seen")
            }

            ForEach(appState.attentionInboxStore.ciFailures.prefix(5)) { item in
                HStack(spacing: 8) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("\(item.repoName) · \(item.branch)")
                            .font(.subheadline.weight(.medium))
                            .lineLimit(1)
                        Text(item.hostLabel.map { "\($0) · \(item.chatTitle)" } ?? item.chatTitle)
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                    Spacer()

                    Button("Logs") {
                        wireWindowOpener()
                        appState.openCiLogViewerInWindow(MacOpsPolicy.ciLogRequest(from: item))
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .help("Inspect CI build logs")

                    Button("Send") {
                        Task { @MainActor in
                            _ = await appState.sendCIFailureToAgent(itemID: item.id)
                        }
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .help("Send CI failure to agent")

                    Button("Open") {
                        wireWindowOpener()
                        appState.openRouteInWindow(item.chatRoute, preferNewWindow: false)
                    }
                    .buttonStyle(.borderless)
                    .controlSize(.small)

                    Button {
                        guard !appState.isLocked else { return }
                        Task { @MainActor in
                            _ = await appState.attentionInboxStore.dismissCIFailure(
                                itemID: item.id,
                                profile: appState.serverStore.activeProfile
                            )
                        }
                    } label: {
                        Image(systemName: "xmark")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(.secondary)
                    }
                    .buttonStyle(.borderless)
                    .disabled(
                        appState.isLocked
                            || appState.attentionInboxStore.inFlightDismissCIIDs.contains(item.id)
                            || appState.attentionInboxStore.isClearingAllCIFailures
                    )
                    .help("Mark this failed CI build as seen")
                    .accessibilityLabel("Dismiss \(item.repoName)")
                }
                .padding(8)
                .background(.quaternary.opacity(0.45), in: RoundedRectangle(cornerRadius: 8))
            }
        }
    }

    // MARK: - Active Agents across Hub Hosts

    private var hubHostsSection: some View {
        VStack(alignment: .leading, spacing: 6) {
            Label("Hub Hosts", systemImage: "server.rack")
                .font(.caption.weight(.semibold))
                .foregroundStyle(.secondary)

            ForEach(appState.hubHosts) { host in
                Button {
                    wireWindowOpener()
                    appState.openRouteInWindow(host.route, preferNewWindow: false)
                } label: {
                    HStack(spacing: 8) {
                        Circle()
                            .fill(host.isHealthy ? Color.green : Color.orange)
                            .frame(width: 7, height: 7)
                        if let tag = HostColorTagResolver.resolveTag(
                            for: appState.serverStore.activeProfile,
                            hostID: host.id
                        ) {
                            MacHostColorBadgePill(tag: tag, label: host.label, compact: true)
                        } else {
                            Text(host.label)
                                .font(.subheadline)
                                .lineLimit(1)
                        }
                        Spacer()
                        if host.pendingApprovals > 0 {
                            Text("\(host.pendingApprovals) approval")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(.red)
                        }
                        if host.runningAgents > 0 {
                            Text("\(host.runningAgents) running")
                                .font(.caption2)
                                .foregroundStyle(.blue)
                        } else if host.isHealthy {
                            Text("Idle")
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                        } else {
                            Text("Offline")
                                .font(.caption2)
                                .foregroundStyle(.orange)
                        }
                    }
                    .padding(.horizontal, 8)
                    .padding(.vertical, 5)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .background(.quaternary.opacity(0.35), in: RoundedRectangle(cornerRadius: 6))
            }
        }
    }

    private func standaloneAgentsRow(profile: ServerProfile, status: MacMenuBarStatusModel) -> some View {
        Button {
            wireWindowOpener()
            appState.openRouteInWindow("#/agents", preferNewWindow: false)
        } label: {
            HStack {
                Circle()
                    .fill(status.runningAgents > 0 ? Color.blue : Color.green)
                    .frame(width: 7, height: 7)
                Text(profile.name)
                    .font(.subheadline)
                Spacer()
                Text(status.runningAgents > 0 ? "\(status.runningAgents) running" : "Idle")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 6)
            .background(.quaternary.opacity(0.35), in: RoundedRectangle(cornerRadius: 6))
        }
        .buttonStyle(.plain)
    }

    // MARK: - Active Meeting Recording Banner

    private var activeMeetingBanner: some View {
        HStack(spacing: 8) {
            Circle()
                .fill(appState.meetingRecorder.isRecording ? Color.red : Color.orange)
                .frame(width: 8, height: 8)
            VStack(alignment: .leading, spacing: 1) {
                Text(
                    appState.meetingRecorder.isRecording
                        ? "Recording Meeting · \(appState.meetingRecorder.formattedElapsedTotal)"
                        : "Meeting Paused · \(appState.meetingRecorder.formattedElapsedTotal)"
                )
                .font(.caption.weight(.semibold))
                .monospacedDigit()
                if let title = appState.meetingRecorder.activeSession?.title {
                    Text(title)
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
            }
            Spacer()
            Button("Open") {
                wireWindowOpener()
                appState.openMeetingRecorderInWindow()
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
        }
        .padding(8)
        .background(
            (appState.meetingRecorder.isRecording ? Color.red : Color.orange).opacity(0.10),
            in: RoundedRectangle(cornerRadius: 8)
        )
    }

    // MARK: - Pending Offline Captures

    private var offlineCapturesBanner: some View {
        HStack(spacing: 8) {
            Image(systemName: "tray.and.arrow.up")
                .foregroundStyle(.orange)
            VStack(alignment: .leading, spacing: 1) {
                Text("\(appState.pendingCaptureCount + appState.failedCaptureCount) queued offline captures")
                    .font(.caption.weight(.medium))
                if let msg = appState.lastFlushMessage {
                    Text(msg)
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
            }
            Spacer()
            Button("Sync") {
                Task { @MainActor in
                    await appState.flushOfflineCaptures()
                }
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .disabled(appState.isFlushingCaptures)
        }
        .padding(8)
        .background(.orange.opacity(0.1), in: RoundedRectangle(cornerRadius: 8))
    }

    // MARK: - Quick Links Footer

    private var quickLinksFooter: some View {
        VStack(alignment: .leading, spacing: 4) {
            menuRow(title: "Open Main Window", systemImage: "macwindow", shortcut: nil) {
                wireWindowOpener()
                appState.openMainWindow()
            }

            Button {
                wireWindowOpener()
                appState.openAttentionInboxInWindow()
            } label: {
                HStack {
                    Label("Attention Inbox…", systemImage: "tray.full")
                        .font(.subheadline)
                    if appState.attentionInboxStore.totalBadgeCount > 0 {
                        Text("\(appState.attentionInboxStore.totalBadgeCount)")
                            .font(.caption2.weight(.bold).monospacedDigit())
                            .foregroundStyle(.white)
                            .padding(.horizontal, 5)
                            .padding(.vertical, 1)
                            .background(
                                appState.attentionInboxStore.approvals.isEmpty ? Color.accentColor : Color.red,
                                in: Capsule()
                            )
                    }
                    Spacer()
                    Text("⌘⇧I")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 5)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(appState.serverStore.activeProfile == nil)

            menuRow(title: "Mission Control", systemImage: "rectangle.split.3x1", shortcut: "⌘⇧M") {
                wireWindowOpener()
                appState.openMissionControlInWindow()
            }
            .disabled(appState.serverStore.activeProfile == nil)

            menuRow(title: "Notes", systemImage: "book.closed", shortcut: "⌘⇧B") {
                wireWindowOpener()
                appState.openNotesInWindow()
            }
            .disabled(appState.serverStore.activeProfile == nil)

            menuRow(title: "Flashcard Study", systemImage: "rectangle.stack", shortcut: "⌘⇧L") {
                wireWindowOpener()
                appState.openFlashcardStudyInWindow()
            }
            .disabled(appState.serverStore.activeProfile == nil)

            if appState.offlineNotesStore.isEnabled {
                menuRow(title: "Offline Reader…", systemImage: "book.pages", shortcut: nil) {
                    wireWindowOpener()
                    appState.openOfflineReaderInWindow()
                }
                .disabled(appState.serverStore.activeProfile == nil)
            }

            menuRow(title: "Ops Console…", systemImage: "clock.badge.checkmark", shortcut: "⌘⌥O") {
                wireWindowOpener()
                appState.openOpsConsoleInWindow()
            }
            .disabled(appState.serverStore.activeProfile == nil)

            menuRow(title: "Shared Browser…", systemImage: "globe", shortcut: "⌘⌥B") {
                wireWindowOpener()
                appState.openSharedBrowserInWindow()
            }
            .disabled(appState.serverStore.activeProfile == nil)

            menuRow(title: "Voice Mode…", systemImage: "waveform.circle", shortcut: "⌘⇧V") {
                wireWindowOpener()
                appState.openVoiceModeInWindow()
            }
            .disabled(appState.serverStore.activeProfile == nil)

            let pendingMeetings = appState.meetingRecorder.pendingUploadCount(
                forProfileID: appState.serverStore.activeProfileID
            )
            menuRow(
                title: pendingMeetings > 0 ? "Meeting Recorder (\(pendingMeetings) pending)…" : "Meeting Recorder…",
                systemImage: appState.meetingRecorder.isRecording ? "record.circle.fill" : "waveform.badge.mic",
                shortcut: "⌘⌥R"
            ) {
                wireWindowOpener()
                appState.openMeetingRecorderInWindow()
            }
            .disabled(appState.serverStore.activeProfile == nil)

            menuRow(title: "New Session…", systemImage: "plus.circle", shortcut: "⌘⇧N") {
                wireWindowOpener()
                appState.openNewSessionInWindow(kind: .codingSession)
            }
            .disabled(appState.serverStore.activeProfile == nil)

            menuRow(
                title: "Quick Capture",
                systemImage: "square.and.pencil",
                shortcut: appState.hotkeyConfiguration.isEnabled
                    ? appState.hotkeyConfiguration.quickCapture.displayString
                    : nil
            ) {
                wireWindowOpener()
                appState.openQuickCaptureAction?()
            }

            menuRow(
                title: "Command Palette",
                systemImage: "magnifyingglass",
                shortcut: appState.hotkeyConfiguration.isEnabled
                    ? appState.hotkeyConfiguration.commandPalette.displayString
                    : "⌘K"
            ) {
                wireWindowOpener()
                appState.openCommandPaletteAction?()
            }

            if appState.serverStore.profiles.count > 1 {
                Menu {
                    ForEach(appState.serverStore.profiles) { profile in
                        Button {
                            appState.selectServer(id: profile.id)
                        } label: {
                            if profile.id == appState.serverStore.activeProfileID {
                                Label(profile.name, systemImage: "checkmark")
                            } else {
                                Text(profile.name)
                            }
                        }
                    }
                    Divider()
                    Button("Manage Servers…") {
                        NSApp.activate(ignoringOtherApps: true)
                        openSettings()
                    }
                } label: {
                    HStack {
                        Label("Switch Server", systemImage: "arrow.left.arrow.right")
                            .font(.subheadline)
                        Spacer()
                        Image(systemName: "chevron.right")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                    .padding(.horizontal, 8)
                    .padding(.vertical, 5)
                    .contentShape(Rectangle())
                }
                .menuStyle(.borderlessButton)
            } else {
                menuRow(title: "Switch Server…", systemImage: "server.rack", shortcut: "⌘⇧S") {
                    wireWindowOpener()
                    appState.openServerSwitcherInWindow()
                }
            }

            menuRow(
                title: appState.keepAwakeManager.isAssertionActive ? "Keep Display Awake (On)" : "Keep Display Awake",
                systemImage: appState.keepAwakeManager.isAssertionActive ? "sun.max.fill" : "sun.max",
                shortcut: nil
            ) {
                appState.keepAwakeManager.setUserToggle(!appState.keepAwakeManager.isUserToggleEnabled)
            }
            .disabled(!appState.keepAwakeManager.canEnable)

            if appState.floatingMonitor.isFeatureEnabled
                && (appState.floatingMonitor.canShowPanel || appState.floatingMonitor.isPanelVisible) {
                menuRow(
                    title: appState.floatingMonitor.isPanelVisible ? "Hide Floating Mini-Monitor" : "Show Floating Mini-Monitor",
                    systemImage: appState.floatingMonitor.isPanelVisible ? "pip.exit" : "pip.enter",
                    shortcut: nil
                ) {
                    appState.floatingMonitor.togglePanel()
                }
            }

            menuRow(title: "Diagnostics…", systemImage: "stethoscope", shortcut: nil) {
                wireWindowOpener()
                appState.openDiagnosticsInWindow()
            }

            if appState.appLock.isEnabled {
                menuRow(title: "Lock Now", systemImage: "lock.fill", shortcut: "⌃⌘L") {
                    appState.appLock.lockIfEnabled()
                }
            }

            Divider()
                .padding(.vertical, 2)

            menuRow(title: "Quit PocketAgent", systemImage: "power", shortcut: "⌘Q") {
                NSApp.terminate(nil)
            }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 8)
    }

    private func menuRow(
        title: String,
        systemImage: String,
        shortcut: String?,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack {
                Label(title, systemImage: systemImage)
                    .font(.subheadline)
                Spacer()
                if let shortcut {
                    Text(shortcut)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 5)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func toneColor(_ tone: MacMenuBarTone) -> Color {
        switch tone {
        case .approvalNeeded, .ciFailed:
            return .red
        case .running:
            return .blue
        case .degraded, .unauthenticated:
            return .orange
        case .idle:
            return .green
        case .offline, .unconfigured, .locked:
            return .secondary
        }
    }

    private func describeApprovalOutcome(_ outcome: AttentionApprovalActionOutcome) -> String? {
        switch outcome {
        case .resolved(_, let decision):
            return decision == .allow ? "Approved." : "Denied."
        case .alreadyResolved:
            return "Already resolved."
        case .requiresInApp:
            return "Opened session to finish interactive prompt."
        case .needsReauth:
            return "Sign in required."
        case .failed(let message):
            return message
        default:
            return nil
        }
    }
}
#endif
