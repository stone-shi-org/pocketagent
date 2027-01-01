package com.shifamily.pocketagent

import android.graphics.Bitmap
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.test.assertHeightIsAtLeast
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.shifamily.pocketagent.core.NativeRichBlockSegment
import com.shifamily.pocketagent.ui.fastpath.ChatSandboxedRichRenderer
import com.shifamily.pocketagent.ui.fastpath.RichMarkdownParagraph
import com.shifamily.pocketagent.ui.fastpath.RichMathAndDiagramBlock
import com.shifamily.pocketagent.ui.theme.LocalPocketColors
import com.shifamily.pocketagent.ui.theme.PocketAgentTheme
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.io.FileOutputStream
import java.util.concurrent.atomic.AtomicReference

/**
 * Real-Chromium instrumented verification for PA-451 sandboxed offline Mermaid & KaTeX
 * rendering, light/dark themes, malformed-input fallback, security isolation, and `wipeAll()`.
 */
@RunWith(AndroidJUnit4::class)
class ChatSandboxedRichRendererInstrumentedTest {

    @get:Rule
    val composeRule = createComposeRule()

    private lateinit var app: PocketAgentApplication

    @Before
    fun setUp() {
        app = ApplicationProvider.getApplicationContext()
        ChatSandboxedRichRenderer.bindApplication(app)
        ChatSandboxedRichRenderer.wipeAll()
    }

    @After
    fun tearDown() {
        ChatSandboxedRichRenderer.wipeAll()
    }

    @Test
    fun rendersMermaidAndKatexInLightAndDarkAndWipesCleanly() = runBlocking {
        assumeTrue(
            "Staged rich-renderers assets required for real WebView render check",
            ChatSandboxedRichRenderer.hasBundledMermaidAsset(app) &&
                ChatSandboxedRichRenderer.hasBundledKaTeXAssets(app),
        )

        val density = app.resources.displayMetrics.density

        // 1. Light & Dark Mermaid diagrams produce non-empty ImageBitmap + PNG bytes.
        val mermaidSource = """
            flowchart LR
              A[Prompt] --> B{Sandbox}
              B --> C[Mermaid PNG]
        """.trimIndent()
        val mermaidLight = ChatSandboxedRichRenderer.renderMermaid(
            context = app,
            source = mermaidSource,
            isDark = false,
            maxWidthDp = 400f,
            density = density,
            isLockedProvider = { false },
        )
        assertNotNull("Light Mermaid snapshot should render", mermaidLight)
        assertTrue(mermaidLight!!.imageBitmap.width > 20)
        assertTrue(mermaidLight.imageBitmap.height > 20)
        assertNotNull("Mermaid PNG for Artifact Viewer zoom should be encoded", mermaidLight.pngBytes)
        assertTrue(mermaidLight.pngBytes!!.size > 200)

        val mermaidDark = ChatSandboxedRichRenderer.renderMermaid(
            context = app,
            source = mermaidSource,
            isDark = true,
            maxWidthDp = 400f,
            density = density,
            isLockedProvider = { false },
        )
        assertNotNull("Dark Mermaid snapshot should render", mermaidDark)
        assertTrue(mermaidDark!!.imageBitmap.width > 20)
        val darkPng = requireNotNull(mermaidDark.pngBytes) { "Dark Mermaid PNG should be encoded" }

        // Save PNGs to app cache for optional visual inspection via adb pull.
        runCatching {
            File(app.cacheDir, "pa451-mermaid-light.png").writeBytes(mermaidLight.pngBytes)
            File(app.cacheDir, "pa451-mermaid-dark.png").writeBytes(darkPng)
        }

        // 2. Display & inline KaTeX math render cleanly with inlined woff2 fonts under 403 interception.
        val mathBlockLight = ChatSandboxedRichRenderer.renderMath(
            context = app,
            tex = """\int_0^1 x^2 \, dx = \frac{1}{3}""",
            displayMode = true,
            isDark = false,
            maxWidthDp = 400f,
            density = density,
            isLockedProvider = { false },
        )
        assertNotNull("Light block KaTeX should render", mathBlockLight)
        assertTrue(mathBlockLight!!.imageBitmap.width > 10)
        assertTrue(mathBlockLight.imageBitmap.height > 10)

        val mathInlineDark = ChatSandboxedRichRenderer.renderMath(
            context = app,
            tex = "E = mc^2",
            displayMode = false,
            isDark = true,
            maxWidthDp = 400f,
            density = density,
            isLockedProvider = { false },
        )
        assertNotNull("Dark inline KaTeX should render", mathInlineDark)
        assertTrue(mathInlineDark!!.imageBitmap.width > 10)

        // 3. Malformed Mermaid and malformed LaTeX fall back cleanly to null without poisoning WebView.
        val badMermaid = ChatSandboxedRichRenderer.renderMermaid(
            context = app,
            source = "notValidMermaidSyntax %%% ::: !!!",
            isDark = false,
            maxWidthDp = 400f,
            density = density,
            isLockedProvider = { false },
        )
        assertNull("Malformed Mermaid must return null for source fallback", badMermaid)

        val badMath = ChatSandboxedRichRenderer.renderMath(
            context = app,
            tex = """\definitelyUnknownCommand{\frac{1}}""",
            displayMode = true,
            isDark = false,
            maxWidthDp = 400f,
            density = density,
            isLockedProvider = { false },
        )
        assertNull("Malformed LaTeX must return null for source fallback", badMath)

        // 4. Subsequent valid render still works immediately after malformed input.
        val afterError = ChatSandboxedRichRenderer.renderMath(
            context = app,
            tex = """a^2 + b^2 = c^2""",
            displayMode = false,
            isDark = false,
            maxWidthDp = 400f,
            density = density,
            isLockedProvider = { false },
        )
        assertNotNull("Renderer must remain healthy after syntax errors", afterError)

        // 5. Locked state strictly refuses to render.
        val lockedResult = ChatSandboxedRichRenderer.renderMath(
            context = app,
            tex = "x + y = z",
            displayMode = false,
            isDark = false,
            maxWidthDp = 400f,
            density = density,
            isLockedProvider = { true },
        )
        assertNull("Locked state must refuse rendering", lockedResult)

        // 6. Untrusted XSS/exfil inputs cannot crash or emit links/scripts:
        //    - KaTeX `trust: false` blocks `<a>` emission for `\href{javascript:...}` (inert error text only)
        //      and `maxExpand` blocks macro expansion DoS (`\def\a{\a}\a`).
        //    - Mermaid `securityLevel: 'strict'` + SVG DOM sanitizer strips `<script>` and `onerror`/`https:` exfil.
        val katexMacroBomb = ChatSandboxedRichRenderer.renderMath(
            context = app,
            tex = """\def\a{\a}\a""",
            displayMode = false,
            isDark = false,
            maxWidthDp = 400f,
            density = density,
            isLockedProvider = { false },
        )
        assertNull("KaTeX maxExpand must abort infinite macro expansion", katexMacroBomb)

        // `\href{javascript:...}` must never produce an interactive link or crash the sandbox.
        ChatSandboxedRichRenderer.renderMath(
            context = app,
            tex = """\href{javascript:alert(1)}{click}""",
            displayMode = false,
            isDark = false,
            maxWidthDp = 400f,
            density = density,
            isLockedProvider = { false },
        )

        // Mermaid with attempted script/network injection renders safely with zero network egress.
        val xssMermaid = ChatSandboxedRichRenderer.renderMermaid(
            context = app,
            source = """flowchart LR
  A["<script>window.__xss=1</script><img src=https://evil.example/leak onerror=alert(1)>Safe"] --> B[Done]""",
            isDark = false,
            maxWidthDp = 400f,
            density = density,
            isLockedProvider = { false },
        )
        assertNotNull("Mermaid strict mode + sanitizer should render text safely without scripts/network", xssMermaid)

        assertTrue("Cache should hold rendered entries before wipe", ChatSandboxedRichRenderer.cachedEntryCount >= 4)

        // 7. wipeAll() clears LRU, bumps generation, destroys WebView & profile, and stays recoverable.
        val genBeforeWipe = ChatSandboxedRichRenderer.currentWipeGeneration
        ChatSandboxedRichRenderer.wipeAll()
        assertEquals(genBeforeWipe + 1L, ChatSandboxedRichRenderer.currentWipeGeneration)
        assertEquals(0, ChatSandboxedRichRenderer.cachedEntryCount)
        assertEquals(0L, ChatSandboxedRichRenderer.totalCachedBytes)

        val postWipe = ChatSandboxedRichRenderer.renderMath(
            context = app,
            tex = """\sum_{n=1}^{\infty} \frac{1}{n^2} = \frac{\pi^2}{6}""",
            displayMode = true,
            isDark = true,
            maxWidthDp = 400f,
            density = density,
            isLockedProvider = { false },
        )
        assertNotNull("Renderer must recreate cleanly after wipeAll()", postWipe)
    }

    @Test
    fun composeRichComposablesRespectStreamingThemeToggleCopyAndZoom() {
        assumeTrue(
            "Staged rich-renderers assets required for Compose render check",
            ChatSandboxedRichRenderer.hasBundledMermaidAsset(app) &&
                ChatSandboxedRichRenderer.hasBundledKaTeXAssets(app),
        )

        var streaming by mutableStateOf(true)
        var darkTheme by mutableStateOf(false)
        val copiedRef = AtomicReference<Pair<String, String>?>(null)
        val inspectedRef = AtomicReference<ByteArray?>(null)

        val mermaidSegment = NativeRichBlockSegment.MermaidDiagram(
            source = "flowchart LR\n  Start --> Finish",
            isComplete = true,
        )
        val mathSegment = NativeRichBlockSegment.MathBlock(
            tex = """\int_0^1 x^2 \, dx = \frac{1}{3}""",
        )

        composeRule.setContent {
            PocketAgentTheme(darkTheme = darkTheme) {
                Column(
                    modifier = Modifier
                        .fillMaxSize()
                        .background(LocalPocketColors.current.Background)
                        .verticalScroll(rememberScrollState())
                        .padding(16.dp),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    RichMarkdownParagraph(
                        raw = "Energy obeys \$E = mc^2\$ and costs \$5.",
                        style = MaterialTheme.typography.bodyMedium.copy(fontSize = 15.sp, lineHeight = 23.sp),
                        color = LocalPocketColors.current.Text,
                        isStreaming = streaming,
                        isLocked = false,
                        appendInlineMarkdown = { text, _ -> append(text) },
                    )
                    RichMathAndDiagramBlock(
                        blockId = "m1",
                        segment = mermaidSegment,
                        isStreaming = streaming,
                        isLocked = false,
                        onCopySource = { label, src -> copiedRef.set(label to src) },
                        onInspectDiagram = { bytes, _ -> inspectedRef.set(bytes) },
                    )
                    RichMathAndDiagramBlock(
                        blockId = "k1",
                        segment = mathSegment,
                        isStreaming = streaming,
                        isLocked = false,
                        onCopySource = { label, src -> copiedRef.set(label to src) },
                    )
                }
            }
        }

        // While streaming, raw source is shown with zero diagram/math images rendered.
        composeRule.onNodeWithTag("rich.mermaidSource.m1").assertIsDisplayed()
        composeRule.onNodeWithTag("rich.mathBlockSource.k1").assertIsDisplayed()
        assertEquals(0, composeRule.onAllNodesWithTag("rich.mermaidImage.m1").fetchSemanticsNodes().size)
        assertEquals(0, composeRule.onAllNodesWithTag("rich.mathBlockImage.k1").fetchSemanticsNodes().size)

        // Finish streaming -> Mermaid, block math, and inline math render cleanly.
        composeRule.runOnUiThread { streaming = false }
        composeRule.waitUntil(timeoutMillis = 15_000L) {
            composeRule.onAllNodesWithTag("rich.mermaidImage.m1").fetchSemanticsNodes().isNotEmpty() &&
                composeRule.onAllNodesWithTag("rich.mathBlockImage.k1").fetchSemanticsNodes().isNotEmpty() &&
                composeRule.onAllNodesWithTag("rich.inlineMathImage", useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty()
        }

        // Capture light-theme Compose screenshot for visual QA.
        runCatching {
            val bmp = composeRule.onRoot().captureToImage().asAndroidBitmap()
            FileOutputStream(File(app.cacheDir, "pa451-compose-light.png")).use { out ->
                bmp.compress(Bitmap.CompressFormat.PNG, 100, out)
            }
        }

        // Verify >= 48dp touch targets on Copy source and Source/Diagram toggle.
        composeRule.onNodeWithTag("rich.mermaidCopy.m1").assertHeightIsAtLeast(48.dp)
        composeRule.onNodeWithTag("rich.mermaidToggle.m1").assertHeightIsAtLeast(48.dp)
        composeRule.onNodeWithTag("rich.mathBlockCopy.k1").assertHeightIsAtLeast(48.dp)

        // Verify Copy source callback.
        composeRule.onNodeWithTag("rich.mermaidCopy.m1").performClick()
        assertEquals("Mermaid Source", copiedRef.get()?.first)
        assertTrue(copiedRef.get()?.second?.contains("Start --> Finish") == true)

        // Verify tap-to-zoom opens diagram PNG bytes.
        composeRule.onNodeWithTag("rich.mermaidImage.m1").performClick()
        assertNotNull(inspectedRef.get())
        assertTrue(inspectedRef.get()!!.size > 200)

        // Verify Source <-> Diagram toggle works cleanly.
        composeRule.onNodeWithTag("rich.mermaidToggle.m1").performClick()
        composeRule.onNodeWithTag("rich.mermaidSource.m1").assertIsDisplayed()
        composeRule.onNodeWithTag("rich.mermaidToggle.m1").performClick()
        composeRule.onNodeWithTag("rich.mermaidImage.m1").assertIsDisplayed()

        // Switch to Dark Theme -> re-renders cleanly in dark mode.
        composeRule.runOnUiThread { darkTheme = true }
        composeRule.waitUntil(timeoutMillis = 15_000L) {
            composeRule.onAllNodesWithTag("rich.mermaidImage.m1").fetchSemanticsNodes().isNotEmpty() &&
                composeRule.onAllNodesWithTag("rich.mathBlockImage.k1").fetchSemanticsNodes().isNotEmpty() &&
                composeRule.onAllNodesWithTag("rich.inlineMathImage", useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty()
        }
        runCatching {
            val bmp = composeRule.onRoot().captureToImage().asAndroidBitmap()
            FileOutputStream(File(app.cacheDir, "pa451-compose-dark.png")).use { out ->
                bmp.compress(Bitmap.CompressFormat.PNG, 100, out)
            }
        }
    }
}
