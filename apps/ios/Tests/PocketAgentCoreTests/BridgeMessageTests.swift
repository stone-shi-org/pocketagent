import XCTest
@testable import PocketAgentCore

final class BridgeMessageTests: XCTestCase {
    private var originGuard: OriginGuard!
    private var mainFrame: BridgeFrameContext!

    override func setUpWithError() throws {
        originGuard = try XCTUnwrap(OriginGuard(allowedURLString: "https://hub.example.com"))
        mainFrame = BridgeFrameContext(
            securityOriginScheme: "https",
            securityOriginHost: "hub.example.com",
            securityOriginPort: 0,
            isMainFrame: true,
            frameURL: URL(string: "https://hub.example.com/#/agents")
        )
    }

    func testDecodesAllValidMessagesFromAuthorizedMainFrame() throws {
        XCTAssertEqual(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: #"{"type":"setAudioActive","active":true}"#,
                frame: mainFrame,
                originGuard: originGuard
            ),
            .setAudioActive(true)
        )
        XCTAssertEqual(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: #"{"type":"setTerminalFocused","focused":false}"#,
                frame: mainFrame,
                originGuard: originGuard
            ),
            .setTerminalFocused(false)
        )
        XCTAssertEqual(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: #"{"type":"openServerSwitcher"}"#,
                frame: mainFrame,
                originGuard: originGuard
            ),
            .openServerSwitcher
        )
        XCTAssertEqual(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: ##"{"type":"openWindow","hashOrUrl":"#/breakout/ink/v1/Daily.ink.md"}"##,
                frame: mainFrame,
                originGuard: originGuard
            ),
            .openWindow(hashOrUrl: "#/breakout/ink/v1/Daily.ink.md")
        )
        XCTAssertEqual(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: #"{"type":"openWindow","hashOrUrl":"https://hub.example.com/code/"}"#,
                frame: mainFrame,
                originGuard: originGuard
            ),
            .openWindow(hashOrUrl: "https://hub.example.com/code/")
        )
        XCTAssertEqual(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: #"{"type":"notify","title":"Approval needed","body":"Run tests","url":"/#/s/abc","tag":"approval-abc","kind":"approval"}"#,
                frame: mainFrame,
                originGuard: originGuard
            ),
            .notify(NativeNotificationPayload(
                title: "Approval needed",
                body: "Run tests",
                url: "/#/s/abc",
                tag: "approval-abc",
                kind: .approval
            ))
        )
        XCTAssertEqual(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: #"{"type":"notify","title":"Done","url":"/#/s/abc"}"#,
                frame: mainFrame,
                originGuard: originGuard
            ),
            .notify(NativeNotificationPayload(
                title: "Done",
                body: "",
                url: "/#/s/abc",
                tag: nil,
                kind: .info
            ))
        )
        XCTAssertEqual(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: #"{"type":"openNativeInkSheet","requestId":"ink_1"}"#,
                frame: mainFrame,
                originGuard: originGuard
            ),
            .openNativeInkSheet(NativeInkRequest(requestId: "ink_1"))
        )
        XCTAssertEqual(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: #"{"type":"openNativeInkSheet","requestId":"ink_2","title":"  Planner ","includeVectorStrokes":false,"scale":5.0,"background":"transparent","canvasWidthPt":612,"canvasHeightPt":792,"drawingPolicy":"pencilOnly"}"#,
                frame: mainFrame,
                originGuard: originGuard
            ),
            .openNativeInkSheet(NativeInkRequest(
                requestId: "ink_2",
                title: "Planner",
                includeVectorStrokes: false,
                scale: 3.0,
                background: .transparent,
                canvasWidthPt: 612,
                canvasHeightPt: 792,
                drawingPolicy: .pencilOnly
            ))
        )
        XCTAssertEqual(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: #"{"type":"openDocumentScanner","requestId":"scan_1","outputFormat":"pdf","maxPages":8}"#,
                frame: mainFrame,
                originGuard: originGuard
            ),
            .openDocumentScanner(DocumentScanRequest(
                requestId: "scan_1",
                outputFormat: .pdf,
                maxPages: 8
            ))
        )
        XCTAssertEqual(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: #"{"type":"openDocumentScanner","requestId":"scan_2","outputFormat":"jpeg"}"#,
                frame: mainFrame,
                originGuard: originGuard
            ),
            .openDocumentScanner(DocumentScanRequest(
                requestId: "scan_2",
                outputFormat: .jpeg,
                maxPages: DocumentScanLimits.defaultMaxPages
            ))
        )
        XCTAssertEqual(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: #"{"type":"openDocumentScanner","requestId":"scan_3"}"#,
                frame: mainFrame,
                originGuard: originGuard
            ),
            .openDocumentScanner(DocumentScanRequest(
                requestId: "scan_3",
                outputFormat: .pdf,
                maxPages: DocumentScanLimits.defaultMaxPages
            ))
        )
        XCTAssertEqual(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: ##"{"type":"syncSpotlightItems","serverId":"srv-01","items":[{"id":"note-1","kind":"note","title":"  Architecture Plan ","route":"#/notes/v1/Architecture.md"},{"id":"proj-1","kind":"project","title":"PocketAgent","route":"#/new/%2Fsrc%2Fpa"},{"id":"ws-1","kind":"workspace","title":"Knowledge Studio","route":"#/notes/v1"},{"id":"srv-1","kind":"server","title":"Home Hub","route":"#/"}]}"##,
                frame: mainFrame,
                originGuard: originGuard
            ),
            .syncSpotlightItems(SpotlightSyncRequest(
                serverId: "srv-01",
                items: [
                    SpotlightItem(id: "note-1", kind: .note, title: "Architecture Plan", route: "#/notes/v1/Architecture.md"),
                    SpotlightItem(id: "proj-1", kind: .project, title: "PocketAgent", route: "#/new/%2Fsrc%2Fpa"),
                    SpotlightItem(id: "ws-1", kind: .workspace, title: "Knowledge Studio", route: "#/notes/v1"),
                    SpotlightItem(id: "srv-1", kind: .server, title: "Home Hub", route: "#/"),
                ]
            ))
        )
    }

    func testRejectsUnauthorizedOriginAndSubframes() {
        let payload = #"{"type":"openServerSwitcher"}"#

        // Missing guard
        XCTAssertThrowsError(
            try BridgeMessageDecoder.decodeAndAuthorize(jsonString: payload, frame: mainFrame, originGuard: nil)
        ) { error in
            XCTAssertEqual(error as? BridgeMessageError, .missingOriginGuard)
        }

        // Subframe even on exact same origin
        let subframe = BridgeFrameContext(
            securityOriginScheme: "https",
            securityOriginHost: "hub.example.com",
            securityOriginPort: 443,
            isMainFrame: false,
            frameURL: URL(string: "https://hub.example.com/api/docs/preview")
        )
        XCTAssertThrowsError(
            try BridgeMessageDecoder.decodeAndAuthorize(jsonString: payload, frame: subframe, originGuard: originGuard)
        ) { error in
            XCTAssertEqual(error as? BridgeMessageError, .subframeRejected)
        }

        // Cross-origin host, subdomain spoof, scheme downgrade, port mismatch, opaque frameURL
        let hostileFrames: [BridgeFrameContext] = [
            BridgeFrameContext(securityOriginScheme: "https", securityOriginHost: "evil.example.com", securityOriginPort: 0, isMainFrame: true, frameURL: URL(string: "https://evil.example.com/")),
            BridgeFrameContext(securityOriginScheme: "https", securityOriginHost: "evil.hub.example.com", securityOriginPort: 0, isMainFrame: true, frameURL: URL(string: "https://evil.hub.example.com/")),
            BridgeFrameContext(securityOriginScheme: "http", securityOriginHost: "hub.example.com", securityOriginPort: 80, isMainFrame: true, frameURL: URL(string: "http://hub.example.com/")),
            BridgeFrameContext(securityOriginScheme: "https", securityOriginHost: "hub.example.com", securityOriginPort: 8443, isMainFrame: true, frameURL: URL(string: "https://hub.example.com:8443/")),
            BridgeFrameContext(securityOriginScheme: "https", securityOriginHost: "hub.example.com", securityOriginPort: 0, isMainFrame: true, frameURL: URL(string: "about:blank")),
            BridgeFrameContext(securityOriginScheme: "https", securityOriginHost: "hub.example.com", securityOriginPort: 0, isMainFrame: true, frameURL: nil),
            BridgeFrameContext(securityOriginScheme: "https", securityOriginHost: "hub.example.com", securityOriginPort: -1, isMainFrame: true, frameURL: URL(string: "https://hub.example.com/")),
        ]
        for frame in hostileFrames {
            XCTAssertThrowsError(
                try BridgeMessageDecoder.decodeAndAuthorize(jsonString: payload, frame: frame, originGuard: originGuard)
            ) { error in
                XCTAssertEqual(error as? BridgeMessageError, .unauthorizedOrigin)
            }
        }
    }

    func testRejectsMalformedOrWronglyTypedPayloads() {
        let cases: [(String, BridgeMessageError)] = [
            ("not json", .invalidJSON),
            ("[]", .invalidJSON),
            ("123", .invalidJSON),
            ("{}", .invalidField("type")),
            (#"{"type":42}"#, .invalidField("type")),
            (#"{"type":"execShell","cmd":"id"}"#, .unknownMessageType("execShell")),
            (#"{"type":"setAudioActive"}"#, .invalidField("active")),
            (#"{"type":"setAudioActive","active":"true"}"#, .invalidField("active")),
            (#"{"type":"setAudioActive","active":1}"#, .invalidField("active")),
            (#"{"type":"setTerminalFocused","focused":0}"#, .invalidField("focused")),
            (#"{"type":"openWindow","hashOrUrl":"   "}"#, .invalidField("hashOrUrl")),
            (#"{"type":"notify","title":"  ","url":"/#/s/1"}"#, .invalidField("title")),
            (#"{"type":"notify","title":"Hi","url":""}"#, .invalidField("url")),
            (#"{"type":"notify","title":"Hi","url":"/#/s/1","kind":"evil"}"#, .invalidField("kind")),
            (#"{"type":"openNativeInkSheet"}"#, .invalidField("requestId")),
            (#"{"type":"openNativeInkSheet","requestId":"bad id"}"#, .invalidField("requestId")),
            (#"{"type":"openNativeInkSheet","requestId":"ink_1","title":"a\nb"}"#, .invalidField("title")),
            (#"{"type":"openNativeInkSheet","requestId":"ink_1","scale":0}"#, .invalidField("scale")),
            (#"{"type":"openNativeInkSheet","requestId":"ink_1","background":"neon"}"#, .invalidField("background")),
            (#"{"type":"openNativeInkSheet","requestId":"ink_1","drawingPolicy":"magic"}"#, .invalidField("drawingPolicy")),
            (#"{"type":"openNativeInkSheet","requestId":"ink_1","canvasWidthPt":0}"#, .invalidField("canvasWidthPt")),
            (#"{"type":"openNativeInkSheet","requestId":"ink_1","canvasHeightPt":99999}"#, .invalidField("canvasHeightPt")),
        ]
        for (raw, expected) in cases {
            XCTAssertThrowsError(
                try BridgeMessageDecoder.decode(jsonString: raw, originGuard: originGuard),
                "Expected \(expected) for \(raw)"
            ) { error in
                XCTAssertEqual(error as? BridgeMessageError, expected, "Mismatch for \(raw)")
            }
        }

        // Oversized payload rejected.
        let huge = Data(repeating: UInt8(ascii: " "), count: BridgeMessageDecoder.maxPayloadBytes + 1)
        XCTAssertThrowsError(try BridgeMessageDecoder.decode(huge, originGuard: originGuard)) { error in
            XCTAssertEqual(error as? BridgeMessageError, .payloadTooLarge)
        }
    }

    func testRejectsUnsafeAndCrossOriginURLsInsideMessages() {
        let badNotifyCrossOrigin = #"{"type":"notify","title":"Hi","url":"https://evil.example.com/phish"}"#
        XCTAssertThrowsError(
            try BridgeMessageDecoder.decodeAndAuthorize(jsonString: badNotifyCrossOrigin, frame: mainFrame, originGuard: originGuard)
        ) { error in
            XCTAssertEqual(error as? BridgeMessageError, .unauthorizedOrigin)
        }

        let badWindowCrossOrigin = ##"{"type":"openWindow","hashOrUrl":"http://hub.example.com/#/agents"}"##
        XCTAssertThrowsError(
            try BridgeMessageDecoder.decodeAndAuthorize(jsonString: badWindowCrossOrigin, frame: mainFrame, originGuard: originGuard)
        ) { error in
            XCTAssertEqual(error as? BridgeMessageError, .unauthorizedOrigin)
        }

        let unsafeURLs = [
            "javascript:alert(1)",
            "data:text/html,<script>",
            "file:///etc/passwd",
            "//evil.example.com/",
            "/\\evil.example.com",
            "relative-without-slash",
        ]
        for unsafe in unsafeURLs {
            let msg = #"{"type":"openWindow","hashOrUrl":""# + unsafe.replacingOccurrences(of: "\\", with: "\\\\") + #""}"#
            XCTAssertThrowsError(
                try BridgeMessageDecoder.decodeAndAuthorize(jsonString: msg, frame: mainFrame, originGuard: originGuard),
                "Expected unsafeURL for \(unsafe)"
            ) { error in
                XCTAssertEqual(error as? BridgeMessageError, .unsafeURL(unsafe))
            }
        }
    }

    func testBridgeJSONEscapesScriptTerminatorsAndLineSeparators() throws {
        let config = BridgeBootstrapConfig(
            platform: .ipados,
            appVersion: "0.1.0</script>\u{2028}",
            allowedOrigin: "https://hub.example.com",
            capabilities: BridgeCapabilities(multiWindow: true)
        )
        let wrapped = try XCTUnwrap(BridgeJSON.wrapBridgeScript(source: "/* body */", config: config))
        XCTAssertFalse(wrapped.contains("</script>"))
        XCTAssertTrue(wrapped.contains("\\u003c"))
        XCTAssertTrue(wrapped.contains("\\u2028"))
        XCTAssertEqual(NotificationIdentifiers.approvalCategory, "APPROVAL_CATEGORY")
    }

    func testDispatchEventScriptChecksWindowLocationOriginAndEscapesPayload() throws {
        let originWithDefaultPort = try XCTUnwrap(Origin(urlString: "https://hub.example.com:443"))
        let navScript = try XCTUnwrap(BridgeJSON.makeDispatchEventScript(
            name: "pocketagent:navigate",
            payload: NativeNavigateEventPayload(route: "#/s/abc</script>"),
            allowedOrigin: originWithDefaultPort
        ))
        // Uses canonical serialized origin (no redundant :443) matching `window.location.origin`.
        XCTAssertTrue(navScript.contains(#"window.location.origin !== "https:\/\/hub.example.com""#)
            || navScript.contains(#"window.location.origin !== "https://hub.example.com""#))
        XCTAssertFalse(navScript.contains(":443"))
        XCTAssertTrue(navScript.contains("window !== window.top"))
        XCTAssertTrue(navScript.contains("!window.__pocketAgentNative"))
        XCTAssertTrue(navScript.contains(#"new CustomEvent("pocketagent:navigate""#))
        XCTAssertFalse(navScript.contains("</script>"))
        XCTAssertTrue(navScript.contains("\\u003c"))

        // Custom port is preserved in the in-page origin guard.
        let customOrigin = try XCTUnwrap(Origin(urlString: "http://172.20.0.34:18787"))
        let keyScript = try XCTUnwrap(BridgeJSON.makeDispatchEventScript(
            name: "pocketagent:native-key",
            payload: NativeKeyEventPayload(key: "c", code: "KeyC", ctrlKey: true),
            allowedOrigin: customOrigin
        ))
        XCTAssertTrue(keyScript.contains("172.20.0.34:18787"))
        XCTAssertTrue(keyScript.contains(#"new CustomEvent("pocketagent:native-key""#))
    }

    func testOpenDocumentScannerValidationAndPageCaps() throws {
        let invalidCases: [(String, BridgeMessageError)] = [
            (#"{"type":"openDocumentScanner"}"#, .invalidField("requestId")),
            (#"{"type":"openDocumentScanner","requestId":""}"#, .invalidField("requestId")),
            (#"{"type":"openDocumentScanner","requestId":"bad id"}"#, .invalidField("requestId")),
            (#"{"type":"openDocumentScanner","requestId":"scan_1","outputFormat":"png"}"#, .invalidField("outputFormat")),
            (#"{"type":"openDocumentScanner","requestId":"scan_1","outputFormat":"pdf","maxPages":0}"#, .invalidField("maxPages")),
            (#"{"type":"openDocumentScanner","requestId":"scan_1","outputFormat":"pdf","maxPages":-3}"#, .invalidField("maxPages")),
            (#"{"type":"openDocumentScanner","requestId":"scan_1","outputFormat":"pdf","maxPages":21}"#, .invalidField("maxPages")),
            (#"{"type":"openDocumentScanner","requestId":"scan_1","outputFormat":"pdf","maxPages":2.5}"#, .invalidField("maxPages")),
            (#"{"type":"openDocumentScanner","requestId":"scan_1","outputFormat":"pdf","secret":"nope"}"#, .disallowedField("secret")),
            (#"{"type":"openDocumentScanner","requestId":"scan_1","outputFormat":"pdf","body":"nope"}"#, .disallowedField("body")),
        ]
        for (raw, expected) in invalidCases {
            XCTAssertThrowsError(
                try BridgeMessageDecoder.decodeAndAuthorize(jsonString: raw, frame: mainFrame, originGuard: originGuard),
                "Expected \(expected) for \(raw)"
            ) { error in
                XCTAssertEqual(error as? BridgeMessageError, expected, "Mismatch for \(raw)")
            }
        }

        // Exact boundary maxPages == 1 and maxPages == DocumentScanLimits.maxPages succeed.
        XCTAssertEqual(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: #"{"type":"openDocumentScanner","requestId":"scan_min","outputFormat":"jpeg","maxPages":1}"#,
                frame: mainFrame,
                originGuard: originGuard
            ),
            .openDocumentScanner(DocumentScanRequest(requestId: "scan_min", outputFormat: .jpeg, maxPages: 1))
        )
        XCTAssertEqual(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: #"{"type":"openDocumentScanner","requestId":"scan_max","outputFormat":"pdf","maxPages":20}"#,
                frame: mainFrame,
                originGuard: originGuard
            ),
            .openDocumentScanner(DocumentScanRequest(requestId: "scan_max", outputFormat: .pdf, maxPages: 20))
        )

        // Subframe & off-origin calls are rejected.
        let subframe = BridgeFrameContext(
            securityOriginScheme: "https",
            securityOriginHost: "hub.example.com",
            securityOriginPort: 443,
            isMainFrame: false,
            frameURL: URL(string: "https://hub.example.com/")
        )
        XCTAssertThrowsError(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: #"{"type":"openDocumentScanner","requestId":"scan_sub","outputFormat":"pdf"}"#,
                frame: subframe,
                originGuard: originGuard
            )
        ) { error in
            XCTAssertEqual(error as? BridgeMessageError, .subframeRejected)
        }

        // Scan result event script checks origin guard and round-trips PDF/JPEG payloads.
        let pdfPayload = DocumentScanResultPayload.donePDF(
            requestId: "scan_1",
            pdfBase64: "JVBERi0xLjQ=",
            byteLength: 8,
            pageCount: 2,
            scannedPageCount: 2,
            truncated: false,
            createdAt: "2026-12-25T00:00:00.000Z"
        )
        let origin = try XCTUnwrap(Origin(urlString: "https://hub.example.com"))
        let script = try XCTUnwrap(BridgeJSON.makeDispatchEventScript(
            name: "pocketagent:native-scan-result",
            payload: pdfPayload,
            allowedOrigin: origin
        ))
        XCTAssertTrue(script.contains(#"new CustomEvent("pocketagent:native-scan-result""#))
        XCTAssertTrue(script.contains("window.location.origin"))

        let bounded = try XCTUnwrap(DocumentScanRequestValidator.boundedPixelSize(widthPx: 4096, heightPx: 2048))
        XCTAssertEqual(bounded.widthPx, 2048)
        XCTAssertEqual(bounded.heightPx, 1024)
        XCTAssertNil(DocumentScanRequestValidator.boundedPixelSize(widthPx: 0, heightPx: 100))
    }

    func testSyncSpotlightItemsValidationCapsAndBodySecretRejection() throws {
        // Rejects body / secret / transcript / prompt / terminalOutput fields at item and envelope levels.
        let forbiddenFieldCases: [(String, String)] = [
            (##"{"type":"syncSpotlightItems","serverId":"s1","items":[{"id":"n1","kind":"note","title":"Plan","route":"#/notes/v1/Plan.md","body":"private note text"}]}"##, "body"),
            (##"{"type":"syncSpotlightItems","serverId":"s1","items":[{"id":"n1","kind":"note","title":"Plan","route":"#/notes/v1/Plan.md","content":"markdown body"}]}"##, "content"),
            (##"{"type":"syncSpotlightItems","serverId":"s1","items":[{"id":"n1","kind":"note","title":"Plan","route":"#/notes/v1/Plan.md","transcript":"chat log"}]}"##, "transcript"),
            (##"{"type":"syncSpotlightItems","serverId":"s1","items":[{"id":"n1","kind":"note","title":"Plan","route":"#/notes/v1/Plan.md","prompt":"user prompt"}]}"##, "prompt"),
            (##"{"type":"syncSpotlightItems","serverId":"s1","items":[{"id":"n1","kind":"note","title":"Plan","route":"#/notes/v1/Plan.md","secret":"top-secret"}]}"##, "secret"),
            (##"{"type":"syncSpotlightItems","serverId":"s1","items":[{"id":"n1","kind":"note","title":"Plan","route":"#/notes/v1/Plan.md","token":"pah_1234567890abcdef"}]}"##, "token"),
            (##"{"type":"syncSpotlightItems","serverId":"s1","items":[{"id":"n1","kind":"note","title":"Plan","route":"#/notes/v1/Plan.md","terminalOutput":"$ ls"}]}"##, "terminalOutput"),
            (##"{"type":"syncSpotlightItems","serverId":"s1","secret":"leak","items":[]}"##, "secret"),
        ]
        for (raw, field) in forbiddenFieldCases {
            XCTAssertThrowsError(
                try BridgeMessageDecoder.decodeAndAuthorize(jsonString: raw, frame: mainFrame, originGuard: originGuard),
                "Expected disallowedField(\(field)) for \(raw)"
            ) { error in
                XCTAssertEqual(error as? BridgeMessageError, .disallowedField(field))
            }
        }

        // Rejects invalid envelope serverId and non-dictionary items.
        let envelopeInvalidCases: [(String, BridgeMessageError)] = [
            (#"{"type":"syncSpotlightItems","serverId":"","items":[]}"#, .invalidField("serverId")),
            (#"{"type":"syncSpotlightItems","serverId":"../evil","items":[]}"#, .invalidField("serverId")),
            (#"{"type":"syncSpotlightItems","serverId":"s1","items":["not-an-object"]}"#, .invalidField("items")),
        ]
        for (raw, expected) in envelopeInvalidCases {
            XCTAssertThrowsError(
                try BridgeMessageDecoder.decodeAndAuthorize(jsonString: raw, frame: mainFrame, originGuard: originGuard),
                "Expected \(expected) for \(raw)"
            ) { error in
                XCTAssertEqual(error as? BridgeMessageError, expected, "Mismatch for \(raw)")
            }
        }

        // Direct title normalization still rejects multi-line and secret-like titles.
        for badTitle in [
            "Line 1\nLine 2",
            "pah_0123456789abcdef",
            "Bearer my-secret-token",
            "Bearer auth design",
            "-----BEGIN PRIVATE KEY-----",
        ] {
            XCTAssertThrowsError(try SpotlightRequestValidator.normalizeTitle(badTitle)) { error in
                XCTAssertEqual(error as? BridgeMessageError, .invalidField("title"))
            }
        }

        // Finding 1: Invalid / oversized / secret-like individual items are skipped without
        // throwing away valid sibling items in the same batch (e.g. a ~55-char CJK note path
        // percent-encoded past 512 chars, or a note titled "Bearer auth design").
        let longCjkEncodedPath = String(repeating: "%E4%B8%AD", count: 58) // 522 chars
        let longCjkRoute = "#/notes/v1/\(longCjkEncodedPath).md"
        XCTAssertGreaterThan(longCjkRoute.count, SpotlightLimits.maxRouteLength)

        let mixedPayload = """
        {
          "type": "syncSpotlightItems",
          "serverId": "srv-mixed",
          "items": [
            {"id":"note:11111111111111111111111111111111","kind":"note","title":"Valid First","route":"#/notes/v1/First.md"},
            {"id":"note:22222222222222222222222222222222","kind":"note","title":"Long CJK Note","route":"\(longCjkRoute)"},
            {"id":"note:33333333333333333333333333333333","kind":"note","title":"Bearer auth design","route":"#/notes/v1/Bearer.md"},
            {"id":"note:44444444444444444444444444444444","kind":"note","title":"Bearer my-secret-token","route":"#/notes/v1/Token.md"},
            {"id":"note:55555555555555555555555555555555","kind":"note","title":"pah_0123456789abcdef","route":"#/notes/v1/Cred.md"},
            {"id":"note:66666666666666666666666666666666","kind":"note","title":"-----BEGIN PRIVATE KEY-----","route":"#/notes/v1/Pem.md"},
            {"id":"note:77777777777777777777777777777777","kind":"note","title":"Line 1\\nLine 2","route":"#/notes/v1/Multi.md"},
            {"id":"note:88888888888888888888888888888888","kind":"transcript","title":"Chat","route":"#/c/1"},
            {"id":"../bad","kind":"note","title":"Bad ID","route":"#/notes/v1/Bad.md"},
            {"id":"note:99999999999999999999999999999999","kind":"note","title":"External","route":"https://evil.example.com/#/notes/v1"},
            {"id":"note:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","kind":"note","title":"JS","route":"javascript:alert(1)"},
            {"id":"note:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","kind":"note","title":"Query Secret","route":"#/notes/v1?token=abc"},
            {"id":"project:cccccccccccccccccccccccccccccccc","kind":"project","title":"PocketAgent","route":"#/new/%2Fsrc%2Fpa"}
          ]
        }
        """
        let mixedDecoded = try BridgeMessageDecoder.decodeAndAuthorize(
            jsonString: mixedPayload,
            frame: mainFrame,
            originGuard: originGuard
        )
        XCTAssertEqual(
            mixedDecoded,
            .syncSpotlightItems(SpotlightSyncRequest(
                serverId: "srv-mixed",
                items: [
                    SpotlightItem(
                        id: "note:11111111111111111111111111111111",
                        kind: .note,
                        title: "Valid First",
                        route: "#/notes/v1/First.md"
                    ),
                    SpotlightItem(
                        id: "project:cccccccccccccccccccccccccccccccc",
                        kind: .project,
                        title: "PocketAgent",
                        route: "#/new/%2Fsrc%2Fpa"
                    ),
                ]
            ))
        )

        // Resync event script checks window.location.origin and main-frame guard.
        let resyncOrigin = try XCTUnwrap(Origin(urlString: "https://hub.example.com"))
        let resyncScript = try XCTUnwrap(BridgeJSON.makeDispatchEventScript(
            name: "pocketagent:native-spotlight-resync",
            payload: SpotlightResyncEventPayload(reason: .enabled),
            allowedOrigin: resyncOrigin
        ))
        XCTAssertTrue(resyncScript.contains(#"new CustomEvent("pocketagent:native-spotlight-resync""#))
        XCTAssertTrue(resyncScript.contains("window.location.origin"))
        XCTAssertTrue(resyncScript.contains("window !== window.top"))

        // Enforces max item cap (100 allowed, 101 rejected) and 64 KB payload byte cap.
        let longValidRoute = "#/notes/v1/" + String(repeating: "a", count: 492) + ".md"
        XCTAssertLessThanOrEqual(longValidRoute.utf8.count, SpotlightLimits.maxRouteLength)
        let longValidTitlePrefix = String(repeating: "T", count: 95)
        let oversizedBatchItems = (0..<SpotlightLimits.maxItemsPerSync).map { idx in
            let idHex = String(format: "%032x", idx)
            return ##"{"id":"note:\##(idHex)","kind":"note","title":"\##(longValidTitlePrefix) \##(idx)","route":"\##(longValidRoute)?i=\##(idx)"}"##
        }.joined(separator: ",")
        let oversizedBatchJSON = #"{"type":"syncSpotlightItems","serverId":"srv-bytes","items":["# + oversizedBatchItems + "]}"
        // Over 64 KB fails BridgeMessageDecoder.maxPayloadBytes, so web trims to fit <= 64 KB.
        XCTAssertGreaterThan(oversizedBatchJSON.utf8.count, BridgeMessageDecoder.maxPayloadBytes)
        XCTAssertThrowsError(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: oversizedBatchJSON,
                frame: mainFrame,
                originGuard: originGuard
            )
        ) { error in
            XCTAssertEqual(error as? BridgeMessageError, .payloadTooLarge)
        }
        func makeSyncJSON(count: Int) -> String {
            let items = (0..<count).map { idx in
                ##"{"id":"n\##(idx)","kind":"note","title":"Note \##(idx)","route":"#/notes/v1/n\##(idx).md"}"##
            }.joined(separator: ",")
            return #"{"type":"syncSpotlightItems","serverId":"srv-cap","items":["# + items + "]}"
        }

        let maxDecoded = try BridgeMessageDecoder.decodeAndAuthorize(
            jsonString: makeSyncJSON(count: SpotlightLimits.maxItemsPerSync),
            frame: mainFrame,
            originGuard: originGuard
        )
        if case .syncSpotlightItems(let req) = maxDecoded {
            XCTAssertEqual(req.items.count, SpotlightLimits.maxItemsPerSync)
        } else {
            XCTFail("Expected syncSpotlightItems")
        }

        XCTAssertThrowsError(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: makeSyncJSON(count: SpotlightLimits.maxItemsPerSync + 1),
                frame: mainFrame,
                originGuard: originGuard
            )
        ) { error in
            XCTAssertEqual(error as? BridgeMessageError, .invalidField("items"))
        }

        // Verifies per-server domainIdentifier format.
        XCTAssertEqual(
            SpotlightDomain.identifier(forServerID: "srv-123"),
            "com.shifamily.pocketagent.server.srv-123"
        )
    }

    func testSyncSpotlightItemsHandlesSurrogatePairsAndSkipsOverlongEmojiTitles() throws {
        let prefix119 = String(repeating: "a", count: 119)
        let prefix120 = String(repeating: "a", count: 120)

        // Valid JSON surrogate pairs at the 120-character boundary (emoji U+1F600 and CJK Ext B U+20000)
        // decode cleanly, while an over-long emoji title (>120 chars) is skipped without failing siblings.
        let validAndOverlongJSON = """
        {
          "type": "syncSpotlightItems",
          "serverId": "srv-unicode",
          "items": [
            {"id":"note:11111111111111111111111111111111","kind":"note","title":"\(prefix119)\\ud83d\\ude00","route":"#/notes/v1/Emoji.md"},
            {"id":"note:22222222222222222222222222222222","kind":"note","title":"\(prefix119)\\ud840\\udc00","route":"#/notes/v1/CjkExtB.md"},
            {"id":"note:33333333333333333333333333333333","kind":"note","title":"\(prefix120)\\ud83d\\ude00","route":"#/notes/v1/TooLongEmoji.md"},
            {"id":"note:44444444444444444444444444444444","kind":"note","title":"\(prefix119)\\ud83d\\ude00 notes","route":"#/notes/v1/TooLongNotes.md"},
            {"id":"project:55555555555555555555555555555555","kind":"project","title":"PocketAgent","route":"#/new/%2Fsrc%2Fpa"}
          ]
        }
        """
        let decoded = try BridgeMessageDecoder.decodeAndAuthorize(
            jsonString: validAndOverlongJSON,
            frame: mainFrame,
            originGuard: originGuard
        )
        XCTAssertEqual(
            decoded,
            .syncSpotlightItems(SpotlightSyncRequest(
                serverId: "srv-unicode",
                items: [
                    SpotlightItem(
                        id: "note:11111111111111111111111111111111",
                        kind: .note,
                        title: prefix119 + "😀",
                        route: "#/notes/v1/Emoji.md"
                    ),
                    SpotlightItem(
                        id: "note:22222222222222222222222222222222",
                        kind: .note,
                        title: prefix119 + "\u{20000}",
                        route: "#/notes/v1/CjkExtB.md"
                    ),
                    SpotlightItem(
                        id: "project:55555555555555555555555555555555",
                        kind: .project,
                        title: "PocketAgent",
                        route: "#/new/%2Fsrc%2Fpa"
                    ),
                ]
            ))
        )

        // Confirm unpaired lone surrogate JSON is rejected at JSON decode time (proving JS must never split surrogate pairs).
        let loneSurrogateJSON = """
        {
          "type": "syncSpotlightItems",
          "serverId": "srv-unicode",
          "items": [
            {"id":"note:11111111111111111111111111111111","kind":"note","title":"\(prefix119)\\ud83d","route":"#/notes/v1/Broken.md"}
          ]
        }
        """
        XCTAssertThrowsError(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: loneSurrogateJSON,
                frame: mainFrame,
                originGuard: originGuard
            )
        ) { error in
            XCTAssertEqual(error as? BridgeMessageError, .invalidJSON)
        }
    }

    func testHapticClosedEnumValidationAndAppLockDenial() throws {
        // Every allowed closed-enum haptic style decodes cleanly on an authorized main frame.
        for style in NativeHapticStyle.allCases {
            let json = #"{"type":"haptic","style":""# + style.rawValue + #""}"#
            XCTAssertEqual(
                try BridgeMessageDecoder.decodeAndAuthorize(
                    jsonString: json,
                    frame: mainFrame,
                    originGuard: originGuard
                ),
                .haptic(style),
                "Expected valid decode for style \(style.rawValue)"
            )
            // Allowed while unlocked, strictly denied while App Lock is active.
            XCTAssertEqual(AppLockPolicy.evaluate(bridgeMessage: .haptic(style), isLocked: false), .allow)
            XCTAssertEqual(AppLockPolicy.evaluate(bridgeMessage: .haptic(style), isLocked: true), .deny)
            XCTAssertFalse(AppLockPolicy.allows(bridgeMessage: .haptic(style), isLocked: true))
        }

        // Rejects unknown enum values, wrong types, missing field, and extra fields.
        let invalidCases: [(String, BridgeMessageError)] = [
            (#"{"type":"haptic"}"#, .invalidField("style")),
            (#"{"type":"haptic","style":""}"#, .invalidField("style")),
            (#"{"type":"haptic","style":"strong"}"#, .invalidField("style")),
            (#"{"type":"haptic","style":"LIGHT"}"#, .invalidField("style")),
            (#"{"type":"haptic","style":1}"#, .invalidField("style")),
            (#"{"type":"haptic","style":null}"#, .invalidField("style")),
            (#"{"type":"haptic","style":"light","intensity":1.0}"#, .disallowedField("intensity")),
        ]
        for (raw, expected) in invalidCases {
            XCTAssertThrowsError(
                try BridgeMessageDecoder.decodeAndAuthorize(jsonString: raw, frame: mainFrame, originGuard: originGuard),
                "Expected \(expected) for \(raw)"
            ) { error in
                XCTAssertEqual(error as? BridgeMessageError, expected, "Mismatch for \(raw)")
            }
        }

        // Subframe & cross-origin haptic calls are rejected.
        let subframe = BridgeFrameContext(
            securityOriginScheme: "https",
            securityOriginHost: "hub.example.com",
            securityOriginPort: 443,
            isMainFrame: false,
            frameURL: URL(string: "https://hub.example.com/")
        )
        XCTAssertThrowsError(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: #"{"type":"haptic","style":"light"}"#,
                frame: subframe,
                originGuard: originGuard
            )
        ) { error in
            XCTAssertEqual(error as? BridgeMessageError, .subframeRejected)
        }
    }

    func testSetSwipeBackEnabledValidationAndAppLockDenial() throws {
        XCTAssertEqual(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: #"{"type":"setSwipeBackEnabled","enabled":true}"#,
                frame: mainFrame,
                originGuard: originGuard
            ),
            .setSwipeBackEnabled(true)
        )
        XCTAssertEqual(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: #"{"type":"setSwipeBackEnabled","enabled":false}"#,
                frame: mainFrame,
                originGuard: originGuard
            ),
            .setSwipeBackEnabled(false)
        )

        // Enabling swipe-back is denied while App Lock is active; disabling passes through.
        XCTAssertEqual(AppLockPolicy.evaluate(bridgeMessage: .setSwipeBackEnabled(true), isLocked: false), .allow)
        XCTAssertEqual(AppLockPolicy.evaluate(bridgeMessage: .setSwipeBackEnabled(true), isLocked: true), .deny)
        XCTAssertFalse(AppLockPolicy.allows(bridgeMessage: .setSwipeBackEnabled(true), isLocked: true))
        XCTAssertEqual(AppLockPolicy.evaluate(bridgeMessage: .setSwipeBackEnabled(false), isLocked: true), .allow)

        let invalidCases: [(String, BridgeMessageError)] = [
            (#"{"type":"setSwipeBackEnabled"}"#, .invalidField("enabled")),
            (#"{"type":"setSwipeBackEnabled","enabled":"true"}"#, .invalidField("enabled")),
            (#"{"type":"setSwipeBackEnabled","enabled":1}"#, .invalidField("enabled")),
            (#"{"type":"setSwipeBackEnabled","enabled":null}"#, .invalidField("enabled")),
            (##"{"type":"setSwipeBackEnabled","enabled":true,"route":"#/s/1"}"##, .disallowedField("route")),
        ]
        for (raw, expected) in invalidCases {
            XCTAssertThrowsError(
                try BridgeMessageDecoder.decodeAndAuthorize(jsonString: raw, frame: mainFrame, originGuard: originGuard),
                "Expected \(expected) for \(raw)"
            ) { error in
                XCTAssertEqual(error as? BridgeMessageError, expected, "Mismatch for \(raw)")
            }
        }

        // Cross-origin swipe-back toggles are rejected.
        let crossOrigin = BridgeFrameContext(
            securityOriginScheme: "https",
            securityOriginHost: "evil.example.com",
            securityOriginPort: 443,
            isMainFrame: true,
            frameURL: URL(string: "https://evil.example.com/")
        )
        XCTAssertThrowsError(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: #"{"type":"setSwipeBackEnabled","enabled":true}"#,
                frame: crossOrigin,
                originGuard: originGuard
            )
        ) { error in
            XCTAssertEqual(error as? BridgeMessageError, .unauthorizedOrigin)
        }
    }

    func testSetThemeSurfaceDecodingHexValidationAllowlistAndAppLockPolicy() throws {
        // Valid surfaces and canonical lowercase `#rrggbb` normalization.
        XCTAssertEqual(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: ##"{"type":"setThemeSurface","surface":"light","backgroundHex":"#FFFFFF"}"##,
                frame: mainFrame,
                originGuard: originGuard
            ),
            .setThemeSurface(ThemeSurfacePayload.defaultLight)
        )
        XCTAssertEqual(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: ##"{"type":"setThemeSurface","surface":"terminal","backgroundHex":"#0B0E13"}"##,
                frame: mainFrame,
                originGuard: originGuard
            ),
            .setThemeSurface(ThemeSurfacePayload.defaultTerminal)
        )
        let darkDecoded = try BridgeMessageDecoder.decodeAndAuthorize(
            jsonString: ##"{"type":"setThemeSurface","surface":"dark","backgroundHex":"#1a2b3c"}"##,
            frame: mainFrame,
            originGuard: originGuard
        )
        XCTAssertEqual(
            darkDecoded,
            .setThemeSurface(ThemeSurfacePayload(
                surface: .dark,
                backgroundHex: "#1a2b3c",
                rgb: ThemeSurfaceRGB(red: 0x1A, green: 0x2B, blue: 0x3C)
            ))
        )

        // Status bar content polarity: light surface -> dark content, dark/terminal -> light content.
        XCTAssertFalse(ThemeSurfacePayload.defaultLight.prefersLightStatusBarContent)
        XCTAssertTrue(ThemeSurfacePayload.defaultTerminal.prefersLightStatusBarContent)

        // AppLockPolicy allows `setThemeSurface` as non-UI visual sync while locked.
        XCTAssertEqual(
            AppLockPolicy.evaluate(bridgeMessage: .setThemeSurface(.defaultTerminal), isLocked: true),
            .allow
        )
        XCTAssertEqual(
            AppLockPolicy.evaluate(bridgeMessage: .setThemeSurface(.defaultLight), isLocked: false),
            .allow
        )

        // Rejects invalid surfaces, malformed hex strings, wrong types, and extra keys.
        let invalidCases: [(String, BridgeMessageError)] = [
            (##"{"type":"setThemeSurface"}"##, .invalidField("surface")),
            (##"{"type":"setThemeSurface","surface":"sepia","backgroundHex":"#ffffff"}"##, .invalidField("surface")),
            (##"{"type":"setThemeSurface","surface":"TERMINAL","backgroundHex":"#0b0e13"}"##, .invalidField("surface")),
            (##"{"type":"setThemeSurface","surface":"light"}"##, .invalidField("backgroundHex")),
            (##"{"type":"setThemeSurface","surface":"light","backgroundHex":"#fff"}"##, .invalidField("backgroundHex")),
            (##"{"type":"setThemeSurface","surface":"light","backgroundHex":"#ffffff00"}"##, .invalidField("backgroundHex")),
            (##"{"type":"setThemeSurface","surface":"light","backgroundHex":"ffffff"}"##, .invalidField("backgroundHex")),
            (##"{"type":"setThemeSurface","surface":"light","backgroundHex":"#gggggg"}"##, .invalidField("backgroundHex")),
            (##"{"type":"setThemeSurface","surface":"light","backgroundHex":" #ffffff "}"##, .invalidField("backgroundHex")),
            (##"{"type":"setThemeSurface","surface":"light","backgroundHex":"rgb(0,0,0)"}"##, .invalidField("backgroundHex")),
            (##"{"type":"setThemeSurface","surface":"light","backgroundHex":123456}"##, .invalidField("backgroundHex")),
            (##"{"type":"setThemeSurface","surface":"terminal","backgroundHex":"#0b0e13","extra":true}"##, .disallowedField("extra")),
        ]
        for (raw, expected) in invalidCases {
            XCTAssertThrowsError(
                try BridgeMessageDecoder.decodeAndAuthorize(jsonString: raw, frame: mainFrame, originGuard: originGuard),
                "Expected \(expected) for \(raw)"
            ) { error in
                XCTAssertEqual(error as? BridgeMessageError, expected, "Mismatch for \(raw)")
            }
        }

        // Subframe and cross-origin `setThemeSurface` messages are rejected.
        let subframe = BridgeFrameContext(
            securityOriginScheme: "https",
            securityOriginHost: "hub.example.com",
            securityOriginPort: 443,
            isMainFrame: false,
            frameURL: URL(string: "https://hub.example.com/")
        )
        XCTAssertThrowsError(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: ##"{"type":"setThemeSurface","surface":"terminal","backgroundHex":"#0b0e13"}"##,
                frame: subframe,
                originGuard: originGuard
            )
        ) { error in
            XCTAssertEqual(error as? BridgeMessageError, .subframeRejected)
        }
    }

    func testSyncNavStateDecodingEnumBoundsPrivacyAndAppLockPolicy() throws {
        // Valid Hub home nav state with activeTab and bounded counts.
        XCTAssertEqual(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: #"{"type":"syncNavState","routeKind":"home","isHub":true,"activeTab":"home","pendingApprovals":3,"runningAgents":2,"showDock":true}"#,
                frame: mainFrame,
                originGuard: originGuard
            ),
            .syncNavState(NavStateSyncPayload(
                routeKind: .home,
                isHub: true,
                activeTab: .home,
                pendingApprovals: 3,
                runningAgents: 2,
                showDock: true
            ))
        )

        // Valid breakout state with `activeTab: null` and max counts (999).
        XCTAssertEqual(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: #"{"type":"syncNavState","routeKind":"ink-breakout","isHub":false,"activeTab":null,"pendingApprovals":999,"runningAgents":999,"showDock":false}"#,
                frame: mainFrame,
                originGuard: originGuard
            ),
            .syncNavState(NavStateSyncPayload(
                routeKind: .inkBreakout,
                isHub: false,
                activeTab: nil,
                pendingApprovals: 999,
                runningAgents: 999,
                showDock: false
            ))
        )

        // Every closed-enum routeKind decodes cleanly.
        for kind in NativeNavRouteKind.allCases {
            let json = #"{"type":"syncNavState","routeKind":""# + kind.rawValue + #"","isHub":false,"activeTab":null,"pendingApprovals":0,"runningAgents":0,"showDock":false}"#
            let decoded = try BridgeMessageDecoder.decodeAndAuthorize(jsonString: json, frame: mainFrame, originGuard: originGuard)
            if case .syncNavState(let payload) = decoded {
                XCTAssertEqual(payload.routeKind, kind)
            } else {
                XCTFail("Expected syncNavState")
            }
        }

        // Rejects invalid enums, out-of-bounds counts, non-integers, bools as numbers, and privacy-violating extra keys.
        let invalidCases: [(String, BridgeMessageError)] = [
            (#"{"type":"syncNavState","routeKind":"unknown","isHub":false,"activeTab":null,"pendingApprovals":0,"runningAgents":0,"showDock":true}"#, .invalidField("routeKind")),
            (#"{"type":"syncNavState","routeKind":"home","isHub":"true","activeTab":"home","pendingApprovals":0,"runningAgents":0,"showDock":true}"#, .invalidField("isHub")),
            (#"{"type":"syncNavState","routeKind":"home","isHub":false,"activeTab":"settings","pendingApprovals":0,"runningAgents":0,"showDock":true}"#, .invalidField("activeTab")),
            (#"{"type":"syncNavState","routeKind":"home","isHub":false,"activeTab":"home","pendingApprovals":-1,"runningAgents":0,"showDock":true}"#, .invalidField("pendingApprovals")),
            (#"{"type":"syncNavState","routeKind":"home","isHub":false,"activeTab":"home","pendingApprovals":1000,"runningAgents":0,"showDock":true}"#, .invalidField("pendingApprovals")),
            (#"{"type":"syncNavState","routeKind":"home","isHub":false,"activeTab":"home","pendingApprovals":1.5,"runningAgents":0,"showDock":true}"#, .invalidField("pendingApprovals")),
            (#"{"type":"syncNavState","routeKind":"home","isHub":false,"activeTab":"home","pendingApprovals":true,"runningAgents":0,"showDock":true}"#, .invalidField("pendingApprovals")),
            (#"{"type":"syncNavState","routeKind":"home","isHub":false,"activeTab":"home","pendingApprovals":0,"runningAgents":1000,"showDock":true}"#, .invalidField("runningAgents")),
            (#"{"type":"syncNavState","routeKind":"home","isHub":false,"activeTab":"home","pendingApprovals":0,"runningAgents":0,"showDock":1}"#, .invalidField("showDock")),
            (#"{"type":"syncNavState","routeKind":"home","isHub":false,"activeTab":"home","pendingApprovals":0,"runningAgents":0,"showDock":true,"filePath":"/etc/passwd"}"#, .disallowedField("filePath")),
            (#"{"type":"syncNavState","routeKind":"home","isHub":false,"activeTab":"home","pendingApprovals":0,"runningAgents":0,"showDock":true,"prompt":"secret"}"#, .disallowedField("prompt")),
        ]
        for (raw, expected) in invalidCases {
            XCTAssertThrowsError(
                try BridgeMessageDecoder.decodeAndAuthorize(jsonString: raw, frame: mainFrame, originGuard: originGuard),
                "Expected \(expected) for \(raw)"
            ) { error in
                XCTAssertEqual(error as? BridgeMessageError, expected, "Mismatch for \(raw)")
            }
        }
    }

    func testShowAndDismissApprovalBannerDecodingPrivacyBoundsAndOriginChecks() throws {
        // Coding agent approval with hostId and relative hash URL.
        XCTAssertEqual(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: ##"{"type":"showApprovalBanner","approvalId":"ap-1","sessionId":"sess-42","hostId":"dev01","agentKind":"coding","url":"#/h/dev01/s/sess-42"}"##,
                frame: mainFrame,
                originGuard: originGuard
            ),
            .showApprovalBanner(ApprovalBannerPayload(
                approvalId: "ap-1",
                sessionId: "sess-42",
                hostId: "dev01",
                agentKind: .coding,
                url: "#/h/dev01/s/sess-42"
            ))
        )

        // Pocket Agent approval without hostId, using same-origin absolute URL normalized to hash route.
        XCTAssertEqual(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: ##"{"type":"showApprovalBanner","approvalId":"ap-2","sessionId":"chat-9","agentKind":"pocket","url":"https://hub.example.com/#/planner/chat-9"}"##,
                frame: mainFrame,
                originGuard: originGuard
            ),
            .showApprovalBanner(ApprovalBannerPayload(
                approvalId: "ap-2",
                sessionId: "chat-9",
                hostId: nil,
                agentKind: .pocket,
                url: "#/planner/chat-9"
            ))
        )

        // Valid dismissApprovalBanner.
        XCTAssertEqual(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: #"{"type":"dismissApprovalBanner","approvalId":"ap-1"}"#,
                frame: mainFrame,
                originGuard: originGuard
            ),
            .dismissApprovalBanner(DismissApprovalBannerPayload(approvalId: "ap-1"))
        )

        // Rejects commands, diffs, prompts, filePaths, titles, bodies, oversized IDs, bad enums, and unsafe/cross-origin URLs.
        let oversizedID = String(repeating: "a", count: NativeChromeLimits.maxIDLength + 1)
        let oversizedURL = "#/s/" + String(repeating: "b", count: NativeChromeLimits.maxURLLength)
        let invalidCases: [(String, BridgeMessageError)] = [
            (##"{"type":"showApprovalBanner","approvalId":"ap-1","sessionId":"s1","agentKind":"coding","url":"#/s/s1","command":"rm -rf /"}"##, .disallowedField("command")),
            (##"{"type":"showApprovalBanner","approvalId":"ap-1","sessionId":"s1","agentKind":"coding","url":"#/s/s1","diff":"-a\n+b"}"##, .disallowedField("diff")),
            (##"{"type":"showApprovalBanner","approvalId":"ap-1","sessionId":"s1","agentKind":"coding","url":"#/s/s1","prompt":"secret prompt"}"##, .disallowedField("prompt")),
            (##"{"type":"showApprovalBanner","approvalId":"ap-1","sessionId":"s1","agentKind":"coding","url":"#/s/s1","filePath":"/Users/me/.env"}"##, .disallowedField("filePath")),
            (##"{"type":"showApprovalBanner","approvalId":"ap-1","sessionId":"s1","agentKind":"coding","url":"#/s/s1","title":"Bash tool"}"##, .disallowedField("title")),
            (##"{"type":"showApprovalBanner","approvalId":"bad id","sessionId":"s1","agentKind":"coding","url":"#/s/s1"}"##, .invalidField("approvalId")),
            (##"{"type":"showApprovalBanner","approvalId":""## + oversizedID + ##"","sessionId":"s1","agentKind":"coding","url":"#/s/s1"}"##, .invalidField("approvalId")),
            (##"{"type":"showApprovalBanner","approvalId":"ap-1","sessionId":"","agentKind":"coding","url":"#/s/s1"}"##, .invalidField("sessionId")),
            (##"{"type":"showApprovalBanner","approvalId":"ap-1","sessionId":"s1","hostId":"../etc","agentKind":"coding","url":"#/s/s1"}"##, .invalidField("hostId")),
            (##"{"type":"showApprovalBanner","approvalId":"ap-1","sessionId":"s1","agentKind":"shell","url":"#/s/s1"}"##, .invalidField("agentKind")),
            (##"{"type":"showApprovalBanner","approvalId":"ap-1","sessionId":"s1","agentKind":"coding","url":""## + oversizedURL + ##""}"##, .invalidField("url")),
            (##"{"type":"showApprovalBanner","approvalId":"ap-1","sessionId":"s1","agentKind":"coding","url":"https://evil.example.com/#/s/s1"}"##, .unauthorizedOrigin),
            (##"{"type":"showApprovalBanner","approvalId":"ap-1","sessionId":"s1","agentKind":"coding","url":"javascript:alert(1)"}"##, .unsafeURL("javascript:alert(1)")),
            (##"{"type":"showApprovalBanner","approvalId":"ap-1","sessionId":"s1","agentKind":"coding","url":"#/s/s1?token=leak"}"##, .unsafeURL("#/s/s1?token=leak")),
            (#"{"type":"dismissApprovalBanner","approvalId":""}"#, .invalidField("approvalId")),
            (#"{"type":"dismissApprovalBanner","approvalId":"ap-1","reason":"auto"}"#, .disallowedField("reason")),
        ]
        for (raw, expected) in invalidCases {
            XCTAssertThrowsError(
                try BridgeMessageDecoder.decodeAndAuthorize(jsonString: raw, frame: mainFrame, originGuard: originGuard),
                "Expected \(expected) for \(raw)"
            ) { error in
                XCTAssertEqual(error as? BridgeMessageError, expected, "Mismatch for \(raw)")
            }
        }

        // AppLockPolicy defers showApprovalBanner until unlock and allows dismissApprovalBanner while locked.
        let sampleBanner = ApprovalBannerPayload(
            approvalId: "ap-lock",
            sessionId: "s1",
            agentKind: .coding,
            url: "#/s/s1"
        )
        XCTAssertEqual(AppLockPolicy.evaluate(bridgeMessage: .showApprovalBanner(sampleBanner), isLocked: true), .deferUntilUnlocked)
        XCTAssertEqual(AppLockPolicy.evaluate(bridgeMessage: .dismissApprovalBanner(DismissApprovalBannerPayload(approvalId: "ap-lock")), isLocked: true), .allow)
    }

    func testSyncVoiceStateDecodingBoundsAndPrivacyValidation() throws {
        for mode in NativeVoiceMode.allCases {
            let json = #"{"type":"syncVoiceState","active":true,"mode":""# + mode.rawValue + #"","muted":false,"level":0.42}"#
            XCTAssertEqual(
                try BridgeMessageDecoder.decodeAndAuthorize(jsonString: json, frame: mainFrame, originGuard: originGuard),
                .syncVoiceState(VoiceStateSyncPayload(active: true, mode: mode, muted: false, level: 0.42))
            )
        }

        // Inactive voice state allows `mode: null`.
        XCTAssertEqual(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: #"{"type":"syncVoiceState","active":false,"mode":null,"muted":false,"level":0}"#,
                frame: mainFrame,
                originGuard: originGuard
            ),
            .syncVoiceState(.inactive)
        )

        let invalidCases: [(String, BridgeMessageError)] = [
            (#"{"type":"syncVoiceState","active":true,"mode":null,"muted":false,"level":0.2}"#, .invalidField("mode")),
            (#"{"type":"syncVoiceState","active":true,"mode":"whisper","muted":false,"level":0.2}"#, .invalidField("mode")),
            (#"{"type":"syncVoiceState","active":true,"mode":"gemini-live","muted":false,"level":-0.01}"#, .invalidField("level")),
            (#"{"type":"syncVoiceState","active":true,"mode":"gemini-live","muted":false,"level":1.01}"#, .invalidField("level")),
            (#"{"type":"syncVoiceState","active":true,"mode":"gemini-live","muted":false,"level":true}"#, .invalidField("level")),
            (#"{"type":"syncVoiceState","active":"true","mode":"gemini-live","muted":false,"level":0.5}"#, .invalidField("active")),
            (#"{"type":"syncVoiceState","active":true,"mode":"gemini-live","muted":1,"level":0.5}"#, .invalidField("muted")),
            (#"{"type":"syncVoiceState","active":true,"mode":"gemini-live","muted":false,"level":0.5,"transcript":"spoken words"}"#, .disallowedField("transcript")),
            (#"{"type":"syncVoiceState","active":true,"mode":"gemini-live","muted":false,"level":0.5,"prompt":"secret"}"#, .disallowedField("prompt")),
        ]
        for (raw, expected) in invalidCases {
            XCTAssertThrowsError(
                try BridgeMessageDecoder.decodeAndAuthorize(jsonString: raw, frame: mainFrame, originGuard: originGuard),
                "Expected \(expected) for \(raw)"
            ) { error in
                XCTAssertEqual(error as? BridgeMessageError, expected, "Mismatch for \(raw)")
            }
        }

        // Origin-checked dock visibility and chrome action scripts enforce `window.location.origin`.
        let origin = try XCTUnwrap(Origin(urlString: "https://hub.example.com"))
        let showDockScript = try XCTUnwrap(BridgeJSON.makeDockVisibilityScript(visible: true, allowedOrigin: origin))
        XCTAssertTrue(showDockScript.contains("dataset.nativeDock = 'visible'"))
        XCTAssertTrue(showDockScript.contains("window.location.origin"))
        XCTAssertTrue(showDockScript.contains("window !== window.top"))

        let hideDockScript = try XCTUnwrap(BridgeJSON.makeDockVisibilityScript(visible: false, allowedOrigin: origin))
        XCTAssertTrue(hideDockScript.contains("delete document.documentElement.dataset.nativeDock"))

        let actionScript = try XCTUnwrap(BridgeJSON.makeDispatchEventScript(
            name: "pocketagent:native-chrome-action",
            payload: NativeChromeActionPayload(
                action: .approvalAllow,
                approvalId: "ap-1",
                sessionId: "sess-1",
                hostId: "dev01",
                agentKind: .coding,
                url: "#/h/dev01/s/sess-1",
                source: .approvalBanner
            ),
            allowedOrigin: origin
        ))
        XCTAssertTrue(actionScript.contains(#"new CustomEvent("pocketagent:native-chrome-action""#))
        XCTAssertTrue(actionScript.contains("window.location.origin"))
    }

    func testShowToastSetWindowTitleAndSetKeepAwakeDecodingAndValidation() throws {
        // showToast: valid kinds
        for kind in NativeToastKind.allCases {
            let json = #"{"type":"showToast","kind":""# + kind.rawValue + #"","message":"Copied from terminal"}"#
            XCTAssertEqual(
                try BridgeMessageDecoder.decodeAndAuthorize(jsonString: json, frame: mainFrame, originGuard: originGuard),
                .showToast(NativeToastPayload(kind: kind, message: "Copied from terminal"))
            )
        }

        // showToast: rejects invalid kind, empty/control/oversized message, and extra keys
        let tooLongToast = String(repeating: "a", count: NativeToastValidator.maxMessageScalars + 1)
        let badToasts: [(String, BridgeMessageError)] = [
            (#"{"type":"showToast","kind":"error","message":"Oops"}"#, .invalidField("kind")),
            (#"{"type":"showToast","kind":"clipboard","message":"   "}"#, .invalidField("message")),
            (#"{"type":"showToast","kind":"clipboard","message":"line1\nline2"}"#, .invalidField("message")),
            (#"{"type":"showToast","kind":"clipboard","message":""# + tooLongToast + #""}"#, .invalidField("message")),
            (#"{"type":"showToast","kind":"clipboard","message":"Copied","clipboardText":"secret"}"#, .disallowedField("clipboardText")),
        ]
        for (raw, expected) in badToasts {
            XCTAssertThrowsError(
                try BridgeMessageDecoder.decodeAndAuthorize(jsonString: raw, frame: mainFrame, originGuard: originGuard),
                "Expected \(expected) for \(raw)"
            ) { error in
                XCTAssertEqual(error as? BridgeMessageError, expected, "Mismatch for \(raw)")
            }
        }

        // setWindowTitle: valid with and without subtitle, strips control chars and caps length
        XCTAssertEqual(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: #"{"type":"setWindowTitle","title":"Notes · ML Wiki","subtitle":"homesrv"}"#,
                frame: mainFrame,
                originGuard: originGuard
            ),
            .setWindowTitle(WindowTitlePayload(title: "Notes · ML Wiki", subtitle: "homesrv"))
        )
        let noisyTitle = #"{"type":"setWindowTitle","title":"  homesrv\n\t·  Claude  ","subtitle":"  "}"#
        XCTAssertEqual(
            try BridgeMessageDecoder.decodeAndAuthorize(jsonString: noisyTitle, frame: mainFrame, originGuard: originGuard),
            .setWindowTitle(WindowTitlePayload(title: "homesrv · Claude", subtitle: nil))
        )
        let oversizedTitle = String(repeating: "🚀", count: WindowTitleConstants.maxTitleScalars + 10)
        let cappedDecoded = try BridgeMessageDecoder.decodeAndAuthorize(
            jsonString: #"{"type":"setWindowTitle","title":""# + oversizedTitle + #""}"#,
            frame: mainFrame,
            originGuard: originGuard
        )
        if case .setWindowTitle(let payload) = cappedDecoded {
            XCTAssertEqual(payload.title.unicodeScalars.count, WindowTitleConstants.maxTitleScalars)
        } else {
            XCTFail("Expected setWindowTitle")
        }

        let badTitles: [(String, BridgeMessageError)] = [
            (#"{"type":"setWindowTitle","title":"   "}"#, .invalidField("title")),
            (#"{"type":"setWindowTitle","title":42}"#, .invalidField("title")),
            (#"{"type":"setWindowTitle","title":"OK","subtitle":123}"#, .invalidField("subtitle")),
            (#"{"type":"setWindowTitle","title":"OK","extra":"nope"}"#, .disallowedField("extra")),
        ]
        for (raw, expected) in badTitles {
            XCTAssertThrowsError(
                try BridgeMessageDecoder.decodeAndAuthorize(jsonString: raw, frame: mainFrame, originGuard: originGuard),
                "Expected \(expected) for \(raw)"
            ) { error in
                XCTAssertEqual(error as? BridgeMessageError, expected, "Mismatch for \(raw)")
            }
        }

        // setKeepAwake: strict boolean and key allowlist
        XCTAssertEqual(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: #"{"type":"setKeepAwake","active":true}"#,
                frame: mainFrame,
                originGuard: originGuard
            ),
            .setKeepAwake(true)
        )
        XCTAssertEqual(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: #"{"type":"setKeepAwake","active":false}"#,
                frame: mainFrame,
                originGuard: originGuard
            ),
            .setKeepAwake(false)
        )
        XCTAssertThrowsError(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: #"{"type":"setKeepAwake","active":"true"}"#,
                frame: mainFrame,
                originGuard: originGuard
            )
        ) { error in
            XCTAssertEqual(error as? BridgeMessageError, .invalidField("active"))
        }
        XCTAssertThrowsError(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: #"{"type":"setKeepAwake","active":true,"reason":"test"}"#,
                frame: mainFrame,
                originGuard: originGuard
            )
        ) { error in
            XCTAssertEqual(error as? BridgeMessageError, .disallowedField("reason"))
        }

        // Origin-checked Native->Web scripts for network-change and terminal-zoom
        let origin = try XCTUnwrap(Origin(urlString: "https://hub.example.com"))
        let networkScript = try XCTUnwrap(BridgeJSON.makeDispatchEventScript(
            name: "pocketagent:network-change",
            payload: NetworkChangeEventPayload(online: true, interfaceType: .cellular, generation: 2),
            allowedOrigin: origin
        ))
        XCTAssertTrue(networkScript.contains(#"new CustomEvent("pocketagent:network-change""#))
        XCTAssertTrue(networkScript.contains("window.location.origin"))
        XCTAssertTrue(networkScript.contains(#""interfaceType":"cellular""#))

        let zoomScript = try XCTUnwrap(BridgeJSON.makeDispatchEventScript(
            name: "pocketagent:terminal-zoom",
            payload: TerminalZoomEventPayload(delta: 1),
            allowedOrigin: origin
        ))
        XCTAssertTrue(zoomScript.contains(#"new CustomEvent("pocketagent:terminal-zoom""#))
        XCTAssertTrue(zoomScript.contains(#""delta":1"#))
    }

    func testOpenQuickLookValidationOriginGuardSanitizationAndResultScript() throws {
        // Valid relative path resolves onto allowedOrigin and sanitizes filename.
        let relDecoded = try BridgeMessageDecoder.decodeAndAuthorize(
            jsonString: #"{"type":"openQuickLook","requestId":"ql_1","url":"/api/planner/chats/c1/artifacts/file?name=shot.png","filename":"folder/shot.png","mimeType":"IMAGE/PNG; charset=binary","allowMarkup":true}"#,
            frame: mainFrame,
            originGuard: originGuard
        )
        XCTAssertEqual(
            relDecoded,
            .openQuickLook(QuickLookRequest(
                requestId: "ql_1",
                url: "https://hub.example.com/api/planner/chats/c1/artifacts/file?name=shot.png",
                filename: "shot.png",
                mimeType: "image/png",
                allowMarkup: true
            ))
        )

        // Valid absolute same-origin URL with omitted allowMarkup defaults to false.
        let absDecoded = try BridgeMessageDecoder.decodeAndAuthorize(
            jsonString: #"{"type":"openQuickLook","requestId":"ql_2","url":"https://hub.example.com/api/notes/v1/doc.pdf","filename":"../../bad\\doc\u0007.pdf","mimeType":"application/pdf"}"#,
            frame: mainFrame,
            originGuard: originGuard
        )
        XCTAssertEqual(
            absDecoded,
            .openQuickLook(QuickLookRequest(
                requestId: "ql_2",
                url: "https://hub.example.com/api/notes/v1/doc.pdf",
                filename: "doc.pdf",
                mimeType: "application/pdf",
                allowMarkup: false
            ))
        )

        // Oversized filename is bounded while preserving extension and zero separators.
        let hugeName = String(repeating: "x", count: 260) + ".pdf"
        let bounded = try BridgeMessageDecoder.decodeAndAuthorize(
            jsonString: #"{"type":"openQuickLook","requestId":"ql_3","url":"/api/file","filename":""# + hugeName + #"","mimeType":"application/pdf"}"#,
            frame: mainFrame,
            originGuard: originGuard
        )
        if case .openQuickLook(let req) = bounded {
            XCTAssertLessThanOrEqual(req.filename.unicodeScalars.count, QuickLookLimits.maxFilenameLength)
            XCTAssertTrue(req.filename.hasSuffix(".pdf"))
            XCTAssertFalse(req.filename.contains("/"))
            XCTAssertFalse(req.filename.contains("\\"))
        } else {
            XCTFail("Expected openQuickLook")
        }

        // Cross-origin URLs, unsafe schemes, path traversal, disallowed MIME types, and unexpected keys rejected.
        let badCases: [(String, BridgeMessageError)] = [
            (#"{"type":"openQuickLook","requestId":"ql_1","url":"https://evil.example.com/a.pdf","filename":"a.pdf","mimeType":"application/pdf"}"#, .unauthorizedOrigin),
            (#"{"type":"openQuickLook","requestId":"ql_1","url":"http://hub.example.com/a.pdf","filename":"a.pdf","mimeType":"application/pdf"}"#, .unauthorizedOrigin),
            (#"{"type":"openQuickLook","requestId":"ql_1","url":"https://hub.example.com:8443/a.pdf","filename":"a.pdf","mimeType":"application/pdf"}"#, .unauthorizedOrigin),
            (#"{"type":"openQuickLook","requestId":"ql_1","url":"//evil.example.com/a.pdf","filename":"a.pdf","mimeType":"application/pdf"}"#, .unsafeURL("//evil.example.com/a.pdf")),
            (#"{"type":"openQuickLook","requestId":"ql_1","url":"file:///etc/passwd","filename":"a.pdf","mimeType":"application/pdf"}"#, .unsafeURL("file:///etc/passwd")),
            (#"{"type":"openQuickLook","requestId":"ql_1","url":"javascript:alert(1)","filename":"a.pdf","mimeType":"application/pdf"}"#, .unsafeURL("javascript:alert(1)")),
            (#"{"type":"openQuickLook","requestId":"ql_1","url":"/api/../etc/passwd","filename":"a.pdf","mimeType":"application/pdf"}"#, .unsafeURL("/api/../etc/passwd")),
            (#"{"type":"openQuickLook","requestId":"ql_1","url":"/api/a.html","filename":"a.html","mimeType":"text/html"}"#, .invalidField("mimeType")),
            (#"{"type":"openQuickLook","requestId":"ql_1","url":"/api/a.bin","filename":"a.bin","mimeType":"application/octet-stream"}"#, .invalidField("mimeType")),
            (#"{"type":"openQuickLook","requestId":"ql_1","url":"/api/a.pdf","filename":"..","mimeType":"application/pdf"}"#, .invalidField("filename")),
            (#"{"type":"openQuickLook","requestId":"ql_1","url":"/api/a.pdf","filename":"   ","mimeType":"application/pdf"}"#, .invalidField("filename")),
            (#"{"type":"openQuickLook","requestId":"bad id","url":"/api/a.pdf","filename":"a.pdf","mimeType":"application/pdf"}"#, .invalidField("requestId")),
            (#"{"type":"openQuickLook","requestId":"ql_1","url":"/api/a.pdf","filename":"a.pdf","mimeType":"application/pdf","allowMarkup":"yes"}"#, .invalidField("allowMarkup")),
            (#"{"type":"openQuickLook","requestId":"ql_1","url":"/api/a.pdf","filename":"a.pdf","mimeType":"application/pdf","extra":"nope"}"#, .disallowedField("extra")),
        ]
        for (raw, expected) in badCases {
            XCTAssertThrowsError(
                try BridgeMessageDecoder.decodeAndAuthorize(jsonString: raw, frame: mainFrame, originGuard: originGuard),
                "Expected \(expected) for \(raw)"
            ) { error in
                XCTAssertEqual(error as? BridgeMessageError, expected, "Mismatch for \(raw)")
            }
        }

        // Native->Web Quick Look result script embeds OriginGuard check and JSON-encoded payload.
        let origin = try XCTUnwrap(Origin(urlString: "https://hub.example.com"))
        let resultScript = try XCTUnwrap(BridgeJSON.makeDispatchEventScript(
            name: "pocketagent:native-quicklook-result",
            payload: QuickLookResultPayload.doneAnnotated(
                requestId: "ql_1",
                filename: "annotated-shot.png",
                mimeType: "image/png",
                dataBase64: "iVBORw0KGgo=",
                byteLength: 8,
                createdAt: "2026-12-25T12:00:00.000Z"
            ),
            allowedOrigin: origin
        ))
        XCTAssertTrue(resultScript.contains(#"new CustomEvent("pocketagent:native-quicklook-result""#))
        XCTAssertTrue(resultScript.contains("window.location.origin"))
        XCTAssertTrue(resultScript.contains(#""annotated":true"#))
    }

    func testSyncCommandPaletteIndexAndSyncOfflineNoteDecodingAndValidation() throws {
        // Valid syncCommandPaletteIndex with mixed valid + skipped invalid item.
        let paletteJSON = ##"{"type":"syncCommandPaletteIndex","serverId":"srv-01","items":[{"id":"host:1","kind":"host","title":"Home Lab","subtitle":"Online","route":"#/h/homelab"},{"id":"bad","kind":"note","title":"Secret pah_0123456789abcd","route":"#/notes/v1/x.md"},{"id":"note:2","kind":"note","title":"Study Guide 📚","route":"#/notes/v1/study.md"}]}"##
        let decodedPalette = try BridgeMessageDecoder.decodeAndAuthorize(
            jsonString: paletteJSON,
            frame: mainFrame,
            originGuard: originGuard
        )
        XCTAssertEqual(
            decodedPalette,
            .syncCommandPaletteIndex(CommandPaletteSyncRequest(
                serverId: "srv-01",
                items: [
                    CommandPaletteItem(id: "host:1", kind: .host, title: "Home Lab", subtitle: "Online", route: "#/h/homelab"),
                    CommandPaletteItem(id: "note:2", kind: .note, title: "Study Guide 📚", route: "#/notes/v1/study.md"),
                ]
            ))
        )

        // Disallowed sensitive keys rejected on syncCommandPaletteIndex.
        XCTAssertThrowsError(try BridgeMessageDecoder.decodeAndAuthorize(
            jsonString: ##"{"type":"syncCommandPaletteIndex","serverId":"srv-01","items":[{"id":"n1","kind":"note","title":"Safe","route":"#/notes/v1/a.md","body":"secret body"}]}"##,
            frame: mainFrame,
            originGuard: originGuard
        )) { error in
            XCTAssertEqual(error as? BridgeMessageError, .disallowedField("body"))
        }

        // Valid syncOfflineNote with Knowledge Studio metadata.
        let offlineJSON = ##"{"type":"syncOfflineNote","serverId":"srv-01","hostId":"dev01","vaultId":"v1","vaultName":"ML Wiki","path":"curriculum/01-intro.md","title":"Intro Lesson 🎓","markdown":"# Intro\n- [ ] Check gradient","version":"abcdef0123456789","mastery":3,"lastReviewed":"2026-12-24","nextReview":"2026-12-31","track":"01-foundations","trackTitle":"Foundations","updatedAt":1735150000000}"##
        let decodedOffline = try BridgeMessageDecoder.decodeAndAuthorize(
            jsonString: offlineJSON,
            frame: mainFrame,
            originGuard: originGuard
        )
        XCTAssertEqual(
            decodedOffline,
            .syncOfflineNote(OfflineNoteSyncRequest(
                serverId: "srv-01",
                hostId: "dev01",
                vaultId: "v1",
                vaultName: "ML Wiki",
                path: "curriculum/01-intro.md",
                title: "Intro Lesson 🎓",
                markdown: "# Intro\n- [ ] Check gradient",
                version: "abcdef0123456789",
                mastery: 3,
                lastReviewed: "2026-12-24",
                nextReview: "2026-12-31",
                track: "01-foundations",
                trackTitle: "Foundations",
                updatedAtMs: 1_735_150_000_000,
                truncated: false
            ))
        )

        // Disallowed extra keys and non-markdown paths rejected on syncOfflineNote.
        XCTAssertThrowsError(try BridgeMessageDecoder.decodeAndAuthorize(
            jsonString: #"{"type":"syncOfflineNote","serverId":"srv-01","vaultId":"v1","path":"a.md","title":"A","markdown":"hi","updatedAt":1735150000000,"terminalOutput":"ls -la"}"#,
            frame: mainFrame,
            originGuard: originGuard
        )) { error in
            XCTAssertEqual(error as? BridgeMessageError, .disallowedField("terminalOutput"))
        }
        XCTAssertThrowsError(try BridgeMessageDecoder.decodeAndAuthorize(
            jsonString: #"{"type":"syncOfflineNote","serverId":"srv-01","vaultId":"v1","path":".obsidian/workspace.md","title":"A","markdown":"hi","updatedAt":1735150000000}"#,
            frame: mainFrame,
            originGuard: originGuard
        )) { error in
            XCTAssertEqual(error as? BridgeMessageError, .invalidField("path"))
        }
    }

    func testOpenLiveTextScannerValidationSanitizationAndOriginCheckedResultScript() throws {
        // Valid modes (`text`, `barcode`, `all`) and default mode (`all`).
        for mode in LiveTextScanMode.allCases {
            let json = #"{"type":"openLiveTextScanner","requestId":"lt_1","mode":""# + mode.rawValue + #""}"#
            XCTAssertEqual(
                try BridgeMessageDecoder.decodeAndAuthorize(
                    jsonString: json,
                    frame: mainFrame,
                    originGuard: originGuard
                ),
                .openLiveTextScanner(LiveTextScanRequest(requestId: "lt_1", mode: mode))
            )
        }
        XCTAssertEqual(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: #"{"type":"openLiveTextScanner","requestId":"lt_default"}"#,
                frame: mainFrame,
                originGuard: originGuard
            ),
            .openLiveTextScanner(LiveTextScanRequest(requestId: "lt_default", mode: .all))
        )

        // Invalid fields and disallowed extra keys are strictly rejected.
        let invalidCases: [(String, BridgeMessageError)] = [
            (#"{"type":"openLiveTextScanner"}"#, .invalidField("requestId")),
            (#"{"type":"openLiveTextScanner","requestId":""}"#, .invalidField("requestId")),
            (#"{"type":"openLiveTextScanner","requestId":"bad id"}"#, .invalidField("requestId")),
            (#"{"type":"openLiveTextScanner","requestId":"lt_1","mode":"qr"}"#, .invalidField("mode")),
            (#"{"type":"openLiveTextScanner","requestId":"lt_1","mode":123}"#, .invalidField("mode")),
            (#"{"type":"openLiveTextScanner","requestId":"lt_1","mode":"all","secret":"nope"}"#, .disallowedField("secret")),
            (#"{"type":"openLiveTextScanner","requestId":"lt_1","mode":"text","prompt":"inject"}"#, .disallowedField("prompt")),
        ]
        for (raw, expected) in invalidCases {
            XCTAssertThrowsError(
                try BridgeMessageDecoder.decodeAndAuthorize(jsonString: raw, frame: mainFrame, originGuard: originGuard),
                "Expected \(expected) for \(raw)"
            ) { error in
                XCTAssertEqual(error as? BridgeMessageError, expected, "Mismatch for \(raw)")
            }
        }

        // Subframe & cross-origin calls rejected.
        let subframe = BridgeFrameContext(
            securityOriginScheme: "https",
            securityOriginHost: "hub.example.com",
            securityOriginPort: 443,
            isMainFrame: false,
            frameURL: URL(string: "https://hub.example.com/")
        )
        XCTAssertThrowsError(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: #"{"type":"openLiveTextScanner","requestId":"lt_sub","mode":"all"}"#,
                frame: subframe,
                originGuard: originGuard
            )
        ) { error in
            XCTAssertEqual(error as? BridgeMessageError, .subframeRejected)
        }

        // In-memory text cleaning preserves stack trace newlines/tabs, strips control/null bytes, deduplicates, and caps length.
        let cleaned = try XCTUnwrap(LiveTextRequestValidator.cleanExtractedText([
            "  Error: ENOENT\u{0000}\u{0007}\r\n\tat main.ts:42  ",
            "  Error: ENOENT\n\tat main.ts:42  ",
            "   ",
            "https://example.com/docs",
        ]))
        XCTAssertEqual(cleaned.text, "Error: ENOENT\n\tat main.ts:42\nhttps://example.com/docs")
        XCTAssertEqual(cleaned.itemCount, 2)
        XCTAssertFalse(cleaned.truncated)

        let hugeBlock = String(repeating: "x", count: LiveTextScanLimits.maxTextScalars + 200)
        let capped = try XCTUnwrap(LiveTextRequestValidator.cleanExtractedText([hugeBlock]))
        XCTAssertTrue(capped.truncated)
        XCTAssertEqual(capped.text.unicodeScalars.count, LiveTextScanLimits.maxTextScalars)

        // Result event script enforces OriginGuard + top-frame checks.
        let origin = try XCTUnwrap(Origin(urlString: "https://hub.example.com"))
        let resultPayload = LiveTextScanResultPayload.done(
            requestId: "lt_1",
            mode: .all,
            kind: .text,
            text: "TypeError: undefined is not a function",
            itemCount: 1,
            truncated: false,
            createdAt: "2026-12-25T16:00:00.000Z"
        )
        let script = try XCTUnwrap(BridgeJSON.makeDispatchEventScript(
            name: "pocketagent:native-live-text-result",
            payload: resultPayload,
            allowedOrigin: origin
        ))
        XCTAssertTrue(script.contains(#"new CustomEvent("pocketagent:native-live-text-result""#))
        XCTAssertTrue(script.contains("window.location.origin"))
        XCTAssertTrue(script.contains("window !== window.top"))

        // Denied cancellation payload correlates by requestId and encodes `"denied"`.
        let deniedPayload = LiveTextScanResultPayload.cancelled(requestId: "lt_denied_1", reason: .denied)
        let deniedScript = try XCTUnwrap(BridgeJSON.makeDispatchEventScript(
            name: "pocketagent:native-live-text-result",
            payload: deniedPayload,
            allowedOrigin: origin
        ))
        XCTAssertTrue(deniedScript.contains(#""requestId":"lt_denied_1""#))
        XCTAssertTrue(deniedScript.contains(#""status":"cancelled""#))
        XCTAssertTrue(deniedScript.contains(#""reason":"denied""#))
    }

    func testLiveTextCapabilityGatingAndPostAuthorizationRecheck() {
        // Supported device advertises capability on fresh install (`.notDetermined`) and when `.authorized`,
        // but hides it when camera permission is `.denied` or `.restricted`.
        XCTAssertTrue(
            LiveTextScannerPolicy.shouldAdvertiseCapability(
                isSupported: true,
                authorizationStatus: .notDetermined
            )
        )
        XCTAssertTrue(
            LiveTextScannerPolicy.shouldAdvertiseCapability(
                isSupported: true,
                authorizationStatus: .authorized
            )
        )
        XCTAssertFalse(
            LiveTextScannerPolicy.shouldAdvertiseCapability(
                isSupported: true,
                authorizationStatus: .denied
            )
        )
        XCTAssertFalse(
            LiveTextScannerPolicy.shouldAdvertiseCapability(
                isSupported: true,
                authorizationStatus: .restricted
            )
        )

        // Unsupported device never advertises capability regardless of camera authorization status.
        for status in LiveTextCameraAuthorizationStatus.allCases {
            XCTAssertFalse(
                LiveTextScannerPolicy.shouldAdvertiseCapability(
                    isSupported: false,
                    authorizationStatus: status
                ),
                "Unsupported device must hide Live Text for status \(status)"
            )
        }

        // Post-await re-check: happy path presents.
        XCTAssertEqual(
            LiveTextScannerPolicy.evaluatePostAuthorization(
                isTornDown: false,
                activeRequestID: "lt_42",
                expectedRequestID: "lt_42",
                isLocked: false,
                isBusyWithOtherModal: false,
                cameraAccessGranted: true,
                isScannerAvailable: true
            ),
            .present
        )

        // Torn-down controller or superseded/cleared request ID drops silently without double-notifying.
        XCTAssertEqual(
            LiveTextScannerPolicy.evaluatePostAuthorization(
                isTornDown: true,
                activeRequestID: "lt_42",
                expectedRequestID: "lt_42",
                isLocked: false,
                isBusyWithOtherModal: false,
                cameraAccessGranted: true,
                isScannerAvailable: true
            ),
            .dropStale
        )
        XCTAssertEqual(
            LiveTextScannerPolicy.evaluatePostAuthorization(
                isTornDown: false,
                activeRequestID: nil,
                expectedRequestID: "lt_42",
                isLocked: false,
                isBusyWithOtherModal: false,
                cameraAccessGranted: true,
                isScannerAvailable: true
            ),
            .dropStale
        )
        XCTAssertEqual(
            LiveTextScannerPolicy.evaluatePostAuthorization(
                isTornDown: false,
                activeRequestID: "lt_other",
                expectedRequestID: "lt_42",
                isLocked: false,
                isBusyWithOtherModal: false,
                cameraAccessGranted: true,
                isScannerAvailable: true
            ),
            .dropStale
        )

        // App Lock activating mid-prompt denies presentation with `.locked`.
        XCTAssertEqual(
            LiveTextScannerPolicy.evaluatePostAuthorization(
                isTornDown: false,
                activeRequestID: "lt_42",
                expectedRequestID: "lt_42",
                isLocked: true,
                isBusyWithOtherModal: false,
                cameraAccessGranted: true,
                isScannerAvailable: true
            ),
            .cancel(.locked)
        )

        // Another modal appearing mid-prompt cancels with `.busy`.
        XCTAssertEqual(
            LiveTextScannerPolicy.evaluatePostAuthorization(
                isTornDown: false,
                activeRequestID: "lt_42",
                expectedRequestID: "lt_42",
                isLocked: false,
                isBusyWithOtherModal: true,
                cameraAccessGranted: true,
                isScannerAvailable: true
            ),
            .cancel(.busy)
        )

        // Denying camera access at the prompt cancels cleanly with `.denied`.
        XCTAssertEqual(
            LiveTextScannerPolicy.evaluatePostAuthorization(
                isTornDown: false,
                activeRequestID: "lt_42",
                expectedRequestID: "lt_42",
                isLocked: false,
                isBusyWithOtherModal: false,
                cameraAccessGranted: false,
                isScannerAvailable: false
            ),
            .cancel(.denied)
        )

        // Camera granted but DataScannerViewController still unavailable cancels with `.unavailable`.
        XCTAssertEqual(
            LiveTextScannerPolicy.evaluatePostAuthorization(
                isTornDown: false,
                activeRequestID: "lt_42",
                expectedRequestID: "lt_42",
                isLocked: false,
                isBusyWithOtherModal: false,
                cameraAccessGranted: true,
                isScannerAvailable: false
            ),
            .cancel(.unavailable)
        )
    }

    func testPiPStatusMonitorBridgeValidationAndPrivacyBoundedGenericLabels() throws {
        // setPiPMonitor: strict boolean + key allowlist.
        XCTAssertEqual(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: #"{"type":"setPiPMonitor","active":true}"#,
                frame: mainFrame,
                originGuard: originGuard
            ),
            .setPiPMonitor(true)
        )
        XCTAssertEqual(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: #"{"type":"setPiPMonitor","active":false}"#,
                frame: mainFrame,
                originGuard: originGuard
            ),
            .setPiPMonitor(false)
        )
        XCTAssertThrowsError(try BridgeMessageDecoder.decodeAndAuthorize(
            jsonString: #"{"type":"setPiPMonitor","active":"yes"}"#,
            frame: mainFrame,
            originGuard: originGuard
        )) { error in
            XCTAssertEqual(error as? BridgeMessageError, .invalidField("active"))
        }
        XCTAssertThrowsError(try BridgeMessageDecoder.decodeAndAuthorize(
            jsonString: #"{"type":"setPiPMonitor","active":true,"title":"secret chat"}"#,
            frame: mainFrame,
            originGuard: originGuard
        )) { error in
            XCTAssertEqual(error as? BridgeMessageError, .disallowedField("title"))
        }

        // syncPiPStatus: accepts strictly closed enums and bounded integers.
        let validSync = #"{"type":"syncPiPStatus","activeKind":"agent","agentKind":"coding","phase":"running","pendingApprovals":0,"runningAgents":1,"ciPhase":"running","startedAtEpochSec":1735150000}"#
        XCTAssertEqual(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: validSync,
                frame: mainFrame,
                originGuard: originGuard
            ),
            .syncPiPStatus(PiPStatusSyncPayload(
                activeKind: .agent,
                agentKind: .coding,
                phase: .running,
                pendingApprovals: 0,
                runningAgents: 1,
                ciPhase: .running,
                startedAtEpochSec: 1_735_150_000
            ))
        )

        // Rejects any dynamic/sensitive fields (`title`, `prompt`, `command`, `terminalOutput`, `repo`, `branch`, `secret`).
        let forbiddenFields = ["title", "prompt", "command", "terminalOutput", "repo", "branch", "secret", "body"]
        for field in forbiddenFields {
            let json = #"{"type":"syncPiPStatus","activeKind":"agent","phase":"running","pendingApprovals":0,"runningAgents":1,""# + field + #"":"sensitive"}"#
            XCTAssertThrowsError(
                try BridgeMessageDecoder.decodeAndAuthorize(jsonString: json, frame: mainFrame, originGuard: originGuard),
                "Expected disallowedField(\(field)) for syncPiPStatus"
            ) { error in
                XCTAssertEqual(error as? BridgeMessageError, .disallowedField(field))
            }
        }

        // Fixed generic formatter labels strictly match PA-358 specification.
        let runningSnap = try XCTUnwrap(PiPStatusFormatter.snapshot(
            for: PiPStatusSyncPayload(
                activeKind: .agent,
                agentKind: .coding,
                phase: .running,
                pendingApprovals: 0,
                runningAgents: 1,
                startedAtEpochSec: 1_000
            ),
            nowEpochSec: 1_080
        ))
        XCTAssertEqual(runningSnap.headline, "Coding Agent · Running 1m 20s")
        XCTAssertEqual(runningSnap.tone, .running)

        let approvalSnap = try XCTUnwrap(PiPStatusFormatter.snapshot(
            for: PiPStatusSyncPayload(
                activeKind: .agent,
                agentKind: .coding,
                phase: .waitingApproval,
                pendingApprovals: 2,
                runningAgents: 1
            ),
            nowEpochSec: 1_100
        ))
        XCTAssertEqual(approvalSnap.headline, "Approval Needed")
        XCTAssertEqual(approvalSnap.subtitle, "2 approvals waiting")
        XCTAssertEqual(approvalSnap.tone, .approval)

        for (ciPhase, expectedHeadline, expectedTone): (PiPStatusPhase, String, PiPStatusTone) in [
            (.running, "CI Build · Running", .running),
            (.failed, "CI Build · Failed", .failed),
            (.passed, "CI Build · Passed", .passed),
        ] {
            let ciSnap = try XCTUnwrap(PiPStatusFormatter.snapshot(
                for: PiPStatusSyncPayload(
                    activeKind: .ci,
                    phase: ciPhase,
                    pendingApprovals: 0,
                    runningAgents: 0,
                    ciPhase: ciPhase
                ),
                nowEpochSec: 1_200
            ))
            XCTAssertEqual(ciSnap.headline, expectedHeadline)
            XCTAssertEqual(ciSnap.tone, expectedTone)
        }

        // Idle yields nil snapshot and tears down PiP immediately.
        XCTAssertNil(PiPStatusFormatter.snapshot(for: .idle, nowEpochSec: 1_200))

        var state = PiPStatusStateMachine(
            status: PiPStatusSyncPayload(activeKind: .ci, phase: .running, pendingApprovals: 0, runningAgents: 0, ciPhase: .running),
            isSupported: true,
            isAuthenticated: true,
            isLocked: false
        )
        XCTAssertTrue(state.setOptedIn(true))
        XCTAssertTrue(state.shouldRunPiP)
        state.applyStatus(.idle)
        XCTAssertFalse(state.shouldRunPiP)
        XCTAssertFalse(state.isOptedIn)

        // Logout immediately stops and wipes PiP.
        state.applyStatus(PiPStatusSyncPayload(activeKind: .agent, phase: .running, pendingApprovals: 0, runningAgents: 1))
        XCTAssertTrue(state.setOptedIn(true))
        XCTAssertFalse(state.isEffectivelyActive, "PiP must not report active before controller confirms start")
        XCTAssertTrue(state.markDidStart())
        XCTAssertTrue(state.isEffectivelyActive)

        state.setAuthenticated(false)
        XCTAssertFalse(state.shouldRunPiP)
        XCTAssertFalse(state.isPresenting)
        XCTAssertFalse(state.isEffectivelyActive)
        XCTAssertEqual(state.status, .idle)

        // Failed PiP start resets opt-in and never reports active.
        state.setAuthenticated(true)
        state.applyStatus(PiPStatusSyncPayload(activeKind: .agent, phase: .running, pendingApprovals: 0, runningAgents: 1))
        XCTAssertTrue(state.setOptedIn(true))
        XCTAssertFalse(state.isEffectivelyActive)
        state.markFailedToStart()
        XCTAssertFalse(state.isOptedIn)
        XCTAssertFalse(state.shouldRunPiP)
        XCTAssertFalse(state.isPresenting)
        XCTAssertFalse(state.isEffectivelyActive)

        // Locking mid-start causes `markDidStart()` to return false so runtime tears down immediately.
        XCTAssertTrue(state.setOptedIn(true))
        state.setLocked(true)
        XCTAssertFalse(state.markDidStart())
        XCTAssertFalse(state.isEffectivelyActive)
    }

    func testPA362OpenDiffViewerAndTerminalTrackpadBridgeMessagesAndDeepLinks() throws {
        // 1. Valid openDiffViewer payload.
        let decodedDiff = try BridgeMessageDecoder.decodeAndAuthorize(
            jsonString: #"{"type":"openDiffViewer","sessionId":"sess_42","hostId":"dev01","initialPath":"src/app.ts","kind":"session","initialTab":"diff"}"#,
            frame: mainFrame,
            originGuard: originGuard
        )
        XCTAssertEqual(
            decodedDiff,
            .openDiffViewer(DiffViewerOpenRequest(
                sessionId: "sess_42",
                hostId: "dev01",
                initialPath: "src/app.ts",
                kind: .session,
                initialTab: .diff
            ))
        )

        // Planner chat defaults to artifacts tab when initialTab omitted.
        let decodedPlanner = try BridgeMessageDecoder.decodeAndAuthorize(
            jsonString: #"{"type":"openDiffViewer","sessionId":"chat-9","kind":"planner"}"#,
            frame: mainFrame,
            originGuard: originGuard
        )
        XCTAssertEqual(
            decodedPlanner,
            .openDiffViewer(DiffViewerOpenRequest(
                sessionId: "chat-9",
                hostId: nil,
                initialPath: nil,
                kind: .plannerChat,
                initialTab: .artifacts
            ))
        )

        // Rejects disallowed fields, traversal paths, and invalid sessionId.
        XCTAssertThrowsError(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: #"{"type":"openDiffViewer","sessionId":"sess_42","autoSend":true}"#,
                frame: mainFrame,
                originGuard: originGuard
            )
        ) { err in
            XCTAssertEqual(err as? BridgeMessageError, .disallowedField("autoSend"))
        }
        XCTAssertThrowsError(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: #"{"type":"openDiffViewer","sessionId":"sess_42","initialPath":"../etc/passwd"}"#,
                frame: mainFrame,
                originGuard: originGuard
            )
        ) { err in
            XCTAssertEqual(err as? BridgeMessageError, .invalidField("initialPath"))
        }
        XCTAssertThrowsError(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: #"{"type":"openDiffViewer","sessionId":"../bad"}"#,
                frame: mainFrame,
                originGuard: originGuard
            )
        ) { err in
            XCTAssertEqual(err as? BridgeMessageError, .invalidField("sessionId"))
        }

        // 2. Valid setTerminalTrackpadMode payloads.
        XCTAssertEqual(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: #"{"type":"setTerminalTrackpadMode","enabled":true,"mode":"tmux-scroll"}"#,
                frame: mainFrame,
                originGuard: originGuard
            ),
            .setTerminalTrackpadMode(TerminalTrackpadModeRequest(enabled: true, mode: .tmuxScroll))
        )
        XCTAssertEqual(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: #"{"type":"setTerminalTrackpadMode","enabled":false}"#,
                frame: mainFrame,
                originGuard: originGuard
            ),
            .setTerminalTrackpadMode(TerminalTrackpadModeRequest(enabled: false, mode: .arrows))
        )
        XCTAssertThrowsError(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: #"{"type":"setTerminalTrackpadMode","enabled":"yes"}"#,
                frame: mainFrame,
                originGuard: originGuard
            )
        ) { err in
            XCTAssertEqual(err as? BridgeMessageError, .invalidField("enabled"))
        }
        XCTAssertThrowsError(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: #"{"type":"setTerminalTrackpadMode","enabled":true,"mode":"invalid"}"#,
                frame: mainFrame,
                originGuard: originGuard
            )
        ) { err in
            XCTAssertEqual(err as? BridgeMessageError, .invalidField("mode"))
        }

        // 3. Origin-checked terminal macro bar visibility script.
        let origin = try XCTUnwrap(Origin(urlString: "https://hub.example.com"))
        let macroScript = try XCTUnwrap(BridgeJSON.makeTerminalMacroBarVisibilityScript(visible: true, allowedOrigin: origin))
        let encodedOrigin = try XCTUnwrap(BridgeJSON.encodeForJavaScript(origin.serialized))
        XCTAssertTrue(macroScript.contains("window.location.origin !== \(encodedOrigin)"))
        XCTAssertTrue(macroScript.contains("dataset.nativeMacroBar = 'visible'"))

        // 4. Deep link `pocketagent://diff?...` parsing & validation (including optional transport).
        let diffURL = try XCTUnwrap(URL(string: "pocketagent://diff?session=sess_42&host=dev01&path=src/index.ts&tab=diff&transport=terminal"))
        XCTAssertEqual(
            PocketAgentDeepLink.parse(diffURL),
            .openDiffViewer(DiffViewerOpenRequest(
                sessionId: "sess_42",
                hostId: "dev01",
                initialPath: "src/index.ts",
                kind: .session,
                initialTab: .diff,
                transport: .terminal
            ))
        )
        let badDiffURL = try XCTUnwrap(URL(string: "pocketagent://diff?session=sess_42&path=../secret"))
        XCTAssertNil(PocketAgentDeepLink.parse(badDiffURL))
        let badTransportURL = try XCTUnwrap(URL(string: "pocketagent://diff?session=sess_42&transport=bogus"))
        XCTAssertNil(PocketAgentDeepLink.parse(badTransportURL))

        // 5. Bridge `openDiffViewer` transport validation & FleetSessionItem propagation.
        XCTAssertEqual(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: #"{"type":"openDiffViewer","sessionId":"sess_42","transport":"terminal"}"#,
                frame: mainFrame,
                originGuard: originGuard
            ),
            .openDiffViewer(DiffViewerOpenRequest(
                sessionId: "sess_42",
                kind: .session,
                initialTab: .diff,
                transport: .terminal
            ))
        )
        XCTAssertThrowsError(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: #"{"type":"openDiffViewer","sessionId":"sess_42","transport":"invalid"}"#,
                frame: mainFrame,
                originGuard: originGuard
            )
        ) { err in
            XCTAssertEqual(err as? BridgeMessageError, .invalidField("transport"))
        }

        let terminalFleetItem = FleetSessionItem(
            sessionID: "term-9",
            title: "Shell",
            agent: "shell",
            agentDisplayName: "Shell",
            cwd: "/tmp/repo",
            workspaceLabel: "/tmp/repo",
            transport: .terminal,
            status: "running",
            isLive: true,
            isBusy: false
        )
        XCTAssertEqual(terminalFleetItem.diffViewerRequest?.transport, .terminal)
        let structuredFleetItem = FleetSessionItem(
            sessionID: "claude-9",
            title: "Claude",
            agent: "claude",
            agentDisplayName: "Claude",
            cwd: "/tmp/repo",
            workspaceLabel: "/tmp/repo",
            transport: .structured,
            status: "running",
            isLive: true,
            isBusy: false
        )
        XCTAssertEqual(structuredFleetItem.diffViewerRequest?.transport, .structured)
    }

    func testOpenNativePdfInkValidationAndOriginGuardPA355() throws {
        let originGuard = try XCTUnwrap(OriginGuard(allowedURLString: "https://hub.example.com"))
        let mainFrame = BridgeFrameContext(
            securityOriginScheme: "https",
            securityOriginHost: "hub.example.com",
            securityOriginPort: 443,
            isMainFrame: true,
            frameURL: URL(string: "https://hub.example.com/#/notes/v1")
        )
        let subFrame = BridgeFrameContext(
            securityOriginScheme: "https",
            securityOriginHost: "hub.example.com",
            securityOriginPort: 443,
            isMainFrame: false,
            frameURL: URL(string: "https://hub.example.com/embed")
        )

        let decoded = try BridgeMessageDecoder.decodeAndAuthorize(
            jsonString: #"{"type":"openNativePdfInk","requestId":"pdfink_42","pdfUrl":"/api/doc-workspaces/v1/files/download?path=raw%2Fpaper.pdf&inline=1","title":"arXiv Paper","initialPage":2,"drawingPolicy":"pencilOnly","vaultId":"v1","notebookPath":"Papers/Paper.ink.md"}"#,
            frame: mainFrame,
            originGuard: originGuard
        )
        XCTAssertEqual(decoded.kind, .openNativePdfInk)
        XCTAssertEqual(
            decoded,
            .openNativePdfInk(NativePdfInkRequest(
                requestId: "pdfink_42",
                pdfUrl: "https://hub.example.com/api/doc-workspaces/v1/files/download?path=raw%2Fpaper.pdf&inline=1",
                title: "arXiv Paper",
                initialPage: 2,
                drawingPolicy: .pencilOnly,
                allowAnnotations: true,
                vaultId: "v1",
                notebookPath: "Papers/Paper.ink.md"
            ))
        )

        // Subframe and cross-origin pdfUrl are rejected.
        XCTAssertThrowsError(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: #"{"type":"openNativePdfInk","requestId":"pdfink_43","pdfUrl":"/paper.pdf"}"#,
                frame: subFrame,
                originGuard: originGuard
            )
        ) { err in
            XCTAssertEqual(err as? BridgeMessageError, .subframeRejected)
        }
        XCTAssertThrowsError(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: #"{"type":"openNativePdfInk","requestId":"pdfink_44","pdfUrl":"https://attacker.example/paper.pdf"}"#,
                frame: mainFrame,
                originGuard: originGuard
            )
        ) { err in
            XCTAssertEqual(err as? BridgeMessageError, .unauthorizedOrigin)
        }
    }
}
