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
}
