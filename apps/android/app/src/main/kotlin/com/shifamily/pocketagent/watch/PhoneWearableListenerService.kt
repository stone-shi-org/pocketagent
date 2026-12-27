package com.shifamily.pocketagent.watch

import com.google.android.gms.wearable.CapabilityInfo
import com.google.android.gms.wearable.MessageEvent
import com.google.android.gms.wearable.WearableListenerService
import com.shifamily.pocketagent.PocketAgentApplication
import com.shifamily.pocketagent.core.WatchCompanionLimits

/**
 * Background Wearable Data Layer listener hosted by the phone `:app`.
 *
 * Receives explicit watch commands (`request_sync`, `approval_decision_request`,
 * `voice_capture_request`) on [WatchCompanionLimits.MESSAGE_PATH_COMMAND] and
 * resyncs the latest counts-only (or `.LOCKED` wipe) summary when a paired Wear OS
 * watch becomes reachable.
 */
class PhoneWearableListenerService : WearableListenerService() {

    override fun onMessageReceived(messageEvent: MessageEvent) {
        super.onMessageReceived(messageEvent)
        if (messageEvent.path != WatchCompanionLimits.MESSAGE_PATH_COMMAND) return
        val app = application as? PocketAgentApplication ?: return
        app.watchDataLayerBridge.onIncomingWatchMessage(
            sourceNodeId = messageEvent.sourceNodeId,
            rawBytes = messageEvent.data,
        )
    }

    override fun onCapabilityChanged(capabilityInfo: CapabilityInfo) {
        super.onCapabilityChanged(capabilityInfo)
        if (capabilityInfo.name != WatchCompanionLimits.CAPABILITY_WATCH) return
        val app = application as? PocketAgentApplication ?: return
        if (capabilityInfo.nodes.isNotEmpty()) {
            app.watchDataLayerBridge.resyncLatestSummaryIfReady()
        }
    }
}
