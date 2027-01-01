import Foundation
import PocketAgentCore
import SwiftUI

// MARK: - Cross-Platform Shared Notes Helpers & Chrome Primitives (PA-456)

/// Shared file icon mapper used across iOS, iPadOS, and macOS Notes browsers and search lists.
public enum NotesFileIcon {
    public static func systemImage(for path: String) -> String {
        let lower = path.lowercased()
        if lower.hasSuffix(".ink") { return "pencil.tip.crop.circle" }
        if lower.hasSuffix(".excalidraw") || lower.hasSuffix(".excalidraw.md") { return "scribble.variable" }
        if lower.hasSuffix(".pdf") { return "doc.richtext" }
        if NativeNotesPathPolicy.isImagePath(path) { return "photo" }
        return "doc.text"
    }
}

/// Reusable dismissible banner card for status, error, and conflict notices inside
/// iOS/iPadOS and macOS Notes views.
public struct SharedNotesBannerCard: View {
    public let icon: String
    public let tint: Color
    public let message: String
    public let identifier: String
    public let onDismiss: (() -> Void)?

    public init(
        icon: String,
        tint: Color,
        message: String,
        identifier: String,
        onDismiss: (() -> Void)? = nil
    ) {
        self.icon = icon
        self.tint = tint
        self.message = message
        self.identifier = identifier
        self.onDismiss = onDismiss
    }

    public var body: some View {
        HStack(spacing: 8) {
            Image(systemName: icon)
                .foregroundStyle(tint)
            Text(message)
                .font(.caption)
                .foregroundStyle(NotesPlatformColor.text)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 4)
            if let onDismiss {
                Button(action: onDismiss) {
                    Image(systemName: "xmark")
                        .font(.caption2.weight(.bold))
                        .foregroundStyle(NotesPlatformColor.textDim)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Dismiss notice")
            }
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(tint.opacity(0.10), in: RoundedRectangle(cornerRadius: NotesPlatform.cardCornerRadius, style: .continuous))
        .accessibilityIdentifier(identifier)
    }
}

/// Reusable horizontal strip of YAML frontmatter `#tags` and key-value property pills.
public struct SharedNotesFrontmatterStrip: View {
    public let frontmatter: NativeNoteFrontmatter
    public let maxProperties: Int
    public let onTapTag: ((String) -> Void)?

    public init(
        frontmatter: NativeNoteFrontmatter,
        maxProperties: Int = 6,
        onTapTag: ((String) -> Void)? = nil
    ) {
        self.frontmatter = frontmatter
        self.maxProperties = maxProperties
        self.onTapTag = onTapTag
    }

    public var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                ForEach(frontmatter.tags, id: \.self) { tag in
                    Button {
                        onTapTag?(tag)
                    } label: {
                        Text("#\(tag)")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(NotesPlatformColor.accent)
                            .padding(.horizontal, 8)
                            .padding(.vertical, NotesPlatform.isMac ? 3 : 4)
                            .background(NotesPlatformColor.accent.opacity(0.12), in: Capsule())
                    }
                    .buttonStyle(.plain)
                }

                ForEach(frontmatter.properties.prefix(maxProperties)) { prop in
                    HStack(spacing: 4) {
                        Text(prop.key)
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(NotesPlatformColor.textDim)
                        Text(prop.value)
                            .font(.caption2)
                            .foregroundStyle(NotesPlatformColor.text)
                            .lineLimit(1)
                    }
                    .padding(.horizontal, 8)
                    .padding(.vertical, NotesPlatform.isMac ? 3 : 4)
                    .background(NotesPlatformColor.background, in: Capsule())
                    .overlay(Capsule().stroke(NotesPlatformColor.border, lineWidth: NotesPlatform.isMac ? 0.75 : 1))
                }
            }
        }
    }
}

/// Persistent top Resume / Discard guard banner whenever `editorStore` holds an unsaved
/// draft or parked HTTP 409 conflict on another note, vault, or Hub host.
public struct SharedNotesHiddenDraftBanner: View {
    public let draftSummary: String
    public let hasConflict: Bool
    public let canResume: Bool
    public let isLocked: Bool
    public let onResume: () -> Void
    public let onRequestDiscard: () -> Void

    public init(
        draftSummary: String,
        hasConflict: Bool,
        canResume: Bool,
        isLocked: Bool,
        onResume: @escaping () -> Void,
        onRequestDiscard: @escaping () -> Void
    ) {
        self.draftSummary = draftSummary
        self.hasConflict = hasConflict
        self.canResume = canResume
        self.isLocked = isLocked
        self.onResume = onResume
        self.onRequestDiscard = onRequestDiscard
    }

    public var body: some View {
        let prefix = NotesPlatform.accessibilityPrefix
        HStack(spacing: 8) {
            Image(systemName: hasConflict ? "exclamationmark.triangle.fill" : "pencil.and.ellipsis.rectangle")
                .font(.caption.weight(.semibold))
                .foregroundStyle(NotesPlatformColor.warn)

            Text(hasConflict ? "Conflict in \(draftSummary)" : "Unsaved draft in \(draftSummary)")
                .font(.caption.weight(.medium))
                .foregroundStyle(NotesPlatformColor.text)
                .lineLimit(1)
                .truncationMode(.middle)

            Spacer(minLength: 4)

            if canResume {
                Button("Resume") {
                    guard !isLocked else { return }
                    NotesPlatform.triggerHaptic(.selection, isLocked: isLocked)
                    onResume()
                }
                .font(.caption.weight(.semibold))
                .buttonStyle(.borderedProminent)
                .controlSize(.mini)
                .tint(NotesPlatformColor.accent)
                .accessibilityIdentifier("\(prefix).resumeUnsavedDraftButton")
            }

            Button("Discard", role: .destructive) {
                guard !isLocked else { return }
                NotesPlatform.triggerHaptic(.warning, isLocked: isLocked)
                onRequestDiscard()
            }
            .font(.caption.weight(.semibold))
            .buttonStyle(.bordered)
            .controlSize(.mini)
            .accessibilityIdentifier("\(prefix).discardUnsavedDraftButton")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, NotesPlatform.isMac ? 7 : 8)
        .background(NotesPlatformColor.warn.opacity(0.12))
        .overlay(Divider(), alignment: .bottom)
        .accessibilityIdentifier("\(prefix).hiddenUnsavedDraftBanner")
    }
}
