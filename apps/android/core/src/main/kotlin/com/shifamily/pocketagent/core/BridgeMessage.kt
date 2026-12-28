package com.shifamily.pocketagent.core

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.jsonObject

/** Host platform advertised on `window.__pocketAgentNative.platform`. */
@Serializable
enum class BridgePlatform(val wireValue: String) {
    @SerialName("android")
    ANDROID("android"),

    @SerialName("android-tablet")
    ANDROID_TABLET("android-tablet"),
}

/**
 * Feature flags advertised on `window.__pocketAgentNative.capabilities`.
 *
 * Mirrors `NativeCapabilities` in `apps/web/src/native-bridge.ts`. In Phase 0 all
 * optional native capabilities default to `false` until subsequent tickets wire them.
 */
@Serializable
data class BridgeCapabilities(
    val localNotify: Boolean = false,
    val apns: Boolean = false,
    val multiWindow: Boolean = false,
    val audioSession: Boolean = false,
    val pencilKit: Boolean = false,
    val liveActivities: Boolean = false,
    val documentScanner: Boolean = false,
    val spotlight: Boolean = false,
    val haptics: Boolean = false,
    val nativeChrome: Boolean = false,
    val quickLook: Boolean = false,
    val commandPalette: Boolean = false,
    val nativeDrop: Boolean = false,
    val offlineNotes: Boolean = false,
    val voiceMode: Boolean = false,
    val spokenCues: Boolean = false,
    val attentionInbox: Boolean = false,
    val liveTextScanner: Boolean = false,
    val pipStatusMonitor: Boolean = false,
    val diffViewer: Boolean = false,
    val terminalControls: Boolean = false,
    val pdfAnnotator: Boolean = false,
) {
    companion object {
        /** Capabilities active in Android Phase 1 / Phase 1.5 (PA-369 / PA-370). */
        fun forAndroidPhase1(
            supportsMultiWindow: Boolean,
            supportsNativeInk: Boolean = false,
            supportsLiveActivities: Boolean = false,
        ): BridgeCapabilities = BridgeCapabilities(
            localNotify = true,
            multiWindow = supportsMultiWindow,
            audioSession = true,
            pencilKit = supportsNativeInk,
            liveActivities = supportsLiveActivities,
        )

        /** Capabilities active in Android Phase 2B (PA-372): adds Live Updates (`liveActivities = true`). */
        fun forAndroidPhase2B(
            supportsMultiWindow: Boolean,
            supportsNativeInk: Boolean = false,
            supportsLiveActivities: Boolean = true,
        ): BridgeCapabilities = forAndroidPhase1(
            supportsMultiWindow = supportsMultiWindow,
            supportsNativeInk = supportsNativeInk,
            supportsLiveActivities = supportsLiveActivities,
        )

        /** Capabilities active in Android Phase 3B (PA-374): adds tactile native haptics (`haptics = true`). */
        fun forAndroidPhase3B(
            supportsMultiWindow: Boolean,
            supportsNativeInk: Boolean = false,
            supportsLiveActivities: Boolean = true,
            supportsHaptics: Boolean = true,
        ): BridgeCapabilities = forAndroidPhase2B(
            supportsMultiWindow = supportsMultiWindow,
            supportsNativeInk = supportsNativeInk,
            supportsLiveActivities = supportsLiveActivities,
        ).copy(haptics = supportsHaptics)

        /** Capabilities active in Android Phase 3C (PA-375): adds Material 3 adaptive chrome (`nativeChrome = true`). */
        fun forAndroidPhase3C(
            supportsMultiWindow: Boolean,
            supportsNativeInk: Boolean = false,
            supportsLiveActivities: Boolean = true,
            supportsHaptics: Boolean = true,
            supportsNativeChrome: Boolean = true,
        ): BridgeCapabilities = forAndroidPhase3B(
            supportsMultiWindow = supportsMultiWindow,
            supportsNativeInk = supportsNativeInk,
            supportsLiveActivities = supportsLiveActivities,
            supportsHaptics = supportsHaptics,
        ).copy(nativeChrome = supportsNativeChrome)

        /**
         * Capabilities active in Android Phase 3D (PA-376): adds ML Kit document scanner
         * (`documentScanner = true`) and opt-in local-only Android AppSearch (`spotlight = true`).
         */
        fun forAndroidPhase3D(
            supportsMultiWindow: Boolean,
            supportsNativeInk: Boolean = false,
            supportsLiveActivities: Boolean = true,
            supportsHaptics: Boolean = true,
            supportsNativeChrome: Boolean = true,
            supportsDocumentScanner: Boolean = true,
            supportsSpotlight: Boolean = true,
        ): BridgeCapabilities = forAndroidPhase3C(
            supportsMultiWindow = supportsMultiWindow,
            supportsNativeInk = supportsNativeInk,
            supportsLiveActivities = supportsLiveActivities,
            supportsHaptics = supportsHaptics,
            supportsNativeChrome = supportsNativeChrome,
        ).copy(
            documentScanner = supportsDocumentScanner,
            spotlight = supportsSpotlight,
        )

        /**
         * Capabilities active in Android Phase 4B (PA-378): adds in-app PDF/Image Viewer +
         * Jetpack Ink Markup (`quickLook = true`).
         */
        fun forAndroidPhase4B(
            supportsMultiWindow: Boolean,
            supportsNativeInk: Boolean = false,
            supportsLiveActivities: Boolean = true,
            supportsHaptics: Boolean = true,
            supportsNativeChrome: Boolean = true,
            supportsDocumentScanner: Boolean = true,
            supportsSpotlight: Boolean = true,
            supportsQuickLook: Boolean = true,
        ): BridgeCapabilities = forAndroidPhase3D(
            supportsMultiWindow = supportsMultiWindow,
            supportsNativeInk = supportsNativeInk,
            supportsLiveActivities = supportsLiveActivities,
            supportsHaptics = supportsHaptics,
            supportsNativeChrome = supportsNativeChrome,
            supportsDocumentScanner = supportsDocumentScanner,
            supportsSpotlight = supportsSpotlight,
        ).copy(
            quickLook = supportsQuickLook,
        )

        /**
         * Capabilities active in Android Phase 4C (PA-379): adds Compose `Ctrl+K` Command Palette
         * (`commandPalette = true`), split-screen drag-and-drop (`nativeDrop = true`), and opt-in
         * encrypted Offline Notes & Knowledge Studio reader (`offlineNotes = true`).
         */
        fun forAndroidPhase4C(
            supportsMultiWindow: Boolean,
            supportsNativeInk: Boolean = false,
            supportsLiveActivities: Boolean = true,
            supportsHaptics: Boolean = true,
            supportsNativeChrome: Boolean = true,
            supportsDocumentScanner: Boolean = true,
            supportsSpotlight: Boolean = true,
            supportsQuickLook: Boolean = true,
            supportsCommandPalette: Boolean = true,
            supportsNativeDrop: Boolean = true,
            supportsOfflineNotes: Boolean = true,
        ): BridgeCapabilities = forAndroidPhase4B(
            supportsMultiWindow = supportsMultiWindow,
            supportsNativeInk = supportsNativeInk,
            supportsLiveActivities = supportsLiveActivities,
            supportsHaptics = supportsHaptics,
            supportsNativeChrome = supportsNativeChrome,
            supportsDocumentScanner = supportsDocumentScanner,
            supportsSpotlight = supportsSpotlight,
            supportsQuickLook = supportsQuickLook,
        ).copy(
            commandPalette = supportsCommandPalette,
            nativeDrop = supportsNativeDrop,
            offlineNotes = supportsOfflineNotes,
        )

        /**
         * Capabilities active in Android Phase 5A (PA-383): adds full-screen native Voice Mode
         * (`voiceMode = true`) and opt-in headphone spoken status cues (`spokenCues = true`).
         */
        fun forAndroidPhase5A(
            supportsMultiWindow: Boolean,
            supportsNativeInk: Boolean = false,
            supportsLiveActivities: Boolean = true,
            supportsHaptics: Boolean = true,
            supportsNativeChrome: Boolean = true,
            supportsDocumentScanner: Boolean = true,
            supportsSpotlight: Boolean = true,
            supportsQuickLook: Boolean = true,
            supportsCommandPalette: Boolean = true,
            supportsNativeDrop: Boolean = true,
            supportsOfflineNotes: Boolean = true,
            supportsVoiceMode: Boolean = true,
            supportsSpokenCues: Boolean = true,
        ): BridgeCapabilities = forAndroidPhase4C(
            supportsMultiWindow = supportsMultiWindow,
            supportsNativeInk = supportsNativeInk,
            supportsLiveActivities = supportsLiveActivities,
            supportsHaptics = supportsHaptics,
            supportsNativeChrome = supportsNativeChrome,
            supportsDocumentScanner = supportsDocumentScanner,
            supportsSpotlight = supportsSpotlight,
            supportsQuickLook = supportsQuickLook,
            supportsCommandPalette = supportsCommandPalette,
            supportsNativeDrop = supportsNativeDrop,
            supportsOfflineNotes = supportsOfflineNotes,
        ).copy(
            voiceMode = supportsVoiceMode,
            spokenCues = supportsSpokenCues,
        )

        /**
         * Capabilities active in Android Phase 5B (PA-384): adds native 120 Hz Attention &
         * Triage Inbox (`attentionInbox = true`).
         */
        fun forAndroidPhase5B(
            supportsMultiWindow: Boolean,
            supportsNativeInk: Boolean = false,
            supportsLiveActivities: Boolean = true,
            supportsHaptics: Boolean = true,
            supportsNativeChrome: Boolean = true,
            supportsDocumentScanner: Boolean = true,
            supportsSpotlight: Boolean = true,
            supportsQuickLook: Boolean = true,
            supportsCommandPalette: Boolean = true,
            supportsNativeDrop: Boolean = true,
            supportsOfflineNotes: Boolean = true,
            supportsVoiceMode: Boolean = true,
            supportsSpokenCues: Boolean = true,
            supportsAttentionInbox: Boolean = true,
        ): BridgeCapabilities = forAndroidPhase5A(
            supportsMultiWindow = supportsMultiWindow,
            supportsNativeInk = supportsNativeInk,
            supportsLiveActivities = supportsLiveActivities,
            supportsHaptics = supportsHaptics,
            supportsNativeChrome = supportsNativeChrome,
            supportsDocumentScanner = supportsDocumentScanner,
            supportsSpotlight = supportsSpotlight,
            supportsQuickLook = supportsQuickLook,
            supportsCommandPalette = supportsCommandPalette,
            supportsNativeDrop = supportsNativeDrop,
            supportsOfflineNotes = supportsOfflineNotes,
            supportsVoiceMode = supportsVoiceMode,
            supportsSpokenCues = supportsSpokenCues,
        ).copy(
            attentionInbox = supportsAttentionInbox,
        )

        /**
         * Capabilities active in Android Phase 5C (PA-385): adds ML Kit Live Text camera OCR
         * (`liveTextScanner`) and first-class Android Picture-in-Picture mini-monitor
         * (`pipStatusMonitor`).
         */
        fun forAndroidPhase5C(
            supportsMultiWindow: Boolean,
            supportsNativeInk: Boolean = false,
            supportsLiveActivities: Boolean = true,
            supportsHaptics: Boolean = true,
            supportsNativeChrome: Boolean = true,
            supportsDocumentScanner: Boolean = true,
            supportsSpotlight: Boolean = true,
            supportsQuickLook: Boolean = true,
            supportsCommandPalette: Boolean = true,
            supportsNativeDrop: Boolean = true,
            supportsOfflineNotes: Boolean = true,
            supportsVoiceMode: Boolean = true,
            supportsSpokenCues: Boolean = true,
            supportsAttentionInbox: Boolean = true,
            supportsLiveTextScanner: Boolean = true,
            supportsPiPStatusMonitor: Boolean = true,
        ): BridgeCapabilities = forAndroidPhase5B(
            supportsMultiWindow = supportsMultiWindow,
            supportsNativeInk = supportsNativeInk,
            supportsLiveActivities = supportsLiveActivities,
            supportsHaptics = supportsHaptics,
            supportsNativeChrome = supportsNativeChrome,
            supportsDocumentScanner = supportsDocumentScanner,
            supportsSpotlight = supportsSpotlight,
            supportsQuickLook = supportsQuickLook,
            supportsCommandPalette = supportsCommandPalette,
            supportsNativeDrop = supportsNativeDrop,
            supportsOfflineNotes = supportsOfflineNotes,
            supportsVoiceMode = supportsVoiceMode,
            supportsSpokenCues = supportsSpokenCues,
            supportsAttentionInbox = supportsAttentionInbox,
        ).copy(
            liveTextScanner = supportsLiveTextScanner,
            pipStatusMonitor = supportsPiPStatusMonitor,
        )

        /**
         * Capabilities active in Android Batch 6B (PA-388): adds native Compose Git Diff &
         * artifact reviewer (`diffViewer = true`) and PTY touch trackpad / custom macro strip
         * (`terminalControls = true`).
         */
        fun forAndroidPhase6B(
            supportsMultiWindow: Boolean,
            supportsNativeInk: Boolean = false,
            supportsLiveActivities: Boolean = true,
            supportsHaptics: Boolean = true,
            supportsNativeChrome: Boolean = true,
            supportsDocumentScanner: Boolean = true,
            supportsSpotlight: Boolean = true,
            supportsQuickLook: Boolean = true,
            supportsCommandPalette: Boolean = true,
            supportsNativeDrop: Boolean = true,
            supportsOfflineNotes: Boolean = true,
            supportsVoiceMode: Boolean = true,
            supportsSpokenCues: Boolean = true,
            supportsAttentionInbox: Boolean = true,
            supportsLiveTextScanner: Boolean = true,
            supportsPiPStatusMonitor: Boolean = true,
            supportsDiffViewer: Boolean = true,
            supportsTerminalControls: Boolean = true,
            supportsPdfAnnotator: Boolean = supportsNativeInk,
        ): BridgeCapabilities = forAndroidPhase5C(
            supportsMultiWindow = supportsMultiWindow,
            supportsNativeInk = supportsNativeInk,
            supportsLiveActivities = supportsLiveActivities,
            supportsHaptics = supportsHaptics,
            supportsNativeChrome = supportsNativeChrome,
            supportsDocumentScanner = supportsDocumentScanner,
            supportsSpotlight = supportsSpotlight,
            supportsQuickLook = supportsQuickLook,
            supportsCommandPalette = supportsCommandPalette,
            supportsNativeDrop = supportsNativeDrop,
            supportsOfflineNotes = supportsOfflineNotes,
            supportsVoiceMode = supportsVoiceMode,
            supportsSpokenCues = supportsSpokenCues,
            supportsAttentionInbox = supportsAttentionInbox,
            supportsLiveTextScanner = supportsLiveTextScanner,
            supportsPiPStatusMonitor = supportsPiPStatusMonitor,
        ).copy(
            diffViewer = supportsDiffViewer,
            terminalControls = supportsTerminalControls,
            pdfAnnotator = supportsPdfAnnotator,
        )
    }
}

/** Configuration injected into `BridgeScript.js` at document start on the active server origin. */
@Serializable
data class BridgeBootstrapConfig(
    val platform: BridgePlatform,
    val appVersion: String,
    val allowedOrigin: String,
    val serverId: String? = null,
    val posture: String? = null,
    val capabilities: BridgeCapabilities = BridgeCapabilities(),
) {
    fun toJson(): String = bridgeJson.encodeToString(this)

    companion object {
        private val bridgeJson = Json { encodeDefaults = true }
    }
}

enum class NativeHapticStyle(val wireValue: String) {
    LIGHT("light"),
    MEDIUM("medium"),
    HEAVY("heavy"),
    SELECTION("selection"),
    SUCCESS("success"),
    WARNING("warning"),
    ERROR("error");

    companion object {
        fun fromWire(value: String): NativeHapticStyle? = entries.firstOrNull { it.wireValue == value }
    }
}

enum class NativeNotificationKind(val wireValue: String) {
    APPROVAL("approval"),
    TURN_COMPLETE("turn-complete"),
    IDLE("idle"),
    INFO("info");

    companion object {
        fun fromWire(value: String): NativeNotificationKind? = entries.firstOrNull { it.wireValue == value }
    }
}

data class NativeNotificationPayload(
    val title: String,
    val body: String,
    val url: String,
    val tag: String? = null,
    val kind: NativeNotificationKind = NativeNotificationKind.INFO,
)

/** Exhaustive wire message identifiers matching [BridgeMessage]. */
enum class BridgeMessageKind(val wireType: String) {
    SET_AUDIO_ACTIVE("setAudioActive"),
    NOTIFY("notify"),
    OPEN_WINDOW("openWindow"),
    SET_TERMINAL_FOCUSED("setTerminalFocused"),
    OPEN_SERVER_SWITCHER("openServerSwitcher"),
    SET_AUTHENTICATED("setAuthenticated"),
    OPEN_NATIVE_INK_SHEET("openNativeInkSheet"),
    SYNC_LIVE_ACTIVITY("syncLiveActivity"),
    END_LIVE_ACTIVITY("endLiveActivity"),
    HAPTIC("haptic"),
    SET_SWIPE_BACK_ENABLED("setSwipeBackEnabled"),
    SET_THEME_SURFACE("setThemeSurface"),
    SET_WINDOW_TITLE("setWindowTitle"),
    SET_KEEP_AWAKE("setKeepAwake"),
    SHOW_TOAST("showToast"),
    SYNC_NAV_STATE("syncNavState"),
    SHOW_APPROVAL_BANNER("showApprovalBanner"),
    DISMISS_APPROVAL_BANNER("dismissApprovalBanner"),
    SYNC_VOICE_STATE("syncVoiceState"),
    OPEN_DOCUMENT_SCANNER("openDocumentScanner"),
    SYNC_SPOTLIGHT_ITEMS("syncSpotlightItems"),
    OPEN_QUICK_LOOK("openQuickLook"),
    SYNC_COMMAND_PALETTE_INDEX("syncCommandPaletteIndex"),
    SYNC_OFFLINE_NOTE("syncOfflineNote"),
    OPEN_VOICE_MODE("openVoiceMode"),
    ANNOUNCE_STATUS_CUE("announceStatusCue"),
    OPEN_ATTENTION_INBOX("openAttentionInbox"),
    OPEN_LIVE_TEXT_SCANNER("openLiveTextScanner"),
    SET_PIP_MONITOR("setPiPMonitor"),
    SYNC_PIP_STATUS("syncPiPStatus"),
    OPEN_DIFF_VIEWER("openDiffViewer"),
    SET_TERMINAL_TRACKPAD_MODE("setTerminalTrackpadMode"),
    OPEN_PDF_ANNOTATOR("openPdfAnnotator"),
}

/** Decoded, validated message sent from `BridgeScript.js` to Kotlin over `WebMessageListener`. */
sealed class BridgeMessage {
    abstract val kind: BridgeMessageKind

    data class SetAudioActive(val active: Boolean) : BridgeMessage() {
        override val kind: BridgeMessageKind = BridgeMessageKind.SET_AUDIO_ACTIVE
    }

    data class Notify(val payload: NativeNotificationPayload) : BridgeMessage() {
        override val kind: BridgeMessageKind = BridgeMessageKind.NOTIFY
    }

    data class OpenWindow(val hashOrUrl: String) : BridgeMessage() {
        override val kind: BridgeMessageKind = BridgeMessageKind.OPEN_WINDOW
    }

    data class SetTerminalFocused(val focused: Boolean) : BridgeMessage() {
        override val kind: BridgeMessageKind = BridgeMessageKind.SET_TERMINAL_FOCUSED
    }

    data object OpenServerSwitcher : BridgeMessage() {
        override val kind: BridgeMessageKind = BridgeMessageKind.OPEN_SERVER_SWITCHER
    }

    data class SetAuthenticated(val authenticated: Boolean) : BridgeMessage() {
        override val kind: BridgeMessageKind = BridgeMessageKind.SET_AUTHENTICATED
    }

    data class OpenNativeInkSheet(val request: NativeInkRequest) : BridgeMessage() {
        override val kind: BridgeMessageKind = BridgeMessageKind.OPEN_NATIVE_INK_SHEET
    }

    data class SyncLiveActivity(val request: LiveActivitySyncRequest) : BridgeMessage() {
        override val kind: BridgeMessageKind = BridgeMessageKind.SYNC_LIVE_ACTIVITY
    }

    data class EndLiveActivity(val request: LiveActivityEndRequest) : BridgeMessage() {
        override val kind: BridgeMessageKind = BridgeMessageKind.END_LIVE_ACTIVITY
    }

    data class Haptic(val style: NativeHapticStyle) : BridgeMessage() {
        override val kind: BridgeMessageKind = BridgeMessageKind.HAPTIC
    }

    data class SetSwipeBackEnabled(val enabled: Boolean) : BridgeMessage() {
        override val kind: BridgeMessageKind = BridgeMessageKind.SET_SWIPE_BACK_ENABLED
    }

    data class SetThemeSurface(val payload: ThemeSurfacePayload) : BridgeMessage() {
        override val kind: BridgeMessageKind = BridgeMessageKind.SET_THEME_SURFACE
    }

    data class SetWindowTitle(val payload: WindowTitlePayload) : BridgeMessage() {
        override val kind: BridgeMessageKind = BridgeMessageKind.SET_WINDOW_TITLE
    }

    data class SetKeepAwake(val active: Boolean) : BridgeMessage() {
        override val kind: BridgeMessageKind = BridgeMessageKind.SET_KEEP_AWAKE
    }

    data class ShowToast(val payload: NativeToastPayload) : BridgeMessage() {
        override val kind: BridgeMessageKind = BridgeMessageKind.SHOW_TOAST
    }

    data class SyncNavState(val payload: NavStateSyncPayload) : BridgeMessage() {
        override val kind: BridgeMessageKind = BridgeMessageKind.SYNC_NAV_STATE
    }

    data class ShowApprovalBanner(val payload: ApprovalBannerPayload) : BridgeMessage() {
        override val kind: BridgeMessageKind = BridgeMessageKind.SHOW_APPROVAL_BANNER
    }

    data class DismissApprovalBanner(val payload: DismissApprovalBannerPayload) : BridgeMessage() {
        override val kind: BridgeMessageKind = BridgeMessageKind.DISMISS_APPROVAL_BANNER
    }

    data class SyncVoiceState(val payload: VoiceStateSyncPayload) : BridgeMessage() {
        override val kind: BridgeMessageKind = BridgeMessageKind.SYNC_VOICE_STATE
    }

    data class OpenDocumentScanner(val request: DocumentScanRequest) : BridgeMessage() {
        override val kind: BridgeMessageKind = BridgeMessageKind.OPEN_DOCUMENT_SCANNER
    }

    data class SyncSpotlightItems(val request: AppSearchSyncRequest) : BridgeMessage() {
        override val kind: BridgeMessageKind = BridgeMessageKind.SYNC_SPOTLIGHT_ITEMS
    }

    data class OpenQuickLook(val request: QuickLookRequest) : BridgeMessage() {
        override val kind: BridgeMessageKind = BridgeMessageKind.OPEN_QUICK_LOOK
    }

    data class SyncCommandPaletteIndex(val request: CommandPaletteSyncRequest) : BridgeMessage() {
        override val kind: BridgeMessageKind = BridgeMessageKind.SYNC_COMMAND_PALETTE_INDEX
    }

    data class SyncOfflineNote(val request: OfflineNoteSyncRequest) : BridgeMessage() {
        override val kind: BridgeMessageKind = BridgeMessageKind.SYNC_OFFLINE_NOTE
    }

    data class OpenVoiceMode(val request: VoiceModeOpenRequest) : BridgeMessage() {
        override val kind: BridgeMessageKind = BridgeMessageKind.OPEN_VOICE_MODE
    }

    data class AnnounceStatusCue(val request: SpokenCueRequest) : BridgeMessage() {
        override val kind: BridgeMessageKind = BridgeMessageKind.ANNOUNCE_STATUS_CUE
    }

    data class OpenAttentionInbox(val request: AttentionInboxOpenRequest) : BridgeMessage() {
        override val kind: BridgeMessageKind = BridgeMessageKind.OPEN_ATTENTION_INBOX
    }

    data class OpenLiveTextScanner(val request: LiveTextScanRequest) : BridgeMessage() {
        override val kind: BridgeMessageKind = BridgeMessageKind.OPEN_LIVE_TEXT_SCANNER
    }

    data class SetPiPMonitor(val active: Boolean) : BridgeMessage() {
        override val kind: BridgeMessageKind = BridgeMessageKind.SET_PIP_MONITOR
    }

    data class SyncPiPStatus(val payload: PiPStatusSyncPayload) : BridgeMessage() {
        override val kind: BridgeMessageKind = BridgeMessageKind.SYNC_PIP_STATUS
    }

    data class OpenDiffViewer(val request: DiffViewerOpenRequest) : BridgeMessage() {
        override val kind: BridgeMessageKind = BridgeMessageKind.OPEN_DIFF_VIEWER
    }

    data class SetTerminalTrackpadMode(val request: TerminalTrackpadModeRequest) : BridgeMessage() {
        override val kind: BridgeMessageKind = BridgeMessageKind.SET_TERMINAL_TRACKPAD_MODE
    }

    data class OpenPdfAnnotator(val request: PdfAnnotatorOpenRequest) : BridgeMessage() {
        override val kind: BridgeMessageKind = BridgeMessageKind.OPEN_PDF_ANNOTATOR
    }
}

sealed class BridgeMessageError(message: String) : IllegalArgumentException(message) {
    data object MissingOriginGuard : BridgeMessageError("Missing OriginGuard")
    data object SubframeRejected : BridgeMessageError("Bridge messages from subframes are rejected")
    data object UnauthorizedOrigin : BridgeMessageError("Bridge message origin does not match allowed origin")
    data object PayloadTooLarge : BridgeMessageError("Bridge message exceeds maximum payload size")
    data object InvalidJson : BridgeMessageError("Bridge message is not a valid JSON object")
    data class UnknownMessageType(val type: String) : BridgeMessageError("Unknown bridge message type: $type")
    data class InvalidField(val field: String) : BridgeMessageError("Invalid bridge field: $field")
    data class DisallowedField(val field: String) : BridgeMessageError("Disallowed bridge field: $field")
    data class UnsafeUrl(val url: String) : BridgeMessageError("Unsafe URL in bridge message")
}

/** Frame provenance extracted from `WebViewCompat.WebMessageListener.onPostMessage`. */
data class BridgeFrameContext(
    val sourceOrigin: String?,
    val isMainFrame: Boolean,
    val frameUrl: String? = null,
)

sealed class BridgeDecodeResult {
    data class Success(val message: BridgeMessage) : BridgeDecodeResult()
    data class Failure(val error: BridgeMessageError) : BridgeDecodeResult()
}

/**
 * Validates frame origin provenance, payload size, strict field allowlists, and types
 * for incoming WebView bridge messages.
 */
object BridgeMessageDecoder {
    const val MAX_PAYLOAD_BYTES: Int = 64 * 1024
    private const val MAX_NOTIFY_TEXT_LENGTH = 240
    private const val MAX_URL_LENGTH = 512

    private val jsonParser = Json { ignoreUnknownKeys = false }

    fun decode(
        rawMessage: String?,
        frameContext: BridgeFrameContext,
        originGuard: OriginGuard?,
    ): BridgeDecodeResult {
        if (originGuard == null) {
            return BridgeDecodeResult.Failure(BridgeMessageError.MissingOriginGuard)
        }
        if (!frameContext.isMainFrame) {
            return BridgeDecodeResult.Failure(BridgeMessageError.SubframeRejected)
        }
        if (!originGuard.isAllowedOriginString(frameContext.sourceOrigin, isMainFrame = true, frameUrl = frameContext.frameUrl)) {
            return BridgeDecodeResult.Failure(BridgeMessageError.UnauthorizedOrigin)
        }
        if (rawMessage == null) {
            return BridgeDecodeResult.Failure(BridgeMessageError.InvalidJson)
        }
        if (rawMessage.toByteArray(Charsets.UTF_8).size > MAX_PAYLOAD_BYTES) {
            return BridgeDecodeResult.Failure(BridgeMessageError.PayloadTooLarge)
        }

        val obj: JsonObject = try {
            jsonParser.parseToJsonElement(rawMessage).jsonObject
        } catch (_: Exception) {
            return BridgeDecodeResult.Failure(BridgeMessageError.InvalidJson)
        }

        val type = obj.stringField("type")
            ?: return BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("type"))

        return when (type) {
            BridgeMessageKind.SET_AUDIO_ACTIVE.wireType -> {
                rejectExtraKeys(obj, setOf("type", "active"))?.let { return BridgeDecodeResult.Failure(it) }
                val active = obj.boolField("active")
                    ?: return BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("active"))
                BridgeDecodeResult.Success(BridgeMessage.SetAudioActive(active))
            }

            BridgeMessageKind.SET_TERMINAL_FOCUSED.wireType -> {
                rejectExtraKeys(obj, setOf("type", "focused"))?.let { return BridgeDecodeResult.Failure(it) }
                val focused = obj.boolField("focused")
                    ?: return BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("focused"))
                BridgeDecodeResult.Success(BridgeMessage.SetTerminalFocused(focused))
            }

            BridgeMessageKind.OPEN_SERVER_SWITCHER.wireType -> {
                rejectExtraKeys(obj, setOf("type"))?.let { return BridgeDecodeResult.Failure(it) }
                BridgeDecodeResult.Success(BridgeMessage.OpenServerSwitcher)
            }

            BridgeMessageKind.SET_AUTHENTICATED.wireType -> {
                rejectExtraKeys(obj, setOf("type", "authenticated"))?.let { return BridgeDecodeResult.Failure(it) }
                val authenticated = obj.boolField("authenticated")
                    ?: return BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("authenticated"))
                BridgeDecodeResult.Success(BridgeMessage.SetAuthenticated(authenticated))
            }

            BridgeMessageKind.OPEN_NATIVE_INK_SHEET.wireType -> {
                rejectExtraKeys(
                    obj,
                    setOf(
                        "type",
                        "requestId",
                        "title",
                        "includeVectorStrokes",
                        "scale",
                        "background",
                        "canvasWidthPt",
                        "canvasHeightPt",
                        "drawingPolicy",
                    ),
                )?.let { return BridgeDecodeResult.Failure(it) }
                val requestId = obj.stringField("requestId")
                    ?.takeIf { NativeInkRequestValidator.isValidRequestId(it) }
                    ?: return BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("requestId"))
                val title = try {
                    if ("title" in obj) {
                        val rawTitle = obj.stringField("title")
                            ?: return BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("title"))
                        NativeInkRequestValidator.normalizeTitle(rawTitle)
                    } else {
                        null
                    }
                } catch (err: BridgeMessageError) {
                    return BridgeDecodeResult.Failure(err)
                }
                val includeVectorStrokes = if ("includeVectorStrokes" in obj) {
                    obj.boolField("includeVectorStrokes")
                        ?: return BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("includeVectorStrokes"))
                } else {
                    true
                }
                val scale = try {
                    if ("scale" in obj) {
                        val rawScale = obj.doubleField("scale")
                            ?: return BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("scale"))
                        NativeInkRequestValidator.normalizeScale(rawScale)
                    } else {
                        null
                    }
                } catch (err: BridgeMessageError) {
                    return BridgeDecodeResult.Failure(err)
                }
                val background = if ("background" in obj) {
                    val rawBg = obj.stringField("background")
                        ?: return BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("background"))
                    NativeInkBackground.fromWire(rawBg)
                        ?: return BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("background"))
                } else {
                    NativeInkBackground.WHITE
                }
                val canvasWidthPt = try {
                    if ("canvasWidthPt" in obj) {
                        val rawW = obj.doubleField("canvasWidthPt")
                            ?: return BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("canvasWidthPt"))
                        NativeInkRequestValidator.normalizeDimension(rawW, "canvasWidthPt")
                    } else {
                        null
                    }
                } catch (err: BridgeMessageError) {
                    return BridgeDecodeResult.Failure(err)
                }
                val canvasHeightPt = try {
                    if ("canvasHeightPt" in obj) {
                        val rawH = obj.doubleField("canvasHeightPt")
                            ?: return BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("canvasHeightPt"))
                        NativeInkRequestValidator.normalizeDimension(rawH, "canvasHeightPt")
                    } else {
                        null
                    }
                } catch (err: BridgeMessageError) {
                    return BridgeDecodeResult.Failure(err)
                }
                val drawingPolicy = if ("drawingPolicy" in obj) {
                    val rawPolicy = obj.stringField("drawingPolicy")
                        ?: return BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("drawingPolicy"))
                    NativeInkDrawingPolicy.fromWire(rawPolicy)
                        ?: return BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("drawingPolicy"))
                } else {
                    NativeInkDrawingPolicy.ANY_INPUT
                }
                BridgeDecodeResult.Success(
                    BridgeMessage.OpenNativeInkSheet(
                        NativeInkRequest(
                            requestId = requestId,
                            title = title,
                            includeVectorStrokes = includeVectorStrokes,
                            scale = scale,
                            background = background,
                            canvasWidthPt = canvasWidthPt,
                            canvasHeightPt = canvasHeightPt,
                            drawingPolicy = drawingPolicy,
                        ),
                    ),
                )
            }

            BridgeMessageKind.SYNC_LIVE_ACTIVITY.wireType -> {
                rejectExtraKeys(
                    obj,
                    setOf(
                        "type",
                        "activityKind",
                        "targetId",
                        "hostId",
                        "displayTitle",
                        "deepLinkHash",
                        "phase",
                        "pendingApprovals",
                        "progressPct",
                        "startedAtEpochSec",
                    ),
                )?.let { return BridgeDecodeResult.Failure(it) }

                val activityKind = LiveActivityKind.fromWire(obj.stringField("activityKind"))
                    ?: return BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("activityKind"))
                val targetId = NativePushRoutingPayload.sanitizeOpaqueId(obj.stringField("targetId"))
                    ?: return BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("targetId"))
                val hostId = if ("hostId" in obj) {
                    val rawHost = obj.stringField("hostId")
                        ?: return BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("hostId"))
                    NativePushRoutingPayload.sanitizeOpaqueId(rawHost)
                        ?: return BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("hostId"))
                } else {
                    null
                }
                val rawDisplayTitle = obj.stringField("displayTitle")
                    ?: return BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("displayTitle"))
                val rawDeepLink = obj.stringField("deepLinkHash")
                    ?: return BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("deepLinkHash"))
                val deepLinkHash = DeepLinkRouter.normalizeHashRoute(rawDeepLink)
                    ?: return BridgeDecodeResult.Failure(BridgeMessageError.UnsafeUrl(rawDeepLink))
                val phase = LiveActivityPhase.fromWire(obj.stringField("phase"))
                    ?: return BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("phase"))
                val pendingApprovals = if ("pendingApprovals" in obj) {
                    val rawPending = obj.intField("pendingApprovals")
                        ?: return BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("pendingApprovals"))
                    rawPending.coerceIn(0, 999)
                } else {
                    0
                }
                val progressPct = if ("progressPct" in obj && obj["progressPct"] !is kotlinx.serialization.json.JsonNull) {
                    val rawPct = obj.intField("progressPct")
                        ?: return BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("progressPct"))
                    rawPct.coerceIn(0, 100)
                } else {
                    null
                }
                val startedAtEpochSec = if ("startedAtEpochSec" in obj && obj["startedAtEpochSec"] !is kotlinx.serialization.json.JsonNull) {
                    val rawStarted = obj.longField("startedAtEpochSec")
                        ?: return BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("startedAtEpochSec"))
                    rawStarted.takeIf { it >= 0L }
                        ?: return BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("startedAtEpochSec"))
                } else {
                    null
                }
                val fixedLabel = LiveUpdateLabel.resolve(
                    activityKind = activityKind,
                    rawDisplayTitle = rawDisplayTitle,
                    deepLinkHash = deepLinkHash,
                )
                BridgeDecodeResult.Success(
                    BridgeMessage.SyncLiveActivity(
                        LiveActivitySyncRequest(
                            activityKind = activityKind,
                            targetId = targetId,
                            hostId = hostId,
                            label = fixedLabel,
                            deepLinkHash = deepLinkHash,
                            phase = phase,
                            pendingApprovals = pendingApprovals,
                            progressPct = progressPct,
                            startedAtEpochSec = startedAtEpochSec,
                        ),
                    ),
                )
            }

            BridgeMessageKind.END_LIVE_ACTIVITY.wireType -> {
                rejectExtraKeys(
                    obj,
                    setOf("type", "activityKind", "targetId", "hostId", "phase", "immediate"),
                )?.let { return BridgeDecodeResult.Failure(it) }

                val activityKind = LiveActivityKind.fromWire(obj.stringField("activityKind"))
                    ?: return BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("activityKind"))
                val targetId = NativePushRoutingPayload.sanitizeOpaqueId(obj.stringField("targetId"))
                    ?: return BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("targetId"))
                val hostId = if ("hostId" in obj) {
                    val rawHost = obj.stringField("hostId")
                        ?: return BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("hostId"))
                    NativePushRoutingPayload.sanitizeOpaqueId(rawHost)
                        ?: return BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("hostId"))
                } else {
                    null
                }
                val phase = if ("phase" in obj) {
                    val rawPhase = obj.stringField("phase")
                        ?: return BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("phase"))
                    LiveActivityPhase.fromWire(rawPhase)
                        ?: return BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("phase"))
                } else {
                    null
                }
                val immediate = if ("immediate" in obj) {
                    obj.boolField("immediate")
                        ?: return BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("immediate"))
                } else {
                    false
                }
                BridgeDecodeResult.Success(
                    BridgeMessage.EndLiveActivity(
                        LiveActivityEndRequest(
                            activityKind = activityKind,
                            targetId = targetId,
                            hostId = hostId,
                            phase = phase,
                            immediate = immediate,
                        ),
                    ),
                )
            }

            BridgeMessageKind.SET_SWIPE_BACK_ENABLED.wireType -> {
                rejectExtraKeys(obj, setOf("type", "enabled"))?.let { return BridgeDecodeResult.Failure(it) }
                val enabled = obj.boolField("enabled")
                    ?: return BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("enabled"))
                BridgeDecodeResult.Success(BridgeMessage.SetSwipeBackEnabled(enabled))
            }

            BridgeMessageKind.SET_KEEP_AWAKE.wireType -> {
                rejectExtraKeys(obj, setOf("type", "active"))?.let { return BridgeDecodeResult.Failure(it) }
                val active = obj.boolField("active")
                    ?: return BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("active"))
                BridgeDecodeResult.Success(BridgeMessage.SetKeepAwake(active))
            }

            BridgeMessageKind.HAPTIC.wireType -> {
                rejectExtraKeys(obj, setOf("type", "style"))?.let { return BridgeDecodeResult.Failure(it) }
                val styleRaw = obj.stringField("style")
                    ?: return BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("style"))
                val style = NativeHapticStyle.fromWire(styleRaw)
                    ?: return BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("style"))
                BridgeDecodeResult.Success(BridgeMessage.Haptic(style))
            }

            BridgeMessageKind.SET_THEME_SURFACE.wireType -> {
                rejectExtraKeys(obj, ThemeSurfaceValidator.ALLOWED_TOP_LEVEL_KEYS)?.let {
                    return BridgeDecodeResult.Failure(it)
                }
                val surfaceRaw = obj.stringField("surface")
                    ?: return BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("surface"))
                val hexRaw = obj.stringField("backgroundHex")
                    ?: return BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("backgroundHex"))
                val validated = try {
                    ThemeSurfaceValidator.validate(surfaceRaw = surfaceRaw, backgroundHexRaw = hexRaw)
                } catch (err: BridgeMessageError) {
                    return BridgeDecodeResult.Failure(err)
                }
                BridgeDecodeResult.Success(BridgeMessage.SetThemeSurface(validated))
            }

            BridgeMessageKind.SET_WINDOW_TITLE.wireType -> {
                try {
                    BridgeDecodeResult.Success(
                        BridgeMessage.SetWindowTitle(WindowTitleValidator.decode(obj)),
                    )
                } catch (err: BridgeMessageError) {
                    BridgeDecodeResult.Failure(err)
                }
            }

            BridgeMessageKind.SHOW_TOAST.wireType -> {
                try {
                    BridgeDecodeResult.Success(
                        BridgeMessage.ShowToast(NativeToastValidator.decode(obj)),
                    )
                } catch (err: BridgeMessageError) {
                    BridgeDecodeResult.Failure(err)
                }
            }

            BridgeMessageKind.OPEN_WINDOW.wireType -> {
                rejectExtraKeys(obj, setOf("type", "hashOrUrl"))?.let { return BridgeDecodeResult.Failure(it) }
                val raw = obj.stringField("hashOrUrl")
                    ?: return BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("hashOrUrl"))
                val safeTarget = validateRelativeOrSameOriginTarget(raw, originGuard)
                    ?: return BridgeDecodeResult.Failure(BridgeMessageError.UnsafeUrl(raw))
                BridgeDecodeResult.Success(BridgeMessage.OpenWindow(safeTarget))
            }

            BridgeMessageKind.NOTIFY.wireType -> {
                rejectExtraKeys(obj, setOf("type", "title", "body", "url", "tag", "kind"))?.let {
                    return BridgeDecodeResult.Failure(it)
                }
                val title = sanitizeSingleLine(obj.stringField("title").orEmpty(), MAX_NOTIFY_TEXT_LENGTH)
                    ?: return BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("title"))
                val body = sanitizeSingleLine(obj.stringField("body").orEmpty(), MAX_NOTIFY_TEXT_LENGTH).orEmpty()
                val rawUrl = obj.stringField("url").orEmpty()
                val safeUrl = if (rawUrl.isEmpty()) {
                    "#/"
                } else {
                    validateRelativeOrSameOriginTarget(rawUrl, originGuard)
                        ?: return BridgeDecodeResult.Failure(BridgeMessageError.UnsafeUrl(rawUrl))
                }
                val tag = obj.optionalStringField("tag")?.let { sanitizeSingleLine(it, 128) }
                val kindRaw = obj.optionalStringField("kind")
                val kind = if (kindRaw == null) {
                    NativeNotificationKind.INFO
                } else {
                    NativeNotificationKind.fromWire(kindRaw)
                        ?: return BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("kind"))
                }
                BridgeDecodeResult.Success(
                    BridgeMessage.Notify(NativeNotificationPayload(title, body, safeUrl, tag, kind)),
                )
            }

            BridgeMessageKind.SYNC_NAV_STATE.wireType -> {
                try {
                    BridgeDecodeResult.Success(
                        BridgeMessage.SyncNavState(NativeChromeValidator.decodeSyncNavState(obj)),
                    )
                } catch (err: BridgeMessageError) {
                    BridgeDecodeResult.Failure(err)
                }
            }

            BridgeMessageKind.SHOW_APPROVAL_BANNER.wireType -> {
                try {
                    BridgeDecodeResult.Success(
                        BridgeMessage.ShowApprovalBanner(
                            NativeChromeValidator.decodeShowApprovalBanner(obj, originGuard),
                        ),
                    )
                } catch (err: BridgeMessageError) {
                    BridgeDecodeResult.Failure(err)
                }
            }

            BridgeMessageKind.DISMISS_APPROVAL_BANNER.wireType -> {
                try {
                    BridgeDecodeResult.Success(
                        BridgeMessage.DismissApprovalBanner(
                            NativeChromeValidator.decodeDismissApprovalBanner(obj),
                        ),
                    )
                } catch (err: BridgeMessageError) {
                    BridgeDecodeResult.Failure(err)
                }
            }

            BridgeMessageKind.SYNC_VOICE_STATE.wireType -> {
                try {
                    BridgeDecodeResult.Success(
                        BridgeMessage.SyncVoiceState(NativeChromeValidator.decodeSyncVoiceState(obj)),
                    )
                } catch (err: BridgeMessageError) {
                    BridgeDecodeResult.Failure(err)
                }
            }

            BridgeMessageKind.OPEN_DOCUMENT_SCANNER.wireType -> {
                try {
                    BridgeDecodeResult.Success(
                        BridgeMessage.OpenDocumentScanner(DocumentScannerPolicy.decodeRequest(obj)),
                    )
                } catch (err: BridgeMessageError) {
                    BridgeDecodeResult.Failure(err)
                }
            }

            BridgeMessageKind.SYNC_SPOTLIGHT_ITEMS.wireType -> {
                try {
                    BridgeDecodeResult.Success(
                        BridgeMessage.SyncSpotlightItems(AppSearchRequestValidator.decodeRequest(obj)),
                    )
                } catch (err: BridgeMessageError) {
                    BridgeDecodeResult.Failure(err)
                }
            }

            BridgeMessageKind.OPEN_QUICK_LOOK.wireType -> {
                try {
                    BridgeDecodeResult.Success(
                        BridgeMessage.OpenQuickLook(QuickLookRequestValidator.decode(obj, originGuard)),
                    )
                } catch (err: BridgeMessageError) {
                    BridgeDecodeResult.Failure(err)
                }
            }

            BridgeMessageKind.SYNC_COMMAND_PALETTE_INDEX.wireType -> {
                try {
                    BridgeDecodeResult.Success(
                        BridgeMessage.SyncCommandPaletteIndex(CommandPaletteRequestValidator.decodeRequest(obj)),
                    )
                } catch (err: BridgeMessageError) {
                    BridgeDecodeResult.Failure(err)
                }
            }

            BridgeMessageKind.SYNC_OFFLINE_NOTE.wireType -> {
                try {
                    BridgeDecodeResult.Success(
                        BridgeMessage.SyncOfflineNote(OfflineNoteRequestValidator.decode(obj)),
                    )
                } catch (err: BridgeMessageError) {
                    BridgeDecodeResult.Failure(err)
                }
            }

            BridgeMessageKind.OPEN_VOICE_MODE.wireType -> {
                try {
                    BridgeDecodeResult.Success(
                        BridgeMessage.OpenVoiceMode(VoiceModeValidator.decodeOpenVoiceMode(obj)),
                    )
                } catch (err: BridgeMessageError) {
                    BridgeDecodeResult.Failure(err)
                }
            }

            BridgeMessageKind.ANNOUNCE_STATUS_CUE.wireType -> {
                try {
                    BridgeDecodeResult.Success(
                        BridgeMessage.AnnounceStatusCue(SpokenCueRequestValidator.decode(obj)),
                    )
                } catch (err: BridgeMessageError) {
                    BridgeDecodeResult.Failure(err)
                }
            }

            BridgeMessageKind.OPEN_ATTENTION_INBOX.wireType -> {
                try {
                    BridgeDecodeResult.Success(
                        BridgeMessage.OpenAttentionInbox(AttentionInboxRequestValidator.decodeOpenRequest(obj)),
                    )
                } catch (err: BridgeMessageError) {
                    BridgeDecodeResult.Failure(err)
                }
            }

            BridgeMessageKind.OPEN_LIVE_TEXT_SCANNER.wireType -> {
                try {
                    BridgeDecodeResult.Success(
                        BridgeMessage.OpenLiveTextScanner(LiveTextScannerPolicy.decodeRequest(obj)),
                    )
                } catch (err: BridgeMessageError) {
                    BridgeDecodeResult.Failure(err)
                }
            }

            BridgeMessageKind.SET_PIP_MONITOR.wireType -> {
                try {
                    BridgeDecodeResult.Success(
                        BridgeMessage.SetPiPMonitor(PiPStatusValidator.decodeToggle(obj)),
                    )
                } catch (err: BridgeMessageError) {
                    BridgeDecodeResult.Failure(err)
                }
            }

            BridgeMessageKind.SYNC_PIP_STATUS.wireType -> {
                try {
                    BridgeDecodeResult.Success(
                        BridgeMessage.SyncPiPStatus(PiPStatusValidator.decodeSync(obj)),
                    )
                } catch (err: BridgeMessageError) {
                    BridgeDecodeResult.Failure(err)
                }
            }

            BridgeMessageKind.OPEN_DIFF_VIEWER.wireType -> {
                try {
                    BridgeDecodeResult.Success(
                        BridgeMessage.OpenDiffViewer(DiffViewerRequestValidator.decodeOpenRequest(obj)),
                    )
                } catch (err: BridgeMessageError) {
                    BridgeDecodeResult.Failure(err)
                }
            }

            BridgeMessageKind.SET_TERMINAL_TRACKPAD_MODE.wireType -> {
                try {
                    BridgeDecodeResult.Success(
                        BridgeMessage.SetTerminalTrackpadMode(TerminalTrackpadModeValidator.decode(obj)),
                    )
                } catch (err: BridgeMessageError) {
                    BridgeDecodeResult.Failure(err)
                }
            }

            BridgeMessageKind.OPEN_PDF_ANNOTATOR.wireType -> {
                try {
                    BridgeDecodeResult.Success(
                        BridgeMessage.OpenPdfAnnotator(PdfAnnotatorRequestValidator.decode(obj)),
                    )
                } catch (err: BridgeMessageError) {
                    BridgeDecodeResult.Failure(err)
                }
            }

            else -> BridgeDecodeResult.Failure(BridgeMessageError.UnknownMessageType(type))
        }
    }

    private fun rejectExtraKeys(obj: JsonObject, allowed: Set<String>): BridgeMessageError.DisallowedField? {
        for (key in obj.keys) {
            if (key !in allowed) return BridgeMessageError.DisallowedField(key)
        }
        return null
    }

    private fun JsonObject.stringField(key: String): String? {
        val el = this[key] as? JsonPrimitive ?: return null
        if (!el.isString) return null
        return el.contentOrNull
    }

    private fun JsonObject.optionalStringField(key: String): String? {
        if (key !in this) return null
        return stringField(key)
    }

    private fun JsonObject.boolField(key: String): Boolean? {
        val el = this[key] as? JsonPrimitive ?: return null
        if (el.isString) return null
        return el.booleanOrNull
    }

    private fun JsonObject.doubleField(key: String): Double? {
        val el = this[key] as? JsonPrimitive ?: return null
        if (el.isString) return null
        return el.doubleOrNull
    }

    private fun JsonObject.intField(key: String): Int? {
        val el = this[key] as? JsonPrimitive ?: return null
        if (el.isString) return null
        val d = el.doubleOrNull ?: return null
        if (!d.isFinite() || d != d.toInt().toDouble()) return null
        return d.toInt()
    }

    private fun JsonObject.longField(key: String): Long? {
        val el = this[key] as? JsonPrimitive ?: return null
        if (el.isString) return null
        val d = el.doubleOrNull ?: return null
        if (!d.isFinite() || d != d.toLong().toDouble()) return null
        return d.toLong()
    }

    private fun sanitizeSingleLine(raw: String, maxCodePoints: Int): String? {
        val collapsed = raw.replace(Regex("[\\r\\n\\t\\u0000-\\u001f\\u007f-\\u009f]+"), " ").trim()
        if (collapsed.isEmpty()) return null
        val sb = StringBuilder()
        var count = 0
        var i = 0
        while (i < collapsed.length && count < maxCodePoints) {
            val cp = collapsed.codePointAt(i)
            val charCount = Character.charCount(cp)
            if (Character.isValidCodePoint(cp) && (cp !in 0xD800..0xDFFF)) {
                sb.appendCodePoint(cp)
                count += 1
            }
            i += charCount
        }
        return sb.toString().trim().ifEmpty { null }
    }

    private fun validateRelativeOrSameOriginTarget(raw: String, originGuard: OriginGuard): String? {
        val trimmed = raw.trim()
        if (trimmed.isEmpty() || trimmed.length > MAX_URL_LENGTH) return null
        if (trimmed.any { it.code < 0x20 || it.code == 0x7f || it == '\\' }) return null
        if (trimmed.startsWith("#/") || trimmed.startsWith("/#/")) {
            return DeepLinkRouter.normalizeHashRoute(trimmed)
        }
        if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
            val pathPart = trimmed.substringBefore('?').substringBefore('#')
            if (pathPart.split('/').any { it == ".." }) return null
            return trimmed
        }
        if (originGuard.isSameOriginNavigation(trimmed)) return trimmed
        return null
    }
}
