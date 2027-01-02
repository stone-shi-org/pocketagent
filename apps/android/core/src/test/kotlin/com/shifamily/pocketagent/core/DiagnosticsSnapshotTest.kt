package com.shifamily.pocketagent.core

import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class DiagnosticsSnapshotTest {

    @get:Rule
    val tempFolder = TemporaryFolder()

    private val fullHexToken = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff"

    @Test
    fun formattedSanitizedReportIncludesAllRequiredSectionsAndMetrics() {
        val capturedAt = 1_766_700_000_000L
        val checkedAt = 1_766_699_950_000L
        val syncedAt = 1_766_699_000_000L
        val prefetchedAt = 1_766_699_500_000L

        val snapshot = DiagnosticsSnapshot(
            connectivity = DiagnosticsConnectivitySnapshot(
                // Deliberately include userinfo, path, query secret, and fragment to verify origin-only stripping.
                serverOrigin = "https://admin:supersecret@hub.example.com:8788/api/sessions?token=pah_leakme#/s/private-note",
                serverMode = ServerKind.HUB,
                lastHealthLatencyMs = 38,
                lastHealthCheckedAtEpochMs = checkedAt,
                lastHealthStatus = DiagnosticsHealthStatus.Healthy,
                serverVersion = "0.4.2",
                appVersion = "0.1.0",
                networkState = DiagnosticsNetworkState.from(isOnline = true, interfaceType = NetworkInterfaceType.VPN),
                reconnectCount = 3,
            ),
            device = DiagnosticsDeviceSnapshot(
                webViewVersion = "134.0.6998.135",
                webViewPackage = "com.google.android.webview",
                androidApiLevel = 36,
                androidRelease = "16",
                posture = DeviceLayoutKind.FOLD_HALF_OPENED_TABLETOP,
                windowWidthDp = 840,
                windowHeightDp = 720,
                isInMultiWindowMode = true,
                isExternalDisplay = false,
                isDeXMode = false,
            ),
            cache = DiagnosticsCacheSnapshot(
                okHttpCacheDiskUsageBytes = 12L * 1024L * 1024L,
                okHttpCacheDiskCapacityBytes = 100L * 1024L * 1024L,
                webViewCacheDiskUsageBytes = 4L * 1024L * 1024L,
                cacheHitCount = 19L,
                assetPrefetchStatus = AssetPrefetchRunStatus.Completed(
                    warmedCount = 14,
                    cacheHitCount = 9,
                    failedCount = 0,
                    finishedAtEpochMs = prefetchedAt,
                ),
                pendingCaptureCount = 2,
                failedCaptureCount = 1,
                otherServersCaptureCount = 3,
                detachedCaptureCount = 1,
                offlineNotesEnabled = true,
                offlineNotesCount = 7,
                offlineNotesBytes = 98_304L,
                pendingStudySyncCount = 2,
            ),
            push = DiagnosticsPushSnapshot(
                notificationAuthorization = DiagnosticsNotificationAuthStatus.AUTHORIZED,
                liveConnectionEnabled = true,
                liveConnectionStatus = LiveConnectionStatus.CONNECTED,
                pluggablePushState = DiagnosticsPluggablePushState.Registered,
                rawOrPrefixedToken = fullHexToken,
                lastRegisteredAtEpochMs = syncedAt,
                activeLiveUpdateCount = 2,
                canPostPromotedLiveUpdates = true,
            ),
            capabilities = DiagnosticsCapabilitiesSnapshot(
                haptics = true,
                multiWindow = true,
                pencilKit = true,
                documentScanner = true,
                liveTextScanner = true,
                quickLook = true,
                liveActivities = true,
                pipStatusMonitor = true,
            ),
            capturedAtEpochMs = capturedAt,
        )

        assertEquals("https://hub.example.com:8788", snapshot.connectivity.serverOrigin)
        assertEquals("00112233…", snapshot.push.tokenPrefix)
        assertEquals("134.0.6998.135", snapshot.device.webViewVersion)
        assertEquals("API 36 (Android 16)", snapshot.device.androidVersionLabel)
        assertEquals("Foldable (Tabletop)", snapshot.device.postureDisplayLabel)

        val report = snapshot.formattedSanitizedReport()

        assertTrue(report.contains("[Connectivity & Server]"))
        assertTrue(report.contains("Server Origin: https://hub.example.com:8788"))
        assertTrue(report.contains("Server Mode: PocketAgent Hub"))
        assertTrue(report.contains("Last /health Latency: 38 ms"))
        assertTrue(report.contains("Server Version: 0.4.2"))
        assertTrue(report.contains("App Version: 0.1.0"))
        assertTrue(report.contains("Network State: VPN/Tailscale"))
        assertTrue(report.contains("Reconnect Counter: 3"))

        assertTrue(report.contains("[Device & WebView]"))
        assertTrue(report.contains("Chromium WebView: 134.0.6998.135"))
        assertTrue(report.contains("Android Version: API 36 (Android 16)"))
        assertTrue(report.contains("Form Factor & Posture: Foldable (Tabletop) (840x720 dp, multi-window)"))

        assertTrue(report.contains("[Cache & Offline]"))
        assertTrue(report.contains("Static Asset Cache: 12.0 MB / 100.0 MB"))
        assertTrue(report.contains("WebView Disk Cache: 4.0 MB"))
        assertTrue(report.contains("Prefetch Cache Hits (This Launch): 19"))
        assertTrue(report.contains("Asset Prefetcher: Warmed 14 (9 cached, 0 failed)"))
        assertTrue(report.contains("Offline Capture Queue (Active Server): 2 pending, 1 failed (3 on other servers, 1 detached)"))
        assertTrue(report.contains("Offline Notes Cache: Enabled (7 notes, 96.0 KB, 2 study sync pending)"))

        assertTrue(report.contains("[Push & Capabilities]"))
        assertTrue(report.contains("Notifications: Authorized"))
        assertTrue(report.contains("Push Transport: Background SSE (Connected) · FCM/UnifiedPush (Registered)"))
        assertTrue(report.contains("Push Token Prefix: 00112233…"))
        assertTrue(report.contains("Active Live Updates: 2"))
        assertTrue(report.contains("Promoted Live Updates: Enabled"))
        assertTrue(report.contains("Capabilities: haptics=on, multiWindow=on, pencilKit=on, documentScanner=on, liveTextScanner=on, quickLook=on, liveActivities=on, pipStatusMonitor=on"))

        // Verify stripped URL credentials/paths/queries and full push token NEVER appear.
        assertFalse(report.contains("admin"))
        assertFalse(report.contains("supersecret"))
        assertFalse(report.contains("pah_leakme"))
        assertFalse(report.contains("private-note"))
        assertFalse(report.contains(fullHexToken))
        assertFalse(report.contains("445566778899aabb"))
        assertFalse(DiagnosticsSanitizer.containsSensitivePattern(report))
        assertFalse(DiagnosticsSanitizer.containsDisallowedPathOrUrl(report))
    }

    @Test
    fun secretLeakRegressionRedactsCookiesBearerPrefixesPathsAndPrompts() {
        val fakeCookie = "pocketagent_sid=s3cr3tCook1eValu3XYZ1234567890"
        val fakeHubCookie = "pocketagent_hub_sid=hubCook1eSecret987654321"
        val fakeAuthHeader = "Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c"
        val fakeHostCred = "pah_0123456789abcdef0123456789abcdef"
        val fakeMcpToken = "pam_99887766554433221100ffeeddccbbaa"
        val fakeApiKey = "sk-proj-abc123456789xyz987654"
        val fakeLinuxPath = "/data/user/0/com.shifamily.pocketagent/no_backup/server_store.enc"
        val fakeHomePath = "/home/stoneshi/.ssh/id_rsa"
        val fakeNoteBody = "# Confidential Architecture Note\nSecret roadmap body"
        val fakePrompt = "User prompt: summarize my private banking details"
        val fakeShell = "Please run rm -rf /tmp/secret && cat ~/.ssh/id_rsa"

        data class DirtyCase(
            val label: String,
            val snapshot: DiagnosticsSnapshot,
            val forbidden: List<String>,
        )

        val cases = listOf(
            DirtyCase(
                label = "cookiesAndBearerAndCreds",
                snapshot = DiagnosticsSnapshot(
                    connectivity = DiagnosticsConnectivitySnapshot(
                        serverOrigin = "https://user:pass123@pa.example.com/notes/secret.md?cookie=$fakeCookie",
                        serverMode = ServerKind.STANDALONE,
                        lastHealthStatus = DiagnosticsHealthStatus.Failed(fakeAuthHeader),
                        serverVersion = fakeHostCred,
                        appVersion = fakeCookie,
                        networkState = DiagnosticsNetworkState.WIFI,
                        reconnectCount = 1,
                    ),
                    device = DiagnosticsDeviceSnapshot(
                        webViewVersion = fakeApiKey,
                        webViewPackage = "/data/app/evil",
                        androidApiLevel = 35,
                        androidRelease = fakeHubCookie,
                    ),
                    push = DiagnosticsPushSnapshot(
                        notificationAuthorization = DiagnosticsNotificationAuthStatus.DENIED,
                        pluggablePushState = DiagnosticsPluggablePushState.Failed("Cookie: $fakeHubCookie"),
                        rawOrPrefixedToken = fakeMcpToken,
                    ),
                ),
                forbidden = listOf(
                    "pass123",
                    "secret.md",
                    fakeCookie,
                    fakeHubCookie,
                    fakeAuthHeader,
                    "Bearer",
                    "Authorization",
                    "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
                    fakeHostCred,
                    fakeMcpToken,
                    fakeApiKey,
                    "pocketagent_sid",
                    "pocketagent_hub_sid",
                    "/data/app/evil",
                ),
            ),
            DirtyCase(
                label = "filesystemPathsPromptsAndNoteContent",
                snapshot = DiagnosticsSnapshot(
                    connectivity = DiagnosticsConnectivitySnapshot(
                        serverOrigin = "http://192.168.1.50:8787/api/notes/private?q=secret",
                        serverMode = ServerKind.STANDALONE,
                        lastHealthStatus = DiagnosticsHealthStatus.Failed("Read error at $fakeLinuxPath"),
                        serverVersion = "0.1.0",
                        appVersion = "0.1.0",
                        networkState = DiagnosticsNetworkState.CELLULAR,
                        reconnectCount = 0,
                    ),
                    push = DiagnosticsPushSnapshot(
                        notificationAuthorization = DiagnosticsNotificationAuthStatus.AUTHORIZED,
                        pluggablePushState = DiagnosticsPluggablePushState.Failed(fakePrompt),
                        rawOrPrefixedToken = fullHexToken,
                    ),
                ),
                forbidden = listOf(
                    "/api/notes/private",
                    "q=secret",
                    fakeLinuxPath,
                    "server_store.enc",
                    fakePrompt,
                    "banking details",
                    fullHexToken,
                    "445566778899aabbccddeeff",
                ),
            ),
            DirtyCase(
                label = "multilineNoteAndShellCommand",
                snapshot = DiagnosticsSnapshot(
                    connectivity = DiagnosticsConnectivitySnapshot(
                        serverOrigin = "https://pa.example.com",
                        serverMode = ServerKind.STANDALONE,
                        lastHealthStatus = DiagnosticsHealthStatus.Failed(fakeNoteBody),
                    ),
                    push = DiagnosticsPushSnapshot(
                        pluggablePushState = DiagnosticsPluggablePushState.Failed("$fakeShell $fakeHomePath"),
                    ),
                ),
                forbidden = listOf(
                    "Confidential Architecture Note",
                    "Secret roadmap body",
                    "rm -rf",
                    "id_rsa",
                    fakeHomePath,
                ),
            ),
        )

        for (c in cases) {
            val report = c.snapshot.formattedSanitizedReport()
            for (secret in c.forbidden) {
                assertFalse(
                    "Case '${c.label}' leaked forbidden substring '$secret' in report:\n$report",
                    report.contains(secret),
                )
            }
            assertFalse(
                "Case '${c.label}' still matched sensitive pattern in report:\n$report",
                DiagnosticsSanitizer.containsSensitivePattern(report),
            )
            assertFalse(
                "Case '${c.label}' still matched disallowed path/URL in report:\n$report",
                DiagnosticsSanitizer.containsDisallowedPathOrUrl(report),
            )
        }

        // Direct post-hoc scrubber verification for raw headers, cookies, paths, PEMs, and credentials.
        val syntheticDirtyReport = """
            PocketAgent Diagnostics (Redacted)
            Header: Authorization: Bearer super-secret-jwt-value
            Cookie: pocketagent_sid=abc123456789
            Set-Cookie: pocketagent_hub_sid=xyz987654321; HttpOnly
            Token: $fullHexToken
            Cred: pah_secretvalue1234567890
            Key: -----BEGIN PRIVATE KEY-----
            Path: /data/homes/stoneshi/src/secret.md
            UrlPath: https://pa.example.com/api/sessions?token=abc
            Safe Line: App Version: 0.1.0
        """.trimIndent()
        val scrubbed = DiagnosticsSanitizer.scrubReportText(syntheticDirtyReport)
        assertTrue(scrubbed.contains("Safe Line: App Version: 0.1.0"))
        assertFalse(scrubbed.contains("super-secret-jwt-value"))
        assertFalse(scrubbed.contains("pocketagent_sid"))
        assertFalse(scrubbed.contains("pocketagent_hub_sid"))
        assertFalse(scrubbed.contains(fullHexToken))
        assertFalse(scrubbed.contains("pah_secretvalue"))
        assertFalse(scrubbed.contains("BEGIN PRIVATE KEY"))
        assertFalse(scrubbed.contains("/data/homes/"))
        assertFalse(scrubbed.contains("/api/sessions"))
        assertFalse(DiagnosticsSanitizer.containsSensitivePattern(scrubbed))
        assertFalse(DiagnosticsSanitizer.containsDisallowedPathOrUrl(scrubbed))
    }

    @Test
    fun sanitizerOriginOnlyTokenPrefixWebViewUaAndBoundarySafeHostnames() {
        // Origin-only stripping
        assertEquals(
            "https://hub.example.com",
            DiagnosticsSanitizer.originOnly("https://HUB.EXAMPLE.COM:443/api/notes/secret?a=1#frag"),
        )
        assertEquals(
            "http://100.64.0.10:8787",
            DiagnosticsSanitizer.originOnly("http://100.64.0.10:8787/h/homesrv/s/123"),
        )
        assertEquals(
            "http://192.168.1.5",
            DiagnosticsSanitizer.originOnly("http://192.168.1.5:80/foo"),
        )
        assertNull(DiagnosticsSanitizer.originOnly("javascript:alert(1)"))
        assertNull(DiagnosticsSanitizer.originOnly("file:///etc/passwd"))
        assertNull(DiagnosticsSanitizer.originOnly(null))

        // Token prefix validation (8-hex only)
        assertEquals("00112233…", DiagnosticsSanitizer.redactedTokenPrefix(fullHexToken.uppercase()))
        assertEquals("a1b2c3d4…", DiagnosticsSanitizer.redactedTokenPrefix("a1b2c3d4…"))
        assertEquals("a1b2c3d4…", DiagnosticsSanitizer.redactedTokenPrefix("A1B2C3D4..."))
        assertNull(DiagnosticsSanitizer.redactedTokenPrefix("pah_0123456789abcdef0123456789abcdef"))
        assertNull(DiagnosticsSanitizer.redactedTokenPrefix("pocketagent_sid=deadbeef"))
        assertNull(DiagnosticsSanitizer.redactedTokenPrefix("short"))
        assertNull(DiagnosticsSanitizer.redactedTokenPrefix("001122334455…"))

        // Non-hex FCM token hashes deterministically to 8-hex + ellipsis without echoing token chars
        val fcmToken = "dK9xYzAbCdEfGhIjKlMnOpQrStUvWxYz:APA91bFakeRegistrationTokenValue0123456789"
        val hashed = DiagnosticsSanitizer.sha256PrefixHex(fcmToken)
        assertNotNull(hashed)
        assertTrue("Expected 8-hex + ellipsis, got $hashed", Regex("^[0-9a-f]{8}…$").matches(hashed!!))
        assertEquals(hashed, DiagnosticsSanitizer.redactedTokenPrefix(hashed))
        assertFalse(hashed.contains("APA91b"))
        assertNull(DiagnosticsSanitizer.sha256PrefixHex("pah_0123456789abcdef0123456789abcdef"))

        // Chromium User-Agent version extraction
        val ua = "Mozilla/5.0 (Linux; Android 16; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/134.0.6998.135 Mobile Safari/537.36"
        assertEquals("134.0.6998.135", DiagnosticsSanitizer.extractChromiumVersionFromUserAgent(ua))

        // Boundary-anchored secret detection preserves safe hostnames like desk-host.local
        val safeHostOrigins = listOf(
            "https://desk-host.local:8787",
            "https://task-runner.tailnet.ts.net",
            "http://disk-01.local:8788",
            "https://mask-box.example.com",
            "https://sk-box.local:8787",
        )
        for (origin in safeHostOrigins) {
            assertFalse("Safe origin '$origin' must not trigger secret redaction", DiagnosticsSanitizer.containsSensitivePattern(origin))
            assertFalse("Safe origin '$origin' must not trigger path redaction", DiagnosticsSanitizer.containsDisallowedPathOrUrl(origin))
            val snap = DiagnosticsSnapshot(
                connectivity = DiagnosticsConnectivitySnapshot(
                    serverOrigin = origin,
                    serverMode = ServerKind.STANDALONE,
                    serverVersion = "0.1.0",
                    appVersion = "0.1.0",
                    networkState = DiagnosticsNetworkState.WIFI,
                ),
            )
            assertTrue(snap.formattedSanitizedReport().contains("Server Origin: $origin"))
        }

        // Real sk-... tokens MUST still be redacted
        for (sample in listOf(
            "sk-1234567890abcdef",
            "sk-proj-abc123456789xyz",
            "sk-ant-api03-abcdef123456",
            "Error using key sk-live-9876543210abcd",
        )) {
            assertTrue("Expected '$sample' to be detected", DiagnosticsSanitizer.containsSensitivePattern(sample))
            val scrubbed = DiagnosticsSanitizer.scrubReportText("Detail: $sample")
            assertEquals("Detail: [redacted]", scrubbed)
        }
    }

    @Test
    fun appLockPolicyDeniesDiagnosticsWhileLockedAndHealthProbeRecordsLatency() = runTest {
        assertFalse(AppLockPolicy.allowsDiagnosticsPresentation(isLocked = true))
        assertTrue(AppLockPolicy.allowsDiagnosticsPresentation(isLocked = false))

        var fakeNow = 1_000L
        val transport = object : HttpTransport {
            override suspend fun execute(request: HttpRequest): HttpResponse {
                if (request.url.endsWith("/health")) {
                    fakeNow += 42L
                    return HttpResponse(
                        200,
                        """{"status":"ok","version":"0.5.0","protocol":{"min":1,"max":3},"uptimeSeconds":12}""".toByteArray(),
                    )
                }
                return HttpResponse(404, "{}".toByteArray())
            }
        }
        val result = HealthProbeClient(transport = transport, clockMs = { fakeNow })
            .probe("https://pa.example.com")
        assertTrue(result is HealthProbeResult.Success)
        assertEquals(42, (result as HealthProbeResult.Success).value.latencyMs)
    }

    @Test
    fun scopedCaptureQueueCountsMatchActiveServerAndIsolateOtherServers() {
        val store = OfflineCaptureQueueStore(queueDir = tempFolder.newFolder("diag-scoped-queue"))
        val serverA = "srv-a"
        val serverB = "srv-b"

        assertTrue(
            store.enqueue(
                CaptureDraft(
                    profileId = serverB,
                    vaultId = "v1",
                    destination = CaptureDestination.DAILY_NOTE,
                    text = "Note 1 for B",
                ),
            ) is EnqueueCaptureResult.Enqueued,
        )
        assertTrue(
            store.enqueue(
                CaptureDraft(
                    profileId = serverB,
                    vaultId = "v1",
                    destination = CaptureDestination.INBOX_NOTE,
                    text = "Note 2 for B",
                ),
            ) is EnqueueCaptureResult.Enqueued,
        )

        val countsA = store.scopedCounts(activeProfileId = serverA)
        assertEquals(0, countsA.activePending)
        assertEquals(0, countsA.activeFailed)
        assertEquals(0, countsA.activeTotal)
        assertEquals(2, countsA.otherServersTotal)

        // Discarding active server A leaves server B's queued captures untouched.
        store.removeAll(serverA)
        assertEquals(2, store.scopedCounts(activeProfileId = serverB).activeTotal)
    }

    @Test
    fun sanitizeVersionPreservesFormattedBuildVersionAndRejectsProse() {
        val validSamples = listOf(
            "0.1.0 (c658852 · 2027-01-01 15:44 UTC)",
            "0.1.0 (c658852 · 2027-01-01 07:44 PST)",
            "0.1.0 (c658852 · 2027-07-01 08:44 PDT)",
            "0.1.0 (c658852 · 2027-01-02 00:44 JST)",
            "0.1.0 (c658852 · 2027-01-02 00:44 GMT+9)",
            "0.1.0 (c658852 · 2027-01-01 21:14 GMT+5:30)",
            "0.1.0 (c658852 · 2027-01-01 07:44 GMT-08:00)",
            "0.1.0 (c658852 · 2027-01-01 07:44 -08:00)",
            "0.1.0 (dev)",
            "1.2.3-rc.1+42",
        )
        for (sample in validSamples) {
            assertEquals(
                "Expected formatted build version '$sample' to be preserved",
                sample,
                DiagnosticsSanitizer.sanitizeVersion(sample),
            )
        }

        // Prose, filesystem paths, and credentials must remain rejected.
        assertNull(DiagnosticsSanitizer.sanitizeVersion("0.1.0 (User prompt: secret)"))
        assertNull(DiagnosticsSanitizer.sanitizeVersion("0.1.0 (pah_0123456789abcdef)"))
        assertNull(DiagnosticsSanitizer.sanitizeVersion("User prompt: hello"))
        assertNull(DiagnosticsSanitizer.sanitizeVersion("0.1.0 (c658852 · /etc/passwd)"))
        assertNull(DiagnosticsSanitizer.sanitizeVersion("0.1.0 (c658852 · 2027-01-01 07:44 Bearer secret)"))

        val formatted = "0.1.0 (c658852 · 2027-01-01 07:44 PST)"
        val snapshot = DiagnosticsSnapshot(
            connectivity = DiagnosticsConnectivitySnapshot(
                serverOrigin = "https://pa.example.com",
                serverMode = ServerKind.STANDALONE,
                serverVersion = "0.1.0+c658852",
                appVersion = formatted,
                networkState = DiagnosticsNetworkState.WIFI,
            ),
        )
        assertEquals(formatted, snapshot.connectivity.appVersion)
        val report = snapshot.formattedSanitizedReport()
        assertTrue(report.contains("App Version: $formatted"))
        assertFalse(DiagnosticsSanitizer.containsSensitivePattern(report))
        assertFalse(DiagnosticsSanitizer.containsDisallowedPathOrUrl(report))
    }
}
