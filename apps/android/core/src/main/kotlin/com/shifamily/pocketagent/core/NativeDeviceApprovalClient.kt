package com.shifamily.pocketagent.core

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import java.io.IOException
import java.util.Locale

// ---- PA-224 Native Pending Device Approval & Active Sessions (PA-415, mirroring iOS PA-403) ----
//
// Pure Kotlin/JVM, strictly memory-only, and compliant with every PA-224 invariant:
// - Never auto-approves; no timeout ever decays into approval.
// - Every approve/deny/revoke decision requires BOTH an explicit human action AND fresh
//   biometric / device-credential confirmation (`BiometricPrompt`), gated via
//   [DeviceApprovalConfirmationGate].
// - All requests target the root server origin (`/api/auth/device/*`, `/api/auth/sessions*`) —
//   NEVER proxied under `/h/<hostId>/`.
// - The `XXXX-XXXX` user code is sent ONLY in the JSON request body — NEVER in a URL path or
//   query parameter, and never logged.
// - All in-memory state is wiped immediately on App Lock, logout, server switch, or deletion.

object DeviceApprovalCodeFormatter {
    const val CODE_CHARACTER_COUNT: Int = 8
    const val MIN_LOOKUP_CHARACTER_COUNT: Int = 4

    /**
     * Formats user-typed or pasted input into canonical `XXXX-XXXX` (max 8 uppercase ASCII
     * alphanumerics), discarding spaces, dashes, and noise.
     */
    fun format(raw: String): String {
        val cleaned = stripNonAlphanumerics(raw)
        if (cleaned.length <= 4) return cleaned
        return "${cleaned.substring(0, 4)}-${cleaned.substring(4)}"
    }

    /** Strips everything outside ASCII `A-Z` / `0-9`, uppercased, capped to 8 chars. */
    fun stripNonAlphanumerics(raw: String): String {
        val out = StringBuilder(CODE_CHARACTER_COUNT)
        val upper = raw.uppercase(Locale.US)
        for (ch in upper) {
            if (out.length >= CODE_CHARACTER_COUNT) break
            if ((ch in 'A'..'Z') || (ch in '0'..'9')) {
                out.append(ch)
            }
        }
        return out.toString()
    }

    /** True when the input contains all 8 code characters (`XXXX-XXXX`). */
    fun isComplete(raw: String): Boolean = stripNonAlphanumerics(raw).length == CODE_CHARACTER_COUNT

    /** True when the input is at least 4 characters (matches server/web lookup threshold). */
    fun isLookupReady(raw: String): Boolean =
        stripNonAlphanumerics(raw).length >= MIN_LOOKUP_CHARACTER_COUNT
}

object DeviceApprovalUserAgentParser {
    /**
     * Human-readable device + client summary derived from a `User-Agent` header.
     * Mirrors `formatUserAgentSummary` in `apps/web/src/agent/device-auth.ts` while also
     * recognizing native PocketAgent Android/iOS/iPadOS/macOS clients.
     */
    fun summarize(userAgent: String?): String {
        val raw = userAgent?.trim().orEmpty()
        if (raw.isEmpty()) return "Unknown device"

        val client = when {
            raw.contains("PocketAgentAndroid", ignoreCase = true) -> "PocketAgent Android"
            raw.contains("PocketAgentMac", ignoreCase = true) -> "PocketAgent Mac"
            raw.contains("PocketAgent", ignoreCase = true) -> "PocketAgent App"
            raw.contains("Edg/") -> "Edge"
            raw.contains("OPR/") || raw.contains("Opera") -> "Opera"
            raw.contains("Firefox/") -> "Firefox"
            raw.contains("CriOS/") || raw.contains("Chrome/") -> "Chrome"
            raw.contains("Safari/") -> "Safari"
            raw.contains("curl/", ignoreCase = true) -> "curl"
            else -> "Browser"
        }

        val platform = when {
            raw.contains("iPhone") -> "iPhone"
            raw.contains("iPad") -> "iPad"
            raw.contains("Android") -> "Android"
            raw.contains("Macintosh") || raw.contains("Mac OS X") || raw.contains("macOS") -> "macOS"
            raw.contains("Windows") -> "Windows"
            raw.contains("Linux") -> "Linux"
            else -> null
        }

        if (platform != null) {
            if (client == "PocketAgent Mac" && platform == "macOS") return client
            if (client == "PocketAgent Android" && platform == "Android") return client
            return "$client on $platform"
        }
        return client
    }
}

object DeviceApprovalCountdown {
    /** Formats remaining TTL until [expiresAtMs] as `M:SS`, or `"Expired"` once reached. */
    fun formatRemaining(expiresAtMs: Long, nowMs: Long): String {
        val diffMs = expiresAtMs - nowMs
        if (diffMs <= 0L) return "Expired"
        val totalSec = (diffMs + 999L) / 1000L
        val mins = totalSec / 60L
        val secs = totalSec % 60L
        return String.format(Locale.US, "%d:%02d", mins, secs)
    }

    fun isExpired(expiresAtMs: Long, nowMs: Long): Boolean = expiresAtMs <= nowMs
}

// ---- Wire DTOs (Strictly Non-Secret) ----

/** Mirrors `DeviceAuthPendingInfo` in `packages/protocol/src/device-auth.ts`. */
@Serializable
data class DeviceAuthPendingRequestDto(
    val userCode: String,
    val userAgent: String? = null,
    val ip: String,
    val createdAt: Long,
    val expiresAt: Long,
) {
    val deviceLabel: String
        get() = DeviceApprovalUserAgentParser.summarize(userAgent)

    fun isExpired(atMs: Long): Boolean = DeviceApprovalCountdown.isExpired(expiresAt, atMs)

    fun remainingText(atMs: Long): String = DeviceApprovalCountdown.formatRemaining(expiresAt, atMs)
}

/** Mirrors `DeviceAuthLookupResponse` in `packages/protocol/src/device-auth.ts`. */
@Serializable
data class DeviceAuthLookupResponseDto(
    val request: DeviceAuthPendingRequestDto,
)

/** Mirrors `DeviceAuthApproveResponse` in `packages/protocol/src/device-auth.ts`. */
@Serializable
data class DeviceAuthApproveResponseDto(
    val ok: Boolean,
    val userAgent: String? = null,
    val ip: String,
    val createdAt: Long,
    val expiresAt: Long,
) {
    val deviceLabel: String
        get() = DeviceApprovalUserAgentParser.summarize(userAgent)
}

/** Mirrors `DeviceAuthDenyResponse` in `packages/protocol/src/device-auth.ts`. */
@Serializable
data class DeviceAuthDenyResponseDto(
    val ok: Boolean,
)

/**
 * Mirrors `AuthSessionSummary` in `packages/protocol/src/device-auth.ts`.
 * Uses non-reversible SHA-256 derived public [id] & [idPrefix]; never holds raw cookies.
 */
@Serializable
data class AuthSessionSummaryDto(
    val id: String,
    val idPrefix: String,
    val userAgent: String? = null,
    val createdAt: Long,
    val lastSeenAt: Long,
    val expiresAt: Long,
    val current: Boolean,
) {
    val deviceLabel: String
        get() = DeviceApprovalUserAgentParser.summarize(userAgent)
}

/** Mirrors `AuthSessionListResponse` in `packages/protocol/src/device-auth.ts`. */
@Serializable
data class AuthSessionListResponseDto(
    val sessions: List<AuthSessionSummaryDto>,
)

/** Mirrors `RevokeAuthSessionResponse` in `packages/protocol/src/device-auth.ts`. */
@Serializable
data class RevokeAuthSessionResponseDto(
    val ok: Boolean,
    val revokedCurrent: Boolean,
)

// ---- Explicit Human + Biometric Confirmation Gate (PA-224 Invariant) ----

enum class DeviceApprovalDecision {
    APPROVE,
    DENY,
}

sealed class NativeDeviceApprovalError(val userMessage: String) : IOException(userMessage) {
    data object AppLocked :
        NativeDeviceApprovalError("Unlock PocketAgent to review or approve device sign-in requests.")

    data object NotConfigured :
        NativeDeviceApprovalError("No PocketAgent server is configured.")

    data object SignedOut :
        NativeDeviceApprovalError("Sign in to this server before approving another device.")

    data object CookieSessionRequired :
        NativeDeviceApprovalError("Device approval requires an active browser cookie session on this server.")

    data object InvalidCodeFormat :
        NativeDeviceApprovalError("Enter the 8-character XXXX-XXXX verification code shown on the other device.")

    data object CodeMismatch :
        NativeDeviceApprovalError("The pending device code changed while confirming. Review the code again before approving or denying.")

    data class InvalidOrExpiredCode(val detail: String = "") :
        NativeDeviceApprovalError(detail.ifBlank { "Invalid or expired device code." })

    data object ExpiredRequest :
        NativeDeviceApprovalError("This device sign-in code has expired. Start a fresh request on the other device.")

    data object ExplicitHumanConfirmationRequired :
        NativeDeviceApprovalError("Explicit human confirmation is required before approving or denying a device.")

    data object BiometricConfirmationRequired :
        NativeDeviceApprovalError("Biometric or device lock confirmation is required before completing this action.")

    data object RateLimited :
        NativeDeviceApprovalError("Too many attempts. Wait a minute and try again.")

    data object CrossOriginRedirectRefused :
        NativeDeviceApprovalError("Refused an unexpected cross-origin redirect from the server.")

    data class ServerError(val statusCode: Int, val detail: String = "") :
        NativeDeviceApprovalError(detail.ifBlank { "Server returned HTTP $statusCode." })

    data class NetworkError(val detail: String = "") :
        NativeDeviceApprovalError(detail.ifBlank { "Could not reach your PocketAgent server." })

    data class DecodingError(val detail: String = "") :
        NativeDeviceApprovalError(detail.ifBlank { "Unexpected server response format." })
}

/**
 * Proof token that BOTH explicit human action AND fresh biometric / device-credential
 * verification (`BiometricPrompt`) succeeded for a specific non-expired PA-224 request.
 *
 * Constructor is `internal` so `:app` callers MUST obtain tokens exclusively through
 * [DeviceApprovalConfirmationGate.verify].
 */
@ConsistentCopyVisibility
data class DeviceApprovalConfirmationToken internal constructor(
    val userCode: String,
    val decision: DeviceApprovalDecision,
    val verifiedAtMs: Long,
)

/**
 * Pure JVM confirmation gate enforcing every PA-224 & PA-415 invariant:
 * - App Lock must be unlocked.
 * - Explicit human action must be `true` (never auto-approved or timer-triggered).
 * - Fresh `BiometricPrompt` biometric / device-credential authentication must have succeeded.
 * - The looked-up request must NOT be expired (no timeout ever decays into approval).
 */
object DeviceApprovalConfirmationGate {
    fun verify(
        request: DeviceAuthPendingRequestDto,
        decision: DeviceApprovalDecision,
        isLocked: Boolean,
        explicitHumanAction: Boolean,
        biometricAuthenticated: Boolean,
        nowMs: Long = System.currentTimeMillis(),
        expectedUserCode: String? = null,
    ): Result<DeviceApprovalConfirmationToken> {
        if (!AppLockPolicy.allowsDeviceApprovalAction(isLocked = isLocked)) {
            return Result.failure(NativeDeviceApprovalError.AppLocked)
        }
        if (!explicitHumanAction) {
            return Result.failure(NativeDeviceApprovalError.ExplicitHumanConfirmationRequired)
        }
        if (!biometricAuthenticated) {
            return Result.failure(NativeDeviceApprovalError.BiometricConfirmationRequired)
        }
        if (request.isExpired(atMs = nowMs)) {
            return Result.failure(NativeDeviceApprovalError.ExpiredRequest)
        }
        val formatted = DeviceApprovalCodeFormatter.format(request.userCode)
        if (!DeviceApprovalCodeFormatter.isComplete(formatted)) {
            return Result.failure(NativeDeviceApprovalError.InvalidCodeFormat)
        }
        if (expectedUserCode != null) {
            val expectedFormatted = DeviceApprovalCodeFormatter.format(expectedUserCode)
            if (!DeviceApprovalCodeFormatter.isComplete(expectedFormatted) || expectedFormatted != formatted) {
                return Result.failure(NativeDeviceApprovalError.CodeMismatch)
            }
        }
        return Result.success(
            DeviceApprovalConfirmationToken(
                userCode = formatted,
                decision = decision,
                verifiedAtMs = nowMs,
            ),
        )
    }

    fun verifySessionRevocation(
        sessionPublicId: String,
        isLocked: Boolean,
        explicitHumanAction: Boolean,
        biometricAuthenticated: Boolean,
    ): Result<String> {
        if (!AppLockPolicy.allowsDeviceApprovalAction(isLocked = isLocked)) {
            return Result.failure(NativeDeviceApprovalError.AppLocked)
        }
        if (!explicitHumanAction) {
            return Result.failure(NativeDeviceApprovalError.ExplicitHumanConfirmationRequired)
        }
        if (!biometricAuthenticated) {
            return Result.failure(NativeDeviceApprovalError.BiometricConfirmationRequired)
        }
        val trimmed = sessionPublicId.trim()
        if (!NativeChromeValidator.isValidOpaqueId(trimmed)) {
            return Result.failure(NativeDeviceApprovalError.InvalidCodeFormat)
        }
        return Result.success(trimmed)
    }
}

// ---- Strict Origin-Root Request Builders (Never Proxied Under `/h/<hostId>/`) ----

object NativeDeviceApprovalRequestBuilder {
    @Serializable
    private data class UserCodeBody(
        val userCode: String,
    )

    private val strictJson = Json { encodeDefaults = true }

    /**
     * Builds `POST /api/auth/device/lookup` with `userCode` strictly in the JSON body
     * (never in the URL, never proxied through `/h/<hostId>/`).
     */
    fun lookupRequest(
        baseUrlString: String,
        userCode: String,
        cookieHeader: String,
    ): HttpRequest? {
        val formatted = DeviceApprovalCodeFormatter.format(userCode)
        if (!DeviceApprovalCodeFormatter.isLookupReady(formatted)) return null
        return makeJsonPost(
            baseUrlString = baseUrlString,
            path = "/api/auth/device/lookup",
            payload = strictJson.encodeToString(UserCodeBody(userCode = formatted)),
            cookieHeader = cookieHeader,
        )
    }

    /** Builds `POST /api/auth/device/approve` requiring a verified [DeviceApprovalConfirmationToken]. */
    fun approveRequest(
        baseUrlString: String,
        confirmation: DeviceApprovalConfirmationToken,
        cookieHeader: String,
    ): HttpRequest? {
        if (confirmation.decision != DeviceApprovalDecision.APPROVE) return null
        return makeJsonPost(
            baseUrlString = baseUrlString,
            path = "/api/auth/device/approve",
            payload = strictJson.encodeToString(UserCodeBody(userCode = confirmation.userCode)),
            cookieHeader = cookieHeader,
        )
    }

    /** Builds `POST /api/auth/device/deny` requiring a verified [DeviceApprovalConfirmationToken]. */
    fun denyRequest(
        baseUrlString: String,
        confirmation: DeviceApprovalConfirmationToken,
        cookieHeader: String,
    ): HttpRequest? {
        if (confirmation.decision != DeviceApprovalDecision.DENY) return null
        return makeJsonPost(
            baseUrlString = baseUrlString,
            path = "/api/auth/device/deny",
            payload = strictJson.encodeToString(UserCodeBody(userCode = confirmation.userCode)),
            cookieHeader = cookieHeader,
        )
    }

    /** Builds `GET /api/auth/sessions` on the root origin (never proxied). */
    fun listSessionsRequest(
        baseUrlString: String,
        cookieHeader: String,
    ): HttpRequest? {
        val normalized = runCatching { ServerURLNormalizer.normalize(baseUrlString) }.getOrNull()
            ?: return null
        return HttpRequest(
            url = "$normalized/api/auth/sessions",
            method = "GET",
            headers = mapOf(
                "Accept" to "application/json",
                "Cookie" to cookieHeader,
            ),
        )
    }

    /** Builds `DELETE /api/auth/sessions/:id` on the root origin (never proxied). */
    fun revokeSessionRequest(
        baseUrlString: String,
        sessionPublicId: String,
        cookieHeader: String,
    ): HttpRequest? {
        val trimmed = sessionPublicId.trim()
        if (!NativeChromeValidator.isValidOpaqueId(trimmed)) return null
        val normalized = runCatching { ServerURLNormalizer.normalize(baseUrlString) }.getOrNull()
            ?: return null
        val encodedId = AttentionInboxRequestBuilder.encodeSegment(trimmed)
        return HttpRequest(
            url = "$normalized/api/auth/sessions/$encodedId",
            method = "DELETE",
            headers = mapOf(
                "Accept" to "application/json",
                "Cookie" to cookieHeader,
            ),
        )
    }

    private fun makeJsonPost(
        baseUrlString: String,
        path: String,
        payload: String,
        cookieHeader: String,
    ): HttpRequest? {
        val normalized = runCatching { ServerURLNormalizer.normalize(baseUrlString) }.getOrNull()
            ?: return null
        return HttpRequest(
            url = "$normalized$path",
            method = "POST",
            headers = mapOf(
                "Content-Type" to "application/json; charset=utf-8",
                "Accept" to "application/json",
                "Cookie" to cookieHeader,
            ),
            body = payload.toByteArray(Charsets.UTF_8),
        )
    }
}

// ---- Service Interface & Network Client ----

interface NativeDeviceApprovalService {
    suspend fun lookupDevice(
        profile: ServerProfile,
        userCode: String,
    ): DeviceAuthPendingRequestDto

    suspend fun approveDevice(
        profile: ServerProfile,
        confirmation: DeviceApprovalConfirmationToken,
    ): DeviceAuthApproveResponseDto

    suspend fun denyDevice(
        profile: ServerProfile,
        confirmation: DeviceApprovalConfirmationToken,
    ): DeviceAuthDenyResponseDto

    suspend fun fetchActiveSessions(
        profile: ServerProfile,
    ): List<AuthSessionSummaryDto>

    suspend fun revokeSession(
        profile: ServerProfile,
        sessionPublicId: String,
    ): RevokeAuthSessionResponseDto
}

class NativeDeviceApprovalClient(
    private val transport: HeadlessHttpTransport,
    private val cookieHeaderProvider: (Origin) -> String?,
) : NativeDeviceApprovalService {

    private val json = Json {
        ignoreUnknownKeys = true
        isLenient = true
    }

    override suspend fun lookupDevice(
        profile: ServerProfile,
        userCode: String,
    ): DeviceAuthPendingRequestDto {
        val (originGuard, cookie) = resolveAuthContext(profile)
        val req = NativeDeviceApprovalRequestBuilder.lookupRequest(
            baseUrlString = profile.urlString,
            userCode = userCode,
            cookieHeader = cookie,
        ) ?: throw NativeDeviceApprovalError.InvalidCodeFormat
        val resp = perform(req, originGuard)
        validateStatus(resp.statusCode, resp.body)
        return try {
            json.decodeFromString<DeviceAuthLookupResponseDto>(resp.body.toString(Charsets.UTF_8)).request
        } catch (_: Exception) {
            throw NativeDeviceApprovalError.DecodingError("Could not read device sign-in details.")
        }
    }

    override suspend fun approveDevice(
        profile: ServerProfile,
        confirmation: DeviceApprovalConfirmationToken,
    ): DeviceAuthApproveResponseDto {
        if (confirmation.decision != DeviceApprovalDecision.APPROVE) {
            throw NativeDeviceApprovalError.ExplicitHumanConfirmationRequired
        }
        val (originGuard, cookie) = resolveAuthContext(profile)
        val req = NativeDeviceApprovalRequestBuilder.approveRequest(
            baseUrlString = profile.urlString,
            confirmation = confirmation,
            cookieHeader = cookie,
        ) ?: throw NativeDeviceApprovalError.InvalidCodeFormat
        val resp = perform(req, originGuard)
        validateStatus(resp.statusCode, resp.body)
        return try {
            json.decodeFromString<DeviceAuthApproveResponseDto>(resp.body.toString(Charsets.UTF_8))
        } catch (_: Exception) {
            throw NativeDeviceApprovalError.DecodingError("Could not read approval confirmation.")
        }
    }

    override suspend fun denyDevice(
        profile: ServerProfile,
        confirmation: DeviceApprovalConfirmationToken,
    ): DeviceAuthDenyResponseDto {
        if (confirmation.decision != DeviceApprovalDecision.DENY) {
            throw NativeDeviceApprovalError.ExplicitHumanConfirmationRequired
        }
        val (originGuard, cookie) = resolveAuthContext(profile)
        val req = NativeDeviceApprovalRequestBuilder.denyRequest(
            baseUrlString = profile.urlString,
            confirmation = confirmation,
            cookieHeader = cookie,
        ) ?: throw NativeDeviceApprovalError.InvalidCodeFormat
        val resp = perform(req, originGuard)
        validateStatus(resp.statusCode, resp.body)
        return try {
            json.decodeFromString<DeviceAuthDenyResponseDto>(resp.body.toString(Charsets.UTF_8))
        } catch (_: Exception) {
            throw NativeDeviceApprovalError.DecodingError("Could not read denial confirmation.")
        }
    }

    override suspend fun fetchActiveSessions(
        profile: ServerProfile,
    ): List<AuthSessionSummaryDto> {
        val (originGuard, cookie) = resolveAuthContext(profile)
        val req = NativeDeviceApprovalRequestBuilder.listSessionsRequest(
            baseUrlString = profile.urlString,
            cookieHeader = cookie,
        ) ?: throw NativeDeviceApprovalError.NotConfigured
        val resp = perform(req, originGuard)
        validateStatus(resp.statusCode, resp.body)
        return try {
            json.decodeFromString<AuthSessionListResponseDto>(resp.body.toString(Charsets.UTF_8)).sessions
        } catch (_: Exception) {
            throw NativeDeviceApprovalError.DecodingError("Could not read active login sessions.")
        }
    }

    override suspend fun revokeSession(
        profile: ServerProfile,
        sessionPublicId: String,
    ): RevokeAuthSessionResponseDto {
        val (originGuard, cookie) = resolveAuthContext(profile)
        val req = NativeDeviceApprovalRequestBuilder.revokeSessionRequest(
            baseUrlString = profile.urlString,
            sessionPublicId = sessionPublicId,
            cookieHeader = cookie,
        ) ?: throw NativeDeviceApprovalError.InvalidCodeFormat
        val resp = perform(req, originGuard)
        validateStatus(resp.statusCode, resp.body)
        return try {
            json.decodeFromString<RevokeAuthSessionResponseDto>(resp.body.toString(Charsets.UTF_8))
        } catch (_: Exception) {
            throw NativeDeviceApprovalError.DecodingError("Could not read session sign-out confirmation.")
        }
    }

    private fun resolveAuthContext(profile: ServerProfile): Pair<OriginGuard, String> {
        val originGuard = OriginGuard.fromUrlString(profile.urlString)
            ?: throw NativeDeviceApprovalError.NotConfigured
        val cookie = cookieHeaderProvider(originGuard.allowedOrigin)?.trim().orEmpty()
        if (cookie.isEmpty()) {
            throw NativeDeviceApprovalError.SignedOut
        }
        return originGuard to cookie
    }

    private suspend fun perform(request: HttpRequest, originGuard: OriginGuard): HttpResponse =
        try {
            transport.execute(request, originGuard)
        } catch (err: CancellationException) {
            throw err
        } catch (err: HeadlessClientError) {
            when (err) {
                is HeadlessClientError.CrossOriginRedirectRefused ->
                    throw NativeDeviceApprovalError.CrossOriginRedirectRefused
                else -> throw NativeDeviceApprovalError.NetworkError(ZeroSecretRedactor.redact(err.userMessage))
            }
        } catch (_: SameOriginRedirectException) {
            throw NativeDeviceApprovalError.CrossOriginRedirectRefused
        } catch (err: Throwable) {
            throw NativeDeviceApprovalError.NetworkError(ZeroSecretRedactor.redact(err.message.orEmpty()))
        }

    @Serializable
    private data class ErrorEnvelope(
        val error: ErrorBody? = null,
    ) {
        @Serializable
        data class ErrorBody(
            val code: String? = null,
            val message: String? = null,
        )
    }

    private fun validateStatus(statusCode: Int, body: ByteArray) {
        if (statusCode in 200..299) return
        val envelope = runCatching {
            json.decodeFromString<ErrorEnvelope>(body.toString(Charsets.UTF_8))
        }.getOrNull()
        val safeMessage = ZeroSecretRedactor.redact(envelope?.error?.message.orEmpty())
        when (statusCode) {
            401 -> throw NativeDeviceApprovalError.SignedOut
            403 -> {
                if (envelope?.error?.code == "cookie_session_required") {
                    throw NativeDeviceApprovalError.CookieSessionRequired
                }
                throw NativeDeviceApprovalError.ServerError(403, safeMessage)
            }
            404 -> throw NativeDeviceApprovalError.InvalidOrExpiredCode(safeMessage)
            429 -> throw NativeDeviceApprovalError.RateLimited
            else -> throw NativeDeviceApprovalError.ServerError(statusCode, safeMessage)
        }
    }
}

// ---- Strictly In-Memory Store ----

data class NativeDeviceApprovalUiState(
    val codeInput: String = "",
    val pendingRequest: DeviceAuthPendingRequestDto? = null,
    val activeSessions: List<AuthSessionSummaryDto> = emptyList(),
    val isLookingUp: Boolean = false,
    val isSubmittingDecision: Boolean = false,
    val isLoadingSessions: Boolean = false,
    val revokingSessionIds: Set<String> = emptySet(),
    val errorMessage: String? = null,
    val noticeMessage: String? = null,
    val isLocked: Boolean = false,
    val requiresWebLogin: Boolean = false,
)

class NativeDeviceApprovalStore(
    private val service: NativeDeviceApprovalService,
    initialLocked: Boolean = false,
    private val clockMs: () -> Long = { System.currentTimeMillis() },
) {
    private val lock = Any()
    private val _state = MutableStateFlow(NativeDeviceApprovalUiState(isLocked = initialLocked))
    val state: StateFlow<NativeDeviceApprovalUiState> = _state.asStateFlow()
    val currentState: NativeDeviceApprovalUiState get() = _state.value

    @Volatile
    private var isLocked: Boolean = initialLocked

    private var generation: Long = 0L

    fun updateCodeInput(raw: String) {
        synchronized(lock) {
            if (isLocked) {
                _state.value = _state.value.copy(codeInput = "")
                return
            }
            _state.value = _state.value.copy(
                codeInput = DeviceApprovalCodeFormatter.format(raw),
                errorMessage = null,
            )
        }
    }

    fun cancelPendingReview() {
        synchronized(lock) {
            _state.value = _state.value.copy(
                pendingRequest = null,
                errorMessage = null,
            )
        }
    }

    suspend fun lookup(profile: ServerProfile?, rawCode: String? = null) {
        val (opGen, formatted) = synchronized(lock) {
            if (!AppLockPolicy.allowsDeviceApprovalAction(isLocked = isLocked)) {
                _state.value = _state.value.copy(errorMessage = NativeDeviceApprovalError.AppLocked.userMessage)
                return
            }
            if (profile == null) {
                _state.value = _state.value.copy(errorMessage = NativeDeviceApprovalError.NotConfigured.userMessage)
                return
            }
            val code = DeviceApprovalCodeFormatter.format(rawCode ?: _state.value.codeInput)
            if (!DeviceApprovalCodeFormatter.isLookupReady(code)) {
                _state.value = _state.value.copy(
                    codeInput = code,
                    errorMessage = NativeDeviceApprovalError.InvalidCodeFormat.userMessage,
                )
                return
            }
            _state.value = _state.value.copy(
                codeInput = code,
                isLookingUp = true,
                errorMessage = null,
                noticeMessage = null,
                requiresWebLogin = false,
            )
            generation to code
        }

        try {
            val found = service.lookupDevice(profile = profile!!, userCode = formatted)
            synchronized(lock) {
                if (generation != opGen || isLocked) return
                _state.value = _state.value.copy(
                    pendingRequest = found,
                    isLookingUp = false,
                )
            }
        } catch (err: CancellationException) {
            synchronized(lock) {
                if (generation == opGen) {
                    _state.value = _state.value.copy(isLookingUp = false)
                }
            }
            throw err
        } catch (err: Throwable) {
            val message = (err as? NativeDeviceApprovalError)?.userMessage
                ?: ZeroSecretRedactor.redact(err.message.orEmpty()).ifBlank { "Could not look up device code." }
            synchronized(lock) {
                if (generation != opGen || isLocked) return
                _state.value = _state.value.copy(
                    pendingRequest = null,
                    isLookingUp = false,
                    errorMessage = message,
                    requiresWebLogin = err is NativeDeviceApprovalError.SignedOut,
                )
            }
        }
    }

    /**
     * Approves the currently reviewed PA-224 request ONLY when BOTH explicit human confirmation
     * AND fresh biometric / device-credential authentication have succeeded. Never auto-approves.
     */
    suspend fun approvePending(
        profile: ServerProfile?,
        explicitHumanAction: Boolean,
        biometricAuthenticated: Boolean,
        nowMs: Long = clockMs(),
        expectedUserCode: String? = null,
    ): Boolean {
        val (opGen, confirmation, targetProfile) = synchronized(lock) {
            val request = _state.value.pendingRequest
            if (request == null) {
                _state.value = _state.value.copy(errorMessage = NativeDeviceApprovalError.InvalidCodeFormat.userMessage)
                return false
            }
            if (profile == null) {
                _state.value = _state.value.copy(errorMessage = NativeDeviceApprovalError.NotConfigured.userMessage)
                return false
            }
            val gate = DeviceApprovalConfirmationGate.verify(
                request = request,
                decision = DeviceApprovalDecision.APPROVE,
                isLocked = isLocked,
                explicitHumanAction = explicitHumanAction,
                biometricAuthenticated = biometricAuthenticated,
                nowMs = nowMs,
                expectedUserCode = expectedUserCode,
            )
            val token = gate.getOrElse { err ->
                val msg = (err as? NativeDeviceApprovalError)?.userMessage ?: err.message.orEmpty()
                _state.value = _state.value.copy(errorMessage = msg)
                return false
            }
            _state.value = _state.value.copy(
                isSubmittingDecision = true,
                errorMessage = null,
                noticeMessage = null,
            )
            Triple(generation, token, profile)
        }

        return try {
            val res = service.approveDevice(profile = targetProfile, confirmation = confirmation)
            val shouldRefreshSessions = synchronized(lock) {
                if (generation != opGen || isLocked) return false
                _state.value = _state.value.copy(
                    pendingRequest = null,
                    codeInput = "",
                    isSubmittingDecision = false,
                    noticeMessage = "Approved ${res.deviceLabel} (${res.ip}). The new device will finish signing in automatically.",
                )
                true
            }
            if (shouldRefreshSessions) {
                loadActiveSessions(profile = targetProfile)
            }
            true
        } catch (err: CancellationException) {
            synchronized(lock) {
                if (generation == opGen) {
                    _state.value = _state.value.copy(isSubmittingDecision = false)
                }
            }
            throw err
        } catch (err: Throwable) {
            val msg = (err as? NativeDeviceApprovalError)?.userMessage
                ?: ZeroSecretRedactor.redact(err.message.orEmpty()).ifBlank { "Approval failed." }
            synchronized(lock) {
                if (generation != opGen || isLocked) return false
                _state.value = _state.value.copy(
                    isSubmittingDecision = false,
                    errorMessage = msg,
                    requiresWebLogin = err is NativeDeviceApprovalError.SignedOut,
                )
            }
            false
        }
    }

    /**
     * Denies the currently reviewed PA-224 request ONLY after explicit human +
     * biometric / device-credential confirmation.
     */
    suspend fun denyPending(
        profile: ServerProfile?,
        explicitHumanAction: Boolean,
        biometricAuthenticated: Boolean,
        nowMs: Long = clockMs(),
        expectedUserCode: String? = null,
    ): Boolean {
        val (opGen, confirmation, targetProfile) = synchronized(lock) {
            val request = _state.value.pendingRequest
            if (request == null) {
                _state.value = _state.value.copy(errorMessage = NativeDeviceApprovalError.InvalidCodeFormat.userMessage)
                return false
            }
            if (profile == null) {
                _state.value = _state.value.copy(errorMessage = NativeDeviceApprovalError.NotConfigured.userMessage)
                return false
            }
            val gate = DeviceApprovalConfirmationGate.verify(
                request = request,
                decision = DeviceApprovalDecision.DENY,
                isLocked = isLocked,
                explicitHumanAction = explicitHumanAction,
                biometricAuthenticated = biometricAuthenticated,
                nowMs = nowMs,
                expectedUserCode = expectedUserCode,
            )
            val token = gate.getOrElse { err ->
                val msg = (err as? NativeDeviceApprovalError)?.userMessage ?: err.message.orEmpty()
                _state.value = _state.value.copy(errorMessage = msg)
                return false
            }
            _state.value = _state.value.copy(
                isSubmittingDecision = true,
                errorMessage = null,
                noticeMessage = null,
            )
            Triple(generation, token, profile)
        }

        return try {
            service.denyDevice(profile = targetProfile, confirmation = confirmation)
            synchronized(lock) {
                if (generation != opGen || isLocked) return false
                _state.value = _state.value.copy(
                    pendingRequest = null,
                    codeInput = "",
                    isSubmittingDecision = false,
                    noticeMessage = "Device sign-in request denied.",
                )
            }
            true
        } catch (err: CancellationException) {
            synchronized(lock) {
                if (generation == opGen) {
                    _state.value = _state.value.copy(isSubmittingDecision = false)
                }
            }
            throw err
        } catch (err: Throwable) {
            val msg = (err as? NativeDeviceApprovalError)?.userMessage
                ?: ZeroSecretRedactor.redact(err.message.orEmpty()).ifBlank { "Denial failed." }
            synchronized(lock) {
                if (generation != opGen || isLocked) return false
                _state.value = _state.value.copy(
                    isSubmittingDecision = false,
                    errorMessage = msg,
                    requiresWebLogin = err is NativeDeviceApprovalError.SignedOut,
                )
            }
            false
        }
    }

    suspend fun loadActiveSessions(profile: ServerProfile?) {
        val opGen = synchronized(lock) {
            if (!AppLockPolicy.allowsDeviceApprovalAction(isLocked = isLocked) || profile == null) {
                return
            }
            _state.value = _state.value.copy(isLoadingSessions = true)
            generation
        }

        try {
            val sessions = service.fetchActiveSessions(profile = profile!!)
            synchronized(lock) {
                if (generation != opGen || isLocked) return
                _state.value = _state.value.copy(
                    activeSessions = sessions,
                    isLoadingSessions = false,
                    requiresWebLogin = false,
                )
            }
        } catch (err: CancellationException) {
            synchronized(lock) {
                if (generation == opGen) {
                    _state.value = _state.value.copy(isLoadingSessions = false)
                }
            }
            throw err
        } catch (err: Throwable) {
            synchronized(lock) {
                if (generation != opGen || isLocked) return
                val isAuthErr = err is NativeDeviceApprovalError.SignedOut ||
                    err is NativeDeviceApprovalError.CookieSessionRequired
                _state.value = _state.value.copy(
                    activeSessions = if (isAuthErr) emptyList() else _state.value.activeSessions,
                    isLoadingSessions = false,
                    errorMessage = if (isAuthErr) err.userMessage else _state.value.errorMessage,
                    requiresWebLogin = err is NativeDeviceApprovalError.SignedOut,
                )
            }
        }
    }

    suspend fun revokeSession(
        profile: ServerProfile?,
        sessionPublicId: String,
        explicitHumanAction: Boolean,
        biometricAuthenticated: Boolean,
    ): RevokeAuthSessionResponseDto? {
        val (opGen, validatedId, targetProfile) = synchronized(lock) {
            if (profile == null) {
                _state.value = _state.value.copy(errorMessage = NativeDeviceApprovalError.NotConfigured.userMessage)
                return null
            }
            val gate = DeviceApprovalConfirmationGate.verifySessionRevocation(
                sessionPublicId = sessionPublicId,
                isLocked = isLocked,
                explicitHumanAction = explicitHumanAction,
                biometricAuthenticated = biometricAuthenticated,
            )
            val id = gate.getOrElse { err ->
                val msg = (err as? NativeDeviceApprovalError)?.userMessage ?: err.message.orEmpty()
                _state.value = _state.value.copy(errorMessage = msg)
                return null
            }
            _state.value = _state.value.copy(
                revokingSessionIds = _state.value.revokingSessionIds + id,
                errorMessage = null,
            )
            Triple(generation, id, profile)
        }

        return try {
            val outcome = service.revokeSession(profile = targetProfile, sessionPublicId = validatedId)
            synchronized(lock) {
                if (generation != opGen || isLocked) return null
                _state.value = _state.value.copy(
                    activeSessions = _state.value.activeSessions.filterNot { it.id == validatedId },
                    revokingSessionIds = _state.value.revokingSessionIds - validatedId,
                    noticeMessage = if (outcome.revokedCurrent) {
                        "Signed out this session."
                    } else {
                        "Signed out the selected device session."
                    },
                )
            }
            outcome
        } catch (err: CancellationException) {
            synchronized(lock) {
                if (generation == opGen) {
                    _state.value = _state.value.copy(
                        revokingSessionIds = _state.value.revokingSessionIds - validatedId,
                    )
                }
            }
            throw err
        } catch (err: Throwable) {
            val msg = (err as? NativeDeviceApprovalError)?.userMessage
                ?: ZeroSecretRedactor.redact(err.message.orEmpty()).ifBlank { "Could not sign out session." }
            synchronized(lock) {
                if (generation != opGen || isLocked) return null
                _state.value = _state.value.copy(
                    revokingSessionIds = _state.value.revokingSessionIds - validatedId,
                    errorMessage = msg,
                    requiresWebLogin = err is NativeDeviceApprovalError.SignedOut,
                )
            }
            null
        }
    }

    // ---- Immediate Memory Wipe (App Lock, Logout, Server Switch/Delete) ----

    fun setLocked(locked: Boolean) {
        synchronized(lock) {
            isLocked = locked
            if (locked) {
                clearLocked()
            } else {
                _state.value = _state.value.copy(isLocked = false)
            }
        }
    }

    fun setAuthenticated(authenticated: Boolean) {
        if (!authenticated) {
            clearAll()
        } else {
            synchronized(lock) {
                if (!isLocked) {
                    _state.value = _state.value.copy(requiresWebLogin = false)
                }
            }
        }
    }

    fun handleServerSwitched() = clearAll()

    fun handleServerDeleted() = clearAll()

    fun clearAll() {
        synchronized(lock) {
            clearLocked()
        }
    }

    private fun clearLocked() {
        generation += 1L
        _state.value = NativeDeviceApprovalUiState(isLocked = isLocked)
    }
}
