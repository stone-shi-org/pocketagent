import Foundation

// MARK: - macOS Native Notes Presentation Requests & Layout (PA-422)

/// Request identifying a Notes vault and optional note path to open in the native
/// macOS Notes Browser (`MacNotesBrowserView`) — either inside `MacNativeHomeView`
/// when Fast-Path is enabled or inside a full-size sheet when Fast-Path is off.
public struct MacNotesOpenRequest: Identifiable, Equatable, Hashable, Sendable {
    public let vaultID: String?
    public let hostID: String?
    public let vaultName: String?
    public let notePath: String?
    public let openTodayDailyNote: Bool

    public var id: String {
        "\(hostID ?? "local"):\(vaultID ?? "default"):\(notePath ?? ""):\(openTodayDailyNote ? "daily" : "note")"
    }

    public init(
        vaultID: String? = nil,
        hostID: String? = nil,
        vaultName: String? = nil,
        notePath: String? = nil,
        openTodayDailyNote: Bool = false
    ) {
        let trimmedVault = vaultID?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.vaultID = (trimmedVault?.isEmpty == false) ? trimmedVault : nil
        let trimmedHost = hostID?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.hostID = (trimmedHost?.isEmpty == false) ? trimmedHost : nil
        let trimmedName = vaultName?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.vaultName = (trimmedName?.isEmpty == false) ? trimmedName : nil
        let trimmedPath = notePath?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.notePath = (trimmedPath?.isEmpty == false) ? trimmedPath : nil
        self.openTodayDailyNote = openTodayDailyNote
    }
}

/// Layout mode for `MacNoteEditorView` (editor-only vs optional side-by-side live preview).
public enum MacNotesEditorLayoutMode: String, CaseIterable, Identifiable, Equatable, Hashable, Sendable {
    case editorOnly
    case sideBySidePreview

    public var id: String { rawValue }

    public var label: String {
        switch self {
        case .editorOnly: return "Editor"
        case .sideBySidePreview: return "Split Preview"
        }
    }

    public var systemImage: String {
        switch self {
        case .editorOnly: return "rectangle"
        case .sideBySidePreview: return "rectangle.split.2x1"
        }
    }
}

/// Filter options for `MacNoteAnnotationsPanel` (strictly in-memory UI filter).
public enum MacAnnotationKindFilter: String, CaseIterable, Identifiable, Equatable, Hashable, Sendable {
    case all
    case highlight
    case remark
    case callout

    public var id: String { rawValue }

    public var label: String {
        switch self {
        case .all: return "All"
        case .highlight: return "Highlights"
        case .remark: return "Remarks"
        case .callout: return "Callouts"
        }
    }

    public func matches(_ annotation: NativeNoteAnnotation) -> Bool {
        switch self {
        case .all: return true
        case .highlight: return annotation.kind == .highlight
        case .remark: return annotation.kind == .remark
        case .callout: return annotation.kind == .callout
        }
    }
}

/// Validated parsed Notes hash route (`#/notes/<vaultId>[/<path>][?...]`,
/// `#/h/<hostId>/notes/<vaultId>[/<path>][?...]`, or breakout equivalents).
public struct MacParsedNotesRoute: Equatable, Hashable, Sendable {
    public let vaultID: String
    public let hostID: String?
    public let notePath: String?
    public let isDailyNoteQuery: Bool
    public let isBreakout: Bool

    public init(
        vaultID: String,
        hostID: String? = nil,
        notePath: String? = nil,
        isDailyNoteQuery: Bool = false,
        isBreakout: Bool = false
    ) {
        self.vaultID = vaultID
        self.hostID = hostID
        self.notePath = notePath
        self.isDailyNoteQuery = isDailyNoteQuery
        self.isBreakout = isBreakout
    }

    /// True when the route targets a standard Notes vault, Markdown note, or `?date=today`
    /// daily note (`PA-458`) that can be opened directly inside `MacNotesBrowserView`
    /// (instead of requiring WebView for breakouts, `.ink`, `.excalidraw`, `.canvas`,
    /// `.pdf`, or images).
    public var canOpenNatively: Bool {
        guard !isBreakout else { return false }
        if isDailyNoteQuery { return true }
        if let notePath {
            return !NativeNotesPathPolicy.prefersFullWebEditor(notePath)
        }
        return true
    }
}

// MARK: - Pure macOS M2A Notes Routing, Draft Guard & Safety Helpers

/// Foundation-only pure helpers driving `MacNotesBrowserView`, `MacNoteReaderView`,
/// `MacNoteEditorView`, and `MacNoteAnnotationsPanel` (`PA-422`).
///
/// Security & privacy invariants:
/// - Refuses `.obsidian/`, `.git/`, `.worktrees/`, `.annotations/`, `.pocketagent-notes/`,
///   and `..` traversal segments in routes and quick-edit checks.
/// - Never enables or writes to `OfflineNotesCache` (read-only fallback only when
///   M2B's opt-in cache is already enabled).
/// - Never silently discards dirty drafts across vault or Hub-host switches.
/// - Never auto-sends **Ask Vault AI** prompts.
public enum MacNotesPolicy {
    /// Maximum UTF-16 length for live regex syntax tinting in `MacMarkdownNSTextView`.
    /// Larger notes stay editable with base monospace styling to preserve responsiveness.
    public static let maxSyntaxHighlightUTF16Length = 200_000

    /// Parses a PocketAgent hash route pointing at a Notes vault or document, validating
    /// `vaultID`, optional `hostID`, and optional `notePath` (rejecting `.obsidian/` and
    /// path traversal segments).
    public static func parseNotesHashRoute(_ raw: String) -> MacParsedNotesRoute? {
        guard let normalized = DeepLinkRouter.normalizeHashRoute(raw) else { return nil }
        let isBreakout = DeepLinkRouter.isBreakoutHash(normalized)

        let parts = normalized.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false)
        var pathPart = String(parts[0])
        let queryPart = parts.count > 1 ? String(parts[1]) : ""

        let isDailyQuery = queryPart
            .split(separator: "&")
            .contains { pair in
                let kv = pair.split(separator: "=", maxSplits: 1)
                return kv.count == 2 && kv[0].lowercased() == "date" && !kv[1].isEmpty
            }

        var hostID: String?
        if pathPart.hasPrefix("#/h/") {
            let after = pathPart.dropFirst(4)
            guard let slash = after.firstIndex(of: "/") else { return nil }
            let rawHost = String(after[..<slash])
            let decodedHost = rawHost.removingPercentEncoding ?? rawHost
            guard NativeChromeValidator.isValidOpaqueID(decodedHost) else { return nil }
            hostID = decodedHost
            pathPart = "#\(after[slash...])"
        }

        let remainder: String
        if pathPart.hasPrefix("#/notes/") {
            remainder = String(pathPart.dropFirst("#/notes/".count))
        } else if pathPart.hasPrefix("#/breakout/notes/") {
            remainder = String(pathPart.dropFirst("#/breakout/notes/".count))
        } else if pathPart.hasPrefix("#/breakout/ink/") {
            remainder = String(pathPart.dropFirst("#/breakout/ink/".count))
        } else {
            return nil
        }

        let rawSegments = remainder.split(separator: "/", omittingEmptySubsequences: true)
        guard let rawVaultSeg = rawSegments.first else { return nil }
        let rawVaultStr = String(rawVaultSeg)
        let vaultID = (rawVaultStr.removingPercentEncoding ?? rawVaultStr)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard OfflineNoteRequestValidator.isValidOpaqueID(vaultID) else { return nil }

        let notePath: String?
        if rawSegments.count > 1 {
            let decodedSegments = rawSegments.dropFirst().map { seg -> String in
                let s = String(seg)
                return s.removingPercentEncoding ?? s
            }
            let joined = decodedSegments.joined(separator: "/")
            guard let cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(joined) else {
                return nil
            }
            notePath = cleanPath
        } else {
            notePath = nil
        }

        return MacParsedNotesRoute(
            vaultID: vaultID,
            hostID: hostID,
            notePath: notePath,
            isDailyNoteQuery: isDailyQuery,
            isBreakout: isBreakout
        )
    }

    /// Builds the canonical web hash route for handing off a vault or specific note
    /// into the pre-warmed `WKWebView` (or a new macOS window).
    public static func resolveHandoffWebRoute(
        vaultID: String,
        hostID: String?,
        notePath: String?
    ) -> String {
        if let notePath, !notePath.isEmpty,
           let cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(notePath) {
            return AttentionInboxRequestBuilder.buildNoteHashRoute(
                vaultID: vaultID,
                notePath: cleanPath,
                hostID: hostID
            )
        }
        return FastPathRouteBuilder.notesVaultHash(vaultID: vaultID, hostID: hostID)
    }

    /// Builds the canonical Ink breakout hash route (`#/breakout/ink/<vaultId>` or
    /// `#/h/<hostId>/breakout/ink/<vaultId>`).
    public static func resolveInkBreakoutHashRoute(
        vaultID: String,
        hostID: String?
    ) -> String {
        let encVault = AttentionInboxRequestBuilder.encodeSegment(vaultID)
        if let hostID = hostID?.trimmingCharacters(in: .whitespacesAndNewlines),
           !hostID.isEmpty,
           NativeChromeValidator.isValidOpaqueID(hostID) {
            return "#/h/\(AttentionInboxRequestBuilder.encodeSegment(hostID))/breakout/ink/\(encVault)"
        }
        return "#/breakout/ink/\(encVault)"
    }

    /// Human-readable 1-click handoff button label matching the open note's file type.
    public static func handoffLabel(for path: String?) -> String {
        guard let path else { return "Full Web / Ink" }
        let lower = path.lowercased()
        if lower.hasSuffix(".ink") { return "Open in Ink" }
        if lower.hasSuffix(".excalidraw") || lower.hasSuffix(".excalidraw.md") {
            return "Open in Excalidraw"
        }
        if lower.hasSuffix(".canvas") { return "Open Canvas" }
        if lower.hasSuffix(".pdf") { return "Open PDF" }
        return "Full Web / Ink"
    }

    /// True when a note may enter native Quick Edit mode.
    /// Enforces App Lock, authentication, online copy (not offline fallback), strict
    /// `.obsidian/` / system-directory exclusion, Markdown-only extension, and a valid
    /// `baseVersion` (>= 8 chars) so saves never silently overwrite stale edits.
    public static func canOpenQuickEdit(
        document: NativeNoteDocument?,
        isLocked: Bool,
        isAuthenticated: Bool
    ) -> Bool {
        guard AppLockPolicy.allowsNoteEditorPresentation(isLocked: isLocked),
              isAuthenticated,
              let document,
              !document.isOfflineFallback else {
            return false
        }
        guard quickEditorValidationError(for: document.path) == nil else {
            return false
        }
        return document.version.trimmingCharacters(in: .whitespacesAndNewlines).count >= 8
    }

    /// Returns a clear rejection reason when `path` is disallowed for native Quick Edit
    /// (`.obsidian/`, `.git/`, traversal, or non-Markdown files like `.ink`/`.pdf`).
    public static func quickEditorValidationError(for path: String) -> String? {
        guard let clean = NativeNotesPathPolicy.normalizeSafeVaultPath(path) else {
            return NativeNotesError.forbiddenPath(path).errorDescription
        }
        guard NativeNotesPathPolicy.isMarkdownPath(clean) else {
            return "Only Markdown notes (.md, .markdown) can be edited natively. Open Full Web instead."
        }
        if NativeNotesPathPolicy.prefersFullWebEditor(clean) {
            return "This file uses the full web editor (\(handoffLabel(for: clean)))."
        }
        return nil
    }

    /// True when navigating to `(targetVaultID, targetHostID, targetPath)` would leave an
    /// active dirty draft or parked 409 conflict belonging to a different note.
    public static func shouldConfirmDirtySwitch(
        isEditing: Bool,
        hasUnsavedChanges: Bool,
        activeVaultID: String?,
        activeHostID: String?,
        activePath: String?,
        targetVaultID: String,
        targetHostID: String?,
        targetPath: String
    ) -> Bool {
        guard isEditing, hasUnsavedChanges else { return false }
        let normalizedTarget = NativeNotesPathPolicy.normalizeSafeVaultPath(targetPath) ?? targetPath
        return !(activeVaultID == targetVaultID
            && activeHostID == targetHostID
            && activePath == normalizedTarget)
    }

    /// Returns the vault list for the macOS sidebar, falling back to distinct vaults
    /// synthesized from `OfflineNotesCache` strictly when the opt-in cache is enabled
    /// and the app is unlocked (read-only fallback; never enables caching).
    public static func effectiveVaults(
        onlineVaults: [FleetVaultItem],
        offlineNotes: [OfflineCachedNote],
        isOfflineCacheEnabled: Bool,
        isLocked: Bool,
        searchQuery: String
    ) -> [FleetVaultItem] {
        guard !isLocked else { return [] }
        if !onlineVaults.isEmpty {
            return onlineVaults
        }
        guard isOfflineCacheEnabled else { return [] }
        let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        var seen: Set<String> = []
        var vaults: [FleetVaultItem] = []
        for note in offlineNotes {
            let key = "\(note.hostId ?? "local"):\(note.vaultId)"
            guard seen.insert(key).inserted else { continue }
            let name = (note.vaultName?.isEmpty == false) ? note.vaultName! : note.vaultId
            if !q.isEmpty && !name.lowercased().contains(q) { continue }
            vaults.append(FleetVaultItem(
                vaultID: note.vaultId,
                name: name,
                hostID: note.hostId,
                pinned: false
            ))
        }
        return vaults.sorted { lhs, rhs in
            let cmp = lhs.name.localizedCaseInsensitiveCompare(rhs.name)
            if cmp != .orderedSame { return cmp == .orderedAscending }
            return lhs.id < rhs.id
        }
    }

    /// Resolves a default vault when the user invokes **Open Notes** (`⌘⇧B`) without a
    /// specific vault ID, checking live fleet vaults, then cached Quick Capture vault
    /// hints, then `OfflineNotesCache` (strictly when enabled).
    public static func resolveDefaultVault(
        onlineVaults: [FleetVaultItem],
        offlineNotes: [OfflineCachedNote],
        isOfflineCacheEnabled: Bool,
        hints: SharedCaptureHints?,
        selectedHostID: String?,
        isHub: Bool,
        isLocked: Bool
    ) -> FleetVaultItem? {
        guard !isLocked else { return nil }
        let targetHost = isHub ? selectedHostID : nil

        if let hintedVaultID = hints?.lastVaultID,
           let matchedOnline = onlineVaults.first(where: { $0.vaultID == hintedVaultID && $0.hostID == targetHost }) {
            return matchedOnline
        }
        if let firstOnHost = onlineVaults.first(where: { $0.hostID == targetHost }) {
            return firstOnHost
        }
        if let firstOnline = onlineVaults.first {
            return firstOnline
        }

        if let hints {
            let hostKey = targetHost ?? SharedCaptureHints.defaultHostKey
            let hostVaults = hints.vaultsByHost[hostKey] ?? []
            if let lastID = hints.lastVaultID,
               let match = hostVaults.first(where: { $0.id == lastID }) {
                return FleetVaultItem(vaultID: match.id, name: match.name, hostID: targetHost)
            }
            if let firstHint = hostVaults.first {
                return FleetVaultItem(vaultID: firstHint.id, name: firstHint.name, hostID: targetHost)
            }
        }

        return effectiveVaults(
            onlineVaults: [],
            offlineNotes: offlineNotes,
            isOfflineCacheEnabled: isOfflineCacheEnabled,
            isLocked: false,
            searchQuery: ""
        ).first
    }

    /// Selects the preferred Pocket Agent chat for 1-click **Ask Vault AI** pre-fill
    /// (never auto-sends). Prefers a chat attached to the same `(hostID, vaultID)`,
    /// then any chat on `hostID`, then the first available chat.
    public static func resolveAskVaultAITarget(
        vaultID: String,
        hostID: String?,
        plannerChats: [FleetPlannerChatItem],
        isLocked: Bool
    ) -> FleetPlannerChatItem? {
        guard !isLocked,
              AppLockPolicy.allowsAnnotationsPresentation(isLocked: isLocked),
              AppLockPolicy.allowsFastPathPresentation(isLocked: isLocked) else {
            return nil
        }
        return plannerChats.first(where: { $0.hostID == hostID && $0.workspaceID == vaultID })
            ?? plannerChats.first(where: { $0.hostID == hostID })
            ?? plannerChats.first
    }

    /// Extracts short candidate anchor passages from a Markdown note for quick-pick chips
    /// inside `MacNoteAnnotationsPanel`'s composer, skipping YAML frontmatter and code fences.
    public static func extractAnchorPassages(from markdown: String, limit: Int = 8) -> [String] {
        guard limit > 0 else { return [] }
        let normalized = markdown
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        let lines = normalized.components(separatedBy: "\n")
        var results: [String] = []
        var seen: Set<String> = []
        var inFrontmatter = false
        var inCodeFence = false

        for (idx, raw) in lines.enumerated() {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            if idx == 0 && trimmed == "---" {
                inFrontmatter = true
                continue
            }
            if inFrontmatter {
                if trimmed == "---" || trimmed == "..." { inFrontmatter = false }
                continue
            }
            if trimmed.hasPrefix("```") || trimmed.hasPrefix("~~~") {
                inCodeFence.toggle()
                continue
            }
            if inCodeFence || trimmed.isEmpty || trimmed == "---" || trimmed == "***" {
                continue
            }
            let cleaned = trimmed
                .replacingOccurrences(of: "^#+\\s*", with: "", options: .regularExpression)
                .replacingOccurrences(of: "^>\\s*(\\[![^\\]]+\\][+-]?\\s*)?", with: "", options: .regularExpression)
                .replacingOccurrences(of: "^[-*+]\\s+(\\[[ xX]\\]\\s+)?", with: "", options: .regularExpression)
                .trimmingCharacters(in: .whitespacesAndNewlines)
            guard cleaned.count >= 6 else { continue }
            let snippet = String(cleaned.prefix(120))
            if seen.insert(snippet).inserted {
                results.append(snippet)
                if results.count >= limit { break }
            }
        }
        return results
    }

    /// True when a committed Quick Capture event should trigger a refresh of the
    /// currently visible Notes vault (strictly matching profile, host, vault, and note destination).
    public static func shouldRefreshAfterQuickCapture(
        committedProfileID: UUID,
        committedHostID: String?,
        committedVaultID: String?,
        destination: CaptureDestination,
        activeProfileID: UUID?,
        activeVault: NativeNoteVault?,
        isLocked: Bool
    ) -> Bool {
        guard !isLocked,
              destination.requiresVault,
              let activeProfileID,
              activeProfileID == committedProfileID,
              let activeVault,
              let committedVaultID,
              activeVault.vaultID == committedVaultID,
              activeVault.hostID == committedHostID else {
            return false
        }
        return true
    }

    /// Formats a compact line & word count for the quick-editor status strip.
    public static func formatLineAndWordCount(_ text: String) -> String {
        guard !text.isEmpty else { return "0 lines · 0 words" }
        let lineCount = text.components(separatedBy: .newlines).count
        let wordCount = text.split { $0.isWhitespace || $0.isNewline }.count
        let lineLabel = lineCount == 1 ? "line" : "lines"
        let wordLabel = wordCount == 1 ? "word" : "words"
        return "\(lineCount) \(lineLabel) · \(wordCount) \(wordLabel)"
    }

    // MARK: - M2B Knowledge Studio Flashcards, Offline Reader, Import Triage & Doc Workspaces (PA-423)

    /// Builds a `MacFlashcardStudyRequest` from an Attention Inbox due-review row.
    public static func flashcardRequest(from dueReview: AttentionDueReviewItem) -> MacFlashcardStudyRequest {
        MacFlashcardStudyRequest(
            vaultID: dueReview.vaultID,
            vaultName: dueReview.vaultName,
            hostID: dueReview.hostID,
            focusPath: dueReview.path
        )
    }

    /// Builds a `MacFlashcardStudyRequest` from a cached offline note.
    public static func flashcardRequest(from note: OfflineCachedNote) -> MacFlashcardStudyRequest {
        MacFlashcardStudyRequest(
            vaultID: note.vaultId,
            vaultName: (note.vaultName?.isEmpty == false) ? note.vaultName! : "Offline Study",
            hostID: note.hostId,
            focusPath: note.path
        )
    }
}

// MARK: - macOS M2B Requests & Policies (PA-423)

/// Launch request for `MacFlashcardStudyView` from Notes, Attention Inbox (Due Reviews),
/// Offline Reader, or macOS menu commands.
public struct MacFlashcardStudyRequest: Identifiable, Equatable, Hashable, Sendable {
    public let vaultID: String?
    public let vaultName: String
    public let hostID: String?
    public let focusPath: String?

    public var id: String {
        "\(hostID ?? "local"):\(vaultID ?? "all"):\(focusPath ?? "")"
    }

    public init(
        vaultID: String? = nil,
        vaultName: String = "Knowledge Studio",
        hostID: String? = nil,
        focusPath: String? = nil
    ) {
        let trimmedVault = vaultID?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.vaultID = (trimmedVault?.isEmpty == false) ? trimmedVault : nil
        let trimmedName = vaultName.trimmingCharacters(in: .whitespacesAndNewlines)
        self.vaultName = trimmedName.isEmpty ? "Knowledge Studio" : trimmedName
        let trimmedHost = hostID?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.hostID = (trimmedHost?.isEmpty == false) ? trimmedHost : nil
        let trimmedFocus = focusPath?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.focusPath = (trimmedFocus?.isEmpty == false) ? trimmedFocus : nil
    }
}

/// Launch request for `MacImportTriageView` from Notes, Attention Inbox, or menu commands.
public struct MacImportTriageRequest: Identifiable, Equatable, Hashable, Sendable {
    public let vaultID: String
    public let vaultName: String
    public let hostID: String?

    public var id: String {
        "\(hostID ?? "local"):\(vaultID)"
    }

    public init(vaultID: String, vaultName: String, hostID: String? = nil) {
        self.vaultID = vaultID.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedName = vaultName.trimmingCharacters(in: .whitespacesAndNewlines)
        self.vaultName = trimmedName.isEmpty ? self.vaultID : trimmedName
        let trimmedHost = hostID?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.hostID = (trimmedHost?.isEmpty == false) ? trimmedHost : nil
    }
}

/// Launch request for `MacDocWorkspacesView` (sheet when Fast-Path is off, or inline selection).
public struct MacDocWorkspaceOpenRequest: Identifiable, Equatable, Hashable, Sendable {
    public let workspaceID: String?
    public let workspaceName: String?
    public let hostID: String?

    public var id: String {
        "\(hostID ?? "local"):\(workspaceID ?? "picker")"
    }

    public init(workspaceID: String? = nil, workspaceName: String? = nil, hostID: String? = nil) {
        let trimmedID = workspaceID?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.workspaceID = (trimmedID?.isEmpty == false) ? trimmedID : nil
        let trimmedName = workspaceName?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.workspaceName = (trimmedName?.isEmpty == false) ? trimmedName : nil
        let trimmedHost = hostID?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.hostID = (trimmedHost?.isEmpty == false) ? trimmedHost : nil
    }
}

/// Keyboard command resolved by `MacFlashcardKeyboardRouter` inside `MacFlashcardStudyView`.
public enum MacFlashcardKeyboardAction: Equatable, Hashable, Sendable {
    case flip
    case rate(StudyCardRating)
}

/// Pure Foundation-only keyboard router for `MacFlashcardStudyView` (`Space` flip, `1`–`4` rate).
///
/// Enforces App Lock, conflict pause, `baseVersion` availability (`canRate`), flipped-card
/// gating for numeric ratings, and ignores modified key chords (`⌘`/`⌃`/`⌥`).
public enum MacFlashcardKeyboardRouter {
    public static func resolve(
        characters: String,
        hasPrimaryModifier: Bool,
        isLocked: Bool,
        hasActiveCard: Bool,
        isCardFlipped: Bool,
        canRateCurrentCard: Bool,
        isSubmitting: Bool,
        hasPendingConflict: Bool
    ) -> MacFlashcardKeyboardAction? {
        guard AppLockPolicy.allowsFlashcardStudyPresentation(isLocked: isLocked),
              !hasPrimaryModifier,
              hasActiveCard,
              !isSubmitting,
              !hasPendingConflict else {
            return nil
        }

        if characters == " " {
            return .flip
        }

        guard isCardFlipped, canRateCurrentCard else {
            return nil
        }

        switch characters {
        case "1": return .rate(.again)
        case "2": return .rate(.hard)
        case "3": return .rate(.good)
        case "4": return .rate(.easy)
        default: return nil
        }
    }
}

/// Pure Foundation-only helpers for macOS opt-in Offline Notes Cache & Reader (`PA-423`).
public enum MacOfflineCachePolicy {
    /// True when the Offline Reader may present cached notes (requires unlocked + opt-in enabled).
    public static func canPresentOfflineReader(isLocked: Bool, isCacheEnabled: Bool) -> Bool {
        AppLockPolicy.allowsNativeNotesPresentation(isLocked: isLocked) && isCacheEnabled
    }

    /// Validates whether a cached note can safely queue a mastery update from `MacOfflineReaderView`
    /// without violating `baseVersion` optimistic concurrency.
    public static func validatedBaseVersion(
        cachedVersion: String?,
        fallbackNoteVersion: String?
    ) -> String? {
        OfflineNoteRequestValidator.sanitizeVersion(cachedVersion)
            ?? OfflineNoteRequestValidator.sanitizeVersion(fallbackNoteVersion)
    }

    /// Formats a compact human-readable cache footprint summary for Preferences & Offline Reader.
    public static func formatUsageSummary(
        stats: OfflineNotesCacheStats,
        maxNotes: Int = OfflineNotesLimits.maxNotesPerServer,
        maxBytes: Int = OfflineNotesLimits.maxBytesPerServer
    ) -> String {
        let noteNoun = stats.noteCount == 1 ? "note" : "notes"
        let lessonSuffix = stats.lessonCount > 0
            ? " (\(stats.lessonCount) \(stats.lessonCount == 1 ? "lesson" : "lessons"))"
            : ""
        let used = formatBytes(stats.totalBytes)
        let cap = formatBytes(maxBytes)
        return "\(stats.noteCount)/\(maxNotes) \(noteNoun)\(lessonSuffix) · \(used) / \(cap)"
    }

    public static func formatBytes(_ bytes: Int) -> String {
        let clamped = max(0, bytes)
        if clamped < 1024 {
            return "\(clamped) B"
        }
        let kb = Double(clamped) / 1024.0
        if kb < 1024.0 {
            return String(format: "%.1f KB", kb)
        }
        let mb = kb / 1024.0
        return String(format: "%.1f MB", mb)
    }
}
