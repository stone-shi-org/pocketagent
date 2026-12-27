import XCTest
@testable import PocketAgentCore
#if canImport(UIKit)
@testable import PocketAgentUI
#endif

final class CommandPaletteTests: XCTestCase {
    func testFuzzyRankingPrioritizesExactPrefixAcronymSubstringSubsequenceAndSubtitle() {
        let items: [CommandPaletteItem] = [
            CommandPaletteItem(id: "subseq", kind: .note, title: "Quarter Metrics Check", route: "#/notes/v1/qmc.md"),
            CommandPaletteItem(id: "sub", kind: .note, title: "Daily Quick Capture Notes", route: "#/notes/v1/dqc.md"),
            CommandPaletteItem(id: "prefix", kind: .action, title: "Quick Capture Now", route: "#/"),
            CommandPaletteItem(id: "exact", kind: .action, title: "Quick Capture", route: "#/"),
            CommandPaletteItem(id: "subtitle", kind: .session, title: "Alpha Session", subtitle: "Quick Capture helper", route: "#/s/1"),
        ]

        let ranked = CommandPaletteFuzzyMatcher.rank(items: items, query: "quick capture")
        XCTAssertEqual(ranked.map(\.item.id), ["exact", "prefix", "sub", "subtitle"])

        // Acronym / subsequence query "qc" matches word-boundary "Quick Capture" first.
        let acronym = CommandPaletteFuzzyMatcher.rank(items: items, query: "qc")
        XCTAssertEqual(acronym.first?.item.id, "exact")
        XCTAssertTrue(acronym.contains { $0.item.id == "subseq" })

        // Diacritic and case insensitivity.
        let accented = [
            CommandPaletteItem(id: "n1", kind: .note, title: "Café Architecture", route: "#/notes/v1/cafe.md"),
            CommandPaletteItem(id: "n2", kind: .note, title: "Other Note", route: "#/notes/v1/other.md"),
        ]
        let folded = CommandPaletteFuzzyMatcher.rank(items: accented, query: "cafe")
        XCTAssertEqual(folded.map(\.item.id), ["n1"])

        // Multi-token search across title + kind label.
        let multi = CommandPaletteFuzzyMatcher.rank(items: items, query: "alpha session")
        XCTAssertEqual(multi.map(\.item.id), ["subtitle"])

        // Empty query preserves curated input order and enforces display cap.
        let many = (0..<60).map { idx in
            CommandPaletteItem(id: "item-\(idx)", kind: .note, title: "Note \(idx)", route: "#/notes/v1/\(idx).md")
        }
        let defaultRanked = CommandPaletteFuzzyMatcher.rank(items: many, query: "", limit: 25)
        XCTAssertEqual(defaultRanked.count, 25)
        XCTAssertEqual(defaultRanked.first?.item.id, "item-0")
    }

    func testValidatorSkipsInvalidItemsPerEntryAndRejectsDisallowedFieldsAndItemCap() throws {
        // Mixed batch: valid items survive alongside bad route, secret title, multi-line title, unknown kind, and duplicate ID.
        let rawBatch: [String: Any] = [
            "type": "syncCommandPaletteIndex",
            "serverId": "srv-1",
            "items": [
                ["id": "host:1", "kind": "host", "title": "Home Server", "subtitle": "LAN", "route": "#/h/homesrv"],
                ["id": "bad-kind", "kind": "secret_kind", "title": "Skip Me", "route": "#/agents"],
                ["id": "bad-secret", "kind": "note", "title": "Token pah_0123456789abcdef", "route": "#/notes/v1/t.md"],
                ["id": "bad-multiline", "kind": "note", "title": "Line 1\nLine 2", "route": "#/notes/v1/m.md"],
                ["id": "bad-route", "kind": "note", "title": "Evil", "route": "javascript:alert(1)"],
                ["id": "bad-query", "kind": "note", "title": "Leak", "route": "#/notes/v1/a.md?token=abc"],
                ["id": "bad-sub", "kind": "session", "title": "Good Title", "subtitle": "Bearer sk-12345678901234567890", "route": "#/s/1"],
                ["id": "host:1", "kind": "host", "title": "Duplicate Ignored", "route": "#/h/dup"],
                ["id": "note:2", "kind": "note", "title": "Knowledge Studio 🚀", "subtitle": "ML Vault", "route": "#/notes/v1/ML.md"],
            ],
        ]
        let decoded = try CommandPaletteRequestValidator.decodeRequest(from: rawBatch)
        XCTAssertEqual(decoded.serverId, "srv-1")
        XCTAssertEqual(decoded.items.map(\.id), ["host:1", "note:2"])
        XCTAssertEqual(decoded.items[1].title, "Knowledge Studio 🚀")

        // Disallowed sensitive keys fail closed on envelope and item level.
        for forbiddenKey in ["body", "markdown", "transcript", "terminalOutput", "secret", "token"] {
            let badItem: [String: Any] = [
                "type": "syncCommandPaletteIndex",
                "serverId": "srv-1",
                "items": [
                    ["id": "n1", "kind": "note", "title": "Safe", "route": "#/notes/v1/a.md", forbiddenKey: "sensitive"],
                ],
            ]
            XCTAssertThrowsError(try CommandPaletteRequestValidator.decodeRequest(from: badItem)) { error in
                XCTAssertEqual(error as? BridgeMessageError, .disallowedField(forbiddenKey))
            }
        }

        // Batch exceeding maxItemsPerSync (150) is rejected.
        let oversizedItems = (0..<(CommandPaletteLimits.maxItemsPerSync + 1)).map { idx -> [String: Any] in
            ["id": "n-\(idx)", "kind": "note", "title": "Note \(idx)", "route": "#/notes/v1/\(idx).md"]
        }
        XCTAssertThrowsError(try CommandPaletteRequestValidator.decodeRequest(from: [
            "type": "syncCommandPaletteIndex",
            "serverId": "srv-1",
            "items": oversizedItems,
        ])) { error in
            XCTAssertEqual(error as? BridgeMessageError, .invalidField("items"))
        }
    }

    func testValidatorEnforcesEmojiAndSurrogateScalarBoundariesOnTitle() throws {
        // 120 supplementary-plane emoji scalars must pass cleanly.
        let maxEmojiTitle = String(repeating: "🚀", count: CommandPaletteLimits.maxTitleLength)
        let okReq = try CommandPaletteRequestValidator.decodeRequest(from: [
            "type": "syncCommandPaletteIndex",
            "serverId": "srv-1",
            "items": [
                ["id": "emoji-ok", "kind": "note", "title": maxEmojiTitle, "route": "#/notes/v1/emoji.md"],
                ["id": "emoji-over", "kind": "note", "title": maxEmojiTitle + "🚀", "route": "#/notes/v1/over.md"],
            ],
        ])
        XCTAssertEqual(okReq.items.map(\.id), ["emoji-ok"])
    }

    func testMemoryOnlyIndexStateAppLockDeferralAndLogoutSwitchWipe() {
        var state = CommandPaletteIndexState(isLocked: false)
        let req1 = CommandPaletteSyncRequest(
            serverId: "srv-a",
            items: [
                CommandPaletteItem(id: "s1", kind: .session, title: "Fix iOS build", route: "#/s/1"),
                CommandPaletteItem(id: "n1", kind: .note, title: "Transformer Notes", route: "#/notes/v1/t.md"),
            ]
        )

        // Unlocked: applied immediately.
        XCTAssertTrue(state.receiveSync(req1, forServerID: "srv-a"))
        XCTAssertEqual(state.visibleItems(forServerID: "srv-a").count, 2)

        // Locked: nothing exposed while locked; incoming sync deferred in memory only.
        XCTAssertFalse(state.setLocked(true))
        XCTAssertTrue(state.visibleItems(forServerID: "srv-a").isEmpty)

        let req2 = CommandPaletteSyncRequest(
            serverId: "srv-a",
            items: [CommandPaletteItem(id: "a1", kind: .agent, title: "Research Assistant", route: "#/planner/c1")]
        )
        XCTAssertFalse(state.receiveSync(req2, forServerID: "srv-a"))
        XCTAssertEqual(state.pendingServerCount, 1)
        XCTAssertTrue(state.visibleItems(forServerID: "srv-a").isEmpty)

        // Unlock drains deferred latest-wins sync and signals resync.
        XCTAssertTrue(state.setLocked(false))
        XCTAssertEqual(state.pendingServerCount, 0)
        XCTAssertEqual(state.visibleItems(forServerID: "srv-a").map(\.id), ["a1"])

        // Logout clears BOTH active items and any pending buffer even if locked.
        _ = state.setLocked(true)
        state.deferSync(req1, forServerID: "srv-a")
        XCTAssertEqual(state.pendingServerCount, 1)
        state.handleLogout(serverID: "srv-a")
        XCTAssertEqual(state.pendingServerCount, 0)
        _ = state.setLocked(false)
        XCTAssertTrue(state.visibleItems(forServerID: "srv-a").isEmpty)
        // Logged-out server rejects further syncs until handleLogin.
        XCTAssertFalse(state.receiveSync(req1, forServerID: "srv-a"))
        state.handleLogin(serverID: "srv-a")
        XCTAssertTrue(state.receiveSync(req1, forServerID: "srv-a"))
        XCTAssertEqual(state.visibleItems(forServerID: "srv-a").count, 2)

        // Server switch wipes previous server's in-memory index immediately.
        state.handleServerSwitched(fromServerID: "srv-a")
        XCTAssertTrue(state.visibleItems(forServerID: "srv-a").isEmpty)
    }

    #if canImport(UIKit)
    @MainActor
    func testCommandPaletteStoreSearchObeysAppLockAndBuiltInActions() throws {
        let store = CommandPaletteStore()
        let profileA = try ServerProfile(name: "Home Hub", urlString: "https://hub.example.com", kind: .hub)
        let profileB = try ServerProfile(name: "Work Mac", urlString: "https://work.example.com", kind: .standalone)

        store.syncWebItems(
            CommandPaletteSyncRequest(
                serverId: profileA.id.uuidString.lowercased(),
                items: [
                    CommandPaletteItem(id: "host:dev", kind: .host, title: "dev01", route: "#/h/dev01"),
                    CommandPaletteItem(id: "note:ml", kind: .note, title: "Backprop Notes", route: "#/notes/v1/bp.md"),
                ]
            ),
            for: profileA,
            isLocked: false
        )

        let unlocked = store.search(
            query: "",
            activeProfile: profileA,
            allProfiles: [profileA, profileB],
            isMultiWindowSupported: true,
            hasOfflineNotes: true,
            isLocked: false
        )
        XCTAssertTrue(unlocked.contains { $0.builtInAction == .globalSearch })
        XCTAssertTrue(unlocked.contains { $0.builtInAction == .quickCapture })
        XCTAssertTrue(unlocked.contains { $0.builtInAction == .switchServer })
        XCTAssertTrue(unlocked.contains { $0.builtInAction == .newWindow })
        XCTAssertTrue(unlocked.contains { $0.builtInAction == .openApprovals })
        XCTAssertTrue(unlocked.contains { $0.builtInAction == .openOfflineReader })
        XCTAssertTrue(unlocked.contains { $0.id == "note:ml" })
        XCTAssertTrue(unlocked.contains { $0.serverProfileID == profileB.id })

        // Locked returns strictly zero results.
        store.setLocked(true)
        let locked = store.search(
            query: "Backprop",
            activeProfile: profileA,
            allProfiles: [profileA, profileB],
            isMultiWindowSupported: true,
            hasOfflineNotes: true
        )
        XCTAssertTrue(locked.isEmpty)

        // Logout wipes active server items even after unlock.
        store.setLocked(false)
        store.handleLogout(for: profileA)
        let afterLogout = store.search(
            query: "Backprop",
            activeProfile: profileA,
            allProfiles: [profileA, profileB],
            isMultiWindowSupported: false,
            hasOfflineNotes: false
        )
        XCTAssertFalse(afterLogout.contains { $0.id == "note:ml" })
    }
    #endif
}
