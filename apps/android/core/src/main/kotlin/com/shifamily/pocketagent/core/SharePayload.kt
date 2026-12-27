package com.shifamily.pocketagent.core

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import java.net.URI

/**
 * Target destination chosen in the Android Share Sheet capture sheet.
 * Mirrors iOS `CaptureDestination` (PA-338).
 */
@Serializable
enum class CaptureDestination(
    val wireValue: String,
    val displayName: String,
    val requiresVault: Boolean,
    val shortSuccessToast: String,
) {
    @SerialName("notes_clip")
    NOTES_CLIP(
        wireValue = "notes_clip",
        displayName = "Notes Clip",
        requiresVault = true,
        shortSuccessToast = "Clipped to Notes",
    ),

    @SerialName("daily_note")
    DAILY_NOTE(
        wireValue = "daily_note",
        displayName = "Daily Note",
        requiresVault = true,
        shortSuccessToast = "Added to Daily Note",
    ),

    @SerialName("inbox_note")
    INBOX_NOTE(
        wireValue = "inbox_note",
        displayName = "Inbox",
        requiresVault = true,
        shortSuccessToast = "Saved to Inbox",
    ),

    @SerialName("pocket_agent")
    POCKET_AGENT(
        wireValue = "pocket_agent",
        displayName = "Pocket Agent",
        requiresVault = false,
        shortSuccessToast = "Sent to Pocket Agent",
    );

    val supportsAttachments: Boolean
        get() = CaptureDestinationPolicy.supportsAttachments(this)

    companion object {
        fun fromWire(raw: String?): CaptureDestination? =
            entries.firstOrNull { it.wireValue == raw?.trim()?.lowercase() }
    }
}

/** Primary semantic classification of an incoming Android `ACTION_SEND` / `ACTION_SEND_MULTIPLE` payload. */
@Serializable
enum class ShareContentKind {
    URL,
    TEXT,
    IMAGE,
    PDF,
    FILE,
    EMPTY,
}

/** Normalized metadata for a single image/PDF/file shared into PocketAgent. */
@Serializable
data class ShareAttachmentInput(
    val rawFileName: String,
    val rawMimeType: String,
    val byteCount: Int,
) {
    val fileName: String = FilenameSanitizer.sanitize(rawFileName, fallback = "attachment")
    val mimeType: String = FilenameSanitizer.normalizeMimeType(rawMimeType)
    val safeByteCount: Int = maxOf(0, byteCount)

    val isImage: Boolean
        get() {
            if (mimeType.startsWith("image/")) return true
            val ext = fileName.substringAfterLast('.', "").lowercase()
            return ext in IMAGE_EXTENSIONS
        }

    val isPdf: Boolean
        get() = mimeType == "application/pdf" ||
            fileName.substringAfterLast('.', "").equals("pdf", ignoreCase = true)

    companion object {
        private val IMAGE_EXTENSIONS = setOf("png", "jpg", "jpeg", "heic", "heif", "webp", "gif", "bmp", "tiff")
    }
}

/** Normalized result extracted from an Android share Intent (`EXTRA_TEXT`, `EXTRA_SUBJECT`, `EXTRA_STREAM`). */
data class ExtractedSharePayload(
    val kind: ShareContentKind,
    val urlString: String? = null,
    val text: String = "",
    val title: String? = null,
    val attachments: List<ShareAttachmentInput> = emptyList(),
    val suggestedDestination: CaptureDestination = CaptureDestination.DAILY_NOTE,
    val warnings: List<String> = emptyList(),
) {
    val isEmpty: Boolean
        get() = kind == ShareContentKind.EMPTY

    val hasValidUrl: Boolean
        get() = urlString != null && SharePayloadExtractor.sanitizeHttpUrl(urlString) != null
}

/**
 * Pure JVM logic for classifying, sanitizing, and validating Share Sheet payloads.
 * Mirrors server limits in `packages/protocol/src/limits.ts` and `notes.ts`, and iOS `SharePayloadExtractor`.
 */
object SharePayloadExtractor {
    const val MAX_ATTACHMENT_BYTES: Int = 20 * 1024 * 1024
    const val MAX_ATTACHMENTS: Int = 5
    const val MAX_URL_LENGTH: Int = 2048
    const val MAX_TEXT_LENGTH: Int = 128 * 1024
    const val MAX_CLIP_NOTE_LENGTH: Int = 2000
    const val MAX_TITLE_LENGTH: Int = 120

    private val whitespaceSplitRegex = Regex("\\s+")

    fun extract(
        urls: List<String> = emptyList(),
        texts: List<String> = emptyList(),
        attachments: List<ShareAttachmentInput> = emptyList(),
        suggestedTitle: String? = null,
        maxAttachmentBytes: Int = MAX_ATTACHMENT_BYTES,
        maxAttachments: Int = MAX_ATTACHMENTS,
    ): ExtractedSharePayload {
        val warnings = ArrayList<String>()

        var primaryUrl: String? = null
        var rejectedUnsafeUrl = false
        for (raw in urls) {
            val trimmed = raw.trim()
            if (trimmed.isEmpty()) continue
            val safe = sanitizeHttpUrl(trimmed)
            if (safe != null) {
                if (primaryUrl == null) primaryUrl = safe
            } else {
                rejectedUnsafeUrl = true
            }
        }

        val cleanedTexts = texts.map { it.trim() }.filter { it.isNotEmpty() }
        var combinedText = cleanedTexts.joinToString("\n\n")

        // Android browsers and third-party apps pass shared URLs in EXTRA_TEXT.
        if (primaryUrl == null) {
            val detected = detectStandaloneOrEmbeddedHttpUrl(combinedText)
            if (detected != null) {
                primaryUrl = detected.url
                if (detected.wasEntireText) {
                    combinedText = ""
                }
            }
        }

        // Avoid duplicating URL when provided in both URL and plain text.
        if (primaryUrl != null && sanitizeHttpUrl(combinedText) == primaryUrl) {
            combinedText = ""
        }

        if (combinedText.length > MAX_TEXT_LENGTH) {
            combinedText = combinedText.substring(0, MAX_TEXT_LENGTH)
            warnings.add("Shared text was truncated to fit the server limit.")
        }

        if (rejectedUnsafeUrl && primaryUrl == null) {
            warnings.add("Ignored unsupported URL (only http:// and https:// links can be clipped).")
        }

        val acceptedAttachments = ArrayList<ShareAttachmentInput>()
        for (rawAttachment in attachments) {
            if (rawAttachment.safeByteCount > maxAttachmentBytes) {
                val limitMb = maxOf(1, maxAttachmentBytes / (1024 * 1024))
                warnings.add("\"${rawAttachment.fileName}\" exceeds the $limitMb MB upload limit and was skipped.")
                continue
            }
            if (acceptedAttachments.size >= maxAttachments) {
                warnings.add("Only the first $maxAttachments files can be attached at once.")
                break
            }
            acceptedAttachments.add(rawAttachment)
        }

        val title = normalizeTitle(suggestedTitle)

        val kind = when {
            acceptedAttachments.isNotEmpty() -> when {
                acceptedAttachments.all { it.isImage } -> ShareContentKind.IMAGE
                acceptedAttachments.any { it.isPdf } -> ShareContentKind.PDF
                else -> ShareContentKind.FILE
            }

            primaryUrl != null -> ShareContentKind.URL
            combinedText.isNotEmpty() -> ShareContentKind.TEXT
            else -> ShareContentKind.EMPTY
        }

        val suggestedDestination = if (primaryUrl != null && acceptedAttachments.isEmpty()) {
            CaptureDestination.NOTES_CLIP
        } else {
            CaptureDestination.DAILY_NOTE
        }

        return ExtractedSharePayload(
            kind = kind,
            urlString = primaryUrl,
            text = combinedText,
            title = title,
            attachments = acceptedAttachments,
            suggestedDestination = suggestedDestination,
            warnings = warnings,
        )
    }

    /** Validates an `http://` or `https://` URL with no credentials, whitespace, or control chars. */
    fun sanitizeHttpUrl(raw: String?): String? {
        if (raw == null) return null
        val trimmed = raw.trim()
        if (trimmed.isEmpty() || trimmed.length > MAX_URL_LENGTH) return null
        if (trimmed.any { it.isWhitespace() || it.code < 0x20 || it.code == 0x7f || it == '\\' }) {
            return null
        }
        val uri = try {
            URI(trimmed)
        } catch (_: Exception) {
            return null
        }
        val scheme = uri.scheme?.lowercase() ?: return null
        if (scheme != "http" && scheme != "https") return null
        val host = uri.host ?: return null
        if (host.isEmpty()) return null
        if (uri.rawUserInfo != null) return null
        val port = uri.port
        if (port != -1 && port !in 1..65535) return null
        return uri.toASCIIString()
    }

    fun normalizeTitle(raw: String?): String? {
        if (raw == null) return null
        val singleLine = raw
            .replace(Regex("[\\r\\n\\t\\u0000-\\u001f\\u007f]+"), " ")
            .trim()
        if (singleLine.isEmpty()) return null
        return singleLine.take(MAX_TITLE_LENGTH).trim().ifEmpty { null }
    }

    fun composeBodyText(
        urlString: String?,
        sharedText: String,
        userNote: String,
        title: String?,
    ): String {
        val parts = ArrayList<String>()
        val trimmedNote = userNote.trim()
        val trimmedShared = sharedText.trim()
        val safeUrl = sanitizeHttpUrl(urlString)

        if (trimmedNote.isNotEmpty()) {
            parts.add(trimmedNote)
        }
        if (safeUrl != null) {
            val cleanTitle = normalizeTitle(title)
            if (cleanTitle != null && trimmedShared.isEmpty()) {
                parts.add("[$cleanTitle]($safeUrl)")
            } else if (!trimmedNote.contains(safeUrl) && !trimmedShared.contains(safeUrl)) {
                parts.add(safeUrl)
            }
        }
        if (trimmedShared.isNotEmpty()) {
            parts.add(trimmedShared)
        }
        return parts.joinToString("\n\n")
    }

    private data class DetectedUrl(val url: String, val wasEntireText: Boolean)

    private fun detectStandaloneOrEmbeddedHttpUrl(text: String): DetectedUrl? {
        val trimmed = text.trim()
        if (trimmed.isEmpty()) return null
        sanitizeHttpUrl(trimmed)?.let { return DetectedUrl(it, wasEntireText = true) }
        for (rawToken in trimmed.split(whitespaceSplitRegex)) {
            val stripped = rawToken.trim('(', ')', '[', ']', '<', '>', '"', '\'', ',', ';')
            sanitizeHttpUrl(stripped)?.let { return DetectedUrl(it, wasEntireText = false) }
        }
        return null
    }
}

/** Validation outcome for an incoming Android Share Sheet URI before opening via ContentResolver. */
sealed class ShareUriValidation {
    data object Allowed : ShareUriValidation()
    data class Rejected(val userWarning: String) : ShareUriValidation()
}

/**
 * Pure JVM policy guarding `ShareIntentParser` against unsafe share URIs:
 * - Accepts ONLY `content://` URIs (never `file://` or other schemes).
 * - Rejects URIs targeting this app's own `FileProvider` or package-owned authorities
 *   (including Android multi-user `<userId>@<authority>` prefixes, port suffixes, and case
 *   variations), preventing external callers from reflecting internal staged/cache files back
 *   through the exported Share Sheet activity.
 */
object ShareUriPolicy {
    fun validateShareContentUri(
        scheme: String?,
        authority: String?,
        ownPackageName: String,
    ): ShareUriValidation {
        if (!scheme.equals("content", ignoreCase = true)) {
            return ShareUriValidation.Rejected(
                "Ignored non-content URI (only Android content providers can be shared).",
            )
        }
        val normalizedAuthority = normalizeContentAuthority(authority)
            ?: return ShareUriValidation.Rejected("Ignored shared URI with missing authority.")
        val normalizedPkg = ownPackageName.trim().lowercase()
        if (normalizedPkg.isNotEmpty() && isOwnAppAuthority(normalizedAuthority, normalizedPkg)) {
            return ShareUriValidation.Rejected(
                "Ignored internal PocketAgent file URI for security.",
            )
        }
        return ShareUriValidation.Allowed
    }

    internal fun normalizeContentAuthority(rawAuthority: String?): String? {
        val trimmed = rawAuthority?.trim()?.takeIf { it.isNotEmpty() } ?: return null
        // Android ContentProvider authorities can carry a multi-user prefix like "10@com.example.fileprovider".
        val withoutUser = trimmed.substringAfterLast('@').trim()
        val hostOnly = withoutUser.substringBefore(':').trim()
        return hostOnly.takeIf { it.isNotEmpty() }?.lowercase()
    }

    private fun isOwnAppAuthority(normalizedAuthority: String, normalizedPkg: String): Boolean {
        if (normalizedAuthority == normalizedPkg) return true
        if (normalizedAuthority == "$normalizedPkg.fileprovider") return true
        if (normalizedAuthority.startsWith("$normalizedPkg.")) return true
        return false
    }
}

/** Snapshot of Share Capture composer inputs validated by [CaptureDestinationPolicy]. */
data class CaptureSubmissionInput(
    val destination: CaptureDestination,
    val isLocked: Boolean = false,
    val hasServerProfile: Boolean = true,
    val hasVault: Boolean = true,
    val urlText: String = "",
    val noteText: String = "",
    val titleText: String = "",
    val attachments: List<ShareAttachmentInput> = emptyList(),
    val isExistingChat: Boolean = false,
    val isRecordingVoiceMemo: Boolean = false,
)

/** Explicit reason a Share Capture submission cannot proceed without dropping or violating data. */
sealed class CaptureSubmissionBlocker(val userMessage: String) {
    data object Locked : CaptureSubmissionBlocker("Unlock PocketAgent to capture.")
    data object NoServerConfigured : CaptureSubmissionBlocker("Connect a PocketAgent server first.")
    data class AttachmentsUnsupportedByDestination(
        val destination: CaptureDestination,
        val attachmentCount: Int,
    ) : CaptureSubmissionBlocker(
        "${destination.displayName} can't include attachments — remove them or pick Daily Note, Inbox, or Pocket Agent.",
    )

    data class TooManyAttachments(val count: Int, val maxAllowed: Int) : CaptureSubmissionBlocker(
        "At most $maxAllowed attachments can be sent at once.",
    )

    data class AttachmentTooLarge(val fileName: String, val maxBytes: Int) : CaptureSubmissionBlocker(
        "\"$fileName\" exceeds the ${maxOf(1, maxBytes / (1024 * 1024))} MB upload limit.",
    )

    data object InvalidUrlField :
        CaptureSubmissionBlocker("Enter a valid http:// or https:// URL, or clear the URL field.")

    data object MissingVault :
        CaptureSubmissionBlocker("Select a Notes vault before saving (connect online once to load your vaults).")

    data object MissingUrlForClip :
        CaptureSubmissionBlocker("Enter a valid http:// or https:// URL to clip.")

    data object EmptyContent :
        CaptureSubmissionBlocker("Add text, a URL, or an attachment.")
}

data class CaptureCommitPlan(
    val destination: CaptureDestination,
    val urlString: String?,
    val bodyText: String,
    val title: String?,
    val attachmentCount: Int,
)

sealed class CaptureSubmissionValidation {
    data class Ready(val plan: CaptureCommitPlan) : CaptureSubmissionValidation()
    data class Blocked(val blocker: CaptureSubmissionBlocker) : CaptureSubmissionValidation()

    val isReady: Boolean
        get() = this is Ready
}

/**
 * Pure JVM destination rules matching real server endpoints:
 * - `NOTES_CLIP` (`POST /api/notes/vaults/:id/clip`): URL + optional note only (zero attachments).
 * - `DAILY_NOTE` / `INBOX_NOTE` (`POST /api/notes/vaults/:id/capture`): supports `attachmentIds`.
 * - `POCKET_AGENT` (`POST /api/planner/chats/:id/messages`): supports `attachments`.
 */
object CaptureDestinationPolicy {
    fun supportsAttachments(destination: CaptureDestination): Boolean = when (destination) {
        CaptureDestination.NOTES_CLIP -> false
        CaptureDestination.DAILY_NOTE,
        CaptureDestination.INBOX_NOTE,
        CaptureDestination.POCKET_AGENT,
        -> true
    }

    fun supportsDedicatedTitle(
        destination: CaptureDestination,
        isExistingChat: Boolean = false,
    ): Boolean = when (destination) {
        CaptureDestination.INBOX_NOTE -> true
        CaptureDestination.POCKET_AGENT -> !isExistingChat
        CaptureDestination.DAILY_NOTE,
        CaptureDestination.NOTES_CLIP,
        -> false
    }

    fun remainingAttachmentSlots(
        stagedFileCount: Int,
        hasVoiceMemo: Boolean,
        destination: CaptureDestination,
    ): Int {
        if (!supportsAttachments(destination)) return 0
        val used = maxOf(0, stagedFileCount) + if (hasVoiceMemo) 1 else 0
        return maxOf(0, SharePayloadExtractor.MAX_ATTACHMENTS - used)
    }

    fun validate(input: CaptureSubmissionInput): CaptureSubmissionValidation {
        if (input.isLocked) {
            return CaptureSubmissionValidation.Blocked(CaptureSubmissionBlocker.Locked)
        }
        if (!input.hasServerProfile) {
            return CaptureSubmissionValidation.Blocked(CaptureSubmissionBlocker.NoServerConfigured)
        }
        val effectiveAttachmentCount = input.attachments.size + if (input.isRecordingVoiceMemo) 1 else 0
        if (!supportsAttachments(input.destination) && effectiveAttachmentCount > 0) {
            return CaptureSubmissionValidation.Blocked(
                CaptureSubmissionBlocker.AttachmentsUnsupportedByDestination(
                    destination = input.destination,
                    attachmentCount = effectiveAttachmentCount,
                ),
            )
        }
        if (effectiveAttachmentCount > SharePayloadExtractor.MAX_ATTACHMENTS) {
            return CaptureSubmissionValidation.Blocked(
                CaptureSubmissionBlocker.TooManyAttachments(
                    count = effectiveAttachmentCount,
                    maxAllowed = SharePayloadExtractor.MAX_ATTACHMENTS,
                ),
            )
        }
        for (att in input.attachments) {
            if (att.safeByteCount > SharePayloadExtractor.MAX_ATTACHMENT_BYTES) {
                return CaptureSubmissionValidation.Blocked(
                    CaptureSubmissionBlocker.AttachmentTooLarge(
                        fileName = att.fileName,
                        maxBytes = SharePayloadExtractor.MAX_ATTACHMENT_BYTES,
                    ),
                )
            }
        }

        val trimmedUrl = input.urlText.trim()
        val resolvedUrl: String? = if (trimmedUrl.isNotEmpty()) {
            SharePayloadExtractor.sanitizeHttpUrl(trimmedUrl)
                ?: return CaptureSubmissionValidation.Blocked(CaptureSubmissionBlocker.InvalidUrlField)
        } else {
            SharePayloadExtractor.extract(texts = listOf(input.noteText)).urlString
        }

        if (input.destination.requiresVault && !input.hasVault) {
            return CaptureSubmissionValidation.Blocked(CaptureSubmissionBlocker.MissingVault)
        }

        val trimmedNote = input.noteText.trim()
        val normalizedTitle = SharePayloadExtractor.normalizeTitle(input.titleText)

        return when (input.destination) {
            CaptureDestination.NOTES_CLIP -> {
                if (resolvedUrl == null) {
                    return CaptureSubmissionValidation.Blocked(CaptureSubmissionBlocker.MissingUrlForClip)
                }
                val clipNote = when {
                    normalizedTitle != null && trimmedNote.isNotEmpty() -> "$normalizedTitle\n\n$trimmedNote"
                    normalizedTitle != null -> normalizedTitle
                    else -> trimmedNote
                }.take(SharePayloadExtractor.MAX_CLIP_NOTE_LENGTH)

                CaptureSubmissionValidation.Ready(
                    CaptureCommitPlan(
                        destination = CaptureDestination.NOTES_CLIP,
                        urlString = resolvedUrl,
                        bodyText = clipNote,
                        title = null,
                        attachmentCount = 0,
                    ),
                )
            }

            CaptureDestination.DAILY_NOTE,
            CaptureDestination.INBOX_NOTE,
            CaptureDestination.POCKET_AGENT,
            -> {
                val dedicatedTitle = if (supportsDedicatedTitle(input.destination, input.isExistingChat)) {
                    normalizedTitle
                } else {
                    null
                }
                val composedBody = if (resolvedUrl != null) {
                    SharePayloadExtractor.composeBodyText(
                        urlString = resolvedUrl,
                        sharedText = "",
                        userNote = trimmedNote,
                        title = normalizedTitle,
                    )
                } else if (!supportsDedicatedTitle(input.destination, input.isExistingChat) && normalizedTitle != null) {
                    if (trimmedNote.isEmpty()) normalizedTitle else "$normalizedTitle\n\n$trimmedNote"
                } else {
                    trimmedNote
                }

                val hasAny = composedBody.isNotEmpty() ||
                    resolvedUrl != null ||
                    input.attachments.isNotEmpty() ||
                    input.isRecordingVoiceMemo
                if (!hasAny) {
                    return CaptureSubmissionValidation.Blocked(CaptureSubmissionBlocker.EmptyContent)
                }

                CaptureSubmissionValidation.Ready(
                    CaptureCommitPlan(
                        destination = input.destination,
                        urlString = resolvedUrl,
                        bodyText = composedBody,
                        title = dedicatedTitle,
                        attachmentCount = effectiveAttachmentCount,
                    ),
                )
            }
        }
    }
}
