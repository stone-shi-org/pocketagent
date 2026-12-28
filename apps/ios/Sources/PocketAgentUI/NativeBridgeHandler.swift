#if canImport(UIKit)
import Foundation
import PocketAgentCore
import UIKit
import WebKit

/// Origin-scoped JS<->Swift bridge attached to a `WKUserContentController`.
///
/// Validates every incoming `WKScriptMessage` against `frameInfo.isMainFrame == true`
/// and `OriginGuard` (both `securityOrigin` and `frameInfo.request.url`), and re-checks
/// `webView.url` before dispatching Native->Web events so off-origin SSO pages can
/// neither invoke native APIs nor receive hardware keyboard / navigation events.
@MainActor
public final class NativeBridgeHandler: NSObject, WKScriptMessageHandler {
    public static let nativeKeyEventName = "pocketagent:native-key"
    public static let navigateEventName = "pocketagent:navigate"
    public static let nativeInkResultEventName = "pocketagent:native-ink-result"
    public static let nativePdfInkResultEventName = "pocketagent:native-pdf-ink-result"
    public static let nativeScanResultEventName = "pocketagent:native-scan-result"
    public static let nativeLiveTextResultEventName = "pocketagent:native-live-text-result"
    public static let nativeSpotlightResyncEventName = "pocketagent:native-spotlight-resync"
    public static let nativeChromeActionEventName = "pocketagent:native-chrome-action"
    public static let networkChangeEventName = "pocketagent:network-change"
    public static let terminalZoomEventName = "pocketagent:terminal-zoom"
    public static let nativeQuickLookResultEventName = "pocketagent:native-quicklook-result"
    public static let nativeCommandPaletteResyncEventName = "pocketagent:native-command-palette-resync"
    public static let nativeDropEventName = "pocketagent:native-drop"
    public static let nativeOfflineNotesResyncEventName = "pocketagent:native-offline-notes-resync"
    public static let attentionInboxActionEventName = "pocketagent:attention-inbox-action"
    public static let nativeDiffAskAgentEventName = "pocketagent:native-diff-ask-agent"

    private let originGuardProvider: () -> OriginGuard?
    private let isLockedProvider: () -> Bool
    private let onMessage: (BridgeMessage) -> Void
    private let onDeferredMessage: ((BridgeMessage) -> Void)?

    public init(
        originGuardProvider: @escaping () -> OriginGuard?,
        isLockedProvider: @escaping () -> Bool = { false },
        onMessage: @escaping (BridgeMessage) -> Void,
        onDeferredMessage: ((BridgeMessage) -> Void)? = nil
    ) {
        self.originGuardProvider = originGuardProvider
        self.isLockedProvider = isLockedProvider
        self.onMessage = onMessage
        self.onDeferredMessage = onDeferredMessage
        super.init()
    }

    public func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage
    ) {
        guard message.name == BridgeMessageDecoder.handlerName else { return }

        let frame = BridgeFrameContext(
            securityOriginScheme: message.frameInfo.securityOrigin.protocol,
            securityOriginHost: message.frameInfo.securityOrigin.host,
            securityOriginPort: message.frameInfo.securityOrigin.port,
            isMainFrame: message.frameInfo.isMainFrame,
            frameURL: message.frameInfo.request.url
        )

        let guardObj = originGuardProvider()
        guard let data = serializeBody(message.body) else { return }

        do {
            let decoded = try BridgeMessageDecoder.decodeAndAuthorize(
                data,
                frame: frame,
                originGuard: guardObj
            )
            switch AppLockPolicy.evaluate(bridgeMessage: decoded, isLocked: isLockedProvider()) {
            case .allow:
                onMessage(decoded)
            case .deferUntilUnlocked:
                onDeferredMessage?(decoded)
            case .deny:
                return
            }
        } catch {
            // Silently drop unauthorized, subframe, or malformed bridge messages
            // without logging untrusted payloads.
        }
    }

    /// Loads `BridgeScript.js` and wraps it with a closure-scoped `BridgeBootstrapConfig`.
    public static func makeUserScript(allowedOrigin: Origin, serverId: String? = nil) -> WKUserScript? {
        guard let source = loadBridgeScriptSource() else { return nil }
        let isPad = UIDevice.current.userInterfaceIdiom == .pad
        let config = BridgeBootstrapConfig(
            platform: isPad ? .ipados : .ios,
            appVersion: AppMetadata.shortVersion,
            allowedOrigin: allowedOrigin.serialized,
            serverId: serverId,
            capabilities: BridgeCapabilities(
                localNotify: true,
                apns: NativePushConfig.isApnsBuildEnabled,
                multiWindow: isPad,
                audioSession: true,
                pencilKit: NativeInkSheetPresenter.isSupportedOnCurrentDevice,
                pdfInk: NativePdfInkPresenter.isSupportedOnCurrentDevice,
                liveActivities: LiveActivityManager.isSupportedOnCurrentBuild,
                documentScanner: DocumentScannerPresenter.isSupportedOnCurrentDevice,
                spotlight: SpotlightIndexManager.isSupportedOnCurrentDevice,
                haptics: true,
                nativeChrome: true,
                quickLook: QuickLookPresenter.isSupportedOnCurrentDevice,
                commandPalette: true,
                nativeDrop: true,
                offlineNotes: true,
                voiceMode: true,
                spokenCues: true,
                attentionInbox: true,
                liveTextScanner: LiveTextScannerPresenter.isSupportedOnCurrentDevice,
                pipStatusMonitor: PiPStatusMonitor.isSupportedOnCurrentDevice,
                diffViewer: true,
                terminalControls: true
            )
        )
        guard let wrapped = BridgeJSON.wrapBridgeScript(source: source, config: config) else {
            return nil
        }
        return WKUserScript(
            source: wrapped,
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true,
            in: .page
        )
    }

    public static func dispatchNativeKey(
        _ payload: NativeKeyEventPayload,
        to webView: WKWebView,
        originGuard: OriginGuard?
    ) {
        dispatchEvent(name: nativeKeyEventName, payload: payload, to: webView, originGuard: originGuard)
    }

    public static func dispatchNavigate(
        _ payload: NativeNavigateEventPayload,
        to webView: WKWebView,
        originGuard: OriginGuard?
    ) {
        dispatchEvent(name: navigateEventName, payload: payload, to: webView, originGuard: originGuard)
    }

    public static func dispatchNativeInkResult(
        _ payload: NativeInkResultPayload,
        to webView: WKWebView,
        originGuard: OriginGuard?
    ) {
        dispatchEvent(name: nativeInkResultEventName, payload: payload, to: webView, originGuard: originGuard)
    }

    /// Hands off multi-page normalized PDF strokes + optional cropped region PNG via
    /// `callAsyncJavaScript` (same-origin verified in Swift and JS; zero inline literal bloat).
    public static func dispatchNativePdfInkResult(
        _ payload: NativePdfInkResultPayload,
        to webView: WKWebView,
        originGuard: OriginGuard?
    ) {
        guard let originGuard,
              originGuard.isAllowed(url: webView.url, isMainFrame: true) else {
            return
        }
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        guard let data = try? encoder.encode(payload),
              let payloadJSON = String(data: data, encoding: .utf8) else {
            return
        }
        let arguments: [String: Any] = [
            "eventName": nativePdfInkResultEventName,
            "allowedOrigin": originGuard.allowedOrigin.serialized,
            "payloadJSON": payloadJSON,
        ]
        webView.callAsyncJavaScript(
            BridgeJSON.safeAsyncDispatchScriptBody,
            arguments: arguments,
            in: nil,
            in: .page,
            completionHandler: nil
        )
    }

    public static func dispatchNativeScanResult(
        _ payload: DocumentScanResultPayload,
        to webView: WKWebView,
        originGuard: OriginGuard?
    ) {
        dispatchEvent(name: nativeScanResultEventName, payload: payload, to: webView, originGuard: originGuard)
    }

    public static func dispatchNativeLiveTextResult(
        _ payload: LiveTextScanResultPayload,
        to webView: WKWebView,
        originGuard: OriginGuard?
    ) {
        dispatchEvent(name: nativeLiveTextResultEventName, payload: payload, to: webView, originGuard: originGuard)
    }

    public static func dispatchSpotlightResync(
        _ payload: SpotlightResyncEventPayload,
        to webView: WKWebView,
        originGuard: OriginGuard?
    ) {
        dispatchEvent(name: nativeSpotlightResyncEventName, payload: payload, to: webView, originGuard: originGuard)
    }

    public static func dispatchNativeChromeAction(
        _ payload: NativeChromeActionPayload,
        to webView: WKWebView,
        originGuard: OriginGuard?
    ) {
        dispatchEvent(name: nativeChromeActionEventName, payload: payload, to: webView, originGuard: originGuard)
    }

    public static func dispatchNetworkChange(
        _ payload: NetworkChangeEventPayload,
        to webView: WKWebView,
        originGuard: OriginGuard?
    ) {
        dispatchEvent(name: networkChangeEventName, payload: payload, to: webView, originGuard: originGuard)
    }

    public static func dispatchTerminalZoom(
        _ payload: TerminalZoomEventPayload,
        to webView: WKWebView,
        originGuard: OriginGuard?
    ) {
        dispatchEvent(name: terminalZoomEventName, payload: payload, to: webView, originGuard: originGuard)
    }

    public static func dispatchNativeQuickLookResult(
        _ payload: QuickLookResultPayload,
        to webView: WKWebView,
        originGuard: OriginGuard?
    ) {
        dispatchEvent(name: nativeQuickLookResultEventName, payload: payload, to: webView, originGuard: originGuard)
    }

    public static func dispatchCommandPaletteResync(
        _ payload: CommandPaletteResyncEventPayload,
        to webView: WKWebView,
        originGuard: OriginGuard?
    ) {
        dispatchEvent(name: nativeCommandPaletteResyncEventName, payload: payload, to: webView, originGuard: originGuard)
    }

    public static func dispatchOfflineNotesResync(
        _ payload: OfflineNotesResyncEventPayload,
        to webView: WKWebView,
        originGuard: OriginGuard?
    ) {
        dispatchEvent(name: nativeOfflineNotesResyncEventName, payload: payload, to: webView, originGuard: originGuard)
    }

    public static func dispatchAttentionInboxAction(
        _ payload: AttentionInboxWebEventPayload,
        to webView: WKWebView,
        originGuard: OriginGuard?
    ) {
        dispatchEvent(name: attentionInboxActionEventName, payload: payload, to: webView, originGuard: originGuard)
    }

    public static func dispatchDiffAskAgent(
        _ payload: DiffViewerAskAgentPayload,
        to webView: WKWebView,
        originGuard: OriginGuard?
    ) {
        dispatchEvent(name: nativeDiffAskAgentEventName, payload: payload, to: webView, originGuard: originGuard)
    }

    /// Hands off validated in-memory drag-and-drop payloads to `window` via
    /// `callAsyncJavaScript` arguments (zero untrusted string interpolation into JS
    /// source and avoids lexical parsing of multi-megabyte inline literals).
    public static func dispatchNativeDrop(
        _ payload: NativeDropEventPayload,
        to webView: WKWebView,
        originGuard: OriginGuard?
    ) {
        guard let originGuard,
              originGuard.isAllowed(url: webView.url, isMainFrame: true) else {
            return
        }
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        guard let data = try? encoder.encode(payload),
              let payloadJSON = String(data: data, encoding: .utf8) else {
            return
        }
        let arguments: [String: Any] = [
            "eventName": nativeDropEventName,
            "allowedOrigin": originGuard.allowedOrigin.serialized,
            "payloadJSON": payloadJSON,
        ]
        webView.callAsyncJavaScript(
            BridgeJSON.safeAsyncDispatchScriptBody,
            arguments: arguments,
            in: nil,
            in: .page,
            completionHandler: nil
        )
    }

    public static func syncNativeDockVisibilityAttribute(
        visible: Bool,
        to webView: WKWebView,
        originGuard: OriginGuard?
    ) {
        guard let originGuard,
              originGuard.isAllowed(url: webView.url, isMainFrame: true),
              let script = BridgeJSON.makeDockVisibilityScript(
                  visible: visible,
                  allowedOrigin: originGuard.allowedOrigin
              ) else {
            return
        }
        webView.evaluateJavaScript(script, completionHandler: nil)
    }

    public static func syncTerminalMacroBarVisibilityAttribute(
        visible: Bool,
        to webView: WKWebView,
        originGuard: OriginGuard?
    ) {
        guard let originGuard,
              originGuard.isAllowed(url: webView.url, isMainFrame: true),
              let script = BridgeJSON.makeTerminalMacroBarVisibilityScript(
                  visible: visible,
                  allowedOrigin: originGuard.allowedOrigin
              ) else {
            return
        }
        webView.evaluateJavaScript(script, completionHandler: nil)
    }

    private static func dispatchEvent<T: Encodable>(
        name: String,
        payload: T,
        to webView: WKWebView,
        originGuard: OriginGuard?
    ) {
        guard let originGuard,
              originGuard.isAllowed(url: webView.url, isMainFrame: true),
              let script = BridgeJSON.makeDispatchEventScript(
                  name: name,
                  payload: payload,
                  allowedOrigin: originGuard.allowedOrigin
              ) else {
            return
        }
        webView.evaluateJavaScript(script, completionHandler: nil)
    }

    private static func loadBridgeScriptSource() -> String? {
        #if SWIFT_PACKAGE
        if let url = Bundle.module.url(forResource: "BridgeScript", withExtension: "js"),
           let text = try? String(contentsOf: url, encoding: .utf8) {
            return text
        }
        #endif
        if let url = Bundle.main.url(forResource: "BridgeScript", withExtension: "js"),
           let text = try? String(contentsOf: url, encoding: .utf8) {
            return text
        }
        return nil
    }

    private func serializeBody(_ body: Any) -> Data? {
        if let string = body as? String {
            return string.data(using: .utf8)
        }
        if JSONSerialization.isValidJSONObject(body) {
            return try? JSONSerialization.data(withJSONObject: body, options: [])
        }
        return nil
    }
}

/// Breaks the strong reference `WKUserContentController` retains on registered
/// `WKScriptMessageHandler` objects.
@MainActor
final class WeakScriptMessageHandler: NSObject, WKScriptMessageHandler {
    private weak var target: WKScriptMessageHandler?

    init(target: WKScriptMessageHandler) {
        self.target = target
        super.init()
    }

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage
    ) {
        target?.userContentController(userContentController, didReceive: message)
    }
}
#endif
