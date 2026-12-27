#if canImport(UIKit)
import PocketAgentCore
import SwiftUI

public enum NativeFleetAdminTab: String, CaseIterable, Identifiable, Sendable {
    case hosts
    case agentCLIs
    case providersMCP

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .hosts: return "Hosts"
        case .agentCLIs: return "Agent CLIs"
        case .providersMCP: return "Providers & MCP"
        }
    }
}

/// Native SwiftUI Fleet Admin Console (PA-403).
///
/// Manages PocketAgent Hub and standalone hosts directly from iPhone or iPad:
/// 1. **Hosts & Drain/Restart** — online status, protocol compatibility vs version
///    drift badges, active sessions count, drain blockers, per-host `HostColorTag`
///    safety badge, and 2-step destructive confirmation for `POST /api/admin/restart`
///    (`{ force }` ONLY).
/// 2. **Closed-Enum Agent CLI Updater** — installed vs available versions for
///    closed-enum CLIs (`claude`, `codex`, `opencode`, `agy`, `pi`) with
///    live SSE progress streaming. Never sends raw executables or argv.
/// 3. **Zero-Secret Providers & MCP Health Inspector** — read-only view of LLM
///    providers, custom Claude profiles, default models, and outbound MCP health.
/// 4. **PA-224 Device Approval** — 1-tap toolbar access to `NativeDeviceApprovalView`.
///
/// Strictly memory-only; refuses access and wipes immediately while App Lock is
/// active, on logout, or on server switch.
public struct NativeFleetAdminView: View {
    @ObservedObject public var adminStore: NativeFleetAdminStore
    @ObservedObject public var appLock: AppLockManager
    public let profile: ServerProfile?
    public let initialHostID: String?
    public let initialTab: NativeFleetAdminTab
    public let onOpenDeviceApproval: () -> Void
    public let onDismiss: () -> Void

    @State private var activeTab: NativeFleetAdminTab
    @State private var restartStep1Target: RestartTargetContext?
    @State private var restartStep2Target: RestartTargetContext?

    private struct RestartTargetContext: Identifiable, Equatable {
        let id = UUID()
        let hostID: String?
        let hostLabel: String
        let colorBadge: HostColorBadgeInfo?
        let runningSessions: Int?
        let blockers: [FleetDrainBlockerDTO]
        let force: Bool
    }

    public init(
        adminStore: NativeFleetAdminStore,
        appLock: AppLockManager,
        profile: ServerProfile?,
        initialHostID: String? = nil,
        initialTab: NativeFleetAdminTab = .hosts,
        onOpenDeviceApproval: @escaping () -> Void,
        onDismiss: @escaping () -> Void
    ) {
        self.adminStore = adminStore
        self.appLock = appLock
        self.profile = profile
        self.initialHostID = initialHostID
        self.initialTab = initialTab
        self.onOpenDeviceApproval = onOpenDeviceApproval
        self.onDismiss = onDismiss
        _activeTab = State(initialValue: initialTab)
    }

    private var enabledHubHosts: [FleetAdminHostSummary] {
        adminStore.hosts.filter { $0.enabled && $0.hubHostID != nil }
    }

    public var body: some View {
        NavigationStack {
            Group {
                if appLock.isLocked || !AppLockPolicy.allowsFleetAdminPresentation(isLocked: appLock.isLocked) {
                    lockedPlaceholder
                } else {
                    VStack(spacing: 0) {
                        tabStripBar
                        tabContent
                    }
                }
            }
            .background(PocketTheme.elevated.ignoresSafeArea())
            .navigationTitle("Fleet Admin")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button {
                        guard !appLock.isLocked else { return }
                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                        Task { await refreshActiveTab() }
                    } label: {
                        if isAnyLoading {
                            ProgressView().controlSize(.small)
                        } else {
                            Image(systemName: "arrow.clockwise")
                        }
                    }
                    .disabled(appLock.isLocked || isAnyLoading || profile == nil)
                    .accessibilityLabel("Refresh Fleet Admin")
                    .accessibilityIdentifier("fleetAdmin.refreshButton")
                }

                ToolbarItemGroup(placement: .topBarTrailing) {
                    Button {
                        guard AppLockPolicy.allowsDeviceApprovalPresentation(isLocked: appLock.isLocked) else { return }
                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                        onOpenDeviceApproval()
                    } label: {
                        Image(systemName: "person.badge.key")
                    }
                    .disabled(appLock.isLocked || profile == nil)
                    .accessibilityLabel("Approve Device (PA-224)")
                    .accessibilityIdentifier("fleetAdmin.approveDeviceButton")

                    Button("Done") {
                        adminStore.clearAll()
                        onDismiss()
                    }
                    .fontWeight(.semibold)
                    .accessibilityIdentifier("fleetAdmin.doneButton")
                }
            }
        }
        .preferredColorScheme(.light)
        .accessibilityIdentifier("fleetAdmin.sheet")
        .task(id: profile?.id) {
            guard !appLock.isLocked else { return }
            await adminStore.refreshHosts(profile: profile, preferredHostID: initialHostID)
            if activeTab == .agentCLIs {
                await adminStore.refreshAgentCLIs(profile: profile, hostID: adminStore.selectedHostID)
            } else if activeTab == .providersMCP {
                await adminStore.refreshProvidersAndMCP(profile: profile, hostID: adminStore.selectedHostID)
            }
        }
        .onChange(of: activeTab) { _, newTab in
            guard !appLock.isLocked else { return }
            Task {
                switch newTab {
                case .hosts:
                    if adminStore.hosts.isEmpty {
                        await adminStore.refreshHosts(profile: profile, preferredHostID: initialHostID)
                    }
                case .agentCLIs:
                    if adminStore.cliStatuses.isEmpty {
                        await adminStore.refreshAgentCLIs(profile: profile, hostID: adminStore.selectedHostID)
                    }
                case .providersMCP:
                    if adminStore.providersHealth == nil {
                        await adminStore.refreshProvidersAndMCP(profile: profile, hostID: adminStore.selectedHostID)
                    }
                }
            }
        }
        .onChange(of: appLock.isLocked) { _, locked in
            if locked {
                adminStore.setLocked(true)
                restartStep1Target = nil
                restartStep2Target = nil
                onDismiss()
            }
        }
        // Step 1 of 2-step destructive host restart confirmation
        .sheet(item: $restartStep1Target) { target in
            restartStep1Sheet(target)
                .presentationDetents([.medium])
                .presentationDragIndicator(.visible)
        }
        // Step 2 of 2-step destructive host restart confirmation
        .confirmationDialog(
            restartStep2Title,
            isPresented: Binding(
                get: { restartStep2Target != nil && !appLock.isLocked },
                set: { if !$0 { restartStep2Target = nil } }
            ),
            titleVisibility: .visible
        ) {
            if let target = restartStep2Target {
                Button(
                    target.force
                        ? "Interrupt Work & Restart \(target.hostLabel)"
                        : "Drain & Restart \(target.hostLabel)",
                    role: .destructive
                ) {
                    restartStep2Target = nil
                    Task {
                        let outcome = await adminStore.requestHostRestart(
                            profile: profile,
                            hostID: target.hostID,
                            targetHostName: target.hostLabel,
                            force: target.force,
                            step1WarningReviewed: true,
                            step2DestructiveConfirmed: true
                        )
                        HapticsManager.shared.trigger(
                            outcome != nil ? .success : .error,
                            isLocked: appLock.isLocked
                        )
                    }
                }
                .accessibilityIdentifier("fleetAdmin.restartStep2ConfirmButton")
            }
            Button("Cancel", role: .cancel) {
                restartStep2Target = nil
            }
        } message: {
            if let target = restartStep2Target {
                let badgeDesc = target.colorBadge.map { " [\($0.tag.displayName) badge]" } ?? ""
                let sessionWarn = (target.runningSessions ?? 0) > 0
                    ? " Active sessions: \(target.runningSessions ?? 0)."
                    : ""
                let blockerWarn = target.blockers.isEmpty
                    ? " Clean drain (force: false)."
                    : " \(target.blockers.count) mid-turn blocker(s) will be interrupted (force: true)."
                Text("Final confirmation: send POST /api/admin/restart ({ force: \(target.force ? "true" : "false") }) to \(target.hostLabel)\(badgeDesc).\(sessionWarn)\(blockerWarn)")
            }
        }
    }

    private var restartStep2Title: String {
        guard let target = restartStep2Target else { return "Confirm Restart" }
        return target.force
            ? "Final Step: Force Restart \(target.hostLabel)?"
            : "Final Step: Restart \(target.hostLabel)?"
    }

    private var isAnyLoading: Bool {
        adminStore.isLoadingHosts
            || adminStore.isLoadingDrainState
            || adminStore.isLoadingCLIs
            || adminStore.isRefreshingCLIs
            || adminStore.isLoadingProviders
    }

    private func refreshActiveTab() async {
        switch activeTab {
        case .hosts:
            await adminStore.refreshHosts(profile: profile, preferredHostID: adminStore.selectedHostID)
        case .agentCLIs:
            await adminStore.refreshAgentCLIs(profile: profile, hostID: adminStore.selectedHostID)
        case .providersMCP:
            await adminStore.refreshProvidersAndMCP(profile: profile, hostID: adminStore.selectedHostID)
        }
    }

    // MARK: - Top Tab Strip & Host Picker

    private var tabStripBar: some View {
        VStack(spacing: 8) {
            Picker("Fleet Admin Section", selection: $activeTab) {
                ForEach(NativeFleetAdminTab.allCases) { tab in
                    Text(tab.title).tag(tab)
                }
            }
            .pickerStyle(.segmented)
            .accessibilityIdentifier("fleetAdmin.tabPicker")

            if profile?.kind == .hub && !enabledHubHosts.isEmpty && activeTab != .hosts {
                HStack(spacing: 8) {
                    Text("Target Host")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(PocketTheme.textDim)
                    Spacer()
                    Menu {
                        ForEach(enabledHubHosts) { host in
                            Button {
                                guard let hubID = host.hubHostID else { return }
                                adminStore.selectHost(id: hubID)
                                Task {
                                    if activeTab == .agentCLIs {
                                        await adminStore.refreshAgentCLIs(profile: profile, hostID: hubID)
                                    } else if activeTab == .providersMCP {
                                        await adminStore.refreshProvidersAndMCP(profile: profile, hostID: hubID)
                                    }
                                }
                            } label: {
                                Label(
                                    host.label,
                                    systemImage: host.hubHostID == adminStore.selectedHostID ? "checkmark" : "server.rack"
                                )
                            }
                        }
                    } label: {
                        HStack(spacing: 6) {
                            if let selected = adminStore.selectedHostSummary,
                               let badge = HostColorTagResolver.resolveBadge(
                                   for: profile,
                                   hostID: selected.hubHostID,
                                   hostLabel: selected.label
                               ) {
                                HostColorBadgePill(badge: badge, compact: true)
                            } else {
                                Text(adminStore.selectedHostSummary?.label ?? "Select Host")
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(PocketTheme.accent)
                            }
                            Image(systemName: "chevron.up.chevron.down")
                                .font(.caption2)
                                .foregroundStyle(PocketTheme.textDim)
                        }
                    }
                    .accessibilityIdentifier("fleetAdmin.hostPicker")
                }
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .background(PocketTheme.background)
    }

    @ViewBuilder
    private var tabContent: some View {
        switch activeTab {
        case .hosts:
            hostsTabList
        case .agentCLIs:
            agentCLIsTabList
        case .providersMCP:
            NativeProvidersHealthView(
                adminStore: adminStore,
                appLock: appLock,
                profile: profile,
                hostID: adminStore.selectedHostID
            )
        }
    }

    private var lockedPlaceholder: some View {
        VStack(spacing: 12) {
            Image(systemName: "lock.fill")
                .font(.system(size: 32, weight: .semibold))
                .foregroundStyle(PocketTheme.textDim)
            Text("Unlock PocketAgent to open the Fleet Admin Console.")
                .font(.subheadline)
                .foregroundStyle(PocketTheme.textDim)
                .multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .padding(24)
        .accessibilityIdentifier("fleetAdmin.lockedPlaceholder")
    }

    // MARK: - Tab 1: Hosts Health & Drain/Restart

    private var hostsTabList: some View {
        List {
            bannersSection

            if case .restarting(let label) = adminStore.restartPhase {
                Section {
                    HStack(spacing: 10) {
                        ProgressView().controlSize(.small)
                        Text("Draining and restarting \(label). Waiting for /health…")
                            .font(.footnote)
                            .foregroundStyle(PocketTheme.text)
                    }
                }
                .accessibilityIdentifier("fleetAdmin.restartingBanner")
            } else if case .backOnline(let label, let version) = adminStore.restartPhase {
                Section {
                    HStack(spacing: 8) {
                        Image(systemName: "checkmark.circle.fill")
                            .foregroundStyle(PocketTheme.ok)
                        Text("\(label) is back online (v\(version)).")
                            .font(.footnote)
                            .foregroundStyle(PocketTheme.text)
                    }
                }
                .accessibilityIdentifier("fleetAdmin.backOnlineBanner")
            } else if case .timedOut(let label) = adminStore.restartPhase {
                Section {
                    HStack(alignment: .top, spacing: 8) {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .foregroundStyle(PocketTheme.warn)
                        Text("\(label) has not answered /health yet. Verify its supervisor restart policy (systemd Restart=on-failure, Docker unless-stopped, or launchd KeepAlive).")
                            .font(.caption)
                            .foregroundStyle(PocketTheme.text)
                    }
                }
            }

            // Quick PA-224 Device Approval link
            Section {
                Button {
                    guard AppLockPolicy.allowsDeviceApprovalPresentation(isLocked: appLock.isLocked) else { return }
                    onOpenDeviceApproval()
                } label: {
                    HStack(spacing: 10) {
                        Image(systemName: "person.badge.key.fill")
                            .foregroundStyle(PocketTheme.accent)
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Approve a New Device (PA-224)")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(PocketTheme.text)
                            Text("Authorize an iPad, Mac, or browser using its XXXX-XXXX code.")
                                .font(.caption)
                                .foregroundStyle(PocketTheme.textDim)
                        }
                        Spacer()
                        Image(systemName: "chevron.right")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(PocketTheme.textDim)
                    }
                }
                .disabled(appLock.isLocked || profile == nil)
                .accessibilityIdentifier("fleetAdmin.approveDeviceRow")
            }

            if adminStore.isLoadingHosts && adminStore.hosts.isEmpty {
                Section {
                    HStack(spacing: 10) {
                        ProgressView().controlSize(.small)
                        Text("Loading host health and drain state…")
                            .font(.subheadline)
                            .foregroundStyle(PocketTheme.textDim)
                    }
                    .padding(.vertical, 6)
                }
            } else if adminStore.hosts.isEmpty {
                Section {
                    Text("No hosts available.")
                        .font(.footnote)
                        .foregroundStyle(PocketTheme.textDim)
                }
            } else {
                Section(profile?.kind == .hub ? "Hub Hosts (\(adminStore.hosts.count))" : "Server Health") {
                    ForEach(adminStore.hosts) { host in
                        hostCard(host)
                    }
                }
                .accessibilityIdentifier("fleetAdmin.hostsSection")
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .refreshable {
            guard !appLock.isLocked else { return }
            await adminStore.refreshHosts(profile: profile, preferredHostID: adminStore.selectedHostID)
        }
        .accessibilityIdentifier("fleetAdmin.hostsList")
    }

    private func hostCard(_ host: FleetAdminHostSummary) -> some View {
        let colorBadge = HostColorTagResolver.resolveBadge(
            for: profile,
            hostID: host.hubHostID,
            hostLabel: host.label
        )
        let drainState = host.drainState
            ?? adminStore.drainStateByHostKey[NativeFleetAdminStore.hostCacheKey(for: host.hubHostID)]

        return VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .center, spacing: 8) {
                Circle()
                    .fill(host.online ? PocketTheme.ok : PocketTheme.danger)
                    .frame(width: 9, height: 9)
                Text(host.label)
                    .font(.headline)
                    .foregroundStyle(PocketTheme.text)
                if let colorBadge {
                    HostColorBadgePill(badge: colorBadge, compact: true)
                }
                Spacer()
                pillBadge(
                    text: host.online ? "Online" : "Offline",
                    color: host.online ? PocketTheme.ok : PocketTheme.danger
                )
            }

            // Version, protocol & drift badges (incompatibility vs drift strictly distinct)
            HStack(spacing: 6) {
                if let version = host.version {
                    pillBadge(text: "v\(version)", color: PocketTheme.textDim)
                }
                if let range = host.protocolRange {
                    pillBadge(
                        text: range.min == range.max ? "proto v\(range.min)" : "proto v\(range.min)–\(range.max)",
                        color: host.compatibility.compatible ? PocketTheme.accent : PocketTheme.danger
                    )
                }
                switch host.versionStatus {
                case .incompatible:
                    pillBadge(text: "Protocol Incompatible", color: PocketTheme.danger)
                case .behind:
                    pillBadge(
                        text: host.drift.latestVersion.map { "Drift: \($0) available" } ?? "Update Available",
                        color: PocketTheme.warn
                    )
                case .ok:
                    if host.drift.state == .ahead {
                        pillBadge(text: "Ahead", color: PocketTheme.accent)
                    } else if host.online && host.version != nil {
                        pillBadge(text: "Current", color: PocketTheme.ok)
                    }
                }
            }

            // Sessions & platform metadata
            HStack(spacing: 12) {
                if let running = host.runningSessions {
                    Label("\(running) active session\(running == 1 ? "" : "s")", systemImage: "terminal")
                        .font(.caption)
                        .foregroundStyle(running > 0 ? PocketTheme.accent : PocketTheme.textDim)
                }
                if host.pendingApprovalsCount > 0 {
                    Label("\(host.pendingApprovalsCount) approval\(host.pendingApprovalsCount == 1 ? "" : "s")", systemImage: "exclamationmark.shield")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(PocketTheme.danger)
                }
                if let platform = host.platform {
                    Text(host.arch.map { "\(platform)/\($0)" } ?? platform)
                        .font(.caption2.monospaced())
                        .foregroundStyle(PocketTheme.textDim)
                }
            }

            if !host.baseUrl.isEmpty {
                Text(host.baseUrl)
                    .font(.caption2.monospaced())
                    .foregroundStyle(PocketTheme.textDim)
                    .lineLimit(1)
            }

            if let hostError = host.error, !hostError.isEmpty {
                Text(hostError)
                    .font(.caption)
                    .foregroundStyle(PocketTheme.danger)
            }

            // Drain state & blockers
            if let drainState {
                VStack(alignment: .leading, spacing: 6) {
                    HStack(spacing: 6) {
                        Image(systemName: drainState.isBlocked ? "exclamationmark.triangle.fill" : "checkmark.shield.fill")
                            .font(.caption)
                            .foregroundStyle(drainState.isBlocked ? PocketTheme.warn : PocketTheme.ok)
                        Text(
                            drainState.isBlocked
                                ? "Drain blocked by \(drainState.blockers.count) active turn\(drainState.blockers.count == 1 ? "" : "s")"
                                : "Drain ready — nothing mid-turn"
                        )
                        .font(.caption.weight(.medium))
                        .foregroundStyle(PocketTheme.text)
                    }

                    ForEach(drainState.blockers.prefix(3)) { blocker in
                        HStack(spacing: 6) {
                            Text("• \(blocker.title)")
                                .font(.caption2.weight(.medium))
                                .foregroundStyle(PocketTheme.text)
                                .lineLimit(1)
                            Text("(\(blocker.reason.displayLabel))")
                                .font(.caption2)
                                .foregroundStyle(PocketTheme.warn)
                        }
                    }

                    if !drainState.restartSupported {
                        Text("Supervisor restart not enabled for this process.")
                            .font(.caption2)
                            .foregroundStyle(PocketTheme.textDim)
                    }
                }
                .padding(8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(PocketTheme.elevated, in: RoundedRectangle(cornerRadius: 8))
            }

            // Actions row
            HStack(spacing: 8) {
                if host.online && host.enabled {
                    Button {
                        Task {
                            await adminStore.refreshDrainState(profile: profile, hostID: host.hubHostID)
                        }
                    } label: {
                        Label("Check Drain", systemImage: "stethoscope")
                            .font(.caption.weight(.semibold))
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .disabled(adminStore.isLoadingDrainState || appLock.isLocked)
                    .accessibilityIdentifier("fleetAdmin.checkDrain.\(host.id)")

                    Button(role: .destructive) {
                        let blockers = drainState?.blockers ?? []
                        restartStep1Target = RestartTargetContext(
                            hostID: host.hubHostID,
                            hostLabel: host.label,
                            colorBadge: colorBadge,
                            runningSessions: host.runningSessions,
                            blockers: blockers,
                            force: !blockers.isEmpty
                        )
                    } label: {
                        Label(
                            (drainState?.isBlocked == true) ? "Force Restart…" : "Drain & Restart…",
                            systemImage: "arrow.triangle.2.circlepath"
                        )
                        .font(.caption.weight(.semibold))
                    }
                    .buttonStyle(.bordered)
                    .tint(PocketTheme.danger)
                    .controlSize(.small)
                    .disabled(
                        appLock.isLocked
                            || adminStore.isRestarting
                            || drainState?.restartSupported == false
                    )
                    .accessibilityIdentifier("fleetAdmin.restartButton.\(host.id)")
                }

                Spacer()

                if host.hubHostID != nil && host.enabled {
                    Button("Inspect") {
                        adminStore.selectHost(id: host.hubHostID)
                        activeTab = .agentCLIs
                        Task {
                            await adminStore.refreshAgentCLIs(profile: profile, hostID: host.hubHostID)
                        }
                    }
                    .font(.caption.weight(.semibold))
                    .buttonStyle(.borderless)
                    .disabled(appLock.isLocked)
                }
            }
        }
        .padding(.vertical, 4)
        .accessibilityIdentifier("fleetAdmin.hostRow.\(host.id)")
    }

    // MARK: - Step 1 Restart Warning Sheet

    private func restartStep1Sheet(_ target: RestartTargetContext) -> some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 14) {
                HStack(spacing: 10) {
                    Image(systemName: "exclamationmark.octagon.fill")
                        .font(.title)
                        .foregroundStyle(PocketTheme.danger)
                    VStack(alignment: .leading, spacing: 4) {
                        Text("Restart \(target.hostLabel)?")
                            .font(.headline)
                            .foregroundStyle(PocketTheme.text)
                        if let badge = target.colorBadge {
                            HostColorBadgePill(badge: badge, compact: false)
                        }
                    }
                }

                VStack(alignment: .leading, spacing: 8) {
                    if let sessions = target.runningSessions {
                        Label(
                            sessions == 0
                                ? "0 active sessions reported on \(target.hostLabel)."
                                : "\(sessions) active session\(sessions == 1 ? "" : "s") currently running on \(target.hostLabel).",
                            systemImage: sessions > 0 ? "exclamationmark.triangle.fill" : "checkmark.circle"
                        )
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(sessions > 0 ? PocketTheme.warn : PocketTheme.text)
                    }

                    if !target.blockers.isEmpty {
                        Text("\(target.blockers.count) in-flight turn\(target.blockers.count == 1 ? "" : "s") will be interrupted (force: true):")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(PocketTheme.danger)
                        ForEach(target.blockers.prefix(5)) { blocker in
                            Text("• \(blocker.title) — \(blocker.reason.displayLabel)")
                                .font(.caption)
                                .foregroundStyle(PocketTheme.text)
                        }
                    } else {
                        Text("No mid-turn blockers detected. The server will perform a clean drain (force: false) and exit with a non-zero code so its supervisor restarts it.")
                            .font(.caption)
                            .foregroundStyle(PocketTheme.textDim)
                    }

                    Text("PocketAgent never downloads or replaces its own code. Only { force: \(target.force ? "true" : "false") } is sent to POST /api/admin/restart.")
                        .font(.caption2)
                        .foregroundStyle(PocketTheme.textDim)
                }
                .padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(PocketTheme.elevated, in: RoundedRectangle(cornerRadius: 10))

                Spacer()

                Button(role: .destructive) {
                    let next = target
                    restartStep1Target = nil
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) {
                        if !appLock.isLocked {
                            restartStep2Target = next
                        }
                    }
                } label: {
                    Text("Continue to Final Confirmation")
                        .font(.subheadline.weight(.semibold))
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 8)
                }
                .buttonStyle(.borderedProminent)
                .tint(PocketTheme.danger)
                .accessibilityIdentifier("fleetAdmin.restartStep1ContinueButton")

                Button("Cancel") {
                    restartStep1Target = nil
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 4)
            }
            .padding(20)
            .navigationTitle("Step 1 of 2: Review Impact")
            .navigationBarTitleDisplayMode(.inline)
        }
        .accessibilityIdentifier("fleetAdmin.restartStep1Sheet")
    }

    // MARK: - Tab 2: Closed-Enum Agent CLI Updater

    private var agentCLIsTabList: some View {
        List {
            bannersSection

            if NativeFleetAdminStore.requiresHostSelection(for: profile, hostID: adminStore.selectedHostID) {
                Section {
                    Text("Select a Hub host above to inspect and update its agent CLIs.")
                        .font(.footnote)
                        .foregroundStyle(PocketTheme.textDim)
                }
            } else {
                Section {
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Closed-Enum Official CLI Updater")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(PocketTheme.text)
                            Text("Sends only closed-enum CLI IDs and actions — never raw executables, argv, or URLs.")
                                .font(.caption)
                                .foregroundStyle(PocketTheme.textDim)
                        }
                        Spacer()
                        Button {
                            guard !appLock.isLocked else { return }
                            Task {
                                await adminStore.refreshAgentCLIs(
                                    profile: profile,
                                    hostID: adminStore.selectedHostID,
                                    probeRemote: true
                                )
                            }
                        } label: {
                            if adminStore.isRefreshingCLIs {
                                ProgressView().controlSize(.small)
                            } else {
                                Text("Check Updates")
                                    .font(.caption.weight(.semibold))
                            }
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .disabled(appLock.isLocked || adminStore.isRefreshingCLIs || adminStore.activeInstallJob?.isRunning == true)
                        .accessibilityIdentifier("fleetAdmin.checkCliUpdatesButton")
                    }
                }

                if let job = adminStore.activeInstallJob {
                    liveInstallProgressSection(job)
                }

                if adminStore.isLoadingCLIs && adminStore.cliStatuses.isEmpty {
                    Section {
                        HStack(spacing: 10) {
                            ProgressView().controlSize(.small)
                            Text("Loading installed agent CLIs…")
                                .font(.subheadline)
                                .foregroundStyle(PocketTheme.textDim)
                        }
                        .padding(.vertical, 6)
                    }
                } else if adminStore.cliStatuses.isEmpty {
                    Section {
                        Text("No installable agent CLIs reported by this host.")
                            .font(.footnote)
                            .foregroundStyle(PocketTheme.textDim)
                    }
                } else {
                    Section("Agent CLIs (\(adminStore.cliStatuses.count))") {
                        ForEach(adminStore.cliStatuses) { cli in
                            cliRow(cli)
                        }
                    }
                    .accessibilityIdentifier("fleetAdmin.cliSection")
                }
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .refreshable {
            guard !appLock.isLocked else { return }
            await adminStore.refreshAgentCLIs(profile: profile, hostID: adminStore.selectedHostID)
        }
        .accessibilityIdentifier("fleetAdmin.cliList")
    }

    private func cliRow(_ cli: AgentCLIStatusItem) -> some View {
        let isRunningThisCLI = adminStore.activeInstallJob?.isRunning == true
            && adminStore.activeInstallJob?.cliID == cli.id
        let isAnyInstallRunning = adminStore.activeInstallJob?.isRunning == true

        return VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .center, spacing: 8) {
                Text(cli.displayName)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(PocketTheme.text)
                Text(cli.id.rawValue)
                    .font(.caption2.monospaced())
                    .foregroundStyle(PocketTheme.textDim)
                Spacer()
                pillBadge(
                    text: cli.setupState.displayLabel,
                    color: setupStateColor(cli.setupState)
                )
            }

            HStack(spacing: 8) {
                Text("Installed: \(cli.installedVersion ?? (cli.available ? "present" : "not installed"))")
                    .font(.caption.monospaced())
                    .foregroundStyle(PocketTheme.text)
                if let latest = cli.latestVersion {
                    Text("· Latest: \(latest)")
                        .font(.caption.monospaced())
                        .foregroundStyle(cli.hasUpdate ? PocketTheme.warn : PocketTheme.textDim)
                }
                if cli.hasUpdate {
                    pillBadge(text: "Update Available", color: PocketTheme.warn)
                }
            }

            if let detail = cli.setupDetail, !detail.isEmpty {
                Text(detail)
                    .font(.caption)
                    .foregroundStyle(PocketTheme.textDim)
            }

            if let unavailable = cli.unavailableReason, !unavailable.isEmpty {
                Text(unavailable)
                    .font(.caption)
                    .foregroundStyle(PocketTheme.warn)
            } else if !cli.updateDescription.isEmpty {
                Text(cli.updateDescription)
                    .font(.caption2)
                    .foregroundStyle(PocketTheme.textDim)
            }

            if let err = cli.lastInstallError, !err.isEmpty {
                Text("Last install error: \(err)")
                    .font(.caption)
                    .foregroundStyle(PocketTheme.danger)
                    .lineLimit(3)
            }

            HStack(spacing: 8) {
                Button {
                    guard !appLock.isLocked else { return }
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    adminStore.startAgentCLIInstallOrUpdate(
                        profile: profile,
                        hostID: adminStore.selectedHostID,
                        cliID: cli.id,
                        action: cli.primaryAction
                    )
                } label: {
                    HStack(spacing: 5) {
                        if isRunningThisCLI {
                            ProgressView().controlSize(.small)
                        } else {
                            Image(systemName: cli.available ? "arrow.up.circle.fill" : "arrow.down.circle.fill")
                        }
                        Text(isRunningThisCLI ? "Running…" : cli.primaryAction.displayLabel)
                    }
                    .font(.caption.weight(.semibold))
                }
                .buttonStyle(.borderedProminent)
                .tint(cli.hasUpdate ? PocketTheme.warn : PocketTheme.accent)
                .controlSize(.small)
                .disabled(
                    appLock.isLocked
                        || !cli.isInstallSupported
                        || isAnyInstallRunning
                        || adminStore.isLoadingCLIs
                )
                .accessibilityIdentifier("fleetAdmin.cli.action.\(cli.id.rawValue)")

                if cli.hasRemovablePrefixCopy {
                    Button(role: .destructive) {
                        guard !appLock.isLocked else { return }
                        adminStore.startAgentCLIInstallOrUpdate(
                            profile: profile,
                            hostID: adminStore.selectedHostID,
                            cliID: cli.id,
                            action: .removePrefixCopy
                        )
                    } label: {
                        Text("Remove Legacy Copy")
                            .font(.caption.weight(.medium))
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .disabled(appLock.isLocked || isAnyInstallRunning || adminStore.isLoadingCLIs)
                }

                Spacer()
            }
        }
        .padding(.vertical, 4)
        .accessibilityIdentifier("fleetAdmin.cli.row.\(cli.id.rawValue)")
    }

    private func liveInstallProgressSection(_ job: AgentInstallLiveJobState) -> some View {
        Section {
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 8) {
                    if job.isRunning {
                        ProgressView().controlSize(.small)
                    } else if job.finishedOK == true {
                        Image(systemName: "checkmark.circle.fill")
                            .foregroundStyle(PocketTheme.ok)
                    } else {
                        Image(systemName: "xmark.circle.fill")
                            .foregroundStyle(PocketTheme.danger)
                    }
                    Text(
                        job.hostLabel.map { "\(job.action.displayLabel) \(job.cliID.defaultDisplayName) on \($0)" }
                            ?? "\(job.action.displayLabel) \(job.cliID.defaultDisplayName)"
                    )
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(PocketTheme.text)
                    Spacer()
                    if let setup = job.finalSetupState {
                        pillBadge(text: setup.displayLabel, color: setupStateColor(setup))
                    }
                }

                if !job.source.isEmpty {
                    Text(job.source)
                        .font(.caption2.monospaced())
                        .foregroundStyle(PocketTheme.textDim)
                }

                if let err = job.errorMessage, !err.isEmpty {
                    Text(err)
                        .font(.caption)
                        .foregroundStyle(PocketTheme.danger)
                }

                if !job.logLines.isEmpty {
                    ScrollView {
                        VStack(alignment: .leading, spacing: 2) {
                            ForEach(Array(job.logLines.suffix(40).enumerated()), id: \.offset) { _, line in
                                Text(line)
                                    .font(.system(.caption2, design: .monospaced))
                                    .foregroundStyle(PocketTheme.text)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                            }
                        }
                        .padding(8)
                    }
                    .frame(maxHeight: 150)
                    .background(PocketTheme.elevated, in: RoundedRectangle(cornerRadius: 8))
                }
            }
            .padding(.vertical, 4)
        } header: {
            Text("Live Installer Output")
        }
        .accessibilityIdentifier("fleetAdmin.liveInstallSection")
    }

    // MARK: - Shared Banners & Helpers

    @ViewBuilder
    private var bannersSection: some View {
        if let notice = adminStore.noticeMessage, !notice.isEmpty {
            Section {
                HStack(alignment: .top, spacing: 8) {
                    Image(systemName: "checkmark.circle.fill")
                        .foregroundStyle(PocketTheme.ok)
                    Text(notice)
                        .font(.footnote)
                        .foregroundStyle(PocketTheme.text)
                }
            }
            .accessibilityIdentifier("fleetAdmin.noticeBanner")
        }

        if let error = adminStore.errorMessage, !error.isEmpty {
            Section {
                HStack(alignment: .top, spacing: 8) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .foregroundStyle(PocketTheme.danger)
                    Text(error)
                        .font(.footnote)
                        .foregroundStyle(PocketTheme.danger)
                }
            }
            .accessibilityIdentifier("fleetAdmin.errorBanner")
        }
    }

    private func pillBadge(text: String, color: Color) -> some View {
        Text(text)
            .font(.caption2.weight(.semibold))
            .foregroundStyle(color)
            .padding(.horizontal, 7)
            .padding(.vertical, 2.5)
            .background(color.opacity(0.14), in: Capsule())
    }

    private func setupStateColor(_ state: AgentCLISetupState) -> Color {
        switch state {
        case .ready: return PocketTheme.ok
        case .signedOut: return PocketTheme.warn
        case .notInstalled: return PocketTheme.textDim
        case .unknown: return PocketTheme.accent
        }
    }
}
#endif
