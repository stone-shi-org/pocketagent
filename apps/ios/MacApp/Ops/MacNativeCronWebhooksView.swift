#if os(macOS)
import AppKit
import Foundation
import PocketAgentCore
import SwiftUI

/// Native macOS Cron, Webhook & CI Build Ops Console sheet (`PA-421`, mirrors iOS `PA-395`
/// `NativeCronWebhooksView`).
///
/// Backed by existing standalone and Hub `/h/<hostId>/api/...` endpoints:
/// `GET /api/cron/jobs`, `GET /api/cron/jobs/:id/runs`, `PATCH /api/cron/jobs/:id`,
/// `POST /api/cron/jobs/:id/run`, `GET /api/webhooks`, `GET /api/webhooks/:id/deliveries`,
/// and `GET [/api/hub]/api/ci/agent-builds`.
///
/// Security & privacy invariants:
/// - Pause/resume sends strictly `{"enabled": <Bool>}` — never modifies `skipPermissions`.
/// - Persistently discloses `skipPermissionsEnabled` on every job and webhook row.
/// - Manual job triggers ALWAYS require an explicit confirmation dialog.
/// - Zero webhook secret reveal, fetch, copy, or rotation APIs.
/// - Strictly memory-only: clears immediately on dismiss, App Lock, logout, server switch,
///   or server deletion.
public struct MacNativeCronWebhooksView: View {
    @ObservedObject var appState: MacAppState
    @ObservedObject var opsStore: NativeOpsConsoleStore

    public let profile: ServerProfile?
    public let availableHosts: [FleetHostItem]
    public let initialHostID: String?
    public let initialTab: MacOpsConsoleTab
    public let onOpenCiLogViewer: (CiLogViewerRequest) -> Void
    public let onOpenRoute: (String) -> Void
    public let onDismiss: () -> Void

    @State private var activeTab: MacOpsConsoleTab
    @State private var activeHostID: String?
    @State private var expandedJobIDs: Set<String> = []
    @State private var expandedWebhookIDs: Set<String> = []
    @State private var jobPendingManualRun: OpsCronJobItem?

    public init(
        appState: MacAppState,
        opsStore: NativeOpsConsoleStore,
        profile: ServerProfile?,
        availableHosts: [FleetHostItem] = [],
        initialHostID: String? = nil,
        initialTab: MacOpsConsoleTab = .cron,
        onOpenCiLogViewer: @escaping (CiLogViewerRequest) -> Void,
        onOpenRoute: @escaping (String) -> Void,
        onDismiss: @escaping () -> Void
    ) {
        self.appState = appState
        self.opsStore = opsStore
        self.profile = profile
        self.availableHosts = availableHosts
        self.initialHostID = initialHostID
        self.initialTab = initialTab
        self.onOpenCiLogViewer = onOpenCiLogViewer
        self.onOpenRoute = onOpenRoute
        self.onDismiss = onDismiss
        _activeTab = State(initialValue: initialTab)
        _activeHostID = State(initialValue: MacOpsPolicy.resolveOpsHostID(
            for: profile,
            candidateHostID: initialHostID,
            availableHosts: availableHosts
        ))
    }

    private var enabledHosts: [FleetHostItem] {
        availableHosts.filter(\.enabled)
    }

    private var isHubHostSelectionRequired: Bool {
        NativeOpsConsoleStore.requiresHostSelection(for: profile, hostID: activeHostID)
    }

    private var selectedHostLabel: String {
        guard let activeHostID, !activeHostID.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return profile?.kind == .hub ? "Select Host" : (profile?.name ?? "Server")
        }
        return availableHosts.first(where: { $0.id == activeHostID })?.label ?? activeHostID
    }

    public var body: some View {
        VStack(spacing: 0) {
            headerBar
            Divider()

            if appState.isLocked {
                lockedPlaceholder
            } else {
                controlsBar
                Divider()
                opsListBody
            }
        }
        .frame(minWidth: 700, idealWidth: 860, minHeight: 480, idealHeight: 620)
        .background(Color(nsColor: .windowBackgroundColor))
        .accessibilityIdentifier("macOpsConsole.sheet")
        .confirmationDialog(
            "Run \"\(jobPendingManualRun?.name ?? "")\" now?",
            isPresented: Binding(
                get: { jobPendingManualRun != nil && !appState.isLocked },
                set: { if !$0 { jobPendingManualRun = nil } }
            ),
            titleVisibility: .visible
        ) {
            if let job = jobPendingManualRun {
                Button("Run Job Now") {
                    jobPendingManualRun = nil
                    guard AppLockPolicy.allowsOpsMutation(isLocked: appState.isLocked) else { return }
                    Task { @MainActor in
                        if await opsStore.triggerManualCronRun(
                            jobID: job.id,
                            explicitUserConfirmed: true,
                            profile: profile
                        ) != nil {
                            expandedJobIDs.insert(job.id)
                        }
                    }
                }
                .accessibilityIdentifier("macOpsConsole.confirmManualRunButton")
            }
            Button("Cancel", role: .cancel) {
                jobPendingManualRun = nil
            }
        } message: {
            if let job = jobPendingManualRun {
                Text(
                    "Starts \(job.agentDisplayName) in \(job.workspaceLabel)."
                        + (job.skipPermissionsEnabled
                            ? " Warning: approvals are bypassed (skip-permissions is ON) for this job."
                            : " Tool approvals remain supervised.")
                )
            }
        }
        .task(id: "\(profile?.id.uuidString ?? "none"):\(activeHostID ?? "default")") {
            guard !appState.isLocked,
                  AppLockPolicy.allowsOpsConsolePresentation(isLocked: appState.isLocked) else {
                cleanupAndDismiss()
                return
            }
            await opsStore.refresh(profile: profile, hostID: activeHostID)
        }
        .onChange(of: appState.isLocked) { _, locked in
            if locked {
                cleanupAndDismiss()
            }
        }
        .onChange(of: appState.memoryWipeSequence) { _, _ in
            resetTransientState()
            opsStore.clearAll()
            if appState.isLocked {
                onDismiss()
            }
        }
        .onChange(of: appState.authLogoutSequence) { _, _ in
            resetTransientState()
            opsStore.clearAll()
        }
        .onChange(of: profile?.id) { _, _ in
            resetTransientState()
            opsStore.handleServerSwitched()
            activeHostID = nil
        }
        .onDisappear {
            resetTransientState()
            opsStore.clearAll()
        }
    }

    // MARK: - Header & Controls

    private var headerBar: some View {
        HStack(spacing: 10) {
            Image(systemName: "clock.badge.checkmark")
                .font(.title3)
                .foregroundStyle(Color.accentColor)

            VStack(alignment: .leading, spacing: 1) {
                HStack(spacing: 6) {
                    Text("Ops Console")
                        .font(.headline)
                    if let profile,
                       let badge = HostColorTagResolver.resolveBadge(
                           for: profile,
                           hostID: activeHostID,
                           hostLabel: selectedHostLabel
                       ) {
                        MacHostColorBadgePill(badge: badge, compact: true)
                    }
                }
                if let profile {
                    Text(profile.name)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
            }

            Spacer(minLength: 8)

            if profile?.kind == .hub && !enabledHosts.isEmpty {
                Menu {
                    ForEach(enabledHosts) { host in
                        Button {
                            selectHost(host.id)
                        } label: {
                            Label(
                                host.label,
                                systemImage: activeHostID == host.id ? "checkmark" : "server.rack"
                            )
                        }
                    }
                } label: {
                    Label(selectedHostLabel, systemImage: "server.rack")
                        .font(.caption.weight(.medium))
                }
                .menuStyle(.borderedButton)
                .controlSize(.small)
                .fixedSize()
                .disabled(appState.isLocked)
                .accessibilityIdentifier("macOpsConsole.hostPicker")
            }

            Button {
                guard !appState.isLocked else { return }
                Task { @MainActor in
                    await opsStore.refresh(profile: profile, hostID: activeHostID)
                }
            } label: {
                if opsStore.isLoading {
                    ProgressView().controlSize(.small)
                } else {
                    Image(systemName: "arrow.clockwise")
                }
            }
            .buttonStyle(.borderless)
            .disabled(appState.isLocked || opsStore.isLoading)
            .help("Refresh Ops Console")
            .accessibilityLabel("Refresh Ops Console")
            .accessibilityIdentifier("macOpsConsole.refreshButton")

            Button("Done") {
                cleanupAndDismiss()
            }
            .keyboardShortcut(.escape, modifiers: [])
            .controlSize(.regular)
            .accessibilityIdentifier("macOpsConsole.doneButton")
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .background(Color(nsColor: .controlBackgroundColor))
    }

    private var controlsBar: some View {
        HStack(spacing: 12) {
            Picker("Section", selection: $activeTab) {
                Text("Cron (\(opsStore.cronJobs.count))").tag(MacOpsConsoleTab.cron)
                Text("Webhooks (\(opsStore.webhooks.count))").tag(MacOpsConsoleTab.webhooks)
                Text("CI (\(opsStore.ciBuilds.count))").tag(MacOpsConsoleTab.ciBuilds)
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .frame(maxWidth: 360)
            .accessibilityIdentifier("macOpsConsole.tabPicker")

            Spacer(minLength: 8)

            HStack(spacing: 6) {
                Image(systemName: "magnifyingglass")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                TextField("Filter jobs, webhooks, or CI builds…", text: $opsStore.searchQuery)
                    .textFieldStyle(.plain)
                    .font(.caption)
                    .disabled(appState.isLocked)
                    .accessibilityIdentifier("macOpsConsole.searchField")
                if !opsStore.searchQuery.isEmpty {
                    Button {
                        opsStore.searchQuery = ""
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 5)
            .frame(minWidth: 200, maxWidth: 280)
            .background(Color(nsColor: .textBackgroundColor))
            .overlay(
                RoundedRectangle(cornerRadius: 6)
                    .stroke(Color(nsColor: .separatorColor), lineWidth: 1)
            )
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(Color(nsColor: .windowBackgroundColor))
    }

    // MARK: - List Body

    private var opsListBody: some View {
        List {
            if let feedback = opsStore.actionFeedback {
                Section {
                    HStack(spacing: 8) {
                        Image(systemName: "info.circle.fill")
                            .foregroundStyle(Color.accentColor)
                        Text(feedback)
                            .font(.caption)
                        Spacer()
                        Button {
                            opsStore.clearActionFeedback()
                        } label: {
                            Image(systemName: "xmark")
                                .font(.caption2.weight(.bold))
                                .foregroundStyle(.secondary)
                        }
                        .buttonStyle(.plain)
                    }
                }
                .accessibilityIdentifier("macOpsConsole.feedbackBanner")
            }

            if let error = opsStore.errorMessage {
                Section {
                    HStack(alignment: .top, spacing: 8) {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .foregroundStyle(.red)
                        Text(error)
                            .font(.caption)
                            .foregroundStyle(.red)
                    }
                }
                .accessibilityIdentifier("macOpsConsole.errorBanner")
            }

            if !opsStore.partialWarnings.isEmpty {
                Section {
                    ForEach(opsStore.partialWarnings, id: \.self) { warning in
                        HStack(alignment: .top, spacing: 6) {
                            Image(systemName: "exclamationmark.triangle.fill")
                                .font(.caption)
                                .foregroundStyle(.orange)
                            Text(warning)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }
                }
            }

            switch activeTab {
            case .cron:
                cronJobsSection
            case .webhooks:
                webhooksSection
            case .ciBuilds:
                ciBuildsSection
            }
        }
        .listStyle(.inset)
        .accessibilityIdentifier("macOpsConsole.list")
    }

    // MARK: - Hub Host Selection Prompt

    @ViewBuilder
    private func hubHostSelectionSection(kindLabel: String) -> some View {
        Section {
            VStack(spacing: 8) {
                Image(systemName: "server.rack")
                    .font(.title2)
                    .foregroundStyle(Color.accentColor)
                Text("Select a Hub host")
                    .font(.subheadline.weight(.semibold))
                Text("Choose which backend host to inspect \(kindLabel) on. Hub mode never queries the Hub server itself for per-host automation.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                    .frame(maxWidth: 420)
                if enabledHosts.isEmpty {
                    Text("No enabled Hub hosts are loaded yet. Open a host from Home or Full Web View first.")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                }
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 12)

            ForEach(enabledHosts) { host in
                Button {
                    selectHost(host.id)
                } label: {
                    HStack(spacing: 10) {
                        Image(systemName: "server.rack")
                            .foregroundStyle(Color.accentColor)
                        Text(host.label)
                            .font(.subheadline.weight(.medium))
                        Spacer()
                        Image(systemName: "chevron.right")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("macOpsConsole.selectHost.\(host.id)")
            }
        } header: {
            Text("Host Required")
        }
        .accessibilityIdentifier("macOpsConsole.hostSelectionRequired")
    }

    private func selectHost(_ hostID: String) {
        guard !appState.isLocked else { return }
        activeHostID = hostID
        expandedJobIDs.removeAll()
        expandedWebhookIDs.removeAll()
        Task { @MainActor in
            await opsStore.refresh(profile: profile, hostID: hostID)
        }
    }

    // MARK: - Cron Jobs Tab

    @ViewBuilder
    private var cronJobsSection: some View {
        let jobs = opsStore.filteredCronJobs
        if isHubHostSelectionRequired {
            hubHostSelectionSection(kindLabel: "scheduled cron jobs")
        } else if opsStore.isLoading && jobs.isEmpty {
            Section {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text("Loading scheduled jobs…")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }
                .padding(.vertical, 10)
            }
        } else if jobs.isEmpty {
            Section {
                VStack(spacing: 8) {
                    Image(systemName: "clock")
                        .font(.title2)
                        .foregroundStyle(.secondary)
                    Text(opsStore.searchQuery.isEmpty ? "No scheduled cron jobs." : "No matching cron jobs.")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 18)
            }
            .accessibilityIdentifier("macOpsConsole.cronEmptyState")
        } else {
            Section {
                ForEach(jobs) { job in
                    cronJobRow(job)
                }
            } header: {
                Text("Scheduled Jobs (\(jobs.count))")
            } footer: {
                Text("Pause/Resume sends strictly {\"enabled\": ...} and never alters skip-permissions. Manual runs always require explicit confirmation.")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }
            .accessibilityIdentifier("macOpsConsole.cronSection")
        }
    }

    private func cronJobRow(_ job: OpsCronJobItem) -> some View {
        let isExpanded = expandedJobIDs.contains(job.id)
        let isMutating = opsStore.mutatingJobIDs.contains(job.id)
        let runs = opsStore.runsByJobID[job.id] ?? []
        let isLoadingRuns = opsStore.loadingRunsJobIDs.contains(job.id)

        return VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 8) {
                Circle()
                    .fill(job.enabled ? Color.green : Color.secondary.opacity(0.45))
                    .frame(width: 9, height: 9)
                    .padding(.top, 5)

                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                        Text(job.name)
                            .font(.subheadline.weight(.semibold))
                            .lineLimit(1)

                        Text(job.enabled ? "Active" : "Paused")
                            .font(.caption2.weight(.semibold))
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1.5)
                            .background(
                                (job.enabled ? Color.green : Color.secondary).opacity(0.14),
                                in: Capsule()
                            )
                            .foregroundStyle(job.enabled ? Color.green : Color.secondary)

                        if job.skipPermissionsEnabled {
                            Text("Auto-approve")
                                .font(.caption2.weight(.semibold))
                                .padding(.horizontal, 6)
                                .padding(.vertical, 1.5)
                                .background(Color.orange.opacity(0.16), in: Capsule())
                                .foregroundStyle(.orange)
                                .help("Tool approvals are bypassed (skip-permissions is ON) for this job.")
                        }
                    }

                    Text("\(job.cronExpr) · \(job.timeZone)")
                        .font(.caption.monospaced())
                        .foregroundStyle(.secondary)
                        .lineLimit(1)

                    HStack(spacing: 6) {
                        Text(job.agentDisplayName)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                        if !job.workspaceLabel.isEmpty {
                            Text("· \(job.workspaceLabel)")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                        }
                        if let vaultName = job.docWorkspaceName, !vaultName.isEmpty {
                            Label(vaultName, systemImage: "book.closed")
                                .font(.caption2.weight(.medium))
                                .foregroundStyle(Color.accentColor)
                        }
                    }

                    HStack(spacing: 8) {
                        if let nextMs = job.nextRunAt, job.enabled {
                            Text("Next: \(formatTimestamp(nextMs))")
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                        }
                        if let lastStatus = job.lastRunStatus {
                            statusBadge(lastStatus)
                        }
                    }

                    if let lastError = job.lastError, !lastError.isEmpty {
                        Text(lastError)
                            .font(.caption2)
                            .foregroundStyle(.red)
                            .lineLimit(2)
                    }
                }

                Spacer(minLength: 8)

                HStack(spacing: 6) {
                    Button {
                        guard AppLockPolicy.allowsOpsMutation(isLocked: appState.isLocked) else { return }
                        Task { @MainActor in
                            _ = await opsStore.toggleCronJobEnabled(
                                jobID: job.id,
                                enabled: !job.enabled,
                                profile: profile
                            )
                        }
                    } label: {
                        Label(
                            job.enabled ? "Pause" : "Resume",
                            systemImage: job.enabled ? "pause.circle" : "play.circle"
                        )
                        .font(.caption.weight(.semibold))
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .tint(job.enabled ? .orange : .green)
                    .disabled(appState.isLocked || isMutating)
                    .accessibilityIdentifier("macOpsConsole.cron.toggle.\(job.id)")

                    Button {
                        guard AppLockPolicy.allowsOpsMutation(isLocked: appState.isLocked) else { return }
                        jobPendingManualRun = job
                    } label: {
                        Label("Run Now", systemImage: "play.fill")
                            .font(.caption.weight(.semibold))
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    .disabled(appState.isLocked || isMutating)
                    .accessibilityIdentifier("macOpsConsole.cron.runNow.\(job.id)")

                    Button {
                        guard !appState.isLocked else { return }
                        if isExpanded {
                            expandedJobIDs.remove(job.id)
                        } else {
                            expandedJobIDs.insert(job.id)
                            Task { @MainActor in
                                await opsStore.loadRuns(forJobID: job.id, profile: profile)
                            }
                        }
                    } label: {
                        HStack(spacing: 3) {
                            Text("History")
                                .font(.caption.weight(.medium))
                            Image(systemName: isExpanded ? "chevron.up" : "chevron.down")
                                .font(.caption2.weight(.semibold))
                        }
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .accessibilityIdentifier("macOpsConsole.cron.history.\(job.id)")
                }
            }

            if isExpanded {
                VStack(alignment: .leading, spacing: 6) {
                    Divider()
                    if isLoadingRuns && runs.isEmpty {
                        HStack(spacing: 8) {
                            ProgressView().controlSize(.mini)
                            Text("Loading recent runs…")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    } else if runs.isEmpty {
                        Text("No runs recorded yet.")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    } else {
                        ForEach(runs.prefix(8)) { run in
                            cronRunSubrow(run)
                        }
                    }
                }
                .padding(.leading, 17)
                .padding(.top, 2)
            }
        }
        .padding(.vertical, 4)
        .accessibilityIdentifier("macOpsConsole.cron.row.\(job.id)")
    }

    private func cronRunSubrow(_ run: OpsCronRunItem) -> some View {
        let route = run.transcriptHashRoute(hostID: activeHostID)
        return HStack(spacing: 8) {
            statusBadge(run.status)
            VStack(alignment: .leading, spacing: 1) {
                Text("\(run.trigger.capitalized) · \(formatTimestamp(run.startedAt))")
                    .font(.caption2)
                if let err = run.error, !err.isEmpty {
                    Text(err)
                        .font(.caption2)
                        .foregroundStyle(.red)
                        .lineLimit(2)
                }
            }
            Spacer()
            if let route {
                Button("Open") {
                    guard !appState.isLocked else { return }
                    cleanupAndDismiss()
                    onOpenRoute(route)
                }
                .font(.caption2.weight(.semibold))
                .buttonStyle(.bordered)
                .controlSize(.mini)
            }
        }
        .padding(.vertical, 2)
    }

    // MARK: - Webhooks Tab (Zero Secret Reveal)

    @ViewBuilder
    private var webhooksSection: some View {
        let hooks = opsStore.filteredWebhooks
        if isHubHostSelectionRequired {
            hubHostSelectionSection(kindLabel: "inbound webhooks")
        } else if opsStore.isLoading && hooks.isEmpty {
            Section {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text("Loading webhooks…")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }
                .padding(.vertical, 10)
            }
        } else if hooks.isEmpty {
            Section {
                VStack(spacing: 8) {
                    Image(systemName: "arrow.down.left.circle")
                        .font(.title2)
                        .foregroundStyle(.secondary)
                    Text(opsStore.searchQuery.isEmpty ? "No inbound webhooks configured." : "No matching webhooks.")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 18)
            }
            .accessibilityIdentifier("macOpsConsole.webhooksEmptyState")
        } else {
            Section {
                ForEach(hooks) { hook in
                    webhookRow(hook)
                }
            } header: {
                Text("Inbound Webhooks (\(hooks.count))")
            } footer: {
                Text("Read-only inspection. Webhook HMAC secrets and bearer tokens are never fetched or revealed here.")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }
            .accessibilityIdentifier("macOpsConsole.webhooksSection")
        }
    }

    private func webhookRow(_ hook: OpsWebhookItem) -> some View {
        let isExpanded = expandedWebhookIDs.contains(hook.id)
        let deliveries = opsStore.deliveriesByWebhookID[hook.id] ?? []
        let isLoadingDeliveries = opsStore.loadingDeliveriesWebhookIDs.contains(hook.id)

        return VStack(alignment: .leading, spacing: 7) {
            HStack(alignment: .top, spacing: 8) {
                Circle()
                    .fill(hook.enabled ? Color.green : Color.secondary.opacity(0.45))
                    .frame(width: 9, height: 9)
                    .padding(.top, 5)

                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                        Text(hook.name)
                            .font(.subheadline.weight(.semibold))
                            .lineLimit(1)

                        Text(hook.type)
                            .font(.caption2.monospaced().weight(.semibold))
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1.5)
                            .background(Color.accentColor.opacity(0.12), in: Capsule())
                            .foregroundStyle(Color.accentColor)

                        if hook.skipPermissionsEnabled {
                            Text("Auto-approve")
                                .font(.caption2.weight(.semibold))
                                .padding(.horizontal, 6)
                                .padding(.vertical, 1.5)
                                .background(Color.orange.opacity(0.16), in: Capsule())
                                .foregroundStyle(.orange)
                        }
                    }

                    Text("\(hook.deliveryPath) · \(hook.authMode.uppercased())")
                        .font(.caption.monospaced())
                        .foregroundStyle(.secondary)
                        .lineLimit(1)

                    HStack(spacing: 8) {
                        Text("\(hook.deliveryCounts.ran) ran")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(.green)
                        Text("\(hook.deliveryCounts.filtered) filtered")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                        if hook.deliveryCounts.rejected > 0 {
                            Text("\(hook.deliveryCounts.rejected) rejected")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(.red)
                        }
                        if hook.deliveryCounts.queued > 0 {
                            Text("\(hook.deliveryCounts.queued) queued")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(.orange)
                        }
                        if let lastStatus = hook.lastDeliveryStatus {
                            statusBadge(lastStatus)
                        }
                        if let lastAt = hook.lastDeliveryAt {
                            Text(formatTimestamp(lastAt))
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                        }
                    }
                }

                Spacer(minLength: 8)

                Button {
                    guard !appState.isLocked else { return }
                    if isExpanded {
                        expandedWebhookIDs.remove(hook.id)
                    } else {
                        expandedWebhookIDs.insert(hook.id)
                        Task { @MainActor in
                            await opsStore.loadDeliveries(forWebhookID: hook.id, profile: profile)
                        }
                    }
                } label: {
                    HStack(spacing: 3) {
                        Text("Deliveries")
                            .font(.caption.weight(.medium))
                        Image(systemName: isExpanded ? "chevron.up" : "chevron.down")
                            .font(.caption2.weight(.semibold))
                    }
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .accessibilityIdentifier("macOpsConsole.webhook.deliveries.\(hook.id)")
            }

            if isExpanded {
                VStack(alignment: .leading, spacing: 6) {
                    Divider()
                    if isLoadingDeliveries && deliveries.isEmpty {
                        HStack(spacing: 8) {
                            ProgressView().controlSize(.mini)
                            Text("Loading recent deliveries…")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    } else if deliveries.isEmpty {
                        Text("No deliveries recorded yet.")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    } else {
                        ForEach(deliveries.prefix(8)) { delivery in
                            webhookDeliverySubrow(delivery)
                        }
                    }
                }
                .padding(.leading, 17)
                .padding(.top, 2)
            }
        }
        .padding(.vertical, 4)
        .accessibilityIdentifier("macOpsConsole.webhook.row.\(hook.id)")
    }

    private func webhookDeliverySubrow(_ delivery: OpsWebhookDeliveryItem) -> some View {
        let route = delivery.transcriptHashRoute(defaultHostID: activeHostID)
        return HStack(spacing: 8) {
            statusBadge(delivery.status)
            VStack(alignment: .leading, spacing: 1) {
                Text("\(delivery.issueKey ?? delivery.event ?? delivery.trigger) · \(delivery.signatureState) · \(formatTimestamp(delivery.receivedAt))")
                    .font(.caption2)
                    .lineLimit(1)
                if let detail = delivery.error ?? delivery.reason, !detail.isEmpty {
                    Text(detail)
                        .font(.caption2)
                        .foregroundStyle(delivery.error != nil ? Color.red : Color.secondary)
                        .lineLimit(2)
                }
            }
            Spacer()
            if let route {
                Button("Open") {
                    guard !appState.isLocked else { return }
                    cleanupAndDismiss()
                    onOpenRoute(route)
                }
                .font(.caption2.weight(.semibold))
                .buttonStyle(.bordered)
                .controlSize(.mini)
            }
        }
        .padding(.vertical, 2)
    }

    // MARK: - CI Builds Tab

    @ViewBuilder
    private var ciBuildsSection: some View {
        let builds = opsStore.filteredCiBuilds
        if opsStore.isLoading && builds.isEmpty {
            Section {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text("Loading CI builds…")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }
                .padding(.vertical, 10)
            }
        } else if builds.isEmpty {
            Section {
                VStack(spacing: 8) {
                    Image(systemName: "hammer")
                        .font(.title2)
                        .foregroundStyle(.secondary)
                    Text(opsStore.searchQuery.isEmpty ? "No agent CI builds watched." : "No matching CI builds.")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 18)
            }
            .accessibilityIdentifier("macOpsConsole.ciEmptyState")
        } else {
            Section {
                ForEach(builds) { build in
                    ciBuildRow(build)
                }
            } header: {
                Text("Agent CI Builds (\(builds.count))")
            }
            .accessibilityIdentifier("macOpsConsole.ciSection")
        }
    }

    private func ciBuildRow(_ build: OpsCiBuildWatchItem) -> some View {
        HStack(alignment: .center, spacing: 10) {
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    statusBadge(build.state.rawValue)
                    Text(build.repoName)
                        .font(.subheadline.weight(.semibold))
                        .lineLimit(1)
                    if let key = build.primaryBuildKey, !key.isEmpty {
                        Text(key)
                            .font(.caption2.monospaced().weight(.semibold))
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                    if let profile,
                       let badge = HostColorTagResolver.resolveBadge(
                           for: profile,
                           hostID: build.hostID,
                           hostLabel: build.hostLabel
                       ) {
                        MacHostColorBadgePill(badge: badge, compact: true)
                    } else if let hostLabel = build.hostLabel, !hostLabel.isEmpty {
                        Text(hostLabel)
                            .font(.caption2.weight(.semibold))
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1)
                            .background(Color(nsColor: .controlBackgroundColor), in: Capsule())
                            .foregroundStyle(.secondary)
                    }
                }
                Text("\(build.branch) · \(build.shortSha) · \(build.chatTitle)")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }

            Spacer(minLength: 8)

            Button {
                guard !appState.isLocked,
                      AppLockPolicy.allowsCiLogViewerPresentation(isLocked: appState.isLocked) else {
                    return
                }
                onOpenCiLogViewer(build.logViewerRequest)
            } label: {
                Label("View Logs", systemImage: "doc.text.magnifyingglass")
                    .font(.caption.weight(.semibold))
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.small)
            .tint(build.state == .failed ? .red : .accentColor)
            .disabled(appState.isLocked || build.state == .waiting || build.state == .noBuild)
            .accessibilityIdentifier("macOpsConsole.ci.viewLogs.\(build.watchID)")

            Button("Open Chat") {
                guard !appState.isLocked else { return }
                cleanupAndDismiss()
                onOpenRoute(build.chatRoute)
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .disabled(appState.isLocked)
        }
        .padding(.vertical, 4)
        .accessibilityIdentifier("macOpsConsole.ci.row.\(build.watchID)")
    }

    // MARK: - Formatting & Cleanup

    private func statusBadge(_ status: String) -> some View {
        let color: Color
        switch status.lowercased() {
        case "succeeded", "passed": color = .green
        case "failed", "rejected": color = .red
        case "running", "starting", "queued", "waiting": color = .accentColor
        case "skipped", "filtered", "throttled", "cancelled": color = .orange
        default: color = .secondary
        }
        return Text(status)
            .font(.caption2.monospaced().weight(.semibold))
            .padding(.horizontal, 6)
            .padding(.vertical, 1.5)
            .background(color.opacity(0.14), in: Capsule())
            .foregroundStyle(color)
    }

    private func formatTimestamp(_ epochMs: Int64) -> String {
        Date(timeIntervalSince1970: Double(epochMs) / 1000.0)
            .formatted(date: .abbreviated, time: .shortened)
    }

    private var lockedPlaceholder: some View {
        VStack(spacing: 10) {
            Image(systemName: "lock.fill")
                .font(.system(size: 32, weight: .semibold))
                .foregroundStyle(.secondary)
            Text("Unlock PocketAgent to access the Ops Console.")
                .font(.subheadline)
                .foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func resetTransientState() {
        jobPendingManualRun = nil
        expandedJobIDs.removeAll()
        expandedWebhookIDs.removeAll()
    }

    private func cleanupAndDismiss() {
        resetTransientState()
        opsStore.clearAll()
        onDismiss()
    }
}
#endif
