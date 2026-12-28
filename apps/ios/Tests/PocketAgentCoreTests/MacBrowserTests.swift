import Foundation
import XCTest
@testable import PocketAgentCore

final class MacBrowserTests: XCTestCase {

    // MARK: - Test Doubles

    private final class MockBrowserSocket: NativeBrowserSocket, @unchecked Sendable {
        private let lock = NSLock()
        private(set) var sentFrames: [String] = []
        private(set) var closedCount = 0
        var firstSendDelayNs: UInt64 = 0
        private var sendCallCount = 0
        var onMessage: (@Sendable (NativeBrowserServerMessage) -> Void)?
        var onClosed: (@Sendable (NativeBrowserError?) -> Void)?

        func sendFrame(_ jsonString: String) async throws {
            let delayNs: UInt64 = lock.withLock {
                sendCallCount += 1
                return sendCallCount == 1 ? firstSendDelayNs : 0
            }
            if delayNs > 0 {
                try? await Task.sleep(nanoseconds: delayNs)
            }
            lock.withLock { sentFrames.append(jsonString) }
        }

        func close() {
            lock.withLock { closedCount += 1 }
        }

        func snapshotSentFrames() -> [String] {
            lock.withLock { sentFrames }
        }

        func emit(_ message: NativeBrowserServerMessage) {
            onMessage?(message)
        }
    }

    private final class MockBrowserService: NativeBrowserService, @unchecked Sendable {
        private let lock = NSLock()
        var firstSendDelayNs: UInt64 = 0
        private(set) var sockets: [MockBrowserSocket] = []

        func listBrowsers(profile: ServerProfile, hostID: String?) async throws -> NativeBrowserListResponse {
            NativeBrowserListResponse(available: true, unavailableReason: nil, sandbox: true, browsers: [])
        }

        func startBrowser(profile: ServerProfile, hostID: String?, browserID: String) async throws -> NativeBrowserInfo {
            NativeBrowserInfo(id: browserID, kind: .pocket, label: "Research", state: .running)
        }

        func stopBrowser(profile: ServerProfile, hostID: String?, browserID: String) async throws -> NativeBrowserInfo? {
            nil
        }

        func resolveHelp(
            profile: ServerProfile,
            hostID: String?,
            browserID: String,
            helpID: String,
            outcome: NativeBrowserHelpOutcome
        ) async throws -> String? {
            "chat-1"
        }

        func connectViewer(
            profile: ServerProfile,
            hostID: String?,
            browserID: String,
            onMessage: @escaping @Sendable (NativeBrowserServerMessage) -> Void,
            onClosed: @escaping @Sendable (NativeBrowserError?) -> Void
        ) async throws -> NativeBrowserSocket {
            let socket = MockBrowserSocket()
            socket.firstSendDelayNs = lock.withLock { self.firstSendDelayNs }
            socket.onMessage = onMessage
            socket.onClosed = onClosed
            lock.withLock { sockets.append(socket) }
            return socket
        }

        func latestSocket() -> MockBrowserSocket? {
            lock.withLock { sockets.last }
        }
    }

    private static func makeProfile() -> ServerProfile {
        try! ServerProfile(name: "Hub", urlString: "https://hub.example.com", kind: .hub)
    }

    private static func sampleJPEG() -> Data {
        Data([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x42, 0xFF, 0xD9])
    }

    @MainActor
    private static func waitUntil(
        timeoutSeconds: TimeInterval = 1.5,
        _ condition: @MainActor () -> Bool
    ) async {
        let deadline = Date().addingTimeInterval(timeoutSeconds)
        while Date() < deadline {
            if condition() { return }
            try? await Task.sleep(nanoseconds: 10_000_000)
        }
    }

    // MARK: - 1. Keyboard, Modifier & Clipboard Shortcut Mapping

    func testCDPModifierBitmaskMatchesProtocol() {
        XCTAssertEqual(MacBrowserKeyModifiers([]).cdpMask, 0)
        XCTAssertEqual(MacBrowserKeyModifiers([.option]).cdpMask, 1)
        XCTAssertEqual(MacBrowserKeyModifiers([.control]).cdpMask, 2)
        XCTAssertEqual(MacBrowserKeyModifiers([.command]).cdpMask, 4)
        XCTAssertEqual(MacBrowserKeyModifiers([.shift]).cdpMask, 8)
        XCTAssertEqual(
            MacBrowserKeyModifiers([.option, .control, .command, .shift]).cdpMask,
            15
        )
    }

    func testClipboardShortcutsPreserveCtrlCForWebTerminals() {
        // ⌘C -> clipboardCopy
        let cmdC = MacBrowserKeyEvent(
            keyCode: MacBrowserInputMapper.keyCodeC,
            characters: "c",
            charactersIgnoringModifiers: "c",
            modifiers: [.command]
        )
        XCTAssertEqual(
            MacBrowserInputMapper.mapKeyDown(cmdC, hasMarkedText: false, isLocked: false),
            .clipboardCopy(key: "c", code: "KeyC", keyCode: 67, modifiers: 4)
        )

        // ⌘X -> clipboardCut
        let cmdX = MacBrowserKeyEvent(
            keyCode: MacBrowserInputMapper.keyCodeX,
            characters: "x",
            charactersIgnoringModifiers: "x",
            modifiers: [.command]
        )
        XCTAssertEqual(
            MacBrowserInputMapper.mapKeyDown(cmdX, hasMarkedText: false, isLocked: false),
            .clipboardCut(key: "x", code: "KeyX", keyCode: 88, modifiers: 4)
        )

        // ⌘V -> clipboardPaste
        let cmdV = MacBrowserKeyEvent(
            keyCode: MacBrowserInputMapper.keyCodeV,
            characters: "v",
            charactersIgnoringModifiers: "v",
            modifiers: [.command]
        )
        XCTAssertEqual(
            MacBrowserInputMapper.mapKeyDown(cmdV, hasMarkedText: false, isLocked: false),
            .clipboardPaste
        )

        // Non-Latin keyboard layout fallback via physical ANSI keyCode
        let nonLatinCmdC = MacBrowserKeyEvent(
            keyCode: MacBrowserInputMapper.keyCodeC,
            characters: "с", // Cyrillic es
            charactersIgnoringModifiers: "с",
            modifiers: [.command]
        )
        XCTAssertEqual(
            MacBrowserInputMapper.mapKeyDown(nonLatinCmdC, hasMarkedText: false, isLocked: false),
            .clipboardCopy(key: "c", code: "KeyC", keyCode: 67, modifiers: 4)
        )

        // ⌃C MUST NOT be treated as clipboard copy so web terminals still receive SIGINT!
        let ctrlC = MacBrowserKeyEvent(
            keyCode: MacBrowserInputMapper.keyCodeC,
            characters: "\u{03}",
            charactersIgnoringModifiers: "c",
            modifiers: [.control]
        )
        XCTAssertEqual(
            MacBrowserInputMapper.mapKeyDown(ctrlC, hasMarkedText: false, isLocked: false),
            .keyPair(key: "c", code: "KeyC", keyCode: 67, text: nil, modifiers: 2)
        )

        // ⌘⇧C / ⌘⌥C are NOT clipboard shortcuts (passthrough to app/system)
        let cmdShiftC = MacBrowserKeyEvent(
            keyCode: MacBrowserInputMapper.keyCodeC,
            characters: "C",
            charactersIgnoringModifiers: "C",
            modifiers: [.command, .shift]
        )
        XCTAssertEqual(
            MacBrowserInputMapper.mapKeyDown(cmdShiftC, hasMarkedText: false, isLocked: false),
            .passthrough
        )
    }

    func testSpecialFunctionLocalAndSystemShortcuts() {
        // Enter emits text "\r" when unmodified, nil when modified with Ctrl/Meta.
        let enter = MacBrowserKeyEvent(keyCode: MacBrowserInputMapper.keyCodeReturn)
        XCTAssertEqual(
            MacBrowserInputMapper.mapKeyDown(enter, hasMarkedText: false, isLocked: false),
            .keyPair(key: "Enter", code: "Enter", keyCode: 13, text: "\r", modifiers: 0)
        )
        let ctrlEnter = MacBrowserKeyEvent(
            keyCode: MacBrowserInputMapper.keyCodeReturn,
            modifiers: [.control]
        )
        XCTAssertEqual(
            MacBrowserInputMapper.mapKeyDown(ctrlEnter, hasMarkedText: false, isLocked: false),
            .keyPair(key: "Enter", code: "Enter", keyCode: 13, text: nil, modifiers: 2)
        )

        // F5 function key
        let f5 = MacBrowserKeyEvent(keyCode: 0x60)
        XCTAssertEqual(
            MacBrowserInputMapper.mapKeyDown(f5, hasMarkedText: false, isLocked: false),
            .keyPair(key: "F5", code: "F5", keyCode: 116, text: nil, modifiers: 0)
        )

        // Local viewer commands
        XCTAssertEqual(
            MacBrowserInputMapper.mapKeyDown(
                MacBrowserKeyEvent(keyCode: 0x25, characters: "l", charactersIgnoringModifiers: "l", modifiers: [.command]),
                hasMarkedText: false,
                isLocked: false
            ),
            .localCommand(.focusURLBar)
        )
        XCTAssertEqual(
            MacBrowserInputMapper.mapKeyDown(
                MacBrowserKeyEvent(keyCode: 0x0F, characters: "r", charactersIgnoringModifiers: "r", modifiers: [.command]),
                hasMarkedText: false,
                isLocked: false
            ),
            .localCommand(.reload)
        )
        XCTAssertEqual(
            MacBrowserInputMapper.mapKeyDown(
                MacBrowserKeyEvent(keyCode: 0x11, characters: "t", charactersIgnoringModifiers: "t", modifiers: [.command]),
                hasMarkedText: false,
                isLocked: false
            ),
            .localCommand(.newTab)
        )
        XCTAssertEqual(
            MacBrowserInputMapper.mapKeyDown(
                MacBrowserKeyEvent(keyCode: 0x18, characters: "+", charactersIgnoringModifiers: "=", modifiers: [.command, .shift]),
                hasMarkedText: false,
                isLocked: false
            ),
            .localCommand(.zoomIn)
        )

        // macOS system/app commands must pass through untouched
        for (ch, mods) in [("q", MacBrowserKeyModifiers.command), ("n", .command), ("k", .command), ("l", [.command, .control])] {
            let ev = MacBrowserKeyEvent(keyCode: 0, characters: ch, charactersIgnoringModifiers: ch, modifiers: mods)
            XCTAssertEqual(
                MacBrowserInputMapper.mapKeyDown(ev, hasMarkedText: false, isLocked: false),
                .passthrough,
                "Expected passthrough for \(ch)"
            )
        }

        // In-page editing shortcuts (⌘A select all, ⌘⇧Z redo)
        XCTAssertEqual(
            MacBrowserInputMapper.mapKeyDown(
                MacBrowserKeyEvent(keyCode: 0x00, characters: "a", charactersIgnoringModifiers: "a", modifiers: [.command]),
                hasMarkedText: false,
                isLocked: false
            ),
            .keyPair(key: "a", code: "KeyA", keyCode: 65, text: nil, modifiers: 4)
        )
        XCTAssertEqual(
            MacBrowserInputMapper.mapKeyDown(
                MacBrowserKeyEvent(keyCode: 0x06, characters: "Z", charactersIgnoringModifiers: "z", modifiers: [.command, .shift]),
                hasMarkedText: false,
                isLocked: false
            ),
            .keyPair(key: "z", code: "KeyZ", keyCode: 90, text: nil, modifiers: 12)
        )

        // While IME marked text is active, Enter/Escape/Arrows stay inside interpretTextInput
        XCTAssertEqual(
            MacBrowserInputMapper.mapKeyDown(enter, hasMarkedText: true, isLocked: false),
            .interpretTextInput
        )
        XCTAssertEqual(
            MacBrowserInputMapper.mapKeyDown(
                MacBrowserKeyEvent(keyCode: MacBrowserInputMapper.keyCodeEscape),
                hasMarkedText: true,
                isLocked: false
            ),
            .interpretTextInput
        )

        // App Lock refuses every key press fail-closed
        let lockedCmdC = MacBrowserKeyEvent(
            keyCode: MacBrowserInputMapper.keyCodeC,
            characters: "c",
            charactersIgnoringModifiers: "c",
            modifiers: [.command]
        )
        XCTAssertEqual(
            MacBrowserInputMapper.mapKeyDown(enter, hasMarkedText: false, isLocked: true),
            .passthrough
        )
        XCTAssertEqual(
            MacBrowserInputMapper.mapKeyDown(lockedCmdC, hasMarkedText: false, isLocked: true),
            .passthrough
        )
        XCTAssertNil(MacBrowserInputMapper.sanitizePasteText("secret", isLocked: true))
    }

    // MARK: - 2. Scroll Wheel, Mouse Buttons, Hover Coalescing & Paste Capping

    func testWheelDeltasMouseButtonsHoverAndPaste() {
        // Precise trackpad: AppKit positive Y (up) -> Chromium negative Y; negative Y (down) -> positive Y.
        let trackpadDown = MacBrowserInputMapper.wheelDeltas(
            scrollingDeltaX: 5.4,
            scrollingDeltaY: -24.6,
            hasPreciseScrollingDeltas: true
        )
        XCTAssertEqual(trackpadDown, NativeBrowserPoint(x: -5, y: 25))

        // Discrete mouse wheel: scaled by line step (40 px default)
        let mouseWheelDown = MacBrowserInputMapper.wheelDeltas(
            scrollingDeltaX: 0,
            scrollingDeltaY: -3,
            hasPreciseScrollingDeltas: false
        )
        XCTAssertEqual(mouseWheelDown, NativeBrowserPoint(x: 0, y: 120))

        // Non-finite values stay safe at 0
        let nanWheel = MacBrowserInputMapper.wheelDeltas(
            scrollingDeltaX: .nan,
            scrollingDeltaY: .infinity,
            hasPreciseScrollingDeltas: true
        )
        XCTAssertEqual(nanWheel, .zero)

        // Mouse buttons & click counts
        XCTAssertEqual(MacBrowserInputMapper.mouseButton(forAppKitButtonNumber: 0), .left)
        XCTAssertEqual(MacBrowserInputMapper.mouseButton(forAppKitButtonNumber: 1), .right)
        XCTAssertEqual(MacBrowserInputMapper.mouseButton(forAppKitButtonNumber: 2), .middle)
        XCTAssertEqual(MacBrowserInputMapper.mouseButton(forAppKitButtonNumber: 9), .none)
        XCTAssertEqual(MacBrowserInputMapper.clampClickCount(0), 1)
        XCTAssertEqual(MacBrowserInputMapper.clampClickCount(2), 2)
        XCTAssertEqual(MacBrowserInputMapper.clampClickCount(5), 3)

        // 60 Hz hover coalescing
        XCTAssertTrue(MacBrowserInputMapper.shouldSendHoverMove(lastSentAt: 0, now: 100.0))
        XCTAssertFalse(MacBrowserInputMapper.shouldSendHoverMove(lastSentAt: 100.0, now: 100.005))
        XCTAssertTrue(MacBrowserInputMapper.shouldSendHoverMove(lastSentAt: 100.0, now: 100.02))

        // Paste text cap (10,000 chars)
        let oversized = String(repeating: "x", count: NativeBrowserProtocolConstants.maxInsertTextChars + 250)
        let sanitized = MacBrowserInputMapper.sanitizePasteText(oversized, isLocked: false)
        XCTAssertEqual(sanitized?.count, NativeBrowserProtocolConstants.maxInsertTextChars)
        XCTAssertNil(MacBrowserInputMapper.sanitizePasteText("", isLocked: false))
    }

    // MARK: - 3. Memory-Only IME Buffer

    func testIMEBufferCompositionCommitAndWipe() {
        var buf = MacBrowserIMEBuffer()
        XCTAssertFalse(buf.hasMarkedText)
        XCTAssertEqual(buf.markedRangeUTF16.location, NSNotFound)

        buf.setMarkedText("nihao", selectedRange: NSRange(location: 5, length: 0))
        XCTAssertTrue(buf.hasMarkedText)
        XCTAssertEqual(buf.markedRangeUTF16, NSRange(location: 0, length: 5))
        let sub = buf.substring(forProposedUTF16Range: NSRange(location: 2, length: 10))
        XCTAssertEqual(sub?.text, "hao")
        XCTAssertEqual(sub?.actualRange, NSRange(location: 2, length: 3))

        let committed = buf.commitText("你好")
        XCTAssertEqual(committed, "你好")
        XCTAssertFalse(buf.hasMarkedText)

        buf.setMarkedText("temp", selectedRange: NSRange(location: 0, length: 4))
        buf.reset()
        XCTAssertFalse(buf.hasMarkedText)
        XCTAssertEqual(buf.markedText, "")
    }

    // MARK: - 4. NativeBrowserStore Desktop Mouse, Wheel, KeyPair & Serial Clipboard Order

    @MainActor
    func testDesktopMouseWheelKeyAndClipboardCutFIFOOrdering() async {
        let service = MockBrowserService()
        service.firstSendDelayNs = 20_000_000
        let store = NativeBrowserStore(service: service)
        let profile = Self.makeProfile()
        let req = NativeBrowserOpenRequest(browserID: "pocket-mac1", hostID: "mbp", label: "Research")

        store.connect(
            profile: profile,
            request: req,
            viewportSize: NativeBrowserSize(width: 1000, height: 600),
            deviceScaleFactor: 2.0,
            isMobile: false
        )
        await Self.waitUntil { service.latestSocket() != nil }
        guard let socket = service.latestSocket() else {
            XCTFail("Expected socket")
            return
        }

        let meta = NativeBrowserScreencastMetadata(deviceWidth: 1000, deviceHeight: 600)
        socket.emit(.hello(
            version: NativeBrowserProtocolConstants.protocolVersion,
            browser: NativeBrowserInfo(id: "pocket-mac1", kind: .pocket, label: "Research", state: .running),
            sandbox: true
        ))
        socket.emit(.frame(jpegData: Self.sampleJPEG(), metadata: meta))
        await Self.waitUntil { store.connectionState == .connected && store.currentFrame != nil }

        let vp = NativeBrowserSize(width: 1000, height: 600)

        // Hover + Right double-click + Wheel with Shift modifier
        let hover = store.sendDesktopMouseEvent(
            .mouseMoved,
            at: NativeBrowserPoint(x: 250, y: 150),
            viewportSize: vp,
            button: .none,
            explicitUserAction: true
        )
        XCTAssertEqual(hover, NativeBrowserPoint(x: 250, y: 150))

        let rightClick = store.sendDesktopMouseEvent(
            .mousePressed,
            at: NativeBrowserPoint(x: 400, y: 300),
            viewportSize: vp,
            button: .right,
            clickCount: 2,
            modifiers: MacBrowserKeyModifiers.command.cdpMask,
            explicitUserAction: true
        )
        XCTAssertEqual(rightClick, NativeBrowserPoint(x: 400, y: 300))

        let wheel = store.sendDesktopWheel(
            at: NativeBrowserPoint(x: 400, y: 300),
            deltaX: 0,
            deltaY: 120,
            viewportSize: vp,
            modifiers: MacBrowserKeyModifiers.shift.cdpMask,
            explicitUserAction: true
        )
        XCTAssertEqual(wheel, NativeBrowserPoint(x: 0, y: 120))

        // Clipboard cut: { type: "copy" } MUST strictly precede keyDown & keyUp in FIFO order
        store.sendClipboardShortcut(key: "x", code: "KeyX", keyCode: 88, modifiers: 4, explicitUserAction: true)

        await Self.waitUntil {
            socket.snapshotSentFrames().filter {
                $0.contains("\"mouse\"") || $0.contains("\"copy\"") || $0.contains("\"key\"")
            }.count >= 6
        }

        let sent = socket.snapshotSentFrames()
        let copyIdx = sent.firstIndex { $0 == #"{"type":"copy"}"# }
        let keyDownIdx = sent.firstIndex { $0.contains("\"event\":\"keyDown\"") && $0.contains("\"code\":\"KeyX\"") }
        let keyUpIdx = sent.firstIndex { $0.contains("\"event\":\"keyUp\"") && $0.contains("\"code\":\"KeyX\"") }
        XCTAssertNotNil(copyIdx)
        XCTAssertNotNil(keyDownIdx)
        XCTAssertNotNil(keyUpIdx)
        if let c = copyIdx, let d = keyDownIdx, let u = keyUpIdx {
            XCTAssertTrue(c < d && d < u, "Expected copy -> keyDown -> keyUp FIFO order, got \(c), \(d), \(u)")
        }

        let rightFrame = sent.first { $0.contains("\"button\":\"right\"") && $0.contains("\"clickCount\":2") && $0.contains("\"modifiers\":4") }
        XCTAssertNotNil(rightFrame)
        let wheelFrame = sent.first { $0.contains("\"mouseWheel\"") && $0.contains("\"deltaY\":120") && $0.contains("\"modifiers\":8") }
        XCTAssertNotNil(wheelFrame)

        // Anti-bypass & App Lock refusals
        XCTAssertNil(store.sendDesktopMouseEvent(.mousePressed, at: NativeBrowserPoint(x: 10, y: 10), viewportSize: vp, button: .left, explicitUserAction: false))
        XCTAssertNil(store.sendDesktopWheel(at: NativeBrowserPoint(x: 10, y: 10), deltaX: 0, deltaY: 50, viewportSize: vp, explicitUserAction: false))

        store.setLocked(true)
        XCTAssertNil(store.currentFrame)
        XCTAssertNil(store.sendDesktopMouseEvent(.mousePressed, at: NativeBrowserPoint(x: 10, y: 10), viewportSize: vp, button: .left, explicitUserAction: true))
        XCTAssertNil(store.sendDesktopWheel(at: NativeBrowserPoint(x: 10, y: 10), deltaX: 0, deltaY: 50, viewportSize: vp, explicitUserAction: true))
    }

    // MARK: - 5. Deep Links, Hash Route Parsing & FastPathRouter Gating

    func testBrowserDeepLinksAndHashRouteParsing() {
        // Deep link parsing (zero new PocketAgentDeepLink enum cases; routes through .openRoute)
        let standaloneURL = URL(string: "pocketagent://browser/pocket-research_1?help=h_42")!
        XCTAssertEqual(
            PocketAgentDeepLink.parse(standaloneURL),
            .openRoute(rawRoute: "#/browser/pocket-research_1?help=h_42", hostID: nil)
        )

        let hubURL = URL(string: "pocketagent://browser/project-0123456789abcdef?host=mbp")!
        XCTAssertEqual(
            PocketAgentDeepLink.parse(hubURL),
            .openRoute(rawRoute: "#/browser/project-0123456789abcdef", hostID: "mbp")
        )

        let listURL = URL(string: "pocketagent://browsers?host=homesrv")!
        XCTAssertEqual(
            PocketAgentDeepLink.parse(listURL),
            .openRoute(rawRoute: "#/browsers", hostID: "homesrv")
        )

        // Invalid browser IDs & traversal rejected
        XCTAssertNil(PocketAgentDeepLink.parse(URL(string: "pocketagent://browser/not-a-valid-id")!))
        XCTAssertNil(PocketAgentDeepLink.parse(URL(string: "pocketagent://browser/pocket-ok/extra")!))
        XCTAssertNil(PocketAgentDeepLink.parse(URL(string: "pocketagent://browser/pocket-ok?host=../bad")!))

        // Hash route parsing
        let parsedHub = MacBrowserPolicy.parseBrowserHashRoute("#/h/mbp/browser/project-0123456789abcdef?help=help-7")
        XCTAssertEqual(parsedHub?.browserID, "project-0123456789abcdef")
        XCTAssertEqual(parsedHub?.hostID, "mbp")
        XCTAssertEqual(parsedHub?.helpID, "help-7")
        XCTAssertEqual(parsedHub?.openRequest?.fullWebHashRoute, "#/h/mbp/browser/project-0123456789abcdef")

        let parsedList = MacBrowserPolicy.parseBrowserHashRoute("#/h/homesrv/browsers")
        XCTAssertEqual(parsedList, MacBrowserParsedRoute(browserID: nil, hostID: "homesrv", helpID: nil))
        XCTAssertTrue(parsedList?.isListRoute == true)

        XCTAssertNil(MacBrowserPolicy.parseBrowserHashRoute("#/browser/invalid"))
        XCTAssertNil(MacBrowserPolicy.parseBrowserHashRoute("#/notes/vault-1"))
    }

    func testFastPathGatingAndPreferredBrowserSelection() {
        let req = NativeBrowserOpenRequest(browserID: "pocket-agent1", hostID: "mbp", label: "Agent")

        // Locked -> strictly denied regardless of Fast-Path state
        XCTAssertEqual(
            MacBrowserPolicy.resolvePresentation(request: req, fallbackHostID: "mbp", isFastPathEnabled: true, isLocked: true),
            .deniedWhileLocked
        )
        XCTAssertEqual(
            MacBrowserPolicy.resolvePresentation(request: req, fallbackHostID: "mbp", isFastPathEnabled: false, isLocked: true),
            .deniedWhileLocked
        )

        // Fast-Path OFF -> Full Web fallback
        XCTAssertEqual(
            MacBrowserPolicy.resolvePresentation(request: req, fallbackHostID: "mbp", isFastPathEnabled: false, isLocked: false),
            .fullWeb(hashRoute: "#/h/mbp/browser/pocket-agent1")
        )
        XCTAssertEqual(
            MacBrowserPolicy.resolvePresentation(request: nil, fallbackHostID: "mbp", isFastPathEnabled: false, isLocked: false),
            .fullWeb(hashRoute: "#/h/mbp/browsers")
        )

        // Fast-Path ON -> Native viewer or native scope picker
        XCTAssertEqual(
            MacBrowserPolicy.resolvePresentation(request: req, fallbackHostID: "mbp", isFastPathEnabled: true, isLocked: false),
            .nativeViewer(req)
        )
        XCTAssertEqual(
            MacBrowserPolicy.resolvePresentation(request: nil, fallbackHostID: "mbp", isFastPathEnabled: true, isLocked: false),
            .nativePicker(hostID: "mbp")
        )

        // Preferred browser prioritizes active human-help requests over idle/running scopes
        let running = NativeBrowserTreeEntry(
            id: "project-0123456789abcdef",
            kind: .project,
            label: "Repo",
            state: .running,
            pendingHelp: 0,
            hostID: "mbp"
        )
        let helpItem = AttentionBrowserHelpItem(
            browserID: "pocket-travel",
            helpID: "help-9",
            chatID: "chat-2",
            chatTitle: "Travel",
            reason: "Solve 2FA",
            label: "Travel",
            hostID: "mbp"
        )
        let preferred = MacBrowserPolicy.preferredBrowserToOpen(
            browsers: [running],
            inboxHelps: [helpItem],
            selectedHostID: "mbp",
            isLocked: false
        )
        XCTAssertEqual(preferred?.browserID, "pocket-travel")
        XCTAssertEqual(preferred?.initialHelpID, "help-9")
        XCTAssertNil(
            MacBrowserPolicy.preferredBrowserToOpen(
                browsers: [running],
                inboxHelps: [helpItem],
                selectedHostID: "mbp",
                isLocked: true
            )
        )

        // Explicit confirmation metadata for Human-Help Handoff
        let help = NativeBrowserHelpPending(helpId: "h1", chatId: "c1", chatTitle: "Ops", reason: "2FA login")
        let doneConfirm = MacBrowserHandoffConfirmation(help: help, outcome: .done)
        XCTAssertTrue(doneConfirm.alertTitle.contains("Ops"))
        XCTAssertEqual(doneConfirm.confirmButtonTitle, "Hand Back to Agent")
        let cancelConfirm = MacBrowserHandoffConfirmation(help: help, outcome: .cancel)
        XCTAssertEqual(cancelConfirm.confirmButtonTitle, "Cancel Handoff")
    }
}
