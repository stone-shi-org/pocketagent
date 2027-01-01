package com.shifamily.pocketagent.core

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.TimeZone

class NativeNotesPKMAndSyncTest {

    private val standaloneProfile = ServerProfile(
        id = "srv-pa458-standalone",
        name = "Home Server",
        urlString = "https://pa.local:8443",
        kind = ServerKind.STANDALONE,
        createdAtEpochMs = 1_700_000_000_000L,
    )

    private val hubProfile = ServerProfile(
        id = "srv-pa458-hub",
        name = "Fleet Hub",
        urlString = "https://hub.local",
        kind = ServerKind.HUB,
        createdAtEpochMs = 1_700_000_000_000L,
    )

    private class MockHttpTransport(
        private val handler: (HttpRequest) -> HttpResponse,
    ) : HttpTransport {
        val requests = mutableListOf<HttpRequest>()
        override suspend fun execute(request: HttpRequest): HttpResponse {
            requests.add(request)
            return handler(request)
        }
    }

    @Test
    fun requestBuildersBuildStandaloneAndHubEndpointsAndRejectProtectedPaths() {
        val cookie = "pocketagent_sid=tok123"

        val blStandalone = NativeNotesPKMRequestBuilder.backlinksRequest(
            baseUrlString = standaloneProfile.urlString,
            hostId = null,
            vaultId = "vault_1",
            notePath = "Projects/Arch.md",
            includeUnlinked = true,
            cookieHeader = cookie,
        )
        assertEquals("GET", blStandalone?.method)
        assertEquals(
            "https://pa.local:8443/api/notes/vaults/vault_1/backlinks?path=Projects%2FArch.md",
            blStandalone?.url,
        )

        val blExcluded = NativeNotesPKMRequestBuilder.backlinksRequest(
            baseUrlString = standaloneProfile.urlString,
            hostId = null,
            vaultId = "vault_1",
            notePath = "Projects/Arch.md",
            includeUnlinked = false,
            limit = 50,
            cookieHeader = cookie,
        )
        assertEquals(
            "https://pa.local:8443/api/notes/vaults/vault_1/backlinks?path=Projects%2FArch.md&includeUnlinked=false&limit=50",
            blExcluded?.url,
        )

        val blHub = NativeNotesPKMRequestBuilder.backlinksRequest(
            baseUrlString = hubProfile.urlString,
            hostId = "mac-mini",
            vaultId = "vault_1",
            notePath = "Projects/Arch.md",
            includeUnlinked = true,
            cookieHeader = cookie,
        )
        assertEquals(
            "https://hub.local/h/mac-mini/api/notes/vaults/vault_1/backlinks?path=Projects%2FArch.md",
            blHub?.url,
        )

        // Forbidden paths rejected
        assertNull(
            NativeNotesPKMRequestBuilder.backlinksRequest(
                baseUrlString = standaloneProfile.urlString,
                hostId = null,
                vaultId = "vault_1",
                notePath = ".obsidian/app.json",
                cookieHeader = cookie,
            ),
        )
        assertNull(
            NativeNotesPKMRequestBuilder.localLinksRequest(
                baseUrlString = standaloneProfile.urlString,
                hostId = null,
                vaultId = "vault_1",
                notePath = "../etc/passwd",
                cookieHeader = cookie,
            ),
        )

        val linksHub = NativeNotesPKMRequestBuilder.localLinksRequest(
            baseUrlString = hubProfile.urlString,
            hostId = "mac-mini",
            vaultId = "vault_1",
            notePath = "Index.md",
            cookieHeader = cookie,
        )
        assertEquals(
            "https://hub.local/h/mac-mini/api/notes/vaults/vault_1/links?path=Index.md",
            linksHub?.url,
        )

        val tagsAll = NativeNotesPKMRequestBuilder.tagsRequest(
            baseUrlString = standaloneProfile.urlString,
            hostId = null,
            vaultId = "vault_1",
            filterTag = null,
            cookieHeader = cookie,
        )
        assertEquals("https://pa.local:8443/api/notes/vaults/vault_1/tags", tagsAll?.url)

        val tagsFiltered = NativeNotesPKMRequestBuilder.tagsRequest(
            baseUrlString = hubProfile.urlString,
            hostId = "h1",
            vaultId = "vault_1",
            filterTag = "#Area/SubTopic",
            cookieHeader = cookie,
        )
        assertEquals("https://hub.local/h/h1/api/notes/vaults/vault_1/tags?tag=area%2Fsubtopic", tagsFiltered?.url)

        val indexReq = NativeNotesPKMRequestBuilder.indexNotesRequest(
            baseUrlString = hubProfile.urlString,
            hostId = "h1",
            vaultId = "vault_1",
            cookieHeader = cookie,
        )
        assertEquals("https://hub.local/h/h1/api/notes/vaults/vault_1/index/notes", indexReq?.url)

        val dailyReq = NativeNotesPKMRequestBuilder.openPeriodicNoteRequest(
            baseUrlString = hubProfile.urlString,
            hostId = "h1",
            vaultId = "vault_1",
            kind = NativePeriodicNoteKind.DAILY,
            date = "2026-12-31",
            createIfMissing = true,
            timeZone = "America/Los_Angeles",
            timezoneOffsetMinutes = -480,
            cookieHeader = cookie,
        )
        assertEquals("POST", dailyReq?.method)
        assertEquals("https://hub.local/h/h1/api/notes/vaults/vault_1/calendar/periodic-note", dailyReq?.url)
        val dailyBody = dailyReq?.body?.decodeToString().orEmpty()
        assertTrue(dailyBody.contains("\"kind\":\"daily\""))
        assertTrue(dailyBody.contains("\"date\":\"2026-12-31\""))
        assertTrue(dailyBody.contains("\"createIfMissing\":true"))
        assertTrue(dailyBody.contains("\"timezoneOffsetMinutes\":-480"))

        // Invalid date rejected
        assertNull(
            NativeNotesPKMRequestBuilder.openPeriodicNoteRequest(
                baseUrlString = standaloneProfile.urlString,
                hostId = null,
                vaultId = "vault_1",
                date = "not-a-date",
                cookieHeader = cookie,
            ),
        )

        val syncStatus = NativeNotesPKMRequestBuilder.syncStatusRequest(hubProfile.urlString, "h1", "vault_1", cookie)
        assertEquals("https://hub.local/h/h1/api/notes/vaults/vault_1/sync", syncStatus?.url)
        assertEquals("GET", syncStatus?.method)

        val syncNow = NativeNotesPKMRequestBuilder.triggerSyncRequest(hubProfile.urlString, "h1", "vault_1", cookie)
        assertEquals("https://hub.local/h/h1/api/notes/vaults/vault_1/sync", syncNow?.url)
        assertEquals("POST", syncNow?.method)

        val pauseReq = NativeNotesPKMRequestBuilder.updateSyncPausedRequest(hubProfile.urlString, "h1", "vault_1", true, cookie)
        assertEquals("https://hub.local/h/h1/api/notes/vaults/vault_1", pauseReq?.url)
        assertEquals("PATCH", pauseReq?.method)
        assertTrue(pauseReq?.body?.decodeToString().orEmpty().contains("\"syncPaused\":true"))

        val conflictsReq = NativeNotesPKMRequestBuilder.syncConflictsRequest(hubProfile.urlString, "h1", "vault_1", cookie)
        assertEquals("https://hub.local/h/h1/api/notes/vaults/vault_1/sync/conflicts", conflictsReq?.url)
    }

    @Test
    fun nestedTagTreeBuilderConstructsHierarchySortsAndFilters() {
        val rawTags = listOf(
            NativeVaultTagItem(tag = "area/backend/grpc", count = 3, directCount = 3),
            NativeVaultTagItem(tag = "area/ios", count = 5, directCount = 5),
            NativeVaultTagItem(tag = "work", count = 12, directCount = 12),
            NativeVaultTagItem(tag = "area", count = 10, directCount = 2),
        )

        val byCount = NativeTagTreeBuilder.buildTree(rawTags, NativeTagSortMode.COUNT)
        assertEquals(listOf("work", "area"), byCount.map { it.fullTag })

        val area = byCount[1]
        assertEquals(2, area.directCount)
        assertEquals(10, area.count)
        assertEquals(listOf("area/ios", "area/backend"), area.children.map { it.fullTag })

        // Intermediate "area/backend" was synthesized automatically from "area/backend/grpc"
        val backend = area.children[1]
        assertEquals(0, backend.directCount)
        assertEquals(0, backend.count)
        assertEquals(listOf("area/backend/grpc"), backend.children.map { it.fullTag })
        assertEquals(3, backend.children[0].count)

        val byAlpha = NativeTagTreeBuilder.buildTree(rawTags, NativeTagSortMode.NAME)
        assertEquals(listOf("area", "work"), byAlpha.map { it.fullTag })
        assertEquals(listOf("area/backend", "area/ios"), byAlpha[0].children.map { it.fullTag })

        val filtered = NativeTagTreeBuilder.filterTree(byCount, "#grpc")
        assertEquals(1, filtered.size)
        assertEquals("area", filtered[0].fullTag)
        assertEquals(listOf("area/backend"), filtered[0].children.map { it.fullTag })
        assertEquals(listOf("area/backend/grpc"), filtered[0].children[0].children.map { it.fullTag })
    }

    @Test
    fun fuzzyQuickSwitcherRankingMatchesWebBehaviorAndRecentsFirst() {
        val notes = listOf(
            NativeVaultIndexNote(
                path = "Engineering/Architecture Review.md",
                title = "Architecture Review",
                aliases = listOf("Arch Spec", "System Design"),
                tags = listOf("area/arch"),
                isMarkdown = true,
                mtimeMs = 100.0,
            ),
            NativeVaultIndexNote(
                path = "Daily/2026-12-31.md",
                title = "2026-12-31",
                aliases = emptyList(),
                tags = listOf("daily"),
                isMarkdown = true,
                mtimeMs = 500.0,
            ),
            NativeVaultIndexNote(
                path = "Ops/docker-review.md",
                title = "docker-review",
                aliases = listOf("Containers"),
                tags = listOf("ops"),
                isMarkdown = true,
                mtimeMs = 300.0,
            ),
            NativeVaultIndexNote(
                path = "Assets/diagram.png",
                title = "diagram.png",
                aliases = emptyList(),
                tags = emptyList(),
                isMarkdown = false,
                mtimeMs = 900.0,
            ),
        )

        // Empty query puts recent notes first, then Markdown notes by mtimeMs desc
        val emptyRanked = NativeNotesFuzzyMatcher.rankNotes(
            notes = notes,
            queryRaw = "",
            recentPaths = listOf("Engineering/Architecture Review.md", "Ops/docker-review.md"),
        )
        assertEquals("Engineering/Architecture Review.md", emptyRanked[0].note.path)
        assertEquals("Ops/docker-review.md", emptyRanked[1].note.path)
        assertEquals("Daily/2026-12-31.md", emptyRanked[2].note.path)
        assertEquals("Assets/diagram.png", emptyRanked[3].note.path)

        // Prefix match
        val prefix = NativeNotesFuzzyMatcher.fuzzyMatchString("ar", "Architecture Review")
        assertNotNull(prefix)
        assertEquals(listOf(0, 1), prefix!!.indices)

        // Non-contiguous word-boundary lookahead
        val boundary = NativeNotesFuzzyMatcher.fuzzyMatchString("dr", "docker-review")
        assertNotNull(boundary)
        assertEquals(listOf(0, 7), boundary!!.indices)

        // CamelCase boundary match
        val camel = NativeNotesFuzzyMatcher.fuzzyMatchString("nr", "NativeReader")
        assertNotNull(camel)
        assertEquals(listOf(0, 6), camel!!.indices)

        // Alias match
        val aliasHits = NativeNotesFuzzyMatcher.rankNotes(notes, "System Design")
        assertEquals("Engineering/Architecture Review.md", aliasHits.firstOrNull()?.note?.path)
        assertEquals(NativeQuickSwitcherMatchedField.ALIAS, aliasHits.firstOrNull()?.matchedField)
        assertEquals("System Design", aliasHits.firstOrNull()?.matchedAlias)

        // Multi-token across path + title
        val multi = NativeNotesFuzzyMatcher.rankNotes(notes, "eng review")
        assertEquals("Engineering/Architecture Review.md", multi.firstOrNull()?.note?.path)
    }

    @Test
    fun dailyNoteRoutingPolicyRespectsFastPathAppLockAndHubScope() {
        val vaults = listOf(
            FleetVaultItem(vaultId = "v1", name = "Personal", hostId = "mac-1", hostLabel = "Mac"),
            FleetVaultItem(vaultId = "v2", name = "Work", hostId = "linux-1", hostLabel = "Linux"),
        )

        // Disabled Fast-Path -> fallback to WebView (null)
        assertNull(
            NativeDailyNoteRoutingPolicy.resolveNativeTarget(
                isFastPathEnabled = false,
                isLocked = false,
                availableVaults = vaults,
            ),
        )

        // App Lock active -> blocked (null)
        assertNull(
            NativeDailyNoteRoutingPolicy.resolveNativeTarget(
                isFastPathEnabled = true,
                isLocked = true,
                availableVaults = vaults,
            ),
        )

        // Explicit host + vault resolved natively
        val resolved = NativeDailyNoteRoutingPolicy.resolveNativeTarget(
            isFastPathEnabled = true,
            isLocked = false,
            requestedVaultId = "v2",
            requestedHostId = "linux-1",
            availableVaults = vaults,
            isHub = true,
        )
        assertEquals(NativeDailyNoteRouteTarget("v2", "linux-1", "Work"), resolved)

        // Active vault takes precedence when no explicit vault requested
        val active = NativeNoteVault(vaultId = "v1", name = "Personal", hostId = "mac-1")
        val fromActive = NativeDailyNoteRoutingPolicy.resolveNativeTarget(
            isFastPathEnabled = true,
            isLocked = false,
            activeVault = active,
            availableVaults = vaults,
            isHub = true,
        )
        assertEquals(NativeDailyNoteRouteTarget("v1", "mac-1", "Personal"), fromActive)

        // Route parser handles standalone & Hub ?date=today
        assertEquals("v1" to null, NativeDailyNoteRoutingPolicy.parseDailyNoteHashRoute("#/notes/v1?date=today"))
        assertEquals("v2" to "linux-1", NativeDailyNoteRoutingPolicy.parseDailyNoteHashRoute("#/h/linux-1/notes/v2?date=today"))
        assertNull(NativeDailyNoteRoutingPolicy.parseDailyNoteHashRoute("#/notes/v1?path=foo.md"))
        assertNull(NativeDailyNoteRoutingPolicy.parseDailyNoteHashRoute("#/notes/../bad?date=today"))
    }

    @Test
    fun markdownParserComputesLineRangesForBacklinkScrollToMatch() {
        val md = """
            ---
            title: Architecture
            tags: [area/arch]
            ---
            # Overview

            First paragraph line
            second line referencing [[Target]].

            - [ ] Task at line 10
        """.trimIndent()
        val parsed = NativeNoteMarkdownParser.parse(md)
        assertEquals(parsed.blocks.size, parsed.blockLineRanges.size)
        assertEquals(0, parsed.blockIndexForLine(5)) // # Overview
        assertEquals(1, parsed.blockIndexForLine(7)) // paragraph line 1
        assertEquals(1, parsed.blockIndexForLine(8)) // paragraph line 2
        assertEquals(2, parsed.blockIndexForLine(10)) // checklist item
    }

    @Test
    fun gitSyncFormatterAndSSEDecodingHandleAllStateTransitions() {
        val conflictStatus = NativeVaultSyncStatus(
            state = NativeVaultSyncState.CONFLICT,
            hasRemote = true,
            upstreamRef = "origin/main",
            ahead = 1,
            behind = 2,
            conflict = NativeVaultSyncConflictSummary(
                detectedAt = 1_700_000_000_000L,
                branch = "main",
                upstream = "origin/main",
                localHeadSha = "aaaa1111",
                remoteSha = "bbbb2222",
                files = listOf(
                    NativeVaultSyncConflictFileSummary(
                        path = "Daily/2026-12-31.md",
                        localStatus = NativeVaultSyncConflictFileStatus.MODIFIED,
                        remoteStatus = NativeVaultSyncConflictFileStatus.MODIFIED,
                    ),
                ),
            ),
        )
        val conflictBadge = NativeVaultSyncFormatter.describeBadge(conflictStatus)
        assertEquals("Conflict (1)", conflictBadge?.label)
        assertEquals(NativeVaultSyncBadgeTone.DANGER, conflictBadge?.tone)
        assertEquals("↑1 ↓2", conflictBadge?.aheadBehind)

        val noRemoteStatus = conflictStatus.copy(state = NativeVaultSyncState.NO_REMOTE, hasRemote = false, conflict = null)
        assertFalse(NativeVaultSyncFormatter.canTriggerSyncNow(noRemoteStatus, isSyncingLocally = false, isOnline = true, isLocked = false))

        val pausedStatus = conflictStatus.copy(state = NativeVaultSyncState.PAUSED, paused = true, conflict = null)
        val pausedBadge = NativeVaultSyncFormatter.describeBadge(pausedStatus)
        assertEquals("Paused", pausedBadge?.label)
        assertEquals(NativeVaultSyncBadgeTone.WARN, pausedBadge?.tone)

        val cleanStatus = NativeVaultSyncStatus(
            state = NativeVaultSyncState.IDLE,
            hasRemote = true,
            upstreamRef = "origin/main",
            ahead = 0,
            behind = 0,
            lastSyncAt = 1_700_000_000_000L,
        )
        val cleanBadge = NativeVaultSyncFormatter.describeBadge(
            cleanStatus,
            nowMs = 1_700_000_120_000L,
        )
        assertEquals("Synced 2m ago", cleanBadge?.label)
        assertEquals(NativeVaultSyncBadgeTone.OK, cleanBadge?.tone)
        assertTrue(NativeVaultSyncFormatter.canTriggerSyncNow(cleanStatus, isSyncingLocally = false, isOnline = true, isLocked = false))
        assertFalse(NativeVaultSyncFormatter.canTriggerSyncNow(cleanStatus, isSyncingLocally = false, isOnline = true, isLocked = true))

        // SSE sync_status event decodes full NativeVaultSyncStatus
        val ssePayload = """{"type":"sync_status","vaultId":"vault_1","status":{"state":"idle","hasRemote":true,"upstreamRef":"origin/main","ahead":2,"behind":0,"paused":false,"lastSyncAt":1700000000000}}"""
        val parser = NativeVaultSSEParser()
        assertNull(parser.feedLine("data: $ssePayload"))
        val parsed = parser.feedLine("")
        assertTrue(parsed is NativeVaultEvent.SyncStatus)
        val syncEvent = parsed as NativeVaultEvent.SyncStatus
        assertEquals("vault_1", syncEvent.vaultId)
        assertEquals("origin/main", syncEvent.status?.upstreamRef)
        assertEquals(2, syncEvent.status?.ahead)
    }

    @Test
    fun clientAndStoreEndToEndPKMAndSyncFlowsAndStrictMemoryWipe() = runBlocking {
        var syncPausedState = false
        val transport = MockHttpTransport { req ->
            when {
                req.url.endsWith("/tree") -> HttpResponse(
                    200,
                    """
                    {
                      "vault":{"id":"vault_1","name":"Notes","isGitRepo":true,"gitBranch":"main","syncStatus":{"state":"idle","isGitRepo":true,"hasRemote":true,"branch":"main","ahead":1,"behind":0}},
                      "entries":[
                        {"path":"Index.md","isDir":false,"mtimeMs":1000},
                        {"path":"Daily/2026-12-31.md","isDir":false,"mtimeMs":2000}
                      ]
                    }
                    """.trimIndent().encodeToByteArray(),
                )
                req.url.contains("/index/notes") -> HttpResponse(
                    200,
                    """
                    {
                      "notes":[
                        {"path":"Index.md","title":"Index","aliases":["Home"],"tags":["area/core"],"isMarkdown":true,"mtimeMs":1000},
                        {"path":"Daily/2026-12-31.md","title":"2026-12-31","aliases":[],"tags":["daily"],"isMarkdown":true,"mtimeMs":2000}
                      ]
                    }
                    """.trimIndent().encodeToByteArray(),
                )
                req.url.contains("/note?path=") -> HttpResponse(
                    200,
                    """
                    {
                      "path":"Daily/2026-12-31.md",
                      "content":"# 2026-12-31\n\nLinked to [[Index]] #area/core",
                      "version":"sha_daily_1",
                      "size":42,
                      "mtimeMs":2000
                    }
                    """.trimIndent().encodeToByteArray(),
                )
                req.url.contains("/backlinks?") -> HttpResponse(
                    200,
                    """
                    {
                      "targetPath":"Daily/2026-12-31.md",
                      "targetTitle":"2026-12-31",
                      "linkedCount":1,
                      "unlinkedCount":1,
                      "linked":[{"sourcePath":"Index.md","sourceTitle":"Index","matches":[{"line":3,"column":5,"context":"See [[2026-12-31]] notes","matchText":"[[2026-12-31]]","syntax":"wikilink"}]}],
                      "unlinked":[{"sourcePath":"Log.md","sourceTitle":"Log","matches":[{"line":8,"column":1,"context":"Mentioned 2026-12-31 briefly","matchText":"2026-12-31","start":10,"end":20}]}]
                    }
                    """.trimIndent().encodeToByteArray(),
                )
                req.url.contains("/links?") -> HttpResponse(
                    200,
                    """
                    {
                      "path":"Daily/2026-12-31.md",
                      "incoming":[{"path":"Index.md","title":"Index"}],
                      "outgoing":[{"path":"Index.md","title":"Index"}]
                    }
                    """.trimIndent().encodeToByteArray(),
                )
                req.url.contains("/tags") -> HttpResponse(
                    200,
                    """
                    {
                      "tags":[{"tag":"area/core","count":2},{"tag":"daily","count":1}],
                      "filteredTag":"area/core",
                      "matchingPaths":["Index.md","Daily/2026-12-31.md"]
                    }
                    """.trimIndent().encodeToByteArray(),
                )
                req.url.endsWith("/calendar/periodic-note") && req.method == "POST" -> HttpResponse(
                    200,
                    """
                    {"ok":true,"kind":"daily","date":"2026-12-31","path":"Daily/2026-12-31.md","exists":true,"created":true,"createdFromTemplate":true,"version":"sha_daily_1"}
                    """.trimIndent().encodeToByteArray(),
                )
                req.url.endsWith("/sync") && req.method == "POST" -> HttpResponse(
                    200,
                    """
                    {"ok":true,"syncStatus":{"state":"conflict","isGitRepo":true,"hasRemote":true,"branch":"main","ahead":1,"behind":1,"conflict":{"fileCount":1,"files":[{"path":"Index.md","localStatus":"modified","remoteStatus":"modified","isBinary":false}]}}}
                    """.trimIndent().encodeToByteArray(),
                )
                req.url.endsWith("/sync/conflicts") -> HttpResponse(
                    200,
                    """
                    {"vaultId":"vault_1","isGitRepo":true,"inConflict":true,"files":[{"path":"Index.md","localStatus":"modified","remoteStatus":"modified","isBinary":false,"canEdit":true}]}
                    """.trimIndent().encodeToByteArray(),
                )
                req.url.endsWith("/vaults/vault_1") && req.method == "PATCH" -> {
                    syncPausedState = req.body?.decodeToString().orEmpty().contains("true")
                    HttpResponse(
                        200,
                        """
                        {"id":"vault_1","name":"Notes","isGitRepo":true,"gitBranch":"main","syncStatus":{"state":"${if (syncPausedState) "paused" else "idle"}","isGitRepo":true,"hasRemote":true,"branch":"main","paused":$syncPausedState}}
                        """.trimIndent().encodeToByteArray(),
                    )
                }
                else -> HttpResponse(404, """{"error":"Not found"}""".encodeToByteArray())
            }
        }

        val client = NativeNotesClient(
            transport = transport,
            cookieHeaderProvider = { "pocketagent_sid=tok" },
        )
        val store = NativeNotesBrowserStore(service = client)

        // Open vault (through Hub!)
        store.openVault(hubProfile, vaultId = "vault_1", vaultName = "Notes", hostId = "mac-mini", isOnline = true)
        assertEquals("main", store.currentState.activeVault?.gitBranch)
        assertEquals(1, store.currentState.syncStatus?.ahead)
        assertEquals(2, store.currentState.vaultIndexNotes.size)

        // 1-Tap Daily Note
        val daily = store.openTodayDailyNote(
            profile = hubProfile,
            epochMs = 1_798_700_000_000L,
            timeZone = TimeZone.getTimeZone("UTC"),
            isOnline = true,
        )
        assertNotNull(daily)
        assertEquals("Daily/2026-12-31.md", daily?.path)
        assertEquals("Daily/2026-12-31.md", store.currentState.activeDocument?.path)
        assertEquals(listOf("Daily/2026-12-31.md"), store.currentState.recentNotePaths)

        // Backlinks + Local links + openNoteAtLine
        store.loadBacklinksAndLinks(hubProfile, "Daily/2026-12-31.md", isOnline = true)
        assertEquals(1, store.currentState.backlinksSnapshot?.linkedCount)
        assertEquals(1, store.currentState.backlinksSnapshot?.unlinkedCount)
        assertEquals(1, store.currentState.localLinksSnapshot?.outgoingCount)

        store.openNoteAtLine(hubProfile, "Daily/2026-12-31.md", line = 3, isOnline = true)
        assertEquals(3, store.currentState.activeScrollTargetLine)
        assertTrue(store.currentState.scrollTargetNonce > 0L)

        // Inline #tag jump switches sidebar mode to TAGS and populates matching paths
        store.jumpToTagFilter("#area/core", hubProfile, isOnline = true)
        assertEquals(NativeNotesSidebarMode.TAGS, store.currentState.sidebarMode)
        assertEquals("area/core", store.currentState.selectedTagFilter)
        assertEquals(listOf("Index.md", "Daily/2026-12-31.md"), store.currentState.selectedTagMatchingPaths)

        // Git Sync Now -> conflict state automatically loads sync conflicts
        val synced = store.triggerSyncNow(hubProfile, isOnline = true)
        assertEquals(NativeVaultSyncState.CONFLICT, synced?.state)
        assertEquals(1, store.currentState.syncConflicts?.files?.size)

        // Pause / Resume toggle
        val paused = store.toggleSyncPaused(hubProfile, isOnline = true)
        assertEquals(true, paused?.paused)
        assertEquals(NativeVaultSyncState.PAUSED, store.currentState.syncStatus?.state)

        // Pending daily note request flag
        store.requestDailyNoteOnAppear("vault_1", "mac-mini")
        assertTrue(store.consumePendingDailyNote("vault_1", "mac-mini"))
        assertFalse(store.consumePendingDailyNote("vault_1", "mac-mini"))

        // App Lock wipes ALL in-memory PKM & Sync state
        store.requestDailyNoteOnAppear("vault_1", "mac-mini")
        store.setLocked(true)
        val locked = store.currentState
        assertTrue(locked.isLocked)
        assertNull(locked.backlinksSnapshot)
        assertNull(locked.localLinksSnapshot)
        assertNull(locked.activeScrollTargetLine)
        assertTrue(locked.vaultTags.isEmpty())
        assertNull(locked.selectedTagFilter)
        assertTrue(locked.selectedTagMatchingPaths.isEmpty())
        assertTrue(locked.vaultIndexNotes.isEmpty())
        assertTrue(locked.recentNotePaths.isEmpty())
        assertNull(locked.syncStatus)
        assertNull(locked.syncConflicts)
        assertFalse(store.consumePendingDailyNote("vault_1", "mac-mini"))

        // Unlock, repopulate, verify logout, server switch, and server delete wipe everything too
        store.setLocked(false)
        store.openVault(hubProfile, vaultId = "vault_1", vaultName = "Notes", hostId = "mac-mini", isOnline = true)
        store.loadVaultTags(hubProfile, isOnline = true)
        assertFalse(store.currentState.vaultTags.isEmpty())

        store.setAuthenticated(false)
        assertTrue(store.currentState.vaultTags.isEmpty())
        assertNull(store.currentState.syncStatus)

        store.setAuthenticated(true)
        store.openVault(hubProfile, vaultId = "vault_1", vaultName = "Notes", hostId = "mac-mini", isOnline = true)
        assertNotNull(store.currentState.syncStatus)
        store.handleServerSwitched()
        assertNull(store.currentState.syncStatus)
        assertTrue(store.currentState.vaultIndexNotes.isEmpty())

        store.openVault(hubProfile, vaultId = "vault_1", vaultName = "Notes", hostId = "mac-mini", isOnline = true)
        assertNotNull(store.currentState.syncStatus)
        store.handleServerDeleted()
        assertNull(store.currentState.syncStatus)
        assertTrue(store.currentState.recentNotePaths.isEmpty())
    }

    @Test
    fun dailyNoteDispatchUsesPooledStoreOnWideTabletsAndAppLevelStoreOnPhones() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        try {
            val transport = MockHttpTransport { req ->
                when {
                    req.url.contains("/vaults/v2/tree") -> HttpResponse(
                        200,
                        """{"vault":{"id":"v2","name":"Work"},"entries":[{"path":"Spec.md","isDir":false}]}""".encodeToByteArray(),
                    )
                    req.url.contains("/vaults/v1/tree") -> HttpResponse(
                        200,
                        """{"vault":{"id":"v1","name":"Personal"},"entries":[{"path":"Index.md","isDir":false}]}""".encodeToByteArray(),
                    )
                    req.url.contains("/index/notes") -> HttpResponse(
                        200,
                        """{"notes":[]}""".encodeToByteArray(),
                    )
                    else -> HttpResponse(404, """{"error":"Not found"}""".encodeToByteArray())
                }
            }
            val noopHeadless = object : HeadlessHttpTransport {
                override suspend fun execute(request: HttpRequest, originGuard: OriginGuard): HttpResponse =
                    error("Unexpected headless HTTP")

                override suspend fun streamSse(
                    request: HttpRequest,
                    originGuard: OriginGuard,
                    maxBytes: Int,
                    onLine: (String) -> Boolean,
                ): Int = error("Unexpected SSE")
            }
            val noopChatService = object : NativeChatService {
                override suspend fun fetchHistory(profile: ServerProfile, target: FastPathTargetSelection) =
                    emptyList<NativeChatEvent>()

                override suspend fun subscribePlannerEvents(
                    profile: ServerProfile,
                    chatId: String,
                    hostId: String?,
                    onEvent: (NativeChatEvent) -> Unit,
                ) {}

                override suspend fun sendPlannerMessage(
                    profile: ServerProfile,
                    chatId: String,
                    hostId: String?,
                    content: String,
                    attachmentIds: List<String>,
                    onEvent: (NativeChatEvent) -> Unit,
                ) {}

                override suspend fun queuePlannerMessage(
                    profile: ServerProfile,
                    chatId: String,
                    hostId: String?,
                    content: String,
                    attachmentIds: List<String>,
                ) = 0

                override suspend fun resolvePlannerApproval(
                    profile: ServerProfile,
                    chatId: String,
                    hostId: String?,
                    approvalId: String,
                    choice: NativeChatApprovalChoice,
                    onEvent: (NativeChatEvent) -> Unit,
                ) {}

                override suspend fun interruptPlannerChat(profile: ServerProfile, chatId: String, hostId: String?) {}

                override suspend fun resolveSessionPermission(
                    profile: ServerProfile,
                    sessionId: String,
                    hostId: String?,
                    requestId: String,
                    choice: NativeChatApprovalChoice,
                ) {}

                override suspend fun connectStructuredSession(
                    profile: ServerProfile,
                    sessionId: String,
                    hostId: String?,
                    afterSeq: Int?,
                    epoch: String?,
                    onFrame: (NativeStructuredWSFrame) -> Unit,
                    onClosed: (NativeChatError?) -> Unit,
                ): NativeStructuredSessionSocket = error("Unexpected WS")

                override suspend fun uploadAttachment(
                    profile: ServerProfile,
                    hostId: String?,
                    fileName: String,
                    mimeType: String,
                    bytes: ByteArray,
                ) = "att-1"

                override suspend fun markRead(profile: ServerProfile, target: FastPathTargetSelection) {}
            }
            val noopTerminalWs = NativeTerminalWebSocketFactory { _, _, _, _, _, _, _, _, _, _, _ ->
                error("Unexpected terminal WS")
            }

            fun makeNotesStore(locked: Boolean) = NativeNotesBrowserStore(
                service = NativeNotesClient(transport = transport, cookieHeaderProvider = { "pocketagent_sid=tok" }),
                offlineCache = null,
                initialLocked = locked,
                scope = scope,
            )

            val tabStore = SessionTabStore(
                chatStoreFactory = { locked, queueStore ->
                    NativeChatStore(
                        service = noopChatService,
                        initialLocked = locked,
                        promptQueueStore = queueStore,
                        scope = scope,
                    )
                },
                terminalStoreFactory = { locked ->
                    NativeTerminalStore(
                        service = NativeTerminalClient(
                            transport = noopHeadless,
                            webSocketFactory = noopTerminalWs,
                            cookieHeaderProvider = { null },
                        ),
                        initialLocked = locked,
                        scope = scope,
                    )
                },
                notesStoreFactory = ::makeNotesStore,
                annotationsStoreFactory = { locked ->
                    NativeAnnotationsStore(
                        service = NativeAnnotationsClient(transport = transport, cookieHeaderProvider = { null }),
                        initialLocked = locked,
                    )
                },
                docWorkspacesStoreFactory = { locked ->
                    NativeDocWorkspacesStore(
                        service = NativeDocWorkspacesClient(transport = transport, cookieHeaderProvider = { null }),
                        initialLocked = locked,
                        scope = scope,
                    )
                },
                scope = scope,
            )

            val appLevelNotesStore = makeNotesStore(false)
            val appLevelChatStore = NativeChatStore(service = noopChatService, initialLocked = false, scope = scope)
            val router = FastPathRouter(defaultEnabled = true)
            val vaults = listOf(
                FleetVaultItem(vaultId = "v1", name = "Personal", hostId = null),
                FleetVaultItem(vaultId = "v2", name = "Work", hostId = null),
            )

            // 1. Wide tablet (session tab pool ON): starts on a coding chat tab, receives pocketagent://daily-note.
            val chatTab = FastPathTargetSelection.CodingSession(
                sessionId = "sess-1",
                hostId = null,
                title = "Backend",
                agentDisplayName = "Claude",
                cwd = "/repo",
                isLive = true,
            )
            tabStore.openPermanent(chatTab)
            router.selectNativeTarget(chatTab)

            val tabletDispatch = NativeDailyNoteRoutingPolicy.dispatchNativeDailyNote(
                isFastPathEnabled = true,
                isLocked = false,
                useSessionTabPool = true,
                tabStore = tabStore,
                fastPathRouter = router,
                appLevelNotesStore = appLevelNotesStore,
                appLevelChatStore = appLevelChatStore,
                availableVaults = vaults,
            )
            assertNotNull(tabletDispatch)
            assertTrue(tabletDispatch!!.usedSessionTabPool)
            assertEquals("v1", tabletDispatch.target.vaultId)
            // TabletWideShellScreen renders `tabStore.notesStore(tabId)` / `tabStore.resolveNotesStore(selection, true)`
            val renderedWideStore = tabStore.notesStore(tabletDispatch.vaultSelection.id)
            assertSame(renderedWideStore, tabletDispatch.notesStore)
            assertSame(renderedWideStore, tabStore.resolveNotesStore(tabletDispatch.vaultSelection, useTabPool = true))
            assertNotSame(appLevelNotesStore, renderedWideStore)
            // Tab was opened/selected permanently in tabStore and router points to it (keeping chat tab alive)
            assertEquals(tabletDispatch.vaultSelection, tabStore.activeTarget)
            assertEquals(tabletDispatch.vaultSelection, router.currentState.selectedTarget)
            assertNotNull(tabStore.currentState.tab(chatTab.id))
            // Daily-note request landed ONLY on the pooled store, NOT on appLevelNotesStore
            assertTrue(renderedWideStore.consumePendingDailyNote("v1", null))
            assertFalse(appLevelNotesStore.consumePendingDailyNote("v1", null))

            // 2. Wide tablet with Vault B ("v2") loaded in the active pooled Notes tab:
            //    dispatching daily-note with requestedVaultId == null must read activeVault from
            //    that pooled store (picking "v2" over "v1") and bump openNoteRequestNonce so an
            //    already-mounted Notes tab immediately opens today's daily note.
            val vaultBTarget = FastPathTargetSelection.NotesVault(vaultId = "v2", hostId = null, name = "Work")
            tabStore.openPermanent(vaultBTarget)
            val vaultBStore = tabStore.notesStore(vaultBTarget.id)
            vaultBStore.openVault(standaloneProfile, vaultId = "v2", vaultName = "Work", hostId = null, isOnline = true)
            val nonceBefore = vaultBStore.currentState.openNoteRequestNonce

            val activeVaultDispatch = NativeDailyNoteRoutingPolicy.dispatchNativeDailyNote(
                isFastPathEnabled = true,
                isLocked = false,
                useSessionTabPool = true,
                tabStore = tabStore,
                fastPathRouter = router,
                appLevelNotesStore = appLevelNotesStore,
                appLevelChatStore = appLevelChatStore,
                availableVaults = vaults,
            )
            assertNotNull(activeVaultDispatch)
            assertEquals("v2", activeVaultDispatch!!.target.vaultId)
            assertSame(vaultBStore, activeVaultDispatch.notesStore)
            assertTrue(vaultBStore.currentState.openNoteRequestNonce > nonceBefore)
            assertTrue(vaultBStore.consumePendingDailyNote("v2", null))
            assertFalse(appLevelNotesStore.consumePendingDailyNote("v2", null))

            // 3. Compact phone fallback (`useSessionTabPool = false`):
            //    reads activeVault from appLevelNotesStore and queues the request on appLevelNotesStore.
            appLevelNotesStore.openVault(standaloneProfile, vaultId = "v2", vaultName = "Work", hostId = null, isOnline = true)
            val phoneRouter = FastPathRouter(defaultEnabled = true)
            val phoneDispatch = NativeDailyNoteRoutingPolicy.dispatchNativeDailyNote(
                isFastPathEnabled = true,
                isLocked = false,
                useSessionTabPool = false,
                tabStore = tabStore,
                fastPathRouter = phoneRouter,
                appLevelNotesStore = appLevelNotesStore,
                appLevelChatStore = appLevelChatStore,
                availableVaults = vaults,
            )
            assertNotNull(phoneDispatch)
            assertFalse(phoneDispatch!!.usedSessionTabPool)
            assertEquals("v2", phoneDispatch.target.vaultId)
            assertSame(appLevelNotesStore, phoneDispatch.notesStore)
            assertTrue(appLevelNotesStore.consumePendingDailyNote("v2", null))
            assertFalse(vaultBStore.consumePendingDailyNote("v2", null))
            assertEquals(phoneDispatch.vaultSelection, phoneRouter.currentState.selectedTarget)

            // 4. App Lock & Fast-Path disabled fail closed without mutating pooled or app-level stores.
            val lockedDispatch = NativeDailyNoteRoutingPolicy.dispatchNativeDailyNote(
                isFastPathEnabled = true,
                isLocked = true,
                useSessionTabPool = true,
                tabStore = tabStore,
                fastPathRouter = router,
                appLevelNotesStore = appLevelNotesStore,
                availableVaults = vaults,
            )
            assertNull(lockedDispatch)
            assertFalse(vaultBStore.consumePendingDailyNote("v2", null))
            assertFalse(appLevelNotesStore.consumePendingDailyNote("v2", null))
        } finally {
            scope.cancel()
        }
    }
}
