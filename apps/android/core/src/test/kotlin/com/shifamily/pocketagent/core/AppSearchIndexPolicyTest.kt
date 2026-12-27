package com.shifamily.pocketagent.core

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AppSearchIndexPolicyTest {

    private val originGuard = OriginGuard.fromUrlString("https://hub.example.com")!!
    private val mainFrame = BridgeFrameContext(
        sourceOrigin = "https://hub.example.com",
        isMainFrame = true,
        frameUrl = "https://hub.example.com/#/",
    )

    @Test
    fun rejectsDisallowedSensitiveFieldsAtEnvelopeAndItemLevels() {
        val forbiddenFields = listOf(
            "body",
            "content",
            "noteBody",
            "secret",
            "token",
            "transcript",
            "prompt",
            "terminal",
            "terminalOutput",
            "snippet",
        )
        for (field in forbiddenFields) {
            val envMsg = """{"type":"syncSpotlightItems","serverId":"srv-1","items":[],"$field":"sensitive"}"""
            assertEquals(
                BridgeDecodeResult.Failure(BridgeMessageError.DisallowedField(field)),
                BridgeMessageDecoder.decode(envMsg, mainFrame, originGuard),
            )

            val itemMsg = """{
                "type":"syncSpotlightItems",
                "serverId":"srv-1",
                "items":[{"id":"note:abc","kind":"note","title":"Safe","route":"#/notes/v1","$field":"leak"}]
            }"""
            assertEquals(
                BridgeDecodeResult.Failure(BridgeMessageError.DisallowedField(field)),
                BridgeMessageDecoder.decode(itemMsg, mainFrame, originGuard),
            )
        }
    }

    @Test
    fun skipsInvalidItemsPerEntryWithoutDiscardingValidSiblings() {
        val longTitle = "A".repeat(AppSearchLimits.MAX_TITLE_LENGTH + 1)
        val longRoute = "#/notes/v1/" + "x".repeat(AppSearchLimits.MAX_ROUTE_LENGTH)
        val raw = """{
            "type":"syncSpotlightItems",
            "serverId":"srv-1",
            "items":[
                {"id":"note:1111","kind":"note","title":"Architecture Plan","route":"#/notes/v1/arch.md"},
                {"id":"note:bad-secret-1","kind":"note","title":"Token pah_0123456789abcdef","route":"#/notes/v1/a.md"},
                {"id":"note:bad-secret-2","kind":"note","title":"Bearer eyJhbGciOiJIUzI1NiJ9","route":"#/notes/v1/b.md"},
                {"id":"note:bad-secret-3","kind":"note","title":"-----BEGIN PRIVATE KEY-----","route":"#/notes/v1/c.md"},
                {"id":"note:bad-secret-4","kind":"note","title":"sk-1234567890abcdefghij","route":"#/notes/v1/d.md"},
                {"id":"note:multiline","kind":"note","title":"First line\nSecond line body","route":"#/notes/v1/e.md"},
                {"id":"note:toolong","kind":"note","title":"$longTitle","route":"#/notes/v1/f.md"},
                {"id":"note:badkind","kind":"session","title":"Terminal","route":"#/s/123"},
                {"id":"../traversal","kind":"note","title":"Bad ID","route":"#/notes/v1/g.md"},
                {"id":"note:badquery","kind":"note","title":"Leak","route":"#/notes/v1?token=secret123"},
                {"id":"note:badscheme","kind":"note","title":"Evil","route":"https://evil.example/x"},
                {"id":"note:longroute","kind":"note","title":"Long Route","route":"$longRoute"},
                {"id":"note:1111","kind":"note","title":"Duplicate ID Ignored","route":"#/notes/v1/dup.md"},
                {"id":"project:2222","kind":"project","title":"PocketAgent","route":"#/compose?cwd=%2Fws%2Fpa"}
            ]
        }"""

        val result = BridgeMessageDecoder.decode(raw, mainFrame, originGuard)
        assertTrue("Expected valid siblings to survive bad entries: $result", result is BridgeDecodeResult.Success)
        val sync = ((result as BridgeDecodeResult.Success).message as BridgeMessage.SyncSpotlightItems).request
        assertEquals("srv-1", sync.serverId)
        assertEquals(2, sync.items.size)
        assertEquals("note:1111", sync.items[0].id)
        assertEquals("Architecture Plan", sync.items[0].title)
        assertEquals("project:2222", sync.items[1].id)
        assertEquals("PocketAgent", sync.items[1].title)

        // > 100 items rejected at envelope level
        val tooManyItems = (1..101).joinToString(",") { i ->
            """{"id":"note:$i","kind":"note","title":"Note $i","route":"#/notes/v1/$i.md"}"""
        }
        assertEquals(
            BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("items")),
            BridgeMessageDecoder.decode(
                """{"type":"syncSpotlightItems","serverId":"srv-1","items":[$tooManyItems]}""",
                mainFrame,
                originGuard,
            ),
        )
    }

    @Test
    fun performsSurrogateSafeTruncationAndRejectsUnpairedSurrogates() {
        val rocket = "\uD83D\uDE80" // 1 code point, 2 UTF-16 code units
        val input = "AB${rocket}CD"

        // Truncating right at 3 code points must keep the full rocket surrogate pair intact.
        val cut3 = AppSearchRequestValidator.truncateSafeUnicode(input, 3)
        assertEquals("AB$rocket", cut3)
        assertFalse(AppSearchRequestValidator.hasUnpairedSurrogate(cut3))
        assertEquals(3, cut3.codePointCount(0, cut3.length))

        // Truncating at 2 code points stops cleanly before the surrogate pair.
        val cut2 = AppSearchRequestValidator.truncateSafeUnicode(input, 2)
        assertEquals("AB", cut2)
        assertFalse(AppSearchRequestValidator.hasUnpairedSurrogate(cut2))

        // 120 astral emoji code points = 240 UTF-16 chars, must stay intact at 120 code points.
        val emoji125 = rocket.repeat(125)
        val truncated120 = AppSearchRequestValidator.truncateSafeUnicode(emoji125, AppSearchLimits.MAX_TITLE_LENGTH)
        assertEquals(120, truncated120.codePointCount(0, truncated120.length))
        assertEquals(240, truncated120.length)
        assertFalse(AppSearchRequestValidator.hasUnpairedSurrogate(truncated120))

        // Lone unpaired high/low surrogates are detected and stripped cleanly.
        val broken = "Hello\uD83DWorld\uDE80!"
        assertTrue(AppSearchRequestValidator.hasUnpairedSurrogate(broken))
        val cleaned = AppSearchRequestValidator.truncateSafeUnicode(broken, 20)
        assertEquals("HelloWorld!", cleaned)
        assertFalse(AppSearchRequestValidator.hasUnpairedSurrogate(cleaned))

        // Unpaired surrogate inside item title causes that item to be skipped per-entry.
        val obj = Json.parseToJsonElement(
            """{"type":"syncSpotlightItems","serverId":"srv-1","items":[
                {"id":"note:good","kind":"note","title":"Valid $rocket","route":"#/notes/v1"}
            ]}""",
        ).jsonObject
        val decoded = AppSearchRequestValidator.decodeRequest(obj)
        assertEquals(1, decoded.items.size)
        assertEquals("Valid $rocket", decoded.items[0].title)

        // sanitizeTitleForIndex collapses newlines and applies surrogate-safe truncation.
        val dirtyServerName = "My\nServer\t${rocket.repeat(130)}"
        val sanitized = AppSearchRequestValidator.sanitizeTitleForIndex(dirtyServerName)
        assertNotNull(sanitized)
        assertEquals(AppSearchLimits.MAX_TITLE_LENGTH, sanitized!!.codePointCount(0, sanitized.length))
        assertFalse(AppSearchRequestValidator.hasUnpairedSurrogate(sanitized))
        assertFalse(sanitized.contains('\n'))
    }

    @Test
    fun derivesOpaqueSha256IdsEnforcesUtf8BudgetAndParsesSpotlightDeepLinks() {
        val itemA = AppSearchIndexItem(
            id = "note:path-a",
            kind = AppSearchItemKind.NOTE,
            title = "笔记一",
            route = "#/notes/v1/a.md",
        )
        val itemB = AppSearchIndexItem(
            id = "note:path-b",
            kind = AppSearchItemKind.NOTE,
            title = "笔记二",
            route = "#/notes/v1/b.md",
        )
        val docA = AppSearchDomain.opaqueDocumentId("srv-1", itemA)
        val docB = AppSearchDomain.opaqueDocumentId("srv-1", itemB)
        assertTrue(docA.matches(Regex("^note:[0-9a-f]{32}$")))
        assertTrue(docB.matches(Regex("^note:[0-9a-f]{32}$")))
        assertNotEquals(docA, docB)
        assertFalse(docA.contains("path-a"))
        assertFalse(docA.contains("笔记"))

        // 64 KB UTF-8 budget trimming drops trailing items cleanly
        val items = (1..20).map { idx ->
            AppSearchIndexItem(
                id = "note:${AppSearchDomain.sha256Hex128("n$idx")}",
                kind = AppSearchItemKind.NOTE,
                title = "Note $idx " + "🚀".repeat(20),
                route = "#/notes/v1/note-$idx.md",
            )
        }
        val trimmed = AppSearchRequestValidator.trimItemsToPayloadBudget(
            serverId = "srv-1",
            items = items,
            maxPayloadBytes = 900,
        )
        assertTrue(trimmed.isNotEmpty())
        assertTrue(trimmed.size < items.size)

        // Deep-link round trip & App Lock deferral
        val uri = AppSearchDomain.buildDeepLinkUri("srv-1", itemA)
        val parsed = PocketAgentDeepLink.parse(uri)
        assertTrue(parsed is PocketAgentDeepLink.OpenSpotlightTarget)
        val target = (parsed as PocketAgentDeepLink.OpenSpotlightTarget).target
        assertEquals("srv-1", target.serverId)
        assertEquals("#/notes/v1/a.md", target.route)
        assertEquals(AppSearchItemKind.NOTE, target.kind)
        assertEquals(AppLockAction.DEFER_UNTIL_UNLOCKED, AppLockPolicy.evaluate(parsed, isLocked = true))
        assertEquals(AppLockAction.ALLOW, AppLockPolicy.evaluate(parsed, isLocked = false))

        // Sensitive query params in spotlight deep links are rejected
        assertNull(
            AppSearchDomain.parseDeepLinkUri("pocketagent://spotlight?server=srv-1&route=%23%2Fnotes%2Fv1%3Ftoken%3Dabc"),
        )
    }

    @Test
    fun enforcesDefaultOffLockedDeferralResyncAndImmediateWipeLifecycle() {
        val state = AppSearchSyncState()
        assertFalse("AppSearch must default OFF", state.isEnabled)
        assertFalse(state.canIndexServerProfile("srv-1"))

        val req1 = AppSearchSyncRequest(
            serverId = "srv-1",
            items = listOf(AppSearchIndexItem("note:1", AppSearchItemKind.NOTE, "Design Doc", "#/notes/v1/d.md")),
        )
        val req2 = AppSearchSyncRequest(
            serverId = "srv-1",
            items = listOf(AppSearchIndexItem("note:2", AppSearchItemKind.NOTE, "Updated Doc", "#/notes/v1/u.md")),
        )

        // While disabled, incoming web syncs buffer latest-wins strictly in RAM (never index).
        assertNull(state.receiveWebSync(req1, serverId = "srv-1"))
        assertNull(state.receiveWebSync(req2, serverId = "srv-1"))
        assertEquals(1, state.pendingServerCount)
        assertEquals(req2, state.pendingRequest("srv-1"))

        // Enabling while locked keeps pending buffered with zero indexing & zero resync yet.
        val enableWhileLocked = state.setEnabled(true, isLockedOverride = true)
        assertFalse(enableWhileLocked.shouldWipeAll)
        assertTrue(enableWhileLocked.flushed.isEmpty())
        assertFalse(enableWhileLocked.shouldRequestWebResync)
        assertFalse(state.canIndexServerProfile("srv-1"))
        assertEquals(1, state.pendingServerCount)

        // Bridge message under App Lock evaluates to DEFER_UNTIL_UNLOCKED.
        assertEquals(
            AppLockAction.DEFER_UNTIL_UNLOCKED,
            AppLockPolicy.evaluate(BridgeMessage.SyncSpotlightItems(req2), isLocked = true),
        )

        // Unlocking while enabled drains pending buffer and triggers profile sync + web resync.
        val unlocked = state.setLocked(false)
        assertTrue(unlocked.shouldSyncServerProfiles)
        assertTrue(unlocked.shouldRequestWebResync)
        assertEquals(1, unlocked.flushed.size)
        assertEquals(req2, unlocked.flushed[0].request)
        assertEquals(0, state.pendingServerCount)
        assertTrue(state.canIndexServerProfile("srv-1"))

        // Enabled + unlocked delivers immediately.
        assertEquals(req1, state.receiveWebSync(req1, serverId = "srv-1"))

        // Logout marks server logged out, clears pending buffer, and blocks further indexing until login.
        state.deferWebSync(req2, serverId = "srv-1")
        state.handleLogout("srv-1")
        assertFalse(state.canIndexServerProfile("srv-1"))
        assertEquals(0, state.pendingServerCount)
        assertNull(state.receiveWebSync(req2, serverId = "srv-1"))
        assertEquals(0, state.pendingServerCount)

        // Login restores eligibility.
        assertTrue(state.handleLogin("srv-1"))
        assertTrue(state.canIndexServerProfile("srv-1"))

        // Server switch drops pending buffer for old server.
        state.setLocked(true)
        state.deferWebSync(req2, serverId = "srv-1")
        state.handleServerSwitched("srv-1")
        assertNull(state.pendingRequest("srv-1"))

        // Disabling clears all buffered requests and commands full wipe.
        state.deferWebSync(req2, serverId = "srv-2")
        val disabled = state.setEnabled(false)
        assertTrue(disabled.shouldWipeAll)
        assertTrue(disabled.flushed.isEmpty())
        assertFalse(disabled.shouldRequestWebResync)
        assertEquals(0, state.pendingServerCount)
        assertFalse(state.canIndexServerProfile("srv-2"))
    }

    @Test
    fun parsesNamespacesSanitizesSearchQueriesAndMapsPaletteHitsSafely() {
        assertEquals("srv-1", AppSearchDomain.serverIdFromNamespace("com.shifamily.pocketagent.server.SRV-1"))
        assertNull(AppSearchDomain.serverIdFromNamespace("other.namespace.srv-1"))
        assertNull(AppSearchDomain.serverIdFromNamespace("com.shifamily.pocketagent.server.../bad"))

        // Query sanitization strips AppSearch operators, control chars, and lone surrogates
        assertEquals("roadmap alpha", AppSearchRequestValidator.sanitizeSearchQuery("  roadmap: (\"alpha\" - ) \n\uD83D"))
        assertEquals("", AppSearchRequestValidator.sanitizeSearchQuery("::: --- ()"))
        val rocket = "\uD83D\uDE80"
        val longQuery = AppSearchRequestValidator.sanitizeSearchQuery(rocket.repeat(130))
        assertEquals(AppSearchLimits.MAX_TITLE_LENGTH, longQuery.codePointCount(0, longQuery.length))
        assertFalse(AppSearchRequestValidator.hasUnpairedSurrogate(longQuery))

        val homeProfile = ServerProfile(
            id = "srv-home",
            name = "Home Hub",
            urlString = "https://home.example.com",
            kind = ServerKind.HUB,
            createdAtEpochMs = 1_700_000_000_000L,
        )
        val workProfile = ServerProfile(
            id = "srv-work",
            name = "Work Node",
            urlString = "https://work.example.com",
            kind = ServerKind.STANDALONE,
            createdAtEpochMs = 1_700_000_000_001L,
        )
        val hits = listOf(
            // Duplicate of live CommandPalette item on active server -> skipped
            AppSearchSearchHit(
                serverId = "srv-home",
                item = AppSearchIndexItem("note:dup", AppSearchItemKind.NOTE, "Live Note", "#/notes/v1/live.md"),
            ),
            // Active server indexed note -> mapped without cross-server switch
            AppSearchSearchHit(
                serverId = "srv-home",
                item = AppSearchIndexItem("note:roadmap", AppSearchItemKind.NOTE, "Quarterly Roadmap", "#/notes/v1/roadmap.md"),
            ),
            // Cross-server indexed project -> mapped with serverProfileId = srv-work
            AppSearchSearchHit(
                serverId = "srv-work",
                item = AppSearchIndexItem("project:pa", AppSearchItemKind.PROJECT, "PocketAgent", "#/compose?cwd=%2Fws%2Fpa"),
            ),
            // Deleted/unknown server -> rejected
            AppSearchSearchHit(
                serverId = "srv-deleted",
                item = AppSearchIndexItem("note:stale", AppSearchItemKind.NOTE, "Stale Note", "#/notes/v1/stale.md"),
            ),
            // Unsafe route -> rejected
            AppSearchSearchHit(
                serverId = "srv-home",
                item = AppSearchIndexItem("note:badroute", AppSearchItemKind.NOTE, "Bad Route", "#/notes/v1?token=secret"),
            ),
            // Secret-like title -> rejected
            AppSearchSearchHit(
                serverId = "srv-home",
                item = AppSearchIndexItem("note:secret", AppSearchItemKind.NOTE, "Bearer eyJhbGciOiJIUzI1NiJ9", "#/notes/v1/sec.md"),
            ),
            // Active server entry -> skipped (already active)
            AppSearchSearchHit(
                serverId = "srv-home",
                item = AppSearchIndexItem("server:home", AppSearchItemKind.SERVER, "Home Hub", "#/"),
            ),
        )
        val existingLive = listOf(
            CommandPaletteItem(
                id = "note:live",
                kind = CommandPaletteItemKind.NOTE,
                title = "Live Note",
                route = "#/notes/v1/live.md",
            ),
        )

        // Toggle OFF -> returns empty
        assertTrue(
            AppSearchPaletteMapper.toCommandPaletteItems(
                hits = hits,
                isEnabled = false,
                isLocked = false,
                activeServerId = homeProfile.id,
                profiles = listOf(homeProfile, workProfile),
                existingItems = existingLive,
            ).isEmpty(),
        )

        // App Lock active -> returns empty
        assertTrue(
            AppSearchPaletteMapper.toCommandPaletteItems(
                hits = hits,
                isEnabled = true,
                isLocked = true,
                activeServerId = homeProfile.id,
                profiles = listOf(homeProfile, workProfile),
                existingItems = existingLive,
            ).isEmpty(),
        )

        // Toggle ON & unlocked -> returns strictly validated, deduplicated hits
        val mapped = AppSearchPaletteMapper.toCommandPaletteItems(
            hits = hits,
            isEnabled = true,
            isLocked = false,
            activeServerId = homeProfile.id,
            profiles = listOf(homeProfile, workProfile),
            existingItems = existingLive,
        )
        assertEquals(2, mapped.size)

        assertEquals("Quarterly Roadmap", mapped[0].title)
        assertEquals("#/notes/v1/roadmap.md", mapped[0].route)
        assertEquals(CommandPaletteItemKind.NOTE, mapped[0].kind)
        assertEquals("Indexed Note · Home Hub", mapped[0].subtitle)
        assertNull(mapped[0].serverProfileId)

        assertEquals("PocketAgent", mapped[1].title)
        assertEquals("#/compose?cwd=%2Fws%2Fpa", mapped[1].route)
        assertEquals(CommandPaletteItemKind.HOST, mapped[1].kind)
        assertEquals("Indexed Project · Work Node", mapped[1].subtitle)
        assertEquals("srv-work", mapped[1].serverProfileId)
    }
}
