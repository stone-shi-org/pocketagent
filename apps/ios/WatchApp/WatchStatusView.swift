import PocketAgentWatchCore
import SwiftUI

/// Main watchOS status screen showing server reachability, counts-only agent status,
/// minimal pending approval cards (generic agent + host labels only), and wrist
/// voice capture entry.
///
/// Approval invariant: NEVER places Allow or Deny buttons directly in this list;
/// tapping a card opens `WatchApprovalDetailView` for explicit confirmation.
struct WatchStatusView: View {
    @ObservedObject var sessionManager: WatchSessionManager

    private var summary: WatchSummaryPayload {
        sessionManager.state.summary
    }

    private var statusColor: Color {
        switch summary.reachability {
        case .online: return .green
        case .degraded: return .orange
        case .offline: return .red
        case .locked, .unauthenticated, .unconfigured: return .secondary
        }
    }

    var body: some View {
        List {
            statusHeaderSection

            if summary.reachability.isRestricted {
                restrictedStateSection
            } else {
                countsSection
                voiceCaptureSection
                approvalsSection
            }

            refreshSection
        }
        .navigationTitle("PocketAgent")
        .onAppear {
            sessionManager.requestRefresh()
        }
    }

    private var statusHeaderSection: some View {
        Section {
            HStack(spacing: 8) {
                Circle()
                    .fill(statusColor)
                    .frame(width: 8, height: 8)
                VStack(alignment: .leading, spacing: 2) {
                    Text(summary.serverLabel)
                        .font(.headline)
                        .lineLimit(1)
                    Text(summary.reachability.shortLabel)
                        .font(.caption2)
                        .foregroundStyle(statusColor)
                }
                Spacer(minLength: 4)
                if !sessionManager.state.isPhoneReachable {
                    Image(systemName: "iphone.slash")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .accessibilityLabel("iPhone not reachable")
                }
            }
        }
    }

    private var restrictedStateSection: some View {
        Section {
            VStack(alignment: .leading, spacing: 6) {
                Label(restrictedTitle, systemImage: restrictedIcon)
                    .font(.headline)
                Text(restrictedDetail)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }
            .padding(.vertical, 4)
        }
    }

    private var countsSection: some View {
        Section("Status") {
            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    Text("\(summary.pendingApprovalsCount)")
                        .font(.title3.weight(.bold).monospacedDigit())
                        .foregroundStyle(summary.pendingApprovalsCount > 0 ? .orange : .primary)
                    Text("Approvals")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
                Spacer()
                VStack(alignment: .trailing, spacing: 2) {
                    Text("\(summary.runningAgentsCount)")
                        .font(.title3.weight(.bold).monospacedDigit())
                        .foregroundStyle(summary.runningAgentsCount > 0 ? .blue : .primary)
                    Text("Running")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
            }
            if summary.totalHosts > 1 {
                HStack {
                    Text("Hosts online")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                    Spacer()
                    Text("\(summary.onlineHosts)/\(summary.totalHosts)")
                        .font(.caption2.monospacedDigit())
                }
            }
        }
    }

    private var voiceCaptureSection: some View {
        Section {
            NavigationLink {
                WatchVoiceCaptureView(sessionManager: sessionManager)
            } label: {
                Label("Voice Capture", systemImage: "mic.fill")
                    .font(.body.weight(.semibold))
            }
            .accessibilityIdentifier("watch.voiceCaptureButton")
        }
    }

    @ViewBuilder
    private var approvalsSection: some View {
        Section("Pending Approvals") {
            if summary.pendingApprovals.isEmpty {
                Text(
                    summary.pendingApprovalsCount > 0
                        ? "Open PocketAgent on iPhone to review."
                        : "No pending approvals."
                )
                .font(.caption2)
                .foregroundStyle(.secondary)
            } else {
                ForEach(summary.pendingApprovals) { card in
                    NavigationLink {
                        WatchApprovalDetailView(card: card, sessionManager: sessionManager)
                    } label: {
                        HStack(spacing: 8) {
                            Image(systemName: card.agentKind.systemImage)
                                .foregroundStyle(.orange)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(card.agentKind.displayLabel)
                                    .font(.caption.weight(.semibold))
                                    .lineLimit(1)
                                Text(card.hostLabel)
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                            }
                        }
                    }
                    .accessibilityIdentifier("watch.approvalCard.\(card.approvalId)")
                }
            }
        }
    }

    private var refreshSection: some View {
        Section {
            Button {
                sessionManager.requestRefresh()
            } label: {
                HStack {
                    Spacer()
                    if sessionManager.isRefreshing {
                        ProgressView()
                    } else {
                        Label("Refresh", systemImage: "arrow.clockwise")
                            .font(.caption.weight(.semibold))
                    }
                    Spacer()
                }
            }
            .disabled(sessionManager.isRefreshing)
            .accessibilityIdentifier("watch.refreshButton")
        }
    }

    private var restrictedTitle: String {
        switch summary.reachability {
        case .locked: return "PocketAgent Locked"
        case .unauthenticated: return "Sign In Required"
        case .unconfigured: return "Set Up on iPhone"
        case .online, .degraded, .offline: return summary.serverLabel
        }
    }

    private var restrictedIcon: String {
        switch summary.reachability {
        case .locked: return "lock.fill"
        case .unauthenticated: return "person.crop.circle.badge.exclamationmark"
        case .unconfigured: return "iphone"
        case .online, .degraded, .offline: return "checkmark.circle"
        }
    }

    private var restrictedDetail: String {
        switch summary.reachability {
        case .locked:
            return "Unlock PocketAgent on your iPhone to view status, approve actions, or capture notes."
        case .unauthenticated:
            return "Open PocketAgent on your iPhone and sign in to sync status."
        case .unconfigured:
            return "Connect a PocketAgent server on your iPhone first."
        case .online, .degraded, .offline:
            return ""
        }
    }
}
