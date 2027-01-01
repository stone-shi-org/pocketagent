import Foundation
import PocketAgentCore
import SwiftUI

// MARK: - Shared In-Note Find Bar (Read Mode & Edit Mode, PA-457)

/// Compact in-note search bar (`⌘F` or toolbar Find button) supporting live match
/// counting (`3 / 12`), Next / Prev navigation (`⌘G` / `⌘⇧G`), case-insensitive
/// highlighting, and Esc dismissal in both Read mode and Quick Editor mode.
public struct SharedNotesFindBar: View {
    @Binding public var query: String
    public let matchCount: Int
    public let activeMatchIndex: Int
    public let isLocked: Bool
    public let onNext: () -> Void
    public let onPrevious: () -> Void
    public let onClose: () -> Void

    @FocusState private var isFieldFocused: Bool

    public init(
        query: Binding<String>,
        matchCount: Int,
        activeMatchIndex: Int,
        isLocked: Bool,
        onNext: @escaping () -> Void,
        onPrevious: @escaping () -> Void,
        onClose: @escaping () -> Void
    ) {
        self._query = query
        self.matchCount = matchCount
        self.activeMatchIndex = activeMatchIndex
        self.isLocked = isLocked
        self.onNext = onNext
        self.onPrevious = onPrevious
        self.onClose = onClose
    }

    private var counterText: String {
        NativeNoteFindEngine.formatCounter(
            activeIndex: activeMatchIndex,
            totalCount: matchCount,
            query: query
        )
    }

    public var body: some View {
        let prefix = NotesPlatform.accessibilityPrefix
        let minTap: CGFloat = NotesPlatform.isMac ? 26 : 44

        HStack(spacing: 6) {
            HStack(spacing: 6) {
                Image(systemName: "magnifyingglass")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(NotesPlatformColor.textDim)

                TextField("Find in note…", text: $query)
                    .font(.subheadline)
                    .textFieldStyle(.plain)
                    .notesNoAutocapitalization()
                    .focused($isFieldFocused)
                    .disabled(isLocked)
                    .onSubmit {
                        guard !isLocked else { return }
                        onNext()
                    }
                    .accessibilityIdentifier("\(prefix).findField")

                if !query.isEmpty {
                    Button {
                        query = ""
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(.caption)
                            .foregroundStyle(NotesPlatformColor.textDim)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Clear find query")
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, NotesPlatform.isMac ? 5 : 8)
            .background(NotesPlatformColor.background, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .stroke(NotesPlatformColor.border, lineWidth: 1)
            )

            if !counterText.isEmpty {
                Text(counterText)
                    .font(.caption.monospacedDigit().weight(.semibold))
                    .foregroundStyle(matchCount == 0 ? NotesPlatformColor.danger : NotesPlatformColor.textDim)
                    .frame(minWidth: 42, alignment: .center)
                    .accessibilityIdentifier("\(prefix).findCount")
            }

            Button {
                guard !isLocked, matchCount > 0 else { return }
                NotesPlatform.triggerHaptic(.light, isLocked: isLocked)
                onPrevious()
            } label: {
                Image(systemName: "chevron.up")
                    .font(.caption.weight(.bold))
                    .foregroundStyle(matchCount > 0 ? NotesPlatformColor.text : NotesPlatformColor.textDim.opacity(0.45))
                    .frame(minWidth: minTap, minHeight: minTap)
                    .background(NotesPlatformColor.background, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 7, style: .continuous)
                            .stroke(NotesPlatformColor.border, lineWidth: 0.75)
                    )
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(isLocked || matchCount == 0)
            .keyboardShortcut("g", modifiers: [.command, .shift])
            .help("Previous match (⌘⇧G)")
            .accessibilityLabel("Previous match")
            .accessibilityIdentifier("\(prefix).findPreviousButton")

            Button {
                guard !isLocked, matchCount > 0 else { return }
                NotesPlatform.triggerHaptic(.light, isLocked: isLocked)
                onNext()
            } label: {
                Image(systemName: "chevron.down")
                    .font(.caption.weight(.bold))
                    .foregroundStyle(matchCount > 0 ? NotesPlatformColor.text : NotesPlatformColor.textDim.opacity(0.45))
                    .frame(minWidth: minTap, minHeight: minTap)
                    .background(NotesPlatformColor.background, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 7, style: .continuous)
                            .stroke(NotesPlatformColor.border, lineWidth: 0.75)
                    )
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(isLocked || matchCount == 0)
            .keyboardShortcut("g", modifiers: [.command])
            .help("Next match (⌘G)")
            .accessibilityLabel("Next match")
            .accessibilityIdentifier("\(prefix).findNextButton")

            Button {
                onClose()
            } label: {
                Image(systemName: "xmark")
                    .font(.caption.weight(.bold))
                    .foregroundStyle(NotesPlatformColor.textDim)
                    .frame(minWidth: minTap, minHeight: minTap)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .keyboardShortcut(.escape, modifiers: [])
            .help("Close Find (Esc)")
            .accessibilityLabel("Close Find")
            .accessibilityIdentifier("\(prefix).findCloseButton")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, NotesPlatform.isMac ? 6 : 6)
        .background(NotesPlatformColor.elevated)
        .overlay(Divider(), alignment: .bottom)
        .accessibilityIdentifier("\(prefix).findBar")
        .onAppear {
            if !isLocked {
                isFieldFocused = true
            }
        }
        .onChange(of: isLocked) { _, locked in
            if locked {
                isFieldFocused = false
                query = ""
                onClose()
            }
        }
    }
}
