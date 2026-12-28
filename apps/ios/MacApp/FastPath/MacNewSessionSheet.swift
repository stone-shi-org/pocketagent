#if os(macOS)
import AppKit
import Foundation
import PocketAgentCore
import SwiftUI

/// Launch parameters when presenting `MacNewSessionSheet` from the sidebar,
/// Mission Control, menu bar, keyboard shortcut, or a project context menu.
public struct MacNewSessionSheetRequest: Identifiable, Equatable, Sendable {
    public let id: UUID
    public let initialKind: NativeSessionLaunchKind
    public let initialHostID: String?
    public let prefillCwd: String?

    public init(
        id: UUID = UUID(),
        initialKind: NativeSessionLaunchKind = .codingSession,
        initialHostID: String? = nil,
        prefillCwd: String? = nil
    ) {
        self.id = id
        self.initialKind = initialKind
        self.initialHostID = initialHostID
        self.prefillCwd = prefillCwd
    }
}

/// Native macOS 14+ New Session / New Pocket Agent Chat launcher sheet (PA-419,
/// mirrors iOS PA-393 `NativeNewSessionSheet`).
///
/// Reuses Foundation-only `NativeSessionLauncherStore` and `NativeSessionLauncherClient`
/// over existing server/Hub endpoints (zero new backend endpoints).
///
/// Security invariants:
/// - `skipPermissions` is **always `false` by default** and resets whenever
///   switching agent, host, or launch mode.
/// - Explicit disclosure banner is displayed whenever opt-in `skipPermissions`
///   is offered or enabled, and whenever an agent forces unattended mode.
/// - Optional initial prompts are queued strictly in memory (never persisted to disk).
/// - Dismissed and wiped immediately on App Lock, logout, server switch, or deletion.
public struct MacNewSessionSheet: View {
    @ObservedObject var appState: MacAppState
    @ObservedObject var store: NativeSessionLauncherStore

    public let profile: ServerProfile
    public let initialKind: NativeSessionLaunchKind
    public let initialHostID: String?
    public let prefillCwd: String?
    public let knownHosts: [FleetHostItem]
    public let canQueueInitialPrompt: Bool
    public let onCreated: (NativeSessionLaunchResult) -> Void
    public let onOpenWebCompose: (String) -> Void
    public let onOpenWorktreeManager: ((String?) -> Void)?
    public let onDismiss: () -> Void

    public init(
        appState: MacAppState,
        store: NativeSessionLauncherStore,
        profile: ServerProfile,
        initialKind: NativeSessionLaunchKind = .codingSession,
        initialHostID: String? = nil,
        prefillCwd: String? = nil,
        knownHosts: [FleetHostItem] = [],
        canQueueInitialPrompt: Bool = true,
        onCreated: @escaping (NativeSessionLaunchResult) -> Void,
        onOpenWebCompose: @escaping (String) -> Void,
        onOpenWorktreeManager: ((String?) -> Void)? = nil,
        onDismiss: @escaping () -> Void
    ) {
        self.appState = appState
        self.store = store
        self.profile = profile
        self.initialKind = initialKind
        self.initialHostID = initialHostID
        self.prefillCwd = prefillCwd
        self.knownHosts = knownHosts
        self.canQueueInitialPrompt = canQueueInitialPrompt
        self.onCreated = onCreated
        self.onOpenWebCompose = onOpenWebCompose
        self.onOpenWorktreeManager = onOpenWorktreeManager
        self.onDismiss = onDismiss
    }

    private var agentBinding: Binding<String> {
        Binding(
            get: { store.selectedAgentID },
            set: { store.selectAgent($0) }
        )
    }

    private var workspaceBinding: Binding<String> {
        Binding(
            get: { store.selectedWorkspacePath },
            set: { store.selectWorkspace($0) }
        )
    }

    private var pocketAgentBinding: Binding<String> {
        Binding(
            get: { store.selectedPocketAgentID },
            set: { store.selectPocketAgent($0) }
        )
    }

    private var submitButtonTitle: String {
        switch store.launchKind {
        case .codingSession:
            return store.worktreeMode == .newWorktree ? "Create & Start" : "Start Session"
        case .pocketAgent:
            return (canQueueInitialPrompt && !store.initialPrompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                ? "Create & Send"
                : "New Chat"
        }
    }

    public var body: some View {
        VStack(spacing: 0) {
            headerBar
            Divider()

            Form {
                if let error = store.errorMessage {
                    Section {
                        HStack(alignment: .top, spacing: 8) {
                            Image(systemName: "exclamationmark.triangle.fill")
                                .foregroundStyle(.red)
                                .padding(.top, 1)
                            VStack(alignment: .leading, spacing: 4) {
                                Text(error)
                                    .font(.caption)
                                Button("Open Web Launcher Instead") {
                                    openWebCompose()
                                }
                                .controlSize(.small)
                            }
                        }
                    }
                    .accessibilityIdentifier("macNewSession.errorBanner")
                }

                if !store.partialWarnings.isEmpty {
                    Section {
                        ForEach(store.partialWarnings, id: \.self) { warning in
                            Label(warning, systemImage: "info.circle")
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                        }
                    }
                }

                if profile.kind == .hub && !store.hosts.isEmpty {
                    hostSection
                }

                if store.isLoading && store.agents.isEmpty && store.pocketAgents.isEmpty {
                    Section {
                        HStack(spacing: 8) {
                            ProgressView().controlSize(.small)
                            Text("Loading workspaces & agents…")
                                .font(.subheadline)
                                .foregroundStyle(.secondary)
                        }
                        .frame(maxWidth: .infinity, alignment: .center)
                        .padding(.vertical, 16)
                    }
                } else {
                    switch store.launchKind {
                    case .codingSession:
                        codingAgentSection
                        workspaceSection
                        transportAndModelSection
                        approvalsSection
                        optionalDetailsSection
                    case .pocketAgent:
                        pocketAgentSection
                        optionalDetailsSection
                    }
                }
            }
            .formStyle(.grouped)

            Divider()
            footerBar
        }
        .frame(minWidth: 520, idealWidth: 580, minHeight: 500, idealHeight: 620)
        .accessibilityIdentifier("macNewSession.sheet")
        .task(id: "\(profile.id.uuidString):\(initialKind.rawValue):\(initialHostID ?? "local"):\(prefillCwd ?? "")") {
            guard AppLockPolicy.allowsSessionLauncherPresentation(isLocked: appState.isLocked) else {
                store.clearAll()
                onDismiss()
                return
            }
            await store.loadOptions(
                profile: profile,
                initialKind: initialKind,
                hostID: initialHostID,
                prefillCwd: prefillCwd,
                knownHosts: knownHosts
            )
        }
        .onChange(of: appState.isLocked) { _, locked in
            if locked {
                store.clearAll()
                onDismiss()
            }
        }
        .onChange(of: appState.memoryWipeSequence) { _, _ in
            store.clearAll()
            onDismiss()
        }
        .onChange(of: appState.authLogoutSequence) { _, _ in
            store.clearAll()
            onDismiss()
        }
        .onChange(of: profile.id) { _, _ in
            store.clearAll()
            onDismiss()
        }
    }

    // MARK: - Header & Footer

    private var headerBar: some View {
        HStack(spacing: 12) {
            Image(systemName: store.launchKind == .codingSession ? "terminal.fill" : "sparkles")
                .font(.title3)
                .foregroundStyle(Color.accentColor)

            VStack(alignment: .leading, spacing: 1) {
                Text(store.launchKind == .codingSession ? "New Coding Session" : "New Pocket Agent Chat")
                    .font(.headline)
                Text(profile.name)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }

            Spacer()

            Picker("Launch Type", selection: $store.launchKind) {
                ForEach(NativeSessionLaunchKind.allCases, id: \.self) { kind in
                    Text(kind.displayTitle).tag(kind)
                }
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .frame(width: 240)
            .onChange(of: store.launchKind) { _, _ in
                store.skipPermissions = false
            }
            .accessibilityIdentifier("macNewSession.kindPicker")
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
    }

    private var footerBar: some View {
        HStack(spacing: 10) {
            Button("Open in Web") {
                openWebCompose()
            }
            .buttonStyle(.borderless)
            .font(.caption)
            .foregroundStyle(.secondary)
            .disabled(store.isSubmitting || appState.isLocked)
            .help("Open the full web session launcher instead")

            Spacer()

            Button("Cancel") {
                store.clearAll()
                onDismiss()
            }
            .keyboardShortcut(.escape, modifiers: [])
            .disabled(store.isSubmitting)
            .accessibilityIdentifier("macNewSession.cancelButton")

            Button {
                submit()
            } label: {
                if store.isSubmitting {
                    HStack(spacing: 6) {
                        ProgressView().controlSize(.small)
                        Text("Starting…")
                    }
                } else {
                    Text(submitButtonTitle)
                }
            }
            .buttonStyle(.borderedProminent)
            .keyboardShortcut(.return, modifiers: [.command])
            .disabled(!store.canSubmit || appState.isLocked)
            .help("Start (⌘Return)")
            .accessibilityIdentifier("macNewSession.startButton")
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 11)
    }

    // MARK: - Form Sections

    private var hostSection: some View {
        Section("Host") {
            Picker(
                "Target Host",
                selection: Binding(
                    get: { store.selectedHostID ?? "" },
                    set: { newHost in
                        guard !newHost.isEmpty, newHost != store.selectedHostID else { return }
                        Task { @MainActor in
                            await store.switchHost(to: newHost, profile: profile)
                        }
                    }
                )
            ) {
                ForEach(store.hosts.filter(\.enabled)) { host in
                    Text(host.online ? host.label : "\(host.label) (Offline)")
                        .tag(host.id)
                }
            }
            .accessibilityIdentifier("macNewSession.hostPicker")

            if let hostID = store.selectedHostID,
               let host = store.hosts.first(where: { $0.id == hostID }),
               let badge = HostColorTagResolver.resolveBadge(for: profile, hostID: host.id, hostLabel: host.label) {
                HStack(spacing: 8) {
                    MacHostColorBadgePill(badge: badge, compact: true)
                    Spacer()
                    Text(host.online ? "Online" : "Offline")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(host.online ? Color.green : Color.red)
                }
            }
        }
    }

    private var codingAgentSection: some View {
        Section("Agent") {
            if store.agents.isEmpty {
                Text("No coding agents reported by this host.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            } else {
                Picker("Coding Agent", selection: agentBinding) {
                    ForEach(store.agents) { agent in
                        Text(agent.available ? agent.displayName : "\(agent.displayName) (not installed)")
                            .tag(agent.id)
                    }
                }
                .accessibilityIdentifier("macNewSession.agentPicker")

                if let selected = store.selectedAgent {
                    if !selected.available {
                        Label("\(selected.displayName) is not installed on this host.", systemImage: "exclamationmark.circle.fill")
                            .font(.caption)
                            .foregroundStyle(.red)
                    } else if let setupDetail = selected.setupDetail, !setupDetail.isEmpty {
                        Text(setupDetail)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    } else if !selected.description.isEmpty {
                        Text(selected.description)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
            }
        }
    }

    private var workspaceSection: some View {
        Section("Workspace & Worktree") {
            if store.workspaces.isEmpty {
                Text("No workspaces configured on this host.")
                    .font(.caption)
                    .foregroundStyle(.orange)
            } else {
                Picker("Workspace", selection: workspaceBinding) {
                    ForEach(store.workspaces) { ws in
                        Text(ws.displayLabel).tag(ws.path)
                    }
                }
                .accessibilityIdentifier("macNewSession.workspacePicker")
            }

            if let ws = store.selectedWorkspace, ws.isGitRepo {
                Picker("Worktree", selection: $store.worktreeMode) {
                    ForEach(NativeLaunchWorktreeMode.allCases, id: \.self) { mode in
                        Text(mode.displayTitle).tag(mode)
                    }
                }
                .accessibilityIdentifier("macNewSession.worktreeModePicker")

                if store.worktreeMode == .newWorktree {
                    Picker("Branch", selection: $store.branchMode) {
                        ForEach(NativeLaunchBranchMode.allCases, id: \.self) { mode in
                            Text(mode.displayTitle).tag(mode)
                        }
                    }
                    .accessibilityIdentifier("macNewSession.branchModePicker")

                    if store.branchMode == .new {
                        TextField("Branch name", text: $store.branchName, prompt: Text("feature/my-branch"))
                            .autocorrectionDisabled()
                            .font(.subheadline.monospaced())
                            .accessibilityIdentifier("macNewSession.branchNameField")
                    } else {
                        Text("Creates a fresh branch in .worktrees/ from the current branch tip.")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }

                if let onOpenWorktreeManager {
                    Button {
                        guard AppLockPolicy.allowsWorktreeManagerPresentation(isLocked: appState.isLocked) else { return }
                        let host = store.selectedHostID
                        onOpenWorktreeManager(host)
                    } label: {
                        Label("Manage Git Worktrees…", systemImage: "arrow.triangle.branch")
                            .font(.caption.weight(.medium))
                    }
                    .buttonStyle(.borderless)
                    .disabled(store.isSubmitting || appState.isLocked)
                    .accessibilityIdentifier("macNewSession.manageWorktreesButton")
                }
            }
        }
    }

    @ViewBuilder
    private var transportAndModelSection: some View {
        if let selected = store.selectedAgent {
            Section("Interface & Model") {
                if selected.supportsTransportChoice {
                    Picker("Transport", selection: $store.selectedTransport) {
                        if selected.transports.contains(.structured) {
                            Text("Structured Chat").tag(FleetSessionTransport.structured)
                        }
                        if selected.transports.contains(.terminal) {
                            Text("PTY Terminal").tag(FleetSessionTransport.terminal)
                        }
                    }
                    .pickerStyle(.segmented)
                    .accessibilityIdentifier("macNewSession.transportPicker")

                    Text(
                        store.selectedTransport == .structured
                            ? (canQueueInitialPrompt
                                ? "Opens in Native Chat with structured tool cards and explicit inline approvals."
                                : "Opens in the full web view with structured tool cards and explicit approvals.")
                            : "Opens a raw interactive PTY terminal."
                    )
                    .font(.caption)
                    .foregroundStyle(.secondary)
                } else {
                    LabeledContent("Transport") {
                        Text(store.selectedTransport == .structured ? "Structured Chat" : "PTY Terminal")
                            .foregroundStyle(.secondary)
                    }
                }

                if store.selectedTransport == .structured && !selected.isShell {
                    if !selected.models.isEmpty {
                        Picker("Model", selection: $store.selectedModelValue) {
                            Text("Agent Default").tag("")
                            ForEach(selected.models) { model in
                                Text(model.displayName).tag(model.value)
                            }
                        }
                        .accessibilityIdentifier("macNewSession.modelPicker")
                    } else {
                        TextField("Model", text: $store.selectedModelValue, prompt: Text("Agent Default"))
                            .autocorrectionDisabled()
                            .accessibilityIdentifier("macNewSession.modelField")
                    }
                }
            }
        }
    }

    @ViewBuilder
    private var approvalsSection: some View {
        if let selected = store.selectedAgent {
            Section("Approvals & Safety") {
                if selected.forcesSkipPermissions {
                    disclosureBox(
                        title: "Unattended CLI Mode",
                        body: NativeSessionLauncherValidator.forcesSkipPermissionsBanner(agentDisplayName: selected.displayName),
                        isDanger: true
                    )
                    .accessibilityIdentifier("macNewSession.forcesSkipBanner")
                } else if selected.supportsSkipPermissions {
                    Toggle(isOn: $store.skipPermissions) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Skip approvals for this session")
                                .font(.subheadline.weight(.medium))
                            Text("Off by default — every tool call normally asks for your explicit approval.")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }
                    .tint(.orange)
                    .accessibilityIdentifier("macNewSession.skipPermissionsToggle")

                    disclosureBox(
                        title: store.skipPermissions ? "Approvals Bypassed (Opt-In)" : "Approval Gate Disclosure",
                        body: NativeSessionLauncherValidator.skipPermissionsDisclosureBanner,
                        isDanger: store.skipPermissions
                    )
                    .accessibilityIdentifier("macNewSession.skipPermissionsDisclosure")
                } else {
                    Label(
                        "Standard approval gate active (every tool call requires explicit approval).",
                        systemImage: "checkmark.shield.fill"
                    )
                    .font(.caption)
                    .foregroundStyle(.green)
                }

                if let providerDisclosure = selected.providerDisclosure, !providerDisclosure.isEmpty {
                    disclosureBox(title: "Provider Notice", body: providerDisclosure, isDanger: false)
                }
                if let approvalDisclosure = selected.approvalDisclosure, !approvalDisclosure.isEmpty {
                    disclosureBox(title: "Approval Behavior", body: approvalDisclosure, isDanger: false)
                }
            }
        }
    }

    private var pocketAgentSection: some View {
        Section("Pocket Agent") {
            if store.pocketAgents.isEmpty {
                Text("Default Pocket Agent workspace will be used.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            } else {
                Picker("Agent Workspace", selection: pocketAgentBinding) {
                    ForEach(store.pocketAgents) { ws in
                        Text(ws.isDefault ? "\(ws.name) (Default)" : ws.name).tag(ws.id)
                    }
                }
                .accessibilityIdentifier("macNewSession.pocketAgentPicker")
            }

            if !store.pocketModels.isEmpty {
                Picker("Model", selection: $store.selectedPocketModelID) {
                    Text("Agent Default").tag("")
                    ForEach(store.pocketModels) { model in
                        Text(model.displayName).tag(model.value)
                    }
                }
                .accessibilityIdentifier("macNewSession.pocketModelPicker")
            }

            Label("Pocket Agent tool approvals stay enforced on every turn.", systemImage: "checkmark.shield.fill")
                .font(.caption)
                .foregroundStyle(.green)
        }
    }

    private var optionalDetailsSection: some View {
        Section("Title & Initial Prompt (Optional)") {
            if store.launchKind == .codingSession {
                TextField("Title", text: $store.sessionTitle, prompt: Text("Session title (optional)"))
                    .accessibilityIdentifier("macNewSession.titleField")
            } else {
                TextField("Title", text: $store.pocketChatTitle, prompt: Text("Chat title (optional)"))
                    .accessibilityIdentifier("macNewSession.titleField")
            }

            if store.supportsInitialPrompt && canQueueInitialPrompt {
                VStack(alignment: .leading, spacing: 4) {
                    Text("Initial prompt (queued strictly in memory)")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    TextEditor(text: $store.initialPrompt)
                        .font(.subheadline)
                        .frame(minHeight: 84, maxHeight: 150)
                        .padding(4)
                        .background(Color(nsColor: .textBackgroundColor), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .stroke(Color(nsColor: .separatorColor), lineWidth: 0.75)
                        )
                        .accessibilityIdentifier("macNewSession.initialPromptField")
                }
            } else if store.supportsInitialPrompt {
                Text("Enable Native Fast-Path in Settings (⌘,) to queue an initial prompt automatically on launch.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            } else {
                Text("Interactive PTY terminal sessions accept input directly once opened.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
    }

    private func disclosureBox(title: String, body: String, isDanger: Bool) -> some View {
        HStack(alignment: .top, spacing: 8) {
            Image(systemName: isDanger ? "exclamationmark.triangle.fill" : "info.circle.fill")
                .font(.subheadline)
                .foregroundStyle(isDanger ? Color.red : Color.orange)
                .padding(.top, 1)
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(isDanger ? Color.red : Color.orange)
                Text(body)
                    .font(.caption)
                    .foregroundStyle(.primary)
            }
        }
        .padding(9)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            (isDanger ? Color.red : Color.orange).opacity(isDanger ? 0.12 : 0.08),
            in: RoundedRectangle(cornerRadius: 7, style: .continuous)
        )
    }

    // MARK: - Actions

    private func openWebCompose() {
        let route = FastPathRouteBuilder.composeHash(
            cwd: store.selectedWorkspacePath.isEmpty ? nil : store.selectedWorkspacePath,
            hostID: store.selectedHostID
        )
        store.clearAll()
        onDismiss()
        onOpenWebCompose(route)
    }

    private func submit() {
        guard !appState.isLocked else { return }
        if !canQueueInitialPrompt {
            store.initialPrompt = ""
        }
        Task { @MainActor in
            if let created = await store.submit(profile: profile) {
                onCreated(created)
            }
        }
    }
}
#endif
