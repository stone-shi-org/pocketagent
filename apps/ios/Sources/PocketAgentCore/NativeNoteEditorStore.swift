import Combine
import Foundation

// MARK: - Native Markdown Quick-Editor Models & Policy (PA-402)

/// Parked optimistic-concurrency conflict (`HTTP 409 version_conflict`) from
/// `PUT [/h/<hostId>]/api/notes/vaults/:id/note`.
///
/// The quick-editor NEVER silently overwrites stale edits; it parks the conflict
/// here until the user explicitly chooses to reload the server copy or confirm
/// saving their edits on top of `currentVersion`.
public struct NativeNoteEditorConflict: Equatable, Sendable {
    public let path: String
    public let expectedBaseVersion: String
    public let currentVersion: String?
    public let actorLabel: String?
    public let message: String
    public let localDraft: String
    public var serverContent: String?
    public var serverVersion: String?

    public init(
        path: String,
        expectedBaseVersion: String,
        currentVersion: String?,
        actorLabel: String?,
        message: String,
        localDraft: String,
        serverContent: String? = nil,
        serverVersion: String? = nil
    ) {
        self.path = path
        self.expectedBaseVersion = expectedBaseVersion
        self.currentVersion = currentVersion
        self.actorLabel = actorLabel
        self.message = message
        self.localDraft = localDraft
        self.serverContent = serverContent
        self.serverVersion = serverVersion ?? currentVersion
    }

    public var resolvedServerVersion: String? {
        if let serverVersion, serverVersion.count >= 8 { return serverVersion }
        if let currentVersion, currentVersion.count >= 8 { return currentVersion }
        return nil
    }
}

/// Exact payload persisted by a successful `PUT /api/notes/vaults/:id/note` save,
/// carrying the vault/host/path identity and exact text bytes sent on the wire so
/// concurrent typing during an in-flight save is never misreported as saved (`PA-402`).
public struct NativeNoteSavedSnapshot: Equatable, Sendable {
    public let vaultID: String
    public let hostID: String?
    public let path: String
    public let content: String
    public let version: String
    public let size: Int
    public let mtimeMs: Double
    public let unchanged: Bool

    public init(
        vaultID: String,
        hostID: String?,
        path: String,
        content: String,
        version: String,
        size: Int,
        mtimeMs: Double,
        unchanged: Bool
    ) {
        self.vaultID = vaultID
        self.hostID = hostID
        self.path = path
        self.content = content
        self.version = version
        self.size = size
        self.mtimeMs = mtimeMs
        self.unchanged = unchanged
    }
}

public enum NativeNoteSaveOutcome: Equatable, Sendable {
    case saved(NativeNoteSavedSnapshot)
    case versionConflict(NativeNoteEditorConflict)
    case forbiddenPath(String)
    case unauthorized
    case offline(String)
    case failed(String)
}

/// Pure decision rules keeping CJK / IME marked-text composition intact inside
/// `SyntaxTintedMarkdownTextView` (`PA-402`).
public enum NativeMarkdownIMESyncPolicy {
    /// Returns `true` only when `updateUIView` may safely replace `UITextView`
    /// text from SwiftUI's `@Binding` without clobbering active IME marked text.
    public static func shouldApplyBindingTextUpdate(
        hasMarkedText: Bool,
        uiViewText: String,
        bindingText: String
    ) -> Bool {
        guard !hasMarkedText else { return false }
        return uiViewText != bindingText
    }

    /// Returns `true` only when `updateUIView` may safely write selection back to
    /// `UITextView` without disturbing active IME composition or internal edits.
    public static func shouldApplyBindingSelection(
        hasMarkedText: Bool,
        isEditingInternally: Bool
    ) -> Bool {
        !hasMarkedText && !isEditingInternally
    }

    /// Returns `true` only when `textViewDidChangeSelection` should publish the
    /// selection back to SwiftUI's `@Binding`. Skipping write-back during active
    /// IME composition prevents mid-composition `updateUIView` clobbers.
    public static func shouldPublishSelectionChange(
        hasMarkedText: Bool,
        isEditingInternally: Bool
    ) -> Bool {
        !hasMarkedText && !isEditingInternally
    }
}

/// Formatting actions exposed by `NativeNoteEditorView`'s quick toolbar.
public enum NativeMarkdownToolbarAction: Equatable, Sendable {
    case heading(Int)
    case taskCheckbox
    case bulletList
    case codeFence(language: String = "")
    case bold
    case italic
    case inlineCode
    case wikilinkTrigger
}

/// Autocomplete suggestion for `[[wikilink]]` insertion built from the cached vault index.
public struct NativeWikilinkSuggestion: Identifiable, Equatable, Hashable, Sendable {
    public var id: String { path }
    public let path: String
    public let title: String
    public let insertTarget: String
    public let matchedAlias: String?
    public let folderHint: String

    public init(
        path: String,
        title: String,
        insertTarget: String,
        matchedAlias: String? = nil,
        folderHint: String = ""
    ) {
        self.path = path
        self.title = title
        self.insertTarget = insertTarget
        self.matchedAlias = matchedAlias
        self.folderHint = folderHint
    }
}

/// Result of applying a formatting toolbar action or wikilink completion.
public struct NativeMarkdownEditResult: Equatable, Sendable {
    public let text: String
    public let selectionLocationUTF16: Int
    public let selectionLengthUTF16: Int

    public init(text: String, selectionLocationUTF16: Int, selectionLengthUTF16: Int) {
        self.text = text
        self.selectionLocationUTF16 = selectionLocationUTF16
        self.selectionLengthUTF16 = selectionLengthUTF16
    }
}

/// Active `[[query` token surrounding the editor caret for live wikilink autocomplete.
public struct NativeActiveWikilinkToken: Equatable, Sendable {
    /// UTF-16 offset of the opening `[[`.
    public let openBracketsUTF16: Int
    /// UTF-16 offset of the caret (end of typed query).
    public let cursorUTF16: Int
    /// Query text typed after `[[` (without brackets).
    public let query: String

    public init(openBracketsUTF16: Int, cursorUTF16: Int, query: String) {
        self.openBracketsUTF16 = openBracketsUTF16
        self.cursorUTF16 = cursorUTF16
        self.query = query
    }
}

// MARK: - Pure Markdown Formatting & Wikilink Autocomplete Engine

public enum NativeMarkdownEditorFormatter {
    public static func apply(
        _ action: NativeMarkdownToolbarAction,
        to text: String,
        selectionLocationUTF16: Int,
        selectionLengthUTF16: Int
    ) -> NativeMarkdownEditResult {
        let ns = text as NSString
        let total = ns.length
        let loc = max(0, min(total, selectionLocationUTF16))
        let len = max(0, min(total - loc, selectionLengthUTF16))
        let selectedRange = NSRange(location: loc, length: len)
        let selectedText = len > 0 ? ns.substring(with: selectedRange) : ""

        switch action {
        case .heading(let level):
            let clamped = max(1, min(6, level))
            let prefix = String(repeating: "#", count: clamped) + " "
            return toggleLinePrefix(prefix, stripExistingHeadings: true, in: ns, loc: loc, len: len)

        case .taskCheckbox:
            return toggleLinePrefix("- [ ] ", stripExistingHeadings: false, in: ns, loc: loc, len: len)

        case .bulletList:
            return toggleLinePrefix("- ", stripExistingHeadings: false, in: ns, loc: loc, len: len)

        case .codeFence(let language):
            let lang = language.trimmingCharacters(in: .whitespacesAndNewlines)
            let needsLeadingNewline = loc > 0 && ns.character(at: loc - 1) != 0x0A
            let leading = needsLeadingNewline ? "\n" : ""
            let opener = "\(leading)```\(lang)\n"
            let body = selectedText
            let closer = "\n```\n"
            let replacement = "\(opener)\(body)\(closer)"
            let updated = ns.replacingCharacters(in: selectedRange, with: replacement)
            let newCaret = loc + (opener as NSString).length + (body as NSString).length
            return NativeMarkdownEditResult(text: updated, selectionLocationUTF16: newCaret, selectionLengthUTF16: 0)

        case .bold:
            return wrapSelection(marker: "**", in: ns, range: selectedRange, selectedText: selectedText)

        case .italic:
            return wrapSelection(marker: "*", in: ns, range: selectedRange, selectedText: selectedText)

        case .inlineCode:
            return wrapSelection(marker: "`", in: ns, range: selectedRange, selectedText: selectedText)

        case .wikilinkTrigger:
            if len > 0 {
                let replacement = "[[\(selectedText)]]"
                let updated = ns.replacingCharacters(in: selectedRange, with: replacement)
                return NativeMarkdownEditResult(
                    text: updated,
                    selectionLocationUTF16: loc + (replacement as NSString).length,
                    selectionLengthUTF16: 0
                )
            } else {
                let replacement = "[["
                let updated = ns.replacingCharacters(in: selectedRange, with: replacement)
                return NativeMarkdownEditResult(
                    text: updated,
                    selectionLocationUTF16: loc + 2,
                    selectionLengthUTF16: 0
                )
            }
        }
    }

    private static func wrapSelection(
        marker: String,
        in ns: NSString,
        range: NSRange,
        selectedText: String
    ) -> NativeMarkdownEditResult {
        let replacement = "\(marker)\(selectedText)\(marker)"
        let updated = ns.replacingCharacters(in: range, with: replacement)
        let markerLen = (marker as NSString).length
        let newCaret = range.location + markerLen + (selectedText as NSString).length
        return NativeMarkdownEditResult(text: updated, selectionLocationUTF16: newCaret, selectionLengthUTF16: 0)
    }

    private static func toggleLinePrefix(
        _ prefix: String,
        stripExistingHeadings: Bool,
        in ns: NSString,
        loc: Int,
        len: Int
    ) -> NativeMarkdownEditResult {
        let lineRange = ns.lineRange(for: NSRange(location: loc, length: 0))
        let lineText = ns.substring(with: lineRange)
        let replacementLine: String
        let delta: Int

        if lineText.hasPrefix(prefix) {
            replacementLine = String(lineText.dropFirst(prefix.count))
            delta = -(prefix as NSString).length
        } else if stripExistingHeadings {
            var stripped = lineText
            var hashCount = 0
            while stripped.hasPrefix("#") && hashCount < 6 {
                stripped.removeFirst()
                hashCount += 1
            }
            if hashCount > 0 && stripped.hasPrefix(" ") {
                stripped.removeFirst()
                let removedLen = hashCount + 1
                replacementLine = prefix + stripped
                delta = (prefix as NSString).length - removedLen
            } else {
                replacementLine = prefix + lineText
                delta = (prefix as NSString).length
            }
        } else {
            replacementLine = prefix + lineText
            delta = (prefix as NSString).length
        }

        let updated = ns.replacingCharacters(in: lineRange, with: replacementLine)
        let newLoc = max(lineRange.location, loc + delta)
        return NativeMarkdownEditResult(
            text: updated,
            selectionLocationUTF16: min((updated as NSString).length, newLoc),
            selectionLengthUTF16: len
        )
    }

    /// Detects an unclosed `[[...` wikilink query immediately preceding `cursorUTF16`
    /// on the current line (ignoring closed `]]` or newlines).
    public static func activeWikilinkToken(
        in text: String,
        cursorUTF16: Int
    ) -> NativeActiveWikilinkToken? {
        let ns = text as NSString
        let clamped = max(0, min(ns.length, cursorUTF16))
        guard clamped >= 2 else { return nil }
        let lineRange = ns.lineRange(for: NSRange(location: max(0, clamped - 1), length: 0))
        let lineStart = lineRange.location
        guard clamped >= lineStart + 2 else { return nil }
        let prefix = ns.substring(with: NSRange(location: lineStart, length: clamped - lineStart))

        guard let openRange = prefix.range(of: "[[", options: .backwards) else {
            return nil
        }
        let afterOpen = String(prefix[openRange.upperBound...])
        // Cancel autocomplete if already closed on the same line or contains newline.
        if afterOpen.contains("]]") || afterOpen.contains("\n") || afterOpen.contains("\r") {
            return nil
        }
        let openUTF16 = lineStart + (String(prefix[..<openRange.lowerBound]) as NSString).length
        return NativeActiveWikilinkToken(
            openBracketsUTF16: openUTF16,
            cursorUTF16: clamped,
            query: afterOpen
        )
    }

    /// Inserts the selected `suggestion` replacing the active `[[query` token and
    /// closing with `]]` (avoiding duplicate `]]` if already right after the cursor).
    public static func completeWikilink(
        suggestion: NativeWikilinkSuggestion,
        token: NativeActiveWikilinkToken,
        in text: String
    ) -> NativeMarkdownEditResult {
        let ns = text as NSString
        let total = ns.length
        let start = max(0, min(total, token.openBracketsUTF16))
        let end = max(start, min(total, token.cursorUTF16))
        let hasClosingBrackets = (end + 2 <= total)
            && ns.substring(with: NSRange(location: end, length: 2)) == "]]"
        let replaceLength = (end - start) + (hasClosingBrackets ? 2 : 0)
        let replacement = "[[\(suggestion.insertTarget)]]"
        let updated = ns.replacingCharacters(
            in: NSRange(location: start, length: replaceLength),
            with: replacement
        )
        let newCaret = start + (replacement as NSString).length
        return NativeMarkdownEditResult(
            text: updated,
            selectionLocationUTF16: newCaret,
            selectionLengthUTF16: 0
        )
    }

    /// Computes ranked `[[wikilink]]` autocomplete suggestions from the cached vault
    /// tree entries and aliases, strictly excluding `.obsidian/` and hidden system files.
    public static func wikilinkSuggestions(
        query: String,
        entries: [NativeVaultTreeEntry],
        aliasesByPath: [String: [String]] = [:],
        currentNotePath: String? = nil,
        limit: Int = 8
    ) -> [NativeWikilinkSuggestion] {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let safeMarkdownFiles = entries.filter { entry in
            !entry.isDir
                && NativeNotesPathPolicy.isMarkdownPath(entry.path)
                && !NativeNotesPathPolicy.isForbiddenSystemPath(entry.path)
        }

        // Count duplicate basenames so ambiguous targets use their full relative path without `.md`.
        var stemCounts: [String: Int] = [:]
        for entry in safeMarkdownFiles {
            let titleKey = entry.displayTitle.lowercased()
            stemCounts[titleKey, default: 0] += 1
        }

        var scored: [(score: Int, suggestion: NativeWikilinkSuggestion)] = []
        for entry in safeMarkdownFiles {
            if let currentNotePath, entry.path == currentNotePath { continue }
            let title = entry.displayTitle
            let titleLower = title.lowercased()
            let pathNoExt = NativeNotesPathPolicy.stripMarkdownExtension(entry.path)
            let pathLower = pathNoExt.lowercased()
            let aliases = aliasesByPath[entry.path] ?? []
            let folder = NativeNotesPathPolicy.parentDir(of: entry.path)
            let isUniqueBasename = (stemCounts[titleLower] ?? 0) <= 1
            let insertTarget = isUniqueBasename ? title : pathNoExt

            let score: Int
            var matchedAlias: String?
            if q.isEmpty {
                score = entry.pinned ? 90 : (entry.starred ? 80 : 50)
            } else if titleLower == q {
                score = 100
            } else if titleLower.hasPrefix(q) {
                score = 88
            } else if let alias = aliases.first(where: { $0.lowercased().hasPrefix(q) }) {
                score = 82
                matchedAlias = alias
            } else if titleLower.contains(q) {
                score = 72
            } else if let alias = aliases.first(where: { $0.lowercased().contains(q) }) {
                score = 68
                matchedAlias = alias
            } else if pathLower.contains(q) {
                score = 55
            } else {
                continue
            }

            scored.append((
                score,
                NativeWikilinkSuggestion(
                    path: entry.path,
                    title: title,
                    insertTarget: insertTarget,
                    matchedAlias: matchedAlias,
                    folderHint: folder
                )
            ))
        }

        scored.sort { lhs, rhs in
            if lhs.score != rhs.score { return lhs.score > rhs.score }
            let cmp = lhs.suggestion.title.localizedCaseInsensitiveCompare(rhs.suggestion.title)
            if cmp != .orderedSame { return cmp == .orderedAscending }
            return lhs.suggestion.path < rhs.suggestion.path
        }

        return Array(scored.prefix(max(1, limit)).map(\.suggestion))
    }

    /// Inserts an uploaded vault attachment embed (e.g. `![[image.png]]`) cleanly at the
    /// current UTF-16 selection range in Quick Editor (`PA-456`).
    public static func insertAttachmentEmbed(
        _ embedText: String,
        in text: String,
        selectionLocationUTF16: Int,
        selectionLengthUTF16: Int
    ) -> NativeMarkdownEditResult {
        let trimmed = embedText.trimmingCharacters(in: .whitespacesAndNewlines)
        let ns = text as NSString
        let total = ns.length
        let loc = max(0, min(total, selectionLocationUTF16))
        let len = max(0, min(total - loc, selectionLengthUTF16))
        guard !trimmed.isEmpty else {
            return NativeMarkdownEditResult(text: text, selectionLocationUTF16: loc + len, selectionLengthUTF16: 0)
        }
        let needsLeadingNewline = loc > 0 && ns.character(at: loc - 1) != 0x0A
        let needsTrailingNewline = (loc + len) < total && ns.character(at: loc + len) != 0x0A
        let replacement = "\(needsLeadingNewline ? "\n" : "")\(trimmed)\(needsTrailingNewline ? "\n" : "")"
        let updated = ns.replacingCharacters(in: NSRange(location: loc, length: len), with: replacement)
        return NativeMarkdownEditResult(
            text: updated,
            selectionLocationUTF16: loc + (replacement as NSString).length,
            selectionLengthUTF16: 0
        )
    }
}

// MARK: - Authenticated Save-Note Request Builder (PUT /api/notes/vaults/:id/note)

public enum NativeNoteEditorRequestBuilder {
    public static let maxEditableNoteBytes = 5 * 1024 * 1024

    /// Builds `PUT [/h/<hostId>]/api/notes/vaults/:id/note` with strict `.obsidian/`
    /// write refusal, Markdown-only enforcement, and mandatory `baseVersion` (>= 8 chars).
    public static func saveNoteRequest(
        baseURLString: String,
        hostID: String?,
        vaultID: String,
        path: String,
        content: String,
        baseVersion: String,
        cookieHeader: String
    ) -> URLRequest? {
        guard OfflineNoteRequestValidator.isValidOpaqueID(vaultID),
              let cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path),
              NativeNotesPathPolicy.isMarkdownPath(cleanPath) else {
            return nil
        }
        let trimmedVersion = baseVersion.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmedVersion.count >= 8, trimmedVersion.count <= 128 else {
            return nil
        }
        guard content.utf8.count <= maxEditableNoteBytes else {
            return nil
        }
        guard let normalized = try? ServerURLNormalizer.normalize(baseURLString) else {
            return nil
        }

        struct SaveNoteBody: Encodable {
            let path: String
            let content: String
            let baseVersion: String
        }

        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encVault = AttentionInboxRequestBuilder.encodeSegment(vaultID)
        guard let url = URL(string: "\(normalized)\(prefix)/api/notes/vaults/\(encVault)/note"),
              let body = try? JSONEncoder().encode(
                  SaveNoteBody(path: cleanPath, content: content, baseVersion: trimmedVersion)
              ) else {
            return nil
        }

        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 25)
        req.httpMethod = "PUT"
        req.httpShouldHandleCookies = false
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        req.httpBody = body
        return req
    }
}

// MARK: - Service Protocol & Concrete Client

public protocol NativeNoteEditorService: Sendable {
    func saveNote(
        profile: ServerProfile,
        vaultID: String,
        path: String,
        content: String,
        baseVersion: String,
        hostID: String?
    ) async -> NativeNoteSaveOutcome

    func fetchLatestNote(
        profile: ServerProfile,
        vaultID: String,
        vaultName: String?,
        path: String,
        hostID: String?
    ) async throws -> NativeNoteDocument
}

private struct NativeSaveNoteResponseDTO: Decodable {
    let ok: Bool
    let path: String
    let version: String
    let size: Int?
    let mtimeMs: Double?
    let unchanged: Bool?
}

private struct NativeEditorErrorEnvelopeDTO: Decodable {
    struct ConflictDetail: Decodable {
        let currentVersion: String?
        let actorLabel: String?
        let actor: String?
    }
    struct Inner: Decodable {
        let code: String?
        let message: String?
        let conflict: ConflictDetail?
    }
    let error: Inner?
}

public struct NativeNoteEditorClient: NativeNoteEditorService, Sendable {
    private let transport: HeadlessHTTPTransport
    private let cookieProvider: SessionCookieProvider
    private let notesClient: NativeNotesClient

    public init(
        transport: HeadlessHTTPTransport = URLSessionHeadlessTransport(),
        cookieProvider: SessionCookieProvider
    ) {
        self.transport = transport
        self.cookieProvider = cookieProvider
        self.notesClient = NativeNotesClient(transport: transport, cookieProvider: cookieProvider)
    }

    public func saveNote(
        profile: ServerProfile,
        vaultID: String,
        path: String,
        content: String,
        baseVersion: String,
        hostID: String?
    ) async -> NativeNoteSaveOutcome {
        guard let cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path),
              NativeNotesPathPolicy.isMarkdownPath(cleanPath) else {
            return .forbiddenPath(path)
        }
        guard let baseURL = profile.url,
              let originGuard = OriginGuard(allowedURLString: profile.urlString) else {
            return .failed("No PocketAgent server is configured.")
        }
        guard let cookie = await cookieProvider.cookieHeader(for: baseURL),
              !cookie.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return .unauthorized
        }
        guard let req = NativeNoteEditorRequestBuilder.saveNoteRequest(
            baseURLString: profile.urlString,
            hostID: hostID,
            vaultID: vaultID,
            path: cleanPath,
            content: content,
            baseVersion: baseVersion,
            cookieHeader: cookie
        ) else {
            return .failed("Invalid note save request or missing baseVersion.")
        }

        do {
            let (data, http) = try await transport.data(for: req, originGuard: originGuard)
            if http.statusCode == 401 || http.statusCode == 403 {
                return .unauthorized
            }
            if http.statusCode == 409 {
                let errEnv = try? JSONDecoder().decode(NativeEditorErrorEnvelopeDTO.self, from: data)
                let conflict = NativeNoteEditorConflict(
                    path: cleanPath,
                    expectedBaseVersion: baseVersion,
                    currentVersion: errEnv?.error?.conflict?.currentVersion,
                    actorLabel: errEnv?.error?.conflict?.actorLabel ?? errEnv?.error?.conflict?.actor,
                    message: errEnv?.error?.message ?? "This note changed on the server since you opened it.",
                    localDraft: content
                )
                return .versionConflict(conflict)
            }
            guard (200...299).contains(http.statusCode),
                  let dto = try? JSONDecoder().decode(NativeSaveNoteResponseDTO.self, from: data),
                  dto.ok else {
                let errEnv = try? JSONDecoder().decode(NativeEditorErrorEnvelopeDTO.self, from: data)
                return .failed(errEnv?.error?.message ?? "Could not save note (HTTP \(http.statusCode)).")
            }
            return .saved(NativeNoteSavedSnapshot(
                vaultID: vaultID,
                hostID: hostID,
                path: dto.path,
                content: content,
                version: dto.version,
                size: dto.size ?? content.utf8.count,
                mtimeMs: dto.mtimeMs ?? Date().timeIntervalSince1970 * 1000,
                unchanged: dto.unchanged ?? false
            ))
        } catch let err as HeadlessClientError {
            switch err {
            case .crossOriginRedirectRefused:
                return .failed("Refused an unexpected cross-origin redirect from the server.")
            case .signedOut:
                return .unauthorized
            default:
                return .offline(err.localizedDescription)
            }
        } catch {
            return .offline(error.localizedDescription)
        }
    }

    public func fetchLatestNote(
        profile: ServerProfile,
        vaultID: String,
        vaultName: String?,
        path: String,
        hostID: String?
    ) async throws -> NativeNoteDocument {
        try await notesClient.readNote(
            profile: profile,
            vaultID: vaultID,
            vaultName: vaultName,
            path: path,
            hostID: hostID
        )
    }
}

// MARK: - Strictly Memory-Only Native Markdown Quick-Editor Store

/// `@MainActor` store driving `NativeNoteEditorView` (`PA-402`).
///
/// Invariants:
/// - **Strictly memory-only**: unsaved edits, drafts, and conflict copies live only in RAM
///   and are wiped immediately on App Lock, logout, server switch, or server delete.
/// - **Never silently overwrites stale edits**: HTTP `409` conflicts park in `parkedConflict`
///   and require explicit user reload or confirmed merge/overwrite with the latest `baseVersion`.
/// - **Never writes `.obsidian/`**: refuses any forbidden/system or non-Markdown path before
///   entering edit mode or issuing a `PUT`.
@MainActor
public final class NativeNoteEditorStore: ObservableObject {
    @Published public private(set) var isEditing: Bool = false
    @Published public private(set) var vaultID: String?
    @Published public private(set) var vaultName: String?
    @Published public private(set) var hostID: String?
    @Published public private(set) var notePath: String?
    @Published public private(set) var baseVersion: String = ""
    @Published public private(set) var originalContent: String = ""
    @Published public var draftText: String = ""

    @Published public private(set) var isSaving: Bool = false
    @Published public private(set) var isReloadingConflict: Bool = false
    @Published public private(set) var parkedConflict: NativeNoteEditorConflict?
    @Published public private(set) var statusMessage: String?
    @Published public private(set) var errorMessage: String?
    @Published public private(set) var isLocked: Bool = false
    @Published public private(set) var isAuthenticated: Bool = true
    /// Opt-in debounced autosave toggle (PA-459). Strictly OFF by default; respects
    /// `baseVersion` conflict detection and immediately pauses on HTTP 409 without
    /// ever silently overwriting stale edits.
    @Published public var isAutosaveEnabled: Bool = false
    @Published public private(set) var isAutosavePending: Bool = false

    public var onUnauthorized: (@MainActor () -> Void)?
    public var autosaveDebounceNanoseconds: UInt64 = 1_800_000_000

    private let service: NativeNoteEditorService
    private var stateGeneration: UInt64 = 0
    private var autosaveNonce: UInt64 = 0
    private var autosaveTask: Task<Void, Never>?

    public init(service: NativeNoteEditorService) {
        self.service = service
    }

    public var isDirty: Bool {
        isEditing && draftText != originalContent
    }

    public var hasUnsavedChanges: Bool {
        isEditing && (isDirty || parkedConflict != nil)
    }

    /// True strictly when the editor is currently editing the exact `(vaultID, hostID, path)`
    /// tuple so drafts and 409 conflicts never bleed across vaults or Hub hosts.
    public func matches(vaultID: String, hostID: String?, path: String) -> Bool {
        guard isEditing else { return false }
        let normalized = NativeNotesPathPolicy.normalizeSafeVaultPath(path) ?? path
        return self.vaultID == vaultID && self.hostID == hostID && self.notePath == normalized
    }

    public func matches(document: NativeNoteDocument) -> Bool {
        matches(vaultID: document.vaultID, hostID: document.hostID, path: document.path)
    }

    /// True when the editor holds unsaved edits or a parked 409 conflict belonging to a
    /// different `(vaultID, hostID)` scope than the vault currently being browsed.
    public func hasUnsavedDraftOutside(vaultID: String, hostID: String?) -> Bool {
        hasUnsavedChanges && (self.vaultID != vaultID || self.hostID != hostID)
    }

    /// True when the editor holds unsaved edits or a parked 409 conflict belonging to a
    /// different note than `document`.
    public func hasUnsavedDraftOutside(document: NativeNoteDocument) -> Bool {
        hasUnsavedChanges && !matches(document: document)
    }

    /// Human-readable summary of the currently held unsaved draft (e.g. `"plan (Vault A)"`
    /// or `"plan (Vault A · dev01)"`) for Resume/Discard banners and confirmation prompts.
    public var unsavedDraftSummary: String? {
        guard hasUnsavedChanges, let path = notePath else { return nil }
        let title = NativeNotesPathPolicy.displayTitle(for: path)
        let trimmedVault = vaultName?.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedHost = hostID?.trimmingCharacters(in: .whitespacesAndNewlines)
        let scopeParts = [trimmedVault, trimmedHost].compactMap { part -> String? in
            guard let part, !part.isEmpty else { return nil }
            return part
        }
        guard !scopeParts.isEmpty else { return title }
        return "\(title) (\(scopeParts.joined(separator: " · ")))"
    }

    /// Clears a clean (no unsaved edits, no parked conflict) editor session whenever the
    /// user switches to a different vault or Hub host. Dirty drafts and parked 409
    /// conflicts are preserved so edits are never silently lost; `(vaultID, hostID, path)`
    /// matching prevents cross-vault display or writes while letting the user resume or
    /// explicitly discard them.
    public func handleVaultScopeChanged(vaultID: String, hostID: String?) {
        guard isEditing else { return }
        if self.vaultID != vaultID || self.hostID != hostID {
            guard !hasUnsavedChanges else { return }
            clearAll()
        }
    }

    /// Clears a clean (no unsaved edits, no parked conflict) editor session when the user
    /// switches Hub hosts, while preserving dirty drafts and parked 409 conflicts in
    /// memory so unsaved work is never silently discarded.
    public func handleHostChanged(_ newHostID: String?) {
        guard isEditing else { return }
        if self.hostID != newHostID {
            guard !hasUnsavedChanges else { return }
            clearAll()
        }
    }

    public var canSave: Bool {
        !isLocked
            && isAuthenticated
            && isEditing
            && !isSaving
            && parkedConflict == nil
            && !baseVersion.isEmpty
            && notePath != nil
            && isDirty
    }

    // MARK: - Lifecycle & App Lock Wipes

    public func clearAll() {
        stateGeneration &+= 1
        autosaveNonce &+= 1
        autosaveTask?.cancel()
        autosaveTask = nil
        isAutosavePending = false
        isEditing = false
        vaultID = nil
        vaultName = nil
        hostID = nil
        notePath = nil
        baseVersion = ""
        originalContent = ""
        draftText = ""
        isSaving = false
        isReloadingConflict = false
        parkedConflict = nil
        statusMessage = nil
        errorMessage = nil
    }

    public func cancelPendingAutosave() {
        autosaveNonce &+= 1
        autosaveTask?.cancel()
        autosaveTask = nil
        isAutosavePending = false
    }

    /// Schedules an opt-in debounced autosave (`PA-459`) strictly when `isAutosaveEnabled`
    /// is ON, the editor is unlocked/authenticated/dirty, and no `409` conflict is parked.
    /// Never overwrites silently — any `409` conflict cancels autosave and parks `parkedConflict`.
    /// Drops the debounce task handle before calling `save(profile:)` so `save()`'s
    /// `cancelPendingAutosave()` only cancels *waiting* debounce timers and never cancels
    /// the in-flight autosave itself.
    public func scheduleAutosaveIfEnabled(
        profile: ServerProfile?,
        onSaved: (@MainActor (NativeNoteSavedSnapshot) -> Void)? = nil
    ) {
        autosaveNonce &+= 1
        autosaveTask?.cancel()
        autosaveTask = nil
        guard isAutosaveEnabled,
              !isLocked,
              isAuthenticated,
              isEditing,
              isDirty,
              parkedConflict == nil,
              !baseVersion.isEmpty,
              let profile else {
            isAutosavePending = false
            return
        }
        let startGen = stateGeneration
        let capturedNonce = autosaveNonce
        let debounceNs = autosaveDebounceNanoseconds
        isAutosavePending = true
        autosaveTask = Task { @MainActor [weak self] in
            if debounceNs > 0 {
                do {
                    try await Task.sleep(nanoseconds: debounceNs)
                } catch {
                    return
                }
            }
            guard !Task.isCancelled, let self, self.autosaveNonce == capturedNonce else { return }
            // Drop the debounce task reference BEFORE entering `save(profile:)` so
            // `cancelPendingAutosave()` inside `save()` cannot cancel this running task.
            self.autosaveTask = nil
            self.isAutosavePending = false
            guard !self.isLocked,
                  self.isAuthenticated,
                  self.stateGeneration == startGen,
                  self.isAutosaveEnabled,
                  self.isEditing,
                  self.isDirty,
                  self.parkedConflict == nil,
                  !self.isSaving else {
                return
            }
            let outcome = await self.save(profile: profile)
            guard !Task.isCancelled, !self.isLocked, self.stateGeneration == startGen else { return }
            if case .saved(let snapshot) = outcome {
                onSaved?(snapshot)
            }
        }
    }

    public func setLocked(_ locked: Bool) {
        isLocked = locked
        if locked {
            clearAll()
        }
    }

    public func setAuthenticated(_ authenticated: Bool) {
        isAuthenticated = authenticated
        if !authenticated {
            clearAll()
        }
    }

    public func handleServerSwitched() {
        clearAll()
    }

    public func handleServerDeleted() {
        clearAll()
    }

    public func exitEditMode() {
        clearAll()
    }

    public func dismissMessages() {
        statusMessage = nil
        errorMessage = nil
    }

    /// Silently syncs a clean (undirtied, no parked conflict) quick-editor session with a
    /// freshly reloaded remote SSE update (`PA-456`). Never touches dirty drafts.
    public func syncCleanExternalUpdate(document: NativeNoteDocument) {
        guard !isLocked,
              isAuthenticated,
              matches(document: document),
              !isDirty,
              parkedConflict == nil,
              !isSaving else {
            return
        }
        baseVersion = document.version
        originalContent = document.content
        draftText = document.content
    }

    /// Explicitly reloads the remote server copy after the user chooses **Reload** on
    /// SSE's non-destructive "Updated remotely — Reload / Compare" banner (`PA-456`).
    public func applyRemoteReload(document: NativeNoteDocument) {
        guard !isLocked, isAuthenticated, matches(document: document) else { return }
        baseVersion = document.version
        originalContent = document.content
        draftText = document.content
        parkedConflict = nil
        errorMessage = nil
        statusMessage = "Reloaded latest version from server."
    }

    /// Explicitly confirms overwriting a remote SSE update with the user's local draft,
    /// using the freshly fetched `serverVersion` as `baseVersion` (`PA-456`).
    @discardableResult
    public func overwriteRemoteUpdateWithMine(
        profile: ServerProfile?,
        serverVersion: String,
        explicitConfirmation: Bool
    ) async -> NativeNoteSaveOutcome {
        guard explicitConfirmation else {
            return .failed("Explicit confirmation is required before overwriting a remote update.")
        }
        guard AppLockPolicy.allowsNoteEditorMutation(isLocked: isLocked),
              isAuthenticated else {
            clearAll()
            return .failed("Unlock PocketAgent before saving edits.")
        }
        guard let profile,
              let vaultID,
              let notePath else {
            return .failed("No note is open for editing.")
        }
        let trimmedVersion = serverVersion.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmedVersion.count >= 8 else {
            return .failed("Missing latest server version.")
        }
        guard !isSaving else {
            return .failed("Save already in progress.")
        }
        return await performSave(
            profile: profile,
            vaultID: vaultID,
            path: notePath,
            content: draftText,
            expectedVersion: trimmedVersion
        )
    }

    /// Remaps the open editor's `notePath` when the open file or its ancestor folder is
    /// renamed or moved (`PA-456`).
    public func remapOpenPathAfterRename(
        fromPath: String,
        toPath: String,
        vaultID: String,
        hostID: String?
    ) {
        guard !isLocked,
              isEditing,
              self.vaultID == vaultID,
              self.hostID == hostID,
              let currentPath = self.notePath,
              let remapped = NativeNotesTreePathHelper.remapPathOnRename(
                  currentPath,
                  fromPath: fromPath,
                  toPath: toPath
              ),
              remapped != currentPath else {
            return
        }
        self.notePath = remapped
    }

    // MARK: - Enter Edit Mode

    @discardableResult
    public func beginEditing(
        document: NativeNoteDocument,
        discardExistingDirtyDraft: Bool = false
    ) -> Bool {
        guard AppLockPolicy.allowsNoteEditorPresentation(isLocked: isLocked),
              isAuthenticated else {
            clearAll()
            return false
        }
        // Re-opening Quick Edit on the exact same (vault, host, path) preserves the active draft.
        if matches(document: document) {
            return true
        }
        // Never silently replace a dirty draft or parked 409 conflict on another note.
        if isEditing && hasUnsavedChanges && !discardExistingDirtyDraft {
            let existingTitle = notePath.map(NativeNotesPathPolicy.displayTitle(for:)) ?? "another note"
            errorMessage = "Unsaved edits in \"\(existingTitle)\" must be saved or explicitly discarded before editing another note."
            return false
        }
        guard !document.isOfflineFallback else {
            errorMessage = "Reconnect to edit this note safely."
            return false
        }
        guard let cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(document.path),
              NativeNotesPathPolicy.isMarkdownPath(cleanPath) else {
            errorMessage = NativeNotesError.forbiddenPath(document.path).errorDescription
            return false
        }
        guard document.version.trimmingCharacters(in: .whitespacesAndNewlines).count >= 8 else {
            errorMessage = "Reload this note before editing (missing version)."
            return false
        }

        stateGeneration &+= 1
        vaultID = document.vaultID
        vaultName = document.vaultName
        hostID = document.hostID
        notePath = cleanPath
        baseVersion = document.version
        originalContent = document.content
        draftText = document.content
        isEditing = true
        isSaving = false
        isReloadingConflict = false
        parkedConflict = nil
        statusMessage = nil
        errorMessage = nil
        return true
    }

    // MARK: - Optimistic Concurrency Save (`baseVersion` + Explicit 409 Conflict Parking)

    @discardableResult
    public func save(profile: ServerProfile?) async -> NativeNoteSaveOutcome {
        guard AppLockPolicy.allowsNoteEditorMutation(isLocked: isLocked),
              isAuthenticated else {
            clearAll()
            return .failed("Unlock PocketAgent before saving edits.")
        }
        guard parkedConflict == nil else {
            return .failed("Resolve the version conflict before saving.")
        }
        guard let profile,
              let vaultID,
              let notePath else {
            return .failed("No note is open for editing.")
        }
        guard let cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(notePath),
              NativeNotesPathPolicy.isMarkdownPath(cleanPath) else {
            let outcome = NativeNoteSaveOutcome.forbiddenPath(notePath)
            errorMessage = NativeNotesError.forbiddenPath(notePath).errorDescription
            return outcome
        }
        guard !isSaving else {
            return .failed("Save already in progress.")
        }
        cancelPendingAutosave()

        return await performSave(
            profile: profile,
            vaultID: vaultID,
            path: cleanPath,
            content: draftText,
            expectedVersion: baseVersion
        )
    }

    /// Discards local unsaved edits (or reloads authoritative server copy) when a 409 conflict is parked.
    @discardableResult
    public func resolveConflictReloadServer(profile: ServerProfile?) async -> NativeNoteDocument? {
        guard AppLockPolicy.allowsNoteEditorMutation(isLocked: isLocked),
              let profile,
              let vaultID,
              let notePath else {
            return nil
        }

        let startGen = stateGeneration
        isReloadingConflict = true
        errorMessage = nil
        defer { isReloadingConflict = false }

        do {
            let latest = try await service.fetchLatestNote(
                profile: profile,
                vaultID: vaultID,
                vaultName: vaultName,
                path: notePath,
                hostID: hostID
            )
            guard !isLocked, stateGeneration == startGen else { return nil }
            baseVersion = latest.version
            originalContent = latest.content
            draftText = latest.content
            parkedConflict = nil
            statusMessage = "Reloaded latest version from server."
            return latest
        } catch let err as NativeNotesError where err == .unauthorized {
            guard !isLocked, stateGeneration == startGen else { return nil }
            clearAll()
            isAuthenticated = false
            onUnauthorized?()
            return nil
        } catch {
            guard !isLocked, stateGeneration == startGen else { return nil }
            errorMessage = error.localizedDescription
            return nil
        }
    }

    /// Explicitly confirms keeping the user's draft and re-saving against the latest
    /// server `baseVersion` after inspecting a parked HTTP 409 conflict.
    @discardableResult
    public func resolveConflictKeepMine(
        profile: ServerProfile?,
        explicitConfirmation: Bool
    ) async -> NativeNoteSaveOutcome {
        guard explicitConfirmation else {
            return .failed("Explicit confirmation is required before overwriting a conflicted note.")
        }
        guard AppLockPolicy.allowsNoteEditorMutation(isLocked: isLocked),
              isAuthenticated else {
            clearAll()
            return .failed("Unlock PocketAgent before saving edits.")
        }
        guard let profile,
              let vaultID,
              let notePath,
              let conflict = parkedConflict else {
            return .failed("No active version conflict to resolve.")
        }
        guard !isSaving else {
            return .failed("Save already in progress.")
        }

        let startGen = stateGeneration
        var refreshedVersion = conflict.resolvedServerVersion
        if refreshedVersion == nil {
            if let latest = try? await service.fetchLatestNote(
                profile: profile,
                vaultID: vaultID,
                vaultName: vaultName,
                path: notePath,
                hostID: hostID
            ) {
                guard !isLocked, stateGeneration == startGen else {
                    return .failed("Cancelled while locked.")
                }
                refreshedVersion = latest.version
            }
        }
        guard let targetVersion = refreshedVersion else {
            errorMessage = "Could not load latest server version to complete save."
            return .failed("Missing latest server version.")
        }

        return await performSave(
            profile: profile,
            vaultID: vaultID,
            path: notePath,
            content: draftText,
            expectedVersion: targetVersion
        )
    }

    private func performSave(
        profile: ServerProfile,
        vaultID: String,
        path: String,
        content: String,
        expectedVersion: String
    ) async -> NativeNoteSaveOutcome {
        let startGen = stateGeneration
        isSaving = true
        errorMessage = nil
        statusMessage = nil
        defer {
            if stateGeneration == startGen {
                isSaving = false
            }
        }

        let outcome = await service.saveNote(
            profile: profile,
            vaultID: vaultID,
            path: path,
            content: content,
            baseVersion: expectedVersion,
            hostID: hostID
        )
        guard !isLocked, stateGeneration == startGen else {
            return .failed("Save discarded due to lock or server switch.")
        }

        switch outcome {
        case .saved(let snapshot):
            baseVersion = snapshot.version
            // Record strictly the exact text sent in the PUT so keystrokes typed
            // while the request was in flight keep `isDirty == true`.
            originalContent = snapshot.content
            parkedConflict = nil
            statusMessage = draftText == snapshot.content
                ? "Saved."
                : "Saved earlier snapshot — newer edits not yet saved."

        case .versionConflict(var conflict):
            parkedConflict = conflict
            errorMessage = nil
            // Best-effort fetch latest server copy so user can compare before deciding.
            if let latest = try? await service.fetchLatestNote(
                profile: profile,
                vaultID: vaultID,
                vaultName: vaultName,
                path: path,
                hostID: hostID
            ), !isLocked, stateGeneration == startGen {
                conflict.serverContent = latest.content
                conflict.serverVersion = latest.version
                parkedConflict = conflict
            }

        case .unauthorized:
            clearAll()
            isAuthenticated = false
            onUnauthorized?()

        case .forbiddenPath(let badPath):
            errorMessage = NativeNotesError.forbiddenPath(badPath).errorDescription

        case .offline(let msg):
            errorMessage = "Offline — edits kept in memory. \(msg)"

        case .failed(let msg):
            errorMessage = msg
        }

        return outcome
    }
}
