package com.shifamily.pocketagent.ui.notes

import android.graphics.Bitmap
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.OpenInNew
import androidx.compose.material.icons.rounded.Block
import androidx.compose.material.icons.rounded.BrokenImage
import androidx.compose.material.icons.rounded.Description
import androidx.compose.material.icons.rounded.Image
import androidx.compose.material.icons.rounded.Loop
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.shifamily.pocketagent.core.NativeMarkdownImageResolution
import com.shifamily.pocketagent.core.NativeNoteEmbedBlockReason
import com.shifamily.pocketagent.core.NativeNoteEmbedEvaluation
import com.shifamily.pocketagent.core.NativeNoteEmbedResolver
import com.shifamily.pocketagent.core.NativeNoteEmbedTarget
import com.shifamily.pocketagent.core.NativeNoteRichDocumentParser
import com.shifamily.pocketagent.core.NativeVaultImageResolution
import com.shifamily.pocketagent.core.NativeVaultTreeEntry
import com.shifamily.pocketagent.core.Origin
import com.shifamily.pocketagent.core.OriginGuard
import com.shifamily.pocketagent.core.QuickLookRequest
import com.shifamily.pocketagent.core.QuickLookTempStaging
import com.shifamily.pocketagent.core.StagedQuickLookFile
import com.shifamily.pocketagent.ui.fastpath.ChatImageCache
import com.shifamily.pocketagent.ui.fastpath.ChatImagePreviewTarget
import com.shifamily.pocketagent.ui.fastpath.ChatRemoteImageLinkPill
import com.shifamily.pocketagent.ui.theme.LocalPocketColors
import com.shifamily.pocketagent.viewer.NativeArtifactViewerScreen
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.util.UUID

/**
 * Context threaded through the rich native note reader so inline vault images,
 * nested Markdown note embeds, and diagram/math zoom share authenticated same-origin
 * RAM caches and cycle/depth guards (`PA-457`).
 */
data class NotesRichRenderContext(
    val baseUrlString: String?,
    val originGuard: OriginGuard?,
    val cookieHeaderProvider: ((Origin) -> String?)?,
    val vaultId: String,
    val hostId: String?,
    val sourcePath: String,
    val entries: List<NativeVaultTreeEntry>,
    val aliasesByPath: Map<String, List<String>>,
    val embeddedNoteContents: Map<String, String>,
    val failedEmbeddedNotePaths: Set<String>,
    val isTreeTruncated: Boolean,
    val isOnline: Boolean,
    val isLocked: Boolean,
    val embedDepth: Int = 0,
    val visitedPaths: Set<String> = emptySet(),
    val onNavigateEmbeddedNote: (path: String, heading: String?) -> Unit = { _, _ -> },
    val onOpenImagePreview: (ChatImagePreviewTarget) -> Unit = {},
) {
    fun childContext(
        childPath: String,
        childDepth: Int,
        childVisited: Set<String>,
    ): NotesRichRenderContext = copy(
        sourcePath = childPath,
        embedDepth = childDepth,
        visitedPaths = childVisited,
    )
}

private sealed class VaultImageLoadUiState {
    data object Loading : VaultImageLoadUiState()
    data class Loaded(val bitmap: Bitmap) : VaultImageLoadUiState()
    data object Failed : VaultImageLoadUiState()
}

/**
 * Renders an inline vault image (`![[image.png]]`, `![[image.png|300]]`, `![alt](path)`)
 * strictly in RAM via [ChatImageCache] (`OriginGuard`, `SameOriginRedirectPolicy`, mTLS,
 * 12 MiB cap, off-main-thread decode). Remote `http(s)` images NEVER auto-fetch and instead
 * render [ChatRemoteImageLinkPill].
 */
@Composable
fun NotesVaultImageView(
    resolution: NativeVaultImageResolution,
    context: NotesRichRenderContext,
    modifier: Modifier = Modifier,
) {
    if (context.isLocked) return

    when (resolution) {
        is NativeVaultImageResolution.RemoteLink -> {
            ChatRemoteImageLinkPill(
                resolution = NativeMarkdownImageResolution.RemoteLink(
                    url = resolution.url,
                    label = resolution.label,
                ),
                modifier = modifier,
            )
        }

        is NativeVaultImageResolution.Unavailable -> {
            NotesUnavailableImagePill(
                label = resolution.altText.ifBlank { resolution.name },
                modifier = modifier,
            )
        }

        is NativeVaultImageResolution.SameOriginVaultImage -> {
            NotesSameOriginVaultImageView(
                image = resolution,
                context = context,
                modifier = modifier,
            )
        }
    }
}

@Composable
private fun NotesSameOriginVaultImageView(
    image: NativeVaultImageResolution.SameOriginVaultImage,
    context: NotesRichRenderContext,
    modifier: Modifier = Modifier,
) {
    val colors = LocalPocketColors.current
    val wipeGen = ChatImageCache.currentWipeGeneration
    var loadState by remember(image.url, context.isLocked, wipeGen) {
        mutableStateOf<VaultImageLoadUiState>(VaultImageLoadUiState.Loading)
    }

    LaunchedEffect(image.url, context.originGuard, context.cookieHeaderProvider, context.isLocked, wipeGen) {
        val guard = context.originGuard
        val cookieProvider = context.cookieHeaderProvider
        if (context.isLocked || guard == null || cookieProvider == null) {
            loadState = VaultImageLoadUiState.Failed
            return@LaunchedEffect
        }
        if (image.mimeType.equals("image/svg+xml", ignoreCase = true)) {
            loadState = VaultImageLoadUiState.Failed
            return@LaunchedEffect
        }
        loadState = VaultImageLoadUiState.Loading
        val bmp = ChatImageCache.loadSameOriginImage(
            url = image.url,
            originGuard = guard,
            cookieHeaderProvider = cookieProvider,
            isLockedProvider = { context.isLocked },
        )
        loadState = if (bmp != null && !context.isLocked) {
            VaultImageLoadUiState.Loaded(bmp)
        } else {
            VaultImageLoadUiState.Failed
        }
    }

    val previewTarget = remember(image) {
        ChatImagePreviewTarget.ServerImage(
            url = image.url,
            filename = image.filename,
            mimeType = image.mimeType,
        )
    }
    val preferredMaxW = remember(image.preferredWidthDp) {
        image.preferredWidthDp?.coerceIn(48, 640)?.dp ?: 520.dp
    }

    when (val state = loadState) {
        VaultImageLoadUiState.Loading -> {
            Surface(
                shape = RoundedCornerShape(12.dp),
                color = colors.Elevated,
                border = BorderStroke(1.dp, colors.Border),
                modifier = modifier
                    .widthIn(min = 120.dp, max = preferredMaxW)
                    .heightIn(min = 56.dp),
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 14.dp, vertical = 14.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    CircularProgressIndicator(
                        color = colors.Accent,
                        strokeWidth = 2.dp,
                        modifier = Modifier.size(16.dp),
                    )
                    Text(
                        text = image.filename,
                        style = MaterialTheme.typography.labelMedium,
                        color = colors.TextDim,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }

        is VaultImageLoadUiState.Loaded -> {
            val imageBitmap = remember(state.bitmap) { state.bitmap.asImageBitmap() }
            val caption = image.altText.takeIf { it.isNotBlank() && it != image.filename }
            Column(
                modifier = modifier.widthIn(max = preferredMaxW),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Surface(
                    shape = RoundedCornerShape(12.dp),
                    color = colors.Elevated,
                    border = BorderStroke(1.dp, colors.Border),
                    modifier = Modifier
                        .clip(RoundedCornerShape(12.dp))
                        .heightIn(min = 48.dp, max = 420.dp)
                        .clickable(enabled = !context.isLocked, role = Role.Button) {
                            if (!context.isLocked) context.onOpenImagePreview(previewTarget)
                        }
                        .semantics { contentDescription = "Open image: ${image.altText.ifBlank { image.filename }}" }
                        .testTag("notesReader.vaultImage"),
                ) {
                    Image(
                        bitmap = imageBitmap,
                        contentDescription = image.altText.ifBlank { image.filename },
                        contentScale = ContentScale.Fit,
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(min = 48.dp, max = 420.dp),
                    )
                }
                if (!caption.isNullOrBlank()) {
                    Text(
                        text = caption,
                        style = MaterialTheme.typography.labelSmall,
                        color = colors.TextDim,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }

        VaultImageLoadUiState.Failed -> {
            Surface(
                shape = RoundedCornerShape(10.dp),
                color = colors.Elevated,
                border = BorderStroke(1.dp, colors.Border),
                modifier = modifier
                    .heightIn(min = 48.dp)
                    .clickable(enabled = !context.isLocked, role = Role.Button) {
                        if (!context.isLocked) context.onOpenImagePreview(previewTarget)
                    }
                    .testTag("notesReader.vaultImageFallback"),
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Image,
                        contentDescription = null,
                        tint = colors.Accent,
                        modifier = Modifier.size(18.dp),
                    )
                    Text(
                        text = image.altText.ifBlank { image.filename },
                        style = MaterialTheme.typography.labelMedium,
                        color = colors.Text,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }
    }
}

@Composable
private fun NotesUnavailableImagePill(
    label: String,
    modifier: Modifier = Modifier,
) {
    val colors = LocalPocketColors.current
    Surface(
        shape = RoundedCornerShape(10.dp),
        color = colors.Elevated,
        border = BorderStroke(1.dp, colors.Border),
        modifier = modifier.testTag("notesReader.unavailableImage"),
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 10.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Icon(
                imageVector = Icons.Rounded.BrokenImage,
                contentDescription = null,
                tint = colors.TextDim,
                modifier = Modifier.size(15.dp),
            )
            Text(
                text = label.ifBlank { "Image unavailable" },
                style = MaterialTheme.typography.labelSmall,
                color = colors.TextDim,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

/**
 * Renders a nested Markdown note transclusion (`![[Other Note]]` / `![[Other Note#Heading]]`)
 * with bounded depth (<= 3), cycle detection, and a tappable >= 48dp header navigating
 * to the target note/heading (`PA-457`).
 */
@Composable
fun NotesEmbeddedNoteCard(
    target: NativeNoteEmbedTarget,
    context: NotesRichRenderContext,
    onWikilinkTap: (String) -> Unit,
    onTagTap: ((String) -> Unit)?,
    onCopyCode: (String, String) -> Unit,
    findQuery: String = "",
    modifier: Modifier = Modifier,
) {
    if (context.isLocked) return
    val colors = LocalPocketColors.current

    val evaluation = remember(target, context.embedDepth, context.visitedPaths) {
        NativeNoteEmbedResolver.evaluate(
            targetPath = target.path,
            title = target.title,
            heading = target.heading,
            depth = context.embedDepth,
            visitedPaths = context.visitedPaths,
        )
    }

    Surface(
        shape = RoundedCornerShape(12.dp),
        color = colors.Elevated.copy(alpha = 0.72f),
        border = BorderStroke(1.dp, colors.Accent.copy(alpha = 0.28f)),
        modifier = modifier
            .fillMaxWidth()
            .testTag("notesReader.embeddedNote.${target.path}"),
    ) {
        Column(modifier = Modifier.fillMaxWidth()) {
            // Tappable header (>= 48dp touch target)
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 48.dp)
                    .background(colors.Accent.copy(alpha = 0.08f))
                    .clickable(enabled = !context.isLocked, role = Role.Button) {
                        context.onNavigateEmbeddedNote(target.path, target.heading)
                    }
                    .padding(horizontal = 12.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(
                    imageVector = Icons.Rounded.Description,
                    contentDescription = null,
                    tint = colors.Accent,
                    modifier = Modifier.size(16.dp),
                )
                Text(
                    text = target.title,
                    style = MaterialTheme.typography.labelLarge,
                    fontWeight = FontWeight.SemiBold,
                    color = colors.Text,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f, fill = false),
                )
                if (!target.heading.isNullOrBlank()) {
                    Text(
                        text = "#${target.heading}",
                        style = MaterialTheme.typography.labelSmall,
                        fontFamily = FontFamily.Monospace,
                        color = colors.Accent,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                Spacer(Modifier.weight(1f))
                Icon(
                    imageVector = Icons.AutoMirrored.Rounded.OpenInNew,
                    contentDescription = "Open embedded note",
                    tint = colors.Accent,
                    modifier = Modifier.size(15.dp),
                )
            }

            HorizontalDivider(color = colors.Border)

            when (evaluation) {
                is NativeNoteEmbedEvaluation.Blocked -> {
                    val isCycle = evaluation.reason == NativeNoteEmbedBlockReason.CYCLE_DETECTED
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 12.dp, vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Icon(
                            imageVector = if (isCycle) Icons.Rounded.Loop else Icons.Rounded.Block,
                            contentDescription = null,
                            tint = colors.Warn,
                            modifier = Modifier.size(16.dp),
                        )
                        Text(
                            text = if (isCycle) {
                                "Circular note embed stopped — tap header to open."
                            } else {
                                "Nested embed depth limit reached — tap header to open."
                            },
                            style = MaterialTheme.typography.labelSmall,
                            color = colors.TextDim,
                        )
                    }
                }

                is NativeNoteEmbedEvaluation.Allowed -> {
                    val rawContent = context.embeddedNoteContents[evaluation.path]
                    val failed = evaluation.path in context.failedEmbeddedNotePaths

                    when {
                        rawContent != null -> {
                            val effectiveMarkdown = remember(rawContent, evaluation.heading) {
                                val heading = evaluation.heading
                                if (heading.isNullOrBlank()) {
                                    rawContent
                                } else {
                                    NativeNoteEmbedResolver.extractHeadingSection(rawContent, heading)
                                }
                            }
                            if (effectiveMarkdown == null) {
                                Text(
                                    text = "Heading \"#${evaluation.heading}\" not found in ${evaluation.title}.",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = colors.TextDim,
                                    modifier = Modifier.padding(12.dp),
                                )
                            } else {
                                val parsedChild = remember(effectiveMarkdown) {
                                    NativeNoteRichDocumentParser.parse(
                                        raw = effectiveMarkdown,
                                        parseFrontmatter = true,
                                        parseObsidianInline = true,
                                    )
                                }
                                val childCtx = remember(context, evaluation) {
                                    context.childContext(
                                        childPath = evaluation.path,
                                        childDepth = evaluation.childDepth,
                                        childVisited = evaluation.childVisitedPaths,
                                    )
                                }
                                NotesRichMarkdownBlocksColumn(
                                    blocks = parsedChild.blocks,
                                    richContext = childCtx,
                                    inFlightCheckboxLines = emptySet(),
                                    interactiveCheckboxes = false,
                                    annotations = emptyList(),
                                    findQuery = findQuery,
                                    onToggleCheckbox = {},
                                    onWikilinkTap = onWikilinkTap,
                                    onTagTap = onTagTap,
                                    onCopySource = onCopyCode,
                                    modifier = Modifier.padding(12.dp),
                                )
                            }
                        }

                        failed -> {
                            Text(
                                text = "Could not load embedded note — tap header to open.",
                                style = MaterialTheme.typography.bodySmall,
                                color = colors.TextDim,
                                modifier = Modifier.padding(12.dp),
                            )
                        }

                        else -> {
                            Row(
                                modifier = Modifier.padding(12.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                CircularProgressIndicator(
                                    modifier = Modifier.size(14.dp),
                                    strokeWidth = 2.dp,
                                    color = colors.Accent,
                                )
                                Text(
                                    text = "Loading embedded note…",
                                    style = MaterialTheme.typography.labelSmall,
                                    color = colors.TextDim,
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

/**
 * Isolated overlay presenting tapped vault images and rendered Mermaid/KaTeX PNGs in
 * [NativeArtifactViewerScreen] with automatic [QuickLookTempStaging] cleanup on dismiss,
 * App Lock, or dispose (`PA-457`).
 */
@Composable
internal fun NotesImagePreviewOverlay(
    preview: ChatImagePreviewTarget?,
    baseUrlString: String?,
    originGuard: OriginGuard?,
    quickLookTempStaging: QuickLookTempStaging?,
    cookieHeaderProvider: ((Origin) -> String?)?,
    isLocked: Boolean,
    onDismiss: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    var preStaged by remember { mutableStateOf<Pair<QuickLookRequest, StagedQuickLookFile>?>(null) }

    fun cleanupStaged() {
        val prev = preStaged
        preStaged = null
        if (prev != null && quickLookTempStaging != null) {
            scope.launch(Dispatchers.IO) { quickLookTempStaging.cleanup(prev.second.previewDir) }
        }
    }

    LaunchedEffect(preview, isLocked) {
        if (isLocked || preview == null) {
            cleanupStaged()
            return@LaunchedEffect
        }
        val bytesAndMeta: Triple<ByteArray, String, String>? = when (preview) {
            is ChatImagePreviewTarget.RenderedImage ->
                Triple(preview.pngBytes, preview.filename, preview.mimeType)
            is ChatImagePreviewTarget.InlineImage -> withContext(Dispatchers.IO) {
                preview.inlineData.decodedBytes()?.let { Triple(it, preview.filename, preview.inlineData.mediaType) }
            }
            is ChatImagePreviewTarget.ServerImage -> null
        }
        if (bytesAndMeta == null) {
            cleanupStaged()
            return@LaunchedEffect
        }
        val staging = quickLookTempStaging ?: return@LaunchedEffect
        val (bytes, filename, mimeType) = bytesAndMeta
        val staged = withContext(Dispatchers.IO) {
            runCatching { staging.stage(bytes = bytes, filename = filename, mimeType = mimeType) }.getOrNull()
        }
        if (staged != null && !isLocked) {
            val base = baseUrlString?.trimEnd('/').orEmpty()
            val req = QuickLookRequest(
                requestId = "noteimg-${UUID.randomUUID()}",
                url = if (base.isNotEmpty()) "$base/inline/$filename" else "https://localhost/inline/$filename",
                filename = filename,
                mimeType = mimeType,
                allowMarkup = false,
            )
            preStaged = req to staged
        } else if (staged != null) {
            withContext(Dispatchers.IO) { staging.cleanup(staged.previewDir) }
        }
    }

    DisposableEffect(Unit) {
        onDispose { cleanupStaged() }
    }

    if (preview == null || isLocked || originGuard == null || quickLookTempStaging == null || cookieHeaderProvider == null) {
        return
    }

    val viewerReqAndStage: Pair<QuickLookRequest, StagedQuickLookFile?>? = when (preview) {
        is ChatImagePreviewTarget.ServerImage -> QuickLookRequest(
            requestId = "notevault-${UUID.randomUUID()}",
            url = preview.url,
            filename = preview.filename,
            mimeType = preview.mimeType,
            allowMarkup = false,
        ) to null
        is ChatImagePreviewTarget.InlineImage,
        is ChatImagePreviewTarget.RenderedImage,
        -> preStaged
    }

    if (viewerReqAndStage != null) {
        Box(modifier = Modifier.fillMaxSize()) {
            NativeArtifactViewerScreen(
                request = viewerReqAndStage.first,
                originGuard = originGuard,
                staging = quickLookTempStaging,
                cookieHeaderProvider = cookieHeaderProvider,
                isLocked = isLocked,
                preStagedFileOverride = viewerReqAndStage.second,
                onResult = {
                    cleanupStaged()
                    onDismiss()
                },
                modifier = Modifier.fillMaxSize(),
            )
        }
    }
}
