#if os(macOS)
import AppKit
import Foundation
import PocketAgentCore
import SwiftUI

/// Native macOS 14+ Personal Note Annotations panel (`PA-422`, mirrors iOS `PA-402`
/// `NativeAnnotationsSectionView`).
///
/// Reuses `NativeAnnotationsStore` and `NativeAnnotationsClient` from `PocketAgentCoreMac`:
/// - Renders color-coded Highlights, Remarks, Callouts (and read-only Ink annotations).
/// - Respects `.invalid` sidecar state fail-closed (read-only banner; never overwrites).
/// - Supports Add, Edit, and Delete (with explicit confirmation dialog) with `baseVersion` checks.
/// - Provides 1-click **Ask Vault AI** formatting the quoted anchor as an in-memory pre-fill
///   (NEVER auto-sends).
/// - Strictly memory-only: clears transient filters, drafts, and sheets immediately on App Lock,
///   logout, `memoryWipeSequence`, server switch, or deletion.
public struct MacNoteAnnotationsPanel: View {
    @ObservedObject var appState: MacAppState
    @ObservedObject var annotationsStore: NativeAnnotationsStore

    public let document: NativeNoteDocument
    public let profile: ServerProfile
    public let isSidePanel: Bool
    public let onOpenInInk: (() -> Void)?
    public let onAskVaultAI: ((String) -> Void)?
    public let onClosePanel: (() -> Void)?

    @State private var kindFilter: MacAnnotationKindFilter = .all
    @State private var showingComposerSheet = false
    @State private var editingAnnotation: NativeNoteAnnotation?
    @State private var draft = NativeAnnotationDraft()
    @State private var pendingDeleteAnnotation: NativeNoteAnnotation?

    public init(
        appState: MacAppState,
        annotationsStore: NativeAnnotationsStore,
        document: NativeNoteDocument,
        profile: ServerProfile,
        isSidePanel: Bool = true,
        onOpenInInk: (() -> Void)? = nil,
        onAskVaultAI: ((String) -> Void)? = nil,
        onClosePanel: (() -> Void)? = nil
    ) {
        self.appState = appState
        self.annotationsStore = annotationsStore
        self.document = document
        self.profile = profile
        self.isSidePanel = isSidePanel
        self.onOpenInInk = onOpenInInk
        self.onAskVaultAI = onAskVaultAI
        self.onClosePanel = onClosePanel
    }

    private var filteredAnnotations: [NativeNoteAnnotation] {
        annotationsStore.annotations.filter { kindFilter.matches($0) }
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            panelHeader

            if annotationsStore.isSidecarReadOnly {
                readOnlySidecarBanner
                    .padding(.horizontal, 12)
                    .padding(.top, 8)
            }

            if let err = annotationsStore.errorMessage, !annotationsStore.isSidecarReadOnly {
                HStack(spacing: 6) {
                    Image(systemName: "exclamationmark.circle.fill")
                        .foregroundStyle(.red)
                    Text(err)
                        .font(.caption)
                        .foregroundStyle(.red)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 4)
                }
                .padding(.horizontal, 12)
                .padding(.top, 8)
            }

            if !annotationsStore.annotations.isEmpty {
                filterBar
            }

            Divider()
                .padding(.top, 6)

            if isSidePanel {
                ScrollView {
                    annotationsContent
                        .padding(12)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                annotationsContent
                    .padding(12)
            }
        }
        .background(isSidePanel ? Color(nsColor: .controlBackgroundColor) : Color(nsColor: .textBackgroundColor))
        .clipShape(RoundedRectangle(cornerRadius: isSidePanel ? 0 : 12, style: .continuous))
        .overlay {
            if !isSidePanel {
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .stroke(Color(nsColor: .separatorColor), lineWidth: 1)
            }
        }
        .accessibilityIdentifier("macAnnotations.panel")
        .sheet(isPresented: Binding(
            get: { showingComposerSheet && !appState.isLocked },
            set: { showingComposerSheet = appState.isLocked ? false : $0 }
        )) {
            annotationComposerSheet
        }
        .confirmationDialog(
            "Delete this \(pendingDeleteAnnotation?.kind.displayName.lowercased() ?? "annotation")?",
            isPresented: Binding(
                get: { pendingDeleteAnnotation != nil && !appState.isLocked },
                set: { if !$0 { pendingDeleteAnnotation = nil } }
            ),
            titleVisibility: .visible
        ) {
            if let target = pendingDeleteAnnotation {
                Button("Delete", role: .destructive) {
                    pendingDeleteAnnotation = nil
                    Task { @MainActor in
                        _ = await annotationsStore.deleteAnnotation(id: target.id, profile: profile)
                    }
                }
            }
            Button("Cancel", role: .cancel) {
                pendingDeleteAnnotation = nil
            }
        } message: {
            Text("This removes the annotation from the note's sidecar file. The Markdown note itself is unchanged.")
        }
        .onChange(of: appState.isLocked) { _, locked in
            if locked { clearTransientState() }
        }
        .onChange(of: appState.memoryWipeSequence) { _, _ in
            clearTransientState()
        }
        .onChange(of: appState.authLogoutSequence) { _, _ in
            clearTransientState()
        }
        .onChange(of: document.id) { _, _ in
            clearTransientState()
        }
        .onDisappear {
            clearTransientState()
        }
    }

    private func clearTransientState() {
        kindFilter = .all
        showingComposerSheet = false
        editingAnnotation = nil
        draft = NativeAnnotationDraft()
        pendingDeleteAnnotation = nil
    }

    // MARK: - Header & Filters

    private var panelHeader: some View {
        HStack(spacing: 8) {
            Image(systemName: "highlighter")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(Color.accentColor)
            Text("Annotations")
                .font(.subheadline.weight(.semibold))
            if !annotationsStore.annotations.isEmpty {
                Text("\(annotationsStore.annotations.count)")
                    .font(.caption2.weight(.bold).monospacedDigit())
                    .foregroundStyle(Color.accentColor)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 1)
                    .background(Color.accentColor.opacity(0.14), in: Capsule())
            }
            Spacer(minLength: 4)

            if annotationsStore.isLoading {
                ProgressView()
                    .controlSize(.mini)
            } else if !document.isOfflineFallback {
                Button {
                    guard !appState.isLocked else { return }
                    Task { @MainActor in
                        await annotationsStore.load(
                            profile: profile,
                            vaultID: document.vaultID,
                            path: document.path,
                            hostID: document.hostID
                        )
                    }
                } label: {
                    Image(systemName: "arrow.clockwise")
                        .font(.caption)
                }
                .buttonStyle(.borderless)
                .disabled(appState.isLocked || annotationsStore.isLoading)
                .help("Reload annotations")
                .accessibilityLabel("Reload annotations")
            }

            Button {
                openCreateSheet()
            } label: {
                Label("Add", systemImage: "plus")
                    .font(.caption.weight(.semibold))
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .disabled(
                !annotationsStore.canMutateAnnotations
                    || document.isOfflineFallback
                    || appState.isLocked
            )
            .help(
                document.isOfflineFallback
                    ? "Reconnect to add annotations"
                    : (annotationsStore.isSidecarReadOnly ? "Annotations sidecar is read-only" : "Add highlight, remark, or callout")
            )
            .accessibilityIdentifier("macAnnotations.addButton")

            if let onClosePanel {
                Button {
                    onClosePanel()
                } label: {
                    Image(systemName: "xmark")
                        .font(.caption2.weight(.semibold))
                }
                .buttonStyle(.borderless)
                .help("Hide Annotations panel")
                .accessibilityLabel("Hide Annotations panel")
            }
        }
        .padding(.horizontal, 12)
        .padding(.top, 10)
    }

    private var filterBar: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 5) {
                ForEach(MacAnnotationKindFilter.allCases) { filter in
                    let isSelected = kindFilter == filter
                    Button {
                        kindFilter = filter
                    } label: {
                        Text(filter.label)
                            .font(.caption2.weight(isSelected ? .semibold : .regular))
                            .foregroundStyle(isSelected ? Color.white : Color.secondary)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3)
                            .background(
                                isSelected ? Color.accentColor : Color.secondary.opacity(0.12),
                                in: Capsule()
                            )
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("macAnnotations.filter.\(filter.rawValue)")
                }
            }
            .padding(.horizontal, 12)
            .padding(.top, 8)
        }
    }

    private var readOnlySidecarBanner: some View {
        HStack(alignment: .top, spacing: 8) {
            Image(systemName: "lock.doc.fill")
                .foregroundStyle(.orange)
            VStack(alignment: .leading, spacing: 2) {
                Text("Annotations Sidecar Read-Only")
                    .font(.caption.weight(.bold))
                Text(
                    annotationsStore.sidecarError
                        ?? "Sidecar JSON is invalid or uses a newer schema. Editing is disabled to protect your annotations."
                )
                .font(.caption2)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(9)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.orange.opacity(0.12), in: RoundedRectangle(cornerRadius: 8))
        .accessibilityIdentifier("macAnnotations.readOnlyBanner")
    }

    // MARK: - Content & Cards

    @ViewBuilder
    private var annotationsContent: some View {
        if document.isOfflineFallback {
            VStack(spacing: 6) {
                Image(systemName: "wifi.slash")
                    .font(.title3)
                    .foregroundStyle(.secondary)
                Text("Annotations require an online connection.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 20)
        } else if annotationsStore.annotations.isEmpty && !annotationsStore.isLoading && !annotationsStore.isSidecarReadOnly {
            VStack(spacing: 6) {
                Image(systemName: "highlighter")
                    .font(.title3)
                    .foregroundStyle(.secondary)
                Text("No highlights or remarks yet")
                    .font(.caption.weight(.medium))
                Text("Click Add to save a highlight, personal remark, or callout anchored to a passage in this note.")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 20)
        } else if filteredAnnotations.isEmpty && !annotationsStore.isLoading {
            Text("No \(kindFilter.label.lowercased()) on this note.")
                .font(.caption)
                .foregroundStyle(.secondary)
                .frame(maxWidth: .infinity, alignment: .center)
                .padding(.vertical, 16)
        } else {
            LazyVStack(alignment: .leading, spacing: 9) {
                ForEach(filteredAnnotations) { ann in
                    annotationCard(ann)
                }
            }
        }
    }

    private func annotationCard(_ ann: NativeNoteAnnotation) -> some View {
        let swatch = colorValue(for: ann.color)
        return VStack(alignment: .leading, spacing: 7) {
            HStack(spacing: 6) {
                Circle()
                    .fill(swatch)
                    .frame(width: 8, height: 8)
                Text(ann.calloutStyle.map { "\(ann.kind.displayName) · \($0.displayName)" } ?? ann.kind.displayName)
                    .font(.caption2.weight(.bold))
                if let title = ann.title, !title.isEmpty {
                    Text("· \(title)")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
                Spacer(minLength: 4)

                if ann.kind == .ink {
                    if let onOpenInInk {
                        Button("Ink") {
                            onOpenInInk()
                        }
                        .buttonStyle(.borderless)
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(Color.accentColor)
                    } else {
                        Text("Web only")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                } else if ann.isEditableNatively
                            && annotationsStore.canMutateAnnotations
                            && !document.isOfflineFallback
                            && !appState.isLocked {
                    Button {
                        openEditSheet(ann)
                    } label: {
                        Image(systemName: "pencil")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                    .buttonStyle(.borderless)
                    .help("Edit annotation")
                    .accessibilityLabel("Edit annotation")
                    .accessibilityIdentifier("macAnnotations.edit.\(ann.id)")

                    Button {
                        pendingDeleteAnnotation = ann
                    } label: {
                        Image(systemName: "trash")
                            .font(.caption2)
                            .foregroundStyle(.red)
                    }
                    .buttonStyle(.borderless)
                    .help("Delete annotation")
                    .accessibilityLabel("Delete annotation")
                    .accessibilityIdentifier("macAnnotations.delete.\(ann.id)")
                }
            }

            if !ann.quote.exact.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Text("“\(ann.quote.exact)”")
                    .font(.caption)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 5)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(swatch.opacity(0.20), in: RoundedRectangle(cornerRadius: 6))
                    .textSelection(.enabled)
            }

            if !ann.body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Text(ann.body)
                    .font(.caption)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
            }

            HStack(spacing: 8) {
                if let onAskVaultAI {
                    Button {
                        guard !appState.isLocked else { return }
                        let prompt = NativeAnnotationsAskAIFormatter.formatQuotedPrompt(
                            noteTitle: document.title,
                            notePath: document.path,
                            annotation: ann
                        )
                        onAskVaultAI(prompt)
                    } label: {
                        Label("Ask Vault AI", systemImage: "sparkles")
                            .font(.caption2.weight(.semibold))
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.mini)
                    .help("Pre-fill a Pocket Agent chat with this quoted passage (does not send)")
                    .accessibilityIdentifier("macAnnotations.askAI.\(ann.id)")
                }
                Spacer()
            }
        }
        .padding(9)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(swatch.opacity(0.08), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
        .overlay(alignment: .leading) {
            RoundedRectangle(cornerRadius: 2)
                .fill(swatch)
                .frame(width: 3)
                .padding(.vertical, 5)
                .padding(.leading, 3)
        }
        .overlay(
            RoundedRectangle(cornerRadius: 9, style: .continuous)
                .stroke(swatch.opacity(0.24), lineWidth: 0.75)
        )
        .accessibilityIdentifier("macAnnotations.card.\(ann.id)")
    }

    // MARK: - Composer Sheet

    private var annotationComposerSheet: some View {
        let candidatePassages = MacNotesPolicy.extractAnchorPassages(from: document.content)
        return VStack(alignment: .leading, spacing: 14) {
            HStack {
                Text(editingAnnotation == nil ? "Add Annotation" : "Edit Annotation")
                    .font(.headline)
                Spacer()
                Button("Cancel") {
                    showingComposerSheet = false
                }
                .keyboardShortcut(.escape, modifiers: [])
            }

            Form {
                Section("Type & Color") {
                    Picker("Kind", selection: $draft.kind) {
                        Text("Highlight").tag(NativeNoteAnnotationKind.highlight)
                        Text("Remark").tag(NativeNoteAnnotationKind.remark)
                        Text("Callout").tag(NativeNoteAnnotationKind.callout)
                    }
                    .pickerStyle(.segmented)
                    .accessibilityIdentifier("macAnnotations.kindPicker")

                    HStack(spacing: 10) {
                        Text("Color")
                        Spacer()
                        ForEach(NativeNoteAnnotationColor.allCases) { color in
                            Button {
                                draft.color = color
                            } label: {
                                Circle()
                                    .fill(colorValue(for: color))
                                    .frame(width: 20, height: 20)
                                    .overlay(
                                        Circle()
                                            .stroke(
                                                draft.color == color ? Color.primary : Color.clear,
                                                lineWidth: 2
                                            )
                                    )
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel(color.displayName)
                            .accessibilityIdentifier("macAnnotations.color.\(color.rawValue)")
                        }
                    }

                    if draft.kind == .callout {
                        Picker(
                            "Callout Style",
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
                    TextField("Exact passage from note…", text: $draft.quoteExact, axis: .vertical)
                        .lineLimit(2...4)
                        .disabled(editingAnnotation != nil)
                        .accessibilityIdentifier("macAnnotations.quoteField")

                    if editingAnnotation == nil && !candidatePassages.isEmpty {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 6) {
                                ForEach(candidatePassages, id: \.self) { snippet in
                                    Button {
                                        draft.quoteExact = snippet
                                    } label: {
                                        Text(snippet)
                                            .font(.caption2)
                                            .lineLimit(1)
                                            .frame(maxWidth: 200)
                                            .padding(.horizontal, 8)
                                            .padding(.vertical, 4)
                                            .background(Color.accentColor.opacity(0.12), in: Capsule())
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
                            .accessibilityIdentifier("macAnnotations.bodyField")
                    }
                }
            }
            .formStyle(.grouped)

            HStack {
                if let validationErr = draft.validationError {
                    Text(validationErr)
                        .font(.caption)
                        .foregroundStyle(.orange)
                        .lineLimit(2)
                }
                Spacer()
                Button("Save") {
                    submitAnnotation()
                }
                .buttonStyle(.borderedProminent)
                .keyboardShortcut(.return, modifiers: [.command])
                .disabled(draft.validationError != nil || annotationsStore.isMutating || appState.isLocked)
                .accessibilityIdentifier("macAnnotations.saveButton")
            }
        }
        .padding(16)
        .frame(width: 480, height: 420)
    }

    // MARK: - Actions

    private func openCreateSheet() {
        guard annotationsStore.canMutateAnnotations, !appState.isLocked else { return }
        editingAnnotation = nil
        let defaultSnippet = MacNotesPolicy.extractAnchorPassages(from: document.content).first ?? ""
        draft = NativeAnnotationDraft(kind: .highlight, color: .yellow, quoteExact: defaultSnippet)
        showingComposerSheet = true
    }

    private func openEditSheet(_ ann: NativeNoteAnnotation) {
        guard annotationsStore.canMutateAnnotations, !appState.isLocked else { return }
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
        guard !appState.isLocked else { return }
        var enriched = draft
        let ctx = NativeAnnotationsAskAIFormatter.anchorContext(for: enriched.quoteExact, in: document.content)
        enriched.quotePrefix = ctx.prefix
        enriched.quoteSuffix = ctx.suffix
        enriched.startOffset = ctx.startOffset
        enriched.endOffset = ctx.endOffset

        let targetEdit = editingAnnotation
        showingComposerSheet = false

        Task { @MainActor in
            if let targetEdit {
                _ = await annotationsStore.updateAnnotation(
                    id: targetEdit.id,
                    draft: enriched,
                    profile: profile
                )
            } else {
                _ = await annotationsStore.createAnnotation(
                    draft: enriched,
                    profile: profile
                )
            }
        }
    }

    private func colorValue(for color: NativeNoteAnnotationColor) -> Color {
        switch color {
        case .yellow: return Color(red: 0xF5 / 255.0, green: 0x9E / 255.0, blue: 0x0B / 255.0)
        case .green: return Color.green
        case .blue: return Color.blue
        case .pink: return Color(red: 0xEC / 255.0, green: 0x48 / 255.0, blue: 0x99 / 255.0)
        case .purple: return Color(red: 0x8B / 255.0, green: 0x5C / 255.0, blue: 0xF6 / 255.0)
        }
    }
}
#endif
