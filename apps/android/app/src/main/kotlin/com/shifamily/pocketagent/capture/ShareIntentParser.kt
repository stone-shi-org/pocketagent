package com.shifamily.pocketagent.capture

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.OpenableColumns
import com.shifamily.pocketagent.core.CaptureAttachmentPayload
import com.shifamily.pocketagent.core.ExtractedSharePayload
import com.shifamily.pocketagent.core.FilenameSanitizer
import com.shifamily.pocketagent.core.ShareAttachmentInput
import com.shifamily.pocketagent.core.SharePayloadExtractor
import com.shifamily.pocketagent.core.ShareUriPolicy
import com.shifamily.pocketagent.core.ShareUriValidation
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.ByteArrayOutputStream

data class StagedShareAttachment(
    val id: String,
    val input: ShareAttachmentInput,
    val bytes: ByteArray,
) {
    fun toPayload(): CaptureAttachmentPayload = CaptureAttachmentPayload(
        fileName = input.fileName,
        mimeType = input.mimeType,
        bytes = bytes,
    )
}

data class ParsedShareIntent(
    val payload: ExtractedSharePayload,
    val attachments: List<StagedShareAttachment>,
    val warnings: List<String>,
)

/**
 * Safely extracts text, URLs, images, and PDFs from Android `ACTION_SEND` and
 * `ACTION_SEND_MULTIPLE` intents.
 *
 * Security invariants:
 * - Reads ONLY `content://` URIs through `ContentResolver` (never arbitrary `file://` paths).
 * - Rejects URIs targeting this app's own `FileProvider` / package-owned authorities via
 *   [ShareUriPolicy] so external apps cannot reflect internal staged/cache files back in.
 * - Enforces [SharePayloadExtractor.MAX_ATTACHMENT_BYTES] (20 MiB) while streaming so oversized
 *   files never OOM the process.
 * - Never logs shared text, URLs, or file contents.
 */
object ShareIntentParser {
    suspend fun parse(context: Context, intent: Intent?): ParsedShareIntent = withContext(Dispatchers.IO) {
        if (intent == null) {
            return@withContext ParsedShareIntent(
                payload = SharePayloadExtractor.extract(),
                attachments = emptyList(),
                warnings = emptyList(),
            )
        }
        val action = intent.action
        if (action != Intent.ACTION_SEND && action != Intent.ACTION_SEND_MULTIPLE) {
            return@withContext ParsedShareIntent(
                payload = SharePayloadExtractor.extract(),
                attachments = emptyList(),
                warnings = emptyList(),
            )
        }

        val texts = ArrayList<String>()
        val extraText = intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString()?.trim()
        if (!extraText.isNullOrEmpty()) {
            texts.add(extraText)
        }
        val subject = intent.getCharSequenceExtra(Intent.EXTRA_SUBJECT)?.toString()
            ?: intent.getCharSequenceExtra(Intent.EXTRA_TITLE)?.toString()

        // Collect unique content:// URIs from EXTRA_STREAM and ClipData.
        val uris = LinkedHashSet<Uri>()
        if (action == Intent.ACTION_SEND) {
            getParcelableUri(intent, Intent.EXTRA_STREAM)?.let { uris.add(it) }
        } else if (action == Intent.ACTION_SEND_MULTIPLE) {
            getParcelableUriList(intent, Intent.EXTRA_STREAM).forEach { uris.add(it) }
        }
        val clip = intent.clipData
        if (clip != null) {
            for (i in 0 until clip.itemCount) {
                val item = clip.getItemAt(i)
                item.uri?.let { uris.add(it) }
                if (texts.isEmpty()) {
                    item.text?.toString()?.trim()?.takeIf { it.isNotEmpty() }?.let { texts.add(it) }
                }
            }
        }

        val warnings = ArrayList<String>()
        val stagedAttachments = ArrayList<StagedShareAttachment>()
        val attachmentInputs = ArrayList<ShareAttachmentInput>()
        val fallbackMime = intent.type

        var idx = 0
        for (uri in uris) {
            val uriValidation = ShareUriPolicy.validateShareContentUri(
                scheme = uri.scheme,
                authority = uri.authority,
                ownPackageName = context.packageName,
            )
            if (uriValidation is ShareUriValidation.Rejected) {
                warnings.add(uriValidation.userWarning)
                continue
            }
            if (stagedAttachments.size >= SharePayloadExtractor.MAX_ATTACHMENTS) {
                warnings.add("Only the first ${SharePayloadExtractor.MAX_ATTACHMENTS} files can be attached at once.")
                break
            }
            val readResult = readContentUriBounded(context, uri, fallbackMime, idx)
            idx += 1
            when (readResult) {
                is ReadUriResult.Loaded -> {
                    stagedAttachments.add(readResult.attachment)
                    attachmentInputs.add(readResult.attachment.input)
                }

                is ReadUriResult.Skipped -> {
                    warnings.add(readResult.reason)
                }
            }
        }

        val extracted = SharePayloadExtractor.extract(
            texts = texts,
            attachments = attachmentInputs,
            suggestedTitle = subject,
        )
        val mergedWarnings = (warnings + extracted.warnings).distinct()
        ParsedShareIntent(
            payload = extracted,
            attachments = stagedAttachments,
            warnings = mergedWarnings,
        )
    }

    private sealed class ReadUriResult {
        data class Loaded(val attachment: StagedShareAttachment) : ReadUriResult()
        data class Skipped(val reason: String) : ReadUriResult()
    }

    private fun readContentUriBounded(
        context: Context,
        uri: Uri,
        fallbackMime: String?,
        index: Int,
    ): ReadUriResult {
        val resolver = context.contentResolver
        val resolvedMime = FilenameSanitizer.normalizeMimeType(
            resolver.getType(uri)
                ?.takeUnless { it == "*/*" }
                ?: fallbackMime?.takeUnless { it == "*/*" },
        )

        var displayName: String? = null
        var declaredSize: Long = -1L
        try {
            resolver.query(
                uri,
                arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE),
                null,
                null,
                null,
            )?.use { cursor ->
                if (cursor.moveToFirst()) {
                    val nameCol = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                    if (nameCol >= 0 && !cursor.isNull(nameCol)) {
                        displayName = cursor.getString(nameCol)
                    }
                    val sizeCol = cursor.getColumnIndex(OpenableColumns.SIZE)
                    if (sizeCol >= 0 && !cursor.isNull(sizeCol)) {
                        declaredSize = cursor.getLong(sizeCol)
                    }
                }
            }
        } catch (_: Exception) {
        }

        val fallbackExt = extensionForMime(resolvedMime)
        val fallbackName = if (fallbackExt != null) "shared-${index + 1}.$fallbackExt" else "shared-${index + 1}"
        val safeName = FilenameSanitizer.sanitize(displayName, fallback = fallbackName)

        if (declaredSize > SharePayloadExtractor.MAX_ATTACHMENT_BYTES) {
            val limitMb = SharePayloadExtractor.MAX_ATTACHMENT_BYTES / (1024 * 1024)
            return ReadUriResult.Skipped("\"$safeName\" exceeds the $limitMb MB upload limit and was skipped.")
        }

        val bytes = try {
            resolver.openInputStream(uri)?.use { input ->
                val out = ByteArrayOutputStream()
                val buf = ByteArray(16 * 1024)
                var total = 0
                while (true) {
                    val read = input.read(buf)
                    if (read <= 0) break
                    total += read
                    if (total > SharePayloadExtractor.MAX_ATTACHMENT_BYTES) {
                        val limitMb = SharePayloadExtractor.MAX_ATTACHMENT_BYTES / (1024 * 1024)
                        return ReadUriResult.Skipped("\"$safeName\" exceeds the $limitMb MB upload limit and was skipped.")
                    }
                    out.write(buf, 0, read)
                }
                out.toByteArray()
            } ?: return ReadUriResult.Skipped("Could not open shared file \"$safeName\".")
        } catch (_: SecurityException) {
            return ReadUriResult.Skipped("Permission denied reading \"$safeName\".")
        } catch (_: Exception) {
            return ReadUriResult.Skipped("Could not read shared file \"$safeName\".")
        }

        if (bytes.isEmpty()) {
            return ReadUriResult.Skipped("Ignored empty file \"$safeName\".")
        }

        val input = ShareAttachmentInput(
            rawFileName = safeName,
            rawMimeType = resolvedMime,
            byteCount = bytes.size,
        )
        return ReadUriResult.Loaded(
            StagedShareAttachment(
                id = "share-att-$index-${safeName.hashCode()}",
                input = input,
                bytes = bytes,
            ),
        )
    }

    private fun extensionForMime(mime: String): String? = when (mime.lowercase()) {
        "application/pdf" -> "pdf"
        "image/png" -> "png"
        "image/jpeg", "image/jpg" -> "jpg"
        "image/webp" -> "webp"
        "image/gif" -> "gif"
        "image/heic" -> "heic"
        "text/plain" -> "txt"
        "text/markdown" -> "md"
        else -> null
    }

    @Suppress("DEPRECATION")
    private fun getParcelableUri(intent: Intent, key: String): Uri? =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            intent.getParcelableExtra(key, Uri::class.java)
        } else {
            intent.getParcelableExtra(key)
        }

    @Suppress("DEPRECATION")
    private fun getParcelableUriList(intent: Intent, key: String): List<Uri> =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            intent.getParcelableArrayListExtra(key, Uri::class.java) ?: emptyList()
        } else {
            intent.getParcelableArrayListExtra<Uri>(key) ?: emptyList()
        }
}
