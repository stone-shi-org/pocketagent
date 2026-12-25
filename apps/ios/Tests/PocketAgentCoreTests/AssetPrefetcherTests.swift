import XCTest
@testable import PocketAgentCore

final class AssetPrefetcherTests: XCTestCase {
    private var baseURL: URL!
    private var originGuard: OriginGuard!

    override func setUpWithError() throws {
        baseURL = try XCTUnwrap(URL(string: "https://hub.example.com/"))
        originGuard = try XCTUnwrap(OriginGuard(allowedURLString: "https://hub.example.com"))
    }

    func testExtractsViteAssetsAndFontPreloadsInOrderWithDeduplication() {
        let html = """
        <!doctype html>
        <html lang="en">
          <head>
            <!-- <script src="/assets/commented-out.js"></script> -->
            <link rel="icon" href="/favicon.svg" type="image/svg+xml" />
            <link
              rel="preload"
              href="/fonts/jetbrains-mono-nerd-font-mono-regular.woff2"
              as="font"
              type="font/woff2"
              crossorigin
            />
            <script type="module" crossorigin src="/assets/index-BtESRw2n.js"></script>
            <link rel="modulepreload" crossorigin href="/assets/vendor-BLZms7b1.js">
            <link rel="modulepreload" crossorigin href="/assets/vendor-BLZms7b1.js">
            <link href='/assets/index-DbJHvTNm.css' rel='stylesheet' crossorigin>
            <link rel="stylesheet" href="https://hub.example.com/assets/extra-1234.css">
          </head>
        </html>
        """

        let targets = AssetPrefetcher.extractAssetTargets(
            fromHTML: html,
            baseURL: baseURL,
            originGuard: originGuard
        )

        XCTAssertEqual(
            targets,
            [
                PrefetchAssetTarget(
                    url: URL(string: "https://hub.example.com/fonts/jetbrains-mono-nerd-font-mono-regular.woff2")!,
                    kind: .fontPreload
                ),
                PrefetchAssetTarget(
                    url: URL(string: "https://hub.example.com/assets/index-BtESRw2n.js")!,
                    kind: .script
                ),
                PrefetchAssetTarget(
                    url: URL(string: "https://hub.example.com/assets/vendor-BLZms7b1.js")!,
                    kind: .modulePreload
                ),
                PrefetchAssetTarget(
                    url: URL(string: "https://hub.example.com/assets/index-DbJHvTNm.css")!,
                    kind: .stylesheet
                ),
                PrefetchAssetTarget(
                    url: URL(string: "https://hub.example.com/assets/extra-1234.css")!,
                    kind: .stylesheet
                ),
            ]
        )

        let urls = AssetPrefetcher.extractAssetURLs(
            fromHTML: html,
            baseURL: baseURL,
            originGuard: originGuard
        )
        XCTAssertEqual(urls, targets.map(\.url))
    }

    func testRejectsCrossOriginApiPrivateTraversalAndUnsafeSchemes() {
        let hostileHTML = """
        <head>
          <script src="https://evil.example.com/assets/steal.js"></script>
          <script src="https://evil.hub.example.com/assets/sub.js"></script>
          <script src="http://hub.example.com/assets/downgrade.js"></script>
          <script src="https://hub.example.com:8443/assets/wrongport.js"></script>
          <script src="//evil.example.com/assets/proto-rel.js"></script>
          <script src="/api/sessions"></script>
          <script src="/api/auth/me"></script>
          <script src="/h/dev01/api/sessions"></script>
          <script src="/code/static/app.js"></script>
          <script src="/sw.js"></script>
          <script src="/assets/../api/sessions"></script>
          <script src="/assets/%2e%2e/api/sessions"></script>
          <script src="/assets/ok.js?token=secret"></script>
          <script src="javascript:alert(1)"></script>
          <script src="data:text/javascript,alert(1)"></script>
          <script src="file:///etc/passwd"></script>
          <link rel="stylesheet" href="https://cdn.other.test/assets/a.css">
          <link rel="stylesheet" href="/api/notes/vaults/v1/file.css">
          <link rel="stylesheet" href="/fonts/only-preload.woff2">
          <link rel="preload" href="/api/push/events" as="fetch">
          <link rel="preload" href="https://evil.example.com/fonts/evil.woff2" as="font">
          <link rel="preload" href="/fonts/../api/auth/me" as="font">
          <link rel="stylesheet" href="https://user:pass@hub.example.com/assets/creds.css">
          <script src="/assets/legit-12345678.js"></script>
        </head>
        """

        let urls = AssetPrefetcher.extractAssetURLs(
            fromHTML: hostileHTML,
            baseURL: baseURL,
            originGuard: originGuard
        )

        XCTAssertEqual(urls, [URL(string: "https://hub.example.com/assets/legit-12345678.js")!])
    }

    func testRejectsMismatchedBaseURLAgainstOriginGuard() throws {
        let wrongBase = try XCTUnwrap(URL(string: "https://other.example.com/"))
        let html = #"<script src="/assets/index-123.js"></script>"#
        XCTAssertTrue(
            AssetPrefetcher.extractAssetURLs(
                fromHTML: html,
                baseURL: wrongBase,
                originGuard: originGuard
            ).isEmpty
        )
    }

    func testCapsExtractedAssetsAtConfiguredMaximum() {
        let tags = (0..<(AssetCacheConfig.maxAssetsPerRun + 15)).map { idx in
            #"<script src="/assets/chunk-\#(idx).js"></script>"#
        }.joined(separator: "\n")
        let urls = AssetPrefetcher.extractAssetURLs(
            fromHTML: tags,
            baseURL: baseURL,
            originGuard: originGuard
        )
        XCTAssertEqual(urls.count, AssetCacheConfig.maxAssetsPerRun)
    }

    func testPrefetchRequestDisablesCookiesAndValidatesOrigin() throws {
        let assetURL = try XCTUnwrap(URL(string: "https://hub.example.com/assets/index-abc.js"))
        let req = try XCTUnwrap(AssetPrefetcher.makePrefetchRequest(for: assetURL, originGuard: originGuard))
        XCTAssertEqual(req.httpMethod, "GET")
        XCTAssertFalse(req.httpShouldHandleCookies)
        XCTAssertEqual(req.cachePolicy, .returnCacheDataElseLoad)

        // Rejects `/api/*` and cross-origin URLs when constructing requests directly.
        let apiURL = try XCTUnwrap(URL(string: "https://hub.example.com/api/sessions"))
        XCTAssertNil(AssetPrefetcher.makePrefetchRequest(for: apiURL, originGuard: originGuard))

        let crossOriginURL = try XCTUnwrap(URL(string: "https://evil.example.com/assets/index-abc.js"))
        XCTAssertNil(AssetPrefetcher.makePrefetchRequest(for: crossOriginURL, originGuard: originGuard))
    }

    func testShouldCacheResponseGuardsOriginPathHeadersAndSize() throws {
        let goodURL = try XCTUnwrap(URL(string: "https://hub.example.com/assets/index-abc.js"))
        let goodResponse = try XCTUnwrap(HTTPURLResponse(
            url: goodURL,
            statusCode: 200,
            httpVersion: "HTTP/1.1",
            headerFields: ["Cache-Control": "public, max-age=31536000, immutable"]
        ))
        XCTAssertTrue(AssetPrefetcher.shouldCacheResponse(goodResponse, dataLength: 4096, originGuard: originGuard))

        // Rejects Set-Cookie, no-store, private, non-200, cross-origin redirect, `/api/*` redirect, empty/oversized.
        let withCookie = try XCTUnwrap(HTTPURLResponse(
            url: goodURL,
            statusCode: 200,
            httpVersion: "HTTP/1.1",
            headerFields: ["Set-Cookie": "pocketagent_sid=secret; HttpOnly"]
        ))
        XCTAssertFalse(AssetPrefetcher.shouldCacheResponse(withCookie, dataLength: 4096, originGuard: originGuard))

        let noStore = try XCTUnwrap(HTTPURLResponse(
            url: goodURL,
            statusCode: 200,
            httpVersion: "HTTP/1.1",
            headerFields: ["Cache-Control": "no-store"]
        ))
        XCTAssertFalse(AssetPrefetcher.shouldCacheResponse(noStore, dataLength: 4096, originGuard: originGuard))

        let privateResp = try XCTUnwrap(HTTPURLResponse(
            url: goodURL,
            statusCode: 200,
            httpVersion: "HTTP/1.1",
            headerFields: ["Cache-Control": "private, max-age=60"]
        ))
        XCTAssertFalse(AssetPrefetcher.shouldCacheResponse(privateResp, dataLength: 4096, originGuard: originGuard))

        let notFound = try XCTUnwrap(HTTPURLResponse(
            url: goodURL,
            statusCode: 404,
            httpVersion: "HTTP/1.1",
            headerFields: nil
        ))
        XCTAssertFalse(AssetPrefetcher.shouldCacheResponse(notFound, dataLength: 64, originGuard: originGuard))

        let redirectedToApi = try XCTUnwrap(HTTPURLResponse(
            url: URL(string: "https://hub.example.com/api/auth/me")!,
            statusCode: 200,
            httpVersion: "HTTP/1.1",
            headerFields: nil
        ))
        XCTAssertFalse(AssetPrefetcher.shouldCacheResponse(redirectedToApi, dataLength: 512, originGuard: originGuard))

        let redirectedCrossOrigin = try XCTUnwrap(HTTPURLResponse(
            url: URL(string: "https://evil.example.com/assets/index-abc.js")!,
            statusCode: 200,
            httpVersion: "HTTP/1.1",
            headerFields: nil
        ))
        XCTAssertFalse(AssetPrefetcher.shouldCacheResponse(redirectedCrossOrigin, dataLength: 512, originGuard: originGuard))

        XCTAssertFalse(AssetPrefetcher.shouldCacheResponse(goodResponse, dataLength: 0, originGuard: originGuard))
        XCTAssertFalse(AssetPrefetcher.shouldCacheResponse(
            goodResponse,
            dataLength: AssetCacheConfig.maxSingleAssetBytes + 1,
            originGuard: originGuard
        ))
    }

    func testPrefetchedAssetIndexTracksAndEvictsPerOrigin() throws {
        var index = PrefetchedAssetIndex()
        let originA = try XCTUnwrap(Origin(urlString: "https://a.example.com"))
        let originB = try XCTUnwrap(Origin(urlString: "https://b.example.com"))
        let urlA = try XCTUnwrap(URL(string: "https://a.example.com/assets/a.js"))
        let urlB = try XCTUnwrap(URL(string: "https://b.example.com/assets/b.js"))

        index.record(urls: [urlA, urlA], forOrigin: originA)
        index.record(urls: [urlB], forOrigin: originB)

        let removedA = index.remove(forOrigin: originA)
        XCTAssertEqual(removedA, [urlA])
        XCTAssertEqual(index.urlsByOrigin[originB.serialized], [urlB.absoluteString])

        index.removeAll()
        XCTAssertTrue(index.urlsByOrigin.isEmpty)
    }
}
