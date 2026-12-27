package com.shifamily.pocketagent.actions

import android.app.Activity
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.view.WindowManager
import android.widget.Toast
import androidx.activity.compose.setContent
import androidx.appcompat.app.AppCompatActivity
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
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
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.lifecycleScope
import com.shifamily.pocketagent.MainActivity
import com.shifamily.pocketagent.PocketAgentApplication
import com.shifamily.pocketagent.core.AppLockPolicy
import com.shifamily.pocketagent.core.HeadlessActionKind
import com.shifamily.pocketagent.core.HeadlessActionRequest
import com.shifamily.pocketagent.core.HeadlessActionRequestValidator
import com.shifamily.pocketagent.core.HeadlessActionValidationResult
import com.shifamily.pocketagent.core.HeadlessAppLockChecker
import com.shifamily.pocketagent.core.HeadlessAutomationConstants
import com.shifamily.pocketagent.core.HeadlessAutomationPolicy
import com.shifamily.pocketagent.core.HeadlessCallerDecision
import com.shifamily.pocketagent.core.HeadlessCaptureResult
import com.shifamily.pocketagent.core.HeadlessClient
import com.shifamily.pocketagent.core.HeadlessClientError
import com.shifamily.pocketagent.core.HeadlessInvocationSurface
import com.shifamily.pocketagent.ui.theme.PocketAgentTheme
import com.shifamily.pocketagent.ui.theme.PocketColors
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

/** Structured outcome returned to cryptographically verified external automation callers. */
data class HeadlessActionOutcome(
    val ok: Boolean,
    val dialog: String,
    val errorCode: String? = null,
    val runningAgents: Int? = null,
    val pendingApprovals: Int? = null,
    val needsApproval: Boolean = false,
    val queuedOffline: Boolean = false,
    val chatId: String? = null,
) {
    fun toResultBundle(): Bundle = Bundle().apply {
        putBoolean(PocketAgentAppActions.RESULT_EXTRA_OK, ok)
        putString(PocketAgentAppActions.RESULT_EXTRA_DIALOG, dialog)
        errorCode?.let { putString(PocketAgentAppActions.RESULT_EXTRA_ERROR_CODE, it) }
        runningAgents?.let { putInt(PocketAgentAppActions.RESULT_EXTRA_RUNNING_AGENTS, it) }
        pendingApprovals?.let { putInt(PocketAgentAppActions.RESULT_EXTRA_PENDING_APPROVALS, it) }
        putBoolean(PocketAgentAppActions.RESULT_EXTRA_NEEDS_APPROVAL, needsApproval)
        putBoolean(PocketAgentAppActions.RESULT_EXTRA_QUEUED_OFFLINE, queuedOffline)
        chatId?.let { putString(PocketAgentAppActions.RESULT_EXTRA_CHAT_ID, it) }
    }
}

/**
 * Shared headless execution coordinator for Android App Actions and opt-in Tasker-compatible
 * explicit intents (PA-378, mirroring iOS `HeadlessPocketAgentIntents.swift`).
 *
 * Security invariants:
 * - External headless automation is **disabled by default** (`ExternalAutomationManager.isEnabled == false`).
 * - Evaluates [HeadlessAutomationPolicy.evaluate] fail-closed BEFORE any network call, queue
 *   write, or result emission: requires BOTH explicit opt-in AND a constant-time match of the
 *   per-install `automation_key` secret, plus unlocked [AppLockPolicy.allowsHeadlessExecution].
 * - Never executes `ASK_POCKET_AGENT` or `CHECK_STATUS` for an unverified caller and never
 *   returns their results to an unverified caller.
 * - Uses Keystore-mirrored cookies via [EncryptedSessionCookieMirror] (zero WebView boot).
 * - Rejects raw shell commands and approval-bypass extras via [HeadlessActionRequestValidator].
 * - Never auto-approves any tool call (reports `"Approval needed — open PocketAgent to review."`).
 * - Never logs prompts, notes, transcripts, automation keys, or session cookies.
 */
object PocketAgentAppActions {
    const val ACTION_CAPTURE = "com.shifamily.pocketagent.action.CAPTURE"
    const val ACTION_CHECK_STATUS = "com.shifamily.pocketagent.action.CHECK_STATUS"
    const val ACTION_ASK_POCKET_AGENT = "com.shifamily.pocketagent.action.ASK_POCKET_AGENT"
    const val ACTION_OPEN_QUICK_CAPTURE = "com.shifamily.pocketagent.action.OPEN_QUICK_CAPTURE"

    const val EXTRA_AUTOMATION_KEY = HeadlessAutomationConstants.EXTRA_AUTOMATION_KEY
    const val EXTRA_SILENT = "silent"

    const val RESULT_EXTRA_OK = "ok"
    const val RESULT_EXTRA_DIALOG = "dialog"
    const val RESULT_EXTRA_ERROR_CODE = "error_code"
    const val RESULT_EXTRA_RUNNING_AGENTS = "running_agents"
    const val RESULT_EXTRA_PENDING_APPROVALS = "pending_approvals"
    const val RESULT_EXTRA_NEEDS_APPROVAL = "needs_approval"
    const val RESULT_EXTRA_QUEUED_OFFLINE = "queued_offline"
    const val RESULT_EXTRA_CHAT_ID = "chat_id"

    fun createClient(app: PocketAgentApplication): HeadlessClient = HeadlessClient(
        transport = OkHttpHeadlessTransport(),
        cookieHeaderProvider = { origin ->
            app.sessionCookieMirror.resolveCookieHeaderFor(origin, allowCookieManagerFallback = true)
        },
        lockChecker = HeadlessAppLockChecker {
            !AppLockPolicy.allowsHeadlessExecution(
                isAppLockEnabled = app.appLockManager.isEnabled,
                isAppLocked = app.appLockManager.isLocked,
            )
        },
        queueStore = app.captureQueueCoordinator.store,
        hintsProvider = app.captureQueueCoordinator.headlessTargetHintsProvider,
    )

    /**
     * Evaluates caller authorization without making any network calls, queue writes, or state changes.
     */
    fun authorizeCaller(
        app: PocketAgentApplication,
        intent: Intent?,
        surface: HeadlessInvocationSurface,
    ): Pair<HeadlessActionKind?, HeadlessCallerDecision> {
        val kind = HeadlessActionKind.fromActionName(intent?.action)
            ?: return null to HeadlessCallerDecision.DenyUnauthorized(
                message = "Unsupported PocketAgent action.",
                errorCode = "invalid_request",
            )
        val providedSecret = intent?.getStringExtra(EXTRA_AUTOMATION_KEY)
        val decision = app.externalAutomationManager.evaluateCaller(
            surface = surface,
            kind = kind,
            providedSecret = providedSecret,
            isAppLockEnabled = app.appLockManager.isEnabled,
            isAppLocked = app.appLockManager.isLocked,
        )
        return kind to decision
    }

    /**
     * Validates an incoming `CAPTURE` / `actions.intent.CREATE_NOTE` intent for interactive user
     * confirmation (still rejecting shell commands and forbidden extras). Performs zero network
     * calls and zero queue writes.
     */
    fun validateCaptureForConfirmation(intent: Intent?): HeadlessActionRequest.Capture? {
        val extrasMap = extractStringExtras(intent)
        val validation = HeadlessActionRequestValidator.validate(
            action = intent?.action,
            extras = extrasMap,
        )
        return (validation as? HeadlessActionValidationResult.Valid)?.request as? HeadlessActionRequest.Capture
    }

    /**
     * Executes a headless action ONLY when [HeadlessAutomationPolicy] returns
     * [HeadlessCallerDecision.AllowHeadless]. Unverified callers are refused immediately with
     * zero network calls and zero queue writes.
     */
    suspend fun executeIntent(
        app: PocketAgentApplication,
        intent: Intent?,
        surface: HeadlessInvocationSurface = HeadlessInvocationSurface.BROADCAST_RECEIVER,
    ): HeadlessActionOutcome {
        val (_, decision) = authorizeCaller(app, intent, surface)
        when (decision) {
            HeadlessCallerDecision.AllowHeadless -> Unit
            HeadlessCallerDecision.RequireUserConfirmation -> return HeadlessActionOutcome(
                ok = false,
                dialog = "Confirmation required in PocketAgent.",
                errorCode = HeadlessAutomationConstants.ERROR_CODE_CONFIRMATION_REQUIRED,
            )

            is HeadlessCallerDecision.DenyDisabled -> return HeadlessActionOutcome(
                ok = false,
                dialog = decision.message,
                errorCode = decision.errorCode,
            )

            is HeadlessCallerDecision.DenyUnauthorized -> return HeadlessActionOutcome(
                ok = false,
                dialog = decision.message,
                errorCode = decision.errorCode,
            )

            is HeadlessCallerDecision.DenyLocked -> return HeadlessActionOutcome(
                ok = false,
                dialog = decision.message,
                errorCode = decision.errorCode,
            )
        }

        val extrasMap = extractStringExtras(intent)
        val validation = HeadlessActionRequestValidator.validate(
            action = intent?.action,
            extras = extrasMap,
        )
        val request = when (validation) {
            is HeadlessActionValidationResult.Valid -> validation.request
            is HeadlessActionValidationResult.Rejected -> return HeadlessActionOutcome(
                ok = false,
                dialog = validation.message,
                errorCode = "invalid_request",
            )
        }

        return executeValidatedRequest(app, request)
    }

    /**
     * Executes a capture ONLY after the user explicitly tapped Save in the interactive
     * confirmation UI. Re-checks App Lock fail-closed before touching network or queue.
     */
    suspend fun executeConfirmedCapture(
        app: PocketAgentApplication,
        request: HeadlessActionRequest.Capture,
    ): HeadlessActionOutcome {
        if (!AppLockPolicy.allowsHeadlessExecution(
                isAppLockEnabled = app.appLockManager.isEnabled,
                isAppLocked = app.appLockManager.isLocked,
            )
        ) {
            return HeadlessActionOutcome(
                ok = false,
                dialog = HeadlessClientError.AppLocked.userMessage,
                errorCode = HeadlessAutomationConstants.ERROR_CODE_LOCKED,
            )
        }
        return executeValidatedRequest(app, request)
    }

    private suspend fun executeValidatedRequest(
        app: PocketAgentApplication,
        request: HeadlessActionRequest,
    ): HeadlessActionOutcome {
        val client = createClient(app)
        val activeProfile = app.serverStore.activeProfile

        return try {
            when (request) {
                is HeadlessActionRequest.CheckStatus -> {
                    val resolvedHost = if (request.hostId == null && !request.hostDisplayName.isNullOrBlank()) {
                        app.entityCoordinator.queryEngine.matchingHosts(request.hostDisplayName!!).firstOrNull()
                    } else {
                        null
                    }
                    val targetHostId = request.hostId ?: resolvedHost?.id
                    val targetHostName = request.hostDisplayName ?: resolvedHost?.displayName
                    val summary = client.checkStatus(
                        profile = activeProfile,
                        hostId = targetHostId,
                        hostDisplayName = targetHostName,
                    )
                    val dialog = if (!targetHostName.isNullOrBlank()) {
                        "$targetHostName: ${summary.spokenSummary}"
                    } else {
                        summary.spokenSummary
                    }
                    HeadlessActionOutcome(
                        ok = true,
                        dialog = dialog,
                        runningAgents = summary.safeRunningAgents,
                        pendingApprovals = summary.safePendingApprovals,
                    )
                }

                is HeadlessActionRequest.Capture -> {
                    val resolvedHost = if (request.hostId == null && !request.hostName.isNullOrBlank()) {
                        app.entityCoordinator.queryEngine.matchingHosts(request.hostName!!).firstOrNull()
                    } else {
                        null
                    }
                    val resolvedVault = if (request.vaultId == null && !request.vaultName.isNullOrBlank()) {
                        app.entityCoordinator.queryEngine.matchingVaults(request.vaultName!!).firstOrNull()
                    } else {
                        null
                    }
                    val result = client.capture(
                        profile = activeProfile,
                        text = request.text,
                        urlString = request.urlString,
                        destination = request.destination,
                        hostId = request.hostId ?: resolvedHost?.id ?: resolvedVault?.hostId,
                        vaultId = request.vaultId ?: resolvedVault?.vaultId,
                    )
                    when (result) {
                        is HeadlessCaptureResult.Sent -> HeadlessActionOutcome(
                            ok = true,
                            dialog = result.dialog,
                            queuedOffline = false,
                        )

                        is HeadlessCaptureResult.QueuedOffline -> {
                            app.captureQueueCoordinator.refreshCounts()
                            app.captureQueueCoordinator.scheduleBackgroundUpload(
                                initialDelayMs = 0L,
                                replaceExisting = false,
                            )
                            HeadlessActionOutcome(
                                ok = true,
                                dialog = result.dialog,
                                queuedOffline = true,
                            )
                        }
                    }
                }

                is HeadlessActionRequest.AskPocketAgent -> {
                    val resolvedHost = if (request.hostId == null && !request.hostName.isNullOrBlank()) {
                        app.entityCoordinator.queryEngine.matchingHosts(request.hostName!!).firstOrNull()
                    } else {
                        null
                    }
                    val resolvedBot = if (request.workspaceId == null && !request.agentName.isNullOrBlank()) {
                        app.entityCoordinator.queryEngine.matchingBots(request.agentName!!).firstOrNull()
                    } else {
                        null
                    }
                    val answer = client.askPocketAgent(
                        profile = activeProfile,
                        prompt = request.prompt,
                        agentName = request.agentName ?: resolvedBot?.displayName,
                        workspaceId = request.workspaceId ?: resolvedBot?.workspaceId,
                        hostId = request.hostId ?: resolvedHost?.id ?: resolvedBot?.hostId,
                    )
                    HeadlessActionOutcome(
                        ok = true,
                        dialog = answer.dialog,
                        needsApproval = answer.needsApproval,
                        chatId = answer.chatId,
                    )
                }

                is HeadlessActionRequest.OpenQuickCapture -> HeadlessActionOutcome(
                    ok = true,
                    dialog = "Opening Quick Capture…",
                )
            }
        } catch (err: HeadlessClientError) {
            HeadlessActionOutcome(
                ok = false,
                dialog = err.userMessage,
                errorCode = errorCodeFor(err),
            )
        } catch (_: Exception) {
            HeadlessActionOutcome(
                ok = false,
                dialog = "PocketAgent action could not be completed.",
                errorCode = "internal_error",
            )
        }
    }

    private fun extractStringExtras(intent: Intent?): Map<String, String?> {
        val bundle = intent?.extras ?: return emptyMap()
        val out = LinkedHashMap<String, String?>()
        for (key in bundle.keySet()) {
            if (key == EXTRA_SILENT || key == EXTRA_AUTOMATION_KEY) continue
            @Suppress("DEPRECATION")
            val raw = bundle.get(key)
            out[key] = when (raw) {
                null -> null
                is CharSequence -> raw.toString()
                is Number, is Boolean -> raw.toString()
                else -> raw.toString()
            }
        }
        return out
    }

    private fun errorCodeFor(error: HeadlessClientError): String = when (error) {
        HeadlessClientError.AppLocked -> HeadlessAutomationConstants.ERROR_CODE_LOCKED
        HeadlessClientError.SignedOut -> "signed_out"
        HeadlessClientError.NotConfigured -> "not_configured"
        HeadlessClientError.InvalidServerUrl -> "invalid_server_url"
        HeadlessClientError.CrossOriginRedirectRefused -> "cross_origin_redirect"
        is HeadlessClientError.InvalidInput -> "invalid_input"
        HeadlessClientError.NoVaultAvailable -> "no_vault_available"
        is HeadlessClientError.AgentNotFound -> "agent_not_found"
        is HeadlessClientError.ServerError -> "server_error_${error.statusCode}"
        is HeadlessClientError.NetworkUnavailable -> "network_unavailable"
    }
}

/**
 * Opt-in headless Tasker / automation explicit-intent [BroadcastReceiver] executing background
 * capture, status check, and `AskPocketAgent` with zero UI and zero WebView boot (PA-378).
 *
 * Disabled by default at the `PackageManager` level (`android:enabled="false"` in manifest) and
 * additionally guarded at runtime by [HeadlessAutomationPolicy] (requiring explicit opt-in +
 * constant-time `automation_key` verification + unlocked App Lock). Unverified callers cause
 * zero network calls, zero queue writes, and receive zero result data.
 */
class PocketAgentAppActionsReceiver : BroadcastReceiver() {

    override fun onReceive(context: Context, intent: Intent?) {
        val app = context.applicationContext as? PocketAgentApplication ?: return
        val (kind, decision) = PocketAgentAppActions.authorizeCaller(
            app = app,
            intent = intent,
            surface = HeadlessInvocationSurface.BROADCAST_RECEIVER,
        )
        if (kind == null ||
            decision !is HeadlessCallerDecision.AllowHeadless ||
            !HeadlessAutomationPolicy.mayReturnResultToCaller(decision, kind)
        ) {
            if (isOrderedBroadcast) {
                setResult(Activity.RESULT_CANCELED, null, null)
            }
            return
        }

        val pendingResult = goAsync()
        receiverScope.launch {
            try {
                val outcome = withTimeoutOrNull(RECEIVER_TIMEOUT_MS) {
                    PocketAgentAppActions.executeIntent(
                        app = app,
                        intent = intent,
                        surface = HeadlessInvocationSurface.BROADCAST_RECEIVER,
                    )
                } ?: HeadlessActionOutcome(
                    ok = false,
                    dialog = "PocketAgent action timed out — open PocketAgent to check.",
                    errorCode = "timeout",
                )
                pendingResult.setResult(
                    if (outcome.ok) Activity.RESULT_OK else Activity.RESULT_CANCELED,
                    outcome.dialog,
                    outcome.toResultBundle(),
                )
            } finally {
                pendingResult.finish()
            }
        }
    }

    companion object {
        private const val RECEIVER_TIMEOUT_MS: Long = 22_000L
        private val receiverScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    }
}

/**
 * Exported App Actions BII (`actions.intent.CREATE_NOTE`) and opt-in `startActivityForResult`
 * Activity (PA-378).
 *
 * Security invariants:
 * - Unverified callers for `ASK_POCKET_AGENT` or `CHECK_STATUS` (or ANY action while App Lock
 *   is engaged) are refused immediately (`RESULT_CANCELED`, empty result, zero network/queue).
 * - Unverified callers for `CAPTURE` / `actions.intent.CREATE_NOTE` NEVER execute headlessly
 *   and NEVER honor `silent=true`; instead they present an explicit interactive confirmation
 *   dialog requiring a user tap on Save, and ALWAYS return `RESULT_CANCELED` (empty intent)
 *   to the unverified caller so zero data leaks.
 * - Headless execution + structured result return require explicit opt-in External Automation
 *   AND a constant-time match of the per-install `automation_key` secret.
 */
class PocketAgentAppActionsActivity : AppCompatActivity() {

    private val app: PocketAgentApplication
        get() = application as PocketAgentApplication

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        // External App Actions / Tasker invocations must never ride on an in-flight
        // expected-external-activity lease.
        app.appLockManager.onUnexpectedExternalIntent()
        if (app.appLockManager.uiState.value.shouldSetFlagSecure) {
            window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        }

        val incoming = intent
        val rawKind = HeadlessActionKind.fromActionName(incoming?.action)
        if (rawKind == HeadlessActionKind.OPEN_QUICK_CAPTURE) {
            val hostId = incoming?.getStringExtra(HeadlessActionRequestValidator.EXTRA_HOST_ID)
            val uri = if (!hostId.isNullOrBlank()) {
                Uri.parse("pocketagent://native-capture?host=${Uri.encode(hostId)}")
            } else {
                Uri.parse("pocketagent://native-capture")
            }
            startActivity(
                Intent(Intent.ACTION_VIEW, uri).apply {
                    setClass(applicationContext, MainActivity::class.java)
                    addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
                },
            )
            setResult(Activity.RESULT_CANCELED)
            finish()
            return
        }

        val (kind, decision) = PocketAgentAppActions.authorizeCaller(
            app = app,
            intent = incoming,
            surface = HeadlessInvocationSurface.ACTIVITY,
        )

        when (decision) {
            HeadlessCallerDecision.AllowHeadless -> {
                if (kind == null || !HeadlessAutomationPolicy.mayReturnResultToCaller(decision, kind)) {
                    setResult(Activity.RESULT_CANCELED)
                    finish()
                    return
                }
                val silent = incoming?.getBooleanExtra(PocketAgentAppActions.EXTRA_SILENT, false) == true
                lifecycleScope.launch {
                    val outcome = PocketAgentAppActions.executeIntent(
                        app = app,
                        intent = incoming,
                        surface = HeadlessInvocationSurface.ACTIVITY,
                    )
                    val resultIntent = Intent().apply {
                        putExtras(outcome.toResultBundle())
                    }
                    setResult(
                        if (outcome.ok) Activity.RESULT_OK else Activity.RESULT_CANCELED,
                        resultIntent,
                    )
                    if (!silent && outcome.dialog.isNotBlank()) {
                        Toast.makeText(applicationContext, outcome.dialog, Toast.LENGTH_LONG).show()
                    }
                    finish()
                }
            }

            HeadlessCallerDecision.RequireUserConfirmation -> {
                // Never return any result extras to an unverified caller, even after user confirms.
                setResult(Activity.RESULT_CANCELED)
                val captureRequest = PocketAgentAppActions.validateCaptureForConfirmation(incoming)
                if (captureRequest == null) {
                    finish()
                    return
                }
                setContent {
                    PocketAgentTheme {
                        ExternalCaptureConfirmationSheet(
                            app = app,
                            request = captureRequest,
                            onCancel = {
                                setResult(Activity.RESULT_CANCELED)
                                finish()
                            },
                            onSaved = { dialog ->
                                runOnUiThread {
                                    setResult(Activity.RESULT_CANCELED)
                                    if (dialog.isNotBlank()) {
                                        Toast.makeText(applicationContext, dialog, Toast.LENGTH_LONG).show()
                                    }
                                    finish()
                                }
                            },
                        )
                    }
                }
            }

            is HeadlessCallerDecision.DenyDisabled,
            is HeadlessCallerDecision.DenyUnauthorized,
            is HeadlessCallerDecision.DenyLocked,
            -> {
                // Fail closed with zero network calls, zero queue writes, zero Toast, and zero result data.
                setResult(Activity.RESULT_CANCELED)
                finish()
            }
        }
    }

    override fun onUserLeaveHint() {
        super.onUserLeaveHint()
        if (AppLockPolicy.shouldLockOnBackground(app.appLockManager.isEnabled)) {
            window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        }
    }
}

@Composable
private fun ExternalCaptureConfirmationSheet(
    app: PocketAgentApplication,
    request: HeadlessActionRequest.Capture,
    onCancel: () -> Unit,
    onSaved: (String) -> Unit,
) {
    val appLockState by app.appLockManager.uiState.collectAsState()
    val scope = rememberCoroutineScope()
    var isSaving by remember { mutableStateOf(false) }
    var errorMessage by remember { mutableStateOf<String?>(null) }
    val activeProfile = app.serverStore.activeProfile

    LaunchedEffect(appLockState.isLocked) {
        if (appLockState.isLocked) {
            onCancel()
        }
    }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .padding(20.dp),
        contentAlignment = Alignment.Center,
    ) {
        Surface(
            shape = RoundedCornerShape(20.dp),
            color = PocketColors.Background,
            contentColor = PocketColors.Text,
            border = BorderStroke(1.dp, PocketColors.BorderStrong),
            shadowElevation = 10.dp,
            modifier = Modifier
                .widthIn(max = 460.dp)
                .fillMaxWidth()
                .testTag("appActions.confirmDialog"),
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(20.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Text(
                    text = "Confirm Quick Capture",
                    style = MaterialTheme.typography.titleMedium,
                    fontWeight = FontWeight.SemiBold,
                    color = PocketColors.Text,
                )
                Text(
                    text = "An external app requested saving to ${request.destination.displayName}" +
                        if (activeProfile != null) " on ${activeProfile.name}." else ".",
                    style = MaterialTheme.typography.bodySmall,
                    color = PocketColors.TextDim,
                )

                Surface(
                    shape = RoundedCornerShape(12.dp),
                    color = PocketColors.Elevated,
                    border = BorderStroke(1.dp, PocketColors.Border),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(12.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        request.urlString?.let { url ->
                            Text(
                                text = url,
                                style = MaterialTheme.typography.labelMedium,
                                color = PocketColors.Accent,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                        if (request.text.isNotBlank()) {
                            Text(
                                text = request.text,
                                style = MaterialTheme.typography.bodyMedium,
                                color = PocketColors.Text,
                                maxLines = 6,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                }

                if (!errorMessage.isNullOrBlank()) {
                    Text(
                        text = errorMessage!!,
                        style = MaterialTheme.typography.bodySmall,
                        color = PocketColors.Danger,
                        modifier = Modifier.testTag("appActions.confirmError"),
                    )
                }

                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(10.dp, Alignment.End),
                ) {
                    OutlinedButton(
                        onClick = onCancel,
                        enabled = !isSaving,
                        shape = RoundedCornerShape(10.dp),
                        modifier = Modifier.testTag("appActions.confirmCancel"),
                    ) {
                        Text("Cancel", color = PocketColors.Text)
                    }
                    Button(
                        onClick = {
                            if (isSaving || appLockState.isLocked) return@Button
                            isSaving = true
                            errorMessage = null
                            scope.launch(Dispatchers.Main.immediate) {
                                val outcome = PocketAgentAppActions.executeConfirmedCapture(app, request)
                                isSaving = false
                                if (outcome.ok) {
                                    onSaved(outcome.dialog)
                                } else {
                                    errorMessage = outcome.dialog
                                }
                            }
                        },
                        enabled = !isSaving && !appLockState.isLocked && activeProfile != null,
                        shape = RoundedCornerShape(10.dp),
                        colors = ButtonDefaults.buttonColors(
                            containerColor = PocketColors.Accent,
                            contentColor = PocketColors.OnAccent,
                        ),
                        modifier = Modifier.testTag("appActions.confirmSave"),
                    ) {
                        if (isSaving) {
                            CircularProgressIndicator(
                                modifier = Modifier.size(16.dp),
                                strokeWidth = 2.dp,
                                color = PocketColors.OnAccent,
                            )
                        } else {
                            Text("Save")
                        }
                    }
                }
            }
        }
    }
}
