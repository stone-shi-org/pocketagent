#if canImport(UIKit)
import PocketAgentCore
import SwiftUI

/// Thin progress hairline shown along the top safe area while a page loads.
public struct LoadingProgressBar: View {
    public let progress: Double
    public let isLoading: Bool

    public init(progress: Double, isLoading: Bool) {
        self.progress = progress
        self.isLoading = isLoading
    }

    public var body: some View {
        GeometryReader { geometry in
            if isLoading {
                Rectangle()
                    .fill(PocketTheme.accent)
                    .frame(width: max(geometry.size.width * min(max(progress, 0.08), 1.0), 12), height: 2)
                    .animation(.easeOut(duration: 0.18), value: progress)
            }
        }
        .frame(height: 2)
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}

/// Friendly offline, unreachable, or TLS error overlay with Retry and Switch Server actions.
public struct ConnectionBannerView: View {
    public let failure: HealthProbeFailure
    public let serverName: String
    public let serverURL: String
    public let onRetry: () -> Void
    public let onSwitchServer: () -> Void
    public let onQuickCapture: (() -> Void)?
    public let offlineNotesCount: Int
    public let onOpenOfflineReader: (() -> Void)?

    public init(
        failure: HealthProbeFailure,
        serverName: String,
        serverURL: String,
        onRetry: @escaping () -> Void,
        onSwitchServer: @escaping () -> Void,
        onQuickCapture: (() -> Void)? = nil,
        offlineNotesCount: Int = 0,
        onOpenOfflineReader: (() -> Void)? = nil
    ) {
        self.failure = failure
        self.serverName = serverName
        self.serverURL = serverURL
        self.onRetry = onRetry
        self.onSwitchServer = onSwitchServer
        self.onQuickCapture = onQuickCapture
        self.offlineNotesCount = max(0, offlineNotesCount)
        self.onOpenOfflineReader = onOpenOfflineReader
    }

    public var body: some View {
        ZStack {
            PocketTheme.elevated.opacity(0.97)
                .ignoresSafeArea()

            ScrollView {
                VStack(spacing: 18) {
                    ZStack {
                        Circle()
                            .fill(iconTint.opacity(0.12))
                            .frame(width: 60, height: 60)
                        Image(systemName: iconName)
                            .font(.system(size: 26, weight: .semibold))
                            .foregroundStyle(iconTint)
                    }
                    .accessibilityHidden(true)

                    VStack(spacing: 6) {
                        Text(failure.title)
                            .font(.title3.weight(.semibold))
                            .foregroundStyle(PocketTheme.text)
                            .multilineTextAlignment(.center)
                            .accessibilityIdentifier("connection.errorTitle")

                        Text(failure.message)
                            .font(.subheadline)
                            .foregroundStyle(PocketTheme.textDim)
                            .multilineTextAlignment(.center)
                            .fixedSize(horizontal: false, vertical: true)
                    }

                    VStack(alignment: .leading, spacing: 4) {
                        Text(serverName)
                            .font(.footnote.weight(.semibold))
                            .foregroundStyle(PocketTheme.text)
                        Text(serverURL)
                            .font(.caption.monospaced())
                            .foregroundStyle(PocketTheme.textDim)
                            .textSelection(.enabled)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(12)
                    .background(PocketTheme.elevated, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                            .stroke(PocketTheme.border, lineWidth: 1)
                    )

                    if let guidance = failure.guidance, !guidance.isEmpty {
                        HStack(alignment: .top, spacing: 8) {
                            Image(systemName: "info.circle.fill")
                                .font(.footnote)
                                .foregroundStyle(PocketTheme.warn)
                                .padding(.top, 2)
                            Text(guidance)
                                .font(.footnote)
                                .foregroundStyle(PocketTheme.text)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(12)
                        .background(PocketTheme.warn.opacity(0.08), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    }

                    VStack(spacing: 10) {
                        Button(action: onRetry) {
                            Label("Retry", systemImage: "arrow.clockwise")
                                .font(.body.weight(.semibold))
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 12)
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(PocketTheme.accent)
                        .accessibilityIdentifier("connection.retryButton")

                        if let onOpenOfflineReader {
                            Button(action: onOpenOfflineReader) {
                                Label(
                                    offlineNotesCount > 0
                                        ? "Open Offline Reader (\(offlineNotesCount))"
                                        : "Open Offline Reader",
                                    systemImage: "book.closed"
                                )
                                .font(.body.weight(.medium))
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 12)
                            }
                            .buttonStyle(.bordered)
                            .tint(PocketTheme.accent)
                            .accessibilityIdentifier("connection.offlineReaderButton")
                        }

                        if let onQuickCapture {
                            Button(action: onQuickCapture) {
                                Label("Quick Capture Offline", systemImage: "mic.badge.plus")
                                    .font(.body.weight(.medium))
                                    .frame(maxWidth: .infinity)
                                    .padding(.vertical, 12)
                            }
                            .buttonStyle(.bordered)
                            .tint(PocketTheme.accent)
                            .accessibilityIdentifier("connection.quickCaptureButton")
                        }

                        Button(action: onSwitchServer) {
                            Label("Switch Server", systemImage: "server.rack")
                                .font(.body.weight(.medium))
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 12)
                        }
                        .buttonStyle(.bordered)
                        .tint(PocketTheme.text)
                        .accessibilityIdentifier("connection.switchServerButton")
                    }
                }
                .padding(24)
                .frame(maxWidth: 440)
                .background(PocketTheme.background, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 18, style: .continuous)
                        .stroke(PocketTheme.border, lineWidth: 1)
                )
                .shadow(color: .black.opacity(0.06), radius: 18, x: 0, y: 8)
                .padding(.horizontal, 20)
                .padding(.vertical, 40)
                .frame(maxWidth: .infinity)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("connection.banner")
    }

    private var iconName: String {
        switch failure.kind {
        case .offline:
            return "wifi.slash"
        case .tlsError, .atsBlocked:
            return "lock.trianglebadge.exclamationmark.fill"
        case .timeout:
            return "clock.badge.exclamationmark"
        default:
            return "exclamationmark.triangle.fill"
        }
    }

    private var iconTint: Color {
        switch failure.kind {
        case .tlsError, .atsBlocked, .httpStatus:
            return PocketTheme.danger
        default:
            return PocketTheme.warn
        }
    }
}
#endif
