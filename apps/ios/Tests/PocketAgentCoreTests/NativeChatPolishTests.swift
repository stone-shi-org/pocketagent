import Foundation
@testable import PocketAgentCore
import XCTest

final class NativeChatPolishTests: XCTestCase {
    func testMarkdownParserChatModePreservesLeadingDividerAndObsidianSyntax() {
        let md = """
        ---

        ### iPhone / iPad

        See #1 and [[not-a-wikilink]] and `inline code`.

        1. First step
          - Nested bullet A
          - Nested bullet B
        2. Second step

        > Quoted note

        | Col A | Col B |
        | --- | ---: |
        | foo | 42 |

        ```swift
        let x = 1
        ```
        """

        let doc = NativeNoteMarkdownParser.parse(md, parseFrontmatter: false, parseObsidianInline: false)
        XCTAssertTrue(doc.frontmatter.properties.isEmpty)

        guard case .divider = doc.blocks.first else {
            return XCTFail("Expected leading --- to stay .divider in chat mode, got \(String(describing: doc.blocks.first))")
        }

        let hasHeading3 = doc.blocks.contains { block in
            if case .heading(3, "iPhone / iPad", _) = block { return true }
            return false
        }
        XCTAssertTrue(hasHeading3, "Expected level-3 heading to be parsed")

        let hasLiteralParagraph = doc.blocks.contains { block in
            if case .paragraph(let segments) = block {
                return segments == [.text("See #1 and [[not-a-wikilink]] and `inline code`.")]
            }
            return false
        }
        XCTAssertTrue(hasLiteralParagraph, "Expected #1 and [[not-a-wikilink]] to remain literal text")

        let nestedBullets = doc.blocks.compactMap { block -> (String, Int)? in
            if case .bulletItem(let segs, let indent) = block,
               case .text(let t)? = segs.first {
                return (t, indent)
            }
            return nil
        }
        XCTAssertEqual(nestedBullets.count, 2)
        XCTAssertGreaterThanOrEqual(nestedBullets[0].1, 1)

        XCTAssertTrue(doc.blocks.contains { if case .table = $0 { return true }; return false })
        XCTAssertTrue(doc.blocks.contains { if case .blockquote = $0 { return true }; return false })
        XCTAssertTrue(doc.blocks.contains { if case .codeBlock("swift", _) = $0 { return true }; return false })
    }

    func testPlannerChatPartitionHandlesCronAncestorsCyclesHostsAndPins() {
        let regular = FleetPlannerChatItem(chatID: "c1", hostID: "h1", workspaceName: "Default", title: "Normal")
        let cronRoot = FleetPlannerChatItem(chatID: "c2", hostID: "h1", workspaceName: "Default", title: "Nightly", cronJobID: "job-1")
        let cronChild = FleetPlannerChatItem(chatID: "c3", hostID: "h1", workspaceName: "Default", title: "Subagent", parentChatID: "c2")
        let pinnedCron = FleetPlannerChatItem(chatID: "c4", hostID: "h1", workspaceName: "Default", title: "Pinned Job", pinned: true, cronJobID: "job-2")
        let otherHostSameParent = FleetPlannerChatItem(chatID: "c3", hostID: "h2", workspaceName: "Default", title: "Other Host", parentChatID: "c2")
        let cycleA = FleetPlannerChatItem(chatID: "cy1", hostID: "h1", workspaceName: "Default", parentChatID: "cy2")
        let cycleB = FleetPlannerChatItem(chatID: "cy2", hostID: "h1", workspaceName: "Default", parentChatID: "cy1")
        let all = [regular, cronRoot, cronChild, pinnedCron, otherHostSameParent, cycleA, cycleB]

        let full = FleetPlannerChatItem.partition(visible: all, all: all)
        XCTAssertEqual(full.regular.map(\.id), [regular.id, pinnedCron.id, otherHostSameParent.id, cycleA.id, cycleB.id])
        XCTAssertEqual(full.scheduled.map(\.id), [cronRoot.id, cronChild.id])

        // Even if search hides cronRoot, cronChild remains classified as scheduled via `all`.
        let filtered = FleetPlannerChatItem.partition(visible: [cronChild, regular], all: all)
        XCTAssertEqual(filtered.regular.map(\.id), [regular.id])
        XCTAssertEqual(filtered.scheduled.map(\.id), [cronChild.id])
    }

    func testTurnGrouperPreservesPreambleTurnsAndOrder() {
        let notice = NativeChatTimelineItem.notice(id: "n0", level: "info", text: "Connected")
        let u1 = NativeChatTimelineItem.message(id: "u1", role: .user, text: "Hello", attachmentNames: [], isStreaming: false, isInterim: false)
        let a1 = NativeChatTimelineItem.message(id: "a1", role: .assistant, text: "Hi", attachmentNames: [], isStreaming: false, isInterim: false)
        let u2 = NativeChatTimelineItem.message(id: "u2", role: .user, text: "Next", attachmentNames: [], isStreaming: false, isInterim: false)
        let a2 = NativeChatTimelineItem.message(id: "a2", role: .assistant, text: "Sure", attachmentNames: [], isStreaming: false, isInterim: false)

        let groups = NativeChatTurnGrouper.group([notice, u1, a1, u2, a2])
        XCTAssertEqual(groups.count, 3)
        XCTAssertNil(groups[0].promptItem)
        XCTAssertEqual(groups[0].bodyItems.map(\.id), [notice.id])
        XCTAssertEqual(groups[1].promptItem?.id, u1.id)
        XCTAssertEqual(groups[1].bodyItems.map(\.id), [a1.id])
        XCTAssertEqual(groups[2].promptItem?.id, u2.id)
        XCTAssertEqual(groups[2].bodyItems.map(\.id), [a2.id])
        XCTAssertEqual(NativeChatTurnGrouper.group([]), [])
    }

    func testDeduplicateSessionsCollapsesAndPreservesPins() {
        func make(
            id: String,
            conv: String? = nil,
            host: String? = "h1",
            status: String = "killed",
            isLive: Bool = false,
            pinned: Bool = false,
            adopted: Bool = false,
            updatedAt: Int64 = 100,
            adoptTarget: String? = nil,
            resuming: Bool = false
        ) -> FleetSessionItem {
            FleetSessionItem(
                sessionID: id,
                conversationID: conv,
                hostID: host,
                title: id,
                agent: adopted ? "shell" : "agy",
                agentDisplayName: adopted ? "Shell" : "Antigravity CLI",
                cwd: "/repo",
                workspaceLabel: "repo",
                transport: adopted ? .terminal : .structured,
                status: status,
                isLive: isLive,
                isBusy: false,
                pinned: pinned,
                adopted: adopted,
                updatedAtMs: updatedAt,
                adoptTargetID: adoptTarget,
                isResuming: resuming
            )
        }

        // 1. Live row beats newer killed row; pin from superseded row carries over.
        let c1Old = make(id: "s1", conv: "conv-1", status: "killed", pinned: true, updatedAt: 500)
        let c1Live = make(id: "s2", conv: "conv-1", status: "running", isLive: true, pinned: false, updatedAt: 200)
        let c1Older = make(id: "s0", conv: "conv-1", status: "exited", pinned: false, updatedAt: 100)

        // 2. Multiple terminal rows pick newest updatedAtMs; exact tie picks higher sessionID deterministically.
        let c2A = make(id: "a", conv: "conv-2", status: "killed", updatedAt: 300)
        let c2B = make(id: "b", conv: "conv-2", status: "error", updatedAt: 300)
        let c2Old = make(id: "z", conv: "conv-2", status: "killed", updatedAt: 100)

        // 3. Resuming terminal row beats newer non-resuming terminal row.
        let c3Resuming = make(id: "r1", conv: "conv-3", status: "killed", updatedAt: 100, resuming: true)
        let c3Dead = make(id: "r2", conv: "conv-3", status: "interrupted", updatedAt: 900, resuming: false)

        // 4. Adopted tmux panes collapse by adoptTargetID; non-adopted rows with same target do not.
        let adOld = make(id: "sh1", status: "exited", pinned: true, adopted: true, updatedAt: 100, adoptTarget: "pane-9")
        let adLive = make(id: "sh2", status: "running", isLive: true, adopted: true, updatedAt: 50, adoptTarget: "pane-9")
        let nonAd1 = make(id: "na1", status: "exited", adopted: false, updatedAt: 100, adoptTarget: "pane-9")
        let nonAd2 = make(id: "na2", status: "exited", adopted: false, updatedAt: 200, adoptTarget: "pane-9")

        // 5. Ungrouped rows (nil or whitespace-only conversationID) pass through unchanged.
        let ug1 = make(id: "u1", conv: nil)
        let ug2 = make(id: "u2", conv: "   ")

        // 6. Same conversationID on distinct hosts (and local nil) never collide.
        let otherHost = make(id: "oh", conv: "conv-1", host: "h2", status: "killed", updatedAt: 999)
        let localHost = make(id: "lh", conv: "conv-1", host: nil, status: "killed", updatedAt: 999)

        let input = [
            c1Old, c1Live, c1Older,
            c2A, c2B, c2Old,
            c3Resuming, c3Dead,
            adOld, adLive, nonAd1, nonAd2,
            ug1, ug2,
            otherHost, localHost,
        ]
        let deduped = NativeFleetClient.deduplicateSessions(input)
        let byID = Dictionary(uniqueKeysWithValues: deduped.map { ($0.sessionID, $0) })

        XCTAssertEqual(
            Set(deduped.map(\.sessionID)),
            Set(["s2", "b", "r1", "sh2", "na1", "na2", "u1", "u2", "oh", "lh"])
        )
        XCTAssertTrue(byID["s2"]?.pinned == true)
        XCTAssertTrue(byID["sh2"]?.pinned == true)
        XCTAssertFalse(byID["oh"]?.pinned == true)
        XCTAssertFalse(byID["lh"]?.pinned == true)

        // Exact tie stays deterministic regardless of input ordering.
        let reversedTie = NativeFleetClient.deduplicateSessions([c2B, c2A])
        XCTAssertEqual(reversedTie.map(\.sessionID), ["b"])
    }

    func testSessionRowFormatterPathsAgentsTimeAndDisclosure() throws {
        // Smart auto-approve disclosure
        XCTAssertEqual(FleetSessionRowFormatter.autoApproveDisclosure(flags: []), .none)
        XCTAssertEqual(FleetSessionRowFormatter.autoApproveDisclosure(flags: [false, false]), .none)
        XCTAssertEqual(FleetSessionRowFormatter.autoApproveDisclosure(flags: [true, true]), .sectionHeader)
        XCTAssertEqual(FleetSessionRowFormatter.autoApproveDisclosure(flags: [true, false]), .perRow)

        // Basename + collision disambiguation (repeated same path does NOT disambiguate)
        let labels = FleetSessionRowFormatter.shortWorkspaceLabels(for: [
            "/data/homes/stoneshi/src/agents-remote-control",
            "/data/homes/stoneshi/src/agents-remote-control/",
            "/data/a/repo",
            "/data/b/repo",
            "C:\\work\\win-app\\",
            "~",
            "/",
            "",
        ])
        XCTAssertEqual(labels["/data/homes/stoneshi/src/agents-remote-control"], "agents-remote-control")
        XCTAssertEqual(labels["/data/homes/stoneshi/src/agents-remote-control/"], "agents-remote-control")
        XCTAssertEqual(labels["/data/a/repo"], "a/repo")
        XCTAssertEqual(labels["/data/b/repo"], "b/repo")
        XCTAssertEqual(labels["C:\\work\\win-app\\"], "win-app")
        XCTAssertEqual(labels["~"], "~")
        XCTAssertEqual(labels["/"], "/")
        XCTAssertEqual(labels[""], "")

        // Short agent names
        XCTAssertEqual(FleetSessionRowFormatter.shortAgentName(agent: "agy", displayName: "Antigravity CLI"), "Antigravity")
        XCTAssertEqual(FleetSessionRowFormatter.shortAgentName(agent: "claude", displayName: "Claude Code"), "Claude")
        XCTAssertEqual(FleetSessionRowFormatter.shortAgentName(agent: "custom", displayName: "Acme CLI"), "Acme")
        XCTAssertEqual(
            FleetSessionRowFormatter.sessionSubtitle(
                shortWorkspace: "agents-remote-control",
                agent: "agy",
                displayName: "Antigravity CLI"
            ),
            "agents-remote-control · Antigravity"
        )
        XCTAssertEqual(
            FleetSessionRowFormatter.sessionSubtitle(shortWorkspace: "", agent: "claude", displayName: "Claude Code"),
            "Claude"
        )

        // Compact relative time (UTC: 2026-06-15T12:00:00Z = 1781524800000)
        let utc = try XCTUnwrap(TimeZone(secondsFromGMT: 0))
        let nowMs: Int64 = 1_781_524_800_000
        XCTAssertEqual(FleetSessionRowFormatter.compactRelativeTime(fromMs: 0, nowMs: nowMs, timeZone: utc), "")
        XCTAssertEqual(FleetSessionRowFormatter.compactRelativeTime(fromMs: nowMs - 10_000, nowMs: nowMs, timeZone: utc), "now")
        XCTAssertEqual(FleetSessionRowFormatter.compactRelativeTime(fromMs: nowMs + 5_000, nowMs: nowMs, timeZone: utc), "now")
        XCTAssertEqual(FleetSessionRowFormatter.compactRelativeTime(fromMs: nowMs - 5 * 60_000, nowMs: nowMs, timeZone: utc), "5m")
        XCTAssertEqual(FleetSessionRowFormatter.compactRelativeTime(fromMs: nowMs - 3 * 3_600_000, nowMs: nowMs, timeZone: utc), "3h")
        XCTAssertEqual(FleetSessionRowFormatter.compactRelativeTime(fromMs: 1_781_524_800_000 - 4 * 86_400_000, nowMs: nowMs, timeZone: utc), "4d")
        XCTAssertEqual(FleetSessionRowFormatter.compactRelativeTime(fromMs: nowMs - 10 * 86_400_000, nowMs: nowMs, timeZone: utc), "Jun 5")
        XCTAssertEqual(FleetSessionRowFormatter.compactRelativeTime(fromMs: nowMs - 400 * 86_400_000, nowMs: nowMs, timeZone: utc), "May 2025")

        // Host menu label & tooltip
        let host = FleetHostItem(
            id: "h1",
            label: "Agent 02",
            baseUrl: "https://h1",
            enabled: true,
            isDefault: true,
            online: true,
            runningCount: 2,
            pendingApprovalsCount: 1
        )
        XCTAssertEqual(FleetSessionRowFormatter.hostMenuLabel(for: host), "Agent 02 · Default · 2 running · 1 pending")
        let offlineHost = FleetHostItem(
            id: "h2",
            label: "MBP",
            baseUrl: "https://h2",
            enabled: true,
            isDefault: false,
            online: false,
            runningCount: 0,
            pendingApprovalsCount: 0
        )
        XCTAssertEqual(FleetSessionRowFormatter.hostMenuLabel(for: offlineHost), "MBP · Offline")

        let sess = FleetSessionItem(
            sessionID: "s1",
            title: "Build fix",
            agent: "agy",
            agentDisplayName: "Antigravity CLI",
            cwd: "/data/homes/stoneshi/src/bamboo-notifier",
            workspaceLabel: "/data/homes/stoneshi/src/bamboo-notifier",
            transport: .structured,
            status: "running",
            isLive: true,
            isBusy: false,
            skipPermissionsEnabled: true,
            model: "Gemini Neon Next"
        )
        XCTAssertEqual(
            FleetSessionRowFormatter.sessionTooltip(for: sess),
            "Build fix\n/data/homes/stoneshi/src/bamboo-notifier\nAntigravity CLI · Gemini Neon Next · Auto-approve"
        )
    }
}
