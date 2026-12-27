package com.shifamily.pocketagent.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class HomeQuickActionsTest {

    @Test
    fun registersExactFourShortcutsInCanonicalOrderWithExpectedDeepLinks() {
        val actions = HomeQuickAction.entries
        assertEquals(4, actions.size)

        assertEquals(HomeQuickAction.QUICK_CAPTURE, actions[0])
        assertEquals("Quick Capture", actions[0].shortLabel)
        assertEquals("pocketagent://native-capture", actions[0].deepLinkUri)

        assertEquals(HomeQuickAction.VOICE_MODE, actions[1])
        assertEquals("Voice Mode", actions[1].shortLabel)
        assertEquals("pocketagent://voice-mode", actions[1].deepLinkUri)

        assertEquals(HomeQuickAction.ATTENTION_INBOX, actions[2])
        assertEquals("Attention Inbox", actions[2].shortLabel)
        assertEquals("pocketagent://inbox", actions[2].deepLinkUri)

        assertEquals(HomeQuickAction.SCAN_DOCUMENT, actions[3])
        assertEquals("Scan Document", actions[3].shortLabel)
        assertEquals("pocketagent://scan-document", actions[3].deepLinkUri)
    }

    @Test
    fun resolvesShortcutIdsAndRoutesCleanlyThroughDeepLinkRouter() {
        val standaloneCtx = DeepLinkContext(serverKind = ServerKind.STANDALONE)
        val hubCtx = DeepLinkContext(serverKind = ServerKind.HUB)

        for (action in HomeQuickAction.entries) {
            val fromId = HomeQuickAction.resolveDeepLink(shortcutId = action.shortcutId)
            assertEquals(action.deepLink, fromId)

            val fromUri = PocketAgentDeepLink.parse(action.deepLinkUri)
            assertEquals(action.deepLink, fromUri)

            val standaloneRoute = DeepLinkRouter.resolve(action.deepLink, standaloneCtx)
            assertNotNull("Expected route for $action on standalone", standaloneRoute)
            val hubRoute = DeepLinkRouter.resolve(action.deepLink, hubCtx)
            assertNotNull("Expected route for $action on hub", hubRoute)
        }

        // Verify exact resolved actions
        assertEquals(
            DeepLinkAction.NATIVE_CAPTURE,
            DeepLinkRouter.resolve(HomeQuickAction.QUICK_CAPTURE.deepLink, standaloneCtx)?.action,
        )
        assertEquals(
            DeepLinkAction.VOICE_MODE,
            DeepLinkRouter.resolve(HomeQuickAction.VOICE_MODE.deepLink, standaloneCtx)?.action,
        )
        assertEquals(
            DeepLinkAction.OPEN_INBOX,
            DeepLinkRouter.resolve(HomeQuickAction.ATTENTION_INBOX.deepLink, standaloneCtx)?.action,
        )
        assertEquals(
            DeepLinkAction.SCAN_DOCUMENT,
            DeepLinkRouter.resolve(HomeQuickAction.SCAN_DOCUMENT.deepLink, standaloneCtx)?.action,
        )

        // Never resolves switcher/prefill/pair from untrusted shortcut fallback URIs
        assertNull(HomeQuickAction.resolveDeepLink(null, "pocketagent://switch"))
        assertNull(HomeQuickAction.resolveDeepLink(null, "pocketagent://pair?url=https%3A%2F%2Fevil.test"))
        assertNull(HomeQuickAction.resolveDeepLink(null, "pocketagent://connect?url=https%3A%2F%2Fevil.test"))
    }

    @Test
    fun allFourShortcutsDeferInDeferredUnlockBufferWhileAppLockIsActive() {
        for (action in HomeQuickAction.entries) {
            assertEquals(AppLockAction.ALLOW, HomeQuickAction.appLockDisposition(action, isLocked = false))
            assertEquals(AppLockAction.DEFER_UNTIL_UNLOCKED, HomeQuickAction.appLockDisposition(action, isLocked = true))

            val buffer = DeferredUnlockBuffer()
            val event = DeferredUnlockEvent.DeepLink(action.deepLink)
            assertEquals(AppLockAction.DEFER_UNTIL_UNLOCKED, buffer.enqueue(event, isLocked = true))
            assertNull(buffer.takeIfUnlocked(isLocked = true))
            assertEquals(event, buffer.takeIfUnlocked(isLocked = false))
            assertNull(buffer.takeIfUnlocked(isLocked = false))
        }
    }

    @Test
    fun pushNotificationsTargetingInboxSetRequestsAttentionInboxAndDeferWhenLocked() {
        val origin = Origin.fromUrlString("https://hub.example.com")!!
        val alert = NativePushSanitizer.buildNotification(
            event = RawPushEvent(
                title = "Daily digest ready",
                body = "Secret body never copied",
                url = "#/inbox",
                kind = "digest",
            ),
            serverOrigin = origin,
            serverId = "srv-1",
        )
        assertTrue(alert.routing.requestsAttentionInbox)
        assertEquals("#/inbox", alert.hashRoute)
        assertFalse(alert.body.contains("Secret body"))

        val tap = DeferredUnlockEvent.NotificationTap(
            hashRoute = alert.hashRoute,
            expectedOriginSerialized = origin.serialized,
            actionOverride = DeepLinkAction.OPEN_INBOX,
        )
        val buffer = DeferredUnlockBuffer()
        assertEquals(AppLockAction.DEFER_UNTIL_UNLOCKED, buffer.enqueue(tap, isLocked = true))
        assertEquals(tap, buffer.takeIfUnlocked(isLocked = false))
    }
}
