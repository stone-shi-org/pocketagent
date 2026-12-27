package com.shifamily.pocketagent.core

import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class QRPairingTest {

    // ---- 1. Strict Zero-Secret QR Parsing ----

    @Test
    fun parsesValidZeroSecretPairingUrisAndNormalizesOrigins() {
        val httpsResult = QRPairingParser.parse(
            "pocketagent://pair?url=https%3A%2F%2FHub.Example.COM%3A443%2F&name=Home%20Hub",
        )
        assertTrue(httpsResult is QRPairingParseResult.Success)
        val httpsPayload = (httpsResult as QRPairingParseResult.Success).payload
        assertEquals("https://hub.example.com", httpsPayload.normalizedUrlString)
        assertEquals("Home Hub", httpsPayload.name)

        val lanHttpResult = QRPairingParser.parse(
            "pocketagent://pair?url=http%3A%2F%2F192.168.1.50%3A8787",
        )
        assertTrue(lanHttpResult is QRPairingParseResult.Success)
        val lanPayload = (lanHttpResult as QRPairingParseResult.Success).payload
        assertEquals("http://192.168.1.50:8787", lanPayload.normalizedUrlString)
        assertNull(lanPayload.name)
    }

    @Test
    fun rejectsNonHttpSchemesUserinfoFragmentsPathsAndSecrets() {
        // Non-pocketagent scheme
        assertEquals(
            QRPairingParseResult.Failure(QRPairingError.InvalidScheme),
            QRPairingParser.parse("https://hub.example.com/pair"),
        )
        // Wrong host
        assertEquals(
            QRPairingParseResult.Failure(QRPairingError.InvalidHost),
            QRPairingParser.parse("pocketagent://connect?url=https%3A%2F%2Fhub.example.com"),
        )
        // Embedded credentials in outer URI or inner URL
        assertEquals(
            QRPairingParseResult.Failure(QRPairingError.EmbeddedCredentials),
            QRPairingParser.parse("pocketagent://user:pass@pair?url=https%3A%2F%2Fhub.example.com"),
        )
        assertEquals(
            QRPairingParseResult.Failure(QRPairingError.EmbeddedCredentials),
            QRPairingParser.parse("pocketagent://pair?url=https%3A%2F%2Fadmin%3Asecret%40hub.example.com"),
        )
        // Fragment / token fragment
        assertEquals(
            QRPairingParseResult.Failure(QRPairingError.FragmentNotAllowed),
            QRPairingParser.parse("pocketagent://pair?url=https%3A%2F%2Fhub.example.com#token=abc123"),
        )
        // Non-http(s) inner scheme
        val jsResult = QRPairingParser.parse("pocketagent://pair?url=javascript%3Aalert(1)")
        assertTrue(jsResult is QRPairingParseResult.Failure)
        assertTrue((jsResult as QRPairingParseResult.Failure).error is QRPairingError.InvalidUrl)

        val fileResult = QRPairingParser.parse("pocketagent://pair?url=file%3A%2F%2F%2Fetc%2Fpasswd")
        assertTrue(fileResult is QRPairingParseResult.Failure)

        // Sub-path inside url (non-origin)
        assertEquals(
            QRPairingParseResult.Failure(QRPairingError.NonOriginUrl),
            QRPairingParser.parse("pocketagent://pair?url=https%3A%2F%2Fhub.example.com%2Fapi%2Fauth"),
        )

        // Secret query parameter keys
        val secretKeys = listOf(
            "token", "secret", "auth", "cookie", "sid", "pocketagent_sid",
            "pocketagent_hub_sid", "password", "apikey", "device_secret", "user_code", "master_token",
        )
        for (key in secretKeys) {
            val res = QRPairingParser.parse(
                "pocketagent://pair?url=https%3A%2F%2Fhub.example.com&$key=supersecretvalue123",
            )
            assertEquals("Expected SecretDetected for key=$key", QRPairingParseResult.Failure(QRPairingError.SecretDetected), res)
        }

        // Disallowed arbitrary query key
        val extraParam = QRPairingParser.parse(
            "pocketagent://pair?url=https%3A%2F%2Fhub.example.com&redirect=https%3A%2F%2Fevil.test",
        )
        assertTrue(extraParam is QRPairingParseResult.Failure)
        assertTrue((extraParam as QRPairingParseResult.Failure).error is QRPairingError.DisallowedQueryParameter)

        // Duplicate query parameter
        val dupParam = QRPairingParser.parse(
            "pocketagent://pair?url=https%3A%2F%2Fhub.example.com&url=https%3A%2F%2Fevil.test",
        )
        assertTrue(dupParam is QRPairingParseResult.Failure)
        assertTrue((dupParam as QRPairingParseResult.Failure).error is QRPairingError.DuplicateQueryParameter)

        // Secret patterns embedded inside `name`
        assertEquals(
            QRPairingParseResult.Failure(QRPairingError.SecretDetected),
            QRPairingParser.parse("pocketagent://pair?url=https%3A%2F%2Fhub.example.com&name=pah_abcdef1234567890"),
        )
        assertEquals(
            QRPairingParseResult.Failure(QRPairingError.SecretDetected),
            QRPairingParser.parse("pocketagent://pair?url=https%3A%2F%2Fhub.example.com&name=Bearer%20tok_secret_value"),
        )
        assertEquals(
            QRPairingParseResult.Failure(QRPairingError.SecretDetected),
            QRPairingParser.parse("pocketagent://pair?url=https%3A%2F%2Fhub.example.com&name=pocketagent_sid%3Dxyz"),
        )

        // PocketAgentDeepLink.parse delegates to QRPairingParser and rejects the same payloads
        assertNull(PocketAgentDeepLink.parse("pocketagent://pair?url=https%3A%2F%2Fhub.example.com#token=123"))
        assertNull(PocketAgentDeepLink.parse("pocketagent://pair?url=https%3A%2F%2Fhub.example.com&name=pah_123456789012"))
        val validDeepLink = PocketAgentDeepLink.parse("pocketagent://pair?url=https%3A%2F%2Fhub.example.com&name=Home")
        assertEquals(PocketAgentDeepLink.PairServer("https://hub.example.com", "Home"), validDeepLink)
    }

    // ---- 2. Cookie Extraction & PA-224 Device Auth Client ----

    @Test
    fun cookieExtractorExtractsSameOriginSessionCookiesAndDetectsSecureOverHttp() {
        val httpGuard = OriginGuard.fromUrlString("http://192.168.1.50:8787")!!
        val responseWithMultiple = HttpResponse(
            statusCode = 200,
            body = ByteArray(0),
            multiHeaders = mapOf(
                "Set-Cookie" to listOf(
                    "other_cookie=ignored; Path=/; HttpOnly",
                    "pocketagent_sid=session_abc123; Path=/; HttpOnly; SameSite=Lax; Max-Age=3600",
                    "pocketagent_hub_sid=wrong_domain; Domain=evil.example.com; Path=/; HttpOnly",
                ),
            ),
        )
        val extracted = DeviceAuthCookieExtractor.extract(
            response = responseWithMultiple,
            requestUrl = "http://192.168.1.50:8787/api/auth/device/poll",
            originGuard = httpGuard,
            nowEpochMs = 1_700_000_000_000L,
        )
        assertFalse(extracted.secureCookieOverPlainHttp)
        assertEquals(1, extracted.cookies.size)
        assertEquals("pocketagent_sid", extracted.cookies.first().name)
        assertEquals("session_abc123", extracted.cookies.first().value)
        assertTrue(extracted.cookies.first().isHttpOnly)
        assertTrue(extracted.cookies.first().toSetCookieHeaderValue().contains("HttpOnly"))

        val secureOverHttp = HttpResponse(
            statusCode = 200,
            body = ByteArray(0),
            multiHeaders = mapOf(
                "Set-Cookie" to listOf("pocketagent_sid=sec_val; Path=/; Secure; HttpOnly; SameSite=Lax"),
            ),
        )
        val flagged = DeviceAuthCookieExtractor.extract(
            response = secureOverHttp,
            requestUrl = "http://192.168.1.50:8787/api/auth/device/poll",
            originGuard = httpGuard,
        )
        assertTrue(flagged.secureCookieOverPlainHttp)
    }

    @Test
    fun deviceAuthClientDrivesStartAndPollThroughPendingAndApproved() = runTest {
        var pollCount = 0
        val transport = object : HttpTransport {
            override suspend fun execute(request: HttpRequest): HttpResponse {
                // Native PA-224 requests omit Origin header
                assertNull(request.headers["Origin"])
                return when {
                    request.url == "https://hub.example.com/api/auth/device/start" -> HttpResponse(
                        statusCode = 200,
                        body = """{"userCode":"K7M2-P9QW","deviceSecret":"dev_secret_1","expiresAt":1700000300000,"pollIntervalMs":2000}""".toByteArray(),
                    )

                    request.url == "https://hub.example.com/api/auth/device/poll" -> {
                        pollCount += 1
                        if (pollCount == 1) {
                            HttpResponse(
                                statusCode = 200,
                                body = """{"status":"pending","expiresAt":1700000300000}""".toByteArray(),
                            )
                        } else {
                            HttpResponse(
                                statusCode = 200,
                                body = """{"status":"approved","ok":true,"expiresAt":1700086400000}""".toByteArray(),
                                multiHeaders = mapOf(
                                    "Set-Cookie" to listOf("pocketagent_hub_sid=hub_live_tok; Path=/; Secure; HttpOnly; SameSite=Lax"),
                                ),
                            )
                        }
                    }

                    else -> HttpResponse(404, ByteArray(0))
                }
            }
        }

        val client = DeviceAuthClient(transport)
        val started = client.start("https://hub.example.com", userAgent = "PocketAgent-Android/0.1.0")
        assertEquals("K7M2-P9QW", started.userCode)
        assertEquals("dev_secret_1", started.deviceSecret)

        val poll1 = client.poll("https://hub.example.com", started.deviceSecret)
        assertEquals(DeviceAuthPollOutcome.Pending(1_700_000_300_000L), poll1)

        val poll2 = client.poll("https://hub.example.com", started.deviceSecret)
        assertTrue(poll2 is DeviceAuthPollOutcome.Approved)
        val approved = poll2 as DeviceAuthPollOutcome.Approved
        assertFalse(approved.secureCookieOverPlainHttp)
        assertEquals(1, approved.cookies.size)
        assertEquals("pocketagent_hub_sid", approved.cookies.first().name)
        assertEquals("hub_live_tok", approved.cookies.first().value)
    }

    // ---- 3. State Machine Confirmation Gate, Deferred Profile Commit & Secret Wiping ----

    @Test
    fun stateMachineRequiresExplicitConfirmationDefersProfileCommitAndWipesSecret() {
        val store = ServerStore(persistence = InMemoryServerStorePersistence())
        assertTrue(store.profiles.isEmpty())

        val payload = (QRPairingParser.parse(
            "pocketagent://pair?url=https%3A%2F%2Fhub.example.com&name=Home%20Hub",
        ) as QRPairingParseResult.Success).payload
        val probe = HealthProbeSuccess(
            normalizedUrlString = "https://hub.example.com",
            kind = ServerKind.HUB,
            version = "0.2.0",
            protocolRange = ProtocolRange(min = 1, max = 1),
            uptimeSeconds = 100.0,
            transportNotice = null,
        )
        val target = PendingQRPairingTarget(payload = payload, probe = probe, displayName = "Home Hub")

        val machine = DeviceAuthPairingStateMachine()
        machine.receiveScannedPayload(payload)
        assertTrue(machine.state is DeviceAuthPairingState.Probing)
        assertFalse(machine.state.shouldCommitProfile)

        machine.receiveProbeSuccess(probe)
        assertTrue(machine.state is DeviceAuthPairingState.AwaitingConfirmation)
        assertFalse(machine.state.shouldCommitProfile)

        // Without explicit user confirmation -> refused
        assertNull(machine.confirmAndStartAuth(explicitUserConfirmation = false))
        assertTrue(machine.state is DeviceAuthPairingState.AwaitingConfirmation)

        // Confirming starts auth WITHOUT committing profile to ServerStore yet
        assertNotNull(machine.confirmAndStartAuth(explicitUserConfirmation = true))
        assertTrue(machine.state is DeviceAuthPairingState.StartingAuth)
        assertTrue(store.profiles.isEmpty())

        val nowMs = 1_700_000_000_000L
        machine.receiveStartSuccess(
            DeviceAuthStartResponseDto("K7M2-P9QW", "secret_1", nowMs + 300_000L, 2_000),
            nowMs = nowMs,
        )
        assertEquals("secret_1", machine.state.activeDeviceSecret)
        assertFalse(machine.state.shouldCommitProfile)
        assertTrue(store.profiles.isEmpty())

        // Expiry never decays into Approved and wipes deviceSecret + leaves zero half-saved profile
        machine.checkLocalExpiry(nowMs = nowMs + 301_000L)
        assertTrue(machine.state is DeviceAuthPairingState.Expired)
        assertNull(machine.state.activeDeviceSecret)
        assertFalse(machine.state.shouldCommitProfile)
        assertTrue(store.profiles.isEmpty())

        // Retry -> Denied wipes deviceSecret
        assertNotNull(machine.confirmAndStartAuth(explicitUserConfirmation = true))
        machine.receiveStartSuccess(
            DeviceAuthStartResponseDto("ABCD-EFGH", "secret_2", nowMs + 600_000L, 2_000),
            nowMs = nowMs + 305_000L,
        )
        machine.receivePollOutcome(DeviceAuthPollOutcome.Denied, nowMs = nowMs + 310_000L)
        assertTrue(machine.state is DeviceAuthPairingState.Denied)
        assertNull(machine.state.activeDeviceSecret)
        assertTrue(store.profiles.isEmpty())

        // Retry -> Approved wipes deviceSecret, sets shouldCommitProfile = true, and commits cleanly
        assertNotNull(machine.confirmAndStartAuth(explicitUserConfirmation = true))
        machine.receiveStartSuccess(
            DeviceAuthStartResponseDto("WXYZ-1234", "secret_3", nowMs + 900_000L, 2_000),
            nowMs = nowMs + 320_000L,
        )
        val cookie = DeviceAuthSessionCookie(
            name = "pocketagent_hub_sid",
            value = "sid_live",
            domain = "hub.example.com",
            isSecure = true,
            isHttpOnly = true,
        )
        machine.receivePollOutcome(
            DeviceAuthPollOutcome.Approved(
                expiresAtMs = nowMs + 86_400_000L,
                cookies = listOf(cookie),
                secureCookieOverPlainHttp = false,
            ),
            nowMs = nowMs + 325_000L,
        )
        assertTrue(machine.state is DeviceAuthPairingState.Approved)
        assertTrue(machine.state.shouldCommitProfile)
        assertNull(machine.state.activeDeviceSecret)

        val saved = QRPairingProfileCommitter.commit(target, store)
        assertEquals(1, store.profiles.size)
        assertEquals(saved.id, store.activeProfileId)
        assertEquals("Home Hub", saved.name)

        // Re-pairing the same origin updates in place without duplicating
        val updated = QRPairingProfileCommitter.commit(
            PendingQRPairingTarget(
                payload = payload,
                probe = probe.copy(version = "0.3.0"),
                displayName = "Renamed Hub",
            ),
            store,
        )
        assertEquals(1, store.profiles.size)
        assertEquals(saved.id, updated.id)
        assertEquals("Renamed Hub", updated.name)
        assertEquals("0.3.0", updated.lastVersion)
    }
}
