#if canImport(WidgetKit)
import Foundation
import PocketAgentCore
import SwiftUI
import WidgetKit

struct PocketAgentStatusEntry: TimelineEntry, Sendable {
    let date: Date
    let snapshot: WidgetSummarySnapshot
}

struct PocketAgentSummaryProvider: TimelineProvider {
    private let container: ResolvedAppGroupContainer
    private let keychain: SharedSessionKeychain

    init(
        container: ResolvedAppGroupContainer = AppGroupContainerResolver.resolve(),
        keychain: SharedSessionKeychain = .shared
    ) {
        self.container = container
        self.keychain = keychain
    }

    func placeholder(in context: Context) -> PocketAgentStatusEntry {
        PocketAgentStatusEntry(date: Date(), snapshot: WidgetSummaryMapper.placeholder())
    }

    func getSnapshot(in context: Context, completion: @escaping @Sendable (PocketAgentStatusEntry) -> Void) {
        let now = Date()
        if context.isPreview {
            completion(PocketAgentStatusEntry(date: now, snapshot: WidgetSummaryMapper.placeholder(at: now)))
            return
        }
        let store = WidgetSummarySnapshotStore(paths: container.paths)
        let cached = store.load() ?? WidgetSummaryMapper.unconfigured(at: now)
        completion(PocketAgentStatusEntry(date: now, snapshot: cached))
    }

    func getTimeline(in context: Context, completion: @escaping @Sendable (Timeline<PocketAgentStatusEntry>) -> Void) {
        let paths = container.paths
        let keychain = self.keychain
        Task {
            let now = Date()
            let serverStore = SharedServerSnapshotStore(paths: paths)
            let snapshotStore = WidgetSummarySnapshotStore(paths: paths)
            let previous = snapshotStore.load()

            let snapshot: WidgetSummarySnapshot
            if let profile = serverStore.load()?.activeProfile {
                let client = WidgetSummaryClient(cookieProvider: keychain)
                let fetched = await client.fetchSummary(for: profile, previous: previous, now: now)
                try? snapshotStore.save(fetched)
                snapshot = fetched
            } else {
                snapshot = WidgetSummaryMapper.unconfigured(at: now)
            }

            let entry = PocketAgentStatusEntry(date: now, snapshot: snapshot)
            let nextRefresh = WidgetSummaryMapper.nextRefreshDate(for: snapshot, now: now)
            completion(Timeline(entries: [entry], policy: .after(nextRefresh)))
        }
    }
}

struct PocketAgentStatusWidget: Widget {
    static let kind = "com.shifamily.pocketagent.status"

    var body: some WidgetConfiguration {
        StaticConfiguration(kind: Self.kind, provider: PocketAgentSummaryProvider()) { entry in
            PocketAgentStatusWidgetView(entry: entry)
        }
        .configurationDisplayName("PocketAgent Status")
        .description("Pending approvals, active coding and Pocket agents, and server reachability.")
        .supportedFamilies([.systemSmall, .systemMedium, .accessoryCircular, .accessoryRectangular])
    }
}

private struct PocketAgentStatusWidgetView: View {
    @Environment(\.widgetFamily) private var family
    let entry: PocketAgentStatusEntry

    private let accent = Color(red: 0x0A / 255.0, green: 0x66 / 255.0, blue: 0xFF / 255.0)
    private let ok = Color(red: 0x1F / 255.0, green: 0xA8 / 255.0, blue: 0x55 / 255.0)
    private let warn = Color(red: 0xB2 / 255.0, green: 0x6A / 255.0, blue: 0x00 / 255.0)
    private let danger = Color(red: 0xE0 / 255.0, green: 0x2D / 255.0, blue: 0x23 / 255.0)
    private let ink = Color(red: 0x0B / 255.0, green: 0x0B / 255.0, blue: 0x0D / 255.0)
    private let dim = Color(red: 0x86 / 255.0, green: 0x86 / 255.0, blue: 0x8B / 255.0)
    private let elevated = Color(red: 0xF4 / 255.0, green: 0xF4 / 255.0, blue: 0xF6 / 255.0)

    private var snapshot: WidgetSummarySnapshot { entry.snapshot }

    private var statusColor: Color {
        switch snapshot.reachability {
        case .online: return ok
        case .degraded: return warn
        case .offline: return danger
        case .unauthenticated, .unconfigured: return dim
        }
    }

    var body: some View {
        Group {
            switch family {
            case .accessoryCircular:
                circularView
            case .accessoryRectangular:
                rectangularView
            case .systemMedium:
                mediumView
            default:
                smallView
            }
        }
        .widgetURL(WidgetSummaryMapper.approvalsURL())
        .containerBackground(for: .widget) {
            if family == .systemSmall || family == .systemMedium {
                Color.white
            } else {
                Color.clear
            }
        }
    }

    private var circularView: some View {
        ZStack {
            AccessoryWidgetBackground()
            VStack(spacing: 1) {
                if snapshot.reachability == .offline || snapshot.reachability == .unauthenticated || snapshot.reachability == .unconfigured {
                    Image(systemName: snapshot.reachability == .offline ? "wifi.slash" : "lock")
                        .font(.system(size: 16, weight: .semibold))
                } else {
                    Text("\(snapshot.pendingApprovals > 0 ? snapshot.pendingApprovals : snapshot.activeAgents)")
                        .font(.system(size: 20, weight: .bold, design: .rounded))
                        .monospacedDigit()
                    Text(snapshot.pendingApprovals > 0 ? "WAIT" : "RUN")
                        .font(.system(size: 8, weight: .semibold))
                }
            }
        }
    }

    private var rectangularView: some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 4) {
                Text("PocketAgent")
                    .font(.caption.weight(.bold))
                Spacer()
                Text(snapshot.reachability.shortLabel)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }
            if snapshot.reachability == .unconfigured {
                Text("Open app to connect")
                    .font(.caption2)
            } else if snapshot.reachability == .unauthenticated {
                Text("Sign in to view status")
                    .font(.caption2)
            } else {
                Text("\(snapshot.pendingApprovals) waiting · \(snapshot.activeAgents) active")
                    .font(.caption2.weight(.medium))
                    .monospacedDigit()
                if snapshot.serverKind == .hub && snapshot.totalHosts > 0 {
                    Text("\(snapshot.onlineHosts)/\(snapshot.totalHosts) hosts online")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
            }
        }
    }

    private var smallView: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Circle()
                    .fill(statusColor)
                    .frame(width: 8, height: 8)
                Text(snapshot.serverName)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(ink)
                    .lineLimit(1)
                Spacer(minLength: 0)
            }

            if snapshot.reachability == .unconfigured || snapshot.reachability == .unauthenticated {
                Spacer()
                Text(snapshot.reachability == .unconfigured ? "Connect a server" : "Sign in required")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(ink)
                Text("Tap to open PocketAgent")
                    .font(.caption2)
                    .foregroundStyle(dim)
            } else {
                VStack(alignment: .leading, spacing: 6) {
                    metricRow(
                        label: "Approvals",
                        value: snapshot.pendingApprovals,
                        color: snapshot.pendingApprovals > 0 ? warn : ink
                    )
                    metricRow(
                        label: "Active",
                        value: snapshot.activeAgents,
                        color: snapshot.activeAgents > 0 ? accent : ink
                    )
                }
                Spacer(minLength: 0)
                HStack {
                    Text(snapshot.reachability.shortLabel)
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(statusColor)
                    Spacer()
                    Text(snapshot.fetchedAt, style: .time)
                        .font(.caption2)
                        .foregroundStyle(dim)
                }
            }
        }
        .padding(2)
    }

    private var mediumView: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                Circle()
                    .fill(statusColor)
                    .frame(width: 8, height: 8)
                Text(snapshot.serverName)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(ink)
                    .lineLimit(1)
                Text("· \(snapshot.reachability.shortLabel)")
                    .font(.caption.weight(.medium))
                    .foregroundStyle(statusColor)
                Spacer()
                if snapshot.serverKind == .hub && snapshot.totalHosts > 0 {
                    Text("\(snapshot.onlineHosts)/\(snapshot.totalHosts) hosts")
                        .font(.caption2)
                        .foregroundStyle(dim)
                }
            }

            HStack(spacing: 10) {
                Link(destination: WidgetSummaryMapper.approvalsURL()) {
                    statTile(
                        title: "Approvals",
                        value: snapshot.pendingApprovals,
                        subtitle: snapshot.pendingApprovals == 1 ? "Needs you" : "Waiting",
                        tint: snapshot.pendingApprovals > 0 ? warn : ink
                    )
                }
                Link(destination: WidgetSummaryMapper.approvalsURL()) {
                    statTile(
                        title: "Active",
                        value: snapshot.activeAgents,
                        subtitle: "\(snapshot.activeCodingAgents) code · \(snapshot.activePocketAgents) agent",
                        tint: snapshot.activeAgents > 0 ? accent : ink
                    )
                }
                Link(destination: WidgetSummaryMapper.quickCaptureURL()) {
                    VStack(spacing: 6) {
                        Image(systemName: "square.and.pencil")
                            .font(.title3.weight(.semibold))
                            .foregroundStyle(accent)
                        Text("Capture")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(ink)
                    }
                    .frame(maxWidth: 74, maxHeight: .infinity)
                    .background(elevated, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                }
            }
        }
        .padding(2)
    }

    private func metricRow(label: String, value: Int, color: Color) -> some View {
        HStack(alignment: .firstTextBaseline) {
            Text("\(value)")
                .font(.system(size: 24, weight: .bold, design: .rounded))
                .monospacedDigit()
                .foregroundStyle(color)
            Text(label)
                .font(.caption)
                .foregroundStyle(dim)
            Spacer()
        }
    }

    private func statTile(title: String, value: Int, subtitle: String, tint: Color) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title)
                .font(.caption2.weight(.semibold))
                .foregroundStyle(dim)
            Text("\(value)")
                .font(.system(size: 26, weight: .bold, design: .rounded))
                .monospacedDigit()
                .foregroundStyle(tint)
            Text(subtitle)
                .font(.caption2)
                .foregroundStyle(dim)
                .lineLimit(1)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
        .padding(10)
        .background(elevated, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    }
}
#endif
