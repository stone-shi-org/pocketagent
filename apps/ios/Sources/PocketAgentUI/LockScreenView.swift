#if canImport(UIKit)
import SwiftUI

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
        .accessibilityIdentifier("lock.screen")
    }
}
#endif
