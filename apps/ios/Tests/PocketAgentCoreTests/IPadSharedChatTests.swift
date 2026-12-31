#if canImport(UIKit)
import CoreGraphics
import Foundation
import XCTest
@testable import PocketAgentCore
@testable import PocketAgentUI

@MainActor
final class IPadSharedChatTests: XCTestCase {
    // MARK: - Hardware Keyboard vs CJK IME Composition Policy

    func testHardwareReturnSubmitsWhenUnmodifiedAndNotComposing() {
        XCTAssertEqual(
            IPadComposerKeyboardPolicy.resolveHardwareReturn(
                hasMarkedText: false,
                hasShiftModifier: false,
                hasOtherModifiers: false,
                isSlashPickerOpen: false,
                isMentionPickerOpen: false
            ),
            .submitDraft
        )
    }

    func testHardwareShiftReturnAddsNewlineInsteadOfSubmitting() {
        XCTAssertEqual(
            IPadComposerKeyboardPolicy.resolveHardwareReturn(
                hasMarkedText: false,
                hasShiftModifier: true,
                hasOtherModifiers: false,
                isSlashPickerOpen: false,
                isMentionPickerOpen: false
            ),
            .passToSystem
        )
        XCTAssertEqual(
            IPadComposerKeyboardPolicy.resolveHardwareReturn(
                hasMarkedText: false,
                hasShiftModifier: true,
                hasOtherModifiers: false,
                isSlashPickerOpen: true,
                isMentionPickerOpen: true
            ),
            .passToSystem
        )
    }

    func testHardwareReturnNeverSendsDuringCJKComposition() {
        XCTAssertEqual(
            IPadComposerKeyboardPolicy.resolveHardwareReturn(
                hasMarkedText: true,
                hasShiftModifier: false,
                hasOtherModifiers: false,
                isSlashPickerOpen: false,
                isMentionPickerOpen: false
            ),
            .passToSystem
        )
        XCTAssertEqual(
            IPadComposerKeyboardPolicy.resolveHardwareReturn(
                hasMarkedText: true,
                hasShiftModifier: false,
                hasOtherModifiers: false,
                isSlashPickerOpen: true,
                isMentionPickerOpen: false
            ),
            .passToSystem
        )
        XCTAssertEqual(
            IPadComposerKeyboardPolicy.resolveHardwareReturn(
                hasMarkedText: true,
                hasShiftModifier: false,
                hasOtherModifiers: false,
                isSlashPickerOpen: false,
                isMentionPickerOpen: true
            ),
            .passToSystem
        )
    }

    func testHardwareReturnConfirmsSlashOrMentionPickerBeforeSubmitting() {
        XCTAssertEqual(
            IPadComposerKeyboardPolicy.resolveHardwareReturn(
                hasMarkedText: false,
                hasShiftModifier: false,
                hasOtherModifiers: false,
                isSlashPickerOpen: true,
                isMentionPickerOpen: false
            ),
            .confirmSlashPicker
        )
        XCTAssertEqual(
            IPadComposerKeyboardPolicy.resolveHardwareReturn(
                hasMarkedText: false,
                hasShiftModifier: false,
                hasOtherModifiers: false,
                isSlashPickerOpen: false,
                isMentionPickerOpen: true
            ),
            .confirmMentionPicker
        )
        XCTAssertEqual(
            IPadComposerKeyboardPolicy.resolveHardwareReturn(
                hasMarkedText: false,
                hasShiftModifier: false,
                hasOtherModifiers: true,
                isSlashPickerOpen: false,
                isMentionPickerOpen: false
            ),
            .passToSystem
        )
    }

    // MARK: - Floating & Split Keyboard Clearance Policy

    func testDockedKeyboardDoesNotDoubleLiftComposer() {
        // When docked, SwiftUI's safeAreaInset already shrinks the container above the keyboard.
        let container = CGRect(x: 260, y: 56, width: 920, height: 420) // maxY = 476
        let dockedKeyboard = CGRect(x: 0, y: 476, width: 1180, height: 344)
        let lift = IPadComposerKeyboardPolicy.floatingKeyboardExtraLift(
            containerFrameInWindow: container,
            keyboardFrameInWindow: dockedKeyboard,
            composerMaxWidth: 712
        )
        XCTAssertEqual(lift, 0)
    }

    func testFloatingKeyboardOverlappingBottomComposerLiftsComposerAboveIt() {
        let container = CGRect(x: 260, y: 56, width: 920, height: 764) // maxY = 820
        let floatingKeyboard = CGRect(x: 520, y: 560, width: 320, height: 240) // maxY = 800
        let lift = IPadComposerKeyboardPolicy.floatingKeyboardExtraLift(
            containerFrameInWindow: container,
            keyboardFrameInWindow: floatingKeyboard,
            composerMaxWidth: 712
        )
        XCTAssertEqual(lift, 268) // (820 - 560) + 8
    }

    func testSplitKeyboardOverlappingBottomComposerLiftsComposerAboveIt() {
        let container = CGRect(x: 0, y: 56, width: 820, height: 1124) // maxY = 1180
        let splitKeyboard = CGRect(x: 0, y: 840, width: 820, height: 280) // maxY = 1120 (within 120 pt of bottom)
        let lift = IPadComposerKeyboardPolicy.floatingKeyboardExtraLift(
            containerFrameInWindow: container,
            keyboardFrameInWindow: splitKeyboard,
            composerMaxWidth: 712
        )
        XCTAssertEqual(lift, 348) // (1180 - 840) + 8
    }

    func testFloatingKeyboardDraggedToTopOrAwayHorizontallyDoesNotLift() {
        let container = CGRect(x: 260, y: 56, width: 920, height: 764) // maxY = 820
        let topKeyboard = CGRect(x: 520, y: 120, width: 320, height: 220) // maxY = 340
        XCTAssertEqual(
            IPadComposerKeyboardPolicy.floatingKeyboardExtraLift(
                containerFrameInWindow: container,
                keyboardFrameInWindow: topKeyboard,
                composerMaxWidth: 712
            ),
            0
        )

        let farLeftKeyboard = CGRect(x: 0, y: 560, width: 250, height: 240) // maxX = 250 < container.minX
        XCTAssertEqual(
            IPadComposerKeyboardPolicy.floatingKeyboardExtraLift(
                containerFrameInWindow: container,
                keyboardFrameInWindow: farLeftKeyboard,
                composerMaxWidth: 712
            ),
            0
        )
    }

    // MARK: - Memory-Only Scroll State & Cache Wipe

    func testScrollMemoryRetainsAndWipesMacTabScrollState() {
        let memory = NativeChatScrollMemory()
        let saved = MacTabScrollState(scrollOffsetY: 312.5, isPinnedToBottom: false)
        memory.save(tabScrollState: saved, for: "session:local:s1")
        XCTAssertEqual(memory.tabScrollState(for: "session:local:s1"), saved)
        XCTAssertEqual(memory.count, 1)

        memory.clearAll()
        XCTAssertNil(memory.tabScrollState(for: "session:local:s1"))
        XCTAssertEqual(memory.count, 0)
    }

    func testSharedChatCachesWipeCleanlyOnIOS() {
        MacChatImageCache.shared.wipeAll()
        MacSandboxedRichRenderer.shared.wipeAll()
        ChatPlatformQuickLook.cancelAndDismissAll(reason: .locked)
        // Verifies CSP stays offline & without unsafe-eval on iOS too.
        let csp = NativeRichRendererSecurityPolicy.buildCSPHeader(nonce: "0123456789abcdef0123456789abcdef")
        XCTAssertFalse(csp.contains("unsafe-eval"))
        XCTAssertTrue(csp.contains("default-src 'none'"))
        XCTAssertTrue(csp.contains("connect-src 'none'"))
    }

    func testIPhoneAndCompactIPadStayOffWideSharedChat() {
        XCTAssertFalse(
            IPadWideLayoutPolicy.usesWideIPadLayout(
                isPad: false,
                isRegularHorizontalSizeClass: true,
                isFastPathEnabled: true,
                hasActiveProfile: true,
                isLocked: false,
                activeSurface: .native
            )
        )
        XCTAssertFalse(
            IPadWideLayoutPolicy.usesWideIPadLayout(
                isPad: true,
                isRegularHorizontalSizeClass: false,
                isFastPathEnabled: true,
                hasActiveProfile: true,
                isLocked: false,
                activeSurface: .native
            )
        )
    }
}
#endif
