#if os(macOS)
import AppKit
import Foundation
import PocketAgentCore
import SwiftUI

/// Native macOS 14+ Notes Browser (`PA-422`, mirrors iOS `PA-396` `NativeNotesBrowserView`).
///
/// Reuses `NativeNotesBrowserStore`, `NativeNoteEditorStore`, and `NativeAnnotationsStore`
/// from `PocketAgentCoreMac` (backed by `NativeNotesClient`, `NativeNoteEditorClient`,
/// `NativeAnnotationsClient`, and read-only `OfflineNotesCache` fallback when M2B's opt-in
/// offline cache is enabled).
///
/// Layout:
/// - Collapsible left folder tree + instant local & debounced online full-text search rail.
/// - Right `MacNoteReaderView` (which toggles inline into `MacNoteEditorView` and hosts
///   the collapsible `MacNoteAnnotationsPanel`).
/// - Persistent top **Resume / Discard** banner whenever a dirty draft or parked HTTP 409
///   conflict exists on another note, vault, or Hub host (never silently discarded).
public struct MacNotesBrowserView: View {
    @ObservedObject var appState: MacAppState
    @ObservedObject var notesStore: NativeNotesBrowserStore
    @ObservedObject var editorStore: NativeNoteEditorStore
    @ObservedObject var annotationsStore: NativeAnnotationsStore
    @ObservedObject var bridgeController: MacShellWindowBridgeController

    public let profile: ServerProfile
    public let vaultID: String
    public let vaultName: String
    public let hostID: String?
    public let initialNotePath: String?
    public let isPresentedAsSheet: Bool
    public let isManagedByTabPool: Bool
    public let initialScrollState: MacTabScrollState?
    public let onScrollStateChanged: ((MacTabScrollState) -> Void)?
    public let onActiveNotePathChanged: ((String?) -> Void)?
    public let onShowsSidebarChanged: ((Bool) -> Void)?
    public let onOpenFullWebView: (String) -> Void
    public let onOpenInNewWindow: ((String) -> Void)?
    public let onAskVaultAI: ((String, String, String?) -> Void)?
    public let onShareRouteQR: ((RouteHandoffQRPayload, String, HostColorBadgeInfo?) -> Void)?
    public let onResumeUnsavedDraft: ((String, String?, String, String) -> Void)?
    public let onStartFlashcardStudy: ((MacFlashcardStudyRequest) -> Void)?
    public let onOpenImportTriage: ((MacImportTriageRequest) -> Void)?
    public let onOpenOfflineReader: (() -> Void)?
    public let onDismissSheet: (() -> Void)?

    @State private var expandedFolderPaths: Set<String> = []
    @State private var showTreeSidebar: Bool = true
    @State private var lastLoadedOpenNoteNonce: UInt64 = 0
    @State private var lastObservedActiveDocPath: String?
    @State private var pendingOpenFilePath: String?
    @State private var showingDiscardExternalDraftAlert: Bool = false
    @State private var showingDiscardOnDismissAlert: Bool = false
    @State private var createEntryRequest: SharedNotesCreateEntryRequest?
    @State private var renameRequest: SharedNotesRenameRequest?
    @State private var showingTrashSheet: Bool = false
    @State private var pendingDeleteNode: NativeVaultTreeNode?
    @State private var undoConflictRetryCount: Int = 0

    public init(
        appState: MacAppState,
        notesStore: NativeNotesBrowserStore,
        editorStore: NativeNoteEditorStore,
        annotationsStore: NativeAnnotationsStore,
        bridgeController: MacShellWindowBridgeController,
        profile: ServerProfile,
        vaultID: String,
        vaultName: String,
        hostID: String? = nil,
        initialNotePath: String? = nil,
        isPresentedAsSheet: Bool = false,
        isManagedByTabPool: Bool = false,
        initialScrollState: MacTabScrollState? = nil,
        onScrollStateChanged: ((MacTabScrollState) -> Void)? = nil,
        onActiveNotePathChanged: ((String?) -> Void)? = nil,
        onShowsSidebarChanged: ((Bool) -> Void)? = nil,
        onOpenFullWebView: @escaping (String) -> Void,
        onOpenInNewWindow: ((String) -> Void)? = nil,
        onAskVaultAI: ((String, String, String?) -> Void)? = nil,
        onShareRouteQR: ((RouteHandoffQRPayload, String, HostColorBadgeInfo?) -> Void)? = nil,
        onResumeUnsavedDraft: ((String, String?, String, String) -> Void)? = nil,
        onStartFlashcardStudy: ((MacFlashcardStudyRequest) -> Void)? = nil,
        onOpenImportTriage: ((MacImportTriageRequest) -> Void)? = nil,
        onOpenOfflineReader: (() -> Void)? = nil,
        onDismissSheet: (() -> Void)? = nil
    ) {
        self.appState = appState
        self.notesStore = notesStore
        self.editorStore = editorStore
        self.annotationsStore = annotationsStore
        self.bridgeController = bridgeController
        self.profile = profile
        self.vaultID = vaultID
        self.vaultName = vaultName
        self.hostID = hostID
        self.initialNotePath = initialNotePath
        self.isPresentedAsSheet = isPresentedAsSheet
        self.isManagedByTabPool = isManagedByTabPool
        self.initialScrollState = initialScrollState
        self.onScrollStateChanged = onScrollStateChanged
        self.onActiveNotePathChanged = onActiveNotePathChanged
        self.onShowsSidebarChanged = onShowsSidebarChanged
        self.onOpenFullWebView = onOpenFullWebView
        _showTreeSidebar = State(initialValue: initialScrollState?.showsNotesSidebar ?? true)
        self.onOpenInNewWindow = onOpenInNewWindow
        self.onAskVaultAI = onAskVaultAI
        self.onShareRouteQR = onShareRouteQR
        self.onResumeUnsavedDraft = onResumeUnsavedDraft
        self.onStartFlashcardStudy = onStartFlashcardStudy
        self.onOpenImportTriage = onOpenImportTriage
        self.onOpenOfflineReader = onOpenOfflineReader
        self.onDismissSheet = onDismissSheet
    }

    private var isOnline: Bool {
        appState.networkObserver.isOnline
    }

    private var currentWebRoute: String {
        MacNotesPolicy.resolveHandoffWebRoute(
            vaultID: vaultID,
            hostID: hostID,
            notePath: notesStore.activeDocument?.path
        )
    }

    private var shouldShowHiddenUnsavedDraftBanner: Bool {
        guard !appState.isLocked, editorStore.hasUnsavedChanges else { return false }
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
            if isPresentedAsSheet {
                vaultHeaderBar
                Divider()
            }

            if shouldShowHiddenUnsavedDraftBanner {
                hiddenUnsavedDraftBanner
            }

            if !appState.isLocked,
               let toast = notesStore.undoToast,
               toast.vaultID == vaultID,
               toast.hostID == hostID {
                SharedNotesUndoToastBar(
                    toast: toast,
                    isBusy: notesStore.isMutatingVault,
                    isLocked: appState.isLocked,
                    onUndo: {
                        Task { @MainActor in
                            let res = await notesStore.undoLastChange(
                                profile: profile,
                                confirmConflicts: false,
                                treePreferences: appState.notesTreePreferences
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

            if appState.isLocked {
                Color.clear
            } else {
                HStack(spacing: 0) {
                    if showTreeSidebar {
                        treeSidebarPane
                            .frame(width: 268)
                        Divider()
                    }

                    MacNoteReaderView(
                        appState: appState,
                        notesStore: notesStore,
                        editorStore: editorStore,
                        annotationsStore: annotationsStore,
                        bridgeController: bridgeController,
                        profile: profile,
                        isOnline: isOnline,
                        isEmbeddedInShell: !isPresentedAsSheet,
                        initialScrollState: initialScrollState,
                        onScrollStateChanged: onScrollStateChanged,
                        onOpenFullEditor: onOpenFullWebView,
                        onOpenInNewWindow: onOpenInNewWindow,
                        onShareRouteQR: onShareRouteQR,
                        onTapTag: { tag in
                            notesStore.searchQuery = "#\(tag)"
                            setShowTreeSidebar(true, persist: true)
                        },
                        onAskVaultAI: onAskVaultAI,
                        onStartFlashcardStudy: onStartFlashcardStudy.map { handler in
                            {
                                handler(MacFlashcardStudyRequest(
                                    vaultID: vaultID,
                                    vaultName: notesStore.activeVault?.name ?? vaultName,
                                    hostID: hostID,
                                    focusPath: notesStore.activeDocument?.path
                                ))
                            }
                        }
                    )
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
        }
        .background(Color(nsColor: .windowBackgroundColor))
        .accessibilityIdentifier("macNotes.browserView")
    }

    private func attachLifecycleObservers<Content: View>(to content: Content) -> some View {
        content
            .onAppear {
                registerBrowserToolbarActionsIfEmbedded()
            }
            .onChange(of: showTreeSidebar) { _, shown in
                if !isPresentedAsSheet {
                    bridgeController.notesShowsSidebar = shown
                }
            }
            .onChange(of: notesStore.activeDocument?.path) { _, newPath in
                guard !appState.isLocked,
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
            .onDisappear {
                notesStore.stopVaultEvents()
                if !isPresentedAsSheet {
                    bridgeController.clearNotesBrowserSurfaceActions()
                }
            }
            .task(id: "\(profile.id.uuidString):\(hostID ?? "local"):\(vaultID):\(initialNotePath ?? ""):\(notesStore.openNoteRequestNonce):\(appState.isLocked)") {
                await handleVaultAppear()
            }
            .onChange(of: notesStore.searchQuery) { _, _ in
                notesStore.scheduleOnlineSearch(profile: profile, isOnline: isOnline)
            }
            .onReceive(appState.networkObserver.$isOnline.dropFirst()) { online in
                guard !appState.isLocked else {
                    notesStore.stopVaultEvents()
                    return
                }
                notesStore.handleNetworkRecovery(profile: profile, isOnline: online)
            }
            .onReceive(NotificationCenter.default.publisher(for: NSApplication.didHideNotification)) { _ in
                notesStore.stopVaultEvents()
            }
            .onReceive(NotificationCenter.default.publisher(for: NSApplication.didUnhideNotification)) { _ in
                if !appState.isLocked && isOnline && notesStore.activeVault?.vaultID == vaultID {
                    notesStore.startVaultEvents(profile: profile, isOnline: true)
                }
            }
            .onReceive(NSWorkspace.shared.notificationCenter.publisher(for: NSWorkspace.willSleepNotification)) { _ in
                notesStore.stopVaultEvents()
            }
            .onChange(of: profile.id) { _, _ in
                clearTransientBrowserState()
            }
            .onChange(of: profile.urlString) { _, _ in
                clearTransientBrowserState()
            }
            .onChange(of: appState.isLocked) { _, locked in
                if locked {
                    clearTransientBrowserState()
                } else {
                    registerBrowserToolbarActionsIfEmbedded()
                }
            }
            .onChange(of: appState.memoryWipeSequence) { _, _ in
                clearTransientBrowserState()
            }
            .onChange(of: appState.authLogoutSequence) { _, _ in
                clearTransientBrowserState()
            }
    }

    private func attachCRUDSheets<Content: View>(to content: Content) -> some View {
        content
            .sheet(item: Binding(
                get: { appState.isLocked ? nil : createEntryRequest },
                set: { createEntryRequest = $0 }
            )) { req in
                SharedNotesCreateEntrySheet(
                    request: req,
                    isLocked: appState.isLocked,
                    onClose: { createEntryRequest = nil },
                    onSubmit: { rawName, parentFolder in
                        switch req.kind {
                        case .note:
                            if let created = await notesStore.createNote(
                                profile: profile,
                                rawPath: rawName,
                                parentFolder: parentFolder,
                                content: "",
                                treePreferences: appState.notesTreePreferences,
                                openAfterCreate: true
                            ) {
                                expandAncestors(of: created.path, persist: true)
                                return true
                            }
                            return false
                        case .folder:
                            if let createdPath = await notesStore.createFolder(
                                profile: profile,
                                rawPath: rawName,
                                parentFolder: parentFolder,
                                treePreferences: appState.notesTreePreferences
                            ) {
                                expandedFolderPaths.formUnion(NativeNotesTreePathHelper.ancestorFolders(of: createdPath))
                                expandedFolderPaths.insert(createdPath)
                                return true
                            }
                            return false
                        }
                    }
                )
            }
            .sheet(item: Binding(
                get: { appState.isLocked ? nil : renameRequest },
                set: { renameRequest = $0 }
            )) { req in
                SharedNotesRenameMoveSheet(
                    request: req,
                    isLocked: appState.isLocked,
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
                            treePreferences: appState.notesTreePreferences
                        )
                        return result != nil
                    }
                )
            }
            .sheet(isPresented: Binding(
                get: { showingTrashSheet && !appState.isLocked },
                set: { showingTrashSheet = appState.isLocked ? false : $0 }
            )) {
                SharedNotesTrashSheet(
                    notesStore: notesStore,
                    profile: profile,
                    isLocked: appState.isLocked,
                    onClose: { showingTrashSheet = false }
                )
            }
    }

    private func attachBrowserAlerts<Content: View>(to content: Content) -> some View {
        content
            .alert(
                "Move to Trash?",
                isPresented: Binding(
                    get: { pendingDeleteNode != nil && !appState.isLocked },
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
                        Task { @MainActor in
                            _ = await notesStore.deleteEntry(
                                profile: profile,
                                path: target.path,
                                baseVersion: nil,
                                treePreferences: appState.notesTreePreferences
                            )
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
                    get: { undoConflictRetryCount > 0 && !appState.isLocked },
                    set: { if !$0 { undoConflictRetryCount = 0 } }
                )
            ) {
                Button("Force Undo", role: .destructive) {
                    undoConflictRetryCount = 0
                    Task { @MainActor in
                        _ = await notesStore.undoLastChange(
                            profile: profile,
                            confirmConflicts: true,
                            treePreferences: appState.notesTreePreferences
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
                    get: { pendingOpenFilePath != nil && !appState.isLocked },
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
                    get: { showingDiscardExternalDraftAlert && !appState.isLocked },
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
            .alert(
                "Discard Unsaved Edits?",
                isPresented: Binding(
                    get: { showingDiscardOnDismissAlert && !appState.isLocked },
                    set: { if !$0 { showingDiscardOnDismissAlert = false } }
                )
            ) {
                Button("Discard & Close", role: .destructive) {
                    showingDiscardOnDismissAlert = false
                    editorStore.exitEditMode()
                    onDismissSheet?()
                }
                Button("Keep Editing", role: .cancel) {
                    showingDiscardOnDismissAlert = false
                }
            } message: {
                let existing = editorStore.unsavedDraftSummary ?? "this note"
                Text("You have unsaved edits in \"\(existing)\". Closing Notes will discard them.")
            }
    }

    private func registerBrowserToolbarActionsIfEmbedded() {
        guard !isPresentedAsSheet else { return }
        bridgeController.notesShowsSidebar = showTreeSidebar
        bridgeController.notesToggleSidebarHandler = { [self] in
            withAnimation(.easeInOut(duration: 0.16)) {
                setShowTreeSidebar(!showTreeSidebar, persist: true)
            }
        }
        bridgeController.notesRefreshVaultHandler = { [self] in
            guard !appState.isLocked else { return }
            let online = appState.networkObserver.isOnline
            Task { @MainActor in
                await notesStore.openVault(
                    profile: profile,
                    vaultID: vaultID,
                    vaultName: vaultName,
                    hostID: hostID,
                    initialNotePath: notesStore.activeDocument?.path,
                    isOnline: online
                )
            }
        }
    }

    private func clearTransientBrowserState() {
        notesStore.stopVaultEvents()
        expandedFolderPaths.removeAll()
        lastObservedActiveDocPath = nil
        pendingOpenFilePath = nil
        showingDiscardExternalDraftAlert = false
        showingDiscardOnDismissAlert = false
        createEntryRequest = nil
        renameRequest = nil
        showingTrashSheet = false
        pendingDeleteNode = nil
        undoConflictRetryCount = 0
        if !isPresentedAsSheet {
            bridgeController.clearNotesBrowserSurfaceActions()
        }
    }

    // MARK: - Top Vault Header

    private var vaultHeaderBar: some View {
        let effectiveVaultName = notesStore.activeVault?.name ?? vaultName
        let inkRoute = MacNotesPolicy.resolveInkBreakoutHashRoute(vaultID: vaultID, hostID: hostID)

        return HStack(spacing: 8) {
            Button {
                withAnimation(.easeInOut(duration: 0.16)) {
                    setShowTreeSidebar(!showTreeSidebar, persist: true)
                }
            } label: {
                Image(systemName: showTreeSidebar ? "sidebar.left" : "list.bullet.indent")
            }
            .buttonStyle(.borderless)
            .help(showTreeSidebar ? "Hide vault folder tree" : "Show vault folder tree")
            .accessibilityLabel("Toggle folder tree")
            .accessibilityIdentifier("macNotes.toggleTreeButton")

            Image(systemName: "book.closed.fill")
                .foregroundStyle(Color.accentColor)
                .font(.subheadline)

            Text(effectiveVaultName)
                .font(.headline)
                .lineLimit(1)

            if let hostID, !hostID.isEmpty {
                if let badge = HostColorTagResolver.resolveBadge(for: profile, hostID: hostID) {
                    MacHostColorBadgePill(badge: badge, compact: true)
                } else {
                    Text(hostID)
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Color.secondary.opacity(0.12), in: Capsule())
                }
            }

            if notesStore.activeVault?.isGitRepo == true,
               let branch = notesStore.activeVault?.gitBranch,
               !branch.isEmpty {
                Label(branch, systemImage: "arrow.triangle.branch")
                    .font(.caption2.monospaced())
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }

            Spacer(minLength: 4)

            Button {
                guard !appState.isLocked else { return }
                Task { @MainActor in
                    await notesStore.openVault(
                        profile: profile,
                        vaultID: vaultID,
                        vaultName: vaultName,
                        hostID: hostID,
                        initialNotePath: notesStore.activeDocument?.path,
                        isOnline: isOnline
                    )
                }
            } label: {
                if notesStore.isLoadingTree {
                    ProgressView().controlSize(.mini)
                } else {
                    Image(systemName: "arrow.clockwise")
                }
            }
            .buttonStyle(.borderless)
            .disabled(appState.isLocked || notesStore.isLoadingTree)
            .help("Refresh vault tree")
            .accessibilityLabel("Refresh vault tree")

            if let onStartFlashcardStudy {
                Button {
                    onStartFlashcardStudy(MacFlashcardStudyRequest(
                        vaultID: vaultID,
                        vaultName: effectiveVaultName,
                        hostID: hostID,
                        focusPath: notesStore.activeDocument?.path
                    ))
                } label: {
                    Label("Study", systemImage: "rectangle.stack.fill")
                        .font(.caption.weight(.medium))
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(appState.isLocked)
                .help("Open Knowledge Studio Flashcard Study (⌘⇧L)")
                .accessibilityIdentifier("macNotes.toolbarStudyButton")
            }

            if let onOpenImportTriage {
                Button {
                    onOpenImportTriage(MacImportTriageRequest(
                        vaultID: vaultID,
                        vaultName: effectiveVaultName,
                        hostID: hostID
                    ))
                } label: {
                    Label("Imports", systemImage: "tray.and.arrow.down")
                        .font(.caption.weight(.medium))
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(appState.isLocked)
                .help("Open Knowledge Studio Import Triage Queue")
                .accessibilityIdentifier("macNotes.toolbarImportsButton")
            }

            Button {
                onOpenFullWebView(inkRoute)
            } label: {
                Label("Ink", systemImage: "pencil.and.scribble")
                    .font(.caption.weight(.medium))
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .disabled(appState.isLocked)
            .help("Open Ink breakout in full web view")

            Button {
                onOpenFullWebView(currentWebRoute)
            } label: {
                Label("Full Web", systemImage: "safari")
                    .font(.caption.weight(.medium))
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .disabled(appState.isLocked)
            .help("Open vault in full web editor")
            .accessibilityIdentifier("macNotes.toolbarFullWebButton")

            if isPresentedAsSheet, let onDismissSheet {
                Button("Done") {
                    if editorStore.hasUnsavedChanges {
                        showingDiscardOnDismissAlert = true
                    } else {
                        onDismissSheet()
                    }
                }
                .keyboardShortcut(.escape, modifiers: [])
                .controlSize(.small)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(Color(nsColor: .controlBackgroundColor))
    }

    // MARK: - Dirty-Draft Guard Banner (Cross-Note / Cross-Vault / Cross-Host)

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
            isLocked: appState.isLocked,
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

    // MARK: - Folder Tree & Search Rail

    private var treeSidebarPane: some View {
        VStack(spacing: 0) {
            SharedNotesSearchField(
                query: $notesStore.searchQuery,
                placeholder: "Search vault notes…",
                isSearchingOnline: notesStore.isSearchingOnline
            )
            .padding(10)

            SharedNotesBrowserActionBar(
                selectedFilter: notesStore.treeFilter,
                starredCount: notesStore.starredCount,
                pinnedCount: notesStore.pinnedCount,
                sseState: notesStore.sseState,
                isOfflineMode: notesStore.isOfflineMode,
                isMutating: notesStore.isMutatingVault,
                isLocked: appState.isLocked,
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
            .padding(.horizontal, 10)
            .padding(.bottom, 8)

            if notesStore.isOfflineMode {
                HStack(spacing: 6) {
                    Image(systemName: "wifi.slash")
                        .font(.caption2)
                        .foregroundStyle(.orange)
                    Text(
                        appState.offlineNotesCache.isEnabled
                            ? "Offline · showing cached notes"
                            : "Offline · offline cache is off"
                    )
                    .font(.caption2.weight(.medium))
                    Spacer()
                    if appState.offlineNotesCache.isEnabled, let onOpenOfflineReader {
                        Button("Offline Reader") {
                            onOpenOfflineReader()
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.mini)
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .background(Color.orange.opacity(0.12))
            }

            Divider()

            if notesStore.isLoadingTree && notesStore.treeNodes.isEmpty {
                VStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text("Loading vault tree…")
                        .font(.caption)
                        .foregroundStyle(.secondary)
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
                        message: "Right-click any note to \(notesStore.treeFilter == .starred ? "star" : "pin") it.",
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
                    isLocked: appState.isLocked,
                    hasFolderContextMenu: true,
                    hasFileContextMenu: true,
                    onToggleFolder: { folderPath in
                        withAnimation(.easeInOut(duration: 0.14)) {
                            if expandedFolderPaths.contains(folderPath) {
                                expandedFolderPaths.remove(folderPath)
                            } else {
                                expandedFolderPaths.insert(folderPath)
                            }
                        }
                        appState.notesTreePreferences.setExpandedFolderPaths(
                            expandedFolderPaths,
                            serverID: profile.id,
                            hostID: hostID,
                            vaultID: vaultID,
                            isLocked: appState.isLocked
                        )
                    },
                    onSelectFile: openFile(path:),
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
                        let route = MacNotesPolicy.resolveHandoffWebRoute(
                            vaultID: vaultID,
                            hostID: hostID,
                            notePath: node.path
                        )
                        SharedNotesContextMenus.fileMenu(
                            node: node,
                            isOfflineMode: notesStore.isOfflineMode,
                            onOpenNative: { path in openFile(path: path) },
                            onTogglePin: { path in
                                Task { @MainActor in _ = await notesStore.togglePin(profile: profile, path: path) }
                            },
                            onToggleStar: { path in
                                Task { @MainActor in _ = await notesStore.toggleStar(profile: profile, path: path) }
                            },
                            onRenameFile: { fileNode in
                                renameRequest = SharedNotesRenameRequest(fromPath: fileNode.path, isDir: false)
                            },
                            onDeleteFile: { fileNode in
                                pendingDeleteNode = fileNode
                            },
                            onOpenFullWeb: { _ in
                                onOpenFullWebView(route)
                            },
                            onOpenInNewWindow: onOpenInNewWindow == nil ? nil : { _ in
                                onOpenInNewWindow?(route)
                            }
                        )
                    }
                )
            }
        }
        .background(Color(nsColor: .controlBackgroundColor))
    }

    private func openFile(path: String) {
        guard !appState.isLocked else { return }
        if MacNotesPolicy.shouldConfirmDirtySwitch(
            isEditing: editorStore.isEditing,
            hasUnsavedChanges: editorStore.hasUnsavedChanges,
            activeVaultID: editorStore.vaultID,
            activeHostID: editorStore.hostID,
            activePath: editorStore.notePath,
            targetVaultID: vaultID,
            targetHostID: hostID,
            targetPath: path
        ) {
            pendingOpenFilePath = path
            return
        }
        if editorStore.isEditing && !editorStore.matches(vaultID: vaultID, hostID: hostID, path: path) {
            editorStore.exitEditMode()
        }
        performOpenFile(path: path)
    }

    private func performOpenFile(path: String) {
        if NativeNotesPathPolicy.prefersFullWebEditor(path) {
            let route = MacNotesPolicy.resolveHandoffWebRoute(
                vaultID: vaultID,
                hostID: hostID,
                notePath: path
            )
            onOpenFullWebView(route)
            return
        }
        expandAncestors(of: path, persist: true)
        lastObservedActiveDocPath = path
        Task { @MainActor in
            await notesStore.openNote(
                profile: profile,
                path: path,
                pushHistory: false,
                isOnline: isOnline
            )
            if appState.offlineNotesCache.isEnabled && !appState.isLocked {
                appState.offlineNotesStore.refresh(for: profile)
            }
        }
    }

    @MainActor
    private func handleVaultAppear() async {
        guard !appState.isLocked,
              AppLockPolicy.allowsNativeNotesPresentation(isLocked: appState.isLocked) else {
            clearTransientBrowserState()
            return
        }
        editorStore.handleVaultScopeChanged(vaultID: vaultID, hostID: hostID)

        let savedPrefs = appState.notesTreePreferences.load(
            serverID: profile.id,
            hostID: hostID,
            vaultID: vaultID,
            isLocked: appState.isLocked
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
        wireVaultSSECallbacks()
        if alreadyLoadedSameVault {
            if let activePath = notesStore.activeDocument?.path {
                lastObservedActiveDocPath = activePath
                onActiveNotePathChanged?(activePath)
            }
            if isOnline {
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
            initialNotePath: explicitTargetNotePath,
            isOnline: isOnline
        )
        guard !appState.isLocked else {
            clearTransientBrowserState()
            return
        }
        if isOnline {
            notesStore.startVaultEvents(profile: profile, isOnline: true)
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
                    isOnline: isOnline
                )
            }
            guard !appState.isLocked else {
                clearTransientBrowserState()
                return
            }
            if let activeDoc = notesStore.activeDocument,
               activeDoc.vaultID == vaultID,
               activeDoc.hostID == hostID {
                persistLastOpenedNote(activeDoc.path)
            }
        case .none(let clearStaleLastNote):
            if clearStaleLastNote {
                appState.notesTreePreferences.clearLastOpenedNotePath(
                    serverID: profile.id,
                    hostID: hostID,
                    vaultID: vaultID,
                    isLocked: appState.isLocked
                )
            }
        }
        if appState.offlineNotesCache.isEnabled && !appState.isLocked {
            appState.offlineNotesStore.refresh(for: profile)
        }
    }

    private func wireVaultSSECallbacks() {
        notesStore.isActiveNoteDirtyProvider = { [editorStore] vID, hID, path in
            editorStore.hasUnsavedChanges && editorStore.matches(vaultID: vID, hostID: hID, path: path)
        }
        notesStore.onCleanActiveNoteReloaded = { [editorStore] doc in
            editorStore.syncCleanExternalUpdate(document: doc)
        }
        notesStore.onRemotePathRenamed = { [editorStore, appState, profile] vID, hID, fromPath, toPath in
            guard vID == vaultID, hID == hostID else { return }
            expandedFolderPaths = NativeNotesTreePathHelper.remapFolderPathsOnRename(
                expandedFolderPaths,
                fromPath: fromPath,
                toPath: toPath
            )
            appState.notesTreePreferences.remapPathsForRename(
                fromPath: fromPath,
                toPath: toPath,
                serverID: profile.id,
                hostID: hID,
                vaultID: vID,
                isLocked: appState.isLocked
            )
            editorStore.remapOpenPathAfterRename(
                fromPath: fromPath,
                toPath: toPath,
                vaultID: vID,
                hostID: hID
            )
        }
        notesStore.onRemotePathDeleted = { [appState, profile] vID, hID, deletedPath in
            guard vID == vaultID, hID == hostID else { return }
            expandedFolderPaths = NativeNotesTreePathHelper.removeFolderPathsUnder(
                expandedFolderPaths,
                deletedPath: deletedPath
            )
            appState.notesTreePreferences.removePathsUnderDeleted(
                deletedPath,
                serverID: profile.id,
                hostID: hID,
                vaultID: vID,
                isLocked: appState.isLocked
            )
        }
        notesStore.onRemoteAnnotationsChanged = { [annotationsStore, profile, appState] vID, hID, path in
            guard !appState.isLocked else { return }
            Task { @MainActor in
                await annotationsStore.load(profile: profile, vaultID: vID, path: path, hostID: hID)
            }
        }
    }

    private func expandAncestors(of path: String, persist: Bool) {
        let ancestors = NativeNotesTreePathHelper.ancestorFolders(of: path)
        guard !ancestors.isEmpty else { return }
        let before = expandedFolderPaths
        expandedFolderPaths.formUnion(ancestors)
        if persist && expandedFolderPaths != before {
            appState.notesTreePreferences.setExpandedFolderPaths(
                expandedFolderPaths,
                serverID: profile.id,
                hostID: hostID,
                vaultID: vaultID,
                isLocked: appState.isLocked
            )
        }
    }

    private func persistLastOpenedNote(_ path: String) {
        guard !appState.isLocked else { return }
        appState.notesTreePreferences.setLastOpenedNotePath(
            path,
            serverID: profile.id,
            hostID: hostID,
            vaultID: vaultID,
            isLocked: appState.isLocked
        )
        onActiveNotePathChanged?(path)
    }

    private func setShowTreeSidebar(_ shown: Bool, persist: Bool) {
        showTreeSidebar = shown
        if !isPresentedAsSheet {
            bridgeController.notesShowsSidebar = shown
        }
        guard !appState.isLocked else { return }
        if persist {
            appState.notesTreePreferences.setShowsTreeSidebar(
                shown,
                serverID: profile.id,
                hostID: hostID,
                vaultID: vaultID,
                isLocked: appState.isLocked
            )
        }
        onShowsSidebarChanged?(shown)
    }

    private var emptyVaultState: some View {
        SharedNotesEmptyVaultView(
            isOfflineMode: notesStore.isOfflineMode,
            title: notesStore.isOfflineMode ? "No cached notes offline" : "No notes found",
            message: notesStore.statusBannerMessage ?? notesStore.errorMessage,
            onOpenFullWeb: {
                onOpenFullWebView(currentWebRoute)
            }
        )
    }
}
#endif
