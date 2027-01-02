package com.shifamily.pocketagent.ui.fastpath

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.gestures.scrollBy
import androidx.compose.foundation.interaction.DragInteraction
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.Undo
import androidx.compose.material.icons.rounded.ArrowDownward
import androidx.compose.material.icons.rounded.AttachFile
import androidx.compose.material.icons.rounded.Cancel
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.CheckBox
import androidx.compose.material.icons.rounded.CheckBoxOutlineBlank
import androidx.compose.material.icons.rounded.ChevronRight
import androidx.compose.material.icons.rounded.ContentCopy
import androidx.compose.material.icons.rounded.Description
import androidx.compose.material.icons.rounded.ErrorOutline
import androidx.compose.material.icons.rounded.ExpandMore
import androidx.compose.material.icons.rounded.Image
import androidx.compose.material.icons.rounded.Psychology
import androidx.compose.material.icons.rounded.Terminal
import androidx.compose.material.icons.rounded.Visibility
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableDoubleStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.shifamily.pocketagent.core.ChatTranscriptActivityFormatter
import com.shifamily.pocketagent.core.ChatTranscriptActivityGrouper
import com.shifamily.pocketagent.core.ChatTranscriptBodyRow
import com.shifamily.pocketagent.core.ChatTranscriptToolGroup
import com.shifamily.pocketagent.core.FastPathTargetSelection
import com.shifamily.pocketagent.core.HostColorBadgeInfo
import com.shifamily.pocketagent.core.NativeBrowserOpenRequest
import com.shifamily.pocketagent.core.NativeChatBottomSettleReason
import com.shifamily.pocketagent.core.NativeChatBottomSettleState
import com.shifamily.pocketagent.core.NativeChatBottomSettleTimerDecision
import com.shifamily.pocketagent.core.NativeChatCompactionDetail
import com.shifamily.pocketagent.core.NativeChatCopyFormatter
import com.shifamily.pocketagent.core.NativeChatEntryRole
import com.shifamily.pocketagent.core.NativeChatImageRefParser
import com.shifamily.pocketagent.core.NativeChatLatestScrollPolicy
import com.shifamily.pocketagent.core.NativeChatPageDeltaItem
import com.shifamily.pocketagent.core.NativeChatPromptDisplay
import com.shifamily.pocketagent.core.NativeChatPromptFormatter
import com.shifamily.pocketagent.core.NativeChatStickyPromptLayout
import com.shifamily.pocketagent.core.NativeChatStore
import com.shifamily.pocketagent.core.NativeChatTimelineItem
import com.shifamily.pocketagent.core.NativeChatToolCallItem
import com.shifamily.pocketagent.core.NativeChatToolStatus
import com.shifamily.pocketagent.core.NativeChatTurnGrouper
import com.shifamily.pocketagent.core.NativeChatUiState
import com.shifamily.pocketagent.core.NativeCodeHighlighter
import com.shifamily.pocketagent.core.NativeCodeTokenKind
import com.shifamily.pocketagent.core.NativeInlineImageData
import com.shifamily.pocketagent.core.NativeMarkdownImageResolution
import com.shifamily.pocketagent.core.NativeMarkdownInlineSegment
import com.shifamily.pocketagent.core.NativeMarkdownProseToken
import com.shifamily.pocketagent.core.NativeMarkdownTableAlignment
import com.shifamily.pocketagent.core.NativeNoteMarkdownBlock
import com.shifamily.pocketagent.core.NativeChatRichMarkdownSplitter
import com.shifamily.pocketagent.core.NativeRichBlockSegment
import com.shifamily.pocketagent.core.NativeTurnChangedFileEntry
import com.shifamily.pocketagent.core.NativeTurnChangedFilesSummary
import com.shifamily.pocketagent.core.NativeTurnUndoPolicy
import com.shifamily.pocketagent.core.Origin
import com.shifamily.pocketagent.core.OriginGuard
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.ui.browser.NativeBrowserHelpInlineCard
import com.shifamily.pocketagent.ui.theme.PocketColors
import com.shifamily.pocketagent.ui.theme.LocalPocketColors
import com.shifamily.pocketagent.ui.theme.PocketColorPalette
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlin.math.max
import kotlin.math.roundToInt

private fun LazyListState.computeDistanceFromBottomPx(totalRows: Int): Int {
    val layoutInfo = this.layoutInfo
    val visible = layoutInfo.visibleItemsInfo
    if (totalRows <= 0 || visible.isEmpty()) return 0
    val lastVisible = visible.last()
    return if (lastVisible.index < totalRows - 1) {
        Int.MAX_VALUE / 4
    } else {
        max(0, (lastVisible.offset + lastVisible.size + layoutInfo.afterContentPadding) - layoutInfo.viewportEndOffset)
    }
}

/** Stable callback holder for [ChatTranscriptList] to keep lambdas compact (DEX VerifyError hygiene). */
@Immutable
data class ChatTranscriptCallbacks(
    val onCopyText: (label: String, text: String) -> Unit,
    val onOpenBrowserHelp: (NativeBrowserOpenRequest) -> Unit,
    val onOpenFullWebView: (hashRoute: String) -> Unit,
    val onOpenDiffForFile: (NativeTurnChangedFileEntry) -> Unit,
    val onOpenImagePreview: (ChatImagePreviewTarget) -> Unit,
    val onRequestUndoTurn: (turnId: String, files: List<NativeTurnChangedFileEntry>) -> Unit,
    val onSelectSuggestion: (String) -> Unit,
    val onClearJumpHighlight: () -> Unit,
)

private sealed class TranscriptFlatRow {
    abstract val key: String
    abstract val turnId: String?

    data class PromptHeader(
        override val turnId: String,
        val message: NativeChatTimelineItem.Message,
        val display: NativeChatPromptDisplay,
        val inlineImage: NativeInlineImageData?,
    ) : TranscriptFlatRow() {
        override val key: String get() = message.stableId
    }

    data class Body(
        override val turnId: String,
        val row: ChatTranscriptBodyRow,
    ) : TranscriptFlatRow() {
        override val key: String get() = row.stableId
    }

    data class ChangedFiles(
        override val turnId: String,
        val summary: NativeTurnChangedFilesSummary,
    ) : TranscriptFlatRow() {
        override val key: String get() = "changedFiles:$turnId"
    }

    data class Suggestions(
        val suggestions: List<String>,
    ) : TranscriptFlatRow() {
        override val key: String get() = "turnSuggestions"
        override val turnId: String? get() = null
    }
}

private val TRANSCRIPT_MAX_WIDTH = 680.dp

/**
 * Decomposed 120 Hz streaming chat transcript (`PA-450`).
 *
 * Features:
 * - Centered readable column (`widthIn(max = 680.dp)`) on wide screens; full width on phones.
 * - 1–3 slot sticky pinned prompts overlay (`NativeChatStickyPromptLayout`) with translucent
 *   back panel & tap-to-jump-to-reply highlight.
 * - Calm neutral user bubbles with headline parsing, sibling chips, inline images, and Copy.
 * - Plain gray single & grouped `.ok` tool/thinking disclosure rows with Copy buttons.
 * - Assistant Markdown with inline same-origin images (remote `http(s)` as safe link only),
 *   adaptive single-fill code cards, and Markdown + Plain Text Copy buttons.
 * - Compaction dividers, monospaced command outputs, plain-text collapsed Page Watch
 *   `page_delta` rows, per-turn changed files + Pocket Agent Undo, follow-up suggestion chips,
 *   and floating Latest jump pill.
 */
@Composable
fun ChatTranscriptList(
    chatStore: NativeChatStore,
    uiState: NativeChatUiState,
    target: FastPathTargetSelection,
    profile: ServerProfile,
    colorBadge: HostColorBadgeInfo?,
    originGuard: OriginGuard?,
    cookieHeaderProvider: ((Origin) -> String?)?,
    isPhone: Boolean,
    isLocked: Boolean,
    listState: LazyListState,
    callbacks: ChatTranscriptCallbacks,
    modifier: Modifier = Modifier,
    initialPinnedToBottom: Boolean = true,
) {
    val scope = rememberCoroutineScope()
    val density = LocalDensity.current
    val configuration = LocalConfiguration.current

    var containerHeightDp by remember { mutableDoubleStateOf(0.0) }
    var expandedPromptIds by remember(target.id) { mutableStateOf(emptySet<String>()) }
    var expandedChangedFileTurns by remember(target.id) { mutableStateOf(emptySet<String>()) }
    var stickyHighlightedItemId by remember(target.id) { mutableStateOf<String?>(null) }
    val headerHeightsDp = remember(target.id) { mutableStateMapOf<String, Double>() }
    var didRunInitialBottomSettle by remember(target.id) { mutableStateOf(false) }
    var isLatestSettling by remember(target.id) { mutableStateOf(false) }
    var userDraggingTranscript by remember(target.id) { mutableStateOf(false) }
    var latestSettleJob by remember(target.id) { mutableStateOf<Job?>(null) }
    val settleState = remember(target.id) { NativeChatBottomSettleState() }
    var settleTriggerNonce by remember(target.id) { mutableLongStateOf(0L) }
    val latestIsLocked by rememberUpdatedState(isLocked)

    fun cancelBottomSettle(userInterrupted: Boolean) {
        latestSettleJob?.cancel()
        latestSettleJob = null
        settleState.cancel(userInterrupted = userInterrupted)
        isLatestSettling = false
    }

    fun startBottomSettle(
        rowCountProvider: () -> Int,
        reason: NativeChatBottomSettleReason,
        animateInitialJump: Boolean,
    ) {
        val initialRows = rowCountProvider()
        if (initialRows <= 0 || latestIsLocked) return
        cancelBottomSettle(userInterrupted = false)
        isLatestSettling = true
        val startedJob = scope.launch {
            val d = density.density.toDouble().coerceAtLeast(1.0)
            val now0 = android.os.SystemClock.uptimeMillis()
            val initialHeight = listState.layoutInfo.visibleItemsInfo.sumOf { it.size } / d
            settleState.begin(
                nowMs = now0,
                contentHeight = initialHeight,
                reason = reason,
                animateInitialJump = animateInitialJump,
            )
            val targetIdx = initialRows - 1
            if (animateInitialJump) {
                listState.animateScrollToItem(targetIdx)
            } else {
                listState.scrollToItem(targetIdx)
            }
            val rowsAfterJump = rowCountProvider()
            val afterJumpRemainingPx = listState.computeDistanceFromBottomPx(rowsAfterJump)
            if (afterJumpRemainingPx > 0 && afterJumpRemainingPx < Int.MAX_VALUE / 8 && !userDraggingTranscript) {
                listState.scrollBy(afterJumpRemainingPx.toFloat())
            }
            while (true) {
                val now = android.os.SystemClock.uptimeMillis()
                val currentRows = rowCountProvider()
                val remainingPx = listState.computeDistanceFromBottomPx(currentRows)
                val remainingDp = remainingPx / d
                val approxHeight = listState.layoutInfo.visibleItemsInfo.sumOf { it.size } / d
                when (val decision = settleState.evaluateTimerCheck(
                    nowMs = now,
                    contentHeight = approxHeight,
                    distanceFromBottom = remainingDp,
                    isUserInteracting = userDraggingTranscript || latestIsLocked,
                )) {
                    is NativeChatBottomSettleTimerDecision.Inactive,
                    is NativeChatBottomSettleTimerDecision.Expired,
                    -> break
                    is NativeChatBottomSettleTimerDecision.Wait -> {
                        delay(decision.delayMs)
                    }
                    is NativeChatBottomSettleTimerDecision.Reapply -> {
                        val lastIdx = currentRows - 1
                        if (lastIdx >= 0) {
                            val currentRemainingPx = listState.computeDistanceFromBottomPx(currentRows)
                            if (currentRemainingPx >= Int.MAX_VALUE / 8) {
                                listState.scrollToItem(lastIdx)
                            } else if (currentRemainingPx > 0) {
                                listState.scrollBy(currentRemainingPx.toFloat())
                            }
                        }
                        delay(decision.delayMs)
                    }
                }
            }
            isLatestSettling = false
            latestSettleJob = null
        }
        latestSettleJob = startedJob
    }

    LaunchedEffect(isLocked) {
        if (isLocked) {
            cancelBottomSettle(userInterrupted = false)
            expandedPromptIds = emptySet()
            expandedChangedFileTurns = emptySet()
            stickyHighlightedItemId = null
            headerHeightsDp.clear()
        }
    }

    LaunchedEffect(stickyHighlightedItemId) {
        if (stickyHighlightedItemId != null) {
            delay(NativeChatStickyPromptLayout.JUMP_HIGHLIGHT_DURATION_MS)
            stickyHighlightedItemId = null
        }
    }

    LaunchedEffect(listState.interactionSource) {
        listState.interactionSource.interactions.collect { interaction ->
            when (interaction) {
                is DragInteraction.Start -> {
                    userDraggingTranscript = true
                    cancelBottomSettle(userInterrupted = true)
                    stickyHighlightedItemId = null
                    callbacks.onClearJumpHighlight()
                }
                is DragInteraction.Stop,
                is DragInteraction.Cancel,
                -> {
                    userDraggingTranscript = false
                }
            }
        }
    }

    val flatModel = remember(
        uiState.timeline,
        uiState.streamTick,
        uiState.isStreaming,
        uiState.promptImagesByTimelineId,
        uiState.turnChangedFilesByFooterId,
        uiState.toolMutationsByToolId,
        uiState.activeTurnSuggestions,
        isLocked,
    ) {
        buildTranscriptFlatModel(
            chatStore = chatStore,
            uiState = uiState,
            isLocked = isLocked,
        )
    }

    val latestFlatRowCount by rememberUpdatedState(flatModel.rows.size)

    // Initial open settle-to-bottom on long chats when pinned to bottom and no jump target is active (PA-466).
    LaunchedEffect(target.id, flatModel.rows.size, uiState.isLoadingHistory, uiState.highlightedTimelineItemId, initialPinnedToBottom, isLocked) {
        if (isLocked || didRunInitialBottomSettle || uiState.isLoadingHistory || flatModel.rows.isEmpty()) return@LaunchedEffect
        didRunInitialBottomSettle = true
        if (initialPinnedToBottom && uiState.highlightedTimelineItemId == null && listState.firstVisibleItemIndex == 0 && listState.firstVisibleItemScrollOffset == 0) {
            startBottomSettle(
                rowCountProvider = { latestFlatRowCount },
                reason = NativeChatBottomSettleReason.INITIAL_OPEN,
                animateInitialJump = false,
            )
        }
    }

    // Auto-scroll smoothly when near bottom and no search/sticky jump highlight is active.
    LaunchedEffect(uiState.streamTick, flatModel.rows.size, uiState.highlightedTimelineItemId) {
        if (uiState.highlightedTimelineItemId != null || stickyHighlightedItemId != null || isLatestSettling) return@LaunchedEffect
        val total = flatModel.rows.size
        if (total > 0) {
            val lastVisible = listState.layoutInfo.visibleItemsInfo.lastOrNull()?.index ?: 0
            val nearBottom = lastVisible >= total - 3 || total <= 3
            if (nearBottom) {
                listState.scrollToItem(total - 1)
                val remPx = listState.computeDistanceFromBottomPx(total)
                if (remPx > 0 && remPx < Int.MAX_VALUE / 8) {
                    listState.scrollBy(remPx.toFloat())
                }
            }
        }
    }

    LaunchedEffect(settleTriggerNonce) {
        if (settleTriggerNonce > 0L && latestFlatRowCount > 0) {
            startBottomSettle(
                rowCountProvider = { latestFlatRowCount },
                reason = NativeChatBottomSettleReason.USER_JUMP_TO_BOTTOM,
                animateInitialJump = true,
            )
        }
    }

    // Scroll straight to a Global Search jump target.
    LaunchedEffect(uiState.jumpScrollTick, uiState.highlightedTimelineItemId, flatModel.rows.size) {
        val jumpId = uiState.highlightedTimelineItemId ?: return@LaunchedEffect
        val idx = flatModel.rows.indexOfFirst { row ->
            when (row) {
                is TranscriptFlatRow.PromptHeader -> row.message.stableId == jumpId
                is TranscriptFlatRow.Body -> row.row.containsHighlightedTimelineId(jumpId)
                else -> false
            }
        }
        if (idx >= 0) {
            listState.animateScrollToItem(idx)
        }
    }

    val effectiveStickyWindow = remember(
        configuration.screenHeightDp,
        configuration.screenWidthDp,
        containerHeightDp,
        isPhone,
    ) {
        NativeChatStickyPromptLayout.effectiveStickyWindow(
            viewportHeightDp = configuration.screenHeightDp.toDouble(),
            viewportWidthDp = configuration.screenWidthDp.toDouble(),
            containerHeightDp = containerHeightDp.takeIf { it > 0.0 },
            isPhone = isPhone,
        )
    }

    val stickyOverlayState by remember(flatModel, effectiveStickyWindow, density) {
        derivedStateOf {
            if (isLocked || effectiveStickyWindow <= 0 || flatModel.promptTurnIds.isEmpty()) {
                return@derivedStateOf com.shifamily.pocketagent.core.NativeChatStickyOverlayState.EMPTY
            }
            val layoutInfo = listState.layoutInfo
            val visible = layoutInfo.visibleItemsInfo
            if (visible.isEmpty()) {
                return@derivedStateOf com.shifamily.pocketagent.core.NativeChatStickyOverlayState.EMPTY
            }
            val d = density.density.toDouble().coerceAtLeast(1.0)
            val scrollTopDp = if (listState.firstVisibleItemIndex == 0) {
                listState.firstVisibleItemScrollOffset / d
            } else {
                1000.0
            }

            val headerRelTops = HashMap<String, Double>()
            var firstMountedTurnId: String? = null
            for (info in visible) {
                val row = flatModel.rows.getOrNull(info.index) ?: continue
                if (firstMountedTurnId == null && row.turnId != null && row.turnId in flatModel.promptTurnIdSet) {
                    firstMountedTurnId = row.turnId
                }
                if (row is TranscriptFlatRow.PromptHeader) {
                    headerRelTops[row.turnId] = (info.offset - layoutInfo.viewportStartOffset) / d
                    val measuredDp = info.size / d
                    if (measuredDp > 1.0) {
                        headerHeightsDp[row.turnId] = measuredDp
                    }
                }
            }

            NativeChatStickyPromptLayout.computeOverlay(
                promptTurnIds = flatModel.promptTurnIds,
                headerRelTops = headerRelTops,
                firstMountedTurnId = firstMountedTurnId,
                headerHeights = headerHeightsDp.toMap(),
                scrollTop = scrollTopDp,
                effectiveWindow = effectiveStickyWindow,
            )
        }
    }

    val showLatestPill by remember(flatModel.rows.size, isLocked, density, isLatestSettling) {
        derivedStateOf {
            val total = flatModel.rows.size
            if (isLocked || total == 0 || isLatestSettling) return@derivedStateOf false
            val layoutInfo = listState.layoutInfo
            val visible = layoutInfo.visibleItemsInfo
            if (visible.isEmpty()) return@derivedStateOf false
            val d = density.density.toDouble().coerceAtLeast(1.0)
            val viewportHeightDp = (layoutInfo.viewportEndOffset - layoutInfo.viewportStartOffset) / d
            val distanceFromBottomDp = listState.computeDistanceFromBottomPx(total) / d
            val isPinned = NativeChatLatestScrollPolicy.isPinnedToBottom(
                documentHeight = viewportHeightDp + max(distanceFromBottomDp, if (listState.firstVisibleItemIndex > 0) 100.0 else 0.0),
                viewportHeight = viewportHeightDp,
                distanceFromBottom = distanceFromBottomDp,
            )
            NativeChatLatestScrollPolicy.shouldShowLatestButton(
                isPinnedToBottom = isPinned,
                hasTimelineContent = total > 0,
                isLocked = isLocked,
            )
        }
    }

    val activeHighlightId = uiState.highlightedTimelineItemId ?: stickyHighlightedItemId

    Box(
        modifier = modifier
            .fillMaxSize()
            .onSizeChanged { size ->
                containerHeightDp = with(density) { size.height.toDp().value.toDouble() }
            },
    ) {
        when {
            uiState.isLoadingHistory && uiState.timeline.isEmpty() -> {
                Box(modifier = Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    CircularProgressIndicator(color = LocalPocketColors.current.Accent, strokeWidth = 2.5.dp)
                }
            }

            uiState.timeline.isEmpty() -> {
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .padding(24.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        text = "No messages yet. Type a prompt below or open Full View.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = LocalPocketColors.current.TextDim,
                        textAlign = TextAlign.Center,
                    )
                }
            }

            else -> {
                LazyColumn(
                    state = listState,
                    modifier = Modifier
                        .fillMaxSize()
                        .testTag("fastpath.chat.timeline"),
                    contentPadding = PaddingValues(
                        start = 14.dp,
                        end = 14.dp,
                        top = 12.dp,
                        bottom = if (showLatestPill) 68.dp else 18.dp,
                    ),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    items(
                        items = flatModel.rows,
                        key = { it.key },
                        contentType = { it::class.simpleName ?: "row" },
                    ) { flatRow ->
                        Box(
                            modifier = Modifier.fillMaxWidth(),
                            contentAlignment = Alignment.Center,
                        ) {
                            Box(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .widthIn(max = TRANSCRIPT_MAX_WIDTH),
                            ) {
                                when (flatRow) {
                                    is TranscriptFlatRow.PromptHeader -> {
                                        val isHighlighted = activeHighlightId == flatRow.message.stableId
                                        val isExpanded = flatRow.message.id in expandedPromptIds
                                        HighlightableRowFrame(highlighted = isHighlighted) {
                                            ChatUserPromptBubble(
                                                item = flatRow.message,
                                                display = flatRow.display,
                                                inlineImage = flatRow.inlineImage,
                                                isExpanded = isExpanded,
                                                isLocked = isLocked,
                                                onToggleExpand = {
                                                    expandedPromptIds = if (isExpanded) {
                                                        expandedPromptIds - flatRow.message.id
                                                    } else {
                                                        expandedPromptIds + flatRow.message.id
                                                    }
                                                },
                                                onCopy = {
                                                    callbacks.onCopyText("Prompt", flatRow.display.copyText)
                                                },
                                                onOpenImagePreview = callbacks.onOpenImagePreview,
                                            )
                                        }
                                    }

                                    is TranscriptFlatRow.Body -> {
                                        val isHighlighted = flatRow.row.containsHighlightedTimelineId(activeHighlightId)
                                        HighlightableRowFrame(highlighted = isHighlighted) {
                                            ChatTranscriptBodyRowView(
                                                bodyRow = flatRow.row,
                                                uiState = uiState,
                                                target = target,
                                                profile = profile,
                                                colorBadge = colorBadge,
                                                originGuard = originGuard,
                                                cookieHeaderProvider = cookieHeaderProvider,
                                                isLocked = isLocked,
                                                callbacks = callbacks,
                                            )
                                        }
                                    }

                                    is TranscriptFlatRow.ChangedFiles -> {
                                        val isExpanded = flatRow.turnId in expandedChangedFileTurns
                                        ChatTurnChangedFilesRow(
                                            turnId = flatRow.turnId,
                                            summary = flatRow.summary,
                                            isPlannerChat = target.isPlannerChat,
                                            isBusy = uiState.isStreaming,
                                            isLocked = isLocked,
                                            isExpanded = isExpanded,
                                            inFlightUndoTurnId = uiState.undoingTurnId,
                                            undoErrorMessage = flatRow.summary.turnId?.let { uiState.undoErrorByTurnId[it] },
                                            onToggleExpanded = {
                                                expandedChangedFileTurns = if (isExpanded) {
                                                    expandedChangedFileTurns - flatRow.turnId
                                                } else {
                                                    expandedChangedFileTurns + flatRow.turnId
                                                }
                                            },
                                            onOpenFile = callbacks.onOpenDiffForFile,
                                            onRequestUndo = callbacks.onRequestUndoTurn,
                                        )
                                    }

                                    is TranscriptFlatRow.Suggestions -> {
                                        ChatFollowUpSuggestionsRow(
                                            suggestions = flatRow.suggestions,
                                            onSelect = callbacks.onSelectSuggestion,
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        // ---- 1–3 Slot Sticky Pinned Prompts Overlay ----
        if (stickyOverlayState.isVisible && !isLocked) {
            StickyPinnedPromptsOverlay(
                overlay = stickyOverlayState,
                promptHeadersByTurnId = flatModel.promptHeadersByTurnId,
                onTapPinnedTurn = { turnId ->
                    val jumpTarget = flatModel.replyJumpTargetByTurnId[turnId]
                    if (jumpTarget != null) {
                        val expectedDockDp = NativeChatStickyPromptLayout.expectedDockHeight(
                            targetTurnId = turnId,
                            promptTurnIds = flatModel.promptTurnIds,
                            headerHeights = headerHeightsDp.toMap(),
                            effectiveWindow = effectiveStickyWindow,
                        )
                        val offsetPx = with(density) { expectedDockDp.dp.roundToPx() }
                        stickyHighlightedItemId = jumpTarget.second
                        scope.launch {
                            listState.animateScrollToItem(
                                index = jumpTarget.first,
                                scrollOffset = -offsetPx,
                            )
                        }
                    }
                },
                modifier = Modifier.align(Alignment.TopCenter),
            )
        }

        // ---- Floating Latest Jump Pill ----
        AnimatedVisibility(
            visible = showLatestPill,
            enter = fadeIn(),
            exit = fadeOut(),
            modifier = Modifier
                .align(Alignment.BottomCenter)
                .padding(bottom = 12.dp),
        ) {
            Surface(
                shape = RoundedCornerShape(24.dp),
                color = LocalPocketColors.current.Background,
                border = BorderStroke(1.dp, LocalPocketColors.current.BorderStrong),
                shadowElevation = 4.dp,
                modifier = Modifier
                    .heightIn(min = 48.dp)
                    .clip(RoundedCornerShape(24.dp))
                    .clickable(role = Role.Button) {
                        if (flatModel.rows.isNotEmpty()) {
                            settleTriggerNonce += 1L
                        }
                    }
                    .testTag("fastpath.chat.latestJumpPill"),
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 16.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.ArrowDownward,
                        contentDescription = null,
                        tint = LocalPocketColors.current.Text,
                        modifier = Modifier.size(16.dp),
                    )
                    Text(
                        text = "Latest",
                        style = MaterialTheme.typography.labelLarge,
                        fontWeight = FontWeight.Medium,
                        color = LocalPocketColors.current.Text,
                    )
                }
            }
        }
    }
}

private data class TranscriptFlatModel(
    val rows: List<TranscriptFlatRow>,
    val promptTurnIds: List<String>,
    val promptTurnIdSet: Set<String>,
    val promptHeadersByTurnId: Map<String, TranscriptFlatRow.PromptHeader>,
    val replyJumpTargetByTurnId: Map<String, Pair<Int, String>>,
)

private fun buildTranscriptFlatModel(
    chatStore: NativeChatStore,
    uiState: NativeChatUiState,
    isLocked: Boolean,
): TranscriptFlatModel {
    if (isLocked || uiState.timeline.isEmpty()) {
        return TranscriptFlatModel(emptyList(), emptyList(), emptySet(), emptyMap(), emptyMap())
    }
    val groups = NativeChatTurnGrouper.group(uiState.timeline)
    val rows = ArrayList<TranscriptFlatRow>(uiState.timeline.size + groups.size)
    val promptTurnIds = ArrayList<String>(groups.size)
    val promptHeadersByTurnId = LinkedHashMap<String, TranscriptFlatRow.PromptHeader>(groups.size)
    val replyJumpTargetByTurnId = LinkedHashMap<String, Pair<Int, String>>(groups.size)

    groups.forEachIndexed { gIdx, group ->
        val isLastGroup = gIdx == groups.lastIndex
        val isTurnFinished = !isLastGroup || !uiState.isStreaming
        val prompt = group.promptItem
        var promptRowIndex = -1
        if (prompt is NativeChatTimelineItem.Message) {
            val inlineImg = uiState.promptImagesByTimelineId[prompt.id]
            val display = NativeChatPromptFormatter.parsePromptDisplay(
                text = prompt.text,
                attachmentNames = prompt.attachmentNames,
                hasImage = inlineImg != null,
            )
            val headerRow = TranscriptFlatRow.PromptHeader(
                turnId = group.id,
                message = prompt,
                display = display,
                inlineImage = inlineImg,
            )
            promptRowIndex = rows.size
            rows.add(headerRow)
            promptTurnIds.add(group.id)
            promptHeadersByTurnId[group.id] = headerRow
        }

        val groupedBody = ChatTranscriptActivityGrouper.groupBodyItems(group.bodyItems)
        var firstReplyTarget: Pair<Int, String>? = null
        for (bodyRow in groupedBody) {
            val idx = rows.size
            rows.add(TranscriptFlatRow.Body(turnId = group.id, row = bodyRow))
            if (firstReplyTarget == null) {
                firstReplyTarget = idx to bodyRow.stableId
            }
        }
        if (prompt is NativeChatTimelineItem.Message) {
            replyJumpTargetByTurnId[group.id] = firstReplyTarget ?: (promptRowIndex to prompt.stableId)
        }

        val changedSummary = chatStore.changedFilesSummary(group = group, isTurnFinished = isTurnFinished)
        if (changedSummary != null && changedSummary.files.isNotEmpty()) {
            rows.add(TranscriptFlatRow.ChangedFiles(turnId = group.id, summary = changedSummary))
        }
    }

    val suggestions = uiState.activeTurnSuggestions
    if (suggestions.isNotEmpty() && !uiState.isStreaming) {
        rows.add(TranscriptFlatRow.Suggestions(suggestions = suggestions))
    }

    return TranscriptFlatModel(
        rows = rows,
        promptTurnIds = promptTurnIds,
        promptTurnIdSet = promptTurnIds.toSet(),
        promptHeadersByTurnId = promptHeadersByTurnId,
        replyJumpTargetByTurnId = replyJumpTargetByTurnId,
    )
}

@Composable
private fun StickyPinnedPromptsOverlay(
    overlay: com.shifamily.pocketagent.core.NativeChatStickyOverlayState,
    promptHeadersByTurnId: Map<String, TranscriptFlatRow.PromptHeader>,
    onTapPinnedTurn: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val density = LocalDensity.current
    val pushPx = with(density) { overlay.pushOffset.dp.roundToPx() }

    Surface(
        color = LocalPocketColors.current.Background.copy(alpha = 0.92f),
        shadowElevation = 2.dp,
        modifier = modifier
            .fillMaxWidth()
            .clipToBounds()
            .testTag("fastpath.chat.stickyOverlay"),
    ) {
        Column(modifier = Modifier.fillMaxWidth()) {
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 14.dp, vertical = 6.dp)
                    .offset { IntOffset(0, -pushPx) },
                contentAlignment = Alignment.Center,
            ) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .widthIn(max = TRANSCRIPT_MAX_WIDTH),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    overlay.dockedTurnIds.forEach { turnId ->
                        val header = promptHeadersByTurnId[turnId] ?: return@forEach
                        val summary = header.display.singleLineSummary.ifBlank { "Prompt" }
                        Surface(
                            shape = RoundedCornerShape(12.dp),
                            color = LocalPocketColors.current.Elevated.copy(alpha = 0.95f),
                            border = BorderStroke(1.dp, LocalPocketColors.current.Border),
                            modifier = Modifier
                                .fillMaxWidth()
                                .heightIn(min = 48.dp)
                                .clip(RoundedCornerShape(12.dp))
                                .clickable(role = Role.Button) { onTapPinnedTurn(turnId) }
                                .semantics { contentDescription = "Jump to reply for prompt: $summary" }
                                .testTag("fastpath.chat.stickyPrompt.$turnId"),
                        ) {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 12.dp, vertical = 10.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Text(
                                    text = summary,
                                    style = MaterialTheme.typography.bodySmall,
                                    fontWeight = FontWeight.Medium,
                                    color = LocalPocketColors.current.Text,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.weight(1f),
                                )
                                Icon(
                                    imageVector = Icons.Rounded.ArrowDownward,
                                    contentDescription = null,
                                    tint = LocalPocketColors.current.TextDim,
                                    modifier = Modifier.size(15.dp),
                                )
                            }
                        }
                    }
                }
            }
            HorizontalDivider(color = LocalPocketColors.current.Border)
        }
    }
}

@Composable
private fun HighlightableRowFrame(
    highlighted: Boolean,
    content: @Composable () -> Unit,
) {
    if (!highlighted) {
        content()
        return
    }
    Box(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .background(LocalPocketColors.current.Accent.copy(alpha = 0.10f))
            .border(1.5.dp, LocalPocketColors.current.Accent.copy(alpha = 0.60f), RoundedCornerShape(12.dp))
            .padding(6.dp)
            .testTag("fastpath.chat.highlightedItem"),
    ) {
        content()
    }
}

/** Calm neutral user bubble with headline truncation, sibling chips, inline image, and Copy button. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ChatUserPromptBubble(
    item: NativeChatTimelineItem.Message,
    display: NativeChatPromptDisplay,
    inlineImage: NativeInlineImageData?,
    isExpanded: Boolean,
    isLocked: Boolean,
    onToggleExpand: () -> Unit,
    onCopy: () -> Unit,
    onOpenImagePreview: (ChatImagePreviewTarget) -> Unit,
) {
    val scope = rememberCoroutineScope()
    var copied by remember(item.id) { mutableStateOf(false) }
    val bodyText = display.displayText.trim().ifEmpty { display.fallbackLabel }
    val isCollapsible = display.hasHiddenContent || bodyText.length > 180 || bodyText.count { it == '\n' } >= 3

    Column(
        modifier = Modifier.fillMaxWidth(),
        horizontalAlignment = Alignment.End,
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Surface(
            shape = RoundedCornerShape(16.dp, 16.dp, 6.dp, 16.dp),
            color = LocalPocketColors.current.Elevated,
            border = BorderStroke(1.dp, LocalPocketColors.current.Border),
            modifier = Modifier
                .widthIn(max = 560.dp)
                .testTag("fastpath.chat.userMessage"),
        ) {
            Column(
                modifier = Modifier.padding(start = 14.dp, end = 8.dp, top = 10.dp, bottom = 8.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Row(
                    verticalAlignment = Alignment.Top,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    SelectionContainer(modifier = Modifier.weight(1f, fill = false)) {
                        Text(
                            text = if (!isExpanded && isCollapsible && display.headline != null) {
                                display.headline!!.joined
                            } else {
                                bodyText
                            },
                            style = MaterialTheme.typography.bodyMedium.copy(fontSize = 14.5.sp, lineHeight = 21.sp),
                            color = LocalPocketColors.current.Text,
                            maxLines = if (isCollapsible && !isExpanded) 3 else Int.MAX_VALUE,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.padding(top = 2.dp),
                        )
                    }
                    Box(
                        modifier = Modifier
                            .size(48.dp)
                            .clip(RoundedCornerShape(10.dp))
                            .clickable(role = Role.Button) {
                                onCopy()
                                copied = true
                                scope.launch {
                                    delay(1_500L)
                                    copied = false
                                }
                            }
                            .semantics { contentDescription = "Copy prompt" }
                            .testTag("fastpath.chat.copyPromptButton.${item.id}"),
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(
                            imageVector = if (copied) Icons.Rounded.Check else Icons.Rounded.ContentCopy,
                            contentDescription = "Copy prompt",
                            tint = if (copied) LocalPocketColors.current.Ok else LocalPocketColors.current.TextDim,
                            modifier = Modifier.size(16.dp),
                        )
                    }
                }

                if (inlineImage != null) {
                    ChatInlineImageView(
                        cacheKey = "prompt:${item.id}",
                        inlineData = inlineImage,
                        filename = inlineImage.preferredFilename("prompt-image"),
                        isLocked = isLocked,
                        onOpenPreview = onOpenImagePreview,
                    )
                }

                if (display.hasSiblingChips) {
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        if (display.hasImage && inlineImage == null) {
                            PromptMetaChip(icon = Icons.Rounded.Image, label = "Image")
                        }
                        display.attachmentNames.forEach { name ->
                            PromptMetaChip(icon = Icons.Rounded.AttachFile, label = name)
                        }
                        display.notePath?.takeIf { it.isNotBlank() }?.let { notePath ->
                            PromptMetaChip(icon = Icons.Rounded.Description, label = notePath)
                        }
                    }
                }

                if (isCollapsible) {
                    TextButton(
                        onClick = onToggleExpand,
                        contentPadding = PaddingValues(horizontal = 8.dp, vertical = 4.dp),
                        modifier = Modifier
                            .align(Alignment.End)
                            .heightIn(min = 48.dp)
                            .testTag("fastpath.chat.expandPrompt.${item.id}"),
                    ) {
                        Text(
                            text = if (isExpanded) "Show less" else "Show more",
                            style = MaterialTheme.typography.labelSmall,
                            fontWeight = FontWeight.SemiBold,
                            color = LocalPocketColors.current.TextDim,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun PromptMetaChip(
    icon: androidx.compose.ui.graphics.vector.ImageVector,
    label: String,
) {
    Surface(
        shape = RoundedCornerShape(8.dp),
        color = LocalPocketColors.current.Background,
        border = BorderStroke(1.dp, LocalPocketColors.current.Border),
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Icon(
                imageVector = icon,
                contentDescription = null,
                tint = LocalPocketColors.current.TextDim,
                modifier = Modifier.size(13.dp),
            )
            Text(
                text = label,
                style = MaterialTheme.typography.labelSmall,
                color = LocalPocketColors.current.TextDim,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.widthIn(max = 180.dp),
            )
        }
    }
}

@Composable
private fun ChatTranscriptBodyRowView(
    bodyRow: ChatTranscriptBodyRow,
    uiState: NativeChatUiState,
    target: FastPathTargetSelection,
    profile: ServerProfile,
    colorBadge: HostColorBadgeInfo?,
    originGuard: OriginGuard?,
    cookieHeaderProvider: ((Origin) -> String?)?,
    isLocked: Boolean,
    callbacks: ChatTranscriptCallbacks,
) {
    when (bodyRow) {
        is ChatTranscriptBodyRow.ToolGroup -> {
            GroupedToolDisclosureRow(
                group = bodyRow.group,
                toolImagesByToolId = uiState.toolImagesByToolId,
                isLocked = isLocked,
                onCopyText = callbacks.onCopyText,
                onOpenImagePreview = callbacks.onOpenImagePreview,
            )
        }

        is ChatTranscriptBodyRow.TimelineItem -> {
            when (val item = bodyRow.item) {
                is NativeChatTimelineItem.Message -> {
                    if (item.role == NativeChatEntryRole.USER) {
                        val inlineImg = uiState.promptImagesByTimelineId[item.id]
                        val display = remember(item.text, item.attachmentNames, inlineImg) {
                            NativeChatPromptFormatter.parsePromptDisplay(
                                text = item.text,
                                attachmentNames = item.attachmentNames,
                                hasImage = inlineImg != null,
                            )
                        }
                        ChatUserPromptBubble(
                            item = item,
                            display = display,
                            inlineImage = inlineImg,
                            isExpanded = true,
                            isLocked = isLocked,
                            onToggleExpand = {},
                            onCopy = { callbacks.onCopyText("Prompt", display.copyText) },
                            onOpenImagePreview = callbacks.onOpenImagePreview,
                        )
                    } else {
                        AssistantMessageRow(
                            item = item,
                            target = target,
                            profile = profile,
                            originGuard = originGuard,
                            cookieHeaderProvider = cookieHeaderProvider,
                            isLocked = isLocked,
                            onCopyText = callbacks.onCopyText,
                            onOpenImagePreview = callbacks.onOpenImagePreview,
                        )
                    }
                }

                is NativeChatTimelineItem.Thinking -> {
                    QuietThinkingDisclosureRow(
                        item = item,
                        onCopy = { callbacks.onCopyText("Thinking", item.text) },
                    )
                }

                is NativeChatTimelineItem.ToolCall -> {
                    QuietToolDisclosureRow(
                        tool = item.tool,
                        inlineImage = uiState.toolImagesByToolId[item.tool.id],
                        isLocked = isLocked,
                        onCopy = {
                            callbacks.onCopyText(
                                "Tool Output",
                                NativeChatCopyFormatter.toolCallText(item.tool),
                            )
                        },
                        onOpenImagePreview = callbacks.onOpenImagePreview,
                    )
                }

                is NativeChatTimelineItem.BrowserHelp -> {
                    val helpReq = item.request
                    val openReq = NativeBrowserOpenRequest(
                        browserId = helpReq.browserId,
                        hostId = target.hostId,
                        label = target.displayTitle,
                        initialHelpId = helpReq.id,
                        initialHelpReason = helpReq.reason,
                        initialChatId = (target as? FastPathTargetSelection.PlannerChat)?.chatId,
                        initialChatTitle = target.displayTitle,
                    )
                    NativeBrowserHelpInlineCard(
                        title = "Browser help needed",
                        reason = helpReq.reason,
                        hostBadge = colorBadge,
                        resolvedOutcome = helpReq.resolvedOutcome,
                        onOpenBrowser = { callbacks.onOpenBrowserHelp(openReq) },
                        onOpenFullWeb = { callbacks.onOpenFullWebView(openReq.fullWebHashRoute) },
                        testTagPrefix = "nativeChat.browserHelp.${helpReq.id}",
                    )
                }

                is NativeChatTimelineItem.Notice -> {
                    val compaction = uiState.compactionDetailsById[item.id]
                    val pageDelta = uiState.pageDeltasById[item.id]
                    when {
                        compaction != null -> CompactionNoticeCard(
                            id = item.id,
                            detail = compaction,
                            onCopy = {
                                val text = buildString {
                                    append(compaction.headlineText)
                                    if (compaction.summary.isNotBlank()) {
                                        append("\n\n")
                                        append(compaction.summary)
                                    }
                                }
                                callbacks.onCopyText("Compaction Summary", text)
                            },
                        )

                        pageDelta != null -> PageDeltaPlainTextRow(delta = pageDelta)

                        item.id in uiState.commandOutputIds -> CommandOutputCard(
                            id = item.id,
                            text = item.text,
                            onCopy = { callbacks.onCopyText("Command Output", item.text) },
                        )

                        else -> QuietNoticeRow(item = item)
                    }
                }

                is NativeChatTimelineItem.TurnFooter -> {
                    val label = item.stats.compactLabel ?: if (item.stats.isError) "Turn ended with error" else null
                    if (label != null) {
                        Text(
                            text = label,
                            style = MaterialTheme.typography.labelSmall,
                            color = if (item.stats.isError) LocalPocketColors.current.Danger else LocalPocketColors.current.TextDim,
                            modifier = Modifier.padding(horizontal = 4.dp),
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun AssistantMessageRow(
    item: NativeChatTimelineItem.Message,
    target: FastPathTargetSelection,
    profile: ServerProfile,
    originGuard: OriginGuard?,
    cookieHeaderProvider: ((Origin) -> String?)?,
    isLocked: Boolean,
    onCopyText: (label: String, text: String) -> Unit,
    onOpenImagePreview: (ChatImagePreviewTarget) -> Unit,
) {
    val scope = rememberCoroutineScope()
    var copiedKind by remember(item.id) { mutableStateOf<String?>(null) }

    val segments = remember(item.text, item.isStreaming) {
        NativeChatRichMarkdownSplitter.parseBlocks(
            markdown = item.text,
            isStreaming = item.isStreaming,
            parseFrontmatter = false,
            parseObsidianInline = false,
        )
    }
    val baseColor = if (item.isInterim) LocalPocketColors.current.TextDim else LocalPocketColors.current.Text
    val baseFontSize = if (item.isInterim) 13.5.sp else 15.sp
    val baseLineHeight = if (item.isInterim) 20.sp else 23.sp

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .testTag("fastpath.chat.assistantMessage"),
    ) {
        segments.forEachIndexed { idx, segment ->
            val prev = if (idx > 0) segments[idx - 1] else null
            val topGap = chatRichSegmentTopGapDp(segment, prev)
            if (topGap > 0) {
                Spacer(modifier = Modifier.height(topGap.dp))
            }
            when (segment) {
                is NativeRichBlockSegment.Markdown -> {
                    ChatMarkdownBlock(
                        block = segment.block,
                        baseColor = baseColor,
                        baseFontSize = baseFontSize,
                        baseLineHeight = baseLineHeight,
                        target = target,
                        baseUrlString = profile.urlString,
                        originGuard = originGuard,
                        cookieHeaderProvider = cookieHeaderProvider,
                        isStreaming = item.isStreaming,
                        isLocked = isLocked,
                        onCopyCode = { code -> onCopyText("Code", code) },
                        onOpenImagePreview = onOpenImagePreview,
                    )
                }

                is NativeRichBlockSegment.MermaidDiagram,
                is NativeRichBlockSegment.MathBlock,
                -> {
                    RichMathAndDiagramBlock(
                        blockId = "${item.id}:$idx",
                        segment = segment,
                        isStreaming = item.isStreaming,
                        isLocked = isLocked,
                        onCopySource = onCopyText,
                        onInspectDiagram = { pngBytes, filename ->
                            onOpenImagePreview(
                                ChatImagePreviewTarget.RenderedImage(
                                    pngBytes = pngBytes,
                                    filename = filename,
                                ),
                            )
                        },
                    )
                }
            }
        }

        if (item.isStreaming) {
            Row(
                modifier = Modifier.padding(top = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                CircularProgressIndicator(
                    color = LocalPocketColors.current.Accent,
                    strokeWidth = 1.8.dp,
                    modifier = Modifier.size(12.dp),
                )
                Text(
                    text = "Streaming…",
                    style = MaterialTheme.typography.labelSmall,
                    color = LocalPocketColors.current.TextDim,
                )
            }
        } else if (item.text.isNotBlank()) {
            Row(
                modifier = Modifier.padding(top = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                CopyActionChip(
                    label = if (copiedKind == "md") "Copied Markdown" else "Copy Markdown",
                    isCopied = copiedKind == "md",
                    testTag = "fastpath.chat.copyMarkdown.${item.id}",
                    onClick = {
                        onCopyText("Reply (Markdown)", item.text)
                        copiedKind = "md"
                        scope.launch {
                            delay(1_500L)
                            if (copiedKind == "md") copiedKind = null
                        }
                    },
                )
                CopyActionChip(
                    label = if (copiedKind == "plain") "Copied Text" else "Copy Plain Text",
                    isCopied = copiedKind == "plain",
                    testTag = "fastpath.chat.copyPlainText.${item.id}",
                    onClick = {
                        onCopyText("Reply (Plain Text)", NativeChatCopyFormatter.plainTextFromMarkdown(item.text))
                        copiedKind = "plain"
                        scope.launch {
                            delay(1_500L)
                            if (copiedKind == "plain") copiedKind = null
                        }
                    },
                )
            }
        }
    }
}

@Composable
private fun CopyActionChip(
    label: String,
    isCopied: Boolean,
    testTag: String,
    onClick: () -> Unit,
) {
    TextButton(
        onClick = onClick,
        contentPadding = PaddingValues(horizontal = 8.dp, vertical = 6.dp),
        modifier = Modifier
            .heightIn(min = 48.dp)
            .testTag(testTag),
    ) {
        Icon(
            imageVector = if (isCopied) Icons.Rounded.Check else Icons.Rounded.ContentCopy,
            contentDescription = null,
            tint = if (isCopied) LocalPocketColors.current.Ok else LocalPocketColors.current.TextDim,
            modifier = Modifier.size(14.dp),
        )
        Spacer(Modifier.width(4.dp))
        Text(
            text = label,
            style = MaterialTheme.typography.labelSmall,
            color = if (isCopied) LocalPocketColors.current.Ok else LocalPocketColors.current.TextDim,
        )
    }
}

/** Plain gray collapsible Thinking disclosure row with always-accessible Copy button. */
@Composable
private fun QuietThinkingDisclosureRow(
    item: NativeChatTimelineItem.Thinking,
    onCopy: () -> Unit,
) {
    var expanded by remember(item.id) { mutableStateOf(false) }
    var copied by remember(item.id) { mutableStateOf(false) }
    val scope = rememberCoroutineScope()

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .testTag("fastpath.chat.thinkingPill"),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = 48.dp)
                .clip(RoundedCornerShape(8.dp))
                .clickable(role = Role.Button) { expanded = !expanded }
                .padding(horizontal = 4.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Icon(
                imageVector = if (expanded) Icons.Rounded.ExpandMore else Icons.Rounded.ChevronRight,
                contentDescription = if (expanded) "Collapse" else "Expand",
                tint = LocalPocketColors.current.TextDim,
                modifier = Modifier.size(16.dp),
            )
            Icon(
                imageVector = Icons.Rounded.Psychology,
                contentDescription = null,
                tint = LocalPocketColors.current.TextDim,
                modifier = Modifier.size(15.dp),
            )
            Text(
                text = if (item.isStreaming) "Thinking…" else "Thinking",
                style = MaterialTheme.typography.labelMedium,
                color = LocalPocketColors.current.TextDim,
                modifier = Modifier.weight(1f),
            )
            if (item.text.isNotBlank()) {
                Box(
                    modifier = Modifier
                        .size(48.dp)
                        .clip(RoundedCornerShape(8.dp))
                        .clickable(role = Role.Button) {
                            onCopy()
                            copied = true
                            scope.launch {
                                delay(1_500L)
                                copied = false
                            }
                        }
                        .semantics { contentDescription = "Copy thinking" }
                        .testTag("fastpath.chat.copyThinking.${item.id}"),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        imageVector = if (copied) Icons.Rounded.Check else Icons.Rounded.ContentCopy,
                        contentDescription = "Copy thinking",
                        tint = if (copied) LocalPocketColors.current.Ok else LocalPocketColors.current.TextDim,
                        modifier = Modifier.size(15.dp),
                    )
                }
            }
        }
        AnimatedVisibility(visible = expanded) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(IntrinsicSize.Min)
                    .padding(start = 10.dp, bottom = 6.dp),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Box(
                    modifier = Modifier
                        .width(1.5.dp)
                        .fillMaxHeight()
                        .background(LocalPocketColors.current.Border),
                )
                SelectionContainer(modifier = Modifier.weight(1f)) {
                    Text(
                        text = item.text,
                        style = MaterialTheme.typography.bodySmall,
                        color = LocalPocketColors.current.TextDim,
                    )
                }
            }
        }
    }
}

/** Calm gray grouped disclosure collapsing 2+ consecutive `.OK` tool calls. */
@Composable
private fun GroupedToolDisclosureRow(
    group: ChatTranscriptToolGroup,
    toolImagesByToolId: Map<String, NativeInlineImageData>,
    isLocked: Boolean,
    onCopyText: (label: String, text: String) -> Unit,
    onOpenImagePreview: (ChatImagePreviewTarget) -> Unit,
) {
    var expanded by remember(group.id) { mutableStateOf(false) }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .testTag("fastpath.chat.toolGroup.${group.id}"),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = 48.dp)
                .clip(RoundedCornerShape(8.dp))
                .clickable(role = Role.Button) { expanded = !expanded }
                .padding(horizontal = 4.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Icon(
                imageVector = if (expanded) Icons.Rounded.ExpandMore else Icons.Rounded.ChevronRight,
                contentDescription = if (expanded) "Collapse" else "Expand",
                tint = LocalPocketColors.current.TextDim,
                modifier = Modifier.size(16.dp),
            )
            Text(
                text = group.summaryText,
                style = MaterialTheme.typography.labelMedium,
                color = LocalPocketColors.current.TextDim,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
        }
        AnimatedVisibility(visible = expanded) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(IntrinsicSize.Min)
                    .padding(start = 10.dp, bottom = 4.dp),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Box(
                    modifier = Modifier
                        .width(1.5.dp)
                        .fillMaxHeight()
                        .background(LocalPocketColors.current.Border),
                )
                Column(
                    modifier = Modifier.weight(1f),
                    verticalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    group.tools.forEach { tool ->
                        QuietToolDisclosureRow(
                            tool = tool,
                            inlineImage = toolImagesByToolId[tool.id],
                            isLocked = isLocked,
                            onCopy = {
                                onCopyText("Tool Output", NativeChatCopyFormatter.toolCallText(tool))
                            },
                            onOpenImagePreview = onOpenImagePreview,
                        )
                    }
                }
            }
        }
    }
}

/** Plain gray single tool disclosure (errors/denied remain visibly red/amber with text labels). */
@Composable
private fun QuietToolDisclosureRow(
    tool: NativeChatToolCallItem,
    inlineImage: NativeInlineImageData?,
    isLocked: Boolean,
    onCopy: () -> Unit,
    onOpenImagePreview: (ChatImagePreviewTarget) -> Unit,
) {
    var expanded by remember(tool.id) { mutableStateOf(false) }
    var copied by remember(tool.id) { mutableStateOf(false) }
    val scope = rememberCoroutineScope()

    val isError = tool.status == NativeChatToolStatus.ERROR
    val isDenied = tool.status == NativeChatToolStatus.DENIED
    val statusText = ChatTranscriptActivityFormatter.visibleStatusText(tool.status)
    val title = remember(tool.name, tool.summary, tool.filePath) {
        ChatTranscriptActivityFormatter.singleToolTitle(tool)
    }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .testTag("fastpath.chat.toolPill"),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = 48.dp)
                .clip(RoundedCornerShape(8.dp))
                .clickable(role = Role.Button) { expanded = !expanded }
                .padding(horizontal = 4.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Icon(
                imageVector = if (expanded) Icons.Rounded.ExpandMore else Icons.Rounded.ChevronRight,
                contentDescription = if (expanded) "Collapse" else "Expand",
                tint = LocalPocketColors.current.TextDim,
                modifier = Modifier.size(16.dp),
            )
            when (tool.status) {
                NativeChatToolStatus.RUNNING -> CircularProgressIndicator(
                    color = LocalPocketColors.current.TextDim,
                    strokeWidth = 1.8.dp,
                    modifier = Modifier.size(13.dp),
                )
                NativeChatToolStatus.ERROR -> Icon(
                    imageVector = Icons.Rounded.ErrorOutline,
                    contentDescription = "Failed",
                    tint = LocalPocketColors.current.Danger,
                    modifier = Modifier.size(15.dp),
                )
                NativeChatToolStatus.DENIED -> Icon(
                    imageVector = Icons.Rounded.Cancel,
                    contentDescription = "Denied",
                    tint = LocalPocketColors.current.Warn,
                    modifier = Modifier.size(15.dp),
                )
                NativeChatToolStatus.OK -> Unit
            }
            Text(
                text = title,
                style = MaterialTheme.typography.labelMedium,
                color = when {
                    isError -> LocalPocketColors.current.Danger
                    isDenied -> LocalPocketColors.current.Warn
                    else -> LocalPocketColors.current.TextDim
                },
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            if (statusText != null) {
                Text(
                    text = statusText,
                    style = MaterialTheme.typography.labelSmall,
                    fontWeight = FontWeight.SemiBold,
                    color = if (isError) LocalPocketColors.current.Danger else LocalPocketColors.current.Warn,
                )
            }
            Box(
                modifier = Modifier
                    .size(48.dp)
                    .clip(RoundedCornerShape(8.dp))
                    .clickable(role = Role.Button) {
                        onCopy()
                        copied = true
                        scope.launch {
                            delay(1_500L)
                            copied = false
                        }
                    }
                    .semantics { contentDescription = "Copy tool details" }
                    .testTag("fastpath.chat.copyTool.${tool.id}"),
                contentAlignment = Alignment.Center,
            ) {
                Icon(
                    imageVector = if (copied) Icons.Rounded.Check else Icons.Rounded.ContentCopy,
                    contentDescription = "Copy tool",
                    tint = if (copied) LocalPocketColors.current.Ok else LocalPocketColors.current.TextDim,
                    modifier = Modifier.size(15.dp),
                )
            }
        }

        AnimatedVisibility(visible = expanded) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(IntrinsicSize.Min)
                    .padding(start = 10.dp, bottom = 8.dp),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Box(
                    modifier = Modifier
                        .width(1.5.dp)
                        .fillMaxHeight()
                        .background(LocalPocketColors.current.Border),
                )
                Column(
                    modifier = Modifier.weight(1f),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    val toolFilePath = tool.filePath
                    if (!toolFilePath.isNullOrBlank()) {
                        Text(
                            text = toolFilePath,
                            style = MaterialTheme.typography.labelSmall,
                            fontFamily = FontFamily.Monospace,
                            color = LocalPocketColors.current.TextDim,
                        )
                    }
                    val inputPrev = tool.inputPreview
                    if (!inputPrev.isNullOrBlank()) {
                        Text(
                            text = "Input",
                            style = MaterialTheme.typography.labelSmall,
                            color = LocalPocketColors.current.TextDim,
                            fontWeight = FontWeight.SemiBold,
                        )
                        SelectionContainer {
                            Text(
                                text = inputPrev,
                                fontFamily = FontFamily.Monospace,
                                fontSize = 11.5.sp,
                                lineHeight = 16.sp,
                                color = LocalPocketColors.current.Text,
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clip(RoundedCornerShape(8.dp))
                                    .background(LocalPocketColors.current.Elevated)
                                    .padding(8.dp),
                            )
                        }
                    }
                    val outputPrev = tool.outputPreview
                    if (!outputPrev.isNullOrBlank()) {
                        Text(
                            text = if (tool.truncated) "Output (truncated)" else "Output",
                            style = MaterialTheme.typography.labelSmall,
                            color = LocalPocketColors.current.TextDim,
                            fontWeight = FontWeight.SemiBold,
                        )
                        SelectionContainer {
                            Text(
                                text = outputPrev,
                                fontFamily = FontFamily.Monospace,
                                fontSize = 11.5.sp,
                                lineHeight = 16.sp,
                                color = LocalPocketColors.current.Text,
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clip(RoundedCornerShape(8.dp))
                                    .background(LocalPocketColors.current.Elevated)
                                    .padding(8.dp),
                            )
                        }
                    }
                    if (inlineImage != null) {
                        ChatInlineImageView(
                            cacheKey = "tool:${tool.id}",
                            inlineData = inlineImage,
                            filename = inlineImage.preferredFilename("tool-output"),
                            isLocked = isLocked,
                            onOpenPreview = onOpenImagePreview,
                        )
                    }
                }
            }
        }
    }
}

/** Collapsible context compaction summary divider with Copy button. */
@Composable
private fun CompactionNoticeCard(
    id: String,
    detail: NativeChatCompactionDetail,
    onCopy: () -> Unit,
) {
    var expanded by remember(id) { mutableStateOf(false) }
    var copied by remember(id) { mutableStateOf(false) }
    val scope = rememberCoroutineScope()

    Surface(
        shape = RoundedCornerShape(10.dp),
        color = LocalPocketColors.current.Elevated,
        border = BorderStroke(1.dp, LocalPocketColors.current.Border),
        modifier = Modifier
            .fillMaxWidth()
            .testTag("fastpath.chat.compactionCard.$id"),
    ) {
        Column(modifier = Modifier.fillMaxWidth()) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 48.dp)
                    .clickable(enabled = detail.summary.isNotBlank(), role = Role.Button) {
                        expanded = !expanded
                    }
                    .padding(start = 10.dp, end = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                if (detail.summary.isNotBlank()) {
                    Icon(
                        imageVector = if (expanded) Icons.Rounded.ExpandMore else Icons.Rounded.ChevronRight,
                        contentDescription = if (expanded) "Collapse summary" else "Expand summary",
                        tint = LocalPocketColors.current.TextDim,
                        modifier = Modifier.size(16.dp),
                    )
                }
                Text(
                    text = detail.headlineText,
                    style = MaterialTheme.typography.labelSmall,
                    color = LocalPocketColors.current.TextDim,
                    modifier = Modifier.weight(1f),
                )
                Box(
                    modifier = Modifier
                        .size(48.dp)
                        .clip(RoundedCornerShape(8.dp))
                        .clickable(role = Role.Button) {
                            onCopy()
                            copied = true
                            scope.launch {
                                delay(1_500L)
                                copied = false
                            }
                        }
                        .semantics { contentDescription = "Copy compaction summary" }
                        .testTag("fastpath.chat.copyCompaction.$id"),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        imageVector = if (copied) Icons.Rounded.Check else Icons.Rounded.ContentCopy,
                        contentDescription = "Copy compaction summary",
                        tint = if (copied) LocalPocketColors.current.Ok else LocalPocketColors.current.TextDim,
                        modifier = Modifier.size(15.dp),
                    )
                }
            }
            AnimatedVisibility(visible = expanded && detail.summary.isNotBlank()) {
                Column(modifier = Modifier.fillMaxWidth()) {
                    HorizontalDivider(color = LocalPocketColors.current.Border)
                    SelectionContainer {
                        Text(
                            text = detail.summary,
                            style = MaterialTheme.typography.bodySmall,
                            color = LocalPocketColors.current.Text,
                            modifier = Modifier.padding(12.dp),
                        )
                    }
                }
            }
        }
    }
}

/** Monospaced server `command_output` card with Copy button. */
@Composable
private fun CommandOutputCard(
    id: String,
    text: String,
    onCopy: () -> Unit,
) {
    var copied by remember(id) { mutableStateOf(false) }
    val scope = rememberCoroutineScope()

    Surface(
        shape = RoundedCornerShape(10.dp),
        color = LocalPocketColors.current.Elevated,
        border = BorderStroke(1.dp, LocalPocketColors.current.Border),
        modifier = Modifier
            .fillMaxWidth()
            .testTag("fastpath.chat.commandOutput.$id"),
    ) {
        Column(modifier = Modifier.fillMaxWidth()) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(start = 10.dp, end = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Icon(
                    imageVector = Icons.Rounded.Terminal,
                    contentDescription = null,
                    tint = LocalPocketColors.current.TextDim,
                    modifier = Modifier.size(15.dp),
                )
                Text(
                    text = "Command output",
                    style = MaterialTheme.typography.labelSmall,
                    fontWeight = FontWeight.Medium,
                    color = LocalPocketColors.current.TextDim,
                    modifier = Modifier.weight(1f),
                )
                Box(
                    modifier = Modifier
                        .size(48.dp)
                        .clip(RoundedCornerShape(8.dp))
                        .clickable(role = Role.Button) {
                            onCopy()
                            copied = true
                            scope.launch {
                                delay(1_500L)
                                copied = false
                            }
                        }
                        .semantics { contentDescription = "Copy command output" }
                        .testTag("fastpath.chat.copyCommandOutput.$id"),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        imageVector = if (copied) Icons.Rounded.Check else Icons.Rounded.ContentCopy,
                        contentDescription = "Copy command output",
                        tint = if (copied) LocalPocketColors.current.Ok else LocalPocketColors.current.TextDim,
                        modifier = Modifier.size(15.dp),
                    )
                }
            }
            HorizontalDivider(color = LocalPocketColors.current.Border)
            SelectionContainer {
                Text(
                    text = text,
                    fontFamily = FontFamily.Monospace,
                    fontSize = 12.sp,
                    lineHeight = 17.sp,
                    color = LocalPocketColors.current.Text,
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState())
                        .padding(10.dp),
                )
            }
        }
    }
}

/**
 * Strictly plain-text collapsed Page Watch `page_delta` row.
 * Security invariant: renders every untrusted field as raw `Text(...)` — zero Markdown,
 * zero HTML, zero clickable links.
 */
@Composable
private fun PageDeltaPlainTextRow(delta: NativeChatPageDeltaItem) {
    var expanded by remember(delta.id) { mutableStateOf(false) }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .testTag("fastpath.chat.pageDelta.${delta.id}"),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = 48.dp)
                .clip(RoundedCornerShape(8.dp))
                .clickable(enabled = delta.hasExpandableBody, role = Role.Button) {
                    expanded = !expanded
                }
                .semantics { contentDescription = delta.accessibilityLabel(expanded) }
                .padding(horizontal = 4.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            if (delta.hasExpandableBody) {
                Icon(
                    imageVector = if (expanded) Icons.Rounded.ExpandMore else Icons.Rounded.ChevronRight,
                    contentDescription = null,
                    tint = LocalPocketColors.current.TextDim,
                    modifier = Modifier.size(16.dp),
                )
            }
            Icon(
                imageVector = Icons.Rounded.Visibility,
                contentDescription = null,
                tint = LocalPocketColors.current.TextDim,
                modifier = Modifier.size(15.dp),
            )
            Text(
                text = delta.collapsedSummaryLine,
                style = MaterialTheme.typography.labelMedium,
                color = LocalPocketColors.current.TextDim,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
        }
        AnimatedVisibility(visible = expanded && delta.hasExpandableBody) {
            Surface(
                shape = RoundedCornerShape(10.dp),
                color = LocalPocketColors.current.Elevated,
                border = BorderStroke(1.dp, LocalPocketColors.current.Border),
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(start = 10.dp, bottom = 6.dp),
            ) {
                SelectionContainer {
                    Column(
                        modifier = Modifier.padding(10.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        if (delta.url.isNotEmpty()) {
                            Text(
                                text = delta.url,
                                style = MaterialTheme.typography.labelSmall,
                                fontFamily = FontFamily.Monospace,
                                color = LocalPocketColors.current.TextDim,
                            )
                        }
                        delta.text?.let { transcript ->
                            Text(
                                text = transcript,
                                style = MaterialTheme.typography.bodySmall,
                                color = LocalPocketColors.current.Text,
                            )
                        }
                        delta.added.forEach { block ->
                            Text(
                                text = "+ [${block.tag}] ${block.text}",
                                style = MaterialTheme.typography.bodySmall,
                                color = LocalPocketColors.current.Text,
                            )
                        }
                        delta.updated.forEach { block ->
                            Text(
                                text = "~ [${block.tag}] ${block.text}",
                                style = MaterialTheme.typography.bodySmall,
                                color = LocalPocketColors.current.Text,
                            )
                        }
                        if (delta.removedKeys.isNotEmpty()) {
                            Text(
                                text = "- Removed: ${delta.removedKeys.joinToString(", ")}",
                                style = MaterialTheme.typography.labelSmall,
                                color = LocalPocketColors.current.TextDim,
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun QuietNoticeRow(item: NativeChatTimelineItem.Notice) {
    val isWarn = item.level == "warn" || item.level == "error"
    Surface(
        shape = RoundedCornerShape(10.dp),
        color = if (isWarn) LocalPocketColors.current.Warn.copy(alpha = 0.08f) else LocalPocketColors.current.Elevated,
        border = BorderStroke(1.dp, if (isWarn) LocalPocketColors.current.Warn.copy(alpha = 0.30f) else LocalPocketColors.current.Border),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Text(
            text = item.text,
            style = MaterialTheme.typography.bodySmall,
            color = if (isWarn) LocalPocketColors.current.Warn else LocalPocketColors.current.TextDim,
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
        )
    }
}

/** Per-turn changed files disclosure row + Pocket Agent "Undo this turn" button. */
@Composable
private fun ChatTurnChangedFilesRow(
    turnId: String,
    summary: NativeTurnChangedFilesSummary,
    isPlannerChat: Boolean,
    isBusy: Boolean,
    isLocked: Boolean,
    isExpanded: Boolean,
    inFlightUndoTurnId: String?,
    undoErrorMessage: String?,
    onToggleExpanded: () -> Unit,
    onOpenFile: (NativeTurnChangedFileEntry) -> Unit,
    onRequestUndo: (turnId: String, files: List<NativeTurnChangedFileEntry>) -> Unit,
) {
    val showsUndoButton = NativeTurnUndoPolicy.canShowUndoButton(
        isPlannerChat = isPlannerChat,
        hasDocFiles = summary.hasDocWorkspaceFiles,
        turnId = summary.turnId,
        undone = summary.undone,
    )
    val showsUndoneBadge = NativeTurnUndoPolicy.canShowUndoneBadge(
        isPlannerChat = isPlannerChat,
        hasDocFiles = summary.hasDocWorkspaceFiles,
        undone = summary.undone,
    )
    val isUndoEnabled = NativeTurnUndoPolicy.isUndoActionEnabled(
        isPlannerChat = isPlannerChat,
        hasDocFiles = summary.hasDocWorkspaceFiles,
        turnId = summary.turnId,
        undone = summary.undone,
        isBusy = isBusy,
        isLocked = isLocked,
        inFlightTurnId = inFlightUndoTurnId,
    )
    val isThisTurnUndoing = summary.turnId != null && summary.turnId == inFlightUndoTurnId

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .testTag("fastpath.chat.changedFiles.$turnId"),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Row(
                modifier = Modifier
                    .weight(1f, fill = false)
                    .heightIn(min = 48.dp)
                    .clip(RoundedCornerShape(8.dp))
                    .clickable(role = Role.Button, onClick = onToggleExpanded)
                    .semantics { contentDescription = summary.accessibilitySummaryLabel(isExpanded) }
                    .padding(horizontal = 4.dp, vertical = 8.dp)
                    .testTag("fastpath.chat.changedFiles.toggle.$turnId"),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Icon(
                    imageVector = if (isExpanded) Icons.Rounded.ExpandMore else Icons.Rounded.ChevronRight,
                    contentDescription = null,
                    tint = LocalPocketColors.current.TextDim,
                    modifier = Modifier.size(16.dp),
                )
                Text(
                    text = summary.collapsedSummaryText,
                    style = MaterialTheme.typography.labelMedium,
                    color = LocalPocketColors.current.TextDim,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }

            if (showsUndoneBadge) {
                Surface(
                    shape = RoundedCornerShape(6.dp),
                    color = LocalPocketColors.current.Elevated,
                    border = BorderStroke(1.dp, LocalPocketColors.current.Border),
                ) {
                    Text(
                        text = "Undone",
                        style = MaterialTheme.typography.labelSmall,
                        color = LocalPocketColors.current.TextDim,
                        modifier = Modifier
                            .padding(horizontal = 8.dp, vertical = 3.dp)
                            .testTag("fastpath.chat.changedFiles.undone.${summary.turnId ?: turnId}"),
                    )
                }
            } else if (showsUndoButton && summary.turnId != null) {
                TextButton(
                    enabled = isUndoEnabled,
                    onClick = { onRequestUndo(summary.turnId!!, summary.files) },
                    contentPadding = PaddingValues(horizontal = 10.dp, vertical = 6.dp),
                    modifier = Modifier
                        .heightIn(min = 48.dp)
                        .testTag("fastpath.chat.changedFiles.undo.${summary.turnId}"),
                ) {
                    if (isThisTurnUndoing) {
                        CircularProgressIndicator(
                            color = LocalPocketColors.current.TextDim,
                            strokeWidth = 1.8.dp,
                            modifier = Modifier.size(13.dp),
                        )
                    } else {
                        Icon(
                            imageVector = Icons.AutoMirrored.Rounded.Undo,
                            contentDescription = null,
                            tint = if (isUndoEnabled) LocalPocketColors.current.Text else LocalPocketColors.current.TextDim,
                            modifier = Modifier.size(15.dp),
                        )
                    }
                    Spacer(Modifier.width(4.dp))
                    Text(
                        text = if (isThisTurnUndoing) "Undoing…" else "Undo this turn",
                        style = MaterialTheme.typography.labelSmall,
                        color = if (isUndoEnabled) LocalPocketColors.current.Text else LocalPocketColors.current.TextDim,
                    )
                }
            }
        }

        if (!undoErrorMessage.isNullOrBlank()) {
            Text(
                text = undoErrorMessage,
                style = MaterialTheme.typography.labelSmall,
                color = LocalPocketColors.current.Danger,
                modifier = Modifier
                    .padding(start = 24.dp)
                    .testTag("fastpath.chat.changedFiles.undoError.${summary.turnId ?: turnId}"),
            )
        }

        AnimatedVisibility(visible = isExpanded) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(IntrinsicSize.Min)
                    .padding(start = 10.dp, bottom = 4.dp),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Box(
                    modifier = Modifier
                        .width(1.5.dp)
                        .fillMaxHeight()
                        .background(LocalPocketColors.current.Border),
                )
                Column(modifier = Modifier.weight(1f)) {
                    summary.files.forEach { file ->
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .heightIn(min = 48.dp)
                                .clip(RoundedCornerShape(8.dp))
                                .clickable(enabled = !isLocked, role = Role.Button) { onOpenFile(file) }
                                .padding(horizontal = 8.dp, vertical = 10.dp)
                                .testTag("fastpath.chat.changedFiles.item.${file.relPath}"),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Text(
                                text = file.relPath,
                                style = MaterialTheme.typography.labelMedium,
                                fontFamily = FontFamily.Monospace,
                                color = LocalPocketColors.current.Text,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.weight(1f),
                            )
                            if (file.tombstone) {
                                Text(
                                    text = "(deleted)",
                                    style = MaterialTheme.typography.labelSmall,
                                    color = LocalPocketColors.current.TextDim,
                                )
                            } else if (file.inWorktree) {
                                val branch = file.worktreeBranch?.let { ": $it" }.orEmpty()
                                Text(
                                    text = "(worktree$branch)",
                                    style = MaterialTheme.typography.labelSmall,
                                    color = LocalPocketColors.current.TextDim,
                                )
                            }
                            file.lineStatText?.let { stat ->
                                Text(
                                    text = stat,
                                    style = MaterialTheme.typography.labelSmall,
                                    fontFamily = FontFamily.Monospace,
                                    color = LocalPocketColors.current.TextDim,
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

/** Clickable follow-up suggestion chips displayed after an assistant turn finishes. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ChatFollowUpSuggestionsRow(
    suggestions: List<String>,
    onSelect: (String) -> Unit,
) {
    FlowRow(
        modifier = Modifier
            .fillMaxWidth()
            .padding(top = 4.dp)
            .testTag("fastpath.chat.suggestionsRow"),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        suggestions.forEachIndexed { idx, suggestion ->
            Surface(
                shape = RoundedCornerShape(18.dp),
                color = LocalPocketColors.current.Elevated,
                border = BorderStroke(1.dp, LocalPocketColors.current.Border),
                modifier = Modifier
                    .heightIn(min = 48.dp)
                    .clip(RoundedCornerShape(18.dp))
                    .clickable(role = Role.Button) { onSelect(suggestion) }
                    .testTag("fastpath.chat.suggestionChip.$idx"),
            ) {
                Box(
                    modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
                    contentAlignment = Alignment.CenterStart,
                ) {
                    Text(
                        text = suggestion,
                        style = MaterialTheme.typography.bodySmall,
                        color = LocalPocketColors.current.Text,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }
    }
}

/** Adaptive single-fill code card with calm light syntax tinting and 48dp Copy button. */
@Composable
private fun AdaptiveSingleFillCodeCard(
    language: String?,
    code: String,
    onCopy: () -> Unit,
) {
    var copied by remember(code) { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    val colors = LocalPocketColors.current
    val highlighted = remember(code, colors) { buildAdaptiveHighlightedCodeString(code, colors) }

    Surface(
        shape = RoundedCornerShape(12.dp),
        color = LocalPocketColors.current.Elevated,
        border = BorderStroke(1.dp, LocalPocketColors.current.Border),
        modifier = Modifier
            .fillMaxWidth()
            .testTag("fastpath.chat.codeCard"),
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
                    text = language?.lowercase() ?: "code",
                    style = MaterialTheme.typography.labelSmall,
                    fontFamily = FontFamily.Monospace,
                    color = LocalPocketColors.current.TextDim,
                )
                TextButton(
                    onClick = {
                        onCopy()
                        copied = true
                        scope.launch {
                            delay(1_500L)
                            copied = false
                        }
                    },
                    contentPadding = PaddingValues(horizontal = 10.dp, vertical = 6.dp),
                    modifier = Modifier
                        .heightIn(min = 48.dp)
                        .testTag("fastpath.chat.copyCodeButton"),
                ) {
                    Icon(
                        imageVector = if (copied) Icons.Rounded.Check else Icons.Rounded.ContentCopy,
                        contentDescription = "Copy code",
                        tint = if (copied) LocalPocketColors.current.Ok else LocalPocketColors.current.TextDim,
                        modifier = Modifier.size(14.dp),
                    )
                    Spacer(Modifier.width(4.dp))
                    Text(
                        text = if (copied) "Copied" else "Copy",
                        style = MaterialTheme.typography.labelSmall,
                        color = if (copied) LocalPocketColors.current.Ok else LocalPocketColors.current.TextDim,
                    )
                }
            }
            SelectionContainer {
                Text(
                    text = highlighted,
                    fontFamily = FontFamily.Monospace,
                    fontSize = 12.5.sp,
                    lineHeight = 18.sp,
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState())
                        .padding(start = 12.dp, end = 12.dp, bottom = 12.dp),
                )
            }
        }
    }
}

private fun buildAdaptiveHighlightedCodeString(
    code: String,
    colors: PocketColorPalette,
): AnnotatedString = buildAnnotatedString {
    val lines = code.split('\n')
    lines.forEachIndexed { lineIdx, line ->
        if (lineIdx > 0) append('\n')
        val tokens = NativeCodeHighlighter.tokenizeLine(line)
        for (tok in tokens) {
            val color = when (tok.kind) {
                NativeCodeTokenKind.PLAIN -> colors.Text
                NativeCodeTokenKind.KEYWORD -> colors.CodeKeyword
                NativeCodeTokenKind.STRING -> colors.CodeString
                NativeCodeTokenKind.COMMENT -> colors.CodeComment
                NativeCodeTokenKind.NUMBER -> colors.CodeNumber
                NativeCodeTokenKind.TYPE_NAME -> colors.CodeType
            }
            withStyle(SpanStyle(color = color)) {
                append(tok.text)
            }
        }
    }
}

private fun isChatListBlock(block: NativeNoteMarkdownBlock): Boolean =
    block is NativeNoteMarkdownBlock.BulletItem ||
        block is NativeNoteMarkdownBlock.NumberedItem ||
        block is NativeNoteMarkdownBlock.ChecklistItem

private fun chatRichSegmentTopGapDp(
    segment: NativeRichBlockSegment,
    prev: NativeRichBlockSegment?,
): Int {
    if (prev == null) return 0
    return when (segment) {
        is NativeRichBlockSegment.MermaidDiagram,
        is NativeRichBlockSegment.MathBlock,
        -> 10
        is NativeRichBlockSegment.Markdown -> when (prev) {
            is NativeRichBlockSegment.Markdown -> chatMarkdownTopGapDp(segment.block, prev.block)
            else -> 10
        }
    }
}

private fun chatMarkdownTopGapDp(block: NativeNoteMarkdownBlock, prev: NativeNoteMarkdownBlock?): Int {
    if (prev == null) return 0
    return when (block) {
        is NativeNoteMarkdownBlock.Heading -> if (block.level <= 2) 14 else 11
        is NativeNoteMarkdownBlock.CodeBlock,
        is NativeNoteMarkdownBlock.Table,
        is NativeNoteMarkdownBlock.Callout,
        is NativeNoteMarkdownBlock.Blockquote,
        is NativeNoteMarkdownBlock.Divider,
        -> 8

        is NativeNoteMarkdownBlock.BulletItem,
        is NativeNoteMarkdownBlock.NumberedItem,
        is NativeNoteMarkdownBlock.ChecklistItem,
        -> if (isChatListBlock(prev)) 4 else 6

        is NativeNoteMarkdownBlock.Paragraph -> if (prev is NativeNoteMarkdownBlock.Heading) 4 else 8
    }
}

private fun plainMarkdownText(segments: List<NativeMarkdownInlineSegment>): String =
    segments.filterIsInstance<NativeMarkdownInlineSegment.Text>().joinToString("") { it.value }

@Composable
private fun ChatProseWithInlineImages(
    raw: String,
    baseColor: Color,
    baseFontSize: TextUnit,
    baseLineHeight: TextUnit,
    target: FastPathTargetSelection,
    baseUrlString: String,
    originGuard: OriginGuard?,
    cookieHeaderProvider: ((Origin) -> String?)?,
    isStreaming: Boolean,
    isLocked: Boolean,
    onOpenImagePreview: (ChatImagePreviewTarget) -> Unit,
    modifier: Modifier = Modifier,
) {
    val tokens = remember(raw) { NativeChatImageRefParser.splitMarkdownProseAndImages(raw) }
    if (tokens.size == 1 && tokens[0] is NativeMarkdownProseToken.Text) {
        RichMarkdownParagraph(
            raw = raw,
            style = MaterialTheme.typography.bodyMedium.copy(fontSize = baseFontSize, lineHeight = baseLineHeight),
            color = baseColor,
            isStreaming = isStreaming,
            isLocked = isLocked,
            appendInlineMarkdown = { text, colors -> appendInlineMarkdown(text, colors) },
            modifier = modifier,
        )
        return
    }

    Column(
        modifier = modifier,
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        tokens.forEach { token ->
            when (token) {
                is NativeMarkdownProseToken.Text -> {
                    if (token.text.isNotBlank()) {
                        RichMarkdownParagraph(
                            raw = token.text,
                            style = MaterialTheme.typography.bodyMedium.copy(
                                fontSize = baseFontSize,
                                lineHeight = baseLineHeight,
                            ),
                            color = baseColor,
                            isStreaming = isStreaming,
                            isLocked = isLocked,
                            appendInlineMarkdown = { text, colors -> appendInlineMarkdown(text, colors) },
                        )
                    }
                }

                is NativeMarkdownProseToken.Image -> {
                    val resolution = remember(token.alt, token.href, target, baseUrlString) {
                        NativeChatImageRefParser.resolveMarkdownImage(
                            alt = token.alt,
                            href = token.href,
                            target = target,
                            baseUrlString = baseUrlString,
                        )
                    }
                    when (resolution) {
                        is NativeMarkdownImageResolution.SameOriginServer -> ChatServerImageView(
                            resolution = resolution,
                            originGuard = originGuard,
                            cookieHeaderProvider = cookieHeaderProvider,
                            isLocked = isLocked,
                            onOpenPreview = onOpenImagePreview,
                        )

                        is NativeMarkdownImageResolution.RemoteLink -> ChatRemoteImageLinkPill(
                            resolution = resolution,
                        )

                        is NativeMarkdownImageResolution.Unavailable -> ChatUnavailableImagePill(
                            resolution = resolution,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun ChatMarkdownBlock(
    block: NativeNoteMarkdownBlock,
    baseColor: Color,
    baseFontSize: TextUnit,
    baseLineHeight: TextUnit,
    target: FastPathTargetSelection,
    baseUrlString: String,
    originGuard: OriginGuard?,
    cookieHeaderProvider: ((Origin) -> String?)?,
    isStreaming: Boolean,
    isLocked: Boolean,
    onCopyCode: (String) -> Unit,
    onOpenImagePreview: (ChatImagePreviewTarget) -> Unit,
) {
    when (block) {
        is NativeNoteMarkdownBlock.Heading -> {
            val size = when (block.level) {
                1 -> 19.sp
                2 -> 17.sp
                3 -> 15.5.sp
                else -> 14.5.sp
            }
            val weight = if (block.level <= 2) FontWeight.Bold else FontWeight.SemiBold
            RichMarkdownParagraph(
                raw = block.text,
                style = MaterialTheme.typography.titleMedium.copy(
                    fontSize = size,
                    fontWeight = weight,
                    lineHeight = (size.value + 6).sp,
                ),
                color = LocalPocketColors.current.Text,
                isStreaming = isStreaming,
                isLocked = isLocked,
                appendInlineMarkdown = { text, colors -> appendInlineMarkdown(text, colors) },
            )
        }

        is NativeNoteMarkdownBlock.Paragraph -> {
            val raw = remember(block.segments) { plainMarkdownText(block.segments) }
            ChatProseWithInlineImages(
                raw = raw,
                baseColor = baseColor,
                baseFontSize = baseFontSize,
                baseLineHeight = baseLineHeight,
                target = target,
                baseUrlString = baseUrlString,
                originGuard = originGuard,
                cookieHeaderProvider = cookieHeaderProvider,
                isStreaming = isStreaming,
                isLocked = isLocked,
                onOpenImagePreview = onOpenImagePreview,
            )
        }

        is NativeNoteMarkdownBlock.BulletItem -> {
            val raw = remember(block.segments) { plainMarkdownText(block.segments) }
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(start = (4 + block.indentLevel * 16).dp),
                verticalAlignment = Alignment.Top,
            ) {
                Text(
                    text = if (block.indentLevel == 0) "•" else "◦",
                    style = MaterialTheme.typography.bodyMedium.copy(
                        fontSize = baseFontSize,
                        fontWeight = FontWeight.SemiBold,
                        lineHeight = baseLineHeight,
                    ),
                    color = LocalPocketColors.current.TextDim,
                    modifier = Modifier.width(14.dp),
                )
                ChatProseWithInlineImages(
                    raw = raw,
                    baseColor = baseColor,
                    baseFontSize = baseFontSize,
                    baseLineHeight = baseLineHeight,
                    target = target,
                    baseUrlString = baseUrlString,
                    originGuard = originGuard,
                    cookieHeaderProvider = cookieHeaderProvider,
                    isStreaming = isStreaming,
                    isLocked = isLocked,
                    onOpenImagePreview = onOpenImagePreview,
                    modifier = Modifier.weight(1f),
                )
            }
        }

        is NativeNoteMarkdownBlock.NumberedItem -> {
            val raw = remember(block.segments) { plainMarkdownText(block.segments) }
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(start = (2 + block.indentLevel * 16).dp),
                verticalAlignment = Alignment.Top,
            ) {
                Text(
                    text = "${block.number}.",
                    style = MaterialTheme.typography.bodyMedium.copy(
                        fontSize = baseFontSize,
                        fontWeight = FontWeight.Medium,
                        lineHeight = baseLineHeight,
                    ),
                    color = LocalPocketColors.current.TextDim,
                    textAlign = TextAlign.End,
                    modifier = Modifier
                        .widthIn(min = 20.dp)
                        .padding(end = 6.dp),
                )
                ChatProseWithInlineImages(
                    raw = raw,
                    baseColor = baseColor,
                    baseFontSize = baseFontSize,
                    baseLineHeight = baseLineHeight,
                    target = target,
                    baseUrlString = baseUrlString,
                    originGuard = originGuard,
                    cookieHeaderProvider = cookieHeaderProvider,
                    isStreaming = isStreaming,
                    isLocked = isLocked,
                    onOpenImagePreview = onOpenImagePreview,
                    modifier = Modifier.weight(1f),
                )
            }
        }

        is NativeNoteMarkdownBlock.ChecklistItem -> {
            val raw = remember(block.segments) { plainMarkdownText(block.segments) }
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(start = (2 + block.indentLevel * 16).dp),
                verticalAlignment = Alignment.Top,
                horizontalArrangement = Arrangement.spacedBy(7.dp),
            ) {
                Icon(
                    imageVector = if (block.checked) Icons.Rounded.CheckBox else Icons.Rounded.CheckBoxOutlineBlank,
                    contentDescription = null,
                    tint = if (block.checked) LocalPocketColors.current.Ok else LocalPocketColors.current.TextDim,
                    modifier = Modifier
                        .padding(top = 2.dp)
                        .size(16.dp),
                )
                RichMarkdownParagraph(
                    raw = raw,
                    style = MaterialTheme.typography.bodyMedium.copy(
                        fontSize = baseFontSize,
                        lineHeight = baseLineHeight,
                        textDecoration = if (block.checked) TextDecoration.LineThrough else TextDecoration.None,
                    ),
                    color = if (block.checked) LocalPocketColors.current.TextDim else baseColor,
                    isStreaming = isStreaming,
                    isLocked = isLocked,
                    appendInlineMarkdown = { text, colors -> appendInlineMarkdown(text, colors) },
                    modifier = Modifier.weight(1f),
                )
            }
        }

        is NativeNoteMarkdownBlock.Blockquote -> {
            val raw = remember(block.segments) { plainMarkdownText(block.segments) }
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(IntrinsicSize.Min)
                    .padding(vertical = 2.dp),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Box(
                    modifier = Modifier
                        .width(3.dp)
                        .fillMaxHeight()
                        .background(LocalPocketColors.current.BorderStrong, RoundedCornerShape(2.dp)),
                )
                RichMarkdownParagraph(
                    raw = raw,
                    style = MaterialTheme.typography.bodyMedium.copy(
                        fontSize = baseFontSize,
                        lineHeight = baseLineHeight,
                        fontStyle = FontStyle.Italic,
                    ),
                    color = LocalPocketColors.current.TextDim,
                    isStreaming = isStreaming,
                    isLocked = isLocked,
                    appendInlineMarkdown = { text, colors -> appendInlineMarkdown(text, colors) },
                    modifier = Modifier.weight(1f),
                )
            }
        }

        is NativeNoteMarkdownBlock.Callout -> {
            val label = block.title.trim().ifEmpty { block.kind.replaceFirstChar { it.uppercaseChar() } }
            val body = remember(block.bodyLines) { block.bodyLines.joinToString("\n").trim() }
            Surface(
                shape = RoundedCornerShape(10.dp),
                color = LocalPocketColors.current.Elevated,
                border = BorderStroke(1.dp, LocalPocketColors.current.Border),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Column(
                    modifier = Modifier.padding(horizontal = 12.dp, vertical = 9.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Text(
                        text = label,
                        style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.SemiBold),
                        color = LocalPocketColors.current.Accent,
                    )
                    if (body.isNotEmpty()) {
                        RichMarkdownParagraph(
                            raw = body,
                            style = MaterialTheme.typography.bodySmall.copy(fontSize = 13.5.sp, lineHeight = 20.sp),
                            color = baseColor,
                            isStreaming = isStreaming,
                            isLocked = isLocked,
                            appendInlineMarkdown = { text, colors -> appendInlineMarkdown(text, colors) },
                        )
                    }
                }
            }
        }

        is NativeNoteMarkdownBlock.Table -> {
            ChatMarkdownTable(
                block = block,
                isStreaming = isStreaming,
                isLocked = isLocked,
            )
        }

        is NativeNoteMarkdownBlock.Divider -> {
            HorizontalDivider(color = LocalPocketColors.current.Border, modifier = Modifier.padding(vertical = 4.dp))
        }

        is NativeNoteMarkdownBlock.CodeBlock -> {
            AdaptiveSingleFillCodeCard(
                language = block.language,
                code = block.code,
                onCopy = { onCopyCode(block.code) },
            )
        }
    }
}

@Composable
private fun ChatMarkdownTable(
    block: NativeNoteMarkdownBlock.Table,
    isStreaming: Boolean,
    isLocked: Boolean,
) {
    val colCount = maxOf(block.headers.size, block.alignments.size)
    val widths = remember(block) {
        (0 until colCount).map { col ->
            var maxLen = if (col < block.headers.size) plainMarkdownText(block.headers[col]).length else 0
            for (row in block.rows) {
                if (col < row.size) maxLen = maxOf(maxLen, plainMarkdownText(row[col]).length)
            }
            (maxLen * 7.6f + 24f).coerceIn(88f, 220f).dp
        }
    }
    fun textAlign(col: Int): TextAlign = when (block.alignments.getOrNull(col)) {
        NativeMarkdownTableAlignment.CENTER -> TextAlign.Center
        NativeMarkdownTableAlignment.TRAILING -> TextAlign.End
        else -> TextAlign.Start
    }
    Box(
        modifier = Modifier
            .fillMaxWidth()
            .horizontalScroll(rememberScrollState()),
    ) {
        Surface(
            shape = RoundedCornerShape(10.dp),
            color = LocalPocketColors.current.Background,
            border = BorderStroke(1.dp, LocalPocketColors.current.Border),
        ) {
            Column {
                Row(modifier = Modifier.background(LocalPocketColors.current.Elevated)) {
                    for (col in 0 until colCount) {
                        val cell = if (col < block.headers.size) plainMarkdownText(block.headers[col]) else ""
                        RichMarkdownParagraph(
                            raw = cell,
                            style = MaterialTheme.typography.labelMedium.copy(
                                fontWeight = FontWeight.SemiBold,
                                lineHeight = 18.sp,
                            ),
                            color = LocalPocketColors.current.Text,
                            isStreaming = isStreaming,
                            isLocked = isLocked,
                            appendInlineMarkdown = { text, colors -> appendInlineMarkdown(text, colors) },
                            textAlign = textAlign(col),
                            selectable = false,
                            modifier = Modifier
                                .width(widths[col])
                                .padding(horizontal = 9.dp, vertical = 7.dp),
                        )
                    }
                }
                HorizontalDivider(color = LocalPocketColors.current.Border)
                block.rows.forEachIndexed { rIdx, row ->
                    val rowBg = if (rIdx % 2 == 0) LocalPocketColors.current.Background else LocalPocketColors.current.Elevated.copy(alpha = 0.45f)
                    Row(modifier = Modifier.background(rowBg)) {
                        for (col in 0 until colCount) {
                            val cell = if (col < row.size) plainMarkdownText(row[col]) else ""
                            RichMarkdownParagraph(
                                raw = cell,
                                style = MaterialTheme.typography.bodySmall.copy(fontSize = 13.sp, lineHeight = 18.sp),
                                color = LocalPocketColors.current.Text,
                                isStreaming = isStreaming,
                                isLocked = isLocked,
                                appendInlineMarkdown = { text, colors -> appendInlineMarkdown(text, colors) },
                                textAlign = textAlign(col),
                                selectable = false,
                                modifier = Modifier
                                    .width(widths[col])
                                    .padding(horizontal = 9.dp, vertical = 7.dp),
                            )
                        }
                    }
                    if (rIdx + 1 < block.rows.size) HorizontalDivider(color = LocalPocketColors.current.Border)
                }
            }
        }
    }
}

private fun AnnotatedString.Builder.appendInlineMarkdown(text: String, colors: PocketColorPalette) {
    var i = 0
    while (i < text.length) {
        if (text[i] == '`') {
            val end = text.indexOf('`', i + 1)
            if (end > i + 1) {
                withStyle(
                    SpanStyle(
                        fontFamily = FontFamily.Monospace,
                        fontSize = 12.5.sp,
                        background = colors.Elevated,
                        color = colors.Text,
                    ),
                ) {
                    append("\u00A0${text.substring(i + 1, end)}\u00A0")
                }
                i = end + 1
                continue
            }
        }
        if (text[i] == '[') {
            val closeBracket = text.indexOf(']', i + 1)
            if (closeBracket > i + 1 && closeBracket + 1 < text.length && text[closeBracket + 1] == '(') {
                val closeParen = text.indexOf(')', closeBracket + 2)
                if (closeParen > closeBracket + 2) {
                    val label = text.substring(i + 1, closeBracket)
                    val url = text.substring(closeBracket + 2, closeParen).trim()
                    val linkStyle = SpanStyle(color = colors.Accent, textDecoration = TextDecoration.Underline)
                    if (url.startsWith("https://", ignoreCase = true) || url.startsWith("http://", ignoreCase = true)) {
                        val start = length
                        appendInlineMarkdown(label, colors)
                        addLink(LinkAnnotation.Url(url = url, styles = TextLinkStyles(style = linkStyle)), start, length)
                    } else {
                        withStyle(SpanStyle(color = colors.Accent)) {
                            appendInlineMarkdown(label, colors)
                        }
                    }
                    i = closeParen + 1
                    continue
                }
            }
        }
        if (text.startsWith("**", i)) {
            val end = text.indexOf("**", i + 2)
            if (end > i + 2) {
                withStyle(SpanStyle(fontWeight = FontWeight.SemiBold)) {
                    appendInlineMarkdown(text.substring(i + 2, end), colors)
                }
                i = end + 2
                continue
            }
        }
        if (text.startsWith("~~", i)) {
            val end = text.indexOf("~~", i + 2)
            if (end > i + 2) {
                withStyle(SpanStyle(textDecoration = TextDecoration.LineThrough)) {
                    appendInlineMarkdown(text.substring(i + 2, end), colors)
                }
                i = end + 2
                continue
            }
        }
        if (text[i] == '*' && i + 1 < text.length && text[i + 1] != '*') {
            val end = text.indexOf('*', i + 1)
            if (end > i + 1) {
                withStyle(SpanStyle(fontStyle = FontStyle.Italic)) {
                    appendInlineMarkdown(text.substring(i + 1, end), colors)
                }
                i = end + 1
                continue
            }
        }
        append(text[i])
        i += 1
    }
}
