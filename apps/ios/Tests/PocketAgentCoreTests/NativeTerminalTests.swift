import Foundation
import XCTest
@testable import PocketAgentCore
#if canImport(UIKit)
import CoreText
import UIKit
@testable import PocketAgentUI
#endif

// MARK: - Test Doubles

private final class MockNativeTerminalSocket: NativeTerminalSocket, @unchecked Sendable {
    private let lock = NSLock()
    var sentInputs: [String] = []
    var sentResizes: [(cols: Int, rows: Int, force: Bool)] = []
    var sentSignals: [NativeTerminalSignal] = []
    var inputDelaysNs: [UInt64] = []
    var inputOrderTrace: [String] = []
    private var inputCallIndex: Int = 0
    var pingCount: Int = 0
    var detachCount: Int = 0
    var closeCount: Int = 0

    func sendInput(_ data: String) async throws {
        let (idx, delay): (Int, UInt64) = lock.withLock {
            let current = inputCallIndex
            inputCallIndex += 1
            inputOrderTrace.append("begin:\(current)")
            let configuredDelay = current < inputDelaysNs.count ? inputDelaysNs[current] : 0
            return (current, configuredDelay)
        }
        if delay > 0 {
            try? await Task.sleep(nanoseconds: delay)
        }
        lock.withLock {
            sentInputs.append(data)
            inputOrderTrace.append("end:\(idx)")
        }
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
        let inputOrderTrace: [String]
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
                inputOrderTrace: inputOrderTrace,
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
    var reattachResult: NativeTerminalSessionInfo?
    var reattachError: NativeTerminalError?
    var recreateResult: NativeTerminalSessionInfo?
    var recreateError: NativeTerminalError?
    var reattachCalls: [(agent: String, cwd: String, cols: Int, rows: Int, adoptTargetID: String, hostID: String?)] = []
    var recreateCalls: [(sessionName: String, cwd: String, hostID: String?)] = []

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

    func setReattachResult(_ result: NativeTerminalSessionInfo?, error: NativeTerminalError? = nil) {
        lock.withLock {
            reattachResult = result
            reattachError = error
        }
    }

    func setRecreateResult(_ result: NativeTerminalSessionInfo?, error: NativeTerminalError? = nil) {
        lock.withLock {
            recreateResult = result
            recreateError = error
        }
    }

    func recordedReattachCalls() -> [(agent: String, cwd: String, cols: Int, rows: Int, adoptTargetID: String, hostID: String?)] {
        lock.withLock { reattachCalls }
    }

    func recordedRecreateCalls() -> [(sessionName: String, cwd: String, hostID: String?)] {
        lock.withLock { recreateCalls }
    }

    func reattachAdoptedSession(
        profile: ServerProfile,
        hostID: String?,
        agent: String,
        cwd: String,
        cols: Int,
        rows: Int,
        adoptTargetID: String
    ) async throws -> NativeTerminalSessionInfo {
        lock.withLock {
            reattachCalls.append((agent, cwd, cols, rows, adoptTargetID, hostID))
        }
        if let err = lock.withLock({ reattachError }) {
            throw err
        }
        if let res = lock.withLock({ reattachResult }) {
            return res
        }
        throw NativeTerminalError.notConfigured
    }

    func recreateAndAttachAdoptedSession(
        profile: ServerProfile,
        hostID: String?,
        sessionName: String,
        cwd: String
    ) async throws -> NativeTerminalSessionInfo {
        lock.withLock {
            recreateCalls.append((sessionName, cwd, hostID))
        }
        if let err = lock.withLock({ recreateError }) {
            throw err
        }
        if let res = lock.withLock({ recreateResult }) {
            return res
        }
        throw NativeTerminalError.notConfigured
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
        for _ in 0..<80 {
            if service.allConnectCalls().count >= 1 { break }
            try await Task.sleep(nanoseconds: 20_000_000)
        }

        service.emitFrame(.attached(
            session: NativeTerminalSessionInfo(id: "term-net", title: "zsh", cols: 80, rows: 24, epoch: "ep-A"),
            replayData: "ready",
            fromSeq: 1,
            toSeq: 25,
            truncated: false
        ))
        for _ in 0..<80 {
            if store.connectionState == .connected { break }
            try await Task.sleep(nanoseconds: 20_000_000)
        }

        // Network switches Wi-Fi -> cellular: store sends `ping` probe; if server stays silent,
        // it tears down the stale socket and reconnects immediately with `afterSeq: 25, epoch: "ep-A"`.
        store.handleNetworkPathChanged(isOnline: true, profile: sampleProfile)
        for _ in 0..<100 {
            if service.allConnectCalls().count >= 2 { break }
            try await Task.sleep(nanoseconds: 20_000_000)
        }

        let calls = service.allConnectCalls()
        XCTAssertEqual(calls.count, 2)
        guard calls.count == 2 else { return }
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

    // MARK: - Round 1 Rework Regression Tests (PA-394)

    func testHostileHugeCSIParametersNeverOverflowOrCrash() {
        let engine = TerminalBufferEngine(cols: 20, rows: 6)
        let intMax = String(Int.max) // 9223372036854775807
        let beyondIntMax = "999999999999999999999999999999"

        // Exact crash sequence from review: CUP(2,2) followed by CUF(Int.max)
        engine.feed("hello\r\nworld\u{1B}[2;2H\u{1B}[\(intMax)C")
        XCTAssertEqual(engine.cursorRow, 1)
        XCTAssertEqual(engine.cursorCol, 19)

        // Huge CUB, CUU, CUD, CNL, CPL, CHA, VPA, CUP (both normal and origin mode)
        engine.feed("\u{1B}[\(intMax)D")
        XCTAssertEqual(engine.cursorCol, 0)
        engine.feed("\u{1B}[\(intMax)B")
        XCTAssertEqual(engine.cursorRow, 5)
        engine.feed("\u{1B}[\(intMax)A")
        XCTAssertEqual(engine.cursorRow, 0)
        engine.feed("\u{1B}[\(beyondIntMax)C")
        XCTAssertEqual(engine.cursorCol, 19)
        engine.feed("\u{1B}[\(beyondIntMax)D")
        XCTAssertEqual(engine.cursorCol, 0)
        engine.feed("\u{1B}[\(intMax)E")
        XCTAssertEqual(engine.cursorRow, 5)
        XCTAssertEqual(engine.cursorCol, 0)
        engine.feed("\u{1B}[\(intMax)F")
        XCTAssertEqual(engine.cursorRow, 0)
        engine.feed("\u{1B}[\(intMax)G")
        XCTAssertEqual(engine.cursorCol, 19)
        engine.feed("\u{1B}[\(intMax);\(intMax)H")
        XCTAssertEqual(engine.cursorRow, 5)
        XCTAssertEqual(engine.cursorCol, 19)
        engine.feed("\u{1B}[\(intMax)d")
        XCTAssertEqual(engine.cursorRow, 5)

        // Origin mode (DECOM) with scroll region rows 2..5 and huge CUP/VPA
        engine.feed("\u{1B}[2;5r\u{1B}[?6h\u{1B}[\(intMax);\(intMax)H")
        XCTAssertEqual(engine.cursorRow, 4)
        XCTAssertEqual(engine.cursorCol, 19)
        engine.feed("\u{1B}[\(beyondIntMax)d")
        XCTAssertEqual(engine.cursorRow, 4)
        engine.feed("\u{1B}[?6l\u{1B}[1;6r")

        // Huge ECH, ICH, DCH, IL, DL, SU, SD, DECSTBM, huge REP (`b`), and huge SGR params
        engine.feed("\u{1B}[1;1HABCDEFGHIJ\u{1B}[1;3H")
        engine.feed("\u{1B}[\(intMax)X") // ECH
        XCTAssertEqual(engine.primaryGrid[0].plainText, "AB")

        engine.feed("\u{1B}[1;1HABCDEFGHIJ\u{1B}[1;2H\u{1B}[\(intMax)@") // ICH
        XCTAssertEqual(engine.primaryGrid[0].plainText, "A")

        engine.feed("\u{1B}[1;1HABCDEFGHIJ\u{1B}[1;2H\u{1B}[\(intMax)P") // DCH
        XCTAssertEqual(engine.primaryGrid[0].plainText, "A")

        engine.feed("\u{1B}[\(intMax)L") // IL
        engine.feed("\u{1B}[\(intMax)M") // DL
        engine.feed("\u{1B}[\(intMax)S") // SU
        engine.feed("\u{1B}[\(intMax)T") // SD
        engine.feed("\u{1B}[\(intMax);\(intMax)r") // DECSTBM
        engine.feed("\u{1B}[\(beyondIntMax);\(beyondIntMax)r")
        engine.feed("Z\u{1B}[\(intMax)b\u{1B}[\(beyondIntMax)b") // huge REP counts
        engine.feed("\u{1B}[\(intMax);38;5;\(intMax);38;2;\(beyondIntMax);\(intMax);42m")
        engine.feed("\u{1B}[38:2::\(intMax):\(beyondIntMax):99m")
        engine.feed("\u{1B}[0m\u{1B}[1;1HOK")

        XCTAssertGreaterThanOrEqual(engine.cursorRow, 0)
        XCTAssertLessThan(engine.cursorRow, engine.rows)
        XCTAssertGreaterThanOrEqual(engine.cursorCol, 0)
        XCTAssertLessThan(engine.cursorCol, engine.cols)
        XCTAssertEqual(engine.primaryGrid[0].plainText, "OK")
    }

    func testLongOSCPayloadParsesInLinearTimeWithoutFreezing() {
        let engine = TerminalBufferEngine(cols: 40, rows: 6)

        // 1. Valid ~72 KB OSC 52 payload (~96 KB base64) decodes cleanly and quickly (O(n))
        let largeText = String(repeating: "A", count: 72 * 1024)
        let b64 = Data(largeText.utf8).base64EncodedString()
        let start = CFAbsoluteTimeGetCurrent()
        let evValid = engine.feed("\u{1B}]52;c;\(b64)\u{07}")
        XCTAssertEqual(evValid.osc52ClipboardWrites, [largeText])

        // 2. Hostile 300 KB OSC payload exceeding the 256 KiB cap terminates cleanly without O(n^2) stall
        let hugeOSC = "\u{1B}]0;" + String(repeating: "x", count: 300 * 1024) + "\u{07}AFTER"
        let evHuge = engine.feed(hugeOSC)
        let elapsed = CFAbsoluteTimeGetCurrent() - start

        XCTAssertLessThan(elapsed, 2.0, "OSC buffering must stay O(n), not O(n^2)")
        XCTAssertEqual(evHuge.windowTitle?.count, 80)
        XCTAssertEqual(engine.primaryGrid[0].plainText, "AFTER")
    }

    func testClearScrollbackAndVisibleScreenPreservesTerminalModes() {
        let engine = TerminalBufferEngine(cols: 20, rows: 4, maxScrollbackLines: 50)

        // Populate scrollback and set non-default terminal modes on primary screen
        engine.feed("l1\r\nl2\r\nl3\r\nl4\r\nl5\r\nl6")
        engine.feed("\u{1B}[?2004h\u{1B}[?1h\u{1B}=\u{1B}[2;4r\u{1B}[1;32m\u{1B}]2;vim-session\u{07}")
        XCTAssertGreaterThan(engine.scrollback.count, 0)
        XCTAssertTrue(engine.bracketedPasteMode)
        XCTAssertTrue(engine.applicationCursorMode)
        XCTAssertTrue(engine.applicationKeypadMode)

        // Cmd+K on primary screen clears scrollback & visible rows while preserving ALL modes
        engine.clearScrollbackAndVisibleScreen()
        XCTAssertEqual(engine.scrollback.count, 0)
        XCTAssertEqual(engine.visiblePlainText.trimmingCharacters(in: .whitespacesAndNewlines), "")
        XCTAssertTrue(engine.bracketedPasteMode)
        XCTAssertTrue(engine.applicationCursorMode)
        XCTAssertTrue(engine.applicationKeypadMode)
        XCTAssertEqual(engine.scrollTop, 1)
        XCTAssertEqual(engine.scrollBottom, 3)
        XCTAssertEqual(engine.windowTitle, "vim-session")
        XCTAssertEqual(engine.currentAttributes.foreground, .ansi16(2))
        XCTAssertTrue(engine.currentAttributes.isBold)

        // Enter alternate screen (e.g. vim/tmux) with bracketed paste active, then Cmd+K
        engine.feed("\u{1B}[?1049h\u{1B}[1;1H~ VIM CONTENT ~")
        XCTAssertTrue(engine.isAlternateScreenActive)
        XCTAssertEqual(engine.activeGrid[0].plainText, "~ VIM CONTENT ~")

        engine.clearScrollbackAndVisibleScreen()
        XCTAssertTrue(engine.isAlternateScreenActive, "Cmd+K must NOT exit alternate screen")
        XCTAssertTrue(engine.bracketedPasteMode, "Cmd+K must NOT drop bracketed paste mode")
        XCTAssertEqual(engine.activeGrid[0].plainText, "")

        // Subsequent multi-line paste still uses bracketed paste delimiters so it cannot execute line by line
        let pasted = TerminalKeyEncoder.formatPasteText(
            "first line\nsecond line",
            bracketedPasteEnabled: engine.bracketedPasteMode
        )
        XCTAssertEqual(pasted, "\u{1B}[200~first line\rsecond line\u{1B}[201~")
    }

    func testModifiedSpecialKeysAndRejectingUIKeyInputSymbolicNames() {
        // Alt+Arrows emit modified CSI (`ESC [ 1 ; 3 <A|B|C|D>`) even in applicationCursorMode
        XCTAssertEqual(TerminalKeyEncoder.specialKeySequence(.arrow(.up), modifiers: .alternate, applicationCursorMode: false), "\u{1B}[1;3A")
        XCTAssertEqual(TerminalKeyEncoder.specialKeySequence(.arrow(.down), modifiers: .alternate, applicationCursorMode: false), "\u{1B}[1;3B")
        XCTAssertEqual(TerminalKeyEncoder.specialKeySequence(.arrow(.right), modifiers: .alternate, applicationCursorMode: true), "\u{1B}[1;3C")
        XCTAssertEqual(TerminalKeyEncoder.specialKeySequence(.arrow(.left), modifiers: .alternate, applicationCursorMode: true), "\u{1B}[1;3D")

        // Ctrl+Arrows, Shift+Arrows, Alt+Home/End/Delete/PageUp/PageDown/Backspace/Tab/Enter
        XCTAssertEqual(TerminalKeyEncoder.specialKeySequence(.arrow(.left), modifiers: .control), "\u{1B}[1;5D")
        XCTAssertEqual(TerminalKeyEncoder.specialKeySequence(.arrow(.right), modifiers: .control), "\u{1B}[1;5C")
        XCTAssertEqual(TerminalKeyEncoder.specialKeySequence(.arrow(.up), modifiers: .shift), "\u{1B}[1;2A")
        XCTAssertEqual(TerminalKeyEncoder.specialKeySequence(.home, modifiers: .alternate), "\u{1B}[1;3H")
        XCTAssertEqual(TerminalKeyEncoder.specialKeySequence(.end, modifiers: .alternate), "\u{1B}[1;3F")
        XCTAssertEqual(TerminalKeyEncoder.specialKeySequence(.delete, modifiers: .alternate), "\u{1B}[3;3~")
        XCTAssertEqual(TerminalKeyEncoder.specialKeySequence(.pageUp, modifiers: .alternate), "\u{1B}[5;3~")
        XCTAssertEqual(TerminalKeyEncoder.specialKeySequence(.pageDown, modifiers: .alternate), "\u{1B}[6;3~")
        XCTAssertEqual(TerminalKeyEncoder.specialKeySequence(.backspace, modifiers: .alternate), "\u{1B}\u{7F}")
        XCTAssertEqual(TerminalKeyEncoder.specialKeySequence(.tab, modifiers: .alternate), "\u{1B}\t")
        XCTAssertEqual(TerminalKeyEncoder.specialKeySequence(.enter, modifiers: .alternate), "\u{1B}\r")

        // UIKit symbolic key names must NEVER be encoded as literal ESC-prefixed text
        XCTAssertNil(TerminalKeyEncoder.hardwareCharacterSequence(charactersIgnoringModifiers: "UIKeyInputLeftArrow", modifiers: .alternate))
        XCTAssertNil(TerminalKeyEncoder.hardwareCharacterSequence(charactersIgnoringModifiers: "UIKeyInputUpArrow", modifiers: .alternate))
        XCTAssertNil(TerminalKeyEncoder.hardwareCharacterSequence(charactersIgnoringModifiers: "UIKeyInputHome", modifiers: .control))

        // Valid Meta / Ctrl / Ctrl+Meta character chords still encode properly
        XCTAssertEqual(TerminalKeyEncoder.hardwareCharacterSequence(charactersIgnoringModifiers: "b", modifiers: .alternate), "\u{1B}b")
        XCTAssertEqual(TerminalKeyEncoder.hardwareCharacterSequence(charactersIgnoringModifiers: "f", modifiers: .alternate), "\u{1B}f")
        XCTAssertEqual(TerminalKeyEncoder.hardwareCharacterSequence(charactersIgnoringModifiers: "c", modifiers: .control), "\u{03}")
        XCTAssertEqual(TerminalKeyEncoder.hardwareCharacterSequence(charactersIgnoringModifiers: "x", modifiers: [.control, .alternate]), "\u{1B}\u{18}")
    }

    @MainActor
    func testChunkedPasteEnterAndDSRRepliesPreserveStrictOrder() async throws {
        let service = MockNativeTerminalService()
        let store = NativeTerminalStore(service: service, initialCols: 80, initialRows: 24)
        store.attach(profile: sampleProfile, sessionID: "term-order", hostID: nil, title: "Order")
        try await Task.sleep(nanoseconds: 30_000_000)

        let sock = try XCTUnwrap(service.latestSocket())

        service.emitFrame(.attached(
            session: NativeTerminalSessionInfo(id: "term-order", title: "zsh", cols: 80, rows: 24, epoch: "e1"),
            replayData: "",
            fromSeq: 0,
            toSeq: 1,
            truncated: false
        ))
        try await Task.sleep(nanoseconds: 30_000_000)

        // Build a 70 KiB paste (> 32 KiB default chunk size -> splits into 3 chunks)
        let largePaste = String(repeating: "A", count: 32_768)
            + String(repeating: "B", count: 32_768)
            + String(repeating: "C", count: 4_096)
        let expectedChunks = NativeTerminalRequestBuilder.splitInputChunks(largePaste)
        XCTAssertEqual(expectedChunks.count, 3)

        // Skewed delays: chunk 0 is slowest (50ms), chunk 1 is 30ms, chunk 2 is 20ms, Enter is 0ms, DSR is 15ms, Ctrl+C is 0ms.
        // Without a serial queue, Enter & Ctrl+C would overtake and interleave inside the chunked paste.
        sock.inputDelaysNs = [50_000_000, 30_000_000, 20_000_000, 0, 15_000_000, 0]

        XCTAssertTrue(store.sendPaste(largePaste))
        XCTAssertTrue(store.sendInput("\r"))
        // Live DSR arrives right after Enter while chunk 0 is still in flight; reply must queue behind Enter.
        service.emitFrame(.output(sessionID: "term-order", seq: 2, data: "\u{1B}[6n"))
        try await Task.sleep(nanoseconds: 10_000_000)
        XCTAssertTrue(store.sendInput("\u{03}"))

        let expectedInputs = expectedChunks + ["\r", "\u{1B}[1;1R", "\u{03}"]
        // Wait for all serialized writes to finish
        for _ in 0..<80 {
            if sock.snapshot().inputs.count >= expectedInputs.count { break }
            try await Task.sleep(nanoseconds: 20_000_000)
        }

        let snap = sock.snapshot()
        XCTAssertEqual(snap.inputs.count, expectedInputs.count)
        XCTAssertEqual(snap.inputs, expectedInputs)
        // Verify zero overlap between writes: every `begin:N` completes with `end:N` before `begin:N+1`.
        let expectedTrace = (0..<expectedInputs.count).flatMap { ["begin:\($0)", "end:\($0)"] }
        XCTAssertEqual(snap.inputOrderTrace, expectedTrace)
    }

    @MainActor
    func testDisconnectAndWipeIfMatchingPreservesNewSessionOnSwitch() async throws {
        let service = MockNativeTerminalService()
        let store = NativeTerminalStore(service: service, initialCols: 40, initialRows: 10)

        // 1. Attach Terminal A
        store.attach(profile: sampleProfile, sessionID: "term-A", hostID: nil, title: "Terminal A")
        try await Task.sleep(nanoseconds: 30_000_000)
        service.emitFrame(.attached(
            session: NativeTerminalSessionInfo(id: "term-A", title: "A", cols: 40, rows: 10),
            replayData: "OUTPUT_A",
            fromSeq: 1,
            toSeq: 1,
            truncated: false
        ))
        try await Task.sleep(nanoseconds: 30_000_000)
        XCTAssertTrue(store.engine.visiblePlainText.contains("OUTPUT_A"))

        // 2. Switch directly to Terminal B (simulating iPad Split View firing B.onAppear BEFORE A.onDisappear)
        store.attach(profile: sampleProfile, sessionID: "term-B", hostID: "host-1", title: "Terminal B")
        try await Task.sleep(nanoseconds: 30_000_000)
        let socketB = try XCTUnwrap(service.latestSocket())
        service.emitFrame(.attached(
            session: NativeTerminalSessionInfo(id: "term-B", title: "B", cols: 40, rows: 10),
            replayData: "OUTPUT_B",
            fromSeq: 1,
            toSeq: 1,
            truncated: false
        ))
        try await Task.sleep(nanoseconds: 30_000_000)
        XCTAssertTrue(store.engine.visiblePlainText.contains("OUTPUT_B"))

        // 3. Stale A.onDisappear fires: MUST NOT wipe or disconnect B!
        store.disconnectAndWipeIfMatching(profileID: sampleProfile.id, sessionID: "term-A", hostID: nil)
        XCTAssertEqual(store.activeSessionID, "term-B")
        XCTAssertEqual(store.activeHostID, "host-1")
        XCTAssertEqual(store.connectionState, .connected)
        XCTAssertTrue(store.engine.visiblePlainText.contains("OUTPUT_B"))
        XCTAssertEqual(socketB.snapshot().detaches, 0)

        // 4. Mismatched hostID or profileID also MUST NOT wipe B!
        store.disconnectAndWipeIfMatching(profileID: sampleProfile.id, sessionID: "term-B", hostID: "host-2")
        store.disconnectAndWipeIfMatching(profileID: sampleHubProfile.id, sessionID: "term-B", hostID: "host-1")
        XCTAssertEqual(store.activeSessionID, "term-B")
        XCTAssertEqual(socketB.snapshot().detaches, 0)

        // 5. Real dismiss of B matches (profileID, sessionID, hostID) -> disconnects and wipes immediately!
        store.disconnectAndWipeIfMatching(profileID: sampleProfile.id, sessionID: "term-B", hostID: "host-1")
        XCTAssertNil(store.activeSessionID)
        XCTAssertEqual(store.connectionState, .disconnected)
        XCTAssertEqual(store.engine.visiblePlainText.trimmingCharacters(in: .whitespacesAndNewlines), "")
        XCTAssertEqual(socketB.snapshot().detaches, 1)
    }

    // MARK: - PA-467 Adopted tmux Re-attach, Recreate & Detach Tests

    func testAdoptedTmuxRequestBuildersAndHelpers() throws {
        XCTAssertEqual(
            AdoptedTmuxSessionHelper.extractSessionName(adoptSessionName: "feature-infra", title: "zsh · other"),
            "feature-infra"
        )
        XCTAssertEqual(
            AdoptedTmuxSessionHelper.extractSessionName(adoptSessionName: nil, title: "zsh · git-work"),
            "git-work"
        )
        XCTAssertEqual(
            AdoptedTmuxSessionHelper.extractSessionName(adoptSessionName: "  ", title: "plain-name"),
            "plain-name"
        )
        XCTAssertTrue(AdoptedTmuxSessionHelper.isMissingAdoptTargetError(statusCode: 404, code: nil))
        XCTAssertTrue(AdoptedTmuxSessionHelper.isMissingAdoptTargetError(statusCode: 400, code: "adoption_disabled"))
        XCTAssertTrue(AdoptedTmuxSessionHelper.isMissingAdoptTargetError(statusCode: 500, code: "not_found"))
        XCTAssertFalse(AdoptedTmuxSessionHelper.isMissingAdoptTargetError(statusCode: 500, code: "internal"))

        let req = try XCTUnwrap(NativeFleetRequestBuilder.reattachSessionRequest(
            baseURLString: "https://hub.example.com",
            hostID: "host-1",
            agent: "shell",
            cwd: "/srv/repo",
            cols: 90,
            rows: 30,
            adoptTargetID: "pane-42",
            cookieHeader: "pa_session=abc"
        ))
        XCTAssertEqual(req.httpMethod, "POST")
        XCTAssertEqual(req.url?.absoluteString, "https://hub.example.com/h/host-1/api/sessions")
        let body = try XCTUnwrap(JSONSerialization.jsonObject(with: XCTUnwrap(req.httpBody)) as? [String: Any])
        XCTAssertEqual(body["transport"] as? String, "terminal")
        XCTAssertEqual(body["adoptTargetId"] as? String, "pane-42")
        XCTAssertEqual(body["cwd"] as? String, "/srv/repo")
        XCTAssertEqual(body["cols"] as? Int, 90)
        XCTAssertEqual(body["rows"] as? Int, 30)

        let listReq = try XCTUnwrap(NativeFleetRequestBuilder.listAdoptableRequest(
            baseURLString: "https://hub.example.com",
            hostID: "host-1",
            all: true,
            cookieHeader: "pa_session=abc"
        ))
        XCTAssertEqual(listReq.url?.absoluteString, "https://hub.example.com/h/host-1/api/adoptable?all=1")

        let createReq = try XCTUnwrap(NativeFleetRequestBuilder.createAdoptableSessionRequest(
            baseURLString: "https://hub.example.com",
            hostID: nil,
            name: "shell-dev",
            cwd: "/srv/repo",
            cookieHeader: "pa_session=abc"
        ))
        XCTAssertEqual(createReq.url?.absoluteString, "https://hub.example.com/api/adoptable")
    }

    @MainActor
    func testTerminalStoreReattachRecreateAndAppLockGating() async throws {
        let service = MockNativeTerminalService()
        let store = NativeTerminalStore(service: service)

        store.attach(
            profile: sampleProfile,
            sessionID: "old-shell",
            hostID: "host-1",
            title: "zsh · git-work",
            cwd: "/srv/repo",
            isLive: false,
            adopted: true,
            adoptTargetID: "pane-7"
        )
        XCTAssertEqual(store.adoptTargetID, "pane-7")
        XCTAssertFalse(store.isSessionAlive)

        // 1. Missing target error populates recreatePrompt instead of failing silently
        service.setReattachResult(nil, error: .missingAdoptTarget("gone"))
        let missingOutcome = await store.reattachAdoptedSession()
        XCTAssertNil(missingOutcome)
        XCTAssertEqual(store.recreatePrompt?.sessionName, "git-work")
        XCTAssertEqual(store.recreatePrompt?.cwd, "/srv/repo")

        // 2. Recreate succeeds and seamlessly switches store to the new session ID
        let recreated = NativeTerminalSessionInfo(
            id: "recreated-shell",
            title: "zsh · git-work",
            cwd: "/srv/repo",
            status: "running",
            cols: 80,
            rows: 24,
            adopted: true,
            adoptTargetID: "pane-8",
            adoptSessionName: "git-work"
        )
        service.setRecreateResult(recreated)
        let recreatedOut = await store.recreateAndAttachAdoptedSession()
        XCTAssertEqual(recreatedOut?.id, "recreated-shell")
        XCTAssertEqual(store.activeSessionID, "recreated-shell")
        XCTAssertNil(store.recreatePrompt)
        XCTAssertEqual(store.adoptTargetID, "pane-8")
        XCTAssertEqual(store.adoptSessionName, "git-work")

        // 3. Direct re-attach succeeds
        service.setReattachResult(
            NativeTerminalSessionInfo(
                id: "reattached-shell",
                title: "zsh · git-work",
                cwd: "/srv/repo",
                status: "running",
                cols: 80,
                rows: 24,
                adopted: true,
                adoptTargetID: "pane-8"
            )
        )
        let reattached = await store.reattachAdoptedSession()
        XCTAssertEqual(reattached?.id, "reattached-shell")
        XCTAssertEqual(store.activeSessionID, "reattached-shell")

        // 4. App Lock blocks re-attach and wipes adopted metadata
        store.setLocked(true)
        XCTAssertNil(store.adoptTargetID)
        let lockedOut = await store.reattachAdoptedSession()
        XCTAssertNil(lockedOut)
        XCTAssertEqual(service.recordedReattachCalls().count, 2)
    }

    func testToolbarModelShowsDetachForAdoptedTerminal() {
        let adoptedTarget = FastPathTargetSelection.terminalSession(
            sessionID: "s-adopted",
            hostID: nil,
            title: "zsh · shell",
            agentDisplayName: "Shell",
            cwd: "/tmp",
            isLive: true,
            adopted: true,
            skipPermissionsEnabled: false
        )
        let adoptedCaps = MacToolbarModel.resolveCapabilities(
            isLocked: false,
            hasActiveProfile: true,
            isFastPathEnabled: true,
            isShowingNativeFastPath: true,
            canReturnToNativeHome: false,
            isShowingMissionControl: false,
            selectedTarget: adoptedTarget,
            effectiveInspectorURL: nil,
            terminalSessionID: "s-adopted",
            terminalIsAlive: true,
            terminalAdopted: true
        )
        XCTAssertEqual(adoptedCaps.stopSessionLabel, "Detach…")

        let plainTarget = FastPathTargetSelection.terminalSession(
            sessionID: "s-plain",
            hostID: nil,
            title: "zsh",
            agentDisplayName: "Shell",
            cwd: "/tmp",
            isLive: true,
            adopted: false,
            skipPermissionsEnabled: false
        )
        let plainCaps = MacToolbarModel.resolveCapabilities(
            isLocked: false,
            hasActiveProfile: true,
            isFastPathEnabled: true,
            isShowingNativeFastPath: true,
            canReturnToNativeHome: false,
            isShowingMissionControl: false,
            selectedTarget: plainTarget,
            effectiveInspectorURL: nil,
            terminalSessionID: "s-plain",
            terminalIsAlive: true,
            terminalAdopted: false
        )
        XCTAssertEqual(plainCaps.stopSessionLabel, "Stop Terminal…")
    }

    #if canImport(UIKit)
    func testBundledNerdFontLoadsAndProvidesPowerlineGlyphs() {
        XCTAssertTrue(NativeTerminalFontProvider.isUsingBundledFont, "Expected JetBrainsMono Nerd Font Mono to register from bundle")

        let regular = NativeTerminalFontProvider.regular(size: 13)
        let bold = NativeTerminalFontProvider.bold(size: 13)
        let italic = NativeTerminalFontProvider.italic(size: 13)
        let boldItalic = NativeTerminalFontProvider.boldItalic(size: 13)

        XCTAssertEqual(regular.fontName, "JetBrainsMonoNFM-Regular")
        XCTAssertEqual(bold.fontName, "JetBrainsMonoNFM-Bold")
        XCTAssertEqual(italic.fontName, "JetBrainsMonoNFM-Italic")
        XCTAssertEqual(boldItalic.fontName, "JetBrainsMonoNFM-BoldItalic")

        let ctFont = regular as CTFont
        var mChar: UniChar = 0x4D // 'M'
        var mGlyph: CGGlyph = 0
        XCTAssertTrue(CTFontGetGlyphsForCharacters(ctFont, &mChar, &mGlyph, 1))
        var mAdvance = CGSize.zero
        CTFontGetAdvancesForGlyphs(ctFont, .horizontal, &mGlyph, &mAdvance, 1)

        for codePoint: UniChar in [0xE0A0, 0xE0B0, 0xE0B2, 0xE0B4, 0xE0B6, 0xF07B, 0xF113] {
            var ch = codePoint
            var glyph: CGGlyph = 0
            XCTAssertTrue(
                CTFontGetGlyphsForCharacters(ctFont, &ch, &glyph, 1) && glyph != 0,
                "Missing zsh/Nerd Font glyph U+\(String(codePoint, radix: 16, uppercase: true))"
            )
            var adv = CGSize.zero
            CTFontGetAdvancesForGlyphs(ctFont, .horizontal, &glyph, &adv, 1)
            XCTAssertEqual(
                adv.width,
                mAdvance.width,
                accuracy: 0.01,
                "Glyph U+\(String(codePoint, radix: 16, uppercase: true)) width should match monospace cell width"
            )
        }
    }
    #endif
}
