#if os(macOS)
import AppKit
import Foundation
import PocketAgentCore
import SwiftUI

// MARK: - Shared Native macOS Markdown Renderer

/// Thin macOS wrapper around `SharedNoteMarkdownView` (`PA-456`), preserving
/// backward-compatible call sites in `MacNoteReaderView`, `MacNoteEditorView`,
/// `MacFlashcardStudyView`, and `MacOfflineReaderView`.
public struct MacNoteMarkdownView: View {
    public let markdown: String
    public let inFlightCheckboxLines: Set<Int>
    public let isInteractiveCheckboxesEnabled: Bool
    public let isLocked: Bool
    public let highlightedLine: Int?
    public let highlightedHeadingID: String?
    public let findQuery: String
    public let activeFindMatch: NativeNoteReadFindMatch?
    public let richContext: SharedNoteRichContext?
    public let annotations: [NativeNoteAnnotation]
    public let onToggleCheckbox: ((Int) -> Void)?
    public let onTapWikilink: ((String) -> Void)?
    public let onTapTag: ((String) -> Void)?
    public let onCopyRichSource: ((String, String) -> Void)?
    public let onTapAnnotation: ((NativeNoteAnnotation) -> Void)?
    public let onTranslateText: ((String) -> Void)?
    public let onAskVaultAIText: ((String) -> Void)?

    public init(
        markdown: String,
        inFlightCheckboxLines: Set<Int> = [],
        isInteractiveCheckboxesEnabled: Bool = true,
        isLocked: Bool = false,
        highlightedLine: Int? = nil,
        highlightedHeadingID: String? = nil,
        findQuery: String = "",
        activeFindMatch: NativeNoteReadFindMatch? = nil,
        richContext: SharedNoteRichContext? = nil,
        annotations: [NativeNoteAnnotation] = [],
        onToggleCheckbox: ((Int) -> Void)? = nil,
        onTapWikilink: ((String) -> Void)? = nil,
        onTapTag: ((String) -> Void)? = nil,
        onCopyRichSource: ((String, String) -> Void)? = nil,
        onTapAnnotation: ((NativeNoteAnnotation) -> Void)? = nil,
        onTranslateText: ((String) -> Void)? = nil,
        onAskVaultAIText: ((String) -> Void)? = nil
    ) {
        self.markdown = markdown
        self.inFlightCheckboxLines = inFlightCheckboxLines
        self.isInteractiveCheckboxesEnabled = isInteractiveCheckboxesEnabled
        self.isLocked = isLocked
        self.highlightedLine = highlightedLine
        self.highlightedHeadingID = highlightedHeadingID
        self.findQuery = findQuery
        self.activeFindMatch = activeFindMatch
        self.richContext = richContext
        self.annotations = annotations
        self.onToggleCheckbox = onToggleCheckbox
        self.onTapWikilink = onTapWikilink
        self.onTapTag = onTapTag
        self.onCopyRichSource = onCopyRichSource
        self.onTapAnnotation = onTapAnnotation
        self.onTranslateText = onTranslateText
        self.onAskVaultAIText = onAskVaultAIText
    }

    public var body: some View {
        SharedNoteMarkdownView(
            markdown: markdown,
            inFlightCheckboxLines: inFlightCheckboxLines,
            isInteractiveCheckboxesEnabled: isInteractiveCheckboxesEnabled,
            isLocked: isLocked,
            highlightedLine: highlightedLine,
            highlightedHeadingID: highlightedHeadingID,
            findQuery: findQuery,
            activeFindMatch: activeFindMatch,
            richContext: richContext,
            annotations: annotations,
            onToggleCheckbox: onToggleCheckbox,
            onTapWikilink: onTapWikilink,
            onTapTag: onTapTag,
            onTapAnnotation: onTapAnnotation,
            onTranslateText: onTranslateText,
            onAskVaultAIText: onAskVaultAIText,
            onCopyRichSource: onCopyRichSource
        )
    }
}

// MARK: - Full Native macOS Note Reader View

/// Native macOS Markdown note reader (`PA-422`, mirrors iOS `PA-396` `NativeNoteReaderView`).
///
/// Combines `MacNoteMarkdownView`, inline `MacNoteEditorView` toggle (`⌘E`), collapsible
/// `MacNoteAnnotationsPanel` (`⌘⇧A`), live `- [ ]` checkbox toggling with `baseVersion`
/// 409 conflict reload, Obsidian wikilink resolution + history back (`⌘[`), Quick Append
/// bar (text, on-device dictation, voice memo, plus 1-click Quick Capture panel), and
/// 1-click Full Web / Ink / Excalidraw handoff.
public struct MacNoteReaderView: View {
    @ObservedObject var appState: MacAppState
    @ObservedObject var notesStore: NativeNotesBrowserStore
    @ObservedObject var editorStore: NativeNoteEditorStore
    @ObservedObject var annotationsStore: NativeAnnotationsStore
    @ObservedObject var tier2Store: NativeNotesTier2Store
    @ObservedObject var translateStore: NativeNoteTranslateStore
    @ObservedObject var bridgeController: MacShellWindowBridgeController
    @ObservedObject private var summaryManager = MacOnDeviceSummaryManager.shared
    @StateObject private var dictation = MacSpeechDictationController()
    @StateObject private var voiceRecorder: MacVoiceMemoRecorder

    public let profile: ServerProfile
    public let isOnline: Bool
    public let isEmbeddedInShell: Bool
    public let initialScrollState: MacTabScrollState?
    public let onScrollStateChanged: ((MacTabScrollState) -> Void)?
    public let onOpenFullEditor: (String) -> Void
    public let onOpenInNewWindow: ((String) -> Void)?
    public let onShareRouteQR: ((RouteHandoffQRPayload, String, HostColorBadgeInfo?) -> Void)?
    public let onTapTag: ((String) -> Void)?
    public let onAskVaultAI: ((String, String, String?) -> Void)?
    public let onAskVaultAIWithContext: ((String?, NativeNoteSelectionContext?) -> Void)?
    public let onStartFlashcardStudy: (() -> Void)?
    public let onSelectBreadcrumbFolder: ((String) -> Void)?

    @State private var showAnnotationsPanel: Bool = false
    @State private var showBacklinksPanel: Bool = false
    @State private var showOutlinePanel: Bool = false
    @State private var activeOutlineHeadingID: String?
    @State private var highlightedOutlineHeadingID: String?
    @State private var outlineJumpNonce: UInt64 = 0
    @State private var showFindBar: Bool = false
    @State private var findQuery: String = ""
    @State private var activeFindMatchIndex: Int = -1
    @State private var findScrollNonce: UInt64 = 0
    @State private var richCopyToast: String?
    @State private var dictationBaseText: String = ""
    @State private var pendingQuickEditDocument: NativeNoteDocument?
    @State private var showOnDeviceSummary: Bool = false
    @State private var inspectingAnnotation: NativeNoteAnnotation?
    @State private var showTranslateSheet: Bool = false
    @State private var translateInitialText: String = ""
    @State private var translateInitialContext: NativeNoteTranslateContext?
    @State private var showVersionHistorySheet: Bool = false

    public init(
        appState: MacAppState,
        notesStore: NativeNotesBrowserStore,
        editorStore: NativeNoteEditorStore,
        annotationsStore: NativeAnnotationsStore,
        tier2Store: NativeNotesTier2Store,
        translateStore: NativeNoteTranslateStore,
        bridgeController: MacShellWindowBridgeController,
        profile: ServerProfile,
        isOnline: Bool,
        isEmbeddedInShell: Bool = false,
        initialScrollState: MacTabScrollState? = nil,
        onScrollStateChanged: ((MacTabScrollState) -> Void)? = nil,
        onOpenFullEditor: @escaping (String) -> Void,
        onOpenInNewWindow: ((String) -> Void)? = nil,
        onShareRouteQR: ((RouteHandoffQRPayload, String, HostColorBadgeInfo?) -> Void)? = nil,
        onTapTag: ((String) -> Void)? = nil,
        onAskVaultAI: ((String, String, String?) -> Void)? = nil,
        onAskVaultAIWithContext: ((String?, NativeNoteSelectionContext?) -> Void)? = nil,
        onStartFlashcardStudy: (() -> Void)? = nil,
        onSelectBreadcrumbFolder: ((String) -> Void)? = nil
    ) {
        self.appState = appState
        self.notesStore = notesStore
        self.editorStore = editorStore
        self.annotationsStore = annotationsStore
        self.tier2Store = tier2Store
        self.translateStore = translateStore
        self.bridgeController = bridgeController
        self._voiceRecorder = StateObject(
            wrappedValue: MacVoiceMemoRecorder(stagingStore: appState.voiceMemoStagingStore)
        )
        self.profile = profile
        self.isOnline = isOnline
        self.isEmbeddedInShell = isEmbeddedInShell
        self.initialScrollState = initialScrollState
        self.onScrollStateChanged = onScrollStateChanged
        self.onOpenFullEditor = onOpenFullEditor
        self.onOpenInNewWindow = onOpenInNewWindow
        self.onShareRouteQR = onShareRouteQR
        self.onTapTag = onTapTag
        self.onAskVaultAI = onAskVaultAI
        self.onAskVaultAIWithContext = onAskVaultAIWithContext
        self.onStartFlashcardStudy = onStartFlashcardStudy
        self.onSelectBreadcrumbFolder = onSelectBreadcrumbFolder
    }

    private var resolvedColorBadge: HostColorBadgeInfo? {
        HostColorTagResolver.resolveBadge(
            for: profile,
            hostID: notesStore.activeVault?.hostID
        )
    }

    // Split so the Swift type checker can solve each modifier chain; application order is unchanged.
    private var readerStateObservers: some View {
        VStack(spacing: 0) {
            if let doc = notesStore.activeDocument, !appState.isLocked {
                if editorStore.matches(document: doc) {
                    MacNoteEditorView(
                        appState: appState,
                        editorStore: editorStore,
                        notesStore: notesStore,
                        profile: profile,
                        onSaved: { snapshot in
                            notesStore.applyQuickEditorSave(
                                vaultID: snapshot.vaultID,
                                hostID: snapshot.hostID,
                                path: snapshot.path,
                                content: snapshot.content,
                                version: snapshot.version,
                                size: snapshot.size,
                                mtimeMs: snapshot.mtimeMs,
                                profile: profile
                            )
                        },
                        onExitEditMode: {},
                        onOpenFullWebEditor: {
                            onOpenFullEditor(doc.fullWebHashRoute)
                        },
                        onOpenWikilinkFromPreview: { rawInner in
                            followWikilink(rawInner, from: doc)
                        },
                        onRequestTranslate: { selectedText, ctx in
                            openTranslateSheet(text: selectedText, context: ctx, for: doc)
                        },
                        onRequestVersionHistory: {
                            guard !appState.isLocked, !doc.isOfflineFallback else { return }
                            showVersionHistorySheet = true
                        }
                    )
                } else {
                    readerContent(for: doc)
                }
            } else if notesStore.isLoadingNote {
                VStack(spacing: 10) {
                    ProgressView()
                    Text("Opening note…")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(Color(nsColor: .textBackgroundColor))
            } else {
                emptyReaderState
            }
        }
        .accessibilityIdentifier("macNotes.readerView")
        .task(id: "\(profile.id.uuidString):\(notesStore.activeDocument?.id ?? ""):\(notesStore.activeDocument?.version ?? ""):\(isOnline)") {
            guard !appState.isLocked,
                  let doc = notesStore.activeDocument else {
                annotationsStore.clearAll()
                return
            }
            if doc.isOfflineFallback {
                annotationsStore.clearAll()
                await notesStore.loadEmbeddedNotes(for: doc, profile: profile, isOnline: false)
                return
            }
            async let annTask: Void = annotationsStore.load(
                profile: profile,
                vaultID: doc.vaultID,
                path: doc.path,
                hostID: doc.hostID
            )
            async let blTask: Void = notesStore.loadBacklinksAndLinks(
                profile: profile,
                notePath: doc.path,
                isOnline: isOnline
            )
            async let embedTask: Void = notesStore.loadEmbeddedNotes(
                for: doc,
                profile: profile,
                isOnline: isOnline
            )
            async let lessonTask: Void = tier2Store.loadLessonContext(
                profile: profile,
                vaultID: doc.vaultID,
                hostID: doc.hostID,
                notePath: doc.path
            )
            _ = await (annTask, blTask, embedTask, lessonTask)
        }
        .onAppear {
            dictation.onTranscriptUpdate = { recognized in
                guard !appState.isLocked else { return }
                notesStore.quickAppendDraft = OnDeviceSpeechPolicy.mergeDictatedText(
                    base: dictationBaseText,
                    dictated: recognized
                )
            }
            syncReaderToolbarActionsIfEmbedded()
        }
        .onChange(of: notesStore.activeDocument?.id) { _, _ in
            syncReaderToolbarActionsIfEmbedded()
        }
        .onChange(of: notesStore.canNavigateBack) { _, _ in
            syncReaderToolbarActionsIfEmbedded()
        }
        .onChange(of: annotationsStore.annotations.count) { _, _ in
            syncReaderToolbarActionsIfEmbedded()
        }
        .onChange(of: showAnnotationsPanel) { _, _ in
            syncReaderToolbarActionsIfEmbedded()
        }
        .onChange(of: editorStore.isEditing) { _, _ in
            syncReaderToolbarActionsIfEmbedded()
        }
        .onChange(of: summaryManager.isEnabled) { _, _ in
            syncReaderToolbarActionsIfEmbedded()
        }
    }

    public var body: some View {
        readerStateObservers
        .sheet(isPresented: $showOnDeviceSummary, onDismiss: {
            summaryManager.clearAll()
        }) {
            MacOnDeviceSummarySheet(appState: appState, manager: summaryManager) {
                showOnDeviceSummary = false
                summaryManager.clearAll()
            }
        }
        .sheet(item: Binding(
            get: { appState.isLocked ? nil : inspectingAnnotation },
            set: { inspectingAnnotation = appState.isLocked ? nil : $0 }
        )) { ann in
            if let doc = notesStore.activeDocument {
                SharedNotesAnnotationInspectSheet(
                    annotationsStore: annotationsStore,
                    annotation: ann,
                    document: doc,
                    profile: profile,
                    isLocked: appState.isLocked,
                    onAskVaultAI: { promptText in
                        inspectingAnnotation = nil
                        if let onAskVaultAIWithContext {
                            let sel = NativeNoteSelectionContext(
                                notePath: doc.path,
                                text: ann.quote.exact
                            )
                            onAskVaultAIWithContext(promptText, sel)
                        } else {
                            onAskVaultAI?(doc.vaultID, promptText, doc.hostID)
                        }
                    },
                    onTranslateQuote: { quote in
                        inspectingAnnotation = nil
                        let ctx = NativeNoteTranslateParser.extractMarkdownSurroundingContext(
                            markdown: doc.content,
                            selectedText: quote,
                            articleTitle: doc.title
                        )
                        openTranslateSheet(text: quote, context: ctx, for: doc)
                    },
                    onDismiss: { inspectingAnnotation = nil }
                )
                .frame(minWidth: 440, minHeight: 360)
            }
        }
        .sheet(isPresented: Binding(
            get: { showTranslateSheet && !appState.isLocked },
            set: {
                showTranslateSheet = appState.isLocked ? false : $0
                if !$0 {
                    translateStore.clearAll()
                }
            }
        )) {
            SharedNotesTranslateSheet(
                translateStore: translateStore,
                annotationsStore: annotationsStore,
                profile: profile,
                document: notesStore.activeDocument,
                initialText: translateInitialText,
                initialContext: translateInitialContext,
                isLocked: appState.isLocked,
                isOnline: isOnline,
                onDismiss: {
                    showTranslateSheet = false
                    translateStore.clearAll()
                }
            )
            .frame(minWidth: 500, minHeight: 420)
        }
        .sheet(isPresented: Binding(
            get: { showVersionHistorySheet && !appState.isLocked },
            set: {
                showVersionHistorySheet = appState.isLocked ? false : $0
                if !$0 {
                    tier2Store.clearVersionHistoryState()
                }
            }
        )) {
            if let doc = notesStore.activeDocument {
                SharedNotesVersionHistorySheet(
                    tier2Store: tier2Store,
                    profile: profile,
                    vaultID: doc.vaultID,
                    vaultName: doc.vaultName ?? notesStore.activeVault?.name ?? doc.vaultID,
                    hostID: doc.hostID,
                    notePath: doc.path,
                    isLocked: appState.isLocked,
                    hasUnsavedLocalDraft: editorStore.matches(document: doc) && editorStore.hasUnsavedChanges,
                    nativeDiffViewerBuilder: { compare, onCloseDiff in
                        AnyView(
                            MacVersionDiffHostView(
                                appState: appState,
                                compare: compare,
                                vaultID: doc.vaultID,
                                vaultName: doc.vaultName ?? notesStore.activeVault?.name ?? doc.vaultID,
                                hostID: doc.hostID,
                                profile: profile,
                                onDismiss: onCloseDiff
                            )
                        )
                    },
                    onVersionRestored: { confirmedDiscardDraft in
                        Task { @MainActor in
                            await notesStore.openNote(
                                profile: profile,
                                path: doc.path,
                                pushHistory: false,
                                isOnline: isOnline
                            )
                            if let refreshed = notesStore.activeDocument,
                               editorStore.matches(document: refreshed) {
                                if !editorStore.hasUnsavedChanges || confirmedDiscardDraft {
                                    editorStore.applyRemoteReload(document: refreshed)
                                }
                            }
                        }
                    },
                    onDismiss: {
                        showVersionHistorySheet = false
                        tier2Store.clearVersionHistoryState()
                    }
                )
                .frame(minWidth: 560, minHeight: 460)
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: .pocketAgentMacGoBackActiveWindow)) { _ in
            guard bridgeController.isKeyWindow,
                  !appState.isLocked,
                  notesStore.activeDocument != nil,
                  !editorStore.isEditing,
                  notesStore.canNavigateBack else { return }
            Task { @MainActor in
                await notesStore.navigateBack(profile: profile, isOnline: isOnline)
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: .pocketAgentMacGoForwardActiveWindow)) { _ in
            guard bridgeController.isKeyWindow,
                  !appState.isLocked,
                  notesStore.activeDocument != nil,
                  !editorStore.isEditing,
                  notesStore.canNavigateForward else { return }
            Task { @MainActor in
                await notesStore.navigateForward(profile: profile, isOnline: isOnline)
            }
        }
        .onChange(of: appState.isLocked) { _, locked in
            if locked { clearTransientReaderState() }
        }
        .onChange(of: appState.memoryWipeSequence) { _, _ in
            clearTransientReaderState()
        }
        .onChange(of: appState.authLogoutSequence) { _, _ in
            clearTransientReaderState()
        }
        .onDisappear {
            dictation.cancel()
            voiceRecorder.discardRecording()
            dictationBaseText = ""
            if isEmbeddedInShell {
                bridgeController.clearNoteReaderSurfaceActions()
            }
        }
        .alert(
            "On-Device Dictation Unavailable",
            isPresented: Binding(
                get: { dictation.cloudDisclosureMessage != nil && !appState.isLocked },
                set: { if !$0 { dictation.cloudDisclosureMessage = nil } }
            )
        ) {
            Button("Use Cloud Dictation") {
                dictation.cloudDisclosureMessage = nil
                Task { @MainActor in
                    await dictation.start(allowCloudFallback: true)
                }
            }
            Button("Cancel", role: .cancel) {
                dictation.cloudDisclosureMessage = nil
            }
        } message: {
            Text(dictation.cloudDisclosureMessage ?? "On-device speech recognition is unavailable.")
        }
        .alert(
            "Discard Unsaved Edits?",
            isPresented: Binding(
                get: { pendingQuickEditDocument != nil && !appState.isLocked },
                set: { if !$0 { pendingQuickEditDocument = nil } }
            )
        ) {
            Button("Discard & Quick Edit", role: .destructive) {
                if let targetDoc = pendingQuickEditDocument {
                    pendingQuickEditDocument = nil
                    _ = editorStore.beginEditing(document: targetDoc, discardExistingDirtyDraft: true)
                }
            }
            Button("Cancel", role: .cancel) {
                pendingQuickEditDocument = nil
            }
        } message: {
            let existing = editorStore.unsavedDraftSummary
                ?? editorStore.notePath.map(NativeNotesPathPolicy.displayTitle(for:))
                ?? "another note"
            Text("You have unsaved edits in \"\(existing)\". Discard them to quick-edit this note?")
        }
    }

    private func syncReaderToolbarActionsIfEmbedded() {
        guard isEmbeddedInShell else { return }
        guard let doc = notesStore.activeDocument, !appState.isLocked else {
            bridgeController.clearNoteReaderSurfaceActions()
            return
        }
        let canEdit = MacNotesPolicy.canOpenQuickEdit(
            document: doc,
            isLocked: appState.isLocked,
            isAuthenticated: appState.isAuthenticated
        )
        let canSummarize = summaryManager.shouldShowAction(isLocked: appState.isLocked)
            && doc.content.trimmingCharacters(in: .whitespacesAndNewlines).count >= OnDeviceSummaryConfig.minInputChars

        bridgeController.notesCanQuickEdit = canEdit && !editorStore.matches(document: doc)
        bridgeController.notesCanNavigateBack = notesStore.canNavigateBack
        bridgeController.notesAnnotationCount = annotationsStore.annotations.count
        bridgeController.notesShowsAnnotations = showAnnotationsPanel
        bridgeController.notesCanSummarize = canSummarize

        bridgeController.notesQuickEditHandler = { [self] in
            guard !appState.isLocked, let activeDoc = notesStore.activeDocument else { return }
            if editorStore.isEditing && !editorStore.matches(document: activeDoc) && editorStore.hasUnsavedChanges {
                pendingQuickEditDocument = activeDoc
            } else {
                _ = editorStore.beginEditing(document: activeDoc)
            }
        }
        bridgeController.notesToggleAnnotationsHandler = { [self] in
            guard !appState.isLocked else { return }
            showAnnotationsPanel.toggle()
        }
        bridgeController.notesNavigateBackHandler = { [self] in
            guard !appState.isLocked, notesStore.canNavigateBack else { return }
            let online = appState.networkObserver.isOnline
            Task { @MainActor in
                await notesStore.navigateBack(profile: profile, isOnline: online)
            }
        }
        bridgeController.notesReloadNoteHandler = { [self] in
            guard !appState.isLocked, let activeDoc = notesStore.activeDocument, !activeDoc.isOfflineFallback else { return }
            let online = appState.networkObserver.isOnline
            Task { @MainActor in
                await notesStore.openNote(
                    profile: profile,
                    path: activeDoc.path,
                    pushHistory: false,
                    isOnline: online
                )
            }
        }
        bridgeController.notesSummarizeNoteHandler = { [self] in
            guard !appState.isLocked,
                  let activeDoc = notesStore.activeDocument,
                  AppLockPolicy.allowsOnDeviceSummary(isLocked: appState.isLocked) else { return }
            if summaryManager.summarize(
                rawText: activeDoc.content,
                kind: .voiceNote,
                sourceTitle: activeDoc.title,
                isLocked: appState.isLocked
            ) {
                showOnDeviceSummary = true
            }
        }
    }

    private func clearTransientReaderState() {
        dictation.cancel()
        voiceRecorder.discardRecording()
        dictationBaseText = ""
        pendingQuickEditDocument = nil
        showAnnotationsPanel = false
        showBacklinksPanel = false
        showOutlinePanel = false
        activeOutlineHeadingID = nil
        highlightedOutlineHeadingID = nil
        showFindBar = false
        findQuery = ""
        activeFindMatchIndex = -1
        richCopyToast = nil
        showOnDeviceSummary = false
        inspectingAnnotation = nil
        showTranslateSheet = false
        translateInitialText = ""
        translateInitialContext = nil
        showVersionHistorySheet = false
        summaryManager.clearAll()
        if isEmbeddedInShell {
            bridgeController.clearNoteReaderSurfaceActions()
        }
    }

    // MARK: - Reader Layout

    private func readerContent(for doc: NativeNoteDocument) -> some View {
        let canEdit = MacNotesPolicy.canOpenQuickEdit(
            document: doc,
            isLocked: appState.isLocked,
            isAuthenticated: appState.isAuthenticated
        )
        let parsedRich = NativeNoteRichDocumentParser.parse(doc.content)
        let outlineHeadings = NativeNoteOutlineExtractor.extract(
            from: doc.content,
            richDocument: parsedRich
        )
        let readFindMatches = showFindBar
            ? NativeNoteFindEngine.findReadModeMatches(in: parsedRich, query: findQuery)
            : []
        let clampedFindIdx = (activeFindMatchIndex >= 0 && activeFindMatchIndex < readFindMatches.count)
            ? activeFindMatchIndex
            : (readFindMatches.isEmpty ? -1 : 0)
        let activeReadMatch = clampedFindIdx >= 0 ? readFindMatches[clampedFindIdx] : nil

        return VStack(spacing: 0) {
            if !isEmbeddedInShell {
                documentHeaderBar(doc, outlineCount: outlineHeadings.count)
                Divider()
            }

            if showFindBar {
                SharedNotesFindBar(
                    query: $findQuery,
                    matchCount: readFindMatches.count,
                    activeMatchIndex: clampedFindIdx,
                    isLocked: appState.isLocked,
                    onNext: {
                        activeFindMatchIndex = NativeNoteFindEngine.stepIndex(
                            current: clampedFindIdx,
                            matchCount: readFindMatches.count,
                            delta: 1
                        )
                        findScrollNonce &+= 1
                    },
                    onPrevious: {
                        activeFindMatchIndex = NativeNoteFindEngine.stepIndex(
                            current: clampedFindIdx,
                            matchCount: readFindMatches.count,
                            delta: -1
                        )
                        findScrollNonce &+= 1
                    },
                    onClose: {
                        showFindBar = false
                        findQuery = ""
                        activeFindMatchIndex = -1
                    }
                )
            }

            GeometryReader { proxy in
                let dockAnnotationsSide = showAnnotationsPanel && proxy.size.width >= 760
                let dockOutlineSide = showOutlinePanel && !dockAnnotationsSide && proxy.size.width >= 760
                let dockBacklinksSide = showBacklinksPanel && !dockAnnotationsSide && !dockOutlineSide && proxy.size.width >= 760
                HStack(spacing: 0) {
                    VStack(spacing: 0) {
                        ScrollViewReader { scrollProxy in
                            ScrollView {
                                VStack(alignment: .leading, spacing: 14) {
                                    // Back / Forward history + clickable folder/note breadcrumbs (PA-457)
                                    SharedNotesBreadcrumbBar(
                                        vaultName: doc.vaultName ?? notesStore.activeVault?.name,
                                        notePath: doc.path,
                                        canGoBack: notesStore.canNavigateBack,
                                        canGoForward: notesStore.canNavigateForward,
                                        isLocked: appState.isLocked,
                                        onBack: {
                                            Task { @MainActor in
                                                await notesStore.navigateBack(profile: profile, isOnline: isOnline)
                                            }
                                        },
                                        onForward: {
                                            Task { @MainActor in
                                                await notesStore.navigateForward(profile: profile, isOnline: isOnline)
                                            }
                                        },
                                        onSelectFolder: { folderPath in
                                            onSelectBreadcrumbFolder?(folderPath)
                                        }
                                    )

                                    bannersSection(for: doc)

                                    if let toast = richCopyToast {
                                        SharedNotesBannerCard(
                                            icon: "checkmark.circle.fill",
                                            tint: .green,
                                            message: toast,
                                            identifier: "macNotes.copyToastBanner",
                                            onDismiss: { richCopyToast = nil }
                                        )
                                    }

                                    VStack(alignment: .leading, spacing: 4) {
                                        Text(doc.title)
                                            .font(.largeTitle.weight(.bold))
                                            .textSelection(.enabled)
                                            .accessibilityIdentifier("macNotes.noteTitle")

                                        HStack(spacing: 8) {
                                            if let vaultName = doc.vaultName, !vaultName.isEmpty {
                                                Text(vaultName)
                                                    .font(.caption.weight(.semibold))
                                                    .foregroundStyle(Color.accentColor)
                                            }
                                            Text(doc.path)
                                                .font(.caption.monospaced())
                                                .foregroundStyle(.secondary)
                                                .lineLimit(1)
                                                .truncationMode(.middle)
                                            if doc.isOfflineFallback && isEmbeddedInShell {
                                                Label("Offline Cache", systemImage: "wifi.slash")
                                                    .font(.caption2.weight(.semibold))
                                                    .foregroundStyle(Color(nsColor: .systemOrange))
                                            }
                                            if let mastery = doc.mastery {
                                                Label(
                                                    "L\(mastery) \(OfflineCachedNote.masteryDisplayName(for: mastery))",
                                                    systemImage: "graduationcap.fill"
                                                )
                                                .font(.caption2.weight(.semibold))
                                                .foregroundStyle(mastery >= 3 ? Color.green : Color.accentColor)
                                                .padding(.horizontal, 7)
                                                .padding(.vertical, 2)
                                                .background(Color.secondary.opacity(0.10), in: Capsule())
                                            }
                                            if isEmbeddedInShell {
                                                Spacer(minLength: 4)
                                                Button {
                                                    guard !appState.isLocked else { return }
                                                    showFindBar.toggle()
                                                    if !showFindBar {
                                                        findQuery = ""
                                                        activeFindMatchIndex = -1
                                                    }
                                                } label: {
                                                    Label("Find", systemImage: "magnifyingglass")
                                                        .font(.caption.weight(.medium))
                                                        .foregroundStyle(showFindBar ? Color.accentColor : .secondary)
                                                }
                                                .buttonStyle(.borderless)
                                                .keyboardShortcut("f", modifiers: [.command])
                                                .help("Find in note (⌘F)")
                                                .accessibilityIdentifier("macNotes.findButton")

                                                SharedNotesOutlineTriggerButton(
                                                    headingCount: outlineHeadings.count,
                                                    isActive: showOutlinePanel,
                                                    isLocked: appState.isLocked,
                                                    action: {
                                                        withAnimation(.easeInOut(duration: 0.16)) {
                                                            showOutlinePanel.toggle()
                                                            if showOutlinePanel {
                                                                showBacklinksPanel = false
                                                                showAnnotationsPanel = false
                                                            }
                                                        }
                                                    }
                                                )
                                                .keyboardShortcut("o", modifiers: [.command, .shift])

                                                if canEdit {
                                                    Button("Quick Edit") {
                                                        guard !appState.isLocked else { return }
                                                        if editorStore.isEditing && !editorStore.matches(document: doc) && editorStore.hasUnsavedChanges {
                                                            pendingQuickEditDocument = doc
                                                        } else {
                                                            _ = editorStore.beginEditing(document: doc)
                                                        }
                                                    }
                                                    .buttonStyle(.borderless)
                                                    .font(.caption.weight(.medium))
                                                    .foregroundStyle(.secondary)
                                                    .keyboardShortcut("e", modifiers: [.command])
                                                    .help("Edit this Markdown note natively (⌘E)")
                                                    .accessibilityIdentifier("macNotes.quickEditButton")
                                                }
                                                Button {
                                                    showAnnotationsPanel.toggle()
                                                    if showAnnotationsPanel { showOutlinePanel = false }
                                                } label: {
                                                    Text(annotationsStore.annotations.isEmpty
                                                        ? "Annotations"
                                                        : "Annotations (\(annotationsStore.annotations.count))")
                                                        .font(.caption.weight(.medium))
                                                        .foregroundStyle(showAnnotationsPanel ? Color.accentColor : .secondary)
                                                }
                                                .buttonStyle(.borderless)
                                                .keyboardShortcut("a", modifiers: [.command, .shift])
                                                .help("Toggle Annotations panel (⌘⇧A)")
                                                .accessibilityIdentifier("macNotes.toggleAnnotationsButton")

                                                if !doc.isOfflineFallback && NativeNotesPathPolicy.isMarkdownPath(doc.path) {
                                                    Button {
                                                        let defaultPassage = String(
                                                            doc.content
                                                                .trimmingCharacters(in: .whitespacesAndNewlines)
                                                                .prefix(500)
                                                        )
                                                        openTranslateSheet(
                                                            text: defaultPassage,
                                                            context: NativeNoteTranslateContext(articleTitle: doc.title),
                                                            for: doc
                                                        )
                                                    } label: {
                                                        Label("Translate", systemImage: "globe")
                                                            .font(.caption.weight(.medium))
                                                            .foregroundStyle(.secondary)
                                                    }
                                                    .buttonStyle(.borderless)
                                                    .disabled(appState.isLocked || !isOnline)
                                                    .help("Fast AI Translate passage or note")
                                                    .accessibilityIdentifier("macNotes.translateButton")

                                                    Button {
                                                        guard !appState.isLocked else { return }
                                                        showVersionHistorySheet = true
                                                    } label: {
                                                        Label("History", systemImage: "clock.arrow.circlepath")
                                                            .font(.caption.weight(.medium))
                                                            .foregroundStyle(.secondary)
                                                    }
                                                    .buttonStyle(.borderless)
                                                    .disabled(appState.isLocked || !isOnline)
                                                    .help("File Version History & Restore")
                                                    .accessibilityIdentifier("macNotes.versionHistoryButton")

                                                    SharedNotesBacklinksTriggerButton(
                                                        linkedCount: notesStore.backlinksSnapshot?.linkedCount ?? 0,
                                                        unlinkedCount: notesStore.backlinksSnapshot?.unlinkedCount ?? 0,
                                                        outgoingCount: notesStore.localLinksSnapshot?.outgoingCount ?? 0,
                                                        isLoading: notesStore.isLoadingBacklinks,
                                                        isActive: showBacklinksPanel,
                                                        isLocked: appState.isLocked,
                                                        action: {
                                                            withAnimation(.easeInOut(duration: 0.16)) {
                                                                showBacklinksPanel.toggle()
                                                                if showBacklinksPanel { showOutlinePanel = false }
                                                            }
                                                        }
                                                    )
                                                    .keyboardShortcut("b", modifiers: [.command, .shift])
                                                }
                                            }
                                        }
                                    }

                                    if !doc.frontmatter.isEmpty {
                                        frontmatterStrip(doc.frontmatter)
                                    }

                                    if tier2Store.matchesLessonContext(vaultID: doc.vaultID, path: doc.path),
                                       let lessonCtx = tier2Store.lessonContext,
                                       lessonCtx.shouldShowLessonHeaderStrip {
                                        SharedNotesLessonHeaderStrip(
                                            context: lessonCtx,
                                            isUpdatingMastery: tier2Store.isUpdatingMastery,
                                            conflictMessage: tier2Store.masteryConflictMessage,
                                            errorMessage: tier2Store.masteryErrorMessage,
                                            isLocked: appState.isLocked,
                                            isOnline: isOnline && !doc.isOfflineFallback,
                                            onSelectMastery: { level in
                                                Task { @MainActor in
                                                    let outcome = await tier2Store.updateMastery(
                                                        profile: profile,
                                                        vaultID: doc.vaultID,
                                                        hostID: doc.hostID,
                                                        notePath: doc.path,
                                                        mastery: level,
                                                        baseVersion: doc.version
                                                    )
                                                    if case .updated(let res) = outcome {
                                                        notesStore.applyMasteryUpdate(
                                                            vaultID: doc.vaultID,
                                                            hostID: doc.hostID,
                                                            path: doc.path,
                                                            version: res.version,
                                                            mastery: res.mastery,
                                                            lastReviewed: res.lastReviewed,
                                                            nextReview: res.nextReview,
                                                            profile: profile
                                                        )
                                                    }
                                                }
                                            },
                                            onNavigateNote: { targetPath in
                                                Task { @MainActor in
                                                    await notesStore.openNote(
                                                        profile: profile,
                                                        path: targetPath,
                                                        pushHistory: true,
                                                        isOnline: isOnline
                                                    )
                                                }
                                            },
                                            onStartStudy: onStartFlashcardStudy
                                        )
                                    }

                                    MacNoteMarkdownView(
                                        markdown: doc.content,
                                        inFlightCheckboxLines: notesStore.inFlightCheckboxLines,
                                        isInteractiveCheckboxesEnabled: !appState.isLocked
                                            && !NativeNotesPathPolicy.isForbiddenSystemPath(doc.path),
                                        isLocked: appState.isLocked,
                                        highlightedLine: notesStore.activeScrollTargetLine,
                                        highlightedHeadingID: highlightedOutlineHeadingID,
                                        findQuery: showFindBar ? findQuery : "",
                                        activeFindMatch: activeReadMatch,
                                        richContext: SharedNoteRichContext(
                                            profile: profile,
                                            cookieProvider: appState.cookieProvider,
                                            vaultID: doc.vaultID,
                                            hostID: doc.hostID,
                                            sourcePath: doc.path,
                                            entries: notesStore.entries,
                                            aliasesByPath: notesStore.aliasesByPath,
                                            embeddedNoteContents: notesStore.embeddedNoteContents,
                                            failedEmbeddedNotePaths: notesStore.failedEmbeddedNotePaths,
                                            isTreeTruncated: notesStore.isTreeTruncated,
                                            isOnline: isOnline,
                                            onNavigateEmbeddedNote: { targetPath, heading in
                                                Task { @MainActor in
                                                    await notesStore.openNote(
                                                        profile: profile,
                                                        path: targetPath,
                                                        headingAnchor: heading,
                                                        pushHistory: true,
                                                        isOnline: isOnline
                                                    )
                                                }
                                            }
                                        ),
                                        annotations: annotationsStore.annotations,
                                        onToggleCheckbox: { line in
                                            Task { @MainActor in
                                                _ = await notesStore.toggleCheckbox(line: line, profile: profile)
                                            }
                                        },
                                        onTapWikilink: { rawInner in
                                            followWikilink(rawInner, from: doc)
                                        },
                                        onTapTag: onTapTag,
                                        onCopyRichSource: { source, message in
                                            NotesPlatform.copyToPasteboard(source, isLocked: appState.isLocked)
                                            richCopyToast = message
                                            Task { @MainActor in
                                                try? await Task.sleep(for: .milliseconds(1600))
                                                if richCopyToast == message {
                                                    richCopyToast = nil
                                                }
                                            }
                                        },
                                        onTapAnnotation: { ann in
                                            guard !appState.isLocked else { return }
                                            inspectingAnnotation = ann
                                        },
                                        onTranslateText: { text in
                                            let ctx = NativeNoteTranslateParser.extractMarkdownSurroundingContext(
                                                markdown: doc.content,
                                                selectedText: text,
                                                articleTitle: doc.title
                                            )
                                            openTranslateSheet(text: text, context: ctx, for: doc)
                                        },
                                        onAskVaultAIText: { text in
                                            handleAskVaultAIFromPassage(text, in: doc)
                                        }
                                    )
                                    .padding(20)
                                    .background(Color(nsColor: .textBackgroundColor), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                                    .overlay(
                                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                                            .stroke(Color(nsColor: .separatorColor), lineWidth: 1)
                                    )

                                    if showOutlinePanel && !dockOutlineSide {
                                        outlinePanelView(headings: outlineHeadings)
                                            .frame(minHeight: 180, maxHeight: 320)
                                            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                                            .overlay(
                                                RoundedRectangle(cornerRadius: 10, style: .continuous)
                                                    .stroke(Color(nsColor: .separatorColor), lineWidth: 1)
                                            )
                                    }

                                    if showBacklinksPanel && !dockBacklinksSide {
                                        backlinksPanelView(for: doc)
                                            .frame(minHeight: 220, maxHeight: 360)
                                            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                                            .overlay(
                                                RoundedRectangle(cornerRadius: 10, style: .continuous)
                                                    .stroke(Color(nsColor: .separatorColor), lineWidth: 1)
                                            )
                                    }

                                    if showAnnotationsPanel && !dockAnnotationsSide {
                                        annotationsPanelView(for: doc, isSidePanel: false)
                                    }
                                }
                                .padding(20)
                                .frame(maxWidth: 860, alignment: .leading)
                                .frame(maxWidth: .infinity)
                                .background {
                                    if onScrollStateChanged != nil || initialScrollState != nil {
                                        MacScrollViewPositionTracker(
                                            tabID: "note:\(doc.vaultID):\(doc.hostID ?? "local"):\(doc.path)",
                                            initialScrollState: initialScrollState,
                                            isContentReady: !notesStore.isLoadingNote,
                                            hasActiveJumpTarget: notesStore.activeHeadingAnchor != nil
                                                || notesStore.activeScrollTargetLine != nil
                                                || activeOutlineHeadingID != nil,
                                            onScrollStateChanged: { next in
                                                onScrollStateChanged?(next)
                                            }
                                        )
                                        .allowsHitTesting(false)
                                    }
                                }
                            }
                            .background(Color(nsColor: .windowBackgroundColor))
                            .onChange(of: notesStore.activeHeadingAnchor) { _, newAnchor in
                                if let anchor = newAnchor {
                                    if let idx = parsedRich.blockIndex(forAnchorSlug: anchor) {
                                        withAnimation(.easeInOut(duration: 0.2)) {
                                            scrollProxy.scrollTo("note-block-\(idx)", anchor: .top)
                                        }
                                    } else {
                                        withAnimation(.easeInOut(duration: 0.2)) {
                                            scrollProxy.scrollTo(anchor, anchor: .top)
                                        }
                                    }
                                }
                            }
                            .onChange(of: notesStore.scrollTargetNonce) { _, _ in
                                scrollToTargetLineIfNeeded(doc: doc, proxy: scrollProxy)
                            }
                            .onChange(of: doc.id) { _, _ in
                                findQuery = ""
                                activeFindMatchIndex = -1
                                showFindBar = false
                                activeOutlineHeadingID = nil
                                highlightedOutlineHeadingID = nil
                                scrollToTargetLineIfNeeded(doc: doc, proxy: scrollProxy)
                            }
                            .onChange(of: outlineJumpNonce) { _, _ in
                                guard let targetID = activeOutlineHeadingID else { return }
                                let targetBlock = parsedRich.blockIndex(forHeadingID: targetID)
                                withAnimation(.easeInOut(duration: 0.2)) {
                                    if let targetBlock {
                                        scrollProxy.scrollTo("note-block-\(targetBlock)", anchor: .top)
                                    } else {
                                        scrollProxy.scrollTo(targetID, anchor: .top)
                                    }
                                }
                            }
                            .onChange(of: findQuery) { _, _ in
                                activeFindMatchIndex = readFindMatches.isEmpty ? -1 : 0
                                if let first = readFindMatches.first {
                                    withAnimation(.easeInOut(duration: 0.16)) {
                                        scrollProxy.scrollTo("note-block-\(first.blockIndex)", anchor: .center)
                                    }
                                }
                            }
                            .onChange(of: findScrollNonce) { _, _ in
                                if let match = activeReadMatch {
                                    withAnimation(.easeInOut(duration: 0.16)) {
                                        scrollProxy.scrollTo("note-block-\(match.blockIndex)", anchor: .center)
                                    }
                                }
                            }
                        }

                        quickAppendBar(for: doc)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)

                    if dockOutlineSide {
                        Divider()
                        outlinePanelView(headings: outlineHeadings)
                            .frame(width: 260)
                    }

                    if dockBacklinksSide {
                        Divider()
                        backlinksPanelView(for: doc)
                            .frame(width: 288)
                    }

                    if dockAnnotationsSide {
                        Divider()
                        annotationsPanelView(for: doc, isSidePanel: true)
                            .frame(width: 296)
                    }
                }
            }
        }
    }

    private func backlinksPanelView(for doc: NativeNoteDocument) -> some View {
        SharedNotesBacklinksPanel(
            backlinks: notesStore.backlinksSnapshot,
            localLinks: notesStore.localLinksSnapshot,
            isLoading: notesStore.isLoadingBacklinks,
            errorMessage: notesStore.backlinksErrorMessage,
            isLocked: appState.isLocked,
            isSheet: false,
            onSelectMention: { sourcePath, line in
                Task { @MainActor in
                    await notesStore.openNoteAtLine(
                        profile: profile,
                        path: sourcePath,
                        line: line,
                        pushHistory: true,
                        isOnline: isOnline
                    )
                }
            },
            onRefresh: {
                Task { @MainActor in
                    await notesStore.loadBacklinksAndLinks(
                        profile: profile,
                        notePath: doc.path,
                        isOnline: isOnline
                    )
                }
            },
            onClose: {
                withAnimation(.easeInOut(duration: 0.16)) {
                    showBacklinksPanel = false
                }
            }
        )
    }

    private func outlinePanelView(headings: [NativeNoteOutlineHeading]) -> some View {
        SharedNotesOutlinePanel(
            headings: headings,
            activeHeadingID: activeOutlineHeadingID,
            isLocked: appState.isLocked,
            isSheet: false,
            onSelectHeading: { heading in
                activeOutlineHeadingID = heading.id
                highlightedOutlineHeadingID = heading.id
                outlineJumpNonce &+= 1
                let jumpedID = heading.id
                Task { @MainActor in
                    try? await Task.sleep(for: .milliseconds(2200))
                    if highlightedOutlineHeadingID == jumpedID {
                        highlightedOutlineHeadingID = nil
                    }
                }
            },
            onClose: {
                withAnimation(.easeInOut(duration: 0.16)) {
                    showOutlinePanel = false
                }
            }
        )
    }

    private func scrollToTargetLineIfNeeded(doc: NativeNoteDocument, proxy: ScrollViewProxy) {
        guard let targetLine = notesStore.activeScrollTargetLine else { return }
        let parsed = NativeNoteRichDocumentParser.parse(doc.content)
        guard let blockIdx = parsed.blockIndex(forLine: targetLine) else { return }
        withAnimation(.easeInOut(duration: 0.2)) {
            proxy.scrollTo("note-block-\(blockIdx)", anchor: .center)
        }
    }

    private func annotationsPanelView(for doc: NativeNoteDocument, isSidePanel: Bool) -> some View {
        let inkRoute = MacNotesPolicy.resolveInkBreakoutHashRoute(
            vaultID: doc.vaultID,
            hostID: doc.hostID
        )
        return MacNoteAnnotationsPanel(
            appState: appState,
            annotationsStore: annotationsStore,
            document: doc,
            profile: profile,
            isSidePanel: isSidePanel,
            onOpenInInk: {
                onOpenFullEditor(inkRoute)
            },
            onAskVaultAI: onAskVaultAI.map { handler in
                { promptText in
                    handler(doc.vaultID, promptText, doc.hostID)
                }
            },
            onClosePanel: {
                showAnnotationsPanel = false
            }
        )
    }

    // MARK: - Header & Banners

    private func documentHeaderBar(_ doc: NativeNoteDocument, outlineCount: Int) -> some View {
        let canEdit = MacNotesPolicy.canOpenQuickEdit(
            document: doc,
            isLocked: appState.isLocked,
            isAuthenticated: appState.isAuthenticated
        )
        let inkRoute = MacNotesPolicy.resolveInkBreakoutHashRoute(
            vaultID: doc.vaultID,
            hostID: doc.hostID
        )
        let handoffTitle = MacNotesPolicy.handoffLabel(for: doc.path)

        return HStack(spacing: 8) {
            if let badge = resolvedColorBadge {
                MacHostColorBadgePill(badge: badge, compact: true)
            }

            if doc.isOfflineFallback {
                Label("Offline Cache", systemImage: "wifi.slash")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(.orange)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 3)
                    .background(Color.orange.opacity(0.14), in: Capsule())
            }

            Spacer(minLength: 4)

            Button {
                guard !appState.isLocked else { return }
                showFindBar.toggle()
                if !showFindBar {
                    findQuery = ""
                    activeFindMatchIndex = -1
                }
            } label: {
                Label("Find", systemImage: "magnifyingglass")
                    .font(.caption.weight(.semibold))
            }
            .buttonStyle(.bordered)
            .tint(showFindBar ? Color.accentColor : nil)
            .controlSize(.small)
            .keyboardShortcut("f", modifiers: [.command])
            .help("Find in note (⌘F)")
            .accessibilityIdentifier("macNotes.findButton")

            SharedNotesOutlineTriggerButton(
                headingCount: outlineCount,
                isActive: showOutlinePanel,
                isLocked: appState.isLocked,
                action: {
                    withAnimation(.easeInOut(duration: 0.16)) {
                        showOutlinePanel.toggle()
                        if showOutlinePanel {
                            showBacklinksPanel = false
                            showAnnotationsPanel = false
                        }
                    }
                }
            )
            .keyboardShortcut("o", modifiers: [.command, .shift])

            if summaryManager.shouldShowAction(isLocked: appState.isLocked),
               doc.content.trimmingCharacters(in: .whitespacesAndNewlines).count >= OnDeviceSummaryConfig.minInputChars {
                Button {
                    guard AppLockPolicy.allowsOnDeviceSummary(isLocked: appState.isLocked) else { return }
                    if summaryManager.summarize(
                        rawText: doc.content,
                        kind: .voiceNote,
                        sourceTitle: doc.title,
                        isLocked: appState.isLocked
                    ) {
                        showOnDeviceSummary = true
                    }
                } label: {
                    Label("Summarize", systemImage: "sparkles")
                        .font(.caption.weight(.semibold))
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .help("Summarize this note strictly on-device (Apple Intelligence)")
                .accessibilityIdentifier("macNotes.summarizeButton")
            }

            if let onStartFlashcardStudy {
                Button {
                    guard !appState.isLocked else { return }
                    onStartFlashcardStudy()
                } label: {
                    Label("Study", systemImage: "rectangle.stack.fill")
                        .font(.caption.weight(.semibold))
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .help("Study flashcards for this lesson")
                .accessibilityIdentifier("macNotes.readerStudyButton")
            }

            if canEdit {
                Button {
                    guard !appState.isLocked else { return }
                    if editorStore.isEditing && !editorStore.matches(document: doc) && editorStore.hasUnsavedChanges {
                        pendingQuickEditDocument = doc
                    } else {
                        _ = editorStore.beginEditing(document: doc)
                    }
                } label: {
                    Label("Quick Edit", systemImage: "square.and.pencil")
                        .font(.caption.weight(.semibold))
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .keyboardShortcut("e", modifiers: [.command])
                .help("Edit this Markdown note natively (⌘E)")
                .accessibilityIdentifier("macNotes.quickEditButton")
            }

            if !doc.isOfflineFallback && NativeNotesPathPolicy.isMarkdownPath(doc.path) {
                Button {
                    let defaultPassage = String(
                        doc.content
                            .trimmingCharacters(in: .whitespacesAndNewlines)
                            .prefix(500)
                    )
                    openTranslateSheet(
                        text: defaultPassage,
                        context: NativeNoteTranslateContext(articleTitle: doc.title),
                        for: doc
                    )
                } label: {
                    Label("Translate", systemImage: "globe")
                        .font(.caption.weight(.semibold))
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(appState.isLocked || !isOnline)
                .help("Fast AI Translate passage or note")
                .accessibilityIdentifier("macNotes.translateButton")

                Button {
                    guard !appState.isLocked else { return }
                    showVersionHistorySheet = true
                } label: {
                    Label("History", systemImage: "clock.arrow.circlepath")
                        .font(.caption.weight(.semibold))
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(appState.isLocked || !isOnline)
                .help("File Version History & Restore")
                .accessibilityIdentifier("macNotes.versionHistoryButton")

                SharedNotesBacklinksTriggerButton(
                    linkedCount: notesStore.backlinksSnapshot?.linkedCount ?? 0,
                    unlinkedCount: notesStore.backlinksSnapshot?.unlinkedCount ?? 0,
                    outgoingCount: notesStore.localLinksSnapshot?.outgoingCount ?? 0,
                    isLoading: notesStore.isLoadingBacklinks,
                    isActive: showBacklinksPanel,
                    isLocked: appState.isLocked,
                    action: {
                        withAnimation(.easeInOut(duration: 0.16)) {
                            showBacklinksPanel.toggle()
                        }
                    }
                )
                .keyboardShortcut("b", modifiers: [.command, .shift])
            }

            Button {
                showAnnotationsPanel.toggle()
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: "highlighter")
                    Text("Annotations")
                        .font(.caption.weight(.semibold))
                    if !annotationsStore.annotations.isEmpty {
                        Text("\(annotationsStore.annotations.count)")
                            .font(.caption2.weight(.bold).monospacedDigit())
                    }
                }
            }
            .buttonStyle(.bordered)
            .tint(showAnnotationsPanel ? Color.accentColor : nil)
            .controlSize(.small)
            .keyboardShortcut("a", modifiers: [.command, .shift])
            .help("Toggle Annotations panel (⌘⇧A)")
            .accessibilityIdentifier("macNotes.toggleAnnotationsButton")

            if !doc.isOfflineFallback {
                Button {
                    guard !appState.isLocked else { return }
                    Task { @MainActor in
                        await notesStore.openNote(
                            profile: profile,
                            path: doc.path,
                            pushHistory: false,
                            isOnline: isOnline
                        )
                    }
                } label: {
                    Image(systemName: "arrow.clockwise")
                }
                .buttonStyle(.borderless)
                .disabled(notesStore.isLoadingNote || appState.isLocked)
                .help("Reload note from server")
                .accessibilityLabel("Reload note")
            }

            if let onShareRouteQR,
               case .success(let qrPayload) = RouteHandoffQRBuilder.build(
                   profile: profile,
                   hashRoute: doc.fullWebHashRoute
               ) {
                Button {
                    guard AppLockPolicy.allowsRouteHandoffQR(isLocked: appState.isLocked) else { return }
                    onShareRouteQR(qrPayload, profile.name, resolvedColorBadge)
                } label: {
                    Image(systemName: "qrcode")
                }
                .buttonStyle(.borderless)
                .help("Share note link as QR (zero-secret)")
                .accessibilityLabel("Share note QR")
            }

            Menu {
                Button {
                    onOpenFullEditor(doc.fullWebHashRoute)
                } label: {
                    Label("Open in Full Web Editor", systemImage: "safari")
                }
                Button {
                    onOpenFullEditor(inkRoute)
                } label: {
                    Label("Open Ink Breakout", systemImage: "pencil.and.scribble")
                }
                if let onOpenInNewWindow {
                    Divider()
                    Button {
                        onOpenInNewWindow(doc.fullWebHashRoute)
                    } label: {
                        Label("Open in New Window", systemImage: "rectangle.badge.plus")
                    }
                }
            } label: {
                Label(handoffTitle, systemImage: "pencil.and.scribble")
                    .font(.caption.weight(.semibold))
            } primaryAction: {
                onOpenFullEditor(doc.fullWebHashRoute)
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.small)
            .help("Open this note in the full web view for Ink, Excalidraw, or full editor features")
            .accessibilityIdentifier("macNotes.openFullEditorButton")
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(Color(nsColor: .controlBackgroundColor))
    }

    @ViewBuilder
    private func bannersSection(for doc: NativeNoteDocument) -> some View {
        if let conflict = notesStore.conflictBannerMessage {
            bannerCard(
                icon: "exclamationmark.triangle.fill",
                tint: .orange,
                message: conflict,
                identifier: "macNotes.conflictBanner"
            )
        } else if let err = notesStore.errorMessage ?? dictation.errorMessage ?? voiceRecorder.errorMessage {
            bannerCard(
                icon: "exclamationmark.circle.fill",
                tint: .red,
                message: err,
                identifier: "macNotes.errorBanner"
            )
        } else if let status = notesStore.statusBannerMessage {
            bannerCard(
                icon: notesStore.isOfflineMode ? "wifi.slash" : "checkmark.circle.fill",
                tint: notesStore.isOfflineMode ? .orange : .green,
                message: status,
                identifier: "macNotes.statusBanner"
            )
        }

        if doc.truncated {
            bannerCard(
                icon: "info.circle.fill",
                tint: .orange,
                message: "Long note truncated to fit offline cache limits. Reconnect or open Full Web to view all content.",
                identifier: "macNotes.truncatedBanner"
            )
        }
    }

    private func frontmatterStrip(_ fm: NativeNoteFrontmatter) -> some View {
        SharedNotesFrontmatterStrip(frontmatter: fm, maxProperties: 8, onTapTag: onTapTag)
    }

    private func bannerCard(
        icon: String,
        tint: Color,
        message: String,
        identifier: String
    ) -> some View {
        SharedNotesBannerCard(
            icon: icon,
            tint: tint,
            message: message,
            identifier: identifier,
            onDismiss: {
                notesStore.dismissBanners()
                dictation.errorMessage = nil
                voiceRecorder.errorMessage = nil
            }
        )
    }

    // MARK: - Quick Append Bar

    private func quickAppendBar(for doc: NativeNoteDocument) -> some View {
        VStack(spacing: 6) {
            if voiceRecorder.isRecording {
                HStack(spacing: 8) {
                    Circle().fill(Color.red).frame(width: 8, height: 8)
                    Text("Recording voice note · \(VoiceMemoLevelNormalizer.formatDuration(voiceRecorder.elapsedSeconds))")
                        .font(.caption.weight(.semibold).monospacedDigit())
                    Spacer()
                    Button("Stop") {
                        voiceRecorder.stopRecording()
                    }
                    .controlSize(.mini)
                    .buttonStyle(.borderedProminent)
                    .tint(.red)
                }
                .padding(.horizontal, 14)
                .padding(.top, 6)
            } else if let memo = voiceRecorder.recordedMemo {
                HStack(spacing: 8) {
                    Image(systemName: "waveform.circle.fill")
                        .foregroundStyle(Color.accentColor)
                    Text("Voice note ready (\(VoiceMemoLevelNormalizer.formatDuration(memo.durationSeconds)))")
                        .font(.caption.weight(.medium))
                    Spacer()
                    Button("Discard", role: .destructive) {
                        voiceRecorder.discardRecording()
                    }
                    .controlSize(.mini)
                    .buttonStyle(.borderless)
                }
                .padding(.horizontal, 14)
                .padding(.top, 6)
            } else if dictation.isListening {
                HStack(spacing: 8) {
                    Image(systemName: "mic.fill")
                        .foregroundStyle(.red)
                    Text("Dictating bullet (prefers on-device speech recognition)…")
                        .font(.caption.weight(.medium))
                    Spacer()
                    Button("Done") {
                        dictation.stop()
                    }
                    .controlSize(.mini)
                    .buttonStyle(.borderless)
                }
                .padding(.horizontal, 14)
                .padding(.top, 6)
            }

            HStack(spacing: 8) {
                Button {
                    guard !appState.isLocked else { return }
                    if dictation.isListening {
                        dictation.stop()
                    } else {
                        if voiceRecorder.isRecording { voiceRecorder.stopRecording() }
                        dictationBaseText = notesStore.quickAppendDraft
                        Task { @MainActor in
                            await dictation.start(allowCloudFallback: false)
                        }
                    }
                } label: {
                    Image(systemName: dictation.isListening ? "mic.fill" : "mic")
                        .foregroundStyle(dictation.isListening ? .red : .secondary)
                }
                .buttonStyle(.borderless)
                .disabled(appState.isLocked || voiceRecorder.isRecording)
                .help(dictation.isListening ? "Stop dictation" : "Dictate bullet")
                .accessibilityLabel("Dictate bullet")

                Button {
                    guard !appState.isLocked else { return }
                    if voiceRecorder.isRecording {
                        voiceRecorder.stopRecording()
                    } else {
                        if dictation.isListening { dictation.stop() }
                        Task { @MainActor in
                            await voiceRecorder.startRecording()
                        }
                    }
                } label: {
                    Image(systemName: voiceRecorder.isRecording ? "stop.circle.fill" : "waveform")
                        .foregroundStyle(voiceRecorder.isRecording ? .red : .secondary)
                }
                .buttonStyle(.borderless)
                .disabled(appState.isLocked || dictation.isListening)
                .help(voiceRecorder.isRecording ? "Stop voice note" : "Record voice note attachment")
                .accessibilityLabel("Record voice note")

                TextField("Append bullet to Daily Note…", text: $notesStore.quickAppendDraft)
                    .textFieldStyle(.roundedBorder)
                    .onSubmit {
                        submitQuickAppend()
                    }
                    .accessibilityIdentifier("macNotes.quickAppendField")

                let hasContent = !notesStore.quickAppendDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    || voiceRecorder.recordedMemo != nil
                Button {
                    submitQuickAppend()
                } label: {
                    if notesStore.isAppendingQuickNote {
                        ProgressView().controlSize(.mini)
                    } else {
                        Label("Append", systemImage: "arrow.up.circle.fill")
                            .font(.caption.weight(.semibold))
                    }
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
                .disabled(!hasContent || notesStore.isAppendingQuickNote || appState.isLocked || voiceRecorder.isRecording)
                .help("Append bullet to this vault's Daily Note")
                .accessibilityIdentifier("macNotes.quickAppendButton")

                Button {
                    guard !appState.isLocked else { return }
                    if let scoped = appState.openQuickCaptureForVaultAction {
                        scoped(doc.hostID, doc.vaultID, .dailyNote)
                    } else {
                        appState.openQuickCaptureAction?()
                    }
                } label: {
                    Image(systemName: "square.and.arrow.up.on.square")
                }
                .buttonStyle(.borderless)
                .disabled(appState.isLocked)
                .help("Open full Quick Capture panel for this vault")
                .accessibilityLabel("Open Quick Capture")
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 8)
        }
        .background(Color(nsColor: .controlBackgroundColor))
        .overlay(Divider(), alignment: .top)
    }

    private func submitQuickAppend() {
        guard !appState.isLocked else { return }
        if dictation.isListening { dictation.stop() }
        var stagedAttachments: [CaptureAttachmentPayload] = []
        let committedMemoID = voiceRecorder.recordedMemo?.id
        if let payload = try? voiceRecorder.loadAttachmentPayload() {
            stagedAttachments.append(payload)
        }

        let textToSend = notesStore.quickAppendDraft
        Task { @MainActor in
            let outcome = await notesStore.appendQuickNote(
                text: textToSend,
                attachments: stagedAttachments,
                profile: profile,
                captureQueue: appState.queueStore,
                isOnline: isOnline
            )
            switch outcome {
            case .savedOnline:
                if let committedMemoID {
                    voiceRecorder.cleanupCommittedMemo(id: committedMemoID)
                }
            case .queuedOffline:
                if let committedMemoID {
                    voiceRecorder.cleanupCommittedMemo(id: committedMemoID)
                }
                appState.refreshCaptureCounts()
                if isOnline && !stagedAttachments.isEmpty {
                    await appState.flushOfflineCaptures(for: profile)
                }
            case .unauthorized, .failed, .retryableFailure:
                break
            }
        }
    }

    private func followWikilink(_ rawInner: String, from doc: NativeNoteDocument) {
        guard !appState.isLocked else { return }
        Task { @MainActor in
            let resolved = await notesStore.handleWikilinkTap(
                rawInner: rawInner,
                profile: profile,
                isOnline: isOnline
            )
            if case .resolved(let targetPath, let isMarkdown, _, _, _, _) = resolved,
               (!isMarkdown || NativeNotesPathPolicy.prefersFullWebEditor(targetPath)) {
                let route = AttentionInboxRequestBuilder.buildNoteHashRoute(
                    vaultID: doc.vaultID,
                    notePath: targetPath,
                    hostID: doc.hostID
                )
                onOpenFullEditor(route)
            }
        }
    }

    private func openTranslateSheet(
        text: String,
        context: NativeNoteTranslateContext?,
        for doc: NativeNoteDocument
    ) {
        guard !appState.isLocked,
              AppLockPolicy.allowsNativeNotesTranslate(isLocked: appState.isLocked) else { return }
        translateInitialText = text
        translateInitialContext = context ?? NativeNoteTranslateContext(articleTitle: doc.title)
        showTranslateSheet = true
    }

    private func handleAskVaultAIFromPassage(_ passage: String, in doc: NativeNoteDocument) {
        guard !appState.isLocked else { return }
        let clipped = String(passage.trimmingCharacters(in: .whitespacesAndNewlines).prefix(800))
        if let onAskVaultAIWithContext {
            let sel = NativeNoteSelectionContext(text: clipped)
            onAskVaultAIWithContext(nil, sel)
        } else {
            let prompt = "Regarding this passage in \(doc.path):\n> \(clipped)\n\n"
            onAskVaultAI?(doc.vaultID, prompt, doc.hostID)
        }
    }

    private var emptyReaderState: some View {
        VStack(spacing: 12) {
            Image(systemName: "doc.text.magnifyingglass")
                .font(.system(size: 36))
                .foregroundStyle(.secondary)
            Text("Select a note to read")
                .font(.headline)
            Text("Browse the folder tree or search notes for native Markdown reading, live checkboxes, wikilinks, annotations, quick editing, and 1-click Full Web / Ink handoff.")
                .font(.caption)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 360)
        }
        .padding(24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color(nsColor: .textBackgroundColor))
        .accessibilityIdentifier("macNotes.emptyReaderState")
    }
}

/// Hosts `MacNativeDiffViewerView` backed by `NativePreloadedVersionDiffService` for
/// File Version History comparison on macOS (`PA-459`).
private struct MacVersionDiffHostView: View {
    @ObservedObject var appState: MacAppState
    @StateObject private var diffStore: MacDiffViewerStore
    let profile: ServerProfile
    let request: DiffViewerOpenRequest
    let onDismiss: () -> Void

    init(
        appState: MacAppState,
        compare: NativeDocVersionCompareSnapshot,
        vaultID: String,
        vaultName: String,
        hostID: String?,
        profile: ServerProfile,
        onDismiss: @escaping () -> Void
    ) {
        self.appState = appState
        _diffStore = StateObject(
            wrappedValue: MacDiffViewerStore(
                service: NativePreloadedVersionDiffService(compare: compare, vaultName: vaultName)
            )
        )
        self.profile = profile
        self.request = DiffViewerOpenRequest(
            sessionId: vaultID,
            hostId: hostID,
            initialPath: compare.relPath,
            kind: .session,
            initialTab: .diff
        )
        self.onDismiss = onDismiss
    }

    var body: some View {
        MacNativeDiffViewerView(
            appState: appState,
            diffStore: diffStore,
            profile: profile,
            request: request,
            onAskAgent: { _ in .unavailable("Switch to Vault AI Chat to ask about this version.") },
            onDismiss: {
                diffStore.clearAll()
                onDismiss()
            }
        )
        .onDisappear {
            diffStore.clearAll()
        }
    }
}
#endif
