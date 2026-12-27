#if canImport(UIKit)
import PocketAgentCore
import SwiftUI

/// Pure SwiftUI New Session / New Pocket Agent Chat launcher sheet (PA-393).
///
/// Uses existing authenticated endpoints (`GET [/h/<hostId>]/api/workspaces`,
/// `GET .../api/capabilities`, `GET .../api/agents`, `GET .../api/planner/workspaces`,
/// `GET .../api/planner/models`, `POST .../api/sessions`, `POST .../api/planner/chats`,
/// and `POST .../api/projects/worktree`) via `OriginGuard` + `SameOriginRedirectDelegate`.
///
/// Security invariants:
/// - `skipPermissions` is **always OFF by default** and resets whenever switching
///   agent, host, or launch mode.
/// - Explicit disclosure banner is always shown whenever opt-in `skipPermissions`
///   is offered or enabled, and whenever an agent forces unattended mode.
/// - Strictly memory-only; hidden and wiped immediately on App Lock.
public struct NativeNewSessionSheet: View {
    @ObservedObject public var store: NativeSessionLauncherStore
    @ObservedObject public var appLock: AppLockManager

    public let profile: ServerProfile
    public let initialKind: NativeSessionLaunchKind
    public let initialHostID: String?
    public let prefillCwd: String?
    public let knownHosts: [FleetHostItem]
    public let onCreated: (NativeSessionLaunchResult) -> Void
    public let onOpenWebCompose: (String) -> Void
    public let onOpenWorktreeManager: ((String?, String?) -> Void)?
    public let onDismiss: () -> Void

    public init(
        store: NativeSessionLauncherStore,
        appLock: AppLockManager,
        profile: ServerProfile,
        initialKind: NativeSessionLaunchKind = .codingSession,
        initialHostID: String? = nil,
        prefillCwd: String? = nil,
        knownHosts: [FleetHostItem] = [],
        onCreated: @escaping (NativeSessionLaunchResult) -> Void,
        onOpenWebCompose: @escaping (String) -> Void,
        onOpenWorktreeManager: ((String?, String?) -> Void)? = nil,
        onDismiss: @escaping () -> Void
    ) {
        self.store = store
        self.appLock = appLock
        self.profile = profile
        self.initialKind = initialKind
        self.initialHostID = initialHostID
        self.prefillCwd = prefillCwd
        self.knownHosts = knownHosts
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

    public var body: some View {
        NavigationStack {
            Form {
                modePickerSection

                if let error = store.errorMessage {
                    Section {
                        HStack(alignment: .top, spacing: 10) {
                            Image(systemName: "exclamationmark.triangle.fill")
                                .foregroundStyle(PocketTheme.danger)
                            VStack(alignment: .leading, spacing: 4) {
                                Text(error)
                                    .font(.footnote)
                                    .foregroundStyle(PocketTheme.text)
                                Button("Open Web Launcher Instead") {
                                    let route = FastPathRouteBuilder.composeHash(
                                        cwd: store.selectedWorkspacePath.isEmpty ? nil : store.selectedWorkspacePath,
                                        hostID: store.selectedHostID
                                    )
                                    onDismiss()
                                    onOpenWebCompose(route)
                                }
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(PocketTheme.accent)
                            }
                        }
                        .padding(.vertical, 2)
                    }
                    .accessibilityIdentifier("newSession.errorBanner")
                }

                if profile.kind == .hub && !store.hosts.isEmpty {
                    hostSection
                }

                if store.isLoading && store.agents.isEmpty && store.pocketAgents.isEmpty {
                    Section {
                        HStack(spacing: 10) {
                            ProgressView()
                            Text("Loading workspaces & agents…")
                                .font(.subheadline)
                                .foregroundStyle(PocketTheme.textDim)
                        }
                        .frame(maxWidth: .infinity, alignment: .center)
                        .padding(.vertical, 12)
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
            .scrollContentBackground(.hidden)
            .background(PocketTheme.elevated)
            .navigationTitle(store.launchKind == .codingSession ? "New Session" : "New Pocket Chat")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") {
                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                        onDismiss()
                    }
                    .disabled(store.isSubmitting)
                    .accessibilityIdentifier("newSession.cancelButton")
                }

                ToolbarItem(placement: .confirmationAction) {
                    Button {
                        HapticsManager.shared.trigger(.medium, isLocked: appLock.isLocked)
                        Task {
                            if let created = await store.submit(profile: profile) {
                                HapticsManager.shared.trigger(.success, isLocked: appLock.isLocked)
                                onCreated(created)
                            }
                        }
                    } label: {
                        if store.isSubmitting {
                            ProgressView()
                                .controlSize(.small)
                        } else {
                            Text(submitButtonTitle)
                                .fontWeight(.semibold)
                        }
                    }
                    .disabled(!store.canSubmit)
                    .accessibilityIdentifier("newSession.startButton")
                }
            }
        }
        .tint(PocketTheme.accent)
        .preferredColorScheme(.light)
        .accessibilityIdentifier("newSession.sheet")
        .task(id: "\(profile.id.uuidString):\(initialKind.rawValue):\(initialHostID ?? "local"):\(prefillCwd ?? "")") {
            guard AppLockPolicy.allowsSessionLauncherPresentation(isLocked: appLock.isLocked) else {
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
        .onChange(of: appLock.isLocked) { _, locked in
            if locked {
                store.clearAll()
                onDismiss()
            }
        }
    }

    private var submitButtonTitle: String {
        switch store.launchKind {
        case .codingSession:
            return store.worktreeMode == .newWorktree ? "Create & Start" : "Start"
        case .pocketAgent:
            return store.initialPrompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                ? "New Chat"
                : "Create & Send"
        }
    }

    // MARK: - Form Sections

    private var modePickerSection: some View {
        Section {
            Picker("Launch Type", selection: $store.launchKind) {
                ForEach(NativeSessionLaunchKind.allCases, id: \.self) { kind in
                    Text(kind.displayTitle).tag(kind)
                }
            }
            .pickerStyle(.segmented)
            .onChange(of: store.launchKind) { _, _ in
                HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                store.skipPermissions = false
            }
            .accessibilityIdentifier("newSession.kindPicker")
        }
        .listRowBackground(Color.clear)
        .listRowInsets(EdgeInsets(top: 6, leading: 16, bottom: 2, trailing: 16))
    }

    private var hostSection: some View {
        Section("Host") {
            Picker(
                "Target Host",
                selection: Binding(
                    get: { store.selectedHostID ?? "" },
                    set: { newHost in
                        guard !newHost.isEmpty, newHost != store.selectedHostID else { return }
                        HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                        Task {
                            await store.switchHost(to: newHost, profile: profile)
                        }
                    }
                )
            ) {
                ForEach(store.hosts.filter(\.enabled)) { host in
                    HStack(spacing: 6) {
                        Text(host.label)
                        if !host.online {
                            Text("(Offline)")
                        }
                    }
                    .tag(host.id)
                }
            }
            .accessibilityIdentifier("newSession.hostPicker")

            if let hostID = store.selectedHostID,
               let host = store.hosts.first(where: { $0.id == hostID }),
               let badge = HostColorTagResolver.resolveBadge(for: profile, hostID: host.id, hostLabel: host.label) {
                HStack(spacing: 8) {
                    HostColorBadgePill(badge: badge, compact: true)
                    Spacer()
                    Text(host.online ? "Online" : "Offline")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(host.online ? PocketTheme.ok : PocketTheme.danger)
                }
            }
        }
    }

    private var codingAgentSection: some View {
        Section("Agent") {
            if store.agents.isEmpty {
                Text("No coding agents reported by this host.")
                    .font(.footnote)
                    .foregroundStyle(PocketTheme.textDim)
            } else {
                Picker("Coding Agent", selection: agentBinding) {
                    ForEach(store.agents) { agent in
                        Text(agent.available ? agent.displayName : "\(agent.displayName) (not installed)")
                            .tag(agent.id)
                    }
                }
                .accessibilityIdentifier("newSession.agentPicker")

                if let selected = store.selectedAgent {
                    if !selected.available {
                        Label("\(selected.displayName) is not installed on this host.", systemImage: "exclamationmark.circle.fill")
                            .font(.caption)
                            .foregroundStyle(PocketTheme.danger)
                    } else if let setupDetail = selected.setupDetail, !setupDetail.isEmpty {
                        Text(setupDetail)
                            .font(.caption)
                            .foregroundStyle(PocketTheme.textDim)
                    } else if !selected.description.isEmpty {
                        Text(selected.description)
                            .font(.caption)
                            .foregroundStyle(PocketTheme.textDim)
                    }
                }
            }
        }
    }

    private var workspaceSection: some View {
        Section("Workspace & Worktree") {
            if store.workspaces.isEmpty {
                Text("No workspaces configured on this host.")
                    .font(.footnote)
                    .foregroundStyle(PocketTheme.warn)
            } else {
                Picker("Workspace", selection: workspaceBinding) {
                    ForEach(store.workspaces) { ws in
                        Text(ws.displayLabel).tag(ws.path)
                    }
                }
                .accessibilityIdentifier("newSession.workspacePicker")
            }

            if let ws = store.selectedWorkspace, ws.isGitRepo {
                Picker("Worktree", selection: $store.worktreeMode) {
                    ForEach(NativeLaunchWorktreeMode.allCases, id: \.self) { mode in
                        Text(mode.displayTitle).tag(mode)
                    }
                }
                .accessibilityIdentifier("newSession.worktreeModePicker")

                if store.worktreeMode == .newWorktree {
                    Picker("Branch", selection: $store.branchMode) {
                        ForEach(NativeLaunchBranchMode.allCases, id: \.self) { mode in
                            Text(mode.displayTitle).tag(mode)
                        }
                    }
                    .accessibilityIdentifier("newSession.branchModePicker")

                    if store.branchMode == .new {
                        TextField("feature/my-branch", text: $store.branchName)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .font(.subheadline.monospaced())
                            .accessibilityIdentifier("newSession.branchNameField")
                    } else {
                        Text("Creates a fresh branch in .worktrees/ from the current branch tip.")
                            .font(.caption)
                            .foregroundStyle(PocketTheme.textDim)
                    }
                }

                if let onOpenWorktreeManager {
                    Button {
                        guard AppLockPolicy.allowsWorktreeManagerPresentation(isLocked: appLock.isLocked) else { return }
                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                        let host = store.selectedHostID
                        let cwd = ws.path
                        onOpenWorktreeManager(host, cwd)
                    } label: {
                        Label("Manage Git Worktrees…", systemImage: "arrow.triangle.branch")
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(PocketTheme.accent)
                    }
                    .disabled(store.isSubmitting || appLock.isLocked)
                    .accessibilityIdentifier("newSession.manageWorktreesButton")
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
                    .accessibilityIdentifier("newSession.transportPicker")

                    Text(
                        store.selectedTransport == .structured
                            ? "Opens in Native Chat with structured tool cards and 1-tap approvals."
                            : "Opens a raw interactive PTY terminal (native 120 Hz CoreText or WebView)."
                    )
                    .font(.caption)
                    .foregroundStyle(PocketTheme.textDim)
                } else {
                    HStack {
                        Text("Transport")
                            .foregroundStyle(PocketTheme.text)
                        Spacer()
                        Text(store.selectedTransport == .structured ? "Structured Chat" : "PTY Terminal")
                            .foregroundStyle(PocketTheme.textDim)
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
                        .accessibilityIdentifier("newSession.modelPicker")
                    } else {
                        HStack {
                            Text("Model")
                            Spacer()
                            TextField("Agent Default", text: $store.selectedModelValue)
                                .multilineTextAlignment(.trailing)
                                .textInputAutocapitalization(.never)
                                .autocorrectionDisabled()
                                .foregroundStyle(PocketTheme.text)
                                .accessibilityIdentifier("newSession.modelField")
                        }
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
                    .accessibilityIdentifier("newSession.forcesSkipBanner")
                } else if selected.supportsSkipPermissions {
                    Toggle(isOn: $store.skipPermissions) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Skip approvals for this session")
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(PocketTheme.text)
                            Text("Off by default — every tool call normally asks for your approval.")
                                .font(.caption)
                                .foregroundStyle(PocketTheme.textDim)
                        }
                    }
                    .tint(PocketTheme.warn)
                    .accessibilityIdentifier("newSession.skipPermissionsToggle")

                    if store.skipPermissions {
                        disclosureBox(
                            title: "Approvals Bypassed (Opt-In)",
                            body: NativeSessionLauncherValidator.skipPermissionsDisclosureBanner,
                            isDanger: true
                        )
                        .accessibilityIdentifier("newSession.skipPermissionsDisclosure")
                    }
                } else {
                    Label("Standard approval gate active (every tool call requires explicit approval).", systemImage: "checkmark.shield.fill")
                        .font(.caption)
                        .foregroundStyle(PocketTheme.ok)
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
                    .font(.footnote)
                    .foregroundStyle(PocketTheme.textDim)
            } else {
                Picker("Agent Workspace", selection: pocketAgentBinding) {
                    ForEach(store.pocketAgents) { ws in
                        Text(ws.isDefault ? "\(ws.name) (Default)" : ws.name).tag(ws.id)
                    }
                }
                .accessibilityIdentifier("newSession.pocketAgentPicker")
            }

            if !store.pocketModels.isEmpty {
                Picker("Model", selection: $store.selectedPocketModelID) {
                    Text("Agent Default").tag("")
                    ForEach(store.pocketModels) { model in
                        Text(model.displayName).tag(model.value)
                    }
                }
                .accessibilityIdentifier("newSession.pocketModelPicker")
            }

            Label("Pocket Agent tool approvals stay enforced on every turn.", systemImage: "checkmark.shield.fill")
                .font(.caption)
                .foregroundStyle(PocketTheme.ok)
        }
    }

    private var optionalDetailsSection: some View {
        Section("Title & Initial Prompt (Optional)") {
            if store.launchKind == .codingSession {
                TextField("Session title (optional)", text: $store.sessionTitle)
                    .accessibilityIdentifier("newSession.titleField")
            } else {
                TextField("Chat title (optional)", text: $store.pocketChatTitle)
                    .accessibilityIdentifier("newSession.titleField")
            }

            if store.supportsInitialPrompt {
                VStack(alignment: .leading, spacing: 6) {
                    Text("Initial prompt")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(PocketTheme.textDim)
                    TextEditor(text: $store.initialPrompt)
                        .frame(minHeight: 84, maxHeight: 160)
                        .font(.subheadline)
                        .foregroundStyle(PocketTheme.text)
                        .scrollContentBackground(.hidden)
                        .padding(6)
                        .background(PocketTheme.elevated, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .stroke(PocketTheme.border, lineWidth: 1)
                        )
                        .accessibilityIdentifier("newSession.initialPromptField")
                }
                .padding(.vertical, 2)
            } else {
                Text("Interactive PTY terminal sessions accept input directly once opened.")
                    .font(.caption)
                    .foregroundStyle(PocketTheme.textDim)
            }
        }
    }

    private func disclosureBox(title: String, body: String, isDanger: Bool) -> some View {
        HStack(alignment: .top, spacing: 8) {
            Image(systemName: isDanger ? "exclamationmark.triangle.fill" : "info.circle.fill")
                .font(.subheadline)
                .foregroundStyle(isDanger ? PocketTheme.danger : PocketTheme.warn)
                .padding(.top, 1)
            VStack(alignment: .leading, spacing: 3) {
                Text(title)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(isDanger ? PocketTheme.danger : PocketTheme.warn)
                Text(body)
                    .font(.caption)
                    .foregroundStyle(PocketTheme.text)
            }
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            (isDanger ? PocketTheme.danger : PocketTheme.warn).opacity(0.10),
            in: RoundedRectangle(cornerRadius: 8, style: .continuous)
        )
    }
}
#endif
