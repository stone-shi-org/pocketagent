#if canImport(WidgetKit)
#if canImport(AppIntents)
import AppIntents
#endif
import Foundation
import PocketAgentCore
import SwiftUI
import WidgetKit

// MARK: - Widget Configuration & Interactive Refresh Intents (iOS 17+)

#if canImport(AppIntents)
/// Strict closed allowlist of safe read/open shortcuts that a user may pin to
/// `PocketAgentStatusWidget`. Never includes Approve/Deny or destructive actions.
enum WidgetPinnedShortcutAppEnum: String, AppEnum, Sendable {
    case none
    case openApprovals
    case openDailyNote
    case openInkNotebook

    static let typeDisplayRepresentation = TypeDisplayRepresentation(name: "Pinned Shortcut")

    static let caseDisplayRepresentations: [WidgetPinnedShortcutAppEnum: DisplayRepresentation] = [
        .none: DisplayRepresentation(title: "None"),
        .openApprovals: DisplayRepresentation(
            title: "Open Approvals",
            image: .init(systemName: "checkmark.shield")
        ),
        .openDailyNote: DisplayRepresentation(
            title: "Open Daily Note",
            image: .init(systemName: "calendar")
        ),
        .openInkNotebook: DisplayRepresentation(
            title: "Open Ink Notebook",
            image: .init(systemName: "pencil.tip.crop.circle")
        ),
    ]

    var coreValue: WidgetPinnedShortcut {
        switch self {
        case .none: return .none
        case .openApprovals: return .openApprovals
        case .openDailyNote: return .openDailyNote
        case .openInkNotebook: return .openInkNotebook
        }
    }

    init(coreValue: WidgetPinnedShortcut) {
        switch coreValue {
        case .none: self = .none
        case .openApprovals: self = .openApprovals
        case .openDailyNote: self = .openDailyNote
        case .openInkNotebook: self = .openInkNotebook
        }
    }
}

/// iOS 17 `WidgetConfigurationIntent` letting the user optionally pin ONE safe
/// read/open shortcut (Open Approvals, Open Daily Note, or Open Ink Notebook).
struct PocketAgentStatusWidgetConfigurationIntent: WidgetConfigurationIntent {
    static let title: LocalizedStringResource = "PocketAgent Status"
    static let description = IntentDescription(
        "Configure an optional pinned shortcut for the PocketAgent Status widget."
    )

    @Parameter(title: "Pinned Shortcut", default: WidgetPinnedShortcutAppEnum.none)
    var pinnedShortcut: WidgetPinnedShortcutAppEnum

    init() {
        self.pinnedShortcut = .none
    }

    init(pinnedShortcut: WidgetPinnedShortcutAppEnum) {
        self.pinnedShortcut = pinnedShortcut
    }

    var coreConfiguration: WidgetStatusConfiguration {
        WidgetStatusConfiguration(pinnedShortcut: pinnedShortcut.coreValue)
    }
}

/// Interactive iOS 17 `Button(intent:)` action triggering an authenticated
/// counts-only refresh (`GET /api/agents/summary` or `GET /api/hub/agents/summary`)
/// with manual-refresh throttling, App Lock refusal, and cross-origin redirect refusal.
struct RefreshPocketAgentSummaryIntent: AppIntent {
    static let title: LocalizedStringResource = "Refresh PocketAgent Status"
    static let description = IntentDescription(
        "Refreshes counts-only agent and approval status from your active PocketAgent server."
    )
    static let openAppWhenRun: Bool = false
    static let isDiscoverable: Bool = false

    init() {}

    func perform() async throws -> some IntentResult {
        let container = AppGroupContainerResolver.resolve()
        let coordinator = WidgetSummaryRefreshCoordinator(
            paths: container.paths,
            cookieProvider: SharedSessionKeychain.shared,
            includeCIStatus: true
        )
        let outcome = await coordinator.refreshManual()
        if outcome.shouldReloadTimelines {
            WidgetCenter.shared.reloadTimelines(ofKind: PocketAgentStatusWidget.kind)
            WidgetCenter.shared.reloadTimelines(ofKind: PocketAgentStandByWidget.kind)
        }
        return .result()
    }
}
#endif

// MARK: - Timeline Entry & Provider

struct PocketAgentStatusEntry: TimelineEntry, Sendable {
    let date: Date
    let snapshot: WidgetSummarySnapshot
    let configuration: WidgetStatusConfiguration

    init(
        date: Date,
        snapshot: WidgetSummarySnapshot,
        configuration: WidgetStatusConfiguration = WidgetStatusConfiguration()
    ) {
        self.date = date
        self.snapshot = snapshot
        self.configuration = configuration
    }
}

#if canImport(AppIntents)
struct PocketAgentSummaryProvider: AppIntentTimelineProvider {
    typealias Entry = PocketAgentStatusEntry
    typealias Intent = PocketAgentStatusWidgetConfigurationIntent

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
        PocketAgentStatusEntry(
            date: Date(),
            snapshot: WidgetSummaryMapper.placeholder(),
            configuration: WidgetStatusConfiguration()
        )
    }

    func snapshot(
        for configuration: PocketAgentStatusWidgetConfigurationIntent,
        in context: Context
    ) async -> PocketAgentStatusEntry {
        let now = Date()
        let config = configuration.coreConfiguration
        if context.isPreview {
            return PocketAgentStatusEntry(
                date: now,
                snapshot: WidgetSummaryMapper.placeholder(at: now),
                configuration: config
            )
        }
        let lockChecker = SharedAppLockStateChecker(paths: container.paths)
        let serverStore = SharedServerSnapshotStore(paths: container.paths)
        if lockChecker.isLockedForHeadlessExecution() {
            return PocketAgentStatusEntry(
                date: now,
                snapshot: WidgetSummaryMapper.locked(profile: serverStore.load()?.activeProfile, fetchedAt: now),
                configuration: config
            )
        }
        let store = WidgetSummarySnapshotStore(paths: container.paths)
        let cached = store.load() ?? WidgetSummaryMapper.unconfigured(at: now)
        return PocketAgentStatusEntry(date: now, snapshot: cached, configuration: config)
    }

    func timeline(
        for configuration: PocketAgentStatusWidgetConfigurationIntent,
        in context: Context
    ) async -> Timeline<PocketAgentStatusEntry> {
        let now = Date()
        let coordinator = WidgetSummaryRefreshCoordinator(
            paths: container.paths,
            cookieProvider: keychain,
            includeCIStatus: true
        )
        let snapshot = await coordinator.refreshForTimeline(now: now)
        let entry = PocketAgentStatusEntry(
            date: now,
            snapshot: snapshot,
            configuration: configuration.coreConfiguration
        )
        let nextRefresh = WidgetSummaryMapper.nextRefreshDate(for: snapshot, now: now)
        return Timeline(entries: [entry], policy: .after(nextRefresh))
    }
}
#endif

// MARK: - Widget Definition

struct PocketAgentStatusWidget: Widget {
    nonisolated static let kind = "com.shifamily.pocketagent.status"

    var body: some WidgetConfiguration {
        #if canImport(AppIntents)
        AppIntentConfiguration(
            kind: Self.kind,
            intent: PocketAgentStatusWidgetConfigurationIntent.self,
            provider: PocketAgentSummaryProvider()
        ) { entry in
            PocketAgentStatusWidgetView(entry: entry)
        }
        .configurationDisplayName("PocketAgent Status")
        .description("Live counts-only approvals and active agents with one-tap Refresh, Quick Capture, and an optional pinned shortcut.")
        .supportedFamilies([.systemSmall, .systemMedium, .accessoryCircular, .accessoryRectangular])
        #else
        StaticConfiguration(kind: Self.kind, provider: FallbackSummaryProvider()) { entry in
            PocketAgentStatusWidgetView(entry: entry)
        }
        .configurationDisplayName("PocketAgent Status")
        .description("Pending approvals, active coding and Pocket agents, and server reachability.")
        .supportedFamilies([.systemSmall, .systemMedium, .accessoryCircular, .accessoryRectangular])
        #endif
    }
}

#if !canImport(AppIntents)
private struct FallbackSummaryProvider: TimelineProvider {
    func placeholder(in context: Context) -> PocketAgentStatusEntry {
        PocketAgentStatusEntry(date: Date(), snapshot: WidgetSummaryMapper.placeholder())
    }

    func getSnapshot(in context: Context, completion: @escaping @Sendable (PocketAgentStatusEntry) -> Void) {
        completion(PocketAgentStatusEntry(date: Date(), snapshot: WidgetSummaryMapper.placeholder()))
    }

    func getTimeline(in context: Context, completion: @escaping @Sendable (Timeline<PocketAgentStatusEntry>) -> Void) {
        let now = Date()
        let entry = PocketAgentStatusEntry(date: now, snapshot: WidgetSummaryMapper.unconfigured(at: now))
        completion(Timeline(entries: [entry], policy: .after(now.addingTimeInterval(1800))))
    }
}
#endif

// MARK: - Widget Presentation Views (counts & reachability only; NEVER approve/deny buttons)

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
    private var pinnedShortcut: WidgetPinnedShortcut { entry.configuration.pinnedShortcut }

    private var isRestrictedState: Bool {
        switch snapshot.reachability {
        case .locked, .unauthenticated, .unconfigured:
            return true
        case .online, .degraded, .offline:
            return false
        }
    }

    private var statusColor: Color {
        switch snapshot.reachability {
        case .online: return ok
        case .degraded: return warn
        case .offline: return danger
        case .unauthenticated, .unconfigured, .locked: return dim
        }
    }

    private var statusCaption: String {
        if snapshot.reachability == .offline, let err = snapshot.lastErrorMessage, !err.isEmpty {
            return err
        }
        return snapshot.reachability.shortLabel
    }

    private var defaultTapURL: URL {
        if !isRestrictedState, let pinnedURL = pinnedShortcut.deepLinkURL {
            return pinnedURL
        }
        return WidgetDeepLinks.agentsURL()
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
        .widgetURL(defaultTapURL)
        .containerBackground(for: .widget) {
            if family == .systemSmall || family == .systemMedium {
                Color.white
            } else {
                Color.clear
            }
        }
    }

    // MARK: Lock Screen Accessory Families

    private var circularView: some View {
        ZStack {
            AccessoryWidgetBackground()
            VStack(spacing: 1) {
                if snapshot.reachability == .offline {
                    Image(systemName: "wifi.slash")
                        .font(.system(size: 16, weight: .semibold))
                } else if isRestrictedState {
                    Image(systemName: snapshot.reachability == .locked ? "lock.fill" : "lock")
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
            if snapshot.reachability == .locked {
                Text("Unlock PocketAgent")
                    .font(.caption2)
            } else if snapshot.reachability == .unconfigured {
                Text("Open app to connect")
                    .font(.caption2)
            } else if snapshot.reachability == .unauthenticated {
                Text("Sign in to view status")
                    .font(.caption2)
            } else {
                Text("\(snapshot.pendingApprovals) waiting · \(snapshot.activeAgents) active")
                    .font(.caption2.weight(.medium))
                    .monospacedDigit()
                if snapshot.reachability == .offline, let err = snapshot.lastErrorMessage {
                    Text(err)
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                } else if snapshot.serverKind == .hub && snapshot.totalHosts > 0 {
                    Text("\(snapshot.onlineHosts)/\(snapshot.totalHosts) hosts online")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
            }
        }
    }

    // MARK: Home Screen Small (Interactive)

    private var smallView: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Circle()
                    .fill(statusColor)
                    .frame(width: 8, height: 8)
                Text(snapshot.serverName)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(ink)
                    .lineLimit(1)
                Spacer(minLength: 2)
                compactRefreshButton
            }

            if isRestrictedState {
                Spacer(minLength: 2)
                restrictedSummaryBlock(compact: true)
                Spacer(minLength: 2)
            } else {
                VStack(alignment: .leading, spacing: 4) {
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
            }

            HStack(spacing: 6) {
                VStack(alignment: .leading, spacing: 0) {
                    Text(statusCaption)
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(statusColor)
                        .lineLimit(1)
                    if !isRestrictedState {
                        Text(snapshot.fetchedAt, style: .time)
                            .font(.system(size: 9))
                            .foregroundStyle(dim)
                    }
                }
                Spacer(minLength: 2)
                smallQuickActionButtons
            }
        }
        .padding(2)
    }

    // MARK: Home Screen Medium (Interactive)

    private var mediumView: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Circle()
                    .fill(statusColor)
                    .frame(width: 8, height: 8)
                Text(snapshot.serverName)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(ink)
                    .lineLimit(1)
                Text("· \(statusCaption)")
                    .font(.caption.weight(.medium))
                    .foregroundStyle(statusColor)
                    .lineLimit(1)
                Spacer(minLength: 4)
                if !isRestrictedState {
                    if snapshot.serverKind == .hub && snapshot.totalHosts > 0 {
                        Text("\(snapshot.onlineHosts)/\(snapshot.totalHosts)")
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(dim)
                    } else {
                        Text(snapshot.fetchedAt, style: .time)
                            .font(.caption2)
                            .foregroundStyle(dim)
                    }
                }
                mediumRefreshButton
            }

            HStack(spacing: 8) {
                if isRestrictedState {
                    Link(destination: WidgetDeepLinks.agentsURL()) {
                        restrictedSummaryBlock(compact: false)
                            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
                            .padding(10)
                            .background(elevated, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    }
                } else {
                    Link(destination: WidgetDeepLinks.agentsURL()) {
                        statTile(
                            title: "Approvals",
                            value: snapshot.pendingApprovals,
                            subtitle: snapshot.pendingApprovals == 1 ? "Needs you" : "Waiting",
                            tint: snapshot.pendingApprovals > 0 ? warn : ink
                        )
                    }
                    Link(destination: WidgetDeepLinks.agentsURL()) {
                        statTile(
                            title: "Active",
                            value: snapshot.activeAgents,
                            subtitle: "\(snapshot.activeCodingAgents) code · \(snapshot.activePocketAgents) agent",
                            tint: snapshot.activeAgents > 0 ? accent : ink
                        )
                    }
                }

                mediumActionColumn
            }
        }
        .padding(2)
    }

    // MARK: Interactive Buttons & Action Tiles

    @ViewBuilder
    private var compactRefreshButton: some View {
        #if canImport(AppIntents)
        Button(intent: RefreshPocketAgentSummaryIntent()) {
            Image(systemName: "arrow.clockwise")
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(accent)
                .frame(width: 24, height: 24)
                .background(elevated, in: Circle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Refresh PocketAgent status")
        #endif
    }

    @ViewBuilder
    private var mediumRefreshButton: some View {
        #if canImport(AppIntents)
        Button(intent: RefreshPocketAgentSummaryIntent()) {
            HStack(spacing: 3) {
                Image(systemName: "arrow.clockwise")
                    .font(.system(size: 10, weight: .semibold))
                Text("Refresh")
                    .font(.caption2.weight(.semibold))
            }
            .foregroundStyle(accent)
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(elevated, in: Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Refresh PocketAgent status")
        #endif
    }

    @ViewBuilder
    private var smallQuickActionButtons: some View {
        #if canImport(AppIntents)
        if #available(iOS 18.0, *) {
            HStack(spacing: 4) {
                if pinnedShortcut.isActionable {
                    Button(
                        intent: OpenPinnedShortcutControlIntent(
                            shortcut: WidgetPinnedShortcutAppEnum(coreValue: pinnedShortcut)
                        )
                    ) {
                        Image(systemName: pinnedShortcut.systemImage)
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(ink)
                            .frame(width: 26, height: 24)
                            .background(elevated, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(pinnedShortcut.displayTitle)
                }

                Button(intent: OpenQuickCaptureControlIntent()) {
                    Image(systemName: "square.and.pencil")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(accent)
                        .frame(width: 26, height: 24)
                        .background(elevated, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Quick Capture")
            }
        } else if pinnedShortcut.isActionable {
            HStack(spacing: 3) {
                Image(systemName: pinnedShortcut.systemImage)
                    .font(.system(size: 10, weight: .semibold))
                Text(pinnedShortcut.shortTitle)
                    .font(.system(size: 10, weight: .semibold))
                    .lineLimit(1)
            }
            .foregroundStyle(ink)
            .padding(.horizontal, 6)
            .padding(.vertical, 3)
            .background(elevated, in: Capsule())
        } else {
            EmptyView()
        }
        #else
        EmptyView()
        #endif
    }

    @ViewBuilder
    private var mediumActionColumn: some View {
        if pinnedShortcut.isActionable, let pinnedURL = pinnedShortcut.deepLinkURL {
            VStack(spacing: 6) {
                Link(destination: WidgetDeepLinks.nativeCaptureURL()) {
                    HStack(spacing: 4) {
                        Image(systemName: "square.and.pencil")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(accent)
                        Text("Capture")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(ink)
                            .lineLimit(1)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .padding(.horizontal, 6)
                    .background(elevated, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                }

                Link(destination: pinnedURL) {
                    HStack(spacing: 4) {
                        Image(systemName: pinnedShortcut.systemImage)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(ink)
                        Text(pinnedShortcut.shortTitle)
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(ink)
                            .lineLimit(1)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .padding(.horizontal, 6)
                    .background(elevated, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                }
            }
            .frame(width: 92)
        } else {
            Link(destination: WidgetDeepLinks.nativeCaptureURL()) {
                VStack(spacing: 6) {
                    Image(systemName: "square.and.pencil")
                        .font(.title3.weight(.semibold))
                        .foregroundStyle(accent)
                    Text("Capture")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(ink)
                }
                .frame(maxWidth: 78, maxHeight: .infinity)
                .background(elevated, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            }
        }
    }

    private func restrictedSummaryBlock(compact: Bool) -> some View {
        VStack(alignment: .leading, spacing: compact ? 3 : 4) {
            HStack(spacing: 5) {
                Image(systemName: snapshot.reachability == .locked ? "lock.fill" : "person.crop.circle.badge.exclamationmark")
                    .font(compact ? .caption.weight(.semibold) : .subheadline.weight(.semibold))
                    .foregroundStyle(dim)
                Text(restrictedHeadline)
                    .font(compact ? .caption.weight(.semibold) : .subheadline.weight(.semibold))
                    .foregroundStyle(ink)
                    .lineLimit(1)
            }
            Text(restrictedSubtitle)
                .font(.caption2)
                .foregroundStyle(dim)
                .lineLimit(2)
        }
    }

    private var restrictedHeadline: String {
        switch snapshot.reachability {
        case .locked:
            return "PocketAgent Locked"
        case .unconfigured:
            return "Connect a server"
        case .unauthenticated:
            return "Sign in required"
        case .online, .degraded, .offline:
            return snapshot.serverName
        }
    }

    private var restrictedSubtitle: String {
        switch snapshot.reachability {
        case .locked:
            return "Unlock PocketAgent to view live status."
        case .unconfigured:
            return "Tap to set up your PocketAgent server."
        case .unauthenticated:
            return "Tap to open PocketAgent and sign in."
        case .online, .degraded, .offline:
            return statusCaption
        }
    }

    private func metricRow(label: String, value: Int, color: Color) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 5) {
            Text("\(value)")
                .font(.system(size: 22, weight: .bold, design: .rounded))
                .monospacedDigit()
                .foregroundStyle(color)
            Text(label)
                .font(.caption)
                .foregroundStyle(dim)
                .lineLimit(1)
            Spacer(minLength: 0)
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
