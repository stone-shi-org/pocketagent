import Foundation
import PocketAgentCore
import SwiftUI

// MARK: - Inline Annotation Color Palette & Tap-to-Inspect Popover (PA-459)

public enum SharedNotesAnnotationPalette {
    public static func highlightFill(for color: NativeNoteAnnotationColor, scheme: ColorScheme) -> Color {
        let opacity: Double = scheme == .dark ? 0.36 : 0.32
        switch color {
        case .yellow: return Color.yellow.opacity(opacity)
        case .green: return Color.green.opacity(scheme == .dark ? 0.32 : 0.25)
        case .blue: return Color.blue.opacity(scheme == .dark ? 0.32 : 0.22)
        case .pink: return Color.pink.opacity(scheme == .dark ? 0.34 : 0.24)
        case .purple: return Color.purple.opacity(scheme == .dark ? 0.34 : 0.22)
        }
    }

    public static func swatchColor(for color: NativeNoteAnnotationColor) -> Color {
        switch color {
        case .yellow: return Color(red: 0.85, green: 0.65, blue: 0.05)
        case .green: return Color(red: 0.16, green: 0.62, blue: 0.36)
        case .blue: return Color(red: 0.16, green: 0.48, blue: 0.88)
        case .pink: return Color(red: 0.86, green: 0.25, blue: 0.52)
        case .purple: return Color(red: 0.55, green: 0.30, blue: 0.84)
        }
    }

    public static func calloutIcon(for style: NativeNoteAnnotationCalloutStyle?) -> String {
        switch style {
        case .definition: return "book.closed"
        case .tip: return "lightbulb"
        case .warning: return "exclamationmark.triangle"
        case .question: return "questionmark.circle"
        case .note, .none: return "note.text"
        }
    }
}

/// Cross-platform Tap-to-Inspect popover/sheet for an inline personal annotation
/// (Highlight / Remark / Callout). Strictly respects read-only `.invalid` sidecars
/// (disabling Edit and Delete while keeping View, Translate, and Ask Vault AI active).
public struct SharedNotesAnnotationInspectSheet: View {
    @ObservedObject public var annotationsStore: NativeAnnotationsStore
    public let annotation: NativeNoteAnnotation
    public let document: NativeNoteDocument
    public let profile: ServerProfile
    public let isLocked: Bool
    public let onAskVaultAI: ((String) -> Void)?
    public let onTranslateQuote: ((String) -> Void)?
    public let onDismiss: () -> Void

    @State private var isEditing = false
    @State private var draftKind: NativeNoteAnnotationKind
    @State private var draftColor: NativeNoteAnnotationColor
    @State private var draftCalloutStyle: NativeNoteAnnotationCalloutStyle
    @State private var draftDisplayMode: NativeNoteAnnotationDisplayMode
    @State private var draftTitle: String
    @State private var draftBody: String
    @State private var confirmingDelete = false
    @State private var localError: String?

    public init(
        annotationsStore: NativeAnnotationsStore,
        annotation: NativeNoteAnnotation,
        document: NativeNoteDocument,
        profile: ServerProfile,
        isLocked: Bool,
        onAskVaultAI: ((String) -> Void)? = nil,
        onTranslateQuote: ((String) -> Void)? = nil,
        onDismiss: @escaping () -> Void
    ) {
        self.annotationsStore = annotationsStore
        self.annotation = annotation
        self.document = document
        self.profile = profile
        self.isLocked = isLocked
        self.onAskVaultAI = onAskVaultAI
        self.onTranslateQuote = onTranslateQuote
        self.onDismiss = onDismiss
        _draftKind = State(initialValue: annotation.kind == .ink ? .remark : annotation.kind)
        _draftColor = State(initialValue: annotation.color)
        _draftCalloutStyle = State(initialValue: annotation.calloutStyle ?? .note)
        _draftDisplayMode = State(initialValue: annotation.displayMode)
        _draftTitle = State(initialValue: annotation.title ?? "")
        _draftBody = State(initialValue: annotation.body)
    }

    private var liveAnnotation: NativeNoteAnnotation {
        annotationsStore.annotations.first(where: { $0.id == annotation.id }) ?? annotation
    }

    private var canMutate: Bool {
        !isLocked
            && !annotationsStore.isSidecarReadOnly
            && liveAnnotation.isEditableNatively
            && !annotationsStore.isMutating
    }

    public var body: some View {
        let minTouch: CGFloat = NotesPlatform.isMac ? 28 : 44
        VStack(alignment: .leading, spacing: 12) {
            // Header
            HStack(spacing: 8) {
                Circle()
                    .fill(SharedNotesAnnotationPalette.swatchColor(for: liveAnnotation.color))
                    .frame(width: 10, height: 10)
                Text(liveAnnotation.kind.displayName)
                    .font(.headline)
                    .foregroundStyle(NotesPlatformColor.text)
                if let style = liveAnnotation.calloutStyle, liveAnnotation.kind == .callout {
                    Text(style.displayName)
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(NotesPlatformColor.accent)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2)
                        .background(NotesPlatformColor.accent.opacity(0.12), in: Capsule())
                }
                if liveAnnotation.source != "user" {
                    Text(liveAnnotation.source == "ask_ai" ? "Ask AI" : "Agent")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(NotesPlatformColor.textDim)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(NotesPlatformColor.elevated, in: Capsule())
                }
                Spacer()
                Button(action: onDismiss) {
                    Image(systemName: "xmark.circle.fill")
                        .font(.title3)
                        .foregroundStyle(NotesPlatformColor.textDim)
                        .frame(minWidth: minTouch, minHeight: minTouch)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Close annotation inspector")
            }

            if annotationsStore.isSidecarReadOnly {
                SharedNotesBannerCard(
                    icon: "lock.doc",
                    tint: NotesPlatformColor.warn,
                    message: annotationsStore.sidecarError ?? "Annotation sidecar is invalid and strictly read-only.",
                    identifier: "\(NotesPlatform.accessibilityPrefix).annotationInspect.readOnlyBanner"
                )
            }

            if let err = localError ?? annotationsStore.errorMessage {
                SharedNotesBannerCard(
                    icon: "exclamationmark.circle.fill",
                    tint: NotesPlatformColor.danger,
                    message: err,
                    identifier: "\(NotesPlatform.accessibilityPrefix).annotationInspect.errorBanner"
                )
            }

            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    // Quoted passage
                    if !liveAnnotation.quote.exact.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        HStack(alignment: .top, spacing: 8) {
                            RoundedRectangle(cornerRadius: 2)
                                .fill(SharedNotesAnnotationPalette.swatchColor(for: liveAnnotation.color))
                                .frame(width: 3)
                            Text(liveAnnotation.quote.exact)
                                .font(.callout)
                                .foregroundStyle(NotesPlatformColor.textDim)
                                .textSelection(.enabled)
                        }
                        .padding(10)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(NotesPlatformColor.elevated, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    }

                    if isEditing {
                        editForm
                    } else {
                        if let title = liveAnnotation.title, !title.isEmpty {
                            Text(title)
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(NotesPlatformColor.text)
                                .textSelection(.enabled)
                        }
                        if !liveAnnotation.body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                            Text(liveAnnotation.body)
                                .font(.body)
                                .foregroundStyle(NotesPlatformColor.text)
                                .textSelection(.enabled)
                        } else if liveAnnotation.kind == .highlight {
                            Text("Highlight only — tap Edit to add a personal remark or callout note.")
                                .font(.caption)
                                .foregroundStyle(NotesPlatformColor.textDim)
                        }
                    }
                }
            }

            Divider()

            // Action row (all >= 44pt on iOS, never hover-only)
            if isEditing {
                HStack(spacing: 10) {
                    Button("Cancel") {
                        isEditing = false
                        localError = nil
                    }
                    .frame(minHeight: minTouch)
                    Spacer()
                    Button {
                        Task { await saveEdits() }
                    } label: {
                        if annotationsStore.isMutating {
                            ProgressView().controlSize(.small)
                        } else {
                            Label("Save Changes", systemImage: "checkmark")
                                .font(.subheadline.weight(.semibold))
                        }
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(!canMutate)
                    .frame(minHeight: minTouch)
                    .accessibilityIdentifier("\(NotesPlatform.accessibilityPrefix).annotationInspect.saveButton")
                }
            } else {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        if let onAskVaultAI {
                            Button {
                                guard !isLocked else { return }
                                let prompt = NativeAnnotationsAskAIFormatter.formatQuotedPrompt(
                                    noteTitle: document.title,
                                    notePath: document.path,
                                    annotation: liveAnnotation
                                )
                                onDismiss()
                                onAskVaultAI(prompt)
                            } label: {
                                Label("Ask Vault AI", systemImage: "sparkles")
                                    .font(.caption.weight(.semibold))
                                    .padding(.horizontal, 10)
                                    .frame(minHeight: minTouch)
                            }
                            .buttonStyle(.borderedProminent)
                            .accessibilityIdentifier("\(NotesPlatform.accessibilityPrefix).annotationInspect.askAIButton")
                        }

                        if let onTranslateQuote,
                           !liveAnnotation.quote.exact.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                            Button {
                                guard !isLocked else { return }
                                let quote = liveAnnotation.quote.exact
                                onDismiss()
                                onTranslateQuote(quote)
                            } label: {
                                Label("Translate", systemImage: "globe")
                                    .font(.caption.weight(.semibold))
                                    .padding(.horizontal, 10)
                                    .frame(minHeight: minTouch)
                            }
                            .buttonStyle(.bordered)
                            .accessibilityIdentifier("\(NotesPlatform.accessibilityPrefix).annotationInspect.translateButton")
                        }

                        Button {
                            guard canMutate else { return }
                            draftKind = liveAnnotation.kind == .ink ? .remark : liveAnnotation.kind
                            draftColor = liveAnnotation.color
                            draftCalloutStyle = liveAnnotation.calloutStyle ?? .note
                            draftDisplayMode = liveAnnotation.displayMode
                            draftTitle = liveAnnotation.title ?? ""
                            draftBody = liveAnnotation.body
                            isEditing = true
                        } label: {
                            Label("Edit", systemImage: "pencil")
                                .font(.caption.weight(.semibold))
                                .padding(.horizontal, 10)
                                .frame(minHeight: minTouch)
                        }
                        .buttonStyle(.bordered)
                        .disabled(!canMutate)
                        .accessibilityIdentifier("\(NotesPlatform.accessibilityPrefix).annotationInspect.editButton")

                        Button(role: .destructive) {
                            guard canMutate else { return }
                            confirmingDelete = true
                        } label: {
                            Label("Delete", systemImage: "trash")
                                .font(.caption.weight(.semibold))
                                .padding(.horizontal, 10)
                                .frame(minHeight: minTouch)
                        }
                        .buttonStyle(.bordered)
                        .disabled(!canMutate)
                        .accessibilityIdentifier("\(NotesPlatform.accessibilityPrefix).annotationInspect.deleteButton")
                    }
                }
            }
        }
        .padding(16)
        .frame(minWidth: NotesPlatform.isMac ? 360 : nil, minHeight: NotesPlatform.isMac ? 260 : nil)
        .background(NotesPlatformColor.background)
        .alert("Delete Annotation?", isPresented: $confirmingDelete) {
            Button("Delete", role: .destructive) {
                Task {
                    let outcome = await annotationsStore.deleteAnnotation(
                        id: liveAnnotation.id,
                        profile: profile
                    )
                    if case .deleted = outcome {
                        NotesPlatform.triggerHaptic(.success, isLocked: isLocked)
                        onDismiss()
                    }
                }
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("This removes your personal \(liveAnnotation.kind.displayName.lowercased()) from this note's sidecar.")
        }
        .onChange(of: isLocked) { _, locked in
            if locked { onDismiss() }
        }
    }

    private var editForm: some View {
        VStack(alignment: .leading, spacing: 10) {
            Picker("Kind", selection: $draftKind) {
                Text("Highlight").tag(NativeNoteAnnotationKind.highlight)
                Text("Remark").tag(NativeNoteAnnotationKind.remark)
                Text("Callout").tag(NativeNoteAnnotationKind.callout)
            }
            .pickerStyle(.segmented)

            HStack(spacing: 10) {
                Text("Color")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(NotesPlatformColor.textDim)
                ForEach(NativeNoteAnnotationColor.allCases) { color in
                    Button {
                        draftColor = color
                    } label: {
                        Circle()
                            .fill(SharedNotesAnnotationPalette.swatchColor(for: color))
                            .frame(width: 22, height: 22)
                            .overlay(
                                Circle()
                                    .stroke(draftColor == color ? NotesPlatformColor.text : Color.clear, lineWidth: 2)
                            )
                            .frame(minWidth: NotesPlatform.isMac ? 26 : 36, minHeight: NotesPlatform.isMac ? 26 : 36)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(color.displayName)
                }
            }

            if draftKind == .callout {
                HStack(spacing: 10) {
                    Picker("Style", selection: $draftCalloutStyle) {
                        ForEach(NativeNoteAnnotationCalloutStyle.allCases) { style in
                            Text(style.displayName).tag(style)
                        }
                    }
                    Picker("Display", selection: $draftDisplayMode) {
                        Text("Popover").tag(NativeNoteAnnotationDisplayMode.popover)
                        Text("Inline").tag(NativeNoteAnnotationDisplayMode.inline)
                    }
                    .pickerStyle(.segmented)
                }
            }

            TextField("Optional title", text: $draftTitle)
                .textFieldStyle(.roundedBorder)

            TextEditor(text: $draftBody)
                .font(.body)
                .frame(minHeight: 90)
                .padding(6)
                .background(NotesPlatformColor.elevated, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .stroke(NotesPlatformColor.border, lineWidth: 1)
                )
        }
    }

    private func saveEdits() async {
        guard canMutate else { return }
        let draft = NativeAnnotationDraft(
            kind: draftKind,
            color: draftColor,
            calloutStyle: draftKind == .callout ? draftCalloutStyle : nil,
            displayMode: draftKind == .callout ? draftDisplayMode : .popover,
            title: draftTitle,
            body: draftBody,
            quoteExact: liveAnnotation.quote.exact,
            quotePrefix: liveAnnotation.quote.prefix,
            quoteSuffix: liveAnnotation.quote.suffix,
            startOffset: liveAnnotation.startOffset,
            endOffset: liveAnnotation.endOffset,
            headingAnchor: liveAnnotation.headingAnchor
        )
        if let err = draft.validationError {
            localError = err
            return
        }
        localError = nil
        let outcome = await annotationsStore.updateAnnotation(
            id: liveAnnotation.id,
            draft: draft,
            profile: profile
        )
        if case .saved = outcome {
            NotesPlatform.triggerHaptic(.success, isLocked: isLocked)
            isEditing = false
        }
    }
}
