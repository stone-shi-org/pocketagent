package com.shifamily.pocketagent.core

import java.net.URI
import java.net.URLDecoder
import java.net.URLEncoder

/**
 * Strictly zero-secret cross-device route handoff QR payload (PA-410, compatible with iOS/macOS PA-397).
 *
 * Wire format:
 * `pocketagent://handoff?url=<encoded_origin>&route=<encoded_hash_route>`
 *
 * Security invariants:
 * - Carries ONLY the normalized server origin (`http(s)://host[:port]`) and an opaque `#/...`
 *   SPA hash route.
 * - NEVER carries auth tokens, session cookies, credentials, prompts, note bodies, diffs, or
 *   `/code/` paths.
 * - Receiving devices never auto-connect to unknown servers: saved servers matching [origin]
 *   navigate directly after unlock; unknown servers open onboarding prefilled for `/health`
 *   probe and explicit user confirmation.
 */
data class RouteHandoffQRPayload(
    val origin: Origin,
    val hashRoute: String,
) {
    val normalizedOriginString: String
        get() = origin.serialized

    /** Canonical `pocketagent://handoff?url=...&route=...` URI ready for QR encoding. */
    val uriString: String
        get() = RouteHandoffQRBuilder.encodeUri(origin = origin, hashRoute = hashRoute)
}

sealed class RouteHandoffQRError(val userMessage: String) : IllegalArgumentException(userMessage) {
    data object Empty : RouteHandoffQRError("Route handoff QR payload is empty.")
    data object TooLong : RouteHandoffQRError("Route handoff QR payload exceeds the maximum safe length.")
    data object MalformedUri : RouteHandoffQRError("QR code is not a valid PocketAgent route handoff link.")
    data object InvalidScheme : RouteHandoffQRError("Route handoff QR must use the pocketagent:// scheme.")
    data object InvalidHost : RouteHandoffQRError("Route handoff QR must use the pocketagent://handoff host.")
    data object EmbeddedCredentials : RouteHandoffQRError("Rejected route QR containing embedded credentials.")
    data object FragmentNotAllowed : RouteHandoffQRError("Rejected route QR with an unencoded outer URL fragment.")
    data object MissingOrigin : RouteHandoffQRError("Route handoff QR is missing the server origin.")
    data object MissingRoute : RouteHandoffQRError("Route handoff QR is missing the route.")
    data class DuplicateQueryParameter(val key: String) :
        RouteHandoffQRError("Route handoff QR contains duplicate \"$key\" parameter.")

    data class DisallowedQueryParameter(val key: String) :
        RouteHandoffQRError("Rejected route QR with unsupported parameter \"$key\".")

    data object SecretDetected :
        RouteHandoffQRError("Rejected route QR because PocketAgent handoff QR codes never carry tokens, cookies, prompts, or secrets.")

    data class InvalidOrigin(val error: ServerURLValidationError) :
        RouteHandoffQRError(error.userMessage)

    data object NonOriginUrl :
        RouteHandoffQRError("Route handoff QR server URL must be a base http:// or https:// origin with no path.")

    data object InvalidRoute :
        RouteHandoffQRError("Route handoff QR contains an invalid or disallowed route.")

    data class DisallowedRouteQueryParameter(val key: String) :
        RouteHandoffQRError("Rejected route QR with unsupported route parameter \"$key\".")

    data object OriginMismatch :
        RouteHandoffQRError("Current page origin does not match the active PocketAgent server.")
}

sealed class RouteHandoffQRResult {
    data class Success(val payload: RouteHandoffQRPayload) : RouteHandoffQRResult()
    data class Failure(val error: RouteHandoffQRError) : RouteHandoffQRResult()

    fun getOrNull(): RouteHandoffQRPayload? = (this as? Success)?.payload
}

/** Validates and constructs strictly zero-secret `pocketagent://handoff` route QR URIs. */
object RouteHandoffQRBuilder {
    const val MAX_URI_LENGTH: Int = 1024
    const val MAX_ROUTE_LENGTH: Int = 512

    /**
     * Closed set of safe non-sensitive query keys permitted inside an opaque `#/...` route.
     * Everything else (especially `token`, `cookie`, `prompt`, `text`, `auth`, etc.) is rejected.
     */
    val ALLOWED_ROUTE_QUERY_KEYS: Map<String, Set<String>> = mapOf(
        "date" to setOf("today"),
        "tab" to setOf("diff", "artifacts"),
    )

    fun build(
        origin: Origin,
        hashRoute: String,
    ): RouteHandoffQRResult {
        val originString = origin.serialized
        val normalized = try {
            ServerURLNormalizer.normalize(originString)
        } catch (e: ServerURLValidationError) {
            return RouteHandoffQRResult.Failure(RouteHandoffQRError.InvalidOrigin(e))
        }
        if (normalized != originString) {
            return RouteHandoffQRResult.Failure(RouteHandoffQRError.NonOriginUrl)
        }
        if (RouteHandoffQRParser.containsForbiddenSecret(originString)) {
            return RouteHandoffQRResult.Failure(RouteHandoffQRError.SecretDetected)
        }

        val safeRoute = when (val validated = RouteHandoffQRParser.validateOpaqueHashRoute(hashRoute)) {
            is RouteValidationResult.Valid -> validated.route
            is RouteValidationResult.Invalid -> return RouteHandoffQRResult.Failure(validated.error)
        }

        val uri = encodeUri(origin = origin, hashRoute = safeRoute)
        if (uri.length > MAX_URI_LENGTH) {
            return RouteHandoffQRResult.Failure(RouteHandoffQRError.TooLong)
        }
        // Round-trip verify through parser so builder can NEVER emit an invalid or secret URI.
        return RouteHandoffQRParser.parse(uri)
    }

    fun build(
        profile: ServerProfile,
        hashRoute: String,
    ): RouteHandoffQRResult {
        val origin = profile.origin
            ?: return RouteHandoffQRResult.Failure(RouteHandoffQRError.InvalidOrigin(ServerURLValidationError.InvalidURL))
        return build(origin = origin, hashRoute = hashRoute)
    }

    /**
     * Builds a zero-secret handoff QR from the WebView's current URL, verifying [OriginGuard]
     * matches [profile] and stripping any query string from the outer HTTP URL so ONLY
     * `profile.origin` + the validated `#/...` route are encoded.
     */
    fun buildFromCurrentUrl(
        currentUrl: String?,
        profile: ServerProfile,
    ): RouteHandoffQRResult {
        val origin = profile.origin
            ?: return RouteHandoffQRResult.Failure(RouteHandoffQRError.InvalidOrigin(ServerURLValidationError.InvalidURL))
        val originGuard = OriginGuard.fromUrlString(profile.urlString)
            ?: return RouteHandoffQRResult.Failure(RouteHandoffQRError.InvalidOrigin(ServerURLValidationError.InvalidURL))

        val trimmedUrl = currentUrl?.trim().orEmpty()
        if (trimmedUrl.isEmpty()) {
            return build(origin = origin, hashRoute = "#/")
        }
        if (!originGuard.isSameOriginNavigation(trimmedUrl)) {
            return RouteHandoffQRResult.Failure(RouteHandoffQRError.OriginMismatch)
        }

        val uri = try {
            URI(trimmedUrl)
        } catch (_: Exception) {
            return RouteHandoffQRResult.Failure(RouteHandoffQRError.InvalidRoute)
        }
        val path = uri.rawPath.orEmpty()
        if (path == "/code" || path.startsWith("/code/")) {
            return RouteHandoffQRResult.Failure(RouteHandoffQRError.InvalidRoute)
        }

        val fragment = uri.rawFragment
        val rawRoute = if (!fragment.isNullOrEmpty()) "#$fragment" else "#/"
        return build(origin = origin, hashRoute = rawRoute)
    }

    /** Builds a zero-secret handoff QR for a `NativeDiffViewerScreen` session or planner chat. */
    fun buildForDiff(
        profile: ServerProfile,
        request: DiffViewerOpenRequest,
    ): RouteHandoffQRResult {
        val baseHash = when (request.kind) {
            DiffViewerTargetKind.SESSION -> FastPathRouteBuilder.sessionHash(
                sessionId = request.sessionId,
                hostId = request.hostId,
            )

            DiffViewerTargetKind.PLANNER_CHAT -> FastPathRouteBuilder.plannerChatHash(
                chatId = request.sessionId,
                hostId = request.hostId,
            )
        }
        val tabSuffix = when (request.initialTab) {
            DiffViewerTab.DIFF -> "?tab=diff"
            DiffViewerTab.ARTIFACTS -> "?tab=artifacts"
        }
        return build(profile = profile, hashRoute = "$baseHash$tabSuffix")
    }

    /** Builds a zero-secret handoff QR for a live coding or PTY terminal session. */
    fun buildForSession(
        profile: ServerProfile,
        sessionId: String,
        hostId: String? = null,
    ): RouteHandoffQRResult = build(
        profile = profile,
        hashRoute = FastPathRouteBuilder.sessionHash(sessionId = sessionId, hostId = hostId),
    )

    fun encodeUri(origin: Origin, hashRoute: String): String {
        val encodedOrigin = encodeQueryValue(origin.serialized)
        val encodedRoute = encodeQueryValue(hashRoute)
        return "pocketagent://handoff?url=$encodedOrigin&route=$encodedRoute"
    }

    private fun encodeQueryValue(raw: String): String =
        URLEncoder.encode(raw, Charsets.UTF_8.name()).replace("+", "%20")
}

sealed class RouteValidationResult {
    data class Valid(val route: String) : RouteValidationResult()
    data class Invalid(val error: RouteHandoffQRError) : RouteValidationResult()
}

/** Strict parser and zero-secret validator for `pocketagent://handoff?url=...&route=...` QR codes. */
object RouteHandoffQRParser {
    val ALLOWED_QUERY_PARAMETERS: Set<String> = setOf("url", "route")

    private val FORBIDDEN_PARAMETER_NAMES: Set<String> = setOf(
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
        "mastertoken",
        "master_token",
        "prompt",
        "prompts",
        "message",
        "messages",
        "text",
        "body",
        "content",
        "note",
        "transcript",
        "diff",
    )

    fun parse(raw: String?): RouteHandoffQRResult {
        val trimmed = raw?.trim().orEmpty()
        if (trimmed.isEmpty()) {
            return RouteHandoffQRResult.Failure(RouteHandoffQRError.Empty)
        }
        if (trimmed.length > RouteHandoffQRBuilder.MAX_URI_LENGTH) {
            return RouteHandoffQRResult.Failure(RouteHandoffQRError.TooLong)
        }
        if (trimmed.any { it.code < 0x20 || it.code == 0x7f || it == '\n' || it == '\r' }) {
            return RouteHandoffQRResult.Failure(RouteHandoffQRError.MalformedUri)
        }

        val schemeSep = trimmed.indexOf("://")
        if (schemeSep <= 0) {
            return RouteHandoffQRResult.Failure(RouteHandoffQRError.MalformedUri)
        }
        val scheme = trimmed.substring(0, schemeSep).lowercase()
        if (scheme != "pocketagent") {
            return RouteHandoffQRResult.Failure(RouteHandoffQRError.InvalidScheme)
        }

        val afterScheme = trimmed.substring(schemeSep + 3)
        val authority = afterScheme.takeWhile { it != '/' && it != '?' && it != '#' }
        if (authority.contains('@')) {
            return RouteHandoffQRResult.Failure(RouteHandoffQRError.EmbeddedCredentials)
        }

        val uri = try {
            URI(trimmed)
        } catch (_: Exception) {
            return RouteHandoffQRResult.Failure(RouteHandoffQRError.MalformedUri)
        }
        if (uri.rawUserInfo != null) {
            return RouteHandoffQRResult.Failure(RouteHandoffQRError.EmbeddedCredentials)
        }
        if (uri.host?.lowercase() != "handoff") {
            return RouteHandoffQRResult.Failure(RouteHandoffQRError.InvalidHost)
        }
        val path = uri.rawPath.orEmpty()
        if (path.isNotEmpty() && path != "/") {
            return RouteHandoffQRResult.Failure(RouteHandoffQRError.InvalidHost)
        }
        if (uri.rawFragment != null || trimmed.contains('#')) {
            return RouteHandoffQRResult.Failure(RouteHandoffQRError.FragmentNotAllowed)
        }
        val rawQuery = uri.rawQuery
        if (rawQuery.isNullOrEmpty()) {
            return RouteHandoffQRResult.Failure(RouteHandoffQRError.MissingOrigin)
        }

        val seenKeys = HashSet<String>()
        var rawOriginValue: String? = null
        var rawRouteValue: String? = null

        for (pair in rawQuery.split('&')) {
            if (pair.isEmpty()) continue
            val eq = pair.indexOf('=')
            val rawKey = if (eq >= 0) pair.substring(0, eq) else pair
            val rawVal = if (eq >= 0) pair.substring(eq + 1) else ""
            val key = percentDecode(rawKey)
                ?: return RouteHandoffQRResult.Failure(RouteHandoffQRError.MalformedUri)
            val value = percentDecode(rawVal)
                ?: return RouteHandoffQRResult.Failure(RouteHandoffQRError.MalformedUri)

            val lowerKey = key.lowercase()
            if (lowerKey in FORBIDDEN_PARAMETER_NAMES) {
                return RouteHandoffQRResult.Failure(RouteHandoffQRError.SecretDetected)
            }
            if (lowerKey !in ALLOWED_QUERY_PARAMETERS) {
                return RouteHandoffQRResult.Failure(RouteHandoffQRError.DisallowedQueryParameter(key))
            }
            if (!seenKeys.add(lowerKey)) {
                return RouteHandoffQRResult.Failure(RouteHandoffQRError.DuplicateQueryParameter(lowerKey))
            }
            when (lowerKey) {
                "url" -> rawOriginValue = value
                "route" -> rawRouteValue = value
            }
        }

        val trimmedOrigin = rawOriginValue?.trim().orEmpty()
        if (trimmedOrigin.isEmpty()) {
            return RouteHandoffQRResult.Failure(RouteHandoffQRError.MissingOrigin)
        }
        if (containsForbiddenSecret(trimmedOrigin)) {
            return RouteHandoffQRResult.Failure(RouteHandoffQRError.SecretDetected)
        }

        val normalizedOrigin = try {
            ServerURLNormalizer.normalize(trimmedOrigin)
        } catch (e: ServerURLValidationError) {
            return if (e == ServerURLValidationError.CredentialsNotAllowed) {
                RouteHandoffQRResult.Failure(RouteHandoffQRError.EmbeddedCredentials)
            } else {
                RouteHandoffQRResult.Failure(RouteHandoffQRError.InvalidOrigin(e))
            }
        }

        val origin = Origin.fromUrlString(normalizedOrigin)
            ?: return RouteHandoffQRResult.Failure(RouteHandoffQRError.InvalidOrigin(ServerURLValidationError.InvalidURL))
        val originGuard = OriginGuard.fromUrlString(normalizedOrigin)
            ?: return RouteHandoffQRResult.Failure(RouteHandoffQRError.InvalidOrigin(ServerURLValidationError.InvalidURL))
        if (!originGuard.isAllowed(normalizedOrigin, isMainFrame = true)) {
            return RouteHandoffQRResult.Failure(RouteHandoffQRError.InvalidOrigin(ServerURLValidationError.InvalidURL))
        }
        if (normalizedOrigin != origin.serialized) {
            return RouteHandoffQRResult.Failure(RouteHandoffQRError.NonOriginUrl)
        }

        val routeValue = rawRouteValue
            ?: return RouteHandoffQRResult.Failure(RouteHandoffQRError.MissingRoute)

        return when (val routeCheck = validateOpaqueHashRoute(routeValue)) {
            is RouteValidationResult.Valid ->
                RouteHandoffQRResult.Success(RouteHandoffQRPayload(origin = origin, hashRoute = routeCheck.route))

            is RouteValidationResult.Invalid ->
                RouteHandoffQRResult.Failure(routeCheck.error)
        }
    }

    fun validateOpaqueHashRoute(raw: String): RouteValidationResult {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) {
            return RouteValidationResult.Invalid(RouteHandoffQRError.MissingRoute)
        }
        if (trimmed.length > RouteHandoffQRBuilder.MAX_ROUTE_LENGTH) {
            return RouteValidationResult.Invalid(RouteHandoffQRError.TooLong)
        }
        if (trimmed.any { it.isWhitespace() || it.code < 0x20 || it.code == 0x7f }) {
            return RouteValidationResult.Invalid(RouteHandoffQRError.InvalidRoute)
        }
        if (trimmed.contains('\\') || trimmed.contains("..")) {
            return RouteValidationResult.Invalid(RouteHandoffQRError.InvalidRoute)
        }
        if (containsForbiddenSecret(trimmed)) {
            return RouteValidationResult.Invalid(RouteHandoffQRError.SecretDetected)
        }
        if (!trimmed.startsWith("#/")) {
            return RouteValidationResult.Invalid(RouteHandoffQRError.InvalidRoute)
        }
        val normalized = DeepLinkRouter.normalizeHashRoute(trimmed)
            ?: return RouteValidationResult.Invalid(RouteHandoffQRError.InvalidRoute)

        val body = normalized.drop(1) // strip leading '#'
        val qIdx = body.indexOf('?')
        val routePath = if (qIdx >= 0) body.substring(0, qIdx) else body
        val lowerPath = routePath.lowercase()
        if (lowerPath == "/code" ||
            lowerPath.startsWith("/code/") ||
            lowerPath.contains("://") ||
            lowerPath.contains("javascript:") ||
            lowerPath.contains("data:")
        ) {
            return RouteValidationResult.Invalid(RouteHandoffQRError.InvalidRoute)
        }

        for (seg in routePath.split('/')) {
            val decoded = percentDecode(seg) ?: seg
            if (decoded.contains("..") || decoded.contains('\\')) {
                return RouteValidationResult.Invalid(RouteHandoffQRError.InvalidRoute)
            }
            if (containsForbiddenSecret(decoded)) {
                return RouteValidationResult.Invalid(RouteHandoffQRError.SecretDetected)
            }
        }

        if (qIdx >= 0) {
            val queryString = body.substring(qIdx + 1)
            if (queryString.isEmpty()) {
                return RouteValidationResult.Invalid(RouteHandoffQRError.InvalidRoute)
            }
            val pairs = queryString.split('&')
            val seenRouteKeys = HashSet<String>()
            for (pair in pairs) {
                if (pair.isEmpty()) {
                    return RouteValidationResult.Invalid(RouteHandoffQRError.InvalidRoute)
                }
                val eq = pair.indexOf('=')
                val rawKey = if (eq >= 0) pair.substring(0, eq) else pair
                val rawVal = if (eq >= 0) pair.substring(eq + 1) else ""
                val key = (percentDecode(rawKey) ?: return RouteValidationResult.Invalid(RouteHandoffQRError.InvalidRoute))
                val value = (percentDecode(rawVal) ?: return RouteValidationResult.Invalid(RouteHandoffQRError.InvalidRoute)).trim()
                val lowerKey = key.lowercase()

                if (lowerKey in FORBIDDEN_PARAMETER_NAMES || containsForbiddenSecret(value)) {
                    return RouteValidationResult.Invalid(RouteHandoffQRError.SecretDetected)
                }
                val allowedValues = RouteHandoffQRBuilder.ALLOWED_ROUTE_QUERY_KEYS[lowerKey]
                    ?: return RouteValidationResult.Invalid(RouteHandoffQRError.DisallowedRouteQueryParameter(key))
                if (!seenRouteKeys.add(lowerKey)) {
                    return RouteValidationResult.Invalid(RouteHandoffQRError.DuplicateQueryParameter(lowerKey))
                }
                if (value.lowercase() !in allowedValues) {
                    return RouteValidationResult.Invalid(RouteHandoffQRError.DisallowedRouteQueryParameter(key))
                }
            }
        }

        return RouteValidationResult.Valid(normalized)
    }

    fun containsForbiddenSecret(text: String): Boolean {
        if (QRPairingParser.containsSecretPattern(text) || ProfileSyncSchemaGuard.containsSecretPattern(text)) {
            return true
        }
        val lower = text.lowercase()
        if (lower.contains("authorization=") ||
            lower.contains("cookie=") ||
            lower.contains("token=") ||
            lower.contains("secret=") ||
            lower.contains("password=") ||
            lower.contains("prompt=") ||
            (lower.contains("eyj") && text.contains('.') && text.length >= 40)
        ) {
            return true
        }
        return false
    }

    private fun percentDecode(raw: String): String? = try {
        // Preserve literal '+' as '+' (RFC 3986 percent decoding, not form-encoded spaces).
        URLDecoder.decode(raw.replace("+", "%2B"), Charsets.UTF_8.name())
    } catch (_: Exception) {
        null
    }
}
