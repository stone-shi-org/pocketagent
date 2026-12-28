import Foundation

/// Host platform advertised on `window.__pocketAgentNative.platform`.
public enum BridgePlatform: String, Codable, Equatable, Hashable, Sendable {
    case ios
    case ipados
    case macos
}

/// Feature flags advertised on `window.__pocketAgentNative.capabilities`.
public struct BridgeCapabilities: Codable, Equatable, Hashable, Sendable {
    public let localNotify: Bool
    public let apns: Bool
    public let multiWindow: Bool
    public let audioSession: Bool
    public let pencilKit: Bool
    public let pdfInk: Bool
    public let liveActivities: Bool
    public let documentScanner: Bool
    public let spotlight: Bool
    public let haptics: Bool
    public let nativeChrome: Bool
    public let quickLook: Bool
    public let commandPalette: Bool
    public let nativeDrop: Bool
    public let offlineNotes: Bool
    public let voiceMode: Bool
    public let spokenCues: Bool
    public let attentionInbox: Bool
    public let liveTextScanner: Bool
    public let pipStatusMonitor: Bool
    public let diffViewer: Bool
    public let terminalControls: Bool

    public init(
        localNotify: Bool = true,
        apns: Bool = false,
        multiWindow: Bool = false,
        audioSession: Bool = true,
        pencilKit: Bool = false,
        pdfInk: Bool = false,
        liveActivities: Bool = false,
        documentScanner: Bool = false,
        spotlight: Bool = false,
        haptics: Bool = true,
        nativeChrome: Bool = true,
        quickLook: Bool = false,
        commandPalette: Bool = false,
        nativeDrop: Bool = false,
        offlineNotes: Bool = false,
        voiceMode: Bool = true,
        spokenCues: Bool = true,
        attentionInbox: Bool = true,
        liveTextScanner: Bool = false,
        pipStatusMonitor: Bool = false,
        diffViewer: Bool = false,
        terminalControls: Bool = false
    ) {
        self.localNotify = localNotify
        self.apns = apns
        self.multiWindow = multiWindow
        self.audioSession = audioSession
        self.pencilKit = pencilKit
        self.pdfInk = pdfInk
        self.liveActivities = liveActivities
        self.documentScanner = documentScanner
        self.spotlight = spotlight
        self.haptics = haptics
        self.nativeChrome = nativeChrome
        self.quickLook = quickLook
        self.commandPalette = commandPalette
        self.nativeDrop = nativeDrop
        self.offlineNotes = offlineNotes
        self.voiceMode = voiceMode
        self.spokenCues = spokenCues
        self.attentionInbox = attentionInbox
        self.liveTextScanner = liveTextScanner
        self.pipStatusMonitor = pipStatusMonitor
        self.diffViewer = diffViewer
        self.terminalControls = terminalControls
    }
}

/// Configuration passed into `BridgeScript.js` when installed on a `WKUserContentController`.
public struct BridgeBootstrapConfig: Codable, Equatable, Sendable {
    public let platform: BridgePlatform
    public let appVersion: String
    public let allowedOrigin: String
    public let serverId: String?
    public let capabilities: BridgeCapabilities

    public init(
        platform: BridgePlatform,
        appVersion: String,
        allowedOrigin: String,
        serverId: String? = nil,
        capabilities: BridgeCapabilities
    ) {
        self.platform = platform
        self.appVersion = appVersion
        self.allowedOrigin = allowedOrigin
        self.serverId = serverId
        self.capabilities = capabilities
    }
}

/// Shared identifiers for local notifications and `UNNotificationCategory` actions.
public enum NotificationIdentifiers {
    public static let approvalCategory = "APPROVAL_CATEGORY"
    /// Open-only foreground category used for approval alerts without an `approvalId`
    /// (web-originated local notifications and remote `AskUserQuestion` prompts).
    public static let approvalOpenCategory = "APPROVAL_OPEN_CATEGORY"
    public static let openAction = "OPEN_ACTION"
    public static let allowAction = "ALLOW_ACTION"
    public static let denyAction = "DENY_ACTION"
}

public enum NativeNotificationKind: String, Codable, Equatable, Hashable, Sendable {
    case approval
    case turnComplete = "turn-complete"
    case idle
    case info
}

public struct NativeNotificationPayload: Codable, Equatable, Hashable, Sendable {
    public let title: String
    public let body: String
    public let url: String
    public let tag: String?
    public let kind: NativeNotificationKind

    public init(
        title: String,
        body: String,
        url: String,
        tag: String? = nil,
        kind: NativeNotificationKind = .info
    ) {
        self.title = title
        self.body = body
        self.url = url
        self.tag = tag
        self.kind = kind
    }
}

/// Closed enum of native tactile feedback styles accepted by `haptic(style)`.
public enum NativeHapticStyle: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case light
    case medium
    case heavy
    case selection
    case success
    case warning
    case error
}

/// Exhaustive wire message identifiers matching `BridgeMessage` and `BridgeMessageDecoder`.
///
/// Kept paired with `BridgeMessage.kind` and `BridgeMessageDecoder.decode` so
/// adding a new bridge message forces updating `AppLockPolicy` and its tests.
public enum BridgeMessageKind: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case setAudioActive
    case notify
    case openWindow
    case setTerminalFocused
    case openServerSwitcher
    case setAuthenticated
    case openNativeInkSheet
    case openNativePdfInk
    case syncLiveActivity
    case endLiveActivity
    case openDocumentScanner
    case syncSpotlightItems
    case haptic
    case setSwipeBackEnabled
    case setThemeSurface
    case syncNavState
    case showApprovalBanner
    case dismissApprovalBanner
    case syncVoiceState
    case showToast
    case setWindowTitle
    case setKeepAwake
    case openQuickLook
    case syncCommandPaletteIndex
    case syncOfflineNote
    case openVoiceMode
    case announceStatusCue
    case openAttentionInbox
    case openLiveTextScanner
    case setPiPMonitor
    case syncPiPStatus
    case openDiffViewer
    case setTerminalTrackpadMode
}

/// Decoded, validated message sent from `BridgeScript.js` to Swift.
public enum BridgeMessage: Equatable, Sendable {
    case setAudioActive(Bool)
    case notify(NativeNotificationPayload)
    case openWindow(hashOrUrl: String)
    case setTerminalFocused(Bool)
    case openServerSwitcher
    case setAuthenticated(Bool)
    case openNativeInkSheet(NativeInkRequest)
    case openNativePdfInk(NativePdfInkRequest)
    case syncLiveActivity(LiveActivitySyncRequest)
    case endLiveActivity(LiveActivityEndRequest)
    case openDocumentScanner(DocumentScanRequest)
    case syncSpotlightItems(SpotlightSyncRequest)
    case haptic(NativeHapticStyle)
    case setSwipeBackEnabled(Bool)
    case setThemeSurface(ThemeSurfacePayload)
    case syncNavState(NavStateSyncPayload)
    case showApprovalBanner(ApprovalBannerPayload)
    case dismissApprovalBanner(DismissApprovalBannerPayload)
    case syncVoiceState(VoiceStateSyncPayload)
    case showToast(NativeToastPayload)
    case setWindowTitle(WindowTitlePayload)
    case setKeepAwake(Bool)
    case openQuickLook(QuickLookRequest)
    case syncCommandPaletteIndex(CommandPaletteSyncRequest)
    case syncOfflineNote(OfflineNoteSyncRequest)
    case openVoiceMode(VoiceModeOpenRequest)
    case announceStatusCue(SpokenCueRequest)
    case openAttentionInbox(AttentionInboxOpenRequest)
    case openLiveTextScanner(LiveTextScanRequest)
    case setPiPMonitor(Bool)
    case syncPiPStatus(PiPStatusSyncPayload)
    case openDiffViewer(DiffViewerOpenRequest)
    case setTerminalTrackpadMode(TerminalTrackpadModeRequest)

    public var kind: BridgeMessageKind {
        switch self {
        case .setAudioActive: return .setAudioActive
        case .notify: return .notify
        case .openWindow: return .openWindow
        case .setTerminalFocused: return .setTerminalFocused
        case .openServerSwitcher: return .openServerSwitcher
        case .setAuthenticated: return .setAuthenticated
        case .openNativeInkSheet: return .openNativeInkSheet
        case .openNativePdfInk: return .openNativePdfInk
        case .syncLiveActivity: return .syncLiveActivity
        case .endLiveActivity: return .endLiveActivity
        case .openNativePdfInk:
            guard let rawObj = try? JSONSerialization.jsonObject(with: data, options: []),
                  let rawDict = rawObj as? [String: Any] else {
                throw BridgeMessageError.invalidJSON
            }
            return .openNativePdfInk(
                try NativePdfInkRequestValidator.decode(from: rawDict, originGuard: originGuard)
            )

        case .openDocumentScanner: return .openDocumentScanner
        case .syncSpotlightItems: return .syncSpotlightItems
        case .haptic: return .haptic
        case .setSwipeBackEnabled: return .setSwipeBackEnabled
        case .setThemeSurface: return .setThemeSurface
        case .syncNavState: return .syncNavState
        case .showApprovalBanner: return .showApprovalBanner
        case .dismissApprovalBanner: return .dismissApprovalBanner
        case .syncVoiceState: return .syncVoiceState
        case .showToast: return .showToast
        case .setWindowTitle: return .setWindowTitle
        case .setKeepAwake: return .setKeepAwake
        case .openQuickLook: return .openQuickLook
        case .syncCommandPaletteIndex: return .syncCommandPaletteIndex
        case .syncOfflineNote: return .syncOfflineNote
        case .openVoiceMode: return .openVoiceMode
        case .announceStatusCue: return .announceStatusCue
        case .openAttentionInbox: return .openAttentionInbox
        case .openLiveTextScanner: return .openLiveTextScanner
        case .setPiPMonitor: return .setPiPMonitor
        case .syncPiPStatus: return .syncPiPStatus
        case .openDiffViewer: return .openDiffViewer
        case .setTerminalTrackpadMode: return .setTerminalTrackpadMode
        }
    }
}

public enum BridgeMessageError: Error, Equatable, Sendable {
    case missingOriginGuard
    case subframeRejected
    case unauthorizedOrigin
    case payloadTooLarge
    case invalidPayloadType
    case invalidJSON
    case unknownMessageType(String)
    case invalidField(String)
    case disallowedField(String)
    case unsafeURL(String)
}

/// Frame provenance extracted from `WKScriptMessage.frameInfo`.
public struct BridgeFrameContext: Equatable, Sendable {
    public let securityOriginScheme: String
    public let securityOriginHost: String
    public let securityOriginPort: Int
    public let isMainFrame: Bool
    public let frameURL: URL?

    public init(
        securityOriginScheme: String,
        securityOriginHost: String,
        securityOriginPort: Int,
        isMainFrame: Bool,
        frameURL: URL?
    ) {
        self.securityOriginScheme = securityOriginScheme
        self.securityOriginHost = securityOriginHost
        self.securityOriginPort = securityOriginPort
        self.isMainFrame = isMainFrame
        self.frameURL = frameURL
    }
}

/// Payload dispatched on `window` as `CustomEvent('pocketagent:native-key')`.
public struct NativeKeyEventPayload: Codable, Equatable, Hashable, Sendable {
    public let key: String
    public let code: String
    public let ctrlKey: Bool
    public let metaKey: Bool
    public let altKey: Bool
    public let shiftKey: Bool
    public let sequence: String?
    public let source: String?

    public init(
        key: String,
        code: String,
        ctrlKey: Bool = false,
        metaKey: Bool = false,
        altKey: Bool = false,
        shiftKey: Bool = false,
        sequence: String? = nil,
        source: String? = nil
    ) {
        self.key = key
        self.code = code
        self.ctrlKey = ctrlKey
        self.metaKey = metaKey
        self.altKey = altKey
        self.shiftKey = shiftKey
        self.sequence = sequence
        self.source = source
    }
}

/// Payload dispatched on `window` as `CustomEvent('pocketagent:navigate')`.
public struct NativeNavigateEventPayload: Codable, Equatable, Sendable {
    public let route: String
    public let action: String?
    public let notificationTag: String?

    public init(route: String, action: String? = nil, notificationTag: String? = nil) {
        self.route = route
        self.action = action
        self.notificationTag = notificationTag
    }
}

/// Serializes `Encodable` values to JSON safe for embedding inside a JS script literal.
public enum BridgeJSON {
    public static func encodeForJavaScript<T: Encodable>(_ value: T) -> String? {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        guard let data = try? encoder.encode(value),
              var json = String(data: data, encoding: .utf8) else {
            return nil
        }
        // Escape `<` so `</script>` can never break out, plus JS line separators.
        json = json
            .replacingOccurrences(of: "<", with: "\\u003c")
            .replacingOccurrences(of: ">", with: "\\u003e")
            .replacingOccurrences(of: "\u{2028}", with: "\\u2028")
            .replacingOccurrences(of: "\u{2029}", with: "\\u2029")
        return json
    }

    public static func wrapBridgeScript(source: String, config: BridgeBootstrapConfig) -> String? {
        guard let configJSON = encodeForJavaScript(config) else { return nil }
        return "(function(){const __PA_BRIDGE_CONFIG__=\(configJSON);\n\(source)\n})();"
    }

    /// Builds an evaluated JS snippet that dispatches a `CustomEvent` on `window`
    /// only when the currently loaded document's own `window.location.origin`
    /// matches `allowedOrigin` (defending against `webView.url` updating ahead of
    /// the active document during a server switch or return from sign-in).
    public static func makeDispatchEventScript<T: Encodable>(
        name: String,
        payload: T,
        allowedOrigin: Origin
    ) -> String? {
        guard let nameJSON = encodeForJavaScript(name),
              let payloadJSON = encodeForJavaScript(payload),
              let originJSON = encodeForJavaScript(allowedOrigin.serialized) else {
            return nil
        }
        return """
        (function(){
          if (typeof window === 'undefined' || window !== window.top || !window.__pocketAgentNative) return false;
          try {
            if (!window.location || window.location.origin !== \(originJSON)) return false;
          } catch (e) {
            return false;
          }
          window.dispatchEvent(new CustomEvent(\(nameJSON), { detail: \(payloadJSON), cancelable: true }));
          return true;
        })();
        """
    }

    /// Static JS function body for `WKWebView.callAsyncJavaScript` when dispatching
    /// larger payloads (e.g. `pocketagent:native-drop` with base64 attachments).
    /// Zero untrusted interpolation: `eventName`, `allowedOrigin`, and `payloadJSON`
    /// arrive as typed JS arguments and are parsed with `JSON.parse` only after
    /// verifying top-frame and exact `window.location.origin` equality.
    public static let safeAsyncDispatchScriptBody = """
    if (typeof window === 'undefined' || window !== window.top || !window.__pocketAgentNative) return false;
    try {
      if (!window.location || window.location.origin !== allowedOrigin) return false;
    } catch (e) {
      return false;
    }
    const detail = JSON.parse(payloadJSON);
    window.dispatchEvent(new CustomEvent(eventName, { detail, cancelable: true }));
    return true;
    """

    /// Builds an origin-checked JS snippet that sets or clears
    /// `document.documentElement.dataset.nativeDock` so `html.ios-native`
    /// reserves bottom safe-area clearance strictly while `NativeBottomDockView`
    /// is visible.
    public static func makeDockVisibilityScript(
        visible: Bool,
        allowedOrigin: Origin
    ) -> String? {
        guard let originJSON = encodeForJavaScript(allowedOrigin.serialized) else {
            return nil
        }
        let applyLine = visible
            ? "document.documentElement.dataset.nativeDock = 'visible';"
            : "delete document.documentElement.dataset.nativeDock;"
        return """
        (function(){
          if (typeof window === 'undefined' || typeof document === 'undefined' || !document.documentElement) return false;
          if (window !== window.top || !window.__pocketAgentNative) return false;
          try {
            if (!window.location || window.location.origin !== \(originJSON)) return false;
          } catch (e) {
            return false;
          }
          \(applyLine)
          return true;
        })();
        """
    }

    /// Builds an origin-checked JS snippet that sets or clears
    /// `document.documentElement.dataset.nativeMacroBar` so `.terminal-page--pty`
    /// reserves space above `MobileKeyBar` strictly while `TerminalMacroBarView`
    /// is visible without blocking terminal rows (PA-362).
    public static func makeTerminalMacroBarVisibilityScript(
        visible: Bool,
        allowedOrigin: Origin
    ) -> String? {
        guard let originJSON = encodeForJavaScript(allowedOrigin.serialized) else {
            return nil
        }
        let applyLine = visible
            ? "document.documentElement.dataset.nativeMacroBar = 'visible';"
            : "delete document.documentElement.dataset.nativeMacroBar;"
        return """
        (function(){
          if (typeof window === 'undefined' || typeof document === 'undefined' || !document.documentElement) return false;
          if (window !== window.top || !window.__pocketAgentNative) return false;
          try {
            if (!window.location || window.location.origin !== \(originJSON)) return false;
          } catch (e) {
            return false;
          }
          \(applyLine)
          return true;
        })();
        """
    }
}

/// Strictly decodes and origin-authorizes incoming JS->Swift bridge messages.
public enum BridgeMessageDecoder {
    public static let handlerName = "pocketAgentNative"
    public static let maxPayloadBytes = 64 * 1024
    public static let maxURLLength = 4096

    public static func authorize(frame: BridgeFrameContext, originGuard: OriginGuard?) throws {
        guard let originGuard else {
            throw BridgeMessageError.missingOriginGuard
        }
        guard frame.isMainFrame else {
            throw BridgeMessageError.subframeRejected
        }
        guard let frameURL = frame.frameURL else {
            throw BridgeMessageError.unauthorizedOrigin
        }
        guard originGuard.isAllowed(
            securityOriginScheme: frame.securityOriginScheme,
            host: frame.securityOriginHost,
            port: frame.securityOriginPort,
            isMainFrame: frame.isMainFrame,
            frameURL: frameURL
        ) else {
            throw BridgeMessageError.unauthorizedOrigin
        }
    }

    public static func decodeAndAuthorize(
        _ data: Data,
        frame: BridgeFrameContext,
        originGuard: OriginGuard?
    ) throws -> BridgeMessage {
        try authorize(frame: frame, originGuard: originGuard)
        return try decode(data, originGuard: originGuard)
    }

    public static func decodeAndAuthorize(
        jsonString: String,
        frame: BridgeFrameContext,
        originGuard: OriginGuard?
    ) throws -> BridgeMessage {
        try authorize(frame: frame, originGuard: originGuard)
        guard let data = jsonString.data(using: .utf8) else {
            throw BridgeMessageError.invalidJSON
        }
        return try decode(data, originGuard: originGuard)
    }

    public static func decode(
        jsonString: String,
        originGuard: OriginGuard? = nil
    ) throws -> BridgeMessage {
        guard let data = jsonString.data(using: .utf8) else {
            throw BridgeMessageError.invalidJSON
        }
        return try decode(data, originGuard: originGuard)
    }

    public static func decode(
        _ data: Data,
        originGuard: OriginGuard? = nil
    ) throws -> BridgeMessage {
        guard data.count <= maxPayloadBytes else {
            throw BridgeMessageError.payloadTooLarge
        }

        let decoder = JSONDecoder()
        let envelope: TypeEnvelope
        do {
            envelope = try decoder.decode(TypeEnvelope.self, from: data)
        } catch let decodingError as DecodingError {
            switch decodingError {
            case .keyNotFound(let key, _) where key.stringValue == "type":
                throw BridgeMessageError.invalidField("type")
            case .typeMismatch(_, let context) where context.codingPath.first?.stringValue == "type":
                throw BridgeMessageError.invalidField("type")
            case .valueNotFound(_, let context) where context.codingPath.first?.stringValue == "type":
                throw BridgeMessageError.invalidField("type")
            default:
                throw BridgeMessageError.invalidJSON
            }
        } catch {
            throw BridgeMessageError.invalidJSON
        }

        guard let messageKind = BridgeMessageKind(rawValue: envelope.type) else {
            throw BridgeMessageError.unknownMessageType(envelope.type)
        }

        switch messageKind {
        case .setAudioActive:
            let payload: SetAudioActiveEnvelope = try decodeTyped(SetAudioActiveEnvelope.self, from: data, fallbackField: "active")
            return .setAudioActive(payload.active)

        case .setTerminalFocused:
            let payload: SetTerminalFocusedEnvelope = try decodeTyped(SetTerminalFocusedEnvelope.self, from: data, fallbackField: "focused")
            return .setTerminalFocused(payload.focused)

        case .setAuthenticated:
            let payload: SetAuthenticatedEnvelope = try decodeTyped(SetAuthenticatedEnvelope.self, from: data, fallbackField: "authenticated")
            return .setAuthenticated(payload.authenticated)

        case .openServerSwitcher:
            return .openServerSwitcher

        case .syncLiveActivity:
            let payload: SyncLiveActivityEnvelope = try decodeTyped(
                SyncLiveActivityEnvelope.self,
                from: data,
                fallbackField: "targetId"
            )
            guard let kind = LiveActivityKind(rawValue: payload.activityKind) else {
                throw BridgeMessageError.invalidField("activityKind")
            }
            let targetID = payload.targetId.trimmingCharacters(in: .whitespacesAndNewlines)
            guard LiveActivityMapper.isValidOpaqueID(targetID) else {
                throw BridgeMessageError.invalidField("targetId")
            }
            var hostID: String?
            if let rawHost = payload.hostId?.trimmingCharacters(in: .whitespacesAndNewlines), !rawHost.isEmpty {
                guard LiveActivityMapper.isValidOpaqueID(rawHost) else {
                    throw BridgeMessageError.invalidField("hostId")
                }
                hostID = rawHost
            }
            guard let phase = LiveActivityPhase(rawValue: payload.phase) else {
                throw BridgeMessageError.invalidField("phase")
            }
            guard let deepLinkHash = DeepLinkRouter.normalizeHashRoute(payload.deepLinkHash) else {
                throw BridgeMessageError.unsafeURL(payload.deepLinkHash)
            }
            let title = LiveActivityMapper.sanitizeDisplayTitle(payload.displayTitle, fallbackKind: kind)
            return .syncLiveActivity(LiveActivitySyncRequest(
                activityKind: kind,
                targetID: targetID,
                hostID: hostID,
                displayTitle: title,
                deepLinkHash: deepLinkHash,
                phase: phase,
                pendingApprovals: payload.pendingApprovals ?? 0,
                progressPct: payload.progressPct,
                startedAtEpochSec: payload.startedAtEpochSec
            ))

        case .endLiveActivity:
            let payload: EndLiveActivityEnvelope = try decodeTyped(
                EndLiveActivityEnvelope.self,
                from: data,
                fallbackField: "targetId"
            )
            guard let kind = LiveActivityKind(rawValue: payload.activityKind) else {
                throw BridgeMessageError.invalidField("activityKind")
            }
            let targetID = payload.targetId.trimmingCharacters(in: .whitespacesAndNewlines)
            guard LiveActivityMapper.isValidOpaqueID(targetID) else {
                throw BridgeMessageError.invalidField("targetId")
            }
            var hostID: String?
            if let rawHost = payload.hostId?.trimmingCharacters(in: .whitespacesAndNewlines), !rawHost.isEmpty {
                guard LiveActivityMapper.isValidOpaqueID(rawHost) else {
                    throw BridgeMessageError.invalidField("hostId")
                }
                hostID = rawHost
            }
            var phase: LiveActivityPhase?
            if let rawPhase = payload.phase {
                guard let parsed = LiveActivityPhase(rawValue: rawPhase) else {
                    throw BridgeMessageError.invalidField("phase")
                }
                phase = parsed
            }
            return .endLiveActivity(LiveActivityEndRequest(
                activityKind: kind,
                targetID: targetID,
                hostID: hostID,
                phase: phase,
                immediate: payload.immediate ?? false
            ))

        case .openNativeInkSheet:
            let payload: OpenNativeInkSheetEnvelope = try decodeTyped(
                OpenNativeInkSheetEnvelope.self,
                from: data,
                fallbackField: "requestId"
            )
            guard NativeInkRequestValidator.isValidRequestID(payload.requestId) else {
                throw BridgeMessageError.invalidField("requestId")
            }
            let title = try NativeInkRequestValidator.normalizeTitle(payload.title)
            let scale = try NativeInkRequestValidator.normalizeScale(payload.scale)
            let canvasWidthPt = try NativeInkRequestValidator.normalizeDimension(
                payload.canvasWidthPt,
                field: "canvasWidthPt"
            )
            let canvasHeightPt = try NativeInkRequestValidator.normalizeDimension(
                payload.canvasHeightPt,
                field: "canvasHeightPt"
            )
            let background: NativeInkBackground
            if let rawBg = payload.background {
                guard let parsed = NativeInkBackground(rawValue: rawBg) else {
                    throw BridgeMessageError.invalidField("background")
                }
                background = parsed
            } else {
                background = .white
            }
            let drawingPolicy: NativeInkDrawingPolicy
            if let rawPolicy = payload.drawingPolicy {
                guard let parsed = NativeInkDrawingPolicy(rawValue: rawPolicy) else {
                    throw BridgeMessageError.invalidField("drawingPolicy")
                }
                drawingPolicy = parsed
            } else {
                drawingPolicy = .anyInput
            }
            return .openNativeInkSheet(NativeInkRequest(
                requestId: payload.requestId,
                title: title,
                includeVectorStrokes: payload.includeVectorStrokes ?? true,
                scale: scale,
                background: background,
                canvasWidthPt: canvasWidthPt,
                canvasHeightPt: canvasHeightPt,
                drawingPolicy: drawingPolicy
            ))

        case .openNativePdfInk:
            guard let rawObj = try? JSONSerialization.jsonObject(with: data, options: []),
                  let rawDict = rawObj as? [String: Any] else {
                throw BridgeMessageError.invalidJSON
            }
            return .openNativePdfInk(
                try NativePdfInkRequestValidator.decode(from: rawDict, originGuard: originGuard)
            )

        case .openDocumentScanner:
            guard let rawObj = try? JSONSerialization.jsonObject(with: data, options: []),
                  let rawDict = rawObj as? [String: Any] else {
                throw BridgeMessageError.invalidJSON
            }
            try DocumentScanRequestValidator.validateTopLevelKeys(rawDict)
            let payload: OpenDocumentScannerEnvelope = try decodeTyped(
                OpenDocumentScannerEnvelope.self,
                from: data,
                fallbackField: "requestId"
            )
            guard DocumentScanRequestValidator.isValidRequestID(payload.requestId) else {
                throw BridgeMessageError.invalidField("requestId")
            }
            let outputFormat: DocumentScanOutputFormat
            if let rawFormat = payload.outputFormat {
                guard let parsed = DocumentScanOutputFormat(rawValue: rawFormat) else {
                    throw BridgeMessageError.invalidField("outputFormat")
                }
                outputFormat = parsed
            } else {
                outputFormat = .pdf
            }
            let rawMaxPagesInt: Int?
            if let rawMax = rawDict["maxPages"], !(rawMax is NSNull) {
                guard let number = rawMax as? NSNumber,
                      CFGetTypeID(number) != CFBooleanGetTypeID() else {
                    throw BridgeMessageError.invalidField("maxPages")
                }
                let doubleValue = number.doubleValue
                guard doubleValue.isFinite,
                      doubleValue.rounded(.towardZero) == doubleValue,
                      doubleValue >= Double(Int.min),
                      doubleValue <= Double(Int.max) else {
                    throw BridgeMessageError.invalidField("maxPages")
                }
                rawMaxPagesInt = Int(doubleValue)
            } else {
                rawMaxPagesInt = nil
            }
            let maxPages = try DocumentScanRequestValidator.normalizeMaxPages(rawMaxPagesInt)
            return .openDocumentScanner(DocumentScanRequest(
                requestId: payload.requestId,
                outputFormat: outputFormat,
                maxPages: maxPages
            ))

        case .syncSpotlightItems:
            guard let rawObj = try? JSONSerialization.jsonObject(with: data, options: []),
                  let rawDict = rawObj as? [String: Any] else {
                throw BridgeMessageError.invalidJSON
            }
            let request = try SpotlightRequestValidator.decodeRequest(from: rawDict)
            return .syncSpotlightItems(request)

        case .haptic:
            try validateAllowedTopLevelKeys(data: data, allowed: ["type", "style"])
            let payload: HapticEnvelope = try decodeTyped(
                HapticEnvelope.self,
                from: data,
                fallbackField: "style"
            )
            guard let style = NativeHapticStyle(rawValue: payload.style) else {
                throw BridgeMessageError.invalidField("style")
            }
            return .haptic(style)

        case .setSwipeBackEnabled:
            try validateAllowedTopLevelKeys(data: data, allowed: ["type", "enabled"])
            let payload: SetSwipeBackEnabledEnvelope = try decodeTyped(
                SetSwipeBackEnabledEnvelope.self,
                from: data,
                fallbackField: "enabled"
            )
            return .setSwipeBackEnabled(payload.enabled)

        case .setThemeSurface:
            try validateAllowedTopLevelKeys(data: data, allowed: ThemeSurfaceValidator.allowedTopLevelKeys)
            let payload: SetThemeSurfaceEnvelope = try decodeTyped(
                SetThemeSurfaceEnvelope.self,
                from: data,
                fallbackField: "surface"
            )
            let validated = try ThemeSurfaceValidator.validate(
                surfaceRaw: payload.surface,
                backgroundHexRaw: payload.backgroundHex
            )
            return .setThemeSurface(validated)

        case .syncNavState:
            guard let rawObj = try? JSONSerialization.jsonObject(with: data, options: []),
                  let rawDict = rawObj as? [String: Any] else {
                throw BridgeMessageError.invalidJSON
            }
            return .syncNavState(try NativeChromeValidator.decodeSyncNavState(from: rawDict))

        case .showApprovalBanner:
            guard let rawObj = try? JSONSerialization.jsonObject(with: data, options: []),
                  let rawDict = rawObj as? [String: Any] else {
                throw BridgeMessageError.invalidJSON
            }
            return .showApprovalBanner(
                try NativeChromeValidator.decodeShowApprovalBanner(from: rawDict, originGuard: originGuard)
            )

        case .dismissApprovalBanner:
            guard let rawObj = try? JSONSerialization.jsonObject(with: data, options: []),
                  let rawDict = rawObj as? [String: Any] else {
                throw BridgeMessageError.invalidJSON
            }
            return .dismissApprovalBanner(try NativeChromeValidator.decodeDismissApprovalBanner(from: rawDict))

        case .syncVoiceState:
            guard let rawObj = try? JSONSerialization.jsonObject(with: data, options: []),
                  let rawDict = rawObj as? [String: Any] else {
                throw BridgeMessageError.invalidJSON
            }
            return .syncVoiceState(try NativeChromeValidator.decodeSyncVoiceState(from: rawDict))

        case .showToast:
            guard let rawObj = try? JSONSerialization.jsonObject(with: data, options: []),
                  let rawDict = rawObj as? [String: Any] else {
                throw BridgeMessageError.invalidJSON
            }
            return .showToast(try NativeToastValidator.decode(from: rawDict))

        case .setWindowTitle:
            guard let rawObj = try? JSONSerialization.jsonObject(with: data, options: []),
                  let rawDict = rawObj as? [String: Any] else {
                throw BridgeMessageError.invalidJSON
            }
            return .setWindowTitle(try WindowTitleValidator.decode(from: rawDict))

        case .setKeepAwake:
            try validateAllowedTopLevelKeys(data: data, allowed: ["type", "active"])
            let payload: SetKeepAwakeEnvelope = try decodeTyped(
                SetKeepAwakeEnvelope.self,
                from: data,
                fallbackField: "active"
            )
            return .setKeepAwake(payload.active)

        case .openQuickLook:
            guard let rawObj = try? JSONSerialization.jsonObject(with: data, options: []),
                  let rawDict = rawObj as? [String: Any] else {
                throw BridgeMessageError.invalidJSON
            }
            return .openQuickLook(
                try QuickLookRequestValidator.decode(from: rawDict, originGuard: originGuard)
            )

        case .syncCommandPaletteIndex:
            guard let rawObj = try? JSONSerialization.jsonObject(with: data, options: []),
                  let rawDict = rawObj as? [String: Any] else {
                throw BridgeMessageError.invalidJSON
            }
            return .syncCommandPaletteIndex(
                try CommandPaletteRequestValidator.decodeRequest(from: rawDict)
            )

        case .syncOfflineNote:
            guard let rawObj = try? JSONSerialization.jsonObject(with: data, options: []),
                  let rawDict = rawObj as? [String: Any] else {
                throw BridgeMessageError.invalidJSON
            }
            return .syncOfflineNote(
                try OfflineNoteRequestValidator.decode(from: rawDict)
            )

        case .openVoiceMode:
            guard let rawObj = try? JSONSerialization.jsonObject(with: data, options: []),
                  let rawDict = rawObj as? [String: Any] else {
                throw BridgeMessageError.invalidJSON
            }
            return .openVoiceMode(
                try VoiceModeValidator.decodeOpenVoiceMode(from: rawDict)
            )

        case .announceStatusCue:
            guard let rawObj = try? JSONSerialization.jsonObject(with: data, options: []),
                  let rawDict = rawObj as? [String: Any] else {
                throw BridgeMessageError.invalidJSON
            }
            return .announceStatusCue(
                try SpokenCueRequestValidator.decode(from: rawDict)
            )

        case .openAttentionInbox:
            guard let rawObj = try? JSONSerialization.jsonObject(with: data, options: []),
                  let rawDict = rawObj as? [String: Any] else {
                throw BridgeMessageError.invalidJSON
            }
            return .openAttentionInbox(
                try AttentionInboxRequestValidator.decodeOpenRequest(from: rawDict)
            )

        case .openLiveTextScanner:
            guard let rawObj = try? JSONSerialization.jsonObject(with: data, options: []),
                  let rawDict = rawObj as? [String: Any] else {
                throw BridgeMessageError.invalidJSON
            }
            return .openLiveTextScanner(
                try LiveTextRequestValidator.decode(from: rawDict)
            )

        case .setPiPMonitor:
            guard let rawObj = try? JSONSerialization.jsonObject(with: data, options: []),
                  let rawDict = rawObj as? [String: Any] else {
                throw BridgeMessageError.invalidJSON
            }
            return .setPiPMonitor(
                try PiPStatusValidator.decodeToggle(from: rawDict)
            )

        case .syncPiPStatus:
            guard let rawObj = try? JSONSerialization.jsonObject(with: data, options: []),
                  let rawDict = rawObj as? [String: Any] else {
                throw BridgeMessageError.invalidJSON
            }
            return .syncPiPStatus(
                try PiPStatusValidator.decodeSync(from: rawDict)
            )

        case .openDiffViewer:
            guard let rawObj = try? JSONSerialization.jsonObject(with: data, options: []),
                  let rawDict = rawObj as? [String: Any] else {
                throw BridgeMessageError.invalidJSON
            }
            return .openDiffViewer(
                try DiffViewerRequestValidator.decodeOpenRequest(from: rawDict)
            )

        case .setTerminalTrackpadMode:
            guard let rawObj = try? JSONSerialization.jsonObject(with: data, options: []),
                  let rawDict = rawObj as? [String: Any] else {
                throw BridgeMessageError.invalidJSON
            }
            return .setTerminalTrackpadMode(
                try TerminalTrackpadModeValidator.decode(from: rawDict)
            )

        case .openWindow:
            let payload: OpenWindowEnvelope = try decodeTyped(OpenWindowEnvelope.self, from: data, fallbackField: "hashOrUrl")
            let trimmed = payload.hashOrUrl.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty, trimmed.count <= maxURLLength else {
                throw BridgeMessageError.invalidField("hashOrUrl")
            }
            try validateSameOriginOrRelativeURL(trimmed, originGuard: originGuard)
            return .openWindow(hashOrUrl: trimmed)

        case .notify:
            let payload: NotifyEnvelope = try decodeTyped(NotifyEnvelope.self, from: data, fallbackField: "notify")
            let title = payload.title.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !title.isEmpty else {
                throw BridgeMessageError.invalidField("title")
            }
            let body = payload.body ?? ""
            let url = payload.url.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !url.isEmpty, url.count <= maxURLLength else {
                throw BridgeMessageError.invalidField("url")
            }
            try validateSameOriginOrRelativeURL(url, originGuard: originGuard)

            let kind: NativeNotificationKind
            if let rawKind = payload.kind {
                guard let parsed = NativeNotificationKind(rawValue: rawKind) else {
                    throw BridgeMessageError.invalidField("kind")
                }
                kind = parsed
            } else {
                kind = .info
            }

            let tag = payload.tag?.trimmingCharacters(in: .whitespacesAndNewlines)
            let normalizedTag = (tag?.isEmpty == true) ? nil : tag
            return .notify(NativeNotificationPayload(
                title: title,
                body: body,
                url: url,
                tag: normalizedTag,
                kind: kind
            ))
        }
    }

    /// Validates that `raw` is either a relative hash/path (`#...`, `/...` excluding `//...`)
    /// or an exact same-origin `http(s)` URL when `originGuard` is provided.
    public static func validateSameOriginOrRelativeURL(_ raw: String, originGuard: OriginGuard?) throws {
        guard !raw.isEmpty,
              raw.rangeOfCharacter(from: .controlCharacters) == nil,
              raw.rangeOfCharacter(from: .newlines) == nil else {
            throw BridgeMessageError.unsafeURL(raw)
        }

        if raw.hasPrefix("//") || raw.contains("\\") {
            throw BridgeMessageError.unsafeURL(raw)
        }

        if raw.hasPrefix("#") || raw.hasPrefix("/") {
            return
        }

        let lower = raw.lowercased()
        if lower.hasPrefix("http://") || lower.hasPrefix("https://") {
            guard let url = URL(string: raw), Origin(url: url) != nil else {
                throw BridgeMessageError.unsafeURL(raw)
            }
            if let originGuard, !originGuard.isSameOriginNavigation(url: url) {
                throw BridgeMessageError.unauthorizedOrigin
            }
            return
        }

        throw BridgeMessageError.unsafeURL(raw)
    }

    private static func validateAllowedTopLevelKeys(
        data: Data,
        allowed: Set<String>
    ) throws {
        guard let rawObj = try? JSONSerialization.jsonObject(with: data, options: []),
              let rawDict = rawObj as? [String: Any] else {
            throw BridgeMessageError.invalidJSON
        }
        for key in rawDict.keys.sorted() where !allowed.contains(key) {
            throw BridgeMessageError.disallowedField(key)
        }
    }

    private static func decodeTyped<T: Decodable>(
        _ type: T.Type,
        from data: Data,
        fallbackField: String
    ) throws -> T {
        do {
            return try JSONDecoder().decode(T.self, from: data)
        } catch let error as DecodingError {
            switch error {
            case .keyNotFound(let key, _):
                throw BridgeMessageError.invalidField(key.stringValue)
            case .typeMismatch(_, let context),
                 .valueNotFound(_, let context),
                 .dataCorrupted(let context):
                let field = context.codingPath.last?.stringValue ?? fallbackField
                throw BridgeMessageError.invalidField(field)
            @unknown default:
                throw BridgeMessageError.invalidField(fallbackField)
            }
        } catch {
            throw BridgeMessageError.invalidField(fallbackField)
        }
    }
}

private struct TypeEnvelope: Decodable {
    let type: String
}

private struct SetAudioActiveEnvelope: Decodable {
    let active: Bool
}

private struct SetTerminalFocusedEnvelope: Decodable {
    let focused: Bool
}

private struct SetAuthenticatedEnvelope: Decodable {
    let authenticated: Bool
}

private struct OpenWindowEnvelope: Decodable {
    let hashOrUrl: String
}

private struct NotifyEnvelope: Decodable {
    let title: String
    let body: String?
    let url: String
    let tag: String?
    let kind: String?
}

private struct OpenNativeInkSheetEnvelope: Decodable {
    let requestId: String
    let title: String?
    let includeVectorStrokes: Bool?
    let scale: Double?
    let background: String?
    let canvasWidthPt: Double?
    let canvasHeightPt: Double?
    let drawingPolicy: String?
}

private struct SyncLiveActivityEnvelope: Decodable {
    let activityKind: String
    let targetId: String
    let hostId: String?
    let displayTitle: String
    let deepLinkHash: String
    let phase: String
    let pendingApprovals: Int?
    let progressPct: Int?
    let startedAtEpochSec: Int?
}

private struct EndLiveActivityEnvelope: Decodable {
    let activityKind: String
    let targetId: String
    let hostId: String?
    let phase: String?
    let immediate: Bool?
}

private struct OpenDocumentScannerEnvelope: Decodable {
    let requestId: String
    let outputFormat: String?
}

private struct HapticEnvelope: Decodable {
    let style: String
}

private struct SetSwipeBackEnabledEnvelope: Decodable {
    let enabled: Bool
}

private struct SetThemeSurfaceEnvelope: Decodable {
    let surface: String
    let backgroundHex: String
}

private struct SetKeepAwakeEnvelope: Decodable {
    let active: Bool
}
