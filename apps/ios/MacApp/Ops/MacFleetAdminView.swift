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
/// - Closed-enum agent CLI updater (`claude`, `codex`, `opencode`, `agy`, `pi`) with explicit
///   Hub host picker, visible target host label, and live SSE progress.
/// - Zero-secret read-only LLM provider, Custom Claude, default model, and MCP health inspector.
/// - Strictly memory-only: wiped immediately on logout (`appState.authLogoutSequence` /
///   `appState.isAuthenticated == false`), server switch, server delete, or window close.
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

    private var enabledHubHosts: [FleetAdminHostSummary] {
        fleetAdminStore.hosts.filter { $0.enabled && $0.hubHostID != nil }
    }

    private var targetHostDisplayName: String {
        if let selected = fleetAdminStore.selectedHostSummary {
            return selected.label
        }
        if let hostID = fleetAdminStore.selectedHostID, !hostID.isEmpty {
            return hostID
        }
        return profile?.name ?? "No server selected"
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
                .disabled(profile == nil || !appState.isAuthenticated)
            }

            Divider()

            if !appState.isAuthenticated {
                VStack(alignment: .leading, spacing: 6) {
                    Label("Signed Out", systemImage: "lock.fill")
                        .font(.headline)
                    Text("Sign in to \(profile?.name ?? "your PocketAgent server") in the main window to manage hosts, agent CLIs, providers, or device approvals. All admin data has been cleared from memory.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
                .padding(.vertical, 8)
            } else {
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
        }
        .padding(12)
        .onReceive(timer) { date in
            nowMs = Int64(date.timeIntervalSince1970 * 1000)
        }
        .task(id: profile?.id) {
            wipeAllAdminState(reason: .serverSwitched)
            if appState.isAuthenticated {
                await refreshCurrent()
            }
        }
        .onChange(of: appState.authLogoutSequence) { _, _ in
            wipeAllAdminState(reason: .loggedOut)
        }
        .onChange(of: appState.memoryWipeSequence) { _, _ in
            wipeAllAdminState(reason: .dismissed)
        }
        .onChange(of: appState.isLocked) { _, locked in
            deviceApprovalStore.setLocked(locked)
            fleetAdminStore.setLocked(locked)
            if locked {
                wipeAllAdminState(reason: .dismissed)
            }
        }
        .onChange(of: appState.isAuthenticated) { _, authenticated in
            if !authenticated {
                wipeAllAdminState(reason: .loggedOut)
            } else {
                Task { await refreshCurrent() }
            }
        }
        .onChange(of: selectedSection) { _, _ in
            guard appState.isAuthenticated else { return }
            Task { await refreshCurrent() }
        }
        .onDisappear {
            wipeAllAdminState(reason: .dismissed)
        }
        .alert(
            "Step 1 of 2: Restart \(step1RestartHost?.label ?? "")?",
            isPresented: Binding(
                get: { step1RestartHost != nil && appState.isAuthenticated },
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
                get: { step2RestartHost != nil && appState.isAuthenticated },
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

    private enum WipeReason {
        case loggedOut
        case serverSwitched
        case dismissed
    }

    private func wipeAllAdminState(reason: WipeReason) {
        switch reason {
        case .loggedOut:
            deviceApprovalStore.setAuthenticated(false)
            fleetAdminStore.setAuthenticated(false)
        case .serverSwitched:
            deviceApprovalStore.handleServerSwitched()
            fleetAdminStore.handleServerSwitched()
        case .dismissed:
            deviceApprovalStore.clearAll()
            fleetAdminStore.clearAll()
        }
        biometricError = nil
        step1RestartHost = nil
        step2RestartHost = nil
    }

    private func refreshCurrent() async {
        guard !appState.isLocked, appState.isAuthenticated, let profile else { return }
        switch selectedSection {
        case .hosts:
            await fleetAdminStore.refreshHosts(profile: profile, preferredHostID: fleetAdminStore.selectedHostID)
        case .clis:
            if fleetAdminStore.hosts.isEmpty {
                await fleetAdminStore.refreshHosts(profile: profile, preferredHostID: fleetAdminStore.selectedHostID)
            }
            if !NativeFleetAdminStore.requiresHostSelection(for: profile, hostID: fleetAdminStore.selectedHostID) {
                await fleetAdminStore.refreshAgentCLIs(profile: profile, hostID: fleetAdminStore.selectedHostID)
            }
        case .providers:
            if fleetAdminStore.hosts.isEmpty {
                await fleetAdminStore.refreshHosts(profile: profile, preferredHostID: fleetAdminStore.selectedHostID)
            }
            if !NativeFleetAdminStore.requiresHostSelection(for: profile, hostID: fleetAdminStore.selectedHostID) {
                await fleetAdminStore.refreshProvidersAndMCP(profile: profile, hostID: fleetAdminStore.selectedHostID)
            }
        case .deviceApproval:
            await deviceApprovalStore.loadActiveSessions(profile: profile)
        }
    }

    // MARK: - Target Host Picker & Label (CLIs & Providers Tabs)

    private var targetHostHeader: some View {
        HStack(spacing: 8) {
            let colorTag = HostColorTagResolver.resolveTag(
                for: profile,
                hostID: fleetAdminStore.selectedHostID
            )
            if let colorTag {
                let rgb = colorTag.rgbUnit
                Circle()
                    .fill(Color(red: rgb.red, green: rgb.green, blue: rgb.blue))
                    .frame(width: 8, height: 8)
            } else {
                Image(systemName: "server.rack")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            if profile?.kind == .hub {
                Text("Target Host:")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)

                if enabledHubHosts.isEmpty {
                    Text(fleetAdminStore.isLoadingHosts ? "Loading hosts…" : "No enabled Hub hosts")
                        .font(.caption)
                        .foregroundStyle(.orange)
                } else {
                    Picker(
                        "Target Host",
                        selection: Binding<String>(
                            get: { fleetAdminStore.selectedHostID ?? "" },
                            set: { newHostID in
                                guard !newHostID.isEmpty, newHostID != fleetAdminStore.selectedHostID else { return }
                                fleetAdminStore.selectHost(id: newHostID)
                                Task {
                                    guard appState.isAuthenticated else { return }
                                    if selectedSection == .clis {
                                        await fleetAdminStore.refreshAgentCLIs(profile: profile, hostID: newHostID)
                                    } else if selectedSection == .providers {
                                        await fleetAdminStore.refreshProvidersAndMCP(profile: profile, hostID: newHostID)
                                    }
                                }
                            }
                        )
                    ) {
                        if fleetAdminStore.selectedHostID == nil {
                            Text("Select a host…").tag("")
                        }
                        ForEach(enabledHubHosts) { host in
                            if let hubID = host.hubHostID {
                                Text(host.online ? host.label : "\(host.label) (Offline)")
                                    .tag(hubID)
                            }
                        }
                    }
                    .labelsHidden()
                    .pickerStyle(.menu)
                    .frame(maxWidth: 220)
                }

                Spacer()

                if let hostID = fleetAdminStore.selectedHostID {
                    Text("Acting on: \(targetHostDisplayName) (\(hostID))")
                        .font(.caption2.monospaced())
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
            } else {
                Text("Target Host: \(targetHostDisplayName)")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.primary)
                Spacer()
            }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 6)
        .background(.quaternary.opacity(0.4), in: RoundedRectangle(cornerRadius: 8))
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
        if case .restarting(let label) = fleetAdminStore.restartPhase {
            Text("Draining and restarting \(label). Waiting for live /health restart confirmation…")
                .font(.caption)
                .foregroundStyle(.orange)
        } else if case .backOnline(let label, let version) = fleetAdminStore.restartPhase {
            Text("\(label) restarted and is back online (v\(version)).")
                .font(.caption)
                .foregroundStyle(.green)
        } else if case .timedOut(let label) = fleetAdminStore.restartPhase {
            Text("\(label) did not confirm restart via /health in time. Check supervisor restart policy.")
                .font(.caption)
                .foregroundStyle(.orange)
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
                    if host.hubHostID != nil && host.enabled {
                        Button("Inspect") {
                            fleetAdminStore.selectHost(id: host.hubHostID)
                            selectedSection = .clis
                        }
                        .controlSize(.small)
                    }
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
        targetHostHeader

        if let err = fleetAdminStore.errorMessage {
            Text(err).font(.caption).foregroundStyle(.red)
        }

        if NativeFleetAdminStore.requiresHostSelection(for: profile, hostID: fleetAdminStore.selectedHostID) {
            Text("Select a Hub host above to inspect and update its closed-enum agent CLIs.")
                .font(.caption)
                .foregroundStyle(.secondary)
        } else {
            HStack {
                Text("Closed-enum CLIs on \(targetHostDisplayName)")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                Spacer()
                Button("Check Updates") {
                    Task {
                        await fleetAdminStore.refreshAgentCLIs(
                            profile: profile,
                            hostID: fleetAdminStore.selectedHostID,
                            probeRemote: true
                        )
                    }
                }
                .controlSize(.small)
                .disabled(
                    fleetAdminStore.isRefreshingCLIs
                        || fleetAdminStore.isLoadingCLIs
                        || fleetAdminStore.activeInstallJob?.isRunning == true
                )
            }

            if fleetAdminStore.isLoadingCLIs && fleetAdminStore.cliStatuses.isEmpty {
                ProgressView("Loading agent CLIs for \(targetHostDisplayName)…")
                    .controlSize(.small)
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
                    .disabled(
                        !cli.isInstallSupported
                            || fleetAdminStore.isLoadingCLIs
                            || fleetAdminStore.activeInstallJob?.isRunning == true
                    )
                }
                .padding(8)
                .background(.quaternary.opacity(0.45), in: RoundedRectangle(cornerRadius: 8))
            }

            if let job = fleetAdminStore.activeInstallJob {
                VStack(alignment: .leading, spacing: 4) {
                    Text(
                        "\(job.action.displayLabel) \(job.cliID.defaultDisplayName) on \(job.hostLabel ?? targetHostDisplayName): \(job.isRunning ? "Running…" : (job.finishedOK == true ? "Done" : "Failed"))"
                    )
                    .font(.caption.weight(.semibold))
                    if let err = job.errorMessage, !err.isEmpty {
                        Text(err).font(.caption2).foregroundStyle(.red)
                    }
                    if let last = job.logLines.last {
                        Text(last).font(.caption2.monospaced()).foregroundStyle(.secondary)
                    }
                }
                .padding(8)
                .background(.quaternary.opacity(0.45), in: RoundedRectangle(cornerRadius: 8))
            }
        }
    }

    // MARK: - Zero-Secret Providers & MCP

    @ViewBuilder
    private var providersContent: some View {
        targetHostHeader

        if let err = fleetAdminStore.errorMessage {
            Text(err).font(.caption).foregroundStyle(.red)
        }

        Text("Zero-secret read-only view for \(targetHostDisplayName). API keys, bearer tokens, and webhook secrets are never displayed, cached, or logged.")
            .font(.caption)
            .foregroundStyle(.secondary)

        if NativeFleetAdminStore.requiresHostSelection(for: profile, hostID: fleetAdminStore.selectedHostID) {
            Text("Select a Hub host above to inspect its LLM providers, default models, and outbound MCP servers.")
                .font(.caption)
                .foregroundStyle(.secondary)
        } else if fleetAdminStore.isLoadingProviders && fleetAdminStore.providersHealth == nil {
            ProgressView("Loading providers and MCP health for \(targetHostDisplayName)…")
                .controlSize(.small)
        } else if let snap = fleetAdminStore.providersHealth {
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

            if !snap.agentDefaultModels.isEmpty || !snap.models.isEmpty {
                Text("Default Models").font(.caption.weight(.semibold))
                ForEach(snap.agentDefaultModels) { agent in
                    HStack {
                        Text(agent.displayName).font(.caption.weight(.medium))
                        Spacer()
                        Text(agent.defaultModel ?? "CLI default")
                            .font(.caption2.monospaced())
                            .foregroundStyle(.secondary)
                    }
                    .padding(6)
                    .background(.quaternary.opacity(0.45), in: RoundedRectangle(cornerRadius: 6))
                }
                ForEach(snap.models) { model in
                    VStack(alignment: .leading, spacing: 2) {
                        Text(model.label).font(.caption.weight(.medium))
                        Text(model.modelId).font(.caption2.monospaced()).foregroundStyle(.secondary)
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
        guard appState.isAuthenticated else { return }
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
            guard ok, appState.isAuthenticated else { return }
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
