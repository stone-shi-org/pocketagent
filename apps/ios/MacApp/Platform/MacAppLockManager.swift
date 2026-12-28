#if os(macOS)
import AppKit
import Combine
import CoreGraphics
import Foundation
import LocalAuthentication
import PocketAgentCore
import SwiftUI

/// Thread-safe mirror of `MacAppLockManager.isLocked` so background async pipelines
/// (such as `MeetingRecorderUploader`) can dynamically re-check App Lock before every
/// audio chunk transcode, upload, Notes ingest part, and optional follow-up prompt (PA-425).
public final class MacAppLockRuntimeTracker: HeadlessAppLockChecker, @unchecked Sendable {
    public static let shared = MacAppLockRuntimeTracker()

    private let lock = NSLock()
    private var lockedState: Bool

    public init(initialLocked: Bool = UserDefaults.standard.bool(forKey: MacAppLockManager.enabledDefaultsKey)) {
        self.lockedState = initialLocked
    }

    public func setLocked(_ locked: Bool) {
        lock.lock()
        lockedState = locked
        lock.unlock()
    }

    public func isLockedForHeadlessExecution() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return lockedState
    }
}

/// Optional Touch ID / macOS account password App Lock manager backed by `LAContext`
/// and `AppLockPolicy` (PA-417).
///
/// Security invariants:
/// - Fail-closed on launch: when enabled in `UserDefaults`, `isLocked` starts `true`.
/// - Both enabling and disabling require fresh device-owner authentication
///   (`AppLockPolicy.authenticationRequirement` / `resolveToggle`).
/// - Automatically locks on display sleep (`NSWorkspace.screensDidSleepNotification`),
///   system sleep (`NSWorkspace.willSleepNotification`), fast user switch / session
///   resign (`NSWorkspace.sessionDidResignActiveNotification`), macOS screen lock
///   (`com.apple.screenIsLocked`), and configurable HID inactivity timeout (zero
///   Accessibility permission required).
/// - Fires `onLockStateChanged` synchronously when transitioning so `MacAppState`
///   immediately wipes all memory-only stores, dismisses panels, redacts window
///   titles, and releases Keep-Awake assertions.
@MainActor
public final class MacAppLockManager: ObservableObject {
    public nonisolated static let enabledDefaultsKey = "com.shifamily.pocketagent.macos.appLock.enabled"
    public nonisolated static let lockStateDidChangeNotification = Notification.Name(
        "com.shifamily.pocketagent.macos.appLockDidChange"
    )
    public nonisolated static let isLockedUserInfoKey = "isLocked"

    @Published public private(set) var isEnabled: Bool
    @Published public private(set) var isLocked: Bool
    @Published public private(set) var isAuthenticating = false
    @Published public private(set) var lastErrorMessage: String?
    @Published public private(set) var biometryDisplayName: String = "Account Password"
    @Published public private(set) var biometrySystemImage: String = "lock.fill"
    @Published public private(set) var isDeviceAuthenticationAvailable: Bool = false
    @Published public private(set) var idleTimeout: MacAppLockIdleTimeout
    @Published public private(set) var lockOnDisplaySleep: Bool

    /// Invoked whenever `isLocked` changes (`true` = locked, `false` = unlocked).
    public var onLockStateChanged: ((Bool) -> Void)?
    /// Invoked whenever either `isEnabled` or `isLocked` mutates so `MacAppState`
    /// mirrors App Lock state into `SharedAppLockStateStore` immediately (PA-428).
    public var onLockConfigurationChanged: ((Bool, Bool) -> Void)?

    private let defaults: UserDefaults
    private let preferencesStore: MacAppLockPreferencesStore
    private var activeContext: LAContext?
    nonisolated(unsafe) private var workspaceObservers: [NSObjectProtocol] = []
    nonisolated(unsafe) private var distributedObservers: [NSObjectProtocol] = []
    nonisolated(unsafe) private var idleMonitorTask: Task<Void, Never>?

    public init(
        defaults: UserDefaults = .standard,
        preferencesStore: MacAppLockPreferencesStore = MacAppLockPreferencesStore()
    ) {
        self.defaults = defaults
        self.preferencesStore = preferencesStore
        let enabled = defaults.bool(forKey: Self.enabledDefaultsKey)
        self.isEnabled = enabled
        self.isLocked = enabled
        MacAppLockRuntimeTracker.shared.setLocked(enabled)
        self.idleTimeout = preferencesStore.loadIdleTimeout(from: defaults)
        self.lockOnDisplaySleep = preferencesStore.loadLockOnDisplaySleep(from: defaults)
        refreshAvailability()
        installSystemObservers()
        restartIdleMonitorIfNeeded()
    }

    deinit {
        idleMonitorTask?.cancel()
        let wsCenter = NSWorkspace.shared.notificationCenter
        for token in workspaceObservers {
            wsCenter.removeObserver(token)
        }
        let distCenter = DistributedNotificationCenter.default()
        for token in distributedObservers {
            distCenter.removeObserver(token)
        }
    }

    public func refreshAvailability() {
        let context = LAContext()
        var bioError: NSError?
        if context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &bioError) {
            isDeviceAuthenticationAvailable = true
            switch context.biometryType {
            case .touchID:
                biometryDisplayName = "Touch ID"
                biometrySystemImage = "touchid"
            case .faceID:
                biometryDisplayName = "Face ID"
                biometrySystemImage = "faceid"
            case .opticID:
                biometryDisplayName = "Optic ID"
                biometrySystemImage = "opticid"
            case .none:
                biometryDisplayName = "Account Password"
                biometrySystemImage = "lock.fill"
            @unknown default:
                biometryDisplayName = "Biometrics"
                biometrySystemImage = "lock.fill"
            }
            return
        }

        var authError: NSError?
        isDeviceAuthenticationAvailable = context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &authError)
        biometryDisplayName = "Account Password"
        biometrySystemImage = "lock.fill"
    }

    public func setIdleTimeout(_ timeout: MacAppLockIdleTimeout) {
        guard !isLocked else { return }
        idleTimeout = timeout
        preferencesStore.saveIdleTimeout(timeout, to: defaults)
        restartIdleMonitorIfNeeded()
    }

    public func setLockOnDisplaySleep(_ enabled: Bool) {
        guard !isLocked else { return }
        lockOnDisplaySleep = enabled
        preferencesStore.saveLockOnDisplaySleep(enabled, to: defaults)
    }

    /// Immediately locks the app whenever App Lock is enabled and invalidates any
    /// in-flight `LAContext` so an unfinished toggle/unlock prompt cannot complete.
    public func lockIfEnabled() {
        guard AppLockPolicy.shouldLockOnBackground(isEnabled: isEnabled) else { return }
        activeContext?.invalidate()
        activeContext = nil
        lastErrorMessage = nil
        let wasLocked = isLocked
        isLocked = true
        MacAppLockRuntimeTracker.shared.setLocked(true)
        idleMonitorTask?.cancel()
        idleMonitorTask = nil
        if !wasLocked {
            emitLockStateChanged(true)
        }
    }

    public func unlock() async {
        guard isLocked, !isAuthenticating else { return }
        let context = LAContext()
        var availabilityError: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &availabilityError) else {
            lastErrorMessage = availabilityError?.localizedDescription
                ?? "Configure Touch ID or a macOS account password in System Settings to unlock."
            return
        }

        isAuthenticating = true
        activeContext = context
        lastErrorMessage = nil
        defer {
            if activeContext === context {
                activeContext = nil
            }
            isAuthenticating = false
        }

        do {
            let success = try await context.evaluatePolicy(
                .deviceOwnerAuthentication,
                localizedReason: "unlock PocketAgent to access your saved servers and sessions"
            )
            if success, activeContext === context, isLocked {
                isLocked = false
                MacAppLockRuntimeTracker.shared.setLocked(false)
                lastErrorMessage = nil
                restartIdleMonitorIfNeeded()
                emitLockStateChanged(false)
            }
        } catch let error as LAError {
            switch error.code {
            case .userCancel, .systemCancel, .appCancel, .invalidContext:
                lastErrorMessage = nil
            default:
                lastErrorMessage = error.localizedDescription
            }
        } catch {
            lastErrorMessage = error.localizedDescription
        }
    }

    /// Toggles App Lock. Both enabling and disabling require fresh device-owner
    /// authentication, and attempts while locked or authenticating are refused.
    @discardableResult
    public func setEnabled(_ enabled: Bool) async -> Bool {
        lastErrorMessage = nil
        let currentState = AppLockState(isEnabled: isEnabled, isLocked: isLocked)

        if AppLockPolicy.authenticationRequirement(currentEnabled: isEnabled, requestedEnabled: enabled) == .noChange {
            return !isLocked
        }

        guard AppLockPolicy.shouldAllowToggleAttempt(
            state: currentState,
            requestedEnabled: enabled,
            isAuthenticating: isAuthenticating
        ) else {
            objectWillChange.send()
            return false
        }

        let context = LAContext()
        var availabilityError: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &availabilityError) else {
            lastErrorMessage = availabilityError?.localizedDescription
                ?? "Touch ID or a macOS account password is required to change App Lock."
            objectWillChange.send()
            return false
        }

        let reason = enabled
            ? "require \(biometryDisplayName) when opening PocketAgent"
            : "turn off \(biometryDisplayName) lock for PocketAgent"

        isAuthenticating = true
        activeContext = context
        defer {
            if activeContext === context {
                activeContext = nil
            }
            isAuthenticating = false
        }

        do {
            let verified = try await context.evaluatePolicy(
                .deviceOwnerAuthentication,
                localizedReason: reason
            )
            let stateAfterAuth = AppLockState(isEnabled: isEnabled, isLocked: isLocked)
            let nextState = AppLockPolicy.resolveToggle(
                stateAfterAuth: stateAfterAuth,
                requestedEnabled: enabled,
                authenticationSucceeded: verified && activeContext === context
            )
            if nextState.isEnabled != isEnabled {
                isEnabled = nextState.isEnabled
                isLocked = nextState.isLocked
                MacAppLockRuntimeTracker.shared.setLocked(nextState.isLocked)
                defaults.set(nextState.isEnabled, forKey: Self.enabledDefaultsKey)
                restartIdleMonitorIfNeeded()
                onLockConfigurationChanged?(nextState.isEnabled, nextState.isLocked)
                return true
            }
            objectWillChange.send()
            return false
        } catch let error as LAError {
            if error.code != .userCancel
                && error.code != .systemCancel
                && error.code != .appCancel
                && error.code != .invalidContext {
                lastErrorMessage = error.localizedDescription
            }
            objectWillChange.send()
            return false
        } catch {
            lastErrorMessage = error.localizedDescription
            objectWillChange.send()
            return false
        }
    }

    private func emitLockStateChanged(_ locked: Bool) {
        onLockConfigurationChanged?(isEnabled, locked)
        onLockStateChanged?(locked)
        NotificationCenter.default.post(
            name: Self.lockStateDidChangeNotification,
            object: self,
            userInfo: [Self.isLockedUserInfoKey: locked]
        )
    }

    private func installSystemObservers() {
        let wsCenter = NSWorkspace.shared.notificationCenter
        let displaySleepNames: [Notification.Name] = [
            NSWorkspace.screensDidSleepNotification,
            NSWorkspace.willSleepNotification,
            NSWorkspace.sessionDidResignActiveNotification,
        ]
        for name in displaySleepNames {
            let requiresDisplaySleepPref = (name == NSWorkspace.screensDidSleepNotification)
            let token = wsCenter.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                Task { @MainActor [weak self] in
                    guard let self else { return }
                    if requiresDisplaySleepPref && !self.lockOnDisplaySleep {
                        return
                    }
                    self.lockIfEnabled()
                }
            }
            workspaceObservers.append(token)
        }

        let distCenter = DistributedNotificationCenter.default()
        let screenLockToken = distCenter.addObserver(
            forName: Notification.Name("com.apple.screenIsLocked"),
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.lockIfEnabled()
            }
        }
        distributedObservers.append(screenLockToken)
    }

    private func restartIdleMonitorIfNeeded() {
        idleMonitorTask?.cancel()
        idleMonitorTask = nil
        guard isEnabled, !isLocked, idleTimeout != .never else { return }
        idleMonitorTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(10))
                guard !Task.isCancelled, let self else { return }
                guard self.isEnabled, !self.isLocked, self.idleTimeout != .never else { return }
                let idleSeconds = Self.currentSystemIdleSeconds()
                if MacAppLockIdleEvaluator.shouldLock(
                    isEnabled: self.isEnabled,
                    isLocked: self.isLocked,
                    timeout: self.idleTimeout,
                    idleSeconds: idleSeconds
                ) {
                    self.lockIfEnabled()
                    return
                }
            }
        }
    }

    /// Queries the combined macOS HID idle duration without requiring Accessibility permission.
    private static func currentSystemIdleSeconds() -> TimeInterval {
        guard let anyInput = CGEventType(rawValue: ~0) else { return 0 }
        return CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: anyInput)
    }
}

/// Opaque lock-screen shield hiding all window or settings content while App Lock is active.
public struct MacLockScreenView: View {
    @ObservedObject public var appLock: MacAppLockManager
    public var compact: Bool = false

    public init(appLock: MacAppLockManager, compact: Bool = false) {
        self.appLock = appLock
        self.compact = compact
    }

    public var body: some View {
        ZStack {
            Color(nsColor: .windowBackgroundColor)
                .ignoresSafeArea()

            VStack(spacing: compact ? 12 : 18) {
                Image(systemName: "lock.shield.fill")
                    .font(.system(size: compact ? 30 : 44, weight: .semibold))
                    .foregroundStyle(.secondary)

                VStack(spacing: 4) {
                    Text("PocketAgent is Locked")
                        .font(compact ? .headline : .title2.weight(.semibold))
                    Text("Authenticate with \(appLock.biometryDisplayName) or your macOS account password to continue.")
                        .font(compact ? .caption : .subheadline)
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                        .frame(maxWidth: compact ? 260 : 340)
                }

                if let error = appLock.lastErrorMessage, !error.isEmpty {
                    Text(error)
                        .font(.caption)
                        .foregroundStyle(.red)
                        .multilineTextAlignment(.center)
                        .frame(maxWidth: compact ? 260 : 340)
                }

                Button {
                    Task { @MainActor in
                        await appLock.unlock()
                    }
                } label: {
                    HStack(spacing: 6) {
                        if appLock.isAuthenticating {
                            ProgressView()
                                .controlSize(.small)
                        } else {
                            Image(systemName: appLock.biometrySystemImage)
                        }
                        Text("Unlock with \(appLock.biometryDisplayName)")
                    }
                    .padding(.horizontal, compact ? 10 : 16)
                    .padding(.vertical, compact ? 4 : 6)
                }
                .buttonStyle(.borderedProminent)
                .keyboardShortcut(.defaultAction)
                .disabled(appLock.isAuthenticating)
            }
            .padding(compact ? 18 : 32)
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("PocketAgent is Locked")
    }
}
#endif
