import Foundation
import Testing
@testable import PocketAgentCore

@Suite("RouteHandoffQR Zero-Secret Validation (PA-397)")
struct RouteHandoffQRTests {
    @Test("Builds and parses valid zero-secret pocketagent://handoff route QR links")
    func buildAndParseValidRouteQRs() throws {
        let profile = try ServerProfile(
            name: "Home Hub",
            urlString: "https://hub.example.com:8443",
            kind: .hub
        )

        let built = try RouteHandoffQRBuilder.build(
            profile: profile,
            hashRoute: "#/h/mac-mini/s/sess_abc123"
        ).get()
        #expect(built.normalizedOriginString == "https://hub.example.com:8443")
        #expect(built.hashRoute == "#/h/mac-mini/s/sess_abc123")
        #expect(built.uriString.hasPrefix("pocketagent://handoff?"))

        let reparsed = try RouteHandoffQRParser.parse(built.uriString).get()
        #expect(reparsed == built)

        // DeepLink integration parses into `.handoffRoute`.
        let parsedURL = try #require(URL(string: built.uriString))
        #expect(PocketAgentDeepLink.parse(parsedURL) == .handoffRoute(built))

        // Allowed closed non-secret route query params (`date=today`, `tab=diff`).
        let dailyNote = try RouteHandoffQRBuilder.build(
            profile: profile,
            hashRoute: "#/notes/vault-1?date=today"
        ).get()
        #expect(dailyNote.hashRoute == "#/notes/vault-1?date=today")

        // Diff viewer builder produces opaque session/planner routes.
        let diffReq = DiffViewerOpenRequest(sessionId: "sess_99", hostId: "workbox", kind: .session)
        let diffQR = try RouteHandoffQRBuilder.buildForDiff(profile: profile, request: diffReq).get()
        #expect(diffQR.hashRoute == "#/h/workbox/s/sess_99")
    }

    @Test("Extracts strictly origin + opaque fragment from currentURL and rejects off-origin or /code/")
    func buildFromCurrentURLGuardsOriginAndCodeServer() throws {
        let profile = try ServerProfile(name: "Box", urlString: "https://box.example.com")

        // Same-origin SPA URL with outer query string strips outer query and keeps only origin + fragment.
        let spaURL = try #require(URL(string: "https://box.example.com/?ignored=1#/planner/chat_42"))
        let built = try RouteHandoffQRBuilder.build(fromCurrentURL: spaURL, profile: profile).get()
        #expect(built.normalizedOriginString == "https://box.example.com")
        #expect(built.hashRoute == "#/planner/chat_42")

        // Off-origin URL is refused.
        let evilURL = try #require(URL(string: "https://evil.example.com/#/planner/chat_42"))
        #expect(RouteHandoffQRBuilder.build(fromCurrentURL: evilURL, profile: profile) == .failure(.originMismatch))

        // `/code/` URL is refused.
        let codeURL = try #require(URL(string: "https://box.example.com/code/workspace"))
        #expect(RouteHandoffQRBuilder.build(fromCurrentURL: codeURL, profile: profile) == .failure(.invalidRoute))
    }

    @Test("Rejects tokens, cookies, credentials, prompts, and secret query parameters")
    func rejectsSecretsAndDisallowedParameters() {
        let maliciousCases: [(String, RouteHandoffQRError)] = [
            // Token query parameter
            (
                "pocketagent://handoff?url=https%3A%2F%2Fhub.example.com&route=%23%2Fs%2F1&token=secret123",
                .secretDetected
            ),
            // Cookie query parameter
            (
                "pocketagent://handoff?url=https%3A%2F%2Fhub.example.com&route=%23%2Fs%2F1&cookie=pocketagent_sid%3Dabc",
                .secretDetected
            ),
            // Prompt query parameter
            (
                "pocketagent://handoff?url=https%3A%2F%2Fhub.example.com&route=%23%2Fs%2F1&prompt=rm+-rf",
                .secretDetected
            ),
            // Secret query embedded inside hash route
            (
                "pocketagent://handoff?url=https%3A%2F%2Fhub.example.com&route=%23%2Fs%2F1%3Ftoken%3Dabc123",
                .secretDetected
            ),
            // Cookie string inside hash route
            (
                "pocketagent://handoff?url=https%3A%2F%2Fhub.example.com&route=%23%2Fs%2Fpocketagent_sid%3Ddeadbeef",
                .secretDetected
            ),
            // Scoped PocketAgent token embedded in route segment
            (
                "pocketagent://handoff?url=https%3A%2F%2Fhub.example.com&route=%23%2Fs%2Fpah_1234567890abcdef",
                .secretDetected
            ),
            // Embedded userinfo credentials in origin
            (
                "pocketagent://handoff?url=https%3A%2F%2Fadmin%3Apass%40hub.example.com&route=%23%2F",
                .embeddedCredentials
            ),
            // Non-origin server URL with path
            (
                "pocketagent://handoff?url=https%3A%2F%2Fhub.example.com%2Fapi%2Fauth&route=%23%2F",
                .nonOriginURL
            ),
            // Outer URL fragment outside route param
            (
                "pocketagent://handoff?url=https%3A%2F%2Fhub.example.com&route=%23%2F#leaked",
                .fragmentNotAllowed
            ),
            // Arbitrary disallowed query parameter
            (
                "pocketagent://handoff?url=https%3A%2F%2Fhub.example.com&route=%23%2F&foo=bar",
                .disallowedQueryParameter("foo")
            ),
            // Disallowed query inside hash route
            (
                "pocketagent://handoff?url=https%3A%2F%2Fhub.example.com&route=%23%2Fnotes%2Fv1%3Fcustom%3D1",
                .disallowedRouteQueryParameter("custom")
            ),
            // `/code/` route rejected
            (
                "pocketagent://handoff?url=https%3A%2F%2Fhub.example.com&route=%23%2Fcode%2Fsecret",
                .invalidRoute
            ),
            // Path traversal rejected
            (
                "pocketagent://handoff?url=https%3A%2F%2Fhub.example.com&route=%23%2Fs%2F..%2Fetc",
                .invalidRoute
            ),
        ]

        for (uri, expectedError) in maliciousCases {
            let result = RouteHandoffQRParser.parse(uri)
            #expect(result == .failure(expectedError), "URI should have failed with \(expectedError): \(uri)")
            if let url = URL(string: uri) {
                #expect(PocketAgentDeepLink.parse(url) == nil)
            }
        }
    }

    @Test("AppLockPolicy defers incoming handoffRoute links and blocks QR presentation while locked")
    func appLockPolicyForRouteHandoffQR() throws {
        let origin = try #require(Origin(urlString: "https://hub.example.com"))
        let payload = RouteHandoffQRPayload(origin: origin, hashRoute: "#/s/sess_1")
        let link = PocketAgentDeepLink.handoffRoute(payload)

        #expect(AppLockPolicy.evaluate(deepLink: link, isLocked: true) == .deferUntilUnlocked)
        #expect(AppLockPolicy.evaluate(deepLink: link, isLocked: false) == .allow)
        #expect(AppLockPolicy.allowsRouteHandoffQR(isLocked: true) == false)
        #expect(AppLockPolicy.allowsRouteHandoffQR(isLocked: false) == true)
    }
}
