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
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.io.IOException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.time.Instant
import java.util.Locale
import java.util.UUID
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToLong

// ---- Canonical PDF Ink Vector Models (PA-382, mirrors iOS PA-355) ----

enum class PdfInkStrokeTool(val wireValue: String) {
    PEN("pen"),
    HIGHLIGHTER("highlighter");

    companion object {
        fun fromWire(value: String?): PdfInkStrokeTool =
            if (value?.trim()?.lowercase(Locale.US) == "highlighter") HIGHLIGHTER else PEN
    }
}

/**
 * Single point on a PDF vector stroke, carrying normalized `[0, 1]` page coordinates alongside
 * stylus pressure (`0..2`), W3C Pointer Events tilt degrees (`-90..90`), and elapsed ms.
 */
data class PdfVectorPoint(
    val normX: Double,
    val normY: Double,
    val pressure: Double = 0.5,
    val tiltX: Double = 0.0,
    val tiltY: Double = 0.0,
    val tOffsetMs: Double = 0.0,
)

/** Canonical vector stroke on a single PDF page, portable across `.ink.md` v2 and `.annotations/` v1. */
data class PdfVectorStroke(
    val id: String,
    val tool: PdfInkStrokeTool,
    val colorHex: String,
    val widthPt: Double,
    val opacity: Double,
    val createdAt: String,
    val updatedAt: String,
    val points: List<PdfVectorPoint>,
)

/** Deletion tombstone preserved across saves so concurrent 3-way merges honor erased strokes. */
data class PdfStrokeTombstone(
    val id: String,
    val deletedAt: String,
)

enum class PdfSidecarState(val wireValue: String) {
    OK("ok"),
    INVALID("invalid");

    companion object {
        fun fromWire(value: String?): PdfSidecarState? =
            entries.firstOrNull { it.wireValue == value }
    }
}

/** Opaque non-stroke fields preserved verbatim on `.ink.md` page-NNNN.json round-trip saves. */
data class PreservedNotebookPageExtras(
    val stickers: JsonArray? = null,
    val stickerTombstones: JsonArray? = null,
    val textBoxes: JsonArray? = null,
    val textBoxTombstones: JsonArray? = null,
)

/** In-memory stroke state for a single 1-based PDF page. */
data class PdfPageAnnotationData(
    val pageNumber: Int,
    val widthPt: Double,
    val heightPt: Double,
    val strokes: List<PdfVectorStroke> = emptyList(),
    val tombstones: List<PdfStrokeTombstone> = emptyList(),
    val baseVersion: String? = null,
    /** Annotation ULID when persisting via `.annotations/` sidecar (`NoteSidecar` target). */
    val sidecarAnnotationId: String? = null,
    val state: PdfSidecarState = PdfSidecarState.OK,
    val invalidError: String? = null,
    val preservedExtras: PreservedNotebookPageExtras = PreservedNotebookPageExtras(),
    val updatedAt: String = "",
) {
    val isReadOnly: Boolean
        get() = state == PdfSidecarState.INVALID
}

sealed class PdfSidecarEncodeResult {
    data class Ok(val jsonBody: String, val byteLength: Int) : PdfSidecarEncodeResult()
    data class TooLarge(val byteLength: Int, val limitBytes: Int) : PdfSidecarEncodeResult()
    data class Invalid(val message: String) : PdfSidecarEncodeResult()
}

// ---- Sidecar Codec (Note Annotations v1 & Ink Notebook Page v2) ----

/**
 * Pure-JVM encoder/decoder matching BOTH existing PocketAgent server schemas byte-compatibly:
 * 1. Notes Annotation Sidecar v1 (`packages/protocol/src/note-annotations.ts`, `/api/notes/vaults/:id/annotations`)
 * 2. PDF Ink Notebook Page v2 (`packages/protocol/src/ink-notebook.ts`, `/api/notes/vaults/:id/notebooks/page`)
 */
object PdfAnnotationSidecarCodec {
    private val json = Json { ignoreUnknownKeys = true }
    private val strokeIdRegex = Regex("""^[A-Za-z0-9_.:-]{1,80}$""")
    private val hexColorRegex = Regex("""^#[0-9a-fA-F]{3,8}$""")
    private val isoDateRegex = Regex("""^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$""")

    /** Formats canonical `targetRef` for a PDF page in `.annotations/<note>.json`. */
    fun formatPdfPageTargetRef(pdfPath: String, pageNumber: Int): String? {
        val cleanPdf = NativeNotesPathPolicy.normalizeSafeVaultPath(pdfPath) ?: return null
        if (pageNumber !in 1..PdfAnnotationLimits.MAX_PAGES) return null
        val ref = "pdf:$cleanPdf#page=$pageNumber"
        return if (ref.length <= PdfAnnotationLimits.MAX_TARGET_REF_CHARS) ref else null
    }

    /** Parses `pdf:<pdfPath>#page=<1-based>` from a `.annotations/` record's `targetRef`. */
    fun parsePdfPageTargetRef(targetRef: String?, expectedPdfPath: String): Int? {
        if (targetRef.isNullOrBlank()) return null
        val cleanExpected = NativeNotesPathPolicy.normalizeSafeVaultPath(expectedPdfPath) ?: return null
        val prefix = "pdf:$cleanExpected#page="
        if (!targetRef.startsWith(prefix)) return null
        val numStr = targetRef.substring(prefix.length)
        val page = numStr.toIntOrNull() ?: return null
        return if (page in 1..PdfAnnotationLimits.MAX_PAGES) page else null
    }

    fun generateStrokeId(prefix: String = "pa"): String {
        val cleanPrefix = prefix.replace(Regex("""[^A-Za-z0-9_-]"""), "").ifEmpty { "pa" }.take(8)
        val raw = UUID.randomUUID().toString().replace("-", "").take(20)
        return "${cleanPrefix}_$raw"
    }

    fun sanitizeStrokeId(raw: String?): String {
        val trimmed = raw?.trim().orEmpty()
        return if (strokeIdRegex.matches(trimmed)) trimmed else generateStrokeId()
    }

    fun sanitizeColorHex(raw: String?): String {
        val trimmed = raw?.trim().orEmpty()
        return if (hexColorRegex.matches(trimmed)) trimmed.lowercase(Locale.US) else "#0b0b0d"
    }

    fun sanitizeIsoTimestamp(raw: String?, fallbackEpochMs: Long = System.currentTimeMillis()): String {
        val trimmed = raw?.trim().orEmpty()
        return if (isoDateRegex.matches(trimmed)) trimmed else NativeInkNormalizer.formatIso8601(fallbackEpochMs)
    }

    // ---- 1. Note Annotation Sidecar v1 (`/api/notes/vaults/:id/annotations`) ----

    /** Builds `NoteAnnotationInkData` v1 JSON object (`mode: "prose_overlay"`, normalized `[0, 1]` points). */
    fun buildNoteSidecarInkDataJson(
        strokes: List<PdfVectorStroke>,
        page: PdfPageMetrics,
        nowIso: String = NativeInkNormalizer.formatIso8601(System.currentTimeMillis()),
    ): Pair<JsonObject, Int>? {
        if (!page.isValid) return null
        if (strokes.size > PdfAnnotationLimits.MAX_SIDECAR_STROKES) return null

        val strokesArray = buildJsonArray {
            for (stroke in strokes) {
                if (stroke.points.isEmpty() || stroke.points.size > PdfAnnotationLimits.MAX_SIDECAR_POINTS_PER_STROKE) {
                    continue
                }
                val safeWidth = NativeInkNormalizer.round(
                    stroke.widthPt.coerceIn(0.5, PdfAnnotationLimits.MAX_SIDECAR_STROKE_WIDTH),
                    2,
                )
                val safeOpacity = NativeInkNormalizer.round(stroke.opacity.coerceIn(0.05, 1.0), 3)
                add(
                    buildJsonObject {
                        put("id", sanitizeStrokeId(stroke.id))
                        put("tool", stroke.tool.wireValue)
                        put("color", sanitizeColorHex(stroke.colorHex))
                        put("width", safeWidth)
                        put("opacity", safeOpacity)
                        put(
                            "points",
                            buildJsonArray {
                                for (pt in stroke.points) {
                                    if (!pt.normX.isFinite() || !pt.normY.isFinite()) continue
                                    add(
                                        buildJsonArray {
                                            add(NativeInkNormalizer.round(pt.normX.coerceIn(0.0, 1.0), 5))
                                            add(NativeInkNormalizer.round(pt.normY.coerceIn(0.0, 1.0), 5))
                                            val p = if (pt.pressure.isFinite()) pt.pressure.coerceIn(0.0, 2.0) else 0.5
                                            add(NativeInkNormalizer.round(p, 3))
                                        },
                                    )
                                }
                            },
                        )
                    },
                )
            }
        }

        val inkObj = buildJsonObject {
            put("version", 1)
            put("mode", "prose_overlay")
            put("refWidth", NativeInkNormalizer.round(page.widthPt, 2))
            put("refHeight", NativeInkNormalizer.round(page.heightPt, 2))
            put("strokes", strokesArray)
            put("updatedAt", sanitizeIsoTimestamp(nowIso))
        }
        val bytes = (inkObj.toString() + "\n").toByteArray(Charsets.UTF_8).size
        return inkObj to bytes
    }

    /**
     * Serializes `POST /api/notes/vaults/:id/annotations` body for creating a PDF page ink
     * annotation with explicit `baseVersion` (JSON `null` when sidecar does not exist yet).
     */
    fun encodeNoteSidecarCreateBody(
        notePath: String,
        pdfPath: String,
        page: PdfPageMetrics,
        baseVersion: String?,
        strokes: List<PdfVectorStroke>,
        nowIso: String = NativeInkNormalizer.formatIso8601(System.currentTimeMillis()),
    ): PdfSidecarEncodeResult {
        val cleanNote = NativeNotesPathPolicy.normalizeSafeVaultPath(notePath)
            ?.takeIf { NativeNotesPathPolicy.isMarkdownPath(it) }
            ?: return PdfSidecarEncodeResult.Invalid("Invalid Markdown note path.")
        val targetRef = formatPdfPageTargetRef(pdfPath, page.pageNumber)
            ?: return PdfSidecarEncodeResult.Invalid("Invalid PDF path or page number.")
        if (strokes.size > PdfAnnotationLimits.MAX_SIDECAR_STROKES) {
            return PdfSidecarEncodeResult.TooLarge(strokes.size, PdfAnnotationLimits.MAX_SIDECAR_STROKES)
        }
        val (inkObj, inkBytes) = buildNoteSidecarInkDataJson(strokes, page, nowIso)
            ?: return PdfSidecarEncodeResult.Invalid("Invalid page dimensions.")
        if (inkBytes > PdfAnnotationLimits.MAX_SIDECAR_INK_BYTES) {
            return PdfSidecarEncodeResult.TooLarge(inkBytes, PdfAnnotationLimits.MAX_SIDECAR_INK_BYTES)
        }

        val body = buildJsonObject {
            put("path", cleanNote)
            if (baseVersion == null) put("baseVersion", JsonNull) else put("baseVersion", baseVersion.trim())
            put("kind", "ink")
            put("anchorType", "block")
            put("color", "yellow")
            put("displayMode", "popover")
            put("body", "")
            put(
                "quote",
                buildJsonObject {
                    put("exact", "")
                    put("prefix", "")
                    put("suffix", "")
                },
            )
            put("startOffset", 0)
            put("endOffset", 0)
            put("targetRef", targetRef)
            put("source", "user")
            put("inkData", inkObj)
        }.toString()
        return PdfSidecarEncodeResult.Ok(body, body.toByteArray(Charsets.UTF_8).size)
    }

    /** Serializes `PATCH /api/notes/vaults/:id/annotations/:annId` body for updating PDF ink strokes. */
    fun encodeNoteSidecarUpdateBody(
        notePath: String,
        page: PdfPageMetrics,
        baseVersion: String,
        strokes: List<PdfVectorStroke>,
        nowIso: String = NativeInkNormalizer.formatIso8601(System.currentTimeMillis()),
    ): PdfSidecarEncodeResult {
        val cleanNote = NativeNotesPathPolicy.normalizeSafeVaultPath(notePath)
            ?.takeIf { NativeNotesPathPolicy.isMarkdownPath(it) }
            ?: return PdfSidecarEncodeResult.Invalid("Invalid Markdown note path.")
        val cleanVersion = baseVersion.trim()
        if (cleanVersion.length < 8) {
            return PdfSidecarEncodeResult.Invalid("Missing baseVersion for sidecar update.")
        }
        if (strokes.size > PdfAnnotationLimits.MAX_SIDECAR_STROKES) {
            return PdfSidecarEncodeResult.TooLarge(strokes.size, PdfAnnotationLimits.MAX_SIDECAR_STROKES)
        }
        val (inkObj, inkBytes) = buildNoteSidecarInkDataJson(strokes, page, nowIso)
            ?: return PdfSidecarEncodeResult.Invalid("Invalid page dimensions.")
        if (inkBytes > PdfAnnotationLimits.MAX_SIDECAR_INK_BYTES) {
            return PdfSidecarEncodeResult.TooLarge(inkBytes, PdfAnnotationLimits.MAX_SIDECAR_INK_BYTES)
        }
        val body = buildJsonObject {
            put("path", cleanNote)
            put("baseVersion", cleanVersion)
            put("inkData", inkObj)
        }.toString()
        return PdfSidecarEncodeResult.Ok(body, body.toByteArray(Charsets.UTF_8).size)
    }

    data class DecodedNoteSidecar(
        val notePath: String,
        val version: String?,
        val state: PdfSidecarState,
        val error: String?,
        val pagesByNumber: Map<Int, PdfPageAnnotationData>,
    )

    /**
     * Decodes `GET /api/notes/vaults/:id/annotations?path=...`, extracting all live PDF ink
     * annotations matching [pdfPath]. Fails closed to `PdfSidecarState.INVALID` on unknown or
     * missing `state`.
     */
    fun decodeNoteSidecarList(rawJson: String, pdfPath: String): DecodedNoteSidecar {
        val root = try {
            json.parseToJsonElement(rawJson).jsonObject
        } catch (_: Exception) {
            throw NativeNotesError.DecodingError("Could not decode note annotations sidecar.")
        }
        val notePath = root["path"]?.jsonPrimitive?.contentOrNull.orEmpty()
        val version = root["version"]?.let { if (it is JsonNull) null else it.jsonPrimitive.contentOrNull }
        val state = PdfSidecarState.fromWire(root["state"]?.jsonPrimitive?.contentOrNull)
            ?: PdfSidecarState.INVALID
        val error = root["error"]?.let { if (it is JsonNull) null else it.jsonPrimitive.contentOrNull }

        if (state == PdfSidecarState.INVALID) {
            return DecodedNoteSidecar(
                notePath = notePath,
                version = version,
                state = PdfSidecarState.INVALID,
                error = error ?: "Annotation sidecar is invalid or uses a newer schema version.",
                pagesByNumber = emptyMap(),
            )
        }

        val pages = LinkedHashMap<Int, PdfPageAnnotationData>()
        val annArray = root["annotations"] as? JsonArray
        if (annArray != null) {
            for (el in annArray) {
                val obj = el as? JsonObject ?: continue
                if (obj["deleted"]?.jsonPrimitive?.contentOrNull == "true") continue
                if (obj["kind"]?.jsonPrimitive?.contentOrNull != "ink") continue
                val annId = obj["id"]?.jsonPrimitive?.contentOrNull ?: continue
                val targetRef = obj["targetRef"]?.let { if (it is JsonNull) null else it.jsonPrimitive.contentOrNull }
                val pageNum = parsePdfPageTargetRef(targetRef, pdfPath) ?: continue
                val inkObj = obj["inkData"] as? JsonObject ?: continue

                val refW = inkObj["refWidth"]?.jsonPrimitive?.doubleOrNull?.takeIf { it > 0.0 } ?: 612.0
                val refH = inkObj["refHeight"]?.jsonPrimitive?.doubleOrNull?.takeIf { it > 0.0 } ?: 792.0
                val updatedAt = inkObj["updatedAt"]?.jsonPrimitive?.contentOrNull
                    ?: obj["updatedAt"]?.jsonPrimitive?.contentOrNull
                    ?: ""
                val createdAtDefault = obj["createdAt"]?.jsonPrimitive?.contentOrNull ?: updatedAt
                val strokes = decodeNoteSidecarStrokes(inkObj["strokes"] as? JsonArray, createdAtDefault, updatedAt)

                pages[pageNum] = PdfPageAnnotationData(
                    pageNumber = pageNum,
                    widthPt = refW,
                    heightPt = refH,
                    strokes = strokes,
                    baseVersion = version,
                    sidecarAnnotationId = annId,
                    state = PdfSidecarState.OK,
                    updatedAt = updatedAt,
                )
            }
        }
        return DecodedNoteSidecar(
            notePath = notePath,
            version = version,
            state = PdfSidecarState.OK,
            error = null,
            pagesByNumber = pages,
        )
    }

    fun decodeNoteSidecarMutationResult(rawJson: String): Pair<String, String> {
        val root = try {
            json.parseToJsonElement(rawJson).jsonObject
        } catch (_: Exception) {
            throw NativeNotesError.DecodingError("Could not decode sidecar mutation response.")
        }
        val version = root["version"]?.jsonPrimitive?.contentOrNull
            ?: throw NativeNotesError.DecodingError("Missing sidecar version in mutation response.")
        val annId = root["annotation"]?.jsonObject?.get("id")?.jsonPrimitive?.contentOrNull
            ?: root["id"]?.jsonPrimitive?.contentOrNull
            ?: throw NativeNotesError.DecodingError("Missing annotation id in mutation response.")
        return annId to version
    }

    private fun decodeNoteSidecarStrokes(
        arr: JsonArray?,
        defaultCreatedAt: String,
        defaultUpdatedAt: String,
    ): List<PdfVectorStroke> {
        if (arr == null) return emptyList()
        val out = ArrayList<PdfVectorStroke>(arr.size)
        for (el in arr) {
            val obj = el as? JsonObject ?: continue
            val id = sanitizeStrokeId(obj["id"]?.jsonPrimitive?.contentOrNull)
            val tool = PdfInkStrokeTool.fromWire(obj["tool"]?.jsonPrimitive?.contentOrNull)
            val color = sanitizeColorHex(obj["color"]?.jsonPrimitive?.contentOrNull)
            val width = obj["width"]?.jsonPrimitive?.doubleOrNull
                ?.takeIf { it.isFinite() && it > 0.0 }
                ?.coerceAtMost(PdfAnnotationLimits.MAX_SIDECAR_STROKE_WIDTH) ?: 3.0
            val opacity = obj["opacity"]?.jsonPrimitive?.doubleOrNull
                ?.takeIf { it.isFinite() && it > 0.0 }
                ?.coerceIn(0.05, 1.0) ?: 1.0
            val ptsArr = obj["points"] as? JsonArray ?: continue
            val points = ArrayList<PdfVectorPoint>(ptsArr.size)
            for (ptEl in ptsArr) {
                val tuple = ptEl as? JsonArray ?: continue
                if (tuple.size < 2) continue
                val x = tuple[0].jsonPrimitive.doubleOrNull ?: continue
                val y = tuple[1].jsonPrimitive.doubleOrNull ?: continue
                if (!x.isFinite() || !y.isFinite()) continue
                val p = tuple.getOrNull(2)?.jsonPrimitive?.doubleOrNull
                    ?.takeIf { it.isFinite() }?.coerceIn(0.0, 2.0) ?: 0.5
                points.add(PdfVectorPoint(normX = x.coerceIn(0.0, 1.0), normY = y.coerceIn(0.0, 1.0), pressure = p))
            }
            if (points.isNotEmpty()) {
                out.add(
                    PdfVectorStroke(
                        id = id,
                        tool = tool,
                        colorHex = color,
                        widthPt = width,
                        opacity = opacity,
                        createdAt = defaultCreatedAt,
                        updatedAt = defaultUpdatedAt,
                        points = points,
                    ),
                )
            }
        }
        return out
    }

    // ---- 2. PDF Ink Notebook Page v2 (`GET/PUT /api/notes/vaults/:id/notebooks/page`) ----

    /**
     * Encodes `PUT /api/notes/vaults/:id/notebooks/page` body matching strict `InkNotebookPageData`
     * v2 schema (`packages/protocol/src/ink-notebook.ts`), converting normalized coordinates to
     * absolute PDF page points while preserving any stickers/textBoxes verbatim.
     */
    fun encodeNotebookPageSaveBody(
        notebookPath: String,
        pageData: PdfPageAnnotationData,
        baseVersion: String?,
        nowIso: String = NativeInkNormalizer.formatIso8601(System.currentTimeMillis()),
    ): PdfSidecarEncodeResult {
        val cleanNb = NativeNotesPathPolicy.normalizeSafeVaultPath(notebookPath)
            ?.takeIf { PdfAnnotatorRequestValidator.isValidInkNotebookPath(it) }
            ?: return PdfSidecarEncodeResult.Invalid("Invalid ink notebook path.")
        val metrics = PdfPageMetrics(
            pageNumber = pageData.pageNumber,
            widthPt = pageData.widthPt,
            heightPt = pageData.heightPt,
        )
        if (!metrics.isValid) {
            return PdfSidecarEncodeResult.Invalid("Invalid PDF page metrics.")
        }
        if (pageData.strokes.size > PdfAnnotationLimits.MAX_NOTEBOOK_STROKES) {
            return PdfSidecarEncodeResult.TooLarge(pageData.strokes.size, PdfAnnotationLimits.MAX_NOTEBOOK_STROKES)
        }
        if (pageData.tombstones.size > PdfAnnotationLimits.MAX_NOTEBOOK_TOMBSTONES) {
            return PdfSidecarEncodeResult.TooLarge(pageData.tombstones.size, PdfAnnotationLimits.MAX_NOTEBOOK_TOMBSTONES)
        }

        val safeNow = sanitizeIsoTimestamp(nowIso)
        val sortedStrokes = pageData.strokes.sortedWith(compareBy<PdfVectorStroke>({ it.createdAt }, { it.id }))
        val sortedTombstones = pageData.tombstones.sortedBy { it.id }

        val dataObj = buildJsonObject {
            put("version", 2)
            put("page", pageData.pageNumber)
            put("widthPt", NativeInkNormalizer.round(pageData.widthPt, 2))
            put("heightPt", NativeInkNormalizer.round(pageData.heightPt, 2))
            put(
                "strokes",
                buildJsonArray {
                    for (stroke in sortedStrokes) {
                        if (stroke.points.isEmpty() || stroke.points.size > PdfAnnotationLimits.MAX_NOTEBOOK_POINTS_PER_STROKE) {
                            continue
                        }
                        val createdAt = sanitizeIsoTimestamp(stroke.createdAt)
                        val updatedAt = sanitizeIsoTimestamp(stroke.updatedAt)
                        add(
                            buildJsonObject {
                                put("id", sanitizeStrokeId(stroke.id))
                                put("tool", stroke.tool.wireValue)
                                put("color", sanitizeColorHex(stroke.colorHex))
                                put(
                                    "widthPt",
                                    NativeInkNormalizer.round(
                                        stroke.widthPt.coerceIn(0.5, PdfAnnotationLimits.MAX_NOTEBOOK_STROKE_WIDTH_PT),
                                        2,
                                    ),
                                )
                                put("opacity", NativeInkNormalizer.round(stroke.opacity.coerceIn(0.05, 1.0), 3))
                                put("createdAt", createdAt)
                                put("updatedAt", updatedAt)
                                put(
                                    "points",
                                    buildJsonArray {
                                        for (pt in stroke.points) {
                                            val pdfPt = PdfPageCoordinateTransform.normalizedToPdfPt(
                                                pt.normX,
                                                pt.normY,
                                                metrics,
                                            ) ?: continue
                                            val pressure = if (pt.pressure.isFinite()) {
                                                NativeInkNormalizer.round(pt.pressure.coerceIn(0.0, 2.0), 3)
                                            } else {
                                                0.5
                                            }
                                            val tiltX = if (pt.tiltX.isFinite()) {
                                                NativeInkNormalizer.round(pt.tiltX.coerceIn(-90.0, 90.0), 1)
                                            } else {
                                                0.0
                                            }
                                            val tiltY = if (pt.tiltY.isFinite()) {
                                                NativeInkNormalizer.round(pt.tiltY.coerceIn(-90.0, 90.0), 1)
                                            } else {
                                                0.0
                                            }
                                            val tMs = if (pt.tOffsetMs.isFinite()) {
                                                pt.tOffsetMs.roundToLong().coerceIn(0L, 86_400_000L)
                                            } else {
                                                0L
                                            }
                                            add(
                                                buildJsonArray {
                                                    add(pdfPt.xPt)
                                                    add(pdfPt.yPt)
                                                    add(pressure)
                                                    add(tiltX)
                                                    add(tiltY)
                                                    add(tMs)
                                                },
                                            )
                                        }
                                    },
                                )
                            },
                        )
                    }
                },
            )
            if (sortedTombstones.isNotEmpty()) {
                put(
                    "tombstones",
                    buildJsonArray {
                        for (t in sortedTombstones) {
                            add(
                                buildJsonObject {
                                    put("id", sanitizeStrokeId(t.id))
                                    put("deletedAt", sanitizeIsoTimestamp(t.deletedAt))
                                },
                            )
                        }
                    },
                )
            }
            pageData.preservedExtras.stickers?.takeIf { it.isNotEmpty() }?.let { put("stickers", it) }
            pageData.preservedExtras.stickerTombstones?.takeIf { it.isNotEmpty() }?.let { put("stickerTombstones", it) }
            pageData.preservedExtras.textBoxes?.takeIf { it.isNotEmpty() }?.let { put("textBoxes", it) }
            pageData.preservedExtras.textBoxTombstones?.takeIf { it.isNotEmpty() }?.let { put("textBoxTombstones", it) }
            put("updatedAt", safeNow)
        }

        val dataBytes = dataObj.toString().toByteArray(Charsets.UTF_8).size
        if (dataBytes > PdfAnnotationLimits.MAX_NOTEBOOK_PAGE_BYTES) {
            return PdfSidecarEncodeResult.TooLarge(dataBytes, PdfAnnotationLimits.MAX_NOTEBOOK_PAGE_BYTES)
        }

        val requestBody = buildJsonObject {
            put("path", cleanNb)
            put("page", pageData.pageNumber)
            if (baseVersion == null) put("baseVersion", JsonNull) else put("baseVersion", baseVersion.trim())
            put("data", dataObj)
        }.toString()
        return PdfSidecarEncodeResult.Ok(requestBody, requestBody.toByteArray(Charsets.UTF_8).size)
    }

    /**
     * Decodes `GET /api/notes/vaults/:id/notebooks/page` into [PdfPageAnnotationData].
     * Fails closed to `PdfSidecarState.INVALID` on unknown/corrupt state so data is never overwritten.
     */
    fun decodeNotebookPageReadResponse(
        rawJson: String,
        fallbackWidthPt: Double = 612.0,
        fallbackHeightPt: Double = 792.0,
    ): PdfPageAnnotationData {
        val root = try {
            json.parseToJsonElement(rawJson).jsonObject
        } catch (_: Exception) {
            throw NativeNotesError.DecodingError("Could not decode ink notebook page response.")
        }
        val pageNum = root["page"]?.jsonPrimitive?.intOrNull
            ?.takeIf { it in 1..PdfAnnotationLimits.MAX_PAGES } ?: 1
        val version = root["version"]?.let { if (it is JsonNull) null else it.jsonPrimitive.contentOrNull }
        val state = PdfSidecarState.fromWire(root["state"]?.jsonPrimitive?.contentOrNull)
            ?: PdfSidecarState.INVALID
        val error = root["error"]?.let { if (it is JsonNull) null else it.jsonPrimitive.contentOrNull }

        if (state == PdfSidecarState.INVALID) {
            return PdfPageAnnotationData(
                pageNumber = pageNum,
                widthPt = fallbackWidthPt,
                heightPt = fallbackHeightPt,
                baseVersion = version,
                state = PdfSidecarState.INVALID,
                invalidError = error ?: "Ink page file on disk is invalid or uses a newer schema version.",
            )
        }

        val dataObj = root["data"] as? JsonObject
            ?: return PdfPageAnnotationData(
                pageNumber = pageNum,
                widthPt = fallbackWidthPt,
                heightPt = fallbackHeightPt,
                baseVersion = version,
                state = PdfSidecarState.OK,
            )

        val widthPt = dataObj["widthPt"]?.jsonPrimitive?.doubleOrNull
            ?.takeIf { it.isFinite() && it > 0.0 } ?: fallbackWidthPt
        val heightPt = dataObj["heightPt"]?.jsonPrimitive?.doubleOrNull
            ?.takeIf { it.isFinite() && it > 0.0 } ?: fallbackHeightPt
        val metrics = PdfPageMetrics(pageNumber = pageNum, widthPt = widthPt, heightPt = heightPt)
        val updatedAt = dataObj["updatedAt"]?.jsonPrimitive?.contentOrNull.orEmpty()

        val strokes = ArrayList<PdfVectorStroke>()
        val rawStrokes = dataObj["strokes"] as? JsonArray
        if (rawStrokes != null) {
            for (el in rawStrokes) {
                val obj = el as? JsonObject ?: continue
                val id = sanitizeStrokeId(obj["id"]?.jsonPrimitive?.contentOrNull)
                val tool = PdfInkStrokeTool.fromWire(obj["tool"]?.jsonPrimitive?.contentOrNull)
                val color = sanitizeColorHex(obj["color"]?.jsonPrimitive?.contentOrNull)
                val width = obj["widthPt"]?.jsonPrimitive?.doubleOrNull
                    ?.takeIf { it.isFinite() && it > 0.0 }
                    ?.coerceAtMost(PdfAnnotationLimits.MAX_NOTEBOOK_STROKE_WIDTH_PT) ?: 3.0
                val opacity = obj["opacity"]?.jsonPrimitive?.doubleOrNull
                    ?.takeIf { it.isFinite() && it > 0.0 }
                    ?.coerceIn(0.05, 1.0) ?: 1.0
                val createdAt = obj["createdAt"]?.jsonPrimitive?.contentOrNull ?: updatedAt
                val stUpdatedAt = obj["updatedAt"]?.jsonPrimitive?.contentOrNull ?: createdAt
                val rawPts = obj["points"] as? JsonArray ?: continue
                val points = ArrayList<PdfVectorPoint>(rawPts.size)
                for (ptEl in rawPts) {
                    val tuple = ptEl as? JsonArray ?: continue
                    if (tuple.size < 2) continue
                    val xPt = tuple[0].jsonPrimitive.doubleOrNull ?: continue
                    val yPt = tuple[1].jsonPrimitive.doubleOrNull ?: continue
                    val norm = PdfPageCoordinateTransform.pdfPtToNormalized(xPt, yPt, metrics, clampToUnit = true)
                        ?: continue
                    val pressure = tuple.getOrNull(2)?.jsonPrimitive?.doubleOrNull
                        ?.takeIf { it.isFinite() }?.coerceIn(0.0, 2.0) ?: 0.5
                    val tiltX = tuple.getOrNull(3)?.jsonPrimitive?.doubleOrNull
                        ?.takeIf { it.isFinite() }?.coerceIn(-90.0, 90.0) ?: 0.0
                    val tiltY = tuple.getOrNull(4)?.jsonPrimitive?.doubleOrNull
                        ?.takeIf { it.isFinite() }?.coerceIn(-90.0, 90.0) ?: 0.0
                    val tMs = tuple.getOrNull(5)?.jsonPrimitive?.doubleOrNull
                        ?.takeIf { it.isFinite() }?.coerceIn(0.0, 86_400_000.0) ?: 0.0
                    points.add(
                        PdfVectorPoint(
                            normX = norm.x,
                            normY = norm.y,
                            pressure = pressure,
                            tiltX = tiltX,
                            tiltY = tiltY,
                            tOffsetMs = tMs,
                        ),
                    )
                }
                if (points.isNotEmpty()) {
                    strokes.add(
                        PdfVectorStroke(
                            id = id,
                            tool = tool,
                            colorHex = color,
                            widthPt = width,
                            opacity = opacity,
                            createdAt = createdAt,
                            updatedAt = stUpdatedAt,
                            points = points,
                        ),
                    )
                }
            }
        }

        val tombstones = ArrayList<PdfStrokeTombstone>()
        val rawTombstones = dataObj["tombstones"] as? JsonArray
        if (rawTombstones != null) {
            for (el in rawTombstones) {
                val obj = el as? JsonObject ?: continue
                val id = obj["id"]?.jsonPrimitive?.contentOrNull?.takeIf { strokeIdRegex.matches(it) } ?: continue
                val deletedAt = obj["deletedAt"]?.jsonPrimitive?.contentOrNull ?: continue
                tombstones.add(PdfStrokeTombstone(id = id, deletedAt = deletedAt))
            }
        }

        val extras = PreservedNotebookPageExtras(
            stickers = dataObj["stickers"] as? JsonArray,
            stickerTombstones = dataObj["stickerTombstones"] as? JsonArray,
            textBoxes = dataObj["textBoxes"] as? JsonArray,
            textBoxTombstones = dataObj["textBoxTombstones"] as? JsonArray,
        )

        return PdfPageAnnotationData(
            pageNumber = pageNum,
            widthPt = widthPt,
            heightPt = heightPt,
            strokes = strokes,
            tombstones = tombstones,
            baseVersion = version,
            state = PdfSidecarState.OK,
            preservedExtras = extras,
            updatedAt = updatedAt,
        )
    }

    fun decodeNotebookWrittenPages(rawJson: String): Set<Int> {
        val root = try {
            json.parseToJsonElement(rawJson).jsonObject
        } catch (_: Exception) {
            return emptySet()
        }
        val arr = root["writtenPages"] as? JsonArray ?: return emptySet()
        val out = LinkedHashSet<Int>()
        for (el in arr) {
            val page = el.jsonObject["page"]?.jsonPrimitive?.intOrNull
            if (page != null && page in 1..PdfAnnotationLimits.MAX_PAGES) {
                out.add(page)
            }
        }
        return out
    }

    fun decodeNotebookPageSaveVersion(rawJson: String): String? {
        val root = try {
            json.parseToJsonElement(rawJson).jsonObject
        } catch (_: Exception) {
            throw NativeNotesError.DecodingError("Could not decode ink page save response.")
        }
        if (root["ok"]?.jsonPrimitive?.contentOrNull != "true") {
            throw NativeNotesError.DecodingError("Ink page save returned ok=false.")
        }
        return root["version"]?.let { if (it is JsonNull) null else it.jsonPrimitive.contentOrNull }
    }
}

// ---- Deterministic Stroke + Tombstone LWW Conflict Merger ----

/**
 * Deterministic LWW merge for `409 version_conflict` resolution matching `mergeInkNotebookPages`
 * in `packages/protocol/src/ink-notebook.ts`:
 * - Unions strokes & tombstones by stroke `id`.
 * - Newer `updatedAt` / `deletedAt` timestamp wins; on exact timestamp tie, tombstone wins
 *   (matching server rules) and stroke ties break lexicographically by `(colorHex, widthPt, points.size)`.
 * - Preserves remote stickers and text boxes untouched.
 */
object PdfAnnotationConflictMerger {
    private sealed class Entry {
        abstract val id: String
        abstract val timestamp: String

        data class Live(val stroke: PdfVectorStroke) : Entry() {
            override val id: String get() = stroke.id
            override val timestamp: String get() = stroke.updatedAt
        }

        data class Deleted(val tombstone: PdfStrokeTombstone) : Entry() {
            override val id: String get() = tombstone.id
            override val timestamp: String get() = tombstone.deletedAt
        }
    }

    fun mergePages(
        local: PdfPageAnnotationData,
        remote: PdfPageAnnotationData,
        isNoteSidecar: Boolean = false,
    ): PdfPageAnnotationData {
        val merged = LinkedHashMap<String, Entry>()

        // Note Sidecar v1 stores one whole-annotation updatedAt (no per-stroke timestamps or
        // wire tombstones), so:
        // 1. A newer remote save touching another stroke stamps every surviving stroke with the
        //    newer file timestamp — local explicit erases must therefore win over remote strokes
        //    with the same ID instead of letting file-level updatedAt resurrect them.
        // 2. Because wire tombstones do not exist in Note Sidecar v1, merging a dirty local page
        //    against another device's deletion of an individual stroke can restore that stroke
        //    (whereas Ink Notebook v2 persists per-stroke tombstones on the wire).
        val localLiveIds = local.strokes.mapTo(HashSet(local.strokes.size)) { it.id }
        val localErasedIds = if (isNoteSidecar) {
            local.tombstones
                .asSequence()
                .map { it.id }
                .filterNot { it in localLiveIds }
                .toHashSet()
        } else {
            emptySet()
        }

        fun applyAll(strokes: List<PdfVectorStroke>, tombstones: List<PdfStrokeTombstone>) {
            for (s in strokes) {
                val cand = Entry.Live(s)
                val prev = merged[s.id]
                merged[s.id] = if (prev == null) cand else pickWinner(prev, cand)
            }
            for (t in tombstones) {
                val cand = Entry.Deleted(t)
                val prev = merged[t.id]
                merged[t.id] = if (prev == null) cand else pickWinner(prev, cand)
            }
        }

        val effectiveRemoteStrokes = if (localErasedIds.isEmpty()) {
            remote.strokes
        } else {
            remote.strokes.filterNot { it.id in localErasedIds }
        }
        applyAll(effectiveRemoteStrokes, remote.tombstones)
        applyAll(local.strokes, local.tombstones)

        val liveStrokes = merged.values
            .filterIsInstance<Entry.Live>()
            .map { it.stroke }
            .sortedWith(compareBy<PdfVectorStroke>({ it.createdAt }, { it.id }))
        val tombstones = merged.values
            .filterIsInstance<Entry.Deleted>()
            .map { it.tombstone }
            .sortedBy { it.id }

        return PdfPageAnnotationData(
            pageNumber = local.pageNumber,
            widthPt = if (remote.widthPt > 0.0) remote.widthPt else local.widthPt,
            heightPt = if (remote.heightPt > 0.0) remote.heightPt else local.heightPt,
            strokes = liveStrokes,
            tombstones = tombstones,
            baseVersion = remote.baseVersion,
            // Remote server is authoritative for whether a sidecar annotation still exists;
            // if the remote sidecar deleted it (null), never retain a stale local ID that would 404.
            sidecarAnnotationId = remote.sidecarAnnotationId,
            state = PdfSidecarState.OK,
            preservedExtras = remote.preservedExtras,
            updatedAt = maxTimestamp(local.updatedAt, remote.updatedAt),
        )
    }

    private fun pickWinner(a: Entry, b: Entry): Entry {
        val cmp = compareIso(a.timestamp, b.timestamp)
        if (cmp != 0) return if (cmp > 0) a else b
        if (a is Entry.Deleted && b is Entry.Deleted) return a
        if (a is Entry.Deleted) return a
        if (b is Entry.Deleted) return b
        val sa = (a as Entry.Live).stroke
        val sb = (b as Entry.Live).stroke
        val keyA = "${sa.colorHex}:${sa.widthPt}:${sa.points.size}"
        val keyB = "${sb.colorHex}:${sb.widthPt}:${sb.points.size}"
        return if (keyA >= keyB) a else b
    }

    private fun compareIso(a: String, b: String): Int {
        val ta = parseEpochMillis(a)
        val tb = parseEpochMillis(b)
        if (ta != null && tb != null && ta != tb) {
            return ta.compareTo(tb)
        }
        return a.compareTo(b)
    }

    private fun maxTimestamp(a: String, b: String): String =
        if (compareIso(a, b) >= 0) a else b

    private fun parseEpochMillis(iso: String): Long? = try {
        if (iso.isBlank()) null else Instant.parse(iso).toEpochMilli()
    } catch (_: Exception) {
        null
    }
}

// ---- Authenticated Same-Origin HTTP Request Builder & Client ----

object PdfAnnotationRequestBuilder {
    private val pdfHeader = byteArrayOf(0x25, 0x50, 0x44, 0x46, 0x2D) // %PDF-

    fun hasPdfMagicHeader(bytes: ByteArray): Boolean {
        if (bytes.size < pdfHeader.size) return false
        val scanLen = min(bytes.size, 1024)
        outer@ for (offset in 0..(scanLen - pdfHeader.size)) {
            for (i in pdfHeader.indices) {
                if (bytes[offset + i] != pdfHeader[i]) continue@outer
            }
            return true
        }
        return false
    }

    fun downloadPdfRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        pdfPath: String,
        cookieHeader: String,
    ): HttpRequest? {
        if (!OfflineNoteRequestValidator.isValidOpaqueId(vaultId)) return null
        val cleanPdf = NativeNotesPathPolicy.normalizeSafeVaultPath(pdfPath)
            ?.takeIf { PdfAnnotatorRequestValidator.isValidPdfPath(it) }
            ?: return null
        val (normalized, origin, guard) = resolveOrigin(baseUrlString) ?: return null
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val encVault = AttentionInboxRequestBuilder.encodeSegment(vaultId)
        val encPath = AttentionInboxRequestBuilder.encodeQueryValue(cleanPdf)
        val fullUrl = "$normalized$prefix/api/doc-workspaces/$encVault/files/download?path=$encPath&inline=1"
        if (!guard.isSameOriginNavigation(fullUrl)) return null
        return HttpRequest(
            url = fullUrl,
            method = "GET",
            headers = mapOf(
                "Accept" to "application/pdf",
                "Cache-Control" to "no-store",
                "Origin" to origin.serialized,
                "Cookie" to cookieHeader,
            ),
        )
    }

    fun readNoteDocumentRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        notePath: String,
        cookieHeader: String,
    ): HttpRequest? {
        if (!OfflineNoteRequestValidator.isValidOpaqueId(vaultId)) return null
        val cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(notePath) ?: return null
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val encVault = AttentionInboxRequestBuilder.encodeSegment(vaultId)
        val encPath = AttentionInboxRequestBuilder.encodeQueryValue(cleanPath)
        return AttentionInboxRequestBuilder.getRequest(
            baseUrlString = baseUrlString,
            path = "$prefix/api/notes/vaults/$encVault/note?path=$encPath",
            cookieHeader = cookieHeader,
        )
    }

    fun createCompanionNotebookRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        pdfPath: String,
        cookieHeader: String,
        customName: String? = null,
    ): HttpRequest? {
        if (!OfflineNoteRequestValidator.isValidOpaqueId(vaultId)) return null
        val cleanPdf = NativeNotesPathPolicy.normalizeSafeVaultPath(pdfPath)
            ?.takeIf { PdfAnnotatorRequestValidator.isValidPdfPath(it) }
            ?: return null
        val (normalized, origin, guard) = resolveOrigin(baseUrlString) ?: return null
        val dir = NativeNotesPathPolicy.parentDir(cleanPdf)
        val rawName = customName?.takeIf { it.isNotBlank() }
            ?: NativeNotesPathPolicy.baseName(cleanPdf).dropLast(4)
        val baseName = PdfAnnotatorRequestValidator.sanitizeNotebookBaseName(rawName)
        val body = buildJsonObject {
            put("kind", "pdf")
            put("name", baseName)
            if (dir.isNotEmpty()) put("dir", dir)
            put("existingPdfPath", cleanPdf)
        }.toString()
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val encVault = AttentionInboxRequestBuilder.encodeSegment(vaultId)
        val fullUrl = "$normalized$prefix/api/notes/vaults/$encVault/notebooks"
        if (!guard.isSameOriginNavigation(fullUrl)) return null
        return HttpRequest(
            url = fullUrl,
            method = "POST",
            headers = mapOf(
                "Content-Type" to "application/json",
                "Accept" to "application/json",
                "Cache-Control" to "no-store",
                "Origin" to origin.serialized,
                "Cookie" to cookieHeader,
            ),
            body = body.toByteArray(Charsets.UTF_8),
        )
    }

    fun listNotebookWrittenPagesRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        notebookPath: String,
        cookieHeader: String,
    ): HttpRequest? {
        if (!OfflineNoteRequestValidator.isValidOpaqueId(vaultId)) return null
        val cleanNb = NativeNotesPathPolicy.normalizeSafeVaultPath(notebookPath)
            ?.takeIf { PdfAnnotatorRequestValidator.isValidInkNotebookPath(it) }
            ?: return null
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val encVault = AttentionInboxRequestBuilder.encodeSegment(vaultId)
        val encPath = AttentionInboxRequestBuilder.encodeQueryValue(cleanNb)
        return AttentionInboxRequestBuilder.getRequest(
            baseUrlString = baseUrlString,
            path = "$prefix/api/notes/vaults/$encVault/notebooks/pages?path=$encPath",
            cookieHeader = cookieHeader,
        )
    }

    fun readNotebookPageRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        notebookPath: String,
        pageNumber: Int,
        cookieHeader: String,
    ): HttpRequest? {
        if (!OfflineNoteRequestValidator.isValidOpaqueId(vaultId)) return null
        if (pageNumber !in 1..PdfAnnotationLimits.MAX_PAGES) return null
        val cleanNb = NativeNotesPathPolicy.normalizeSafeVaultPath(notebookPath)
            ?.takeIf { PdfAnnotatorRequestValidator.isValidInkNotebookPath(it) }
            ?: return null
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val encVault = AttentionInboxRequestBuilder.encodeSegment(vaultId)
        val encPath = AttentionInboxRequestBuilder.encodeQueryValue(cleanNb)
        return AttentionInboxRequestBuilder.getRequest(
            baseUrlString = baseUrlString,
            path = "$prefix/api/notes/vaults/$encVault/notebooks/page?path=$encPath&page=$pageNumber",
            cookieHeader = cookieHeader,
        )
    }

    fun saveNotebookPageRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        encodedJsonBody: String,
        cookieHeader: String,
    ): HttpRequest? {
        if (!OfflineNoteRequestValidator.isValidOpaqueId(vaultId)) return null
        val (normalized, origin, guard) = resolveOrigin(baseUrlString) ?: return null
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val encVault = AttentionInboxRequestBuilder.encodeSegment(vaultId)
        val fullUrl = "$normalized$prefix/api/notes/vaults/$encVault/notebooks/page"
        if (!guard.isSameOriginNavigation(fullUrl)) return null
        return HttpRequest(
            url = fullUrl,
            method = "PUT",
            headers = mapOf(
                "Content-Type" to "application/json",
                "Accept" to "application/json",
                "Cache-Control" to "no-store",
                "Origin" to origin.serialized,
                "Cookie" to cookieHeader,
            ),
            body = encodedJsonBody.toByteArray(Charsets.UTF_8),
        )
    }

    fun createNoteSidecarInkRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        encodedJsonBody: String,
        cookieHeader: String,
    ): HttpRequest? {
        if (!OfflineNoteRequestValidator.isValidOpaqueId(vaultId)) return null
        val (normalized, origin, guard) = resolveOrigin(baseUrlString) ?: return null
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val encVault = AttentionInboxRequestBuilder.encodeSegment(vaultId)
        val fullUrl = "$normalized$prefix/api/notes/vaults/$encVault/annotations"
        if (!guard.isSameOriginNavigation(fullUrl)) return null
        return HttpRequest(
            url = fullUrl,
            method = "POST",
            headers = mapOf(
                "Content-Type" to "application/json",
                "Accept" to "application/json",
                "Cache-Control" to "no-store",
                "Origin" to origin.serialized,
                "Cookie" to cookieHeader,
            ),
            body = encodedJsonBody.toByteArray(Charsets.UTF_8),
        )
    }

    fun updateNoteSidecarInkRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        annotationId: String,
        encodedJsonBody: String,
        cookieHeader: String,
    ): HttpRequest? {
        if (!OfflineNoteRequestValidator.isValidOpaqueId(vaultId)) return null
        if (!OfflineNoteRequestValidator.isValidOpaqueId(annotationId)) return null
        val (normalized, origin, guard) = resolveOrigin(baseUrlString) ?: return null
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val encVault = AttentionInboxRequestBuilder.encodeSegment(vaultId)
        val encAnn = AttentionInboxRequestBuilder.encodeSegment(annotationId)
        val fullUrl = "$normalized$prefix/api/notes/vaults/$encVault/annotations/$encAnn"
        if (!guard.isSameOriginNavigation(fullUrl)) return null
        return HttpRequest(
            url = fullUrl,
            method = "PATCH",
            headers = mapOf(
                "Content-Type" to "application/json",
                "Accept" to "application/json",
                "Cache-Control" to "no-store",
                "Origin" to origin.serialized,
                "Cookie" to cookieHeader,
            ),
            body = encodedJsonBody.toByteArray(Charsets.UTF_8),
        )
    }

    private fun resolveOrigin(baseUrlString: String): Triple<String, Origin, OriginGuard>? {
        val normalized = try {
            ServerURLNormalizer.normalize(baseUrlString)
        } catch (_: ServerURLValidationError) {
            return null
        }
        val origin = Origin.fromUrlString(normalized) ?: return null
        val guard = OriginGuard.fromUrlString(normalized) ?: return null
        return Triple(normalized, origin, guard)
    }
}

sealed class PdfAnnotationSaveOutcome {
    data class Saved(
        val pageNumber: Int,
        val newVersion: String?,
        val annotationId: String? = null,
    ) : PdfAnnotationSaveOutcome()

    data class VersionConflict(
        val pageNumber: Int,
        val currentServerVersion: String?,
        val message: String,
    ) : PdfAnnotationSaveOutcome()

    data class ReadOnlyInvalidSidecar(val pageNumber: Int, val message: String) : PdfAnnotationSaveOutcome()
    data class TooLarge(val pageNumber: Int, val message: String) : PdfAnnotationSaveOutcome()
    data object Unauthorized : PdfAnnotationSaveOutcome()
    data object DeniedWhileLocked : PdfAnnotationSaveOutcome()
    data class Failed(val pageNumber: Int, val message: String) : PdfAnnotationSaveOutcome()
}

interface PdfAnnotationService {
    suspend fun downloadPdfBytes(
        profile: ServerProfile,
        vaultId: String,
        pdfPath: String,
        hostId: String?,
    ): ByteArray

    suspend fun resolveOrCreateCompanionNotebook(
        profile: ServerProfile,
        vaultId: String,
        pdfPath: String,
        hostId: String?,
    ): String

    suspend fun loadNotebookManifest(
        profile: ServerProfile,
        vaultId: String,
        notebookPath: String,
        hostId: String?,
    ): InkNotebookPdfManifest?

    suspend fun listNotebookWrittenPages(
        profile: ServerProfile,
        vaultId: String,
        notebookPath: String,
        hostId: String?,
    ): Set<Int>

    suspend fun readNotebookPage(
        profile: ServerProfile,
        vaultId: String,
        notebookPath: String,
        pageNumber: Int,
        fallbackWidthPt: Double,
        fallbackHeightPt: Double,
        hostId: String?,
    ): PdfPageAnnotationData

    suspend fun saveNotebookPage(
        profile: ServerProfile,
        vaultId: String,
        notebookPath: String,
        pageData: PdfPageAnnotationData,
        baseVersion: String?,
        hostId: String?,
    ): PdfAnnotationSaveOutcome

    suspend fun listNoteSidecarAnnotations(
        profile: ServerProfile,
        vaultId: String,
        notePath: String,
        pdfPath: String,
        hostId: String?,
    ): PdfAnnotationSidecarCodec.DecodedNoteSidecar

    suspend fun saveNoteSidecarPage(
        profile: ServerProfile,
        vaultId: String,
        notePath: String,
        pdfPath: String,
        pageData: PdfPageAnnotationData,
        baseVersion: String?,
        hostId: String?,
    ): PdfAnnotationSaveOutcome
}

@Serializable
private data class PdfSidecarErrorEnvelopeDto(
    val error: Inner? = null,
) {
    @Serializable
    data class Inner(
        val code: String? = null,
        val message: String? = null,
        val currentVersion: String? = null,
        val details: Details? = null,
    )

    @Serializable
    data class Details(
        val currentVersion: String? = null,
    )
}

/** Authenticated, same-origin HTTP client for PDF downloads and Notes ink/annotation sidecars. */
class PdfAnnotationClient(
    private val transport: HttpTransport,
    private val cookieHeaderProvider: (Origin) -> String?,
) : PdfAnnotationService {
    private val json = Json { ignoreUnknownKeys = true }

    override suspend fun downloadPdfBytes(
        profile: ServerProfile,
        vaultId: String,
        pdfPath: String,
        hostId: String?,
    ): ByteArray {
        val (guard, cookie) = authContext(profile)
        val req = PdfAnnotationRequestBuilder.downloadPdfRequest(
            baseUrlString = profile.urlString,
            hostId = hostId,
            vaultId = vaultId,
            pdfPath = pdfPath,
            cookieHeader = cookie,
        ) ?: throw NativeNotesError.ForbiddenPath(pdfPath)

        val resp = perform(req, guard)
        if (resp.statusCode == 401 || resp.statusCode == 403) throw NativeNotesError.Unauthorized
        if (resp.statusCode !in 200..299) {
            throw NativeNotesError.ServerError(resp.statusCode, "Could not download PDF (HTTP ${resp.statusCode}).")
        }
        if (resp.body.size > PdfAnnotationLimits.MAX_PDF_BYTES) {
            throw NativeNotesError.ServerError(413, "PDF exceeds 50 MiB limit.")
        }
        if (!PdfAnnotationRequestBuilder.hasPdfMagicHeader(resp.body)) {
            throw NativeNotesError.DecodingError("Downloaded file is not a valid PDF document.")
        }
        return resp.body
    }

    override suspend fun resolveOrCreateCompanionNotebook(
        profile: ServerProfile,
        vaultId: String,
        pdfPath: String,
        hostId: String?,
    ): String {
        val cleanPdf = NativeNotesPathPolicy.normalizeSafeVaultPath(pdfPath)
            ?.takeIf { PdfAnnotatorRequestValidator.isValidPdfPath(it) }
            ?: throw NativeNotesError.ForbiddenPath(pdfPath)

        val (guard, cookie) = authContext(profile)

        for (attempt in 0 until MAX_COMPANION_DISAMBIGUATION_ATTEMPTS) {
            val (candidateName, candidatePath) = PdfAnnotatorRequestValidator.companionNotebookCandidate(
                pdfPath = cleanPdf,
                suffixIndex = attempt,
            ) ?: throw NativeNotesError.ForbiddenPath(cleanPdf)

            // 1. Check if this exact sanitized candidate already exists and backs the same PDF.
            val existingManifest = try {
                loadNotebookManifest(profile, vaultId, candidatePath, hostId)
            } catch (err: NativeNotesError.Unauthorized) {
                throw err
            } catch (_: Exception) {
                null
            }
            if (existingManifest != null && existingManifest.pdfRelPath == cleanPdf) {
                return candidatePath
            }

            // 2. Otherwise attempt creation under this candidate name.
            val req = PdfAnnotationRequestBuilder.createCompanionNotebookRequest(
                baseUrlString = profile.urlString,
                hostId = hostId,
                vaultId = vaultId,
                pdfPath = cleanPdf,
                cookieHeader = cookie,
                customName = candidateName,
            ) ?: throw NativeNotesError.ForbiddenPath(cleanPdf)

            val resp = perform(req, guard)
            if (resp.statusCode == 401 || resp.statusCode == 403) throw NativeNotesError.Unauthorized
            val bodyStr = resp.body.toString(Charsets.UTF_8)
            if (resp.statusCode == 409) {
                // Re-read the manifest at the sanitized candidate path and ONLY reuse it if it
                // is genuinely a PDF notebook backed by this exact PDF. Otherwise (paper notebook,
                // different PDF, or missing/corrupt manifest), try a disambiguated suffix instead
                // of clobbering an unrelated notebook.
                val conflictManifest = try {
                    loadNotebookManifest(profile, vaultId, candidatePath, hostId)
                } catch (err: NativeNotesError.Unauthorized) {
                    throw err
                } catch (_: Exception) {
                    null
                }
                if (conflictManifest != null && conflictManifest.pdfRelPath == cleanPdf) {
                    return candidatePath
                }
                continue
            }
            if (resp.statusCode !in 200..299) {
                val env = parseError(bodyStr)
                throw NativeNotesError.ServerError(
                    resp.statusCode,
                    env?.error?.message ?: "Could not initialize PDF ink notebook (HTTP ${resp.statusCode}).",
                )
            }
            val parsedPath = try {
                json.parseToJsonElement(bodyStr).jsonObject["notebook"]
                    ?.jsonObject?.get("path")?.jsonPrimitive?.contentOrNull
            } catch (_: Exception) {
                null
            }
            val resolved = parsedPath?.let { NativeNotesPathPolicy.normalizeSafeVaultPath(it) } ?: candidatePath
            if (!PdfAnnotatorRequestValidator.isValidInkNotebookPath(resolved)) {
                throw NativeNotesError.DecodingError("Server returned an invalid companion notebook path.")
            }
            return resolved
        }

        throw NativeNotesError.ServerError(
            409,
            "Could not create a companion PDF ink notebook because existing notebooks conflict with the filename.",
        )
    }

    private companion object {
        private const val MAX_COMPANION_DISAMBIGUATION_ATTEMPTS: Int = 10
    }

    override suspend fun loadNotebookManifest(
        profile: ServerProfile,
        vaultId: String,
        notebookPath: String,
        hostId: String?,
    ): InkNotebookPdfManifest? {
        val (guard, cookie) = authContext(profile)
        val req = PdfAnnotationRequestBuilder.readNoteDocumentRequest(
            baseUrlString = profile.urlString,
            hostId = hostId,
            vaultId = vaultId,
            notePath = notebookPath,
            cookieHeader = cookie,
        ) ?: throw NativeNotesError.ForbiddenPath(notebookPath)

        val resp = perform(req, guard)
        if (resp.statusCode == 401 || resp.statusCode == 403) throw NativeNotesError.Unauthorized
        if (resp.statusCode == 404) return null
        if (resp.statusCode !in 200..299) {
            throw NativeNotesError.ServerError(resp.statusCode, "Could not load ink notebook manifest.")
        }
        val content = try {
            json.parseToJsonElement(resp.body.toString(Charsets.UTF_8))
                .jsonObject["content"]?.jsonPrimitive?.contentOrNull
        } catch (_: Exception) {
            null
        } ?: return null
        return InkNotebookManifestParser.parsePdfManifest(content, notebookPath)
    }

    override suspend fun listNotebookWrittenPages(
        profile: ServerProfile,
        vaultId: String,
        notebookPath: String,
        hostId: String?,
    ): Set<Int> {
        val (guard, cookie) = authContext(profile)
        val req = PdfAnnotationRequestBuilder.listNotebookWrittenPagesRequest(
            baseUrlString = profile.urlString,
            hostId = hostId,
            vaultId = vaultId,
            notebookPath = notebookPath,
            cookieHeader = cookie,
        ) ?: throw NativeNotesError.ForbiddenPath(notebookPath)
        val resp = perform(req, guard)
        if (resp.statusCode == 401 || resp.statusCode == 403) throw NativeNotesError.Unauthorized
        if (resp.statusCode == 404) return emptySet()
        if (resp.statusCode !in 200..299) return emptySet()
        return PdfAnnotationSidecarCodec.decodeNotebookWrittenPages(resp.body.toString(Charsets.UTF_8))
    }

    override suspend fun readNotebookPage(
        profile: ServerProfile,
        vaultId: String,
        notebookPath: String,
        pageNumber: Int,
        fallbackWidthPt: Double,
        fallbackHeightPt: Double,
        hostId: String?,
    ): PdfPageAnnotationData {
        val (guard, cookie) = authContext(profile)
        val req = PdfAnnotationRequestBuilder.readNotebookPageRequest(
            baseUrlString = profile.urlString,
            hostId = hostId,
            vaultId = vaultId,
            notebookPath = notebookPath,
            pageNumber = pageNumber,
            cookieHeader = cookie,
        ) ?: throw NativeNotesError.ForbiddenPath(notebookPath)

        val resp = perform(req, guard)
        if (resp.statusCode == 401 || resp.statusCode == 403) throw NativeNotesError.Unauthorized
        if (resp.statusCode !in 200..299) {
            throw NativeNotesError.ServerError(resp.statusCode, "Could not load page $pageNumber annotations.")
        }
        return PdfAnnotationSidecarCodec.decodeNotebookPageReadResponse(
            rawJson = resp.body.toString(Charsets.UTF_8),
            fallbackWidthPt = fallbackWidthPt,
            fallbackHeightPt = fallbackHeightPt,
        )
    }

    override suspend fun saveNotebookPage(
        profile: ServerProfile,
        vaultId: String,
        notebookPath: String,
        pageData: PdfPageAnnotationData,
        baseVersion: String?,
        hostId: String?,
    ): PdfAnnotationSaveOutcome {
        val encoded = PdfAnnotationSidecarCodec.encodeNotebookPageSaveBody(
            notebookPath = notebookPath,
            pageData = pageData,
            baseVersion = baseVersion,
        )
        val bodyJson = when (encoded) {
            is PdfSidecarEncodeResult.Ok -> encoded.jsonBody
            is PdfSidecarEncodeResult.TooLarge -> return PdfAnnotationSaveOutcome.TooLarge(
                pageData.pageNumber,
                "Page ${pageData.pageNumber} ink exceeds the 2 MiB server limit.",
            )

            is PdfSidecarEncodeResult.Invalid -> return PdfAnnotationSaveOutcome.Failed(
                pageData.pageNumber,
                encoded.message,
            )
        }
        return runMutation(pageData.pageNumber) {
            val (guard, cookie) = authContext(profile)
            val req = PdfAnnotationRequestBuilder.saveNotebookPageRequest(
                baseUrlString = profile.urlString,
                hostId = hostId,
                vaultId = vaultId,
                encodedJsonBody = bodyJson,
                cookieHeader = cookie,
            ) ?: return@runMutation PdfAnnotationSaveOutcome.Failed(pageData.pageNumber, "Invalid save request.")
            val resp = perform(req, guard)
            val respStr = resp.body.toString(Charsets.UTF_8)
            mapMutationError(pageData.pageNumber, resp.statusCode, respStr)?.let { return@runMutation it }
            val newVersion = PdfAnnotationSidecarCodec.decodeNotebookPageSaveVersion(respStr)
            PdfAnnotationSaveOutcome.Saved(pageNumber = pageData.pageNumber, newVersion = newVersion)
        }
    }

    override suspend fun listNoteSidecarAnnotations(
        profile: ServerProfile,
        vaultId: String,
        notePath: String,
        pdfPath: String,
        hostId: String?,
    ): PdfAnnotationSidecarCodec.DecodedNoteSidecar {
        val (guard, cookie) = authContext(profile)
        val req = NativeAnnotationsRequestBuilder.listForNoteRequest(
            baseUrlString = profile.urlString,
            hostId = hostId,
            vaultId = vaultId,
            path = notePath,
            cookieHeader = cookie,
        ) ?: throw NativeNotesError.ForbiddenPath(notePath)

        val resp = perform(req, guard)
        if (resp.statusCode == 401 || resp.statusCode == 403) throw NativeNotesError.Unauthorized
        if (resp.statusCode !in 200..299) {
            throw NativeNotesError.ServerError(resp.statusCode, "Could not load note annotation sidecar.")
        }
        return PdfAnnotationSidecarCodec.decodeNoteSidecarList(resp.body.toString(Charsets.UTF_8), pdfPath)
    }

    override suspend fun saveNoteSidecarPage(
        profile: ServerProfile,
        vaultId: String,
        notePath: String,
        pdfPath: String,
        pageData: PdfPageAnnotationData,
        baseVersion: String?,
        hostId: String?,
    ): PdfAnnotationSaveOutcome {
        val pageMetrics = PdfPageMetrics(
            pageNumber = pageData.pageNumber,
            widthPt = pageData.widthPt,
            heightPt = pageData.heightPt,
        )
        return runMutation(pageData.pageNumber) {
            val (guard, cookie) = authContext(profile)
            val existingAnnId = pageData.sidecarAnnotationId

            // If all strokes on this page were erased and an annotation exists, tombstone-delete it.
            if (pageData.strokes.isEmpty()) {
                if (existingAnnId == null || baseVersion == null) {
                    return@runMutation PdfAnnotationSaveOutcome.Saved(pageData.pageNumber, baseVersion, null)
                }
                val delReq = NativeAnnotationsRequestBuilder.deleteRequest(
                    baseUrlString = profile.urlString,
                    hostId = hostId,
                    vaultId = vaultId,
                    annotationId = existingAnnId,
                    path = notePath,
                    baseVersion = baseVersion,
                    cookieHeader = cookie,
                ) ?: return@runMutation PdfAnnotationSaveOutcome.Failed(pageData.pageNumber, "Invalid delete request.")
                val resp = perform(delReq, guard)
                val respStr = resp.body.toString(Charsets.UTF_8)
                mapMutationError(pageData.pageNumber, resp.statusCode, respStr)?.let { return@runMutation it }
                val (_, newVer) = NativeAnnotationsDecoder.decodeDeleteResponse(respStr)
                return@runMutation PdfAnnotationSaveOutcome.Saved(pageData.pageNumber, newVer, null)
            }

            val req = if (existingAnnId != null && baseVersion != null) {
                val encoded = PdfAnnotationSidecarCodec.encodeNoteSidecarUpdateBody(
                    notePath = notePath,
                    page = pageMetrics,
                    baseVersion = baseVersion,
                    strokes = pageData.strokes,
                )
                val bodyJson = when (encoded) {
                    is PdfSidecarEncodeResult.Ok -> encoded.jsonBody
                    is PdfSidecarEncodeResult.TooLarge -> return@runMutation PdfAnnotationSaveOutcome.TooLarge(
                        pageData.pageNumber,
                        "Page ${pageData.pageNumber} ink exceeds the 100 KB annotation sidecar limit.",
                    )

                    is PdfSidecarEncodeResult.Invalid -> return@runMutation PdfAnnotationSaveOutcome.Failed(
                        pageData.pageNumber,
                        encoded.message,
                    )
                }
                PdfAnnotationRequestBuilder.updateNoteSidecarInkRequest(
                    baseUrlString = profile.urlString,
                    hostId = hostId,
                    vaultId = vaultId,
                    annotationId = existingAnnId,
                    encodedJsonBody = bodyJson,
                    cookieHeader = cookie,
                )
            } else {
                val encoded = PdfAnnotationSidecarCodec.encodeNoteSidecarCreateBody(
                    notePath = notePath,
                    pdfPath = pdfPath,
                    page = pageMetrics,
                    baseVersion = baseVersion,
                    strokes = pageData.strokes,
                )
                val bodyJson = when (encoded) {
                    is PdfSidecarEncodeResult.Ok -> encoded.jsonBody
                    is PdfSidecarEncodeResult.TooLarge -> return@runMutation PdfAnnotationSaveOutcome.TooLarge(
                        pageData.pageNumber,
                        "Page ${pageData.pageNumber} ink exceeds the 100 KB annotation sidecar limit.",
                    )

                    is PdfSidecarEncodeResult.Invalid -> return@runMutation PdfAnnotationSaveOutcome.Failed(
                        pageData.pageNumber,
                        encoded.message,
                    )
                }
                PdfAnnotationRequestBuilder.createNoteSidecarInkRequest(
                    baseUrlString = profile.urlString,
                    hostId = hostId,
                    vaultId = vaultId,
                    encodedJsonBody = bodyJson,
                    cookieHeader = cookie,
                )
            } ?: return@runMutation PdfAnnotationSaveOutcome.Failed(pageData.pageNumber, "Invalid sidecar request.")

            val resp = perform(req, guard)
            val respStr = resp.body.toString(Charsets.UTF_8)
            mapMutationError(pageData.pageNumber, resp.statusCode, respStr)?.let { return@runMutation it }
            val (annId, newVersion) = PdfAnnotationSidecarCodec.decodeNoteSidecarMutationResult(respStr)
            PdfAnnotationSaveOutcome.Saved(
                pageNumber = pageData.pageNumber,
                newVersion = newVersion,
                annotationId = annId,
            )
        }
    }

    private fun mapMutationError(
        pageNumber: Int,
        statusCode: Int,
        bodyStr: String,
    ): PdfAnnotationSaveOutcome? {
        if (statusCode == 401 || statusCode == 403) return PdfAnnotationSaveOutcome.Unauthorized
        if (statusCode == 413) {
            return PdfAnnotationSaveOutcome.TooLarge(pageNumber, "Page $pageNumber strokes exceed the server size cap.")
        }
        if (statusCode == 409) {
            val env = parseError(bodyStr)
            val code = env?.error?.code
            val msg = env?.error?.message ?: "Annotations changed on the server since last load."
            if (code == "invalid_sidecar") {
                return PdfAnnotationSaveOutcome.ReadOnlyInvalidSidecar(pageNumber, msg)
            }
            return PdfAnnotationSaveOutcome.VersionConflict(
                pageNumber = pageNumber,
                currentServerVersion = env?.error?.currentVersion ?: env?.error?.details?.currentVersion,
                message = msg,
            )
        }
        if (statusCode !in 200..299) {
            val env = parseError(bodyStr)
            return PdfAnnotationSaveOutcome.Failed(
                pageNumber,
                env?.error?.message ?: "Could not save annotations (HTTP $statusCode).",
            )
        }
        return null
    }

    private suspend fun runMutation(
        pageNumber: Int,
        block: suspend () -> PdfAnnotationSaveOutcome,
    ): PdfAnnotationSaveOutcome = try {
        block()
    } catch (err: CancellationException) {
        throw err
    } catch (_: NativeNotesError.Unauthorized) {
        PdfAnnotationSaveOutcome.Unauthorized
    } catch (err: NativeNotesError) {
        PdfAnnotationSaveOutcome.Failed(pageNumber, err.userMessage)
    } catch (_: Exception) {
        PdfAnnotationSaveOutcome.Failed(pageNumber, "Could not save PDF annotations.")
    }

    private fun authContext(profile: ServerProfile): Pair<OriginGuard, String> {
        val origin = Origin.fromUrlString(profile.urlString) ?: throw NativeNotesError.NotConfigured
        val guard = OriginGuard.fromUrlString(profile.urlString) ?: throw NativeNotesError.NotConfigured
        val cookie = PushCookieFilter.extractSessionCookieHeader(cookieHeaderProvider(origin))
            ?: throw NativeNotesError.Unauthorized
        return guard to cookie
    }

    private suspend fun perform(request: HttpRequest, originGuard: OriginGuard): HttpResponse {
        var current = request
        var redirects = 0
        while (true) {
            val response = try {
                transport.execute(current)
            } catch (err: CancellationException) {
                throw err
            } catch (_: SocketTimeoutException) {
                throw NativeNotesError.Offline("Request timed out.")
            } catch (_: UnknownHostException) {
                throw NativeNotesError.Offline("Server host could not be reached.")
            } catch (_: IOException) {
                throw NativeNotesError.Offline("Could not reach server.")
            }
            if (SameOriginRedirectPolicy.isRedirectStatus(response.statusCode)) {
                if (redirects >= 5) throw NativeNotesError.Offline("Too many redirects.")
                when (
                    val decision = SameOriginRedirectPolicy.evaluateRedirect(
                        currentUrl = current.url,
                        locationHeader = response.headerIgnoreCase("Location"),
                        originGuard = originGuard,
                    )
                ) {
                    is RedirectDecision.AllowSameOrigin -> {
                        current = current.copy(url = decision.resolvedUrl)
                        redirects += 1
                        continue
                    }

                    is RedirectDecision.RefuseCrossOrigin -> throw NativeNotesError.CrossOriginRedirectRefused
                    RedirectDecision.InvalidLocation -> throw NativeNotesError.Offline("Invalid redirect location.")
                }
            }
            return response
        }
    }

    private fun parseError(rawJson: String): PdfSidecarErrorEnvelopeDto? = try {
        json.decodeFromString<PdfSidecarErrorEnvelopeDto>(rawJson)
    } catch (_: Exception) {
        null
    }
}

// ---- Strictly In-Memory PDF Annotation Store ----

data class PdfAnnotationConflictState(
    val pageNumber: Int,
    val message: String,
    val serverVersion: String? = null,
)

data class PdfAnnotationUiState(
    val isLocked: Boolean = false,
    val isLoading: Boolean = false,
    val target: PdfAnnotationPersistenceTarget? = null,
    val title: String = "",
    val pageCount: Int = 0,
    val activePageNumber: Int = 1,
    val hiddenPages: Set<Int> = emptySet(),
    val pages: Map<Int, PdfPageAnnotationData> = emptyMap(),
    val dirtyPages: Set<Int> = emptySet(),
    val savedPages: Set<Int> = emptySet(),
    val mutationRevision: Long = 0L,
    val isSaving: Boolean = false,
    val sidecarVersion: String? = null,
    val sidecarReadOnlyError: String? = null,
    val conflict: PdfAnnotationConflictState? = null,
    val errorMessage: String? = null,
    val statusMessage: String? = null,
    val canUndoActivePage: Boolean = false,
    val canRedoActivePage: Boolean = false,
) {
    val totalStrokeCount: Int
        get() = pages.values.sumOf { it.strokes.size }
}

/**
 * Pure-JVM, strictly in-memory state store coordinating multi-page PDF annotations across
 * both PocketAgent persistence backends (`InkNotebook` page-NNNN.json and `NoteSidecar`
 * `.annotations/`), enforcing serialized mutex-guarded saves, per-page revision tracking so
 * in-flight strokes are never lost, store-owned non-restarting autosave, `baseVersion`
 * conflict awareness, per-page undo/redo, and immediate RAM wipes on App Lock, logout,
 * server switch, or server delete.
 */
class PdfAnnotationStore(
    private val service: PdfAnnotationService,
    initialLocked: Boolean = false,
    private val nowProvider: () -> Long = { System.currentTimeMillis() },
    autosaveScope: CoroutineScope? = null,
) {
    private val stateLock = Any()
    private val saveMutex = Mutex()
    private val ownedScope: CoroutineScope? = if (autosaveScope == null) {
        CoroutineScope(SupervisorJob() + Dispatchers.IO)
    } else {
        null
    }
    private val effectiveAutosaveScope: CoroutineScope = autosaveScope ?: ownedScope!!

    private val _state = MutableStateFlow(PdfAnnotationUiState(isLocked = initialLocked))
    val state: StateFlow<PdfAnnotationUiState> = _state.asStateFlow()

    val currentState: PdfAnnotationUiState
        get() = _state.value

    var onUnauthorized: (() -> Unit)? = null

    private var stateGeneration: Long = 0L
    private var isLocked: Boolean = initialLocked
    private var globalMutationRevision: Long = 0L
    private val pageRevisions = HashMap<Int, Long>()
    private val historyByPage = HashMap<Int, NativeInkHistoryStack<Pair<List<PdfVectorStroke>, List<PdfStrokeTombstone>>>>()
    private val knownPersistedStrokeIdsByPage = HashMap<Int, MutableSet<String>>()
    private var autosaveTimerJob: Job? = null
    private val activeSaveJobs = LinkedHashSet<Job>()

    private sealed class RemoteFetchResult {
        data class NotebookPage(val page: PdfPageAnnotationData) : RemoteFetchResult()
        data class NoteSidecarFull(val decoded: PdfAnnotationSidecarCodec.DecodedNoteSidecar) : RemoteFetchResult()
    }

    private enum class PrimaryConflictStrategy {
        MERGE,
        RELOAD,
        KEEP_MINE,
    }

    fun setLocked(locked: Boolean) {
        synchronized(stateLock) {
            isLocked = locked
            if (locked) {
                wipeAllLocked(locked = true)
            } else {
                _state.value = _state.value.copy(isLocked = false)
            }
        }
    }

    fun setAuthenticated(authenticated: Boolean) {
        if (!authenticated) {
            synchronized(stateLock) { wipeAllLocked(locked = isLocked) }
        }
    }

    fun handleServerSwitched() = synchronized(stateLock) { wipeAllLocked(locked = isLocked) }
    fun handleServerDeleted() = synchronized(stateLock) { wipeAllLocked(locked = isLocked) }
    fun closeSession() = synchronized(stateLock) { wipeAllLocked(locked = isLocked) }

    /**
     * Schedules a debounced autosave on the store's own non-restarting coroutine scope.
     * Cancels ONLY a pending debounce timer — NEVER an already in-flight network save — so
     * drawing on a second page while page 1 is saving cannot cancel page 1's request or leave
     * `isSaving` stuck true.
     */
    fun scheduleAutosave(
        profile: ServerProfile,
        debounceMs: Long = DEFAULT_AUTOSAVE_DEBOUNCE_MS,
    ) {
        val gen: Long
        synchronized(stateLock) {
            autosaveTimerJob?.cancel()
            autosaveTimerJob = null
            val st = _state.value
            if (isLocked ||
                st.dirtyPages.isEmpty() ||
                st.conflict != null ||
                st.sidecarReadOnlyError != null ||
                st.target == null
            ) {
                return
            }
            gen = stateGeneration
            autosaveTimerJob = effectiveAutosaveScope.launch {
                if (debounceMs > 0L) {
                    delay(debounceMs)
                }
                val shouldRun = synchronized(stateLock) {
                    gen == stateGeneration &&
                        !isLocked &&
                        _state.value.conflict == null &&
                        _state.value.sidecarReadOnlyError == null &&
                        _state.value.dirtyPages.isNotEmpty()
                }
                if (!shouldRun) return@launch
                launchSerializedSaveJob(profile, gen)
            }
        }
    }

    private fun launchSerializedSaveJob(profile: ServerProfile, gen: Long) {
        synchronized(stateLock) {
            if (gen != stateGeneration || isLocked) return
            val job = effectiveAutosaveScope.launch {
                saveAllDirtyPages(profile)
            }
            activeSaveJobs.add(job)
            job.invokeOnCompletion {
                synchronized(stateLock) {
                    activeSaveJobs.remove(job)
                }
            }
        }
    }

    /**
     * Opens a PDF annotation session, resolving and verifying the persistence target (either
     * explicit `InkNotebook` verified against its `.ink.md` manifest, explicit `NoteSidecar`,
     * or auto-creating a companion `.ink.md` for a standalone vault `.pdf`), and loads existing
     * annotations for [pageMetrics].
     */
    suspend fun openSession(
        profile: ServerProfile,
        request: PdfAnnotatorOpenRequest,
        pageMetrics: List<PdfPageMetrics>,
    ): Boolean {
        val gen: Long
        val displayTitle = request.title ?: NativeNotesPathPolicy.baseName(request.pdfPath)
        val clampedInitial = request.initialPage.coerceIn(1, max(1, pageMetrics.size))
        synchronized(stateLock) {
            if (!AppLockPolicy.allowsPdfAnnotatorPresentation(isLocked) ||
                !AppLockPolicy.allowsPdfAnnotatorNetworkActivity(isLocked)
            ) {
                wipeAllLocked(locked = true)
                return false
            }
            cancelAutosaveJobsLocked()
            gen = ++stateGeneration
            historyByPage.clear()
            knownPersistedStrokeIdsByPage.clear()
            pageRevisions.clear()
            globalMutationRevision = 0L
            _state.value = PdfAnnotationUiState(
                isLocked = false,
                isLoading = true,
                title = displayTitle,
                pageCount = pageMetrics.size,
                activePageNumber = clampedInitial,
            )
        }

        return try {
            val explicitTarget = request.explicitTarget()
            val resolvedTarget = explicitTarget ?: run {
                val nbPath = service.resolveOrCreateCompanionNotebook(
                    profile = profile,
                    vaultId = request.vaultId,
                    pdfPath = request.pdfPath,
                    hostId = request.hostId,
                )
                PdfAnnotationPersistenceTarget.InkNotebook(
                    vaultId = request.vaultId,
                    notebookPath = nbPath,
                    pdfPath = request.pdfPath,
                    hostId = request.hostId,
                )
            }
            if (!isGenerationLive(gen)) return false

            val initialPages = LinkedHashMap<Int, PdfPageAnnotationData>()
            for (pm in pageMetrics) {
                initialPages[pm.pageNumber] = PdfPageAnnotationData(
                    pageNumber = pm.pageNumber,
                    widthPt = pm.widthPt,
                    heightPt = pm.heightPt,
                )
            }

            var sidecarVer: String? = null
            var readOnlyErr: String? = null
            var hiddenPages: Set<Int> = emptySet()

            when (resolvedTarget) {
                is PdfAnnotationPersistenceTarget.NoteSidecar -> {
                    val decoded = service.listNoteSidecarAnnotations(
                        profile = profile,
                        vaultId = resolvedTarget.vaultId,
                        notePath = resolvedTarget.notePath,
                        pdfPath = resolvedTarget.pdfPath,
                        hostId = resolvedTarget.hostId,
                    )
                    if (!isGenerationLive(gen)) return false
                    sidecarVer = decoded.version
                    if (decoded.state == PdfSidecarState.INVALID) {
                        readOnlyErr = decoded.error ?: "Annotation sidecar is invalid; opened read-only."
                    } else {
                        for ((pageNum, loaded) in decoded.pagesByNumber) {
                            val pm = pageMetrics.firstOrNull { it.pageNumber == pageNum }
                            initialPages[pageNum] = loaded.copy(
                                widthPt = pm?.widthPt ?: loaded.widthPt,
                                heightPt = pm?.heightPt ?: loaded.heightPt,
                                baseVersion = decoded.version,
                            )
                        }
                    }
                }

                is PdfAnnotationPersistenceTarget.InkNotebook -> {
                    val manifest = service.loadNotebookManifest(
                        profile = profile,
                        vaultId = resolvedTarget.vaultId,
                        notebookPath = resolvedTarget.notebookPath,
                        hostId = resolvedTarget.hostId,
                    )
                    if (!isGenerationLive(gen)) return false

                    // Never allow saving strokes into a paper notebook or a notebook backed by
                    // a different PDF. Explicit notebookPath targets MUST have a verified matching
                    // PDF manifest; companion notebooks with a readable manifest must also match.
                    if (explicitTarget != null) {
                        if (manifest == null || manifest.pdfRelPath != resolvedTarget.pdfPath) {
                            synchronized(stateLock) {
                                if (gen == stateGeneration && !isLocked) {
                                    _state.value = _state.value.copy(
                                        isLoading = false,
                                        target = null,
                                        errorMessage = "Selected ink notebook does not match this PDF.",
                                    )
                                }
                            }
                            return false
                        }
                    } else if (manifest != null && manifest.pdfRelPath != resolvedTarget.pdfPath) {
                        synchronized(stateLock) {
                            if (gen == stateGeneration && !isLocked) {
                                _state.value = _state.value.copy(
                                    isLoading = false,
                                    target = null,
                                    errorMessage = "Companion ink notebook points to a different PDF.",
                                )
                            }
                        }
                        return false
                    }
                    hiddenPages = manifest?.hiddenPages.orEmpty()

                    val written = service.listNotebookWrittenPages(
                        profile = profile,
                        vaultId = resolvedTarget.vaultId,
                        notebookPath = resolvedTarget.notebookPath,
                        hostId = resolvedTarget.hostId,
                    )
                    if (!isGenerationLive(gen)) return false
                    // Load written pages eagerly (bounded; sparse storage means only annotated pages exist)
                    for (pageNum in written.sorted()) {
                        if (!isGenerationLive(gen)) return false
                        val pm = pageMetrics.firstOrNull { it.pageNumber == pageNum }
                        val loaded = service.readNotebookPage(
                            profile = profile,
                            vaultId = resolvedTarget.vaultId,
                            notebookPath = resolvedTarget.notebookPath,
                            pageNumber = pageNum,
                            fallbackWidthPt = pm?.widthPt ?: 612.0,
                            fallbackHeightPt = pm?.heightPt ?: 792.0,
                            hostId = resolvedTarget.hostId,
                        )
                        if (!isGenerationLive(gen)) return false
                        initialPages[pageNum] = loaded.copy(
                            widthPt = pm?.widthPt ?: loaded.widthPt,
                            heightPt = pm?.heightPt ?: loaded.heightPt,
                        )
                    }
                }
            }

            val visibleInitial = if (clampedInitial !in hiddenPages) {
                clampedInitial
            } else {
                pageMetrics.firstOrNull { it.pageNumber !in hiddenPages }?.pageNumber ?: clampedInitial
            }

            synchronized(stateLock) {
                if (gen != stateGeneration || isLocked) return false
                for ((pageNum, pageData) in initialPages) {
                    val stack = NativeInkHistoryStack<Pair<List<PdfVectorStroke>, List<PdfStrokeTombstone>>>(
                        maxSteps = PdfAnnotationLimits.MAX_UNDO_STEPS,
                    )
                    stack.resetBaseline(listOf(pageData.strokes to pageData.tombstones))
                    historyByPage[pageNum] = stack
                    knownPersistedStrokeIdsByPage[pageNum] = pageData.strokes.mapTo(LinkedHashSet()) { it.id }
                    pageRevisions[pageNum] = 0L
                }

                _state.value = PdfAnnotationUiState(
                    isLocked = false,
                    isLoading = false,
                    target = resolvedTarget,
                    title = displayTitle,
                    pageCount = pageMetrics.size,
                    activePageNumber = visibleInitial,
                    hiddenPages = hiddenPages,
                    pages = initialPages,
                    sidecarVersion = sidecarVer,
                    sidecarReadOnlyError = readOnlyErr,
                    canUndoActivePage = false,
                    canRedoActivePage = false,
                )
            }
            true
        } catch (err: CancellationException) {
            throw err
        } catch (_: NativeNotesError.Unauthorized) {
            val notify = synchronized(stateLock) {
                if (gen == stateGeneration && !isLocked) {
                    _state.value = _state.value.copy(
                        isLoading = false,
                        errorMessage = "Sign in required to access PDF annotations.",
                    )
                    true
                } else {
                    false
                }
            }
            if (notify) onUnauthorized?.invoke()
            false
        } catch (err: NativeNotesError) {
            synchronized(stateLock) {
                if (gen == stateGeneration && !isLocked) {
                    _state.value = _state.value.copy(isLoading = false, errorMessage = err.userMessage)
                }
            }
            false
        } catch (_: Exception) {
            synchronized(stateLock) {
                if (gen == stateGeneration && !isLocked) {
                    _state.value = _state.value.copy(
                        isLoading = false,
                        errorMessage = "Could not load PDF annotations.",
                    )
                }
            }
            false
        }
    }

    fun setActivePage(pageNumber: Int) = synchronized(stateLock) {
        if (isLocked) return@synchronized
        val cur = _state.value
        val clamped = pageNumber.coerceIn(1, max(1, cur.pageCount))
        val stack = historyByPage[clamped]
        _state.value = cur.copy(
            activePageNumber = clamped,
            canUndoActivePage = hasHistoryDepthLocked(clamped),
            canRedoActivePage = stack?.canRedo == true,
        )
    }

    /** Appends one finalized vector stroke to [pageNumber] in memory and marks the page dirty. */
    fun addStroke(pageNumber: Int, stroke: PdfVectorStroke): Boolean = synchronized(stateLock) {
        if (!AppLockPolicy.allowsPdfAnnotatorMutation(isLocked)) return false
        val cur = _state.value
        if (cur.sidecarReadOnlyError != null) return false
        val page = cur.pages[pageNumber] ?: return false
        if (page.isReadOnly) return false

        val nextStrokes = page.strokes + stroke
        val nextTombstones = page.tombstones.filterNot { it.id == stroke.id }
        commitPageMutationLocked(pageNumber, nextStrokes, nextTombstones)
        true
    }

    /** Erases strokes matching [erasedStrokeIds] on [pageNumber] and records tombstones. */
    fun eraseStrokes(pageNumber: Int, erasedStrokeIds: Set<String>): Boolean = synchronized(stateLock) {
        if (!AppLockPolicy.allowsPdfAnnotatorMutation(isLocked)) return false
        if (erasedStrokeIds.isEmpty()) return false
        val cur = _state.value
        if (cur.sidecarReadOnlyError != null) return false
        val page = cur.pages[pageNumber] ?: return false
        if (page.isReadOnly) return false

        val remaining = page.strokes.filterNot { it.id in erasedStrokeIds }
        if (remaining.size == page.strokes.size) return false
        val nowIso = NativeInkNormalizer.formatIso8601(nowProvider())
        val addedTombstones = erasedStrokeIds.map { PdfStrokeTombstone(id = it, deletedAt = nowIso) }
        val nextTombstones = (page.tombstones.filterNot { it.id in erasedStrokeIds } + addedTombstones)
            .sortedBy { it.id }
        commitPageMutationLocked(pageNumber, remaining, nextTombstones)
        true
    }

    fun clearPage(pageNumber: Int): Boolean {
        val ids = synchronized(stateLock) {
            _state.value.pages[pageNumber]?.strokes?.map { it.id }?.toSet()
        } ?: return false
        return eraseStrokes(pageNumber, ids)
    }

    fun undo(pageNumber: Int = _state.value.activePageNumber): Boolean = synchronized(stateLock) {
        if (!AppLockPolicy.allowsPdfAnnotatorMutation(isLocked)) return false
        val stack = historyByPage[pageNumber] ?: return false
        val curPage = _state.value.pages[pageNumber] ?: return false
        if (!hasHistoryDepthLocked(pageNumber)) return false
        val restored = stack.undo()?.firstOrNull() ?: return false
        val effectiveTombstones = reconcileTombstonesForHistoryRestoreLocked(
            pageNumber = pageNumber,
            previousStrokes = curPage.strokes,
            previousTombstones = curPage.tombstones,
            restoredStrokes = restored.first,
            baseTombstones = restored.second,
        )
        applyHistorySnapshotLocked(pageNumber, restored.first, effectiveTombstones)
        true
    }

    fun redo(pageNumber: Int = _state.value.activePageNumber): Boolean = synchronized(stateLock) {
        if (!AppLockPolicy.allowsPdfAnnotatorMutation(isLocked)) return false
        val stack = historyByPage[pageNumber] ?: return false
        val curPage = _state.value.pages[pageNumber] ?: return false
        if (!stack.canRedo) return false
        val restored = stack.redo()?.firstOrNull() ?: return false
        val effectiveTombstones = reconcileTombstonesForHistoryRestoreLocked(
            pageNumber = pageNumber,
            previousStrokes = curPage.strokes,
            previousTombstones = curPage.tombstones,
            restoredStrokes = restored.first,
            baseTombstones = restored.second,
        )
        applyHistorySnapshotLocked(pageNumber, restored.first, effectiveTombstones)
        true
    }

    /**
     * Persists a single dirty [pageNumber] serialized under [saveMutex] with per-page revision
     * tracking and optimistic-concurrency `baseVersion` checking. Always clears `isSaving` in
     * `finally`, even if cancelled mid-flight.
     */
    suspend fun savePage(
        profile: ServerProfile,
        pageNumber: Int,
        onlyIfDirty: Boolean = false,
    ): PdfAnnotationSaveOutcome = saveMutex.withLock {
        val gen: Long
        val target: PdfAnnotationPersistenceTarget
        val page: PdfPageAnnotationData
        val sentRevision: Long
        val curSidecarVersion: String?

        synchronized(stateLock) {
            if (!AppLockPolicy.allowsPdfAnnotatorMutation(isLocked) ||
                !AppLockPolicy.allowsPdfAnnotatorNetworkActivity(isLocked)
            ) {
                return@withLock PdfAnnotationSaveOutcome.DeniedWhileLocked
            }
            val cur = _state.value
            val t = cur.target
                ?: return@withLock PdfAnnotationSaveOutcome.Failed(pageNumber, "No active PDF session.")
            if (cur.sidecarReadOnlyError != null) {
                return@withLock PdfAnnotationSaveOutcome.ReadOnlyInvalidSidecar(pageNumber, cur.sidecarReadOnlyError)
            }
            val p = cur.pages[pageNumber]
                ?: return@withLock PdfAnnotationSaveOutcome.Failed(pageNumber, "Page $pageNumber not loaded.")
            if (p.isReadOnly) {
                return@withLock PdfAnnotationSaveOutcome.ReadOnlyInvalidSidecar(
                    pageNumber,
                    p.invalidError ?: "Page $pageNumber is read-only.",
                )
            }
            if (onlyIfDirty && pageNumber !in cur.dirtyPages) {
                val ver = if (t is PdfAnnotationPersistenceTarget.NoteSidecar) cur.sidecarVersion else p.baseVersion
                return@withLock PdfAnnotationSaveOutcome.Saved(pageNumber, ver, p.sidecarAnnotationId)
            }
            gen = stateGeneration
            target = t
            page = p
            sentRevision = pageRevisions[pageNumber] ?: 0L
            curSidecarVersion = cur.sidecarVersion
            _state.value = cur.copy(isSaving = true, errorMessage = null, statusMessage = "Saving page $pageNumber…")
        }

        var notifyUnauthorized = false
        try {
            val outcome = when (target) {
                is PdfAnnotationPersistenceTarget.InkNotebook -> service.saveNotebookPage(
                    profile = profile,
                    vaultId = target.vaultId,
                    notebookPath = target.notebookPath,
                    pageData = page,
                    baseVersion = page.baseVersion,
                    hostId = target.hostId,
                )

                is PdfAnnotationPersistenceTarget.NoteSidecar -> service.saveNoteSidecarPage(
                    profile = profile,
                    vaultId = target.vaultId,
                    notePath = target.notePath,
                    pdfPath = target.pdfPath,
                    pageData = page,
                    baseVersion = curSidecarVersion,
                    hostId = target.hostId,
                )
            }

            synchronized(stateLock) {
                if (gen != stateGeneration || isLocked) {
                    return@withLock PdfAnnotationSaveOutcome.DeniedWhileLocked
                }

                val latest = _state.value
                when (outcome) {
                    is PdfAnnotationSaveOutcome.Saved -> {
                        val currentRev = pageRevisions[pageNumber] ?: 0L
                        val revUnchanged = currentRev == sentRevision
                        val persistedForPage = knownPersistedStrokeIdsByPage.getOrPut(pageNumber) { LinkedHashSet() }
                        if (target is PdfAnnotationPersistenceTarget.NoteSidecar &&
                            outcome.annotationId == null &&
                            page.strokes.isEmpty()
                        ) {
                            persistedForPage.clear()
                        } else {
                            for (s in page.strokes) {
                                persistedForPage.add(s.id)
                            }
                        }
                        val updatedPages = latest.pages.toMutableMap()
                        val latestPage = updatedPages[pageNumber]
                        if (latestPage != null) {
                            val nextSidecarAnnId = if (target is PdfAnnotationPersistenceTarget.NoteSidecar) {
                                // Explicitly replace with outcome.annotationId (null after DELETE)
                                // so a deleted annotation's stale ID is never PATCHed again.
                                outcome.annotationId
                            } else {
                                latestPage.sidecarAnnotationId
                            }
                            val nextTombstones = if (target is PdfAnnotationPersistenceTarget.NoteSidecar &&
                                outcome.annotationId == null &&
                                latestPage.strokes.isEmpty() &&
                                revUnchanged
                            ) {
                                emptyList()
                            } else {
                                latestPage.tombstones
                            }
                            updatedPages[pageNumber] = latestPage.copy(
                                baseVersion = outcome.newVersion,
                                sidecarAnnotationId = nextSidecarAnnId,
                                tombstones = nextTombstones,
                            )
                        }
                        // For NoteSidecar, all pages share the single sidecar SHA-256 version.
                        val nextSidecarVer = if (target is PdfAnnotationPersistenceTarget.NoteSidecar) {
                            outcome.newVersion
                        } else {
                            latest.sidecarVersion
                        }
                        // Only clear dirty flag if no newer local edits arrived while save was in flight.
                        val nextDirty = if (revUnchanged) {
                            latest.dirtyPages - pageNumber
                        } else {
                            latest.dirtyPages + pageNumber
                        }
                        _state.value = latest.copy(
                            isSaving = false,
                            pages = updatedPages,
                            dirtyPages = nextDirty,
                            savedPages = latest.savedPages + pageNumber,
                            sidecarVersion = nextSidecarVer,
                            conflict = if (latest.conflict?.pageNumber == pageNumber) null else latest.conflict,
                            statusMessage = if (revUnchanged) "Saved page $pageNumber" else "Syncing newer edits…",
                            errorMessage = null,
                        )
                    }

                    is PdfAnnotationSaveOutcome.VersionConflict -> {
                        _state.value = latest.copy(
                            isSaving = false,
                            conflict = PdfAnnotationConflictState(
                                pageNumber = pageNumber,
                                message = outcome.message,
                                serverVersion = outcome.currentServerVersion,
                            ),
                            statusMessage = null,
                            errorMessage = null,
                        )
                    }

                    is PdfAnnotationSaveOutcome.ReadOnlyInvalidSidecar -> {
                        val updatedPages = latest.pages.toMutableMap()
                        updatedPages[pageNumber]?.let { p ->
                            updatedPages[pageNumber] = p.copy(state = PdfSidecarState.INVALID, invalidError = outcome.message)
                        }
                        _state.value = latest.copy(
                            isSaving = false,
                            pages = updatedPages,
                            sidecarReadOnlyError = if (target is PdfAnnotationPersistenceTarget.NoteSidecar) {
                                outcome.message
                            } else {
                                latest.sidecarReadOnlyError
                            },
                            statusMessage = null,
                            errorMessage = outcome.message,
                        )
                    }

                    is PdfAnnotationSaveOutcome.TooLarge -> {
                        _state.value = latest.copy(isSaving = false, statusMessage = null, errorMessage = outcome.message)
                    }

                    PdfAnnotationSaveOutcome.Unauthorized -> {
                        _state.value = latest.copy(
                            isSaving = false,
                            statusMessage = null,
                            errorMessage = "Sign in required to save annotations.",
                        )
                        notifyUnauthorized = true
                    }

                    PdfAnnotationSaveOutcome.DeniedWhileLocked -> {
                        wipeAllLocked(locked = true)
                    }

                    is PdfAnnotationSaveOutcome.Failed -> {
                        _state.value = latest.copy(isSaving = false, statusMessage = null, errorMessage = outcome.message)
                    }
                }
            }
            if (notifyUnauthorized) {
                onUnauthorized?.invoke()
            }
            return@withLock outcome
        } finally {
            synchronized(stateLock) {
                if (gen == stateGeneration && _state.value.isSaving) {
                    _state.value = _state.value.copy(isSaving = false)
                }
            }
        }
    }

    /**
     * Saves every currently dirty page sequentially, looping so any strokes drawn while an
     * earlier page save was in flight are also persisted before returning `true`. Stops
     * immediately on conflict, error, lock, or HTTP 401.
     */
    suspend fun saveAllDirtyPages(profile: ServerProfile): Boolean {
        for (pass in 0 until MAX_FLUSH_PASSES) {
            val dirty = synchronized(stateLock) {
                if (isLocked) return false
                _state.value.dirtyPages.sorted()
            }
            if (dirty.isEmpty()) return true
            for (pageNum in dirty) {
                when (savePage(profile, pageNum, onlyIfDirty = true)) {
                    is PdfAnnotationSaveOutcome.Saved -> continue
                    else -> return false
                }
            }
        }
        return synchronized(stateLock) { !isLocked && _state.value.dirtyPages.isEmpty() }
    }

    /**
     * Explicit `409 version_conflict` resolution #1: fetch latest server state, deterministically
     * merge local + remote strokes/tombstones (honoring local erases on Note Sidecar, clearing
     * stale deleted annotation IDs, and reconciling ALL loaded pages whenever Note Sidecar's
     * shared `sidecarVersion` advances), and retry save with fresh `baseVersion`.
     */
    suspend fun resolveConflictMergeAndSave(
        profile: ServerProfile,
        pageNumber: Int,
    ): PdfAnnotationSaveOutcome {
        val gen: Long
        val target: PdfAnnotationPersistenceTarget
        val localPage: PdfPageAnnotationData
        synchronized(stateLock) {
            if (!AppLockPolicy.allowsPdfAnnotatorMutation(isLocked)) {
                return PdfAnnotationSaveOutcome.DeniedWhileLocked
            }
            autosaveTimerJob?.cancel()
            autosaveTimerJob = null
            val cur = _state.value
            target = cur.target ?: return PdfAnnotationSaveOutcome.Failed(pageNumber, "No active session.")
            localPage = cur.pages[pageNumber] ?: return PdfAnnotationSaveOutcome.Failed(pageNumber, "Page not found.")
            gen = stateGeneration
        }

        val remoteFetch = fetchLatestRemote(profile, target, localPage)
            ?: return PdfAnnotationSaveOutcome.Failed(pageNumber, "Could not fetch latest server annotations.")
        if (!isGenerationLive(gen)) return PdfAnnotationSaveOutcome.DeniedWhileLocked

        when (remoteFetch) {
            is RemoteFetchResult.NotebookPage -> {
                if (remoteFetch.page.isReadOnly) {
                    return PdfAnnotationSaveOutcome.ReadOnlyInvalidSidecar(
                        pageNumber,
                        remoteFetch.page.invalidError ?: "Remote sidecar is invalid.",
                    )
                }
                synchronized(stateLock) {
                    if (gen != stateGeneration || isLocked) return PdfAnnotationSaveOutcome.DeniedWhileLocked
                    val latestLocal = _state.value.pages[pageNumber] ?: localPage
                    val persistedSet = knownPersistedStrokeIdsByPage.getOrPut(pageNumber) { LinkedHashSet() }
                    for (s in remoteFetch.page.strokes) persistedSet.add(s.id)
                    val merged = PdfAnnotationConflictMerger.mergePages(
                        local = latestLocal,
                        remote = remoteFetch.page,
                        isNoteSidecar = false,
                    )
                    val updatedPages = _state.value.pages.toMutableMap()
                    updatedPages[pageNumber] = merged
                    resetPageHistoryBaselineLocked(pageNumber, merged)
                    bumpPageRevisionLocked(pageNumber)
                    val activePage = _state.value.activePageNumber
                    _state.value = _state.value.copy(
                        pages = updatedPages,
                        dirtyPages = _state.value.dirtyPages + pageNumber,
                        mutationRevision = globalMutationRevision,
                        conflict = null,
                        canUndoActivePage = hasHistoryDepthLocked(activePage),
                        canRedoActivePage = historyByPage[activePage]?.canRedo == true,
                    )
                }
            }

            is RemoteFetchResult.NoteSidecarFull -> {
                if (remoteFetch.decoded.state == PdfSidecarState.INVALID) {
                    val err = remoteFetch.decoded.error ?: "Remote annotation sidecar is invalid."
                    synchronized(stateLock) {
                        if (gen == stateGeneration && !isLocked) {
                            _state.value = _state.value.copy(
                                sidecarReadOnlyError = err,
                                conflict = null,
                                errorMessage = err,
                            )
                        }
                    }
                    return PdfAnnotationSaveOutcome.ReadOnlyInvalidSidecar(pageNumber, err)
                }
                synchronized(stateLock) {
                    if (gen != stateGeneration || isLocked) return PdfAnnotationSaveOutcome.DeniedWhileLocked
                    reconcileAllNoteSidecarPagesLocked(
                        decoded = remoteFetch.decoded,
                        primaryPageNumber = pageNumber,
                        primaryStrategy = PrimaryConflictStrategy.MERGE,
                    )
                }
            }
        }
        return savePage(profile, pageNumber)
    }

    /**
     * Explicit `409 version_conflict` resolution #2: discard local changes on [pageNumber]
     * and load the server's latest strokes and `baseVersion` (reconciling ALL loaded pages
     * when Note Sidecar's shared `sidecarVersion` advances).
     */
    suspend fun resolveConflictReloadServer(
        profile: ServerProfile,
        pageNumber: Int,
    ): Boolean {
        val gen: Long
        val target: PdfAnnotationPersistenceTarget
        val localPage: PdfPageAnnotationData
        synchronized(stateLock) {
            if (!AppLockPolicy.allowsPdfAnnotatorNetworkActivity(isLocked)) return false
            autosaveTimerJob?.cancel()
            autosaveTimerJob = null
            val cur = _state.value
            target = cur.target ?: return false
            localPage = cur.pages[pageNumber] ?: return false
            gen = stateGeneration
        }

        val remoteFetch = fetchLatestRemote(profile, target, localPage) ?: return false
        synchronized(stateLock) {
            if (gen != stateGeneration || isLocked) return false

            when (remoteFetch) {
                is RemoteFetchResult.NotebookPage -> {
                    val remotePage = remoteFetch.page
                    val updatedPages = _state.value.pages.toMutableMap()
                    updatedPages[pageNumber] = remotePage
                    resetPageHistoryBaselineLocked(pageNumber, remotePage)
                    knownPersistedStrokeIdsByPage[pageNumber] = remotePage.strokes.mapTo(LinkedHashSet()) { it.id }
                    bumpPageRevisionLocked(pageNumber)
                    val activePage = _state.value.activePageNumber
                    _state.value = _state.value.copy(
                        pages = updatedPages,
                        dirtyPages = _state.value.dirtyPages - pageNumber,
                        conflict = null,
                        statusMessage = "Reloaded server annotations for page $pageNumber",
                        errorMessage = null,
                        canUndoActivePage = hasHistoryDepthLocked(activePage),
                        canRedoActivePage = historyByPage[activePage]?.canRedo == true,
                    )
                }

                is RemoteFetchResult.NoteSidecarFull -> {
                    if (remoteFetch.decoded.state == PdfSidecarState.INVALID) {
                        val err = remoteFetch.decoded.error ?: "Remote annotation sidecar is invalid."
                        _state.value = _state.value.copy(
                            sidecarReadOnlyError = err,
                            conflict = null,
                            errorMessage = err,
                        )
                        return false
                    }
                    reconcileAllNoteSidecarPagesLocked(
                        decoded = remoteFetch.decoded,
                        primaryPageNumber = pageNumber,
                        primaryStrategy = PrimaryConflictStrategy.RELOAD,
                    )
                }
            }
            return true
        }
    }

    /**
     * Explicit `409 version_conflict` resolution #3: requires [explicitConfirmation] == `true`,
     * refreshes the latest server `baseVersion` and authoritative `sidecarAnnotationId`
     * (preserving remote stickers/textBoxes and reconciling all OTHER loaded Note Sidecar pages
     * against the shared remote response), and overwrites strokes on [pageNumber] with local strokes.
     */
    suspend fun resolveConflictKeepMine(
        profile: ServerProfile,
        pageNumber: Int,
        explicitConfirmation: Boolean,
    ): PdfAnnotationSaveOutcome {
        if (!explicitConfirmation) {
            return PdfAnnotationSaveOutcome.Failed(pageNumber, "Explicit confirmation required to overwrite server annotations.")
        }
        val gen: Long
        val target: PdfAnnotationPersistenceTarget
        val localPage: PdfPageAnnotationData
        synchronized(stateLock) {
            if (!AppLockPolicy.allowsPdfAnnotatorMutation(isLocked)) {
                return PdfAnnotationSaveOutcome.DeniedWhileLocked
            }
            autosaveTimerJob?.cancel()
            autosaveTimerJob = null
            val cur = _state.value
            target = cur.target ?: return PdfAnnotationSaveOutcome.Failed(pageNumber, "No active session.")
            localPage = cur.pages[pageNumber] ?: return PdfAnnotationSaveOutcome.Failed(pageNumber, "Page not found.")
            gen = stateGeneration
        }

        val remoteFetch = fetchLatestRemote(profile, target, localPage)
            ?: return PdfAnnotationSaveOutcome.Failed(pageNumber, "Could not fetch latest server version.")
        if (!isGenerationLive(gen)) return PdfAnnotationSaveOutcome.DeniedWhileLocked

        when (remoteFetch) {
            is RemoteFetchResult.NotebookPage -> {
                if (remoteFetch.page.isReadOnly) {
                    return PdfAnnotationSaveOutcome.ReadOnlyInvalidSidecar(
                        pageNumber,
                        remoteFetch.page.invalidError ?: "Remote sidecar is invalid.",
                    )
                }
                synchronized(stateLock) {
                    if (gen != stateGeneration || isLocked) return PdfAnnotationSaveOutcome.DeniedWhileLocked
                    val latestLocal = _state.value.pages[pageNumber] ?: localPage
                    val kept = latestLocal.copy(
                        baseVersion = remoteFetch.page.baseVersion,
                        sidecarAnnotationId = remoteFetch.page.sidecarAnnotationId,
                        preservedExtras = remoteFetch.page.preservedExtras,
                    )
                    val updatedPages = _state.value.pages.toMutableMap()
                    updatedPages[pageNumber] = kept
                    resetPageHistoryBaselineLocked(pageNumber, kept)
                    bumpPageRevisionLocked(pageNumber)
                    val activePage = _state.value.activePageNumber
                    _state.value = _state.value.copy(
                        pages = updatedPages,
                        dirtyPages = _state.value.dirtyPages + pageNumber,
                        mutationRevision = globalMutationRevision,
                        conflict = null,
                        canUndoActivePage = hasHistoryDepthLocked(activePage),
                        canRedoActivePage = historyByPage[activePage]?.canRedo == true,
                    )
                }
            }

            is RemoteFetchResult.NoteSidecarFull -> {
                if (remoteFetch.decoded.state == PdfSidecarState.INVALID) {
                    val err = remoteFetch.decoded.error ?: "Remote annotation sidecar is invalid."
                    synchronized(stateLock) {
                        if (gen == stateGeneration && !isLocked) {
                            _state.value = _state.value.copy(
                                sidecarReadOnlyError = err,
                                conflict = null,
                                errorMessage = err,
                            )
                        }
                    }
                    return PdfAnnotationSaveOutcome.ReadOnlyInvalidSidecar(pageNumber, err)
                }
                synchronized(stateLock) {
                    if (gen != stateGeneration || isLocked) return PdfAnnotationSaveOutcome.DeniedWhileLocked
                    reconcileAllNoteSidecarPagesLocked(
                        decoded = remoteFetch.decoded,
                        primaryPageNumber = pageNumber,
                        primaryStrategy = PrimaryConflictStrategy.KEEP_MINE,
                    )
                }
            }
        }
        return savePage(profile, pageNumber)
    }

    /**
     * Reconciles EVERY loaded page in Note Sidecar mode against [decoded] whenever adopting the
     * shared [decoded.version]. Clean sibling pages adopt remote strokes, authoritative
     * `sidecarAnnotationId` (preventing duplicate POSTs when another device created a page's first
     * annotation, and preventing 404 PATCHes on remote deletion), and a fresh history baseline;
     * dirty sibling pages merge deterministically (`isNoteSidecar = true`) so a subsequent save
     * against the new `sidecarVersion` never overwrites remote ink on other pages.
     */
    private fun reconcileAllNoteSidecarPagesLocked(
        decoded: PdfAnnotationSidecarCodec.DecodedNoteSidecar,
        primaryPageNumber: Int,
        primaryStrategy: PrimaryConflictStrategy,
    ) {
        val cur = _state.value
        val updatedPages = cur.pages.toMutableMap()
        val nextDirty = cur.dirtyPages.toMutableSet()

        for ((pNum, existingLocal) in cur.pages) {
            val remoteForPage = decoded.pagesByNumber[pNum]?.copy(
                widthPt = existingLocal.widthPt,
                heightPt = existingLocal.heightPt,
                baseVersion = decoded.version,
            ) ?: PdfPageAnnotationData(
                pageNumber = pNum,
                widthPt = existingLocal.widthPt,
                heightPt = existingLocal.heightPt,
                strokes = emptyList(),
                tombstones = emptyList(),
                baseVersion = decoded.version,
                sidecarAnnotationId = null,
                state = PdfSidecarState.OK,
            )

            val persistedSet = knownPersistedStrokeIdsByPage.getOrPut(pNum) { LinkedHashSet() }
            if (pNum == primaryPageNumber) {
                when (primaryStrategy) {
                    PrimaryConflictStrategy.MERGE -> {
                        for (s in remoteForPage.strokes) persistedSet.add(s.id)
                        val merged = PdfAnnotationConflictMerger.mergePages(
                            local = existingLocal,
                            remote = remoteForPage,
                            isNoteSidecar = true,
                        )
                        updatedPages[pNum] = merged
                        // Rebase undo history onto the merged page so Undo cannot restore pre-merge
                        // snapshots and delete/tombstone freshly merged remote strokes.
                        resetPageHistoryBaselineLocked(pNum, merged)
                        nextDirty.add(pNum)
                        bumpPageRevisionLocked(pNum)
                    }

                    PrimaryConflictStrategy.RELOAD -> {
                        updatedPages[pNum] = remoteForPage
                        resetPageHistoryBaselineLocked(pNum, remoteForPage)
                        knownPersistedStrokeIdsByPage[pNum] = remoteForPage.strokes.mapTo(LinkedHashSet()) { it.id }
                        nextDirty.remove(pNum)
                        bumpPageRevisionLocked(pNum)
                    }

                    PrimaryConflictStrategy.KEEP_MINE -> {
                        val kept = existingLocal.copy(
                            baseVersion = decoded.version,
                            // Remote is authoritative: if remote deleted the annotation, clear stale ID so save POSTs.
                            sidecarAnnotationId = remoteForPage.sidecarAnnotationId,
                            preservedExtras = remoteForPage.preservedExtras,
                        )
                        updatedPages[pNum] = kept
                        resetPageHistoryBaselineLocked(pNum, kept)
                        nextDirty.add(pNum)
                        bumpPageRevisionLocked(pNum)
                    }
                }
            } else if (pNum !in cur.dirtyPages) {
                // Clean sibling page: adopt remote strokes, authoritative annotation ID, and reset history baseline.
                updatedPages[pNum] = remoteForPage
                resetPageHistoryBaselineLocked(pNum, remoteForPage)
                knownPersistedStrokeIdsByPage[pNum] = remoteForPage.strokes.mapTo(LinkedHashSet()) { it.id }
            } else {
                // Other dirty sibling page: merge local + remote strokes & adopt authoritative annotation ID
                // so saving against the advanced shared sidecarVersion preserves remote ink and avoids duplicate POSTs.
                // Rebase undo history onto the merged result so Undo never removes merged remote ink.
                for (s in remoteForPage.strokes) persistedSet.add(s.id)
                val mergedSibling = PdfAnnotationConflictMerger.mergePages(
                    local = existingLocal,
                    remote = remoteForPage,
                    isNoteSidecar = true,
                )
                updatedPages[pNum] = mergedSibling
                resetPageHistoryBaselineLocked(pNum, mergedSibling)
                nextDirty.add(pNum)
                bumpPageRevisionLocked(pNum)
            }
        }

        val activePage = cur.activePageNumber
        val activeStack = historyByPage[activePage]
        _state.value = cur.copy(
            pages = updatedPages,
            dirtyPages = nextDirty,
            mutationRevision = globalMutationRevision,
            sidecarVersion = decoded.version,
            conflict = null,
            statusMessage = if (primaryStrategy == PrimaryConflictStrategy.RELOAD) {
                "Reloaded server annotations for page $primaryPageNumber"
            } else {
                cur.statusMessage
            },
            errorMessage = null,
            canUndoActivePage = hasHistoryDepthLocked(activePage),
            canRedoActivePage = activeStack?.canRedo == true,
        )
    }

    private suspend fun fetchLatestRemote(
        profile: ServerProfile,
        target: PdfAnnotationPersistenceTarget,
        localPage: PdfPageAnnotationData,
    ): RemoteFetchResult? = try {
        when (target) {
            is PdfAnnotationPersistenceTarget.InkNotebook -> {
                val remote = service.readNotebookPage(
                    profile = profile,
                    vaultId = target.vaultId,
                    notebookPath = target.notebookPath,
                    pageNumber = localPage.pageNumber,
                    fallbackWidthPt = localPage.widthPt,
                    fallbackHeightPt = localPage.heightPt,
                    hostId = target.hostId,
                )
                RemoteFetchResult.NotebookPage(remote)
            }

            is PdfAnnotationPersistenceTarget.NoteSidecar -> {
                val decoded = service.listNoteSidecarAnnotations(
                    profile = profile,
                    vaultId = target.vaultId,
                    notePath = target.notePath,
                    pdfPath = target.pdfPath,
                    hostId = target.hostId,
                )
                RemoteFetchResult.NoteSidecarFull(decoded)
            }
        }
    } catch (err: CancellationException) {
        throw err
    } catch (_: Exception) {
        null
    }

    /**
     * Ensures undoing (or redoing) removal of any stroke already persisted on the server records
     * a tombstone so a subsequent `409` Merge & Save will not resurrect that stroke, while
     * restoring a stroke via undo/redo removes any prior tombstone for its ID.
     */
    private fun reconcileTombstonesForHistoryRestoreLocked(
        pageNumber: Int,
        previousStrokes: List<PdfVectorStroke>,
        previousTombstones: List<PdfStrokeTombstone>,
        restoredStrokes: List<PdfVectorStroke>,
        baseTombstones: List<PdfStrokeTombstone>,
    ): List<PdfStrokeTombstone> {
        val restoredLiveIds = restoredStrokes.mapTo(HashSet(restoredStrokes.size)) { it.id }
        val persistedIds = knownPersistedStrokeIdsByPage[pageNumber].orEmpty()
        val nowIso = NativeInkNormalizer.formatIso8601(nowProvider())
        val byId = LinkedHashMap<String, PdfStrokeTombstone>()
        for (t in previousTombstones) {
            if (t.id !in restoredLiveIds && t.id in persistedIds) {
                byId[t.id] = t
            }
        }
        for (t in baseTombstones) {
            if (t.id !in restoredLiveIds) {
                byId[t.id] = t
            }
        }
        for (s in previousStrokes) {
            if (s.id !in restoredLiveIds && s.id in persistedIds) {
                byId[s.id] = PdfStrokeTombstone(id = s.id, deletedAt = nowIso)
            }
        }
        return byId.values.sortedBy { it.id }
    }

    private fun resetPageHistoryBaselineLocked(
        pageNumber: Int,
        page: PdfPageAnnotationData,
    ) {
        val stack = NativeInkHistoryStack<Pair<List<PdfVectorStroke>, List<PdfStrokeTombstone>>>(
            maxSteps = PdfAnnotationLimits.MAX_UNDO_STEPS,
        )
        stack.resetBaseline(listOf(page.strokes to page.tombstones))
        historyByPage[pageNumber] = stack
    }

    private fun isGenerationLive(gen: Long): Boolean = synchronized(stateLock) {
        gen == stateGeneration && !isLocked
    }

    private fun commitPageMutationLocked(
        pageNumber: Int,
        strokes: List<PdfVectorStroke>,
        tombstones: List<PdfStrokeTombstone>,
    ) {
        val stack = historyByPage.getOrPut(pageNumber) {
            NativeInkHistoryStack<Pair<List<PdfVectorStroke>, List<PdfStrokeTombstone>>>(
                maxSteps = PdfAnnotationLimits.MAX_UNDO_STEPS,
            ).also { initStack ->
                val initial = _state.value.pages[pageNumber]
                initStack.resetBaseline(listOf((initial?.strokes.orEmpty()) to (initial?.tombstones.orEmpty())))
            }
        }
        stack.commit(listOf(strokes to tombstones))
        applyHistorySnapshotLocked(pageNumber, strokes, tombstones)
    }

    private fun applyHistorySnapshotLocked(
        pageNumber: Int,
        strokes: List<PdfVectorStroke>,
        tombstones: List<PdfStrokeTombstone>,
    ) {
        val cur = _state.value
        val existing = cur.pages[pageNumber] ?: return
        bumpPageRevisionLocked(pageNumber)
        val updatedPages = cur.pages.toMutableMap()
        updatedPages[pageNumber] = existing.copy(
            strokes = strokes,
            tombstones = tombstones,
            updatedAt = NativeInkNormalizer.formatIso8601(nowProvider()),
        )
        val activePage = cur.activePageNumber
        val activeStack = historyByPage[activePage]
        _state.value = cur.copy(
            pages = updatedPages,
            dirtyPages = cur.dirtyPages + pageNumber,
            mutationRevision = globalMutationRevision,
            statusMessage = null,
            canUndoActivePage = hasHistoryDepthLocked(activePage),
            canRedoActivePage = activeStack?.canRedo == true,
        )
    }

    private fun bumpPageRevisionLocked(pageNumber: Int) {
        pageRevisions[pageNumber] = (pageRevisions[pageNumber] ?: 0L) + 1L
        globalMutationRevision += 1L
    }

    private fun hasHistoryDepthLocked(pageNumber: Int): Boolean {
        val stack = historyByPage[pageNumber] ?: return false
        return stack.canUndo
    }

    private fun cancelAutosaveJobsLocked() {
        autosaveTimerJob?.cancel()
        autosaveTimerJob = null
        val snapshot = activeSaveJobs.toList()
        activeSaveJobs.clear()
        for (job in snapshot) {
            job.cancel()
        }
    }

    private fun wipeAllLocked(locked: Boolean) {
        cancelAutosaveJobsLocked()
        stateGeneration += 1L
        historyByPage.clear()
        knownPersistedStrokeIdsByPage.clear()
        pageRevisions.clear()
        globalMutationRevision = 0L
        _state.value = PdfAnnotationUiState(isLocked = locked)
    }

    private companion object {
        private const val DEFAULT_AUTOSAVE_DEBOUNCE_MS: Long = 650L
        private const val MAX_FLUSH_PASSES: Int = 12
    }
}

/**
 * Process-scoped registry (mirroring [DiffViewerStoreRegistry]) issuing an isolated
 * [PdfAnnotationStore] per open annotator session/window so side-by-side main and breakout
 * windows never overwrite each other's PDF target or strokes, while App Lock, logout,
 * server switch, and server deletion fan out immediate RAM wipes to every live annotator.
 */
class PdfAnnotationStoreRegistry(
    private val service: PdfAnnotationService,
    initialLocked: Boolean = false,
    private val nowProvider: () -> Long = { System.currentTimeMillis() },
    private val autosaveScope: CoroutineScope? = null,
    private val defaultOnUnauthorized: (() -> Unit)? = null,
) {
    private val lock = Any()
    private val stores = LinkedHashMap<String, PdfAnnotationStore>()

    @Volatile
    private var isLocked: Boolean = initialLocked

    val activeStoreCount: Int
        get() = synchronized(lock) { stores.size }

    val locked: Boolean
        get() = isLocked

    /**
     * Creates and registers an isolated [PdfAnnotationStore] owned by [ownerId].
     * If an older store was still registered under the same [ownerId], closes and replaces it.
     */
    fun acquireStore(ownerId: String = "pdf-${UUID.randomUUID()}"): PdfAnnotationStore {
        val replaced: PdfAnnotationStore?
        val created = synchronized(lock) {
            val fresh = PdfAnnotationStore(
                service = service,
                initialLocked = isLocked,
                nowProvider = nowProvider,
                autosaveScope = autosaveScope,
            ).also { store ->
                store.onUnauthorized = defaultOnUnauthorized
            }
            replaced = stores.put(ownerId, fresh)
            fresh
        }
        replaced?.closeSession()
        return created
    }

    /** Registers an externally constructed [PdfAnnotationStore] under [ownerId] and syncs lock state. */
    fun registerExternalStore(ownerId: String, store: PdfAnnotationStore) {
        val replaced: PdfAnnotationStore?
        val lockedNow: Boolean
        synchronized(lock) {
            lockedNow = isLocked
            replaced = stores.put(ownerId, store)
        }
        if (replaced != null && replaced !== store) {
            replaced.closeSession()
        }
        store.setLocked(lockedNow)
    }

    /**
     * Unregisters and closes ONLY the store identified by [ownerId], leaving all other open
     * annotator windows completely untouched.
     */
    fun releaseStore(ownerId: String): Boolean {
        val removed = synchronized(lock) { stores.remove(ownerId) } ?: return false
        removed.closeSession()
        return true
    }

    fun setLocked(locked: Boolean) {
        val snapshot = synchronized(lock) {
            isLocked = locked
            stores.values.toList()
        }
        for (store in snapshot) {
            store.setLocked(locked)
        }
    }

    fun setAuthenticated(authenticated: Boolean) {
        val snapshot = synchronized(lock) { stores.values.toList() }
        for (store in snapshot) {
            store.setAuthenticated(authenticated)
        }
    }

    fun handleServerSwitched() {
        val snapshot = synchronized(lock) { stores.values.toList() }
        for (store in snapshot) {
            store.handleServerSwitched()
        }
    }

    fun handleServerDeleted() {
        val snapshot = synchronized(lock) { stores.values.toList() }
        for (store in snapshot) {
            store.handleServerDeleted()
        }
    }

    fun closeAll() {
        val snapshot = synchronized(lock) {
            val copy = stores.values.toList()
            stores.clear()
            copy
        }
        for (store in snapshot) {
            store.closeSession()
        }
    }
}
