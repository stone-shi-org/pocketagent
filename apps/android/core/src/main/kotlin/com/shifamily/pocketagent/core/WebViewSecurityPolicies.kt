package com.shifamily.pocketagent.core

import java.util.Locale

/**
 * Pure JVM policy for resolving HTML `<input type="file" accept="...">` entries into
 * Android `Intent.setType` + `Intent.EXTRA_MIME_TYPES` values.
 *
 * Ensures unknown extensions (e.g. `.md`, `.tsx`, `.yaml`) never leave the user unable to
 * attach files to prompts or Notes by falling back to wildcard all-files MIME.
 */
data class ResolvedFileChooserMimeSpec(
    val primaryType: String,
    val extraMimeTypes: List<String>,
)

object WebFileChooserMimePolicy {
    private val mimeTypeRegex = Regex("^[a-z0-9!#$&^_.+-]+/[a-z0-9*!#$&^_.+-]+$")

    private val commonExtensionToMime: Map<String, String> = mapOf(
        "pdf" to "application/pdf",
        "png" to "image/png",
        "jpg" to "image/jpeg",
        "jpeg" to "image/jpeg",
        "webp" to "image/webp",
        "gif" to "image/gif",
        "heic" to "image/heic",
        "heif" to "image/heif",
        "svg" to "image/svg+xml",
        "txt" to "text/plain",
        "md" to "text/markdown",
        "markdown" to "text/markdown",
        "csv" to "text/csv",
        "json" to "application/json",
        "xml" to "application/xml",
        "html" to "text/html",
        "htm" to "text/html",
        "zip" to "application/zip",
        "mp3" to "audio/mpeg",
        "m4a" to "audio/mp4",
        "wav" to "audio/wav",
        "ogg" to "audio/ogg",
        "mp4" to "video/mp4",
        "webm" to "video/webm",
        "doc" to "application/msword",
        "docx" to "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xls" to "application/vnd.ms-excel",
        "xlsx" to "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "ppt" to "application/vnd.ms-powerpoint",
        "pptx" to "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    )

    fun resolve(
        rawAcceptTypes: List<String>,
        extensionResolver: (String) -> String? = { null },
    ): ResolvedFileChooserMimeSpec {
        val tokens = rawAcceptTypes
            .flatMap { it.split(',') }
            .map { it.trim().lowercase(Locale.US) }
            .filter { it.isNotEmpty() }

        if (tokens.isEmpty()) {
            return ResolvedFileChooserMimeSpec(primaryType = "*/*", extraMimeTypes = emptyList())
        }

        val resolved = LinkedHashSet<String>()
        for (token in tokens) {
            if (token == "*/*") {
                return ResolvedFileChooserMimeSpec(primaryType = "*/*", extraMimeTypes = emptyList())
            }
            val mime = if (token.startsWith(".")) {
                val ext = token.removePrefix(".")
                if (ext.isEmpty()) {
                    null
                } else {
                    extensionResolver(ext)?.lowercase(Locale.US)?.takeIf { mimeTypeRegex.matches(it) }
                        ?: commonExtensionToMime[ext]
                }
            } else {
                token.takeIf { mimeTypeRegex.matches(it) }
            }
            if (mime == null) {
                // Unknown extension/token (e.g. `.ts`, `.kt`, `.log`): fall back to `*/*` so
                // Android SAF / DocumentsUI never grays out the user's file.
                return ResolvedFileChooserMimeSpec(primaryType = "*/*", extraMimeTypes = emptyList())
            }
            resolved.add(mime)
        }

        return when (resolved.size) {
            0 -> ResolvedFileChooserMimeSpec(primaryType = "*/*", extraMimeTypes = emptyList())
            1 -> ResolvedFileChooserMimeSpec(primaryType = resolved.first(), extraMimeTypes = emptyList())
            else -> ResolvedFileChooserMimeSpec(primaryType = "*/*", extraMimeTypes = resolved.toList())
        }
    }
}

/** Normalized media capture resources requested by Chromium `WebChromeClient.onPermissionRequest`. */
enum class WebMediaResource {
    AUDIO,
    VIDEO,
}

sealed class WebMediaPermissionDecision {
    data object Deny : WebMediaPermissionDecision()
    data class GrantNow(val resources: Set<WebMediaResource>) : WebMediaPermissionDecision()
    data class RequestRuntimePermissions(
        val missingResources: Set<WebMediaResource>,
        val requestedAllowedResources: Set<WebMediaResource>,
    ) : WebMediaPermissionDecision()
}

/**
 * Pure JVM policy gating WebView `onPermissionRequest` behind exact origin matching,
 * App Lock state, and Android runtime permission status (`RECORD_AUDIO` / `CAMERA`).
 */
object WebMediaPermissionPolicy {
    fun evaluateInitial(
        requestedResources: Set<WebMediaResource>,
        isLocked: Boolean,
        isOriginAllowed: Boolean,
        hasRecordAudioPermission: Boolean,
        hasCameraPermission: Boolean,
    ): WebMediaPermissionDecision {
        if (isLocked || !isOriginAllowed || requestedResources.isEmpty()) {
            return WebMediaPermissionDecision.Deny
        }
        val missing = LinkedHashSet<WebMediaResource>()
        if (WebMediaResource.AUDIO in requestedResources && !hasRecordAudioPermission) {
            missing.add(WebMediaResource.AUDIO)
        }
        if (WebMediaResource.VIDEO in requestedResources && !hasCameraPermission) {
            missing.add(WebMediaResource.VIDEO)
        }
        return if (missing.isEmpty()) {
            WebMediaPermissionDecision.GrantNow(requestedResources)
        } else {
            WebMediaPermissionDecision.RequestRuntimePermissions(
                missingResources = missing,
                requestedAllowedResources = requestedResources,
            )
        }
    }

    /**
     * Computes the exact subset of WebView resources to grant AFTER Android's runtime
     * permission prompt finishes (re-checking lock & origin provenance against TOCTOU).
     */
    fun resolveAfterRuntimePrompt(
        requestedResources: Set<WebMediaResource>,
        isLocked: Boolean,
        isOriginAllowed: Boolean,
        hasRecordAudioPermission: Boolean,
        hasCameraPermission: Boolean,
    ): Set<WebMediaResource> {
        if (isLocked || !isOriginAllowed || requestedResources.isEmpty()) {
            return emptySet()
        }
        val granted = LinkedHashSet<WebMediaResource>()
        if (WebMediaResource.AUDIO in requestedResources && hasRecordAudioPermission) {
            granted.add(WebMediaResource.AUDIO)
        }
        if (WebMediaResource.VIDEO in requestedResources && hasCameraPermission) {
            granted.add(WebMediaResource.VIDEO)
        }
        return granted
    }
}

/**
 * Pure JVM planner for expiring cookies strictly for a single PocketAgent [Origin] in
 * Android `CookieManager` without calling `removeAllCookies` and logging out other servers.
 */
data class OriginCookieExpiryPlan(
    val targetUrl: String,
    val setCookieHeaders: List<String>,
)

object OriginCookieExpiryPlanner {
    private val knownSessionCookieNames = listOf(
        "pocketagent_sid",
        "pocketagent_hub_sid",
    )
    private val validCookieNameRegex = Regex("^[A-Za-z0-9!#$%&'*+.^_`|~-]+$")
    private const val EPOCH_EXPIRES = "Thu, 01 Jan 1970 00:00:00 GMT"

    /**
     * Returns `true` when [targetOrigin] is no longer referenced by any profile in
     * [remainingProfiles], so expiring its cookies will not log out another saved server.
     */
    fun shouldExpireOriginCookies(
        targetOrigin: Origin,
        remainingProfiles: List<ServerProfile>,
    ): Boolean = remainingProfiles.none { it.origin == targetOrigin }

    /**
     * Extracts valid cookie names from a `CookieManager.getCookie(origin)` header plus
     * PocketAgent's canonical session cookie names.
     */
    fun extractCookieNames(rawCookieHeader: String?): List<String> {
        val names = LinkedHashSet<String>()
        if (!rawCookieHeader.isNullOrBlank()) {
            for (part in rawCookieHeader.split(';')) {
                val eq = part.indexOf('=')
                if (eq <= 0) continue
                val name = part.substring(0, eq).trim()
                if (name.isNotEmpty() && validCookieNameRegex.matches(name)) {
                    names.add(name)
                }
            }
        }
        names.addAll(knownSessionCookieNames)
        return names.toList()
    }

    /**
     * Builds RFC 6265 expiration `Set-Cookie` headers scoped strictly to [origin] (and an
     * optional non-root [profileUrlString] path).
     */
    fun buildExpiryPlan(
        origin: Origin,
        rawCookieHeader: String?,
        profileUrlString: String? = null,
    ): OriginCookieExpiryPlan {
        val names = extractCookieNames(rawCookieHeader)
        val secureSuffix = if (origin.scheme == "https") "; Secure" else ""
        val extraPath = extractSubPath(profileUrlString)
        val headers = ArrayList<String>(names.size * 2)
        for (name in names) {
            headers.add("$name=; Max-Age=0; Expires=$EPOCH_EXPIRES; Path=/$secureSuffix")
            if (origin.scheme == "https") {
                // Also expire any non-Secure variant if the origin ever served over mixed config.
                headers.add("$name=; Max-Age=0; Expires=$EPOCH_EXPIRES; Path=/")
            }
            if (extraPath != null) {
                headers.add("$name=; Max-Age=0; Expires=$EPOCH_EXPIRES; Path=$extraPath$secureSuffix")
            }
        }
        return OriginCookieExpiryPlan(
            targetUrl = origin.serialized,
            setCookieHeaders = headers,
        )
    }

    private fun extractSubPath(profileUrlString: String?): String? {
        if (profileUrlString.isNullOrBlank()) return null
        return try {
            val path = java.net.URI(profileUrlString).rawPath?.trim().orEmpty()
            if (path.isNotEmpty() && path != "/" && !path.any { it == ';' || it.code < 0x20 || it.code == 0x7f }) {
                path
            } else {
                null
            }
        } catch (_: Exception) {
            null
        }
    }
}
