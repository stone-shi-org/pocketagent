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
    public let containerSize: CGSize
    public let onSelectItem: (CommandPaletteItem, Bool) -> Void
    public let onDismiss: () -> Void

    @StateObject private var speechRecognizer = OnDeviceSpeechRecognizer()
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
        containerSize: CGSize = .zero,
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
        self.containerSize = containerSize
        self.onSelectItem = onSelectItem
        self.onDismiss = onDismiss
    }

    private var layoutMetrics: CommandPaletteLayoutMetrics {
        ExternalDisplayLayout.commandPaletteMetrics(
            sceneWidth: containerSize.width > 0 ? Double(containerSize.width) : (horizontalSizeClass == .compact ? 390 : 820),
            sceneHeight: containerSize.height > 0 ? Double(containerSize.height) : 800,
            isCompactWidth: horizontalSizeClass == .compact
        )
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
                voiceSearchStatusBanner
                Divider().overlay(dividerColor)
                resultsList
                Divider().overlay(dividerColor)
                footerBar
            }
            .frame(maxWidth: CGFloat(layoutMetrics.maxWidth))
            .pocketGlassSurface(
                in: RoundedRectangle(cornerRadius: 20, style: .continuous),
                interactive: false,
                isDarkSurface: isDarkSurface
            )
            .padding(.horizontal, CGFloat(layoutMetrics.horizontalPadding))
            .padding(.top, CGFloat(layoutMetrics.topPadding))
            .padding(.bottom, 20)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("commandPalette.container")
        .onAppear {
            selectedIndex = 0
            speechRecognizer.onTranscriptChanged = { recognized, _ in
                guard !isLocked else { return }
                query = recognized
            }
            paletteStore.requestResyncIfEmpty(for: activeProfile)
            Task { @MainActor in
                isSearchFocused = true
            }
        }
        .onDisappear {
            speechRecognizer.cancel()
        }
        .onChange(of: query) { _, _ in
            selectedIndex = 0
        }
        .onChange(of: isLocked) { _, locked in
            if locked {
                speechRecognizer.handleAppLock()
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
                .pocketPointerEffect(.highlight, in: Circle())
                .accessibilityLabel("Clear search")
                .accessibilityIdentifier("commandPalette.clearButton")
            }

            if OnDeviceSpeechRecognizer.isFrameworkSupported {
                Button {
                    guard !isLocked else { return }
                    HapticsManager.shared.trigger(.light, isLocked: isLocked)
                    if speechRecognizer.isListening {
                        speechRecognizer.stop()
                    } else {
                        Task {
                            await speechRecognizer.start(isLocked: isLocked, allowCloudFallback: false)
                        }
                    }
                } label: {
                    Image(systemName: speechRecognizer.isListening ? "mic.circle.fill" : "mic")
                        .font(.system(size: 17, weight: .semibold))
                        .foregroundStyle(speechRecognizer.isListening ? PocketTheme.danger : PocketTheme.accent)
                        .frame(width: 28, height: 28)
                }
                .buttonStyle(.plain)
                .pocketPointerEffect(.lift, in: Circle())
                .disabled(isLocked || speechRecognizer.isRequestingPermission)
                .accessibilityLabel(speechRecognizer.isListening ? "Stop voice search" : "Voice search")
                .accessibilityHint("Uses on-device speech recognition to search hosts, notes, and actions.")
                .accessibilityIdentifier("commandPalette.voiceSearchButton")
            }

            Button {
                speechRecognizer.cancel()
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
            .pocketPointerEffect(.highlight, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
            .keyboardShortcut(.escape, modifiers: [])
            .accessibilityLabel("Close command palette")
            .accessibilityIdentifier("commandPalette.closeButton")
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 14)
    }

    @ViewBuilder
    private var voiceSearchStatusBanner: some View {
        if speechRecognizer.isListening {
            HStack(spacing: 8) {
                Circle()
                    .fill(PocketTheme.danger)
                    .frame(width: 8, height: 8)
                Text(speechRecognizer.isOnDeviceActive ? "Listening on device…" : "Listening via Apple Speech…")
                    .font(.caption.weight(.medium))
                    .foregroundStyle(primaryTextColor)
                Spacer(minLength: 8)
                Button("Stop") {
                    speechRecognizer.stop()
                }
                .font(.caption.weight(.semibold))
                .foregroundStyle(PocketTheme.danger)
                .buttonStyle(.plain)
                .accessibilityIdentifier("commandPalette.voiceSearchStopButton")
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 8)
            .background(PocketTheme.accent.opacity(isDarkSurface ? 0.16 : 0.08))
            .accessibilityIdentifier("commandPalette.voiceSearchListeningBar")
        } else if let disclosure = speechRecognizer.cloudDisclosureMessage {
            VStack(alignment: .leading, spacing: 6) {
                Text(disclosure)
                    .font(.caption)
                    .foregroundStyle(primaryTextColor)
                HStack(spacing: 12) {
                    Button("Use Apple Speech") {
                        Task {
                            await speechRecognizer.start(isLocked: isLocked, allowCloudFallback: true)
                        }
                    }
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(PocketTheme.accent)
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("commandPalette.voiceCloudConfirmButton")

                    Button("Cancel") {
                        speechRecognizer.dismissCloudDisclosure()
                    }
                    .font(.caption)
                    .foregroundStyle(secondaryTextColor)
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 8)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(PocketTheme.warn.opacity(0.12))
            .accessibilityIdentifier("commandPalette.cloudDisclosureBanner")
        } else if let error = speechRecognizer.errorMessage {
            Text(error)
                .font(.caption)
                .foregroundStyle(PocketTheme.danger)
                .padding(.horizontal, 16)
                .padding(.vertical, 6)
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityIdentifier("commandPalette.voiceErrorBanner")
        }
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
                .frame(maxHeight: CGFloat(layoutMetrics.maxListHeight))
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
                .pocketPointerEffect(.lift, in: Circle())
                .accessibilityLabel("Open \(item.title) in new window")
                .accessibilityIdentifier("commandPalette.newWindowRowButton.\(index)")
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .background(rowBG, in: RoundedRectangle(cornerRadius: 11, style: .continuous))
        .pocketPointerEffect(.highlight, in: RoundedRectangle(cornerRadius: 11, style: .continuous))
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
                .pocketPointerEffect(.highlight, in: Capsule())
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
        speechRecognizer.stop()
        HapticsManager.shared.trigger(.light, isLocked: isLocked)
        let shouldOpenNewWindow = openInNewWindow && isMultiWindowSupported && item.supportsOpenInNewWindow
        onSelectItem(item, shouldOpenNewWindow)
    }
}
#endif
