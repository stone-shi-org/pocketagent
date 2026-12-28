package com.shifamily.pocketagent.core

import kotlinx.coroutines.CancellationException
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.io.IOException
import java.net.URI
import java.net.URLEncoder
import java.util.Base64
import kotlin.math.max
import kotlin.math.min
import kotlin.math.round

// ---- Native Shared Browser Protocol Models (`packages/protocol/src/browser.ts`, PA-412) ----

/** Wire protocol constants matching `packages/protocol/src/browser.ts` and iOS PA-400. */
object NativeBrowserProtocolConstants {
    const val PROTOCOL_VERSION: Int = 1
    const val CLOSE_FORBIDDEN: Int = 4403
    const val CLOSE_NOT_FOUND: Int = 4404
    const val CLOSE_UNAVAILABLE: Int = 4503
    const val CLOSE_PROTOCOL: Int = 4001

    const val MAX_CLIPBOARD_BYTES: Int = 100 * 1024
    const val MAX_INSERT_TEXT_CHARS: Int = 10_000
    const val MAX_NAVIGATE_URL_LENGTH: Int = 8_192
    const val MAX_PROMPT_TEXT_CHARS: Int = 10_000
    const val MIN_VIEWPORT_DIMENSION: Int = 100
    const val MAX_VIEWPORT_DIMENSION: Int = 4_000
    const val MIN_DEVICE_SCALE_FACTOR: Double = 0.5
    const val MAX_DEVICE_SCALE_FACTOR: Double = 4.0

    /** Matches server `BROWSER_RENDER_SCALE`: frames are never sharper than 2x. */
    const val MAX_RENDER_DEVICE_SCALE_FACTOR: Double = 2.0

    /** Upper bound for a single decoded JPEG screencast frame kept in RAM. */
    const val MAX_SINGLE_FRAME_BYTES: Int = 12 * 1024 * 1024
    const val WS_MAX_MESSAGE_BYTES: Int = 16 * 1024 * 1024

    const val DEFAULT_RECONNECT_BASE_DELAY_MS: Long = 500L
    const val DEFAULT_RECONNECT_MAX_DELAY_MS: Long = 10_000L

    const val MIN_ZOOM_SCALE: Double = 1.0
    const val MAX_ZOOM_SCALE: Double = 5.0
}

/**
 * Validates shared browser scope IDs against `BROWSER_ID_PATTERN`
 * (`^(project-[0-9a-f]{16}|pocket-[A-Za-z0-9_-]{1,64})$`).
 */
object NativeBrowserIdValidator {
    fun isValid(id: String): Boolean {
        if (id.startsWith("project-")) {
            val suffix = id.removePrefix("project-")
            if (suffix.length != 16) return false
            return suffix.all { ch -> ch in '0'..'9' || ch in 'a'..'f' }
        }
        if (id.startsWith("pocket-")) {
            val suffix = id.removePrefix("pocket-")
            if (suffix.length !in 1..64) return false
            return suffix.all { ch ->
                ch in '0'..'9' || ch in 'a'..'z' || ch in 'A'..'Z' || ch == '_' || ch == '-'
            }
        }
        return false
    }
}

enum class NativeBrowserScopeKind(val wireValue: String) {
    PROJECT("project"),
    POCKET("pocket"),
    ;

    companion object {
        fun fromWire(raw: String?): NativeBrowserScopeKind? = when (raw) {
            "project" -> PROJECT
            "pocket" -> POCKET
            else -> null
        }
    }
}

enum class NativeBrowserState(val wireValue: String, val displayLabel: String) {
    STOPPED("stopped", "Stopped"),
    STARTING("starting", "Starting"),
    RUNNING("running", "Running"),
    STOPPING("stopping", "Stopping"),
    ;

    val isActive: Boolean
        get() = this == RUNNING || this == STARTING

    companion object {
        fun fromWire(raw: String?): NativeBrowserState? = when (raw) {
            "stopped" -> STOPPED
            "starting" -> STARTING
            "running" -> RUNNING
            "stopping" -> STOPPING
            else -> null
        }
    }
}

data class NativeBrowserTab(
    val id: String,
    val url: String = "",
    val title: String = "",
    val selected: Boolean = false,
)

/** One scope's shared Chromium browser, as returned by `GET [/h/<hostId>]/api/browsers`. */
data class NativeBrowserInfo(
    val id: String,
    val kind: NativeBrowserScopeKind,
    val label: String,
    val state: NativeBrowserState,
    val cdpUrl: String? = null,
    val tabs: List<NativeBrowserTab> = emptyList(),
    val viewers: Int = 0,
    val pendingHelp: Int = 0,
    val hasProfile: Boolean = false,
) {
    val safeViewers: Int = max(0, viewers)
    val safePendingHelp: Int = max(0, pendingHelp)
}

data class NativeBrowserListResponse(
    val available: Boolean,
    val unavailableReason: String? = null,
    val sandbox: Boolean? = null,
    val browsers: List<NativeBrowserInfo> = emptyList(),
)

/**
 * A browser row carried by `GET [/h/<hostId>]/api/projects` (`BrowserTreeEntry`)
 * or synthesized from `GET /api/browsers` for Home / Mission Control / Inbox surfaces.
 */
data class NativeBrowserTreeEntry(
    val id: String,
    val kind: NativeBrowserScopeKind,
    val label: String,
    val state: NativeBrowserState,
    val pendingHelp: Int = 0,
    val hostId: String? = null,
    val hostLabel: String? = null,
) {
    val safePendingHelp: Int = max(0, pendingHelp)
    val stableId: String = "${hostId ?: "local"}:$id"

    val openRequest: NativeBrowserOpenRequest
        get() = NativeBrowserOpenRequest(
            browserId = id,
            hostId = hostId,
            hostLabel = hostLabel,
            label = label,
        )
}

/** A pending `request_browser_help` handoff surfaced over WS `help` frames or chat/inbox cards. */
data class NativeBrowserHelpPending(
    val helpId: String,
    val chatId: String,
    val chatTitle: String,
    val reason: String,
)

enum class NativeBrowserHelpOutcome(val wireValue: String) {
    DONE("done"),
    CANCEL("cancel"),
    ;

    companion object {
        fun fromWire(raw: String?): NativeBrowserHelpOutcome? = when (raw) {
            "done" -> DONE
            "cancel" -> CANCEL
            else -> null
        }
    }
}

enum class NativeBrowserDialogType(val wireValue: String) {
    ALERT("alert"),
    CONFIRM("confirm"),
    PROMPT("prompt"),
    BEFOREUNLOAD("beforeunload"),
    ;

    companion object {
        fun fromWire(raw: String?): NativeBrowserDialogType? = when (raw) {
            "alert" -> ALERT
            "confirm" -> CONFIRM
            "prompt" -> PROMPT
            "beforeunload" -> BEFOREUNLOAD
            else -> null
        }
    }
}

data class NativeBrowserDialogState(
    val dialogType: NativeBrowserDialogType,
    val message: String,
    val defaultPrompt: String? = null,
)

/**
 * Launch descriptor used to present `NativeBrowserScreen` from `NativeChatScreen`,
 * `AttentionInboxScreen`, `NativeMissionControlScreen`, `NativeHomeScreen`, or `BubbleActivity`.
 */
data class NativeBrowserOpenRequest(
    val browserId: String,
    val hostId: String? = null,
    val hostLabel: String? = null,
    val label: String? = null,
    val initialHelpId: String? = null,
    val initialHelpReason: String? = null,
    val initialChatId: String? = null,
    val initialChatTitle: String? = null,
) {
    val id: String = "${hostId ?: "local"}:$browserId:${initialHelpId ?: "browse"}"

    val fullWebHashRoute: String
        get() = FastPathRouteBuilder.browserHash(browserId = browserId, hostId = hostId)
}

data class NativeBrowserScreencastMetadata(
    val offsetTop: Double = 0.0,
    val pageScaleFactor: Double = 1.0,
    val deviceWidth: Double,
    val deviceHeight: Double,
    val scrollOffsetX: Double = 0.0,
    val scrollOffsetY: Double = 0.0,
    val timestamp: Double? = null,
)

/**
 * Strictly memory-only single-frame container held by [NativeBrowserStore].
 * Never serialized to disk, SharedPreferences, cache, or logs.
 * [wipe] overwrites the raw JPEG byte buffer with zeros in place.
 */
class NativeBrowserFrame(
    val sequence: Long,
    internal val jpegData: ByteArray,
    val metadata: NativeBrowserScreencastMetadata,
) {
    val byteCount: Int
        get() = jpegData.size

    fun wipe() {
        jpegData.fill(0)
    }

    override fun toString(): String =
        "NativeBrowserFrame(sequence=$sequence, bytes=${jpegData.size})"
}

enum class NativeBrowserConnectionState(val wireValue: String, val displayLabel: String) {
    DISCONNECTED("disconnected", "Offline"),
    CONNECTING("connecting", "Connecting"),
    CONNECTED("connected", "Live"),
    RECONNECTING("reconnecting", "Reconnecting"),
    CLOSED("closed", "Closed"),
}

sealed class NativeBrowserError(val userMessage: String) : IOException(userMessage) {
    data object AppLocked : NativeBrowserError("Unlock PocketAgent to open the shared browser.")
    data object NotConfigured : NativeBrowserError("No PocketAgent server is configured.")
    data object Unauthorized : NativeBrowserError("Sign in required to access the shared browser.")
    data object CrossOriginRedirectRefused :
        NativeBrowserError("Refused an unexpected cross-origin redirect from the server.")

    data object InvalidBrowserId : NativeBrowserError("Invalid shared browser identifier.")
    data class Forbidden(val detail: String = "") :
        NativeBrowserError(detail.ifBlank { "Access to this shared browser was refused." })

    data class NotFound(val detail: String = "") :
        NativeBrowserError(detail.ifBlank { "This shared browser was not found." })

    data class ProtocolMismatch(val detail: String = "") : NativeBrowserError(
        detail.ifBlank {
            "Shared browser protocol version mismatch — use Full Web View or update the app."
        },
    )

    data class Unavailable(val detail: String = "") :
        NativeBrowserError(detail.ifBlank { "Shared Chromium is currently unavailable on this host." })

    data class HelpPending(val detail: String = "") :
        NativeBrowserError(detail.ifBlank { "An agent is waiting for help in this browser. Answer it first." })

    data object InvalidUrl :
        NativeBrowserError("Only http(s) addresses can be opened in the browser viewer.")

    data class ServerError(val statusCode: Int, val detail: String = "") :
        NativeBrowserError(detail.ifBlank { "Server returned HTTP $statusCode." })

    data class NetworkError(val detail: String = "") :
        NativeBrowserError(detail.ifBlank { "Browser viewer connection interrupted." })

    val isFatalClose: Boolean
        get() = when (this) {
            is Forbidden,
            is NotFound,
            is ProtocolMismatch,
            Unauthorized,
            CrossOriginRedirectRefused,
            InvalidBrowserId,
            -> true

            AppLocked,
            NotConfigured,
            is Unavailable,
            is HelpPending,
            InvalidUrl,
            is ServerError,
            is NetworkError,
            -> false
        }
}

// ---- Coordinate Mapping & Omnibox Rules (Pure JVM) ----

data class NativeBrowserPoint(val x: Double, val y: Double) {
    companion object {
        val ZERO = NativeBrowserPoint(0.0, 0.0)
    }
}

data class NativeBrowserSize(val width: Double, val height: Double) {
    companion object {
        val ZERO = NativeBrowserSize(0.0, 0.0)
    }
}

data class NativeBrowserRect(
    val left: Double,
    val top: Double,
    val width: Double,
    val height: Double,
)

/**
 * Pure viewport-to-Chromium coordinate transforms under pinch-to-zoom, pan,
 * aspect-fit letterboxing, and Chromium's `pageScaleFactor` (`PA-412`).
 */
object NativeBrowserCoordinateTransform {
    fun aspectFitSize(
        contentSize: NativeBrowserSize,
        viewportSize: NativeBrowserSize,
    ): NativeBrowserSize {
        if (contentSize.width <= 0.0 || contentSize.height <= 0.0 ||
            viewportSize.width <= 0.0 || viewportSize.height <= 0.0
        ) {
            return NativeBrowserSize.ZERO
        }
        val scale = min(viewportSize.width / contentSize.width, viewportSize.height / contentSize.height)
        return NativeBrowserSize(
            width = contentSize.width * scale,
            height = contentSize.height * scale,
        )
    }

    fun clampZoom(scale: Double): Double {
        if (!scale.isFinite()) return NativeBrowserProtocolConstants.MIN_ZOOM_SCALE
        return scale.coerceIn(
            NativeBrowserProtocolConstants.MIN_ZOOM_SCALE,
            NativeBrowserProtocolConstants.MAX_ZOOM_SCALE,
        )
    }

    fun clampedPanOffset(
        panOffset: NativeBrowserPoint,
        zoomScale: Double,
        viewportSize: NativeBrowserSize,
        fittedSize: NativeBrowserSize,
    ): NativeBrowserPoint {
        val clampedZoom = clampZoom(zoomScale)
        val scaledW = fittedSize.width * clampedZoom
        val scaledH = fittedSize.height * clampedZoom
        val maxX = max(0.0, (scaledW - viewportSize.width) / 2.0)
        val maxY = max(0.0, (scaledH - viewportSize.height) / 2.0)
        val px = if (panOffset.x.isFinite()) panOffset.x else 0.0
        val py = if (panOffset.y.isFinite()) panOffset.y else 0.0
        return NativeBrowserPoint(
            x = px.coerceIn(-maxX, maxX),
            y = py.coerceIn(-maxY, maxY),
        )
    }

    /**
     * Computes the updated `(zoomScale, panOffset)` that keeps [focusPoint] anchored
     * beneath the user's fingers during a pinch-to-zoom gesture.
     */
    fun zoomAroundFocus(
        currentZoom: Double,
        currentPan: NativeBrowserPoint,
        newZoom: Double,
        focusPoint: NativeBrowserPoint,
        viewportSize: NativeBrowserSize,
        contentSize: NativeBrowserSize,
    ): Pair<Double, NativeBrowserPoint> {
        val oldZoom = clampZoom(currentZoom)
        val targetZoom = clampZoom(newZoom)
        val fitted = aspectFitSize(contentSize, viewportSize)
        if (fitted.width <= 0.0 || fitted.height <= 0.0 || oldZoom <= 0.0) {
            return targetZoom to NativeBrowserPoint.ZERO
        }
        val ratio = targetZoom / oldZoom
        val fx = focusPoint.x - viewportSize.width / 2.0
        val fy = focusPoint.y - viewportSize.height / 2.0
        val nextPan = NativeBrowserPoint(
            x = fx - (fx - currentPan.x) * ratio,
            y = fy - (fy - currentPan.y) * ratio,
        )
        val clamped = clampedPanOffset(nextPan, targetZoom, viewportSize, fitted)
        return targetZoom to clamped
    }

    /**
     * Computes the rendered frame rectangle inside [viewportSize] after applying
     * center-anchored pinch zoom ([zoomScale]) and clamped pan ([panOffset]).
     */
    fun renderedFrameRect(
        viewportSize: NativeBrowserSize,
        contentSize: NativeBrowserSize,
        zoomScale: Double,
        panOffset: NativeBrowserPoint,
    ): NativeBrowserRect {
        val fitted = aspectFitSize(contentSize = contentSize, viewportSize = viewportSize)
        if (fitted.width <= 0.0 || fitted.height <= 0.0) {
            return NativeBrowserRect(0.0, 0.0, 0.0, 0.0)
        }
        val clampedZoom = clampZoom(zoomScale)
        val clampedPan = clampedPanOffset(
            panOffset = panOffset,
            zoomScale = clampedZoom,
            viewportSize = viewportSize,
            fittedSize = fitted,
        )
        val width = fitted.width * clampedZoom
        val height = fitted.height * clampedZoom
        val centerX = viewportSize.width / 2.0 + clampedPan.x
        val centerY = viewportSize.height / 2.0 + clampedPan.y
        return NativeBrowserRect(
            left = centerX - width / 2.0,
            top = centerY - height / 2.0,
            width = width,
            height = height,
        )
    }

    /**
     * Maps a touch/pointer coordinate in the viewport directly into Chromium's layout
     * CSS pixel coordinate space for `Input.dispatchMouseEvent`, accounting for
     * aspect-fit bounds, pinch-to-zoom, pan offset, and `pageScaleFactor`.
     *
     * Matches `framePointToPage` in `apps/web/src/agent/browser-input.ts`:
     * `fx = clamp((touchX - rect.left) / rect.width, 0, 1)`, then
     * `x = round((fx * deviceWidth / pageScaleFactor) * 10) / 10`.
     */
    fun viewportPointToChromium(
        touchPoint: NativeBrowserPoint,
        viewportSize: NativeBrowserSize,
        metadata: NativeBrowserScreencastMetadata,
        zoomScale: Double = 1.0,
        panOffset: NativeBrowserPoint = NativeBrowserPoint.ZERO,
        contentSize: NativeBrowserSize? = null,
    ): NativeBrowserPoint? {
        val effectiveContent = contentSize ?: NativeBrowserSize(
            width = metadata.deviceWidth,
            height = metadata.deviceHeight,
        )
        val rect = renderedFrameRect(
            viewportSize = viewportSize,
            contentSize = effectiveContent,
            zoomScale = zoomScale,
            panOffset = panOffset,
        )
        return framePointToChromium(touchPoint = touchPoint, frameRect = rect, metadata = metadata)
    }

    fun framePointToChromium(
        touchPoint: NativeBrowserPoint,
        frameRect: NativeBrowserRect,
        metadata: NativeBrowserScreencastMetadata,
    ): NativeBrowserPoint? {
        if (frameRect.width <= 0.0 || frameRect.height <= 0.0 ||
            metadata.deviceWidth <= 0.0 || metadata.deviceHeight <= 0.0 ||
            !touchPoint.x.isFinite() || !touchPoint.y.isFinite()
        ) {
            return null
        }
        val scale = if (metadata.pageScaleFactor > 0.0 && metadata.pageScaleFactor.isFinite()) {
            metadata.pageScaleFactor
        } else {
            1.0
        }
        val fx = ((touchPoint.x - frameRect.left) / frameRect.width).coerceIn(0.0, 1.0)
        val fy = ((touchPoint.y - frameRect.top) / frameRect.height).coerceIn(0.0, 1.0)
        val x = round((fx * metadata.deviceWidth) / scale * 10.0) / 10.0
        val y = round((fy * metadata.deviceHeight) / scale * 10.0) / 10.0
        return NativeBrowserPoint(x = x, y = y)
    }

    /**
     * Converts a finger drag delta on the rendered frame into Chromium `mouseWheel`
     * deltas (screen px; NOT divided by `pageScaleFactor`, matching `browser-input.ts`).
     */
    fun wheelDeltaForDrag(
        deltaX: Double,
        deltaY: Double,
        metadata: NativeBrowserScreencastMetadata,
        renderedFrameWidth: Double,
        renderedFrameHeight: Double,
    ): NativeBrowserPoint {
        val wx = if (renderedFrameWidth > 0.0 && deltaX.isFinite()) {
            round(-deltaX * (metadata.deviceWidth / renderedFrameWidth))
        } else {
            0.0
        }
        val wy = if (renderedFrameHeight > 0.0 && deltaY.isFinite()) {
            round(-deltaY * (metadata.deviceHeight / renderedFrameHeight))
        } else {
            0.0
        }
        return NativeBrowserPoint(x = if (wx == -0.0) 0.0 else wx, y = if (wy == -0.0) 0.0 else wy)
    }
}

/**
 * Address bar omnibox rules matching `resolveOmnibox` / `isViewerNavigableUrl`
 * in `packages/protocol/src/browser.ts` and `apps/web/src/agent/browser-input.ts`.
 */
object NativeBrowserOmnibox {
    const val SEARCH_BASE_URL: String = "https://www.google.com/search?q="
    private val forbiddenPrefixes = listOf(
        "about:",
        "javascript:",
        "data:",
        "file:",
        "chrome:",
        "view-source:",
        "mailto:",
        "blob:",
    )

    fun isViewerNavigableUrl(raw: String): Boolean {
        val trimmed = raw.trim()
        if (trimmed.isEmpty() || trimmed.length > NativeBrowserProtocolConstants.MAX_NAVIGATE_URL_LENGTH) {
            return false
        }
        val uri = try {
            URI(trimmed)
        } catch (_: Exception) {
            return false
        }
        val scheme = uri.scheme?.lowercase() ?: return false
        if (scheme != "http" && scheme != "https") return false
        val host = uri.host ?: return false
        return host.isNotEmpty()
    }

    /**
     * Resolves typed address bar text to an `http(s)` URL or Google search URL,
     * returning `null` for empty text or forbidden schemes (`file:`, `javascript:`, `data:`, etc.).
     */
    fun resolve(raw: String): String? {
        val text = raw.trim()
        if (text.isEmpty()) return null

        val lower = text.lowercase()
        if (forbiddenPrefixes.any { lower.startsWith(it) }) {
            return null
        }

        val schemeSep = text.indexOf("://")
        if (schemeSep > 0) {
            val scheme = text.substring(0, schemeSep)
            if (scheme.all { it.isLetterOrDigit() || it == '+' || it == '.' || it == '-' }) {
                return if (isViewerNavigableUrl(text)) text else null
            }
        }

        fun makeSearch(): String? {
            val encoded = try {
                URLEncoder.encode(text, Charsets.UTF_8.name()).replace("+", "%20")
            } catch (_: Exception) {
                return null
            }
            val url = "$SEARCH_BASE_URL$encoded"
            return if (isViewerNavigableUrl(url)) url else null
        }

        if (text.any { it.isWhitespace() }) {
            return makeSearch()
        }

        val sepIdx = text.indexOfFirst { it == '/' || it == '?' || it == '#' }
        val hostPortPart = if (sepIdx >= 0) text.substring(0, sepIdx) else text
        val atIdx = hostPortPart.lastIndexOf('@')
        val withoutUserInfo = if (atIdx >= 0) hostPortPart.substring(atIdx + 1) else hostPortPart

        val host: String
        val hasPort: Boolean
        if (withoutUserInfo.startsWith("[")) {
            val closeBracket = withoutUserInfo.indexOf(']')
            if (closeBracket > 0) {
                host = withoutUserInfo.substring(0, closeBracket + 1)
                hasPort = closeBracket + 1 < withoutUserInfo.length && withoutUserInfo[closeBracket + 1] == ':'
            } else {
                host = withoutUserInfo
                hasPort = false
            }
        } else {
            val colonIdx = withoutUserInfo.lastIndexOf(':')
            if (colonIdx > 0) {
                val portStr = withoutUserInfo.substring(colonIdx + 1)
                if (portStr.isNotEmpty() && portStr.length <= 5 && portStr.all { it.isDigit() }) {
                    host = withoutUserInfo.substring(0, colonIdx)
                    hasPort = true
                } else {
                    host = withoutUserInfo
                    hasPort = false
                }
            } else {
                host = withoutUserInfo
                hasPort = false
            }
        }

        val candidate = when {
            isLocalHost(host) || (hasPort && isValidHostnameChars(host)) -> "http://$text"
            looksLikeDomain(host) -> "https://$text"
            else -> null
        }
        if (candidate != null && isViewerNavigableUrl(candidate)) {
            return candidate
        }
        return makeSearch()
    }

    private fun isLocalHost(host: String): Boolean {
        val h = host.lowercase()
        if (h == "localhost" || h.startsWith("[")) return true
        val parts = h.split('.')
        if (parts.size == 4 && parts.all { it.isNotEmpty() && it.length <= 3 && it.all { c -> c.isDigit() } }) {
            return true
        }
        return h.endsWith(".localhost") ||
            h.endsWith(".local") ||
            h.endsWith(".lan") ||
            h.endsWith(".internal") ||
            h.endsWith(".home.arpa")
    }

    private fun isValidHostnameChars(host: String): Boolean =
        host.isNotEmpty() && host.all { it.isLetterOrDigit() || it == '.' || it == '-' }

    private fun looksLikeDomain(host: String): Boolean {
        val trimmed = host.removeSuffix(".")
        val labels = trimmed.split('.')
        if (labels.size < 2) return false
        val tld = labels.last()
        if (tld.length !in 2..63) return false
        val validTld = tld.startsWith("xn--") || tld.all { it.isLetter() }
        if (!validTld) return false
        return labels.all { label ->
            label.isNotEmpty() && label.all { it.isLetterOrDigit() || it == '-' }
        }
    }
}

// ---- Client & Server WebSocket Frame Models ----

enum class NativeBrowserMouseEvent(val wireValue: String) {
    MOUSE_MOVED("mouseMoved"),
    MOUSE_PRESSED("mousePressed"),
    MOUSE_RELEASED("mouseReleased"),
    MOUSE_WHEEL("mouseWheel"),
}

enum class NativeBrowserMouseButton(val wireValue: String) {
    NONE("none"),
    LEFT("left"),
    MIDDLE("middle"),
    RIGHT("right"),
}

enum class NativeBrowserKeyEvent(val wireValue: String) {
    KEY_DOWN("keyDown"),
    KEY_UP("keyUp"),
}

/** Closed set of navigation & editing keys forwarded explicitly on manual user action. */
enum class NativeBrowserNavigationKey(val wireValue: String, val keyCode: Int, val shortLabel: String) {
    ENTER("Enter", 13, "⏎"),
    BACKSPACE("Backspace", 8, "⌫"),
    TAB("Tab", 9, "Tab"),
    ESCAPE("Escape", 27, "Esc"),
    DELETE("Delete", 46, "Del"),
    ARROW_LEFT("ArrowLeft", 37, "←"),
    ARROW_UP("ArrowUp", 38, "↑"),
    ARROW_RIGHT("ArrowRight", 39, "→"),
    ARROW_DOWN("ArrowDown", 40, "↓"),
    HOME("Home", 36, "Home"),
    END("End", 35, "End"),
    PAGE_UP("PageUp", 33, "PgUp"),
    PAGE_DOWN("PageDown", 34, "PgDn"),
    ;

    val textOnKeyDown: String?
        get() = if (this == ENTER) "\r" else null
}

/**
 * Decoded server-to-client WebSocket messages from `GET [/h/<hostId>]/api/browser/:id/ws?v=1`.
 * Unknown future frame types decode as [Unknown] rather than crashing.
 */
sealed class NativeBrowserServerMessage {
    data class Hello(
        val version: Int,
        val browser: NativeBrowserInfo,
        val sandbox: Boolean?,
    ) : NativeBrowserServerMessage()

    class Frame(
        val jpegData: ByteArray,
        val metadata: NativeBrowserScreencastMetadata,
    ) : NativeBrowserServerMessage() {
        override fun toString(): String = "Frame(bytes=${jpegData.size})"
    }

    data class Tabs(val tabs: List<NativeBrowserTab>) : NativeBrowserServerMessage()
    data class Url(val url: String, val title: String) : NativeBrowserServerMessage()
    data class Dialog(val dialog: NativeBrowserDialogState) : NativeBrowserServerMessage()
    data object DialogClosed : NativeBrowserServerMessage()
    data class AgentActivity(val url: String) : NativeBrowserServerMessage()
    data class AgentControl(val active: Boolean, val tool: String?) : NativeBrowserServerMessage()
    data class Help(val pending: List<NativeBrowserHelpPending>) : NativeBrowserServerMessage()
    data class Editable(val editable: Boolean) : NativeBrowserServerMessage()
    class Clipboard(val text: String, val truncated: Boolean) : NativeBrowserServerMessage() {
        override fun toString(): String = "Clipboard(chars=${text.length}, truncated=$truncated)"
    }

    data class Error(val message: String) : NativeBrowserServerMessage()
    data class Closed(val reason: String) : NativeBrowserServerMessage()
    data class Unknown(val type: String) : NativeBrowserServerMessage()

    companion object {
        private val json = Json { ignoreUnknownKeys = true; isLenient = true }
        private val base64Decoder = Base64.getMimeDecoder()
        private const val MAX_BASE64_CHARS: Int =
            (NativeBrowserProtocolConstants.MAX_SINGLE_FRAME_BYTES * 4) / 3 + 64

        fun parse(text: String): NativeBrowserServerMessage? {
            val root = try {
                json.parseToJsonElement(text) as? JsonObject
            } catch (_: Exception) {
                return null
            } ?: return null
            val type = root.bStr("type") ?: return null
            return when (type) {
                "hello" -> {
                    val version = root.bInt("version") ?: return null
                    val browserObj = root["browser"] as? JsonObject ?: return null
                    val browser = NativeBrowserJsonDecoder.parseBrowserInfo(browserObj) ?: return null
                    Hello(version = version, browser = browser, sandbox = root.bBool("sandbox"))
                }

                "frame" -> {
                    val b64 = root.bStr("data") ?: return null
                    if (b64.isEmpty() || b64.length > MAX_BASE64_CHARS) return null
                    val metaObj = root["metadata"] as? JsonObject ?: return null
                    val deviceWidth = metaObj.bDouble("deviceWidth") ?: return null
                    val deviceHeight = metaObj.bDouble("deviceHeight") ?: return null
                    val decoded = try {
                        base64Decoder.decode(b64)
                    } catch (_: Exception) {
                        return null
                    }
                    if (decoded.isEmpty() || decoded.size > NativeBrowserProtocolConstants.MAX_SINGLE_FRAME_BYTES) {
                        decoded.fill(0)
                        return null
                    }
                    val metadata = NativeBrowserScreencastMetadata(
                        offsetTop = metaObj.bDouble("offsetTop") ?: 0.0,
                        pageScaleFactor = metaObj.bDouble("pageScaleFactor") ?: 1.0,
                        deviceWidth = deviceWidth,
                        deviceHeight = deviceHeight,
                        scrollOffsetX = metaObj.bDouble("scrollOffsetX") ?: 0.0,
                        scrollOffsetY = metaObj.bDouble("scrollOffsetY") ?: 0.0,
                        timestamp = metaObj.bDouble("timestamp"),
                    )
                    Frame(jpegData = decoded, metadata = metadata)
                }

                "tabs" -> {
                    val arr = root["tabs"] as? JsonArray
                    Tabs(arr?.mapNotNull { (it as? JsonObject)?.let(NativeBrowserJsonDecoder::parseTab) }.orEmpty())
                }

                "url" -> Url(url = root.bStr("url").orEmpty(), title = root.bStr("title").orEmpty())

                "dialog" -> {
                    val dialogType = NativeBrowserDialogType.fromWire(root.bStr("dialogType")) ?: return null
                    Dialog(
                        NativeBrowserDialogState(
                            dialogType = dialogType,
                            message = root.bStr("message").orEmpty(),
                            defaultPrompt = root.bStr("defaultPrompt"),
                        ),
                    )
                }

                "dialog-closed" -> DialogClosed
                "agent-activity" -> AgentActivity(url = root.bStr("url").orEmpty())
                "agent-control" -> AgentControl(
                    active = root.bBool("active") ?: false,
                    tool = root.bStr("tool"),
                )

                "help" -> {
                    val arr = root["pending"] as? JsonArray
                    val items = arr?.mapNotNull { el ->
                        val obj = el as? JsonObject ?: return@mapNotNull null
                        val helpId = obj.bStr("helpId") ?: return@mapNotNull null
                        NativeBrowserHelpPending(
                            helpId = helpId,
                            chatId = obj.bStr("chatId").orEmpty(),
                            chatTitle = obj.bStr("chatTitle").orEmpty(),
                            reason = obj.bStr("reason").orEmpty(),
                        )
                    }.orEmpty()
                    Help(items)
                }

                "editable" -> Editable(root.bBool("editable") ?: false)

                "clipboard" -> Clipboard(
                    text = root.bStr("text").orEmpty(),
                    truncated = root.bBool("truncated") ?: false,
                )

                "error" -> Error(root.bStr("message") ?: "Browser error.")
                "closed" -> Closed(root.bStr("reason") ?: "Browser closed.")
                else -> Unknown(type)
            }
        }
    }
}

/** Shared pure-JVM JSON decoder for `/api/browsers*` payloads and WS `hello`/`tabs` objects. */
object NativeBrowserJsonDecoder {
    private val json = Json { ignoreUnknownKeys = true; isLenient = true }

    fun parseListResponse(rawJson: String): NativeBrowserListResponse? {
        val root = try {
            json.parseToJsonElement(rawJson) as? JsonObject
        } catch (_: Exception) {
            return null
        } ?: return null
        val available = root.bBool("available") ?: return null
        val browsers = (root["browsers"] as? JsonArray)
            ?.mapNotNull { (it as? JsonObject)?.let(::parseBrowserInfo) }
            .orEmpty()
        return NativeBrowserListResponse(
            available = available,
            unavailableReason = root.bStr("unavailableReason"),
            sandbox = root.bBool("sandbox"),
            browsers = browsers,
        )
    }

    fun parseBrowserInfo(rawJson: String): NativeBrowserInfo? {
        val root = try {
            json.parseToJsonElement(rawJson) as? JsonObject
        } catch (_: Exception) {
            return null
        } ?: return null
        return parseBrowserInfo(root)
    }

    internal fun parseBrowserInfo(obj: JsonObject): NativeBrowserInfo? {
        val id = obj.bStr("id")?.takeIf { NativeBrowserIdValidator.isValid(it) } ?: return null
        val kind = NativeBrowserScopeKind.fromWire(obj.bStr("kind")) ?: return null
        val label = obj.bStr("label") ?: return null
        val state = NativeBrowserState.fromWire(obj.bStr("state")) ?: return null
        val tabs = (obj["tabs"] as? JsonArray)
            ?.mapNotNull { (it as? JsonObject)?.let(::parseTab) }
            .orEmpty()
        return NativeBrowserInfo(
            id = id,
            kind = kind,
            label = label,
            state = state,
            cdpUrl = obj.bStr("cdpUrl"),
            tabs = tabs,
            viewers = obj.bInt("viewers") ?: 0,
            pendingHelp = obj.bInt("pendingHelp") ?: 0,
            hasProfile = obj.bBool("hasProfile") ?: false,
        )
    }

    internal fun parseTab(obj: JsonObject): NativeBrowserTab? {
        val id = obj.bStr("id") ?: return null
        return NativeBrowserTab(
            id = id,
            url = obj.bStr("url").orEmpty(),
            title = obj.bStr("title").orEmpty(),
            selected = obj.bBool("selected") ?: false,
        )
    }
}

private fun JsonObject.bStr(key: String): String? =
    runCatching { this[key]?.jsonPrimitive?.contentOrNull }.getOrNull()

private fun JsonObject.bInt(key: String): Int? =
    runCatching { this[key]?.jsonPrimitive?.intOrNull }.getOrNull()

private fun JsonObject.bDouble(key: String): Double? =
    runCatching { this[key]?.jsonPrimitive?.doubleOrNull }.getOrNull()

private fun JsonObject.bBool(key: String): Boolean? =
    runCatching { this[key]?.jsonPrimitive?.booleanOrNull }.getOrNull()

/** Unresolved `browser_help_request` extracted from a Pocket Agent chat's history events. */
data class PendingBrowserHelpEvent(
    val id: String,
    val browserId: String,
    val reason: String,
)

/** Shared helper extracting the latest unresolved `browser_help_request` from chat history events. */
fun findPendingBrowserHelpEvent(events: List<NativeChatEvent>): PendingBrowserHelpEvent? {
    val resolved = HashSet<String>()
    val requests = ArrayList<PendingBrowserHelpEvent>()
    for (event in events) {
        when (event) {
            is NativeChatEvent.BrowserHelpRequest -> {
                if (NativeBrowserIdValidator.isValid(event.browserId)) {
                    requests.add(PendingBrowserHelpEvent(event.id, event.browserId, event.reason))
                }
            }

            is NativeChatEvent.BrowserHelpResolved -> resolved.add(event.id)
            else -> Unit
        }
    }
    return requests.lastOrNull { it.id !in resolved }
}

// ---- Pure Request & Client Frame Builders ----

object NativeBrowserRequestBuilder {
    fun listBrowsersRequest(
        baseUrlString: String,
        hostId: String?,
        cookieHeader: String,
    ): HttpRequest? = makeRequest(
        baseUrlString = baseUrlString,
        path = "${FastPathRouteBuilder.hostPrefix(hostId)}/api/browsers",
        method = "GET",
        cookieHeader = cookieHeader,
    )

    fun scopeRequest(
        baseUrlString: String,
        hostId: String?,
        sessionId: String? = null,
        plannerChatId: String? = null,
        cookieHeader: String,
    ): HttpRequest? {
        val query = when {
            sessionId != null && NativeChromeValidator.isValidOpaqueId(sessionId) ->
                "sessionId=${FastPathRouteBuilder.encodeSegment(sessionId)}"

            plannerChatId != null && NativeChromeValidator.isValidOpaqueId(plannerChatId) ->
                "plannerChatId=${FastPathRouteBuilder.encodeSegment(plannerChatId)}"

            else -> return null
        }
        return makeRequest(
            baseUrlString = baseUrlString,
            path = "${FastPathRouteBuilder.hostPrefix(hostId)}/api/browsers/scope?$query",
            method = "GET",
            cookieHeader = cookieHeader,
        )
    }

    fun startBrowserRequest(
        baseUrlString: String,
        hostId: String?,
        browserId: String,
        cookieHeader: String,
    ): HttpRequest? {
        if (!NativeBrowserIdValidator.isValid(browserId)) return null
        val enc = FastPathRouteBuilder.encodeSegment(browserId)
        return makeRequest(
            baseUrlString = baseUrlString,
            path = "${FastPathRouteBuilder.hostPrefix(hostId)}/api/browsers/$enc/start",
            method = "POST",
            cookieHeader = cookieHeader,
        )
    }

    fun stopBrowserRequest(
        baseUrlString: String,
        hostId: String?,
        browserId: String,
        cookieHeader: String,
    ): HttpRequest? {
        if (!NativeBrowserIdValidator.isValid(browserId)) return null
        val enc = FastPathRouteBuilder.encodeSegment(browserId)
        return makeRequest(
            baseUrlString = baseUrlString,
            path = "${FastPathRouteBuilder.hostPrefix(hostId)}/api/browsers/$enc/stop",
            method = "POST",
            cookieHeader = cookieHeader,
        )
    }

    fun resolveHelpRequest(
        baseUrlString: String,
        hostId: String?,
        browserId: String,
        helpId: String,
        outcome: NativeBrowserHelpOutcome,
        cookieHeader: String,
    ): HttpRequest? {
        if (!NativeBrowserIdValidator.isValid(browserId) ||
            !NativeChromeValidator.isValidOpaqueId(helpId)
        ) {
            return null
        }
        val encBrowser = FastPathRouteBuilder.encodeSegment(browserId)
        val encHelp = FastPathRouteBuilder.encodeSegment(helpId)
        val body = Json.encodeToString(
            buildJsonObject { put("outcome", outcome.wireValue) },
        ).toByteArray(Charsets.UTF_8)
        return makeRequest(
            baseUrlString = baseUrlString,
            path = "${FastPathRouteBuilder.hostPrefix(hostId)}/api/browsers/$encBrowser/help/$encHelp",
            method = "POST",
            cookieHeader = cookieHeader,
            jsonBody = body,
        )
    }

    fun webSocketUrl(
        baseUrlString: String,
        hostId: String?,
        browserId: String,
        protocolVersion: Int = NativeBrowserProtocolConstants.PROTOCOL_VERSION,
    ): String? {
        if (!NativeBrowserIdValidator.isValid(browserId)) return null
        val normalized = try {
            ServerURLNormalizer.normalize(baseUrlString)
        } catch (_: Exception) {
            return null
        }
        val wsBase = when {
            normalized.startsWith("https://", ignoreCase = true) ->
                "wss://${normalized.substring(8)}"

            normalized.startsWith("http://", ignoreCase = true) ->
                "ws://${normalized.substring(7)}"

            else -> return null
        }
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val encBrowser = FastPathRouteBuilder.encodeSegment(browserId)
        return "$wsBase$prefix/api/browser/$encBrowser/ws?v=$protocolVersion"
    }

    fun isWebSocketSameOrigin(wsUrl: String, originGuard: OriginGuard): Boolean =
        NativeChatRequestBuilder.isWebSocketSameOrigin(wsUrl = wsUrl, originGuard = originGuard)

    // ---- Client -> Server Wire Frame Encoders ----

    fun encodeVisibleFrame(visible: Boolean): String =
        Json.encodeToString(buildJsonObject {
            put("type", "visible")
            put("visible", visible)
        })

    fun encodeResizeFrame(
        width: Int,
        height: Int,
        deviceScaleFactor: Double,
        mobile: Boolean,
    ): String {
        val clampedW = width.coerceIn(
            NativeBrowserProtocolConstants.MIN_VIEWPORT_DIMENSION,
            NativeBrowserProtocolConstants.MAX_VIEWPORT_DIMENSION,
        )
        val clampedH = height.coerceIn(
            NativeBrowserProtocolConstants.MIN_VIEWPORT_DIMENSION,
            NativeBrowserProtocolConstants.MAX_VIEWPORT_DIMENSION,
        )
        val safeScale = if (deviceScaleFactor.isFinite()) deviceScaleFactor else 1.0
        val clampedScale = safeScale.coerceIn(
            NativeBrowserProtocolConstants.MIN_DEVICE_SCALE_FACTOR,
            NativeBrowserProtocolConstants.MAX_RENDER_DEVICE_SCALE_FACTOR,
        )
        return Json.encodeToString(buildJsonObject {
            put("type", "resize")
            put("width", clampedW)
            put("height", clampedH)
            put("deviceScaleFactor", clampedScale)
            put("mobile", mobile)
        })
    }

    fun encodeMouseFrame(
        event: NativeBrowserMouseEvent,
        x: Double,
        y: Double,
        button: NativeBrowserMouseButton? = null,
        clickCount: Int? = null,
        deltaX: Double? = null,
        deltaY: Double? = null,
        modifiers: Int? = null,
    ): String? {
        if (!x.isFinite() || !y.isFinite()) return null
        return Json.encodeToString(buildJsonObject {
            put("type", "mouse")
            put("event", event.wireValue)
            put("x", x.coerceIn(-100_000.0, 100_000.0))
            put("y", y.coerceIn(-100_000.0, 100_000.0))
            if (button != null) put("button", button.wireValue)
            if (clickCount != null) put("clickCount", clickCount.coerceIn(0, 3))
            if (event == NativeBrowserMouseEvent.MOUSE_WHEEL) {
                if (deltaX != null && deltaX.isFinite()) put("deltaX", deltaX.coerceIn(-100_000.0, 100_000.0))
                if (deltaY != null && deltaY.isFinite()) put("deltaY", deltaY.coerceIn(-100_000.0, 100_000.0))
            }
            if (modifiers != null && modifiers > 0) put("modifiers", modifiers.coerceIn(0, 15))
        })
    }

    fun encodeKeyFrame(
        event: NativeBrowserKeyEvent,
        key: String,
        code: String,
        keyCode: Int? = null,
        text: String? = null,
        modifiers: Int? = null,
    ): String? {
        if (key.isEmpty() || key.length > 32 || code.isEmpty() || code.length > 32) return null
        return Json.encodeToString(buildJsonObject {
            put("type", "key")
            put("event", event.wireValue)
            put("key", key)
            put("code", code)
            if (keyCode != null) put("keyCode", keyCode.coerceIn(0, 255))
            if (!text.isNullOrEmpty() && text.length <= 4) put("text", text)
            if (modifiers != null && modifiers > 0) put("modifiers", modifiers.coerceIn(0, 15))
        })
    }

    fun encodeInsertTextFrame(text: String): String? {
        if (text.isEmpty()) return null
        val bounded = if (text.length > NativeBrowserProtocolConstants.MAX_INSERT_TEXT_CHARS) {
            var end = NativeBrowserProtocolConstants.MAX_INSERT_TEXT_CHARS
            if (end > 0 && Character.isHighSurrogate(text[end - 1])) end -= 1
            text.substring(0, max(1, end))
        } else {
            text
        }
        return Json.encodeToString(buildJsonObject {
            put("type", "insertText")
            put("text", bounded)
        })
    }

    fun encodeNavigateFrame(url: String): String? {
        if (!NativeBrowserOmnibox.isViewerNavigableUrl(url)) return null
        return Json.encodeToString(buildJsonObject {
            put("type", "navigate")
            put("url", url)
        })
    }

    fun encodeSimpleActionFrame(type: String): String =
        Json.encodeToString(buildJsonObject { put("type", type) })

    fun encodeTabSelectFrame(tabId: String): String? {
        if (tabId.isEmpty() || tabId.length > 128) return null
        return Json.encodeToString(buildJsonObject {
            put("type", "tab-select")
            put("tabId", tabId)
        })
    }

    fun encodeTabCloseFrame(tabId: String): String? {
        if (tabId.isEmpty() || tabId.length > 128) return null
        return Json.encodeToString(buildJsonObject {
            put("type", "tab-close")
            put("tabId", tabId)
        })
    }

    fun encodeDialogAcceptFrame(promptText: String? = null): String =
        Json.encodeToString(buildJsonObject {
            put("type", "dialog-accept")
            if (promptText != null) {
                val bounded = if (promptText.length > NativeBrowserProtocolConstants.MAX_PROMPT_TEXT_CHARS) {
                    promptText.substring(0, NativeBrowserProtocolConstants.MAX_PROMPT_TEXT_CHARS)
                } else {
                    promptText
                }
                put("promptText", bounded)
            }
        })

    private fun makeRequest(
        baseUrlString: String,
        path: String,
        method: String,
        cookieHeader: String,
        jsonBody: ByteArray? = null,
    ): HttpRequest? {
        val normalized = try {
            ServerURLNormalizer.normalize(baseUrlString)
        } catch (_: Exception) {
            return null
        }
        val origin = Origin.fromUrlString(normalized) ?: return null
        val headers = buildMap {
            put("Accept", "application/json")
            put("Cookie", cookieHeader)
            if (method != "GET" && method != "HEAD") {
                put("Origin", origin.serialized)
            }
            if (jsonBody != null) {
                put("Content-Type", "application/json")
            }
        }
        return HttpRequest(
            url = "$normalized$path",
            method = method,
            headers = headers,
            body = jsonBody,
        )
    }
}

// ---- Live Socket & Authenticated Client Seams ----

interface NativeBrowserSocket {
    suspend fun sendFrame(jsonString: String)
    fun close()
}

fun interface NativeBrowserWebSocketFactory {
    fun connect(
        wsUrl: String,
        cookieHeader: String,
        originGuard: OriginGuard,
        onMessage: (NativeBrowserServerMessage) -> Unit,
        onClosed: (NativeBrowserError?) -> Unit,
    ): NativeBrowserSocket
}

interface NativeBrowserService {
    suspend fun listBrowsers(
        profile: ServerProfile,
        hostId: String?,
    ): NativeBrowserListResponse

    suspend fun startBrowser(
        profile: ServerProfile,
        hostId: String?,
        browserId: String,
    ): NativeBrowserInfo

    suspend fun stopBrowser(
        profile: ServerProfile,
        hostId: String?,
        browserId: String,
    ): NativeBrowserInfo?

    suspend fun resolveHelp(
        profile: ServerProfile,
        hostId: String?,
        browserId: String,
        helpId: String,
        outcome: NativeBrowserHelpOutcome,
    ): String?

    suspend fun connectViewer(
        profile: ServerProfile,
        hostId: String?,
        browserId: String,
        onMessage: (NativeBrowserServerMessage) -> Unit,
        onClosed: (NativeBrowserError?) -> Unit,
    ): NativeBrowserSocket
}

@Serializable
private data class BrowserErrorEnvelopeDto(
    val error: Body? = null,
) {
    @Serializable
    data class Body(
        val code: String? = null,
        val message: String? = null,
    )
}

@Serializable
private data class BrowserHelpResolvedResponseDto(
    val ok: Boolean? = null,
    val chatId: String? = null,
)

/**
 * Origin-scoped, cookie-authenticated native Shared Browser client (`PA-412`).
 *
 * Consumes existing `/api/browsers*` and `/api/browser/:id/ws?v=1` endpoints
 * (with Hub `/h/<hostId>` prefixing) via [OriginGuard] + [SameOriginRedirectPolicy].
 * Never writes screencast frames or manual user input to disk, cache, or logs.
 */
class NativeBrowserClient(
    private val transport: HeadlessHttpTransport,
    private val webSocketFactory: NativeBrowserWebSocketFactory,
    private val cookieHeaderProvider: (Origin) -> String?,
) : NativeBrowserService {

    override suspend fun listBrowsers(
        profile: ServerProfile,
        hostId: String?,
    ): NativeBrowserListResponse {
        val (normalized, originGuard, cookieHeader) = authenticatedContext(profile)
        val req = NativeBrowserRequestBuilder.listBrowsersRequest(
            baseUrlString = normalized,
            hostId = hostId,
            cookieHeader = cookieHeader,
        ) ?: throw NativeBrowserError.NotConfigured
        val resp = perform(req, originGuard)
        if (resp.statusCode !in 200..299) {
            throw mapHttpError(resp.statusCode, resp.body)
        }
        return NativeBrowserJsonDecoder.parseListResponse(resp.body.toString(Charsets.UTF_8))
            ?: throw NativeBrowserError.ServerError(resp.statusCode, "Invalid browser list payload.")
    }

    override suspend fun startBrowser(
        profile: ServerProfile,
        hostId: String?,
        browserId: String,
    ): NativeBrowserInfo {
        if (!NativeBrowserIdValidator.isValid(browserId)) {
            throw NativeBrowserError.InvalidBrowserId
        }
        val (normalized, originGuard, cookieHeader) = authenticatedContext(profile)
        val req = NativeBrowserRequestBuilder.startBrowserRequest(
            baseUrlString = normalized,
            hostId = hostId,
            browserId = browserId,
            cookieHeader = cookieHeader,
        ) ?: throw NativeBrowserError.NotConfigured
        val resp = perform(req, originGuard)
        if (resp.statusCode !in 200..299) {
            throw mapHttpError(resp.statusCode, resp.body)
        }
        return NativeBrowserJsonDecoder.parseBrowserInfo(resp.body.toString(Charsets.UTF_8))
            ?: throw NativeBrowserError.ServerError(resp.statusCode, "Invalid browser start payload.")
    }

    override suspend fun stopBrowser(
        profile: ServerProfile,
        hostId: String?,
        browserId: String,
    ): NativeBrowserInfo? {
        if (!NativeBrowserIdValidator.isValid(browserId)) {
            throw NativeBrowserError.InvalidBrowserId
        }
        val (normalized, originGuard, cookieHeader) = authenticatedContext(profile)
        val req = NativeBrowserRequestBuilder.stopBrowserRequest(
            baseUrlString = normalized,
            hostId = hostId,
            browserId = browserId,
            cookieHeader = cookieHeader,
        ) ?: throw NativeBrowserError.NotConfigured
        val resp = perform(req, originGuard)
        if (resp.statusCode !in 200..299) {
            throw mapHttpError(resp.statusCode, resp.body)
        }
        return NativeBrowserJsonDecoder.parseBrowserInfo(resp.body.toString(Charsets.UTF_8))
    }

    override suspend fun resolveHelp(
        profile: ServerProfile,
        hostId: String?,
        browserId: String,
        helpId: String,
        outcome: NativeBrowserHelpOutcome,
    ): String? {
        if (!NativeBrowserIdValidator.isValid(browserId)) {
            throw NativeBrowserError.InvalidBrowserId
        }
        val (normalized, originGuard, cookieHeader) = authenticatedContext(profile)
        val req = NativeBrowserRequestBuilder.resolveHelpRequest(
            baseUrlString = normalized,
            hostId = hostId,
            browserId = browserId,
            helpId = helpId,
            outcome = outcome,
            cookieHeader = cookieHeader,
        ) ?: throw NativeBrowserError.NotConfigured
        val resp = perform(req, originGuard)
        if (resp.statusCode == 404) {
            // Already resolved by another surface or chat card.
            return null
        }
        if (resp.statusCode !in 200..299) {
            throw mapHttpError(resp.statusCode, resp.body)
        }
        return runCatching {
            errorJson.decodeFromString<BrowserHelpResolvedResponseDto>(resp.body.toString(Charsets.UTF_8)).chatId
        }.getOrNull()
    }

    override suspend fun connectViewer(
        profile: ServerProfile,
        hostId: String?,
        browserId: String,
        onMessage: (NativeBrowserServerMessage) -> Unit,
        onClosed: (NativeBrowserError?) -> Unit,
    ): NativeBrowserSocket {
        if (!NativeBrowserIdValidator.isValid(browserId)) {
            throw NativeBrowserError.InvalidBrowserId
        }
        val (normalized, originGuard, cookieHeader) = authenticatedContext(profile)
        val wsUrl = NativeBrowserRequestBuilder.webSocketUrl(
            baseUrlString = normalized,
            hostId = hostId,
            browserId = browserId,
        ) ?: throw NativeBrowserError.NotConfigured
        if (!NativeBrowserRequestBuilder.isWebSocketSameOrigin(wsUrl, originGuard)) {
            throw NativeBrowserError.CrossOriginRedirectRefused
        }
        return webSocketFactory.connect(
            wsUrl = wsUrl,
            cookieHeader = cookieHeader,
            originGuard = originGuard,
            onMessage = onMessage,
            onClosed = onClosed,
        )
    }

    private fun authenticatedContext(profile: ServerProfile): Triple<String, OriginGuard, String> {
        val normalized = try {
            ServerURLNormalizer.normalize(profile.urlString)
        } catch (_: Exception) {
            throw NativeBrowserError.NotConfigured
        }
        val originGuard = OriginGuard.fromUrlString(normalized)
            ?: throw NativeBrowserError.NotConfigured
        val cookieHeader = cookieHeaderProvider(originGuard.allowedOrigin)?.trim()?.takeIf { it.isNotEmpty() }
            ?: throw NativeBrowserError.Unauthorized
        return Triple(normalized, originGuard, cookieHeader)
    }

    private suspend fun perform(request: HttpRequest, originGuard: OriginGuard): HttpResponse =
        try {
            transport.execute(request, originGuard)
        } catch (ce: CancellationException) {
            throw ce
        } catch (_: SameOriginRedirectException) {
            throw NativeBrowserError.CrossOriginRedirectRefused
        } catch (err: HeadlessClientError) {
            throw when (err) {
                HeadlessClientError.AppLocked -> NativeBrowserError.AppLocked
                HeadlessClientError.SignedOut -> NativeBrowserError.Unauthorized
                HeadlessClientError.CrossOriginRedirectRefused -> NativeBrowserError.CrossOriginRedirectRefused
                HeadlessClientError.NotConfigured,
                HeadlessClientError.InvalidServerUrl,
                -> NativeBrowserError.NotConfigured

                else -> NativeBrowserError.NetworkError(err.userMessage)
            }
        } catch (err: Exception) {
            throw NativeBrowserError.NetworkError(err.message.orEmpty())
        }

    companion object {
        private val errorJson = Json { ignoreUnknownKeys = true; isLenient = true }

        fun mapHttpError(statusCode: Int, body: ByteArray): NativeBrowserError {
            val envelope = runCatching {
                errorJson.decodeFromString<BrowserErrorEnvelopeDto>(body.toString(Charsets.UTF_8))
            }.getOrNull()
            val code = envelope?.error?.code.orEmpty()
            val message = envelope?.error?.message.orEmpty()
            return when (statusCode) {
                401 -> NativeBrowserError.Unauthorized
                403 -> NativeBrowserError.Forbidden(message)
                404 -> NativeBrowserError.NotFound(message)
                409 -> if (code == "browser_help_pending") {
                    NativeBrowserError.HelpPending(message)
                } else {
                    NativeBrowserError.ServerError(409, message)
                }

                503 -> NativeBrowserError.Unavailable(message)
                else -> NativeBrowserError.ServerError(statusCode, message)
            }
        }

        /**
         * Maps a WebSocket close code, HTTP upgrade handshake status code, or transport failure
         * to a typed [NativeBrowserError]. Handshake HTTP `401` maps strictly to [NativeBrowserError.Unauthorized]
         * so expired cookies stop retrying and prompt re-authentication.
         */
        fun mapWebSocketCloseError(
            closeCode: Int?,
            reason: String = "",
            httpStatusCode: Int? = null,
            detail: String = "",
        ): NativeBrowserError {
            when (closeCode) {
                NativeBrowserProtocolConstants.CLOSE_FORBIDDEN ->
                    return NativeBrowserError.Forbidden(reason)

                NativeBrowserProtocolConstants.CLOSE_NOT_FOUND ->
                    return NativeBrowserError.NotFound(reason)

                NativeBrowserProtocolConstants.CLOSE_PROTOCOL ->
                    return NativeBrowserError.ProtocolMismatch(reason)

                NativeBrowserProtocolConstants.CLOSE_UNAVAILABLE ->
                    return NativeBrowserError.Unavailable(reason)
            }
            if (httpStatusCode != null) {
                when (httpStatusCode) {
                    401 -> return NativeBrowserError.Unauthorized
                    403 -> return NativeBrowserError.Forbidden(reason)
                    404 -> return NativeBrowserError.NotFound(reason)
                    503 -> return NativeBrowserError.Unavailable(reason)
                    in 300..399 -> return NativeBrowserError.CrossOriginRedirectRefused
                }
            }
            return NativeBrowserError.NetworkError(reason.ifBlank { detail })
        }
    }
}
