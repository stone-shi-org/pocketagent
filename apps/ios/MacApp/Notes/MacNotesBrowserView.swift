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
    @State private var showingQuickSwitcher: Bool = false
    @State private var showingGitSyncPopover: Bool = false
    @State private var showingVaultHealthSheet: Bool = false
    @State private var showingVaultSettingsSheet: Bool = false
    @State private var showingVaultChatDrawer: Bool = false
    @State private var vaultChatIncludeNoteChip: Bool = true
    @State private var vaultChatAttachedSelection: NativeNoteSelectionContext?
    @State private var vaultChatPrefillPrompt: String?
    @State private var vaultChatPrefillNonce: UInt64 = 0

    @StateObject private var tier2Store: NativeNotesTier2Store
    @StateObject private var translateStore: NativeNoteTranslateStore
    @StateObject private var vaultChatStore: NativeChatStore
    @StateObject private var vaultChatUsageStore: NativeUsageStore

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
        let cookieProvider = appState.cookieProvider
        _tier2Store = StateObject(wrappedValue: NativeNotesTier2Store(
            service: NativeNotesTier2Client(cookieProvider: cookieProvider)
        ))
        _translateStore = StateObject(wrappedValue: NativeNoteTranslateStore(
            service: NativeNotesTier2Client(cookieProvider: cookieProvider)
        ))
        _vaultChatStore = StateObject(wrappedValue: NativeChatStore(
            service: NativeChatClient(cookieProvider: cookieProvider)
        ))
        _vaultChatUsageStore = StateObject(wrappedValue: NativeUsageStore(
            service: NativeUsageClient(cookieProvider: cookieProvider)
        ))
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
                to: attachSecurityLifecycleObservers(
                    to: attachLifecycleObservers(to: browserMainContent)
                )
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
                        tier2Store: tier2Store,
                        translateStore: translateStore,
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
                            setShowTreeSidebar(true, persist: true)
                            Task { @MainActor in
                                await notesStore.jumpToTagFilter(tag, profile: profile, isOnline: isOnline)
                            }
                        },
                        onAskVaultAI: { _, promptText, _ in
                            openVaultChatWithContext(prompt: promptText, selection: nil)
                        },
                        onAskVaultAIWithContext: { promptText, selection in
                            openVaultChatWithContext(prompt: promptText, selection: selection)
                        },
                        onStartFlashcardStudy: onStartFlashcardStudy.map { handler in
                            {
                                handler(MacFlashcardStudyRequest(
                                    vaultID: vaultID,
                                    vaultName: notesStore.activeVault?.name ?? vaultName,
                                    hostID: hostID,
                                    focusPath: notesStore.activeDocument?.path
                                ))
                            }
                        },
                        onSelectBreadcrumbFolder: { folderPath in
                            notesStore.setSidebarMode(.files)
                            notesStore.clearTagFilter()
                            if !folderPath.isEmpty {
                                let ancestors = NativeNotesTreePathHelper.ancestorFolders(of: folderPath)
                                expandedFolderPaths.formUnion(ancestors)
                                expandedFolderPaths.insert(folderPath)
                                appState.notesTreePreferences.setExpandedFolderPaths(
                                    expandedFolderPaths,
                                    serverID: profile.id,
                                    hostID: hostID,
                                    vaultID: vaultID,
                                    isLocked: appState.isLocked
                                )
                            }
                            setShowTreeSidebar(true, persist: true)
                        }
                    )
                    .frame(maxWidth: .infinity, maxHeight: .infinity)

                    if showingVaultChatDrawer {
                        Divider()
                        SharedNotesVaultChatDrawer(
                            tier2Store: tier2Store,
                            vaultChatStore: vaultChatStore,
                            usageStore: vaultChatUsageStore,
                            profile: profile,
                            vaultID: vaultID,
                            vaultName: notesStore.activeVault?.name ?? vaultName,
                            hostID: hostID,
                            activeNotePath: notesStore.activeDocument?.path,
                            includeNoteChip: $vaultChatIncludeNoteChip,
                            attachedSelection: $vaultChatAttachedSelection,
                            prefillPrompt: vaultChatPrefillPrompt,
                            prefillNonce: vaultChatPrefillNonce,
                            isLocked: appState.isLocked,
                            cookieProvider: appState.cookieProvider,
                            onOpenFullWebView: onOpenFullWebView,
                            onOpenChangedNote: { changedPath in
                                if let clean = NativeNotesPathPolicy.normalizeSafeVaultPath(changedPath) {
                                    openFile(path: clean)
                                }
                            },
                            onClose: {
                                withAnimation(.easeInOut(duration: 0.16)) {
                                    showingVaultChatDrawer = false
                                }
                            }
                        )
                        .frame(width: 360)
                    }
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
                if !appState.isLocked
                    && isOnline
                    && notesStore.activeVault?.vaultID == vaultID
                    && notesStore.activeVault?.hostID == hostID {
                    notesStore.startVaultEvents(profile: profile, isOnline: true)
                }
            }
            .onReceive(NSWorkspace.shared.notificationCenter.publisher(for: NSWorkspace.willSleepNotification)) { _ in
                notesStore.stopVaultEvents()
            }
            .onReceive(NSWorkspace.shared.notificationCenter.publisher(for: NSWorkspace.didWakeNotification)) { _ in
                if !appState.isLocked
                    && isOnline
                    && notesStore.activeVault?.vaultID == vaultID
                    && notesStore.activeVault?.hostID == hostID {
                    notesStore.startVaultEvents(profile: profile, isOnline: true)
                }
            }
    }

    private func attachSecurityLifecycleObservers<Content: View>(to content: Content) -> some View {
        content
            .onChange(of: profile.id) { _, _ in
                clearTransientBrowserState()
            }
            .onChange(of: profile.urlString) { _, _ in
                clearTransientBrowserState()
            }
            .onChange(of: appState.isLocked) { _, locked in
                tier2Store.setLocked(locked)
                translateStore.setLocked(locked)
                vaultChatStore.setLocked(locked)
                vaultChatUsageStore.setLocked(locked)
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
            .sheet(isPresented: Binding(
                get: { showingQuickSwitcher && !appState.isLocked },
                set: { showingQuickSwitcher = appState.isLocked ? false : $0 }
            )) {
                SharedNotesQuickSwitcherSheet(
                    vaultName: notesStore.activeVault?.name ?? vaultName,
                    notes: notesStore.effectiveQuickSwitcherNotes,
                    recentPaths: notesStore.recentNotePaths,
                    isLoading: notesStore.isLoadingIndexNotes,
                    isLocked: appState.isLocked,
                    onSelectNote: { path in
                        openFile(path: path)
                    },
                    onDismiss: { showingQuickSwitcher = false }
                )
            }
            .sheet(isPresented: Binding(
                get: { showingVaultHealthSheet && !appState.isLocked },
                set: { showingVaultHealthSheet = appState.isLocked ? false : $0 }
            )) {
                SharedNotesVaultHealthSheet(
                    tier2Store: tier2Store,
                    profile: profile,
                    vaultID: vaultID,
                    vaultName: notesStore.activeVault?.name ?? vaultName,
                    hostID: hostID,
                    isLocked: appState.isLocked,
                    onOpenNote: { path in
                        showingVaultHealthSheet = false
                        openFile(path: path)
                    },
                    onDismiss: { showingVaultHealthSheet = false }
                )
                .frame(minWidth: 540, minHeight: 460)
            }
            .sheet(isPresented: Binding(
                get: { showingVaultSettingsSheet && !appState.isLocked },
                set: {
                    showingVaultSettingsSheet = appState.isLocked ? false : $0
                    if !$0 {
                        tier2Store.clearSettingsCache()
                    }
                }
            )) {
                SharedNotesVaultSettingsSheet(
                    tier2Store: tier2Store,
                    notesStore: notesStore,
                    profile: profile,
                    vaultID: vaultID,
                    vaultName: notesStore.activeVault?.name ?? vaultName,
                    hostID: hostID,
                    isLocked: appState.isLocked,
                    onDismiss: {
                        showingVaultSettingsSheet = false
                        tier2Store.clearSettingsCache()
                    }
                )
                .frame(minWidth: 560, minHeight: 520)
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
        tier2Store.clearAll()
        translateStore.clearAll()
        vaultChatStore.clearAll()
        vaultChatUsageStore.clearAll()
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
        showingQuickSwitcher = false
        showingGitSyncPopover = false
        showingVaultHealthSheet = false
        showingVaultSettingsSheet = false
        showingVaultChatDrawer = false
        vaultChatAttachedSelection = nil
        vaultChatPrefillPrompt = nil
        if !isPresentedAsSheet {
            bridgeController.clearNotesBrowserSurfaceActions()
        }
    }

    private func openVaultChatWithContext(prompt: String?, selection: NativeNoteSelectionContext?) {
        guard !appState.isLocked,
              AppLockPolicy.allowsNativeNotesVaultChat(isLocked: appState.isLocked) else { return }
        vaultChatIncludeNoteChip = notesStore.activeDocument != nil
        if let selection {
            vaultChatAttachedSelection = selection
        }
        if let prompt, !prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            vaultChatPrefillPrompt = prompt
            vaultChatPrefillNonce &+= 1
        }
        withAnimation(.easeInOut(duration: 0.16)) {
            showingVaultChatDrawer = true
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

            if notesStore.activeVault?.isGitRepo == true {
                SharedNotesGitSyncPill(
                    vault: notesStore.activeVault,
                    syncStatus: notesStore.syncStatus,
                    isSyncing: notesStore.isSyncingVault,
                    isOnline: isOnline && !notesStore.isOfflineMode,
                    isLocked: appState.isLocked,
                    onTapPill: {
                        showingGitSyncPopover = true
                        Task { @MainActor in
                            await notesStore.refreshSyncStatus(profile: profile, isOnline: isOnline)
                        }
                    },
                    onSyncNow: {
                        Task { @MainActor in
                            _ = await notesStore.triggerSyncNow(profile: profile, isOnline: isOnline)
                        }
                    }
                )
                .popover(
                    isPresented: Binding(
                        get: { showingGitSyncPopover && !appState.isLocked },
                        set: { showingGitSyncPopover = appState.isLocked ? false : $0 }
                    ),
                    arrowEdge: .bottom
                ) {
                    macGitSyncDetailPopover
                }
            }

            Spacer(minLength: 4)

            Button {
                openQuickSwitcher()
            } label: {
                Label("Switch", systemImage: "magnifyingglass.circle")
                    .font(.caption.weight(.medium))
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .disabled(appState.isLocked)
            .help("Open Vault Quick Switcher (⌘O)")
            .accessibilityIdentifier("macNotes.toolbarQuickSwitcherButton")

            Button {
                openTodayDailyNoteFromUI()
            } label: {
                if notesStore.isOpeningDailyNote {
                    ProgressView().controlSize(.mini)
                } else {
                    Label("Today", systemImage: "calendar")
                        .font(.caption.weight(.medium))
                }
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .disabled(appState.isLocked || notesStore.isOpeningDailyNote || notesStore.isOfflineMode)
            .help("Open or create Today's Daily Note (⌘J)")
            .accessibilityIdentifier("macNotes.toolbarDailyNoteButton")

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
                withAnimation(.easeInOut(duration: 0.16)) {
                    showingVaultChatDrawer.toggle()
                }
            } label: {
                Label("Vault AI", systemImage: showingVaultChatDrawer ? "bubble.left.and.text.bubble.right.fill" : "bubble.left.and.text.bubble.right")
                    .font(.caption.weight(.medium))
            }
            .buttonStyle(.bordered)
            .tint(showingVaultChatDrawer ? .accentColor : nil)
            .controlSize(.small)
            .disabled(appState.isLocked || notesStore.isOfflineMode)
            .help("Toggle Vault AI Chat side-panel")
            .accessibilityIdentifier("macNotes.toolbarVaultChatButton")

            Button {
                showingVaultHealthSheet = true
            } label: {
                Label("Health", systemImage: "heart.text.square")
                    .font(.caption.weight(.medium))
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .disabled(appState.isLocked || notesStore.isOfflineMode)
            .help("Vault Health diagnostics")
            .accessibilityIdentifier("macNotes.toolbarVaultHealthButton")

            Button {
                showingVaultSettingsSheet = true
            } label: {
                Image(systemName: "gearshape")
            }
            .buttonStyle(.borderless)
            .disabled(appState.isLocked || notesStore.isOfflineMode)
            .help("Vault Settings")
            .accessibilityLabel("Vault Settings")
            .accessibilityIdentifier("macNotes.toolbarVaultSettingsButton")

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
            // Segmented Files | Tags switcher + Today Daily Note (⌘J) + Quick Switcher (⌘O)
            HStack(spacing: 6) {
                SharedNotesSidebarModePicker(
                    selection: Binding(
                        get: { notesStore.sidebarMode },
                        set: { next in
                            notesStore.setSidebarMode(next)
                            if next == .tags && notesStore.vaultTags.isEmpty {
                                Task { @MainActor in
                                    await notesStore.loadVaultTags(profile: profile, isOnline: isOnline)
                                }
                            }
                        }
                    ),
                    tagCount: notesStore.vaultTags.count,
                    isLocked: appState.isLocked
                )

                Button {
                    openTodayDailyNoteFromUI()
                } label: {
                    if notesStore.isOpeningDailyNote {
                        ProgressView().controlSize(.mini)
                    } else {
                        Image(systemName: "calendar")
                            .font(.caption.weight(.semibold))
                    }
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .keyboardShortcut("j", modifiers: [.command])
                .disabled(appState.isLocked || notesStore.isOpeningDailyNote || notesStore.isOfflineMode)
                .help("Open or create Today's Daily Note (⌘J)")
                .accessibilityLabel("Today's Daily Note")
                .accessibilityIdentifier("macNotes.sidebarDailyNoteButton")

                Button {
                    openQuickSwitcher()
                } label: {
                    Image(systemName: "sparkle.magnifyingglass")
                        .font(.caption.weight(.semibold))
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .keyboardShortcut("o", modifiers: [.command])
                .disabled(appState.isLocked)
                .help("Vault Quick Switcher (⌘O)")
                .accessibilityLabel("Vault Quick Switcher")
                .accessibilityIdentifier("macNotes.sidebarQuickSwitcherButton")
            }
            .padding(.horizontal, 10)
            .padding(.top, 10)
            .padding(.bottom, 6)

            // Vault AI Chat, Vault Health & Vault Settings quick row (always accessible in embedded shell too)
            HStack(spacing: 6) {
                Button {
                    withAnimation(.easeInOut(duration: 0.16)) {
                        showingVaultChatDrawer.toggle()
                    }
                } label: {
                    Label("Vault AI", systemImage: showingVaultChatDrawer ? "bubble.left.and.text.bubble.right.fill" : "bubble.left.and.text.bubble.right")
                        .font(.caption2.weight(.semibold))
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.bordered)
                .tint(showingVaultChatDrawer ? .accentColor : nil)
                .controlSize(.small)
                .disabled(appState.isLocked || notesStore.isOfflineMode)
                .help("Toggle Vault AI Chat side-panel")
                .accessibilityIdentifier("macNotes.sidebarVaultChatButton")

                Button {
                    showingVaultHealthSheet = true
                } label: {
                    Image(systemName: "heart.text.square")
                        .font(.caption.weight(.semibold))
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(appState.isLocked || notesStore.isOfflineMode)
                .help("Vault Health diagnostics")
                .accessibilityLabel("Vault Health")
                .accessibilityIdentifier("macNotes.sidebarVaultHealthButton")

                Button {
                    showingVaultSettingsSheet = true
                } label: {
                    Image(systemName: "gearshape")
                        .font(.caption.weight(.semibold))
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(appState.isLocked || notesStore.isOfflineMode)
                .help("Vault Settings")
                .accessibilityLabel("Vault Settings")
                .accessibilityIdentifier("macNotes.sidebarVaultSettingsButton")
            }
            .padding(.horizontal, 10)
            .padding(.bottom, 6)

            if !isPresentedAsSheet && notesStore.activeVault?.isGitRepo == true {
                SharedNotesGitSyncPill(
                    vault: notesStore.activeVault,
                    syncStatus: notesStore.syncStatus,
                    isSyncing: notesStore.isSyncingVault,
                    isOnline: isOnline && !notesStore.isOfflineMode,
                    isLocked: appState.isLocked,
                    onTapPill: {
                        showingGitSyncPopover = true
                        Task { @MainActor in
                            await notesStore.refreshSyncStatus(profile: profile, isOnline: isOnline)
                        }
                    },
                    onSyncNow: {
                        Task { @MainActor in
                            _ = await notesStore.triggerSyncNow(profile: profile, isOnline: isOnline)
                        }
                    }
                )
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 10)
                .padding(.bottom, 6)
                .popover(
                    isPresented: Binding(
                        get: { showingGitSyncPopover && !appState.isLocked },
                        set: { showingGitSyncPopover = appState.isLocked ? false : $0 }
                    ),
                    arrowEdge: .bottom
                ) {
                    macGitSyncDetailPopover
                }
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
                    isLocked: appState.isLocked,
                    onToggleSortMode: {
                        notesStore.setTagSortMode(notesStore.tagSortMode == .count ? .name : .count)
                    },
                    onSelectTag: { tag in
                        Task { @MainActor in
                            await notesStore.selectTagFilter(tag, profile: profile, isOnline: isOnline)
                        }
                    },
                    onClearTag: {
                        notesStore.clearTagFilter()
                    },
                    onOpenNotePath: openFile(path:)
                )
            } else {
            SharedNotesSearchField(
                query: $notesStore.searchQuery,
                placeholder: "Search vault notes…",
                isSearchingOnline: notesStore.isSearchingOnline
            )
            .padding(.horizontal, 10)
            .padding(.bottom, 8)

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
        }
        .background(Color(nsColor: .controlBackgroundColor))
    }

    private var macGitSyncDetailPopover: some View {
        SharedNotesGitSyncDetailSheet(
            vault: notesStore.activeVault,
            syncStatus: notesStore.syncStatus,
            conflicts: notesStore.syncConflicts,
            isSyncing: notesStore.isSyncingVault,
            isUpdatingPause: notesStore.isUpdatingSyncPause,
            isLoadingStatus: notesStore.isLoadingSyncStatus,
            actionError: notesStore.syncActionError,
            isOnline: isOnline && !notesStore.isOfflineMode,
            isLocked: appState.isLocked,
            onSyncNow: {
                Task { @MainActor in
                    _ = await notesStore.triggerSyncNow(profile: profile, isOnline: isOnline)
                }
            },
            onTogglePause: {
                Task { @MainActor in
                    _ = await notesStore.toggleSyncPaused(profile: profile, isOnline: isOnline)
                }
            },
            onRefreshStatus: {
                Task { @MainActor in
                    await notesStore.refreshSyncStatus(profile: profile, isOnline: isOnline)
                }
            },
            onOpenFullWebConflicts: {
                let vaultRoute = MacNotesPolicy.resolveHandoffWebRoute(
                    vaultID: vaultID,
                    hostID: hostID,
                    notePath: nil
                )
                onOpenFullWebView(vaultRoute)
            },
            onDismiss: { showingGitSyncPopover = false }
        )
    }

    private func openQuickSwitcher() {
        guard !appState.isLocked else { return }
        showingQuickSwitcher = true
        Task { @MainActor in
            await notesStore.loadVaultIndexNotes(profile: profile, isOnline: isOnline)
        }
    }

    private func openTodayDailyNoteFromUI() {
        guard !appState.isLocked else { return }
        Task { @MainActor in
            if let opened = await notesStore.openTodayDailyNote(
                profile: profile,
                isOnline: isOnline,
                treePreferences: appState.notesTreePreferences
            ) {
                expandAncestors(of: opened.path, persist: true)
                lastObservedActiveDocPath = opened.path
            }
        }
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
                pushHistory: true,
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
            initialNotePath: pendingDaily ? nil : explicitTargetNotePath,
            isOnline: isOnline
        )
        guard !appState.isLocked else {
            clearTransientBrowserState()
            return
        }
        if isOnline {
            notesStore.startVaultEvents(profile: profile, isOnline: true)
        }
        if notesStore.activeVault?.isGitRepo == true && isOnline {
            Task { @MainActor in
                await notesStore.refreshSyncStatus(profile: profile, isOnline: true)
            }
        }
        if pendingDaily {
            if let opened = await notesStore.openTodayDailyNote(
                profile: profile,
                isOnline: isOnline,
                treePreferences: appState.notesTreePreferences
            ) {
                expandAncestors(of: opened.path, persist: true)
                lastObservedActiveDocPath = opened.path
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
