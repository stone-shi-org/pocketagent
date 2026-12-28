package com.shifamily.pocketagent.ui.admin

import android.content.ClipboardManager
import android.content.Context
import android.content.ContextWrapper
import androidx.activity.compose.BackHandler
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricPrompt
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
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
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Block
import androidx.compose.material.icons.rounded.CheckCircle
import androidx.compose.material.icons.rounded.Computer
import androidx.compose.material.icons.rounded.ContentPaste
import androidx.compose.material.icons.rounded.Devices
import androidx.compose.material.icons.rounded.Fingerprint
import androidx.compose.material.icons.rounded.LaptopMac
import androidx.compose.material.icons.rounded.Lock
import androidx.compose.material.icons.rounded.PhoneAndroid
import androidx.compose.material.icons.rounded.PhoneIphone
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.Search
import androidx.compose.material.icons.rounded.Tablet
import androidx.compose.material.icons.rounded.VpnKey
import androidx.compose.material.icons.rounded.Warning
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedIconButton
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
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity
import com.shifamily.pocketagent.core.AppLockPolicy
import com.shifamily.pocketagent.core.AuthSessionSummaryDto
import com.shifamily.pocketagent.core.DeviceApprovalCodeFormatter
import com.shifamily.pocketagent.core.DeviceApprovalDecision
import com.shifamily.pocketagent.core.DeviceAuthPendingRequestDto
import com.shifamily.pocketagent.core.HostColorTagResolver
import com.shifamily.pocketagent.core.NativeDeviceApprovalStore
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.ServerKind
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.security.AppLockManager
import com.shifamily.pocketagent.ui.chrome.HostColorBadgePill
import com.shifamily.pocketagent.ui.theme.PocketColors
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import java.text.DateFormat
import java.util.Date
import java.util.Locale
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import kotlin.coroutines.resume

private data class PendingBiometricDecision(
    val decision: DeviceApprovalDecision,
    val userCode: String,
)

/**
 * Native PA-224 Pending Device Approval & Active Login Sessions screen (PA-415, mirroring iOS PA-403).
 *
 * Reachable from `ServerSwitcherSheet`, `AttentionInboxScreen`, and `NativeFleetAdminScreen`.
 * Lets an already-signed-in Android device approve a new tablet/iPad/Mac/browser QR or code
 * sign-in request without a desktop browser:
 * 1. Enter or paste the `XXXX-XXXX` verification code shown on the new device.
 * 2. Inspect the requesting device's label, raw User-Agent, IP, request time, and live expiry
 *    countdown (`POST /api/auth/device/lookup` on the root origin).
 * 3. Explicitly confirm Approve or Deny AND complete fresh `BiometricPrompt`
 *    (`BIOMETRIC_STRONG | DEVICE_CREDENTIAL`) verification before calling `/approve` or `/deny`.
 *
 * Strictly memory-only; refuses access and wipes immediately on App Lock, logout, server switch,
 * or server delete. Never auto-approves anything.
 */
@Composable
fun NativeDeviceApprovalScreen(
    approvalStore: NativeDeviceApprovalStore,
    profile: ServerProfile?,
    isLocked: Boolean,
    authDisplayName: String = "Biometrics or Device Lock",
    onRefreshAuthAvailability: (() -> Unit)? = null,
    onRequestSignIn: (() -> Unit)? = null,
    onHaptic: (NativeHapticStyle) -> Unit = {},
    onDismiss: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current
    val activity = remember(context) { context.findFragmentActivity() }
    val coroutineScope = rememberCoroutineScope()
    val uiState by approvalStore.state.collectAsState()

    var nowMs by remember { mutableLongStateOf(System.currentTimeMillis()) }
    var isAuthenticatingBiometric by remember { mutableStateOf(false) }
    var biometricErrorMessage by remember { mutableStateOf<String?>(null) }
    var pendingBiometricDecision by remember { mutableStateOf<PendingBiometricDecision?>(null) }
    var sessionPendingRevoke by remember { mutableStateOf<AuthSessionSummaryDto?>(null) }

    val authGeneration = remember { AtomicLong(0L) }
    var activePrompt by remember { mutableStateOf<BiometricPrompt?>(null) }

    val scopeLabel = if (profile?.kind == ServerKind.HUB) "Hub" else "server"

    fun cancelActiveBiometricPrompt() {
        authGeneration.incrementAndGet()
        runCatching { activePrompt?.cancelAuthentication() }
        activePrompt = null
        isAuthenticatingBiometric = false
    }

    fun cleanupAndDismiss() {
        cancelActiveBiometricPrompt()
        approvalStore.clearAll()
        onDismiss()
    }

    BackHandler(enabled = true) {
        cleanupAndDismiss()
    }

    // Live 1-second expiry countdown ticker while a pending request is visible.
    LaunchedEffect(uiState.pendingRequest?.userCode, isLocked) {
        while (!isLocked && uiState.pendingRequest != null) {
            nowMs = System.currentTimeMillis()
            delay(1_000L)
        }
    }

    LaunchedEffect(profile?.id, isLocked) {
        if (isLocked || !AppLockPolicy.allowsDeviceApprovalPresentation(isLocked = isLocked)) {
            cancelActiveBiometricPrompt()
            approvalStore.setLocked(true)
            biometricErrorMessage = null
            pendingBiometricDecision = null
            sessionPendingRevoke = null
            onDismiss()
            return@LaunchedEffect
        }
        onRefreshAuthAvailability?.invoke()
        approvalStore.loadActiveSessions(profile = profile)
    }

    DisposableEffect(Unit) {
        onDispose {
            cancelActiveBiometricPrompt()
            approvalStore.clearAll()
        }
    }

    suspend fun authenticateDeviceOwner(title: String, subtitle: String): Boolean {
        if (isLocked || !AppLockPolicy.allowsDeviceApprovalAction(isLocked = isLocked)) {
            biometricErrorMessage = "Unlock PocketAgent to confirm device approvals."
            return false
        }
        val hostActivity = activity
        if (hostActivity == null || hostActivity.isFinishing || hostActivity.isDestroyed) {
            biometricErrorMessage = "Unable to display biometric confirmation prompt right now."
            return false
        }
        val biometricManager = BiometricManager.from(hostActivity)
        val canAuth = biometricManager.canAuthenticate(AppLockManager.ALLOWED_AUTHENTICATORS)
        if (canAuth != BiometricManager.BIOMETRIC_SUCCESS) {
            biometricErrorMessage =
                "Set up a screen lock PIN, pattern, password, or biometric in Android Settings to confirm device approvals."
            return false
        }

        val gen = authGeneration.incrementAndGet()
        isAuthenticatingBiometric = true
        biometricErrorMessage = null

        return try {
            suspendCancellableCoroutine { cont ->
                val resumed = AtomicBoolean(false)
                val executor = ContextCompat.getMainExecutor(hostActivity)
                val prompt = BiometricPrompt(
                    hostActivity,
                    executor,
                    object : BiometricPrompt.AuthenticationCallback() {
                        override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                            activePrompt = null
                            val valid = authGeneration.get() == gen && !isLocked
                            if (resumed.compareAndSet(false, true) && cont.isActive) {
                                cont.resume(valid)
                            }
                        }

                        override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
                            activePrompt = null
                            if (authGeneration.get() == gen) {
                                val cancelled = errorCode == BiometricPrompt.ERROR_USER_CANCELED ||
                                    errorCode == BiometricPrompt.ERROR_NEGATIVE_BUTTON ||
                                    errorCode == BiometricPrompt.ERROR_CANCELED
                                biometricErrorMessage = if (cancelled) {
                                    "Confirmation cancelled."
                                } else {
                                    errString.toString()
                                }
                            }
                            if (resumed.compareAndSet(false, true) && cont.isActive) {
                                cont.resume(false)
                            }
                        }
                    },
                )
                activePrompt = prompt
                cont.invokeOnCancellation {
                    runCatching { prompt.cancelAuthentication() }
                    activePrompt = null
                }
                val promptInfo = BiometricPrompt.PromptInfo.Builder()
                    .setTitle(title)
                    .setSubtitle(subtitle)
                    .setAllowedAuthenticators(AppLockManager.ALLOWED_AUTHENTICATORS)
                    .build()
                try {
                    prompt.authenticate(promptInfo)
                } catch (_: Exception) {
                    activePrompt = null
                    biometricErrorMessage = "Unable to display biometric prompt."
                    if (resumed.compareAndSet(false, true) && cont.isActive) {
                        cont.resume(false)
                    }
                }
            }
        } finally {
            if (authGeneration.get() == gen) {
                isAuthenticatingBiometric = false
            }
        }
    }

    fun performBiometricDecision(decision: DeviceApprovalDecision, expectedUserCode: String) {
        if (isLocked || isAuthenticatingBiometric) return
        val req = approvalStore.currentState.pendingRequest ?: return
        if (req.userCode != expectedUserCode) return
        coroutineScope.launch {
            val title = if (decision == DeviceApprovalDecision.APPROVE) {
                "Approve Device Sign-In"
            } else {
                "Deny Device Sign-In"
            }
            val subtitle = if (decision == DeviceApprovalDecision.APPROVE) {
                "Confirm to approve ${req.deviceLabel} ($expectedUserCode) on this $scopeLabel."
            } else {
                "Confirm to deny ${req.deviceLabel} ($expectedUserCode)."
            }
            val authenticated = authenticateDeviceOwner(title = title, subtitle = subtitle)
            if (!authenticated || isLocked) return@launch
            val succeeded = when (decision) {
                DeviceApprovalDecision.APPROVE -> approvalStore.approvePending(
                    profile = profile,
                    explicitHumanAction = true,
                    biometricAuthenticated = true,
                    nowMs = System.currentTimeMillis(),
                    expectedUserCode = expectedUserCode,
                )
                DeviceApprovalDecision.DENY -> approvalStore.denyPending(
                    profile = profile,
                    explicitHumanAction = true,
                    biometricAuthenticated = true,
                    nowMs = System.currentTimeMillis(),
                    expectedUserCode = expectedUserCode,
                )
            }
            onHaptic(if (succeeded) NativeHapticStyle.SUCCESS else NativeHapticStyle.ERROR)
        }
    }

    fun performBiometricSessionRevoke(session: AuthSessionSummaryDto) {
        if (isLocked || isAuthenticatingBiometric) return
        coroutineScope.launch {
            val authenticated = authenticateDeviceOwner(
                title = "Sign Out Device Session",
                subtitle = "Confirm to revoke ${session.deviceLabel} (${session.idPrefix}).",
            )
            if (!authenticated || isLocked) return@launch
            val outcome = approvalStore.revokeSession(
                profile = profile,
                sessionPublicId = session.id,
                explicitHumanAction = true,
                biometricAuthenticated = true,
            )
            onHaptic(if (outcome != null) NativeHapticStyle.SUCCESS else NativeHapticStyle.ERROR)
        }
    }

    Surface(
        color = PocketColors.Elevated,
        modifier = modifier
            .fillMaxSize()
            .statusBarsPadding()
            .navigationBarsPadding()
            .semantics { testTagsAsResourceId = true }
            .testTag("deviceApproval.sheet"),
    ) {
        Column(modifier = Modifier.fillMaxSize()) {
            // Top bar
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
                                if (!isLocked && !uiState.isLoadingSessions && profile != null) {
                                    onHaptic(NativeHapticStyle.LIGHT)
                                    coroutineScope.launch {
                                        approvalStore.loadActiveSessions(profile = profile)
                                    }
                                }
                            },
                            enabled = !isLocked && !uiState.isLoadingSessions && profile != null,
                            modifier = Modifier.testTag("deviceApproval.refreshButton"),
                        ) {
                            if (uiState.isLoadingSessions) {
                                CircularProgressIndicator(
                                    modifier = Modifier.size(18.dp),
                                    strokeWidth = 2.dp,
                                    color = PocketColors.Accent,
                                )
                            } else {
                                Icon(
                                    imageVector = Icons.Rounded.Refresh,
                                    contentDescription = "Refresh active login sessions",
                                    tint = PocketColors.Text,
                                )
                            }
                        }

                        Column(modifier = Modifier.weight(1f).padding(horizontal = 4.dp)) {
                            Text(
                                text = "Approve Device",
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

                        TextButton(
                            onClick = ::cleanupAndDismiss,
                            modifier = Modifier.testTag("deviceApproval.doneButton"),
                        ) {
                            Text(
                                text = "Done",
                                fontWeight = FontWeight.SemiBold,
                                color = PocketColors.Accent,
                            )
                        }
                    }
                    HorizontalDivider(color = PocketColors.Border)
                }
            }

            if (isLocked || !AppLockPolicy.allowsDeviceApprovalPresentation(isLocked = isLocked)) {
                AdminLockedPlaceholder(
                    message = "Unlock PocketAgent to review or approve device sign-in requests.",
                    testTag = "deviceApproval.lockedPlaceholder",
                )
            } else {
                Box(
                    modifier = Modifier.fillMaxSize(),
                    contentAlignment = Alignment.TopCenter,
                ) {
                    LazyColumn(
                        modifier = Modifier
                            .fillMaxSize()
                            .widthIn(max = 760.dp)
                            .testTag("deviceApproval.list"),
                        contentPadding = PaddingValues(16.dp),
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        // Server header card
                        if (profile != null) {
                            item(key = "header") {
                                AdminCard {
                                    Row(
                                        verticalAlignment = Alignment.Top,
                                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                                    ) {
                                        Icon(
                                            imageVector = Icons.Rounded.VpnKey,
                                            contentDescription = null,
                                            tint = PocketColors.Accent,
                                            modifier = Modifier.size(24.dp).padding(top = 2.dp),
                                        )
                                        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                            Row(
                                                verticalAlignment = Alignment.CenterVertically,
                                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                                            ) {
                                                Text(
                                                    text = profile.name,
                                                    style = MaterialTheme.typography.titleSmall,
                                                    fontWeight = FontWeight.SemiBold,
                                                    color = PocketColors.Text,
                                                )
                                                HostColorTagResolver.resolveBadge(profile = profile)?.let { badge ->
                                                    HostColorBadgePill(badge = badge, compact = true)
                                                }
                                            }
                                            Text(
                                                text = "Origin-level PA-224 device approval for this $scopeLabel. Requires explicit review and $authDisplayName confirmation.",
                                                style = MaterialTheme.typography.bodySmall,
                                                color = PocketColors.TextDim,
                                            )
                                        }
                                    }
                                }
                            }
                        }

                        // Notice banner
                        val notice = uiState.noticeMessage
                        if (!notice.isNullOrBlank()) {
                            item(key = "notice") {
                                AdminBanner(
                                    message = notice,
                                    isError = false,
                                    testTag = "deviceApproval.noticeBanner",
                                )
                            }
                        }

                        // Error banner
                        val err = biometricErrorMessage ?: uiState.errorMessage
                        if (!err.isNullOrBlank()) {
                            item(key = "error") {
                                AdminBanner(
                                    message = err,
                                    isError = true,
                                    actionLabel = if (uiState.requiresWebLogin && onRequestSignIn != null) "Sign In" else null,
                                    onAction = if (uiState.requiresWebLogin && onRequestSignIn != null) {
                                        {
                                            cleanupAndDismiss()
                                            onRequestSignIn()
                                        }
                                    } else {
                                        null
                                    },
                                    testTag = "deviceApproval.errorBanner",
                                )
                            }
                        }

                        // Step 1 or Step 2
                        val pending = uiState.pendingRequest
                        if (pending != null) {
                            item(key = "review") {
                                PendingDeviceReviewCard(
                                    request = pending,
                                    nowMs = nowMs,
                                    scopeLabel = scopeLabel,
                                    authDisplayName = authDisplayName,
                                    busy = uiState.isSubmittingDecision || isAuthenticatingBiometric,
                                    isLocked = isLocked,
                                    onApproveClick = {
                                        biometricErrorMessage = null
                                        pendingBiometricDecision = PendingBiometricDecision(
                                            decision = DeviceApprovalDecision.APPROVE,
                                            userCode = pending.userCode,
                                        )
                                    },
                                    onDenyClick = {
                                        biometricErrorMessage = null
                                        pendingBiometricDecision = PendingBiometricDecision(
                                            decision = DeviceApprovalDecision.DENY,
                                            userCode = pending.userCode,
                                        )
                                    },
                                    onCancelClick = {
                                        biometricErrorMessage = null
                                        approvalStore.cancelPendingReview()
                                    },
                                )
                            }
                        } else {
                            item(key = "entry") {
                                CodeEntryCard(
                                    codeInput = uiState.codeInput,
                                    isLookingUp = uiState.isLookingUp,
                                    enabled = !isLocked && profile != null,
                                    onCodeChange = { approvalStore.updateCodeInput(it) },
                                    onPasteClick = {
                                        val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                                        val clip = cm?.primaryClip?.takeIf { it.itemCount > 0 }
                                            ?.getItemAt(0)?.coerceToText(context)?.toString()
                                        if (!clip.isNullOrEmpty()) {
                                            approvalStore.updateCodeInput(clip)
                                        }
                                    },
                                    onLookupClick = {
                                        biometricErrorMessage = null
                                        onHaptic(NativeHapticStyle.LIGHT)
                                        coroutineScope.launch {
                                            approvalStore.lookup(profile = profile)
                                        }
                                    },
                                )
                            }
                        }

                        // Active Login Sessions section header
                        item(key = "sessionsHeader") {
                            Text(
                                text = "ACTIVE LOGIN SESSIONS",
                                style = MaterialTheme.typography.labelSmall,
                                fontWeight = FontWeight.SemiBold,
                                color = PocketColors.TextDim,
                                modifier = Modifier.padding(start = 4.dp, top = 4.dp),
                            )
                        }

                        if (uiState.isLoadingSessions && uiState.activeSessions.isEmpty()) {
                            item(key = "sessionsLoading") {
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
                                            text = "Loading active sessions…",
                                            style = MaterialTheme.typography.bodySmall,
                                            color = PocketColors.TextDim,
                                        )
                                    }
                                }
                            }
                        } else if (uiState.activeSessions.isEmpty()) {
                            item(key = "sessionsEmpty") {
                                AdminCard(modifier = Modifier.testTag("deviceApproval.sessionsSection")) {
                                    Text(
                                        text = "No active login sessions loaded.",
                                        style = MaterialTheme.typography.bodySmall,
                                        color = PocketColors.TextDim,
                                    )
                                }
                            }
                        } else {
                            items(
                                items = uiState.activeSessions,
                                key = { "session-${it.id}" },
                            ) { session ->
                                ActiveSessionRowCard(
                                    session = session,
                                    isRevoking = session.id in uiState.revokingSessionIds,
                                    isLocked = isLocked,
                                    onRevokeClick = { sessionPendingRevoke = session },
                                )
                            }
                        }

                        item(key = "sessionsFooter") {
                            Text(
                                text = "Session IDs are one-way SHA-256 prefixes. Raw session cookies are never exposed.",
                                style = MaterialTheme.typography.labelSmall,
                                color = PocketColors.TextDim,
                                modifier = Modifier.padding(horizontal = 4.dp),
                            )
                        }
                    }
                }
            }
        }
    }

    // Explicit human confirmation dialog before triggering BiometricPrompt for Approve / Deny
    val pendingDecision = pendingBiometricDecision
    val currentPending = uiState.pendingRequest
    if (pendingDecision != null &&
        currentPending != null &&
        currentPending.userCode == pendingDecision.userCode &&
        !isLocked
    ) {
        val isApprove = pendingDecision.decision == DeviceApprovalDecision.APPROVE
        AlertDialog(
            onDismissRequest = { pendingBiometricDecision = null },
            containerColor = PocketColors.Background,
            modifier = Modifier.semantics { testTagsAsResourceId = true },
            title = {
                Text(
                    text = if (isApprove) {
                        "Approve this device with $authDisplayName?"
                    } else {
                        "Deny this device sign-in request?"
                    },
                    style = MaterialTheme.typography.titleMedium,
                    fontWeight = FontWeight.SemiBold,
                    color = PocketColors.Text,
                )
            },
            text = {
                Text(
                    text = if (isApprove) {
                        "You are about to grant ${currentPending.deviceLabel} (${currentPending.ip}) a full login session on this $scopeLabel. $authDisplayName verification is required."
                    } else {
                        "Reject the sign-in request from ${currentPending.deviceLabel} (${currentPending.ip}). $authDisplayName verification is required."
                    },
                    style = MaterialTheme.typography.bodySmall,
                    color = PocketColors.TextDim,
                )
            },
            confirmButton = {
                Button(
                    onClick = {
                        pendingBiometricDecision = null
                        performBiometricDecision(
                            decision = pendingDecision.decision,
                            expectedUserCode = pendingDecision.userCode,
                        )
                    },
                    colors = ButtonDefaults.buttonColors(
                        containerColor = if (isApprove) PocketColors.Ok else PocketColors.Danger,
                        contentColor = Color.White,
                    ),
                    modifier = Modifier.testTag(
                        if (isApprove) "deviceApproval.confirmApproveButton" else "deviceApproval.confirmDenyButton",
                    ),
                ) {
                    Text(
                        text = if (isApprove) {
                            "Confirm & Approve (${pendingDecision.userCode})"
                        } else {
                            "Confirm & Deny (${pendingDecision.userCode})"
                        },
                    )
                }
            },
            dismissButton = {
                TextButton(onClick = { pendingBiometricDecision = null }) {
                    Text("Cancel", color = PocketColors.TextDim)
                }
            },
        )
    }

    // Explicit human confirmation dialog before triggering BiometricPrompt for session revoke
    val revokeTarget = sessionPendingRevoke
    if (revokeTarget != null && !isLocked) {
        AlertDialog(
            onDismissRequest = { sessionPendingRevoke = null },
            containerColor = PocketColors.Background,
            modifier = Modifier.semantics { testTagsAsResourceId = true },
            title = {
                Text(
                    text = "Sign out ${revokeTarget.deviceLabel}?",
                    style = MaterialTheme.typography.titleMedium,
                    fontWeight = FontWeight.SemiBold,
                    color = PocketColors.Text,
                )
            },
            text = {
                Text(
                    text = "Revokes session ${revokeTarget.idPrefix} immediately. $authDisplayName verification is required.",
                    style = MaterialTheme.typography.bodySmall,
                    color = PocketColors.TextDim,
                )
            },
            confirmButton = {
                Button(
                    onClick = {
                        sessionPendingRevoke = null
                        performBiometricSessionRevoke(revokeTarget)
                    },
                    colors = ButtonDefaults.buttonColors(
                        containerColor = PocketColors.Danger,
                        contentColor = Color.White,
                    ),
                    modifier = Modifier.testTag("deviceApproval.confirmRevokeSessionButton"),
                ) {
                    Text("Sign Out Session")
                }
            },
            dismissButton = {
                TextButton(onClick = { sessionPendingRevoke = null }) {
                    Text("Cancel", color = PocketColors.TextDim)
                }
            },
        )
    }
}

@Composable
private fun CodeEntryCard(
    codeInput: String,
    isLookingUp: Boolean,
    enabled: Boolean,
    onCodeChange: (String) -> Unit,
    onPasteClick: () -> Unit,
    onLookupClick: () -> Unit,
) {
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Text(
            text = "VERIFICATION CODE",
            style = MaterialTheme.typography.labelSmall,
            fontWeight = FontWeight.SemiBold,
            color = PocketColors.TextDim,
            modifier = Modifier.padding(start = 4.dp),
        )
        AdminCard {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Text(
                    text = "On your new tablet, iPad, Mac, or browser, scan the QR code or tap \"Sign in with another device\", then enter the 8-character code shown there.",
                    style = MaterialTheme.typography.bodySmall,
                    color = PocketColors.TextDim,
                )
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    var textFieldValue by remember {
                        mutableStateOf(TextFieldValue(text = codeInput, selection = TextRange(codeInput.length)))
                    }
                    LaunchedEffect(codeInput) {
                        if (textFieldValue.text != codeInput) {
                            textFieldValue = TextFieldValue(
                                text = codeInput,
                                selection = TextRange(codeInput.length),
                            )
                        }
                    }
                    OutlinedTextField(
                        value = textFieldValue,
                        onValueChange = { incoming ->
                            val cursorEnd = incoming.selection.end.coerceIn(0, incoming.text.length)
                            val alnumBefore = DeviceApprovalCodeFormatter.stripNonAlphanumerics(
                                incoming.text.substring(0, cursorEnd),
                            ).length
                            val formatted = DeviceApprovalCodeFormatter.format(incoming.text)
                            val mappedCursor = (if (alnumBefore > 4) alnumBefore + 1 else alnumBefore)
                                .coerceIn(0, formatted.length)
                            textFieldValue = TextFieldValue(
                                text = formatted,
                                selection = TextRange(mappedCursor),
                            )
                            onCodeChange(formatted)
                        },
                        placeholder = {
                            Text(
                                text = "XXXX-XXXX",
                                fontFamily = FontFamily.Monospace,
                                color = PocketColors.TextDim,
                            )
                        },
                        singleLine = true,
                        enabled = enabled && !isLookingUp,
                        textStyle = MaterialTheme.typography.titleMedium.copy(
                            fontFamily = FontFamily.Monospace,
                            fontWeight = FontWeight.SemiBold,
                            color = PocketColors.Text,
                            letterSpacing = 1.5.sp,
                        ),
                        keyboardOptions = KeyboardOptions(
                            capitalization = KeyboardCapitalization.Characters,
                            autoCorrectEnabled = false,
                            keyboardType = KeyboardType.Ascii,
                        ),
                        colors = OutlinedTextFieldDefaults.colors(
                            focusedBorderColor = PocketColors.Accent,
                            unfocusedBorderColor = PocketColors.BorderStrong,
                            focusedContainerColor = PocketColors.Background,
                            unfocusedContainerColor = PocketColors.Background,
                        ),
                        shape = RoundedCornerShape(10.dp),
                        modifier = Modifier
                            .weight(1f)
                            .testTag("deviceApproval.codeField"),
                    )

                    OutlinedIconButton(
                        onClick = onPasteClick,
                        enabled = enabled && !isLookingUp,
                        shape = RoundedCornerShape(10.dp),
                        border = BorderStroke(1.dp, PocketColors.BorderStrong),
                        modifier = Modifier
                            .size(52.dp)
                            .testTag("deviceApproval.pasteButton"),
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.ContentPaste,
                            contentDescription = "Paste verification code",
                            tint = PocketColors.Text,
                        )
                    }
                }

                Button(
                    onClick = onLookupClick,
                    enabled = enabled && !isLookingUp && DeviceApprovalCodeFormatter.isLookupReady(codeInput),
                    colors = ButtonDefaults.buttonColors(
                        containerColor = PocketColors.Accent,
                        contentColor = PocketColors.OnAccent,
                    ),
                    shape = RoundedCornerShape(10.dp),
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(46.dp)
                        .testTag("deviceApproval.lookupButton"),
                ) {
                    if (isLookingUp) {
                        CircularProgressIndicator(
                            modifier = Modifier.size(16.dp),
                            strokeWidth = 2.dp,
                            color = Color.White,
                        )
                        Spacer(Modifier.width(8.dp))
                        Text("Looking up code…", fontWeight = FontWeight.SemiBold)
                    } else {
                        Icon(Icons.Rounded.Search, contentDescription = null, modifier = Modifier.size(18.dp))
                        Spacer(Modifier.width(6.dp))
                        Text("Review Device Request", fontWeight = FontWeight.SemiBold)
                    }
                }
            }
        }
    }
}

@Composable
private fun PendingDeviceReviewCard(
    request: DeviceAuthPendingRequestDto,
    nowMs: Long,
    scopeLabel: String,
    authDisplayName: String,
    busy: Boolean,
    isLocked: Boolean,
    onApproveClick: () -> Unit,
    onDenyClick: () -> Unit,
    onCancelClick: () -> Unit,
) {
    val expired = request.isExpired(atMs = nowMs)
    val remaining = request.remainingText(atMs = nowMs)

    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Text(
            text = "INCOMING DEVICE REQUEST",
            style = MaterialTheme.typography.labelSmall,
            fontWeight = FontWeight.SemiBold,
            color = PocketColors.TextDim,
            modifier = Modifier.padding(start = 4.dp),
        )
        AdminCard(modifier = Modifier.testTag("deviceApproval.reviewSection")) {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Icon(
                        imageVector = deviceIconForLabel(request.deviceLabel),
                        contentDescription = null,
                        tint = if (expired) PocketColors.Danger else PocketColors.Accent,
                        modifier = Modifier.size(28.dp),
                    )
                    Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text(
                            text = request.deviceLabel,
                            style = MaterialTheme.typography.titleMedium,
                            fontWeight = FontWeight.SemiBold,
                            color = PocketColors.Text,
                        )
                        Text(
                            text = request.userCode,
                            style = MaterialTheme.typography.titleMedium,
                            fontFamily = FontFamily.Monospace,
                            fontWeight = FontWeight.Bold,
                            color = PocketColors.Accent,
                            letterSpacing = 1.sp,
                        )
                    }
                    AdminStatusPill(
                        text = if (expired) "Expired" else "Expires in $remaining",
                        color = if (expired) PocketColors.Danger else PocketColors.Warn,
                        modifier = Modifier.testTag("deviceApproval.expiryBadge"),
                    )
                }

                HorizontalDivider(color = PocketColors.Border)

                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    MetaRow(label = "IP Address", value = request.ip, monospaced = true)
                    MetaRow(label = "Requested", value = formatAdminTimestamp(request.createdAt), monospaced = false)
                    MetaRow(label = "User-Agent", value = request.userAgent ?: "Not reported", monospaced = false)
                }

                Surface(
                    shape = RoundedCornerShape(8.dp),
                    color = PocketColors.Accent.copy(alpha = 0.08f),
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(10.dp),
                        verticalAlignment = Alignment.Top,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Fingerprint,
                            contentDescription = null,
                            tint = PocketColors.Accent,
                            modifier = Modifier.size(18.dp).padding(top = 1.dp),
                        )
                        Text(
                            text = "Only approve if you initiated this sign-in yourself. Approving grants a full browser cookie session on this $scopeLabel and requires $authDisplayName confirmation.",
                            style = MaterialTheme.typography.bodySmall,
                            color = PocketColors.TextDim,
                        )
                    }
                }

                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Button(
                        onClick = onApproveClick,
                        enabled = !busy && !expired && !isLocked,
                        colors = ButtonDefaults.buttonColors(
                            containerColor = PocketColors.Ok,
                            contentColor = Color.White,
                        ),
                        shape = RoundedCornerShape(10.dp),
                        modifier = Modifier
                            .weight(1f)
                            .height(44.dp)
                            .testTag("deviceApproval.approveButton"),
                    ) {
                        Icon(Icons.Rounded.Fingerprint, contentDescription = null, modifier = Modifier.size(18.dp))
                        Spacer(Modifier.width(6.dp))
                        Text(if (busy) "Verifying…" else "Approve", fontWeight = FontWeight.SemiBold)
                    }

                    OutlinedButton(
                        onClick = onDenyClick,
                        enabled = !busy && !expired && !isLocked,
                        border = BorderStroke(1.dp, PocketColors.Danger),
                        colors = ButtonDefaults.outlinedButtonColors(contentColor = PocketColors.Danger),
                        shape = RoundedCornerShape(10.dp),
                        modifier = Modifier
                            .weight(1f)
                            .height(44.dp)
                            .testTag("deviceApproval.denyButton"),
                    ) {
                        Icon(Icons.Rounded.Block, contentDescription = null, modifier = Modifier.size(18.dp))
                        Spacer(Modifier.width(6.dp))
                        Text("Deny", fontWeight = FontWeight.SemiBold)
                    }
                }

                TextButton(
                    onClick = onCancelClick,
                    enabled = !busy,
                    modifier = Modifier
                        .align(Alignment.CenterHorizontally)
                        .testTag("deviceApproval.cancelReviewButton"),
                ) {
                    Text("Cancel & Enter Another Code", color = PocketColors.TextDim)
                }
            }
        }
    }
}

@Composable
private fun ActiveSessionRowCard(
    session: AuthSessionSummaryDto,
    isRevoking: Boolean,
    isLocked: Boolean,
    onRevokeClick: () -> Unit,
) {
    AdminCard {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Icon(
                imageVector = deviceIconForLabel(session.deviceLabel),
                contentDescription = null,
                tint = if (session.current) PocketColors.Ok else PocketColors.TextDim,
                modifier = Modifier.size(22.dp),
            )
            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Text(
                        text = session.deviceLabel,
                        style = MaterialTheme.typography.bodyMedium,
                        fontWeight = FontWeight.Medium,
                        color = PocketColors.Text,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    if (session.current) {
                        AdminStatusPill(text = "This device", color = PocketColors.Ok)
                    }
                }
                Text(
                    text = "ID ${session.idPrefix} · Seen ${formatAdminTimestamp(session.lastSeenAt)}",
                    style = MaterialTheme.typography.labelSmall,
                    fontFamily = FontFamily.Monospace,
                    color = PocketColors.TextDim,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            if (!session.current) {
                OutlinedButton(
                    onClick = onRevokeClick,
                    enabled = !isRevoking && !isLocked,
                    border = BorderStroke(1.dp, PocketColors.Danger),
                    colors = ButtonDefaults.outlinedButtonColors(contentColor = PocketColors.Danger),
                    contentPadding = PaddingValues(horizontal = 10.dp, vertical = 4.dp),
                    modifier = Modifier.testTag("deviceApproval.revokeSession.${session.idPrefix}"),
                ) {
                    if (isRevoking) {
                        CircularProgressIndicator(
                            modifier = Modifier.size(14.dp),
                            strokeWidth = 2.dp,
                            color = PocketColors.Danger,
                        )
                    } else {
                        Text("Sign Out", style = MaterialTheme.typography.labelSmall, fontWeight = FontWeight.SemiBold)
                    }
                }
            }
        }
    }
}

@Composable
private fun MetaRow(label: String, value: String, monospaced: Boolean) {
    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.Top,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(
            text = label,
            style = MaterialTheme.typography.labelSmall,
            fontWeight = FontWeight.SemiBold,
            color = PocketColors.TextDim,
            modifier = Modifier.width(82.dp),
        )
        SelectionContainer(modifier = Modifier.weight(1f)) {
            Text(
                text = value,
                style = MaterialTheme.typography.bodySmall,
                fontFamily = if (monospaced) FontFamily.Monospace else FontFamily.Default,
                color = PocketColors.Text,
            )
        }
    }
}

private fun deviceIconForLabel(label: String): ImageVector {
    val lower = label.lowercase(Locale.US)
    return when {
        lower.contains("ipad") || lower.contains("tablet") -> Icons.Rounded.Tablet
        lower.contains("iphone") -> Icons.Rounded.PhoneIphone
        lower.contains("mac") -> Icons.Rounded.LaptopMac
        lower.contains("android") -> Icons.Rounded.PhoneAndroid
        lower.contains("windows") || lower.contains("linux") -> Icons.Rounded.Computer
        else -> Icons.Rounded.Devices
    }
}

internal fun Context.findFragmentActivity(): FragmentActivity? {
    var current: Context? = this
    while (current is ContextWrapper) {
        if (current is FragmentActivity) return current
        current = current.baseContext
    }
    return current as? FragmentActivity
}

internal fun formatAdminTimestamp(epochMs: Long): String = runCatching {
    DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.SHORT).format(Date(epochMs))
}.getOrDefault("")

// ---- Shared Admin UI Primitives (internal to `ui.admin`) ----

@Composable
internal fun AdminCard(
    modifier: Modifier = Modifier,
    content: @Composable () -> Unit,
) {
    Surface(
        shape = RoundedCornerShape(14.dp),
        color = PocketColors.Background,
        border = BorderStroke(1.dp, PocketColors.Border),
        modifier = modifier.fillMaxWidth(),
    ) {
        Box(modifier = Modifier.padding(14.dp)) {
            content()
        }
    }
}

@Composable
internal fun AdminStatusPill(
    text: String,
    color: Color,
    modifier: Modifier = Modifier,
) {
    Surface(
        shape = CircleShape,
        color = color.copy(alpha = 0.14f),
        modifier = modifier,
    ) {
        Text(
            text = text,
            fontSize = 11.sp,
            fontWeight = FontWeight.SemiBold,
            color = color,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.padding(horizontal = 8.dp, vertical = 2.5.dp),
        )
    }
}

@Composable
internal fun AdminBanner(
    message: String,
    isError: Boolean,
    actionLabel: String? = null,
    onAction: (() -> Unit)? = null,
    testTag: String? = null,
) {
    val tint = if (isError) PocketColors.Danger else PocketColors.Ok
    Surface(
        shape = RoundedCornerShape(12.dp),
        color = tint.copy(alpha = 0.08f),
        border = BorderStroke(1.dp, tint.copy(alpha = 0.25f)),
        modifier = Modifier
            .fillMaxWidth()
            .then(if (testTag != null) Modifier.testTag(testTag) else Modifier),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Icon(
                imageVector = if (isError) Icons.Rounded.Warning else Icons.Rounded.CheckCircle,
                contentDescription = null,
                tint = tint,
                modifier = Modifier.size(18.dp),
            )
            Text(
                text = message,
                style = MaterialTheme.typography.bodySmall,
                color = if (isError) PocketColors.Danger else PocketColors.Text,
                modifier = Modifier.weight(1f),
            )
            if (actionLabel != null && onAction != null) {
                TextButton(
                    onClick = onAction,
                    contentPadding = PaddingValues(horizontal = 8.dp, vertical = 2.dp),
                ) {
                    Text(actionLabel, fontWeight = FontWeight.SemiBold, color = PocketColors.Accent)
                }
            }
        }
    }
}

@Composable
internal fun AdminLockedPlaceholder(
    message: String,
    testTag: String,
) {
    Box(
        modifier = Modifier
            .fillMaxSize()
            .padding(24.dp)
            .testTag(testTag),
        contentAlignment = Alignment.Center,
    ) {
        Column(
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Icon(
                imageVector = Icons.Rounded.Lock,
                contentDescription = null,
                tint = PocketColors.TextDim,
                modifier = Modifier.size(34.dp),
            )
            Text(
                text = message,
                style = MaterialTheme.typography.bodyMedium,
                color = PocketColors.TextDim,
                textAlign = TextAlign.Center,
            )
        }
    }
}

@Composable
internal fun AdminSectionHeader(text: String) {
    Text(
        text = text.uppercase(Locale.US),
        style = MaterialTheme.typography.labelSmall,
        fontWeight = FontWeight.SemiBold,
        color = PocketColors.TextDim,
        modifier = Modifier.padding(start = 4.dp, top = 4.dp),
    )
}

@Composable
internal fun AdminStatusDot(color: Color, sizeDp: Int = 8) {
    Box(
        modifier = Modifier
            .size(sizeDp.dp)
            .background(color, CircleShape),
    )
}
