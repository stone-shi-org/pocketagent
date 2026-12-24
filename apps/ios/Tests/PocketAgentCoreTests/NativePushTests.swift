import XCTest
@testable import PocketAgentCore

final class NativePushTests: XCTestCase {
    private let sampleTokenHex = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f"

    func testTokenHexEncodingAndValidation() {
        XCTAssertEqual(NativePushTokenEncoder.hexString(from: Data()), "")
        let bytes = Data((0..<32).map(UInt8.init))
        let encoded = NativePushTokenEncoder.hexString(from: bytes)
        XCTAssertEqual(encoded, sampleTokenHex)
        XCTAssertEqual(encoded.count, 64)
        XCTAssertTrue(NativePushTokenEncoder.isValidHexToken(encoded))
        XCTAssertTrue(NativePushTokenEncoder.isValidHexToken(encoded.uppercased()))

        // Leading zero preserved.
        XCTAssertEqual(NativePushTokenEncoder.hexString(from: Data([0x00, 0x0a, 0xff])), "000aff")

        // Invalid tokens rejected.
        XCTAssertFalse(NativePushTokenEncoder.isValidHexToken("deadbeef")) // too short
        XCTAssertFalse(NativePushTokenEncoder.isValidHexToken(sampleTokenHex + "a")) // odd length
        XCTAssertFalse(NativePushTokenEncoder.isValidHexToken(String(repeating: "z", count: 64))) // non-hex
        XCTAssertFalse(NativePushTokenEncoder.isValidHexToken(String(repeating: "a", count: 514))) // too long
    }

    func testRegisterAndUnregisterWirePayloadsMatchProtocol() throws {
        let reg = NativePushRegisterRequest(
            deviceToken: sampleTokenHex.uppercased(),
            environment: .production,
            bundleId: "com.shifamily.pocketagent",
            relayUrl: "https://relay.example.com/v1/apns"
        )
        let data = try JSONEncoder().encode(reg)
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        XCTAssertEqual(json["platform"] as? String, "ios")
        XCTAssertEqual(json["deviceToken"] as? String, sampleTokenHex)
        XCTAssertEqual(json["environment"] as? String, "production")
        XCTAssertEqual(json["bundleId"] as? String, "com.shifamily.pocketagent")
        XCTAssertEqual(json["relayUrl"] as? String, "https://relay.example.com/v1/apns")

        let decodedReg = try JSONDecoder().decode(NativePushRegisterRequest.self, from: data)
        XCTAssertEqual(decodedReg, reg)

        let unreg = NativePushUnregisterRequest(deviceToken: sampleTokenHex.uppercased())
        let unregData = try JSONEncoder().encode(unreg)
        let unregJSON = try XCTUnwrap(JSONSerialization.jsonObject(with: unregData) as? [String: Any])
        XCTAssertEqual(unregJSON["platform"] as? String, "ios")
        XCTAssertEqual(unregJSON["deviceToken"] as? String, sampleTokenHex)
        XCTAssertEqual(unregJSON.count, 2)
    }

    func testApprovalCategoryEnforcesAuthenticationRequiredOnAllowAndDeny() throws {
        XCTAssertEqual(ApprovalCategorySpec.categoryIdentifier, "APPROVAL_CATEGORY")
        let byID = Dictionary(uniqueKeysWithValues: ApprovalCategorySpec.actions.map { ($0.identifier, $0) })

        let allow = try XCTUnwrap(byID[NotificationIdentifiers.allowAction])
        XCTAssertEqual(allow.title, "Allow")
        XCTAssertTrue(allow.authenticationRequired, "Allow MUST require Face ID / Touch ID / passcode")
        XCTAssertFalse(allow.destructive)
        XCTAssertFalse(allow.foreground, "Allow runs directly from lock screen via URLSession")

        let deny = try XCTUnwrap(byID[NotificationIdentifiers.denyAction])
        XCTAssertEqual(deny.title, "Deny")
        XCTAssertTrue(deny.authenticationRequired, "Deny MUST require Face ID / Touch ID / passcode")
        XCTAssertTrue(deny.destructive)
        XCTAssertFalse(deny.foreground, "Deny runs directly from lock screen via URLSession")

        let open = try XCTUnwrap(byID[NotificationIdentifiers.openAction])
        XCTAssertEqual(open.title, "Open")
        XCTAssertTrue(open.foreground)
    }

    func testNotificationDeepLinkRoutingAndApprovalTargets() {
        // Standalone session approval
        let standalone = NotificationRoutingPayload(userInfo: [
            "url": "/#/s/sess-123",
            "kind": "approval",
            "sessionId": "sess-123",
            "approvalId": "perm-9",
        ])
        XCTAssertEqual(standalone.resolveHashRoute(), "#/s/sess-123")
        XCTAssertEqual(
            standalone.resolveApprovalTarget(),
            .session(sessionID: "sess-123", approvalID: "perm-9", hostID: nil)
        )
        XCTAssertEqual(
            standalone.resolveApprovalTarget()?.endpointPath(),
            "/api/sessions/sess-123/permissions/perm-9"
        )
        XCTAssertEqual(standalone.resolveApprovalTarget()?.requestBody(allow: true), ["decision": "allow"])
        XCTAssertEqual(standalone.resolveApprovalTarget()?.requestBody(allow: false), ["decision": "deny"])
        XCTAssertEqual(standalone.resolveApprovalTarget()?.expectsStreamingResponse, false)

        // Hub non-default host session approval (rewritten URL)
        let hubRemote = NotificationRoutingPayload(userInfo: [
            "url": "/#/h/mac02/s/sess-77",
            "kind": "approval",
            "hostId": "mac02",
            "sessionId": "sess-77",
            "approvalId": "perm-44",
        ])
        XCTAssertEqual(hubRemote.resolveHashRoute(), "#/h/mac02/s/sess-77")
        let hubTarget = hubRemote.resolveApprovalTarget()
        XCTAssertEqual(hubTarget, .session(sessionID: "sess-77", approvalID: "perm-44", hostID: "mac02"))
        XCTAssertEqual(hubTarget?.endpointPath(), "/h/mac02/api/sessions/sess-77/permissions/perm-44")

        // Hub default host: URL is bare `/#/s/...` while `hostId` is provided in metadata
        let hubDefault = NotificationRoutingPayload(userInfo: [
            "url": "/#/s/sess-1",
            "kind": "approval",
            "hostId": "dev01",
            "sessionId": "sess-1",
            "approvalId": "perm-1",
        ])
        XCTAssertEqual(hubDefault.resolveHashRoute(), "#/h/dev01/s/sess-1")
        XCTAssertEqual(
            hubDefault.resolveApprovalTarget()?.endpointPath(),
            "/h/dev01/api/sessions/sess-1/permissions/perm-1"
        )

        // Planner chat approval uses planner endpoint and `allow_once`
        let planner = NotificationRoutingPayload(userInfo: [
            "url": "/#/h/dev02/planner/chat-8",
            "kind": "approval",
            "hostId": "dev02",
            "approvalId": "ap-12",
        ])
        let plannerTarget = planner.resolveApprovalTarget()
        XCTAssertEqual(plannerTarget, .planner(chatID: "chat-8", approvalID: "ap-12", hostID: "dev02"))
        XCTAssertEqual(plannerTarget?.endpointPath(), "/h/dev02/api/planner/chats/chat-8/approvals/ap-12")
        XCTAssertEqual(plannerTarget?.requestBody(allow: true), ["decision": "allow_once"])
        XCTAssertEqual(plannerTarget?.requestBody(allow: false), ["decision": "deny"])
        XCTAssertEqual(plannerTarget?.expectsStreamingResponse, true)

        // Browser handoff never becomes a binary Allow/Deny target
        let browserHelp = NotificationRoutingPayload(userInfo: [
            "url": "/#/browser/b-1",
            "kind": "browser-help",
            "approvalId": "should-ignore",
        ])
        XCTAssertNil(browserHelp.resolveApprovalTarget())

        // Missing approvalId (e.g. local fallback or AskUserQuestion) yields nil target -> never auto-approves
        let noApprovalID = NotificationRoutingPayload(userInfo: [
            "url": "/#/s/sess-1",
            "kind": "approval",
        ])
        XCTAssertNil(noApprovalID.resolveApprovalTarget())

        // Fallback URL construction when `url` is root `/` but `sessionId` & `hostId` exist
        let fallback = NotificationRoutingPayload(userInfo: [
            "url": "/",
            "hostId": "dev03",
            "sessionId": "sess-99",
        ])
        XCTAssertEqual(fallback.resolveHashRoute(), "#/h/dev03/s/sess-99")

        // Cross-origin and unsafe URLs rejected
        let allowed = Origin(urlString: "https://hub.example.com")
        let crossOrigin = NotificationRoutingPayload(userInfo: [
            "url": "https://evil.example.com/#/s/1",
            "origin": "https://hub.example.com",
        ])
        XCTAssertNil(crossOrigin.resolveHashRoute(allowedOrigin: allowed))

        let traversal = NotificationRoutingPayload(userInfo: [
            "url": "/#/s/../../etc/passwd",
        ])
        XCTAssertNil(traversal.resolveHashRoute())

        // Path traversal / slash in approvalId rejected
        let badID = NotificationRoutingPayload(userInfo: [
            "url": "/#/s/sess-1",
            "approvalId": "../admin/restart",
        ])
        XCTAssertNil(badID.approvalID)
        XCTAssertNil(badID.resolveApprovalTarget())
    }

    func testCookieFilterIsolatesOriginsAndSessionNames() throws {
        func makeCookie(name: String, value: String, domain: String, path: String = "/", secure: Bool = true, expires: Date? = nil) throws -> HTTPCookie {
            var props: [HTTPCookiePropertyKey: Any] = [
                .name: name,
                .value: value,
                .domain: domain,
                .path: path,
            ]
            if secure { props[.secure] = "TRUE" }
            if let expires { props[.expires] = expires }
            return try XCTUnwrap(HTTPCookie(properties: props))
        }

        let hubCookie = try makeCookie(name: "pocketagent_hub_sid", value: "hub-secret", domain: "hub.example.com", secure: true)
        let otherCookie = try makeCookie(name: "pocketagent_sid", value: "other-secret", domain: "other.example.com", secure: true)
        let unrelatedCookie = try makeCookie(name: "theme", value: "light", domain: "hub.example.com", secure: false)
        let expiredCookie = try makeCookie(name: "pocketagent_sid", value: "old", domain: "hub.example.com", secure: true, expires: Date(timeIntervalSinceNow: -60))
        let all = [hubCookie, otherCookie, unrelatedCookie, expiredCookie]

        let httpsHub = try XCTUnwrap(URL(string: "https://hub.example.com/api/push/native/register"))
        let header = NativePushCookieFilter.cookieHeader(from: all, for: httpsHub)
        XCTAssertEqual(header, "pocketagent_hub_sid=hub-secret")

        // Secure cookie must never be attached to plain HTTP.
        let httpHub = try XCTUnwrap(URL(string: "http://hub.example.com/api/push/native/register"))
        XCTAssertNil(NativePushCookieFilter.cookieHeader(from: all, for: httpHub))
    }

    func testRequestBuilderOmitsOriginAndDisablesSharedCookieJar() throws {
        let req = try XCTUnwrap(NativePushRequestBuilder.approvalDecisionRequest(
            baseURLString: "https://hub.example.com/",
            target: .session(sessionID: "s-1", approvalID: "p-1", hostID: "dev01"),
            allow: false,
            cookieHeader: "pocketagent_hub_sid=abc"
        ))
        XCTAssertEqual(req.url?.absoluteString, "https://hub.example.com/h/dev01/api/sessions/s-1/permissions/p-1")
        XCTAssertEqual(req.httpMethod, "POST")
        XCTAssertFalse(req.httpShouldHandleCookies)
        XCTAssertNil(req.value(forHTTPHeaderField: "Origin"))
        XCTAssertEqual(req.value(forHTTPHeaderField: "Cookie"), "pocketagent_hub_sid=abc")
        XCTAssertEqual(req.value(forHTTPHeaderField: "Content-Type"), "application/json")
    }

    func testSetAuthenticatedBridgeMessageDecoding() throws {
        let guardObj = try XCTUnwrap(OriginGuard(allowedURLString: "https://hub.example.com"))
        let mainFrame = BridgeFrameContext(
            securityOriginScheme: "https",
            securityOriginHost: "hub.example.com",
            securityOriginPort: 0,
            isMainFrame: true,
            frameURL: URL(string: "https://hub.example.com/#/")
        )
        XCTAssertEqual(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: #"{"type":"setAuthenticated","authenticated":true}"#,
                frame: mainFrame,
                originGuard: guardObj
            ),
            .setAuthenticated(true)
        )
        XCTAssertEqual(
            try BridgeMessageDecoder.decodeAndAuthorize(
                jsonString: #"{"type":"setAuthenticated","authenticated":false}"#,
                frame: mainFrame,
                originGuard: guardObj
            ),
            .setAuthenticated(false)
        )
        XCTAssertThrowsError(
            try BridgeMessageDecoder.decode(jsonString: #"{"type":"setAuthenticated","authenticated":"yes"}"#, originGuard: guardObj)
        ) { error in
            XCTAssertEqual(error as? BridgeMessageError, .invalidField("authenticated"))
        }
    }
}
