#if os(macOS)
import AppKit
import Foundation
import PocketAgentCore
import SwiftUI

/// Native macOS Workspace File Browser & syntax-highlighted Code Reader sheet (`PA-421`,
/// mirrors iOS `PA-395` `NativeFileBrowserView`).
///
/// Privacy & security invariants:
/// - Strictly memory-only: clears directory trees, fuzzy search indices, and file previews
///   immediately on dismiss, App Lock, logout, server switch, or server deletion.
/// - Read-only: never modifies workspace files on disk.
/// - **Ask Agent** strictly pre-fills the composer or inserts a sanitized bracketed paste
///   into an active PTY terminal — NEVER auto-sending or executing.
public struct MacNativeFileBrowserView: View {
    @ObservedObject var appState: MacAppState
    @ObservedObject var browserStore: NativeFileBrowserStore

    public let profile: ServerProfile?
    public let request: FileBrowserOpenRequest
    public let onAskAgent: (DiffViewerAskAgentPayload) -> DiffViewerAskAgentDeliveryOutcome
    public let onOpenDiffViewer: ((DiffViewerOpenRequest) -> Void)?
    public let onDismiss: () -> Void

    @State private var selectedFilePath: String?

    public init(
        appState: MacAppState,
        browserStore: NativeFileBrowserStore,
        profile: ServerProfile?,
        request: FileBrowserOpenRequest,
        onAskAgent: @escaping (DiffViewerAskAgentPayload) -> DiffViewerAskAgentDeliveryOutcome,
        onOpenDiffViewer: ((DiffViewerOpenRequest) -> Void)? = nil,
        onDismiss: @escaping () -> Void
    ) {
        self.appState = appState
        self.browserStore = browserStore
        self.profile = profile
        self.request = request
        self.onAskAgent = onAskAgent
        self.onOpenDiffViewer = onOpenDiffViewer
        self.onDismiss = onDismiss
        _selectedFilePath = State(initialValue: request.initialPath)
    }

    private var trimmedSearchQuery: String {
        browserStore.searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var sessionDiffRequest: DiffViewerOpenRequest? {
        guard case .session(let sid, let hid, _, _, let transport) = request.source,
              NativeChromeValidator.isValidOpaqueID(sid) else {
            return nil
        }
        return DiffViewerOpenRequest(
            sessionId: sid,
            hostId: hid,
            initialPath: selectedFilePath,
            kind: .session,
            initialTab: .diff,
            transport: transport
        )
    }

    public var body: some View {
        VStack(spacing: 0) {
            headerBar
            Divider()

            if appState.isLocked {
                lockedPlaceholder
            } else {
                HSplitView {
                    browserColumn
                        .frame(minWidth: 230, idealWidth: 290, maxWidth: 420)

                    Group {
                        if let path = selectedFilePath {
                            MacNativeCodeReaderView(
                                appState: appState,
                                browserStore: browserStore,
                                profile: profile,
                                request: request,
                                filePath: path,
                                initialLine: path == request.initialPath ? request.initialLine : nil,
                                onAskAgent: onAskAgent,
                                dismissOnAskAgent: true,
                                onDismissHost: cleanupAndDismiss
                            )
                            .id("\(profile?.id.uuidString ?? "none"):\(request.id):\(path)")
                        } else {
                            codeReaderPlaceholder
                        }
                    }
                    .frame(minWidth: 520, maxWidth: .infinity, maxHeight: .infinity)
                }
            }
        }
        .frame(minWidth: 860, idealWidth: 1100, minHeight: 540, idealHeight: 700)
        .background(Color(nsColor: .windowBackgroundColor))
        .accessibilityIdentifier("macFileBrowser.sheet")
        .task(id: "\(profile?.id.uuidString ?? "none"):\(request.id)") {
            guard !appState.isLocked,
                  AppLockPolicy.allowsFileBrowserPresentation(isLocked: appState.isLocked) else {
                cleanupAndDismiss()
                return
            }
            let initialDir: String
            if let initialPath = request.initialPath,
               let slash = initialPath.lastIndex(of: "/") {
                initialDir = String(initialPath[..<slash])
            } else {
                initialDir = ""
            }
            await browserStore.loadDirectory(
                profile: profile,
                source: request.source,
                dirPath: initialDir,
                forceRefresh: true
            )
            if let initialPath = request.initialPath, !initialPath.isEmpty {
                selectedFilePath = initialPath
            }
        }
        .onChange(of: browserStore.searchQuery) { _, newValue in
            guard !newValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                  !browserStore.hasLoadedRecursiveIndex,
                  !appState.isLocked else { return }
            Task { @MainActor in
                await browserStore.loadSearchIndexIfNeeded(
                    profile: profile,
                    source: request.source
                )
            }
        }
        .onChange(of: appState.isLocked) { _, locked in
            if locked {
                cleanupAndDismiss()
            }
        }
        .onChange(of: appState.memoryWipeSequence) { _, _ in
            selectedFilePath = nil
            browserStore.clearAll()
            if appState.isLocked {
                onDismiss()
            }
        }
        .onChange(of: appState.authLogoutSequence) { _, _ in
            selectedFilePath = nil
            browserStore.clearAll()
        }
        .onChange(of: profile?.id) { _, _ in
            selectedFilePath = nil
            browserStore.clearAll()
        }
        .onDisappear {
            selectedFilePath = nil
            browserStore.clearAll()
        }
    }

    // MARK: - Header

    private var headerBar: some View {
        HStack(spacing: 10) {
            Image(systemName: "folder.fill")
                .font(.title3)
                .foregroundStyle(Color.accentColor)

            VStack(alignment: .leading, spacing: 1) {
                HStack(spacing: 6) {
                    Text(request.source.displayTitle)
                        .font(.headline)
                        .lineLimit(1)
                    if let profile,
                       let badge = HostColorTagResolver.resolveBadge(for: profile, hostID: request.source.hostID) {
                        MacHostColorBadgePill(badge: badge, compact: true)
                    } else if let hostID = request.source.hostID, !hostID.isEmpty {
                        Text(hostID)
                            .font(.caption2.weight(.semibold))
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1)
                            .background(Color(nsColor: .controlBackgroundColor), in: Capsule())
                            .foregroundStyle(.secondary)
                    }
                }
                if !browserStore.resolvedCwd.isEmpty {
                    Text(browserStore.resolvedCwd)
                        .font(.caption.monospaced())
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                } else {
                    Text("Read-only workspace file browser")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }

            Spacer(minLength: 8)

            if let diffReq = sessionDiffRequest, let onOpenDiffViewer {
                Button {
                    guard AppLockPolicy.allowsDiffViewerPresentation(isLocked: appState.isLocked) else { return }
                    onOpenDiffViewer(diffReq)
                } label: {
                    Label("View Diff", systemImage: "doc.text.magnifyingglass")
                        .font(.caption.weight(.medium))
                }
                .controlSize(.small)
                .disabled(appState.isLocked)
                .help("Open full Git diff viewer")
                .accessibilityIdentifier("macFileBrowser.viewDiffButton")
            }

            Button {
                guard !appState.isLocked else { return }
                Task { @MainActor in
                    await browserStore.loadDirectory(
                        profile: profile,
                        source: request.source,
                        dirPath: browserStore.currentDirPath,
                        forceRefresh: true
                    )
                    if browserStore.hasLoadedRecursiveIndex {
                        await browserStore.loadSearchIndexIfNeeded(
                            profile: profile,
                            source: request.source,
                            forceRefresh: true
                        )
                    }
                    if let path = selectedFilePath {
                        await browserStore.openFile(
                            profile: profile,
                            source: request.source,
                            filePath: path,
                            forceRefresh: true
                        )
                    }
                }
            } label: {
                if browserStore.isLoadingDirectory {
                    ProgressView().controlSize(.small)
                } else {
                    Image(systemName: "arrow.clockwise")
                }
            }
            .buttonStyle(.borderless)
            .disabled(appState.isLocked || browserStore.isLoadingDirectory)
            .help("Refresh directory and current file")
            .accessibilityLabel("Refresh files")
            .accessibilityIdentifier("macFileBrowser.refreshButton")

            Button("Done") {
                cleanupAndDismiss()
            }
            .keyboardShortcut(.escape, modifiers: [])
            .controlSize(.regular)
            .accessibilityIdentifier("macFileBrowser.doneButton")
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .background(Color(nsColor: .controlBackgroundColor))
    }

    // MARK: - Browser Column

    private var browserColumn: some View {
        VStack(spacing: 0) {
            HStack(spacing: 6) {
                Image(systemName: "magnifyingglass")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                TextField("Fuzzy search filenames & paths…", text: $browserStore.searchQuery)
                    .textFieldStyle(.plain)
                    .font(.caption)
                    .disabled(appState.isLocked)
                    .accessibilityIdentifier("macFileBrowser.searchField")
                if !browserStore.searchQuery.isEmpty {
                    Button {
                        browserStore.searchQuery = ""
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 6)
            .background(Color(nsColor: .textBackgroundColor))
            .overlay(
                RoundedRectangle(cornerRadius: 6)
                    .stroke(Color(nsColor: .separatorColor), lineWidth: 1)
            )
            .padding(8)

            if trimmedSearchQuery.isEmpty {
                breadcrumbBar
            }

            Divider()

            List {
                if let dirError = browserStore.directoryError {
                    Section {
                        HStack(alignment: .top, spacing: 6) {
                            Image(systemName: "exclamationmark.triangle.fill")
                                .foregroundStyle(.red)
                            Text(dirError)
                                .font(.caption)
                                .foregroundStyle(.red)
                        }
                    }
                    .accessibilityIdentifier("macFileBrowser.errorBanner")
                }

                if !trimmedSearchQuery.isEmpty {
                    fuzzySearchSection
                } else {
                    directoryEntriesSection
                }
            }
            .listStyle(.inset)
            .accessibilityIdentifier("macFileBrowser.list")
        }
    }

    private var breadcrumbBar: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 4) {
                ForEach(Array(browserStore.breadcrumbSegments.enumerated()), id: \.offset) { idx, seg in
                    if idx > 0 {
                        Image(systemName: "chevron.right")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(.secondary)
                    }
                    let isLast = idx == browserStore.breadcrumbSegments.count - 1
                    Button {
                        guard !isLast, !appState.isLocked else { return }
                        Task { @MainActor in
                            await browserStore.loadDirectory(
                                profile: profile,
                                source: request.source,
                                dirPath: seg.path
                            )
                        }
                    } label: {
                        Text(seg.label)
                            .font(.caption.monospaced().weight(isLast ? .bold : .medium))
                            .foregroundStyle(isLast ? Color.primary : Color.accentColor)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(
                                isLast ? Color(nsColor: .controlBackgroundColor) : Color.accentColor.opacity(0.10),
                                in: Capsule()
                            )
                    }
                    .buttonStyle(.plain)
                    .disabled(isLast || appState.isLocked)
                    .accessibilityIdentifier("macFileBrowser.crumb.\(seg.label)")
                }
            }
            .padding(.horizontal, 8)
            .padding(.bottom, 6)
        }
    }

    @ViewBuilder
    private var directoryEntriesSection: some View {
        if browserStore.isLoadingDirectory && browserStore.entries.isEmpty {
            Section {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text("Loading directory…")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                .padding(.vertical, 8)
            }
        } else if browserStore.entries.isEmpty && browserStore.directoryError == nil {
            Section {
                VStack(spacing: 6) {
                    Image(systemName: "folder")
                        .font(.title3)
                        .foregroundStyle(.secondary)
                    Text("This folder is empty.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 16)
            }
            .accessibilityIdentifier("macFileBrowser.emptyState")
        } else {
            Section {
                if !browserStore.currentDirPath.isEmpty {
                    let parent = parentDir(of: browserStore.currentDirPath)
                    Button {
                        guard !appState.isLocked else { return }
                        Task { @MainActor in
                            await browserStore.loadDirectory(
                                profile: profile,
                                source: request.source,
                                dirPath: parent
                            )
                        }
                    } label: {
                        HStack(spacing: 8) {
                            Image(systemName: "arrow.turn.up.left")
                                .font(.caption)
                                .foregroundStyle(Color.accentColor)
                                .frame(width: 16)
                            Text("..")
                                .font(.caption.monospaced().weight(.semibold))
                                .foregroundStyle(Color.accentColor)
                            Spacer()
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("macFileBrowser.parentDirButton")
                }

                ForEach(browserStore.entries) { entry in
                    entryRow(entry, showParentPath: false)
                }
            } header: {
                HStack {
                    Text(browserStore.currentDirPath.isEmpty ? "Repository Root" : browserStore.currentDirPath)
                        .lineLimit(1)
                    Spacer()
                    Text("\(browserStore.entries.count)")
                        .font(.caption2.monospacedDigit())
                }
            } footer: {
                Text(browserStore.isCurrentDirTruncated
                     ? "Directory listing capped for performance. Use search to find deeper files."
                     : "Read-only. Skipping .git/, node_modules/, and secret .env/key files.")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }
        }
    }

    @ViewBuilder
    private var fuzzySearchSection: some View {
        let matches = browserStore.fuzzySearchMatches
        Section {
            if browserStore.isLoadingSearchIndex && matches.isEmpty {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text("Indexing workspace files…")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                .padding(.vertical, 6)
            } else if matches.isEmpty {
                Text("No files matching \"\(browserStore.searchQuery)\".")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .padding(.vertical, 6)
            } else {
                ForEach(matches) { match in
                    entryRow(match.entry, showParentPath: true)
                }
            }
        } header: {
            HStack {
                Text("Search Results (\(matches.count))")
                Spacer()
                if browserStore.isLoadingSearchIndex {
                    ProgressView().controlSize(.mini)
                }
            }
        } footer: {
            if browserStore.isRecursiveIndexTruncated {
                Text("Search index capped at first 1,500 entries (skipping .git/ and node_modules/).")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }
        }
        .accessibilityIdentifier("macFileBrowser.searchResultsSection")
    }

    private func entryRow(_ entry: WorkspaceFileEntryDTO, showParentPath: Bool) -> some View {
        let isSelected = selectedFilePath == entry.path && entry.kind == .file
        return Button {
            guard !appState.isLocked else { return }
            if entry.kind == .dir {
                browserStore.searchQuery = ""
                Task { @MainActor in
                    await browserStore.loadDirectory(
                        profile: profile,
                        source: request.source,
                        dirPath: entry.path
                    )
                }
            } else {
                selectedFilePath = entry.path
            }
        } label: {
            HStack(spacing: 8) {
                Image(systemName: iconName(for: entry))
                    .font(.caption.weight(.medium))
                    .foregroundStyle(iconColor(for: entry))
                    .frame(width: 16)

                VStack(alignment: .leading, spacing: 1) {
                    Text(entry.name)
                        .font(.caption.monospaced().weight(entry.kind == .dir ? .semibold : .regular))
                        .lineLimit(1)
                    if showParentPath && !entry.parentDirectory.isEmpty {
                        Text(entry.parentDirectory)
                            .font(.caption2.monospaced())
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                }

                Spacer(minLength: 4)

                if let sizeLabel = entry.formattedSize {
                    Text(sizeLabel)
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(.secondary)
                }

                if entry.kind == .dir {
                    Image(systemName: "chevron.right")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
            }
            .padding(.vertical, 2)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .listRowBackground(isSelected ? Color.accentColor.opacity(0.16) : Color.clear)
        .accessibilityIdentifier("macFileBrowser.entry.\(entry.path)")
    }

    private var codeReaderPlaceholder: some View {
        VStack(spacing: 10) {
            Image(systemName: "doc.text.magnifyingglass")
                .font(.system(size: 36, weight: .light))
                .foregroundStyle(.secondary)
            Text("Select a file to read")
                .font(.headline)
            Text("Browse the repository tree or fuzzy search by filename. Click any line (Shift-click for a range) to pre-fill Ask Agent.")
                .font(.caption)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 340)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color(nsColor: .textBackgroundColor))
        .accessibilityIdentifier("macCodeReader.placeholder")
    }

    private var lockedPlaceholder: some View {
        VStack(spacing: 10) {
            Image(systemName: "lock.fill")
                .font(.system(size: 32, weight: .semibold))
                .foregroundStyle(.secondary)
            Text("Unlock PocketAgent to browse workspace files.")
                .font(.subheadline)
                .foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func parentDir(of path: String) -> String {
        guard let slash = path.lastIndex(of: "/") else { return "" }
        return String(path[..<slash])
    }

    private func iconName(for entry: WorkspaceFileEntryDTO) -> String {
        if entry.kind == .dir { return "folder.fill" }
        switch entry.extension?.lowercased() {
        case "swift": return "swift"
        case "ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "rs", "go", "c", "cpp", "h", "java", "kt":
            return "chevron.left.forwardslash.chevron.right"
        case "md", "markdown": return "doc.richtext"
        case "json", "yml", "yaml", "toml", "xml", "plist": return "curlybraces"
        case "sh", "bash", "zsh": return "terminal"
        default: return "doc.text"
        }
    }

    private func iconColor(for entry: WorkspaceFileEntryDTO) -> Color {
        if entry.kind == .dir { return .accentColor }
        switch entry.extension?.lowercased() {
        case "swift": return .orange
        case "ts", "tsx": return .blue
        case "js", "jsx", "mjs": return .yellow
        case "py": return .green
        case "rs": return .red
        case "md", "markdown": return .accentColor
        default: return .secondary
        }
    }

    private func cleanupAndDismiss() {
        selectedFilePath = nil
        browserStore.clearAll()
        onDismiss()
    }
}

// MARK: - Syntax-Highlighted Read-Only Code Reader

/// Native macOS syntax-highlighted read-only source file viewer with line numbers,
/// copy snippet, line-range selection, and click-line **Ask Agent** pre-fill
/// (strictly pre-fill only — NEVER auto-sending) (`PA-421`).
public struct MacNativeCodeReaderView: View {
    private enum FeedbackBanner: Equatable {
        case success(String)
        case info(String)
    }

    @ObservedObject var appState: MacAppState
    @ObservedObject var browserStore: NativeFileBrowserStore

    public let profile: ServerProfile?
    public let request: FileBrowserOpenRequest
    public let filePath: String
    public let initialLine: Int?
    public let onAskAgent: (DiffViewerAskAgentPayload) -> DiffViewerAskAgentDeliveryOutcome
    public let dismissOnAskAgent: Bool
    public let onDismissHost: () -> Void

    @State private var selectedStartLine: Int?
    @State private var selectedEndLine: Int?
    @State private var wrapLines = false
    @State private var fontSizePt: Double = 12.5
    @State private var feedback: FeedbackBanner?
    @State private var copiedFile = false
    @State private var feedbackResetTask: Task<Void, Never>?

    private let consoleBg = Color(red: 0x0B / 255.0, green: 0x0E / 255.0, blue: 0x13 / 255.0)
    private let consoleGutterBg = Color(red: 0x11 / 255.0, green: 0x15 / 255.0, blue: 0x1D / 255.0)

    public init(
        appState: MacAppState,
        browserStore: NativeFileBrowserStore,
        profile: ServerProfile?,
        request: FileBrowserOpenRequest,
        filePath: String,
        initialLine: Int? = nil,
        onAskAgent: @escaping (DiffViewerAskAgentPayload) -> DiffViewerAskAgentDeliveryOutcome,
        dismissOnAskAgent: Bool = true,
        onDismissHost: @escaping () -> Void
    ) {
        self.appState = appState
        self.browserStore = browserStore
        self.profile = profile
        self.request = request
        self.filePath = filePath
        self.initialLine = initialLine
        self.onAskAgent = onAskAgent
        self.dismissOnAskAgent = dismissOnAskAgent
        self.onDismissHost = onDismissHost
    }

    private var preview: WorkspaceFilePreviewResponseDTO? {
        guard browserStore.activeFilePath == filePath else { return nil }
        return browserStore.activePreview
    }

    private var selectedRange: ClosedRange<Int>? {
        guard let start = selectedStartLine else { return nil }
        let end = selectedEndLine ?? start
        return min(start, end)...max(start, end)
    }

    public var body: some View {
        VStack(spacing: 0) {
            if let preview {
                fileHeaderStrip(preview)
                Divider()
            }

            if let feedback {
                feedbackBar(feedback)
                Divider()
            }

            if appState.isLocked {
                VStack(spacing: 8) {
                    Image(systemName: "lock.fill")
                        .font(.title2)
                        .foregroundStyle(.secondary)
                    Text("Locked")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if browserStore.isLoadingFile && preview == nil {
                VStack(spacing: 10) {
                    ProgressView()
                    Text("Loading \(filePath)…")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if let err = browserStore.fileError, preview == nil {
                VStack(spacing: 10) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.title2)
                        .foregroundStyle(.orange)
                    Text(err)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                        .padding(.horizontal, 24)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .accessibilityIdentifier("macCodeReader.errorState")
            } else if let preview {
                codeContentView(preview)
            }
        }
        .accessibilityIdentifier("macCodeReader.view")
        .task(id: filePath) {
            selectedStartLine = initialLine
            selectedEndLine = nil
            feedback = nil
            await browserStore.openFile(
                profile: profile,
                source: request.source,
                filePath: filePath
            )
        }
        .onDisappear {
            feedbackResetTask?.cancel()
            feedbackResetTask = nil
        }
    }

    private func fileHeaderStrip(_ preview: WorkspaceFilePreviewResponseDTO) -> some View {
        HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(preview.path)
                        .font(.caption.monospaced().weight(.semibold))
                        .lineLimit(1)
                        .truncationMode(.middle)
                        .textSelection(.enabled)

                    if let lang = preview.language, !lang.isEmpty {
                        Text(lang.uppercased())
                            .font(.caption2.monospaced().weight(.bold))
                            .padding(.horizontal, 5)
                            .padding(.vertical, 1)
                            .background(Color.accentColor.opacity(0.14), in: Capsule())
                            .foregroundStyle(Color.accentColor)
                    }

                    Text("\(preview.lineCount) L")
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(.secondary)

                    if preview.truncated {
                        Label("Capped at 256 KiB", systemImage: "scissors")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(.orange)
                            .accessibilityIdentifier("macCodeReader.truncationBadge")
                    }
                }

                Text("Click any line (Shift-click for a range) to Ask Agent — pre-fills only, never auto-sends")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }

            Spacer(minLength: 8)

            HStack(spacing: 2) {
                Button {
                    fontSizePt = max(10.0, fontSizePt - 1.0)
                } label: {
                    Text("A-")
                        .font(.caption2.weight(.semibold))
                }
                .buttonStyle(.bordered)
                .controlSize(.mini)
                .help("Decrease font size")

                Button {
                    fontSizePt = min(20.0, fontSizePt + 1.0)
                } label: {
                    Text("A+")
                        .font(.caption2.weight(.semibold))
                }
                .buttonStyle(.bordered)
                .controlSize(.mini)
                .help("Increase font size")
            }

            Button {
                wrapLines.toggle()
            } label: {
                Image(systemName: wrapLines ? "text.alignleft" : "arrow.left.and.right.text.vertical")
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .help(wrapLines ? "Disable line wrap" : "Wrap long lines")
            .accessibilityLabel(wrapLines ? "Disable line wrap" : "Wrap long lines")
            .accessibilityIdentifier("macCodeReader.wrapToggleButton")

            Button {
                copySnippetOrFile(preview)
            } label: {
                Label(
                    copiedFile ? "Copied" : (selectedRange == nil ? "Copy File" : "Copy Snippet"),
                    systemImage: copiedFile ? "checkmark" : "doc.on.doc"
                )
                .font(.caption.weight(.medium))
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .disabled(appState.isLocked)
            .accessibilityIdentifier("macCodeReader.copySnippetButton")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(Color(nsColor: .windowBackgroundColor))
    }

    private func feedbackBar(_ banner: FeedbackBanner) -> some View {
        let message: String
        let isSuccess: Bool
        switch banner {
        case .success(let msg):
            message = msg
            isSuccess = true
        case .info(let msg):
            message = msg
            isSuccess = false
        }
        return HStack(spacing: 8) {
            Image(systemName: isSuccess ? "checkmark.circle.fill" : "info.circle.fill")
                .foregroundStyle(isSuccess ? Color.green : Color.accentColor)
            Text(message)
                .font(.caption.weight(.medium))
            Spacer()
            Button {
                feedback = nil
            } label: {
                Image(systemName: "xmark")
                    .font(.caption2.weight(.bold))
                    .foregroundStyle(.secondary)
            }
            .buttonStyle(.plain)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .background((isSuccess ? Color.green : Color.accentColor).opacity(0.12))
        .accessibilityIdentifier("macCodeReader.feedbackBanner")
    }

    private func codeContentView(_ preview: WorkspaceFilePreviewResponseDTO) -> some View {
        let lines = preview.lines
        let gutterDigits = max(3, String(lines.count).count)
        let gutterWidth = CGFloat(gutterDigits * 8 + 18)

        return ScrollViewReader { proxy in
            VStack(spacing: 0) {
                GeometryReader { geo in
                    ScrollView(.vertical) {
                        if wrapLines {
                            codeLinesStack(
                                preview: preview,
                                lines: lines,
                                language: preview.language,
                                gutterWidth: gutterWidth,
                                wrap: true
                            )
                            .frame(minWidth: geo.size.width, alignment: .leading)
                        } else {
                            ScrollView(.horizontal, showsIndicators: true) {
                                codeLinesStack(
                                    preview: preview,
                                    lines: lines,
                                    language: preview.language,
                                    gutterWidth: gutterWidth,
                                    wrap: false
                                )
                                .frame(minWidth: geo.size.width, alignment: .leading)
                            }
                        }
                    }
                    .background(consoleBg)
                }
                .onAppear {
                    if let target = initialLine, target >= 1, target <= lines.count {
                        DispatchQueue.main.async {
                            proxy.scrollTo(target, anchor: .center)
                        }
                    }
                }

                if let range = selectedRange {
                    Divider()
                    selectedLineActionBar(preview: preview, lines: lines, range: range)
                }
            }
        }
    }

    private func codeLinesStack(
        preview: WorkspaceFilePreviewResponseDTO,
        lines: [String],
        language: String?,
        gutterWidth: CGFloat,
        wrap: Bool
    ) -> some View {
        LazyVStack(alignment: .leading, spacing: 0) {
            ForEach(Array(lines.enumerated()), id: \.offset) { idx, lineText in
                let lineNumber = idx + 1
                let isSelected = selectedRange?.contains(lineNumber) == true
                HStack(alignment: .firstTextBaseline, spacing: 0) {
                    Text("\(lineNumber)")
                        .font(.system(size: max(9.5, fontSizePt - 1.5), design: .monospaced))
                        .foregroundStyle(isSelected ? Color.white : Color.white.opacity(0.45))
                        .frame(width: gutterWidth, alignment: .trailing)
                        .padding(.trailing, 10)
                        .padding(.vertical, 2)
                        .background(isSelected ? Color.accentColor.opacity(0.5) : consoleGutterBg)

                    syntaxTintedLine(lineText, language: language)
                        .font(.system(size: fontSizePt, design: .monospaced))
                        .fixedSize(horizontal: !wrap, vertical: wrap)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 2)

                    if !wrap {
                        Spacer(minLength: 16)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(isSelected ? Color.accentColor.opacity(0.24) : Color.clear)
                .contentShape(Rectangle())
                .id(lineNumber)
                .onTapGesture {
                    handleLineClick(lineNumber)
                }
                .contextMenu {
                    Button {
                        triggerAskAgent(preview: preview, lines: lines, range: lineNumber...lineNumber)
                    } label: {
                        Label(
                            request.source.askAgentTransport == .terminal
                                ? "Insert line \(lineNumber) in terminal"
                                : "Ask Agent about line \(lineNumber)",
                            systemImage: request.source.askAgentTransport == .terminal ? "terminal" : "sparkles"
                        )
                    }
                    Button {
                        guard !appState.isLocked else { return }
                        NSPasteboard.general.clearContents()
                        NSPasteboard.general.setString(lineText, forType: .string)
                        feedback = .success("Copied line \(lineNumber).")
                    } label: {
                        Label("Copy Line", systemImage: "doc.on.doc")
                    }
                }
                .accessibilityIdentifier("macCodeReader.line.\(lineNumber)")
            }
        }
        .padding(.vertical, 6)
    }

    private func selectedLineActionBar(
        preview: WorkspaceFilePreviewResponseDTO,
        lines: [String],
        range: ClosedRange<Int>
    ) -> some View {
        let label = range.lowerBound == range.upperBound
            ? "Line \(range.lowerBound)"
            : "Lines \(range.lowerBound)-\(range.upperBound)"
        return HStack(spacing: 10) {
            Text("\(preview.name):\(range.lowerBound)\(range.upperBound > range.lowerBound ? "-\(range.upperBound)" : "")")
                .font(.caption.monospaced().weight(.semibold))
                .lineLimit(1)
                .truncationMode(.middle)

            Text(label)
                .font(.caption2)
                .foregroundStyle(.secondary)

            Button {
                triggerAskAgent(preview: preview, lines: lines, range: range)
            } label: {
                Label(
                    request.source.askAgentSessionID == nil
                        ? "Copy Ask Agent Ref"
                        : (request.source.askAgentTransport == .terminal
                            ? "Insert in Terminal"
                            : "Ask Agent"),
                    systemImage: request.source.askAgentTransport == .terminal ? "terminal" : "sparkles"
                )
                .font(.caption.weight(.semibold))
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.small)
            .disabled(appState.isLocked)
            .accessibilityIdentifier("macCodeReader.askAgentButton")

            Button {
                guard !appState.isLocked else { return }
                let snippet = sliceLines(lines, range: range)
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(snippet, forType: .string)
                feedback = .success("Copied \(label) snippet.")
            } label: {
                Label("Copy Snippet", systemImage: "doc.on.doc")
                    .font(.caption.weight(.medium))
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .disabled(appState.isLocked)
            .accessibilityIdentifier("macCodeReader.copySelectedSnippetButton")

            if range.upperBound < lines.count {
                Button("+5 L") {
                    selectedEndLine = min(lines.count, range.upperBound + 5)
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .font(.caption.monospaced().weight(.semibold))
                .accessibilityIdentifier("macCodeReader.extendRangeButton")
            }

            Spacer(minLength: 4)

            Button {
                selectedStartLine = nil
                selectedEndLine = nil
            } label: {
                Image(systemName: "xmark.circle.fill")
                    .foregroundStyle(.secondary)
            }
            .buttonStyle(.plain)
            .help("Clear line selection")
            .accessibilityLabel("Clear line selection")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(Color(nsColor: .controlBackgroundColor))
        .accessibilityIdentifier("macCodeReader.lineActionBar")
    }

    // MARK: - Actions

    private func handleLineClick(_ lineNumber: Int) {
        guard !appState.isLocked else { return }
        let extend = NSEvent.modifierFlags.contains(.shift)
        let next = MacOpsPolicy.nextLineSelection(
            currentStart: selectedStartLine,
            currentEnd: selectedEndLine,
            tappedLine: lineNumber,
            extendRange: extend
        )
        selectedStartLine = next.start
        selectedEndLine = next.end
    }

    private func sliceLines(_ lines: [String], range: ClosedRange<Int>) -> String {
        let lowerIdx = max(0, range.lowerBound - 1)
        let upperIdx = min(lines.count - 1, range.upperBound - 1)
        guard lowerIdx <= upperIdx else { return "" }
        return lines[lowerIdx...upperIdx].joined(separator: "\n")
    }

    private func copySnippetOrFile(_ preview: WorkspaceFilePreviewResponseDTO) {
        guard !appState.isLocked else { return }
        let text: String
        if let range = selectedRange {
            text = sliceLines(preview.lines, range: range)
        } else {
            text = preview.content
        }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
        copiedFile = true
        feedback = .success(selectedRange == nil ? "Copied file preview." : "Copied selected snippet.")
        feedbackResetTask?.cancel()
        feedbackResetTask = Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(1500))
            guard !Task.isCancelled else { return }
            copiedFile = false
        }
    }

    private func triggerAskAgent(
        preview: WorkspaceFilePreviewResponseDTO,
        lines: [String],
        range: ClosedRange<Int>
    ) {
        guard !appState.isLocked else { return }
        let snippet = sliceLines(lines, range: range)
        let endLine = range.upperBound > range.lowerBound ? range.upperBound : nil

        if let payload = CodeReaderAskAgentFormatter.buildAskAgentPayload(
            request: request,
            filePath: preview.path,
            lineNumber: range.lowerBound,
            endLineNumber: endLine,
            snippet: snippet,
            language: preview.language
        ) {
            switch onAskAgent(payload) {
            case .deliveredToNativeComposer, .dispatchedToWebView:
                if dismissOnAskAgent {
                    onDismissHost()
                } else {
                    feedback = .success("Pre-filled composer (not sent).")
                }
            case .unavailable(let reason):
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(payload.promptText, forType: .string)
                feedback = .info("\(reason) Copied reference to clipboard.")
            }
            return
        }

        let formatted = CodeReaderAskAgentFormatter.formatLineReference(
            filePath: preview.path,
            lineNumber: range.lowerBound,
            endLineNumber: endLine,
            snippet: snippet,
            language: preview.language
        )
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(formatted, forType: .string)
        feedback = .success("Copied Ask Agent reference (\(preview.name):\(range.lowerBound)) — paste in any chat.")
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
