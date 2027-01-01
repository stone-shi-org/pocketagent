import Foundation
import PocketAgentCore
import SwiftUI

// MARK: - Shared Back / Forward History & Clickable Folder/Note Breadcrumbs Bar (PA-457)

/// Single-row browser-style navigation strip rendered at the top of the native note reader:
/// Back (`⌘[`), Forward (`⌘]`), and clickable `Vault › Folder › Subfolder › Note` breadcrumbs.
public struct SharedNotesBreadcrumbBar: View {
    public let vaultName: String?
    public let notePath: String
    public let canGoBack: Bool
    public let canGoForward: Bool
    public let isLocked: Bool
    public let onBack: () -> Void
    public let onForward: () -> Void
    public let onSelectFolder: (_ folderPath: String) -> Void

    public init(
        vaultName: String?,
        notePath: String,
        canGoBack: Bool,
        canGoForward: Bool,
        isLocked: Bool,
        onBack: @escaping () -> Void,
        onForward: @escaping () -> Void,
        onSelectFolder: @escaping (_ folderPath: String) -> Void
    ) {
        self.vaultName = vaultName
        self.notePath = notePath
        self.canGoBack = canGoBack
        self.canGoForward = canGoForward
        self.isLocked = isLocked
        self.onBack = onBack
        self.onForward = onForward
        self.onSelectFolder = onSelectFolder
    }

    public var body: some View {
        let prefix = NotesPlatform.accessibilityPrefix
        let crumbs = NativeNotePathBreadcrumbBuilder.build(vaultName: vaultName, notePath: notePath)
        let navSize: CGFloat = NotesPlatform.isMac ? 26 : 44

        HStack(spacing: 4) {
            HStack(spacing: 2) {
                Button {
                    guard !isLocked, canGoBack else { return }
                    NotesPlatform.triggerHaptic(.light, isLocked: isLocked)
                    onBack()
                } label: {
                    Image(systemName: "chevron.left")
                        .font(.caption.weight(.bold))
                        .foregroundStyle(canGoBack ? NotesPlatformColor.accent : NotesPlatformColor.textDim.opacity(0.38))
                        .frame(minWidth: navSize, minHeight: navSize)
                        .background(
                            canGoBack ? NotesPlatformColor.accent.opacity(0.10) : Color.clear,
                            in: RoundedRectangle(cornerRadius: 7, style: .continuous)
                        )
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(isLocked || !canGoBack)
                .help("Back to previous note (⌘[)")
                .accessibilityLabel("Back to previous note")
                .accessibilityIdentifier("\(prefix).historyBackButton")

                Button {
                    guard !isLocked, canGoForward else { return }
                    NotesPlatform.triggerHaptic(.light, isLocked: isLocked)
                    onForward()
                } label: {
                    Image(systemName: "chevron.right")
                        .font(.caption.weight(.bold))
                        .foregroundStyle(canGoForward ? NotesPlatformColor.accent : NotesPlatformColor.textDim.opacity(0.38))
                        .frame(minWidth: navSize, minHeight: navSize)
                        .background(
                            canGoForward ? NotesPlatformColor.accent.opacity(0.10) : Color.clear,
                            in: RoundedRectangle(cornerRadius: 7, style: .continuous)
                        )
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(isLocked || !canGoForward)
                .help("Forward to next note (⌘])")
                .accessibilityLabel("Forward to next note")
                .accessibilityIdentifier("\(prefix).historyForwardButton")
            }

            if !crumbs.isEmpty {
                Divider()
                    .frame(height: 16)
                    .padding(.horizontal, 2)

                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 4) {
                        ForEach(Array(crumbs.enumerated()), id: \.element.id) { idx, crumb in
                            if idx > 0 {
                                Image(systemName: "chevron.right")
                                    .font(.system(size: 9, weight: .semibold))
                                    .foregroundStyle(NotesPlatformColor.textDim.opacity(0.6))
                            }
                            if crumb.isCurrent {
                                Text(crumb.label)
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(NotesPlatformColor.text)
                                    .lineLimit(1)
                                    .padding(.horizontal, 4)
                                    .accessibilityIdentifier("\(prefix).breadcrumb.current")
                            } else {
                                Button {
                                    guard !isLocked else { return }
                                    NotesPlatform.triggerHaptic(.light, isLocked: isLocked)
                                    onSelectFolder(crumb.folderPath)
                                } label: {
                                    HStack(spacing: 3) {
                                        if crumb.kind == .vault {
                                            Image(systemName: "books.vertical")
                                                .font(.caption2)
                                        }
                                        Text(crumb.label)
                                            .font(.caption.weight(.medium))
                                            .lineLimit(1)
                                    }
                                    .foregroundStyle(NotesPlatformColor.accent)
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, NotesPlatform.isMac ? 3 : 8)
                                    .frame(minHeight: NotesPlatform.isMac ? 24 : 44)
                                    .background(
                                        NotesPlatformColor.accent.opacity(0.07),
                                        in: RoundedRectangle(cornerRadius: 6, style: .continuous)
                                    )
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .disabled(isLocked)
                                .help(crumb.folderPath.isEmpty ? "Show vault root" : "Reveal \(crumb.folderPath)")
                                .accessibilityIdentifier("\(prefix).breadcrumb.\(crumb.id)")
                            }
                        }
                    }
                    .padding(.vertical, 1)
                }
            }
        }
        .accessibilityIdentifier("\(prefix).breadcrumbBar")
    }
}
