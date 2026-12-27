package com.shifamily.pocketagent.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class BubblePolicyTest {

    private val originA = OriginGuard.fromUrlString("https://pa-a.example.test")!!
    private val originB = OriginGuard.fromUrlString("https://pa-b.example.test")!!

    private fun sampleApproval(
        approvalId: String? = "apr_123",
        sessionId: String = "sess_1",
        hostId: String? = "host_1",
    ) = AttentionApprovalItem(
        approvalId = approvalId,
        sessionId = sessionId,
        hostId = hostId,
        hostLabel = "homesrv",
        agentKind = NativeApprovalAgentKind.CODING,
        title = "Coding Agent",
        route = "#/agents/$sessionId",
    )

    @Test
    fun bubbleStateDefaultsOffAndRedactsImmediatelyWhenAppLockEngages() {
        val initial = BubbleStateMachine()
        assertFalse("Floating Bubbles must default OFF", initial.isEnabled)
        assertEquals(BubbleSurfaceMode.DISABLED, initial.effectiveSurfaceMode)
        assertTrue(initial.shouldDismissSystemBubbles)
        assertTrue(initial.visibleApprovals.isEmpty())

        // Enable, authenticate, bind server, and receive an urgent approval
        val active = initial
            .withEnabled(true)
            .withAuthenticated(true)
            .withActiveServer("srv-1", originA.allowedOrigin.serialized)
            .onUrgentApprovalReceived(sampleApproval("apr_1"))

        assertEquals(BubbleSurfaceMode.APPROVAL_TRIAGE, active.effectiveSurfaceMode)
        assertFalse(active.shouldDismissSystemBubbles)
        assertEquals(1, active.visibleApprovals.size)

        // Pin a Pocket Agent chat as well
        val withPinned = active.onPinPocketAgentChat(
            BubblePinnedChatTarget(
                serverId = "srv-1",
                originSerialized = originA.allowedOrigin.serialized,
                hashRoute = "#/planner/chat-1",
                label = "Daily Assistant",
            ),
        )
        assertEquals(BubbleSurfaceMode.PINNED_CHAT, withPinned.effectiveSurfaceMode)
        assertEquals("Daily Assistant", withPinned.effectiveHeaderTitle)
        assertNotNull(withPinned.visiblePinnedChat)

        // Engaging App Lock MUST redact immediately, wipe memory-only approvals, and hide pinned chat
        val locked = withPinned.withAppLockState(isAppLockEnabled = true, isLocked = true)
        assertEquals(BubbleSurfaceMode.REDACTED_LOCKED, locked.effectiveSurfaceMode)
        assertTrue(locked.shouldDismissSystemBubbles)
        assertTrue("Pending approvals must be wiped from RAM on lock", locked.pendingApprovals.isEmpty())
        assertTrue(locked.visibleApprovals.isEmpty())
        assertNull(locked.visiblePinnedChat)
        assertEquals(BubbleMetadataSanitizer.REDACTED_LOCKED_TITLE, locked.effectiveHeaderTitle)
        assertEquals(BubbleDismissReason.APP_LOCKED, locked.lastDismissReason)

        // Approvals arriving while locked are strictly ignored
        val ignoredWhileLocked = locked.onUrgentApprovalReceived(sampleApproval("apr_2"))
        assertTrue(ignoredWhileLocked.pendingApprovals.isEmpty())
        assertEquals(BubbleSurfaceMode.REDACTED_LOCKED, ignoredWhileLocked.effectiveSurfaceMode)

        // Metadata builders fail closed while locked
        assertNull(
            BubbleMetadataSanitizer.buildApprovalBubbleMetadata(
                isEnabled = true,
                isAppLockEnabled = true,
                isLocked = true,
                isAuthenticated = true,
                serverId = "srv-1",
                originGuard = originA,
                hashRoute = "#/agents/sess_1",
                approvalId = "apr_2",
                sessionId = "sess_1",
            ),
        )
        assertNull(
            BubbleMetadataSanitizer.buildPinnedChatBubbleMetadata(
                isEnabled = true,
                isAppLockEnabled = true,
                isLocked = true,
                isAuthenticated = true,
                serverId = "srv-1",
                originGuard = originA,
                hashRoute = "#/planner/chat-1",
            ),
        )
    }

    @Test
    fun approvalDecisionsRequireExplicitHumanActionAndEnforceAllSecurityGates() {
        val pendingIds = setOf("apr_valid")

        // Explicit Allow and Deny succeed when all invariants hold
        assertEquals(
            BubbleApprovalGateResult.ALLOWED,
            BubbleApprovalPolicy.evaluateDecision(
                decision = BubbleApprovalDecision.ALLOW,
                isEnabled = true,
                isAppLockEnabled = true,
                isLocked = false,
                isAuthenticated = true,
                explicitUserAction = true,
                targetServerId = "srv-1",
                activeServerId = "srv-1",
                targetOriginSerialized = originA.allowedOrigin.serialized,
                activeOriginSerialized = originA.allowedOrigin.serialized,
                approvalId = "apr_valid",
                pendingApprovalIds = pendingIds,
            ),
        )
        assertEquals(
            BubbleApprovalGateResult.ALLOWED,
            BubbleApprovalPolicy.evaluateDecision(
                decision = BubbleApprovalDecision.DENY,
                isEnabled = true,
                isAppLockEnabled = true,
                isLocked = false,
                isAuthenticated = true,
                explicitUserAction = true,
                targetServerId = "srv-1",
                activeServerId = "srv-1",
                targetOriginSerialized = originA.allowedOrigin.serialized,
                activeOriginSerialized = originA.allowedOrigin.serialized,
                approvalId = "apr_valid",
                pendingApprovalIds = pendingIds,
            ),
        )

        // Non-explicit (e.g. timer/automatic) action is ALWAYS denied — never auto-approves
        assertEquals(
            BubbleApprovalGateResult.DENIED_NOT_EXPLICIT,
            BubbleApprovalPolicy.evaluateDecision(
                decision = BubbleApprovalDecision.ALLOW,
                isEnabled = true,
                isAppLockEnabled = false,
                isLocked = false,
                isAuthenticated = true,
                explicitUserAction = false,
                targetServerId = "srv-1",
                activeServerId = "srv-1",
                targetOriginSerialized = originA.allowedOrigin.serialized,
                activeOriginSerialized = originA.allowedOrigin.serialized,
                approvalId = "apr_valid",
                pendingApprovalIds = pendingIds,
            ),
        )

        // App Lock blocks every decision fail-closed
        assertEquals(
            BubbleApprovalGateResult.DENIED_LOCKED,
            BubbleApprovalPolicy.evaluateDecision(
                decision = BubbleApprovalDecision.ALLOW,
                isEnabled = true,
                isAppLockEnabled = true,
                isLocked = true,
                isAuthenticated = true,
                explicitUserAction = true,
                targetServerId = "srv-1",
                activeServerId = "srv-1",
                targetOriginSerialized = originA.allowedOrigin.serialized,
                activeOriginSerialized = originA.allowedOrigin.serialized,
                approvalId = "apr_valid",
                pendingApprovalIds = pendingIds,
            ),
        )

        // Disabled toggle blocks every decision
        assertEquals(
            BubbleApprovalGateResult.DENIED_DISABLED,
            BubbleApprovalPolicy.evaluateDecision(
                decision = BubbleApprovalDecision.DENY,
                isEnabled = false,
                isAppLockEnabled = false,
                isLocked = false,
                isAuthenticated = true,
                explicitUserAction = true,
                targetServerId = "srv-1",
                activeServerId = "srv-1",
                targetOriginSerialized = originA.allowedOrigin.serialized,
                activeOriginSerialized = originA.allowedOrigin.serialized,
                approvalId = "apr_valid",
                pendingApprovalIds = pendingIds,
            ),
        )

        // Signed-out state blocks every decision
        assertEquals(
            BubbleApprovalGateResult.DENIED_SIGNED_OUT,
            BubbleApprovalPolicy.evaluateDecision(
                decision = BubbleApprovalDecision.ALLOW,
                isEnabled = true,
                isAppLockEnabled = false,
                isLocked = false,
                isAuthenticated = false,
                explicitUserAction = true,
                targetServerId = "srv-1",
                activeServerId = "srv-1",
                targetOriginSerialized = originA.allowedOrigin.serialized,
                activeOriginSerialized = originA.allowedOrigin.serialized,
                approvalId = "apr_valid",
                pendingApprovalIds = pendingIds,
            ),
        )

        // Server ID or origin mismatch blocks every decision
        assertEquals(
            BubbleApprovalGateResult.DENIED_SERVER_MISMATCH,
            BubbleApprovalPolicy.evaluateDecision(
                decision = BubbleApprovalDecision.ALLOW,
                isEnabled = true,
                isAppLockEnabled = false,
                isLocked = false,
                isAuthenticated = true,
                explicitUserAction = true,
                targetServerId = "srv-1",
                activeServerId = "srv-2",
                targetOriginSerialized = originA.allowedOrigin.serialized,
                activeOriginSerialized = originA.allowedOrigin.serialized,
                approvalId = "apr_valid",
                pendingApprovalIds = pendingIds,
            ),
        )
        assertEquals(
            BubbleApprovalGateResult.DENIED_SERVER_MISMATCH,
            BubbleApprovalPolicy.evaluateDecision(
                decision = BubbleApprovalDecision.ALLOW,
                isEnabled = true,
                isAppLockEnabled = false,
                isLocked = false,
                isAuthenticated = true,
                explicitUserAction = true,
                targetServerId = "srv-1",
                activeServerId = "srv-1",
                targetOriginSerialized = originA.allowedOrigin.serialized,
                activeOriginSerialized = originB.allowedOrigin.serialized,
                approvalId = "apr_valid",
                pendingApprovalIds = pendingIds,
            ),
        )

        // Unknown / already-resolved approvalId is rejected
        assertEquals(
            BubbleApprovalGateResult.DENIED_NOT_PENDING,
            BubbleApprovalPolicy.evaluateDecision(
                decision = BubbleApprovalDecision.ALLOW,
                isEnabled = true,
                isAppLockEnabled = false,
                isLocked = false,
                isAuthenticated = true,
                explicitUserAction = true,
                targetServerId = "srv-1",
                activeServerId = "srv-1",
                targetOriginSerialized = originA.allowedOrigin.serialized,
                activeOriginSerialized = originA.allowedOrigin.serialized,
                approvalId = "apr_stale",
                pendingApprovalIds = pendingIds,
            ),
        )

        // Missing approvalId (e.g. interactive AskUserQuestion) requires in-app review
        assertEquals(
            BubbleApprovalGateResult.DENIED_REQUIRES_IN_APP,
            BubbleApprovalPolicy.evaluateDecision(
                decision = BubbleApprovalDecision.ALLOW,
                isEnabled = true,
                isAppLockEnabled = false,
                isLocked = false,
                isAuthenticated = true,
                explicitUserAction = true,
                targetServerId = "srv-1",
                activeServerId = "srv-1",
                targetOriginSerialized = originA.allowedOrigin.serialized,
                activeOriginSerialized = originA.allowedOrigin.serialized,
                approvalId = null,
                pendingApprovalIds = pendingIds,
            ),
        )
    }

    @Test
    fun bubbleNotificationMetadataIsStrictlyGenericAndRejectsSecrets() {
        val approvalMeta = BubbleMetadataSanitizer.buildApprovalBubbleMetadata(
            isEnabled = true,
            isAppLockEnabled = false,
            isLocked = false,
            isAuthenticated = true,
            serverId = "srv-1",
            originGuard = originA,
            hashRoute = "#/agents/sess_1",
            approvalId = "apr_1",
            sessionId = "sess_1",
            hostId = "host_1",
        )
        assertNotNull(approvalMeta)
        assertEquals(NotificationChannelSpec.BUBBLES, approvalMeta!!.channel)
        assertEquals(BubbleMetadataSanitizer.GENERIC_APPROVAL_TITLE, approvalMeta.title)
        assertEquals(BubbleMetadataSanitizer.GENERIC_APPROVAL_BODY, approvalMeta.body)
        assertTrue(approvalMeta.shortcutId.startsWith("pa_bubble_approval_"))
        assertFalse(approvalMeta.shortcutId.contains("srv-1"))

        // Routes carrying sensitive query parameters are strictly rejected
        assertNull(
            BubbleMetadataSanitizer.buildApprovalBubbleMetadata(
                isEnabled = true,
                isAppLockEnabled = false,
                isLocked = false,
                isAuthenticated = true,
                serverId = "srv-1",
                originGuard = originA,
                hashRoute = "#/agents/sess_1?token=supersecret123",
                approvalId = "apr_1",
                sessionId = "sess_1",
            ),
        )
        assertNull(
            BubbleMetadataSanitizer.buildPinnedChatBubbleMetadata(
                isEnabled = true,
                isAppLockEnabled = false,
                isLocked = false,
                isAuthenticated = true,
                serverId = "srv-1",
                originGuard = originA,
                hashRoute = "#/planner/chat-1?command=rm+-rf",
            ),
        )

        // Secret-looking chat labels fall back to generic "Pocket Agent"
        assertEquals(
            BubbleMetadataSanitizer.GENERIC_CHAT_PERSON,
            BubbleMetadataSanitizer.sanitizeChatLabel("Bearer eyJhbGciOiJIUzI1NiJ9.abcdef123456.sig12345678"),
        )
        assertEquals(
            BubbleMetadataSanitizer.GENERIC_CHAT_PERSON,
            BubbleMetadataSanitizer.sanitizeChatLabel("token=pah_abcdef12345678"),
        )
        assertEquals(
            BubbleMetadataSanitizer.GENERIC_CHAT_PERSON,
            BubbleMetadataSanitizer.sanitizeChatLabel("Inspect /etc/passwd"),
        )
        assertEquals("Release Planner", BubbleMetadataSanitizer.sanitizeChatLabel("Release\nPlanner\t"))

        // Approval vs chat bubbles use distinct notification IDs
        val chatMeta = BubbleMetadataSanitizer.buildPinnedChatBubbleMetadata(
            isEnabled = true,
            isAppLockEnabled = false,
            isLocked = false,
            isAuthenticated = true,
            serverId = "srv-1",
            originGuard = originA,
            hashRoute = "#/planner/chat-1",
        )
        assertNotNull(chatMeta)
        assertNotEquals(approvalMeta.notificationId, chatMeta!!.notificationId)
        assertNotEquals(approvalMeta.shortcutId, chatMeta.shortcutId)
    }

    @Test
    fun logoutServerSwitchServerDeleteAndToggleOffInstantlyDismissAndWipeMemory() {
        val base = BubbleStateMachine()
            .withEnabled(true)
            .withAuthenticated(true)
            .withActiveServer("srv-1", originA.allowedOrigin.serialized)
            .onUrgentApprovalReceived(sampleApproval("apr_1"))
            .onPinPocketAgentChat(
                BubblePinnedChatTarget(
                    serverId = "srv-1",
                    originSerialized = originA.allowedOrigin.serialized,
                    hashRoute = "#/planner/chat-1",
                    label = "Ops Chat",
                ),
            )

        // Logout
        val loggedOut = base.withAuthenticated(false)
        assertTrue(loggedOut.shouldDismissSystemBubbles)
        assertEquals(BubbleSurfaceMode.SIGNED_OUT, loggedOut.effectiveSurfaceMode)
        assertTrue(loggedOut.pendingApprovals.isEmpty())
        assertNull(loggedOut.pinnedChat)
        assertEquals(BubbleDismissReason.LOGGED_OUT, loggedOut.lastDismissReason)

        // Server switch
        val switched = base.withActiveServer("srv-2", originB.allowedOrigin.serialized)
        assertTrue(switched.pendingApprovals.isEmpty())
        assertNull(switched.pinnedChat)
        assertNull(switched.activeKind)
        assertEquals(BubbleDismissReason.SERVER_SWITCHED, switched.lastDismissReason)

        // Server delete
        val deleted = base.onServerDeleted("srv-1")
        assertTrue(deleted.shouldDismissSystemBubbles)
        assertTrue(deleted.pendingApprovals.isEmpty())
        assertNull(deleted.pinnedChat)
        assertEquals(BubbleDismissReason.SERVER_DELETED, deleted.lastDismissReason)

        // Toggle OFF
        val disabled = base.withEnabled(false)
        assertTrue(disabled.shouldDismissSystemBubbles)
        assertEquals(BubbleSurfaceMode.DISABLED, disabled.effectiveSurfaceMode)
        assertTrue(disabled.pendingApprovals.isEmpty())
        assertNull(disabled.pinnedChat)
        assertEquals(BubbleDismissReason.TOGGLE_DISABLED, disabled.lastDismissReason)
    }

    @Test
    fun nonActiveServerPushAndAuthChangesDoNotHijackOrWipeActiveBubbleState() {
        assertTrue(
            BubbleApprovalPolicy.isForActiveServer(
                targetServerId = "srv-1",
                targetOriginSerialized = originA.allowedOrigin.serialized,
                activeServerId = "srv-1",
                activeOriginSerialized = originA.allowedOrigin.serialized,
            ),
        )
        assertFalse(
            BubbleApprovalPolicy.isForActiveServer(
                targetServerId = "srv-2",
                targetOriginSerialized = originB.allowedOrigin.serialized,
                activeServerId = "srv-1",
                activeOriginSerialized = originA.allowedOrigin.serialized,
            ),
        )
        assertFalse(
            BubbleApprovalPolicy.isForActiveServer(
                targetServerId = "srv-1",
                targetOriginSerialized = originB.allowedOrigin.serialized,
                activeServerId = "srv-1",
                activeOriginSerialized = originA.allowedOrigin.serialized,
            ),
        )
        assertFalse(
            BubbleApprovalPolicy.isForActiveServer(
                targetServerId = "srv-1",
                targetOriginSerialized = originA.allowedOrigin.serialized,
                activeServerId = null,
                activeOriginSerialized = null,
            ),
        )

        val activePinned = BubblePinnedChatTarget(
            serverId = "srv-1",
            originSerialized = originA.allowedOrigin.serialized,
            hashRoute = "#/planner/chat-active",
            label = "Active Chat",
        )
        val activeState = BubbleStateMachine()
            .withEnabled(true)
            .withAuthenticated(true)
            .withActiveServer("srv-1", originA.allowedOrigin.serialized)
            .onUrgentApprovalReceived(sampleApproval("apr_active"))
            .onPinPocketAgentChat(activePinned)

        // Incoming push approval from non-active Server B MUST NOT wipe or take over Server A
        val afterOtherServerPush = activeState.onUrgentApprovalReceived(
            item = sampleApproval("apr_other", sessionId = "sess_other"),
            sourceServerId = "srv-2",
            sourceOriginSerialized = originB.allowedOrigin.serialized,
        )
        assertEquals(activeState, afterOtherServerPush)
        assertEquals("srv-1", afterOtherServerPush.activeServerId)
        assertEquals(originA.allowedOrigin.serialized, afterOtherServerPush.activeOriginSerialized)
        assertEquals(listOf("apr_active"), afterOtherServerPush.pendingApprovals.map { it.approvalId })
        assertEquals(activePinned, afterOtherServerPush.pinnedChat)
        assertEquals(BubbleKind.POCKET_AGENT_CHAT, afterOtherServerPush.activeKind)

        // Incoming push approval with matching ID but different origin MUST ALSO be ignored
        val afterOriginMismatchPush = activeState.onUrgentApprovalReceived(
            item = sampleApproval("apr_spoof"),
            sourceServerId = "srv-1",
            sourceOriginSerialized = originB.allowedOrigin.serialized,
        )
        assertEquals(activeState, afterOriginMismatchPush)

        // Logout from a non-active breakout window (Server B) MUST NOT sign out Server A's bubbles
        val afterOtherLogout = activeState.withAuthenticatedForServer(
            authenticated = false,
            sourceServerId = "srv-2",
            sourceOriginSerialized = originB.allowedOrigin.serialized,
        )
        assertEquals(activeState, afterOtherLogout)
        assertTrue(afterOtherLogout.isAuthenticated)
        assertFalse(afterOtherLogout.shouldDismissSystemBubbles)

        // Logout from the active server (e.g. from a breakout window on Server A) MUST wipe & sign out bubbles
        val afterActiveLogout = activeState.withAuthenticatedForServer(
            authenticated = false,
            sourceServerId = "srv-1",
            sourceOriginSerialized = originA.allowedOrigin.serialized,
        )
        assertFalse(afterActiveLogout.isAuthenticated)
        assertTrue(afterActiveLogout.shouldDismissSystemBubbles)
        assertEquals(BubbleSurfaceMode.SIGNED_OUT, afterActiveLogout.effectiveSurfaceMode)
        assertTrue(afterActiveLogout.pendingApprovals.isEmpty())
        assertNull(afterActiveLogout.pinnedChat)
        assertEquals(BubbleDismissReason.LOGGED_OUT, afterActiveLogout.lastDismissReason)
    }
}
