package com.shifamily.pocketagent.ui.fastpath

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.pager.HorizontalPager
import androidx.compose.foundation.pager.rememberPagerState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.automirrored.rounded.OpenInNew
import androidx.compose.material.icons.rounded.Add
import androidx.compose.material.icons.rounded.AutoAwesome
import androidx.compose.material.icons.rounded.Bolt
import androidx.compose.material.icons.rounded.Build
import androidx.compose.material.icons.rounded.ChatBubbleOutline
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.Description
import androidx.compose.material.icons.rounded.Difference
import androidx.compose.material.icons.rounded.ExpandLess
import androidx.compose.material.icons.rounded.ExpandMore
import androidx.compose.material.icons.rounded.FindInPage
import androidx.compose.material.icons.rounded.Inbox
import androidx.compose.material.icons.rounded.Language
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.Search
import androidx.compose.material.icons.rounded.StopCircle
import androidx.compose.material.icons.rounded.Terminal
import androidx.compose.material.icons.rounded.Timer
import androidx.compose.material.icons.rounded.VerifiedUser
import androidx.compose.material.icons.rounded.WarningAmber
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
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
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.shifamily.pocketagent.core.AppLockPolicy
import com.shifamily.pocketagent.core.AttentionApprovalActionOutcome
import com.shifamily.pocketagent.core.DeviceLayoutKind
import com.shifamily.pocketagent.core.DeviceLayoutProfile
import com.shifamily.pocketagent.core.DiffViewerOpenRequest
import com.shifamily.pocketagent.core.FastPathRouteBuilder
import com.shifamily.pocketagent.core.FastPathTargetSelection
import com.shifamily.pocketagent.core.FleetHostItem
import com.shifamily.pocketagent.core.HostColorTag
import com.shifamily.pocketagent.core.HostColorTagResolver
import com.shifamily.pocketagent.core.MissionControlBuckets
import com.shifamily.pocketagent.core.MissionControlCard
import com.shifamily.pocketagent.core.MissionControlCardKind
import com.shifamily.pocketagent.core.MissionControlColumn
import com.shifamily.pocketagent.core.NativeBrowserOpenRequest
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.NativeMissionControlStore
import com.shifamily.pocketagent.core.NativeSessionLaunchKind
import com.shifamily.pocketagent.core.ServerKind
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.core.WebViewHandoffReason
import com.shifamily.pocketagent.ui.browser.NativeBrowserHelpInlineCard
import com.shifamily.pocketagent.ui.chrome.HostColorBadgePill
import com.shifamily.pocketagent.ui.chrome.composeColor
import com.shifamily.pocketagent.ui.theme.PocketColors
import com.shifamily.pocketagent.ui.theme.LocalPocketColors
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * Pure Compose 120 Hz Agent Mission Control Kanban board (`PA-406`, mirroring iOS PA-393).
 *
 * Groups live coding sessions, PTY terminals, and Pocket Agent chats across standalone and Hub hosts:
 * - **Needs You**: pending tool approvals pinned at top with scrollable full tool input,
 *   rendered `approvalId` binding, and inline explicit **Allow / Deny** (zero timers, never
 *   auto-approves, HTTP 409 -> Full View).
 * - **Running**: active turns with live 1-second elapsed timer & model badge.
 * - **Idle / Recent**: finished unread turns, live idle agents, and recent chats.
 *
 * Adaptive layout:
 * - **Phone / Closed Fold** (`< 720dp`): segmented column tabs + swipeable `HorizontalPager`.
 * - **Tablet / Unfolded Fold** (`>= 720dp`): 3-column horizontal Kanban board.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun NativeMissionControlScreen(
    missionStore: NativeMissionControlStore,
    profile: ServerProfile,
    knownHosts: List<FleetHostItem> = emptyList(),
    layoutProfile: DeviceLayoutProfile,
    useNativeTerminal: Boolean = true,
    isLocked: Boolean,
    onBackToHome: () -> Unit,
    onOpenNativeTarget: (FastPathTargetSelection) -> Unit,
    onOpenWebRoute: (String, WebViewHandoffReason) -> Unit,
    onOpenDiffViewer: (DiffViewerOpenRequest) -> Unit,
    onOpenNewSession: (NativeSessionLaunchKind, String?) -> Unit,
    onOpenBrowser: ((NativeBrowserOpenRequest) -> Unit)? = null,
    embeddedInWideShell: Boolean = false,
    refreshToken: Int = 0,
    onHaptic: (NativeHapticStyle) -> Unit = {},
    modifier: Modifier = Modifier,
) {
    val state by missionStore.state.collectAsState()
    val scope = rememberCoroutineScope()
    val isWideBoard = layoutProfile.windowWidthDp >= 720 ||
        layoutProfile.layoutKind == DeviceLayoutKind.TABLET ||
        layoutProfile.layoutKind == DeviceLayoutKind.FOLD_OPEN ||
        layoutProfile.layoutKind == DeviceLayoutKind.FOLD_HALF_OPENED_BOOK

    val columns = MissionControlColumn.entries
    val pagerState = rememberPagerState(initialPage = 0, pageCount = { columns.size })
    var didAutoSelectInitialColumn by remember(profile.id) { mutableStateOf(false) }
    var showSearchBar by remember { mutableStateOf(false) }
    var showNewMenu by remember { mutableStateOf(false) }
    /** Keyed by `card.approvalBindingKey` so a swapped approval starts collapsed and requires inspection. */
    var expandedApprovalKeys by remember { mutableStateOf(setOf<String>()) }
    var cardPendingStop by remember { mutableStateOf<MissionControlCard?>(null) }

    BackHandler(enabled = !isLocked) {
        onBackToHome()
    }

    // Initial load + 5s silent polling while unlocked.
    LaunchedEffect(profile.id, isLocked) {
        if (isLocked || !AppLockPolicy.allowsMissionControlPresentation(isLocked = isLocked)) {
            cardPendingStop = null
            expandedApprovalKeys = emptySet()
            missionStore.clearAll()
            return@LaunchedEffect
        }
        missionStore.refresh(profile = profile, knownHosts = knownHosts)
        if (!didAutoSelectInitialColumn) {
            val preferredIdx = columns.indexOf(missionStore.currentState.buckets.preferredInitialColumn)
                .coerceIn(0, columns.lastIndex)
            pagerState.scrollToPage(preferredIdx)
            didAutoSelectInitialColumn = true
        }
        while (true) {
            delay(5_000L)
            if (isLocked) break
            missionStore.refresh(profile = profile, knownHosts = knownHosts, silent = true)
        }
    }

    LaunchedEffect(refreshToken) {
        if (refreshToken > 0 && !isLocked && AppLockPolicy.allowsMissionControlPresentation(isLocked = false)) {
            missionStore.refresh(profile = profile, knownHosts = knownHosts)
        }
    }

    // Prune expanded keys when approvals resolve or rotate.
    LaunchedEffect(state.allCards) {
        val activeKeys = state.allCards.mapNotNull { it.approvalBindingKey }.toSet()
        expandedApprovalKeys = expandedApprovalKeys.intersect(activeKeys)
    }

    DisposableEffect(Unit) {
        onDispose { expandedApprovalKeys = emptySet() }
    }

    val buckets = state.buckets
    val fullWebAgentsRoute = remember(profile.kind, state.selectedHostFilterId) {
        FastPathRouteBuilder.agentsHash(serverKind = profile.kind, hostId = state.selectedHostFilterId)
    }

    // Single 1s ticker only when at least one card is actively running.
    val hasRunningCards = buckets.running.isNotEmpty()
    var runningTickNowMs by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(hasRunningCards, isLocked) {
        if (!hasRunningCards || isLocked) return@LaunchedEffect
        while (true) {
            runningTickNowMs = System.currentTimeMillis()
            delay(1_000L)
        }
    }

    fun openCard(card: MissionControlCard) {
        onHaptic(NativeHapticStyle.SELECTION)
        val chatTarget = card.nativeChatTarget
        val termTarget = if (useNativeTerminal) card.nativeTerminalTarget else null
        when {
            chatTarget != null -> onOpenNativeTarget(chatTarget)
            termTarget != null -> onOpenNativeTarget(termTarget)
            else -> onOpenWebRoute(
                card.fullWebHashRoute,
                if (card.kind == MissionControlCardKind.TERMINAL_SESSION) {
                    WebViewHandoffReason.TERMINAL
                } else {
                    WebViewHandoffReason.FULL_WEB_VIEW
                },
            )
        }
    }

    Column(
        modifier = modifier
            .fillMaxSize()
            .background(LocalPocketColors.current.Elevated)
            .testTag("missionControl.root"),
    ) {
        // Top toolbar (hidden inside wide tablet shell unified toolbar)
        if (!embeddedInWideShell) {
            Surface(
                color = LocalPocketColors.current.Background,
                modifier = Modifier
                    .fillMaxWidth()
                    .testTag("missionControl.toolbar"),
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 8.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    IconButton(
                        onClick = {
                            onHaptic(NativeHapticStyle.LIGHT)
                            onBackToHome()
                        },
                        modifier = Modifier
                            .size(38.dp)
                            .testTag("missionControl.backHomeButton"),
                    ) {
                        Icon(
                            imageVector = Icons.AutoMirrored.Rounded.ArrowBack,
                            contentDescription = "Back to Home",
                            tint = LocalPocketColors.current.Text,
                        )
                    }

                    Text(
                        text = if (isWideBoard) "Mission Control" else "Agents",
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.SemiBold,
                        color = LocalPocketColors.current.Text,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f),
                    )

                    IconButton(
                        onClick = {
                            showSearchBar = !showSearchBar
                            if (!showSearchBar) missionStore.setSearchQuery("")
                        },
                        modifier = Modifier
                            .size(36.dp)
                            .testTag("missionControl.searchToggleButton"),
                    ) {
                        Icon(
                            imageVector = if (showSearchBar) Icons.Rounded.Close else Icons.Rounded.Search,
                            contentDescription = "Filter agents",
                            tint = LocalPocketColors.current.Text,
                        )
                    }

                    Box {
                        IconButton(
                            onClick = { showNewMenu = true },
                            enabled = !isLocked,
                            modifier = Modifier
                                .size(36.dp)
                                .testTag("missionControl.newSessionMenu")
                                .semantics { contentDescription = "New Session or Chat" },
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.Add,
                                contentDescription = "New Session or Chat",
                                tint = LocalPocketColors.current.Accent,
                            )
                        }
                        DropdownMenu(
                            expanded = showNewMenu,
                            onDismissRequest = { showNewMenu = false },
                        ) {
                            DropdownMenuItem(
                                leadingIcon = { Icon(Icons.Rounded.Terminal, contentDescription = null) },
                                text = { Text("New Coding Session") },
                                onClick = {
                                    showNewMenu = false
                                    onOpenNewSession(NativeSessionLaunchKind.CODING_SESSION, state.selectedHostFilterId)
                                },
                                modifier = Modifier.testTag("missionControl.menu.newSession"),
                            )
                            DropdownMenuItem(
                                leadingIcon = { Icon(Icons.Rounded.AutoAwesome, contentDescription = null) },
                                text = { Text("New Pocket Agent Chat") },
                                onClick = {
                                    showNewMenu = false
                                    onOpenNewSession(NativeSessionLaunchKind.POCKET_AGENT, state.selectedHostFilterId)
                                },
                                modifier = Modifier.testTag("missionControl.menu.newChat"),
                            )
                        }
                    }

                    IconButton(
                        onClick = {
                            onHaptic(NativeHapticStyle.LIGHT)
                            scope.launch { missionStore.refresh(profile = profile, knownHosts = knownHosts) }
                        },
                        enabled = !state.isLoading && !isLocked,
                        modifier = Modifier
                            .size(36.dp)
                            .testTag("missionControl.refreshButton"),
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Refresh,
                            contentDescription = "Refresh Mission Control",
                            tint = LocalPocketColors.current.Text,
                        )
                    }

                    OutlinedButton(
                        onClick = {
                            onHaptic(NativeHapticStyle.LIGHT)
                            onOpenWebRoute(fullWebAgentsRoute, WebViewHandoffReason.FULL_WEB_VIEW)
                        },
                        shape = RoundedCornerShape(10.dp),
                        border = BorderStroke(1.dp, LocalPocketColors.current.BorderStrong),
                        contentPadding = PaddingValues(horizontal = 10.dp, vertical = 4.dp),
                        modifier = Modifier
                            .height(34.dp)
                            .testTag("missionControl.fullWebButton")
                            .semantics { contentDescription = "Open Full Web Agents View" },
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Language,
                            contentDescription = null,
                            tint = LocalPocketColors.current.Accent,
                            modifier = Modifier.size(14.dp),
                        )
                        Spacer(Modifier.width(4.dp))
                        Text(
                            text = if (isWideBoard) "Full Web" else "Web",
                            style = MaterialTheme.typography.labelMedium,
                            fontWeight = FontWeight.SemiBold,
                            color = LocalPocketColors.current.Accent,
                            maxLines = 1,
                        )
                    }
                }
            }
            HorizontalDivider(color = LocalPocketColors.current.Border)
        }

        if (showSearchBar) {
            Surface(color = LocalPocketColors.current.Background, modifier = Modifier.fillMaxWidth()) {
                OutlinedTextField(
                    value = state.searchQuery,
                    onValueChange = { missionStore.setSearchQuery(it) },
                    placeholder = { Text("Filter agents, projects, models…", maxLines = 1) },
                    singleLine = true,
                    leadingIcon = {
                        Icon(
                            imageVector = Icons.Rounded.Search,
                            contentDescription = null,
                            tint = LocalPocketColors.current.TextDim,
                            modifier = Modifier.size(18.dp),
                        )
                    },
                    trailingIcon = {
                        if (state.searchQuery.isNotEmpty()) {
                            IconButton(onClick = { missionStore.setSearchQuery("") }) {
                                Icon(Icons.Rounded.Close, contentDescription = "Clear filter", modifier = Modifier.size(16.dp))
                            }
                        }
                    },
                    shape = RoundedCornerShape(10.dp),
                    colors = OutlinedTextFieldDefaults.colors(
                        focusedBorderColor = LocalPocketColors.current.Accent,
                        unfocusedBorderColor = LocalPocketColors.current.Border,
                    ),
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 12.dp, vertical = 8.dp)
                        .testTag("missionControl.searchField"),
                )
            }
            HorizontalDivider(color = LocalPocketColors.current.Border)
        }

        // Wide summary chip strip
        if (isWideBoard) {
            Surface(color = LocalPocketColors.current.Background, modifier = Modifier.fillMaxWidth()) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 14.dp, vertical = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    SummaryChip(buckets.needsYou.size, "Needs You", LocalPocketColors.current.Warn, "missionControl.summary.needsYou")
                    SummaryChip(buckets.running.size, "Running", LocalPocketColors.current.Accent, "missionControl.summary.running")
                    SummaryChip(buckets.idleRecent.size, "Idle", LocalPocketColors.current.Ok, "missionControl.summary.idle")
                    Spacer(Modifier.weight(1f))
                    if (state.isLoading) {
                        CircularProgressIndicator(
                            modifier = Modifier.size(16.dp),
                            strokeWidth = 2.dp,
                            color = LocalPocketColors.current.Accent,
                        )
                    }
                }
            }
            HorizontalDivider(color = LocalPocketColors.current.Border)
        }

        // Hub host filter strip
        if (profile.kind == ServerKind.HUB && state.hosts.isNotEmpty()) {
            Surface(color = LocalPocketColors.current.Background, modifier = Modifier.fillMaxWidth()) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState())
                        .padding(horizontal = 14.dp, vertical = 8.dp)
                        .testTag("missionControl.hostFilterStrip"),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    HostFilterPill(
                        title = "All Hosts",
                        hostId = null,
                        tag = null,
                        online = true,
                        selected = state.selectedHostFilterId == null,
                        onClick = {
                            onHaptic(NativeHapticStyle.SELECTION)
                            missionStore.setSelectedHostFilterId(null)
                        },
                    )
                    state.hosts.filter { it.enabled }.forEach { host ->
                        HostFilterPill(
                            title = host.label,
                            hostId = host.id,
                            tag = profile.hostColorTags[host.id],
                            online = host.online,
                            selected = state.selectedHostFilterId == host.id,
                            onClick = {
                                onHaptic(NativeHapticStyle.SELECTION)
                                missionStore.setSelectedHostFilterId(host.id)
                            },
                        )
                    }
                }
            }
            HorizontalDivider(color = LocalPocketColors.current.Border)
        }

        // Error banner
        val err = state.errorMessage
        if (!err.isNullOrBlank() && !state.requiresWebLogin) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(LocalPocketColors.current.Warn.copy(alpha = 0.10f))
                    .padding(horizontal = 14.dp, vertical = 8.dp)
                    .testTag("missionControl.errorBanner"),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(
                    imageVector = Icons.Rounded.WarningAmber,
                    contentDescription = null,
                    tint = LocalPocketColors.current.Warn,
                    modifier = Modifier.size(16.dp),
                )
                Text(
                    text = err,
                    style = MaterialTheme.typography.labelSmall,
                    color = LocalPocketColors.current.Text,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                Text(
                    text = "Full Web",
                    style = MaterialTheme.typography.labelSmall,
                    fontWeight = FontWeight.SemiBold,
                    color = LocalPocketColors.current.Accent,
                    modifier = Modifier.clickable {
                        onOpenWebRoute(fullWebAgentsRoute, WebViewHandoffReason.FULL_WEB_VIEW)
                    },
                )
            }
        }

        // Partial-source warnings banner (e.g. one host offline or only /api/sessions failed)
        if (state.partialWarnings.isNotEmpty() && !state.requiresWebLogin) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(LocalPocketColors.current.Warn.copy(alpha = 0.14f))
                    .padding(horizontal = 14.dp, vertical = 8.dp)
                    .testTag("missionControl.partialWarningsBanner"),
                verticalAlignment = Alignment.Top,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(
                    imageVector = Icons.Rounded.WarningAmber,
                    contentDescription = "Partial data warning",
                    tint = LocalPocketColors.current.Warn,
                    modifier = Modifier
                        .padding(top = 1.dp)
                        .size(16.dp),
                )
                Column(
                    modifier = Modifier.weight(1f),
                    verticalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    state.partialWarnings.forEach { warning ->
                        Text(
                            text = warning,
                            style = MaterialTheme.typography.labelSmall,
                            color = LocalPocketColors.current.Text,
                        )
                    }
                }
                Text(
                    text = "Retry",
                    style = MaterialTheme.typography.labelSmall,
                    fontWeight = FontWeight.SemiBold,
                    color = LocalPocketColors.current.Accent,
                    modifier = Modifier
                        .clickable(enabled = !state.isLoading && !isLocked) {
                            onHaptic(NativeHapticStyle.LIGHT)
                            scope.launch { missionStore.refresh(profile = profile, knownHosts = knownHosts) }
                        }
                        .testTag("missionControl.partialWarningsRetry"),
                )
            }
            HorizontalDivider(color = LocalPocketColors.current.Warn.copy(alpha = 0.25f))
        }

        // Adaptive board body
        if (isWideBoard) {
            Row(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth()
                    .padding(12.dp)
                    .testTag("missionControl.wideBoard"),
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                columns.forEach { column ->
                    Surface(
                        shape = RoundedCornerShape(14.dp),
                        color = LocalPocketColors.current.Background.copy(alpha = 0.65f),
                        border = BorderStroke(1.dp, LocalPocketColors.current.Border),
                        modifier = Modifier
                            .weight(1f)
                            .fillMaxHeight()
                            .testTag("missionControl.column.${column.wireValue}"),
                    ) {
                        ColumnBody(
                            column = column,
                            cards = buckets.cardsFor(column),
                            showColumnHeader = true,
                            isLoading = state.isLoading,
                            hasLoadedOnce = state.hasLoadedOnce,
                            hasIncompleteSources = state.hasIncompleteSources,
                            inFlightCardIds = state.inFlightCardIds,
                            profile = profile,
                            isLocked = isLocked,
                            nowMs = runningTickNowMs,
                            expandedApprovalKeys = expandedApprovalKeys,
                            onToggleExpandApproval = { key ->
                                onHaptic(NativeHapticStyle.SELECTION)
                                expandedApprovalKeys = if (key in expandedApprovalKeys) {
                                    expandedApprovalKeys - key
                                } else {
                                    expandedApprovalKeys + key
                                }
                            },
                            onRefresh = {
                                if (!isLocked) {
                                    onHaptic(NativeHapticStyle.LIGHT)
                                    scope.launch { missionStore.refresh(profile = profile, knownHosts = knownHosts) }
                                }
                            },
                            onOpenCard = ::openCard,
                            onOpenDiff = { req ->
                                onHaptic(NativeHapticStyle.LIGHT)
                                onOpenDiffViewer(req)
                            },
                            onOpenBrowser = { req ->
                                onHaptic(NativeHapticStyle.LIGHT)
                                if (onOpenBrowser != null) {
                                    onOpenBrowser(req)
                                } else {
                                    onOpenWebRoute(req.fullWebHashRoute, WebViewHandoffReason.FULL_WEB_VIEW)
                                }
                            },
                            onRequestStop = { card ->
                                onHaptic(NativeHapticStyle.LIGHT)
                                cardPendingStop = card
                            },
                            onResolveApproval = { card, renderedApprovalId, allow, isExpanded ->
                                onHaptic(if (allow) NativeHapticStyle.SUCCESS else NativeHapticStyle.WARNING)
                                scope.launch {
                                    val outcome = missionStore.resolveApproval(
                                        cardId = card.id,
                                        expectedApprovalId = renderedApprovalId,
                                        allow = allow,
                                        explicitUserAction = true,
                                        isInputExpanded = isExpanded,
                                        profile = profile,
                                    )
                                    if (outcome is AttentionApprovalActionOutcome.RequiresInApp) {
                                        onOpenWebRoute(outcome.route, WebViewHandoffReason.FULL_WEB_VIEW)
                                    }
                                }
                            },
                            onOpenFullView = { route ->
                                onOpenWebRoute(route, WebViewHandoffReason.FULL_WEB_VIEW)
                            },
                        )
                    }
                }
            }
        } else {
            // Compact: segmented column tabs + swipeable HorizontalPager
            Column(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth(),
            ) {
                Surface(
                    shape = RoundedCornerShape(11.dp),
                    color = LocalPocketColors.current.Border.copy(alpha = 0.55f),
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 12.dp, vertical = 8.dp),
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(4.dp),
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        columns.forEachIndexed { idx, column ->
                            val selected = pagerState.currentPage == idx
                            val count = buckets.cardsFor(column).size
                            val accent = columnAccentColor(column)
                            Surface(
                                onClick = {
                                    onHaptic(NativeHapticStyle.SELECTION)
                                    scope.launch { pagerState.animateScrollToPage(idx) }
                                },
                                shape = RoundedCornerShape(8.dp),
                                color = if (selected) LocalPocketColors.current.Background else Color.Transparent,
                                shadowElevation = if (selected) 1.dp else 0.dp,
                                modifier = Modifier
                                    .weight(1f)
                                    .testTag("missionControl.segment.${column.wireValue}"),
                            ) {
                                Row(
                                    modifier = Modifier.padding(vertical = 8.dp, horizontal = 4.dp),
                                    horizontalArrangement = Arrangement.Center,
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Box(
                                        modifier = Modifier
                                            .size(7.dp)
                                            .background(accent, CircleShape),
                                    )
                                    Spacer(Modifier.width(4.dp))
                                    Text(
                                        text = column.compactTitle,
                                        style = MaterialTheme.typography.labelSmall,
                                        fontWeight = if (selected) FontWeight.Bold else FontWeight.Medium,
                                        color = if (selected) LocalPocketColors.current.Text else LocalPocketColors.current.TextDim,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    Spacer(Modifier.width(4.dp))
                                    Surface(
                                        shape = CircleShape,
                                        color = if (selected) accent.copy(alpha = 0.18f) else LocalPocketColors.current.Border,
                                    ) {
                                        Text(
                                            text = count.toString(),
                                            fontSize = 10.sp,
                                            fontWeight = FontWeight.Bold,
                                            fontFamily = FontFamily.Monospace,
                                            color = if (selected) accent else LocalPocketColors.current.TextDim,
                                            modifier = Modifier.padding(horizontal = 5.dp, vertical = 1.dp),
                                        )
                                    }
                                }
                            }
                        }
                    }
                }

                HorizontalPager(
                    state = pagerState,
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxWidth()
                        .testTag("missionControl.compactPager"),
                ) { page ->
                    val column = columns[page]
                    ColumnBody(
                        column = column,
                        cards = buckets.cardsFor(column),
                        showColumnHeader = false,
                        isLoading = state.isLoading,
                        hasLoadedOnce = state.hasLoadedOnce,
                        hasIncompleteSources = state.hasIncompleteSources,
                        inFlightCardIds = state.inFlightCardIds,
                        profile = profile,
                        isLocked = isLocked,
                        nowMs = runningTickNowMs,
                        expandedApprovalKeys = expandedApprovalKeys,
                        onToggleExpandApproval = { key ->
                            onHaptic(NativeHapticStyle.SELECTION)
                            expandedApprovalKeys = if (key in expandedApprovalKeys) {
                                expandedApprovalKeys - key
                            } else {
                                expandedApprovalKeys + key
                            }
                        },
                        onRefresh = {
                            if (!isLocked) {
                                onHaptic(NativeHapticStyle.LIGHT)
                                scope.launch { missionStore.refresh(profile = profile, knownHosts = knownHosts) }
                            }
                        },
                        onOpenCard = ::openCard,
                        onOpenDiff = { req ->
                            onHaptic(NativeHapticStyle.LIGHT)
                            onOpenDiffViewer(req)
                        },
                        onOpenBrowser = { req ->
                            onHaptic(NativeHapticStyle.LIGHT)
                            if (onOpenBrowser != null) {
                                onOpenBrowser(req)
                            } else {
                                onOpenWebRoute(req.fullWebHashRoute, WebViewHandoffReason.FULL_WEB_VIEW)
                            }
                        },
                        onRequestStop = { card ->
                            onHaptic(NativeHapticStyle.LIGHT)
                            cardPendingStop = card
                        },
                        onResolveApproval = { card, renderedApprovalId, allow, isExpanded ->
                            onHaptic(if (allow) NativeHapticStyle.SUCCESS else NativeHapticStyle.WARNING)
                            scope.launch {
                                val outcome = missionStore.resolveApproval(
                                    cardId = card.id,
                                    expectedApprovalId = renderedApprovalId,
                                    allow = allow,
                                    explicitUserAction = true,
                                    isInputExpanded = isExpanded,
                                    profile = profile,
                                )
                                if (outcome is AttentionApprovalActionOutcome.RequiresInApp) {
                                    onOpenWebRoute(outcome.route, WebViewHandoffReason.FULL_WEB_VIEW)
                                }
                            }
                        },
                        onOpenFullView = { route ->
                            onOpenWebRoute(route, WebViewHandoffReason.FULL_WEB_VIEW)
                        },
                    )
                }
            }
        }
    }

    // Explicit Stop / Detach / Interrupt confirmation dialog
    val stopCard = cardPendingStop
    if (stopCard != null && !isLocked) {
        AlertDialog(
            onDismissRequest = { cardPendingStop = null },
            title = { Text("${stopCard.stopVerb} \"${stopCard.displayTitle}\"?") },
            text = {
                Text(
                    when {
                        stopCard.kind == MissionControlCardKind.POCKET_AGENT ->
                            "This interrupts the current Pocket Agent turn. Conversation history stays saved."
                        stopCard.kind == MissionControlCardKind.TERMINAL_SESSION && stopCard.adopted ->
                            "Detaches PocketAgent from the tmux pane. The underlying tmux session keeps running."
                        else ->
                            "The running process will be stopped. Transcript history remains saved."
                    },
                )
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        cardPendingStop = null
                        onHaptic(NativeHapticStyle.WARNING)
                        scope.launch {
                            missionStore.stopCard(
                                cardId = stopCard.id,
                                confirmedByUser = true,
                                profile = profile,
                            )
                        }
                    },
                    modifier = Modifier.testTag("missionControl.confirmStopButton"),
                ) {
                    Text(stopCard.stopVerb, color = LocalPocketColors.current.Danger, fontWeight = FontWeight.SemiBold)
                }
            },
            dismissButton = {
                TextButton(onClick = { cardPendingStop = null }) {
                    Text("Cancel")
                }
            },
        )
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ColumnBody(
    column: MissionControlColumn,
    cards: List<MissionControlCard>,
    showColumnHeader: Boolean,
    isLoading: Boolean,
    hasLoadedOnce: Boolean,
    hasIncompleteSources: Boolean,
    inFlightCardIds: Set<String>,
    profile: ServerProfile,
    isLocked: Boolean,
    nowMs: Long,
    expandedApprovalKeys: Set<String>,
    onToggleExpandApproval: (String) -> Unit,
    onRefresh: () -> Unit,
    onOpenCard: (MissionControlCard) -> Unit,
    onOpenDiff: (DiffViewerOpenRequest) -> Unit,
    onOpenBrowser: (NativeBrowserOpenRequest) -> Unit,
    onRequestStop: (MissionControlCard) -> Unit,
    onResolveApproval: (MissionControlCard, String, Boolean, Boolean) -> Unit,
    onOpenFullView: (String) -> Unit,
) {
    Column(modifier = Modifier.fillMaxSize()) {
        if (showColumnHeader) {
            val accent = columnAccentColor(column)
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(LocalPocketColors.current.Background)
                    .padding(horizontal = 12.dp, vertical = 10.dp),
                verticalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(7.dp),
                ) {
                    Box(
                        modifier = Modifier
                            .size(9.dp)
                            .background(accent, CircleShape),
                    )
                    Text(
                        text = column.title,
                        style = MaterialTheme.typography.titleSmall,
                        fontWeight = FontWeight.Bold,
                        color = LocalPocketColors.current.Text,
                    )
                    Surface(shape = CircleShape, color = accent.copy(alpha = 0.14f)) {
                        Text(
                            text = cards.size.toString(),
                            style = MaterialTheme.typography.labelSmall,
                            fontWeight = FontWeight.Bold,
                            fontFamily = FontFamily.Monospace,
                            color = accent,
                            modifier = Modifier.padding(horizontal = 7.dp, vertical = 2.dp),
                        )
                    }
                }
                Text(
                    text = column.subtitle,
                    style = MaterialTheme.typography.labelSmall,
                    color = LocalPocketColors.current.TextDim,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            HorizontalDivider(color = LocalPocketColors.current.Border)
        }

        PullToRefreshBox(
            isRefreshing = isLoading,
            onRefresh = onRefresh,
            modifier = Modifier
                .weight(1f)
                .fillMaxWidth(),
        ) {
            LazyColumn(
                modifier = Modifier.fillMaxSize(),
                contentPadding = PaddingValues(10.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                if (cards.isEmpty()) {
                    item(key = "empty.${column.wireValue}") {
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(vertical = 32.dp, horizontal = 12.dp)
                                .testTag(
                                    if (hasIncompleteSources) {
                                        "missionControl.incomplete.${column.wireValue}"
                                    } else {
                                        "missionControl.empty.${column.wireValue}"
                                    },
                                ),
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            when {
                                !hasLoadedOnce && isLoading -> {
                                    CircularProgressIndicator(
                                        modifier = Modifier.size(20.dp),
                                        strokeWidth = 2.dp,
                                        color = LocalPocketColors.current.Accent,
                                    )
                                    Text(
                                        text = "Loading agents…",
                                        style = MaterialTheme.typography.bodySmall,
                                        color = LocalPocketColors.current.TextDim,
                                        textAlign = TextAlign.Center,
                                    )
                                }

                                hasIncompleteSources -> {
                                    Icon(
                                        imageVector = Icons.Rounded.WarningAmber,
                                        contentDescription = null,
                                        tint = LocalPocketColors.current.Warn,
                                        modifier = Modifier.size(24.dp),
                                    )
                                    Text(
                                        text = incompleteColumnCopy(column),
                                        style = MaterialTheme.typography.bodySmall,
                                        color = LocalPocketColors.current.Text,
                                        textAlign = TextAlign.Center,
                                    )
                                    TextButton(
                                        onClick = onRefresh,
                                        enabled = !isLoading && !isLocked,
                                    ) {
                                        Text("Retry", color = LocalPocketColors.current.Accent, fontWeight = FontWeight.SemiBold)
                                    }
                                }

                                else -> {
                                    Icon(
                                        imageVector = emptyColumnIcon(column),
                                        contentDescription = null,
                                        tint = LocalPocketColors.current.TextDim.copy(alpha = 0.7f),
                                        modifier = Modifier.size(24.dp),
                                    )
                                    Text(
                                        text = emptyColumnCopy(column),
                                        style = MaterialTheme.typography.bodySmall,
                                        color = LocalPocketColors.current.TextDim,
                                        textAlign = TextAlign.Center,
                                    )
                                }
                            }
                        }
                    }
                } else {
                    items(cards, key = { it.id }) { card ->
                        MissionCardView(
                            card = card,
                            profile = profile,
                            isBusyAction = card.id in inFlightCardIds,
                            isLocked = isLocked,
                            nowMs = nowMs,
                            expandedApprovalKeys = expandedApprovalKeys,
                            onToggleExpandApproval = onToggleExpandApproval,
                            onOpen = { onOpenCard(card) },
                            onOpenDiff = { card.diffViewerRequest?.let(onOpenDiff) },
                            onOpenBrowser = { card.browserOpenRequest?.let(onOpenBrowser) },
                            onRequestStop = { onRequestStop(card) },
                            onResolveApproval = { approvalId, allow, isExpanded ->
                                onResolveApproval(card, approvalId, allow, isExpanded)
                            },
                            onOpenFullView = onOpenFullView,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun MissionCardView(
    card: MissionControlCard,
    profile: ServerProfile,
    isBusyAction: Boolean,
    isLocked: Boolean,
    nowMs: Long,
    expandedApprovalKeys: Set<String>,
    onToggleExpandApproval: (String) -> Unit,
    onOpen: () -> Unit,
    onOpenDiff: () -> Unit,
    onOpenBrowser: () -> Unit,
    onRequestStop: () -> Unit,
    onResolveApproval: (String, Boolean, Boolean) -> Unit,
    onOpenFullView: (String) -> Unit,
) {
    val accent = columnAccentColor(card.column)
    val isNeedsYou = card.column == MissionControlColumn.NEEDS_YOU

    Surface(
        shape = RoundedCornerShape(12.dp),
        color = LocalPocketColors.current.Background,
        border = BorderStroke(
            width = if (isNeedsYou) 1.5.dp else 1.dp,
            color = if (isNeedsYou) LocalPocketColors.current.Warn.copy(alpha = 0.65f) else LocalPocketColors.current.Border,
        ),
        shadowElevation = 1.dp,
        modifier = Modifier
            .fillMaxWidth()
            .testTag("missionControl.card.${card.itemId}"),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(11.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            // Card header (tappable to open)
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clickable(onClick = onOpen),
                verticalArrangement = Arrangement.spacedBy(5.dp),
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.Top,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Box(
                        modifier = Modifier
                            .padding(top = 5.dp)
                            .size(8.dp)
                            .background(accent, CircleShape),
                    )
                    Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text(
                            text = card.displayTitle,
                            style = MaterialTheme.typography.bodyMedium,
                            fontWeight = FontWeight.SemiBold,
                            color = LocalPocketColors.current.Text,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                        )
                        val sub = buildList {
                            add(card.agentDisplayName)
                            val proj = card.projectName?.takeIf { it.isNotBlank() && it != card.agentDisplayName }
                                ?: card.workspaceLabel.takeIf { it.isNotBlank() && it != card.agentDisplayName }
                            if (proj != null) add(proj)
                        }.joinToString(" · ")
                        Text(
                            text = sub,
                            style = MaterialTheme.typography.labelSmall,
                            color = LocalPocketColors.current.TextDim,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }

                    if (card.column == MissionControlColumn.RUNNING) {
                        val elapsed = card.formattedElapsed(nowMs) ?: "live"
                        Surface(
                            shape = CircleShape,
                            color = LocalPocketColors.current.Accent.copy(alpha = 0.12f),
                            modifier = Modifier.testTag("missionControl.timer.${card.itemId}"),
                        ) {
                            Row(
                                modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(3.dp),
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.Timer,
                                    contentDescription = null,
                                    tint = LocalPocketColors.current.Accent,
                                    modifier = Modifier.size(11.dp),
                                )
                                Text(
                                    text = elapsed,
                                    fontSize = 10.sp,
                                    fontWeight = FontWeight.SemiBold,
                                    fontFamily = FontFamily.Monospace,
                                    color = LocalPocketColors.current.Accent,
                                )
                            }
                        }
                    } else {
                        card.formattedRelativeUpdated(nowMs)?.let { rel ->
                            Text(
                                text = rel,
                                style = MaterialTheme.typography.labelSmall,
                                color = LocalPocketColors.current.TextDim,
                                maxLines = 1,
                            )
                        }
                    }
                }

                // Metadata badges row (Host color badge, model, branch, kind, unread, auto-approve)
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    val colorBadge = HostColorTagResolver.resolveBadge(
                        profile = profile,
                        hostId = card.hostId,
                        hostLabel = card.hostLabel,
                    )
                    val hostLbl = card.hostLabel
                    if (colorBadge != null) {
                        HostColorBadgePill(badge = colorBadge, compact = true)
                    } else if (!hostLbl.isNullOrBlank()) {
                        PillTag(hostLbl, LocalPocketColors.current.TextDim, LocalPocketColors.current.Elevated)
                    }

                    card.model?.takeIf { it.isNotBlank() }?.let { model ->
                        PillTag(
                            text = model,
                            tint = LocalPocketColors.current.Text,
                            bg = LocalPocketColors.current.Elevated,
                            monospaced = true,
                            tag = "missionControl.model.${card.itemId}",
                        )
                    }

                    card.gitBranch?.takeIf { it.isNotBlank() }?.let { branch ->
                        PillTag(branch, LocalPocketColors.current.Ok, LocalPocketColors.current.Ok.copy(alpha = 0.10f), monospaced = true)
                    }

                    if (card.kind == MissionControlCardKind.TERMINAL_SESSION) {
                        PillTag(if (card.adopted) "tmux" else "PTY", LocalPocketColors.current.TextDim, LocalPocketColors.current.Elevated)
                    } else if (card.kind == MissionControlCardKind.POCKET_AGENT) {
                        PillTag("Pocket Agent", LocalPocketColors.current.Accent, LocalPocketColors.current.Accent.copy(alpha = 0.10f))
                    }

                    if (card.unread && card.column == MissionControlColumn.IDLE_RECENT) {
                        PillTag("Unread", LocalPocketColors.current.Ok, LocalPocketColors.current.Ok.copy(alpha = 0.12f))
                    }

                    if (card.skipPermissionsEnabled) {
                        PillTag("Auto-approve", LocalPocketColors.current.Warn, LocalPocketColors.current.Warn.copy(alpha = 0.14f))
                    }
                }
            }

            // Needs You: inline browser help or approval preview & explicit Allow / Deny controls
            if (isNeedsYou) {
                val browserReq = card.browserOpenRequest
                if (card.isBrowserHelpPending && browserReq != null) {
                    NativeBrowserHelpInlineCard(
                        title = "Browser help needed",
                        reason = card.pendingBrowserHelpReason
                            ?: "This agent is waiting for you in the shared browser.",
                        onOpenBrowser = onOpenBrowser,
                        onOpenFullWeb = { onOpenFullView(browserReq.fullWebHashRoute) },
                        testTagPrefix = "missionControl.browserHelp.${card.itemId}",
                    )
                } else {
                    ApprovalControlsSection(
                        card = card,
                        isBusyAction = isBusyAction,
                        isLocked = isLocked,
                        expandedApprovalKeys = expandedApprovalKeys,
                        onToggleExpandApproval = onToggleExpandApproval,
                        onResolveApproval = onResolveApproval,
                        onOpenFullView = onOpenFullView,
                    )
                }
            }

            // Footer action row: Open / PTY, Diff / Files, Stop
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                ActionPillButton(
                    icon = if (card.kind == MissionControlCardKind.TERMINAL_SESSION) {
                        Icons.Rounded.Terminal
                    } else {
                        Icons.Rounded.ChatBubbleOutline
                    },
                    label = if (card.kind == MissionControlCardKind.TERMINAL_SESSION) "PTY" else "Open",
                    tint = LocalPocketColors.current.Accent,
                    bg = LocalPocketColors.current.Accent.copy(alpha = 0.10f),
                    onClick = onOpen,
                    tag = "missionControl.open.${card.itemId}",
                )

                if (card.diffViewerRequest != null) {
                    ActionPillButton(
                        icon = if (card.kind == MissionControlCardKind.POCKET_AGENT) {
                            Icons.Rounded.Description
                        } else {
                            Icons.Rounded.Difference
                        },
                        label = if (card.kind == MissionControlCardKind.POCKET_AGENT) "Files" else "Diff",
                        tint = LocalPocketColors.current.Text,
                        bg = LocalPocketColors.current.Elevated,
                        onClick = onOpenDiff,
                        tag = "missionControl.diff.${card.itemId}",
                    )
                }

                Spacer(Modifier.weight(1f))

                if (card.canStop) {
                    ActionPillButton(
                        icon = Icons.Rounded.StopCircle,
                        label = card.stopVerb,
                        tint = LocalPocketColors.current.Danger,
                        bg = LocalPocketColors.current.Danger.copy(alpha = 0.10f),
                        enabled = !isBusyAction && !isLocked,
                        onClick = onRequestStop,
                        tag = "missionControl.stop.${card.itemId}",
                    )
                }
            }
        }
    }
}

@Composable
private fun ApprovalControlsSection(
    card: MissionControlCard,
    isBusyAction: Boolean,
    isLocked: Boolean,
    expandedApprovalKeys: Set<String>,
    onToggleExpandApproval: (String) -> Unit,
    onResolveApproval: (String, Boolean, Boolean) -> Unit,
    onOpenFullView: (String) -> Unit,
) {
    // Capture the exact rendered approvalId so a background poll swapping approvals invalidates stale taps.
    val renderedApprovalId = card.pendingApprovalId
    val bindingKey = card.approvalBindingKey
    val isExpanded = bindingKey != null && bindingKey in expandedApprovalKeys
    val needsExpand = card.approvalPreviewNeedsExpansion
    val canAllowNow = card.allowsInlineApproval(isInputExpanded = isExpanded)

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(8.dp))
            .background(LocalPocketColors.current.Warn.copy(alpha = 0.08f))
            .padding(8.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        card.approvalToolName?.takeIf { it.isNotBlank() }?.let { tool ->
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(5.dp),
            ) {
                Icon(
                    imageVector = Icons.Rounded.Build,
                    contentDescription = null,
                    tint = LocalPocketColors.current.Warn,
                    modifier = Modifier.size(13.dp),
                )
                Text(
                    text = tool,
                    style = MaterialTheme.typography.labelSmall,
                    fontWeight = FontWeight.SemiBold,
                    fontFamily = FontFamily.Monospace,
                    color = LocalPocketColors.current.Text,
                )
            }
        }

        val preview = card.approvalInputPreview
        if (!preview.isNullOrEmpty()) {
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                when {
                    !needsExpand -> {
                        // Short input: render completely unclipped (no maxLines).
                        SelectionContainer {
                            Text(
                                text = preview,
                                style = MaterialTheme.typography.labelSmall,
                                fontFamily = FontFamily.Monospace,
                                color = LocalPocketColors.current.Text,
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clip(RoundedCornerShape(6.dp))
                                    .background(LocalPocketColors.current.Elevated)
                                    .padding(6.dp),
                            )
                        }
                    }

                    isExpanded -> {
                        // Expanded long/multi-line input: complete unclipped text inside scrollable viewport.
                        Box(
                            modifier = Modifier
                                .fillMaxWidth()
                                .heightIn(max = 220.dp)
                                .clip(RoundedCornerShape(6.dp))
                                .background(LocalPocketColors.current.Elevated)
                                .verticalScroll(rememberScrollState())
                                .padding(6.dp)
                                .testTag("missionControl.approval.fullInputScroll.${card.itemId}"),
                        ) {
                            SelectionContainer {
                                Text(
                                    text = preview,
                                    style = MaterialTheme.typography.labelSmall,
                                    fontFamily = FontFamily.Monospace,
                                    color = LocalPocketColors.current.Text,
                                )
                            }
                        }
                    }

                    else -> {
                        // Collapsed teaser only — inline Allow stays strictly disabled until expanded.
                        Text(
                            text = preview,
                            style = MaterialTheme.typography.labelSmall,
                            fontFamily = FontFamily.Monospace,
                            color = LocalPocketColors.current.Text,
                            maxLines = MissionControlCard.COLLAPSED_PREVIEW_MAX_LINES,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(6.dp))
                                .background(LocalPocketColors.current.Elevated)
                                .padding(6.dp),
                        )
                    }
                }

                if (needsExpand && bindingKey != null) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                        modifier = Modifier
                            .clickable { onToggleExpandApproval(bindingKey) }
                            .testTag("missionControl.approval.toggleFull.${card.itemId}"),
                    ) {
                        Icon(
                            imageVector = if (isExpanded) Icons.Rounded.ExpandLess else Icons.Rounded.ExpandMore,
                            contentDescription = null,
                            tint = LocalPocketColors.current.Accent,
                            modifier = Modifier.size(14.dp),
                        )
                        Text(
                            text = if (isExpanded) {
                                "Hide full input"
                            } else {
                                "Show full input (${card.approvalInputLineCount} lines · ${preview.length} chars)"
                            },
                            style = MaterialTheme.typography.labelSmall,
                            fontWeight = FontWeight.SemiBold,
                            color = LocalPocketColors.current.Accent,
                        )
                    }
                }
            }
        } else if (card.isApprovalPreviewLoaded) {
            Text(
                text = "No tool arguments",
                style = MaterialTheme.typography.labelSmall,
                fontFamily = FontFamily.Monospace,
                color = LocalPocketColors.current.TextDim,
            )
        }

        when {
            card.hasHiddenOrTruncatedInput -> {
                val suffix = card.approvalInputTotalChars?.let { " ($it chars)" }.orEmpty()
                Text(
                    text = "Input exceeds inline preview limit$suffix and is truncated — inspect in Full View before allowing.",
                    style = MaterialTheme.typography.labelSmall,
                    color = LocalPocketColors.current.Warn,
                )
            }

            !card.isApprovalPreviewLoaded && card.canDecideDirectly && !card.approvalHasQuestions -> {
                Text(
                    text = "Open chat or Full View to inspect command before allowing.",
                    style = MaterialTheme.typography.labelSmall,
                    color = LocalPocketColors.current.TextDim,
                )
            }

            needsExpand && !isExpanded && card.canDecideDirectly && !card.approvalHasQuestions -> {
                Text(
                    text = "Expand and inspect the full input before allowing.",
                    style = MaterialTheme.typography.labelSmall,
                    color = LocalPocketColors.current.Warn,
                )
            }
        }

        // Explicit human Allow / Deny buttons — zero timers, never auto-approves.
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            if (!card.canDecideDirectly || card.approvalHasQuestions || renderedApprovalId == null) {
                ActionPillButton(
                    icon = Icons.AutoMirrored.Rounded.OpenInNew,
                    label = "Review in Full View",
                    tint = Color.White,
                    bg = LocalPocketColors.current.Accent,
                    onClick = { onOpenFullView(card.fullWebHashRoute) },
                    tag = "missionControl.approval.fullView.${card.itemId}",
                )
            } else {
                when {
                    canAllowNow -> ActionPillButton(
                        icon = Icons.Rounded.Check,
                        label = "Allow",
                        tint = Color.White,
                        bg = LocalPocketColors.current.Ok,
                        enabled = !isBusyAction && !isLocked,
                        onClick = { onResolveApproval(renderedApprovalId, true, isExpanded) },
                        tag = "missionControl.approval.allow.${card.itemId}",
                    )

                    needsExpand && !isExpanded && !card.hasHiddenOrTruncatedInput && card.isApprovalPreviewLoaded && bindingKey != null ->
                        ActionPillButton(
                            icon = Icons.Rounded.FindInPage,
                            label = "Inspect Input",
                            tint = Color.White,
                            bg = LocalPocketColors.current.Accent,
                            enabled = !isBusyAction && !isLocked,
                            onClick = { onToggleExpandApproval(bindingKey) },
                            tag = "missionControl.approval.inspect.${card.itemId}",
                        )

                    else -> ActionPillButton(
                        icon = Icons.AutoMirrored.Rounded.OpenInNew,
                        label = "Full View",
                        tint = Color.White,
                        bg = LocalPocketColors.current.Accent,
                        onClick = { onOpenFullView(card.fullWebHashRoute) },
                        tag = "missionControl.approval.fullView.${card.itemId}",
                    )
                }

                ActionPillButton(
                    icon = Icons.Rounded.Close,
                    label = "Deny",
                    tint = LocalPocketColors.current.Danger,
                    bg = LocalPocketColors.current.Danger.copy(alpha = 0.14f),
                    enabled = !isBusyAction && !isLocked,
                    onClick = { onResolveApproval(renderedApprovalId, false, isExpanded) },
                    tag = "missionControl.approval.deny.${card.itemId}",
                )
            }

            if (isBusyAction) {
                Spacer(Modifier.width(2.dp))
                CircularProgressIndicator(
                    modifier = Modifier.size(14.dp),
                    strokeWidth = 2.dp,
                    color = LocalPocketColors.current.Accent,
                )
            }
        }
    }
}

@Composable
private fun SummaryChip(count: Int, label: String, color: Color, tag: String) {
    Surface(
        shape = CircleShape,
        color = LocalPocketColors.current.Elevated,
        modifier = Modifier.testTag(tag),
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(5.dp),
        ) {
            Box(
                modifier = Modifier
                    .size(7.dp)
                    .background(color, CircleShape),
            )
            Text(
                text = count.toString(),
                style = MaterialTheme.typography.labelSmall,
                fontWeight = FontWeight.Bold,
                fontFamily = FontFamily.Monospace,
                color = LocalPocketColors.current.Text,
            )
            Text(
                text = label,
                style = MaterialTheme.typography.labelSmall,
                color = LocalPocketColors.current.TextDim,
                maxLines = 1,
            )
        }
    }
}

@Composable
private fun HostFilterPill(
    title: String,
    hostId: String?,
    tag: HostColorTag?,
    online: Boolean,
    selected: Boolean,
    onClick: () -> Unit,
) {
    Surface(
        onClick = onClick,
        shape = CircleShape,
        color = if (selected) LocalPocketColors.current.Accent else LocalPocketColors.current.Elevated,
        border = if (selected) null else BorderStroke(0.75.dp, LocalPocketColors.current.Border),
        modifier = Modifier.testTag("missionControl.hostFilter.${hostId ?: "all"}"),
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 10.dp, vertical = 5.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(5.dp),
        ) {
            if (tag != null) {
                Box(
                    modifier = Modifier
                        .size(7.dp)
                        .background(tag.composeColor(isDarkSurface = LocalPocketColors.current.isDark), CircleShape),
                )
            } else if (hostId != null) {
                Box(
                    modifier = Modifier
                        .size(7.dp)
                        .background(if (online) LocalPocketColors.current.Ok else LocalPocketColors.current.BorderStrong, CircleShape),
                )
            }
            Text(
                text = title,
                style = MaterialTheme.typography.labelSmall,
                fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                color = if (selected) Color.White else LocalPocketColors.current.Text,
                maxLines = 1,
            )
        }
    }
}

@Composable
private fun PillTag(
    text: String,
    tint: Color,
    bg: Color,
    monospaced: Boolean = false,
    tag: String? = null,
) {
    Surface(
        shape = CircleShape,
        color = bg,
        modifier = if (tag != null) Modifier.testTag(tag) else Modifier,
    ) {
        Text(
            text = text,
            fontSize = 10.sp,
            fontWeight = FontWeight.Medium,
            fontFamily = if (monospaced) FontFamily.Monospace else FontFamily.Default,
            color = tint,
            maxLines = 1,
            modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp),
        )
    }
}

@Composable
private fun ActionPillButton(
    icon: ImageVector,
    label: String,
    tint: Color,
    bg: Color,
    enabled: Boolean = true,
    onClick: () -> Unit,
    tag: String,
) {
    Surface(
        onClick = onClick,
        enabled = enabled,
        shape = CircleShape,
        color = if (enabled) bg else bg.copy(alpha = 0.45f),
        modifier = Modifier.testTag(tag),
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 9.dp, vertical = 5.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Icon(
                imageVector = icon,
                contentDescription = null,
                tint = if (enabled) tint else tint.copy(alpha = 0.45f),
                modifier = Modifier.size(12.dp),
            )
            Text(
                text = label,
                fontSize = 11.sp,
                fontWeight = FontWeight.SemiBold,
                color = if (enabled) tint else tint.copy(alpha = 0.45f),
                maxLines = 1,
            )
        }
    }
}

@Composable
private fun columnAccentColor(column: MissionControlColumn): Color {
    val colors = LocalPocketColors.current
    return when (column) {
        MissionControlColumn.NEEDS_YOU -> colors.Warn
        MissionControlColumn.RUNNING -> colors.Accent
        MissionControlColumn.IDLE_RECENT -> colors.Ok
    }
}

private fun emptyColumnIcon(column: MissionControlColumn): ImageVector = when (column) {
    MissionControlColumn.NEEDS_YOU -> Icons.Rounded.VerifiedUser
    MissionControlColumn.RUNNING -> Icons.Rounded.Bolt
    MissionControlColumn.IDLE_RECENT -> Icons.Rounded.Inbox
}

private fun emptyColumnCopy(column: MissionControlColumn): String = when (column) {
    MissionControlColumn.NEEDS_YOU -> "No pending approvals right now."
    MissionControlColumn.RUNNING -> "No agents actively running."
    MissionControlColumn.IDLE_RECENT -> "No idle or recent agents."
}

private fun incompleteColumnCopy(column: MissionControlColumn): String = when (column) {
    MissionControlColumn.NEEDS_YOU -> "Some sources could not be loaded — pending approvals may be hidden."
    MissionControlColumn.RUNNING -> "Some sources could not be loaded — active agents may be missing."
    MissionControlColumn.IDLE_RECENT -> "Some sources could not be loaded — some agents may be missing."
}
