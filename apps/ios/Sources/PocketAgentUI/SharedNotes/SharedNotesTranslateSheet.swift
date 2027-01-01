import Foundation
import PocketAgentCore
import SwiftUI

// MARK: - Fast AI Selection Translate Popover / Sheet (PA-459)

/// Cross-platform streaming Fast AI Translate sheet (`POST .../translate` SSE)
/// supporting all 14 server target languages, live streaming output, Copy, and
/// **Save as Remark** via `NativeAnnotationsStore` (honoring `baseVersion` and
/// read-only `.invalid` sidecars).
public struct SharedNotesTranslateSheet: View {
    @ObservedObject public var translateStore: NativeNoteTranslateStore
    @ObservedObject public var annotationsStore: NativeAnnotationsStore
    public let profile: ServerProfile
    public let document: NativeNoteDocument?
    public let initialText: String
    public let initialContext: NativeNoteTranslateContext?
    public let isLocked: Bool
    public let isOnline: Bool
    public let onDismiss: () -> Void

    @State private var editablePassage: String
    @State private var copied = false

    public init(
        translateStore: NativeNoteTranslateStore,
        annotationsStore: NativeAnnotationsStore,
        profile: ServerProfile,
        document: NativeNoteDocument?,
        initialText: String,
        initialContext: NativeNoteTranslateContext? = nil,
        isLocked: Bool,
        isOnline: Bool,
        onDismiss: @escaping () -> Void
    ) {
        self.translateStore = translateStore
        self.annotationsStore = annotationsStore
        self.profile = profile
        self.document = document
        self.initialText = initialText
        self.initialContext = initialContext
        self.isLocked = isLocked
        self.isOnline = isOnline
        self.onDismiss = onDismiss
        _editablePassage = State(initialValue: initialText.trimmingCharacters(in: .whitespacesAndNewlines))
    }

    private var minTouch: CGFloat { NotesPlatform.isMac ? 28 : 44 }

    public var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            // Header
            HStack(spacing: 8) {
                Image(systemName: "globe")
                    .foregroundStyle(NotesPlatformColor.accent)
                Text("Translate")
                    .font(.headline)
                    .foregroundStyle(NotesPlatformColor.text)
                Text("Fast AI")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(NotesPlatformColor.accent)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(NotesPlatformColor.accent.opacity(0.12), in: Capsule())
                Spacer()
                Button {
                    translateStore.clearAll()
                    onDismiss()
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .font(.title3)
                        .foregroundStyle(NotesPlatformColor.textDim)
                        .frame(minWidth: minTouch, minHeight: minTouch)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Close translate")
                .accessibilityIdentifier("\(NotesPlatform.accessibilityPrefix).translate.closeButton")
            }

            // From -> To 14-language selector
            HStack(spacing: 10) {
                VStack(alignment: .leading, spacing: 2) {
                    Text("From")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(NotesPlatformColor.textDim)
                    Text(translateStore.detectedLanguage.map { "\($0) (auto)" } ?? "Auto-detect")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(NotesPlatformColor.text)
                        .lineLimit(1)
                }

                Image(systemName: "arrow.right")
                    .font(.caption)
                    .foregroundStyle(NotesPlatformColor.textDim)

                VStack(alignment: .leading, spacing: 2) {
                    Text("To")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(NotesPlatformColor.textDim)
                    Picker("Target language", selection: Binding(
                        get: { translateStore.targetLanguageCode },
                        set: { next in
                            translateStore.changeTargetLanguage(next, profile: profile)
                        }
                    )) {
                        ForEach(NativeTranslateCatalog.languages) { lang in
                            Text(lang.label).tag(lang.code)
                        }
                    }
                    .labelsHidden()
                    .accessibilityIdentifier("\(NotesPlatform.accessibilityPrefix).translate.languagePicker")
                }
                Spacer()
            }
            .padding(10)
            .background(NotesPlatformColor.elevated, in: RoundedRectangle(cornerRadius: 10, style: .continuous))

            // Source passage (supports editing/pasting when opened from reader toolbar)
            if initialText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    Text("Paste or enter passage to translate")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NotesPlatformColor.textDim)
                    TextEditor(text: $editablePassage)
                        .font(.callout)
                        .frame(minHeight: 72, maxHeight: 110)
                        .padding(6)
                        .background(NotesPlatformColor.elevated, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .stroke(NotesPlatformColor.border, lineWidth: 1)
                        )
                    Button {
                        startIfNonEmpty()
                    } label: {
                        Label("Translate Passage", systemImage: "sparkles")
                            .font(.caption.weight(.semibold))
                            .frame(minHeight: minTouch)
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(editablePassage.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !isOnline || isLocked)
                }
            } else {
                Text(translateStore.sourceText.isEmpty ? editablePassage : translateStore.sourceText)
                    .font(.caption)
                    .foregroundStyle(NotesPlatformColor.textDim)
                    .lineLimit(3)
                    .padding(9)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(NotesPlatformColor.elevated, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            }

            if let savedMsg = translateStore.savedRemarkMessage {
                SharedNotesBannerCard(
                    icon: "checkmark.circle.fill",
                    tint: NotesPlatformColor.ok,
                    message: savedMsg,
                    identifier: "\(NotesPlatform.accessibilityPrefix).translate.savedBanner"
                )
            }

            // Streaming translation output
            ScrollView {
                VStack(alignment: .leading, spacing: 8) {
                    if let err = translateStore.errorMessage {
                        VStack(alignment: .leading, spacing: 8) {
                            Label(err, systemImage: "exclamationmark.triangle.fill")
                                .font(.callout)
                                .foregroundStyle(NotesPlatformColor.danger)
                            Button {
                                translateStore.retry(profile: profile)
                            } label: {
                                Label("Retry", systemImage: "arrow.clockwise")
                                    .font(.caption.weight(.semibold))
                                    .frame(minHeight: minTouch)
                            }
                            .buttonStyle(.bordered)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    } else if !translateStore.translatedText.isEmpty {
                        Text(translateStore.translatedText)
                            .font(.body)
                            .foregroundStyle(NotesPlatformColor.text)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    } else if translateStore.isStreaming {
                        HStack(spacing: 8) {
                            ProgressView().controlSize(.small)
                            Text("Detecting language & translating…")
                                .font(.callout)
                                .foregroundStyle(NotesPlatformColor.textDim)
                        }
                        .padding(.vertical, 12)
                    } else {
                        Text("Ready to translate.")
                            .font(.callout)
                            .foregroundStyle(NotesPlatformColor.textDim)
                    }
                }
                .padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .frame(minHeight: 110, maxHeight: 260)
            .background(NotesPlatformColor.elevated.opacity(0.6), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .stroke(NotesPlatformColor.border, lineWidth: 1)
            )

            // Footer metadata + Copy + Save as Remark
            HStack(spacing: 8) {
                if translateStore.isStreaming && !translateStore.translatedText.isEmpty {
                    Text("Translating…")
                        .font(.caption2)
                        .foregroundStyle(NotesPlatformColor.textDim)
                } else if let model = translateStore.modelName {
                    Text(translateStore.modelSlot == "fast" ? "Fast · \(model)" : model)
                        .font(.caption2)
                        .foregroundStyle(NotesPlatformColor.textDim)
                        .lineLimit(1)
                }
                Spacer()

                if let doc = document,
                   !annotationsStore.isSidecarReadOnly,
                   !doc.isOfflineFallback,
                   isOnline {
                    Button {
                        Task {
                            let outcome = await translateStore.saveAsRemark(
                                profile: profile,
                                document: doc,
                                annotationsStore: annotationsStore
                            )
                            if case .saved = outcome {
                                NotesPlatform.triggerHaptic(.success, isLocked: isLocked)
                            }
                        }
                    } label: {
                        if translateStore.isSavingRemark {
                            ProgressView().controlSize(.small)
                        } else {
                            Label("Save as Remark", systemImage: "text.bubble")
                                .font(.caption.weight(.semibold))
                                .frame(minHeight: minTouch)
                        }
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(!translateStore.canSaveAsRemark || translateStore.isStreaming)
                    .accessibilityIdentifier("\(NotesPlatform.accessibilityPrefix).translate.saveRemarkButton")
                }

                Button {
                    let text = translateStore.translatedText.trimmingCharacters(in: .whitespacesAndNewlines)
                    guard !text.isEmpty, !isLocked else { return }
                    NotesPlatform.copyToPasteboard(text, isLocked: isLocked)
                    NotesPlatform.triggerHaptic(.light, isLocked: isLocked)
                    copied = true
                    Task { @MainActor in
                        try? await Task.sleep(for: .milliseconds(1600))
                        copied = false
                    }
                } label: {
                    Label(copied ? "Copied" : "Copy", systemImage: copied ? "checkmark" : "doc.on.doc")
                        .font(.caption.weight(.semibold))
                        .frame(minHeight: minTouch)
                }
                .buttonStyle(.bordered)
                .disabled(translateStore.translatedText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || isLocked)
                .accessibilityIdentifier("\(NotesPlatform.accessibilityPrefix).translate.copyButton")
            }
        }
        .padding(16)
        .frame(minWidth: NotesPlatform.isMac ? 420 : nil, minHeight: NotesPlatform.isMac ? 320 : nil)
        .background(NotesPlatformColor.background)
        .onAppear {
            if !initialText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                startIfNonEmpty()
            }
        }
        .onDisappear {
            translateStore.clearAll()
        }
        .onChange(of: isLocked) { _, locked in
            if locked {
                translateStore.clearAll()
                onDismiss()
            }
        }
    }

    private func startIfNonEmpty() {
        guard !isLocked, isOnline, let doc = document else { return }
        let trimmed = editablePassage.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let ctx = initialContext ?? NativeNoteTranslateContext(
            articleTitle: doc.title,
            sectionHeading: nil,
            surroundingText: nil
        )
        translateStore.startTranslation(
            profile: profile,
            vaultID: doc.vaultID,
            hostID: doc.hostID,
            notePath: doc.path,
            text: trimmed,
            context: ctx
        )
    }
}
