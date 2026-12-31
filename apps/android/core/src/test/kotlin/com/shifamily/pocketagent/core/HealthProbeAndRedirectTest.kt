package com.shifamily.pocketagent.core

import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import javax.net.ssl.SSLHandshakeException

class HealthProbeAndRedirectTest {

    @Test
    fun detectsStandaloneServerAndParsesHealthPayload() = runTest {
        val transport = FakeHttpTransport { req ->
            when {
                req.url.endsWith("/health") -> HttpResponse(
                    statusCode = 200,
                    body = """{"status":"ok","version":"1.9.0","protocol":{"min":20,"max":21},"uptimeSeconds":42.5,"extraUnknownField":true}"""
                        .toByteArray(),
                )

                req.url.endsWith("/api/auth/hub-bind") -> HttpResponse(
                    statusCode = 404,
                    body = """{"error":{"code":"not_found"}}""".toByteArray(),
                )

                else -> error("Unexpected URL ${req.url}")
            }
        }

        val client = HealthProbeClient(transport = transport, clockMs = { 1_000L })
        val result = client.probe("http://192.168.1.50:8787/")
        assertTrue(result is HealthProbeResult.Success)
        val ok = (result as HealthProbeResult.Success).value
        assertEquals("http://192.168.1.50:8787", ok.normalizedUrlString)
        assertEquals(ServerKind.STANDALONE, ok.kind)
        assertEquals("1.9.0", ok.version)
        assertEquals(ProtocolRange(20, 21), ok.protocolRange)
        assertNotNull(ok.transportNotice)
        assertEquals(TransportNoticeSeverity.INFO, ok.transportNotice!!.severity)
    }

    @Test
    fun detectsHubServerViaUnauthorizedHubBindProbe() = runTest {
        val transport = FakeHttpTransport { req ->
            when {
                req.url.endsWith("/health") -> HttpResponse(
                    statusCode = 200,
                    body = """{"status":"ok","version":"2.0.1","protocol":{"min":21,"max":21},"uptimeSeconds":900}"""
                        .toByteArray(),
                )

                req.url.endsWith("/api/auth/hub-bind") -> HttpResponse(
                    statusCode = 401,
                    body = """{"error":{"code":"unauthorized","message":"Login required"}}""".toByteArray(),
                )

                else -> error("Unexpected URL ${req.url}")
            }
        }

        val client = HealthProbeClient(transport = transport)
        val result = client.probe("https://hub.example.com")
        val ok = (result as HealthProbeResult.Success).value
        assertEquals(ServerKind.HUB, ok.kind)
        assertNull(ok.transportNotice)
    }

    @Test
    fun mapsTlsAndCrossOriginRedirectFailuresWithClearGuidance() = runTest {
        val tlsClient = HealthProbeClient(
            transport = FakeHttpTransport { throw SSLHandshakeException("CertPathValidatorException") },
        )
        val tlsResult = tlsClient.probe("https://homelab.local:8443") as HealthProbeResult.Failure
        assertEquals(HealthProbeErrorKind.TlsError, tlsResult.error.kind)
        assertTrue(tlsResult.error.guidance!!.contains("CA certificate"))

        val redirectClient = HealthProbeClient(
            transport = FakeHttpTransport { throw SameOriginRedirectException("https://evil.example/login") },
        )
        val redirectResult = redirectClient.probe("https://hub.example.com") as HealthProbeResult.Failure
        assertEquals(HealthProbeErrorKind.CrossOriginRedirect, redirectResult.error.kind)
    }

    @Test
    fun sameOriginRedirectPolicyAllowsSameOriginAndRefusesCrossOrigin() {
        val guard = OriginGuard.fromUrlString("https://hub.example.com:8443")!!

        val relative = SameOriginRedirectPolicy.evaluateRedirect(
            currentUrl = "https://hub.example.com:8443/health",
            locationHeader = "/v2/health",
            originGuard = guard,
        )
        assertEquals(
            RedirectDecision.AllowSameOrigin("https://hub.example.com:8443/v2/health"),
            relative,
        )

        val crossHost = SameOriginRedirectPolicy.evaluateRedirect(
            currentUrl = "https://hub.example.com:8443/health",
            locationHeader = "https://sso.attacker.example/steal",
            originGuard = guard,
        )
        assertTrue(crossHost is RedirectDecision.RefuseCrossOrigin)

        val downgrade = SameOriginRedirectPolicy.evaluateRedirect(
            currentUrl = "https://hub.example.com:8443/health",
            locationHeader = "http://hub.example.com:8443/health",
            originGuard = guard,
        )
        assertTrue(downgrade is RedirectDecision.RefuseCrossOrigin)

        val invalid = SameOriginRedirectPolicy.evaluateRedirect(
            currentUrl = "https://hub.example.com:8443/health",
            locationHeader = "javascript:alert(1)",
            originGuard = guard,
        )
        assertEquals(RedirectDecision.InvalidLocation, invalid)
    }

    @Test
    fun mapsAndroid17LocalNetworkPermissionErrorsClearly() = runTest {
        val epermClient = HealthProbeClient(
            transport = FakeHttpTransport {
                throw java.net.ConnectException(
                    "failed to connect to agent-hub.local.shifamily.com/10.100.0.50 (port 443): connect failed: EPERM (Operation not permitted)",
                )
            },
        )
        val epermResult = epermClient.probe("https://agent-hub.local.shifamily.com") as HealthProbeResult.Failure
        assertEquals(HealthProbeErrorKind.LocalNetworkPermission, epermResult.error.kind)
        assertTrue(epermResult.error.guidance!!.contains("Local Network Access"))

        val missingPermClient = HealthProbeClient(
            transport = FakeHttpTransport {
                throw java.net.SocketException("Permission denied (missing permission)")
            },
        )
        val missingPermResult = missingPermClient.probe("https://agent-hub.local.shifamily.com") as HealthProbeResult.Failure
        assertEquals(HealthProbeErrorKind.LocalNetworkPermission, missingPermResult.error.kind)

        assertTrue(
            HealthProbeFailure.isLocalNetworkPermissionWebError(
                description = "net::ERR_ACCESS_DENIED",
                errorCode = -1,
                hasLocalNetworkPermission = true,
            ),
        )
        assertTrue(
            HealthProbeFailure.isLocalNetworkPermissionWebError(
                description = "net::ERR_ADDRESS_UNREACHABLE",
                errorCode = -6,
                hasLocalNetworkPermission = false,
            ),
        )
        assertTrue(
            !HealthProbeFailure.isLocalNetworkPermissionWebError(
                description = "net::ERR_ADDRESS_UNREACHABLE",
                errorCode = -6,
                hasLocalNetworkPermission = true,
            ),
        )
    }

    private class FakeHttpTransport(
        private val handler: suspend (HttpRequest) -> HttpResponse,
    ) : HttpTransport {
        override suspend fun execute(request: HttpRequest): HttpResponse = handler(request)
    }
}
