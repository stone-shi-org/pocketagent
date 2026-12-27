#if canImport(UIKit)
import PocketAgentCore
import SwiftUI
import UIKit
#if canImport(CoreImage)
import CoreImage
import CoreImage.CIFilterBuiltins
#endif

/// Cross-device zero-secret route handoff QR sheet (PA-397).
///
/// Renders a crisp QR code encoding strictly `pocketagent://handoff?url=<origin>&route=<#/...>`
/// (server origin + opaque route only — never tokens, cookies, prompts, or secrets).
/// Strictly dismissed and unreadable while App Lock is active.
public struct RouteHandoffQRView: View {
    @ObservedObject public var appLock: AppLockManager
    public let payload: RouteHandoffQRPayload
    public let serverName: String
    public let colorBadge: HostColorBadgeInfo?
    public let onDismiss: () -> Void

    @State private var copiedURI = false

    public init(
        appLock: AppLockManager,
        payload: RouteHandoffQRPayload,
        serverName: String,
        colorBadge: HostColorBadgeInfo? = nil,
        onDismiss: @escaping () -> Void
    ) {
        self.appLock = appLock
        self.payload = payload
        self.serverName = serverName
        self.colorBadge = colorBadge
        self.onDismiss = onDismiss
    }

    public var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 18) {
                    if appLock.isLocked {
                        VStack(spacing: 12) {
                            Image(systemName: "lock.fill")
                                .font(.title)
                                .foregroundStyle(PocketTheme.textDim)
                            Text("Unlock PocketAgent to share a route QR.")
                                .font(.subheadline)
                                .foregroundStyle(PocketTheme.textDim)
                        }
                        .padding(.vertical, 48)
                    } else {
                        qrCardView
                        routeMetadataCard
                        copyLinkButton
                    }
                }
                .frame(maxWidth: 420)
                .padding(20)
                .frame(maxWidth: .infinity)
            }
            .background(PocketTheme.elevated.ignoresSafeArea())
            .navigationTitle("Share View as QR")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done", action: onDismiss)
                        .fontWeight(.semibold)
                        .accessibilityIdentifier("routeHandoffQR.doneButton")
                }
            }
        }
        .preferredColorScheme(.light)
        .accessibilityIdentifier("routeHandoffQR.sheet")
        .onChange(of: appLock.isLocked) { _, locked in
            if locked {
                onDismiss()
            }
        }
    }

    private var qrCardView: some View {
        VStack(spacing: 14) {
            if let qrImage = Self.generateQRImage(from: payload.uriString) {
                Image(uiImage: qrImage)
                    .interpolation(.none)
                    .resizable()
                    .scaledToFit()
                    .frame(width: 220, height: 220)
                    .padding(16)
                    .background(Color.white, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 16, style: .continuous)
                            .stroke(PocketTheme.border, lineWidth: 1)
                    )
                    .accessibilityLabel("Route handoff QR code for \(serverName)")
                    .accessibilityIdentifier("routeHandoffQR.image")
            } else {
                VStack(spacing: 8) {
                    Image(systemName: "qrcode")
                        .font(.largeTitle)
                        .foregroundStyle(PocketTheme.textDim)
                    Text("QR code preview unavailable.")
                        .font(.caption)
                        .foregroundStyle(PocketTheme.textDim)
                }
                .frame(width: 220, height: 220)
                .background(Color.white, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            }

            VStack(spacing: 6) {
                HStack(spacing: 8) {
                    Text(serverName)
                        .font(.headline)
                        .foregroundStyle(PocketTheme.text)
                    if let colorBadge {
                        HostColorBadgePill(badge: colorBadge, compact: true)
                    }
                }
                Text("Scan with your iPhone or iPad camera to open this exact view on another signed-in device.")
                    .font(.caption)
                    .foregroundStyle(PocketTheme.textDim)
                    .multilineTextAlignment(.center)
            }
        }
        .padding(18)
        .frame(maxWidth: .infinity)
        .background(PocketTheme.background, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 18, style: .continuous)
                .stroke(PocketTheme.border, lineWidth: 1)
        )
    }

    private var routeMetadataCard: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                Image(systemName: "checkmark.shield.fill")
                    .font(.caption)
                    .foregroundStyle(PocketTheme.ok)
                Text("Zero secrets encoded")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(PocketTheme.ok)
            }

            VStack(alignment: .leading, spacing: 4) {
                Text("SERVER ORIGIN")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(PocketTheme.textDim)
                Text(payload.normalizedOriginString)
                    .font(.caption.monospaced())
                    .foregroundStyle(PocketTheme.text)
                    .textSelection(.enabled)
            }

            Divider()

            VStack(alignment: .leading, spacing: 4) {
                Text("OPAQUE ROUTE")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(PocketTheme.textDim)
                Text(payload.hashRoute)
                    .font(.caption.monospaced())
                    .foregroundStyle(PocketTheme.text)
                    .textSelection(.enabled)
                    .accessibilityIdentifier("routeHandoffQR.routeLabel")
            }

            Text("Contains only the server origin and opaque route — never auth tokens, cookies, prompts, transcripts, or diffs.")
                .font(.caption2)
                .foregroundStyle(PocketTheme.textDim)
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(PocketTheme.background, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .stroke(PocketTheme.border, lineWidth: 1)
        )
    }

    private var copyLinkButton: some View {
        Button {
            guard AppLockPolicy.allowsRouteHandoffQR(isLocked: appLock.isLocked) else { return }
            UIPasteboard.general.string = payload.uriString
            HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
            copiedURI = true
            Task {
                try? await Task.sleep(nanoseconds: 1_500_000_000)
                copiedURI = false
            }
        } label: {
            Label(
                copiedURI ? "Handoff Link Copied" : "Copy Handoff Link",
                systemImage: copiedURI ? "checkmark" : "doc.on.doc"
            )
            .font(.body.weight(.semibold))
            .frame(maxWidth: .infinity)
            .padding(.vertical, 10)
        }
        .buttonStyle(.borderedProminent)
        .tint(copiedURI ? PocketTheme.ok : PocketTheme.accent)
        .disabled(appLock.isLocked)
        .accessibilityIdentifier("routeHandoffQR.copyLinkButton")
    }

    private static func generateQRImage(from text: String) -> UIImage? {
        #if canImport(CoreImage)
        guard let data = text.data(using: .utf8) else { return nil }
        let filter = CIFilter.qrCodeGenerator()
        filter.message = data
        filter.correctionLevel = "M"
        guard let outputImage = filter.outputImage else { return nil }
        let scaled = outputImage.transformed(by: CGAffineTransform(scaleX: 10, y: 10))
        let context = CIContext()
        guard let cgImage = context.createCGImage(scaled, from: scaled.extent) else {
            return nil
        }
        return UIImage(cgImage: cgImage)
        #else
        return nil
        #endif
    }
}
#endif
