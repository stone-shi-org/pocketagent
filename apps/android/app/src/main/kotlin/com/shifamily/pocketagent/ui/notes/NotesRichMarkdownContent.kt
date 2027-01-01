package com.shifamily.pocketagent.ui.notes

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.InlineTextContent
import androidx.compose.foundation.text.appendInlineContent
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.HelpOutline
import androidx.compose.material.icons.rounded.BugReport
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.CheckBox
import androidx.compose.material.icons.rounded.CheckBoxOutlineBlank
import androidx.compose.material.icons.rounded.CheckCircleOutline
import androidx.compose.material.icons.rounded.ContentCopy
import androidx.compose.material.icons.rounded.Description
import androidx.compose.material.icons.rounded.ErrorOutline
import androidx.compose.material.icons.rounded.ExpandLess
import androidx.compose.material.icons.rounded.ExpandMore
import androidx.compose.material.icons.rounded.FormatQuote
import androidx.compose.material.icons.rounded.Info
import androidx.compose.material.icons.rounded.Lightbulb
import androidx.compose.material.icons.rounded.WarningAmber
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.FilterQuality
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.Placeholder
import androidx.compose.ui.text.PlaceholderVerticalAlign
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.withLink
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.shifamily.pocketagent.core.NativeChatMathParser
import com.shifamily.pocketagent.core.NativeChatMermaidDetector
import com.shifamily.pocketagent.core.NativeCodeHighlighter
import com.shifamily.pocketagent.core.NativeCodeTokenKind
import com.shifamily.pocketagent.core.NativeInlineMathToken
import com.shifamily.pocketagent.core.NativeMarkdownInlineSegment
import com.shifamily.pocketagent.core.NativeNoteAnnotation
import com.shifamily.pocketagent.core.NativeNoteAnnotationDisplayMode
import com.shifamily.pocketagent.core.NativeNoteAnnotationKind
import com.shifamily.pocketagent.core.NativeNoteEmbedResolver
import com.shifamily.pocketagent.core.NativeNoteEmbedTarget
import com.shifamily.pocketagent.core.NativeNoteInlineAnnotationMatcher
import com.shifamily.pocketagent.core.NativeNoteMarkdownBlock
import com.shifamily.pocketagent.core.NativeNoteMarkdownParser
import com.shifamily.pocketagent.core.NativeRichBlockSegment
import com.shifamily.pocketagent.core.NativeRichNoteBlock
import com.shifamily.pocketagent.core.NativeRichRenderKind
import com.shifamily.pocketagent.core.NativeRichRendererSecurityPolicy
import com.shifamily.pocketagent.core.NativeVaultImageResolution
import com.shifamily.pocketagent.core.NativeVaultImageResolver
import com.shifamily.pocketagent.ui.fastpath.ChatImagePreviewTarget
import com.shifamily.pocketagent.ui.fastpath.ChatSandboxedRichRenderer
import com.shifamily.pocketagent.ui.fastpath.RichMathAndDiagramBlock
import com.shifamily.pocketagent.ui.fastpath.RichRenderedSnapshot
import com.shifamily.pocketagent.ui.theme.LocalPocketColors
import com.shifamily.pocketagent.ui.theme.PocketColorPalette
import com.shifamily.pocketagent.ui.theme.PocketColors
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * Renders a single [NativeRichNoteBlock] inside `NativeNoteReaderScreen` or an embedded note
 * (`PA-457`): Mermaid diagrams, display KaTeX math, vault images, nested note embeds, inline
 * KaTeX math, syntax-highlighted code cards, and case-insensitive Find highlighting.
 */
@Composable
internal fun NotesRichMarkdownBlockView(
    block: NativeRichNoteBlock,
    richContext: NotesRichRenderContext?,
    inFlightCheckboxLines: Set<Int>,
    interactiveCheckboxes: Boolean,
    annotations: List<NativeNoteAnnotation>,
    findQuery: String,
    activeFindStartInBlock: Int?,
    onToggleCheckbox: (Int) -> Unit,
    onWikilinkTap: (String) -> Unit,
    onTagTap: ((String) -> Unit)?,
    onCopySource: (label: String, source: String) -> Unit,
    modifier: Modifier = Modifier,
    onAnnotationTap: ((NativeNoteAnnotation) -> Unit)? = null,
) {
    val isLocked = richContext?.isLocked == true
    when (val seg = block.segment) {
        is NativeRichBlockSegment.MermaidDiagram,
        is NativeRichBlockSegment.MathBlock,
        -> {
            RichMathAndDiagramBlock(
                blockId = "note-${block.id}",
                segment = seg,
                isStreaming = false,
                isLocked = isLocked,
                onCopySource = onCopySource,
                onInspectDiagram = richContext?.let { ctx ->
                    { pngBytes, filename ->
                        ctx.onOpenImagePreview(
                            ChatImagePreviewTarget.RenderedImage(
                                pngBytes = pngBytes,
                                filename = filename,
                            ),
                        )
                    }
                },
                onInspectMath = richContext?.let { ctx ->
                    { pngBytes, filename ->
                        ctx.onOpenImagePreview(
                            ChatImagePreviewTarget.RenderedImage(
                                pngBytes = pngBytes,
                                filename = filename,
                            ),
                        )
                    }
                },
                modifier = modifier,
            )
        }

        is NativeRichBlockSegment.Markdown -> {
            NotesRichStandardBlockView(
                block = seg.block,
                richContext = richContext,
                inFlightCheckboxLines = inFlightCheckboxLines,
                interactiveCheckboxes = interactiveCheckboxes,
                annotations = annotations,
                findQuery = findQuery,
                activeFindStartInBlock = activeFindStartInBlock,
                onToggleCheckbox = onToggleCheckbox,
                onWikilinkTap = onWikilinkTap,
                onTagTap = onTagTap,
                onCopySource = onCopySource,
                onAnnotationTap = onAnnotationTap,
                modifier = modifier,
            )
        }
    }
}

/** Non-lazy column of rich blocks reused inside nested embedded notes (`PA-457`). */
@Composable
internal fun NotesRichMarkdownBlocksColumn(
    blocks: List<NativeRichNoteBlock>,
    richContext: NotesRichRenderContext?,
    inFlightCheckboxLines: Set<Int>,
    interactiveCheckboxes: Boolean,
    annotations: List<NativeNoteAnnotation>,
    findQuery: String,
    onToggleCheckbox: (Int) -> Unit,
    onWikilinkTap: (String) -> Unit,
    onTagTap: ((String) -> Unit)?,
    onCopySource: (label: String, source: String) -> Unit,
    modifier: Modifier = Modifier,
    onAnnotationTap: ((NativeNoteAnnotation) -> Unit)? = null,
) {
    Column(
        modifier = modifier,
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        for (block in blocks) {
            NotesRichMarkdownBlockView(
                block = block,
                richContext = richContext,
                inFlightCheckboxLines = inFlightCheckboxLines,
                interactiveCheckboxes = interactiveCheckboxes,
                annotations = annotations,
                findQuery = findQuery,
                activeFindStartInBlock = null,
                onToggleCheckbox = onToggleCheckbox,
                onWikilinkTap = onWikilinkTap,
                onTagTap = onTagTap,
                onCopySource = onCopySource,
                onAnnotationTap = onAnnotationTap,
            )
        }
    }
}

@Composable
private fun NotesRichStandardBlockView(
    block: NativeNoteMarkdownBlock,
    richContext: NotesRichRenderContext?,
    inFlightCheckboxLines: Set<Int>,
    interactiveCheckboxes: Boolean,
    annotations: List<NativeNoteAnnotation>,
    findQuery: String,
    activeFindStartInBlock: Int?,
    onToggleCheckbox: (Int) -> Unit,
    onWikilinkTap: (String) -> Unit,
    onTagTap: ((String) -> Unit)?,
    onCopySource: (label: String, source: String) -> Unit,
    onAnnotationTap: ((NativeNoteAnnotation) -> Unit)? = null,
    modifier: Modifier = Modifier,
) {
    val colors = LocalPocketColors.current
    val isLocked = richContext?.isLocked == true

    when (block) {
        is NativeNoteMarkdownBlock.Heading -> {
            val style = when (block.level) {
                1 -> MaterialTheme.typography.headlineSmall.copy(fontWeight = FontWeight.Bold)
                2 -> MaterialTheme.typography.titleLarge.copy(fontWeight = FontWeight.Bold)
                3 -> MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold)
                else -> MaterialTheme.typography.titleSmall.copy(fontWeight = FontWeight.SemiBold)
            }
            val segments = remember(block.text) {
                NativeNoteMarkdownParser.parseInlineSegments(block.text)
            }
            SelectionContainer(modifier = modifier) {
                NotesRichInlineText(
                    segments = segments,
                    style = style,
                    color = colors.Text,
                    isLocked = isLocked,
                    annotations = annotations,
                    findQuery = findQuery,
                    activeFindStartInBlock = activeFindStartInBlock,
                    onWikilinkTap = onWikilinkTap,
                    onTagTap = onTagTap,
                    onAnnotationTap = onAnnotationTap,
                    modifier = Modifier.padding(top = if (block.level <= 2) 6.dp else 2.dp),
                )
            }
        }

        is NativeNoteMarkdownBlock.Paragraph -> {
            NotesRichParagraphWithMedia(
                segments = block.segments,
                richContext = richContext,
                style = MaterialTheme.typography.bodyMedium.copy(lineHeight = 22.sp),
                color = colors.Text,
                annotations = annotations,
                findQuery = findQuery,
                activeFindStartInBlock = activeFindStartInBlock,
                onWikilinkTap = onWikilinkTap,
                onTagTap = onTagTap,
                onCopySource = onCopySource,
                onAnnotationTap = onAnnotationTap,
                modifier = modifier,
            )
        }

        is NativeNoteMarkdownBlock.CodeBlock -> {
            NotesRichCodeCard(
                language = block.language,
                code = block.code,
                findQuery = findQuery,
                activeFindStartInBlock = activeFindStartInBlock,
                onCopy = { onCopySource("Code", block.code) },
                modifier = modifier,
            )
        }

        is NativeNoteMarkdownBlock.Table -> {
            NotesRichTableCard(
                headers = block.headers,
                alignments = block.alignments,
                rows = block.rows,
                isLocked = isLocked,
                findQuery = findQuery,
                onWikilinkTap = onWikilinkTap,
                onTagTap = onTagTap,
                modifier = modifier,
            )
        }

        is NativeNoteMarkdownBlock.Callout -> {
            NotesRichCalloutCard(
                callout = block,
                richContext = richContext,
                findQuery = findQuery,
                onWikilinkTap = onWikilinkTap,
                onTagTap = onTagTap,
                onCopySource = onCopySource,
                modifier = modifier,
            )
        }

        is NativeNoteMarkdownBlock.Blockquote -> {
            Row(
                modifier = modifier
                    .fillMaxWidth()
                    .height(IntrinsicSize.Min),
            ) {
                Box(
                    modifier = Modifier
                        .width(3.dp)
                        .fillMaxHeight()
                        .background(colors.BorderStrong, RoundedCornerShape(2.dp)),
                )
                Spacer(Modifier.width(12.dp))
                NotesRichParagraphWithMedia(
                    segments = block.segments,
                    richContext = richContext,
                    style = MaterialTheme.typography.bodyMedium.copy(
                        fontStyle = FontStyle.Italic,
                        lineHeight = 21.sp,
                    ),
                    color = colors.TextDim,
                    annotations = annotations,
                    findQuery = findQuery,
                    activeFindStartInBlock = activeFindStartInBlock,
                    onWikilinkTap = onWikilinkTap,
                    onTagTap = onTagTap,
                    onCopySource = onCopySource,
                    onAnnotationTap = onAnnotationTap,
                    modifier = Modifier
                        .weight(1f)
                        .padding(vertical = 2.dp),
                )
            }
        }

        is NativeNoteMarkdownBlock.ChecklistItem -> {
            val isBusy = block.line in inFlightCheckboxLines
            Row(
                modifier = modifier
                    .fillMaxWidth()
                    .padding(start = (block.indentLevel * 18).dp)
                    .clip(RoundedCornerShape(8.dp))
                    .clickable(enabled = interactiveCheckboxes && !isBusy) {
                        onToggleCheckbox(block.line)
                    }
                    .padding(vertical = 3.dp, horizontal = 2.dp)
                    .testTag("notesReader.checkbox.${block.line}"),
                verticalAlignment = Alignment.Top,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                if (isBusy) {
                    CircularProgressIndicator(
                        modifier = Modifier
                            .padding(top = 2.dp)
                            .size(18.dp),
                        strokeWidth = 2.dp,
                        color = colors.Accent,
                    )
                } else {
                    Icon(
                        imageVector = if (block.checked) {
                            Icons.Rounded.CheckBox
                        } else {
                            Icons.Rounded.CheckBoxOutlineBlank
                        },
                        contentDescription = if (block.checked) "Completed task" else "Incomplete task",
                        tint = if (block.checked) colors.Ok else colors.Accent,
                        modifier = Modifier
                            .padding(top = 1.dp)
                            .size(20.dp),
                    )
                }
                NotesRichInlineText(
                    segments = block.segments,
                    style = MaterialTheme.typography.bodyMedium.copy(
                        lineHeight = 21.sp,
                        textDecoration = if (block.checked) TextDecoration.LineThrough else TextDecoration.None,
                    ),
                    color = if (block.checked) colors.TextDim else colors.Text,
                    isLocked = isLocked,
                    annotations = annotations,
                    findQuery = findQuery,
                    activeFindStartInBlock = activeFindStartInBlock,
                    onWikilinkTap = onWikilinkTap,
                    onTagTap = onTagTap,
                    onAnnotationTap = onAnnotationTap,
                    modifier = Modifier.weight(1f),
                )
            }
        }

        is NativeNoteMarkdownBlock.BulletItem -> {
            Row(
                modifier = modifier
                    .fillMaxWidth()
                    .padding(start = (block.indentLevel * 18).dp),
                verticalAlignment = Alignment.Top,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(
                    text = "•",
                    style = MaterialTheme.typography.bodyMedium,
                    fontWeight = FontWeight.Bold,
                    color = colors.TextDim,
                )
                NotesRichParagraphWithMedia(
                    segments = block.segments,
                    richContext = richContext,
                    style = MaterialTheme.typography.bodyMedium.copy(lineHeight = 21.sp),
                    color = colors.Text,
                    annotations = annotations,
                    findQuery = findQuery,
                    activeFindStartInBlock = activeFindStartInBlock,
                    onWikilinkTap = onWikilinkTap,
                    onTagTap = onTagTap,
                    onCopySource = onCopySource,
                    onAnnotationTap = onAnnotationTap,
                    modifier = Modifier.weight(1f),
                )
            }
        }

        is NativeNoteMarkdownBlock.NumberedItem -> {
            Row(
                modifier = modifier
                    .fillMaxWidth()
                    .padding(start = (block.indentLevel * 18).dp),
                verticalAlignment = Alignment.Top,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(
                    text = "${block.number}.",
                    style = MaterialTheme.typography.bodyMedium,
                    fontWeight = FontWeight.Medium,
                    color = colors.TextDim,
                )
                NotesRichParagraphWithMedia(
                    segments = block.segments,
                    richContext = richContext,
                    style = MaterialTheme.typography.bodyMedium.copy(lineHeight = 21.sp),
                    color = colors.Text,
                    annotations = annotations,
                    findQuery = findQuery,
                    activeFindStartInBlock = activeFindStartInBlock,
                    onWikilinkTap = onWikilinkTap,
                    onTagTap = onTagTap,
                    onCopySource = onCopySource,
                    onAnnotationTap = onAnnotationTap,
                    modifier = Modifier.weight(1f),
                )
            }
        }

        NativeNoteMarkdownBlock.Divider -> {
            HorizontalDivider(
                color = colors.Border,
                modifier = modifier.padding(vertical = 4.dp),
            )
        }
    }
}

// ---- Inline Media & Note Embed Flow Splitter ----

private sealed class ParagraphFlowPart {
    data class Prose(val segments: List<NativeMarkdownInlineSegment>) : ParagraphFlowPart()
    data class VaultImage(val resolution: NativeVaultImageResolution) : ParagraphFlowPart()
    data class EmbeddedNote(val target: NativeNoteEmbedTarget) : ParagraphFlowPart()
}

private fun splitParagraphIntoFlowParts(
    segments: List<NativeMarkdownInlineSegment>,
    richContext: NotesRichRenderContext?,
): List<ParagraphFlowPart> {
    if (richContext == null || richContext.baseUrlString.isNullOrBlank()) {
        return listOf(ParagraphFlowPart.Prose(segments))
    }
    val baseUrl = richContext.baseUrlString
    val result = ArrayList<ParagraphFlowPart>()
    val pendingProse = ArrayList<NativeMarkdownInlineSegment>()

    fun flushProse() {
        val hasVisible = pendingProse.any { seg ->
            when (seg) {
                is NativeMarkdownInlineSegment.Text -> seg.value.isNotBlank()
                else -> true
            }
        }
        if (hasVisible) {
            result.add(ParagraphFlowPart.Prose(pendingProse.toList()))
        }
        pendingProse.clear()
    }

    for (seg in segments) {
        when (seg) {
            is NativeMarkdownInlineSegment.Wikilink -> {
                if (seg.isEmbed) {
                    val imgRes = NativeVaultImageResolver.resolveObsidianImageEmbed(
                        rawInner = seg.rawInner,
                        entries = richContext.entries,
                        sourcePath = richContext.sourcePath,
                        aliasesByPath = richContext.aliasesByPath,
                        vaultId = richContext.vaultId,
                        hostId = richContext.hostId,
                        baseUrlString = baseUrl,
                        isTreeTruncated = richContext.isTreeTruncated,
                    )
                    if (imgRes != null) {
                        flushProse()
                        result.add(ParagraphFlowPart.VaultImage(imgRes))
                    } else {
                        val noteTarget = NativeNoteEmbedResolver.resolveNoteEmbed(
                            rawInner = seg.rawInner,
                            entries = richContext.entries,
                            sourcePath = richContext.sourcePath,
                            aliasesByPath = richContext.aliasesByPath,
                        )
                        if (noteTarget != null) {
                            flushProse()
                            result.add(ParagraphFlowPart.EmbeddedNote(noteTarget))
                        } else {
                            pendingProse.add(seg)
                        }
                    }
                } else {
                    pendingProse.add(seg)
                }
            }

            is NativeMarkdownInlineSegment.Text -> {
                if (!seg.value.contains("![")) {
                    pendingProse.add(seg)
                } else {
                    splitTextForMarkdownImages(
                        text = seg.value,
                        richContext = richContext,
                        baseUrl = baseUrl,
                        pendingProse = pendingProse,
                        flushProse = ::flushProse,
                        emitImage = { res -> result.add(ParagraphFlowPart.VaultImage(res)) },
                    )
                }
            }

            is NativeMarkdownInlineSegment.Tag -> pendingProse.add(seg)
        }
    }
    flushProse()
    return if (result.isEmpty()) listOf(ParagraphFlowPart.Prose(segments)) else result
}

private fun splitTextForMarkdownImages(
    text: String,
    richContext: NotesRichRenderContext,
    baseUrl: String,
    pendingProse: MutableList<NativeMarkdownInlineSegment>,
    flushProse: () -> Unit,
    emitImage: (NativeVaultImageResolution) -> Unit,
) {
    val len = text.length
    var cursor = 0
    var plainStart = 0
    var inInlineCode = false

    while (cursor < len) {
        if (text[cursor] == '`') {
            inInlineCode = !inInlineCode
            cursor += 1
            continue
        }
        if (!inInlineCode && cursor + 1 < len && text[cursor] == '!' && text[cursor + 1] == '[') {
            val closeBracket = text.indexOf(']', cursor + 2)
            if (closeBracket > cursor + 1 && closeBracket + 1 < len && text[closeBracket + 1] == '(') {
                val closeParen = findMatchingParen(text, closeBracket + 2)
                if (closeParen > closeBracket + 2) {
                    val altText = text.substring(cursor + 2, closeBracket)
                    val targetRaw = text.substring(closeBracket + 2, closeParen).trim()
                    if (targetRaw.isNotEmpty()) {
                        if (cursor > plainStart) {
                            pendingProse.add(NativeMarkdownInlineSegment.Text(text.substring(plainStart, cursor)))
                        }
                        flushProse()
                        val resolution = NativeVaultImageResolver.resolveMarkdownImage(
                            alt = altText,
                            href = targetRaw,
                            entries = richContext.entries,
                            sourcePath = richContext.sourcePath,
                            aliasesByPath = richContext.aliasesByPath,
                            vaultId = richContext.vaultId,
                            hostId = richContext.hostId,
                            baseUrlString = baseUrl,
                            isTreeTruncated = richContext.isTreeTruncated,
                        )
                        emitImage(resolution)
                        cursor = closeParen + 1
                        plainStart = cursor
                        continue
                    }
                }
            }
        }
        cursor += 1
    }

    if (plainStart < len) {
        pendingProse.add(NativeMarkdownInlineSegment.Text(text.substring(plainStart)))
    }
}

private fun findMatchingParen(text: String, start: Int): Int {
    var depth = 1
    var i = start
    while (i < text.length) {
        when (text[i]) {
            '(' -> depth += 1
            ')' -> {
                depth -= 1
                if (depth == 0) return i
            }
            '\n' -> return -1
        }
        i += 1
    }
    return -1
}

@Composable
private fun NotesRichParagraphWithMedia(
    segments: List<NativeMarkdownInlineSegment>,
    richContext: NotesRichRenderContext?,
    style: TextStyle,
    color: Color,
    annotations: List<NativeNoteAnnotation>,
    findQuery: String,
    activeFindStartInBlock: Int?,
    onWikilinkTap: (String) -> Unit,
    onTagTap: ((String) -> Unit)?,
    onCopySource: (label: String, source: String) -> Unit,
    onAnnotationTap: ((NativeNoteAnnotation) -> Unit)? = null,
    modifier: Modifier = Modifier,
) {
    val parts = remember(segments, richContext) {
        splitParagraphIntoFlowParts(segments, richContext)
    }
    val isLocked = richContext?.isLocked == true
    val inlineCallouts = remember(segments, annotations) {
        if (annotations.isEmpty()) {
            emptyList()
        } else {
            val plain = segments.joinToString("") { seg ->
                when (seg) {
                    is NativeMarkdownInlineSegment.Text -> seg.value
                    is NativeMarkdownInlineSegment.Wikilink -> seg.displayText
                    is NativeMarkdownInlineSegment.Tag -> "#${seg.value}"
                }
            }
            val matchedIds = NativeNoteInlineAnnotationMatcher.matchAll(plain, annotations)
                .map { it.annotation.id }
                .toSet()
            annotations.filter { ann ->
                ann.id in matchedIds &&
                    ann.kind == NativeNoteAnnotationKind.CALLOUT &&
                    ann.displayMode == NativeNoteAnnotationDisplayMode.INLINE
            }
        }
    }

    if (parts.size == 1 && parts[0] is ParagraphFlowPart.Prose && inlineCallouts.isEmpty()) {
        SelectionContainer(modifier = modifier) {
            NotesRichInlineText(
                segments = (parts[0] as ParagraphFlowPart.Prose).segments,
                style = style,
                color = color,
                isLocked = isLocked,
                annotations = annotations,
                findQuery = findQuery,
                activeFindStartInBlock = activeFindStartInBlock,
                onWikilinkTap = onWikilinkTap,
                onTagTap = onTagTap,
                onAnnotationTap = onAnnotationTap,
            )
        }
        return
    }

    Column(
        modifier = modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        for (part in parts) {
            when (part) {
                is ParagraphFlowPart.Prose -> {
                    SelectionContainer {
                        NotesRichInlineText(
                            segments = part.segments,
                            style = style,
                            color = color,
                            isLocked = isLocked,
                            annotations = annotations,
                            findQuery = findQuery,
                            activeFindStartInBlock = activeFindStartInBlock,
                            onWikilinkTap = onWikilinkTap,
                            onTagTap = onTagTap,
                            onAnnotationTap = onAnnotationTap,
                        )
                    }
                }

                is ParagraphFlowPart.VaultImage -> {
                    if (richContext != null) {
                        NotesVaultImageView(
                            resolution = part.resolution,
                            context = richContext,
                        )
                    }
                }

                is ParagraphFlowPart.EmbeddedNote -> {
                    if (richContext != null) {
                        NotesEmbeddedNoteCard(
                            target = part.target,
                            context = richContext,
                            onWikilinkTap = onWikilinkTap,
                            onTagTap = onTagTap,
                            onCopyCode = onCopySource,
                            findQuery = findQuery,
                        )
                    }
                }
            }
        }
        for (calloutAnn in inlineCallouts) {
            NotesInlineCalloutAnnotationCard(
                annotation = calloutAnn,
                onTap = { onAnnotationTap?.invoke(calloutAnn) },
            )
        }
    }
}

// ---- Inline Rich Text (KaTeX Math + Wikilinks + Tags + Annotations + Find Highlights) ----

private data class NoteInlineMathKey(
    val id: String,
    val tex: String,
    val displayMode: Boolean,
)

@Composable
internal fun NotesRichInlineText(
    segments: List<NativeMarkdownInlineSegment>,
    style: TextStyle,
    color: Color,
    isLocked: Boolean,
    onWikilinkTap: (String) -> Unit,
    modifier: Modifier = Modifier,
    annotations: List<NativeNoteAnnotation> = emptyList(),
    findQuery: String = "",
    activeFindStartInBlock: Int? = null,
    onTagTap: ((String) -> Unit)? = null,
    onAnnotationTap: ((NativeNoteAnnotation) -> Unit)? = null,
) {
    val colors = LocalPocketColors.current
    val currentOnWikilinkTap by rememberUpdatedState(onWikilinkTap)
    val currentOnTagTap by rememberUpdatedState(onTagTap)
    val currentOnAnnotationTap by rememberUpdatedState(onAnnotationTap)
    val tagsClickable = onTagTap != null
    val annotationsClickable = onAnnotationTap != null

    val hasMathHints = remember(segments) {
        segments.any { seg ->
            seg is NativeMarkdownInlineSegment.Text &&
                (seg.value.contains('$') || seg.value.contains("\\(") || seg.value.contains("\\["))
        }
    }

    val tokenizedSegments = remember(segments, hasMathHints) {
        if (!hasMathHints) {
            null
        } else {
            segments.map { seg ->
                if (seg is NativeMarkdownInlineSegment.Text) {
                    seg to NativeChatMathParser.splitInlineMath(seg.value)
                } else {
                    seg to null
                }
            }
        }
    }

    val uniqueMathItems = remember(tokenizedSegments) {
        if (tokenizedSegments == null) return@remember emptyList()
        val seen = LinkedHashSet<String>()
        val items = ArrayList<NoteInlineMathKey>()
        for ((_, tokens) in tokenizedSegments) {
            if (tokens == null) continue
            for (tok in tokens) {
                if (tok is NativeInlineMathToken.Math) {
                    val id = "${if (tok.displayMode) "b" else "i"}:${tok.tex}"
                    if (seen.add(id)) {
                        items.add(NoteInlineMathKey(id = id, tex = tok.tex, displayMode = tok.displayMode))
                    }
                }
            }
        }
        items
    }

    if (uniqueMathItems.isEmpty()) {
        val annotated = remember(segments, color, annotations, colors, tagsClickable, annotationsClickable, findQuery, activeFindStartInBlock) {
            val base = buildAnnotatedString {
                for (seg in segments) {
                    appendNoteInlineSegment(
                        seg = seg,
                        colors = colors,
                        tagsClickable = tagsClickable,
                        onWikilinkTap = { currentOnWikilinkTap(it) },
                        onTagTap = { currentOnTagTap?.invoke(it) },
                    )
                }
                applyNoteAnnotations(
                    annotations = annotations,
                    isDark = colors.isDark,
                    onAnnotationTap = if (annotationsClickable) { ann -> currentOnAnnotationTap?.invoke(ann) } else null,
                )
            }
            base.withFindHighlights(
                query = findQuery,
                activeMatchStartInBlock = activeFindStartInBlock,
                isDark = colors.isDark,
            )
        }
        Text(
            text = annotated,
            style = style.copy(color = color),
            modifier = modifier,
        )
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
    val shouldAttemptRender = !isLocked && hasAsset
    val wipeGen = ChatSandboxedRichRenderer.currentWipeGeneration
    val batchKey = remember(uniqueMathItems, isDark, maxWidthDp, density.density, shouldAttemptRender, wipeGen) {
        buildString {
            uniqueMathItems.forEach { append(it.id).append('|') }
            append(isDark).append(':')
            append(NativeRichRendererSecurityPolicy.widthBucketDp(maxWidthDp)).append(':')
            append((density.density * 100f).toInt()).append(':')
            append(shouldAttemptRender).append(':')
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

    val (annotated, inlineContentMap) = remember(
        tokenizedSegments,
        renderedById,
        colors,
        density.density,
        density.fontScale,
        isLocked,
        annotations,
        tagsClickable,
        annotationsClickable,
        findQuery,
        activeFindStartInBlock,
    ) {
        val contentMap = LinkedHashMap<String, InlineTextContent>()
        var slotCounter = 0
        val built = buildAnnotatedString {
            for ((seg, tokens) in tokenizedSegments.orEmpty()) {
                if (tokens == null) {
                    appendNoteInlineSegment(
                        seg = seg,
                        colors = colors,
                        tagsClickable = tagsClickable,
                        onWikilinkTap = { currentOnWikilinkTap(it) },
                        onTagTap = { currentOnTagTap?.invoke(it) },
                    )
                } else {
                    for (tok in tokens) {
                        when (tok) {
                            is NativeInlineMathToken.Text -> appendNoteMarkdownInline(tok.value, colors)
                            is NativeInlineMathToken.Math -> {
                                val lookupId = "${if (tok.displayMode) "b" else "i"}:${tok.tex}"
                                val snap = if (isLocked) null else renderedById[lookupId]
                                if (snap != null) {
                                    val slotId = "nmath_${slotCounter++}"
                                    val widthSp = with(density) { snap.logicalWidthDp.dp.toSp() }
                                    val heightSp = with(density) { snap.logicalHeightDp.dp.toSp() }
                                    appendInlineContent(id = slotId, alternateText = tok.raw)
                                    contentMap[slotId] = InlineTextContent(
                                        placeholder = Placeholder(
                                            width = widthSp,
                                            height = heightSp,
                                            placeholderVerticalAlign = PlaceholderVerticalAlign.TextCenter,
                                        ),
                                    ) {
                                        Image(
                                            bitmap = snap.imageBitmap,
                                            contentDescription = tok.tex,
                                            contentScale = ContentScale.Fit,
                                            filterQuality = FilterQuality.High,
                                            modifier = Modifier
                                                .fillMaxSize()
                                                .testTag("notesReader.inlineMathImage"),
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
                                        append(tok.raw)
                                    }
                                }
                            }
                        }
                    }
                }
            }
            applyNoteAnnotations(
                annotations = annotations,
                isDark = colors.isDark,
                onAnnotationTap = if (annotationsClickable) { ann -> currentOnAnnotationTap?.invoke(ann) } else null,
            )
        }
        val withFind = built.withFindHighlights(
            query = findQuery,
            activeMatchStartInBlock = activeFindStartInBlock,
            isDark = colors.isDark,
        )
        withFind to contentMap
    }

    Text(
        text = annotated,
        inlineContent = inlineContentMap,
        style = style.copy(color = color),
        modifier = modifier,
    )
}

private fun AnnotatedString.Builder.appendNoteInlineSegment(
    seg: NativeMarkdownInlineSegment,
    colors: PocketColorPalette,
    tagsClickable: Boolean,
    onWikilinkTap: (String) -> Unit,
    onTagTap: (String) -> Unit,
) {
    when (seg) {
        is NativeMarkdownInlineSegment.Text -> appendNoteMarkdownInline(seg.value, colors)
        is NativeMarkdownInlineSegment.Wikilink -> {
            val linkStyles = TextLinkStyles(
                style = SpanStyle(
                    color = colors.Accent,
                    fontWeight = FontWeight.Medium,
                    textDecoration = TextDecoration.Underline,
                    background = colors.Accent.copy(alpha = 0.08f),
                ),
            )
            val link = LinkAnnotation.Clickable(
                tag = "wikilink",
                styles = linkStyles,
                linkInteractionListener = { onWikilinkTap(seg.rawInner) },
            )
            withLink(link) {
                append(if (seg.isEmbed) "↗ ${seg.displayText}" else seg.displayText)
            }
        }
        is NativeMarkdownInlineSegment.Tag -> {
            val tagSpanStyle = SpanStyle(
                color = colors.Accent,
                background = colors.Accent.copy(alpha = 0.10f),
                fontWeight = FontWeight.Medium,
                fontSize = 12.sp,
            )
            if (tagsClickable) {
                val tagLink = LinkAnnotation.Clickable(
                    tag = "tag",
                    styles = TextLinkStyles(style = tagSpanStyle),
                    linkInteractionListener = { onTagTap(seg.value) },
                )
                withLink(tagLink) { append(" #${seg.value} ") }
            } else {
                withStyle(tagSpanStyle) { append(" #${seg.value} ") }
            }
        }
    }
}

private fun AnnotatedString.Builder.applyNoteAnnotations(
    annotations: List<NativeNoteAnnotation>,
    isDark: Boolean,
    onAnnotationTap: ((NativeNoteAnnotation) -> Unit)? = null,
) {
    if (annotations.isEmpty()) return
    val plain = toAnnotatedString().text
    val spans = NativeNoteInlineAnnotationMatcher.matchAll(plain, annotations)
    for (span in spans) {
        val ann = span.annotation
        val bg = annotationHighlightBackground(ann.color, isDark)
        val style = SpanStyle(
            background = bg,
            textDecoration = if (ann.kind != NativeNoteAnnotationKind.HIGHLIGHT) TextDecoration.Underline else TextDecoration.None,
        )
        if (onAnnotationTap != null) {
            addLink(
                clickable = LinkAnnotation.Clickable(
                    tag = "annotation:${ann.id}",
                    styles = TextLinkStyles(style = style),
                    linkInteractionListener = { onAnnotationTap(ann) },
                ),
                start = span.startIndex,
                end = span.endIndex,
            )
        } else {
            addStyle(
                style = style,
                start = span.startIndex,
                end = span.endIndex,
            )
        }
    }
}

private fun AnnotatedString.Builder.appendNoteMarkdownInline(raw: String, colors: PocketColorPalette) {
    val text = raw.replace("\\|", "|")
    var i = 0
    val len = text.length
    while (i < len) {
        if (text[i] == '`') {
            val end = text.indexOf('`', i + 1)
            if (end > i + 1) {
                withStyle(
                    SpanStyle(
                        fontFamily = FontFamily.Monospace,
                        background = colors.Elevated,
                        fontSize = 12.sp,
                    ),
                ) {
                    append(text.substring(i + 1, end))
                }
                i = end + 1
                continue
            }
        }
        if (i + 1 < len && text[i] == '*' && text[i + 1] == '*') {
            val end = text.indexOf("**", i + 2)
            if (end > i + 2) {
                withStyle(SpanStyle(fontWeight = FontWeight.Bold)) {
                    append(text.substring(i + 2, end))
                }
                i = end + 2
                continue
            }
        }
        if (i + 1 < len && text[i] == '~' && text[i + 1] == '~') {
            val end = text.indexOf("~~", i + 2)
            if (end > i + 2) {
                withStyle(SpanStyle(textDecoration = TextDecoration.LineThrough, color = colors.TextDim)) {
                    append(text.substring(i + 2, end))
                }
                i = end + 2
                continue
            }
        }
        if (i + 1 < len && text[i] == '=' && text[i + 1] == '=') {
            val end = text.indexOf("==", i + 2)
            if (end > i + 2) {
                withStyle(SpanStyle(background = colors.HighlightBackground)) {
                    append(text.substring(i + 2, end))
                }
                i = end + 2
                continue
            }
        }
        if (text[i] == '*' && (i + 1 >= len || text[i + 1] != ' ')) {
            val end = text.indexOf('*', i + 1)
            if (end > i + 1) {
                withStyle(SpanStyle(fontStyle = FontStyle.Italic)) {
                    append(text.substring(i + 1, end))
                }
                i = end + 1
                continue
            }
        }
        if (text[i] == '[') {
            val closeBracket = text.indexOf(']', i + 1)
            if (closeBracket > i + 1 && closeBracket + 1 < len && text[closeBracket + 1] == '(') {
                val closeParen = text.indexOf(')', closeBracket + 2)
                if (closeParen > closeBracket + 2) {
                    val label = text.substring(i + 1, closeBracket)
                    withStyle(SpanStyle(color = colors.Accent, textDecoration = TextDecoration.Underline)) {
                        append(label)
                    }
                    i = closeParen + 1
                    continue
                }
            }
        }
        append(text[i])
        i += 1
    }
}

// ---- Rich Code Card, Table Card, and Callout Card (with Find Highlighting & Inline Math) ----

@Composable
private fun NotesRichCodeCard(
    language: String?,
    code: String,
    findQuery: String,
    activeFindStartInBlock: Int?,
    onCopy: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val scope = rememberCoroutineScope()
    var copied by remember { mutableStateOf(false) }
    val highlighted = remember(code, findQuery, activeFindStartInBlock) {
        val base = buildAnnotatedString {
            val lines = code.split('\n')
            lines.forEachIndexed { idx, line ->
                if (idx > 0) append('\n')
                for (tok in NativeCodeHighlighter.tokenizeLine(line)) {
                    val c = when (tok.kind) {
                        NativeCodeTokenKind.PLAIN -> PocketColors.ConsoleText
                        NativeCodeTokenKind.KEYWORD -> Color(0xFFFF7B72)
                        NativeCodeTokenKind.STRING -> Color(0xFFA5D6FF)
                        NativeCodeTokenKind.COMMENT -> Color(0xFF8B949E)
                        NativeCodeTokenKind.NUMBER -> Color(0xFF79C0FF)
                        NativeCodeTokenKind.TYPE_NAME -> Color(0xFFD2A8FF)
                    }
                    withStyle(SpanStyle(color = c)) { append(tok.text) }
                }
            }
        }
        base.withFindHighlights(
            query = findQuery,
            activeMatchStartInBlock = activeFindStartInBlock,
            isDark = true,
        )
    }

    Surface(
        shape = RoundedCornerShape(12.dp),
        color = PocketColors.Console,
        modifier = modifier.fillMaxWidth(),
    ) {
        Column {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(Color.White.copy(alpha = 0.06f))
                    .padding(horizontal = 12.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    text = language?.lowercase()?.ifBlank { "text" } ?: "text",
                    style = MaterialTheme.typography.labelSmall,
                    fontFamily = FontFamily.Monospace,
                    color = PocketColors.ConsoleText.copy(alpha = 0.7f),
                )
                Row(
                    modifier = Modifier
                        .clip(RoundedCornerShape(6.dp))
                        .clickable {
                            onCopy()
                            copied = true
                            scope.launch {
                                delay(1_500L)
                                copied = false
                            }
                        }
                        .padding(horizontal = 8.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Icon(
                        imageVector = if (copied) Icons.Rounded.Check else Icons.Rounded.ContentCopy,
                        contentDescription = "Copy code",
                        tint = if (copied) Color(0xFF3FB950) else PocketColors.ConsoleText.copy(alpha = 0.8f),
                        modifier = Modifier.size(14.dp),
                    )
                    Text(
                        text = if (copied) "Copied" else "Copy",
                        style = MaterialTheme.typography.labelSmall,
                        color = if (copied) Color(0xFF3FB950) else PocketColors.ConsoleText.copy(alpha = 0.85f),
                    )
                }
            }
            SelectionContainer {
                Text(
                    text = highlighted,
                    style = MaterialTheme.typography.bodySmall.copy(
                        fontFamily = FontFamily.Monospace,
                        lineHeight = 18.sp,
                        fontSize = 12.sp,
                    ),
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState())
                        .padding(12.dp),
                )
            }
        }
    }
}

@Composable
private fun NotesRichTableCard(
    headers: List<List<NativeMarkdownInlineSegment>>,
    alignments: List<com.shifamily.pocketagent.core.NativeMarkdownTableAlignment>,
    rows: List<List<List<NativeMarkdownInlineSegment>>>,
    isLocked: Boolean,
    findQuery: String,
    onWikilinkTap: (String) -> Unit,
    onTagTap: ((String) -> Unit)?,
    modifier: Modifier = Modifier,
) {
    val colors = LocalPocketColors.current
    val colWidths = remember(headers, rows) {
        fun plainLen(segs: List<NativeMarkdownInlineSegment>): Int = segs.sumOf {
            when (it) {
                is NativeMarkdownInlineSegment.Text -> it.value.length
                is NativeMarkdownInlineSegment.Wikilink -> it.displayText.length
                is NativeMarkdownInlineSegment.Tag -> it.value.length + 1
            }
        }
        headers.indices.map { col ->
            val maxChars = maxOf(
                plainLen(headers[col]),
                rows.maxOfOrNull { row -> row.getOrNull(col)?.let(::plainLen) ?: 0 } ?: 0,
            )
            (maxChars * 8 + 32).coerceIn(104, 260).dp
        }
    }
    Surface(
        shape = RoundedCornerShape(10.dp),
        color = colors.Background,
        border = BorderStroke(1.dp, colors.Border),
        modifier = modifier.fillMaxWidth(),
    ) {
        androidx.compose.foundation.layout.BoxWithConstraints(modifier = Modifier.fillMaxWidth()) {
            val containerMinWidth = maxWidth
            val contentWidth = colWidths.fold(0.dp) { acc, w -> acc + w }.coerceAtLeast(containerMinWidth)
            val useWeighted = contentWidth <= containerMinWidth && headers.isNotEmpty()
            Column(
                modifier = Modifier
                    .horizontalScroll(rememberScrollState())
                    .width(contentWidth),
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(colors.Elevated)
                        .padding(vertical = 8.dp),
                ) {
                    headers.forEachIndexed { col, cellSegments ->
                        val align = alignments.getOrNull(col).toRichTextAlign()
                        val colMod = if (useWeighted) Modifier.weight(colWidths[col].value) else Modifier.width(colWidths[col])
                        NotesRichInlineText(
                            segments = cellSegments,
                            style = MaterialTheme.typography.labelMedium.copy(
                                fontWeight = FontWeight.SemiBold,
                                textAlign = align,
                            ),
                            color = colors.Text,
                            isLocked = isLocked,
                            findQuery = findQuery,
                            onWikilinkTap = onWikilinkTap,
                            onTagTap = onTagTap,
                            modifier = colMod.padding(horizontal = 12.dp),
                        )
                    }
                }
                HorizontalDivider(color = colors.Border, modifier = Modifier.fillMaxWidth())
                rows.forEachIndexed { rowIdx, row ->
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .background(
                                if (rowIdx % 2 == 1) colors.Elevated.copy(alpha = 0.45f) else colors.Background,
                            )
                            .padding(vertical = 7.dp),
                    ) {
                        headers.indices.forEach { col ->
                            val cellSegments = row.getOrNull(col).orEmpty()
                            val align = alignments.getOrNull(col).toRichTextAlign()
                            val colMod = if (useWeighted) Modifier.weight(colWidths[col].value) else Modifier.width(colWidths[col])
                            NotesRichInlineText(
                                segments = cellSegments,
                                style = MaterialTheme.typography.bodySmall.copy(
                                    lineHeight = 18.sp,
                                    textAlign = align,
                                ),
                                color = colors.Text,
                                isLocked = isLocked,
                                findQuery = findQuery,
                                onWikilinkTap = onWikilinkTap,
                                onTagTap = onTagTap,
                                modifier = colMod.padding(horizontal = 12.dp),
                            )
                        }
                    }
                    if (rowIdx < rows.lastIndex) {
                        HorizontalDivider(color = colors.Border.copy(alpha = 0.6f), modifier = Modifier.fillMaxWidth())
                    }
                }
            }
        }
    }
}

private fun com.shifamily.pocketagent.core.NativeMarkdownTableAlignment?.toRichTextAlign(): androidx.compose.ui.text.style.TextAlign =
    when (this) {
        com.shifamily.pocketagent.core.NativeMarkdownTableAlignment.CENTER -> androidx.compose.ui.text.style.TextAlign.Center
        com.shifamily.pocketagent.core.NativeMarkdownTableAlignment.TRAILING -> androidx.compose.ui.text.style.TextAlign.End
        else -> androidx.compose.ui.text.style.TextAlign.Start
    }

@Composable
private fun NotesRichCalloutCard(
    callout: NativeNoteMarkdownBlock.Callout,
    richContext: NotesRichRenderContext?,
    findQuery: String,
    onWikilinkTap: (String) -> Unit,
    onTagTap: ((String) -> Unit)?,
    onCopySource: (label: String, source: String) -> Unit,
    modifier: Modifier = Modifier,
) {
    var collapsed by remember(callout.kind, callout.title, callout.initiallyCollapsed) {
        mutableStateOf(callout.initiallyCollapsed)
    }
    val colors = LocalPocketColors.current
    val (accent, icon) = remember(callout.kind, colors) { richCalloutStyle(callout.kind, colors) }

    Surface(
        shape = RoundedCornerShape(12.dp),
        color = accent.copy(alpha = 0.08f),
        border = BorderStroke(1.dp, accent.copy(alpha = 0.25f)),
        modifier = modifier.fillMaxWidth(),
    ) {
        Column(modifier = Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .then(
                        if (callout.foldable) {
                            Modifier.clickable { collapsed = !collapsed }
                        } else {
                            Modifier
                        },
                    ),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(imageVector = icon, contentDescription = null, tint = accent, modifier = Modifier.size(18.dp))
                Text(
                    text = callout.title,
                    style = MaterialTheme.typography.titleSmall,
                    fontWeight = FontWeight.SemiBold,
                    color = accent,
                    modifier = Modifier.weight(1f),
                )
                if (callout.foldable) {
                    Icon(
                        imageVector = if (collapsed) Icons.Rounded.ExpandMore else Icons.Rounded.ExpandLess,
                        contentDescription = if (collapsed) "Expand callout" else "Collapse callout",
                        tint = accent,
                        modifier = Modifier.size(18.dp),
                    )
                }
            }
            if (!collapsed && callout.bodyLines.isNotEmpty()) {
                val joined = remember(callout.bodyLines) { callout.bodyLines.joinToString("\n").trim() }
                if (joined.isNotEmpty()) {
                    val bodySegments = remember(joined) { NativeNoteMarkdownParser.parseInlineSegments(joined) }
                    NotesRichParagraphWithMedia(
                        segments = bodySegments,
                        richContext = richContext,
                        style = MaterialTheme.typography.bodySmall.copy(lineHeight = 19.sp),
                        color = colors.Text,
                        annotations = emptyList(),
                        findQuery = findQuery,
                        activeFindStartInBlock = null,
                        onWikilinkTap = onWikilinkTap,
                        onTagTap = onTagTap,
                        onCopySource = onCopySource,
                    )
                }
            }
        }
    }
}

private fun richCalloutStyle(kind: String, colors: PocketColorPalette): Pair<Color, ImageVector> = when (kind.lowercase()) {
    "tip", "hint", "important" -> Color(0xFF0E8A6A) to Icons.Rounded.Lightbulb
    "warning", "caution", "attention" -> colors.Warn to Icons.Rounded.WarningAmber
    "danger", "error", "failure", "fail", "missing" -> colors.Danger to Icons.Rounded.ErrorOutline
    "bug" -> Color(0xFFC92A6A) to Icons.Rounded.BugReport
    "success", "check", "done" -> colors.Ok to Icons.Rounded.CheckCircleOutline
    "question", "help", "faq" -> Color(0xFF7B4DFF) to Icons.AutoMirrored.Rounded.HelpOutline
    "quote", "cite" -> colors.TextDim to Icons.Rounded.FormatQuote
    "example", "abstract", "summary", "tldr" -> Color(0xFF007EA7) to Icons.Rounded.Description
    else -> colors.Accent to Icons.Rounded.Info
}
