package com.shifamily.pocketagent.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class DeepLinkAndAppLockPolicyTest {

    @Test
    fun parsesSafeDeepLinksAndRejectsSecretsOrUnsafeRoutes() {
        assertEquals(
            PocketAgentDeepLink.OpenSwitcher,
            PocketAgentDeepLink.parse("pocketagent://switch"),
        )
        assertEquals(
            PocketAgentDeepLink.PrefillServer("https://hub.example.com", "My Hub"),
            PocketAgentDeepLink.parse("pocketagent://connect?url=https%3A%2F%2Fhub.example.com%2F&name=My%20Hub"),
        )
        assertEquals(
            PocketAgentDeepLink.PairServer("https://hub.example.com", "Office"),
            PocketAgentDeepLink.parse("pocketagent://pair?url=https%3A%2F%2Fhub.example.com&name=Office"),
        )
        // Zero-secret pairing rejects token/secret parameters
        assertNull(PocketAgentDeepLink.parse("pocketagent://pair?url=https%3A%2F%2Fhub.example.com&token=abc123"))
        assertNull(PocketAgentDeepLink.parse("pocketagent://connect?url=javascript:alert(1)"))

        assertEquals(
            PocketAgentDeepLink.OpenRoute("#/s/sess-1", "dev01"),
            PocketAgentDeepLink.parse("pocketagent://open?route=%2Fs%2Fsess-1&host=dev01"),
        )
        assertNull(PocketAgentDeepLink.parse("pocketagent://open?route=https://evil.example"))
        assertNull(PocketAgentDeepLink.parse("pocketagent://open?route=/../secret"))

        assertEquals(
            PocketAgentDeepLink.RunQuickAction(QuickAction.OPEN_AGENTS, null),
            PocketAgentDeepLink.parse("pocketagent://agents"),
        )
    }

    @Test
    fun enforcesAppLockPolicyForEventsBridgeMessagesDeepLinksAndToggles() {
        // FLAG_SECURE mirrors lock state
        assertTrue(AppLockPolicy.shouldSetFlagSecure(isLocked = true))
        assertFalse(AppLockPolicy.shouldSetFlagSecure(isLocked = false))

        // Window title redacted while locked
        assertEquals(
            WindowTitlePayload.DEFAULT,
            AppLockPolicy.effectiveWindowTitle(WindowTitlePayload("Secret Chat", "dev01"), isLocked = true),
        )

        // Deep link gating & bounded deferred unlock buffer
        val buffer = DeferredUnlockBuffer()
        assertEquals(
            AppLockAction.DEFER_UNTIL_UNLOCKED,
            buffer.enqueue(DeferredUnlockEvent.DeepLink(PocketAgentDeepLink.OpenRoute("#/agents", null)), isLocked = true),
        )
        // Denied switcher link must NOT overwrite a valid deferred deep link
        assertEquals(
            AppLockAction.DENY,
            buffer.enqueue(DeferredUnlockEvent.DeepLink(PocketAgentDeepLink.OpenSwitcher), isLocked = true),
        )
        assertNull(buffer.takeIfUnlocked(isLocked = true))
        val taken = buffer.takeIfUnlocked(isLocked = false)
        assertEquals(
            DeferredUnlockEvent.DeepLink(PocketAgentDeepLink.OpenRoute("#/agents", null)),
            taken,
        )
        assertNull(buffer.takeIfUnlocked(isLocked = false))

        // Notification tap received while locked is deferred until unlock
        val notifTap = DeferredUnlockEvent.NotificationTap(
            hashRoute = "#/s/sess-1",
            expectedOriginSerialized = "https://hub.example.com",
            notificationTag = "approval-sess-1",
            kind = NativeNotificationKind.APPROVAL,
        )
        assertEquals(AppLockAction.DEFER_UNTIL_UNLOCKED, buffer.enqueue(notifTap, isLocked = true))
        assertNull(buffer.takeIfUnlocked(isLocked = true))
        assertEquals(notifTap, buffer.takeIfUnlocked(isLocked = false))

        // Phase 1 AppLockGatedEvent checks
        assertEquals(AppLockAction.DENY, AppLockPolicy.evaluate(AppLockGatedEvent.KEY_COMMAND, isLocked = true))
        assertEquals(AppLockAction.DENY, AppLockPolicy.evaluate(AppLockGatedEvent.WINDOW_CREATION, isLocked = true))
        assertEquals(AppLockAction.DENY, AppLockPolicy.evaluate(AppLockGatedEvent.DOWNLOAD, isLocked = true))
        assertEquals(AppLockAction.ALLOW, AppLockPolicy.evaluate(AppLockGatedEvent.DOWNLOAD, isLocked = false))

        // Bridge message gating
        assertEquals(AppLockAction.DENY, AppLockPolicy.evaluate(BridgeMessage.SetAudioActive(true), isLocked = true))
        assertEquals(AppLockAction.ALLOW, AppLockPolicy.evaluate(BridgeMessage.SetAudioActive(false), isLocked = true))
        assertEquals(AppLockAction.DENY, AppLockPolicy.evaluate(BridgeMessage.OpenWindow("#/breakout/ink/v1"), isLocked = true))
        assertEquals(
            AppLockAction.ALLOW,
            AppLockPolicy.evaluate(
                BridgeMessage.Notify(NativeNotificationPayload("T", "B", "#/s/1")),
                isLocked = true,
            ),
        )
        assertEquals(AppLockAction.DENY, AppLockPolicy.evaluate(BridgeMessage.OpenServerSwitcher, isLocked = true))
        assertEquals(
            AppLockAction.DENY,
            AppLockPolicy.evaluate(BridgeMessage.OpenNativeInkSheet(NativeInkRequest("ink_lock_1")), isLocked = true),
        )
        assertEquals(
            AppLockAction.ALLOW,
            AppLockPolicy.evaluate(BridgeMessage.OpenNativeInkSheet(NativeInkRequest("ink_lock_1")), isLocked = false),
        )
        assertEquals(
            AppLockAction.DENY,
            AppLockPolicy.evaluate(
                BridgeMessage.OpenQuickLook(
                    QuickLookRequest("ql_lock_1", "https://hub.example.com/a.pdf", "a.pdf", "application/pdf", true),
                ),
                isLocked = true,
            ),
        )
        assertEquals(
            AppLockAction.ALLOW,
            AppLockPolicy.evaluate(
                BridgeMessage.OpenQuickLook(
                    QuickLookRequest("ql_lock_1", "https://hub.example.com/a.pdf", "a.pdf", "application/pdf", true),
                ),
                isLocked = false,
            ),
        )
        assertFalse(AppLockPolicy.allowsHeadlessExecution(isAppLockEnabled = true, isAppLocked = true))
        assertTrue(AppLockPolicy.allowsHeadlessExecution(isAppLockEnabled = true, isAppLocked = false))
        assertTrue(AppLockPolicy.allowsHeadlessExecution(isAppLockEnabled = false, isAppLocked = false))
        assertEquals(AppLockAction.DENY, AppLockPolicy.evaluate(BridgeMessage.ShowToast(NativeToastPayload(NativeToastKind.INFO, "hi")), isLocked = true))
        assertEquals(AppLockAction.DEFER_UNTIL_UNLOCKED, AppLockPolicy.evaluate(BridgeMessage.SetKeepAwake(true), isLocked = true))
        assertEquals(AppLockAction.ALLOW, AppLockPolicy.evaluate(BridgeMessage.SetKeepAwake(false), isLocked = true))
        assertEquals(AppLockAction.ALLOW, AppLockPolicy.evaluate(BridgeMessage.SetAuthenticated(false), isLocked = true))
        assertEquals(AppLockAction.ALLOW, AppLockPolicy.evaluate(BridgeMessage.SetThemeSurface(ThemeSurfacePayload.DEFAULT_LIGHT), isLocked = true))

        // Phase 5C (PA-385): Live Text OCR and PiP monitor App Lock gates
        assertEquals(
            AppLockAction.DENY,
            AppLockPolicy.evaluate(BridgeMessage.OpenLiveTextScanner(LiveTextScanRequest("lt_lock_1")), isLocked = true),
        )
        assertEquals(
            AppLockAction.ALLOW,
            AppLockPolicy.evaluate(BridgeMessage.OpenLiveTextScanner(LiveTextScanRequest("lt_lock_1")), isLocked = false),
        )
        assertFalse(AppLockPolicy.allowsLiveTextScanner(isLocked = true))
        assertTrue(AppLockPolicy.allowsLiveTextScanner(isLocked = false))

        assertEquals(AppLockAction.DENY, AppLockPolicy.evaluate(BridgeMessage.SetPiPMonitor(true), isLocked = true))
        assertEquals(AppLockAction.ALLOW, AppLockPolicy.evaluate(BridgeMessage.SetPiPMonitor(false), isLocked = true))
        assertEquals(AppLockAction.ALLOW, AppLockPolicy.evaluate(BridgeMessage.SyncPiPStatus(PiPStatusSyncPayload.IDLE), isLocked = true))
        assertFalse(AppLockPolicy.allowsPiPMonitor(isLocked = true))
        assertTrue(AppLockPolicy.allowsPiPMonitor(isLocked = false))

        // Toggle auth requirements
        assertEquals(AppLockAuthRequirement.NO_CHANGE, AppLockPolicy.authenticationRequirement(true, true))
        assertEquals(AppLockAuthRequirement.REQUIRE_AUTHENTICATION, AppLockPolicy.authenticationRequirement(false, true))
        assertEquals(AppLockAuthRequirement.REQUIRE_AUTHENTICATION, AppLockPolicy.authenticationRequirement(true, false))
        assertFalse(AppLockPolicy.shouldAllowToggleAttempt(AppLockState(isEnabled = true, isLocked = true), requestedEnabled = false, isAuthenticating = false))
        assertTrue(AppLockPolicy.shouldAllowToggleAttempt(AppLockState(isEnabled = false, isLocked = false), requestedEnabled = true, isAuthenticating = false))

        // Background lock while auth prompt open preserves locked state
        assertEquals(
            AppLockState(isEnabled = true, isLocked = true),
            AppLockPolicy.resolveToggle(
                stateAfterAuth = AppLockState(isEnabled = true, isLocked = true),
                requestedEnabled = false,
                authenticationSucceeded = true,
            ),
        )
    }
}
