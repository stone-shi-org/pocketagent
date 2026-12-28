package com.shifamily.pocketagent.core

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.longOrNull
import java.io.IOException
import java.time.Instant
import java.time.LocalDate
import java.time.LocalTime
import java.time.MonthDay
import java.time.OffsetDateTime
import java.time.ZoneId
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter
import java.time.format.DateTimeFormatterBuilder
import java.util.Locale
import kotlin.math.ceil
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

// ---- Native 120 Hz Usage & Quota Models (PA-406, mirroring iOS PA-393, Strictly In-Memory) ----

/**
 * Closed set of recognized rate-limit quota providers rendered in Compose rings.
 * Unknown providers reported by newer or custom servers are cleanly ignored
 * during decoding without failing valid sibling entries.
 */
enum class NativeUsageProviderKind(
    val wireValue: String,
    val abbreviation: String,
    val defaultDisplayName: String,
) {
    CLAUDE("claude", "CC", "Claude"),
    CODEX("codex", "CX", "Codex"),
    AGY("agy", "AG", "Antigravity CLI"),
    GEMINI("gemini", "GM", "Gemini");

    companion object {
        fun fromRawAgentId(rawAgentId: String?): NativeUsageProviderKind? {
            val normalized = rawAgentId?.trim()?.lowercase(Locale.US) ?: return null
            return when (normalized) {
                "claude", "claude-code" -> CLAUDE
                "codex" -> CODEX
                "agy", "antigravity" -> AGY
                "gemini", "gemini-cli" -> GEMINI
                else -> null
            }
        }
    }
}

enum class NativeUsageSeverity(val wireValue: String) {
    OK("ok"),
    WARN("warn"),
    DANGER("danger");

    companion object {
        const val WARN_THRESHOLD: Double = 80.0
        const val DANGER_THRESHOLD: Double = 95.0

        fun classify(percentUsed: Double): NativeUsageSeverity {
            if (!percentUsed.isFinite()) return OK
            if (percentUsed >= DANGER_THRESHOLD) return DANGER
            if (percentUsed >= WARN_THRESHOLD) return WARN
            return OK
        }
    }
}

sealed class NativeUsageError(val userMessage: String) : IOException(userMessage) {
    data object AppLocked : NativeUsageError("Unlock PocketAgent to view usage and quotas.")
    data object NotConfigured : NativeUsageError("No PocketAgent server is configured.")
    data object Unauthorized : NativeUsageError("Sign in required to view usage and quotas.")
    data object CrossOriginRedirectRefused :
        NativeUsageError("Refused an unexpected cross-origin redirect from the server.")

    data class ServerError(val statusCode: Int, val detail: String = "") :
        NativeUsageError(detail.ifBlank { "Server returned HTTP $statusCode." })

    data class NetworkError(val detail: String = "") :
        NativeUsageError(detail.ifBlank { "Could not reach your PocketAgent server." })

    data class DecodingError(val detail: String = "") :
        NativeUsageError(detail.ifBlank { "Unexpected usage response format." })
}

/** Optional spend/token breakdown reported by a provider or window when available. */
data class NativeUsageSpendBreakdown(
    val spendUsd: Double? = null,
    val budgetUsd: Double? = null,
    val totalTokens: Long? = null,
    val inputTokens: Long? = null,
    val outputTokens: Long? = null,
) {
    val hasAnyMetric: Boolean
        get() = spendUsd != null || budgetUsd != null || totalTokens != null || inputTokens != null || outputTokens != null
}

/** One quota window matching `UsageWindowInfo` in `packages/protocol/src/http.ts`. */
data class NativeUsageWindow(
    val label: String,
    val percentUsed: Double,
    val resetsAtLabel: String? = null,
    val timezone: String? = null,
    val resetsAtEpochSec: Double? = null,
    val spend: NativeUsageSpendBreakdown? = null,
    val id: String = "$label:${clampPercent(percentUsed).roundToInt()}",
) {
    val clampedPercentUsed: Double = clampPercent(percentUsed)

    val severity: NativeUsageSeverity
        get() = NativeUsageSeverity.classify(clampedPercentUsed)

    val percentRemaining: Double
        get() = max(0.0, 100.0 - clampedPercentUsed)

    val roundedPercentUsed: Int
        get() = clampedPercentUsed.roundToInt()

    companion object {
        fun clampPercent(value: Double): Double {
            if (!value.isFinite()) return 0.0
            return min(100.0, max(0.0, value))
        }
    }
}

/**
 * Geometry descriptor for one concentric circular arc inside a 44×44 usage gauge,
 * matching `gaugeRings()` in `apps/web/src/components/UsageBar.tsx` 1:1.
 */
data class NativeUsageRingSpec(
    val index: Int,
    val window: NativeUsageWindow,
    /** Radius in 44×44 gauge coordinate space (`19.0`, `13.5`, or 4-ring `20.2...10.0`). */
    val radius44: Double,
    /** Stroke width in 44×44 gauge coordinate space (`3.5`, `3.0`, or `1.8`). */
    val strokeWidth44: Double,
) {
    val id: String = "$index:${window.id}"

    val fractionUsed: Float
        get() = min(1.0, max(0.0, window.clampedPercentUsed / 100.0)).toFloat()

    val severity: NativeUsageSeverity
        get() = window.severity
}

/** One provider's rate-limit usage snapshot (standalone or scoped to a Hub host). */
data class NativeUsageProviderSnapshot(
    val provider: NativeUsageProviderKind,
    val agentId: String = provider.wireValue,
    val displayName: String = provider.defaultDisplayName,
    val available: Boolean,
    val percentUsed: Double? = null,
    val windowLabel: String? = null,
    val resetsAtLabel: String? = null,
    val timezone: String? = null,
    val windows: List<NativeUsageWindow> = emptyList(),
    val updatedAt: String? = null,
    val error: String? = null,
    val hostId: String? = null,
    val hostLabel: String? = null,
    val spend: NativeUsageSpendBreakdown? = null,
) {
    val id: String = "${hostId ?: "local"}:$agentId"
    val resolvedDisplayName: String = displayName.trim().ifEmpty { provider.defaultDisplayName }
    val clampedPercentUsed: Double? = percentUsed?.let { NativeUsageWindow.clampPercent(it) }
    val abbreviation: String get() = provider.abbreviation

    /**
     * Effective non-empty window list (synthesizing one window from top-level fields
     * when `windows` is omitted, matching `windowsOf()` in `UsageBar.tsx`).
     */
    val effectiveWindows: List<NativeUsageWindow>
        get() {
            if (windows.isNotEmpty()) return windows
            val pct = clampedPercentUsed ?: return emptyList()
            return listOf(
                NativeUsageWindow(
                    label = windowLabel.orEmpty(),
                    percentUsed = pct,
                    resetsAtLabel = resetsAtLabel,
                    timezone = timezone,
                    spend = spend,
                ),
            )
        }

    val isRenderable: Boolean
        get() = available && effectiveWindows.isNotEmpty()

    /** Concentric circular rings matching `UsageBar.tsx`'s `gaugeRings()` logic. */
    val ringSpecs: List<NativeUsageRingSpec>
        get() = NativeUsageGaugeLayout.gaugeRings(provider = provider, windows = effectiveWindows)

    val worstPercentUsed: Double
        get() = ringSpecs.maxOfOrNull { it.window.clampedPercentUsed } ?: clampedPercentUsed ?: 0.0

    val worstSeverity: NativeUsageSeverity
        get() = NativeUsageSeverity.classify(worstPercentUsed)

    val isDenseFourRing: Boolean
        get() = ringSpecs.size > 2
}

data class NativeUsageDecodeResult(
    val providers: List<NativeUsageProviderSnapshot>,
    val ignoredProviderCount: Int = 0,
    val malformedEntryCount: Int = 0,
)

data class NativeUsageSnapshot(
    val providers: List<NativeUsageProviderSnapshot> = emptyList(),
    val ignoredProviderCount: Int = 0,
    val partialWarnings: List<String> = emptyList(),
    val fetchedAtMs: Long = System.currentTimeMillis(),
) {
    val renderableProviders: List<NativeUsageProviderSnapshot>
        get() = providers.filter { it.isRenderable }
}

// ---- Gauge Geometry & Reset Countdown Helpers (Matching Web `UsageBar.tsx`) ----

object NativeUsageGaugeLayout {
    const val OUTER_RADIUS_44: Double = 19.0
    const val INNER_RADIUS_44: Double = 13.5
    const val OUTER_STROKE_44: Double = 3.5
    const val INNER_STROKE_44: Double = 3.0
    val FOUR_RING_RADII_44: List<Double> = listOf(20.2, 16.8, 13.4, 10.0)
    const val FOUR_RING_STROKE_44: Double = 1.8

    private val FIVE_HOUR_REGEX = Regex("""\b5[\s-]?h(?:our)?s?\b""", RegexOption.IGNORE_CASE)
    private val WEEKLY_REGEX = Regex("""\b(?:week(?:ly)?|7[\s-]?d(?:ays?)?)\b""", RegexOption.IGNORE_CASE)
    private val AMPM_SPACE_REGEX = Regex("""(\d)(am|pm)\b""", RegexOption.IGNORE_CASE)

    private val MONTH_DAY_TIME_FORMATS: List<DateTimeFormatter> = listOf(
        "MMM d, h:mm a",
        "MMM d, h a",
        "MMMM d, h:mm a",
        "MMMM d, h a",
    ).map { pattern ->
        DateTimeFormatterBuilder()
            .parseCaseInsensitive()
            .appendPattern(pattern)
            .toFormatter(Locale.US)
    }

    private val TIME_ONLY_FORMATS: List<DateTimeFormatter> = listOf(
        "h:mm a",
        "h a",
    ).map { pattern ->
        DateTimeFormatterBuilder()
            .parseCaseInsensitive()
            .appendPattern(pattern)
            .toFormatter(Locale.US)
    }

    fun isFiveHourLabel(label: String): Boolean = FIVE_HOUR_REGEX.containsMatchIn(label)

    fun isWeeklyLabel(label: String): Boolean = WEEKLY_REGEX.containsMatchIn(label)

    fun collapsedWindows(
        provider: NativeUsageProviderKind,
        windows: List<NativeUsageWindow>,
    ): List<NativeUsageWindow> {
        val fiveHour = windows.filter { isFiveHourLabel(it.label) }
        if (provider != NativeUsageProviderKind.AGY) {
            return fiveHour.ifEmpty { windows }
        }
        val gemini5h = fiveHour.filter { it.label.contains("gemini", ignoreCase = true) }
        if (gemini5h.isNotEmpty()) return gemini5h
        return fiveHour.ifEmpty { windows }
    }

    fun ringWindows(
        provider: NativeUsageProviderKind,
        windows: List<NativeUsageWindow>,
    ): Pair<NativeUsageWindow?, NativeUsageWindow?> {
        val outer = collapsedWindows(provider, windows).firstOrNull() ?: return null to null
        val rest = windows.filterNot { it == outer }
        val weekly = rest.filter { isWeeklyLabel(it.label) }
        val strippedGroup = FIVE_HOUR_REGEX.replace(outer.label, "").trim().lowercase(Locale.US)
        val sameGroup = if (strippedGroup.isEmpty()) {
            null
        } else {
            weekly.firstOrNull { it.label.lowercase(Locale.US).contains(strippedGroup) }
        }
        return outer to (sameGroup ?: weekly.firstOrNull() ?: rest.firstOrNull())
    }

    fun gaugeRings(
        provider: NativeUsageProviderKind,
        windows: List<NativeUsageWindow>,
    ): List<NativeUsageRingSpec> {
        val hasLegacy5hOrWeekly = windows.any { isFiveHourLabel(it.label) || isWeeklyLabel(it.label) }
        if (provider == NativeUsageProviderKind.AGY && !hasLegacy5hOrWeekly && windows.size > 2) {
            return windows.take(FOUR_RING_RADII_44.size).mapIndexed { idx, window ->
                NativeUsageRingSpec(
                    index = idx,
                    window = window,
                    radius44 = FOUR_RING_RADII_44[idx],
                    strokeWidth44 = FOUR_RING_STROKE_44,
                )
            }
        }
        val (outer, inner) = ringWindows(provider, windows)
        val specs = mutableListOf<NativeUsageRingSpec>()
        if (outer != null) {
            specs.add(
                NativeUsageRingSpec(
                    index = 0,
                    window = outer,
                    radius44 = OUTER_RADIUS_44,
                    strokeWidth44 = OUTER_STROKE_44,
                ),
            )
        }
        if (inner != null) {
            specs.add(
                NativeUsageRingSpec(
                    index = 1,
                    window = inner,
                    radius44 = INNER_RADIUS_44,
                    strokeWidth44 = INNER_STROKE_44,
                ),
            )
        }
        return specs
    }

    /**
     * Best-effort relative reset countdown (e.g. `"in 2h 14m"` or `"in 4d 3h"`).
     * Returns `null` cleanly when the label cannot be parsed unambiguously so the
     * UI falls back to displaying the verbatim `resetsAtLabel`.
     */
    fun formatResetCountdown(
        window: NativeUsageWindow,
        nowMs: Long = System.currentTimeMillis(),
        defaultZone: ZoneId = ZoneId.systemDefault(),
    ): String? {
        val nowInstant = Instant.ofEpochMilli(nowMs)
        val targetInstant: Instant? = when {
            window.resetsAtEpochSec != null && window.resetsAtEpochSec.isFinite() ->
                Instant.ofEpochMilli((window.resetsAtEpochSec * 1000.0).toLong())
            !window.resetsAtLabel.isNullOrBlank() ->
                parseResetLabelInstant(window.resetsAtLabel, window.timezone, nowInstant, defaultZone)
            else -> null
        }
        if (targetInstant == null) return null
        val deltaSec = (targetInstant.toEpochMilli() - nowMs) / 1000.0
        if (deltaSec <= 0.0) return "resetting soon"
        val totalMinutes = ceil(deltaSec / 60.0).toInt()
        if (totalMinutes < 60) {
            return "in ${max(1, totalMinutes)}m"
        }
        val hours = totalMinutes / 60
        val remMin = totalMinutes % 60
        if (hours < 24) {
            return if (remMin > 0) "in ${hours}h ${remMin}m" else "in ${hours}h"
        }
        val days = hours / 24
        val remHours = hours % 24
        return if (remHours > 0) "in ${days}d ${remHours}h" else "in ${days}d"
    }

    internal fun parseResetLabelInstant(
        rawLabel: String,
        timezoneIdentifier: String?,
        now: Instant,
        defaultZone: ZoneId = ZoneId.systemDefault(),
    ): Instant? {
        val trimmed = rawLabel.trim()
        if (trimmed.isEmpty()) return null

        // Try ISO-8601 first.
        runCatching { return OffsetDateTime.parse(trimmed).toInstant() }
        runCatching { return Instant.parse(trimmed) }
        runCatching { return ZonedDateTime.parse(trimmed).toInstant() }

        val zone = timezoneIdentifier?.trim()?.takeIf { it.isNotEmpty() }?.let {
            runCatching { ZoneId.of(it) }.getOrNull()
        } ?: defaultZone

        val normalized = AMPM_SPACE_REGEX.replace(trimmed) { match ->
            "${match.groupValues[1]} ${match.groupValues[2]}"
        }.uppercase(Locale.US)

        val zonedNow = now.atZone(zone)

        for (fmt in MONTH_DAY_TIME_FORMATS) {
            val parsed = runCatching { fmt.parse(normalized) }.getOrNull() ?: continue
            val md = runCatching { MonthDay.from(parsed) }.getOrNull() ?: continue
            val lt = runCatching { LocalTime.from(parsed) }.getOrNull() ?: continue
            val candidateDate = runCatching { LocalDate.of(zonedNow.year, md.month, md.dayOfMonth) }.getOrNull()
                ?: continue
            var candidate = ZonedDateTime.of(candidateDate, lt, zone).toInstant()
            // Handle year rollover (e.g. Dec 30 -> Jan 3).
            if (candidate.epochSecond - now.epochSecond < -30L * 86_400L) {
                val nextDate = runCatching { LocalDate.of(zonedNow.year + 1, md.month, md.dayOfMonth) }.getOrNull()
                    ?: continue
                candidate = ZonedDateTime.of(nextDate, lt, zone).toInstant()
            }
            return candidate
        }

        for (fmt in TIME_ONLY_FORMATS) {
            val lt = runCatching { LocalTime.parse(normalized, fmt) }.getOrNull() ?: continue
            var candidate = ZonedDateTime.of(zonedNow.toLocalDate(), lt, zone).toInstant()
            if (candidate.epochSecond - now.epochSecond < -60L) {
                candidate = ZonedDateTime.of(zonedNow.toLocalDate().plusDays(1), lt, zone).toInstant()
            }
            return candidate
        }

        return null
    }
}

// ---- Defensive Forward-Compatible JSON Decoding ----

object NativeUsageParser {
    private val json = Json { ignoreUnknownKeys = true; isLenient = true }

    /**
     * Decodes `GET [/h/<hostId>]/api/usage` (`{ "usage": [...] }`).
     *
     * Guarantees:
     * - Unknown providers (any `agent` not in [NativeUsageProviderKind]) are cleanly
     *   ignored without throwing or breaking valid sibling providers.
     * - Extra unknown keys on providers or windows are cleanly ignored.
     * - Individual malformed array elements are skipped rather than failing the whole payload.
     */
    @Throws(NativeUsageError::class)
    fun decodeUsageResponse(
        rawJson: String,
        hostId: String? = null,
        hostLabel: String? = null,
    ): NativeUsageDecodeResult {
        val root = try {
            json.parseToJsonElement(rawJson) as? JsonObject
        } catch (_: Exception) {
            null
        } ?: throw NativeUsageError.DecodingError("Invalid usage JSON envelope.")

        val usageArray = root["usage"] as? JsonArray
            ?: throw NativeUsageError.DecodingError("Invalid usage JSON envelope: missing usage array.")

        val providers = mutableListOf<NativeUsageProviderSnapshot>()
        var ignoredCount = 0
        var malformedCount = 0

        for (element in usageArray) {
            val obj = element as? JsonObject
            if (obj == null) {
                malformedCount += 1
                continue
            }
            val rawAgent = obj.stringOrNull("agent")
            val available = obj.booleanFieldOrNull("available")
            if (rawAgent == null || available == null) {
                malformedCount += 1
                continue
            }
            val providerKind = NativeUsageProviderKind.fromRawAgentId(rawAgent)
            if (providerKind == null) {
                ignoredCount += 1
                continue
            }

            val windowsArray = obj["windows"] as? JsonArray
            val windows = windowsArray.orEmpty().mapNotNull { wElem ->
                parseWindow(wElem)
            }

            val providerSpend = NativeUsageSpendBreakdown(
                spendUsd = obj.finiteDoubleOrNull("spendUsd")
                    ?: obj.finiteDoubleOrNull("costUsd")
                    ?: obj.finiteDoubleOrNull("totalCostUsd"),
                budgetUsd = obj.finiteDoubleOrNull("budgetUsd"),
                totalTokens = obj.longFieldOrNull("totalTokens") ?: obj.longFieldOrNull("tokensUsed"),
                inputTokens = obj.longFieldOrNull("inputTokens"),
                outputTokens = obj.longFieldOrNull("outputTokens"),
            ).takeIf { it.hasAnyMetric }

            val displayName = obj.stringOrNull("agentDisplayName")?.trim().orEmpty()
                .ifEmpty { providerKind.defaultDisplayName }

            providers.add(
                NativeUsageProviderSnapshot(
                    provider = providerKind,
                    agentId = rawAgent,
                    displayName = displayName,
                    available = available,
                    percentUsed = obj.finiteDoubleOrNull("percentUsed"),
                    windowLabel = obj.stringOrNull("windowLabel"),
                    resetsAtLabel = obj.stringOrNull("resetsAtLabel"),
                    timezone = obj.stringOrNull("timezone"),
                    windows = windows,
                    updatedAt = obj.stringOrNull("updatedAt"),
                    error = obj.stringOrNull("error"),
                    hostId = hostId,
                    hostLabel = hostLabel,
                    spend = providerSpend,
                ),
            )
        }

        return NativeUsageDecodeResult(
            providers = providers,
            ignoredProviderCount = ignoredCount,
            malformedEntryCount = malformedCount,
        )
    }

    private fun parseWindow(element: JsonElement): NativeUsageWindow? {
        val obj = element as? JsonObject ?: return null
        val percent = obj.finiteDoubleOrNull("percentUsed") ?: return null
        val spend = NativeUsageSpendBreakdown(
            spendUsd = obj.finiteDoubleOrNull("spendUsd") ?: obj.finiteDoubleOrNull("costUsd"),
            budgetUsd = obj.finiteDoubleOrNull("budgetUsd"),
            totalTokens = obj.longFieldOrNull("totalTokens") ?: obj.longFieldOrNull("tokensUsed"),
            inputTokens = obj.longFieldOrNull("inputTokens"),
            outputTokens = obj.longFieldOrNull("outputTokens"),
        ).takeIf { it.hasAnyMetric }

        return NativeUsageWindow(
            label = obj.stringOrNull("label").orEmpty(),
            percentUsed = percent,
            resetsAtLabel = obj.stringOrNull("resetsAtLabel"),
            timezone = obj.stringOrNull("timezone"),
            resetsAtEpochSec = obj.finiteDoubleOrNull("resetsAtEpochSec") ?: obj.finiteDoubleOrNull("resetsAt"),
            spend = spend,
        )
    }

    /**
     * Aggregates multiple hosts' usage lists while preserving canonical provider ordering
     * (`claude`, `codex`, `agy`, `gemini`) and host attribution.
     */
    fun sortProviders(providers: List<NativeUsageProviderSnapshot>): List<NativeUsageProviderSnapshot> =
        providers.sortedWith(
            compareBy<NativeUsageProviderSnapshot> { it.hostLabel.orEmpty() }
                .thenBy { it.provider.ordinal }
                .thenBy { it.resolvedDisplayName },
        )

    private fun JsonObject.stringOrNull(key: String): String? {
        val p = this[key] as? JsonPrimitive ?: return null
        if (!p.isString) return null
        return p.contentOrNull
    }

    private fun JsonObject.booleanFieldOrNull(key: String): Boolean? =
        (this[key] as? JsonPrimitive)?.booleanOrNull

    private fun JsonObject.finiteDoubleOrNull(key: String): Double? =
        (this[key] as? JsonPrimitive)?.takeIf { !it.isString }?.doubleOrNull?.takeIf { it.isFinite() }

    private fun JsonObject.longFieldOrNull(key: String): Long? =
        (this[key] as? JsonPrimitive)?.takeIf { !it.isString }?.longOrNull
}

@Serializable
private data class UsageHubHostsDto(
    val hosts: List<EntryDto> = emptyList(),
) {
    @Serializable
    data class StatusDto(val online: Boolean = false)

    @Serializable
    data class EntryDto(
        val id: String,
        val label: String,
        val enabled: Boolean? = null,
        val status: StatusDto? = null,
    )
}

// ---- Request Builder & Authenticated Client ----

object NativeUsageRequestBuilder {
    fun usageRequest(
        baseUrlString: String,
        hostId: String?,
        cookieHeader: String,
    ): HttpRequest? {
        val normalized = try {
            ServerURLNormalizer.normalize(baseUrlString)
        } catch (_: Exception) {
            return null
        }
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        return HttpRequest(
            url = "$normalized$prefix/api/usage",
            method = "GET",
            headers = mapOf(
                "Accept" to "application/json",
                "Cookie" to cookieHeader,
            ),
        )
    }
}

interface NativeUsageService {
    suspend fun fetchUsageSnapshot(
        profile: ServerProfile,
        knownHosts: List<FleetHostItem> = emptyList(),
    ): NativeUsageSnapshot
}

/**
 * Cookie-authenticated `GET [/h/<hostId>]/api/usage` client with Hub multi-host
 * aggregation (`PA-406`, mirroring iOS PA-393).
 */
class NativeUsageClient(
    private val transport: HeadlessHttpTransport,
    private val cookieHeaderProvider: (Origin) -> String?,
    private val clockMs: () -> Long = { System.currentTimeMillis() },
) : NativeUsageService {

    private val json = Json { ignoreUnknownKeys = true; isLenient = true }

    override suspend fun fetchUsageSnapshot(
        profile: ServerProfile,
        knownHosts: List<FleetHostItem>,
    ): NativeUsageSnapshot {
        val normalized = try {
            ServerURLNormalizer.normalize(profile.urlString)
        } catch (_: Exception) {
            throw NativeUsageError.NotConfigured
        }
        val originGuard = OriginGuard.fromUrlString(normalized) ?: throw NativeUsageError.NotConfigured
        val cookieHeader = cookieHeaderProvider(originGuard.allowedOrigin)?.trim()
        if (cookieHeader.isNullOrEmpty()) {
            throw NativeUsageError.Unauthorized
        }

        val targets: List<Pair<String?, String?>> = if (profile.kind == ServerKind.HUB) {
            var onlineHosts = knownHosts.filter { it.enabled && it.online }
            if (onlineHosts.isEmpty()) {
                val hostsReq = NativeFleetRequestBuilder.hubHostsRequest(normalized, cookieHeader)
                if (hostsReq != null) {
                    val resp = perform(hostsReq, originGuard)
                    val dto = runCatching {
                        json.decodeFromString<UsageHubHostsDto>(resp.body.toString(Charsets.UTF_8))
                    }.getOrNull()
                    if (dto != null) {
                        onlineHosts = dto.hosts
                            .filter { (it.enabled ?: true) && (it.status?.online ?: false) }
                            .map { FleetHostItem(id = it.id, label = it.label, online = true) }
                    }
                }
            }
            val bounded = onlineHosts.take(MAX_CONCURRENT_HUB_HOSTS).map { it.id to it.label }
            if (bounded.isEmpty()) {
                return NativeUsageSnapshot(fetchedAtMs = clockMs())
            }
            bounded
        } else {
            listOf(null to null)
        }

        val results = coroutineScope {
            targets.map { (hostId, hostLabel) ->
                async {
                    val req = NativeUsageRequestBuilder.usageRequest(normalized, hostId, cookieHeader)
                        ?: return@async HostUsageOutcome(emptyList(), 0, null)
                    try {
                        val resp = perform(req, originGuard)
                        val decoded = NativeUsageParser.decodeUsageResponse(
                            rawJson = resp.body.toString(Charsets.UTF_8),
                            hostId = hostId,
                            hostLabel = hostLabel,
                        )
                        HostUsageOutcome(decoded.providers, decoded.ignoredProviderCount, null)
                    } catch (ce: CancellationException) {
                        throw ce
                    } catch (err: NativeUsageError) {
                        if (err == NativeUsageError.Unauthorized || err == NativeUsageError.CrossOriginRedirectRefused) {
                            throw err
                        }
                        HostUsageOutcome(emptyList(), 0, "${hostLabel ?: "Host"}: usage unavailable.")
                    } catch (_: Exception) {
                        HostUsageOutcome(emptyList(), 0, "${hostLabel ?: "Host"}: usage unavailable.")
                    }
                }
            }.awaitAll()
        }

        val allProviders = mutableListOf<NativeUsageProviderSnapshot>()
        var totalIgnored = 0
        val warnings = mutableListOf<String>()
        for (res in results) {
            allProviders.addAll(res.providers)
            totalIgnored += res.ignored
            res.warning?.let { warnings.add(it) }
        }

        return NativeUsageSnapshot(
            providers = NativeUsageParser.sortProviders(allProviders),
            ignoredProviderCount = totalIgnored,
            partialWarnings = warnings,
            fetchedAtMs = clockMs(),
        )
    }

    private suspend fun perform(request: HttpRequest, originGuard: OriginGuard): HttpResponse {
        val resp = try {
            transport.execute(request, originGuard)
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: HeadlessClientError) {
            throw when (err) {
                HeadlessClientError.CrossOriginRedirectRefused -> NativeUsageError.CrossOriginRedirectRefused
                HeadlessClientError.SignedOut -> NativeUsageError.Unauthorized
                else -> NativeUsageError.NetworkError(err.userMessage)
            }
        } catch (_: SameOriginRedirectException) {
            throw NativeUsageError.CrossOriginRedirectRefused
        } catch (err: Exception) {
            throw NativeUsageError.NetworkError(err.message.orEmpty())
        }

        if (resp.statusCode == 401) {
            throw NativeUsageError.Unauthorized
        }
        if (resp.statusCode !in 200..299) {
            throw NativeUsageError.ServerError(resp.statusCode, "Server returned HTTP ${resp.statusCode}.")
        }
        return resp
    }

    private data class HostUsageOutcome(
        val providers: List<NativeUsageProviderSnapshot>,
        val ignored: Int,
        val warning: String?,
    )

    companion object {
        const val MAX_CONCURRENT_HUB_HOSTS: Int = 12
    }
}

// ---- Strictly In-Memory Store Driving `NativeUsageView` ----

data class NativeUsageUiState(
    val providers: List<NativeUsageProviderSnapshot> = emptyList(),
    val ignoredProviderCount: Int = 0,
    val isLoading: Boolean = false,
    val hasLoadedOnce: Boolean = false,
    val errorMessage: String? = null,
    val partialWarnings: List<String> = emptyList(),
    val lastRefreshedAtMs: Long? = null,
    val isLocked: Boolean = false,
) {
    val renderableProviders: List<NativeUsageProviderSnapshot>
        get() = if (isLocked || !AppLockPolicy.allowsUsagePresentation(isLocked = isLocked)) {
            emptyList()
        } else {
            providers.filter { it.isRenderable }
        }

    /**
     * Providers scoped to a specific Hub host when [hostId] is set (or all aggregated
     * Hub providers when [hostId] is null/blank or no host-specific match exists).
     */
    fun renderableProvidersForHost(hostId: String?): List<NativeUsageProviderSnapshot> {
        val renderable = renderableProviders
        val trimmed = hostId?.trim().orEmpty()
        if (trimmed.isEmpty()) return renderable
        val matching = renderable.filter { it.hostId == trimmed }
        return matching.ifEmpty { renderable }
    }
}

class NativeUsageStore(
    private val service: NativeUsageService,
    initialLocked: Boolean = false,
) {
    private val lock = Any()
    private val _state = MutableStateFlow(NativeUsageUiState(isLocked = initialLocked))

    val state: StateFlow<NativeUsageUiState> = _state.asStateFlow()
    val currentState: NativeUsageUiState get() = _state.value

    @Volatile
    var onUnauthorized: (() -> Unit)? = null

    private var stateGeneration: Long = 0L
    private var activeRefreshToken: Long = 0L

    // ---- Lifecycle & Privacy Wipes ----

    fun clearAll() = synchronized(lock) {
        clearLocked(_state.value.isLocked)
    }

    fun setLocked(locked: Boolean) = synchronized(lock) {
        if (locked) {
            clearLocked(true)
        } else if (_state.value.isLocked) {
            _state.value = _state.value.copy(isLocked = false)
        }
    }

    fun setAuthenticated(authenticated: Boolean) = synchronized(lock) {
        if (!authenticated) {
            clearLocked(_state.value.isLocked)
        }
    }

    fun handleServerSwitched() = synchronized(lock) {
        clearLocked(_state.value.isLocked)
    }

    fun handleServerDeleted() = synchronized(lock) {
        clearLocked(_state.value.isLocked)
    }

    private fun clearLocked(locked: Boolean) {
        stateGeneration += 1
        activeRefreshToken += 1
        _state.value = NativeUsageUiState(isLocked = locked)
    }

    // ---- Refresh ----

    suspend fun refresh(
        profile: ServerProfile?,
        knownHosts: List<FleetHostItem> = emptyList(),
        silent: Boolean = false,
    ) {
        val (capturedGen, myToken) = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsUsagePresentation(isLocked = cur.isLocked) ||
                !AppLockPolicy.allowsUsageNetworkActivity(isLocked = cur.isLocked)
            ) {
                clearLocked(cur.isLocked)
                return
            }
            if (profile == null) {
                clearLocked(cur.isLocked)
                return
            }
            activeRefreshToken += 1
            val token = activeRefreshToken
            _state.value = cur.copy(
                isLoading = if (!silent || !cur.hasLoadedOnce) true else cur.isLoading,
                errorMessage = null,
            )
            stateGeneration to token
        }

        try {
            val snapshot = service.fetchUsageSnapshot(profile = profile!!, knownHosts = knownHosts)
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != capturedGen || activeRefreshToken != myToken) return
                _state.value = cur.copy(
                    providers = snapshot.providers,
                    ignoredProviderCount = snapshot.ignoredProviderCount,
                    partialWarnings = snapshot.partialWarnings,
                    hasLoadedOnce = true,
                    lastRefreshedAtMs = snapshot.fetchedAtMs,
                    isLoading = false,
                )
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeUsageError) {
            val notifyUnauth = synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != capturedGen || activeRefreshToken != myToken) return
                if (err == NativeUsageError.Unauthorized) {
                    clearLocked(cur.isLocked)
                    true
                } else {
                    _state.value = cur.copy(isLoading = false, errorMessage = err.userMessage)
                    false
                }
            }
            if (notifyUnauth) onUnauthorized?.invoke()
        } catch (err: Exception) {
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != capturedGen || activeRefreshToken != myToken) return
                _state.value = cur.copy(isLoading = false, errorMessage = err.message ?: "Usage unavailable.")
            }
        }
    }
}
