package com.shifamily.pocketagent.ui.fastpath

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.AccountTree
import androidx.compose.material.icons.rounded.ArrowDropDown
import androidx.compose.material.icons.rounded.Error
import androidx.compose.material.icons.rounded.Info
import androidx.compose.material.icons.rounded.VerifiedUser
import androidx.compose.material.icons.rounded.WarningAmber
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.SegmentedButton
import androidx.compose.material3.SegmentedButtonDefaults
import androidx.compose.material3.SingleChoiceSegmentedButtonRow
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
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
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.shifamily.pocketagent.core.AppLockPolicy
import com.shifamily.pocketagent.core.FastPathRouteBuilder
import com.shifamily.pocketagent.core.FleetHostItem
import com.shifamily.pocketagent.core.FleetSessionTransport
import com.shifamily.pocketagent.core.HostColorTagResolver
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.NativeLaunchBranchMode
import com.shifamily.pocketagent.core.NativeLaunchWorktreeMode
import com.shifamily.pocketagent.core.NativeSessionLaunchKind
import com.shifamily.pocketagent.core.NativeSessionLaunchResult
import com.shifamily.pocketagent.core.NativeSessionLauncherStore
import com.shifamily.pocketagent.core.NativeSessionLauncherValidator
import com.shifamily.pocketagent.core.ServerKind
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.ui.chrome.HostColorBadgePill
import com.shifamily.pocketagent.ui.theme.LocalPocketColors
import kotlinx.coroutines.launch

/**
 * Pure Compose New Session / New Pocket Agent Chat launcher sheet (`PA-406`, mirroring iOS PA-393).
 *
 * Uses existing authenticated endpoints via `OriginGuard` + `SameOriginRedirect`.
 * Security invariants:
 * - `skipPermissions` is **always OFF by default** and resets whenever switching agent, host, or mode.
 * - Explicit disclosure banner is always shown whenever opt-in `skipPermissions` is enabled or forced.
 * - Strictly memory-only; hidden and wiped immediately on App Lock.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun NativeNewSessionSheet(
    store: NativeSessionLauncherStore,
    profile: ServerProfile,
    initialKind: NativeSessionLaunchKind = NativeSessionLaunchKind.CODING_SESSION,
    initialHostId: String? = null,
    prefillCwd: String? = null,
    knownHosts: List<FleetHostItem> = emptyList(),
    isLocked: Boolean,
    onCreated: (NativeSessionLaunchResult) -> Unit,
    onOpenWebCompose: (String) -> Unit,
    onOpenWorktreeManager: ((hostId: String?, focusedCwd: String?) -> Unit)? = null,
    onHaptic: (NativeHapticStyle) -> Unit = {},
    onDismiss: () -> Unit,
) {
    val state by store.state.collectAsState()
    val scope = rememberCoroutineScope()
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)

    LaunchedEffect(profile.id, initialKind, initialHostId, prefillCwd, isLocked) {
        if (isLocked || !AppLockPolicy.allowsSessionLauncherPresentation(isLocked = isLocked)) {
            store.clearAll()
            onDismiss()
            return@LaunchedEffect
        }
        store.loadOptions(
            profile = profile,
            initialKind = initialKind,
            hostId = initialHostId,
            prefillCwd = prefillCwd,
            knownHosts = knownHosts,
        )
    }

    if (isLocked || !AppLockPolicy.allowsSessionLauncherPresentation(isLocked = isLocked)) {
        return
    }

    val submitTitle = when (state.launchKind) {
        NativeSessionLaunchKind.CODING_SESSION ->
            if (state.worktreeMode == NativeLaunchWorktreeMode.NEW_WORKTREE) "Create & Start" else "Start"
        NativeSessionLaunchKind.POCKET_AGENT ->
            if (state.initialPrompt.trim().isEmpty()) "New Chat" else "Create & Send"
    }

    ModalBottomSheet(
        onDismissRequest = {
            if (!state.isSubmitting) {
                store.clearAll()
                onDismiss()
            }
        },
        sheetState = sheetState,
        containerColor = LocalPocketColors.current.Elevated,
        dragHandle = null,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .imePadding()
                .semantics { testTagsAsResourceId = true }
                .testTag("newSession.sheet"),
        ) {
            // Top bar
            Surface(color = LocalPocketColors.current.Background) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 8.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    TextButton(
                        onClick = {
                            onHaptic(NativeHapticStyle.LIGHT)
                            store.clearAll()
                            onDismiss()
                        },
                        enabled = !state.isSubmitting,
                        modifier = Modifier.testTag("newSession.cancelButton"),
                    ) {
                        Text("Cancel", color = LocalPocketColors.current.TextDim)
                    }
                    Text(
                        text = if (state.launchKind == NativeSessionLaunchKind.CODING_SESSION) {
                            "New Session"
                        } else {
                            "New Pocket Chat"
                        },
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.SemiBold,
                        color = LocalPocketColors.current.Text,
                        textAlign = TextAlign.Center,
                        modifier = Modifier.weight(1f),
                    )
                    TextButton(
                        onClick = {
                            onHaptic(NativeHapticStyle.MEDIUM)
                            scope.launch {
                                val created = store.submit(profile)
                                if (created != null) {
                                    onHaptic(NativeHapticStyle.SUCCESS)
                                    onCreated(created)
                                }
                            }
                        },
                        enabled = state.canSubmit,
                        modifier = Modifier.testTag("newSession.startButton"),
                    ) {
                        if (state.isSubmitting) {
                            CircularProgressIndicator(
                                modifier = Modifier.size(16.dp),
                                strokeWidth = 2.dp,
                                color = LocalPocketColors.current.Accent,
                            )
                        } else {
                            Text(
                                text = submitTitle,
                                fontWeight = FontWeight.SemiBold,
                                color = if (state.canSubmit) LocalPocketColors.current.Accent else LocalPocketColors.current.TextDim,
                            )
                        }
                    }
                }
            }
            HorizontalDivider(color = LocalPocketColors.current.Border)

            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState())
                    .padding(14.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                val segmentedColors = SegmentedButtonDefaults.colors(
                    activeContainerColor = LocalPocketColors.current.Accent.copy(alpha = 0.14f),
                    activeContentColor = LocalPocketColors.current.Accent,
                    activeBorderColor = LocalPocketColors.current.Accent.copy(alpha = 0.45f),
                    inactiveContainerColor = LocalPocketColors.current.Background,
                    inactiveContentColor = LocalPocketColors.current.Text,
                    inactiveBorderColor = LocalPocketColors.current.BorderStrong,
                )

                // Mode picker
                SingleChoiceSegmentedButtonRow(
                    modifier = Modifier
                        .fillMaxWidth()
                        .testTag("newSession.kindPicker"),
                ) {
                    NativeSessionLaunchKind.entries.forEachIndexed { idx, kind ->
                        SegmentedButton(
                            selected = state.launchKind == kind,
                            onClick = {
                                onHaptic(NativeHapticStyle.SELECTION)
                                store.setLaunchKind(kind)
                            },
                            colors = segmentedColors,
                            shape = SegmentedButtonDefaults.itemShape(
                                index = idx,
                                count = NativeSessionLaunchKind.entries.size,
                            ),
                            modifier = Modifier.testTag("newSession.kind.${kind.wireValue}"),
                        ) {
                            Text(kind.displayTitle, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        }
                    }
                }

                // Error banner
                if (!state.errorMessage.isNullOrBlank()) {
                    Surface(
                        shape = RoundedCornerShape(12.dp),
                        color = LocalPocketColors.current.Danger.copy(alpha = 0.08f),
                        border = BorderStroke(1.dp, LocalPocketColors.current.Danger.copy(alpha = 0.35f)),
                        modifier = Modifier
                            .fillMaxWidth()
                            .testTag("newSession.errorBanner"),
                    ) {
                        Row(
                            modifier = Modifier.padding(12.dp),
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                            verticalAlignment = Alignment.Top,
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.WarningAmber,
                                contentDescription = null,
                                tint = LocalPocketColors.current.Danger,
                                modifier = Modifier.size(18.dp),
                            )
                            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                Text(
                                    text = state.errorMessage.orEmpty(),
                                    style = MaterialTheme.typography.bodySmall,
                                    color = LocalPocketColors.current.Text,
                                )
                                Text(
                                    text = "Open Web Launcher Instead",
                                    style = MaterialTheme.typography.labelMedium,
                                    fontWeight = FontWeight.SemiBold,
                                    color = LocalPocketColors.current.Accent,
                                    modifier = Modifier.clickable {
                                        val route = FastPathRouteBuilder.composeHash(
                                            cwd = state.selectedWorkspacePath.ifEmpty { null },
                                            hostId = state.selectedHostId,
                                        )
                                        store.clearAll()
                                        onDismiss()
                                        onOpenWebCompose(route)
                                    },
                                )
                            }
                        }
                    }
                }

                // Hub host picker
                if (profile.kind == ServerKind.HUB && state.hosts.isNotEmpty()) {
                    val enabledHosts = state.hosts.filter { it.enabled }
                    val selectedHost = enabledHosts.firstOrNull { it.id == state.selectedHostId }
                    LauncherSectionCard(title = "Host") {
                        LauncherDropdownField(
                            label = "Target Host",
                            selectedLabel = selectedHost?.let {
                                if (it.online) it.label else "${it.label} (Offline)"
                            } ?: "Select host",
                            options = enabledHosts.map { host ->
                                host.id to if (host.online) host.label else "${host.label} (Offline)"
                            },
                            onSelect = { newHostId ->
                                if (newHostId != state.selectedHostId) {
                                    onHaptic(NativeHapticStyle.SELECTION)
                                    scope.launch { store.switchHost(newHostId, profile) }
                                }
                            },
                            tag = "newSession.hostPicker",
                        )
                        if (selectedHost != null) {
                            val badge = HostColorTagResolver.resolveBadge(
                                profile = profile,
                                hostId = selectedHost.id,
                                hostLabel = selectedHost.label,
                            )
                            if (badge != null) {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    HostColorBadgePill(badge = badge, compact = true)
                                    Spacer(Modifier.weight(1f))
                                    Text(
                                        text = if (selectedHost.online) "Online" else "Offline",
                                        style = MaterialTheme.typography.labelSmall,
                                        fontWeight = FontWeight.Medium,
                                        color = if (selectedHost.online) LocalPocketColors.current.Ok else LocalPocketColors.current.Danger,
                                    )
                                }
                            }
                        }
                    }
                }

                if (state.isLoading && state.agents.isEmpty() && state.pocketAgents.isEmpty()) {
                    LauncherSectionCard(title = "Loading") {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(vertical = 12.dp),
                            horizontalArrangement = Arrangement.Center,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            CircularProgressIndicator(
                                modifier = Modifier.size(18.dp),
                                strokeWidth = 2.dp,
                                color = LocalPocketColors.current.Accent,
                            )
                            Spacer(Modifier.width(10.dp))
                            Text(
                                text = "Loading workspaces & agents…",
                                style = MaterialTheme.typography.bodySmall,
                                color = LocalPocketColors.current.TextDim,
                            )
                        }
                    }
                } else {
                    when (state.launchKind) {
                        NativeSessionLaunchKind.CODING_SESSION -> {
                            // Agent section
                            LauncherSectionCard(title = "Agent") {
                                if (state.agents.isEmpty()) {
                                    Text(
                                        text = "No coding agents reported by this host.",
                                        style = MaterialTheme.typography.bodySmall,
                                        color = LocalPocketColors.current.TextDim,
                                    )
                                } else {
                                    LauncherDropdownField(
                                        label = "Coding Agent",
                                        selectedLabel = state.selectedAgent?.let {
                                            if (it.available) it.displayName else "${it.displayName} (not installed)"
                                        } ?: "Select agent",
                                        options = state.agents.map { a ->
                                            a.id to if (a.available) a.displayName else "${a.displayName} (not installed)"
                                        },
                                        onSelect = { id ->
                                            onHaptic(NativeHapticStyle.SELECTION)
                                            store.selectAgent(id)
                                        },
                                        tag = "newSession.agentPicker",
                                    )
                                    val selected = state.selectedAgent
                                    if (selected != null) {
                                        if (!selected.available) {
                                            Row(
                                                verticalAlignment = Alignment.CenterVertically,
                                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                                            ) {
                                                Icon(
                                                    imageVector = Icons.Rounded.Error,
                                                    contentDescription = null,
                                                    tint = LocalPocketColors.current.Danger,
                                                    modifier = Modifier.size(16.dp),
                                                )
                                                Text(
                                                    text = "${selected.displayName} is not installed on this host.",
                                                    style = MaterialTheme.typography.labelSmall,
                                                    color = LocalPocketColors.current.Danger,
                                                )
                                            }
                                        } else {
                                            val desc = selected.setupDetail?.takeIf { it.isNotBlank() }
                                                ?: selected.description.takeIf { it.isNotBlank() }
                                            if (desc != null) {
                                                Text(
                                                    text = desc,
                                                    style = MaterialTheme.typography.labelSmall,
                                                    color = LocalPocketColors.current.TextDim,
                                                )
                                            }
                                        }
                                    }
                                }
                            }

                            // Workspace & Worktree section
                            LauncherSectionCard(title = "Workspace & Worktree") {
                                if (state.workspaces.isEmpty()) {
                                    Text(
                                        text = "No workspaces configured on this host.",
                                        style = MaterialTheme.typography.bodySmall,
                                        color = LocalPocketColors.current.Warn,
                                    )
                                } else {
                                    LauncherDropdownField(
                                        label = "Workspace",
                                        selectedLabel = state.selectedWorkspace?.displayLabel ?: "Select workspace",
                                        options = state.workspaces.map { it.path to it.displayLabel },
                                        onSelect = { path ->
                                            onHaptic(NativeHapticStyle.SELECTION)
                                            store.selectWorkspace(path)
                                        },
                                        tag = "newSession.workspacePicker",
                                    )
                                }

                                val ws = state.selectedWorkspace
                                if (ws != null && ws.isGitRepo) {
                                    SingleChoiceSegmentedButtonRow(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .testTag("newSession.worktreeModePicker"),
                                    ) {
                                        NativeLaunchWorktreeMode.entries.forEachIndexed { idx, mode ->
                                            SegmentedButton(
                                                selected = state.worktreeMode == mode,
                                                onClick = { store.setWorktreeMode(mode) },
                                                colors = segmentedColors,
                                                shape = SegmentedButtonDefaults.itemShape(
                                                    index = idx,
                                                    count = NativeLaunchWorktreeMode.entries.size,
                                                ),
                                            ) {
                                                Text(mode.displayTitle, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                            }
                                        }
                                    }

                                    if (state.worktreeMode == NativeLaunchWorktreeMode.NEW_WORKTREE) {
                                        SingleChoiceSegmentedButtonRow(
                                            modifier = Modifier
                                                .fillMaxWidth()
                                                .testTag("newSession.branchModePicker"),
                                        ) {
                                            NativeLaunchBranchMode.entries.forEachIndexed { idx, mode ->
                                                SegmentedButton(
                                                    selected = state.branchMode == mode,
                                                    onClick = { store.setBranchMode(mode) },
                                                    colors = segmentedColors,
                                                    shape = SegmentedButtonDefaults.itemShape(
                                                        index = idx,
                                                        count = NativeLaunchBranchMode.entries.size,
                                                    ),
                                                ) {
                                                    Text(mode.displayTitle, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                                }
                                            }
                                        }

                                        if (state.branchMode == NativeLaunchBranchMode.NEW) {
                                            OutlinedTextField(
                                                value = state.branchName,
                                                onValueChange = { store.setBranchName(it) },
                                                label = { Text("Branch name") },
                                                placeholder = { Text("feature/my-branch") },
                                                singleLine = true,
                                                textStyle = MaterialTheme.typography.bodySmall.copy(
                                                    fontFamily = FontFamily.Monospace,
                                                ),
                                                modifier = Modifier
                                                    .fillMaxWidth()
                                                    .testTag("newSession.branchNameField"),
                                            )
                                        } else {
                                            Text(
                                                text = "Creates a fresh branch in .worktrees/ from the current branch tip.",
                                                style = MaterialTheme.typography.labelSmall,
                                                color = LocalPocketColors.current.TextDim,
                                            )
                                        }
                                    }

                                    if (onOpenWorktreeManager != null && !isLocked) {
                                        TextButton(
                                            onClick = {
                                                onHaptic(NativeHapticStyle.LIGHT)
                                                onOpenWorktreeManager(state.selectedHostId, ws.path)
                                            },
                                            modifier = Modifier.testTag("newSession.manageWorktreesButton"),
                                        ) {
                                            Icon(
                                                imageVector = Icons.Rounded.AccountTree,
                                                contentDescription = null,
                                                tint = LocalPocketColors.current.Accent,
                                                modifier = Modifier.size(16.dp),
                                            )
                                            Spacer(Modifier.width(6.dp))
                                            Text("Manage Worktrees…", color = LocalPocketColors.current.Accent)
                                        }
                                    }
                                }
                            }

                            // Interface & Model section
                            val selectedAgent = state.selectedAgent
                            if (selectedAgent != null) {
                                LauncherSectionCard(title = "Interface & Model") {
                                    if (selectedAgent.supportsTransportChoice) {
                                        val availableTransports = selectedAgent.effectiveTransports
                                        SingleChoiceSegmentedButtonRow(
                                            modifier = Modifier
                                                .fillMaxWidth()
                                                .testTag("newSession.transportPicker"),
                                        ) {
                                            availableTransports.forEachIndexed { idx, t ->
                                                SegmentedButton(
                                                    selected = state.selectedTransport == t,
                                                    onClick = {
                                                        onHaptic(NativeHapticStyle.SELECTION)
                                                        store.setSelectedTransport(t)
                                                    },
                                                    colors = segmentedColors,
                                                    shape = SegmentedButtonDefaults.itemShape(
                                                        index = idx,
                                                        count = availableTransports.size,
                                                    ),
                                                    modifier = Modifier.testTag("newSession.transport.${t.wireValue}"),
                                                ) {
                                                    Text(
                                                        if (t == FleetSessionTransport.STRUCTURED) "Structured Chat" else "PTY Terminal",
                                                        maxLines = 1,
                                                    )
                                                }
                                            }
                                        }
                                        Text(
                                            text = if (state.selectedTransport == FleetSessionTransport.STRUCTURED) {
                                                "Opens in Native Chat with structured tool cards and 1-tap approvals."
                                            } else {
                                                "Opens a raw interactive PTY terminal (native 120 Hz Canvas or WebView)."
                                            },
                                            style = MaterialTheme.typography.labelSmall,
                                            color = LocalPocketColors.current.TextDim,
                                        )
                                    } else {
                                        Row(
                                            modifier = Modifier.fillMaxWidth(),
                                            horizontalArrangement = Arrangement.SpaceBetween,
                                        ) {
                                            Text("Transport", style = MaterialTheme.typography.bodySmall, color = LocalPocketColors.current.Text)
                                            Text(
                                                if (state.selectedTransport == FleetSessionTransport.STRUCTURED) "Structured Chat" else "PTY Terminal",
                                                style = MaterialTheme.typography.bodySmall,
                                                color = LocalPocketColors.current.TextDim,
                                            )
                                        }
                                    }

                                    if (state.selectedTransport == FleetSessionTransport.STRUCTURED && !selectedAgent.isShell) {
                                        if (selectedAgent.models.isNotEmpty()) {
                                            val modelOptions = listOf("" to "Agent Default") +
                                                selectedAgent.models.map { it.value to it.displayName }
                                            val currentLabel = selectedAgent.models
                                                .firstOrNull { it.value == state.selectedModelValue }?.displayName
                                                ?: "Agent Default"
                                            LauncherDropdownField(
                                                label = "Model",
                                                selectedLabel = currentLabel,
                                                options = modelOptions,
                                                onSelect = { store.setSelectedModelValue(it) },
                                                tag = "newSession.modelPicker",
                                            )
                                        } else {
                                            OutlinedTextField(
                                                value = state.selectedModelValue,
                                                onValueChange = { store.setSelectedModelValue(it) },
                                                label = { Text("Model (optional)") },
                                                placeholder = { Text("Agent Default") },
                                                singleLine = true,
                                                modifier = Modifier
                                                    .fillMaxWidth()
                                                    .testTag("newSession.modelField"),
                                            )
                                        }
                                    }
                                }

                                // Approvals & Safety section
                                LauncherSectionCard(title = "Approvals & Safety") {
                                    when {
                                        selectedAgent.forcesSkipPermissions -> {
                                            DisclosureBox(
                                                title = "Unattended CLI Mode",
                                                body = NativeSessionLauncherValidator.forcesSkipPermissionsBanner(selectedAgent.displayName),
                                                isDanger = true,
                                                tag = "newSession.forcesSkipBanner",
                                            )
                                        }

                                        selectedAgent.supportsSkipPermissions -> {
                                            Row(
                                                modifier = Modifier.fillMaxWidth(),
                                                verticalAlignment = Alignment.CenterVertically,
                                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                                            ) {
                                                Column(modifier = Modifier.weight(1f)) {
                                                    Text(
                                                        text = "Skip approvals for this session",
                                                        style = MaterialTheme.typography.bodyMedium,
                                                        fontWeight = FontWeight.Medium,
                                                        color = LocalPocketColors.current.Text,
                                                    )
                                                    Text(
                                                        text = "Off by default — every tool call normally asks for your approval.",
                                                        style = MaterialTheme.typography.labelSmall,
                                                        color = LocalPocketColors.current.TextDim,
                                                    )
                                                }
                                                Switch(
                                                    checked = state.skipPermissions,
                                                    onCheckedChange = { enabled ->
                                                        onHaptic(NativeHapticStyle.WARNING)
                                                        store.setSkipPermissions(enabled)
                                                    },
                                                    colors = SwitchDefaults.colors(
                                                        checkedThumbColor = Color.White,
                                                        checkedTrackColor = LocalPocketColors.current.Warn,
                                                    ),
                                                    modifier = Modifier.testTag("newSession.skipPermissionsToggle"),
                                                )
                                            }
                                            if (state.skipPermissions) {
                                                DisclosureBox(
                                                    title = "Approvals Bypassed (Opt-In)",
                                                    body = NativeSessionLauncherValidator.SKIP_PERMISSIONS_DISCLOSURE_BANNER,
                                                    isDanger = true,
                                                    tag = "newSession.skipPermissionsDisclosure",
                                                )
                                            }
                                        }

                                        else -> {
                                            Row(
                                                verticalAlignment = Alignment.CenterVertically,
                                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                                            ) {
                                                Icon(
                                                    imageVector = Icons.Rounded.VerifiedUser,
                                                    contentDescription = null,
                                                    tint = LocalPocketColors.current.Ok,
                                                    modifier = Modifier.size(16.dp),
                                                )
                                                Text(
                                                    text = "Standard approval gate active (every tool call requires explicit approval).",
                                                    style = MaterialTheme.typography.labelSmall,
                                                    color = LocalPocketColors.current.Ok,
                                                )
                                            }
                                        }
                                    }

                                    selectedAgent.providerDisclosure?.takeIf { it.isNotBlank() }?.let {
                                        DisclosureBox(title = "Provider Notice", body = it, isDanger = false)
                                    }
                                    selectedAgent.approvalDisclosure?.takeIf { it.isNotBlank() }?.let {
                                        DisclosureBox(title = "Approval Behavior", body = it, isDanger = false)
                                    }
                                }
                            }
                        }

                        NativeSessionLaunchKind.POCKET_AGENT -> {
                            LauncherSectionCard(title = "Pocket Agent") {
                                if (state.pocketAgents.isEmpty()) {
                                    Text(
                                        text = "Default Pocket Agent workspace will be used.",
                                        style = MaterialTheme.typography.bodySmall,
                                        color = LocalPocketColors.current.TextDim,
                                    )
                                } else {
                                    LauncherDropdownField(
                                        label = "Agent Workspace",
                                        selectedLabel = state.selectedPocketAgent?.let {
                                            if (it.isDefault) "${it.name} (Default)" else it.name
                                        } ?: "Default",
                                        options = state.pocketAgents.map { ws ->
                                            ws.id to if (ws.isDefault) "${ws.name} (Default)" else ws.name
                                        },
                                        onSelect = { id ->
                                            onHaptic(NativeHapticStyle.SELECTION)
                                            store.selectPocketAgent(id)
                                        },
                                        tag = "newSession.pocketAgentPicker",
                                    )
                                }

                                if (state.pocketModels.isNotEmpty()) {
                                    val opts = listOf("" to "Agent Default") +
                                        state.pocketModels.map { it.value to it.displayName }
                                    val label = state.pocketModels
                                        .firstOrNull { it.value == state.selectedPocketModelId }?.displayName
                                        ?: "Agent Default"
                                    LauncherDropdownField(
                                        label = "Model",
                                        selectedLabel = label,
                                        options = opts,
                                        onSelect = { store.setSelectedPocketModelId(it) },
                                        tag = "newSession.pocketModelPicker",
                                    )
                                }

                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                ) {
                                    Icon(
                                        imageVector = Icons.Rounded.VerifiedUser,
                                        contentDescription = null,
                                        tint = LocalPocketColors.current.Ok,
                                        modifier = Modifier.size(16.dp),
                                    )
                                    Text(
                                        text = "Pocket Agent tool approvals stay enforced on every turn.",
                                        style = MaterialTheme.typography.labelSmall,
                                        color = LocalPocketColors.current.Ok,
                                    )
                                }
                            }
                        }
                    }

                    // Title & Initial Prompt section
                    LauncherSectionCard(title = "Title & Initial Prompt (Optional)") {
                        OutlinedTextField(
                            value = if (state.launchKind == NativeSessionLaunchKind.CODING_SESSION) {
                                state.sessionTitle
                            } else {
                                state.pocketChatTitle
                            },
                            onValueChange = { value ->
                                if (state.launchKind == NativeSessionLaunchKind.CODING_SESSION) {
                                    store.setSessionTitle(value)
                                } else {
                                    store.setPocketChatTitle(value)
                                }
                            },
                            label = {
                                Text(
                                    if (state.launchKind == NativeSessionLaunchKind.CODING_SESSION) {
                                        "Session title (optional)"
                                    } else {
                                        "Chat title (optional)"
                                    },
                                )
                            },
                            singleLine = true,
                            colors = OutlinedTextFieldDefaults.colors(
                                focusedBorderColor = LocalPocketColors.current.Accent,
                                unfocusedBorderColor = LocalPocketColors.current.Border,
                            ),
                            modifier = Modifier
                                .fillMaxWidth()
                                .testTag("newSession.titleField"),
                        )

                        if (state.supportsInitialPrompt) {
                            OutlinedTextField(
                                value = state.initialPrompt,
                                onValueChange = { store.setInitialPrompt(it) },
                                label = { Text("Initial prompt (optional)") },
                                placeholder = { Text("Describe the task or question…") },
                                minLines = 3,
                                maxLines = 6,
                                colors = OutlinedTextFieldDefaults.colors(
                                    focusedBorderColor = LocalPocketColors.current.Accent,
                                    unfocusedBorderColor = LocalPocketColors.current.Border,
                                ),
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .heightIn(min = 92.dp)
                                    .testTag("newSession.initialPromptField"),
                            )
                        } else {
                            Text(
                                text = "Interactive PTY terminal sessions accept input directly once opened.",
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
private fun LauncherSectionCard(
    title: String,
    content: @Composable () -> Unit,
) {
    Column(verticalArrangement = Arrangement.spacedBy(5.dp)) {
        Text(
            text = title.uppercase(),
            style = MaterialTheme.typography.labelSmall,
            fontWeight = FontWeight.SemiBold,
            color = LocalPocketColors.current.TextDim,
            modifier = Modifier.padding(horizontal = 4.dp),
        )
        Surface(
            shape = RoundedCornerShape(14.dp),
            color = LocalPocketColors.current.Background,
            border = BorderStroke(1.dp, LocalPocketColors.current.Border),
            modifier = Modifier.fillMaxWidth(),
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(12.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                content()
            }
        }
    }
}

@Composable
private fun LauncherDropdownField(
    label: String,
    selectedLabel: String,
    options: List<Pair<String, String>>,
    onSelect: (String) -> Unit,
    tag: String,
) {
    var expanded by remember { mutableStateOf(false) }
    Box(modifier = Modifier.fillMaxWidth()) {
        Surface(
            onClick = { expanded = true },
            shape = RoundedCornerShape(10.dp),
            color = LocalPocketColors.current.Elevated.copy(alpha = 0.6f),
            border = BorderStroke(1.dp, LocalPocketColors.current.Border),
            modifier = Modifier
                .fillMaxWidth()
                .testTag(tag),
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 12.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = label,
                        style = MaterialTheme.typography.labelSmall,
                        color = LocalPocketColors.current.TextDim,
                    )
                    Text(
                        text = selectedLabel,
                        style = MaterialTheme.typography.bodyMedium,
                        fontWeight = FontWeight.Medium,
                        color = LocalPocketColors.current.Text,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                Icon(
                    imageVector = Icons.Rounded.ArrowDropDown,
                    contentDescription = "Choose $label",
                    tint = LocalPocketColors.current.TextDim,
                )
            }
        }
        DropdownMenu(
            expanded = expanded,
            onDismissRequest = { expanded = false },
            modifier = Modifier.heightIn(max = 320.dp),
        ) {
            options.forEach { (value, text) ->
                DropdownMenuItem(
                    text = { Text(text, maxLines = 1, overflow = TextOverflow.Ellipsis) },
                    onClick = {
                        expanded = false
                        onSelect(value)
                    },
                )
            }
        }
    }
}

@Composable
private fun DisclosureBox(
    title: String,
    body: String,
    isDanger: Boolean,
    tag: String? = null,
) {
    val accent = if (isDanger) LocalPocketColors.current.Danger else LocalPocketColors.current.Warn
    Surface(
        shape = RoundedCornerShape(10.dp),
        color = accent.copy(alpha = 0.10f),
        border = BorderStroke(1.dp, accent.copy(alpha = 0.30f)),
        modifier = Modifier
            .fillMaxWidth()
            .then(if (tag != null) Modifier.testTag(tag) else Modifier),
    ) {
        Row(
            modifier = Modifier.padding(10.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.Top,
        ) {
            Icon(
                imageVector = if (isDanger) Icons.Rounded.WarningAmber else Icons.Rounded.Info,
                contentDescription = null,
                tint = accent,
                modifier = Modifier
                    .padding(top = 1.dp)
                    .size(16.dp),
            )
            Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
                Text(
                    text = title,
                    style = MaterialTheme.typography.labelMedium,
                    fontWeight = FontWeight.SemiBold,
                    color = accent,
                )
                Text(
                    text = body,
                    style = MaterialTheme.typography.labelSmall,
                    color = LocalPocketColors.current.Text,
                )
            }
        }
    }
}
