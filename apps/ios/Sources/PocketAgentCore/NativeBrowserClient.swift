import Foundation

// MARK: - Native Shared Browser Protocol Models (`packages/protocol/src/browser.ts`, PA-400)

/// Wire protocol constants matching `packages/protocol/src/browser.ts`.
public enum NativeBrowserProtocolConstants {
    public static let protocolVersion = 1
    public static let closeForbidden = 4403
    public static let closeNotFound = 4404
    public static let closeUnavailable = 4503
    public static let closeProtocol = 4001

    public static let maxClipboardBytes = 100 * 1024
    public static let maxInsertTextChars = 10_000
    public static let maxNavigateURLLength = 8_192
    public static let maxPromptTextChars = 10_000
    public static let minViewportDimension = 100
    public static let maxViewportDimension = 4_000
    public static let minDeviceScaleFactor: Double = 0.5
    public static let maxDeviceScaleFactor: Double = 4.0
    /// Matches server `BROWSER_RENDER_SCALE`: frames are never sharper than 2x.
    public static let maxRenderDeviceScaleFactor: Double = 2.0
    /// Upper bound for a single decoded JPEG screencast frame kept in RAM.
    public static let maxSingleFrameBytes = 12 * 1024 * 1024
    public static let wsMaxMessageBytes = 16 * 1024 * 1024

    public static let defaultReconnectBaseDelaySeconds: TimeInterval = 0.5
    public static let defaultReconnectMaxDelaySeconds: TimeInterval = 10.0

    public static let minZoomScale: Double = 1.0
    public static let maxZoomScale: Double = 5.0
}

/// Validates shared browser scope IDs against `BROWSER_ID_PATTERN`
/// (`^(project-[0-9a-f]{16}|pocket-[A-Za-z0-9_-]{1,64})$`).
public enum NativeBrowserIDValidator {
    public static func isValid(_ id: String) -> Bool {
        if id.hasPrefix("project-") {
            let suffix = id.dropFirst("project-".count)
            guard suffix.count == 16 else { return false }
            return suffix.allSatisfy { ch in
                (ch >= "0" && ch <= "9") || (ch >= "a" && ch <= "f")
            }
        }
        if id.hasPrefix("pocket-") {
            let suffix = id.dropFirst("pocket-".count)
            guard (1...64).contains(suffix.count) else { return false }
            return suffix.allSatisfy { ch in
                (ch >= "0" && ch <= "9")
                    || (ch >= "a" && ch <= "z")
                    || (ch >= "A" && ch <= "Z")
                    || ch == "_"
                    || ch == "-"
            }
        }
        return false
    }
}

public enum NativeBrowserScopeKind: String, Codable, Equatable, Hashable, Sendable {
    case project
    case pocket
}

public enum NativeBrowserState: String, Codable, Equatable, Hashable, Sendable {
    case stopped
    case starting
    case running
    case stopping

    public var isActive: Bool {
        self == .running || self == .starting
    }

    public var displayLabel: String {
        switch self {
        case .stopped: return "Stopped"
        case .starting: return "Starting"
        case .running: return "Running"
        case .stopping: return "Stopping"
        }
    }
}

public struct NativeBrowserTab: Identifiable, Codable, Equatable, Hashable, Sendable {
    public let id: String
    public let url: String
    public let title: String
    public let selected: Bool

    public init(id: String, url: String, title: String, selected: Bool) {
        self.id = id
        self.url = url
        self.title = title
        self.selected = selected
    }
}

/// One scope's shared Chromium browser, as returned by `GET [/h/<hostId>]/api/browsers`.
public struct NativeBrowserInfo: Identifiable, Codable, Equatable, Hashable, Sendable {
    public let id: String
    public let kind: NativeBrowserScopeKind
    public let label: String
    public let state: NativeBrowserState
    public let cdpUrl: String?
    public let tabs: [NativeBrowserTab]
    public let viewers: Int
    public let pendingHelp: Int
    public let hasProfile: Bool

    public init(
        id: String,
        kind: NativeBrowserScopeKind,
        label: String,
        state: NativeBrowserState,
        cdpUrl: String? = nil,
        tabs: [NativeBrowserTab] = [],
        viewers: Int = 0,
        pendingHelp: Int = 0,
        hasProfile: Bool = false
    ) {
        self.id = id
        self.kind = kind
        self.label = label
        self.state = state
        self.cdpUrl = cdpUrl
        self.tabs = tabs
        self.viewers = max(0, viewers)
        self.pendingHelp = max(0, pendingHelp)
        self.hasProfile = hasProfile
    }
}

public struct NativeBrowserListResponse: Codable, Equatable, Sendable {
    public let available: Bool
    public let unavailableReason: String?
    public let sandbox: Bool?
    public let browsers: [NativeBrowserInfo]

    public init(
        available: Bool,
        unavailableReason: String? = nil,
        sandbox: Bool? = nil,
        browsers: [NativeBrowserInfo] = []
    ) {
        self.available = available
        self.unavailableReason = unavailableReason
        self.sandbox = sandbox
        self.browsers = browsers
    }
}

/// A browser row carried by `GET [/h/<hostId>]/api/projects` (`BrowserTreeEntry`)
/// or synthesized from `GET /api/browsers` for Home / Mission Control / Inbox surfaces.
public struct NativeBrowserTreeEntry: Identifiable, Codable, Equatable, Hashable, Sendable {
    public let id: String
    public let kind: NativeBrowserScopeKind
    public let label: String
    public let state: NativeBrowserState
    public let pendingHelp: Int
    public let hostID: String?
    public let hostLabel: String?

    public init(
        id: String,
        kind: NativeBrowserScopeKind,
        label: String,
        state: NativeBrowserState,
        pendingHelp: Int = 0,
        hostID: String? = nil,
        hostLabel: String? = nil
    ) {
        self.id = id
        self.kind = kind
        self.label = label
        self.state = state
        self.pendingHelp = max(0, pendingHelp)
        self.hostID = hostID
        self.hostLabel = hostLabel
    }

    public var openRequest: NativeBrowserOpenRequest {
        NativeBrowserOpenRequest(
            browserID: id,
            hostID: hostID,
            hostLabel: hostLabel,
            label: label
        )
    }
}

/// A pending `request_browser_help` handoff surfaced over WS `help` frames or chat/inbox cards.
public struct NativeBrowserHelpPending: Identifiable, Codable, Equatable, Hashable, Sendable {
    public var id: String { helpId }
    public let helpId: String
    public let chatId: String
    public let chatTitle: String
    public let reason: String

    public init(
        helpId: String,
        chatId: String,
        chatTitle: String,
        reason: String
    ) {
        self.helpId = helpId
        self.chatId = chatId
        self.chatTitle = chatTitle
        self.reason = reason
    }
}

public enum NativeBrowserHelpOutcome: String, Codable, Equatable, Hashable, Sendable {
    case done
    case cancel
}

public enum NativeBrowserDialogType: String, Codable, Equatable, Hashable, Sendable {
    case alert
    case confirm
    case prompt
    case beforeunload
}

public struct NativeBrowserDialogState: Equatable, Hashable, Sendable {
    public let dialogType: NativeBrowserDialogType
    public let message: String
    public let defaultPrompt: String?

    public init(
        dialogType: NativeBrowserDialogType,
        message: String,
        defaultPrompt: String? = nil
    ) {
        self.dialogType = dialogType
        self.message = message
        self.defaultPrompt = defaultPrompt
    }
}

/// Launch descriptor used to present `NativeBrowserView` from Chat, Attention Inbox,
/// Mission Control, or Native Home.
public struct NativeBrowserOpenRequest: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let browserID: String
    public let hostID: String?
    public let hostLabel: String?
    public let label: String?
    public let initialHelpID: String?
    public let initialHelpReason: String?
    public let initialChatID: String?
    public let initialChatTitle: String?

    public init(
        browserID: String,
        hostID: String? = nil,
        hostLabel: String? = nil,
        label: String? = nil,
        initialHelpID: String? = nil,
        initialHelpReason: String? = nil,
        initialChatID: String? = nil,
        initialChatTitle: String? = nil
    ) {
        self.id = "\(hostID ?? "local"):\(browserID):\(initialHelpID ?? "browse")"
        self.browserID = browserID
        self.hostID = hostID
        self.hostLabel = hostLabel
        self.label = label
        self.initialHelpID = initialHelpID
        self.initialHelpReason = initialHelpReason
        self.initialChatID = initialChatID
        self.initialChatTitle = initialChatTitle
    }

    public var fullWebHashRoute: String {
        FastPathRouteBuilder.browserHash(browserID: browserID, hostID: hostID)
    }
}

public struct NativeBrowserScreencastMetadata: Codable, Equatable, Hashable, Sendable {
    public let offsetTop: Double
    public let pageScaleFactor: Double
    public let deviceWidth: Double
    public let deviceHeight: Double
    public let scrollOffsetX: Double
    public let scrollOffsetY: Double
    public let timestamp: Double?

    public init(
        offsetTop: Double = 0,
        pageScaleFactor: Double = 1,
        deviceWidth: Double,
        deviceHeight: Double,
        scrollOffsetX: Double = 0,
        scrollOffsetY: Double = 0,
        timestamp: Double? = nil
    ) {
        self.offsetTop = offsetTop
        self.pageScaleFactor = pageScaleFactor
        self.deviceWidth = deviceWidth
        self.deviceHeight = deviceHeight
        self.scrollOffsetX = scrollOffsetX
        self.scrollOffsetY = scrollOffsetY
        self.timestamp = timestamp
    }
}

/// Strictly memory-only single-frame container held by `NativeBrowserStore`.
/// Never serialized to disk, `UserDefaults`, cache, or logs.
public struct NativeBrowserFrame: Equatable, Sendable {
    public let sequence: UInt64
    public let jpegData: Data
    public let metadata: NativeBrowserScreencastMetadata

    public init(
        sequence: UInt64,
        jpegData: Data,
        metadata: NativeBrowserScreencastMetadata
    ) {
        self.sequence = sequence
        self.jpegData = jpegData
        self.metadata = metadata
    }
}

public enum NativeBrowserConnectionState: String, Equatable, Hashable, Sendable {
    case disconnected
    case connecting
    case connected
    case reconnecting
    case closed

    public var displayLabel: String {
        switch self {
        case .disconnected: return "Offline"
        case .connecting: return "Connecting"
        case .connected: return "Live"
        case .reconnecting: return "Reconnecting"
        case .closed: return "Closed"
        }
    }
}

public enum NativeBrowserError: Error, Equatable, LocalizedError, Sendable {
    case appLocked
    case notConfigured
    case unauthorized
    case crossOriginRedirectRefused
    case invalidBrowserID
    case forbidden(String)
    case notFound(String)
    case protocolMismatch(String)
    case unavailable(String)
    case helpPending(String)
    case invalidURL
    case serverError(statusCode: Int, message: String)
    case networkError(String)

    public var isFatalClose: Bool {
        switch self {
        case .forbidden, .notFound, .protocolMismatch, .unauthorized, .crossOriginRedirectRefused, .invalidBrowserID:
            return true
        case .appLocked, .notConfigured, .unavailable, .helpPending, .invalidURL, .serverError, .networkError:
            return false
        }
    }

    public var errorDescription: String? {
        switch self {
        case .appLocked:
            return "Unlock PocketAgent to open the shared browser."
        case .notConfigured:
            return "No PocketAgent server is configured."
        case .unauthorized:
            return "Sign in required to access the shared browser."
        case .crossOriginRedirectRefused:
            return "Refused an unexpected cross-origin redirect from the server."
        case .invalidBrowserID:
            return "Invalid shared browser identifier."
        case .forbidden(let msg):
            return msg.isEmpty ? "Access to this shared browser was refused." : msg
        case .notFound(let msg):
            return msg.isEmpty ? "This shared browser was not found." : msg
        case .protocolMismatch(let msg):
            return msg.isEmpty ? "Shared browser protocol version mismatch — use Full Web View or update the app." : msg
        case .unavailable(let msg):
            return msg.isEmpty ? "Shared Chromium is currently unavailable on this host." : msg
        case .helpPending(let msg):
            return msg.isEmpty ? "An agent is waiting for help in this browser. Answer it first." : msg
        case .invalidURL:
            return "Only http(s) addresses can be opened in the browser viewer."
        case .serverError(let code, let msg):
            return msg.isEmpty ? "Server returned HTTP \(code)." : msg
        case .networkError(let msg):
            return msg.isEmpty ? "Browser viewer connection interrupted." : msg
        }
    }
}

// MARK: - Coordinate Mapping & Omnibox Rules (Foundation-Only)

public struct NativeBrowserPoint: Equatable, Hashable, Sendable {
    public let x: Double
    public let y: Double

    public init(x: Double, y: Double) {
        self.x = x
        self.y = y
    }

    public static let zero = NativeBrowserPoint(x: 0, y: 0)
}

public struct NativeBrowserSize: Equatable, Hashable, Sendable {
    public let width: Double
    public let height: Double

    public init(width: Double, height: Double) {
        self.width = width
        self.height = height
    }

    public static let zero = NativeBrowserSize(width: 0, height: 0)
}

public struct NativeBrowserRect: Equatable, Hashable, Sendable {
    public let left: Double
    public let top: Double
    public let width: Double
    public let height: Double

    public init(left: Double, top: Double, width: Double, height: Double) {
        self.left = left
        self.top = top
        self.width = width
        self.height = height
    }
}

/// Pure viewport-to-Chromium coordinate transforms under pinch-to-zoom, pan,
/// aspect-fit letterboxing, and Chromium's `pageScaleFactor` (`PA-400`).
public enum NativeBrowserCoordinateTransform {
    /// Computes the aspect-fit frame size inside `viewportSize` for a remote page
    /// of `contentSize` at zoom `1.0`.
    public static func aspectFitSize(
        contentSize: NativeBrowserSize,
        in viewportSize: NativeBrowserSize
    ) -> NativeBrowserSize {
        guard contentSize.width > 0, contentSize.height > 0,
              viewportSize.width > 0, viewportSize.height > 0 else {
            return .zero
        }
        let scale = min(viewportSize.width / contentSize.width, viewportSize.height / contentSize.height)
        return NativeBrowserSize(
            width: contentSize.width * scale,
            height: contentSize.height * scale
        )
    }

    /// Clamps a user pan offset so the zoomed frame cannot be dragged off-screen.
    public static func clampedPanOffset(
        _ panOffset: NativeBrowserPoint,
        zoomScale: Double,
        viewportSize: NativeBrowserSize,
        fittedSize: NativeBrowserSize
    ) -> NativeBrowserPoint {
        let clampedZoom = clampZoom(zoomScale)
        let scaledW = fittedSize.width * clampedZoom
        let scaledH = fittedSize.height * clampedZoom
        let maxX = max(0, (scaledW - viewportSize.width) / 2.0)
        let maxY = max(0, (scaledH - viewportSize.height) / 2.0)
        return NativeBrowserPoint(
            x: min(maxX, max(-maxX, panOffset.x)),
            y: min(maxY, max(-maxY, panOffset.y))
        )
    }

    public static func clampZoom(_ scale: Double) -> Double {
        guard scale.isFinite else { return NativeBrowserProtocolConstants.minZoomScale }
        return min(
            NativeBrowserProtocolConstants.maxZoomScale,
            max(NativeBrowserProtocolConstants.minZoomScale, scale)
        )
    }

    /// Computes the rendered frame rectangle inside the viewport after applying
    /// center-anchored pinch zoom (`zoomScale`) and clamped pan (`panOffset`).
    public static func renderedFrameRect(
        viewportSize: NativeBrowserSize,
        contentSize: NativeBrowserSize,
        zoomScale: Double,
        panOffset: NativeBrowserPoint
    ) -> NativeBrowserRect {
        let fitted = aspectFitSize(contentSize: contentSize, in: viewportSize)
        guard fitted.width > 0, fitted.height > 0 else {
            return NativeBrowserRect(left: 0, top: 0, width: 0, height: 0)
        }
        let clampedZoom = clampZoom(zoomScale)
        let clampedPan = clampedPanOffset(
            panOffset,
            zoomScale: clampedZoom,
            viewportSize: viewportSize,
            fittedSize: fitted
        )
        let width = fitted.width * clampedZoom
        let height = fitted.height * clampedZoom
        let centerX = viewportSize.width / 2.0 + clampedPan.x
        let centerY = viewportSize.height / 2.0 + clampedPan.y
        return NativeBrowserRect(
            left: centerX - width / 2.0,
            top: centerY - height / 2.0,
            width: width,
            height: height
        )
    }

    /// Maps a touch/pointer coordinate in the SwiftUI viewport directly into
    /// Chromium's layout CSS pixel coordinate space for `Input.dispatchMouseEvent`,
    /// accounting for aspect-fit bounds, pinch-to-zoom, pan offset, and `pageScaleFactor`.
    ///
    /// Matches `framePointToPage` in `apps/web/src/agent/browser-input.ts`:
    /// `fx = clamp((touchX - rect.left) / rect.width, 0, 1)`, then
    /// `x = round((fx * deviceWidth / pageScaleFactor) * 10) / 10`.
    public static func viewportPointToChromium(
        touchPoint: NativeBrowserPoint,
        viewportSize: NativeBrowserSize,
        metadata: NativeBrowserScreencastMetadata,
        zoomScale: Double = 1.0,
        panOffset: NativeBrowserPoint = .zero,
        contentSize: NativeBrowserSize? = nil
    ) -> NativeBrowserPoint? {
        let effectiveContent = contentSize ?? NativeBrowserSize(
            width: metadata.deviceWidth,
            height: metadata.deviceHeight
        )
        let rect = renderedFrameRect(
            viewportSize: viewportSize,
            contentSize: effectiveContent,
            zoomScale: zoomScale,
            panOffset: panOffset
        )
        return framePointToChromium(touchPoint: touchPoint, frameRect: rect, metadata: metadata)
    }

    /// Maps a point in container coordinates against a known rendered frame rect
    /// into Chromium's layout CSS px space.
    public static func framePointToChromium(
        touchPoint: NativeBrowserPoint,
        frameRect: NativeBrowserRect,
        metadata: NativeBrowserScreencastMetadata
    ) -> NativeBrowserPoint? {
        guard frameRect.width > 0, frameRect.height > 0,
              metadata.deviceWidth > 0, metadata.deviceHeight > 0 else {
            return nil
        }
        let scale = metadata.pageScaleFactor > 0 && metadata.pageScaleFactor.isFinite
            ? metadata.pageScaleFactor
            : 1.0
        let fx = min(1.0, max(0.0, (touchPoint.x - frameRect.left) / frameRect.width))
        let fy = min(1.0, max(0.0, (touchPoint.y - frameRect.top) / frameRect.height))
        let x = ((fx * metadata.deviceWidth) / scale * 10.0).rounded() / 10.0
        let y = ((fy * metadata.deviceHeight) / scale * 10.0).rounded() / 10.0
        return NativeBrowserPoint(x: x, y: y)
    }

    /// Converts a finger drag delta on the rendered frame into Chromium `mouseWheel`
    /// deltas (screen px; NOT divided by `pageScaleFactor`, matching `browser-input.ts`).
    public static func wheelDeltaForDrag(
        deltaX: Double,
        deltaY: Double,
        metadata: NativeBrowserScreencastMetadata,
        renderedFrameWidth: Double,
        renderedFrameHeight: Double
    ) -> NativeBrowserPoint {
        let wx = renderedFrameWidth > 0
            ? (-deltaX * (metadata.deviceWidth / renderedFrameWidth)).rounded()
            : 0
        let wy = renderedFrameHeight > 0
            ? (-deltaY * (metadata.deviceHeight / renderedFrameHeight)).rounded()
            : 0
        return NativeBrowserPoint(x: wx, y: wy)
    }
}

/// Address bar omnibox rules matching `resolveOmnibox` / `isViewerNavigableUrl`
/// in `packages/protocol/src/browser.ts` and `apps/web/src/agent/browser-input.ts`.
public enum NativeBrowserOmnibox {
    public static let searchBaseURL = "https://www.google.com/search?q="

    public static func isViewerNavigableURL(_ raw: String) -> Bool {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              trimmed.count <= NativeBrowserProtocolConstants.maxNavigateURLLength,
              let url = URL(string: trimmed),
              let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              let host = url.host,
              !host.isEmpty else {
            return false
        }
        return true
    }

    /// Resolves typed address bar text to an `http(s)` URL or Google search URL,
    /// returning `nil` for empty text or forbidden schemes (`file:`, `javascript:`, `data:`, etc.).
    public static func resolve(_ raw: String) -> String? {
        let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return nil }

        let lower = text.lowercased()
        let forbiddenPrefixes = ["about:", "javascript:", "data:", "file:", "chrome:", "view-source:", "mailto:", "blob:"]
        if forbiddenPrefixes.contains(where: { lower.hasPrefix($0) }) {
            return nil
        }

        if let schemeRange = text.range(of: "://") {
            let scheme = text[..<schemeRange.lowerBound]
            if !scheme.isEmpty && scheme.allSatisfy({ $0.isLetter || $0.isNumber || $0 == "+" || $0 == "." || $0 == "-" }) {
                return isViewerNavigableURL(text) ? text : nil
            }
        }

        let makeSearch = { () -> String? in
            var allowed = CharacterSet.urlQueryAllowed
            allowed.remove(charactersIn: "&=+#")
            guard let encoded = text.addingPercentEncoding(withAllowedCharacters: allowed) else { return nil }
            let url = "\(searchBaseURL)\(encoded)"
            return isViewerNavigableURL(url) ? url : nil
        }

        if text.rangeOfCharacter(from: .whitespacesAndNewlines) != nil {
            return makeSearch()
        }

        let hostPortPart: String
        if let sepIdx = text.firstIndex(where: { $0 == "/" || $0 == "?" || $0 == "#" }) {
            hostPortPart = String(text[..<sepIdx])
        } else {
            hostPortPart = text
        }
        let withoutUserInfo: String
        if let atIdx = hostPortPart.lastIndex(of: "@") {
            withoutUserInfo = String(hostPortPart[hostPortPart.index(after: atIdx)...])
        } else {
            withoutUserInfo = hostPortPart
        }

        let host: String
        let hasPort: Bool
        if withoutUserInfo.hasPrefix("[") {
            host = withoutUserInfo
            hasPort = false
        } else if let colonIdx = withoutUserInfo.lastIndex(of: ":") {
            let portStr = String(withoutUserInfo[withoutUserInfo.index(after: colonIdx)...])
            if !portStr.isEmpty && portStr.count <= 5 && portStr.allSatisfy(\.isNumber) {
                host = String(withoutUserInfo[..<colonIdx])
                hasPort = true
            } else {
                host = withoutUserInfo
                hasPort = false
            }
        } else {
            host = withoutUserInfo
            hasPort = false
        }

        let candidate: String?
        if isLocalHost(host) || (hasPort && isValidHostnameChars(host)) {
            candidate = "http://\(text)"
        } else if looksLikeDomain(host) {
            candidate = "https://\(text)"
        } else {
            candidate = nil
        }

        if let candidate, isViewerNavigableURL(candidate) {
            return candidate
        }
        return makeSearch()
    }

    private static func isLocalHost(_ host: String) -> Bool {
        let h = host.lowercased()
        if h == "localhost" || h.hasPrefix("[") { return true }
        let parts = h.split(separator: ".")
        if parts.count == 4 && parts.allSatisfy({ !$0.isEmpty && $0.count <= 3 && $0.allSatisfy(\.isNumber) }) {
            return true
        }
        let localSuffixes = [".localhost", ".local", ".lan", ".internal", ".home.arpa"]
        return localSuffixes.contains(where: { h.hasSuffix($0) })
    }

    private static func isValidHostnameChars(_ host: String) -> Bool {
        guard !host.isEmpty else { return false }
        return host.allSatisfy { $0.isLetter || $0.isNumber || $0 == "." || $0 == "-" }
    }

    private static func looksLikeDomain(_ host: String) -> Bool {
        let trimmed = host.hasSuffix(".") ? String(host.dropLast()) : host
        let labels = trimmed.split(separator: ".", omittingEmptySubsequences: false)
        guard labels.count >= 2 else { return false }
        guard let tld = labels.last, tld.count >= 2, tld.count <= 63 else { return false }
        let validTld = tld.hasPrefix("xn--") || tld.allSatisfy(\.isLetter)
        guard validTld else { return false }
        return labels.allSatisfy { label in
            !label.isEmpty && label.allSatisfy { $0.isLetter || $0.isNumber || $0 == "-" }
        }
    }
}

// MARK: - Client & Server WebSocket Frame Models

public enum NativeBrowserMouseEvent: String, Codable, Equatable, Hashable, Sendable {
    case mouseMoved
    case mousePressed
    case mouseReleased
    case mouseWheel
}

public enum NativeBrowserMouseButton: String, Codable, Equatable, Hashable, Sendable {
    case none
    case left
    case middle
    case right
}

public enum NativeBrowserKeyEvent: String, Codable, Equatable, Hashable, Sendable {
    case keyDown
    case keyUp
}

/// Closed set of navigation & editing keys forwarded explicitly on manual user action.
public enum NativeBrowserNavigationKey: String, Equatable, Hashable, Sendable, CaseIterable {
    case enter = "Enter"
    case backspace = "Backspace"
    case tab = "Tab"
    case escape = "Escape"
    case delete = "Delete"
    case arrowLeft = "ArrowLeft"
    case arrowUp = "ArrowUp"
    case arrowRight = "ArrowRight"
    case arrowDown = "ArrowDown"
    case home = "Home"
    case end = "End"
    case pageUp = "PageUp"
    case pageDown = "PageDown"

    public var keyCode: Int {
        switch self {
        case .enter: return 13
        case .backspace: return 8
        case .tab: return 9
        case .escape: return 27
        case .delete: return 46
        case .arrowLeft: return 37
        case .arrowUp: return 38
        case .arrowRight: return 39
        case .arrowDown: return 40
        case .home: return 36
        case .end: return 35
        case .pageUp: return 33
        case .pageDown: return 34
        }
    }

    public var textOnKeyDown: String? {
        self == .enter ? "\r" : nil
    }
}

/// Decoded server-to-client WebSocket messages from `GET [/h/<hostId>]/api/browser/:id/ws?v=1`.
/// Unknown future frame types decode as `.unknown(type:)` rather than crashing.
public enum NativeBrowserServerMessage: Equatable, Sendable {
    case hello(version: Int, browser: NativeBrowserInfo, sandbox: Bool?)
    case frame(jpegData: Data, metadata: NativeBrowserScreencastMetadata)
    case tabs([NativeBrowserTab])
    case url(url: String, title: String)
    case dialog(NativeBrowserDialogState)
    case dialogClosed
    case agentActivity(url: String)
    case agentControl(active: Bool, tool: String?)
    case help(pending: [NativeBrowserHelpPending])
    case editable(Bool)
    case clipboard(text: String, truncated: Bool)
    case error(message: String)
    case closed(reason: String)
    case unknown(type: String)

    public static func parse(text: String) -> NativeBrowserServerMessage? {
        guard let data = text.data(using: .utf8),
              let raw = try? JSONSerialization.jsonObject(with: data, options: []) as? [String: Any],
              let type = raw["type"] as? String else {
            return nil
        }

        switch type {
        case "hello":
            guard let version = intValue(raw["version"]),
                  let browserDict = raw["browser"] as? [String: Any],
                  let browserData = try? JSONSerialization.data(withJSONObject: browserDict),
                  let browser = try? JSONDecoder().decode(NativeBrowserInfo.self, from: browserData) else {
                return nil
            }
            let sandbox = raw["sandbox"] as? Bool
            return .hello(version: version, browser: browser, sandbox: sandbox)

        case "frame":
            guard let b64 = raw["data"] as? String,
                  !b64.isEmpty,
                  b64.utf8.count <= (NativeBrowserProtocolConstants.maxSingleFrameBytes * 4) / 3 + 16,
                  let metaDict = raw["metadata"] as? [String: Any],
                  let deviceWidth = doubleValue(metaDict["deviceWidth"]),
                  let deviceHeight = doubleValue(metaDict["deviceHeight"]),
                  let jpegData = Data(base64Encoded: b64, options: .ignoreUnknownCharacters),
                  !jpegData.isEmpty,
                  jpegData.count <= NativeBrowserProtocolConstants.maxSingleFrameBytes else {
                return nil
            }
            let metadata = NativeBrowserScreencastMetadata(
                offsetTop: doubleValue(metaDict["offsetTop"]) ?? 0,
                pageScaleFactor: doubleValue(metaDict["pageScaleFactor"]) ?? 1,
                deviceWidth: deviceWidth,
                deviceHeight: deviceHeight,
                scrollOffsetX: doubleValue(metaDict["scrollOffsetX"]) ?? 0,
                scrollOffsetY: doubleValue(metaDict["scrollOffsetY"]) ?? 0,
                timestamp: doubleValue(metaDict["timestamp"])
            )
            return .frame(jpegData: jpegData, metadata: metadata)

        case "tabs":
            guard let tabsRaw = raw["tabs"] as? [[String: Any]],
                  let tabsData = try? JSONSerialization.data(withJSONObject: tabsRaw),
                  let tabs = try? JSONDecoder().decode([NativeBrowserTab].self, from: tabsData) else {
                return .tabs([])
            }
            return .tabs(tabs)

        case "url":
            let url = (raw["url"] as? String) ?? ""
            let title = (raw["title"] as? String) ?? ""
            return .url(url: url, title: title)

        case "dialog":
            guard let typeRaw = raw["dialogType"] as? String,
                  let dialogType = NativeBrowserDialogType(rawValue: typeRaw) else {
                return nil
            }
            let message = (raw["message"] as? String) ?? ""
            let defaultPrompt = raw["defaultPrompt"] as? String
            return .dialog(NativeBrowserDialogState(
                dialogType: dialogType,
                message: message,
                defaultPrompt: defaultPrompt
            ))

        case "dialog-closed":
            return .dialogClosed

        case "agent-activity":
            return .agentActivity(url: (raw["url"] as? String) ?? "")

        case "agent-control":
            let active = (raw["active"] as? Bool) ?? false
            let tool = raw["tool"] as? String
            return .agentControl(active: active, tool: tool)

        case "help":
            guard let pendingRaw = raw["pending"] as? [[String: Any]],
                  let pendingData = try? JSONSerialization.data(withJSONObject: pendingRaw),
                  let pending = try? JSONDecoder().decode([NativeBrowserHelpPending].self, from: pendingData) else {
                return .help(pending: [])
            }
            return .help(pending: pending)

        case "editable":
            return .editable((raw["editable"] as? Bool) ?? false)

        case "clipboard":
            let text = (raw["text"] as? String) ?? ""
            let truncated = (raw["truncated"] as? Bool) ?? false
            return .clipboard(text: text, truncated: truncated)

        case "error":
            return .error(message: (raw["message"] as? String) ?? "Browser error.")

        case "closed":
            return .closed(reason: (raw["reason"] as? String) ?? "Browser closed.")

        default:
            return .unknown(type: type)
        }
    }

    private static func intValue(_ value: Any?) -> Int? {
        if let n = value as? Int { return n }
        if let n = value as? NSNumber { return n.intValue }
        return nil
    }

    private static func doubleValue(_ value: Any?) -> Double? {
        if let d = value as? Double { return d }
        if let n = value as? NSNumber { return n.doubleValue }
        return nil
    }
}

// MARK: - Pure Request & Client Frame Builders

public enum NativeBrowserRequestBuilder {
    public static func listBrowsersRequest(
        baseURLString: String,
        hostID: String?,
        cookieHeader: String
    ) -> URLRequest? {
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        return makeRequest(
            baseURLString: baseURLString,
            path: "\(prefix)/api/browsers",
            method: "GET",
            cookieHeader: cookieHeader
        )
    }

    public static func scopeRequest(
        baseURLString: String,
        hostID: String?,
        sessionID: String? = nil,
        plannerChatID: String? = nil,
        cookieHeader: String
    ) -> URLRequest? {
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let query: String
        if let sessionID, NativeChromeValidator.isValidOpaqueID(sessionID) {
            query = "sessionId=\(AttentionInboxRequestBuilder.encodeQueryValue(sessionID))"
        } else if let plannerChatID, NativeChromeValidator.isValidOpaqueID(plannerChatID) {
            query = "plannerChatId=\(AttentionInboxRequestBuilder.encodeQueryValue(plannerChatID))"
        } else {
            return nil
        }
        return makeRequest(
            baseURLString: baseURLString,
            path: "\(prefix)/api/browsers/scope?\(query)",
            method: "GET",
            cookieHeader: cookieHeader
        )
    }

    public static func startBrowserRequest(
        baseURLString: String,
        hostID: String?,
        browserID: String,
        cookieHeader: String
    ) -> URLRequest? {
        guard NativeBrowserIDValidator.isValid(browserID) else { return nil }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let enc = AttentionInboxRequestBuilder.encodeSegment(browserID)
        return makeRequest(
            baseURLString: baseURLString,
            path: "\(prefix)/api/browsers/\(enc)/start",
            method: "POST",
            cookieHeader: cookieHeader,
            timeout: 30
        )
    }

    public static func stopBrowserRequest(
        baseURLString: String,
        hostID: String?,
        browserID: String,
        cookieHeader: String
    ) -> URLRequest? {
        guard NativeBrowserIDValidator.isValid(browserID) else { return nil }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let enc = AttentionInboxRequestBuilder.encodeSegment(browserID)
        return makeRequest(
            baseURLString: baseURLString,
            path: "\(prefix)/api/browsers/\(enc)/stop",
            method: "POST",
            cookieHeader: cookieHeader,
            timeout: 20
        )
    }

    public static func resolveHelpRequest(
        baseURLString: String,
        hostID: String?,
        browserID: String,
        helpID: String,
        outcome: NativeBrowserHelpOutcome,
        cookieHeader: String
    ) -> URLRequest? {
        guard NativeBrowserIDValidator.isValid(browserID),
              NativeChromeValidator.isValidOpaqueID(helpID) else {
            return nil
        }
        struct Body: Encodable {
            let outcome: String
        }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encBrowser = AttentionInboxRequestBuilder.encodeSegment(browserID)
        let encHelp = AttentionInboxRequestBuilder.encodeSegment(helpID)
        guard let body = try? JSONEncoder().encode(Body(outcome: outcome.rawValue)) else {
            return nil
        }
        return makeRequest(
            baseURLString: baseURLString,
            path: "\(prefix)/api/browsers/\(encBrowser)/help/\(encHelp)",
            method: "POST",
            cookieHeader: cookieHeader,
            jsonBody: body,
            timeout: 20
        )
    }

    public static func webSocketRequest(
        baseURLString: String,
        hostID: String?,
        browserID: String,
        protocolVersion: Int = NativeBrowserProtocolConstants.protocolVersion,
        cookieHeader: String
    ) -> URLRequest? {
        guard NativeBrowserIDValidator.isValid(browserID),
              let normalized = try? ServerURLNormalizer.normalize(baseURLString),
              let originURL = URL(string: normalized),
              let origin = Origin(url: originURL),
              var components = URLComponents(string: normalized) else {
            return nil
        }
        switch components.scheme?.lowercased() {
        case "https": components.scheme = "wss"
        case "http": components.scheme = "ws"
        default: return nil
        }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encBrowser = AttentionInboxRequestBuilder.encodeSegment(browserID)
        components.percentEncodedPath = "\(components.percentEncodedPath)\(prefix)/api/browser/\(encBrowser)/ws"
        components.queryItems = [URLQueryItem(name: "v", value: String(protocolVersion))]
        guard let url = components.url else { return nil }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 30)
        req.httpShouldHandleCookies = false
        req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        req.setValue(origin.serialized, forHTTPHeaderField: "Origin")
        return req
    }

    public static func isWebSocketSameOrigin(
        requestURL: URL,
        originGuard: OriginGuard
    ) -> Bool {
        var comps = URLComponents(url: requestURL, resolvingAgainstBaseURL: false)
        switch comps?.scheme?.lowercased() {
        case "wss": comps?.scheme = "https"
        case "ws": comps?.scheme = "http"
        default: return false
        }
        guard let httpEquivalent = comps?.url else { return false }
        return originGuard.isSameOriginNavigation(url: httpEquivalent)
    }

    // MARK: Client -> Server Wire Frame Encoders

    public static func encodeVisibleFrame(_ visible: Bool) -> String? {
        encodeJSON(["type": "visible", "visible": visible])
    }

    public static func encodeResizeFrame(
        width: Int,
        height: Int,
        deviceScaleFactor: Double,
        mobile: Bool
    ) -> String? {
        let clampedW = max(
            NativeBrowserProtocolConstants.minViewportDimension,
            min(NativeBrowserProtocolConstants.maxViewportDimension, width)
        )
        let clampedH = max(
            NativeBrowserProtocolConstants.minViewportDimension,
            min(NativeBrowserProtocolConstants.maxViewportDimension, height)
        )
        let clampedScale = max(
            NativeBrowserProtocolConstants.minDeviceScaleFactor,
            min(NativeBrowserProtocolConstants.maxRenderDeviceScaleFactor, deviceScaleFactor)
        )
        return encodeJSON([
            "type": "resize",
            "width": clampedW,
            "height": clampedH,
            "deviceScaleFactor": clampedScale,
            "mobile": mobile,
        ])
    }

    public static func encodeMouseFrame(
        event: NativeBrowserMouseEvent,
        x: Double,
        y: Double,
        button: NativeBrowserMouseButton? = nil,
        clickCount: Int? = nil,
        deltaX: Double? = nil,
        deltaY: Double? = nil,
        modifiers: Int? = nil
    ) -> String? {
        guard x.isFinite, y.isFinite else { return nil }
        var dict: [String: Any] = [
            "type": "mouse",
            "event": event.rawValue,
            "x": max(-100_000, min(100_000, x)),
            "y": max(-100_000, min(100_000, y)),
        ]
        if let button {
            dict["button"] = button.rawValue
        }
        if let clickCount {
            dict["clickCount"] = max(0, min(3, clickCount))
        }
        if event == .mouseWheel {
            if let deltaX, deltaX.isFinite {
                dict["deltaX"] = max(-100_000, min(100_000, deltaX))
            }
            if let deltaY, deltaY.isFinite {
                dict["deltaY"] = max(-100_000, min(100_000, deltaY))
            }
        }
        if let modifiers, modifiers > 0 {
            dict["modifiers"] = max(0, min(15, modifiers))
        }
        return encodeJSON(dict)
    }

    public static func encodeKeyFrame(
        event: NativeBrowserKeyEvent,
        key: String,
        code: String,
        keyCode: Int? = nil,
        text: String? = nil,
        modifiers: Int? = nil
    ) -> String? {
        guard !key.isEmpty, key.count <= 32, !code.isEmpty, code.count <= 32 else { return nil }
        var dict: [String: Any] = [
            "type": "key",
            "event": event.rawValue,
            "key": key,
            "code": code,
        ]
        if let keyCode {
            dict["keyCode"] = max(0, min(255, keyCode))
        }
        if let text, !text.isEmpty, text.count <= 4 {
            dict["text"] = text
        }
        if let modifiers, modifiers > 0 {
            dict["modifiers"] = max(0, min(15, modifiers))
        }
        return encodeJSON(dict)
    }

    public static func encodeInsertTextFrame(_ text: String) -> String? {
        guard !text.isEmpty else { return nil }
        let bounded = text.count > NativeBrowserProtocolConstants.maxInsertTextChars
            ? String(text.prefix(NativeBrowserProtocolConstants.maxInsertTextChars))
            : text
        return encodeJSON([
            "type": "insertText",
            "text": bounded,
        ])
    }

    public static func encodeNavigateFrame(url: String) -> String? {
        guard NativeBrowserOmnibox.isViewerNavigableURL(url) else { return nil }
        return encodeJSON([
            "type": "navigate",
            "url": url,
        ])
    }

    public static func encodeSimpleActionFrame(_ type: String) -> String? {
        encodeJSON(["type": type])
    }

    public static func encodeTabSelectFrame(tabID: String) -> String? {
        guard !tabID.isEmpty, tabID.count <= 128 else { return nil }
        return encodeJSON(["type": "tab-select", "tabId": tabID])
    }

    public static func encodeTabCloseFrame(tabID: String) -> String? {
        guard !tabID.isEmpty, tabID.count <= 128 else { return nil }
        return encodeJSON(["type": "tab-close", "tabId": tabID])
    }

    public static func encodeDialogAcceptFrame(promptText: String? = nil) -> String? {
        var dict: [String: Any] = ["type": "dialog-accept"]
        if let promptText {
            let bounded = promptText.count > NativeBrowserProtocolConstants.maxPromptTextChars
                ? String(promptText.prefix(NativeBrowserProtocolConstants.maxPromptTextChars))
                : promptText
            dict["promptText"] = bounded
        }
        return encodeJSON(dict)
    }

    private static func makeRequest(
        baseURLString: String,
        path: String,
        method: String,
        cookieHeader: String,
        jsonBody: Data? = nil,
        timeout: TimeInterval = 15
    ) -> URLRequest? {
        guard let normalized = try? ServerURLNormalizer.normalize(baseURLString),
              let url = URL(string: "\(normalized)\(path)") else {
            return nil
        }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeout)
        req.httpMethod = method
        req.httpShouldHandleCookies = false
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        if let jsonBody {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = jsonBody
        }
        return req
    }

    private static func encodeJSON(_ object: [String: Any]) -> String? {
        guard let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]),
              let str = String(data: data, encoding: .utf8) else {
            return nil
        }
        return str
    }
}

// MARK: - Live Socket & Authenticated Client Protocols

public protocol NativeBrowserSocket: AnyObject, Sendable {
    func sendFrame(_ jsonString: String) async throws
    func close()
}

public protocol NativeBrowserService: Sendable {
    func listBrowsers(
        profile: ServerProfile,
        hostID: String?
    ) async throws -> NativeBrowserListResponse

    func startBrowser(
        profile: ServerProfile,
        hostID: String?,
        browserID: String
    ) async throws -> NativeBrowserInfo

    func stopBrowser(
        profile: ServerProfile,
        hostID: String?,
        browserID: String
    ) async throws -> NativeBrowserInfo?

    func resolveHelp(
        profile: ServerProfile,
        hostID: String?,
        browserID: String,
        helpID: String,
        outcome: NativeBrowserHelpOutcome
    ) async throws -> String?

    func connectViewer(
        profile: ServerProfile,
        hostID: String?,
        browserID: String,
        onMessage: @escaping @Sendable (NativeBrowserServerMessage) -> Void,
        onClosed: @escaping @Sendable (NativeBrowserError?) -> Void
    ) async throws -> NativeBrowserSocket
}

private struct BrowserErrorEnvelopeDTO: Decodable {
    struct Body: Decodable {
        let code: String?
        let message: String?
    }
    let error: Body?
}

private struct BrowserHelpResolvedResponseDTO: Decodable {
    let ok: Bool?
    let chatId: String?
}

/// Origin-scoped, cookie-authenticated native Shared Browser client (`PA-400`).
///
/// Consumes existing `/api/browsers*` and `/api/browser/:id/ws?v=1` endpoints
/// (with Hub `/h/<hostId>` prefixing) via `OriginGuard` + `SameOriginRedirectDelegate`
/// (including mTLS client-certificate challenges). Never writes frames or input
/// to disk, cache, or logs.
public final class NativeBrowserClient: NativeBrowserService, @unchecked Sendable {
    public typealias BrowserWebSocketTaskFactory = @Sendable (URLSession, URLRequest) -> URLSessionWebSocketTask

    private let transport: HeadlessHTTPTransport
    private let cookieProvider: SessionCookieProvider
    public let webSocketMaxMessageBytes: Int
    private let webSocketTaskFactory: BrowserWebSocketTaskFactory?
    private let onWebSocketTaskCreated: (@Sendable (URLSessionWebSocketTask) -> Void)?

    public init(
        transport: HeadlessHTTPTransport = URLSessionHeadlessTransport(),
        cookieProvider: SessionCookieProvider,
        webSocketMaxMessageBytes: Int = NativeBrowserProtocolConstants.wsMaxMessageBytes,
        webSocketTaskFactory: BrowserWebSocketTaskFactory? = nil,
        onWebSocketTaskCreated: (@Sendable (URLSessionWebSocketTask) -> Void)? = nil
    ) {
        self.transport = transport
        self.cookieProvider = cookieProvider
        self.webSocketMaxMessageBytes = max(webSocketMaxMessageBytes, NativeBrowserProtocolConstants.wsMaxMessageBytes)
        self.webSocketTaskFactory = webSocketTaskFactory
        self.onWebSocketTaskCreated = onWebSocketTaskCreated
    }

    public func listBrowsers(
        profile: ServerProfile,
        hostID: String?
    ) async throws -> NativeBrowserListResponse {
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)
        guard let req = NativeBrowserRequestBuilder.listBrowsersRequest(
            baseURLString: normalized,
            hostID: hostID,
            cookieHeader: cookieHeader
        ) else {
            throw NativeBrowserError.notConfigured
        }
        let (data, http) = try await perform(req, originGuard: originGuard)
        guard (200...299).contains(http.statusCode) else {
            throw mapHTTPError(statusCode: http.statusCode, data: data)
        }
        do {
            return try JSONDecoder().decode(NativeBrowserListResponse.self, from: data)
        } catch {
            throw NativeBrowserError.serverError(statusCode: http.statusCode, message: "Invalid browser list payload.")
        }
    }

    public func startBrowser(
        profile: ServerProfile,
        hostID: String?,
        browserID: String
    ) async throws -> NativeBrowserInfo {
        guard NativeBrowserIDValidator.isValid(browserID) else {
            throw NativeBrowserError.invalidBrowserID
        }
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)
        guard let req = NativeBrowserRequestBuilder.startBrowserRequest(
            baseURLString: normalized,
            hostID: hostID,
            browserID: browserID,
            cookieHeader: cookieHeader
        ) else {
            throw NativeBrowserError.notConfigured
        }
        let (data, http) = try await perform(req, originGuard: originGuard)
        guard (200...299).contains(http.statusCode) else {
            throw mapHTTPError(statusCode: http.statusCode, data: data)
        }
        do {
            return try JSONDecoder().decode(NativeBrowserInfo.self, from: data)
        } catch {
            throw NativeBrowserError.serverError(statusCode: http.statusCode, message: "Invalid browser start payload.")
        }
    }

    public func stopBrowser(
        profile: ServerProfile,
        hostID: String?,
        browserID: String
    ) async throws -> NativeBrowserInfo? {
        guard NativeBrowserIDValidator.isValid(browserID) else {
            throw NativeBrowserError.invalidBrowserID
        }
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)
        guard let req = NativeBrowserRequestBuilder.stopBrowserRequest(
            baseURLString: normalized,
            hostID: hostID,
            browserID: browserID,
            cookieHeader: cookieHeader
        ) else {
            throw NativeBrowserError.notConfigured
        }
        let (data, http) = try await perform(req, originGuard: originGuard)
        guard (200...299).contains(http.statusCode) else {
            throw mapHTTPError(statusCode: http.statusCode, data: data)
        }
        return try? JSONDecoder().decode(NativeBrowserInfo.self, from: data)
    }

    public func resolveHelp(
        profile: ServerProfile,
        hostID: String?,
        browserID: String,
        helpID: String,
        outcome: NativeBrowserHelpOutcome
    ) async throws -> String? {
        guard NativeBrowserIDValidator.isValid(browserID) else {
            throw NativeBrowserError.invalidBrowserID
        }
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)
        guard let req = NativeBrowserRequestBuilder.resolveHelpRequest(
            baseURLString: normalized,
            hostID: hostID,
            browserID: browserID,
            helpID: helpID,
            outcome: outcome,
            cookieHeader: cookieHeader
        ) else {
            throw NativeBrowserError.notConfigured
        }
        let (data, http) = try await perform(req, originGuard: originGuard)
        if http.statusCode == 404 {
            // Already resolved by another surface or chat card.
            return nil
        }
        guard (200...299).contains(http.statusCode) else {
            throw mapHTTPError(statusCode: http.statusCode, data: data)
        }
        return (try? JSONDecoder().decode(BrowserHelpResolvedResponseDTO.self, from: data))?.chatId
    }

    public func connectViewer(
        profile: ServerProfile,
        hostID: String?,
        browserID: String,
        onMessage: @escaping @Sendable (NativeBrowserServerMessage) -> Void,
        onClosed: @escaping @Sendable (NativeBrowserError?) -> Void
    ) async throws -> NativeBrowserSocket {
        guard NativeBrowserIDValidator.isValid(browserID) else {
            throw NativeBrowserError.invalidBrowserID
        }
        let (normalized, originGuard, cookieHeader) = try await authenticatedContext(for: profile)
        guard let wsReq = NativeBrowserRequestBuilder.webSocketRequest(
            baseURLString: normalized,
            hostID: hostID,
            browserID: browserID,
            cookieHeader: cookieHeader
        ),
              let wsURL = wsReq.url else {
            throw NativeBrowserError.notConfigured
        }
        guard NativeBrowserRequestBuilder.isWebSocketSameOrigin(
            requestURL: wsURL,
            originGuard: originGuard
        ) else {
            throw NativeBrowserError.crossOriginRedirectRefused
        }

        let socket = URLSessionNativeBrowserSocket(
            request: wsReq,
            originGuard: originGuard,
            maxMessageBytes: webSocketMaxMessageBytes,
            taskFactory: webSocketTaskFactory,
            onTaskCreated: onWebSocketTaskCreated,
            onMessage: onMessage,
            onClosed: onClosed
        )
        socket.start()
        return socket
    }

    /// Maps a WebSocket close code, HTTP upgrade handshake status code, or transport error
    /// to a typed `NativeBrowserError`. Handshake HTTP `401` maps strictly to `.unauthorized`
    /// so expired cookies stop retrying and prompt re-authentication.
    public static func mapWebSocketCloseError(
        closeCode: Int,
        reason: String,
        httpStatusCode: Int? = nil,
        underlying: Error
    ) -> NativeBrowserError {
        switch closeCode {
        case NativeBrowserProtocolConstants.closeForbidden:
            return .forbidden(reason)
        case NativeBrowserProtocolConstants.closeNotFound:
            return .notFound(reason)
        case NativeBrowserProtocolConstants.closeProtocol:
            return .protocolMismatch(reason)
        case NativeBrowserProtocolConstants.closeUnavailable:
            return .unavailable(reason)
        default:
            break
        }

        if let httpStatusCode {
            switch httpStatusCode {
            case 401:
                return .unauthorized
            case 403:
                return .forbidden(reason)
            case 404:
                return .notFound(reason)
            case 503:
                return .unavailable(reason)
            default:
                break
            }
        }

        let nsErr = underlying as NSError
        if nsErr.domain == NSURLErrorDomain,
           nsErr.code == NSURLErrorUserAuthenticationRequired {
            return .unauthorized
        }
        if nsErr.domain == NSURLErrorDomain,
           nsErr.code == NSURLErrorCancelled,
           reason.isEmpty {
            return .networkError("Connection closed.")
        }
        return .networkError(reason.isEmpty ? underlying.localizedDescription : reason)
    }

    // MARK: - Internal Auth & Error Mapping

    private func authenticatedContext(
        for profile: ServerProfile
    ) async throws -> (normalized: String, originGuard: OriginGuard, cookieHeader: String) {
        guard let normalized = try? ServerURLNormalizer.normalize(profile.urlString),
              let originGuard = OriginGuard(allowedURLString: normalized),
              let baseURL = URL(string: normalized) else {
            throw NativeBrowserError.notConfigured
        }
        guard let cookieHeader = await cookieProvider.cookieHeader(for: baseURL),
              !cookieHeader.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw NativeBrowserError.unauthorized
        }
        return (normalized, originGuard, cookieHeader)
    }

    private func perform(
        _ request: URLRequest,
        originGuard: OriginGuard
    ) async throws -> (Data, HTTPURLResponse) {
        do {
            return try await transport.data(for: request, originGuard: originGuard)
        } catch let err as HeadlessClientError {
            switch err {
            case .appLocked: throw NativeBrowserError.appLocked
            case .signedOut: throw NativeBrowserError.unauthorized
            case .crossOriginRedirectRefused: throw NativeBrowserError.crossOriginRedirectRefused
            case .notConfigured, .invalidServerURL: throw NativeBrowserError.notConfigured
            default: throw NativeBrowserError.networkError(err.localizedDescription)
            }
        } catch {
            throw NativeBrowserError.networkError(error.localizedDescription)
        }
    }

    private func mapHTTPError(statusCode: Int, data: Data) -> NativeBrowserError {
        let envelope = try? JSONDecoder().decode(BrowserErrorEnvelopeDTO.self, from: data)
        let code = envelope?.error?.code ?? ""
        let message = envelope?.error?.message ?? ""
        switch statusCode {
        case 401:
            return .unauthorized
        case 403:
            return .forbidden(message)
        case 404:
            return .notFound(message)
        case 409:
            if code == "browser_help_pending" {
                return .helpPending(message)
            }
            return .serverError(statusCode: 409, message: message)
        case 503:
            return .unavailable(message)
        default:
            return .serverError(statusCode: statusCode, message: message)
        }
    }
}

/// Ephemeral, memory-only `URLSessionWebSocketTask` bound to one shared browser
/// viewer connection with strict `OriginGuard` + `SameOriginRedirectDelegate`
/// (including mTLS) and a serial FIFO outbound queue so pointer/key events never reorder.
private final class URLSessionNativeBrowserSocket: NativeBrowserSocket, @unchecked Sendable {
    private struct OutboundItem: Sendable {
        let frame: String
        let continuation: CheckedContinuation<Void, Error>?
    }

    private let lock = NSLock()
    private let session: URLSession
    private let task: URLSessionWebSocketTask
    private let onMessage: @Sendable (NativeBrowserServerMessage) -> Void
    private let onClosed: @Sendable (NativeBrowserError?) -> Void
    private let outboundStream: AsyncStream<OutboundItem>
    private let outboundContinuation: AsyncStream<OutboundItem>.Continuation
    private var isClosed = false
    private var receiveTask: Task<Void, Never>?
    private var sendTask: Task<Void, Never>?

    init(
        request: URLRequest,
        originGuard: OriginGuard,
        maxMessageBytes: Int,
        taskFactory: NativeBrowserClient.BrowserWebSocketTaskFactory?,
        onTaskCreated: (@Sendable (URLSessionWebSocketTask) -> Void)?,
        onMessage: @escaping @Sendable (NativeBrowserServerMessage) -> Void,
        onClosed: @escaping @Sendable (NativeBrowserError?) -> Void
    ) {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.httpShouldSetCookies = false
        cfg.httpCookieAcceptPolicy = .never
        cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
        cfg.urlCache = nil
        let delegate = SameOriginRedirectDelegate(originGuard: originGuard)
        self.session = URLSession(configuration: cfg, delegate: delegate, delegateQueue: nil)
        let resolvedMax = max(maxMessageBytes, NativeBrowserProtocolConstants.wsMaxMessageBytes)
        let wsTask = taskFactory?(self.session, request)
            ?? NativeChatClient.makeConfiguredWebSocketTask(
                session: self.session,
                request: request,
                maximumMessageSize: resolvedMax
            )
        if wsTask.maximumMessageSize < resolvedMax {
            wsTask.maximumMessageSize = resolvedMax
        }
        self.task = wsTask
        onTaskCreated?(wsTask)
        self.onMessage = onMessage
        self.onClosed = onClosed
        let (stream, continuation) = AsyncStream.makeStream(of: OutboundItem.self)
        self.outboundStream = stream
        self.outboundContinuation = continuation
    }

    func start() {
        task.resume()
        sendTask = Task { [weak self] in
            guard let self else { return }
            await self.sendLoop()
        }
        receiveTask = Task { [weak self] in
            guard let self else { return }
            await self.receiveLoop()
        }
    }

    func sendFrame(_ jsonString: String) async throws {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            let enqueued: Bool = lock.withLock {
                if isClosed { return false }
                if case .enqueued = outboundContinuation.yield(OutboundItem(frame: jsonString, continuation: continuation)) {
                    return true
                }
                return false
            }
            if !enqueued {
                continuation.resume(throwing: CancellationError())
            }
        }
    }

    func close() {
        let shouldClose: Bool = lock.withLock {
            if isClosed { return false }
            isClosed = true
            outboundContinuation.finish()
            return true
        }
        guard shouldClose else { return }
        receiveTask?.cancel()
        receiveTask = nil
        sendTask?.cancel()
        sendTask = nil
        task.cancel(with: .normalClosure, reason: nil)
        session.invalidateAndCancel()
    }

    private func sendLoop() async {
        for await item in outboundStream {
            let closedNow = lock.withLock { isClosed }
            if closedNow {
                item.continuation?.resume(throwing: CancellationError())
                continue
            }
            do {
                try await task.send(.string(item.frame))
                item.continuation?.resume()
            } catch {
                item.continuation?.resume(throwing: error)
            }
        }
    }

    private func receiveLoop() async {
        while !Task.isCancelled {
            do {
                let message = try await task.receive()
                switch message {
                case .string(let text):
                    if let parsed = NativeBrowserServerMessage.parse(text: text) {
                        onMessage(parsed)
                    }
                case .data(let data):
                    if let text = String(data: data, encoding: .utf8),
                       let parsed = NativeBrowserServerMessage.parse(text: text) {
                        onMessage(parsed)
                    }
                @unknown default:
                    break
                }
            } catch {
                let closedByClient: Bool = lock.withLock { isClosed }
                if closedByClient || Task.isCancelled {
                    return
                }
                let closeRaw = task.closeCode.rawValue
                let reasonText = task.closeReason.flatMap { String(data: $0, encoding: .utf8) } ?? ""
                let httpStatus = (task.response as? HTTPURLResponse)?.statusCode
                let mappedError = NativeBrowserClient.mapWebSocketCloseError(
                    closeCode: closeRaw,
                    reason: reasonText,
                    httpStatusCode: httpStatus,
                    underlying: error
                )
                lock.withLock {
                    if !isClosed {
                        isClosed = true
                        outboundContinuation.finish()
                    }
                }
                session.invalidateAndCancel()
                onClosed(mappedError)
                return
            }
        }
    }
}
