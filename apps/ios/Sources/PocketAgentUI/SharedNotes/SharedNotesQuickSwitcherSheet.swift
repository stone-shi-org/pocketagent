import Foundation
import PocketAgentCore
import SwiftUI

// MARK: - Shared Vault Quick Switcher (Cmd+O, iOS / iPadOS / macOS, PA-458)

/// Fast in-memory Vault Quick Switcher (`⌘O`) over titles, frontmatter aliases, and vault
/// paths matching `apps/web/src/notes/fuzzy-match.ts`. Supports Up/Down/Enter/Esc keyboard
/// navigation and instant native note opening.
public struct SharedNotesQuickSwitcherSheet: View {
    public let vaultName: String
    public let notes: [NativeVaultIndexNote]
    public let recentPaths: [String]
    public let isLoading: Bool
    public let isLocked: Bool
    public let onSelectNote: (String) -> Void
    public let onDismiss: () -> Void

    @State private var query: String = ""
    @State private var selectedIndex: Int = 0
    @FocusState private var isSearchFocused: Bool

    public init(
        vaultName: String,
        notes: [NativeVaultIndexNote],
        recentPaths: [String],
        isLoading: Bool,
        isLocked: Bool,
        onSelectNote: @escaping (String) -> Void,
        onDismiss: @escaping () -> Void
    ) {
        self.vaultName = vaultName
        self.notes = notes
        self.recentPaths = recentPaths
        self.isLoading = isLoading
        self.isLocked = isLocked
        self.onSelectNote = onSelectNote
        self.onDismiss = onDismiss
    }

    private var matches: [NativeQuickSwitcherMatch] {
        guard !isLocked else { return [] }
        return NativeNotesFuzzyMatcher.rankNotes(
            notes,
            query: query,
            recentPaths: recentPaths,
            limit: 60
        )
    }

    private var recentSet: Set<String> {
        Set(recentPaths)
    }

    public var body: some View {
        let prefix = NotesPlatform.accessibilityPrefix
        if isLocked {
            Color.clear
        } else {
            VStack(spacing: 0) {
                // Header / Search input
                HStack(spacing: 8) {
                    Image(systemName: "magnifyingglass")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(NotesPlatformColor.accent)

                    TextField("Jump to note in \(vaultName) (title, alias, or path)…", text: $query)
                        .textFieldStyle(.plain)
                        .font(.body)
                        .notesNoAutocapitalization()
                        .focused($isSearchFocused)
                        .onSubmit {
                            activateSelected()
                        }
                        .accessibilityIdentifier("\(prefix).quickSwitcherInput")

                    if isLoading {
                        ProgressView().controlSize(.mini)
                    } else if !query.isEmpty {
                        Button {
                            query = ""
                        } label: {
                            Image(systemName: "xmark.circle.fill")
                                .foregroundStyle(NotesPlatformColor.textDim)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Clear query")
                    }

                    Button("Esc") {
                        onDismiss()
                    }
                    .font(.caption.weight(.semibold))
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .keyboardShortcut(.escape, modifiers: [])
                    .accessibilityIdentifier("\(prefix).quickSwitcherCloseButton")
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 12)
                .background(NotesPlatformColor.background)

                Divider()

                // Results list
                Group {
                    if isLoading && notes.isEmpty {
                        VStack(spacing: 10) {
                            ProgressView()
                            Text("Indexing vault notes…")
                                .font(.caption)
                                .foregroundStyle(NotesPlatformColor.textDim)
                        }
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                    } else if matches.isEmpty {
                        VStack(spacing: 8) {
                            Image(systemName: "doc.text.magnifyingglass")
                                .font(.title2)
                                .foregroundStyle(NotesPlatformColor.textDim)
                            Text(query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                                ? "No notes in this vault yet."
                                : "No matching notes in \(vaultName).")
                                .font(.subheadline)
                                .foregroundStyle(NotesPlatformColor.textDim)
                        }
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .padding(24)
                    } else {
                        ScrollViewReader { proxy in
                            ScrollView {
                                LazyVStack(alignment: .leading, spacing: 4) {
                                    ForEach(Array(matches.enumerated()), id: \.element.id) { idx, hit in
                                        resultRow(hit, isSelected: idx == selectedIndex)
                                            .id(hit.id)
                                    }
                                }
                                .padding(10)
                            }
                            .onChange(of: selectedIndex) { _, nextIdx in
                                if nextIdx >= 0 && nextIdx < matches.count {
                                    withAnimation(.easeInOut(duration: 0.12)) {
                                        proxy.scrollTo(matches[nextIdx].id, anchor: .center)
                                    }
                                }
                            }
                        }
                    }
                }
                .background(NotesPlatformColor.elevated)

                Divider()

                // Footer keyboard hints
                HStack(spacing: 12) {
                    Text("↑↓ Navigate")
                    Text("↵ Open")
                    Text("Esc Close")
                    Spacer()
                    Text("\(matches.count) \(matches.count == 1 ? "note" : "notes")")
                        .monospacedDigit()
                }
                .font(.caption2)
                .foregroundStyle(NotesPlatformColor.textDim)
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
                .background(NotesPlatformColor.background)
            }
            .frame(minWidth: NotesPlatform.isMac ? 520 : nil, minHeight: NotesPlatform.isMac ? 380 : 340)
            .onAppear {
                selectedIndex = 0
                isSearchFocused = true
            }
            .onChange(of: query) { _, _ in
                selectedIndex = 0
            }
            .onKeyPress(.downArrow) {
                moveSelection(delta: 1)
                return .handled
            }
            .onKeyPress(.upArrow) {
                moveSelection(delta: -1)
                return .handled
            }
            .onKeyPress(.return) {
                activateSelected()
                return .handled
            }
            .onKeyPress(.escape) {
                onDismiss()
                return .handled
            }
            .accessibilityIdentifier("\(prefix).quickSwitcherSheet")
        }
    }

    private func resultRow(_ hit: NativeQuickSwitcherMatch, isSelected: Bool) -> some View {
        let prefix = NotesPlatform.accessibilityPrefix
        let folder = NativeNotesPathPolicy.parentDir(of: hit.note.path)
        let isRecent = hit.matchedField == .recent && recentSet.contains(hit.note.path)
        let radius: CGFloat = NotesPlatform.isMac ? 7 : 10

        return Button {
            guard !isLocked else { return }
            NotesPlatform.triggerHaptic(.selection, isLocked: isLocked)
            onSelectNote(hit.note.path)
            onDismiss()
        } label: {
            HStack(spacing: 9) {
                Image(systemName: NotesFileIcon.systemImage(for: hit.note.path))
                    .font(.subheadline)
                    .foregroundStyle(isSelected ? Color.white : NotesPlatformColor.accent)
                    .frame(width: 18)

                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text(highlightedText(hit.note.title, indices: hit.titleIndices, isSelected: isSelected))
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(isSelected ? Color.white : NotesPlatformColor.text)
                            .lineLimit(1)

                        if let alias = hit.matchedAlias, !alias.isEmpty {
                            Text(highlightedAlias(alias, indices: hit.aliasIndices, isSelected: isSelected))
                                .font(.caption2.weight(.medium))
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(
                                    isSelected ? Color.white.opacity(0.20) : NotesPlatformColor.accent.opacity(0.12),
                                    in: Capsule()
                                )
                                .lineLimit(1)
                        }

                        if isRecent {
                            Text("Recent")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(isSelected ? Color.white.opacity(0.92) : NotesPlatformColor.accent)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 1)
                                .background(
                                    isSelected ? Color.white.opacity(0.18) : NotesPlatformColor.accent.opacity(0.10),
                                    in: Capsule()
                                )
                        }
                    }

                    if !hit.pathIndices.isEmpty {
                        Text(highlightedText(hit.note.path, indices: hit.pathIndices, isSelected: isSelected))
                            .font(.caption2.monospaced())
                            .foregroundStyle(isSelected ? Color.white.opacity(0.86) : NotesPlatformColor.textDim)
                            .lineLimit(1)
                            .truncationMode(.middle)
                    } else if !folder.isEmpty {
                        Text(folder)
                            .font(.caption2.monospaced())
                            .foregroundStyle(isSelected ? Color.white.opacity(0.86) : NotesPlatformColor.textDim)
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                }

                Spacer(minLength: 4)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, NotesPlatform.isMac ? 7 : 9)
            .frame(maxWidth: .infinity, minHeight: NotesPlatform.treeRowMinHeight, alignment: .leading)
            .background(
                isSelected ? NotesPlatformColor.accent : NotesPlatformColor.background,
                in: RoundedRectangle(cornerRadius: radius, style: .continuous)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("\(prefix).quickSwitcherItem.\(hit.note.path)")
    }

    private func moveSelection(delta: Int) {
        let count = matches.count
        guard count > 0 else { return }
        selectedIndex = (selectedIndex + delta + count) % count
    }

    private func activateSelected() {
        let current = matches
        guard !isLocked, !current.isEmpty else { return }
        let idx = max(0, min(selectedIndex, current.count - 1))
        NotesPlatform.triggerHaptic(.selection, isLocked: isLocked)
        onSelectNote(current[idx].note.path)
        onDismiss()
    }

    private func highlightedText(_ text: String, indices: [Int], isSelected: Bool) -> AttributedString {
        guard !indices.isEmpty else { return AttributedString(text) }
        let idxSet = Set(indices)
        let chars = Array(text)
        var out = AttributedString()
        var i = 0
        while i < chars.count {
            let matched = idxSet.contains(i)
            var j = i + 1
            while j < chars.count && idxSet.contains(j) == matched {
                j += 1
            }
            var slice = AttributedString(String(chars[i..<j]))
            if matched {
                slice.foregroundColor = isSelected ? Color.white : NotesPlatformColor.accent
                slice.backgroundColor = isSelected
                    ? Color.white.opacity(0.24)
                    : NotesPlatformColor.accent.opacity(0.18)
                slice.underlineStyle = .single
            }
            out.append(slice)
            i = j
        }
        return out
    }

    private func highlightedAlias(_ alias: String, indices: [Int], isSelected: Bool) -> AttributedString {
        var out = AttributedString("alias: ")
        out.foregroundColor = isSelected ? Color.white.opacity(0.85) : NotesPlatformColor.textDim
        out.append(highlightedText(alias, indices: indices, isSelected: isSelected))
        return out
    }
}
