import PocketAgentWatchCore
import SwiftUI
import WidgetKit

/// Counts-only Apple Watch complications (`accessoryCircular`, `accessoryRectangular`,
/// `accessoryInline`) matching `WidgetSummary` privacy rules.
///
/// Displays a neutral/locked state whenever iPhone App Lock is active or no data
/// has synced yet; never displays shell commands, prompts, titles, or Allow/Deny buttons.
@main
struct PocketAgentWatchWidgetsBundle: WidgetBundle {
    var body: some Widget {
        PocketAgentWatchComplication()
    }
}

struct PocketAgentWatchComplicationEntry: TimelineEntry, Sendable {
    let date: Date
    let snapshot: WatchComplicationSnapshot
}

struct PocketAgentWatchComplicationProvider: TimelineProvider {
    private let store: WatchComplicationSnapshotStore

    init(store: WatchComplicationSnapshotStore = .resolvedDefault()) {
        self.store = store
    }

    func placeholder(in context: Context) -> PocketAgentWatchComplicationEntry {
        PocketAgentWatchComplicationEntry(
            date: Date(),
            snapshot: WatchComplicationMapper.placeholder()
        )
    }

    func getSnapshot(
        in context: Context,
        completion: @escaping @Sendable (PocketAgentWatchComplicationEntry) -> Void
    ) {
        let now = Date()
        let snapshot = context.isPreview
            ? WatchComplicationMapper.placeholder(at: now)
            : store.load(now: now)
        completion(PocketAgentWatchComplicationEntry(date: now, snapshot: snapshot))
    }

    func getTimeline(
        in context: Context,
        completion: @escaping @Sendable (Timeline<PocketAgentWatchComplicationEntry>) -> Void
    ) {
        let now = Date()
        let snapshot = store.load(now: now)
        let entry = PocketAgentWatchComplicationEntry(date: now, snapshot: snapshot)
        let next = WatchComplicationMapper.nextRefreshDate(for: snapshot, now: now)
        completion(Timeline(entries: [entry], policy: .after(next)))
    }
}

struct PocketAgentWatchComplication: Widget {
    let kind: String = WatchCompanionLimits.watchComplicationKind

    var body: some WidgetConfiguration {
        StaticConfiguration(kind: kind, provider: PocketAgentWatchComplicationProvider()) { entry in
            PocketAgentWatchComplicationView(entry: entry)
        }
        .configurationDisplayName("PocketAgent")
        .description("Counts-only pending approvals and running agents.")
        .supportedFamilies([.accessoryCircular, .accessoryRectangular, .accessoryInline])
    }
}

private struct PocketAgentWatchComplicationView: View {
    @Environment(\.widgetFamily) private var family
    let entry: PocketAgentWatchComplicationEntry

    private var snapshot: WatchComplicationSnapshot {
        entry.snapshot
    }

    var body: some View {
        Group {
            switch family {
            case .accessoryCircular:
                circularView
            case .accessoryRectangular:
                rectangularView
            case .accessoryInline:
                inlineView
            default:
                circularView
            }
        }
        .containerBackground(.fill.tertiary, for: .widget)
    }

    private var circularView: some View {
        ZStack {
            AccessoryWidgetBackground()
            VStack(spacing: 1) {
                if snapshot.reachability == .locked {
                    Image(systemName: "lock.fill")
                        .font(.system(size: 16, weight: .semibold))
                } else if snapshot.reachability == .offline {
                    Image(systemName: "wifi.slash")
                        .font(.system(size: 15, weight: .semibold))
                } else if snapshot.isLockedOrRestricted {
                    Image(systemName: "applewatch.radiowaves.left.and.right")
                        .font(.system(size: 15, weight: .semibold))
                } else {
                    Text(snapshot.circularCountText)
                        .font(.system(size: 19, weight: .bold, design: .rounded))
                        .monospacedDigit()
                    Text(snapshot.circularSublabel)
                        .font(.system(size: 8, weight: .semibold))
                }
            }
        }
    }

    private var rectangularView: some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 4) {
                Text("PocketAgent")
                    .font(.caption2.weight(.bold))
                Spacer()
                Text(snapshot.reachability.shortLabel)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }
            Text(snapshot.rectangularHeadline)
                .font(.caption.weight(.semibold))
                .monospacedDigit()
                .lineLimit(1)
            Text(snapshot.rectangularDetail)
                .font(.caption2)
                .foregroundStyle(.secondary)
                .lineLimit(1)
        }
    }

    private var inlineView: some View {
        Label {
            Text(snapshot.inlineText)
        } icon: {
            Image(
                systemName: snapshot.reachability == .locked
                    ? "lock.fill"
                    : (snapshot.hasAttention ? "exclamationmark.circle.fill" : "cpu")
            )
        }
    }
}
