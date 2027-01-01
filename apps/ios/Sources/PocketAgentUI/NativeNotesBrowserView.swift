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
    @Environment(\.scenePhase) private var scenePhase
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
    @State private var createEntryRequest: SharedNotesCreateEntryRequest?
    @State private var renameRequest: SharedNotesRenameRequest?
    @State private var showingTrashSheet: Bool = false
    @State private var pendingDeleteNode: NativeVaultTreeNode?
    @State private var undoConflictRetryCount: Int = 0
    @State private var showingQuickSwitcher: Bool = false
    @State private var showingGitSyncSheet: Bool = false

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
        attachBrowserAlerts(
            to: attachCRUDSheets(
                to: attachLifecycleObservers(to: browserMainContent)
            )
        )
    }

    private var browserMainContent: some View {
        VStack(spacing: 0) {
            if shouldShowHiddenUnsavedDraftBanner {
                hiddenUnsavedDraftBanner
            }

            if !appLock.isLocked,
               let toast = notesStore.undoToast,
               toast.vaultID == vaultID,
               toast.hostID == hostID {
                SharedNotesUndoToastBar(
                    toast: toast,
                    isBusy: notesStore.isMutatingVault,
                    isLocked: appLock.isLocked,
                    onUndo: {
                        Task {
                            let res = await notesStore.undoLastChange(
                                profile: profile,
                                confirmConflicts: false,
                                treePreferences: treePreferences
                            )
                            if let res, !res.ok, !res.skippedConflicts.isEmpty {
                                undoConflictRetryCount = res.skippedConflicts.count
                            }
                        }
                    },
                    onDismiss: {
                        notesStore.dismissUndoToast()
                    }
                )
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
                    guard !appLock.isLocked else { return }
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    openQuickSwitcher()
                } label: {
                    Label("Quick Switcher", systemImage: "magnifyingglass.circle")
                }
                .keyboardShortcut("o", modifiers: [.command])
                .disabled(appLock.isLocked)
                .accessibilityLabel("Vault Quick Switcher")
                .accessibilityIdentifier("nativeNotes.toolbarQuickSwitcherButton")

                Button {
                    guard !appLock.isLocked else { return }
                    HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                    openTodayDailyNoteFromUI()
                } label: {
                    if notesStore.isOpeningDailyNote {
                        ProgressView().controlSize(.mini)
                    } else {
                        Label("Today", systemImage: "calendar")
                    }
                }
                .keyboardShortcut("j", modifiers: [.command])
                .disabled(appLock.isLocked || notesStore.isOpeningDailyNote || notesStore.isOfflineMode)
                .accessibilityLabel("Open Today's Daily Note")
                .accessibilityIdentifier("nativeNotes.toolbarDailyNoteButton")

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
    }

    private func attachLifecycleObservers<Content: View>(to content: Content) -> some View {
        content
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
            .onChange(of: scenePhase) { _, phase in
                if phase == .active {
                    if !appLock.isLocked && networkObserver.isOnline && notesStore.activeVault?.vaultID == vaultID {
                        notesStore.startVaultEvents(profile: profile, isOnline: true)
                    }
                } else {
                    notesStore.stopVaultEvents()
                }
            }
            .onChange(of: networkObserver.isOnline) { _, online in
                guard !appLock.isLocked, scenePhase == .active else {
                    notesStore.stopVaultEvents()
                    return
                }
                notesStore.handleNetworkRecovery(profile: profile, isOnline: online)
            }
            .onChange(of: appLock.isLocked) { _, locked in
                if locked {
                    clearTransientBrowserState()
                }
            }
            .onChange(of: profile.id) { _, _ in
                clearTransientBrowserState()
            }
            .onChange(of: profile.urlString) { _, _ in
                clearTransientBrowserState()
            }
            .onDisappear {
                notesStore.stopVaultEvents()
            }
    }

    private func attachCRUDSheets<Content: View>(to content: Content) -> some View {
        content
            .sheet(item: Binding(
                get: { appLock.isLocked ? nil : createEntryRequest },
                set: { createEntryRequest = $0 }
            )) { req in
                SharedNotesCreateEntrySheet(
                    request: req,
                    isLocked: appLock.isLocked,
                    onClose: { createEntryRequest = nil },
                    onSubmit: { rawName, parentFolder in
                        switch req.kind {
                        case .note:
                            if let created = await notesStore.createNote(
                                profile: profile,
                                rawPath: rawName,
                                parentFolder: parentFolder,
                                content: "",
                                treePreferences: treePreferences,
                                openAfterCreate: true
                            ) {
                                expandAncestors(of: created.path, persist: true)
                                showingReaderInSinglePane = true
                                HapticsManager.shared.trigger(.success, isLocked: appLock.isLocked)
                                return true
                            }
                            return false
                        case .folder:
                            if let createdPath = await notesStore.createFolder(
                                profile: profile,
                                rawPath: rawName,
                                parentFolder: parentFolder,
                                treePreferences: treePreferences
                            ) {
                                expandedFolderPaths.formUnion(NativeNotesTreePathHelper.ancestorFolders(of: createdPath))
                                expandedFolderPaths.insert(createdPath)
                                HapticsManager.shared.trigger(.success, isLocked: appLock.isLocked)
                                return true
                            }
                            return false
                        }
                    }
                )
                .presentationDetents([.medium])
            }
            .sheet(item: Binding(
                get: { appLock.isLocked ? nil : renameRequest },
                set: { renameRequest = $0 }
            )) { req in
                SharedNotesRenameMoveSheet(
                    request: req,
                    isLocked: appLock.isLocked,
                    onClose: { renameRequest = nil },
                    onPreview: { fromPath, toPath in
                        await notesStore.previewRename(profile: profile, fromPath: fromPath, toPath: toPath)
                    },
                    onConfirm: { fromPath, toPath, updateLinks in
                        let result = await notesStore.executeRename(
                            profile: profile,
                            fromPath: fromPath,
                            toPath: toPath,
                            updateLinks: updateLinks,
                            treePreferences: treePreferences
                        )
                        if result != nil {
                            HapticsManager.shared.trigger(.success, isLocked: appLock.isLocked)
                            return true
                        }
                        return false
                    }
                )
                .presentationDetents([.medium, .large])
            }
            .sheet(isPresented: Binding(
                get: { showingTrashSheet && !appLock.isLocked },
                set: { showingTrashSheet = appLock.isLocked ? false : $0 }
            )) {
                SharedNotesTrashSheet(
                    notesStore: notesStore,
                    profile: profile,
                    isLocked: appLock.isLocked,
                    onClose: { showingTrashSheet = false }
                )
                .presentationDetents([.medium, .large])
            }
            .sheet(isPresented: Binding(
                get: { showingQuickSwitcher && !appLock.isLocked },
                set: { showingQuickSwitcher = appLock.isLocked ? false : $0 }
            )) {
                SharedNotesQuickSwitcherSheet(
                    vaultName: notesStore.activeVault?.name ?? vaultName,
                    notes: notesStore.effectiveQuickSwitcherNotes,
                    recentPaths: notesStore.recentNotePaths,
                    isLoading: notesStore.isLoadingIndexNotes,
                    isLocked: appLock.isLocked,
                    onSelectNote: { path in
                        openFile(path: path)
                    },
                    onDismiss: { showingQuickSwitcher = false }
                )
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
            }
            .sheet(isPresented: Binding(
                get: { showingGitSyncSheet && !appLock.isLocked },
                set: { showingGitSyncSheet = appLock.isLocked ? false : $0 }
            )) {
                SharedNotesGitSyncDetailSheet(
                    vault: notesStore.activeVault,
                    syncStatus: notesStore.syncStatus,
                    conflicts: notesStore.syncConflicts,
                    isSyncing: notesStore.isSyncingVault,
                    isUpdatingPause: notesStore.isUpdatingSyncPause,
                    isLoadingStatus: notesStore.isLoadingSyncStatus,
                    actionError: notesStore.syncActionError,
                    isOnline: networkObserver.isOnline && !notesStore.isOfflineMode,
                    isLocked: appLock.isLocked,
                    onSyncNow: {
                        Task {
                            _ = await notesStore.triggerSyncNow(profile: profile, isOnline: networkObserver.isOnline)
                        }
                    },
                    onTogglePause: {
                        Task {
                            _ = await notesStore.toggleSyncPaused(profile: profile, isOnline: networkObserver.isOnline)
                        }
                    },
                    onRefreshStatus: {
                        Task {
                            await notesStore.refreshSyncStatus(profile: profile, isOnline: networkObserver.isOnline)
                        }
                    },
                    onOpenFullWebConflicts: {
                        onOpenFullWebView(FastPathRouteBuilder.notesVaultHash(vaultID: vaultID, hostID: hostID))
                    },
                    onDismiss: { showingGitSyncSheet = false }
                )
                .presentationDetents([.medium])
                .presentationDragIndicator(.visible)
            }
    }

    private func attachBrowserAlerts<Content: View>(to content: Content) -> some View {
        content
            .alert(
                "Move to Trash?",
                isPresented: Binding(
                    get: { pendingDeleteNode != nil && !appLock.isLocked },
                    set: { if !$0 { pendingDeleteNode = nil } }
                )
            ) {
                Button("Move to Trash", role: .destructive) {
                    if let target = pendingDeleteNode {
                        pendingDeleteNode = nil
                        if editorStore.isEditing,
                           editorStore.vaultID == vaultID,
                           editorStore.hostID == hostID,
                           let edPath = editorStore.notePath,
                           NativeNotesTreePathHelper.isPathEqualOrDescendant(edPath, of: target.path) {
                            editorStore.exitEditMode()
                        }
                        Task {
                            let ok = await notesStore.deleteEntry(
                                profile: profile,
                                path: target.path,
                                baseVersion: nil,
                                treePreferences: treePreferences
                            )
                            if ok {
                                HapticsManager.shared.trigger(.warning, isLocked: appLock.isLocked)
                            }
                        }
                    }
                }
                Button("Cancel", role: .cancel) {
                    pendingDeleteNode = nil
                }
            } message: {
                if let target = pendingDeleteNode {
                    Text("Move \"\(target.path)\" to Vault Trash? You can restore it later from Trash.")
                }
            }
            .alert(
                "Undo Rename Conflicts",
                isPresented: Binding(
                    get: { undoConflictRetryCount > 0 && !appLock.isLocked },
                    set: { if !$0 { undoConflictRetryCount = 0 } }
                )
            ) {
                Button("Force Undo", role: .destructive) {
                    undoConflictRetryCount = 0
                    Task {
                        _ = await notesStore.undoLastChange(
                            profile: profile,
                            confirmConflicts: true,
                            treePreferences: treePreferences
                        )
                    }
                }
                Button("Cancel", role: .cancel) {
                    undoConflictRetryCount = 0
                }
            } message: {
                Text("\(undoConflictRetryCount) file(s) changed after the rename. Force-restore them anyway?")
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

        return SharedNotesHiddenDraftBanner(
            draftSummary: draftSummary,
            hasConflict: hasConflict,
            canResume: canResume,
            isLocked: appLock.isLocked,
            onResume: {
                guard let draftPath, let draftVaultID else { return }
                if draftVaultID == vaultID && draftHostID == hostID {
                    performOpenFile(path: draftPath)
                } else {
                    onResumeUnsavedDraft?(draftVaultID, draftHostID, draftVaultName, draftPath)
                }
            },
            onRequestDiscard: {
                showingDiscardExternalDraftAlert = true
            }
        )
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
                    showingReaderInSinglePane = false
                    setShowTreeSidebar(true, persist: true)
                    Task {
                        await notesStore.jumpToTagFilter(tag, profile: profile, isOnline: networkObserver.isOnline)
                    }
                },
                onAskVaultAI: onAskVaultAI,
                onSelectBreadcrumbFolder: { folderPath in
                    notesStore.setSidebarMode(.files)
                    notesStore.clearTagFilter()
                    if !folderPath.isEmpty {
                        let ancestors = NativeNotesTreePathHelper.ancestorFolders(of: folderPath)
                        expandedFolderPaths.formUnion(ancestors)
                        expandedFolderPaths.insert(folderPath)
                        treePreferences.setExpandedFolderPaths(
                            expandedFolderPaths,
                            serverID: profile.id,
                            hostID: hostID,
                            vaultID: vaultID,
                            isLocked: appLock.isLocked
                        )
                    }
                    showingReaderInSinglePane = false
                    setShowTreeSidebar(true, persist: true)
                }
            )
        }
    }

    // MARK: - Folder Tree + Instant Search Sidebar

    private var treeSidebarPane: some View {
        VStack(spacing: 0) {
            // Segmented Files | Tags switcher + Today Daily Note + Quick Switcher
            HStack(spacing: 6) {
                SharedNotesSidebarModePicker(
                    selection: Binding(
                        get: { notesStore.sidebarMode },
                        set: { next in
                            notesStore.setSidebarMode(next)
                            if next == .tags && notesStore.vaultTags.isEmpty {
                                Task {
                                    await notesStore.loadVaultTags(profile: profile, isOnline: networkObserver.isOnline)
                                }
                            }
                        }
                    ),
                    tagCount: notesStore.vaultTags.count,
                    isLocked: appLock.isLocked
                )

                Button {
                    guard !appLock.isLocked else { return }
                    HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                    openTodayDailyNoteFromUI()
                } label: {
                    if notesStore.isOpeningDailyNote {
                        ProgressView().controlSize(.mini)
                            .frame(minWidth: 38, minHeight: 38)
                    } else {
                        Image(systemName: "calendar")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(PocketTheme.accent)
                            .frame(minWidth: 38, minHeight: 38)
                            .background(PocketTheme.accent.opacity(0.10), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                    }
                }
                .buttonStyle(.plain)
                .disabled(appLock.isLocked || notesStore.isOpeningDailyNote || notesStore.isOfflineMode)
                .accessibilityLabel("Today's Daily Note")
                .accessibilityIdentifier("nativeNotes.sidebarDailyNoteButton")

                Button {
                    guard !appLock.isLocked else { return }
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    openQuickSwitcher()
                } label: {
                    Image(systemName: "sparkle.magnifyingglass")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(PocketTheme.accent)
                        .frame(minWidth: 38, minHeight: 38)
                        .background(PocketTheme.accent.opacity(0.10), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                }
                .buttonStyle(.plain)
                .disabled(appLock.isLocked)
                .accessibilityLabel("Vault Quick Switcher")
                .accessibilityIdentifier("nativeNotes.sidebarQuickSwitcherButton")
            }
            .padding(.horizontal, 12)
            .padding(.top, 10)
            .padding(.bottom, 8)

            // Git Sync status pill (shown for git-backed vaults)
            if notesStore.activeVault?.isGitRepo == true {
                SharedNotesGitSyncPill(
                    vault: notesStore.activeVault,
                    syncStatus: notesStore.syncStatus,
                    isSyncing: notesStore.isSyncingVault,
                    isOnline: networkObserver.isOnline && !notesStore.isOfflineMode,
                    isLocked: appLock.isLocked,
                    onTapPill: {
                        showingGitSyncSheet = true
                        Task {
                            await notesStore.refreshSyncStatus(profile: profile, isOnline: networkObserver.isOnline)
                        }
                    },
                    onSyncNow: {
                        Task {
                            _ = await notesStore.triggerSyncNow(profile: profile, isOnline: networkObserver.isOnline)
                        }
                    }
                )
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 12)
                .padding(.bottom, 8)
            }

            if notesStore.sidebarMode == .tags {
                SharedNotesTagsTreeView(
                    nodes: notesStore.filteredTagTree,
                    totalTagCount: notesStore.vaultTags.count,
                    filterQuery: $notesStore.tagFilterQuery,
                    sortMode: notesStore.tagSortMode,
                    selectedTag: notesStore.selectedTagFilter,
                    matchingPaths: notesStore.selectedTagMatchingPaths,
                    activeDocumentPath: notesStore.activeDocument?.path,
                    isLoadingTags: notesStore.isLoadingTags,
                    isLoadingMatches: notesStore.isLoadingTagMatches,
                    errorMessage: notesStore.tagsErrorMessage,
                    isLocked: appLock.isLocked,
                    onToggleSortMode: {
                        notesStore.setTagSortMode(notesStore.tagSortMode == .count ? .name : .count)
                    },
                    onSelectTag: { tag in
                        Task {
                            await notesStore.selectTagFilter(tag, profile: profile, isOnline: networkObserver.isOnline)
                        }
                    },
                    onClearTag: {
                        notesStore.clearTagFilter()
                    },
                    onOpenNotePath: openFile(path:),
                    onRefresh: {
                        let locked = await MainActor.run { appLock.isLocked }
                        guard !locked else { return }
                        let online = await MainActor.run { networkObserver.isOnline }
                        await notesStore.loadVaultTags(profile: profile, isOnline: online)
                    }
                )
            } else {
            // Instant search field
            SharedNotesSearchField(
                query: $notesStore.searchQuery,
                placeholder: "Search notes & titles…",
                isSearchingOnline: notesStore.isSearchingOnline
            )
            .padding(.horizontal, 12)
            .padding(.bottom, 8)

            // Filter pills (All / Starred / Pinned), CRUD actions (+ Note, + Folder, Trash) & Live SSE dot
            SharedNotesBrowserActionBar(
                selectedFilter: notesStore.treeFilter,
                starredCount: notesStore.starredCount,
                pinnedCount: notesStore.pinnedCount,
                sseState: notesStore.sseState,
                isOfflineMode: notesStore.isOfflineMode,
                isMutating: notesStore.isMutatingVault,
                isLocked: appLock.isLocked,
                onSelectFilter: { filter in
                    notesStore.setTreeFilter(filter)
                },
                onNewNote: {
                    createEntryRequest = SharedNotesCreateEntryRequest(kind: .note, parentFolder: nil)
                },
                onNewFolder: {
                    createEntryRequest = SharedNotesCreateEntryRequest(kind: .folder, parentFolder: nil)
                },
                onOpenTrash: {
                    showingTrashSheet = true
                }
            )
            .padding(.horizontal, 12)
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
                SharedNotesSearchResultsList(
                    query: notesStore.searchQuery,
                    results: notesStore.mergedSearchResults,
                    activeDocumentPath: notesStore.activeDocument?.path,
                    onSelectPath: openFile(path:)
                )
            } else if notesStore.filteredTreeNodes.isEmpty {
                if notesStore.treeFilter != .all && !notesStore.treeNodes.isEmpty {
                    SharedNotesEmptyVaultView(
                        isOfflineMode: notesStore.isOfflineMode,
                        title: "No \(notesStore.treeFilter.label.lowercased()) notes",
                        message: "Long-press any note to \(notesStore.treeFilter == .starred ? "star" : "pin") it.",
                        openWebLabel: "Show All Notes",
                        onOpenFullWeb: {
                            notesStore.setTreeFilter(.all)
                        }
                    )
                } else {
                    emptyVaultState
                }
            } else {
                SharedNotesTreeListView(
                    nodes: notesStore.filteredTreeNodes,
                    expandedFolderPaths: expandedFolderPaths,
                    activeDocumentPath: notesStore.activeDocument?.path,
                    dirtyDocumentPath: (editorStore.hasUnsavedChanges
                        && editorStore.vaultID == vaultID
                        && editorStore.hostID == hostID) ? editorStore.notePath : nil,
                    isLocked: appLock.isLocked,
                    hasFolderContextMenu: true,
                    hasFileContextMenu: true,
                    onToggleFolder: { folderPath in
                        withAnimation(.easeInOut(duration: 0.16)) {
                            if expandedFolderPaths.contains(folderPath) {
                                expandedFolderPaths.remove(folderPath)
                            } else {
                                expandedFolderPaths.insert(folderPath)
                            }
                        }
                        treePreferences.setExpandedFolderPaths(
                            expandedFolderPaths,
                            serverID: profile.id,
                            hostID: hostID,
                            vaultID: vaultID,
                            isLocked: appLock.isLocked
                        )
                    },
                    onSelectFile: openFile(path:),
                    onRefresh: {
                        let locked = await MainActor.run { appLock.isLocked }
                        guard !locked else { return }
                        let online = await MainActor.run { networkObserver.isOnline }
                        await notesStore.openVault(
                            profile: profile,
                            vaultID: vaultID,
                            vaultName: vaultName,
                            hostID: hostID,
                            initialNotePath: nil,
                            isOnline: online
                        )
                    },
                    folderContextMenu: { node in
                        SharedNotesContextMenus.folderMenu(
                            node: node,
                            isOfflineMode: notesStore.isOfflineMode,
                            onNewNoteInFolder: { folder in
                                createEntryRequest = SharedNotesCreateEntryRequest(kind: .note, parentFolder: folder)
                            },
                            onNewSubfolder: { folder in
                                createEntryRequest = SharedNotesCreateEntryRequest(kind: .folder, parentFolder: folder)
                            },
                            onRenameFolder: { folderNode in
                                renameRequest = SharedNotesRenameRequest(fromPath: folderNode.path, isDir: true)
                            },
                            onDeleteFolder: { folderNode in
                                pendingDeleteNode = folderNode
                            }
                        )
                    },
                    fileContextMenu: { node in
                        SharedNotesContextMenus.fileMenu(
                            node: node,
                            isOfflineMode: notesStore.isOfflineMode,
                            onOpenNative: { path in openFile(path: path) },
                            onTogglePin: { path in
                                Task { _ = await notesStore.togglePin(profile: profile, path: path) }
                            },
                            onToggleStar: { path in
                                Task { _ = await notesStore.toggleStar(profile: profile, path: path) }
                            },
                            onRenameFile: { fileNode in
                                renameRequest = SharedNotesRenameRequest(fromPath: fileNode.path, isDir: false)
                            },
                            onDeleteFile: { fileNode in
                                pendingDeleteNode = fileNode
                            },
                            onOpenFullWeb: { path in
                                let route = AttentionInboxRequestBuilder.buildNoteHashRoute(
                                    vaultID: vaultID,
                                    notePath: path,
                                    hostID: hostID
                                )
                                onOpenFullWebView(route)
                            }
                        )
                    }
                )
            }
            }
        }
        .background(PocketTheme.elevated)
    }

    private func openQuickSwitcher() {
        guard !appLock.isLocked else { return }
        showingQuickSwitcher = true
        Task {
            await notesStore.loadVaultIndexNotes(profile: profile, isOnline: networkObserver.isOnline)
        }
    }

    private func openTodayDailyNoteFromUI() {
        guard !appLock.isLocked else { return }
        Task {
            if let opened = await notesStore.openTodayDailyNote(
                profile: profile,
                isOnline: networkObserver.isOnline,
                treePreferences: treePreferences
            ) {
                expandAncestors(of: opened.path, persist: true)
                lastObservedActiveDocPath = opened.path
                showingReaderInSinglePane = true
                HapticsManager.shared.trigger(.success, isLocked: appLock.isLocked)
            }
        }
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

        let pendingDaily = notesStore.consumePendingDailyNote(vaultID: vaultID, hostID: hostID)

        let alreadyLoadedSameVault = isManagedByTabPool
            && notesStore.activeVault?.vaultID == vaultID
            && notesStore.activeVault?.hostID == hostID
            && !notesStore.entries.isEmpty
            && !pendingDaily
            && lastLoadedOpenNoteNonce == notesStore.openNoteRequestNonce
            && (explicitTargetNotePath == nil || notesStore.activeDocument?.path == explicitTargetNotePath)
        wireVaultSSECallbacks()
        if alreadyLoadedSameVault {
            if let activePath = notesStore.activeDocument?.path {
                lastObservedActiveDocPath = activePath
                onActiveNotePathChanged?(activePath)
            }
            if scenePhase == .active && networkObserver.isOnline {
                notesStore.startVaultEvents(profile: profile, isOnline: true)
            }
            return
        }

        lastLoadedOpenNoteNonce = notesStore.openNoteRequestNonce
        await notesStore.openVault(
            profile: profile,
            vaultID: vaultID,
            vaultName: vaultName,
            hostID: hostID,
            initialNotePath: pendingDaily ? nil : explicitTargetNotePath,
            isOnline: networkObserver.isOnline
        )
        guard !appLock.isLocked else {
            clearTransientBrowserState()
            return
        }
        if scenePhase == .active && networkObserver.isOnline {
            notesStore.startVaultEvents(profile: profile, isOnline: true)
        }
        if notesStore.activeVault?.isGitRepo == true && networkObserver.isOnline {
            Task {
                await notesStore.refreshSyncStatus(profile: profile, isOnline: true)
            }
        }
        if pendingDaily {
            if let opened = await notesStore.openTodayDailyNote(
                profile: profile,
                isOnline: networkObserver.isOnline,
                treePreferences: treePreferences
            ) {
                expandAncestors(of: opened.path, persist: true)
                lastObservedActiveDocPath = opened.path
                showingReaderInSinglePane = true
            }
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

    private func wireVaultSSECallbacks() {
        notesStore.isActiveNoteDirtyProvider = { [editorStore] vID, hID, path in
            editorStore.hasUnsavedChanges && editorStore.matches(vaultID: vID, hostID: hID, path: path)
        }
        notesStore.onCleanActiveNoteReloaded = { [editorStore] doc in
            editorStore.syncCleanExternalUpdate(document: doc)
        }
        notesStore.onRemotePathRenamed = { [editorStore, treePreferences, profile, appLock] vID, hID, fromPath, toPath in
            guard vID == vaultID, hID == hostID else { return }
            let remapped = NativeNotesTreePathHelper.remapFolderPathsOnRename(
                expandedFolderPaths,
                fromPath: fromPath,
                toPath: toPath
            )
            expandedFolderPaths = remapped
            treePreferences.remapPathsForRename(
                fromPath: fromPath,
                toPath: toPath,
                serverID: profile.id,
                hostID: hID,
                vaultID: vID,
                isLocked: appLock.isLocked
            )
            editorStore.remapOpenPathAfterRename(
                fromPath: fromPath,
                toPath: toPath,
                vaultID: vID,
                hostID: hID
            )
        }
        notesStore.onRemotePathDeleted = { [treePreferences, profile, appLock] vID, hID, deletedPath in
            guard vID == vaultID, hID == hostID else { return }
            expandedFolderPaths = NativeNotesTreePathHelper.removeFolderPathsUnder(
                expandedFolderPaths,
                deletedPath: deletedPath
            )
            treePreferences.removePathsUnderDeleted(
                deletedPath,
                serverID: profile.id,
                hostID: hID,
                vaultID: vID,
                isLocked: appLock.isLocked
            )
        }
        notesStore.onRemoteAnnotationsChanged = { [annotationsStore, profile, appLock] vID, hID, path in
            guard !appLock.isLocked else { return }
            Task { @MainActor in
                await annotationsStore.load(profile: profile, vaultID: vID, path: path, hostID: hID)
            }
        }
    }

    private func clearTransientBrowserState() {
        notesStore.stopVaultEvents()
        expandedFolderPaths.removeAll()
        lastObservedActiveDocPath = nil
        showingReaderInSinglePane = false
        pendingOpenFilePath = nil
        showingDiscardExternalDraftAlert = false
        createEntryRequest = nil
        renameRequest = nil
        showingTrashSheet = false
        pendingDeleteNode = nil
        undoConflictRetryCount = 0
        showingQuickSwitcher = false
        showingGitSyncSheet = false
    }

    private var emptyVaultState: some View {
        SharedNotesEmptyVaultView(
            isOfflineMode: notesStore.isOfflineMode,
            message: notesStore.statusBannerMessage ?? notesStore.errorMessage,
            onOpenFullWeb: {
                onOpenFullWebView(currentWebRoute)
            }
        )
    }
}
#endif
