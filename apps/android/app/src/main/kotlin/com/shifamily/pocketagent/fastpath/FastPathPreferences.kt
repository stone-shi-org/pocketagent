package com.shifamily.pocketagent.fastpath

import android.content.Context
import android.content.SharedPreferences
import com.shifamily.pocketagent.actions.OkHttpHeadlessTransport
import com.shifamily.pocketagent.core.FastPathPreferenceStore
import com.shifamily.pocketagent.core.FastPathRouter
import com.shifamily.pocketagent.core.HeadlessHttpTransport
import com.shifamily.pocketagent.core.LastUsedHostJsonCodec
import com.shifamily.pocketagent.core.LastUsedHostStore
import com.shifamily.pocketagent.core.LastUsedHostValidator
import com.shifamily.pocketagent.core.NativeBrowserClient
import com.shifamily.pocketagent.core.NativeBrowserError
import com.shifamily.pocketagent.core.NativeBrowserRequestBuilder
import com.shifamily.pocketagent.core.NativeBrowserServerMessage
import com.shifamily.pocketagent.core.NativeBrowserSocket
import com.shifamily.pocketagent.core.NativeBrowserWebSocketFactory
import com.shifamily.pocketagent.core.NativeChatError
import com.shifamily.pocketagent.core.NativeChatProtocolConstants
import com.shifamily.pocketagent.core.NativeChatRequestBuilder
import com.shifamily.pocketagent.core.NativeStructuredSessionSocket
import com.shifamily.pocketagent.core.NativeStructuredWSFrame
import com.shifamily.pocketagent.core.NativeStructuredWebSocketFactory
import com.shifamily.pocketagent.core.NativeNotesTreePreferenceStore
import com.shifamily.pocketagent.core.NativeNotesTreePreferencesLimits
import com.shifamily.pocketagent.core.NativeWordCompletionPreferenceStore
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import com.shifamily.pocketagent.core.NativeTerminalError
import com.shifamily.pocketagent.core.NativeTerminalFontPreferenceConstants
import com.shifamily.pocketagent.core.NativeTerminalProtocolConstants
import com.shifamily.pocketagent.core.NativeTerminalRequestBuilder
import com.shifamily.pocketagent.core.NativeTerminalSignal
import com.shifamily.pocketagent.core.NativeTerminalSocket
import com.shifamily.pocketagent.core.NativeTerminalWebSocketFactory
import com.shifamily.pocketagent.core.NativeTerminalWsFrame
import com.shifamily.pocketagent.core.OriginGuard
import com.shifamily.pocketagent.core.TerminalPinchQuantizer
import com.shifamily.pocketagent.core.WorkspaceDeviceClass
import com.shifamily.pocketagent.core.WorkspaceInspectorTab
import com.shifamily.pocketagent.core.WorkspaceSplitLayoutCalculator
import com.shifamily.pocketagent.core.WorkspaceSplitPreferenceStore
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
 * `fast_path_enabled_v1` preference, distinguishing an unset key (`null`) from an explicit
 * `false` so Android tablets default ON while respecting an explicit opt-out (`PA-454`).
 *
 * Strictly zero secrets, zero transcripts, zero home lists, zero selections persisted.
 */
class SharedPreferencesFastPathPreferenceStore internal constructor(
    private val prefs: SharedPreferences,
) : FastPathPreferenceStore {
    constructor(context: Context) : this(
        context.applicationContext.getSharedPreferences(
            FastPathRouter.PREFS_FILE_NAME,
            Context.MODE_PRIVATE,
        ),
    )

    override fun loadEnabledOrNull(): Boolean? =
        if (!prefs.contains(FastPathRouter.PREF_KEY_ENABLED)) {
            null
        } else {
            prefs.getBoolean(FastPathRouter.PREF_KEY_ENABLED, false)
        }

    override fun loadEnabled(): Boolean = loadEnabledOrNull() ?: false

    override fun saveEnabled(enabled: Boolean) {
        prefs.edit().putBoolean(FastPathRouter.PREF_KEY_ENABLED, enabled).apply()
    }

    override fun loadNativeTerminalEnabled(): Boolean =
        prefs.getBoolean(FastPathRouter.PREF_KEY_NATIVE_TERMINAL_ENABLED, true)

    override fun saveNativeTerminalEnabled(enabled: Boolean) {
        prefs.edit().putBoolean(FastPathRouter.PREF_KEY_NATIVE_TERMINAL_ENABLED, enabled).apply()
    }
}

/**
 * Backup-excluded, device-local SharedPreferences store persisting ONLY the opaque
 * `selectedHostId` keyed by `serverProfile.id` for Hub servers (`PA-465`) inside
 * `pocketagent_fast_path_prefs.xml` (explicitly excluded from cloud backup & device transfer
 * in `backup_rules.xml` and `data_extraction_rules.xml`; never AppSearch).
 *
 * Cleared immediately for a server on logout, server deletion, and URL/origin changes.
 */
class SharedPreferencesLastUsedHostStore internal constructor(
    private val prefs: SharedPreferences,
    private val maxEntries: Int = LastUsedHostValidator.MAX_ENTRIES,
) : LastUsedHostStore {
    private val lock = Any()

    constructor(context: Context) : this(
        context.applicationContext.getSharedPreferences(
            FastPathRouter.PREFS_FILE_NAME,
            Context.MODE_PRIVATE,
        ),
    )

    override fun loadHostId(serverId: String): String? {
        val key = LastUsedHostValidator.normalizeServerId(serverId) ?: return null
        return synchronized(lock) {
            val map = LastUsedHostJsonCodec.decode(
                prefs.getString(LastUsedHostValidator.PREF_KEY_LAST_USED_HUB_HOST_MAP_V1, null),
                maxEntries = maxEntries,
            )
            map[key]
        }
    }

    override fun saveHostId(hostId: String, serverId: String) {
        val key = LastUsedHostValidator.normalizeServerId(serverId) ?: return
        val cleanHost = LastUsedHostValidator.sanitizeHostId(hostId) ?: return
        synchronized(lock) {
            val map = LastUsedHostJsonCodec.decode(
                prefs.getString(LastUsedHostValidator.PREF_KEY_LAST_USED_HUB_HOST_MAP_V1, null),
                maxEntries = maxEntries,
            )
            if (map[key] == cleanHost) return
            map[key] = cleanHost
            val encoded = LastUsedHostJsonCodec.encode(map, maxEntries = maxEntries, preservingKey = key)
            val editor = prefs.edit()
            if (encoded == null) {
                editor.remove(LastUsedHostValidator.PREF_KEY_LAST_USED_HUB_HOST_MAP_V1)
            } else {
                editor.putString(LastUsedHostValidator.PREF_KEY_LAST_USED_HUB_HOST_MAP_V1, encoded)
            }
            editor.apply()
        }
    }

    override fun clearHostId(serverId: String) {
        val key = LastUsedHostValidator.normalizeServerId(serverId) ?: return
        synchronized(lock) {
            val map = LastUsedHostJsonCodec.decode(
                prefs.getString(LastUsedHostValidator.PREF_KEY_LAST_USED_HUB_HOST_MAP_V1, null),
                maxEntries = maxEntries,
            )
            if (map.remove(key) == null) return
            val encoded = LastUsedHostJsonCodec.encode(map, maxEntries = maxEntries)
            val editor = prefs.edit()
            if (encoded == null) {
                editor.remove(LastUsedHostValidator.PREF_KEY_LAST_USED_HUB_HOST_MAP_V1)
            } else {
                editor.putString(LastUsedHostValidator.PREF_KEY_LAST_USED_HUB_HOST_MAP_V1, encoded)
            }
            editor.apply()
        }
    }

    override fun clearAll() {
        synchronized(lock) {
            prefs.edit().remove(LastUsedHostValidator.PREF_KEY_LAST_USED_HUB_HOST_MAP_V1).apply()
        }
    }
}

/**
 * Backup-excluded SharedPreferences store persisting **strictly non-secret UI layout
 * preferences** (last chosen [WorkspaceInspectorTab] and clamped primary split ratio per
 * [WorkspaceDeviceClass]) for `NativeWorkspaceSplitScreen` (`PA-413`).
 *
 * Zero session IDs, host IDs, file paths, diffs, prompts, or secrets are ever persisted.
 */
class SharedPreferencesWorkspaceSplitPreferenceStore(
    context: Context,
) : WorkspaceSplitPreferenceStore {
    private val prefs = context.applicationContext.getSharedPreferences(
        FastPathRouter.PREFS_FILE_NAME,
        Context.MODE_PRIVATE,
    )

    override fun loadTab(deviceClass: WorkspaceDeviceClass): WorkspaceInspectorTab =
        WorkspaceInspectorTab.fromWire(prefs.getString(WorkspaceSplitPreferenceStore.tabKey(deviceClass), null))
            ?: WorkspaceSplitLayoutCalculator.defaultTab(deviceClass)

    override fun saveTab(tab: WorkspaceInspectorTab, deviceClass: WorkspaceDeviceClass) {
        prefs.edit()
            .putString(WorkspaceSplitPreferenceStore.tabKey(deviceClass), tab.wireValue)
            .apply()
    }

    override fun loadPrimaryRatio(deviceClass: WorkspaceDeviceClass): Double {
        val key = WorkspaceSplitPreferenceStore.ratioKey(deviceClass)
        val defaultRatio = WorkspaceSplitLayoutCalculator.defaultPrimaryRatio(deviceClass)
        if (!prefs.contains(key)) return defaultRatio
        return WorkspaceSplitLayoutCalculator.clampRatio(prefs.getFloat(key, defaultRatio.toFloat()).toDouble())
    }

    override fun savePrimaryRatio(ratio: Double, deviceClass: WorkspaceDeviceClass) {
        val clamped = WorkspaceSplitLayoutCalculator.clampRatio(ratio)
        prefs.edit()
            .putFloat(WorkspaceSplitPreferenceStore.ratioKey(deviceClass), clamped.toFloat())
            .apply()
    }

    override fun resetAllPreferences() {
        val editor = prefs.edit()
        for (dc in WorkspaceDeviceClass.entries) {
            editor.remove(WorkspaceSplitPreferenceStore.tabKey(dc))
            editor.remove(WorkspaceSplitPreferenceStore.ratioKey(dc))
        }
        editor.apply()
    }
}

/**
 * Backup-excluded SharedPreferences store persisting ONLY the numeric monospace font size
 * (`9..28 pt`) for `NativeTerminalScreen` (PA-407). Zero terminal content is ever persisted.
 */
class SharedPreferencesTerminalFontPreferenceStore(
    context: Context,
) {
    private val prefs = context.applicationContext.getSharedPreferences(
        FastPathRouter.PREFS_FILE_NAME,
        Context.MODE_PRIVATE,
    )

    fun loadFontSize(isTablet: Boolean): Int {
        val stored = prefs.getInt(NativeTerminalFontPreferenceConstants.PREF_KEY_FONT_SIZE_PT, 0)
        if (stored == 0) {
            return if (isTablet) {
                NativeTerminalFontPreferenceConstants.DEFAULT_TABLET_FONT_SIZE_PT
            } else {
                NativeTerminalFontPreferenceConstants.DEFAULT_PHONE_FONT_SIZE_PT
            }
        }
        return TerminalPinchQuantizer.clampFontSize(stored)
    }

    fun saveFontSize(pt: Int) {
        prefs.edit()
            .putInt(
                NativeTerminalFontPreferenceConstants.PREF_KEY_FONT_SIZE_PT,
                TerminalPinchQuantizer.clampFontSize(pt),
            )
            .apply()
    }
}

/**
 * Backup-excluded SharedPreferences store persisting per-vault Native Notes folder tree
 * expansion, last-opened note path, and sidebar visibility (`PA-455`) inside
 * `pocketagent_fast_path_prefs.xml` (explicitly excluded in `backup_rules.xml` and
 * `data_extraction_rules.xml`).
 *
 * Wiped immediately on logout, server deletion, URL/origin change, and full sign-out;
 * never read or mutated while App Lock is active.
 */
class SharedPreferencesNativeNotesTreePreferenceStore(
    context: Context,
) : NativeNotesTreePreferenceStore {
    private val prefs = context.applicationContext.getSharedPreferences(
        FastPathRouter.PREFS_FILE_NAME,
        Context.MODE_PRIVATE,
    )

    override fun loadRawJson(): String? =
        prefs.getString(NativeNotesTreePreferencesLimits.PREF_KEY_TREE_STATE_V1, null)

    override fun saveRawJson(rawJson: String?) {
        val editor = prefs.edit()
        if (rawJson.isNullOrEmpty()) {
            editor.remove(NativeNotesTreePreferencesLimits.PREF_KEY_TREE_STATE_V1)
        } else {
            editor.putString(NativeNotesTreePreferencesLimits.PREF_KEY_TREE_STATE_V1, rawJson)
        }
        editor.apply()
    }
}

/**
 * Process-wide reactive bus notifying open composers immediately when the non-secret
 * English Word Completion toggle changes in settings (`PA-460`).
 */
object WordCompletionPreferenceBus {
    private val _enabled = MutableStateFlow<Boolean?>(null)
    val enabledFlow: StateFlow<Boolean?> = _enabled.asStateFlow()

    fun publish(enabled: Boolean) {
        _enabled.value = enabled
    }
}

/**
 * Backup-excluded SharedPreferences store persisting ONLY the single non-secret boolean
 * `word_completion_enabled_v1` (default ON) for optional bundled English dictionary
 * completion (`PA-460`).
 */
class SharedPreferencesWordCompletionPreferenceStore(
    context: Context,
) : NativeWordCompletionPreferenceStore {
    private val prefs = context.applicationContext.getSharedPreferences(
        FastPathRouter.PREFS_FILE_NAME,
        Context.MODE_PRIVATE,
    )

    override fun loadEnabled(): Boolean =
        prefs.getBoolean(NativeWordCompletionPreferenceStore.PREF_KEY_WORD_COMPLETION_ENABLED, true)

    override fun saveEnabled(enabled: Boolean) {
        prefs.edit()
            .putBoolean(NativeWordCompletionPreferenceStore.PREF_KEY_WORD_COMPLETION_ENABLED, enabled)
            .apply()
        WordCompletionPreferenceBus.publish(enabled)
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

    /**
     * Production OkHttp WebSocket factory for 120 Hz native PTY terminals (PA-407).
     * Shares `CookieJar.NO_COOKIES`, `followRedirects(false)`, mTLS client certs,
     * `OriginGuard`, and a strict serial FIFO pre-open queue so `attach` is always frame 0.
     */
    fun createTerminalWebSocketFactory(): NativeTerminalWebSocketFactory {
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

        return NativeTerminalWebSocketFactory {
                wsUrl,
                cookieHeader,
                originGuard,
                sessionId,
                afterSeq,
                epoch,
                initialCols,
                initialRows,
                forceResize,
                onFrame,
                onClosed,
            ->
            if (!NativeTerminalRequestBuilder.isWebSocketSameOrigin(wsUrl, originGuard)) {
                throw NativeTerminalError.CrossOriginRedirectRefused
            }
            OkHttpNativeTerminalSocket(
                client = wsClient,
                wsUrl = wsUrl,
                cookieHeader = cookieHeader,
                originSerialized = originGuard.allowedOrigin.serialized,
                sessionId = sessionId,
                afterSeq = afterSeq,
                epoch = epoch,
                initialCols = initialCols,
                initialRows = initialRows,
                forceResize = forceResize,
                onFrame = onFrame,
                onClosed = onClosed,
            ).also { it.start() }
        }
    }

    /**
     * Production OkHttp WebSocket factory for the 60 fps native Shared Browser viewer (`PA-412`).
     * Enforces `CookieJar.NO_COOKIES`, `followRedirects(false)`, mTLS client certs,
     * [OriginGuard], explicit `Cookie` + `Origin` headers, and a strict serial FIFO pre-open queue.
     */
    fun createBrowserWebSocketFactory(): NativeBrowserWebSocketFactory {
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

        return NativeBrowserWebSocketFactory { wsUrl, cookieHeader, originGuard, onMessage, onClosed ->
            if (!NativeBrowserRequestBuilder.isWebSocketSameOrigin(wsUrl, originGuard)) {
                throw NativeBrowserError.CrossOriginRedirectRefused
            }
            OkHttpNativeBrowserSocket(
                client = wsClient,
                wsUrl = wsUrl,
                cookieHeader = cookieHeader,
                originSerialized = originGuard.allowedOrigin.serialized,
                onMessage = onMessage,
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

    override suspend fun sendModel(model: String) {
        val ws = webSocket ?: throw NativeChatError.NetworkError("Session stream is not connected.")
        val frame = NativeChatRequestBuilder.encodeWsModelFrame(sessionId = sessionId, model = model) ?: return
        if (!ws.send(frame)) {
            throw NativeChatError.NetworkError("Failed to update model on session stream.")
        }
    }

    override suspend fun sendEffort(effort: String?) {
        val ws = webSocket ?: throw NativeChatError.NetworkError("Session stream is not connected.")
        val frame = NativeChatRequestBuilder.encodeWsEffortFrame(sessionId = sessionId, effort = effort)
        if (!ws.send(frame)) {
            throw NativeChatError.NetworkError("Failed to update effort on session stream.")
        }
    }

    override suspend fun sendMode(mode: String) {
        val ws = webSocket ?: throw NativeChatError.NetworkError("Session stream is not connected.")
        val frame = NativeChatRequestBuilder.encodeWsModeFrame(sessionId = sessionId, mode = mode) ?: return
        if (!ws.send(frame)) {
            throw NativeChatError.NetworkError("Failed to update agent mode on session stream.")
        }
    }

    override suspend fun sendLocalCommand(name: String, args: String) {
        val ws = webSocket ?: throw NativeChatError.NetworkError("Session stream is not connected.")
        val frame = NativeChatRequestBuilder.encodeWsLocalCommandFrame(
            sessionId = sessionId,
            name = name,
            args = args,
        ) ?: return
        if (!ws.send(frame)) {
            throw NativeChatError.NetworkError("Failed to run /$name on session stream.")
        }
    }

    override suspend fun sendPermission(
        requestId: String,
        choice: com.shifamily.pocketagent.core.NativeChatApprovalChoice,
        message: String?,
        answer: com.shifamily.pocketagent.core.NativeChatQuestionAnswer?,
    ) {
        val ws = webSocket ?: throw NativeChatError.NetworkError("Session stream is not connected.")
        val frame = NativeChatRequestBuilder.encodeWsPermissionFrame(
            sessionId = sessionId,
            requestId = requestId,
            choice = choice,
            message = message,
            answer = answer,
        )
        if (!ws.send(frame)) {
            throw NativeChatError.NetworkError("Failed to submit permission decision on session stream.")
        }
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

private class OkHttpNativeTerminalSocket(
    private val client: OkHttpClient,
    private val wsUrl: String,
    private val cookieHeader: String,
    private val originSerialized: String,
    private val sessionId: String,
    private val afterSeq: Int?,
    private val epoch: String?,
    private val initialCols: Int?,
    private val initialRows: Int?,
    private val forceResize: Boolean,
    private val onFrame: (NativeTerminalWsFrame) -> Unit,
    private val onClosed: (NativeTerminalError?) -> Unit,
) : NativeTerminalSocket {

    private val sendLock = Any()
    private val pendingBeforeOpen = ArrayDeque<String>()
    private var isOpen: Boolean = false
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
                    synchronized(sendLock) {
                        if (closedByClient.get()) return
                        val attach = NativeTerminalRequestBuilder.encodeAttachFrame(
                            sessionId = sessionId,
                            afterSeq = afterSeq,
                            epoch = epoch,
                            cols = initialCols,
                            rows = initialRows,
                            force = forceResize,
                        )
                        if (attach != null) {
                            webSocket.send(attach)
                        }
                        isOpen = true
                        while (pendingBeforeOpen.isNotEmpty()) {
                            webSocket.send(pendingBeforeOpen.removeFirst())
                        }
                    }
                }

                override fun onMessage(webSocket: WebSocket, text: String) {
                    if (closedByClient.get()) return
                    val parsed = NativeTerminalWsFrame.parse(text) ?: return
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
                        401, 403 -> NativeTerminalError.Unauthorized
                        in 300..399 -> NativeTerminalError.CrossOriginRedirectRefused
                        else -> NativeTerminalError.NetworkError(t.message.orEmpty())
                    }
                    emitClosedIfNeeded(err)
                }
            },
        )
    }

    private fun enqueueOrSend(frames: List<String>) {
        if (frames.isEmpty()) return
        synchronized(sendLock) {
            if (closedByClient.get()) {
                throw NativeTerminalError.NetworkError("Terminal socket is closed.")
            }
            if (!isOpen) {
                for (f in frames) pendingBeforeOpen.addLast(f)
                return
            }
            val ws = webSocket ?: throw NativeTerminalError.NetworkError("Terminal socket is not connected.")
            for (f in frames) {
                if (!ws.send(f)) {
                    throw NativeTerminalError.NetworkError("Failed to queue terminal frame.")
                }
            }
        }
    }

    override suspend fun sendInput(data: String) {
        val frames = NativeTerminalRequestBuilder.splitInputChunks(data).mapNotNull { chunk ->
            NativeTerminalRequestBuilder.encodeInputFrame(sessionId = sessionId, data = chunk)
        }
        enqueueOrSend(frames)
    }

    override suspend fun sendResize(cols: Int, rows: Int, force: Boolean) {
        val frame = NativeTerminalRequestBuilder.encodeResizeFrame(
            sessionId = sessionId,
            cols = cols,
            rows = rows,
            force = force,
        ) ?: return
        enqueueOrSend(listOf(frame))
    }

    override suspend fun sendSignal(signal: NativeTerminalSignal) {
        val frame = NativeTerminalRequestBuilder.encodeSignalFrame(
            sessionId = sessionId,
            signal = signal,
        ) ?: return
        enqueueOrSend(listOf(frame))
    }

    override suspend fun sendPing() {
        enqueueOrSend(listOf(NativeTerminalRequestBuilder.encodePingFrame()))
    }

    override fun detachAndClose() {
        val ws: WebSocket?
        val detachFrame = NativeTerminalRequestBuilder.encodeDetachFrame(sessionId)
        synchronized(sendLock) {
            if (!closedByClient.compareAndSet(false, true)) return
            pendingBeforeOpen.clear()
            ws = webSocket
            webSocket = null
            if (isOpen && detachFrame != null) {
                try {
                    ws?.send(detachFrame)
                } catch (_: Exception) {
                }
            }
            isOpen = false
        }
        try {
            ws?.close(1000, "client_detached")
        } catch (_: Exception) {
            try {
                ws?.cancel()
            } catch (_: Exception) {
            }
        }
    }

    override fun close() {
        val ws: WebSocket?
        synchronized(sendLock) {
            if (!closedByClient.compareAndSet(false, true)) return
            pendingBeforeOpen.clear()
            isOpen = false
            ws = webSocket
            webSocket = null
        }
        try {
            ws?.close(1000, "client_closed")
        } catch (_: Exception) {
            try {
                ws?.cancel()
            } catch (_: Exception) {
            }
        }
    }

    private fun mapCloseCode(code: Int, reason: String): NativeTerminalError? = when (code) {
        NativeTerminalProtocolConstants.WS_CLOSE_UNAUTHORIZED -> NativeTerminalError.Unauthorized
        NativeTerminalProtocolConstants.WS_CLOSE_PROTOCOL_MISMATCH -> NativeTerminalError.ProtocolMismatch(reason)
        1000 -> null
        else -> NativeTerminalError.NetworkError(reason.ifBlank { "WebSocket closed ($code)." })
    }

    private fun emitClosedIfNeeded(error: NativeTerminalError?) {
        if (closedByClient.get()) return
        if (!notifiedClosed.compareAndSet(false, true)) return
        synchronized(sendLock) {
            pendingBeforeOpen.clear()
            isOpen = false
            webSocket = null
        }
        onClosed(error)
    }
}

private class OkHttpNativeBrowserSocket(
    private val client: OkHttpClient,
    private val wsUrl: String,
    private val cookieHeader: String,
    private val originSerialized: String,
    private val onMessage: (NativeBrowserServerMessage) -> Unit,
    private val onClosed: (NativeBrowserError?) -> Unit,
) : NativeBrowserSocket {

    private val sendLock = Any()
    private val pendingBeforeOpen = ArrayDeque<String>()
    private var isOpen: Boolean = false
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
                    synchronized(sendLock) {
                        if (closedByClient.get()) return
                        isOpen = true
                        while (pendingBeforeOpen.isNotEmpty()) {
                            webSocket.send(pendingBeforeOpen.removeFirst())
                        }
                    }
                }

                override fun onMessage(webSocket: WebSocket, text: String) {
                    if (closedByClient.get()) return
                    val parsed = NativeBrowserServerMessage.parse(text) ?: return
                    onMessage(parsed)
                }

                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                    webSocket.close(1000, null)
                    emitClosedIfNeeded(
                        NativeBrowserClient.mapWebSocketCloseError(
                            closeCode = code,
                            reason = reason,
                        ),
                    )
                }

                override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                    emitClosedIfNeeded(
                        if (code == 1000) {
                            null
                        } else {
                            NativeBrowserClient.mapWebSocketCloseError(
                                closeCode = code,
                                reason = reason,
                            )
                        },
                    )
                }

                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                    val mapped = NativeBrowserClient.mapWebSocketCloseError(
                        closeCode = null,
                        reason = "",
                        httpStatusCode = response?.code,
                        detail = t.message.orEmpty(),
                    )
                    emitClosedIfNeeded(mapped)
                }
            },
        )
    }

    override suspend fun sendFrame(jsonString: String) {
        synchronized(sendLock) {
            if (closedByClient.get()) {
                throw NativeBrowserError.NetworkError("Browser socket is closed.")
            }
            if (!isOpen) {
                pendingBeforeOpen.addLast(jsonString)
                return
            }
            val ws = webSocket ?: throw NativeBrowserError.NetworkError("Browser socket is not connected.")
            if (!ws.send(jsonString)) {
                throw NativeBrowserError.NetworkError("Failed to queue browser input frame.")
            }
        }
    }

    override fun close() {
        val ws: WebSocket?
        synchronized(sendLock) {
            if (!closedByClient.compareAndSet(false, true)) return
            pendingBeforeOpen.clear()
            isOpen = false
            ws = webSocket
            webSocket = null
        }
        try {
            ws?.close(1000, "client_closed")
        } catch (_: Exception) {
            try {
                ws?.cancel()
            } catch (_: Exception) {
            }
        }
    }

    private fun emitClosedIfNeeded(error: NativeBrowserError?) {
        if (closedByClient.get()) return
        if (!notifiedClosed.compareAndSet(false, true)) return
        synchronized(sendLock) {
            pendingBeforeOpen.clear()
            isOpen = false
            webSocket = null
        }
        onClosed(error)
    }
}
