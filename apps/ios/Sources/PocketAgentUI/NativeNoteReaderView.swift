#if canImport(UIKit)
import Foundation
import PocketAgentCore
import SwiftUI
import UIKit

/// Thin iOS/iPadOS wrapper around `SharedNoteMarkdownView` (`PA-456`), preserving
/// backward-compatible call sites in `NativeNoteReaderView`, `OfflineReaderView`, and
/// `NativeFlashcardStudyView`.
public struct NativeNoteMarkdownView: View {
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

// MARK: - Full Native Note Reader View (Light-Mode Reader + Quick Append Bullet/Voice + Full Editor Handoff)

/// Pure SwiftUI light-mode Markdown note reader (`PA-396`) with live tappable checklists,
/// native wikilink navigation, persistent 1-tap **Full Editor / Ink** handoff into pre-warmed
/// `WKWebView`, and a bottom **Quick Append Bullet / Voice Note** bar backed by `POST .../capture`
/// (or `OfflineCaptureQueueStore` when offline).
public struct NativeNoteReaderView: View {
    @ObservedObject public var notesStore: NativeNotesBrowserStore
    @ObservedObject public var editorStore: NativeNoteEditorStore
    @ObservedObject public var annotationsStore: NativeAnnotationsStore
    @ObservedObject public var tier2Store: NativeNotesTier2Store
    @ObservedObject public var translateStore: NativeNoteTranslateStore
    @ObservedObject public var appLock: AppLockManager
    @ObservedObject private var sharedCoordinator = SharedContainerCoordinator.shared
    @ObservedObject private var summaryManager = OnDeviceSummaryManager.shared
    @StateObject private var speechRecognizer = OnDeviceSpeechRecognizer()
    @StateObject private var voiceRecorder = VoiceMemoRecorder()

    public let profile: ServerProfile
    public let isOnline: Bool
    public let onOpenFullEditor: (String) -> Void
    public let onStartFlashcardStudy: (() -> Void)?
    public let onShareRouteQR: ((RouteHandoffQRPayload, String, HostColorBadgeInfo?) -> Void)?
    public let onTapTag: ((String) -> Void)?
    public let onAskVaultAI: ((String, String, String?) -> Void)?
    public let onAskVaultAIWithContext: ((String?, NativeNoteSelectionContext?) -> Void)?
    public let onSelectBreadcrumbFolder: ((String) -> Void)?

    @State private var showingSummarySheet = false
    @State private var showingBacklinksPanel = false
    @State private var showingBacklinksSheet = false
    @State private var showingOutlinePanel = false
    @State private var showingOutlineSheet = false
    @State private var activeOutlineHeadingID: String?
    @State private var highlightedOutlineHeadingID: String?
    @State private var outlineJumpNonce: UInt64 = 0
    @State private var showingFindBar = false
    @State private var findQuery: String = ""
    @State private var activeFindMatchIndex: Int = -1
    @State private var findScrollNonce: UInt64 = 0
    @State private var richCopyToast: String?
    @State private var dictationBaseText = ""
    @State private var showCloudSpeechAlert = false
    @State private var pendingQuickEditDocument: NativeNoteDocument?
    @State private var inspectingAnnotation: NativeNoteAnnotation?
    @State private var showingTranslateSheet = false
    @State private var translateInitialText: String = ""
    @State private var translateInitialContext: NativeNoteTranslateContext?
    @State private var showingVersionHistorySheet = false

    private let imageCookieProvider: SessionCookieProvider = ZeroLoadSessionCookieProvider()

    public init(
        notesStore: NativeNotesBrowserStore,
        editorStore: NativeNoteEditorStore,
        annotationsStore: NativeAnnotationsStore,
        tier2Store: NativeNotesTier2Store,
        translateStore: NativeNoteTranslateStore,
        appLock: AppLockManager,
        profile: ServerProfile,
        isOnline: Bool,
        onOpenFullEditor: @escaping (String) -> Void,
        onStartFlashcardStudy: (() -> Void)? = nil,
        onShareRouteQR: ((RouteHandoffQRPayload, String, HostColorBadgeInfo?) -> Void)? = nil,
        onTapTag: ((String) -> Void)? = nil,
        onAskVaultAI: ((String, String, String?) -> Void)? = nil,
        onAskVaultAIWithContext: ((String?, NativeNoteSelectionContext?) -> Void)? = nil,
        onSelectBreadcrumbFolder: ((String) -> Void)? = nil
    ) {
        self.notesStore = notesStore
        self.editorStore = editorStore
        self.annotationsStore = annotationsStore
        self.tier2Store = tier2Store
        self.translateStore = translateStore
        self.appLock = appLock
        self.profile = profile
        self.isOnline = isOnline
        self.onOpenFullEditor = onOpenFullEditor
        self.onStartFlashcardStudy = onStartFlashcardStudy
        self.onShareRouteQR = onShareRouteQR
        self.onTapTag = onTapTag
        self.onAskVaultAI = onAskVaultAI
        self.onAskVaultAIWithContext = onAskVaultAIWithContext
        self.onSelectBreadcrumbFolder = onSelectBreadcrumbFolder
    }

    private var resolvedColorBadge: HostColorBadgeInfo? {
        HostColorTagResolver.resolveBadge(
            for: profile,
            hostID: notesStore.activeVault?.hostID
        )
    }

    public var body: some View {
        attachTier2Sheets(to: readerBaseContent)
    }

    private var readerBaseContent: some View {
        VStack(spacing: 0) {
            if let doc = notesStore.activeDocument, !appLock.isLocked {
                if editorStore.matches(document: doc) {
                    NativeNoteEditorView(
                        editorStore: editorStore,
                        notesStore: notesStore,
                        appLock: appLock,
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
                        onRequestTranslate: { selectedText, ctx in
                            openTranslateSheet(text: selectedText, context: ctx, for: doc)
                        },
                        onRequestVersionHistory: {
                            guard !appLock.isLocked, !doc.isOfflineFallback else { return }
                            showingVersionHistorySheet = true
                        }
                    )
                } else {
                    readerDocumentView(for: doc)
                }
            } else if notesStore.isLoadingNote {
                VStack(spacing: 12) {
                    ProgressView()
                    Text("Opening note…")
                        .font(.subheadline)
                        .foregroundStyle(PocketTheme.textDim)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(PocketTheme.elevated)
            } else {
                emptyReaderState
            }
        }
        .accessibilityIdentifier("nativeNotes.readerView")
        .task(id: "\(profile.id.uuidString):\(notesStore.activeDocument?.id ?? ""):\(notesStore.activeDocument?.version ?? ""):\(isOnline)") {
            guard !appLock.isLocked,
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
            speechRecognizer.onTranscriptChanged = { recognized, _ in
                guard !appLock.isLocked else { return }
                notesStore.quickAppendDraft = OnDeviceSpeechPolicy.mergeDictatedText(
                    base: dictationBaseText,
                    dictated: recognized
                )
            }
        }
        .onChange(of: speechRecognizer.cloudDisclosureMessage) { _, msg in
            showCloudSpeechAlert = msg != nil
        }
        .onChange(of: appLock.isLocked) { _, locked in
            if locked {
                speechRecognizer.handleAppLock()
                voiceRecorder.discardRecording()
                showingSummarySheet = false
                showingBacklinksPanel = false
                showingBacklinksSheet = false
                showingOutlinePanel = false
                showingOutlineSheet = false
                activeOutlineHeadingID = nil
                highlightedOutlineHeadingID = nil
                showingFindBar = false
                findQuery = ""
                activeFindMatchIndex = -1
                richCopyToast = nil
                pendingQuickEditDocument = nil
                inspectingAnnotation = nil
                showingTranslateSheet = false
                translateInitialText = ""
                translateInitialContext = nil
                showingVersionHistorySheet = false
                summaryManager.clearAll()
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: .pocketAgentNativeNotesSecurityWipe)) { _ in
            inspectingAnnotation = nil
            showingTranslateSheet = false
            translateInitialText = ""
            translateInitialContext = nil
            showingVersionHistorySheet = false
        }
        .onDisappear {
            speechRecognizer.cancel()
            voiceRecorder.discardRecording()
        }
        .alert("On-Device Dictation Unavailable", isPresented: $showCloudSpeechAlert) {
            Button("Use Cloud Dictation") {
                speechRecognizer.dismissCloudDisclosure()
                Task {
                    await speechRecognizer.start(isLocked: appLock.isLocked, allowCloudFallback: true)
                }
            }
            Button("Cancel", role: .cancel) {
                speechRecognizer.dismissCloudDisclosure()
            }
        } message: {
            Text(speechRecognizer.cloudDisclosureMessage ?? "On-device speech recognition is unavailable on this device.")
        }
        .alert(
            "Discard Unsaved Edits?",
            isPresented: Binding(
                get: { pendingQuickEditDocument != nil && !appLock.isLocked },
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
        .sheet(
            isPresented: Binding(
                get: { showingSummarySheet && !appLock.isLocked },
                set: { showingSummarySheet = appLock.isLocked ? false : $0 }
            )
        ) {
            OnDeviceSummarySheet(
                manager: summaryManager,
                appLock: appLock,
                onDismiss: { showingSummarySheet = false }
            )
            .presentationDetents([.medium, .large])
            .presentationDragIndicator(.visible)
        }
        .sheet(
            isPresented: Binding(
                get: { showingBacklinksSheet && !appLock.isLocked },
                set: { showingBacklinksSheet = appLock.isLocked ? false : $0 }
            )
        ) {
            if let doc = notesStore.activeDocument {
                backlinksPanelView(for: doc, isSheet: true)
                    .presentationDetents([.medium, .large])
                    .presentationDragIndicator(.visible)
            }
        }
        .sheet(
            isPresented: Binding(
                get: { showingOutlineSheet && !appLock.isLocked },
                set: { showingOutlineSheet = appLock.isLocked ? false : $0 }
            )
        ) {
            if let doc = notesStore.activeDocument {
                let parsedRich = NativeNoteRichDocumentParser.parse(doc.content)
                let headings = NativeNoteOutlineExtractor.extract(from: doc.content, richDocument: parsedRich)
                outlinePanelView(headings: headings, isSheet: true)
                    .presentationDetents([.medium, .large])
                    .presentationDragIndicator(.visible)
            }
        }
    }

    private func readerDocumentView(for doc: NativeNoteDocument) -> some View {
        let parsedRich = NativeNoteRichDocumentParser.parse(doc.content)
        let outlineHeadings = NativeNoteOutlineExtractor.extract(
            from: doc.content,
            richDocument: parsedRich
        )
        let readFindMatches = showingFindBar
            ? NativeNoteFindEngine.findReadModeMatches(in: parsedRich, query: findQuery)
            : []
        let clampedFindIdx = (activeFindMatchIndex >= 0 && activeFindMatchIndex < readFindMatches.count)
            ? activeFindMatchIndex
            : (readFindMatches.isEmpty ? -1 : 0)
        let activeReadMatch = clampedFindIdx >= 0 ? readFindMatches[clampedFindIdx] : nil

        return VStack(spacing: 0) {
            if showingFindBar {
                SharedNotesFindBar(
                    query: $findQuery,
                    matchCount: readFindMatches.count,
                    activeMatchIndex: clampedFindIdx,
                    isLocked: appLock.isLocked,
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
                        showingFindBar = false
                        findQuery = ""
                        activeFindMatchIndex = -1
                    }
                )
            }

            GeometryReader { geo in
                let canDockSidePanel = geo.size.width >= 700
                HStack(spacing: 0) {
                    ScrollViewReader { proxy in
                        ScrollView {
                            VStack(alignment: .leading, spacing: 14) {
                                documentHeader(
                                    doc,
                                    canDockSidePanel: canDockSidePanel,
                                    outlineCount: outlineHeadings.count
                                )

                                readerBanners(for: doc)

                                if !doc.frontmatter.isEmpty {
                                    frontmatterStrip(doc.frontmatter)
                                }

                                readerLessonStrip(for: doc)

                                readerMarkdownCard(for: doc, activeReadMatch: activeReadMatch)

                                NativeAnnotationsSectionView(
                                    annotationsStore: annotationsStore,
                                    appLock: appLock,
                                    document: doc,
                                    profile: profile,
                                    onAskVaultAI: onAskVaultAI.map { handler in
                                        { promptText in
                                            handler(doc.vaultID, promptText, doc.hostID)
                                        }
                                    }
                                )
                            }
                            .padding(16)
                            .frame(maxWidth: 820, alignment: .leading)
                            .frame(maxWidth: .infinity)
                        }
                        .background(PocketTheme.elevated)
                        .onChange(of: notesStore.activeHeadingAnchor) { _, newAnchor in
                            if let anchor = newAnchor {
                                if let idx = parsedRich.blockIndex(forAnchorSlug: anchor) {
                                    withAnimation(.easeInOut(duration: 0.22)) {
                                        proxy.scrollTo("note-block-\(idx)", anchor: .top)
                                    }
                                } else {
                                    withAnimation(.easeInOut(duration: 0.22)) {
                                        proxy.scrollTo(anchor, anchor: .top)
                                    }
                                }
                            }
                        }
                        .onChange(of: notesStore.scrollTargetNonce) { _, _ in
                            scrollToTargetLineIfNeeded(doc: doc, proxy: proxy)
                        }
                        .onChange(of: doc.id) { _, _ in
                            findQuery = ""
                            activeFindMatchIndex = -1
                            showingFindBar = false
                            activeOutlineHeadingID = nil
                            highlightedOutlineHeadingID = nil
                            scrollToTargetLineIfNeeded(doc: doc, proxy: proxy)
                        }
                        .onChange(of: outlineJumpNonce) { _, _ in
                            guard let targetID = activeOutlineHeadingID else { return }
                            let targetBlock = parsedRich.blockIndex(forHeadingID: targetID)
                            withAnimation(.easeInOut(duration: 0.22)) {
                                if let targetBlock {
                                    proxy.scrollTo("note-block-\(targetBlock)", anchor: .top)
                                } else {
                                    proxy.scrollTo(targetID, anchor: .top)
                                }
                            }
                        }
                        .onChange(of: findQuery) { _, _ in
                            activeFindMatchIndex = readFindMatches.isEmpty ? -1 : 0
                            if let first = readFindMatches.first {
                                withAnimation(.easeInOut(duration: 0.18)) {
                                    proxy.scrollTo("note-block-\(first.blockIndex)", anchor: .center)
                                }
                            }
                        }
                        .onChange(of: findScrollNonce) { _, _ in
                            if let match = activeReadMatch {
                                withAnimation(.easeInOut(duration: 0.18)) {
                                    proxy.scrollTo("note-block-\(match.blockIndex)", anchor: .center)
                                }
                            }
                        }
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)

                    if canDockSidePanel && showingOutlinePanel {
                        Divider()
                        outlinePanelView(headings: outlineHeadings, isSheet: false)
                            .frame(width: 260)
                    } else if canDockSidePanel && showingBacklinksPanel {
                        Divider()
                        backlinksPanelView(for: doc, isSheet: false)
                            .frame(width: 280)
                    }
                }
            }

            quickAppendBar(for: doc)
        }
    }

    private func attachTier2Sheets<Content: View>(to content: Content) -> some View {
        content
        .sheet(item: Binding(
            get: { appLock.isLocked ? nil : inspectingAnnotation },
            set: { inspectingAnnotation = appLock.isLocked ? nil : $0 }
        )) { ann in
            if let doc = notesStore.activeDocument {
                SharedNotesAnnotationInspectSheet(
                    annotationsStore: annotationsStore,
                    annotation: ann,
                    document: doc,
                    profile: profile,
                    isLocked: appLock.isLocked,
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
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
            }
        }
        .sheet(
            isPresented: Binding(
                get: { showingTranslateSheet && !appLock.isLocked },
                set: {
                    showingTranslateSheet = appLock.isLocked ? false : $0
                    if !$0 {
                        translateStore.clearAll()
                    }
                }
            )
        ) {
            SharedNotesTranslateSheet(
                translateStore: translateStore,
                annotationsStore: annotationsStore,
                profile: profile,
                document: notesStore.activeDocument,
                initialText: translateInitialText,
                initialContext: translateInitialContext,
                isLocked: appLock.isLocked,
                isOnline: isOnline,
                onDismiss: {
                    showingTranslateSheet = false
                    translateStore.clearAll()
                }
            )
            .presentationDetents([.medium, .large])
            .presentationDragIndicator(.visible)
        }
        .sheet(
            isPresented: Binding(
                get: { showingVersionHistorySheet && !appLock.isLocked },
                set: {
                    showingVersionHistorySheet = appLock.isLocked ? false : $0
                    if !$0 {
                        tier2Store.clearVersionHistoryState()
                    }
                }
            )
        ) {
            if let doc = notesStore.activeDocument {
                SharedNotesVersionHistorySheet(
                    tier2Store: tier2Store,
                    profile: profile,
                    vaultID: doc.vaultID,
                    vaultName: doc.vaultName ?? notesStore.activeVault?.name ?? doc.vaultID,
                    hostID: doc.hostID,
                    notePath: doc.path,
                    isLocked: appLock.isLocked,
                    hasUnsavedLocalDraft: editorStore.matches(document: doc) && editorStore.hasUnsavedChanges,
                    nativeDiffViewerBuilder: { compare, onCloseDiff in
                        AnyView(
                            NativeVersionDiffHostView(
                                compare: compare,
                                vaultID: doc.vaultID,
                                vaultName: doc.vaultName ?? notesStore.activeVault?.name ?? doc.vaultID,
                                hostID: doc.hostID,
                                profile: profile,
                                appLock: appLock,
                                onDismiss: onCloseDiff
                            )
                        )
                    },
                    onVersionRestored: { confirmedDiscardDraft in
                        Task {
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
                        showingVersionHistorySheet = false
                        tier2Store.clearVersionHistoryState()
                    }
                )
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
            }
        }
    }

    @ViewBuilder
    private func readerBanners(for doc: NativeNoteDocument) -> some View {
        if let conflict = notesStore.conflictBannerMessage {
            bannerCard(
                icon: "exclamationmark.triangle.fill",
                tint: PocketTheme.warn,
                message: conflict,
                identifier: "nativeNotes.conflictBanner"
            )
        } else if let err = notesStore.errorMessage ?? speechRecognizer.errorMessage ?? voiceRecorder.errorMessage {
            bannerCard(
                icon: "exclamationmark.circle.fill",
                tint: PocketTheme.danger,
                message: err,
                identifier: "nativeNotes.errorBanner"
            )
        } else if let toast = richCopyToast {
            bannerCard(
                icon: "checkmark.circle.fill",
                tint: PocketTheme.ok,
                message: toast,
                identifier: "nativeNotes.copyToastBanner"
            )
        } else if let status = notesStore.statusBannerMessage {
            bannerCard(
                icon: notesStore.isOfflineMode ? "wifi.slash" : "checkmark.circle.fill",
                tint: notesStore.isOfflineMode ? PocketTheme.warn : PocketTheme.ok,
                message: status,
                identifier: "nativeNotes.statusBanner"
            )
        }

        if doc.truncated {
            bannerCard(
                icon: "info.circle.fill",
                tint: PocketTheme.warn,
                message: "Long note truncated to fit offline cache limits. Reconnect or open Full Editor to view all content.",
                identifier: "nativeNotes.truncatedBanner"
            )
        }
    }

    @ViewBuilder
    private func readerLessonStrip(for doc: NativeNoteDocument) -> some View {
        if tier2Store.matchesLessonContext(vaultID: doc.vaultID, path: doc.path),
           let lessonCtx = tier2Store.lessonContext,
           lessonCtx.shouldShowLessonHeaderStrip {
            SharedNotesLessonHeaderStrip(
                context: lessonCtx,
                isUpdatingMastery: tier2Store.isUpdatingMastery,
                conflictMessage: tier2Store.masteryConflictMessage,
                errorMessage: tier2Store.masteryErrorMessage,
                isLocked: appLock.isLocked,
                isOnline: isOnline && !doc.isOfflineFallback,
                onSelectMastery: { level in
                    Task {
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
                            HapticsManager.shared.trigger(.success, isLocked: appLock.isLocked)
                        } else if case .versionConflict = outcome {
                            HapticsManager.shared.trigger(.warning, isLocked: appLock.isLocked)
                        }
                    }
                },
                onNavigateNote: { targetPath in
                    Task {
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
    }

    private func readerMarkdownCard(
        for doc: NativeNoteDocument,
        activeReadMatch: NativeNoteReadFindMatch?
    ) -> some View {
        NativeNoteMarkdownView(
            markdown: doc.content,
            inFlightCheckboxLines: notesStore.inFlightCheckboxLines,
            isInteractiveCheckboxesEnabled: !appLock.isLocked && !NativeNotesPathPolicy.isForbiddenSystemPath(doc.path),
            isLocked: appLock.isLocked,
            highlightedLine: notesStore.activeScrollTargetLine,
            highlightedHeadingID: highlightedOutlineHeadingID,
            findQuery: showingFindBar ? findQuery : "",
            activeFindMatch: activeReadMatch,
            richContext: SharedNoteRichContext(
                profile: profile,
                cookieProvider: imageCookieProvider,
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
                    Task {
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
                Task {
                    let outcome = await notesStore.toggleCheckbox(line: line, profile: profile)
                    if case .toggled = outcome {
                        HapticsManager.shared.trigger(.success, isLocked: appLock.isLocked)
                    } else if case .versionConflict = outcome {
                        HapticsManager.shared.trigger(.warning, isLocked: appLock.isLocked)
                    }
                }
            },
            onTapWikilink: { rawInner in
                Task {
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
            },
            onTapTag: onTapTag,
            onCopyRichSource: { source, message in
                NotesPlatform.copyToPasteboard(source, isLocked: appLock.isLocked)
                HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                richCopyToast = message
                Task { @MainActor in
                    try? await Task.sleep(for: .milliseconds(1600))
                    if richCopyToast == message {
                        richCopyToast = nil
                    }
                }
            },
            onTapAnnotation: { ann in
                guard !appLock.isLocked else { return }
                HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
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
        .padding(16)
        .background(PocketTheme.background, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .stroke(PocketTheme.border, lineWidth: 1)
        )
    }

    private func openTranslateSheet(
        text: String,
        context: NativeNoteTranslateContext?,
        for doc: NativeNoteDocument
    ) {
        guard !appLock.isLocked,
              AppLockPolicy.allowsNativeNotesTranslate(isLocked: appLock.isLocked) else { return }
        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
        translateInitialText = text
        translateInitialContext = context ?? NativeNoteTranslateContext(articleTitle: doc.title)
        showingTranslateSheet = true
    }

    private func handleAskVaultAIFromPassage(_ passage: String, in doc: NativeNoteDocument) {
        guard !appLock.isLocked else { return }
        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
        let clipped = String(passage.trimmingCharacters(in: .whitespacesAndNewlines).prefix(800))
        if let onAskVaultAIWithContext {
            let sel = NativeNoteSelectionContext(text: clipped)
            onAskVaultAIWithContext(nil, sel)
        } else {
            let prompt = "Regarding this passage in \(doc.path):\n> \(clipped)\n\n"
            onAskVaultAI?(doc.vaultID, prompt, doc.hostID)
        }
    }

    private func outlinePanelView(headings: [NativeNoteOutlineHeading], isSheet: Bool) -> some View {
        SharedNotesOutlinePanel(
            headings: headings,
            activeHeadingID: activeOutlineHeadingID,
            isLocked: appLock.isLocked,
            isSheet: isSheet,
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
                if isSheet {
                    showingOutlineSheet = false
                } else {
                    withAnimation(.easeInOut(duration: 0.16)) {
                        showingOutlinePanel = false
                    }
                }
            }
        )
    }

    private func backlinksPanelView(for doc: NativeNoteDocument, isSheet: Bool) -> some View {
        SharedNotesBacklinksPanel(
            backlinks: notesStore.backlinksSnapshot,
            localLinks: notesStore.localLinksSnapshot,
            isLoading: notesStore.isLoadingBacklinks,
            errorMessage: notesStore.backlinksErrorMessage,
            isLocked: appLock.isLocked,
            isSheet: isSheet,
            onSelectMention: { sourcePath, line in
                if isSheet {
                    showingBacklinksSheet = false
                }
                Task {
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
                Task {
                    await notesStore.loadBacklinksAndLinks(
                        profile: profile,
                        notePath: doc.path,
                        isOnline: isOnline
                    )
                }
            },
            onClose: {
                if isSheet {
                    showingBacklinksSheet = false
                } else {
                    withAnimation(.easeInOut(duration: 0.16)) {
                        showingBacklinksPanel = false
                    }
                }
            }
        )
    }

    private func scrollToTargetLineIfNeeded(doc: NativeNoteDocument, proxy: ScrollViewProxy) {
        guard let targetLine = notesStore.activeScrollTargetLine else { return }
        let parsed = NativeNoteRichDocumentParser.parse(doc.content)
        guard let blockIdx = parsed.blockIndex(forLine: targetLine) else { return }
        withAnimation(.easeInOut(duration: 0.22)) {
            proxy.scrollTo("note-block-\(blockIdx)", anchor: .center)
        }
    }

    // MARK: - Document Header & Actions

    private func documentHeader(
        _ doc: NativeNoteDocument,
        canDockSidePanel: Bool,
        outlineCount: Int
    ) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            // Back / Forward history + clickable folder/note breadcrumbs (PA-457)
            SharedNotesBreadcrumbBar(
                vaultName: doc.vaultName ?? notesStore.activeVault?.name,
                notePath: doc.path,
                canGoBack: notesStore.canNavigateBack,
                canGoForward: notesStore.canNavigateForward,
                isLocked: appLock.isLocked,
                onBack: {
                    Task {
                        await notesStore.navigateBack(profile: profile, isOnline: isOnline)
                    }
                },
                onForward: {
                    Task {
                        await notesStore.navigateForward(profile: profile, isOnline: isOnline)
                    }
                },
                onSelectFolder: { folderPath in
                    onSelectBreadcrumbFolder?(folderPath)
                }
            )
            .background {
                // Hardware keyboard shortcuts (⌘[, ⌘], ⌘F) on iPad/iOS external keyboards
                ZStack {
                    Button("") {
                        guard !appLock.isLocked, notesStore.canNavigateBack else { return }
                        Task { await notesStore.navigateBack(profile: profile, isOnline: isOnline) }
                    }
                    .keyboardShortcut("[", modifiers: [.command])

                    Button("") {
                        guard !appLock.isLocked, notesStore.canNavigateForward else { return }
                        Task { await notesStore.navigateForward(profile: profile, isOnline: isOnline) }
                    }
                    .keyboardShortcut("]", modifiers: [.command])

                    Button("") {
                        guard !appLock.isLocked else { return }
                        showingFindBar = true
                    }
                    .keyboardShortcut("f", modifiers: [.command])
                }
                .opacity(0.001)
                .frame(width: 0, height: 0)
                .accessibilityHidden(true)
            }

            HStack(spacing: 8) {
                if let badge = resolvedColorBadge {
                    HostColorBadgePill(badge: badge, compact: true)
                }

                if doc.isOfflineFallback {
                    Label("Offline Cache", systemImage: "wifi.slash")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(PocketTheme.warn)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3)
                        .background(PocketTheme.warn.opacity(0.14), in: Capsule())
                }

                Spacer(minLength: 4)

                // Toggle Read -> Native Markdown Quick Edit (PA-402)
                if !doc.isOfflineFallback
                    && !NativeNotesPathPolicy.isForbiddenSystemPath(doc.path)
                    && NativeNotesPathPolicy.isMarkdownPath(doc.path) {
                    Button {
                        HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                        if editorStore.isEditing && !editorStore.matches(document: doc) && editorStore.hasUnsavedChanges {
                            pendingQuickEditDocument = doc
                        } else {
                            _ = editorStore.beginEditing(document: doc)
                        }
                    } label: {
                        Label("Quick Edit", systemImage: "square.and.pencil")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(PocketTheme.accent)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .frame(minHeight: 44)
                            .background(PocketTheme.accent.opacity(0.12), in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .pocketPointerEffect(.lift, in: Capsule())
                    .accessibilityIdentifier("nativeNotes.quickEditButton")
                }

                // Persistent 1-tap Full Editor / Ink handoff to exact note path in pre-warmed WebView
                Button {
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    onOpenFullEditor(doc.fullWebHashRoute)
                } label: {
                    Label("Full Editor / Ink", systemImage: "pencil.and.scribble")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 11)
                        .padding(.vertical, 6)
                        .frame(minHeight: 44)
                        .background(PocketTheme.accent, in: Capsule())
                }
                .buttonStyle(.plain)
                .pocketPointerEffect(.lift, in: Capsule())
                .accessibilityIdentifier("nativeNotes.openFullEditorButton")
            }

            Text(doc.title)
                .font(.title2.weight(.bold))
                .foregroundStyle(PocketTheme.text)
                .textSelection(.enabled)
                .accessibilityIdentifier("nativeNotes.noteTitle")

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    SharedNotesOutlineTriggerButton(
                        headingCount: outlineCount,
                        isActive: canDockSidePanel ? showingOutlinePanel : showingOutlineSheet,
                        isLocked: appLock.isLocked,
                        action: {
                            if canDockSidePanel {
                                withAnimation(.easeInOut(duration: 0.16)) {
                                    showingOutlinePanel.toggle()
                                    if showingOutlinePanel { showingBacklinksPanel = false }
                                }
                            } else {
                                showingOutlineSheet = true
                            }
                        }
                    )
                    .keyboardShortcut("o", modifiers: [.command, .shift])

                    Button {
                        guard !appLock.isLocked else { return }
                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                        withAnimation(.easeInOut(duration: 0.15)) {
                            showingFindBar.toggle()
                            if !showingFindBar {
                                findQuery = ""
                                activeFindMatchIndex = -1
                            }
                        }
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "magnifyingglass")
                                .font(.caption.weight(.semibold))
                            Text("Find")
                                .font(.caption.weight(.semibold))
                        }
                        .foregroundStyle(showingFindBar ? Color.white : PocketTheme.accent)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .frame(minWidth: 44, minHeight: 44)
                        .background(
                            showingFindBar ? PocketTheme.accent : PocketTheme.accent.opacity(0.10),
                            in: Capsule()
                        )
                        .contentShape(Capsule())
                    }
                    .buttonStyle(.plain)
                    .pocketPointerEffect(.highlight, in: Capsule())
                    .accessibilityLabel("Find in note")
                    .accessibilityIdentifier("nativeNotes.findButton")

                    if !doc.isOfflineFallback && NativeNotesPathPolicy.isMarkdownPath(doc.path) {
                        SharedNotesBacklinksTriggerButton(
                            linkedCount: notesStore.backlinksSnapshot?.linkedCount ?? 0,
                            unlinkedCount: notesStore.backlinksSnapshot?.unlinkedCount ?? 0,
                            outgoingCount: notesStore.localLinksSnapshot?.outgoingCount ?? 0,
                            isLoading: notesStore.isLoadingBacklinks,
                            isActive: canDockSidePanel ? showingBacklinksPanel : showingBacklinksSheet,
                            isLocked: appLock.isLocked,
                            action: {
                                if canDockSidePanel {
                                    withAnimation(.easeInOut(duration: 0.16)) {
                                        showingBacklinksPanel.toggle()
                                        if showingBacklinksPanel { showingOutlinePanel = false }
                                    }
                                } else {
                                    showingBacklinksSheet = true
                                }
                            }
                        )
                        .keyboardShortcut("b", modifiers: [.command, .shift])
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
                            HStack(spacing: 4) {
                                Image(systemName: "globe")
                                    .font(.caption.weight(.semibold))
                                Text("Translate")
                                    .font(.caption.weight(.semibold))
                            }
                            .foregroundStyle(PocketTheme.accent)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .frame(minWidth: 44, minHeight: 44)
                            .background(PocketTheme.accent.opacity(0.10), in: Capsule())
                            .contentShape(Capsule())
                        }
                        .buttonStyle(.plain)
                        .disabled(appLock.isLocked || !isOnline)
                        .accessibilityLabel("Translate note or passage")
                        .accessibilityIdentifier("nativeNotes.translateButton")

                        Button {
                            guard !appLock.isLocked else { return }
                            HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                            showingVersionHistorySheet = true
                        } label: {
                            HStack(spacing: 4) {
                                Image(systemName: "clock.arrow.circlepath")
                                    .font(.caption.weight(.semibold))
                                Text("History")
                                    .font(.caption.weight(.semibold))
                            }
                            .foregroundStyle(PocketTheme.accent)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .frame(minWidth: 44, minHeight: 44)
                            .background(PocketTheme.accent.opacity(0.10), in: Capsule())
                            .contentShape(Capsule())
                        }
                        .buttonStyle(.plain)
                        .disabled(appLock.isLocked || !isOnline)
                        .accessibilityLabel("File version history")
                        .accessibilityIdentifier("nativeNotes.versionHistoryButton")
                    }

                    if let mastery = doc.mastery {
                        Label("L\(mastery) \(OfflineCachedNote.masteryDisplayName(for: mastery))", systemImage: "graduationcap.fill")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(mastery >= 3 ? PocketTheme.ok : PocketTheme.accent)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(PocketTheme.background, in: Capsule())
                            .overlay(Capsule().stroke(PocketTheme.border, lineWidth: 1))
                    }

                    if let onStartFlashcardStudy {
                        Button {
                            HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                            onStartFlashcardStudy()
                        } label: {
                            Label("Flashcards", systemImage: "rectangle.stack.fill")
                                .font(.caption.weight(.semibold))
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .tint(PocketTheme.accent)
                        .accessibilityIdentifier("nativeNotes.studyFlashcardsButton")
                    }

                    if summaryManager.shouldShowAction(isLocked: appLock.isLocked),
                       doc.content.trimmingCharacters(in: .whitespacesAndNewlines).count >= OnDeviceSummaryConfig.minInputChars {
                        Button {
                            guard summaryManager.summarize(
                                rawText: doc.content,
                                kind: .voiceNote,
                                sourceTitle: doc.title,
                                isLocked: appLock.isLocked
                            ) else { return }
                            HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                            showingSummarySheet = true
                        } label: {
                            Label("Summarize", systemImage: "sparkles")
                                .font(.caption.weight(.semibold))
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .tint(PocketTheme.accent)
                        .accessibilityIdentifier("nativeNotes.summarizeButton")
                    }

                    if let onShareRouteQR,
                       case .success(let qrPayload) = RouteHandoffQRBuilder.build(
                           profile: profile,
                           hashRoute: doc.fullWebHashRoute
                       ) {
                        Button {
                            guard AppLockPolicy.allowsRouteHandoffQR(isLocked: appLock.isLocked) else { return }
                            HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                            onShareRouteQR(qrPayload, profile.name, resolvedColorBadge)
                        } label: {
                            Image(systemName: "qrcode")
                                .font(.caption.weight(.semibold))
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .accessibilityLabel("Share Note QR")
                        .accessibilityIdentifier("nativeNotes.shareQRButton")
                    }
                }
            }
        }
    }

    private func frontmatterStrip(_ fm: NativeNoteFrontmatter) -> some View {
        SharedNotesFrontmatterStrip(frontmatter: fm, maxProperties: 6, onTapTag: onTapTag)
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
            onDismiss: { notesStore.dismissBanners() }
        )
    }

    // MARK: - Quick Append Bullet / Voice Note Bar

    private func quickAppendBar(for doc: NativeNoteDocument) -> some View {
        VStack(spacing: 6) {
            if voiceRecorder.isRecording {
                HStack(spacing: 8) {
                    Circle()
                        .fill(PocketTheme.danger)
                        .frame(width: 8, height: 8)
                    Text("Recording voice note · \(voiceRecorder.formattedElapsed)")
                        .font(.caption.weight(.semibold).monospacedDigit())
                        .foregroundStyle(PocketTheme.text)
                    Spacer()
                    Button("Stop") {
                        voiceRecorder.stopRecording()
                    }
                    .font(.caption.weight(.semibold))
                    .buttonStyle(.borderedProminent)
                    .controlSize(.mini)
                    .tint(PocketTheme.danger)
                }
                .padding(.horizontal, 12)
                .padding(.top, 6)
            } else if let memo = voiceRecorder.recordedMemo {
                HStack(spacing: 8) {
                    Image(systemName: "waveform.circle.fill")
                        .foregroundStyle(PocketTheme.accent)
                    Text("Voice note ready (\(VoiceMemoLevelNormalizer.formatDuration(memo.durationSeconds)))")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(PocketTheme.text)
                    Spacer()
                    Button("Discard", role: .destructive) {
                        voiceRecorder.discardRecording()
                    }
                    .font(.caption2.weight(.semibold))
                }
                .padding(.horizontal, 12)
                .padding(.top, 6)
            } else if speechRecognizer.isListening {
                HStack(spacing: 8) {
                    Image(systemName: "mic.fill")
                        .foregroundStyle(PocketTheme.accent)
                    Text(speechRecognizer.isOnDeviceActive ? "Listening on device…" : "Listening (cloud)…")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(PocketTheme.accent)
                    Spacer()
                    Button("Done") {
                        speechRecognizer.stop()
                    }
                    .font(.caption.weight(.semibold))
                }
                .padding(.horizontal, 12)
                .padding(.top, 6)
            }

            HStack(spacing: 8) {
                // On-device speech dictation button
                Button {
                    guard !appLock.isLocked else { return }
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    if speechRecognizer.isListening {
                        speechRecognizer.stop()
                    } else {
                        dictationBaseText = notesStore.quickAppendDraft
                        Task {
                            await speechRecognizer.start(isLocked: appLock.isLocked)
                        }
                    }
                } label: {
                    Image(systemName: speechRecognizer.isListening ? "mic.fill" : "mic")
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(speechRecognizer.isListening ? .white : PocketTheme.accent)
                        .frame(width: 34, height: 34)
                        .background(
                            speechRecognizer.isListening ? PocketTheme.accent : PocketTheme.accent.opacity(0.10),
                            in: Circle()
                        )
                }
                .buttonStyle(.plain)
                .disabled(appLock.isLocked || voiceRecorder.isRecording)
                .accessibilityLabel(speechRecognizer.isListening ? "Stop dictation" : "Dictate bullet")
                .accessibilityIdentifier("nativeNotes.dictateButton")

                // Voice memo attachment button
                Button {
                    guard !appLock.isLocked else { return }
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    if voiceRecorder.isRecording {
                        voiceRecorder.stopRecording()
                    } else {
                        Task {
                            await voiceRecorder.startRecording(isLocked: appLock.isLocked)
                        }
                    }
                } label: {
                    Image(systemName: voiceRecorder.isRecording ? "stop.circle.fill" : "waveform")
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(voiceRecorder.isRecording ? PocketTheme.danger : PocketTheme.textDim)
                        .frame(width: 34, height: 34)
                        .background(PocketTheme.elevated, in: Circle())
                }
                .buttonStyle(.plain)
                .disabled(appLock.isLocked || speechRecognizer.isListening)
                .accessibilityLabel(voiceRecorder.isRecording ? "Stop voice note" : "Record voice note")
                .accessibilityIdentifier("nativeNotes.voiceMemoButton")

                TextField("Append bullet to Daily Note…", text: $notesStore.quickAppendDraft, axis: .vertical)
                    .lineLimit(1...3)
                    .font(.subheadline)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .background(PocketTheme.elevated, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 18, style: .continuous)
                            .stroke(PocketTheme.border, lineWidth: 1)
                    )
                    .accessibilityIdentifier("nativeNotes.quickAppendField")

                let hasContent = !notesStore.quickAppendDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    || voiceRecorder.recordedMemo != nil
                Button {
                    submitQuickAppend()
                } label: {
                    if notesStore.isAppendingQuickNote {
                        ProgressView()
                            .controlSize(.small)
                            .frame(width: 34, height: 34)
                    } else {
                        Image(systemName: "arrow.up.circle.fill")
                            .font(.system(size: 28))
                            .foregroundStyle(hasContent ? PocketTheme.accent : PocketTheme.borderStrong)
                    }
                }
                .buttonStyle(.plain)
                .disabled(!hasContent || notesStore.isAppendingQuickNote || appLock.isLocked || voiceRecorder.isRecording)
                .accessibilityLabel("Append bullet to Daily Note")
                .accessibilityIdentifier("nativeNotes.quickAppendButton")
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
        }
        .background(PocketTheme.background)
        .overlay(Divider(), alignment: .top)
    }

    private func submitQuickAppend() {
        guard !appLock.isLocked else { return }
        if speechRecognizer.isListening {
            speechRecognizer.stop()
        }
        var stagedAttachments: [CaptureAttachmentPayload] = []
        let committedMemoID = voiceRecorder.recordedMemo?.id
        if let payload = try? voiceRecorder.loadAttachmentPayload() {
            stagedAttachments.append(payload)
        }

        let textToSend = notesStore.quickAppendDraft
        Task {
            let outcome = await notesStore.appendQuickNote(
                text: textToSend,
                attachments: stagedAttachments,
                profile: profile,
                captureQueue: sharedCoordinator.queueStore,
                isOnline: isOnline
            )
            switch outcome {
            case .savedOnline:
                HapticsManager.shared.trigger(.success, isLocked: appLock.isLocked)
                if let committedMemoID {
                    voiceRecorder.cleanupCommittedMemo(id: committedMemoID)
                }
            case .queuedOffline:
                HapticsManager.shared.trigger(.success, isLocked: appLock.isLocked)
                if let committedMemoID {
                    voiceRecorder.cleanupCommittedMemo(id: committedMemoID)
                }
                sharedCoordinator.refreshPendingCounts(forActiveProfileID: profile.id)
                if isOnline && !stagedAttachments.isEmpty {
                    await sharedCoordinator.flushCaptureQueue(for: profile, forceRetry: false)
                }
            case .unauthorized, .failed, .retryableFailure:
                HapticsManager.shared.trigger(.error, isLocked: appLock.isLocked)
            }
        }
    }

    private var emptyReaderState: some View {
        VStack(spacing: 12) {
            Image(systemName: "doc.text.magnifyingglass")
                .font(.system(size: 36))
                .foregroundStyle(PocketTheme.textDim)
            Text("Select a note to read")
                .font(.headline)
                .foregroundStyle(PocketTheme.text)
            Text("Browse the folder tree or search notes for instant native Markdown reading, live checkboxes, wikilinks, and 1-tap Full Editor handoff.")
                .font(.caption)
                .foregroundStyle(PocketTheme.textDim)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 320)
        }
        .padding(24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(PocketTheme.elevated)
        .accessibilityIdentifier("nativeNotes.emptyReaderState")
    }
}

/// Hosts `NativeDiffViewerView` backed by a preloaded `NativePreloadedVersionDiffService`
/// so File Version History Compare reuses the native unified/side-by-side diff viewer (`PA-459`).
private struct NativeVersionDiffHostView: View {
    @StateObject private var diffStore: NativeDiffViewerStore
    @ObservedObject var appLock: AppLockManager
    let profile: ServerProfile
    let request: DiffViewerOpenRequest
    let onDismiss: () -> Void

    init(
        compare: NativeDocVersionCompareSnapshot,
        vaultID: String,
        vaultName: String,
        hostID: String?,
        profile: ServerProfile,
        appLock: AppLockManager,
        onDismiss: @escaping () -> Void
    ) {
        _diffStore = StateObject(
            wrappedValue: NativeDiffViewerStore(
                service: NativePreloadedVersionDiffService(compare: compare, vaultName: vaultName)
            )
        )
        self.appLock = appLock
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
        NativeDiffViewerView(
            diffStore: diffStore,
            appLock: appLock,
            profile: profile,
            request: request,
            onAskAgent: { _ in .unavailable("Switch to Vault Chat to ask about this version.") },
            lockedTab: .diff,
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
