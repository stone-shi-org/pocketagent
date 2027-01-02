package com.shifamily.pocketagent.core

import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Unit tests for per-device last-used Hub host persistence (`PA-465`):
 * - codec validation, corrupt JSON resilience & bounded cap
 * - cold-launch restore & explicit host override
 * - App Lock wipe & survival across lock -> unlock cycles
 * - cleanup on logout & server delete (including non-active server delete isolation)
 * - multi-server isolation & standalone server unaffected
 * - stale / disabled / removed host fallback via real [NativeFleetClient]
 */
class LastUsedHostPersistenceTest {

    private val hubA = ServerProfile(
        id = "hub-a-id",
        name = "Hub A",
        urlString = "https://hub-a.example.com",
        kind = ServerKind.HUB,
        createdAtEpochMs = 1_000L,
    )

    private val hubB = ServerProfile(
        id = "hub-b-id",
        name = "Hub B",
        urlString = "https://hub-b.example.com",
        kind = ServerKind.HUB,
        createdAtEpochMs = 2_000L,
    )

    private val standalone = ServerProfile(
        id = "solo-id",
        name = "Standalone",
        urlString = "https://solo.example.com",
        kind = ServerKind.STANDALONE,
        createdAtEpochMs = 3_000L,
    )

    @Test
    fun validatorAndJsonCodecSanitizeValidateAndCapEntries() {
        val store = InMemoryLastUsedHostStore(maxEntries = 3)
        assertNull(store.loadHostId("HUB-A-ID"))

        // Case-insensitive server ID normalization.
        store.saveHostId("agent-02", "HUB-A-ID")
        assertEquals("agent-02", store.loadHostId("hub-a-id"))
        assertEquals("agent-02", store.loadHostId("HUB-A-ID"))

        // Invalid host IDs are rejected.
        store.saveHostId("..", "hub-b-id")
        store.saveHostId("host/evil", "hub-b-id")
        store.saveHostId("host?x=1", "hub-b-id")
        store.saveHostId("host#frag", "hub-b-id")
        store.saveHostId("host\nline", "hub-b-id")
        store.saveHostId("   ", "hub-b-id")
        store.saveHostId("a".repeat(129), "hub-b-id")
        assertNull(store.loadHostId("hub-b-id"))

        // Corrupt JSON decodes cleanly to an empty map.
        assertTrue(LastUsedHostJsonCodec.decode("{not-valid-json").isEmpty())
        assertTrue(LastUsedHostJsonCodec.decode(null).isEmpty())

        // Codec round-trips valid entries and drops invalid ones.
        val encoded = LastUsedHostJsonCodec.encode(
            mapOf(
                "SRV-1" to "agent-02",
                "srv-2" to "../bad",
                "srv-3" to "mbp",
            ),
            maxEntries = 3,
        )
        val decoded = LastUsedHostJsonCodec.decode(encoded, maxEntries = 3)
        assertEquals(mapOf("srv-1" to "agent-02", "srv-3" to "mbp"), decoded)

        // Bounded cap preserves the newly written key.
        val cappedEncoded = LastUsedHostJsonCodec.encode(
            mapOf("s1" to "h1", "s2" to "h2", "s3" to "h3", "s4" to "h4"),
            maxEntries = 3,
            preservingKey = "s4",
        )
        val capped = LastUsedHostJsonCodec.decode(cappedEncoded, maxEntries = 3)
        assertEquals(3, capped.size)
        assertEquals("h4", capped["s4"])

        // Clearing the final entry yields null encoded JSON so callers remove the pref key.
        assertNull(LastUsedHostJsonCodec.encode(emptyMap()))
    }

    @Test
    fun coldLaunchRestoresLastUsedHubHostAndHonorsExplicitOverride() = runTest {
        val persistence = InMemoryLastUsedHostStore()
        val hosts = listOf(
            FleetHostItem(id = "homesrv", label = "Home Server", enabled = true, isDefault = true, online = true),
            FleetHostItem(id = "agent-02", label = "Agent 02", enabled = true, isDefault = false, online = true),
            FleetHostItem(id = "mbp", label = "MacBook Pro", enabled = true, isDefault = false, online = true),
        )

        // Session 1: opens on default homesrv, user switches to agent-02.
        val service1 = HostResolvingFleetService(hosts)
        val store1 = NativeHomeStore(service = service1, lastUsedHostStore = persistence)
        store1.refresh(hubA)
        assertEquals(listOf<String?>(null), service1.requestedHostIds)
        assertEquals("homesrv", store1.currentState.selectedHostId)
        assertEquals("homesrv", persistence.loadHostId(hubA.id))

        store1.selectHost("agent-02", hubA)
        assertEquals("agent-02", store1.currentState.selectedHostId)
        assertEquals("agent-02", persistence.loadHostId(hubA.id))

        // Cold relaunch: fresh NativeHomeStore sharing the same persistence opens directly on agent-02.
        val service2 = HostResolvingFleetService(hosts)
        val store2 = NativeHomeStore(service = service2, lastUsedHostStore = persistence)
        assertNull(store2.currentState.selectedHostId)

        store2.refresh(hubA)
        assertEquals(listOf<String?>("agent-02"), service2.requestedHostIds)
        assertEquals("agent-02", store2.currentState.selectedHostId)

        // Explicit hostIdOverride still overrides remembered host and updates persistence.
        store2.refresh(hubA, hostIdOverride = "mbp")
        assertEquals("mbp", service2.requestedHostIds.last())
        assertEquals("mbp", store2.currentState.selectedHostId)
        assertEquals("mbp", persistence.loadHostId(hubA.id))
    }

    @Test
    fun appLockWipesInMemoryDataWhilePreservingLastUsedHubHostAcrossUnlock() = runTest {
        val persistence = InMemoryLastUsedHostStore()
        val hosts = listOf(
            FleetHostItem(id = "homesrv", label = "Home Server", enabled = true, isDefault = true, online = true),
            FleetHostItem(id = "agent-02", label = "Agent 02", enabled = true, isDefault = false, online = true),
        )
        val service = HostResolvingFleetService(hosts)
        val store = NativeHomeStore(service = service, lastUsedHostStore = persistence)

        store.selectHost("agent-02", hubA)
        assertEquals("agent-02", store.currentState.selectedHostId)
        assertFalse(store.currentState.hosts.isEmpty())
        assertFalse(store.currentState.sessions.isEmpty())
        assertFalse(store.currentState.pendingApprovals.isEmpty())
        assertFalse(store.currentState.plannerChats.isEmpty())
        store.updateSearchQuery("secret")

        // Lock App Lock: live fleet data is wiped immediately, opaque hostId preference preserved.
        store.setLocked(true)
        assertTrue(store.currentState.isLocked)
        assertNull(store.currentState.selectedHostId)
        assertTrue(store.currentState.hosts.isEmpty())
        assertTrue(store.currentState.sessions.isEmpty())
        assertTrue(store.currentState.pendingApprovals.isEmpty())
        assertTrue(store.currentState.plannerChats.isEmpty())
        assertEquals("", store.currentState.searchQuery)
        assertEquals("agent-02", persistence.loadHostId(hubA.id))

        // While locked, refresh and selectHost are refused with zero network calls.
        val countBeforeLocked = service.requestedHostIds.size
        store.refresh(hubA)
        store.selectHost("homesrv", hubA)
        assertEquals(countBeforeLocked, service.requestedHostIds.size)
        assertEquals("agent-02", persistence.loadHostId(hubA.id))

        // Unlock & refresh -> restores agent-02 directly instead of resetting to homesrv.
        store.setLocked(false)
        store.refresh(hubA)
        assertEquals("agent-02", service.requestedHostIds.last())
        assertEquals("agent-02", store.currentState.selectedHostId)
        assertEquals("agent-02", store.currentState.sessions.first().hostId)
    }

    @Test
    fun logoutAndServerDeleteClearPersistedHostWhileIsolatingOtherServers() = runTest {
        val persistence = InMemoryLastUsedHostStore()
        val service = PerProfileFleetService(
            hostsByProfileId = mapOf(
                hubA.id to listOf(
                    FleetHostItem(id = "homesrv", label = "Home", enabled = true, isDefault = true, online = true),
                    FleetHostItem(id = "agent-02", label = "Agent 02", enabled = true, isDefault = false, online = true),
                ),
                hubB.id to listOf(
                    FleetHostItem(id = "b-default", label = "B Default", enabled = true, isDefault = true, online = true),
                    FleetHostItem(id = "mbp", label = "MBP", enabled = true, isDefault = false, online = true),
                ),
            ),
        )
        val store = NativeHomeStore(service = service, lastUsedHostStore = persistence)

        // Seed remembered hosts for both Hub A and Hub B.
        store.selectHost("mbp", hubB)
        store.handleServerSwitched()
        store.selectHost("agent-02", hubA)
        assertEquals("agent-02", persistence.loadHostId(hubA.id))
        assertEquals("mbp", persistence.loadHostId(hubB.id))

        // 1. Logout on Hub A clears ONLY Hub A; Hub B remains intact.
        store.setAuthenticated(false)
        assertTrue(store.currentState.requiresWebLogin)
        assertNull(store.currentState.selectedHostId)
        assertNull(persistence.loadHostId(hubA.id))
        assertEquals("mbp", persistence.loadHostId(hubB.id))

        // Re-login on Hub A starts fresh on Hub A default.
        store.setAuthenticated(true)
        store.refresh(hubA)
        assertNull(service.requestedHostIds(hubA.id).last())
        assertEquals("homesrv", store.currentState.selectedHostId)

        // 2. Server delete on active Hub A clears ONLY Hub A; Hub B remains intact.
        store.selectHost("agent-02", hubA)
        assertEquals("agent-02", persistence.loadHostId(hubA.id))
        store.handleServerDeleted()
        assertNull(store.currentState.selectedHostId)
        assertNull(persistence.loadHostId(hubA.id))
        assertEquals("mbp", persistence.loadHostId(hubB.id))

        // 3. Deleting an INACTIVE server via explicit serverId preserves active Hub A.
        store.selectHost("agent-02", hubA)
        store.handleServerDeleted(serverId = hubB.id)
        assertNull(persistence.loadHostId(hubB.id))
        assertEquals("agent-02", persistence.loadHostId(hubA.id))

        // 4. Explicit logout with serverId clears even on a fresh store before any refresh.
        val freshStore = NativeHomeStore(service = service, lastUsedHostStore = persistence)
        freshStore.setAuthenticated(false, serverId = hubA.id)
        assertNull(persistence.loadHostId(hubA.id))
    }

    @Test
    fun multiServerIsolationAndStandaloneUnaffected() = runTest {
        val persistence = InMemoryLastUsedHostStore()
        val service = PerProfileFleetService(
            hostsByProfileId = mapOf(
                hubA.id to listOf(
                    FleetHostItem(id = "a-default", label = "A Default", enabled = true, isDefault = true, online = true),
                    FleetHostItem(id = "a-worker", label = "A Worker", enabled = true, isDefault = false, online = true),
                ),
                hubB.id to listOf(
                    FleetHostItem(id = "b-default", label = "B Default", enabled = true, isDefault = true, online = true),
                    FleetHostItem(id = "b-gpu", label = "B GPU", enabled = true, isDefault = false, online = true),
                ),
                standalone.id to emptyList(),
            ),
        )
        val store = NativeHomeStore(service = service, lastUsedHostStore = persistence)

        store.selectHost("a-worker", hubA)
        assertEquals("a-worker", store.currentState.selectedHostId)

        // Switching to Hub B never leaks Hub A's host.
        store.handleServerSwitched()
        store.refresh(hubB)
        assertEquals(listOf<String?>(null), service.requestedHostIds(hubB.id))
        assertEquals("b-default", store.currentState.selectedHostId)

        store.selectHost("b-gpu", hubB)
        assertEquals("b-gpu", store.currentState.selectedHostId)

        // Switching directly back to Hub A even without handleServerSwitched() restores a-worker, never b-gpu.
        store.refresh(hubA)
        assertEquals("a-worker", service.requestedHostIds(hubA.id).last())
        assertEquals("a-worker", store.currentState.selectedHostId)

        // Standalone server remains unaffected.
        store.handleServerSwitched()
        store.refresh(standalone)
        assertEquals(listOf<String?>(null), service.requestedHostIds(standalone.id))
        assertNull(store.currentState.selectedHostId)
        assertNull(persistence.loadHostId(standalone.id))

        store.selectHost("a-worker", standalone)
        assertNull(store.currentState.selectedHostId)
        assertNull(persistence.loadHostId(standalone.id))
    }

    @Test
    fun staleOrDisabledHostFallsBackViaRealNativeFleetClientAndUpdatesPersistence() = runTest {
        val persistence = InMemoryLastUsedHostStore()

        // Scenario A: remembered host `agent-02` is disabled -> falls back to default online `homesrv`
        // and updates persistence to `homesrv`.
        persistence.saveHostId("agent-02", hubA.id)
        val transportA = RecordingHubTransport(
            hostsJson = """
            {
              "hosts": [
                { "id": "homesrv", "label": "Home Server", "enabled": true, "isDefault": true, "status": { "online": true } },
                { "id": "agent-02", "label": "Agent 02", "enabled": false, "isDefault": false, "status": { "online": false } }
              ]
            }
            """.trimIndent(),
        )
        val clientA = NativeFleetClient(
            transport = transportA,
            cookieHeaderProvider = { "pocketagent_sid=valid" },
        )
        val storeA = NativeHomeStore(service = clientA, lastUsedHostStore = persistence)

        storeA.refresh(hubA)
        assertNull(storeA.currentState.errorMessage)
        assertEquals("homesrv", storeA.currentState.selectedHostId)
        assertEquals("homesrv", persistence.loadHostId(hubA.id))
        assertTrue(transportA.paths.contains("/h/homesrv/api/sessions"))
        assertFalse(transportA.paths.contains("/h/agent-02/api/sessions"))

        // Scenario B: remembered host `retired-box` was removed and default `homesrv` is offline ->
        // falls back to first online host `mbp` and updates persistence to `mbp`.
        persistence.saveHostId("retired-box", hubA.id)
        val transportB = RecordingHubTransport(
            hostsJson = """
            {
              "hosts": [
                { "id": "homesrv", "label": "Home Server", "enabled": true, "isDefault": true, "status": { "online": false } },
                { "id": "mbp", "label": "MacBook Pro", "enabled": true, "isDefault": false, "status": { "online": true } }
              ]
            }
            """.trimIndent(),
        )
        val clientB = NativeFleetClient(
            transport = transportB,
            cookieHeaderProvider = { "pocketagent_sid=valid" },
        )
        val storeB = NativeHomeStore(service = clientB, lastUsedHostStore = persistence)

        storeB.refresh(hubA)
        assertNull(storeB.currentState.errorMessage)
        assertEquals("mbp", storeB.currentState.selectedHostId)
        assertEquals("mbp", persistence.loadHostId(hubA.id))
        assertTrue(transportB.paths.contains("/h/mbp/api/sessions"))
    }

    // ---- Test Doubles ----

    private class HostResolvingFleetService(
        private val hosts: List<FleetHostItem>,
    ) : NativeFleetService {
        val requestedHostIds = mutableListOf<String?>()

        override suspend fun fetchHomeSnapshot(profile: ServerProfile, selectedHostId: String?): NativeFleetSnapshot {
            requestedHostIds.add(selectedHostId)
            if (profile.kind == ServerKind.STANDALONE) {
                return NativeFleetSnapshot(hosts = emptyList(), selectedHostId = null)
            }
            val enabled = hosts.filter { it.enabled }
            val resolved = enabled.firstOrNull { selectedHostId != null && it.id == selectedHostId }
                ?: enabled.firstOrNull { it.isDefault && it.online }
                ?: enabled.firstOrNull { it.online }
                ?: enabled.firstOrNull()
            val hid = resolved?.id
            return NativeFleetSnapshot(
                hosts = hosts,
                selectedHostId = hid,
                pendingApprovals = if (hid != null) {
                    listOf(
                        FleetPendingApprovalItem(
                            approvalId = "ap-$hid",
                            sessionId = "sess-$hid",
                            hostId = hid,
                            hostLabel = resolved.label,
                            agentKind = NativeApprovalAgentKind.CODING,
                            title = "Approve on $hid",
                            subtitle = "Claude",
                            route = "#/h/$hid/s/sess-$hid",
                            isPreviewLoaded = true,
                        ),
                    )
                } else {
                    emptyList()
                },
                sessions = if (hid != null) {
                    listOf(
                        FleetSessionItem(
                            sessionId = "sess-$hid",
                            hostId = hid,
                            hostLabel = resolved.label,
                            title = "Session on $hid",
                            agent = "claude",
                            agentDisplayName = "Claude",
                            cwd = "/repo",
                            workspaceLabel = "repo",
                            transport = FleetSessionTransport.STRUCTURED,
                            status = "running",
                            isLive = true,
                            isBusy = false,
                        ),
                    )
                } else {
                    emptyList()
                },
                plannerChats = if (hid != null) {
                    listOf(
                        FleetPlannerChatItem(
                            chatId = "chat-$hid",
                            hostId = hid,
                            hostLabel = resolved.label,
                            workspaceName = "Main",
                            title = "Chat on $hid",
                        ),
                    )
                } else {
                    emptyList()
                },
            )
        }

        override suspend fun setPinned(
            profile: ServerProfile,
            hostId: String?,
            kind: NativeFleetPinKind,
            id: String,
            pinned: Boolean,
            sessionId: String?,
            conversationId: String?,
        ): Boolean = pinned

        override suspend fun stopSession(profile: ServerProfile, hostId: String?, sessionId: String) = Unit

        override suspend fun reattachAdoptedSession(
            profile: ServerProfile,
            hostId: String?,
            agent: String,
            cwd: String,
            cols: Int,
            rows: Int,
            adoptTargetId: String,
        ): FleetReattachSessionResult = throw NativeFleetError.NotConfigured

        override suspend fun recreateAndAttachAdoptedSession(
            profile: ServerProfile,
            hostId: String?,
            sessionName: String,
            cwd: String,
        ): FleetReattachSessionResult = throw NativeFleetError.NotConfigured

        override suspend fun resolvePendingApproval(
            profile: ServerProfile,
            item: FleetPendingApprovalItem,
            allow: Boolean,
        ): AttentionApprovalActionOutcome = AttentionApprovalActionOutcome.Resolved(
            approvalId = item.approvalId ?: "ap",
            decision = if (allow) AttentionApprovalDecision.ALLOW else AttentionApprovalDecision.DENY,
        )
    }

    private class PerProfileFleetService(
        private val hostsByProfileId: Map<String, List<FleetHostItem>>,
    ) : NativeFleetService {
        private val requestedByProfile = LinkedHashMap<String, MutableList<String?>>()

        fun requestedHostIds(profileId: String): List<String?> =
            requestedByProfile[profileId]?.toList() ?: emptyList()

        override suspend fun fetchHomeSnapshot(profile: ServerProfile, selectedHostId: String?): NativeFleetSnapshot {
            requestedByProfile.getOrPut(profile.id) { mutableListOf() }.add(selectedHostId)
            if (profile.kind == ServerKind.STANDALONE) {
                return NativeFleetSnapshot(hosts = emptyList(), selectedHostId = null)
            }
            val hosts = hostsByProfileId[profile.id].orEmpty()
            val enabled = hosts.filter { it.enabled }
            val resolved = enabled.firstOrNull { selectedHostId != null && it.id == selectedHostId }
                ?: enabled.firstOrNull { it.isDefault && it.online }
                ?: enabled.firstOrNull { it.online }
                ?: enabled.firstOrNull()
            return NativeFleetSnapshot(hosts = hosts, selectedHostId = resolved?.id)
        }

        override suspend fun setPinned(
            profile: ServerProfile,
            hostId: String?,
            kind: NativeFleetPinKind,
            id: String,
            pinned: Boolean,
            sessionId: String?,
            conversationId: String?,
        ): Boolean = pinned

        override suspend fun stopSession(profile: ServerProfile, hostId: String?, sessionId: String) = Unit

        override suspend fun reattachAdoptedSession(
            profile: ServerProfile,
            hostId: String?,
            agent: String,
            cwd: String,
            cols: Int,
            rows: Int,
            adoptTargetId: String,
        ): FleetReattachSessionResult = throw NativeFleetError.NotConfigured

        override suspend fun recreateAndAttachAdoptedSession(
            profile: ServerProfile,
            hostId: String?,
            sessionName: String,
            cwd: String,
        ): FleetReattachSessionResult = throw NativeFleetError.NotConfigured

        override suspend fun resolvePendingApproval(
            profile: ServerProfile,
            item: FleetPendingApprovalItem,
            allow: Boolean,
        ): AttentionApprovalActionOutcome = AttentionApprovalActionOutcome.Resolved(
            approvalId = item.approvalId ?: "ap",
            decision = if (allow) AttentionApprovalDecision.ALLOW else AttentionApprovalDecision.DENY,
        )
    }

    private class RecordingHubTransport(
        private val hostsJson: String,
    ) : HeadlessHttpTransport {
        val paths = mutableListOf<String>()

        override suspend fun execute(request: HttpRequest, originGuard: OriginGuard): HttpResponse {
            val path = java.net.URI(request.url).path
            paths.add(path)
            val body = when {
                path == "/api/hub/hosts" -> hostsJson
                path == "/api/hub/agents/summary" -> """{"hosts":[]}"""
                path.endsWith("/api/projects") -> """{"projects":[]}"""
                path.endsWith("/api/sessions") -> """{"sessions":[]}"""
                path.endsWith("/api/planner/chats") -> """{"chats":[]}"""
                path.endsWith("/api/notes/vaults") -> """{"vaults":[]}"""
                path.endsWith("/api/browsers") -> """{"browsers":[]}"""
                else -> "{}"
            }
            return HttpResponse(
                statusCode = 200,
                body = body.toByteArray(Charsets.UTF_8),
                headers = mapOf("Content-Type" to "application/json"),
            )
        }

        override suspend fun streamSse(
            request: HttpRequest,
            originGuard: OriginGuard,
            maxBytes: Int,
            onLine: (String) -> Boolean,
        ): Int = 200
    }
}
