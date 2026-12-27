#if canImport(UIKit)
import PocketAgentCore
import SwiftUI

public enum NativeOpsConsoleTab: String, CaseIterable, Identifiable, Sendable {
    case cron
    case webhooks
    case ciBuilds

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .cron: return "Cron Jobs"
        case .webhooks: return "Webhooks"
        case .ciBuilds: return "CI Builds"
        }
    }
}

/// Native SwiftUI Cron, Webhook & CI Build Ops Console (PA-395).
///
/// Backed by existing `GET /api/cron/jobs`, `GET /api/cron/jobs/:id/runs`,
/// `PATCH /api/cron/jobs/:id`, `POST /api/cron/jobs/:id/run`, `GET /api/webhooks`,
/// `GET /api/webhooks/:id/deliveries`, and `GET [/api/hub]/api/ci/agent-builds`.
///
/// Security & privacy invariants:
/// - Pause/resume sends strictly `{"enabled": <Bool>}` — never modifies `skipPermissions`.
/// - Persistently discloses `skipPermissionsEnabled` on every job and webhook row.
/// - Manual job triggers ALWAYS require an explicit confirmation dialog.
/// - Never reveals, fetches, or rotates webhook secrets or bearer tokens.
/// - Strictly memory-only: clears immediately on dismiss, App Lock, logout, or server switch.
public struct NativeCronWebhooksView: View {
    @ObservedObject public var opsStore: NativeOpsConsoleStore
    @ObservedObject public var appLock: AppLockManager

    public let profile: ServerProfile?
    public let availableHosts: [FleetHostItem]
    public let initialHostID: String?
    public let initialTab: NativeOpsConsoleTab
    public let onOpenCiLogViewer: (CiLogViewerRequest) -> Void
    public let onOpenRoute: (String) -> Void
    public let onDismiss: () -> Void

    @State private var activeTab: NativeOpsConsoleTab
    @State private var activeHostID: String?
    @State private var expandedJobIDs: Set<String> = []
    @State private var expandedWebhookIDs: Set<String> = []
    @State private var jobPendingManualRun: OpsCronJobItem?

    public init(
        opsStore: NativeOpsConsoleStore,
        appLock: AppLockManager,
        profile: ServerProfile?,
        availableHosts: [FleetHostItem] = [],
        initialHostID: String? = nil,
        initialTab: NativeOpsConsoleTab = .cron,
        onOpenCiLogViewer: @escaping (CiLogViewerRequest) -> Void,
        onOpenRoute: @escaping (String) -> Void,
        onDismiss: @escaping () -> Void
    ) {
        self.opsStore = opsStore
        self.appLock = appLock
        self.profile = profile
        self.availableHosts = availableHosts
        self.initialHostID = initialHostID
        self.initialTab = initialTab
        self.onOpenCiLogViewer = onOpenCiLogViewer
        self.onOpenRoute = onOpenRoute
        self.onDismiss = onDismiss
        _activeTab = State(initialValue: initialTab)
        _activeHostID = State(initialValue: initialHostID)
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
        if let match = availableHosts.first(where: { $0.id == activeHostID }) {
            return match.label
        }
        return activeHostID
    }

    public var body: some View {
        NavigationStack {
            Group {
                if appLock.isLocked {
                    lockedPlaceholder
                } else {
                    VStack(spacing: 0) {
                        tabStripBar
                        opsListBody
                    }
                }
            }
            .navigationTitle("Ops Console")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button {
                        guard !appLock.isLocked else { return }
                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                        Task {
                            await opsStore.refresh(profile: profile, hostID: activeHostID)
                        }
                    } label: {
                        if opsStore.isLoading {
                            ProgressView().controlSize(.small)
                        } else {
                            Image(systemName: "arrow.clockwise")
                        }
                    }
                    .disabled(appLock.isLocked || opsStore.isLoading)
                    .accessibilityLabel("Refresh Ops Console")
                    .accessibilityIdentifier("opsConsole.refreshButton")
                }

                ToolbarItemGroup(placement: .topBarTrailing) {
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
                            HStack(spacing: 4) {
                                Image(systemName: "server.rack")
                                    .font(.caption)
                                Text(selectedHostLabel)
                                    .font(.caption.weight(.semibold))
                                    .lineLimit(1)
                            }
                        }
                        .accessibilityIdentifier("opsConsole.hostPicker")
                    }

                    Button("Done") {
                        cleanupAndDismiss()
                    }
                    .fontWeight(.semibold)
                    .accessibilityIdentifier("opsConsole.doneButton")
                }
            }
            .searchable(
                text: $opsStore.searchQuery,
                placement: .navigationBarDrawer(displayMode: .always),
                prompt: "Filter jobs, webhooks, or CI builds"
            )
        }
        .tint(PocketTheme.accent)
        .preferredColorScheme(.light)
        .accessibilityIdentifier("opsConsole.sheet")
        .confirmationDialog(
            "Run \"\(jobPendingManualRun?.name ?? "")\" now?",
            isPresented: Binding(
                get: { jobPendingManualRun != nil && !appLock.isLocked },
                set: { if !$0 { jobPendingManualRun = nil } }
            ),
            titleVisibility: .visible
        ) {
            if let job = jobPendingManualRun {
                Button("Run Job Now") {
                    jobPendingManualRun = nil
                    HapticsManager.shared.trigger(.warning, isLocked: appLock.isLocked)
                    Task {
                        if await opsStore.triggerManualCronRun(
                            jobID: job.id,
                            explicitUserConfirmed: true,
                            profile: profile
                        ) != nil {
                            expandedJobIDs.insert(job.id)
                        }
                    }
                }
                .accessibilityIdentifier("opsConsole.confirmManualRunButton")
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
            guard AppLockPolicy.allowsOpsConsolePresentation(isLocked: appLock.isLocked) else {
                cleanupAndDismiss()
                return
            }
            await opsStore.refresh(profile: profile, hostID: activeHostID)
        }
        .onChange(of: appLock.isLocked) { _, locked in
            if locked {
                jobPendingManualRun = nil
                cleanupAndDismiss()
            }
        }
        .onDisappear {
            jobPendingManualRun = nil
            opsStore.clearAll()
        }
    }

    // MARK: - Segmented Tab Strip

    private var tabStripBar: some View {
        VStack(spacing: 0) {
            Picker("Section", selection: $activeTab) {
                Text("Cron (\(opsStore.cronJobs.count))").tag(NativeOpsConsoleTab.cron)
                Text("Webhooks (\(opsStore.webhooks.count))").tag(NativeOpsConsoleTab.webhooks)
                Text("CI (\(opsStore.ciBuilds.count))").tag(NativeOpsConsoleTab.ciBuilds)
            }
            .pickerStyle(.segmented)
            .padding(.horizontal, 14)
            .padding(.vertical, 8)
            .accessibilityIdentifier("opsConsole.tabPicker")
        }
        .background(PocketTheme.background)
        .overlay(alignment: .bottom) {
            Rectangle().fill(PocketTheme.border).frame(height: 0.5)
        }
    }

    // MARK: - List Body

    private var opsListBody: some View {
        List {
            if let feedback = opsStore.actionFeedback {
                Section {
                    HStack(spacing: 8) {
                        Image(systemName: "info.circle.fill")
                            .foregroundStyle(PocketTheme.accent)
                        Text(feedback)
                            .font(.footnote)
                            .foregroundStyle(PocketTheme.text)
                        Spacer()
                        Button {
                            opsStore.clearActionFeedback()
                        } label: {
                            Image(systemName: "xmark")
                                .font(.caption2.weight(.bold))
                                .foregroundStyle(PocketTheme.textDim)
                        }
                        .buttonStyle(.plain)
                    }
                }
                .accessibilityIdentifier("opsConsole.feedbackBanner")
            }

            if let error = opsStore.errorMessage {
                Section {
                    HStack(alignment: .top, spacing: 8) {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .foregroundStyle(PocketTheme.danger)
                        Text(error)
                            .font(.footnote)
                            .foregroundStyle(PocketTheme.danger)
                    }
                }
                .accessibilityIdentifier("opsConsole.errorBanner")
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
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(PocketTheme.elevated)
        .refreshable {
            guard !appLock.isLocked else { return }
            HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
            await opsStore.refresh(profile: profile, hostID: activeHostID)
        }
        .accessibilityIdentifier("opsConsole.list")
    }

    // MARK: - Hub Explicit Host Selection Prompt

    @ViewBuilder
    private func hubHostSelectionSection(kindLabel: String) -> some View {
        Section {
            VStack(spacing: 10) {
                Image(systemName: "server.rack")
                    .font(.title2)
                    .foregroundStyle(PocketTheme.accent)
                Text("Select a Hub host")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(PocketTheme.text)
                Text("Choose which backend host to inspect \(kindLabel) on. Hub mode never queries the Hub server itself for per-host automation.")
                    .font(.caption)
                    .foregroundStyle(PocketTheme.textDim)
                    .multilineTextAlignment(.center)
                if enabledHosts.isEmpty {
                    Text("No enabled Hub hosts are loaded yet. Open a host from Home or Full Web View first.")
                        .font(.caption2)
                        .foregroundStyle(PocketTheme.textDim)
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
                            .foregroundStyle(PocketTheme.accent)
                        Text(host.label)
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(PocketTheme.text)
                        Spacer()
                        Image(systemName: "chevron.right")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(PocketTheme.textDim)
                    }
                }
                .accessibilityIdentifier("opsConsole.selectHost.\(host.id)")
            }
        } header: {
            Text("Host Required")
        }
        .accessibilityIdentifier("opsConsole.hostSelectionRequired")
    }

    private func selectHost(_ hostID: String) {
        guard !appLock.isLocked else { return }
        activeHostID = hostID
        expandedJobIDs.removeAll()
        expandedWebhookIDs.removeAll()
        Task {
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
                HStack(spacing: 10) {
                    ProgressView()
                    Text("Loading scheduled jobs…")
                        .font(.subheadline)
                        .foregroundStyle(PocketTheme.textDim)
                }
                .padding(.vertical, 10)
            }
        } else if jobs.isEmpty {
            Section {
                VStack(spacing: 8) {
                    Image(systemName: "clock")
                        .font(.title2)
                        .foregroundStyle(PocketTheme.textDim)
                    Text(opsStore.searchQuery.isEmpty ? "No scheduled cron jobs." : "No matching cron jobs.")
                        .font(.subheadline)
                        .foregroundStyle(PocketTheme.textDim)
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 18)
            }
            .accessibilityIdentifier("opsConsole.cronEmptyState")
        } else {
            Section {
                ForEach(jobs) { job in
                    cronJobRow(job)
                }
            } header: {
                Text("Scheduled Jobs (\(jobs.count))")
            } footer: {
                Text("Pause/Resume changes only the job's enabled state and never alters skip-permissions. Manual runs always require explicit confirmation.")
            }
            .accessibilityIdentifier("opsConsole.cronSection")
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
                    .fill(job.enabled ? PocketTheme.ok : PocketTheme.borderStrong)
                    .frame(width: 9, height: 9)
                    .padding(.top, 5)

                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                        Text(job.name)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(PocketTheme.text)
                            .lineLimit(1)

                        Text(job.enabled ? "Active" : "Paused")
                            .font(.caption2.weight(.semibold))
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1.5)
                            .background(
                                (job.enabled ? PocketTheme.ok : PocketTheme.textDim).opacity(0.14),
                                in: Capsule()
                            )
                            .foregroundStyle(job.enabled ? PocketTheme.ok : PocketTheme.textDim)

                        if job.skipPermissionsEnabled {
                            Text("Auto-approve")
                                .font(.caption2.weight(.semibold))
                                .padding(.horizontal, 6)
                                .padding(.vertical, 1.5)
                                .background(PocketTheme.warn.opacity(0.16), in: Capsule())
                                .foregroundStyle(PocketTheme.warn)
                        }
                    }

                    Text("\(job.cronExpr) · \(job.timeZone)")
                        .font(.caption.monospaced())
                        .foregroundStyle(PocketTheme.textDim)
                        .lineLimit(1)

                    HStack(spacing: 6) {
                        Text(job.agentDisplayName)
                            .font(.caption)
                            .foregroundStyle(PocketTheme.textDim)
                        if !job.workspaceLabel.isEmpty {
                            Text("· \(job.workspaceLabel)")
                                .font(.caption)
                                .foregroundStyle(PocketTheme.textDim)
                                .lineLimit(1)
                        }
                        if let vaultName = job.docWorkspaceName, !vaultName.isEmpty {
                            Label(vaultName, systemImage: "book.closed")
                                .font(.caption2.weight(.medium))
                                .foregroundStyle(PocketTheme.accent)
                        }
                    }

                    HStack(spacing: 8) {
                        if let nextMs = job.nextRunAt, job.enabled {
                            Text("Next: \(formatTimestamp(nextMs))")
                                .font(.caption2)
                                .foregroundStyle(PocketTheme.textDim)
                        }
                        if let lastStatus = job.lastRunStatus {
                            statusBadge(lastStatus)
                        }
                    }

                    if let lastError = job.lastError, !lastError.isEmpty {
                        Text(lastError)
                            .font(.caption2)
                            .foregroundStyle(PocketTheme.danger)
                            .lineLimit(2)
                    }
                }
            }

            HStack(spacing: 8) {
                Button {
                    guard !appLock.isLocked else { return }
                    HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                    Task {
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
                .tint(job.enabled ? PocketTheme.warn : PocketTheme.ok)
                .disabled(appLock.isLocked || isMutating)
                .accessibilityIdentifier("opsConsole.cron.toggle.\(job.id)")

                Button {
                    guard !appLock.isLocked else { return }
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    jobPendingManualRun = job
                } label: {
                    Label("Run Now", systemImage: "play.fill")
                        .font(.caption.weight(.semibold))
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
                .tint(PocketTheme.accent)
                .disabled(appLock.isLocked || isMutating)
                .accessibilityIdentifier("opsConsole.cron.runNow.\(job.id)")

                Spacer(minLength: 4)

                Button {
                    guard !appLock.isLocked else { return }
                    HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                    if isExpanded {
                        expandedJobIDs.remove(job.id)
                    } else {
                        expandedJobIDs.insert(job.id)
                        Task {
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
                    .foregroundStyle(PocketTheme.accent)
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("opsConsole.cron.history.\(job.id)")
            }

            if isExpanded {
                VStack(alignment: .leading, spacing: 6) {
                    Divider()
                    if isLoadingRuns && runs.isEmpty {
                        HStack(spacing: 8) {
                            ProgressView().controlSize(.mini)
                            Text("Loading recent runs…")
                                .font(.caption)
                                .foregroundStyle(PocketTheme.textDim)
                        }
                    } else if runs.isEmpty {
                        Text("No runs recorded yet.")
                            .font(.caption)
                            .foregroundStyle(PocketTheme.textDim)
                    } else {
                        ForEach(runs.prefix(8)) { run in
                            cronRunSubrow(run)
                        }
                    }
                }
                .padding(.top, 2)
            }
        }
        .padding(.vertical, 4)
        .accessibilityIdentifier("opsConsole.cron.row.\(job.id)")
    }

    private func cronRunSubrow(_ run: OpsCronRunItem) -> some View {
        let route = run.transcriptHashRoute(hostID: activeHostID)
        return HStack(spacing: 8) {
            statusBadge(run.status)
            VStack(alignment: .leading, spacing: 1) {
                Text("\(run.trigger.capitalized) · \(formatTimestamp(run.startedAt))")
                    .font(.caption2)
                    .foregroundStyle(PocketTheme.text)
                if let err = run.error, !err.isEmpty {
                    Text(err)
                        .font(.caption2)
                        .foregroundStyle(PocketTheme.danger)
                        .lineLimit(2)
                }
            }
            Spacer()
            if let route {
                Button("Open") {
                    guard !appLock.isLocked else { return }
                    cleanupAndDismiss()
                    onOpenRoute(route)
                }
                .font(.caption2.weight(.semibold))
                .foregroundStyle(PocketTheme.accent)
                .buttonStyle(.plain)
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
                HStack(spacing: 10) {
                    ProgressView()
                    Text("Loading webhooks…")
                        .font(.subheadline)
                        .foregroundStyle(PocketTheme.textDim)
                }
                .padding(.vertical, 10)
            }
        } else if hooks.isEmpty {
            Section {
                VStack(spacing: 8) {
                    Image(systemName: "arrow.down.left.circle")
                        .font(.title2)
                        .foregroundStyle(PocketTheme.textDim)
                    Text(opsStore.searchQuery.isEmpty ? "No inbound webhooks configured." : "No matching webhooks.")
                        .font(.subheadline)
                        .foregroundStyle(PocketTheme.textDim)
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 18)
            }
            .accessibilityIdentifier("opsConsole.webhooksEmptyState")
        } else {
            Section {
                ForEach(hooks) { hook in
                    webhookRow(hook)
                }
            } header: {
                Text("Inbound Webhooks (\(hooks.count))")
            } footer: {
                Text("Read-only inspection. Webhook HMAC secrets and bearer tokens are never fetched or revealed here.")
            }
            .accessibilityIdentifier("opsConsole.webhooksSection")
        }
    }

    private func webhookRow(_ hook: OpsWebhookItem) -> some View {
        let isExpanded = expandedWebhookIDs.contains(hook.id)
        let deliveries = opsStore.deliveriesByWebhookID[hook.id] ?? []
        let isLoadingDeliveries = opsStore.loadingDeliveriesWebhookIDs.contains(hook.id)

        return VStack(alignment: .leading, spacing: 7) {
            HStack(alignment: .top, spacing: 8) {
                Circle()
                    .fill(hook.enabled ? PocketTheme.ok : PocketTheme.borderStrong)
                    .frame(width: 9, height: 9)
                    .padding(.top, 5)

                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                        Text(hook.name)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(PocketTheme.text)
                            .lineLimit(1)

                        Text(hook.type)
                            .font(.caption2.monospaced().weight(.semibold))
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1.5)
                            .background(PocketTheme.accent.opacity(0.12), in: Capsule())
                            .foregroundStyle(PocketTheme.accent)

                        if hook.skipPermissionsEnabled {
                            Text("Auto-approve")
                                .font(.caption2.weight(.semibold))
                                .padding(.horizontal, 6)
                                .padding(.vertical, 1.5)
                                .background(PocketTheme.warn.opacity(0.16), in: Capsule())
                                .foregroundStyle(PocketTheme.warn)
                        }
                    }

                    Text("\(hook.deliveryPath) · \(hook.authMode.uppercased())")
                        .font(.caption.monospaced())
                        .foregroundStyle(PocketTheme.textDim)
                        .lineLimit(1)

                    HStack(spacing: 8) {
                        Text("\(hook.deliveryCounts.ran) ran")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(PocketTheme.ok)
                        Text("\(hook.deliveryCounts.filtered) filtered")
                            .font(.caption2)
                            .foregroundStyle(PocketTheme.textDim)
                        if hook.deliveryCounts.rejected > 0 {
                            Text("\(hook.deliveryCounts.rejected) rejected")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(PocketTheme.danger)
                        }
                        if hook.deliveryCounts.queued > 0 {
                            Text("\(hook.deliveryCounts.queued) queued")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(PocketTheme.warn)
                        }
                    }
                }
            }

            HStack {
                if let lastStatus = hook.lastDeliveryStatus {
                    statusBadge(lastStatus)
                }
                if let lastAt = hook.lastDeliveryAt {
                    Text(formatTimestamp(lastAt))
                        .font(.caption2)
                        .foregroundStyle(PocketTheme.textDim)
                }
                Spacer()
                Button {
                    guard !appLock.isLocked else { return }
                    HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                    if isExpanded {
                        expandedWebhookIDs.remove(hook.id)
                    } else {
                        expandedWebhookIDs.insert(hook.id)
                        Task {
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
                    .foregroundStyle(PocketTheme.accent)
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("opsConsole.webhook.deliveries.\(hook.id)")
            }

            if isExpanded {
                VStack(alignment: .leading, spacing: 6) {
                    Divider()
                    if isLoadingDeliveries && deliveries.isEmpty {
                        HStack(spacing: 8) {
                            ProgressView().controlSize(.mini)
                            Text("Loading recent deliveries…")
                                .font(.caption)
                                .foregroundStyle(PocketTheme.textDim)
                        }
                    } else if deliveries.isEmpty {
                        Text("No deliveries recorded yet.")
                            .font(.caption)
                            .foregroundStyle(PocketTheme.textDim)
                    } else {
                        ForEach(deliveries.prefix(8)) { delivery in
                            webhookDeliverySubrow(delivery)
                        }
                    }
                }
                .padding(.top, 2)
            }
        }
        .padding(.vertical, 4)
        .accessibilityIdentifier("opsConsole.webhook.row.\(hook.id)")
    }

    private func webhookDeliverySubrow(_ delivery: OpsWebhookDeliveryItem) -> some View {
        let route = delivery.transcriptHashRoute(defaultHostID: activeHostID)
        return HStack(spacing: 8) {
            statusBadge(delivery.status)
            VStack(alignment: .leading, spacing: 1) {
                Text("\(delivery.issueKey ?? delivery.event ?? delivery.trigger) · \(formatTimestamp(delivery.receivedAt))")
                    .font(.caption2)
                    .foregroundStyle(PocketTheme.text)
                    .lineLimit(1)
                if let detail = delivery.error ?? delivery.reason, !detail.isEmpty {
                    Text(detail)
                        .font(.caption2)
                        .foregroundStyle(delivery.error != nil ? PocketTheme.danger : PocketTheme.textDim)
                        .lineLimit(2)
                }
            }
            Spacer()
            if let route {
                Button("Open") {
                    guard !appLock.isLocked else { return }
                    cleanupAndDismiss()
                    onOpenRoute(route)
                }
                .font(.caption2.weight(.semibold))
                .foregroundStyle(PocketTheme.accent)
                .buttonStyle(.plain)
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
                HStack(spacing: 10) {
                    ProgressView()
                    Text("Loading CI builds…")
                        .font(.subheadline)
                        .foregroundStyle(PocketTheme.textDim)
                }
                .padding(.vertical, 10)
            }
        } else if builds.isEmpty {
            Section {
                VStack(spacing: 8) {
                    Image(systemName: "hammer")
                        .font(.title2)
                        .foregroundStyle(PocketTheme.textDim)
                    Text(opsStore.searchQuery.isEmpty ? "No agent CI builds watched." : "No matching CI builds.")
                        .font(.subheadline)
                        .foregroundStyle(PocketTheme.textDim)
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 18)
            }
            .accessibilityIdentifier("opsConsole.ciEmptyState")
        } else {
            Section {
                ForEach(builds) { build in
                    ciBuildRow(build)
                }
            } header: {
                Text("Agent CI Builds (\(builds.count))")
            }
            .accessibilityIdentifier("opsConsole.ciSection")
        }
    }

    private func ciBuildRow(_ build: OpsCiBuildWatchItem) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                statusBadge(build.state.rawValue)
                Text(build.repoName)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(PocketTheme.text)
                    .lineLimit(1)
                if let key = build.primaryBuildKey, !key.isEmpty {
                    Text(key)
                        .font(.caption2.monospaced().weight(.semibold))
                        .foregroundStyle(PocketTheme.textDim)
                        .lineLimit(1)
                }
                Spacer()
                if let hostLabel = build.hostLabel, !hostLabel.isEmpty {
                    Text(hostLabel)
                        .font(.caption2.weight(.semibold))
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1.5)
                        .background(PocketTheme.elevated, in: Capsule())
                        .foregroundStyle(PocketTheme.textDim)
                }
            }

            Text("\(build.branch) · \(build.shortSha) · \(build.chatTitle)")
                .font(.caption)
                .foregroundStyle(PocketTheme.textDim)
                .lineLimit(1)

            HStack(spacing: 8) {
                Button {
                    guard !appLock.isLocked else { return }
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    onOpenCiLogViewer(build.logViewerRequest)
                } label: {
                    Label("View Logs", systemImage: "doc.text.magnifyingglass")
                        .font(.caption.weight(.semibold))
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
                .tint(build.state == .failed ? PocketTheme.danger : PocketTheme.accent)
                .disabled(appLock.isLocked || build.state == .waiting || build.state == .noBuild)
                .accessibilityIdentifier("opsConsole.ci.viewLogs.\(build.watchID)")

                Button {
                    guard !appLock.isLocked else { return }
                    cleanupAndDismiss()
                    onOpenRoute(build.chatRoute)
                } label: {
                    Text("Open Chat")
                        .font(.caption.weight(.medium))
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(appLock.isLocked)
            }
        }
        .padding(.vertical, 4)
        .accessibilityIdentifier("opsConsole.ci.row.\(build.watchID)")
    }

    // MARK: - Formatting & Shared Components

    private func statusBadge(_ status: String) -> some View {
        let color: Color
        switch status.lowercased() {
        case "succeeded", "passed": color = PocketTheme.ok
        case "failed", "rejected": color = PocketTheme.danger
        case "running", "starting", "queued", "waiting": color = PocketTheme.accent
        case "skipped", "filtered", "throttled", "cancelled": color = PocketTheme.warn
        default: color = PocketTheme.textDim
        }
        return Text(status)
            .font(.caption2.monospaced().weight(.semibold))
            .padding(.horizontal, 6)
            .padding(.vertical, 1.5)
            .background(color.opacity(0.14), in: Capsule())
            .foregroundStyle(color)
    }

    private func formatTimestamp(_ epochMs: Int64) -> String {
        let date = Date(timeIntervalSince1970: Double(epochMs) / 1000.0)
        return Self.shortDateFormatter.string(from: date)
    }

    private static let shortDateFormatter: DateFormatter = {
        let f = DateFormatter()
        f.dateStyle = .short
        f.timeStyle = .short
        return f
    }()

    private var lockedPlaceholder: some View {
        VStack(spacing: 12) {
            Image(systemName: "lock.fill")
                .font(.system(size: 32, weight: .semibold))
                .foregroundStyle(PocketTheme.textDim)
            Text("Unlock PocketAgent to access the Ops Console.")
                .font(.subheadline)
                .foregroundStyle(PocketTheme.textDim)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(PocketTheme.elevated)
    }

    private func cleanupAndDismiss() {
        opsStore.clearAll()
        onDismiss()
    }
}
#endif
