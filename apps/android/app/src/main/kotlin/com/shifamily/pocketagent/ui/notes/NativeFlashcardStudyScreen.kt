package com.shifamily.pocketagent.ui.notes

import androidx.activity.compose.BackHandler
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Bolt
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.CheckCircle
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.CloudDone
import androidx.compose.material.icons.rounded.CloudOff
import androidx.compose.material.icons.rounded.EditNote
import androidx.compose.material.icons.rounded.ErrorOutline
import androidx.compose.material.icons.rounded.Flip
import androidx.compose.material.icons.rounded.Info
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.Replay
import androidx.compose.material.icons.rounded.School
import androidx.compose.material.icons.rounded.Style
import androidx.compose.material.icons.rounded.Sync
import androidx.compose.material.icons.rounded.WarningAmber
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.shifamily.pocketagent.core.FlashcardStudyRequest
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.NativeStudyDeckStore
import com.shifamily.pocketagent.core.OfflineCachedNote
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.core.StudyCardRating
import com.shifamily.pocketagent.core.StudyCardScheduler
import com.shifamily.pocketagent.core.StudyDeckConflictState
import com.shifamily.pocketagent.core.StudyFlashcard
import com.shifamily.pocketagent.ui.screens.rememberReducedMotionEnabled
import com.shifamily.pocketagent.ui.theme.PocketColors
import kotlinx.coroutines.launch
import kotlin.math.abs

private sealed class FlashcardExitAction {
    data object Close : FlashcardExitAction()
    data class OpenFullEditor(val hashRoute: String) : FlashcardExitAction()
}

/**
 * 120 Hz swipeable Anki-style Knowledge Studio Flashcard Study Mode (`PA-409`, mirroring iOS PA-396).
 *
 * - Loads due Knowledge Studio lessons (`GET [/h/<hostId>]/api/notes/vaults/:id/learning/status`)
 *   with seamless fallback to PA-379's opt-in `OfflineNotesCache`.
 * - Smooth 3D Y-axis card flip, swipe-right (**Good**) / swipe-left (**Again**) drag gestures,
 *   haptic feedback, animated progress bar, and explicit **Again / Hard / Good / Easy** buttons.
 * - Immediately dismisses when [isLocked] is `true`, and never silently overwrites `409` conflicts.
 */
@Composable
fun NativeFlashcardStudyScreen(
    studyStore: NativeStudyDeckStore,
    request: FlashcardStudyRequest,
    profile: ServerProfile,
    isOnline: Boolean,
    isLocked: Boolean,
    onOpenFullEditor: (hashRoute: String) -> Unit,
    onHaptic: (NativeHapticStyle) -> Unit = {},
    onDismiss: () -> Unit,
    modifier: Modifier = Modifier,
) {
    if (isLocked) {
        LaunchedEffect(Unit) { onDismiss() }
        return
    }

    val uiState by studyStore.state.collectAsState()
    val scope = rememberCoroutineScope()
    val reducedMotion = rememberReducedMotionEnabled()
    var pendingExitAction by remember { mutableStateOf<FlashcardExitAction?>(null) }

    LaunchedEffect(uiState.isAuthenticated) {
        if (!uiState.isAuthenticated) {
            pendingExitAction = null
            onDismiss()
        }
    }

    LaunchedEffect(profile.id, request.vaultId, request.hostId, request.focusPath, isLocked) {
        if (!isLocked) {
            studyStore.loadDeck(
                profile = profile,
                vaultId = request.vaultId,
                vaultName = request.vaultName,
                hostId = request.hostId,
                focusPath = request.focusPath,
                isOnline = isOnline,
            )
        }
    }

    fun executeExit(action: FlashcardExitAction) {
        pendingExitAction = null
        when (action) {
            FlashcardExitAction.Close -> {
                studyStore.clearAll()
                onDismiss()
            }
            is FlashcardExitAction.OpenFullEditor -> {
                studyStore.clearAll()
                onOpenFullEditor(action.hashRoute)
                onDismiss()
            }
        }
    }

    fun requestExit(action: FlashcardExitAction) {
        if (uiState.hasUnsyncedMemoryUpdates) {
            pendingExitAction = action
        } else {
            executeExit(action)
        }
    }

    fun requestClose() = requestExit(FlashcardExitAction.Close)

    BackHandler { requestClose() }

    val progress by animateFloatAsState(
        targetValue = uiState.progressFraction,
        animationSpec = if (reducedMotion) tween(0) else spring(stiffness = Spring.StiffnessMediumLow),
        label = "flashcardProgress",
    )

    val hasPendingRetry = uiState.hasUnsyncedMemoryUpdates ||
        (studyStore.isOfflineCacheEnabled && uiState.queuedOfflineCount > 0)

    Surface(
        color = PocketColors.Elevated,
        modifier = modifier
            .fillMaxSize()
            .statusBarsPadding()
            .navigationBarsPadding()
            .testTag("flashcards.container"),
    ) {
        Column(modifier = Modifier.fillMaxSize()) {
            // ---- Top Bar ----
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(52.dp)
                    .background(PocketColors.Background)
                    .padding(horizontal = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                IconButton(
                    onClick = ::requestClose,
                    modifier = Modifier.testTag("flashcards.closeButton"),
                ) {
                    Icon(Icons.Rounded.Close, contentDescription = "Close", tint = PocketColors.Text)
                }
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = request.vaultName.ifBlank { "Flashcard Study" },
                        style = MaterialTheme.typography.titleSmall,
                        fontWeight = FontWeight.SemiBold,
                        color = PocketColors.Text,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    if (uiState.cards.isNotEmpty()) {
                        val shown = minOf(uiState.currentIndex + 1, uiState.cards.size)
                        val label = if (uiState.isDeckComplete) {
                            "Complete · ${uiState.reviewedCount} reviewed"
                        } else {
                            "Card $shown of ${uiState.cards.size}"
                        }
                        Text(
                            text = label,
                            style = MaterialTheme.typography.labelSmall,
                            color = PocketColors.TextDim,
                        )
                    }
                }
                val activeCard = uiState.currentCard
                if (activeCard != null) {
                    IconButton(
                        onClick = {
                            onHaptic(NativeHapticStyle.LIGHT)
                            requestExit(FlashcardExitAction.OpenFullEditor(activeCard.fullWebHashRoute))
                        },
                        modifier = Modifier.testTag("flashcards.openFullEditorButton"),
                    ) {
                        Icon(Icons.Rounded.EditNote, contentDescription = "Open Full Editor", tint = PocketColors.Accent)
                    }
                }
                TextButton(
                    onClick = ::requestClose,
                    modifier = Modifier.testTag("flashcards.doneButton"),
                ) {
                    Text("Done", color = PocketColors.Accent, fontWeight = FontWeight.SemiBold)
                }
            }

            LinearProgressIndicator(
                progress = { progress },
                color = PocketColors.Accent,
                trackColor = PocketColors.Border,
                modifier = Modifier.fillMaxWidth().height(3.dp),
            )

            // ---- Notices & Banners ----
            if (uiState.unsyncedMemoryDiscardCountOnLastLock > 0) {
                val n = uiState.unsyncedMemoryDiscardCountOnLastLock
                NotesStatusBanner(
                    icon = Icons.Rounded.WarningAmber,
                    tint = PocketColors.Warn,
                    background = PocketColors.Warn.copy(alpha = 0.12f),
                    text = "$n unsynced in-memory rating${if (n == 1) "" else "s"} cleared when App Lock engaged (Offline Cache is OFF).",
                    onDismiss = { studyStore.acknowledgeUnsyncedMemoryDiscardNotice() },
                )
            }

            uiState.pendingConflict?.let { conflict ->
                StudyConflictBanner(
                    conflict = conflict,
                    isBusy = uiState.isSubmittingRating,
                    onApplyMine = {
                        onHaptic(NativeHapticStyle.LIGHT)
                        scope.launch { studyStore.resolveConflictApplyMine(profile) }
                    },
                    onKeepServer = {
                        onHaptic(NativeHapticStyle.LIGHT)
                        scope.launch { studyStore.resolveConflictKeepServer(profile) }
                    },
                )
            }

            if (uiState.errorMessage != null) {
                NotesStatusBanner(
                    icon = Icons.Rounded.ErrorOutline,
                    tint = PocketColors.Danger,
                    background = PocketColors.Danger.copy(alpha = 0.10f),
                    text = uiState.errorMessage!!,
                )
            } else if (uiState.statusBanner != null) {
                NotesStatusBanner(
                    icon = if (uiState.isOfflineMode) Icons.Rounded.CloudOff else Icons.Rounded.Info,
                    tint = if (uiState.isOfflineMode) PocketColors.Warn else PocketColors.Accent,
                    background = if (uiState.isOfflineMode) {
                        PocketColors.Warn.copy(alpha = 0.10f)
                    } else {
                        PocketColors.Accent.copy(alpha = 0.08f)
                    },
                    text = uiState.statusBanner!!,
                    actionLabel = if (hasPendingRetry && !uiState.isFlushingPendingUpdates) "Retry Sync" else null,
                    onAction = if (hasPendingRetry) {
                        {
                            onHaptic(NativeHapticStyle.LIGHT)
                            scope.launch { studyStore.flushPendingUpdates(profile) }
                        }
                    } else {
                        null
                    },
                )
            }

            // ---- Main Content ----
            Box(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp, vertical = 14.dp),
                contentAlignment = Alignment.Center,
            ) {
                when {
                    uiState.isLoading -> {
                        Column(
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            CircularProgressIndicator(color = PocketColors.Accent)
                            Text("Loading flashcards…", style = MaterialTheme.typography.bodySmall, color = PocketColors.TextDim)
                        }
                    }

                    uiState.cards.isEmpty() -> {
                        EmptyDeckView(
                            isOffline = uiState.isOfflineMode,
                            onDone = ::requestClose,
                        )
                    }

                    uiState.isDeckComplete -> {
                        SessionCompleteView(
                            reviewedCount = uiState.reviewedCount,
                            ratingCounts = uiState.ratingCounts,
                            syncedOnlineCount = uiState.syncedOnlineCount,
                            queuedOfflineCount = uiState.queuedOfflineCount + uiState.unsyncedMemoryCount,
                            hasPendingRetry = hasPendingRetry,
                            isFlushing = uiState.isFlushingPendingUpdates,
                            onRetrySync = { scope.launch { studyStore.flushPendingUpdates(profile) } },
                            onRestart = {
                                onHaptic(NativeHapticStyle.LIGHT)
                                studyStore.restartSession()
                            },
                            onDone = ::requestClose,
                        )
                    }

                    else -> {
                        val currentCard = uiState.currentCard!!
                        val canFlip = uiState.pendingConflict == null && !uiState.isSubmittingRating
                        val canRate = canFlip && currentCard.canRate && !currentCard.isLoadingContent
                        FlashcardStack(
                            currentCard = currentCard,
                            nextCard = uiState.nextCard,
                            cardKey = "${uiState.currentIndex}:${currentCard.id}",
                            isFlipped = uiState.isCardFlipped,
                            canFlip = canFlip,
                            canSwipeRate = canRate,
                            reducedMotion = reducedMotion,
                            onFlip = {
                                if (canFlip) {
                                    onHaptic(NativeHapticStyle.SELECTION)
                                    studyStore.flipCurrentCard()
                                }
                            },
                            onSwipeRate = { rating ->
                                if (!canRate) return@FlashcardStack
                                onHaptic(if (rating == StudyCardRating.AGAIN) NativeHapticStyle.WARNING else NativeHapticStyle.SUCCESS)
                                scope.launch {
                                    studyStore.rateCurrentCard(rating = rating, profile = profile, isOnline = isOnline)
                                }
                            },
                            onRetryLoad = {
                                onHaptic(NativeHapticStyle.LIGHT)
                                scope.launch { studyStore.retryCurrentCardLoad(profile) }
                            },
                            onHaptic = onHaptic,
                        )
                    }
                }
            }

            // ---- Bottom Rating Controls ----
            val activeCard = uiState.currentCard
            if (activeCard != null && !uiState.isLoading && !uiState.isDeckComplete) {
                val canFlip = uiState.pendingConflict == null && !uiState.isSubmittingRating
                val canRate = canFlip && activeCard.canRate && !activeCard.isLoadingContent
                Surface(
                    color = PocketColors.Background,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Column {
                        HorizontalDivider(color = PocketColors.Border)
                        if (!activeCard.canRate) {
                            if (activeCard.isLoadingContent) {
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .background(PocketColors.Elevated)
                                        .padding(horizontal = 16.dp, vertical = 8.dp)
                                        .testTag("flashcards.loadingVersionBanner"),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
                                ) {
                                    CircularProgressIndicator(
                                        modifier = Modifier.size(14.dp),
                                        strokeWidth = 2.dp,
                                        color = PocketColors.Accent,
                                    )
                                    Text(
                                        text = "Loading note version before rating…",
                                        style = MaterialTheme.typography.labelSmall,
                                        color = PocketColors.TextDim,
                                    )
                                }
                            } else {
                                NotesStatusBanner(
                                    icon = Icons.Rounded.WarningAmber,
                                    tint = PocketColors.Warn,
                                    background = PocketColors.Warn.copy(alpha = 0.12f),
                                    text = activeCard.contentLoadError
                                        ?: "Note version unavailable — retry loading before rating.",
                                    actionLabel = "Retry",
                                    onAction = {
                                        onHaptic(NativeHapticStyle.LIGHT)
                                        scope.launch { studyStore.retryCurrentCardLoad(profile) }
                                    },
                                    tag = "flashcards.retryLoadBanner",
                                )
                            }
                        }
                        if (!uiState.isCardFlipped) {
                            Box(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 16.dp, vertical = 12.dp),
                                contentAlignment = Alignment.Center,
                            ) {
                                Button(
                                    onClick = {
                                        onHaptic(NativeHapticStyle.SELECTION)
                                        studyStore.flipCurrentCard()
                                    },
                                    enabled = canFlip,
                                    shape = RoundedCornerShape(14.dp),
                                    colors = ButtonDefaults.buttonColors(containerColor = PocketColors.Accent),
                                    modifier = Modifier
                                        .widthIn(max = 520.dp)
                                        .fillMaxWidth()
                                        .height(50.dp)
                                        .testTag("flashcards.showAnswerButton"),
                                ) {
                                    Icon(Icons.Rounded.Flip, contentDescription = null, modifier = Modifier.size(18.dp))
                                    Spacer(Modifier.width(8.dp))
                                    Text("Show Answer", fontWeight = FontWeight.SemiBold, color = Color.White)
                                }
                            }
                        } else {
                            Box(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 12.dp, vertical = 12.dp),
                                contentAlignment = Alignment.Center,
                            ) {
                                Row(
                                    modifier = Modifier
                                        .widthIn(max = 620.dp)
                                        .fillMaxWidth(),
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    for (rating in StudyCardRating.entries) {
                                        RatingActionButton(
                                            rating = rating,
                                            intervalLabel = StudyCardScheduler.previewIntervalLabel(
                                                activeCard.clampedMastery,
                                                rating,
                                            ),
                                            enabled = canRate,
                                            onClick = {
                                                val haptic = when (rating) {
                                                    StudyCardRating.AGAIN -> NativeHapticStyle.WARNING
                                                    StudyCardRating.HARD -> NativeHapticStyle.LIGHT
                                                    StudyCardRating.GOOD -> NativeHapticStyle.SUCCESS
                                                    StudyCardRating.EASY -> NativeHapticStyle.MEDIUM
                                                }
                                                onHaptic(haptic)
                                                scope.launch {
                                                    studyStore.rateCurrentCard(
                                                        rating = rating,
                                                        profile = profile,
                                                        isOnline = isOnline,
                                                    )
                                                }
                                            },
                                            modifier = Modifier.weight(1f),
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    val exitAction = pendingExitAction
    if (exitAction != null) {
        val count = uiState.unsyncedMemoryCount
        val discardLabel = if (exitAction is FlashcardExitAction.OpenFullEditor) {
            "Discard & Open Editor"
        } else {
            "Discard & Close"
        }
        AlertDialog(
            onDismissRequest = { pendingExitAction = null },
            title = { Text("Unsynced Ratings in Memory") },
            text = {
                Text(
                    "$count rating${if (count == 1) "" else "s"} could not sync yet and are kept in memory only because \"Cache Recent Notes Offline\" is OFF. Leaving now will discard them.",
                )
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        pendingExitAction = null
                        scope.launch {
                            val report = studyStore.flushPendingUpdates(profile)
                            if (report.remainingMemoryUnsynced == 0 && report.conflicts == 0) {
                                executeExit(exitAction)
                            }
                        }
                    },
                ) {
                    Text("Retry Sync", color = PocketColors.Accent, fontWeight = FontWeight.SemiBold)
                }
            },
            dismissButton = {
                TextButton(
                    onClick = { executeExit(exitAction) },
                ) {
                    Text(discardLabel, color = PocketColors.Danger)
                }
            },
        )
    }
}

@Composable
private fun FlashcardStack(
    currentCard: StudyFlashcard,
    nextCard: StudyFlashcard?,
    cardKey: String,
    isFlipped: Boolean,
    canFlip: Boolean,
    canSwipeRate: Boolean,
    reducedMotion: Boolean,
    onFlip: () -> Unit,
    onSwipeRate: (StudyCardRating) -> Unit,
    onRetryLoad: () -> Unit,
    onHaptic: (NativeHapticStyle) -> Unit,
) {
    val scope = rememberCoroutineScope()
    val density = LocalDensity.current
    val swipeThresholdPx = with(density) { 130.dp.toPx() }
    val flingTargetPx = with(density) { 520.dp.toPx() }

    val offsetX = remember(cardKey) { Animatable(0f) }
    val flipAngle by animateFloatAsState(
        targetValue = if (isFlipped) 180f else 0f,
        animationSpec = if (reducedMotion) {
            tween(0)
        } else {
            spring(dampingRatio = Spring.DampingRatioNoBouncy, stiffness = Spring.StiffnessMediumLow)
        },
        label = "flashcardFlip",
    )
    val dragProgress = (abs(offsetX.value) / swipeThresholdPx).coerceIn(0f, 1f)

    Box(
        modifier = Modifier
            .widthIn(max = 620.dp)
            .fillMaxSize(),
        contentAlignment = Alignment.Center,
    ) {
        // Underlying preview card
        if (nextCard != null) {
            val scale = 0.94f + 0.06f * dragProgress
            val shiftY = with(density) { (14.dp * (1f - dragProgress)).toPx() }
            Surface(
                shape = RoundedCornerShape(22.dp),
                color = PocketColors.Background,
                border = BorderStroke(1.dp, PocketColors.Border),
                shadowElevation = 2.dp,
                modifier = Modifier
                    .fillMaxSize()
                    .graphicsLayer {
                        scaleX = scale
                        scaleY = scale
                        translationY = shiftY
                    }
                    .alpha(0.75f + 0.25f * dragProgress),
            ) {
                Box(modifier = Modifier.fillMaxSize().padding(24.dp), contentAlignment = Alignment.Center) {
                    Text(
                        text = nextCard.title,
                        style = MaterialTheme.typography.titleMedium,
                        color = PocketColors.TextDim,
                        textAlign = TextAlign.Center,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }

        // Active top card
        Surface(
            shape = RoundedCornerShape(22.dp),
            color = PocketColors.Background,
            border = BorderStroke(1.dp, PocketColors.BorderStrong),
            shadowElevation = 8.dp,
            modifier = Modifier
                .fillMaxSize()
                .graphicsLayer {
                    translationX = offsetX.value
                    rotationZ = if (reducedMotion) 0f else (offsetX.value / 28f).coerceIn(-16f, 16f)
                    rotationY = flipAngle
                    cameraDistance = 14f * density.density
                }
                .pointerInput(cardKey, canSwipeRate) {
                    if (!canSwipeRate) return@pointerInput
                    detectHorizontalDragGestures(
                        onDragEnd = {
                            val currentX = offsetX.value
                            when {
                                currentX >= swipeThresholdPx -> {
                                    scope.launch {
                                        if (!reducedMotion) {
                                            offsetX.animateTo(flingTargetPx, tween(160))
                                        }
                                        onSwipeRate(StudyCardRating.GOOD)
                                    }
                                }
                                currentX <= -swipeThresholdPx -> {
                                    scope.launch {
                                        if (!reducedMotion) {
                                            offsetX.animateTo(-flingTargetPx, tween(160))
                                        }
                                        onSwipeRate(StudyCardRating.AGAIN)
                                    }
                                }
                                else -> {
                                    scope.launch {
                                        offsetX.animateTo(0f, spring(stiffness = Spring.StiffnessMedium))
                                    }
                                }
                            }
                        },
                        onDragCancel = {
                            scope.launch { offsetX.animateTo(0f, spring()) }
                        },
                        onHorizontalDrag = { change, dragAmount ->
                            change.consume()
                            scope.launch {
                                offsetX.snapTo(offsetX.value + dragAmount)
                            }
                        },
                    )
                }
                .clickable(enabled = canFlip, onClick = onFlip)
                .testTag("flashcards.activeCard"),
        ) {
            Box(modifier = Modifier.fillMaxSize()) {
                if (flipAngle <= 90f) {
                    CardFrontFace(card = currentCard)
                } else {
                    Box(
                        modifier = Modifier
                            .fillMaxSize()
                            .graphicsLayer { rotationY = 180f },
                    ) {
                        CardBackFace(card = currentCard, onRetryLoad = onRetryLoad, onHaptic = onHaptic)
                    }
                }

                // Swipe direction indicator badge
                if (dragProgress > 0.15f) {
                    val isRight = offsetX.value > 0f
                    val badgeColor = if (isRight) PocketColors.Ok else PocketColors.Danger
                    val label = if (isRight) "GOOD" else "AGAIN"
                    Surface(
                        shape = RoundedCornerShape(8.dp),
                        color = badgeColor.copy(alpha = 0.14f),
                        border = BorderStroke(2.dp, badgeColor),
                        modifier = Modifier
                            .align(if (isRight) Alignment.TopStart else Alignment.TopEnd)
                            .padding(20.dp)
                            .alpha(dragProgress),
                    ) {
                        Text(
                            text = label,
                            style = MaterialTheme.typography.titleSmall,
                            fontWeight = FontWeight.ExtraBold,
                            color = badgeColor,
                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 4.dp),
                        )
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun CardFrontFace(card: StudyFlashcard) {
    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(22.dp)
            .testTag("flashcards.cardFront"),
        verticalArrangement = Arrangement.SpaceBetween,
    ) {
        FlowRow(
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            ReaderMetaPill(text = card.displayTrackTitle, color = PocketColors.Accent, icon = Icons.Rounded.School)
            ReaderMetaPill(
                text = card.dueBadgeLabel,
                color = if (card.safeOverdueDays > 0) PocketColors.Warn else PocketColors.Accent,
            )
            ReaderMetaPill(
                text = "L${card.clampedMastery} ${OfflineCachedNote.masteryDisplayName(card.clampedMastery)}",
                color = if (card.clampedMastery >= 3) PocketColors.Ok else PocketColors.TextDim,
            )
        }

        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(vertical = 24.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            Text(
                text = card.title,
                style = MaterialTheme.typography.headlineSmall,
                fontWeight = FontWeight.Bold,
                color = PocketColors.Text,
                textAlign = TextAlign.Center,
            )

            if (card.promptCues.isNotEmpty()) {
                Surface(
                    shape = RoundedCornerShape(14.dp),
                    color = PocketColors.Elevated,
                    border = BorderStroke(1.dp, PocketColors.Border),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Column(
                        modifier = Modifier.padding(14.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Text(
                            text = "RECALL CUES",
                            style = MaterialTheme.typography.labelSmall,
                            fontWeight = FontWeight.Bold,
                            color = PocketColors.TextDim,
                            letterSpacing = 0.8.sp,
                        )
                        for (cue in card.promptCues) {
                            Text(
                                text = "• $cue",
                                style = MaterialTheme.typography.bodySmall,
                                color = PocketColors.Text,
                            )
                        }
                    }
                }
            }
        }

        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.Center,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Icon(Icons.Rounded.Flip, contentDescription = null, tint = PocketColors.TextDim, modifier = Modifier.size(14.dp))
            Spacer(Modifier.width(6.dp))
            Text(
                text = when {
                    card.canRate -> "Tap to flip · Swipe left Again / right Good"
                    card.isLoadingContent -> "Tap to flip · Loading note version…"
                    else -> "Tap to flip · Retry loading version to rate"
                },
                style = MaterialTheme.typography.labelSmall,
                color = PocketColors.TextDim,
            )
        }
    }
}

@Composable
private fun CardBackFace(
    card: StudyFlashcard,
    onRetryLoad: () -> Unit,
    onHaptic: (NativeHapticStyle) -> Unit,
) {
    Column(
        modifier = Modifier
            .fillMaxSize()
            .padding(20.dp)
            .testTag("flashcards.cardBack"),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text(
                text = "ANSWER",
                style = MaterialTheme.typography.labelSmall,
                fontWeight = FontWeight.Bold,
                color = PocketColors.Accent,
                letterSpacing = 0.8.sp,
            )
            Text(
                text = card.title,
                style = MaterialTheme.typography.labelSmall,
                color = PocketColors.TextDim,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f).padding(start = 10.dp),
                textAlign = TextAlign.End,
            )
        }
        HorizontalDivider(color = PocketColors.Border)

        val answer = card.answerMarkdown
        val loadError = card.contentLoadError
        when {
            (card.isLoadingContent || (!card.isContentLoaded && loadError == null)) && answer == null -> {
                Box(modifier = Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.Center) {
                    CircularProgressIndicator(modifier = Modifier.size(24.dp), color = PocketColors.Accent)
                }
            }
            loadError != null && answer == null -> {
                Column(
                    modifier = Modifier.weight(1f).fillMaxWidth().padding(16.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(10.dp, Alignment.CenterVertically),
                ) {
                    Icon(Icons.Rounded.WarningAmber, contentDescription = null, tint = PocketColors.Warn, modifier = Modifier.size(28.dp))
                    Text(
                        text = loadError,
                        style = MaterialTheme.typography.bodySmall,
                        color = PocketColors.TextDim,
                        textAlign = TextAlign.Center,
                    )
                    OutlinedButton(
                        onClick = onRetryLoad,
                        shape = RoundedCornerShape(10.dp),
                        modifier = Modifier.testTag("flashcards.retryLoadButton"),
                    ) {
                        Icon(Icons.Rounded.Refresh, contentDescription = null, tint = PocketColors.Accent, modifier = Modifier.size(16.dp))
                        Spacer(Modifier.width(6.dp))
                        Text("Retry Load", color = PocketColors.Accent)
                    }
                }
            }
            answer.isNullOrBlank() -> {
                Box(modifier = Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.Center) {
                    Text(
                        text = "No lesson summary text found. Tap the editor button above to view the full note.",
                        style = MaterialTheme.typography.bodySmall,
                        color = PocketColors.TextDim,
                        textAlign = TextAlign.Center,
                    )
                }
            }
            else -> {
                Box(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxWidth()
                        .verticalScroll(rememberScrollState()),
                ) {
                    NativeMarkdownBlocksColumn(
                        markdown = answer,
                        onHaptic = onHaptic,
                    )
                }
            }
        }
    }
}

@Composable
private fun RatingActionButton(
    rating: StudyCardRating,
    intervalLabel: String,
    enabled: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val (color, icon) = ratingStyle(rating)
    Surface(
        shape = RoundedCornerShape(14.dp),
        color = color.copy(alpha = if (enabled) 0.12f else 0.05f),
        border = BorderStroke(1.dp, color.copy(alpha = if (enabled) 0.45f else 0.2f)),
        onClick = onClick,
        enabled = enabled,
        modifier = modifier
            .height(58.dp)
            .testTag("flashcards.rate.${rating.wireValue}"),
    ) {
        Column(
            modifier = Modifier.fillMaxSize().padding(horizontal = 4.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.Center,
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(3.dp),
            ) {
                Icon(imageVector = icon, contentDescription = null, tint = color, modifier = Modifier.size(14.dp))
                Text(
                    text = rating.title,
                    style = MaterialTheme.typography.labelMedium,
                    fontWeight = FontWeight.Bold,
                    color = color,
                    maxLines = 1,
                )
            }
            Text(
                text = intervalLabel,
                style = MaterialTheme.typography.labelSmall,
                color = PocketColors.TextDim,
            )
        }
    }
}

private fun ratingStyle(rating: StudyCardRating): Pair<Color, ImageVector> = when (rating) {
    StudyCardRating.AGAIN -> PocketColors.Danger to Icons.Rounded.Replay
    StudyCardRating.HARD -> PocketColors.Warn to Icons.Rounded.Refresh
    StudyCardRating.GOOD -> PocketColors.Ok to Icons.Rounded.Check
    StudyCardRating.EASY -> PocketColors.Accent to Icons.Rounded.Bolt
}

@Composable
private fun StudyConflictBanner(
    conflict: StudyDeckConflictState,
    isBusy: Boolean,
    onApplyMine: () -> Unit,
    onKeepServer: () -> Unit,
) {
    Surface(
        color = PocketColors.Warn.copy(alpha = 0.14f),
        modifier = Modifier
            .fillMaxWidth()
            .testTag("flashcards.conflictBanner"),
    ) {
        Column(
            modifier = Modifier.padding(12.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(Icons.Rounded.WarningAmber, contentDescription = null, tint = PocketColors.Warn, modifier = Modifier.size(20.dp))
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = "409 Version Conflict · ${conflict.card.title}",
                        style = MaterialTheme.typography.labelMedium,
                        fontWeight = FontWeight.Bold,
                        color = PocketColors.Text,
                    )
                    val actorSuffix = conflict.actorLabel?.takeIf { it.isNotBlank() }?.let { " ($it)" }.orEmpty()
                    Text(
                        text = "${conflict.message}$actorSuffix",
                        style = MaterialTheme.typography.labelSmall,
                        color = PocketColors.Text,
                    )
                }
            }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Button(
                    onClick = onApplyMine,
                    enabled = !isBusy && !conflict.serverVersion.isNullOrBlank(),
                    shape = RoundedCornerShape(8.dp),
                    colors = ButtonDefaults.buttonColors(containerColor = PocketColors.Warn),
                    contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                    modifier = Modifier.testTag("flashcards.conflictApplyMine"),
                ) {
                    Text("Apply My Rating", style = MaterialTheme.typography.labelSmall, color = Color.White, fontWeight = FontWeight.SemiBold)
                }
                OutlinedButton(
                    onClick = onKeepServer,
                    enabled = !isBusy,
                    shape = RoundedCornerShape(8.dp),
                    contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                    modifier = Modifier.testTag("flashcards.conflictKeepServer"),
                ) {
                    Text("Keep Server", style = MaterialTheme.typography.labelSmall, color = PocketColors.Text)
                }
            }
        }
    }
    HorizontalDivider(color = PocketColors.Border)
}

@Composable
private fun EmptyDeckView(
    isOffline: Boolean,
    onDone: () -> Unit,
) {
    Column(
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(10.dp),
        modifier = Modifier.padding(24.dp),
    ) {
        Icon(
            imageVector = if (isOffline) Icons.Rounded.CloudOff else Icons.Rounded.Style,
            contentDescription = null,
            tint = PocketColors.TextDim,
            modifier = Modifier.size(44.dp),
        )
        Text(
            text = if (isOffline) "No offline flashcards cached" else "No flashcards ready to study",
            style = MaterialTheme.typography.titleMedium,
            fontWeight = FontWeight.SemiBold,
            color = PocketColors.Text,
        )
        Text(
            text = if (isOffline) {
                "Enable \"Cache Recent Notes Offline\" in Settings and open Knowledge Studio lessons while online."
            } else {
                "Add Knowledge Studio learning lessons with mastery frontmatter to review them here."
            },
            style = MaterialTheme.typography.bodySmall,
            color = PocketColors.TextDim,
            textAlign = TextAlign.Center,
        )
        Spacer(Modifier.height(6.dp))
        OutlinedButton(onClick = onDone, shape = RoundedCornerShape(10.dp)) {
            Text("Done", color = PocketColors.Accent)
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun SessionCompleteView(
    reviewedCount: Int,
    ratingCounts: Map<StudyCardRating, Int>,
    syncedOnlineCount: Int,
    queuedOfflineCount: Int,
    hasPendingRetry: Boolean,
    isFlushing: Boolean,
    onRetrySync: () -> Unit,
    onRestart: () -> Unit,
    onDone: () -> Unit,
) {
    Surface(
        shape = RoundedCornerShape(22.dp),
        color = PocketColors.Background,
        border = BorderStroke(1.dp, PocketColors.Border),
        modifier = Modifier
            .widthIn(max = 460.dp)
            .fillMaxWidth()
            .testTag("flashcards.completeView"),
    ) {
        Column(
            modifier = Modifier.padding(24.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            Box(
                modifier = Modifier
                    .size(56.dp)
                    .background(PocketColors.Ok.copy(alpha = 0.14f), CircleShape),
                contentAlignment = Alignment.Center,
            ) {
                Icon(Icons.Rounded.CheckCircle, contentDescription = null, tint = PocketColors.Ok, modifier = Modifier.size(34.dp))
            }
            Text(
                text = "Session Complete",
                style = MaterialTheme.typography.headlineSmall,
                fontWeight = FontWeight.Bold,
                color = PocketColors.Text,
            )
            Text(
                text = "Reviewed $reviewedCount card${if (reviewedCount == 1) "" else "s"}",
                style = MaterialTheme.typography.bodyMedium,
                color = PocketColors.TextDim,
            )
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                for (rating in StudyCardRating.entries) {
                    val count = ratingCounts[rating] ?: 0
                    val (color, _) = ratingStyle(rating)
                    ReaderMetaPill(text = "${rating.title}: $count", color = color)
                }
            }
            Row(
                horizontalArrangement = Arrangement.spacedBy(12.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                if (syncedOnlineCount > 0) {
                    ReaderMetaPill(text = "$syncedOnlineCount synced", color = PocketColors.Ok, icon = Icons.Rounded.CloudDone)
                }
                if (queuedOfflineCount > 0) {
                    ReaderMetaPill(text = "$queuedOfflineCount pending", color = PocketColors.Warn, icon = Icons.Rounded.Sync)
                }
            }
            if (hasPendingRetry) {
                OutlinedButton(
                    onClick = onRetrySync,
                    enabled = !isFlushing,
                    shape = RoundedCornerShape(10.dp),
                ) {
                    Icon(Icons.Rounded.Sync, contentDescription = null, tint = PocketColors.Accent, modifier = Modifier.size(16.dp))
                    Spacer(Modifier.width(6.dp))
                    Text(if (isFlushing) "Syncing…" else "Retry Sync", color = PocketColors.Accent)
                }
            }
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                OutlinedButton(onClick = onRestart, shape = RoundedCornerShape(12.dp)) {
                    Text("Study Again", color = PocketColors.Accent)
                }
                Button(
                    onClick = onDone,
                    shape = RoundedCornerShape(12.dp),
                    colors = ButtonDefaults.buttonColors(containerColor = PocketColors.Accent),
                ) {
                    Text("Done", color = Color.White, fontWeight = FontWeight.SemiBold)
                }
            }
        }
    }
}
