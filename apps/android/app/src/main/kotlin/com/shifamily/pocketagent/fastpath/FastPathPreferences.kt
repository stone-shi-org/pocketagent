package com.shifamily.pocketagent.fastpath

import android.content.Context
import com.shifamily.pocketagent.actions.OkHttpHeadlessTransport
import com.shifamily.pocketagent.core.FastPathPreferenceStore
import com.shifamily.pocketagent.core.FastPathRouter
import com.shifamily.pocketagent.core.HeadlessHttpTransport
import com.shifamily.pocketagent.core.NativeChatError
import com.shifamily.pocketagent.core.NativeChatProtocolConstants
import com.shifamily.pocketagent.core.NativeChatRequestBuilder
import com.shifamily.pocketagent.core.NativeStructuredSessionSocket
import com.shifamily.pocketagent.core.NativeStructuredWSFrame
import com.shifamily.pocketagent.core.NativeStructuredWebSocketFactory
import com.shifamily.pocketagent.core.OriginGuard
import com.shifamily.pocketagent.network.MTLSClientRegistry
import okhttp3.CookieJar
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Backup-excluded SharedPreferences store persisting ONLY the single boolean
 * `fast_path_enabled_v1` opt-in preference (default `false`).
 *
 * Strictly zero secrets, zero transcripts, zero home lists, zero selections persisted.
 */
class SharedPreferencesFastPathPreferenceStore(
    context: Context,
) : FastPathPreferenceStore {
    private val prefs = context.applicationContext.getSharedPreferences(
        FastPathRouter.PREFS_FILE_NAME,
        Context.MODE_PRIVATE,
    )

    override fun loadEnabled(): Boolean =
        prefs.getBoolean(FastPathRouter.PREF_KEY_ENABLED, false)

    override fun saveEnabled(enabled: Boolean) {
        prefs.edit().putBoolean(FastPathRouter.PREF_KEY_ENABLED, enabled).apply()
    }
}

/**
 * Production OkHttp clients & WebSocket factory for Fast-Path Home/Fleet and streaming Chat.
 *
 * Enforces:
 * - `CookieJar.NO_COOKIES` (explicit same-origin `Cookie` header only)
 * - `followRedirects(false)` / `followSslRedirects(false)`
 * - Per-profile mTLS client certificates via [MTLSClientRegistry.applyMtls]
 * - `OriginGuard` validation before opening any WebSocket
 */
object FastPathNetworkFactory {
    private const val MAX_HISTORY_RESPONSE_BYTES: Int = 8 * 1024 * 1024

    fun createStreamingHttpTransport(): HeadlessHttpTransport {
        val client = MTLSClientRegistry.applyMtls(
            OkHttpClient.Builder()
                .cookieJar(CookieJar.NO_COOKIES)
                .followRedirects(false)
                .followSslRedirects(false)
                .connectTimeout(15, TimeUnit.SECONDS)
                .readTimeout(90, TimeUnit.SECONDS)
                .writeTimeout(60, TimeUnit.SECONDS),
        ).build()
        return OkHttpHeadlessTransport(
            client = client,
            maxResponseBytes = MAX_HISTORY_RESPONSE_BYTES,
        )
    }

    fun createStructuredWebSocketFactory(): NativeStructuredWebSocketFactory {
        val wsClient = MTLSClientRegistry.applyMtls(
            OkHttpClient.Builder()
                .cookieJar(CookieJar.NO_COOKIES)
                .followRedirects(false)
                .followSslRedirects(false)
                .connectTimeout(15, TimeUnit.SECONDS)
                .readTimeout(0, TimeUnit.MILLISECONDS)
                .writeTimeout(30, TimeUnit.SECONDS)
                .pingInterval(20, TimeUnit.SECONDS),
        ).build()

        return NativeStructuredWebSocketFactory {
                wsUrl,
                cookieHeader,
                originGuard,
                sessionId,
                afterSeq,
                epoch,
                onFrame,
                onClosed,
            ->
            if (!NativeChatRequestBuilder.isWebSocketSameOrigin(wsUrl, originGuard)) {
                throw NativeChatError.CrossOriginRedirectRefused
            }
            OkHttpStructuredSessionSocket(
                client = wsClient,
                wsUrl = wsUrl,
                cookieHeader = cookieHeader,
                originSerialized = originGuard.allowedOrigin.serialized,
                sessionId = sessionId,
                afterSeq = afterSeq,
                epoch = epoch,
                onFrame = onFrame,
                onClosed = onClosed,
            ).also { it.start() }
        }
    }
}

private class OkHttpStructuredSessionSocket(
    private val client: OkHttpClient,
    private val wsUrl: String,
    private val cookieHeader: String,
    private val originSerialized: String,
    private val sessionId: String,
    private val afterSeq: Int?,
    private val epoch: String?,
    private val onFrame: (NativeStructuredWSFrame) -> Unit,
    private val onClosed: (NativeChatError?) -> Unit,
) : NativeStructuredSessionSocket {

    private val closedByClient = AtomicBoolean(false)
    private val notifiedClosed = AtomicBoolean(false)

    @Volatile
    private var webSocket: WebSocket? = null

    fun start() {
        val request = Request.Builder()
            .url(wsUrl)
            .header("Cookie", cookieHeader)
            .header("Origin", originSerialized)
            .build()

        webSocket = client.newWebSocket(
            request,
            object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    val attach = NativeChatRequestBuilder.encodeWsAttachFrame(
                        sessionId = sessionId,
                        afterSeq = afterSeq,
                        epoch = epoch,
                    )
                    webSocket.send(attach)
                }

                override fun onMessage(webSocket: WebSocket, text: String) {
                    if (closedByClient.get()) return
                    val parsed = NativeStructuredWSFrame.parse(text) ?: return
                    onFrame(parsed)
                }

                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                    webSocket.close(1000, null)
                    emitClosedIfNeeded(mapCloseCode(code, reason))
                }

                override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                    emitClosedIfNeeded(mapCloseCode(code, reason))
                }

                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                    val err = when (response?.code) {
                        401, 403 -> NativeChatError.Unauthorized
                        in 300..399 -> NativeChatError.CrossOriginRedirectRefused
                        else -> NativeChatError.NetworkError(t.message.orEmpty())
                    }
                    emitClosedIfNeeded(err)
                }
            },
        )
    }

    override suspend fun sendPrompt(text: String, attachmentIds: List<String>) {
        val ws = webSocket ?: throw NativeChatError.NetworkError("Session stream is not connected.")
        val frame = NativeChatRequestBuilder.encodeWsPromptFrame(
            sessionId = sessionId,
            text = text,
            attachmentIds = attachmentIds,
        )
        if (!ws.send(frame)) {
            throw NativeChatError.NetworkError("Failed to queue prompt on session stream.")
        }
    }

    override suspend fun sendInterrupt() {
        val ws = webSocket ?: return
        ws.send(NativeChatRequestBuilder.encodeWsInterruptFrame(sessionId))
    }

    override suspend fun sendQueuedPromptAction(promptId: String, action: String) {
        val ws = webSocket ?: throw NativeChatError.NetworkError("Session stream is not connected.")
        val frame = NativeChatRequestBuilder.encodeWsQueuedPromptFrame(
            sessionId = sessionId,
            promptId = promptId,
            action = action,
        ) ?: return
        if (!ws.send(frame)) {
            throw NativeChatError.NetworkError("Failed to update queued prompt on session stream.")
        }
    }

    override fun close() {
        if (!closedByClient.compareAndSet(false, true)) return
        val ws = webSocket
        webSocket = null
        try {
            ws?.close(1000, "client_closed")
        } catch (_: Exception) {
            try {
                ws?.cancel()
            } catch (_: Exception) {
            }
        }
    }

    private fun mapCloseCode(code: Int, reason: String): NativeChatError? = when (code) {
        NativeChatProtocolConstants.WS_CLOSE_UNAUTHORIZED -> NativeChatError.Unauthorized
        NativeChatProtocolConstants.WS_CLOSE_PROTOCOL_MISMATCH -> NativeChatError.ProtocolMismatch(reason)
        1000 -> null
        else -> NativeChatError.NetworkError(reason.ifBlank { "WebSocket closed ($code)." })
    }

    private fun emitClosedIfNeeded(error: NativeChatError?) {
        if (closedByClient.get()) return
        if (!notifiedClosed.compareAndSet(false, true)) return
        webSocket = null
        onClosed(error)
    }
}
