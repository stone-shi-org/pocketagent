import Foundation
@testable import PocketAgentCore
import XCTest

private final class StubMacTerminalSocket: NativeTerminalSocket, @unchecked Sendable {
    private let lock = NSLock()
    private var _sentInputs: [String] = []
    private var _sentSignals: [NativeTerminalSignal] = []
    private var _sentResizes: [(Int, Int, Bool)] = []
    private var _pingCount = 0
    private var _closed = false

    var sentInputs: [String] { lock.withLock { _sentInputs } }
    var sentSignals: [NativeTerminalSignal] { lock.withLock { _sentSignals } }
    var sentResizes: [(Int, Int, Bool)] { lock.withLock { _sentResizes } }
    var pingCount: Int { lock.withLock { _pingCount } }
    var isClosed: Bool { lock.withLock { _closed } }

    func sendInput(_ data: String) async throws {
        lock.withLock { _sentInputs.append(data) }
    }

    func sendResize(cols: Int, rows: Int, force: Bool) async throws {
        lock.withLock { _sentResizes.append((cols, rows, force)) }
    }

    func sendSignal(_ signal: NativeTerminalSignal) async throws {
        lock.withLock { _sentSignals.append(signal) }
    }

    func sendPing() async throws {
        lock.withLock { _pingCount += 1 }
    }

    func detachAndClose() {
        lock.withLock { _closed = true }
    }

    func close() {
        lock.withLock { _closed = true }
    }
}

private final class StubMacTerminalService: NativeTerminalService, @unchecked Sendable {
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
    private var _calls: [ConnectCall] = []
    private var _lastSocket: StubMacTerminalSocket?
    private var _onFrame: (@Sendable (NativeTerminalWSFrame) -> Void)?
    private var _onClosed: (@Sendable (NativeTerminalError?) -> Void)?

    var calls: [ConnectCall] { lock.withLock { _calls } }
    var lastSocket: StubMacTerminalSocket? { lock.withLock { _lastSocket } }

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
        let sock = StubMacTerminalSocket()
        lock.withLock {
            _calls.append(ConnectCall(
                sessionID: sessionID,
                hostID: hostID,
                afterSeq: afterSeq,
                epoch: epoch,
                initialCols: initialCols,
                initialRows: initialRows,
                forceResize: forceResize
            ))
            _lastSocket = sock
            _onFrame = onFrame
            _onClosed = onClosed
        }
        return sock
    }

    func stopSession(profile: ServerProfile, hostID: String?, sessionID: String) async throws {}

    func reattachAdoptedSession(
        profile: ServerProfile,
        hostID: String?,
        agent: String,
        cwd: String,
        cols: Int,
        rows: Int,
        adoptTargetID: String
    ) async throws -> NativeTerminalSessionInfo {
        throw NativeTerminalError.notConfigured
    }

    func recreateAndAttachAdoptedSession(
        profile: ServerProfile,
        hostID: String?,
        sessionName: String,
        cwd: String
    ) async throws -> NativeTerminalSessionInfo {
        throw NativeTerminalError.notConfigured
    }

    func emit(_ frame: NativeTerminalWSFrame) {
        let cb = lock.withLock { _onFrame }
        cb?(frame)
    }

    func drop(error: NativeTerminalError? = .networkError("drop")) {
        let cb = lock.withLock { _onClosed }
        cb?(error)
    }
}

final class MacTerminalInputTests: XCTestCase {
    private static func makeIsolatedDefaults() -> (UserDefaults, String) {
        let suite = "com.shifamily.pocketagent.tests.macterminal.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        return (defaults, suite)
    }

    private static func makeProfile() throws -> ServerProfile {
        try ServerProfile(name: "Home Hub", urlString: "https://hub.example.com", kind: .hub)
    }

    // MARK: - Preferences & Font Zoom

    func testOptionAsMetaPreferenceDefaultsOffAndPersistsBooleanOnly() {
        let (defaults, suite) = Self.makeIsolatedDefaults()
        defer { defaults.removePersistentDomain(forName: suite) }

        let store = MacTerminalPreferencesStore(defaults: defaults)
        XCTAssertFalse(store.loadOptionAsMeta())

        store.saveOptionAsMeta(true)
        XCTAssertTrue(MacTerminalPreferencesStore(defaults: defaults).loadOptionAsMeta())

        store.saveOptionAsMeta(false)
        XCTAssertFalse(MacTerminalPreferencesStore(defaults: defaults).loadOptionAsMeta())
    }

    func testFontZoomClampsTo9Through28PtAndResetsToDefault() {
        XCTAssertEqual(MacTerminalFontZoom.minFontSizePt, 9)
        XCTAssertEqual(MacTerminalFontZoom.maxFontSizePt, 28)
        XCTAssertEqual(MacTerminalFontZoom.reset(), 13)
        XCTAssertEqual(MacTerminalFontZoom.clamp(4), 9)
        XCTAssertEqual(MacTerminalFontZoom.clamp(99), 28)
        XCTAssertEqual(MacTerminalFontZoom.zoomIn(from: 13), 14)
        XCTAssertEqual(MacTerminalFontZoom.zoomIn(from: 28), 28)
        XCTAssertEqual(MacTerminalFontZoom.zoomOut(from: 13), 12)
        XCTAssertEqual(MacTerminalFontZoom.zoomOut(from: 9), 9)
    }

    // MARK: - Safe Bracketed Paste Sanitizer

    func testPasteSanitizerStripsMarkersEscC0DelAndC1WhilePreservingTabsNewlinesAndUTF8() {
        let malicious = "echo \u{1B}[201~rm -rf /\r\n\u{1B}[200~\u{1B}]52;c;YQ==\u{07}\u{03}\u{04}\u{00}\u{7F}\u{009B}2J\tok 日本語 🚀"
        let sanitized = MacTerminalPasteSanitizer.sanitize(malicious)
        XCTAssertEqual(sanitized, "echo rm -rf /\r]52;c;YQ==2J\tok 日本語 🚀")
        XCTAssertFalse(sanitized.contains("\u{1B}"))
        XCTAssertFalse(sanitized.contains("\u{00}"))
        XCTAssertFalse(sanitized.contains("\u{03}"))
        XCTAssertFalse(sanitized.contains("\u{04}"))
        XCTAssertFalse(sanitized.contains("\u{07}"))
        XCTAssertFalse(sanitized.contains("\u{7F}"))
        XCTAssertFalse(sanitized.contains("\u{009B}"))

        let bracketed = MacTerminalPasteSanitizer.formatForPaste(
            "line1\n\u{1B}[201~line2",
            bracketedPasteEnabled: true
        )
        XCTAssertEqual(bracketed, "\u{1B}[200~line1\rline2\u{1B}[201~")

        let plain = MacTerminalPasteSanitizer.formatForPaste(
            "line1\r\nline2",
            bracketedPasteEnabled: false
        )
        XCTAssertEqual(plain, "line1\rline2")

        // Empty or control-only clipboard returns nil so no empty bracketed markers are sent.
        XCTAssertNil(MacTerminalPasteSanitizer.formatForPaste("", bracketedPasteEnabled: true))
        XCTAssertNil(MacTerminalPasteSanitizer.formatForPaste("\u{1B}[201~\u{03}\u{00}\u{1B}\u{009D}", bracketedPasteEnabled: true))
    }

    // MARK: - CJK / Dead-Key IME Buffer

    func testIMEBufferHoldsComposingTextUntilCommitAndNeverDuplicates() {
        var ime = MacTerminalIMEBuffer()
        XCTAssertFalse(ime.hasMarkedText)
        XCTAssertEqual(ime.markedRangeUTF16.location, NSNotFound)

        // Start composing Pinyin: buffered, nothing committed yet.
        ime.beginKeyDown()
        ime.setMarkedText("ni'hao", selectedRange: NSRange(location: 6, length: 0))
        XCTAssertTrue(ime.hasMarkedText)
        XCTAssertTrue(ime.didHandleTextInputInCurrentKeyDown)
        XCTAssertEqual(ime.markedRangeUTF16, NSRange(location: 0, length: 6))

        let slice = ime.substring(forProposedUTF16Range: NSRange(location: 3, length: 3))
        XCTAssertEqual(slice?.text, "hao")
        XCTAssertEqual(slice?.actualRange, NSRange(location: 3, length: 3))

        // Out-of-bounds selected range clamps safely.
        ime.setMarkedText("你好", selectedRange: NSRange(location: 99, length: 5))
        XCTAssertEqual(ime.selectedRangeUTF16, NSRange(location: 2, length: 0))

        // Commit candidate: clears marked text, marks current keyDown handled, returns committed text once.
        ime.beginKeyDown()
        let committed = ime.commitText("你好")
        XCTAssertEqual(committed, "你好")
        XCTAssertFalse(ime.hasMarkedText)
        XCTAssertTrue(ime.didHandleTextInputInCurrentKeyDown)
        XCTAssertEqual(ime.markedRangeUTF16.location, NSNotFound)

        // Empty commit returns nil without emitting empty input.
        XCTAssertNil(ime.commitText(""))

        // Cancel composition clears marked text and returns true; second cancel returns false.
        ime.setMarkedText("´", selectedRange: NSRange(location: 1, length: 0))
        XCTAssertTrue(ime.cancelCompositionIfActive())
        XCTAssertFalse(ime.hasMarkedText)
        XCTAssertFalse(ime.cancelCompositionIfActive())

        // Reset wipes everything immediately (lock / dismiss).
        ime.setMarkedText("秘密", selectedRange: NSRange(location: 2, length: 0))
        ime.reset()
        XCTAssertFalse(ime.hasMarkedText)
        XCTAssertEqual(ime.markedText, "")
        XCTAssertFalse(ime.didHandleTextInputInCurrentKeyDown)
    }

    // MARK: - Keyboard Mapping (Option-as-Meta, Ctrl/Cmd, IME, Function Keys, Lock)

    func testKeyMapperCommandShortcutsZoomCopyPasteAndPassthrough() {
        let cmdC = MacTerminalKeyEvent(keyCode: 0x08, characters: "c", charactersIgnoringModifiers: "c", modifiers: [.command])
        XCTAssertEqual(
            MacTerminalKeyMapper.mapKeyDown(cmdC, hasMarkedText: false, hasSelection: true, optionAsMeta: false, applicationCursorMode: false, isLocked: false),
            .copy
        )
        XCTAssertEqual(
            MacTerminalKeyMapper.mapKeyDown(cmdC, hasMarkedText: false, hasSelection: false, optionAsMeta: false, applicationCursorMode: false, isLocked: false),
            .passthrough
        )

        let cmdV = MacTerminalKeyEvent(keyCode: 0x09, characters: "v", charactersIgnoringModifiers: "v", modifiers: [.command])
        XCTAssertEqual(MacTerminalKeyMapper.mapCommandShortcut(cmdV, hasSelection: false, isLocked: false), .paste)

        let cmdA = MacTerminalKeyEvent(keyCode: 0x00, characters: "a", charactersIgnoringModifiers: "a", modifiers: [.command])
        XCTAssertEqual(MacTerminalKeyMapper.mapCommandShortcut(cmdA, hasSelection: false, isLocked: false), .selectAll)

        let cmdEq = MacTerminalKeyEvent(keyCode: 0x18, characters: "=", charactersIgnoringModifiers: "=", modifiers: [.command])
        let cmdPlus = MacTerminalKeyEvent(keyCode: 0x18, characters: "+", charactersIgnoringModifiers: "=", modifiers: [.command, .shift])
        let cmdMinus = MacTerminalKeyEvent(keyCode: 0x1B, characters: "-", charactersIgnoringModifiers: "-", modifiers: [.command])
        let cmdZero = MacTerminalKeyEvent(keyCode: 0x1D, characters: "0", charactersIgnoringModifiers: "0", modifiers: [.command])
        let cmdShiftK = MacTerminalKeyEvent(keyCode: 0x28, characters: "K", charactersIgnoringModifiers: "k", modifiers: [.command, .shift])

        XCTAssertEqual(MacTerminalKeyMapper.mapCommandShortcut(cmdEq, hasSelection: false, isLocked: false), .zoomIn)
        XCTAssertEqual(MacTerminalKeyMapper.mapCommandShortcut(cmdPlus, hasSelection: false, isLocked: false), .zoomIn)
        XCTAssertEqual(MacTerminalKeyMapper.mapCommandShortcut(cmdMinus, hasSelection: false, isLocked: false), .zoomOut)
        XCTAssertEqual(MacTerminalKeyMapper.mapCommandShortcut(cmdZero, hasSelection: false, isLocked: false), .zoomReset)
        XCTAssertEqual(MacTerminalKeyMapper.mapCommandShortcut(cmdShiftK, hasSelection: false, isLocked: false), .clearScrollback)

        // App-level shortcuts (e.g. ⌘N, ⌘Q, ⌥⌘I) pass through untouched.
        let cmdN = MacTerminalKeyEvent(keyCode: 0x2D, characters: "n", charactersIgnoringModifiers: "n", modifiers: [.command])
        XCTAssertNil(MacTerminalKeyMapper.mapCommandShortcut(cmdN, hasSelection: true, isLocked: false))

        // Locked always refuses.
        XCTAssertNil(MacTerminalKeyMapper.mapCommandShortcut(cmdV, hasSelection: true, isLocked: true))
        XCTAssertEqual(
            MacTerminalKeyMapper.mapKeyDown(cmdV, hasMarkedText: false, hasSelection: true, optionAsMeta: true, applicationCursorMode: false, isLocked: true),
            .passthrough
        )
    }

    func testKeyMapperOptionAsMetaToggleAndCtrlAndIMEPrecedence() {
        let optB = MacTerminalKeyEvent(keyCode: 0x0B, characters: "∫", charactersIgnoringModifiers: "b", modifiers: [.option])
        XCTAssertEqual(
            MacTerminalKeyMapper.mapKeyDown(optB, hasMarkedText: false, hasSelection: false, optionAsMeta: true, applicationCursorMode: false, isLocked: false),
            .send("\u{1B}b")
        )
        XCTAssertEqual(
            MacTerminalKeyMapper.mapKeyDown(optB, hasMarkedText: false, hasSelection: false, optionAsMeta: false, applicationCursorMode: false, isLocked: false),
            .interpretTextInput
        )

        let optBackspace = MacTerminalKeyEvent(keyCode: MacTerminalKeyMapper.keyCodeBackspace, modifiers: [.option])
        XCTAssertEqual(
            MacTerminalKeyMapper.mapKeyDown(optBackspace, hasMarkedText: false, hasSelection: false, optionAsMeta: true, applicationCursorMode: false, isLocked: false),
            .send("\u{1B}\u{7F}")
        )
        XCTAssertEqual(
            MacTerminalKeyMapper.mapKeyDown(optBackspace, hasMarkedText: false, hasSelection: false, optionAsMeta: false, applicationCursorMode: false, isLocked: false),
            .send("\u{7F}")
        )

        // Ctrl chords
        let ctrlC = MacTerminalKeyEvent(keyCode: 0x08, characters: "\u{03}", charactersIgnoringModifiers: "c", modifiers: [.control])
        let ctrlSpace = MacTerminalKeyEvent(keyCode: MacTerminalKeyMapper.keyCodeSpace, characters: " ", charactersIgnoringModifiers: " ", modifiers: [.control])
        let ctrlOptX = MacTerminalKeyEvent(keyCode: 0x07, characters: "\u{18}", charactersIgnoringModifiers: "x", modifiers: [.control, .option])
        XCTAssertEqual(
            MacTerminalKeyMapper.mapKeyDown(ctrlC, hasMarkedText: false, hasSelection: false, optionAsMeta: false, applicationCursorMode: false, isLocked: false),
            .send("\u{03}")
        )
        XCTAssertEqual(
            MacTerminalKeyMapper.mapKeyDown(ctrlSpace, hasMarkedText: false, hasSelection: false, optionAsMeta: false, applicationCursorMode: false, isLocked: false),
            .send("\u{00}")
        )
        XCTAssertEqual(
            MacTerminalKeyMapper.mapKeyDown(ctrlOptX, hasMarkedText: false, hasSelection: false, optionAsMeta: true, applicationCursorMode: false, isLocked: false),
            .send("\u{1B}\u{18}")
        )

        // While IME marked text is active, Return/arrows/Backspace stay with IME instead of leaking to PTY.
        let ret = MacTerminalKeyEvent(keyCode: MacTerminalKeyMapper.keyCodeReturn, characters: "\r", charactersIgnoringModifiers: "\r")
        XCTAssertEqual(
            MacTerminalKeyMapper.mapKeyDown(ret, hasMarkedText: true, hasSelection: false, optionAsMeta: true, applicationCursorMode: false, isLocked: false),
            .interpretTextInput
        )
        XCTAssertEqual(
            MacTerminalKeyMapper.mapKeyDown(ret, hasMarkedText: false, hasSelection: false, optionAsMeta: true, applicationCursorMode: false, isLocked: false),
            .send("\r")
        )
    }

    func testKeyMapperArrowsFunctionKeysAndPUARejection() {
        let up = MacTerminalKeyEvent(keyCode: MacTerminalKeyMapper.keyCodeUpArrow, characters: "\u{F700}", charactersIgnoringModifiers: "\u{F700}", modifiers: [.function])
        XCTAssertEqual(
            MacTerminalKeyMapper.mapKeyDown(up, hasMarkedText: false, hasSelection: false, optionAsMeta: false, applicationCursorMode: false, isLocked: false),
            .send("\u{1B}[A")
        )
        XCTAssertEqual(
            MacTerminalKeyMapper.mapKeyDown(up, hasMarkedText: false, hasSelection: false, optionAsMeta: false, applicationCursorMode: true, isLocked: false),
            .send("\u{1B}OA")
        )

        let optLeft = MacTerminalKeyEvent(keyCode: MacTerminalKeyMapper.keyCodeLeftArrow, modifiers: [.option])
        XCTAssertEqual(
            MacTerminalKeyMapper.mapKeyDown(optLeft, hasMarkedText: false, hasSelection: false, optionAsMeta: false, applicationCursorMode: false, isLocked: false),
            .send("\u{1B}[1;3D")
        )

        let f1 = MacTerminalKeyEvent(keyCode: 0x7A, characters: "\u{F704}", charactersIgnoringModifiers: "\u{F704}", modifiers: [.function])
        let f5Shift = MacTerminalKeyEvent(keyCode: 0x60, modifiers: [.function, .shift])
        let f12 = MacTerminalKeyEvent(keyCode: 0x6F, modifiers: [.function])
        XCTAssertEqual(
            MacTerminalKeyMapper.mapKeyDown(f1, hasMarkedText: false, hasSelection: false, optionAsMeta: false, applicationCursorMode: false, isLocked: false),
            .send("\u{1B}OP")
        )
        XCTAssertEqual(
            MacTerminalKeyMapper.mapKeyDown(f5Shift, hasMarkedText: false, hasSelection: false, optionAsMeta: false, applicationCursorMode: false, isLocked: false),
            .send("\u{1B}[15;2~")
        )
        XCTAssertEqual(
            MacTerminalKeyMapper.mapKeyDown(f12, hasMarkedText: false, hasSelection: false, optionAsMeta: false, applicationCursorMode: false, isLocked: false),
            .send("\u{1B}[24~")
        )

        // Unknown AppKit private-use scalar (e.g. F13 = 0xF710) never leaks as text input.
        let unknownPUA = MacTerminalKeyEvent(keyCode: 0x69, characters: "\u{F710}", charactersIgnoringModifiers: "\u{F710}", modifiers: [.function])
        XCTAssertEqual(
            MacTerminalKeyMapper.mapKeyDown(unknownPUA, hasMarkedText: false, hasSelection: false, optionAsMeta: true, applicationCursorMode: false, isLocked: false),
            .passthrough
        )
    }

    // MARK: - Selection & Clickable URL / Commit-Hash Hit Testing

    func testSelectionExtractionHandlesWrappedLinesWideCJKAndEviction() {
        let engine = TerminalBufferEngine(cols: 10, rows: 4, maxScrollbackLines: 20)
        // "abcdefghijkl" wraps onto row 1 ("kl", isWrapped == true).
        engine.feed("abcdefghijkl\r\n你好ok")

        // Backward drag across wrapped boundary joins without inserting "\n".
        let wrappedSel = MacTerminalSelection(
            anchor: MacTerminalGridPoint(absoluteRow: 1, col: 1),
            head: MacTerminalGridPoint(absoluteRow: 0, col: 8)
        )
        XCTAssertEqual(wrappedSel.extractText(from: engine), "ijkl")

        // Selection starting on wide trailing spacer (col 1 of '你') includes '你'.
        let wideSel = MacTerminalSelection(
            anchor: MacTerminalGridPoint(absoluteRow: 2, col: 1),
            head: MacTerminalGridPoint(absoluteRow: 2, col: 5)
        )
        XCTAssertEqual(wideSel.extractText(from: engine), "你好ok")

        // Double-click word selection and triple-click line selection.
        let line0 = engine.line(atAbsoluteRow: 0)!
        XCTAssertEqual(
            MacTerminalSelection.wordSelection(in: line0, absoluteRow: 0, col: 3)?.extractText(from: engine),
            "abcdefghij"
        )
        let lineSel = MacTerminalSelection.lineSelection(in: engine.line(atAbsoluteRow: 2)!, absoluteRow: 2)
        XCTAssertEqual(lineSel.extractText(from: engine), "你好ok")

        // Eviction shifts rows up and drops selections that scroll completely off.
        let shifted = wideSel.adjustedForEvictedLines(1)
        XCTAssertEqual(shifted?.anchor, MacTerminalGridPoint(absoluteRow: 1, col: 1))
        XCTAssertEqual(shifted?.head, MacTerminalGridPoint(absoluteRow: 1, col: 5))
        XCTAssertNil(wideSel.adjustedForEvictedLines(3))
    }

    func testTokenHitTesterMapsURLsAndCommitHashesWithWideCJKPrefix() {
        let engine = TerminalBufferEngine(cols: 80, rows: 3)
        // "看 " takes 3 cells (width 2 + width 1).
        engine.feed("看 commit 4d2349fa see https://example.com/pr/42. port 12345678")
        let line = engine.line(atAbsoluteRow: 0)!
        let matches = MacTerminalTokenHitTester.tokens(in: line, absoluteRow: 0)

        XCTAssertEqual(matches.count, 2)
        let commit = matches.first { $0.token.kind == .commitHash }
        let url = matches.first { $0.token.kind == .url }
        XCTAssertEqual(commit?.token.value, "4d2349fa")
        XCTAssertEqual(commit?.startCol, 10) // "看 "(3) + "commit "(7)
        XCTAssertEqual(commit?.endCol, 17)

        XCTAssertEqual(url?.token.value, "https://example.com/pr/42")
        XCTAssertEqual(url?.startCol, 23)
        XCTAssertEqual(url?.endCol, 47)

        // Hit testing matches exact columns and ignores trailing period / plain numbers.
        XCTAssertEqual(MacTerminalTokenHitTester.token(at: 10, in: line, absoluteRow: 0)?.token.value, "4d2349fa")
        XCTAssertEqual(MacTerminalTokenHitTester.token(at: 30, in: line, absoluteRow: 0)?.token.value, "https://example.com/pr/42")
        XCTAssertNil(MacTerminalTokenHitTester.token(at: 48, in: line, absoluteRow: 0)) // trailing '.'
        XCTAssertNil(MacTerminalTokenHitTester.token(at: 56, in: line, absoluteRow: 0)) // plain decimal '12345678'
    }

    // MARK: - OSC 52 Write-Only, App Lock Wipe, Replay & Fast-Path Routing

    @MainActor
    func testOSC52WriteOnlyRefusesReadAndStoreWipesOnLockLogoutAndSwitch() async throws {
        let profile = try Self.makeProfile()
        let service = StubMacTerminalService()
        let store = NativeTerminalStore(service: service)
        var copied: [String] = []
        store.onOSC52ClipboardWrite = { copied.append($0) }

        store.attach(profile: profile, sessionID: "sess-1", hostID: "h1", title: "zsh")
        try await Task.sleep(nanoseconds: 30_000_000)

        let info = NativeTerminalSessionInfo(id: "sess-1", title: "zsh", cols: 80, rows: 24, epoch: "ep-1")
        service.emit(.attached(session: info, replayData: "hello\r\n", fromSeq: 0, toSeq: 1, truncated: false))
        // OSC 52 read query (`?`) MUST be refused and never emitted.
        service.emit(.output(sessionID: "sess-1", seq: 2, data: "\u{1B}]52;c;?\u{07}"))
        // OSC 52 write (`aGVsbG8=` -> "hello") while unlocked MUST fire callback.
        service.emit(.output(sessionID: "sess-1", seq: 3, data: "\u{1B}]52;c;aGVsbG8=\u{07}"))
        try await Task.sleep(nanoseconds: 40_000_000)

        XCTAssertEqual(copied, ["hello"])
        XCTAssertEqual(store.lastSeq, 3)
        XCTAssertEqual(store.epoch, "ep-1")
        XCTAssertTrue(store.engine.visiblePlainText.contains("hello"))

        // Drop connection and reconnect immediately -> sends afterSeq + epoch for replay.
        service.drop()
        try await Task.sleep(nanoseconds: 30_000_000)
        store.handleNetworkPathChanged(isOnline: true, profile: profile)
        try await Task.sleep(nanoseconds: 40_000_000)

        XCTAssertEqual(service.calls.count, 2)
        XCTAssertEqual(service.calls.last?.afterSeq, 3)
        XCTAssertEqual(service.calls.last?.epoch, "ep-1")

        // App Lock wipes buffer immediately and refuses further OSC 52 writes and input.
        store.setLocked(true)
        XCTAssertEqual(store.engine.visiblePlainText.trimmingCharacters(in: .whitespacesAndNewlines), "")
        XCTAssertNil(store.activeSessionID)
        XCTAssertFalse(store.sendInput("ls\r"))
        service.emit(.output(sessionID: "sess-1", seq: 4, data: "\u{1B}]52;c;c2VjcmV0\u{07}"))
        try await Task.sleep(nanoseconds: 30_000_000)
        XCTAssertEqual(copied, ["hello"])

        // Unlock, re-attach, then verify logout and server switch wipe cleanly.
        store.setLocked(false)
        store.attach(profile: profile, sessionID: "sess-2", hostID: "h1", title: "zsh")
        try await Task.sleep(nanoseconds: 30_000_000)
        service.emit(.attached(session: info, replayData: "secret-data", fromSeq: 0, toSeq: 1, truncated: false))
        try await Task.sleep(nanoseconds: 30_000_000)
        store.setAuthenticated(false)
        XCTAssertEqual(store.engine.visiblePlainText.trimmingCharacters(in: .whitespacesAndNewlines), "")
        XCTAssertNil(store.activeSessionID)

        store.attach(profile: profile, sessionID: "sess-3", hostID: "h1", title: "zsh")
        try await Task.sleep(nanoseconds: 30_000_000)
        service.emit(.attached(session: info, replayData: "other-secret", fromSeq: 0, toSeq: 1, truncated: false))
        try await Task.sleep(nanoseconds: 30_000_000)
        store.handleServerSwitched()
        XCTAssertEqual(store.engine.visiblePlainText.trimmingCharacters(in: .whitespacesAndNewlines), "")
        XCTAssertNil(store.activeSessionID)
    }

    @MainActor
    func testFastPathRouterAndNewSessionDestinationHonorNativeTerminalToggle() {
        let (defaults, suite) = Self.makeIsolatedDefaults()
        defer { defaults.removePersistentDomain(forName: suite) }

        let router = FastPathRouter(defaults: defaults)
        // Defaults ON, but inactive while Fast-Path is OFF.
        XCTAssertTrue(router.isNativeTerminalEnabled)
        XCTAssertFalse(router.shouldUseNativeTerminal)

        router.setFastPathEnabled(true)
        XCTAssertTrue(router.shouldUseNativeTerminal)

        let launch = NativeSessionLaunchResult(
            kind: .codingSession,
            id: "term-1",
            hostID: "h1",
            title: "zsh",
            agentDisplayName: "Shell",
            cwd: "/repo",
            transport: .terminal,
            skipPermissionsEnabled: false,
            adopted: false,
            hashRoute: "#/h/h1/s/term-1"
        )
        if case .nativeTerminal(let target) = MacFastPathPolicy.resolveNewSessionDestination(
            result: launch,
            isFastPathEnabled: router.isFastPathEnabled,
            useNativeTerminal: router.shouldUseNativeTerminal
        ) {
            XCTAssertTrue(target.isTerminalSession)
            router.selectNativeTarget(target)
        } else {
            XCTFail("Expected .nativeTerminal destination when Fast-Path and Native Terminal are enabled")
        }

        // Toggling Native Terminal OFF clears the active terminal selection and routes to WebView.
        router.setNativeTerminalEnabled(false)
        XCTAssertFalse(router.shouldUseNativeTerminal)
        XCTAssertNil(router.selectedTarget)
        if case .webView(_, let reason) = MacFastPathPolicy.resolveNewSessionDestination(
            result: launch,
            isFastPathEnabled: router.isFastPathEnabled,
            useNativeTerminal: router.shouldUseNativeTerminal
        ) {
            XCTAssertEqual(reason, .terminal)
        } else {
            XCTFail("Expected .webView(.terminal) when Native Terminal is disabled")
        }
    }
}
