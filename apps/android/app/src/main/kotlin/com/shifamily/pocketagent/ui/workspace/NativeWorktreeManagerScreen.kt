package com.shifamily.pocketagent.ui.workspace

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.AccountTree
import androidx.compose.material.icons.rounded.Add
import androidx.compose.material.icons.rounded.ArrowDropDown
import androidx.compose.material.icons.rounded.CheckCircle
import androidx.compose.material.icons.rounded.ChevronRight
import androidx.compose.material.icons.rounded.DeleteOutline
import androidx.compose.material.icons.rounded.Dns
import androidx.compose.material.icons.rounded.Folder
import androidx.compose.material.icons.rounded.Lock
import androidx.compose.material.icons.rounded.Person
import androidx.compose.material.icons.rounded.PlayArrow
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.VerifiedUser
import androidx.compose.material.icons.rounded.WarningAmber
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
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.SegmentedButton
import androidx.compose.material3.SegmentedButtonDefaults
import androidx.compose.material3.SingleChoiceSegmentedButtonRow
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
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
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.shifamily.pocketagent.core.AppLockPolicy
import com.shifamily.pocketagent.core.FastPathTargetSelection
import com.shifamily.pocketagent.core.FleetHostItem
import com.shifamily.pocketagent.core.FleetSessionTransport
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.NativeLaunchAgentOption
import com.shifamily.pocketagent.core.NativeLaunchBranchMode
import com.shifamily.pocketagent.core.NativeSessionLaunchResult
import com.shifamily.pocketagent.core.NativeSessionLauncherValidator
import com.shifamily.pocketagent.core.NativeWorktreeManagerStore
import com.shifamily.pocketagent.core.PendingWorktreeLaunchRetry
import com.shifamily.pocketagent.core.ServerKind
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.core.WorktreeEntryItem
import com.shifamily.pocketagent.core.WorktreeGitStatus
import com.shifamily.pocketagent.core.WorktreeRepositoryGroup
import com.shifamily.pocketagent.ui.theme.PocketColors
import kotlinx.coroutines.launch

/**
 * Native Git Worktree Manager modal sheet (`PA-413`, mirroring iOS PA-401).
 *
 * Accessible from `NativeHomeScreen` project menus, `NativeNewSessionSheet`, and
 * `NativeWorkspaceSplitScreen`. Backed strictly by existing authenticated cookie/Hub endpoints
 * (`GET [/h/<hostId>]/api/workspaces`, `GET .../api/projects`, `POST .../api/projects/worktree`,
 * `POST .../worktree/delete`, `POST .../worktree/delete-remote`).
 *
 * Safety invariants:
 * - Surfaces active worktrees, branch names, dirty/ahead/behind status, and live session
 *   occupancy (respecting PocketAgent's one-agent-per-working-tree invariant).
 * - One-flow create-and-launch strictly defaults `skipPermissions` to `false`.
 * - Deleting a local worktree or remote branch is ONLY allowed behind an explicit destructive
 *   confirmation dialog displaying the exact branch name and dirty-file warning.
 * - Strictly memory-only; hidden and wiped immediately on App Lock.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun NativeWorktreeManagerScreen(
    store: NativeWorktreeManagerStore,
    profile: ServerProfile,
    hostId: String?,
    focusedProjectCwd: String? = null,
    knownHosts: List<FleetHostItem> = emptyList(),
    isLocked: Boolean,
    onOpenSession: (FastPathTargetSelection) -> Unit,
    onCreatedAndLaunched: (NativeSessionLaunchResult) -> Unit,
    onLaunchNewSessionInWorktree: (cwd: String, hostId: String?) -> Unit,
    onHaptic: (NativeHapticStyle) -> Unit = {},
    onDismiss: () -> Unit,
) {
    val state by store.state.collectAsState()
    val scope = rememberCoroutineScope()
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)

    var createTargetRepo by remember { mutableStateOf<WorktreeRepositoryGroup?>(null) }
    var hostMenuExpanded by remember { mutableStateOf(false) }

    val effectiveHostId = if (profile.kind == ServerKind.HUB) {
        state.selectedHostId ?: hostId
    } else {
        null
    }

    val orderedRepositories = remember(state.repositories, focusedProjectCwd) {
        val focused = focusedProjectCwd?.trim().orEmpty()
        if (focused.isEmpty()) {
            state.repositories
        } else {
            state.repositories.sortedWith { lhs, rhs ->
                val lhsMatch = lhs.mainCheckout.cwd == focused || lhs.worktrees.any { it.cwd == focused }
                val rhsMatch = rhs.mainCheckout.cwd == focused || rhs.worktrees.any { it.cwd == focused }
                if (lhsMatch != rhsMatch) {
                    if (lhsMatch) -1 else 1
                } else {
                    lhs.mainCheckout.name.compareTo(rhs.mainCheckout.name, ignoreCase = true)
                }
            }
        }
    }

    val effectiveAgents = remember(state.availableAgents) {
        val installed = state.availableAgents.filter { it.available }
        installed.ifEmpty {
            listOf(
                NativeLaunchAgentOption(
                    id = "shell",
                    displayName = "Shell",
                    description = "Interactive PTY shell",
                    available = true,
                    transports = listOf(FleetSessionTransport.TERMINAL),
                    defaultTransport = FleetSessionTransport.TERMINAL,
                    supportsSkipPermissions = false,
                    forcesSkipPermissions = false,
                ),
            )
        }
    }

    LaunchedEffect(profile.id, hostId, isLocked) {
        if (isLocked || !AppLockPolicy.allowsWorktreeManagerPresentation(isLocked = isLocked)) {
            createTargetRepo = null
            store.clearAll()
            onDismiss()
            return@LaunchedEffect
        }
        store.refresh(profile = profile, hostId = hostId, knownHosts = knownHosts)
    }

    if (isLocked || !AppLockPolicy.allowsWorktreeManagerPresentation(isLocked = isLocked)) {
        return
    }

    ModalBottomSheet(
        onDismissRequest = {
            if (!state.isMutating) {
                createTargetRepo = null
                store.clearPendingLaunchRetry()
                onDismiss()
            }
        },
        sheetState = sheetState,
        containerColor = PocketColors.Elevated,
        dragHandle = null,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .fillMaxHeight(0.9f)
                .navigationBarsPadding()
                .imePadding()
                .semantics { testTagsAsResourceId = true }
                .testTag("worktreeManager.sheet"),
        ) {
            // Top Bar
            Surface(color = PocketColors.Background) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 8.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    IconButton(
                        onClick = {
                            if (!isLocked && !state.isLoading && !state.isMutating) {
                                onHaptic(NativeHapticStyle.LIGHT)
                                scope.launch {
                                    store.refresh(profile = profile, hostId = effectiveHostId, knownHosts = state.hosts.ifEmpty { knownHosts })
                                }
                            }
                        },
                        enabled = !isLocked && !state.isLoading && !state.isMutating,
                        modifier = Modifier.testTag("worktreeManager.refreshButton"),
                    ) {
                        if (state.isLoading || state.isMutating) {
                            CircularProgressIndicator(
                                modifier = Modifier.size(18.dp),
                                strokeWidth = 2.dp,
                                color = PocketColors.Accent,
                            )
                        } else {
                            Icon(
                                imageVector = Icons.Rounded.Refresh,
                                contentDescription = "Refresh worktrees",
                                tint = PocketColors.Text,
                            )
                        }
                    }

                    Column(
                        horizontalAlignment = Alignment.CenterHorizontally,
                        modifier = Modifier.weight(1f),
                    ) {
                        Text(
                            text = "Git Worktrees",
                            style = MaterialTheme.typography.titleMedium,
                            fontWeight = FontWeight.SemiBold,
                            color = PocketColors.Text,
                        )
                        if (profile.kind == ServerKind.HUB) {
                            val hostLabel = state.selectedHostSummary?.label ?: effectiveHostId ?: "Select host"
                            Box {
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    modifier = Modifier
                                        .clip(CircleShape)
                                        .clickable(enabled = state.enabledHubHosts.size > 1 && !state.isMutating) {
                                            hostMenuExpanded = true
                                        }
                                        .padding(horizontal = 8.dp, vertical = 2.dp)
                                        .testTag("worktreeManager.hostPicker"),
                                ) {
                                    Icon(
                                        imageVector = Icons.Rounded.Dns,
                                        contentDescription = null,
                                        tint = PocketColors.Accent,
                                        modifier = Modifier.size(12.dp),
                                    )
                                    Spacer(Modifier.width(4.dp))
                                    Text(
                                        text = hostLabel,
                                        style = MaterialTheme.typography.labelSmall,
                                        color = PocketColors.Accent,
                                        fontWeight = FontWeight.Medium,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    if (state.enabledHubHosts.size > 1) {
                                        Icon(
                                            imageVector = Icons.Rounded.ArrowDropDown,
                                            contentDescription = "Switch host",
                                            tint = PocketColors.Accent,
                                            modifier = Modifier.size(16.dp),
                                        )
                                    }
                                }
                                DropdownMenu(
                                    expanded = hostMenuExpanded,
                                    onDismissRequest = { hostMenuExpanded = false },
                                ) {
                                    state.enabledHubHosts.forEach { host ->
                                        DropdownMenuItem(
                                            text = {
                                                Text(
                                                    text = if (host.online) host.label else "${host.label} (offline)",
                                                    color = if (host.online) PocketColors.Text else PocketColors.TextDim,
                                                )
                                            },
                                            onClick = {
                                                hostMenuExpanded = false
                                                onHaptic(NativeHapticStyle.SELECTION)
                                                scope.launch { store.switchHost(host.id, profile) }
                                            },
                                        )
                                    }
                                }
                            }
                        }
                    }

                    TextButton(
                        onClick = {
                            createTargetRepo = null
                            onDismiss()
                        },
                        enabled = !state.isMutating,
                        modifier = Modifier.testTag("worktreeManager.doneButton"),
                    ) {
                        Text("Done", fontWeight = FontWeight.SemiBold, color = PocketColors.Accent)
                    }
                }
            }
            HorizontalDivider(color = PocketColors.Border)

            // Body
            LazyColumn(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth(),
                contentPadding = PaddingValues(14.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                state.statusMessage?.let { status ->
                    item(key = "status") {
                        Surface(
                            shape = RoundedCornerShape(10.dp),
                            color = PocketColors.Ok.copy(alpha = 0.12f),
                            border = BorderStroke(1.dp, PocketColors.Ok.copy(alpha = 0.3f)),
                            modifier = Modifier
                                .fillMaxWidth()
                                .testTag("worktreeManager.statusBanner"),
                        ) {
                            Row(
                                modifier = Modifier.padding(10.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Icon(Icons.Rounded.CheckCircle, contentDescription = null, tint = PocketColors.Ok, modifier = Modifier.size(18.dp))
                                Text(status, style = MaterialTheme.typography.bodySmall, color = PocketColors.Text)
                            }
                        }
                    }
                }

                state.errorMessage?.let { err ->
                    item(key = "error") {
                        Surface(
                            shape = RoundedCornerShape(10.dp),
                            color = PocketColors.Danger.copy(alpha = 0.10f),
                            border = BorderStroke(1.dp, PocketColors.Danger.copy(alpha = 0.3f)),
                            modifier = Modifier
                                .fillMaxWidth()
                                .testTag("worktreeManager.errorBanner"),
                        ) {
                            Row(
                                modifier = Modifier.padding(10.dp),
                                verticalAlignment = Alignment.Top,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Icon(Icons.Rounded.WarningAmber, contentDescription = null, tint = PocketColors.Danger, modifier = Modifier.size(18.dp))
                                Text(err, style = MaterialTheme.typography.bodySmall, color = PocketColors.Text)
                            }
                        }
                    }
                }

                if (state.isLoading && state.repositories.isEmpty()) {
                    item(key = "loading") {
                        Surface(
                            shape = RoundedCornerShape(12.dp),
                            color = PocketColors.Background,
                            border = BorderStroke(1.dp, PocketColors.Border),
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Row(
                                modifier = Modifier.padding(24.dp),
                                horizontalArrangement = Arrangement.spacedBy(10.dp, Alignment.CenterHorizontally),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                CircularProgressIndicator(modifier = Modifier.size(18.dp), strokeWidth = 2.dp, color = PocketColors.Accent)
                                Text(
                                    text = "Loading git repositories & worktrees…",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = PocketColors.TextDim,
                                )
                            }
                        }
                    }
                } else if (orderedRepositories.isEmpty()) {
                    if (!state.errorMessage.isNullOrBlank()) {
                        item(key = "loadError") {
                            Surface(
                                shape = RoundedCornerShape(12.dp),
                                color = PocketColors.Background,
                                border = BorderStroke(1.dp, PocketColors.Danger.copy(alpha = 0.35f)),
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .testTag("worktreeManager.errorState"),
                            ) {
                                Column(
                                    modifier = Modifier.padding(24.dp),
                                    horizontalAlignment = Alignment.CenterHorizontally,
                                    verticalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    Icon(Icons.Rounded.WarningAmber, contentDescription = null, tint = PocketColors.Danger, modifier = Modifier.size(30.dp))
                                    Text("Could not load Git repositories", style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold, color = PocketColors.Text)
                                    Text(
                                        text = state.errorMessage.orEmpty(),
                                        style = MaterialTheme.typography.bodySmall,
                                        color = PocketColors.TextDim,
                                        textAlign = TextAlign.Center,
                                    )
                                    OutlinedButton(
                                        onClick = {
                                            if (!isLocked && !state.isLoading && !state.isMutating) {
                                                onHaptic(NativeHapticStyle.LIGHT)
                                                scope.launch {
                                                    store.refresh(
                                                        profile = profile,
                                                        hostId = effectiveHostId,
                                                        knownHosts = state.hosts.ifEmpty { knownHosts },
                                                    )
                                                }
                                            }
                                        },
                                        modifier = Modifier.testTag("worktreeManager.retryLoadButton"),
                                    ) {
                                        Text("Retry", color = PocketColors.Accent)
                                    }
                                }
                            }
                        }
                    } else {
                        item(key = "empty") {
                            Surface(
                                shape = RoundedCornerShape(12.dp),
                                color = PocketColors.Background,
                                border = BorderStroke(1.dp, PocketColors.Border),
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .testTag("worktreeManager.emptyState"),
                            ) {
                                Column(
                                    modifier = Modifier.padding(28.dp),
                                    horizontalAlignment = Alignment.CenterHorizontally,
                                    verticalArrangement = Arrangement.spacedBy(6.dp),
                                ) {
                                    Icon(Icons.Rounded.AccountTree, contentDescription = null, tint = PocketColors.TextDim, modifier = Modifier.size(30.dp))
                                    Text("No Git repositories found", style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold, color = PocketColors.Text)
                                    Text(
                                        text = "Add a git workspace on this host to create isolated worktrees.",
                                        style = MaterialTheme.typography.bodySmall,
                                        color = PocketColors.TextDim,
                                        textAlign = TextAlign.Center,
                                    )
                                }
                            }
                        }
                    }
                } else {
                    items(orderedRepositories, key = { it.id }) { group ->
                        WorktreeRepositoryCard(
                            group = group,
                            effectiveHostId = effectiveHostId,
                            isMutating = state.isMutating,
                            isLocked = isLocked,
                            onNewWorktree = {
                                onHaptic(NativeHapticStyle.LIGHT)
                                store.clearPendingLaunchRetry()
                                createTargetRepo = group
                            },
                            onLaunchSessionInWorktree = { entry ->
                                onHaptic(NativeHapticStyle.LIGHT)
                                onDismiss()
                                onLaunchNewSessionInWorktree(entry.cwd, effectiveHostId)
                            },
                            onRequestDelete = { entry ->
                                onHaptic(NativeHapticStyle.WARNING)
                                store.requestDeleteConfirmation(entry)
                            },
                            onOpenOccupantSession = { target ->
                                onHaptic(NativeHapticStyle.SELECTION)
                                onDismiss()
                                onOpenSession(target)
                            },
                        )
                    }
                }
            }
        }
    }

    // Create Worktree (+ Optional Launch Session) Dialog
    val targetRepo = createTargetRepo
    if (targetRepo != null && !isLocked) {
        val matchingPendingRetry = state.pendingLaunchRetry?.takeIf {
            it.profileId == profile.id &&
                it.hostId == effectiveHostId &&
                it.projectCwd == targetRepo.mainCheckout.cwd
        }
        CreateWorktreeDialog(
            repo = targetRepo,
            agents = effectiveAgents,
            isMutating = state.isMutating,
            pendingRetry = matchingPendingRetry,
            errorMessage = state.errorMessage,
            onClearPendingRetry = { store.clearPendingLaunchRetry() },
            onDismiss = {
                if (!state.isMutating) {
                    store.clearPendingLaunchRetry()
                    createTargetRepo = null
                }
            },
            onSubmit = { branchMode, branchName, launchAgent, launchTransport ->
                onHaptic(NativeHapticStyle.MEDIUM)
                scope.launch {
                    val outcome = if (matchingPendingRetry != null && launchAgent != null) {
                        store.retryLaunchInCreatedWorktree(
                            profile = profile,
                            hostId = effectiveHostId,
                            worktree = matchingPendingRetry.worktree,
                            launchAgent = launchAgent,
                            launchTransport = launchTransport,
                        )
                    } else {
                        store.createWorktree(
                            profile = profile,
                            hostId = effectiveHostId,
                            projectCwd = targetRepo.mainCheckout.cwd,
                            branchMode = branchMode,
                            branchName = branchName,
                            launchAgent = launchAgent,
                            launchTransport = launchTransport,
                        )
                    }
                    if (outcome != null) {
                        onHaptic(NativeHapticStyle.SUCCESS)
                        createTargetRepo = null
                        outcome.launchedSession?.let { launched ->
                            onDismiss()
                            onCreatedAndLaunched(launched)
                        }
                    }
                }
            },
        )
    }

    // Destructive Confirmation Dialog 1: Local Worktree + Branch Deletion
    val pendingDelete = state.entryPendingDeleteConfirmation
    if (pendingDelete != null && !isLocked) {
        AlertDialog(
            onDismissRequest = { store.cancelDeleteConfirmation() },
            containerColor = PocketColors.Background,
            icon = {
                Icon(
                    imageVector = Icons.Rounded.WarningAmber,
                    contentDescription = null,
                    tint = PocketColors.Danger,
                )
            },
            title = {
                Text(
                    text = "Delete worktree \"${pendingDelete.displayBranchName}\"?",
                    color = PocketColors.Text,
                    fontWeight = FontWeight.SemiBold,
                )
            },
            text = {
                Text(
                    text = pendingDelete.destructiveDeleteConfirmationMessage,
                    style = MaterialTheme.typography.bodySmall,
                    color = PocketColors.Text,
                )
            },
            confirmButton = {
                Button(
                    onClick = {
                        onHaptic(NativeHapticStyle.WARNING)
                        val exactBranch = pendingDelete.displayBranchName
                        scope.launch {
                            store.confirmDeleteWorktree(
                                entry = pendingDelete,
                                confirmedBranchName = exactBranch,
                                profile = profile,
                                hostId = effectiveHostId,
                            )
                        }
                    },
                    colors = ButtonDefaults.buttonColors(containerColor = PocketColors.Danger),
                    modifier = Modifier.testTag("worktreeManager.confirmDeleteLocalButton"),
                ) {
                    Text("Delete Local Worktree", color = Color.White)
                }
            },
            dismissButton = {
                TextButton(onClick = { store.cancelDeleteConfirmation() }) {
                    Text("Cancel", color = PocketColors.Text)
                }
            },
        )
    }

    // Destructive Confirmation Dialog 2: Explicit Follow-Up Remote Branch Deletion
    val pendingRemote = state.pendingRemoteBranchOffer
    if (pendingRemote != null && !isLocked) {
        AlertDialog(
            onDismissRequest = { store.dismissRemoteBranchOffer() },
            containerColor = PocketColors.Background,
            icon = {
                Icon(
                    imageVector = Icons.Rounded.WarningAmber,
                    contentDescription = null,
                    tint = PocketColors.Danger,
                )
            },
            title = {
                Text(
                    text = "Delete remote \"${pendingRemote.remote.qualifiedDisplayName}\"?",
                    color = PocketColors.Text,
                    fontWeight = FontWeight.SemiBold,
                )
            },
            text = {
                Text(
                    text = "The local worktree and branch \"${pendingRemote.localBranch}\" were deleted. Permanently delete ${pendingRemote.remote.qualifiedDisplayName} from the remote?",
                    style = MaterialTheme.typography.bodySmall,
                    color = PocketColors.Text,
                )
            },
            confirmButton = {
                Button(
                    onClick = {
                        onHaptic(NativeHapticStyle.WARNING)
                        val qualified = pendingRemote.remote.qualifiedDisplayName
                        scope.launch {
                            store.confirmDeleteRemoteBranch(
                                offer = pendingRemote,
                                confirmedQualifiedName = qualified,
                                profile = profile,
                            )
                        }
                    },
                    colors = ButtonDefaults.buttonColors(containerColor = PocketColors.Danger),
                    modifier = Modifier.testTag("worktreeManager.confirmDeleteRemoteButton"),
                ) {
                    Text("Delete Remote Branch", color = Color.White)
                }
            },
            dismissButton = {
                TextButton(onClick = { store.dismissRemoteBranchOffer() }) {
                    Text("Keep Remote Branch", color = PocketColors.Text)
                }
            },
        )
    }
}

@Composable
private fun WorktreeRepositoryCard(
    group: WorktreeRepositoryGroup,
    effectiveHostId: String?,
    isMutating: Boolean,
    isLocked: Boolean,
    onNewWorktree: () -> Unit,
    onLaunchSessionInWorktree: (WorktreeEntryItem) -> Unit,
    onRequestDelete: (WorktreeEntryItem) -> Unit,
    onOpenOccupantSession: (FastPathTargetSelection) -> Unit,
) {
    Surface(
        shape = RoundedCornerShape(14.dp),
        color = PocketColors.Background,
        border = BorderStroke(1.dp, PocketColors.Border),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(modifier = Modifier.fillMaxWidth()) {
            // Section Header
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(PocketColors.Elevated.copy(alpha = 0.55f))
                    .padding(horizontal = 14.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    text = group.mainCheckout.name,
                    style = MaterialTheme.typography.titleSmall,
                    fontWeight = FontWeight.SemiBold,
                    color = PocketColors.Text,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                Text(
                    text = "${group.worktrees.size} linked",
                    style = MaterialTheme.typography.labelSmall,
                    fontFamily = FontFamily.Monospace,
                    color = PocketColors.TextDim,
                )
            }
            HorizontalDivider(color = PocketColors.Border)

            WorktreeEntryRow(
                entry = group.mainCheckout,
                effectiveHostId = effectiveHostId,
                isMutating = isMutating,
                isLocked = isLocked,
                onLaunch = { onLaunchSessionInWorktree(group.mainCheckout) },
                onRequestDelete = { onRequestDelete(group.mainCheckout) },
                onOpenOccupantSession = onOpenOccupantSession,
            )

            group.worktrees.forEach { wt ->
                HorizontalDivider(color = PocketColors.Border, modifier = Modifier.padding(start = 14.dp))
                WorktreeEntryRow(
                    entry = wt,
                    effectiveHostId = effectiveHostId,
                    isMutating = isMutating,
                    isLocked = isLocked,
                    onLaunch = { onLaunchSessionInWorktree(wt) },
                    onRequestDelete = { onRequestDelete(wt) },
                    onOpenOccupantSession = onOpenOccupantSession,
                )
            }

            HorizontalDivider(color = PocketColors.Border)
            TextButton(
                onClick = onNewWorktree,
                enabled = !isMutating && !isLocked,
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 6.dp, vertical = 2.dp)
                    .testTag("worktreeManager.newWorktreeButton.${group.mainCheckout.name}"),
            ) {
                Icon(Icons.Rounded.Add, contentDescription = null, tint = PocketColors.Accent, modifier = Modifier.size(16.dp))
                Spacer(Modifier.width(6.dp))
                Text("New Worktree…", color = PocketColors.Accent, fontWeight = FontWeight.SemiBold)
            }

            if (group.totalLiveOccupants > 0) {
                Text(
                    text = "One agent per working tree: occupied worktrees show their live session and cannot be deleted until stopped.",
                    style = MaterialTheme.typography.labelSmall,
                    color = PocketColors.TextDim,
                    modifier = Modifier.padding(start = 14.dp, end = 14.dp, bottom = 10.dp),
                )
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun WorktreeEntryRow(
    entry: WorktreeEntryItem,
    effectiveHostId: String?,
    isMutating: Boolean,
    isLocked: Boolean,
    onLaunch: () -> Unit,
    onRequestDelete: () -> Unit,
    onOpenOccupantSession: (FastPathTargetSelection) -> Unit,
) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 14.dp, vertical = 10.dp)
            .testTag("worktreeManager.row.${entry.displayBranchName}"),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.Top,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Icon(
                imageVector = if (entry.isMainCheckout) Icons.Rounded.Folder else Icons.Rounded.AccountTree,
                contentDescription = null,
                tint = if (entry.isMainCheckout) PocketColors.Text else PocketColors.Accent,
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
                        text = entry.displayBranchName,
                        style = MaterialTheme.typography.bodyMedium,
                        fontFamily = FontFamily.Monospace,
                        fontWeight = FontWeight.SemiBold,
                        color = PocketColors.Text,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false),
                    )
                    if (entry.isMainCheckout) {
                        StatusPill(label = "Main", color = PocketColors.TextDim, bg = PocketColors.Elevated)
                    }
                    val commit = entry.gitCommit
                    if (!commit.isNullOrBlank()) {
                        Text(
                            text = commit,
                            fontSize = 11.sp,
                            fontFamily = FontFamily.Monospace,
                            color = PocketColors.TextDim,
                            maxLines = 1,
                        )
                    }
                }

                Text(
                    text = entry.workspaceLabel,
                    fontSize = 11.sp,
                    fontFamily = FontFamily.Monospace,
                    color = PocketColors.TextDim,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )

                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    GitStatusPill(entry = entry)

                    entry.aheadBehindLabel?.let { ab ->
                        StatusPill(
                            label = ab,
                            color = PocketColors.Accent,
                            bg = PocketColors.Accent.copy(alpha = 0.12f),
                        )
                    }

                    if (entry.isOccupied) {
                        val occColor = if (entry.hasBusyAgent) PocketColors.Accent else PocketColors.Ok
                        Surface(
                            shape = CircleShape,
                            color = occColor.copy(alpha = 0.12f),
                        ) {
                            Row(
                                modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(3.dp),
                            ) {
                                Icon(Icons.Rounded.Person, contentDescription = null, tint = occColor, modifier = Modifier.size(11.dp))
                                Text(
                                    text = if (entry.hasBusyAgent) "Occupied (Active)" else "Occupied",
                                    fontSize = 10.sp,
                                    fontWeight = FontWeight.SemiBold,
                                    color = occColor,
                                )
                            }
                        }
                    } else {
                        StatusPill(label = "Available", color = PocketColors.TextDim, bg = PocketColors.Elevated)
                    }

                    if (entry.safeQueuedCount > 0) {
                        StatusPill(
                            label = "+${entry.safeQueuedCount} queued",
                            color = PocketColors.Warn,
                            bg = PocketColors.Warn.copy(alpha = 0.12f),
                        )
                    }
                }
            }

            Row(verticalAlignment = Alignment.CenterVertically) {
                IconButton(
                    onClick = onLaunch,
                    enabled = !isLocked,
                    modifier = Modifier
                        .size(34.dp)
                        .testTag("worktreeManager.launchButton.${entry.displayBranchName}")
                        .semantics { contentDescription = "Start session in ${entry.displayBranchName}" },
                ) {
                    Icon(
                        imageVector = Icons.Rounded.PlayArrow,
                        contentDescription = "Start session",
                        tint = PocketColors.Accent,
                    )
                }
                if (!entry.isMainCheckout) {
                    IconButton(
                        onClick = onRequestDelete,
                        enabled = entry.canDeleteLocally && !isMutating && !isLocked,
                        modifier = Modifier
                            .size(34.dp)
                            .testTag("worktreeManager.deleteButton.${entry.displayBranchName}")
                            .semantics { contentDescription = "Delete worktree ${entry.displayBranchName}" },
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.DeleteOutline,
                            contentDescription = "Delete worktree",
                            tint = if (entry.canDeleteLocally) PocketColors.Danger else PocketColors.TextDim.copy(alpha = 0.4f),
                        )
                    }
                }
            }
        }

        if (entry.liveOccupants.isNotEmpty()) {
            Column(
                modifier = Modifier.padding(start = 26.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                entry.liveOccupants.forEach { occupant ->
                    val dotColor = when {
                        occupant.awaitingApproval -> PocketColors.Warn
                        occupant.isBusy -> PocketColors.Accent
                        else -> PocketColors.Ok
                    }
                    Surface(
                        shape = RoundedCornerShape(8.dp),
                        color = PocketColors.Elevated,
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(8.dp))
                            .clickable(enabled = !isLocked && occupant.sessionId != null) {
                                val sid = occupant.sessionId ?: return@clickable
                                val target = if (occupant.transport == FleetSessionTransport.TERMINAL) {
                                    FastPathTargetSelection.TerminalSession(
                                        sessionId = sid,
                                        hostId = effectiveHostId,
                                        title = occupant.title,
                                        agentDisplayName = occupant.agentDisplayName,
                                        cwd = entry.cwd,
                                        isLive = occupant.isLive,
                                    )
                                } else {
                                    FastPathTargetSelection.CodingSession(
                                        sessionId = sid,
                                        hostId = effectiveHostId,
                                        title = occupant.title,
                                        agentDisplayName = occupant.agentDisplayName,
                                        cwd = entry.cwd,
                                        isLive = occupant.isLive,
                                    )
                                }
                                onOpenOccupantSession(target)
                            },
                    ) {
                        Row(
                            modifier = Modifier.padding(horizontal = 8.dp, vertical = 6.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            Box(modifier = Modifier.size(7.dp).background(dotColor, CircleShape))
                            Text(
                                text = occupant.title,
                                style = MaterialTheme.typography.labelMedium,
                                color = PocketColors.Text,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.weight(1f, fill = false),
                            )
                            Text(
                                text = "· ${occupant.agentDisplayName}",
                                style = MaterialTheme.typography.labelSmall,
                                color = PocketColors.TextDim,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            Spacer(Modifier.weight(1f))
                            if (occupant.sessionId != null) {
                                Icon(Icons.Rounded.ChevronRight, contentDescription = null, tint = PocketColors.TextDim, modifier = Modifier.size(16.dp))
                            }
                        }
                    }
                }
            }
        }

        val blocked = entry.deleteBlockedReason
        if (!entry.isMainCheckout && blocked != null) {
            Text(
                text = blocked,
                style = MaterialTheme.typography.labelSmall,
                color = PocketColors.TextDim,
                modifier = Modifier.padding(start = 26.dp),
            )
        }
    }
}

@Composable
private fun GitStatusPill(entry: WorktreeEntryItem) {
    val color = when (entry.gitStatus) {
        WorktreeGitStatus.DIRTY -> PocketColors.Warn
        WorktreeGitStatus.UNPUSHED -> PocketColors.Accent
        WorktreeGitStatus.CLEAN -> PocketColors.Ok
        WorktreeGitStatus.UNKNOWN -> PocketColors.TextDim
    }
    val label = if (entry.isDirty && (entry.dirtyFileCount ?: 0) > 0) {
        "Dirty (${entry.dirtyFileCount})"
    } else {
        entry.gitStatus.displayLabel
    }
    Surface(shape = CircleShape, color = color.copy(alpha = 0.12f)) {
        Row(
            modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Box(modifier = Modifier.size(6.dp).background(color, CircleShape))
            Text(text = label, fontSize = 10.sp, fontWeight = FontWeight.SemiBold, color = color)
        }
    }
}

@Composable
private fun StatusPill(label: String, color: Color, bg: Color) {
    Surface(shape = CircleShape, color = bg) {
        Text(
            text = label,
            fontSize = 10.sp,
            fontWeight = FontWeight.SemiBold,
            color = color,
            modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp),
        )
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun CreateWorktreeDialog(
    repo: WorktreeRepositoryGroup,
    agents: List<NativeLaunchAgentOption>,
    isMutating: Boolean,
    pendingRetry: PendingWorktreeLaunchRetry?,
    errorMessage: String?,
    onClearPendingRetry: () -> Unit,
    onDismiss: () -> Unit,
    onSubmit: (
        branchMode: NativeLaunchBranchMode,
        branchName: String?,
        launchAgent: NativeLaunchAgentOption?,
        launchTransport: FleetSessionTransport?,
    ) -> Unit,
) {
    var branchMode by remember { mutableStateOf(NativeLaunchBranchMode.NEW) }
    var branchName by remember { mutableStateOf("") }
    var launchAfterCreate by remember { mutableStateOf(true) }
    val preferredAgent = remember(agents) { agents.firstOrNull { !it.isShell } ?: agents.first() }
    var selectedAgentId by remember(agents) { mutableStateOf(preferredAgent.id) }
    val selectedAgent = agents.firstOrNull { it.id == selectedAgentId } ?: preferredAgent
    var selectedTransport by remember(selectedAgent.id) { mutableStateOf(selectedAgent.defaultTransport) }
    var agentMenuOpen by remember { mutableStateOf(false) }
    val isLaunchOnlyRetry = pendingRetry != null && launchAfterCreate

    AlertDialog(
        onDismissRequest = onDismiss,
        containerColor = PocketColors.Background,
        title = {
            Text(
                text = if (isLaunchOnlyRetry) "Retry Session Launch" else "New Worktree",
                fontWeight = FontWeight.SemiBold,
                color = PocketColors.Text,
            )
        },
        text = {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Text(
                    text = "${repo.mainCheckout.name} · base ${repo.mainCheckout.displayBranchName}",
                    style = MaterialTheme.typography.labelMedium,
                    fontFamily = FontFamily.Monospace,
                    color = PocketColors.TextDim,
                )

                if (pendingRetry != null) {
                    Surface(
                        shape = RoundedCornerShape(8.dp),
                        color = PocketColors.Accent.copy(alpha = 0.10f),
                        border = BorderStroke(1.dp, PocketColors.Accent.copy(alpha = 0.3f)),
                        modifier = Modifier
                            .fillMaxWidth()
                            .testTag("worktreeManager.create.retryBanner"),
                    ) {
                        Text(
                            text = "Worktree \"${pendingRetry.worktree.branch}\" was already created. Retry will launch a session there without recreating it.",
                            style = MaterialTheme.typography.labelSmall,
                            color = PocketColors.Text,
                            modifier = Modifier.padding(8.dp),
                        )
                    }
                }

                if (!errorMessage.isNullOrBlank()) {
                    Surface(
                        shape = RoundedCornerShape(8.dp),
                        color = PocketColors.Danger.copy(alpha = 0.10f),
                        border = BorderStroke(1.dp, PocketColors.Danger.copy(alpha = 0.3f)),
                        modifier = Modifier
                            .fillMaxWidth()
                            .testTag("worktreeManager.create.errorBanner"),
                    ) {
                        Text(
                            text = errorMessage,
                            style = MaterialTheme.typography.labelSmall,
                            color = PocketColors.Danger,
                            modifier = Modifier.padding(8.dp),
                        )
                    }
                }

                SingleChoiceSegmentedButtonRow(
                    modifier = Modifier
                        .fillMaxWidth()
                        .testTag("worktreeManager.create.branchModePicker"),
                ) {
                    NativeLaunchBranchMode.entries.forEachIndexed { idx, mode ->
                        SegmentedButton(
                            selected = branchMode == mode,
                            onClick = {
                                if (branchMode != mode) {
                                    branchMode = mode
                                    if (pendingRetry != null) onClearPendingRetry()
                                }
                            },
                            shape = SegmentedButtonDefaults.itemShape(idx, NativeLaunchBranchMode.entries.size),
                        ) {
                            Text(mode.displayTitle, maxLines = 1, overflow = TextOverflow.Ellipsis, fontSize = 12.sp)
                        }
                    }
                }

                if (branchMode == NativeLaunchBranchMode.NEW) {
                    OutlinedTextField(
                        value = branchName,
                        onValueChange = {
                            branchName = it
                            if (pendingRetry != null && it.trim() != pendingRetry.worktree.branch) {
                                onClearPendingRetry()
                            }
                        },
                        label = { Text("Branch name") },
                        placeholder = { Text("feature/my-worktree") },
                        singleLine = true,
                        textStyle = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
                        modifier = Modifier
                            .fillMaxWidth()
                            .testTag("worktreeManager.create.branchNameField"),
                    )
                } else {
                    Text(
                        text = "Creates a fresh branch in .worktrees/ forked from ${repo.mainCheckout.displayBranchName}.",
                        style = MaterialTheme.typography.labelSmall,
                        color = PocketColors.TextDim,
                    )
                }

                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text(
                        text = "Launch session in new worktree",
                        style = MaterialTheme.typography.bodySmall,
                        fontWeight = FontWeight.Medium,
                        color = PocketColors.Text,
                        modifier = Modifier.weight(1f),
                    )
                    Switch(
                        checked = launchAfterCreate,
                        onCheckedChange = { launchAfterCreate = it },
                        modifier = Modifier.testTag("worktreeManager.create.launchToggle"),
                    )
                }

                if (launchAfterCreate) {
                    Box(modifier = Modifier.fillMaxWidth()) {
                        OutlinedButton(
                            onClick = { agentMenuOpen = true },
                            modifier = Modifier
                                .fillMaxWidth()
                                .testTag("worktreeManager.create.agentPicker"),
                        ) {
                            Text(
                                text = "Agent: ${selectedAgent.displayName}",
                                color = PocketColors.Text,
                                modifier = Modifier.weight(1f),
                            )
                            Icon(Icons.Rounded.ArrowDropDown, contentDescription = null, tint = PocketColors.TextDim)
                        }
                        DropdownMenu(
                            expanded = agentMenuOpen,
                            onDismissRequest = { agentMenuOpen = false },
                        ) {
                            agents.forEach { agent ->
                                DropdownMenuItem(
                                    text = { Text(agent.displayName) },
                                    onClick = {
                                        agentMenuOpen = false
                                        selectedAgentId = agent.id
                                        selectedTransport = agent.defaultTransport
                                    },
                                )
                            }
                        }
                    }

                    if (selectedAgent.supportsTransportChoice) {
                        val transports = selectedAgent.effectiveTransports
                        SingleChoiceSegmentedButtonRow(modifier = Modifier.fillMaxWidth()) {
                            transports.forEachIndexed { idx, t ->
                                SegmentedButton(
                                    selected = selectedTransport == t,
                                    onClick = { selectedTransport = t },
                                    shape = SegmentedButtonDefaults.itemShape(idx, transports.size),
                                ) {
                                    Text(
                                        text = if (t == FleetSessionTransport.STRUCTURED) "Structured" else "PTY Terminal",
                                        fontSize = 12.sp,
                                    )
                                }
                            }
                        }
                    }

                    if (selectedAgent.forcesSkipPermissions) {
                        Row(
                            verticalAlignment = Alignment.Top,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                            modifier = Modifier.testTag("worktreeManager.create.forcesSkipDisclosure"),
                        ) {
                            Icon(Icons.Rounded.WarningAmber, contentDescription = null, tint = PocketColors.Warn, modifier = Modifier.size(16.dp))
                            Text(
                                text = selectedAgent.approvalDisclosure?.ifBlank { null }
                                    ?: NativeSessionLauncherValidator.forcesSkipPermissionsBanner(selectedAgent.displayName),
                                style = MaterialTheme.typography.labelSmall,
                                color = PocketColors.Warn,
                            )
                        }
                    } else {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                            modifier = Modifier.testTag("worktreeManager.create.approvalsEnabledDisclosure"),
                        ) {
                            Icon(Icons.Rounded.VerifiedUser, contentDescription = null, tint = PocketColors.Ok, modifier = Modifier.size(16.dp))
                            Text(
                                text = "Tool approvals stay enabled (never auto-approved).",
                                style = MaterialTheme.typography.labelSmall,
                                color = PocketColors.Ok,
                            )
                        }
                    }
                }
            }
        },
        confirmButton = {
            Button(
                onClick = {
                    onSubmit(
                        branchMode,
                        if (branchMode == NativeLaunchBranchMode.NEW) branchName else null,
                        if (launchAfterCreate) selectedAgent else null,
                        if (launchAfterCreate) selectedTransport else null,
                    )
                },
                enabled = !isMutating && (isLaunchOnlyRetry || branchMode != NativeLaunchBranchMode.NEW || branchName.isNotBlank()),
                colors = ButtonDefaults.buttonColors(containerColor = PocketColors.Accent),
                modifier = Modifier.testTag("worktreeManager.create.submitButton"),
            ) {
                Text(
                    text = when {
                        isLaunchOnlyRetry -> "Retry Launch"
                        launchAfterCreate -> "Create & Launch"
                        else -> "Create"
                    },
                    color = Color.White,
                )
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss, enabled = !isMutating) {
                Text("Cancel", color = PocketColors.Text)
            }
        },
    )
}
