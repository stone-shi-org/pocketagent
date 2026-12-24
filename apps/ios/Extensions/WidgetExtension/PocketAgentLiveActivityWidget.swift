#if canImport(WidgetKit) && canImport(ActivityKit) && PAID_RELEASE
import ActivityKit
import Foundation
import PocketAgentCore
import SwiftUI
import WidgetKit

@available(iOS 17.0, *)
struct PocketAgentLiveActivityWidget: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: PocketAgentActivityAttributes.self) { context in
            LockScreenLiveActivityView(context: context)
                .widgetURL(context.attributes.deepLinkURL)
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    HStack(spacing: 6) {
                        Image(systemName: context.state.phase.systemImage)
                            .foregroundStyle(phaseColor(context.state.phase))
                        Text(context.attributes.activityKind == .ci ? "CI Build" : "Agent")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.secondary)
                    }
                }
                DynamicIslandExpandedRegion(.trailing) {
                    if !context.state.phase.isTerminal {
                        Text(timerInterval: elapsedDate(for: context)...Date.distantFuture, countsDown: false)
                            .font(.caption.monospacedDigit().weight(.semibold))
                            .frame(width: 52, alignment: .trailing)
                    } else {
                        Text(context.state.phase.genericStatusLabel)
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(phaseColor(context.state.phase))
                    }
                }
                DynamicIslandExpandedRegion(.center) {
                    Text(context.attributes.displayTitle)
                        .font(.subheadline.weight(.semibold))
                        .lineLimit(1)
                }
                DynamicIslandExpandedRegion(.bottom) {
                    VStack(spacing: 6) {
                        HStack {
                            Text(context.state.statusLabel)
                                .font(.caption.weight(.medium))
                                .foregroundStyle(phaseColor(context.state.phase))
                            Spacer()
                            if let pct = context.state.progressPct, context.attributes.activityKind == .ci {
                                Text("\(pct)%")
                                    .font(.caption2.monospacedDigit())
                                    .foregroundStyle(.secondary)
                            } else if context.state.pendingApprovals > 0 {
                                Text("\(context.state.pendingApprovals) waiting")
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(.orange)
                            }
                        }
                        if let pct = context.state.progressPct, context.attributes.activityKind == .ci {
                            ProgressView(value: Double(pct), total: 100)
                                .tint(phaseColor(context.state.phase))
                        }
                    }
                }
            } compactLeading: {
                Image(systemName: context.state.phase.systemImage)
                    .foregroundStyle(phaseColor(context.state.phase))
            } compactTrailing: {
                if context.state.phase == .waitingApproval {
                    Text("!")
                        .font(.caption.weight(.bold))
                        .foregroundStyle(.orange)
                } else if let pct = context.state.progressPct, context.attributes.activityKind == .ci, !context.state.phase.isTerminal {
                    Text("\(pct)%")
                        .font(.caption2.monospacedDigit())
                } else if !context.state.phase.isTerminal {
                    Text(timerInterval: elapsedDate(for: context)...Date.distantFuture, countsDown: false)
                        .font(.caption2.monospacedDigit())
                        .frame(width: 40, alignment: .trailing)
                } else {
                    Image(systemName: context.state.phase == .failed ? "xmark" : "checkmark")
                        .foregroundStyle(phaseColor(context.state.phase))
                }
            } minimal: {
                Image(systemName: context.state.phase.systemImage)
                    .foregroundStyle(phaseColor(context.state.phase))
            }
            .widgetURL(context.attributes.deepLinkURL)
        }
    }

    private func elapsedDate(for context: ActivityViewContext<PocketAgentActivityAttributes>) -> Date {
        context.state.startedDate ?? context.attributes.startedDate
    }

    private func phaseColor(_ phase: LiveActivityPhase) -> Color {
        switch phase {
        case .running:
            return Color(red: 0x0A / 255.0, green: 0x66 / 255.0, blue: 0xFF / 255.0)
        case .waitingApproval:
            return .orange
        case .passed, .completed:
            return Color(red: 0x1F / 255.0, green: 0xA8 / 255.0, blue: 0x55 / 255.0)
        case .failed:
            return Color(red: 0xE0 / 255.0, green: 0x2D / 255.0, blue: 0x23 / 255.0)
        case .queued, .idle, .cancelled, .noBuild:
            return .secondary
        }
    }
}

@available(iOS 17.0, *)
private struct LockScreenLiveActivityView: View {
    let context: ActivityViewContext<PocketAgentActivityAttributes>

    private var accentColor: Color {
        switch context.state.phase {
        case .running: return Color(red: 0x0A / 255.0, green: 0x66 / 255.0, blue: 0xFF / 255.0)
        case .waitingApproval: return Color(red: 0xB2 / 255.0, green: 0x6A / 255.0, blue: 0x00 / 255.0)
        case .passed, .completed: return Color(red: 0x1F / 255.0, green: 0xA8 / 255.0, blue: 0x55 / 255.0)
        case .failed: return Color(red: 0xE0 / 255.0, green: 0x2D / 255.0, blue: 0x23 / 255.0)
        case .queued, .idle, .cancelled, .noBuild: return .secondary
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Image(systemName: context.state.phase.systemImage)
                    .font(.headline)
                    .foregroundStyle(accentColor)
                VStack(alignment: .leading, spacing: 1) {
                    Text(context.attributes.displayTitle)
                        .font(.subheadline.weight(.semibold))
                        .lineLimit(1)
                    Text(context.state.statusLabel)
                        .font(.caption.weight(.medium))
                        .foregroundStyle(accentColor)
                }
                Spacer()
                if context.state.phase == .waitingApproval {
                    Text("Review")
                        .font(.caption2.weight(.bold))
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .background(accentColor.opacity(0.18), in: Capsule())
                        .foregroundStyle(accentColor)
                } else if !context.state.phase.isTerminal {
                    let start = context.state.startedDate ?? context.attributes.startedDate
                    Text(timerInterval: start...Date.distantFuture, countsDown: false)
                        .font(.caption.monospacedDigit().weight(.semibold))
                        .foregroundStyle(.secondary)
                        .frame(width: 56, alignment: .trailing)
                }
            }

            if let pct = context.state.progressPct, context.attributes.activityKind == .ci {
                HStack(spacing: 8) {
                    ProgressView(value: Double(pct), total: 100)
                        .tint(accentColor)
                    Text("\(pct)%")
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(.secondary)
                }
            }
        }
        .padding(14)
        .activityBackgroundTint(Color.white)
        .activitySystemActionForegroundColor(accentColor)
    }
}
#endif
