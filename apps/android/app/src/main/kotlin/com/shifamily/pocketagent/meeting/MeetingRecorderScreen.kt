package com.shifamily.pocketagent.meeting

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.activity.compose.BackHandler
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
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
import androidx.compose.material.icons.automirrored.rounded.LibraryBooks
import androidx.compose.material.icons.rounded.AutoAwesome
import androidx.compose.material.icons.rounded.CalendarToday
import androidx.compose.material.icons.rounded.CheckCircle
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.DeleteOutline
import androidx.compose.material.icons.rounded.FiberManualRecord
import androidx.compose.material.icons.rounded.Inbox
import androidx.compose.material.icons.rounded.KeyboardArrowDown
import androidx.compose.material.icons.rounded.Mic
import androidx.compose.material.icons.rounded.Pause
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.Share
import androidx.compose.material.icons.rounded.Stop
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.FilterChip
import androidx.compose.material3.FilterChipDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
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
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.ContextCompat
import com.shifamily.pocketagent.capture.CaptureQueueCoordinator
import com.shifamily.pocketagent.core.CachedBotEntityRecord
import com.shifamily.pocketagent.core.CaptureHostOption
import com.shifamily.pocketagent.core.CaptureVaultOption
import com.shifamily.pocketagent.core.ExpectedExternalActivityKind
import com.shifamily.pocketagent.core.MeetingAudioFocusPolicy
import com.shifamily.pocketagent.core.MeetingNotesDestination
import com.shifamily.pocketagent.core.MeetingRecorderLimits
import com.shifamily.pocketagent.core.MeetingRecordingSession
import com.shifamily.pocketagent.core.MeetingTranscriptStitcher
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.OnDeviceSummaryConfig
import com.shifamily.pocketagent.core.ServerKind
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.haptics.HapticsManager
import com.shifamily.pocketagent.security.AppLockManager
import com.shifamily.pocketagent.security.rememberAppLockAwareLauncherForActivityResult
import com.shifamily.pocketagent.shortcuts.PocketAgentEntityCoordinator
import com.shifamily.pocketagent.ui.theme.PocketColors
import kotlinx.coroutines.launch
import java.util.Locale

/**
 * Native Material 3 screen for crash-safe background Meeting & Lecture audio recording,
 * Notes auto-ingest configuration, and pending-recordings management (`PA-389`).
 *
 * Strictly gated by `AppLockPolicy`: dismissed immediately on App Lock while an already-running
 * `MeetingRecorderService` continues recording safely in the background without exposing UI.
 */
@Composable
fun MeetingRecorderScreen(
    coordinator: MeetingRecorderCoordinator,
    entityCoordinator: PocketAgentEntityCoordinator,
    captureQueueCoordinator: CaptureQueueCoordinator,
    appLockManager: AppLockManager,
    hapticsManager: HapticsManager,
    profile: ServerProfile?,
    initialHostId: String? = null,
    initialVaultId: String? = null,
    showSummarizeAction: Boolean = false,
    onSummarizeVoiceNote: ((text: String, sourceTitle: String) -> Unit)? = null,
    onDismiss: () -> Unit,
) {
    val context = LocalContext.current
    val coroutineScope = rememberCoroutineScope()
    val uiState by coordinator.uiState.collectAsState()
    val appLockState by appLockManager.uiState.collectAsState()
    val entitySnapshot by entityCoordinator.cache.snapshot.collectAsState()

    var titleText by remember { mutableStateOf("") }
    var destination by remember { mutableStateOf(MeetingNotesDestination.INBOX_NOTE) }
    var selectedHostId by remember(profile?.id, initialHostId) { mutableStateOf(initialHostId) }
    var selectedVaultId by remember(profile?.id, initialVaultId) { mutableStateOf(initialVaultId) }
    var triggerFollowUpAgent by remember { mutableStateOf(false) }
    var selectedBotWorkspaceId by remember { mutableStateOf("") }
    var followUpPromptText by remember { mutableStateOf(MeetingRecorderLimits.DEFAULT_FOLLOW_UP_PROMPT) }

    var confirmDiscardActive by remember { mutableStateOf(false) }
    var confirmDeleteSession by remember { mutableStateOf<MeetingRecordingSession?>(null) }
    var pendingStartAfterPermission by remember { mutableStateOf(false) }
    var hostMenuExpanded by remember { mutableStateOf(false) }
    var vaultMenuExpanded by remember { mutableStateOf(false) }
    var botMenuExpanded by remember { mutableStateOf(false) }

    // Dismiss UI immediately on App Lock while leaving any active ForegroundService recording running.
    LaunchedEffect(appLockState.isLocked) {
        if (appLockState.isLocked) {
            confirmDiscardActive = false
            confirmDeleteSession = null
            onDismiss()
        }
    }

    LaunchedEffect(profile?.id) {
        coordinator.refreshFromStore()
        if (profile != null && !appLockState.isLocked) {
            entityCoordinator.refreshForActiveProfile()
        }
    }

    BackHandler(onBack = onDismiss)

    // Hydrate Hosts, Notes Vaults, and Pocket Agents from in-memory entity cache + target cache.
    val cachedTargets = remember(profile?.id, entitySnapshot) {
        profile?.let { captureQueueCoordinator.metadataCache.get(it.id) }
    }
    val hosts: List<CaptureHostOption> = remember(profile?.id, entitySnapshot, cachedTargets) {
        if (profile?.kind != ServerKind.HUB) {
            emptyList()
        } else {
            val fromEntities = entitySnapshot?.takeIf { it.profileId == profile.id }?.sanitizedHosts.orEmpty()
            if (fromEntities.isNotEmpty()) {
                fromEntities.map { CaptureHostOption(hostId = it.id, label = it.displayName, online = true) }
            } else {
                cachedTargets?.hosts.orEmpty()
            }
        }
    }

    LaunchedEffect(hosts, profile?.id) {
        if (profile?.kind == ServerKind.HUB && hosts.isNotEmpty()) {
            if (selectedHostId == null || hosts.none { it.hostId == selectedHostId }) {
                selectedHostId = initialHostId?.takeIf { id -> hosts.any { it.hostId == id } }
                    ?: cachedTargets?.lastHostId?.takeIf { id -> hosts.any { it.hostId == id } }
                    ?: hosts.first().hostId
            }
        } else {
            selectedHostId = null
        }
    }

    val availableVaults: List<CaptureVaultOption> = remember(profile?.id, selectedHostId, entitySnapshot, cachedTargets) {
        val fromEntities = entitySnapshot?.takeIf { it.profileId == profile?.id }
            ?.sanitizedVaults
            ?.filter { it.hostId == selectedHostId }
            .orEmpty()
        if (fromEntities.isNotEmpty()) {
            fromEntities.map { CaptureVaultOption(id = it.vaultId, name = it.displayName) }
        } else {
            cachedTargets?.vaultsByHostKey?.get(selectedHostId.orEmpty()).orEmpty()
        }
    }

    LaunchedEffect(availableVaults, selectedHostId) {
        if (availableVaults.isNotEmpty()) {
            if (selectedVaultId == null || availableVaults.none { it.id == selectedVaultId }) {
                val lastVault = cachedTargets?.lastVaultIdByHostKey?.get(selectedHostId.orEmpty())
                selectedVaultId = initialVaultId?.takeIf { id -> availableVaults.any { it.id == id } }
                    ?: lastVault?.takeIf { id -> availableVaults.any { it.id == id } }
                    ?: availableVaults.first().id
            }
        } else {
            selectedVaultId = null
        }
    }

    val availableBots: List<CachedBotEntityRecord> = remember(profile?.id, selectedHostId, entitySnapshot) {
        entitySnapshot?.takeIf { it.profileId == profile?.id }
            ?.sanitizedBots
            ?.filter { it.hostId == selectedHostId }
            .orEmpty()
    }

    LaunchedEffect(availableBots) {
        if (selectedBotWorkspaceId.isNotEmpty() && availableBots.none { it.workspaceId == selectedBotWorkspaceId }) {
            selectedBotWorkspaceId = availableBots.firstOrNull { it.isDefault }?.workspaceId.orEmpty()
        }
    }

    val selectedVaultName = availableVaults.firstOrNull { it.id == selectedVaultId }?.name

    fun launchStartRecording() {
        coordinator.startRecording(
            profile = profile,
            hostId = selectedHostId,
            vaultId = selectedVaultId,
            vaultName = selectedVaultName,
            title = titleText,
            destination = destination,
            triggerFollowUpAgent = triggerFollowUpAgent,
            followUpWorkspaceId = selectedBotWorkspaceId.ifEmpty { null },
            followUpPrompt = followUpPromptText,
        )
    }

    val permissionLauncher = rememberAppLockAwareLauncherForActivityResult(
        kind = ExpectedExternalActivityKind.PERMISSION_PROMPT,
        contract = ActivityResultContracts.RequestMultiplePermissions(),
    ) { results ->
        val micGranted = results[Manifest.permission.RECORD_AUDIO] == true ||
            ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
        if (pendingStartAfterPermission) {
            pendingStartAfterPermission = false
            if (micGranted && !appLockManager.isLocked) {
                launchStartRecording()
            } else if (!micGranted) {
                coordinator.reportError("Microphone permission is required to record meetings.")
            }
        }
    }

    fun requestPermissionsAndStart() {
        val needed = ArrayList<String>()
        if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            needed.add(Manifest.permission.RECORD_AUDIO)
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            needed.add(Manifest.permission.POST_NOTIFICATIONS)
        }
        if (needed.isEmpty()) {
            launchStartRecording()
        } else {
            pendingStartAfterPermission = true
            permissionLauncher.launch(needed.toTypedArray())
        }
    }

    fun shareExportAudio(session: MeetingRecordingSession) {
        val uris = coordinator.prepareExportUris(session.id)
        if (uris.isEmpty()) return
        val shareIntent = if (uris.size == 1) {
            Intent(Intent.ACTION_SEND).apply {
                type = "audio/*"
                putExtra(Intent.EXTRA_STREAM, uris.first())
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
        } else {
            Intent(Intent.ACTION_SEND_MULTIPLE).apply {
                type = "audio/*"
                putParcelableArrayListExtra(Intent.EXTRA_STREAM, ArrayList(uris))
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
        }
        try {
            context.startActivity(Intent.createChooser(shareIntent, "Export Meeting Audio"))
        } catch (_: Exception) {
        }
    }

    val pendingSessions = uiState.pendingSessionsFor(profile?.id)
    val detachedSessions = uiState.detachedSessions()

    Surface(
        modifier = Modifier
            .fillMaxSize()
            .testTag("meetingRecorder.screen"),
        color = PocketColors.Elevated,
        contentColor = PocketColors.Text,
    ) {
        Box(
            modifier = Modifier
                .fillMaxSize()
                .statusBarsPadding()
                .navigationBarsPadding()
                .imePadding(),
            contentAlignment = Alignment.TopCenter,
        ) {
            Column(
                modifier = Modifier
                    .widthIn(max = 680.dp)
                    .fillMaxSize(),
            ) {
                // Header
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(PocketColors.Background)
                        .padding(horizontal = 16.dp, vertical = 12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Column(modifier = Modifier.weight(1f)) {
                        Text(
                            text = "Meeting Recorder",
                            style = MaterialTheme.typography.titleLarge,
                            fontWeight = FontWeight.SemiBold,
                            color = PocketColors.Text,
                        )
                        Text(
                            text = "Crash-safe background audio · Notes auto-ingest",
                            style = MaterialTheme.typography.bodySmall,
                            color = PocketColors.TextDim,
                        )
                    }
                    TextButton(
                        onClick = onDismiss,
                        modifier = Modifier.testTag("meetingRecorder.doneButton"),
                    ) {
                        Text("Done", fontWeight = FontWeight.SemiBold, color = PocketColors.Accent)
                    }
                }
                HorizontalDivider(color = PocketColors.Border)

                // Scrollable Body
                Column(
                    modifier = Modifier
                        .weight(1f)
                        .verticalScroll(rememberScrollState())
                        .padding(16.dp),
                    verticalArrangement = Arrangement.spacedBy(16.dp),
                ) {
                    // 1. Active Recorder Card
                    Surface(
                        shape = RoundedCornerShape(16.dp),
                        color = PocketColors.Background,
                        border = BorderStroke(1.dp, PocketColors.Border),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(16.dp),
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.SpaceBetween,
                            ) {
                                val statusCopy = MeetingAudioFocusPolicy.statusCopyFor(
                                    state = uiState.activeRecordingState,
                                    elapsedFormatted = uiState.formattedElapsedTotal,
                                    segmentNumber = uiState.activeChunkIndex + 1,
                                )
                                val pillLabel = statusCopy.statusPill
                                val pillColor = when {
                                    uiState.isRecording -> PocketColors.Danger
                                    uiState.isPausedByFocusLoss -> PocketColors.Danger
                                    uiState.isPausedByInterruption || uiState.isPaused -> PocketColors.Warn
                                    else -> PocketColors.TextDim
                                }
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                    modifier = Modifier.testTag("meetingRecorder.statusPill"),
                                ) {
                                    Box(
                                        modifier = Modifier
                                            .size(8.dp)
                                            .clip(CircleShape)
                                            .background(pillColor),
                                    )
                                    Text(
                                        text = pillLabel,
                                        style = MaterialTheme.typography.labelMedium,
                                        fontWeight = FontWeight.SemiBold,
                                        color = pillColor,
                                    )
                                }
                                Text(
                                    text = "Segment ${uiState.activeChunkIndex + 1} · 5m chunks",
                                    style = MaterialTheme.typography.labelSmall,
                                    color = PocketColors.TextDim,
                                )
                            }

                            Text(
                                text = uiState.formattedElapsedTotal,
                                fontSize = 40.sp,
                                fontFamily = FontFamily.Monospace,
                                fontWeight = FontWeight.SemiBold,
                                color = PocketColors.Text,
                                modifier = Modifier.testTag("meetingRecorder.elapsedTimer"),
                            )

                            // Waveform bars
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .height(36.dp),
                                horizontalArrangement = Arrangement.spacedBy(3.dp, Alignment.CenterHorizontally),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                uiState.meterSamples.forEach { sample ->
                                    val barHeight = (sample.coerceIn(0.08, 1.0) * 34.0).dp
                                    Box(
                                        modifier = Modifier
                                            .width(5.dp)
                                            .height(barHeight)
                                            .clip(RoundedCornerShape(3.dp))
                                            .background(
                                                if (uiState.isRecording) {
                                                    PocketColors.Danger.copy(alpha = 0.85f)
                                                } else {
                                                    PocketColors.BorderStrong
                                                },
                                            ),
                                    )
                                }
                            }

                            uiState.activeSession?.let { active ->
                                Text(
                                    text = active.title,
                                    style = MaterialTheme.typography.bodyMedium,
                                    fontWeight = FontWeight.Medium,
                                    color = PocketColors.TextDim,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                if (profile != null && active.profileId != profile.id) {
                                    Text(
                                        text = "Started on another server — stopping saves segments locally until you switch back.",
                                        style = MaterialTheme.typography.bodySmall,
                                        color = PocketColors.Warn,
                                        textAlign = TextAlign.Center,
                                    )
                                }
                            }

                            // Controls Row
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                when {
                                    uiState.isRecording -> {
                                        OutlinedButton(
                                            onClick = {
                                                hapticsManager.trigger(NativeHapticStyle.LIGHT, isLocked = appLockState.isLocked)
                                                coordinator.pauseRecording()
                                            },
                                            shape = RoundedCornerShape(12.dp),
                                            modifier = Modifier
                                                .weight(1f)
                                                .testTag("meetingRecorder.pauseButton"),
                                        ) {
                                            Icon(Icons.Rounded.Pause, contentDescription = null, modifier = Modifier.size(18.dp))
                                            Spacer(Modifier.width(6.dp))
                                            Text("Pause")
                                        }

                                        val matchesServer = uiState.activeSession?.profileId == profile?.id
                                        Button(
                                            onClick = {
                                                hapticsManager.trigger(NativeHapticStyle.MEDIUM, isLocked = appLockState.isLocked)
                                                coordinator.stopRecording(autoUpload = matchesServer)
                                            },
                                            shape = RoundedCornerShape(12.dp),
                                            colors = ButtonDefaults.buttonColors(
                                                containerColor = PocketColors.Accent,
                                                contentColor = PocketColors.OnAccent,
                                            ),
                                            modifier = Modifier
                                                .weight(1f)
                                                .testTag("meetingRecorder.stopButton"),
                                        ) {
                                            Icon(Icons.Rounded.Stop, contentDescription = null, modifier = Modifier.size(18.dp))
                                            Spacer(Modifier.width(6.dp))
                                            Text(if (matchesServer) "Stop & Ingest" else "Stop & Save")
                                        }
                                    }

                                    uiState.isPaused -> {
                                        Button(
                                            onClick = {
                                                hapticsManager.trigger(NativeHapticStyle.LIGHT, isLocked = appLockState.isLocked)
                                                coordinator.resumeRecording()
                                            },
                                            enabled = !appLockState.isLocked,
                                            shape = RoundedCornerShape(12.dp),
                                            colors = ButtonDefaults.buttonColors(
                                                containerColor = PocketColors.Danger,
                                                contentColor = PocketColors.OnAccent,
                                            ),
                                            modifier = Modifier
                                                .weight(1f)
                                                .testTag("meetingRecorder.resumeButton"),
                                        ) {
                                            Icon(Icons.Rounded.Mic, contentDescription = null, modifier = Modifier.size(18.dp))
                                            Spacer(Modifier.width(6.dp))
                                            Text("Resume")
                                        }

                                        val matchesServer = uiState.activeSession?.profileId == profile?.id
                                        OutlinedButton(
                                            onClick = {
                                                hapticsManager.trigger(NativeHapticStyle.MEDIUM, isLocked = appLockState.isLocked)
                                                coordinator.stopRecording(autoUpload = matchesServer)
                                            },
                                            shape = RoundedCornerShape(12.dp),
                                            modifier = Modifier
                                                .weight(1f)
                                                .testTag("meetingRecorder.finishButton"),
                                        ) {
                                            Icon(Icons.Rounded.CheckCircle, contentDescription = null, modifier = Modifier.size(18.dp))
                                            Spacer(Modifier.width(6.dp))
                                            Text(if (matchesServer) "Finish" else "Finish & Save")
                                        }

                                        IconButton(
                                            onClick = { confirmDiscardActive = true },
                                            modifier = Modifier.testTag("meetingRecorder.discardActiveButton"),
                                        ) {
                                            Icon(
                                                Icons.Rounded.DeleteOutline,
                                                contentDescription = "Discard active recording",
                                                tint = PocketColors.Danger,
                                            )
                                        }
                                    }

                                    else -> {
                                        Button(
                                            onClick = {
                                                hapticsManager.trigger(NativeHapticStyle.MEDIUM, isLocked = appLockState.isLocked)
                                                requestPermissionsAndStart()
                                            },
                                            enabled = !appLockState.isLocked && profile != null,
                                            shape = RoundedCornerShape(12.dp),
                                            colors = ButtonDefaults.buttonColors(
                                                containerColor = PocketColors.Danger,
                                                contentColor = PocketColors.OnAccent,
                                            ),
                                            modifier = Modifier
                                                .fillMaxWidth()
                                                .height(48.dp)
                                                .testTag("meetingRecorder.startButton"),
                                        ) {
                                            Icon(Icons.Rounded.FiberManualRecord, contentDescription = null, modifier = Modifier.size(18.dp))
                                            Spacer(Modifier.width(8.dp))
                                            Text("Start Meeting Recording", fontWeight = FontWeight.SemiBold)
                                        }
                                    }
                                }
                            }

                            uiState.lastStatusMessage?.let { status ->
                                val statusColor = when {
                                    uiState.isPausedByFocusLoss -> PocketColors.Danger
                                    uiState.isPausedByInterruption -> PocketColors.Warn
                                    else -> PocketColors.Ok
                                }
                                Text(
                                    text = status,
                                    style = MaterialTheme.typography.bodySmall,
                                    color = statusColor,
                                    textAlign = TextAlign.Center,
                                    modifier = Modifier.testTag("meetingRecorder.statusMessage"),
                                )
                            }

                            uiState.lastErrorMessage?.let { err ->
                                Text(
                                    text = err,
                                    style = MaterialTheme.typography.bodySmall,
                                    color = PocketColors.Danger,
                                    textAlign = TextAlign.Center,
                                    modifier = Modifier.testTag("meetingRecorder.errorMessage"),
                                )
                            }
                        }
                    }

                    // 2. Notes Auto-Ingest Configuration (when idle)
                    if (!uiState.isRecording && !uiState.isPaused) {
                        SectionLabel("NOTES AUTO-INGEST")
                        Surface(
                            shape = RoundedCornerShape(16.dp),
                            color = PocketColors.Background,
                            border = BorderStroke(1.dp, PocketColors.Border),
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Column(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(16.dp),
                                verticalArrangement = Arrangement.spacedBy(12.dp),
                            ) {
                                OutlinedTextField(
                                    value = titleText,
                                    onValueChange = { titleText = it.take(MeetingRecorderLimits.MAX_TITLE_CODE_POINTS) },
                                    label = { Text("Title (e.g. Weekly Architecture Sync)") },
                                    singleLine = true,
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .testTag("meetingRecorder.titleField"),
                                )

                                Text(
                                    text = "Save Transcript To",
                                    style = MaterialTheme.typography.labelMedium,
                                    color = PocketColors.TextDim,
                                )
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .horizontalScroll(rememberScrollState()),
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    MeetingNotesDestination.entries.forEach { dest ->
                                        val icon = when (dest) {
                                            MeetingNotesDestination.DAILY_NOTE -> Icons.Rounded.CalendarToday
                                            MeetingNotesDestination.INBOX_NOTE -> Icons.Rounded.Inbox
                                            MeetingNotesDestination.KNOWLEDGE_RAW -> Icons.AutoMirrored.Rounded.LibraryBooks
                                        }
                                        FilterChip(
                                            selected = destination == dest,
                                            onClick = { destination = dest },
                                            label = { Text(dest.displayName) },
                                            leadingIcon = { Icon(icon, contentDescription = null, modifier = Modifier.size(16.dp)) },
                                            colors = FilterChipDefaults.filterChipColors(
                                                selectedContainerColor = PocketColors.Accent.copy(alpha = 0.14f),
                                                selectedLabelColor = PocketColors.Accent,
                                                selectedLeadingIconColor = PocketColors.Accent,
                                            ),
                                            modifier = Modifier.testTag("meetingRecorder.dest.${dest.wireValue}"),
                                        )
                                    }
                                }

                                // Hub Host Selector
                                if (profile?.kind == ServerKind.HUB && hosts.isNotEmpty()) {
                                    Box(modifier = Modifier.fillMaxWidth()) {
                                        val selectedHostLabel = hosts.firstOrNull { it.hostId == selectedHostId }?.label
                                            ?: hosts.first().label
                                        PickerRow(
                                            label = "Host",
                                            value = selectedHostLabel,
                                            onClick = { hostMenuExpanded = true },
                                            testTag = "meetingRecorder.hostPicker",
                                        )
                                        DropdownMenu(
                                            expanded = hostMenuExpanded,
                                            onDismissRequest = { hostMenuExpanded = false },
                                        ) {
                                            hosts.forEach { host ->
                                                DropdownMenuItem(
                                                    text = { Text(host.label) },
                                                    onClick = {
                                                        selectedHostId = host.hostId
                                                        hostMenuExpanded = false
                                                    },
                                                )
                                            }
                                        }
                                    }
                                }

                                // Notes Vault Selector
                                if (availableVaults.isNotEmpty()) {
                                    Box(modifier = Modifier.fillMaxWidth()) {
                                        PickerRow(
                                            label = "Notes Vault",
                                            value = selectedVaultName ?: availableVaults.first().name,
                                            onClick = { vaultMenuExpanded = true },
                                            testTag = "meetingRecorder.vaultPicker",
                                        )
                                        DropdownMenu(
                                            expanded = vaultMenuExpanded,
                                            onDismissRequest = { vaultMenuExpanded = false },
                                        ) {
                                            availableVaults.forEach { vault ->
                                                DropdownMenuItem(
                                                    text = { Text(vault.name) },
                                                    onClick = {
                                                        selectedVaultId = vault.id
                                                        vaultMenuExpanded = false
                                                    },
                                                )
                                            }
                                        }
                                    }
                                } else {
                                    Text(
                                        text = "No cached Notes vault yet — open PocketAgent while online to load your vaults.",
                                        style = MaterialTheme.typography.bodySmall,
                                        color = PocketColors.TextDim,
                                    )
                                }

                                HorizontalDivider(color = PocketColors.Border)

                                // Follow-up Pocket Agent Toggle
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                                ) {
                                    Column(modifier = Modifier.weight(1f)) {
                                        Row(
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                                        ) {
                                            Icon(
                                                Icons.Rounded.AutoAwesome,
                                                contentDescription = null,
                                                tint = PocketColors.Accent,
                                                modifier = Modifier.size(16.dp),
                                            )
                                            Text(
                                                text = "Summarize & Extract Action Items",
                                                style = MaterialTheme.typography.bodyMedium,
                                                fontWeight = FontWeight.Medium,
                                                color = PocketColors.Text,
                                            )
                                        }
                                        Text(
                                            text = "Starts a Pocket Agent turn on this vault after upload (never auto-approves edits).",
                                            style = MaterialTheme.typography.bodySmall,
                                            color = PocketColors.TextDim,
                                        )
                                    }
                                    Switch(
                                        checked = triggerFollowUpAgent,
                                        onCheckedChange = { triggerFollowUpAgent = it },
                                        colors = SwitchDefaults.colors(checkedTrackColor = PocketColors.Accent),
                                        modifier = Modifier.testTag("meetingRecorder.followUpToggle"),
                                    )
                                }

                                if (triggerFollowUpAgent) {
                                    if (availableBots.isNotEmpty()) {
                                        Box(modifier = Modifier.fillMaxWidth()) {
                                            val botLabel = availableBots.firstOrNull { it.workspaceId == selectedBotWorkspaceId }?.displayName
                                                ?: "Default Pocket Agent"
                                            PickerRow(
                                                label = "Pocket Agent",
                                                value = botLabel,
                                                onClick = { botMenuExpanded = true },
                                                testTag = "meetingRecorder.agentPicker",
                                            )
                                            DropdownMenu(
                                                expanded = botMenuExpanded,
                                                onDismissRequest = { botMenuExpanded = false },
                                            ) {
                                                DropdownMenuItem(
                                                    text = { Text("Default Pocket Agent") },
                                                    onClick = {
                                                        selectedBotWorkspaceId = ""
                                                        botMenuExpanded = false
                                                    },
                                                )
                                                availableBots.forEach { bot ->
                                                    DropdownMenuItem(
                                                        text = { Text(bot.displayName) },
                                                        onClick = {
                                                            selectedBotWorkspaceId = bot.workspaceId
                                                            botMenuExpanded = false
                                                        },
                                                    )
                                                }
                                            }
                                        }
                                    }

                                    OutlinedTextField(
                                        value = followUpPromptText,
                                        onValueChange = { followUpPromptText = it.take(MeetingRecorderLimits.MAX_FOLLOW_UP_PROMPT_CODE_POINTS) },
                                        label = { Text("Follow-up prompt") },
                                        minLines = 2,
                                        maxLines = 4,
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .testTag("meetingRecorder.followUpPromptField"),
                                    )
                                }
                            }
                        }
                    }

                    // 3. Pending & Failed Recordings
                    if (pendingSessions.isNotEmpty()) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            SectionLabel("PENDING RECORDINGS (${pendingSessions.size})")
                            if (pendingSessions.size > 1 && uiState.uploadingSessionIds.isEmpty()) {
                                TextButton(
                                    onClick = {
                                        coroutineScope.launch {
                                            coordinator.uploadAllPendingForActiveProfile()
                                        }
                                    },
                                    enabled = !appLockState.isLocked,
                                    modifier = Modifier.testTag("meetingRecorder.uploadAllButton"),
                                ) {
                                    Text("Upload All", color = PocketColors.Accent, fontWeight = FontWeight.SemiBold)
                                }
                            }
                        }

                        pendingSessions.forEach { session ->
                            val stitchedTranscript = remember(session.chunks) {
                                session.chunks
                                    .sortedBy { it.index }
                                    .mapNotNull { it.transcriptText?.trim()?.takeIf { t -> t.isNotEmpty() } }
                                    .joinToString("\n\n")
                            }
                            PendingMeetingSessionCard(
                                session = session,
                                isUploading = session.id in uiState.uploadingSessionIds,
                                progress = uiState.uploadProgressBySession[session.id],
                                isLocked = appLockState.isLocked,
                                showSummarizeAction = showSummarizeAction &&
                                    onSummarizeVoiceNote != null &&
                                    stitchedTranscript.length >= OnDeviceSummaryConfig.MIN_INPUT_CHARS,
                                onSummarize = {
                                    hapticsManager.trigger(NativeHapticStyle.LIGHT, isLocked = appLockState.isLocked)
                                    onSummarizeVoiceNote?.invoke(stitchedTranscript, session.title)
                                },
                                onRetry = {
                                    coroutineScope.launch {
                                        coordinator.uploadSessionNow(session.id, profile)
                                    }
                                },
                                onExport = { shareExportAudio(session) },
                                onDelete = { confirmDeleteSession = session },
                            )
                        }
                    }

                    // 4. Detached Recordings (Removed / Origin-Changed Servers)
                    if (detachedSessions.isNotEmpty()) {
                        SectionLabel("PREVIOUS SERVER RECORDINGS (${detachedSessions.size})")
                        Text(
                            text = "These recordings belong to a removed server or a server whose URL origin changed. They are never uploaded to a different server — export the audio or delete explicitly.",
                            style = MaterialTheme.typography.bodySmall,
                            color = PocketColors.TextDim,
                        )
                        detachedSessions.forEach { session ->
                            DetachedMeetingSessionCard(
                                session = session,
                                isLocked = appLockState.isLocked,
                                onExport = { shareExportAudio(session) },
                                onDelete = { confirmDeleteSession = session },
                            )
                        }
                    }

                    // 5. Privacy Disclosure
                    Surface(
                        shape = RoundedCornerShape(14.dp),
                        color = PocketColors.Background,
                        border = BorderStroke(1.dp, PocketColors.Border),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text(
                            text = "Audio segments are written sequentially in app-private encrypted storage excluded from Android Auto Backup and AppSearch, survive screen-off and process restarts, and are deleted immediately once server upload is confirmed or when you discard a recording.",
                            style = MaterialTheme.typography.bodySmall,
                            color = PocketColors.TextDim,
                            modifier = Modifier.padding(14.dp),
                        )
                    }
                }
            }
        }
    }

    if (confirmDiscardActive) {
        AlertDialog(
            onDismissRequest = { confirmDiscardActive = false },
            title = { Text("Discard active recording?") },
            text = { Text("This stops recording and permanently deletes all locally staged audio segments for this session.") },
            confirmButton = {
                TextButton(
                    onClick = {
                        confirmDiscardActive = false
                        coordinator.discardActiveRecording()
                    },
                ) {
                    Text("Discard & Delete Audio", color = PocketColors.Danger, fontWeight = FontWeight.SemiBold)
                }
            },
            dismissButton = {
                TextButton(onClick = { confirmDiscardActive = false }) {
                    Text("Cancel")
                }
            },
        )
    }

    confirmDeleteSession?.let { target ->
        AlertDialog(
            onDismissRequest = { confirmDeleteSession = null },
            title = { Text("Delete staged recording?") },
            text = {
                Text("All local audio segments for \"${target.title}\" will be deleted immediately.")
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        confirmDeleteSession = null
                        coordinator.discardPendingSession(target.id)
                    },
                ) {
                    Text("Delete Audio", color = PocketColors.Danger, fontWeight = FontWeight.SemiBold)
                }
            },
            dismissButton = {
                TextButton(onClick = { confirmDeleteSession = null }) {
                    Text("Cancel")
                }
            },
        )
    }
}

@Composable
private fun SectionLabel(text: String) {
    Text(
        text = text,
        style = MaterialTheme.typography.labelSmall,
        fontWeight = FontWeight.SemiBold,
        color = PocketColors.TextDim,
        modifier = Modifier.padding(horizontal = 4.dp),
    )
}

@Composable
private fun PickerRow(
    label: String,
    value: String,
    onClick: () -> Unit,
    testTag: String,
) {
    Surface(
        shape = RoundedCornerShape(12.dp),
        color = PocketColors.Elevated,
        border = BorderStroke(1.dp, PocketColors.Border),
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onClick)
            .testTag(testTag),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 12.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Column(modifier = Modifier.weight(1f)) {
                Text(label, style = MaterialTheme.typography.labelSmall, color = PocketColors.TextDim)
                Text(
                    value,
                    style = MaterialTheme.typography.bodyMedium,
                    fontWeight = FontWeight.Medium,
                    color = PocketColors.Text,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            Icon(Icons.Rounded.KeyboardArrowDown, contentDescription = null, tint = PocketColors.TextDim)
        }
    }
}

@Composable
private fun PendingMeetingSessionCard(
    session: MeetingRecordingSession,
    isUploading: Boolean,
    progress: MeetingUploadProgress?,
    isLocked: Boolean,
    showSummarizeAction: Boolean = false,
    onSummarize: (() -> Unit)? = null,
    onRetry: () -> Unit,
    onExport: () -> Unit,
    onDelete: () -> Unit,
) {
    val sizeMb = String.format(Locale.US, "%.1f", session.totalByteCount / (1024.0 * 1024.0))
    val segLabel = "${session.chunks.size} segment${if (session.chunks.size == 1) "" else "s"}"
    Surface(
        shape = RoundedCornerShape(14.dp),
        color = PocketColors.Background,
        border = BorderStroke(1.dp, PocketColors.Border),
        modifier = Modifier
            .fillMaxWidth()
            .testTag("meetingRecorder.pending.${session.id}"),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.Top,
            ) {
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = session.title,
                        style = MaterialTheme.typography.bodyMedium,
                        fontWeight = FontWeight.SemiBold,
                        color = PocketColors.Text,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Text(
                        text = "${MeetingTranscriptStitcher.formatHumanDuration(session.totalDurationSeconds)} · $segLabel · $sizeMb MB",
                        style = MaterialTheme.typography.bodySmall,
                        color = PocketColors.TextDim,
                    )
                }
                Spacer(Modifier.width(8.dp))
                Surface(
                    shape = RoundedCornerShape(999.dp),
                    color = PocketColors.Elevated,
                ) {
                    Text(
                        text = session.destination.displayName,
                        style = MaterialTheme.typography.labelSmall,
                        color = PocketColors.TextDim,
                        modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp),
                    )
                }
            }

            if (isUploading) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp, color = PocketColors.Accent)
                    val label = if (progress != null) {
                        "Transcribing segment ${minOf(progress.completed + 1, progress.total)} of ${progress.total}…"
                    } else {
                        "Uploading & ingesting transcript…"
                    }
                    Text(label, style = MaterialTheme.typography.bodySmall, color = PocketColors.Accent)
                }
            } else if (!session.lastError.isNullOrBlank()) {
                Text(
                    text = session.lastError!!,
                    style = MaterialTheme.typography.bodySmall,
                    color = PocketColors.Danger,
                    maxLines = 3,
                    overflow = TextOverflow.Ellipsis,
                )
            } else if (session.transcribedChunkCount > 0) {
                Text(
                    text = "${session.transcribedChunkCount}/${session.chunks.size} segments already transcribed — retry resumes from next segment.",
                    style = MaterialTheme.typography.bodySmall,
                    color = PocketColors.TextDim,
                )
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Button(
                    onClick = onRetry,
                    enabled = !isUploading && !isLocked,
                    shape = RoundedCornerShape(10.dp),
                    colors = ButtonDefaults.buttonColors(
                        containerColor = PocketColors.Accent,
                        contentColor = PocketColors.OnAccent,
                    ),
                    modifier = Modifier.testTag("meetingRecorder.retry.${session.id}"),
                ) {
                    Icon(Icons.Rounded.Refresh, contentDescription = null, modifier = Modifier.size(16.dp))
                    Spacer(Modifier.width(4.dp))
                    Text("Retry", style = MaterialTheme.typography.labelMedium)
                }

                OutlinedButton(
                    onClick = onExport,
                    enabled = !isUploading && !isLocked,
                    shape = RoundedCornerShape(10.dp),
                    modifier = Modifier.testTag("meetingRecorder.export.${session.id}"),
                ) {
                    Icon(Icons.Rounded.Share, contentDescription = null, modifier = Modifier.size(16.dp))
                    Spacer(Modifier.width(4.dp))
                    Text("Export", style = MaterialTheme.typography.labelMedium)
                }

                if (showSummarizeAction && onSummarize != null) {
                    OutlinedButton(
                        onClick = onSummarize,
                        enabled = !isUploading && !isLocked,
                        shape = RoundedCornerShape(10.dp),
                        border = BorderStroke(1.dp, PocketColors.Accent.copy(alpha = 0.55f)),
                        modifier = Modifier.testTag("meetingRecorder.summarize.${session.id}"),
                    ) {
                        Icon(
                            Icons.Rounded.AutoAwesome,
                            contentDescription = null,
                            tint = PocketColors.Accent,
                            modifier = Modifier.size(16.dp),
                        )
                        Spacer(Modifier.width(4.dp))
                        Text("Summarize", style = MaterialTheme.typography.labelMedium, color = PocketColors.Accent)
                    }
                }

                Spacer(Modifier.weight(1f))

                IconButton(
                    onClick = onDelete,
                    enabled = !isUploading && !isLocked,
                    modifier = Modifier.testTag("meetingRecorder.delete.${session.id}"),
                ) {
                    Icon(Icons.Rounded.DeleteOutline, contentDescription = "Delete ${session.title}", tint = PocketColors.Danger)
                }
            }
        }
    }
}

@Composable
private fun DetachedMeetingSessionCard(
    session: MeetingRecordingSession,
    isLocked: Boolean,
    onExport: () -> Unit,
    onDelete: () -> Unit,
) {
    val sizeMb = String.format(Locale.US, "%.1f", session.totalByteCount / (1024.0 * 1024.0))
    val originLabel = session.serverLabel ?: session.originSerialized ?: "Previous server"
    Surface(
        shape = RoundedCornerShape(14.dp),
        color = PocketColors.Background,
        border = BorderStroke(1.dp, PocketColors.Border),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.Top,
            ) {
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = session.title,
                        style = MaterialTheme.typography.bodyMedium,
                        fontWeight = FontWeight.SemiBold,
                        color = PocketColors.Text,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Text(
                        text = "${MeetingTranscriptStitcher.formatHumanDuration(session.totalDurationSeconds)} · ${session.chunks.size} segments · $sizeMb MB",
                        style = MaterialTheme.typography.bodySmall,
                        color = PocketColors.TextDim,
                    )
                }
                Spacer(Modifier.width(8.dp))
                Surface(
                    shape = RoundedCornerShape(999.dp),
                    color = PocketColors.Warn.copy(alpha = 0.14f),
                ) {
                    Text(
                        text = originLabel,
                        style = MaterialTheme.typography.labelSmall,
                        color = PocketColors.Warn,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp),
                    )
                }
            }

            session.detachedFromServerReason?.let { reason ->
                Text(reason, style = MaterialTheme.typography.bodySmall, color = PocketColors.TextDim)
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                OutlinedButton(
                    onClick = onExport,
                    enabled = !isLocked,
                    shape = RoundedCornerShape(10.dp),
                ) {
                    Icon(Icons.Rounded.Share, contentDescription = null, modifier = Modifier.size(16.dp))
                    Spacer(Modifier.width(4.dp))
                    Text("Export Audio", style = MaterialTheme.typography.labelMedium)
                }
                OutlinedButton(
                    onClick = onDelete,
                    enabled = !isLocked,
                    shape = RoundedCornerShape(10.dp),
                ) {
                    Icon(Icons.Rounded.DeleteOutline, contentDescription = null, modifier = Modifier.size(16.dp), tint = PocketColors.Danger)
                    Spacer(Modifier.width(4.dp))
                    Text("Discard", color = PocketColors.Danger, style = MaterialTheme.typography.labelMedium)
                }
            }
        }
    }
}
