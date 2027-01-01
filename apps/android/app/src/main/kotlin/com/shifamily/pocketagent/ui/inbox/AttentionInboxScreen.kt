package com.shifamily.pocketagent.ui.inbox

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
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
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.MenuBook
import androidx.compose.material.icons.automirrored.rounded.Send
import androidx.compose.material.icons.rounded.AutoAwesome
import androidx.compose.material.icons.rounded.Cancel
import androidx.compose.material.icons.rounded.CheckBox
import androidx.compose.material.icons.rounded.CheckBoxOutlineBlank
import androidx.compose.material.icons.rounded.CheckCircle
import androidx.compose.material.icons.rounded.Checklist
import androidx.compose.material.icons.rounded.ChevronRight
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.Code
import androidx.compose.material.icons.rounded.Description
import androidx.compose.material.icons.rounded.ErrorOutline
import androidx.compose.material.icons.rounded.Public
import androidx.compose.material.icons.rounded.FrontHand
import androidx.compose.material.icons.rounded.Inbox
import androidx.compose.material.icons.rounded.Lock
import androidx.compose.material.icons.rounded.Memory
import androidx.compose.material.icons.rounded.NorthEast
import androidx.compose.material.icons.rounded.PlayArrow
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.Schedule
import androidx.compose.material.icons.rounded.Style
import androidx.compose.material.icons.rounded.Verified
import androidx.compose.material.icons.rounded.VpnKey
import androidx.compose.material.icons.rounded.WarningAmber
import androidx.compose.material.icons.rounded.WifiOff
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.SwipeToDismissBox
import androidx.compose.material3.SwipeToDismissBoxValue
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.material3.rememberSwipeToDismissBoxState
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
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.shifamily.pocketagent.core.AttentionApprovalActionOutcome
import com.shifamily.pocketagent.core.AttentionApprovalDecision
import com.shifamily.pocketagent.core.AttentionApprovalItem
import com.shifamily.pocketagent.core.AttentionCIFailureItem
import com.shifamily.pocketagent.core.AttentionCIMarkSeenOutcome
import com.shifamily.pocketagent.core.AttentionCISendOutcome
import com.shifamily.pocketagent.core.AttentionCISendState
import com.shifamily.pocketagent.core.AttentionDigestCheckboxItem
import com.shifamily.pocketagent.core.AttentionDigestDocument
import com.shifamily.pocketagent.core.AttentionDigestToggleOutcome
import com.shifamily.pocketagent.core.AttentionDueReviewItem
import com.shifamily.pocketagent.core.AttentionInboxSection
import com.shifamily.pocketagent.core.AttentionInboxStore
import com.shifamily.pocketagent.core.AttentionInboxWebEventKind
import com.shifamily.pocketagent.core.AttentionInboxWebEventPayload
import com.shifamily.pocketagent.core.CiLogViewerRequest
import com.shifamily.pocketagent.core.DiffViewerOpenRequest
import com.shifamily.pocketagent.core.DiffViewerTargetKind
import com.shifamily.pocketagent.core.ExternalDisplayLayout
import com.shifamily.pocketagent.core.HostColorBadgeInfo
import com.shifamily.pocketagent.core.HostColorTagResolver
import com.shifamily.pocketagent.core.NativeApprovalAgentKind
import com.shifamily.pocketagent.core.NativeBrowserOpenRequest
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.NativeOpsConsoleTab
import com.shifamily.pocketagent.core.OpsCiBuildState
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.ui.browser.NativeBrowserHelpInlineCard
import com.shifamily.pocketagent.ui.chrome.HostColorBadgePill
import com.shifamily.pocketagent.ui.theme.LocalPocketColors
import com.shifamily.pocketagent.ui.theme.pocketHoverAndFocusRing
import kotlinx.coroutines.launch

/**
 * Native 120 Hz Material 3 Compose Attention & Triage Inbox (PA-384, mirroring iOS PA-357).
 *
 * Surfaces three high-frequency mobile workflows without waiting on WebView:
 * 1. **Pending Tool Approvals** — `SwipeToDismissBox` swipe-right **Allow** / swipe-left **Deny**
 *    (strictly gated on `explicitUserAction == true`, zero timers, never auto-approves; HTTP 409
 *    interactive prompts open in WebView) plus tap-to-open and explicit accessible Allow/Deny actions.
 * 2. **Failed CI Builds** — Bamboo/Forgejo failures with **Send failure to agent** and **Open session**.
 * 3. **Knowledge Studio Due Reviews & Daily Digest** — due learning reviews plus interactive
 *    checkboxes for the latest `inbox/digest-*.md` note via `POST /api/notes/vaults/:id/tasks/toggle`
 *    with `baseVersion` 409 reload.
 *
 * Strictly memory-only state cleared and hidden immediately on App Lock, logout, server switch,
 * or server deletion.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun AttentionInboxScreen(
    inboxStore: AttentionInboxStore,
    profile: ServerProfile?,
    activeHostId: String? = null,
    initialSection: AttentionInboxSection? = null,
    isLocked: Boolean,
    windowWidthDp: Int = 800,
    onOpenRoute: (String) -> Unit,
    onOpenDiff: ((DiffViewerOpenRequest) -> Unit)? = null,
    onOpenCiLogViewer: ((CiLogViewerRequest) -> Unit)? = null,
    onOpenOpsConsole: ((NativeOpsConsoleTab, String?) -> Unit)? = null,
    onOpenDeviceApproval: (() -> Unit)? = null,
    onOpenBrowser: ((NativeBrowserOpenRequest) -> Unit)? = null,
    onOpenImportTriage: (() -> Unit)? = null,
    onStartFlashcardStudy: ((vaultId: String, vaultName: String, hostId: String?, focusPath: String?) -> Unit)? = null,
    onInboxWebEvent: (AttentionInboxWebEventPayload) -> Unit = {},
    onHaptic: (NativeHapticStyle) -> Unit = {},
    onDismiss: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val uiState by inboxStore.state.collectAsState()
    val coroutineScope = rememberCoroutineScope()
    val listState = rememberLazyListState()

    var feedbackMessage by remember { mutableStateOf<String?>(null) }
    var feedbackIsError by remember { mutableStateOf(false) }

    fun showFeedback(message: String, isError: Boolean) {
        feedbackMessage = message
        feedbackIsError = isError
    }

    BackHandler(enabled = true) {
        onDismiss()
    }

    // Clear and dismiss immediately when App Lock engages.
    LaunchedEffect(isLocked) {
        if (isLocked) {
            inboxStore.setLocked(true)
            onDismiss()
        }
    }

    // Initial load whenever opened for an active unlocked server.
    LaunchedEffect(profile?.id, isLocked) {
        if (!isLocked && profile != null) {
            inboxStore.refresh(profile = profile, activeHostId = activeHostId)
        }
    }

    // Scroll to optional section hint once data finishes loading.
    LaunchedEffect(initialSection, uiState.isLoading, uiState.approvals.size, uiState.ciFailures.size, uiState.dueReviews.size, uiState.digest?.path) {
        if (initialSection == null || uiState.isLoading) return@LaunchedEffect
        val targetKey = when (initialSection) {
            AttentionInboxSection.APPROVALS -> "section.approvals"
            AttentionInboxSection.CI -> "section.ci"
            AttentionInboxSection.DIGEST -> if (uiState.dueReviews.isNotEmpty()) "section.reviews" else "section.digest"
        }
        val targetIndex = listState.layoutInfo.visibleItemsInfo.firstOrNull { it.key == targetKey }?.index
        if (targetIndex != null) {
            listState.animateScrollToItem(targetIndex)
        }
    }

    fun handleApprovalDecision(
        item: AttentionApprovalItem,
        decision: AttentionApprovalDecision,
    ) {
        if (isLocked) return
        coroutineScope.launch {
            val outcome = inboxStore.resolveApproval(
                itemId = item.id,
                decision = decision,
                explicitUserAction = true,
                profile = profile,
            )
            when (outcome) {
                is AttentionApprovalActionOutcome.Resolved -> {
                    onHaptic(
                        if (outcome.decision == AttentionApprovalDecision.ALLOW) {
                            NativeHapticStyle.SUCCESS
                        } else {
                            NativeHapticStyle.WARNING
                        },
                    )
                    showFeedback(
                        if (outcome.decision == AttentionApprovalDecision.ALLOW) {
                            "Approved tool call."
                        } else {
                            "Denied tool call."
                        },
                        isError = false,
                    )
                    onInboxWebEvent(
                        AttentionInboxWebEventPayload(
                            kind = AttentionInboxWebEventKind.APPROVAL_RESOLVED,
                            approvalId = outcome.approvalId,
                            hostId = item.hostId,
                        ),
                    )
                }

                is AttentionApprovalActionOutcome.AlreadyResolved -> {
                    onHaptic(NativeHapticStyle.LIGHT)
                    showFeedback("Approval was already resolved.", isError = false)
                    onInboxWebEvent(
                        AttentionInboxWebEventPayload(
                            kind = AttentionInboxWebEventKind.APPROVAL_RESOLVED,
                            approvalId = outcome.approvalId,
                            hostId = item.hostId,
                        ),
                    )
                }

                is AttentionApprovalActionOutcome.RequiresInApp -> {
                    onHaptic(NativeHapticStyle.WARNING)
                    onOpenRoute(outcome.route)
                    onDismiss()
                }

                AttentionApprovalActionOutcome.NeedsReauth -> {
                    onHaptic(NativeHapticStyle.ERROR)
                    showFeedback("Sign in required to respond to approvals.", isError = true)
                }

                is AttentionApprovalActionOutcome.Failed -> {
                    onHaptic(NativeHapticStyle.ERROR)
                    showFeedback(outcome.message, isError = true)
                }

                AttentionApprovalActionOutcome.DeniedWhileLocked,
                AttentionApprovalActionOutcome.RequiresExplicitUserAction,
                AttentionApprovalActionOutcome.NotPending,
                AttentionApprovalActionOutcome.StaleGeneration,
                -> Unit
            }
        }
    }

    fun handleSendCIFailure(item: AttentionCIFailureItem) {
        if (isLocked) return
        onHaptic(NativeHapticStyle.LIGHT)
        coroutineScope.launch {
            when (val outcome = inboxStore.sendCIFailure(itemId = item.id, profile = profile)) {
                is AttentionCISendOutcome.Sent -> {
                    onHaptic(NativeHapticStyle.SUCCESS)
                    showFeedback(
                        if (outcome.delivery == "queued") {
                            "CI failure queued for agent."
                        } else {
                            "CI failure sent to agent."
                        },
                        isError = false,
                    )
                    onInboxWebEvent(
                        AttentionInboxWebEventPayload(
                            kind = AttentionInboxWebEventKind.CI_FAILURE_SENT,
                            watchId = outcome.watchId,
                            hostId = item.hostId,
                        ),
                    )
                }

                AttentionCISendOutcome.NotFound -> {
                    onHaptic(NativeHapticStyle.WARNING)
                    showFeedback("CI build watch is no longer active.", isError = true)
                }

                AttentionCISendOutcome.NeedsReauth -> {
                    onHaptic(NativeHapticStyle.ERROR)
                    showFeedback("Sign in required to send CI failure logs.", isError = true)
                }

                is AttentionCISendOutcome.Failed -> {
                    onHaptic(NativeHapticStyle.ERROR)
                    showFeedback(outcome.message, isError = true)
                }

                AttentionCISendOutcome.DeniedWhileLocked,
                AttentionCISendOutcome.StaleGeneration,
                -> Unit
            }
        }
    }

    fun handleDismissCIFailure(item: AttentionCIFailureItem) {
        if (isLocked) return
        onHaptic(NativeHapticStyle.LIGHT)
        coroutineScope.launch {
            when (val outcome = inboxStore.dismissCIFailure(itemId = item.id, profile = profile)) {
                is AttentionCIMarkSeenOutcome.Marked -> {
                    onHaptic(NativeHapticStyle.SUCCESS)
                    showFeedback("Marked CI build as seen.", isError = false)
                    onInboxWebEvent(
                        AttentionInboxWebEventPayload(
                            kind = AttentionInboxWebEventKind.CI_FAILURES_SEEN,
                            watchId = item.watchId,
                            hostId = item.hostId,
                        ),
                    )
                }

                AttentionCIMarkSeenOutcome.NeedsReauth -> {
                    onHaptic(NativeHapticStyle.ERROR)
                    showFeedback("Sign in required to dismiss CI builds.", isError = true)
                }

                is AttentionCIMarkSeenOutcome.Failed -> {
                    onHaptic(NativeHapticStyle.ERROR)
                    showFeedback(outcome.message, isError = true)
                }

                AttentionCIMarkSeenOutcome.DeniedWhileLocked,
                AttentionCIMarkSeenOutcome.StaleGeneration,
                -> Unit
            }
        }
    }

    fun handleClearAllCIFailures() {
        if (isLocked) return
        onHaptic(NativeHapticStyle.LIGHT)
        coroutineScope.launch {
            when (val outcome = inboxStore.clearAllCIFailures(profile = profile)) {
                is AttentionCIMarkSeenOutcome.Marked -> {
                    onHaptic(NativeHapticStyle.SUCCESS)
                    showFeedback("Cleared failed CI builds.", isError = false)
                    onInboxWebEvent(
                        AttentionInboxWebEventPayload(
                            kind = AttentionInboxWebEventKind.CI_FAILURES_SEEN,
                        ),
                    )
                }

                AttentionCIMarkSeenOutcome.NeedsReauth -> {
                    onHaptic(NativeHapticStyle.ERROR)
                    showFeedback("Sign in required to dismiss CI builds.", isError = true)
                }

                is AttentionCIMarkSeenOutcome.Failed -> {
                    onHaptic(NativeHapticStyle.ERROR)
                    showFeedback(outcome.message, isError = true)
                }

                AttentionCIMarkSeenOutcome.DeniedWhileLocked,
                AttentionCIMarkSeenOutcome.StaleGeneration,
                -> Unit
            }
        }
    }

    fun handleToggleDigestItem(item: AttentionDigestCheckboxItem, digest: AttentionDigestDocument) {
        if (isLocked) return
        onHaptic(NativeHapticStyle.SELECTION)
        coroutineScope.launch {
            when (
                val outcome = inboxStore.toggleDigestCheckbox(
                    line = item.line,
                    profile = profile,
                    activeHostId = activeHostId,
                )
            ) {
                is AttentionDigestToggleOutcome.Toggled -> {
                    onHaptic(NativeHapticStyle.LIGHT)
                    onInboxWebEvent(
                        AttentionInboxWebEventPayload(
                            kind = AttentionInboxWebEventKind.DIGEST_TOGGLED,
                            hostId = digest.hostId,
                            vaultId = digest.vaultId,
                            path = digest.path,
                        ),
                    )
                }

                AttentionDigestToggleOutcome.ConflictReloaded -> {
                    onHaptic(NativeHapticStyle.WARNING)
                    showFeedback("Digest changed on server — reloaded latest version.", isError = false)
                }

                AttentionDigestToggleOutcome.NeedsReauth -> {
                    onHaptic(NativeHapticStyle.ERROR)
                    showFeedback("Sign in required to update digest checkboxes.", isError = true)
                }

                is AttentionDigestToggleOutcome.Failed -> {
                    onHaptic(NativeHapticStyle.ERROR)
                    showFeedback(outcome.message, isError = true)
                }

                AttentionDigestToggleOutcome.DeniedWhileLocked,
                AttentionDigestToggleOutcome.NoActiveDigest,
                AttentionDigestToggleOutcome.StaleGeneration,
                -> Unit
            }
        }
    }

    Surface(
        modifier = modifier
            .fillMaxSize()
            .testTag("inbox.sheet"),
        color = LocalPocketColors.current.Elevated,
    ) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .statusBarsPadding()
                .navigationBarsPadding(),
        ) {
            // Top bar
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(LocalPocketColors.current.Background)
                    .padding(horizontal = 8.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                IconButton(
                    onClick = {
                        if (!isLocked && !uiState.isLoading && profile != null) {
                            onHaptic(NativeHapticStyle.LIGHT)
                            coroutineScope.launch {
                                inboxStore.refresh(profile = profile, activeHostId = activeHostId)
                            }
                        }
                    },
                    enabled = !isLocked && !uiState.isLoading && profile != null,
                    modifier = Modifier
                        .pocketHoverAndFocusRing(
                            shape = CircleShape,
                            enabled = !isLocked && !uiState.isLoading && profile != null,
                        )
                        .testTag("inbox.refreshButton")
                        .semantics { contentDescription = "Refresh Attention Inbox" },
                ) {
                    if (uiState.isLoading) {
                        CircularProgressIndicator(
                            modifier = Modifier.size(18.dp),
                            strokeWidth = 2.dp,
                            color = LocalPocketColors.current.Accent,
                        )
                    } else {
                        Icon(
                            imageVector = Icons.Rounded.Refresh,
                            contentDescription = "Refresh",
                            tint = LocalPocketColors.current.Text,
                        )
                    }
                }

                Column(
                    horizontalAlignment = Alignment.CenterHorizontally,
                    modifier = Modifier.weight(1f),
                ) {
                    Text(
                        text = "Attention Inbox",
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.SemiBold,
                        color = LocalPocketColors.current.Text,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    if (profile != null && !isLocked) {
                        Text(
                            text = profile.name,
                            style = MaterialTheme.typography.labelSmall,
                            color = LocalPocketColors.current.TextDim,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }

                if (onOpenImportTriage != null) {
                    IconButton(
                        onClick = {
                            if (com.shifamily.pocketagent.core.AppLockPolicy.allowsImportTriagePresentation(isLocked = isLocked) && profile != null) {
                                onHaptic(NativeHapticStyle.LIGHT)
                                onOpenImportTriage()
                            }
                        },
                        enabled = com.shifamily.pocketagent.core.AppLockPolicy.allowsImportTriagePresentation(isLocked = isLocked) && profile != null,
                        modifier = Modifier
                            .testTag("inbox.importTriageButton")
                            .semantics { contentDescription = "Open Import Triage Queue" },
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Inbox,
                            contentDescription = "Import Triage",
                            tint = LocalPocketColors.current.Text,
                        )
                    }
                }

                if (onOpenDeviceApproval != null) {
                    IconButton(
                        onClick = {
                            if (com.shifamily.pocketagent.core.AppLockPolicy.allowsDeviceApprovalPresentation(isLocked = isLocked) && profile != null) {
                                onHaptic(NativeHapticStyle.LIGHT)
                                onOpenDeviceApproval()
                            }
                        },
                        enabled = com.shifamily.pocketagent.core.AppLockPolicy.allowsDeviceApprovalPresentation(isLocked = isLocked) && profile != null,
                        modifier = Modifier
                            .testTag("inbox.approveDeviceButton")
                            .semantics { contentDescription = "Approve Device (PA-224)" },
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.VpnKey,
                            contentDescription = "Approve Device",
                            tint = LocalPocketColors.current.Text,
                        )
                    }
                }

                if (onOpenOpsConsole != null) {
                    IconButton(
                        onClick = {
                            if (!isLocked && profile != null) {
                                onHaptic(NativeHapticStyle.LIGHT)
                                onOpenOpsConsole(NativeOpsConsoleTab.CRON, activeHostId)
                            }
                        },
                        enabled = !isLocked && profile != null,
                        modifier = Modifier
                            .testTag("inbox.opsConsoleButton")
                            .semantics { contentDescription = "Open Cron and Webhook Ops Console" },
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Schedule,
                            contentDescription = "Ops Console",
                            tint = LocalPocketColors.current.Text,
                        )
                    }
                }

                TextButton(
                    onClick = onDismiss,
                    modifier = Modifier
                        .pocketHoverAndFocusRing(shape = RoundedCornerShape(10.dp))
                        .testTag("inbox.doneButton"),
                ) {
                    Text(
                        text = "Done",
                        fontWeight = FontWeight.SemiBold,
                        color = LocalPocketColors.current.Accent,
                    )
                }
            }
            HorizontalDivider(color = LocalPocketColors.current.Border)

            if (isLocked || uiState.isLocked) {
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .padding(24.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Column(
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Lock,
                            contentDescription = null,
                            tint = LocalPocketColors.current.TextDim,
                            modifier = Modifier.size(34.dp),
                        )
                        Text(
                            text = "Unlock PocketAgent to view your Attention Inbox.",
                            style = MaterialTheme.typography.bodyMedium,
                            color = LocalPocketColors.current.TextDim,
                            textAlign = TextAlign.Center,
                        )
                    }
                }
            } else {
                PullToRefreshBox(
                    isRefreshing = uiState.isLoading && uiState.lastRefreshedAtEpochMs != null,
                    onRefresh = {
                        if (!isLocked && profile != null) {
                            coroutineScope.launch {
                                inboxStore.refresh(profile = profile, activeHostId = activeHostId)
                            }
                        }
                    },
                    modifier = Modifier.fillMaxSize(),
                ) {
                    Box(
                        modifier = Modifier.fillMaxSize(),
                        contentAlignment = Alignment.TopCenter,
                    ) {
                        val maxInboxWidth = remember(windowWidthDp) {
                            ExternalDisplayLayout.attentionInboxMaxWidthDp(windowWidthDp).dp
                        }
                        LazyColumn(
                            state = listState,
                            modifier = Modifier
                                .widthIn(max = maxInboxWidth)
                                .fillMaxSize(),
                            contentPadding = PaddingValues(horizontal = 16.dp, vertical = 14.dp),
                            verticalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            feedbackMessage?.let { msg ->
                                item(key = "banner.feedback") {
                                    Surface(
                                        shape = RoundedCornerShape(12.dp),
                                        color = if (feedbackIsError) {
                                            LocalPocketColors.current.Danger.copy(alpha = 0.09f)
                                        } else {
                                            LocalPocketColors.current.Ok.copy(alpha = 0.10f)
                                        },
                                        border = BorderStroke(
                                            1.dp,
                                            if (feedbackIsError) {
                                                LocalPocketColors.current.Danger.copy(alpha = 0.30f)
                                            } else {
                                                LocalPocketColors.current.Ok.copy(alpha = 0.30f)
                                            },
                                        ),
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .testTag("inbox.feedbackBanner"),
                                    ) {
                                        Row(
                                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                                        ) {
                                            Icon(
                                                imageVector = if (feedbackIsError) {
                                                    Icons.Rounded.WarningAmber
                                                } else {
                                                    Icons.Rounded.CheckCircle
                                                },
                                                contentDescription = null,
                                                tint = if (feedbackIsError) LocalPocketColors.current.Danger else LocalPocketColors.current.Ok,
                                                modifier = Modifier.size(18.dp),
                                            )
                                            Text(
                                                text = msg,
                                                style = MaterialTheme.typography.bodySmall,
                                                color = LocalPocketColors.current.Text,
                                                modifier = Modifier.weight(1f),
                                            )
                                            IconButton(
                                                onClick = { feedbackMessage = null },
                                                modifier = Modifier.size(24.dp),
                                            ) {
                                                Icon(
                                                    imageVector = Icons.Rounded.Close,
                                                    contentDescription = "Dismiss banner",
                                                    tint = LocalPocketColors.current.TextDim,
                                                    modifier = Modifier.size(16.dp),
                                                )
                                            }
                                        }
                                    }
                                }
                            }

                            uiState.errorMessage?.let { err ->
                                item(key = "banner.error") {
                                    Surface(
                                        shape = RoundedCornerShape(12.dp),
                                        color = LocalPocketColors.current.Danger.copy(alpha = 0.08f),
                                        border = BorderStroke(1.dp, LocalPocketColors.current.Danger.copy(alpha = 0.32f)),
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .testTag("inbox.errorBanner"),
                                    ) {
                                        Row(
                                            modifier = Modifier.padding(12.dp),
                                            verticalAlignment = Alignment.Top,
                                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                                        ) {
                                            Icon(
                                                imageVector = Icons.Rounded.ErrorOutline,
                                                contentDescription = null,
                                                tint = LocalPocketColors.current.Danger,
                                                modifier = Modifier.size(18.dp),
                                            )
                                            Text(
                                                text = err,
                                                style = MaterialTheme.typography.bodySmall,
                                                color = LocalPocketColors.current.Danger,
                                            )
                                        }
                                    }
                                }
                            }

                            if (uiState.isLoading && uiState.isEmpty && uiState.lastRefreshedAtEpochMs == null) {
                                item(key = "state.loading") {
                                    Surface(
                                        shape = RoundedCornerShape(14.dp),
                                        color = LocalPocketColors.current.Background,
                                        border = BorderStroke(1.dp, LocalPocketColors.current.Border),
                                        modifier = Modifier.fillMaxWidth(),
                                    ) {
                                        Row(
                                            modifier = Modifier.padding(16.dp),
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                                        ) {
                                            CircularProgressIndicator(
                                                modifier = Modifier.size(20.dp),
                                                strokeWidth = 2.dp,
                                                color = LocalPocketColors.current.Accent,
                                            )
                                            Text(
                                                text = "Loading approvals, CI builds, and digest…",
                                                style = MaterialTheme.typography.bodyMedium,
                                                color = LocalPocketColors.current.TextDim,
                                            )
                                        }
                                    }
                                }
                            } else if (uiState.isEmpty && uiState.errorMessage == null) {
                                item(key = "state.empty") {
                                    val hasWarnings = uiState.partialWarnings.isNotEmpty()
                                    Surface(
                                        shape = RoundedCornerShape(16.dp),
                                        color = LocalPocketColors.current.Background,
                                        border = BorderStroke(1.dp, LocalPocketColors.current.Border),
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .testTag(if (hasWarnings) "inbox.offlineState" else "inbox.emptyState"),
                                    ) {
                                        Column(
                                            modifier = Modifier
                                                .fillMaxWidth()
                                                .padding(horizontal = 20.dp, vertical = 28.dp),
                                            horizontalAlignment = Alignment.CenterHorizontally,
                                            verticalArrangement = Arrangement.spacedBy(8.dp),
                                        ) {
                                            Icon(
                                                imageVector = if (hasWarnings) Icons.Rounded.WifiOff else Icons.Rounded.Verified,
                                                contentDescription = null,
                                                tint = if (hasWarnings) LocalPocketColors.current.Warn else LocalPocketColors.current.Ok,
                                                modifier = Modifier.size(36.dp),
                                            )
                                            Text(
                                                text = if (hasWarnings) "Could not refresh inbox" else "All clear",
                                                style = MaterialTheme.typography.titleMedium,
                                                fontWeight = FontWeight.SemiBold,
                                                color = LocalPocketColors.current.Text,
                                            )
                                            Text(
                                                text = if (hasWarnings) {
                                                    "The server could not be reached. Pull down to retry once connected."
                                                } else {
                                                    "No blocking approvals, failed CI builds, due reviews, or unchecked digest items right now. Pull down to refresh."
                                                },
                                                style = MaterialTheme.typography.bodySmall,
                                                color = LocalPocketColors.current.TextDim,
                                                textAlign = TextAlign.Center,
                                            )
                                        }
                                    }
                                }
                            }

                            // ---- Section 0: Shared Browser Help Needed ----
                            if (uiState.browserHelps.isNotEmpty()) {
                                item(key = "section.browserHelps") {
                                    InboxSectionHeader(
                                        title = "Browser Help Needed",
                                        icon = Icons.Rounded.Public,
                                        accent = LocalPocketColors.current.Warn,
                                        badgeText = "${uiState.browserHelps.size}",
                                        testTag = "inbox.browserHelpsSection",
                                    )
                                }
                                items(
                                    items = uiState.browserHelps,
                                    key = { "browserHelp.${it.id}" },
                                ) { help ->
                                    NativeBrowserHelpInlineCard(
                                        title = help.chatTitle,
                                        reason = help.reason,
                                        subtitle = help.hostLabel,
                                        hostBadge = profile?.let {
                                            HostColorTagResolver.resolveBadge(
                                                profile = it,
                                                hostId = help.hostId,
                                                hostLabel = help.hostLabel,
                                            )
                                        },
                                        pendingCount = help.safePendingCount,
                                        onOpenBrowser = {
                                            onHaptic(NativeHapticStyle.LIGHT)
                                            if (onOpenBrowser != null) {
                                                onOpenBrowser(help.openRequest)
                                            } else {
                                                onDismiss()
                                                onOpenRoute(help.route)
                                            }
                                        },
                                        onOpenFullWeb = {
                                            onHaptic(NativeHapticStyle.LIGHT)
                                            onDismiss()
                                            onOpenRoute(help.route)
                                        },
                                        testTagPrefix = "inbox.browserHelp.${help.id}",
                                    )
                                }
                            }

                            // ---- Section 1: Pending Tool Approvals ----
                            if (uiState.approvals.isNotEmpty()) {
                                item(key = "section.approvals") {
                                    InboxSectionHeader(
                                        title = "Pending Tool Approvals",
                                        icon = Icons.Rounded.FrontHand,
                                        accent = LocalPocketColors.current.Danger,
                                        badgeText = "${uiState.approvals.size}",
                                        testTag = "inbox.approvalsSection",
                                    )
                                }
                                items(
                                    items = uiState.approvals,
                                    key = { "approval.${it.id}" },
                                ) { item ->
                                    ApprovalTriageCard(
                                        item = item,
                                        colorBadge = profile?.let {
                                            HostColorTagResolver.resolveBadge(
                                                profile = it,
                                                hostId = item.hostId,
                                                hostLabel = item.hostLabel,
                                            )
                                        },
                                        isBusy = item.id in uiState.inFlightApprovalIds,
                                        isLocked = isLocked,
                                        onOpenSession = {
                                            if (!isLocked) {
                                                onHaptic(NativeHapticStyle.LIGHT)
                                                onOpenRoute(item.route)
                                                onDismiss()
                                            }
                                        },
                                        onAllow = { handleApprovalDecision(item, AttentionApprovalDecision.ALLOW) },
                                        onDeny = { handleApprovalDecision(item, AttentionApprovalDecision.DENY) },
                                        onOpenDiff = if (onOpenDiff != null && item.agentKind == NativeApprovalAgentKind.CODING) {
                                            {
                                                if (!isLocked) {
                                                    onHaptic(NativeHapticStyle.LIGHT)
                                                    onOpenDiff(
                                                        DiffViewerOpenRequest(
                                                            sessionId = item.sessionId,
                                                            hostId = item.hostId,
                                                            kind = DiffViewerTargetKind.SESSION,
                                                        ),
                                                    )
                                                }
                                            }
                                        } else {
                                            null
                                        },
                                        modifier = Modifier.animateItem(),
                                    )
                                }
                                item(key = "section.approvals.footer") {
                                    Text(
                                        text = "Swipe right to Allow or left to Deny, or tap a row to inspect the full session. Approvals never auto-approve or time out.",
                                        style = MaterialTheme.typography.labelSmall,
                                        color = LocalPocketColors.current.TextDim,
                                        modifier = Modifier.padding(horizontal = 4.dp),
                                    )
                                }
                            }

                            // ---- Section 2: Failed CI Builds ----
                            if (uiState.ciFailures.isNotEmpty()) {
                                item(key = "section.ci") {
                                    InboxSectionHeader(
                                        title = "Failed CI Builds",
                                        icon = Icons.Rounded.Cancel,
                                        accent = LocalPocketColors.current.Warn,
                                        badgeText = "${uiState.ciFailures.size}",
                                        testTag = "inbox.ciSection",
                                        trailingAction = {
                                            TextButton(
                                                onClick = { handleClearAllCIFailures() },
                                                enabled = !isLocked && !uiState.isClearingAllCIFailures && uiState.inFlightDismissCIIds.isEmpty(),
                                                contentPadding = PaddingValues(horizontal = 8.dp, vertical = 2.dp),
                                                modifier = Modifier
                                                    .height(28.dp)
                                                    .testTag("inbox.ci.clearAll"),
                                            ) {
                                                if (uiState.isClearingAllCIFailures) {
                                                    CircularProgressIndicator(
                                                        modifier = Modifier.size(12.dp),
                                                        strokeWidth = 2.dp,
                                                        color = LocalPocketColors.current.Accent,
                                                    )
                                                } else {
                                                    Text(
                                                        text = "Clear all",
                                                        style = MaterialTheme.typography.labelSmall,
                                                        fontWeight = FontWeight.SemiBold,
                                                        color = LocalPocketColors.current.Accent,
                                                    )
                                                }
                                            }
                                        },
                                    )
                                }
                                items(
                                    items = uiState.ciFailures,
                                    key = { "ci.${it.id}" },
                                ) { item ->
                                    val isDismissing = item.id in uiState.inFlightDismissCIIds || uiState.isClearingAllCIFailures
                                    CIFailureCard(
                                        item = item,
                                        isLocked = isLocked,
                                        isDismissing = isDismissing,
                                        onSendFailure = { handleSendCIFailure(item) },
                                        onDismiss = { handleDismissCIFailure(item) },
                                        onViewLogs = onOpenCiLogViewer?.let { cb ->
                                            {
                                                if (!isLocked) {
                                                    onHaptic(NativeHapticStyle.LIGHT)
                                                    cb(
                                                        CiLogViewerRequest(
                                                            watchId = item.watchId,
                                                            hostId = item.hostId,
                                                            hostLabel = item.hostLabel,
                                                            repoName = item.repoName,
                                                            branch = item.branch,
                                                            buildKey = item.buildKey,
                                                            state = OpsCiBuildState.FAILED,
                                                            chatRoute = item.chatRoute,
                                                            sessionId = item.sessionId,
                                                            chatId = item.chatId,
                                                        ),
                                                    )
                                                }
                                            }
                                        },
                                        onOpenRoute = { route ->
                                            if (!isLocked) {
                                                onHaptic(NativeHapticStyle.LIGHT)
                                                onOpenRoute(route)
                                                onDismiss()
                                            }
                                        },
                                        modifier = Modifier.animateItem(),
                                    )
                                }
                            }

                            // ---- Section 3A: Knowledge Studio Due Learning Reviews ----
                            if (uiState.dueReviews.isNotEmpty()) {
                                item(key = "section.reviews") {
                                    InboxSectionHeader(
                                        title = "Due Learning Reviews",
                                        icon = Icons.AutoMirrored.Rounded.MenuBook,
                                        accent = LocalPocketColors.current.Accent,
                                        badgeText = "${uiState.dueReviews.size}",
                                        testTag = "inbox.reviewsSection",
                                    )
                                }
                                item(key = "section.reviews.card") {
                                    Surface(
                                        shape = RoundedCornerShape(14.dp),
                                        color = LocalPocketColors.current.Background,
                                        border = BorderStroke(1.dp, LocalPocketColors.current.Border),
                                        modifier = Modifier.fillMaxWidth(),
                                    ) {
                                        Column {
                                            val firstReview = uiState.dueReviews.firstOrNull()
                                            if (firstReview != null && onStartFlashcardStudy != null) {
                                                Row(
                                                    modifier = Modifier
                                                        .fillMaxWidth()
                                                        .clickable(enabled = !isLocked) {
                                                            if (!isLocked) {
                                                                onHaptic(NativeHapticStyle.LIGHT)
                                                                onStartFlashcardStudy(
                                                                    firstReview.vaultId,
                                                                    firstReview.vaultName,
                                                                    firstReview.hostId,
                                                                    null,
                                                                )
                                                            }
                                                        }
                                                        .padding(horizontal = 14.dp, vertical = 12.dp)
                                                        .testTag("inbox.studyFlashcardsButton"),
                                                    verticalAlignment = Alignment.CenterVertically,
                                                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                                                ) {
                                                    Box(
                                                        modifier = Modifier
                                                            .size(30.dp)
                                                            .background(LocalPocketColors.current.Accent, RoundedCornerShape(8.dp)),
                                                        contentAlignment = Alignment.Center,
                                                    ) {
                                                        Icon(
                                                            imageVector = Icons.Rounded.Style,
                                                            contentDescription = null,
                                                            tint = Color.White,
                                                            modifier = Modifier.size(17.dp),
                                                        )
                                                    }
                                                    Column(modifier = Modifier.weight(1f)) {
                                                        val count = uiState.dueReviews.size
                                                        Text(
                                                            text = "Study $count Due Flashcard${if (count == 1) "" else "s"}",
                                                            style = MaterialTheme.typography.bodyMedium,
                                                            fontWeight = FontWeight.SemiBold,
                                                            color = LocalPocketColors.current.Accent,
                                                        )
                                                        Text(
                                                            text = "120 Hz swipeable recall deck · ${firstReview.vaultName}",
                                                            style = MaterialTheme.typography.labelSmall,
                                                            color = LocalPocketColors.current.TextDim,
                                                            maxLines = 1,
                                                            overflow = TextOverflow.Ellipsis,
                                                        )
                                                    }
                                                    Icon(
                                                        imageVector = Icons.Rounded.PlayArrow,
                                                        contentDescription = "Start study",
                                                        tint = LocalPocketColors.current.Accent,
                                                        modifier = Modifier.size(20.dp),
                                                    )
                                                }
                                                HorizontalDivider(color = LocalPocketColors.current.Border)
                                            }
                                            uiState.dueReviews.forEachIndexed { idx, review ->
                                                if (idx > 0) {
                                                    HorizontalDivider(
                                                        color = LocalPocketColors.current.Border,
                                                        modifier = Modifier.padding(start = 52.dp),
                                                    )
                                                }
                                                DueReviewRow(
                                                    review = review,
                                                    enabled = !isLocked,
                                                    onClick = {
                                                        if (!isLocked) {
                                                            onHaptic(NativeHapticStyle.LIGHT)
                                                            if (onStartFlashcardStudy != null) {
                                                                onStartFlashcardStudy(
                                                                    review.vaultId,
                                                                    review.vaultName,
                                                                    review.hostId,
                                                                    review.path,
                                                                )
                                                            } else {
                                                                onOpenRoute(review.route)
                                                                onDismiss()
                                                            }
                                                        }
                                                    },
                                                    onOpenNote = if (onStartFlashcardStudy != null) {
                                                        {
                                                            if (!isLocked) {
                                                                onHaptic(NativeHapticStyle.LIGHT)
                                                                onOpenRoute(review.route)
                                                                onDismiss()
                                                            }
                                                        }
                                                    } else {
                                                        null
                                                    },
                                                )
                                            }
                                        }
                                    }
                                }
                            }

                            // ---- Section 3B: Knowledge Studio Daily Digest Triage ----
                            val digest = uiState.digest
                            if (digest != null && digest.items.isNotEmpty()) {
                                item(key = "section.digest") {
                                    InboxSectionHeader(
                                        title = "Daily Digest Triage",
                                        icon = Icons.Rounded.Checklist,
                                        accent = LocalPocketColors.current.Text,
                                        badgeText = "${digest.checkedCount}/${digest.items.size}",
                                        testTag = "inbox.digestSection",
                                    )
                                }
                                item(key = "section.digest.card") {
                                    Surface(
                                        shape = RoundedCornerShape(14.dp),
                                        color = LocalPocketColors.current.Background,
                                        border = BorderStroke(1.dp, LocalPocketColors.current.Border),
                                        modifier = Modifier.fillMaxWidth(),
                                    ) {
                                        Column {
                                            digest.items.forEachIndexed { idx, checkboxItem ->
                                                if (idx > 0) {
                                                    HorizontalDivider(
                                                        color = LocalPocketColors.current.Border,
                                                        modifier = Modifier.padding(start = 46.dp),
                                                    )
                                                }
                                                DigestCheckboxRow(
                                                    item = checkboxItem,
                                                    isToggling = checkboxItem.line in uiState.inFlightDigestLines,
                                                    enabled = !isLocked && uiState.inFlightDigestLines.isEmpty(),
                                                    onClick = { handleToggleDigestItem(checkboxItem, digest) },
                                                )
                                            }
                                            HorizontalDivider(color = LocalPocketColors.current.Border)
                                            Row(
                                                modifier = Modifier
                                                    .fillMaxWidth()
                                                    .clickable(enabled = !isLocked) {
                                                        if (!isLocked) {
                                                            onHaptic(NativeHapticStyle.LIGHT)
                                                            onOpenRoute(digest.route)
                                                            onDismiss()
                                                        }
                                                    }
                                                    .padding(horizontal = 14.dp, vertical = 12.dp)
                                                    .testTag("inbox.digest.openNoteButton"),
                                                verticalAlignment = Alignment.CenterVertically,
                                                horizontalArrangement = Arrangement.SpaceBetween,
                                            ) {
                                                Row(
                                                    verticalAlignment = Alignment.CenterVertically,
                                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                                    modifier = Modifier.weight(1f),
                                                ) {
                                                    Icon(
                                                        imageVector = Icons.Rounded.Description,
                                                        contentDescription = null,
                                                        tint = LocalPocketColors.current.Accent,
                                                        modifier = Modifier.size(18.dp),
                                                    )
                                                    Text(
                                                        text = "Open ${digest.path}",
                                                        style = MaterialTheme.typography.bodySmall,
                                                        fontWeight = FontWeight.Medium,
                                                        color = LocalPocketColors.current.Accent,
                                                        maxLines = 1,
                                                        overflow = TextOverflow.Ellipsis,
                                                    )
                                                }
                                                Icon(
                                                    imageVector = Icons.Rounded.NorthEast,
                                                    contentDescription = null,
                                                    tint = LocalPocketColors.current.Accent,
                                                    modifier = Modifier.size(16.dp),
                                                )
                                            }
                                        }
                                    }
                                }
                                item(key = "section.digest.footer") {
                                    Text(
                                        text = "Tap items from ${digest.path} to check them off natively. Changes save directly to your vault note.",
                                        style = MaterialTheme.typography.labelSmall,
                                        color = LocalPocketColors.current.TextDim,
                                        modifier = Modifier.padding(horizontal = 4.dp),
                                    )
                                }
                            }

                            // ---- Partial Load Warnings ----
                            if (uiState.partialWarnings.isNotEmpty()) {
                                item(key = "section.warnings") {
                                    Surface(
                                        shape = RoundedCornerShape(14.dp),
                                        color = LocalPocketColors.current.Background,
                                        border = BorderStroke(1.dp, LocalPocketColors.current.Warn.copy(alpha = 0.35f)),
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .testTag("inbox.partialWarningsSection"),
                                    ) {
                                        Column(
                                            modifier = Modifier.padding(12.dp),
                                            verticalArrangement = Arrangement.spacedBy(6.dp),
                                        ) {
                                            Text(
                                                text = "PARTIAL LOAD WARNINGS",
                                                style = MaterialTheme.typography.labelSmall,
                                                fontWeight = FontWeight.SemiBold,
                                                color = LocalPocketColors.current.Warn,
                                            )
                                            for (warning in uiState.partialWarnings) {
                                                Row(
                                                    verticalAlignment = Alignment.Top,
                                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                                ) {
                                                    Icon(
                                                        imageVector = Icons.Rounded.WarningAmber,
                                                        contentDescription = null,
                                                        tint = LocalPocketColors.current.Warn,
                                                        modifier = Modifier.size(14.dp),
                                                    )
                                                    Text(
                                                        text = warning,
                                                        style = MaterialTheme.typography.labelSmall,
                                                        color = LocalPocketColors.current.Text,
                                                    )
                                                }
                                            }
                                        }
                                    }
                                }
                            }

                            item(key = "bottom.spacer") {
                                Spacer(modifier = Modifier.height(16.dp))
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun InboxSectionHeader(
    title: String,
    icon: ImageVector,
    accent: Color,
    badgeText: String,
    testTag: String,
    trailingAction: (@Composable () -> Unit)? = null,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(top = 4.dp, start = 2.dp, end = 2.dp)
            .testTag(testTag),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween,
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Icon(
                imageVector = icon,
                contentDescription = null,
                tint = accent,
                modifier = Modifier.size(16.dp),
            )
            Text(
                text = title.uppercase(),
                style = MaterialTheme.typography.labelMedium,
                fontWeight = FontWeight.SemiBold,
                color = accent,
            )
        }
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Box(
                modifier = Modifier
                    .background(accent.copy(alpha = 0.14f), CircleShape)
                    .padding(horizontal = 8.dp, vertical = 2.dp),
            ) {
                Text(
                    text = badgeText,
                    style = MaterialTheme.typography.labelSmall,
                    fontWeight = FontWeight.Bold,
                    color = accent,
                )
            }
            trailingAction?.invoke()
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ApprovalTriageCard(
    item: AttentionApprovalItem,
    colorBadge: HostColorBadgeInfo? = null,
    isBusy: Boolean,
    isLocked: Boolean,
    onOpenSession: () -> Unit,
    onAllow: () -> Unit,
    onDeny: () -> Unit,
    onOpenDiff: (() -> Unit)? = null,
    modifier: Modifier = Modifier,
) {
    val canSwipe = item.canSwipeDecide && !isBusy && !isLocked
    val dismissState = rememberSwipeToDismissBoxState(
        confirmValueChange = { target ->
            when (target) {
                SwipeToDismissBoxValue.StartToEnd -> {
                    if (canSwipe) onAllow()
                    // Return false so the card snaps back with a spinner until the server confirms,
                    // keeping HTTP 409 / failures visible cleanly.
                    false
                }

                SwipeToDismissBoxValue.EndToStart -> {
                    if (canSwipe) onDeny()
                    false
                }

                SwipeToDismissBoxValue.Settled -> true
            }
        },
        positionalThreshold = { totalDistance -> totalDistance * 0.42f },
    )

    SwipeToDismissBox(
        state = dismissState,
        enableDismissFromStartToEnd = canSwipe,
        enableDismissFromEndToStart = canSwipe,
        modifier = modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(14.dp))
            .testTag("inbox.approvalSwipe.${item.sessionId}"),
        backgroundContent = {
            val dir = dismissState.dismissDirection
            val bgColor = when (dir) {
                SwipeToDismissBoxValue.StartToEnd -> LocalPocketColors.current.Ok
                SwipeToDismissBoxValue.EndToStart -> LocalPocketColors.current.Danger
                SwipeToDismissBoxValue.Settled -> LocalPocketColors.current.Elevated
            }
            val alignment = when (dir) {
                SwipeToDismissBoxValue.StartToEnd -> Alignment.CenterStart
                SwipeToDismissBoxValue.EndToStart -> Alignment.CenterEnd
                SwipeToDismissBoxValue.Settled -> Alignment.Center
            }
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .background(bgColor, RoundedCornerShape(14.dp))
                    .padding(horizontal = 20.dp),
                contentAlignment = alignment,
            ) {
                when (dir) {
                    SwipeToDismissBoxValue.StartToEnd -> Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.CheckCircle,
                            contentDescription = "Allow",
                            tint = Color.White,
                            modifier = Modifier.size(20.dp),
                        )
                        Text(
                            text = "Allow",
                            color = Color.White,
                            fontWeight = FontWeight.SemiBold,
                            style = MaterialTheme.typography.labelLarge,
                        )
                    }

                    SwipeToDismissBoxValue.EndToStart -> Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Text(
                            text = "Deny",
                            color = Color.White,
                            fontWeight = FontWeight.SemiBold,
                            style = MaterialTheme.typography.labelLarge,
                        )
                        Icon(
                            imageVector = Icons.Rounded.Cancel,
                            contentDescription = "Deny",
                            tint = Color.White,
                            modifier = Modifier.size(20.dp),
                        )
                    }

                    SwipeToDismissBoxValue.Settled -> Unit
                }
            }
        },
        content = {
            Surface(
                shape = RoundedCornerShape(14.dp),
                color = LocalPocketColors.current.Background,
                border = BorderStroke(1.dp, LocalPocketColors.current.Border),
                modifier = Modifier
                    .fillMaxWidth()
                    .clickable(enabled = !isBusy && !isLocked, onClick = onOpenSession)
                    .testTag("inbox.approvalRow.${item.sessionId}"),
            ) {
                Column(
                    modifier = Modifier.padding(14.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Box(
                            modifier = Modifier
                                .size(34.dp)
                                .background(LocalPocketColors.current.Danger.copy(alpha = 0.12f), CircleShape),
                            contentAlignment = Alignment.Center,
                        ) {
                            Icon(
                                imageVector = if (item.agentKind == NativeApprovalAgentKind.CODING) {
                                    Icons.Rounded.Memory
                                } else {
                                    Icons.Rounded.AutoAwesome
                                },
                                contentDescription = null,
                                tint = LocalPocketColors.current.Danger,
                                modifier = Modifier.size(18.dp),
                            )
                        }

                        Column(
                            modifier = Modifier.weight(1f),
                            verticalArrangement = Arrangement.spacedBy(2.dp),
                        ) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Text(
                                    text = item.title,
                                    style = MaterialTheme.typography.bodyMedium,
                                    fontWeight = FontWeight.SemiBold,
                                    color = LocalPocketColors.current.Text,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.weight(1f, fill = false),
                                )
                                if (colorBadge != null) {
                                    HostColorBadgePill(
                                        badge = colorBadge,
                                        isDarkSurface = false,
                                        compact = true,
                                    )
                                } else {
                                    item.hostLabel?.takeIf { it.isNotEmpty() }?.let { host ->
                                        Text(
                                            text = host,
                                            style = MaterialTheme.typography.labelSmall,
                                            color = LocalPocketColors.current.TextDim,
                                            modifier = Modifier
                                                .background(LocalPocketColors.current.Elevated, CircleShape)
                                                .padding(horizontal = 6.dp, vertical = 2.dp),
                                            maxLines = 1,
                                        )
                                    }
                                }
                            }
                            Text(
                                text = when {
                                    !item.canSwipeDecide ->
                                        "${item.agentKind.shortLabel} · Tap to answer in session"

                                    item.safePendingCount > 1 ->
                                        "${item.agentKind.shortLabel} · ${item.safePendingCount} pending · Swipe or tap"

                                    else ->
                                        "${item.agentKind.shortLabel} · Swipe right Allow / left Deny · Tap to inspect"
                                },
                                style = MaterialTheme.typography.labelSmall,
                                color = LocalPocketColors.current.TextDim,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }

                        if (isBusy) {
                            CircularProgressIndicator(
                                modifier = Modifier.size(18.dp),
                                strokeWidth = 2.dp,
                                color = LocalPocketColors.current.Accent,
                            )
                        } else {
                            Icon(
                                imageVector = Icons.Rounded.ChevronRight,
                                contentDescription = "Open session",
                                tint = LocalPocketColors.current.TextDim,
                                modifier = Modifier.size(18.dp),
                            )
                        }
                    }

                    if (item.canSwipeDecide) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            OutlinedButton(
                                onClick = onDeny,
                                enabled = canSwipe,
                                shape = RoundedCornerShape(10.dp),
                                border = BorderStroke(1.dp, LocalPocketColors.current.Danger.copy(alpha = 0.45f)),
                                contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                                modifier = Modifier
                                    .weight(1f)
                                    .height(36.dp)
                                    .testTag("inbox.approval.deny.${item.id}"),
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.Cancel,
                                    contentDescription = null,
                                    tint = LocalPocketColors.current.Danger,
                                    modifier = Modifier.size(15.dp),
                                )
                                Spacer(modifier = Modifier.width(6.dp))
                                Text(
                                    text = "Deny",
                                    style = MaterialTheme.typography.labelMedium,
                                    fontWeight = FontWeight.SemiBold,
                                    color = LocalPocketColors.current.Danger,
                                )
                            }

                            Button(
                                onClick = onAllow,
                                enabled = canSwipe,
                                shape = RoundedCornerShape(10.dp),
                                colors = ButtonDefaults.buttonColors(
                                    containerColor = LocalPocketColors.current.Ok,
                                    contentColor = Color.White,
                                ),
                                contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                                modifier = Modifier
                                    .weight(1f)
                                    .height(36.dp)
                                    .testTag("inbox.approval.allow.${item.id}"),
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.CheckCircle,
                                    contentDescription = null,
                                    tint = Color.White,
                                    modifier = Modifier.size(15.dp),
                                )
                                Spacer(modifier = Modifier.width(6.dp))
                                Text(
                                    text = "Allow",
                                    style = MaterialTheme.typography.labelMedium,
                                    fontWeight = FontWeight.SemiBold,
                                    color = Color.White,
                                )
                            }

                            if (onOpenDiff != null) {
                                OutlinedButton(
                                    onClick = onOpenDiff,
                                    enabled = !isBusy && !isLocked,
                                    shape = RoundedCornerShape(10.dp),
                                    border = BorderStroke(1.dp, LocalPocketColors.current.Border),
                                    contentPadding = PaddingValues(horizontal = 10.dp, vertical = 6.dp),
                                    modifier = Modifier
                                        .height(36.dp)
                                        .testTag("inbox.approval.diff.${item.sessionId}"),
                                ) {
                                    Icon(
                                        imageVector = Icons.Rounded.Code,
                                        contentDescription = null,
                                        tint = LocalPocketColors.current.Accent,
                                        modifier = Modifier.size(15.dp),
                                    )
                                    Spacer(modifier = Modifier.width(4.dp))
                                    Text(
                                        text = "Diff",
                                        style = MaterialTheme.typography.labelMedium,
                                        fontWeight = FontWeight.SemiBold,
                                        color = LocalPocketColors.current.Accent,
                                    )
                                }
                            }
                        }
                    } else if (onOpenDiff != null) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.End,
                        ) {
                            OutlinedButton(
                                onClick = onOpenDiff,
                                enabled = !isBusy && !isLocked,
                                shape = RoundedCornerShape(10.dp),
                                border = BorderStroke(1.dp, LocalPocketColors.current.Border),
                                contentPadding = PaddingValues(horizontal = 10.dp, vertical = 6.dp),
                                modifier = Modifier
                                    .height(34.dp)
                                    .testTag("inbox.approval.diff.${item.sessionId}"),
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.Code,
                                    contentDescription = null,
                                    tint = LocalPocketColors.current.Accent,
                                    modifier = Modifier.size(15.dp),
                                )
                                Spacer(modifier = Modifier.width(4.dp))
                                Text(
                                    text = "Review Diff",
                                    style = MaterialTheme.typography.labelSmall,
                                    fontWeight = FontWeight.SemiBold,
                                    color = LocalPocketColors.current.Accent,
                                )
                            }
                        }
                    }
                }
            }
        },
    )
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun CIFailureCard(
    item: AttentionCIFailureItem,
    isLocked: Boolean,
    isDismissing: Boolean,
    onSendFailure: () -> Unit,
    onDismiss: () -> Unit,
    onViewLogs: (() -> Unit)? = null,
    onOpenRoute: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val canSwipeDismiss = !isLocked && !isDismissing
    val dismissState = rememberSwipeToDismissBoxState(
        confirmValueChange = { target ->
            if (target == SwipeToDismissBoxValue.EndToStart && canSwipeDismiss) {
                onDismiss()
                false
            } else {
                target == SwipeToDismissBoxValue.Settled
            }
        },
        positionalThreshold = { totalDistance -> totalDistance * 0.42f },
    )

    SwipeToDismissBox(
        state = dismissState,
        enableDismissFromStartToEnd = false,
        enableDismissFromEndToStart = canSwipeDismiss,
        modifier = modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(14.dp))
            .testTag("inbox.ciSwipe.${item.watchId}"),
        backgroundContent = {
            val isEndToStart = dismissState.dismissDirection == SwipeToDismissBoxValue.EndToStart
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .background(
                        if (isEndToStart) LocalPocketColors.current.TextDim else LocalPocketColors.current.Elevated,
                        RoundedCornerShape(14.dp),
                    )
                    .padding(horizontal = 20.dp),
                contentAlignment = Alignment.CenterEnd,
            ) {
                if (isEndToStart) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Text(
                            text = "Dismiss",
                            color = Color.White,
                            fontWeight = FontWeight.SemiBold,
                            style = MaterialTheme.typography.labelLarge,
                        )
                        Icon(
                            imageVector = Icons.Rounded.Close,
                            contentDescription = "Dismiss",
                            tint = Color.White,
                            modifier = Modifier.size(18.dp),
                        )
                    }
                }
            }
        },
        content = {
            Surface(
                shape = RoundedCornerShape(14.dp),
                color = LocalPocketColors.current.Background,
                border = BorderStroke(1.dp, LocalPocketColors.current.Border),
                modifier = Modifier
                    .fillMaxWidth()
                    .testTag("inbox.ciRow.${item.watchId}"),
            ) {
                Column(
                    modifier = Modifier.padding(14.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Row(
                        verticalAlignment = Alignment.Top,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Cancel,
                            contentDescription = null,
                            tint = LocalPocketColors.current.Danger,
                            modifier = Modifier
                                .padding(top = 2.dp)
                                .size(18.dp),
                        )
                        Column(
                            modifier = Modifier.weight(1f),
                            verticalArrangement = Arrangement.spacedBy(3.dp),
                        ) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Text(
                                    text = item.repoName.ifEmpty { "CI Build" },
                                    style = MaterialTheme.typography.bodyMedium,
                                    fontWeight = FontWeight.SemiBold,
                                    color = LocalPocketColors.current.Text,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.weight(1f, fill = false),
                                )
                                item.buildKey?.takeIf { it.isNotEmpty() }?.let { key ->
                                    Text(
                                        text = key,
                                        style = MaterialTheme.typography.labelSmall,
                                        fontFamily = FontFamily.Monospace,
                                        fontWeight = FontWeight.SemiBold,
                                        color = LocalPocketColors.current.Danger,
                                        modifier = Modifier
                                            .background(LocalPocketColors.current.Danger.copy(alpha = 0.12f), CircleShape)
                                            .padding(horizontal = 6.dp, vertical = 2.dp),
                                        maxLines = 1,
                                    )
                                }
                                item.hostLabel?.takeIf { it.isNotEmpty() }?.let { host ->
                                    Text(
                                        text = host,
                                        style = MaterialTheme.typography.labelSmall,
                                        color = LocalPocketColors.current.TextDim,
                                        modifier = Modifier
                                            .background(LocalPocketColors.current.Elevated, CircleShape)
                                            .padding(horizontal = 6.dp, vertical = 2.dp),
                                        maxLines = 1,
                                    )
                                }
                            }
                            Text(
                                text = "${item.branch} · ${item.chatTitle}",
                                style = MaterialTheme.typography.labelSmall,
                                color = LocalPocketColors.current.TextDim,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                        IconButton(
                            onClick = onDismiss,
                            enabled = canSwipeDismiss,
                            modifier = Modifier
                                .size(28.dp)
                                .testTag("inbox.ci.dismiss.${item.watchId}")
                                .semantics { contentDescription = "Dismiss failed CI build ${item.repoName}" },
                        ) {
                            if (isDismissing) {
                                CircularProgressIndicator(
                                    modifier = Modifier.size(14.dp),
                                    strokeWidth = 2.dp,
                                    color = LocalPocketColors.current.TextDim,
                                )
                            } else {
                                Icon(
                                    imageVector = Icons.Rounded.Close,
                                    contentDescription = "Dismiss",
                                    tint = LocalPocketColors.current.TextDim,
                                    modifier = Modifier.size(16.dp),
                                )
                            }
                        }
                    }

            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                when (val sendState = item.sendState) {
                    AttentionCISendState.Idle -> {
                        Button(
                            onClick = onSendFailure,
                            enabled = !isLocked,
                            shape = RoundedCornerShape(10.dp),
                            colors = ButtonDefaults.buttonColors(
                                containerColor = LocalPocketColors.current.Accent,
                                contentColor = LocalPocketColors.current.OnAccent,
                            ),
                            contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                            modifier = Modifier
                                .height(36.dp)
                                .testTag("inbox.ci.sendFailure.${item.watchId}"),
                        ) {
                            Icon(
                                imageVector = Icons.AutoMirrored.Rounded.Send,
                                contentDescription = null,
                                modifier = Modifier.size(14.dp),
                            )
                            Spacer(modifier = Modifier.width(6.dp))
                            Text(
                                text = "Send failure to agent",
                                style = MaterialTheme.typography.labelMedium,
                                fontWeight = FontWeight.SemiBold,
                            )
                        }
                    }

                    AttentionCISendState.Sending -> {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            CircularProgressIndicator(
                                modifier = Modifier.size(14.dp),
                                strokeWidth = 2.dp,
                                color = LocalPocketColors.current.Accent,
                            )
                            Text(
                                text = "Sending logs…",
                                style = MaterialTheme.typography.labelSmall,
                                color = LocalPocketColors.current.TextDim,
                            )
                        }
                    }

                    is AttentionCISendState.Sent -> {
                        OutlinedButton(
                            onClick = { onOpenRoute(sendState.targetRoute) },
                            enabled = !isLocked,
                            shape = RoundedCornerShape(10.dp),
                            border = BorderStroke(1.dp, LocalPocketColors.current.Ok.copy(alpha = 0.45f)),
                            contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                            modifier = Modifier.height(36.dp),
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.CheckCircle,
                                contentDescription = null,
                                tint = LocalPocketColors.current.Ok,
                                modifier = Modifier.size(14.dp),
                            )
                            Spacer(modifier = Modifier.width(6.dp))
                            Text(
                                text = if (sendState.delivery == "queued") "Queued · Open" else "Sent · Open",
                                style = MaterialTheme.typography.labelMedium,
                                fontWeight = FontWeight.SemiBold,
                                color = LocalPocketColors.current.Ok,
                            )
                        }
                    }

                    is AttentionCISendState.Failed -> {
                        Column(
                            modifier = Modifier.weight(1f),
                            verticalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            Text(
                                text = sendState.message,
                                style = MaterialTheme.typography.labelSmall,
                                color = LocalPocketColors.current.Danger,
                            )
                            OutlinedButton(
                                onClick = onSendFailure,
                                enabled = !isLocked,
                                shape = RoundedCornerShape(10.dp),
                                contentPadding = PaddingValues(horizontal = 10.dp, vertical = 4.dp),
                                modifier = Modifier.height(32.dp),
                            ) {
                                Text(
                                    text = "Retry Send",
                                    style = MaterialTheme.typography.labelSmall,
                                    fontWeight = FontWeight.SemiBold,
                                    color = LocalPocketColors.current.Text,
                                )
                            }
                        }
                    }
                }

                Spacer(modifier = Modifier.weight(1f))

                if (onViewLogs != null) {
                    OutlinedButton(
                        onClick = onViewLogs,
                        enabled = !isLocked,
                        shape = RoundedCornerShape(10.dp),
                        border = BorderStroke(1.dp, LocalPocketColors.current.BorderStrong),
                        contentPadding = PaddingValues(horizontal = 10.dp, vertical = 6.dp),
                        modifier = Modifier
                            .height(36.dp)
                            .testTag("inbox.ci.viewLogs.${item.watchId}"),
                    ) {
                        Text(
                            text = "Logs",
                            style = MaterialTheme.typography.labelMedium,
                            fontWeight = FontWeight.Medium,
                            color = LocalPocketColors.current.Text,
                        )
                    }
                    Spacer(modifier = Modifier.width(6.dp))
                }

                OutlinedButton(
                    onClick = { onOpenRoute(item.chatRoute) },
                    enabled = !isLocked,
                    shape = RoundedCornerShape(10.dp),
                    border = BorderStroke(1.dp, LocalPocketColors.current.BorderStrong),
                    contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                    modifier = Modifier
                        .height(36.dp)
                        .testTag("inbox.ci.openSession.${item.watchId}"),
                ) {
                    Text(
                        text = "Open session",
                        style = MaterialTheme.typography.labelMedium,
                        fontWeight = FontWeight.Medium,
                        color = LocalPocketColors.current.Text,
                    )
                }
            }
        }
    }
        },
    )
}

@Composable
private fun DueReviewRow(
    review: AttentionDueReviewItem,
    enabled: Boolean,
    onClick: () -> Unit,
    onOpenNote: (() -> Unit)? = null,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(enabled = enabled, onClick = onClick)
            .padding(horizontal = 14.dp, vertical = 12.dp)
            .testTag("inbox.reviewRow.${review.path}"),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Box(
            modifier = Modifier
                .background(LocalPocketColors.current.Accent.copy(alpha = 0.12f), RoundedCornerShape(6.dp))
                .padding(horizontal = 7.dp, vertical = 4.dp),
        ) {
            Text(
                text = "L${review.clampedMastery}",
                style = MaterialTheme.typography.labelSmall,
                fontFamily = FontFamily.Monospace,
                fontWeight = FontWeight.Bold,
                color = LocalPocketColors.current.Accent,
            )
        }
        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            Text(
                text = review.title,
                style = MaterialTheme.typography.bodyMedium,
                fontWeight = FontWeight.Medium,
                color = LocalPocketColors.current.Text,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                if (review.trackTitle.isNotEmpty()) {
                    Text(
                        text = review.trackTitle,
                        style = MaterialTheme.typography.labelSmall,
                        color = LocalPocketColors.current.TextDim,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Text(
                        text = "·",
                        style = MaterialTheme.typography.labelSmall,
                        color = LocalPocketColors.current.TextDim,
                    )
                }
                Text(
                    text = if (review.clampedOverdueDays > 0) "${review.clampedOverdueDays}d overdue" else "Due today",
                    style = MaterialTheme.typography.labelSmall,
                    fontWeight = FontWeight.SemiBold,
                    color = if (review.clampedOverdueDays > 0) LocalPocketColors.current.Warn else LocalPocketColors.current.Accent,
                )
            }
        }
        if (onOpenNote != null) {
            IconButton(
                onClick = onOpenNote,
                enabled = enabled,
                modifier = Modifier.size(32.dp),
            ) {
                Icon(
                    imageVector = Icons.Rounded.NorthEast,
                    contentDescription = "Open note",
                    tint = LocalPocketColors.current.TextDim,
                    modifier = Modifier.size(16.dp),
                )
            }
        } else {
            Icon(
                imageVector = Icons.Rounded.ChevronRight,
                contentDescription = null,
                tint = LocalPocketColors.current.TextDim,
                modifier = Modifier.size(18.dp),
            )
        }
    }
}

@Composable
private fun DigestCheckboxRow(
    item: AttentionDigestCheckboxItem,
    isToggling: Boolean,
    enabled: Boolean,
    onClick: () -> Unit,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(enabled = enabled, role = Role.Checkbox, onClick = onClick)
            .padding(horizontal = 14.dp, vertical = 11.dp)
            .testTag("inbox.digest.checkbox.${item.line}")
            .semantics {
                contentDescription = "${item.label}, ${if (item.checked) "checked" else "unchecked"}"
            },
        verticalAlignment = Alignment.Top,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Box(
            modifier = Modifier
                .padding(top = 1.dp)
                .size(22.dp),
            contentAlignment = Alignment.Center,
        ) {
            if (isToggling) {
                CircularProgressIndicator(
                    modifier = Modifier.size(16.dp),
                    strokeWidth = 2.dp,
                    color = LocalPocketColors.current.Accent,
                )
            } else {
                Icon(
                    imageVector = if (item.checked) Icons.Rounded.CheckBox else Icons.Rounded.CheckBoxOutlineBlank,
                    contentDescription = null,
                    tint = if (item.checked) LocalPocketColors.current.Ok else LocalPocketColors.current.TextDim,
                    modifier = Modifier.size(22.dp),
                )
            }
        }
        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(3.dp),
        ) {
            Text(
                text = item.label,
                style = MaterialTheme.typography.bodyMedium,
                color = if (item.checked) LocalPocketColors.current.TextDim else LocalPocketColors.current.Text,
                textDecoration = if (item.checked) TextDecoration.LineThrough else TextDecoration.None,
            )
            item.section?.takeIf { it.isNotEmpty() }?.let { section ->
                Text(
                    text = section,
                    style = MaterialTheme.typography.labelSmall,
                    color = LocalPocketColors.current.TextDim,
                    modifier = Modifier
                        .background(LocalPocketColors.current.Elevated, CircleShape)
                        .padding(horizontal = 7.dp, vertical = 2.dp),
                )
            }
        }
    }
}
