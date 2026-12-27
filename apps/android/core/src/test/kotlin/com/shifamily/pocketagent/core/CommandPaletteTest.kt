package com.shifamily.pocketagent.core

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class CommandPaletteTest {

    private val originGuard = OriginGuard.fromUrlString("https://pa.local:8443")!!
    private val validFrame = BridgeFrameContext(
        sourceOrigin = "https://pa.local:8443",
        isMainFrame = true,
        frameUrl = "https://pa.local:8443/#/notes",
    )

    @Test
    fun fuzzyMatcherRanksExactPrefixWordBoundarySubstringAndSubsequenceDeterministically() {
        val items = listOf(
            CommandPaletteItem("1", CommandPaletteItemKind.NOTE, "Quickstart Architecture Guide", "Engineering", "#/notes/v1/arch.md"),
            CommandPaletteItem("2", CommandPaletteItemKind.NOTE, "Architecture", "Root", "#/notes/v1/root.md"),
            CommandPaletteItem("3", CommandPaletteItemKind.NOTE, "Architecture Notes", "Docs", "#/notes/v1/notes.md"),
            CommandPaletteItem("4", CommandPaletteItemKind.SESSION, "MyArchRefactor", "backend", "#/s/1"),
            CommandPaletteItem("5", CommandPaletteItemKind.ACTION, "Ask Research Cluster Helper", "Action", "#/agents"),
        )

        val ranked = CommandPaletteFuzzyMatcher.rank(items, "architecture")
        assertEquals(listOf("2", "3", "1"), ranked.map { it.item.id })

        // Acronym / subsequence match ("arch" matches exact prefix, word boundary, substring, and acronym "Ask Research Cluster Helper")
        val subseq = CommandPaletteFuzzyMatcher.rank(items, "arch")
        assertEquals("2", subseq[0].item.id)
        assertTrue(subseq.any { it.item.id == "5" })
        assertTrue(subseq.first { it.item.id == "2" }.score > subseq.first { it.item.id == "5" }.score)
    }

    @Test
    fun fuzzyMatcherHandlesMultiTokenDiacriticsAndSubtitleKindSearch() {
        val items = listOf(
            CommandPaletteItem("n1", CommandPaletteItemKind.NOTE, "Café Résumé", "Personal Vault", "#/notes/v1/cv.md"),
            CommandPaletteItem("a1", CommandPaletteItemKind.AGENT, "Planner Bot", "homesrv", "#/planner/bot1"),
            CommandPaletteItem("h1", CommandPaletteItemKind.HOST, "dev-box", "Host", "#/h/dev-box"),
        )

        val diacritic = CommandPaletteFuzzyMatcher.rank(items, "cafe resume")
        assertEquals(listOf("n1"), diacritic.map { it.item.id })

        val multiField = CommandPaletteFuzzyMatcher.rank(items, "planner homesrv")
        assertEquals(listOf("a1"), multiField.map { it.item.id })

        val kindMatch = CommandPaletteFuzzyMatcher.rank(items, "pocket agent")
        assertEquals(listOf("a1"), kindMatch.map { it.item.id })

        // Empty query returns input order up to limit
        val empty = CommandPaletteFuzzyMatcher.rank(items, "   ", limit = 2)
        assertEquals(listOf("n1", "a1"), empty.map { it.item.id })
    }

    @Test
    fun validatorRejectsDisallowedBodyOrSecretKeysAndSkipsBadIndividualItems() {
        val disallowedEnvelope = """
            {"type":"syncCommandPaletteIndex","serverId":"srv-1","items":[],"body":"secret note"}
        """.trimIndent()
        val envRes = BridgeMessageDecoder.decode(disallowedEnvelope, validFrame, originGuard)
        assertTrue(envRes is BridgeDecodeResult.Failure && envRes.error is BridgeMessageError.DisallowedField)

        val disallowedItemKey = """
            {
              "type":"syncCommandPaletteIndex",
              "serverId":"srv-1",
              "items":[{"id":"n1","kind":"note","title":"Safe","route":"#/notes","transcript":"leak"}]
            }
        """.trimIndent()
        val itemRes = BridgeMessageDecoder.decode(disallowedItemKey, validFrame, originGuard)
        assertTrue(itemRes is BridgeDecodeResult.Failure && itemRes.error is BridgeMessageError.DisallowedField)

        // Per-item skip: invalid items are skipped without discarding valid siblings.
        val mixedPayload = buildJsonObject {
            put("type", "syncCommandPaletteIndex")
            put("serverId", "srv-1")
            put(
                "items",
                buildJsonArray {
                    add(
                        buildJsonObject {
                            put("id", "valid-1")
                            put("kind", "session")
                            put("title", "Build Android Shell")
                            put("subtitle", "pocketagent")
                            put("route", "#/s/abc123")
                        },
                    )
                    // Secret-like title skipped
                    add(
                        buildJsonObject {
                            put("id", "bad-secret")
                            put("kind", "note")
                            put("title", "Token pah_1234567890abcdef")
                            put("route", "#/notes/v1/t.md")
                        },
                    )
                    // Sensitive query parameter route skipped
                    add(
                        buildJsonObject {
                            put("id", "bad-query")
                            put("kind", "note")
                            put("title", "Query Note")
                            put("route", "#/notes/v1/q.md?token=abc")
                        },
                    )
                    // Multi-line title skipped
                    add(
                        buildJsonObject {
                            put("id", "bad-multiline")
                            put("kind", "note")
                            put("title", "Line 1\nLine 2")
                            put("route", "#/notes/v1/m.md")
                        },
                    )
                    // Unknown kind skipped
                    add(
                        buildJsonObject {
                            put("id", "bad-kind")
                            put("kind", "terminal-log")
                            put("title", "Log")
                            put("route", "#/s/1")
                        },
                    )
                    // Duplicate ID skipped
                    add(
                        buildJsonObject {
                            put("id", "valid-1")
                            put("kind", "session")
                            put("title", "Duplicate")
                            put("route", "#/s/dup")
                        },
                    )
                    // Valid sibling retained
                    add(
                        buildJsonObject {
                            put("id", "valid-2")
                            put("kind", "note")
                            put("title", "Daily Note")
                            put("route", "#/notes/v1/daily.md")
                        },
                    )
                },
            )
        }.toString()

        val decoded = BridgeMessageDecoder.decode(mixedPayload, validFrame, originGuard)
        assertTrue(decoded is BridgeDecodeResult.Success)
        val msg = (decoded as BridgeDecodeResult.Success).message as BridgeMessage.SyncCommandPaletteIndex
        assertEquals(listOf("valid-1", "valid-2"), msg.request.items.map { it.id })
        assertEquals("pocketagent", msg.request.items[0].subtitle)
    }

    @Test
    fun surrogateSafe64KbTrimmingPreservesEmojiAndEnforcesByteBudget() {
        val emojiTitle = "🚀".repeat(150) // 150 code points = 300 UTF-16 chars, 600 UTF-8 bytes
        val loneHighSurrogateTitle = "Hello \uD83D World"
        val items = (0 until 160).map { idx ->
            CommandPaletteItem(
                id = "item-$idx",
                kind = CommandPaletteItemKind.NOTE,
                title = if (idx == 0) emojiTitle else if (idx == 1) loneHighSurrogateTitle else "Note #$idx " + "日本語🚀".repeat(15),
                subtitle = "Sub " + "🔥".repeat(45),
                route = "#/notes/vault-main/folder-$idx/note-$idx.md",
            )
        }

        val trimmed = CommandPaletteRequestValidator.trimItemsToPayloadBudget(
            serverId = "srv-budget",
            items = items,
            maxPayloadBytes = CommandPaletteLimits.MAX_PAYLOAD_BYTES,
        )

        assertTrue(trimmed.isNotEmpty())
        assertTrue(trimmed.size < items.size)
        // First item trimmed cleanly to 120 code points (120 emojis, zero unpaired surrogates)
        assertEquals(120, trimmed[0].title.codePointCount(0, trimmed[0].title.length))
        assertFalse(AppSearchRequestValidator.hasUnpairedSurrogate(trimmed[0].title))
        // Lone surrogate dropped cleanly
        assertEquals("Hello  World", trimmed[1].title)
        assertFalse(AppSearchRequestValidator.hasUnpairedSurrogate(trimmed[1].title))

        // Verify serialized wire JSON stays strictly within 64 KB UTF-8
        val wireJson = buildJsonObject {
            put("type", BridgeMessageKind.SYNC_COMMAND_PALETTE_INDEX.wireType)
            put("serverId", "srv-budget")
            put(
                "items",
                buildJsonArray {
                    for (it in trimmed) {
                        add(
                            buildJsonObject {
                                put("id", it.id)
                                put("kind", it.kind.wireValue)
                                put("title", it.title)
                                if (it.subtitle != null) put("subtitle", it.subtitle)
                                put("route", it.route)
                            },
                        )
                    }
                },
            )
        }.toString()
        assertTrue(
            "Wire payload must be <= 64 KB, was ${wireJson.toByteArray(Charsets.UTF_8).size}",
            wireJson.toByteArray(Charsets.UTF_8).size <= CommandPaletteLimits.MAX_PAYLOAD_BYTES,
        )

        // Small custom budget trims strictly under cap
        val tinyTrimmed = CommandPaletteRequestValidator.trimItemsToPayloadBudget(
            serverId = "srv-budget",
            items = items,
            maxPayloadBytes = 900,
        )
        assertTrue(tinyTrimmed.size in 1..3)
    }

    @Test
    fun indexStateDefersWhileLockedWipesOnLogoutSwitchAndDelete() {
        val state = CommandPaletteIndexState(initialLocked = true)
        val req1 = CommandPaletteSyncRequest(
            serverId = "srv-a",
            items = listOf(CommandPaletteItem("s1", CommandPaletteItemKind.SESSION, "First", null, "#/s/1")),
        )
        val req2 = CommandPaletteSyncRequest(
            serverId = "srv-a",
            items = listOf(CommandPaletteItem("s2", CommandPaletteItemKind.SESSION, "Latest", null, "#/s/2")),
        )

        assertFalse(state.receiveSync(req1, "srv-a"))
        assertFalse(state.receiveSync(req2, "srv-a"))
        assertEquals(emptyList<CommandPaletteItem>(), state.visibleItems("srv-a"))
        assertEquals("s2", state.pendingRequest("srv-a")?.items?.single()?.id)

        // Unlock drains latest-wins pending request and asks web to resync
        assertTrue(state.setLocked(false))
        assertEquals(listOf("s2"), state.visibleItems("srv-a").map { it.id })
        assertNull(state.pendingRequest("srv-a"))

        // Lock immediately hides visible items
        assertFalse(state.setLocked(true))
        assertEquals(emptyList<CommandPaletteItem>(), state.visibleItems("srv-a"))
        assertTrue(state.setLocked(false))
        assertEquals(listOf("s2"), state.visibleItems("srv-a").map { it.id })

        // Logout wipes and drops subsequent syncs until login
        state.handleLogout("srv-a")
        assertEquals(emptyList<CommandPaletteItem>(), state.visibleItems("srv-a"))
        assertFalse(state.receiveSync(req1, "srv-a"))

        state.handleLogin("srv-a")
        assertTrue(state.receiveSync(req1, "srv-a"))
        assertEquals(listOf("s1"), state.visibleItems("srv-a").map { it.id })

        // Server switch wipes previous server's in-memory index
        state.handleServerSwitched("srv-a")
        assertEquals(emptyList<CommandPaletteItem>(), state.visibleItems("srv-a"))

        // Server delete wipes
        assertTrue(state.receiveSync(req2, "srv-a"))
        state.handleServerDeleted("srv-a")
        assertEquals(emptyList<CommandPaletteItem>(), state.visibleItems("srv-a"))
    }

    @Test
    fun appLockPolicyDefersCommandPaletteSyncAndPhase4CCapabilitiesAdvertiseFlags() {
        val syncMsg = BridgeMessage.SyncCommandPaletteIndex(
            CommandPaletteSyncRequest("srv-1", emptyList()),
        )
        assertEquals(AppLockAction.DEFER_UNTIL_UNLOCKED, AppLockPolicy.evaluate(syncMsg, isLocked = true))
        assertEquals(AppLockAction.ALLOW, AppLockPolicy.evaluate(syncMsg, isLocked = false))

        val caps = BridgeCapabilities.forAndroidPhase4C(supportsMultiWindow = true)
        assertTrue(caps.commandPalette)
        assertTrue(caps.nativeDrop)
        assertTrue(caps.offlineNotes)
        assertTrue(caps.quickLook)
        assertTrue(caps.multiWindow)

        val resyncJson = CommandPaletteResyncEventPayload(CommandPaletteResyncReason.UNLOCKED).toSafeJavaScriptJson()
        assertNotNull(Json.parseToJsonElement(resyncJson))
        assertTrue(resyncJson.contains("unlocked"))
    }
}
