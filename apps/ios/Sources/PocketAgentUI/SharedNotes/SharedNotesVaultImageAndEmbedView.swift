import Foundation
import PocketAgentCore
import SwiftUI

// MARK: - Rich Note Rendering Context (Inline Vault Images & Nested Note Embeds, PA-457)

/// Context supplied to `SharedNoteMarkdownView` to resolve vault images
/// (`![[image.png|width]]` / relative `![alt](path)`) and nested Markdown note embeds
/// (`![[Other Note]]` / `![[Other Note#Heading]]`) safely across iOS, iPadOS, and macOS.
public struct SharedNoteRichContext {
    public let profile: ServerProfile
    public let cookieProvider: SessionCookieProvider
    public let vaultID: String
    public let hostID: String?
    public let sourcePath: String?
    public let entries: [NativeVaultTreeEntry]
    public let aliasesByPath: [String: [String]]
    public let embeddedNoteContents: [String: String]
    public let failedEmbeddedNotePaths: Set<String>
    public let isTreeTruncated: Bool
    public let isOnline: Bool
    public let embedDepth: Int
    public let embedScope: String?
    public let visitedPaths: Set<String>
    public let onNavigateEmbeddedNote: ((_ path: String, _ heading: String?) -> Void)?

    public init(
        profile: ServerProfile,
        cookieProvider: SessionCookieProvider,
        vaultID: String,
        hostID: String?,
        sourcePath: String?,
        entries: [NativeVaultTreeEntry],
        aliasesByPath: [String: [String]] = [:],
        embeddedNoteContents: [String: String] = [:],
        failedEmbeddedNotePaths: Set<String> = [],
        isTreeTruncated: Bool = false,
        isOnline: Bool = true,
        embedDepth: Int = 0,
        embedScope: String? = nil,
        visitedPaths: Set<String>? = nil,
        onNavigateEmbeddedNote: ((_ path: String, _ heading: String?) -> Void)? = nil
    ) {
        self.profile = profile
        self.cookieProvider = cookieProvider
        self.vaultID = vaultID
        self.hostID = hostID
        self.sourcePath = sourcePath
        self.entries = entries
        self.aliasesByPath = aliasesByPath
        self.embeddedNoteContents = embeddedNoteContents
        self.failedEmbeddedNotePaths = failedEmbeddedNotePaths
        self.isTreeTruncated = isTreeTruncated
        self.isOnline = isOnline
        self.embedDepth = embedDepth
        self.embedScope = embedScope
        if let visitedPaths {
            self.visitedPaths = visitedPaths
        } else if let sourcePath, !sourcePath.isEmpty {
            self.visitedPaths = [sourcePath.lowercased()]
        } else {
            self.visitedPaths = []
        }
        self.onNavigateEmbeddedNote = onNavigateEmbeddedNote
    }

    public func childContext(
        targetPath: String,
        heading: String? = nil,
        childDepth: Int,
        childVisitedPaths: Set<String>,
        slotKey: String? = nil
    ) -> SharedNoteRichContext {
        SharedNoteRichContext(
            profile: profile,
            cookieProvider: cookieProvider,
            vaultID: vaultID,
            hostID: hostID,
            sourcePath: targetPath,
            entries: entries,
            aliasesByPath: aliasesByPath,
            embeddedNoteContents: embeddedNoteContents,
            failedEmbeddedNotePaths: failedEmbeddedNotePaths,
            isTreeTruncated: isTreeTruncated,
            isOnline: isOnline,
            embedDepth: childDepth,
            embedScope: NativeNoteScrollIDNamespace.childScope(
                parentScope: embedScope,
                targetPath: targetPath,
                heading: heading,
                depth: childDepth,
                slotKey: slotKey
            ),
            visitedPaths: childVisitedPaths,
            onNavigateEmbeddedNote: onNavigateEmbeddedNote
        )
    }
}

// MARK: - Inline Vault Image View (Reuses Memory-Only MacChatImageCache + Quick Look)

/// Renders an inline vault image (`![[image.png|width]]` or relative `![alt](path)`),
/// quiet remote `http(s)` image link (NEVER auto-fetched), or calm unavailable fallback.
public struct SharedNotesVaultImageView: View {
    public let resolution: NativeVaultImageResolution
    public let profile: ServerProfile
    public let cookieProvider: SessionCookieProvider
    public let isLocked: Bool

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast
    @Environment(\.openURL) private var openURL

    @State private var loadedImage: MacChatImageCache.CachedImage?
    @State private var isLoading = false
    @State private var didFail = false
    @State private var isHovered = false

    public init(
        resolution: NativeVaultImageResolution,
        profile: ServerProfile,
        cookieProvider: SessionCookieProvider,
        isLocked: Bool
    ) {
        self.resolution = resolution
        self.profile = profile
        self.cookieProvider = cookieProvider
        self.isLocked = isLocked
    }

    private var isIncreaseContrast: Bool {
        colorSchemeContrast == .increased
    }

    public var body: some View {
        let prefix = NotesPlatform.accessibilityPrefix
        switch resolution {
        case .sameOriginVaultImage(let url, _, let filename, let mimeType, let altText, let preferredWidth):
            vaultImageBody(
                url: url,
                filename: filename,
                mimeType: mimeType,
                altText: altText,
                preferredWidth: preferredWidth,
                prefix: prefix
            )
            .task(id: "\(profile.id.uuidString):\(url.absoluteString):\(isLocked)") {
                guard !isLocked else {
                    loadedImage = nil
                    isLoading = false
                    didFail = false
                    return
                }
                let cacheKey = "srv:\(profile.id.uuidString):\(url.absoluteString)"
                if let cached = MacChatImageCache.shared.cachedImage(forKey: cacheKey) {
                    loadedImage = cached
                    isLoading = false
                    didFail = false
                    return
                }
                isLoading = true
                didFail = false
                let result = await MacChatImageCache.shared.loadServerImage(
                    url: url,
                    mimeType: mimeType,
                    profile: profile,
                    cookieProvider: cookieProvider,
                    isLockedProvider: { isLocked }
                )
                guard !Task.isCancelled else { return }
                isLoading = false
                loadedImage = result
                didFail = (result == nil)
            }

        case .remoteLink(let url, let label):
            Button {
                guard !isLocked else { return }
                NotesPlatform.triggerHaptic(.light, isLocked: isLocked)
                openURL(url)
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: "link")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NotesPlatformColor.accent)
                    Text(label)
                        .font(.callout)
                        .foregroundStyle(NotesPlatformColor.accent)
                        .underline(isHovered)
                        .lineLimit(1)
                        .truncationMode(.middle)
                    Text("(remote image)")
                        .font(.caption)
                        .foregroundStyle(NotesPlatformColor.textDim)
                        .lineLimit(1)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .frame(minHeight: NotesPlatform.isMac ? 28 : 44)
                .background(NotesPlatformColor.elevated, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .stroke(
                            NotesPlatformColor.border.opacity(isIncreaseContrast ? 0.9 : 0.7),
                            lineWidth: isIncreaseContrast ? 1.0 : 0.75
                        )
                )
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(isLocked)
            .onHover { isHovered = $0 }
            .help("Remote images are not loaded automatically. Open \(url.absoluteString) in browser.")
            .accessibilityLabel("Open remote image \(label) in browser")
            .accessibilityIdentifier("\(prefix).remoteImageLink")

        case .unavailable(let name, let altText):
            unavailableImagePill(filename: name, altText: altText, prefix: prefix)
        }
    }

    @ViewBuilder
    private func vaultImageBody(
        url: URL,
        filename: String,
        mimeType: String,
        altText: String,
        preferredWidth: Int?,
        prefix: String
    ) -> some View {
        let shape = RoundedRectangle(cornerRadius: 9, style: .continuous)
        if let loaded = loadedImage, !isLocked {
            let maxWidthConstraint: CGFloat = preferredWidth.map { CGFloat($0) } ?? .infinity
            VStack(alignment: .leading, spacing: 4) {
                Button {
                    guard !isLocked else { return }
                    NotesPlatform.triggerHaptic(.light, isLocked: isLocked)
                    ChatPlatformQuickLook.presentInlineData(
                        data: loaded.quickLookData,
                        filename: filename,
                        mimeType: loaded.quickLookMimeType,
                        isLockedProvider: { isLocked }
                    )
                } label: {
                    Image(chatPlatformImage: loaded.image)
                        .resizable()
                        .interpolation(.high)
                        .aspectRatio(contentMode: .fit)
                        .frame(
                            maxWidth: maxWidthConstraint,
                            maxHeight: 460,
                            alignment: .leading
                        )
                        .clipShape(shape)
                        .overlay(
                            shape.stroke(
                                isHovered
                                    ? NotesPlatformColor.accent.opacity(0.65)
                                    : NotesPlatformColor.border.opacity(isIncreaseContrast ? 0.9 : 0.65),
                                lineWidth: isHovered || isIncreaseContrast ? 1.0 : 0.75
                            )
                        )
                        .contentShape(shape)
                }
                .buttonStyle(.plain)
                .disabled(isLocked)
                .onHover { isHovered = $0 }
                .help("Tap to inspect \(filename) in Quick Look")
                .accessibilityLabel("Vault image \(altText). Tap to inspect in Quick Look.")
                .accessibilityIdentifier("\(prefix).vaultImage.\(filename)")

                if !altText.isEmpty && altText != filename {
                    Text(altText)
                        .font(.caption)
                        .foregroundStyle(NotesPlatformColor.textDim)
                        .lineLimit(2)
                }
            }
        } else if isLoading && !didFail {
            HStack(spacing: 8) {
                ProgressView()
                    .controlSize(.small)
                Text(filename)
                    .font(.caption)
                    .foregroundStyle(NotesPlatformColor.textDim)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .frame(minHeight: NotesPlatform.isMac ? 32 : 44)
            .background(NotesPlatformColor.elevated, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .stroke(NotesPlatformColor.border, lineWidth: 0.75)
            )
            .accessibilityLabel("Loading image \(altText)")
        } else {
            unavailableImagePill(filename: filename, altText: altText, prefix: prefix)
        }
    }

    private func unavailableImagePill(filename: String, altText: String, prefix: String) -> some View {
        let display = filename.isEmpty ? (altText.isEmpty ? "Image" : altText) : filename
        return HStack(spacing: 6) {
            Image(systemName: "photo.badge.exclamationmark")
                .font(.caption)
                .foregroundStyle(NotesPlatformColor.textDim)
            Text(display)
                .font(.callout)
                .foregroundStyle(NotesPlatformColor.textDim)
                .lineLimit(1)
                .truncationMode(.middle)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .frame(minHeight: NotesPlatform.isMac ? 28 : 44)
        .background(NotesPlatformColor.elevated, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .stroke(
                    NotesPlatformColor.border.opacity(isIncreaseContrast ? 0.9 : 0.7),
                    lineWidth: isIncreaseContrast ? 1.0 : 0.75
                )
        )
        .accessibilityLabel("Unavailable image: \(altText.isEmpty ? display : altText)")
        .accessibilityIdentifier("\(prefix).unavailableImage")
    }
}

// MARK: - Nested Markdown Note Embed Card (Bounded Depth <= 3 + Cycle Safe)

/// Renders a nested Markdown note embed (`![[Other Note]]` / `![[Other Note#Heading]]`)
/// inline inside `SharedNoteMarkdownView` with cycle detection, depth <= 3 guard,
/// and a clickable header to jump directly to the target note/heading.
public struct SharedNotesEmbeddedNoteCardView: View {
    public let target: NativeNoteEmbedTarget
    public let richContext: SharedNoteRichContext
    public let isLocked: Bool
    public let slotKey: String?
    public let onTapWikilink: ((String) -> Void)?
    public let onTapTag: ((String) -> Void)?
    public let onCopyRichSource: ((String, String) -> Void)?

    public init(
        target: NativeNoteEmbedTarget,
        richContext: SharedNoteRichContext,
        isLocked: Bool,
        slotKey: String? = nil,
        onTapWikilink: ((String) -> Void)? = nil,
        onTapTag: ((String) -> Void)? = nil,
        onCopyRichSource: ((String, String) -> Void)? = nil
    ) {
        self.target = target
        self.richContext = richContext
        self.isLocked = isLocked
        self.slotKey = slotKey
        self.onTapWikilink = onTapWikilink
        self.onTapTag = onTapTag
        self.onCopyRichSource = onCopyRichSource
    }

    public var body: some View {
        let prefix = NotesPlatform.accessibilityPrefix
        let evaluation = NativeNoteEmbedResolver.evaluate(
            targetPath: target.path,
            title: target.title,
            heading: target.heading,
            depth: richContext.embedDepth,
            visitedPaths: richContext.visitedPaths
        )
        let shape = RoundedRectangle(cornerRadius: NotesPlatform.cardCornerRadius, style: .continuous)

        VStack(alignment: .leading, spacing: 0) {
            // Clickable embed header navigating to the embedded note/heading
            Button {
                guard !isLocked else { return }
                NotesPlatform.triggerHaptic(.selection, isLocked: isLocked)
                if let onNavigate = richContext.onNavigateEmbeddedNote {
                    onNavigate(target.path, target.heading)
                } else {
                    onTapWikilink?(target.rawInner)
                }
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: "doc.on.doc")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NotesPlatformColor.accent)
                    Text(target.title)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NotesPlatformColor.accent)
                        .lineLimit(1)
                    if let heading = target.heading, !heading.isEmpty {
                        Text("› \(heading)")
                            .font(.caption.weight(.medium))
                            .foregroundStyle(NotesPlatformColor.textDim)
                            .lineLimit(1)
                    }
                    Spacer(minLength: 4)
                    Image(systemName: "arrow.up.right")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(NotesPlatformColor.textDim)
                }
                .padding(.horizontal, 11)
                .padding(.vertical, NotesPlatform.isMac ? 7 : 10)
                .frame(minHeight: NotesPlatform.isMac ? 30 : 44)
                .background(NotesPlatformColor.elevated.opacity(0.85))
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(isLocked)
            .help("Open \(target.path)")
            .accessibilityIdentifier("\(prefix).embedHeader.\(target.path)")

            Divider()

            Group {
                switch evaluation {
                case .blocked(let reason, _, _, _):
                    Text(
                        reason == .cycleDetected
                            ? "Nested embed skipped (cycle detected). Tap header to open."
                            : "Nested embed skipped (maximum depth \(NativeNoteEmbedLimits.maxDepth) reached). Tap header to open."
                    )
                    .font(.caption)
                    .foregroundStyle(NotesPlatformColor.textDim)
                    .padding(11)

                case .allowed(let path, _, let heading, let childDepth, let childVisited):
                    if let embeddedRaw = richContext.embeddedNoteContents[path] {
                        let renderedMarkdown: String = {
                            if let heading, !heading.isEmpty {
                                return NativeNoteEmbedResolver.extractHeadingSection(from: embeddedRaw, heading: heading)
                                    ?? embeddedRaw
                            }
                            return embeddedRaw
                        }()
                        SharedNoteMarkdownView(
                            markdown: renderedMarkdown,
                            inFlightCheckboxLines: [],
                            isInteractiveCheckboxesEnabled: false,
                            isLocked: isLocked,
                            richContext: richContext.childContext(
                                targetPath: path,
                                heading: heading,
                                childDepth: childDepth,
                                childVisitedPaths: childVisited,
                                slotKey: slotKey
                            ),
                            onToggleCheckbox: nil,
                            onTapWikilink: onTapWikilink,
                            onTapTag: onTapTag,
                            onCopyRichSource: onCopyRichSource
                        )
                        .padding(11)
                    } else if richContext.failedEmbeddedNotePaths.contains(path) {
                        Text("Unable to load embedded note. Tap header to open.")
                            .font(.caption)
                            .foregroundStyle(NotesPlatformColor.textDim)
                            .padding(11)
                    } else {
                        HStack(spacing: 8) {
                            ProgressView()
                                .controlSize(.mini)
                            Text("Loading embedded note…")
                                .font(.caption)
                                .foregroundStyle(NotesPlatformColor.textDim)
                        }
                        .padding(11)
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(NotesPlatformColor.background, in: shape)
        .clipShape(shape)
        .overlay(alignment: .leading) {
            RoundedRectangle(cornerRadius: 2)
                .fill(NotesPlatformColor.accent.opacity(0.65))
                .frame(width: 3)
                .padding(.vertical, 6)
                .padding(.leading, 2)
        }
        .overlay(
            shape.stroke(NotesPlatformColor.border, lineWidth: 1)
        )
        .accessibilityIdentifier("\(prefix).embedCard.\(target.path)")
    }
}
