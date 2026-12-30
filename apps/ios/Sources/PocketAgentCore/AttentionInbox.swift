import Foundation

// MARK: - Attention & Triage Inbox Models (PA-357, Strictly In-Memory)

/// Optional section hint when opening the native Attention & Triage Inbox.
public enum AttentionInboxSection: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case approvals
    case ci
    case digest
}

/// Validated `openAttentionInbox` JS -> Swift bridge request.
public struct AttentionInboxOpenRequest: Codable, Equatable, Hashable, Sendable {
    public let section: AttentionInboxSection?

    public init(section: AttentionInboxSection? = nil) {
        self.section = section
    }
}

public enum AttentionInboxRequestValidator {
    public static let allowedTopLevelKeys: Set<String> = ["type", "section"]

    public static func decodeOpenRequest(from rawDict: [String: Any]) throws -> AttentionInboxOpenRequest {
        for key in rawDict.keys.sorted() where !allowedTopLevelKeys.contains(key) {
            throw BridgeMessageError.disallowedField(key)
        }
        if let rawSection = rawDict["section"], !(rawSection is NSNull) {
            guard let sectionStr = rawSection as? String,
                  let section = AttentionInboxSection(rawValue: sectionStr) else {
                throw BridgeMessageError.invalidField("section")
            }
            return AttentionInboxOpenRequest(section: section)
        }
        return AttentionInboxOpenRequest(section: nil)
    }
}

/// Native -> Web event dispatched on `pocketagent:attention-inbox-action` after a
/// native inbox triage action mutates server state so the open SPA refreshes.
/// Carries only closed kinds and opaque IDs (never secrets, commands, or note bodies).
public struct AttentionInboxWebEventPayload: Codable, Equatable, Hashable, Sendable {
    public enum Kind: String, Codable, Equatable, Hashable, Sendable {
        case approvalResolved = "approval-resolved"
        case ciFailureSent = "ci-failure-sent"
        case ciFailuresSeen = "ci-failures-seen"
        case digestToggled = "digest-toggled"
    }

    public let kind: Kind
    public let approvalId: String?
    public let watchId: String?
    public let hostId: String?
    public let vaultId: String?
    public let path: String?

    public init(
        kind: Kind,
        approvalId: String? = nil,
        watchId: String? = nil,
        hostId: String? = nil,
        vaultId: String? = nil,
        path: String? = nil
    ) {
        self.kind = kind
        self.approvalId = approvalId
        self.watchId = watchId
        self.hostId = hostId
        self.vaultId = vaultId
        self.path = path
    }
}

/// Explicit human approval decision submitted from the Attention & Triage Inbox.
public enum AttentionApprovalDecision: String, Codable, Equatable, Hashable, Sendable {
    case allow
    case deny
}

/// A live blocking tool approval across the active server or Hub fleet.
/// Kept strictly in memory (never written to disk or `UserDefaults`).
public struct AttentionApprovalItem: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let approvalID: String?
    public let sessionID: String
    public let hostID: String?
    public let hostLabel: String?
    public let agentKind: NativeApprovalAgentKind
    public let title: String
    public let route: String
    public let pendingCount: Int

    public init(
        approvalID: String?,
        sessionID: String,
        hostID: String? = nil,
        hostLabel: String? = nil,
        agentKind: NativeApprovalAgentKind,
        title: String,
        route: String,
        pendingCount: Int = 1
    ) {
        self.id = "\(hostID ?? "local"):\(agentKind.rawValue):\(sessionID):\(approvalID ?? "prompt")"
        self.approvalID = approvalID
        self.sessionID = sessionID
        self.hostID = hostID
        self.hostLabel = hostLabel
        self.agentKind = agentKind
        self.title = title
        self.route = route
        self.pendingCount = max(1, pendingCount)
    }

    /// True when a direct `approvalId` is available for swipe Allow / Deny.
    /// `AskUserQuestion` prompts have `approvalID == nil` and must be opened in-app.
    public var canSwipeDecide: Bool {
        approvalID != nil
    }

    public var decisionTarget: ApprovalDecisionTarget? {
        guard let approvalID else { return nil }
        switch agentKind {
        case .coding:
            return .session(sessionID: sessionID, approvalID: approvalID, hostID: hostID)
        case .pocket:
            return .planner(chatID: sessionID, approvalID: approvalID, hostID: hostID)
        }
    }
}

/// State of the one-tap "Send failure to agent" action on a failed CI build row.
public enum AttentionCISendState: Equatable, Hashable, Sendable {
    case idle
    case sending
    case sent(delivery: String, targetRoute: String)
    case failed(String)
}

/// A failed Bamboo or Forgejo agent CI build watch (PA-260..262).
public struct AttentionCIFailureItem: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let watchID: String
    public let hostID: String?
    public let hostLabel: String?
    public let repoName: String
    public let branch: String
    public let buildKey: String?
    public let chatTitle: String
    public let chatKind: String
    public let sessionID: String?
    public let conversationID: String?
    public let chatID: String?
    public let chatRoute: String
    public let finishedAtMs: Int64?
    public var sendState: AttentionCISendState

    public init(
        watchID: String,
        hostID: String? = nil,
        hostLabel: String? = nil,
        repoName: String,
        branch: String,
        buildKey: String? = nil,
        chatTitle: String,
        chatKind: String = "session",
        sessionID: String? = nil,
        conversationID: String? = nil,
        chatID: String? = nil,
        chatRoute: String,
        finishedAtMs: Int64? = nil,
        sendState: AttentionCISendState = .idle
    ) {
        self.id = "\(hostID ?? "local"):\(watchID)"
        self.watchID = watchID
        self.hostID = hostID
        self.hostLabel = hostLabel
        self.repoName = repoName
        self.branch = branch
        self.buildKey = buildKey
        self.chatTitle = chatTitle
        self.chatKind = chatKind
        self.sessionID = sessionID
        self.conversationID = conversationID
        self.chatID = chatID
        self.chatRoute = chatRoute
        self.finishedAtMs = finishedAtMs
        self.sendState = sendState
    }
}

/// A due Knowledge Studio Learning Path review lesson.
public struct AttentionDueReviewItem: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let vaultID: String
    public let vaultName: String
    public let hostID: String?
    public let path: String
    public let title: String
    public let trackTitle: String
    public let mastery: Int
    public let overdueDays: Int
    public let nextReview: String?
    public let route: String

    public init(
        vaultID: String,
        vaultName: String,
        hostID: String? = nil,
        path: String,
        title: String,
        trackTitle: String,
        mastery: Int,
        overdueDays: Int,
        nextReview: String? = nil,
        route: String
    ) {
        self.id = "\(hostID ?? "local"):\(vaultID):\(path)"
        self.vaultID = vaultID
        self.vaultName = vaultName
        self.hostID = hostID
        self.path = path
        self.title = title
        self.trackTitle = trackTitle
        self.mastery = max(0, min(4, mastery))
        self.overdueDays = max(0, overdueDays)
        self.nextReview = nextReview
        self.route = route
    }
}

/// One triage checkbox parsed from a Knowledge Studio `inbox/digest-*.md` note.
public struct AttentionDigestCheckboxItem: Identifiable, Equatable, Hashable, Sendable {
    public var id: Int { line }
    /// Exact 1-based line number inside the Markdown digest file (for `POST /tasks/toggle`).
    public let line: Int
    public var checked: Bool
    public let label: String
    public let section: String?
    public let url: String?

    public init(
        line: Int,
        checked: Bool,
        label: String,
        section: String? = nil,
        url: String? = nil
    ) {
        self.line = line
        self.checked = checked
        self.label = label
        self.section = section
        self.url = url
    }
}

/// Latest Knowledge Studio `inbox/digest-*.md` file loaded strictly in memory.
public struct AttentionDigestDocument: Equatable, Hashable, Sendable {
    public let vaultID: String
    public let vaultName: String
    public let hostID: String?
    public let path: String
    public var version: String
    public let route: String
    public var items: [AttentionDigestCheckboxItem]

    public init(
        vaultID: String,
        vaultName: String,
        hostID: String? = nil,
        path: String,
        version: String,
        route: String,
        items: [AttentionDigestCheckboxItem]
    ) {
        self.vaultID = vaultID
        self.vaultName = vaultName
        self.hostID = hostID
        self.path = path
        self.version = version
        self.route = route
        self.items = items
    }

    public var checkedCount: Int {
        items.filter(\.checked).count
    }

    public var uncheckedCount: Int {
        items.filter { !$0.checked }.count
    }
}

/// A pending `browser_help_request` surfaced inside `AttentionInboxView` (PA-400)
/// so the user can jump straight into `NativeBrowserView` (or Full Web View).
public struct AttentionBrowserHelpItem: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let browserID: String
    public let helpID: String?
    public let chatID: String?
    public let chatTitle: String
    public let reason: String
    public let label: String
    public let hostID: String?
    public let hostLabel: String?
    public let pendingCount: Int
    public let route: String

    public init(
        browserID: String,
        helpID: String? = nil,
        chatID: String? = nil,
        chatTitle: String,
        reason: String,
        label: String,
        hostID: String? = nil,
        hostLabel: String? = nil,
        pendingCount: Int = 1
    ) {
        self.id = "\(hostID ?? "local"):\(browserID):\(helpID ?? "pending")"
        self.browserID = browserID
        self.helpID = helpID
        self.chatID = chatID
        self.chatTitle = chatTitle
        self.reason = reason
        self.label = label
        self.hostID = hostID
        self.hostLabel = hostLabel
        self.pendingCount = max(1, pendingCount)
        self.route = FastPathRouteBuilder.browserHash(browserID: browserID, hostID: hostID)
    }

    public var openRequest: NativeBrowserOpenRequest {
        NativeBrowserOpenRequest(
            browserID: browserID,
            hostID: hostID,
            hostLabel: hostLabel,
            label: label,
            initialHelpID: helpID,
            initialHelpReason: reason,
            initialChatID: chatID,
            initialChatTitle: chatTitle
        )
    }
}

/// Aggregated strictly in-memory snapshot returned by `AttentionInboxClient`.
public struct AttentionInboxSnapshot: Equatable, Sendable {
    public let approvals: [AttentionApprovalItem]
    public let browserHelps: [AttentionBrowserHelpItem]
    public let ciFailures: [AttentionCIFailureItem]
    public let dueReviews: [AttentionDueReviewItem]
    public let digest: AttentionDigestDocument?
    public let partialErrors: [String]

    public init(
        approvals: [AttentionApprovalItem] = [],
        browserHelps: [AttentionBrowserHelpItem] = [],
        ciFailures: [AttentionCIFailureItem] = [],
        dueReviews: [AttentionDueReviewItem] = [],
        digest: AttentionDigestDocument? = nil,
        partialErrors: [String] = []
    ) {
        self.approvals = approvals
        self.browserHelps = browserHelps
        self.ciFailures = ciFailures
        self.dueReviews = dueReviews
        self.digest = digest
        self.partialErrors = partialErrors
    }
}

// MARK: - Action Outcomes

public enum AttentionApprovalActionOutcome: Equatable, Sendable {
    case resolved(approvalID: String, decision: AttentionApprovalDecision)
    case alreadyResolved(approvalID: String)
    case requiresInApp(route: String)
    case deniedWhileLocked
    case requiresExplicitUserAction
    case notPending
    case staleGeneration
    case needsReauth
    case failed(String)
}

public enum AttentionCISendOutcome: Equatable, Sendable {
    case sent(watchID: String, delivery: String, targetRoute: String)
    case deniedWhileLocked
    case notFound
    case staleGeneration
    case needsReauth
    case failed(String)
}

public enum AttentionCIMarkSeenOutcome: Equatable, Sendable {
    case marked(markedCount: Int)
    case deniedWhileLocked
    case staleGeneration
    case needsReauth
    case failed(String)
}

public enum AttentionDigestToggleOutcome: Equatable, Sendable {
    case toggled(line: Int, checked: Bool, newVersion: String)
    case conflictReloaded
    case deniedWhileLocked
    case noActiveDigest
    case staleGeneration
    case needsReauth
    case failed(String)
}

// MARK: - Knowledge Studio Digest Markdown Parser

public struct AttentionVaultTreeEntry: Codable, Equatable, Sendable {
    public let path: String
    public let name: String
    public let isDir: Bool
    public let mtimeMs: Double

    public init(path: String, name: String, isDir: Bool, mtimeMs: Double) {
        self.path = path
        self.name = name
        self.isDir = isDir
        self.mtimeMs = mtimeMs
    }
}

/// Mirrors `findDigestEntries` and `parseDigestChecklistItems` in
/// `apps/web/src/notes/knowledge-helpers.ts` so exact 1-based line numbers
/// toggle cleanly via `POST /api/notes/vaults/:id/tasks/toggle`.
public enum AttentionDigestParser {
    public static func findLatestDigestPath(
        in entries: [AttentionVaultTreeEntry],
        inboxFolder: String = "inbox"
    ) -> String? {
        let cleanInbox = inboxFolder.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let prefix = cleanInbox.isEmpty ? "" : "\(cleanInbox)/"

        let matching = entries.filter { entry in
            guard !entry.isDir else { return false }
            if !prefix.isEmpty && !entry.path.hasPrefix(prefix) {
                return false
            }
            let basename = String(entry.path.dropFirst(prefix.count))
            guard !basename.contains("/") else { return false }
            let lower = basename.lowercased()
            return lower.hasPrefix("digest-") && lower.hasSuffix(".md")
        }

        let sorted = matching.sorted { a, b in
            if a.name != b.name {
                return a.name > b.name
            }
            return a.mtimeMs > b.mtimeMs
        }
        return sorted.first?.path
    }

    public static func parseChecklistItems(from markdown: String) -> [AttentionDigestCheckboxItem] {
        let normalized = markdown.replacingOccurrences(of: "\r\n", with: "\n")
        let lines = normalized.components(separatedBy: "\n")
        var items: [AttentionDigestCheckboxItem] = []

        var inFrontmatter = lines.first?.trimmingCharacters(in: .whitespaces) == "---"
        var inFence = false
        var currentSection: String?

        for (index, rawLine) in lines.enumerated() {
            let trimmed = rawLine.trimmingCharacters(in: .whitespaces)
            if inFrontmatter {
                if index > 0 && (trimmed == "---" || trimmed == "...") {
                    inFrontmatter = false
                }
                continue
            }
            if trimmed.hasPrefix("```") || trimmed.hasPrefix("~~~") {
                inFence.toggle()
                continue
            }
            if inFence { continue }

            if let heading = parseHeading(trimmed) {
                currentSection = heading
                continue
            }

            if let parsed = parseCheckboxLine(rawLine, lineNumber: index + 1, section: currentSection) {
                items.append(parsed)
            }
        }
        return items
    }

    private static func parseHeading(_ trimmed: String) -> String? {
        var hashes = 0
        for ch in trimmed {
            if ch == "#" {
                hashes += 1
            } else {
                break
            }
        }
        guard (1...6).contains(hashes) else { return nil }
        let remainder = trimmed.dropFirst(hashes)
        guard remainder.first == " " || remainder.first == "\t" else { return nil }
        let title = remainder.trimmingCharacters(in: .whitespaces)
        return title.isEmpty ? nil : title
    }

    private static func parseCheckboxLine(
        _ rawLine: String,
        lineNumber: Int,
        section: String?
    ) -> AttentionDigestCheckboxItem? {
        var cursor = rawLine.startIndex
        while cursor < rawLine.endIndex, rawLine[cursor] == " " || rawLine[cursor] == "\t" {
            cursor = rawLine.index(after: cursor)
        }
        guard cursor < rawLine.endIndex else { return nil }

        // Match bullet (`-`, `*`, `+`) or ordered list (`1.`, `2)`).
        let ch = rawLine[cursor]
        if ch == "-" || ch == "*" || ch == "+" {
            cursor = rawLine.index(after: cursor)
        } else if ch.isNumber {
            while cursor < rawLine.endIndex, rawLine[cursor].isNumber {
                cursor = rawLine.index(after: cursor)
            }
            guard cursor < rawLine.endIndex, rawLine[cursor] == "." || rawLine[cursor] == ")" else {
                return nil
            }
            cursor = rawLine.index(after: cursor)
        } else {
            return nil
        }

        // Require at least one space after list marker.
        var sawSpace = false
        while cursor < rawLine.endIndex, rawLine[cursor] == " " || rawLine[cursor] == "\t" {
            sawSpace = true
            cursor = rawLine.index(after: cursor)
        }
        guard sawSpace, cursor < rawLine.endIndex, rawLine[cursor] == "[" else { return nil }
        cursor = rawLine.index(after: cursor)
        guard cursor < rawLine.endIndex else { return nil }

        let statusChar: Character
        if rawLine[cursor] == "]" {
            statusChar = " "
        } else {
            statusChar = rawLine[cursor]
            cursor = rawLine.index(after: cursor)
            guard cursor < rawLine.endIndex, rawLine[cursor] == "]" else { return nil }
        }
        cursor = rawLine.index(after: cursor)

        // Require at least one space after `]`.
        var sawPostSpace = false
        while cursor < rawLine.endIndex, rawLine[cursor] == " " || rawLine[cursor] == "\t" {
            sawPostSpace = true
            cursor = rawLine.index(after: cursor)
        }
        guard sawPostSpace else { return nil }

        let text = String(rawLine[cursor...]).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return nil }

        let checked = statusChar == "x" || statusChar == "X"
        let (label, url) = extractMarkdownLink(from: text)

        return AttentionDigestCheckboxItem(
            line: lineNumber,
            checked: checked,
            label: sanitizeDisplayText(label, maxCodePoints: 160),
            section: section.map { sanitizeDisplayText($0, maxCodePoints: 80) },
            url: url
        )
    }

    private static func extractMarkdownLink(from text: String) -> (label: String, url: String?) {
        guard let openBracket = text.firstIndex(of: "["),
              let closeBracket = text[text.index(after: openBracket)...].firstIndex(of: "]") else {
            return (text, nil)
        }
        let afterBracket = text.index(after: closeBracket)
        guard afterBracket < text.endIndex, text[afterBracket] == "(" else {
            return (text, nil)
        }
        let urlStart = text.index(after: afterBracket)
        guard let closeParen = text[urlStart...].firstIndex(of: ")") else {
            return (text, nil)
        }
        let rawLabel = String(text[text.index(after: openBracket)..<closeBracket])
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let rawURL = String(text[urlStart..<closeParen])
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let lower = rawURL.lowercased()
        guard (lower.hasPrefix("http://") || lower.hasPrefix("https://")),
              !rawURL.contains(where: { $0.isWhitespace }) else {
            return (text, nil)
        }
        return (rawLabel.isEmpty ? text : rawLabel, rawURL)
    }

    static func sanitizeDisplayText(_ raw: String, maxCodePoints: Int) -> String {
        var scalars = String.UnicodeScalarView()
        var count = 0
        var lastSpace = true
        for scalar in raw.unicodeScalars {
            if CharacterSet.controlCharacters.contains(scalar) || scalar == "\0" {
                continue
            }
            if CharacterSet.whitespacesAndNewlines.contains(scalar) {
                if !lastSpace && count < maxCodePoints {
                    scalars.append(" ")
                    count += 1
                    lastSpace = true
                }
                continue
            }
            if count >= maxCodePoints {
                break
            }
            scalars.append(scalar)
            count += 1
            lastSpace = false
        }
        return String(scalars).trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

// MARK: - Request Builders & Client Protocol

public protocol AttentionInboxService: Sendable {
    func fetchSnapshot(
        profile: ServerProfile,
        activeHostID: String?,
        asOfDate: String
    ) async throws -> AttentionInboxSnapshot

    func submitApprovalDecision(
        profile: ServerProfile,
        item: AttentionApprovalItem,
        decision: AttentionApprovalDecision
    ) async -> AttentionApprovalActionOutcome

    func sendCIFailureToAgent(
        profile: ServerProfile,
        item: AttentionCIFailureItem
    ) async -> AttentionCISendOutcome

    func markCIFailuresSeen(
        profile: ServerProfile,
        items: [AttentionCIFailureItem]?
    ) async -> AttentionCIMarkSeenOutcome

    func toggleDigestCheckbox(
        profile: ServerProfile,
        digest: AttentionDigestDocument,
        line: Int
    ) async -> AttentionDigestToggleOutcome
}

public extension AttentionInboxService {
    func markCIFailuresSeen(
        profile: ServerProfile,
        items: [AttentionCIFailureItem]?
    ) async -> AttentionCIMarkSeenOutcome {
        .marked(markedCount: items?.count ?? 0)
    }
}

public enum AttentionInboxRequestBuilder {
    public static func getRequest(
        baseURLString: String,
        path: String,
        cookieHeader: String
    ) -> URLRequest? {
        guard let normalized = try? ServerURLNormalizer.normalize(baseURLString),
              let url = URL(string: "\(normalized)\(path)") else {
            return nil
        }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 12)
        req.httpMethod = "GET"
        req.httpShouldHandleCookies = false
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        return req
    }

    public static func sendCIFailureRequest(
        baseURLString: String,
        hostID: String?,
        watchID: String,
        buildKey: String?,
        cookieHeader: String
    ) -> URLRequest? {
        struct Body: Encodable {
            let buildKey: String?
        }
        guard NativeChromeValidator.isValidOpaqueID(watchID),
              let normalized = try? ServerURLNormalizer.normalize(baseURLString) else {
            return nil
        }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encodedWatch = encodeSegment(watchID)
        guard let url = URL(string: "\(normalized)\(prefix)/api/ci/agent-builds/\(encodedWatch)/send-failure"),
              let body = try? JSONEncoder().encode(Body(buildKey: buildKey)) else {
            return nil
        }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 20)
        req.httpMethod = "POST"
        req.httpShouldHandleCookies = false
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        req.httpBody = body
        return req
    }

    /// Builds `POST /api/ci/agent-builds/seen` (standalone: `{ "ids": [...] }` or `{}`)
    /// or `POST /api/hub/ci/agent-builds/seen` (Hub: `{ "items": [{ "hostId", "id" }] }` or `{}`).
    public static func markCIFailuresSeenRequest(
        baseURLString: String,
        serverKind: ServerKind,
        items: [AttentionCIFailureItem]?,
        cookieHeader: String
    ) -> URLRequest? {
        guard let normalized = try? ServerURLNormalizer.normalize(baseURLString) else {
            return nil
        }

        let path = serverKind == .hub ? "/api/hub/ci/agent-builds/seen" : "/api/ci/agent-builds/seen"
        guard let url = URL(string: "\(normalized)\(path)") else {
            return nil
        }

        let bodyData: Data
        if let items, !items.isEmpty {
            if serverKind == .hub {
                struct HubItem: Encodable {
                    let hostId: String
                    let id: String
                }
                struct HubBody: Encodable {
                    let items: [HubItem]?
                    let ids: [String]?
                }
                var hubItems: [HubItem] = []
                var fallbackIDs: [String] = []
                for item in items {
                    guard NativeChromeValidator.isValidOpaqueID(item.watchID) else { return nil }
                    if let hostID = item.hostID, !hostID.isEmpty {
                        guard NativeChromeValidator.isValidOpaqueID(hostID) else { return nil }
                        hubItems.append(HubItem(hostId: hostID, id: item.watchID))
                    } else {
                        fallbackIDs.append(item.watchID)
                    }
                }
                guard let encoded = try? JSONEncoder().encode(HubBody(
                    items: hubItems.isEmpty ? nil : hubItems,
                    ids: fallbackIDs.isEmpty ? nil : fallbackIDs
                )) else {
                    return nil
                }
                bodyData = encoded
            } else {
                struct StandaloneBody: Encodable {
                    let ids: [String]
                }
                var ids: [String] = []
                for item in items {
                    guard NativeChromeValidator.isValidOpaqueID(item.watchID) else { return nil }
                    ids.append(item.watchID)
                }
                guard let encoded = try? JSONEncoder().encode(StandaloneBody(ids: ids)) else {
                    return nil
                }
                bodyData = encoded
            }
        } else {
            bodyData = Data("{}".utf8)
        }

        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
        req.httpMethod = "POST"
        req.httpShouldHandleCookies = false
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        req.httpBody = bodyData
        return req
    }

    public static func toggleDigestTaskRequest(
        baseURLString: String,
        hostID: String?,
        vaultID: String,
        notePath: String,
        line: Int,
        baseVersion: String,
        cookieHeader: String
    ) -> URLRequest? {
        struct Body: Encodable {
            let path: String
            let line: Int
            let baseVersion: String
        }
        guard line >= 1,
              !notePath.isEmpty,
              baseVersion.count >= 8,
              let normalized = try? ServerURLNormalizer.normalize(baseURLString) else {
            return nil
        }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encodedVault = encodeSegment(vaultID)
        guard let url = URL(string: "\(normalized)\(prefix)/api/notes/vaults/\(encodedVault)/tasks/toggle"),
              let body = try? JSONEncoder().encode(
                  Body(path: notePath, line: line, baseVersion: baseVersion)
              ) else {
            return nil
        }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
        req.httpMethod = "POST"
        req.httpShouldHandleCookies = false
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        req.httpBody = body
        return req
    }

    public static func buildNoteHashRoute(
        vaultID: String,
        notePath: String,
        hostID: String?
    ) -> String {
        let encodedVault = encodeSegment(vaultID)
        let encodedPath = notePath
            .split(separator: "/")
            .map { encodeSegment(String($0)) }
            .joined(separator: "/")
        let route = "#/notes/\(encodedVault)/\(encodedPath)"
        if let hostID, !hostID.isEmpty {
            return "#/h/\(encodeSegment(hostID))/notes/\(encodedVault)/\(encodedPath)"
        }
        return route
    }

    public static func buildSessionHashRoute(
        agentKind: NativeApprovalAgentKind,
        sessionID: String,
        hostID: String?
    ) -> String {
        let encodedID = encodeSegment(sessionID)
        let leaf = agentKind == .pocket ? "planner/\(encodedID)" : "s/\(encodedID)"
        if let hostID, !hostID.isEmpty {
            return "#/h/\(encodeSegment(hostID))/\(leaf)"
        }
        return "#/\(leaf)"
    }

    public static func encodeSegment(_ value: String) -> String {
        var allowed = CharacterSet.urlPathAllowed
        allowed.remove(charactersIn: "/?#%")
        return value.addingPercentEncoding(withAllowedCharacters: allowed) ?? value
    }

    public static func encodeQueryValue(_ value: String) -> String {
        var allowed = CharacterSet.urlQueryAllowed
        allowed.remove(charactersIn: "&=+#")
        return value.addingPercentEncoding(withAllowedCharacters: allowed) ?? value
    }
}

// MARK: - Private Wire DTOs

private struct InboxHubSummaryDTO: Decodable {
    struct HostEntry: Decodable {
        let hostId: String
        let label: String
        let online: Bool
        let status: String
        let summary: AgentStatusSummaryDTO?
    }
    let hosts: [HostEntry]
}

private struct InboxSessionsResponseDTO: Decodable {
    struct Item: Decodable {
        let id: String
        let title: String?
        let cwd: String?
        let agentId: String?
        let pendingApprovalsCount: Int?
        let pendingApprovalId: String?
    }
    let sessions: [Item]
}

private struct InboxPlannerChatsResponseDTO: Decodable {
    struct Item: Decodable {
        let id: String
        let title: String?
        let awaitingApproval: Bool?
        let pendingApprovalId: String?
    }
    let chats: [Item]
}

private struct InboxCIBuildWatchDTO: Decodable {
    let id: String
    let repoName: String
    let branch: String
    let chatKind: String
    let sessionId: String?
    let conversationId: String?
    let chatId: String?
    let chatTitle: String
    let state: String
    let unseen: Bool?
    let seenAt: Int64?
    let primaryBuildKey: String?
    let finishedAt: Int64?
    let hostId: String?
    let hostLabel: String?
    let label: String?
    let chatUrl: String?
}

private struct InboxMarkCISeenResponseDTO: Decodable {
    let ok: Bool
    let marked: Int?
}

private struct InboxCIBuildsListDTO: Decodable {
    let items: [InboxCIBuildWatchDTO]
}

private struct InboxSendCIFailureResponseDTO: Decodable {
    let ok: Bool
    let watchId: String
    let chatKind: String
    let sessionId: String?
    let chatId: String?
    let delivery: String
}

private struct InboxVaultKnowledgeFoldersDTO: Decodable {
    let inbox: String?
}

private struct InboxVaultKnowledgeConfigDTO: Decodable {
    let enabled: Bool?
    let folders: InboxVaultKnowledgeFoldersDTO?
}

/// Real shape of `NoteVaultInfo` returned by `GET /api/notes/vaults`
/// (`packages/protocol/src/notes.ts`). Note that Knowledge Studio config
/// does NOT live on `NoteVaultInfo` — it must be fetched per vault from
/// `GET /api/notes/vaults/:id/config`.
private struct InboxVaultDTO: Decodable {
    let id: String
    let name: String
    let inboxDir: String?
}

private struct InboxVaultListDTO: Decodable {
    let vaults: [InboxVaultDTO]
}

private struct InboxVaultConfigDataDTO: Decodable {
    let knowledge: InboxVaultKnowledgeConfigDTO?
}

/// Real shape of `VaultConfigResponse` returned by `GET /api/notes/vaults/:id/config`
/// (`packages/protocol/src/notes-config.ts`).
private struct InboxVaultConfigResponseDTO: Decodable {
    let vaultId: String?
    let exists: Bool?
    let config: InboxVaultConfigDataDTO?
}

private struct InboxVaultTreeDTO: Decodable {
    let entries: [AttentionVaultTreeEntry]
}

private struct InboxNoteDocumentDTO: Decodable {
    let path: String
    let content: String
    let version: String
}

private struct InboxLearningLessonDTO: Decodable {
    let path: String
    let title: String
    let trackTitle: String
    let mastery: Int
    let overdueDays: Int
    let nextReview: String?
}

private struct InboxLearningStatusDTO: Decodable {
    let dueForReview: [InboxLearningLessonDTO]
}

private struct InboxToggleTaskResponseDTO: Decodable {
    let ok: Bool
    let version: String
    let line: Int
    let statusChar: String
}

/// Foundation-only HTTP client powering `AttentionInboxStore` over existing
/// PocketAgent server & Hub endpoints with `OriginGuard` + `SameOriginRedirectDelegate`.
public struct AttentionInboxClient: AttentionInboxService, Sendable {
    private let transport: HeadlessHTTPTransport
    private let cookieProvider: SessionCookieProvider

    public init(
        transport: HeadlessHTTPTransport = URLSessionHeadlessTransport(),
        cookieProvider: SessionCookieProvider
    ) {
        self.transport = transport
        self.cookieProvider = cookieProvider
    }

    public func fetchSnapshot(
        profile: ServerProfile,
        activeHostID: String?,
        asOfDate: String
    ) async throws -> AttentionInboxSnapshot {
        guard let baseURL = profile.url,
              let originGuard = OriginGuard(allowedURLString: profile.urlString) else {
            throw HeadlessClientError.invalidServerURL
        }
        guard let cookieHeader = await cookieProvider.cookieHeader(for: baseURL),
              !cookieHeader.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw HeadlessClientError.signedOut
        }

        var partialErrors: [String] = []
        var hubHosts: [InboxHubSummaryDTO.HostEntry] = []

        if profile.kind == .hub {
            if let req = AttentionInboxRequestBuilder.getRequest(
                baseURLString: profile.urlString,
                path: "/api/hub/agents/summary",
                cookieHeader: cookieHeader
            ) {
                let (data, http) = try await transport.data(for: req, originGuard: originGuard)
                if http.statusCode == 401 || http.statusCode == 403 {
                    throw HeadlessClientError.signedOut
                }
                if (200...299).contains(http.statusCode),
                   let decoded = try? JSONDecoder().decode(InboxHubSummaryDTO.self, from: data) {
                    hubHosts = decoded.hosts
                } else {
                    partialErrors.append("Could not load Hub agent status.")
                }
            }
        }

        async let approvalsResult = fetchApprovals(
            profile: profile,
            originGuard: originGuard,
            cookieHeader: cookieHeader,
            hubHosts: hubHosts
        )
        async let ciResult = fetchCIFailures(
            profile: profile,
            originGuard: originGuard,
            cookieHeader: cookieHeader
        )

        let notesHostID: String?
        if profile.kind == .hub {
            if let activeHostID,
               hubHosts.contains(where: { $0.hostId == activeHostID && $0.online }) {
                notesHostID = activeHostID
            } else {
                notesHostID = hubHosts.first(where: { $0.online && $0.status == "ok" })?.hostId
                    ?? activeHostID
            }
        } else {
            notesHostID = nil
        }

        async let knowledgeResult = fetchKnowledgeStudio(
            profile: profile,
            originGuard: originGuard,
            cookieHeader: cookieHeader,
            hostID: notesHostID,
            asOfDate: asOfDate
        )

        let (approvals, browserHelps, approvalsErr) = try await approvalsResult
        let (ciFailures, ciErr) = try await ciResult
        let (dueReviews, digest, knowledgeWarnings) = try await knowledgeResult

        if let approvalsErr { partialErrors.append(approvalsErr) }
        if let ciErr { partialErrors.append(ciErr) }
        partialErrors.append(contentsOf: knowledgeWarnings)

        return AttentionInboxSnapshot(
            approvals: approvals,
            browserHelps: browserHelps,
            ciFailures: ciFailures,
            dueReviews: dueReviews,
            digest: digest,
            partialErrors: partialErrors
        )
    }

    public func submitApprovalDecision(
        profile: ServerProfile,
        item: AttentionApprovalItem,
        decision: AttentionApprovalDecision
    ) async -> AttentionApprovalActionOutcome {
        guard let target = item.decisionTarget,
              let approvalID = item.approvalID else {
            return .requiresInApp(route: item.route)
        }
        guard let baseURL = profile.url,
              let originGuard = OriginGuard(allowedURLString: profile.urlString) else {
            return .failed("Invalid server URL.")
        }
        guard let cookieHeader = await cookieProvider.cookieHeader(for: baseURL),
              !cookieHeader.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return .needsReauth
        }
        guard let request = NativePushRequestBuilder.approvalDecisionRequest(
            baseURLString: profile.urlString,
            target: target,
            allow: decision == .allow,
            cookieHeader: cookieHeader
        ) else {
            return .failed("Could not build approval request.")
        }

        do {
            let statusCode: Int
            if target.expectsStreamingResponse {
                let http = try await transport.streamSSE(
                    for: request,
                    originGuard: originGuard,
                    maxBytes: 4096,
                    onLine: { _ in false }
                )
                statusCode = http.statusCode
            } else {
                let (_, http) = try await transport.data(for: request, originGuard: originGuard)
                statusCode = http.statusCode
            }

            switch statusCode {
            case 200...299:
                return .resolved(approvalID: approvalID, decision: decision)
            case 401, 403:
                return .needsReauth
            case 404:
                return .alreadyResolved(approvalID: approvalID)
            case 409:
                return .requiresInApp(route: item.route)
            default:
                return .failed("Server returned HTTP \(statusCode).")
            }
        } catch let error as HeadlessClientError {
            return .failed(error.localizedDescription)
        } catch {
            return .failed(error.localizedDescription)
        }
    }

    public func sendCIFailureToAgent(
        profile: ServerProfile,
        item: AttentionCIFailureItem
    ) async -> AttentionCISendOutcome {
        guard let baseURL = profile.url,
              let originGuard = OriginGuard(allowedURLString: profile.urlString) else {
            return .failed("Invalid server URL.")
        }
        guard let cookieHeader = await cookieProvider.cookieHeader(for: baseURL),
              !cookieHeader.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return .needsReauth
        }
        guard let request = AttentionInboxRequestBuilder.sendCIFailureRequest(
            baseURLString: profile.urlString,
            hostID: item.hostID,
            watchID: item.watchID,
            buildKey: item.buildKey,
            cookieHeader: cookieHeader
        ) else {
            return .failed("Could not build send-failure request.")
        }

        do {
            let (data, http) = try await transport.data(for: request, originGuard: originGuard)
            if http.statusCode == 401 || http.statusCode == 403 {
                return .needsReauth
            }
            if http.statusCode == 404 {
                return .notFound
            }
            guard (200...299).contains(http.statusCode),
                  let dto = try? JSONDecoder().decode(InboxSendCIFailureResponseDTO.self, from: data) else {
                return .failed(extractErrorMessage(from: data) ?? "Could not send failure (HTTP \(http.statusCode)).")
            }

            let route: String
            if dto.chatKind == "planner", let chatID = dto.chatId {
                route = AttentionInboxRequestBuilder.buildSessionHashRoute(
                    agentKind: .pocket,
                    sessionID: chatID,
                    hostID: item.hostID
                )
            } else if let sessionID = dto.sessionId {
                route = AttentionInboxRequestBuilder.buildSessionHashRoute(
                    agentKind: .coding,
                    sessionID: sessionID,
                    hostID: item.hostID
                )
            } else {
                route = item.chatRoute
            }
            return .sent(watchID: dto.watchId, delivery: dto.delivery, targetRoute: route)
        } catch let error as HeadlessClientError {
            return .failed(error.localizedDescription)
        } catch {
            return .failed(error.localizedDescription)
        }
    }

    public func markCIFailuresSeen(
        profile: ServerProfile,
        items: [AttentionCIFailureItem]?
    ) async -> AttentionCIMarkSeenOutcome {
        guard let baseURL = profile.url,
              let originGuard = OriginGuard(allowedURLString: profile.urlString) else {
            return .failed("Invalid server URL.")
        }
        guard let cookieHeader = await cookieProvider.cookieHeader(for: baseURL),
              !cookieHeader.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return .needsReauth
        }
        guard let request = AttentionInboxRequestBuilder.markCIFailuresSeenRequest(
            baseURLString: profile.urlString,
            serverKind: profile.kind,
            items: items,
            cookieHeader: cookieHeader
        ) else {
            return .failed("Could not build mark-seen request.")
        }

        do {
            let (data, http) = try await transport.data(for: request, originGuard: originGuard)
            if http.statusCode == 401 || http.statusCode == 403 {
                return .needsReauth
            }
            guard (200...299).contains(http.statusCode) else {
                return .failed(extractErrorMessage(from: data) ?? "Could not dismiss CI builds (HTTP \(http.statusCode)).")
            }
            let dto = try? JSONDecoder().decode(InboxMarkCISeenResponseDTO.self, from: data)
            return .marked(markedCount: dto?.marked ?? (items?.count ?? 0))
        } catch let error as HeadlessClientError {
            return .failed(error.localizedDescription)
        } catch {
            return .failed(error.localizedDescription)
        }
    }

    public func toggleDigestCheckbox(
        profile: ServerProfile,
        digest: AttentionDigestDocument,
        line: Int
    ) async -> AttentionDigestToggleOutcome {
        guard let baseURL = profile.url,
              let originGuard = OriginGuard(allowedURLString: profile.urlString) else {
            return .failed("Invalid server URL.")
        }
        guard let cookieHeader = await cookieProvider.cookieHeader(for: baseURL),
              !cookieHeader.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return .needsReauth
        }
        guard let request = AttentionInboxRequestBuilder.toggleDigestTaskRequest(
            baseURLString: profile.urlString,
            hostID: digest.hostID,
            vaultID: digest.vaultID,
            notePath: digest.path,
            line: line,
            baseVersion: digest.version,
            cookieHeader: cookieHeader
        ) else {
            return .failed("Could not build digest checkbox request.")
        }

        do {
            let (data, http) = try await transport.data(for: request, originGuard: originGuard)
            if http.statusCode == 401 || http.statusCode == 403 {
                return .needsReauth
            }
            if http.statusCode == 409 {
                return .conflictReloaded
            }
            guard (200...299).contains(http.statusCode),
                  let dto = try? JSONDecoder().decode(InboxToggleTaskResponseDTO.self, from: data),
                  dto.ok else {
                return .failed(extractErrorMessage(from: data) ?? "Could not toggle checkbox (HTTP \(http.statusCode)).")
            }
            let checked = dto.statusChar == "x" || dto.statusChar == "X"
            return .toggled(line: dto.line, checked: checked, newVersion: dto.version)
        } catch let error as HeadlessClientError {
            return .failed(error.localizedDescription)
        } catch {
            return .failed(error.localizedDescription)
        }
    }

    // MARK: - Private Fetch Helpers

    private func fetchApprovals(
        profile: ServerProfile,
        originGuard: OriginGuard,
        cookieHeader: String,
        hubHosts: [InboxHubSummaryDTO.HostEntry]
    ) async throws -> ([AttentionApprovalItem], [AttentionBrowserHelpItem], String?) {
        var targets: [(hostID: String?, hostLabel: String?, fetchCoding: Bool, fetchPocket: Bool)] = []
        if profile.kind == .hub {
            for host in hubHosts where host.status == "ok" && host.online {
                let codingNeed = host.summary?.byKind.coding.needYou ?? 0
                let pocketNeed = host.summary?.byKind.pocket.needYou ?? 0
                if codingNeed > 0 || pocketNeed > 0 {
                    targets.append((host.hostId, host.label, codingNeed > 0, pocketNeed > 0))
                }
            }
        } else {
            targets.append((nil, nil, true, true))
        }

        var items: [AttentionApprovalItem] = []
        var browserHelps: [AttentionBrowserHelpItem] = []
        var seenBrowserIDs: Set<String> = []
        var firstError: String?

        for target in targets {
            let prefix = CaptureRequestBuilder.hostPrefix(for: target.hostID)

            if target.fetchCoding,
               let req = AttentionInboxRequestBuilder.getRequest(
                   baseURLString: profile.urlString,
                   path: "\(prefix)/api/sessions",
                   cookieHeader: cookieHeader
               ) {
                do {
                    let (data, http) = try await transport.data(for: req, originGuard: originGuard)
                    if http.statusCode == 401 || http.statusCode == 403 {
                        throw HeadlessClientError.signedOut
                    }
                    if (200...299).contains(http.statusCode),
                       let decoded = try? JSONDecoder().decode(InboxSessionsResponseDTO.self, from: data) {
                        for session in decoded.sessions where (session.pendingApprovalsCount ?? 0) > 0 {
                            let label = AttentionDigestParser.sanitizeDisplayText(
                                session.title ?? session.agentId ?? "Coding Agent",
                                maxCodePoints: 100
                            )
                            let route = AttentionInboxRequestBuilder.buildSessionHashRoute(
                                agentKind: .coding,
                                sessionID: session.id,
                                hostID: target.hostID
                            )
                            items.append(AttentionApprovalItem(
                                approvalID: session.pendingApprovalId,
                                sessionID: session.id,
                                hostID: target.hostID,
                                hostLabel: target.hostLabel,
                                agentKind: .coding,
                                title: label.isEmpty ? "Coding Agent" : label,
                                route: route,
                                pendingCount: session.pendingApprovalsCount ?? 1
                            ))
                        }
                    } else {
                        firstError = firstError ?? "Could not load coding session approvals (HTTP \(http.statusCode))."
                    }
                } catch let err as HeadlessClientError where err == .signedOut {
                    throw err
                } catch {
                    firstError = firstError ?? "Could not load coding session approvals."
                }
            }

            if target.fetchPocket,
               let req = AttentionInboxRequestBuilder.getRequest(
                   baseURLString: profile.urlString,
                   path: "\(prefix)/api/planner/chats",
                   cookieHeader: cookieHeader
               ) {
                do {
                    let (data, http) = try await transport.data(for: req, originGuard: originGuard)
                    if http.statusCode == 401 || http.statusCode == 403 {
                        throw HeadlessClientError.signedOut
                    }
                    if (200...299).contains(http.statusCode),
                       let decoded = try? JSONDecoder().decode(InboxPlannerChatsResponseDTO.self, from: data) {
                        for chat in decoded.chats where chat.awaitingApproval == true {
                            let label = AttentionDigestParser.sanitizeDisplayText(
                                chat.title ?? "Pocket Agent",
                                maxCodePoints: 100
                            )
                            let displayTitle = label.isEmpty ? "Pocket Agent" : label
                            let route = AttentionInboxRequestBuilder.buildSessionHashRoute(
                                agentKind: .pocket,
                                sessionID: chat.id,
                                hostID: target.hostID
                            )
                            // Pocket Agent `browser_help_request` sets `awaitingApproval == true`
                            // with `pendingApprovalId == nil`. Inspect `/history` to surface an
                            // actionable native browser takeover card (PA-400).
                            if chat.pendingApprovalId == nil,
                               let histReq = NativeChatRequestBuilder.plannerHistoryRequest(
                                   baseURLString: profile.urlString,
                                   hostID: target.hostID,
                                   chatID: chat.id,
                                   cookieHeader: cookieHeader
                               ),
                               let (histData, histHTTP) = try? await transport.data(for: histReq, originGuard: originGuard),
                               (200...299).contains(histHTTP.statusCode),
                               let events = try? NativeChatEventParser.parseHistoryResponse(data: histData),
                               let help = Self.findPendingBrowserHelp(in: events) {
                                let key = "\(target.hostID ?? "local"):\(help.browserID)"
                                seenBrowserIDs.insert(key)
                                browserHelps.append(AttentionBrowserHelpItem(
                                    browserID: help.browserID,
                                    helpID: help.id,
                                    chatID: chat.id,
                                    chatTitle: displayTitle,
                                    reason: help.reason,
                                    label: displayTitle,
                                    hostID: target.hostID,
                                    hostLabel: target.hostLabel,
                                    pendingCount: 1
                                ))
                                continue
                            }

                            items.append(AttentionApprovalItem(
                                approvalID: chat.pendingApprovalId,
                                sessionID: chat.id,
                                hostID: target.hostID,
                                hostLabel: target.hostLabel,
                                agentKind: .pocket,
                                title: displayTitle,
                                route: route,
                                pendingCount: 1
                            ))
                        }
                    } else {
                        firstError = firstError ?? "Could not load Pocket Agent approvals (HTTP \(http.statusCode))."
                    }
                } catch let err as HeadlessClientError where err == .signedOut {
                    throw err
                } catch {
                    firstError = firstError ?? "Could not load Pocket Agent approvals."
                }
            }

            if target.fetchPocket,
               let browsersReq = NativeBrowserRequestBuilder.listBrowsersRequest(
                   baseURLString: profile.urlString,
                   hostID: target.hostID,
                   cookieHeader: cookieHeader
               ),
               let (bData, bHTTP) = try? await transport.data(for: browsersReq, originGuard: originGuard),
               (200...299).contains(bHTTP.statusCode),
               let bList = try? JSONDecoder().decode(NativeBrowserListResponse.self, from: bData) {
                for browser in bList.browsers where browser.pendingHelp > 0 {
                    let key = "\(target.hostID ?? "local"):\(browser.id)"
                    guard !seenBrowserIDs.contains(key) else { continue }
                    seenBrowserIDs.insert(key)
                    browserHelps.append(AttentionBrowserHelpItem(
                        browserID: browser.id,
                        helpID: nil,
                        chatID: nil,
                        chatTitle: browser.label,
                        reason: "An agent is waiting for you to complete an action in this shared browser.",
                        label: browser.label,
                        hostID: target.hostID,
                        hostLabel: target.hostLabel,
                        pendingCount: browser.pendingHelp
                    ))
                }
            }
        }

        return (items, browserHelps, firstError)
    }

    private static func findPendingBrowserHelp(
        in events: [NativeChatEvent]
    ) -> (id: String, browserID: String, reason: String)? {
        var resolved: Set<String> = []
        var requests: [(id: String, browserID: String, reason: String)] = []
        for event in events {
            switch event {
            case .browserHelpRequest(let id, let browserID, let reason) where NativeBrowserIDValidator.isValid(browserID):
                requests.append((id, browserID, reason))
            case .browserHelpResolved(let id, _):
                resolved.insert(id)
            default:
                break
            }
        }
        return requests.last(where: { !resolved.contains($0.id) })
    }

    private func fetchCIFailures(
        profile: ServerProfile,
        originGuard: OriginGuard,
        cookieHeader: String
    ) async throws -> ([AttentionCIFailureItem], String?) {
        let path = profile.kind == .hub ? "/api/hub/ci/agent-builds" : "/api/ci/agent-builds"
        guard let req = AttentionInboxRequestBuilder.getRequest(
            baseURLString: profile.urlString,
            path: path,
            cookieHeader: cookieHeader
        ) else {
            return ([], nil)
        }
        do {
            let (data, http) = try await transport.data(for: req, originGuard: originGuard)
            if http.statusCode == 401 || http.statusCode == 403 {
                throw HeadlessClientError.signedOut
            }
            if http.statusCode == 404 {
                return ([], nil)
            }
            guard (200...299).contains(http.statusCode) else {
                return ([], "Could not load failed CI builds (HTTP \(http.statusCode)).")
            }
            guard let decoded = try? JSONDecoder().decode(InboxCIBuildsListDTO.self, from: data) else {
                return ([], "Could not decode failed CI builds.")
            }
            let failed = decoded.items
                .filter { $0.state == "failed" && ($0.unseen ?? ($0.seenAt == nil)) }
                .prefix(25)
                .map { watch -> AttentionCIFailureItem in
                    let route: String
                    if let rawChatURL = watch.chatUrl,
                       let normalized = DeepLinkRouter.normalizeHashRoute(rawChatURL) {
                        route = normalized
                    } else if watch.chatKind == "planner", let chatID = watch.chatId {
                        route = AttentionInboxRequestBuilder.buildSessionHashRoute(
                            agentKind: .pocket,
                            sessionID: chatID,
                            hostID: watch.hostId
                        )
                    } else if let sessionID = watch.sessionId {
                        route = AttentionInboxRequestBuilder.buildSessionHashRoute(
                            agentKind: .coding,
                            sessionID: sessionID,
                            hostID: watch.hostId
                        )
                    } else if let conversationID = watch.conversationId {
                        let enc = AttentionInboxRequestBuilder.encodeSegment(conversationID)
                        route = watch.hostId.map {
                            "#/h/\(AttentionInboxRequestBuilder.encodeSegment($0))/c/\(enc)"
                        } ?? "#/c/\(enc)"
                    } else {
                        route = watch.hostId.map {
                            "#/h/\(AttentionInboxRequestBuilder.encodeSegment($0))"
                        } ?? "#/"
                    }

                    return AttentionCIFailureItem(
                        watchID: watch.id,
                        hostID: watch.hostId,
                        hostLabel: watch.hostLabel ?? watch.label,
                        repoName: AttentionDigestParser.sanitizeDisplayText(watch.repoName, maxCodePoints: 80),
                        branch: AttentionDigestParser.sanitizeDisplayText(watch.branch, maxCodePoints: 80),
                        buildKey: watch.primaryBuildKey,
                        chatTitle: AttentionDigestParser.sanitizeDisplayText(watch.chatTitle, maxCodePoints: 100),
                        chatKind: watch.chatKind,
                        sessionID: watch.sessionId,
                        conversationID: watch.conversationId,
                        chatID: watch.chatId,
                        chatRoute: route,
                        finishedAtMs: watch.finishedAt
                    )
                }
            return (Array(failed), nil)
        } catch let err as HeadlessClientError where err == .signedOut {
            throw err
        } catch {
            return ([], "Could not load failed CI builds.")
        }
    }

    private func fetchKnowledgeStudio(
        profile: ServerProfile,
        originGuard: OriginGuard,
        cookieHeader: String,
        hostID: String?,
        asOfDate: String
    ) async throws -> ([AttentionDueReviewItem], AttentionDigestDocument?, [String]) {
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        guard let vaultsReq = AttentionInboxRequestBuilder.getRequest(
            baseURLString: profile.urlString,
            path: "\(prefix)/api/notes/vaults",
            cookieHeader: cookieHeader
        ) else {
            return ([], nil, [])
        }

        let vaults: [InboxVaultDTO]
        do {
            let (data, http) = try await transport.data(for: vaultsReq, originGuard: originGuard)
            if http.statusCode == 401 || http.statusCode == 403 {
                throw HeadlessClientError.signedOut
            }
            if http.statusCode == 404 {
                return ([], nil, [])
            }
            guard (200...299).contains(http.statusCode) else {
                return ([], nil, ["Could not load Knowledge Studio vaults (HTTP \(http.statusCode))."])
            }
            guard let decoded = try? JSONDecoder().decode(InboxVaultListDTO.self, from: data) else {
                return ([], nil, ["Could not decode Knowledge Studio vaults."])
            }
            vaults = decoded.vaults
        } catch let err as HeadlessClientError where err == .signedOut {
            throw err
        } catch {
            return ([], nil, ["Could not load Knowledge Studio vaults."])
        }

        guard !vaults.isEmpty else {
            return ([], nil, [])
        }

        // `GET /api/notes/vaults` returns `NoteVaultInfo` without a `knowledge` section.
        // Inspect each vault's `GET /api/notes/vaults/:id/config` (up to 25 vaults in order)
        // to find the vault with `config.knowledge.enabled == true` and its custom inbox folder.
        var selectedVault: InboxVaultDTO?
        var selectedKnowledgeConfig: InboxVaultKnowledgeConfigDTO?
        var firstVaultKnowledgeConfig: InboxVaultKnowledgeConfigDTO?
        var configSuccessCount = 0
        var configErrorCount = 0

        for (index, vault) in vaults.prefix(25).enumerated() {
            let encVault = AttentionInboxRequestBuilder.encodeSegment(vault.id)
            guard let cfgReq = AttentionInboxRequestBuilder.getRequest(
                baseURLString: profile.urlString,
                path: "\(prefix)/api/notes/vaults/\(encVault)/config",
                cookieHeader: cookieHeader
            ) else {
                continue
            }
            do {
                let (cfgData, cfgHTTP) = try await transport.data(for: cfgReq, originGuard: originGuard)
                if cfgHTTP.statusCode == 401 || cfgHTTP.statusCode == 403 {
                    throw HeadlessClientError.signedOut
                }
                guard (200...299).contains(cfgHTTP.statusCode),
                      let cfgResp = try? JSONDecoder().decode(InboxVaultConfigResponseDTO.self, from: cfgData) else {
                    configErrorCount += 1
                    continue
                }
                configSuccessCount += 1
                let knowledge = cfgResp.config?.knowledge
                if index == 0 {
                    firstVaultKnowledgeConfig = knowledge
                }
                if knowledge?.enabled == true {
                    selectedVault = vault
                    selectedKnowledgeConfig = knowledge
                    break
                }
            } catch let err as HeadlessClientError where err == .signedOut {
                throw err
            } catch {
                configErrorCount += 1
            }
        }

        var warnings: [String] = []
        if selectedVault == nil {
            if configSuccessCount == 0 && configErrorCount > 0 {
                return ([], nil, ["Could not load Knowledge Studio vault configuration."])
            }
            selectedVault = vaults.first
            selectedKnowledgeConfig = firstVaultKnowledgeConfig
            if configErrorCount > 0 {
                warnings.append("Some vault configurations could not be checked.")
            }
        }

        guard let targetVault = selectedVault else {
            return ([], nil, warnings)
        }
        let encodedVault = AttentionInboxRequestBuilder.encodeSegment(targetVault.id)
        let rawInboxFolder = selectedKnowledgeConfig?.folders?.inbox?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let inboxFolder = rawInboxFolder.isEmpty ? "inbox" : rawInboxFolder

        var dueReviews: [AttentionDueReviewItem] = []
        if let learningReq = AttentionInboxRequestBuilder.getRequest(
            baseURLString: profile.urlString,
            path: "\(prefix)/api/notes/vaults/\(encodedVault)/learning/status?asOf=\(AttentionInboxRequestBuilder.encodeQueryValue(asOfDate))",
            cookieHeader: cookieHeader
        ) {
            do {
                let (data, http) = try await transport.data(for: learningReq, originGuard: originGuard)
                if http.statusCode == 401 || http.statusCode == 403 {
                    throw HeadlessClientError.signedOut
                }
                if (200...299).contains(http.statusCode) {
                    if let decoded = try? JSONDecoder().decode(InboxLearningStatusDTO.self, from: data) {
                        dueReviews = decoded.dueForReview.prefix(20).map { lesson in
                            AttentionDueReviewItem(
                                vaultID: targetVault.id,
                                vaultName: targetVault.name,
                                hostID: hostID,
                                path: lesson.path,
                                title: AttentionDigestParser.sanitizeDisplayText(lesson.title, maxCodePoints: 120),
                                trackTitle: AttentionDigestParser.sanitizeDisplayText(lesson.trackTitle, maxCodePoints: 80),
                                mastery: lesson.mastery,
                                overdueDays: lesson.overdueDays,
                                nextReview: lesson.nextReview,
                                route: AttentionInboxRequestBuilder.buildNoteHashRoute(
                                    vaultID: targetVault.id,
                                    notePath: lesson.path,
                                    hostID: hostID
                                )
                            )
                        }
                    } else {
                        warnings.append("Could not decode due learning reviews.")
                    }
                } else if http.statusCode != 404 {
                    warnings.append("Could not load due learning reviews (HTTP \(http.statusCode)).")
                }
            } catch let err as HeadlessClientError where err == .signedOut {
                throw err
            } catch {
                warnings.append("Could not load due learning reviews.")
            }
        }

        var digestDoc: AttentionDigestDocument?
        if let treeReq = AttentionInboxRequestBuilder.getRequest(
            baseURLString: profile.urlString,
            path: "\(prefix)/api/notes/vaults/\(encodedVault)/tree",
            cookieHeader: cookieHeader
        ) {
            do {
                let (treeData, treeHTTP) = try await transport.data(for: treeReq, originGuard: originGuard)
                if treeHTTP.statusCode == 401 || treeHTTP.statusCode == 403 {
                    throw HeadlessClientError.signedOut
                }
                guard (200...299).contains(treeHTTP.statusCode),
                      let tree = try? JSONDecoder().decode(InboxVaultTreeDTO.self, from: treeData) else {
                    warnings.append("Could not load vault files for daily digest (HTTP \(treeHTTP.statusCode)).")
                    return (dueReviews, nil, warnings)
                }
                if let latestPath = AttentionDigestParser.findLatestDigestPath(in: tree.entries, inboxFolder: inboxFolder),
                   let noteReq = AttentionInboxRequestBuilder.getRequest(
                       baseURLString: profile.urlString,
                       path: "\(prefix)/api/notes/vaults/\(encodedVault)/note?path=\(AttentionInboxRequestBuilder.encodeQueryValue(latestPath))",
                       cookieHeader: cookieHeader
                   ) {
                    let (noteData, noteHTTP) = try await transport.data(for: noteReq, originGuard: originGuard)
                    if noteHTTP.statusCode == 401 || noteHTTP.statusCode == 403 {
                        throw HeadlessClientError.signedOut
                    }
                    if (200...299).contains(noteHTTP.statusCode),
                       let note = try? JSONDecoder().decode(InboxNoteDocumentDTO.self, from: noteData) {
                        let items = AttentionDigestParser.parseChecklistItems(from: note.content)
                        digestDoc = AttentionDigestDocument(
                            vaultID: targetVault.id,
                            vaultName: targetVault.name,
                            hostID: hostID,
                            path: note.path,
                            version: note.version,
                            route: AttentionInboxRequestBuilder.buildNoteHashRoute(
                                vaultID: targetVault.id,
                                notePath: note.path,
                                hostID: hostID
                            ),
                            items: items
                        )
                    } else {
                        warnings.append("Could not load daily digest note (HTTP \(noteHTTP.statusCode)).")
                    }
                }
            } catch let err as HeadlessClientError where err == .signedOut {
                throw err
            } catch {
                warnings.append("Could not load daily digest.")
            }
        }

        return (dueReviews, digestDoc, warnings)
    }

    private func extractErrorMessage(from data: Data) -> String? {
        struct Envelope: Decodable {
            struct Body: Decodable { let message: String? }
            let error: Body?
        }
        return (try? JSONDecoder().decode(Envelope.self, from: data))?.error?.message
    }
}
