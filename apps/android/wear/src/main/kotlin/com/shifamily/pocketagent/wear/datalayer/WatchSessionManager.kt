package com.shifamily.pocketagent.wear.datalayer

import android.content.ComponentName
import android.content.Context
import android.net.Uri
import androidx.wear.tiles.TileService
import androidx.wear.watchface.complications.datasource.ComplicationDataSourceUpdateRequester
import com.google.android.gms.wearable.CapabilityClient
import com.google.android.gms.wearable.DataMapItem
import com.google.android.gms.wearable.Wearable
import com.shifamily.pocketagent.core.WatchApprovalDecision
import com.shifamily.pocketagent.core.WatchApprovalDecisionRequest
import com.shifamily.pocketagent.core.WatchApprovalDecisionResponse
import com.shifamily.pocketagent.core.WatchApprovalResultStatus
import com.shifamily.pocketagent.core.WatchCaptureDestination
import com.shifamily.pocketagent.core.WatchCompanionLimits
import com.shifamily.pocketagent.core.WatchCompanionState
import com.shifamily.pocketagent.core.WatchComplicationMapper
import com.shifamily.pocketagent.core.WatchComplicationSnapshotStore
import com.shifamily.pocketagent.core.WatchMessageCodec
import com.shifamily.pocketagent.core.WatchPrivacySanitizer
import com.shifamily.pocketagent.core.WatchSummaryPayload
import com.shifamily.pocketagent.core.WatchSyncRequestPayload
import com.shifamily.pocketagent.core.WatchVoiceCaptureRequest
import com.shifamily.pocketagent.core.WatchVoiceCaptureResponse
import com.shifamily.pocketagent.core.WatchVoiceCaptureResultStatus
import com.shifamily.pocketagent.core.WatchWireMessage
import com.shifamily.pocketagent.wear.complication.PocketAgentComplicationService
import com.shifamily.pocketagent.wear.tile.PocketAgentTileService
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.tasks.await
import kotlinx.coroutines.withTimeoutOrNull
import java.util.concurrent.ConcurrentHashMap

/**
 * Watch-side Wearable Data Layer (`DataClient` / `MessageClient`) manager receiving
 * counts-only summaries and minimal pending-approval cards from the phone and proxying
 * explicit wrist Approve/Deny and voice-capture requests back to the phone.
 *
 * Security invariants:
 * - Watch NEVER communicates with a PocketAgent server directly.
 * - Watch NEVER holds session cookies, API tokens, or credentials.
 * - Never auto-approves anything; communication timeouts return [WatchApprovalResultStatus.ERROR]
 *   and NEVER decay into Allow.
 */
class WatchSessionManager(
    context: Context,
    private val complicationStore: WatchComplicationSnapshotStore,
) {
    private val appContext = context.applicationContext
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    private val _state = MutableStateFlow(WatchCompanionState())
    val state: StateFlow<WatchCompanionState> = _state.asStateFlow()

    private val _isRefreshing = MutableStateFlow(false)
    val isRefreshing: StateFlow<Boolean> = _isRefreshing.asStateFlow()

    private val _isSendingVoiceNote = MutableStateFlow(false)
    val isSendingVoiceNote: StateFlow<Boolean> = _isSendingVoiceNote.asStateFlow()

    private val pendingApprovalWaiters = ConcurrentHashMap<String, CompletableDeferred<WatchApprovalDecisionResponse>>()
    private val pendingVoiceWaiters = ConcurrentHashMap<String, CompletableDeferred<WatchVoiceCaptureResponse>>()

    /** Hydrates the latest summary stored on the Wearable Data Layer without blocking UI startup. */
    fun hydrateFromDataLayer() {
        scope.launch {
            readLatestSummaryDataItem()
            refreshPhoneReachability()
        }
    }

    /** Re-reads cached Data Layer summary and requests a fresh live refresh from the phone. */
    fun requestRefresh() {
        scope.launch {
            _isRefreshing.value = true
            try {
                readLatestSummaryDataItem()
                val phoneNodeId = resolvePhoneNodeId()
                _state.update { it.copy(isPhoneReachable = phoneNodeId != null) }
                if (phoneNodeId == null) return@launch

                val bytes = try {
                    WatchMessageCodec.encodeToBytes(
                        WatchWireMessage.RequestSync(WatchSyncRequestPayload()),
                    )
                } catch (_: Exception) {
                    return@launch
                }
                try {
                    Wearable.getMessageClient(appContext)
                        .sendMessage(phoneNodeId, WatchCompanionLimits.MESSAGE_PATH_COMMAND, bytes)
                        .await()
                } catch (_: Exception) {
                    _state.update { it.copy(isPhoneReachable = false) }
                }
            } finally {
                _isRefreshing.value = false
            }
        }
    }

    /**
     * Sends an explicit human Allow or Deny decision from `WatchApprovalDetailScreen`.
     * Never auto-approves and never times out into Allow.
     */
    suspend fun submitApprovalDecision(
        approvalId: String,
        decision: WatchApprovalDecision,
    ): WatchApprovalDecisionResponse {
        val request = WatchApprovalDecisionRequest(
            approvalId = approvalId,
            decision = decision,
        )
        val phoneNodeId = resolvePhoneNodeId()
        if (phoneNodeId == null) {
            _state.update { it.copy(isPhoneReachable = false) }
            return WatchApprovalDecisionResponse.create(
                approvalId = approvalId,
                nonce = request.nonce,
                status = WatchApprovalResultStatus.ERROR,
                message = "Phone not reachable.",
            )
        }
        val wireBytes = try {
            WatchMessageCodec.encodeToBytes(WatchWireMessage.ApprovalDecisionRequest(request))
        } catch (_: Exception) {
            return WatchApprovalDecisionResponse.create(
                approvalId = approvalId,
                nonce = request.nonce,
                status = WatchApprovalResultStatus.ERROR,
                message = "Could not encode request.",
            )
        }

        val waiter = CompletableDeferred<WatchApprovalDecisionResponse>()
        pendingApprovalWaiters[request.nonce] = waiter
        _state.update { it.markApprovalInFlight(approvalId) }

        val response = try {
            val sendOk = try {
                Wearable.getMessageClient(appContext)
                    .sendMessage(phoneNodeId, WatchCompanionLimits.MESSAGE_PATH_COMMAND, wireBytes)
                    .await()
                true
            } catch (_: Exception) {
                false
            }
            if (!sendOk) {
                WatchApprovalDecisionResponse.create(
                    approvalId = approvalId,
                    nonce = request.nonce,
                    status = WatchApprovalResultStatus.ERROR,
                    message = "Could not reach phone.",
                )
            } else {
                withTimeoutOrNull(COMMAND_REPLY_TIMEOUT_MS) { waiter.await() }
                    ?: WatchApprovalDecisionResponse.create(
                        approvalId = approvalId,
                        nonce = request.nonce,
                        status = WatchApprovalResultStatus.ERROR,
                        message = "Timed out waiting for phone.",
                    )
            }
        } finally {
            pendingApprovalWaiters.remove(request.nonce)
        }

        _state.update { it.applyApprovalResponse(response) }
        persistComplicationSnapshotAndReload()
        return response
    }

    /**
     * Sends a surrogate-safe, 2,000-code-point-bounded voice note to the phone's
     * `OfflineCaptureQueueStore` (Daily Note or Inbox).
     */
    suspend fun sendVoiceCapture(
        rawText: String,
        destination: WatchCaptureDestination,
    ): WatchVoiceCaptureResponse {
        val request = WatchVoiceCaptureRequest.sanitized(
            rawText = rawText,
            destination = destination,
        ) ?: return WatchVoiceCaptureResponse.create(
            nonce = WatchPrivacySanitizer.makeNonce(),
            status = WatchVoiceCaptureResultStatus.INVALID,
            destination = destination,
            message = "Dictate a note first.",
        )

        val phoneNodeId = resolvePhoneNodeId()
        if (phoneNodeId == null) {
            _state.update { it.copy(isPhoneReachable = false) }
            return WatchVoiceCaptureResponse.create(
                nonce = request.nonce,
                status = WatchVoiceCaptureResultStatus.ERROR,
                destination = destination,
                message = "Bring phone nearby to save.",
            )
        }

        val wireBytes = try {
            WatchMessageCodec.encodeToBytes(WatchWireMessage.VoiceCaptureRequest(request))
        } catch (_: Exception) {
            return WatchVoiceCaptureResponse.create(
                nonce = request.nonce,
                status = WatchVoiceCaptureResultStatus.ERROR,
                destination = destination,
                message = "Could not encode note.",
            )
        }

        val waiter = CompletableDeferred<WatchVoiceCaptureResponse>()
        pendingVoiceWaiters[request.nonce] = waiter
        _isSendingVoiceNote.value = true

        val response = try {
            val sendOk = try {
                Wearable.getMessageClient(appContext)
                    .sendMessage(phoneNodeId, WatchCompanionLimits.MESSAGE_PATH_COMMAND, wireBytes)
                    .await()
                true
            } catch (_: Exception) {
                false
            }
            if (!sendOk) {
                WatchVoiceCaptureResponse.create(
                    nonce = request.nonce,
                    status = WatchVoiceCaptureResultStatus.ERROR,
                    destination = destination,
                    message = "Could not reach phone.",
                )
            } else {
                withTimeoutOrNull(COMMAND_REPLY_TIMEOUT_MS) { waiter.await() }
                    ?: WatchVoiceCaptureResponse.create(
                        nonce = request.nonce,
                        status = WatchVoiceCaptureResultStatus.ERROR,
                        destination = destination,
                        message = "Timed out waiting for phone.",
                    )
            }
        } finally {
            pendingVoiceWaiters.remove(request.nonce)
            _isSendingVoiceNote.value = false
        }

        _state.update { it.applyVoiceCaptureResponse(response) }
        persistComplicationSnapshotAndReload()
        return response
    }

    // ---- Incoming Wearable Data Layer callbacks ----

    fun onIncomingSummaryBytes(rawBytes: ByteArray) {
        val decoded = try {
            WatchMessageCodec.decode(rawBytes)
        } catch (_: Exception) {
            return
        }
        if (decoded is WatchWireMessage.SummarySync) {
            applyIncomingSummary(decoded.payload)
        }
    }

    fun onIncomingResponseBytes(rawBytes: ByteArray) {
        val decoded = try {
            WatchMessageCodec.decode(rawBytes)
        } catch (_: Exception) {
            return
        }
        when (decoded) {
            is WatchWireMessage.SummarySync -> {
                _isRefreshing.value = false
                applyIncomingSummary(decoded.payload)
            }

            is WatchWireMessage.ApprovalDecisionResponse -> {
                val resp = decoded.payload
                val waiter = pendingApprovalWaiters.remove(resp.nonce)
                if (waiter != null) {
                    waiter.complete(resp)
                } else {
                    _state.update { it.applyApprovalResponse(resp) }
                    persistComplicationSnapshotAndReload()
                }
            }

            is WatchWireMessage.VoiceCaptureResponse -> {
                val resp = decoded.payload
                val waiter = pendingVoiceWaiters.remove(resp.nonce)
                if (waiter != null) {
                    waiter.complete(resp)
                } else {
                    _state.update { it.applyVoiceCaptureResponse(resp) }
                    persistComplicationSnapshotAndReload()
                }
            }

            is WatchWireMessage.RequestSync,
            is WatchWireMessage.ApprovalDecisionRequest,
            is WatchWireMessage.VoiceCaptureRequest,
            -> {
                // Watch ignores upstream-only messages.
            }
        }
    }

    fun onPhoneReachabilityChanged(reachable: Boolean) {
        _state.update { it.copy(isPhoneReachable = reachable) }
        if (reachable) {
            requestRefresh()
        }
    }

    // ---- Internal helpers ----

    private fun applyIncomingSummary(summary: WatchSummaryPayload) {
        _state.update { it.applySummary(summary).copy(isPhoneReachable = true) }
        persistComplicationSnapshotAndReload()
    }

    private fun persistComplicationSnapshotAndReload() {
        val snapshot = WatchComplicationMapper.fromSummary(_state.value.summary)
        try {
            complicationStore.save(snapshot)
        } catch (_: Exception) {
        }
        try {
            ComplicationDataSourceUpdateRequester.create(
                appContext,
                ComponentName(appContext, PocketAgentComplicationService::class.java),
            ).requestUpdateAll()
        } catch (_: Exception) {
        }
        try {
            TileService.getUpdater(appContext).requestUpdate(PocketAgentTileService::class.java)
        } catch (_: Exception) {
        }
    }

    private suspend fun readLatestSummaryDataItem() {
        try {
            val uri = Uri.parse("wear://*${WatchCompanionLimits.DATA_ITEM_SUMMARY_PATH}")
            val items = Wearable.getDataClient(appContext).getDataItems(uri).await()
            try {
                for (item in items) {
                    if (item.uri.path == WatchCompanionLimits.DATA_ITEM_SUMMARY_PATH) {
                        val dataMap = DataMapItem.fromDataItem(item).dataMap
                        val bytes = dataMap.getByteArray(WatchCompanionLimits.DATA_ITEM_ENVELOPE_KEY)
                        if (bytes != null) {
                            onIncomingSummaryBytes(bytes)
                        }
                    }
                }
            } finally {
                items.release()
            }
        } catch (_: Exception) {
        }
    }

    private suspend fun refreshPhoneReachability() {
        val nodeId = resolvePhoneNodeId()
        _state.update { it.copy(isPhoneReachable = nodeId != null) }
    }

    private suspend fun resolvePhoneNodeId(): String? {
        try {
            val cap = Wearable.getCapabilityClient(appContext)
                .getCapability(WatchCompanionLimits.CAPABILITY_PHONE, CapabilityClient.FILTER_REACHABLE)
                .await()
            cap.nodes.firstOrNull { it.isNearby }?.id?.let { return it }
            cap.nodes.firstOrNull()?.id?.let { return it }
        } catch (_: Exception) {
        }
        return try {
            val nodes = Wearable.getNodeClient(appContext).connectedNodes.await()
            nodes.firstOrNull { it.isNearby }?.id ?: nodes.firstOrNull()?.id
        } catch (_: Exception) {
            null
        }
    }

    companion object {
        private const val COMMAND_REPLY_TIMEOUT_MS: Long = 20_000L
    }
}
