#if os(macOS) && canImport(WidgetKit)
#if canImport(AppIntents)
import AppIntents
#endif
import Foundation
import PocketAgentCore
import SwiftUI
import WidgetKit

// MARK: - Widget Configuration & Interactive Intents (macOS 14+, PaidRelease Only)

#if canImport(AppIntents)
/// Strict closed allowlist of safe read/open shortcuts that a user may pin to
/// `PocketAgentMacStatusWidget`. NEVER includes Approve, Deny, or destructive actions.
enum MacWidgetPinnedShortcutAppEnum: String, AppEnum, Sendable {
    case none
    case openApprovals
    case openDailyNote
    case openInkNotebook

    static let typeDisplayRepresentation = TypeDisplayRepresentation(name: "Pinned Shortcut")

    static let caseDisplayRepresentations: [MacWidgetPinnedShortcutAppEnum: DisplayRepresentation] = [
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

/// macOS 14+ `WidgetConfigurationIntent` allowing the user to optionally pin ONE
/// safe read/open shortcut (None / Open Approvals / Open Daily Note / Open Ink Notebook).
struct PocketAgentMacStatusWidgetConfigurationIntent: WidgetConfigurationIntent {
    static let title: LocalizedStringResource = "PocketAgent Status"
    static let description = IntentDescription(
        "Configure an optional pinned shortcut for the PocketAgent Desktop and Notification Center widget."
    )

    @Parameter(title: "Pinned Shortcut", default: MacWidgetPinnedShortcutAppEnum.none)
    var pinnedShortcut: MacWidgetPinnedShortcutAppEnum

    init() {
        self.pinnedShortcut = .none
    }

    init(pinnedShortcut: MacWidgetPinnedShortcutAppEnum) {
        self.pinnedShortcut = pinnedShortcut
    }

    var coreConfiguration: WidgetStatusConfiguration {
        WidgetStatusConfiguration(pinnedShortcut: pinnedShortcut.coreValue)
    }
}

/// Interactive macOS 14+ `Button(intent:)` action triggering an authenticated
/// counts-only refresh (`GET /api/agents/summary` or `GET /api/hub/agents/summary`)
/// via `WidgetSummaryRefreshCoordinator` (15 s throttle, `OriginGuard` +
/// `SameOriginRedirectDelegate`, fail-closed hiding counts while locked/signed out).
struct MacRefreshPocketAgentSummaryIntent: AppIntent {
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
            cookieProvider: MacSharedSessionKeychain.shared,
            lockChecker: MacSharedAppLockStateChecker(paths: container.paths),
            includeCIStatus: true
        )
        let outcome = await coordinator.refreshManual()
        if outcome.shouldReloadTimelines {
            WidgetCenter.shared.reloadTimelines(ofKind: PocketAgentMacStatusWidget.kind)
        }
        return .result()
    }
}

/// macOS 15+ URL-opening intent launching Quick Capture (`pocketagent://native-capture`)
/// directly from Small Desktop/Notification Center widgets (App Lock enforced in-app).
@available(macOS 15.0, *)
struct MacOpenQuickCaptureWidgetIntent: AppIntent {
    static let title: LocalizedStringResource = "Quick Capture"
    static let description = IntentDescription("Opens PocketAgent instant Quick Capture.")
    static let openAppWhenRun: Bool = false
    static let isDiscoverable: Bool = false

    init() {}

    func perform() async throws -> some IntentResult & OpensIntent {
        .result(opensIntent: OpenURLIntent(WidgetDeepLinks.nativeCaptureURL()))
    }
}

/// macOS 15+ URL-opening intent launching ONE allowlisted read/open pinned shortcut
/// from Small Desktop/Notification Center widgets (App Lock enforced in-app).
@available(macOS 15.0, *)
struct MacOpenPinnedShortcutWidgetIntent: AppIntent {
    static let title: LocalizedStringResource = "Open Pinned Shortcut"
    static let description = IntentDescription("Opens the allowlisted shortcut pinned to PocketAgent Status.")
    static let openAppWhenRun: Bool = false
    static let isDiscoverable: Bool = false

    @Parameter(title: "Shortcut")
    var shortcut: MacWidgetPinnedShortcutAppEnum

    init() {
        self.shortcut = .openApprovals
    }

    init(shortcut: MacWidgetPinnedShortcutAppEnum) {
        self.shortcut = shortcut
    }

    func perform() async throws -> some IntentResult & OpensIntent {
        let target = shortcut.coreValue.deepLinkURL ?? WidgetDeepLinks.agentsURL()
        return .result(opensIntent: OpenURLIntent(target))
    }
}

/// macOS 14 fallback intent for Small widget Quick Capture button: writes the strictly
/// allowlisted `pocketagent://native-capture` URL into `SharedPendingLaunchStore` and
/// wakes the host app, which routes it through `DeferredUnlockBuffer` and `AppLockPolicy`.
struct MacQueueQuickCaptureLaunchIntent: AppIntent {
    static let title: LocalizedStringResource = "Open Quick Capture"
    static let description = IntentDescription("Opens PocketAgent instant Quick Capture.")
    static let openAppWhenRun: Bool = true
    static let isDiscoverable: Bool = false

    init() {}

    func perform() async throws -> some IntentResult {
        let container = AppGroupContainerResolver.resolve()
        let launchStore = SharedPendingLaunchStore(paths: container.paths)
        _ = launchStore.saveIfAllowed(WidgetDeepLinks.nativeCaptureURL())
        return .result()
    }
}

/// macOS 14 fallback intent for Small widget pinned shortcut button: writes the strictly
/// allowlisted read/open shortcut URL into `SharedPendingLaunchStore` and wakes the host app.
struct MacQueuePinnedShortcutLaunchIntent: AppIntent {
    static let title: LocalizedStringResource = "Open Pinned Shortcut"
    static let description = IntentDescription("Opens the allowlisted shortcut pinned to PocketAgent Status.")
    static let openAppWhenRun: Bool = true
    static let isDiscoverable: Bool = false

    @Parameter(title: "Shortcut")
    var shortcut: MacWidgetPinnedShortcutAppEnum

    init() {
        self.shortcut = .openApprovals
    }

    init(shortcut: MacWidgetPinnedShortcutAppEnum) {
        self.shortcut = shortcut
    }

    func perform() async throws -> some IntentResult {
        let container = AppGroupContainerResolver.resolve()
        let launchStore = SharedPendingLaunchStore(paths: container.paths)
        let target = shortcut.coreValue.deepLinkURL ?? WidgetDeepLinks.agentsURL()
        _ = launchStore.saveIfAllowed(target)
        return .result()
    }
}
#endif

// MARK: - Timeline Entry & Provider

struct PocketAgentMacStatusEntry: TimelineEntry, Sendable {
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
struct PocketAgentMacSummaryProvider: AppIntentTimelineProvider {
    typealias Entry = PocketAgentMacStatusEntry
    typealias Intent = PocketAgentMacStatusWidgetConfigurationIntent

    private let container: ResolvedAppGroupContainer
    private let keychain: MacSharedSessionKeychain

    init(
        container: ResolvedAppGroupContainer = AppGroupContainerResolver.resolve(),
        keychain: MacSharedSessionKeychain = .shared
    ) {
        self.container = container
        self.keychain = keychain
    }

    func placeholder(in context: Context) -> PocketAgentMacStatusEntry {
        PocketAgentMacStatusEntry(
            date: Date(),
            snapshot: WidgetSummaryMapper.placeholder(),
            configuration: WidgetStatusConfiguration()
        )
    }

    func snapshot(
        for configuration: PocketAgentMacStatusWidgetConfigurationIntent,
        in context: Context
    ) async -> PocketAgentMacStatusEntry {
        let now = Date()
        let config = configuration.coreConfiguration
        if context.isPreview {
            return PocketAgentMacStatusEntry(
                date: now,
                snapshot: WidgetSummaryMapper.placeholder(at: now),
                configuration: config
            )
        }
        let lockChecker = MacSharedAppLockStateChecker(paths: container.paths)
        if lockChecker.isLockedForHeadlessExecution() {
            return PocketAgentMacStatusEntry(
                date: now,
                snapshot: WidgetSummaryMapper.locked(profile: nil, fetchedAt: now),
                configuration: config
            )
        }
        let store = WidgetSummarySnapshotStore(paths: container.paths)
        let cached = store.load() ?? WidgetSummaryMapper.unconfigured(at: now)
        return PocketAgentMacStatusEntry(date: now, snapshot: cached, configuration: config)
    }

    func timeline(
        for configuration: PocketAgentMacStatusWidgetConfigurationIntent,
        in context: Context
    ) async -> Timeline<PocketAgentMacStatusEntry> {
        let now = Date()
        let coordinator = WidgetSummaryRefreshCoordinator(
            paths: container.paths,
            cookieProvider: keychain,
            lockChecker: MacSharedAppLockStateChecker(paths: container.paths),
            includeCIStatus: true
        )
        let snapshot = await coordinator.refreshForTimeline(now: now)
        let entry = PocketAgentMacStatusEntry(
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

struct PocketAgentMacStatusWidget: Widget {
    nonisolated static let kind = MacPaidExtensionIdentifiers.statusWidgetKind

    var body: some WidgetConfiguration {
        #if canImport(AppIntents)
        AppIntentConfiguration(
            kind: Self.kind,
            intent: PocketAgentMacStatusWidgetConfigurationIntent.self,
            provider: PocketAgentMacSummaryProvider()
        ) { entry in
            PocketAgentMacStatusWidgetView(entry: entry)
        }
        .configurationDisplayName("PocketAgent Status")
        .description("Live counts-only approvals and active agents with Refresh, Quick Capture, and an optional pinned shortcut.")
        .supportedFamilies([.systemSmall, .systemMedium, .systemLarge])
        #else
        StaticConfiguration(kind: Self.kind, provider: MacFallbackSummaryProvider()) { entry in
            PocketAgentMacStatusWidgetView(entry: entry)
        }
        .configurationDisplayName("PocketAgent Status")
        .description("Counts-only pending approvals, active agents, and server reachability.")
        .supportedFamilies([.systemSmall, .systemMedium, .systemLarge])
        #endif
    }
}

#if !canImport(AppIntents)
private struct MacFallbackSummaryProvider: TimelineProvider {
    func placeholder(in context: Context) -> PocketAgentMacStatusEntry {
        PocketAgentMacStatusEntry(date: Date(), snapshot: WidgetSummaryMapper.placeholder())
    }

    func getSnapshot(in context: Context, completion: @escaping @Sendable (PocketAgentMacStatusEntry) -> Void) {
        completion(PocketAgentMacStatusEntry(date: Date(), snapshot: WidgetSummaryMapper.placeholder()))
    }

    func getTimeline(in context: Context, completion: @escaping @Sendable (Timeline<PocketAgentMacStatusEntry>) -> Void) {
        let now = Date()
        let entry = PocketAgentMacStatusEntry(date: now, snapshot: WidgetSummaryMapper.unconfigured(at: now))
        completion(Timeline(entries: [entry], policy: .after(now.addingTimeInterval(1800))))
    }
}
#endif

// MARK: - Desktop & Notification Center Views (Counts Only; NEVER Approve/Deny)

private struct PocketAgentMacStatusWidgetView: View {
    @Environment(\.widgetFamily) private var family
    @Environment(\.widgetRenderingMode) private var renderingMode
    let entry: PocketAgentMacStatusEntry

    private var model: MacWidgetDisplayModel {
        MacWidgetDisplayModel(
            snapshot: entry.snapshot,
            configuration: entry.configuration,
            isLocked: entry.snapshot.reachability == .locked
        )
    }

    private var accentColor: Color {
        renderingMode == .fullColor
            ? Color(red: 0x0A / 255.0, green: 0x66 / 255.0, blue: 0xFF / 255.0)
            : .primary
    }

    private var statusColor: Color {
        guard renderingMode == .fullColor else { return .secondary }
        switch model.reachability {
        case .online:
            return Color(red: 0x1F / 255.0, green: 0xA8 / 255.0, blue: 0x55 / 255.0)
        case .degraded:
            return Color(red: 0xB2 / 255.0, green: 0x6A / 255.0, blue: 0x00 / 255.0)
        case .offline:
            return Color(red: 0xE0 / 255.0, green: 0x2D / 255.0, blue: 0x23 / 255.0)
        case .locked, .unauthenticated, .unconfigured:
            return .secondary
        }
    }

    private var warningColor: Color {
        renderingMode == .fullColor
            ? Color(red: 0xB2 / 255.0, green: 0x6A / 255.0, blue: 0x00 / 255.0)
            : .primary
    }

    private var dangerColor: Color {
        renderingMode == .fullColor
            ? Color(red: 0xE0 / 255.0, green: 0x2D / 255.0, blue: 0x23 / 255.0)
            : .primary
    }

    private var tileBackground: some ShapeStyle {
        .quaternary.opacity(renderingMode == .fullColor ? 0.55 : 0.35)
    }

    var body: some View {
        Group {
            switch family {
            case .systemLarge:
                largeView
            case .systemMedium:
                mediumView
            default:
                smallView
            }
        }
        .widgetURL(model.defaultTapURL)
        .containerBackground(.fill.tertiary, for: .widget)
    }

    // MARK: Small Desktop / Notification Center Widget

    private var smallView: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Circle()
                    .fill(statusColor)
                    .frame(width: 8, height: 8)
                Text(model.serverTitle)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                Spacer(minLength: 2)
                compactRefreshButton
            }

            if model.isRestricted {
                Spacer(minLength: 2)
                restrictedBlock(compact: true)
                Spacer(minLength: 2)
            } else {
                VStack(alignment: .leading, spacing: 4) {
                    metricRow(
                        label: "Approvals",
                        value: model.pendingApprovals ?? 0,
                        tint: (model.pendingApprovals ?? 0) > 0 ? warningColor : .primary
                    )
                    metricRow(
                        label: "Active",
                        value: model.activeAgents ?? 0,
                        tint: (model.activeAgents ?? 0) > 0 ? accentColor : .primary
                    )
                }
                Spacer(minLength: 0)
            }

            HStack(spacing: 6) {
                VStack(alignment: .leading, spacing: 0) {
                    Text(model.statusCaption)
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(statusColor)
                        .lineLimit(1)
                    if model.showsCounts {
                        Text(model.fetchedAt, style: .time)
                            .font(.system(size: 9))
                            .foregroundStyle(.secondary)
                    }
                }
                Spacer(minLength: 2)
                smallQuickActionButtons
            }
        }
        .padding(2)
    }

    // MARK: Medium Desktop / Notification Center Widget

    private var mediumView: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Circle()
                    .fill(statusColor)
                    .frame(width: 8, height: 8)
                Text(model.serverTitle)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                Text("· \(model.statusCaption)")
                    .font(.caption.weight(.medium))
                    .foregroundStyle(statusColor)
                    .lineLimit(1)
                Spacer(minLength: 4)
                if model.showsCounts {
                    if let hosts = model.hostSummaryLabel {
                        Text(hosts)
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(.secondary)
                    } else {
                        Text(model.fetchedAt, style: .time)
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                }
                labeledRefreshButton
            }

            HStack(spacing: 8) {
                if model.isRestricted {
                    Link(destination: WidgetDeepLinks.agentsURL()) {
                        restrictedBlock(compact: false)
                            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
                            .padding(10)
                            .background(tileBackground, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    }
                    .buttonStyle(.plain)
                } else {
                    Link(destination: WidgetDeepLinks.agentsURL()) {
                        statTile(
                            title: "Approvals",
                            value: model.pendingApprovals ?? 0,
                            subtitle: (model.pendingApprovals ?? 0) == 1 ? "Needs you" : "Waiting",
                            tint: (model.pendingApprovals ?? 0) > 0 ? warningColor : .primary
                        )
                    }
                    .buttonStyle(.plain)

                    Link(destination: WidgetDeepLinks.agentsURL()) {
                        statTile(
                            title: "Active",
                            value: model.activeAgents ?? 0,
                            subtitle: "\(model.activeCodingAgents ?? 0) code · \(model.activePocketAgents ?? 0) agent",
                            tint: (model.activeAgents ?? 0) > 0 ? accentColor : .primary
                        )
                    }
                    .buttonStyle(.plain)
                }

                mediumActionColumn
            }
        }
        .padding(2)
    }

    // MARK: Large Desktop / Notification Center Widget

    private var largeView: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Circle()
                    .fill(statusColor)
                    .frame(width: 9, height: 9)
                VStack(alignment: .leading, spacing: 1) {
                    Text(model.serverTitle)
                        .font(.headline)
                        .foregroundStyle(.primary)
                        .lineLimit(1)
                    HStack(spacing: 6) {
                        Text(model.statusCaption)
                            .font(.caption.weight(.medium))
                            .foregroundStyle(statusColor)
                        if model.showsCounts {
                            Text("· Updated \(model.fetchedAt, style: .time)")
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                        }
                    }
                }
                Spacer(minLength: 4)
                labeledRefreshButton
            }

            if model.isRestricted {
                Link(destination: WidgetDeepLinks.agentsURL()) {
                    restrictedBlock(compact: false)
                        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
                        .padding(14)
                        .background(tileBackground, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                }
                .buttonStyle(.plain)
            } else {
                VStack(spacing: 8) {
                    HStack(spacing: 8) {
                        Link(destination: WidgetDeepLinks.agentsURL()) {
                            statTile(
                                title: "Approvals",
                                value: model.pendingApprovals ?? 0,
                                subtitle: (model.pendingApprovals ?? 0) == 1 ? "1 waiting for review" : "Review in PocketAgent",
                                tint: (model.pendingApprovals ?? 0) > 0 ? warningColor : .primary
                            )
                        }
                        .buttonStyle(.plain)

                        Link(destination: WidgetDeepLinks.agentsURL()) {
                            statTile(
                                title: "Active Agents",
                                value: model.activeAgents ?? 0,
                                subtitle: "\(model.activeCodingAgents ?? 0) coding · \(model.activePocketAgents ?? 0) pocket",
                                tint: (model.activeAgents ?? 0) > 0 ? accentColor : .primary
                            )
                        }
                        .buttonStyle(.plain)
                    }

                    HStack(spacing: 8) {
                        Link(destination: WidgetDeepLinks.agentsURL()) {
                            infoTile(
                                title: "Activity",
                                primary: "\(model.unreadCount ?? 0) unread · \(model.queuedCount ?? 0) queued",
                                secondary: model.hostSummaryLabel ?? "Standalone server",
                                tint: .primary
                            )
                        }
                        .buttonStyle(.plain)

                        Link(destination: WidgetDeepLinks.inboxURL()) {
                            infoTile(
                                title: "CI Watch",
                                primary: model.ciSummaryLabel ?? "No CI status",
                                secondary: model.ciHasFailure ? "Open Attention Inbox" : "Counts only",
                                tint: model.ciHasFailure ? dangerColor : .primary
                            )
                        }
                        .buttonStyle(.plain)
                    }
                }
            }

            HStack(spacing: 8) {
                Link(destination: model.quickCaptureURL) {
                    HStack(spacing: 6) {
                        Image(systemName: "square.and.pencil")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(accentColor)
                        Text("Quick Capture")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.primary)
                            .lineLimit(1)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 9)
                    .background(tileBackground, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                }
                .buttonStyle(.plain)

                if model.allowsPinnedShortcutTap, let pinnedURL = model.pinnedShortcut.deepLinkURL {
                    Link(destination: pinnedURL) {
                        HStack(spacing: 6) {
                            Image(systemName: model.pinnedShortcut.systemImage)
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(.primary)
                            Text(model.pinnedShortcut.displayTitle)
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(.primary)
                                .lineLimit(1)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 9)
                        .background(tileBackground, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    }
                    .buttonStyle(.plain)
                } else {
                    Link(destination: WidgetDeepLinks.agentsURL()) {
                        HStack(spacing: 6) {
                            Image(systemName: "checkmark.shield")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(.primary)
                            Text("Open PocketAgent")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(.primary)
                                .lineLimit(1)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 9)
                        .background(tileBackground, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    }
                    .buttonStyle(.plain)
                }
            }
        }
        .padding(4)
    }

    // MARK: Interactive Buttons & Action Tiles

    @ViewBuilder
    private var compactRefreshButton: some View {
        #if canImport(AppIntents)
        Button(intent: MacRefreshPocketAgentSummaryIntent()) {
            Image(systemName: "arrow.clockwise")
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(accentColor)
                .frame(width: 24, height: 24)
                .background(tileBackground, in: Circle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Refresh PocketAgent status")
        #endif
    }

    @ViewBuilder
    private var labeledRefreshButton: some View {
        #if canImport(AppIntents)
        Button(intent: MacRefreshPocketAgentSummaryIntent()) {
            HStack(spacing: 3) {
                Image(systemName: "arrow.clockwise")
                    .font(.system(size: 10, weight: .semibold))
                Text("Refresh")
                    .font(.caption2.weight(.semibold))
            }
            .foregroundStyle(accentColor)
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(tileBackground, in: Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Refresh PocketAgent status")
        #endif
    }

    @ViewBuilder
    private var smallQuickActionButtons: some View {
        #if canImport(AppIntents)
        if #available(macOS 15.0, *) {
            HStack(spacing: 4) {
                if model.allowsPinnedShortcutTap {
                    Button(
                        intent: MacOpenPinnedShortcutWidgetIntent(
                            shortcut: MacWidgetPinnedShortcutAppEnum(coreValue: model.pinnedShortcut)
                        )
                    ) {
                        Image(systemName: model.pinnedShortcut.systemImage)
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(.primary)
                            .frame(width: 26, height: 24)
                            .background(tileBackground, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(model.pinnedShortcut.displayTitle)
                }

                Button(intent: MacOpenQuickCaptureWidgetIntent()) {
                    Image(systemName: "square.and.pencil")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(accentColor)
                        .frame(width: 26, height: 24)
                        .background(tileBackground, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Quick Capture")
            }
        } else {
            HStack(spacing: 4) {
                if model.allowsPinnedShortcutTap {
                    Button(
                        intent: MacQueuePinnedShortcutLaunchIntent(
                            shortcut: MacWidgetPinnedShortcutAppEnum(coreValue: model.pinnedShortcut)
                        )
                    ) {
                        Image(systemName: model.pinnedShortcut.systemImage)
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(.primary)
                            .frame(width: 26, height: 24)
                            .background(tileBackground, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(model.pinnedShortcut.displayTitle)
                }

                Button(intent: MacQueueQuickCaptureLaunchIntent()) {
                    Image(systemName: "square.and.pencil")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(accentColor)
                        .frame(width: 26, height: 24)
                        .background(tileBackground, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Quick Capture")
            }
        }
        #else
        EmptyView()
        #endif
    }

    @ViewBuilder
    private var mediumActionColumn: some View {
        if model.allowsPinnedShortcutTap, let pinnedURL = model.pinnedShortcut.deepLinkURL {
            VStack(spacing: 6) {
                Link(destination: model.quickCaptureURL) {
                    HStack(spacing: 4) {
                        Image(systemName: "square.and.pencil")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(accentColor)
                        Text("Capture")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(.primary)
                            .lineLimit(1)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .padding(.horizontal, 6)
                    .background(tileBackground, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                }
                .buttonStyle(.plain)

                Link(destination: pinnedURL) {
                    HStack(spacing: 4) {
                        Image(systemName: model.pinnedShortcut.systemImage)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.primary)
                        Text(model.pinnedShortcut.shortTitle)
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(.primary)
                            .lineLimit(1)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .padding(.horizontal, 6)
                    .background(tileBackground, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                }
                .buttonStyle(.plain)
            }
            .frame(width: 96)
        } else {
            Link(destination: model.quickCaptureURL) {
                VStack(spacing: 6) {
                    Image(systemName: "square.and.pencil")
                        .font(.title3.weight(.semibold))
                        .foregroundStyle(accentColor)
                    Text("Capture")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(.primary)
                }
                .frame(maxWidth: 82, maxHeight: .infinity)
                .background(tileBackground, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            }
            .buttonStyle(.plain)
        }
    }

    private func restrictedBlock(compact: Bool) -> some View {
        VStack(alignment: .leading, spacing: compact ? 3 : 4) {
            HStack(spacing: 5) {
                Image(systemName: model.reachability == .locked ? "lock.fill" : "person.crop.circle.badge.exclamationmark")
                    .font(compact ? .caption.weight(.semibold) : .subheadline.weight(.semibold))
                    .foregroundStyle(.secondary)
                Text(model.restrictedHeadline ?? "PocketAgent")
                    .font(compact ? .caption.weight(.semibold) : .subheadline.weight(.semibold))
                    .foregroundStyle(.primary)
                    .lineLimit(1)
            }
            Text(model.restrictedSubtitle ?? "")
                .font(.caption2)
                .foregroundStyle(.secondary)
                .lineLimit(2)
        }
    }

    private func metricRow(label: String, value: Int, tint: Color) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 5) {
            Text("\(value)")
                .font(.system(size: 22, weight: .bold, design: .rounded))
                .monospacedDigit()
                .foregroundStyle(tint)
            Text(label)
                .font(.caption)
                .foregroundStyle(.secondary)
                .lineLimit(1)
            Spacer(minLength: 0)
        }
    }

    private func statTile(title: String, value: Int, subtitle: String, tint: Color) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title)
                .font(.caption2.weight(.semibold))
                .foregroundStyle(.secondary)
            Text("\(value)")
                .font(.system(size: 26, weight: .bold, design: .rounded))
                .monospacedDigit()
                .foregroundStyle(tint)
            Text(subtitle)
                .font(.caption2)
                .foregroundStyle(.secondary)
                .lineLimit(1)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
        .padding(10)
        .background(tileBackground, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    }

    private func infoTile(title: String, primary: String, secondary: String, tint: Color) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(title)
                .font(.caption2.weight(.semibold))
                .foregroundStyle(.secondary)
            Text(primary)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(tint)
                .lineLimit(1)
            Text(secondary)
                .font(.caption2)
                .foregroundStyle(.secondary)
                .lineLimit(1)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
        .padding(10)
        .background(tileBackground, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    }
}
#endif
