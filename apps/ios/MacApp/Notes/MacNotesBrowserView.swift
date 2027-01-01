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
        VStack(spacing: 0) {
            if isPresentedAsSheet {
                vaultHeaderBar
                Divider()
            }

            if shouldShowHiddenUnsavedDraftBanner {
                hiddenUnsavedDraftBanner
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
        expandedFolderPaths.removeAll()
        lastObservedActiveDocPath = nil
        pendingOpenFilePath = nil
        showingDiscardExternalDraftAlert = false
        showingDiscardOnDismissAlert = false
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

        return HStack(spacing: 8) {
            Image(systemName: hasConflict ? "exclamationmark.triangle.fill" : "pencil.and.ellipsis.rectangle")
                .font(.caption.weight(.semibold))
                .foregroundStyle(.orange)

            Text(hasConflict ? "Conflict in \(draftSummary)" : "Unsaved draft in \(draftSummary)")
                .font(.caption.weight(.medium))
                .lineLimit(1)
                .truncationMode(.middle)

            Spacer(minLength: 4)

            if canResume, let draftPath, let draftVaultID {
                Button("Resume") {
                    guard !appState.isLocked else { return }
                    if draftVaultID == vaultID && draftHostID == hostID {
                        performOpenFile(path: draftPath)
                    } else {
                        onResumeUnsavedDraft?(draftVaultID, draftHostID, draftVaultName, draftPath)
                    }
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.mini)
                .accessibilityIdentifier("macNotes.resumeUnsavedDraftButton")
            }

            Button("Discard", role: .destructive) {
                showingDiscardExternalDraftAlert = true
            }
            .buttonStyle(.bordered)
            .controlSize(.mini)
            .accessibilityIdentifier("macNotes.discardUnsavedDraftButton")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 7)
        .background(Color.orange.opacity(0.12))
        .overlay(Divider(), alignment: .bottom)
        .accessibilityIdentifier("macNotes.hiddenUnsavedDraftBanner")
    }

    // MARK: - Folder Tree & Search Rail

    private var treeSidebarPane: some View {
        VStack(spacing: 0) {
            HStack(spacing: 6) {
                Image(systemName: "magnifyingglass")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                TextField("Search vault notes…", text: $notesStore.searchQuery)
                    .textFieldStyle(.plain)
                    .font(.subheadline)
                    .accessibilityIdentifier("macNotes.searchField")
                if notesStore.isSearchingOnline {
                    ProgressView().controlSize(.mini)
                } else if !notesStore.searchQuery.isEmpty {
                    Button {
                        notesStore.searchQuery = ""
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
            .background(Color(nsColor: .textBackgroundColor), in: RoundedRectangle(cornerRadius: 7))
            .overlay(
                RoundedRectangle(cornerRadius: 7)
                    .stroke(Color(nsColor: .separatorColor), lineWidth: 1)
            )
            .padding(10)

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
                searchResultsList
            } else if notesStore.treeNodes.isEmpty {
                emptyVaultState
            } else {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 1) {
                        ForEach(notesStore.treeNodes) { node in
                            treeNodeView(node, depth: 0)
                        }
                    }
                    .padding(.vertical, 6)
                    .padding(.horizontal, 6)
                }
            }
        }
        .background(Color(nsColor: .controlBackgroundColor))
    }

    private var searchResultsList: some View {
        let results = notesStore.mergedSearchResults
        return Group {
            if results.isEmpty {
                VStack(spacing: 6) {
                    Image(systemName: "magnifyingglass")
                        .font(.title3)
                        .foregroundStyle(.secondary)
                    Text("No notes match \"\(notesStore.searchQuery)\"")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .padding(16)
            } else {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 4) {
                        ForEach(results) { hit in
                            let isSelected = notesStore.activeDocument?.path == hit.path
                            Button {
                                openFile(path: hit.path)
                            } label: {
                                VStack(alignment: .leading, spacing: 2) {
                                    HStack(spacing: 6) {
                                        Image(systemName: fileIcon(for: hit.path))
                                            .font(.caption)
                                            .foregroundStyle(isSelected ? Color.white : Color.accentColor)
                                        Text(hit.title)
                                            .font(.subheadline.weight(.medium))
                                            .foregroundStyle(isSelected ? Color.white : Color.primary)
                                            .lineLimit(1)
                                        Spacer()
                                    }
                                    Text(hit.path)
                                        .font(.caption2.monospaced())
                                        .foregroundStyle(isSelected ? Color.white.opacity(0.85) : Color.secondary)
                                        .lineLimit(1)
                                        .truncationMode(.middle)
                                    if !hit.snippet.isEmpty && hit.snippet != NativeNotesPathPolicy.parentDir(of: hit.path) {
                                        Text(hit.snippet)
                                            .font(.caption2)
                                            .foregroundStyle(isSelected ? Color.white.opacity(0.8) : Color.secondary)
                                            .lineLimit(2)
                                    }
                                }
                                .padding(.horizontal, 8)
                                .padding(.vertical, 6)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .background(
                                    isSelected ? Color.accentColor : Color(nsColor: .textBackgroundColor),
                                    in: RoundedRectangle(cornerRadius: 6)
                                )
                            }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("macNotes.searchResult.\(hit.path)")
                        }
                    }
                    .padding(6)
                }
            }
        }
    }

    private func treeNodeView(_ node: NativeVaultTreeNode, depth: Int) -> AnyView {
        if node.isDir {
            let isExpanded = expandedFolderPaths.contains(node.path)
            return AnyView(
                VStack(alignment: .leading, spacing: 1) {
                    Button {
                        withAnimation(.easeInOut(duration: 0.14)) {
                            if isExpanded {
                                expandedFolderPaths.remove(node.path)
                            } else {
                                expandedFolderPaths.insert(node.path)
                            }
                        }
                        appState.notesTreePreferences.setExpandedFolderPaths(
                            expandedFolderPaths,
                            serverID: profile.id,
                            hostID: hostID,
                            vaultID: vaultID,
                            isLocked: appState.isLocked
                        )
                    } label: {
                        HStack(spacing: 5) {
                            Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(.secondary)
                                .frame(width: 11)
                            Image(systemName: isExpanded ? "folder.fill" : "folder")
                                .font(.caption)
                                .foregroundStyle(Color.accentColor)
                            Text(node.name)
                                .font(.subheadline.weight(.medium))
                                .lineLimit(1)
                            Spacer(minLength: 4)
                            Text("\(node.children.count)")
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(.tertiary)
                        }
                        .padding(.leading, CGFloat(depth) * 14 + 6)
                        .padding(.trailing, 6)
                        .padding(.vertical, 5)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("macNotes.folder.\(node.path)")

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
        let isDirtyHere = editorStore.hasUnsavedChanges
            && editorStore.matches(vaultID: vaultID, hostID: hostID, path: node.path)

        return AnyView(
            Button {
                openFile(path: node.path)
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: fileIcon(for: node.path))
                        .font(.caption)
                        .foregroundStyle(isSelected ? Color.white : (prefersWeb ? Color.orange : Color.accentColor))
                        .frame(width: 14)

                    if node.entry?.pinned == true {
                        Image(systemName: "pin.fill")
                            .font(.caption2)
                            .foregroundStyle(isSelected ? Color.white : Color.accentColor)
                    }

                    Text(NativeNotesPathPolicy.displayTitle(for: node.path))
                        .font(.subheadline.weight(isSelected ? .semibold : .regular))
                        .foregroundStyle(isSelected ? Color.white : Color.primary)
                        .lineLimit(1)

                    Spacer(minLength: 4)

                    if isDirtyHere {
                        Circle()
                            .fill(isSelected ? Color.white : Color.orange)
                            .frame(width: 6, height: 6)
                    } else if prefersWeb {
                        Text("Web")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(isSelected ? Color.white.opacity(0.85) : Color.secondary)
                    }
                }
                .padding(.leading, CGFloat(depth) * 14 + 20)
                .padding(.trailing, 8)
                .padding(.vertical, 5)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(
                    isSelected ? Color.accentColor : Color.clear,
                    in: RoundedRectangle(cornerRadius: 6)
                )
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .contextMenu {
                let route = MacNotesPolicy.resolveHandoffWebRoute(
                    vaultID: vaultID,
                    hostID: hostID,
                    notePath: node.path
                )
                if !prefersWeb {
                    Button {
                        openFile(path: node.path)
                    } label: {
                        Label("Open in Native Reader", systemImage: "doc.text")
                    }
                }
                Button {
                    onOpenFullWebView(route)
                } label: {
                    Label("Open in Full Web", systemImage: "safari")
                }
                if let onOpenInNewWindow {
                    Button {
                        onOpenInNewWindow(route)
                    } label: {
                        Label("Open in New Window", systemImage: "rectangle.badge.plus")
                    }
                }
            }
            .accessibilityIdentifier("macNotes.file.\(node.path)")
        )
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
            isOnline: isOnline
        )
        guard !appState.isLocked else {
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

    private func fileIcon(for path: String) -> String {
        let lower = path.lowercased()
        if lower.hasSuffix(".ink") { return "pencil.tip.crop.circle" }
        if lower.hasSuffix(".excalidraw") || lower.hasSuffix(".excalidraw.md") { return "scribble.variable" }
        if lower.hasSuffix(".pdf") { return "doc.richtext" }
        if NativeNotesPathPolicy.isImagePath(path) { return "photo" }
        return "doc.text"
    }

    private var emptyVaultState: some View {
        VStack(spacing: 8) {
            Image(systemName: notesStore.isOfflineMode ? "wifi.slash" : "folder")
                .font(.system(size: 28))
                .foregroundStyle(.secondary)
            Text(notesStore.isOfflineMode ? "No cached notes offline" : "No notes found")
                .font(.subheadline.weight(.semibold))
            if let status = notesStore.statusBannerMessage ?? notesStore.errorMessage {
                Text(status)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
            }
            Button("Open in Full Web") {
                onOpenFullWebView(currentWebRoute)
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
        }
        .padding(20)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}
#endif
