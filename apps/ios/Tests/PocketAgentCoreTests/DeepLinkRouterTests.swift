import XCTest
@testable import PocketAgentCore

final class DeepLinkRouterTests: XCTestCase {
    func testParsesPocketAgentURLSchemes() {
        XCTAssertEqual(
            PocketAgentDeepLink.parse(URL(string: "pocketagent://switch")!),
            .openSwitcher
        )
        XCTAssertEqual(
            PocketAgentDeepLink.parse(URL(string: "pocketagent://open")!),
            .openSwitcher
        )
        XCTAssertEqual(
            PocketAgentDeepLink.parse(URL(string: "pocketagent://agents")!),
            .quickAction(.openAgents, hostID: nil)
        )
        XCTAssertEqual(
            PocketAgentDeepLink.parse(URL(string: "pocketagent://agents?host=dev02")!),
            .quickAction(.openAgents, hostID: "dev02")
        )
        XCTAssertEqual(
            PocketAgentDeepLink.parse(URL(string: "pocketagent://quick-capture")!),
            .quickAction(.quickCapture, hostID: nil)
        )
        XCTAssertEqual(
            PocketAgentDeepLink.parse(URL(string: "pocketagent://ink")!),
            .quickAction(.openInkNotebook, hostID: nil)
        )
        XCTAssertEqual(
            PocketAgentDeepLink.parse(URL(string: "pocketagent://open?route=agents")!),
            .quickAction(.openAgents, hostID: nil)
        )
        XCTAssertEqual(
            PocketAgentDeepLink.parse(URL(string: "pocketagent://open?route=%23%2Fs%2Fabc123&host=dev02")!),
            .openRoute(rawRoute: "#/s/abc123", hostID: "dev02")
        )
        XCTAssertEqual(
            PocketAgentDeepLink.parse(URL(string: "pocketagent://connect?url=https%3A%2F%2Fhub.example.com%2F&name=Home")!),
            .prefillServer(urlString: "https://hub.example.com", name: "Home")
        )
        XCTAssertNil(PocketAgentDeepLink.parse(URL(string: "pocketagent://unknown")!))
        XCTAssertNil(PocketAgentDeepLink.parse(URL(string: "https://hub.example.com")!))
    }

    func testResolvesOpenAgentsForStandaloneVsHub() {
        let standalone = DeepLinkContext(serverKind: .standalone)
        XCTAssertEqual(
            DeepLinkRouter.resolve(action: .openAgents, context: standalone),
            ResolvedRoute(hashRoute: "#/agents")
        )

        let hub = DeepLinkContext(serverKind: .hub)
        XCTAssertEqual(
            DeepLinkRouter.resolve(action: .openAgents, context: hub),
            ResolvedRoute(hashRoute: "#/hub/agents")
        )

        // Explicit host scopes to `#/h/<id>/agents` even on a Hub.
        XCTAssertEqual(
            DeepLinkRouter.resolve(action: .openAgents, context: hub, hostID: "dev02"),
            ResolvedRoute(hashRoute: "#/h/dev02/agents")
        )

        // Unknown server kind falls back safely to standalone `#/agents`.
        XCTAssertEqual(
            DeepLinkRouter.resolve(action: .openAgents, context: DeepLinkContext(serverKind: .unknown)),
            ResolvedRoute(hashRoute: "#/agents")
        )
    }

    func testResolvesQuickCaptureAction() {
        let standalone = DeepLinkContext(serverKind: .standalone)
        XCTAssertEqual(
            DeepLinkRouter.resolve(action: .quickCapture, context: standalone),
            ResolvedRoute(hashRoute: "#/", action: .quickCapture)
        )

        let hub = DeepLinkContext(serverKind: .hub)
        XCTAssertEqual(
            DeepLinkRouter.resolve(action: .quickCapture, context: hub, hostID: "alpha"),
            ResolvedRoute(hashRoute: "#/h/alpha", action: .quickCapture)
        )
    }

    func testResolvesInkNotebookWithAndWithoutLastVisitedRoute() {
        let empty = DeepLinkContext(serverKind: .standalone, lastInkBreakoutHash: nil)
        XCTAssertEqual(
            DeepLinkRouter.resolve(action: .openInkNotebook, context: empty),
            ResolvedRoute(hashRoute: "#/", prefersNewWindowOnIPad: false)
        )

        let withLast = DeepLinkContext(
            serverKind: .hub,
            lastInkBreakoutHash: "#/h/alpha/breakout/ink/v-1/Daily.ink.md?page=3"
        )
        XCTAssertEqual(
            DeepLinkRouter.resolve(action: .openInkNotebook, context: withLast),
            ResolvedRoute(
                hashRoute: "#/h/alpha/breakout/ink/v-1/Daily.ink.md?page=3",
                prefersNewWindowOnIPad: true
            )
        )

        // Host override swaps the host prefix while preserving the notebook path.
        XCTAssertEqual(
            DeepLinkRouter.resolve(action: .openInkNotebook, context: withLast, hostID: "beta"),
            ResolvedRoute(
                hashRoute: "#/h/beta/breakout/ink/v-1/Daily.ink.md?page=3",
                prefersNewWindowOnIPad: true
            )
        )

        // Non-ink stored hashes are ignored.
        let nonInk = DeepLinkContext(serverKind: .standalone, lastInkBreakoutHash: "#/settings")
        XCTAssertEqual(
            DeepLinkRouter.resolve(action: .openInkNotebook, context: nonInk),
            ResolvedRoute(hashRoute: "#/", prefersNewWindowOnIPad: false)
        )
    }

    func testNormalizesRoutesAndBreakoutAliases() {
        let standalone = DeepLinkContext(serverKind: .standalone)
        let hub = DeepLinkContext(serverKind: .hub, defaultHostID: "alpha")

        XCTAssertEqual(
            DeepLinkRouter.resolve(rawRoute: "/#/s/sess-1?turn=2", context: standalone),
            ResolvedRoute(hashRoute: "#/s/sess-1?turn=2")
        )
        XCTAssertEqual(
            DeepLinkRouter.resolve(rawRoute: "s/sess-1", context: hub, hostID: "dev02"),
            ResolvedRoute(hashRoute: "#/h/dev02/s/sess-1")
        )
        // Hub global routes never acquire a `#/h/<id>` prefix.
        XCTAssertEqual(
            DeepLinkRouter.resolve(rawRoute: "#/hub/templates", context: hub, hostID: "dev02"),
            ResolvedRoute(hashRoute: "#/hub/templates")
        )
        // Explicit `#/h/<id>` inside the route is preserved and not double-prefixed.
        XCTAssertEqual(
            DeepLinkRouter.resolve(rawRoute: "#/h/dev03/planner", context: hub, hostID: "dev02"),
            ResolvedRoute(hashRoute: "#/h/dev03/planner")
        )
        // Legacy breakout aliases normalize to `useHashRoute.ts` canonical paths.
        XCTAssertEqual(
            DeepLinkRouter.resolve(rawRoute: "#/notes-breakout/v-1/Plan.md", context: standalone),
            ResolvedRoute(hashRoute: "#/breakout/notes/v-1/Plan.md", prefersNewWindowOnIPad: true)
        )
        XCTAssertEqual(
            DeepLinkRouter.resolve(rawRoute: "#/h/dev02/ink-breakout/v-1/Sketch.ink.md", context: hub),
            ResolvedRoute(hashRoute: "#/h/dev02/breakout/ink/v-1/Sketch.ink.md", prefersNewWindowOnIPad: true)
        )
        // Canonical breakout routes flag prefersNewWindowOnIPad.
        XCTAssertEqual(
            DeepLinkRouter.resolve(rawRoute: "#/breakout/ink/v-1/Daily.ink.md", context: standalone),
            ResolvedRoute(hashRoute: "#/breakout/ink/v-1/Daily.ink.md", prefersNewWindowOnIPad: true)
        )
    }

    func testRejectsUnsafeRoutesAndExternalSchemes() {
        let ctx = DeepLinkContext(serverKind: .standalone)
        let invalid = [
            "",
            "   ",
            "https://evil.example.com/#/agents",
            "http://evil.example.com",
            "javascript:alert(1)",
            "#javascript:alert(1)",
            "data:text/html,<script>",
            "file:///etc/passwd",
            "//evil.example.com/agents",
            "#//evil.example.com/agents",
            "/../etc/passwd",
            "#/s/abc\\def",
            "#/s/abc\ndef",
        ]
        for raw in invalid {
            XCTAssertNil(DeepLinkRouter.resolve(rawRoute: raw, context: ctx), "Expected nil for \(raw)")
        }
    }

    func testResolvesFullDeepLinkURLs() {
        let hub = DeepLinkContext(serverKind: .hub)
        XCTAssertEqual(
            DeepLinkRouter.resolve(url: URL(string: "pocketagent://open?route=agents")!, context: hub),
            ResolvedRoute(hashRoute: "#/hub/agents")
        )
        XCTAssertEqual(
            DeepLinkRouter.resolve(
                url: URL(string: "pocketagent://open?route=%23%2Fh%2Fnode1%2Fnotes%2Fv1%2FDoc.md%3Fingest%3D1")!,
                context: hub
            ),
            ResolvedRoute(hashRoute: "#/h/node1/notes/v1/Doc.md?ingest=1")
        )
        XCTAssertNil(DeepLinkRouter.resolve(url: URL(string: "pocketagent://switch")!, context: hub))
    }

    func testLastRouteStoreRecordsInkAndHostPerProfile() {
        let suiteName = "DeepLinkRouterTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let store = LastRouteStore(defaults: defaults)
        let profileA = UUID()
        let profileB = UUID()

        store.record(url: URL(string: "https://hub.example.com/#/settings")!, for: profileA)
        XCTAssertNil(store.lastInkBreakoutHash(for: profileA))

        store.record(url: URL(string: "https://hub.example.com/#/h/dev02/breakout/ink/v1/Daily.ink.md")!, for: profileA)
        XCTAssertEqual(store.lastInkBreakoutHash(for: profileA), "#/h/dev02/breakout/ink/v1/Daily.ink.md")
        XCTAssertEqual(store.lastHostID(for: profileA), "dev02")
        XCTAssertNil(store.lastInkBreakoutHash(for: profileB))
    }

    func testURLRoutingPolicyForIPadIPhoneAndExternalLinks() throws {
        let guardObj = try XCTUnwrap(OriginGuard(allowedURLString: "https://hub.example.com"))
        let breakout = URL(string: "https://hub.example.com/#/breakout/notes/v1/Note.md")!
        let codeServer = URL(string: "https://hub.example.com/code/?folder=/tmp")!
        let sameOriginRegular = URL(string: "https://hub.example.com/#/agents")!
        let external = URL(string: "https://docs.apple.com/swift")!
        let mailto = URL(string: "mailto:ops@example.com")!
        let jsURL = URL(string: "javascript:alert(1)")!

        // iPad (multi-window): all same-origin new-window requests open a new scene.
        XCTAssertEqual(
            URLRoutingPolicy.classifyNewWindow(url: breakout, originGuard: guardObj, supportsMultipleScenes: true),
            .openNewScene(breakout)
        )
        XCTAssertEqual(
            URLRoutingPolicy.classifyNewWindow(url: codeServer, originGuard: guardObj, supportsMultipleScenes: true),
            .openNewScene(codeServer)
        )
        // iPhone: breakouts, /code/, and non-hash-route URLs (e.g. raw artifacts, /embed/,
        // bare root, or anchor fragments) open in the dismissible in-app sheet so they
        // never replace the SPA without a URL bar or back gesture.
        XCTAssertEqual(
            URLRoutingPolicy.classifyNewWindow(url: breakout, originGuard: guardObj, supportsMultipleScenes: false),
            .presentInAppSheet(breakout)
        )
        XCTAssertEqual(
            URLRoutingPolicy.classifyNewWindow(url: codeServer, originGuard: guardObj, supportsMultipleScenes: false),
            .presentInAppSheet(codeServer)
        )
        let hostScoped = URL(string: "https://hub.example.com/#/h/dev02/agents")!
        XCTAssertEqual(
            URLRoutingPolicy.classifyNewWindow(url: hostScoped, originGuard: guardObj, supportsMultipleScenes: false),
            .presentInAppSheet(hostScoped)
        )
        let nonHashRouteURLs = [
            "https://hub.example.com/api/sessions/1/artifacts/report.pdf",
            "https://hub.example.com/api/sessions/1/artifacts/photo.png?download=0",
            "https://hub.example.com/api/sessions/1/artifacts/doc.pdf#/page=2",
            "https://hub.example.com/h/dev02/api/docs/raw?path=notes.md",
            "https://hub.example.com/embed/#/notes/v1",
            "https://hub.example.com/index.html#/agents",
            "https://hub.example.com/",
            "https://hub.example.com",
            "https://hub.example.com/#",
            "https://hub.example.com/#section",
            "https://hub.example.com/?download=1#/agents",
            "https://hub.example.com/#//evil.example.com",
            "https://hub.example.com/#/../etc/passwd",
        ]
        for raw in nonHashRouteURLs {
            let url = try XCTUnwrap(URL(string: raw))
            XCTAssertFalse(URLRoutingPolicy.isAppHashRoute(url), "Expected isAppHashRoute == false for \(raw)")
            XCTAssertEqual(
                URLRoutingPolicy.classifyNewWindow(url: url, originGuard: guardObj, supportsMultipleScenes: false),
                .presentInAppSheet(url),
                "Expected in-app sheet on iPhone for \(raw)"
            )
        }
        // iPhone: genuine non-breakout app hash routes navigate in place.
        let appHashRouteURLs = [
            "https://hub.example.com/#/",
            "https://hub.example.com/#/agents",
            "https://hub.example.com#/agents",
            "https://hub.example.com/#/hub/agents",
            "https://hub.example.com/#/s/sess-1?turn=2",
            "https://hub.example.com/#/notes/v1/My%20Note.md",
        ]
        for raw in appHashRouteURLs {
            let url = try XCTUnwrap(URL(string: raw))
            XCTAssertTrue(URLRoutingPolicy.isAppHashRoute(url), "Expected isAppHashRoute == true for \(raw)")
            XCTAssertEqual(
                URLRoutingPolicy.classifyNewWindow(url: url, originGuard: guardObj, supportsMultipleScenes: false),
                .navigateInPlace(url),
                "Expected navigateInPlace on iPhone for \(raw)"
            )
        }
        // iPad still opens raw same-origin artifacts in a new window scene.
        let artifact = URL(string: "https://hub.example.com/api/sessions/1/artifacts/report.pdf")!
        XCTAssertEqual(
            URLRoutingPolicy.classifyNewWindow(url: artifact, originGuard: guardObj, supportsMultipleScenes: true),
            .openNewScene(artifact)
        )
        XCTAssertEqual(
            URLRoutingPolicy.classifyNewWindow(url: sameOriginRegular, originGuard: guardObj, supportsMultipleScenes: false),
            .navigateInPlace(sameOriginRegular)
        )
        // External links open SFSafariViewController; mailto opens system handler; javascript is ignored.
        XCTAssertEqual(
            URLRoutingPolicy.classifyNewWindow(url: external, originGuard: guardObj, supportsMultipleScenes: true),
            .openInSafariViewController(external)
        )
        XCTAssertEqual(
            URLRoutingPolicy.classifyNewWindow(url: mailto, originGuard: guardObj, supportsMultipleScenes: true),
            .openSystemURL(mailto)
        )
        XCTAssertEqual(
            URLRoutingPolicy.classifyNewWindow(url: jsURL, originGuard: guardObj, supportsMultipleScenes: true),
            .ignore
        )
    }

    func testFilenameSanitizerStripsTraversalAndUnsafeCharacters() {
        XCTAssertEqual(FilenameSanitizer.sanitize("transcript.jsonl"), "transcript.jsonl")
        XCTAssertEqual(FilenameSanitizer.sanitize("../../etc/passwd"), "passwd")
        XCTAssertEqual(FilenameSanitizer.sanitize("..\\..\\secret.txt"), "secret.txt")
        XCTAssertEqual(FilenameSanitizer.sanitize(".."), "download")
        XCTAssertEqual(FilenameSanitizer.sanitize("."), "download")
        XCTAssertEqual(FilenameSanitizer.sanitize(""), "download")
        XCTAssertEqual(FilenameSanitizer.sanitize(nil), "download")
        XCTAssertEqual(FilenameSanitizer.sanitize("report\u{0000}.pdf"), "report.pdf")
    }
}
