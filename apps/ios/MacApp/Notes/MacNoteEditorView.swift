#if os(macOS)
import AppKit
import Foundation
import PocketAgentCore
import SwiftUI
import UniformTypeIdentifiers

// MARK: - CJK-IME-Safe Syntax-Tinted NSTextView (TextKit 1)

/// Native AppKit `NSTextView` wrapped in `NSScrollView` for the macOS Markdown
/// quick-editor (`PA-422`).
///
/// Safety & ergonomics invariants:
/// - **CJK / IME safety**: checks `textView.hasMarkedText()` via
///   `NativeMarkdownIMESyncPolicy` before mutating text, attributes, or selection
///   or publishing edits back to SwiftUI, so active Chinese/Japanese/Korean IME
///   composition is never clobbered.
/// - **Native undo preservation**: on user typing, updates attributes strictly in
///   place on `NSTextStorage` (`beginEditing()`/`endEditing()`) without rewriting
///   characters so `⌘Z` / `⇧⌘Z` undo stacks remain intact.
/// - **Markdown-friendly input**: disables smart quotes, smart dashes, smart text
///   replacement, rich text pasting, and inline graphics; enables the native macOS
///   find bar (`⌘F`).
struct MacMarkdownNSTextView: NSViewRepresentable {
    @Binding var text: String
    @Binding var selectionLocationUTF16: Int
    @Binding var selectionLengthUTF16: Int
    let isEditable: Bool
    var findMatches: [NativeNoteFindMatch] = []
    var activeFindMatchIndex: Int = -1
    var findScrollNonce: UInt64 = 0

    func makeCoordinator() -> Coordinator {
        Coordinator(parent: self)
    }

    private var findSignature: String {
        "\(findMatches.count):\(activeFindMatchIndex):\(findMatches.first?.utf16Location ?? -1):\(findMatches.first?.utf16Length ?? 0)"
    }

    func makeNSView(context: Context) -> NSScrollView {
        let scrollView = NSScrollView()
        scrollView.hasVerticalScroller = true
        scrollView.hasHorizontalScroller = false
        scrollView.autohidesScrollers = true
        scrollView.borderType = .noBorder
        scrollView.drawsBackground = true
        scrollView.backgroundColor = .textBackgroundColor

        // Explicit TextKit 1 stack for predictable in-place NSTextStorage syntax
        // tinting and reliable CJK IME marked-text handling on macOS 14+.
        let textStorage = NSTextStorage()
        let layoutManager = NSLayoutManager()
        textStorage.addLayoutManager(layoutManager)
        let textContainer = NSTextContainer(
            containerSize: NSSize(width: 0, height: CGFloat.greatestFiniteMagnitude)
        )
        textContainer.widthTracksTextView = true
        layoutManager.addTextContainer(textContainer)

        let textView = NSTextView(frame: .zero, textContainer: textContainer)
        textView.delegate = context.coordinator
        textView.minSize = NSSize(width: 0, height: 0)
        textView.maxSize = NSSize(
            width: CGFloat.greatestFiniteMagnitude,
            height: CGFloat.greatestFiniteMagnitude
        )
        textView.isVerticallyResizable = true
        textView.isHorizontallyResizable = false
        textView.autoresizingMask = [.width]
        textView.drawsBackground = true
        textView.backgroundColor = .textBackgroundColor
        textView.textColor = .labelColor
        textView.insertionPointColor = .controlAccentColor
        textView.font = Coordinator.baseFont
        textView.isRichText = false
        textView.importsGraphics = false
        textView.allowsUndo = true
        textView.usesFontPanel = false
        textView.usesFindBar = true
        textView.isIncrementalSearchingEnabled = true
        textView.isAutomaticQuoteSubstitutionEnabled = false
        textView.isAutomaticDashSubstitutionEnabled = false
        textView.isAutomaticTextReplacementEnabled = false
        textView.isAutomaticSpellingCorrectionEnabled = false
        textView.isContinuousSpellCheckingEnabled = false
        textView.textContainerInset = NSSize(width: 18, height: 16)
        textView.isEditable = isEditable
        textView.isSelectable = true
        textView.setAccessibilityIdentifier("macNoteEditor.textView")

        scrollView.documentView = textView
        context.coordinator.lastFindSignature = findSignature
        context.coordinator.lastFindScrollNonce = findScrollNonce
        context.coordinator.replaceTextAndTint(in: textView, rawText: text)
        return scrollView
    }

    func updateNSView(_ scrollView: NSScrollView, context: Context) {
        context.coordinator.parent = self
        guard let textView = scrollView.documentView as? NSTextView else { return }
        let currentFindSig = findSignature
        if context.coordinator.lastFindSignature != currentFindSig {
            context.coordinator.lastFindSignature = currentFindSig
            if !textView.hasMarkedText() {
                context.coordinator.isEditingInternally = true
                context.coordinator.applySyntaxAttributesInPlace(to: textView, rawText: textView.string)
                context.coordinator.isEditingInternally = false
            }
        }
        Self.syncFromBinding(
            textView: textView,
            coordinator: context.coordinator,
            text: text,
            selectionLocationUTF16: selectionLocationUTF16,
            selectionLengthUTF16: selectionLengthUTF16,
            isEditable: isEditable
        )
        if context.coordinator.lastFindScrollNonce != findScrollNonce {
            context.coordinator.lastFindScrollNonce = findScrollNonce
            if !textView.hasMarkedText(),
               activeFindMatchIndex >= 0,
               activeFindMatchIndex < findMatches.count {
                let match = findMatches[activeFindMatchIndex]
                let total = (textView.string as NSString).length
                let loc = max(0, min(total, match.utf16Location))
                let len = max(0, min(total - loc, match.utf16Length))
                let targetRange = NSRange(location: loc, length: len)
                context.coordinator.isEditingInternally = true
                textView.setSelectedRange(targetRange)
                textView.scrollRangeToVisible(targetRange)
                textView.showFindIndicator(for: targetRange)
                context.coordinator.isEditingInternally = false
            }
        }
    }

    static func dismantleNSView(_ scrollView: NSScrollView, coordinator: Coordinator) {
        if let textView = scrollView.documentView as? NSTextView {
            textView.delegate = nil
        }
    }

    @MainActor
    static func syncFromBinding(
        textView: NSTextView,
        coordinator: Coordinator,
        text: String,
        selectionLocationUTF16: Int,
        selectionLengthUTF16: Int,
        isEditable: Bool
    ) {
        if textView.isEditable != isEditable {
            textView.isEditable = isEditable
        }
        let hasMarkedText = textView.hasMarkedText()
        // Never overwrite text, attributes, or selection while CJK / IME composition is active.
        guard !hasMarkedText else { return }

        if NativeMarkdownIMESyncPolicy.shouldApplyBindingTextUpdate(
            hasMarkedText: hasMarkedText,
            uiViewText: textView.string,
            bindingText: text
        ) {
            coordinator.isEditingInternally = true
            defer { coordinator.isEditingInternally = false }
            textView.breakUndoCoalescing()
            coordinator.replaceTextAndTint(in: textView, rawText: text)
            let total = (textView.string as NSString).length
            let clampedLoc = max(0, min(total, selectionLocationUTF16))
            let clampedLen = max(0, min(total - clampedLoc, selectionLengthUTF16))
            let desired = NSRange(location: clampedLoc, length: clampedLen)
            if textView.selectedRange() != desired {
                textView.setSelectedRange(desired)
            }
        } else if NativeMarkdownIMESyncPolicy.shouldApplyBindingSelection(
            hasMarkedText: hasMarkedText,
            isEditingInternally: coordinator.isEditingInternally
        ) {
            let total = (textView.string as NSString).length
            let clampedLoc = max(0, min(total, selectionLocationUTF16))
            let clampedLen = max(0, min(total - clampedLoc, selectionLengthUTF16))
            let desired = NSRange(location: clampedLoc, length: clampedLen)
            if textView.selectedRange() != desired {
                coordinator.isEditingInternally = true
                defer { coordinator.isEditingInternally = false }
                textView.setSelectedRange(desired)
            }
        }
    }

    @MainActor
    final class Coordinator: NSObject, NSTextViewDelegate {
        static let baseFont = NSFont.monospacedSystemFont(ofSize: 13.5, weight: .regular)
        static let boldFont = NSFont.monospacedSystemFont(ofSize: 13.5, weight: .bold)
        static let headingFont = NSFont.systemFont(ofSize: 16, weight: .bold)
        private static let wikilinkRegex = try? NSRegularExpression(pattern: "\\[\\[[^\\]\\n]+\\]\\]")
        private static let inlineCodeRegex = try? NSRegularExpression(pattern: "`[^`\\n]+`")

        var parent: MacMarkdownNSTextView
        var isEditingInternally = false
        var lastFindSignature: String = ""
        var lastFindScrollNonce: UInt64 = 0

        init(parent: MacMarkdownNSTextView) {
            self.parent = parent
        }

        func textDidChange(_ notification: Notification) {
            guard let textView = notification.object as? NSTextView else { return }
            guard !textView.hasMarkedText() else { return }
            isEditingInternally = true
            defer { isEditingInternally = false }

            let raw = textView.string
            if parent.text != raw {
                parent.text = raw
            }
            let sel = textView.selectedRange()
            if parent.selectionLocationUTF16 != sel.location {
                parent.selectionLocationUTF16 = sel.location
            }
            if parent.selectionLengthUTF16 != sel.length {
                parent.selectionLengthUTF16 = sel.length
            }
            applySyntaxAttributesInPlace(to: textView, rawText: raw)
        }

        func textViewDidChangeSelection(_ notification: Notification) {
            guard let textView = notification.object as? NSTextView else { return }
            guard NativeMarkdownIMESyncPolicy.shouldPublishSelectionChange(
                hasMarkedText: textView.hasMarkedText(),
                isEditingInternally: isEditingInternally
            ) else { return }
            let sel = textView.selectedRange()
            if parent.selectionLocationUTF16 != sel.location || parent.selectionLengthUTF16 != sel.length {
                parent.selectionLocationUTF16 = sel.location
                parent.selectionLengthUTF16 = sel.length
            }
        }

        func replaceTextAndTint(in textView: NSTextView, rawText: String) {
            guard !textView.hasMarkedText() else { return }
            if let storage = textView.textStorage {
                storage.beginEditing()
                storage.replaceCharacters(in: NSRange(location: 0, length: storage.length), with: rawText)
                storage.endEditing()
            } else {
                textView.string = rawText
            }
            applySyntaxAttributesInPlace(to: textView, rawText: rawText)
        }

        func applySyntaxAttributesInPlace(to textView: NSTextView, rawText: String) {
            guard !textView.hasMarkedText(), let storage = textView.textStorage else { return }
            let ns = rawText as NSString
            let fullLength = min(ns.length, storage.length)
            let baseAttributes: [NSAttributedString.Key: Any] = [
                .font: Self.baseFont,
                .foregroundColor: NSColor.labelColor,
            ]

            guard fullLength > 0 else {
                textView.typingAttributes = baseAttributes
                return
            }

            let fullRange = NSRange(location: 0, length: fullLength)
            let accentColor = NSColor.controlAccentColor
            let okColor = NSColor.systemGreen
            let mutedColor = NSColor.secondaryLabelColor
            let codeBg = NSColor.quaternaryLabelColor.withAlphaComponent(0.18)

            storage.beginEditing()
            storage.setAttributes(baseAttributes, range: fullRange)

            if fullLength <= MacNotesPolicy.maxSyntaxHighlightUTF16Length {
                var idx = 0
                var inFence = false
                while idx < fullLength {
                    let lineRange = ns.lineRange(for: NSRange(location: idx, length: 0))
                    guard NSMaxRange(lineRange) <= fullLength else { break }
                    let line = ns.substring(with: lineRange)
                    let trimmed = line.trimmingCharacters(in: .whitespaces)

                    if trimmed.hasPrefix("```") || trimmed.hasPrefix("~~~") {
                        inFence.toggle()
                        storage.addAttributes([
                            .foregroundColor: accentColor,
                            .font: Self.boldFont,
                            .backgroundColor: codeBg,
                        ], range: lineRange)
                    } else if inFence {
                        storage.addAttributes([
                            .foregroundColor: mutedColor,
                            .backgroundColor: codeBg,
                        ], range: lineRange)
                    } else if trimmed.hasPrefix("#") {
                        storage.addAttributes([
                            .font: Self.headingFont,
                            .foregroundColor: accentColor,
                        ], range: lineRange)
                    } else if trimmed.hasPrefix("- [ ]") || trimmed.hasPrefix("* [ ]") {
                        let prefixLen = min(lineRange.length, 6)
                        storage.addAttribute(
                            .foregroundColor,
                            value: accentColor,
                            range: NSRange(location: lineRange.location, length: prefixLen)
                        )
                    } else if trimmed.hasPrefix("- [x]") || trimmed.hasPrefix("- [X]")
                                || trimmed.hasPrefix("* [x]") || trimmed.hasPrefix("* [X]") {
                        storage.addAttribute(.foregroundColor, value: okColor, range: lineRange)
                    } else if trimmed.hasPrefix(">") {
                        storage.addAttribute(.foregroundColor, value: mutedColor, range: lineRange)
                    }

                    idx = NSMaxRange(lineRange)
                }

                if let regex = Self.wikilinkRegex {
                    for match in regex.matches(in: rawText, range: fullRange) {
                        storage.addAttributes([
                            .foregroundColor: accentColor,
                            .font: Self.boldFont,
                        ], range: match.range)
                    }
                }
                if let regex = Self.inlineCodeRegex {
                    for match in regex.matches(in: rawText, range: fullRange) {
                        storage.addAttributes([
                            .backgroundColor: codeBg,
                            .foregroundColor: accentColor,
                        ], range: match.range)
                    }
                }
            }

            // Overlay case-insensitive in-note Find highlights (PA-457).
            if !parent.findMatches.isEmpty {
                let inactiveBg = NSColor.systemYellow.withAlphaComponent(0.35)
                let activeBg = NSColor.systemOrange.withAlphaComponent(0.60)
                for match in parent.findMatches {
                    guard match.utf16Location >= 0,
                          match.utf16Location + match.utf16Length <= fullLength else { continue }
                    let bg = (match.index == parent.activeFindMatchIndex) ? activeBg : inactiveBg
                    storage.addAttribute(.backgroundColor, value: bg, range: match.nsRange)
                }
            }
            storage.endEditing()
            textView.typingAttributes = baseAttributes
        }
    }
}

// MARK: - Native macOS Markdown Quick-Editor View (PA-422)

/// Native `NSTextView`-backed Markdown quick-editor toggled directly inside
/// `MacNoteReaderView` (`Read` <-> `Quick Edit`).
///
/// Features:
/// - CJK IME-safe `MacMarkdownNSTextView` with lightweight syntax tinting and native undo.
/// - Formatting toolbar with keyboard shortcuts (`⌘1`..`⌘3`, `⌘B`, `⌘I`, `⌘E`, `⌥⌘C`,
///   `⌘⇧X`, `⌘L`, `⌘S`, `⌘⇧P`).
/// - Live `[[wikilink]]` autocomplete backed by `NativeMarkdownEditorFormatter`.
/// - On-device voice dictation (`MacSpeechDictationController`) with explicit cloud disclosure.
/// - Optional side-by-side live Markdown preview (`HSplitView` + `MacNoteMarkdownView`).
/// - `baseVersion`-checked saves (`PUT .../note`) with parked HTTP 409 conflict banner
///   and side-by-side comparison sheet (never silently overwrites stale edits).
/// - Strict `.obsidian/` no-write invariant enforced by `NativeNoteEditorStore`.
public struct MacNoteEditorView: View {
    @ObservedObject var appState: MacAppState
    @ObservedObject var editorStore: NativeNoteEditorStore
    @ObservedObject var notesStore: NativeNotesBrowserStore
    @StateObject private var dictation = MacSpeechDictationController()

    public let profile: ServerProfile
    public let onSaved: (NativeNoteSavedSnapshot) -> Void
    public let onExitEditMode: () -> Void
    public let onOpenFullWebEditor: () -> Void
    public let onOpenWikilinkFromPreview: ((String) -> Void)?
    public let onRequestTranslate: ((String, NativeNoteTranslateContext?) -> Void)?
    public let onRequestVersionHistory: (() -> Void)?

    @State private var selectionLocationUTF16: Int = 0
    @State private var selectionLengthUTF16: Int = 0
    @State private var layoutMode: MacNotesEditorLayoutMode = .editorOnly
    @State private var dictationBaseText: String = ""
    @State private var dictationInsertLocation: Int = 0
    @State private var showingConflictCompareSheet = false
    @State private var showingRemoteCompareSheet = false
    @State private var showingDiscardAlert = false
    @State private var pendingPreviewWikilink: String?
    @State private var isDropTargeted = false
    @State private var attachmentErrorMessage: String?
    @State private var showFindBar = false
    @State private var findQuery: String = ""
    @State private var activeFindMatchIndex: Int = -1
    @State private var findScrollNonce: UInt64 = 0

    public init(
        appState: MacAppState,
        editorStore: NativeNoteEditorStore,
        notesStore: NativeNotesBrowserStore,
        profile: ServerProfile,
        onSaved: @escaping (NativeNoteSavedSnapshot) -> Void,
        onExitEditMode: @escaping () -> Void,
        onOpenFullWebEditor: @escaping () -> Void,
        onOpenWikilinkFromPreview: ((String) -> Void)? = nil,
        onRequestTranslate: ((String, NativeNoteTranslateContext?) -> Void)? = nil,
        onRequestVersionHistory: (() -> Void)? = nil
    ) {
        self.appState = appState
        self.editorStore = editorStore
        self.notesStore = notesStore
        self.profile = profile
        self.onSaved = onSaved
        self.onExitEditMode = onExitEditMode
        self.onOpenFullWebEditor = onOpenFullWebEditor
        self.onOpenWikilinkFromPreview = onOpenWikilinkFromPreview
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
        attachEditorSheets(
            to: attachEditorAlerts(
                to: attachEditorLifecycle(to: editorMainContent)
            )
        )
    }

    private var editorMainContent: some View {
        VStack(spacing: 0) {
            editorHeaderBar

            if let conflict = editorStore.parkedConflict {
                conflictBanner(conflict)
            } else if let remoteNotice = matchingRemoteUpdateNotice {
                SharedNotesRemoteUpdateBanner(
                    notice: remoteNotice,
                    isLoadingCompare: notesStore.isLoadingRemoteCompare,
                    isLocked: appState.isLocked,
                    onReload: {
                        Task { @MainActor in
                            if let latest = await notesStore.reloadActiveNoteFromRemoteNotice(profile: profile) {
                                editorStore.applyRemoteReload(document: latest)
                            }
                        }
                    },
                    onCompare: {
                        Task { @MainActor in
                            _ = await notesStore.fetchServerContentForRemoteCompare(profile: profile)
                            if !appState.isLocked && matchingRemoteUpdateNotice != nil {
                                showingRemoteCompareSheet = true
                            }
                        }
                    },
                    onDismiss: {
                        notesStore.dismissRemoteUpdateNotice()
                    }
                )
            } else if let err = attachmentErrorMessage ?? editorStore.errorMessage ?? dictation.errorMessage {
                statusStrip(icon: "exclamationmark.circle.fill", tint: .red, text: err)
                    .accessibilityIdentifier("macNoteEditor.errorBanner")
            } else if let status = editorStore.statusMessage {
                statusStrip(icon: "checkmark.circle.fill", tint: .green, text: status)
                    .accessibilityIdentifier("macNoteEditor.statusBanner")
            }

            if dictation.isListening {
                HStack(spacing: 8) {
                    Image(systemName: "mic.fill")
                        .foregroundStyle(.red)
                    Text("Dictating into note (prefers on-device speech recognition)…")
                        .font(.caption.weight(.medium))
                    Spacer()
                    Button("Stop") {
                        dictation.stop()
                    }
                    .controlSize(.mini)
                    .buttonStyle(.borderedProminent)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 6)
                .background(Color.accentColor.opacity(0.08))
            }

            let editorFindMatches = showFindBar
                ? NativeNoteFindEngine.findMatches(in: editorStore.draftText, query: findQuery)
                : []
            let clampedFindIdx = (activeFindMatchIndex >= 0 && activeFindMatchIndex < editorFindMatches.count)
                ? activeFindMatchIndex
                : (editorFindMatches.isEmpty ? -1 : 0)

            if showFindBar {
                SharedNotesFindBar(
                    query: $findQuery,
                    matchCount: editorFindMatches.count,
                    activeMatchIndex: clampedFindIdx,
                    isLocked: appState.isLocked,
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
                        showFindBar = false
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

            editorWorkspace(findMatches: editorFindMatches, activeFindIndex: clampedFindIdx)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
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
        .background(Color(nsColor: .textBackgroundColor))
        .accessibilityIdentifier("macNoteEditor.container")
    }

    private func attachEditorLifecycle<Content: View>(to content: Content) -> some View {
        content
            .onAppear {
                selectionLocationUTF16 = (editorStore.draftText as NSString).length
                selectionLengthUTF16 = 0
                dictation.onTranscriptUpdate = { recognized in
                    guard !appState.isLocked else { return }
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
            .onChange(of: appState.isLocked) { _, locked in
                if locked { clearTransientEditorUI() }
            }
            .onChange(of: appState.memoryWipeSequence) { _, _ in
                clearTransientEditorUI()
            }
            .onChange(of: appState.authLogoutSequence) { _, _ in
                clearTransientEditorUI()
            }
            .onDisappear {
                dictation.cancel()
                dictationBaseText = ""
                editorStore.cancelPendingAutosave()
            }
            .onDrop(of: SharedNotesAttachmentLoader.acceptedDropTypes, isTargeted: $isDropTargeted) { providers in
                guard !appState.isLocked, editorStore.parkedConflict == nil else { return false }
                SharedNotesAttachmentLoader.loadDroppedProviders(providers) { items in
                    guard !appState.isLocked else { return }
                    Task { @MainActor in
                        await uploadPickedAttachments(items)
                    }
                }
                return true
            }
    }

    private func attachEditorAlerts<Content: View>(to content: Content) -> some View {
        content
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
            .alert("Discard Unsaved Edits?", isPresented: Binding(
                get: { showingDiscardAlert && !appState.isLocked },
                set: { if !$0 { showingDiscardAlert = false } }
            )) {
                Button("Discard & Return to Read", role: .destructive) {
                    showingDiscardAlert = false
                    editorStore.exitEditMode()
                    onExitEditMode()
                }
                Button("Keep Editing", role: .cancel) {
                    showingDiscardAlert = false
                }
            } message: {
                Text("You have unsaved changes in this note. Save first or discard them?")
            }
            .alert("Discard Unsaved Edits?", isPresented: Binding(
                get: { pendingPreviewWikilink != nil && !appState.isLocked },
                set: { if !$0 { pendingPreviewWikilink = nil } }
            )) {
                Button("Discard & Follow Link", role: .destructive) {
                    if let target = pendingPreviewWikilink {
                        pendingPreviewWikilink = nil
                        editorStore.exitEditMode()
                        onOpenWikilinkFromPreview?(target)
                    }
                }
                Button("Cancel", role: .cancel) {
                    pendingPreviewWikilink = nil
                }
            } message: {
                Text("Following this wikilink will leave the current note and discard your unsaved edits.")
            }
    }

    private func attachEditorSheets<Content: View>(to content: Content) -> some View {
        content
            .sheet(isPresented: Binding(
                get: { showingRemoteCompareSheet && !appState.isLocked && matchingRemoteUpdateNotice != nil },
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
                            Task { @MainActor in
                                if let latest = await notesStore.reloadActiveNoteFromRemoteNotice(profile: profile) {
                                    editorStore.applyRemoteReload(document: latest)
                                }
                            }
                        },
                        onOverwriteWithMine: {
                            showingRemoteCompareSheet = false
                            Task { @MainActor in
                                let outcome = await editorStore.overwriteRemoteUpdateWithMine(
                                    profile: profile,
                                    serverVersion: notice.version,
                                    explicitConfirmation: true
                                )
                                if case .saved(let snapshot) = outcome {
                                    notesStore.dismissRemoteUpdateNotice()
                                    onSaved(snapshot)
                                }
                            }
                        }
                    )
                }
            }
            .sheet(isPresented: Binding(
                get: { showingConflictCompareSheet && !appState.isLocked && editorStore.parkedConflict != nil },
                set: { showingConflictCompareSheet = $0 }
            )) {
                if let conflict = editorStore.parkedConflict {
                    conflictComparisonSheet(conflict)
                }
            }
    }

    private func clearTransientEditorUI() {
        dictation.cancel()
        dictationBaseText = ""
        showingConflictCompareSheet = false
        showingRemoteCompareSheet = false
        showingDiscardAlert = false
        pendingPreviewWikilink = nil
        isDropTargeted = false
        attachmentErrorMessage = nil
        showFindBar = false
        findQuery = ""
        activeFindMatchIndex = -1
        editorStore.cancelPendingAutosave()
    }

    // MARK: - Workspace (Editor Only vs Split Live Preview)

    @ViewBuilder
    private func editorWorkspace(
        findMatches: [NativeNoteFindMatch],
        activeFindIndex: Int
    ) -> some View {
        let editorPane = MacMarkdownNSTextView(
            text: $editorStore.draftText,
            selectionLocationUTF16: $selectionLocationUTF16,
            selectionLengthUTF16: $selectionLengthUTF16,
            isEditable: !appState.isLocked && editorStore.parkedConflict == nil,
            findMatches: findMatches,
            activeFindMatchIndex: activeFindIndex,
            findScrollNonce: findScrollNonce
        )
        .frame(minWidth: 280, maxWidth: .infinity, maxHeight: .infinity)

        if layoutMode == .sideBySidePreview {
            HSplitView {
                editorPane
                ScrollView {
                    VStack(alignment: .leading, spacing: 10) {
                        HStack {
                            Label("Live Preview", systemImage: "eye")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(.secondary)
                            Spacer()
                            Text("Checkboxes read-only while editing")
                                .font(.caption2)
                                .foregroundStyle(.tertiary)
                        }
                        Divider()
                        MacNoteMarkdownView(
                            markdown: editorStore.draftText,
                            isInteractiveCheckboxesEnabled: false,
                            isLocked: appState.isLocked,
                            findQuery: showFindBar ? findQuery : "",
                            richContext: notesStore.activeVault.map { vault in
                                SharedNoteRichContext(
                                    profile: profile,
                                    cookieProvider: appState.cookieProvider,
                                    vaultID: vault.vaultID,
                                    hostID: vault.hostID,
                                    sourcePath: editorStore.notePath,
                                    entries: notesStore.entries,
                                    aliasesByPath: notesStore.aliasesByPath,
                                    embeddedNoteContents: notesStore.embeddedNoteContents,
                                    failedEmbeddedNotePaths: notesStore.failedEmbeddedNotePaths,
                                    isTreeTruncated: notesStore.isTreeTruncated,
                                    isOnline: appState.networkObserver.isOnline
                                )
                            },
                            onTapWikilink: onOpenWikilinkFromPreview.map { handler in
                                { rawInner in
                                    if editorStore.hasUnsavedChanges {
                                        pendingPreviewWikilink = rawInner
                                    } else {
                                        editorStore.exitEditMode()
                                        handler(rawInner)
                                    }
                                }
                            }
                        )
                    }
                    .padding(18)
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .background(Color(nsColor: .textBackgroundColor))
                .frame(minWidth: 280, maxWidth: .infinity, maxHeight: .infinity)
                .accessibilityIdentifier("macNoteEditor.previewPane")
            }
        } else {
            editorPane
        }
    }

    // MARK: - Header & Formatting Toolbar

    private var editorHeaderBar: some View {
        HStack(spacing: 10) {
            Button {
                guard !appState.isLocked else { return }
                if dictation.isListening { dictation.stop() }
                if editorStore.hasUnsavedChanges {
                    showingDiscardAlert = true
                } else {
                    editorStore.exitEditMode()
                    onExitEditMode()
                }
            } label: {
                Label("Read", systemImage: "book.pages")
                    .font(.caption.weight(.semibold))
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .accessibilityIdentifier("macNoteEditor.readModeButton")

            VStack(alignment: .leading, spacing: 1) {
                HStack(spacing: 6) {
                    Text(editorStore.notePath.map(NativeNotesPathPolicy.displayTitle(for:)) ?? "Quick Edit")
                        .font(.subheadline.weight(.semibold))
                        .lineLimit(1)
                    if editorStore.isDirty {
                        Circle()
                            .fill(Color.orange)
                            .frame(width: 6, height: 6)
                            .help("Unsaved changes")
                    }
                }
                Text(
                    "\(editorStore.isAutosavePending ? "Autosaving…" : (editorStore.isDirty ? "Unsaved changes" : "Saved")) · \(MacNotesPolicy.formatLineAndWordCount(editorStore.draftText))"
                )
                .font(.caption2)
                .foregroundStyle(editorStore.isDirty ? .orange : .secondary)
            }

            Spacer(minLength: 4)

            Toggle(
                "Autosave",
                isOn: Binding(
                    get: { editorStore.isAutosaveEnabled },
                    set: { enabled in
                        editorStore.isAutosaveEnabled = enabled
                        if enabled {
                            editorStore.scheduleAutosaveIfEnabled(profile: profile) { snapshot in
                                onSaved(snapshot)
                            }
                        } else {
                            editorStore.cancelPendingAutosave()
                        }
                    }
                )
            )
            .toggleStyle(.checkbox)
            .font(.caption)
            .disabled(appState.isLocked || editorStore.parkedConflict != nil)
            .help("Opt-in debounced autosave (respects baseVersion conflict detection)")
            .accessibilityIdentifier("macNoteEditor.autosaveToggle")

            if let onRequestVersionHistory {
                Button {
                    guard !appState.isLocked else { return }
                    onRequestVersionHistory()
                } label: {
                    Label("History", systemImage: "clock.arrow.circlepath")
                        .font(.caption.weight(.semibold))
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .help("File Version History & Restore")
                .accessibilityIdentifier("macNoteEditor.versionHistoryButton")
            }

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
            .accessibilityIdentifier("macNoteEditor.findButton")

            Button {
                layoutMode = (layoutMode == .editorOnly) ? .sideBySidePreview : .editorOnly
            } label: {
                Label(
                    layoutMode == .sideBySidePreview ? "Hide Preview" : "Preview",
                    systemImage: layoutMode == .sideBySidePreview ? "rectangle" : "rectangle.split.2x1"
                )
                .font(.caption.weight(.semibold))
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .keyboardShortcut("p", modifiers: [.command, .shift])
            .help("Toggle side-by-side Markdown preview (⌘⇧P)")
            .accessibilityIdentifier("macNoteEditor.togglePreviewButton")

            Button {
                onOpenFullWebEditor()
            } label: {
                Image(systemName: "safari")
            }
            .buttonStyle(.borderless)
            .help("Open in Full Web Editor")
            .accessibilityLabel("Open in Full Web Editor")

            Button {
                saveNow()
            } label: {
                HStack(spacing: 4) {
                    if editorStore.isSaving {
                        ProgressView().controlSize(.mini)
                    } else {
                        Image(systemName: "checkmark")
                            .font(.caption2.weight(.bold))
                    }
                    Text("Save")
                        .font(.caption.weight(.semibold))
                }
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.small)
            .keyboardShortcut("s", modifiers: [.command])
            .disabled(!editorStore.canSave)
            .help("Save note with baseVersion conflict check (⌘S)")
            .accessibilityIdentifier("macNoteEditor.saveButton")
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(Color(nsColor: .controlBackgroundColor))
        .overlay(Divider(), alignment: .bottom)
    }

    private var formattingToolbar: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 5) {
                toolbarButton("H1", help: "Heading 1 (⌘1)", key: "1", modifiers: [.command], id: "h1") {
                    applyToolbar(.heading(1))
                }
                toolbarButton("H2", help: "Heading 2 (⌘2)", key: "2", modifiers: [.command], id: "h2") {
                    applyToolbar(.heading(2))
                }
                toolbarButton("H3", help: "Heading 3 (⌘3)", key: "3", modifiers: [.command], id: "h3") {
                    applyToolbar(.heading(3))
                }

                Divider().frame(height: 16).padding(.horizontal, 2)

                toolbarButton("B", help: "Bold (⌘B)", key: "b", modifiers: [.command], id: "bold") {
                    applyToolbar(.bold)
                }
                toolbarButton("I", help: "Italic (⌘I)", key: "i", modifiers: [.command], id: "italic") {
                    applyToolbar(.italic)
                }
                toolbarIconButton("chevron.left.forwardslash.chevron.right", label: "Code", help: "Inline Code (⌘E)", key: "e", modifiers: [.command], id: "inlineCode") {
                    applyToolbar(.inlineCode)
                }
                toolbarIconButton("curlybraces", label: "Fence", help: "Code Fence (⌥⌘C)", key: "c", modifiers: [.command, .option], id: "codeFence") {
                    applyToolbar(.codeFence())
                }

                Divider().frame(height: 16).padding(.horizontal, 2)

                toolbarIconButton("checklist", label: "Task", help: "Task Checkbox (⌘⇧X)", key: "x", modifiers: [.command, .shift], id: "task") {
                    applyToolbar(.taskCheckbox)
                }
                toolbarIconButton("list.bullet", label: "Bullet", help: "Bullet List", key: nil, modifiers: [], id: "bullet") {
                    applyToolbar(.bulletList)
                }
                toolbarIconButton("link", label: "[[Link]]", help: "Insert Wikilink (⌘L)", key: "l", modifiers: [.command], id: "wikilink") {
                    applyToolbar(.wikilinkTrigger)
                }

                Divider().frame(height: 16).padding(.horizontal, 2)

                Button {
                    guard !appState.isLocked else { return }
                    let picked = SharedNotesMacAttachmentPanel.pickFilesIntoRAM(isLocked: appState.isLocked)
                    if !picked.isEmpty {
                        Task { @MainActor in
                            await uploadPickedAttachments(picked)
                        }
                    }
                } label: {
                    if notesStore.isUploadingAttachment {
                        ProgressView().controlSize(.mini)
                    } else {
                        Label("Attach", systemImage: "paperclip")
                            .font(.caption.weight(.medium))
                    }
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(appState.isLocked || editorStore.parkedConflict != nil || notesStore.isUploadingAttachment)
                .help("Upload image or file into vault and insert ![[filename]]")
                .accessibilityIdentifier("macNoteEditor.toolbar.attach")

                Button {
                    guard !appState.isLocked else { return }
                    if dictation.isListening {
                        dictation.stop()
                    } else {
                        dictationBaseText = editorStore.draftText
                        dictationInsertLocation = selectionLocationUTF16
                        Task { @MainActor in
                            await dictation.start(allowCloudFallback: false)
                        }
                    }
                } label: {
                    Label(
                        dictation.isListening ? "Stop" : "Dictate",
                        systemImage: dictation.isListening ? "mic.fill" : "mic"
                    )
                    .font(.caption.weight(.medium))
                    .foregroundStyle(dictation.isListening ? .red : .primary)
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(appState.isLocked || editorStore.parkedConflict != nil)
                .help("Dictate at cursor (prefers on-device speech recognition)")
                .accessibilityIdentifier("macNoteEditor.toolbar.dictate")

                if let onRequestTranslate, !selectedEditorSubstring.isEmpty {
                    Button {
                        guard !appState.isLocked else { return }
                        let sel = selectedEditorSubstring
                        let title = editorStore.notePath.map(NativeNotesPathPolicy.displayTitle(for:))
                        let ctx = NativeNoteTranslateParser.extractMarkdownSurroundingContext(
                            markdown: editorStore.draftText,
                            selectedText: sel,
                            articleTitle: title
                        )
                        onRequestTranslate(sel, ctx)
                    } label: {
                        Label("Translate", systemImage: "globe")
                            .font(.caption.weight(.semibold))
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    .disabled(appState.isLocked)
                    .help("Fast AI Translate selected text")
                    .accessibilityIdentifier("macNoteEditor.toolbar.translate")
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
        }
        .background(Color(nsColor: .windowBackgroundColor))
    }

    @ViewBuilder
    private func toolbarButton(
        _ title: String,
        help: String,
        key: KeyEquivalent?,
        modifiers: EventModifiers,
        id: String,
        action: @escaping () -> Void
    ) -> some View {
        let base = Button(action: action) {
            Text(title)
                .font(.caption.weight(.bold).monospaced())
                .frame(minWidth: 18)
        }
        .buttonStyle(.bordered)
        .controlSize(.small)
        .disabled(appState.isLocked || editorStore.parkedConflict != nil)
        .help(help)
        .accessibilityIdentifier("macNoteEditor.toolbar.\(id)")

        if let key {
            base.keyboardShortcut(key, modifiers: modifiers)
        } else {
            base
        }
    }

    @ViewBuilder
    private func toolbarIconButton(
        _ systemImage: String,
        label: String,
        help: String,
        key: KeyEquivalent?,
        modifiers: EventModifiers,
        id: String,
        action: @escaping () -> Void
    ) -> some View {
        let base = Button(action: action) {
            Label(label, systemImage: systemImage)
                .font(.caption.weight(.medium))
        }
        .buttonStyle(.bordered)
        .controlSize(.small)
        .disabled(appState.isLocked || editorStore.parkedConflict != nil)
        .help(help)
        .accessibilityIdentifier("macNoteEditor.toolbar.\(id)")

        if let key {
            base.keyboardShortcut(key, modifiers: modifiers)
        } else {
            base
        }
    }

    private func wikilinkAutocompleteBar(
        token: NativeActiveWikilinkToken,
        suggestions: [NativeWikilinkSuggestion]
    ) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                Image(systemName: "link")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(Color.accentColor)
                ForEach(suggestions) { suggestion in
                    Button {
                        let result = NativeMarkdownEditorFormatter.completeWikilink(
                            suggestion: suggestion,
                            token: token,
                            in: editorStore.draftText
                        )
                        editorStore.draftText = result.text
                        selectionLocationUTF16 = result.selectionLocationUTF16
                        selectionLengthUTF16 = result.selectionLengthUTF16
                    } label: {
                        HStack(spacing: 4) {
                            Text(suggestion.title)
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(Color.accentColor)
                                .lineLimit(1)
                            if !suggestion.folderHint.isEmpty {
                                Text(suggestion.folderHint)
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                            }
                        }
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .background(Color.accentColor.opacity(0.12), in: RoundedRectangle(cornerRadius: 6))
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("macNoteEditor.wikilinkSuggestion.\(suggestion.title)")
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
        }
        .background(Color(nsColor: .controlBackgroundColor))
        .overlay(Divider(), alignment: .top)
        .accessibilityIdentifier("macNoteEditor.wikilinkBar")
    }

    // MARK: - HTTP 409 Conflict Banner & Side-by-Side Comparison

    private func conflictBanner(_ conflict: NativeNoteEditorConflict) -> some View {
        HStack(spacing: 10) {
            Image(systemName: "exclamationmark.triangle.fill")
                .foregroundStyle(.orange)
            VStack(alignment: .leading, spacing: 2) {
                Text("Version Conflict (409) — Not Overwritten")
                    .font(.caption.weight(.bold))
                Text(
                    conflict.actorLabel.map { "Changed on server by \($0). Review before reloading or saving." }
                        ?? conflict.message
                )
                .font(.caption2)
                .foregroundStyle(.secondary)
            }
            Spacer(minLength: 4)
            Button {
                showingConflictCompareSheet = true
            } label: {
                Label("Compare & Resolve", systemImage: "arrow.left.arrow.right")
            }
            .buttonStyle(.borderedProminent)
            .tint(.orange)
            .controlSize(.small)
            .accessibilityIdentifier("macNoteEditor.conflictCompareButton")

            Button("Reload Server") {
                reloadFromServer()
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .disabled(editorStore.isReloadingConflict)
            .accessibilityIdentifier("macNoteEditor.conflictReloadButton")
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 9)
        .background(Color.orange.opacity(0.12))
        .overlay(Divider(), alignment: .bottom)
        .accessibilityIdentifier("macNoteEditor.conflictBanner")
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
                reloadFromServer()
            },
            onOverwriteWithMine: {
                showingConflictCompareSheet = false
                Task { @MainActor in
                    let outcome = await editorStore.resolveConflictKeepMine(
                        profile: profile,
                        explicitConfirmation: true
                    )
                    if case .saved(let snapshot) = outcome {
                        onSaved(snapshot)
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

    private func uploadPickedAttachments(_ items: [SharedNotesPickedAttachment]) async {
        guard !appState.isLocked, !items.isEmpty else { return }
        attachmentErrorMessage = nil
        for item in items {
            guard !appState.isLocked else { return }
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
            } else {
                attachmentErrorMessage = notesStore.errorMessage ?? "Could not upload attachment."
            }
        }
    }

    private func statusStrip(icon: String, tint: Color, text: String) -> some View {
        HStack(spacing: 8) {
            Image(systemName: icon)
                .foregroundStyle(tint)
            Text(text)
                .font(.caption)
                .lineLimit(2)
            Spacer()
            Button {
                attachmentErrorMessage = nil
                editorStore.dismissMessages()
                dictation.errorMessage = nil
            } label: {
                Image(systemName: "xmark")
                    .font(.caption2.weight(.bold))
            }
            .buttonStyle(.borderless)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 7)
        .background(tint.opacity(0.10))
    }

    // MARK: - Actions

    private func applyToolbar(_ action: NativeMarkdownToolbarAction) {
        guard !appState.isLocked, editorStore.parkedConflict == nil else { return }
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
        guard !appState.isLocked, editorStore.canSave else { return }
        if dictation.isListening { dictation.stop() }
        Task { @MainActor in
            let outcome = await editorStore.save(profile: profile)
            if case .saved(let snapshot) = outcome {
                onSaved(snapshot)
            }
        }
    }

    private func reloadFromServer() {
        guard !appState.isLocked else { return }
        Task { @MainActor in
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
            }
        }
    }
}
#endif
