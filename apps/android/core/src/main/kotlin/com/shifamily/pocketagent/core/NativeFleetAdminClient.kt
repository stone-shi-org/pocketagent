package com.shifamily.pocketagent.core

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import java.io.IOException
import java.net.URI
import java.net.URLDecoder
import java.util.Locale
import java.util.UUID
import kotlin.math.max
import kotlin.math.min

// ---- Native Fleet Admin Console Client, Models & Store (PA-415, mirroring iOS PA-403) ----
//
// Pure Kotlin/JVM, strictly memory-only.
//
// Security & operational invariants:
// 1. Restart payload strictness: `POST [/h/<hostId>]/api/admin/restart` sends `{"force": <Boolean>}`
//    ONLY — never an image, tag, version, URL, or path (PA-69).
// 2. Closed-enum Agent CLI IDs: `POST [/h/<hostId>]/api/agents/install` accepts ONLY
//    [InstallableAgentCliId] (`claude`, `codex`, `opencode`, `agy`, `pi` — matching
//    `INSTALLABLE_AGENT_IDS` in `packages/protocol/src/agent-install.ts`) + [AgentInstallAction] —
//    never raw executables, argv, package names, or URLs.
// 3. Zero-secret redaction: Provider, Custom Claude Profile, Model, and outbound MCP Server models
//    omit all secret fields and pass URLs/errors/descriptions/logs through [ZeroSecretRedactor].
// 4. Post-restart liveness proof: always probes live `GET [/h/<hostId>]/health` (with cookie on Hub)
//    via [FleetRestartLivenessTracker], requiring a strict uptime reset or observed down-then-up
//    transition before reporting back online (never trusting Hub's 30 s cached `online` flag).
// 5. Strictly memory-only & host-scoped: in-flight CLI/provider refreshes are guarded by
//    `generation` + `hostScopeGeneration` + `selectedHostId`, install jobs are isolated per host
//    key, and all state is wiped immediately on App Lock, logout, server switch, or deletion.

// ---- Zero-Secret Redactor ----

object ZeroSecretRedactor {
    private const val REDACTED_PLACEHOLDER = "[REDACTED]"

    private val sensitiveQueryParamNames: Set<String> = setOf(
        "api_key", "apikey", "key", "token", "access_token", "refresh_token",
        "secret", "webhook_secret", "bearer", "authorization", "auth",
        "password", "passwd", "pwd", "cookie", "sid", "session_id",
        "pocketagent_sid", "pocketagent_hub_sid", "device_secret",
    )

    private val secretTokenPrefixes: List<String> = listOf(
        "pah_", "pam_", "pan_", "phm_", "pax_", "pab_", "pad_",
        "sk-ant-", "sk-proj-", "sk-", "ghp_", "gho_", "ghu_", "ghs_", "ghr_",
        "xoxb-", "xoxp-", "xoxa-", "aiza", "whsec_", "rk_live_", "sk_live_",
    )

    private val pemPrivateKeyRegex = Regex(
        """-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----""",
    )
    private val pemHeaderRegex = Regex("""-----BEGIN [A-Z0-9 ]+-----""")
    private val urlUserInfoRegex = Regex("""(https?://)([^/\s@]+)@""")
    private val authHeaderRegex = Regex(
        """\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{6,}""",
        RegexOption.IGNORE_CASE,
    )
    private val cookieHeaderRegex = Regex(
        """\b(set-cookie|cookie)\s*:\s*[^\r\n]+""",
        RegexOption.IGNORE_CASE,
    )
    private val sessionCookieRegex = Regex(
        """\b(pocketagent_sid|pocketagent_hub_sid)=[^\s;,'"&]+""",
        RegexOption.IGNORE_CASE,
    )
    private val keyValueSecretRegex = Regex(
        """\b(api[_-]?key|access[_-]?token|refresh[_-]?token|bearer[_-]?token|webhook[_-]?secret|client[_-]?secret|auth[_-]?token|device[_-]?secret|secret|password|passwd|token)\s*([=:])\s*['"]?[^\s'",;&\)\}]+['"]?""",
        RegexOption.IGNORE_CASE,
    )
    private val vendorTokenRegex = Regex(
        """\b(?:pah_|pam_|pan_|phm_|pax_|pab_|pad_|whsec_|sk-ant-|sk-proj-|sk-|ghp_|gho_|ghu_|ghs_|ghr_|xoxb-|xoxp-|xoxa-|AIza|rk_live_|sk_live_)[A-Za-z0-9._-]{8,}""",
    )
    private val jwtRegex = Regex(
        """\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b""",
    )
    private val tokenSeparators = charArrayOf(
        ' ', '\t', '\r', '\n', '=', ':', '"', '\'', '(', ')', '?', '&', ';', '/', '#', ',', '{', '}',
    )

    /**
     * Scrubs any secret-like tokens, bearer headers, cookies, PEM keys, JWTs, inline
     * credentials, or sensitive key-value assignments from a string before display.
     */
    fun redact(raw: String): String {
        if (raw.isEmpty()) return raw
        var text = raw
        text = pemPrivateKeyRegex.replace(text, REDACTED_PLACEHOLDER)
        text = pemHeaderRegex.replace(text, REDACTED_PLACEHOLDER)
        text = urlUserInfoRegex.replace(text) { m -> "${m.groupValues[1]}$REDACTED_PLACEHOLDER@" }
        text = authHeaderRegex.replace(text) { m -> "${m.groupValues[1]} $REDACTED_PLACEHOLDER" }
        text = cookieHeaderRegex.replace(text) { m -> "${m.groupValues[1]}: $REDACTED_PLACEHOLDER" }
        text = sessionCookieRegex.replace(text) { m -> "${m.groupValues[1]}=$REDACTED_PLACEHOLDER" }
        text = keyValueSecretRegex.replace(text) { m ->
            val key = m.groupValues[1]
            val sep = m.groupValues[2]
            "$key$sep$REDACTED_PLACEHOLDER"
        }
        text = jwtRegex.replace(text, REDACTED_PLACEHOLDER)
        text = vendorTokenRegex.replace(text, REDACTED_PLACEHOLDER)
        return text
    }

    fun redactOptional(raw: String?): String? {
        val trimmed = raw?.trim().orEmpty()
        if (trimmed.isEmpty()) return null
        return redact(trimmed)
    }

    /**
     * Sanitizes an endpoint URL for read-only display: strips embedded userinfo credentials and
     * fragments, redacts sensitive query parameter values, and scrubs any remaining secret patterns.
     */
    fun sanitizeUrlForDisplay(raw: String): String {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return ""
        val uri = try {
            URI(trimmed)
        } catch (_: Exception) {
            return redact(trimmed)
        }
        val scheme = uri.scheme
        val host = uri.host
        if (scheme.isNullOrEmpty() || host.isNullOrEmpty()) {
            return redact(trimmed)
        }
        val sb = StringBuilder()
        sb.append(scheme).append("://")
        sb.append(host)
        if (uri.port != -1) {
            sb.append(':').append(uri.port)
        }
        val rawPath = uri.rawPath
        if (!rawPath.isNullOrEmpty()) {
            sb.append(rawPath)
        }
        val rawQuery = uri.rawQuery
        if (!rawQuery.isNullOrEmpty()) {
            val sanitizedPairs = rawQuery.split('&').map { pair ->
                val eq = pair.indexOf('=')
                if (eq < 0) {
                    val decodedName = decodeQueryComponent(pair).lowercase(Locale.US)
                    if (decodedName in sensitiveQueryParamNames) "$pair=REDACTED" else redact(pair)
                } else {
                    val rawName = pair.substring(0, eq)
                    val rawValue = pair.substring(eq + 1)
                    val decodedName = decodeQueryComponent(rawName).lowercase(Locale.US)
                    val decodedValue = decodeQueryComponent(rawValue)
                    if (decodedName in sensitiveQueryParamNames || containsSecret(decodedValue)) {
                        "$rawName=REDACTED"
                    } else {
                        "$rawName=${redact(rawValue)}"
                    }
                }
            }
            sb.append('?').append(sanitizedPairs.joinToString("&"))
        }
        return redact(sb.toString())
    }

    private fun decodeQueryComponent(raw: String): String =
        runCatching { URLDecoder.decode(raw, Charsets.UTF_8.name()) }.getOrDefault(raw)

    /**
     * Returns true if [text] contains a recognizable secret, credential, cookie, JWT,
     * or embedded URL password pattern (ignoring already-redacted `[REDACTED]` placeholders).
     */
    fun containsSecret(text: String): Boolean {
        if (text.isEmpty()) return false
        val lower = text.lowercase(Locale.US)
        if (lower.contains("-----begin ")) return true
        if (lower.contains("pocketagent_sid=") ||
            lower.contains("pocketagent_hub_sid=") ||
            lower.contains("set-cookie:") ||
            lower.contains("cookie:") ||
            lower.contains("bearer ")
        ) {
            if (text != redact(text)) return true
        }
        if (urlUserInfoRegex.containsMatchIn(text) && !text.contains("://[REDACTED]@")) {
            return true
        }
        if (jwtRegex.containsMatchIn(text)) {
            return true
        }
        for (token in text.split(*tokenSeparators)) {
            if (token.length < 12) continue
            val tLower = token.lowercase(Locale.US)
            if (secretTokenPrefixes.any { tLower.startsWith(it) }) {
                return true
            }
        }
        return false
    }
}

// ---- Semver Version Drift & Protocol Negotiation (Parity with `packages/protocol`) ----

object FleetSemver {
    private data class Parsed(
        val major: Int,
        val minor: Int,
        val patch: Int,
        val prerelease: List<String>,
    )

    private fun parse(raw: String): Parsed? {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return null

        val plusIdx = trimmed.indexOf('+')
        val withoutBuild = if (plusIdx >= 0) {
            val buildPart = trimmed.substring(plusIdx + 1)
            if (buildPart.isEmpty() || !isValidIdentifierList(buildPart)) return null
            trimmed.substring(0, plusIdx)
        } else {
            trimmed
        }

        val dashIdx = withoutBuild.indexOf('-')
        val corePart: String
        val prerelease: List<String>
        if (dashIdx >= 0) {
            corePart = withoutBuild.substring(0, dashIdx)
            val pre = withoutBuild.substring(dashIdx + 1)
            if (pre.isEmpty() || !isValidIdentifierList(pre)) return null
            prerelease = pre.split('.')
        } else {
            corePart = withoutBuild
            prerelease = emptyList()
        }

        val parts = corePart.split('.')
        if (parts.size != 3) return null
        if (parts.any { it.isEmpty() || !it.all { ch -> ch in '0'..'9' } }) return null
        val major = parts[0].toIntOrNull() ?: return null
        val minor = parts[1].toIntOrNull() ?: return null
        val patch = parts[2].toIntOrNull() ?: return null
        return Parsed(major, minor, patch, prerelease)
    }

    private fun isValidIdentifierList(value: String): Boolean =
        value.all { ch ->
            (ch in '0'..'9') || (ch in 'A'..'Z') || (ch in 'a'..'z') || ch == '-' || ch == '.'
        }

    /** Semver precedence: negative if `a < b`, positive if `a > b`, `0` if equal, `null` if invalid. */
    fun compare(a: String, b: String): Int? {
        val left = parse(a) ?: return null
        val right = parse(b) ?: return null
        if (left.major != right.major) return if (left.major < right.major) -1 else 1
        if (left.minor != right.minor) return if (left.minor < right.minor) -1 else 1
        if (left.patch != right.patch) return if (left.patch < right.patch) -1 else 1
        return comparePrerelease(left.prerelease, right.prerelease)
    }

    private fun comparePrerelease(a: List<String>, b: List<String>): Int {
        if (a.isEmpty() && b.isEmpty()) return 0
        if (a.isEmpty()) return 1
        if (b.isEmpty()) return -1
        for (i in 0 until min(a.size, b.size)) {
            val idA = a[i]
            val idB = b[i]
            if (idA == idB) continue
            val numA = isNumeric(idA)
            val numB = isNumeric(idB)
            if (numA && !numB) return -1
            if (!numA && numB) return 1
            if (numA && numB) {
                val nA = idA.toLongOrNull()
                val nB = idB.toLongOrNull()
                if (nA != null && nB != null) return nA.compareTo(nB)
            }
            return idA.compareTo(idB)
        }
        return a.size.compareTo(b.size)
    }

    private fun isNumeric(s: String): Boolean = s.isNotEmpty() && s.all { it in '0'..'9' }

    fun latestKnownVersion(versions: List<String?>): String? {
        var best: String? = null
        for (raw in versions) {
            val version = raw?.trim().orEmpty()
            if (version.isEmpty() || parse(version) == null) continue
            val current = best
            if (current == null || (compare(version, current) ?: 0) > 0) {
                best = version
            }
        }
        return best
    }
}

enum class FleetVersionDriftState {
    CURRENT,
    BEHIND,
    AHEAD,
    UNKNOWN,
}

data class FleetVersionDrift(
    val state: FleetVersionDriftState,
    val hostVersion: String?,
    val latestVersion: String?,
) {
    companion object {
        fun detect(hostVersion: String?, latestVersion: String?): FleetVersionDrift {
            val normHost = hostVersion?.trim()?.ifEmpty { null }
            val normLatest = latestVersion?.trim()?.ifEmpty { null }
            if (normHost == null || normLatest == null) {
                return FleetVersionDrift(FleetVersionDriftState.UNKNOWN, normHost, normLatest)
            }
            val cmp = FleetSemver.compare(normHost, normLatest)
                ?: return FleetVersionDrift(FleetVersionDriftState.UNKNOWN, normHost, normLatest)
            val state = when {
                cmp < 0 -> FleetVersionDriftState.BEHIND
                cmp > 0 -> FleetVersionDriftState.AHEAD
                else -> FleetVersionDriftState.CURRENT
            }
            return FleetVersionDrift(state, normHost, normLatest)
        }
    }
}

enum class FleetProtocolIncompatibilityReason {
    BELOW_MIN,
    ABOVE_MAX,
    UNREACHABLE,
}

data class FleetHostCompatibility(
    val compatible: Boolean,
    val reason: FleetProtocolIncompatibilityReason?,
    val clientVersion: Int,
    val hostRange: ProtocolRange?,
) {
    companion object {
        fun negotiate(
            clientVersion: Int = NativeChatProtocolConstants.WS_PROTOCOL_VERSION,
            hostRange: ProtocolRange?,
        ): FleetHostCompatibility {
            if (hostRange == null) {
                return FleetHostCompatibility(
                    compatible = false,
                    reason = FleetProtocolIncompatibilityReason.UNREACHABLE,
                    clientVersion = clientVersion,
                    hostRange = null,
                )
            }
            if (clientVersion < hostRange.min) {
                return FleetHostCompatibility(
                    compatible = false,
                    reason = FleetProtocolIncompatibilityReason.BELOW_MIN,
                    clientVersion = clientVersion,
                    hostRange = hostRange,
                )
            }
            if (clientVersion > hostRange.max) {
                return FleetHostCompatibility(
                    compatible = false,
                    reason = FleetProtocolIncompatibilityReason.ABOVE_MAX,
                    clientVersion = clientVersion,
                    hostRange = hostRange,
                )
            }
            return FleetHostCompatibility(
                compatible = true,
                reason = null,
                clientVersion = clientVersion,
                hostRange = hostRange,
            )
        }
    }
}

enum class FleetHostVersionStatus {
    INCOMPATIBLE,
    BEHIND,
    OK;

    companion object {
        /**
         * Precedence matching `hostVersionStatus` in `packages/protocol/src/version-drift.ts`:
         * protocol incompatibility always wins over advisory version drift.
         */
        fun resolve(
            compatibility: FleetHostCompatibility,
            drift: FleetVersionDrift,
        ): FleetHostVersionStatus {
            if (!compatibility.compatible) return INCOMPATIBLE
            return if (drift.state == FleetVersionDriftState.BEHIND) BEHIND else OK
        }
    }
}

// ---- Host Health, Drain State & Strict Restart Models ----

enum class FleetDrainBlockerKind(val wireValue: String) {
    SESSION("session"),
    PLANNER_CHAT("planner_chat"),
    UNKNOWN("unknown");

    companion object {
        fun fromWire(raw: String?): FleetDrainBlockerKind =
            entries.firstOrNull { it.wireValue == raw } ?: UNKNOWN
    }
}

enum class FleetDrainBlockerReason(val wireValue: String, val displayLabel: String) {
    MID_TURN("mid_turn", "Mid-turn"),
    AWAITING_APPROVAL("awaiting_approval", "Waiting for approval"),
    UNKNOWN("unknown", "Busy");

    companion object {
        fun fromWire(raw: String?): FleetDrainBlockerReason =
            entries.firstOrNull { it.wireValue == raw } ?: UNKNOWN
    }
}

/** Mirrors `DrainBlocker` in `packages/protocol/src/admin.ts`. */
data class FleetDrainBlockerDto(
    val kind: FleetDrainBlockerKind,
    val id: String,
    val title: String,
    val reason: FleetDrainBlockerReason,
    val agentDisplayName: String? = null,
    val cwd: String? = null,
    val since: Long? = null,
    val detail: String? = null,
)

/** Mirrors `DrainStateResponse` in `packages/protocol/src/admin.ts`. */
data class FleetDrainStateDto(
    val restartSupported: Boolean,
    val blockers: List<FleetDrainBlockerDto> = emptyList(),
    val durableTurnsHumanEnabled: Boolean? = null,
    val durableTurnsUnattendedEnabled: Boolean? = null,
    val returnToConsoleSupported: Boolean? = null,
) {
    val isBlocked: Boolean get() = blockers.isNotEmpty()
}

/**
 * Strict PA-69 restart request body: carries ONLY `force`.
 *
 * Never add image, version, tag, URL, or artifact fields here — the server never replaces its
 * own code; its supervisor handles restarts on whatever unit/image was configured at deploy time.
 */
@Serializable
data class FleetRestartRequestBody(
    val force: Boolean,
)

/** Mirrors `RestartAcceptedResponse` in `packages/protocol/src/admin.ts`. */
data class FleetRestartAcceptedDto(
    val accepted: Boolean,
    val forced: Boolean,
    val overridden: List<FleetDrainBlockerDto>,
    val exitCode: Int,
)

/**
 * Proof token that BOTH steps of the 2-step destructive restart confirmation succeeded while
 * App Lock was inactive. Constructor is `internal` so callers must go through
 * [FleetRestartConfirmationGate.verify].
 */
@ConsistentCopyVisibility
data class FleetRestartConfirmationToken internal constructor(
    val hostId: String?,
    val targetHostName: String,
    val force: Boolean,
)

object FleetRestartConfirmationGate {
    fun verify(
        hostId: String?,
        targetHostName: String,
        force: Boolean,
        isLocked: Boolean,
        step1WarningReviewed: Boolean,
        step2DestructiveConfirmed: Boolean,
    ): Result<FleetRestartConfirmationToken> {
        if (!AppLockPolicy.allowsFleetAdminMutation(isLocked = isLocked)) {
            return Result.failure(NativeFleetAdminError.AppLocked)
        }
        val cleanedName = targetHostName.trim()
        if (cleanedName.isEmpty()) {
            return Result.failure(
                NativeFleetAdminError.ConfirmationRequired("Target host name is required before restarting."),
            )
        }
        if (!step1WarningReviewed || !step2DestructiveConfirmed) {
            return Result.failure(
                NativeFleetAdminError.ConfirmationRequired(
                    "Complete both destructive confirmation steps before restarting $cleanedName.",
                ),
            )
        }
        return Result.success(
            FleetRestartConfirmationToken(
                hostId = hostId?.trim()?.ifEmpty { null },
                targetHostName = cleanedName,
                force = force,
            ),
        )
    }
}

/** Combined health, drift, sessions, and drain summary for one host (Hub backend or standalone). */
data class FleetAdminHostSummary(
    val id: String,
    /** Null for standalone server; non-null Hub host slug for `/h/<hostId>/api/...`. */
    val hubHostId: String?,
    val label: String,
    val baseUrl: String,
    val enabled: Boolean = true,
    val isDefault: Boolean = false,
    val online: Boolean,
    val version: String? = null,
    val protocolRange: ProtocolRange? = null,
    val uptimeSeconds: Double? = null,
    val lastCheckedAt: Long? = null,
    val error: String? = null,
    val runningSessions: Int? = null,
    val pendingApprovalsCount: Int = 0,
    val platform: String? = null,
    val arch: String? = null,
    val identityChanged: Boolean = false,
    val compatibility: FleetHostCompatibility,
    val drift: FleetVersionDrift,
    val versionStatus: FleetHostVersionStatus,
    val drainState: FleetDrainStateDto? = null,
) {
    val sanitizedBaseUrl: String = ZeroSecretRedactor.sanitizeUrlForDisplay(baseUrl)
    val sanitizedError: String? = ZeroSecretRedactor.redactOptional(error)
    val safeRunningSessions: Int? = runningSessions?.let { max(0, it) }
    val safePendingApprovalsCount: Int = max(0, pendingApprovalsCount)
}

// ---- Closed-Enum Agent CLI Installer / Updater Models ----

/**
 * Strict closed-enum set of installable/updatable coding agent CLI identifiers.
 *
 * Mirrors `INSTALLABLE_AGENT_IDS` in `packages/protocol/src/agent-install.ts`
 * (`claude`, `codex`, `opencode`, `agy`, `pi`). `gemini` is intentionally omitted because the
 * server rejects it with HTTP 400 `unknown_agent` (matching iOS PA-403).
 *
 * The Android client NEVER sends raw executable paths, argv arrays, shell snippets, npm package
 * names, or installer URLs — only an ID from this closed enum plus an [AgentInstallAction].
 */
enum class InstallableAgentCliId(
    val wireValue: String,
    val defaultDisplayName: String,
) {
    CLAUDE("claude", "Claude Code"),
    CODEX("codex", "Codex"),
    OPENCODE("opencode", "opencode"),
    AGY("agy", "Antigravity CLI"),
    PI("pi", "pi");

    companion object {
        /**
         * Strictly parses an exact lowercase closed-enum ID, rejecting paths, spaces, flags,
         * npm scopes, whitespace, or any unknown identifier.
         */
        fun parse(raw: String): InstallableAgentCliId? {
            if (raw.isEmpty() || raw.trim() != raw) return null
            if (raw.contains('/') || raw.contains('\\') || raw.contains(' ') || raw.contains('@')) {
                return null
            }
            return entries.firstOrNull { it.wireValue == raw }
        }
    }
}

/** Closed-enum action sent to `POST [/h/<hostId>]/api/agents/install`. */
enum class AgentInstallAction(
    val wireValue: String,
    val displayLabel: String,
) {
    INSTALL("install", "Install"),
    UPDATE("update", "Update"),
    REMOVE_PREFIX_COPY("remove-prefix-copy", "Remove Legacy Copy");

    companion object {
        fun fromWire(raw: String?): AgentInstallAction? =
            entries.firstOrNull { it.wireValue == raw }
    }
}

/**
 * Strict request body for `POST [/h/<hostId>]/api/agents/install`.
 * Contains ONLY closed-enum `id` and `target` — never an executable, argv, or URL.
 */
@ConsistentCopyVisibility
@Serializable
data class AgentInstallRequestBody internal constructor(
    val id: String,
    val target: String,
) {
    constructor(cliId: InstallableAgentCliId, action: AgentInstallAction) : this(
        id = cliId.wireValue,
        target = action.wireValue,
    )
}

enum class AgentCliSetupState(
    val wireValue: String,
    val displayLabel: String,
) {
    NOT_INSTALLED("not-installed", "Not Installed"),
    SIGNED_OUT("signed-out", "Signed Out"),
    READY("ready", "Ready"),
    UNKNOWN("unknown", "Unknown");

    companion object {
        fun fromWire(raw: String?): AgentCliSetupState =
            entries.firstOrNull { it.wireValue == raw } ?: UNKNOWN
    }
}

/** Combined catalog + installed/available version status for one closed-enum CLI. */
data class AgentCliStatusItem(
    val id: InstallableAgentCliId,
    val displayName: String,
    val method: String,
    val source: String,
    val updateDescription: String = "",
    val unavailableReason: String? = null,
    val notes: List<String> = emptyList(),
    val available: Boolean = false,
    val setupState: AgentCliSetupState = AgentCliSetupState.UNKNOWN,
    val setupDetail: String? = null,
    val installedVersion: String? = null,
    val latestVersion: String? = null,
    val hasUpdate: Boolean = false,
    val officialInstall: Boolean? = null,
    val otherCopiesCount: Int = 0,
    val hasRemovablePrefixCopy: Boolean = false,
    val binOverridden: Boolean = false,
    val lastInstallOk: Boolean? = null,
    val lastInstallError: String? = null,
) {
    val isInstallSupported: Boolean get() = method != "unavailable"
    val primaryAction: AgentInstallAction
        get() = if (available) AgentInstallAction.UPDATE else AgentInstallAction.INSTALL

    companion object {
        fun sanitized(
            id: InstallableAgentCliId,
            displayName: String,
            method: String,
            source: String,
            updateDescription: String = "",
            unavailableReason: String? = null,
            notes: List<String> = emptyList(),
            available: Boolean = false,
            setupState: AgentCliSetupState = AgentCliSetupState.UNKNOWN,
            setupDetail: String? = null,
            installedVersion: String? = null,
            latestVersion: String? = null,
            hasUpdate: Boolean = false,
            officialInstall: Boolean? = null,
            otherCopiesCount: Int = 0,
            hasRemovablePrefixCopy: Boolean = false,
            binOverridden: Boolean = false,
            lastInstallOk: Boolean? = null,
            lastInstallError: String? = null,
        ): AgentCliStatusItem = AgentCliStatusItem(
            id = id,
            displayName = displayName.ifBlank { id.defaultDisplayName },
            method = method,
            source = ZeroSecretRedactor.sanitizeUrlForDisplay(source),
            updateDescription = ZeroSecretRedactor.redact(updateDescription),
            unavailableReason = ZeroSecretRedactor.redactOptional(unavailableReason),
            notes = notes.map { ZeroSecretRedactor.redact(it) },
            available = available,
            setupState = setupState,
            setupDetail = ZeroSecretRedactor.redactOptional(setupDetail),
            installedVersion = installedVersion,
            latestVersion = latestVersion,
            hasUpdate = hasUpdate,
            officialInstall = officialInstall,
            otherCopiesCount = max(0, otherCopiesCount),
            hasRemovablePrefixCopy = hasRemovablePrefixCopy,
            binOverridden = binOverridden,
            lastInstallOk = lastInstallOk,
            lastInstallError = ZeroSecretRedactor.redactOptional(lastInstallError),
        )
    }
}

/** Decoded SSE event from `POST [/h/<hostId>]/api/agents/install`. */
sealed class AgentInstallProgressEvent {
    data class Started(
        val id: InstallableAgentCliId,
        val source: String,
        val action: AgentInstallAction,
        val version: String?,
        val attached: Boolean,
    ) : AgentInstallProgressEvent()

    data class Log(
        val seq: Int,
        val text: String,
        val truncated: Boolean,
    ) : AgentInstallProgressEvent()

    data class Finished(
        val ok: Boolean,
        val error: String?,
        val setupState: AgentCliSetupState,
    ) : AgentInstallProgressEvent()
}

/**
 * Resilient SSE parser for `AgentInstallEvent` frames, redacting any secret-like patterns
 * from streamed installer logs before storing in memory.
 */
class AgentInstallSseParser {
    private val dataLines = ArrayList<String>()

    fun feedLine(rawLine: String): AgentInstallProgressEvent? {
        val line = if (rawLine.endsWith('\r')) rawLine.dropLast(1) else rawLine
        if (line.isEmpty()) return flush()
        if (line.startsWith(':')) return null
        if (line.startsWith("data:")) {
            var payload = line.removePrefix("data:")
            if (payload.startsWith(' ')) payload = payload.substring(1)
            dataLines.add(payload)
            if (dataLines.size == 1 && isCompleteEnvelope(payload)) {
                dataLines.clear()
                return parseJson(payload)
            }
        }
        return null
    }

    fun flush(): AgentInstallProgressEvent? {
        if (dataLines.isEmpty()) return null
        val joined = dataLines.joinToString("\n")
        dataLines.clear()
        return parseJson(joined)
    }

    companion object {
        private val json = Json { ignoreUnknownKeys = true; isLenient = true }

        @Serializable
        private data class Envelope(
            val kind: String,
            val id: String? = null,
            val source: String? = null,
            val packageName: String? = null,
            val action: String? = null,
            val version: String? = null,
            val attached: Boolean? = null,
            val seq: Int? = null,
            val text: String? = null,
            val truncated: Boolean? = null,
            val ok: Boolean? = null,
            val error: String? = null,
            val setupState: String? = null,
        )

        fun isCompleteEnvelope(raw: String): Boolean =
            runCatching { json.decodeFromString<Envelope>(raw) }.isSuccess

        fun parseJson(raw: String): AgentInstallProgressEvent? {
            val env = runCatching { json.decodeFromString<Envelope>(raw) }.getOrNull() ?: return null
            return when (env.kind) {
                "install_started" -> {
                    val cliId = env.id?.let { InstallableAgentCliId.parse(it) } ?: return null
                    val action = AgentInstallAction.fromWire(env.action) ?: return null
                    val src = ZeroSecretRedactor.sanitizeUrlForDisplay(env.source ?: env.packageName ?: "")
                    AgentInstallProgressEvent.Started(
                        id = cliId,
                        source = src,
                        action = action,
                        version = env.version,
                        attached = env.attached ?: false,
                    )
                }
                "install_log" -> AgentInstallProgressEvent.Log(
                    seq = env.seq ?: 0,
                    text = ZeroSecretRedactor.redact(env.text.orEmpty()),
                    truncated = env.truncated ?: false,
                )
                "install_finished" -> AgentInstallProgressEvent.Finished(
                    ok = env.ok ?: false,
                    error = ZeroSecretRedactor.redactOptional(env.error),
                    setupState = AgentCliSetupState.fromWire(env.setupState),
                )
                else -> null
            }
        }
    }
}

/**
 * Strictly in-memory live progress state for an in-flight or recently completed agent CLI
 * install/update job, scoped to a specific target host (bounded 300-line ring; wiped on
 * lock/logout/switch).
 */
data class AgentInstallLiveJobState(
    val hostId: String? = null,
    val hostLabel: String? = null,
    val cliId: InstallableAgentCliId,
    val action: AgentInstallAction,
    val source: String = "",
    val isRunning: Boolean = true,
    val attachedToExisting: Boolean = false,
    val lastSeq: Int = 0,
    val truncated: Boolean = false,
    val logLines: List<String> = emptyList(),
    val finishedOk: Boolean? = null,
    val errorMessage: String? = null,
    val finalSetupState: AgentCliSetupState? = null,
) {
    fun withEvent(event: AgentInstallProgressEvent): AgentInstallLiveJobState = when (event) {
        is AgentInstallProgressEvent.Started -> copy(
            source = event.source.ifEmpty { source },
            attachedToExisting = event.attached,
            isRunning = true,
        )
        is AgentInstallProgressEvent.Log -> {
            val splitLines = event.text
                .replace("\r\n", "\n")
                .split('\n')
                .filter { it.isNotEmpty() }
                .map { ZeroSecretRedactor.redact(it) }
            val combined = if (logLines.size + splitLines.size > MAX_LOG_LINES) {
                (logLines + splitLines).takeLast(MAX_LOG_LINES)
            } else {
                logLines + splitLines
            }
            val didTruncate = truncated || event.truncated || (logLines.size + splitLines.size > MAX_LOG_LINES)
            copy(
                lastSeq = max(lastSeq, event.seq),
                truncated = didTruncate,
                logLines = combined,
            )
        }
        is AgentInstallProgressEvent.Finished -> copy(
            isRunning = false,
            finishedOk = event.ok,
            errorMessage = ZeroSecretRedactor.redactOptional(event.error),
            finalSetupState = event.setupState,
        )
    }

    companion object {
        const val MAX_LOG_LINES: Int = 300
    }
}

// ---- Zero-Secret Providers, Models & MCP Health Inspector Models ----

enum class ProviderHealthStatus(val displayLabel: String) {
    HEALTHY("Healthy"),
    DEGRADED("Degraded"),
    UNREADABLE_KEY("Key Unreadable"),
    UNCONFIGURED("Not Configured"),
}

/**
 * Strictly zero-secret view model for a configured Pocket Agent LLM provider.
 * Never carries an API key, OAuth token, or secret ciphertext.
 */
data class InspectedLlmProviderItem(
    val id: String,
    val label: String,
    val kind: String,
    val baseUrl: String,
    val endpoints: List<String> = emptyList(),
    val hasApiKey: Boolean,
    val keyUnreadable: Boolean = false,
    val allowUnattended: Boolean = false,
    val authMode: String? = null,
    val planType: String? = null,
    val lastTestedAt: Long? = null,
    val lastError: String? = null,
    val healthStatus: ProviderHealthStatus,
) {
    companion object {
        fun sanitized(
            id: String,
            label: String,
            kind: String,
            baseUrl: String,
            endpoints: List<String> = emptyList(),
            hasApiKey: Boolean,
            keyUnreadable: Boolean = false,
            allowUnattended: Boolean = false,
            authMode: String? = null,
            planType: String? = null,
            lastTestedAt: Long? = null,
            lastError: String? = null,
        ): InspectedLlmProviderItem {
            val scrubbedError = ZeroSecretRedactor.redactOptional(lastError)
            val status = when {
                keyUnreadable -> ProviderHealthStatus.UNREADABLE_KEY
                scrubbedError != null -> ProviderHealthStatus.DEGRADED
                hasApiKey || authMode != null || kind == "ollama" || kind == "live-stt" || kind == "openai-compatible" ->
                    ProviderHealthStatus.HEALTHY
                else -> ProviderHealthStatus.UNCONFIGURED
            }
            return InspectedLlmProviderItem(
                id = id,
                label = ZeroSecretRedactor.redact(label),
                kind = kind,
                baseUrl = ZeroSecretRedactor.sanitizeUrlForDisplay(baseUrl),
                endpoints = endpoints,
                hasApiKey = hasApiKey,
                keyUnreadable = keyUnreadable,
                allowUnattended = allowUnattended,
                authMode = authMode,
                planType = ZeroSecretRedactor.redactOptional(planType),
                lastTestedAt = lastTestedAt,
                lastError = scrubbedError,
                healthStatus = status,
            )
        }
    }
}

/**
 * Strictly zero-secret view model for a Custom Claude Code provider profile.
 * Never carries an API key.
 */
data class InspectedCustomClaudeProfileItem(
    val id: String,
    val name: String,
    val providerKind: String,
    val baseUrl: String,
    val models: List<String>,
    val defaultModel: String,
    val smallModel: String? = null,
    val allowUnattended: Boolean = false,
    val supportsEffort: Boolean = true,
) {
    companion object {
        fun sanitized(
            id: String,
            name: String,
            providerKind: String,
            baseUrl: String,
            models: List<String>,
            defaultModel: String,
            smallModel: String? = null,
            allowUnattended: Boolean = false,
            supportsEffort: Boolean = true,
        ): InspectedCustomClaudeProfileItem = InspectedCustomClaudeProfileItem(
            id = id,
            name = ZeroSecretRedactor.redact(name),
            providerKind = providerKind,
            baseUrl = ZeroSecretRedactor.sanitizeUrlForDisplay(baseUrl),
            models = models.map { ZeroSecretRedactor.redact(it) },
            defaultModel = ZeroSecretRedactor.redact(defaultModel),
            smallModel = ZeroSecretRedactor.redactOptional(smallModel),
            allowUnattended = allowUnattended,
            supportsEffort = supportsEffort,
        )
    }
}

/** Read-only summary of a configured Pocket Agent model. */
data class InspectedModelSummaryItem(
    val id: String,
    val providerId: String,
    val modelId: String,
    val label: String,
    val capabilities: List<String> = listOf("chat"),
    val supportsEffort: Boolean = true,
    val contextWindow: Int? = null,
    val defaultForAgents: List<String> = emptyList(),
)

/** Read-only summary of a coding agent's default model/effort configuration. */
data class InspectedAgentDefaultModelItem(
    val agentId: String,
    val displayName: String,
    val available: Boolean,
    val defaultModel: String?,
    val defaultEffort: String?,
)

enum class McpServerHealthState(val displayLabel: String) {
    CONNECTED("Connected"),
    DEGRADED("Degraded"),
    COOLDOWN("Cooldown"),
    DISABLED("Disabled"),
    NEVER_CONNECTED("Not Tested"),
}

/**
 * Strictly zero-secret view model for an outbound MCP server registry.
 * Carries auth *kind* (`none`/`bearer`/`header`) and optional header *name*,
 * NEVER any bearer token, header value, or secret.
 */
data class InspectedMcpServerItem(
    val id: String,
    val name: String,
    val description: String? = null,
    val transport: String,
    val url: String,
    val authKind: String,
    val headerName: String? = null,
    val enabled: Boolean,
    val toolCount: Int,
    val lastConnectedAt: Long? = null,
    val lastError: String? = null,
    val cooldownUntil: Long? = null,
    val protocolEra: String? = null,
    val protocolVersion: String? = null,
    val healthState: McpServerHealthState,
) {
    val authBadgeLabel: String
        get() = when (authKind) {
            "bearer" -> "Bearer (hidden)"
            "header" -> if (!headerName.isNullOrEmpty()) "Header: $headerName (hidden)" else "Header (hidden)"
            else -> "No Auth"
        }

    companion object {
        fun sanitized(
            id: String,
            name: String,
            description: String? = null,
            transport: String,
            url: String,
            authKind: String,
            headerName: String? = null,
            enabled: Boolean,
            toolCount: Int,
            lastConnectedAt: Long? = null,
            lastError: String? = null,
            cooldownUntil: Long? = null,
            protocolEra: String? = null,
            protocolVersion: String? = null,
            nowMs: Long = System.currentTimeMillis(),
        ): InspectedMcpServerItem {
            val scrubbedError = ZeroSecretRedactor.redactOptional(lastError)
            val state = when {
                !enabled -> McpServerHealthState.DISABLED
                cooldownUntil != null && cooldownUntil > nowMs -> McpServerHealthState.COOLDOWN
                scrubbedError != null -> McpServerHealthState.DEGRADED
                lastConnectedAt != null -> McpServerHealthState.CONNECTED
                else -> McpServerHealthState.NEVER_CONNECTED
            }
            return InspectedMcpServerItem(
                id = id,
                name = ZeroSecretRedactor.redact(name),
                description = ZeroSecretRedactor.redactOptional(description),
                transport = transport,
                url = ZeroSecretRedactor.sanitizeUrlForDisplay(url),
                authKind = authKind,
                headerName = ZeroSecretRedactor.redactOptional(headerName),
                enabled = enabled,
                toolCount = max(0, toolCount),
                lastConnectedAt = lastConnectedAt,
                lastError = scrubbedError,
                cooldownUntil = cooldownUntil,
                protocolEra = protocolEra,
                protocolVersion = protocolVersion,
                healthState = state,
            )
        }
    }
}

/** Strictly memory-only read-only snapshot of Providers, Custom Claude profiles, Models, and MCP servers. */
data class ProvidersAndMcpHealthSnapshot(
    val providers: List<InspectedLlmProviderItem> = emptyList(),
    val customClaudeProfiles: List<InspectedCustomClaudeProfileItem> = emptyList(),
    val models: List<InspectedModelSummaryItem> = emptyList(),
    val agentDefaultModels: List<InspectedAgentDefaultModelItem> = emptyList(),
    val mcpServers: List<InspectedMcpServerItem> = emptyList(),
    val encryptionAvailable: Boolean? = null,
    val partialWarnings: List<String> = emptyList(),
) {
    val isEmpty: Boolean
        get() = providers.isEmpty() &&
            customClaudeProfiles.isEmpty() &&
            models.isEmpty() &&
            agentDefaultModels.isEmpty() &&
            mcpServers.isEmpty()
}

// ---- Errors ----

sealed class NativeFleetAdminError(val userMessage: String) : IOException(userMessage) {
    data object AppLocked :
        NativeFleetAdminError("Unlock PocketAgent to open the Fleet Admin Console.")

    data object NotConfigured :
        NativeFleetAdminError("No PocketAgent server is configured.")

    data object SignedOut :
        NativeFleetAdminError("Sign in required to manage hosts, agent CLIs, and providers.")

    data object HostSelectionRequired :
        NativeFleetAdminError("Select a Hub host to inspect drain state, update CLIs, or check providers.")

    data class ConfirmationRequired(val detail: String) :
        NativeFleetAdminError(detail)

    data object InvalidAgentId :
        NativeFleetAdminError("Only closed-enum agent CLI identifiers may be installed or updated.")

    data class RestartUnsupported(val detail: String = "") :
        NativeFleetAdminError(
            detail.ifBlank { "This server is not running under a supervisor that supports remote restart." },
        )

    data class DrainBlocked(
        val detail: String,
        val blockers: List<FleetDrainBlockerDto>,
    ) : NativeFleetAdminError(detail.ifBlank { "Active work is blocking a clean restart." })

    data class Conflict(val detail: String = "") :
        NativeFleetAdminError(detail.ifBlank { "Another operation is already in progress." })

    data object CrossOriginRedirectRefused :
        NativeFleetAdminError("Refused an unexpected cross-origin redirect from the server.")

    data class ServerError(val statusCode: Int, val detail: String = "") :
        NativeFleetAdminError(detail.ifBlank { "Server returned HTTP $statusCode." })

    data class NetworkError(val detail: String = "") :
        NativeFleetAdminError(detail.ifBlank { "Could not reach your PocketAgent server." })

    data class DecodingError(val detail: String = "") :
        NativeFleetAdminError(detail.ifBlank { "Unexpected server response format." })
}

// ---- Strict Request Builders ----

object NativeFleetAdminRequestBuilder {
    private val strictJson = Json { encodeDefaults = true }

    fun hubHostsRequest(baseUrlString: String, cookieHeader: String): HttpRequest? =
        makeGet(baseUrlString, "/api/hub/hosts", cookieHeader)

    fun hubAgentsSummaryRequest(baseUrlString: String, cookieHeader: String): HttpRequest? =
        makeGet(baseUrlString, "/api/hub/agents/summary", cookieHeader)

    /**
     * Builds `GET /health` (standalone) or `GET /h/<hostId>/health` (Hub).
     *
     * On a Hub, `/h/<hostId>/health` proxies straight to the backend's live `/health` endpoint
     * and requires the Hub session cookie, avoiding the Hub registry's 30 s cached `online` flag.
     */
    fun healthRequest(
        baseUrlString: String,
        hostId: String? = null,
        cookieHeader: String? = null,
    ): HttpRequest? {
        val normalized = runCatching { ServerURLNormalizer.normalize(baseUrlString) }.getOrNull()
            ?: return null
        val prefix = CaptureRequestBuilder.hostPrefix(hostId)
        val headers = buildMap {
            put("Accept", "application/json")
            val trimmedCookie = cookieHeader?.trim().orEmpty()
            if (trimmedCookie.isNotEmpty()) put("Cookie", trimmedCookie)
        }
        return HttpRequest(
            url = "$normalized$prefix/health",
            method = "GET",
            headers = headers,
        )
    }

    fun hostsInfoRequest(baseUrlString: String, hostId: String?, cookieHeader: String): HttpRequest? =
        makeGet(baseUrlString, "${CaptureRequestBuilder.hostPrefix(hostId)}/api/hosts", cookieHeader)

    fun drainStateRequest(baseUrlString: String, hostId: String?, cookieHeader: String): HttpRequest? =
        makeGet(baseUrlString, "${CaptureRequestBuilder.hostPrefix(hostId)}/api/admin/drain-state", cookieHeader)

    /** Strict PA-69 restart request: body encodes ONLY `{"force": <Boolean>}`. */
    fun restartRequest(
        baseUrlString: String,
        hostId: String?,
        force: Boolean,
        cookieHeader: String,
    ): HttpRequest? = makeJsonPost(
        baseUrlString = baseUrlString,
        path = "${CaptureRequestBuilder.hostPrefix(hostId)}/api/admin/restart",
        payload = strictJson.encodeToString(FleetRestartRequestBody(force = force)),
        cookieHeader = cookieHeader,
    )

    fun installableAgentsRequest(baseUrlString: String, hostId: String?, cookieHeader: String): HttpRequest? =
        makeGet(baseUrlString, "${CaptureRequestBuilder.hostPrefix(hostId)}/api/agents/installable", cookieHeader)

    fun agentsListRequest(baseUrlString: String, hostId: String?, cookieHeader: String): HttpRequest? =
        makeGet(baseUrlString, "${CaptureRequestBuilder.hostPrefix(hostId)}/api/agents", cookieHeader)

    fun refreshAgentsRequest(baseUrlString: String, hostId: String?, cookieHeader: String): HttpRequest? =
        makeJsonPost(
            baseUrlString = baseUrlString,
            path = "${CaptureRequestBuilder.hostPrefix(hostId)}/api/agents/refresh",
            payload = "{}",
            cookieHeader = cookieHeader,
        )

    /** Strict closed-enum install/update request: body encodes ONLY `{"id": ..., "target": ...}`. */
    fun installOrUpdateAgentRequest(
        baseUrlString: String,
        hostId: String?,
        cliId: InstallableAgentCliId,
        action: AgentInstallAction,
        afterSeq: Int = 0,
        cookieHeader: String,
    ): HttpRequest? {
        val query = if (afterSeq > 0) "?afterSeq=$afterSeq" else ""
        return makeJsonPost(
            baseUrlString = baseUrlString,
            path = "${CaptureRequestBuilder.hostPrefix(hostId)}/api/agents/install$query",
            payload = strictJson.encodeToString(AgentInstallRequestBody(cliId = cliId, action = action)),
            cookieHeader = cookieHeader,
            accept = "text/event-stream",
        )
    }

    fun plannerProvidersRequest(baseUrlString: String, hostId: String?, cookieHeader: String): HttpRequest? =
        makeGet(baseUrlString, "${CaptureRequestBuilder.hostPrefix(hostId)}/api/planner/providers", cookieHeader)

    fun plannerModelsRequest(baseUrlString: String, hostId: String?, cookieHeader: String): HttpRequest? =
        makeGet(baseUrlString, "${CaptureRequestBuilder.hostPrefix(hostId)}/api/planner/models", cookieHeader)

    fun plannerWorkspacesRequest(baseUrlString: String, hostId: String?, cookieHeader: String): HttpRequest? =
        makeGet(baseUrlString, "${CaptureRequestBuilder.hostPrefix(hostId)}/api/planner/workspaces", cookieHeader)

    fun customClaudeProvidersRequest(baseUrlString: String, hostId: String?, cookieHeader: String): HttpRequest? =
        makeGet(baseUrlString, "${CaptureRequestBuilder.hostPrefix(hostId)}/api/custom-claude-providers", cookieHeader)

    fun mcpRegistriesRequest(baseUrlString: String, hostId: String?, cookieHeader: String): HttpRequest? =
        makeGet(baseUrlString, "${CaptureRequestBuilder.hostPrefix(hostId)}/api/mcp-registries", cookieHeader)

    private fun makeGet(baseUrlString: String, path: String, cookieHeader: String): HttpRequest? {
        val normalized = runCatching { ServerURLNormalizer.normalize(baseUrlString) }.getOrNull()
            ?: return null
        return HttpRequest(
            url = "$normalized$path",
            method = "GET",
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
        accept: String = "application/json",
    ): HttpRequest? {
        val normalized = runCatching { ServerURLNormalizer.normalize(baseUrlString) }.getOrNull()
            ?: return null
        return HttpRequest(
            url = "$normalized$path",
            method = "POST",
            headers = mapOf(
                "Content-Type" to "application/json; charset=utf-8",
                "Accept" to accept,
                "Cookie" to cookieHeader,
            ),
            body = payload.toByteArray(Charsets.UTF_8),
        )
    }
}

// ---- Zero-Secret JSON Decoders (Pure, Unit-Tested) ----

object NativeFleetAdminDecoder {
    private val json = Json {
        ignoreUnknownKeys = true
        isLenient = true
    }

    @Serializable
    internal data class DrainBlockerWire(
        val kind: String = "",
        val id: String,
        val title: String,
        val reason: String = "",
        val agentDisplayName: String? = null,
        val cwd: String? = null,
        val since: Long? = null,
        val detail: String? = null,
    ) {
        fun toDto(): FleetDrainBlockerDto = FleetDrainBlockerDto(
            kind = FleetDrainBlockerKind.fromWire(kind),
            id = id,
            title = title,
            reason = FleetDrainBlockerReason.fromWire(reason),
            agentDisplayName = agentDisplayName,
            cwd = cwd,
            since = since,
            detail = ZeroSecretRedactor.redactOptional(detail),
        )
    }

    @Serializable
    private data class DrainStateWire(
        val restartSupported: Boolean,
        val blockers: List<DrainBlockerWire> = emptyList(),
        val durableTurnsHumanEnabled: Boolean? = null,
        val durableTurnsUnattendedEnabled: Boolean? = null,
        val returnToConsoleSupported: Boolean? = null,
    )

    @Serializable
    private data class RestartAcceptedWire(
        val accepted: Boolean,
        val forced: Boolean,
        val overridden: List<DrainBlockerWire> = emptyList(),
        val exitCode: Int,
    )

    fun decodeDrainState(raw: String): FleetDrainStateDto {
        val wire = try {
            json.decodeFromString<DrainStateWire>(raw)
        } catch (_: Exception) {
            throw NativeFleetAdminError.DecodingError("Could not decode host drain state.")
        }
        return FleetDrainStateDto(
            restartSupported = wire.restartSupported,
            blockers = wire.blockers.map { it.toDto() },
            durableTurnsHumanEnabled = wire.durableTurnsHumanEnabled,
            durableTurnsUnattendedEnabled = wire.durableTurnsUnattendedEnabled,
            returnToConsoleSupported = wire.returnToConsoleSupported,
        )
    }

    fun decodeRestartAccepted(raw: String): FleetRestartAcceptedDto {
        val wire = try {
            json.decodeFromString<RestartAcceptedWire>(raw)
        } catch (_: Exception) {
            throw NativeFleetAdminError.DecodingError("Could not decode restart confirmation.")
        }
        return FleetRestartAcceptedDto(
            accepted = wire.accepted,
            forced = wire.forced,
            overridden = wire.overridden.map { it.toDto() },
            exitCode = wire.exitCode,
        )
    }

    @Serializable
    private data class HubHostStatusWire(
        val online: Boolean,
        val version: String? = null,
        @SerialName("protocol") val protocolRange: ProtocolRange? = null,
        val lastCheckedAt: Long? = null,
        val error: String? = null,
    )

    @Serializable
    private data class HubHostCapabilityCardWire(
        val platform: String? = null,
        val arch: String? = null,
    )

    @Serializable
    private data class HubHostCapabilitiesWire(
        val status: String? = null,
        val card: HubHostCapabilityCardWire? = null,
    )

    @Serializable
    private data class HubHostEntryWire(
        val id: String,
        val label: String,
        val baseUrl: String,
        val enabled: Boolean,
        val isDefault: Boolean = false,
        val identityChanged: Boolean? = null,
        val status: HubHostStatusWire,
        val capabilities: HubHostCapabilitiesWire? = null,
    )

    @Serializable
    private data class HubHostListWire(
        val hosts: List<HubHostEntryWire>,
        val latestRelease: String? = null,
    )

    @Serializable
    private data class HubSummaryWire(
        val hosts: List<HostSummaryWire>? = null,
    ) {
        @Serializable
        data class HostSummaryWire(
            val hostId: String,
            val status: String? = null,
            val platform: String? = null,
            val summary: InnerSummary? = null,
        )

        @Serializable
        data class InnerSummary(
            // Canonical `AgentStatusSummary` fields (`packages/protocol/src/agent-summary.ts`).
            val running: Int? = null,
            val needYou: Int? = null,
            // Tolerant legacy aliases kept for backward compatibility.
            val runningCount: Int? = null,
            val waitingApprovalCount: Int? = null,
        )
    }

    fun decodeHostsFromHub(
        hostsJson: String,
        summaryJson: String? = null,
        clientProtocolVersion: Int = NativeChatProtocolConstants.WS_PROTOCOL_VERSION,
    ): List<FleetAdminHostSummary> {
        val decoded = try {
            json.decodeFromString<HubHostListWire>(hostsJson)
        } catch (_: Exception) {
            throw NativeFleetAdminError.DecodingError("Could not decode Hub host list.")
        }

        val runningByHost = HashMap<String, Int>()
        val approvalsByHost = HashMap<String, Int>()
        val platformByHost = HashMap<String, String>()
        if (summaryJson != null) {
            val summary = runCatching { json.decodeFromString<HubSummaryWire>(summaryJson) }.getOrNull()
            summary?.hosts?.forEach { entry ->
                entry.platform?.trim()?.takeIf { it.isNotEmpty() }?.let { platformByHost[entry.hostId] = it }
                if (entry.status != null && entry.status != "ok") return@forEach
                val inner = entry.summary ?: return@forEach
                (inner.running ?: inner.runningCount)?.let { runningByHost[entry.hostId] = it }
                (inner.needYou ?: inner.waitingApprovalCount)?.let { approvalsByHost[entry.hostId] = it }
            }
        }

        val latestVersion = decoded.latestRelease
            ?: FleetSemver.latestKnownVersion(decoded.hosts.map { it.status.version })

        return decoded.hosts.map { entry ->
            val compat = FleetHostCompatibility.negotiate(
                clientVersion = clientProtocolVersion,
                hostRange = if (entry.status.online) entry.status.protocolRange else null,
            )
            val drift = FleetVersionDrift.detect(
                hostVersion = entry.status.version,
                latestVersion = latestVersion,
            )
            val versionStatus = FleetHostVersionStatus.resolve(compat, drift)
            val capCard = entry.capabilities?.takeIf { it.status == "ok" }?.card
            FleetAdminHostSummary(
                id = entry.id,
                hubHostId = entry.id,
                label = entry.label,
                baseUrl = entry.baseUrl,
                enabled = entry.enabled,
                isDefault = entry.isDefault,
                online = entry.status.online,
                version = entry.status.version,
                protocolRange = entry.status.protocolRange,
                uptimeSeconds = null,
                lastCheckedAt = entry.status.lastCheckedAt,
                error = entry.status.error,
                runningSessions = runningByHost[entry.id],
                pendingApprovalsCount = approvalsByHost[entry.id] ?: 0,
                platform = capCard?.platform?.trim()?.ifEmpty { null } ?: platformByHost[entry.id],
                arch = capCard?.arch?.trim()?.ifEmpty { null },
                identityChanged = entry.identityChanged ?: false,
                compatibility = compat,
                drift = drift,
                versionStatus = versionStatus,
                drainState = null,
            )
        }
    }

    @Serializable
    private data class StandaloneHostListWire(
        val hosts: List<StandaloneHostInfoWire> = emptyList(),
    )

    @Serializable
    private data class StandaloneHostInfoWire(
        val id: String,
        val name: String = "",
        val version: String,
        @SerialName("protocol") val protocolRange: ProtocolRange,
        val online: Boolean,
        val runningSessions: Int? = null,
        val platform: String? = null,
        val arch: String? = null,
    )

    fun decodeStandaloneHost(
        profile: ServerProfile,
        health: HealthPayload?,
        hostsInfoJson: String?,
        drainState: FleetDrainStateDto?,
        clientProtocolVersion: Int = NativeChatProtocolConstants.WS_PROTOCOL_VERSION,
        nowMs: Long = System.currentTimeMillis(),
    ): FleetAdminHostSummary {
        val hostInfo = hostsInfoJson
            ?.let { runCatching { json.decodeFromString<StandaloneHostListWire>(it) }.getOrNull() }
            ?.hosts
            ?.firstOrNull()

        val version = hostInfo?.version ?: health?.version
        val protocolRange = hostInfo?.protocolRange ?: health?.protocolRange
        val online = (hostInfo?.online == true) || (health?.status == "ok")
        val compat = FleetHostCompatibility.negotiate(
            clientVersion = clientProtocolVersion,
            hostRange = if (online) protocolRange else null,
        )
        val drift = FleetVersionDrift.detect(hostVersion = version, latestVersion = version)
        val status = FleetHostVersionStatus.resolve(compat, drift)

        return FleetAdminHostSummary(
            id = hostInfo?.id ?: profile.id,
            hubHostId = null,
            label = hostInfo?.name?.takeIf { it.isNotBlank() } ?: profile.name,
            baseUrl = profile.urlString,
            enabled = true,
            isDefault = true,
            online = online,
            version = version,
            protocolRange = protocolRange,
            uptimeSeconds = health?.uptimeSeconds,
            lastCheckedAt = nowMs,
            error = if (online) null else "Host did not respond to health check.",
            runningSessions = hostInfo?.runningSessions,
            pendingApprovalsCount = drainState?.blockers?.count {
                it.reason == FleetDrainBlockerReason.AWAITING_APPROVAL
            } ?: 0,
            platform = hostInfo?.platform,
            arch = hostInfo?.arch,
            identityChanged = false,
            compatibility = compat,
            drift = drift,
            versionStatus = status,
            drainState = drainState,
        )
    }

    @Serializable
    private data class InstallableListWire(
        val agents: List<InstallableWire>,
    )

    @Serializable
    private data class InstallableWire(
        val id: String,
        val displayName: String = "",
        val method: String,
        val source: String = "",
        val updateDescription: String? = null,
        val unavailableReason: String? = null,
        val notes: List<String>? = null,
    )

    @Serializable
    private data class AgentListWire(
        val agents: List<AgentInfoWire> = emptyList(),
    )

    @Serializable
    private data class BinaryCopyWire(
        val kind: String = "",
    )

    @Serializable
    private data class AgentInfoWire(
        val id: String,
        val displayName: String = "",
        val available: Boolean = false,
        val setupState: String? = null,
        val setupDetail: String? = null,
        val installedVersion: String? = null,
        val latestVersion: String? = null,
        val hasUpdate: Boolean? = null,
        val officialInstall: Boolean? = null,
        val otherCopies: List<BinaryCopyWire>? = null,
        val binOverridden: Boolean? = null,
        val lastInstallOk: Boolean? = null,
        val lastInstallError: String? = null,
        val defaultModel: String? = null,
        val defaultEffort: String? = null,
    )

    fun decodeAgentCliStatuses(
        installableJson: String,
        agentsJson: String?,
    ): List<AgentCliStatusItem> {
        val catalog = try {
            json.decodeFromString<InstallableListWire>(installableJson)
        } catch (_: Exception) {
            throw NativeFleetAdminError.DecodingError("Could not decode installable agent CLI catalog.")
        }

        val infoById = HashMap<String, AgentInfoWire>()
        if (agentsJson != null) {
            val parsed = runCatching { json.decodeFromString<AgentListWire>(agentsJson) }.getOrNull()
            parsed?.agents?.forEach { infoById[it.id] = it }
        }

        val items = ArrayList<AgentCliStatusItem>()
        for (entry in catalog.agents) {
            // Closed-enum enforcement: ignore any unknown or unsafe CLI id.
            val cliId = InstallableAgentCliId.parse(entry.id) ?: continue
            val info = infoById[cliId.wireValue]
            val otherCopies = info?.otherCopies.orEmpty()
            val setupState = if (info?.setupState != null) {
                AgentCliSetupState.fromWire(info.setupState)
            } else if (info?.available == true) {
                AgentCliSetupState.UNKNOWN
            } else {
                AgentCliSetupState.NOT_INSTALLED
            }
            items.add(
                AgentCliStatusItem.sanitized(
                    id = cliId,
                    displayName = entry.displayName,
                    method = entry.method,
                    source = entry.source,
                    updateDescription = entry.updateDescription.orEmpty(),
                    unavailableReason = entry.unavailableReason,
                    notes = entry.notes.orEmpty(),
                    available = info?.available ?: false,
                    setupState = setupState,
                    setupDetail = info?.setupDetail,
                    installedVersion = info?.installedVersion,
                    latestVersion = info?.latestVersion,
                    hasUpdate = info?.hasUpdate ?: false,
                    officialInstall = info?.officialInstall,
                    otherCopiesCount = otherCopies.size,
                    hasRemovablePrefixCopy = otherCopies.any { it.kind == "install-prefix" },
                    binOverridden = info?.binOverridden ?: false,
                    lastInstallOk = info?.lastInstallOk,
                    lastInstallError = info?.lastInstallError,
                ),
            )
        }
        return items
    }

    @Serializable
    private data class LlmProvidersResponseWire(
        val providers: List<LlmProviderWire>,
        val encryptionAvailable: Boolean? = null,
    )

    @Serializable
    private data class LlmProviderWire(
        val id: String,
        val label: String,
        val kind: String,
        val baseUrl: String = "",
        val endpoints: List<String>? = null,
        val hasApiKey: Boolean = false,
        val keyUnreadable: Boolean? = null,
        val allowUnattended: Boolean? = null,
        val authMode: String? = null,
        val planType: String? = null,
        val lastTestedAt: Long? = null,
        val lastError: String? = null,
    )

    /** Decodes strictly zero-secret LLM provider rows, dropping any unknown/secret JSON keys. */
    fun decodeLlmProviders(raw: String): Pair<List<InspectedLlmProviderItem>, Boolean?> {
        val decoded = try {
            json.decodeFromString<LlmProvidersResponseWire>(raw)
        } catch (_: Exception) {
            throw NativeFleetAdminError.DecodingError("Could not decode configured LLM providers.")
        }
        val items = decoded.providers.map { p ->
            InspectedLlmProviderItem.sanitized(
                id = p.id,
                label = p.label,
                kind = p.kind,
                baseUrl = p.baseUrl,
                endpoints = p.endpoints.orEmpty(),
                hasApiKey = p.hasApiKey,
                keyUnreadable = p.keyUnreadable ?: false,
                allowUnattended = p.allowUnattended ?: false,
                authMode = p.authMode,
                planType = p.planType,
                lastTestedAt = p.lastTestedAt,
                lastError = p.lastError,
            )
        }
        return items to decoded.encryptionAvailable
    }

    @Serializable
    private data class CustomClaudeResponseWire(
        val providers: List<CustomClaudeWire>,
    )

    @Serializable
    private data class CustomClaudeWire(
        val id: String,
        val name: String,
        val providerKind: String,
        val baseUrl: String = "",
        val models: List<String> = emptyList(),
        val defaultModel: String = "",
        val smallModel: String? = null,
        val allowUnattended: Boolean? = null,
        val supportsEffort: Boolean? = null,
    )

    /** Decodes strictly zero-secret Custom Claude Code provider profiles. */
    fun decodeCustomClaudeProfiles(raw: String): List<InspectedCustomClaudeProfileItem> {
        val decoded = try {
            json.decodeFromString<CustomClaudeResponseWire>(raw)
        } catch (_: Exception) {
            throw NativeFleetAdminError.DecodingError("Could not decode custom Claude profiles.")
        }
        return decoded.providers.map { p ->
            InspectedCustomClaudeProfileItem.sanitized(
                id = p.id,
                name = p.name,
                providerKind = p.providerKind,
                baseUrl = p.baseUrl,
                models = p.models,
                defaultModel = p.defaultModel,
                smallModel = p.smallModel,
                allowUnattended = p.allowUnattended ?: false,
                supportsEffort = p.supportsEffort ?: true,
            )
        }
    }

    @Serializable
    private data class PlannerModelsResponseWire(
        val models: List<PlannerModelWire>,
    )

    @Serializable
    private data class PlannerModelWire(
        val id: String,
        val providerId: String,
        val modelId: String,
        val label: String,
        val capabilities: List<String>? = null,
        val supportsEffort: Boolean? = null,
        val contextWindow: Int? = null,
    )

    @Serializable
    private data class PlannerWorkspacesResponseWire(
        val workspaces: List<PlannerWorkspaceWire> = emptyList(),
    )

    @Serializable
    private data class PlannerWorkspaceWire(
        val name: String,
        val defaultModelId: String? = null,
    )

    fun decodePlannerModels(
        modelsJson: String,
        workspacesJson: String? = null,
    ): List<InspectedModelSummaryItem> {
        val decoded = try {
            json.decodeFromString<PlannerModelsResponseWire>(modelsJson)
        } catch (_: Exception) {
            throw NativeFleetAdminError.DecodingError("Could not decode configured models.")
        }
        val defaultAgentsByModelId = HashMap<String, MutableList<String>>()
        if (workspacesJson != null) {
            val ws = runCatching { json.decodeFromString<PlannerWorkspacesResponseWire>(workspacesJson) }.getOrNull()
            ws?.workspaces?.forEach { workspace ->
                val modelId = workspace.defaultModelId
                if (!modelId.isNullOrEmpty()) {
                    defaultAgentsByModelId.getOrPut(modelId) { ArrayList() }.add(workspace.name)
                }
            }
        }
        return decoded.models.map { m ->
            val caps = m.capabilities?.takeIf { it.isNotEmpty() } ?: listOf("chat")
            InspectedModelSummaryItem(
                id = m.id,
                providerId = m.providerId,
                modelId = ZeroSecretRedactor.redact(m.modelId),
                label = ZeroSecretRedactor.redact(m.label),
                capabilities = caps,
                supportsEffort = m.supportsEffort ?: true,
                contextWindow = m.contextWindow,
                defaultForAgents = defaultAgentsByModelId[m.id]?.toList().orEmpty(),
            )
        }
    }

    fun decodeAgentDefaultModels(agentsJson: String): List<InspectedAgentDefaultModelItem> {
        val decoded = runCatching { json.decodeFromString<AgentListWire>(agentsJson) }.getOrNull()
            ?: return emptyList()
        return decoded.agents
            .filter { it.id != "shell" }
            .map { agent ->
                InspectedAgentDefaultModelItem(
                    agentId = agent.id,
                    displayName = ZeroSecretRedactor.redact(agent.displayName.ifBlank { agent.id }),
                    available = agent.available,
                    defaultModel = ZeroSecretRedactor.redactOptional(agent.defaultModel),
                    defaultEffort = ZeroSecretRedactor.redactOptional(agent.defaultEffort),
                )
            }
    }

    @Serializable
    private data class McpRegistriesResponseWire(
        val registries: List<McpRegistryWire>,
    )

    @Serializable
    private data class McpRegistryWire(
        val id: String,
        val name: String,
        val description: String? = null,
        val transport: String = "",
        val url: String = "",
        val authKind: String = "none",
        val headerName: String? = null,
        val enabled: Boolean = true,
        val toolCount: Int = 0,
        val lastConnectedAt: Long? = null,
        val lastError: String? = null,
        val cooldownUntil: Long? = null,
        val protocolEra: String? = null,
        val protocolVersion: String? = null,
    )

    /** Decodes strictly zero-secret outbound MCP server health rows. */
    fun decodeMcpServers(
        raw: String,
        nowMs: Long = System.currentTimeMillis(),
    ): List<InspectedMcpServerItem> {
        val decoded = try {
            json.decodeFromString<McpRegistriesResponseWire>(raw)
        } catch (_: Exception) {
            throw NativeFleetAdminError.DecodingError("Could not decode outbound MCP registries.")
        }
        return decoded.registries.map { reg ->
            InspectedMcpServerItem.sanitized(
                id = reg.id,
                name = reg.name,
                description = reg.description,
                transport = reg.transport,
                url = reg.url,
                authKind = reg.authKind,
                headerName = reg.headerName,
                enabled = reg.enabled,
                toolCount = reg.toolCount,
                lastConnectedAt = reg.lastConnectedAt,
                lastError = reg.lastError,
                cooldownUntil = reg.cooldownUntil,
                protocolEra = reg.protocolEra,
                protocolVersion = reg.protocolVersion,
                nowMs = nowMs,
            )
        }
    }
}

// ---- Service Interface & Network Client ----

interface NativeFleetAdminService {
    suspend fun fetchFleetHosts(profile: ServerProfile): List<FleetAdminHostSummary>

    suspend fun fetchDrainState(
        profile: ServerProfile,
        hostId: String?,
    ): FleetDrainStateDto

    suspend fun probeHealth(
        profile: ServerProfile,
        hostId: String? = null,
    ): HealthPayload

    suspend fun restartHost(
        profile: ServerProfile,
        confirmation: FleetRestartConfirmationToken,
    ): FleetRestartAcceptedDto

    suspend fun fetchAgentCliStatuses(
        profile: ServerProfile,
        hostId: String?,
    ): List<AgentCliStatusItem>

    suspend fun refreshAgentClis(
        profile: ServerProfile,
        hostId: String?,
    ): List<AgentCliStatusItem>

    suspend fun installOrUpdateAgentCli(
        profile: ServerProfile,
        hostId: String?,
        cliId: InstallableAgentCliId,
        action: AgentInstallAction,
        onEvent: (AgentInstallProgressEvent) -> Unit,
    )

    suspend fun fetchProvidersAndMcpHealth(
        profile: ServerProfile,
        hostId: String?,
    ): ProvidersAndMcpHealthSnapshot
}

class NativeFleetAdminClient(
    private val transport: HeadlessHttpTransport,
    private val sseTransport: HeadlessHttpTransport = transport,
    private val cookieHeaderProvider: (Origin) -> String?,
    private val clockMs: () -> Long = { System.currentTimeMillis() },
    private val maxInstallSseBytes: Int = MAX_INSTALL_SSE_BYTES,
) : NativeFleetAdminService {

    private val json = Json {
        ignoreUnknownKeys = true
        isLenient = true
    }

    override suspend fun fetchFleetHosts(profile: ServerProfile): List<FleetAdminHostSummary> {
        val (originGuard, cookie) = resolveAuthContext(profile)
        if (profile.kind == ServerKind.HUB) {
            val hostsReq = NativeFleetAdminRequestBuilder.hubHostsRequest(profile.urlString, cookie)
                ?: throw NativeFleetAdminError.NotConfigured
            val hostsResp = perform(hostsReq, originGuard)
            validateStatus(hostsResp.statusCode, hostsResp.body)

            var summaryJson: String? = null
            val summaryReq = NativeFleetAdminRequestBuilder.hubAgentsSummaryRequest(profile.urlString, cookie)
            if (summaryReq != null) {
                val summaryResp = try {
                    perform(summaryReq, originGuard)
                } catch (err: CancellationException) {
                    throw err
                } catch (_: Throwable) {
                    null
                }
                if (summaryResp != null && summaryResp.statusCode in 200..299) {
                    summaryJson = summaryResp.body.toString(Charsets.UTF_8)
                }
            }
            return NativeFleetAdminDecoder.decodeHostsFromHub(
                hostsJson = hostsResp.body.toString(Charsets.UTF_8),
                summaryJson = summaryJson,
            )
        }

        val health = try {
            probeHealth(profile = profile, hostId = null)
        } catch (err: CancellationException) {
            throw err
        } catch (_: Throwable) {
            null
        }
        var hostsInfoJson: String? = null
        val hostsReq = NativeFleetAdminRequestBuilder.hostsInfoRequest(profile.urlString, null, cookie)
        if (hostsReq != null) {
            val resp = perform(hostsReq, originGuard)
            validateStatus(resp.statusCode, resp.body)
            hostsInfoJson = resp.body.toString(Charsets.UTF_8)
        }
        val drainState = try {
            fetchDrainState(profile = profile, hostId = null)
        } catch (err: CancellationException) {
            throw err
        } catch (_: Throwable) {
            null
        }
        return listOf(
            NativeFleetAdminDecoder.decodeStandaloneHost(
                profile = profile,
                health = health,
                hostsInfoJson = hostsInfoJson,
                drainState = drainState,
                nowMs = clockMs(),
            ),
        )
    }

    override suspend fun fetchDrainState(
        profile: ServerProfile,
        hostId: String?,
    ): FleetDrainStateDto {
        val effectiveHost = validatedHostId(profile, hostId)
        val (originGuard, cookie) = resolveAuthContext(profile)
        val req = NativeFleetAdminRequestBuilder.drainStateRequest(profile.urlString, effectiveHost, cookie)
            ?: throw NativeFleetAdminError.NotConfigured
        val resp = perform(req, originGuard)
        validateStatus(resp.statusCode, resp.body)
        return NativeFleetAdminDecoder.decodeDrainState(resp.body.toString(Charsets.UTF_8))
    }

    override suspend fun probeHealth(
        profile: ServerProfile,
        hostId: String?,
    ): HealthPayload {
        val effectiveHost = validatedHostId(profile, hostId)
        val originGuard = OriginGuard.fromUrlString(profile.urlString)
            ?: throw NativeFleetAdminError.NotConfigured
        // Hub `/h/<hostId>/health` requires a Hub session cookie.
        val cookie: String? = if (effectiveHost != null) {
            cookieHeaderProvider(originGuard.allowedOrigin)?.trim()?.ifEmpty { null }
                ?: throw NativeFleetAdminError.SignedOut
        } else {
            null
        }
        val req = NativeFleetAdminRequestBuilder.healthRequest(profile.urlString, effectiveHost, cookie)
            ?: throw NativeFleetAdminError.NotConfigured
        val resp = perform(req, originGuard)
        validateStatus(resp.statusCode, resp.body)
        return try {
            json.decodeFromString<HealthPayload>(resp.body.toString(Charsets.UTF_8))
        } catch (_: Exception) {
            throw NativeFleetAdminError.DecodingError("Could not decode /health response.")
        }
    }

    @Serializable
    private data class RestartRefusedWire(
        val error: ErrorBody? = null,
        val blockers: List<NativeFleetAdminDecoder.DrainBlockerWire>? = null,
    )

    override suspend fun restartHost(
        profile: ServerProfile,
        confirmation: FleetRestartConfirmationToken,
    ): FleetRestartAcceptedDto {
        val effectiveHost = validatedHostId(profile, confirmation.hostId)
        val (originGuard, cookie) = resolveAuthContext(profile)
        val req = NativeFleetAdminRequestBuilder.restartRequest(
            baseUrlString = profile.urlString,
            hostId = effectiveHost,
            force = confirmation.force,
            cookieHeader = cookie,
        ) ?: throw NativeFleetAdminError.NotConfigured
        val resp = perform(req, originGuard)

        if (resp.statusCode == 409) {
            val refused = runCatching {
                json.decodeFromString<RestartRefusedWire>(resp.body.toString(Charsets.UTF_8))
            }.getOrNull()
            throw NativeFleetAdminError.DrainBlocked(
                detail = ZeroSecretRedactor.redact(refused?.error?.message ?: "Active work is blocking restart."),
                blockers = refused?.blockers?.map { it.toDto() }.orEmpty(),
            )
        }
        if (resp.statusCode == 501) {
            val env = parseErrorEnvelope(resp.body)
            throw NativeFleetAdminError.RestartUnsupported(ZeroSecretRedactor.redact(env.second.orEmpty()))
        }

        validateStatus(resp.statusCode, resp.body)
        return NativeFleetAdminDecoder.decodeRestartAccepted(resp.body.toString(Charsets.UTF_8))
    }

    override suspend fun fetchAgentCliStatuses(
        profile: ServerProfile,
        hostId: String?,
    ): List<AgentCliStatusItem> {
        val effectiveHost = validatedHostId(profile, hostId)
        val (originGuard, cookie) = resolveAuthContext(profile)
        val installableReq = NativeFleetAdminRequestBuilder.installableAgentsRequest(
            profile.urlString, effectiveHost, cookie,
        ) ?: throw NativeFleetAdminError.NotConfigured
        val installableResp = perform(installableReq, originGuard)
        validateStatus(installableResp.statusCode, installableResp.body)

        var agentsJson: String? = null
        val agentsReq = NativeFleetAdminRequestBuilder.agentsListRequest(profile.urlString, effectiveHost, cookie)
        if (agentsReq != null) {
            val agentsResp = try {
                perform(agentsReq, originGuard)
            } catch (err: CancellationException) {
                throw err
            } catch (_: Throwable) {
                null
            }
            if (agentsResp != null && agentsResp.statusCode in 200..299) {
                agentsJson = agentsResp.body.toString(Charsets.UTF_8)
            }
        }
        return NativeFleetAdminDecoder.decodeAgentCliStatuses(
            installableJson = installableResp.body.toString(Charsets.UTF_8),
            agentsJson = agentsJson,
        )
    }

    override suspend fun refreshAgentClis(
        profile: ServerProfile,
        hostId: String?,
    ): List<AgentCliStatusItem> {
        val effectiveHost = validatedHostId(profile, hostId)
        val (originGuard, cookie) = resolveAuthContext(profile)
        val refreshReq = NativeFleetAdminRequestBuilder.refreshAgentsRequest(
            profile.urlString, effectiveHost, cookie,
        ) ?: throw NativeFleetAdminError.NotConfigured
        val refreshResp = perform(refreshReq, originGuard)
        validateStatus(refreshResp.statusCode, refreshResp.body)

        val installableReq = NativeFleetAdminRequestBuilder.installableAgentsRequest(
            profile.urlString, effectiveHost, cookie,
        ) ?: throw NativeFleetAdminError.NotConfigured
        val installableResp = perform(installableReq, originGuard)
        validateStatus(installableResp.statusCode, installableResp.body)

        return NativeFleetAdminDecoder.decodeAgentCliStatuses(
            installableJson = installableResp.body.toString(Charsets.UTF_8),
            agentsJson = refreshResp.body.toString(Charsets.UTF_8),
        )
    }

    override suspend fun installOrUpdateAgentCli(
        profile: ServerProfile,
        hostId: String?,
        cliId: InstallableAgentCliId,
        action: AgentInstallAction,
        onEvent: (AgentInstallProgressEvent) -> Unit,
    ) {
        val effectiveHost = validatedHostId(profile, hostId)
        val (originGuard, cookie) = resolveAuthContext(profile)
        val req = NativeFleetAdminRequestBuilder.installOrUpdateAgentRequest(
            baseUrlString = profile.urlString,
            hostId = effectiveHost,
            cliId = cliId,
            action = action,
            cookieHeader = cookie,
        ) ?: throw NativeFleetAdminError.InvalidAgentId

        val parserLock = Any()
        val parser = AgentInstallSseParser()
        var finished = false
        var receivedBytes = 0L
        var logLimitExceeded = false
        val statusCode = try {
            sseTransport.streamSse(
                request = req,
                originGuard = originGuard,
                maxBytes = maxInstallSseBytes,
            ) { line ->
                val lineBytes = line.toByteArray(Charsets.UTF_8).size + 1L
                val (event, shouldContinue) = synchronized(parserLock) {
                    receivedBytes += lineBytes
                    val ev = parser.feedLine(line)
                    when {
                        ev is AgentInstallProgressEvent.Finished -> {
                            finished = true
                            ev to false
                        }
                        receivedBytes >= maxInstallSseBytes -> {
                            logLimitExceeded = true
                            ev to false
                        }
                        else -> ev to !finished
                    }
                }
                if (event != null) onEvent(event)
                shouldContinue
            }
        } catch (err: CancellationException) {
            throw err
        } catch (err: HeadlessClientError) {
            if (err is HeadlessClientError.CrossOriginRedirectRefused) {
                throw NativeFleetAdminError.CrossOriginRedirectRefused
            }
            throw NativeFleetAdminError.NetworkError(ZeroSecretRedactor.redact(err.userMessage))
        } catch (_: SameOriginRedirectException) {
            throw NativeFleetAdminError.CrossOriginRedirectRefused
        } catch (err: Throwable) {
            throw NativeFleetAdminError.NetworkError(ZeroSecretRedactor.redact(err.message.orEmpty()))
        }

        val trailing = synchronized(parserLock) {
            val ev = parser.flush()
            if (ev is AgentInstallProgressEvent.Finished) {
                finished = true
            }
            ev
        }
        if (trailing != null) onEvent(trailing)

        if (statusCode !in 200..299) {
            when (statusCode) {
                401 -> throw NativeFleetAdminError.SignedOut
                409 -> throw NativeFleetAdminError.Conflict(
                    "Another agent install or update is already in progress, or the host home directory is not writable.",
                )
                else -> throw NativeFleetAdminError.ServerError(
                    statusCode = statusCode,
                    detail = "Agent ${action.displayLabel.lowercase(Locale.US)} failed (HTTP $statusCode).",
                )
            }
        }

        val (wasFinished, hitCap) = synchronized(parserLock) {
            val remaining = maxInstallSseBytes.toLong() - receivedBytes
            val margin = min(LOG_LIMIT_DETECTION_MARGIN_BYTES, max(1L, maxInstallSseBytes.toLong() / 10L))
            val likelyTruncatedByTransport = receivedBytes > 0L && remaining <= margin
            finished to (logLimitExceeded || likelyTruncatedByTransport)
        }
        if (!wasFinished) {
            if (hitCap) {
                onEvent(
                    AgentInstallProgressEvent.Log(
                        seq = 0,
                        text = "[live output truncated at 2 MiB stream cap]",
                        truncated = true,
                    ),
                )
                onEvent(
                    AgentInstallProgressEvent.Finished(
                        ok = false,
                        error = "Install log exceeded the 2 MiB live-stream cap. Refreshed host CLI status — check the CLI row to confirm completion.",
                        setupState = AgentCliSetupState.UNKNOWN,
                    ),
                )
            } else {
                onEvent(
                    AgentInstallProgressEvent.Finished(
                        ok = false,
                        error = "Install stream ended before reporting completion. Refreshed host CLI status.",
                        setupState = AgentCliSetupState.UNKNOWN,
                    ),
                )
            }
        }
    }

    override suspend fun fetchProvidersAndMcpHealth(
        profile: ServerProfile,
        hostId: String?,
    ): ProvidersAndMcpHealthSnapshot {
        val effectiveHost = validatedHostId(profile, hostId)
        val (originGuard, cookie) = resolveAuthContext(profile)

        var providers: List<InspectedLlmProviderItem> = emptyList()
        var customClaude: List<InspectedCustomClaudeProfileItem> = emptyList()
        var models: List<InspectedModelSummaryItem> = emptyList()
        var agentDefaultModels: List<InspectedAgentDefaultModelItem> = emptyList()
        var mcpServers: List<InspectedMcpServerItem> = emptyList()
        var encryptionAvailable: Boolean? = null
        val warnings = ArrayList<String>()

        // 1. LLM Providers
        NativeFleetAdminRequestBuilder.plannerProvidersRequest(profile.urlString, effectiveHost, cookie)?.let { req ->
            try {
                val resp = perform(req, originGuard)
                when {
                    resp.statusCode == 401 -> throw NativeFleetAdminError.SignedOut
                    resp.statusCode in 200..299 -> {
                        val (parsed, enc) = NativeFleetAdminDecoder.decodeLlmProviders(
                            resp.body.toString(Charsets.UTF_8),
                        )
                        providers = parsed
                        encryptionAvailable = enc
                    }
                    else -> warnings.add("LLM providers returned HTTP ${resp.statusCode}.")
                }
            } catch (err: CancellationException) {
                throw err
            } catch (err: NativeFleetAdminError.SignedOut) {
                throw err
            } catch (_: Throwable) {
                warnings.add("Could not load LLM providers.")
            }
        }

        // 2. Custom Claude Profiles
        NativeFleetAdminRequestBuilder.customClaudeProvidersRequest(profile.urlString, effectiveHost, cookie)?.let { req ->
            try {
                val resp = perform(req, originGuard)
                when {
                    resp.statusCode == 401 -> throw NativeFleetAdminError.SignedOut
                    resp.statusCode in 200..299 -> {
                        customClaude = NativeFleetAdminDecoder.decodeCustomClaudeProfiles(
                            resp.body.toString(Charsets.UTF_8),
                        )
                    }
                    resp.statusCode != 404 -> warnings.add("Custom Claude profiles returned HTTP ${resp.statusCode}.")
                }
            } catch (err: CancellationException) {
                throw err
            } catch (err: NativeFleetAdminError.SignedOut) {
                throw err
            } catch (_: Throwable) {
                warnings.add("Could not load custom Claude profiles.")
            }
        }

        // 3. Pocket Agent Models + Workspaces (default model attribution)
        var workspacesJson: String? = null
        NativeFleetAdminRequestBuilder.plannerWorkspacesRequest(profile.urlString, effectiveHost, cookie)?.let { req ->
            val resp = try {
                perform(req, originGuard)
            } catch (err: CancellationException) {
                throw err
            } catch (_: Throwable) {
                null
            }
            if (resp != null && resp.statusCode == 401) throw NativeFleetAdminError.SignedOut
            if (resp != null && resp.statusCode in 200..299) {
                workspacesJson = resp.body.toString(Charsets.UTF_8)
            }
        }

        NativeFleetAdminRequestBuilder.plannerModelsRequest(profile.urlString, effectiveHost, cookie)?.let { req ->
            try {
                val resp = perform(req, originGuard)
                when {
                    resp.statusCode == 401 -> throw NativeFleetAdminError.SignedOut
                    resp.statusCode in 200..299 -> {
                        models = NativeFleetAdminDecoder.decodePlannerModels(
                            modelsJson = resp.body.toString(Charsets.UTF_8),
                            workspacesJson = workspacesJson,
                        )
                    }
                    resp.statusCode != 404 -> warnings.add("Models catalog returned HTTP ${resp.statusCode}.")
                }
            } catch (err: CancellationException) {
                throw err
            } catch (err: NativeFleetAdminError.SignedOut) {
                throw err
            } catch (_: Throwable) {
                warnings.add("Could not load configured models.")
            }
        }

        // 4. Coding agent default models
        NativeFleetAdminRequestBuilder.agentsListRequest(profile.urlString, effectiveHost, cookie)?.let { req ->
            val resp = try {
                perform(req, originGuard)
            } catch (err: CancellationException) {
                throw err
            } catch (_: Throwable) {
                null
            }
            if (resp != null && resp.statusCode == 401) throw NativeFleetAdminError.SignedOut
            if (resp != null && resp.statusCode in 200..299) {
                agentDefaultModels = NativeFleetAdminDecoder.decodeAgentDefaultModels(
                    resp.body.toString(Charsets.UTF_8),
                )
            }
        }

        // 5. Outbound MCP Registries
        NativeFleetAdminRequestBuilder.mcpRegistriesRequest(profile.urlString, effectiveHost, cookie)?.let { req ->
            try {
                val resp = perform(req, originGuard)
                when {
                    resp.statusCode == 401 -> throw NativeFleetAdminError.SignedOut
                    resp.statusCode in 200..299 -> {
                        mcpServers = NativeFleetAdminDecoder.decodeMcpServers(
                            raw = resp.body.toString(Charsets.UTF_8),
                            nowMs = clockMs(),
                        )
                    }
                    resp.statusCode != 404 -> warnings.add("MCP servers returned HTTP ${resp.statusCode}.")
                }
            } catch (err: CancellationException) {
                throw err
            } catch (err: NativeFleetAdminError.SignedOut) {
                throw err
            } catch (_: Throwable) {
                warnings.add("Could not load outbound MCP server health.")
            }
        }

        return ProvidersAndMcpHealthSnapshot(
            providers = providers,
            customClaudeProfiles = customClaude,
            models = models,
            agentDefaultModels = agentDefaultModels,
            mcpServers = mcpServers,
            encryptionAvailable = encryptionAvailable,
            partialWarnings = warnings.map { ZeroSecretRedactor.redact(it) },
        )
    }

    private fun validatedHostId(profile: ServerProfile, hostId: String?): String? {
        if (profile.kind == ServerKind.HUB) {
            val trimmed = hostId?.trim().orEmpty()
            if (trimmed.isEmpty() || !NativeChromeValidator.isValidOpaqueId(trimmed)) {
                throw NativeFleetAdminError.HostSelectionRequired
            }
            return trimmed
        }
        return null
    }

    private fun resolveAuthContext(profile: ServerProfile): Pair<OriginGuard, String> {
        val originGuard = OriginGuard.fromUrlString(profile.urlString)
            ?: throw NativeFleetAdminError.NotConfigured
        val cookie = cookieHeaderProvider(originGuard.allowedOrigin)?.trim().orEmpty()
        if (cookie.isEmpty()) {
            throw NativeFleetAdminError.SignedOut
        }
        return originGuard to cookie
    }

    private suspend fun perform(request: HttpRequest, originGuard: OriginGuard): HttpResponse =
        try {
            transport.execute(request, originGuard)
        } catch (err: CancellationException) {
            throw err
        } catch (err: HeadlessClientError) {
            if (err is HeadlessClientError.CrossOriginRedirectRefused) {
                throw NativeFleetAdminError.CrossOriginRedirectRefused
            }
            throw NativeFleetAdminError.NetworkError(ZeroSecretRedactor.redact(err.userMessage))
        } catch (_: SameOriginRedirectException) {
            throw NativeFleetAdminError.CrossOriginRedirectRefused
        } catch (err: Throwable) {
            throw NativeFleetAdminError.NetworkError(ZeroSecretRedactor.redact(err.message.orEmpty()))
        }

    @Serializable
    private data class ErrorEnvelope(
        val error: ErrorBody? = null,
    )

    @Serializable
    private data class ErrorBody(
        val code: String? = null,
        val message: String? = null,
    )

    private fun parseErrorEnvelope(body: ByteArray): Pair<String?, String?> {
        val decoded = runCatching {
            json.decodeFromString<ErrorEnvelope>(body.toString(Charsets.UTF_8))
        }.getOrNull()
        return decoded?.error?.code to decoded?.error?.message
    }

    private fun validateStatus(statusCode: Int, body: ByteArray) {
        if (statusCode in 200..299) return
        val (_, message) = parseErrorEnvelope(body)
        val safeMessage = ZeroSecretRedactor.redact(message.orEmpty())
        when (statusCode) {
            401 -> throw NativeFleetAdminError.SignedOut
            409 -> throw NativeFleetAdminError.Conflict(safeMessage)
            else -> throw NativeFleetAdminError.ServerError(statusCode, safeMessage)
        }
    }

    companion object {
        const val MAX_INSTALL_SSE_BYTES: Int = 2 * 1024 * 1024
        private const val LOG_LIMIT_DETECTION_MARGIN_BYTES: Long = 16L * 1024L
    }
}

// ---- Post-Restart Liveness Proof Tracker (Pure, Unit-Tested) ----

/**
 * Verifies that a host actually restarted into a **new** process rather than accepting a stale
 * Hub `online` flag or the old, still-draining process.
 *
 * Proof of a new process requires at least one of:
 * 1. Observing a down-then-up transition ([recordProbeFailure] followed by a subsequent
 *    `status == "ok"` `/health` response), OR
 * 2. Observing `uptimeSeconds` strictly decrease relative to a known baseline (captured before
 *    `POST /api/admin/restart`) or an earlier post-restart probe.
 */
class FleetRestartLivenessTracker(
    val baselineUptimeSeconds: Double? = null,
) {
    var lastObservedUptimeSeconds: Double? = baselineUptimeSeconds
        private set

    var observedDown: Boolean = false
        private set

    fun recordProbeFailure() {
        observedDown = true
    }

    /**
     * Evaluates a live `GET [/h/<hostId>]/health` payload.
     *
     * Returns `true` ONLY once a new process is proven online; returns `false` while the old,
     * still-draining process keeps answering with monotonically non-decreasing uptime.
     */
    fun recordProbeSuccess(payload: HealthPayload): Boolean {
        if (payload.status != "ok") {
            observedDown = true
            return false
        }
        if (observedDown) {
            lastObservedUptimeSeconds = payload.uptimeSeconds
            return true
        }
        val prior = lastObservedUptimeSeconds ?: baselineUptimeSeconds
        if (prior != null && payload.uptimeSeconds < prior) {
            lastObservedUptimeSeconds = payload.uptimeSeconds
            return true
        }
        lastObservedUptimeSeconds = if (lastObservedUptimeSeconds != null) {
            max(lastObservedUptimeSeconds!!, payload.uptimeSeconds)
        } else {
            payload.uptimeSeconds
        }
        return false
    }
}

// ---- Tabs, Navigation Request & Strictly In-Memory Store ----

enum class NativeFleetAdminTab(val title: String) {
    HOSTS("Hosts"),
    AGENT_CLIS("Agent CLIs"),
    PROVIDERS_MCP("Providers & MCP"),
}

data class FleetAdminOpenRequest(
    val id: String = UUID.randomUUID().toString(),
    val initialTab: NativeFleetAdminTab = NativeFleetAdminTab.HOSTS,
    val initialHostId: String? = null,
)

sealed class FleetHostRestartPhase {
    data object Idle : FleetHostRestartPhase()
    data class Restarting(val hostLabel: String) : FleetHostRestartPhase()
    data class BackOnline(val hostLabel: String, val version: String) : FleetHostRestartPhase()
    data class TimedOut(val hostLabel: String) : FleetHostRestartPhase()
}

data class NativeFleetAdminUiState(
    val hosts: List<FleetAdminHostSummary> = emptyList(),
    val selectedHostId: String? = null,
    val drainStateByHostKey: Map<String, FleetDrainStateDto> = emptyMap(),
    val cliStatuses: List<AgentCliStatusItem> = emptyList(),
    val installJobsByHostKey: Map<String, AgentInstallLiveJobState> = emptyMap(),
    val providersHealth: ProvidersAndMcpHealthSnapshot? = null,
    val restartPhase: FleetHostRestartPhase = FleetHostRestartPhase.Idle,
    val isLoadingHosts: Boolean = false,
    val isLoadingDrainState: Boolean = false,
    val isRestarting: Boolean = false,
    val isLoadingClis: Boolean = false,
    val isRefreshingClis: Boolean = false,
    val isLoadingProviders: Boolean = false,
    val errorMessage: String? = null,
    val noticeMessage: String? = null,
    val isLocked: Boolean = false,
    val requiresWebLogin: Boolean = false,
) {
    val activeInstallJob: AgentInstallLiveJobState?
        get() = installJobsByHostKey[NativeFleetAdminStore.hostCacheKey(selectedHostId)]

    val activeDrainState: FleetDrainStateDto?
        get() = drainStateByHostKey[NativeFleetAdminStore.hostCacheKey(selectedHostId)]

    val selectedHostSummary: FleetAdminHostSummary?
        get() = if (selectedHostId != null) {
            hosts.firstOrNull { it.hubHostId == selectedHostId || it.id == selectedHostId }
        } else {
            hosts.firstOrNull()
        }

    val isAnyLoading: Boolean
        get() = isLoadingHosts || isLoadingDrainState || isLoadingClis || isRefreshingClis || isLoadingProviders

    fun installJob(forHostId: String?): AgentInstallLiveJobState? =
        installJobsByHostKey[NativeFleetAdminStore.hostCacheKey(forHostId)]
}

class NativeFleetAdminStore(
    private val service: NativeFleetAdminService,
    initialLocked: Boolean = false,
    private val scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Default),
    private val restartPollInitialDelayMs: Long = 2_500L,
    private val restartPollIntervalMs: Long = 2_000L,
    restartPollMaxAttempts: Int = 45,
) {
    private val lock = Any()
    private val _state = MutableStateFlow(NativeFleetAdminUiState(isLocked = initialLocked))
    val state: StateFlow<NativeFleetAdminUiState> = _state.asStateFlow()
    val currentState: NativeFleetAdminUiState get() = _state.value

    private val maxPollAttempts: Int = max(1, restartPollMaxAttempts)

    @Volatile
    private var isLocked: Boolean = initialLocked

    private var generation: Long = 0L
    private var hostScopeGeneration: Long = 0L
    private val installJobs = HashMap<String, Job>()
    private var restartPollJob: Job? = null

    fun selectHost(id: String?) {
        synchronized(lock) {
            if (isLocked) return
            val nextId = id?.trim()?.ifEmpty { null }
            if (nextId == _state.value.selectedHostId) return
            hostScopeGeneration += 1L
            _state.value = _state.value.copy(
                selectedHostId = nextId,
                cliStatuses = emptyList(),
                providersHealth = null,
                isLoadingClis = false,
                isRefreshingClis = false,
                isLoadingProviders = false,
                errorMessage = null,
            )
        }
    }

    fun dismissRestartPhase() {
        synchronized(lock) {
            if (_state.value.restartPhase !is FleetHostRestartPhase.Restarting) {
                _state.value = _state.value.copy(restartPhase = FleetHostRestartPhase.Idle)
            }
        }
    }

    suspend fun refreshHosts(profile: ServerProfile?, preferredHostId: String? = null) {
        val opGen = synchronized(lock) {
            if (!AppLockPolicy.allowsFleetAdminNetworkActivity(isLocked = isLocked)) {
                _state.value = _state.value.copy(errorMessage = NativeFleetAdminError.AppLocked.userMessage)
                return
            }
            if (profile == null) {
                _state.value = _state.value.copy(errorMessage = NativeFleetAdminError.NotConfigured.userMessage)
                return
            }
            _state.value = _state.value.copy(
                isLoadingHosts = true,
                errorMessage = null,
                requiresWebLogin = false,
            )
            generation
        }

        try {
            val loaded = service.fetchFleetHosts(profile = profile!!)
            val hostToFetchDrain: Pair<Boolean, String?> = synchronized(lock) {
                if (generation != opGen || isLocked) return
                val cur = _state.value
                val nextDrainMap = cur.drainStateByHostKey.toMutableMap()
                for (host in loaded) {
                    host.drainState?.let { nextDrainMap[hostCacheKey(host.hubHostId)] = it }
                }

                val previousSelected = cur.selectedHostId
                val nextSelected: String? = if (profile.kind == ServerKind.HUB) {
                    when {
                        preferredHostId != null && loaded.any { it.hubHostId == preferredHostId && it.enabled } ->
                            preferredHostId
                        previousSelected != null && loaded.any { it.hubHostId == previousSelected && it.enabled } ->
                            previousSelected
                        else -> loaded.firstOrNull { it.isDefault && it.enabled }?.hubHostId
                            ?: loaded.firstOrNull { it.enabled && it.online }?.hubHostId
                            ?: loaded.firstOrNull { it.enabled }?.hubHostId
                    }
                } else {
                    null
                }

                val scopeChanged = nextSelected != previousSelected
                if (scopeChanged) {
                    hostScopeGeneration += 1L
                }
                val updated = cur.copy(
                    hosts = loaded,
                    selectedHostId = nextSelected,
                    drainStateByHostKey = nextDrainMap,
                    cliStatuses = if (scopeChanged) emptyList() else cur.cliStatuses,
                    providersHealth = if (scopeChanged) null else cur.providersHealth,
                    isLoadingClis = if (scopeChanged) false else cur.isLoadingClis,
                    isRefreshingClis = if (scopeChanged) false else cur.isRefreshingClis,
                    isLoadingProviders = if (scopeChanged) false else cur.isLoadingProviders,
                    isLoadingHosts = false,
                )
                _state.value = updated
                val selected = updated.selectedHostSummary
                val shouldFetch = selected != null && selected.online && selected.drainState == null
                shouldFetch to selected?.hubHostId
            }

            if (hostToFetchDrain.first) {
                refreshDrainState(profile = profile, hostId = hostToFetchDrain.second)
            }
        } catch (err: CancellationException) {
            synchronized(lock) {
                if (generation == opGen) {
                    _state.value = _state.value.copy(isLoadingHosts = false)
                }
            }
            throw err
        } catch (err: Throwable) {
            val msg = (err as? NativeFleetAdminError)?.userMessage
                ?: ZeroSecretRedactor.redact(err.message.orEmpty()).ifBlank { "Could not load hosts." }
            synchronized(lock) {
                if (generation != opGen || isLocked) return
                _state.value = _state.value.copy(
                    isLoadingHosts = false,
                    errorMessage = msg,
                    requiresWebLogin = err is NativeFleetAdminError.SignedOut,
                )
            }
        }
    }

    suspend fun refreshDrainState(profile: ServerProfile?, hostId: String?): FleetDrainStateDto? {
        val (opGen, effectiveHostId, targetKey) = synchronized(lock) {
            if (!AppLockPolicy.allowsFleetAdminNetworkActivity(isLocked = isLocked) || profile == null) {
                return null
            }
            if (requiresHostSelection(profile, hostId)) return null
            val eff = if (profile.kind == ServerKind.HUB) hostId?.trim()?.ifEmpty { null } else null
            _state.value = _state.value.copy(isLoadingDrainState = true)
            Triple(generation, eff, hostCacheKey(eff))
        }

        return try {
            val stateDto = service.fetchDrainState(profile = profile!!, hostId = effectiveHostId)
            synchronized(lock) {
                if (generation != opGen || isLocked) return null
                val cur = _state.value
                val nextDrain = cur.drainStateByHostKey.toMutableMap().apply { put(targetKey, stateDto) }
                val nextHosts = cur.hosts.map { h ->
                    if (hostCacheKey(h.hubHostId) == targetKey) h.copy(drainState = stateDto) else h
                }
                _state.value = cur.copy(
                    drainStateByHostKey = nextDrain,
                    hosts = nextHosts,
                    isLoadingDrainState = false,
                )
            }
            stateDto
        } catch (err: CancellationException) {
            synchronized(lock) {
                if (generation == opGen) {
                    _state.value = _state.value.copy(isLoadingDrainState = false)
                }
            }
            throw err
        } catch (err: Throwable) {
            val msg = (err as? NativeFleetAdminError)?.userMessage
                ?: ZeroSecretRedactor.redact(err.message.orEmpty()).ifBlank { "Could not load drain state." }
            synchronized(lock) {
                if (generation != opGen || isLocked) return null
                val cur = _state.value
                _state.value = cur.copy(
                    isLoadingDrainState = false,
                    errorMessage = if (hostCacheKey(cur.selectedHostId) == targetKey) msg else cur.errorMessage,
                    requiresWebLogin = err is NativeFleetAdminError.SignedOut,
                )
            }
            null
        }
    }

    /**
     * Triggers `POST [/h/<hostId>]/api/admin/restart` with `{ force }` ONLY, strictly gated behind
     * the 2-step destructive confirmation gate. Captures a pre-restart live `/health` uptime
     * baseline and polls live `/health` until a new process is proven online.
     */
    suspend fun requestHostRestart(
        profile: ServerProfile?,
        hostId: String?,
        targetHostName: String,
        force: Boolean,
        step1WarningReviewed: Boolean,
        step2DestructiveConfirmed: Boolean,
    ): FleetRestartAcceptedDto? {
        val (opGen, confirmation, effectiveHostId, cachedUptime) = synchronized(lock) {
            if (profile == null) {
                _state.value = _state.value.copy(errorMessage = NativeFleetAdminError.NotConfigured.userMessage)
                return null
            }
            val eff = if (profile.kind == ServerKind.HUB) hostId?.trim()?.ifEmpty { null } else null
            if (requiresHostSelection(profile, eff)) {
                _state.value = _state.value.copy(errorMessage = NativeFleetAdminError.HostSelectionRequired.userMessage)
                return null
            }
            val gate = FleetRestartConfirmationGate.verify(
                hostId = eff,
                targetHostName = targetHostName,
                force = force,
                isLocked = isLocked,
                step1WarningReviewed = step1WarningReviewed,
                step2DestructiveConfirmed = step2DestructiveConfirmed,
            )
            val token = gate.getOrElse { err ->
                val msg = (err as? NativeFleetAdminError)?.userMessage ?: err.message.orEmpty()
                _state.value = _state.value.copy(errorMessage = msg)
                return null
            }
            val cached = _state.value.hosts.firstOrNull { it.hubHostId == eff }?.uptimeSeconds
            _state.value = _state.value.copy(
                isRestarting = true,
                errorMessage = null,
                noticeMessage = null,
            )
            Quad(generation, token, eff, cached)
        }

        val targetProfile = profile!!
        // Capture a pre-restart live `/health` uptime baseline so post-restart polling never
        // mistakes the old, still-draining process for a fresh boot.
        val baselineHealth = try {
            service.probeHealth(profile = targetProfile, hostId = effectiveHostId)
        } catch (err: CancellationException) {
            synchronized(lock) {
                if (generation == opGen) _state.value = _state.value.copy(isRestarting = false)
            }
            throw err
        } catch (_: Throwable) {
            null
        }
        synchronized(lock) {
            if (generation != opGen || isLocked) return null
        }
        val baselineUptime = baselineHealth?.uptimeSeconds ?: cachedUptime

        return try {
            val accepted = service.restartHost(profile = targetProfile, confirmation = confirmation)
            synchronized(lock) {
                if (generation != opGen || isLocked) return null
                _state.value = _state.value.copy(
                    isRestarting = false,
                    noticeMessage = if (accepted.forced) {
                        "Restart requested for ${confirmation.targetHostName} (forced drain, exit ${accepted.exitCode})."
                    } else {
                        "Clean drain & restart requested for ${confirmation.targetHostName} (exit ${accepted.exitCode})."
                    },
                    restartPhase = FleetHostRestartPhase.Restarting(hostLabel = confirmation.targetHostName),
                )
            }
            startPostRestartHealthPoll(
                profile = targetProfile,
                hostId = effectiveHostId,
                hostLabel = confirmation.targetHostName,
                baselineUptimeSeconds = baselineUptime,
                opGen = opGen,
            )
            accepted
        } catch (err: CancellationException) {
            synchronized(lock) {
                if (generation == opGen) _state.value = _state.value.copy(isRestarting = false)
            }
            throw err
        } catch (err: NativeFleetAdminError.DrainBlocked) {
            synchronized(lock) {
                if (generation != opGen || isLocked) return null
                val cur = _state.value
                val key = hostCacheKey(effectiveHostId)
                val existing = cur.drainStateByHostKey[key]
                val updatedDrain = FleetDrainStateDto(
                    restartSupported = existing?.restartSupported ?: true,
                    blockers = err.blockers,
                    durableTurnsHumanEnabled = existing?.durableTurnsHumanEnabled,
                    durableTurnsUnattendedEnabled = existing?.durableTurnsUnattendedEnabled,
                    returnToConsoleSupported = existing?.returnToConsoleSupported,
                )
                val nextDrain = cur.drainStateByHostKey.toMutableMap().apply { put(key, updatedDrain) }
                val nextHosts = cur.hosts.map { h ->
                    if (hostCacheKey(h.hubHostId) == key) h.copy(drainState = updatedDrain) else h
                }
                _state.value = cur.copy(
                    drainStateByHostKey = nextDrain,
                    hosts = nextHosts,
                    isRestarting = false,
                    errorMessage = err.userMessage,
                )
            }
            null
        } catch (err: Throwable) {
            val msg = (err as? NativeFleetAdminError)?.userMessage
                ?: ZeroSecretRedactor.redact(err.message.orEmpty()).ifBlank { "Restart request failed." }
            synchronized(lock) {
                if (generation != opGen || isLocked) return null
                _state.value = _state.value.copy(
                    isRestarting = false,
                    errorMessage = msg,
                    requiresWebLogin = err is NativeFleetAdminError.SignedOut,
                )
            }
            null
        }
    }

    suspend fun refreshAgentClis(profile: ServerProfile?, hostId: String?, probeRemote: Boolean = false) {
        val (opGen, opHostGen, effectiveHostId, targetKey) = synchronized(lock) {
            if (!AppLockPolicy.allowsFleetAdminNetworkActivity(isLocked = isLocked)) {
                _state.value = _state.value.copy(errorMessage = NativeFleetAdminError.AppLocked.userMessage)
                return
            }
            if (profile == null) {
                _state.value = _state.value.copy(errorMessage = NativeFleetAdminError.NotConfigured.userMessage)
                return
            }
            if (requiresHostSelection(profile, hostId)) {
                _state.value = _state.value.copy(errorMessage = NativeFleetAdminError.HostSelectionRequired.userMessage)
                return
            }
            val eff = if (profile.kind == ServerKind.HUB) hostId?.trim()?.ifEmpty { null } else null
            val key = hostCacheKey(eff)
            var cur = _state.value
            if (profile.kind == ServerKind.HUB) {
                if (cur.selectedHostId == null) {
                    cur = cur.copy(selectedHostId = eff)
                } else if (hostCacheKey(cur.selectedHostId) != key) {
                    return
                }
            }
            _state.value = cur.copy(
                isRefreshingClis = if (probeRemote) true else cur.isRefreshingClis,
                isLoadingClis = if (!probeRemote) true else cur.isLoadingClis,
                errorMessage = null,
            )
            Quad(generation, hostScopeGeneration, eff, key)
        }

        try {
            val items = if (probeRemote) {
                service.refreshAgentClis(profile = profile!!, hostId = effectiveHostId)
            } else {
                service.fetchAgentCliStatuses(profile = profile!!, hostId = effectiveHostId)
            }
            synchronized(lock) {
                if (generation != opGen ||
                    hostScopeGeneration != opHostGen ||
                    hostCacheKey(_state.value.selectedHostId) != targetKey ||
                    isLocked
                ) {
                    return
                }
                _state.value = _state.value.copy(
                    cliStatuses = items,
                    isLoadingClis = false,
                    isRefreshingClis = false,
                )
            }
        } catch (err: CancellationException) {
            synchronized(lock) {
                if (generation == opGen && hostScopeGeneration == opHostGen) {
                    _state.value = _state.value.copy(isLoadingClis = false, isRefreshingClis = false)
                }
            }
            throw err
        } catch (err: Throwable) {
            val msg = (err as? NativeFleetAdminError)?.userMessage
                ?: ZeroSecretRedactor.redact(err.message.orEmpty()).ifBlank { "Could not load agent CLIs." }
            synchronized(lock) {
                if (generation != opGen ||
                    hostScopeGeneration != opHostGen ||
                    hostCacheKey(_state.value.selectedHostId) != targetKey ||
                    isLocked
                ) {
                    return
                }
                _state.value = _state.value.copy(
                    isLoadingClis = false,
                    isRefreshingClis = false,
                    errorMessage = msg,
                    requiresWebLogin = err is NativeFleetAdminError.SignedOut,
                )
            }
        }
    }

    fun startAgentCliInstallOrUpdate(
        profile: ServerProfile?,
        hostId: String?,
        cliId: InstallableAgentCliId,
        action: AgentInstallAction,
    ) {
        val (opGen, effectiveHostId, targetKey) = synchronized(lock) {
            if (!AppLockPolicy.allowsFleetAdminMutation(isLocked = isLocked)) {
                _state.value = _state.value.copy(errorMessage = NativeFleetAdminError.AppLocked.userMessage)
                return
            }
            if (profile == null) {
                _state.value = _state.value.copy(errorMessage = NativeFleetAdminError.NotConfigured.userMessage)
                return
            }
            if (requiresHostSelection(profile, hostId)) {
                _state.value = _state.value.copy(errorMessage = NativeFleetAdminError.HostSelectionRequired.userMessage)
                return
            }
            val eff = if (profile.kind == ServerKind.HUB) hostId?.trim()?.ifEmpty { null } else null
            val key = hostCacheKey(eff)
            val cur = _state.value
            if (profile.kind == ServerKind.HUB &&
                cur.selectedHostId != null &&
                hostCacheKey(cur.selectedHostId) != key
            ) {
                return
            }
            if (cur.installJobsByHostKey[key]?.isRunning == true) {
                _state.value = cur.copy(
                    errorMessage = NativeFleetAdminError.Conflict(
                        "An agent CLI install or update is already running on this host.",
                    ).userMessage,
                )
                return
            }
            installJobs.remove(key)?.cancel()
            val targetLabel = cur.hosts.firstOrNull { hostCacheKey(it.hubHostId) == key }?.label
                ?: eff
                ?: profile.name
            val initialJob = AgentInstallLiveJobState(
                hostId = eff,
                hostLabel = targetLabel,
                cliId = cliId,
                action = action,
                isRunning = true,
            )
            val nextJobs = cur.installJobsByHostKey.toMutableMap().apply { put(key, initialJob) }
            _state.value = cur.copy(
                installJobsByHostKey = nextJobs,
                errorMessage = null,
                noticeMessage = null,
            )
            Triple(generation, eff, key)
        }

        val targetProfile = profile!!
        val job = scope.launch {
            try {
                service.installOrUpdateAgentCli(
                    profile = targetProfile,
                    hostId = effectiveHostId,
                    cliId = cliId,
                    action = action,
                ) { event ->
                    synchronized(lock) {
                        if (generation != opGen || isLocked) return@synchronized
                        val cur = _state.value
                        val existing = cur.installJobsByHostKey[targetKey] ?: return@synchronized
                        val nextJobs = cur.installJobsByHostKey.toMutableMap().apply {
                            put(targetKey, existing.withEvent(event))
                        }
                        _state.value = cur.copy(installJobsByHostKey = nextJobs)
                    }
                }
                val shouldRefreshVisible = synchronized(lock) {
                    if (generation != opGen || isLocked) return@launch
                    val cur = _state.value
                    val existing = cur.installJobsByHostKey[targetKey]
                    if (existing != null && (existing.isRunning || existing.finishedOk == null)) {
                        val nextJobs = cur.installJobsByHostKey.toMutableMap().apply {
                            put(
                                targetKey,
                                existing.copy(
                                    isRunning = false,
                                    finishedOk = existing.finishedOk ?: false,
                                    errorMessage = existing.errorMessage
                                        ?: "Install stream ended before reporting completion.",
                                ),
                            )
                        }
                        _state.value = cur.copy(installJobsByHostKey = nextJobs)
                    }
                    hostCacheKey(_state.value.selectedHostId) == targetKey
                }
                if (shouldRefreshVisible) {
                    refreshAgentClis(profile = targetProfile, hostId = effectiveHostId, probeRemote = false)
                }
            } catch (_: CancellationException) {
                // Cancelled by wipe or replacement.
            } catch (err: Throwable) {
                val msg = (err as? NativeFleetAdminError)?.userMessage
                    ?: ZeroSecretRedactor.redact(err.message.orEmpty()).ifBlank { "Install failed." }
                synchronized(lock) {
                    if (generation != opGen || isLocked) return@synchronized
                    val cur = _state.value
                    val existing = cur.installJobsByHostKey[targetKey]
                    val nextJobs = if (existing != null) {
                        cur.installJobsByHostKey.toMutableMap().apply {
                            put(
                                targetKey,
                                existing.copy(isRunning = false, finishedOk = false, errorMessage = msg),
                            )
                        }
                    } else {
                        cur.installJobsByHostKey
                    }
                    _state.value = cur.copy(
                        installJobsByHostKey = nextJobs,
                        errorMessage = if (hostCacheKey(cur.selectedHostId) == targetKey) msg else cur.errorMessage,
                        requiresWebLogin = err is NativeFleetAdminError.SignedOut,
                    )
                }
            } finally {
                synchronized(lock) {
                    if (generation == opGen) {
                        installJobs.remove(targetKey)
                    }
                }
            }
        }
        synchronized(lock) {
            if (generation == opGen && !isLocked && job.isActive) {
                installJobs[targetKey] = job
            } else if (!job.isCompleted) {
                job.cancel()
            }
        }
    }

    suspend fun refreshProvidersAndMcp(profile: ServerProfile?, hostId: String?) {
        val (opGen, opHostGen, effectiveHostId, targetKey) = synchronized(lock) {
            if (!AppLockPolicy.allowsFleetAdminNetworkActivity(isLocked = isLocked)) {
                _state.value = _state.value.copy(errorMessage = NativeFleetAdminError.AppLocked.userMessage)
                return
            }
            if (profile == null) {
                _state.value = _state.value.copy(errorMessage = NativeFleetAdminError.NotConfigured.userMessage)
                return
            }
            if (requiresHostSelection(profile, hostId)) {
                _state.value = _state.value.copy(errorMessage = NativeFleetAdminError.HostSelectionRequired.userMessage)
                return
            }
            val eff = if (profile.kind == ServerKind.HUB) hostId?.trim()?.ifEmpty { null } else null
            val key = hostCacheKey(eff)
            var cur = _state.value
            if (profile.kind == ServerKind.HUB) {
                if (cur.selectedHostId == null) {
                    cur = cur.copy(selectedHostId = eff)
                } else if (hostCacheKey(cur.selectedHostId) != key) {
                    return
                }
            }
            _state.value = cur.copy(isLoadingProviders = true, errorMessage = null)
            Quad(generation, hostScopeGeneration, eff, key)
        }

        try {
            val snapshot = service.fetchProvidersAndMcpHealth(profile = profile!!, hostId = effectiveHostId)
            synchronized(lock) {
                if (generation != opGen ||
                    hostScopeGeneration != opHostGen ||
                    hostCacheKey(_state.value.selectedHostId) != targetKey ||
                    isLocked
                ) {
                    return
                }
                _state.value = _state.value.copy(
                    providersHealth = snapshot,
                    isLoadingProviders = false,
                )
            }
        } catch (err: CancellationException) {
            synchronized(lock) {
                if (generation == opGen && hostScopeGeneration == opHostGen) {
                    _state.value = _state.value.copy(isLoadingProviders = false)
                }
            }
            throw err
        } catch (err: Throwable) {
            val msg = (err as? NativeFleetAdminError)?.userMessage
                ?: ZeroSecretRedactor.redact(err.message.orEmpty()).ifBlank { "Could not load providers." }
            synchronized(lock) {
                if (generation != opGen ||
                    hostScopeGeneration != opHostGen ||
                    hostCacheKey(_state.value.selectedHostId) != targetKey ||
                    isLocked
                ) {
                    return
                }
                _state.value = _state.value.copy(
                    providersHealth = null,
                    isLoadingProviders = false,
                    errorMessage = msg,
                    requiresWebLogin = err is NativeFleetAdminError.SignedOut,
                )
            }
        }
    }

    private fun startPostRestartHealthPoll(
        profile: ServerProfile,
        hostId: String?,
        hostLabel: String,
        baselineUptimeSeconds: Double?,
        opGen: Long,
    ) {
        synchronized(lock) {
            restartPollJob?.cancel()
            restartPollJob = null
        }
        val initialDelay = restartPollInitialDelayMs
        val pollInterval = restartPollIntervalMs
        val attempts = maxPollAttempts

        val job = scope.launch {
            if (initialDelay > 0L) delay(initialDelay)
            val tracker = FleetRestartLivenessTracker(baselineUptimeSeconds = baselineUptimeSeconds)

            for (attempt in 0 until attempts) {
                val stillValid = synchronized(lock) { generation == opGen && !isLocked }
                if (!stillValid || !isActive) return@launch
                try {
                    // Always probe live `/health` (`/h/<hostId>/health` on Hub) instead of
                    // trusting Hub's 30 s cached `online` flag, and require proof of a new
                    // process (uptime reset or observed down-then-up) before reporting back online.
                    val health = service.probeHealth(profile = profile, hostId = hostId)
                    val stillValidAfter = synchronized(lock) { generation == opGen && !isLocked }
                    if (!stillValidAfter || !isActive) return@launch
                    if (tracker.recordProbeSuccess(health)) {
                        val selected = synchronized(lock) {
                            if (generation != opGen || isLocked) return@launch
                            _state.value = _state.value.copy(
                                restartPhase = FleetHostRestartPhase.BackOnline(
                                    hostLabel = hostLabel,
                                    version = health.version,
                                ),
                            )
                            _state.value.selectedHostId
                        }
                        refreshHosts(profile = profile, preferredHostId = selected)
                        if (profile.kind == ServerKind.HUB && hostId != null) {
                            refreshDrainState(profile = profile, hostId = hostId)
                        }
                        return@launch
                    }
                } catch (_: CancellationException) {
                    return@launch
                } catch (_: Throwable) {
                    tracker.recordProbeFailure()
                }
                if (attempt + 1 < attempts && pollInterval > 0L) {
                    delay(pollInterval)
                }
            }

            synchronized(lock) {
                if (generation == opGen && !isLocked) {
                    _state.value = _state.value.copy(
                        restartPhase = FleetHostRestartPhase.TimedOut(hostLabel = hostLabel),
                    )
                }
            }
        }
        synchronized(lock) {
            if (generation == opGen && !isLocked && job.isActive) {
                restartPollJob = job
            } else if (!job.isCompleted) {
                job.cancel()
            }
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
        hostScopeGeneration += 1L
        installJobs.values.forEach { it.cancel() }
        installJobs.clear()
        restartPollJob?.cancel()
        restartPollJob = null
        _state.value = NativeFleetAdminUiState(isLocked = isLocked)
    }

    private data class Quad<A, B, C, D>(val a: A, val b: B, val c: C, val d: D)

    companion object {
        const val STANDALONE_HOST_KEY: String = "__standalone__"

        fun hostCacheKey(hostId: String?): String {
            val trimmed = hostId?.trim().orEmpty()
            return trimmed.ifEmpty { STANDALONE_HOST_KEY }
        }

        fun requiresHostSelection(profile: ServerProfile?, hostId: String?): Boolean {
            if (profile == null || profile.kind != ServerKind.HUB) return false
            return hostId?.trim().isNullOrEmpty()
        }
    }
}
