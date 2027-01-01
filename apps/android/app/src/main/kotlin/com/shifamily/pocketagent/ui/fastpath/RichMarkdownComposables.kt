package com.shifamily.pocketagent.ui.fastpath

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.InlineTextContent
import androidx.compose.foundation.text.appendInlineContent
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.ContentCopy
import androidx.compose.material.icons.rounded.ZoomIn
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.FilterQuality
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.Placeholder
import androidx.compose.ui.text.PlaceholderVerticalAlign
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.shifamily.pocketagent.core.NativeChatMathParser
import com.shifamily.pocketagent.core.NativeChatMermaidDetector
import com.shifamily.pocketagent.core.NativeInlineMathToken
import com.shifamily.pocketagent.core.NativeRichBlockSegment
import com.shifamily.pocketagent.core.NativeRichRenderKind
import com.shifamily.pocketagent.core.NativeRichRendererSecurityPolicy
import com.shifamily.pocketagent.ui.theme.LocalPocketColors
import com.shifamily.pocketagent.ui.theme.PocketColorPalette
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * Reusable rich block composable rendering finished Mermaid diagrams (`mermaid` fences) and
 * display LaTeX blocks (`$$...$$` / `\[...\]`) via [ChatSandboxedRichRenderer] (`PA-451`).
 *
 * Shared between Android Native Chat (`ChatTranscriptList.kt`) and Android Native Notes.
 * While streaming, locked, unstaged, or on malformed input/timeout, falls back cleanly to
 * monospaced source with a >= 48dp "Copy source" action.
 */
@Composable
fun RichMathAndDiagramBlock(
    blockId: String,
    segment: NativeRichBlockSegment,
    isStreaming: Boolean,
    isLocked: Boolean,
    onCopySource: (label: String, source: String) -> Unit,
    onInspectDiagram: ((pngBytes: ByteArray, filename: String) -> Unit)? = null,
    onInspectMath: ((pngBytes: ByteArray, filename: String) -> Unit)? = null,
    modifier: Modifier = Modifier,
) {
    when (segment) {
        is NativeRichBlockSegment.MermaidDiagram -> {
            RichMermaidDiagramCard(
                blockId = blockId,
                source = segment.source,
                isComplete = segment.isComplete,
                isStreaming = isStreaming,
                isLocked = isLocked,
                onCopySource = { onCopySource("Mermaid Source", segment.source) },
                onInspectDiagram = onInspectDiagram,
                modifier = modifier,
            )
        }

        is NativeRichBlockSegment.MathBlock -> {
            RichMathBlockCard(
                blockId = blockId,
                tex = segment.tex,
                isStreaming = isStreaming,
                isLocked = isLocked,
                onCopySource = { onCopySource("LaTeX Source", segment.tex) },
                onInspectMath = onInspectMath,
                modifier = modifier,
            )
        }

        is NativeRichBlockSegment.Markdown -> Unit
    }
}

/**
 * Finished Mermaid diagram card with adaptive light/dark rendering, Source/Diagram toggle,
 * >= 48dp "Copy source" button, tap-to-zoom inspection, and monospaced source fallback.
 */
@Composable
fun RichMermaidDiagramCard(
    blockId: String,
    source: String,
    isComplete: Boolean,
    isStreaming: Boolean,
    isLocked: Boolean,
    onCopySource: () -> Unit,
    onInspectDiagram: ((pngBytes: ByteArray, filename: String) -> Unit)? = null,
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current
    val density = LocalDensity.current
    val configuration = LocalConfiguration.current
    val colors = LocalPocketColors.current
    val scope = rememberCoroutineScope()

    val isDark = colors.isDark
    val maxWidthDp = remember(configuration.screenWidthDp) {
        (configuration.screenWidthDp - 44).coerceIn(260, 640).toFloat()
    }
    val hasAsset = remember(context) { ChatSandboxedRichRenderer.hasBundledMermaidAsset(context) }
    val shouldAttemptRender = NativeChatMermaidDetector.shouldRenderMermaid(
        source = source,
        isStreaming = isStreaming,
        isFenceClosed = isComplete,
        isLocked = isLocked,
    ) && hasAsset

    val wipeGen = ChatSandboxedRichRenderer.currentWipeGeneration
    val renderKey = remember(source, isDark, maxWidthDp, density.density, shouldAttemptRender, wipeGen) {
        "${NativeRichRendererSecurityPolicy.cacheKey(
            kind = NativeRichRenderKind.MERMAID,
            source = source,
            isDark = isDark,
            maxWidthBucketDp = NativeRichRendererSecurityPolicy.widthBucketDp(maxWidthDp),
            densityBucket = (density.density * 100f).toInt(),
        )}:$shouldAttemptRender:$wipeGen"
    }

    var rendered by remember(renderKey) {
        mutableStateOf(
            if (shouldAttemptRender) {
                ChatSandboxedRichRenderer.cachedSnapshot(
                    kind = NativeRichRenderKind.MERMAID,
                    source = source,
                    isDark = isDark,
                    maxWidthDp = maxWidthDp,
                    density = density.density,
                )
            } else {
                null
            },
        )
    }
    var isRendering by remember(renderKey) { mutableStateOf(false) }
    var showingSource by remember(blockId) { mutableStateOf(false) }
    var copied by remember(blockId, source) { mutableStateOf(false) }

    LaunchedEffect(renderKey) {
        if (!shouldAttemptRender) {
            rendered = null
            isRendering = false
            return@LaunchedEffect
        }
        if (rendered != null) {
            isRendering = false
            return@LaunchedEffect
        }
        isRendering = true
        val result = ChatSandboxedRichRenderer.renderMermaid(
            context = context,
            source = source,
            isDark = isDark,
            maxWidthDp = maxWidthDp,
            density = density.density,
            isLockedProvider = { isLocked },
        )
        isRendering = false
        rendered = if (isLocked) null else result
    }

    Surface(
        shape = RoundedCornerShape(12.dp),
        color = colors.Elevated,
        border = BorderStroke(1.dp, colors.Border),
        modifier = modifier
            .fillMaxWidth()
            .testTag("rich.mermaidCard.$blockId"),
    ) {
        Column(modifier = Modifier.fillMaxWidth()) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(start = 12.dp, end = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Text(
                    text = "mermaid",
                    style = MaterialTheme.typography.labelSmall,
                    fontFamily = FontFamily.Monospace,
                    color = colors.TextDim,
                )
                if (isRendering && rendered == null) {
                    CircularProgressIndicator(
                        color = colors.Accent,
                        strokeWidth = 1.8.dp,
                        modifier = Modifier
                            .padding(start = 4.dp)
                            .size(13.dp),
                    )
                }
                Spacer(modifier = Modifier.weight(1f))

                if (rendered != null) {
                    TextButton(
                        onClick = { showingSource = !showingSource },
                        contentPadding = PaddingValues(horizontal = 10.dp, vertical = 6.dp),
                        modifier = Modifier
                            .heightIn(min = 48.dp)
                            .testTag("rich.mermaidToggle.$blockId"),
                    ) {
                        Text(
                            text = if (showingSource) "Diagram" else "Source",
                            style = MaterialTheme.typography.labelSmall,
                            color = colors.TextDim,
                        )
                    }
                }

                TextButton(
                    enabled = !isLocked,
                    onClick = {
                        if (!isLocked) {
                            onCopySource()
                            copied = true
                            scope.launch {
                                delay(1_500L)
                                copied = false
                            }
                        }
                    },
                    contentPadding = PaddingValues(horizontal = 10.dp, vertical = 6.dp),
                    modifier = Modifier
                        .heightIn(min = 48.dp)
                        .testTag("rich.mermaidCopy.$blockId"),
                ) {
                    Icon(
                        imageVector = if (copied) Icons.Rounded.Check else Icons.Rounded.ContentCopy,
                        contentDescription = null,
                        tint = if (copied) colors.Ok else colors.TextDim,
                        modifier = Modifier.size(14.dp),
                    )
                    Spacer(Modifier.width(4.dp))
                    Text(
                        text = if (copied) "Copied" else "Copy source",
                        style = MaterialTheme.typography.labelSmall,
                        color = if (copied) colors.Ok else colors.TextDim,
                    )
                }
            }

            val snap = rendered
            if (snap != null && !showingSource && !isLocked) {
                val pngBytes = snap.pngBytes
                val canInspect = onInspectDiagram != null && pngBytes != null && !isLocked
                val boxHeightDp = snap.logicalHeightDp.coerceIn(100f, 560f).dp
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(start = 10.dp, end = 10.dp, bottom = 10.dp)
                        .clip(RoundedCornerShape(8.dp))
                        .then(
                            if (canInspect) {
                                Modifier.clickable(role = Role.Button) {
                                    onInspectDiagram(pngBytes, "diagram.png")
                                }
                            } else {
                                Modifier
                            },
                        )
                        .semantics { contentDescription = "Mermaid diagram. Tap to inspect and zoom." }
                        .testTag("rich.mermaidImage.$blockId"),
                    contentAlignment = Alignment.Center,
                ) {
                    Image(
                        bitmap = snap.imageBitmap,
                        contentDescription = "Mermaid diagram",
                        contentScale = ContentScale.Fit,
                        filterQuality = FilterQuality.High,
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(min = 80.dp, max = boxHeightDp),
                    )
                    if (canInspect) {
                        Surface(
                            shape = RoundedCornerShape(8.dp),
                            color = colors.Background.copy(alpha = 0.85f),
                            border = BorderStroke(1.dp, colors.Border),
                            modifier = Modifier
                                .align(Alignment.BottomEnd)
                                .padding(6.dp),
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.ZoomIn,
                                contentDescription = "Zoom diagram",
                                tint = colors.TextDim,
                                modifier = Modifier
                                    .padding(4.dp)
                                    .size(16.dp),
                            )
                        }
                    }
                }
            } else {
                SelectionContainer {
                    Text(
                        text = source,
                        fontFamily = FontFamily.Monospace,
                        fontSize = 12.5.sp,
                        lineHeight = 18.sp,
                        color = colors.Text,
                        modifier = Modifier
                            .fillMaxWidth()
                            .horizontalScroll(rememberScrollState())
                            .padding(start = 12.dp, end = 12.dp, bottom = 12.dp)
                            .testTag("rich.mermaidSource.$blockId"),
                    )
                }
            }
        }
    }
}

/**
 * Display LaTeX math block (`$$...$$` / `\[...\]`) rendered via [ChatSandboxedRichRenderer],
 * with horizontal scroll for wide equations, >= 48dp "Copy source" button, and monospaced source fallback.
 */
@Composable
fun RichMathBlockCard(
    blockId: String,
    tex: String,
    isStreaming: Boolean,
    isLocked: Boolean,
    onCopySource: () -> Unit,
    onInspectMath: ((pngBytes: ByteArray, filename: String) -> Unit)? = null,
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current
    val density = LocalDensity.current
    val configuration = LocalConfiguration.current
    val colors = LocalPocketColors.current
    val scope = rememberCoroutineScope()

    val isDark = colors.isDark
    val maxWidthDp = remember(configuration.screenWidthDp) {
        (configuration.screenWidthDp - 44).coerceIn(260, 640).toFloat()
    }
    val hasAsset = remember(context) { ChatSandboxedRichRenderer.hasBundledKaTeXAssets(context) }
    val shouldAttemptRender = NativeChatMermaidDetector.shouldRenderMath(
        tex = tex,
        isStreaming = isStreaming,
        isLocked = isLocked,
    ) && hasAsset

    val wipeGen = ChatSandboxedRichRenderer.currentWipeGeneration
    val renderKey = remember(tex, isDark, maxWidthDp, density.density, shouldAttemptRender, wipeGen) {
        "${NativeRichRendererSecurityPolicy.cacheKey(
            kind = NativeRichRenderKind.MATH_BLOCK,
            source = tex,
            isDark = isDark,
            maxWidthBucketDp = NativeRichRendererSecurityPolicy.widthBucketDp(maxWidthDp),
            densityBucket = (density.density * 100f).toInt(),
        )}:$shouldAttemptRender:$wipeGen"
    }

    var rendered by remember(renderKey) {
        mutableStateOf(
            if (shouldAttemptRender) {
                ChatSandboxedRichRenderer.cachedSnapshot(
                    kind = NativeRichRenderKind.MATH_BLOCK,
                    source = tex,
                    isDark = isDark,
                    maxWidthDp = maxWidthDp,
                    density = density.density,
                )
            } else {
                null
            },
        )
    }
    var copied by remember(blockId, tex) { mutableStateOf(false) }

    LaunchedEffect(renderKey) {
        if (!shouldAttemptRender) {
            rendered = null
            return@LaunchedEffect
        }
        if (rendered != null) return@LaunchedEffect
        val result = ChatSandboxedRichRenderer.renderMath(
            context = context,
            tex = tex,
            displayMode = true,
            isDark = isDark,
            maxWidthDp = maxWidthDp,
            density = density.density,
            isLockedProvider = { isLocked },
        )
        rendered = if (isLocked) null else result
    }

    Surface(
        shape = RoundedCornerShape(10.dp),
        color = colors.Elevated,
        border = BorderStroke(1.dp, colors.Border),
        modifier = modifier
            .fillMaxWidth()
            .testTag("rich.mathBlockCard.$blockId"),
    ) {
        Column(modifier = Modifier.fillMaxWidth()) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(start = 12.dp, end = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    text = "math",
                    style = MaterialTheme.typography.labelSmall,
                    fontFamily = FontFamily.Monospace,
                    color = colors.TextDim,
                )
                TextButton(
                    enabled = !isLocked,
                    onClick = {
                        if (!isLocked) {
                            onCopySource()
                            copied = true
                            scope.launch {
                                delay(1_500L)
                                copied = false
                            }
                        }
                    },
                    contentPadding = PaddingValues(horizontal = 10.dp, vertical = 6.dp),
                    modifier = Modifier
                        .heightIn(min = 48.dp)
                        .testTag("rich.mathBlockCopy.$blockId"),
                ) {
                    Icon(
                        imageVector = if (copied) Icons.Rounded.Check else Icons.Rounded.ContentCopy,
                        contentDescription = null,
                        tint = if (copied) colors.Ok else colors.TextDim,
                        modifier = Modifier.size(14.dp),
                    )
                    Spacer(Modifier.width(4.dp))
                    Text(
                        text = if (copied) "Copied" else "Copy source",
                        style = MaterialTheme.typography.labelSmall,
                        color = if (copied) colors.Ok else colors.TextDim,
                    )
                }
            }

            val snap = rendered
            if (snap != null && !isLocked) {
                val pngBytes = snap.pngBytes
                val canInspect = onInspectMath != null && pngBytes != null && !isLocked
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(start = 10.dp, end = 10.dp, bottom = 10.dp)
                        .clip(RoundedCornerShape(8.dp))
                        .then(
                            if (canInspect) {
                                Modifier.clickable(role = Role.Button) {
                                    onInspectMath(pngBytes, "equation.png")
                                }
                            } else {
                                Modifier
                            },
                        )
                        .semantics {
                            contentDescription = if (canInspect) {
                                "Math expression: $tex. Tap to inspect and zoom."
                            } else {
                                "Math expression: $tex"
                            }
                        }
                        .testTag("rich.mathBlockImage.$blockId"),
                    contentAlignment = Alignment.Center,
                ) {
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .horizontalScroll(rememberScrollState())
                            .padding(horizontal = 4.dp, vertical = 4.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Image(
                            bitmap = snap.imageBitmap,
                            contentDescription = "Math expression: $tex",
                            contentScale = ContentScale.Fit,
                            filterQuality = FilterQuality.High,
                            modifier = Modifier
                                .width(snap.logicalWidthDp.dp)
                                .height(snap.logicalHeightDp.dp),
                        )
                    }
                    if (canInspect) {
                        Surface(
                            shape = RoundedCornerShape(8.dp),
                            color = colors.Background.copy(alpha = 0.85f),
                            border = BorderStroke(1.dp, colors.Border),
                            modifier = Modifier
                                .align(Alignment.BottomEnd)
                                .padding(4.dp),
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.ZoomIn,
                                contentDescription = "Zoom equation",
                                tint = colors.TextDim,
                                modifier = Modifier
                                    .padding(4.dp)
                                    .size(16.dp),
                            )
                        }
                    }
                }
            } else {
                SelectionContainer {
                    Text(
                        text = tex,
                        fontFamily = FontFamily.Monospace,
                        fontSize = 12.5.sp,
                        lineHeight = 18.sp,
                        color = colors.Text,
                        modifier = Modifier
                            .fillMaxWidth()
                            .horizontalScroll(rememberScrollState())
                            .padding(start = 12.dp, end = 12.dp, bottom = 12.dp)
                            .testTag("rich.mathBlockSource.$blockId"),
                    )
                }
            }
        }
    }
}

private data class UniqueInlineMathKey(
    val id: String,
    val tex: String,
    val displayMode: Boolean,
)

/**
 * Reusable prose composable rendering inline Markdown interleaved with inline LaTeX math
 * (`$...$`, `$$...$$`, `\(...\)`, `\[...\]`) via Jetpack Compose [InlineTextContent] (`PA-451`).
 *
 * Shared between Android Native Chat (`ChatTranscriptList.kt`) and Android Native Notes.
 * - Zero overhead for plain prose or streaming turns (skips math splitting entirely when
 *   [isStreaming] is true or no `$` / `\(` / `\[` hints exist).
 * - Renders rendered inline KaTeX formulas as density-scaled [InlineTextContent] with raw LaTeX
 *   as `alternateText` so `SelectionContainer` preserves copyable source.
 * - Falls back seamlessly to inline monospaced raw source when assets are absent, while
 *   streaming/locked, or if KaTeX rejects malformed TeX.
 */
@Composable
fun RichMarkdownParagraph(
    raw: String,
    style: TextStyle,
    color: Color,
    isStreaming: Boolean,
    isLocked: Boolean,
    appendInlineMarkdown: AnnotatedString.Builder.(String, PocketColorPalette) -> Unit,
    modifier: Modifier = Modifier,
    textAlign: TextAlign? = null,
    selectable: Boolean = true,
) {
    val colors = LocalPocketColors.current
    val tokens = remember(raw, isStreaming) {
        if (isStreaming || (!raw.contains('$') && !raw.contains("\\(") && !raw.contains("\\["))) {
            listOf(NativeInlineMathToken.Text(raw))
        } else {
            NativeChatMathParser.splitInlineMath(raw)
        }
    }

    val uniqueMathItems = remember(tokens) {
        val seen = LinkedHashSet<String>()
        val items = ArrayList<UniqueInlineMathKey>()
        for (token in tokens) {
            if (token is NativeInlineMathToken.Math) {
                val id = "${if (token.displayMode) "b" else "i"}:${token.tex}"
                if (seen.add(id)) {
                    items.add(UniqueInlineMathKey(id = id, tex = token.tex, displayMode = token.displayMode))
                }
            }
        }
        items
    }

    if (uniqueMathItems.isEmpty()) {
        val plain = remember(raw, colors) {
            buildAnnotatedString { appendInlineMarkdown(raw, colors) }
        }
        if (selectable) {
            SelectionContainer(modifier = modifier) {
                Text(text = plain, style = style, color = color, textAlign = textAlign)
            }
        } else {
            Text(text = plain, style = style, color = color, textAlign = textAlign, modifier = modifier)
        }
        return
    }

    val context = LocalContext.current
    val density = LocalDensity.current
    val configuration = LocalConfiguration.current
    val isDark = colors.isDark
    val maxWidthDp = remember(configuration.screenWidthDp) {
        (configuration.screenWidthDp - 44).coerceIn(260, 640).toFloat()
    }
    val hasAsset = remember(context) { ChatSandboxedRichRenderer.hasBundledKaTeXAssets(context) }
    val shouldAttemptRender = !isStreaming && !isLocked && hasAsset
    val wipeGen = ChatSandboxedRichRenderer.currentWipeGeneration
    val batchKey = remember(uniqueMathItems, isDark, maxWidthDp, density.density, shouldAttemptRender, wipeGen) {
        buildString {
            uniqueMathItems.forEach { item ->
                append(item.id)
                append('|')
            }
            append(isDark)
            append(':')
            append(NativeRichRendererSecurityPolicy.widthBucketDp(maxWidthDp))
            append(':')
            append((density.density * 100f).toInt())
            append(':')
            append(shouldAttemptRender)
            append(':')
            append(wipeGen)
        }
    }

    var renderedById by remember(batchKey) {
        val initial = LinkedHashMap<String, RichRenderedSnapshot>()
        if (shouldAttemptRender) {
            for (item in uniqueMathItems) {
                val kind = if (item.displayMode) NativeRichRenderKind.MATH_BLOCK else NativeRichRenderKind.MATH_INLINE
                ChatSandboxedRichRenderer.cachedSnapshot(
                    kind = kind,
                    source = item.tex,
                    isDark = isDark,
                    maxWidthDp = maxWidthDp,
                    density = density.density,
                )?.let { initial[item.id] = it }
            }
        }
        mutableStateOf<Map<String, RichRenderedSnapshot>>(initial)
    }

    LaunchedEffect(batchKey) {
        if (!shouldAttemptRender) {
            renderedById = emptyMap()
            return@LaunchedEffect
        }
        val missing = uniqueMathItems.filter { it.id !in renderedById }
        if (missing.isEmpty()) return@LaunchedEffect

        val updated = LinkedHashMap(renderedById)
        var changed = false
        for (item in missing) {
            if (!NativeChatMermaidDetector.shouldRenderMath(item.tex, isStreaming = false, isLocked = isLocked)) {
                continue
            }
            val snap = ChatSandboxedRichRenderer.renderMath(
                context = context,
                tex = item.tex,
                displayMode = item.displayMode,
                isDark = isDark,
                maxWidthDp = maxWidthDp,
                density = density.density,
                isLockedProvider = { isLocked },
            )
            if (snap != null && !isLocked) {
                updated[item.id] = snap
                changed = true
            }
        }
        if (changed && !isLocked) {
            renderedById = updated
        }
    }

    val (annotated, inlineContentMap) = remember(tokens, renderedById, colors, density.density, density.fontScale, isLocked) {
        val contentMap = LinkedHashMap<String, InlineTextContent>()
        val text = buildAnnotatedString {
            tokens.forEachIndexed { idx, token ->
                when (token) {
                    is NativeInlineMathToken.Text -> appendInlineMarkdown(token.value, colors)
                    is NativeInlineMathToken.Math -> {
                        val lookupId = "${if (token.displayMode) "b" else "i"}:${token.tex}"
                        val snap = if (isLocked) null else renderedById[lookupId]
                        if (snap != null) {
                            val slotId = "math_$idx"
                            val widthSp = with(density) { snap.logicalWidthDp.dp.toSp() }
                            val heightSp = with(density) { snap.logicalHeightDp.dp.toSp() }
                            appendInlineContent(id = slotId, alternateText = token.raw)
                            contentMap[slotId] = InlineTextContent(
                                placeholder = Placeholder(
                                    width = widthSp,
                                    height = heightSp,
                                    placeholderVerticalAlign = PlaceholderVerticalAlign.TextCenter,
                                ),
                            ) {
                                Image(
                                    bitmap = snap.imageBitmap,
                                    contentDescription = token.tex,
                                    contentScale = ContentScale.Fit,
                                    filterQuality = FilterQuality.High,
                                    modifier = Modifier
                                        .fillMaxSize()
                                        .testTag("rich.inlineMathImage"),
                                )
                            }
                        } else {
                            withStyle(
                                SpanStyle(
                                    fontFamily = FontFamily.Monospace,
                                    fontSize = 12.5.sp,
                                    background = colors.Elevated,
                                    color = color,
                                ),
                            ) {
                                append(token.raw)
                            }
                        }
                    }
                }
            }
        }
        text to contentMap
    }

    if (selectable) {
        SelectionContainer(modifier = modifier) {
            Text(
                text = annotated,
                inlineContent = inlineContentMap,
                style = style,
                color = color,
                textAlign = textAlign,
            )
        }
    } else {
        Text(
            text = annotated,
            inlineContent = inlineContentMap,
            style = style,
            color = color,
            textAlign = textAlign,
            modifier = modifier,
        )
    }
}
