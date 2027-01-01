#if canImport(UIKit)
import PocketAgentCore
import SwiftUI

/// First-class online + offline Native Notes Browser (`PA-396`) with hierarchical
/// folder tree, instant local + full-text search, 1-tap Knowledge Studio Flashcard
/// Study launch, and persistent 1-tap **Full Editor / Ink** handoff into WebView.
///
/// Adapts smoothly across iPhone, iPad portrait (both with and without the Home
/// sidebar visible), and iPad landscape:
/// - Wide detail pane (`>= 620 pt`): side-by-side collapsible folder tree (264 pt)
///   and spacious `NativeNoteReaderView`.
/// - Compact / narrow pane (`< 620 pt`): instant inline tree <-> reader navigation
///   (avoiding collapsed `NavigationSplitView` nested-push issues on iPhone and tight
///   squeeze on iPad portrait).
public struct NativeNotesBrowserView: View {
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @ObservedObject public var notesStore: NativeNotesBrowserStore
    @ObservedObject public var editorStore: NativeNoteEditorStore
    @ObservedObject public var annotationsStore: NativeAnnotationsStore
    @ObservedObject public var appLock: AppLockManager
    @ObservedObject private var networkObserver = NetworkPathObserver.shared

    public let profile: ServerProfile
    public let vaultID: String
    public let vaultName: String
    public let hostID: String?
    public let initialNotePath: String?
    public let isEmbeddedInWideFrame: Bool
    public let isManagedByTabPool: Bool
    public let initialScrollState: MacTabScrollState?
    public let treePreferences: NativeNotesTreePreferences
    public let toggleTreeToken: Int
    public let onActiveNotePathChanged: ((String?) -> Void)?
    public let onShowsSidebarChanged: ((Bool) -> Void)?
    public let onOpenFullWebView: (String) -> Void
    public let onStartFlashcardStudy: (String, String, String?, String?) -> Void
    public let onOpenImportTriage: ((String, String, String?) -> Void)?
    public let onAskVaultAI: ((String, String, String?) -> Void)?
    public let onShareRouteQR: ((RouteHandoffQRPayload, String, HostColorBadgeInfo?) -> Void)?
    public let onResumeUnsavedDraft: ((String, String?, String, String) -> Void)?

    @State private var expandedFolderPaths: Set<String> = []
    @State private var showTreeSidebarOnWide: Bool = true
    @State private var showingReaderInSinglePane: Bool = false
    @State private var lastLoadedOpenNoteNonce: UInt64 = 0
    @State private var lastObservedActiveDocPath: String?
    @State private var pendingOpenFilePath: String?
    @State private var showingDiscardExternalDraftAlert: Bool = false

    public init(
        notesStore: NativeNotesBrowserStore,
        editorStore: NativeNoteEditorStore,
        annotationsStore: NativeAnnotationsStore,
        appLock: AppLockManager,
        profile: ServerProfile,
        vaultID: String,
        vaultName: String,
        hostID: String? = nil,
        initialNotePath: String? = nil,
        isEmbeddedInWideFrame: Bool = false,
        isManagedByTabPool: Bool = false,
        initialScrollState: MacTabScrollState? = nil,
        treePreferences: NativeNotesTreePreferences = .shared,
        toggleTreeToken: Int = 0,
        onActiveNotePathChanged: ((String?) -> Void)? = nil,
        onShowsSidebarChanged: ((Bool) -> Void)? = nil,
        onOpenFullWebView: @escaping (String) -> Void,
        onStartFlashcardStudy: @escaping (String, String, String?, String?) -> Void,
        onOpenImportTriage: ((String, String, String?) -> Void)? = nil,
        onAskVaultAI: ((String, String, String?) -> Void)? = nil,
        onShareRouteQR: ((RouteHandoffQRPayload, String, HostColorBadgeInfo?) -> Void)? = nil,
        onResumeUnsavedDraft: ((String, String?, String, String) -> Void)? = nil
    ) {
        self.notesStore = notesStore
        self.editorStore = editorStore
        self.annotationsStore = annotationsStore
        self.appLock = appLock
        self.profile = profile
        self.vaultID = vaultID
        self.vaultName = vaultName
        self.hostID = hostID
        self.initialNotePath = initialNotePath
        self.isEmbeddedInWideFrame = isEmbeddedInWideFrame
        self.isManagedByTabPool = isManagedByTabPool
        self.initialScrollState = initialScrollState
        self.treePreferences = treePreferences
        self.toggleTreeToken = toggleTreeToken
        self.onActiveNotePathChanged = onActiveNotePathChanged
        self.onShowsSidebarChanged = onShowsSidebarChanged
        _showTreeSidebarOnWide = State(initialValue: initialScrollState?.showsNotesSidebar ?? true)
        self.onOpenFullWebView = onOpenFullWebView
        self.onStartFlashcardStudy = onStartFlashcardStudy
        self.onOpenImportTriage = onOpenImportTriage
        self.onAskVaultAI = onAskVaultAI
        self.onShareRouteQR = onShareRouteQR
        self.onResumeUnsavedDraft = onResumeUnsavedDraft
    }

    private var currentWebRoute: String {
        if let doc = notesStore.activeDocument {
            return doc.fullWebHashRoute
        }
        return FastPathRouteBuilder.notesVaultHash(vaultID: vaultID, hostID: hostID)
    }

    private var shouldShowHiddenUnsavedDraftBanner: Bool {
        guard !appLock.isLocked, editorStore.hasUnsavedChanges else { return false }
        if let doc = notesStore.activeDocument, editorStore.matches(document: doc) {
            return false
        }
        return true
    }

    public var body: some View {
        VStack(spacing: 0) {
            if shouldShowHiddenUnsavedDraftBanner {
                hiddenUnsavedDraftBanner
            }

            GeometryReader { proxy in
                let isSideBySide = horizontalSizeClass == .regular && proxy.size.width >= 620
                Group {
                    if appLock.isLocked {
                        Color.clear
                    } else if isSideBySide {
                        wideTwoPaneLayout
                    } else {
                        singlePaneLayout
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .background(PocketTheme.elevated)
        .navigationTitle(
            showingReaderInSinglePane && horizontalSizeClass == .compact
                ? (notesStore.activeDocument?.title ?? vaultName)
                : (notesStore.activeVault?.name ?? vaultName)
        )
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItemGroup(placement: .topBarTrailing) {
                Button {
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    withAnimation(.easeInOut(duration: 0.18)) {
                        if horizontalSizeClass == .regular {
                            setShowTreeSidebar(!showTreeSidebarOnWide, persist: true)
                        }
                        if showingReaderInSinglePane {
                            showingReaderInSinglePane = false
                        } else if notesStore.activeDocument != nil {
                            showingReaderInSinglePane = true
                        }
                    }
                } label: {
                    Image(systemName: showingReaderInSinglePane ? "list.bullet.indent" : "sidebar.left")
                }
                .accessibilityLabel(showingReaderInSinglePane ? "Show folder tree" : "Toggle folder tree")
                .accessibilityIdentifier("nativeNotes.toggleTreeButton")

                if let onOpenImportTriage {
                    Button {
                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                        onOpenImportTriage(vaultID, notesStore.activeVault?.name ?? vaultName, hostID)
                    } label: {
                        Label("Imports", systemImage: "tray.and.arrow.down")
                    }
                    .accessibilityLabel("Knowledge Studio Import Triage")
                    .accessibilityIdentifier("nativeNotes.toolbarImportsButton")
                }

                Button {
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    onStartFlashcardStudy(vaultID, notesStore.activeVault?.name ?? vaultName, hostID, notesStore.activeDocument?.path)
                } label: {
                    Label("Study", systemImage: "rectangle.stack.fill")
                }
                .accessibilityLabel("Study Flashcards")
                .accessibilityIdentifier("nativeNotes.toolbarStudyButton")

                Button {
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    onOpenFullWebView(currentWebRoute)
                } label: {
                    Label("Full Editor", systemImage: "safari")
                }
                .accessibilityLabel("Open Full Editor in WebView")
                .accessibilityIdentifier("nativeNotes.toolbarFullEditorButton")
            }
        }
        .preferredColorScheme(isEmbeddedInWideFrame ? nil : .light)
        .onChange(of: toggleTreeToken) { _, _ in
            withAnimation(.easeInOut(duration: 0.18)) {
                if horizontalSizeClass == .regular {
                    setShowTreeSidebar(!showTreeSidebarOnWide, persist: true)
                }
                if showingReaderInSinglePane {
                    showingReaderInSinglePane = false
                } else if notesStore.activeDocument != nil {
                    showingReaderInSinglePane = true
                }
            }
        }
        .accessibilityIdentifier("nativeNotes.browserView")
        .task(id: "\(ObjectIdentifier(notesStore)):\(profile.id.uuidString):\(hostID ?? "local"):\(vaultID):\(initialNotePath ?? ""):\(notesStore.openNoteRequestNonce):\(appLock.isLocked)") {
            await handleVaultAppear()
        }
        .onChange(of: notesStore.activeDocument?.path) { _, newPath in
            guard !appLock.isLocked,
                  let newPath,
                  !newPath.isEmpty,
                  let doc = notesStore.activeDocument,
                  doc.vaultID == vaultID,
                  doc.hostID == hostID else {
                return
            }
            persistLastOpenedNote(newPath)
            if newPath != lastObservedActiveDocPath {
                lastObservedActiveDocPath = newPath
                expandAncestors(of: newPath, persist: true)
            }
        }
        .onChange(of: notesStore.searchQuery) { _, _ in
            notesStore.scheduleOnlineSearch(profile: profile, isOnline: networkObserver.isOnline)
        }
        .onChange(of: appLock.isLocked) { _, locked in
            if locked {
                clearTransientBrowserState()
            }
        }
        .onChange(of: profile.id) { _, _ in
            clearTransientBrowserState()
        }
        .alert(
            "Discard Unsaved Edits?",
            isPresented: Binding(
                get: { pendingOpenFilePath != nil && !appLock.isLocked },
                set: { if !$0 { pendingOpenFilePath = nil } }
            )
        ) {
            Button("Discard & Open", role: .destructive) {
                if let nextPath = pendingOpenFilePath {
                    pendingOpenFilePath = nil
                    editorStore.exitEditMode()
                    performOpenFile(path: nextPath)
                }
            }
            Button("Cancel", role: .cancel) {
                pendingOpenFilePath = nil
            }
        } message: {
            let existing = editorStore.unsavedDraftSummary
                ?? editorStore.notePath.map(NativeNotesPathPolicy.displayTitle(for:))
                ?? "this note"
            Text("You have unsaved edits in \"\(existing)\". Discard them and open another note?")
        }
        .alert(
            "Discard Unsaved Edits?",
            isPresented: Binding(
                get: { showingDiscardExternalDraftAlert && !appLock.isLocked },
                set: { if !$0 { showingDiscardExternalDraftAlert = false } }
            )
        ) {
            Button("Discard Draft", role: .destructive) {
                showingDiscardExternalDraftAlert = false
                editorStore.exitEditMode()
            }
            Button("Cancel", role: .cancel) {
                showingDiscardExternalDraftAlert = false
            }
        } message: {
            let existing = editorStore.unsavedDraftSummary ?? "your open draft"
            Text("Discard unsaved edits in \"\(existing)\"?")
        }
    }

    private var hiddenUnsavedDraftBanner: some View {
        let draftSummary = editorStore.unsavedDraftSummary ?? "another note"
        let hasConflict = editorStore.parkedConflict != nil
        let draftVaultID = editorStore.vaultID
        let draftHostID = editorStore.hostID
        let draftVaultName = editorStore.vaultName ?? draftVaultID ?? "Notes"
        let draftPath = editorStore.notePath
        let canResume = draftPath != nil
            && (
                (draftVaultID == vaultID && draftHostID == hostID)
                || (draftVaultID != nil && onResumeUnsavedDraft != nil)
            )

        return HStack(spacing: 8) {
            Image(systemName: hasConflict ? "exclamationmark.triangle.fill" : "pencil.and.ellipsis.rectangle")
                .font(.caption.weight(.semibold))
                .foregroundStyle(PocketTheme.warn)

            Text(hasConflict ? "Conflict in \(draftSummary)" : "Unsaved draft in \(draftSummary)")
                .font(.caption.weight(.medium))
                .foregroundStyle(PocketTheme.text)
                .lineLimit(1)
                .truncationMode(.middle)

            Spacer(minLength: 4)

            if canResume, let draftPath, let draftVaultID {
                Button("Resume") {
                    HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                    if draftVaultID == vaultID && draftHostID == hostID {
                        performOpenFile(path: draftPath)
                    } else {
                        onResumeUnsavedDraft?(draftVaultID, draftHostID, draftVaultName, draftPath)
                    }
                }
                .font(.caption.weight(.semibold))
                .buttonStyle(.borderedProminent)
                .controlSize(.mini)
                .tint(PocketTheme.accent)
                .accessibilityIdentifier("nativeNotes.resumeUnsavedDraftButton")
            }

            Button("Discard", role: .destructive) {
                HapticsManager.shared.trigger(.warning, isLocked: appLock.isLocked)
                showingDiscardExternalDraftAlert = true
            }
            .font(.caption.weight(.semibold))
            .buttonStyle(.bordered)
            .controlSize(.mini)
            .accessibilityIdentifier("nativeNotes.discardUnsavedDraftButton")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(PocketTheme.warn.opacity(0.12))
        .overlay(Divider(), alignment: .bottom)
        .accessibilityIdentifier("nativeNotes.hiddenUnsavedDraftBanner")
    }

    // MARK: - Wide Two-Pane Layout (iPad Landscape or Full-Width Portrait)

    private var wideTwoPaneLayout: some View {
        HStack(spacing: 0) {
            if showTreeSidebarOnWide {
                treeSidebarPane
                    .frame(width: 264)
                Divider()
            }

            readerPane(showBackToTreeHeader: false)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }

    // MARK: - Single-Pane Adaptive Layout (iPhone & Narrow iPad Portrait)

    private var singlePaneLayout: some View {
        Group {
            if showingReaderInSinglePane {
                readerPane(showBackToTreeHeader: true)
            } else {
                treeSidebarPane
            }
        }
    }

    @ViewBuilder
    private func readerPane(showBackToTreeHeader: Bool) -> some View {
        VStack(spacing: 0) {
            if showBackToTreeHeader {
                HStack(spacing: 8) {
                    Button {
                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                        withAnimation(.easeInOut(duration: 0.16)) {
                            showingReaderInSinglePane = false
                        }
                    } label: {
                        Label("Files", systemImage: "chevron.left")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(PocketTheme.accent)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                            .background(PocketTheme.accent.opacity(0.10), in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("nativeNotes.backToTreeButton")

                    Spacer(minLength: 4)

                    if let doc = notesStore.activeDocument {
                        Text(doc.path)
                            .font(.caption2.monospaced())
                            .foregroundStyle(PocketTheme.textDim)
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 7)
                .background(PocketTheme.background)
                .overlay(Divider(), alignment: .bottom)
            }

            NativeNoteReaderView(
                notesStore: notesStore,
                editorStore: editorStore,
                annotationsStore: annotationsStore,
                appLock: appLock,
                profile: profile,
                isOnline: networkObserver.isOnline,
                onOpenFullEditor: onOpenFullWebView,
                onStartFlashcardStudy: {
                    onStartFlashcardStudy(
                        vaultID,
                        notesStore.activeVault?.name ?? vaultName,
                        hostID,
                        notesStore.activeDocument?.path
                    )
                },
                onShareRouteQR: onShareRouteQR,
                onTapTag: { tag in
                    notesStore.searchQuery = "#\(tag)"
                    showingReaderInSinglePane = false
                    setShowTreeSidebar(true, persist: true)
                },
                onAskVaultAI: onAskVaultAI
            )
        }
    }

    // MARK: - Folder Tree + Instant Search Sidebar

    private var treeSidebarPane: some View {
        VStack(spacing: 0) {
            // Instant search field
            HStack(spacing: 8) {
                Image(systemName: "magnifyingglass")
                    .font(.footnote)
                    .foregroundStyle(PocketTheme.textDim)
                TextField("Search notes & titles…", text: $notesStore.searchQuery)
                    .font(.subheadline)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled(true)
                    .accessibilityIdentifier("nativeNotes.searchField")
                if notesStore.isSearchingOnline {
                    ProgressView().controlSize(.mini)
                } else if !notesStore.searchQuery.isEmpty {
                    Button {
                        notesStore.searchQuery = ""
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(.footnote)
                            .foregroundStyle(PocketTheme.textDim)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .background(PocketTheme.background, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .stroke(PocketTheme.border, lineWidth: 1)
            )
            .padding(.horizontal, 12)
            .padding(.top, 10)
            .padding(.bottom, 8)

            // Study Flashcards & Full Editor action bar
            HStack(spacing: 8) {
                Button {
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    onStartFlashcardStudy(vaultID, notesStore.activeVault?.name ?? vaultName, hostID, nil)
                } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "rectangle.stack.fill")
                            .font(.caption.weight(.semibold))
                        Text("Flashcard Study")
                            .font(.caption.weight(.semibold))
                    }
                    .foregroundStyle(PocketTheme.accent)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 7)
                    .frame(maxWidth: .infinity)
                    .background(PocketTheme.accent.opacity(0.10), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                }
                .buttonStyle(.plain)
                .pocketPointerEffect(.highlight, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                .accessibilityIdentifier("nativeNotes.launchStudyButton")

                if let onOpenImportTriage {
                    Button {
                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                        onOpenImportTriage(vaultID, notesStore.activeVault?.name ?? vaultName, hostID)
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "tray.and.arrow.down")
                                .font(.caption.weight(.semibold))
                            Text("Imports")
                                .font(.caption.weight(.semibold))
                        }
                        .foregroundStyle(PocketTheme.accent)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 7)
                        .background(PocketTheme.accent.opacity(0.10), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("nativeNotes.importTriageButton")
                }

                Button {
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    onOpenFullWebView(currentWebRoute)
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "pencil.and.scribble")
                            .font(.caption.weight(.semibold))
                        Text("Ink / Edit")
                            .font(.caption.weight(.semibold))
                    }
                    .foregroundStyle(PocketTheme.text)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 7)
                    .background(PocketTheme.background, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 9, style: .continuous)
                            .stroke(PocketTheme.border, lineWidth: 1)
                    )
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("nativeNotes.openWebVaultButton")
            }
            .padding(.horizontal, 12)
            .padding(.bottom, 8)

            if notesStore.isOfflineMode {
                HStack(spacing: 6) {
                    Image(systemName: "wifi.slash")
                        .font(.caption2)
                        .foregroundStyle(PocketTheme.warn)
                    Text("Offline mode · showing cached notes")
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(PocketTheme.text)
                    Spacer()
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .background(PocketTheme.warn.opacity(0.12))
            }

            Divider()

            if notesStore.isLoadingTree && notesStore.treeNodes.isEmpty {
                VStack(spacing: 10) {
                    ProgressView()
                    Text("Loading vault tree…")
                        .font(.caption)
                        .foregroundStyle(PocketTheme.textDim)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if !notesStore.searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                searchResultsList
            } else if notesStore.treeNodes.isEmpty {
                emptyVaultState
            } else {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 2) {
                        ForEach(notesStore.treeNodes) { node in
                            treeNodeView(node, depth: 0)
                        }
                    }
                    .padding(.vertical, 8)
                    .padding(.horizontal, 8)
                }
                .refreshable {
                    guard !appLock.isLocked else { return }
                    await notesStore.openVault(
                        profile: profile,
                        vaultID: vaultID,
                        vaultName: vaultName,
                        hostID: hostID,
                        initialNotePath: nil,
                        isOnline: networkObserver.isOnline
                    )
                }
            }
        }
        .background(PocketTheme.elevated)
    }

    private var searchResultsList: some View {
        let results = notesStore.mergedSearchResults
        return Group {
            if results.isEmpty {
                VStack(spacing: 8) {
                    Image(systemName: "magnifyingglass")
                        .font(.title3)
                        .foregroundStyle(PocketTheme.textDim)
                    Text("No notes match \"\(notesStore.searchQuery)\"")
                        .font(.caption)
                        .foregroundStyle(PocketTheme.textDim)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .padding(20)
            } else {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 4) {
                        ForEach(results) { hit in
                            Button {
                                openFile(path: hit.path)
                            } label: {
                                VStack(alignment: .leading, spacing: 3) {
                                    HStack(spacing: 6) {
                                        Image(systemName: fileIcon(for: hit.path))
                                            .font(.caption)
                                            .foregroundStyle(PocketTheme.accent)
                                        Text(hit.title)
                                            .font(.subheadline.weight(.medium))
                                            .foregroundStyle(PocketTheme.text)
                                            .lineLimit(1)
                                        Spacer()
                                    }
                                    Text(hit.path)
                                        .font(.caption2.monospaced())
                                        .foregroundStyle(PocketTheme.textDim)
                                        .lineLimit(1)
                                    if !hit.snippet.isEmpty && hit.snippet != NativeNotesPathPolicy.parentDir(of: hit.path) {
                                        Text(hit.snippet)
                                            .font(.caption2)
                                            .foregroundStyle(PocketTheme.textDim)
                                            .lineLimit(2)
                                    }
                                }
                                .padding(.horizontal, 10)
                                .padding(.vertical, 7)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .background(
                                    notesStore.activeDocument?.path == hit.path
                                        ? PocketTheme.accent.opacity(0.12)
                                        : PocketTheme.background,
                                    in: RoundedRectangle(cornerRadius: 9, style: .continuous)
                                )
                            }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("nativeNotes.searchResult.\(hit.path)")
                        }
                    }
                    .padding(8)
                }
            }
        }
    }

    private func treeNodeView(_ node: NativeVaultTreeNode, depth: Int) -> AnyView {
        if node.isDir {
            let isExpanded = expandedFolderPaths.contains(node.path)
            return AnyView(
                VStack(alignment: .leading, spacing: 2) {
                    Button {
                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                        withAnimation(.easeInOut(duration: 0.16)) {
                            if isExpanded {
                                expandedFolderPaths.remove(node.path)
                            } else {
                                expandedFolderPaths.insert(node.path)
                            }
                        }
                        treePreferences.setExpandedFolderPaths(
                            expandedFolderPaths,
                            serverID: profile.id,
                            hostID: hostID,
                            vaultID: vaultID,
                            isLocked: appLock.isLocked
                        )
                    } label: {
                        HStack(spacing: 6) {
                            Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(PocketTheme.textDim)
                                .frame(width: 12)
                            Image(systemName: isExpanded ? "folder.fill" : "folder")
                                .font(.footnote)
                                .foregroundStyle(PocketTheme.accent)
                            Text(node.name)
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(PocketTheme.text)
                                .lineLimit(1)
                            Spacer(minLength: 4)
                            Text("\(node.children.count)")
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(PocketTheme.textDim)
                        }
                        .padding(.leading, CGFloat(depth) * 14 + 8)
                        .padding(.trailing, 8)
                        .padding(.vertical, 7)
                        .frame(minHeight: 44)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("nativeNotes.folder.\(node.path)")

                    if isExpanded {
                        ForEach(node.children) { child in
                            treeNodeView(child, depth: depth + 1)
                        }
                    }
                }
            )
        }

        let isSelected = notesStore.activeDocument?.path == node.path
        let prefersWeb = NativeNotesPathPolicy.prefersFullWebEditor(node.path)
        return AnyView(
            Button {
                openFile(path: node.path)
            } label: {
                HStack(spacing: 7) {
                    Image(systemName: fileIcon(for: node.path))
                        .font(.footnote)
                        .foregroundStyle(isSelected ? .white : (prefersWeb ? PocketTheme.warn : PocketTheme.accent))
                        .frame(width: 16)

                    if node.entry?.pinned == true {
                        Image(systemName: "pin.fill")
                            .font(.caption2)
                            .foregroundStyle(isSelected ? .white : PocketTheme.accent)
                    }

                    Text(NativeNotesPathPolicy.displayTitle(for: node.path))
                        .font(.subheadline.weight(isSelected ? .semibold : .regular))
                        .foregroundStyle(isSelected ? .white : PocketTheme.text)
                        .lineLimit(1)

                    Spacer(minLength: 4)

                    if prefersWeb {
                        Text("Web")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(isSelected ? .white.opacity(0.9) : PocketTheme.textDim)
                    }
                }
                .padding(.leading, CGFloat(depth) * 14 + 22)
                .padding(.trailing, 10)
                .padding(.vertical, 7)
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .background(
                    isSelected ? PocketTheme.accent : Color.clear,
                    in: RoundedRectangle(cornerRadius: 9, style: .continuous)
                )
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .pocketPointerEffect(.highlight, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
            .accessibilityIdentifier("nativeNotes.file.\(node.path)")
        )
    }

    private func openFile(path: String) {
        guard !appLock.isLocked else { return }
        HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
        if editorStore.isEditing && !editorStore.matches(vaultID: vaultID, hostID: hostID, path: path) {
            if editorStore.hasUnsavedChanges {
                pendingOpenFilePath = path
                return
            }
            editorStore.exitEditMode()
        }
        performOpenFile(path: path)
    }

    private func performOpenFile(path: String) {
        if NativeNotesPathPolicy.prefersFullWebEditor(path) {
            let route = AttentionInboxRequestBuilder.buildNoteHashRoute(
                vaultID: vaultID,
                notePath: path,
                hostID: hostID
            )
            onOpenFullWebView(route)
            return
        }
        showingReaderInSinglePane = true
        expandAncestors(of: path, persist: true)
        lastObservedActiveDocPath = path
        Task {
            await notesStore.openNote(
                profile: profile,
                path: path,
                pushHistory: false,
                isOnline: networkObserver.isOnline
            )
        }
    }

    @MainActor
    private func handleVaultAppear() async {
        guard !appLock.isLocked,
              AppLockPolicy.allowsNativeNotesPresentation(isLocked: appLock.isLocked) else {
            clearTransientBrowserState()
            return
        }
        editorStore.handleVaultScopeChanged(vaultID: vaultID, hostID: hostID)

        let savedPrefs = treePreferences.load(
            serverID: profile.id,
            hostID: hostID,
            vaultID: vaultID,
            isLocked: appLock.isLocked
        )
        expandedFolderPaths = savedPrefs.expandedFolderPaths

        let resolvedSidebarVisible = initialScrollState?.showsNotesSidebar
            ?? savedPrefs.showsTreeSidebar
            ?? true
        setShowTreeSidebar(resolvedSidebarVisible, persist: false)

        let explicitTargetNotePath: String? = isManagedByTabPool
            ? (initialScrollState?.activeNotePath ?? initialNotePath)
            : initialNotePath

        let alreadyLoadedSameVault = isManagedByTabPool
            && notesStore.activeVault?.vaultID == vaultID
            && notesStore.activeVault?.hostID == hostID
            && !notesStore.entries.isEmpty
            && lastLoadedOpenNoteNonce == notesStore.openNoteRequestNonce
            && (explicitTargetNotePath == nil || notesStore.activeDocument?.path == explicitTargetNotePath)
        if alreadyLoadedSameVault {
            if let activePath = notesStore.activeDocument?.path {
                lastObservedActiveDocPath = activePath
                onActiveNotePathChanged?(activePath)
            }
            return
        }

        lastLoadedOpenNoteNonce = notesStore.openNoteRequestNonce
        await notesStore.openVault(
            profile: profile,
            vaultID: vaultID,
            vaultName: vaultName,
            hostID: hostID,
            initialNotePath: explicitTargetNotePath,
            isOnline: networkObserver.isOnline
        )
        guard !appLock.isLocked else {
            clearTransientBrowserState()
            return
        }

        let resolution = NativeNotesInitialNoteResolver.resolve(
            explicitInitialNotePath: explicitTargetNotePath,
            tabActiveNotePath: nil,
            persistedLastOpenedNotePath: savedPrefs.lastOpenedNotePath,
            entries: notesStore.entries,
            isOfflineMode: notesStore.isOfflineMode,
            isTreeTruncated: notesStore.isTreeTruncated,
            hasTreeError: notesStore.errorMessage != nil
        )
        switch resolution {
        case .openExplicit(let path):
            expandAncestors(of: path, persist: true)
            lastObservedActiveDocPath = path
            showingReaderInSinglePane = true
            if let activeDoc = notesStore.activeDocument,
               activeDoc.vaultID == vaultID,
               activeDoc.hostID == hostID {
                persistLastOpenedNote(activeDoc.path)
            }
        case .reopenRemembered(let path):
            expandAncestors(of: path, persist: true)
            lastObservedActiveDocPath = path
            if notesStore.activeDocument?.path != path {
                await notesStore.openNote(
                    profile: profile,
                    path: path,
                    pushHistory: false,
                    isOnline: networkObserver.isOnline
                )
            }
            guard !appLock.isLocked else {
                clearTransientBrowserState()
                return
            }
            if let activeDoc = notesStore.activeDocument,
               activeDoc.vaultID == vaultID,
               activeDoc.hostID == hostID {
                showingReaderInSinglePane = true
                persistLastOpenedNote(activeDoc.path)
            }
        case .none(let clearStaleLastNote):
            if clearStaleLastNote {
                treePreferences.clearLastOpenedNotePath(
                    serverID: profile.id,
                    hostID: hostID,
                    vaultID: vaultID,
                    isLocked: appLock.isLocked
                )
            }
        }
    }

    private func expandAncestors(of path: String, persist: Bool) {
        let ancestors = NativeNotesTreePathHelper.ancestorFolders(of: path)
        guard !ancestors.isEmpty else { return }
        let before = expandedFolderPaths
        expandedFolderPaths.formUnion(ancestors)
        if persist && expandedFolderPaths != before {
            treePreferences.setExpandedFolderPaths(
                expandedFolderPaths,
                serverID: profile.id,
                hostID: hostID,
                vaultID: vaultID,
                isLocked: appLock.isLocked
            )
        }
    }

    private func persistLastOpenedNote(_ path: String) {
        guard !appLock.isLocked else { return }
        treePreferences.setLastOpenedNotePath(
            path,
            serverID: profile.id,
            hostID: hostID,
            vaultID: vaultID,
            isLocked: appLock.isLocked
        )
        onActiveNotePathChanged?(path)
    }

    private func setShowTreeSidebar(_ shown: Bool, persist: Bool) {
        showTreeSidebarOnWide = shown
        guard !appLock.isLocked else { return }
        if persist {
            treePreferences.setShowsTreeSidebar(
                shown,
                serverID: profile.id,
                hostID: hostID,
                vaultID: vaultID,
                isLocked: appLock.isLocked
            )
        }
        onShowsSidebarChanged?(shown)
    }

    private func clearTransientBrowserState() {
        expandedFolderPaths.removeAll()
        lastObservedActiveDocPath = nil
        showingReaderInSinglePane = false
        pendingOpenFilePath = nil
        showingDiscardExternalDraftAlert = false
    }

    private func fileIcon(for path: String) -> String {
        let lower = path.lowercased()
        if lower.hasSuffix(".ink") { return "pencil.tip.crop.circle" }
        if lower.hasSuffix(".excalidraw") || lower.hasSuffix(".excalidraw.md") { return "scribble.variable" }
        if lower.hasSuffix(".pdf") { return "doc.richtext" }
        if NativeNotesPathPolicy.isImagePath(path) { return "photo" }
        return "doc.text"
    }

    private var emptyVaultState: some View {
        VStack(spacing: 10) {
            Image(systemName: notesStore.isOfflineMode ? "wifi.slash" : "folder")
                .font(.system(size: 32))
                .foregroundStyle(PocketTheme.textDim)
            Text(notesStore.isOfflineMode ? "No cached notes offline" : "No notes found in this vault")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(PocketTheme.text)
            if let status = notesStore.statusBannerMessage ?? notesStore.errorMessage {
                Text(status)
                    .font(.caption)
                    .foregroundStyle(PocketTheme.textDim)
                    .multilineTextAlignment(.center)
            }
            Button("Open Full Editor in WebView") {
                onOpenFullWebView(currentWebRoute)
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
        }
        .padding(24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}
#endif
