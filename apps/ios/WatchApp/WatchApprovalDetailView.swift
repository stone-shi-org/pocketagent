import PocketAgentWatchCore
import SwiftUI

/// Explicit wrist confirmation screen for a single pending approval.
///
/// Safety invariants:
/// - Displays ONLY generic fixed agent labels (`Coding Agent` / `Pocket Agent`),
///   sanitized `hostLabel`, and short opaque ID tag — never shell commands or paths.
/// - Requires explicit human tap (or watchOS 11+ double-tap primary action on the
///   explicit **Allow** button) — NEVER auto-approves and NEVER times out into Allow.
/// - Proxies the decision over `WatchConnectivity` to the iPhone, which enforces
///   App Lock fail-closed, nonce replay protection, pending-set validation, and
///   `serverId`-bound resolution.
struct WatchApprovalDetailView: View {
    let card: WatchPendingApprovalCard
    @ObservedObject var sessionManager: WatchSessionManager

    @State private var isSubmitting = false
    @State private var response: WatchApprovalDecisionResponse?

    private var isResolvedOrTerminal: Bool {
        guard let response else { return false }
        return response.status.clearsPendingCardLocally || response.status == .duplicate
    }

    private var canInteract: Bool {
        !isSubmitting && !isResolvedOrTerminal && !sessionManager.state.summary.reachability.isRestricted
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 6) {
                    Image(systemName: card.agentKind.systemImage)
                        .foregroundStyle(.orange)
                    Text(card.agentKind.displayLabel)
                        .font(.headline)
                        .lineLimit(2)
                }

                VStack(alignment: .leading, spacing: 2) {
                    Text(card.hostLabel)
                        .font(.caption.weight(.medium))
                    Text("Approval \(card.shortOpaqueTag)")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .monospaced()
                }

                Text("Review details on iPhone if unsure. Decisions are never auto-approved.")
                    .font(.caption2)
                    .foregroundStyle(.secondary)

                if let response {
                    responseBanner(response)
                }

                if isSubmitting {
                    HStack {
                        Spacer()
                        ProgressView("Sending…")
                        Spacer()
                    }
                    .padding(.vertical, 6)
                } else if !isResolvedOrTerminal {
                    VStack(spacing: 8) {
                        Button {
                            submit(.allow)
                        } label: {
                            Label("Allow", systemImage: "checkmark.circle.fill")
                                .frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(.green)
                        .disabled(!canInteract)
                        .modifier(WatchDoubleTapPrimaryActionModifier(enabled: canInteract))
                        .accessibilityIdentifier("watch.approval.allowButton")

                        Button(role: .destructive) {
                            submit(.deny)
                        } label: {
                            Label("Deny", systemImage: "xmark.circle.fill")
                                .frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.borderedProminent)
                        .disabled(!canInteract)
                        .accessibilityIdentifier("watch.approval.denyButton")
                    }
                }
            }
            .padding(.horizontal, 4)
        }
        .navigationTitle("Approval")
        .onAppear {
            if let existing = sessionManager.state.approvalResponsesByID[card.approvalId] {
                response = existing
            }
        }
    }

    @ViewBuilder
    private func responseBanner(_ result: WatchApprovalDecisionResponse) -> some View {
        HStack(spacing: 6) {
            Image(systemName: result.status.isSuccess ? "checkmark.seal.fill" : "exclamationmark.triangle.fill")
                .foregroundStyle(result.status.isSuccess ? .green : .orange)
            Text(result.message)
                .font(.caption2.weight(.medium))
        }
        .padding(8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.secondary.opacity(0.18), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    }

    private func submit(_ decision: WatchApprovalDecision) {
        guard canInteract else { return }
        isSubmitting = true
        Task {
            let result = await sessionManager.submitApprovalDecision(
                approvalID: card.approvalId,
                decision: decision
            )
            isSubmitting = false
            response = result
        }
    }
}

/// Applies Apple Watch double-tap (`handGestureShortcut(.primaryAction)`) on
/// watchOS 11+ strictly to the explicit Allow confirmation button when interactive.
private struct WatchDoubleTapPrimaryActionModifier: ViewModifier {
    let enabled: Bool

    func body(content: Content) -> some View {
        #if os(watchOS)
        if #available(watchOS 11.0, *), enabled {
            content.handGestureShortcut(.primaryAction)
        } else {
            content
        }
        #else
        content
        #endif
    }
}
