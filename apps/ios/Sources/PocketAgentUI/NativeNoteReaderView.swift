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
    public let onToggleCheckbox: ((Int) -> Void)?
    public let onTapWikilink: ((String) -> Void)?
    public let onTapTag: ((String) -> Void)?

    public init(
        markdown: String,
        inFlightCheckboxLines: Set<Int> = [],
        isInteractiveCheckboxesEnabled: Bool = true,
        isLocked: Bool = false,
        highlightedLine: Int? = nil,
        onToggleCheckbox: ((Int) -> Void)? = nil,
        onTapWikilink: ((String) -> Void)? = nil,
        onTapTag: ((String) -> Void)? = nil
    ) {
        self.markdown = markdown
        self.inFlightCheckboxLines = inFlightCheckboxLines
        self.isInteractiveCheckboxesEnabled = isInteractiveCheckboxesEnabled
        self.isLocked = isLocked
        self.highlightedLine = highlightedLine
        self.onToggleCheckbox = onToggleCheckbox
        self.onTapWikilink = onTapWikilink
        self.onTapTag = onTapTag
    }

    public var body: some View {
        SharedNoteMarkdownView(
            markdown: markdown,
            inFlightCheckboxLines: inFlightCheckboxLines,
            isInteractiveCheckboxesEnabled: isInteractiveCheckboxesEnabled,
            isLocked: isLocked,
            highlightedLine: highlightedLine,
            onToggleCheckbox: onToggleCheckbox,
            onTapWikilink: onTapWikilink,
            onTapTag: onTapTag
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

    @State private var showingSummarySheet = false
    @State private var showingBacklinksPanel = false
    @State private var showingBacklinksSheet = false
    @State private var dictationBaseText = ""
    @State private var showCloudSpeechAlert = false
    @State private var pendingQuickEditDocument: NativeNoteDocument?

    public init(
        notesStore: NativeNotesBrowserStore,
        editorStore: NativeNoteEditorStore,
        annotationsStore: NativeAnnotationsStore,
        appLock: AppLockManager,
        profile: ServerProfile,
        isOnline: Bool,
        onOpenFullEditor: @escaping (String) -> Void,
        onStartFlashcardStudy: (() -> Void)? = nil,
        onShareRouteQR: ((RouteHandoffQRPayload, String, HostColorBadgeInfo?) -> Void)? = nil,
        onTapTag: ((String) -> Void)? = nil,
        onAskVaultAI: ((String, String, String?) -> Void)? = nil
    ) {
        self.notesStore = notesStore
        self.editorStore = editorStore
        self.annotationsStore = annotationsStore
        self.appLock = appLock
        self.profile = profile
        self.isOnline = isOnline
        self.onOpenFullEditor = onOpenFullEditor
        self.onStartFlashcardStudy = onStartFlashcardStudy
        self.onShareRouteQR = onShareRouteQR
        self.onTapTag = onTapTag
        self.onAskVaultAI = onAskVaultAI
    }

    private var resolvedColorBadge: HostColorBadgeInfo? {
        HostColorTagResolver.resolveBadge(
            for: profile,
            hostID: notesStore.activeVault?.hostID
        )
    }

    public var body: some View {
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
                        }
                    )
                } else {
                    GeometryReader { geo in
                        let canDockBacklinks = geo.size.width >= 700
                        HStack(spacing: 0) {
                            ScrollViewReader { proxy in
                                ScrollView {
                                    VStack(alignment: .leading, spacing: 14) {
                                        documentHeader(doc, canDockBacklinks: canDockBacklinks)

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

                                        if !doc.frontmatter.isEmpty {
                                            frontmatterStrip(doc.frontmatter)
                                        }

                                        NativeNoteMarkdownView(
                                            markdown: doc.content,
                                            inFlightCheckboxLines: notesStore.inFlightCheckboxLines,
                                            isInteractiveCheckboxesEnabled: !appLock.isLocked && !NativeNotesPathPolicy.isForbiddenSystemPath(doc.path),
                                            isLocked: appLock.isLocked,
                                            highlightedLine: notesStore.activeScrollTargetLine,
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
                                            onTapTag: onTapTag
                                        )
                                        .padding(16)
                                        .background(PocketTheme.background, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                                        .overlay(
                                            RoundedRectangle(cornerRadius: 14, style: .continuous)
                                                .stroke(PocketTheme.border, lineWidth: 1)
                                        )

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
                                        withAnimation(.easeInOut(duration: 0.22)) {
                                            proxy.scrollTo(anchor, anchor: .top)
                                        }
                                    }
                                }
                                .onChange(of: notesStore.scrollTargetNonce) { _, _ in
                                    scrollToTargetLineIfNeeded(doc: doc, proxy: proxy)
                                }
                                .onChange(of: doc.id) { _, _ in
                                    scrollToTargetLineIfNeeded(doc: doc, proxy: proxy)
                                }
                            }
                            .frame(maxWidth: .infinity, maxHeight: .infinity)

                            if canDockBacklinks && showingBacklinksPanel {
                                Divider()
                                backlinksPanelView(for: doc, isSheet: false)
                                    .frame(width: 280)
                            }
                        }
                    }

                    quickAppendBar(for: doc)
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
                  let doc = notesStore.activeDocument,
                  !doc.isOfflineFallback else {
                annotationsStore.clearAll()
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
            _ = await (annTask, blTask)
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
                pendingQuickEditDocument = nil
                summaryManager.clearAll()
            }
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
        let parsed = NativeNoteMarkdownParser.parse(doc.content)
        guard let blockIdx = parsed.blockIndex(forLine: targetLine) else { return }
        withAnimation(.easeInOut(duration: 0.22)) {
            proxy.scrollTo("note-block-\(blockIdx)", anchor: .center)
        }
    }

    // MARK: - Document Header & Actions

    private func documentHeader(_ doc: NativeNoteDocument, canDockBacklinks: Bool) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                if notesStore.canNavigateBack {
                    Button {
                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                        Task {
                            await notesStore.navigateBack(profile: profile, isOnline: isOnline)
                        }
                    } label: {
                        Label("Back", systemImage: "chevron.left")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(PocketTheme.accent)
                            .padding(.horizontal, 9)
                            .padding(.vertical, 5)
                            .background(PocketTheme.accent.opacity(0.10), in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("nativeNotes.backButton")
                }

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

            HStack(spacing: 8) {
                if let vaultName = doc.vaultName, !vaultName.isEmpty {
                    Text(vaultName)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(PocketTheme.accent)
                }
                Text(doc.path)
                    .font(.caption.monospaced())
                    .foregroundStyle(PocketTheme.textDim)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }

            HStack(spacing: 8) {
                if !doc.isOfflineFallback && NativeNotesPathPolicy.isMarkdownPath(doc.path) {
                    SharedNotesBacklinksTriggerButton(
                        linkedCount: notesStore.backlinksSnapshot?.linkedCount ?? 0,
                        unlinkedCount: notesStore.backlinksSnapshot?.unlinkedCount ?? 0,
                        outgoingCount: notesStore.localLinksSnapshot?.outgoingCount ?? 0,
                        isLoading: notesStore.isLoadingBacklinks,
                        isActive: canDockBacklinks ? showingBacklinksPanel : showingBacklinksSheet,
                        isLocked: appLock.isLocked,
                        action: {
                            if canDockBacklinks {
                                withAnimation(.easeInOut(duration: 0.16)) {
                                    showingBacklinksPanel.toggle()
                                }
                            } else {
                                showingBacklinksSheet = true
                            }
                        }
                    )
                    .keyboardShortcut("b", modifiers: [.command, .shift])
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
#endif
