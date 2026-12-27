package com.shifamily.pocketagent.wear.datalayer

import com.google.android.gms.wearable.CapabilityInfo
import com.google.android.gms.wearable.DataEvent
import com.google.android.gms.wearable.DataEventBuffer
import com.google.android.gms.wearable.DataMapItem
import com.google.android.gms.wearable.MessageEvent
import com.google.android.gms.wearable.WearableListenerService
import com.shifamily.pocketagent.core.WatchCompanionLimits
import com.shifamily.pocketagent.wear.PocketAgentWearApplication

/**
 * Watch-side Wearable Data Layer listener receiving summary updates (including immediate
 * lock/logout/switch/delete wipes) and phone command responses even when the watch app UI
 * is not in the foreground.
 */
class WatchDataLayerListenerService : WearableListenerService() {

    override fun onDataChanged(dataEvents: DataEventBuffer) {
        super.onDataChanged(dataEvents)
        val app = application as? PocketAgentWearApplication ?: return
        for (event in dataEvents) {
            if (event.type != DataEvent.TYPE_CHANGED) continue
            if (event.dataItem.uri.path != WatchCompanionLimits.DATA_ITEM_SUMMARY_PATH) continue
            val dataMap = DataMapItem.fromDataItem(event.dataItem).dataMap
            val envelopeBytes = dataMap.getByteArray(WatchCompanionLimits.DATA_ITEM_ENVELOPE_KEY)
            if (envelopeBytes != null) {
                app.sessionManager.onIncomingSummaryBytes(envelopeBytes)
            }
        }
    }

    override fun onMessageReceived(messageEvent: MessageEvent) {
        super.onMessageReceived(messageEvent)
        if (messageEvent.path != WatchCompanionLimits.MESSAGE_PATH_RESPONSE) return
        val app = application as? PocketAgentWearApplication ?: return
        app.sessionManager.onIncomingResponseBytes(messageEvent.data)
    }

    override fun onCapabilityChanged(capabilityInfo: CapabilityInfo) {
        super.onCapabilityChanged(capabilityInfo)
        if (capabilityInfo.name != WatchCompanionLimits.CAPABILITY_PHONE) return
        val app = application as? PocketAgentWearApplication ?: return
        app.sessionManager.onPhoneReachabilityChanged(capabilityInfo.nodes.isNotEmpty())
    }
}
