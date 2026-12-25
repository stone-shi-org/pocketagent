#if canImport(UIKit)
import PocketAgentCore
import SwiftUI
import UIKit

/// Top-level universal iOS/iPadOS shell coordinating onboarding, the persistent
/// `WKWebView`, connection error recovery, the Server Switcher, App Lock,
/// deep links, `AppIntents`, and iPadOS multi-window scenes.
public struct RootShellView: View {
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.openWindow) private var openWindow
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @ObservedObject private var store: ServerStore
    @ObservedObject private var appLock: AppLockManager
    @ObservedObject private var intentRouter = PendingIntentRouter.shared
    @StateObject private var shellState = WebShellState()

    private let launchRequest: WindowLaunchRequest?
    private let lastRouteStore = LastRouteStore()

    @State private var pinnedProfileID: UUID?
    @State private var initialURL: URL?
    @State private var navigationCommand: WebNavigationCommand?
    @State private var hardwareKeyCommand: WebHardwareKeyCommand?
    @State private var reloadToken = 0
    @State private var flushCookiesToken = 0
    @State private var showingSwitcher = false
    @State private var onboardingSheetMode: ServerOnboardingMode?
    @State private var pendingOnboardingMode: ServerOnboardingMode?
    @State private var didAttemptAutoUnlock = false
    @State private var hasLockWindow = false
    @State private var deferredUnlock = DeferredUnlockBuffer()
    @State private var shellBounds: CGSize = .zero

    public init(
        store: ServerStore,
        appLock: AppLockManager,
        launchRequest: WindowLaunchRequest? = nil
    ) {
        self.store = store
        self.appLock = appLock
        self.launchRequest = launchRequest
        _pinnedProfileID = State(initialValue: launchRequest?.profileID)
        _initialURL = State(initialValue: launchRequest?.url)
    }

    private var activeProfile: ServerProfile? {
        if let pinnedProfileID, let pinned = store.profile(id: pinnedProfileID) {
            return pinned
        }
        return store.activeProfile
    }

    private var isMultiWindowSupported: Bool {
        UIDevice.current.userInterfaceIdiom == .pad && UIApplication.shared.supportsMultipleScenes
    }

    private var isDarkSurfaceActive: Bool {
        activeProfile != nil
            && !appLock.isLocked
            && shellState.loadError == nil
            && shellState.themeSurface.prefersLightStatusBarContent
    }

    private var activeSurfaceColor: Color {
        guard activeProfile != nil, !appLock.isLocked, shellState.loadError == nil else {
            return PocketTheme.background
        }
        return Color(themeSurface: shellState.themeSurface)
    }

    private var switcherPresentedBinding: Binding<Bool> {
        Binding(
            get: { showingSwitcher && !appLock.isLocked },
            set: { showingSwitcher = appLock.isLocked ? false : $0 }
        )
    }

    private var onboardingSheetBinding: Binding<ServerOnboardingMode?> {
        Binding(
            get: { appLock.isLocked ? nil : onboardingSheetMode },
            set: { onboardingSheetMode = appLock.isLocked ? nil : $0 }
        )
    }

    public var body: some View {
        ZStack {
            activeSurfaceColor
                .ignoresSafeArea()
                .animation(reduceMotion ? nil : .easeInOut(duration: 0.16), value: shellState.themeSurface)

            if let activeProfile {
                ZStack(alignment: .top) {
                    WebShellView(
                        profile: activeProfile,
                        initialURL: initialURL,
                        shellState: shellState,
                        reloadToken: reloadToken,
                        flushCookiesToken: flushCookiesToken,
                        navigationCommand: navigationCommand,
                        hardwareKeyCommand: hardwareKeyCommand,
                        isLocked: appLock.isLocked,
                        isLockedProvider: { [weak appLock] in appLock?.isLocked ?? false },
                        onDidFinishLoad: { profileID, date in
                            store.updateProbeMetadata(id: profileID, connectedAt: date)
                            if let loaded = store.profile(id: profileID), loaded.id == activeProfile.id {
                                RemotePushManager.shared.syncRegistration(for: loaded)
                                Task { @MainActor in
                                    await SharedContainerCoordinator.shared.syncSessionCookie(for: loaded)
                                    await SharedContainerCoordinator.shared.flushCaptureQueue(for: loaded)
                                    await SharedContainerCoordinator.shared.refreshCaptureHints(for: loaded)
                                    await SharedContainerCoordinator.shared.refreshWidgetSummary(for: loaded)
                                }
                            }
                        },
                        onOpenServerSwitcher: {
                            openServerSwitcherIfUnlocked()
                        },
                        onOpenWindow: { request in
                            guard AppLockPolicy.allows(.windowCreation, isLocked: appLock.isLocked) else { return }
                            openWindow(id: WindowLaunchRequest.sceneID, value: request)
                        },
                        onRequestNewWindow: {
                            guard AppLockPolicy.allows(.windowCreation, isLocked: appLock.isLocked) else { return }
                            openNewWindow(for: activeProfile)
                        }
                    )

                    LoadingProgressBar(
                        progress: shellState.estimatedProgress,
                        isLoading: shellState.isLoading
                    )

                    if let loadError = shellState.loadError {
                        ConnectionBannerView(
                            failure: loadError,
                            serverName: activeProfile.name,
                            serverURL: shellState.hasLoadedOnce
                                ? (shellState.currentURL?.absoluteString ?? activeProfile.urlString)
                                : activeProfile.urlString,
                            onRetry: {
                                guard !appLock.isLocked else { return }
                                reloadToken &+= 1
                            },
                            onSwitchServer: {
                                openServerSwitcherIfUnlocked()
                            }
                        )
                        .transition(.opacity)
                        .preferredColorScheme(.light)
                    } else if !appLock.isLocked {
                        FloatingShellMenuButton(
                            containerSize: shellBounds,
                            isDarkSurface: isDarkSurfaceActive
                        ) {
                            openServerSwitcherIfUnlocked()
                        }
                    }
                }
                .background(
                    GeometryReader { proxy in
                        Color.clear
                            .onAppear { shellBounds = proxy.size }
                            .onChange(of: proxy.size) { _, newSize in shellBounds = newSize }
                    }
                    .ignoresSafeArea(.keyboard)
                )
            } else {
                ServerOnboardingView(
                    mode: .initial,
                    store: store,
                    onComplete: { _ in
                        pinnedProfileID = nil
                        initialURL = nil
                        shellState.loadError = nil
                    }
                )
                .preferredColorScheme(.light)
            }

            // Synchronous fallback while `SceneLockWindowHost` waits for its
            // `UIWindowScene` on the very first frame; once attached, the
            // dedicated `.alert + 1` UIWindow covers all sheets and modals.
            if appLock.isLocked && !hasLockWindow {
                LockScreenView(appLock: appLock)
                    .transition(.opacity)
                    .preferredColorScheme(.light)
            }
        }
        .background(
            SceneLockWindowHost(
                appLock: appLock,
                isLocked: appLock.isLocked,
                onWindowOverlayChanged: { hasLockWindow = $0 }
            )
        )
        .preferredColorScheme(isDarkSurfaceActive ? .dark : .light)
        .sheet(isPresented: switcherPresentedBinding, onDismiss: {
            if AppLockPolicy.shouldPromotePendingSheet(
                isLocked: appLock.isLocked,
                hasPendingSheet: pendingOnboardingMode != nil
            ), let pending = pendingOnboardingMode {
                pendingOnboardingMode = nil
                onboardingSheetMode = pending
            } else if appLock.isLocked {
                pendingOnboardingMode = nil
            }
        }) {
            ServerSwitcherView(
                store: store,
                appLock: appLock,
                currentURL: shellState.currentURL,
                onReload: {
                    reloadToken &+= 1
                },
                onAddServer: {
                    pendingOnboardingMode = .add()
                    showingSwitcher = false
                },
                onEditServer: { profile in
                    pendingOnboardingMode = .edit(profile)
                    showingSwitcher = false
                },
                onDismiss: {
                    // When switching servers inside a pinned breakout window,
                    // follow the newly selected active server.
                    if pinnedProfileID != nil && store.activeProfileID != pinnedProfileID {
                        pinnedProfileID = nil
                        initialURL = nil
                    }
                    showingSwitcher = false
                }
            )
            .presentationDetents([.medium, .large])
            .presentationDragIndicator(.visible)
            .presentationBackground(PocketTheme.elevated)
            .preferredColorScheme(.light)
            .onAppear {
                appLock.refreshAvailability()
            }
        }
        .sheet(item: onboardingSheetBinding) { mode in
            ServerOnboardingView(
                mode: mode,
                store: store,
                onComplete: { _ in
                    pinnedProfileID = nil
                    initialURL = nil
                    onboardingSheetMode = nil
                    shellState.loadError = nil
                },
                onCancel: {
                    onboardingSheetMode = nil
                }
            )
            .preferredColorScheme(.light)
        }
        .onOpenURL { url in
            handleDeepLink(url)
        }
        .onContinueUserActivity(WindowLaunchRequest.activityType) { activity in
            guard let request = WindowLaunchRequest.from(userActivity: activity) else { return }
            switch deferredUnlock.enqueue(.userActivity(request), isLocked: appLock.isLocked) {
            case .allow:
                applyLaunchRequest(request)
            case .deferUntilUnlocked, .deny:
                break
            }
        }
        .onContinueUserActivity(SpotlightConstants.searchableItemActionType) { activity in
            handleSpotlightActivity(activity)
        }
        .focusedSceneValue(
            \.pocketAgentSceneActions,
            appLock.isLocked || activeProfile == nil
                ? nil
                : PocketAgentSceneActions(
                    canOpenNewWindow: isMultiWindowSupported,
                    performAction: { action in
                        handleMenuHardwareKeyAction(action)
                    }
                )
        )
        .onChange(of: appLock.isLocked) { _, newLocked in
            if newLocked {
                dismissPresentedSwiftUISheets()
                deferredUnlock.clear()
            } else {
                didAttemptAutoUnlock = false
                if scenePhase == .active {
                    consumePendingIntentIfReady()
                    consumeDeferredUnlockEventIfReady()
                }
            }
        }
        .onChange(of: appLock.isEnabled) { _, newEnabled in
            if !newEnabled {
                deferredUnlock.clear()
            }
        }
        .onChange(of: intentRouter.pending) { _, newRequest in
            guard newRequest != nil, scenePhase == .active else { return }
            consumePendingIntentIfReady()
        }
        .onChange(of: store.activeProfileID) { oldID, _ in
            if launchRequest == nil {
                pinnedProfileID = nil
                initialURL = nil
            }
            if let oldID, oldID != store.activeProfileID, let prev = store.profile(id: oldID) {
                LiveActivityManager.shared.endAll(forServerURL: prev.urlString)
            }
            SharedContainerCoordinator.shared.syncServers(
                profiles: store.profiles,
                activeProfileID: store.activeProfileID
            )
            RemotePushManager.shared.syncRegistration(for: activeProfile, force: true)
        }
        .onChange(of: store.profiles) { _, newProfiles in
            SharedContainerCoordinator.shared.syncServers(
                profiles: newProfiles,
                activeProfileID: store.activeProfileID
            )
            SpotlightIndexManager.shared.syncServerProfiles(newProfiles)
        }
        .onChange(of: scenePhase) { _, newPhase in
            switch newPhase {
            case .background:
                flushCookiesToken &+= 1
                deferredUnlock.clear()
                appLock.lockIfEnabled()
                if appLock.isLocked {
                    dismissPresentedSwiftUISheets()
                }
                didAttemptAutoUnlock = false
                if let profile = activeProfile {
                    Task { @MainActor in
                        await SharedContainerCoordinator.shared.syncSessionCookie(for: profile)
                        await SharedContainerCoordinator.shared.refreshWidgetSummary(for: profile)
                    }
                }
            case .inactive:
                flushCookiesToken &+= 1
            case .active:
                appLock.refreshAvailability()
                if appLock.isLocked && !didAttemptAutoUnlock {
                    didAttemptAutoUnlock = true
                    Task { await appLock.unlock() }
                }
                consumePendingIntentIfReady()
                consumeDeferredUnlockEventIfReady()
                RemotePushManager.shared.syncRegistration(for: activeProfile)
                SharedContainerCoordinator.shared.refreshPendingCounts()
                if let profile = activeProfile {
                    Task { @MainActor in
                        await SharedContainerCoordinator.shared.syncSessionCookie(for: profile)
                        await SharedContainerCoordinator.shared.flushCaptureQueue(for: profile)
                        await SharedContainerCoordinator.shared.refreshWidgetSummary(for: profile)
                    }
                }
            @unknown default:
                break
            }
        }
        .task {
            SharedContainerCoordinator.shared.syncServers(
                profiles: store.profiles,
                activeProfileID: store.activeProfileID
            )
            SpotlightIndexManager.shared.syncServerProfiles(store.profiles)
            if appLock.isLocked && !didAttemptAutoUnlock {
                didAttemptAutoUnlock = true
                await appLock.unlock()
            }
            if scenePhase == .active {
                consumePendingIntentIfReady()
                consumeDeferredUnlockEventIfReady()
            }
        }
    }

    private func openNewWindow(for profile: ServerProfile) {
        guard isMultiWindowSupported else { return }
        let request = WindowLaunchRequest(
            profileID: profile.id,
            urlString: profile.urlString,
            isBreakout: false
        )
        openWindow(id: WindowLaunchRequest.sceneID, value: request)
    }

    private func applyLaunchRequest(_ request: WindowLaunchRequest) {
        if let profileID = request.profileID, store.profile(id: profileID) != nil {
            pinnedProfileID = profileID
        }
        if let url = request.url {
            initialURL = url
            if let profile = activeProfile,
               let guardObj = OriginGuard(allowedURLString: profile.urlString),
               guardObj.isSameOriginNavigation(url: url),
               let fragment = url.fragment, !fragment.isEmpty,
               let hash = DeepLinkRouter.normalizeHashRoute("#\(fragment)") {
                navigationCommand = WebNavigationCommand(resolved: ResolvedRoute(hashRoute: hash))
            }
        }
    }

    private func openServerSwitcherIfUnlocked() {
        guard AppLockPolicy.allows(.modalPresentation, isLocked: appLock.isLocked),
              activeProfile != nil else { return }
        showingSwitcher = true
    }

    private func dismissPresentedSwiftUISheets() {
        showingSwitcher = false
        onboardingSheetMode = nil
        pendingOnboardingMode = nil
    }

    private func consumePendingIntentIfReady() {
        guard AppLockPolicy.allows(.pendingIntent, isLocked: appLock.isLocked) else { return }
        guard let request = intentRouter.consume() else { return }
        guard AppLockPolicy.shouldConsumePendingIntent(
            deepLink: request.deepLink,
            isLocked: appLock.isLocked
        ) else { return }
        if let expectedOrigin = request.expectedOrigin {
            if let matching = store.profiles.first(where: { $0.origin == expectedOrigin }) {
                if matching.id != activeProfile?.id {
                    store.select(id: matching.id)
                    pinnedProfileID = nil
                }
            } else {
                // Drop notifications whose originating server was deleted.
                return
            }
        }
        handleParsedDeepLink(
            request.deepLink,
            actionOverride: request.actionOverride,
            notificationTag: request.notificationTag
        )
    }

    private func consumeDeferredUnlockEventIfReady() {
        guard scenePhase == .active,
              let event = deferredUnlock.takeIfUnlocked(isLocked: appLock.isLocked) else {
            return
        }
        switch event {
        case .deepLink(let link):
            handleParsedDeepLink(link, actionOverride: nil, notificationTag: nil)
        case .userActivity(let request):
            applyLaunchRequest(request)
        case .spotlightActivity(let target):
            applySpotlightActivity(target)
        }
    }

    private func handleSpotlightActivity(_ activity: NSUserActivity) {
        guard let target = DeepLinkRouter.parseSpotlightActivity(activity) else { return }
        switch deferredUnlock.enqueue(.spotlightActivity(target), isLocked: appLock.isLocked) {
        case .allow:
            applySpotlightActivity(target)
        case .deferUntilUnlocked, .deny:
            break
        }
    }

    private func applySpotlightActivity(_ target: SpotlightActivityTarget) {
        guard let matching = store.profiles.first(where: {
            $0.id.uuidString.lowercased() == target.serverID.lowercased()
        }) else {
            return
        }
        if matching.id != activeProfile?.id {
            store.select(id: matching.id)
            pinnedProfileID = nil
            initialURL = nil
        }
        let context = deepLinkContext(for: matching)
        guard let resolved = DeepLinkRouter.resolve(spotlightTarget: target, context: context) else {
            return
        }
        dispatchResolvedRoute(
            resolved.resolvedRoute,
            profile: matching,
            actionOverride: nil,
            notificationTag: nil
        )
    }

    private func handleMenuHardwareKeyAction(_ action: HardwareKeyAction) {
        guard AppLockPolicy.allows(.keyCommand, isLocked: appLock.isLocked) else { return }
        switch action {
        case .reload:
            reloadToken &+= 1
        case .openServerSwitcher:
            openServerSwitcherIfUnlocked()
        case .newWindow:
            guard AppLockPolicy.allows(.windowCreation, isLocked: appLock.isLocked),
                  let profile = activeProfile else { return }
            openNewWindow(for: profile)
        case .lockApp:
            appLock.lockIfEnabled()
        case .forwardToWeb, .navigateBack:
            hardwareKeyCommand = WebHardwareKeyCommand(action: action)
        }
    }

    private func handleDeepLink(_ url: URL) {
        guard let link = PocketAgentDeepLink.parse(url) else { return }
        switch deferredUnlock.enqueue(.deepLink(link), isLocked: appLock.isLocked) {
        case .allow:
            handleParsedDeepLink(link, actionOverride: nil, notificationTag: nil)
        case .deferUntilUnlocked, .deny:
            break
        }
    }

    private func handleParsedDeepLink(
        _ link: PocketAgentDeepLink,
        actionOverride: DeepLinkAction?,
        notificationTag: String?
    ) {
        switch link {
        case .openSwitcher:
            if activeProfile != nil {
                showingSwitcher = true
            }

        case .prefillServer(let urlString, let name):
            if let existing = store.profile(matchingURL: urlString) {
                store.select(id: existing.id)
                pinnedProfileID = nil
                showingSwitcher = false
                pendingOnboardingMode = nil
                onboardingSheetMode = nil
            } else if showingSwitcher {
                pendingOnboardingMode = .add(prefillURL: urlString, prefillName: name)
                showingSwitcher = false
            } else {
                onboardingSheetMode = .add(prefillURL: urlString, prefillName: name)
            }

        case .openRoute(let rawRoute, let hostID):
            guard let profile = activeProfile else { return }
            let context = deepLinkContext(for: profile)
            guard let resolved = DeepLinkRouter.resolve(rawRoute: rawRoute, context: context, hostID: hostID) else {
                return
            }
            dispatchResolvedRoute(
                resolved,
                profile: profile,
                actionOverride: actionOverride,
                notificationTag: notificationTag
            )

        case .quickAction(let action, let hostID):
            guard let profile = activeProfile else { return }
            let context = deepLinkContext(for: profile)
            let resolved = DeepLinkRouter.resolve(action: action, context: context, hostID: hostID)
            dispatchResolvedRoute(
                resolved,
                profile: profile,
                actionOverride: actionOverride,
                notificationTag: notificationTag
            )
        }
    }

    private func deepLinkContext(for profile: ServerProfile) -> DeepLinkContext {
        DeepLinkContext(
            serverKind: profile.kind,
            defaultHostID: lastRouteStore.lastHostID(for: profile.id),
            lastInkBreakoutHash: lastRouteStore.lastInkBreakoutHash(for: profile.id)
        )
    }

    private func dispatchResolvedRoute(
        _ resolved: ResolvedRoute,
        profile: ServerProfile,
        actionOverride: DeepLinkAction?,
        notificationTag: String?
    ) {
        showingSwitcher = false
        onboardingSheetMode = nil
        pendingOnboardingMode = nil

        if resolved.prefersNewWindowOnIPad,
           isMultiWindowSupported,
           launchRequest?.isBreakout != true,
           let targetURL = DeepLinkRouter.buildURL(baseURLString: profile.urlString, hashOrPath: resolved.hashRoute) {
            let request = WindowLaunchRequest(
                profileID: profile.id,
                urlString: targetURL.absoluteString,
                isBreakout: true
            )
            openWindow(id: WindowLaunchRequest.sceneID, value: request)
            return
        }

        navigationCommand = WebNavigationCommand(
            resolved: resolved,
            actionOverride: actionOverride,
            notificationTag: notificationTag
        )
    }
}

/// Compact, draggable edge handle for opening the Server Switcher without
/// introducing a Safari URL bar or placing a full-screen touch overlay above
/// `WKWebView` (container bounds are measured from the background instead).
private struct FloatingShellMenuButton: View {
    let containerSize: CGSize
    let isDarkSurface: Bool
    let action: () -> Void

    @State private var normalizedY: CGFloat = 0.72
    @State private var onTrailingEdge = true
    @GestureState private var dragTranslation: CGSize = .zero

    private let buttonSize: CGFloat = 34
    private let edgeInset: CGFloat = 6

    var body: some View {
        let width = containerSize.width
        let height = containerSize.height
        let minY = max(buttonSize / 2 + 52, 56)
        let maxY = max(minY + 1, height - buttonSize / 2 - 56)
        let baseY = minY + (maxY - minY) * normalizedY
        let baseX = onTrailingEdge
            ? max(width - buttonSize / 2 - edgeInset, buttonSize / 2 + edgeInset)
            : buttonSize / 2 + edgeInset

        let currentX = width > 0
            ? min(max(baseX + dragTranslation.width, buttonSize / 2 + edgeInset),
                  max(width - buttonSize / 2 - edgeInset, buttonSize / 2 + edgeInset))
            : baseX
        let currentY = height > 0
            ? min(max(baseY + dragTranslation.height, minY), maxY)
            : baseY

        Button(action: action) {
            Image(systemName: "ellipsis")
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(isDarkSurface ? Color.white.opacity(0.86) : PocketTheme.text.opacity(0.72))
                .frame(width: buttonSize, height: buttonSize)
                .background(.ultraThinMaterial, in: Circle())
                .overlay(
                    Circle()
                        .stroke(
                            isDarkSurface
                                ? Color.white.opacity(0.24)
                                : PocketTheme.borderStrong.opacity(0.85),
                            lineWidth: 0.75
                        )
                )
                .shadow(color: .black.opacity(0.08), radius: 6, x: 0, y: 2)
        }
        .buttonStyle(.plain)
        .simultaneousGesture(
            DragGesture(minimumDistance: 12)
                .updating($dragTranslation) { value, state, _ in
                    state = value.translation
                }
                .onEnded { value in
                    guard width > 0, height > 0 else { return }
                    let endX = baseX + value.translation.width
                    let endY = baseY + value.translation.height
                    let clampedY = min(max(endY, minY), maxY)
                    withAnimation(.spring(response: 0.28, dampingFraction: 0.8)) {
                        onTrailingEdge = endX >= width / 2
                        normalizedY = (clampedY - minY) / max(maxY - minY, 1)
                    }
                }
        )
        .accessibilityLabel("Server menu")
        .accessibilityHint("Opens reload, copy URL, server switcher, and app lock.")
        .accessibilityIdentifier("shell.menuButton")
        .offset(x: currentX - buttonSize / 2, y: currentY - buttonSize / 2)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .opacity(width > 0 && height > 0 ? 1 : 0)
        .ignoresSafeArea(.keyboard)
    }
}
#endif
