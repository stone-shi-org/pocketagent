import Foundation
import XCTest
@testable import PocketAgentCore

private struct MockPKMCookieProvider: SessionCookieProvider {
    let cookie: String?
    func cookieHeader(for url: URL) async -> String? { cookie }
}

private final class MockPKMHTTPTransport: HeadlessHTTPTransport, @unchecked Sendable {
    private let lock = NSLock()
    private var handler: (@Sendable (URLRequest) throws -> (Data, Int))
    private(set) var recordedRequests: [URLRequest] = []

    init(handler: @escaping @Sendable (URLRequest) throws -> (Data, Int)) {
        self.handler = handler
    }

    func setHandler(_ next: @escaping @Sendable (URLRequest) throws -> (Data, Int)) {
        lock.lock()
        handler = next
        lock.unlock()
    }

    private func recordAndGetHandler(_ request: URLRequest) -> (@Sendable (URLRequest) throws -> (Data, Int)) {
        lock.lock()
        defer { lock.unlock() }
        recordedRequests.append(request)
        return handler
    }

    func data(for request: URLRequest, originGuard: OriginGuard) async throws -> (Data, HTTPURLResponse) {
        let fn = recordAndGetHandler(request)
        guard let url = request.url, originGuard.isSameOriginNavigation(url: url) else {
            throw HeadlessClientError.crossOriginRedirectRefused
        }
        let (data, status) = try fn(request)
        let resp = HTTPURLResponse(
            url: url,
            statusCode: status,
            httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "application/json"]
        )!
        return (data, resp)
    }

    func streamSSE(
        for request: URLRequest,
        originGuard: OriginGuard,
        maxBytes: Int,
        onLine: @Sendable (String) -> Bool
    ) async throws -> HTTPURLResponse {
        let url = request.url ?? URL(string: "https://pa.local:8443")!
        return HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: nil)!
    }
}

final class NativeNotesPKMAndSyncTests: XCTestCase {
    private let profile = try! ServerProfile(
        id: UUID(uuidString: "11111111-2222-3333-4444-555555555555")!,
        name: "Pocket Home",
        urlString: "https://pa.local:8443",
        kind: .standalone
    )

    private let hubProfile = try! ServerProfile(
        id: UUID(uuidString: "22222222-3333-4444-5555-666666666666")!,
        name: "Pocket Hub",
        urlString: "https://hub.local",
        kind: .hub
    )

    // MARK: - 1. Backlinks & Local Links Request Builders + Parsing + Line Scroll Mapping

    func testBacklinksAndLocalLinksRequestBuildersStandaloneHubAndSecurity() {
        let cookie = "pocketagent_sid=abc"

        let standaloneBL = NativeNotesPKMRequestBuilder.backlinksRequest(
            baseURLString: "https://pa.local:8443",
            hostID: nil,
            vaultID: "v-main",
            notePath: "Projects/Spec.md",
            includeUnlinked: true,
            cookieHeader: cookie
        )
        XCTAssertEqual(standaloneBL?.httpMethod, "GET")
        let blComps = standaloneBL?.url.flatMap { URLComponents(url: $0, resolvingAgainstBaseURL: false) }
        XCTAssertEqual(blComps?.path, "/api/notes/vaults/v-main/backlinks")
        XCTAssertEqual(blComps?.queryItems?.first(where: { $0.name == "path" })?.value, "Projects/Spec.md")

        let hubLinks = NativeNotesPKMRequestBuilder.localLinksRequest(
            baseURLString: "https://hub.local",
            hostID: "mac-mini",
            vaultID: "v-work",
            notePath: "Notes/Alpha.md",
            limit: 50,
            cookieHeader: cookie
        )
        let linksComps = hubLinks?.url.flatMap { URLComponents(url: $0, resolvingAgainstBaseURL: false) }
        XCTAssertEqual(linksComps?.path, "/h/mac-mini/api/notes/vaults/v-work/links")
        XCTAssertEqual(linksComps?.queryItems?.first(where: { $0.name == "path" })?.value, "Notes/Alpha.md")
        XCTAssertEqual(linksComps?.queryItems?.first(where: { $0.name == "limit" })?.value, "50")

        // Protected & traversal paths refused.
        XCTAssertNil(NativeNotesPKMRequestBuilder.backlinksRequest(
            baseURLString: "https://pa.local:8443",
            hostID: nil,
            vaultID: "v-main",
            notePath: ".obsidian/app.json",
            cookieHeader: cookie
        ))
        XCTAssertNil(NativeNotesPKMRequestBuilder.localLinksRequest(
            baseURLString: "https://pa.local:8443",
            hostID: nil,
            vaultID: "v-main",
            notePath: "../secret.md",
            cookieHeader: cookie
        ))
    }

    func testBacklinksAndLocalLinksClientParsingFiltersProtectedSources() async throws {
        let transport = MockPKMHTTPTransport { req in
            let path = req.url?.path ?? ""
            if path.hasSuffix("/backlinks") {
                let json = """
                {
                  "vaultId": "v-main",
                  "targetPath": "Architecture.md",
                  "targetTitle": "Architecture",
                  "aliases": ["Arch"],
                  "linkedCount": 2,
                  "linkedFileCount": 2,
                  "unlinkedCount": 1,
                  "unlinkedFileCount": 1,
                  "linked": [
                    {
                      "sourcePath": "Daily/2026-12-31.md",
                      "sourceTitle": "2026-12-31",
                      "sourceVersion": "ver1",
                      "matches": [
                        {
                          "line": 12,
                          "context": "Reviewed [[Architecture#Overview]] today.",
                          "matchStart": 9,
                          "matchEnd": 34,
                          "rawText": "[[Architecture#Overview]]",
                          "syntax": "wikilink",
                          "isEmbed": false,
                          "heading": "Overview",
                          "blockRef": null,
                          "displayText": null
                        }
                      ]
                    },
                    {
                      "sourcePath": ".obsidian/workspace.json",
                      "sourceTitle": "workspace",
                      "sourceVersion": "verX",
                      "matches": []
                    }
                  ],
                  "unlinked": [
                    {
                      "sourcePath": "Inbox/scratch.md",
                      "sourceTitle": "scratch",
                      "sourceVersion": "ver2",
                      "matches": [
                        {
                          "line": 4,
                          "context": "Need to revisit Arch notes soon.",
                          "matchStart": 16,
                          "matchEnd": 20,
                          "matchedText": "Arch",
                          "matchedTerm": "Arch"
                        }
                      ]
                    }
                  ]
                }
                """
                return (Data(json.utf8), 200)
            }
            if path.hasSuffix("/links") {
                let json = """
                {
                  "vaultId": "v-main",
                  "targetPath": "Architecture.md",
                  "targetTitle": "Architecture",
                  "incoming": [
                    { "path": "Daily/2026-12-31.md", "title": "2026-12-31", "count": 1 }
                  ],
                  "outgoing": [
                    { "path": "Design/Storage.md", "title": "Storage", "count": 2 },
                    { "path": ".git/config", "title": "config", "count": 1 }
                  ]
                }
                """
                return (Data(json.utf8), 200)
            }
            return (Data("{}".utf8), 404)
        }

        let client = NativeNotesClient(
            transport: transport,
            cookieProvider: MockPKMCookieProvider(cookie: "pocketagent_sid=ok")
        )

        let bl = try await client.fetchBacklinks(
            profile: profile,
            vaultID: "v-main",
            notePath: "Architecture.md",
            includeUnlinked: true,
            hostID: nil
        )
        XCTAssertEqual(bl.linked.count, 1) // `.obsidian/` filtered out
        XCTAssertEqual(bl.linked.first?.sourcePath, "Daily/2026-12-31.md")
        XCTAssertEqual(bl.linked.first?.matches.first?.line, 12)
        XCTAssertEqual(bl.linked.first?.matches.first?.heading, "Overview")
        XCTAssertEqual(bl.unlinked.count, 1)
        XCTAssertEqual(bl.unlinked.first?.matches.first?.matchedTerm, "Arch")

        let links = try await client.fetchLocalLinks(
            profile: profile,
            vaultID: "v-main",
            notePath: "Architecture.md",
            hostID: nil
        )
        XCTAssertEqual(links.outgoingCount, 1) // `.git/config` filtered out
        XCTAssertEqual(links.outgoing.first?.path, "Design/Storage.md")
        XCTAssertEqual(links.outgoing.first?.count, 2)
    }

    func testParsedMarkdownDocumentMaps1BasedLinesToBlockIndices() {
        let md = """
        ---
        title: Spec
        tags: [area/ios]
        ---
        # Heading One

        First paragraph line 1
        First paragraph line 2

        - [ ] Task on line 10

        ```swift
        let x = 1
        ```
        """
        let parsed = NativeNoteMarkdownParser.parse(md)
        XCTAssertEqual(parsed.blocks.count, 4)
        XCTAssertEqual(parsed.blockLineRanges.count, 4)
        XCTAssertEqual(parsed.blockIndex(forLine: 5), 0)  // # Heading One
        XCTAssertEqual(parsed.blockIndex(forLine: 7), 1)  // Paragraph line 1
        XCTAssertEqual(parsed.blockIndex(forLine: 8), 1)  // Paragraph line 2
        XCTAssertEqual(parsed.blockIndex(forLine: 10), 2) // Checklist
        XCTAssertEqual(parsed.blockIndex(forLine: 13), 3) // Inside code block
    }

    // MARK: - 2. Nested Tag Tree Building & Filtering

    func testNestedTagTreeBuilderSortingSynthesisAndFiltering() {
        let rawTags = [
            NativeVaultTagItem(tag: "area/ios/swiftui", count: 3, directCount: 3, occurrenceCount: 5),
            NativeVaultTagItem(tag: "area", count: 7, directCount: 1, occurrenceCount: 11),
            NativeVaultTagItem(tag: "area/android", count: 4, directCount: 4, occurrenceCount: 6),
            NativeVaultTagItem(tag: "project/alpha", count: 9, directCount: 9, occurrenceCount: 12),
            NativeVaultTagItem(tag: "zebra", count: 2, directCount: 2, occurrenceCount: 2),
        ]

        // Count sort puts `area` (7), `zebra` (2), synthesized `project` (0, parent of project/alpha).
        let byCount = NativeTagTreeBuilder.buildTree(from: rawTags, sortBy: .count)
        XCTAssertEqual(byCount.map(\.fullTag), ["area", "zebra", "project"])
        let areaNode = byCount.first { $0.fullTag == "area" }
        XCTAssertEqual(areaNode?.children.map(\.fullTag), ["area/android", "area/ios"])
        XCTAssertEqual(areaNode?.children.last?.children.map(\.fullTag), ["area/ios/swiftui"])

        // A–Z sort orders roots alphabetically.
        let byName = NativeTagTreeBuilder.buildTree(from: rawTags, sortBy: .name)
        XCTAssertEqual(byName.map(\.fullTag), ["area", "project", "zebra"])

        // Filtering strips leading `#` and preserves ancestor path to matching leaf.
        let filtered = NativeTagTreeBuilder.filterTree(byName, query: "#swiftui")
        XCTAssertEqual(filtered.map(\.fullTag), ["area"])
        XCTAssertEqual(filtered.first?.children.map(\.fullTag), ["area/ios"])
        XCTAssertEqual(filtered.first?.children.first?.children.map(\.fullTag), ["area/ios/swiftui"])

        // Matching a parent retains its full subtree.
        let parentMatch = NativeTagTreeBuilder.filterTree(byName, query: "project")
        XCTAssertEqual(parentMatch.first?.children.map(\.fullTag), ["project/alpha"])
    }

    // MARK: - 3. Fuzzy Quick Switcher Ranking

    func testFuzzyQuickSwitcherRankingMatchesWebBehavior() {
        let notes = [
            NativeVaultIndexNote(
                path: "docs/architecture-review.md",
                title: "Architecture Review",
                aliases: ["System Design", "AR"],
                tags: ["area/arch"],
                isMarkdown: true,
                mtimeMs: 1_000
            ),
            NativeVaultIndexNote(
                path: "projects/alpha-plan.md",
                title: "Alpha Plan",
                aliases: ["Q1 Roadmap"],
                tags: ["project/alpha"],
                isMarkdown: true,
                mtimeMs: 3_000
            ),
            NativeVaultIndexNote(
                path: "assets/diagram.png",
                title: "diagram.png",
                aliases: [],
                tags: [],
                isMarkdown: false,
                mtimeMs: 5_000
            ),
            NativeVaultIndexNote(
                path: "notes/CamelCaseParser.md",
                title: "CamelCaseParser",
                aliases: [],
                tags: [],
                isMarkdown: true,
                mtimeMs: 2_000
            ),
        ]

        // Empty query puts recent notes first, then markdown sorted by mtime desc, then non-markdown.
        let empty = NativeNotesFuzzyMatcher.rankNotes(
            notes,
            query: "",
            recentPaths: ["docs/architecture-review.md"]
        )
        XCTAssertEqual(empty.map(\.note.path), [
            "docs/architecture-review.md",
            "projects/alpha-plan.md",
            "notes/CamelCaseParser.md",
            "assets/diagram.png",
        ])

        // Exact alias match surfaces `Alpha Plan` with matchedField == .alias and alias highlight indices.
        let aliasHits = NativeNotesFuzzyMatcher.rankNotes(notes, query: "Q1 Roadmap")
        XCTAssertEqual(aliasHits.first?.note.path, "projects/alpha-plan.md")
        XCTAssertEqual(aliasHits.first?.matchedField, .alias)
        XCTAssertEqual(aliasHits.first?.matchedAlias, "Q1 Roadmap")
        XCTAssertFalse(aliasHits.first?.aliasIndices.isEmpty ?? true)

        // Contiguous prefix `ar` matches `Architecture Review` at [0, 1].
        let prefixRes = NativeNotesFuzzyMatcher.fuzzyMatchString("ar", in: "Architecture Review")
        XCTAssertEqual(prefixRes?.indices, [0, 1])

        // Non-contiguous boundary lookahead prefers word-boundary `r` in `docker-review` ([0, 7]) over mid-word `r` (5).
        let boundaryRes = NativeNotesFuzzyMatcher.fuzzyMatchString("dr", in: "docker-review")
        XCTAssertEqual(boundaryRes?.indices, [0, 7])

        // CamelCase subsequence `ccp` matches CamelCaseParser.
        let camelHits = NativeNotesFuzzyMatcher.rankNotes(notes, query: "ccp")
        XCTAssertEqual(camelHits.first?.note.path, "notes/CamelCaseParser.md")
        XCTAssertEqual(camelHits.first?.titleIndices, [0, 5, 9])

        // Multi-token query spanning path (`proj`) + title (`alpha`).
        let multiToken = NativeNotesFuzzyMatcher.rankNotes(notes, query: "proj alpha")
        XCTAssertEqual(multiToken.first?.note.path, "projects/alpha-plan.md")
    }

    // MARK: - 4. Daily Note Request Builder & Native Routing Policy

    func testDailyNoteRequestBuilderAndRoutingPolicy() {
        let utc = TimeZone(secondsFromGMT: 0)!
        let date = Date(timeIntervalSince1970: 1_798_761_600) // 2027-01-01 00:00:00 UTC
        XCTAssertEqual(NativeDailyNoteDateFormatter.isoDateString(for: date, timeZone: utc), "2027-01-01")

        let req = NativeNotesPKMRequestBuilder.openPeriodicNoteRequest(
            baseURLString: "https://hub.local",
            hostID: "mbp",
            vaultID: "v-personal",
            kind: .daily,
            date: "2027-01-01",
            createIfMissing: true,
            timeZone: "America/Los_Angeles",
            timezoneOffsetMinutes: -480,
            cookieHeader: "pocketagent_sid=ok"
        )
        XCTAssertEqual(req?.httpMethod, "POST")
        XCTAssertEqual(req?.url?.absoluteString, "https://hub.local/h/mbp/api/notes/vaults/v-personal/calendar/periodic-note")

        // Rejects invalid date strings.
        XCTAssertNil(NativeNotesPKMRequestBuilder.openPeriodicNoteRequest(
            baseURLString: "https://pa.local",
            hostID: nil,
            vaultID: "v1",
            date: "not-a-date",
            cookieHeader: "sid=1"
        ))

        let vaults = [
            FleetVaultItem(vaultID: "v1", name: "Personal", hostID: "h1", hostLabel: "Host 1"),
            FleetVaultItem(vaultID: "v2", name: "Work", hostID: "h2", hostLabel: "Host 2"),
        ]

        // Fast-Path OFF or App Lock ON -> returns nil (forces WebView or lock deferral).
        XCTAssertNil(NativeDailyNoteRoutingPolicy.resolveNativeTarget(
            isFastPathEnabled: false,
            isLocked: false,
            availableVaults: vaults
        ))
        XCTAssertNil(NativeDailyNoteRoutingPolicy.resolveNativeTarget(
            isFastPathEnabled: true,
            isLocked: true,
            availableVaults: vaults
        ))

        // Hub host-scoped resolution selects matching host's vault.
        let hubTarget = NativeDailyNoteRoutingPolicy.resolveNativeTarget(
            isFastPathEnabled: true,
            isLocked: false,
            requestedHostID: "h2",
            availableVaults: vaults,
            isHub: true
        )
        XCTAssertEqual(hubTarget, NativeDailyNoteRouteTarget(vaultID: "v2", hostID: "h2", vaultName: "Work"))

        // Active vault wins when no explicit vault/host override is given.
        let active = NativeNoteVault(vaultID: "v1", name: "Personal", hostID: "h1")
        let activeTarget = NativeDailyNoteRoutingPolicy.resolveNativeTarget(
            isFastPathEnabled: true,
            isLocked: false,
            activeVault: active,
            availableVaults: vaults,
            isHub: true
        )
        XCTAssertEqual(activeTarget, NativeDailyNoteRouteTarget(vaultID: "v1", hostID: "h1", vaultName: "Personal"))
    }

    // MARK: - 5. Git Sync Formatter, State Transitions, SSE & Memory-Only Wipes

    func testGitSyncFormatterDescribesAllStatesAndSSEDecodesSyncStatus() {
        let nowMs: Int64 = 1_700_000_120_000

        let clean = NativeVaultSyncStatus(
            state: .idle,
            paused: false,
            hasRemote: true,
            upstreamRef: "origin/main",
            ahead: 0,
            behind: 0,
            lastSyncAt: nowMs - 65_000
        )
        let cleanBadge = NativeVaultSyncFormatter.describeBadge(status: clean, nowMs: nowMs)
        XCTAssertEqual(cleanBadge?.label, "Synced 1m ago")
        XCTAssertEqual(cleanBadge?.tone, .ok)
        XCTAssertNil(cleanBadge?.aheadBehind)

        let diverged = NativeVaultSyncStatus(
            state: .idle,
            paused: false,
            hasRemote: true,
            ahead: 2,
            behind: 1,
            lastSyncAt: nowMs - 5_000
        )
        let divergedBadge = NativeVaultSyncFormatter.describeBadge(status: diverged, nowMs: nowMs)
        XCTAssertEqual(divergedBadge?.tone, .info)
        XCTAssertEqual(divergedBadge?.aheadBehind, "↑2 ↓1")

        let paused = NativeVaultSyncStatus(state: .paused, paused: true, hasRemote: true)
        XCTAssertEqual(NativeVaultSyncFormatter.describeBadge(status: paused, nowMs: nowMs)?.tone, .warn)

        let conflict = NativeVaultSyncStatus(
            state: .conflict,
            paused: true,
            hasRemote: true,
            conflict: NativeVaultSyncConflictSummary(
                detectedAt: nowMs,
                branch: "main",
                upstream: "origin/main",
                localHeadSha: "abc1234",
                remoteSha: "def5678",
                files: [
                    NativeVaultSyncConflictFileSummary(path: "Daily/today.md", localStatus: .modified, remoteStatus: .modified),
                ]
            )
        )
        let conflictBadge = NativeVaultSyncFormatter.describeBadge(status: conflict, nowMs: nowMs)
        XCTAssertEqual(conflictBadge?.label, "Conflict (1)")
        XCTAssertEqual(conflictBadge?.tone, .danger)

        // SSE parser decodes `sync_status` payload.
        var parser = NativeVaultSSEParser()
        XCTAssertNil(parser.feedLine("data: {\"type\":\"sync_status\",\"vaultId\":\"v1\",\"status\":{\"state\":\"conflict\",\"paused\":true,\"intervalSeconds\":300,\"hasRemote\":true,\"ahead\":1,\"behind\":2,\"dirtyCount\":0,\"waitingForTurn\":false,\"conflict\":{\"detectedAt\":1000,\"branch\":\"main\",\"upstream\":\"origin/main\",\"localHeadSha\":\"aaa\",\"remoteSha\":\"bbb\",\"files\":[{\"path\":\"note.md\",\"localStatus\":\"modified\",\"remoteStatus\":\"modified\",\"isBinary\":false}]}}}"))
        let ev = parser.feedLine("")
        if case .syncStatus(let vid, let parsedStatus) = ev {
            XCTAssertEqual(vid, "v1")
            XCTAssertEqual(parsedStatus?.state, .conflict)
            XCTAssertEqual(parsedStatus?.ahead, 1)
            XCTAssertEqual(parsedStatus?.behind, 2)
            XCTAssertEqual(parsedStatus?.conflict?.files.first?.path, "note.md")
        } else {
            XCTFail("Expected syncStatus SSE event, got \(String(describing: ev))")
        }
    }

    @MainActor
    func testStoreGitSyncTransitionsDailyNoteAndCompleteWipeOnLockLogoutSwitchDelete() async {
        let transport = MockPKMHTTPTransport { req in
            let path = req.url?.path ?? ""
            let method = req.httpMethod ?? "GET"

            if path.hasSuffix("/tree") {
                return (Data("""
                {
                  "vault": {
                    "id": "v1",
                    "name": "Knowledge",
                    "isGitRepo": true,
                    "gitBranch": "main",
                    "syncStatus": {
                      "state": "idle",
                      "paused": false,
                      "intervalSeconds": 300,
                      "hasRemote": true,
                      "upstreamRef": "origin/main",
                      "ahead": 1,
                      "behind": 0,
                      "dirtyCount": 0,
                      "lastSyncAt": 1700000000000,
                      "waitingForTurn": false,
                      "conflict": null
                    }
                  },
                  "entries": [
                    { "path": "Daily/2027-01-01.md", "name": "2027-01-01.md", "isDir": false, "kind": "markdown", "mtimeMs": 1000 }
                  ]
                }
                """.utf8), 200)
            }
            if path.hasSuffix("/index/notes") {
                return (Data("""
                {
                  "vaultId": "v1",
                  "notes": [
                    { "path": "Daily/2027-01-01.md", "title": "2027-01-01", "aliases": ["Today"], "tags": ["journal/daily"], "isMarkdown": true, "mtimeMs": 1000 }
                  ]
                }
                """.utf8), 200)
            }
            if path.hasSuffix("/tags") {
                return (Data("""
                {
                  "vaultId": "v1",
                  "tags": [{ "tag": "journal/daily", "count": 1, "directCount": 1, "occurrenceCount": 1 }],
                  "filteredTag": "journal/daily",
                  "matchingPaths": ["Daily/2027-01-01.md"]
                }
                """.utf8), 200)
            }
            if path.hasSuffix("/calendar/periodic-note") && method == "POST" {
                return (Data("""
                {
                  "ok": true,
                  "kind": "daily",
                  "date": "2027-01-01",
                  "path": "Daily/2027-01-01.md",
                  "exists": true,
                  "created": true,
                  "createdFromTemplate": true,
                  "version": "ver_daily_1"
                }
                """.utf8), 201)
            }
            if path.hasSuffix("/note") {
                return (Data("""
                {
                  "path": "Daily/2027-01-01.md",
                  "name": "2027-01-01.md",
                  "content": "# 2027-01-01\\n\\n#journal/daily",
                  "version": "ver_daily_1",
                  "size": 30,
                  "mtimeMs": 1000
                }
                """.utf8), 200)
            }
            if path.hasSuffix("/backlinks") {
                return (Data("""
                {
                  "vaultId": "v1",
                  "targetPath": "Daily/2027-01-01.md",
                  "targetTitle": "2027-01-01",
                  "aliases": [],
                  "linkedCount": 1,
                  "linkedFileCount": 1,
                  "unlinkedCount": 0,
                  "unlinkedFileCount": 0,
                  "linked": [{
                    "sourcePath": "Index.md",
                    "sourceTitle": "Index",
                    "sourceVersion": "v9",
                    "matches": [{ "line": 3, "context": "See [[2027-01-01]]", "matchStart": 4, "matchEnd": 18, "rawText": "[[2027-01-01]]", "syntax": "wikilink", "isEmbed": false }]
                  }],
                  "unlinked": []
                }
                """.utf8), 200)
            }
            if path.hasSuffix("/links") {
                return (Data("""
                { "vaultId": "v1", "targetPath": "Daily/2027-01-01.md", "targetTitle": "2027-01-01", "incoming": [], "outgoing": [] }
                """.utf8), 200)
            }
            if path.hasSuffix("/sync") && method == "POST" {
                return (Data("""
                {
                  "ok": true,
                  "syncStatus": {
                    "state": "conflict",
                    "paused": true,
                    "intervalSeconds": 300,
                    "hasRemote": true,
                    "upstreamRef": "origin/main",
                    "ahead": 1,
                    "behind": 1,
                    "dirtyCount": 0,
                    "lastSyncAt": 1700000000000,
                    "waitingForTurn": false,
                    "conflict": {
                      "detectedAt": 1700000050000,
                      "branch": "main",
                      "upstream": "origin/main",
                      "localHeadSha": "aaaa1111",
                      "remoteSha": "bbbb2222",
                      "files": [{ "path": "Daily/2027-01-01.md", "localStatus": "modified", "remoteStatus": "modified", "isBinary": false }]
                    }
                  }
                }
                """.utf8), 200)
            }
            if path.hasSuffix("/sync/conflicts") {
                return (Data("""
                {
                  "vaultId": "v1",
                  "conflict": {
                    "detectedAt": 1700000050000,
                    "branch": "main",
                    "upstream": "origin/main",
                    "localHeadSha": "aaaa1111",
                    "remoteSha": "bbbb2222",
                    "files": [{ "path": "Daily/2027-01-01.md", "localStatus": "modified", "remoteStatus": "modified", "isBinary": false }]
                  },
                  "files": [{ "path": "Daily/2027-01-01.md", "localStatus": "modified", "remoteStatus": "modified", "isBinary": false }]
                }
                """.utf8), 200)
            }
            if path.hasSuffix("/vaults/v1") && method == "PATCH" {
                return (Data("""
                {
                  "id": "v1",
                  "name": "Knowledge",
                  "isGitRepo": true,
                  "gitBranch": "main",
                  "syncStatus": {
                    "state": "paused",
                    "paused": true,
                    "intervalSeconds": 300,
                    "hasRemote": true,
                    "ahead": 0,
                    "behind": 0,
                    "dirtyCount": 0,
                    "waitingForTurn": false,
                    "conflict": null
                  }
                }
                """.utf8), 200)
            }
            return (Data("{}".utf8), 404)
        }

        let client = NativeNotesClient(
            transport: transport,
            cookieProvider: MockPKMCookieProvider(cookie: "pocketagent_sid=ok")
        )
        let store = NativeNotesBrowserStore(service: client)

        await store.openVault(profile: profile, vaultID: "v1", vaultName: "Knowledge", hostID: nil, isOnline: true)
        XCTAssertEqual(store.syncStatus?.ahead, 1)
        XCTAssertEqual(store.vaultIndexNotes.count, 1)

        // Open today's daily note & verify creation + native open + recents tracking.
        let daily = await store.openTodayDailyNote(profile: profile, isOnline: true)
        XCTAssertEqual(daily?.path, "Daily/2027-01-01.md")
        XCTAssertEqual(store.activeDocument?.path, "Daily/2027-01-01.md")
        XCTAssertEqual(store.recentNotePaths, ["Daily/2027-01-01.md"])

        // Load backlinks & jump to tag.
        await store.loadBacklinksAndLinks(profile: profile, notePath: "Daily/2027-01-01.md", isOnline: true)
        XCTAssertEqual(store.backlinksSnapshot?.linkedCount, 1)

        await store.jumpToTagFilter("#journal/daily", profile: profile, isOnline: true)
        XCTAssertEqual(store.sidebarMode, .tags)
        XCTAssertEqual(store.selectedTagFilter, "journal/daily")
        XCTAssertEqual(store.selectedTagMatchingPaths, ["Daily/2027-01-01.md"])

        // Trigger Sync Now -> transitions to conflict and loads conflicts snapshot.
        let afterSync = await store.triggerSyncNow(profile: profile, isOnline: true)
        XCTAssertEqual(afterSync?.state, .conflict)
        XCTAssertEqual(store.syncConflicts?.files.first?.path, "Daily/2027-01-01.md")

        // Toggle pause updates state via PATCH.
        let afterPause = await store.toggleSyncPaused(profile: profile, isOnline: true)
        XCTAssertEqual(afterPause?.paused, true)

        // App Lock wipes ALL in-memory PKM & Sync state immediately.
        store.setLocked(true)
        XCTAssertNil(store.backlinksSnapshot)
        XCTAssertNil(store.localLinksSnapshot)
        XCTAssertTrue(store.vaultTags.isEmpty)
        XCTAssertNil(store.selectedTagFilter)
        XCTAssertTrue(store.selectedTagMatchingPaths.isEmpty)
        XCTAssertTrue(store.vaultIndexNotes.isEmpty)
        XCTAssertTrue(store.recentNotePaths.isEmpty)
        XCTAssertNil(store.syncStatus)
        XCTAssertNil(store.syncConflicts)
        XCTAssertEqual(store.sidebarMode, .files)

        // Unlock, repopulate, verify logout / server switch / server delete wipe too.
        store.setLocked(false)
        await store.openVault(profile: profile, vaultID: "v1", vaultName: "Knowledge", hostID: nil, isOnline: true)
        XCTAssertNotNil(store.syncStatus)
        store.setAuthenticated(false)
        XCTAssertNil(store.syncStatus)
        XCTAssertTrue(store.vaultIndexNotes.isEmpty)

        store.setAuthenticated(true)
        await store.openVault(profile: profile, vaultID: "v1", vaultName: "Knowledge", hostID: nil, isOnline: true)
        store.handleServerSwitched()
        XCTAssertNil(store.syncStatus)
        XCTAssertTrue(store.recentNotePaths.isEmpty)

        await store.openVault(profile: profile, vaultID: "v1", vaultName: "Knowledge", hostID: nil, isOnline: true)
        store.handleServerDeleted()
        XCTAssertNil(store.syncStatus)
    }

    @MainActor
    func testDailyNoteDispatchUsesPooledStoreOnIPadAndFallbackStoreOnIPhone() async throws {
        struct StubCookieProvider: SessionCookieProvider {
            func cookieHeader(for url: URL) async -> String? { "pocketagent_sid=tok" }
        }
        let cacheDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("PA458DailyDispatch-\(UUID().uuidString)", isDirectory: true)
        let cacheSuite = "PA458DailyDispatch.\(UUID().uuidString)"
        let cacheDefaults = UserDefaults(suiteName: cacheSuite)!
        let cache = OfflineNotesCache(rootDirectoryURL: cacheDir, defaults: cacheDefaults)

        let routerSuite = "PA458Router.\(UUID().uuidString)"
        let routerDefaults = UserDefaults(suiteName: routerSuite)!
        let router = FastPathRouter(defaults: routerDefaults, defaultEnabled: true)
        let tabStore = MacSessionTabStore(
            cookieProvider: StubCookieProvider(),
            offlineNotesCache: cache,
            isLocked: false,
            networkOnlineProvider: { true }
        )
        let vaults = [
            FleetVaultItem(vaultID: "v1", name: "Personal", hostID: nil),
            FleetVaultItem(vaultID: "v2", name: "Work", hostID: nil),
        ]

        // 1. iPad wide shell (`useSessionTabPool == true`): opens permanent Notes tab in tabStore
        //    and queues daily note on the exact pooled store rendered by IPadWideShellView.
        let chatTarget = FastPathTargetSelection.codingSession(
            sessionID: "sess-1",
            hostID: nil,
            title: "Backend",
            agentDisplayName: "Claude",
            cwd: "/repo",
            isLive: true
        )
        _ = tabStore.openPermanent(chatTarget)
        router.selectNativeTarget(chatTarget)

        let ipadDispatch = NativeDailyNoteRoutingPolicy.dispatchNativeDailyNote(
            isFastPathEnabled: true,
            isLocked: false,
            useSessionTabPool: true,
            sessionTabStore: tabStore,
            fastPathRouter: router,
            availableVaults: vaults
        )
        XCTAssertNotNil(ipadDispatch)
        XCTAssertEqual(ipadDispatch?.usedSessionTabPool, true)
        XCTAssertEqual(ipadDispatch?.target.vaultID, "v1")
        let renderedWideStore = tabStore.notesStore(for: ipadDispatch!.vaultSelection.id)
        XCTAssertTrue(ipadDispatch!.notesStore === renderedWideStore)
        XCTAssertFalse(renderedWideStore === tabStore.fallbackNotesStore)
        XCTAssertEqual(tabStore.activeTarget, ipadDispatch?.vaultSelection)
        XCTAssertEqual(router.selectedTarget, ipadDispatch?.vaultSelection)
        XCTAssertTrue(renderedWideStore.consumePendingDailyNote(vaultID: "v1", hostID: nil))
        XCTAssertFalse(tabStore.fallbackNotesStore.consumePendingDailyNote(vaultID: "v1", hostID: nil))

        // 2. iPad with Vault B ("v2") active in the tab pool: reads activeVault from the active
        //    pooled tab (picking "v2" even though "v1" is first in availableVaults) and bumps nonce.
        let vaultBTarget = FastPathTargetSelection.notesVault(vaultID: "v2", hostID: nil, name: "Work")
        _ = tabStore.openPermanent(vaultBTarget)
        let vaultBStore = tabStore.notesStore(for: vaultBTarget.id)
        let nonceBefore = vaultBStore.openNoteRequestNonce

        let activeTabDispatch = NativeDailyNoteRoutingPolicy.dispatchNativeDailyNote(
            isFastPathEnabled: true,
            isLocked: false,
            useSessionTabPool: true,
            sessionTabStore: tabStore,
            fastPathRouter: router,
            availableVaults: vaults
        )
        XCTAssertEqual(activeTabDispatch?.target.vaultID, "v2")
        XCTAssertTrue(activeTabDispatch?.notesStore === vaultBStore)
        XCTAssertGreaterThan(vaultBStore.openNoteRequestNonce, nonceBefore)
        XCTAssertTrue(vaultBStore.consumePendingDailyNote(vaultID: "v2", hostID: nil))
        XCTAssertFalse(tabStore.fallbackNotesStore.consumePendingDailyNote(vaultID: "v2", hostID: nil))

        // 3. iPhone fallback (`useSessionTabPool == false`): targets fallbackNotesStore without
        //    mutating pooled stores.
        let phoneRouterDefaults = UserDefaults(suiteName: "PA458PhoneRouter.\(UUID().uuidString)")!
        let phoneRouter = FastPathRouter(defaults: phoneRouterDefaults, defaultEnabled: true)
        let phoneDispatch = NativeDailyNoteRoutingPolicy.dispatchNativeDailyNote(
            isFastPathEnabled: true,
            isLocked: false,
            useSessionTabPool: false,
            sessionTabStore: tabStore,
            fastPathRouter: phoneRouter,
            availableVaults: vaults
        )
        XCTAssertNotNil(phoneDispatch)
        XCTAssertEqual(phoneDispatch?.usedSessionTabPool, false)
        XCTAssertTrue(phoneDispatch?.notesStore === tabStore.fallbackNotesStore)
        XCTAssertTrue(tabStore.fallbackNotesStore.consumePendingDailyNote(vaultID: "v1", hostID: nil))
        XCTAssertFalse(renderedWideStore.consumePendingDailyNote(vaultID: "v1", hostID: nil))

        // 4. App Lock fails closed without mutating stores.
        let lockedDispatch = NativeDailyNoteRoutingPolicy.dispatchNativeDailyNote(
            isFastPathEnabled: true,
            isLocked: true,
            useSessionTabPool: true,
            sessionTabStore: tabStore,
            fastPathRouter: router,
            availableVaults: vaults
        )
        XCTAssertNil(lockedDispatch)
        XCTAssertFalse(vaultBStore.consumePendingDailyNote(vaultID: "v2", hostID: nil))
        XCTAssertFalse(tabStore.fallbackNotesStore.consumePendingDailyNote(vaultID: "v1", hostID: nil))
    }
}
