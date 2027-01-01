package com.shifamily.pocketagent.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class NativeChatRichContentTest {

    @Test
    fun mermaidDetectionStreamingAndLockGating() {
        assertTrue(NativeChatMermaidDetector.isMermaidLanguage("mermaid"))
        assertTrue(NativeChatMermaidDetector.isMermaidLanguage("MERMAID"))
        assertTrue(NativeChatMermaidDetector.isMermaidLanguage("  Mermaid  "))
        assertFalse(NativeChatMermaidDetector.isMermaidLanguage("kotlin"))
        assertFalse(NativeChatMermaidDetector.isMermaidLanguage("mermaid-extra"))
        assertFalse(NativeChatMermaidDetector.isMermaidLanguage(null))
        assertFalse(NativeChatMermaidDetector.isMermaidLanguage(""))

        assertTrue(
            NativeChatMermaidDetector.shouldRenderMermaid(
                source = "graph TD\n  A --> B",
                isStreaming = false,
                isFenceClosed = true,
                isLocked = false,
            ),
        )
        assertFalse(
            NativeChatMermaidDetector.shouldRenderMermaid(
                source = "graph TD\n  A --> B",
                isStreaming = true,
                isFenceClosed = true,
                isLocked = false,
            ),
        )
        assertFalse(
            NativeChatMermaidDetector.shouldRenderMermaid(
                source = "graph TD\n  A --> B",
                isStreaming = false,
                isFenceClosed = false,
                isLocked = false,
            ),
        )
        assertFalse(
            NativeChatMermaidDetector.shouldRenderMermaid(
                source = "graph TD\n  A --> B",
                isStreaming = false,
                isFenceClosed = true,
                isLocked = true,
            ),
        )
        assertFalse(
            NativeChatMermaidDetector.shouldRenderMermaid(
                source = "   \n\t  ",
                isStreaming = false,
                isFenceClosed = true,
                isLocked = false,
            ),
        )
        assertFalse(
            NativeChatMermaidDetector.shouldRenderMermaid(
                source = "graph TD\nA-->\u0000B",
                isStreaming = false,
                isFenceClosed = true,
                isLocked = false,
            ),
        )
        assertFalse(
            NativeChatMermaidDetector.shouldRenderMermaid(
                source = "A".repeat(NativeRichContentLimits.MAX_MERMAID_SOURCE_CHARS + 1),
                isStreaming = false,
                isFenceClosed = true,
                isLocked = false,
            ),
        )

        assertTrue(
            NativeChatMermaidDetector.shouldRenderMath(
                tex = "E = mc^2",
                isStreaming = false,
                isLocked = false,
            ),
        )
        assertFalse(
            NativeChatMermaidDetector.shouldRenderMath(
                tex = "E = mc^2",
                isStreaming = true,
                isLocked = false,
            ),
        )
        assertFalse(
            NativeChatMermaidDetector.shouldRenderMath(
                tex = "E = mc^2",
                isStreaming = false,
                isLocked = true,
            ),
        )
        assertFalse(
            NativeChatMermaidDetector.shouldRenderMath(
                tex = "x".repeat(NativeRichContentLimits.MAX_MATH_SOURCE_CHARS + 1),
                isStreaming = false,
                isLocked = false,
            ),
        )
        assertFalse(
            NativeChatMermaidDetector.shouldRenderMath(
                tex = "x+\u0000y",
                isStreaming = false,
                isLocked = false,
            ),
        )

        // Fast-path hints prevent scanning ordinary prose.
        assertFalse(NativeChatMermaidDetector.hasRichContentHints("Plain text with `code` and **bold**."))
        assertTrue(NativeChatMermaidDetector.hasRichContentHints("Energy is \$E=mc^2\$."))
        assertTrue(NativeChatMermaidDetector.hasRichContentHints("```mermaid\ngraph LR\nA-->B\n```"))
        assertTrue(NativeChatMermaidDetector.hasRichContentHints("Equation \\(a^2 + b^2 = c^2\\)."))
        assertTrue(NativeChatMermaidDetector.hasRichContentHints("Display \\[x = 1\\]."))
    }

    @Test
    fun inlineMathParserMatchesWebAndSwiftCurrencyAndCodeSpanRules() {
        // Basic `$...$`, `$$...$$`, `\(...\)`, `\[...\]`.
        val tokens = NativeChatMathParser.splitInlineMath("Let \$x^2 + 1\$ and \\(y = 2\\) hold.")
        assertEquals(
            listOf(
                NativeInlineMathToken.Text("Let "),
                NativeInlineMathToken.Math(tex = "x^2 + 1", displayMode = false, raw = "\$x^2 + 1\$"),
                NativeInlineMathToken.Text(" and "),
                NativeInlineMathToken.Math(tex = "y = 2", displayMode = false, raw = "\\(y = 2\\)"),
                NativeInlineMathToken.Text(" hold."),
            ),
            tokens,
        )

        // Currency amounts must NOT be treated as math.
        assertEquals(
            listOf(NativeInlineMathToken.Text("Costs \$5 and \$10 today.")),
            NativeChatMathParser.splitInlineMath("Costs \$5 and \$10 today."),
        )
        assertEquals(
            listOf(NativeInlineMathToken.Text("Price is 100\$ or foo\$bar\$.")),
            NativeChatMathParser.splitInlineMath("Price is 100\$ or foo\$bar\$."),
        )
        // Currency followed later by real math must not swallow across `$5 and $10` into `$x$`.
        assertEquals(
            listOf(
                NativeInlineMathToken.Text("Costs \$5 and \$10 so "),
                NativeInlineMathToken.Math(tex = "x=15", displayMode = false, raw = "\$x=15\$"),
                NativeInlineMathToken.Text("."),
            ),
            NativeChatMathParser.splitInlineMath("Costs \$5 and \$10 so \$x=15\$."),
        )
        // Escaped dollar signs stay literal text.
        assertEquals(
            listOf(NativeInlineMathToken.Text("Literal \\\$x\\\$ here.")),
            NativeChatMathParser.splitInlineMath("Literal \\\$x\\\$ here."),
        )
        // Inline code spans (single and double backticks) protect `$...$` from rendering as math.
        assertEquals(
            listOf(NativeInlineMathToken.Text("Run `\$HOME` and ``\$PATH`` in bash.")),
            NativeChatMathParser.splitInlineMath("Run `\$HOME` and ``\$PATH`` in bash."),
        )
        // Inline display math `$$...$$` and `\[...\]` work while `$$$` is rejected.
        assertEquals(
            listOf(
                NativeInlineMathToken.Text("Inline "),
                NativeInlineMathToken.Math(tex = "\\alpha + \\beta", displayMode = true, raw = "\$\$\\alpha + \\beta\$\$"),
                NativeInlineMathToken.Text(" ok"),
            ),
            NativeChatMathParser.splitInlineMath("Inline \$\$\\alpha + \\beta\$\$ ok"),
        )
        assertEquals(
            listOf(
                NativeInlineMathToken.Text("Bracket "),
                NativeInlineMathToken.Math(tex = "\\gamma", displayMode = true, raw = "\\[\\gamma\\]"),
                NativeInlineMathToken.Text("."),
            ),
            NativeChatMathParser.splitInlineMath("Bracket \\[\\gamma\\]."),
        )
        assertEquals(
            listOf(NativeInlineMathToken.Text("Triple \$\$\$ not math")),
            NativeChatMathParser.splitInlineMath("Triple \$\$\$ not math"),
        )
        // Single-line boundary: stray `$` never swallows across newlines.
        assertEquals(
            listOf(NativeInlineMathToken.Text("Line 1 \$a\nLine 2 b\$")),
            NativeChatMathParser.splitInlineMath("Line 1 \$a\nLine 2 b\$"),
        )
        // CJK characters adjacent to `$...$` are permitted.
        assertEquals(
            listOf(
                NativeInlineMathToken.Text("公式"),
                NativeInlineMathToken.Math(tex = "E=mc^2", displayMode = false, raw = "\$E=mc^2\$"),
                NativeInlineMathToken.Text("成立"),
            ),
            NativeChatMathParser.splitInlineMath("公式\$E=mc^2\$成立"),
        )
    }

    @Test
    fun blockMathMatchesSingleLineMultiLineIndentedAndRejectsTripleDollar() {
        val singleDollar = NativeChatMathParser.matchBlockMath(listOf("  \$\$ E = mc^2 \$\$  "), 0)
        assertEquals(NativeBlockMathMatch("E = mc^2", 1), singleDollar)

        val singleBracket = NativeChatMathParser.matchBlockMath(listOf("\\[a + b\\]"), 0)
        assertEquals(NativeBlockMathMatch("a + b", 1), singleBracket)

        val multi = NativeChatMathParser.matchBlockMath(
            listOf("\$\$", "\\int_0^1 x^2 dx", "\$\$", "After"),
            0,
        )
        assertEquals(NativeBlockMathMatch("\\int_0^1 x^2 dx", 3), multi)

        // Triple dollar and 4-space indented code are rejected.
        assertNull(NativeChatMathParser.matchBlockMath(listOf("\$\$\$ x \$\$\$"), 0))
        assertNull(NativeChatMathParser.matchBlockMath(listOf("    \$\$ x \$\$"), 0))
        // Unclosed block math returns null.
        assertNull(NativeChatMathParser.matchBlockMath(listOf("\$\$", "x + y"), 0))
        // Trailing non-whitespace after closing `$$` is rejected as block math.
        assertNull(NativeChatMathParser.matchBlockMath(listOf("\$\$x\$\$ trailing"), 0))
    }

    @Test
    fun richMarkdownSplitterHandlesFinishedStreamingAndCodeBlockExclusion() {
        val md = """
            Intro paragraph.

            ```mermaid
            flowchart LR
              A --> B
            ```

            $$
            \int_0^1 x^2 \, dx = \frac{1}{3}
            $$

            \[
            a^2 + b^2 = c^2
            \]

            ```kotlin
            val price = "$$10$$"
            // ```mermaid inside code should stay code
            ```

            ~~~mermaid
            sequenceDiagram
              Alice->>Bob: Hi
            ~~~
        """.trimIndent()

        // While streaming, splitter skips Mermaid/math extraction completely (fast path).
        val streamingSegments = NativeChatRichMarkdownSplitter.parseBlocks(md, isStreaming = true)
        assertFalse(
            streamingSegments.any {
                it is NativeRichBlockSegment.MermaidDiagram || it is NativeRichBlockSegment.MathBlock
            },
        )

        // When finished, splits Mermaid (``` and ~~~), `$$...$$`, and `\[...\]` while leaving Kotlin code intact.
        val finished = NativeChatRichMarkdownSplitter.parseBlocks(md, isStreaming = false)
        assertEquals(6, finished.size)
        assertTrue(finished[0] is NativeRichBlockSegment.Markdown)
        assertTrue((finished[0] as NativeRichBlockSegment.Markdown).block is NativeNoteMarkdownBlock.Paragraph)
        assertEquals(
            NativeRichBlockSegment.MermaidDiagram("flowchart LR\n  A --> B", isComplete = true),
            finished[1],
        )
        assertEquals(
            NativeRichBlockSegment.MathBlock("\\int_0^1 x^2 \\, dx = \\frac{1}{3}"),
            finished[2],
        )
        assertEquals(
            NativeRichBlockSegment.MathBlock("a^2 + b^2 = c^2"),
            finished[3],
        )
        val kotlinBlock = (finished[4] as NativeRichBlockSegment.Markdown).block as NativeNoteMarkdownBlock.CodeBlock
        assertEquals("kotlin", kotlinBlock.language)
        assertTrue(kotlinBlock.code.contains("\$\$10\$\$"))
        assertEquals(
            NativeRichBlockSegment.MermaidDiagram("sequenceDiagram\n  Alice->>Bob: Hi", isComplete = true),
            finished[5],
        )

        // Unclosed mermaid fence marks `isComplete == false` so renderer keeps raw source.
        val unclosed = NativeChatRichMarkdownSplitter.parseBlocks(
            "```mermaid\ngraph TD\n  A-->B",
            isStreaming = false,
        )
        assertEquals(
            listOf(NativeRichBlockSegment.MermaidDiagram("graph TD\n  A-->B", isComplete = false)),
            unclosed,
        )
    }

    @Test
    fun richMarkdownSplitterPreservesFrontmatterStrippingForNotesReuse() {
        val note = """
            ---
            title: Math Note
            ---
            $$
            x^2 + y^2 = r^2
            $$
        """.trimIndent()
        val segments = NativeChatRichMarkdownSplitter.parseBlocks(
            markdown = note,
            isStreaming = false,
            parseFrontmatter = true,
            parseObsidianInline = true,
        )
        assertEquals(
            listOf(NativeRichBlockSegment.MathBlock("x^2 + y^2 = r^2")),
            segments,
        )
    }

    @Test
    fun sandboxedRichRendererSecurityPolicyAndCspInvariants() {
        // 128-bit nonce encoding.
        val nonceBytes = ByteArray(16) { (it + 1).toByte() }
        val nonce = NativeRichRendererSecurityPolicy.encodeNonceHex(nonceBytes)
        assertEquals(32, nonce.length)
        assertTrue(nonce.all { it in '0'..'9' || it in 'a'..'f' })

        var shortRejected = false
        try {
            NativeRichRendererSecurityPolicy.encodeNonceHex(ByteArray(8))
        } catch (_: IllegalArgumentException) {
            shortRejected = true
        }
        assertTrue("Short nonces (<128 bits) must be rejected", shortRejected)

        // Strict CSP invariants: nonce-gated scripts, zero network egress, NO unsafe-eval, NO unsafe-inline scripts.
        val csp = NativeRichRendererSecurityPolicy.buildCSPHeader(nonce)
        assertTrue(csp.contains("default-src 'none'"))
        assertTrue(csp.contains("script-src 'nonce-$nonce'"))
        assertTrue(csp.contains("connect-src 'none'"))
        assertTrue(csp.contains("frame-src 'none'"))
        assertTrue(csp.contains("object-src 'none'"))
        assertTrue(csp.contains("media-src 'none'"))
        assertTrue(csp.contains("form-action 'none'"))
        assertTrue(csp.contains("base-uri 'none'"))
        assertTrue(csp.contains("img-src data:"))
        assertTrue(csp.contains("font-src data:"))
        assertFalse("CSP must never allow unsafe-eval", csp.contains("unsafe-eval", ignoreCase = true))
        val scriptDirective = csp.split(';').first { it.trim().startsWith("script-src") }
        assertFalse("script-src must never allow unsafe-inline", scriptDirective.contains("unsafe-inline"))

        // Empty/invalid nonce fails closed to script-src 'none'.
        val emptyNonceCsp = NativeRichRendererSecurityPolicy.buildCSPHeader("!!!---")
        assertTrue(emptyNonceCsp.contains("script-src 'none'"))

        // WebView hardening settings policy invariants.
        val policy = NativeRichRendererSecurityPolicy.webViewPolicy
        assertNull("loadDataWithBaseURL must use opaque null origin", policy.loadBaseUrl)
        assertNull(policy.loadHistoryUrl)
        assertEquals("text/html", policy.loadMimeType)
        assertEquals("utf-8", policy.loadEncoding)
        assertTrue(policy.blockNetworkLoads)
        assertTrue(policy.blockNetworkImage)
        assertFalse(policy.allowFileAccess)
        assertFalse(policy.allowContentAccess)
        assertFalse(policy.allowFileAccessFromFileURLs)
        assertFalse(policy.allowUniversalAccessFromFileURLs)
        assertFalse(policy.domStorageEnabled)
        assertFalse(policy.databaseEnabled)
        assertEquals("LOAD_NO_CACHE", policy.cacheModeName)
        assertFalse(policy.supportMultipleWindows)
        assertFalse(policy.javaScriptCanOpenWindowsAutomatically)
        assertFalse(policy.geolocationEnabled)
        assertFalse(policy.acceptCookiesOnDedicatedProfile)
        assertFalse(policy.acceptThirdPartyCookies)
        assertEquals(0, policy.javascriptInterfaceBridgeCount)
        assertEquals(403, policy.interceptedRequestHttpStatus)
        assertTrue(policy.cancelAllOverrideUrlNavigations)
        assertEquals(5_000L, policy.renderTimeoutMs)

        // Navigation allowlist permits ONLY initial about:blank, cancelling everything else.
        assertTrue(NativeRichRendererSecurityPolicy.isAllowedNavigation("about:blank", hasLoadedInitialShell = false))
        assertTrue(NativeRichRendererSecurityPolicy.isAllowedNavigation(null, hasLoadedInitialShell = false))
        assertFalse(NativeRichRendererSecurityPolicy.isAllowedNavigation("about:blank", hasLoadedInitialShell = true))
        assertFalse(NativeRichRendererSecurityPolicy.isAllowedNavigation("https://evil.example/steal", hasLoadedInitialShell = false))
        assertFalse(NativeRichRendererSecurityPolicy.isAllowedNavigation("http://localhost:8787/api", hasLoadedInitialShell = false))
        assertFalse(NativeRichRendererSecurityPolicy.isAllowedNavigation("file:///etc/passwd", hasLoadedInitialShell = false))
        assertFalse(NativeRichRendererSecurityPolicy.isAllowedNavigation("content://com.example/secret", hasLoadedInitialShell = false))
        assertFalse(NativeRichRendererSecurityPolicy.isAllowedNavigation("javascript:alert(1)", hasLoadedInitialShell = false))

        // Request interception allowlist permits ONLY Chromium's synthetic initial loadDataWithBaseURL(null) placeholder.
        assertTrue(
            NativeRichRendererSecurityPolicy.isAllowedInitialShellIntercept(
                url = "data:text/html;charset=utf-8;base64,",
                isForMainFrame = true,
                hasLoadedInitialShell = false,
            ),
        )
        assertFalse(
            NativeRichRendererSecurityPolicy.isAllowedInitialShellIntercept(
                url = "data:text/html;charset=utf-8;base64,",
                isForMainFrame = true,
                hasLoadedInitialShell = true,
            ),
        )
        assertFalse(
            NativeRichRendererSecurityPolicy.isAllowedInitialShellIntercept(
                url = "data:text/html;charset=utf-8;base64,",
                isForMainFrame = false,
                hasLoadedInitialShell = false,
            ),
        )
        assertFalse(
            NativeRichRendererSecurityPolicy.isAllowedInitialShellIntercept(
                url = "data:text/html;charset=utf-8;base64,PHNjcmlwdD4=",
                isForMainFrame = true,
                hasLoadedInitialShell = false,
            ),
        )
        assertFalse(
            NativeRichRendererSecurityPolicy.isAllowedInitialShellIntercept(
                url = "https://evil.example/leak",
                isForMainFrame = false,
                hasLoadedInitialShell = true,
            ),
        )
        assertFalse(
            NativeRichRendererSecurityPolicy.isAllowedInitialShellIntercept(
                url = "file:///etc/passwd",
                isForMainFrame = true,
                hasLoadedInitialShell = false,
            ),
        )
    }

    @Test
    fun htmlShellBuilderSanitizesClosingTagsEnforcesCspAndHasZeroBridges() {
        val nonce = NativeRichRendererSecurityPolicy.encodeNonceHex(ByteArray(16) { 0xAB.toByte() })
        val html = NativeRichRendererSecurityPolicy.buildSandboxedShellHtml(
            nonce = nonce,
            assets = RichRendererBundledAssets(
                mermaidJs = "/* </ScRiPt> */ window.mermaid = {};",
                katexJs = "window.katex = {};",
                katexCss = "/* </StYlE> */ .katex { color: inherit; }",
            ),
        )

        assertTrue(html.contains("http-equiv=\"Content-Security-Policy\""))
        assertTrue(html.contains("script-src 'nonce-$nonce'"))
        assertFalse(html.contains("unsafe-eval", ignoreCase = true))
        assertFalse("Closing script tag inside bundled JS must be escaped", html.contains("</ScRiPt>"))
        assertFalse("Closing style tag inside bundled CSS must be escaped", html.contains("</StYlE>"))
        assertTrue(html.contains("securityLevel: 'strict'"))
        assertTrue(html.contains("htmlLabels: false"))
        assertTrue(html.contains("trust: false"))
        assertTrue(html.contains("maxSize: 500"))
        assertTrue(html.contains("foreignObject"))
        assertTrue(html.contains("window.__paSanitizeSvg"))
        assertFalse("Must never reference Android @JavascriptInterface bridge names", html.contains("JavascriptInterface"))
    }

    @Test
    fun startRenderScriptSafelyJsonEncodesHostilePayloads() {
        val hostile = "A-->B\"); alert('xss'); </script>\u2028\u2029\\\""
        val script = NativeRichRendererSecurityPolicy.buildStartRenderScript(
            jobId = 42L,
            kind = NativeRichRenderKind.MERMAID,
            source = hostile,
            isDark = true,
            maxWidthDp = 640,
        )
        assertTrue(script.startsWith("window.__paStartRender && window.__paStartRender(JSON.parse("))
        assertFalse(script.contains("</script>"))
        assertFalse(script.contains("\u2028"))
        assertFalse(script.contains("\u2029"))
        assertNotNull(NativeRichRendererSecurityPolicy.validateSource("graph TD\nA-->B", NativeRichRenderKind.MERMAID))
        assertNull(NativeRichRendererSecurityPolicy.validateSource("  ", NativeRichRenderKind.MERMAID))
        assertNull(NativeRichRendererSecurityPolicy.validateSource("x\u0000y", NativeRichRenderKind.MATH_INLINE))
    }

    @Test
    fun cacheKeyDistinguishesKindThemeContrastWidthAndDensity() {
        val light = NativeRichRendererSecurityPolicy.cacheKey(
            kind = NativeRichRenderKind.MERMAID,
            source = "graph TD\nA-->B",
            isDark = false,
            isHighContrast = false,
            maxWidthBucketDp = 640,
            densityBucket = 263,
        )
        val dark = NativeRichRendererSecurityPolicy.cacheKey(
            kind = NativeRichRenderKind.MERMAID,
            source = "graph TD\nA-->B",
            isDark = true,
            isHighContrast = false,
            maxWidthBucketDp = 640,
            densityBucket = 263,
        )
        val diffKind = NativeRichRendererSecurityPolicy.cacheKey(
            kind = NativeRichRenderKind.MATH_BLOCK,
            source = "graph TD\nA-->B",
            isDark = false,
            isHighContrast = false,
            maxWidthBucketDp = 640,
            densityBucket = 263,
        )
        val diffDensity = NativeRichRendererSecurityPolicy.cacheKey(
            kind = NativeRichRenderKind.MERMAID,
            source = "graph TD\nA-->B",
            isDark = false,
            isHighContrast = false,
            maxWidthBucketDp = 640,
            densityBucket = 200,
        )
        assertEquals(64, light.length)
        assertNotEquals(light, dark)
        assertNotEquals(light, diffKind)
        assertNotEquals(light, diffDensity)
        assertEquals(240, NativeRichRendererSecurityPolicy.widthBucketDp(100f))
        assertEquals(640, NativeRichRendererSecurityPolicy.widthBucketDp(635f))
        assertEquals(1200, NativeRichRendererSecurityPolicy.widthBucketDp(1920f))
    }
}
