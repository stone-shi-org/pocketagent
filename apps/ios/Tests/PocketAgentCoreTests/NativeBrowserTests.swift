import Foundation
import XCTest
@testable import PocketAgentCore

final class NativeBrowserTests: XCTestCase {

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
            lock.withLock {
                sentFrames.append(jsonString)
            }
        }

        func close() {
            lock.withLock {
                closedCount += 1
            }
        }

        func snapshotSentFrames() -> [String] {
            lock.withLock { sentFrames }
        }

        func snapshotClosedCount() -> Int {
            lock.withLock { closedCount }
        }

        func emit(_ message: NativeBrowserServerMessage) {
            onMessage?(message)
        }

        func simulateClose(error: NativeBrowserError?) {
            onClosed?(error)
        }
    }

    private final class MockBrowserService: NativeBrowserService, @unchecked Sendable {
        private let lock = NSLock()
        var listResult: Result<NativeBrowserListResponse, Error> = .success(
            NativeBrowserListResponse(available: true, unavailableReason: nil, sandbox: true, browsers: [])
        )
        var startResult: Result<NativeBrowserInfo, Error> = .success(
            NativeBrowserInfo(id: "pocket-ws1", kind: .pocket, label: "Research", state: .running)
        )
        var stopResult: Result<NativeBrowserInfo?, Error> = .success(nil)
        var resolveHelpResult: Result<String?, Error> = .success("chat-1")
        var connectError: Error?
        var firstSendDelayNs: UInt64 = 0

        private(set) var sockets: [MockBrowserSocket] = []
        private(set) var connectCalls: [(hostID: String?, browserID: String)] = []
        private(set) var resolveCalls: [(hostID: String?, browserID: String, helpID: String, outcome: NativeBrowserHelpOutcome)] = []
        private(set) var stopCalls: [(hostID: String?, browserID: String)] = []

        func listBrowsers(profile: ServerProfile, hostID: String?) async throws -> NativeBrowserListResponse {
            try listResult.get()
        }

        func startBrowser(profile: ServerProfile, hostID: String?, browserID: String) async throws -> NativeBrowserInfo {
            try startResult.get()
        }

        func stopBrowser(profile: ServerProfile, hostID: String?, browserID: String) async throws -> NativeBrowserInfo? {
            lock.withLock { stopCalls.append((hostID, browserID)) }
            return try stopResult.get()
        }

        func resolveHelp(
            profile: ServerProfile,
            hostID: String?,
            browserID: String,
            helpID: String,
            outcome: NativeBrowserHelpOutcome
        ) async throws -> String? {
            lock.withLock { resolveCalls.append((hostID, browserID, helpID, outcome)) }
            return try resolveHelpResult.get()
        }

        func connectViewer(
            profile: ServerProfile,
            hostID: String?,
            browserID: String,
            onMessage: @escaping @Sendable (NativeBrowserServerMessage) -> Void,
            onClosed: @escaping @Sendable (NativeBrowserError?) -> Void
        ) async throws -> NativeBrowserSocket {
            if let connectError = lock.withLock({ self.connectError }) {
                throw connectError
            }
            let socket = MockBrowserSocket()
            socket.firstSendDelayNs = lock.withLock { self.firstSendDelayNs }
            socket.onMessage = onMessage
            socket.onClosed = onClosed
            lock.withLock {
                connectCalls.append((hostID, browserID))
                sockets.append(socket)
            }
            return socket
        }

        func latestSocket() -> MockBrowserSocket? {
            lock.withLock { sockets.last }
        }

        func snapshotConnectCount() -> Int {
            lock.withLock { connectCalls.count }
        }

        func snapshotResolveCalls() -> [(hostID: String?, browserID: String, helpID: String, outcome: NativeBrowserHelpOutcome)] {
            lock.withLock { resolveCalls }
        }
    }

    private struct StubCookieProvider: SessionCookieProvider {
        let cookie: String?
        func cookieHeader(for url: URL) async -> String? { cookie }
    }

    private final class StubTransport: HeadlessHTTPTransport, @unchecked Sendable {
        var handler: (@Sendable (URLRequest, OriginGuard) throws -> (Data, HTTPURLResponse))?
        private let lock = NSLock()
        private(set) var recordedRequests: [URLRequest] = []

        func data(for request: URLRequest, originGuard: OriginGuard) async throws -> (Data, HTTPURLResponse) {
            lock.withLock { recordedRequests.append(request) }
            guard let handler else {
                throw URLError(.cannotConnectToHost)
            }
            return try handler(request, originGuard)
        }

        func streamSSE(
            for request: URLRequest,
            originGuard: OriginGuard,
            maxBytes: Int,
            onLine: @Sendable (String) -> Bool
        ) async throws -> HTTPURLResponse {
            let (_, http) = try await data(for: request, originGuard: originGuard)
            return http
        }
    }

    private static func makeProfile(kind: ServerKind = .standalone) -> ServerProfile {
        try! ServerProfile(
            name: "Homesrv",
            urlString: "https://pocket.example.com",
            kind: kind
        )
    }

    private static func sampleJPEGData(tag: UInt8 = 0xAA) -> Data {
        Data([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, tag, 0xFF, 0xD9])
    }

    private static func sampleHello(id: String = "pocket-agent1", label: String = "Research") -> NativeBrowserServerMessage {
        .hello(
            version: NativeBrowserProtocolConstants.protocolVersion,
            browser: NativeBrowserInfo(id: id, kind: id.hasPrefix("project-") ? .project : .pocket, label: label, state: .running),
            sandbox: true
        )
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

    // MARK: - 1. Browser List, Status & Frame Protocol Decoding

    func testBrowserIDValidation() {
        XCTAssertTrue(NativeBrowserIDValidator.isValid("project-0123456789abcdef"))
        XCTAssertTrue(NativeBrowserIDValidator.isValid("pocket-ws_main-01"))
        XCTAssertFalse(NativeBrowserIDValidator.isValid("project-0123456789abcde"))
        XCTAssertFalse(NativeBrowserIDValidator.isValid("project-0123456789ABCDEF"))
        XCTAssertFalse(NativeBrowserIDValidator.isValid("pocket-"))
        XCTAssertFalse(NativeBrowserIDValidator.isValid("pocket-../escape"))
        XCTAssertFalse(NativeBrowserIDValidator.isValid("/etc/passwd"))
        XCTAssertFalse(NativeBrowserIDValidator.isValid("other-1234"))
    }

    func testBrowserListDecoding() throws {
        let json = """
        {
          "available": true,
          "unavailableReason": null,
          "sandbox": false,
          "browsers": [
            {
              "id": "pocket-research_1",
              "kind": "pocket",
              "label": "Research Agent",
              "state": "running",
              "cdpUrl": "ws://127.0.0.1:9222/devtools/browser/abc",
              "tabs": [
                { "id": "tab-1", "url": "https://accounts.example.com/login", "title": "Sign in", "selected": true },
                { "id": "tab-2", "url": "about:blank", "title": "", "selected": false }
              ],
              "viewers": 1,
              "pendingHelp": 2,
              "hasProfile": true
            },
            {
              "id": "project-0123456789abcdef",
              "kind": "project",
              "label": "agents-remote-control",
              "state": "stopped",
              "cdpUrl": null,
              "tabs": [],
              "viewers": 0,
              "pendingHelp": 0,
              "hasProfile": true
            }
          ]
        }
        """
        let decoded = try JSONDecoder().decode(NativeBrowserListResponse.self, from: Data(json.utf8))
        XCTAssertTrue(decoded.available)
        XCTAssertNil(decoded.unavailableReason)
        XCTAssertEqual(decoded.sandbox, false)
        XCTAssertEqual(decoded.browsers.count, 2)

        let first = decoded.browsers[0]
        XCTAssertEqual(first.id, "pocket-research_1")
        XCTAssertEqual(first.kind, .pocket)
        XCTAssertEqual(first.state, .running)
        XCTAssertEqual(first.tabs.count, 2)
        XCTAssertTrue(first.tabs[0].selected)
        XCTAssertEqual(first.pendingHelp, 2)
        XCTAssertEqual(first.viewers, 1)

        let second = decoded.browsers[1]
        XCTAssertEqual(second.id, "project-0123456789abcdef")
        XCTAssertEqual(second.kind, .project)
        XCTAssertEqual(second.state, .stopped)
        XCTAssertNil(second.cdpUrl)
    }

    func testServerMessageDecoding() {
        let jpeg = Self.sampleJPEGData(tag: 0x55)
        let b64 = jpeg.base64EncodedString()

        let frameJSON = """
        {"type":"frame","data":"\(b64)","metadata":{"offsetTop":0,"pageScaleFactor":0.5,"deviceWidth":390,"deviceHeight":700,"scrollOffsetX":10,"scrollOffsetY":240,"timestamp":1234.5}}
        """
        if case .frame(let data, let meta)? = NativeBrowserServerMessage.parse(text: frameJSON) {
            XCTAssertEqual(data, jpeg)
            XCTAssertEqual(meta.deviceWidth, 390)
            XCTAssertEqual(meta.deviceHeight, 700)
            XCTAssertEqual(meta.pageScaleFactor, 0.5)
            XCTAssertEqual(meta.scrollOffsetY, 240)
        } else {
            XCTFail("Expected .frame message")
        }

        let helpJSON = """
        {"type":"help","pending":[{"helpId":"h-99","chatId":"chat-7","chatTitle":"Travel Planner","reason":"Complete 2FA login"}]}
        """
        if case .help(let pending)? = NativeBrowserServerMessage.parse(text: helpJSON) {
            XCTAssertEqual(pending.count, 1)
            XCTAssertEqual(pending[0].helpId, "h-99")
            XCTAssertEqual(pending[0].chatTitle, "Travel Planner")
            XCTAssertEqual(pending[0].reason, "Complete 2FA login")
        } else {
            XCTFail("Expected .help message")
        }

        let dialogJSON = """
        {"type":"dialog","dialogType":"prompt","message":"Enter code","defaultPrompt":"123456"}
        """
        if case .dialog(let state)? = NativeBrowserServerMessage.parse(text: dialogJSON) {
            XCTAssertEqual(state.dialogType, .prompt)
            XCTAssertEqual(state.message, "Enter code")
            XCTAssertEqual(state.defaultPrompt, "123456")
        } else {
            XCTFail("Expected .dialog message")
        }

        XCTAssertEqual(NativeBrowserServerMessage.parse(text: #"{"type":"editable","editable":true}"#), .editable(true))
        XCTAssertEqual(
            NativeBrowserServerMessage.parse(text: #"{"type":"agent-control","active":true,"tool":"browser_click"}"#),
            .agentControl(active: true, tool: "browser_click")
        )
        XCTAssertEqual(
            NativeBrowserServerMessage.parse(text: #"{"type":"future-v2-frame","foo":123}"#),
            .unknown(type: "future-v2-frame")
        )
        XCTAssertNil(NativeBrowserServerMessage.parse(text: "not json"))
    }

    // MARK: - 2. Viewport-to-Chromium Coordinate Transforms Under Zoom & Pan

    func testCoordinateTransformUnzoomedAndPageScale() {
        let viewport = NativeBrowserSize(width: 400, height: 800)
        let meta = NativeBrowserScreencastMetadata(
            pageScaleFactor: 1.0,
            deviceWidth: 1280,
            deviceHeight: 720
        )

        let center = NativeBrowserCoordinateTransform.viewportPointToChromium(
            touchPoint: NativeBrowserPoint(x: 200, y: 400),
            viewportSize: viewport,
            metadata: meta
        )
        XCTAssertEqual(center, NativeBrowserPoint(x: 640, y: 360))

        let topLetterbox = NativeBrowserCoordinateTransform.viewportPointToChromium(
            touchPoint: NativeBrowserPoint(x: 100, y: 50),
            viewportSize: viewport,
            metadata: meta
        )
        XCTAssertEqual(topLetterbox, NativeBrowserPoint(x: 320, y: 0))

        let zoomedOutMeta = NativeBrowserScreencastMetadata(
            pageScaleFactor: 0.4,
            deviceWidth: 390,
            deviceHeight: 700
        )
        let mobileViewport = NativeBrowserSize(width: 390, height: 700)
        let midTap = NativeBrowserCoordinateTransform.viewportPointToChromium(
            touchPoint: NativeBrowserPoint(x: 195, y: 350),
            viewportSize: mobileViewport,
            metadata: zoomedOutMeta
        )
        XCTAssertEqual(midTap, NativeBrowserPoint(x: 487.5, y: 875.0))
    }

    func testCoordinateTransformUnderZoomAndPan() {
        let viewport = NativeBrowserSize(width: 400, height: 600)
        let meta = NativeBrowserScreencastMetadata(
            pageScaleFactor: 1.0,
            deviceWidth: 400,
            deviceHeight: 600
        )

        let zoomedTopLeft = NativeBrowserCoordinateTransform.viewportPointToChromium(
            touchPoint: NativeBrowserPoint(x: 0, y: 0),
            viewportSize: viewport,
            metadata: meta,
            zoomScale: 2.0,
            panOffset: .zero
        )
        XCTAssertEqual(zoomedTopLeft, NativeBrowserPoint(x: 100, y: 150))

        let pannedOrigin = NativeBrowserCoordinateTransform.viewportPointToChromium(
            touchPoint: NativeBrowserPoint(x: 0, y: 0),
            viewportSize: viewport,
            metadata: meta,
            zoomScale: 2.0,
            panOffset: NativeBrowserPoint(x: 200, y: 300)
        )
        XCTAssertEqual(pannedOrigin, NativeBrowserPoint(x: 0, y: 0))

        let pannedCenter = NativeBrowserCoordinateTransform.viewportPointToChromium(
            touchPoint: NativeBrowserPoint(x: 200, y: 300),
            viewportSize: viewport,
            metadata: meta,
            zoomScale: 2.0,
            panOffset: NativeBrowserPoint(x: 200, y: 300)
        )
        XCTAssertEqual(pannedCenter, NativeBrowserPoint(x: 100, y: 150))

        let clampedPan = NativeBrowserCoordinateTransform.clampedPanOffset(
            NativeBrowserPoint(x: 9999, y: -9999),
            zoomScale: 2.0,
            viewportSize: viewport,
            fittedSize: viewport
        )
        XCTAssertEqual(clampedPan, NativeBrowserPoint(x: 200, y: -300))

        let clampedAt1x = NativeBrowserCoordinateTransform.clampedPanOffset(
            NativeBrowserPoint(x: 50, y: 50),
            zoomScale: 1.0,
            viewportSize: viewport,
            fittedSize: viewport
        )
        XCTAssertEqual(clampedAt1x, .zero)
    }

    func testWheelDeltaCalculation() {
        let meta = NativeBrowserScreencastMetadata(
            pageScaleFactor: 0.4,
            deviceWidth: 400,
            deviceHeight: 800
        )
        let wheel = NativeBrowserCoordinateTransform.wheelDeltaForDrag(
            deltaX: 0,
            deltaY: -50,
            metadata: meta,
            renderedFrameWidth: 200,
            renderedFrameHeight: 400
        )
        XCTAssertEqual(wheel, NativeBrowserPoint(x: 0, y: 100))
    }

    func testOmniboxValidation() {
        XCTAssertEqual(NativeBrowserOmnibox.resolve("https://example.com/login"), "https://example.com/login")
        XCTAssertEqual(NativeBrowserOmnibox.resolve("example.com/2fa"), "https://example.com/2fa")
        XCTAssertEqual(NativeBrowserOmnibox.resolve("localhost:3000"), "http://localhost:3000")
        XCTAssertEqual(NativeBrowserOmnibox.resolve("192.168.1.10:8080/app"), "http://192.168.1.10:8080/app")
        XCTAssertTrue(NativeBrowserOmnibox.resolve("two factor auth help")?.hasPrefix("https://www.google.com/search?q=") == true)

        XCTAssertNil(NativeBrowserOmnibox.resolve("file:///etc/passwd"))
        XCTAssertNil(NativeBrowserOmnibox.resolve("javascript:alert(1)"))
        XCTAssertNil(NativeBrowserOmnibox.resolve("data:text/html,hi"))
        XCTAssertNil(NativeBrowserOmnibox.resolve("chrome://settings"))
        XCTAssertNil(NativeBrowserOmnibox.resolve("   "))
    }

    // MARK: - 3. Request Builders, Hub Prefixing & OriginGuard

    func testRequestBuilders() {
        let wsStandalone = NativeBrowserRequestBuilder.webSocketRequest(
            baseURLString: "https://pocket.example.com",
            hostID: nil,
            browserID: "pocket-agent1",
            cookieHeader: "pocketagent_sid=secret"
        )
        XCTAssertEqual(wsStandalone?.url?.absoluteString, "wss://pocket.example.com/api/browser/pocket-agent1/ws?v=1")
        XCTAssertEqual(wsStandalone?.value(forHTTPHeaderField: "Cookie"), "pocketagent_sid=secret")
        XCTAssertEqual(wsStandalone?.value(forHTTPHeaderField: "Origin"), "https://pocket.example.com")

        let wsHub = NativeBrowserRequestBuilder.webSocketRequest(
            baseURLString: "https://hub.example.com:8443",
            hostID: "mbp-1",
            browserID: "project-0123456789abcdef",
            cookieHeader: "pocketagent_hub_sid=hubcookie"
        )
        XCTAssertEqual(wsHub?.url?.absoluteString, "wss://hub.example.com:8443/h/mbp-1/api/browser/project-0123456789abcdef/ws?v=1")
        XCTAssertEqual(wsHub?.value(forHTTPHeaderField: "Origin"), "https://hub.example.com:8443")

        let helpReq = NativeBrowserRequestBuilder.resolveHelpRequest(
            baseURLString: "https://hub.example.com",
            hostID: "linux-box",
            browserID: "pocket-agent1",
            helpID: "help_42",
            outcome: .done,
            cookieHeader: "pocketagent_hub_sid=hubcookie"
        )
        XCTAssertEqual(helpReq?.httpMethod, "POST")
        XCTAssertEqual(helpReq?.url?.absoluteString, "https://hub.example.com/h/linux-box/api/browsers/pocket-agent1/help/help_42")
        let bodyStr = helpReq?.httpBody.flatMap { String(data: $0, encoding: .utf8) }
        XCTAssertTrue(bodyStr?.contains("\"done\"") == true)

        XCTAssertNil(NativeBrowserRequestBuilder.webSocketRequest(
            baseURLString: "https://pocket.example.com",
            hostID: nil,
            browserID: "../evil",
            cookieHeader: "sid=1"
        ))
    }

    func testClientAuthAndOriginGuards() async {
        let profile = Self.makeProfile()
        let noCookieClient = NativeBrowserClient(
            transport: StubTransport(),
            cookieProvider: StubCookieProvider(cookie: nil)
        )
        do {
            _ = try await noCookieClient.listBrowsers(profile: profile, hostID: nil)
            XCTFail("Expected unauthorized error")
        } catch let err as NativeBrowserError {
            XCTAssertEqual(err, .unauthorized)
        } catch {
            XCTFail("Unexpected error: \(error)")
        }

        let redirectTransport = StubTransport()
        redirectTransport.handler = { _, _ in
            throw HeadlessClientError.crossOriginRedirectRefused
        }
        let redirectClient = NativeBrowserClient(
            transport: redirectTransport,
            cookieProvider: StubCookieProvider(cookie: "pocketagent_sid=ok")
        )
        do {
            _ = try await redirectClient.listBrowsers(profile: profile, hostID: nil)
            XCTFail("Expected crossOriginRedirectRefused")
        } catch let err as NativeBrowserError {
            XCTAssertEqual(err, .crossOriginRedirectRefused)
        } catch {
            XCTFail("Unexpected error: \(error)")
        }
    }

    // MARK: - 4. WebSocket Reconnect, Fatal Close, Teardown & Bounded Single-Frame Buffer

    @MainActor
    func testWebSocketLifecycleAndReconnect() async {
        let service = MockBrowserService()
        let store = NativeBrowserStore(
            service: service,
            reconnectDelayProvider: { _ in 10_000_000 }
        )
        let profile = Self.makeProfile()
        let req = NativeBrowserOpenRequest(
            browserID: "pocket-agent1",
            hostID: "host-a",
            label: "Research",
            initialHelpID: "help-1",
            initialHelpReason: "Sign in to portal"
        )

        store.connect(
            profile: profile,
            request: req,
            viewportSize: NativeBrowserSize(width: 390, height: 640),
            deviceScaleFactor: 2.0,
            isMobile: true
        )

        await Self.waitUntil { service.snapshotConnectCount() == 1 && service.latestSocket() != nil }
        XCTAssertEqual(service.snapshotConnectCount(), 1)
        // Stays `.connecting` until server sends `hello` (or first frame).
        XCTAssertEqual(store.connectionState, .connecting)

        guard let firstSocket = service.latestSocket() else {
            XCTFail("Expected active mock socket")
            return
        }

        firstSocket.emit(Self.sampleHello(id: "pocket-agent1", label: "Research"))
        await Self.waitUntil { store.connectionState == .connected }

        await Self.waitUntil { firstSocket.snapshotSentFrames().count >= 2 }
        let initialSent = firstSocket.snapshotSentFrames()
        XCTAssertTrue(initialSent.contains { $0.contains("\"type\":\"resize\"") })
        XCTAssertTrue(initialSent.contains { $0.contains("\"type\":\"visible\"") && $0.contains("true") })

        let meta = NativeBrowserScreencastMetadata(deviceWidth: 390, deviceHeight: 640)
        firstSocket.emit(.frame(jpegData: Self.sampleJPEGData(tag: 0x11), metadata: meta))
        await Self.waitUntil { store.frameSequence == 1 }
        XCTAssertEqual(store.currentFrame?.jpegData, Self.sampleJPEGData(tag: 0x11))

        firstSocket.emit(.frame(jpegData: Self.sampleJPEGData(tag: 0x22), metadata: meta))
        await Self.waitUntil { store.frameSequence == 2 }
        XCTAssertEqual(store.currentFrame?.jpegData, Self.sampleJPEGData(tag: 0x22))

        firstSocket.simulateClose(error: .networkError("socket dropped"))
        await Self.waitUntil { service.snapshotConnectCount() == 2 }
        XCTAssertEqual(service.snapshotConnectCount(), 2)
        XCTAssertEqual(store.connectionState, .reconnecting)

        guard let secondSocket = service.latestSocket() else {
            XCTFail("Expected reconnected socket")
            return
        }
        secondSocket.emit(Self.sampleHello(id: "pocket-agent1", label: "Research"))
        await Self.waitUntil { store.connectionState == .connected }
        XCTAssertEqual(store.reconnectAttempt, 0)

        secondSocket.simulateClose(error: .forbidden("origin not allowed"))
        await Self.waitUntil { store.connectionState == .closed }
        XCTAssertEqual(store.fatalError, .forbidden("origin not allowed"))
        try? await Task.sleep(nanoseconds: 50_000_000)
        XCTAssertEqual(service.snapshotConnectCount(), 2)

        store.disconnectAndWipe()
        XCTAssertNil(store.currentFrame)
        XCTAssertEqual(store.connectionState, .disconnected)
    }

    @MainActor
    func testReconnectBackoffGrowsAcrossConsecutiveFailuresAndResetsOnlyAfterHello() async {
        final class Recorder: @unchecked Sendable {
            private let lock = NSLock()
            private var attempts: [Int] = []
            private var defaultDelays: [UInt64] = []

            func record(attempt: Int, delay: UInt64) {
                lock.withLock {
                    attempts.append(attempt)
                    defaultDelays.append(delay)
                }
            }

            func snapshot() -> ([Int], [UInt64]) {
                lock.withLock { (attempts, defaultDelays) }
            }
        }

        let service = MockBrowserService()
        let recorder = Recorder()

        let store = NativeBrowserStore(
            service: service,
            reconnectDelayProvider: { attempt in
                let realDelay = NativeBrowserStore.defaultReconnectDelayNanoseconds(attempt: attempt)
                recorder.record(attempt: attempt, delay: realDelay)
                return 5_000_000 // 5ms in test
            }
        )
        let profile = Self.makeProfile()
        let req = NativeBrowserOpenRequest(browserID: "pocket-agent1", label: "Research")

        store.connect(profile: profile, request: req, viewportSize: NativeBrowserSize(width: 390, height: 640))

        // 3 consecutive handshake/4503 failures before any `hello`: backoff must grow (1 -> 2 -> 3)
        // and never reset to 0 between failed attempts.
        for expectedAttempt in 1...3 {
            await Self.waitUntil { service.snapshotConnectCount() == expectedAttempt && service.latestSocket() != nil }
            XCTAssertNotEqual(store.connectionState, .connected)
            service.latestSocket()?.simulateClose(error: .unavailable("Chromium unavailable"))
            await Self.waitUntil { store.reconnectAttempt == expectedAttempt }
        }

        // Wait for attempt 4 socket to attach and complete server handshake via `hello`.
        await Self.waitUntil { service.snapshotConnectCount() == 4 && service.latestSocket() != nil }
        XCTAssertEqual(store.reconnectAttempt, 3)
        XCTAssertEqual(store.connectionState, .reconnecting)

        service.latestSocket()?.emit(Self.sampleHello(id: "pocket-agent1", label: "Research"))
        await Self.waitUntil { store.connectionState == .connected }
        XCTAssertEqual(store.reconnectAttempt, 0)

        // After a successful handshake, a subsequent drop restarts backoff at attempt 1.
        service.latestSocket()?.simulateClose(error: .networkError("transient drop"))
        await Self.waitUntil { store.reconnectAttempt == 1 }

        let (attempts, delays) = recorder.snapshot()
        XCTAssertEqual(Array(attempts.prefix(4)), [1, 2, 3, 1])
        XCTAssertEqual(delays[0], 500_000_000)
        XCTAssertEqual(delays[1], 1_000_000_000)
        XCTAssertEqual(delays[2], 2_000_000_000)
        XCTAssertTrue(delays[0] < delays[1] && delays[1] < delays[2])
        XCTAssertEqual(delays[3], 500_000_000)

        store.disconnectAndWipe()
    }

    @MainActor
    func testHandshakeHTTP401MapsToUnauthorizedAndStopsRetries() async {
        // Direct HTTP handshake mapping check (expired cookie on WS upgrade).
        let mapped401 = NativeBrowserClient.mapWebSocketCloseError(
            closeCode: 0,
            reason: "",
            httpStatusCode: 401,
            underlying: URLError(.badServerResponse)
        )
        XCTAssertEqual(mapped401, .unauthorized)
        XCTAssertTrue(mapped401.isFatalClose)

        XCTAssertEqual(
            NativeBrowserClient.mapWebSocketCloseError(
                closeCode: 0,
                reason: "denied",
                httpStatusCode: 403,
                underlying: URLError(.badServerResponse)
            ),
            .forbidden("denied")
        )
        XCTAssertEqual(
            NativeBrowserClient.mapWebSocketCloseError(
                closeCode: 0,
                reason: "missing",
                httpStatusCode: 404,
                underlying: URLError(.badServerResponse)
            ),
            .notFound("missing")
        )
        XCTAssertEqual(
            NativeBrowserClient.mapWebSocketCloseError(
                closeCode: 0,
                reason: "no chromium",
                httpStatusCode: 503,
                underlying: URLError(.badServerResponse)
            ),
            .unavailable("no chromium")
        )

        // Store-level behavior: 401 wipes state, sets requiresWebLogin, fires onUnauthorized, and stops retries.
        let service = MockBrowserService()
        let store = NativeBrowserStore(
            service: service,
            reconnectDelayProvider: { _ in 5_000_000 }
        )
        var unauthorizedCallbacks = 0
        store.onUnauthorized = {
            unauthorizedCallbacks += 1
        }
        let profile = Self.makeProfile()
        let req = NativeBrowserOpenRequest(browserID: "pocket-agent1", label: "Research")

        store.connect(profile: profile, request: req, viewportSize: NativeBrowserSize(width: 390, height: 640))
        await Self.waitUntil { service.snapshotConnectCount() == 1 && service.latestSocket() != nil }

        service.latestSocket()?.simulateClose(error: .unauthorized)
        await Self.waitUntil { store.requiresWebLogin && store.connectionState == .closed }

        XCTAssertEqual(store.fatalError, .unauthorized)
        XCTAssertEqual(unauthorizedCallbacks, 1)
        XCTAssertNil(store.currentFrame)
        XCTAssertEqual(store.reconnectAttempt, 0)

        // Verify no retries occur automatically or via reconnectNow / network recovery.
        try? await Task.sleep(nanoseconds: 40_000_000)
        store.handleNetworkPathRecovered()
        store.reconnectNow()
        try? await Task.sleep(nanoseconds: 25_000_000)
        XCTAssertEqual(service.snapshotConnectCount(), 1)
    }

    @MainActor
    func testSerialFIFOOutboundQueuePreservesTypingAndDragOrder() async {
        let service = MockBrowserService()
        // Delay the first send so unstructured parallel tasks would overtake it;
        // the store's single serial FIFO outbound queue must preserve strict order.
        service.firstSendDelayNs = 25_000_000
        let store = NativeBrowserStore(service: service)
        let profile = Self.makeProfile()
        let req = NativeBrowserOpenRequest(browserID: "pocket-agent1", label: "Portal")

        store.connect(profile: profile, request: req, viewportSize: NativeBrowserSize(width: 400, height: 600))
        await Self.waitUntil { service.latestSocket() != nil }
        guard let socket = service.latestSocket() else {
            XCTFail("Missing socket")
            return
        }

        let meta = NativeBrowserScreencastMetadata(deviceWidth: 400, deviceHeight: 600)
        socket.emit(Self.sampleHello(id: "pocket-agent1", label: "Portal"))
        socket.emit(.frame(jpegData: Self.sampleJPEGData(), metadata: meta))
        await Self.waitUntil { store.connectionState == .connected && store.currentFrame != nil }

        // Fire consecutive typed characters and drag sequence synchronously on MainActor.
        store.sendInsertText("a", explicitUserAction: true)
        store.sendInsertText("b", explicitUserAction: true)
        store.sendInsertText("c", explicitUserAction: true)
        store.sendPointerDragEvent(.mousePressed, at: NativeBrowserPoint(x: 10, y: 20), viewportSize: NativeBrowserSize(width: 400, height: 600), explicitUserAction: true)
        store.sendPointerDragEvent(.mouseMoved, at: NativeBrowserPoint(x: 50, y: 60), viewportSize: NativeBrowserSize(width: 400, height: 600), explicitUserAction: true)
        store.sendPointerDragEvent(.mouseReleased, at: NativeBrowserPoint(x: 90, y: 100), viewportSize: NativeBrowserSize(width: 400, height: 600), explicitUserAction: true)

        await Self.waitUntil { socket.snapshotSentFrames().count >= 8 }
        let sent = socket.snapshotSentFrames()
        let inputFrames = sent.filter { $0.contains("\"insertText\"") || $0.contains("\"mouse\"") }
        XCTAssertEqual(inputFrames.count, 6)
        XCTAssertTrue(inputFrames[0].contains("\"text\":\"a\""))
        XCTAssertTrue(inputFrames[1].contains("\"text\":\"b\""))
        XCTAssertTrue(inputFrames[2].contains("\"text\":\"c\""))
        XCTAssertTrue(inputFrames[3].contains("\"mousePressed\""))
        XCTAssertTrue(inputFrames[4].contains("\"mouseMoved\""))
        XCTAssertTrue(inputFrames[5].contains("\"mouseReleased\""))

        store.disconnectAndWipe()
    }

    @MainActor
    func testJSDialogConfirmAcceptSendsAcceptNeverDismiss() async {
        let service = MockBrowserService()
        let store = NativeBrowserStore(service: service)
        let profile = Self.makeProfile()
        let req = NativeBrowserOpenRequest(browserID: "pocket-agent1", label: "Portal")

        store.connect(profile: profile, request: req, viewportSize: NativeBrowserSize(width: 400, height: 600))
        await Self.waitUntil { service.latestSocket() != nil }
        guard let socket = service.latestSocket() else {
            XCTFail("Missing socket")
            return
        }
        socket.emit(Self.sampleHello(id: "pocket-agent1", label: "Portal"))
        await Self.waitUntil { store.connectionState == .connected }

        // 1. Page confirm() -> OK sends strictly dialog-accept (never dialog-dismiss), and ignores redundant calls.
        socket.emit(.dialog(NativeBrowserDialogState(dialogType: .confirm, message: "Proceed with payment?")))
        await Self.waitUntil { store.activeDialog?.dialogType == .confirm }

        store.answerDialog(accept: true, explicitUserAction: true)
        // Redundant dismiss after already answered must be a strict no-op.
        store.answerDialog(accept: false, explicitUserAction: true)
        XCTAssertNil(store.activeDialog)

        await Self.waitUntil { socket.snapshotSentFrames().contains { $0.contains("dialog-accept") } }
        let afterConfirm = socket.snapshotSentFrames().filter { $0.contains("dialog-") }
        XCTAssertEqual(afterConfirm, [#"{"type":"dialog-accept"}"#])

        // 2. Page prompt() -> OK sends dialog-accept with promptText.
        socket.emit(.dialog(NativeBrowserDialogState(dialogType: .prompt, message: "Enter code", defaultPrompt: "")))
        await Self.waitUntil { store.activeDialog?.dialogType == .prompt }
        store.answerDialog(accept: true, promptText: "424242", explicitUserAction: true)

        await Self.waitUntil { socket.snapshotSentFrames().contains { $0.contains("424242") } }
        let promptFrames = socket.snapshotSentFrames().filter { $0.contains("dialog-") }
        XCTAssertEqual(promptFrames.last, #"{"promptText":"424242","type":"dialog-accept"}"#)

        // 3. Page confirm() -> Cancel sends dialog-dismiss.
        socket.emit(.dialog(NativeBrowserDialogState(dialogType: .confirm, message: "Leave page?")))
        await Self.waitUntil { store.activeDialog?.dialogType == .confirm }
        store.answerDialog(accept: false, explicitUserAction: true)

        await Self.waitUntil { socket.snapshotSentFrames().contains { $0.contains("dialog-dismiss") } }
        let dismissFrames = socket.snapshotSentFrames().filter { $0.contains("dialog-") }
        XCTAssertEqual(dismissFrames.last, #"{"type":"dialog-dismiss"}"#)

        store.disconnectAndWipe()
    }

    // MARK: - 5. Explicit Manual Interaction & Human-Help Resolution

    @MainActor
    func testManualInputAndHelpResolution() async {
        let service = MockBrowserService()
        let store = NativeBrowserStore(service: service)
        let profile = Self.makeProfile()
        let req = NativeBrowserOpenRequest(
            browserID: "pocket-agent1",
            hostID: nil,
            label: "Portal",
            initialHelpID: "help-42",
            initialHelpReason: "Complete CAPTCHA and sign in",
            initialChatID: "chat-1",
            initialChatTitle: "Assistant"
        )

        store.connect(
            profile: profile,
            request: req,
            viewportSize: NativeBrowserSize(width: 400, height: 600),
            deviceScaleFactor: 2.0,
            isMobile: true
        )
        await Self.waitUntil { service.latestSocket() != nil }
        guard let socket = service.latestSocket() else {
            XCTFail("Missing socket")
            return
        }

        let meta = NativeBrowserScreencastMetadata(deviceWidth: 400, deviceHeight: 600)
        socket.emit(Self.sampleHello(id: "pocket-agent1", label: "Portal"))
        socket.emit(.frame(jpegData: Self.sampleJPEGData(), metadata: meta))
        await Self.waitUntil { store.connectionState == .connected && store.currentFrame != nil }

        // Refuses non-explicit/automated tap and help resolution (anti-bypass invariant).
        let deniedTap = store.sendTap(
            at: NativeBrowserPoint(x: 200, y: 300),
            viewportSize: NativeBrowserSize(width: 400, height: 600),
            explicitUserAction: false
        )
        XCTAssertNil(deniedTap)
        let deniedHelp = await store.resolveHelp(helpID: "help-42", outcome: .done, explicitUserAction: false)
        XCTAssertEqual(deniedHelp, .requiresExplicitUserAction)
        XCTAssertTrue(service.snapshotResolveCalls().isEmpty)

        // Explicit user tap sends mouseMoved -> mousePressed -> mouseReleased.
        let tapped = store.sendTap(
            at: NativeBrowserPoint(x: 200, y: 300),
            viewportSize: NativeBrowserSize(width: 400, height: 600),
            explicitUserAction: true
        )
        XCTAssertEqual(tapped, NativeBrowserPoint(x: 200, y: 300))

        store.sendInsertText("123456", explicitUserAction: true)
        store.sendNavigationKey(.enter, explicitUserAction: true)
        let navigated = store.navigate(rawInput: "https://auth.example.com/mfa", explicitUserAction: true)
        XCTAssertEqual(navigated, "https://auth.example.com/mfa")
        XCTAssertNil(store.navigate(rawInput: "file:///etc/hosts", explicitUserAction: true))

        await Self.waitUntil {
            let frames = socket.snapshotSentFrames()
            return frames.contains { $0.contains("\"mousePressed\"") }
                && frames.contains { $0.contains("\"insertText\"") }
                && frames.contains { $0.contains("\"Enter\"") }
                && frames.contains { $0.contains("\"navigate\"") }
        }

        let outcome = await store.resolveHelp(helpID: "help-42", outcome: .done, explicitUserAction: true)
        XCTAssertEqual(outcome, .resolved(chatID: "chat-1"))
        XCTAssertTrue(store.pendingHelp.isEmpty)
        let calls = service.snapshotResolveCalls()
        XCTAssertEqual(calls.count, 1)
        XCTAssertEqual(calls[0].browserID, "pocket-agent1")
        XCTAssertEqual(calls[0].helpID, "help-42")
        XCTAssertEqual(calls[0].outcome, .done)
    }

    // MARK: - 6. App Lock, Background-While-Locked, Logout & Server Switch Frame-Buffer Wipe

    @MainActor
    func testAppLockFrameBufferWipe() async {
        let service = MockBrowserService()
        let store = NativeBrowserStore(service: service)
        let profile = Self.makeProfile()
        let req = NativeBrowserOpenRequest(
            browserID: "pocket-agent1",
            label: "Banking",
            initialHelpID: "help-9",
            initialHelpReason: "Sign in"
        )

        store.connect(
            profile: profile,
            request: req,
            viewportSize: NativeBrowserSize(width: 400, height: 600)
        )
        await Self.waitUntil { service.latestSocket() != nil }
        guard let socket = service.latestSocket() else {
            XCTFail("Missing socket")
            return
        }

        let meta = NativeBrowserScreencastMetadata(deviceWidth: 400, deviceHeight: 600)
        socket.emit(Self.sampleHello(id: "pocket-agent1", label: "Banking"))
        socket.emit(.frame(jpegData: Self.sampleJPEGData(tag: 0xEE), metadata: meta))
        socket.emit(.url(url: "https://secret.example.com/account", title: "Account"))
        await Self.waitUntil { store.connectionState == .connected && store.currentFrame != nil && !store.currentURL.isEmpty }

        // Engage App Lock -> frame buffer, URL, tabs, and help requests are wiped immediately.
        store.setLocked(true)
        XCTAssertNil(store.currentFrame)
        XCTAssertEqual(store.frameSequence, 0)
        XCTAssertTrue(store.currentURL.isEmpty)
        XCTAssertTrue(store.pendingHelp.isEmpty)
        XCTAssertEqual(store.connectionState, .disconnected)
        XCTAssertEqual(socket.snapshotClosedCount(), 1)

        // Late in-flight frame arriving on the old socket is strictly discarded.
        socket.emit(.frame(jpegData: Self.sampleJPEGData(tag: 0xFF), metadata: meta))
        try? await Task.sleep(nanoseconds: 25_000_000)
        XCTAssertNil(store.currentFrame)

        // While locked, connect, input, and help resolution are all refused.
        XCTAssertFalse(AppLockPolicy.allowsNativeBrowserPresentation(isLocked: true))
        XCTAssertFalse(AppLockPolicy.allowsNativeBrowserNetworkActivity(isLocked: true))
        XCTAssertFalse(AppLockPolicy.allowsNativeBrowserInput(isLocked: true))
        XCTAssertFalse(AppLockPolicy.allowsNativeBrowserHelpResolution(isLocked: true))

        store.connect(profile: profile, request: req, viewportSize: NativeBrowserSize(width: 400, height: 600))
        XCTAssertEqual(service.snapshotConnectCount(), 1)
        XCTAssertNil(store.sendTap(at: NativeBrowserPoint(x: 100, y: 100), viewportSize: NativeBrowserSize(width: 400, height: 600)))
        let helpDenied = await store.resolveHelp(helpID: "help-9", outcome: .done, explicitUserAction: true)
        XCTAssertEqual(helpDenied, .deniedWhileLocked)
    }

    @MainActor
    func testBackgroundLogoutSwitchDeleteWipe() async {
        let service = MockBrowserService()
        let store = NativeBrowserStore(service: service)
        let profile = Self.makeProfile()
        let req = NativeBrowserOpenRequest(browserID: "project-0123456789abcdef", label: "Repo")
        let meta = NativeBrowserScreencastMetadata(deviceWidth: 400, deviceHeight: 600)

        // 1. Background while unlocked pauses streaming (`visible: false`) without wiping.
        store.connect(profile: profile, request: req, viewportSize: NativeBrowserSize(width: 400, height: 600))
        await Self.waitUntil { service.snapshotConnectCount() == 1 && service.latestSocket() != nil }
        service.latestSocket()?.emit(Self.sampleHello(id: "project-0123456789abcdef", label: "Repo"))
        service.latestSocket()?.emit(.frame(jpegData: Self.sampleJPEGData(tag: 0x01), metadata: meta))
        await Self.waitUntil { store.connectionState == .connected && store.currentFrame != nil }
        store.handleSceneBackgrounded(isLocked: false)
        await Self.waitUntil {
            service.latestSocket()?.snapshotSentFrames().contains { $0.contains("\"visible\":false") } == true
        }
        XCTAssertNotNil(store.currentFrame)

        // 2. Background while locked wipes frame buffer immediately.
        store.handleSceneBackgrounded(isLocked: true)
        XCTAssertNil(store.currentFrame)
        XCTAssertEqual(store.connectionState, .disconnected)
        store.setLocked(false)

        // 3. Logout wipes frame buffer immediately.
        store.connect(profile: profile, request: req, viewportSize: NativeBrowserSize(width: 400, height: 600))
        await Self.waitUntil { service.snapshotConnectCount() == 2 && service.latestSocket() != nil }
        service.latestSocket()?.emit(Self.sampleHello(id: "project-0123456789abcdef", label: "Repo"))
        service.latestSocket()?.emit(.frame(jpegData: Self.sampleJPEGData(tag: 0x02), metadata: meta))
        await Self.waitUntil { store.connectionState == .connected && store.currentFrame != nil }
        store.setAuthenticated(false)
        XCTAssertNil(store.currentFrame)
        XCTAssertTrue(store.requiresWebLogin)
        store.setAuthenticated(true)

        // 4. Server switch & delete wipe frame buffer immediately.
        store.connect(profile: profile, request: req, viewportSize: NativeBrowserSize(width: 400, height: 600))
        await Self.waitUntil { service.snapshotConnectCount() == 3 && service.latestSocket() != nil }
        service.latestSocket()?.emit(Self.sampleHello(id: "project-0123456789abcdef", label: "Repo"))
        service.latestSocket()?.emit(.frame(jpegData: Self.sampleJPEGData(tag: 0x03), metadata: meta))
        await Self.waitUntil { store.connectionState == .connected && store.currentFrame != nil }
        store.handleServerSwitched()
        XCTAssertNil(store.currentFrame)

        store.connect(profile: profile, request: req, viewportSize: NativeBrowserSize(width: 400, height: 600))
        await Self.waitUntil { service.snapshotConnectCount() == 4 && service.latestSocket() != nil }
        service.latestSocket()?.emit(Self.sampleHello(id: "project-0123456789abcdef", label: "Repo"))
        service.latestSocket()?.emit(.frame(jpegData: Self.sampleJPEGData(tag: 0x04), metadata: meta))
        await Self.waitUntil { store.connectionState == .connected && store.currentFrame != nil }
        store.handleServerDeleted()
        XCTAssertNil(store.currentFrame)
    }

    // MARK: - 7. Chat, Inbox, Mission Control & Route Integration

    func testBrowserHashRoutes() {
        XCTAssertEqual(FastPathRouteBuilder.browserHash(browserID: "pocket-agent1"), "#/browser/pocket-agent1")
        XCTAssertEqual(
            FastPathRouteBuilder.browserHash(browserID: "project-0123456789abcdef", hostID: "homesrv"),
            "#/h/homesrv/browser/project-0123456789abcdef"
        )
        XCTAssertEqual(FastPathRouteBuilder.classifyWebHandoffReason(for: "#/browser/pocket-agent1"), .fullWebView)
    }

    @MainActor
    func testChatStoreBrowserHelpIntegration() {
        let store = NativeChatStore(
            service: NativeChatClient(cookieProvider: StubCookieProvider(cookie: "sid=1"))
        )
        store.applyEvent(
            .browserHelpRequest(id: "help-101", browserID: "pocket-main", reason: "Please complete 2FA"),
            source: .observer
        )
        XCTAssertEqual(store.pendingBrowserHelps.count, 1)
        XCTAssertEqual(store.pendingBrowserHelps[0].browserID, "pocket-main")
        XCTAssertEqual(store.pendingBrowserHelps[0].reason, "Please complete 2FA")
        XCTAssertTrue(store.timeline.contains {
            if case .browserHelp(let item) = $0 { return item.id == "help-101" && !item.isResolved }
            return false
        })

        store.markBrowserHelpResolvedLocally(helpID: "help-101", outcome: .done)
        XCTAssertTrue(store.pendingBrowserHelps.isEmpty)
        XCTAssertTrue(store.timeline.contains {
            if case .browserHelp(let item) = $0 { return item.id == "help-101" && item.resolvedOutcome == "done" }
            return false
        })
    }

    func testMissionControlCardBrowserHelpOpenRequest() {
        let card = MissionControlCard(
            kind: .pocketAgent,
            itemID: "chat-77",
            hostID: "homesrv",
            hostLabel: "Home",
            title: "Booking Agent",
            agentDisplayName: "Travel",
            awaitingApproval: true,
            pendingApprovalsCount: 1,
            pendingApprovalID: nil,
            pendingBrowserHelpID: "help-77",
            pendingBrowserID: "pocket-travel",
            pendingBrowserHelpReason: "Solve login challenge"
        )
        XCTAssertEqual(card.column, .needsYou)
        let req = card.browserHelpOpenRequest
        XCTAssertEqual(req?.browserID, "pocket-travel")
        XCTAssertEqual(req?.initialHelpID, "help-77")
        XCTAssertEqual(req?.fullWebHashRoute, "#/h/homesrv/browser/pocket-travel")
    }
}
