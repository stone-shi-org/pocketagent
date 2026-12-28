package com.shifamily.pocketagent.ui.ops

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
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.ChevronRight
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.Description
import androidx.compose.material.icons.rounded.Dns
import androidx.compose.material.icons.rounded.ExpandLess
import androidx.compose.material.icons.rounded.ExpandMore
import androidx.compose.material.icons.rounded.Lock
import androidx.compose.material.icons.rounded.PlayArrow
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.Schedule
import androidx.compose.material.icons.rounded.Search
import androidx.compose.material.icons.rounded.Shield
import androidx.compose.material.icons.rounded.WarningAmber
import androidx.compose.material.icons.rounded.Webhook
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.SegmentedButton
import androidx.compose.material3.SegmentedButtonDefaults
import androidx.compose.material3.SingleChoiceSegmentedButtonRow
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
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
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.shifamily.pocketagent.core.AppLockPolicy
import com.shifamily.pocketagent.core.CiLogViewerRequest
import com.shifamily.pocketagent.core.FleetHostItem
import com.shifamily.pocketagent.core.HostColorBadgeInfo
import com.shifamily.pocketagent.core.HostColorTagResolver
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.NativeOpsConsoleStore
import com.shifamily.pocketagent.core.NativeOpsConsoleTab
import com.shifamily.pocketagent.core.OpsCiBuildWatchItem
import com.shifamily.pocketagent.core.OpsCronJobItem
import com.shifamily.pocketagent.core.OpsCronRunItem
import com.shifamily.pocketagent.core.OpsWebhookDeliveryItem
import com.shifamily.pocketagent.core.OpsWebhookItem
import com.shifamily.pocketagent.core.ServerKind
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.ui.chrome.HostColorBadgePill
import com.shifamily.pocketagent.ui.theme.PocketColors
import kotlinx.coroutines.launch
import java.text.DateFormat
import java.util.Date

/**
 * Native 120 Hz Jetpack Compose Cron, Webhook & CI Build Ops Console (PA-408, mirroring iOS PA-395).
 *
 * Security & privacy invariants:
 * - Requires explicit Hub host selection in Hub mode before querying/mutating `/api/cron/`
 *   or `/api/webhooks/` endpoints (Hub-aggregate CI builds remain accessible).
 * - Pause/resume PATCHes strictly `{"enabled": <Boolean>}` — never modifies `skipPermissions`.
 * - Persistently discloses `skipPermissionsEnabled` on every job and webhook card.
 * - Manual runs ALWAYS require an explicit confirmation dialog.
 * - Never reveals, fetches, or rotates webhook secrets or bearer tokens.
 * - Strictly memory-only; wiped immediately on dismiss, App Lock, logout, or server switch.
 */
@Composable
fun NativeCronWebhooksScreen(
    opsStore: NativeOpsConsoleStore,
    profile: ServerProfile?,
    availableHosts: List<FleetHostItem> = emptyList(),
    initialHostId: String? = null,
    initialTab: NativeOpsConsoleTab = NativeOpsConsoleTab.CRON,
    isLocked: Boolean,
    onRefreshHosts: (() -> Unit)? = null,
    onOpenCiLogViewer: (CiLogViewerRequest) -> Unit,
    onOpenRoute: (String) -> Unit,
    onRequestSignIn: (() -> Unit)? = null,
    onHaptic: (NativeHapticStyle) -> Unit = {},
    onDismiss: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val scope = rememberCoroutineScope()
    val uiState by opsStore.state.collectAsState()

    var activeTab by remember(initialTab) { mutableStateOf(initialTab) }
    var activeHostId by remember(profile?.id, initialHostId) {
        mutableStateOf(initialHostId?.trim()?.ifEmpty { null })
    }
    var showHostMenu by remember { mutableStateOf(false) }
    var expandedJobIds by remember { mutableStateOf<Set<String>>(emptySet()) }
    var expandedWebhookIds by remember { mutableStateOf<Set<String>>(emptySet()) }
    var jobPendingManualRun by remember { mutableStateOf<OpsCronJobItem?>(null) }

    val enabledHosts = remember(availableHosts) { availableHosts.filter { it.enabled } }
    val isHub = profile?.kind == ServerKind.HUB
    val isHubHostSelectionRequired = NativeOpsConsoleStore.requiresHostSelection(
        profile = profile,
        hostId = activeHostId,
    )
    val selectedHostLabel = remember(activeHostId, availableHosts, profile) {
        val hid = activeHostId
        when {
            hid.isNullOrBlank() -> if (profile?.kind == ServerKind.HUB) "Select Host" else profile?.name.orEmpty()
            else -> availableHosts.firstOrNull { it.id == hid }?.label ?: hid
        }
    }
    val activeColorBadge = remember(profile, activeHostId, selectedHostLabel) {
        profile?.let {
            HostColorTagResolver.resolveBadge(
                profile = it,
                hostId = activeHostId,
                hostLabel = if (!activeHostId.isNullOrBlank()) selectedHostLabel else null,
            )
        }
    }

    fun cleanupAndDismiss() {
        jobPendingManualRun = null
        opsStore.clearAll()
        onDismiss()
    }

    fun selectHost(hostId: String) {
        activeHostId = hostId
        showHostMenu = false
        expandedJobIds = emptySet()
        expandedWebhookIds = emptySet()
        onHaptic(NativeHapticStyle.SELECTION)
        scope.launch {
            opsStore.refresh(profile = profile, hostId = hostId)
        }
    }

    BackHandler(enabled = true) {
        if (jobPendingManualRun != null) {
            jobPendingManualRun = null
        } else {
            cleanupAndDismiss()
        }
    }

    LaunchedEffect(isLocked) {
        if (isLocked) {
            jobPendingManualRun = null
            opsStore.setLocked(true)
            cleanupAndDismiss()
        }
    }

    LaunchedEffect(profile?.id, isLocked) {
        if (!AppLockPolicy.allowsOpsConsolePresentation(isLocked = isLocked)) {
            cleanupAndDismiss()
            return@LaunchedEffect
        }
        if (profile?.kind == ServerKind.HUB && availableHosts.isEmpty()) {
            onRefreshHosts?.invoke()
        }
        opsStore.refresh(profile = profile, hostId = activeHostId)
    }

    DisposableEffect(Unit) {
        onDispose {
            opsStore.clearAll()
        }
    }

    Surface(
        color = PocketColors.Elevated,
        modifier = modifier
            .fillMaxSize()
            .statusBarsPadding()
            .navigationBarsPadding()
            .testTag("opsConsole.sheet"),
    ) {
        if (isLocked) {
            Box(modifier = Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                Column(
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Lock,
                        contentDescription = null,
                        tint = PocketColors.TextDim,
                        modifier = Modifier.size(32.dp),
                    )
                    Text(
                        text = "Unlock PocketAgent to open the Ops Console.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = PocketColors.TextDim,
                    )
                }
            }
        } else {
            Column(modifier = Modifier.fillMaxSize()) {
                // Header
                Surface(color = PocketColors.Background) {
                    Column {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 8.dp, vertical = 6.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            IconButton(
                                onClick = {
                                    if (!isLocked && !uiState.isLoading) {
                                        onHaptic(NativeHapticStyle.LIGHT)
                                        if (isHub && availableHosts.isEmpty()) {
                                            onRefreshHosts?.invoke()
                                        }
                                        scope.launch {
                                            opsStore.refresh(profile = profile, hostId = activeHostId)
                                        }
                                    }
                                },
                                enabled = !isLocked && !uiState.isLoading,
                                modifier = Modifier.testTag("opsConsole.refreshButton"),
                            ) {
                                if (uiState.isLoading) {
                                    CircularProgressIndicator(
                                        modifier = Modifier.size(18.dp),
                                        strokeWidth = 2.dp,
                                        color = PocketColors.Accent,
                                    )
                                } else {
                                    Icon(
                                        imageVector = Icons.Rounded.Refresh,
                                        contentDescription = "Refresh Ops Console",
                                        tint = PocketColors.Text,
                                    )
                                }
                            }

                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                                modifier = Modifier.weight(1f),
                            ) {
                                Text(
                                    text = "Ops Console",
                                    style = MaterialTheme.typography.titleMedium,
                                    fontWeight = FontWeight.SemiBold,
                                    color = PocketColors.Text,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                if (activeColorBadge != null && !isHub) {
                                    HostColorBadgePill(
                                        badge = activeColorBadge,
                                        isDarkSurface = false,
                                        compact = true,
                                    )
                                }
                            }

                            if (isHub) {
                                Box {
                                    OutlinedButton(
                                        onClick = { showHostMenu = true },
                                        shape = CircleShape,
                                        border = BorderStroke(
                                            1.dp,
                                            if (isHubHostSelectionRequired) PocketColors.Warn else PocketColors.BorderStrong,
                                        ),
                                        contentPadding = PaddingValues(horizontal = 10.dp, vertical = 4.dp),
                                        modifier = Modifier
                                            .height(32.dp)
                                            .testTag("opsConsole.hostPicker"),
                                    ) {
                                        Icon(
                                            imageVector = Icons.Rounded.Dns,
                                            contentDescription = null,
                                            tint = if (isHubHostSelectionRequired) PocketColors.Warn else PocketColors.Accent,
                                            modifier = Modifier.size(14.dp),
                                        )
                                        Spacer(Modifier.width(4.dp))
                                        Text(
                                            text = selectedHostLabel,
                                            style = MaterialTheme.typography.labelSmall,
                                            fontWeight = FontWeight.SemiBold,
                                            color = PocketColors.Text,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                    }
                                    DropdownMenu(
                                        expanded = showHostMenu,
                                        onDismissRequest = { showHostMenu = false },
                                    ) {
                                        if (enabledHosts.isEmpty()) {
                                            DropdownMenuItem(
                                                text = { Text("No hosts loaded yet") },
                                                enabled = false,
                                                onClick = {},
                                            )
                                        } else {
                                            enabledHosts.forEach { host ->
                                                DropdownMenuItem(
                                                    text = {
                                                        Text(
                                                            text = if (host.online) host.label else "${host.label} (offline)",
                                                            fontWeight = if (activeHostId == host.id) FontWeight.SemiBold else FontWeight.Normal,
                                                        )
                                                    },
                                                    leadingIcon = {
                                                        Icon(
                                                            imageVector = if (activeHostId == host.id) {
                                                                Icons.Rounded.Check
                                                            } else {
                                                                Icons.Rounded.Dns
                                                            },
                                                            contentDescription = null,
                                                            tint = if (activeHostId == host.id) PocketColors.Accent else PocketColors.TextDim,
                                                        )
                                                    },
                                                    onClick = { selectHost(host.id) },
                                                )
                                            }
                                        }
                                    }
                                }
                            }

                            TextButton(
                                onClick = { cleanupAndDismiss() },
                                modifier = Modifier.testTag("opsConsole.doneButton"),
                            ) {
                                Text(
                                    text = "Done",
                                    fontWeight = FontWeight.SemiBold,
                                    color = PocketColors.Accent,
                                )
                            }
                        }

                        SingleChoiceSegmentedButtonRow(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 12.dp, vertical = 4.dp)
                                .testTag("opsConsole.tabPicker"),
                        ) {
                            NativeOpsConsoleTab.entries.forEachIndexed { idx, tab ->
                                val count = when (tab) {
                                    NativeOpsConsoleTab.CRON -> uiState.cronJobs.size
                                    NativeOpsConsoleTab.WEBHOOKS -> uiState.webhooks.size
                                    NativeOpsConsoleTab.CI_BUILDS -> uiState.ciBuilds.size
                                }
                                SegmentedButton(
                                    selected = activeTab == tab,
                                    onClick = {
                                        activeTab = tab
                                        onHaptic(NativeHapticStyle.SELECTION)
                                    },
                                    shape = SegmentedButtonDefaults.itemShape(
                                        index = idx,
                                        count = NativeOpsConsoleTab.entries.size,
                                    ),
                                    modifier = Modifier.testTag("opsConsole.tab.${tab.name.lowercase()}"),
                                ) {
                                    Text(
                                        text = if (count > 0) "${tab.title} ($count)" else tab.title,
                                        style = MaterialTheme.typography.labelSmall,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                            }
                        }

                        OutlinedTextField(
                            value = uiState.searchQuery,
                            onValueChange = { opsStore.updateSearchQuery(it) },
                            singleLine = true,
                            placeholder = {
                                Text(
                                    text = "Filter jobs, webhooks, or CI builds…",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = PocketColors.TextDim,
                                )
                            },
                            leadingIcon = {
                                Icon(
                                    imageVector = Icons.Rounded.Search,
                                    contentDescription = null,
                                    tint = PocketColors.TextDim,
                                    modifier = Modifier.size(18.dp),
                                )
                            },
                            trailingIcon = {
                                if (uiState.searchQuery.isNotEmpty()) {
                                    IconButton(onClick = { opsStore.updateSearchQuery("") }) {
                                        Icon(
                                            imageVector = Icons.Rounded.Close,
                                            contentDescription = "Clear filter",
                                            tint = PocketColors.TextDim,
                                            modifier = Modifier.size(18.dp),
                                        )
                                    }
                                }
                            },
                            shape = RoundedCornerShape(12.dp),
                            colors = OutlinedTextFieldDefaults.colors(
                                focusedContainerColor = PocketColors.Elevated,
                                unfocusedContainerColor = PocketColors.Elevated,
                                focusedBorderColor = PocketColors.Accent,
                                unfocusedBorderColor = PocketColors.Border,
                            ),
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 12.dp, vertical = 6.dp)
                                .testTag("opsConsole.searchField"),
                        )
                    }
                }
                HorizontalDivider(color = PocketColors.Border)

                // Action feedback banner
                uiState.actionFeedback?.let { feedback ->
                    Surface(
                        color = PocketColors.Accent.copy(alpha = 0.12f),
                        modifier = Modifier
                            .fillMaxWidth()
                            .testTag("opsConsole.feedbackBanner"),
                    ) {
                        Row(
                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(
                                text = feedback,
                                style = MaterialTheme.typography.labelMedium,
                                color = PocketColors.Accent,
                                modifier = Modifier.weight(1f),
                            )
                            IconButton(
                                onClick = { opsStore.clearActionFeedback() },
                                modifier = Modifier.size(22.dp),
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.Close,
                                    contentDescription = "Dismiss",
                                    tint = PocketColors.TextDim,
                                    modifier = Modifier.size(14.dp),
                                )
                            }
                        }
                    }
                }

                // Partial warnings
                if (uiState.partialWarnings.isNotEmpty()) {
                    Surface(
                        color = PocketColors.Warn.copy(alpha = 0.12f),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text(
                            text = uiState.partialWarnings.joinToString("\n"),
                            style = MaterialTheme.typography.labelSmall,
                            color = PocketColors.Warn,
                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
                        )
                    }
                }

                // Main content
                val needsHostForCurrentTab = isHubHostSelectionRequired && activeTab != NativeOpsConsoleTab.CI_BUILDS
                when {
                    needsHostForCurrentTab -> {
                        HubHostSelectionRequiredPane(
                            hosts = enabledHosts,
                            onSelectHost = ::selectHost,
                            onRefreshHosts = onRefreshHosts,
                        )
                    }

                    uiState.errorMessage != null && !uiState.isLoading -> {
                        Box(
                            modifier = Modifier.fillMaxSize().padding(24.dp),
                            contentAlignment = Alignment.Center,
                        ) {
                            Column(
                                horizontalAlignment = Alignment.CenterHorizontally,
                                verticalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.WarningAmber,
                                    contentDescription = null,
                                    tint = PocketColors.Warn,
                                    modifier = Modifier.size(28.dp),
                                )
                                Text(
                                    text = uiState.errorMessage.orEmpty(),
                                    style = MaterialTheme.typography.bodyMedium,
                                    color = PocketColors.Text,
                                    textAlign = TextAlign.Center,
                                )
                                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    if (uiState.requiresWebLogin && onRequestSignIn != null) {
                                        Button(onClick = onRequestSignIn) { Text("Sign In") }
                                    }
                                    OutlinedButton(onClick = {
                                        scope.launch { opsStore.refresh(profile = profile, hostId = activeHostId) }
                                    }) {
                                        Text("Retry")
                                    }
                                }
                            }
                        }
                    }

                    uiState.isLoading && uiState.cronJobs.isEmpty() && uiState.webhooks.isEmpty() && uiState.ciBuilds.isEmpty() -> {
                        Box(modifier = Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                            CircularProgressIndicator(color = PocketColors.Accent)
                        }
                    }

                    else -> {
                        when (activeTab) {
                            NativeOpsConsoleTab.CRON -> {
                                val jobs = uiState.filteredCronJobs
                                if (jobs.isEmpty()) {
                                    EmptyOpsPane("No scheduled cron jobs found.")
                                } else {
                                    LazyColumn(
                                        modifier = Modifier.fillMaxSize().testTag("opsConsole.cronList"),
                                        contentPadding = PaddingValues(12.dp),
                                        verticalArrangement = Arrangement.spacedBy(10.dp),
                                    ) {
                                        items(jobs, key = { it.id }) { job ->
                                            val isExpanded = job.id in expandedJobIds
                                            CronJobCard(
                                                job = job,
                                                isMutating = job.id in uiState.mutatingJobIds,
                                                isExpanded = isExpanded,
                                                isLoadingRuns = job.id in uiState.loadingRunsJobIds,
                                                runs = uiState.runsByJobId[job.id].orEmpty(),
                                                hostId = activeHostId,
                                                isLocked = isLocked,
                                                onToggleEnabled = { enabled ->
                                                    onHaptic(NativeHapticStyle.SELECTION)
                                                    scope.launch {
                                                        opsStore.toggleCronJobEnabled(
                                                            jobId = job.id,
                                                            enabled = enabled,
                                                            profile = profile,
                                                        )
                                                    }
                                                },
                                                onRequestRunNow = {
                                                    if (AppLockPolicy.allowsOpsMutation(isLocked = isLocked)) {
                                                        onHaptic(NativeHapticStyle.LIGHT)
                                                        jobPendingManualRun = job
                                                    }
                                                },
                                                onToggleExpand = {
                                                    val next = if (isExpanded) expandedJobIds - job.id else expandedJobIds + job.id
                                                    expandedJobIds = next
                                                    if (!isExpanded) {
                                                        scope.launch { opsStore.loadRuns(jobId = job.id, profile = profile) }
                                                    }
                                                },
                                                onOpenRoute = { route ->
                                                    onHaptic(NativeHapticStyle.LIGHT)
                                                    cleanupAndDismiss()
                                                    onOpenRoute(route)
                                                },
                                            )
                                        }
                                    }
                                }
                            }

                            NativeOpsConsoleTab.WEBHOOKS -> {
                                val hooks = uiState.filteredWebhooks
                                if (hooks.isEmpty()) {
                                    EmptyOpsPane("No inbound webhooks configured.")
                                } else {
                                    LazyColumn(
                                        modifier = Modifier.fillMaxSize().testTag("opsConsole.webhookList"),
                                        contentPadding = PaddingValues(12.dp),
                                        verticalArrangement = Arrangement.spacedBy(10.dp),
                                    ) {
                                        items(hooks, key = { it.id }) { hook ->
                                            val isExpanded = hook.id in expandedWebhookIds
                                            WebhookCard(
                                                webhook = hook,
                                                isExpanded = isExpanded,
                                                isLoadingDeliveries = hook.id in uiState.loadingDeliveriesWebhookIds,
                                                deliveries = uiState.deliveriesByWebhookId[hook.id].orEmpty(),
                                                defaultHostId = activeHostId,
                                                onToggleExpand = {
                                                    val next = if (isExpanded) expandedWebhookIds - hook.id else expandedWebhookIds + hook.id
                                                    expandedWebhookIds = next
                                                    if (!isExpanded) {
                                                        scope.launch {
                                                            opsStore.loadDeliveries(webhookId = hook.id, profile = profile)
                                                        }
                                                    }
                                                },
                                                onOpenRoute = { route ->
                                                    onHaptic(NativeHapticStyle.LIGHT)
                                                    cleanupAndDismiss()
                                                    onOpenRoute(route)
                                                },
                                            )
                                        }
                                        item(key = "webhooks.privacyFooter") {
                                            Text(
                                                text = "Webhook signing secrets and bearer tokens are never revealed or rotated from the mobile console.",
                                                style = MaterialTheme.typography.labelSmall,
                                                color = PocketColors.TextDim,
                                                textAlign = TextAlign.Center,
                                                modifier = Modifier
                                                    .fillMaxWidth()
                                                    .padding(vertical = 8.dp, horizontal = 12.dp),
                                            )
                                        }
                                    }
                                }
                            }

                            NativeOpsConsoleTab.CI_BUILDS -> {
                                val builds = uiState.filteredCiBuilds
                                if (builds.isEmpty()) {
                                    EmptyOpsPane("No watched CI builds found.")
                                } else {
                                    LazyColumn(
                                        modifier = Modifier.fillMaxSize().testTag("opsConsole.ciList"),
                                        contentPadding = PaddingValues(12.dp),
                                        verticalArrangement = Arrangement.spacedBy(10.dp),
                                    ) {
                                        items(builds, key = { it.id }) { build ->
                                            val badge = profile?.let {
                                                HostColorTagResolver.resolveBadge(
                                                    profile = it,
                                                    hostId = build.hostId,
                                                    hostLabel = build.hostLabel,
                                                )
                                            }
                                            CiBuildOpsCard(
                                                build = build,
                                                colorBadge = if (isHub) badge else null,
                                                onViewLogs = {
                                                    onHaptic(NativeHapticStyle.LIGHT)
                                                    onOpenCiLogViewer(build.logViewerRequest)
                                                },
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
    }

    // Explicit confirmation dialog before triggering a manual cron run.
    val confirmJob = jobPendingManualRun
    if (confirmJob != null && !isLocked) {
        AlertDialog(
            onDismissRequest = { jobPendingManualRun = null },
            modifier = Modifier.testTag("opsConsole.confirmRunDialog"),
            title = { Text("Run \"${confirmJob.name}\" now?") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(
                        text = "Starts an immediate manual run using ${confirmJob.agentDisplayName.ifBlank { confirmJob.agent }} (${confirmJob.cronExpr} · ${confirmJob.timeZone}).",
                        style = MaterialTheme.typography.bodySmall,
                    )
                    if (confirmJob.skipPermissionsEnabled) {
                        Text(
                            text = "Note: Skip permissions is enabled on this job. Tool calls run without interactive approval.",
                            style = MaterialTheme.typography.labelSmall,
                            color = PocketColors.Warn,
                            fontWeight = FontWeight.Medium,
                        )
                    }
                }
            },
            confirmButton = {
                Button(
                    onClick = {
                        jobPendingManualRun = null
                        onHaptic(NativeHapticStyle.WARNING)
                        scope.launch {
                            val run = opsStore.triggerManualCronRun(
                                jobId = confirmJob.id,
                                explicitUserConfirmed = true,
                                profile = profile,
                            )
                            if (run != null) {
                                expandedJobIds = expandedJobIds + confirmJob.id
                            }
                        }
                    },
                    colors = ButtonDefaults.buttonColors(containerColor = PocketColors.Accent),
                    modifier = Modifier.testTag("opsConsole.confirmRunButton"),
                ) {
                    Text("Run Job Now")
                }
            },
            dismissButton = {
                TextButton(onClick = { jobPendingManualRun = null }) {
                    Text("Cancel")
                }
            },
        )
    }
}

@Composable
private fun HubHostSelectionRequiredPane(
    hosts: List<FleetHostItem>,
    onSelectHost: (String) -> Unit,
    onRefreshHosts: (() -> Unit)?,
) {
    Box(
        modifier = Modifier
            .fillMaxSize()
            .padding(24.dp)
            .testTag("opsConsole.hostRequiredCard"),
        contentAlignment = Alignment.Center,
    ) {
        Surface(
            shape = RoundedCornerShape(16.dp),
            color = PocketColors.Background,
            border = BorderStroke(1.dp, PocketColors.Border),
            modifier = Modifier.fillMaxWidth(),
        ) {
            Column(
                modifier = Modifier.padding(20.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Icon(
                    imageVector = Icons.Rounded.Dns,
                    contentDescription = null,
                    tint = PocketColors.Warn,
                    modifier = Modifier.size(32.dp),
                )
                Text(
                    text = "Select a Hub Host",
                    style = MaterialTheme.typography.titleMedium,
                    fontWeight = FontWeight.SemiBold,
                    color = PocketColors.Text,
                )
                Text(
                    text = "Scheduled cron jobs and inbound webhooks live on individual backend hosts. Choose a host below to inspect or manage them, or switch to CI Builds for the fleet view.",
                    style = MaterialTheme.typography.bodySmall,
                    color = PocketColors.TextDim,
                    textAlign = TextAlign.Center,
                )
                if (hosts.isNotEmpty()) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
                    ) {
                        hosts.forEach { host ->
                            OutlinedButton(
                                onClick = { onSelectHost(host.id) },
                                shape = CircleShape,
                                modifier = Modifier.testTag("opsConsole.selectHost.${host.id}"),
                            ) {
                                Text(host.label, color = PocketColors.Text)
                            }
                        }
                    }
                } else if (onRefreshHosts != null) {
                    OutlinedButton(onClick = onRefreshHosts) {
                        Text("Refresh Hosts")
                    }
                }
            }
        }
    }
}

@Composable
private fun CronJobCard(
    job: OpsCronJobItem,
    isMutating: Boolean,
    isExpanded: Boolean,
    isLoadingRuns: Boolean,
    runs: List<OpsCronRunItem>,
    hostId: String?,
    isLocked: Boolean,
    onToggleEnabled: (Boolean) -> Unit,
    onRequestRunNow: () -> Unit,
    onToggleExpand: () -> Unit,
    onOpenRoute: (String) -> Unit,
) {
    Surface(
        shape = RoundedCornerShape(14.dp),
        color = PocketColors.Background,
        border = BorderStroke(1.dp, PocketColors.Border),
        modifier = Modifier
            .fillMaxWidth()
            .testTag("opsConsole.cron.${job.id}"),
    ) {
        Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Icon(
                    imageVector = Icons.Rounded.Schedule,
                    contentDescription = null,
                    tint = if (job.enabled) PocketColors.Accent else PocketColors.TextDim,
                    modifier = Modifier.size(18.dp),
                )
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = job.name,
                        style = MaterialTheme.typography.titleSmall,
                        fontWeight = FontWeight.SemiBold,
                        color = PocketColors.Text,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Text(
                        text = "${job.cronExpr} · ${job.timeZone}",
                        style = MaterialTheme.typography.labelSmall,
                        fontFamily = FontFamily.Monospace,
                        color = PocketColors.TextDim,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                Switch(
                    checked = job.enabled,
                    onCheckedChange = onToggleEnabled,
                    enabled = !isLocked && !isMutating,
                    modifier = Modifier.testTag("opsConsole.cron.toggle.${job.id}"),
                )
            }

            Row(
                modifier = Modifier.horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                StatusBadge(
                    label = if (job.enabled) "Active" else "Paused",
                    color = if (job.enabled) PocketColors.Ok else PocketColors.TextDim,
                )
                SkipPermissionsDisclosureBadge(enabled = job.skipPermissionsEnabled)
                job.docWorkspaceName?.takeIf { it.isNotBlank() }?.let { vault ->
                    StatusBadge(label = vault, color = PocketColors.Accent)
                }
            }

            val meta = buildList {
                job.agentDisplayName.ifBlank { job.agent }.takeIf { it.isNotBlank() }?.let { add(it) }
                job.workspaceLabel.takeIf { it.isNotBlank() }?.let { add(it) }
                job.lastRunStatus?.let { add("Last: $it") }
                job.lastRunAt?.let { add(formatTimestamp(it)) }
            }.joinToString(" · ")
            if (meta.isNotEmpty()) {
                Text(
                    text = meta,
                    style = MaterialTheme.typography.labelSmall,
                    color = PocketColors.TextDim,
                )
            }

            job.lastError?.takeIf { it.isNotBlank() }?.let { err ->
                Text(
                    text = err,
                    style = MaterialTheme.typography.labelSmall,
                    color = PocketColors.Danger,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                OutlinedButton(
                    onClick = onRequestRunNow,
                    enabled = !isLocked && !isMutating,
                    shape = RoundedCornerShape(10.dp),
                    contentPadding = PaddingValues(horizontal = 10.dp, vertical = 4.dp),
                    modifier = Modifier
                        .height(34.dp)
                        .testTag("opsConsole.cron.runNow.${job.id}"),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.PlayArrow,
                        contentDescription = null,
                        tint = PocketColors.Accent,
                        modifier = Modifier.size(15.dp),
                    )
                    Spacer(Modifier.width(4.dp))
                    Text("Run Now", style = MaterialTheme.typography.labelMedium, color = PocketColors.Text)
                }

                Spacer(Modifier.weight(1f))

                TextButton(
                    onClick = onToggleExpand,
                    modifier = Modifier.testTag("opsConsole.cron.runsToggle.${job.id}"),
                ) {
                    Text("Runs", style = MaterialTheme.typography.labelMedium, color = PocketColors.Accent)
                    Icon(
                        imageVector = if (isExpanded) Icons.Rounded.ExpandLess else Icons.Rounded.ExpandMore,
                        contentDescription = null,
                        tint = PocketColors.Accent,
                        modifier = Modifier.size(16.dp),
                    )
                }
            }

            if (isExpanded) {
                HorizontalDivider(color = PocketColors.Border)
                when {
                    isLoadingRuns && runs.isEmpty() -> {
                        Box(modifier = Modifier.fillMaxWidth().padding(12.dp), contentAlignment = Alignment.Center) {
                            CircularProgressIndicator(modifier = Modifier.size(18.dp), strokeWidth = 2.dp)
                        }
                    }

                    runs.isEmpty() -> {
                        Text(
                            text = "No recent runs recorded.",
                            style = MaterialTheme.typography.labelSmall,
                            color = PocketColors.TextDim,
                            modifier = Modifier.padding(vertical = 6.dp),
                        )
                    }

                    else -> {
                        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            runs.forEach { run ->
                                val route = run.transcriptHashRoute(hostId = hostId)
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .clip(RoundedCornerShape(8.dp))
                                        .clickable(enabled = route != null) { route?.let(onOpenRoute) }
                                        .padding(horizontal = 6.dp, vertical = 6.dp)
                                        .testTag("opsConsole.cronRun.${run.id}"),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    StatusBadge(label = run.status, color = runStatusColor(run.status))
                                    Column(modifier = Modifier.weight(1f)) {
                                        Text(
                                            text = "${run.trigger} · ${formatTimestamp(run.startedAt)}",
                                            style = MaterialTheme.typography.labelSmall,
                                            color = PocketColors.Text,
                                        )
                                        run.error?.takeIf { it.isNotBlank() }?.let { err ->
                                            Text(
                                                text = err,
                                                style = MaterialTheme.typography.labelSmall,
                                                color = PocketColors.Danger,
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis,
                                            )
                                        }
                                    }
                                    if (route != null) {
                                        Icon(
                                            imageVector = Icons.Rounded.ChevronRight,
                                            contentDescription = "Open run transcript",
                                            tint = PocketColors.TextDim,
                                            modifier = Modifier.size(16.dp),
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
}

@Composable
private fun WebhookCard(
    webhook: OpsWebhookItem,
    isExpanded: Boolean,
    isLoadingDeliveries: Boolean,
    deliveries: List<OpsWebhookDeliveryItem>,
    defaultHostId: String?,
    onToggleExpand: () -> Unit,
    onOpenRoute: (String) -> Unit,
) {
    Surface(
        shape = RoundedCornerShape(14.dp),
        color = PocketColors.Background,
        border = BorderStroke(1.dp, PocketColors.Border),
        modifier = Modifier
            .fillMaxWidth()
            .testTag("opsConsole.webhook.${webhook.id}"),
    ) {
        Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Icon(
                    imageVector = Icons.Rounded.Webhook,
                    contentDescription = null,
                    tint = if (webhook.enabled) PocketColors.Accent else PocketColors.TextDim,
                    modifier = Modifier.size(18.dp),
                )
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = webhook.name,
                        style = MaterialTheme.typography.titleSmall,
                        fontWeight = FontWeight.SemiBold,
                        color = PocketColors.Text,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Text(
                        text = webhook.deliveryPath.ifBlank { "/api/hooks/${webhook.slug}" },
                        style = MaterialTheme.typography.labelSmall,
                        fontFamily = FontFamily.Monospace,
                        color = PocketColors.TextDim,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                StatusBadge(
                    label = if (webhook.enabled) "Enabled" else "Disabled",
                    color = if (webhook.enabled) PocketColors.Ok else PocketColors.TextDim,
                )
            }

            Row(
                modifier = Modifier.horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                if (webhook.type.isNotBlank()) {
                    StatusBadge(label = webhook.type, color = PocketColors.Accent)
                }
                val authLabel = when {
                    webhook.authMode.equals("bearer", ignoreCase = true) && webhook.hasToken -> "Bearer (configured)"
                    webhook.authMode.equals("bearer", ignoreCase = true) -> "Bearer"
                    else -> "HMAC (hidden)"
                }
                StatusBadge(label = authLabel, color = PocketColors.TextDim)
                SkipPermissionsDisclosureBadge(enabled = webhook.skipPermissionsEnabled)
            }

            val counts = webhook.deliveryCounts
            val summary = buildList {
                add("${counts.total} total")
                if (counts.ran > 0) add("${counts.ran} ran")
                if (counts.filtered > 0) add("${counts.filtered} filtered")
                if (counts.rejected > 0) add("${counts.rejected} rejected")
                if (counts.queued > 0) add("${counts.queued} queued")
                webhook.lastDeliveryAt?.let { add("Last: ${formatTimestamp(it)}") }
            }.joinToString(" · ")
            Text(
                text = summary,
                style = MaterialTheme.typography.labelSmall,
                color = PocketColors.TextDim,
            )

            webhook.lastError?.takeIf { it.isNotBlank() }?.let { err ->
                Text(
                    text = err,
                    style = MaterialTheme.typography.labelSmall,
                    color = PocketColors.Danger,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }

            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                TextButton(
                    onClick = onToggleExpand,
                    modifier = Modifier.testTag("opsConsole.webhook.deliveriesToggle.${webhook.id}"),
                ) {
                    Text("Deliveries", style = MaterialTheme.typography.labelMedium, color = PocketColors.Accent)
                    Icon(
                        imageVector = if (isExpanded) Icons.Rounded.ExpandLess else Icons.Rounded.ExpandMore,
                        contentDescription = null,
                        tint = PocketColors.Accent,
                        modifier = Modifier.size(16.dp),
                    )
                }
            }

            if (isExpanded) {
                HorizontalDivider(color = PocketColors.Border)
                when {
                    isLoadingDeliveries && deliveries.isEmpty() -> {
                        Box(modifier = Modifier.fillMaxWidth().padding(12.dp), contentAlignment = Alignment.Center) {
                            CircularProgressIndicator(modifier = Modifier.size(18.dp), strokeWidth = 2.dp)
                        }
                    }

                    deliveries.isEmpty() -> {
                        Text(
                            text = "No deliveries recorded yet.",
                            style = MaterialTheme.typography.labelSmall,
                            color = PocketColors.TextDim,
                            modifier = Modifier.padding(vertical = 6.dp),
                        )
                    }

                    else -> {
                        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            deliveries.forEach { delivery ->
                                val route = delivery.transcriptHashRoute(defaultHostId = defaultHostId)
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .clip(RoundedCornerShape(8.dp))
                                        .clickable(enabled = route != null) { route?.let(onOpenRoute) }
                                        .padding(horizontal = 6.dp, vertical = 6.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    StatusBadge(label = delivery.status, color = runStatusColor(delivery.status))
                                    Column(modifier = Modifier.weight(1f)) {
                                        val title = buildList {
                                            delivery.issueKey?.let { add(it) }
                                            delivery.event?.let { add(it) }
                                            add(formatTimestamp(delivery.receivedAt))
                                        }.joinToString(" · ")
                                        Text(
                                            text = title,
                                            style = MaterialTheme.typography.labelSmall,
                                            color = PocketColors.Text,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                        (delivery.error ?: delivery.reason)?.takeIf { it.isNotBlank() }?.let { note ->
                                            Text(
                                                text = note,
                                                style = MaterialTheme.typography.labelSmall,
                                                color = if (delivery.error != null) PocketColors.Danger else PocketColors.TextDim,
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis,
                                            )
                                        }
                                    }
                                    if (route != null) {
                                        Icon(
                                            imageVector = Icons.Rounded.ChevronRight,
                                            contentDescription = "Open delivery transcript",
                                            tint = PocketColors.TextDim,
                                            modifier = Modifier.size(16.dp),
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
}

@Composable
private fun CiBuildOpsCard(
    build: OpsCiBuildWatchItem,
    colorBadge: HostColorBadgeInfo?,
    onViewLogs: () -> Unit,
) {
    Surface(
        shape = RoundedCornerShape(14.dp),
        color = PocketColors.Background,
        border = BorderStroke(1.dp, PocketColors.Border),
        modifier = Modifier
            .fillMaxWidth()
            .testTag("opsConsole.ci.${build.watchId}"),
    ) {
        Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Column(modifier = Modifier.weight(1f)) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Text(
                            text = build.repoName,
                            style = MaterialTheme.typography.titleSmall,
                            fontWeight = FontWeight.SemiBold,
                            color = PocketColors.Text,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f, fill = false),
                        )
                        if (colorBadge != null) {
                            HostColorBadgePill(badge = colorBadge, isDarkSurface = false, compact = true)
                        }
                    }
                    val meta = buildList {
                        add(build.branch)
                        build.shortSha.takeIf { it.isNotEmpty() }?.let { add(it) }
                        build.primaryBuildKey?.let { add(it) }
                    }.joinToString(" · ")
                    Text(
                        text = meta,
                        style = MaterialTheme.typography.labelSmall,
                        fontFamily = FontFamily.Monospace,
                        color = PocketColors.TextDim,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                CiStatePill(state = build.state)
            }
            if (build.chatTitle.isNotBlank()) {
                Text(
                    text = build.chatTitle,
                    style = MaterialTheme.typography.bodySmall,
                    color = PocketColors.TextDim,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                OutlinedButton(
                    onClick = onViewLogs,
                    shape = RoundedCornerShape(10.dp),
                    contentPadding = PaddingValues(horizontal = 12.dp, vertical = 4.dp),
                    modifier = Modifier
                        .height(34.dp)
                        .testTag("opsConsole.ci.viewLogs.${build.watchId}"),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Description,
                        contentDescription = null,
                        tint = PocketColors.Accent,
                        modifier = Modifier.size(14.dp),
                    )
                    Spacer(Modifier.width(5.dp))
                    Text("View Logs", style = MaterialTheme.typography.labelMedium, color = PocketColors.Text)
                }
            }
        }
    }
}

@Composable
private fun SkipPermissionsDisclosureBadge(enabled: Boolean) {
    val color = if (enabled) PocketColors.Warn else PocketColors.TextDim
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(3.dp),
        modifier = Modifier
            .background(color.copy(alpha = 0.14f), CircleShape)
            .padding(horizontal = 8.dp, vertical = 3.dp),
    ) {
        Icon(
            imageVector = if (enabled) Icons.Rounded.WarningAmber else Icons.Rounded.Shield,
            contentDescription = null,
            tint = color,
            modifier = Modifier.size(11.dp),
        )
        Text(
            text = if (enabled) "Skip permissions ON" else "Approvals required",
            fontSize = 10.sp,
            fontWeight = FontWeight.SemiBold,
            color = color,
        )
    }
}

@Composable
private fun StatusBadge(label: String, color: Color) {
    Text(
        text = label,
        fontSize = 10.sp,
        fontWeight = FontWeight.SemiBold,
        color = color,
        modifier = Modifier
            .background(color.copy(alpha = 0.14f), CircleShape)
            .padding(horizontal = 8.dp, vertical = 3.dp),
    )
}

@Composable
private fun EmptyOpsPane(message: String) {
    Box(
        modifier = Modifier.fillMaxSize().padding(32.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = message,
            style = MaterialTheme.typography.bodyMedium,
            color = PocketColors.TextDim,
            textAlign = TextAlign.Center,
        )
    }
}

private fun runStatusColor(status: String): Color = when (status.lowercase()) {
    "succeeded", "ran", "passed" -> PocketColors.Ok
    "failed", "rejected", "error" -> PocketColors.Danger
    "running", "starting", "queued" -> PocketColors.Accent
    else -> PocketColors.TextDim
}

private fun formatTimestamp(epochMs: Long): String {
    if (epochMs <= 0L) return ""
    return try {
        DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.SHORT).format(Date(epochMs))
    } catch (_: Exception) {
        ""
    }
}
