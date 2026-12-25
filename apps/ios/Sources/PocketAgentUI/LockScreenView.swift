#if canImport(UIKit)
import PocketAgentCore
import SwiftUI
import UIKit

/// Full-screen shield shown when optional Face ID / Touch ID App Lock is active.
public struct LockScreenView: View {
    @ObservedObject public var appLock: AppLockManager

    public init(appLock: AppLockManager) {
        self.appLock = appLock
    }

    public var body: some View {
        ZStack {
            PocketTheme.background
                .ignoresSafeArea()

            VStack(spacing: 20) {
                PocketAgentBrandMark(size: 68)

                VStack(spacing: 6) {
                    Text("PocketAgent is Locked")
                        .font(.title2.weight(.semibold))
                        .foregroundStyle(PocketTheme.text)
                    Text("Authenticate to view your servers and sessions.")
                        .font(.subheadline)
                        .foregroundStyle(PocketTheme.textDim)
                        .multilineTextAlignment(.center)
                }

                if let error = appLock.lastErrorMessage {
                    Text(error)
                        .font(.footnote)
                        .foregroundStyle(PocketTheme.danger)
                        .multilineTextAlignment(.center)
                        .padding(.horizontal, 24)
                }

                Button {
                    Task { await appLock.unlock() }
                } label: {
                    HStack(spacing: 8) {
                        if appLock.isAuthenticating {
                            ProgressView()
                                .controlSize(.small)
                                .tint(.white)
                        } else {
                            Image(systemName: appLock.biometrySystemImage)
                        }
                        Text("Unlock with \(appLock.biometryDisplayName)")
                            .font(.body.weight(.semibold))
                    }
                    .padding(.horizontal, 24)
                    .padding(.vertical, 12)
                }
                .buttonStyle(.borderedProminent)
                .tint(PocketTheme.accent)
                .disabled(appLock.isAuthenticating)
                .accessibilityIdentifier("lock.unlockButton")
            }
            .padding(32)
        }
        .accessibilityElement(children: .contain)
        .accessibilityAddTraits(.isModal)
        .accessibilityIdentifier("lock.screen")
    }
}

/// Presents `LockScreenView` in a dedicated `UIWindow` scoped to the host scene
/// at `.alert + 1` so it renders above all SwiftUI sheets, UIKit modals,
/// breakout web sheets, `SFSafariViewController`, and alerts while still letting
/// `LocalAuthentication`'s system prompt appear above it.
struct SceneLockWindowHost: UIViewRepresentable {
    let appLock: AppLockManager
    let isLocked: Bool
    let onWindowOverlayChanged: (Bool) -> Void

    @MainActor
    final class Coordinator {
        var lockWindow: UIWindow?
        var isOverlayActive = false
        var appLock: AppLockManager
        var isLocked: Bool
        var onWindowOverlayChanged: (Bool) -> Void

        init(appLock: AppLockManager, isLocked: Bool, onWindowOverlayChanged: @escaping (Bool) -> Void) {
            self.appLock = appLock
            self.isLocked = isLocked
            self.onWindowOverlayChanged = onWindowOverlayChanged
        }

        @MainActor
        func sync(hostView: UIView) {
            guard isLocked, let scene = hostView.window?.windowScene else {
                hide(restoringKeyWindow: hostView.window)
                return
            }

            // PA-350: Immediately redact Stage Manager / App Switcher scene metadata
            // while App Lock is active so locked snapshots never leak session or note titles.
            scene.title = WindowTitleConstants.defaultTitle
            scene.subtitle = ""

            if let existing = lockWindow, existing.windowScene === scene {
                existing.isHidden = false
                existing.makeKeyAndVisible()
                existing.rootViewController?.becomeFirstResponder()
                setOverlayActive(true)
                return
            }

            hide(restoringKeyWindow: nil)

            let window = UIWindow(windowScene: scene)
            window.windowLevel = .alert + 1
            window.backgroundColor = .white
            window.overrideUserInterfaceStyle = .light
            window.accessibilityViewIsModal = true

            let host = LockScreenHostingController(rootView: LockScreenView(appLock: appLock))
            window.rootViewController = host
            window.makeKeyAndVisible()
            host.becomeFirstResponder()
            lockWindow = window
            setOverlayActive(true)
        }

        @MainActor
        func hide(restoringKeyWindow: UIWindow?) {
            if let existing = lockWindow {
                existing.isHidden = true
                existing.rootViewController = nil
                lockWindow = nil
                if let restoringKeyWindow, !restoringKeyWindow.isHidden {
                    restoringKeyWindow.makeKey()
                }
            }
            setOverlayActive(false)
        }

        @MainActor
        private func setOverlayActive(_ active: Bool) {
            guard isOverlayActive != active else { return }
            isOverlayActive = active
            let callback = onWindowOverlayChanged
            Task { @MainActor in
                callback(active)
            }
        }
    }

    final class AnchorView: UIView {
        var onWindowChanged: (@MainActor (UIView) -> Void)?

        override func didMoveToWindow() {
            super.didMoveToWindow()
            onWindowChanged?(self)
        }
    }

    func makeCoordinator() -> Coordinator {
        Coordinator(
            appLock: appLock,
            isLocked: isLocked,
            onWindowOverlayChanged: onWindowOverlayChanged
        )
    }

    func makeUIView(context: Context) -> AnchorView {
        let view = AnchorView(frame: .zero)
        view.isHidden = true
        view.isUserInteractionEnabled = false
        let coordinator = context.coordinator
        view.onWindowChanged = { [weak coordinator] hostView in
            coordinator?.sync(hostView: hostView)
        }
        return view
    }

    func updateUIView(_ uiView: AnchorView, context: Context) {
        context.coordinator.appLock = appLock
        context.coordinator.isLocked = isLocked
        context.coordinator.onWindowOverlayChanged = onWindowOverlayChanged
        context.coordinator.sync(hostView: uiView)
    }

    static func dismantleUIView(_ uiView: AnchorView, coordinator: Coordinator) {
        uiView.onWindowChanged = nil
        coordinator.hide(restoringKeyWindow: uiView.window)
    }
}

/// Captures first responder while locked with an empty `keyCommands` list so
/// hardware keyboard shortcuts cannot fall through to the underlying `WKWebView`.
@MainActor
private final class LockScreenHostingController: UIHostingController<LockScreenView> {
    override var canBecomeFirstResponder: Bool { true }
    override var keyCommands: [UIKeyCommand]? { [] }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .white
        view.accessibilityViewIsModal = true
    }
}
#endif
