package com.shifamily.pocketagent.ui.screens

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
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
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.CheckCircle
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.Computer
import androidx.compose.material.icons.rounded.Dns
import androidx.compose.material.icons.rounded.ErrorOutline
import androidx.compose.material.icons.rounded.Info
import androidx.compose.material.icons.rounded.NetworkCheck
import androidx.compose.material.icons.rounded.NorthWest
import androidx.compose.material.icons.rounded.Radar
import androidx.compose.material.icons.rounded.WarningAmber
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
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
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import com.shifamily.pocketagent.core.HealthProbeClient
import com.shifamily.pocketagent.core.HealthProbeFailure
import com.shifamily.pocketagent.core.HealthProbeResult
import com.shifamily.pocketagent.core.HealthProbeSuccess
import com.shifamily.pocketagent.core.NsdDiscoveredServer
import com.shifamily.pocketagent.core.NsdDiscoveryConstants
import com.shifamily.pocketagent.core.ServerKind
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.core.ServerStore
import com.shifamily.pocketagent.core.ServerStoreError
import com.shifamily.pocketagent.core.ServerURLNormalizer
import com.shifamily.pocketagent.core.ServerURLValidationError
import com.shifamily.pocketagent.core.TransportNotice
import com.shifamily.pocketagent.core.TransportNoticeSeverity
import com.shifamily.pocketagent.network.NsdBrowser
import com.shifamily.pocketagent.network.NsdBrowserStatus
import com.shifamily.pocketagent.network.NsdBrowserUiState
import com.shifamily.pocketagent.ui.theme.PocketAgentBrandMark
import com.shifamily.pocketagent.ui.theme.PocketColors
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch

sealed class ServerOnboardingMode {
    data object Initial : ServerOnboardingMode()
    data class Add(val prefillUrl: String? = null, val prefillName: String? = null) : ServerOnboardingMode()
    data class Edit(val profile: ServerProfile) : ServerOnboardingMode()
}

private sealed class ProbeUiState {
    data object Idle : ProbeUiState()
    data object Probing : ProbeUiState()
    data class Succeeded(val result: HealthProbeSuccess) : ProbeUiState()
    data class Failed(val failure: HealthProbeFailure) : ProbeUiState()
}

/**
 * First-run onboarding screen and Add/Edit server form with live `GET /health` probing.
 *
 * Adapts smoothly across phones, closed/open foldables, and tablets by constraining form
 * width cleanly on medium/expanded displays.
 */
@Composable
fun ServerOnboardingScreen(
    mode: ServerOnboardingMode,
    store: ServerStore,
    probeClient: HealthProbeClient = remember { HealthProbeClient() },
    nsdStateOverride: StateFlow<NsdBrowserUiState>? = null,
    onComplete: (ServerProfile) -> Unit,
    onCancel: (() -> Unit)? = null,
) {
    val context = LocalContext.current
    val initialUrl = when (mode) {
        ServerOnboardingMode.Initial -> ""
        is ServerOnboardingMode.Add -> mode.prefillUrl.orEmpty()
        is ServerOnboardingMode.Edit -> mode.profile.urlString
    }
    val initialName = when (mode) {
        ServerOnboardingMode.Initial -> ""
        is ServerOnboardingMode.Add -> mode.prefillName.orEmpty()
        is ServerOnboardingMode.Edit -> mode.profile.name
    }

    val isEditing = mode is ServerOnboardingMode.Edit
    var hasLocalNetworkPermission by remember(context, isEditing) {
        mutableStateOf(hasLocalNetworkDiscoveryPermission(context))
    }
    val localNetworkPermissionLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.RequestPermission(),
    ) { granted ->
        hasLocalNetworkPermission = granted || hasLocalNetworkDiscoveryPermission(context)
    }

    val nsdBrowser = remember(context, isEditing, nsdStateOverride) {
        if (!isEditing && nsdStateOverride == null) NsdBrowser(context) else null
    }
    val nsdUiState by (nsdStateOverride ?: nsdBrowser?.uiState)?.collectAsState()
        ?: remember { mutableStateOf(NsdBrowserUiState()) }

    DisposableEffect(nsdBrowser, hasLocalNetworkPermission) {
        if (hasLocalNetworkPermission) {
            nsdBrowser?.start()
        } else {
            nsdBrowser?.stop()
        }
        onDispose {
            nsdBrowser?.stop()
        }
    }

    var urlInput by remember(mode) { mutableStateOf(initialUrl) }
    var nameInput by remember(mode) { mutableStateOf(initialName) }
    var lastAutoFilledNsdName by remember(mode) { mutableStateOf<String?>(null) }
    var validationError by remember(mode) { mutableStateOf<String?>(null) }
    var probeState by remember(mode) { mutableStateOf<ProbeUiState>(ProbeUiState.Idle) }
    var probeJob by remember { mutableStateOf<Job?>(null) }
    val scope = rememberCoroutineScope()

    val liveNormalizedUrl = remember(urlInput) {
        try {
            ServerURLNormalizer.normalize(urlInput)
        } catch (_: ServerURLValidationError) {
            null
        }
    }
    val liveTransportNotice = remember(liveNormalizedUrl) {
        liveNormalizedUrl?.let { TransportNotice.forUrlString(it) }
    }

    fun runProbe() {
        validationError = null
        val normalized = try {
            ServerURLNormalizer.normalize(urlInput)
        } catch (e: ServerURLValidationError) {
            validationError = e.userMessage
            return
        }
        urlInput = normalized
        probeJob?.cancel()
        probeState = ProbeUiState.Probing
        probeJob = scope.launch {
            when (val result = probeClient.probe(normalized)) {
                is HealthProbeResult.Success -> {
                    probeState = ProbeUiState.Succeeded(result.value)
                    if (nameInput.isBlank()) {
                        nameInput = ServerURLNormalizer.defaultDisplayName(result.value.normalizedUrlString)
                    }
                }

                is HealthProbeResult.Failure -> {
                    probeState = ProbeUiState.Failed(result.error)
                }
            }
        }
    }

    // Automatically probe pre-filled deep links on launch without auto-saving.
    LaunchedEffect(mode) {
        if (mode is ServerOnboardingMode.Add && !mode.prefillUrl.isNullOrBlank()) {
            runProbe()
        }
    }

    fun selectDiscoveredServer(server: NsdDiscoveredServer) {
        // Pre-fill URL/name and probe GET /health without ever auto-connecting or saving;
        // the user still confirms explicitly via Connect / Add & Connect.
        urlInput = server.urlString
        val trimmedName = nameInput.trim()
        if (trimmedName.isEmpty() || trimmedName == lastAutoFilledNsdName) {
            nameInput = server.displayName
            lastAutoFilledNsdName = server.displayName
        }
        runProbe()
    }

    fun saveServer() {
        validationError = null
        val normalized = try {
            ServerURLNormalizer.normalize(urlInput)
        } catch (e: ServerURLValidationError) {
            validationError = e.userMessage
            return
        }
        val probedSuccess = (probeState as? ProbeUiState.Succeeded)?.result
        val resolvedKind = probedSuccess?.kind ?: when (mode) {
            is ServerOnboardingMode.Edit -> mode.profile.kind
            else -> ServerKind.UNKNOWN
        }
        val resolvedVersion = probedSuccess?.version ?: (mode as? ServerOnboardingMode.Edit)?.profile?.lastVersion

        try {
            val saved = when (mode) {
                is ServerOnboardingMode.Edit -> store.update(
                    id = mode.profile.id,
                    name = nameInput,
                    urlString = normalized,
                    kind = resolvedKind,
                    lastVersion = resolvedVersion,
                )

                ServerOnboardingMode.Initial,
                is ServerOnboardingMode.Add,
                -> store.add(
                    name = nameInput,
                    urlString = normalized,
                    kind = resolvedKind,
                    lastVersion = resolvedVersion,
                    select = true,
                )
            }
            onComplete(saved)
        } catch (e: ServerStoreError) {
            validationError = e.userMessage
        }
    }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(PocketColors.Elevated)
            .statusBarsPadding()
            .navigationBarsPadding()
            .imePadding(),
        contentAlignment = Alignment.TopCenter,
    ) {
        Column(
            modifier = Modifier
                .widthIn(max = 540.dp)
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp, vertical = 20.dp),
            verticalArrangement = Arrangement.spacedBy(18.dp),
        ) {
            if (onCancel != null) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = when (mode) {
                            ServerOnboardingMode.Initial -> "Connect to PocketAgent"
                            is ServerOnboardingMode.Add -> "Add Server"
                            is ServerOnboardingMode.Edit -> "Edit Server"
                        },
                        style = MaterialTheme.typography.titleLarge,
                        fontWeight = FontWeight.SemiBold,
                        color = PocketColors.Text,
                    )
                    IconButton(
                        onClick = onCancel,
                        modifier = Modifier
                            .testTag("onboarding.cancelButton")
                            .semantics { contentDescription = "Close server form" },
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Close,
                            contentDescription = "Close",
                            tint = PocketColors.Text,
                        )
                    }
                }
            } else {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(top = 16.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    PocketAgentBrandMark(size = 64.dp)
                    Text(
                        text = "PocketAgent",
                        style = MaterialTheme.typography.headlineMedium,
                        fontWeight = FontWeight.Bold,
                        color = PocketColors.Text,
                    )
                    Text(
                        text = "Connect to your PocketAgent Hub or standalone server.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = PocketColors.TextDim,
                    )
                }
            }

            Surface(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(18.dp),
                color = PocketColors.Background,
                border = BorderStroke(1.dp, PocketColors.Border),
            ) {
                Column(
                    modifier = Modifier.padding(20.dp),
                    verticalArrangement = Arrangement.spacedBy(14.dp),
                ) {
                    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text(
                            text = "Server URL",
                            style = MaterialTheme.typography.labelLarge,
                            fontWeight = FontWeight.SemiBold,
                            color = PocketColors.Text,
                        )
                        OutlinedTextField(
                            value = urlInput,
                            onValueChange = { updated ->
                                urlInput = updated
                                validationError = null
                                if (probeState != ProbeUiState.Idle) {
                                    probeJob?.cancel()
                                    probeState = ProbeUiState.Idle
                                }
                            },
                            placeholder = {
                                Text("https://hub.example.com", color = PocketColors.TextDim)
                            },
                            singleLine = true,
                            isError = validationError != null,
                            keyboardOptions = KeyboardOptions(
                                keyboardType = KeyboardType.Uri,
                                imeAction = ImeAction.Next,
                                autoCorrectEnabled = false,
                                capitalization = KeyboardCapitalization.None,
                            ),
                            colors = OutlinedTextFieldDefaults.colors(
                                focusedBorderColor = PocketColors.Accent,
                                unfocusedBorderColor = PocketColors.BorderStrong,
                                errorBorderColor = PocketColors.Danger,
                                focusedContainerColor = PocketColors.Background,
                                unfocusedContainerColor = PocketColors.Background,
                            ),
                            shape = RoundedCornerShape(12.dp),
                            modifier = Modifier
                                .fillMaxWidth()
                                .testTag("onboarding.urlField")
                                .semantics { contentDescription = "Server URL" },
                        )
                        Text(
                            text = "Include https:// or http://. Default ports are 8787 (standalone) and 8788 (Hub).",
                            style = MaterialTheme.typography.bodySmall,
                            color = PocketColors.TextDim,
                        )
                    }

                    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text(
                            text = "Display Name (optional)",
                            style = MaterialTheme.typography.labelLarge,
                            fontWeight = FontWeight.SemiBold,
                            color = PocketColors.Text,
                        )
                        OutlinedTextField(
                            value = nameInput,
                            onValueChange = { nameInput = it },
                            placeholder = {
                                Text("Home Hub", color = PocketColors.TextDim)
                            },
                            singleLine = true,
                            keyboardOptions = KeyboardOptions(
                                imeAction = ImeAction.Done,
                                capitalization = KeyboardCapitalization.Words,
                            ),
                            keyboardActions = KeyboardActions(onDone = { saveServer() }),
                            colors = OutlinedTextFieldDefaults.colors(
                                focusedBorderColor = PocketColors.Accent,
                                unfocusedBorderColor = PocketColors.BorderStrong,
                                focusedContainerColor = PocketColors.Background,
                                unfocusedContainerColor = PocketColors.Background,
                            ),
                            shape = RoundedCornerShape(12.dp),
                            modifier = Modifier
                                .fillMaxWidth()
                                .testTag("onboarding.nameField")
                                .semantics { contentDescription = "Display Name" },
                        )
                    }

                    if (validationError != null) {
                        Row(
                            verticalAlignment = Alignment.Top,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            modifier = Modifier.testTag("onboarding.validationError"),
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.ErrorOutline,
                                contentDescription = null,
                                tint = PocketColors.Danger,
                                modifier = Modifier.size(18.dp),
                            )
                            Text(
                                text = validationError!!,
                                style = MaterialTheme.typography.bodySmall,
                                color = PocketColors.Danger,
                            )
                        }
                    }

                    if (liveTransportNotice != null) {
                        TransportNoticeCard(notice = liveTransportNotice)
                    }

                    when (val state = probeState) {
                        ProbeUiState.Idle -> Unit
                        ProbeUiState.Probing -> {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .background(PocketColors.Elevated, RoundedCornerShape(12.dp))
                                    .padding(12.dp),
                            ) {
                                CircularProgressIndicator(
                                    modifier = Modifier.size(18.dp),
                                    strokeWidth = 2.dp,
                                    color = PocketColors.Accent,
                                )
                                Text(
                                    text = "Probing GET /health…",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = PocketColors.Text,
                                )
                            }
                        }

                        is ProbeUiState.Succeeded -> ProbeSuccessCard(result = state.result)
                        is ProbeUiState.Failed -> ProbeFailureCard(failure = state.failure)
                    }

                    OutlinedButton(
                        onClick = { runProbe() },
                        enabled = probeState !is ProbeUiState.Probing && urlInput.isNotBlank(),
                        shape = RoundedCornerShape(12.dp),
                        border = BorderStroke(1.dp, PocketColors.BorderStrong),
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(48.dp)
                            .testTag("onboarding.testButton"),
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.NetworkCheck,
                            contentDescription = null,
                            tint = PocketColors.Text,
                            modifier = Modifier.size(18.dp),
                        )
                        Spacer(modifier = Modifier.width(8.dp))
                        Text(
                            text = if (probeState is ProbeUiState.Probing) "Checking /health…" else "Test Connection",
                            color = PocketColors.Text,
                            fontWeight = FontWeight.Medium,
                        )
                    }

                    Button(
                        onClick = { saveServer() },
                        enabled = urlInput.isNotBlank(),
                        shape = RoundedCornerShape(12.dp),
                        colors = ButtonDefaults.buttonColors(
                            containerColor = PocketColors.Accent,
                            contentColor = PocketColors.OnAccent,
                        ),
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(50.dp)
                            .testTag("onboarding.saveButton"),
                    ) {
                        Text(
                            text = when (mode) {
                                ServerOnboardingMode.Initial -> "Connect"
                                is ServerOnboardingMode.Add -> "Add & Connect"
                                is ServerOnboardingMode.Edit -> "Save Changes"
                            },
                            fontWeight = FontWeight.SemiBold,
                        )
                    }
                }
            }

            if (!isEditing) {
                NearbyNsdSection(
                    state = nsdUiState,
                    needsLocalNetworkPermission = nsdStateOverride == null && !hasLocalNetworkPermission,
                    onRequestLocalNetworkPermission = {
                        if (Build.VERSION.SDK_INT >= 37) {
                            localNetworkPermissionLauncher.launch(Manifest.permission.ACCESS_LOCAL_NETWORK)
                        } else {
                            hasLocalNetworkPermission = true
                        }
                    },
                    onSelectServer = { discovered -> selectDiscoveredServer(discovered) },
                )
            }
        }
    }
}

private fun hasLocalNetworkDiscoveryPermission(context: Context): Boolean {
    if (Build.VERSION.SDK_INT < 37) return true
    return ContextCompat.checkSelfPermission(
        context,
        Manifest.permission.ACCESS_LOCAL_NETWORK,
    ) == PackageManager.PERMISSION_GRANTED
}

@Composable
private fun NearbyNsdSection(
    state: NsdBrowserUiState,
    needsLocalNetworkPermission: Boolean,
    onRequestLocalNetworkPermission: () -> Unit,
    onSelectServer: (NsdDiscoveredServer) -> Unit,
) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .testTag("onboarding.nsdSection"),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(
                text = "NEARBY ON THIS NETWORK",
                style = MaterialTheme.typography.labelMedium,
                fontWeight = FontWeight.SemiBold,
                color = PocketColors.TextDim,
            )
            if (state.status == NsdBrowserStatus.BROWSING) {
                CircularProgressIndicator(
                    modifier = Modifier.size(12.dp),
                    strokeWidth = 1.6.dp,
                    color = PocketColors.Accent,
                )
            }
        }

        Surface(
            modifier = Modifier.fillMaxWidth(),
            shape = RoundedCornerShape(16.dp),
            color = PocketColors.Background,
            border = BorderStroke(1.dp, PocketColors.Border),
        ) {
            if (state.servers.isNotEmpty()) {
                Column(modifier = Modifier.fillMaxWidth()) {
                    state.servers.forEachIndexed { index, server ->
                        if (index > 0) {
                            HorizontalDivider(
                                color = PocketColors.Border,
                                modifier = Modifier.padding(start = 48.dp),
                            )
                        }
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clickable { onSelectServer(server) }
                                .padding(horizontal = 14.dp, vertical = 12.dp)
                                .testTag("onboarding.nsdRow.${server.serviceName}"),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            Icon(
                                imageVector = if (server.role == ServerKind.HUB) {
                                    Icons.Rounded.Dns
                                } else {
                                    Icons.Rounded.Computer
                                },
                                contentDescription = null,
                                tint = PocketColors.Accent,
                                modifier = Modifier.size(20.dp),
                            )
                            Column(
                                modifier = Modifier.weight(1f),
                                verticalArrangement = Arrangement.spacedBy(2.dp),
                            ) {
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                ) {
                                    Text(
                                        text = server.displayName,
                                        style = MaterialTheme.typography.bodyMedium,
                                        fontWeight = FontWeight.SemiBold,
                                        color = PocketColors.Text,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    val meta = buildList {
                                        if (server.role != ServerKind.UNKNOWN) {
                                            add(server.role.displayName)
                                        }
                                        server.version?.let { add("v$it") }
                                    }.joinToString(" · ")
                                    if (meta.isNotEmpty()) {
                                        Text(
                                            text = meta,
                                            style = MaterialTheme.typography.labelSmall,
                                            color = PocketColors.TextDim,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                    }
                                }
                                Text(
                                    text = server.urlString,
                                    style = MaterialTheme.typography.bodySmall,
                                    fontFamily = FontFamily.Monospace,
                                    color = PocketColors.TextDim,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                            Icon(
                                imageVector = Icons.Rounded.NorthWest,
                                contentDescription = "Pre-fill server",
                                tint = PocketColors.TextDim,
                                modifier = Modifier.size(16.dp),
                            )
                        }
                    }
                }
            } else if (needsLocalNetworkPermission) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(14.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Radar,
                            contentDescription = null,
                            tint = PocketColors.TextDim,
                            modifier = Modifier.size(18.dp),
                        )
                        Text(
                            text = "Allow local network access to discover PocketAgent servers advertising ${NsdDiscoveryConstants.SERVICE_TYPE}.",
                            style = MaterialTheme.typography.bodySmall,
                            color = PocketColors.TextDim,
                        )
                    }
                    OutlinedButton(
                        onClick = onRequestLocalNetworkPermission,
                        shape = RoundedCornerShape(10.dp),
                        border = BorderStroke(1.dp, PocketColors.BorderStrong),
                        modifier = Modifier
                            .fillMaxWidth()
                            .testTag("onboarding.nsdAllowButton"),
                    ) {
                        Text(
                            text = "Scan Local Network",
                            color = PocketColors.Text,
                            fontWeight = FontWeight.Medium,
                        )
                    }
                }
            } else {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 14.dp, vertical = 12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Radar,
                        contentDescription = null,
                        tint = PocketColors.TextDim,
                        modifier = Modifier.size(18.dp),
                    )
                    Text(
                        text = state.errorMessage
                            ?: "Searching for PocketAgent servers advertising ${NsdDiscoveryConstants.SERVICE_TYPE}…",
                        style = MaterialTheme.typography.bodySmall,
                        color = PocketColors.TextDim,
                    )
                }
            }
        }
    }
}

@Composable
private fun TransportNoticeCard(notice: TransportNotice) {
    val tint = if (notice.severity == TransportNoticeSeverity.WARNING) PocketColors.Warn else PocketColors.Accent
    Surface(
        modifier = Modifier.fillMaxWidth(),
        shape = RoundedCornerShape(12.dp),
        color = tint.copy(alpha = 0.08f),
        border = BorderStroke(1.dp, tint.copy(alpha = 0.24f)),
    ) {
        Row(
            modifier = Modifier.padding(12.dp),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
            verticalAlignment = Alignment.Top,
        ) {
            Icon(
                imageVector = if (notice.severity == TransportNoticeSeverity.WARNING) {
                    Icons.Rounded.WarningAmber
                } else {
                    Icons.Rounded.Info
                },
                contentDescription = null,
                tint = tint,
                modifier = Modifier.size(18.dp),
            )
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(
                    text = notice.title,
                    style = MaterialTheme.typography.labelMedium,
                    fontWeight = FontWeight.SemiBold,
                    color = PocketColors.Text,
                )
                Text(
                    text = notice.message,
                    style = MaterialTheme.typography.bodySmall,
                    color = PocketColors.Text,
                )
            }
        }
    }
}

@Composable
private fun ProbeSuccessCard(result: HealthProbeSuccess) {
    Surface(
        modifier = Modifier
            .fillMaxWidth()
            .testTag("onboarding.probeSuccess"),
        shape = RoundedCornerShape(12.dp),
        color = PocketColors.Ok.copy(alpha = 0.08f),
        border = BorderStroke(1.dp, PocketColors.Ok.copy(alpha = 0.30f)),
    ) {
        Row(
            modifier = Modifier.padding(12.dp),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
            verticalAlignment = Alignment.Top,
        ) {
            Icon(
                imageVector = Icons.Rounded.CheckCircle,
                contentDescription = null,
                tint = PocketColors.Ok,
                modifier = Modifier.size(20.dp),
            )
            Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
                Text(
                    text = "${result.kind.displayName} reachable",
                    style = MaterialTheme.typography.labelLarge,
                    fontWeight = FontWeight.SemiBold,
                    color = PocketColors.Text,
                )
                val latency = result.latencyMs?.let { " · ${it}ms" }.orEmpty()
                Text(
                    text = "v${result.version} · protocol v${result.protocolRange.min}–${result.protocolRange.max}$latency",
                    style = MaterialTheme.typography.bodySmall,
                    fontFamily = FontFamily.Monospace,
                    color = PocketColors.TextDim,
                )
            }
        }
    }
}

@Composable
private fun ProbeFailureCard(failure: HealthProbeFailure) {
    Surface(
        modifier = Modifier
            .fillMaxWidth()
            .testTag("onboarding.probeFailure"),
        shape = RoundedCornerShape(12.dp),
        color = PocketColors.Danger.copy(alpha = 0.08f),
        border = BorderStroke(1.dp, PocketColors.Danger.copy(alpha = 0.30f)),
    ) {
        Row(
            modifier = Modifier.padding(12.dp),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
            verticalAlignment = Alignment.Top,
        ) {
            Icon(
                imageVector = Icons.Rounded.ErrorOutline,
                contentDescription = null,
                tint = PocketColors.Danger,
                modifier = Modifier.size(20.dp),
            )
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(
                    text = failure.title,
                    style = MaterialTheme.typography.labelLarge,
                    fontWeight = FontWeight.SemiBold,
                    color = PocketColors.Danger,
                )
                Text(
                    text = failure.message,
                    style = MaterialTheme.typography.bodySmall,
                    color = PocketColors.Text,
                )
                val guidance = failure.guidance
                if (!guidance.isNullOrBlank()) {
                    Text(
                        text = guidance,
                        style = MaterialTheme.typography.bodySmall,
                        color = PocketColors.TextDim,
                    )
                }
            }
        }
    }
}
