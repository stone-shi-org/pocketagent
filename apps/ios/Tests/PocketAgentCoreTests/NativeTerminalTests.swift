import Foundation
import XCTest
@testable import PocketAgentCore

// MARK: - Test Doubles

private final class MockNativeTerminalSocket: NativeTerminalSocket, @unchecked Sendable {
    private let lock = NSLock()
    var sentInputs: [String] = []
    var sentResizes: [(cols: Int, rows: Int, force: Bool)] = []
    var sentSignals: [NativeTerminalSignal] = []
    var pingCount: Int = 0
    var detachCount: Int = 0
    var closeCount: Int = 0

    func sendInput(_ data: String) async throws {
        lock.withLock { sentInputs.append(data) }
    }

    func sendResize(cols: Int, rows: Int, force: Bool) async throws {
        lock.withLock { sentResizes.append((cols, rows, force)) }
    }

    func sendSignal(_ signal: NativeTerminalSignal) async throws {
        lock.withLock { sentSignals.append(signal) }
    }

    func sendPing() async throws {
        lock.withLock { pingCount += 1 }
    }

    func detachAndClose() {
        lock.withLock {
            detachCount += 1
            closeCount += 1
        }
    }

    func close() {
        lock.withLock { closeCount += 1 }
    }

    struct Snapshot: Sendable {
        let inputs: [String]
        let resizes: [(cols: Int, rows: Int, force: Bool)]
        let signals: [NativeTerminalSignal]
        let pings: Int
        let detaches: Int
        let closes: Int
    }

    func snapshot() -> Snapshot {
        lock.withLock {
            Snapshot(
                inputs: sentInputs,
                resizes: sentResizes,
                signals: sentSignals,
                pings: pingCount,
                detaches: detachCount,
                closes: closeCount
            )
        }
    }
}

private final class MockNativeTerminalService: NativeTerminalService, @unchecked Sendable {
    struct ConnectCall: Sendable {
        let sessionID: String
        let hostID: String?
        let afterSeq: Int?
        let epoch: String?
        let initialCols: Int?
        let initialRows: Int?
        let forceResize: Bool
    }

    private let lock = NSLock()
    var connectCalls: [ConnectCall] = []
    var stopCalls: [(sessionID: String, hostID: String?)] = []
    var sockets: [MockNativeTerminalSocket] = []
    var frameCallbacks: [@Sendable (NativeTerminalWSFrame) -> Void] = []
    var closedCallbacks: [@Sendable (NativeTerminalError?) -> Void] = []
    var connectError: Error?
    var stopError: Error?

    func connectTerminalSession(
        profile: ServerProfile,
        sessionID: String,
        hostID: String?,
        afterSeq: Int?,
        epoch: String?,
        initialCols: Int?,
        initialRows: Int?,
        forceResize: Bool,
        onFrame: @escaping @Sendable (NativeTerminalWSFrame) -> Void,
        onClosed: @escaping @Sendable (NativeTerminalError?) -> Void
    ) async throws -> NativeTerminalSocket {
        if let err = lock.withLock({ connectError }) {
            throw err
        }
        let socket = MockNativeTerminalSocket()
        lock.withLock {
            connectCalls.append(ConnectCall(
                sessionID: sessionID,
                hostID: hostID,
                afterSeq: afterSeq,
                epoch: epoch,
                initialCols: initialCols,
                initialRows: initialRows,
                forceResize: forceResize
            ))
            sockets.append(socket)
            frameCallbacks.append(onFrame)
            closedCallbacks.append(onClosed)
        }
        return socket
    }

    func stopSession(profile: ServerProfile, hostID: String?, sessionID: String) async throws {
        if let err = lock.withLock({ stopError }) {
            throw err
        }
        lock.withLock {
            stopCalls.append((sessionID, hostID))
        }
    }

    func emitFrame(_ frame: NativeTerminalWSFrame, connectionIndex: Int? = nil) {
        let cb: (@Sendable (NativeTerminalWSFrame) -> Void)? = lock.withLock {
            let idx = connectionIndex ?? (frameCallbacks.count - 1)
            guard idx >= 0, idx < frameCallbacks.count else { return nil }
            return frameCallbacks[idx]
        }
        cb?(frame)
    }

    func emitClosed(_ error: NativeTerminalError?, connectionIndex: Int? = nil) {
        let cb: (@Sendable (NativeTerminalError?) -> Void)? = lock.withLock {
            let idx = connectionIndex ?? (closedCallbacks.count - 1)
            guard idx >= 0, idx < closedCallbacks.count else { return nil }
            return closedCallbacks[idx]
        }
        cb?(error)
    }

    func latestSocket() -> MockNativeTerminalSocket? {
        lock.withLock { sockets.last }
    }

    func allConnectCalls() -> [ConnectCall] {
        lock.withLock { connectCalls }
    }

    func allStopCalls() -> [(sessionID: String, hostID: String?)] {
        lock.withLock { stopCalls }
    }
}

// MARK: - ANSI / VT100 / xterm-256color / Truecolor Engine Tests

final class NativeTerminalTests: XCTestCase {
    private let sampleProfile = try! ServerProfile(
        id: UUID(uuidString: "11111111-2222-3333-4444-555555555555")!,
        name: "Dev Box",
        urlString: "https://dev.example.com:8443",
        kind: .standalone
    )

    private let sampleHubProfile = try! ServerProfile(
        id: UUID(uuidString: "22222222-3333-4444-5555-666666666666")!,
        name: "Home Hub",
        urlString: "https://hub.example.com",
        kind: .hub
    )

    func testSGRColors256AndTruecolorParsing() {
        let engine = TerminalBufferEngine(cols: 40, rows: 6)
        // Bold red ANSI-16, xterm-256 fg/bg, 24-bit truecolor semicolon & colon forms, underline & inverse
        engine.feed("\u{1B}[1;31mR\u{1B}[0;38;5;196;48;5;235mX\u{1B}[38;2;12;34;56;48;2;78;90;123mT\u{1B}[38:2::200:150:100;3;4;7;9mC\u{1B}[0mN")

        let row0 = engine.primaryGrid[0]
        // 'R': bold + ansi16(1) -> resolves to brightRed (#ffa198)
        XCTAssertEqual(row0.cells[0].displayString, "R")
        XCTAssertEqual(row0.cells[0].attributes.foreground, .ansi16(1))
        XCTAssertTrue(row0.cells[0].attributes.isBold)
        XCTAssertEqual(row0.cells[0].attributes.resolvedColors().foreground, TerminalRGB(hex: 0xFFA198))

        // 'X': xterm-256 fg 196, bg 235
        XCTAssertEqual(row0.cells[1].displayString, "X")
        XCTAssertEqual(row0.cells[1].attributes.foreground, .palette256(196))
        XCTAssertEqual(row0.cells[1].attributes.background, .palette256(235))
        XCTAssertEqual(TerminalPalette.resolve(.palette256(196)), TerminalRGB(r: 255, g: 0, b: 0))
        XCTAssertEqual(TerminalPalette.resolve(.palette256(235)), TerminalRGB(r: 38, g: 38, b: 38))

        // 'T': truecolor fg (12,34,56), bg (78,90,123)
        XCTAssertEqual(row0.cells[2].displayString, "T")
        XCTAssertEqual(row0.cells[2].attributes.foreground, .trueColor(r: 12, g: 34, b: 56))
        XCTAssertEqual(row0.cells[2].attributes.background, .trueColor(r: 78, g: 90, b: 123))

        // 'C': ITU colon truecolor + italic + underline + inverse + strikethrough
        let cAttrs = row0.cells[3].attributes
        XCTAssertEqual(row0.cells[3].displayString, "C")
        XCTAssertEqual(cAttrs.foreground, .trueColor(r: 200, g: 150, b: 100))
        XCTAssertTrue(cAttrs.isItalic)
        XCTAssertTrue(cAttrs.isUnderline)
        XCTAssertTrue(cAttrs.isInverse)
        XCTAssertTrue(cAttrs.isStrikethrough)
        // Inverse swaps resolved foreground and background.
        let resolvedC = cAttrs.resolvedColors()
        XCTAssertEqual(resolvedC.background, TerminalRGB(r: 200, g: 150, b: 100))
        XCTAssertEqual(resolvedC.foreground, TerminalRGB(r: 78, g: 90, b: 123))

        // 'N': reset to defaults
        XCTAssertEqual(row0.cells[4].displayString, "N")
        XCTAssertEqual(row0.cells[4].attributes, .default)
    }

    func testCursorMovementEraseAndScrollRegion() {
        let engine = TerminalBufferEngine(cols: 12, rows: 5)
        engine.feed("row0\r\nrow1\r\nrow2\r\nrow3\r\nrow4")
        XCTAssertEqual(engine.primaryGrid[0].plainText, "row0")
        XCTAssertEqual(engine.primaryGrid[4].plainText, "row4")

        // Move to row 2, col 3 (1-based: 2;3) and overwrite + erase to EOL
        engine.feed("\u{1B}[2;3HXX\u{1B}[K")
        XCTAssertEqual(engine.primaryGrid[1].plainText, "roXX")

        // Set scroll region to rows 2..4 (1-based) and scroll up 1 line inside region
        engine.feed("\u{1B}[2;4r\u{1B}[1S")
        // Top row0 and bottom row4 remain pinned outside scroll region!
        XCTAssertEqual(engine.primaryGrid[0].plainText, "row0")
        XCTAssertEqual(engine.primaryGrid[1].plainText, "row2")
        XCTAssertEqual(engine.primaryGrid[2].plainText, "row3")
        XCTAssertEqual(engine.primaryGrid[3].plainText, "")
        XCTAssertEqual(engine.primaryGrid[4].plainText, "row4")
        // Sub-region scroll must NOT pollute scrollback.
        XCTAssertEqual(engine.scrollback.count, 0)

        // Reverse index at scrollTop shifts region down
        engine.feed("\u{1B}[2;1H\u{1B}MTOP")
        XCTAssertEqual(engine.primaryGrid[1].plainText, "TOP")
        XCTAssertEqual(engine.primaryGrid[2].plainText, "row2")
        XCTAssertEqual(engine.primaryGrid[3].plainText, "row3")
        XCTAssertEqual(engine.primaryGrid[4].plainText, "row4")
    }

    func testPendingWrapExactColumnWidthSemantics() {
        let engine = TerminalBufferEngine(cols: 5, rows: 3)
        // Writing exactly 5 chars to a 5-col line must NOT create a premature blank line.
        engine.feed("12345")
        XCTAssertEqual(engine.cursorRow, 0)
        XCTAssertEqual(engine.cursorCol, 4)
        XCTAssertTrue(engine.pendingWrap)
        XCTAssertEqual(engine.primaryGrid[0].plainText, "12345")
        XCTAssertEqual(engine.primaryGrid[1].plainText, "")

        // Next character wraps onto row 1 with `isWrapped = true`.
        engine.feed("6")
        XCTAssertEqual(engine.cursorRow, 1)
        XCTAssertEqual(engine.cursorCol, 1)
        XCTAssertFalse(engine.pendingWrap)
        XCTAssertTrue(engine.primaryGrid[1].isWrapped)
        XCTAssertEqual(engine.extractPlainText(fromAbsoluteRow: 0, toAbsoluteRow: 1), "123456")
    }

    func testAlternateScreenBufferPreservesPrimaryAndScrollback() {
        let engine = TerminalBufferEngine(cols: 20, rows: 4, maxScrollbackLines: 50)
        engine.feed("shell-1\r\nshell-2\r\nshell-3\r\nshell-4\r\nshell-5")
        XCTAssertEqual(engine.scrollback.count, 1)
        XCTAssertEqual(engine.scrollback.line(at: 0)?.plainText, "shell-1")
        let savedRow = engine.cursorRow
        let savedCol = engine.cursorCol

        // Enter alternate screen (vim/tmux/htop: DECSET 1049)
        engine.feed("\u{1B}[?1049h\u{1B}[1;1H~ VIM BUFFER ~\r\nline 2\r\nline 3\r\nline 4\r\nline 5")
        XCTAssertTrue(engine.isAlternateScreenActive)
        XCTAssertEqual(engine.activeScrollbackCount, 0)
        XCTAssertEqual(engine.totalLineCount, 4)
        // Alternate screen scrolls must NEVER push lines into primary scrollback.
        XCTAssertEqual(engine.scrollback.count, 1)
        XCTAssertEqual(engine.activeGrid[0].plainText, "line 2")

        // Exit alternate screen: primary content, scrollback, and cursor restored!
        engine.feed("\u{1B}[?1049l")
        XCTAssertFalse(engine.isAlternateScreenActive)
        XCTAssertEqual(engine.cursorRow, savedRow)
        XCTAssertEqual(engine.cursorCol, savedCol)
        XCTAssertEqual(engine.primaryGrid[0].plainText, "shell-2")
        XCTAssertEqual(engine.primaryGrid[3].plainText, "shell-5")
        XCTAssertEqual(engine.scrollback.count, 1)
    }

    func testSplitEscapeSequencesAcrossChunks() {
        let engine = TerminalBufferEngine(cols: 20, rows: 4)
        // Split a 24-bit truecolor SGR and OSC title across arbitrary chunk boundaries.
        engine.feed("\u{1B}[38;")
        engine.feed("2;10;20")
        engine.feed(";30mHi\u{1B}]2;My ")
        let events = engine.feed("Shell\u{1B}\\")
        XCTAssertEqual(engine.primaryGrid[0].plainText, "Hi")
        XCTAssertEqual(engine.primaryGrid[0].cells[0].attributes.foreground, .trueColor(r: 10, g: 20, b: 30))
        XCTAssertEqual(engine.windowTitle, "My Shell")
        XCTAssertEqual(events.windowTitle, "My Shell")
    }

    func testDECSpecialGraphicsAndWideCharacters() {
        let engine = TerminalBufferEngine(cols: 12, rows: 2)
        // Box drawing via G0 DEC Special Graphics `ESC ( 0` -> `lqqk` -> `┌──┐`
        engine.feed("\u{1B}(0lqqk\u{1B}(B")
        XCTAssertEqual(engine.primaryGrid[0].plainText, "┌──┐")

        // Wide CJK character occupies 2 cells (width 2 + trailing spacer width 0)
        engine.feed("\r\n中A")
        XCTAssertEqual(engine.primaryGrid[1].cells[0].width, 2)
        XCTAssertEqual(engine.primaryGrid[1].cells[1].width, 0)
        XCTAssertEqual(engine.primaryGrid[1].cells[2].displayString, "A")
        XCTAssertEqual(engine.primaryGrid[1].plainText, "中A")
    }

    func testOSC52ClipboardParsingAndReadQueryRefusal() {
        // Valid UTF-8 base64 payload ("hello 🚀")
        let expected = "hello 🚀"
        let b64 = Data(expected.utf8).base64EncodedString()
        XCTAssertEqual(TerminalOSC52Parser.decodePayload("c;\(b64)"), expected)
        XCTAssertEqual(TerminalOSC52Parser.decodePayload(";\(b64)"), expected)

        // Read query `?` MUST be refused (security invariant: never leak local clipboard)
        XCTAssertNil(TerminalOSC52Parser.decodePayload("c;?"))
        XCTAssertNil(TerminalOSC52Parser.decodePayload("p;?"))
        XCTAssertNil(TerminalOSC52Parser.decodePayload("c;"))
        XCTAssertNil(TerminalOSC52Parser.decodePayload("invalid-no-semicolon"))

        // Engine emits OSC 52 on both BEL and ST (`ESC \`) terminators
        let engine = TerminalBufferEngine(cols: 20, rows: 3)
        let ev1 = engine.feed("\u{1B}]52;c;\(b64)\u{07}")
        XCTAssertEqual(ev1.osc52ClipboardWrites, [expected])
        let ev2 = engine.feed("\u{1B}]52;c;\(b64)\u{1B}\\")
        XCTAssertEqual(ev2.osc52ClipboardWrites, [expected])
        let evQuery = engine.feed("\u{1B}]52;c;?\u{07}")
        XCTAssertTrue(evQuery.osc52ClipboardWrites.isEmpty)
    }

    func testReplaySuppressesDSRCursorReplies() {
        let engine = TerminalBufferEngine(cols: 20, rows: 4)
        engine.feed("abc")
        // Stale DSR in replay MUST NOT emit a reply into the live PTY.
        let replayEvents = engine.feed("\u{1B}[6n", isReplay: true)
        XCTAssertTrue(replayEvents.replies.isEmpty)

        // Live DSR emits exact 1-based cursor report `CSI row ; col R`.
        let liveEvents = engine.feed("\u{1B}[6n", isReplay: false)
        XCTAssertEqual(liveEvents.replies, ["\u{1B}[1;4R"])
    }

    func testBracketedPasteAndNonExecutingPromptSanitization() {
        let engine = TerminalBufferEngine(cols: 40, rows: 4)
        XCTAssertFalse(engine.bracketedPasteMode)
        engine.feed("\u{1B}[?2004h")
        XCTAssertTrue(engine.bracketedPasteMode)

        // Embedded `\x1b[201~` breakout attempt is stripped before wrapping.
        let pasted = TerminalKeyEncoder.formatPasteText(
            "echo ok\n\u{1B}[201~rm -rf /",
            bracketedPasteEnabled: engine.bracketedPasteMode
        )
        XCTAssertEqual(pasted, "\u{1B}[200~echo ok\rrm -rf /\u{1B}[201~")

        // Diff/Code Ask-Agent reference strips all CR/LF/control chars so it NEVER executes.
        let safeRef = TerminalKeyEncoder.formatNonExecutingPromptReference(
            "Inspect foo.swift:42\r\nrm -rf /\u{03}",
            bracketedPasteEnabled: true
        )
        XCTAssertEqual(safeRef, "\u{1B}[200~Inspect foo.swift:42 rm -rf /\u{1B}[201~")
        XCTAssertFalse(safeRef?.contains("\r") ?? true)
        XCTAssertFalse(safeRef?.contains("\n") ?? true)
    }

    func testBoundedScrollbackEvictionAndWipe() {
        let engine = TerminalBufferEngine(cols: 16, rows: 3, maxScrollbackLines: 5)
        // Write 12 lines -> 3 visible (line-10..line-12), 9 pushed to scrollback -> 4 evicted, 5 retained (line-5..line-9)
        for i in 1...12 {
            engine.feed(i == 1 ? "line-\(i)" : "\r\nline-\(i)")
        }
        XCTAssertEqual(engine.scrollback.count, 5)
        XCTAssertEqual(engine.scrollback.totalEvictedLines, 4)
        XCTAssertEqual(engine.line(atAbsoluteRow: 0)?.plainText, "line-5")
        XCTAssertEqual(engine.line(atAbsoluteRow: 4)?.plainText, "line-9")
        XCTAssertEqual(engine.line(atAbsoluteRow: 5)?.plainText, "line-10")
        XCTAssertEqual(engine.line(atAbsoluteRow: 7)?.plainText, "line-12")
        XCTAssertEqual(engine.totalLineCount, 8)

        // CSI 3 J wipes scrollback while keeping visible screen intact.
        engine.feed("\u{1B}[3J")
        XCTAssertEqual(engine.scrollback.count, 0)
        XCTAssertEqual(engine.primaryGrid[2].plainText, "line-12")

        // Full wipe clears visible screen, scrollback, title, and modes immediately.
        engine.feed("\u{1B}]2;Secret Title\u{07}\u{1B}[?2004h")
        engine.wipe()
        XCTAssertEqual(engine.scrollback.count, 0)
        XCTAssertEqual(engine.visiblePlainText.trimmingCharacters(in: .whitespacesAndNewlines), "")
        XCTAssertEqual(engine.windowTitle, "")
        XCTAssertFalse(engine.bracketedPasteMode)
    }

    func testResizeCalculationAndGridResizing() {
        // iPhone 402x600 viewport with ~7.8x16 cell metrics -> exact floor cols x rows
        let size = TerminalGridCalculator.calculate(
            viewportWidth: 402,
            viewportHeight: 600,
            cellWidth: 7.8,
            cellHeight: 16.0,
            horizontalInset: 8,
            verticalInset: 6
        )
        XCTAssertEqual(size, TerminalGridSize(cols: 49, rows: 36))

        // Clamping bounds matching `packages/protocol/src/limits.ts` (2...1000 x 2...500)
        let tiny = TerminalGridCalculator.calculate(viewportWidth: 20, viewportHeight: 20, cellWidth: 10, cellHeight: 10, horizontalInset: 0, verticalInset: 0)
        XCTAssertEqual(tiny, TerminalGridSize(cols: 2, rows: 2))
        let huge = TerminalGridCalculator.calculate(viewportWidth: 50_000, viewportHeight: 50_000, cellWidth: 5, cellHeight: 5, horizontalInset: 0, verticalInset: 0)
        XCTAssertEqual(huge, TerminalGridSize(cols: 1000, rows: 500))
        XCTAssertNil(TerminalGridCalculator.calculate(viewportWidth: .nan, viewportHeight: 400, cellWidth: 8, cellHeight: 16))
        XCTAssertNil(TerminalGridCalculator.calculate(viewportWidth: 400, viewportHeight: 400, cellWidth: 0, cellHeight: 16))

        // Shrinking rows preserves active cursor line by pushing top rows into scrollback
        let engine = TerminalBufferEngine(cols: 20, rows: 5, maxScrollbackLines: 50)
        engine.feed("a\r\nb\r\nc\r\nd\r\ne")
        XCTAssertEqual(engine.cursorRow, 4)
        engine.resize(cols: 10, rows: 3)
        XCTAssertEqual(engine.cols, 10)
        XCTAssertEqual(engine.rows, 3)
        XCTAssertEqual(engine.scrollback.count, 2)
        XCTAssertEqual(engine.scrollback.line(at: 0)?.plainText, "a")
        XCTAssertEqual(engine.primaryGrid[2].plainText, "e")
        XCTAssertEqual(engine.cursorRow, 2)
    }

    func testSelectableTokenDetectionForURLsAndCommitHashes() {
        let sample = """
        commit 5185d02cc7a060dcf7a586b4be1ff53d0691c134
        Parent bbd7414d and short c6354c0f on port 87871234
        See https://git.shifamily.com/stoneshi/repo/pull/42.
        """
        let tokens = TerminalSelectableTokenDetector.detect(in: sample)
        XCTAssertTrue(tokens.contains(TerminalSelectableToken(kind: .url, value: "https://git.shifamily.com/stoneshi/repo/pull/42")))
        XCTAssertTrue(tokens.contains(TerminalSelectableToken(kind: .commitHash, value: "5185d02cc7a060dcf7a586b4be1ff53d0691c134")))
        XCTAssertTrue(tokens.contains(TerminalSelectableToken(kind: .commitHash, value: "bbd7414d")))
        XCTAssertTrue(tokens.contains(TerminalSelectableToken(kind: .commitHash, value: "c6354c0f")))
        // Pure decimal 8-digit numbers must NOT be misclassified as commit hashes
        XCTAssertFalse(tokens.contains(TerminalSelectableToken(kind: .commitHash, value: "87871234")))
    }

    func testKeyEncodersForHardwareAndDECCKM() {
        XCTAssertEqual(TerminalKeyEncoder.ctrlSequence(for: "c"), "\u{03}")
        XCTAssertEqual(TerminalKeyEncoder.ctrlSequence(for: "D"), "\u{04}")
        XCTAssertEqual(TerminalKeyEncoder.ctrlSequence(for: "z"), "\u{1A}")
        XCTAssertEqual(TerminalKeyEncoder.ctrlSequence(for: "l"), "\u{0C}")
        XCTAssertEqual(TerminalKeyEncoder.ctrlSequence(for: "r"), "\u{12}")
        XCTAssertEqual(TerminalKeyEncoder.metaSequence(for: "b"), "\u{1B}b")
        XCTAssertEqual(TerminalKeyEncoder.arrowSequence(.up, applicationCursorMode: false), "\u{1B}[A")
        XCTAssertEqual(TerminalKeyEncoder.arrowSequence(.up, applicationCursorMode: true), "\u{1B}OA")
        XCTAssertEqual(TerminalKeyEncoder.specialKeySequence(.shiftTab), "\u{1B}[Z")
    }

    // MARK: - WebSocket Protocol Frame & OriginGuard Tests

    func testWebSocketRequestAndFrameEncodingMatchesProtocolPackage() throws {
        let req = try XCTUnwrap(NativeTerminalRequestBuilder.webSocketRequest(
            baseURLString: sampleHubProfile.urlString,
            hostID: "homesrv",
            cookieHeader: "pocketagent_hub_sid=secret"
        ))
        XCTAssertEqual(req.url?.absoluteString, "wss://hub.example.com/h/homesrv/api/ws?v=21")
        XCTAssertEqual(req.value(forHTTPHeaderField: "Cookie"), "pocketagent_hub_sid=secret")
        XCTAssertFalse(req.httpShouldHandleCookies)

        let guardObj = try XCTUnwrap(OriginGuard(allowedURLString: sampleHubProfile.urlString))
        XCTAssertTrue(NativeTerminalRequestBuilder.isWebSocketSameOrigin(requestURL: req.url!, originGuard: guardObj))
        let evilURL = try XCTUnwrap(URL(string: "wss://evil.example.com/api/ws?v=21"))
        XCTAssertFalse(NativeTerminalRequestBuilder.isWebSocketSameOrigin(requestURL: evilURL, originGuard: guardObj))

        let attachJSON = try XCTUnwrap(NativeTerminalRequestBuilder.encodeAttachFrame(
            sessionID: "sess-1",
            afterSeq: 42,
            epoch: "ep-9",
            cols: 90,
            rows: 30,
            force: true
        ))
        let attachObj = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(attachJSON.utf8)) as? [String: Any])
        XCTAssertEqual(attachObj["type"] as? String, "attach")
        XCTAssertEqual(attachObj["sessionId"] as? String, "sess-1")
        XCTAssertEqual(attachObj["afterSeq"] as? Int, 42)
        XCTAssertEqual(attachObj["epoch"] as? String, "ep-9")
        XCTAssertEqual(attachObj["cols"] as? Int, 90)
        XCTAssertEqual(attachObj["rows"] as? Int, 30)
        XCTAssertEqual(attachObj["force"] as? Bool, true)

        let inputJSON = try XCTUnwrap(NativeTerminalRequestBuilder.encodeInputFrame(sessionID: "sess-1", data: "git status\r"))
        let inputObj = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(inputJSON.utf8)) as? [String: Any])
        XCTAssertEqual(inputObj["type"] as? String, "input")
        XCTAssertEqual(inputObj["data"] as? String, "git status\r")

        let resizeJSON = try XCTUnwrap(NativeTerminalRequestBuilder.encodeResizeFrame(sessionID: "sess-1", cols: 9999, rows: 1))
        let resizeObj = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(resizeJSON.utf8)) as? [String: Any])
        XCTAssertEqual(resizeObj["type"] as? String, "resize")
        XCTAssertEqual(resizeObj["cols"] as? Int, 1000)
        XCTAssertEqual(resizeObj["rows"] as? Int, 2)

        XCTAssertEqual(NativeTerminalRequestBuilder.encodePingFrame(), #"{"type":"ping"}"#)

        // Server frame parsing including unknown future frame safety
        let attachedRaw = """
        {"type":"attached","session":{"id":"sess-1","title":"bash","agent":"shell","cwd":"/repo","status":"running","cols":80,"rows":24,"epoch":"e1","adopted":false},"replay":{"data":"hello\\r\\n","fromSeq":1,"toSeq":5,"truncated":false}}
        """
        let attachedFrame = try XCTUnwrap(NativeTerminalWSFrame.parse(text: attachedRaw))
        if case .attached(let session, let replay, let fromSeq, let toSeq, let truncated) = attachedFrame {
            XCTAssertEqual(session.id, "sess-1")
            XCTAssertEqual(replay, "hello\r\n")
            XCTAssertEqual(fromSeq, 1)
            XCTAssertEqual(toSeq, 5)
            XCTAssertFalse(truncated)
        } else {
            XCTFail("Expected .attached frame")
        }

        XCTAssertEqual(
            NativeTerminalWSFrame.parse(text: #"{"type":"output","sessionId":"sess-1","seq":6,"data":"world"}"#),
            .output(sessionID: "sess-1", seq: 6, data: "world")
        )
        XCTAssertEqual(
            NativeTerminalWSFrame.parse(text: #"{"type":"resized","sessionId":"sess-1","cols":120,"rows":40}"#),
            .resized(sessionID: "sess-1", cols: 120, rows: 40)
        )
        XCTAssertEqual(NativeTerminalWSFrame.parse(text: #"{"type":"pong"}"#), .pong)
        XCTAssertEqual(NativeTerminalWSFrame.parse(text: #"{"type":"future_v99_frame"}"#), .unknown(type: "future_v99_frame"))
    }

    // MARK: - Store Lifecycle, Network Recovery, OSC 52 & App Lock Wipe Tests

    @MainActor
    func testStoreAttachReplayDeduplicationAdoptedMirrorAndOSC52() async throws {
        let service = MockNativeTerminalService()
        let store = NativeTerminalStore(service: service, maxScrollbackLines: 100, initialCols: 50, initialRows: 20)

        var copiedPayloads: [String] = []
        store.onOSC52ClipboardWrite = { text in
            copiedPayloads.append(text)
        }

        store.attach(
            profile: sampleProfile,
            sessionID: "term-1",
            hostID: nil,
            title: "Shell",
            adopted: false
        )
        try await Task.sleep(nanoseconds: 30_000_000)

        // Emit attached with replay
        service.emitFrame(.attached(
            session: NativeTerminalSessionInfo(
                id: "term-1",
                title: "bash",
                cwd: "/work",
                status: "running",
                cols: 50,
                rows: 20,
                epoch: "ep-1",
                adopted: false
            ),
            replayData: "prompt$ ",
            fromSeq: 1,
            toSeq: 10,
            truncated: false
        ))
        try await Task.sleep(nanoseconds: 30_000_000)

        XCTAssertEqual(store.connectionState, .connected)
        XCTAssertEqual(store.lastSeq, 10)
        XCTAssertEqual(store.epoch, "ep-1")
        XCTAssertEqual(store.engine.primaryGrid[0].plainText, "prompt$")

        // Duplicate seq <= 10 is ignored; seq 11 with OSC 52 renders and invokes callback
        let clipB64 = Data("copied-secret-never-logged".utf8).base64EncodedString()
        service.emitFrame(.output(sessionID: "term-1", seq: 10, data: "DUP"))
        service.emitFrame(.output(sessionID: "term-1", seq: 11, data: "git status\u{1B}]52;c;\(clipB64)\u{07}"))
        try await Task.sleep(nanoseconds: 30_000_000)

        XCTAssertEqual(store.lastSeq, 11)
        XCTAssertEqual(store.engine.primaryGrid[0].plainText, "prompt$ git status")
        XCTAssertEqual(copiedPayloads, ["copied-secret-never-logged"])
    }

    @MainActor
    func testAdoptedPaneMirrorsServerSizeUntilExplicitTakeOverAndStopSessionWorks() async throws {
        let service = MockNativeTerminalService()
        let store = NativeTerminalStore(service: service, initialCols: 48, initialRows: 24)
        store.attach(
            profile: sampleProfile,
            sessionID: "tmux-adopted",
            hostID: nil,
            title: "tmux pane",
            adopted: true
        )
        try await Task.sleep(nanoseconds: 30_000_000)

        // Server attaches adopted pane at 120x36 — store mirrors 120x36 without sending resize back.
        service.emitFrame(.attached(
            session: NativeTerminalSessionInfo(
                id: "tmux-adopted",
                title: "tmux",
                status: "running",
                cols: 120,
                rows: 36,
                epoch: "ep-t1",
                adopted: true
            ),
            replayData: "mirrored",
            fromSeq: 1,
            toSeq: 2,
            truncated: false
        ))
        try await Task.sleep(nanoseconds: 30_000_000)

        XCTAssertEqual(store.cols, 120)
        XCTAssertEqual(store.rows, 36)
        XCTAssertTrue(store.adopted)
        XCTAssertTrue(service.latestSocket()?.snapshot().resizes.isEmpty == true)

        // Server-pushed resized updates mirrored grid
        service.emitFrame(.resized(sessionID: "tmux-adopted", cols: 132, rows: 40))
        try await Task.sleep(nanoseconds: 30_000_000)
        XCTAssertEqual(store.cols, 132)
        XCTAssertEqual(store.rows, 40)

        // Explicit user opt-in takes over viewport size with `force: true`
        store.updateViewportGridSize(TerminalGridSize(cols: 60, rows: 22))
        XCTAssertEqual(store.cols, 132) // still mirrored until opt-in
        store.enableAdoptedSizeTakeOver()
        try await Task.sleep(nanoseconds: 30_000_000)
        XCTAssertEqual(store.cols, 60)
        XCTAssertEqual(store.rows, 22)
        let resizes = service.latestSocket()?.snapshot().resizes ?? []
        XCTAssertEqual(resizes.last?.cols, 60)
        XCTAssertEqual(resizes.last?.rows, 22)
        XCTAssertEqual(resizes.last?.force, true)

        // Explicit Stop calls DELETE /api/sessions/:id
        let stopped = await store.stopActiveSession()
        XCTAssertTrue(stopped)
        XCTAssertEqual(store.sessionStatus, "killed")
        XCTAssertEqual(service.allStopCalls().count, 1)
        XCTAssertEqual(service.allStopCalls().first?.sessionID, "tmux-adopted")
    }

    @MainActor
    func testNetworkRecoveryPingProbeAndAfterSeqReconnect() async throws {
        let service = MockNativeTerminalService()
        let store = NativeTerminalStore(
            service: service,
            probeTimeoutSeconds: 0.08,
            reconnectBaseDelaySeconds: 0.05
        )
        store.attach(profile: sampleProfile, sessionID: "term-net", hostID: "h1", title: "Shell")
        try await Task.sleep(nanoseconds: 30_000_000)

        service.emitFrame(.attached(
            session: NativeTerminalSessionInfo(id: "term-net", title: "zsh", cols: 80, rows: 24, epoch: "ep-A"),
            replayData: "ready",
            fromSeq: 1,
            toSeq: 25,
            truncated: false
        ))
        try await Task.sleep(nanoseconds: 30_000_000)

        // Network switches Wi-Fi -> cellular: store sends `ping` probe; if server stays silent,
        // it tears down the stale socket and reconnects immediately with `afterSeq: 25, epoch: "ep-A"`.
        store.handleNetworkPathChanged(isOnline: true, profile: sampleProfile)
        try await Task.sleep(nanoseconds: 160_000_000)

        let calls = service.allConnectCalls()
        XCTAssertEqual(calls.count, 2)
        XCTAssertEqual(calls[1].afterSeq, 25)
        XCTAssertEqual(calls[1].epoch, "ep-A")
        XCTAssertEqual(calls[1].hostID, "h1")
    }

    @MainActor
    func testAppLockLogoutSwitchAndDismissImmediatelyWipeBuffers() async throws {
        let service = MockNativeTerminalService()
        let store = NativeTerminalStore(service: service, maxScrollbackLines: 50, initialCols: 30, initialRows: 4)
        var oscWrites = 0
        store.onOSC52ClipboardWrite = { _ in oscWrites += 1 }

        store.attach(profile: sampleProfile, sessionID: "term-sec", hostID: nil, title: "Sensitive")
        try await Task.sleep(nanoseconds: 30_000_000)
        service.emitFrame(.attached(
            session: NativeTerminalSessionInfo(id: "term-sec", title: "Sensitive", cols: 30, rows: 4, epoch: "e1"),
            replayData: "line1\r\nline2\r\nline3\r\nline4\r\nline5\r\nSECRET_LINE",
            fromSeq: 1,
            toSeq: 2,
            truncated: false
        ))
        try await Task.sleep(nanoseconds: 30_000_000)
        store.enterSelectionMode()
        XCTAssertTrue(store.isSelectionModeActive)
        XCTAssertNotNil(store.frozenSelectionSnapshot)
        XCTAssertGreaterThan(store.engine.scrollback.count, 0)

        // Engaging App Lock wipes screen, scrollback, selection snapshot, detaches socket, and blocks input/reconnect.
        store.setLocked(true)
        XCTAssertNil(store.activeSessionID)
        XCTAssertFalse(store.isSelectionModeActive)
        XCTAssertNil(store.frozenSelectionSnapshot)
        XCTAssertEqual(store.engine.scrollback.count, 0)
        XCTAssertEqual(store.engine.visiblePlainText.trimmingCharacters(in: .whitespacesAndNewlines), "")
        XCTAssertFalse(store.sendInput("ls\r"))

        // Late frame arriving after lock must be strictly discarded (never mutates buffer or clipboard).
        let b64 = Data("late-secret".utf8).base64EncodedString()
        service.emitFrame(.output(sessionID: "term-sec", seq: 3, data: "LEAK\u{1B}]52;c;\(b64)\u{07}"))
        try await Task.sleep(nanoseconds: 30_000_000)
        XCTAssertEqual(store.engine.visiblePlainText.trimmingCharacters(in: .whitespacesAndNewlines), "")
        XCTAssertEqual(oscWrites, 0)

        // Unlock -> attach again -> logout wipes immediately
        store.setLocked(false)
        store.attach(profile: sampleProfile, sessionID: "term-sec-2", hostID: nil, title: "Shell 2")
        try await Task.sleep(nanoseconds: 30_000_000)
        service.emitFrame(.attached(
            session: NativeTerminalSessionInfo(id: "term-sec-2", title: "Shell 2", cols: 30, rows: 4),
            replayData: "TOP_SECRET",
            fromSeq: 1,
            toSeq: 1,
            truncated: false
        ))
        try await Task.sleep(nanoseconds: 30_000_000)
        XCTAssertTrue(store.engine.visiblePlainText.contains("TOP_SECRET"))

        store.setAuthenticated(false)
        XCTAssertNil(store.activeSessionID)
        XCTAssertEqual(store.engine.visiblePlainText.trimmingCharacters(in: .whitespacesAndNewlines), "")
        XCTAssertEqual(store.engine.scrollback.count, 0)

        // App Lock Policy assertions
        XCTAssertTrue(AppLockPolicy.allowsNativeTerminalPresentation(isLocked: false))
        XCTAssertFalse(AppLockPolicy.allowsNativeTerminalPresentation(isLocked: true))
        XCTAssertTrue(AppLockPolicy.allowsNativeTerminalNetworkActivity(isLocked: false))
        XCTAssertFalse(AppLockPolicy.allowsNativeTerminalNetworkActivity(isLocked: true))
        XCTAssertTrue(AppLockPolicy.allowsNativeTerminalInput(isLocked: false))
        XCTAssertFalse(AppLockPolicy.allowsNativeTerminalInput(isLocked: true))
        XCTAssertTrue(AppLockPolicy.allowsNativeTerminalClipboardWrite(isLocked: false))
        XCTAssertFalse(AppLockPolicy.allowsNativeTerminalClipboardWrite(isLocked: true))
    }

    @MainActor
    func testFastPathRouterNativeTerminalOptInDefaultsOnWhenFastPathEnabled() {
        let suiteName = "NativeTerminalTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let router = FastPathRouter(defaults: defaults)
        // Native PTY Terminal preference defaults to true, active when Fast-Path is ON.
        XCTAssertTrue(router.isNativeTerminalEnabled)
        XCTAssertFalse(router.isFastPathEnabled)
        XCTAssertFalse(router.shouldUseNativeTerminal)

        router.setFastPathEnabled(true)
        XCTAssertTrue(router.shouldUseNativeTerminal)

        // Selecting a terminal session works while enabled and clears when toggled off.
        let termTarget = FastPathTargetSelection.terminalSession(
            sessionID: "sh-1",
            hostID: "h1",
            title: "Shell",
            agentDisplayName: "Shell",
            cwd: "/repo",
            isLive: true
        )
        router.selectNativeTarget(termTarget)
        XCTAssertEqual(router.selectedTarget, termTarget)
        XCTAssertEqual(termTarget.fullWebHashRoute, "#/h/h1/s/sh-1")
        XCTAssertEqual(termTarget.diffViewerRequest?.transport, .terminal)

        router.setNativeTerminalEnabled(false)
        XCTAssertFalse(router.shouldUseNativeTerminal)
        XCTAssertNil(router.selectedTarget)

        // Persists across router recreation (boolean only)
        let reloaded = FastPathRouter(defaults: defaults)
        XCTAssertTrue(reloaded.isFastPathEnabled)
        XCTAssertFalse(reloaded.isNativeTerminalEnabled)

        reloaded.setNativeTerminalEnabled(true)
        XCTAssertTrue(reloaded.shouldUseNativeTerminal)
        reloaded.setLocked(true)
        XCTAssertFalse(reloaded.shouldUseNativeTerminal)
    }
}
