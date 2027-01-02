package com.shifamily.pocketagent.core

/**
 * Shared formatter and normalizer for PocketAgent Android build metadata (PA-464).
 *
 * Mirrors Swift `AppMetadata` (`apps/ios/Sources/PocketAgentCore/AppMetadata.swift`):
 * keeps `versionName` / `versionCode` strictly SemVer/integer-compliant while formatting
 * the 7-character git SHA and UTC build timestamp for Server Switcher and Diagnostics UI.
 */
object AppBuildVersionFormatter {
    const val DEFAULT_SHORT_VERSION: String = "0.1.0"
    const val FALLBACK_GIT_SHA: String = "dev"

    private val hexShaRegex = Regex("^[0-9a-fA-F]{7,40}$")
    private val versionTokenRegex = Regex("^[0-9A-Za-z._+-]{1,32}$")
    private val safeShaRegex = Regex("^[0-9A-Za-z._-]{1,16}$")
    private val buildTimeRegex = Regex("^[0-9A-Za-z :\\-]{1,32}$")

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

    fun formatDisplayVersion(
        shortVersion: String?,
        gitSha: String?,
        buildTime: String?,
    ): String {
        val ver = normalizeShortVersion(shortVersion)
        val sha = normalizeGitSha(gitSha)
        val time = normalizeBuildTime(buildTime)
        return if (time != null) "$ver ($sha · $time)" else "$ver ($sha)"
    }

    private fun containsPlaceholder(value: String): Boolean =
        value.contains("\$(") || value.contains("\${")
}
