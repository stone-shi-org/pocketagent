package com.shifamily.pocketagent.core

import java.time.Instant
import java.time.LocalDateTime
import java.time.ZoneId
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.util.Locale
import kotlin.math.abs

/**
 * Shared formatter and normalizer for PocketAgent Android build metadata (PA-464).
 *
 * Mirrors Swift `AppMetadata` (`apps/ios/Sources/PocketAgentCore/AppMetadata.swift`):
 * keeps `versionName` / `versionCode` strictly SemVer/integer-compliant while formatting
 * the 7-character git SHA and build timestamp in the device's local timezone at runtime
 * for Server Switcher and Diagnostics UI.
 */
object AppBuildVersionFormatter {
    const val DEFAULT_SHORT_VERSION: String = "0.1.0"
    const val FALLBACK_GIT_SHA: String = "dev"

    private val hexShaRegex = Regex("^[0-9a-fA-F]{7,40}$")
    private val versionTokenRegex = Regex("^[0-9A-Za-z._+-]{1,32}$")
    private val safeShaRegex = Regex("^[0-9A-Za-z._-]{1,16}$")
    private val buildTimeRegex = Regex("^[0-9A-Za-z :+\\-]{1,32}$")

    private val utcBuildTimeParser: DateTimeFormatter =
        DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm 'UTC'", Locale.US)

    private val localDateTimeFormatter: DateTimeFormatter =
        DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm", Locale.US)

    private val shortZoneFormatter: DateTimeFormatter =
        DateTimeFormatter.ofPattern("z", Locale.US)

    fun normalizeShortVersion(raw: String?): String {
        val trimmed = raw?.trim().orEmpty()
        if (trimmed.isEmpty() || containsPlaceholder(trimmed) || !versionTokenRegex.matches(trimmed)) {
            return DEFAULT_SHORT_VERSION
        }
        return trimmed
    }

    fun normalizeGitSha(raw: String?): String {
        val trimmed = raw?.trim().orEmpty()
        if (trimmed.isEmpty() || containsPlaceholder(trimmed)) {
            return FALLBACK_GIT_SHA
        }
        if (hexShaRegex.matches(trimmed)) {
            return trimmed.take(7).lowercase()
        }
        return if (safeShaRegex.matches(trimmed)) trimmed else FALLBACK_GIT_SHA
    }

    fun normalizeBuildTime(raw: String?): String? {
        val trimmed = raw?.trim().orEmpty()
        if (trimmed.isEmpty() || containsPlaceholder(trimmed)) return null
        if (!buildTimeRegex.matches(trimmed)) return null
        if (DiagnosticsSanitizer.containsSensitivePattern(trimmed)) return null
        return trimmed
    }

    /**
     * Parses a canonical build-time UTC timestamp (`YYYY-MM-DD HH:mm UTC` or ISO-8601)
     * into an [Instant], or returns `null` if it is not a recognized UTC timestamp.
     */
    fun parseUtcBuildTimestamp(raw: String?): Instant? {
        val trimmed = raw?.trim().orEmpty()
        if (trimmed.isEmpty()) return null
        if (trimmed.endsWith(" UTC")) {
            try {
                return LocalDateTime.parse(trimmed, utcBuildTimeParser).toInstant(ZoneOffset.UTC)
            } catch (_: Exception) {
                // Fall through to ISO-8601 parse.
            }
        }
        return try {
            Instant.parse(trimmed)
        } catch (_: Exception) {
            null
        }
    }

    /**
     * Formats an embedded UTC build timestamp into [zoneId] (defaults to the device's
     * current local timezone) as `YYYY-MM-DD HH:mm <TZ>` (e.g. `2027-01-01 07:44 PST`).
     * Falls back to returning the sanitized raw string if unparseable as a UTC instant.
     */
    fun formatBuildTime(
        raw: String?,
        zoneId: ZoneId = ZoneId.systemDefault(),
    ): String? {
        val normalized = normalizeBuildTime(raw) ?: return null
        val instant = parseUtcBuildTimestamp(normalized) ?: return normalized
        val zoned = instant.atZone(zoneId)
        val datePart = localDateTimeFormatter.format(zoned)
        val tzPart = formatZoneSuffix(zoneId, instant)
        return "$datePart $tzPart"
    }

    fun formatDisplayVersion(
        shortVersion: String?,
        gitSha: String?,
        buildTime: String?,
        zoneId: ZoneId = ZoneId.systemDefault(),
    ): String {
        val ver = normalizeShortVersion(shortVersion)
        val sha = normalizeGitSha(gitSha)
        val time = formatBuildTime(buildTime, zoneId)
        return if (time != null) "$ver ($sha · $time)" else "$ver ($sha)"
    }

    private fun formatZoneSuffix(zoneId: ZoneId, instant: Instant): String {
        if (zoneId == ZoneOffset.UTC || zoneId.id == "UTC" || zoneId.id == "Etc/UTC") {
            return "UTC"
        }
        val candidate = try {
            shortZoneFormatter.withZone(zoneId).format(instant)
        } catch (_: Exception) {
            ""
        }
        if (DiagnosticsSanitizer.isValidTimeZoneSuffix(candidate)) {
            return candidate
        }
        val totalSeconds = zoneId.rules.getOffset(instant).totalSeconds
        if (totalSeconds == 0) return "UTC"
        val sign = if (totalSeconds >= 0) "+" else "-"
        val absMinutes = abs(totalSeconds) / 60
        val hours = absMinutes / 60
        val minutes = absMinutes % 60
        return if (minutes == 0) {
            "GMT$sign$hours"
        } else {
            String.format(Locale.US, "GMT%s%d:%02d", sign, hours, minutes)
        }
    }

    private fun containsPlaceholder(value: String): Boolean =
        value.contains("\$(") || value.contains("\${")
}
