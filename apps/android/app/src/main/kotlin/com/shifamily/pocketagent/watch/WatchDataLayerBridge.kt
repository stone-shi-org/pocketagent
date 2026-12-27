package com.shifamily.pocketagent.watch

import android.content.Context
import com.google.android.gms.wearable.CapabilityClient
import com.google.android.gms.wearable.PutDataMapRequest
import com.google.android.gms.wearable.Wearable
import com.shifamily.pocketagent.actions.OkHttpHeadlessTransport
import com.shifamily.pocketagent.capture.CaptureQueueCoordinator
import com.shifamily.pocketagent.core.AppLockPolicy
import com.shifamily.pocketagent.core.ApprovalBannerPayload
import com.shifamily.pocketagent.core.HeadlessAppLockChecker
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.core.ServerStore
import com.shifamily.pocketagent.core.WatchApprovalDecisionResponse
import com.shifamily.pocketagent.core.WatchApprovalResultStatus
import com.shifamily.pocketagent.core.WatchCompanionLimits
import com.shifamily.pocketagent.core.WatchMessageCodec
import com.shifamily.pocketagent.core.WatchPhoneCoordinator
import com.shifamily.pocketagent.core.WatchRefreshResult
import com.shifamily.pocketagent.core.WatchReachability
import com.shifamily.pocketagent.core.WatchServerIdentityProvider
import com.shifamily.pocketagent.core.WatchServerIdentitySnapshot
import com.shifamily.pocketagent.core.WatchSessionCookieProvider
import com.shifamily.pocketagent.core.WatchSummaryPayload
import com.shifamily.pocketagent.core.WatchVaultHintsUpdater
import com.shifamily.pocketagent.core.WatchVoiceCaptureResultStatus
import com.shifamily.pocketagent.core.WatchWireMessage
import com.shifamily.pocketagent.core.WidgetSummarySnapshot
import com.shifamily.pocketagent.notifications.NativePushCoordinator
import com.shifamily.pocketagent.security.AppLockManager
import com.shifamily.pocketagent.security.EncryptedSessionCookieMirror
import com.shifamily.pocketagent.widget.PocketAgentWidgetCoordinator
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.tasks.await
import java.util.concurrent.atomic.AtomicLong

/**
 * Phone-side Wearable Data Layer (`DataClient` / `MessageClient`) bridge connecting
 * the Wear OS companion app (`:wear`) to `:core`'s [WatchPhoneCoordinator].
 *
 * Security & privacy invariants:
 * - Relays ONLY counts-only summaries, reachability, opaque server labels, and minimal
 *   pending-approval cards (`approvalId`, `agentKind`, `hostLabel`, `createdAtEpochSec`)
 *   encoded strictly via [WatchMessageCodec] (`v = 1`, 16 KiB cap, 12-card cap).
 * - NEVER sends credentials, cookies, tokens, session IDs, URLs, commands, prompts,
 *   transcripts, or logs to the watch or system logcat.
 * - Fails closed whenever phone App Lock is enabled & locked, pushing an immediate
 *   `.LOCKED` wipe summary (zero counts, empty cards) on lock, logout, server switch,
 *   or server delete.
 * - Degrades gracefully on phones/tablets without Google Play Services or without a
 *   paired Wear OS watch.
 */
class WatchDataLayerBridge(
    context: Context,
    private val serverStore: ServerStore,
    private val appLockManager: AppLockManager,
    private val sessionCookieMirror: EncryptedSessionCookieMirror,
    private val nativePushCoordinator: NativePushCoordinator,
    private val captureQueueCoordinator: CaptureQueueCoordinator,
    private val widgetCoordinator: PocketAgentWidgetCoordinator,
) {
    private val appContext = context.applicationContext
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val pushSequence = AtomicLong(0L)

    @Volatile
    private var lockTransitionJob: Job? = null

    private val lockChecker = HeadlessAppLockChecker {
        try {
            !AppLockPolicy.allowsWatchCompanionExecution(
                isAppLockEnabled = appLockManager.isEnabled,
                isAppLocked = appLockManager.isLocked,
            )
        } catch (_: Exception) {
            true
        }
    }

    val coordinator: WatchPhoneCoordinator = WatchPhoneCoordinator(
        transport = OkHttpHeadlessTransport(),
        cookieProvider = WatchSessionCookieProvider { origin ->
            sessionCookieMirror.resolveCookieHeaderFor(origin, allowCookieManagerFallback = true)
        },
        lockChecker = lockChecker,
        queueStore = captureQueueCoordinator.store,
        hintsProvider = captureQueueCoordinator.headlessTargetHintsProvider,
        serverIdentityProvider = WatchServerIdentityProvider {
            WatchServerIdentitySnapshot(
                profiles = serverStore.profiles,
                serverIdsByUrl = nativePushCoordinator.snapshotServerIdsByUrl(),
                detachingServerUrls = nativePushCoordinator.snapshotDetachingServerUrls(),
            )
        },
        hintsUpdater = WatchVaultHintsUpdater { profileId, hostId, vaults ->
            captureQueueCoordinator.metadataCache.updateVaults(profileId, hostId, vaults)
        },
    )

    fun syncInitialState(activeProfile: ServerProfile?, isLocked: Boolean) {
        scope.launch {
            val summary = coordinator.handleAppLockChanged(
                isLocked = isLocked,
                activeProfile = activeProfile,
            )
            // On cold start while locked or unconfigured, push wipe/neutral state immediately.
            // When unlocked with an active profile, let the live refresh hydrate approvals first
            // so we don't briefly overwrite watch cards with an unhydrated cold-start placeholder.
            if (isLocked || activeProfile == null) {
                pushSummaryToWatch(summary)
                return@launch
            }
            handleRefreshOutcome(coordinator.refreshFromServerOutcome(profile = activeProfile))
        }
    }

    fun handleAppLockChanged(isLocked: Boolean, activeProfile: ServerProfile?) {
        lockTransitionJob?.cancel()
        lockTransitionJob = scope.launch {
            val summary = coordinator.handleAppLockChanged(
                isLocked = isLocked,
                activeProfile = activeProfile,
            )
            if (isLocked || activeProfile == null) {
                pushSummaryToWatch(summary)
                return@launch
            }
            if (!summary.reachability.isRestricted || summary.pendingApprovals.isNotEmpty()) {
                pushSummaryToWatch(summary)
            }
            handleRefreshOutcome(coordinator.refreshFromServerOutcome(profile = activeProfile))
        }
    }

    fun handleAuthenticatedChanged(
        authenticated: Boolean,
        profile: ServerProfile?,
        isLocked: Boolean,
    ) {
        scope.launch {
            if (isLocked) {
                val locked = coordinator.handleAppLockChanged(
                    isLocked = true,
                    activeProfile = profile,
                )
                pushSummaryToWatch(locked)
                return@launch
            }
            val summary = coordinator.handleAuthenticatedChanged(
                authenticated = authenticated,
                profile = profile,
            )
            pushSummaryToWatch(summary)
            if (authenticated && profile != null) {
                handleRefreshOutcome(coordinator.refreshFromServerOutcome(profile = profile))
            }
        }
    }

    fun handleServerSwitched(toProfile: ServerProfile?, isLocked: Boolean) {
        scope.launch {
            val summary = coordinator.handleServerSwitched(toProfile = toProfile)
            pushSummaryToWatch(if (isLocked) WatchSummaryPayload.locked() else summary)
            if (!isLocked && toProfile != null) {
                handleRefreshOutcome(coordinator.refreshFromServerOutcome(profile = toProfile))
            }
        }
    }

    fun handleServerDeleted(
        deletedProfile: ServerProfile,
        remainingActiveProfile: ServerProfile?,
    ) {
        scope.launch {
            val summary = coordinator.handleServerDeleted(
                deletedProfile = deletedProfile,
                remainingActiveProfile = remainingActiveProfile,
            )
            pushSummaryToWatch(summary)
        }
    }

    fun handleSummarySnapshotUpdated(
        snapshot: WidgetSummarySnapshot,
        profile: ServerProfile?,
        isLocked: Boolean,
    ) {
        scope.launch {
            if (isLocked) {
                val locked = coordinator.handleAppLockChanged(
                    isLocked = true,
                    activeProfile = profile,
                )
                pushSummaryToWatch(locked)
                return@launch
            }
            val summary = coordinator.applyWidgetSummarySnapshot(
                snapshot = snapshot,
                profile = profile,
            )
            pushSummaryToWatch(summary)
            if (!summary.reachability.isRestricted &&
                profile != null &&
                snapshot.pendingApprovals > summary.pendingApprovals.size
            ) {
                handleRefreshOutcome(coordinator.refreshFromServerOutcome(profile = profile))
            }
        }
    }

    fun handleApprovalBannerShown(
        banner: ApprovalBannerPayload,
        profile: ServerProfile?,
        isLocked: Boolean,
    ) {
        if (isLocked || profile == null) return
        val serverId = nativePushCoordinator.serverIdFor(profile.urlString)
        scope.launch {
            val summary = coordinator.upsertBridgeApproval(
                banner = banner,
                profile = profile,
                serverId = serverId,
            )
            pushSummaryToWatch(summary)
        }
    }

    fun handleApprovalBannerDismissed(approvalId: String, isLocked: Boolean) {
        scope.launch {
            val summary = coordinator.dismissBridgeApproval(approvalId = approvalId)
            pushSummaryToWatch(if (isLocked) WatchSummaryPayload.locked() else summary)
        }
    }

    fun resyncLatestSummaryIfReady() {
        scope.launch {
            val summary = coordinator.summaryForResync()
            pushSummaryToWatch(summary)
        }
    }

    /** Handles a raw incoming Watch message received on [WatchCompanionLimits.MESSAGE_PATH_COMMAND]. */
    fun onIncomingWatchMessage(sourceNodeId: String, rawBytes: ByteArray) {
        scope.launch {
            val decoded = try {
                WatchMessageCodec.decode(rawBytes)
            } catch (_: Exception) {
                val fallback = WatchApprovalDecisionResponse.create(
                    approvalId = "invalid",
                    nonce = "invalid-nonce",
                    status = WatchApprovalResultStatus.ERROR,
                    message = "Rejected invalid watch message.",
                )
                sendMessageToNode(
                    nodeId = sourceNodeId,
                    message = WatchWireMessage.ApprovalDecisionResponse(fallback),
                )
                return@launch
            }

            val fallbackProfile = serverStore.activeProfile

            when (decoded) {
                is WatchWireMessage.RequestSync -> {
                    val outcome = coordinator.refreshFromServerOutcome(profile = fallbackProfile)
                    if (outcome is WatchRefreshResult.Refreshed) {
                        pushSummaryToWatch(outcome.summary)
                    }
                    val replySummary = if (lockChecker.isLockedForHeadlessExecution()) {
                        WatchSummaryPayload.locked()
                    } else {
                        outcome.summary
                    }
                    sendMessageToNode(
                        nodeId = sourceNodeId,
                        message = WatchWireMessage.SummarySync(replySummary),
                    )
                }

                is WatchWireMessage.ApprovalDecisionRequest -> {
                    val (response, updatedSummary) = coordinator.handleApprovalDecision(
                        request = decoded.payload,
                        fallbackProfile = fallbackProfile,
                    )
                    // Always push wipes (locked/signed-out), authoritative resolutions, or non-empty cards;
                    // avoid pushing an empty unhydrated offline placeholder when a cold-start refresh failed/timed out.
                    val shouldPushSummary = updatedSummary.reachability.isRestricted ||
                        response.status.clearsPendingCardLocally ||
                        updatedSummary.pendingApprovals.isNotEmpty()
                    if (shouldPushSummary) {
                        pushSummaryToWatch(updatedSummary)
                    }
                    sendMessageToNode(
                        nodeId = sourceNodeId,
                        message = WatchWireMessage.ApprovalDecisionResponse(response),
                    )
                    if (response.status.isSuccess &&
                        !lockChecker.isLockedForHeadlessExecution() &&
                        fallbackProfile != null
                    ) {
                        widgetCoordinator.refreshNow(force = true)
                    }
                }

                is WatchWireMessage.VoiceCaptureRequest -> {
                    val response = coordinator.handleVoiceCapture(
                        request = decoded.payload,
                        fallbackProfile = fallbackProfile,
                    )
                    sendMessageToNode(
                        nodeId = sourceNodeId,
                        message = WatchWireMessage.VoiceCaptureResponse(response),
                    )
                    if (response.status == WatchVoiceCaptureResultStatus.QUEUED && fallbackProfile != null) {
                        captureQueueCoordinator.refreshCounts()
                        captureQueueCoordinator.scheduleBackgroundUpload(
                            initialDelayMs = 0L,
                            replaceExisting = true,
                        )
                        captureQueueCoordinator.flushProfileNow(fallbackProfile)
                    }
                }

                is WatchWireMessage.SummarySync,
                is WatchWireMessage.ApprovalDecisionResponse,
                is WatchWireMessage.VoiceCaptureResponse,
                -> {
                    // Phone does not accept downstream-only messages from Watch.
                }
            }
        }
    }

    // ---- Outbound Wearable Data Layer Delivery ----

    private suspend fun handleRefreshOutcome(outcome: WatchRefreshResult) {
        when (outcome) {
            is WatchRefreshResult.Refreshed -> {
                val summary = outcome.summary
                if (outcome.approvalsAuthoritative ||
                    summary.reachability.isRestricted ||
                    summary.pendingApprovals.isNotEmpty()
                ) {
                    pushSummaryToWatch(summary)
                }
            }

            is WatchRefreshResult.Abandoned -> {
                if (outcome.summary.reachability == WatchReachability.LOCKED) {
                    pushSummaryToWatch(outcome.summary)
                }
            }
        }
    }

    private suspend fun pushSummaryToWatch(summary: WatchSummaryPayload) {
        // Fail-closed re-check immediately before publishing anything over the Wearable Data Layer.
        val safeSummary = if (lockChecker.isLockedForHeadlessExecution()) {
            WatchSummaryPayload.locked()
        } else {
            summary
        }
        val wireBytes = try {
            WatchMessageCodec.encodeToBytes(WatchWireMessage.SummarySync(safeSummary))
        } catch (_: Exception) {
            return
        }

        // 1. Persist latest summary in DataClient so disconnected watches receive it immediately on reconnect.
        try {
            val req = PutDataMapRequest.create(WatchCompanionLimits.DATA_ITEM_SUMMARY_PATH).apply {
                dataMap.putByteArray(WatchCompanionLimits.DATA_ITEM_ENVELOPE_KEY, wireBytes)
                dataMap.putLong(
                    WatchCompanionLimits.DATA_ITEM_UPDATED_AT_MS_KEY,
                    System.currentTimeMillis() + pushSequence.incrementAndGet(),
                )
            }.asPutDataRequest().setUrgent()
            Wearable.getDataClient(appContext).putDataItem(req).await()
            coordinator.markSummaryPushed()
        } catch (_: Exception) {
            // Retain pending in coordinator until Google Play Services / paired watch is available.
        }

        // 2. Also push via MessageClient to currently reachable watch nodes for low-latency updates.
        val nodeIds = resolveConnectedWatchNodeIds()
        for (nodeId in nodeIds) {
            sendRawMessageToNode(nodeId, wireBytes)
        }
    }

    private suspend fun sendMessageToNode(nodeId: String, message: WatchWireMessage) {
        val wireBytes = try {
            WatchMessageCodec.encodeToBytes(message)
        } catch (_: Exception) {
            return
        }
        sendRawMessageToNode(nodeId, wireBytes)
    }

    private suspend fun sendRawMessageToNode(nodeId: String, wireBytes: ByteArray) {
        try {
            Wearable.getMessageClient(appContext)
                .sendMessage(nodeId, WatchCompanionLimits.MESSAGE_PATH_RESPONSE, wireBytes)
                .await()
        } catch (_: Exception) {
        }
    }

    private suspend fun resolveConnectedWatchNodeIds(): List<String> {
        try {
            val capabilityInfo = Wearable.getCapabilityClient(appContext)
                .getCapability(WatchCompanionLimits.CAPABILITY_WATCH, CapabilityClient.FILTER_REACHABLE)
                .await()
            val capable = capabilityInfo.nodes.map { it.id }
            if (capable.isNotEmpty()) return capable
        } catch (_: Exception) {
        }
        return try {
            Wearable.getNodeClient(appContext).connectedNodes.await().map { it.id }
        } catch (_: Exception) {
            emptyList()
        }
    }
}
