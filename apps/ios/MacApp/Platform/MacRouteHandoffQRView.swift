#if os(macOS)
import AppKit
import CoreImage
import CoreImage.CIFilterBuiltins
import PocketAgentCore
import SwiftUI

/// Cross-device zero-secret route handoff QR sheet for `PocketAgentMac` (PA-417).
///
/// Encodes strictly `pocketagent://handoff?url=<origin>&route=<#/...>` (never tokens,
/// cookies, prompts, transcripts, or diffs). Strictly denied and auto-dismissed while
/// App Lock is active (`AppLockPolicy.allowsRouteHandoffQR`).
public struct MacRouteHandoffQRView: View {
    @ObservedObject public var appState: MacAppState
    public let payload: RouteHandoffQRPayload
    public let serverName: String
    public let colorBadge: HostColorBadgeInfo?
    public let onDismiss: () -> Void

    @State private var copiedURI = false

    public init(
        appState: MacAppState,
        payload: RouteHandoffQRPayload,
        serverName: String,
        colorBadge: HostColorBadgeInfo? = nil,
        onDismiss: @escaping () -> Void
    ) {
        self.appState = appState
        self.payload = payload
        self.serverName = serverName
        self.colorBadge = colorBadge
        self.onDismiss = onDismiss
    }

    private var isAllowed: Bool {
        AppLockPolicy.allowsRouteHandoffQR(isLocked: appState.isLocked)
    }

    public var body: some View {
        VStack(spacing: 16) {
            HStack {
                Label("Share View as QR", systemImage: "qrcode")
                    .font(.headline)
                Spacer()
                Button("Done", action: onDismiss)
                    .keyboardShortcut(.escape, modifiers: [])
            }

            if !isAllowed {
                VStack(spacing: 10) {
                    Image(systemName: "lock.fill")
                        .font(.title)
                        .foregroundStyle(.secondary)
                    Text("Unlock PocketAgent to share a route QR.")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, minHeight: 240)
            } else {
                VStack(spacing: 12) {
                    if let qrImage = Self.generateQRImage(from: payload.uriString) {
                        Image(nsImage: qrImage)
                            .interpolation(.none)
                            .resizable()
                            .scaledToFit()
                            .frame(width: 210, height: 210)
                            .padding(14)
                            .background(Color.white, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: 14, style: .continuous)
                                    .stroke(Color.secondary.opacity(0.2), lineWidth: 1)
                            )
                            .accessibilityLabel("Route handoff QR code for \(serverName)")
                    } else {
                        Text("QR code preview unavailable.")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .frame(width: 210, height: 210)
                    }

                    HStack(spacing: 8) {
                        Text(serverName)
                            .font(.subheadline.weight(.semibold))
                        if let colorBadge {
                            MacHostColorBadgePill(badge: colorBadge, compact: true)
                        }
                    }

                    Text("Scan on your iPhone or iPad to open this exact view on another signed-in device.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                }

                VStack(alignment: .leading, spacing: 8) {
                    Label("Zero secrets encoded", systemImage: "checkmark.shield.fill")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.green)

                    VStack(alignment: .leading, spacing: 2) {
                        Text("SERVER ORIGIN")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(.secondary)
                        Text(payload.normalizedOriginString)
                            .font(.caption.monospaced())
                            .textSelection(.enabled)
                    }

                    Divider()

                    VStack(alignment: .leading, spacing: 2) {
                        Text("OPAQUE ROUTE")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(.secondary)
                        Text(payload.hashRoute)
                            .font(.caption.monospaced())
                            .textSelection(.enabled)
                    }

                    Text("Contains only the server origin and opaque route — never auth tokens, cookies, prompts, transcripts, or diffs.")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
                .padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(.quaternary.opacity(0.45), in: RoundedRectangle(cornerRadius: 10))

                Button {
                    guard AppLockPolicy.allowsRouteHandoffQR(isLocked: appState.isLocked) else { return }
                    let pb = NSPasteboard.general
                    pb.clearContents()
                    pb.setString(payload.uriString, forType: .string)
                    copiedURI = true
                    Task { @MainActor in
                        try? await Task.sleep(for: .seconds(1.5))
                        copiedURI = false
                    }
                } label: {
                    Label(
                        copiedURI ? "Handoff Link Copied" : "Copy Handoff Link",
                        systemImage: copiedURI ? "checkmark" : "doc.on.doc"
                    )
                    .frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .disabled(!isAllowed)
            }
        }
        .padding(18)
        .frame(width: 400)
        .onAppear {
            if !isAllowed {
                onDismiss()
            }
        }
        .onChange(of: appState.isLocked) { _, locked in
            if locked {
                onDismiss()
            }
        }
        .onChange(of: appState.memoryWipeSequence) { _, _ in
            onDismiss()
        }
    }

    private static func generateQRImage(from text: String) -> NSImage? {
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
        return NSImage(cgImage: cgImage, size: NSSize(width: scaled.extent.width, height: scaled.extent.height))
    }
}
#endif
