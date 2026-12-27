package com.shifamily.pocketagent.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AssetPrefetcherTest {
    private val baseUrl = "https://hub.example.com/"
    private val originGuard = OriginGuard.fromUrlString("https://hub.example.com")!!

    @Test
    fun extractsViteAssetsAndFontPreloadsInOrderWithDeduplication() {
        val html = """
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
                <link rel="stylesheet" href="https://hub.example.com:443/assets/extra-1234.css">
              </head>
            </html>
        """.trimIndent()

        val targets = AssetPrefetcher.extractAssetTargets(
            html = html,
            baseUrl = baseUrl,
            originGuard = originGuard,
        )

        assertEquals(
            listOf(
                PrefetchAssetTarget(
                    url = "https://hub.example.com/fonts/jetbrains-mono-nerd-font-mono-regular.woff2",
                    kind = AssetPrefetchKind.FONT_PRELOAD,
                ),
                PrefetchAssetTarget(
                    url = "https://hub.example.com/assets/index-BtESRw2n.js",
                    kind = AssetPrefetchKind.SCRIPT,
                ),
                PrefetchAssetTarget(
                    url = "https://hub.example.com/assets/vendor-BLZms7b1.js",
                    kind = AssetPrefetchKind.MODULE_PRELOAD,
                ),
                PrefetchAssetTarget(
                    url = "https://hub.example.com/assets/index-DbJHvTNm.css",
                    kind = AssetPrefetchKind.STYLESHEET,
                ),
                PrefetchAssetTarget(
                    url = "https://hub.example.com/assets/extra-1234.css",
                    kind = AssetPrefetchKind.STYLESHEET,
                ),
            ),
            targets,
        )
        assertEquals(
            targets.map { it.url },
            AssetPrefetcher.extractAssetUrls(html, baseUrl, originGuard),
        )
    }

    @Test
    fun rejectsCrossOriginApiPrivateTraversalAndUnsafeSchemes() {
        val hostileHtml = """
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
              <script src="/mcp/events"></script>
              <script src="/sw.js"></script>
              <script src="/health"></script>
              <script src="/assets/../api/sessions"></script>
              <script src="/api/../assets/smuggled.js"></script>
              <script src="/assets/%2e%2e/api/sessions"></script>
              <script src="/assets/%2fsecret.js"></script>
              <script src="/assets/ok.js?token=secret"></script>
              <script src="/assets/ok.js?"></script>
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
        """.trimIndent()

        val urls = AssetPrefetcher.extractAssetUrls(
            html = hostileHtml,
            baseUrl = baseUrl,
            originGuard = originGuard,
        )

        assertEquals(listOf("https://hub.example.com/assets/legit-12345678.js"), urls)
    }

    @Test
    fun rejectsMismatchedBaseUrlAgainstOriginGuard() {
        val html = """<script src="/assets/index-123.js"></script>"""
        assertTrue(
            AssetPrefetcher.extractAssetUrls(
                html = html,
                baseUrl = "https://other.example.com/",
                originGuard = originGuard,
            ).isEmpty(),
        )
    }

    @Test
    fun capsExtractedAssetsAtConfiguredMaximum() {
        val tags = (0 until (AssetCacheConfig.MAX_ASSETS_PER_RUN + 15)).joinToString("\n") { idx ->
            """<script src="/assets/chunk-$idx.js"></script>"""
        }
        val urls = AssetPrefetcher.extractAssetUrls(tags, baseUrl, originGuard)
        assertEquals(AssetCacheConfig.MAX_ASSETS_PER_RUN, urls.size)
    }

    @Test
    fun staticAssetInterceptionEligibilityGuardsMethodFrameRangeOriginAndPath() {
        assertTrue(
            AssetPrefetcher.isEligibleForStaticAssetCache(
                url = "https://hub.example.com/assets/index-abc.js",
                method = "GET",
                isMainFrame = false,
                hasRangeHeader = false,
                originGuard = originGuard,
            ),
        )
        assertTrue(
            AssetPrefetcher.isEligibleForStaticAssetCache(
                url = "https://hub.example.com/fonts/jetbrains.woff2",
                method = "GET",
                isMainFrame = false,
                hasRangeHeader = false,
                originGuard = originGuard,
            ),
        )

        // Never intercept main frame, non-GET, Range requests, /api/*, /code/*, /h/*, /sw.js, or cross-origin.
        assertFalse(
            AssetPrefetcher.isEligibleForStaticAssetCache(
                url = "https://hub.example.com/assets/index-abc.js",
                method = "GET",
                isMainFrame = true,
                hasRangeHeader = false,
                originGuard = originGuard,
            ),
        )
        assertFalse(
            AssetPrefetcher.isEligibleForStaticAssetCache(
                url = "https://hub.example.com/assets/index-abc.js",
                method = "POST",
                isMainFrame = false,
                hasRangeHeader = false,
                originGuard = originGuard,
            ),
        )
        assertFalse(
            AssetPrefetcher.isEligibleForStaticAssetCache(
                url = "https://hub.example.com/assets/index-abc.js",
                method = "GET",
                isMainFrame = false,
                hasRangeHeader = true,
                originGuard = originGuard,
            ),
        )
        assertFalse(
            AssetPrefetcher.isEligibleForStaticAssetCache(
                url = "https://hub.example.com/api/sessions",
                method = "GET",
                isMainFrame = false,
                hasRangeHeader = false,
                originGuard = originGuard,
            ),
        )
        assertFalse(
            AssetPrefetcher.isEligibleForStaticAssetCache(
                url = "https://hub.example.com/code/assets/app.js",
                method = "GET",
                isMainFrame = false,
                hasRangeHeader = false,
                originGuard = originGuard,
            ),
        )
        assertFalse(
            AssetPrefetcher.isEligibleForStaticAssetCache(
                url = "https://hub.example.com/h/dev01/assets/app.js",
                method = "GET",
                isMainFrame = false,
                hasRangeHeader = false,
                originGuard = originGuard,
            ),
        )
        assertFalse(
            AssetPrefetcher.isEligibleForStaticAssetCache(
                url = "https://evil.example.com/assets/index-abc.js",
                method = "GET",
                isMainFrame = false,
                hasRangeHeader = false,
                originGuard = originGuard,
            ),
        )
        assertFalse(
            AssetPrefetcher.isEligibleForStaticAssetCache(
                url = "https://hub.example.com/assets/index-abc.js",
                method = "GET",
                isMainFrame = false,
                hasRangeHeader = false,
                originGuard = null,
            ),
        )
    }

    @Test
    fun shouldCacheResponseGuardsOriginPathHeadersAndSize() {
        val goodUrl = "https://hub.example.com/assets/index-abc.js"
        assertTrue(
            AssetPrefetcher.shouldCacheResponse(
                AssetResponseMetadata(
                    statusCode = 200,
                    finalUrl = goodUrl,
                    dataLength = 4096,
                    headers = mapOf("Cache-Control" to listOf("public, max-age=31536000, immutable")),
                ),
                originGuard = originGuard,
            ),
        )

        // Reject Set-Cookie
        assertFalse(
            AssetPrefetcher.shouldCacheResponse(
                AssetResponseMetadata(
                    statusCode = 200,
                    finalUrl = goodUrl,
                    dataLength = 4096,
                    headers = mapOf("Set-Cookie" to listOf("pocketagent_sid=secret; HttpOnly")),
                ),
                originGuard = originGuard,
            ),
        )

        // Reject no-store and private
        assertFalse(
            AssetPrefetcher.shouldCacheResponse(
                AssetResponseMetadata(
                    statusCode = 200,
                    finalUrl = goodUrl,
                    dataLength = 4096,
                    headers = mapOf("Cache-Control" to listOf("no-store")),
                ),
                originGuard = originGuard,
            ),
        )
        assertFalse(
            AssetPrefetcher.shouldCacheResponse(
                AssetResponseMetadata(
                    statusCode = 200,
                    finalUrl = goodUrl,
                    dataLength = 4096,
                    headers = mapOf("Cache-Control" to listOf("private, max-age=60")),
                ),
                originGuard = originGuard,
            ),
        )

        // Reject non-200, redirected /api/*, redirected cross-origin, empty, and oversized bodies
        assertFalse(
            AssetPrefetcher.shouldCacheResponse(
                AssetResponseMetadata(statusCode = 404, finalUrl = goodUrl, dataLength = 64),
                originGuard = originGuard,
            ),
        )
        assertFalse(
            AssetPrefetcher.shouldCacheResponse(
                AssetResponseMetadata(statusCode = 302, finalUrl = goodUrl, dataLength = 64),
                originGuard = originGuard,
            ),
        )
        assertFalse(
            AssetPrefetcher.shouldCacheResponse(
                AssetResponseMetadata(statusCode = 200, finalUrl = "https://hub.example.com/api/auth/me", dataLength = 512),
                originGuard = originGuard,
            ),
        )
        assertFalse(
            AssetPrefetcher.shouldCacheResponse(
                AssetResponseMetadata(statusCode = 200, finalUrl = "https://evil.example.com/assets/index-abc.js", dataLength = 512),
                originGuard = originGuard,
            ),
        )
        assertFalse(
            AssetPrefetcher.shouldCacheResponse(
                AssetResponseMetadata(statusCode = 200, finalUrl = goodUrl, dataLength = 0),
                originGuard = originGuard,
            ),
        )
        assertFalse(
            AssetPrefetcher.shouldCacheResponse(
                AssetResponseMetadata(
                    statusCode = 200,
                    finalUrl = goodUrl,
                    dataLength = AssetCacheConfig.MAX_SINGLE_ASSET_BYTES + 1,
                ),
                originGuard = originGuard,
            ),
        )
    }

    @Test
    fun prefetchedAssetIndexTracksCapsAndEvictsPerOrigin() {
        val index = PrefetchedAssetIndex()
        val originA = Origin.fromUrlString("https://a.example.com")!!
        val originB = Origin.fromUrlString("https://b.example.com")!!
        val urlA = "https://a.example.com/assets/a.js"
        val urlB = "https://b.example.com/assets/b.js"

        index.record(listOf(urlA, urlA), originA)
        index.record(listOf(urlB), originB)

        val removedA = index.remove(originA)
        assertEquals(listOf(urlA), removedA)
        assertEquals(listOf(urlB), index.urlsFor(originB))
        assertTrue(index.urlsFor(originA).isEmpty())

        // Respects per-origin cap
        val many = (0 until (AssetCacheConfig.MAX_TRACKED_URLS_PER_ORIGIN + 10)).map {
            "https://b.example.com/assets/chunk-$it.js"
        }
        index.record(many, originB)
        assertEquals(AssetCacheConfig.MAX_TRACKED_URLS_PER_ORIGIN, index.urlsFor(originB).size)

        index.removeAll()
        assertTrue(index.snapshot().isEmpty())
    }

    @Test
    fun assetTagsSnapshotScriptChecksTopFrameAndExactOrigin() {
        val script = AssetPrefetcher.makeAssetTagsSnapshotScript(originGuard.allowedOrigin)
        assertTrue(script.contains("window !== window.top"))
        assertTrue(script.contains("\"https://hub.example.com\""))
        assertTrue(script.contains("querySelectorAll('link[href]')"))
        assertTrue(script.contains("querySelectorAll('script[src]')"))
    }

    @Test
    fun validateAssetUrlRejectsDirectApiAndNonDefaultPortMismatch() {
        assertNull(AssetPrefetcher.validateAssetUrl("/api/sessions", baseUrl, originGuard))
        assertNull(AssetPrefetcher.validateAssetUrl("https://hub.example.com:8787/assets/a.js", baseUrl, originGuard))
        assertEquals(
            "https://hub.example.com/assets/a.js",
            AssetPrefetcher.validateAssetUrl("/assets/a.js#frag", baseUrl, originGuard),
        )
    }
}
