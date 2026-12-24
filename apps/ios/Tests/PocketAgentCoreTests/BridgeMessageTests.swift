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
}
