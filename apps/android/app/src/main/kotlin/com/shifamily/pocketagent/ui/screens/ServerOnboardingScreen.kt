package com.shifamily.pocketagent.ui.screens

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.webkit.CookieManager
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
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.CheckCircle
import androidx.compose.material.icons.rounded.ChevronRight
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.Computer
import androidx.compose.material.icons.rounded.Devices
import androidx.compose.material.icons.rounded.Dns
import androidx.compose.material.icons.rounded.ErrorOutline
import androidx.compose.material.icons.rounded.GppBad
import androidx.compose.material.icons.rounded.Info
import androidx.compose.material.icons.rounded.Key
import androidx.compose.material.icons.rounded.Lock
import androidx.compose.material.icons.rounded.NetworkCheck
import androidx.compose.material.icons.rounded.NorthWest
import androidx.compose.material.icons.rounded.QrCodeScanner
import androidx.compose.material.icons.rounded.Radar
import androidx.compose.material.icons.rounded.Schedule
import androidx.compose.material.icons.rounded.VerifiedUser
import androidx.compose.material.icons.rounded.WarningAmber
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.AlertDialog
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
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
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
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.ContextCompat
import com.shifamily.pocketagent.BuildConfig
import com.shifamily.pocketagent.core.AppLockPolicy
import com.shifamily.pocketagent.core.ClientIdentityStore
import com.shifamily.pocketagent.core.DeviceAuthClient
import com.shifamily.pocketagent.core.DeviceAuthPairingState
import com.shifamily.pocketagent.core.DeviceAuthPairingStateMachine
import com.shifamily.pocketagent.core.DeviceAuthSessionCookie
import com.shifamily.pocketagent.core.ExpectedExternalActivityKind
import com.shifamily.pocketagent.core.HealthProbeClient
import com.shifamily.pocketagent.core.HealthProbeErrorKind
import com.shifamily.pocketagent.core.HealthProbeFailure
import com.shifamily.pocketagent.core.HealthProbeResult
import com.shifamily.pocketagent.core.HealthProbeSuccess
import com.shifamily.pocketagent.core.HostColorTag
import com.shifamily.pocketagent.core.MTLSClientIdentityMetadata
import com.shifamily.pocketagent.core.MTLSImportError
import com.shifamily.pocketagent.core.MTLSPassphraseZeroizer
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.NsdDiscoveredServer
import com.shifamily.pocketagent.core.NsdDiscoveryConstants
import com.shifamily.pocketagent.core.Origin
import com.shifamily.pocketagent.core.PendingQRPairingTarget
import com.shifamily.pocketagent.core.QRPairingPayload
import com.shifamily.pocketagent.core.QRPairingProfileCommitter
import com.shifamily.pocketagent.core.ServerKind
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.core.ServerStore
import com.shifamily.pocketagent.core.ServerStoreError
import com.shifamily.pocketagent.core.ServerURLNormalizer
import com.shifamily.pocketagent.core.ServerURLValidationError
import com.shifamily.pocketagent.core.TransportNotice
import com.shifamily.pocketagent.core.TransportNoticeSeverity
import com.shifamily.pocketagent.network.LocalNetworkPermission
import com.shifamily.pocketagent.network.MTLSClientRegistry
import com.shifamily.pocketagent.network.NsdBrowser
import com.shifamily.pocketagent.network.NsdBrowserStatus
import com.shifamily.pocketagent.network.NsdBrowserUiState
import com.shifamily.pocketagent.network.OkHttpSameOriginTransport
import com.shifamily.pocketagent.security.EncryptedSessionCookieMirror
import com.shifamily.pocketagent.security.rememberAppLockAwareLauncherForActivityResult
import com.shifamily.pocketagent.ui.chrome.HostColorTagPicker
import com.shifamily.pocketagent.ui.onboarding.QRPairingScannerScreen
import com.shifamily.pocketagent.ui.theme.PocketAgentBrandMark
import com.shifamily.pocketagent.ui.theme.LocalPocketColors
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.util.Locale
import java.util.UUID

sealed class ServerOnboardingMode {
    data object Initial : ServerOnboardingMode()
    data class Add(val prefillUrl: String? = null, val prefillName: String? = null) : ServerOnboardingMode()
    data class Pair(val payload: QRPairingPayload) : ServerOnboardingMode()
    data class Edit(val profile: ServerProfile) : ServerOnboardingMode()
}

private sealed interface PendingLocalNetworkAction {
    data object Probe : PendingLocalNetworkAction
    data object Save : PendingLocalNetworkAction
    data class QrPair(val payload: QRPairingPayload) : PendingLocalNetworkAction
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
    probeClient: HealthProbeClient = remember { HealthProbeClient(OkHttpSameOriginTransport()) },
    deviceAuthClient: DeviceAuthClient = remember { DeviceAuthClient(OkHttpSameOriginTransport()) },
    sessionCookieMirror: EncryptedSessionCookieMirror? = null,
    clientIdentityStore: ClientIdentityStore? = MTLSClientRegistry.store,
    isLocked: Boolean = false,
    nsdStateOverride: StateFlow<NsdBrowserUiState>? = null,
    onHaptic: (NativeHapticStyle) -> Unit = {},
    onPairingCookiesInjected: () -> Unit = {},
    onComplete: (ServerProfile) -> Unit,
    onCancel: (() -> Unit)? = null,
) {
    val context = LocalContext.current
    val initialUrl = when (mode) {
        ServerOnboardingMode.Initial -> ""
        is ServerOnboardingMode.Add -> mode.prefillUrl.orEmpty()
        is ServerOnboardingMode.Pair -> mode.payload.normalizedUrlString
        is ServerOnboardingMode.Edit -> mode.profile.urlString
    }
    val initialName = when (mode) {
        ServerOnboardingMode.Initial -> ""
        is ServerOnboardingMode.Add -> mode.prefillName.orEmpty()
        is ServerOnboardingMode.Pair -> mode.payload.name.orEmpty()
        is ServerOnboardingMode.Edit -> mode.profile.name
    }

    val isEditing = mode is ServerOnboardingMode.Edit
    val lifecycleOwner = LocalLifecycleOwner.current
    var hasLocalNetworkPermission by remember(context, isEditing) {
        mutableStateOf(LocalNetworkPermission.isGranted(context))
    }
    var didPromptLocalNetwork by remember(mode) { mutableStateOf(false) }
    var pendingLocalNetworkAction by remember(mode) { mutableStateOf<PendingLocalNetworkAction?>(null) }
    var localNetworkPromptNonce by remember(mode) { mutableIntStateOf(0) }
    val localNetworkPermissionLauncher = rememberAppLockAwareLauncherForActivityResult(
        kind = ExpectedExternalActivityKind.PERMISSION_PROMPT,
        contract = ActivityResultContracts.RequestPermission(),
    ) { granted ->
        hasLocalNetworkPermission = granted || LocalNetworkPermission.isGranted(context)
        localNetworkPromptNonce += 1
    }

    fun requestLocalNetworkPermission(afterAction: PendingLocalNetworkAction? = null) {
        if (!LocalNetworkPermission.isRequiredOnThisDevice()) {
            hasLocalNetworkPermission = true
            return
        }
        didPromptLocalNetwork = true
        if (afterAction != null) {
            pendingLocalNetworkAction = afterAction
        }
        localNetworkPermissionLauncher.launch(Manifest.permission.ACCESS_LOCAL_NETWORK)
    }

    fun openAppSettingsForLocalNetwork() {
        try {
            context.startActivity(LocalNetworkPermission.buildAppSettingsIntent(context))
        } catch (_: Exception) {
        }
    }

    val nsdBrowser = remember(context, isEditing, nsdStateOverride) {
        if (!isEditing && nsdStateOverride == null) NsdBrowser(context) else null
    }
    val nsdUiState by (nsdStateOverride ?: nsdBrowser?.uiState)?.collectAsState()
        ?: remember { mutableStateOf(NsdBrowserUiState()) }

    var urlInput by remember(mode) { mutableStateOf(initialUrl) }
    var nameInput by remember(mode) { mutableStateOf(initialName) }
    var selectedColorTag by remember(mode) {
        mutableStateOf<HostColorTag?>((mode as? ServerOnboardingMode.Edit)?.profile?.colorTag)
    }
    var lastAutoFilledNsdName by remember(mode) { mutableStateOf<String?>(null) }
    var validationError by remember(mode) { mutableStateOf<String?>(null) }
    var probeState by remember(mode) { mutableStateOf<ProbeUiState>(ProbeUiState.Idle) }
    var probeJob by remember { mutableStateOf<Job?>(null) }

    // PA-391: Per-profile mTLS .p12/.pfx client certificate import/revoke state.
    val effectiveProfileId = remember(mode) {
        when (mode) {
            is ServerOnboardingMode.Edit -> mode.profile.id
            else -> UUID.randomUUID().toString()
        }
    }
    var mtlsImportedInDraft by remember(mode) { mutableStateOf(false) }
    var mtlsMetadata by remember(mode, clientIdentityStore) {
        mutableStateOf(clientIdentityStore?.metadataForProfile(effectiveProfileId))
    }
    var mtlsErrorMessage by remember(mode) { mutableStateOf<String?>(null) }
    var pendingPkcs12Bytes by remember(mode) { mutableStateOf<ByteArray?>(null) }
    var pendingPkcs12Origin by remember(mode) { mutableStateOf<Origin?>(null) }
    var mtlsPassphraseInput by remember(mode) { mutableStateOf("") }
    var mtlsCommitted by remember(mode) { mutableStateOf(false) }

    fun clearPendingPkcs12Staging() {
        pendingPkcs12Bytes?.let { MTLSPassphraseZeroizer.zeroize(it) }
        pendingPkcs12Bytes = null
        pendingPkcs12Origin = null
        mtlsPassphraseInput = ""
    }

    val pkcs12DocumentLauncher = rememberAppLockAwareLauncherForActivityResult(
        kind = ExpectedExternalActivityKind.SAF_OPEN_DOCUMENT,
        contract = ActivityResultContracts.OpenDocument(),
    ) { uri ->
        if (uri == null || !AppLockPolicy.allowsMtlsCertificateManagement(isLocked = isLocked)) {
            return@rememberAppLockAwareLauncherForActivityResult
        }
        mtlsErrorMessage = null
        val normalized = try {
            ServerURLNormalizer.normalize(urlInput)
        } catch (_: ServerURLValidationError) {
            mtlsErrorMessage = MTLSImportError.InvalidOrigin.userMessage
            return@rememberAppLockAwareLauncherForActivityResult
        }
        val origin = Origin.fromUrlString(normalized)
        if (origin == null) {
            mtlsErrorMessage = MTLSImportError.InvalidOrigin.userMessage
            return@rememberAppLockAwareLauncherForActivityResult
        }
        if (origin.scheme != "https") {
            mtlsErrorMessage = MTLSImportError.HttpsRequired.userMessage
            return@rememberAppLockAwareLauncherForActivityResult
        }
        try {
            val rawBytes = context.contentResolver.openInputStream(uri)?.use { stream ->
                val maxAllowed = ClientIdentityStore.MAX_PKCS12_BYTES + 1
                val buf = ByteArray(8192)
                val out = java.io.ByteArrayOutputStream()
                var total = 0
                while (true) {
                    val read = stream.read(buf)
                    if (read <= 0) break
                    total += read
                    if (total > maxAllowed) {
                        throw MTLSImportError.FileTooLarge(ClientIdentityStore.MAX_PKCS12_BYTES)
                    }
                    out.write(buf, 0, read)
                }
                out.toByteArray()
            } ?: throw MTLSImportError.EmptyData

            if (rawBytes.isEmpty()) throw MTLSImportError.EmptyData
            if (rawBytes.size > ClientIdentityStore.MAX_PKCS12_BYTES) {
                MTLSPassphraseZeroizer.zeroize(rawBytes)
                throw MTLSImportError.FileTooLarge(ClientIdentityStore.MAX_PKCS12_BYTES)
            }
            clearPendingPkcs12Staging()
            pendingPkcs12Bytes = rawBytes
            pendingPkcs12Origin = origin
            mtlsPassphraseInput = ""
        } catch (e: MTLSImportError) {
            mtlsErrorMessage = e.userMessage
        } catch (_: Exception) {
            mtlsErrorMessage = "Could not read the selected certificate file."
        }
    }

    // PA-384: Zero-secret QR pairing & PA-224 Device Auth state (deferred profile commit).
    var showingQRScanner by remember(mode) { mutableStateOf(false) }
    val pairingMachine = remember(mode) { DeviceAuthPairingStateMachine() }
    var pairingState by remember(mode) { mutableStateOf<DeviceAuthPairingState>(DeviceAuthPairingState.Idle) }
    var pendingPairingTarget by remember(mode) { mutableStateOf<PendingQRPairingTarget?>(null) }
    var pairingJob by remember { mutableStateOf<Job?>(null) }
    var countdownNowMs by remember { mutableLongStateOf(System.currentTimeMillis()) }

    val scope = rememberCoroutineScope()

    DisposableEffect(nsdBrowser, hasLocalNetworkPermission) {
        if (hasLocalNetworkPermission) {
            nsdBrowser?.start()
        } else {
            nsdBrowser?.stop()
        }
        onDispose {
            nsdBrowser?.stop()
            probeJob?.cancel()
            pairingJob?.cancel()
            pairingMachine.reset()
            clearPendingPkcs12Staging()
            if (!isEditing && mtlsImportedInDraft && !mtlsCommitted) {
                clientIdentityStore?.removeIdentity(effectiveProfileId)
            }
        }
    }

    fun cancelQRPairingFlow() {
        pairingJob?.cancel()
        pairingJob = null
        pairingMachine.reset()
        pairingState = pairingMachine.state
        pendingPairingTarget = null
    }

    fun beginQRPairing(payload: QRPairingPayload, skipPermissionPrompt: Boolean = false) {
        pairingJob?.cancel()
        probeJob?.cancel()
        validationError = null
        urlInput = payload.normalizedUrlString
        payload.name?.takeIf { it.isNotEmpty() }?.let { nameInput = it }
        if (!skipPermissionPrompt &&
            LocalNetworkPermission.isRequiredOnThisDevice() &&
            !LocalNetworkPermission.isGranted(context) &&
            !didPromptLocalNetwork
        ) {
            requestLocalNetworkPermission(PendingLocalNetworkAction.QrPair(payload))
            return
        }
        pairingMachine.receiveScannedPayload(payload)
        pairingState = pairingMachine.state
        probeState = ProbeUiState.Probing

        pairingJob = scope.launch {
            when (val result = probeClient.probe(payload.normalizedUrlString)) {
                is HealthProbeResult.Success -> {
                    probeState = ProbeUiState.Succeeded(result.value)
                    if (nameInput.isBlank()) {
                        nameInput = payload.name
                            ?: ServerURLNormalizer.defaultDisplayName(result.value.normalizedUrlString)
                    }
                    pairingMachine.receiveProbeSuccess(result.value)
                    pairingState = pairingMachine.state
                }

                is HealthProbeResult.Failure -> {
                    probeState = ProbeUiState.Failed(result.error)
                    pairingMachine.receiveProbeFailure(result.error)
                    pairingState = pairingMachine.state
                }
            }
        }
    }

    fun injectSessionCookies(
        originUrl: String,
        cookies: List<DeviceAuthSessionCookie>,
    ) {
        val cookieManager = try {
            CookieManager.getInstance()
        } catch (_: Exception) {
            null
        }
        if (cookieManager != null) {
            cookieManager.setAcceptCookie(true)
            for (cookie in cookies) {
                cookieManager.setCookie(originUrl, cookie.toSetCookieHeaderValue())
            }
            cookieManager.flush()
        }
        val origin = com.shifamily.pocketagent.core.Origin.fromUrlString(originUrl)
        if (origin != null && sessionCookieMirror != null) {
            val header = cookies.joinToString("; ") { it.toCookieHeaderPair() }
            sessionCookieMirror.putCookieHeader(origin, header)
        }
    }

    fun startDeviceAuthPollingLoop(target: PendingQRPairingTarget) {
        pairingJob?.cancel()
        val baseUrlString = target.payload.normalizedUrlString
        val userAgent = "PocketAgent-Android/${BuildConfig.VERSION_NAME} (Android ${Build.VERSION.RELEASE}; ${Build.MODEL})"

        pairingJob = scope.launch {
            try {
                val started = deviceAuthClient.start(
                    baseUrlString = baseUrlString,
                    userAgent = userAgent,
                )
                val nowMs = System.currentTimeMillis()
                countdownNowMs = nowMs
                pairingMachine.receiveStartSuccess(started, nowMs = nowMs)
                pairingState = pairingMachine.state
            } catch (ce: CancellationException) {
                throw ce
            } catch (err: Throwable) {
                pairingMachine.receiveStartFailure(err)
                pairingState = pairingMachine.state
                return@launch
            }

            while (isActive) {
                val tickNow = System.currentTimeMillis()
                countdownNowMs = tickNow
                pairingMachine.checkLocalExpiry(nowMs = tickNow)
                pairingState = pairingMachine.state

                val waiting = pairingMachine.state as? DeviceAuthPairingState.WaitingForApproval ?: break
                val sleepMs = waiting.pollIntervalMs.toLong().coerceAtLeast(500L)
                delay(sleepMs)

                try {
                    val outcome = deviceAuthClient.poll(
                        baseUrlString = baseUrlString,
                        deviceSecret = waiting.deviceSecret,
                        userAgent = userAgent,
                    )
                    val pollNow = System.currentTimeMillis()
                    countdownNowMs = pollNow
                    pairingMachine.receivePollOutcome(outcome, nowMs = pollNow)
                    pairingState = pairingMachine.state

                    when (val nextState = pairingMachine.state) {
                        is DeviceAuthPairingState.Approved -> {
                            // 1. Inject HttpOnly cookies into CookieManager + Keystore mirror BEFORE
                            //    committing the ServerProfile so the WebView immediately loads authenticated.
                            withContext(Dispatchers.Main.immediate) {
                                injectSessionCookies(
                                    originUrl = target.payload.origin.serialized,
                                    cookies = nextState.cookies,
                                )
                            }
                            // 2. Commit and select the profile only after approval & cookie injection.
                            val saved = try {
                                QRPairingProfileCommitter.commit(target, store)
                            } catch (e: ServerStoreError) {
                                validationError = e.userMessage
                                cancelQRPairingFlow()
                                return@launch
                            }
                            pendingPairingTarget = null
                            onHaptic(NativeHapticStyle.SUCCESS)
                            onPairingCookiesInjected()
                            onComplete(saved)
                            return@launch
                        }

                        is DeviceAuthPairingState.Denied,
                        is DeviceAuthPairingState.Failed,
                        -> {
                            onHaptic(NativeHapticStyle.ERROR)
                            return@launch
                        }

                        is DeviceAuthPairingState.Expired -> {
                            onHaptic(NativeHapticStyle.WARNING)
                            return@launch
                        }

                        else -> Unit
                    }
                } catch (ce: CancellationException) {
                    throw ce
                } catch (err: Throwable) {
                    pairingMachine.receivePollFailure(err)
                    pairingState = pairingMachine.state
                }
            }
        }
    }

    fun confirmQRServerAndStartDeviceAuth(
        payload: QRPairingPayload,
        probe: HealthProbeSuccess,
    ) {
        validationError = null
        // Hold confirmed target strictly in local state until PA-224 approval & cookie injection
        // succeed so fresh-install onboarding does not unmount prematurely and cancel/deny/expire
        // never leaves a half-saved ServerProfile.
        val target = PendingQRPairingTarget(
            payload = payload,
            probe = probe,
            displayName = nameInput,
        )
        if (pairingMachine.confirmAndStartAuth(explicitUserConfirmation = true) == null) {
            return
        }
        pairingState = pairingMachine.state
        pendingPairingTarget = target
        startDeviceAuthPollingLoop(target)
    }

    fun retryDeviceAuthFromTerminalState() {
        val target = pendingPairingTarget ?: return
        if (pairingMachine.confirmAndStartAuth(explicitUserConfirmation = true) == null) {
            return
        }
        pairingState = pairingMachine.state
        startDeviceAuthPollingLoop(target)
    }

    fun commitPendingPairingManually() {
        val target = pendingPairingTarget
        if (target == null) {
            cancelQRPairingFlow()
            return
        }
        validationError = null
        try {
            val saved = QRPairingProfileCommitter.commit(target, store)
            cancelQRPairingFlow()
            onComplete(saved)
        } catch (e: ServerStoreError) {
            validationError = e.userMessage
        }
    }

    // Live 1 s countdown ticker while waiting for desktop PA-224 approval.
    LaunchedEffect(pairingState is DeviceAuthPairingState.WaitingForApproval) {
        while (pairingState is DeviceAuthPairingState.WaitingForApproval) {
            countdownNowMs = System.currentTimeMillis()
            pairingMachine.checkLocalExpiry(countdownNowMs)
            if (pairingMachine.state != pairingState) {
                pairingState = pairingMachine.state
                break
            }
            delay(1_000L)
        }
    }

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

    fun runProbe(skipPermissionPrompt: Boolean = false) {
        validationError = null
        val normalized = try {
            ServerURLNormalizer.normalize(urlInput)
        } catch (e: ServerURLValidationError) {
            validationError = e.userMessage
            return
        }
        urlInput = normalized
        if (!skipPermissionPrompt &&
            LocalNetworkPermission.isRequiredOnThisDevice() &&
            !LocalNetworkPermission.isGranted(context) &&
            !didPromptLocalNetwork
        ) {
            requestLocalNetworkPermission(PendingLocalNetworkAction.Probe)
            return
        }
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
                    val failure = if (LocalNetworkPermission.isRequiredOnThisDevice() &&
                        !LocalNetworkPermission.isGranted(context) &&
                        result.error.kind != HealthProbeErrorKind.TlsError &&
                        result.error.kind != HealthProbeErrorKind.CrossOriginRedirect &&
                        result.error.kind != HealthProbeErrorKind.InvalidUrl &&
                        result.error.kind !is HealthProbeErrorKind.HttpStatus &&
                        result.error.kind != HealthProbeErrorKind.UnexpectedResponse
                    ) {
                        HealthProbeFailure.localNetworkPermissionRequired(result.error.message)
                    } else {
                        result.error
                    }
                    probeState = ProbeUiState.Failed(failure)
                }
            }
        }
    }

    // Automatically probe pre-filled deep links or QR pair links on launch without auto-saving.
    LaunchedEffect(mode) {
        when (mode) {
            is ServerOnboardingMode.Add -> {
                if (!mode.prefillUrl.isNullOrBlank()) {
                    runProbe()
                }
            }

            is ServerOnboardingMode.Pair -> {
                if (pairingMachine.state == DeviceAuthPairingState.Idle) {
                    beginQRPairing(mode.payload)
                }
            }

            ServerOnboardingMode.Initial,
            is ServerOnboardingMode.Edit,
            -> Unit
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

    fun saveServer(skipPermissionPrompt: Boolean = false) {
        validationError = null
        val normalized = try {
            ServerURLNormalizer.normalize(urlInput)
        } catch (e: ServerURLValidationError) {
            validationError = e.userMessage
            return
        }
        if (!skipPermissionPrompt &&
            LocalNetworkPermission.isRequiredOnThisDevice() &&
            !LocalNetworkPermission.isGranted(context) &&
            !didPromptLocalNetwork
        ) {
            urlInput = normalized
            requestLocalNetworkPermission(PendingLocalNetworkAction.Save)
            return
        }
        val probedSuccess = (probeState as? ProbeUiState.Succeeded)?.result
        val resolvedKind = probedSuccess?.kind ?: when (mode) {
            is ServerOnboardingMode.Edit -> {
                if (mode.profile.origin == Origin.fromUrlString(normalized)) {
                    mode.profile.kind
                } else {
                    ServerKind.UNKNOWN
                }
            }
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
                    colorTag = selectedColorTag,
                    updateColorTag = true,
                )

                ServerOnboardingMode.Initial,
                is ServerOnboardingMode.Add,
                is ServerOnboardingMode.Pair,
                -> store.add(
                    id = effectiveProfileId,
                    name = nameInput,
                    urlString = normalized,
                    kind = resolvedKind,
                    lastVersion = resolvedVersion,
                    select = true,
                    colorTag = selectedColorTag,
                )
            }
            mtlsCommitted = true
            onComplete(saved)
        } catch (e: ServerStoreError) {
            validationError = e.userMessage
        }
    }

    LaunchedEffect(localNetworkPromptNonce) {
        if (localNetworkPromptNonce == 0) return@LaunchedEffect
        val pending = pendingLocalNetworkAction ?: return@LaunchedEffect
        pendingLocalNetworkAction = null
        when (pending) {
            PendingLocalNetworkAction.Probe -> runProbe(skipPermissionPrompt = true)
            PendingLocalNetworkAction.Save -> saveServer(skipPermissionPrompt = true)
            is PendingLocalNetworkAction.QrPair -> beginQRPairing(pending.payload, skipPermissionPrompt = true)
        }
    }

    // Re-check ACCESS_LOCAL_NETWORK when returning from Android System Settings and auto-retry failed probes.
    DisposableEffect(lifecycleOwner, context) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) {
                val nowGranted = LocalNetworkPermission.isGranted(context)
                if (nowGranted && !hasLocalNetworkPermission) {
                    hasLocalNetworkPermission = true
                    if (probeState is ProbeUiState.Failed && urlInput.isNotBlank()) {
                        runProbe(skipPermissionPrompt = true)
                    }
                }
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(LocalPocketColors.current.Elevated)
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
                            is ServerOnboardingMode.Pair -> "Pair with Desktop"
                            is ServerOnboardingMode.Edit -> "Edit Server"
                        },
                        style = MaterialTheme.typography.titleLarge,
                        fontWeight = FontWeight.SemiBold,
                        color = LocalPocketColors.current.Text,
                    )
                    IconButton(
                        onClick = {
                            cancelQRPairingFlow()
                            onCancel()
                        },
                        modifier = Modifier
                            .testTag("onboarding.cancelButton")
                            .semantics { contentDescription = "Close server form" },
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Close,
                            contentDescription = "Close",
                            tint = LocalPocketColors.current.Text,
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
                        color = LocalPocketColors.current.Text,
                    )
                    Text(
                        text = "Connect to your PocketAgent Hub or standalone server.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = LocalPocketColors.current.TextDim,
                    )
                }
            }

            if (!isEditing) {
                Surface(
                    shape = RoundedCornerShape(16.dp),
                    color = LocalPocketColors.current.Background,
                    border = BorderStroke(1.dp, LocalPocketColors.current.Accent.copy(alpha = 0.34f)),
                    modifier = Modifier
                        .fillMaxWidth()
                        .clickable {
                            onHaptic(NativeHapticStyle.LIGHT)
                            showingQRScanner = true
                        }
                        .testTag("onboarding.scanQRButton"),
                ) {
                    Row(
                        modifier = Modifier.padding(14.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Box(
                            modifier = Modifier
                                .size(42.dp)
                                .background(LocalPocketColors.current.Accent.copy(alpha = 0.12f), RoundedCornerShape(10.dp)),
                            contentAlignment = Alignment.Center,
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.QrCodeScanner,
                                contentDescription = null,
                                tint = LocalPocketColors.current.Accent,
                                modifier = Modifier.size(22.dp),
                            )
                        }
                        Column(
                            modifier = Modifier.weight(1f),
                            verticalArrangement = Arrangement.spacedBy(2.dp),
                        ) {
                            Text(
                                text = "Scan QR from Desktop",
                                style = MaterialTheme.typography.bodyMedium,
                                fontWeight = FontWeight.SemiBold,
                                color = LocalPocketColors.current.Text,
                            )
                            Text(
                                text = "Zero secrets in QR · completes with one-time desktop approval code",
                                style = MaterialTheme.typography.labelSmall,
                                color = LocalPocketColors.current.TextDim,
                            )
                        }
                        Icon(
                            imageVector = Icons.Rounded.ChevronRight,
                            contentDescription = null,
                            tint = LocalPocketColors.current.TextDim,
                            modifier = Modifier.size(18.dp),
                        )
                    }
                }
            }

            QRPairingFlowCard(
                state = pairingState,
                countdownNowMs = countdownNowMs,
                hasPendingTarget = pendingPairingTarget != null,
                onConfirmAndStart = { payload, probe ->
                    confirmQRServerAndStartDeviceAuth(payload, probe)
                },
                onRetryProbe = { payload -> beginQRPairing(payload) },
                onRetryAuth = { retryDeviceAuthFromTerminalState() },
                onSignInManually = { commitPendingPairingManually() },
                onCancel = { cancelQRPairingFlow() },
            )

            Surface(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(18.dp),
                color = LocalPocketColors.current.Background,
                border = BorderStroke(1.dp, LocalPocketColors.current.Border),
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
                            color = LocalPocketColors.current.Text,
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
                                Text("https://hub.example.com", color = LocalPocketColors.current.TextDim)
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
                                focusedBorderColor = LocalPocketColors.current.Accent,
                                unfocusedBorderColor = LocalPocketColors.current.BorderStrong,
                                errorBorderColor = LocalPocketColors.current.Danger,
                                focusedContainerColor = LocalPocketColors.current.Background,
                                unfocusedContainerColor = LocalPocketColors.current.Background,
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
                            color = LocalPocketColors.current.TextDim,
                        )
                    }

                    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text(
                            text = "Display Name (optional)",
                            style = MaterialTheme.typography.labelLarge,
                            fontWeight = FontWeight.SemiBold,
                            color = LocalPocketColors.current.Text,
                        )
                        OutlinedTextField(
                            value = nameInput,
                            onValueChange = { nameInput = it },
                            placeholder = {
                                Text("Home Hub", color = LocalPocketColors.current.TextDim)
                            },
                            singleLine = true,
                            keyboardOptions = KeyboardOptions(
                                imeAction = ImeAction.Done,
                                capitalization = KeyboardCapitalization.Words,
                            ),
                            keyboardActions = KeyboardActions(onDone = { saveServer() }),
                            colors = OutlinedTextFieldDefaults.colors(
                                focusedBorderColor = LocalPocketColors.current.Accent,
                                unfocusedBorderColor = LocalPocketColors.current.BorderStrong,
                                focusedContainerColor = LocalPocketColors.current.Background,
                                unfocusedContainerColor = LocalPocketColors.current.Background,
                            ),
                            shape = RoundedCornerShape(12.dp),
                            modifier = Modifier
                                .fillMaxWidth()
                                .testTag("onboarding.nameField")
                                .semantics { contentDescription = "Display Name" },
                        )
                    }

                    HostColorTagPicker(
                        selection = selectedColorTag,
                        onSelect = { selectedColorTag = it },
                    )

                    if (validationError != null) {
                        Row(
                            verticalAlignment = Alignment.Top,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            modifier = Modifier.testTag("onboarding.validationError"),
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.ErrorOutline,
                                contentDescription = null,
                                tint = LocalPocketColors.current.Danger,
                                modifier = Modifier.size(18.dp),
                            )
                            Text(
                                text = validationError!!,
                                style = MaterialTheme.typography.bodySmall,
                                color = LocalPocketColors.current.Danger,
                            )
                        }
                    }

                    if (liveTransportNotice != null) {
                        TransportNoticeCard(notice = liveTransportNotice)
                    }

                    if (clientIdentityStore != null) {
                        val liveOrigin = liveNormalizedUrl?.let { Origin.fromUrlString(it) }
                        val isHttpsOrigin = liveOrigin?.scheme == "https"
                        MTLSClientCertificateCard(
                            metadata = mtlsMetadata,
                            isHttpsOrigin = isHttpsOrigin,
                            errorMessage = mtlsErrorMessage,
                            enabled = AppLockPolicy.allowsMtlsCertificateManagement(isLocked = isLocked),
                            onImportClick = {
                                mtlsErrorMessage = null
                                pkcs12DocumentLauncher.launch(
                                    arrayOf(
                                        "application/x-pkcs12",
                                        "application/pkcs12",
                                        "application/octet-stream",
                                    ),
                                )
                            },
                            onRevokeClick = {
                                clientIdentityStore.removeIdentity(effectiveProfileId)
                                mtlsMetadata = null
                                mtlsImportedInDraft = false
                                mtlsErrorMessage = null
                                onHaptic(NativeHapticStyle.WARNING)
                            },
                        )
                    }

                    when (val state = probeState) {
                        ProbeUiState.Idle -> Unit
                        ProbeUiState.Probing -> {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .background(LocalPocketColors.current.Elevated, RoundedCornerShape(12.dp))
                                    .padding(12.dp),
                            ) {
                                CircularProgressIndicator(
                                    modifier = Modifier.size(18.dp),
                                    strokeWidth = 2.dp,
                                    color = LocalPocketColors.current.Accent,
                                )
                                Text(
                                    text = "Probing GET /health…",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = LocalPocketColors.current.Text,
                                )
                            }
                        }

                        is ProbeUiState.Succeeded -> ProbeSuccessCard(result = state.result)
                        is ProbeUiState.Failed -> {
                            val canRequestLocalNet = LocalNetworkPermission.isRequiredOnThisDevice() &&
                                !hasLocalNetworkPermission &&
                                (state.failure.kind == HealthProbeErrorKind.LocalNetworkPermission ||
                                    state.failure.kind == HealthProbeErrorKind.Unreachable ||
                                    state.failure.kind == HealthProbeErrorKind.Offline ||
                                    state.failure.kind == HealthProbeErrorKind.Timeout)
                            ProbeFailureCard(
                                failure = state.failure,
                                onRequestLocalNetworkPermission = if (canRequestLocalNet) {
                                    { requestLocalNetworkPermission(PendingLocalNetworkAction.Probe) }
                                } else {
                                    null
                                },
                                onOpenAppSettings = if (canRequestLocalNet) {
                                    { openAppSettingsForLocalNetwork() }
                                } else {
                                    null
                                },
                            )
                        }
                    }

                    OutlinedButton(
                        onClick = { runProbe() },
                        enabled = probeState !is ProbeUiState.Probing && urlInput.isNotBlank(),
                        shape = RoundedCornerShape(12.dp),
                        border = BorderStroke(1.dp, LocalPocketColors.current.BorderStrong),
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(48.dp)
                            .testTag("onboarding.testButton"),
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.NetworkCheck,
                            contentDescription = null,
                            tint = LocalPocketColors.current.Text,
                            modifier = Modifier.size(18.dp),
                        )
                        Spacer(modifier = Modifier.width(8.dp))
                        Text(
                            text = if (probeState is ProbeUiState.Probing) "Checking /health…" else "Test Connection",
                            color = LocalPocketColors.current.Text,
                            fontWeight = FontWeight.Medium,
                        )
                    }

                    Button(
                        onClick = { saveServer() },
                        enabled = urlInput.isNotBlank(),
                        shape = RoundedCornerShape(12.dp),
                        colors = ButtonDefaults.buttonColors(
                            containerColor = LocalPocketColors.current.Accent,
                            contentColor = LocalPocketColors.current.OnAccent,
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
                                is ServerOnboardingMode.Pair -> "Save & Connect"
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
                    onRequestLocalNetworkPermission = { requestLocalNetworkPermission() },
                    onSelectServer = { discovered -> selectDiscoveredServer(discovered) },
                )
            }
        }

        if (showingQRScanner) {
            QRPairingScannerScreen(
                onScanned = { payload ->
                    showingQRScanner = false
                    beginQRPairing(payload)
                },
                onCancel = { showingQRScanner = false },
                onHaptic = onHaptic,
            )
        }

        val stagedBytes = pendingPkcs12Bytes
        val stagedOrigin = pendingPkcs12Origin
        if (stagedBytes != null && stagedOrigin != null && clientIdentityStore != null) {
            AlertDialog(
                onDismissRequest = { clearPendingPkcs12Staging() },
                title = { Text("Unlock Client Certificate") },
                text = {
                    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        Text(
                            text = "Enter the passphrase for this .p12 / .pfx certificate (leave blank if unprotected). The private key is imported directly into device-only Android Keystore and the passphrase buffer is zeroed immediately.",
                            style = MaterialTheme.typography.bodySmall,
                            color = LocalPocketColors.current.TextDim,
                        )
                        OutlinedTextField(
                            value = mtlsPassphraseInput,
                            onValueChange = { mtlsPassphraseInput = it },
                            label = { Text("Passphrase") },
                            singleLine = true,
                            visualTransformation = PasswordVisualTransformation(),
                            keyboardOptions = KeyboardOptions(
                                keyboardType = KeyboardType.Password,
                                autoCorrectEnabled = false,
                                imeAction = ImeAction.Done,
                            ),
                            modifier = Modifier
                                .fillMaxWidth()
                                .testTag("onboarding.mtlsPassphraseField"),
                        )
                    }
                },
                confirmButton = {
                    TextButton(
                        onClick = {
                            val passChars = mtlsPassphraseInput.toCharArray()
                            val bytesCopy = stagedBytes.copyOf()
                            mtlsPassphraseInput = ""
                            try {
                                val imported = clientIdentityStore.importPkcs12(
                                    pkcs12Bytes = bytesCopy,
                                    passphraseChars = passChars,
                                    profileId = effectiveProfileId,
                                    origin = stagedOrigin,
                                )
                                mtlsMetadata = imported
                                mtlsImportedInDraft = true
                                mtlsErrorMessage = null
                                clearPendingPkcs12Staging()
                                onHaptic(NativeHapticStyle.SUCCESS)
                            } catch (e: MTLSImportError) {
                                mtlsErrorMessage = e.userMessage
                                if (e !is MTLSImportError.IncorrectPassphrase) {
                                    clearPendingPkcs12Staging()
                                }
                                onHaptic(NativeHapticStyle.ERROR)
                            } finally {
                                MTLSPassphraseZeroizer.zeroize(passChars)
                                MTLSPassphraseZeroizer.zeroize(bytesCopy)
                            }
                        },
                        modifier = Modifier.testTag("onboarding.mtlsUnlockConfirmButton"),
                    ) {
                        Text("Import", fontWeight = FontWeight.SemiBold)
                    }
                },
                dismissButton = {
                    TextButton(
                        onClick = { clearPendingPkcs12Staging() },
                        modifier = Modifier.testTag("onboarding.mtlsUnlockCancelButton"),
                    ) {
                        Text("Cancel")
                    }
                },
            )
        }
    }
}

@Composable
private fun MTLSClientCertificateCard(
    metadata: MTLSClientIdentityMetadata?,
    isHttpsOrigin: Boolean,
    errorMessage: String?,
    enabled: Boolean,
    onImportClick: () -> Unit,
    onRevokeClick: () -> Unit,
) {
    Surface(
        modifier = Modifier
            .fillMaxWidth()
            .testTag("onboarding.mtlsCard"),
        shape = RoundedCornerShape(12.dp),
        color = LocalPocketColors.current.Elevated,
        border = BorderStroke(1.dp, LocalPocketColors.current.Border),
    ) {
        Column(
            modifier = Modifier.padding(12.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(
                    imageVector = Icons.Rounded.Key,
                    contentDescription = null,
                    tint = if (metadata != null) LocalPocketColors.current.Ok else LocalPocketColors.current.Accent,
                    modifier = Modifier.size(18.dp),
                )
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = "Client Certificate (mTLS · Optional)",
                        style = MaterialTheme.typography.labelLarge,
                        fontWeight = FontWeight.SemiBold,
                        color = LocalPocketColors.current.Text,
                    )
                    Text(
                        text = "Device-only Android Keystore · non-exportable · never backed up or synced",
                        style = MaterialTheme.typography.labelSmall,
                        color = LocalPocketColors.current.TextDim,
                    )
                }
            }

            if (metadata != null) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(LocalPocketColors.current.Background, RoundedCornerShape(10.dp))
                        .padding(10.dp),
                    verticalArrangement = Arrangement.spacedBy(3.dp),
                ) {
                    Text(
                        text = metadata.commonName,
                        style = MaterialTheme.typography.bodyMedium,
                        fontWeight = FontWeight.SemiBold,
                        color = LocalPocketColors.current.Text,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.testTag("onboarding.mtlsCommonName"),
                    )
                    Text(
                        text = "SHA-256: ${metadata.sha256FingerprintPrefix}",
                        style = MaterialTheme.typography.labelSmall,
                        fontFamily = FontFamily.Monospace,
                        color = LocalPocketColors.current.TextDim,
                        modifier = Modifier.testTag("onboarding.mtlsFingerprint"),
                    )
                    Text(
                        text = "Bound strictly to ${metadata.originSerialized}",
                        style = MaterialTheme.typography.labelSmall,
                        fontFamily = FontFamily.Monospace,
                        color = LocalPocketColors.current.Ok,
                    )
                }
            }

            if (!errorMessage.isNullOrBlank()) {
                Text(
                    text = errorMessage,
                    style = MaterialTheme.typography.bodySmall,
                    color = LocalPocketColors.current.Danger,
                    modifier = Modifier.testTag("onboarding.mtlsError"),
                )
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                OutlinedButton(
                    onClick = onImportClick,
                    enabled = enabled && isHttpsOrigin,
                    shape = RoundedCornerShape(10.dp),
                    border = BorderStroke(1.dp, LocalPocketColors.current.BorderStrong),
                    modifier = Modifier
                        .weight(1f)
                        .testTag("onboarding.mtlsImportButton"),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Lock,
                        contentDescription = null,
                        tint = if (enabled && isHttpsOrigin) LocalPocketColors.current.Text else LocalPocketColors.current.TextDim,
                        modifier = Modifier.size(16.dp),
                    )
                    Spacer(modifier = Modifier.width(6.dp))
                    Text(
                        text = if (metadata != null) "Replace .p12 / .pfx" else "Import .p12 / .pfx",
                        color = if (enabled && isHttpsOrigin) LocalPocketColors.current.Text else LocalPocketColors.current.TextDim,
                        maxLines = 1,
                    )
                }

                if (metadata != null) {
                    OutlinedButton(
                        onClick = onRevokeClick,
                        enabled = enabled,
                        shape = RoundedCornerShape(10.dp),
                        border = BorderStroke(1.dp, LocalPocketColors.current.Danger),
                        modifier = Modifier.testTag("onboarding.mtlsRevokeButton"),
                    ) {
                        Text("Revoke", color = LocalPocketColors.current.Danger)
                    }
                }
            }

            if (!isHttpsOrigin && metadata == null) {
                Text(
                    text = "Enter an https:// URL above to import a client certificate.",
                    style = MaterialTheme.typography.labelSmall,
                    color = LocalPocketColors.current.TextDim,
                )
            }
        }
    }
}

@Composable
private fun QRPairingFlowCard(
    state: DeviceAuthPairingState,
    countdownNowMs: Long,
    hasPendingTarget: Boolean,
    onConfirmAndStart: (QRPairingPayload, HealthProbeSuccess) -> Unit,
    onRetryProbe: (QRPairingPayload) -> Unit,
    onRetryAuth: () -> Unit,
    onSignInManually: () -> Unit,
    onCancel: () -> Unit,
) {
    when (state) {
        DeviceAuthPairingState.Idle -> Unit

        is DeviceAuthPairingState.Probing -> {
            Surface(
                shape = RoundedCornerShape(16.dp),
                color = LocalPocketColors.current.Background,
                border = BorderStroke(1.dp, LocalPocketColors.current.Border),
                modifier = Modifier
                    .fillMaxWidth()
                    .testTag("onboarding.qrProbingCard"),
            ) {
                Column(
                    modifier = Modifier.padding(16.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        CircularProgressIndicator(
                            modifier = Modifier.size(18.dp),
                            strokeWidth = 2.dp,
                            color = LocalPocketColors.current.Accent,
                        )
                        Column(modifier = Modifier.weight(1f)) {
                            Text(
                                text = "Verifying scanned server…",
                                style = MaterialTheme.typography.bodyMedium,
                                fontWeight = FontWeight.SemiBold,
                                color = LocalPocketColors.current.Text,
                            )
                            Text(
                                text = state.payload.normalizedUrlString,
                                style = MaterialTheme.typography.labelSmall,
                                fontFamily = FontFamily.Monospace,
                                color = LocalPocketColors.current.TextDim,
                            )
                        }
                    }
                    TextButton(onClick = onCancel) {
                        Text("Cancel", color = LocalPocketColors.current.TextDim)
                    }
                }
            }
        }

        is DeviceAuthPairingState.AwaitingConfirmation -> {
            Surface(
                shape = RoundedCornerShape(16.dp),
                color = LocalPocketColors.current.Background,
                border = BorderStroke(1.dp, LocalPocketColors.current.Ok.copy(alpha = 0.42f)),
                modifier = Modifier
                    .fillMaxWidth()
                    .testTag("onboarding.qrConfirmCard"),
            ) {
                Column(
                    modifier = Modifier.padding(16.dp),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.VerifiedUser,
                            contentDescription = null,
                            tint = LocalPocketColors.current.Ok,
                            modifier = Modifier.size(20.dp),
                        )
                        Text(
                            text = "Confirm Scanned Server",
                            style = MaterialTheme.typography.titleSmall,
                            fontWeight = FontWeight.SemiBold,
                            color = LocalPocketColors.current.Text,
                            modifier = Modifier.weight(1f),
                        )
                        Text(
                            text = "v${state.probe.version}",
                            style = MaterialTheme.typography.labelSmall,
                            fontFamily = FontFamily.Monospace,
                            fontWeight = FontWeight.SemiBold,
                            color = LocalPocketColors.current.Ok,
                            modifier = Modifier
                                .background(LocalPocketColors.current.Ok.copy(alpha = 0.14f), CircleShape)
                                .padding(horizontal = 8.dp, vertical = 2.dp),
                        )
                    }

                    Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
                        state.payload.name?.takeIf { it.isNotEmpty() }?.let { label ->
                            Text(
                                text = label,
                                style = MaterialTheme.typography.bodyMedium,
                                fontWeight = FontWeight.SemiBold,
                                color = LocalPocketColors.current.Text,
                            )
                        }
                        Text(
                            text = state.payload.normalizedUrlString,
                            style = MaterialTheme.typography.bodySmall,
                            fontFamily = FontFamily.Monospace,
                            color = LocalPocketColors.current.TextDim,
                        )
                        Text(
                            text = "${state.probe.kind.displayName} · protocol v${state.probe.protocolRange.min}–${state.probe.protocolRange.max}",
                            style = MaterialTheme.typography.labelSmall,
                            color = LocalPocketColors.current.TextDim,
                        )
                    }

                    state.probe.transportNotice?.let { notice ->
                        TransportNoticeCard(notice = notice)
                    }

                    Text(
                        text = "Verify this matches your desktop PocketAgent URL. Confirming requests a one-time approval code; the server is saved once approved.",
                        style = MaterialTheme.typography.bodySmall,
                        color = LocalPocketColors.current.TextDim,
                    )

                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Button(
                            onClick = { onConfirmAndStart(state.payload, state.probe) },
                            shape = RoundedCornerShape(10.dp),
                            colors = ButtonDefaults.buttonColors(
                                containerColor = LocalPocketColors.current.Accent,
                                contentColor = LocalPocketColors.current.OnAccent,
                            ),
                            modifier = Modifier
                                .weight(1f)
                                .testTag("onboarding.qrConfirmButton"),
                        ) {
                            Text("Confirm & Get Code", fontWeight = FontWeight.SemiBold)
                        }
                        OutlinedButton(
                            onClick = onCancel,
                            shape = RoundedCornerShape(10.dp),
                            border = BorderStroke(1.dp, LocalPocketColors.current.BorderStrong),
                            modifier = Modifier.testTag("onboarding.qrCancelButton"),
                        ) {
                            Text("Cancel", color = LocalPocketColors.current.Text)
                        }
                    }
                }
            }
        }

        is DeviceAuthPairingState.ProbeFailed -> {
            Surface(
                shape = RoundedCornerShape(16.dp),
                color = LocalPocketColors.current.Background,
                border = BorderStroke(1.dp, LocalPocketColors.current.Danger.copy(alpha = 0.35f)),
                modifier = Modifier
                    .fillMaxWidth()
                    .testTag("onboarding.qrProbeFailedCard"),
            ) {
                Column(
                    modifier = Modifier.padding(16.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Row(
                        verticalAlignment = Alignment.Top,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.WarningAmber,
                            contentDescription = null,
                            tint = LocalPocketColors.current.Danger,
                            modifier = Modifier.size(20.dp),
                        )
                        Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
                            Text(
                                text = state.failure.title,
                                style = MaterialTheme.typography.titleSmall,
                                fontWeight = FontWeight.SemiBold,
                                color = LocalPocketColors.current.Danger,
                            )
                            Text(
                                text = state.payload.normalizedUrlString,
                                style = MaterialTheme.typography.labelSmall,
                                fontFamily = FontFamily.Monospace,
                                color = LocalPocketColors.current.TextDim,
                            )
                            Text(
                                text = state.failure.message,
                                style = MaterialTheme.typography.bodySmall,
                                color = LocalPocketColors.current.Text,
                            )
                        }
                    }
                    state.failure.guidance?.takeIf { it.isNotEmpty() }?.let { guidance ->
                        Text(
                            text = guidance,
                            style = MaterialTheme.typography.labelSmall,
                            color = LocalPocketColors.current.TextDim,
                        )
                    }
                    Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        OutlinedButton(
                            onClick = { onRetryProbe(state.payload) },
                            shape = RoundedCornerShape(10.dp),
                        ) {
                            Text("Retry Probe", color = LocalPocketColors.current.Text)
                        }
                        TextButton(onClick = onCancel) {
                            Text("Dismiss", color = LocalPocketColors.current.TextDim)
                        }
                    }
                }
            }
        }

        is DeviceAuthPairingState.StartingAuth -> {
            Surface(
                shape = RoundedCornerShape(16.dp),
                color = LocalPocketColors.current.Background,
                border = BorderStroke(1.dp, LocalPocketColors.current.Border),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Row(
                    modifier = Modifier.padding(16.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(18.dp),
                        strokeWidth = 2.dp,
                        color = LocalPocketColors.current.Accent,
                    )
                    Column {
                        Text(
                            text = "Requesting verification code…",
                            style = MaterialTheme.typography.bodyMedium,
                            fontWeight = FontWeight.SemiBold,
                            color = LocalPocketColors.current.Text,
                        )
                        Text(
                            text = state.payload.normalizedUrlString,
                            style = MaterialTheme.typography.labelSmall,
                            fontFamily = FontFamily.Monospace,
                            color = LocalPocketColors.current.TextDim,
                        )
                    }
                }
            }
        }

        is DeviceAuthPairingState.WaitingForApproval -> {
            val remainingSec = ((state.expiresAtMs - countdownNowMs) / 1_000L).coerceAtLeast(0L)
            val mins = remainingSec / 60L
            val secs = remainingSec % 60L
            Surface(
                shape = RoundedCornerShape(16.dp),
                color = LocalPocketColors.current.Background,
                border = BorderStroke(1.dp, LocalPocketColors.current.Accent.copy(alpha = 0.42f)),
                modifier = Modifier
                    .fillMaxWidth()
                    .testTag("onboarding.deviceAuthWaitingCard"),
            ) {
                Column(
                    modifier = Modifier.padding(16.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.Devices,
                                contentDescription = null,
                                tint = LocalPocketColors.current.Accent,
                                modifier = Modifier.size(18.dp),
                            )
                            Text(
                                text = "Approve on Desktop",
                                style = MaterialTheme.typography.titleSmall,
                                fontWeight = FontWeight.SemiBold,
                                color = LocalPocketColors.current.Text,
                            )
                        }
                        Text(
                            text = String.format(Locale.US, "%d:%02d", mins, secs),
                            style = MaterialTheme.typography.labelMedium,
                            fontFamily = FontFamily.Monospace,
                            fontWeight = FontWeight.SemiBold,
                            color = LocalPocketColors.current.Accent,
                            modifier = Modifier
                                .background(LocalPocketColors.current.Accent.copy(alpha = 0.12f), CircleShape)
                                .padding(horizontal = 8.dp, vertical = 3.dp),
                        )
                    }

                    SelectionContainer {
                        Box(
                            modifier = Modifier
                                .fillMaxWidth()
                                .background(LocalPocketColors.current.Elevated, RoundedCornerShape(12.dp))
                                .padding(vertical = 14.dp),
                            contentAlignment = Alignment.Center,
                        ) {
                            Text(
                                text = state.userCode,
                                fontSize = 30.sp,
                                fontWeight = FontWeight.Bold,
                                fontFamily = FontFamily.Monospace,
                                letterSpacing = 4.sp,
                                color = LocalPocketColors.current.Text,
                                modifier = Modifier.testTag("onboarding.deviceAuthCode"),
                            )
                        }
                    }

                    Text(
                        text = "Enter this code on your signed-in desktop browser under Settings → Approve a device. Waiting for approval on ${state.payload.origin.host}…",
                        style = MaterialTheme.typography.bodySmall,
                        color = LocalPocketColors.current.TextDim,
                        textAlign = TextAlign.Center,
                    )

                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        CircularProgressIndicator(
                            modifier = Modifier.size(14.dp),
                            strokeWidth = 2.dp,
                            color = LocalPocketColors.current.Accent,
                        )
                        Text(
                            text = "Waiting for desktop approval…",
                            style = MaterialTheme.typography.labelSmall,
                            color = LocalPocketColors.current.TextDim,
                        )
                    }

                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        OutlinedButton(
                            onClick = onSignInManually,
                            shape = RoundedCornerShape(10.dp),
                            border = BorderStroke(1.dp, LocalPocketColors.current.BorderStrong),
                            modifier = Modifier.testTag("onboarding.deviceAuthManualSignInButton"),
                        ) {
                            Text("Sign in manually", color = LocalPocketColors.current.Text)
                        }
                        TextButton(
                            onClick = onCancel,
                            modifier = Modifier.testTag("onboarding.deviceAuthCancelButton"),
                        ) {
                            Text("Cancel", color = LocalPocketColors.current.TextDim)
                        }
                    }
                }
            }
        }

        is DeviceAuthPairingState.Approved -> {
            Surface(
                shape = RoundedCornerShape(16.dp),
                color = LocalPocketColors.current.Ok.copy(alpha = 0.10f),
                border = BorderStroke(1.dp, LocalPocketColors.current.Ok.copy(alpha = 0.35f)),
                modifier = Modifier
                    .fillMaxWidth()
                    .testTag("onboarding.deviceAuthApprovedCard"),
            ) {
                Row(
                    modifier = Modifier.padding(16.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.CheckCircle,
                        contentDescription = null,
                        tint = LocalPocketColors.current.Ok,
                        modifier = Modifier.size(22.dp),
                    )
                    Text(
                        text = "Device approved! Signing in…",
                        style = MaterialTheme.typography.bodyMedium,
                        fontWeight = FontWeight.SemiBold,
                        color = LocalPocketColors.current.Text,
                    )
                }
            }
        }

        is DeviceAuthPairingState.Denied -> {
            Surface(
                shape = RoundedCornerShape(16.dp),
                color = LocalPocketColors.current.Background,
                border = BorderStroke(1.dp, LocalPocketColors.current.Danger.copy(alpha = 0.35f)),
                modifier = Modifier
                    .fillMaxWidth()
                    .testTag("onboarding.deviceAuthDeniedCard"),
            ) {
                Column(
                    modifier = Modifier.padding(16.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.GppBad,
                            contentDescription = null,
                            tint = LocalPocketColors.current.Danger,
                            modifier = Modifier.size(20.dp),
                        )
                        Text(
                            text = "Sign-in request was denied on desktop",
                            style = MaterialTheme.typography.titleSmall,
                            fontWeight = FontWeight.SemiBold,
                            color = LocalPocketColors.current.Danger,
                        )
                    }
                    Text(
                        text = "No session was granted for ${state.payload.normalizedUrlString}.",
                        style = MaterialTheme.typography.bodySmall,
                        color = LocalPocketColors.current.TextDim,
                    )
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Button(
                            onClick = onRetryAuth,
                            shape = RoundedCornerShape(10.dp),
                            colors = ButtonDefaults.buttonColors(
                                containerColor = LocalPocketColors.current.Accent,
                                contentColor = LocalPocketColors.current.OnAccent,
                            ),
                        ) {
                            Text("Request New Code")
                        }
                        OutlinedButton(onClick = onSignInManually, shape = RoundedCornerShape(10.dp)) {
                            Text("Sign in manually", color = LocalPocketColors.current.Text)
                        }
                        TextButton(onClick = onCancel) {
                            Text("Cancel", color = LocalPocketColors.current.TextDim)
                        }
                    }
                }
            }
        }

        is DeviceAuthPairingState.Expired -> {
            Surface(
                shape = RoundedCornerShape(16.dp),
                color = LocalPocketColors.current.Background,
                border = BorderStroke(1.dp, LocalPocketColors.current.Warn.copy(alpha = 0.40f)),
                modifier = Modifier
                    .fillMaxWidth()
                    .testTag("onboarding.deviceAuthExpiredCard"),
            ) {
                Column(
                    modifier = Modifier.padding(16.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Schedule,
                            contentDescription = null,
                            tint = LocalPocketColors.current.Warn,
                            modifier = Modifier.size(20.dp),
                        )
                        Text(
                            text = "Verification code expired",
                            style = MaterialTheme.typography.titleSmall,
                            fontWeight = FontWeight.SemiBold,
                            color = LocalPocketColors.current.Warn,
                        )
                    }
                    Text(
                        text = "Codes expire after 5 minutes and never auto-approve. Request a new code for ${state.payload.normalizedUrlString}.",
                        style = MaterialTheme.typography.bodySmall,
                        color = LocalPocketColors.current.TextDim,
                    )
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Button(
                            onClick = onRetryAuth,
                            shape = RoundedCornerShape(10.dp),
                            colors = ButtonDefaults.buttonColors(
                                containerColor = LocalPocketColors.current.Accent,
                                contentColor = LocalPocketColors.current.OnAccent,
                            ),
                        ) {
                            Text("Get New Code")
                        }
                        OutlinedButton(onClick = onSignInManually, shape = RoundedCornerShape(10.dp)) {
                            Text("Sign in manually", color = LocalPocketColors.current.Text)
                        }
                        TextButton(onClick = onCancel) {
                            Text("Cancel", color = LocalPocketColors.current.TextDim)
                        }
                    }
                }
            }
        }

        is DeviceAuthPairingState.Failed -> {
            Surface(
                shape = RoundedCornerShape(16.dp),
                color = LocalPocketColors.current.Background,
                border = BorderStroke(1.dp, LocalPocketColors.current.Danger.copy(alpha = 0.35f)),
                modifier = Modifier
                    .fillMaxWidth()
                    .testTag("onboarding.deviceAuthFailedCard"),
            ) {
                Column(
                    modifier = Modifier.padding(16.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.WarningAmber,
                            contentDescription = null,
                            tint = LocalPocketColors.current.Danger,
                            modifier = Modifier.size(20.dp),
                        )
                        Text(
                            text = "Device sign-in could not complete",
                            style = MaterialTheme.typography.titleSmall,
                            fontWeight = FontWeight.SemiBold,
                            color = LocalPocketColors.current.Danger,
                        )
                    }
                    Text(
                        text = state.message,
                        style = MaterialTheme.typography.bodySmall,
                        color = LocalPocketColors.current.Text,
                    )
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        if (state.canRetry) {
                            Button(
                                onClick = onRetryAuth,
                                shape = RoundedCornerShape(10.dp),
                                colors = ButtonDefaults.buttonColors(
                                    containerColor = LocalPocketColors.current.Accent,
                                    contentColor = LocalPocketColors.current.OnAccent,
                                ),
                            ) {
                                Text("Try Again")
                            }
                        }
                        if (hasPendingTarget) {
                            OutlinedButton(onClick = onSignInManually, shape = RoundedCornerShape(10.dp)) {
                                Text("Open Server Anyway", color = LocalPocketColors.current.Text)
                            }
                        }
                        TextButton(onClick = onCancel) {
                            Text("Dismiss", color = LocalPocketColors.current.TextDim)
                        }
                    }
                }
            }
        }
    }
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
                color = LocalPocketColors.current.TextDim,
            )
            if (state.status == NsdBrowserStatus.BROWSING) {
                CircularProgressIndicator(
                    modifier = Modifier.size(12.dp),
                    strokeWidth = 1.6.dp,
                    color = LocalPocketColors.current.Accent,
                )
            }
        }

        Surface(
            modifier = Modifier.fillMaxWidth(),
            shape = RoundedCornerShape(16.dp),
            color = LocalPocketColors.current.Background,
            border = BorderStroke(1.dp, LocalPocketColors.current.Border),
        ) {
            if (state.servers.isNotEmpty()) {
                Column(modifier = Modifier.fillMaxWidth()) {
                    state.servers.forEachIndexed { index, server ->
                        if (index > 0) {
                            HorizontalDivider(
                                color = LocalPocketColors.current.Border,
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
                                tint = LocalPocketColors.current.Accent,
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
                                        color = LocalPocketColors.current.Text,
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
                                            color = LocalPocketColors.current.TextDim,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                    }
                                }
                                Text(
                                    text = server.urlString,
                                    style = MaterialTheme.typography.bodySmall,
                                    fontFamily = FontFamily.Monospace,
                                    color = LocalPocketColors.current.TextDim,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                            Icon(
                                imageVector = Icons.Rounded.NorthWest,
                                contentDescription = "Pre-fill server",
                                tint = LocalPocketColors.current.TextDim,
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
                            tint = LocalPocketColors.current.TextDim,
                            modifier = Modifier.size(18.dp),
                        )
                        Text(
                            text = "Allow local network access to discover PocketAgent servers advertising ${NsdDiscoveryConstants.SERVICE_TYPE}.",
                            style = MaterialTheme.typography.bodySmall,
                            color = LocalPocketColors.current.TextDim,
                        )
                    }
                    OutlinedButton(
                        onClick = onRequestLocalNetworkPermission,
                        shape = RoundedCornerShape(10.dp),
                        border = BorderStroke(1.dp, LocalPocketColors.current.BorderStrong),
                        modifier = Modifier
                            .fillMaxWidth()
                            .testTag("onboarding.nsdAllowButton"),
                    ) {
                        Text(
                            text = "Scan Local Network",
                            color = LocalPocketColors.current.Text,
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
                        tint = LocalPocketColors.current.TextDim,
                        modifier = Modifier.size(18.dp),
                    )
                    Text(
                        text = state.errorMessage
                            ?: "Searching for PocketAgent servers advertising ${NsdDiscoveryConstants.SERVICE_TYPE}…",
                        style = MaterialTheme.typography.bodySmall,
                        color = LocalPocketColors.current.TextDim,
                    )
                }
            }
        }
    }
}

@Composable
private fun TransportNoticeCard(notice: TransportNotice) {
    val tint = if (notice.severity == TransportNoticeSeverity.WARNING) LocalPocketColors.current.Warn else LocalPocketColors.current.Accent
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
                    color = LocalPocketColors.current.Text,
                )
                Text(
                    text = notice.message,
                    style = MaterialTheme.typography.bodySmall,
                    color = LocalPocketColors.current.Text,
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
        color = LocalPocketColors.current.Ok.copy(alpha = 0.08f),
        border = BorderStroke(1.dp, LocalPocketColors.current.Ok.copy(alpha = 0.30f)),
    ) {
        Row(
            modifier = Modifier.padding(12.dp),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
            verticalAlignment = Alignment.Top,
        ) {
            Icon(
                imageVector = Icons.Rounded.CheckCircle,
                contentDescription = null,
                tint = LocalPocketColors.current.Ok,
                modifier = Modifier.size(20.dp),
            )
            Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
                Text(
                    text = "${result.kind.displayName} reachable",
                    style = MaterialTheme.typography.labelLarge,
                    fontWeight = FontWeight.SemiBold,
                    color = LocalPocketColors.current.Text,
                )
                val latency = result.latencyMs?.let { " · ${it}ms" }.orEmpty()
                Text(
                    text = "v${result.version} · protocol v${result.protocolRange.min}–${result.protocolRange.max}$latency",
                    style = MaterialTheme.typography.bodySmall,
                    fontFamily = FontFamily.Monospace,
                    color = LocalPocketColors.current.TextDim,
                )
            }
        }
    }
}

@Composable
private fun ProbeFailureCard(
    failure: HealthProbeFailure,
    onRequestLocalNetworkPermission: (() -> Unit)? = null,
    onOpenAppSettings: (() -> Unit)? = null,
) {
    Surface(
        modifier = Modifier
            .fillMaxWidth()
            .testTag("onboarding.probeFailure"),
        shape = RoundedCornerShape(12.dp),
        color = LocalPocketColors.current.Danger.copy(alpha = 0.08f),
        border = BorderStroke(1.dp, LocalPocketColors.current.Danger.copy(alpha = 0.30f)),
    ) {
        Column(
            modifier = Modifier.padding(12.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Row(
                horizontalArrangement = Arrangement.spacedBy(10.dp),
                verticalAlignment = Alignment.Top,
            ) {
                Icon(
                    imageVector = Icons.Rounded.ErrorOutline,
                    contentDescription = null,
                    tint = LocalPocketColors.current.Danger,
                    modifier = Modifier.size(20.dp),
                )
                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text(
                        text = failure.title,
                        style = MaterialTheme.typography.labelLarge,
                        fontWeight = FontWeight.SemiBold,
                        color = LocalPocketColors.current.Danger,
                    )
                    Text(
                        text = failure.message,
                        style = MaterialTheme.typography.bodySmall,
                        color = LocalPocketColors.current.Text,
                    )
                    val guidance = failure.guidance
                    if (!guidance.isNullOrBlank()) {
                        Text(
                            text = guidance,
                            style = MaterialTheme.typography.bodySmall,
                            color = LocalPocketColors.current.TextDim,
                        )
                    }
                }
            }
            if (onRequestLocalNetworkPermission != null) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Button(
                        onClick = onRequestLocalNetworkPermission,
                        shape = RoundedCornerShape(10.dp),
                        colors = ButtonDefaults.buttonColors(
                            containerColor = LocalPocketColors.current.Accent,
                            contentColor = LocalPocketColors.current.OnAccent,
                        ),
                        modifier = Modifier
                            .weight(1f)
                            .testTag("onboarding.probeAllowLocalNetworkButton"),
                    ) {
                        Text("Allow Local Network", fontWeight = FontWeight.SemiBold)
                    }
                    if (onOpenAppSettings != null) {
                        OutlinedButton(
                            onClick = onOpenAppSettings,
                            shape = RoundedCornerShape(10.dp),
                            border = BorderStroke(1.dp, LocalPocketColors.current.BorderStrong),
                            modifier = Modifier.testTag("onboarding.probeOpenSettingsButton"),
                        ) {
                            Text("Settings", color = LocalPocketColors.current.Text)
                        }
                    }
                }
            }
        }
    }
}
