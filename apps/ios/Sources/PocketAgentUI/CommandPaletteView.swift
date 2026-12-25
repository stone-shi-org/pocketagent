#if canImport(UIKit)
import PocketAgentCore
import SwiftUI
import UIKit

/// Native Spotlight-style `⌘K` floating glass Command Palette (`PA-352`).
///
/// Renders over any view via hardware-composited `.pocketGlassSurface` with
/// spring animation, instant fuzzy search across hosts, recent sessions, notes,
/// Pocket Agents, saved servers, and built-in quick actions, plus full hardware
/// keyboard navigation (`↑`, `↓`, `⏎`, `⌘⏎` for new iPad window, and `Esc`).
public struct CommandPaletteView: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass

    @ObservedObject public var paletteStore: CommandPaletteStore
    public let activeProfile: ServerProfile?
    public let allProfiles: [ServerProfile]
    public let isMultiWindowSupported: Bool
    public let hasOfflineNotes: Bool
    public let isLocked: Bool
    public let isDarkSurface: Bool
    public let onSelectItem: (CommandPaletteItem, Bool) -> Void
    public let onDismiss: () -> Void

    @State private var query: String = ""
    @State private var selectedIndex: Int = 0
    @FocusState private var isSearchFocused: Bool

    public init(
        paletteStore: CommandPaletteStore,
        activeProfile: ServerProfile?,
        allProfiles: [ServerProfile],
        isMultiWindowSupported: Bool,
        hasOfflineNotes: Bool,
        isLocked: Bool,
        isDarkSurface: Bool = false,
        onSelectItem: @escaping (CommandPaletteItem, Bool) -> Void,
        onDismiss: @escaping () -> Void
    ) {
        self.paletteStore = paletteStore
        self.activeProfile = activeProfile
        self.allProfiles = allProfiles
        self.isMultiWindowSupported = isMultiWindowSupported
        self.hasOfflineNotes = hasOfflineNotes
        self.isLocked = isLocked
        self.isDarkSurface = isDarkSurface
        self.onSelectItem = onSelectItem
        self.onDismiss = onDismiss
    }

    private var results: [CommandPaletteItem] {
        _ = paletteStore.revision
        return paletteStore.search(
            query: query,
            activeProfile: activeProfile,
            allProfiles: allProfiles,
            isMultiWindowSupported: isMultiWindowSupported,
            hasOfflineNotes: hasOfflineNotes,
            isLocked: isLocked
        )
    }

    private var clampedSelectedIndex: Int {
        guard !results.isEmpty else { return 0 }
        return min(max(0, selectedIndex), results.count - 1)
    }

    private var selectedItem: CommandPaletteItem? {
        guard !results.isEmpty else { return nil }
        return results[clampedSelectedIndex]
    }

    private var primaryTextColor: Color {
        isDarkSurface ? .white : PocketTheme.text
    }

    private var secondaryTextColor: Color {
        isDarkSurface ? Color.white.opacity(0.68) : PocketTheme.textDim
    }

    private var dividerColor: Color {
        isDarkSurface ? Color.white.opacity(0.14) : PocketTheme.border
    }

    public var body: some View {
        ZStack(alignment: .top) {
            // Translucent dimming backdrop — tap anywhere outside to dismiss.
            Color.black.opacity(isDarkSurface ? 0.45 : 0.24)
                .ignoresSafeArea()
                .contentShape(Rectangle())
                .onTapGesture {
                    onDismiss()
                }
                .accessibilityHidden(true)

            VStack(spacing: 0) {
                searchHeader
                Divider().overlay(dividerColor)
                resultsList
                Divider().overlay(dividerColor)
                footerBar
            }
            .frame(maxWidth: horizontalSizeClass == .compact ? .infinity : 600)
            .pocketGlassSurface(
                in: RoundedRectangle(cornerRadius: 20, style: .continuous),
                interactive: false,
                isDarkSurface: isDarkSurface
            )
            .padding(.horizontal, horizontalSizeClass == .compact ? 14 : 32)
            .padding(.top, horizontalSizeClass == .compact ? 24 : 72)
            .padding(.bottom, 20)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("commandPalette.container")
        .onAppear {
            selectedIndex = 0
            paletteStore.requestResyncIfEmpty(for: activeProfile)
            Task { @MainActor in
                isSearchFocused = true
            }
        }
        .onChange(of: query) { _, _ in
            selectedIndex = 0
        }
        .onChange(of: isLocked) { _, locked in
            if locked {
                onDismiss()
            }
        }
        .onKeyPress(.upArrow) {
            moveSelection(delta: -1)
            return .handled
        }
        .onKeyPress(.downArrow) {
            moveSelection(delta: 1)
            return .handled
        }
        .onKeyPress(.escape) {
            onDismiss()
            return .handled
        }
        .onKeyPress(phases: .down) { press in
            if press.key == .return {
                let openInNewWindow = press.modifiers.contains(.command)
                activateSelected(openInNewWindow: openInNewWindow)
                return .handled
            }
            if press.key == KeyEquivalent("k") && press.modifiers.contains(.command) {
                onDismiss()
                return .handled
            }
            return .ignored
        }
    }

    private var searchHeader: some View {
        HStack(spacing: 10) {
            Image(systemName: "magnifyingglass")
                .font(.system(size: 18, weight: .medium))
                .foregroundStyle(PocketTheme.accent)
                .accessibilityHidden(true)

            TextField("Jump to host, session, note, agent, or action…", text: $query)
                .textFieldStyle(.plain)
                .font(.system(size: 17))
                .foregroundStyle(primaryTextColor)
                .autocorrectionDisabled()
                .textInputAutocapitalization(.never)
                .submitLabel(.go)
                .focused($isSearchFocused)
                .onSubmit {
                    activateSelected(openInNewWindow: false)
                }
                .accessibilityIdentifier("commandPalette.searchField")

            if !query.isEmpty {
                Button {
                    query = ""
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .font(.system(size: 16))
                        .foregroundStyle(secondaryTextColor)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Clear search")
                .accessibilityIdentifier("commandPalette.clearButton")
            }

            Button {
                onDismiss()
            } label: {
                Text("Esc")
                    .font(.caption.weight(.semibold).monospaced())
                    .foregroundStyle(secondaryTextColor)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 3)
                    .background(
                        (isDarkSurface ? Color.white.opacity(0.10) : PocketTheme.elevated),
                        in: RoundedRectangle(cornerRadius: 6, style: .continuous)
                    )
            }
            .buttonStyle(.plain)
            .keyboardShortcut(.escape, modifiers: [])
            .accessibilityLabel("Close command palette")
            .accessibilityIdentifier("commandPalette.closeButton")
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 14)
    }

    @ViewBuilder
    private var resultsList: some View {
        if results.isEmpty {
            VStack(spacing: 8) {
                Image(systemName: "magnifyingglass")
                    .font(.system(size: 24))
                    .foregroundStyle(secondaryTextColor)
                Text(query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                     ? "No commands available yet."
                     : "No matches for \"\(query)\"")
                    .font(.subheadline)
                    .foregroundStyle(secondaryTextColor)
                    .lineLimit(2)
                    .multilineTextAlignment(.center)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 36)
            .padding(.horizontal, 16)
            .accessibilityIdentifier("commandPalette.emptyState")
        } else {
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(spacing: 4) {
                        ForEach(Array(results.enumerated()), id: \.element.id) { index, item in
                            resultRow(item: item, index: index, isSelected: index == clampedSelectedIndex)
                                .id(item.id)
                        }
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 8)
                }
                .frame(maxHeight: horizontalSizeClass == .compact ? 320 : 380)
                .onChange(of: clampedSelectedIndex) { _, newIdx in
                    guard results.indices.contains(newIdx) else { return }
                    let targetID = results[newIdx].id
                    if reduceMotion {
                        proxy.scrollTo(targetID, anchor: .center)
                    } else {
                        withAnimation(.easeOut(duration: 0.12)) {
                            proxy.scrollTo(targetID, anchor: .center)
                        }
                    }
                }
            }
        }
    }

    private func resultRow(
        item: CommandPaletteItem,
        index: Int,
        isSelected: Bool
    ) -> some View {
        let iconName = item.builtInAction?.systemImage ?? item.kind.systemImage
        let rowBG: Color = isSelected
            ? PocketTheme.accent.opacity(isDarkSurface ? 0.28 : 0.14)
            : Color.clear

        return HStack(spacing: 12) {
            ZStack {
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(
                        isSelected
                            ? PocketTheme.accent
                            : (isDarkSurface ? Color.white.opacity(0.10) : PocketTheme.elevated)
                    )
                    .frame(width: 32, height: 32)
                Image(systemName: iconName)
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(isSelected ? .white : PocketTheme.accent)
            }
            .accessibilityHidden(true)

            VStack(alignment: .leading, spacing: 2) {
                Text(item.title)
                    .font(.subheadline.weight(isSelected ? .semibold : .medium))
                    .foregroundStyle(primaryTextColor)
                    .lineLimit(1)

                if let subtitle = item.subtitle, !subtitle.isEmpty {
                    Text(subtitle)
                        .font(.caption)
                        .foregroundStyle(secondaryTextColor)
                        .lineLimit(1)
                }
            }

            Spacer(minLength: 8)

            Text(item.kind.displayLabel)
                .font(.caption2.weight(.semibold))
                .foregroundStyle(isSelected ? PocketTheme.accent : secondaryTextColor)
                .padding(.horizontal, 7)
                .padding(.vertical, 3)
                .background(
                    (isSelected
                        ? PocketTheme.accent.opacity(0.12)
                        : (isDarkSurface ? Color.white.opacity(0.08) : PocketTheme.elevated)),
                    in: Capsule()
                )

            if isMultiWindowSupported && item.supportsOpenInNewWindow && isSelected {
                Button {
                    selectedIndex = index
                    activateSelected(openInNewWindow: true)
                } label: {
                    Image(systemName: "macwindow.badge.plus")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(PocketTheme.accent)
                        .padding(6)
                        .background(PocketTheme.accent.opacity(0.12), in: Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Open \(item.title) in new window")
                .accessibilityIdentifier("commandPalette.newWindowRowButton.\(index)")
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .background(rowBG, in: RoundedRectangle(cornerRadius: 11, style: .continuous))
        .contentShape(Rectangle())
        .onTapGesture {
            selectedIndex = index
            activateSelected(openInNewWindow: false)
        }
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(isSelected ? [.isSelected, .isButton] : [.isButton])
        .accessibilityIdentifier("commandPalette.row.\(index)")
    }

    private var footerBar: some View {
        HStack(spacing: 12) {
            Label("Navigate", systemImage: "arrow.up.arrow.down")
                .font(.caption2)
                .foregroundStyle(secondaryTextColor)

            Label("Open", systemImage: "return")
                .font(.caption2)
                .foregroundStyle(secondaryTextColor)

            if isMultiWindowSupported {
                Button {
                    activateSelected(openInNewWindow: true)
                } label: {
                    HStack(spacing: 4) {
                        Text("⌘⏎")
                            .font(.caption2.weight(.semibold).monospaced())
                        Text("New Window")
                            .font(.caption2)
                    }
                    .foregroundStyle(
                        selectedItem?.supportsOpenInNewWindow == true
                            ? PocketTheme.accent
                            : secondaryTextColor
                    )
                }
                .buttonStyle(.plain)
                .disabled(selectedItem?.supportsOpenInNewWindow != true)
                .keyboardShortcut(.return, modifiers: .command)
                .accessibilityIdentifier("commandPalette.openInNewWindowButton")
            }

            Spacer(minLength: 0)

            Text("\(results.count) \(results.count == 1 ? "item" : "items")")
                .font(.caption2.monospacedDigit())
                .foregroundStyle(secondaryTextColor)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
    }

    private func moveSelection(delta: Int) {
        guard !results.isEmpty else { return }
        let count = results.count
        let current = clampedSelectedIndex
        let next = (current + delta + count) % count
        selectedIndex = next
        HapticsManager.shared.trigger(.selection, isLocked: isLocked)
    }

    private func activateSelected(openInNewWindow: Bool) {
        guard !isLocked, let item = selectedItem else { return }
        HapticsManager.shared.trigger(.light, isLocked: isLocked)
        let shouldOpenNewWindow = openInNewWindow && isMultiWindowSupported && item.supportsOpenInNewWindow
        onSelectItem(item, shouldOpenNewWindow)
    }
}
#endif
