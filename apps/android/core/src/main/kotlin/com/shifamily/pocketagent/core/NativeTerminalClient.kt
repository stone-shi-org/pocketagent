package com.shifamily.pocketagent.core

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.io.IOException
import kotlin.math.pow

// ---- Native PTY WebSocket Protocol Models (`packages/protocol/src/ws.ts`, PA-407) ----

object NativeTerminalProtocolConstants {
    const val WS_PROTOCOL_VERSION: Int = 21
    const val WS_CLOSE_PROTOCOL_MISMATCH: Int = 4001
    const val WS_CLOSE_UNAUTHORIZED: Int = 4003
    const val WS_CLOSE_FLOOD: Int = 4008
    const val WS_CLOSE_BACKPRESSURE: Int = 4009
    const val MIN_COLS: Int = TerminalGridCalculator.MIN_COLS
    const val MAX_COLS: Int = TerminalGridCalculator.MAX_COLS
    const val MIN_ROWS: Int = TerminalGridCalculator.MIN_ROWS
    const val MAX_ROWS: Int = TerminalGridCalculator.MAX_ROWS
    const val MAX_INPUT_CHARS: Int = 128 * 1024
    const val DEFAULT_NETWORK_PROBE_TIMEOUT_MS: Long = 2_500L
    const val DEFAULT_RECONNECT_BASE_DELAY_MS: Long = 500L
    const val DEFAULT_RECONNECT_MAX_DELAY_MS: Long = 15_000L
}

enum class NativeTerminalSignal(val wireValue: String) {
    SIGINT("SIGINT"),
    SIGTERM("SIGTERM"),
    SIGHUP("SIGHUP"),
    SIGQUIT("SIGQUIT"),
    SIGKILL("SIGKILL"),
}

enum class NativeTerminalConnectionState(val wireValue: String, val displayLabel: String) {
    DISCONNECTED("disconnected", "Offline"),
    CONNECTING("connecting", "Connecting"),
    CONNECTED("connected", "Live"),
    RECONNECTING("reconnecting", "Reconnecting"),
}

sealed class NativeTerminalError(val userMessage: String) : IOException(userMessage) {
    data object AppLocked : NativeTerminalError("Unlock PocketAgent to open terminal.")
    data object NotConfigured : NativeTerminalError("No PocketAgent server is configured.")
    data object Unauthorized : NativeTerminalError("Sign in required to attach to this terminal.")
    data object CrossOriginRedirectRefused :
        NativeTerminalError("Refused an unexpected cross-origin redirect from the server.")

    data class ProtocolMismatch(val detail: String = "") : NativeTerminalError(
        if (detail.isBlank()) {
            "Server protocol version mismatch — use Web Terminal or update the app."
        } else {
            "Server protocol version mismatch ($detail)."
        },
    )

    data class MissingAdoptTarget(val detail: String = "") :
        NativeTerminalError(detail.ifBlank { "That tmux session is no longer running on this host." })

    data class NotFound(val detail: String = "") :
        NativeTerminalError(detail.ifBlank { "This terminal session no longer exists." })

    data class SessionEnded(val detail: String = "") :
        NativeTerminalError(detail.ifBlank { "This terminal session has ended." })

    data class Terminated(val detail: String = "") :
        NativeTerminalError(detail.ifBlank { "This terminal session was stopped." })

    data class ServerError(val code: String, val detail: String = "") :
        NativeTerminalError(detail.ifBlank { "Terminal server error." })

    data class NetworkError(val detail: String = "") :
        NativeTerminalError(detail.ifBlank { "Terminal connection interrupted." })
}

/** Decoded subset of `SessionInfo` returned inside `attached` and `status` WS frames. */
data class NativeTerminalSessionInfo(
    val id: String,
    val title: String = "",
    val agent: String = "shell",
    val cwd: String = "",
    val status: String = "running",
    val cols: Int = TerminalBufferEngine.DEFAULT_COLS,
    val rows: Int = TerminalBufferEngine.DEFAULT_ROWS,
    val epoch: String? = null,
    val adopted: Boolean = false,
    val adoptTargetId: String? = null,
    val adoptSessionName: String? = null,
    val skipPermissions: Boolean = false,
) {
    val isTerminalStatus: Boolean
        get() = status == "exited" || status == "killed" || status == "error"

    companion object {
        fun parse(obj: JsonObject): NativeTerminalSessionInfo? {
            val id = obj.str("id")?.takeIf { it.isNotEmpty() } ?: return null
            return NativeTerminalSessionInfo(
                id = id,
                title = obj.str("title").orEmpty(),
                agent = obj.str("agent") ?: "shell",
                cwd = obj.str("cwd").orEmpty(),
                status = obj.str("status") ?: "running",
                cols = obj.int("cols") ?: TerminalBufferEngine.DEFAULT_COLS,
                rows = obj.int("rows") ?: TerminalBufferEngine.DEFAULT_ROWS,
                epoch = obj.str("epoch"),
                adopted = obj.bool("adopted") ?: false,
                adoptTargetId = obj.str("adoptTargetId"),
                adoptSessionName = obj.str("adoptSessionName"),
                skipPermissions = obj.bool("skipPermissions") ?: false,
            )
        }
    }
}

/**
 * Decoded server-to-client PTY frames from `GET [/h/<hostId>]/api/ws?v=21`.
 * Unknown future frame types decode as [Unknown] rather than throwing or crashing.
 */
sealed class NativeTerminalWsFrame {
    data class Attached(
        val session: NativeTerminalSessionInfo,
        val replayData: String,
        val fromSeq: Int,
        val toSeq: Int,
        val truncated: Boolean,
    ) : NativeTerminalWsFrame()

    data class Output(val sessionId: String, val seq: Int, val data: String) : NativeTerminalWsFrame()
    data class Status(
        val sessionId: String,
        val status: String,
        val session: NativeTerminalSessionInfo?,
    ) : NativeTerminalWsFrame()

    data class Exit(val sessionId: String, val exitCode: Int?, val exitSignal: Int?) : NativeTerminalWsFrame()
    data class Resized(val sessionId: String, val cols: Int, val rows: Int) : NativeTerminalWsFrame()
    data class Hint(val sessionId: String, val hints: List<String>) : NativeTerminalWsFrame()
    data class Error(val code: String, val message: String, val sessionId: String?) : NativeTerminalWsFrame()
    data object Pong : NativeTerminalWsFrame()
    data class Unknown(val type: String) : NativeTerminalWsFrame()

    companion object {
        private val json = Json { ignoreUnknownKeys = true; isLenient = true }

        fun parse(text: String): NativeTerminalWsFrame? {
            val root = try {
                json.parseToJsonElement(text) as? JsonObject
            } catch (_: Exception) {
                return null
            } ?: return null
            val type = root.str("type") ?: return null
            return when (type) {
                "attached" -> {
                    val sessionObj = root["session"] as? JsonObject ?: return null
                    val session = NativeTerminalSessionInfo.parse(sessionObj) ?: return null
                    val replay = root["replay"] as? JsonObject
                    Attached(
                        session = session,
                        replayData = replay?.str("data").orEmpty(),
                        fromSeq = replay?.int("fromSeq") ?: 0,
                        toSeq = replay?.int("toSeq") ?: 0,
                        truncated = replay?.bool("truncated") ?: false,
                    )
                }

                "output" -> {
                    val sessionId = root.str("sessionId") ?: return null
                    val seq = root.int("seq") ?: return null
                    val data = root.str("data") ?: return null
                    Output(sessionId = sessionId, seq = seq, data = data)
                }

                "status" -> {
                    val sessionId = root.str("sessionId") ?: return null
                    val status = root.str("status") ?: return null
                    val session = (root["session"] as? JsonObject)?.let { NativeTerminalSessionInfo.parse(it) }
                    Status(sessionId = sessionId, status = status, session = session)
                }

                "exit" -> {
                    val sessionId = root.str("sessionId") ?: return null
                    Exit(
                        sessionId = sessionId,
                        exitCode = root.int("exitCode"),
                        exitSignal = root.int("exitSignal"),
                    )
                }

                "resized" -> {
                    val sessionId = root.str("sessionId") ?: return null
                    val cols = root.int("cols") ?: return null
                    val rows = root.int("rows") ?: return null
                    Resized(sessionId = sessionId, cols = cols, rows = rows)
                }

                "hint" -> {
                    val sessionId = root.str("sessionId") ?: return null
                    val hints = (root["hints"] as? JsonArray)
                        ?.mapNotNull { runCatching { it.jsonPrimitive.contentOrNull }.getOrNull() }
                        .orEmpty()
                    Hint(sessionId = sessionId, hints = hints)
                }

                "error" -> Error(
                    code = root.str("code") ?: "internal",
                    message = root.str("message") ?: "Terminal error.",
                    sessionId = root.str("sessionId"),
                )

                "pong" -> Pong
                else -> Unknown(type)
            }
        }
    }
}

private fun JsonObject.str(key: String): String? =
    runCatching { this[key]?.jsonPrimitive?.contentOrNull }.getOrNull()

private fun JsonObject.int(key: String): Int? =
    runCatching { this[key]?.jsonPrimitive?.intOrNull }.getOrNull()

private fun JsonObject.bool(key: String): Boolean? =
    runCatching { this[key]?.jsonPrimitive?.booleanOrNull }.getOrNull()

// ---- Pure Request & Frame Builders (Exact `/api/ws?v=21` Wire Format) ----

object NativeTerminalRequestBuilder {
    fun webSocketUrl(
        baseUrlString: String,
        hostId: String?,
        protocolVersion: Int = NativeTerminalProtocolConstants.WS_PROTOCOL_VERSION,
    ): String? = NativeChatRequestBuilder.sessionWebSocketUrl(
        baseUrlString = baseUrlString,
        hostId = hostId,
        protocolVersion = protocolVersion,
    )

    fun isWebSocketSameOrigin(wsUrl: String, originGuard: OriginGuard): Boolean =
        NativeChatRequestBuilder.isWebSocketSameOrigin(wsUrl = wsUrl, originGuard = originGuard)

    fun encodeAttachFrame(
        sessionId: String,
        afterSeq: Int? = null,
        epoch: String? = null,
        cols: Int? = null,
        rows: Int? = null,
        force: Boolean = false,
    ): String? {
        if (!NativeChromeValidator.isValidOpaqueId(sessionId)) return null
        val obj = buildJsonObject {
            put("type", "attach")
            put("sessionId", sessionId)
            if (afterSeq != null && afterSeq > 0) {
                put("afterSeq", afterSeq)
            }
            if (!epoch.isNullOrEmpty()) {
                put("epoch", epoch)
            }
            if (cols != null && rows != null) {
                put("cols", cols.coerceIn(NativeTerminalProtocolConstants.MIN_COLS, NativeTerminalProtocolConstants.MAX_COLS))
                put("rows", rows.coerceIn(NativeTerminalProtocolConstants.MIN_ROWS, NativeTerminalProtocolConstants.MAX_ROWS))
            }
            if (force) {
                put("force", true)
            }
        }
        return Json.encodeToString(obj)
    }

    /** Encodes a client-to-server `input` frame (`{ type: "input", sessionId, data }`). */
    fun encodeInputFrame(sessionId: String, data: String): String? {
        if (!NativeChromeValidator.isValidOpaqueId(sessionId) ||
            data.isEmpty() ||
            data.length > NativeTerminalProtocolConstants.MAX_INPUT_CHARS
        ) {
            return null
        }
        val obj = buildJsonObject {
            put("type", "input")
            put("sessionId", sessionId)
            put("data", data)
        }
        return Json.encodeToString(obj)
    }

    /** Splits oversized pastes safely under `LIMITS.maxInputChars` (128 Ki chars) without splitting surrogate pairs. */
    fun splitInputChunks(text: String, maxChunkChars: Int = 32_768): List<String> {
        if (text.isEmpty()) return emptyList()
        val limit = maxChunkChars.coerceIn(1, NativeTerminalProtocolConstants.MAX_INPUT_CHARS)
        if (text.length <= limit) return listOf(text)
        val chunks = ArrayList<String>((text.length / limit) + 1)
        var idx = 0
        while (idx < text.length) {
            var end = minOf(idx + limit, text.length)
            if (end < text.length && end > idx && Character.isHighSurrogate(text[end - 1])) {
                end -= 1
                if (end == idx) end = minOf(idx + 2, text.length)
            }
            chunks.add(text.substring(idx, end))
            idx = end
        }
        return chunks
    }

    fun encodeResizeFrame(
        sessionId: String,
        cols: Int,
        rows: Int,
        force: Boolean = false,
    ): String? {
        if (!NativeChromeValidator.isValidOpaqueId(sessionId)) return null
        val obj = buildJsonObject {
            put("type", "resize")
            put("sessionId", sessionId)
            put("cols", cols.coerceIn(NativeTerminalProtocolConstants.MIN_COLS, NativeTerminalProtocolConstants.MAX_COLS))
            put("rows", rows.coerceIn(NativeTerminalProtocolConstants.MIN_ROWS, NativeTerminalProtocolConstants.MAX_ROWS))
            if (force) {
                put("force", true)
            }
        }
        return Json.encodeToString(obj)
    }

    fun encodeSignalFrame(sessionId: String, signal: NativeTerminalSignal): String? {
        if (!NativeChromeValidator.isValidOpaqueId(sessionId)) return null
        val obj = buildJsonObject {
            put("type", "signal")
            put("sessionId", sessionId)
            put("signal", signal.wireValue)
        }
        return Json.encodeToString(obj)
    }

    fun encodeDetachFrame(sessionId: String): String? {
        if (!NativeChromeValidator.isValidOpaqueId(sessionId)) return null
        val obj = buildJsonObject {
            put("type", "detach")
            put("sessionId", sessionId)
        }
        return Json.encodeToString(obj)
    }

    fun encodePingFrame(): String = """{"type":"ping"}"""
}

// ---- Live PTY Socket Seam & Authenticated Client ----

interface NativeTerminalSocket {
    suspend fun sendInput(data: String)
    suspend fun sendResize(cols: Int, rows: Int, force: Boolean)
    suspend fun sendSignal(signal: NativeTerminalSignal)
    suspend fun sendPing()
    fun detachAndClose()
    fun close()
}

fun interface NativeTerminalWebSocketFactory {
    fun connect(
        wsUrl: String,
        cookieHeader: String,
        originGuard: OriginGuard,
        sessionId: String,
        afterSeq: Int?,
        epoch: String?,
        initialCols: Int?,
        initialRows: Int?,
        forceResize: Boolean,
        onFrame: (NativeTerminalWsFrame) -> Unit,
        onClosed: (NativeTerminalError?) -> Unit,
    ): NativeTerminalSocket
}

interface NativeTerminalService {
    suspend fun connectTerminalSession(
        profile: ServerProfile,
        sessionId: String,
        hostId: String?,
        afterSeq: Int?,
        epoch: String?,
        initialCols: Int?,
        initialRows: Int?,
        forceResize: Boolean,
        onFrame: (NativeTerminalWsFrame) -> Unit,
        onClosed: (NativeTerminalError?) -> Unit,
    ): NativeTerminalSocket

    suspend fun stopSession(
        profile: ServerProfile,
        hostId: String?,
        sessionId: String,
    )

    suspend fun reattachAdoptedSession(
        profile: ServerProfile,
        hostId: String?,
        agent: String = "shell",
        cwd: String,
        cols: Int = 80,
        rows: Int = 24,
        adoptTargetId: String,
    ): NativeTerminalSessionInfo

    suspend fun recreateAndAttachAdoptedSession(
        profile: ServerProfile,
        hostId: String?,
        sessionName: String,
        cwd: String,
    ): NativeTerminalSessionInfo
}

/**
 * Origin-scoped, cookie-authenticated native PTY WebSocket client speaking directly
 * to `[/h/<hostId>]/api/ws?v=21` with [OriginGuard] + same-origin redirect enforcement.
 */
class NativeTerminalClient(
    private val transport: HeadlessHttpTransport,
    private val webSocketFactory: NativeTerminalWebSocketFactory,
    private val cookieHeaderProvider: (Origin) -> String?,
) : NativeTerminalService {

    override suspend fun connectTerminalSession(
        profile: ServerProfile,
        sessionId: String,
        hostId: String?,
        afterSeq: Int?,
        epoch: String?,
        initialCols: Int?,
        initialRows: Int?,
        forceResize: Boolean,
        onFrame: (NativeTerminalWsFrame) -> Unit,
        onClosed: (NativeTerminalError?) -> Unit,
    ): NativeTerminalSocket {
        if (!NativeChromeValidator.isValidOpaqueId(sessionId)) {
            throw NativeTerminalError.NotFound("Invalid terminal session identifier.")
        }
        val normalized = try {
            ServerURLNormalizer.normalize(profile.urlString)
        } catch (_: Exception) {
            throw NativeTerminalError.NotConfigured
        }
        val originGuard = OriginGuard.fromUrlString(normalized) ?: throw NativeTerminalError.NotConfigured
        val cookieHeader = cookieHeaderProvider(originGuard.allowedOrigin)?.takeIf { it.isNotEmpty() }
            ?: throw NativeTerminalError.Unauthorized
        val wsUrl = NativeTerminalRequestBuilder.webSocketUrl(
            baseUrlString = normalized,
            hostId = hostId,
        ) ?: throw NativeTerminalError.NotConfigured
        if (!NativeTerminalRequestBuilder.isWebSocketSameOrigin(wsUrl, originGuard)) {
            throw NativeTerminalError.CrossOriginRedirectRefused
        }
        return webSocketFactory.connect(
            wsUrl = wsUrl,
            cookieHeader = cookieHeader,
            originGuard = originGuard,
            sessionId = sessionId,
            afterSeq = afterSeq,
            epoch = epoch,
            initialCols = initialCols,
            initialRows = initialRows,
            forceResize = forceResize,
            onFrame = onFrame,
            onClosed = onClosed,
        )
    }

    override suspend fun stopSession(
        profile: ServerProfile,
        hostId: String?,
        sessionId: String,
    ) {
        if (!NativeChromeValidator.isValidOpaqueId(sessionId)) {
            throw NativeTerminalError.NotConfigured
        }
        val normalized = try {
            ServerURLNormalizer.normalize(profile.urlString)
        } catch (_: Exception) {
            throw NativeTerminalError.NotConfigured
        }
        val originGuard = OriginGuard.fromUrlString(normalized) ?: throw NativeTerminalError.NotConfigured
        val cookieHeader = cookieHeaderProvider(originGuard.allowedOrigin)?.takeIf { it.isNotEmpty() }
            ?: throw NativeTerminalError.Unauthorized
        val request = NativeFleetRequestBuilder.stopSessionRequest(
            baseUrlString = normalized,
            hostId = hostId,
            sessionId = sessionId,
            cookieHeader = cookieHeader,
        ) ?: throw NativeTerminalError.NotConfigured

        val response = try {
            transport.execute(request, originGuard)
        } catch (err: CancellationException) {
            throw err
        } catch (_: SameOriginRedirectException) {
            throw NativeTerminalError.CrossOriginRedirectRefused
        } catch (err: HeadlessClientError) {
            throw when (err) {
                HeadlessClientError.AppLocked -> NativeTerminalError.AppLocked
                HeadlessClientError.SignedOut -> NativeTerminalError.Unauthorized
                HeadlessClientError.CrossOriginRedirectRefused -> NativeTerminalError.CrossOriginRedirectRefused
                HeadlessClientError.NotConfigured,
                HeadlessClientError.InvalidServerUrl,
                -> NativeTerminalError.NotConfigured

                else -> NativeTerminalError.NetworkError(err.userMessage)
            }
        } catch (err: Exception) {
            throw NativeTerminalError.NetworkError(err.message.orEmpty())
        }

        if (response.statusCode == 401) {
            throw NativeTerminalError.Unauthorized
        }
        if (response.statusCode !in 200..299 && response.statusCode != 404) {
            throw NativeTerminalError.ServerError(
                code = "http_${response.statusCode}",
                detail = "Server returned HTTP ${response.statusCode}.",
            )
        }
    }

    override suspend fun reattachAdoptedSession(
        profile: ServerProfile,
        hostId: String?,
        agent: String,
        cwd: String,
        cols: Int,
        rows: Int,
        adoptTargetId: String,
    ): NativeTerminalSessionInfo {
        val fleetClient = NativeFleetClient(transport = transport, cookieHeaderProvider = cookieHeaderProvider)
        val created = try {
            fleetClient.reattachAdoptedSession(
                profile = profile,
                hostId = hostId,
                agent = agent,
                cwd = cwd,
                cols = cols,
                rows = rows,
                adoptTargetId = adoptTargetId,
            )
        } catch (err: NativeFleetError) {
            throw mapFleetError(err)
        }
        return NativeTerminalSessionInfo(
            id = created.id,
            title = created.title,
            agent = created.agent,
            cwd = created.cwd,
            status = created.status,
            cols = created.cols,
            rows = created.rows,
            adopted = created.adopted,
            adoptTargetId = created.adoptTargetId,
            adoptSessionName = created.adoptSessionName,
            skipPermissions = created.skipPermissionsEnabled,
        )
    }

    override suspend fun recreateAndAttachAdoptedSession(
        profile: ServerProfile,
        hostId: String?,
        sessionName: String,
        cwd: String,
    ): NativeTerminalSessionInfo {
        val fleetClient = NativeFleetClient(transport = transport, cookieHeaderProvider = cookieHeaderProvider)
        val created = try {
            fleetClient.recreateAndAttachAdoptedSession(
                profile = profile,
                hostId = hostId,
                sessionName = sessionName,
                cwd = cwd,
            )
        } catch (err: NativeFleetError) {
            throw mapFleetError(err)
        }
        return NativeTerminalSessionInfo(
            id = created.id,
            title = created.title,
            agent = created.agent,
            cwd = created.cwd,
            status = created.status,
            cols = created.cols,
            rows = created.rows,
            adopted = created.adopted,
            adoptTargetId = created.adoptTargetId,
            adoptSessionName = created.adoptSessionName,
            skipPermissions = created.skipPermissionsEnabled,
        )
    }

    private fun mapFleetError(err: NativeFleetError): NativeTerminalError = when (err) {
        NativeFleetError.AppLocked -> NativeTerminalError.AppLocked
        NativeFleetError.NotConfigured -> NativeTerminalError.NotConfigured
        NativeFleetError.Unauthorized -> NativeTerminalError.Unauthorized
        NativeFleetError.CrossOriginRedirectRefused -> NativeTerminalError.CrossOriginRedirectRefused
        is NativeFleetError.MissingAdoptTarget -> NativeTerminalError.MissingAdoptTarget(err.detail)
        is NativeFleetError.ServerError -> NativeTerminalError.ServerError("http_${err.statusCode}", err.detail)
        is NativeFleetError.NetworkError -> NativeTerminalError.NetworkError(err.detail)
        is NativeFleetError.DecodingError -> NativeTerminalError.NetworkError(err.detail)
    }
}

// ---- Frozen Selection Snapshot & Font Preference Constants ----

/** Immutable memory-only snapshot frozen when the user enters Native Touch Selection Mode. */
data class NativeTerminalSelectionSnapshot(
    val lines: List<TerminalLine>,
    val plainText: String,
    val detectedTokens: List<TerminalSelectableToken>,
)

object NativeTerminalFontPreferenceConstants {
    const val PREF_KEY_FONT_SIZE_PT: String = "native_terminal_font_size_pt_v1"
    const val DEFAULT_PHONE_FONT_SIZE_PT: Int = 13
    const val DEFAULT_TABLET_FONT_SIZE_PT: Int = 14
}

/** Immutable render snapshot for a single 120 Hz Canvas frame (strictly in-memory). */
data class NativeTerminalRenderFrame(
    val cols: Int,
    val rows: Int,
    val totalLineCount: Int,
    val activeScrollbackCount: Int,
    val firstAbsoluteRow: Int,
    val lines: List<TerminalLine>,
    val cursorRow: Int,
    val cursorCol: Int,
    val cursorVisible: Boolean,
    val isAlternateScreenActive: Boolean,
    val revision: Long,
)

/** Strictly memory-only state published by [NativeTerminalStore]. */
data class NativeTerminalUiState(
    val activeSessionId: String? = null,
    val activeHostId: String? = null,
    val activeProfileId: String? = null,
    val title: String = "Terminal",
    val agentDisplayName: String = "Shell",
    val cwd: String = "",
    val connectionState: NativeTerminalConnectionState = NativeTerminalConnectionState.DISCONNECTED,
    val sessionStatus: String = "starting",
    val exitCode: Int? = null,
    val exitSignal: Int? = null,
    val adopted: Boolean = false,
    val adoptTargetId: String? = null,
    val adoptSessionName: String? = null,
    val takeOverAdoptedSize: Boolean = false,
    val skipPermissionsEnabled: Boolean = false,
    val cols: Int = TerminalBufferEngine.DEFAULT_COLS,
    val rows: Int = TerminalBufferEngine.DEFAULT_ROWS,
    val lastSeq: Int = 0,
    val epoch: String? = null,
    val truncationNotice: String? = null,
    val errorMessage: String? = null,
    val fatalMessage: String? = null,
    val isStopping: Boolean = false,
    val isReattaching: Boolean = false,
    val recreatePrompt: AdoptedTmuxRecreatePrompt? = null,
    val isLocked: Boolean = false,
    val bufferRevision: Long = 0L,
    val totalLineCount: Int = TerminalBufferEngine.DEFAULT_ROWS,
    val scrollbackEvictedLines: Int = 0,
    val isAlternateScreenActive: Boolean = false,
    val applicationCursorMode: Boolean = false,
    val bracketedPasteMode: Boolean = false,
    val isSelectionModeActive: Boolean = false,
    val frozenSelectionSnapshot: NativeTerminalSelectionSnapshot? = null,
) {
    val isSessionAlive: Boolean
        get() = sessionStatus != "exited" && sessionStatus != "killed" && sessionStatus != "error"

    val canSendInput: Boolean
        get() = !isLocked &&
            AppLockPolicy.allowsNativeTerminalInput(isLocked = isLocked) &&
            connectionState == NativeTerminalConnectionState.CONNECTED &&
            isSessionAlive &&
            activeSessionId != null
}

// ---- Native PTY Terminal Store (Strictly Memory-Only, App-Lock Gated) ----

/**
 * Observable state coordinator binding [NativeTerminalService] (WS `/api/ws?v=21`)
 * to [TerminalBufferEngine] (VT100/xterm-256/truecolor, 5,000-line ring scrollback).
 *
 * Security & privacy invariants:
 * - **Strictly memory-only**: terminal grid, alternate screen, 5,000-line scrollback,
 *   frozen selection snapshots, and OSC 52 payloads are NEVER persisted to disk,
 *   SharedPreferences, backups, or logs.
 * - **Immediate wipe**: [disconnectAndWipe] clears every buffer immediately on dismiss,
 *   App Lock (`setLocked(true)`), logout (`setAuthenticated(false)`), server switch,
 *   or server delete, with monotonic `stateGeneration` discarding stale callbacks.
 * - **Serial FIFO outbound queue**: every `input` (including chunked pastes), live DSR
 *   reply, `resize`, `signal`, and `ping` travels through a single unbounded FIFO [Channel]
 *   drained sequentially per socket so bytes never reorder or interleave.
 * - **Network recovery**: [handleNetworkPathChanged] probes live sockets with
 *   `{ type: "ping" }` and reconnects immediately with `afterSeq` and `epoch` replay.
 */
class NativeTerminalStore(
    private val service: NativeTerminalService,
    maxScrollbackLines: Int = TerminalScrollbackBuffer.DEFAULT_MAX_LINES,
    initialCols: Int = TerminalBufferEngine.DEFAULT_COLS,
    initialRows: Int = TerminalBufferEngine.DEFAULT_ROWS,
    initialLocked: Boolean = false,
    private val scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Default),
    private val probeTimeoutMs: Long = NativeTerminalProtocolConstants.DEFAULT_NETWORK_PROBE_TIMEOUT_MS,
    private val reconnectBaseDelayMs: Long = NativeTerminalProtocolConstants.DEFAULT_RECONNECT_BASE_DELAY_MS,
    private val reconnectMaxDelayMs: Long = NativeTerminalProtocolConstants.DEFAULT_RECONNECT_MAX_DELAY_MS,
) {
    private sealed class OutboundOp {
        data class Input(val data: String) : OutboundOp()
        data class Resize(val cols: Int, val rows: Int, val force: Boolean) : OutboundOp()
        data class Signal(val signal: NativeTerminalSignal) : OutboundOp()
        data class Ping(val generation: Long) : OutboundOp()
    }

    private val stateLock = Any()

    /** Direct engine handle; prefer [withEngineReadLock] or [captureRenderFrame] for thread safety. */
    val engine: TerminalBufferEngine = TerminalBufferEngine(
        cols = initialCols,
        rows = initialRows,
        maxScrollbackLines = maxScrollbackLines,
    )

    private val effectiveProbeTimeoutMs = maxOf(20L, probeTimeoutMs)
    private val effectiveReconnectBaseMs = maxOf(20L, reconnectBaseDelayMs)
    private val effectiveReconnectMaxMs = maxOf(effectiveReconnectBaseMs, reconnectMaxDelayMs)

    private val _state = MutableStateFlow(
        NativeTerminalUiState(
            cols = engine.cols,
            rows = engine.rows,
            totalLineCount = engine.totalLineCount,
            isLocked = initialLocked,
        ),
    )
    val state: StateFlow<NativeTerminalUiState> = _state.asStateFlow()
    val currentState: NativeTerminalUiState get() = _state.value

    /** Fires when an OSC 52 clipboard write is decoded while unlocked (never logged). */
    @Volatile
    var onOsc52ClipboardWrite: ((String) -> Unit)? = null

    /** Fires when the server returns 401 / WS 4003 Unauthorized so the shell triggers login. */
    @Volatile
    var onUnauthorized: (() -> Unit)? = null

    @Volatile
    var networkOnlineProvider: (() -> Boolean)? = null
        set(value) {
            field = value
            synchronized(stateLock) {
                isNetworkOnline = value?.invoke() ?: true
            }
        }

    private var socket: NativeTerminalSocket? = null
    private var outboundChannel: Channel<OutboundOp>? = null
    private var outboundDrainJob: Job? = null
    private var connectJob: Job? = null
    private var activeProfile: ServerProfile? = null
    private var stateGeneration: Long = 0L
    private var reconnectAttempt: Int = 0
    private var reconnectJob: Job? = null
    private var networkProbeJob: Job? = null
    private var hasAttachedOnce: Boolean = false
    private var knowsAdopted: Boolean = false
    private var viewportGridSize: TerminalGridSize = TerminalGridSize.clamped(engine.cols, engine.rows)
    private var isNetworkOnline: Boolean = true
    private var isLockedInternal: Boolean = initialLocked

    /** Executes [block] while holding the store's engine synchronization lock. */
    fun <T> withEngineReadLock(block: (TerminalBufferEngine) -> T): T = synchronized(stateLock) {
        block(engine)
    }

    /** Captures a minimal immutable slice of rows for 120 Hz Canvas drawing. */
    fun captureRenderFrame(firstAbsoluteRow: Int, maxRows: Int): NativeTerminalRenderFrame? =
        synchronized(stateLock) {
            if (isLockedInternal) return null
            val total = engine.totalLineCount
            val start = firstAbsoluteRow.coerceIn(0, maxOf(0, total - 1))
            val endExclusive = minOf(total, start + maxOf(1, maxRows))
            val slice = ArrayList<TerminalLine>(endExclusive - start)
            if (total > 0) {
                for (r in start until endExclusive) {
                    engine.lineAtAbsoluteRow(r)?.let { slice.add(it.snapshotCopy()) }
                }
            }
            NativeTerminalRenderFrame(
                cols = engine.cols,
                rows = engine.rows,
                totalLineCount = total,
                activeScrollbackCount = engine.activeScrollbackCount,
                firstAbsoluteRow = start,
                lines = slice,
                cursorRow = engine.cursorRow,
                cursorCol = engine.cursorCol,
                cursorVisible = engine.cursorVisible,
                isAlternateScreenActive = engine.isAlternateScreenActive,
                revision = engine.revision,
            )
        }

    /** Exports recent plain text strictly while unlocked (returns empty string when locked). */
    fun exportRecentPlainTextForSummary(maxLines: Int = 500, maxChars: Int = 64 * 1024): String =
        synchronized(stateLock) {
            if (isLockedInternal || !AppLockPolicy.allowsOnDeviceSummary(isLocked = false)) return ""
            engine.exportRecentPlainText(maxLines = maxLines, maxChars = maxChars)
        }

    // ---- Attach / Disconnect / Immediate Memory Wipe ----

    fun attach(
        profile: ServerProfile,
        sessionId: String,
        hostId: String?,
        title: String,
        agentDisplayName: String = "Shell",
        cwd: String? = null,
        isLive: Boolean = true,
        adopted: Boolean = false,
        adoptTargetId: String? = null,
        adoptSessionName: String? = null,
        skipPermissionsEnabled: Boolean = false,
    ) {
        val oldSocketToClose: NativeTerminalSocket?
        val shouldOpen: Boolean
        synchronized(stateLock) {
            if (isLockedInternal ||
                !AppLockPolicy.allowsNativeTerminalPresentation(isLocked = isLockedInternal) ||
                !AppLockPolicy.allowsNativeTerminalNetworkActivity(isLocked = isLockedInternal)
            ) {
                oldSocketToClose = wipeLockedInternal()
                shouldOpen = false
            } else {
                val cur = _state.value
                val isSameSession = cur.activeProfileId == profile.id &&
                    cur.activeSessionId == sessionId &&
                    cur.activeHostId == hostId
                if (isSameSession &&
                    (socket != null || connectJob?.isActive == true) &&
                    (cur.connectionState == NativeTerminalConnectionState.CONNECTED ||
                        cur.connectionState == NativeTerminalConnectionState.CONNECTING)
                ) {
                    oldSocketToClose = null
                    shouldOpen = false
                } else {
                    oldSocketToClose = if (!isSameSession) wipeLockedInternal() else null
                    activeProfile = profile
                    hasAttachedOnce = false
                    knowsAdopted = false
                    reconnectAttempt = 0
                    isNetworkOnline = networkOnlineProvider?.invoke() ?: true
                    val resolvedTitle = title.trim().ifEmpty { agentDisplayName }
                    _state.value = _state.value.copy(
                        activeProfileId = profile.id,
                        activeSessionId = sessionId,
                        activeHostId = hostId,
                        title = resolvedTitle,
                        agentDisplayName = agentDisplayName,
                        cwd = cwd.orEmpty(),
                        sessionStatus = if (isLive) "running" else "exited",
                        adopted = adopted,
                        adoptTargetId = adoptTargetId?.takeIf { it.isNotEmpty() }
                            ?: if (isSameSession) _state.value.adoptTargetId else null,
                        adoptSessionName = adoptSessionName?.takeIf { it.isNotEmpty() }
                            ?: if (isSameSession) _state.value.adoptSessionName else null,
                        takeOverAdoptedSize = false,
                        skipPermissionsEnabled = skipPermissionsEnabled,
                        errorMessage = null,
                        fatalMessage = null,
                        recreatePrompt = null,
                        exitCode = null,
                        exitSignal = null,
                    )
                    shouldOpen = true
                }
            }
        }
        oldSocketToClose?.detachAndClose()
        if (shouldOpen) {
            openSocket(isReconnect = false)
        }
    }

    /**
     * Immediately tears down the WebSocket, cancels all timers, and wipes every
     * cell, alternate grid, 5,000-line scrollback buffer, and selection snapshot from RAM.
     */
    fun disconnectAndWipe() {
        val oldSocket = synchronized(stateLock) { wipeLockedInternal() }
        oldSocket?.detachAndClose()
    }

    /**
     * Disconnects and wipes ONLY when the store is still attached to the specified
     * `(profileId, sessionId, hostId)` so switching directly from Terminal A to Terminal B
     * (where Compose may fire `B` attach before `A` dispose) never wipes Terminal B.
     */
    fun disconnectAndWipeIfMatching(
        profileId: String,
        sessionId: String,
        hostId: String?,
    ) {
        val oldSocket = synchronized(stateLock) {
            val cur = _state.value
            if (cur.activeProfileId == profileId &&
                cur.activeSessionId == sessionId &&
                cur.activeHostId == hostId
            ) {
                wipeLockedInternal()
            } else {
                null
            }
        }
        oldSocket?.detachAndClose()
    }

    private fun wipeLockedInternal(): NativeTerminalSocket? {
        stateGeneration += 1L
        connectJob?.cancel()
        connectJob = null
        reconnectJob?.cancel()
        reconnectJob = null
        networkProbeJob?.cancel()
        networkProbeJob = null
        stopOutboundQueueLocked()

        val oldSocket = socket
        socket = null

        engine.wipe()
        activeProfile = null
        hasAttachedOnce = false
        knowsAdopted = false
        reconnectAttempt = 0

        _state.value = NativeTerminalUiState(
            cols = engine.cols,
            rows = engine.rows,
            totalLineCount = engine.totalLineCount,
            isLocked = isLockedInternal,
            bufferRevision = engine.revision,
        )
        return oldSocket
    }

    /**
     * Clears scrollback and visible rows (`Ctrl+K`) without resetting terminal modes
     * (alternate screen, bracketed paste, application cursor/keypad, scroll regions).
     */
    fun clearScrollbackAndVisibleScreen() = synchronized(stateLock) {
        if (isLockedInternal) return@synchronized
        engine.clearScrollbackAndVisibleScreen()
        syncEngineMetricsLocked()
    }

    fun setLocked(locked: Boolean) {
        val oldSocket = synchronized(stateLock) {
            isLockedInternal = locked
            if (locked) {
                wipeLockedInternal()
            } else {
                _state.value = _state.value.copy(isLocked = false)
                null
            }
        }
        oldSocket?.detachAndClose()
    }

    fun setAuthenticated(authenticated: Boolean) {
        if (!authenticated) {
            disconnectAndWipe()
        }
    }

    fun handleServerSwitched() {
        disconnectAndWipe()
    }

    fun handleServerDeleted() {
        disconnectAndWipe()
    }

    // ---- User Input, Resize, Signal & Stop ----

    fun sendInput(data: String): Boolean {
        if (data.isEmpty()) return false
        return synchronized(stateLock) {
            if (!canSendInputLocked()) return@synchronized false
            enqueueOrderedInputLocked(data)
            true
        }
    }

    fun sendPaste(rawText: String): Boolean {
        if (rawText.isEmpty()) return false
        return synchronized(stateLock) {
            if (!canSendInputLocked()) return@synchronized false
            val formatted = TerminalKeyEncoder.formatPasteText(
                raw = rawText,
                bracketedPasteEnabled = engine.bracketedPasteMode,
            )
            enqueueOrderedInputLocked(formatted)
            true
        }
    }

    /**
     * Inserts a sanitized single-line diff/code reference via bracketed paste
     * without CR/LF so it NEVER executes or auto-submits.
     */
    fun insertSanitizedPromptReference(rawText: String): Boolean = synchronized(stateLock) {
        if (!canSendInputLocked()) return@synchronized false
        val safe = TerminalKeyEncoder.formatNonExecutingPromptReference(
            raw = rawText,
            bracketedPasteEnabled = engine.bracketedPasteMode,
        ) ?: return@synchronized false
        enqueueOrderedInputLocked(safe)
        true
    }

    fun sendSignal(signal: NativeTerminalSignal) = synchronized(stateLock) {
        if (isLockedInternal || !AppLockPolicy.allowsNativeTerminalInput(isLocked = isLockedInternal)) {
            return@synchronized
        }
        outboundChannel?.trySend(OutboundOp.Signal(signal))
    }

    /**
     * Updates the local viewport grid size (`cols x rows`) and negotiates `resize`
     * with the server (skipping resize on mirrored adopted panes unless opted in).
     */
    fun updateViewportGridSize(size: TerminalGridSize) = synchronized(stateLock) {
        val clamped = TerminalGridSize.clamped(size.cols, size.rows)
        viewportGridSize = clamped
        if (isLockedInternal) return@synchronized
        val cur = _state.value
        if (!knowsAdopted) {
            if (!cur.adopted) {
                applyLocalGridSizeLocked(clamped)
            }
            return@synchronized
        }
        if (cur.adopted && !cur.takeOverAdoptedSize) return@synchronized
        val changed = engine.cols != clamped.cols || engine.rows != clamped.rows
        applyLocalGridSizeLocked(clamped)
        if (changed && cur.connectionState == NativeTerminalConnectionState.CONNECTED) {
            val force = cur.adopted && cur.takeOverAdoptedSize
            outboundChannel?.trySend(OutboundOp.Resize(clamped.cols, clamped.rows, force))
        }
    }

    /** Explicit opt-in for an adopted tmux pane: "Fit Screen". */
    fun enableAdoptedSizeTakeOver() = synchronized(stateLock) {
        val cur = _state.value
        if (isLockedInternal || !cur.adopted) return@synchronized
        _state.value = cur.copy(takeOverAdoptedSize = true)
        applyLocalGridSizeLocked(viewportGridSize)
        if (cur.connectionState == NativeTerminalConnectionState.CONNECTED) {
            outboundChannel?.trySend(
                OutboundOp.Resize(viewportGridSize.cols, viewportGridSize.rows, force = true),
            )
        }
    }

    /**
     * Best-effort cleanup of a newly launched terminal session whose attach was cancelled
     * before binding (e.g. session/host/server switch mid-launch in the workspace inspector).
     * Strictly refused while App Lock is active.
     */
    suspend fun stopOrphanedSession(
        profile: ServerProfile,
        hostId: String?,
        sessionId: String,
    ) {
        val allowed = synchronized(stateLock) {
            !isLockedInternal &&
                AppLockPolicy.allowsNativeTerminalNetworkActivity(isLocked = isLockedInternal)
        }
        if (!allowed) return
        try {
            service.stopSession(profile = profile, hostId = hostId, sessionId = sessionId)
        } catch (ce: CancellationException) {
            throw ce
        } catch (_: Exception) {
            // Best-effort cleanup; ignore network errors for already-discarded sessions.
        }
    }

    suspend fun stopActiveSession(): Boolean {
        val (profile, sessionId, hostId, gen) = synchronized(stateLock) {
            val cur = _state.value
            val prof = activeProfile
            val sid = cur.activeSessionId
            if (isLockedInternal ||
                !AppLockPolicy.allowsNativeTerminalNetworkActivity(isLocked = isLockedInternal) ||
                prof == null ||
                sid == null ||
                cur.isStopping
            ) {
                return false
            }
            _state.value = cur.copy(isStopping = true)
            StopTarget(prof, sid, cur.activeHostId, stateGeneration)
        }

        return try {
            service.stopSession(profile = profile, hostId = hostId, sessionId = sessionId)
            synchronized(stateLock) {
                if (stateGeneration != gen) return false
                _state.value = _state.value.copy(isStopping = false, sessionStatus = "killed")
            }
            true
        } catch (err: CancellationException) {
            synchronized(stateLock) {
                if (stateGeneration == gen) {
                    _state.value = _state.value.copy(isStopping = false)
                }
            }
            throw err
        } catch (err: NativeTerminalError) {
            if (err == NativeTerminalError.Unauthorized) {
                val oldSocket = synchronized(stateLock) {
                    if (stateGeneration == gen) wipeLockedInternal() else null
                }
                oldSocket?.detachAndClose()
                onUnauthorized?.invoke()
                false
            } else {
                synchronized(stateLock) {
                    if (stateGeneration == gen) {
                        _state.value = _state.value.copy(isStopping = false, errorMessage = err.userMessage)
                    }
                }
                false
            }
        } catch (err: Exception) {
            synchronized(stateLock) {
                if (stateGeneration == gen) {
                    _state.value = _state.value.copy(
                        isStopping = false,
                        errorMessage = err.message.orEmpty().ifBlank { "Failed to stop terminal session." },
                    )
                }
            }
            false
        }
    }

    fun dismissRecreatePrompt() {
        synchronized(stateLock) {
            _state.value = _state.value.copy(recreatePrompt = null)
        }
    }

    /**
     * Re-attaches to the adopted tmux pane behind the current detached/killed session,
     * switching this store seamlessly to the returned session ID on success.
     */
    suspend fun reattachAdoptedSession(): NativeTerminalSessionInfo? {
        data class ReattachArgs(
            val profile: ServerProfile,
            val hostId: String?,
            val cwd: String,
            val title: String,
            val agentDisplayName: String,
            val adoptTargetId: String,
            val adoptSessionName: String?,
            val cols: Int,
            val rows: Int,
            val gen: Long,
        )
        val args = synchronized(stateLock) {
            val cur = _state.value
            val prof = activeProfile
            val targetId = cur.adoptTargetId
            if (isLockedInternal ||
                !AppLockPolicy.allowsNativeTerminalNetworkActivity(isLocked = isLockedInternal) ||
                prof == null ||
                targetId.isNullOrBlank() ||
                cur.isReattaching
            ) {
                return null
            }
            _state.value = cur.copy(isReattaching = true, errorMessage = null)
            ReattachArgs(
                profile = prof,
                hostId = cur.activeHostId,
                cwd = cur.cwd,
                title = cur.title,
                agentDisplayName = cur.agentDisplayName,
                adoptTargetId = targetId,
                adoptSessionName = cur.adoptSessionName,
                cols = cur.cols,
                rows = cur.rows,
                gen = stateGeneration,
            )
        }

        return try {
            val created = service.reattachAdoptedSession(
                profile = args.profile,
                hostId = args.hostId,
                agent = "shell",
                cwd = args.cwd,
                cols = args.cols,
                rows = args.rows,
                adoptTargetId = args.adoptTargetId,
            )
            synchronized(stateLock) {
                if (isLockedInternal || stateGeneration != args.gen) return null
                _state.value = _state.value.copy(isReattaching = false, recreatePrompt = null)
            }
            attach(
                profile = args.profile,
                sessionId = created.id,
                hostId = args.hostId,
                title = created.title.ifBlank { args.title },
                agentDisplayName = args.agentDisplayName,
                cwd = created.cwd.ifBlank { args.cwd },
                isLive = !created.isTerminalStatus,
                adopted = created.adopted,
                adoptTargetId = created.adoptTargetId ?: args.adoptTargetId,
                adoptSessionName = created.adoptSessionName ?: args.adoptSessionName,
                skipPermissionsEnabled = created.skipPermissions,
            )
            created
        } catch (ce: CancellationException) {
            synchronized(stateLock) {
                if (stateGeneration == args.gen) {
                    _state.value = _state.value.copy(isReattaching = false)
                }
            }
            throw ce
        } catch (err: NativeTerminalError.MissingAdoptTarget) {
            synchronized(stateLock) {
                if (stateGeneration == args.gen && !isLockedInternal) {
                    val name = AdoptedTmuxSessionHelper.extractSessionName(
                        adoptSessionName = args.adoptSessionName,
                        title = args.title,
                    )
                    _state.value = _state.value.copy(
                        isReattaching = false,
                        recreatePrompt = AdoptedTmuxRecreatePrompt(sessionName = name, cwd = args.cwd),
                    )
                }
            }
            null
        } catch (err: NativeTerminalError) {
            if (err == NativeTerminalError.Unauthorized) {
                val oldSocket = synchronized(stateLock) {
                    if (stateGeneration == args.gen) wipeLockedInternal() else null
                }
                oldSocket?.detachAndClose()
                onUnauthorized?.invoke()
            } else {
                synchronized(stateLock) {
                    if (stateGeneration == args.gen) {
                        _state.value = _state.value.copy(isReattaching = false, errorMessage = err.userMessage)
                    }
                }
            }
            null
        } catch (err: Exception) {
            synchronized(stateLock) {
                if (stateGeneration == args.gen) {
                    _state.value = _state.value.copy(
                        isReattaching = false,
                        errorMessage = err.message.orEmpty().ifBlank { "Could not re-attach tmux session." },
                    )
                }
            }
            null
        }
    }

    /** Recreates a vanished adopted tmux session and attaches to it immediately. */
    suspend fun recreateAndAttachAdoptedSession(): NativeTerminalSessionInfo? {
        data class RecreateArgs(
            val profile: ServerProfile,
            val hostId: String?,
            val prompt: AdoptedTmuxRecreatePrompt,
            val title: String,
            val agentDisplayName: String,
            val adoptTargetId: String?,
            val gen: Long,
        )
        val args = synchronized(stateLock) {
            val cur = _state.value
            val prof = activeProfile
            val prompt = cur.recreatePrompt
            if (isLockedInternal ||
                !AppLockPolicy.allowsNativeTerminalNetworkActivity(isLocked = isLockedInternal) ||
                prof == null ||
                prompt == null ||
                cur.isReattaching
            ) {
                return null
            }
            _state.value = cur.copy(isReattaching = true, errorMessage = null)
            RecreateArgs(
                profile = prof,
                hostId = cur.activeHostId,
                prompt = prompt,
                title = cur.title,
                agentDisplayName = cur.agentDisplayName,
                adoptTargetId = cur.adoptTargetId,
                gen = stateGeneration,
            )
        }

        return try {
            val created = service.recreateAndAttachAdoptedSession(
                profile = args.profile,
                hostId = args.hostId,
                sessionName = args.prompt.sessionName,
                cwd = args.prompt.cwd,
            )
            synchronized(stateLock) {
                if (isLockedInternal || stateGeneration != args.gen) return null
                _state.value = _state.value.copy(isReattaching = false, recreatePrompt = null)
            }
            attach(
                profile = args.profile,
                sessionId = created.id,
                hostId = args.hostId,
                title = created.title.ifBlank { args.title },
                agentDisplayName = args.agentDisplayName,
                cwd = created.cwd.ifBlank { args.prompt.cwd },
                isLive = !created.isTerminalStatus,
                adopted = created.adopted,
                adoptTargetId = created.adoptTargetId ?: args.adoptTargetId,
                adoptSessionName = created.adoptSessionName ?: args.prompt.sessionName,
                skipPermissionsEnabled = created.skipPermissions,
            )
            created
        } catch (ce: CancellationException) {
            synchronized(stateLock) {
                if (stateGeneration == args.gen) {
                    _state.value = _state.value.copy(isReattaching = false)
                }
            }
            throw ce
        } catch (err: NativeTerminalError) {
            if (err == NativeTerminalError.Unauthorized) {
                val oldSocket = synchronized(stateLock) {
                    if (stateGeneration == args.gen) wipeLockedInternal() else null
                }
                oldSocket?.detachAndClose()
                onUnauthorized?.invoke()
            } else {
                synchronized(stateLock) {
                    if (stateGeneration == args.gen) {
                        _state.value = _state.value.copy(isReattaching = false, errorMessage = err.userMessage)
                    }
                }
            }
            null
        } catch (err: Exception) {
            synchronized(stateLock) {
                if (stateGeneration == args.gen) {
                    _state.value = _state.value.copy(
                        isReattaching = false,
                        errorMessage = err.message.orEmpty().ifBlank { "Could not recreate tmux session." },
                    )
                }
            }
            null
        }
    }

    private data class StopTarget(
        val profile: ServerProfile,
        val sessionId: String,
        val hostId: String?,
        val generation: Long,
    )

    // ---- Native Touch Selection Mode (Freeze Scrollback) ----

    fun enterSelectionMode() = synchronized(stateLock) {
        if (isLockedInternal || !AppLockPolicy.allowsNativeTerminalPresentation(isLocked = isLockedInternal)) {
            return@synchronized
        }
        val total = engine.totalLineCount
        val maxSnapshotLines = minOf(total, 1_500)
        val startRow = maxOf(0, total - maxSnapshotLines)
        val snapshotLines = ArrayList<TerminalLine>(maxSnapshotLines)
        for (r in startRow until total) {
            engine.lineAtAbsoluteRow(r)?.let { snapshotLines.add(it.snapshotCopy()) }
        }
        val plain = engine.extractPlainText(fromAbsoluteRow = startRow, toAbsoluteRow = maxOf(0, total - 1))
        val tokens = TerminalSelectableTokenDetector.detect(plain)
        _state.value = _state.value.copy(
            isSelectionModeActive = true,
            frozenSelectionSnapshot = NativeTerminalSelectionSnapshot(
                lines = snapshotLines,
                plainText = plain,
                detectedTokens = tokens,
            ),
        )
    }

    fun exitSelectionMode() = synchronized(stateLock) {
        _state.value = _state.value.copy(
            isSelectionModeActive = false,
            frozenSelectionSnapshot = null,
        )
    }

    // ---- ConnectivityObserver Instant Recovery (`afterSeq` + `ping`/`pong` Probe) ----

    fun recordNetworkReachability(isOnline: Boolean) = synchronized(stateLock) {
        isNetworkOnline = isOnline
    }

    fun handleNetworkPathChanged(isOnline: Boolean, profile: ServerProfile?) {
        var action: (() -> Unit)? = null
        synchronized(stateLock) {
            isNetworkOnline = isOnline
            val cur = _state.value
            if (isLockedInternal ||
                !AppLockPolicy.allowsNativeTerminalNetworkActivity(isLocked = isLockedInternal) ||
                cur.activeSessionId == null ||
                cur.fatalMessage != null
            ) {
                return
            }
            if (profile != null && profile.id == cur.activeProfileId) {
                activeProfile = profile
            }
            if (!isOnline) {
                networkProbeJob?.cancel()
                networkProbeJob = null
                return
            }

            reconnectAttempt = 0
            if (reconnectJob != null) {
                reconnectJob?.cancel()
                reconnectJob = null
                action = { openSocket(isReconnect = true) }
            } else if (socket == null && connectJob?.isActive != true) {
                val reconnect = hasAttachedOnce
                action = { openSocket(isReconnect = reconnect) }
            } else if (cur.connectionState == NativeTerminalConnectionState.CONNECTING ||
                cur.connectionState == NativeTerminalConnectionState.RECONNECTING
            ) {
                action = { teardownStaleSocketAndReconnect() }
            } else if (cur.connectionState == NativeTerminalConnectionState.CONNECTED) {
                networkProbeJob?.cancel()
                val gen = stateGeneration
                outboundChannel?.trySend(OutboundOp.Ping(gen))
                networkProbeJob = scope.launch {
                    delay(effectiveProbeTimeoutMs)
                    val shouldReconnect = synchronized(stateLock) {
                        if (stateGeneration == gen) {
                            networkProbeJob = null
                            true
                        } else {
                            false
                        }
                    }
                    if (shouldReconnect) {
                        teardownStaleSocketAndReconnect()
                    }
                }
            }
        }
        action?.invoke()
    }

    fun reconnectNow() {
        val shouldProceed = synchronized(stateLock) {
            val cur = _state.value
            if (isLockedInternal ||
                !AppLockPolicy.allowsNativeTerminalNetworkActivity(isLocked = isLockedInternal) ||
                cur.activeSessionId == null ||
                activeProfile == null
            ) {
                false
            } else {
                _state.value = cur.copy(fatalMessage = null, errorMessage = null)
                reconnectAttempt = 0
                true
            }
        }
        if (shouldProceed) {
            teardownStaleSocketAndReconnect()
        }
    }

    // ---- Internal WebSocket Connection & Frame Dispatch ----

    private fun canSendInputLocked(): Boolean {
        val cur = _state.value
        return !isLockedInternal &&
            AppLockPolicy.allowsNativeTerminalInput(isLocked = isLockedInternal) &&
            cur.connectionState == NativeTerminalConnectionState.CONNECTED &&
            cur.isSessionAlive &&
            outboundChannel != null
    }

    private fun enqueueOrderedInputLocked(data: String) {
        val ch = outboundChannel ?: return
        for (chunk in NativeTerminalRequestBuilder.splitInputChunks(data)) {
            ch.trySend(OutboundOp.Input(chunk))
        }
    }

    private fun startOutboundQueueLocked(
        socketDeferred: CompletableDeferred<NativeTerminalSocket>,
        generation: Long,
    ) {
        stopOutboundQueueLocked()
        val channel = Channel<OutboundOp>(Channel.UNLIMITED)
        outboundChannel = channel
        outboundDrainJob = scope.launch {
            val activeSocket = try {
                socketDeferred.await()
            } catch (_: Exception) {
                return@launch
            }
            for (op in channel) {
                try {
                    when (op) {
                        is OutboundOp.Input -> activeSocket.sendInput(op.data)
                        is OutboundOp.Resize -> activeSocket.sendResize(op.cols, op.rows, op.force)
                        is OutboundOp.Signal -> activeSocket.sendSignal(op.signal)
                        is OutboundOp.Ping -> {
                            try {
                                activeSocket.sendPing()
                            } catch (err: CancellationException) {
                                throw err
                            } catch (_: Exception) {
                                val stillCurrent = synchronized(stateLock) { stateGeneration == op.generation }
                                if (stillCurrent) {
                                    teardownStaleSocketAndReconnect()
                                }
                            }
                        }
                    }
                } catch (err: CancellationException) {
                    throw err
                } catch (_: Exception) {
                    val stillCurrent = synchronized(stateLock) { stateGeneration == generation }
                    if (!stillCurrent) break
                }
            }
        }
    }

    private fun stopOutboundQueueLocked() {
        outboundChannel?.close()
        outboundChannel = null
        outboundDrainJob?.cancel()
        outboundDrainJob = null
    }

    private data class ConnectParams(
        val profile: ServerProfile,
        val sessionId: String,
        val hostId: String?,
        val afterSeq: Int?,
        val epoch: String?,
        val cols: Int?,
        val rows: Int?,
        val forceResize: Boolean,
        val generation: Long,
    )

    private fun openSocket(isReconnect: Boolean) {
        val previousSocket: NativeTerminalSocket?
        val params: ConnectParams?
        val pendingDeferred: CompletableDeferred<NativeTerminalSocket>?
        synchronized(stateLock) {
            val cur = _state.value
            val prof = activeProfile
            val sid = cur.activeSessionId
            if (isLockedInternal ||
                !AppLockPolicy.allowsNativeTerminalNetworkActivity(isLocked = isLockedInternal) ||
                prof == null ||
                sid == null
            ) {
                return
            }
            connectJob?.cancel()
            connectJob = null
            reconnectJob?.cancel()
            reconnectJob = null
            networkProbeJob?.cancel()
            networkProbeJob = null
            stopOutboundQueueLocked()

            previousSocket = socket
            socket = null

            val gen = stateGeneration
            val socketDeferred = CompletableDeferred<NativeTerminalSocket>()
            startOutboundQueueLocked(socketDeferred, gen)
            _state.value = cur.copy(
                connectionState = if (isReconnect) {
                    NativeTerminalConnectionState.RECONNECTING
                } else {
                    NativeTerminalConnectionState.CONNECTING
                },
            )

            val mirrorAdopted = cur.adopted && !cur.takeOverAdoptedSize
            params = ConnectParams(
                profile = prof,
                sessionId = sid,
                hostId = cur.activeHostId,
                afterSeq = cur.lastSeq.takeIf { it > 0 },
                epoch = cur.epoch,
                cols = if (mirrorAdopted) null else viewportGridSize.cols,
                rows = if (mirrorAdopted) null else viewportGridSize.rows,
                forceResize = cur.adopted && cur.takeOverAdoptedSize,
                generation = gen,
            )
            pendingDeferred = socketDeferred
        }
        previousSocket?.close()

        val p = params ?: return
        val deferred = pendingDeferred ?: return
        val job = scope.launch {
            try {
                val newSocket = service.connectTerminalSession(
                    profile = p.profile,
                    sessionId = p.sessionId,
                    hostId = p.hostId,
                    afterSeq = p.afterSeq,
                    epoch = p.epoch,
                    initialCols = p.cols,
                    initialRows = p.rows,
                    forceResize = p.forceResize,
                    onFrame = { frame -> handleFrame(frame, generation = p.generation) },
                    onClosed = { err -> handleSocketClosed(error = err, generation = p.generation) },
                )
                val stale = synchronized(stateLock) {
                    if (stateGeneration != p.generation || isLockedInternal) {
                        true
                    } else {
                        socket = newSocket
                        false
                    }
                }
                if (stale) {
                    deferred.cancel()
                    newSocket.close()
                } else {
                    deferred.complete(newSocket)
                }
            } catch (err: CancellationException) {
                deferred.cancel(err)
                throw err
            } catch (err: NativeTerminalError) {
                deferred.cancel()
                synchronized(stateLock) {
                    if (stateGeneration == p.generation) stopOutboundQueueLocked()
                }
                handleConnectionFailure(err, generation = p.generation)
            } catch (err: Exception) {
                deferred.cancel()
                synchronized(stateLock) {
                    if (stateGeneration == p.generation) stopOutboundQueueLocked()
                }
                handleConnectionFailure(
                    NativeTerminalError.NetworkError(err.message.orEmpty()),
                    generation = p.generation,
                )
            }
        }
        synchronized(stateLock) {
            if (stateGeneration == p.generation) {
                connectJob = job
            } else {
                job.cancel()
            }
        }
    }

    private fun teardownStaleSocketAndReconnect() {
        val staleSocket = synchronized(stateLock) {
            networkProbeJob?.cancel()
            networkProbeJob = null
            connectJob?.cancel()
            connectJob = null
            stopOutboundQueueLocked()
            val s = socket
            socket = null
            reconnectAttempt = 0
            s
        }
        staleSocket?.close()
        openSocket(isReconnect = true)
    }

    private fun handleFrame(frame: NativeTerminalWsFrame, generation: Long) {
        var oscWrites: List<String> = emptyList()
        var triggerUnauthorized = false
        var socketToClose: NativeTerminalSocket? = null
        var socketToDetachAndClose: NativeTerminalSocket? = null

        synchronized(stateLock) {
            if (isLockedInternal || stateGeneration != generation) return
            networkProbeJob?.cancel()
            networkProbeJob = null

            val cur = _state.value
            when (frame) {
                is NativeTerminalWsFrame.Attached -> {
                    val session = frame.session
                    reconnectAttempt = 0
                    hasAttachedOnce = true
                    knowsAdopted = true

                    val epochChanged = session.epoch != null && session.epoch != cur.epoch
                    val nextEpoch = session.epoch ?: cur.epoch
                    var nextLastSeq = if (epochChanged) 0 else cur.lastSeq

                    if (session.adopted && !cur.takeOverAdoptedSize) {
                        applyLocalGridSizeLocked(TerminalGridSize.clamped(session.cols, session.rows))
                    } else {
                        applyLocalGridSizeLocked(viewportGridSize)
                        if (session.cols != viewportGridSize.cols || session.rows != viewportGridSize.rows) {
                            val force = session.adopted && cur.takeOverAdoptedSize
                            outboundChannel?.trySend(
                                OutboundOp.Resize(viewportGridSize.cols, viewportGridSize.rows, force),
                            )
                        }
                    }

                    var truncNotice = cur.truncationNotice
                    if (frame.truncated) {
                        engine.reset(clearScrollback = true)
                        truncNotice = "Older output was dropped from the server buffer."
                    }

                    var feedEvents: TerminalFeedEvents? = null
                    if (frame.replayData.isNotEmpty()) {
                        feedEvents = engine.feed(frame.replayData, isReplay = true)
                    }
                    nextLastSeq = maxOf(nextLastSeq, frame.toSeq)

                    val resolvedTitle = feedEvents?.windowTitle?.takeIf { it.isNotEmpty() }
                        ?: session.title.takeIf { it.isNotEmpty() }
                        ?: cur.title

                    _state.value = _state.value.copy(
                        connectionState = NativeTerminalConnectionState.CONNECTED,
                        errorMessage = null,
                        fatalMessage = null,
                        title = resolvedTitle,
                        cwd = session.cwd.takeIf { it.isNotEmpty() } ?: cur.cwd,
                        sessionStatus = session.status,
                        adopted = session.adopted,
                        adoptTargetId = session.adoptTargetId?.takeIf { it.isNotEmpty() } ?: cur.adoptTargetId,
                        adoptSessionName = session.adoptSessionName?.takeIf { it.isNotEmpty() } ?: cur.adoptSessionName,
                        skipPermissionsEnabled = session.skipPermissions,
                        epoch = nextEpoch,
                        lastSeq = nextLastSeq,
                        truncationNotice = truncNotice,
                    )
                    // OSC 52 clipboard writes in replayed history are intentionally suppressed
                    // so reconnecting/reattaching never overwrites the user's current clipboard.
                    syncEngineMetricsLocked()
                }

                is NativeTerminalWsFrame.Output -> {
                    if (frame.sessionId != cur.activeSessionId) return
                    if (frame.seq <= cur.lastSeq) return
                    val events = engine.feed(frame.data, isReplay = false)
                    val nextTitle = events.windowTitle?.takeIf { it.isNotEmpty() } ?: cur.title
                    _state.value = cur.copy(
                        lastSeq = frame.seq,
                        connectionState = NativeTerminalConnectionState.CONNECTED,
                        title = nextTitle,
                    )
                    oscWrites = collectOsc52IfAllowedLocked(events)
                    if (events.replies.isNotEmpty() && canSendInputLocked()) {
                        for (reply in events.replies) {
                            enqueueOrderedInputLocked(reply)
                        }
                    }
                    syncEngineMetricsLocked()
                }

                is NativeTerminalWsFrame.Status -> {
                    if (frame.sessionId != cur.activeSessionId) return
                    val s = frame.session
                    _state.value = cur.copy(
                        sessionStatus = frame.status,
                        title = s?.title?.takeIf { it.isNotEmpty() } ?: cur.title,
                        cwd = s?.cwd?.takeIf { it.isNotEmpty() } ?: cur.cwd,
                        adopted = s?.adopted ?: cur.adopted,
                        adoptTargetId = s?.adoptTargetId?.takeIf { it.isNotEmpty() } ?: cur.adoptTargetId,
                        adoptSessionName = s?.adoptSessionName?.takeIf { it.isNotEmpty() } ?: cur.adoptSessionName,
                        skipPermissionsEnabled = s?.skipPermissions ?: cur.skipPermissionsEnabled,
                    )
                }

                is NativeTerminalWsFrame.Exit -> {
                    if (frame.sessionId != cur.activeSessionId) return
                    _state.value = cur.copy(
                        exitCode = frame.exitCode,
                        exitSignal = frame.exitSignal,
                        sessionStatus = if (cur.isSessionAlive) "exited" else cur.sessionStatus,
                    )
                }

                is NativeTerminalWsFrame.Resized -> {
                    if (frame.sessionId != cur.activeSessionId) return
                    if (!cur.adopted || cur.takeOverAdoptedSize) return
                    applyLocalGridSizeLocked(TerminalGridSize.clamped(frame.cols, frame.rows))
                }

                is NativeTerminalWsFrame.Error -> {
                    if (frame.sessionId != null && frame.sessionId != cur.activeSessionId) return
                    when (frame.code) {
                        "unauthorized" -> {
                            socketToDetachAndClose = wipeLockedInternal()
                            triggerUnauthorized = true
                        }

                        "terminated" -> {
                            _state.value = cur.copy(
                                sessionStatus = "killed",
                                errorMessage = frame.message.ifBlank { "Session was stopped." },
                            )
                        }

                        "session_ended" -> {
                            _state.value = cur.copy(
                                sessionStatus = "exited",
                                errorMessage = frame.message.ifBlank { "Session ended." },
                            )
                        }

                        "not_found" -> {
                            stopOutboundQueueLocked()
                            socketToClose = socket
                            socket = null
                            _state.value = cur.copy(
                                sessionStatus = "exited",
                                fatalMessage = frame.message.ifBlank { "Terminal session no longer exists." },
                                connectionState = NativeTerminalConnectionState.DISCONNECTED,
                            )
                        }

                        else -> {
                            _state.value = cur.copy(errorMessage = frame.message)
                        }
                    }
                }

                is NativeTerminalWsFrame.Hint,
                NativeTerminalWsFrame.Pong,
                is NativeTerminalWsFrame.Unknown,
                -> Unit
            }
        }

        socketToClose?.close()
        socketToDetachAndClose?.detachAndClose()
        if (triggerUnauthorized) {
            onUnauthorized?.invoke()
        }
        if (oscWrites.isNotEmpty()) {
            val cb = onOsc52ClipboardWrite
            for (text in oscWrites) {
                cb?.invoke(text)
            }
        }
    }

    private fun collectOsc52IfAllowedLocked(events: TerminalFeedEvents): List<String> {
        if (events.osc52ClipboardWrites.isEmpty()) return emptyList()
        if (!AppLockPolicy.allowsNativeTerminalClipboardWrite(isLocked = isLockedInternal)) {
            return emptyList()
        }
        return events.osc52ClipboardWrites.toList()
    }

    private fun applyLocalGridSizeLocked(size: TerminalGridSize) {
        engine.resize(cols = size.clampedCols, rows = size.clampedRows)
        syncEngineMetricsLocked()
    }

    private fun syncEngineMetricsLocked() {
        _state.value = _state.value.copy(
            cols = engine.cols,
            rows = engine.rows,
            totalLineCount = engine.totalLineCount,
            scrollbackEvictedLines = engine.scrollback.totalEvictedLines,
            isAlternateScreenActive = engine.isAlternateScreenActive,
            applicationCursorMode = engine.applicationCursorMode,
            bracketedPasteMode = engine.bracketedPasteMode,
            bufferRevision = engine.revision,
        )
    }

    private fun handleSocketClosed(error: NativeTerminalError?, generation: Long) {
        val shouldProceed = synchronized(stateLock) {
            if (isLockedInternal || stateGeneration != generation) {
                false
            } else {
                networkProbeJob?.cancel()
                networkProbeJob = null
                stopOutboundQueueLocked()
                socket = null
                true
            }
        }
        if (!shouldProceed) return
        if (error != null) {
            handleConnectionFailure(error, generation = generation)
        } else {
            synchronized(stateLock) {
                scheduleReconnectLocked(generation)
            }
        }
    }

    private fun handleConnectionFailure(error: NativeTerminalError, generation: Long) {
        var oldSocket: NativeTerminalSocket? = null
        var notifyUnauthorized = false
        synchronized(stateLock) {
            if (isLockedInternal || stateGeneration != generation) return
            val cur = _state.value
            when (error) {
                NativeTerminalError.Unauthorized -> {
                    oldSocket = wipeLockedInternal()
                    notifyUnauthorized = true
                }

                is NativeTerminalError.ProtocolMismatch,
                NativeTerminalError.CrossOriginRedirectRefused,
                is NativeTerminalError.MissingAdoptTarget,
                is NativeTerminalError.NotFound,
                is NativeTerminalError.SessionEnded,
                is NativeTerminalError.Terminated,
                -> {
                    _state.value = cur.copy(
                        fatalMessage = error.userMessage,
                        connectionState = NativeTerminalConnectionState.DISCONNECTED,
                    )
                }

                NativeTerminalError.AppLocked,
                NativeTerminalError.NotConfigured,
                -> {
                    _state.value = cur.copy(
                        errorMessage = error.userMessage,
                        connectionState = NativeTerminalConnectionState.DISCONNECTED,
                    )
                }

                is NativeTerminalError.ServerError,
                is NativeTerminalError.NetworkError,
                -> {
                    _state.value = cur.copy(errorMessage = error.userMessage)
                    scheduleReconnectLocked(generation)
                }
            }
        }
        oldSocket?.detachAndClose()
        if (notifyUnauthorized) {
            onUnauthorized?.invoke()
        }
    }

    private fun scheduleReconnectLocked(generation: Long) {
        val cur = _state.value
        if (isLockedInternal ||
            stateGeneration != generation ||
            cur.activeSessionId == null ||
            activeProfile == null ||
            cur.fatalMessage != null
        ) {
            _state.value = cur.copy(connectionState = NativeTerminalConnectionState.DISCONNECTED)
            return
        }
        reconnectJob?.cancel()
        val exp = minOf(
            effectiveReconnectMaxMs.toDouble(),
            effectiveReconnectBaseMs.toDouble() * 2.0.pow(minOf(reconnectAttempt, 10)),
        )
        val delayMs = maxOf(20L, (exp * 0.75).toLong())
        reconnectAttempt += 1
        _state.value = cur.copy(connectionState = NativeTerminalConnectionState.RECONNECTING)
        reconnectJob = scope.launch {
            delay(delayMs)
            val shouldOpen = synchronized(stateLock) {
                if (stateGeneration == generation && !isLockedInternal) {
                    reconnectJob = null
                    true
                } else {
                    false
                }
            }
            if (shouldOpen) {
                openSocket(isReconnect = true)
            }
        }
    }
}
