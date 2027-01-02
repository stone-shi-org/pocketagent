#if canImport(UIKit)
import CoreGraphics
import Foundation
import SwiftUI
import UIKit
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

    // MARK: - Stable Bottom Tray Scroll Sizing (PA-444 Round 1)

    func testTouchBottomTrayHeightFitsNaturalContentAndCapsAboveLandscapeKeyboard() {
        // Unmeasured content returns nil so ScrollView can measure without branch swapping.
        XCTAssertNil(IPadComposerKeyboardPolicy.touchBottomTrayHeight(contentHeight: 0, viewportHeight: 800))

        // Tall portrait viewport: natural tray height (220 pt) fits cleanly below cap (495 pt),
        // while tall multi-card trays (620 pt) cap at 45% (495 pt) so transcript stays readable.
        XCTAssertEqual(
            IPadComposerKeyboardPolicy.touchBottomTrayHeight(contentHeight: 220, viewportHeight: 1100),
            220
        )
        XCTAssertEqual(
            IPadComposerKeyboardPolicy.touchBottomTrayHeight(contentHeight: 620, viewportHeight: 1100),
            495
        )

        // Landscape with software keyboard up (viewport = 352 pt): cap is 177 pt, so a 480 pt
        // approval/question tray scrolls inside 177 pt instead of pushing composer behind keyboard.
        XCTAssertEqual(
            IPadComposerKeyboardPolicy.touchBottomTrayHeight(contentHeight: 480, viewportHeight: 352),
            177
        )

        // Very short viewport enforces 84 pt floor.
        XCTAssertEqual(
            IPadComposerKeyboardPolicy.touchBottomTrayMaxHeight(viewportHeight: 180),
            84
        )
    }

    // MARK: - Memory-Only Picked File Temp Copy Cleanup (PA-444 Round 1)

    func testTemporaryPickedCopyClassificationAndImmediateCleanupOnSuccessAndFailure() throws {
        let fm = FileManager.default

        // 1. Non-temp path is never classified as a disposable picked copy.
        let fakeUserDoc = URL(fileURLWithPath: "/Users/example/Documents/notes.txt")
        XCTAssertFalse(IPadComposerKeyboardPolicy.isTemporaryPickedCopyURL(fakeUserDoc))

        // 2. Valid temp copy is read into RAM and immediately deleted from disk (along with its empty pick dir).
        let tempDir1 = fm.temporaryDirectory.appendingPathComponent("PA444PickedTest-1-\(UUID().uuidString)", isDirectory: true)
        try fm.createDirectory(at: tempDir1, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: tempDir1) }
        let validFile = tempDir1.appendingPathComponent("sample.txt")
        try Data("hello memory-only".utf8).write(to: validFile)
        XCTAssertTrue(IPadComposerKeyboardPolicy.isTemporaryPickedCopyURL(validFile))
        let okResult = IOSSharedChatHostView.readFileAttachment(url: validFile)
        switch okResult {
        case .success(let attachment):
            XCTAssertEqual(attachment.fileName, "sample.txt")
            XCTAssertEqual(attachment.data, Data("hello memory-only".utf8))
        case .failure(let error):
            XCTFail("Expected valid temp file read to succeed, got: \(error)")
        }
        XCTAssertFalse(fm.fileExists(atPath: validFile.path), "Picked temp copy must be deleted immediately after reading into memory")
        XCTAssertFalse(fm.fileExists(atPath: tempDir1.path), "Empty per-pick temp folder should also be removed")

        // 3. Failed read (empty file) STILL deletes the temp copy immediately.
        let tempDir2 = fm.temporaryDirectory.appendingPathComponent("PA444PickedTest-2-\(UUID().uuidString)", isDirectory: true)
        try fm.createDirectory(at: tempDir2, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: tempDir2) }
        let emptyFile = tempDir2.appendingPathComponent("empty.txt")
        try Data().write(to: emptyFile)
        XCTAssertTrue(fm.fileExists(atPath: emptyFile.path))
        let emptyResult = IOSSharedChatHostView.readFileAttachment(url: emptyFile)
        if case .success = emptyResult {
            XCTFail("Expected empty file read to fail")
        }
        XCTAssertFalse(fm.fileExists(atPath: emptyFile.path), "Picked temp copy must be deleted even when reading fails")
        XCTAssertFalse(fm.fileExists(atPath: tempDir2.path), "Empty per-pick temp folder should also be removed after failure")
    }

    // MARK: - SwiftUI .onDrop In-Memory Batch Extraction (PA-444 Round 1)

    func testDropTargetExtractValidatedBatchHandlesTextAndRefusesWhenLocked() async {
        let textProvider = NSItemProvider(object: "Dropped snippet for iPad composer" as NSString)

        let unlockedBatch = await DropTargetController.extractValidatedBatch(
            from: [textProvider],
            isAllowed: { true }
        )
        XCTAssertNotNil(unlockedBatch)
        XCTAssertEqual(unlockedBatch?.items.count, 1)
        XCTAssertEqual(unlockedBatch?.items.first?.kind, .text)
        XCTAssertEqual(unlockedBatch?.items.first?.text, "Dropped snippet for iPad composer")

        let lockedBatch = await DropTargetController.extractValidatedBatch(
            from: [textProvider],
            isAllowed: { false }
        )
        XCTAssertNil(lockedBatch, "Drops must be refused fail-closed while App Lock is active")
    }

    // MARK: - Composer Vertical Wrapping & Width Containment (PA-461)

    func testComposerTextViewAcceptsProposedWidthAndWrapsVerticallyWithoutHorizontalGrowth() {
        let minH = ChatPlatformComposerTextInput.minInputHeight
        let maxH = ChatPlatformComposerTextInput.maxInputHeight
        let container = ChatHardwareKeyboardTextView.ComposerContainerUIView()
        ChatHardwareKeyboardTextView.configureContainer(
            container,
            placeholder: "Message Claude…",
            text: "",
            isEditable: true
        )

        // Verify UIKit horizontal compression/hugging and textContainer wrapping properties.
        XCTAssertEqual(container.contentCompressionResistancePriority(for: .horizontal), .defaultLow)
        XCTAssertEqual(container.contentHuggingPriority(for: .horizontal), .defaultLow)
        XCTAssertTrue(container.clipsToBounds)
        for tv in [container.textView, container.ghostMirrorTextView] {
            XCTAssertEqual(tv.contentCompressionResistancePriority(for: .horizontal), .defaultLow)
            XCTAssertEqual(tv.contentHuggingPriority(for: .horizontal), .defaultLow)
            XCTAssertTrue(tv.textContainer.widthTracksTextView)
            XCTAssertEqual(tv.textContainer.lineBreakMode, .byWordWrapping)
            XCTAssertFalse(tv.isScrollEnabled)
        }

        // Empty composer starts at single-line height (34 pt) and exact proposed width.
        let iPhoneWidth: CGFloat = 358
        let iPadWidth: CGFloat = 684
        let emptySize = ChatHardwareKeyboardTextView.resolveFittingSize(
            proposal: ProposedViewSize(width: iPhoneWidth, height: nil),
            uiView: container,
            minHeight: minH,
            maxHeight: maxH
        )
        XCTAssertEqual(emptySize.width, iPhoneWidth)
        XCTAssertEqual(emptySize.height, minH)

        // Long single paragraph (260+ chars, zero manual newlines) wraps vertically without
        // expanding width past either iPhone or iPad container width.
        let paragraph = "This is a long single paragraph without any manual line breaks that must wrap cleanly across multiple vertical lines inside the native iOS and iPadOS chat composer instead of growing horizontally off the edges of the screen while typing in PocketAgent on iPhone and iPad."
        XCTAssertGreaterThan(paragraph.count, 250)
        container.textView.text = paragraph

        let phoneParagraphSize = ChatHardwareKeyboardTextView.resolveFittingSize(
            proposal: ProposedViewSize(width: iPhoneWidth, height: nil),
            uiView: container,
            minHeight: minH,
            maxHeight: maxH
        )
        XCTAssertEqual(phoneParagraphSize.width, iPhoneWidth, "Composer must never grow wider than proposed iPhone width")
        XCTAssertGreaterThan(phoneParagraphSize.height, minH, "260-char paragraph must wrap vertically across multiple lines")
        XCTAssertLessThanOrEqual(phoneParagraphSize.height, maxH)

        let padParagraphSize = ChatHardwareKeyboardTextView.resolveFittingSize(
            proposal: ProposedViewSize(width: iPadWidth, height: nil),
            uiView: container,
            minHeight: minH,
            maxHeight: maxH
        )
        XCTAssertEqual(padParagraphSize.width, iPadWidth, "Composer must never grow wider than proposed iPad width")
        XCTAssertGreaterThan(padParagraphSize.height, minH)
        XCTAssertLessThan(padParagraphSize.height, phoneParagraphSize.height, "Wider iPad container should need fewer wrapped lines than iPhone")

        // Very long paragraph clamps at maxInputHeight (148 pt) and enables internal vertical scrolling.
        var draft = Array(repeating: paragraph, count: 4).joined(separator: " ")
        let rep = ChatHardwareKeyboardTextView(
            placeholder: "Message Claude…",
            text: Binding(get: { draft }, set: { draft = $0 }),
            inlineCompletion: nil,
            isDisabled: false,
            isLocked: false,
            isSlashPickerOpen: false,
            isMentionPickerOpen: false,
            isHistoryPickerOpen: false,
            isInHistoryRecall: false,
            minHeight: minH,
            maxHeight: maxH,
            onFocusChanged: { _ in },
            onSubmit: {},
            onSlashKey: { _ in false },
            onMentionKey: { _ in false },
            onHistoryKey: { _ in false },
            onCompletionKey: { _ in false },
            onSelectionAndCompositionChanged: { _, _ in }
        )
        let coordinator = rep.makeCoordinator()
        container.coordinator = coordinator
        container.textView.text = draft
        container.frame = CGRect(x: 0, y: 0, width: iPhoneWidth, height: maxH)
        container.layoutIfNeeded()

        let cappedSize = ChatHardwareKeyboardTextView.resolveFittingSize(
            proposal: ProposedViewSize(width: iPhoneWidth, height: nil),
            uiView: container,
            minHeight: minH,
            maxHeight: maxH
        )
        XCTAssertEqual(cappedSize.width, iPhoneWidth)
        XCTAssertEqual(cappedSize.height, maxH, "Tall content must clamp at maxInputHeight (148 pt)")
        coordinator.updateScrollState(for: container)
        XCTAssertTrue(container.textView.isScrollEnabled, "Internal vertical scroll must enable above 148 pt")
        XCTAssertTrue(container.ghostMirrorTextView.isScrollEnabled)

        // Simulate scrolled position, then clear text (as after sending) and confirm shrink + offset reset.
        container.textView.contentOffset = CGPoint(x: 0, y: 72)
        container.ghostMirrorTextView.contentOffset = CGPoint(x: 0, y: 72)
        draft = ""
        container.textView.text = ""
        coordinator.updateScrollState(for: container)
        XCTAssertFalse(container.textView.isScrollEnabled, "Scroll must disable when cleared back to single line")
        XCTAssertFalse(container.ghostMirrorTextView.isScrollEnabled)
        XCTAssertEqual(container.textView.contentOffset, .zero, "Cleared composer must reset vertical scroll offset")
        XCTAssertEqual(container.ghostMirrorTextView.contentOffset, .zero)

        let shrunkSize = ChatHardwareKeyboardTextView.resolveFittingSize(
            proposal: ProposedViewSize(width: iPhoneWidth, height: nil),
            uiView: container,
            minHeight: minH,
            maxHeight: maxH
        )
        XCTAssertEqual(shrunkSize.width, iPhoneWidth)
        XCTAssertEqual(shrunkSize.height, minH, "Deleting/sending must shrink composer back to 34 pt")
    }

    func testComposerTextViewHandlesUnspacedLongWordAndEdgeProposedWidths() {
        let minH = ChatPlatformComposerTextInput.minInputHeight
        let maxH = ChatPlatformComposerTextInput.maxInputHeight
        let container = ChatHardwareKeyboardTextView.ComposerContainerUIView()
        ChatHardwareKeyboardTextView.configureContainer(
            container,
            placeholder: "Message…",
            text: String(repeating: "w", count: 260),
            isEditable: true
        )

        let iPhoneWidth: CGFloat = 358
        let wrapped = ChatHardwareKeyboardTextView.resolveFittingSize(
            proposal: ProposedViewSize(width: iPhoneWidth, height: nil),
            uiView: container,
            minHeight: minH,
            maxHeight: maxH
        )
        XCTAssertEqual(wrapped.width, iPhoneWidth, "Unspaced long token must wrap within proposed width")
        XCTAssertGreaterThan(wrapped.height, minH)
        XCTAssertLessThanOrEqual(wrapped.height, maxH)

        // Zero-width probe reports zero width so SwiftUI never treats text width as a hard minimum.
        let zeroSize = ChatHardwareKeyboardTextView.resolveFittingSize(
            proposal: ProposedViewSize(width: 0, height: nil),
            uiView: container,
            minHeight: minH,
            maxHeight: maxH
        )
        XCTAssertEqual(zeroSize.width, 0)
        XCTAssertEqual(zeroSize.height, minH)

        // Unspecified and infinite proposals stay finite and bounded (never 2000+ pt unwrapped text width).
        let unspecifiedSize = ChatHardwareKeyboardTextView.resolveFittingSize(
            proposal: .unspecified,
            uiView: container,
            minHeight: minH,
            maxHeight: maxH
        )
        XCTAssertTrue(unspecifiedSize.width.isFinite)
        XCTAssertLessThanOrEqual(unspecifiedSize.width, 300)
        XCTAssertGreaterThanOrEqual(unspecifiedSize.height, minH)
        XCTAssertLessThanOrEqual(unspecifiedSize.height, maxH)

        let infiniteSize = ChatHardwareKeyboardTextView.resolveFittingSize(
            proposal: ProposedViewSize(width: .infinity, height: nil),
            uiView: container,
            minHeight: minH,
            maxHeight: maxH
        )
        XCTAssertTrue(infiniteSize.width.isFinite)
        XCTAssertLessThanOrEqual(infiniteSize.width, 300)
        XCTAssertGreaterThanOrEqual(infiniteSize.height, minH)
        XCTAssertLessThanOrEqual(infiniteSize.height, maxH)
    }

    func testComposerTextViewGhostMirrorWrapsWithinProposedWidth() {
        let minH = ChatPlatformComposerTextInput.minInputHeight
        let maxH = ChatPlatformComposerTextInput.maxInputHeight
        let container = ChatHardwareKeyboardTextView.ComposerContainerUIView()
        ChatHardwareKeyboardTextView.configureContainer(
            container,
            placeholder: "Message…",
            text: "Explain ",
            isEditable: true
        )
        let font = container.textView.font ?? UIFont.preferredFont(forTextStyle: .body)
        let ghostText = "Explain how the iOS composer text view keeps inline ghost autocomplete strictly wrapped inside the viewport width even when the completion spans multiple lines across a narrow iPhone display."
        container.ghostMirrorTextView.attributedText = NSAttributedString(
            string: ghostText,
            attributes: [.font: font, .foregroundColor: UIColor.placeholderText]
        )
        container.ghostMirrorTextView.isHidden = false

        let iPhoneWidth: CGFloat = 358
        let size = ChatHardwareKeyboardTextView.resolveFittingSize(
            proposal: ProposedViewSize(width: iPhoneWidth, height: nil),
            uiView: container,
            minHeight: minH,
            maxHeight: maxH
        )
        XCTAssertEqual(size.width, iPhoneWidth)
        XCTAssertGreaterThan(size.height, minH, "Multi-line ghost completion should expand height vertically")
        XCTAssertLessThanOrEqual(size.height, maxH)
    }

    func testComposerTextInputHostedInSwiftUINeverExceedsContainerWidth() {
        struct HostWrapper: View {
            @State var text: String
            @FocusState var isFocused: Bool

            var body: some View {
                ChatPlatformComposerTextInput(
                    placeholder: "Message Claude…",
                    text: $text,
                    inlineCompletion: nil,
                    isDisabled: false,
                    isLocked: false,
                    isFocused: $isFocused,
                    isSlashPickerOpen: false,
                    isMentionPickerOpen: false,
                    isHistoryPickerOpen: false,
                    isInHistoryRecall: false,
                    onSubmit: {},
                    onSlashKey: { _ in false },
                    onMentionKey: { _ in false },
                    onHistoryKey: { _ in false },
                    onCompletionKey: { _ in false },
                    onSelectionAndCompositionChanged: { _, _ in }
                )
            }
        }

        let longDraft = String(
            repeating: "Typing a continuous paragraph without manual line breaks on iPhone. ",
            count: 6
        )
        let iPhoneWidth: CGFloat = 358
        let host = UIHostingController(rootView: HostWrapper(text: longDraft))
        let fitted = host.sizeThatFits(in: CGSize(width: iPhoneWidth, height: UIView.layoutFittingExpandedSize.height))
        XCTAssertLessThanOrEqual(fitted.width, iPhoneWidth + 0.5, "Hosted SwiftUI composer must not expand past container width")
        XCTAssertGreaterThan(fitted.height, ChatPlatformComposerTextInput.minInputHeight)
        XCTAssertLessThanOrEqual(fitted.height, ChatPlatformComposerTextInput.maxInputHeight + 0.5)

        let emptyHost = UIHostingController(rootView: HostWrapper(text: ""))
        let emptyFitted = emptyHost.sizeThatFits(in: CGSize(width: iPhoneWidth, height: UIView.layoutFittingExpandedSize.height))
        XCTAssertLessThanOrEqual(emptyFitted.width, iPhoneWidth + 0.5)
        XCTAssertEqual(emptyFitted.height, ChatPlatformComposerTextInput.minInputHeight, accuracy: 1.0)
    }
}
#endif
