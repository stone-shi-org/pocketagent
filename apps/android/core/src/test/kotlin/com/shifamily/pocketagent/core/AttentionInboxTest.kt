package com.shifamily.pocketagent.core

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CopyOnWriteArrayList

class AttentionInboxTest {

    private val standaloneProfile = ServerProfile.create(
        id = "srv-1",
        name = "Dev Box",
        urlString = "https://dev.example.com",
        kind = ServerKind.STANDALONE,
    )

    private val hubProfile = ServerProfile.create(
        id = "hub-1",
        name = "Home Hub",
        urlString = "https://hub.example.com",
        kind = ServerKind.HUB,
    )

    // ---- 1. Bridge & App Lock Validation ----

    @Test
    fun phase5BCapabilitiesEnableAttentionInboxAndBridgeDecodesOpenAttentionInbox() {
        val caps = BridgeCapabilities.forAndroidPhase5B(supportsMultiWindow = true)
        assertTrue(caps.attentionInbox)
        assertTrue(caps.voiceMode)
        assertTrue(caps.spokenCues)
        assertTrue(caps.nativeChrome)

        val guard = OriginGuard.fromUrlString("https://dev.example.com")!!
        val mainFrame = BridgeFrameContext(
            sourceOrigin = "https://dev.example.com",
            isMainFrame = true,
            frameUrl = "https://dev.example.com/#/agents",
        )

        val okApprovals = BridgeMessageDecoder.decode(
            """{"type":"openAttentionInbox","section":"approvals"}""",
            mainFrame,
            guard,
        )
        assertTrue(okApprovals is BridgeDecodeResult.Success)
        val msg = (okApprovals as BridgeDecodeResult.Success).message as BridgeMessage.OpenAttentionInbox
        assertEquals(AttentionInboxSection.APPROVALS, msg.request.section)

        val okNoSection = BridgeMessageDecoder.decode(
            """{"type":"openAttentionInbox"}""",
            mainFrame,
            guard,
        )
        assertTrue(okNoSection is BridgeDecodeResult.Success)
        assertNull(((okNoSection as BridgeDecodeResult.Success).message as BridgeMessage.OpenAttentionInbox).request.section)

        // Disallowed extra key rejected
        val extraKey = BridgeMessageDecoder.decode(
            """{"type":"openAttentionInbox","section":"ci","command":"rm -rf /"}""",
            mainFrame,
            guard,
        )
        assertTrue(extraKey is BridgeDecodeResult.Failure)
        assertTrue((extraKey as BridgeDecodeResult.Failure).error is BridgeMessageError.DisallowedField)

        // Invalid section rejected
        val invalidSection = BridgeMessageDecoder.decode(
            """{"type":"openAttentionInbox","section":"bogus"}""",
            mainFrame,
            guard,
        )
        assertTrue(invalidSection is BridgeDecodeResult.Failure)

        // Subframe & off-origin rejected
        val subframe = BridgeMessageDecoder.decode(
            """{"type":"openAttentionInbox"}""",
            mainFrame.copy(isMainFrame = false),
            guard,
        )
        assertTrue(subframe is BridgeDecodeResult.Failure)

        // App Lock strictly denies openAttentionInbox and modal presentation
        assertEquals(AppLockAction.ALLOW, AppLockPolicy.evaluate(msg, isLocked = false))
        assertEquals(AppLockAction.DENY, AppLockPolicy.evaluate(msg, isLocked = true))
        assertTrue(AppLockPolicy.allowsAttentionInboxPresentation(isLocked = false))
        assertFalse(AppLockPolicy.allowsAttentionInboxPresentation(isLocked = true))
    }

    // ---- 2. Digest Markdown Parser ----

    @Test
    fun digestParserFindsLatestDigestAndParsesExactLineNumbers() {
        val entries = listOf(
            AttentionVaultTreeEntry(path = "inbox", name = "inbox", isDir = true, mtimeMs = 1.0),
            AttentionVaultTreeEntry(path = "inbox/digest-2026-12-24.md", name = "digest-2026-12-24.md", isDir = false, mtimeMs = 100.0),
            AttentionVaultTreeEntry(path = "inbox/digest-2026-12-26.md", name = "digest-2026-12-26.md", isDir = false, mtimeMs = 50.0),
            AttentionVaultTreeEntry(path = "inbox/sub/digest-2026-12-31.md", name = "digest-2026-12-31.md", isDir = false, mtimeMs = 999.0),
            AttentionVaultTreeEntry(path = "inbox/notes.md", name = "notes.md", isDir = false, mtimeMs = 999.0),
        )
        assertEquals("inbox/digest-2026-12-26.md", AttentionDigestParser.findLatestDigestPath(entries, "inbox"))

        val md = """
            ---
            title: Daily Digest
            ---
            # Highlights
            - [ ] Read [Kotlin Coroutines](https://kotlinlang.org/docs/coroutines-overview.html)
            - [x] Already triaged item
            ```md
            - [ ] Inside code fence should be ignored
            ```
            ## Follow-ups
            1. [ ] Follow up with team
            * [X] Verify release notes
        """.trimIndent()

        val items = AttentionDigestParser.parseChecklistItems(md)
        assertEquals(4, items.size)

        assertEquals(5, items[0].line)
        assertFalse(items[0].checked)
        assertEquals("Kotlin Coroutines", items[0].label)
        assertEquals("https://kotlinlang.org/docs/coroutines-overview.html", items[0].url)
        assertEquals("Highlights", items[0].section)

        assertEquals(6, items[1].line)
        assertTrue(items[1].checked)
        assertEquals("Already triaged item", items[1].label)

        assertEquals(11, items[2].line)
        assertFalse(items[2].checked)
        assertEquals("Follow up with team", items[2].label)
        assertEquals("Follow-ups", items[2].section)

        assertEquals(12, items[3].line)
        assertTrue(items[3].checked)
        assertEquals("Verify release notes", items[3].label)
    }

    // ---- 3. Store Memory-Only Generation Invalidation & Lifecycle Wipes ----

    @Test
    fun storeClearsImmediatelyAndDiscardsStaleInFlightRefreshOnLockLogoutSwitchDelete() = runTest {
        val gate = CompletableDeferred<AttentionInboxSnapshot>()
        val fakeService = FakeInboxService(onFetch = { gate.await() })
        val store = AttentionInboxStore(fakeService)

        val initialGen = store.stateGeneration
        val refreshJob = async { store.refresh(profile = standaloneProfile) }
        testScheduler.runCurrent()
        assertTrue(store.current.isLoading)

        // Lock mid-flight: generation increments and clears immediately
        store.setLocked(true)
        assertTrue(store.stateGeneration > initialGen)
        assertFalse(store.current.isLoading)
        assertTrue(store.current.isEmpty)

        // Stale response arrives AFTER lock -> strictly discarded
        gate.complete(
            AttentionInboxSnapshot(
                approvals = listOf(sampleApproval("apr-1")),
                ciFailures = listOf(sampleCI("w-1")),
            ),
        )
        refreshJob.await()
        assertTrue(store.current.approvals.isEmpty())
        assertTrue(store.current.ciFailures.isEmpty())
        assertEquals(0, store.current.totalBadgeCount)

        // Unlock and populate cleanly
        store.setLocked(false)
        val liveService = FakeInboxService(
            onFetch = {
                AttentionInboxSnapshot(
                    approvals = listOf(sampleApproval("apr-2")),
                    ciFailures = listOf(sampleCI("w-2")),
                    digest = sampleDigest(),
                )
            },
        )
        val store2 = AttentionInboxStore(liveService)
        store2.refresh(profile = standaloneProfile)
        assertEquals(1, store2.current.approvals.size)
        assertEquals(1, store2.current.ciFailures.size)
        assertNotNull(store2.current.digest)
        assertEquals(3, store2.current.totalBadgeCount) // 1 approval + 1 CI + 1 unchecked digest

        // Logout wipes everything and bumps generation
        val genBeforeLogout = store2.stateGeneration
        store2.setAuthenticated(false)
        assertTrue(store2.stateGeneration > genBeforeLogout)
        assertTrue(store2.current.isEmpty)
        assertFalse(store2.current.isAuthenticated)

        // Server switch & delete wipe everything
        store2.setAuthenticated(true)
        store2.refresh(profile = standaloneProfile)
        assertEquals(1, store2.current.approvals.size)
        store2.handleServerSwitched()
        assertTrue(store2.current.isEmpty)

        store2.refresh(profile = standaloneProfile)
        assertEquals(1, store2.current.approvals.size)
        store2.handleServerDeleted()
        assertTrue(store2.current.isEmpty)
    }

    @Test
    fun staleRefreshDoesNotResurrectApprovalResolvedMidFlight() = runTest {
        val secondFetchGate = CompletableDeferred<AttentionInboxSnapshot>()
        var fetchCall = 0
        val service = FakeInboxService(
            onFetch = {
                fetchCall += 1
                if (fetchCall == 1) {
                    AttentionInboxSnapshot(approvals = listOf(sampleApproval("apr-1")))
                } else {
                    secondFetchGate.await()
                }
            },
            onApprove = { _, item, decision ->
                AttentionApprovalActionOutcome.Resolved(item.approvalId!!, decision)
            },
        )
        val store = AttentionInboxStore(service)
        store.refresh(profile = standaloneProfile)
        assertEquals(1, store.current.approvals.size)

        // Start a refresh that will return stale approvals
        val slowRefresh = async { store.refresh(profile = standaloneProfile) }
        testScheduler.runCurrent()

        // Meanwhile user explicitly resolves the approval
        val outcome = store.resolveApproval(
            itemId = store.current.approvals.first().id,
            decision = AttentionApprovalDecision.ALLOW,
            explicitUserAction = true,
            profile = standaloneProfile,
        )
        assertTrue(outcome is AttentionApprovalActionOutcome.Resolved)
        assertTrue(store.current.approvals.isEmpty())

        // Stale refresh finishes with old approval still present -> MUST NOT reappear
        secondFetchGate.complete(AttentionInboxSnapshot(approvals = listOf(sampleApproval("apr-1"))))
        slowRefresh.await()
        assertTrue(store.current.approvals.isEmpty())
    }

    // ---- 4. Explicit-Action-Only Approval Guards (Never Auto-Approve) ----

    @Test
    fun approvalDecisionRequiresExplicitUserActionAndRefusesLockedOrInteractivePrompts() = runTest {
        val submitted = CopyOnWriteArrayList<String>()
        val interactivePrompt = AttentionApprovalItem(
            approvalId = null, // AskUserQuestion has no approvalId
            sessionId = "sess-q",
            agentKind = NativeApprovalAgentKind.CODING,
            title = "Needs question answer",
            route = "#/s/sess-q",
        )
        val actionable = sampleApproval("apr-live")
        val service = FakeInboxService(
            onFetch = { AttentionInboxSnapshot(approvals = listOf(actionable, interactivePrompt)) },
            onApprove = { _, item, decision ->
                submitted.add("${item.approvalId}:${decision.wireValue}")
                AttentionApprovalActionOutcome.Resolved(item.approvalId!!, decision)
            },
        )
        val store = AttentionInboxStore(service)
        store.refresh(profile = standaloneProfile)

        // 1. explicitUserAction == false -> strictly refused, zero network calls
        val nonExplicit = store.resolveApproval(
            itemId = actionable.id,
            decision = AttentionApprovalDecision.ALLOW,
            explicitUserAction = false,
            profile = standaloneProfile,
        )
        assertEquals(AttentionApprovalActionOutcome.RequiresExplicitUserAction, nonExplicit)
        assertTrue(submitted.isEmpty())
        assertEquals(2, store.current.approvals.size)

        // 2. AskUserQuestion (approvalId == null) -> opens in WebView, zero network calls
        val promptResult = store.resolveApproval(
            itemId = interactivePrompt.id,
            decision = AttentionApprovalDecision.ALLOW,
            explicitUserAction = true,
            profile = standaloneProfile,
        )
        assertEquals(AttentionApprovalActionOutcome.RequiresInApp("#/s/sess-q"), promptResult)
        assertTrue(submitted.isEmpty())

        // 3. Unknown / non-pending item -> NotPending
        val unknownResult = store.resolveApproval(
            itemId = "non-existent",
            decision = AttentionApprovalDecision.ALLOW,
            explicitUserAction = true,
            profile = standaloneProfile,
        )
        assertEquals(AttentionApprovalActionOutcome.NotPending, unknownResult)
        assertTrue(submitted.isEmpty())

        // 4. App Lock active -> DeniedWhileLocked, zero network calls
        store.setLocked(true)
        val lockedResult = store.resolveApproval(
            itemId = actionable.id,
            decision = AttentionApprovalDecision.ALLOW,
            explicitUserAction = true,
            profile = standaloneProfile,
        )
        assertEquals(AttentionApprovalActionOutcome.DeniedWhileLocked, lockedResult)
        assertTrue(submitted.isEmpty())

        // 5. Unlocked + explicitUserAction == true -> allowed and removed
        store.setLocked(false)
        store.refresh(profile = standaloneProfile)
        val ok = store.resolveApproval(
            itemId = actionable.id,
            decision = AttentionApprovalDecision.DENY,
            explicitUserAction = true,
            profile = standaloneProfile,
        )
        assertEquals(
            AttentionApprovalActionOutcome.Resolved("apr-live", AttentionApprovalDecision.DENY),
            ok,
        )
        assertEquals(listOf("apr-live:deny"), submitted.toList())
        assertEquals(1, store.current.approvals.size)
    }

    // ---- 5. AttentionInboxClient End-to-End HTTP Flows ----

    @Test
    fun clientFetchesStandaloneSummaryApprovalsCiReviewsAndDigestAndHandles409ToggleReload() = runTest {
        val requests = CopyOnWriteArrayList<HttpRequest>()
        var toggleCalls = 0
        var noteVersion = "v11111111"
        var noteContent = "# Daily\n- [ ] Triage inbox item\n"

        val transport = object : HttpTransport {
            override suspend fun execute(request: HttpRequest): HttpResponse {
                requests.add(request)
                return when {
                    request.url.endsWith("/api/agents/summary") -> jsonResponse(
                        """{"needYou":2,"running":1,"unread":0,"idle":0,"queued":0,"byKind":{"coding":{"needYou":1,"running":1,"unread":0,"idle":0},"pocket":{"needYou":1,"running":0,"unread":0}}}""",
                    )

                    request.url.endsWith("/api/sessions") -> jsonResponse(
                        """{"sessions":[{"id":"sess-1","title":"Build fix","pendingApprovalsCount":1,"pendingApprovalId":"req-99"}]}""",
                    )

                    request.url.endsWith("/api/planner/chats") -> jsonResponse(
                        """{"chats":[{"id":"chat-7","title":"Deploy bot","awaitingApproval":true,"pendingApprovalId":"pa-42"}]}""",
                    )

                    request.url.endsWith("/api/ci/agent-builds") -> jsonResponse(
                        """{"items":[{"id":"watch-1","repoName":"pocketagent","branch":"main","chatKind":"session","sessionId":"sess-1","chatTitle":"Build fix","state":"failed","primaryBuildKey":"PA-101"},{"id":"watch-2","repoName":"pocketagent","branch":"ok","state":"passed"}]}""",
                    )

                    request.url.endsWith("/api/notes/vaults") -> jsonResponse(
                        """{"vaults":[{"id":"v-plain","name":"Plain"},{"id":"v-ks","name":"Knowledge"}]}""",
                    )

                    request.url.endsWith("/api/notes/vaults/v-plain/config") -> jsonResponse(
                        """{"vaultId":"v-plain","exists":true,"config":{"knowledge":{"enabled":false}}}""",
                    )

                    request.url.endsWith("/api/notes/vaults/v-ks/config") -> jsonResponse(
                        """{"vaultId":"v-ks","exists":true,"config":{"knowledge":{"enabled":true,"folders":{"inbox":"custom-inbox"}}}}""",
                    )

                    request.url.contains("/api/notes/vaults/v-ks/learning/status?asOf=") -> jsonResponse(
                        """{"dueForReview":[{"path":"learn/coroutines.md","title":"Structured Concurrency","trackTitle":"Kotlin","mastery":2,"overdueDays":3,"nextReview":"2026-12-23"}]}""",
                    )

                    request.url.endsWith("/api/notes/vaults/v-ks/tree") -> jsonResponse(
                        """{"entries":[{"path":"custom-inbox/digest-2026-12-26.md","name":"digest-2026-12-26.md","isDir":false,"mtimeMs":1000}]}""",
                    )

                    request.url.contains("/api/notes/vaults/v-ks/note?path=custom-inbox%2Fdigest-2026-12-26.md") -> jsonResponse(
                        """{"path":"custom-inbox/digest-2026-12-26.md","content":${kotlinx.serialization.json.Json.encodeToString(kotlinx.serialization.serializer(), noteContent)},"version":"$noteVersion"}""",
                    )

                    request.url.endsWith("/api/sessions/sess-1/permissions/req-99") -> HttpResponse(409, ByteArray(0))
                    request.url.endsWith("/api/planner/chats/chat-7/approvals/pa-42") -> HttpResponse(200, ByteArray(0))
                    request.url.endsWith("/api/ci/agent-builds/watch-1/send-failure") -> jsonResponse(
                        """{"ok":true,"watchId":"watch-1","chatKind":"session","sessionId":"sess-1","delivery":"sent"}""",
                    )

                    request.url.endsWith("/api/notes/vaults/v-ks/tasks/toggle") -> {
                        toggleCalls += 1
                        if (toggleCalls == 1) {
                            // Simulate stale baseVersion 409 conflict; server now has newer version
                            noteVersion = "v22222222"
                            HttpResponse(409, """{"error":{"code":"version_conflict","message":"Conflict"}}""".toByteArray())
                        } else {
                            noteVersion = "v33333333"
                            noteContent = "# Daily\n- [x] Triage inbox item\n"
                            jsonResponse("""{"ok":true,"version":"v33333333","line":2,"statusChar":"x"}""")
                        }
                    }

                    else -> HttpResponse(404, ByteArray(0))
                }
            }
        }

        val client = AttentionInboxClient(
            transport = transport,
            cookieHeaderProvider = { "pocketagent_sid=valid_cookie" },
        )
        val store = AttentionInboxStore(client)
        store.refresh(profile = standaloneProfile, asOfDate = "2026-12-26")

        // Verify vault config lookup picked v-ks with custom-inbox
        assertEquals(2, store.current.approvals.size)
        assertEquals(1, store.current.ciFailures.size)
        assertEquals("watch-1", store.current.ciFailures.first().watchId)
        assertEquals(1, store.current.dueReviews.size)
        assertEquals("Structured Concurrency", store.current.dueReviews.first().title)
        assertEquals("custom-inbox/digest-2026-12-26.md", store.current.digest?.path)
        assertEquals(1, store.current.digest?.items?.size)
        assertEquals("v11111111", store.current.digest?.version)

        // HTTP 409 interactive approval opens in WebView without removing item prematurely
        val codingItem = store.current.approvals.first { it.agentKind == NativeApprovalAgentKind.CODING }
        val conflictApproval = store.resolveApproval(
            itemId = codingItem.id,
            decision = AttentionApprovalDecision.ALLOW,
            explicitUserAction = true,
            profile = standaloneProfile,
        )
        assertEquals(AttentionApprovalActionOutcome.RequiresInApp("#/s/sess-1"), conflictApproval)
        assertEquals(2, store.current.approvals.size)

        // Pocket Agent approval resolves cleanly (200) and removes item
        val pocketItem = store.current.approvals.first { it.agentKind == NativeApprovalAgentKind.POCKET }
        val resolvedPocket = store.resolveApproval(
            itemId = pocketItem.id,
            decision = AttentionApprovalDecision.ALLOW,
            explicitUserAction = true,
            profile = standaloneProfile,
        )
        assertEquals(
            AttentionApprovalActionOutcome.Resolved("pa-42", AttentionApprovalDecision.ALLOW),
            resolvedPocket,
        )
        assertEquals(1, store.current.approvals.size)

        // CI failure send succeeds
        val ciOutcome = store.sendCIFailure(store.current.ciFailures.first().id, standaloneProfile)
        assertEquals(
            AttentionCISendOutcome.Sent(watchId = "watch-1", delivery = "sent", targetRoute = "#/s/sess-1"),
            ciOutcome,
        )
        assertTrue(store.current.ciFailures.first().sendState is AttentionCISendState.Sent)

        // Digest toggle 1 -> 409 version_conflict triggers clean reload with new version v22222222
        val firstToggle = store.toggleDigestCheckbox(line = 2, profile = standaloneProfile)
        assertEquals(AttentionDigestToggleOutcome.ConflictReloaded, firstToggle)
        assertEquals("v22222222", store.current.digest?.version)

        // Digest toggle 2 -> succeeds with updated version v33333333 and checked = true
        val secondToggle = store.toggleDigestCheckbox(line = 2, profile = standaloneProfile)
        assertEquals(
            AttentionDigestToggleOutcome.Toggled(line = 2, checked = true, newVersion = "v33333333"),
            secondToggle,
        )
        assertEquals("v33333333", store.current.digest?.version)
        assertTrue(store.current.digest?.items?.first()?.checked == true)
    }

    @Test
    fun hubClientUsesHubSummaryAndHubCiEndpoints() = runTest {
        val urls = CopyOnWriteArrayList<String>()
        val transport = object : HttpTransport {
            override suspend fun execute(request: HttpRequest): HttpResponse {
                urls.add(request.url)
                return when {
                    request.url.endsWith("/api/hub/agents/summary") -> jsonResponse(
                        """{"totals":{"needYou":1,"running":0,"unread":0,"idle":0,"queued":0},"hosts":[{"hostId":"h1","label":"Workstation","online":true,"status":"ok","summary":{"needYou":1,"running":0,"unread":0,"idle":0,"queued":0,"byKind":{"coding":{"needYou":1,"running":0,"unread":0,"idle":0},"pocket":{"needYou":0,"running":0,"unread":0}}}}]}""",
                    )

                    request.url.endsWith("/h/h1/api/sessions") -> jsonResponse(
                        """{"sessions":[{"id":"s-hub","title":"Hub job","pendingApprovalsCount":1,"pendingApprovalId":"ap-hub"}]}""",
                    )

                    request.url.endsWith("/api/hub/ci/agent-builds") -> jsonResponse("""{"items":[]}""")
                    request.url.endsWith("/h/h1/api/notes/vaults") -> jsonResponse("""{"vaults":[]}""")
                    else -> HttpResponse(404, ByteArray(0))
                }
            }
        }
        val client = AttentionInboxClient(
            transport = transport,
            cookieHeaderProvider = { "pocketagent_hub_sid=hub_cookie" },
        )
        val snap = client.fetchSnapshot(profile = hubProfile, activeHostId = "h1", asOfDate = "2026-12-26")
        assertEquals(1, snap.approvals.size)
        assertEquals("h1", snap.approvals.first().hostId)
        assertEquals("#/h/h1/s/s-hub", snap.approvals.first().route)
        assertTrue(urls.any { it.endsWith("/api/hub/agents/summary") })
        assertTrue(urls.any { it.endsWith("/api/hub/ci/agent-builds") })
        assertFalse(urls.any { it.endsWith("/h/h1/api/planner/chats") }) // skipped since pocket.needYou == 0
    }

    // ---- 6. PA-431 §5: CI Failure Unseen/SeenAt Filtering & Dismiss / Clear All ----

    @Test
    fun clientFiltersFailedCiBuildsByUnseenAndSeenAtWithLegacyFallback() = runTest {
        val ciJson = """
            {
              "items": [
                {"id":"w-unseen-true","repoName":"repo-a","branch":"main","chatKind":"session","sessionId":"s1","chatTitle":"Unseen","state":"failed","unseen":true,"seenAt":null},
                {"id":"w-unseen-false","repoName":"repo-b","branch":"main","chatKind":"session","sessionId":"s2","chatTitle":"Seen flag","state":"failed","unseen":false,"seenAt":1700000000000},
                {"id":"w-seen-at-only","repoName":"repo-c","branch":"main","chatKind":"session","sessionId":"s3","chatTitle":"SeenAt only","state":"failed","seenAt":1700000001234},
                {"id":"w-legacy-absent","repoName":"repo-d","branch":"main","chatKind":"session","sessionId":"s4","chatTitle":"Legacy backend","state":"failed"},
                {"id":"w-passed","repoName":"repo-e","branch":"main","chatKind":"session","sessionId":"s5","chatTitle":"Passed","state":"passed","unseen":true,"seenAt":null}
              ]
            }
        """.trimIndent()
        val transport = object : HttpTransport {
            override suspend fun execute(request: HttpRequest): HttpResponse = when {
                request.url.endsWith("/api/agents/summary") -> jsonResponse(
                    """{"needYou":0,"running":0,"unread":0,"idle":0,"queued":0,"byKind":{"coding":{"needYou":0,"running":0,"unread":0,"idle":0},"pocket":{"needYou":0,"running":0,"unread":0}}}""",
                )
                request.url.endsWith("/api/ci/agent-builds") -> jsonResponse(ciJson)
                request.url.endsWith("/api/notes/vaults") -> jsonResponse("""{"vaults":[]}""")
                else -> HttpResponse(404, ByteArray(0))
            }
        }
        val client = AttentionInboxClient(
            transport = transport,
            cookieHeaderProvider = { "pocketagent_sid=cookie" },
        )
        val snap = client.fetchSnapshot(profile = standaloneProfile, activeHostId = null, asOfDate = "2026-12-29")
        assertEquals(listOf("w-unseen-true", "w-legacy-absent"), snap.ciFailures.map { it.watchId })
    }

    @Test
    fun clientMarkCiFailuresSeenSendsStandaloneIdsAndHubItemsBodies() = runTest {
        val recorded = CopyOnWriteArrayList<HttpRequest>()
        val transport = object : HttpTransport {
            override suspend fun execute(request: HttpRequest): HttpResponse {
                recorded.add(request)
                return jsonResponse("""{"ok":true,"marked":1}""")
            }
        }
        val client = AttentionInboxClient(
            transport = transport,
            cookieHeaderProvider = { "pocketagent_sid=cookie" },
        )

        val standaloneItem = sampleCI("watch-101")
        val r1 = client.markCIFailuresSeen(profile = standaloneProfile, items = listOf(standaloneItem))
        assertEquals(AttentionCIMarkSeenOutcome.Marked(1), r1)
        val req1 = recorded.last()
        assertEquals("POST", req1.method)
        assertTrue(req1.url.endsWith("/api/ci/agent-builds/seen"))
        assertEquals("""{"ids":["watch-101"]}""", req1.body?.toString(Charsets.UTF_8))

        val r2 = client.markCIFailuresSeen(profile = standaloneProfile, items = null)
        assertEquals(AttentionCIMarkSeenOutcome.Marked(1), r2)
        assertEquals("{}", recorded.last().body?.toString(Charsets.UTF_8))

        val hubItem = AttentionCIFailureItem(
            watchId = "watch-202",
            hostId = "dev01",
            hostLabel = "dev01",
            repoName = "pocketagent",
            branch = "master",
            chatTitle = "Hub build",
            chatRoute = "#/h/dev01/s/s2",
        )
        val r3 = client.markCIFailuresSeen(profile = hubProfile, items = listOf(hubItem))
        assertEquals(AttentionCIMarkSeenOutcome.Marked(1), r3)
        val req3 = recorded.last()
        assertEquals("POST", req3.method)
        assertTrue(req3.url.endsWith("/api/hub/ci/agent-builds/seen"))
        assertEquals("""{"items":[{"hostId":"dev01","id":"watch-202"}]}""", req3.body?.toString(Charsets.UTF_8))

        val r4 = client.markCIFailuresSeen(profile = hubProfile, items = null)
        assertEquals(AttentionCIMarkSeenOutcome.Marked(1), r4)
        assertTrue(recorded.last().url.endsWith("/api/hub/ci/agent-builds/seen"))
        assertEquals("{}", recorded.last().body?.toString(Charsets.UTF_8))

        // HTTP 401 -> NeedsReauth
        val unauthClient = AttentionInboxClient(
            transport = object : HttpTransport {
                override suspend fun execute(request: HttpRequest) = HttpResponse(401, ByteArray(0))
            },
            cookieHeaderProvider = { "pocketagent_sid=expired" },
        )
        assertEquals(
            AttentionCIMarkSeenOutcome.NeedsReauth,
            unauthClient.markCIFailuresSeen(profile = standaloneProfile, items = listOf(standaloneItem)),
        )
    }

    @Test
    fun storeDismissAndClearAllCiFailuresRespectLockBadgeCountAndReauth() = runTest {
        val seenCalls = CopyOnWriteArrayList<List<String>?>()
        var nextOutcome: AttentionCIMarkSeenOutcome = AttentionCIMarkSeenOutcome.Marked(1)
        val ci1 = sampleCI("w1")
        val ci2 = sampleCI("w2")
        val service = FakeInboxService(
            onFetch = { AttentionInboxSnapshot(ciFailures = listOf(ci1, ci2)) },
            onMarkSeen = { _, items ->
                seenCalls.add(items?.map { it.watchId })
                nextOutcome
            },
        )
        val store = AttentionInboxStore(service)
        store.refresh(profile = standaloneProfile)
        assertEquals(2, store.current.ciFailures.size)
        assertEquals(2, store.current.totalBadgeCount)

        // Single dismiss removes item and decrements badge count
        assertEquals(AttentionCIMarkSeenOutcome.Marked(1), store.dismissCIFailure(ci1.id, standaloneProfile))
        assertEquals(listOf("w2"), store.current.ciFailures.map { it.watchId })
        assertEquals(1, store.current.totalBadgeCount)
        assertEquals(listOf("w1"), seenCalls.last())

        // Locked refuses without calling service
        store.setLocked(true)
        assertEquals(AttentionCIMarkSeenOutcome.DeniedWhileLocked, store.dismissCIFailure(ci2.id, standaloneProfile))
        assertEquals(AttentionCIMarkSeenOutcome.DeniedWhileLocked, store.clearAllCIFailures(standaloneProfile))

        // Clear all sends null items (`{}`) and empties list
        store.setLocked(false)
        store.refresh(profile = standaloneProfile)
        assertEquals(AttentionCIMarkSeenOutcome.Marked(1), store.clearAllCIFailures(standaloneProfile))
        assertTrue(store.current.ciFailures.isEmpty())
        assertEquals(0, store.current.totalBadgeCount)
        assertNull(seenCalls.last())

        // 401/403 wipes state and flips isAuthenticated = false
        store.refresh(profile = standaloneProfile)
        nextOutcome = AttentionCIMarkSeenOutcome.NeedsReauth
        assertEquals(AttentionCIMarkSeenOutcome.NeedsReauth, store.dismissCIFailure(ci1.id, standaloneProfile))
        assertFalse(store.current.isAuthenticated)
        assertTrue(store.current.ciFailures.isEmpty())
    }

    private fun jsonResponse(body: String, code: Int = 200): HttpResponse = HttpResponse(
        statusCode = code,
        body = body.toByteArray(Charsets.UTF_8),
        headers = mapOf("Content-Type" to "application/json"),
    )

    private fun sampleApproval(approvalId: String) = AttentionApprovalItem(
        approvalId = approvalId,
        sessionId = "sess-1",
        agentKind = NativeApprovalAgentKind.CODING,
        title = "Refactor build",
        route = "#/s/sess-1",
    )

    private fun sampleCI(watchId: String) = AttentionCIFailureItem(
        watchId = watchId,
        repoName = "pocketagent",
        branch = "main",
        buildKey = "PA-12",
        chatTitle = "Fix tests",
        chatRoute = "#/s/sess-1",
    )

    private fun sampleDigest() = AttentionDigestDocument(
        vaultId = "v1",
        vaultName = "Notes",
        path = "inbox/digest-2026-12-26.md",
        version = "v12345678",
        route = "#/notes/v1/inbox/digest-2026-12-26.md",
        items = listOf(AttentionDigestCheckboxItem(line = 2, checked = false, label = "Review PR")),
    )

    private class FakeInboxService(
        private val onFetch: suspend () -> AttentionInboxSnapshot = { AttentionInboxSnapshot() },
        private val onApprove: suspend (ServerProfile, AttentionApprovalItem, AttentionApprovalDecision) -> AttentionApprovalActionOutcome = { _, item, dec ->
            AttentionApprovalActionOutcome.Resolved(item.approvalId ?: "", dec)
        },
        private val onSendCI: suspend (ServerProfile, AttentionCIFailureItem) -> AttentionCISendOutcome = { _, item ->
            AttentionCISendOutcome.Sent(item.watchId, "sent", item.chatRoute)
        },
        private val onMarkSeen: suspend (ServerProfile, List<AttentionCIFailureItem>?) -> AttentionCIMarkSeenOutcome = { _, items ->
            AttentionCIMarkSeenOutcome.Marked(items?.size ?: 0)
        },
        private val onToggle: suspend (ServerProfile, AttentionDigestDocument, Int) -> AttentionDigestToggleOutcome = { _, _, line ->
            AttentionDigestToggleOutcome.Toggled(line, true, "v99999999")
        },
    ) : AttentionInboxService {
        override suspend fun fetchSnapshot(
            profile: ServerProfile,
            activeHostId: String?,
            asOfDate: String,
        ): AttentionInboxSnapshot = onFetch()

        override suspend fun submitApprovalDecision(
            profile: ServerProfile,
            item: AttentionApprovalItem,
            decision: AttentionApprovalDecision,
        ): AttentionApprovalActionOutcome = onApprove(profile, item, decision)

        override suspend fun sendCIFailureToAgent(
            profile: ServerProfile,
            item: AttentionCIFailureItem,
        ): AttentionCISendOutcome = onSendCI(profile, item)

        override suspend fun markCIFailuresSeen(
            profile: ServerProfile,
            items: List<AttentionCIFailureItem>?,
        ): AttentionCIMarkSeenOutcome = onMarkSeen(profile, items)

        override suspend fun toggleDigestCheckbox(
            profile: ServerProfile,
            digest: AttentionDigestDocument,
            line: Int,
        ): AttentionDigestToggleOutcome = onToggle(profile, digest, line)
    }
}
