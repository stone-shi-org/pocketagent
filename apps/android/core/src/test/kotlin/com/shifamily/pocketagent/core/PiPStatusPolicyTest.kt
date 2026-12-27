package com.shifamily.pocketagent.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PiPStatusPolicyTest {
    private val guard = OriginGuard.fromUrlString("https://hub.example.com")!!
    private val allowedFrame = BridgeFrameContext(
        sourceOrigin = "https://hub.example.com",
        isMainFrame = true,
        frameUrl = "https://hub.example.com/#/agents",
    )

    @Test
    fun decodesStrictPiPBridgeMessagesAndRejectsFreeTextOrSecrets() {
        assertEquals(
            BridgeDecodeResult.Success(BridgeMessage.SetPiPMonitor(true)),
            BridgeMessageDecoder.decode("""{"type":"setPiPMonitor","active":true}""", allowedFrame, guard),
        )
        assertEquals(
            BridgeDecodeResult.Failure(BridgeMessageError.DisallowedField("autoApprove")),
            BridgeMessageDecoder.decode(
                """{"type":"setPiPMonitor","active":true,"autoApprove":true}""",
                allowedFrame,
                guard,
            ),
        )

        val validSync = BridgeMessageDecoder.decode(
            """{"type":"syncPiPStatus","activeKind":"agent","agentKind":"pocket","phase":"waiting_approval","pendingApprovals":2,"runningAgents":3,"ciPhase":"failed","startedAtEpochSec":1700000000}""",
            allowedFrame,
            guard,
        )
        assertEquals(
            BridgeDecodeResult.Success(
                BridgeMessage.SyncPiPStatus(
                    PiPStatusSyncPayload(
                        activeKind = PiPStatusSourceKind.AGENT,
                        agentKind = NativeApprovalAgentKind.POCKET,
                        phase = PiPStatusPhase.WAITING_APPROVAL,
                        pendingApprovals = 2,
                        runningAgents = 3,
                        ciPhase = PiPStatusPhase.FAILED,
                        startedAtEpochSec = 1_700_000_000L,
                    ),
                ),
            ),
            validSync,
        )

        // Reject any prompt, command, title, transcript, or secret field
        for (forbiddenKey in listOf("prompt", "command", "title", "transcript", "secret", "diff")) {
            assertEquals(
                BridgeDecodeResult.Failure(BridgeMessageError.DisallowedField(forbiddenKey)),
                BridgeMessageDecoder.decode(
                    """{"type":"syncPiPStatus","activeKind":"agent","phase":"running","pendingApprovals":0,"runningAgents":1,"$forbiddenKey":"rm -rf /"}""",
                    allowedFrame,
                    guard,
                ),
            )
        }

        // Reject out-of-range counts and invalid ciPhase
        assertEquals(
            BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("runningAgents")),
            BridgeMessageDecoder.decode(
                """{"type":"syncPiPStatus","activeKind":"agent","phase":"running","pendingApprovals":0,"runningAgents":1000}""",
                allowedFrame,
                guard,
            ),
        )
        assertEquals(
            BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("ciPhase")),
            BridgeMessageDecoder.decode(
                """{"type":"syncPiPStatus","activeKind":"ci","phase":"running","pendingApprovals":0,"runningAgents":0,"ciPhase":"waiting_approval"}""",
                allowedFrame,
                guard,
            ),
        )
    }

    @Test
    fun enforcesEnterExitIdleLogoutAndAppLockRedactionStateMachine() {
        var sm = PiPStatusStateMachine(
            isSupported = true,
            isAuthenticated = true,
            isLocked = false,
            isAppLockEnabled = false,
        )
        // Idle: cannot enter PiP, redacted idle placeholder, zero RemoteActions
        assertFalse(sm.canEnterPiP)
        assertFalse(sm.canAutoEnterOnUserLeave)
        assertEquals(PiPStatusRenderMode.REDACTED_IDLE, sm.renderMode)
        assertTrue(sm.remoteActions().isEmpty())

        // Active run: can enter and auto-enter PiP on user leave
        sm = sm.applyStatus(
            PiPStatusSyncPayload(
                activeKind = PiPStatusSourceKind.AGENT,
                agentKind = NativeApprovalAgentKind.CODING,
                phase = PiPStatusPhase.RUNNING,
                pendingApprovals = 0,
                runningAgents = 2,
                startedAtEpochSec = 1_000L,
            ),
        )
        assertTrue(sm.canEnterPiP)
        assertTrue(sm.canAutoEnterOnUserLeave)
        assertEquals(PiPStatusRenderMode.ACTIVE, sm.renderMode)
        val runningSnap = sm.displaySnapshot(nowEpochSec = 1_085L)
        assertEquals("Coding Agent · Running 1m 25s", runningSnap.headline)
        assertEquals("2 agents running", runningSnap.subtitle)
        assertEquals(2, runningSnap.runningAgents)
        assertEquals(0, runningSnap.pendingApprovals)
        assertFalse(runningSnap.isRedacted)

        // Enter PiP
        sm = sm.withInPictureInPictureMode(true)
        assertTrue(sm.isActivelyPresentingCounts)
        assertFalse(sm.shouldExitPiP)

        // Pending approval takes display priority immediately
        sm = sm.applyNavCounts(runningAgents = 2, pendingApprovals = 1, isHub = true, nowEpochSec = 1_090L)
        val approvalSnap = sm.displaySnapshot(nowEpochSec = 1_095L)
        assertEquals("Approval Needed", approvalSnap.headline)
        assertEquals("1 approval waiting", approvalSnap.subtitle)
        assertEquals(PiPStatusTone.APPROVAL, approvalSnap.tone)
        assertEquals(1, approvalSnap.pendingApprovals)
        assertEquals(2, approvalSnap.runningAgents)

        // App Lock engages while in PiP -> immediate redaction to neutral placeholder + shouldExitPiP + zero RemoteActions
        val lockedState = sm.withLocked(true)
        assertTrue(lockedState.shouldExitPiP)
        assertFalse(lockedState.canEnterPiP)
        assertFalse(lockedState.canAutoEnterOnUserLeave)
        assertEquals(PiPStatusRenderMode.REDACTED_LOCKED, lockedState.renderMode)
        assertTrue(lockedState.remoteActions().isEmpty())
        val lockedSnap = lockedState.displaySnapshot(nowEpochSec = 1_100L)
        assertTrue(lockedSnap.isRedacted)
        assertEquals("PocketAgent", lockedSnap.headline)
        assertEquals("Locked", lockedSnap.subtitle)
        assertEquals(0, lockedSnap.runningAgents)
        assertEquals(0, lockedSnap.pendingApprovals)
        assertEquals(0, lockedSnap.badgeCount)

        // Idle while in PiP -> immediate redaction + shouldExitPiP
        val idleState = sm.applyStatus(PiPStatusSyncPayload.IDLE)
        assertTrue(idleState.shouldExitPiP)
        assertEquals(PiPStatusRenderMode.REDACTED_IDLE, idleState.renderMode)
        assertTrue(idleState.displaySnapshot(nowEpochSec = 1_100L).isRedacted)
        assertTrue(idleState.remoteActions().isEmpty())

        // Logout while in PiP -> immediate clear + shouldExitPiP
        val loggedOutState = sm.withAuthenticated(false)
        assertTrue(loggedOutState.shouldExitPiP)
        assertEquals(PiPStatusRenderMode.REDACTED_LOGGED_OUT, loggedOutState.renderMode)
        assertEquals(0, loggedOutState.status.runningAgents)
        assertEquals(0, loggedOutState.status.pendingApprovals)
        assertTrue(loggedOutState.remoteActions().isEmpty())

        // Server switch / delete -> immediate clear + shouldExitPiP
        val switchedState = sm.resetOnServerSwitchOrDelete()
        assertTrue(switchedState.shouldExitPiP)
        assertFalse(switchedState.isAuthenticated)
        assertEquals(PiPStatusSyncPayload.IDLE, switchedState.status)
    }

    @Test
    fun disablesAutoEnterPiPWhenAppLockIsEnabledToPreserveFlagSecureAndRecentsRedaction() {
        val sm = PiPStatusStateMachine(
            status = PiPStatusSyncPayload(
                activeKind = PiPStatusSourceKind.AGENT,
                phase = PiPStatusPhase.RUNNING,
                runningAgents = 1,
            ),
            isSupported = true,
            isAuthenticated = true,
            isLocked = false,
            isAppLockEnabled = true,
        )
        // Explicit PiP while unlocked is still permitted, but auto-enter on leaving the Activity
        // is disabled so App Lock's FLAG_SECURE / Recents redaction / background locking always fires.
        assertTrue(sm.canEnterPiP)
        assertFalse(sm.canAutoEnterOnUserLeave)
    }

    @Test
    fun disablesAutoEnterPiPDuringExternalActivityLeaseWhenLockedWhenAppLockEnabledOrWhenIdle() {
        var sm = PiPStatusStateMachine(
            status = PiPStatusSyncPayload(
                activeKind = PiPStatusSourceKind.AGENT,
                phase = PiPStatusPhase.RUNNING,
                runningAgents = 2,
                pendingApprovals = 1,
            ),
            isSupported = true,
            isAuthenticated = true,
            isLocked = false,
            isAppLockEnabled = false,
            hasExternalActivityLease = false,
        )
        assertTrue(sm.canEnterPiP)
        assertTrue(sm.canAutoEnterOnUserLeave)

        // App-initiated external activity (Document Scanner, SAF Save As, File Chooser,
        // Custom Tabs, permission prompt, camera) suppresses auto-enter without wiping counts.
        sm = sm.withExternalActivityLease(true)
        assertTrue(sm.hasExternalActivityLease)
        assertFalse(sm.canAutoEnterOnUserLeave)
        assertEquals(2, sm.status.runningAgents)
        assertEquals(1, sm.status.pendingApprovals)

        // Releasing the lease restores auto-enter while active run continues.
        sm = sm.withExternalActivityLease(false)
        assertFalse(sm.hasExternalActivityLease)
        assertTrue(sm.canAutoEnterOnUserLeave)

        // App Lock enabled disables auto-enter even with no external-activity lease.
        assertFalse(sm.withAppLockEnabled(true).canAutoEnterOnUserLeave)

        // App Locked disables both auto-enter and explicit PiP, clearing RemoteActions.
        val locked = sm.withLocked(true)
        assertFalse(locked.canAutoEnterOnUserLeave)
        assertFalse(locked.canEnterPiP)
        assertTrue(locked.remoteActions().isEmpty())
        assertEquals(PiPStatusRenderMode.REDACTED_LOCKED, locked.renderMode)

        // Idle disables both auto-enter and explicit PiP, clearing RemoteActions.
        val idle = sm.applyStatus(PiPStatusSyncPayload.IDLE)
        assertFalse(idle.canAutoEnterOnUserLeave)
        assertFalse(idle.canEnterPiP)
        assertTrue(idle.remoteActions().isEmpty())
        assertEquals(PiPStatusRenderMode.REDACTED_IDLE, idle.renderMode)
    }

    @Test
    fun remoteActionsContainOnlyOpenAgentsAndToggleVoiceNeverAllowOrDeny() {
        assertEquals(
            setOf(PiPRemoteActionKind.OPEN_AGENTS, PiPRemoteActionKind.TOGGLE_VOICE),
            PiPRemoteActionKind.entries.toSet(),
        )

        var sm = PiPStatusStateMachine(
            status = PiPStatusSyncPayload(
                activeKind = PiPStatusSourceKind.AGENT,
                phase = PiPStatusPhase.WAITING_APPROVAL,
                pendingApprovals = 3,
                runningAgents = 1,
            ),
            isSupported = true,
            isAuthenticated = true,
            isLocked = false,
            isHub = true,
        )

        val actions = sm.remoteActions()
        assertEquals(2, actions.size)
        assertEquals(PiPRemoteActionKind.OPEN_AGENTS, actions[0].kind)
        assertEquals("Open Agents", actions[0].label)
        assertEquals(PiPRemoteActionKind.TOGGLE_VOICE, actions[1].kind)
        assertEquals("Start Voice", actions[1].label)

        // Open Agents routes to Hub agents dashboard when connected to Hub
        assertEquals(
            PiPRemoteActionEffect.OpenAgentsRoute("#/hub/agents"),
            sm.resolveRemoteAction(PiPRemoteActionKind.OPEN_AGENTS),
        )
        // Toggle Voice opens Voice Mode when no voice session is active
        assertEquals(
            PiPRemoteActionEffect.OpenVoiceMode,
            sm.resolveRemoteAction(PiPRemoteActionKind.TOGGLE_VOICE),
        )

        // Active mutable voice session -> dispatches VOICE_TOGGLE_MUTE
        sm = sm.applyVoiceState(active = true, muted = false, supportsMute = true)
        assertEquals("Mute Voice", sm.remoteActions()[1].label)
        assertEquals("Voice live", sm.displaySnapshot(0L).voiceStatusLabel)
        assertEquals(
            PiPRemoteActionEffect.DispatchChromeAction(
                NativeChromeActionPayload(
                    action = NativeChromeActionKind.VOICE_TOGGLE_MUTE,
                    source = NativeChromeActionSource.VOICE_HUD,
                ),
            ),
            sm.resolveRemoteAction(PiPRemoteActionKind.TOGGLE_VOICE),
        )

        // Active non-mutable PTT session -> dispatches VOICE_STOP
        sm = sm.applyVoiceState(active = true, muted = false, supportsMute = false)
        assertEquals("Stop Voice", sm.remoteActions()[1].label)
        assertEquals(
            PiPRemoteActionEffect.DispatchChromeAction(
                NativeChromeActionPayload(
                    action = NativeChromeActionKind.VOICE_STOP,
                    source = NativeChromeActionSource.VOICE_HUD,
                ),
            ),
            sm.resolveRemoteAction(PiPRemoteActionKind.TOGGLE_VOICE),
        )

        // Locked -> all RemoteActions strictly denied
        val locked = sm.withLocked(true)
        assertEquals(PiPRemoteActionEffect.Deny, locked.resolveRemoteAction(PiPRemoteActionKind.OPEN_AGENTS))
        assertEquals(PiPRemoteActionEffect.Deny, locked.resolveRemoteAction(PiPRemoteActionKind.TOGGLE_VOICE))
    }

    @Test
    fun widgetSummarySnapshotSyncHonorsLockedAndUnauthenticatedFailClosedRedaction() {
        var sm = PiPStatusStateMachine(isSupported = true, isAuthenticated = true)
        sm = sm.applyWidgetSummarySnapshot(
            WidgetSummarySnapshot(
                profileId = "srv-1",
                serverName = "Home",
                serverKind = ServerKind.STANDALONE,
                reachability = WidgetReachability.ONLINE,
                pendingApprovals = 1,
                activeAgents = 2,
                activeCodingAgents = 2,
            ),
            nowEpochSec = 500L,
        )
        assertTrue(sm.canEnterPiP)
        assertEquals(2, sm.status.runningAgents)
        assertEquals(1, sm.status.pendingApprovals)

        val locked = sm.applyWidgetSummarySnapshot(WidgetSummaryMapper.locked(), nowEpochSec = 505L)
        assertTrue(locked.isLocked)
        assertFalse(locked.canEnterPiP)

        val unauth = sm.applyWidgetSummarySnapshot(WidgetSummaryMapper.unauthenticated(), nowEpochSec = 510L)
        assertFalse(unauth.isAuthenticated)
        assertFalse(unauth.canEnterPiP)
    }
}
