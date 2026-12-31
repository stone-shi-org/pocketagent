package com.shifamily.pocketagent.core

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import java.net.ConnectException
import java.net.NoRouteToHostException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import javax.net.ssl.SSLException

/** Mirrors `ProtocolRange` in `packages/protocol/src/protocol-negotiation.ts`. */
@Serializable
data class ProtocolRange(
    val min: Int,
    val max: Int,
)

/**
 * Mirrors `HealthResponse` in `packages/protocol/src/http.ts`.
 *
 * Unknown fields are ignored automatically. Both standalone `apps/server` and `apps/hub`
 * return this shape from `GET /health`.
 */
@Serializable
data class HealthPayload(
    val status: String,
    val version: String,
    @SerialName("protocol")
    val protocolRange: ProtocolRange,
    val uptimeSeconds: Double,
    val mode: String? = null,
)

enum class TransportNoticeSeverity {
    INFO,
    WARNING,
}

data class TransportNotice(
    val severity: TransportNoticeSeverity,
    val title: String,
    val message: String,
) {
    companion object {
        fun forUrlString(normalizedUrlString: String): TransportNotice? {
            val origin = Origin.fromUrlString(normalizedUrlString) ?: return null
            return forOrigin(origin)
        }

        fun forOrigin(origin: Origin): TransportNotice? {
            if (origin.scheme != "http") return null
            if (LocalNetworkClassifier.isLocalNetwork(origin.host)) {
                val extra = if (LocalNetworkClassifier.isLoopback(origin.host)) {
                    " Note: on Android devices and emulators, localhost refers to the device itself (use 10.0.2.2 on an emulator or your server's LAN/Tailscale IP)."
                } else {
                    ""
                }
                return TransportNotice(
                    severity = TransportNoticeSeverity.INFO,
                    title = "Plain HTTP on local network",
                    message = "Session cookies work over plain HTTP only when the server sets POCKETAGENT_COOKIE_SECURE=false (production and Docker default to true). Passkeys and remote internet access require HTTPS.$extra",
                )
            }
            if (LocalNetworkClassifier.isTailscaleDomain(origin.host) ||
                LocalNetworkClassifier.isPrivateDomain(origin.host)
            ) {
                return TransportNotice(
                    severity = TransportNoticeSeverity.WARNING,
                    title = "HTTPS recommended for private domains",
                    message = "Use https:// (for example via tailscale serve or a private CA installed under Android User Certificates) so session cookies stay encrypted and passkeys work.",
                )
            }
            return TransportNotice(
                severity = TransportNoticeSeverity.WARNING,
                title = "HTTPS strongly recommended for remote servers",
                message = "Plain HTTP transmits session cookies and terminal traffic in the clear. Switch to https:// for remote access.",
            )
        }
    }
}

data class HealthProbeSuccess(
    val normalizedUrlString: String,
    val kind: ServerKind,
    val version: String,
    val protocolRange: ProtocolRange,
    val uptimeSeconds: Double,
    val transportNotice: TransportNotice?,
    val latencyMs: Int? = null,
)

sealed class HealthProbeErrorKind {
    data object InvalidUrl : HealthProbeErrorKind()
    data object TlsError : HealthProbeErrorKind()
    data object CrossOriginRedirect : HealthProbeErrorKind()
    data object Offline : HealthProbeErrorKind()
    data object Unreachable : HealthProbeErrorKind()
    data object Timeout : HealthProbeErrorKind()
    data object LocalNetworkPermission : HealthProbeErrorKind()
    data class HttpStatus(val code: Int) : HealthProbeErrorKind()
    data object UnexpectedResponse : HealthProbeErrorKind()
}

data class HealthProbeFailure(
    val kind: HealthProbeErrorKind,
    val title: String,
    val message: String,
    val guidance: String? = null,
) {
    companion object {
        fun localNetworkPermissionRequired(detail: String? = null): HealthProbeFailure =
            HealthProbeFailure(
                kind = HealthProbeErrorKind.LocalNetworkPermission,
                title = "Local network permission required",
                message = detail?.takeIf { it.isNotBlank() }
                    ?: "Android blocked access to this local network server.",
                guidance = "Allow Local Network Access so PocketAgent can reach servers on your home Wi-Fi or private LAN.",
            )

        fun isLocalNetworkPermissionThrowable(error: Throwable): Boolean {
            var current: Throwable? = error
            var depth = 0
            while (current != null && depth < 6) {
                if (current is SecurityException) return true
                val msg = current.message?.lowercase().orEmpty()
                if (msg.contains("eperm") ||
                    msg.contains("eacces") ||
                    msg.contains("operation not permitted") ||
                    msg.contains("permission denied") ||
                    msg.contains("missing permission") ||
                    msg.contains("access_local_network") ||
                    (msg.contains("local network") &&
                        (msg.contains("permission") || msg.contains("denied") || msg.contains("blocked")))
                ) {
                    return true
                }
                val next = current.cause
                if (next === current) break
                current = next
                depth += 1
            }
            return false
        }

        fun isLocalNetworkPermissionWebError(
            description: String?,
            errorCode: Int,
            hasLocalNetworkPermission: Boolean,
        ): Boolean {
            val desc = description?.lowercase().orEmpty()
            if (desc.contains("err_access_denied") ||
                desc.contains("err_network_access_denied") ||
                desc.contains("eperm") ||
                desc.contains("eacces") ||
                desc.contains("permission")
            ) {
                return true
            }
            if (hasLocalNetworkPermission) return false
            // Android WebViewClient error codes: ERROR_UNKNOWN=-1, ERROR_HOST_LOOKUP=-2,
            // ERROR_CONNECT=-6, ERROR_IO=-7. On Android 17+, missing ACCESS_LOCAL_NETWORK
            // surfaces as one of these or ERR_ADDRESS_UNREACHABLE / ERR_FAILED.
            return errorCode == -1 ||
                errorCode == -2 ||
                errorCode == -6 ||
                errorCode == -7 ||
                desc.contains("err_address_unreachable") ||
                desc.contains("err_connection_refused") ||
                desc.contains("err_failed")
        }

        fun fromThrowable(error: Throwable, targetUrlString: String?): HealthProbeFailure {
            val host = targetUrlString?.let { Origin.fromUrlString(it)?.host }
            val isLoopback = host != null && LocalNetworkClassifier.isLoopback(host)
            val root = unwrapCause(error)
            return when {
                error is SameOriginRedirectException || root is SameOriginRedirectException -> {
                    val redirectError =
                        (error as? SameOriginRedirectException) ?: (root as SameOriginRedirectException)
                    HealthProbeFailure(
                        kind = HealthProbeErrorKind.CrossOriginRedirect,
                        title = "Unexpected cross-origin redirect",
                        message = "The server redirected /health to another origin (${Origin.fromUrlString(redirectError.targetUrl)?.serialized ?: "unknown"}).",
                        guidance = "Enter the canonical HTTPS URL of your PocketAgent server directly.",
                    )
                }

                isLocalNetworkPermissionThrowable(error) -> localNetworkPermissionRequired(
                    detail = root.message ?: error.message,
                )

                error is SSLException || root is SSLException -> HealthProbeFailure(
                    kind = HealthProbeErrorKind.TlsError,
                    title = "TLS certificate could not be verified",
                    message = root.message ?: "TLS handshake failed.",
                    guidance = "Verify the hostname matches the certificate. For a self-signed or private CA, install the CA certificate in Android Settings → Security → Encryption & credentials → Install a certificate → CA certificate.",
                )

                error is SocketTimeoutException || root is SocketTimeoutException -> HealthProbeFailure(
                    kind = HealthProbeErrorKind.Timeout,
                    title = "Connection timed out",
                    message = "The server did not respond in time.",
                    guidance = if (isLoopback) {
                        "On Android, localhost points to the device itself. Use your server's LAN/Tailscale IP (or 10.0.2.2 on an emulator)."
                    } else {
                        "Confirm PocketAgent is running, listening on the expected port, and reachable from this network."
                    },
                )

                error is NoRouteToHostException || root is NoRouteToHostException -> HealthProbeFailure(
                    kind = HealthProbeErrorKind.Offline,
                    title = "Network unreachable",
                    message = root.message ?: "No route to host.",
                    guidance = "Check Wi-Fi, cellular, or Tailscale and try again.",
                )

                error is UnknownHostException || root is UnknownHostException ||
                    error is ConnectException || root is ConnectException -> HealthProbeFailure(
                    kind = HealthProbeErrorKind.Unreachable,
                    title = "Server unreachable",
                    message = root.message ?: "Could not connect to server.",
                    guidance = if (isLoopback) {
                        "On Android, localhost points to the device itself. Use your server's LAN/Tailscale IP (or 10.0.2.2 on an emulator)."
                    } else {
                        "Check the hostname, port, firewall, and Tailscale connection."
                    },
                )

                else -> HealthProbeFailure(
                    kind = HealthProbeErrorKind.Unreachable,
                    title = "Could not reach server",
                    message = error.message ?: "Unknown network error.",
                    guidance = null,
                )
            }
        }

        private fun unwrapCause(t: Throwable): Throwable {
            var current = t
            var depth = 0
            while (current.cause != null && current.cause !== current && depth < 6) {
                current = current.cause!!
                depth += 1
            }
            return current
        }
    }
}

sealed class HealthProbeResult {
    data class Success(val value: HealthProbeSuccess) : HealthProbeResult()
    data class Failure(val error: HealthProbeFailure) : HealthProbeResult()
}

@Serializable
private data class ErrorEnvelope(
    val error: Body,
) {
    @Serializable
    data class Body(val code: String)
}

/**
 * Probes `GET /health` during onboarding and determines Hub vs standalone mode.
 *
 * Mirrors iOS `HealthProbeClient`: uses `GET /api/auth/hub-bind` (404/405 = standalone,
 * 401 `unauthorized` = Hub) to separate deployment modes without altering `/health`.
 */
class HealthProbeClient(
    private val transport: HttpTransport = UrlConnectionHttpTransport(),
    private val clockMs: () -> Long = { System.currentTimeMillis() },
) {
    private val json = Json { ignoreUnknownKeys = true }

    suspend fun probe(rawUrlString: String): HealthProbeResult {
        val normalized = try {
            ServerURLNormalizer.normalize(rawUrlString)
        } catch (e: ServerURLValidationError) {
            return HealthProbeResult.Failure(
                HealthProbeFailure(
                    kind = HealthProbeErrorKind.InvalidUrl,
                    title = "Invalid URL",
                    message = e.userMessage,
                ),
            )
        }

        val healthUrl = "$normalized/health"
        val startedAt = clockMs()
        val response = try {
            transport.execute(
                HttpRequest(
                    url = healthUrl,
                    method = "GET",
                    headers = mapOf("Accept" to "application/json"),
                ),
            )
        } catch (t: Throwable) {
            return HealthProbeResult.Failure(HealthProbeFailure.fromThrowable(t, normalized))
        }
        val elapsedMs = (clockMs() - startedAt).coerceAtLeast(0L).toInt()

        if (response.statusCode != 200) {
            val guidance = when {
                response.statusCode == 401 || response.statusCode == 403 ->
                    "A proxy in front of PocketAgent may require authentication for /health. You can still save the server and sign in directly."

                response.statusCode >= 500 ->
                    "The server or reverse proxy reported an internal error. Check the PocketAgent logs."

                else ->
                    "Verify the URL points to the root of a PocketAgent Hub or standalone server."
            }
            return HealthProbeResult.Failure(
                HealthProbeFailure(
                    kind = HealthProbeErrorKind.HttpStatus(response.statusCode),
                    title = "Server returned HTTP ${response.statusCode}",
                    message = "GET /health responded with status ${response.statusCode}.",
                    guidance = guidance,
                ),
            )
        }

        val payload = try {
            json.decodeFromString<HealthPayload>(response.body.toString(Charsets.UTF_8))
        } catch (_: Exception) {
            return HealthProbeResult.Failure(
                HealthProbeFailure(
                    kind = HealthProbeErrorKind.UnexpectedResponse,
                    title = "Not a PocketAgent server",
                    message = "GET /health did not return a valid PocketAgent status payload.",
                    guidance = "Double-check the port (8787 for standalone, 8788 for Hub) and URL path.",
                ),
            )
        }

        if (payload.status != "ok") {
            return HealthProbeResult.Failure(
                HealthProbeFailure(
                    kind = HealthProbeErrorKind.UnexpectedResponse,
                    title = "Server reported status \"${payload.status}\"",
                    message = "The server responded to /health but did not report status \"ok\".",
                ),
            )
        }

        val kind = detectServerKind(normalized, payload.mode)
        return HealthProbeResult.Success(
            HealthProbeSuccess(
                normalizedUrlString = normalized,
                kind = kind,
                version = payload.version,
                protocolRange = payload.protocolRange,
                uptimeSeconds = payload.uptimeSeconds,
                transportNotice = TransportNotice.forUrlString(normalized),
                latencyMs = elapsedMs,
            ),
        )
    }

    private suspend fun detectServerKind(normalizedBaseUrl: String, payloadMode: String?): ServerKind {
        when (payloadMode?.lowercase()) {
            "hub" -> return ServerKind.HUB
            "standalone", "server" -> return ServerKind.STANDALONE
        }
        val response = try {
            transport.execute(
                HttpRequest(
                    url = "$normalizedBaseUrl/api/auth/hub-bind",
                    method = "GET",
                    headers = mapOf("Accept" to "application/json"),
                ),
            )
        } catch (_: Throwable) {
            return ServerKind.UNKNOWN
        }
        if (response.statusCode == 404 || response.statusCode == 405) {
            return ServerKind.STANDALONE
        }
        if (response.statusCode == 401) {
            val envelope = try {
                json.decodeFromString<ErrorEnvelope>(response.body.toString(Charsets.UTF_8))
            } catch (_: Exception) {
                null
            }
            if (envelope?.error?.code == "unauthorized") {
                return ServerKind.HUB
            }
        }
        return ServerKind.UNKNOWN
    }
}
