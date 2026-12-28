package com.shifamily.pocketagent.ui.admin

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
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
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.ArrowCircleDown
import androidx.compose.material.icons.rounded.ArrowCircleUp
import androidx.compose.material.icons.rounded.Cancel
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.CheckCircle
import androidx.compose.material.icons.rounded.ChevronRight
import androidx.compose.material.icons.rounded.Dns
import androidx.compose.material.icons.rounded.HealthAndSafety
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.RestartAlt
import androidx.compose.material.icons.rounded.Terminal
import androidx.compose.material.icons.rounded.UnfoldMore
import androidx.compose.material.icons.rounded.VerifiedUser
import androidx.compose.material.icons.rounded.VpnKey
import androidx.compose.material.icons.rounded.Warning
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.SegmentedButton
import androidx.compose.material3.SegmentedButtonDefaults
import androidx.compose.material3.SingleChoiceSegmentedButtonRow
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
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
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.shifamily.pocketagent.core.AgentCliSetupState
import com.shifamily.pocketagent.core.AgentCliStatusItem
import com.shifamily.pocketagent.core.AgentInstallAction
import com.shifamily.pocketagent.core.AgentInstallLiveJobState
import com.shifamily.pocketagent.core.AppLockPolicy
import com.shifamily.pocketagent.core.FleetAdminHostSummary
import com.shifamily.pocketagent.core.FleetDrainBlockerDto
import com.shifamily.pocketagent.core.FleetDrainStateDto
import com.shifamily.pocketagent.core.FleetHostRestartPhase
import com.shifamily.pocketagent.core.FleetHostVersionStatus
import com.shifamily.pocketagent.core.FleetVersionDriftState
import com.shifamily.pocketagent.core.HostColorBadgeInfo
import com.shifamily.pocketagent.core.HostColorTagResolver
import com.shifamily.pocketagent.core.NativeFleetAdminStore
import com.shifamily.pocketagent.core.NativeFleetAdminTab
import com.shifamily.pocketagent.core.NativeFleetAdminUiState
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.ServerKind
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.ui.chrome.HostColorBadgePill
import com.shifamily.pocketagent.ui.theme.PocketColors
import kotlinx.coroutines.launch
import java.util.UUID

private data class RestartTargetContext(
    val requestId: String = UUID.randomUUID().toString(),
    val hostId: String?,
    val hostLabel: String,
    val colorBadge: HostColorBadgeInfo?,
    val runningSessions: Int?,
    val blockers: List<FleetDrainBlockerDto>,
    val force: Boolean,
    val restartSupported: Boolean? = null,
    val isCheckingFreshDrain: Boolean = false,
    val freshDrainError: String? = null,
)

/**
 * Native Jetpack Compose Fleet Admin Console (PA-415, mirroring iOS PA-403).
 *
 * Manages PocketAgent Hub and standalone hosts directly from Android phone, foldable, or tablet:
 * 1. **Hosts & Drain/Restart** — online status, protocol compatibility vs version drift badges,
 *    active sessions count, drain blockers, per-host [HostColorBadgePill] safety badge, and
 *    2-step destructive confirmation for `POST /api/admin/restart` (`{ force }` ONLY) with
 *    post-restart live `/health` liveness proof polling.
 * 2. **Closed-Enum Agent CLI Updater** — installed vs available versions for closed-enum CLIs
 *    (`claude`, `codex`, `opencode`, `agy`, `pi`) with live SSE progress streaming. Never sends
 *    raw executables or argv.
 * 3. **Zero-Secret Providers & MCP Health Inspector** — embeds [NativeProvidersHealthScreen].
 * 4. **PA-224 Device Approval** — 1-tap toolbar & card access to [NativeDeviceApprovalScreen].
 *
 * Strictly memory-only; refuses access and wipes immediately while App Lock is active, on logout,
 * or on server switch.
 */
@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
fun NativeFleetAdminScreen(
    adminStore: NativeFleetAdminStore,
    profile: ServerProfile?,
    initialHostId: String? = null,
    initialTab: NativeFleetAdminTab = NativeFleetAdminTab.HOSTS,
    isLocked: Boolean,
    onOpenDeviceApproval: () -> Unit,
    onRequestSignIn: (() -> Unit)? = null,
    onHaptic: (NativeHapticStyle) -> Unit = {},
    onDismiss: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val uiState by adminStore.state.collectAsState()
    val coroutineScope = rememberCoroutineScope()

    var activeTab by remember(initialTab) { mutableStateOf(initialTab) }
    var hostMenuExpanded by remember { mutableStateOf(false) }
    var restartStep1Target by remember { mutableStateOf<RestartTargetContext?>(null) }
    var restartStep2Target by remember { mutableStateOf<RestartTargetContext?>(null) }

    val enabledHubHosts = remember(uiState.hosts) {
        uiState.hosts.filter { it.enabled && it.hubHostId != null }
    }

    fun cleanupAndDismiss() {
        restartStep1Target = null
        restartStep2Target = null
        adminStore.clearAll()
        onDismiss()
    }

    suspend fun refreshActiveTab() {
        when (activeTab) {
            NativeFleetAdminTab.HOSTS -> adminStore.refreshHosts(
                profile = profile,
                preferredHostId = adminStore.currentState.selectedHostId,
            )
            NativeFleetAdminTab.AGENT_CLIS -> adminStore.refreshAgentClis(
                profile = profile,
                hostId = adminStore.currentState.selectedHostId,
            )
            NativeFleetAdminTab.PROVIDERS_MCP -> adminStore.refreshProvidersAndMcp(
                profile = profile,
                hostId = adminStore.currentState.selectedHostId,
            )
        }
    }

    BackHandler(enabled = true) {
        cleanupAndDismiss()
    }

    LaunchedEffect(isLocked) {
        if (isLocked) {
            restartStep1Target = null
            restartStep2Target = null
            adminStore.setLocked(true)
            onDismiss()
        }
    }

    LaunchedEffect(profile?.id, isLocked) {
        if (isLocked || !AppLockPolicy.allowsFleetAdminPresentation(isLocked = isLocked)) {
            onDismiss()
            return@LaunchedEffect
        }
        adminStore.refreshHosts(profile = profile, preferredHostId = initialHostId)
        val currentHost = adminStore.currentState.selectedHostId
        when (activeTab) {
            NativeFleetAdminTab.AGENT_CLIS -> adminStore.refreshAgentClis(profile = profile, hostId = currentHost)
            NativeFleetAdminTab.PROVIDERS_MCP -> adminStore.refreshProvidersAndMcp(profile = profile, hostId = currentHost)
            NativeFleetAdminTab.HOSTS -> Unit
        }
    }

    LaunchedEffect(activeTab, isLocked) {
        if (isLocked) return@LaunchedEffect
        val cur = adminStore.currentState
        when (activeTab) {
            NativeFleetAdminTab.HOSTS -> {
                if (cur.hosts.isEmpty() && !cur.isLoadingHosts) {
                    adminStore.refreshHosts(profile = profile, preferredHostId = initialHostId)
                }
            }
            NativeFleetAdminTab.AGENT_CLIS -> {
                if (cur.cliStatuses.isEmpty() && !cur.isLoadingClis &&
                    !NativeFleetAdminStore.requiresHostSelection(profile, cur.selectedHostId)
                ) {
                    adminStore.refreshAgentClis(profile = profile, hostId = cur.selectedHostId)
                }
            }
            NativeFleetAdminTab.PROVIDERS_MCP -> {
                if (cur.providersHealth == null && !cur.isLoadingProviders &&
                    !NativeFleetAdminStore.requiresHostSelection(profile, cur.selectedHostId)
                ) {
                    adminStore.refreshProvidersAndMcp(profile = profile, hostId = cur.selectedHostId)
                }
            }
        }
    }

    DisposableEffect(Unit) {
        onDispose {
            adminStore.clearAll()
        }
    }

    Surface(
        color = PocketColors.Elevated,
        modifier = modifier
            .fillMaxSize()
            .statusBarsPadding()
            .navigationBarsPadding()
            .semantics { testTagsAsResourceId = true }
            .testTag("fleetAdmin.sheet"),
    ) {
        Column(modifier = Modifier.fillMaxSize()) {
            // Top bar + segmented tabs + Hub host picker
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
                                if (!isLocked && !uiState.isAnyLoading && profile != null) {
                                    onHaptic(NativeHapticStyle.LIGHT)
                                    coroutineScope.launch { refreshActiveTab() }
                                }
                            },
                            enabled = !isLocked && !uiState.isAnyLoading && profile != null,
                            modifier = Modifier.testTag("fleetAdmin.refreshButton"),
                        ) {
                            if (uiState.isAnyLoading) {
                                CircularProgressIndicator(
                                    modifier = Modifier.size(18.dp),
                                    strokeWidth = 2.dp,
                                    color = PocketColors.Accent,
                                )
                            } else {
                                Icon(
                                    imageVector = Icons.Rounded.Refresh,
                                    contentDescription = "Refresh Fleet Admin",
                                    tint = PocketColors.Text,
                                )
                            }
                        }

                        Column(modifier = Modifier.weight(1f).padding(horizontal = 4.dp)) {
                            Text(
                                text = "Fleet Admin",
                                style = MaterialTheme.typography.titleMedium,
                                fontWeight = FontWeight.SemiBold,
                                color = PocketColors.Text,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            if (profile != null && !isLocked) {
                                Text(
                                    text = profile.name,
                                    style = MaterialTheme.typography.labelSmall,
                                    color = PocketColors.TextDim,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }

                        IconButton(
                            onClick = {
                                if (AppLockPolicy.allowsDeviceApprovalPresentation(isLocked = isLocked) && profile != null) {
                                    onHaptic(NativeHapticStyle.LIGHT)
                                    onOpenDeviceApproval()
                                }
                            },
                            enabled = !isLocked && profile != null,
                            modifier = Modifier.testTag("fleetAdmin.approveDeviceButton"),
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.VpnKey,
                                contentDescription = "Approve Device (PA-224)",
                                tint = PocketColors.Text,
                            )
                        }

                        TextButton(
                            onClick = ::cleanupAndDismiss,
                            modifier = Modifier.testTag("fleetAdmin.doneButton"),
                        ) {
                            Text(
                                text = "Done",
                                fontWeight = FontWeight.SemiBold,
                                color = PocketColors.Accent,
                            )
                        }
                    }

                    if (!isLocked && AppLockPolicy.allowsFleetAdminPresentation(isLocked = isLocked)) {
                        Box(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 16.dp)
                                .padding(bottom = 10.dp),
                            contentAlignment = Alignment.Center,
                        ) {
                            Column(
                                modifier = Modifier.fillMaxWidth().widthIn(max = 840.dp),
                                verticalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                SingleChoiceSegmentedButtonRow(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .testTag("fleetAdmin.tabPicker"),
                                ) {
                                    val tabs = NativeFleetAdminTab.entries
                                    tabs.forEachIndexed { index, tab ->
                                        SegmentedButton(
                                            selected = activeTab == tab,
                                            onClick = { activeTab = tab },
                                            shape = SegmentedButtonDefaults.itemShape(
                                                index = index,
                                                count = tabs.size,
                                            ),
                                            colors = SegmentedButtonDefaults.colors(
                                                activeContainerColor = PocketColors.Accent.copy(alpha = 0.14f),
                                                activeContentColor = PocketColors.Accent,
                                                inactiveContainerColor = PocketColors.Background,
                                                inactiveContentColor = PocketColors.Text,
                                            ),
                                            modifier = Modifier.testTag("fleetAdmin.tab.${tab.name.lowercase()}"),
                                        ) {
                                            Text(
                                                text = tab.title,
                                                style = MaterialTheme.typography.labelMedium,
                                                fontWeight = FontWeight.SemiBold,
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis,
                                            )
                                        }
                                    }
                                }

                                // Explicit Hub host picker on Agent CLIs & Providers & MCP tabs
                                if (profile?.kind == ServerKind.HUB &&
                                    enabledHubHosts.isNotEmpty() &&
                                    activeTab != NativeFleetAdminTab.HOSTS
                                ) {
                                    Row(
                                        modifier = Modifier.fillMaxWidth(),
                                        verticalAlignment = Alignment.CenterVertically,
                                    ) {
                                        Text(
                                            text = "Target Host",
                                            style = MaterialTheme.typography.labelMedium,
                                            fontWeight = FontWeight.SemiBold,
                                            color = PocketColors.TextDim,
                                        )
                                        Spacer(Modifier.weight(1f))
                                        Box {
                                            val selected = uiState.selectedHostSummary
                                            val selectedBadge = selected?.let {
                                                HostColorTagResolver.resolveBadge(
                                                    profile = profile,
                                                    hostId = it.hubHostId,
                                                    hostLabel = it.label,
                                                )
                                            }
                                            Surface(
                                                shape = RoundedCornerShape(8.dp),
                                                color = PocketColors.Elevated,
                                                border = BorderStroke(1.dp, PocketColors.Border),
                                                modifier = Modifier
                                                    .clickable { hostMenuExpanded = true }
                                                    .testTag("fleetAdmin.hostPicker"),
                                            ) {
                                                Row(
                                                    modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
                                                    verticalAlignment = Alignment.CenterVertically,
                                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                                ) {
                                                    if (selectedBadge != null) {
                                                        HostColorBadgePill(badge = selectedBadge, compact = true)
                                                    } else {
                                                        Text(
                                                            text = selected?.label ?: "Select Host",
                                                            style = MaterialTheme.typography.labelMedium,
                                                            fontWeight = FontWeight.SemiBold,
                                                            color = PocketColors.Accent,
                                                        )
                                                    }
                                                    Icon(
                                                        imageVector = Icons.Rounded.UnfoldMore,
                                                        contentDescription = "Choose Hub host",
                                                        tint = PocketColors.TextDim,
                                                        modifier = Modifier.size(16.dp),
                                                    )
                                                }
                                            }
                                            DropdownMenu(
                                                expanded = hostMenuExpanded,
                                                onDismissRequest = { hostMenuExpanded = false },
                                                containerColor = PocketColors.Background,
                                            ) {
                                                enabledHubHosts.forEach { host ->
                                                    val hubId = host.hubHostId ?: return@forEach
                                                    val isSelected = hubId == uiState.selectedHostId
                                                    DropdownMenuItem(
                                                        text = {
                                                            Text(
                                                                text = host.label,
                                                                fontWeight = if (isSelected) FontWeight.SemiBold else FontWeight.Normal,
                                                                color = PocketColors.Text,
                                                            )
                                                        },
                                                        leadingIcon = {
                                                            Icon(
                                                                imageVector = if (isSelected) Icons.Rounded.Check else Icons.Rounded.Dns,
                                                                contentDescription = null,
                                                                tint = if (isSelected) PocketColors.Accent else PocketColors.TextDim,
                                                                modifier = Modifier.size(18.dp),
                                                            )
                                                        },
                                                        onClick = {
                                                            hostMenuExpanded = false
                                                            adminStore.selectHost(hubId)
                                                            coroutineScope.launch {
                                                                when (activeTab) {
                                                                    NativeFleetAdminTab.AGENT_CLIS ->
                                                                        adminStore.refreshAgentClis(profile, hubId)
                                                                    NativeFleetAdminTab.PROVIDERS_MCP ->
                                                                        adminStore.refreshProvidersAndMcp(profile, hubId)
                                                                    NativeFleetAdminTab.HOSTS -> Unit
                                                                }
                                                            }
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
                    HorizontalDivider(color = PocketColors.Border)
                }
            }

            if (isLocked || !AppLockPolicy.allowsFleetAdminPresentation(isLocked = isLocked)) {
                AdminLockedPlaceholder(
                    message = "Unlock PocketAgent to open the Fleet Admin Console.",
                    testTag = "fleetAdmin.lockedPlaceholder",
                )
            } else {
                when (activeTab) {
                    NativeFleetAdminTab.HOSTS -> HostsTabContent(
                        uiState = uiState,
                        profile = profile,
                        isLocked = isLocked,
                        onRefresh = {
                            coroutineScope.launch {
                                adminStore.refreshHosts(profile, adminStore.currentState.selectedHostId)
                            }
                        },
                        onOpenDeviceApproval = {
                            if (AppLockPolicy.allowsDeviceApprovalPresentation(isLocked = isLocked)) {
                                onOpenDeviceApproval()
                            }
                        },
                        onCheckDrain = { host ->
                            coroutineScope.launch {
                                adminStore.refreshDrainState(profile, host.hubHostId)
                            }
                        },
                        onRequestRestart = { host, drainState, colorBadge ->
                            val initialBlockers = drainState?.blockers.orEmpty()
                            val target = RestartTargetContext(
                                hostId = host.hubHostId,
                                hostLabel = host.label,
                                colorBadge = colorBadge,
                                runningSessions = host.safeRunningSessions,
                                blockers = initialBlockers,
                                force = initialBlockers.isNotEmpty(),
                                restartSupported = drainState?.restartSupported,
                                isCheckingFreshDrain = true,
                            )
                            restartStep1Target = target
                            coroutineScope.launch {
                                val fresh = adminStore.refreshDrainState(profile, host.hubHostId)
                                val current = restartStep1Target
                                if (current != null && current.requestId == target.requestId && !isLocked) {
                                    restartStep1Target = if (fresh != null) {
                                        current.copy(
                                            blockers = fresh.blockers,
                                            force = fresh.isBlocked,
                                            restartSupported = fresh.restartSupported,
                                            isCheckingFreshDrain = false,
                                            freshDrainError = null,
                                        )
                                    } else {
                                        current.copy(
                                            blockers = emptyList(),
                                            force = false,
                                            isCheckingFreshDrain = false,
                                            freshDrainError = "Could not verify live drain state; clean drain (force: false) will be attempted.",
                                        )
                                    }
                                }
                            }
                        },
                        onInspectHost = { host ->
                            adminStore.selectHost(host.hubHostId)
                            activeTab = NativeFleetAdminTab.AGENT_CLIS
                            coroutineScope.launch {
                                adminStore.refreshAgentClis(profile, host.hubHostId)
                            }
                        },
                        onRequestSignIn = onRequestSignIn?.let { fn ->
                            {
                                cleanupAndDismiss()
                                fn()
                            }
                        },
                    )

                    NativeFleetAdminTab.AGENT_CLIS -> AgentClisTabContent(
                        uiState = uiState,
                        profile = profile,
                        isLocked = isLocked,
                        onRefresh = { probeRemote ->
                            coroutineScope.launch {
                                adminStore.refreshAgentClis(
                                    profile = profile,
                                    hostId = adminStore.currentState.selectedHostId,
                                    probeRemote = probeRemote,
                                )
                            }
                        },
                        onTriggerAction = { cli, action ->
                            onHaptic(NativeHapticStyle.LIGHT)
                            adminStore.startAgentCliInstallOrUpdate(
                                profile = profile,
                                hostId = adminStore.currentState.selectedHostId,
                                cliId = cli.id,
                                action = action,
                            )
                        },
                        onRequestSignIn = onRequestSignIn?.let { fn ->
                            {
                                cleanupAndDismiss()
                                fn()
                            }
                        },
                    )

                    NativeFleetAdminTab.PROVIDERS_MCP -> NativeProvidersHealthScreen(
                        adminStore = adminStore,
                        profile = profile,
                        hostId = uiState.selectedHostId,
                        isLocked = isLocked,
                    )
                }
            }
        }
    }

    // Step 1 of 2-step destructive host restart confirmation
    val step1 = restartStep1Target
    if (step1 != null && !isLocked) {
        AlertDialog(
            onDismissRequest = { restartStep1Target = null },
            containerColor = PocketColors.Background,
            modifier = Modifier
                .semantics { testTagsAsResourceId = true }
                .testTag("fleetAdmin.restartStep1Sheet"),
            title = {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(
                        text = "Step 1 of 2: Review Impact",
                        style = MaterialTheme.typography.labelSmall,
                        fontWeight = FontWeight.SemiBold,
                        color = PocketColors.Danger,
                    )
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Warning,
                            contentDescription = null,
                            tint = PocketColors.Danger,
                        )
                        Text(
                            text = "Restart ${step1.hostLabel}?",
                            style = MaterialTheme.typography.titleMedium,
                            fontWeight = FontWeight.SemiBold,
                            color = PocketColors.Text,
                        )
                    }
                    step1.colorBadge?.let { badge ->
                        HostColorBadgePill(badge = badge, compact = false)
                    }
                }
            },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    val sessions = step1.runningSessions
                    if (sessions != null) {
                        Text(
                            text = if (sessions == 0) {
                                "0 active sessions reported on ${step1.hostLabel}."
                            } else {
                                "$sessions active session${if (sessions == 1) "" else "s"} currently running on ${step1.hostLabel}."
                            },
                            style = MaterialTheme.typography.bodySmall,
                            fontWeight = FontWeight.SemiBold,
                            color = if (sessions > 0) PocketColors.Warn else PocketColors.Text,
                        )
                    }
                    if (step1.isCheckingFreshDrain) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            CircularProgressIndicator(
                                modifier = Modifier.size(14.dp),
                                strokeWidth = 2.dp,
                                color = PocketColors.Accent,
                            )
                            Text(
                                text = "Checking live drain state…",
                                style = MaterialTheme.typography.bodySmall,
                                color = PocketColors.TextDim,
                            )
                        }
                    } else if (step1.restartSupported == false) {
                        Text(
                            text = "Supervisor restart is not enabled on ${step1.hostLabel}.",
                            style = MaterialTheme.typography.bodySmall,
                            fontWeight = FontWeight.SemiBold,
                            color = PocketColors.Danger,
                        )
                    } else if (step1.blockers.isNotEmpty()) {
                        Text(
                            text = "${step1.blockers.size} in-flight turn${if (step1.blockers.size == 1) "" else "s"} will be interrupted (force: true):",
                            style = MaterialTheme.typography.bodySmall,
                            fontWeight = FontWeight.SemiBold,
                            color = PocketColors.Danger,
                        )
                        step1.blockers.take(5).forEach { blocker ->
                            Text(
                                text = "• ${blocker.title} — ${blocker.reason.displayLabel}",
                                style = MaterialTheme.typography.bodySmall,
                                color = PocketColors.Text,
                            )
                        }
                    } else {
                        Text(
                            text = step1.freshDrainError
                                ?: "No mid-turn blockers detected. The server will perform a clean drain (force: false) and exit with a non-zero code so its supervisor restarts it.",
                            style = MaterialTheme.typography.bodySmall,
                            color = if (step1.freshDrainError != null) PocketColors.Warn else PocketColors.TextDim,
                        )
                    }
                    if (!step1.isCheckingFreshDrain && step1.restartSupported != false) {
                        Text(
                            text = "PocketAgent never downloads or replaces its own code. Only { force: ${step1.force} } is sent to POST /api/admin/restart.",
                            style = MaterialTheme.typography.labelSmall,
                            color = PocketColors.TextDim,
                        )
                    }
                }
            },
            confirmButton = {
                Button(
                    onClick = {
                        val freshDrain = adminStore.currentState.drainStateByHostKey[
                            NativeFleetAdminStore.hostCacheKey(step1.hostId),
                        ]
                        val next = if (freshDrain != null && step1.freshDrainError == null) {
                            step1.copy(
                                blockers = freshDrain.blockers,
                                force = freshDrain.isBlocked,
                                restartSupported = freshDrain.restartSupported,
                            )
                        } else {
                            step1
                        }
                        restartStep1Target = null
                        if (!isLocked && next.restartSupported != false) {
                            restartStep2Target = next
                        }
                    },
                    enabled = !step1.isCheckingFreshDrain && step1.restartSupported != false,
                    colors = ButtonDefaults.buttonColors(
                        containerColor = PocketColors.Danger,
                        contentColor = Color.White,
                    ),
                    modifier = Modifier.testTag("fleetAdmin.restartStep1ContinueButton"),
                ) {
                    Text("Continue to Final Confirmation")
                }
            },
            dismissButton = {
                TextButton(onClick = { restartStep1Target = null }) {
                    Text("Cancel", color = PocketColors.TextDim)
                }
            },
        )
    }

    // Step 2 of 2-step destructive host restart confirmation
    val step2 = restartStep2Target
    if (step2 != null && !isLocked) {
        val badgeDesc = step2.colorBadge?.let { " [${it.tag.displayName} badge]" }.orEmpty()
        val sessionWarn = (step2.runningSessions ?: 0).let { count ->
            if (count > 0) " Active sessions: $count." else ""
        }
        val blockerWarn = if (step2.blockers.isEmpty()) {
            " Clean drain (force: false)."
        } else {
            " ${step2.blockers.size} mid-turn blocker(s) will be interrupted (force: true)."
        }
        AlertDialog(
            onDismissRequest = { restartStep2Target = null },
            containerColor = PocketColors.Background,
            modifier = Modifier
                .semantics { testTagsAsResourceId = true }
                .testTag("fleetAdmin.restartStep2Dialog"),
            title = {
                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text(
                        text = if (step2.force) {
                            "Final Step: Force Restart ${step2.hostLabel}?"
                        } else {
                            "Final Step: Restart ${step2.hostLabel}?"
                        },
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.SemiBold,
                        color = PocketColors.Text,
                    )
                    step2.colorBadge?.let { badge ->
                        HostColorBadgePill(badge = badge, compact = true)
                    }
                }
            },
            text = {
                Text(
                    text = "Final confirmation: send POST /api/admin/restart ({ force: ${step2.force} }) to ${step2.hostLabel}$badgeDesc.$sessionWarn$blockerWarn",
                    style = MaterialTheme.typography.bodySmall,
                    color = PocketColors.TextDim,
                )
            },
            confirmButton = {
                Button(
                    onClick = {
                        val target = step2
                        restartStep2Target = null
                        coroutineScope.launch {
                            val outcome = adminStore.requestHostRestart(
                                profile = profile,
                                hostId = target.hostId,
                                targetHostName = target.hostLabel,
                                force = target.force,
                                step1WarningReviewed = true,
                                step2DestructiveConfirmed = true,
                            )
                            onHaptic(if (outcome != null) NativeHapticStyle.SUCCESS else NativeHapticStyle.ERROR)
                        }
                    },
                    colors = ButtonDefaults.buttonColors(
                        containerColor = PocketColors.Danger,
                        contentColor = Color.White,
                    ),
                    modifier = Modifier.testTag("fleetAdmin.restartStep2ConfirmButton"),
                ) {
                    Text(
                        text = if (step2.force) {
                            "Interrupt Work & Restart"
                        } else {
                            "Drain & Restart ${step2.hostLabel}"
                        },
                    )
                }
            },
            dismissButton = {
                TextButton(onClick = { restartStep2Target = null }) {
                    Text("Cancel", color = PocketColors.TextDim)
                }
            },
        )
    }
}

// ---- Tab 1: Hosts Health & Drain/Restart ----

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun HostsTabContent(
    uiState: NativeFleetAdminUiState,
    profile: ServerProfile?,
    isLocked: Boolean,
    onRefresh: () -> Unit,
    onOpenDeviceApproval: () -> Unit,
    onCheckDrain: (FleetAdminHostSummary) -> Unit,
    onRequestRestart: (FleetAdminHostSummary, FleetDrainStateDto?, HostColorBadgeInfo?) -> Unit,
    onInspectHost: (FleetAdminHostSummary) -> Unit,
    onRequestSignIn: (() -> Unit)?,
) {
    PullToRefreshBox(
        isRefreshing = uiState.isLoadingHosts,
        onRefresh = { if (!isLocked) onRefresh() },
        modifier = Modifier.fillMaxSize(),
    ) {
        Box(modifier = Modifier.fillMaxSize(), contentAlignment = Alignment.TopCenter) {
            LazyColumn(
                modifier = Modifier
                    .fillMaxSize()
                    .widthIn(max = 840.dp)
                    .testTag("fleetAdmin.hostsList"),
                contentPadding = PaddingValues(16.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                fleetAdminBanners(uiState = uiState, onRequestSignIn = onRequestSignIn)

                when (val phase = uiState.restartPhase) {
                    is FleetHostRestartPhase.Restarting -> item(key = "restarting") {
                        AdminCard(modifier = Modifier.testTag("fleetAdmin.restartingBanner")) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                CircularProgressIndicator(
                                    modifier = Modifier.size(16.dp),
                                    strokeWidth = 2.dp,
                                    color = PocketColors.Accent,
                                )
                                Text(
                                    text = "Draining and restarting ${phase.hostLabel}. Waiting for live /health…",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = PocketColors.Text,
                                )
                            }
                        }
                    }
                    is FleetHostRestartPhase.BackOnline -> item(key = "backOnline") {
                        AdminBanner(
                            message = "${phase.hostLabel} is back online (v${phase.version}).",
                            isError = false,
                            testTag = "fleetAdmin.backOnlineBanner",
                        )
                    }
                    is FleetHostRestartPhase.TimedOut -> item(key = "timedOut") {
                        AdminBanner(
                            message = "${phase.hostLabel} has not answered /health yet. Verify its supervisor restart policy (systemd Restart=on-failure, Docker unless-stopped, or launchd KeepAlive).",
                            isError = true,
                            testTag = "fleetAdmin.timedOutBanner",
                        )
                    }
                    FleetHostRestartPhase.Idle -> Unit
                }

                // Quick PA-224 Device Approval link
                item(key = "approveDeviceRow") {
                    Surface(
                        shape = RoundedCornerShape(14.dp),
                        color = PocketColors.Background,
                        border = BorderStroke(1.dp, PocketColors.Border),
                        modifier = Modifier
                            .fillMaxWidth()
                            .clickable(enabled = !isLocked && profile != null) { onOpenDeviceApproval() }
                            .testTag("fleetAdmin.approveDeviceRow"),
                    ) {
                        Row(
                            modifier = Modifier.fillMaxWidth().padding(14.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.VpnKey,
                                contentDescription = null,
                                tint = PocketColors.Accent,
                                modifier = Modifier.size(22.dp),
                            )
                            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                Text(
                                    text = "Approve a New Device (PA-224)",
                                    style = MaterialTheme.typography.titleSmall,
                                    fontWeight = FontWeight.SemiBold,
                                    color = PocketColors.Text,
                                )
                                Text(
                                    text = "Authorize a tablet, iPad, Mac, or browser using its XXXX-XXXX code.",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = PocketColors.TextDim,
                                )
                            }
                            Icon(
                                imageVector = Icons.Rounded.ChevronRight,
                                contentDescription = null,
                                tint = PocketColors.TextDim,
                            )
                        }
                    }
                }

                if (uiState.isLoadingHosts && uiState.hosts.isEmpty()) {
                    item(key = "hostsLoading") {
                        AdminCard {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                CircularProgressIndicator(
                                    modifier = Modifier.size(16.dp),
                                    strokeWidth = 2.dp,
                                    color = PocketColors.Accent,
                                )
                                Text(
                                    text = "Loading host health and drain state…",
                                    style = MaterialTheme.typography.bodyMedium,
                                    color = PocketColors.TextDim,
                                )
                            }
                        }
                    }
                } else if (uiState.hosts.isEmpty()) {
                    item(key = "hostsEmpty") {
                        AdminCard {
                            Text(
                                text = "No hosts available.",
                                style = MaterialTheme.typography.bodySmall,
                                color = PocketColors.TextDim,
                            )
                        }
                    }
                } else {
                    item(key = "hostsHeader") {
                        AdminSectionHeader(
                            if (profile?.kind == ServerKind.HUB) {
                                "Hub Hosts (${uiState.hosts.size})"
                            } else {
                                "Server Health"
                            },
                        )
                    }
                    items(items = uiState.hosts, key = { "host-${it.id}" }) { host ->
                        val colorBadge = HostColorTagResolver.resolveBadge(
                            profile = profile,
                            hostId = host.hubHostId,
                            hostLabel = host.label,
                        )
                        val drainState = host.drainState
                            ?: uiState.drainStateByHostKey[NativeFleetAdminStore.hostCacheKey(host.hubHostId)]
                        HostSummaryCard(
                            host = host,
                            colorBadge = colorBadge,
                            drainState = drainState,
                            isLoadingDrain = uiState.isLoadingDrainState,
                            isRestarting = uiState.isRestarting,
                            isLocked = isLocked,
                            onCheckDrain = { onCheckDrain(host) },
                            onRestartClick = { onRequestRestart(host, drainState, colorBadge) },
                            onInspectClick = if (host.hubHostId != null && host.enabled) {
                                { onInspectHost(host) }
                            } else {
                                null
                            },
                        )
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun HostSummaryCard(
    host: FleetAdminHostSummary,
    colorBadge: HostColorBadgeInfo?,
    drainState: FleetDrainStateDto?,
    isLoadingDrain: Boolean,
    isRestarting: Boolean,
    isLocked: Boolean,
    onCheckDrain: () -> Unit,
    onRestartClick: () -> Unit,
    onInspectClick: (() -> Unit)?,
) {
    AdminCard(modifier = Modifier.testTag("fleetAdmin.hostRow.${host.id}")) {
        Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                AdminStatusDot(color = if (host.online) PocketColors.Ok else PocketColors.Danger, sizeDp = 9)
                Text(
                    text = host.label,
                    style = MaterialTheme.typography.titleSmall,
                    fontWeight = FontWeight.SemiBold,
                    color = PocketColors.Text,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (colorBadge != null) {
                    HostColorBadgePill(badge = colorBadge, compact = true)
                }
                Spacer(Modifier.weight(1f))
                AdminStatusPill(
                    text = if (host.online) "Online" else "Offline",
                    color = if (host.online) PocketColors.Ok else PocketColors.Danger,
                )
            }

            // Version, protocol & drift badges (incompatibility vs drift strictly distinct)
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                host.version?.let { v ->
                    AdminStatusPill(text = "v$v", color = PocketColors.TextDim)
                }
                host.protocolRange?.let { range ->
                    val protoLabel = if (range.min == range.max) {
                        "proto v${range.min}"
                    } else {
                        "proto v${range.min}–${range.max}"
                    }
                    AdminStatusPill(
                        text = protoLabel,
                        color = if (host.compatibility.compatible) PocketColors.Accent else PocketColors.Danger,
                    )
                }
                when (host.versionStatus) {
                    FleetHostVersionStatus.INCOMPATIBLE ->
                        AdminStatusPill(text = "Protocol Incompatible", color = PocketColors.Danger)
                    FleetHostVersionStatus.BEHIND ->
                        AdminStatusPill(
                            text = host.drift.latestVersion?.let { "Drift: $it available" } ?: "Update Available",
                            color = PocketColors.Warn,
                        )
                    FleetHostVersionStatus.OK -> when {
                        host.drift.state == FleetVersionDriftState.AHEAD ->
                            AdminStatusPill(text = "Ahead", color = PocketColors.Accent)
                        host.online && host.version != null ->
                            AdminStatusPill(text = "Current", color = PocketColors.Ok)
                        else -> Unit
                    }
                }
            }

            // Sessions & platform metadata
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(12.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                host.safeRunningSessions?.let { running ->
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Terminal,
                            contentDescription = null,
                            tint = if (running > 0) PocketColors.Accent else PocketColors.TextDim,
                            modifier = Modifier.size(14.dp),
                        )
                        Text(
                            text = "$running active session${if (running == 1) "" else "s"}",
                            style = MaterialTheme.typography.labelSmall,
                            color = if (running > 0) PocketColors.Accent else PocketColors.TextDim,
                        )
                    }
                }
                if (host.safePendingApprovalsCount > 0) {
                    Text(
                        text = "${host.safePendingApprovalsCount} approval${if (host.safePendingApprovalsCount == 1) "" else "s"} waiting",
                        style = MaterialTheme.typography.labelSmall,
                        fontWeight = FontWeight.SemiBold,
                        color = PocketColors.Danger,
                    )
                }
                host.platform?.let { plat ->
                    Text(
                        text = host.arch?.let { "$plat/$it" } ?: plat,
                        style = MaterialTheme.typography.labelSmall,
                        fontFamily = FontFamily.Monospace,
                        color = PocketColors.TextDim,
                    )
                }
            }

            if (host.sanitizedBaseUrl.isNotEmpty()) {
                Text(
                    text = host.sanitizedBaseUrl,
                    style = MaterialTheme.typography.labelSmall,
                    fontFamily = FontFamily.Monospace,
                    color = PocketColors.TextDim,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }

            host.sanitizedError?.let { err ->
                Text(
                    text = err,
                    style = MaterialTheme.typography.bodySmall,
                    color = PocketColors.Danger,
                )
            }

            // Drain state panel
            if (drainState != null) {
                Surface(
                    shape = RoundedCornerShape(10.dp),
                    color = PocketColors.Elevated,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Column(
                        modifier = Modifier.padding(10.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            Icon(
                                imageVector = if (drainState.isBlocked) {
                                    Icons.Rounded.Warning
                                } else {
                                    Icons.Rounded.VerifiedUser
                                },
                                contentDescription = null,
                                tint = if (drainState.isBlocked) PocketColors.Warn else PocketColors.Ok,
                                modifier = Modifier.size(16.dp),
                            )
                            Text(
                                text = if (drainState.isBlocked) {
                                    "Drain blocked by ${drainState.blockers.size} active turn${if (drainState.blockers.size == 1) "" else "s"}"
                                } else {
                                    "Drain ready — nothing mid-turn"
                                },
                                style = MaterialTheme.typography.labelMedium,
                                fontWeight = FontWeight.Medium,
                                color = PocketColors.Text,
                            )
                        }
                        drainState.blockers.take(3).forEach { blocker ->
                            Text(
                                text = "• ${blocker.title} (${blocker.reason.displayLabel})",
                                style = MaterialTheme.typography.labelSmall,
                                color = PocketColors.Warn,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                        if (!drainState.restartSupported) {
                            Text(
                                text = "Supervisor restart not enabled for this process.",
                                style = MaterialTheme.typography.labelSmall,
                                color = PocketColors.TextDim,
                            )
                        }
                    }
                }
            }

            // Actions row
            FlowRow(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                if (host.online && host.enabled) {
                    OutlinedButton(
                        onClick = onCheckDrain,
                        enabled = !isLoadingDrain && !isLocked,
                        contentPadding = PaddingValues(horizontal = 10.dp, vertical = 6.dp),
                        modifier = Modifier.testTag("fleetAdmin.checkDrain.${host.id}"),
                    ) {
                        Icon(Icons.Rounded.HealthAndSafety, contentDescription = null, modifier = Modifier.size(16.dp))
                        Spacer(Modifier.width(4.dp))
                        Text("Check Drain", style = MaterialTheme.typography.labelSmall, fontWeight = FontWeight.SemiBold)
                    }

                    OutlinedButton(
                        onClick = onRestartClick,
                        enabled = !isLocked && !isRestarting && drainState?.restartSupported != false,
                        border = BorderStroke(
                            1.dp,
                            if (drainState?.restartSupported == false) PocketColors.BorderStrong else PocketColors.Danger,
                        ),
                        colors = ButtonDefaults.outlinedButtonColors(contentColor = PocketColors.Danger),
                        contentPadding = PaddingValues(horizontal = 10.dp, vertical = 6.dp),
                        modifier = Modifier.testTag("fleetAdmin.restartButton.${host.id}"),
                    ) {
                        Icon(Icons.Rounded.RestartAlt, contentDescription = null, modifier = Modifier.size(16.dp))
                        Spacer(Modifier.width(4.dp))
                        Text(
                            text = if (drainState?.isBlocked == true) "Force Restart…" else "Drain & Restart…",
                            style = MaterialTheme.typography.labelSmall,
                            fontWeight = FontWeight.SemiBold,
                        )
                    }
                }
                if (onInspectClick != null) {
                    TextButton(
                        onClick = onInspectClick,
                        enabled = !isLocked,
                        modifier = Modifier.testTag("fleetAdmin.inspect.${host.id}"),
                    ) {
                        Text("Inspect", style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.SemiBold)
                    }
                }
            }
        }
    }
}

// ---- Tab 2: Closed-Enum Agent CLI Updater ----

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun AgentClisTabContent(
    uiState: NativeFleetAdminUiState,
    profile: ServerProfile?,
    isLocked: Boolean,
    onRefresh: (probeRemote: Boolean) -> Unit,
    onTriggerAction: (AgentCliStatusItem, AgentInstallAction) -> Unit,
    onRequestSignIn: (() -> Unit)?,
) {
    PullToRefreshBox(
        isRefreshing = uiState.isLoadingClis || uiState.isRefreshingClis,
        onRefresh = { if (!isLocked) onRefresh(false) },
        modifier = Modifier.fillMaxSize(),
    ) {
        Box(modifier = Modifier.fillMaxSize(), contentAlignment = Alignment.TopCenter) {
            LazyColumn(
                modifier = Modifier
                    .fillMaxSize()
                    .widthIn(max = 840.dp)
                    .testTag("fleetAdmin.cliList"),
                contentPadding = PaddingValues(16.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                fleetAdminBanners(uiState = uiState, onRequestSignIn = onRequestSignIn)

                if (NativeFleetAdminStore.requiresHostSelection(profile, uiState.selectedHostId)) {
                    item(key = "cliHostRequired") {
                        AdminCard {
                            Text(
                                text = "Select a Hub host above to inspect and update its agent CLIs.",
                                style = MaterialTheme.typography.bodySmall,
                                color = PocketColors.TextDim,
                            )
                        }
                    }
                } else {
                    item(key = "cliHeaderCard") {
                        AdminCard {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                    Text(
                                        text = "Closed-Enum Official CLI Updater",
                                        style = MaterialTheme.typography.titleSmall,
                                        fontWeight = FontWeight.SemiBold,
                                        color = PocketColors.Text,
                                    )
                                    Text(
                                        text = "Sends only closed-enum CLI IDs and actions — never raw executables, argv, or URLs.",
                                        style = MaterialTheme.typography.bodySmall,
                                        color = PocketColors.TextDim,
                                    )
                                }
                                OutlinedButton(
                                    onClick = { if (!isLocked) onRefresh(true) },
                                    enabled = !isLocked && !uiState.isRefreshingClis && uiState.activeInstallJob?.isRunning != true,
                                    contentPadding = PaddingValues(horizontal = 10.dp, vertical = 6.dp),
                                    modifier = Modifier.testTag("fleetAdmin.checkCliUpdatesButton"),
                                ) {
                                    if (uiState.isRefreshingClis) {
                                        CircularProgressIndicator(
                                            modifier = Modifier.size(14.dp),
                                            strokeWidth = 2.dp,
                                            color = PocketColors.Accent,
                                        )
                                    } else {
                                        Text(
                                            text = "Check Updates",
                                            style = MaterialTheme.typography.labelSmall,
                                            fontWeight = FontWeight.SemiBold,
                                        )
                                    }
                                }
                            }
                        }
                    }

                    val activeJob = uiState.activeInstallJob
                    if (activeJob != null) {
                        item(key = "liveInstallHeader") { AdminSectionHeader("Live Installer Output") }
                        item(key = "liveInstallCard") { LiveInstallProgressCard(job = activeJob) }
                    }

                    if (uiState.isLoadingClis && uiState.cliStatuses.isEmpty()) {
                        item(key = "cliLoading") {
                            AdminCard {
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                                ) {
                                    CircularProgressIndicator(
                                        modifier = Modifier.size(16.dp),
                                        strokeWidth = 2.dp,
                                        color = PocketColors.Accent,
                                    )
                                    Text(
                                        text = "Loading installed agent CLIs…",
                                        style = MaterialTheme.typography.bodyMedium,
                                        color = PocketColors.TextDim,
                                    )
                                }
                            }
                        }
                    } else if (uiState.cliStatuses.isEmpty()) {
                        item(key = "cliEmpty") {
                            AdminCard {
                                Text(
                                    text = "No installable agent CLIs reported by this host.",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = PocketColors.TextDim,
                                )
                            }
                        }
                    } else {
                        item(key = "cliSectionHeader") {
                            AdminSectionHeader("Agent CLIs (${uiState.cliStatuses.size})")
                        }
                        items(items = uiState.cliStatuses, key = { "cli-${it.id.wireValue}" }) { cli ->
                            AgentCliRowCard(
                                cli = cli,
                                activeJob = activeJob,
                                isLoadingClis = uiState.isLoadingClis,
                                isLocked = isLocked,
                                onTriggerAction = { action -> onTriggerAction(cli, action) },
                            )
                        }
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun AgentCliRowCard(
    cli: AgentCliStatusItem,
    activeJob: AgentInstallLiveJobState?,
    isLoadingClis: Boolean,
    isLocked: Boolean,
    onTriggerAction: (AgentInstallAction) -> Unit,
) {
    val isRunningThis = activeJob?.isRunning == true && activeJob.cliId == cli.id
    val isAnyRunning = activeJob?.isRunning == true

    AdminCard(modifier = Modifier.testTag("fleetAdmin.cli.row.${cli.id.wireValue}")) {
        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(
                    text = cli.displayName,
                    style = MaterialTheme.typography.titleSmall,
                    fontWeight = FontWeight.SemiBold,
                    color = PocketColors.Text,
                )
                Text(
                    text = cli.id.wireValue,
                    style = MaterialTheme.typography.labelSmall,
                    fontFamily = FontFamily.Monospace,
                    color = PocketColors.TextDim,
                )
                Spacer(Modifier.weight(1f))
                AdminStatusPill(
                    text = cli.setupState.displayLabel,
                    color = setupStateColor(cli.setupState),
                )
            }

            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                val installedLabel = cli.installedVersion ?: if (cli.available) "present" else "not installed"
                Text(
                    text = "Installed: $installedLabel",
                    style = MaterialTheme.typography.bodySmall,
                    fontFamily = FontFamily.Monospace,
                    color = PocketColors.Text,
                )
                cli.latestVersion?.let { latest ->
                    Text(
                        text = "· Latest: $latest",
                        style = MaterialTheme.typography.bodySmall,
                        fontFamily = FontFamily.Monospace,
                        color = if (cli.hasUpdate) PocketColors.Warn else PocketColors.TextDim,
                    )
                }
                if (cli.hasUpdate) {
                    AdminStatusPill(text = "Update Available", color = PocketColors.Warn)
                }
            }

            cli.setupDetail?.let { detail ->
                Text(text = detail, style = MaterialTheme.typography.bodySmall, color = PocketColors.TextDim)
            }

            val unavailable = cli.unavailableReason
            if (!unavailable.isNullOrEmpty()) {
                Text(text = unavailable, style = MaterialTheme.typography.bodySmall, color = PocketColors.Warn)
            } else if (cli.updateDescription.isNotEmpty()) {
                Text(text = cli.updateDescription, style = MaterialTheme.typography.labelSmall, color = PocketColors.TextDim)
            }

            cli.lastInstallError?.let { err ->
                Text(
                    text = "Last install error: $err",
                    style = MaterialTheme.typography.bodySmall,
                    color = PocketColors.Danger,
                    maxLines = 3,
                    overflow = TextOverflow.Ellipsis,
                )
            }

            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Button(
                    onClick = { onTriggerAction(cli.primaryAction) },
                    enabled = !isLocked && cli.isInstallSupported && !isAnyRunning && !isLoadingClis,
                    colors = ButtonDefaults.buttonColors(
                        containerColor = if (cli.hasUpdate) PocketColors.Warn else PocketColors.Accent,
                        contentColor = Color.White,
                    ),
                    contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                    modifier = Modifier.testTag("fleetAdmin.cli.action.${cli.id.wireValue}"),
                ) {
                    if (isRunningThis) {
                        CircularProgressIndicator(
                            modifier = Modifier.size(14.dp),
                            strokeWidth = 2.dp,
                            color = Color.White,
                        )
                    } else {
                        Icon(
                            imageVector = if (cli.available) {
                                Icons.Rounded.ArrowCircleUp
                            } else {
                                Icons.Rounded.ArrowCircleDown
                            },
                            contentDescription = null,
                            modifier = Modifier.size(16.dp),
                        )
                    }
                    Spacer(Modifier.width(5.dp))
                    Text(
                        text = if (isRunningThis) "Running…" else cli.primaryAction.displayLabel,
                        style = MaterialTheme.typography.labelSmall,
                        fontWeight = FontWeight.SemiBold,
                    )
                }

                if (cli.hasRemovablePrefixCopy) {
                    OutlinedButton(
                        onClick = { onTriggerAction(AgentInstallAction.REMOVE_PREFIX_COPY) },
                        enabled = !isLocked && !isAnyRunning && !isLoadingClis,
                        border = BorderStroke(1.dp, PocketColors.Danger),
                        colors = ButtonDefaults.outlinedButtonColors(contentColor = PocketColors.Danger),
                        contentPadding = PaddingValues(horizontal = 10.dp, vertical = 6.dp),
                    ) {
                        Text(
                            text = "Remove Legacy Copy",
                            style = MaterialTheme.typography.labelSmall,
                            fontWeight = FontWeight.Medium,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun LiveInstallProgressCard(job: AgentInstallLiveJobState) {
    AdminCard(modifier = Modifier.testTag("fleetAdmin.liveInstallSection")) {
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                when {
                    job.isRunning -> CircularProgressIndicator(
                        modifier = Modifier.size(16.dp),
                        strokeWidth = 2.dp,
                        color = PocketColors.Accent,
                    )
                    job.finishedOk == true -> Icon(
                        imageVector = Icons.Rounded.CheckCircle,
                        contentDescription = null,
                        tint = PocketColors.Ok,
                        modifier = Modifier.size(18.dp),
                    )
                    else -> Icon(
                        imageVector = Icons.Rounded.Cancel,
                        contentDescription = null,
                        tint = PocketColors.Danger,
                        modifier = Modifier.size(18.dp),
                    )
                }
                Text(
                    text = buildString {
                        append(job.action.displayLabel).append(' ').append(job.cliId.defaultDisplayName)
                        if (!job.hostLabel.isNullOrEmpty()) append(" on ").append(job.hostLabel)
                    },
                    style = MaterialTheme.typography.titleSmall,
                    fontWeight = FontWeight.SemiBold,
                    color = PocketColors.Text,
                    modifier = Modifier.weight(1f),
                )
                job.finalSetupState?.let { setup ->
                    AdminStatusPill(text = setup.displayLabel, color = setupStateColor(setup))
                }
            }

            if (job.source.isNotEmpty()) {
                Text(
                    text = job.source,
                    style = MaterialTheme.typography.labelSmall,
                    fontFamily = FontFamily.Monospace,
                    color = PocketColors.TextDim,
                )
            }

            job.errorMessage?.let { err ->
                Text(text = err, style = MaterialTheme.typography.bodySmall, color = PocketColors.Danger)
            }

            if (job.logLines.isNotEmpty()) {
                val tail = remember(job.logLines) { job.logLines.takeLast(40).joinToString("\n") }
                Surface(
                    shape = RoundedCornerShape(8.dp),
                    color = PocketColors.Console,
                    modifier = Modifier.fillMaxWidth().heightIn(max = 160.dp),
                ) {
                    Text(
                        text = tail,
                        fontFamily = FontFamily.Monospace,
                        fontSize = 11.sp,
                        lineHeight = 15.sp,
                        color = PocketColors.ConsoleText,
                        modifier = Modifier
                            .fillMaxWidth()
                            .verticalScroll(rememberScrollState())
                            .padding(10.dp),
                    )
                }
            }
        }
    }
}

private fun LazyListScope.fleetAdminBanners(
    uiState: NativeFleetAdminUiState,
    onRequestSignIn: (() -> Unit)?,
) {
    val notice = uiState.noticeMessage
    if (!notice.isNullOrBlank()) {
        item(key = "fleetNotice") {
            AdminBanner(message = notice, isError = false, testTag = "fleetAdmin.noticeBanner")
        }
    }
    val err = uiState.errorMessage
    if (!err.isNullOrBlank()) {
        item(key = "fleetError") {
            AdminBanner(
                message = err,
                isError = true,
                actionLabel = if (uiState.requiresWebLogin && onRequestSignIn != null) "Sign In" else null,
                onAction = if (uiState.requiresWebLogin) onRequestSignIn else null,
                testTag = "fleetAdmin.errorBanner",
            )
        }
    }
}

private fun setupStateColor(state: AgentCliSetupState): Color = when (state) {
    AgentCliSetupState.READY -> PocketColors.Ok
    AgentCliSetupState.SIGNED_OUT -> PocketColors.Warn
    AgentCliSetupState.NOT_INSTALLED -> PocketColors.Danger
    AgentCliSetupState.UNKNOWN -> PocketColors.TextDim
}
