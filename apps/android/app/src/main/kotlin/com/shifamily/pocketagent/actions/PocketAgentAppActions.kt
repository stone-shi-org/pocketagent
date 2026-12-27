package com.shifamily.pocketagent.actions

import android.app.Activity
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.lifecycleScope
import com.shifamily.pocketagent.MainActivity
import com.shifamily.pocketagent.PocketAgentApplication
import com.shifamily.pocketagent.core.AppLockPolicy
import com.shifamily.pocketagent.core.HeadlessActionKind
import com.shifamily.pocketagent.core.HeadlessActionRequest
import com.shifamily.pocketagent.core.HeadlessActionRequestValidator
import com.shifamily.pocketagent.core.HeadlessActionValidationResult
import com.shifamily.pocketagent.core.HeadlessAppLockChecker
import com.shifamily.pocketagent.core.HeadlessCaptureResult
import com.shifamily.pocketagent.core.HeadlessClient
import com.shifamily.pocketagent.core.HeadlessClientError
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

/** Structured outcome returned to Android App Actions & Tasker explicit intent callers. */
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
 * Shared headless execution coordinator for Android App Actions and Tasker-compatible
 * explicit intents (PA-378, mirroring iOS `HeadlessPocketAgentIntents.swift`).
 *
 * Security invariants:
 * - Checks [AppLockPolicy.allowsHeadlessExecution] fail-closed (refusing while locked or
 *   signed out with zero network calls and zero queue writes).
 * - Uses Keystore-mirrored cookies via [EncryptedSessionCookieMirror] (zero WebView boot).
 * - Rejects raw shell commands and approval-bypass extras via [HeadlessActionRequestValidator].
 * - Never auto-approves any tool call (reports `"Approval needed — open PocketAgent to review."`).
 * - Never logs prompts, notes, transcripts, or session cookies.
 */
object PocketAgentAppActions {
    const val ACTION_CAPTURE = "com.shifamily.pocketagent.action.CAPTURE"
    const val ACTION_CHECK_STATUS = "com.shifamily.pocketagent.action.CHECK_STATUS"
    const val ACTION_ASK_POCKET_AGENT = "com.shifamily.pocketagent.action.ASK_POCKET_AGENT"
    const val ACTION_OPEN_QUICK_CAPTURE = "com.shifamily.pocketagent.action.OPEN_QUICK_CAPTURE"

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

    suspend fun executeIntent(
        app: PocketAgentApplication,
        intent: Intent?,
    ): HeadlessActionOutcome {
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

        val client = createClient(app)
        val activeProfile = app.serverStore.activeProfile

        return try {
            when (request) {
                is HeadlessActionRequest.CheckStatus -> {
                    val summary = client.checkStatus(
                        profile = activeProfile,
                        hostId = request.hostId,
                        hostDisplayName = request.hostDisplayName,
                    )
                    val dialog = if (!request.hostDisplayName.isNullOrBlank()) {
                        "${request.hostDisplayName}: ${summary.spokenSummary}"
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
                    val result = client.capture(
                        profile = activeProfile,
                        text = request.text,
                        urlString = request.urlString,
                        destination = request.destination,
                        hostId = request.hostId,
                        vaultId = request.vaultId,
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
                    val answer = client.askPocketAgent(
                        profile = activeProfile,
                        prompt = request.prompt,
                        agentName = request.agentName,
                        workspaceId = request.workspaceId,
                        hostId = request.hostId,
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
            if (key == EXTRA_SILENT) continue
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
        HeadlessClientError.AppLocked -> "app_locked"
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
 * Headless Tasker / automation explicit-intent [BroadcastReceiver] executing background
 * capture, status check, and `AskPocketAgent` with zero UI and zero WebView boot (PA-378).
 *
 * Example (Tasker / `adb shell am broadcast`):
 * ```
 * adb shell am broadcast \
 *   -n com.shifamily.pocketagent/.actions.PocketAgentAppActionsReceiver \
 *   -a com.shifamily.pocketagent.action.CHECK_STATUS
 * ```
 */
class PocketAgentAppActionsReceiver : BroadcastReceiver() {

    override fun onReceive(context: Context, intent: Intent?) {
        val action = intent?.action
        val kind = HeadlessActionKind.fromActionName(action) ?: return
        if (kind == HeadlessActionKind.OPEN_QUICK_CAPTURE) {
            val openIntent = Intent(Intent.ACTION_VIEW, Uri.parse("pocketagent://native-capture")).apply {
                setClass(context.applicationContext, MainActivity::class.java)
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
            }
            try {
                context.applicationContext.startActivity(openIntent)
            } catch (_: Exception) {
            }
            return
        }

        val app = context.applicationContext as? PocketAgentApplication ?: return
        val pendingResult = goAsync()
        receiverScope.launch {
            try {
                val outcome = withTimeoutOrNull(RECEIVER_TIMEOUT_MS) {
                    PocketAgentAppActions.executeIntent(app, intent)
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
 * Transparent headless-capable [AppCompatActivity] backing Android App Actions (`shortcuts.xml`
 * `actions.intent.CREATE_NOTE`) and `startActivityForResult` Tasker callers with zero WebView boot.
 */
class PocketAgentAppActionsActivity : AppCompatActivity() {

    private val app: PocketAgentApplication
        get() = application as PocketAgentApplication

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        // External App Actions / Tasker invocations must never ride on an in-flight
        // expected-external-activity lease.
        app.appLockManager.onUnexpectedExternalIntent()

        val incoming = intent
        val kind = HeadlessActionKind.fromActionName(incoming?.action)
        if (kind == HeadlessActionKind.OPEN_QUICK_CAPTURE) {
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
            setResult(Activity.RESULT_OK)
            finish()
            return
        }

        val silent = incoming?.getBooleanExtra(PocketAgentAppActions.EXTRA_SILENT, false) == true
        lifecycleScope.launch {
            val outcome = PocketAgentAppActions.executeIntent(app, incoming)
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
}
