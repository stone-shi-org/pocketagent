package com.shifamily.pocketagent.core

import kotlinx.coroutines.CancellationException
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import java.io.IOException
import java.net.URI
import java.net.URLDecoder
import java.time.Instant
import java.time.ZoneOffset
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter
import java.util.Locale

// ---- Zero-Secret QR Pairing Payload & Strict Parser (PA-384 / PA-357) ----

/**
 * Validated, strictly zero-secret QR pairing payload parsed from
 * `pocketagent://pair?url=<encoded_origin>&name=<optional_label>`.
 *
 * Security invariant: QR codes NEVER carry master tokens, bearer credentials,
 * device secrets, or session cookies. Onboarding always validates the origin,
 * runs `GET /health`, requires explicit user confirmation, and completes
 * PA-224 Device Auth (`POST /api/auth/device/start` -> `poll`).
 */
data class QRPairingPayload(
    val normalizedUrlString: String,
    val origin: Origin,
    val name: String? = null,
)

/** Errors returned by [QRPairingParser] when rejecting malformed, off-scheme, or secret-bearing QR payloads. */
sealed class QRPairingError(val userMessage: String) : IllegalArgumentException(userMessage) {
    data object Empty : QRPairingError("QR code is empty.")
    data object TooLong : QRPairingError("QR code payload is too long.")
    data object MalformedUri : QRPairingError("QR code is not a valid PocketAgent pairing link.")
    data object InvalidScheme : QRPairingError("QR code must use the pocketagent:// scheme.")
    data object InvalidHost : QRPairingError("QR code must be a pocketagent://pair link.")
    data object EmbeddedCredentials : QRPairingError("Rejected QR code containing embedded credentials.")
    data object FragmentNotAllowed : QRPairingError("Rejected QR code containing a URL fragment.")
    data object MissingUrl : QRPairingError("QR code is missing the server URL.")
    data class DuplicateQueryParameter(val key: String) :
        QRPairingError("QR code contains duplicate \"$key\" parameter.")

    data class DisallowedQueryParameter(val key: String) :
        QRPairingError("Rejected QR code with unsupported parameter \"$key\".")

    data object SecretDetected :
        QRPairingError("Rejected QR code because PocketAgent pairing QR codes never carry tokens, cookies, or secrets.")

    data class InvalidUrl(val validationError: ServerURLValidationError) :
        QRPairingError(validationError.userMessage)

    data object NonOriginUrl :
        QRPairingError("QR code server URL must be a base http:// or https:// origin with no path.")
}

sealed class QRPairingParseResult {
    data class Success(val payload: QRPairingPayload) : QRPairingParseResult()
    data class Failure(val error: QRPairingError) : QRPairingParseResult()

    fun getOrNull(): QRPairingPayload? = (this as? Success)?.payload
}

/** Strict parser and validator for zero-secret `pocketagent://pair` QR codes. */
object QRPairingParser {
    const val MAX_URI_LENGTH: Int = 2048
    const val MAX_NAME_CODE_POINTS: Int = 64

    val ALLOWED_QUERY_PARAMETERS: Set<String> = setOf("url", "name")

    private val secretQueryParameterNames: Set<String> = setOf(
        "token",
        "secret",
        "auth",
        "authorization",
        "cookie",
        "cookies",
        "session",
        "sessionid",
        "session_id",
        "sid",
        "pocketagent_sid",
        "pocketagent_hub_sid",
        "password",
        "passwd",
        "pwd",
        "pass",
        "key",
        "apikey",
        "api_key",
        "access_token",
        "refresh_token",
        "bearer",
        "credential",
        "credentials",
        "devicesecret",
        "device_secret",
        "usercode",
        "user_code",
        "code",
        "mastertoken",
        "master_token",
    )

    private val credentialPrefixes: List<String> = listOf(
        "pah_",
        "pam_",
        "pan_",
        "phm_",
        "pax_",
        "pab_",
        "pad_",
    )

    private val tokenSplitRegex = Regex("[\\s=:\"'()?&;/#]+")

    fun parse(raw: String?): QRPairingParseResult {
        val trimmed = raw?.trim().orEmpty()
        if (trimmed.isEmpty()) return QRPairingParseResult.Failure(QRPairingError.Empty)
        if (trimmed.length > MAX_URI_LENGTH) return QRPairingParseResult.Failure(QRPairingError.TooLong)
        if (trimmed.any { it.code < 0x20 || it.code == 0x7f || it == '\r' || it == '\n' }) {
            return QRPairingParseResult.Failure(QRPairingError.MalformedUri)
        }

        // Reject raw embedded credentials in authority before URI parsing normalizes.
        val schemeSep = trimmed.indexOf("://")
        if (schemeSep >= 0) {
            val afterScheme = trimmed.substring(schemeSep + 3)
            val authority = afterScheme.takeWhile { it != '/' && it != '?' && it != '#' }
            if (authority.contains('@')) {
                return QRPairingParseResult.Failure(QRPairingError.EmbeddedCredentials)
            }
        }

        // Reject any `#` fragment even if empty (`pocketagent://pair?url=...#`).
        if (trimmed.contains('#')) {
            return QRPairingParseResult.Failure(QRPairingError.FragmentNotAllowed)
        }

        val uri = try {
            URI(trimmed)
        } catch (_: Exception) {
            return QRPairingParseResult.Failure(QRPairingError.MalformedUri)
        }

        val scheme = uri.scheme?.lowercase(Locale.US)
        if (scheme != "pocketagent") {
            return QRPairingParseResult.Failure(QRPairingError.InvalidScheme)
        }

        if (uri.rawUserInfo != null) {
            return QRPairingParseResult.Failure(QRPairingError.EmbeddedCredentials)
        }

        val host = uri.host?.lowercase(Locale.US)
        if (host != "pair") {
            return QRPairingParseResult.Failure(QRPairingError.InvalidHost)
        }

        val rawPath = uri.rawPath.orEmpty()
        if (rawPath.isNotEmpty() && rawPath != "/") {
            return QRPairingParseResult.Failure(QRPairingError.InvalidHost)
        }

        if (uri.rawFragment != null) {
            return QRPairingParseResult.Failure(QRPairingError.FragmentNotAllowed)
        }

        val rawQuery = uri.rawQuery
        if (rawQuery.isNullOrEmpty()) {
            return QRPairingParseResult.Failure(QRPairingError.MissingUrl)
        }

        val seenKeys = LinkedHashSet<String>()
        var rawUrlValue: String? = null
        var rawNameValue: String? = null

        for (pair in rawQuery.split('&')) {
            if (pair.isEmpty()) continue
            val eqIdx = pair.indexOf('=')
            val rawKey = if (eqIdx >= 0) pair.substring(0, eqIdx) else pair
            val rawVal = if (eqIdx >= 0) pair.substring(eqIdx + 1) else ""
            val decodedKey = decodeQueryComponent(rawKey)
                ?: return QRPairingParseResult.Failure(QRPairingError.MalformedUri)
            val decodedVal = decodeQueryComponent(rawVal)
                ?: return QRPairingParseResult.Failure(QRPairingError.MalformedUri)

            val lowerKey = decodedKey.lowercase(Locale.US)
            if (lowerKey in secretQueryParameterNames) {
                return QRPairingParseResult.Failure(QRPairingError.SecretDetected)
            }
            if (lowerKey !in ALLOWED_QUERY_PARAMETERS) {
                return QRPairingParseResult.Failure(QRPairingError.DisallowedQueryParameter(decodedKey))
            }
            if (!seenKeys.add(lowerKey)) {
                return QRPairingParseResult.Failure(QRPairingError.DuplicateQueryParameter(lowerKey))
            }
            when (lowerKey) {
                "url" -> rawUrlValue = decodedVal
                "name" -> rawNameValue = decodedVal
            }
        }

        val trimmedUrl = rawUrlValue?.trim().orEmpty()
        if (trimmedUrl.isEmpty()) {
            return QRPairingParseResult.Failure(QRPairingError.MissingUrl)
        }
        if (containsSecretPattern(trimmedUrl)) {
            return QRPairingParseResult.Failure(QRPairingError.SecretDetected)
        }

        val normalized = try {
            ServerURLNormalizer.normalize(trimmedUrl)
        } catch (err: ServerURLValidationError) {
            return if (err is ServerURLValidationError.CredentialsNotAllowed) {
                QRPairingParseResult.Failure(QRPairingError.EmbeddedCredentials)
            } else {
                QRPairingParseResult.Failure(QRPairingError.InvalidUrl(err))
            }
        }

        val origin = Origin.fromUrlString(normalized)
            ?: return QRPairingParseResult.Failure(QRPairingError.InvalidUrl(ServerURLValidationError.InvalidURL))
        val originGuard = OriginGuard.fromUrlString(normalized)
            ?: return QRPairingParseResult.Failure(QRPairingError.InvalidUrl(ServerURLValidationError.InvalidURL))
        if (!originGuard.isAllowed(normalized, isMainFrame = true)) {
            return QRPairingParseResult.Failure(QRPairingError.InvalidUrl(ServerURLValidationError.InvalidURL))
        }

        // Enforce that `url` is strictly a base origin (no sub-path, query, or fragment).
        if (normalized != origin.serialized) {
            return QRPairingParseResult.Failure(QRPairingError.NonOriginUrl)
        }

        val safeName: String? = if (rawNameValue != null) {
            when (val labelResult = sanitizeLabel(rawNameValue)) {
                is LabelSanitizeResult.Ok -> labelResult.value
                is LabelSanitizeResult.SecretRejected ->
                    return QRPairingParseResult.Failure(QRPairingError.SecretDetected)
            }
        } else {
            null
        }

        return QRPairingParseResult.Success(
            QRPairingPayload(
                normalizedUrlString = normalized,
                origin = origin,
                name = safeName,
            ),
        )
    }

    fun containsSecretPattern(text: String): Boolean {
        val lower = text.lowercase(Locale.US)
        if (lower.contains("-----begin ") ||
            lower.contains("bearer ") ||
            lower.contains("pocketagent_sid=") ||
            lower.contains("pocketagent_hub_sid=") ||
            lower.contains("set-cookie") ||
            lower.contains("cookie:")
        ) {
            return true
        }
        for (token in text.split(tokenSplitRegex)) {
            if (token.isEmpty()) continue
            val tLower = token.lowercase(Locale.US)
            for (prefix in credentialPrefixes) {
                if (tLower.startsWith(prefix) && token.length >= 12) return true
            }
            if ((tLower.startsWith("sk-") || tLower.startsWith("ghp_") || tLower.startsWith("xoxb-")) &&
                token.length >= 20
            ) {
                return true
            }
        }
        return false
    }

    sealed class LabelSanitizeResult {
        data class Ok(val value: String?) : LabelSanitizeResult()
        data object SecretRejected : LabelSanitizeResult()
    }

    fun sanitizeLabel(raw: String): LabelSanitizeResult {
        if (containsSecretPattern(raw)) return LabelSanitizeResult.SecretRejected
        val sb = StringBuilder()
        var count = 0
        var lastWasSpace = true
        var i = 0
        while (i < raw.length) {
            val cp = raw.codePointAt(i)
            val step = Character.charCount(cp)
            i += step
            if (!Character.isValidCodePoint(cp) || cp in 0xD800..0xDFFF) continue
            if (cp == 0 || cp < 0x20 || cp == 0x7f || cp in 0x80..0x9f) continue
            if (Character.isWhitespace(cp)) {
                if (!lastWasSpace && count < MAX_NAME_CODE_POINTS) {
                    sb.append(' ')
                    count += 1
                    lastWasSpace = true
                }
                continue
            }
            if (count >= MAX_NAME_CODE_POINTS) break
            sb.appendCodePoint(cp)
            count += 1
            lastWasSpace = false
        }
        val cleaned = sb.toString().trim()
        if (cleaned.isEmpty()) return LabelSanitizeResult.Ok(null)
        if (containsSecretPattern(cleaned)) return LabelSanitizeResult.SecretRejected
        return LabelSanitizeResult.Ok(cleaned)
    }

    private fun decodeQueryComponent(raw: String): String? = try {
        URLDecoder.decode(raw, Charsets.UTF_8.name())
    } catch (_: Exception) {
        null
    }
}

// ---- PA-224 Device Auth Wire Contracts & Cookie Extraction ----

/** Mirrors `DeviceAuthStartResponse` in `packages/protocol/src/device-auth.ts`. */
@Serializable
data class DeviceAuthStartResponseDto(
    val userCode: String,
    val deviceSecret: String,
    val expiresAt: Long,
    val pollIntervalMs: Int,
)

/** Mirrors `DeviceAuthPollResponse` in `packages/protocol/src/device-auth.ts`. */
@Serializable
data class DeviceAuthPollResponseDto(
    val status: String,
    val ok: Boolean? = null,
    val expiresAt: Long? = null,
)

/**
 * Validated `HttpOnly` session cookie issued by `POST /api/auth/device/poll` for
 * same-origin injection into Android Chromium `CookieManager` & Keystore mirror.
 */
data class DeviceAuthSessionCookie(
    val name: String,
    val value: String,
    val domain: String,
    val path: String = "/",
    val isSecure: Boolean = false,
    val isHttpOnly: Boolean = true,
    val sameSitePolicy: String? = null,
    val expiresAtEpochMs: Long? = null,
) {
    /** Formats an RFC 6265 `Set-Cookie` header value suitable for `CookieManager.setCookie(originUrl, value)`. */
    fun toSetCookieHeaderValue(): String {
        val sb = StringBuilder()
        sb.append(name).append('=').append(value)
        sb.append("; Path=").append(path.ifEmpty { "/" })
        if (expiresAtEpochMs != null) {
            val formatted = DateTimeFormatter.RFC_1123_DATE_TIME
                .format(Instant.ofEpochMilli(expiresAtEpochMs).atZone(ZoneOffset.UTC))
            sb.append("; Expires=").append(formatted)
        }
        if (isSecure) sb.append("; Secure")
        if (isHttpOnly) sb.append("; HttpOnly")
        if (!sameSitePolicy.isNullOrBlank()) sb.append("; SameSite=").append(sameSitePolicy)
        return sb.toString()
    }

    /** Formats a `name=value` pair suitable for [PushCookieFilter] & `EncryptedSessionCookieMirror`. */
    fun toCookieHeaderPair(): String = "$name=$value"
}

/**
 * Extracts strictly same-origin PocketAgent session cookies (`pocketagent_sid` or
 * `pocketagent_hub_sid`) from a PA-224 poll response's `Set-Cookie` headers.
 */
object DeviceAuthCookieExtractor {
    data class ExtractionResult(
        val cookies: List<DeviceAuthSessionCookie>,
        val secureCookieOverPlainHttp: Boolean,
    )

    fun extract(
        response: HttpResponse,
        requestUrl: String,
        originGuard: OriginGuard,
        nowEpochMs: Long = System.currentTimeMillis(),
    ): ExtractionResult {
        if (!originGuard.isSameOriginNavigation(requestUrl)) {
            return ExtractionResult(cookies = emptyList(), secureCookieOverPlainHttp = false)
        }

        val setCookieLines = response.headersIgnoreCase("Set-Cookie")
        if (setCookieLines.isEmpty()) {
            return ExtractionResult(cookies = emptyList(), secureCookieOverPlainHttp = false)
        }

        val expectedHost = originGuard.allowedOrigin.host.lowercase(Locale.US)
        val isPlainHttp = originGuard.allowedOrigin.scheme == "http"
        val extracted = ArrayList<DeviceAuthSessionCookie>()
        var sawSecureOverHttp = false

        for (rawHeader in setCookieLines) {
            val parsed = parseSingleSetCookie(rawHeader, defaultHost = expectedHost, nowEpochMs = nowEpochMs)
                ?: continue
            if (parsed.name !in PushCookieFilter.SESSION_COOKIE_NAMES || parsed.value.isEmpty()) {
                continue
            }
            val normalizedDomain = parsed.domain.trim().lowercase(Locale.US).trimStart('.')
            if (normalizedDomain != expectedHost) {
                continue
            }
            if (isPlainHttp && parsed.isSecure) {
                sawSecureOverHttp = true
            }
            extracted.add(parsed.copy(domain = expectedHost))
        }

        return ExtractionResult(
            cookies = extracted,
            secureCookieOverPlainHttp = sawSecureOverHttp,
        )
    }

    internal fun parseSingleSetCookie(
        rawHeader: String,
        defaultHost: String,
        nowEpochMs: Long = System.currentTimeMillis(),
    ): DeviceAuthSessionCookie? {
        val parts = rawHeader.split(';')
        if (parts.isEmpty()) return null
        val nameValue = parts[0].trim()
        val eqIdx = nameValue.indexOf('=')
        if (eqIdx <= 0) return null
        val name = nameValue.substring(0, eqIdx).trim()
        val value = nameValue.substring(eqIdx + 1).trim()
        if (name.isEmpty() || value.isEmpty()) return null

        var domain = defaultHost
        var path = "/"
        var isSecure = false
        var isHttpOnly = false
        var sameSite: String? = null
        var maxAgeSec: Long? = null
        var expiresMs: Long? = null

        for (i in 1 until parts.size) {
            val attr = parts[i].trim()
            if (attr.isEmpty()) continue
            val attrEq = attr.indexOf('=')
            val attrName = (if (attrEq >= 0) attr.substring(0, attrEq) else attr).trim().lowercase(Locale.US)
            val attrVal = if (attrEq >= 0) attr.substring(attrEq + 1).trim() else ""
            when (attrName) {
                "domain" -> if (attrVal.isNotEmpty()) domain = attrVal
                "path" -> if (attrVal.isNotEmpty()) path = attrVal
                "secure" -> isSecure = true
                "httponly" -> isHttpOnly = true
                "samesite" -> if (attrVal.isNotEmpty()) sameSite = attrVal
                "max-age" -> maxAgeSec = attrVal.toLongOrNull()
                "expires" -> expiresMs = parseHttpDateEpochMs(attrVal)
            }
        }

        val effectiveExpires = when {
            maxAgeSec != null -> nowEpochMs + (maxAgeSec * 1000L)
            else -> expiresMs
        }

        return DeviceAuthSessionCookie(
            name = name,
            value = value,
            domain = domain,
            path = path,
            isSecure = isSecure,
            isHttpOnly = isHttpOnly,
            sameSitePolicy = sameSite,
            expiresAtEpochMs = effectiveExpires,
        )
    }

    private fun parseHttpDateEpochMs(raw: String): Long? = try {
        ZonedDateTime.parse(raw, DateTimeFormatter.RFC_1123_DATE_TIME).toInstant().toEpochMilli()
    } catch (_: Exception) {
        null
    }
}

sealed class DeviceAuthPollOutcome {
    data class Pending(val expiresAtMs: Long) : DeviceAuthPollOutcome()
    data class Approved(
        val expiresAtMs: Long,
        val cookies: List<DeviceAuthSessionCookie>,
        val secureCookieOverPlainHttp: Boolean,
    ) : DeviceAuthPollOutcome()

    data object Denied : DeviceAuthPollOutcome()
    data object Expired : DeviceAuthPollOutcome()
}

sealed class DeviceAuthClientError(val userMessage: String) : IOException(userMessage) {
    data object InvalidOrigin : DeviceAuthClientError("The server URL is invalid.")
    data object CrossOriginRedirectRefused :
        DeviceAuthClientError("Refused an unexpected cross-origin redirect during device sign-in.")

    data object TooManyPending :
        DeviceAuthClientError("Too many pending device sign-in requests on this server. Wait a few minutes and try again.")

    data object RateLimited :
        DeviceAuthClientError("Too many sign-in attempts. Wait a minute and try again.")

    data object ForbiddenOrigin :
        DeviceAuthClientError("The server rejected this origin for device sign-in.")

    data class ServerError(val statusCode: Int, val detail: String) :
        DeviceAuthClientError(detail.ifBlank { "Server returned HTTP $statusCode." })

    data object InvalidResponse :
        DeviceAuthClientError("Server returned an unexpected device sign-in response.")

    data class NetworkUnavailable(val detail: String) :
        DeviceAuthClientError(detail.ifBlank { "Could not reach the server." })
}

/**
 * Pure request builders for PA-224 Device Auth (`POST /api/auth/device/start` & `/poll`).
 *
 * Omits `Origin` (matching `isOriginAllowed`'s native-client contract) and sends zero
 * pre-existing cookies so extracted `Set-Cookie` values are strictly checked against
 * [OriginGuard] before injecting into Chromium `CookieManager` & Keystore.
 */
object DeviceAuthRequestBuilder {
    private val json = Json { encodeDefaults = false }

    @Serializable
    private data class PollBody(val deviceSecret: String)

    fun startRequest(
        baseUrlString: String,
        userAgent: String? = null,
    ): HttpRequest? {
        val normalized = normalizeBase(baseUrlString) ?: return null
        val headers = buildMap {
            put("Content-Type", "application/json")
            put("Accept", "application/json")
            if (!userAgent.isNullOrBlank()) put("User-Agent", userAgent)
        }
        return HttpRequest(
            url = "$normalized/api/auth/device/start",
            method = "POST",
            headers = headers,
            body = "{}".toByteArray(Charsets.UTF_8),
        )
    }

    fun pollRequest(
        baseUrlString: String,
        deviceSecret: String,
        userAgent: String? = null,
    ): HttpRequest? {
        if (deviceSecret.isEmpty()) return null
        val normalized = normalizeBase(baseUrlString) ?: return null
        val headers = buildMap {
            put("Content-Type", "application/json")
            put("Accept", "application/json")
            if (!userAgent.isNullOrBlank()) put("User-Agent", userAgent)
        }
        val body = json.encodeToString(PollBody(deviceSecret = deviceSecret))
        return HttpRequest(
            url = "$normalized/api/auth/device/poll",
            method = "POST",
            headers = headers,
            body = body.toByteArray(Charsets.UTF_8),
        )
    }

    private fun normalizeBase(raw: String): String? = try {
        ServerURLNormalizer.normalize(raw)
    } catch (_: ServerURLValidationError) {
        null
    }
}

/** Pure Kotlin/JVM PA-224 Device Auth client enforcing [OriginGuard] and [SameOriginRedirectPolicy]. */
class DeviceAuthClient(
    private val transport: HttpTransport = UrlConnectionHttpTransport(),
) {
    private val json = Json { ignoreUnknownKeys = true }

    @Throws(DeviceAuthClientError::class)
    suspend fun start(
        baseUrlString: String,
        userAgent: String? = null,
    ): DeviceAuthStartResponseDto {
        val request = DeviceAuthRequestBuilder.startRequest(baseUrlString, userAgent)
            ?: throw DeviceAuthClientError.InvalidOrigin
        OriginGuard.fromUrlString(baseUrlString) ?: throw DeviceAuthClientError.InvalidOrigin

        val response = executeProtected(request)
        validateHttpStatus(response)

        val dto = try {
            json.decodeFromString<DeviceAuthStartResponseDto>(response.body.toString(Charsets.UTF_8))
        } catch (_: Exception) {
            throw DeviceAuthClientError.InvalidResponse
        }
        if (dto.userCode.isBlank() || dto.deviceSecret.isBlank() || dto.pollIntervalMs <= 0) {
            throw DeviceAuthClientError.InvalidResponse
        }
        return dto
    }

    @Throws(DeviceAuthClientError::class)
    suspend fun poll(
        baseUrlString: String,
        deviceSecret: String,
        userAgent: String? = null,
        nowEpochMs: Long = System.currentTimeMillis(),
    ): DeviceAuthPollOutcome {
        val originGuard = OriginGuard.fromUrlString(baseUrlString)
            ?: throw DeviceAuthClientError.InvalidOrigin
        val request = DeviceAuthRequestBuilder.pollRequest(baseUrlString, deviceSecret, userAgent)
            ?: throw DeviceAuthClientError.InvalidOrigin

        val response = executeProtected(request)
        validateHttpStatus(response)

        val dto = try {
            json.decodeFromString<DeviceAuthPollResponseDto>(response.body.toString(Charsets.UTF_8))
        } catch (_: Exception) {
            throw DeviceAuthClientError.InvalidResponse
        }

        return when (dto.status) {
            "pending" -> {
                val expiresAt = dto.expiresAt ?: throw DeviceAuthClientError.InvalidResponse
                DeviceAuthPollOutcome.Pending(expiresAtMs = expiresAt)
            }

            "approved" -> {
                val expiresAt = dto.expiresAt
                if (dto.ok != true || expiresAt == null) {
                    throw DeviceAuthClientError.InvalidResponse
                }
                val extracted = DeviceAuthCookieExtractor.extract(
                    response = response,
                    requestUrl = request.url,
                    originGuard = originGuard,
                    nowEpochMs = nowEpochMs,
                )
                DeviceAuthPollOutcome.Approved(
                    expiresAtMs = expiresAt,
                    cookies = extracted.cookies,
                    secureCookieOverPlainHttp = extracted.secureCookieOverPlainHttp,
                )
            }

            "denied" -> DeviceAuthPollOutcome.Denied
            "expired" -> DeviceAuthPollOutcome.Expired
            else -> throw DeviceAuthClientError.InvalidResponse
        }
    }

    private suspend fun executeProtected(request: HttpRequest): HttpResponse = try {
        transport.execute(request)
    } catch (ce: CancellationException) {
        throw ce
    } catch (_: SameOriginRedirectException) {
        throw DeviceAuthClientError.CrossOriginRedirectRefused
    } catch (err: Exception) {
        throw DeviceAuthClientError.NetworkUnavailable(err.message.orEmpty())
    }

    private fun validateHttpStatus(response: HttpResponse) {
        if (response.statusCode in 200..299) return
        val (code, message) = parseErrorEnvelope(response.body)
        if (response.statusCode == 429) {
            if (code == "too_many_pending") throw DeviceAuthClientError.TooManyPending
            throw DeviceAuthClientError.RateLimited
        }
        if (response.statusCode == 403 && code == "forbidden_origin") {
            throw DeviceAuthClientError.ForbiddenOrigin
        }
        throw DeviceAuthClientError.ServerError(
            statusCode = response.statusCode,
            detail = message ?: "Device sign-in failed (HTTP ${response.statusCode}).",
        )
    }

    private fun parseErrorEnvelope(body: ByteArray): Pair<String?, String?> = try {
        val root = json.parseToJsonElement(body.toString(Charsets.UTF_8)).jsonObject
        val errorObj = root["error"] as? JsonObject
        val code = (errorObj?.get("code") as? JsonPrimitive)?.contentOrNull
        val msg = (errorObj?.get("message") as? JsonPrimitive)?.contentOrNull
        code to msg
    } catch (_: Exception) {
        null to null
    }
}

// ---- PA-224 QR Pairing State Machine (Pure, Deterministic, Deferred Profile Commit) ----

sealed class DeviceAuthPairingState {
    data object Idle : DeviceAuthPairingState()
    data class Probing(val payload: QRPairingPayload) : DeviceAuthPairingState()

    /**
     * Explicit user confirmation gate: server has been probed via `GET /health`
     * but is NOT saved and device auth is NOT started until the user confirms.
     */
    data class AwaitingConfirmation(
        val payload: QRPairingPayload,
        val probe: HealthProbeSuccess,
    ) : DeviceAuthPairingState()

    data class ProbeFailed(
        val payload: QRPairingPayload,
        val failure: HealthProbeFailure,
    ) : DeviceAuthPairingState()

    data class StartingAuth(val payload: QRPairingPayload) : DeviceAuthPairingState()

    data class WaitingForApproval(
        val payload: QRPairingPayload,
        val userCode: String,
        val deviceSecret: String,
        val expiresAtMs: Long,
        val pollIntervalMs: Int,
    ) : DeviceAuthPairingState()

    data class Approved(
        val payload: QRPairingPayload,
        val cookies: List<DeviceAuthSessionCookie>,
        val expiresAtMs: Long,
    ) : DeviceAuthPairingState()

    data class Denied(val payload: QRPairingPayload) : DeviceAuthPairingState()
    data class Expired(val payload: QRPairingPayload) : DeviceAuthPairingState()

    data class Failed(
        val payload: QRPairingPayload?,
        val message: String,
        val canRetry: Boolean,
    ) : DeviceAuthPairingState()

    val activePayload: QRPairingPayload?
        get() = when (this) {
            Idle -> null
            is Probing -> payload
            is AwaitingConfirmation -> payload
            is ProbeFailed -> payload
            is StartingAuth -> payload
            is WaitingForApproval -> payload
            is Approved -> payload
            is Denied -> payload
            is Expired -> payload
            is Failed -> payload
        }

    val activeDeviceSecret: String?
        get() = (this as? WaitingForApproval)?.deviceSecret

    /**
     * True ONLY once PA-224 Device Auth has been approved with valid same-origin session
     * cookies. Prevents saving or selecting a [ServerProfile] prematurely (which on fresh
     * install would unmount onboarding and cancel device auth, or leave a half-saved profile
     * on cancel/denial/expiry).
     */
    val shouldCommitProfile: Boolean
        get() = this is Approved
}

/**
 * Confirmed QR pairing target held strictly in view-local memory while PA-224
 * Device Auth is in progress, so [ServerStore] is not mutated until approval
 * succeeds (or the user explicitly chooses manual sign-in).
 */
data class PendingQRPairingTarget(
    val payload: QRPairingPayload,
    val probe: HealthProbeSuccess,
    val displayName: String,
) {
    val cleanDisplayName: String = displayName.trim()

    val resolvedNameForNewProfile: String
        get() = cleanDisplayName.ifEmpty { payload.name.orEmpty() }
}

/** Commits a confirmed [PendingQRPairingTarget] into [ServerStore] (updating existing origin or adding new) and selects it. */
object QRPairingProfileCommitter {
    @Throws(ServerStoreError::class)
    fun commit(
        target: PendingQRPairingTarget,
        store: ServerStore,
    ): ServerProfile {
        val existing = store.profileMatchingUrl(target.payload.normalizedUrlString)
        if (existing != null) {
            val updated = store.update(
                id = existing.id,
                name = target.cleanDisplayName.ifEmpty { existing.name },
                urlString = target.payload.normalizedUrlString,
                kind = if (target.probe.kind == ServerKind.UNKNOWN) existing.kind else target.probe.kind,
                lastVersion = target.probe.version,
            )
            store.select(updated.id)
            return updated
        }
        return store.add(
            name = target.resolvedNameForNewProfile,
            urlString = target.payload.normalizedUrlString,
            kind = target.probe.kind,
            lastVersion = target.probe.version,
            select = true,
        )
    }
}

/**
 * Pure Kotlin/JVM state machine governing QR scan -> `/health` probe ->
 * explicit user confirmation -> PA-224 `start` -> `poll` -> cookie handoff.
 *
 * Security invariants:
 * - Never saves a server or calls `/api/auth/device/start` before explicit user confirmation.
 * - Never decays a timeout or expiry into [DeviceAuthPairingState.Approved].
 * - Keeps `deviceSecret` strictly in memory and wipes it on every terminal transition or reset.
 * - Refuses [DeviceAuthPairingState.Approved] when no matching same-origin session cookie was
 *   issued (or when a `Secure` cookie was returned over plain HTTP, surfacing clear
 *   `POCKETAGENT_COOKIE_SECURE` guidance).
 */
class DeviceAuthPairingStateMachine(
    initialState: DeviceAuthPairingState = DeviceAuthPairingState.Idle,
) {
    var state: DeviceAuthPairingState = initialState
        private set

    fun receiveScannedPayload(payload: QRPairingPayload) {
        state = DeviceAuthPairingState.Probing(payload)
    }

    fun receiveProbeSuccess(probe: HealthProbeSuccess) {
        val probing = state as? DeviceAuthPairingState.Probing ?: return
        if (probe.normalizedUrlString != probing.payload.normalizedUrlString) {
            state = DeviceAuthPairingState.Failed(
                payload = probing.payload,
                message = "Health probe resolved to a different origin.",
                canRetry = true,
            )
            return
        }
        state = DeviceAuthPairingState.AwaitingConfirmation(payload = probing.payload, probe = probe)
    }

    fun receiveProbeFailure(failure: HealthProbeFailure) {
        val probing = state as? DeviceAuthPairingState.Probing ?: return
        state = DeviceAuthPairingState.ProbeFailed(payload = probing.payload, failure = failure)
    }

    /**
     * Explicit human confirmation gate: only transitions from [DeviceAuthPairingState.AwaitingConfirmation]
     * (or retry from Denied/Expired/retryable Failed for an already-confirmed payload).
     */
    fun confirmAndStartAuth(explicitUserConfirmation: Boolean): QRPairingPayload? {
        if (!explicitUserConfirmation) return null
        val payload = when (val cur = state) {
            is DeviceAuthPairingState.AwaitingConfirmation -> cur.payload
            is DeviceAuthPairingState.Denied -> cur.payload
            is DeviceAuthPairingState.Expired -> cur.payload
            is DeviceAuthPairingState.Failed -> if (cur.canRetry) cur.payload else null
            else -> null
        } ?: return null
        state = DeviceAuthPairingState.StartingAuth(payload)
        return payload
    }

    fun receiveStartSuccess(
        response: DeviceAuthStartResponseDto,
        nowMs: Long,
    ) {
        val starting = state as? DeviceAuthPairingState.StartingAuth ?: return
        val code = response.userCode.trim()
        val secret = response.deviceSecret.trim()
        if (code.isEmpty() || secret.isEmpty()) {
            state = DeviceAuthPairingState.Failed(
                payload = starting.payload,
                message = "Server returned an incomplete device sign-in code.",
                canRetry = true,
            )
            return
        }
        if (response.expiresAt <= nowMs) {
            state = DeviceAuthPairingState.Expired(starting.payload)
            return
        }
        val clampedInterval = response.pollIntervalMs.coerceIn(MIN_POLL_INTERVAL_MS, MAX_POLL_INTERVAL_MS)
        state = DeviceAuthPairingState.WaitingForApproval(
            payload = starting.payload,
            userCode = code,
            deviceSecret = secret,
            expiresAtMs = response.expiresAt,
            pollIntervalMs = clampedInterval,
        )
    }

    fun receiveStartFailure(error: Throwable) {
        val starting = state as? DeviceAuthPairingState.StartingAuth ?: return
        val message = (error as? DeviceAuthClientError)?.userMessage
            ?: error.message?.ifBlank { null }
            ?: "Could not start device sign-in."
        state = DeviceAuthPairingState.Failed(
            payload = starting.payload,
            message = message,
            canRetry = true,
        )
    }

    fun receivePollOutcome(
        outcome: DeviceAuthPollOutcome,
        nowMs: Long,
    ) {
        val waiting = state as? DeviceAuthPairingState.WaitingForApproval ?: return
        when (outcome) {
            is DeviceAuthPollOutcome.Pending -> {
                val effectiveExpiry = minOf(waiting.expiresAtMs, outcome.expiresAtMs)
                state = if (nowMs >= effectiveExpiry) {
                    DeviceAuthPairingState.Expired(waiting.payload)
                } else {
                    waiting.copy(expiresAtMs = effectiveExpiry)
                }
            }

            is DeviceAuthPollOutcome.Approved -> {
                if (outcome.secureCookieOverPlainHttp) {
                    state = DeviceAuthPairingState.Failed(
                        payload = waiting.payload,
                        message = "Approved, but the server set a Secure session cookie over plain HTTP. Set POCKETAGENT_COOKIE_SECURE=false on the server or connect via HTTPS.",
                        canRetry = false,
                    )
                    return
                }
                if (outcome.cookies.isEmpty()) {
                    state = DeviceAuthPairingState.Failed(
                        payload = waiting.payload,
                        message = "Approved, but no valid session cookie was received for ${waiting.payload.origin.serialized}.",
                        canRetry = true,
                    )
                    return
                }
                // Wipes `deviceSecret` on transition to Approved.
                state = DeviceAuthPairingState.Approved(
                    payload = waiting.payload,
                    cookies = outcome.cookies,
                    expiresAtMs = outcome.expiresAtMs,
                )
            }

            DeviceAuthPollOutcome.Denied -> {
                // Wipes `deviceSecret` on transition to Denied.
                state = DeviceAuthPairingState.Denied(waiting.payload)
            }

            DeviceAuthPollOutcome.Expired -> {
                // Wipes `deviceSecret` on transition to Expired.
                state = DeviceAuthPairingState.Expired(waiting.payload)
            }
        }
    }

    fun checkLocalExpiry(nowMs: Long) {
        val waiting = state as? DeviceAuthPairingState.WaitingForApproval ?: return
        if (nowMs >= waiting.expiresAtMs) {
            // Expiry NEVER decays into approval.
            state = DeviceAuthPairingState.Expired(waiting.payload)
        }
    }

    fun receivePollFailure(error: Throwable) {
        val waiting = state as? DeviceAuthPairingState.WaitingForApproval ?: return
        if (error is DeviceAuthClientError) {
            when (error) {
                DeviceAuthClientError.CrossOriginRedirectRefused,
                DeviceAuthClientError.ForbiddenOrigin,
                DeviceAuthClientError.InvalidOrigin,
                -> {
                    state = DeviceAuthPairingState.Failed(
                        payload = waiting.payload,
                        message = error.userMessage,
                        canRetry = false,
                    )
                }

                DeviceAuthClientError.RateLimited,
                is DeviceAuthClientError.NetworkUnavailable,
                is DeviceAuthClientError.ServerError,
                DeviceAuthClientError.InvalidResponse,
                DeviceAuthClientError.TooManyPending,
                -> Unit // Transient poll failure leaves waiting state intact so next poll retries.
            }
        }
    }

    fun reset() {
        state = DeviceAuthPairingState.Idle
    }

    companion object {
        const val MIN_POLL_INTERVAL_MS: Int = 500
        const val MAX_POLL_INTERVAL_MS: Int = 15_000
    }
}
