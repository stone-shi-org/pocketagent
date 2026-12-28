import Combine
import Foundation

// MARK: - Browser Help Resolution Outcome

public enum NativeBrowserHelpResolutionOutcome: Equatable, Sendable {
    case resolved(chatID: String?)
    case deniedWhileLocked
    case requiresExplicitUserAction
    case notConfigured
    case failed(String)
}

/// Strictly memory-only observable store driving `NativeBrowserView` (`PA-400`).
///
/// Security, privacy & anti-bypass invariants:
/// - **Bounded single-frame buffer in RAM only**: retains at most one decoded
///   `NativeBrowserFrame` at a time (`currentFrame`). Frames are NEVER written to
///   disk, `URLCache`, `UserDefaults`, App Group, or logs.
/// - **Immediate wipe**: `disconnectAndWipe()` clears the frame buffer, tabs, URL,
///   pending handoffs, dialog state, and clipboard buffer immediately on dismiss,
///   backgrounding while locked, App Lock, logout, server switch, or server delete,
///   advancing a monotonic `stateGeneration` so stale async callbacks are discarded.
/// - **Explicit manual interactions only**: every pointer, scroll, keyboard,
///   navigation, and "Done — Hand Back to Agent" action requires explicit human
///   input (`explicitUserAction == true`) and unlocked state. Never automates
///   CAPTCHAs, logins, or clicks on behalf of the user.
@MainActor
public final class NativeBrowserStore: ObservableObject {
    public typealias ReconnectDelayProvider = @Sendable (Int) -> UInt64

    @Published public private(set) var activeRequest: NativeBrowserOpenRequest?
    @Published public private(set) var connectionState: NativeBrowserConnectionState = .disconnected
    @Published public private(set) var browserInfo: NativeBrowserInfo?
    @Published public private(set) var sandboxAvailable: Bool?
    /// Strictly memory-only single-frame buffer (latest-wins). Always `nil` while locked/dismissed.
    @Published public private(set) var currentFrame: NativeBrowserFrame?
    @Published public private(set) var frameSequence: UInt64 = 0
    @Published public private(set) var tabs: [NativeBrowserTab] = []
    @Published public private(set) var currentURL: String = ""
    @Published public private(set) var pageTitle: String = ""
    @Published public private(set) var pendingHelp: [NativeBrowserHelpPending] = []
    @Published public private(set) var activeDialog: NativeBrowserDialogState?
    @Published public private(set) var isRemoteEditable: Bool = false
    @Published public private(set) var agentActivityNotice: Bool = false
    @Published public private(set) var agentControlActive: Bool = false
    @Published public private(set) var agentControlTool: String?
    @Published public private(set) var lastClipboardText: String?
    @Published public private(set) var lastClipboardTruncated: Bool = false
    @Published public private(set) var errorMessage: String?
    @Published public private(set) var fatalError: NativeBrowserError?
    @Published public private(set) var requiresWebLogin: Bool = false
    @Published public private(set) var isLocked: Bool = false
    @Published public private(set) var isResolvingHelp: Bool = false
    @Published public private(set) var isStoppingBrowser: Bool = false
    @Published public private(set) var reconnectAttempt: Int = 0

    // Pinch-to-zoom & pan state for the live Chromium viewport.
    @Published public private(set) var zoomScale: Double = NativeBrowserProtocolConstants.minZoomScale
    @Published public private(set) var panOffset: NativeBrowserPoint = .zero

    // Optional host browser list for discovery / quick switch (strictly memory-only).
    @Published public private(set) var availableBrowsers: [NativeBrowserInfo] = []
    @Published public private(set) var browsersAvailable: Bool = true
    @Published public private(set) var unavailableReason: String?
    @Published public private(set) var isLoadingList: Bool = false

    public var onUnauthorized: (@MainActor () -> Void)?
    public var onHelpResolved: (@MainActor (String, NativeBrowserHelpOutcome) -> Void)?

    private let service: NativeBrowserService
    private let reconnectDelayProvider: ReconnectDelayProvider

    private var activeProfile: ServerProfile?
    private var activeSocket: NativeBrowserSocket?
    private var outboundContinuation: AsyncStream<String>.Continuation?
    private var outboundDrainTask: Task<Void, Never>?
    private var hasReceivedServerHandshake: Bool = false
    private var reconnectTask: Task<Void, Never>?
    private var agentActivityResetTask: Task<Void, Never>?
    private var stateGeneration: UInt64 = 0
    private var activeConnectionID: UInt64 = 0
    private var isViewerVisible: Bool = true
    private var lastViewportSize: NativeBrowserSize = NativeBrowserSize(width: 390, height: 640)
    private var lastDeviceScaleFactor: Double = 2.0
    private var lastIsMobile: Bool = true

    public init(
        service: NativeBrowserService,
        reconnectDelayProvider: @escaping ReconnectDelayProvider = NativeBrowserStore.defaultReconnectDelayNanoseconds
    ) {
        self.service = service
        self.reconnectDelayProvider = reconnectDelayProvider
    }

    public nonisolated static func defaultReconnectDelayNanoseconds(attempt: Int) -> UInt64 {
        let clamped = max(1, min(attempt, 6))
        let delaySec = min(
            NativeBrowserProtocolConstants.defaultReconnectMaxDelaySeconds,
            NativeBrowserProtocolConstants.defaultReconnectBaseDelaySeconds * pow(2.0, Double(clamped - 1))
        )
        return UInt64(delaySec * 1_000_000_000)
    }

    public var displayLabel: String {
        if let label = browserInfo?.label, !label.isEmpty {
            return label
        }
        if let label = activeRequest?.label, !label.isEmpty {
            return label
        }
        return activeRequest?.browserID ?? "Shared Browser"
    }

    public var hasActiveHelpRequest: Bool {
        !pendingHelp.isEmpty
    }

    public var primaryHelpRequest: NativeBrowserHelpPending? {
        if let initialID = activeRequest?.initialHelpID,
           let match = pendingHelp.first(where: { $0.helpId == initialID }) {
            return match
        }
        return pendingHelp.first
    }

    // MARK: - Privacy Wipes & Lifecycle

    /// Immediately tears down any live WebSocket, cancels pending reconnects,
    /// and wipes the single-frame JPEG buffer and all session state from RAM.
    public func disconnectAndWipe() {
        stateGeneration &+= 1
        activeConnectionID &+= 1
        reconnectTask?.cancel()
        reconnectTask = nil
        agentActivityResetTask?.cancel()
        agentActivityResetTask = nil
        teardownActiveSocketAndOutboundQueue()

        activeProfile = nil
        activeRequest = nil
        connectionState = .disconnected
        browserInfo = nil
        sandboxAvailable = nil
        currentFrame = nil
        frameSequence = 0
        tabs = []
        currentURL = ""
        pageTitle = ""
        pendingHelp = []
        activeDialog = nil
        isRemoteEditable = false
        agentActivityNotice = false
        agentControlActive = false
        agentControlTool = nil
        lastClipboardText = nil
        lastClipboardTruncated = false
        errorMessage = nil
        fatalError = nil
        requiresWebLogin = false
        isResolvingHelp = false
        isStoppingBrowser = false
        reconnectAttempt = 0
        zoomScale = NativeBrowserProtocolConstants.minZoomScale
        panOffset = .zero
        availableBrowsers = []
        browsersAvailable = true
        unavailableReason = nil
        isLoadingList = false
    }

    public func clearAll() {
        disconnectAndWipe()
    }

    public func setLocked(_ locked: Bool) {
        isLocked = locked
        if locked {
            disconnectAndWipe()
        }
    }

    /// Called when the app transitions to background. Always pauses screencast
    /// streaming; when locked (or App Lock activates), immediately wipes the frame buffer.
    public func handleSceneBackgrounded(isLocked lockedNow: Bool) {
        if lockedNow || isLocked {
            isLocked = true
            disconnectAndWipe()
            return
        }
        setVisible(false)
    }

    public func setAuthenticated(_ authenticated: Bool) {
        if !authenticated {
            disconnectAndWipe()
            requiresWebLogin = true
        } else {
            requiresWebLogin = false
        }
    }

    public func handleServerSwitched() {
        disconnectAndWipe()
    }

    public func handleServerDeleted() {
        disconnectAndWipe()
    }

    // MARK: - REST Browser Discovery & Lifecycle

    public func refreshBrowserList(
        profile: ServerProfile?,
        hostID: String?
    ) async {
        guard AppLockPolicy.allowsNativeBrowserNetworkActivity(isLocked: isLocked),
              AppLockPolicy.allowsNativeBrowserPresentation(isLocked: isLocked),
              let profile else {
            availableBrowsers = []
            return
        }
        let startGen = stateGeneration
        isLoadingList = true
        do {
            let response = try await service.listBrowsers(profile: profile, hostID: hostID)
            guard !isLocked, stateGeneration == startGen else { return }
            isLoadingList = false
            browsersAvailable = response.available
            unavailableReason = response.unavailableReason
            sandboxAvailable = response.sandbox
            availableBrowsers = response.browsers
        } catch let err as NativeBrowserError where err == .unauthorized {
            guard !isLocked, stateGeneration == startGen else { return }
            disconnectAndWipe()
            requiresWebLogin = true
            onUnauthorized?()
        } catch {
            guard !isLocked, stateGeneration == startGen else { return }
            isLoadingList = false
            errorMessage = error.localizedDescription
        }
    }

    @discardableResult
    public func startBrowser(
        profile: ServerProfile,
        hostID: String?,
        browserID: String
    ) async -> NativeBrowserInfo? {
        guard AppLockPolicy.allowsNativeBrowserNetworkActivity(isLocked: isLocked) else {
            return nil
        }
        let startGen = stateGeneration
        do {
            let info = try await service.startBrowser(profile: profile, hostID: hostID, browserID: browserID)
            guard !isLocked, stateGeneration == startGen else { return nil }
            if activeRequest?.browserID == browserID {
                browserInfo = info
            }
            return info
        } catch let err as NativeBrowserError where err == .unauthorized {
            guard !isLocked, stateGeneration == startGen else { return nil }
            disconnectAndWipe()
            requiresWebLogin = true
            onUnauthorized?()
            return nil
        } catch {
            guard !isLocked, stateGeneration == startGen else { return nil }
            errorMessage = error.localizedDescription
            return nil
        }
    }

    @discardableResult
    public func stopActiveBrowser(explicitUserAction: Bool) async -> Bool {
        guard explicitUserAction,
              AppLockPolicy.allowsNativeBrowserNetworkActivity(isLocked: isLocked),
              let profile = activeProfile,
              let request = activeRequest else {
            return false
        }
        guard pendingHelp.isEmpty else {
            errorMessage = NativeBrowserError.helpPending("").errorDescription
            return false
        }
        let startGen = stateGeneration
        isStoppingBrowser = true
        defer {
            if stateGeneration == startGen {
                isStoppingBrowser = false
            }
        }
        do {
            _ = try await service.stopBrowser(
                profile: profile,
                hostID: request.hostID,
                browserID: request.browserID
            )
            guard !isLocked, stateGeneration == startGen else { return false }
            disconnectAndWipe()
            return true
        } catch let err as NativeBrowserError where err == .unauthorized {
            guard !isLocked, stateGeneration == startGen else { return false }
            disconnectAndWipe()
            requiresWebLogin = true
            onUnauthorized?()
            return false
        } catch {
            guard !isLocked, stateGeneration == startGen else { return false }
            errorMessage = error.localizedDescription
            return false
        }
    }

    // MARK: - WebSocket Connect & Reconnect

    public func connect(
        profile: ServerProfile,
        request: NativeBrowserOpenRequest,
        viewportSize: NativeBrowserSize,
        deviceScaleFactor: Double = 2.0,
        isMobile: Bool = true
    ) {
        guard AppLockPolicy.allowsNativeBrowserPresentation(isLocked: isLocked),
              AppLockPolicy.allowsNativeBrowserNetworkActivity(isLocked: isLocked) else {
            disconnectAndWipe()
            return
        }
        guard NativeBrowserIDValidator.isValid(request.browserID) else {
            disconnectAndWipe()
            connectionState = .closed
            fatalError = .invalidBrowserID
            errorMessage = NativeBrowserError.invalidBrowserID.errorDescription
            return
        }

        // Tear down any previous connection and wipe prior frame bytes before reconnecting.
        disconnectAndWipe()

        activeProfile = profile
        activeRequest = request
        isViewerVisible = true
        if viewportSize.width >= Double(NativeBrowserProtocolConstants.minViewportDimension),
           viewportSize.height >= Double(NativeBrowserProtocolConstants.minViewportDimension) {
            lastViewportSize = viewportSize
        }
        lastDeviceScaleFactor = max(
            NativeBrowserProtocolConstants.minDeviceScaleFactor,
            min(NativeBrowserProtocolConstants.maxRenderDeviceScaleFactor, deviceScaleFactor)
        )
        lastIsMobile = isMobile

        // Seed initial help banner optimistically until WS `help` frame arrives.
        if let helpID = request.initialHelpID, !helpID.isEmpty {
            pendingHelp = [
                NativeBrowserHelpPending(
                    helpId: helpID,
                    chatId: request.initialChatID ?? "",
                    chatTitle: request.initialChatTitle ?? request.label ?? "Agent",
                    reason: request.initialHelpReason ?? "Browser input requested."
                ),
            ]
        }

        openSocket(isReconnect: false)
    }

    public func reconnectNow() {
        guard AppLockPolicy.allowsNativeBrowserPresentation(isLocked: isLocked),
              AppLockPolicy.allowsNativeBrowserNetworkActivity(isLocked: isLocked),
              activeProfile != nil,
              activeRequest != nil else {
            return
        }
        if fatalError?.isFatalClose == true {
            return
        }
        reconnectTask?.cancel()
        reconnectTask = nil
        reconnectAttempt = 0
        openSocket(isReconnect: true)
    }

    public func handleNetworkPathRecovered() {
        guard !isLocked,
              activeProfile != nil,
              activeRequest != nil,
              connectionState == .reconnecting || connectionState == .disconnected else {
            return
        }
        reconnectNow()
    }

    private func openSocket(isReconnect: Bool) {
        guard !isLocked,
              AppLockPolicy.allowsNativeBrowserNetworkActivity(isLocked: isLocked),
              let profile = activeProfile,
              let request = activeRequest else {
            return
        }

        reconnectTask?.cancel()
        reconnectTask = nil
        teardownActiveSocketAndOutboundQueue()

        activeConnectionID &+= 1
        let connID = activeConnectionID
        let startGen = stateGeneration
        connectionState = isReconnect ? .reconnecting : .connecting
        errorMessage = nil
        fatalError = nil

        Task { [weak self] in
            guard let self else { return }
            do {
                let socket = try await self.service.connectViewer(
                    profile: profile,
                    hostID: request.hostID,
                    browserID: request.browserID,
                    onMessage: { [weak self] message in
                        Task { @MainActor [weak self] in
                            self?.handleServerMessage(message, connectionID: connID, generation: startGen)
                        }
                    },
                    onClosed: { [weak self] error in
                        Task { @MainActor [weak self] in
                            self?.handleSocketClosed(error: error, connectionID: connID, generation: startGen)
                        }
                    }
                )
                guard !self.isLocked,
                      self.stateGeneration == startGen,
                      self.activeConnectionID == connID else {
                    socket.close()
                    return
                }
                // Keep `connectionState` as `.connecting` / `.reconnecting` and preserve
                // `reconnectAttempt` until the server actually completes the handshake
                // and delivers `hello` (or the first frame), so consecutive failures grow
                // exponential backoff instead of retrying indefinitely at base delay.
                self.installActiveSocket(socket)
                self.sendResizeInternal(socket: socket)
                self.sendVisibleInternal(socket: socket, visible: self.isViewerVisible)
            } catch let err as NativeBrowserError {
                guard !self.isLocked,
                      self.stateGeneration == startGen,
                      self.activeConnectionID == connID else {
                    return
                }
                self.handleConnectionFailure(err, connectionID: connID, generation: startGen)
            } catch {
                guard !self.isLocked,
                      self.stateGeneration == startGen,
                      self.activeConnectionID == connID else {
                    return
                }
                self.handleConnectionFailure(
                    .networkError(error.localizedDescription),
                    connectionID: connID,
                    generation: startGen
                )
            }
        }
    }

    private func handleServerMessage(
        _ message: NativeBrowserServerMessage,
        connectionID: UInt64,
        generation: UInt64
    ) {
        guard !isLocked,
              stateGeneration == generation,
              activeConnectionID == connectionID else {
            return
        }

        switch message {
        case .hello(_, let browser, let sandbox):
            markServerHandshakeEstablished()
            browserInfo = browser
            sandboxAvailable = sandbox
            tabs = browser.tabs
            if let selectedTab = browser.tabs.first(where: \.selected) ?? browser.tabs.first {
                if currentURL.isEmpty { currentURL = selectedTab.url }
                if pageTitle.isEmpty { pageTitle = selectedTab.title }
            }

        case .frame(let jpegData, let metadata):
            markServerHandshakeEstablished()
            // Bounded single-frame buffer: strictly replaces prior frame in RAM.
            frameSequence &+= 1
            currentFrame = NativeBrowserFrame(
                sequence: frameSequence,
                jpegData: jpegData,
                metadata: metadata
            )

        case .tabs(let updatedTabs):
            tabs = updatedTabs

        case .url(let url, let title):
            currentURL = url
            pageTitle = title

        case .dialog(let dialog):
            activeDialog = dialog

        case .dialogClosed:
            activeDialog = nil

        case .agentActivity:
            agentActivityNotice = true
            agentActivityResetTask?.cancel()
            let gen = stateGeneration
            agentActivityResetTask = Task { [weak self] in
                try? await Task.sleep(nanoseconds: 6_000_000_000)
                guard let self, !Task.isCancelled, self.stateGeneration == gen else { return }
                self.agentActivityNotice = false
            }

        case .agentControl(let active, let tool):
            agentControlActive = active
            agentControlTool = active ? tool : nil

        case .help(let pending):
            pendingHelp = pending

        case .editable(let editable):
            isRemoteEditable = editable

        case .clipboard(let text, let truncated):
            lastClipboardText = text
            lastClipboardTruncated = truncated

        case .error(let msg):
            errorMessage = msg

        case .closed(let reason):
            errorMessage = reason

        case .unknown:
            break
        }
    }

    private func handleSocketClosed(
        error: NativeBrowserError?,
        connectionID: UInt64,
        generation: UInt64
    ) {
        guard !isLocked,
              stateGeneration == generation,
              activeConnectionID == connectionID else {
            return
        }
        teardownActiveSocketAndOutboundQueue()
        let effectiveError = error ?? .networkError("Browser stream disconnected.")
        handleConnectionFailure(effectiveError, connectionID: connectionID, generation: generation)
    }

    private func handleConnectionFailure(
        _ error: NativeBrowserError,
        connectionID: UInt64,
        generation: UInt64
    ) {
        guard !isLocked,
              stateGeneration == generation,
              activeConnectionID == connectionID else {
            return
        }

        if error == .unauthorized {
            disconnectAndWipe()
            connectionState = .closed
            requiresWebLogin = true
            fatalError = .unauthorized
            errorMessage = error.errorDescription
            onUnauthorized?()
            return
        }

        if error.isFatalClose {
            teardownActiveSocketAndOutboundQueue()
            connectionState = .closed
            fatalError = error
            errorMessage = error.errorDescription
            return
        }

        errorMessage = error.errorDescription
        connectionState = .reconnecting
        reconnectAttempt += 1
        let delayNs = reconnectDelayProvider(reconnectAttempt)
        let targetGen = stateGeneration
        let targetConn = activeConnectionID

        reconnectTask?.cancel()
        reconnectTask = Task { [weak self] in
            if delayNs > 0 {
                try? await Task.sleep(nanoseconds: delayNs)
            }
            guard let self,
                  !Task.isCancelled,
                  !self.isLocked,
                  self.stateGeneration == targetGen,
                  self.activeConnectionID == targetConn else {
                return
            }
            self.openSocket(isReconnect: true)
        }
    }

    // MARK: - Visibility, Resize & Zoom/Pan

    public func setVisible(_ visible: Bool) {
        isViewerVisible = visible
        guard !isLocked, let socket = activeSocket else { return }
        sendVisibleInternal(socket: socket, visible: visible)
    }

    public func updateViewport(
        size: NativeBrowserSize,
        deviceScaleFactor: Double,
        isMobile: Bool
    ) {
        guard size.width >= Double(NativeBrowserProtocolConstants.minViewportDimension),
              size.height >= Double(NativeBrowserProtocolConstants.minViewportDimension) else {
            return
        }
        let clampedScale = max(
            NativeBrowserProtocolConstants.minDeviceScaleFactor,
            min(NativeBrowserProtocolConstants.maxRenderDeviceScaleFactor, deviceScaleFactor)
        )
        let wChanged = abs(Int(size.width.rounded()) - Int(lastViewportSize.width.rounded())) >= 2
        let hChanged = abs(Int(size.height.rounded()) - Int(lastViewportSize.height.rounded())) >= 2
        let scaleChanged = abs(clampedScale - lastDeviceScaleFactor) >= 0.1
        let mobileChanged = isMobile != lastIsMobile
        guard wChanged || hChanged || scaleChanged || mobileChanged else { return }

        lastViewportSize = size
        lastDeviceScaleFactor = clampedScale
        lastIsMobile = isMobile

        guard !isLocked, let socket = activeSocket else { return }
        sendResizeInternal(socket: socket)
    }

    public func applyZoomAndPan(
        scale: Double,
        pan: NativeBrowserPoint,
        viewportSize: NativeBrowserSize,
        contentSize: NativeBrowserSize? = nil
    ) {
        let clampedZoom = NativeBrowserCoordinateTransform.clampZoom(scale)
        let effectiveContent = contentSize ?? currentFrame.map {
            NativeBrowserSize(width: $0.metadata.deviceWidth, height: $0.metadata.deviceHeight)
        } ?? viewportSize
        let fitted = NativeBrowserCoordinateTransform.aspectFitSize(
            contentSize: effectiveContent,
            in: viewportSize
        )
        let clampedPan = NativeBrowserCoordinateTransform.clampedPanOffset(
            pan,
            zoomScale: clampedZoom,
            viewportSize: viewportSize,
            fittedSize: fitted
        )
        zoomScale = clampedZoom
        panOffset = clampedPan
    }

    public func resetZoomAndPan() {
        zoomScale = NativeBrowserProtocolConstants.minZoomScale
        panOffset = .zero
    }

    public func dismissErrorBanner() {
        errorMessage = nil
    }

    public func clearClipboardFeedback() {
        lastClipboardText = nil
        lastClipboardTruncated = false
    }

    // MARK: - Explicit Manual User Interactions (Zero Automation / Anti-Bypass)

    @discardableResult
    public func sendTap(
        at viewportPoint: NativeBrowserPoint,
        viewportSize: NativeBrowserSize,
        contentSize: NativeBrowserSize? = nil,
        explicitUserAction: Bool = true
    ) -> NativeBrowserPoint? {
        guard explicitUserAction,
              AppLockPolicy.allowsNativeBrowserInput(isLocked: isLocked),
              let socket = activeSocket,
              let frame = currentFrame,
              let point = NativeBrowserCoordinateTransform.viewportPointToChromium(
                  touchPoint: viewportPoint,
                  viewportSize: viewportSize,
                  metadata: frame.metadata,
                  zoomScale: zoomScale,
                  panOffset: panOffset,
                  contentSize: contentSize
              ) else {
            return nil
        }

        let frames = [
            NativeBrowserRequestBuilder.encodeMouseFrame(event: .mouseMoved, x: point.x, y: point.y, button: NativeBrowserMouseButton.none),
            NativeBrowserRequestBuilder.encodeMouseFrame(event: .mousePressed, x: point.x, y: point.y, button: .left, clickCount: 1),
            NativeBrowserRequestBuilder.encodeMouseFrame(event: .mouseReleased, x: point.x, y: point.y, button: .left, clickCount: 1),
        ].compactMap { $0 }
        sendFramesOrdered(frames, on: socket)
        return point
    }

    @discardableResult
    public func sendPointerDragEvent(
        _ event: NativeBrowserMouseEvent,
        at viewportPoint: NativeBrowserPoint,
        viewportSize: NativeBrowserSize,
        contentSize: NativeBrowserSize? = nil,
        button: NativeBrowserMouseButton = .left,
        explicitUserAction: Bool = true
    ) -> NativeBrowserPoint? {
        guard explicitUserAction,
              AppLockPolicy.allowsNativeBrowserInput(isLocked: isLocked),
              let socket = activeSocket,
              let frame = currentFrame,
              let point = NativeBrowserCoordinateTransform.viewportPointToChromium(
                  touchPoint: viewportPoint,
                  viewportSize: viewportSize,
                  metadata: frame.metadata,
                  zoomScale: zoomScale,
                  panOffset: panOffset,
                  contentSize: contentSize
              ) else {
            return nil
        }
        let clickCount: Int? = (event == .mousePressed || event == .mouseReleased) ? 1 : nil
        if let encoded = NativeBrowserRequestBuilder.encodeMouseFrame(
            event: event,
            x: point.x,
            y: point.y,
            button: button,
            clickCount: clickCount
        ) {
            sendFramesOrdered([encoded], on: socket)
        }
        return point
    }

    @discardableResult
    public func sendScroll(
        at viewportPoint: NativeBrowserPoint,
        deltaX: Double,
        deltaY: Double,
        viewportSize: NativeBrowserSize,
        contentSize: NativeBrowserSize? = nil,
        explicitUserAction: Bool = true
    ) -> NativeBrowserPoint? {
        guard explicitUserAction,
              AppLockPolicy.allowsNativeBrowserInput(isLocked: isLocked),
              let socket = activeSocket,
              let frame = currentFrame else {
            return nil
        }
        let effectiveContent = contentSize ?? NativeBrowserSize(
            width: frame.metadata.deviceWidth,
            height: frame.metadata.deviceHeight
        )
        let renderedRect = NativeBrowserCoordinateTransform.renderedFrameRect(
            viewportSize: viewportSize,
            contentSize: effectiveContent,
            zoomScale: zoomScale,
            panOffset: panOffset
        )
        guard let point = NativeBrowserCoordinateTransform.framePointToChromium(
            touchPoint: viewportPoint,
            frameRect: renderedRect,
            metadata: frame.metadata
        ) else {
            return nil
        }
        let wheel = NativeBrowserCoordinateTransform.wheelDeltaForDrag(
            deltaX: deltaX,
            deltaY: deltaY,
            metadata: frame.metadata,
            renderedFrameWidth: renderedRect.width,
            renderedFrameHeight: renderedRect.height
        )
        guard wheel.x != 0 || wheel.y != 0 else { return wheel }
        if let encoded = NativeBrowserRequestBuilder.encodeMouseFrame(
            event: .mouseWheel,
            x: point.x,
            y: point.y,
            deltaX: wheel.x,
            deltaY: wheel.y
        ) {
            sendFramesOrdered([encoded], on: socket)
        }
        return wheel
    }

    /// Forwards a desktop macOS mouse hover, click (`clickCount` 1..3), drag, or release
    /// with explicit button (`.none` / `.left` / `.middle` / `.right`) and CDP modifier mask.
    @discardableResult
    public func sendDesktopMouseEvent(
        _ event: NativeBrowserMouseEvent,
        at viewportPoint: NativeBrowserPoint,
        viewportSize: NativeBrowserSize,
        contentSize: NativeBrowserSize? = nil,
        button: NativeBrowserMouseButton = .none,
        clickCount: Int? = nil,
        modifiers: Int = 0,
        explicitUserAction: Bool = true
    ) -> NativeBrowserPoint? {
        guard explicitUserAction,
              AppLockPolicy.allowsNativeBrowserInput(isLocked: isLocked),
              let socket = activeSocket,
              let frame = currentFrame,
              let point = NativeBrowserCoordinateTransform.viewportPointToChromium(
                  touchPoint: viewportPoint,
                  viewportSize: viewportSize,
                  metadata: frame.metadata,
                  zoomScale: zoomScale,
                  panOffset: panOffset,
                  contentSize: contentSize
              ) else {
            return nil
        }
        let resolvedClickCount: Int?
        if event == .mousePressed || event == .mouseReleased {
            resolvedClickCount = max(1, min(3, clickCount ?? 1))
        } else {
            resolvedClickCount = nil
        }
        if let encoded = NativeBrowserRequestBuilder.encodeMouseFrame(
            event: event,
            x: point.x,
            y: point.y,
            button: button,
            clickCount: resolvedClickCount,
            modifiers: modifiers
        ) {
            sendFramesOrdered([encoded], on: socket)
        }
        return point
    }

    /// Forwards normalized desktop macOS scroll-wheel / trackpad deltas (already in
    /// Chromium screen px; positive `deltaY` scrolls downward) with optional CDP modifiers.
    @discardableResult
    public func sendDesktopWheel(
        at viewportPoint: NativeBrowserPoint,
        deltaX: Double,
        deltaY: Double,
        viewportSize: NativeBrowserSize,
        contentSize: NativeBrowserSize? = nil,
        modifiers: Int = 0,
        explicitUserAction: Bool = true
    ) -> NativeBrowserPoint? {
        guard explicitUserAction,
              AppLockPolicy.allowsNativeBrowserInput(isLocked: isLocked),
              let socket = activeSocket,
              let frame = currentFrame,
              deltaX.isFinite,
              deltaY.isFinite else {
            return nil
        }
        guard deltaX != 0 || deltaY != 0 else {
            return .zero
        }
        guard let point = NativeBrowserCoordinateTransform.viewportPointToChromium(
            touchPoint: viewportPoint,
            viewportSize: viewportSize,
            metadata: frame.metadata,
            zoomScale: zoomScale,
            panOffset: panOffset,
            contentSize: contentSize
        ) else {
            return nil
        }
        if let encoded = NativeBrowserRequestBuilder.encodeMouseFrame(
            event: .mouseWheel,
            x: point.x,
            y: point.y,
            deltaX: deltaX,
            deltaY: deltaY,
            modifiers: modifiers
        ) {
            sendFramesOrdered([encoded], on: socket)
        }
        return NativeBrowserPoint(x: deltaX, y: deltaY)
    }

    /// Forwards a general desktop key pair (`keyDown` then `keyUp`) atomically in FIFO
    /// order for special keys, function keys (`F1`–`F12`), and Ctrl/Meta shortcuts.
    public func sendKeyPair(
        key: String,
        code: String,
        keyCode: Int? = nil,
        text: String? = nil,
        modifiers: Int = 0,
        explicitUserAction: Bool = true
    ) {
        guard explicitUserAction,
              AppLockPolicy.allowsNativeBrowserInput(isLocked: isLocked),
              let socket = activeSocket else {
            return
        }
        let down = NativeBrowserRequestBuilder.encodeKeyFrame(
            event: .keyDown,
            key: key,
            code: code,
            keyCode: keyCode,
            text: text,
            modifiers: modifiers
        )
        let up = NativeBrowserRequestBuilder.encodeKeyFrame(
            event: .keyUp,
            key: key,
            code: code,
            keyCode: keyCode,
            modifiers: modifiers
        )
        sendFramesOrdered([down, up].compactMap { $0 }, on: socket)
    }

    /// Enqueues `{ type: "copy" }` strictly BEFORE the corresponding `⌘C`/`⌘X` key pair
    /// on the serial FIFO outbound queue so selection text is captured before a cut deletes it
    /// and page-level `copy`/`cut` listeners still run on Linux headless Chromium.
    public func sendClipboardShortcut(
        key: String,
        code: String,
        keyCode: Int,
        modifiers: Int,
        explicitUserAction: Bool = true
    ) {
        guard explicitUserAction,
              AppLockPolicy.allowsNativeBrowserInput(isLocked: isLocked),
              let socket = activeSocket else {
            return
        }
        let frames = [
            NativeBrowserRequestBuilder.encodeSimpleActionFrame("copy"),
            NativeBrowserRequestBuilder.encodeKeyFrame(
                event: .keyDown,
                key: key,
                code: code,
                keyCode: keyCode,
                modifiers: modifiers
            ),
            NativeBrowserRequestBuilder.encodeKeyFrame(
                event: .keyUp,
                key: key,
                code: code,
                keyCode: keyCode,
                modifiers: modifiers
            ),
        ].compactMap { $0 }
        sendFramesOrdered(frames, on: socket)
    }

    public func sendInsertText(_ text: String, explicitUserAction: Bool = true) {
        guard explicitUserAction,
              AppLockPolicy.allowsNativeBrowserInput(isLocked: isLocked),
              let socket = activeSocket,
              let encoded = NativeBrowserRequestBuilder.encodeInsertTextFrame(text) else {
            return
        }
        sendFramesOrdered([encoded], on: socket)
    }

    public func sendNavigationKey(
        _ key: NativeBrowserNavigationKey,
        modifiers: Int = 0,
        explicitUserAction: Bool = true
    ) {
        guard explicitUserAction,
              AppLockPolicy.allowsNativeBrowserInput(isLocked: isLocked),
              let socket = activeSocket else {
            return
        }
        let isShortcut = (modifiers & 6) != 0
        let down = NativeBrowserRequestBuilder.encodeKeyFrame(
            event: .keyDown,
            key: key.rawValue,
            code: key.rawValue,
            keyCode: key.keyCode,
            text: isShortcut ? nil : key.textOnKeyDown,
            modifiers: modifiers
        )
        let up = NativeBrowserRequestBuilder.encodeKeyFrame(
            event: .keyUp,
            key: key.rawValue,
            code: key.rawValue,
            keyCode: key.keyCode,
            modifiers: modifiers
        )
        sendFramesOrdered([down, up].compactMap { $0 }, on: socket)
    }

    public func sendCopy(explicitUserAction: Bool = true) {
        guard explicitUserAction,
              AppLockPolicy.allowsNativeBrowserInput(isLocked: isLocked),
              let socket = activeSocket,
              let encoded = NativeBrowserRequestBuilder.encodeSimpleActionFrame("copy") else {
            return
        }
        sendFramesOrdered([encoded], on: socket)
    }

    @discardableResult
    public func navigate(rawInput: String, explicitUserAction: Bool = true) -> String? {
        guard explicitUserAction,
              AppLockPolicy.allowsNativeBrowserInput(isLocked: isLocked),
              let socket = activeSocket else {
            return nil
        }
        guard let targetURL = NativeBrowserOmnibox.resolve(rawInput),
              let encoded = NativeBrowserRequestBuilder.encodeNavigateFrame(url: targetURL) else {
            errorMessage = NativeBrowserError.invalidURL.errorDescription
            return nil
        }
        errorMessage = nil
        sendFramesOrdered([encoded], on: socket)
        return targetURL
    }

    public func goBack(explicitUserAction: Bool = true) {
        sendSimpleAction("back", explicitUserAction: explicitUserAction)
    }

    public func goForward(explicitUserAction: Bool = true) {
        sendSimpleAction("forward", explicitUserAction: explicitUserAction)
    }

    public func reload(explicitUserAction: Bool = true) {
        sendSimpleAction("reload", explicitUserAction: explicitUserAction)
    }

    public func selectTab(_ tabID: String, explicitUserAction: Bool = true) {
        guard explicitUserAction,
              AppLockPolicy.allowsNativeBrowserInput(isLocked: isLocked),
              let socket = activeSocket,
              let encoded = NativeBrowserRequestBuilder.encodeTabSelectFrame(tabID: tabID) else {
            return
        }
        sendFramesOrdered([encoded], on: socket)
    }

    public func newTab(explicitUserAction: Bool = true) {
        sendSimpleAction("tab-new", explicitUserAction: explicitUserAction)
    }

    public func closeTab(_ tabID: String, explicitUserAction: Bool = true) {
        guard explicitUserAction,
              AppLockPolicy.allowsNativeBrowserInput(isLocked: isLocked),
              let socket = activeSocket,
              let encoded = NativeBrowserRequestBuilder.encodeTabCloseFrame(tabID: tabID) else {
            return
        }
        sendFramesOrdered([encoded], on: socket)
    }

    public func answerDialog(
        accept: Bool,
        promptText: String? = nil,
        explicitUserAction: Bool = true
    ) {
        guard explicitUserAction,
              AppLockPolicy.allowsNativeBrowserInput(isLocked: isLocked),
              let socket = activeSocket,
              let dialog = activeDialog else {
            return
        }
        activeDialog = nil
        let encoded: String?
        if accept {
            let textArg = dialog.dialogType == .prompt ? promptText : nil
            encoded = NativeBrowserRequestBuilder.encodeDialogAcceptFrame(promptText: textArg)
        } else {
            encoded = NativeBrowserRequestBuilder.encodeSimpleActionFrame("dialog-dismiss")
        }
        if let encoded {
            sendFramesOrdered([encoded], on: socket)
        }
    }

    // MARK: - Human-Help Handoff Resolution ("Done — Hand Back to Agent")

    @discardableResult
    public func resolveHelp(
        helpID: String,
        outcome: NativeBrowserHelpOutcome,
        explicitUserAction: Bool
    ) async -> NativeBrowserHelpResolutionOutcome {
        guard explicitUserAction else {
            return .requiresExplicitUserAction
        }
        guard !isLocked, AppLockPolicy.allowsNativeBrowserHelpResolution(isLocked: isLocked) else {
            return .deniedWhileLocked
        }
        guard let profile = activeProfile,
              let request = activeRequest else {
            return .notConfigured
        }
        guard !isResolvingHelp else {
            return .failed("Already submitting handoff response.")
        }

        let startGen = stateGeneration
        isResolvingHelp = true
        defer {
            if stateGeneration == startGen {
                isResolvingHelp = false
            }
        }

        do {
            let chatID = try await service.resolveHelp(
                profile: profile,
                hostID: request.hostID,
                browserID: request.browserID,
                helpID: helpID,
                outcome: outcome
            )
            guard !isLocked, stateGeneration == startGen else {
                return .deniedWhileLocked
            }
            pendingHelp.removeAll { $0.helpId == helpID }
            onHelpResolved?(helpID, outcome)
            return .resolved(chatID: chatID)
        } catch let err as NativeBrowserError where err == .unauthorized {
            guard !isLocked, stateGeneration == startGen else {
                return .deniedWhileLocked
            }
            disconnectAndWipe()
            requiresWebLogin = true
            onUnauthorized?()
            return .failed(err.errorDescription ?? "Sign in required.")
        } catch {
            guard !isLocked, stateGeneration == startGen else {
                return .deniedWhileLocked
            }
            let message = error.localizedDescription
            errorMessage = message
            return .failed(message)
        }
    }

    // MARK: - Internal Frame Helpers

    private func sendSimpleAction(_ type: String, explicitUserAction: Bool) {
        guard explicitUserAction,
              AppLockPolicy.allowsNativeBrowserInput(isLocked: isLocked),
              let socket = activeSocket,
              let encoded = NativeBrowserRequestBuilder.encodeSimpleActionFrame(type) else {
            return
        }
        sendFramesOrdered([encoded], on: socket)
    }

    private func sendVisibleInternal(socket: NativeBrowserSocket, visible: Bool) {
        guard let encoded = NativeBrowserRequestBuilder.encodeVisibleFrame(visible) else { return }
        sendFramesOrdered([encoded], on: socket)
    }

    private func sendResizeInternal(socket: NativeBrowserSocket) {
        guard let encoded = NativeBrowserRequestBuilder.encodeResizeFrame(
            width: Int(lastViewportSize.width.rounded()),
            height: Int(lastViewportSize.height.rounded()),
            deviceScaleFactor: lastDeviceScaleFactor,
            mobile: lastIsMobile
        ) else {
            return
        }
        sendFramesOrdered([encoded], on: socket)
    }

    private func markServerHandshakeEstablished() {
        if !hasReceivedServerHandshake || connectionState != .connected {
            hasReceivedServerHandshake = true
            connectionState = .connected
            reconnectAttempt = 0
            errorMessage = nil
        }
    }

    private func installActiveSocket(_ socket: NativeBrowserSocket) {
        teardownActiveSocketAndOutboundQueue()
        activeSocket = socket
        hasReceivedServerHandshake = false
        let (stream, continuation) = AsyncStream.makeStream(of: String.self)
        outboundContinuation = continuation
        outboundDrainTask = Task {
            for await frame in stream {
                if Task.isCancelled { break }
                try? await socket.sendFrame(frame)
            }
        }
    }

    private func teardownActiveSocketAndOutboundQueue() {
        hasReceivedServerHandshake = false
        outboundContinuation?.finish()
        outboundContinuation = nil
        outboundDrainTask?.cancel()
        outboundDrainTask = nil
        let socketToClose = activeSocket
        activeSocket = nil
        socketToClose?.close()
    }

    /// Enqueues outbound frames synchronously onto the single per-connection FIFO
    /// `AsyncStream` so consecutive typed characters, drag events, and key pairs
    /// can never race or reorder across separate tasks.
    private func sendFramesOrdered(_ frames: [String], on socket: NativeBrowserSocket) {
        guard !frames.isEmpty,
              let active = activeSocket,
              active === socket,
              let continuation = outboundContinuation else {
            return
        }
        for frame in frames {
            _ = continuation.yield(frame)
        }
    }
}
