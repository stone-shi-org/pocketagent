#if canImport(UIKit)
import PocketAgentCore
import SwiftUI
import UIKit

/// Native Workspace File Browser & syntax-highlighted Code Reader sheet (PA-395).
///
/// Accessible from `NativeHomeView` projects, `NativeChatView`, PTY terminal
/// (`TerminalMacroBarView`), and `NativeDiffViewerView`.
///
/// Privacy & security invariants:
/// - Strictly memory-only: clears directory trees, fuzzy search indices, and
///   file previews immediately on dismiss, App Lock, logout, or server switch.
/// - Read-only: never modifies workspace files on disk.
/// - Ask Agent strictly pre-fills `NativeChatView` / `PromptBox` / terminal
///   bracketed paste — NEVER auto-sends.
public struct NativeFileBrowserView: View {
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @ObservedObject public var browserStore: NativeFileBrowserStore
    @ObservedObject public var appLock: AppLockManager

    public let profile: ServerProfile?
    public let request: FileBrowserOpenRequest
    public let onAskAgent: (DiffViewerAskAgentPayload) -> DiffViewerAskAgentDeliveryOutcome
    public let isEmbeddedInInspector: Bool
    public let externalSelectedFilePath: String?
    public let externalSelectionToken: UInt64
    public let onDismiss: () -> Void

    @State private var selectedFilePath: String?

    public init(
        browserStore: NativeFileBrowserStore,
        appLock: AppLockManager,
        profile: ServerProfile?,
        request: FileBrowserOpenRequest,
        onAskAgent: @escaping (DiffViewerAskAgentPayload) -> DiffViewerAskAgentDeliveryOutcome,
        isEmbeddedInInspector: Bool = false,
        externalSelectedFilePath: String? = nil,
        externalSelectionToken: UInt64 = 0,
        onDismiss: @escaping () -> Void
    ) {
        self.browserStore = browserStore
        self.appLock = appLock
        self.profile = profile
        self.request = request
        self.onAskAgent = onAskAgent
        self.isEmbeddedInInspector = isEmbeddedInInspector
        self.externalSelectedFilePath = externalSelectedFilePath
        self.externalSelectionToken = externalSelectionToken
        self.onDismiss = onDismiss
        _selectedFilePath = State(initialValue: externalSelectedFilePath ?? request.initialPath)
    }

    private var adaptiveBg: Color {
        isEmbeddedInInspector ? Color(.systemBackground) : PocketTheme.background
    }

    private var adaptiveElevated: Color {
        isEmbeddedInInspector ? Color(.secondarySystemBackground) : PocketTheme.elevated
    }

    private var adaptiveBorder: Color {
        isEmbeddedInInspector ? Color(.separator) : PocketTheme.border
    }

    private var adaptiveText: Color {
        isEmbeddedInInspector ? .primary : PocketTheme.text
    }

    private var adaptiveDim: Color {
        isEmbeddedInInspector ? .secondary : PocketTheme.textDim
    }

    private var isRegularWidth: Bool {
        !isEmbeddedInInspector && (horizontalSizeClass == .regular || UIDevice.current.userInterfaceIdiom == .pad)
    }

    public var body: some View {
        Group {
            if appLock.isLocked {
                lockedPlaceholder
            } else if isEmbeddedInInspector {
                embeddedFileBrowserBody
            } else if isRegularWidth {
                NavigationSplitView {
                    browserColumn
                } detail: {
                    if let path = selectedFilePath {
                        NativeCodeReaderView(
                            browserStore: browserStore,
                            appLock: appLock,
                            profile: profile,
                            request: request,
                            filePath: path,
                            initialLine: path == request.initialPath ? request.initialLine : nil,
                            onAskAgent: onAskAgent,
                            onDismissHost: cleanupAndDismiss
                        )
                        .id(path)
                    } else {
                        codeReaderPlaceholder
                    }
                }
                .navigationSplitViewStyle(.balanced)
            } else {
                NavigationStack {
                    browserColumn
                        .navigationDestination(item: $selectedFilePath) { path in
                            NativeCodeReaderView(
                                browserStore: browserStore,
                                appLock: appLock,
                                profile: profile,
                                request: request,
                                filePath: path,
                                initialLine: path == request.initialPath ? request.initialLine : nil,
                                onAskAgent: onAskAgent,
                                dismissOnAskAgent: !isEmbeddedInInspector,
                                onDismissHost: cleanupAndDismiss
                            )
                            .id(path)
                        }
                }
            }
        }
        .tint(PocketTheme.accent)
        .preferredColorScheme(isEmbeddedInInspector ? nil : .light)
        .accessibilityIdentifier(isEmbeddedInInspector ? "fileBrowser.embedded" : "fileBrowser.sheet")
        .onChange(of: externalSelectionToken) { _, _ in
            if let path = externalSelectedFilePath, !path.isEmpty {
                selectedFilePath = path
            }
        }
        .task(id: request.id) {
            guard AppLockPolicy.allowsFileBrowserPresentation(isLocked: appLock.isLocked) else {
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
                  !appLock.isLocked else { return }
            Task {
                await browserStore.loadSearchIndexIfNeeded(
                    profile: profile,
                    source: request.source
                )
            }
        }
        .onChange(of: appLock.isLocked) { _, locked in
            if locked {
                cleanupAndDismiss()
            }
        }
        .onDisappear {
            if !isEmbeddedInInspector {
                browserStore.clearAll()
            }
        }
    }

    // MARK: - Embedded Inspector Mode (No Outer Toolbar/Searchable Hoisting)

    @ViewBuilder
    private var embeddedFileBrowserBody: some View {
        if let path = selectedFilePath {
            VStack(spacing: 0) {
                HStack(spacing: 8) {
                    Button {
                        HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                        selectedFilePath = nil
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "chevron.left")
                                .font(.caption.weight(.bold))
                            Text("Files")
                                .font(.caption.weight(.semibold))
                        }
                        .foregroundStyle(PocketTheme.accent)
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("fileBrowser.embeddedBackButton")

                    Text((path as NSString).lastPathComponent)
                        .font(.caption.monospaced().weight(.semibold))
                        .foregroundStyle(adaptiveText)
                        .lineLimit(1)
                        .truncationMode(.middle)
                    Spacer(minLength: 4)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 7)
                .background(adaptiveBg)
                .overlay(alignment: .bottom) {
                    Rectangle().fill(adaptiveBorder).frame(height: 0.5)
                }

                NativeCodeReaderView(
                    browserStore: browserStore,
                    appLock: appLock,
                    profile: profile,
                    request: request,
                    filePath: path,
                    initialLine: path == request.initialPath ? request.initialLine : nil,
                    onAskAgent: onAskAgent,
                    dismissOnAskAgent: false,
                    onDismissHost: cleanupAndDismiss
                )
                .id(path)
            }
        } else {
            VStack(spacing: 0) {
                HStack(spacing: 8) {
                    HStack(spacing: 6) {
                        Image(systemName: "magnifyingglass")
                            .font(.caption)
                            .foregroundStyle(PocketTheme.textDim)
                        TextField("Filter workspace files…", text: $browserStore.searchQuery)
                            .font(.caption)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .accessibilityIdentifier("fileBrowser.embeddedSearchField")
                        if !browserStore.searchQuery.isEmpty {
                            Button {
                                browserStore.searchQuery = ""
                            } label: {
                                Image(systemName: "xmark.circle.fill")
                                    .font(.caption)
                                    .foregroundStyle(PocketTheme.textDim)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.horizontal, 8)
                    .padding(.vertical, 5)
                    .background(adaptiveElevated, in: RoundedRectangle(cornerRadius: 8))

                    Button {
                        guard !appLock.isLocked else { return }
                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                        Task {
                            await browserStore.loadDirectory(
                                profile: profile,
                                source: request.source,
                                dirPath: browserStore.currentDirPath,
                                forceRefresh: true
                            )
                        }
                    } label: {
                        if browserStore.isLoadingDirectory {
                            ProgressView().controlSize(.small)
                        } else {
                            Image(systemName: "arrow.clockwise")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(PocketTheme.accent)
                        }
                    }
                    .buttonStyle(.plain)
                    .disabled(appLock.isLocked || browserStore.isLoadingDirectory)
                    .accessibilityLabel("Refresh files")
                    .accessibilityIdentifier("fileBrowser.refreshButton")
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .background(adaptiveBg)
                .overlay(alignment: .bottom) {
                    Rectangle().fill(adaptiveBorder).frame(height: 0.5)
                }

                if browserStore.searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    breadcrumbBar
                }

                List {
                    if let dirError = browserStore.directoryError {
                        Section {
                            HStack(alignment: .top, spacing: 8) {
                                Image(systemName: "exclamationmark.triangle.fill")
                                    .foregroundStyle(PocketTheme.danger)
                                Text(dirError)
                                    .font(.footnote)
                                    .foregroundStyle(PocketTheme.danger)
                            }
                        }
                        .accessibilityIdentifier("fileBrowser.errorBanner")
                    }

                    if !browserStore.searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        fuzzySearchSection
                    } else {
                        directoryEntriesSection
                    }
                }
                .listStyle(.insetGrouped)
                .scrollContentBackground(.hidden)
                .background(adaptiveBg)
                .accessibilityIdentifier("fileBrowser.list")
            }
        }
    }

    // MARK: - Directory Tree & Fuzzy Search Column

    private var browserColumn: some View {
        VStack(spacing: 0) {
            if browserStore.searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                breadcrumbBar
            }

            List {
                if let dirError = browserStore.directoryError {
                    Section {
                        HStack(alignment: .top, spacing: 8) {
                            Image(systemName: "exclamationmark.triangle.fill")
                                .foregroundStyle(PocketTheme.danger)
                            Text(dirError)
                                .font(.footnote)
                                .foregroundStyle(PocketTheme.danger)
                        }
                    }
                    .accessibilityIdentifier("fileBrowser.errorBanner")
                }

                if !browserStore.searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    fuzzySearchSection
                } else {
                    directoryEntriesSection
                }
            }
            .listStyle(.insetGrouped)
            .scrollContentBackground(.hidden)
            .background(PocketTheme.elevated)
            .refreshable {
                guard !appLock.isLocked else { return }
                HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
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
            }
            .searchable(
                text: $browserStore.searchQuery,
                placement: .navigationBarDrawer(displayMode: .always),
                prompt: "Fuzzy search filenames & paths"
            )
        }
        .navigationTitle(request.source.displayTitle)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarLeading) {
                Button {
                    guard !appLock.isLocked else { return }
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    Task {
                        await browserStore.loadDirectory(
                            profile: profile,
                            source: request.source,
                            dirPath: browserStore.currentDirPath,
                            forceRefresh: true
                        )
                    }
                } label: {
                    if browserStore.isLoadingDirectory {
                        ProgressView().controlSize(.small)
                    } else {
                        Image(systemName: "arrow.clockwise")
                    }
                }
                .disabled(appLock.isLocked || browserStore.isLoadingDirectory)
                .accessibilityLabel("Refresh files")
                .accessibilityIdentifier("fileBrowser.refreshButton")
            }

            if !isEmbeddedInInspector {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") {
                        cleanupAndDismiss()
                    }
                    .fontWeight(.semibold)
                    .accessibilityIdentifier("fileBrowser.doneButton")
                }
            }
        }
        .accessibilityIdentifier("fileBrowser.list")
    }

    private var breadcrumbBar: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 4) {
                ForEach(Array(browserStore.breadcrumbSegments.enumerated()), id: \.offset) { idx, seg in
                    if idx > 0 {
                        Image(systemName: "chevron.right")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(PocketTheme.textDim)
                    }
                    let isLast = idx == browserStore.breadcrumbSegments.count - 1
                    Button {
                        guard !isLast, !appLock.isLocked else { return }
                        HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                        Task {
                            await browserStore.loadDirectory(
                                profile: profile,
                                source: request.source,
                                dirPath: seg.path
                            )
                        }
                    } label: {
                        Text(seg.label)
                            .font(.caption.monospaced().weight(isLast ? .bold : .medium))
                            .foregroundStyle(isLast ? adaptiveText : PocketTheme.accent)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(
                                isLast ? adaptiveElevated : PocketTheme.accent.opacity(0.1),
                                in: Capsule()
                            )
                    }
                    .buttonStyle(.plain)
                    .disabled(isLast || appLock.isLocked)
                    .accessibilityIdentifier("fileBrowser.crumb.\(seg.label)")
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 7)
        }
        .background(adaptiveBg)
        .overlay(alignment: .bottom) {
            Rectangle().fill(adaptiveBorder).frame(height: 0.5)
        }
    }

    @ViewBuilder
    private var directoryEntriesSection: some View {
        if browserStore.isLoadingDirectory && browserStore.entries.isEmpty {
            Section {
                HStack(spacing: 10) {
                    ProgressView()
                    Text("Loading directory…")
                        .font(.subheadline)
                        .foregroundStyle(PocketTheme.textDim)
                }
                .padding(.vertical, 12)
            }
        } else if browserStore.entries.isEmpty && browserStore.directoryError == nil {
            Section {
                VStack(spacing: 8) {
                    Image(systemName: "folder")
                        .font(.title2)
                        .foregroundStyle(PocketTheme.textDim)
                    Text("This folder is empty.")
                        .font(.subheadline)
                        .foregroundStyle(PocketTheme.textDim)
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 18)
            }
            .accessibilityIdentifier("fileBrowser.emptyState")
        } else {
            Section {
                if !browserStore.currentDirPath.isEmpty {
                    let parent = parentDir(of: browserStore.currentDirPath)
                    Button {
                        guard !appLock.isLocked else { return }
                        HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                        Task {
                            await browserStore.loadDirectory(
                                profile: profile,
                                source: request.source,
                                dirPath: parent
                            )
                        }
                    } label: {
                        HStack(spacing: 10) {
                            Image(systemName: "arrow.turn.up.left")
                                .font(.subheadline)
                                .foregroundStyle(PocketTheme.accent)
                                .frame(width: 20)
                            Text("..")
                                .font(.subheadline.monospaced().weight(.semibold))
                                .foregroundStyle(PocketTheme.accent)
                            Spacer()
                        }
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("fileBrowser.parentDirButton")
                }

                ForEach(browserStore.entries) { entry in
                    entryRow(entry, showParentPath: false)
                }
            } header: {
                HStack {
                    Text(browserStore.currentDirPath.isEmpty ? "Repository Root" : browserStore.currentDirPath)
                        .lineLimit(1)
                    Spacer()
                    Text("\(browserStore.entries.count) item\(browserStore.entries.count == 1 ? "" : "s")")
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(PocketTheme.textDim)
                }
            } footer: {
                if browserStore.isCurrentDirTruncated {
                    Text("Directory listing capped for performance. Use search to find deeper files.")
                } else {
                    Text("Read-only view. Skipping .git/, node_modules/, and secret .env/key files.")
                }
            }
        }
    }

    @ViewBuilder
    private var fuzzySearchSection: some View {
        let matches = browserStore.fuzzySearchMatches
        Section {
            if browserStore.isLoadingSearchIndex && matches.isEmpty {
                HStack(spacing: 10) {
                    ProgressView()
                    Text("Indexing workspace files…")
                        .font(.subheadline)
                        .foregroundStyle(PocketTheme.textDim)
                }
                .padding(.vertical, 8)
            } else if matches.isEmpty {
                Text("No files matching \"\(browserStore.searchQuery)\".")
                    .font(.subheadline)
                    .foregroundStyle(PocketTheme.textDim)
                    .padding(.vertical, 8)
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
            }
        }
        .accessibilityIdentifier("fileBrowser.searchResultsSection")
    }

    private func entryRow(_ entry: WorkspaceFileEntryDTO, showParentPath: Bool) -> some View {
        let isSelected = selectedFilePath == entry.path && entry.kind == .file
        return Button {
            guard !appLock.isLocked else { return }
            HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
            if entry.kind == .dir {
                browserStore.searchQuery = ""
                Task {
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
            HStack(spacing: 10) {
                Image(systemName: iconName(for: entry))
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(iconColor(for: entry))
                    .frame(width: 22)

                VStack(alignment: .leading, spacing: 2) {
                    Text(entry.name)
                        .font(.subheadline.monospaced().weight(entry.kind == .dir ? .semibold : .regular))
                        .foregroundStyle(adaptiveText)
                        .lineLimit(1)

                    if showParentPath && !entry.parentDirectory.isEmpty {
                        Text(entry.parentDirectory)
                            .font(.caption2.monospaced())
                            .foregroundStyle(adaptiveDim)
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                }

                Spacer(minLength: 4)

                if let sizeLabel = entry.formattedSize {
                    Text(sizeLabel)
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(adaptiveDim)
                }

                Image(systemName: "chevron.right")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(adaptiveDim)
            }
            .padding(.vertical, 2)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .listRowBackground(isSelected ? PocketTheme.accent.opacity(0.12) : nil)
        .accessibilityIdentifier("fileBrowser.entry.\(entry.path)")
    }

    private var codeReaderPlaceholder: some View {
        VStack(spacing: 12) {
            Image(systemName: "doc.text.magnifyingglass")
                .font(.system(size: 36, weight: .light))
                .foregroundStyle(PocketTheme.textDim)
            Text("Select a file to read")
                .font(.headline)
                .foregroundStyle(PocketTheme.text)
            Text("Browse the repository tree or fuzzy search by filename. Tap any code line to pre-fill Ask Agent.")
                .font(.footnote)
                .foregroundStyle(PocketTheme.textDim)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 320)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(PocketTheme.background)
        .accessibilityIdentifier("codeReader.placeholder")
    }

    private var lockedPlaceholder: some View {
        VStack(spacing: 12) {
            Image(systemName: "lock.fill")
                .font(.system(size: 32, weight: .semibold))
                .foregroundStyle(PocketTheme.textDim)
            Text("Unlock PocketAgent to browse workspace files.")
                .font(.subheadline)
                .foregroundStyle(PocketTheme.textDim)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(PocketTheme.elevated)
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
        if entry.kind == .dir { return PocketTheme.accent }
        switch entry.extension?.lowercased() {
        case "swift": return Color(red: 0xE6 / 255.0, green: 0x5C / 255.0, blue: 0x2E / 255.0)
        case "ts", "tsx": return Color(red: 0x2B / 255.0, green: 0x6C / 255.0, blue: 0xB0 / 255.0)
        case "js", "jsx", "mjs": return Color(red: 0xC6 / 255.0, green: 0x8A / 255.0, blue: 0x00 / 255.0)
        case "py": return Color(red: 0x2F / 255.0, green: 0x85 / 255.0, blue: 0x5A / 255.0)
        case "rs": return Color(red: 0xB8 / 255.0, green: 0x4A / 255.0, blue: 0x27 / 255.0)
        case "md", "markdown": return PocketTheme.accent
        default: return PocketTheme.textDim
        }
    }

    private func cleanupAndDismiss() {
        browserStore.clearAll()
        onDismiss()
    }
}

// MARK: - Syntax-Highlighted Read-Only Code Reader

/// Syntax-tinted read-only source file viewer with line numbers, snippet copy,
/// and tap-any-line **Ask Agent** pre-fill (never auto-sending!) (PA-395).
public struct NativeCodeReaderView: View {
    private enum FeedbackBanner: Equatable {
        case success(String)
        case info(String)
    }

    @ObservedObject public var browserStore: NativeFileBrowserStore
    @ObservedObject public var appLock: AppLockManager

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
    @State private var feedback: FeedbackBanner?
    @State private var copiedFile = false

    private let consoleBg = Color(red: 0x0B / 255.0, green: 0x0E / 255.0, blue: 0x13 / 255.0)
    private let consoleGutterBg = Color(red: 0x11 / 255.0, green: 0x15 / 255.0, blue: 0x1D / 255.0)

    public init(
        browserStore: NativeFileBrowserStore,
        appLock: AppLockManager,
        profile: ServerProfile?,
        request: FileBrowserOpenRequest,
        filePath: String,
        initialLine: Int? = nil,
        onAskAgent: @escaping (DiffViewerAskAgentPayload) -> DiffViewerAskAgentDeliveryOutcome,
        dismissOnAskAgent: Bool = true,
        onDismissHost: @escaping () -> Void
    ) {
        self.browserStore = browserStore
        self.appLock = appLock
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
            }

            if let feedback {
                feedbackBar(feedback)
            }

            if appLock.isLocked {
                VStack(spacing: 10) {
                    Image(systemName: "lock.fill")
                        .font(.title2)
                        .foregroundStyle(PocketTheme.textDim)
                    Text("Locked")
                        .font(.subheadline)
                        .foregroundStyle(PocketTheme.textDim)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(PocketTheme.background)
            } else if browserStore.isLoadingFile && preview == nil {
                VStack(spacing: 10) {
                    ProgressView()
                    Text("Loading \(filePath)…")
                        .font(.subheadline)
                        .foregroundStyle(PocketTheme.textDim)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(PocketTheme.background)
            } else if let err = browserStore.fileError, preview == nil {
                VStack(spacing: 12) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.title2)
                        .foregroundStyle(PocketTheme.warn)
                    Text(err)
                        .font(.subheadline)
                        .foregroundStyle(PocketTheme.text)
                        .multilineTextAlignment(.center)
                        .padding(.horizontal, 24)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(PocketTheme.background)
                .accessibilityIdentifier("codeReader.errorState")
            } else if let preview {
                codeContentView(preview)
            }
        }
        .navigationTitle((filePath as NSString).lastPathComponent)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItemGroup(placement: .topBarTrailing) {
                Button {
                    HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                    wrapLines.toggle()
                } label: {
                    Image(systemName: wrapLines ? "text.alignleft" : "arrow.left.and.right.text.vertical")
                }
                .accessibilityLabel(wrapLines ? "Disable line wrap" : "Wrap long lines")
                .accessibilityIdentifier("codeReader.wrapToggleButton")

                if let preview {
                    Button {
                        copySnippetOrFile(preview)
                    } label: {
                        Image(systemName: copiedFile ? "checkmark" : "doc.on.doc")
                    }
                    .disabled(appLock.isLocked)
                    .accessibilityLabel(selectedRange == nil ? "Copy file contents" : "Copy selected snippet")
                    .accessibilityIdentifier("codeReader.copySnippetButton")
                }
            }
        }
        .accessibilityIdentifier("codeReader.view")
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
    }

    private func fileHeaderStrip(_ preview: WorkspaceFilePreviewResponseDTO) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 8) {
                Text(preview.path)
                    .font(.caption.monospaced().weight(.semibold))
                    .foregroundStyle(PocketTheme.text)
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .textSelection(.enabled)

                Spacer(minLength: 4)

                if let lang = preview.language, !lang.isEmpty {
                    Text(lang.uppercased())
                        .font(.caption2.monospaced().weight(.bold))
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(PocketTheme.accent.opacity(0.14), in: Capsule())
                        .foregroundStyle(PocketTheme.accent)
                }

                Text("\(preview.lineCount) L")
                    .font(.caption2.monospacedDigit())
                    .foregroundStyle(PocketTheme.textDim)
            }

            HStack(spacing: 8) {
                Text("Tap any line to Ask Agent (pre-fills only, never auto-sends)")
                    .font(.caption2)
                    .foregroundStyle(PocketTheme.textDim)
                Spacer()
                if preview.truncated {
                    Label("Capped at 256 KiB", systemImage: "scissors")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(PocketTheme.warn)
                        .accessibilityIdentifier("codeReader.truncationBadge")
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(PocketTheme.background)
        .overlay(alignment: .bottom) {
            Rectangle().fill(PocketTheme.border).frame(height: 0.5)
        }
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
                .foregroundStyle(isSuccess ? PocketTheme.ok : PocketTheme.accent)
            Text(message)
                .font(.caption.weight(.medium))
                .foregroundStyle(PocketTheme.text)
            Spacer()
            Button {
                feedback = nil
            } label: {
                Image(systemName: "xmark")
                    .font(.caption2.weight(.bold))
                    .foregroundStyle(PocketTheme.textDim)
            }
            .buttonStyle(.plain)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 7)
        .background((isSuccess ? PocketTheme.ok : PocketTheme.accent).opacity(0.12))
        .accessibilityIdentifier("codeReader.feedbackBanner")
    }

    private func codeContentView(_ preview: WorkspaceFilePreviewResponseDTO) -> some View {
        let lines = preview.lines
        let gutterDigits = max(3, String(lines.count).count)
        let gutterWidth = CGFloat(gutterDigits * 8 + 16)

        return ScrollViewReader { proxy in
            VStack(spacing: 0) {
                ScrollView(.vertical) {
                    if wrapLines {
                        codeLinesStack(
                            lines: lines,
                            language: preview.language,
                            gutterWidth: gutterWidth,
                            wrap: true
                        )
                    } else {
                        ScrollView(.horizontal, showsIndicators: true) {
                            codeLinesStack(
                                lines: lines,
                                language: preview.language,
                                gutterWidth: gutterWidth,
                                wrap: false
                            )
                            .frame(minWidth: 360, alignment: .leading)
                        }
                    }
                }
                .background(consoleBg)
                .onAppear {
                    if let target = initialLine, target >= 1, target <= lines.count {
                        DispatchQueue.main.async {
                            proxy.scrollTo(target, anchor: .center)
                        }
                    }
                }

                if let range = selectedRange {
                    selectedLineActionBar(preview: preview, lines: lines, range: range)
                }
            }
        }
    }

    private func codeLinesStack(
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
                        .font(.system(size: 11, design: .monospaced))
                        .foregroundStyle(isSelected ? Color.white : Color.white.opacity(0.45))
                        .frame(width: gutterWidth, alignment: .trailing)
                        .padding(.trailing, 10)
                        .padding(.vertical, 2.5)
                        .background(isSelected ? PocketTheme.accent.opacity(0.45) : consoleGutterBg)

                    syntaxTintedLine(lineText, language: language)
                        .font(.system(size: 12.5, design: .monospaced))
                        .fixedSize(horizontal: !wrap, vertical: wrap)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 2.5)

                    if !wrap {
                        Spacer(minLength: 16)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(isSelected ? PocketTheme.accent.opacity(0.24) : Color.clear)
                .contentShape(Rectangle())
                .id(lineNumber)
                .onTapGesture {
                    handleLineTap(lineNumber)
                }
                .accessibilityIdentifier("codeReader.line.\(lineNumber)")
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
        return VStack(spacing: 8) {
            HStack(spacing: 8) {
                Text("\(preview.name):\(range.lowerBound)\(range.upperBound > range.lowerBound ? "-\(range.upperBound)" : "")")
                    .font(.caption.monospaced().weight(.semibold))
                    .foregroundStyle(PocketTheme.text)
                    .lineLimit(1)
                    .truncationMode(.middle)

                Spacer()

                Text(label)
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(PocketTheme.textDim)

                Button {
                    selectedStartLine = nil
                    selectedEndLine = nil
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .foregroundStyle(PocketTheme.textDim)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Clear line selection")
            }

            HStack(spacing: 8) {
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
                .tint(PocketTheme.accent)
                .disabled(appLock.isLocked)
                .accessibilityIdentifier("codeReader.askAgentButton")

                Button {
                    let snippet = sliceLines(lines, range: range)
                    UIPasteboard.general.string = snippet
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    feedback = .success("Copied \(label) snippet.")
                } label: {
                    Label("Copy Snippet", systemImage: "doc.on.doc")
                        .font(.caption.weight(.medium))
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(appLock.isLocked)
                .accessibilityIdentifier("codeReader.copySelectedSnippetButton")

                if range.upperBound < lines.count {
                    Button {
                        HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                        selectedEndLine = min(lines.count, range.upperBound + 5)
                    } label: {
                        Text("+5 L")
                            .font(.caption.monospaced().weight(.semibold))
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .accessibilityIdentifier("codeReader.extendRangeButton")
                }

                Spacer(minLength: 0)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .background(PocketTheme.background)
        .overlay(alignment: .top) {
            Rectangle().fill(PocketTheme.border).frame(height: 0.75)
        }
        .accessibilityIdentifier("codeReader.lineActionBar")
    }

    // MARK: - Actions

    private func handleLineTap(_ lineNumber: Int) {
        guard !appLock.isLocked else { return }
        HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
        if selectedStartLine == lineNumber && selectedEndLine == nil {
            selectedStartLine = nil
        } else if let start = selectedStartLine, selectedEndLine == nil, abs(lineNumber - start) <= 40, lineNumber != start {
            selectedEndLine = lineNumber
        } else {
            selectedStartLine = lineNumber
            selectedEndLine = nil
        }
    }

    private func sliceLines(_ lines: [String], range: ClosedRange<Int>) -> String {
        let lowerIdx = max(0, range.lowerBound - 1)
        let upperIdx = min(lines.count - 1, range.upperBound - 1)
        guard lowerIdx <= upperIdx else { return "" }
        return lines[lowerIdx...upperIdx].joined(separator: "\n")
    }

    private func copySnippetOrFile(_ preview: WorkspaceFilePreviewResponseDTO) {
        guard !appLock.isLocked else { return }
        let text: String
        if let range = selectedRange {
            text = sliceLines(preview.lines, range: range)
        } else {
            text = preview.content
        }
        UIPasteboard.general.string = text
        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
        copiedFile = true
        feedback = .success(selectedRange == nil ? "Copied file preview." : "Copied selected snippet.")
        Task {
            try? await Task.sleep(nanoseconds: 1_500_000_000)
            copiedFile = false
        }
    }

    private func triggerAskAgent(
        preview: WorkspaceFilePreviewResponseDTO,
        lines: [String],
        range: ClosedRange<Int>
    ) {
        guard !appLock.isLocked else { return }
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
            let outcome = onAskAgent(payload)
            switch outcome {
            case .deliveredToNativeComposer:
                HapticsManager.shared.trigger(.success, isLocked: appLock.isLocked)
                if dismissOnAskAgent {
                    onDismissHost()
                } else {
                    feedback = .success("Pre-filled composer (not sent).")
                }
            case .dispatchedToWebView:
                HapticsManager.shared.trigger(.success, isLocked: appLock.isLocked)
                if dismissOnAskAgent {
                    onDismissHost()
                } else {
                    feedback = .success("Pre-filled composer (not sent).")
                }
            case .unavailable(let reason):
                UIPasteboard.general.string = payload.promptText
                HapticsManager.shared.trigger(.warning, isLocked: appLock.isLocked)
                feedback = .info("\(reason) Copied reference to clipboard.")
            }
            return
        }

        // No active session attached to this project folder — copy formatted Ask Agent
        // reference cleanly (never silently starting a session or auto-sending).
        let formatted = CodeReaderAskAgentFormatter.formatLineReference(
            filePath: preview.path,
            lineNumber: range.lowerBound,
            endLineNumber: endLine,
            snippet: snippet,
            language: preview.language
        )
        UIPasteboard.general.string = formatted
        HapticsManager.shared.trigger(.success, isLocked: appLock.isLocked)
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
