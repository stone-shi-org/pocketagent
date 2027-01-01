#if canImport(UIKit)
import Foundation
import PhotosUI
import PocketAgentCore
import SwiftUI
import UIKit
import UniformTypeIdentifiers

// MARK: - Syntax-Tinted Markdown UITextView (120 Hz Native Quick-Editor)

struct SyntaxTintedMarkdownTextView: UIViewRepresentable {
    @Binding var text: String
    @Binding var selectionLocationUTF16: Int
    @Binding var selectionLengthUTF16: Int
    let isEditable: Bool
    var colorScheme: ColorScheme = .light
    var findMatches: [NativeNoteFindMatch] = []
    var activeFindMatchIndex: Int = -1
    var findScrollNonce: UInt64 = 0

    func makeCoordinator() -> Coordinator {
        Coordinator(parent: self)
    }

    func makeUIView(context: Context) -> UITextView {
        let tv = UITextView()
        tv.delegate = context.coordinator
        tv.backgroundColor = UIColor(PocketTheme.background)
        tv.textColor = UIColor(PocketTheme.text)
        tv.tintColor = UIColor(PocketTheme.accent)
        tv.font = UIFont.monospacedSystemFont(ofSize: 15, weight: .regular)
        tv.autocapitalizationType = .sentences
        tv.autocorrectionType = .yes
        tv.smartQuotesType = .no
        tv.smartDashesType = .no
        tv.keyboardDismissMode = .interactive
        tv.alwaysBounceVertical = true
        tv.textContainerInset = UIEdgeInsets(top: 14, left: 12, bottom: 24, right: 12)
        tv.accessibilityIdentifier = "nativeNoteEditor.textView"
        tv.isEditable = isEditable
        context.coordinator.lastAppliedColorScheme = colorScheme
        context.coordinator.lastFindSignature = findSignature
        context.coordinator.lastFindScrollNonce = findScrollNonce
        context.coordinator.applySyntaxTinting(to: tv, rawText: text, preserveSelection: false)
        return tv
    }

    private var findSignature: String {
        "\(findMatches.count):\(activeFindMatchIndex):\(findMatches.first?.utf16Location ?? -1):\(findMatches.first?.utf16Length ?? 0)"
    }

    func updateUIView(_ uiView: UITextView, context: Context) {
        context.coordinator.parent = self
        uiView.backgroundColor = UIColor(PocketTheme.background)
        uiView.textColor = UIColor(PocketTheme.text)
        uiView.tintColor = UIColor(PocketTheme.accent)
        let currentFindSig = findSignature
        if context.coordinator.lastAppliedColorScheme != colorScheme
            || context.coordinator.lastFindSignature != currentFindSig {
            context.coordinator.lastAppliedColorScheme = colorScheme
            context.coordinator.lastFindSignature = currentFindSig
            if uiView.markedTextRange == nil {
                context.coordinator.isEditingInternally = true
                context.coordinator.applySyntaxTinting(to: uiView, rawText: text, preserveSelection: true)
                context.coordinator.isEditingInternally = false
            }
        }
        Self.syncFromBinding(
            uiView: uiView,
            coordinator: context.coordinator,
            text: text,
            selectionLocationUTF16: selectionLocationUTF16,
            selectionLengthUTF16: selectionLengthUTF16,
            isEditable: isEditable
        )
        if context.coordinator.lastFindScrollNonce != findScrollNonce {
            context.coordinator.lastFindScrollNonce = findScrollNonce
            if uiView.markedTextRange == nil,
               activeFindMatchIndex >= 0,
               activeFindMatchIndex < findMatches.count {
                let match = findMatches[activeFindMatchIndex]
                let total = (uiView.text as NSString).length
                let loc = max(0, min(total, match.utf16Location))
                let len = max(0, min(total - loc, match.utf16Length))
                let targetRange = NSRange(location: loc, length: len)
                context.coordinator.isEditingInternally = true
                uiView.selectedRange = targetRange
                uiView.scrollRangeToVisible(targetRange)
                context.coordinator.isEditingInternally = false
            }
        }
    }

    @MainActor
    static func syncFromBinding(
        uiView: UITextView,
        coordinator: Coordinator,
        text: String,
        selectionLocationUTF16: Int,
        selectionLengthUTF16: Int,
        isEditable: Bool
    ) {
        uiView.isEditable = isEditable
        let hasMarkedText = uiView.markedTextRange != nil
        // Never overwrite text or selection while CJK / IME marked-text composition is active.
        guard !hasMarkedText else { return }

        if NativeMarkdownIMESyncPolicy.shouldApplyBindingTextUpdate(
            hasMarkedText: hasMarkedText,
            uiViewText: uiView.text ?? "",
            bindingText: text
        ) {
            coordinator.isEditingInternally = true
            defer { coordinator.isEditingInternally = false }
            coordinator.applySyntaxTinting(to: uiView, rawText: text, preserveSelection: true)
            let total = (uiView.text as NSString).length
            let clampedLoc = max(0, min(total, selectionLocationUTF16))
            let clampedLen = max(0, min(total - clampedLoc, selectionLengthUTF16))
            let desired = NSRange(location: clampedLoc, length: clampedLen)
            if uiView.selectedRange != desired {
                uiView.selectedRange = desired
            }
        } else if NativeMarkdownIMESyncPolicy.shouldApplyBindingSelection(
            hasMarkedText: hasMarkedText,
            isEditingInternally: coordinator.isEditingInternally
        ) {
            let total = (uiView.text as NSString).length
            let clampedLoc = max(0, min(total, selectionLocationUTF16))
            let clampedLen = max(0, min(total - clampedLoc, selectionLengthUTF16))
            let desired = NSRange(location: clampedLoc, length: clampedLen)
            if uiView.selectedRange != desired {
                coordinator.isEditingInternally = true
                defer { coordinator.isEditingInternally = false }
                uiView.selectedRange = desired
            }
        }
    }

    @MainActor
    final class Coordinator: NSObject, UITextViewDelegate {
        var parent: SyntaxTintedMarkdownTextView
        var isEditingInternally = false
        var lastAppliedColorScheme: ColorScheme?
        var lastFindSignature: String = ""
        var lastFindScrollNonce: UInt64 = 0

        init(parent: SyntaxTintedMarkdownTextView) {
            self.parent = parent
        }

        func textViewDidChange(_ textView: UITextView) {
            guard textView.markedTextRange == nil else { return }
            isEditingInternally = true
            let raw = textView.text ?? ""
            parent.text = raw
            let sel = textView.selectedRange
            parent.selectionLocationUTF16 = sel.location
            parent.selectionLengthUTF16 = sel.length
            applySyntaxTinting(to: textView, rawText: raw, preserveSelection: true)
            isEditingInternally = false
        }

        func textViewDidChangeSelection(_ textView: UITextView) {
            guard NativeMarkdownIMESyncPolicy.shouldPublishSelectionChange(
                hasMarkedText: textView.markedTextRange != nil,
                isEditingInternally: isEditingInternally
            ) else { return }
            let sel = textView.selectedRange
            if parent.selectionLocationUTF16 != sel.location || parent.selectionLengthUTF16 != sel.length {
                parent.selectionLocationUTF16 = sel.location
                parent.selectionLengthUTF16 = sel.length
            }
        }

        func applySyntaxTinting(to textView: UITextView, rawText: String, preserveSelection: Bool) {
            let previousRange = textView.selectedRange
            let baseFont = UIFont.monospacedSystemFont(ofSize: 15, weight: .regular)
            let boldFont = UIFont.monospacedSystemFont(ofSize: 15, weight: .bold)
            let headingFont = UIFont.systemFont(ofSize: 17, weight: .bold)
            let baseColor = UIColor(PocketTheme.text)
            let accentColor = UIColor(PocketTheme.accent)
            let okColor = UIColor(PocketTheme.ok)
            let mutedColor = UIColor(PocketTheme.textDim)
            let codeBg = UIColor { traits in
                traits.userInterfaceStyle == .dark
                    ? UIColor(red: 0x2C / 255.0, green: 0x2C / 255.0, blue: 0x2E / 255.0, alpha: 1.0)
                    : UIColor(red: 0xF1 / 255.0, green: 0xF5 / 255.0, blue: 0xF9 / 255.0, alpha: 1.0)
            }

            let attributed = NSMutableAttributedString(
                string: rawText,
                attributes: [
                    .font: baseFont,
                    .foregroundColor: baseColor,
                ]
            )

            let ns = rawText as NSString
            let fullLength = ns.length
            var idx = 0
            var inFence = false

            while idx < fullLength {
                let lineRange = ns.lineRange(for: NSRange(location: idx, length: 0))
                let line = ns.substring(with: lineRange)
                let trimmed = line.trimmingCharacters(in: .whitespaces)

                if trimmed.hasPrefix("```") || trimmed.hasPrefix("~~~") {
                    inFence.toggle()
                    attributed.addAttributes([
                        .foregroundColor: accentColor,
                        .font: boldFont,
                        .backgroundColor: codeBg,
                    ], range: lineRange)
                } else if inFence {
                    attributed.addAttributes([
                        .foregroundColor: mutedColor,
                        .backgroundColor: codeBg,
                    ], range: lineRange)
                } else if trimmed.hasPrefix("#") {
                    attributed.addAttributes([
                        .font: headingFont,
                        .foregroundColor: accentColor,
                    ], range: lineRange)
                } else if trimmed.hasPrefix("- [ ]") || trimmed.hasPrefix("* [ ]") {
                    let prefixLen = min(lineRange.length, 6)
                    attributed.addAttribute(
                        .foregroundColor,
                        value: accentColor,
                        range: NSRange(location: lineRange.location, length: prefixLen)
                    )
                } else if trimmed.hasPrefix("- [x]") || trimmed.hasPrefix("- [X]") {
                    attributed.addAttributes([
                        .foregroundColor: okColor,
                    ], range: lineRange)
                } else if trimmed.hasPrefix(">") {
                    attributed.addAttribute(.foregroundColor, value: mutedColor, range: lineRange)
                }

                idx = NSMaxRange(lineRange)
            }

            // Highlight `[[wikilinks]]` and inline `` `code` `` cleanly.
            if let wikiRegex = try? NSRegularExpression(pattern: "\\[\\[[^\\]\\n]+\\]\\]") {
                for match in wikiRegex.matches(in: rawText, range: NSRange(location: 0, length: fullLength)) {
                    attributed.addAttributes([
                        .foregroundColor: accentColor,
                        .font: boldFont,
                    ], range: match.range)
                }
            }
            if let codeRegex = try? NSRegularExpression(pattern: "`[^`\\n]+`") {
                for match in codeRegex.matches(in: rawText, range: NSRange(location: 0, length: fullLength)) {
                    attributed.addAttributes([
                        .backgroundColor: codeBg,
                        .foregroundColor: accentColor,
                    ], range: match.range)
                }
            }

            // Overlay case-insensitive in-note Find highlights (PA-457).
            if !parent.findMatches.isEmpty {
                let inactiveBg = UIColor.systemYellow.withAlphaComponent(0.35)
                let activeBg = UIColor.systemOrange.withAlphaComponent(0.65)
                for match in parent.findMatches {
                    guard match.utf16Location >= 0,
                          match.utf16Location + match.utf16Length <= fullLength else { continue }
                    let bg = (match.index == parent.activeFindMatchIndex) ? activeBg : inactiveBg
                    attributed.addAttribute(.backgroundColor, value: bg, range: match.nsRange)
                }
            }

            textView.attributedText = attributed
            if preserveSelection {
                let clampedLoc = max(0, min(fullLength, previousRange.location))
                let clampedLen = max(0, min(fullLength - clampedLoc, previousRange.length))
                textView.selectedRange = NSRange(location: clampedLoc, length: clampedLen)
            }
        }
    }
}

// MARK: - Native Markdown Quick-Editor View (PA-402)

/// Clean syntax-tinted Markdown quick-editor toggled directly inside `NativeNoteReaderView`
/// (`Read` <-> `Quick Edit`). Supports Headings, `- [ ]` tasks, live `[[wikilink]]`
/// autocomplete from the cached vault index, code fences, on-device voice dictation,
/// and `baseVersion` optimistic concurrency with explicit HTTP 409 conflict resolution.
public struct NativeNoteEditorView: View {
    @Environment(\.colorScheme) private var colorScheme
    @ObservedObject public var editorStore: NativeNoteEditorStore
    @ObservedObject public var notesStore: NativeNotesBrowserStore
    @ObservedObject public var appLock: AppLockManager
    @StateObject private var speechRecognizer = OnDeviceSpeechRecognizer()

    public let profile: ServerProfile
    public let onSaved: (NativeNoteSavedSnapshot) -> Void
    public let onExitEditMode: () -> Void
    public let onOpenFullWebEditor: () -> Void
    public let onRequestTranslate: ((String, NativeNoteTranslateContext?) -> Void)?
    public let onRequestVersionHistory: (() -> Void)?

    @State private var selectionLocationUTF16: Int = 0
    @State private var selectionLengthUTF16: Int = 0
    @State private var dictationBaseText: String = ""
    @State private var dictationInsertLocation: Int = 0
    @State private var showCloudSpeechAlert = false
    @State private var showingConflictCompareSheet = false
    @State private var showingRemoteCompareSheet = false
    @State private var showingDiscardAlert = false
    @State private var showingPhotoPicker = false
    @State private var selectedPhotoItems: [PhotosPickerItem] = []
    @State private var showingCameraPicker = false
    @State private var showingFileImporter = false
    @State private var isDropTargeted = false
    @State private var attachmentErrorMessage: String?
    @State private var showingFindBar = false
    @State private var findQuery: String = ""
    @State private var activeFindMatchIndex: Int = -1
    @State private var findScrollNonce: UInt64 = 0
    @State private var showSplitPreview = false

    private let previewCookieProvider: SessionCookieProvider = ZeroLoadSessionCookieProvider()

    public init(
        editorStore: NativeNoteEditorStore,
        notesStore: NativeNotesBrowserStore,
        appLock: AppLockManager,
        profile: ServerProfile,
        onSaved: @escaping (NativeNoteSavedSnapshot) -> Void,
        onExitEditMode: @escaping () -> Void,
        onOpenFullWebEditor: @escaping () -> Void,
        onRequestTranslate: ((String, NativeNoteTranslateContext?) -> Void)? = nil,
        onRequestVersionHistory: (() -> Void)? = nil
    ) {
        self.editorStore = editorStore
        self.notesStore = notesStore
        self.appLock = appLock
        self.profile = profile
        self.onSaved = onSaved
        self.onExitEditMode = onExitEditMode
        self.onOpenFullWebEditor = onOpenFullWebEditor
        self.onRequestTranslate = onRequestTranslate
        self.onRequestVersionHistory = onRequestVersionHistory
    }

    private var selectedEditorSubstring: String {
        guard selectionLengthUTF16 > 0 else { return "" }
        let ns = editorStore.draftText as NSString
        let loc = max(0, min(ns.length, selectionLocationUTF16))
        let len = max(0, min(ns.length - loc, selectionLengthUTF16))
        guard len > 0 else { return "" }
        return ns.substring(with: NSRange(location: loc, length: len))
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var activeWikilinkToken: NativeActiveWikilinkToken? {
        NativeMarkdownEditorFormatter.activeWikilinkToken(
            in: editorStore.draftText,
            cursorUTF16: selectionLocationUTF16
        )
    }

    private var wikilinkSuggestions: [NativeWikilinkSuggestion] {
        guard let token = activeWikilinkToken else { return [] }
        return NativeMarkdownEditorFormatter.wikilinkSuggestions(
            query: token.query,
            entries: notesStore.entries,
            aliasesByPath: notesStore.aliasesByPath,
            currentNotePath: editorStore.notePath,
            limit: 8
        )
    }

    public var body: some View {
        VStack(spacing: 0) {
            editorHeaderBar

            if let conflict = editorStore.parkedConflict {
                conflictBanner(conflict)
            } else if let remoteNotice = matchingRemoteUpdateNotice {
                SharedNotesRemoteUpdateBanner(
                    notice: remoteNotice,
                    isLoadingCompare: notesStore.isLoadingRemoteCompare,
                    isLocked: appLock.isLocked,
                    onReload: {
                        Task {
                            if let latest = await notesStore.reloadActiveNoteFromRemoteNotice(profile: profile) {
                                editorStore.applyRemoteReload(document: latest)
                                HapticsManager.shared.trigger(.success, isLocked: appLock.isLocked)
                            }
                        }
                    },
                    onCompare: {
                        Task {
                            _ = await notesStore.fetchServerContentForRemoteCompare(profile: profile)
                            if !appLock.isLocked && matchingRemoteUpdateNotice != nil {
                                showingRemoteCompareSheet = true
                            }
                        }
                    },
                    onDismiss: {
                        notesStore.dismissRemoteUpdateNotice()
                    }
                )
            } else if let err = attachmentErrorMessage ?? editorStore.errorMessage ?? speechRecognizer.errorMessage {
                statusStrip(icon: "exclamationmark.circle.fill", tint: PocketTheme.danger, text: err)
                    .accessibilityIdentifier("nativeNoteEditor.errorBanner")
            } else if let status = editorStore.statusMessage {
                statusStrip(icon: "checkmark.circle.fill", tint: PocketTheme.ok, text: status)
                    .accessibilityIdentifier("nativeNoteEditor.statusBanner")
            }

            if speechRecognizer.isListening {
                HStack(spacing: 8) {
                    Image(systemName: "mic.fill")
                        .foregroundStyle(PocketTheme.accent)
                    Text(speechRecognizer.isOnDeviceActive ? "Dictating on device…" : "Dictating (cloud)…")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(PocketTheme.accent)
                    Spacer()
                    Button("Stop") {
                        speechRecognizer.stop()
                    }
                    .font(.caption.weight(.semibold))
                    .buttonStyle(.borderedProminent)
                    .controlSize(.mini)
                    .tint(PocketTheme.accent)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 6)
                .background(PocketTheme.accent.opacity(0.08))
            }

            let editorFindMatches = showingFindBar
                ? NativeNoteFindEngine.findMatches(in: editorStore.draftText, query: findQuery)
                : []
            let clampedFindIdx = (activeFindMatchIndex >= 0 && activeFindMatchIndex < editorFindMatches.count)
                ? activeFindMatchIndex
                : (editorFindMatches.isEmpty ? -1 : 0)

            if showingFindBar {
                SharedNotesFindBar(
                    query: $findQuery,
                    matchCount: editorFindMatches.count,
                    activeMatchIndex: clampedFindIdx,
                    isLocked: appLock.isLocked,
                    onNext: {
                        activeFindMatchIndex = NativeNoteFindEngine.stepIndex(
                            current: clampedFindIdx,
                            matchCount: editorFindMatches.count,
                            delta: 1
                        )
                        findScrollNonce &+= 1
                    },
                    onPrevious: {
                        activeFindMatchIndex = NativeNoteFindEngine.stepIndex(
                            current: clampedFindIdx,
                            matchCount: editorFindMatches.count,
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

            formattingToolbar

            if let token = activeWikilinkToken, !wikilinkSuggestions.isEmpty {
                wikilinkAutocompleteBar(token: token, suggestions: wikilinkSuggestions)
            }

            Divider()

            GeometryReader { geo in
                let canSplit = geo.size.width >= 720
                let editorPane = SyntaxTintedMarkdownTextView(
                    text: $editorStore.draftText,
                    selectionLocationUTF16: $selectionLocationUTF16,
                    selectionLengthUTF16: $selectionLengthUTF16,
                    isEditable: !appLock.isLocked && editorStore.parkedConflict == nil,
                    colorScheme: colorScheme,
                    findMatches: editorFindMatches,
                    activeFindMatchIndex: clampedFindIdx,
                    findScrollNonce: findScrollNonce
                )
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(PocketTheme.background)

                if canSplit && showSplitPreview {
                    HStack(spacing: 0) {
                        editorPane
                        Divider()
                        ScrollView {
                            VStack(alignment: .leading, spacing: 10) {
                                HStack {
                                    Label("Live Preview", systemImage: "eye")
                                        .font(.caption2.weight(.semibold))
                                        .foregroundStyle(PocketTheme.textDim)
                                    Spacer()
                                    Text("Read-only while editing")
                                        .font(.caption2)
                                        .foregroundStyle(PocketTheme.textDim)
                                }
                                Divider()
                                SharedNoteMarkdownView(
                                    markdown: editorStore.draftText,
                                    isInteractiveCheckboxesEnabled: false,
                                    isLocked: appLock.isLocked,
                                    findQuery: showingFindBar ? findQuery : "",
                                    richContext: notesStore.activeVault.map { vault in
                                        SharedNoteRichContext(
                                            profile: profile,
                                            cookieProvider: previewCookieProvider,
                                            vaultID: vault.vaultID,
                                            hostID: vault.hostID,
                                            sourcePath: editorStore.notePath,
                                            entries: notesStore.entries,
                                            aliasesByPath: notesStore.aliasesByPath,
                                            embeddedNoteContents: notesStore.embeddedNoteContents,
                                            failedEmbeddedNotePaths: notesStore.failedEmbeddedNotePaths,
                                            isTreeTruncated: notesStore.isTreeTruncated,
                                            isOnline: !notesStore.isOfflineMode
                                        )
                                    }
                                )
                            }
                            .padding(16)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        }
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .background(PocketTheme.elevated)
                        .accessibilityIdentifier("nativeNoteEditor.splitPreviewPane")
                    }
                } else {
                    editorPane
                }
            }
            .onChange(of: editorStore.draftText) { _, _ in
                editorStore.scheduleAutosaveIfEnabled(profile: profile) { snapshot in
                    onSaved(snapshot)
                }
            }
            .onChange(of: findQuery) { _, _ in
                let matches = NativeNoteFindEngine.findMatches(in: editorStore.draftText, query: findQuery)
                activeFindMatchIndex = matches.isEmpty ? -1 : 0
                if !matches.isEmpty {
                    findScrollNonce &+= 1
                }
            }
        }
        .background(PocketTheme.background)
        .accessibilityIdentifier("nativeNoteEditor.container")
        .onAppear {
            selectionLocationUTF16 = (editorStore.draftText as NSString).length
            selectionLengthUTF16 = 0
            speechRecognizer.onTranscriptChanged = { recognized, _ in
                guard !appLock.isLocked else { return }
                let ns = dictationBaseText as NSString
                let insertLoc = max(0, min(ns.length, dictationInsertLocation))
                let prefix = ns.substring(to: insertLoc)
                let suffix = ns.substring(from: insertLoc)
                let mergedPrefix = OnDeviceSpeechPolicy.mergeDictatedText(base: prefix, dictated: recognized)
                editorStore.draftText = mergedPrefix + suffix
                selectionLocationUTF16 = (mergedPrefix as NSString).length
                selectionLengthUTF16 = 0
            }
        }
        .onChange(of: speechRecognizer.cloudDisclosureMessage) { _, msg in
            showCloudSpeechAlert = msg != nil
        }
        .onChange(of: appLock.isLocked) { _, locked in
            if locked {
                speechRecognizer.handleAppLock()
                showingConflictCompareSheet = false
                showingRemoteCompareSheet = false
                showingDiscardAlert = false
                showingPhotoPicker = false
                selectedPhotoItems = []
                showingCameraPicker = false
                showingFileImporter = false
                isDropTargeted = false
                attachmentErrorMessage = nil
                showingFindBar = false
                findQuery = ""
                activeFindMatchIndex = -1
                showSplitPreview = false
                editorStore.cancelPendingAutosave()
            }
        }
        .onDrop(of: SharedNotesAttachmentLoader.acceptedDropTypes, isTargeted: $isDropTargeted) { providers in
            guard !appLock.isLocked, editorStore.parkedConflict == nil else { return false }
            SharedNotesAttachmentLoader.loadDroppedProviders(providers) { items in
                guard !appLock.isLocked else { return }
                Task { @MainActor in
                    await uploadPickedAttachments(items)
                }
            }
            return true
        }
        .photosPicker(
            isPresented: $showingPhotoPicker,
            selection: $selectedPhotoItems,
            maxSelectionCount: 5,
            matching: .images
        )
        .onChange(of: selectedPhotoItems) { _, items in
            guard !items.isEmpty, !appLock.isLocked else {
                selectedPhotoItems = []
                return
            }
            selectedPhotoItems = []
            Task { @MainActor in
                await importAndUploadPhotos(items)
            }
        }
        .fileImporter(
            isPresented: $showingFileImporter,
            allowedContentTypes: [.image, .pdf, .item],
            allowsMultipleSelection: true
        ) { result in
            guard !appLock.isLocked else { return }
            switch result {
            case .success(let urls):
                var loaded: [SharedNotesPickedAttachment] = []
                for url in urls.prefix(5) {
                    do {
                        loaded.append(try SharedNotesAttachmentLoader.readFileURLIntoRAM(url))
                    } catch {
                        attachmentErrorMessage = error.localizedDescription
                    }
                }
                if !loaded.isEmpty {
                    Task { @MainActor in
                        await uploadPickedAttachments(loaded)
                    }
                }
            case .failure(let error):
                attachmentErrorMessage = error.localizedDescription
            }
        }
        .fullScreenCover(isPresented: Binding(
            get: { showingCameraPicker && !appLock.isLocked },
            set: { showingCameraPicker = $0 }
        )) {
            SharedNotesIOSCameraPicker(
                onCaptured: { attachment in
                    showingCameraPicker = false
                    Task { @MainActor in
                        await uploadPickedAttachments([attachment])
                    }
                },
                onCancel: {
                    showingCameraPicker = false
                }
            )
            .ignoresSafeArea()
        }
        .sheet(isPresented: Binding(
            get: { showingRemoteCompareSheet && !appLock.isLocked && matchingRemoteUpdateNotice != nil },
            set: { showingRemoteCompareSheet = $0 }
        )) {
            if let notice = matchingRemoteUpdateNotice {
                SharedNoteConflictComparisonSheet(
                    title: "Updated Remotely",
                    subtitle: "This note was edited remotely by \(notice.actorLabel). Reload the remote copy or explicitly overwrite it with your draft.",
                    localDraft: editorStore.draftText,
                    serverContent: notice.serverContent,
                    serverLabel: "Latest Server Version (\(notice.actorLabel))",
                    isReloading: notesStore.isLoadingRemoteCompare || editorStore.isSaving,
                    showOverwriteAction: notice.version.count >= 8,
                    onClose: {
                        showingRemoteCompareSheet = false
                    },
                    onReloadServer: {
                        showingRemoteCompareSheet = false
                        Task {
                            if let latest = await notesStore.reloadActiveNoteFromRemoteNotice(profile: profile) {
                                editorStore.applyRemoteReload(document: latest)
                                HapticsManager.shared.trigger(.success, isLocked: appLock.isLocked)
                            }
                        }
                    },
                    onOverwriteWithMine: {
                        showingRemoteCompareSheet = false
                        Task {
                            let outcome = await editorStore.overwriteRemoteUpdateWithMine(
                                profile: profile,
                                serverVersion: notice.version,
                                explicitConfirmation: true
                            )
                            if case .saved(let snapshot) = outcome {
                                notesStore.dismissRemoteUpdateNotice()
                                onSaved(snapshot)
                                HapticsManager.shared.trigger(.success, isLocked: appLock.isLocked)
                            }
                        }
                    }
                )
            }
        }
        .onDisappear {
            speechRecognizer.cancel()
            editorStore.cancelPendingAutosave()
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
            Text(speechRecognizer.cloudDisclosureMessage ?? "On-device speech recognition is unavailable.")
        }
        .alert("Discard Unsaved Edits?", isPresented: $showingDiscardAlert) {
            Button("Discard & Return to Read", role: .destructive) {
                editorStore.exitEditMode()
                onExitEditMode()
            }
            Button("Keep Editing", role: .cancel) {}
        } message: {
            Text("You have unsaved changes in this note. Save first or discard them?")
        }
        .sheet(isPresented: Binding(
            get: { showingConflictCompareSheet && !appLock.isLocked && editorStore.parkedConflict != nil },
            set: { showingConflictCompareSheet = $0 }
        )) {
            if let conflict = editorStore.parkedConflict {
                conflictComparisonSheet(conflict)
            }
        }
    }

    // MARK: - Header & Toolbar

    private var editorHeaderBar: some View {
        HStack(spacing: 10) {
            Button {
                guard !appLock.isLocked else { return }
                if speechRecognizer.isListening { speechRecognizer.stop() }
                if editorStore.hasUnsavedChanges {
                    showingDiscardAlert = true
                } else {
                    editorStore.exitEditMode()
                    onExitEditMode()
                }
            } label: {
                Label("Read", systemImage: "book.pages")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(PocketTheme.accent)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(PocketTheme.accent.opacity(0.10), in: Capsule())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("nativeNoteEditor.readModeButton")

            VStack(alignment: .leading, spacing: 1) {
                Text(editorStore.notePath.map(NativeNotesPathPolicy.displayTitle(for:)) ?? "Quick Edit")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(PocketTheme.text)
                    .lineLimit(1)
                Text(
                    editorStore.isAutosavePending
                        ? "Autosaving…"
                        : (editorStore.isDirty ? "Unsaved changes" : "Saved")
                )
                .font(.caption2)
                .foregroundStyle(editorStore.isDirty ? PocketTheme.warn : PocketTheme.textDim)
            }

            Spacer(minLength: 4)

            if UIDevice.current.userInterfaceIdiom == .pad {
                Button {
                    guard !appLock.isLocked else { return }
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    withAnimation(.easeInOut(duration: 0.16)) {
                        showSplitPreview.toggle()
                    }
                } label: {
                    Image(systemName: showSplitPreview ? "rectangle" : "rectangle.split.2x1")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(showSplitPreview ? PocketTheme.accent : PocketTheme.textDim)
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .keyboardShortcut("p", modifiers: [.command, .shift])
                .accessibilityLabel(showSplitPreview ? "Hide Split Preview" : "Show Split Preview")
                .accessibilityIdentifier("nativeNoteEditor.splitPreviewButton")
            }

            Button {
                guard !appLock.isLocked else { return }
                HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                editorStore.isAutosaveEnabled.toggle()
                if editorStore.isAutosaveEnabled {
                    editorStore.scheduleAutosaveIfEnabled(profile: profile) { snapshot in
                        onSaved(snapshot)
                    }
                } else {
                    editorStore.cancelPendingAutosave()
                }
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: editorStore.isAutosaveEnabled ? "arrow.triangle.2.circlepath.circle.fill" : "arrow.triangle.2.circlepath.circle")
                        .font(.caption.weight(.semibold))
                    Text("Auto")
                        .font(.caption2.weight(.semibold))
                }
                .foregroundStyle(editorStore.isAutosaveEnabled ? PocketTheme.accent : PocketTheme.textDim)
                .padding(.horizontal, 8)
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(appLock.isLocked || editorStore.parkedConflict != nil)
            .accessibilityLabel("Toggle debounced autosave")
            .accessibilityIdentifier("nativeNoteEditor.autosaveToggle")

            if let onRequestVersionHistory {
                Button {
                    guard !appLock.isLocked else { return }
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    onRequestVersionHistory()
                } label: {
                    Image(systemName: "clock.arrow.circlepath")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(PocketTheme.textDim)
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("File version history")
                .accessibilityIdentifier("nativeNoteEditor.versionHistoryButton")
            }

            Button {
                guard !appLock.isLocked else { return }
                HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                showingFindBar.toggle()
                if !showingFindBar {
                    findQuery = ""
                    activeFindMatchIndex = -1
                }
            } label: {
                Image(systemName: "magnifyingglass")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(showingFindBar ? PocketTheme.accent : PocketTheme.textDim)
                    .frame(minWidth: 44, minHeight: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .keyboardShortcut("f", modifiers: [.command])
            .accessibilityLabel("Find in note")
            .accessibilityIdentifier("nativeNoteEditor.findButton")

            Button {
                onOpenFullWebEditor()
            } label: {
                Image(systemName: "safari")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(PocketTheme.textDim)
                    .frame(minWidth: 44, minHeight: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Open Full Web Editor")

            Button {
                saveNow()
            } label: {
                HStack(spacing: 5) {
                    if editorStore.isSaving {
                        ProgressView()
                            .controlSize(.mini)
                            .tint(.white)
                    } else {
                        Image(systemName: "checkmark")
                            .font(.caption2.weight(.bold))
                    }
                    Text("Save")
                        .font(.caption.weight(.semibold))
                }
                .foregroundStyle(.white)
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .background(
                    editorStore.canSave ? PocketTheme.accent : PocketTheme.borderStrong,
                    in: Capsule()
                )
            }
            .buttonStyle(.plain)
            .disabled(!editorStore.canSave)
            .accessibilityIdentifier("nativeNoteEditor.saveButton")
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 9)
        .background(PocketTheme.background)
        .overlay(Divider(), alignment: .bottom)
    }

    private var formattingToolbar: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                toolbarChip("H1", id: "h1") { applyToolbar(.heading(1)) }
                toolbarChip("H2", id: "h2") { applyToolbar(.heading(2)) }
                toolbarChip("H3", id: "h3") { applyToolbar(.heading(3)) }
                toolbarIconChip("checklist", label: "Task", id: "task") { applyToolbar(.taskCheckbox) }
                toolbarIconChip("link", label: "[[Link]]", id: "wikilink") { applyToolbar(.wikilinkTrigger) }
                toolbarIconChip("chevron.left.forwardslash.chevron.right", label: "Code", id: "codeFence") {
                    applyToolbar(.codeFence())
                }
                toolbarChip("B", id: "bold") { applyToolbar(.bold) }
                toolbarChip("I", id: "italic") { applyToolbar(.italic) }

                Menu {
                    Button {
                        showingPhotoPicker = true
                    } label: {
                        Label("Photos", systemImage: "photo.on.rectangle")
                    }
                    if UIImagePickerController.isSourceTypeAvailable(.camera) {
                        Button {
                            showingCameraPicker = true
                        } label: {
                            Label("Camera", systemImage: "camera")
                        }
                    }
                    Button {
                        showingFileImporter = true
                    } label: {
                        Label("Files", systemImage: "folder")
                    }
                } label: {
                    HStack(spacing: 4) {
                        if notesStore.isUploadingAttachment {
                            ProgressView().controlSize(.mini)
                        } else {
                            Image(systemName: "paperclip")
                                .font(.caption2.weight(.semibold))
                        }
                        Text("Attach")
                            .font(.caption.weight(.semibold))
                    }
                    .foregroundStyle(PocketTheme.accent)
                    .padding(.horizontal, 9)
                    .padding(.vertical, 6)
                    .background(PocketTheme.accent.opacity(0.10), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                }
                .disabled(appLock.isLocked || editorStore.parkedConflict != nil || notesStore.isUploadingAttachment)
                .accessibilityIdentifier("nativeNoteEditor.toolbar.attach")

                Button {
                    guard !appLock.isLocked else { return }
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    if speechRecognizer.isListening {
                        speechRecognizer.stop()
                    } else {
                        dictationBaseText = editorStore.draftText
                        dictationInsertLocation = selectionLocationUTF16
                        Task {
                            await speechRecognizer.start(isLocked: appLock.isLocked)
                        }
                    }
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: speechRecognizer.isListening ? "mic.fill" : "mic")
                            .font(.caption.weight(.semibold))
                        Text(speechRecognizer.isListening ? "Stop" : "Dictate")
                            .font(.caption.weight(.semibold))
                    }
                    .foregroundStyle(speechRecognizer.isListening ? .white : PocketTheme.accent)
                    .padding(.horizontal, 9)
                    .padding(.vertical, 6)
                    .background(
                        speechRecognizer.isListening ? PocketTheme.accent : PocketTheme.accent.opacity(0.10),
                        in: RoundedRectangle(cornerRadius: 8, style: .continuous)
                    )
                }
                .buttonStyle(.plain)
                .disabled(appLock.isLocked || editorStore.parkedConflict != nil)
                .accessibilityIdentifier("nativeNoteEditor.toolbar.dictate")

                if let onRequestTranslate, !selectedEditorSubstring.isEmpty {
                    Button {
                        guard !appLock.isLocked else { return }
                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                        let sel = selectedEditorSubstring
                        let title = editorStore.notePath.map(NativeNotesPathPolicy.displayTitle(for:))
                        let ctx = NativeNoteTranslateParser.extractMarkdownSurroundingContext(
                            markdown: editorStore.draftText,
                            selectedText: sel,
                            articleTitle: title
                        )
                        onRequestTranslate(sel, ctx)
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "globe")
                                .font(.caption.weight(.semibold))
                            Text("Translate")
                                .font(.caption.weight(.semibold))
                        }
                        .foregroundStyle(.white)
                        .padding(.horizontal, 9)
                        .padding(.vertical, 6)
                        .background(PocketTheme.accent, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .disabled(appLock.isLocked)
                    .accessibilityIdentifier("nativeNoteEditor.toolbar.translate")
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 7)
        }
        .background(PocketTheme.elevated)
    }

    private func toolbarChip(_ title: String, id: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title)
                .font(.caption.weight(.bold).monospaced())
                .foregroundStyle(PocketTheme.text)
                .padding(.horizontal, 9)
                .padding(.vertical, 6)
                .background(PocketTheme.background, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .stroke(PocketTheme.border, lineWidth: 1)
                )
        }
        .buttonStyle(.plain)
        .disabled(appLock.isLocked || editorStore.parkedConflict != nil)
        .accessibilityIdentifier("nativeNoteEditor.toolbar.\(id)")
    }

    private func toolbarIconChip(_ systemImage: String, label: String, id: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 4) {
                Image(systemName: systemImage)
                    .font(.caption2.weight(.semibold))
                Text(label)
                    .font(.caption.weight(.semibold))
            }
            .foregroundStyle(PocketTheme.text)
            .padding(.horizontal, 9)
            .padding(.vertical, 6)
            .background(PocketTheme.background, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .stroke(PocketTheme.border, lineWidth: 1)
            )
        }
        .buttonStyle(.plain)
        .disabled(appLock.isLocked || editorStore.parkedConflict != nil)
        .accessibilityIdentifier("nativeNoteEditor.toolbar.\(id)")
    }

    private func wikilinkAutocompleteBar(
        token: NativeActiveWikilinkToken,
        suggestions: [NativeWikilinkSuggestion]
    ) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                Image(systemName: "link")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(PocketTheme.accent)
                ForEach(suggestions) { suggestion in
                    Button {
                        HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                        let result = NativeMarkdownEditorFormatter.completeWikilink(
                            suggestion: suggestion,
                            token: token,
                            in: editorStore.draftText
                        )
                        editorStore.draftText = result.text
                        selectionLocationUTF16 = result.selectionLocationUTF16
                        selectionLengthUTF16 = result.selectionLengthUTF16
                    } label: {
                        VStack(alignment: .leading, spacing: 1) {
                            Text(suggestion.title)
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(PocketTheme.accent)
                                .lineLimit(1)
                            if !suggestion.folderHint.isEmpty {
                                Text(suggestion.folderHint)
                                    .font(.caption2)
                                    .foregroundStyle(PocketTheme.textDim)
                                    .lineLimit(1)
                            }
                        }
                        .padding(.horizontal, 9)
                        .padding(.vertical, 5)
                        .background(PocketTheme.accent.opacity(0.10), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("nativeNoteEditor.wikilinkSuggestion.\(suggestion.title)")
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
        }
        .background(PocketTheme.background)
        .overlay(Divider(), alignment: .top)
        .accessibilityIdentifier("nativeNoteEditor.wikilinkBar")
    }

    // MARK: - Conflict Banner & Comparison Sheet (HTTP 409)

    private func conflictBanner(_ conflict: NativeNoteEditorConflict) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Image(systemName: "exclamationmark.triangle.fill")
                    .foregroundStyle(PocketTheme.warn)
                Text("Version Conflict (409) — Not Overwritten")
                    .font(.caption.weight(.bold))
                    .foregroundStyle(PocketTheme.text)
                Spacer()
            }
            Text(
                conflict.actorLabel.map { "Changed on server by \($0). Review before reloading or saving." }
                    ?? conflict.message
            )
            .font(.caption)
            .foregroundStyle(PocketTheme.textDim)

            HStack(spacing: 8) {
                Button {
                    showingConflictCompareSheet = true
                } label: {
                    Label("Compare & Resolve", systemImage: "arrow.left.arrow.right")
                        .font(.caption.weight(.semibold))
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
                .tint(PocketTheme.warn)
                .accessibilityIdentifier("nativeNoteEditor.conflictCompareButton")

                Button {
                    Task {
                        if let latest = await editorStore.resolveConflictReloadServer(profile: profile) {
                            onSaved(NativeNoteSavedSnapshot(
                                vaultID: latest.vaultID,
                                hostID: latest.hostID,
                                path: latest.path,
                                content: latest.content,
                                version: latest.version,
                                size: latest.size,
                                mtimeMs: latest.mtimeMs,
                                unchanged: false
                            ))
                            HapticsManager.shared.trigger(.success, isLocked: appLock.isLocked)
                        }
                    }
                } label: {
                    Text("Reload Server")
                        .font(.caption.weight(.semibold))
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(editorStore.isReloadingConflict)
                .accessibilityIdentifier("nativeNoteEditor.conflictReloadButton")
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(PocketTheme.warn.opacity(0.12))
        .overlay(Divider(), alignment: .bottom)
        .accessibilityIdentifier("nativeNoteEditor.conflictBanner")
    }

    private func conflictComparisonSheet(_ conflict: NativeNoteEditorConflict) -> some View {
        SharedNoteConflictComparisonSheet(
            conflict: conflict,
            isReloading: editorStore.isReloadingConflict,
            onClose: {
                showingConflictCompareSheet = false
            },
            onReloadServer: {
                showingConflictCompareSheet = false
                Task {
                    if let latest = await editorStore.resolveConflictReloadServer(profile: profile) {
                        onSaved(NativeNoteSavedSnapshot(
                            vaultID: latest.vaultID,
                            hostID: latest.hostID,
                            path: latest.path,
                            content: latest.content,
                            version: latest.version,
                            size: latest.size,
                            mtimeMs: latest.mtimeMs,
                            unchanged: false
                        ))
                        HapticsManager.shared.trigger(.success, isLocked: appLock.isLocked)
                    }
                }
            },
            onOverwriteWithMine: {
                showingConflictCompareSheet = false
                Task {
                    let outcome = await editorStore.resolveConflictKeepMine(
                        profile: profile,
                        explicitConfirmation: true
                    )
                    if case .saved(let snapshot) = outcome {
                        onSaved(snapshot)
                        HapticsManager.shared.trigger(.success, isLocked: appLock.isLocked)
                    }
                }
            }
        )
    }

    private var matchingRemoteUpdateNotice: NativeRemoteNoteUpdateNotice? {
        guard let notice = notesStore.remoteUpdateNotice,
              editorStore.matches(vaultID: notice.vaultID, hostID: notice.hostID, path: notice.path) else {
            return nil
        }
        return notice
    }

    private func importAndUploadPhotos(_ items: [PhotosPickerItem]) async {
        var attachments: [SharedNotesPickedAttachment] = []
        let stamp = Int(Date().timeIntervalSince1970)
        for (idx, item) in items.enumerated() {
            guard !appLock.isLocked else { return }
            if let raw = try? await item.loadTransferable(type: Data.self),
               !raw.isEmpty,
               raw.count <= NativeNotesPathPolicy.maxAttachmentUploadBytes {
                let isPNG = raw.prefix(4) == Data([0x89, 0x50, 0x4E, 0x47])
                let ext = isPNG ? "png" : "jpg"
                let mime = isPNG ? "image/png" : "image/jpeg"
                attachments.append(SharedNotesPickedAttachment(
                    fileName: "photo-\(stamp)-\(idx + 1).\(ext)",
                    mimeType: mime,
                    data: raw
                ))
            }
        }
        await uploadPickedAttachments(attachments)
    }

    private func uploadPickedAttachments(_ items: [SharedNotesPickedAttachment]) async {
        guard !appLock.isLocked, !items.isEmpty else { return }
        attachmentErrorMessage = nil
        for item in items {
            guard !appLock.isLocked else { return }
            if let uploaded = await notesStore.uploadAttachment(
                profile: profile,
                fileName: item.fileName,
                mimeType: item.mimeType,
                data: item.data,
                notePath: editorStore.notePath
            ) {
                let res = NativeMarkdownEditorFormatter.insertAttachmentEmbed(
                    uploaded.effectiveEmbedText,
                    in: editorStore.draftText,
                    selectionLocationUTF16: selectionLocationUTF16,
                    selectionLengthUTF16: selectionLengthUTF16
                )
                editorStore.draftText = res.text
                selectionLocationUTF16 = res.selectionLocationUTF16
                selectionLengthUTF16 = res.selectionLengthUTF16
                HapticsManager.shared.trigger(.success, isLocked: appLock.isLocked)
            } else {
                attachmentErrorMessage = notesStore.errorMessage ?? "Could not upload attachment."
                HapticsManager.shared.trigger(.error, isLocked: appLock.isLocked)
            }
        }
    }

    private func statusStrip(icon: String, tint: Color, text: String) -> some View {
        HStack(spacing: 8) {
            Image(systemName: icon)
                .foregroundStyle(tint)
            Text(text)
                .font(.caption)
                .foregroundStyle(PocketTheme.text)
            Spacer()
            Button {
                attachmentErrorMessage = nil
                editorStore.dismissMessages()
            } label: {
                Image(systemName: "xmark")
                    .font(.caption2.weight(.bold))
                    .foregroundStyle(PocketTheme.textDim)
            }
            .buttonStyle(.plain)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(tint.opacity(0.10))
    }

    private func applyToolbar(_ action: NativeMarkdownToolbarAction) {
        guard !appLock.isLocked else { return }
        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
        let result = NativeMarkdownEditorFormatter.apply(
            action,
            to: editorStore.draftText,
            selectionLocationUTF16: selectionLocationUTF16,
            selectionLengthUTF16: selectionLengthUTF16
        )
        editorStore.draftText = result.text
        selectionLocationUTF16 = result.selectionLocationUTF16
        selectionLengthUTF16 = result.selectionLengthUTF16
    }

    private func saveNow() {
        guard !appLock.isLocked else { return }
        if speechRecognizer.isListening { speechRecognizer.stop() }
        Task {
            let outcome = await editorStore.save(profile: profile)
            switch outcome {
            case .saved(let snapshot):
                HapticsManager.shared.trigger(.success, isLocked: appLock.isLocked)
                onSaved(snapshot)
            case .versionConflict:
                HapticsManager.shared.trigger(.warning, isLocked: appLock.isLocked)
            case .forbiddenPath, .unauthorized, .offline, .failed:
                HapticsManager.shared.trigger(.error, isLocked: appLock.isLocked)
            }
        }
    }
}

// MARK: - Personal Highlights & Remarks Native Overlay Section (PA-402)

/// Renders color-coded personal Highlights, Remarks, and Callouts natively inside
/// `NativeNoteReaderView`, respects read-only invalid sidecar states, allows add/edit/delete,
/// and provides 1-tap **"Ask Vault AI"** with the quoted anchor (never auto-sending).
public struct NativeAnnotationsSectionView: View {
    @ObservedObject public var annotationsStore: NativeAnnotationsStore
    @ObservedObject public var appLock: AppLockManager

    public let document: NativeNoteDocument
    public let profile: ServerProfile
    public let onAskVaultAI: ((String) -> Void)?

    @State private var showingComposerSheet = false
    @State private var editingAnnotation: NativeNoteAnnotation?
    @State private var draft = NativeAnnotationDraft()
    @State private var pendingDeleteAnnotation: NativeNoteAnnotation?

    public init(
        annotationsStore: NativeAnnotationsStore,
        appLock: AppLockManager,
        document: NativeNoteDocument,
        profile: ServerProfile,
        onAskVaultAI: ((String) -> Void)? = nil
    ) {
        self.annotationsStore = annotationsStore
        self.appLock = appLock
        self.document = document
        self.profile = profile
        self.onAskVaultAI = onAskVaultAI
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Image(systemName: "highlighter")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(PocketTheme.accent)
                Text("Highlights & Remarks")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(PocketTheme.text)
                if !annotationsStore.annotations.isEmpty {
                    Text("\(annotationsStore.annotations.count)")
                        .font(.caption2.weight(.bold).monospacedDigit())
                        .foregroundStyle(PocketTheme.accent)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(PocketTheme.accent.opacity(0.12), in: Capsule())
                }
                Spacer()

                if annotationsStore.isLoading {
                    ProgressView().controlSize(.mini)
                }

                Button {
                    openCreateSheet()
                } label: {
                    Label("Add", systemImage: "plus")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(annotationsStore.canMutateAnnotations ? PocketTheme.accent : PocketTheme.textDim)
                        .padding(.horizontal, 9)
                        .padding(.vertical, 5)
                        .background(PocketTheme.accent.opacity(0.10), in: Capsule())
                }
                .buttonStyle(.plain)
                .disabled(!annotationsStore.canMutateAnnotations || document.isOfflineFallback)
                .accessibilityIdentifier("nativeAnnotations.addButton")
            }

            if annotationsStore.isSidecarReadOnly {
                HStack(alignment: .top, spacing: 8) {
                    Image(systemName: "lock.doc.fill")
                        .foregroundStyle(PocketTheme.warn)
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Annotations Sidecar Read-Only")
                            .font(.caption.weight(.bold))
                            .foregroundStyle(PocketTheme.text)
                        Text(annotationsStore.sidecarError ?? "Sidecar JSON is invalid or uses a newer schema. Editing is disabled to protect your annotations.")
                            .font(.caption2)
                            .foregroundStyle(PocketTheme.textDim)
                    }
                }
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(PocketTheme.warn.opacity(0.12), in: RoundedRectangle(cornerRadius: 10))
                .accessibilityIdentifier("nativeAnnotations.readOnlyBanner")
            }

            if let err = annotationsStore.errorMessage, !annotationsStore.isSidecarReadOnly {
                Text(err)
                    .font(.caption)
                    .foregroundStyle(PocketTheme.danger)
            }

            if annotationsStore.annotations.isEmpty && !annotationsStore.isLoading && !annotationsStore.isSidecarReadOnly {
                Text("No highlights or remarks yet. Tap Add to highlight a passage, add a personal remark, or ask Vault AI.")
                    .font(.caption)
                    .foregroundStyle(PocketTheme.textDim)
            } else {
                ForEach(annotationsStore.annotations) { ann in
                    annotationCard(ann)
                }
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(PocketTheme.background, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .stroke(PocketTheme.border, lineWidth: 1)
        )
        .accessibilityIdentifier("nativeAnnotations.section")
        .sheet(isPresented: Binding(
            get: { showingComposerSheet && !appLock.isLocked },
            set: { showingComposerSheet = appLock.isLocked ? false : $0 }
        )) {
            annotationEditorSheet
        }
        .confirmationDialog(
            "Delete this \(pendingDeleteAnnotation?.kind.displayName.lowercased() ?? "annotation")?",
            isPresented: Binding(
                get: { pendingDeleteAnnotation != nil && !appLock.isLocked },
                set: { if !$0 { pendingDeleteAnnotation = nil } }
            ),
            titleVisibility: .visible
        ) {
            if let target = pendingDeleteAnnotation {
                Button("Delete", role: .destructive) {
                    pendingDeleteAnnotation = nil
                    Task {
                        let outcome = await annotationsStore.deleteAnnotation(id: target.id, profile: profile)
                        if case .deleted = outcome {
                            HapticsManager.shared.trigger(.success, isLocked: appLock.isLocked)
                        }
                    }
                }
            }
            Button("Cancel", role: .cancel) {
                pendingDeleteAnnotation = nil
            }
        }
    }

    private func annotationCard(_ ann: NativeNoteAnnotation) -> some View {
        let swatch = colorValue(for: ann.color)
        return VStack(alignment: .leading, spacing: 7) {
            HStack(spacing: 6) {
                Circle()
                    .fill(swatch)
                    .frame(width: 9, height: 9)
                Text(ann.calloutStyle.map { "\(ann.kind.displayName) · \($0.displayName)" } ?? ann.kind.displayName)
                    .font(.caption2.weight(.bold))
                    .foregroundStyle(PocketTheme.text)
                if let title = ann.title, !title.isEmpty {
                    Text("· \(title)")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(PocketTheme.textDim)
                        .lineLimit(1)
                }
                Spacer()
                if ann.isEditableNatively && annotationsStore.canMutateAnnotations && !document.isOfflineFallback {
                    Button {
                        openEditSheet(ann)
                    } label: {
                        Image(systemName: "pencil")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(PocketTheme.textDim)
                            .padding(4)
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("nativeAnnotations.edit.\(ann.id)")

                    Button {
                        pendingDeleteAnnotation = ann
                    } label: {
                        Image(systemName: "trash")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(PocketTheme.danger)
                            .padding(4)
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("nativeAnnotations.delete.\(ann.id)")
                }
            }

            if !ann.quote.exact.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Text("“\(ann.quote.exact)”")
                    .font(.footnote)
                    .foregroundStyle(PocketTheme.text)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 5)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(swatch.opacity(0.22), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                    .textSelection(.enabled)
            }

            if !ann.body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Text(ann.body)
                    .font(.footnote)
                    .foregroundStyle(PocketTheme.text)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
            }

            if let onAskVaultAI {
                HStack {
                    Button {
                        guard !appLock.isLocked else { return }
                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                        let prompt = NativeAnnotationsAskAIFormatter.formatQuotedPrompt(
                            noteTitle: document.title,
                            notePath: document.path,
                            annotation: ann
                        )
                        onAskVaultAI(prompt)
                    } label: {
                        Label("Ask Vault AI", systemImage: "sparkles")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(PocketTheme.accent)
                            .padding(.horizontal, 9)
                            .padding(.vertical, 4)
                            .background(PocketTheme.accent.opacity(0.10), in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("nativeAnnotations.askAI.\(ann.id)")
                    Spacer()
                }
            }
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(swatch.opacity(0.08), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(alignment: .leading) {
            RoundedRectangle(cornerRadius: 2)
                .fill(swatch)
                .frame(width: 3.5)
                .padding(.vertical, 5)
                .padding(.leading, 3)
        }
        .accessibilityIdentifier("nativeAnnotations.card.\(ann.id)")
    }

    private var annotationEditorSheet: some View {
        let candidatePassages = extractAnchorPassages(from: document.content)
        return NavigationStack {
            Form {
                Section("Type & Color") {
                    Picker("Kind", selection: $draft.kind) {
                        Text("Highlight").tag(NativeNoteAnnotationKind.highlight)
                        Text("Remark").tag(NativeNoteAnnotationKind.remark)
                        Text("Callout").tag(NativeNoteAnnotationKind.callout)
                    }
                    .pickerStyle(.segmented)
                    .accessibilityIdentifier("nativeAnnotations.kindPicker")

                    HStack(spacing: 12) {
                        Text("Color")
                            .font(.subheadline)
                            .foregroundStyle(PocketTheme.text)
                        Spacer()
                        ForEach(NativeNoteAnnotationColor.allCases) { color in
                            Button {
                                draft.color = color
                            } label: {
                                Circle()
                                    .fill(colorValue(for: color))
                                    .frame(width: 24, height: 24)
                                    .overlay(
                                        Circle()
                                            .stroke(
                                                draft.color == color ? PocketTheme.text : Color.clear,
                                                lineWidth: 2
                                            )
                                    )
                            }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("nativeAnnotations.color.\(color.rawValue)")
                        }
                    }

                    if draft.kind == .callout {
                        Picker(
                            "Style",
                            selection: Binding(
                                get: { draft.calloutStyle ?? .note },
                                set: { draft.calloutStyle = $0 }
                            )
                        ) {
                            ForEach(NativeNoteAnnotationCalloutStyle.allCases) { style in
                                Text(style.displayName).tag(style)
                            }
                        }
                    }
                }

                Section("Quoted Anchor") {
                    TextField("Exact text from note…", text: $draft.quoteExact, axis: .vertical)
                        .lineLimit(2...4)
                        .disabled(editingAnnotation != nil)
                        .accessibilityIdentifier("nativeAnnotations.quoteField")

                    if editingAnnotation == nil && !candidatePassages.isEmpty {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 6) {
                                ForEach(candidatePassages.prefix(6), id: \.self) { snippet in
                                    Button {
                                        draft.quoteExact = snippet
                                    } label: {
                                        Text(snippet)
                                            .font(.caption2)
                                            .foregroundStyle(PocketTheme.accent)
                                            .lineLimit(1)
                                            .frame(maxWidth: 180)
                                            .padding(.horizontal, 8)
                                            .padding(.vertical, 4)
                                            .background(PocketTheme.accent.opacity(0.10), in: Capsule())
                                    }
                                    .buttonStyle(.plain)
                                }
                            }
                        }
                    }
                }

                if draft.kind == .remark || draft.kind == .callout {
                    Section(draft.kind == .callout ? "Callout Details" : "Remark") {
                        TextField("Optional title", text: $draft.title)
                        TextField("Write your note…", text: $draft.body, axis: .vertical)
                            .lineLimit(3...8)
                            .accessibilityIdentifier("nativeAnnotations.bodyField")
                    }
                }

                if let validationErr = draft.validationError {
                    Section {
                        Text(validationErr)
                            .font(.caption)
                            .foregroundStyle(PocketTheme.warn)
                    }
                }
            }
            .navigationTitle(editingAnnotation == nil ? "Add Annotation" : "Edit Annotation")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("Cancel") {
                        showingComposerSheet = false
                    }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Save") {
                        submitAnnotation()
                    }
                    .fontWeight(.semibold)
                    .disabled(draft.validationError != nil || annotationsStore.isMutating)
                    .accessibilityIdentifier("nativeAnnotations.saveButton")
                }
            }
        }
    }

    private func openCreateSheet() {
        guard annotationsStore.canMutateAnnotations else { return }
        editingAnnotation = nil
        let defaultSnippet = extractAnchorPassages(from: document.content).first ?? ""
        draft = NativeAnnotationDraft(kind: .highlight, color: .yellow, quoteExact: defaultSnippet)
        showingComposerSheet = true
    }

    private func openEditSheet(_ ann: NativeNoteAnnotation) {
        guard annotationsStore.canMutateAnnotations else { return }
        editingAnnotation = ann
        draft = NativeAnnotationDraft(
            kind: ann.kind,
            color: ann.color,
            calloutStyle: ann.calloutStyle,
            displayMode: ann.displayMode,
            title: ann.title ?? "",
            body: ann.body,
            quoteExact: ann.quote.exact,
            quotePrefix: ann.quote.prefix,
            quoteSuffix: ann.quote.suffix,
            startOffset: ann.startOffset,
            endOffset: ann.endOffset,
            headingAnchor: ann.headingAnchor
        )
        showingComposerSheet = true
    }

    private func submitAnnotation() {
        guard !appLock.isLocked else { return }
        var enriched = draft
        let ctx = NativeAnnotationsAskAIFormatter.anchorContext(for: enriched.quoteExact, in: document.content)
        enriched.quotePrefix = ctx.prefix
        enriched.quoteSuffix = ctx.suffix
        enriched.startOffset = ctx.startOffset
        enriched.endOffset = ctx.endOffset

        let targetEdit = editingAnnotation
        showingComposerSheet = false

        Task {
            let outcome: NativeAnnotationActionOutcome
            if let targetEdit {
                outcome = await annotationsStore.updateAnnotation(
                    id: targetEdit.id,
                    draft: enriched,
                    profile: profile
                )
            } else {
                outcome = await annotationsStore.createAnnotation(
                    draft: enriched,
                    profile: profile
                )
            }
            if case .saved = outcome {
                HapticsManager.shared.trigger(.success, isLocked: appLock.isLocked)
            } else {
                HapticsManager.shared.trigger(.error, isLocked: appLock.isLocked)
            }
        }
    }

    private func extractAnchorPassages(from markdown: String) -> [String] {
        let lines = markdown.components(separatedBy: .newlines)
        var results: [String] = []
        var inFrontmatter = false
        for (idx, raw) in lines.enumerated() {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            if idx == 0 && trimmed == "---" {
                inFrontmatter = true
                continue
            }
            if inFrontmatter {
                if trimmed == "---" { inFrontmatter = false }
                continue
            }
            if trimmed.isEmpty || trimmed.hasPrefix("```") || trimmed.hasPrefix("---") {
                continue
            }
            let cleaned = trimmed
                .replacingOccurrences(of: "^#+\\s*", with: "", options: .regularExpression)
                .replacingOccurrences(of: "^-\\s*(\\[[ xX]\\]\\s*)?", with: "", options: .regularExpression)
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if cleaned.count >= 6 {
                results.append(String(cleaned.prefix(120)))
            }
            if results.count >= 8 { break }
        }
        return results
    }

    private func colorValue(for color: NativeNoteAnnotationColor) -> Color {
        switch color {
        case .yellow: return Color(red: 0xF5 / 255.0, green: 0x9E / 255.0, blue: 0x0B / 255.0)
        case .green: return PocketTheme.ok
        case .blue: return PocketTheme.accent
        case .pink: return Color(red: 0xEC / 255.0, green: 0x48 / 255.0, blue: 0x99 / 255.0)
        case .purple: return Color(red: 0x8B / 255.0, green: 0x5C / 255.0, blue: 0xF6 / 255.0)
        }
    }
}
#endif
