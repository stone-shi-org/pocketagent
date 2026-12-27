#if os(macOS)
import Combine
import LocalAuthentication
import PocketAgentCore
import SwiftUI

/// Native macOS 14+ Fleet Admin & PA-224 Device Approval view for `PocketAgentMac` (PA-403).
///
/// Shares Foundation-only `NativeDeviceApprovalClient` / `NativeFleetAdminClient` from
/// `PocketAgentCoreMac`, enforcing every PA-224 and PA-403 invariant on macOS:
/// - Touch ID / macOS account password (`LAContext`) required before approving/denying devices.
/// - 2-step destructive confirmation before sending `{ force }` ONLY to `/api/admin/restart`.
/// - Closed-enum agent CLI updater with live SSE progress.
/// - Zero-secret read-only LLM provider, Custom Claude, default model, and MCP health inspector.
/// - Strictly memory-only, wiped on server switch or window close.
public struct MacFleetAdminView: View {
    @ObservedObject var appState: MacAppState
    @StateObject private var deviceApprovalStore: NativeDeviceApprovalStore
    @StateObject private var fleetAdminStore: NativeFleetAdminStore

    @State private var selectedSection: MacAdminSection = .hosts
    @State private var nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)
    @State private var biometricError: String?
    @State private var isAuthenticating = false
    @State private var step1RestartHost: FleetAdminHostSummary?
    @State private var step2RestartHost: FleetAdminHostSummary?
    @State private var pendingForceRestart = false

    private let timer = Timer.publish(every: 1.0, on: .main, in: .common).autoconnect()

    private enum MacAdminSection: String, CaseIterable, Identifiable {
        case hosts = "Hosts"
        case clis = "Agent CLIs"
        case providers = "Providers & MCP"
        case deviceApproval = "Approve Device"

        var id: String { rawValue }
    }

    public init(appState: MacAppState) {
        self.appState = appState
        let cookieProvider = appState.cookieProvider
        _deviceApprovalStore = StateObject(
            wrappedValue: NativeDeviceApprovalStore(
                service: NativeDeviceApprovalClient(cookieProvider: cookieProvider)
            )
        )
        _fleetAdminStore = StateObject(
            wrappedValue: NativeFleetAdminStore(
                service: NativeFleetAdminClient(cookieProvider: cookieProvider)
            )
        )
    }

    private var profile: ServerProfile? {
        appState.serverStore.activeProfile
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Picker("Section", selection: $selectedSection) {
                    ForEach(MacAdminSection.allCases) { sec in
                        Text(sec.rawValue).tag(sec)
                    }
                }
                .pickerStyle(.segmented)
                .labelsHidden()

                Button {
                    Task { await refreshCurrent() }
                } label: {
                    Image(systemName: "arrow.clockwise")
                }
                .help("Refresh")
                .disabled(profile == nil)
            }

            Divider()

            ScrollView {
                VStack(alignment: .leading, spacing: 10) {
                    switch selectedSection {
                    case .hosts:
                        hostsContent
                    case .clis:
                        clisContent
                    case .providers:
                        providersContent
                    case .deviceApproval:
                        deviceApprovalContent
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.vertical, 4)
            }
        }
        .padding(12)
        .onReceive(timer) { date in
            nowMs = Int64(date.timeIntervalSince1970 * 1000)
        }
        .task(id: profile?.id) {
            deviceApprovalStore.handleServerSwitched()
            fleetAdminStore.handleServerSwitched()
            await refreshCurrent()
        }
        .onChange(of: selectedSection) { _, _ in
            Task { await refreshCurrent() }
        }
        .onDisappear {
            deviceApprovalStore.clearAll()
            fleetAdminStore.clearAll()
        }
        .alert(
            "Step 1 of 2: Restart \(step1RestartHost?.label ?? "")?",
            isPresented: Binding(
                get: { step1RestartHost != nil },
                set: { if !$0 { step1RestartHost = nil } }
            )
        ) {
            Button("Continue to Final Confirmation", role: .destructive) {
                let target = step1RestartHost
                step1RestartHost = nil
                step2RestartHost = target
            }
            Button("Cancel", role: .cancel) {
                step1RestartHost = nil
            }
        } message: {
            if let host = step1RestartHost {
                let blockers = host.drainState?.blockers.count ?? 0
                let sessions = host.runningSessions ?? 0
                Text("Target: \(host.label). Active sessions: \(sessions). Mid-turn blockers: \(blockers). Sending { force: \(pendingForceRestart ? "true" : "false") } only.")
            }
        }
        .alert(
            "Step 2 of 2: Confirm Restart of \(step2RestartHost?.label ?? "")",
            isPresented: Binding(
                get: { step2RestartHost != nil },
                set: { if !$0 { step2RestartHost = nil } }
            )
        ) {
            Button("Restart Now", role: .destructive) {
                guard let host = step2RestartHost else { return }
                step2RestartHost = nil
                Task {
                    _ = await fleetAdminStore.requestHostRestart(
                        profile: profile,
                        hostID: host.hubHostID,
                        targetHostName: host.label,
                        force: pendingForceRestart,
                        step1WarningReviewed: true,
                        step2DestructiveConfirmed: true
                    )
                }
            }
            Button("Cancel", role: .cancel) {
                step2RestartHost = nil
            }
        } message: {
            if let host = step2RestartHost {
                Text("This will send POST /api/admin/restart ({ force: \(pendingForceRestart ? "true" : "false") }) to \(host.label).")
            }
        }
    }

    private func refreshCurrent() async {
        guard let profile else { return }
        switch selectedSection {
        case .hosts:
            await fleetAdminStore.refreshHosts(profile: profile)
        case .clis:
            if fleetAdminStore.hosts.isEmpty {
                await fleetAdminStore.refreshHosts(profile: profile)
            }
            await fleetAdminStore.refreshAgentCLIs(profile: profile, hostID: fleetAdminStore.selectedHostID)
        case .providers:
            if fleetAdminStore.hosts.isEmpty {
                await fleetAdminStore.refreshHosts(profile: profile)
            }
            await fleetAdminStore.refreshProvidersAndMCP(profile: profile, hostID: fleetAdminStore.selectedHostID)
        case .deviceApproval:
            await deviceApprovalStore.loadActiveSessions(profile: profile)
        }
    }

    // MARK: - Hosts

    @ViewBuilder
    private var hostsContent: some View {
        if let err = fleetAdminStore.errorMessage {
            Text(err).font(.caption).foregroundStyle(.red)
        }
        if let notice = fleetAdminStore.noticeMessage {
            Text(notice).font(.caption).foregroundStyle(.green)
        }
        ForEach(fleetAdminStore.hosts) { host in
            VStack(alignment: .leading, spacing: 4) {
                HStack {
                    Circle()
                        .fill(host.online ? Color.green : Color.red)
                        .frame(width: 8, height: 8)
                    Text(host.label).font(.subheadline.weight(.semibold))
                    if let version = host.version {
                        Text("v\(version)").font(.caption.monospaced()).foregroundStyle(.secondary)
                    }
                    Spacer()
                    if host.versionStatus == .incompatible {
                        Text("Protocol Incompatible").font(.caption2.weight(.semibold)).foregroundStyle(.red)
                    } else if host.versionStatus == .behind {
                        Text("Update Available").font(.caption2.weight(.semibold)).foregroundStyle(.orange)
                    }
                }
                HStack(spacing: 10) {
                    if let sessions = host.runningSessions {
                        Text("\(sessions) active session\(sessions == 1 ? "" : "s")")
                            .font(.caption).foregroundStyle(.secondary)
                    }
                    if let drain = host.drainState {
                        Text(drain.isBlocked ? "\(drain.blockers.count) drain blocker(s)" : "Drain ready")
                            .font(.caption)
                            .foregroundStyle(drain.isBlocked ? .orange : .green)
                    }
                    Spacer()
                    if host.online && host.enabled {
                        Button("Drain & Restart…") {
                            pendingForceRestart = host.drainState?.isBlocked == true
                            step1RestartHost = host
                        }
                        .controlSize(.small)
                        .disabled(host.drainState?.restartSupported == false)
                    }
                }
            }
            .padding(8)
            .background(.quaternary.opacity(0.45), in: RoundedRectangle(cornerRadius: 8))
        }
    }

    // MARK: - Agent CLIs

    @ViewBuilder
    private var clisContent: some View {
        if let err = fleetAdminStore.errorMessage {
            Text(err).font(.caption).foregroundStyle(.red)
        }
        ForEach(fleetAdminStore.cliStatuses) { cli in
            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    Text("\(cli.displayName) (\(cli.id.rawValue))")
                        .font(.subheadline.weight(.medium))
                    Text("Installed: \(cli.installedVersion ?? (cli.available ? "present" : "none")) · Latest: \(cli.latestVersion ?? "—") · \(cli.setupState.displayLabel)")
                        .font(.caption).foregroundStyle(.secondary)
                }
                Spacer()
                Button(cli.primaryAction.displayLabel) {
                    fleetAdminStore.startAgentCLIInstallOrUpdate(
                        profile: profile,
                        hostID: fleetAdminStore.selectedHostID,
                        cliID: cli.id,
                        action: cli.primaryAction
                    )
                }
                .controlSize(.small)
                .disabled(!cli.isInstallSupported || fleetAdminStore.activeInstallJob?.isRunning == true)
            }
            .padding(8)
            .background(.quaternary.opacity(0.45), in: RoundedRectangle(cornerRadius: 8))
        }
        if let job = fleetAdminStore.activeInstallJob {
            VStack(alignment: .leading, spacing: 4) {
                Text("\(job.action.displayLabel) \(job.cliID.defaultDisplayName): \(job.isRunning ? "Running…" : (job.finishedOK == true ? "Done" : "Failed"))")
                    .font(.caption.weight(.semibold))
                if let last = job.logLines.last {
                    Text(last).font(.caption2.monospaced()).foregroundStyle(.secondary)
                }
            }
            .padding(8)
            .background(.quaternary.opacity(0.45), in: RoundedRectangle(cornerRadius: 8))
        }
    }

    // MARK: - Zero-Secret Providers & MCP

    @ViewBuilder
    private var providersContent: some View {
        Text("Zero-secret read-only view. API keys, bearer tokens, and webhook secrets are never displayed, cached, or logged.")
            .font(.caption)
            .foregroundStyle(.secondary)

        if let snap = fleetAdminStore.providersHealth {
            if !snap.mcpServers.isEmpty {
                Text("Outbound MCP Servers").font(.caption.weight(.semibold))
                ForEach(snap.mcpServers) { mcp in
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(mcp.name).font(.subheadline.weight(.medium))
                            Text("\(mcp.healthState.displayLabel) · \(mcp.toolCount) tools · \(mcp.authBadgeLabel)")
                                .font(.caption).foregroundStyle(.secondary)
                        }
                        Spacer()
                    }
                    .padding(6)
                    .background(.quaternary.opacity(0.45), in: RoundedRectangle(cornerRadius: 6))
                }
            }

            if !snap.providers.isEmpty {
                Text("LLM Providers").font(.caption.weight(.semibold))
                ForEach(snap.providers) { p in
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("\(p.label) (\(p.kind))").font(.subheadline.weight(.medium))
                            Text("\(p.healthStatus.displayLabel) · \(p.hasApiKey ? "Key stored (hidden)" : "No key") · \(p.baseUrl)")
                                .font(.caption).foregroundStyle(.secondary)
                        }
                        Spacer()
                    }
                    .padding(6)
                    .background(.quaternary.opacity(0.45), in: RoundedRectangle(cornerRadius: 6))
                }
            }

            if !snap.customClaudeProfiles.isEmpty {
                Text("Custom Claude Profiles").font(.caption.weight(.semibold))
                ForEach(snap.customClaudeProfiles) { c in
                    VStack(alignment: .leading, spacing: 2) {
                        Text(c.name).font(.subheadline.weight(.medium))
                        Text("Default: \(c.defaultModel) · \(c.models.count) models · API key hidden")
                            .font(.caption).foregroundStyle(.secondary)
                    }
                    .padding(6)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(.quaternary.opacity(0.45), in: RoundedRectangle(cornerRadius: 6))
                }
            }
        }
    }

    // MARK: - PA-224 Device Approval

    @ViewBuilder
    private var deviceApprovalContent: some View {
        if let notice = deviceApprovalStore.noticeMessage {
            Text(notice).font(.caption).foregroundStyle(.green)
        }
        if let err = biometricError ?? deviceApprovalStore.errorMessage {
            Text(err).font(.caption).foregroundStyle(.red)
        }

        if let pending = deviceApprovalStore.pendingRequest {
            let expired = pending.isExpired(at: nowMs)
            VStack(alignment: .leading, spacing: 6) {
                HStack {
                    Text(pending.deviceLabel).font(.headline)
                    Spacer()
                    Text(expired ? "Expired" : "Expires in \(pending.remainingText(at: nowMs))")
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(expired ? .red : .orange)
                }
                Text("Code: \(pending.userCode) · IP: \(pending.ip)")
                    .font(.caption.monospaced())
                HStack(spacing: 8) {
                    Button("Approve with Touch ID / Password") {
                        Task { await confirmMacDeviceDecision(.approve, pending: pending) }
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(expired || isAuthenticating || deviceApprovalStore.isSubmittingDecision)

                    Button("Deny", role: .destructive) {
                        Task { await confirmMacDeviceDecision(.deny, pending: pending) }
                    }
                    .disabled(expired || isAuthenticating || deviceApprovalStore.isSubmittingDecision)

                    Button("Cancel") {
                        deviceApprovalStore.cancelPendingReview()
                    }
                }
            }
            .padding(10)
            .background(.quaternary.opacity(0.45), in: RoundedRectangle(cornerRadius: 8))
        } else {
            HStack(spacing: 8) {
                TextField(
                    "XXXX-XXXX",
                    text: Binding(
                        get: { deviceApprovalStore.codeInput },
                        set: { deviceApprovalStore.updateCodeInput($0) }
                    )
                )
                .textFieldStyle(.roundedBorder)
                .font(.body.monospaced())
                Button("Review Device") {
                    Task { await deviceApprovalStore.lookup(profile: profile) }
                }
                .disabled(!DeviceApprovalCodeFormatter.isLookupReady(deviceApprovalStore.codeInput))
            }
        }
    }

    private func confirmMacDeviceDecision(
        _ decision: DeviceApprovalDecision,
        pending: DeviceAuthPendingRequestDTO
    ) async {
        let context = LAContext()
        var err: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &err) else {
            biometricError = err?.localizedDescription ?? "macOS authentication is required to approve or deny devices."
            return
        }
        isAuthenticating = true
        biometricError = nil
        defer { isAuthenticating = false }
        let reason = decision == .approve
            ? "Approve PocketAgent sign-in for \(pending.deviceLabel) (\(pending.userCode))."
            : "Deny PocketAgent sign-in for \(pending.deviceLabel) (\(pending.userCode))."
        do {
            let ok = try await context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason)
            guard ok else { return }
            if decision == .approve {
                _ = await deviceApprovalStore.approvePending(
                    profile: profile,
                    explicitHumanAction: true,
                    biometricAuthenticated: true
                )
            } else {
                _ = await deviceApprovalStore.denyPending(
                    profile: profile,
                    explicitHumanAction: true,
                    biometricAuthenticated: true
                )
            }
        } catch {
            biometricError = error.localizedDescription
        }
    }
}
#endif
