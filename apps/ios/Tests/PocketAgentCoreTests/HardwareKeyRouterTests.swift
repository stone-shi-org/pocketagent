import XCTest
@testable import PocketAgentCore
#if canImport(UIKit)
import UIKit
@testable import PocketAgentUI
#endif

final class HardwareKeyRouterTests: XCTestCase {
    func testCatalogExposesNonEmptyDiscoverabilityTitleAndMenuGroupsForAllCommands() {
        let all = HardwareKeyCatalog.allSpecs
        XCTAssertFalse(all.isEmpty)

        // Unique IDs and unique (input, modifiers) pairs.
        XCTAssertEqual(Set(all.map(\.id)).count, all.count, "Duplicate hardware key spec IDs")
        struct KeyCombo: Hashable {
            let input: HardwareKeyInput
            let modifiers: Set<HardwareKeyModifier>
        }
        let combos = all.map { KeyCombo(input: $0.input, modifiers: $0.modifiers) }
        XCTAssertEqual(Set(combos).count, all.count, "Duplicate hardware key input+modifier combinations")

        for spec in all {
            let trimmed = spec.discoverabilityTitle.trimmingCharacters(in: .whitespacesAndNewlines)
            XCTAssertFalse(trimmed.isEmpty, "Command \(spec.id) must expose a non-empty discoverabilityTitle")
            XCTAssertTrue(spec.wantsPriorityOverSystemBehavior, "Command \(spec.id) should prioritize over system behavior")
        }

        // Verify required Navigation shortcuts: universal (⌘K, ⌘⇧F, ⌘R, ⌘⇧S, ⌘[) + iPad Mac parity
        let navPhone = HardwareKeyCatalog.specs(in: .navigation, isPad: false, isLocked: false)
        XCTAssertEqual(navPhone.map(\.id), ["cmd-k", "cmd-shift-f", "cmd-r", "cmd-shift-s", "cmd-left-bracket"])
        let navPad = HardwareKeyCatalog.specs(in: .navigation, isPad: true, isLocked: false)
        XCTAssertEqual(navPad.map(\.id), [
            "cmd-k",
            "cmd-shift-f",
            "cmd-r",
            "cmd-shift-s",
            "cmd-left-bracket",
            "cmd-ctrl-s",
            "cmd-shift-d",
            "cmd-shift-o",
            "cmd-shift-i",
            "cmd-shift-m",
            "cmd-opt-o",
            "cmd-opt-w",
        ])

        // Verify required Window & Tab shortcuts (iPad only): ⌘N, ⌘T, ⌘W, ⌘⇧[, ⌘⇧], ⌥⌘I
        let windowPad = HardwareKeyCatalog.specs(in: .window, isPad: true, isLocked: false)
        XCTAssertEqual(windowPad.map(\.id), [
            "cmd-n",
            "cmd-t",
            "cmd-w",
            "cmd-shift-left-bracket",
            "cmd-shift-right-bracket",
            "cmd-opt-i",
        ])
        XCTAssertEqual(windowPad.map(\.discoverabilityTitle), [
            "New Window",
            "New Tab",
            "Close Tab",
            "Show Previous Tab",
            "Show Next Tab",
            "Toggle Inspector",
        ])
        XCTAssertTrue(HardwareKeyCatalog.specs(in: .window, isPad: false, isLocked: false).isEmpty)

        // Verify required Session / Terminal shortcuts: universal Esc, Ctrl+C/D/Z/L/R + iPad New actions
        let sessionPhone = HardwareKeyCatalog.specs(in: .session, isPad: false, isLocked: false)
        XCTAssertEqual(sessionPhone.map(\.id), ["esc", "ctrl-c", "ctrl-d", "ctrl-z", "ctrl-l", "ctrl-r"])
        let sessionPad = HardwareKeyCatalog.specs(in: .session, isPad: true, isLocked: false)
        XCTAssertEqual(sessionPad.map(\.id), [
            "esc",
            "ctrl-c",
            "ctrl-d",
            "ctrl-z",
            "ctrl-l",
            "ctrl-r",
            "cmd-shift-n",
            "cmd-opt-n",
            "cmd-opt-k",
            "cmd-opt-v",
            "cmd-opt-r",
        ])

        // Verify all 4 native menu groups carry non-empty titles and unique identifiers.
        XCTAssertEqual(
            HardwareKeyMenuGroup.allCases.map(\.title),
            ["PocketAgent", "Navigation", "Session", "Window"]
        )
        XCTAssertEqual(
            Set(HardwareKeyMenuGroup.allCases.map(\.menuIdentifier)).count,
            HardwareKeyMenuGroup.allCases.count
        )
    }

    func testCatalogBlocksAllShortcutsWhenAppLockIsActive() {
        XCTAssertTrue(HardwareKeyCatalog.specs(isPad: true, isLocked: true).isEmpty)
        XCTAssertTrue(HardwareKeyCatalog.specs(isPad: false, isLocked: true).isEmpty)
        for group in HardwareKeyMenuGroup.allCases {
            XCTAssertTrue(HardwareKeyCatalog.specs(in: group, isPad: true, isLocked: true).isEmpty)
        }
        for spec in HardwareKeyCatalog.allSpecs {
            XCTAssertNil(HardwareKeyCatalog.spec(id: spec.id, isLocked: true))
            XCTAssertNotNil(HardwareKeyCatalog.spec(id: spec.id, isLocked: false))
        }
    }

    #if canImport(UIKit)
    @MainActor
    func testUIKitRouterBuildsDiscoverableKeyCommandsAndGroupedMenusAndObeysAppLock() {
        let router = HardwareKeyRouter()
        let dummySelector = #selector(NSObject.description)

        let padCommands = router.keyCommands(action: dummySelector, isPad: true, isLocked: false)
        XCTAssertEqual(padCommands.count, HardwareKeyCatalog.allSpecs.count)

        for command in padCommands {
            let title = command.discoverabilityTitle?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            XCTAssertFalse(title.isEmpty, "UIKeyCommand \(String(describing: command.propertyList)) missing discoverabilityTitle")
            XCTAssertEqual(command.title, title)
            XCTAssertTrue(command.wantsPriorityOverSystemBehavior)
            XCTAssertNotNil(router.menuGroup(for: command, isLocked: false))
            XCTAssertNotNil(router.resolve(command, isLocked: false))
            XCTAssertNil(router.resolve(command, isLocked: true))
        }

        // Back (⌘[) resolves to `.navigateBack`.
        let backCmd = padCommands.first { ($0.propertyList as? String) == "cmd-left-bracket" }
        XCTAssertEqual(backCmd?.input, "[")
        XCTAssertEqual(backCmd?.modifierFlags, [.command])
        XCTAssertEqual(backCmd?.discoverabilityTitle, "Back")
        XCTAssertEqual(backCmd.flatMap { router.resolve($0, isLocked: false) }, .navigateBack)
        XCTAssertEqual(backCmd.flatMap { router.menuGroup(for: $0) }, .navigation)

        // ⌘K resolves to `.openCommandPalette` while preserving web fallback payload.
        let cmdK = padCommands.first { ($0.propertyList as? String) == "cmd-k" }
        XCTAssertEqual(cmdK?.input, "k")
        XCTAssertEqual(cmdK?.modifierFlags, [.command])
        XCTAssertEqual(cmdK.flatMap { router.resolve($0, isLocked: false) }, .openCommandPalette)
        XCTAssertEqual(HardwareKeyCatalog.cmdKFallbackWebPayload.key, "k")
        XCTAssertTrue(HardwareKeyCatalog.cmdKFallbackWebPayload.metaKey)

        // ⌘⇧F resolves to `.openGlobalSearch` in `.navigation` and is blocked when locked.
        let cmdShiftF = padCommands.first { ($0.propertyList as? String) == "cmd-shift-f" }
        XCTAssertEqual(cmdShiftF?.input, "f")
        XCTAssertEqual(cmdShiftF?.modifierFlags, [.command, .shift])
        XCTAssertEqual(cmdShiftF?.discoverabilityTitle, "Global Search")
        XCTAssertEqual(cmdShiftF.flatMap { router.resolve($0, isLocked: false) }, .openGlobalSearch)
        XCTAssertNil(cmdShiftF.flatMap { router.resolve($0, isLocked: true) })
        XCTAssertEqual(cmdShiftF.flatMap { router.menuGroup(for: $0) }, .navigation)

        // iPhone omits all iPad-only commands while keeping every universal shortcut intact.
        let phoneCommands = router.keyCommands(action: dummySelector, isPad: false, isLocked: false)
        let expectedPhoneCount = HardwareKeyCatalog.allSpecs.filter { !$0.iPadOnly }.count
        XCTAssertEqual(phoneCommands.count, expectedPhoneCount)
        for spec in HardwareKeyCatalog.allSpecs where spec.iPadOnly {
            XCTAssertFalse(phoneCommands.contains { ($0.propertyList as? String) == spec.id })
        }

        // Grouped UIMenus expose PocketAgent, Navigation, Session, and Window cleanly.
        let menus = router.menus(
            action: dummySelector,
            isPad: true,
            isLocked: false,
            lockAppAction: dummySelector,
            isAppLockEnabled: true
        )
        XCTAssertEqual(menus.map(\.title), ["PocketAgent", "Navigation", "Session", "Window"])
        for menu in menus {
            XCTAssertFalse(menu.children.isEmpty, "Menu \(menu.title) should not be empty")
            for child in menu.children {
                if let keyCmd = child as? UIKeyCommand {
                    XCTAssertFalse((keyCmd.discoverabilityTitle ?? "").isEmpty)
                }
            }
        }

        // Locked state strips all keyCommands and all menus.
        XCTAssertTrue(router.keyCommands(action: dummySelector, isPad: true, isLocked: true).isEmpty)
        XCTAssertTrue(router.menus(
            action: dummySelector,
            isPad: true,
            isLocked: true,
            lockAppAction: dummySelector,
            isAppLockEnabled: true
        ).isEmpty)
    }

    @MainActor
    func testDocumentScanInMemoryConverterProducesValidPDFAndJPEGPayloadsWithoutDiskIO() throws {
        let renderer = UIGraphicsImageRenderer(size: CGSize(width: 120, height: 160))
        let pageImage = renderer.image { ctx in
            UIColor.white.setFill()
            ctx.fill(CGRect(x: 0, y: 0, width: 120, height: 160))
            UIColor.black.setFill()
            ctx.fill(CGRect(x: 20, y: 20, width: 80, height: 12))
        }

        let pdfReq = DocumentScanRequest(requestId: "scan_pdf", outputFormat: .pdf, maxPages: 5)
        let pdfResult = DocumentScanInMemoryConverter.convert(
            images: [pageImage, pageImage],
            request: pdfReq,
            scannedPageCount: 2,
            truncated: false
        )
        XCTAssertEqual(pdfResult.status, "done")
        XCTAssertEqual(pdfResult.outputFormat, .pdf)
        XCTAssertEqual(pdfResult.mimeType, "application/pdf")
        XCTAssertEqual(pdfResult.pageCount, 2)
        let pdfData = try XCTUnwrap(pdfResult.pdfBase64.flatMap { Data(base64Encoded: $0) })
        XCTAssertTrue(pdfData.starts(with: Data("%PDF-".utf8)))

        let jpegReq = DocumentScanRequest(requestId: "scan_jpg", outputFormat: .jpeg, maxPages: 5)
        let jpegResult = DocumentScanInMemoryConverter.convert(
            images: [pageImage],
            request: jpegReq,
            scannedPageCount: 1,
            truncated: false
        )
        XCTAssertEqual(jpegResult.status, "done")
        XCTAssertEqual(jpegResult.outputFormat, .jpeg)
        XCTAssertEqual(jpegResult.pages?.count, 1)
        let jpgData = try XCTUnwrap(jpegResult.pages?.first.flatMap { Data(base64Encoded: $0.jpegBase64) })
        XCTAssertEqual(Array(jpgData.prefix(3)), [0xFF, 0xD8, 0xFF])
    }
    #endif
}
