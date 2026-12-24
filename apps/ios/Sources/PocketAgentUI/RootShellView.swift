#if canImport(UIKit)
import PocketAgentCore
import SwiftUI

/// Top-level universal iOS/iPadOS shell coordinating onboarding, the persistent
/// `WKWebView`, connection error recovery, the Server Switcher, and App Lock.
public struct RootShellView: View {
    @Environment(\.scenePhase) private var scenePhase

    @StateObject private var store: ServerStore
    @StateObject private var shellState = WebShellState()
    @StateObject private var appLock: AppLockManager

    @State private var reloadToken = 0
    @State private var flushCookiesToken = 0
    @State private var showingSwitcher = false
    @State private var onboardingSheetMode: ServerOnboardingMode?
    @State private var pendingOnboardingMode: ServerOnboardingMode?
    @State private var didAttemptAutoUnlock = false
    @State private var shellBounds: CGSize = .zero

    public init(
        store: ServerStore? = nil,
        appLock: AppLockManager? = nil
    ) {
        _store = StateObject(wrappedValue: store ?? ServerStore())
        _appLock = StateObject(wrappedValue: appLock ?? AppLockManager())
    }

    public var body: some View {
        ZStack {
            PocketTheme.background.ignoresSafeArea()

            if let activeProfile = store.activeProfile {
                ZStack(alignment: .top) {
                    WebShellView(
                        profile: activeProfile,
                        shellState: shellState,
                        reloadToken: reloadToken,
                        flushCookiesToken: flushCookiesToken,
                        onDidFinishLoad: { profileID, date in
                            store.updateProbeMetadata(id: profileID, connectedAt: date)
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
                                reloadToken &+= 1
                            },
                            onSwitchServer: {
                                showingSwitcher = true
                            }
                        )
                        .transition(.opacity)
                    } else {
                        FloatingShellMenuButton(containerSize: shellBounds) {
                            showingSwitcher = true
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
                .background(keyboardShortcuts)
            } else {
                ServerOnboardingView(
                    mode: .initial,
                    store: store,
                    onComplete: { _ in
                        shellState.loadError = nil
                    }
                )
            }

            if appLock.isLocked {
                LockScreenView(appLock: appLock)
                    .transition(.opacity)
            }
        }
        .preferredColorScheme(.light)
        .sheet(isPresented: $showingSwitcher, onDismiss: {
            if let pending = pendingOnboardingMode {
                pendingOnboardingMode = nil
                onboardingSheetMode = pending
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
                    showingSwitcher = false
                }
            )
            .presentationDetents([.medium, .large])
            .presentationDragIndicator(.visible)
            .presentationBackground(PocketTheme.elevated)
            .onAppear {
                appLock.refreshAvailability()
            }
        }
        .sheet(item: $onboardingSheetMode) { mode in
            ServerOnboardingView(
                mode: mode,
                store: store,
                onComplete: { _ in
                    onboardingSheetMode = nil
                    shellState.loadError = nil
                },
                onCancel: {
                    onboardingSheetMode = nil
                }
            )
        }
        .onOpenURL { url in
            handleDeepLink(url)
        }
        .onChange(of: scenePhase) { _, newPhase in
            switch newPhase {
            case .background:
                flushCookiesToken &+= 1
                appLock.lockIfEnabled()
                didAttemptAutoUnlock = false
            case .inactive:
                flushCookiesToken &+= 1
            case .active:
                appLock.refreshAvailability()
                if appLock.isLocked && !didAttemptAutoUnlock {
                    didAttemptAutoUnlock = true
                    Task { await appLock.unlock() }
                }
            @unknown default:
                break
            }
        }
        .task {
            if appLock.isLocked && !didAttemptAutoUnlock {
                didAttemptAutoUnlock = true
                await appLock.unlock()
            }
        }
    }

    private var keyboardShortcuts: some View {
        Group {
            Button("") { showingSwitcher = true }
                .keyboardShortcut("s", modifiers: [.command, .shift])
            Button("") { reloadToken &+= 1 }
                .keyboardShortcut("r", modifiers: [.command])
        }
        .frame(width: 0, height: 0)
        .opacity(0.001)
        .accessibilityHidden(true)
    }

    private func handleDeepLink(_ url: URL) {
        guard let link = PocketAgentDeepLink.parse(url) else { return }
        switch link {
        case .openSwitcher:
            if store.activeProfile != nil {
                showingSwitcher = true
            }
        case .prefillServer(let urlString, let name):
            if let existing = store.profile(matchingURL: urlString) {
                store.select(id: existing.id)
                showingSwitcher = false
                pendingOnboardingMode = nil
                onboardingSheetMode = nil
            } else if showingSwitcher {
                pendingOnboardingMode = .add(prefillURL: urlString, prefillName: name)
                showingSwitcher = false
            } else {
                onboardingSheetMode = .add(prefillURL: urlString, prefillName: name)
            }
        }
    }
}

/// Compact, draggable edge handle for opening the Server Switcher without
/// introducing a Safari URL bar or placing a full-screen touch overlay above
/// `WKWebView` (container bounds are measured from the background instead).
private struct FloatingShellMenuButton: View {
    let containerSize: CGSize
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
                .foregroundStyle(PocketTheme.text.opacity(0.72))
                .frame(width: buttonSize, height: buttonSize)
                .background(.ultraThinMaterial, in: Circle())
                .overlay(
                    Circle()
                        .stroke(PocketTheme.borderStrong.opacity(0.85), lineWidth: 0.75)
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
