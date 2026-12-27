package com.shifamily.pocketagent.capture

import android.content.Intent
import android.os.Bundle
import android.view.WindowManager
import android.widget.Toast
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.appcompat.app.AppCompatActivity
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
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.AttachFile
import androidx.compose.material.icons.rounded.AutoAwesome
import androidx.compose.material.icons.rounded.CalendarToday
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.Inbox
import androidx.compose.material.icons.rounded.Link
import androidx.compose.material.icons.rounded.WarningAmber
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
import androidx.compose.material3.Text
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
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import com.shifamily.pocketagent.MainActivity
import com.shifamily.pocketagent.PocketAgentApplication
import com.shifamily.pocketagent.core.AppLockPolicy
import com.shifamily.pocketagent.core.CaptureDestination
import com.shifamily.pocketagent.core.CaptureDestinationPolicy
import com.shifamily.pocketagent.core.CaptureDraft
import com.shifamily.pocketagent.core.CaptureHostOption
import com.shifamily.pocketagent.core.CaptureSubmissionInput
import com.shifamily.pocketagent.core.CaptureSubmissionValidation
import com.shifamily.pocketagent.core.CaptureVaultOption
import com.shifamily.pocketagent.core.EnqueueCaptureResult
import com.shifamily.pocketagent.core.ServerKind
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.ui.screens.LockScreenOverlay
import com.shifamily.pocketagent.ui.theme.PocketAgentTheme
import com.shifamily.pocketagent.ui.theme.PocketColors
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

/**
 * System-wide Android Share Sheet capture Activity (`ACTION_SEND` / `ACTION_SEND_MULTIPLE`)
 * for plain text, URLs, images, and PDFs (PA-372).
 *
 * Runs directly in `:app` (no extension process or App Group IPC required), enforces
 * App Lock + `FLAG_SECURE`, persists captures atomically into [OfflineCaptureQueueStore],
 * and schedules WorkManager (`NetworkType.CONNECTED`) for guaranteed background upload even
 * after app kill or device reboot.
 */
class ShareCaptureActivity : AppCompatActivity() {

    private val incomingIntentState = mutableStateOf<Intent?>(null)

    private val app: PocketAgentApplication
        get() = application as PocketAgentApplication

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)

        // Never let an external Share target entry ride on an in-flight expected-external-activity lease.
        app.appLockManager.onUnexpectedExternalIntent()
        incomingIntentState.value = intent
        applyFlagSecure(app.appLockManager.uiState.value.shouldSetFlagSecure)

        lifecycleScope.launch {
            repeatOnLifecycle(Lifecycle.State.STARTED) {
                app.appLockManager.uiState.collect { state ->
                    applyFlagSecure(state.shouldSetFlagSecure)
                }
            }
        }

        setContent {
            PocketAgentTheme {
                ShareCaptureRoot(
                    activity = this,
                    app = app,
                    shareIntent = incomingIntentState.value,
                    onOpenMainApp = {
                        startActivity(
                            Intent(this, MainActivity::class.java).apply {
                                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
                            },
                        )
                        finish()
                    },
                    onDone = { toastMessage ->
                        if (toastMessage != null) {
                            Toast.makeText(applicationContext, toastMessage, Toast.LENGTH_SHORT).show()
                        }
                        finish()
                    },
                )
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        app.appLockManager.onUnexpectedExternalIntent()
        incomingIntentState.value = intent
    }

    override fun onResume() {
        super.onResume()
        app.appLockManager.onActivityResumed()
        applyFlagSecure(app.appLockManager.uiState.value.shouldSetFlagSecure)
    }

    override fun onUserLeaveHint() {
        super.onUserLeaveHint()
        if (AppLockPolicy.shouldLockOnBackground(app.appLockManager.isEnabled)) {
            applyFlagSecure(true)
        }
    }

    private fun applyFlagSecure(secure: Boolean) {
        if (secure) {
            window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        } else {
            window.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
        }
    }
}

@Composable
private fun ShareCaptureRoot(
    activity: AppCompatActivity,
    app: PocketAgentApplication,
    shareIntent: Intent?,
    onOpenMainApp: () -> Unit,
    onDone: (toastMessage: String?) -> Unit,
) {
    val storeSnapshot by app.serverStore.state.collectAsState()
    val appLockState by app.appLockManager.uiState.collectAsState()
    val scope = rememberCoroutineScope()

    var parsing by remember { mutableStateOf(true) }
    var parsedIntent by remember { mutableStateOf<ParsedShareIntent?>(null) }
    var selectedProfileId by remember(storeSnapshot.activeProfileId) {
        mutableStateOf(storeSnapshot.activeProfileId)
    }
    var destination by remember { mutableStateOf(CaptureDestination.DAILY_NOTE) }
    var urlText by remember { mutableStateOf("") }
    var titleText by remember { mutableStateOf("") }
    var noteText by remember { mutableStateOf("") }
    var attachments by remember { mutableStateOf<List<StagedShareAttachment>>(emptyList()) }
    var extractionWarnings by remember { mutableStateOf<List<String>>(emptyList()) }

    var hosts by remember { mutableStateOf<List<CaptureHostOption>>(emptyList()) }
    var selectedHostId by remember { mutableStateOf<String?>(null) }
    var vaults by remember { mutableStateOf<List<CaptureVaultOption>>(emptyList()) }
    var selectedVaultId by remember { mutableStateOf<String?>(null) }
    var loadingTargets by remember { mutableStateOf(false) }

    var submitting by remember { mutableStateOf(false) }
    var submitError by remember { mutableStateOf<String?>(null) }
    var didAutoPromptUnlock by remember { mutableStateOf(false) }

    val selectedProfile: ServerProfile? = storeSnapshot.profiles.firstOrNull { it.id == selectedProfileId }
        ?: storeSnapshot.activeProfile

    // Prompt biometric unlock immediately if Share Sheet opens while App Lock is engaged.
    LaunchedEffect(appLockState.isLocked) {
        if (appLockState.isLocked) {
            if (!didAutoPromptUnlock) {
                didAutoPromptUnlock = true
                app.appLockManager.requestUnlock(activity)
            }
        } else {
            didAutoPromptUnlock = false
        }
    }

    // Parse incoming ACTION_SEND / ACTION_SEND_MULTIPLE intent once unlocked.
    LaunchedEffect(shareIntent, appLockState.isLocked) {
        if (appLockState.isLocked) return@LaunchedEffect
        parsing = true
        val parsed = ShareIntentParser.parse(activity.applicationContext, shareIntent)
        parsedIntent = parsed
        destination = parsed.payload.suggestedDestination
        urlText = parsed.payload.urlString.orEmpty()
        titleText = parsed.payload.title.orEmpty()
        noteText = parsed.payload.text
        attachments = parsed.attachments
        extractionWarnings = parsed.warnings
        parsing = false
    }

    // Load Hub hosts + Notes vaults for the selected profile (cached fallback when offline).
    LaunchedEffect(selectedProfile?.id, appLockState.isLocked) {
        val profile = selectedProfile
        if (profile == null || appLockState.isLocked) {
            hosts = emptyList()
            selectedHostId = null
            vaults = emptyList()
            selectedVaultId = null
            return@LaunchedEffect
        }
        loadingTargets = true
        val cached = app.captureQueueCoordinator.metadataCache.get(profile.id)
        if (profile.kind == ServerKind.HUB) {
            val loadedHosts = app.captureQueueCoordinator.loadHubHosts(profile)
            hosts = loadedHosts
            val resolvedHost = cached.lastHostId?.takeIf { id -> loadedHosts.any { it.hostId == id } }
                ?: loadedHosts.firstOrNull { it.online }?.hostId
                ?: loadedHosts.firstOrNull()?.hostId
            selectedHostId = resolvedHost
            val loadedVaults = if (resolvedHost != null) {
                app.captureQueueCoordinator.loadVaults(profile, resolvedHost)
            } else {
                emptyList()
            }
            vaults = loadedVaults
            val preferredVault = cached.lastVaultIdByHostKey[resolvedHost.orEmpty()]
                ?.takeIf { id -> loadedVaults.any { it.id == id } }
                ?: loadedVaults.firstOrNull()?.id
            selectedVaultId = preferredVault
        } else {
            hosts = emptyList()
            selectedHostId = null
            val loadedVaults = app.captureQueueCoordinator.loadVaults(profile, hostId = null)
            vaults = loadedVaults
            val preferredVault = cached.lastVaultIdByHostKey[""]
                ?.takeIf { id -> loadedVaults.any { it.id == id } }
                ?: loadedVaults.firstOrNull()?.id
            selectedVaultId = preferredVault
        }
        loadingTargets = false
    }

    // Reload vaults when Hub host selection changes.
    LaunchedEffect(selectedProfile?.id, selectedHostId, appLockState.isLocked) {
        val profile = selectedProfile
        if (profile == null || profile.kind != ServerKind.HUB || appLockState.isLocked) return@LaunchedEffect
        val hostId = selectedHostId ?: return@LaunchedEffect
        loadingTargets = true
        val cached = app.captureQueueCoordinator.metadataCache.get(profile.id)
        val loadedVaults = app.captureQueueCoordinator.loadVaults(profile, hostId)
        vaults = loadedVaults
        selectedVaultId = cached.lastVaultIdByHostKey[hostId]?.takeIf { id -> loadedVaults.any { it.id == id } }
            ?: loadedVaults.firstOrNull()?.id
        loadingTargets = false
    }

    val validation = remember(
        destination,
        appLockState.isLocked,
        selectedProfile,
        selectedVaultId,
        urlText,
        noteText,
        titleText,
        attachments,
    ) {
        CaptureDestinationPolicy.validate(
            CaptureSubmissionInput(
                destination = destination,
                isLocked = appLockState.isLocked,
                hasServerProfile = selectedProfile != null,
                hasVault = selectedVaultId != null,
                urlText = urlText,
                noteText = noteText,
                titleText = titleText,
                attachments = attachments.map { it.input },
            ),
        )
    }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(Color.Black.copy(alpha = 0.42f))
            .clickable(enabled = !submitting && !appLockState.isLocked) { onDone(null) }
            .statusBarsPadding()
            .navigationBarsPadding()
            .imePadding(),
        contentAlignment = Alignment.BottomCenter,
    ) {
        if (!appLockState.isLocked) {
            Surface(
                shape = RoundedCornerShape(topStart = 22.dp, topEnd = 22.dp),
                color = PocketColors.Background,
                contentColor = PocketColors.Text,
                tonalElevation = 2.dp,
                modifier = Modifier
                    .fillMaxWidth()
                    .widthIn(max = 560.dp)
                    .clickable(enabled = false) {}
                    .testTag("share.sheet"),
            ) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .verticalScroll(rememberScrollState())
                        .padding(horizontal = 18.dp, vertical = 16.dp),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    // Header
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Column(modifier = Modifier.weight(1f)) {
                            Text(
                                text = "Save to PocketAgent",
                                style = MaterialTheme.typography.titleMedium,
                                fontWeight = FontWeight.SemiBold,
                                color = PocketColors.Text,
                            )
                            if (selectedProfile != null) {
                                Text(
                                    text = selectedProfile.name,
                                    style = MaterialTheme.typography.labelSmall,
                                    color = PocketColors.TextDim,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.testTag("share.serverName"),
                                )
                            }
                        }
                        IconButton(
                            onClick = { onDone(null) },
                            enabled = !submitting,
                            modifier = Modifier
                                .testTag("share.closeButton")
                                .semantics { contentDescription = "Cancel share capture" },
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.Close,
                                contentDescription = "Cancel",
                                tint = PocketColors.TextDim,
                            )
                        }
                    }

                    HorizontalDivider(color = PocketColors.Border)

                    if (selectedProfile == null) {
                        Text(
                            text = "No PocketAgent server configured yet. Open PocketAgent to connect your server first.",
                            style = MaterialTheme.typography.bodyMedium,
                            color = PocketColors.TextDim,
                        )
                        Button(
                            onClick = onOpenMainApp,
                            colors = ButtonDefaults.buttonColors(
                                containerColor = PocketColors.Accent,
                                contentColor = PocketColors.OnAccent,
                            ),
                            modifier = Modifier
                                .fillMaxWidth()
                                .testTag("share.openAppButton"),
                        ) {
                            Text("Open PocketAgent")
                        }
                    } else if (parsing) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(vertical = 24.dp),
                            horizontalArrangement = Arrangement.Center,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            CircularProgressIndicator(
                                modifier = Modifier.size(20.dp),
                                strokeWidth = 2.dp,
                                color = PocketColors.Accent,
                            )
                            Spacer(modifier = Modifier.width(10.dp))
                            Text(
                                text = "Preparing shared content…",
                                style = MaterialTheme.typography.bodyMedium,
                                color = PocketColors.TextDim,
                            )
                        }
                    } else {
                        // Server picker (only when multiple servers saved)
                        if (storeSnapshot.profiles.size > 1) {
                            CompactDropdownPicker(
                                label = "Server",
                                selectedLabel = selectedProfile.name,
                                options = storeSnapshot.profiles.map { it.id to it.name },
                                onSelect = { selectedProfileId = it },
                                testTag = "share.serverPicker",
                            )
                        }

                        // Destination chips: Notes Clip, Daily Note, Inbox, Pocket Agent
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .horizontalScroll(rememberScrollState()),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            for (dest in CaptureDestination.entries) {
                                val selected = destination == dest
                                val icon = when (dest) {
                                    CaptureDestination.NOTES_CLIP -> Icons.Rounded.Link
                                    CaptureDestination.DAILY_NOTE -> Icons.Rounded.CalendarToday
                                    CaptureDestination.INBOX_NOTE -> Icons.Rounded.Inbox
                                    CaptureDestination.POCKET_AGENT -> Icons.Rounded.AutoAwesome
                                }
                                FilterChip(
                                    selected = selected,
                                    onClick = {
                                        destination = dest
                                        submitError = null
                                    },
                                    label = {
                                        Text(
                                            text = dest.displayName,
                                            style = MaterialTheme.typography.labelMedium,
                                        )
                                    },
                                    leadingIcon = {
                                        Icon(
                                            imageVector = icon,
                                            contentDescription = null,
                                            modifier = Modifier.size(16.dp),
                                        )
                                    },
                                    colors = FilterChipDefaults.filterChipColors(
                                        selectedContainerColor = PocketColors.Accent.copy(alpha = 0.14f),
                                        selectedLabelColor = PocketColors.Accent,
                                        selectedLeadingIconColor = PocketColors.Accent,
                                    ),
                                    modifier = Modifier.testTag("share.dest.${dest.wireValue}"),
                                )
                            }
                        }

                        // Hub host picker
                        if (selectedProfile.kind == ServerKind.HUB && hosts.isNotEmpty()) {
                            val currentHost = hosts.firstOrNull { it.hostId == selectedHostId }
                            CompactDropdownPicker(
                                label = "Host",
                                selectedLabel = currentHost?.let {
                                    if (it.online) it.label else "${it.label} (offline)"
                                } ?: "Select host",
                                options = hosts.map { it.hostId to if (it.online) it.label else "${it.label} (offline)" },
                                onSelect = { selectedHostId = it },
                                testTag = "share.hostPicker",
                            )
                        }

                        // Notes vault picker
                        if (destination.requiresVault) {
                            if (loadingTargets && vaults.isEmpty()) {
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
                                        text = "Loading Notes vaults…",
                                        style = MaterialTheme.typography.bodySmall,
                                        color = PocketColors.TextDim,
                                    )
                                }
                            } else if (vaults.isNotEmpty()) {
                                val currentVault = vaults.firstOrNull { it.id == selectedVaultId }
                                CompactDropdownPicker(
                                    label = "Vault",
                                    selectedLabel = currentVault?.name ?: "Select vault",
                                    options = vaults.map { it.id to it.name },
                                    onSelect = { selectedVaultId = it },
                                    testTag = "share.vaultPicker",
                                )
                            } else {
                                Text(
                                    text = "No Notes vaults available yet. Open PocketAgent while online to load your vaults, or choose Pocket Agent.",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = PocketColors.TextDim,
                                    modifier = Modifier.testTag("share.noVaultsMessage"),
                                )
                            }
                        }

                        // URL field (shown for Notes Clip or whenever a URL was detected)
                        if (destination == CaptureDestination.NOTES_CLIP || urlText.isNotBlank()) {
                            OutlinedTextField(
                                value = urlText,
                                onValueChange = {
                                    urlText = it
                                    submitError = null
                                },
                                label = { Text("URL") },
                                singleLine = true,
                                enabled = !submitting,
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .testTag("share.urlField"),
                            )
                        }

                        // Optional Title field for Inbox or Pocket Agent
                        if (destination == CaptureDestination.INBOX_NOTE || destination == CaptureDestination.POCKET_AGENT) {
                            OutlinedTextField(
                                value = titleText,
                                onValueChange = {
                                    titleText = it
                                    submitError = null
                                },
                                label = {
                                    Text(
                                        if (destination == CaptureDestination.INBOX_NOTE) {
                                            "Note title (optional)"
                                        } else {
                                            "Chat title (optional)"
                                        },
                                    )
                                },
                                singleLine = true,
                                enabled = !submitting,
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .testTag("share.titleField"),
                            )
                        }

                        // Note / Prompt editor
                        OutlinedTextField(
                            value = noteText,
                            onValueChange = {
                                noteText = it
                                submitError = null
                            },
                            label = {
                                Text(
                                    when (destination) {
                                        CaptureDestination.NOTES_CLIP -> "Note (optional)"
                                        CaptureDestination.POCKET_AGENT -> "Message for Pocket Agent"
                                        else -> "Note"
                                    },
                                )
                            },
                            minLines = 2,
                            maxLines = 6,
                            enabled = !submitting,
                            modifier = Modifier
                                .fillMaxWidth()
                                .testTag("share.noteField"),
                        )

                        // Staged attachment chips (images / PDFs)
                        if (attachments.isNotEmpty()) {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .horizontalScroll(rememberScrollState()),
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                attachments.forEach { att ->
                                    Surface(
                                        shape = RoundedCornerShape(10.dp),
                                        color = PocketColors.Elevated,
                                        border = BorderStroke(1.dp, PocketColors.Border),
                                        modifier = Modifier.testTag("share.attachment.${att.input.fileName}"),
                                    ) {
                                        Row(
                                            modifier = Modifier.padding(start = 10.dp, end = 4.dp, top = 6.dp, bottom = 6.dp),
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                                        ) {
                                            Icon(
                                                imageVector = Icons.Rounded.AttachFile,
                                                contentDescription = null,
                                                tint = PocketColors.Accent,
                                                modifier = Modifier.size(16.dp),
                                            )
                                            Column {
                                                Text(
                                                    text = att.input.fileName,
                                                    style = MaterialTheme.typography.labelMedium,
                                                    color = PocketColors.Text,
                                                    maxLines = 1,
                                                    overflow = TextOverflow.Ellipsis,
                                                )
                                                Text(
                                                    text = formatBytes(att.input.safeByteCount),
                                                    style = MaterialTheme.typography.labelSmall,
                                                    color = PocketColors.TextDim,
                                                )
                                            }
                                            IconButton(
                                                onClick = {
                                                    attachments = attachments.filterNot { it.id == att.id }
                                                },
                                                enabled = !submitting,
                                                modifier = Modifier.size(26.dp),
                                            ) {
                                                Icon(
                                                    imageVector = Icons.Rounded.Close,
                                                    contentDescription = "Remove ${att.input.fileName}",
                                                    tint = PocketColors.TextDim,
                                                    modifier = Modifier.size(15.dp),
                                                )
                                            }
                                        }
                                    }
                                }
                            }
                        }

                        // Warnings or validation blockers
                        val blockerMsg = (validation as? CaptureSubmissionValidation.Blocked)?.blocker?.userMessage
                        val displayBanner = submitError ?: blockerMsg ?: extractionWarnings.firstOrNull()
                        if (displayBanner != null) {
                            Surface(
                                shape = RoundedCornerShape(10.dp),
                                color = PocketColors.Elevated,
                                border = BorderStroke(
                                    1.dp,
                                    if (submitError != null || blockerMsg != null) PocketColors.Danger else PocketColors.Border,
                                ),
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .testTag("share.validationBanner"),
                            ) {
                                Row(
                                    modifier = Modifier.padding(10.dp),
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Icon(
                                        imageVector = Icons.Rounded.WarningAmber,
                                        contentDescription = null,
                                        tint = if (submitError != null || blockerMsg != null) PocketColors.Danger else PocketColors.TextDim,
                                        modifier = Modifier.size(18.dp),
                                    )
                                    Text(
                                        text = displayBanner,
                                        style = MaterialTheme.typography.bodySmall,
                                        color = PocketColors.Text,
                                    )
                                }
                            }
                        }

                        // Submit & Cancel buttons
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            OutlinedButton(
                                onClick = { onDone(null) },
                                enabled = !submitting,
                                shape = RoundedCornerShape(10.dp),
                                border = BorderStroke(1.dp, PocketColors.BorderStrong),
                                modifier = Modifier
                                    .weight(1f)
                                    .height(46.dp),
                            ) {
                                Text("Cancel", color = PocketColors.Text)
                            }
                            Button(
                                onClick = {
                                    val readyPlan = (validation as? CaptureSubmissionValidation.Ready)?.plan
                                        ?: return@Button
                                    submitting = true
                                    submitError = null
                                    scope.launch {
                                        val draft = CaptureDraft(
                                            profileId = selectedProfile.id,
                                            hostId = if (selectedProfile.kind == ServerKind.HUB) selectedHostId else null,
                                            vaultId = if (readyPlan.destination.requiresVault) selectedVaultId else null,
                                            destination = readyPlan.destination,
                                            urlString = readyPlan.urlString,
                                            text = readyPlan.bodyText,
                                            title = readyPlan.title,
                                            attachments = if (readyPlan.destination.supportsAttachments) {
                                                attachments.map { it.toPayload() }
                                            } else {
                                                emptyList()
                                            },
                                            originSerialized = selectedProfile.origin?.serialized,
                                            serverLabel = selectedProfile.name,
                                        )
                                        when (val enq = app.captureQueueCoordinator.enqueueAndSchedule(draft)) {
                                            is EnqueueCaptureResult.Rejected -> {
                                                submitting = false
                                                submitError = enq.reason.userMessage
                                            }

                                            is EnqueueCaptureResult.Enqueued,
                                            is EnqueueCaptureResult.Deduplicated,
                                            -> {
                                                // Attempt a fast immediate flush; WorkManager guarantees
                                                // background retry on reconnect or reboot if offline/slow.
                                                val report = withTimeoutOrNull(4_500L) {
                                                    app.captureQueueCoordinator.flushProfileNow(selectedProfile)
                                                }
                                                submitting = false
                                                val toast = when {
                                                    report != null && (report.succeeded > 0 || report.deduplicated > 0) ->
                                                        readyPlan.destination.shortSuccessToast

                                                    report != null && report.pausedForAuth ->
                                                        "Queued — sign in to PocketAgent to sync"

                                                    else ->
                                                        "Queued for background upload"
                                                }
                                                onDone(toast)
                                            }
                                        }
                                    }
                                },
                                enabled = validation.isReady && !submitting,
                                shape = RoundedCornerShape(10.dp),
                                colors = ButtonDefaults.buttonColors(
                                    containerColor = PocketColors.Accent,
                                    contentColor = PocketColors.OnAccent,
                                ),
                                modifier = Modifier
                                    .weight(1.6f)
                                    .height(46.dp)
                                    .testTag("share.submitButton"),
                            ) {
                                if (submitting) {
                                    CircularProgressIndicator(
                                        modifier = Modifier.size(18.dp),
                                        strokeWidth = 2.dp,
                                        color = PocketColors.OnAccent,
                                    )
                                } else {
                                    Text(
                                        text = when (destination) {
                                            CaptureDestination.NOTES_CLIP -> "Clip to Notes"
                                            CaptureDestination.DAILY_NOTE -> "Save to Daily Note"
                                            CaptureDestination.INBOX_NOTE -> "Save to Inbox"
                                            CaptureDestination.POCKET_AGENT -> "Send to Agent"
                                        },
                                        fontWeight = FontWeight.SemiBold,
                                    )
                                }
                            }
                        }
                    }
                }
            }
        }

        if (appLockState.isLocked) {
            LockScreenOverlay(
                appLockState = appLockState,
                onUnlockClick = { app.appLockManager.requestUnlock(activity) },
            )
        }
    }
}

@Composable
private fun CompactDropdownPicker(
    label: String,
    selectedLabel: String,
    options: List<Pair<String, String>>,
    onSelect: (String) -> Unit,
    testTag: String,
) {
    var expanded by remember { mutableStateOf(false) }
    Box(modifier = Modifier.fillMaxWidth()) {
        Surface(
            shape = RoundedCornerShape(10.dp),
            color = PocketColors.Elevated,
            border = BorderStroke(1.dp, PocketColors.Border),
            modifier = Modifier
                .fillMaxWidth()
                .clickable { expanded = true }
                .testTag(testTag),
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 12.dp, vertical = 10.dp),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = label,
                    style = MaterialTheme.typography.labelMedium,
                    color = PocketColors.TextDim,
                )
                Text(
                    text = selectedLabel,
                    style = MaterialTheme.typography.bodyMedium,
                    fontWeight = FontWeight.Medium,
                    color = PocketColors.Text,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        DropdownMenu(
            expanded = expanded,
            onDismissRequest = { expanded = false },
        ) {
            for ((id, name) in options) {
                DropdownMenuItem(
                    text = { Text(name) },
                    onClick = {
                        expanded = false
                        onSelect(id)
                    },
                )
            }
        }
    }
}

private fun formatBytes(byteCount: Int): String = when {
    byteCount < 1024 -> "$byteCount B"
    byteCount < 1024 * 1024 -> "${byteCount / 1024} KB"
    else -> String.format("%.1f MB", byteCount / (1024.0 * 1024.0))
}
