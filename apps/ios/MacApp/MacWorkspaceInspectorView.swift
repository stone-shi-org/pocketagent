#if os(macOS)
import AppKit
import Foundation
import PocketAgentCore
import SwiftUI

/// Native macOS 14+ Docked Side-by-Side Workspace Inspector pane (PA-401).
///
/// Hosts all four inspector tabs inside `MacShellWindowView` using shared
/// Foundation-only `PocketAgentCoreMac` clients & stores:
/// - **Diff**: Live Git Diff (`SessionDiffAPIClient` + `GitDiffParser`) with
///   line-level **Ask Agent** pre-filling the adjacent WebView composer via
///   `pocketagent:native-diff-ask-agent` (pre-fill only, NEVER auto-sends).
/// - **Files**: Workspace File Browser & syntax-highlighted Code Reader
///   (`NativeFileBrowserStore` + `CodeReaderSyntaxHighlighter`) with line-tap
///   **Ask Agent** pre-fill (never auto-sends).
/// - **Terminal**: Paired PTY Terminal (`NativeTerminalStore` + `NativeTerminalClient`
///   + `NativeSessionLauncherClient`) attaching to an existing shell in the same
///   project/worktree or starting a new shell (`skipPermissions: false`).
/// - **Artifacts**: Session / Planner artifacts list (`SessionDiffAPIClient.fetchArtifacts`)
///   opening same-origin previews into an ephemeral temp directory cleaned on dismiss/logout.
///
/// Strictly memory-only: all diff, file, terminal, and artifact buffers wipe immediately
/// on logout (`appState.authLogoutSequence` / `isAuthenticated == false`), server switch,
/// server deletion, or inspector close.
public struct MacWorkspaceInspectorView: View {
    @ObservedObject var appState: MacAppState
    @ObservedObject var inspectorStore: WorkspaceInspectorStore
    @ObservedObject var bridgeController: MacShellWindowBridgeController

    public let profile: ServerProfile
    public let onOpenWorktreeManager: (String?) -> Void
    public let onOpenRouteInWindow: (String) -> Void
    public let onToast: (NativeToastPayload) -> Void

    @StateObject private var fileBrowserStore: NativeFileBrowserStore
    @StateObject private var pairedTerminalStore: NativeTerminalStore

    private let diffClient: SessionDiffAPIClient
    private let fleetClient: NativeFleetClient
    private let launcherClient: NativeSessionLauncherClient
    private let transport: HeadlessHTTPTransport = URLSessionHeadlessTransport()

    // Strictly in-memory session & diff/artifact state
    @State private var hosts: [FleetHostItem] = []
    @State private var selectedHostID: String?
    @State private var sessions: [FleetSessionItem] = []
    @State private var shells: [FleetSessionItem] = []
    @State private var selectedSessionID: String?
    @State private var selectedSessionKind: DiffViewerTargetKind = .session
    @State private var diffDocument: GitDiffDocument = .empty
    @State private var diffCwd: String = ""
    @State private var diffError: String?
    @State private var isLoadingDiff: Bool = false
    @State private var artifacts: [DiffViewerArtifactItem] = []
    @State private var artifactsError: String?
    @State private var isLoadingArtifacts: Bool = false
    @State private var selectedFilePath: String?
    @State private var selectedCodeLine: Int?
    @State private var terminalCommandDraft: String = ""
    @State private var previewTempDir: URL?
    @State private var refreshGeneration: UInt64 = 0

    public init(
        appState: MacAppState,
        inspectorStore: WorkspaceInspectorStore,
        bridgeController: MacShellWindowBridgeController,
        profile: ServerProfile,
        onOpenWorktreeManager: @escaping (String?) -> Void,
        onOpenRouteInWindow: @escaping (String) -> Void,
        onToast: @escaping (NativeToastPayload) -> Void
    ) {
        self.appState = appState
        self.inspectorStore = inspectorStore
        self.bridgeController = bridgeController
        self.profile = profile
        self.onOpenWorktreeManager = onOpenWorktreeManager
        self.onOpenRouteInWindow = onOpenRouteInWindow
        self.onToast = onToast

        let cookieProvider = appState.cookieProvider
        self.diffClient = SessionDiffAPIClient(cookieProvider: cookieProvider)
        self.fleetClient = NativeFleetClient(cookieProvider: cookieProvider)
        self.launcherClient = NativeSessionLauncherClient(cookieProvider: cookieProvider)
        _fileBrowserStore = StateObject(
            wrappedValue: NativeFileBrowserStore(
                service: NativeFileBrowserClient(cookieProvider: cookieProvider)
            )
        )
        _pairedTerminalStore = StateObject(
            wrappedValue: NativeTerminalStore(
                service: NativeTerminalClient(cookieProvider: cookieProvider)
            )
        )
    }

    private var effectiveHostID: String? {
        guard profile.kind == .hub else { return nil }
        return selectedHostID
    }

    private var activeSessionItem: FleetSessionItem? {
        guard let sid = selectedSessionID else { return nil }
        return sessions.first(where: { $0.sessionID == sid })
            ?? shells.first(where: { $0.sessionID == sid })
    }

    private var activeCwd: String? {
        if !diffCwd.isEmpty { return diffCwd }
        if let cwd = activeSessionItem?.cwd, !cwd.isEmpty { return cwd }
        return nil
    }

    private var activeDiffRequest: DiffViewerOpenRequest? {
        guard let sid = selectedSessionID, NativeChromeValidator.isValidOpaqueID(sid) else { return nil }
        let safeHost = effectiveHostID.flatMap { NativeChromeValidator.isValidOpaqueID($0) ? $0 : nil }
        return DiffViewerOpenRequest(
            sessionId: sid,
            hostId: safeHost,
            kind: selectedSessionKind,
            initialTab: inspectorStore.selectedTab == .artifacts ? .artifacts : .diff
        )
    }

    private var activeFileBrowserRequest: FileBrowserOpenRequest? {
        if let sid = selectedSessionID,
           selectedSessionKind == .session,
           NativeChromeValidator.isValidOpaqueID(sid) {
            return FileBrowserOpenRequest(
                source: .session(
                    sessionID: sid,
                    hostID: effectiveHostID,
                    title: activeSessionItem?.title ?? "Workspace Files",
                    cwd: activeCwd,
                    transport: activeSessionItem?.isTerminal == true ? .terminal : .structured
                )
            )
        }
        if let cwd = activeCwd, !cwd.isEmpty {
            return FileBrowserOpenRequest(
                source: .workspace(
                    cwd: cwd,
                    hostID: effectiveHostID,
                    name: (cwd as NSString).lastPathComponent,
                    askAgentSessionID: selectedSessionID,
                    askAgentTransport: .structured
                )
            )
        }
        return nil
    }

    private var matchingWorkspaceShells: [FleetSessionItem] {
        guard let cwd = activeCwd, !cwd.isEmpty else { return [] }
        return shells.filter { shell in
            shell.isLive && shell.cwd == cwd && shell.sessionID != selectedSessionID
        }
    }

    public var body: some View {
        VStack(spacing: 0) {
            headerBar

            if !appState.isAuthenticated {
                VStack(spacing: 8) {
                    Image(systemName: "lock.fill")
                        .font(.title2)
                        .foregroundStyle(.secondary)
                    Text("Signed Out")
                        .font(.headline)
                    Text("Sign in to \(profile.name) to inspect live diffs, files, terminals, or artifacts.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                }
                .padding(24)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                Group {
                    switch inspectorStore.selectedTab {
                    case .diff:
                        diffTabView
                    case .code:
                        filesTabView
                    case .terminal:
                        terminalTabView
                    case .artifacts:
                        artifactsTabView
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .background(Color(nsColor: .windowBackgroundColor))
        .task(id: "\(profile.id.uuidString):\(bridgeController.currentURL?.absoluteString ?? "")") {
            guard appState.isAuthenticated else {
                wipeAllMemory()
                return
            }
            applyRouteFromWebView(bridgeController.currentURL)
            await refreshSessionsAndActiveTab()
        }
        .onChange(of: inspectorStore.selectedTab) { _, _ in
            guard appState.isAuthenticated else { return }
            Task { await refreshActiveTabContent() }
        }
        .onChange(of: appState.authLogoutSequence) { _, _ in
            wipeAllMemory()
        }
        .onChange(of: appState.isAuthenticated) { _, authenticated in
            if !authenticated {
                wipeAllMemory()
            } else {
                Task { await refreshSessionsAndActiveTab() }
            }
        }
        .onDisappear {
            wipeAllMemory()
        }
    }

    // MARK: - Header & Session / Host Picker

    private var headerBar: some View {
        VStack(spacing: 6) {
            HStack(spacing: 8) {
                Label("Inspector", systemImage: "sidebar.right")
                    .font(.subheadline.weight(.semibold))
                Spacer()
                Button {
                    onOpenWorktreeManager(effectiveHostID)
                } label: {
                    Label("Worktrees", systemImage: "arrow.triangle.branch")
                        .font(.caption.weight(.medium))
                }
                .controlSize(.small)
                .disabled(!appState.isAuthenticated)

                Button {
                    Task { await refreshSessionsAndActiveTab() }
                } label: {
                    Image(systemName: "arrow.clockwise")
                }
                .buttonStyle(.borderless)
                .disabled(!appState.isAuthenticated)
                .help("Refresh Inspector")

                Button {
                    inspectorStore.closeInspector()
                } label: {
                    Image(systemName: "xmark")
                }
                .buttonStyle(.borderless)
                .help("Close Inspector (⌘⌥I)")
            }

            if appState.isAuthenticated {
                HStack(spacing: 6) {
                    if profile.kind == .hub && !hosts.isEmpty {
                        Picker(
                            "Host",
                            selection: Binding(
                                get: { selectedHostID ?? "" },
                                set: { newHost in
                                    guard !newHost.isEmpty, newHost != selectedHostID else { return }
                                    selectedHostID = newHost
                                    selectedSessionID = nil
                                    selectedFilePath = nil
                                    diffDocument = .empty
                                    diffCwd = ""
                                    pairedTerminalStore.disconnectAndWipe()
                                    inspectorStore.clearPairedTerminal()
                                    Task { await refreshSessionsAndActiveTab() }
                                }
                            )
                        ) {
                            ForEach(hosts.filter(\.enabled)) { host in
                                Text(host.label).tag(host.id)
                            }
                        }
                        .labelsHidden()
                        .controlSize(.small)
                        .frame(maxWidth: 130)
                    }

                    if !sessions.isEmpty {
                        Picker(
                            "Session",
                            selection: Binding(
                                get: { selectedSessionID ?? "" },
                                set: { newID in
                                    guard !newID.isEmpty else { return }
                                    selectedSessionID = newID
                                    selectedSessionKind = .session
                                    selectedFilePath = nil
                                    diffCwd = ""
                                    Task { await refreshActiveTabContent() }
                                }
                            )
                        ) {
                            ForEach(sessions) { session in
                                Text(session.title).tag(session.sessionID)
                            }
                        }
                        .labelsHidden()
                        .controlSize(.small)
                    }
                }
            }

            Picker(
                "Inspector Tab",
                selection: Binding(
                    get: { inspectorStore.selectedTab },
                    set: { inspectorStore.selectTab($0) }
                )
            ) {
                ForEach(WorkspaceInspectorTab.allCases) { tab in
                    Text(tab.title).tag(tab)
                }
            }
            .pickerStyle(.segmented)
            .labelsHidden()
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .background(Color(nsColor: .controlBackgroundColor))
        .overlay(alignment: .bottom) {
            Divider()
        }
    }

    // MARK: - Tab 1: Live Git Diff

    private var diffTabView: some View {
        VStack(spacing: 0) {
            if let diffError {
                Label(diffError, systemImage: "exclamationmark.triangle.fill")
                    .font(.caption)
                    .foregroundStyle(.orange)
                    .padding(10)
            }

            if isLoadingDiff && diffDocument.files.isEmpty {
                ProgressView("Loading Git diff…")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if selectedSessionID == nil {
                emptyPlaceholder(
                    icon: "doc.text.magnifyingglass",
                    title: "No Coding Session Selected",
                    detail: "Open or pick a coding session to inspect its live working-tree diff."
                )
            } else if diffDocument.files.isEmpty {
                emptyPlaceholder(
                    icon: "checkmark.circle",
                    title: "Working Tree Clean",
                    detail: "No uncommitted diff lines reported for this session."
                )
            } else {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 10) {
                        HStack(spacing: 8) {
                            Text("\(diffDocument.files.count) file\(diffDocument.files.count == 1 ? "" : "s")")
                                .font(.caption.weight(.semibold))
                            Text("+\(diffDocument.totalAdditions)")
                                .font(.caption.monospacedDigit())
                                .foregroundStyle(.green)
                            Text("-\(diffDocument.totalDeletions)")
                                .font(.caption.monospacedDigit())
                                .foregroundStyle(.red)
                            Spacer()
                            Text("Click any line to Ask Agent (pre-fill only)")
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                        }

                        ForEach(diffDocument.files) { file in
                            VStack(alignment: .leading, spacing: 4) {
                                HStack {
                                    Text(file.newPath)
                                        .font(.caption.monospaced().weight(.semibold))
                                    Spacer()
                                    Button("Open File") {
                                        selectedFilePath = file.newPath
                                        inspectorStore.selectTab(.code)
                                    }
                                    .controlSize(.mini)
                                }
                                .padding(.horizontal, 8)
                                .padding(.vertical, 5)
                                .background(Color(nsColor: .controlBackgroundColor))

                                ForEach(file.hunks) { hunk in
                                    Text(hunk.header)
                                        .font(.caption2.monospaced())
                                        .foregroundStyle(.secondary)
                                        .padding(.horizontal, 8)

                                    ForEach(hunk.lines) { line in
                                        Button {
                                            askAgentAboutDiffLine(file: file, line: line)
                                        } label: {
                                            HStack(spacing: 6) {
                                                Text(line.anchorLineNumber.map(String.init) ?? "")
                                                    .font(.system(size: 11, design: .monospaced))
                                                    .foregroundStyle(.secondary)
                                                    .frame(width: 34, alignment: .trailing)
                                                Text(linePrefix(line.kind))
                                                    .font(.system(size: 11, weight: .bold, design: .monospaced))
                                                    .foregroundStyle(lineColor(line.kind))
                                                Text(line.text)
                                                    .font(.system(size: 11, design: .monospaced))
                                                    .foregroundStyle(.primary)
                                                    .frame(maxWidth: .infinity, alignment: .leading)
                                            }
                                            .padding(.horizontal, 6)
                                            .padding(.vertical, 1)
                                            .background(lineBackground(line.kind))
                                        }
                                        .buttonStyle(.plain)
                                        .help("Pre-fill PromptBox with \(file.newPath):\(line.anchorLineNumber ?? 1) (never auto-sends)")
                                    }
                                }
                            }
                            .overlay(
                                RoundedRectangle(cornerRadius: 6)
                                    .stroke(Color(nsColor: .separatorColor), lineWidth: 1)
                            )
                            .clipShape(RoundedRectangle(cornerRadius: 6))
                        }
                    }
                    .padding(10)
                }
            }
        }
    }

    // MARK: - Tab 2: Workspace Files & Code Reader

    @ViewBuilder
    private var filesTabView: some View {
        if let filePath = selectedFilePath, let req = activeFileBrowserRequest {
            VStack(spacing: 0) {
                HStack(spacing: 8) {
                    Button {
                        selectedFilePath = nil
                        selectedCodeLine = nil
                    } label: {
                        Label("Files", systemImage: "chevron.left")
                            .font(.caption.weight(.semibold))
                    }
                    .buttonStyle(.borderless)

                    Text(filePath)
                        .font(.caption.monospaced().weight(.semibold))
                        .lineLimit(1)
                        .truncationMode(.middle)
                    Spacer()

                    if let preview = fileBrowserStore.activePreview, fileBrowserStore.activeFilePath == filePath {
                        Button("Copy") {
                            NSPasteboard.general.clearContents()
                            NSPasteboard.general.setString(preview.content, forType: .string)
                            onToast(NativeToastPayload(kind: .clipboard, message: "Copied file preview"))
                        }
                        .controlSize(.mini)
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(Color(nsColor: .controlBackgroundColor))
                .overlay(alignment: .bottom) { Divider() }

                if fileBrowserStore.isLoadingFile && fileBrowserStore.activeFilePath != filePath {
                    ProgressView("Loading \(filePath)…")
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if let preview = fileBrowserStore.activePreview, fileBrowserStore.activeFilePath == filePath {
                    ScrollView([.vertical, .horizontal]) {
                        LazyVStack(alignment: .leading, spacing: 0) {
                            ForEach(Array(preview.lines.enumerated()), id: \.offset) { idx, lineText in
                                let lineNum = idx + 1
                                Button {
                                    selectedCodeLine = lineNum
                                    askAgentAboutCodeLine(request: req, preview: preview, lineNumber: lineNum, lineText: lineText)
                                } label: {
                                    HStack(spacing: 8) {
                                        Text("\(lineNum)")
                                            .font(.system(size: 11, design: .monospaced))
                                            .foregroundStyle(.secondary)
                                            .frame(width: 36, alignment: .trailing)
                                        syntaxTintedLine(lineText, language: preview.language)
                                            .font(.system(size: 11.5, design: .monospaced))
                                    }
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 1)
                                    .background(selectedCodeLine == lineNum ? Color.accentColor.opacity(0.22) : Color.clear)
                                }
                                .buttonStyle(.plain)
                                .help("Click to Ask Agent about line \(lineNum) (pre-fills only, never auto-sends)")
                            }
                        }
                        .padding(.vertical, 6)
                    }
                    .background(Color(red: 0x0B / 255.0, green: 0x0E / 255.0, blue: 0x13 / 255.0))
                } else if let err = fileBrowserStore.fileError {
                    emptyPlaceholder(icon: "exclamationmark.triangle", title: "Could Not Open File", detail: err)
                }
            }
            .task(id: "\(req.id):\(filePath)") {
                await fileBrowserStore.loadFile(profile: profile, source: req.source, filePath: filePath)
            }
        } else if let req = activeFileBrowserRequest {
            VStack(spacing: 0) {
                HStack(spacing: 6) {
                    TextField("Filter workspace files…", text: $fileBrowserStore.searchQuery)
                        .textFieldStyle(.roundedBorder)
                        .controlSize(.small)
                    if !fileBrowserStore.currentDirPath.isEmpty {
                        Button("Up") {
                            let parent = (fileBrowserStore.currentDirPath as NSString).deletingLastPathComponent
                            let nextDir = parent == "." ? "" : parent
                            Task {
                                await fileBrowserStore.loadDirectory(profile: profile, source: req.source, dirPath: nextDir)
                            }
                        }
                        .controlSize(.small)
                    }
                }
                .padding(8)

                List {
                    if let err = fileBrowserStore.directoryError {
                        Text(err).font(.caption).foregroundStyle(.red)
                    }
                    let trimmedQuery = fileBrowserStore.searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !trimmedQuery.isEmpty {
                        ForEach(fileBrowserStore.fuzzySearchMatches) { match in
                            Button {
                                selectedFilePath = match.entry.path
                            } label: {
                                Label(match.entry.path, systemImage: "doc.text")
                                    .font(.caption.monospaced())
                            }
                            .buttonStyle(.plain)
                        }
                    } else {
                        ForEach(fileBrowserStore.entries) { entry in
                            Button {
                                if entry.kind == .dir {
                                    Task {
                                        await fileBrowserStore.loadDirectory(profile: profile, source: req.source, dirPath: entry.path)
                                    }
                                } else {
                                    selectedFilePath = entry.path
                                }
                            } label: {
                                Label(entry.name, systemImage: entry.kind == .dir ? "folder.fill" : "doc.text")
                                    .font(.caption.monospaced())
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
                .listStyle(.inset)
            }
            .onChange(of: fileBrowserStore.searchQuery) { _, newValue in
                guard !newValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                      !fileBrowserStore.hasLoadedRecursiveIndex else { return }
                Task {
                    await fileBrowserStore.loadSearchIndexIfNeeded(profile: profile, source: req.source)
                }
            }
            .task(id: req.id) {
                await fileBrowserStore.loadDirectory(profile: profile, source: req.source, dirPath: "", forceRefresh: true)
            }
        } else {
            emptyPlaceholder(
                icon: "folder",
                title: "Workspace Files Unavailable",
                detail: "Select a coding session with a workspace directory to browse files."
            )
        }
    }

    // MARK: - Tab 3: Paired PTY Terminal

    @ViewBuilder
    private var terminalTabView: some View {
        if let binding = inspectorStore.pairedTerminal {
            VStack(spacing: 0) {
                HStack(spacing: 8) {
                    Circle()
                        .fill(pairedTerminalStore.connectionState == .connected ? Color.green : Color.orange)
                        .frame(width: 7, height: 7)
                    Text(binding.title)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.white)
                        .lineLimit(1)
                    Spacer()
                    Button("Web") {
                        onOpenRouteInWindow(FastPathRouteBuilder.sessionHash(sessionID: binding.sessionID, hostID: binding.hostID))
                    }
                    .controlSize(.mini)
                    Button("Detach") {
                        pairedTerminalStore.disconnectAndWipe()
                        inspectorStore.clearPairedTerminal()
                    }
                    .controlSize(.mini)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(Color(red: 0x14 / 255.0, green: 0x19 / 255.0, blue: 0x22 / 255.0))

                ScrollViewReader { proxy in
                    ScrollView {
                        let renderedText = pairedTerminalStore.engine.exportRecentPlainText(maxLines: 400)
                        Text(renderedText.isEmpty ? "Connected to \(binding.title)…" : renderedText)
                            .font(.system(size: 11.5, design: .monospaced))
                            .foregroundStyle(Color(red: 0xE6 / 255.0, green: 0xED / 255.0, blue: 0xF3 / 255.0))
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(8)
                            .id("terminalBottom")
                    }
                    .onChange(of: pairedTerminalStore.bufferRevision) { _, _ in
                        proxy.scrollTo("terminalBottom", anchor: .bottom)
                    }
                }
                .background(Color(red: 0x0B / 255.0, green: 0x0E / 255.0, blue: 0x13 / 255.0))

                HStack(spacing: 6) {
                    TextField("Send command to shell…", text: $terminalCommandDraft)
                        .textFieldStyle(.roundedBorder)
                        .controlSize(.small)
                        .font(.system(size: 12, design: .monospaced))
                        .onSubmit { sendTerminalCommandDraft() }

                    Button("Send") { sendTerminalCommandDraft() }
                        .controlSize(.small)
                        .disabled(!pairedTerminalStore.canSendInput)
                    Button("^C") { pairedTerminalStore.sendSignal(.sigint) }
                        .controlSize(.small)
                        .disabled(!pairedTerminalStore.canSendInput)
                    Button("Esc") { _ = pairedTerminalStore.sendInput("\u{1b}") }
                        .controlSize(.small)
                        .disabled(!pairedTerminalStore.canSendInput)
                }
                .padding(8)
                .background(Color(nsColor: .controlBackgroundColor))
            }
            .onAppear {
                attachPairedTerminal(binding)
            }
            .onChange(of: binding.sessionID) { _, _ in
                attachPairedTerminal(binding)
            }
        } else {
            VStack(spacing: 12) {
                Image(systemName: "terminal")
                    .font(.system(size: 28, weight: .semibold))
                    .foregroundStyle(Color.accentColor)
                Text("Paired PTY Terminal")
                    .font(.subheadline.weight(.semibold))
                if let cwd = activeCwd, !cwd.isEmpty {
                    Text(cwd)
                        .font(.caption2.monospaced())
                        .foregroundStyle(.secondary)
                        .lineLimit(2)
                        .multilineTextAlignment(.center)

                    if !matchingWorkspaceShells.isEmpty {
                        ForEach(matchingWorkspaceShells.prefix(4)) { shell in
                            Button("Attach: \(shell.title)") {
                                let binding = WorkspacePairedTerminalBinding(
                                    sessionID: shell.sessionID,
                                    hostID: shell.hostID ?? effectiveHostID,
                                    cwd: shell.cwd,
                                    title: shell.title,
                                    adopted: shell.adopted,
                                    skipPermissionsEnabled: shell.skipPermissionsEnabled
                                )
                                inspectorStore.bindPairedTerminal(binding)
                                attachPairedTerminal(binding)
                            }
                            .controlSize(.small)
                        }
                    }

                    Button {
                        Task {
                            await inspectorStore.launchPairedShell(
                                profile: profile,
                                hostID: effectiveHostID,
                                cwd: cwd,
                                launcher: launcherClient
                            )
                            if let bound = inspectorStore.pairedTerminal {
                                attachPairedTerminal(bound)
                            }
                        }
                    } label: {
                        if inspectorStore.isStartingPairedTerminal {
                            ProgressView().controlSize(.small)
                        } else {
                            Label("Start Shell in Workspace", systemImage: "plus.circle.fill")
                        }
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(inspectorStore.isStartingPairedTerminal)
                } else {
                    Text("Select a coding session with a workspace folder to attach or start a paired shell.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                }

                if let err = inspectorStore.pairedTerminalError {
                    Text(err).font(.caption).foregroundStyle(.red)
                }
            }
            .padding(20)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }

    // MARK: - Tab 4: Session Artifacts

    private var artifactsTabView: some View {
        VStack(spacing: 0) {
            if let artifactsError {
                Label(artifactsError, systemImage: "exclamationmark.triangle.fill")
                    .font(.caption)
                    .foregroundStyle(.orange)
                    .padding(10)
            }
            if isLoadingArtifacts && artifacts.isEmpty {
                ProgressView("Loading session artifacts…")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if artifacts.isEmpty {
                emptyPlaceholder(
                    icon: "doc.richtext",
                    title: "No Session Artifacts",
                    detail: "Files and previews generated during this session appear here."
                )
            } else {
                List(artifacts) { item in
                    HStack(spacing: 8) {
                        Image(systemName: "doc.richtext")
                            .foregroundStyle(Color.accentColor)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(item.displayName)
                                .font(.caption.weight(.semibold))
                            if let summary = item.summary, !summary.isEmpty {
                                Text(summary)
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                                    .lineLimit(2)
                            }
                        }
                        Spacer()
                        Button("Open") {
                            Task { await openArtifactPreview(item) }
                        }
                        .controlSize(.mini)
                    }
                }
                .listStyle(.inset)
            }
        }
    }

    // MARK: - Actions & Loaders

    private func applyRouteFromWebView(_ url: URL?) {
        let parsed = MacInspectorRouteParser.parse(url: url)
        if let parsedHost = parsed.hostID, profile.kind == .hub {
            selectedHostID = parsedHost
        }
        if let parsedSession = parsed.sessionID, let parsedKind = parsed.kind {
            selectedSessionID = parsedSession
            selectedSessionKind = parsedKind
        }
    }

    private func refreshSessionsAndActiveTab() async {
        guard appState.isAuthenticated else { return }
        refreshGeneration &+= 1
        let capturedGen = refreshGeneration
        do {
            let snapshot = try await fleetClient.fetchHome(profile: profile, selectedHostID: selectedHostID)
            guard refreshGeneration == capturedGen, appState.isAuthenticated else { return }
            hosts = snapshot.hosts
            if profile.kind == .hub {
                selectedHostID = snapshot.selectedHostID ?? selectedHostID
            } else {
                selectedHostID = nil
            }
            sessions = snapshot.sessions
            shells = snapshot.shells
            if selectedSessionID == nil, let first = sessions.first(where: { !$0.isTerminal }) ?? sessions.first {
                selectedSessionID = first.sessionID
                selectedSessionKind = .session
            }
        } catch {
            // Keep inspector usable even if home summary failed transiently.
        }
        await refreshActiveTabContent()
    }

    private func refreshActiveTabContent() async {
        guard appState.isAuthenticated else { return }
        let capturedGen = refreshGeneration
        switch inspectorStore.selectedTab {
        case .diff, .artifacts:
            guard let req = activeDiffRequest else {
                diffDocument = .empty
                artifacts = []
                return
            }
            isLoadingDiff = req.kind == .session
            isLoadingArtifacts = true
            diffError = nil
            artifactsError = nil
            if req.kind == .session {
                do {
                    let dto = try await diffClient.fetchDiff(profile: profile, request: req, maxChars: 120_000)
                    guard refreshGeneration == capturedGen, appState.isAuthenticated else { return }
                    diffCwd = dto.cwd
                    diffDocument = GitDiffParser.parse(dto.diff, statusFiles: dto.files, serverTruncated: dto.truncated)
                } catch {
                    guard refreshGeneration == capturedGen else { return }
                    diffError = error.localizedDescription
                }
            }
            do {
                let res = try await diffClient.fetchArtifacts(profile: profile, request: req)
                guard refreshGeneration == capturedGen, appState.isAuthenticated else { return }
                artifacts = res.items
            } catch {
                guard refreshGeneration == capturedGen else { return }
                artifactsError = error.localizedDescription
            }
            isLoadingDiff = false
            isLoadingArtifacts = false

        case .code:
            if let req = activeFileBrowserRequest {
                await fileBrowserStore.loadDirectory(profile: profile, source: req.source, dirPath: fileBrowserStore.currentDirPath, forceRefresh: true)
            }

        case .terminal:
            if inspectorStore.pairedTerminal == nil, let firstShell = matchingWorkspaceShells.first {
                let binding = WorkspacePairedTerminalBinding(
                    sessionID: firstShell.sessionID,
                    hostID: firstShell.hostID ?? effectiveHostID,
                    cwd: firstShell.cwd,
                    title: firstShell.title,
                    adopted: firstShell.adopted,
                    skipPermissionsEnabled: firstShell.skipPermissionsEnabled
                )
                inspectorStore.bindPairedTerminal(binding)
                attachPairedTerminal(binding)
            }
        }
    }

    private func askAgentAboutDiffLine(file: GitDiffFile, line: GitDiffLine) {
        guard let req = activeDiffRequest else { return }
        let prompt = GitDiffPromptFormatter.askAgentPrompt(
            filePath: file.newPath,
            lineNumber: line.anchorLineNumber,
            snippet: line.text
        )
        let payload = DiffViewerAskAgentPayload(
            sessionId: req.sessionId,
            hostId: req.hostId,
            kind: req.kind,
            filePath: file.newPath,
            lineNumber: line.anchorLineNumber,
            promptText: prompt
        )
        deliverAskAgentPrefillOnly(payload)
    }

    private func askAgentAboutCodeLine(
        request: FileBrowserOpenRequest,
        preview: WorkspaceFilePreviewResponseDTO,
        lineNumber: Int,
        lineText: String
    ) {
        if let payload = CodeReaderAskAgentFormatter.buildAskAgentPayload(
            request: request,
            filePath: preview.path,
            lineNumber: lineNumber,
            endLineNumber: nil,
            snippet: lineText,
            language: preview.language
        ) {
            deliverAskAgentPrefillOnly(payload)
        } else {
            let formatted = CodeReaderAskAgentFormatter.formatLineReference(
                filePath: preview.path,
                lineNumber: lineNumber,
                endLineNumber: nil,
                snippet: lineText,
                language: preview.language
            )
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(formatted, forType: .string)
            onToast(NativeToastPayload(kind: .clipboard, message: "Copied Ask Agent reference"))
        }
    }

    /// Pre-fills the adjacent `WKWebView` composer strictly via `pocketagent:native-diff-ask-agent`
    /// (NEVER auto-sends), falling back to clipboard copy if the WebView cannot receive it.
    private func deliverAskAgentPrefillOnly(_ payload: DiffViewerAskAgentPayload) {
        if bridgeController.dispatchDiffAskAgent(payload) {
            onToast(NativeToastPayload(kind: .success, message: "Pre-filled composer (not sent)"))
        } else {
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(payload.promptText, forType: .string)
            onToast(NativeToastPayload(kind: .clipboard, message: "Copied Ask Agent reference (not sent)"))
        }
    }

    private func attachPairedTerminal(_ binding: WorkspacePairedTerminalBinding) {
        guard appState.isAuthenticated else { return }
        pairedTerminalStore.attach(
            profile: profile,
            sessionID: binding.sessionID,
            hostID: binding.hostID,
            initialTitle: binding.title,
            agentDisplayName: "Shell",
            cwd: binding.cwd,
            adopted: binding.adopted,
            skipPermissionsEnabled: binding.skipPermissionsEnabled
        )
    }

    private func sendTerminalCommandDraft() {
        let cmd = terminalCommandDraft
        guard !cmd.isEmpty else { return }
        if pairedTerminalStore.sendInput(cmd + "\r") {
            terminalCommandDraft = ""
        }
    }

    private func openArtifactPreview(_ item: DiffViewerArtifactItem) async {
        guard appState.isAuthenticated,
              let originGuard = OriginGuard(allowedURLString: profile.urlString),
              let url = URL(string: item.fileURLString),
              originGuard.isSameOriginNavigation(url: url) else {
            artifactsError = "Refused cross-origin or invalid artifact URL."
            return
        }
        var req = URLRequest(url: url)
        req.httpMethod = "GET"
        req.cachePolicy = .reloadIgnoringLocalCacheData
        if let cookie = await appState.cookieProvider.cookieHeader(for: url), !cookie.isEmpty {
            req.setValue(cookie, forHTTPHeaderField: "Cookie")
        }
        do {
            let (data, http) = try await transport.data(for: req, originGuard: originGuard)
            guard (200...299).contains(http.statusCode), appState.isAuthenticated else {
                artifactsError = "Artifact fetch returned HTTP \(http.statusCode)."
                return
            }
            cleanupPreviewTempDir()
            let dir = FileManager.default.temporaryDirectory
                .appendingPathComponent("pa-mac-artifact-\(UUID().uuidString)", isDirectory: true)
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            let safeName = FilenameSanitizer.sanitize(item.displayName)
            let dest = dir.appendingPathComponent(safeName)
            try data.write(to: dest, options: .atomic)
            previewTempDir = dir
            NSWorkspace.shared.open(dest)
        } catch {
            artifactsError = error.localizedDescription
        }
    }

    private func cleanupPreviewTempDir() {
        if let dir = previewTempDir {
            try? FileManager.default.removeItem(at: dir)
            previewTempDir = nil
        }
    }

    private func wipeAllMemory() {
        refreshGeneration &+= 1
        hosts = []
        selectedHostID = nil
        sessions = []
        shells = []
        selectedSessionID = nil
        diffDocument = .empty
        diffCwd = ""
        diffError = nil
        artifacts = []
        artifactsError = nil
        selectedFilePath = nil
        selectedCodeLine = nil
        terminalCommandDraft = ""
        fileBrowserStore.clearAll()
        pairedTerminalStore.disconnectAndWipe()
        inspectorStore.clearPairedTerminal()
        cleanupPreviewTempDir()
    }

    private func emptyPlaceholder(icon: String, title: String, detail: String) -> some View {
        VStack(spacing: 8) {
            Image(systemName: icon)
                .font(.title2)
                .foregroundStyle(.secondary)
            Text(title)
                .font(.subheadline.weight(.semibold))
            Text(detail)
                .font(.caption)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
        }
        .padding(20)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func linePrefix(_ kind: GitDiffLineKind) -> String {
        switch kind {
        case .addition: return "+"
        case .deletion: return "-"
        case .context, .noNewline: return " "
        }
    }

    private func lineColor(_ kind: GitDiffLineKind) -> Color {
        switch kind {
        case .addition: return .green
        case .deletion: return .red
        case .context, .noNewline: return .secondary
        }
    }

    private func lineBackground(_ kind: GitDiffLineKind) -> Color {
        switch kind {
        case .addition: return Color.green.opacity(0.10)
        case .deletion: return Color.red.opacity(0.10)
        case .context, .noNewline: return Color.clear
        }
    }

    private func syntaxTintedLine(_ line: String, language: String?) -> Text {
        let tokens = CodeReaderSyntaxHighlighter.tokenizeLine(line, language: language)
        guard !tokens.isEmpty else { return Text(" ") }
        return tokens.reduce(Text("")) { partial, token in
            partial + Text(token.text).foregroundColor(codeTokenColor(token.kind))
        }
    }

    private func codeTokenColor(_ kind: NativeCodeTokenKind) -> Color {
        switch kind {
        case .plain: return Color(red: 0xE6 / 255.0, green: 0xEC / 255.0, blue: 0xF5 / 255.0)
        case .keyword: return Color(red: 0xFF / 255.0, green: 0x7B / 255.0, blue: 0xB0 / 255.0)
        case .string: return Color(red: 0xA5 / 255.0, green: 0xD6 / 255.0, blue: 0xFF / 255.0)
        case .comment: return Color(red: 0x8B / 255.0, green: 0x99 / 255.0, blue: 0xAF / 255.0)
        case .number: return Color(red: 0x79 / 255.0, green: 0xC0 / 255.0, blue: 0xFF / 255.0)
        case .typeName: return Color(red: 0xFF / 255.0, green: 0xA6 / 255.0, blue: 0x57 / 255.0)
        }
    }
}
#endif
