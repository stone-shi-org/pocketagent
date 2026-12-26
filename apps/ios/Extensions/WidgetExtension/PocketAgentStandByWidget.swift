#if canImport(WidgetKit)
#if canImport(AppIntents)
import AppIntents
#endif
import Foundation
import PocketAgentCore
import SwiftUI
import WidgetKit

// MARK: - StandBy Desk Monitor Timeline Entry & Provider (PA-359, PaidRelease)

struct PocketAgentStandByEntry: TimelineEntry, Sendable {
    let date: Date
    let snapshot: WidgetSummarySnapshot

    init(date: Date, snapshot: WidgetSummarySnapshot) {
        self.date = date
        self.snapshot = snapshot
    }
}

#if canImport(AppIntents)
struct PocketAgentStandByWidgetConfigurationIntent: WidgetConfigurationIntent {
    static let title: LocalizedStringResource = "PocketAgent StandBy Monitor"
    static let description = IntentDescription(
        "High-contrast desk monitor showing active fleet agents, blocking approvals, and CI pass/fail status."
    )

    init() {}
}

struct PocketAgentStandByProvider: AppIntentTimelineProvider {
    typealias Entry = PocketAgentStandByEntry
    typealias Intent = PocketAgentStandByWidgetConfigurationIntent

    private let container: ResolvedAppGroupContainer
    private let keychain: SharedSessionKeychain

    init(
        container: ResolvedAppGroupContainer = AppGroupContainerResolver.resolve(),
        keychain: SharedSessionKeychain = .shared
    ) {
        self.container = container
        self.keychain = keychain
    }

    func placeholder(in context: Context) -> PocketAgentStandByEntry {
        PocketAgentStandByEntry(
            date: Date(),
            snapshot: WidgetSummaryMapper.placeholder()
        )
    }

    func snapshot(
        for configuration: PocketAgentStandByWidgetConfigurationIntent,
        in context: Context
    ) async -> PocketAgentStandByEntry {
        let now = Date()
        if context.isPreview {
            return PocketAgentStandByEntry(
                date: now,
                snapshot: WidgetSummaryMapper.placeholder(at: now)
            )
        }
        let lockChecker = SharedAppLockStateChecker(paths: container.paths)
        let serverStore = SharedServerSnapshotStore(paths: container.paths)
        if lockChecker.isLockedForHeadlessExecution() {
            return PocketAgentStandByEntry(
                date: now,
                snapshot: WidgetSummaryMapper.locked(profile: serverStore.load()?.activeProfile, fetchedAt: now)
            )
        }
        let store = WidgetSummarySnapshotStore(paths: container.paths)
        let cached = store.load() ?? WidgetSummaryMapper.unconfigured(at: now)
        return PocketAgentStandByEntry(date: now, snapshot: cached)
    }

    func timeline(
        for configuration: PocketAgentStandByWidgetConfigurationIntent,
        in context: Context
    ) async -> Timeline<PocketAgentStandByEntry> {
        let now = Date()
        let coordinator = WidgetSummaryRefreshCoordinator(
            paths: container.paths,
            cookieProvider: keychain,
            includeCIStatus: true
        )
        let snapshot = await coordinator.refreshForTimeline(now: now)
        let entry = PocketAgentStandByEntry(date: now, snapshot: snapshot)
        let nextRefresh = WidgetSummaryMapper.nextRefreshDate(for: snapshot, now: now)
        return Timeline(entries: [entry], policy: .after(nextRefresh))
    }
}
#endif

// MARK: - StandBy Widget Definition

struct PocketAgentStandByWidget: Widget {
    nonisolated static let kind = "com.shifamily.pocketagent.standby"

    var body: some WidgetConfiguration {
        #if canImport(AppIntents)
        AppIntentConfiguration(
            kind: Self.kind,
            intent: PocketAgentStandByWidgetConfigurationIntent.self,
            provider: PocketAgentStandByProvider()
        ) { entry in
            PocketAgentStandByWidgetView(entry: entry)
        }
        .configurationDisplayName("PocketAgent StandBy")
        .description("High-contrast StandBy desk monitor for active agents, blocking approvals, and CI status (Night Mode aware).")
        .supportedFamilies([.systemSmall, .systemMedium])
        #else
        StaticConfiguration(kind: Self.kind, provider: FallbackStandByProvider()) { entry in
            PocketAgentStandByWidgetView(entry: entry)
        }
        .configurationDisplayName("PocketAgent StandBy")
        .description("High-contrast StandBy desk monitor for active agents, blocking approvals, and CI status.")
        .supportedFamilies([.systemSmall, .systemMedium])
        #endif
    }
}

#if !canImport(AppIntents)
private struct FallbackStandByProvider: TimelineProvider {
    func placeholder(in context: Context) -> PocketAgentStandByEntry {
        PocketAgentStandByEntry(date: Date(), snapshot: WidgetSummaryMapper.placeholder())
    }

    func getSnapshot(in context: Context, completion: @escaping @Sendable (PocketAgentStandByEntry) -> Void) {
        completion(PocketAgentStandByEntry(date: Date(), snapshot: WidgetSummaryMapper.placeholder()))
    }

    func getTimeline(in context: Context, completion: @escaping @Sendable (Timeline<PocketAgentStandByEntry>) -> Void) {
        let now = Date()
        let entry = PocketAgentStandByEntry(date: now, snapshot: WidgetSummaryMapper.unconfigured(at: now))
        completion(Timeline(entries: [entry], policy: .after(now.addingTimeInterval(1800))))
    }
}
#endif

// MARK: - High-Contrast StandBy Presentation Views (Night Mode aware; zero private strings)

private struct PocketAgentStandByWidgetView: View {
    @Environment(\.widgetFamily) private var family
    @Environment(\.showsWidgetContainerBackground) private var showsWidgetContainerBackground
    @Environment(\.widgetRenderingMode) private var widgetRenderingMode

    let entry: PocketAgentStandByEntry

    private var model: StandByWidgetModel {
        StandByWidgetModel.from(
            snapshot: entry.snapshot,
            showsContainerBackground: showsWidgetContainerBackground,
            renderingMode: mappedRenderingMode
        )
    }

    private var mappedRenderingMode: StandByWidgetRenderingMode {
        switch widgetRenderingMode {
        case .fullColor:
            return .fullColor
        case .accented:
            return .accented
        case .vibrant:
            return .vibrant
        default:
            return .accented
        }
    }

    private func color(for tone: StandByColorTone) -> Color {
        if model.renderPolicy.isNightModeTinted {
            return .primary
        }
        switch tone {
        case .amber:
            return Color(red: 1.0, green: 0.72, blue: 0.0)
        case .red:
            return Color(red: 1.0, green: 0.27, blue: 0.23)
        case .blue:
            return Color(red: 0.25, green: 0.62, blue: 1.0)
        case .green:
            return Color(red: 0.19, green: 0.85, blue: 0.44)
        case .neutral:
            return Color(white: 0.78)
        }
    }

    private var primaryForeground: Color {
        model.renderPolicy.isNightModeTinted ? .primary : .white
    }

    private var secondaryForeground: Color {
        model.renderPolicy.isNightModeTinted ? .secondary : Color(white: 0.68)
    }

    var body: some View {
        Group {
            switch family {
            case .systemMedium:
                mediumStandByView
            default:
                smallStandByView
            }
        }
        .widgetURL(model.primaryDeepLinkURL)
        .containerBackground(for: .widget) {
            if model.renderPolicy.usesTransparentCardFill {
                Color.clear
            } else {
                Color.black
            }
        }
    }

    // MARK: StandBy systemSmall (High-Contrast Desk Glance)

    private var smallStandByView: some View {
        let heroTone = color(for: model.tone)
        let policy = model.renderPolicy

        return VStack(alignment: .leading, spacing: 6) {
            // Header: high-contrast state icon + label + interactive Refresh button
            HStack(spacing: 5) {
                Image(systemName: model.statusIcon)
                    .font(.system(size: 15, weight: .bold))
                    .foregroundStyle(heroTone)
                    .widgetAccentable(policy.accentsHeroContent)
                Text(model.statusBadgeText)
                    .font(.system(size: 12, weight: .heavy, design: .rounded))
                    .foregroundStyle(heroTone)
                    .lineLimit(1)
                    .minimumScaleFactor(0.75)
                    .widgetAccentable(policy.accentsHeroContent)
                Spacer(minLength: 2)
                compactRefreshButton
            }

            Spacer(minLength: 0)

            if model.isRestricted {
                VStack(alignment: .leading, spacing: 4) {
                    Image(systemName: model.statusIcon)
                        .font(.system(size: 32, weight: .bold))
                        .foregroundStyle(primaryForeground)
                        .widgetAccentable(policy.accentsHeroContent)
                    Text(model.restrictedHeadline ?? model.statusBadgeText)
                        .font(.system(size: 16, weight: .heavy, design: .rounded))
                        .foregroundStyle(primaryForeground)
                        .lineLimit(1)
                    Text("POCKETAGENT")
                        .font(.system(size: 10, weight: .semibold, design: .rounded))
                        .foregroundStyle(secondaryForeground)
                }
            } else {
                VStack(alignment: .leading, spacing: 2) {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text("\(model.heroCount ?? 0)")
                            .font(.system(size: policy.heroNumberFontSizeSmall, weight: .black, design: .rounded))
                            .monospacedDigit()
                            .foregroundStyle(
                                (model.hasBlockingApprovalAlert || model.state == .ciFailed)
                                    ? heroTone
                                    : primaryForeground
                            )
                            .minimumScaleFactor(0.6)
                            .lineLimit(1)
                            .widgetAccentable(policy.accentsHeroContent)

                        if model.hasBlockingApprovalAlert && model.activeAgentsCount > 0 {
                            Text("\(model.activeAgentsCount) RUN")
                                .font(.system(size: 12, weight: .bold, design: .rounded))
                                .monospacedDigit()
                                .foregroundStyle(secondaryForeground)
                                .lineLimit(1)
                        }
                    }

                    Text(model.heroCaption)
                        .font(.system(size: 11, weight: .heavy, design: .rounded))
                        .foregroundStyle(secondaryForeground)
                        .lineLimit(1)
                }
            }

            Spacer(minLength: 0)

            // Footer: CI badge + relative timestamp
            HStack(spacing: 6) {
                if model.ciBadge.isVisible {
                    ciBadgePill(model.ciBadge, compact: true)
                }
                Spacer(minLength: 2)
                if let updated = model.lastUpdatedDate {
                    Text(updated, style: .relative)
                        .font(.system(size: 10, weight: .semibold, design: .rounded))
                        .monospacedDigit()
                        .foregroundStyle(secondaryForeground)
                        .lineLimit(1)
                        .minimumScaleFactor(0.75)
                }
            }
        }
        .padding(policy.isStandByFullBleed ? 2 : 4)
    }

    // MARK: StandBy systemMedium (Dual-Deck Fleet + Blocking Approvals + CI)

    private var mediumStandByView: some View {
        let heroTone = color(for: model.tone)
        let policy = model.renderPolicy

        return VStack(alignment: .leading, spacing: 8) {
            // Top bar: Status icon + badge, fleet hosts count, relative timestamp, Refresh
            HStack(spacing: 6) {
                Image(systemName: model.statusIcon)
                    .font(.system(size: 15, weight: .bold))
                    .foregroundStyle(heroTone)
                    .widgetAccentable(policy.accentsHeroContent)
                Text(model.statusBadgeText)
                    .font(.system(size: 13, weight: .heavy, design: .rounded))
                    .foregroundStyle(heroTone)
                    .lineLimit(1)
                    .widgetAccentable(policy.accentsHeroContent)

                if let hostsBadge = model.hostsCountBadge {
                    Text("· \(hostsBadge)")
                        .font(.system(size: 11, weight: .bold, design: .rounded))
                        .monospacedDigit()
                        .foregroundStyle(secondaryForeground)
                        .lineLimit(1)
                }

                Spacer(minLength: 4)

                if let updated = model.lastUpdatedDate {
                    Text(updated, style: .relative)
                        .font(.system(size: 11, weight: .semibold, design: .rounded))
                        .monospacedDigit()
                        .foregroundStyle(secondaryForeground)
                        .lineLimit(1)
                }

                compactRefreshButton
            }

            if model.isRestricted {
                HStack(spacing: 14) {
                    Image(systemName: model.statusIcon)
                        .font(.system(size: 38, weight: .bold))
                        .foregroundStyle(primaryForeground)
                        .widgetAccentable(policy.accentsHeroContent)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(model.restrictedHeadline ?? model.statusBadgeText)
                            .font(.system(size: 22, weight: .heavy, design: .rounded))
                            .foregroundStyle(primaryForeground)
                        Text("POCKETAGENT")
                            .font(.system(size: 12, weight: .bold, design: .rounded))
                            .foregroundStyle(secondaryForeground)
                    }
                    Spacer(minLength: 0)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .padding(.horizontal, 12)
                .background(cardBackground(tone: .neutral))
            } else {
                HStack(spacing: 10) {
                    // Left tile: Fleet Active Agents -> pocketagent://agents
                    Link(destination: model.agentsDeepLinkURL) {
                        VStack(alignment: .leading, spacing: 2) {
                            HStack(spacing: 4) {
                                Image(systemName: "bolt.fill")
                                    .font(.system(size: 12, weight: .bold))
                                    .foregroundStyle(
                                        model.activeAgentsCount > 0 ? color(for: .blue) : secondaryForeground
                                    )
                                Text("ACTIVE")
                                    .font(.system(size: 11, weight: .heavy, design: .rounded))
                                    .foregroundStyle(secondaryForeground)
                            }
                            Spacer(minLength: 0)
                            Text("\(model.activeAgentsCount)")
                                .font(.system(size: policy.heroNumberFontSizeMedium, weight: .black, design: .rounded))
                                .monospacedDigit()
                                .foregroundStyle(primaryForeground)
                                .lineLimit(1)
                                .minimumScaleFactor(0.65)
                                .widgetAccentable(model.state == .running)
                            Text(model.activeAgentsCount == 1 ? "AGENT" : "AGENTS")
                                .font(.system(size: 11, weight: .bold, design: .rounded))
                                .foregroundStyle(secondaryForeground)
                        }
                        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
                        .padding(10)
                        .background(cardBackground(tone: model.activeAgentsCount > 0 ? .blue : .neutral))
                    }

                    // Right tile: Blocking Approval Alert + CI Pass/Fail Badge -> pocketagent://inbox
                    Link(destination: model.inboxDeepLinkURL) {
                        VStack(alignment: .leading, spacing: 4) {
                            HStack(spacing: 5) {
                                Image(
                                    systemName: model.hasBlockingApprovalAlert
                                        ? "exclamationmark.triangle.fill"
                                        : "checkmark.shield.fill"
                                )
                                .font(.system(size: 13, weight: .bold))
                                .foregroundStyle(
                                    model.hasBlockingApprovalAlert
                                        ? color(for: .amber)
                                        : secondaryForeground
                                )
                                .widgetAccentable(model.hasBlockingApprovalAlert)

                                Text("APPROVALS")
                                    .font(.system(size: 11, weight: .heavy, design: .rounded))
                                    .foregroundStyle(
                                        model.hasBlockingApprovalAlert
                                            ? color(for: .amber)
                                            : secondaryForeground
                                    )
                                    .lineLimit(1)
                                    .widgetAccentable(model.hasBlockingApprovalAlert)
                            }

                            Text("\(model.pendingApprovalsCount)")
                                .font(.system(size: policy.heroNumberFontSizeMedium - 6, weight: .black, design: .rounded))
                                .monospacedDigit()
                                .foregroundStyle(
                                    model.hasBlockingApprovalAlert
                                        ? color(for: .amber)
                                        : primaryForeground
                                )
                                .lineLimit(1)
                                .minimumScaleFactor(0.65)
                                .widgetAccentable(model.hasBlockingApprovalAlert)

                            Spacer(minLength: 0)

                            if model.ciBadge.isVisible {
                                HStack(spacing: 4) {
                                    ciBadgePill(model.ciBadge, compact: false)
                                    if let ciDate = model.ciUpdatedDate,
                                       let lastUpdated = model.lastUpdatedDate,
                                       lastUpdated.timeIntervalSince(ciDate) >= 60 {
                                        Text(ciDate, style: .relative)
                                            .font(.system(size: 9, weight: .semibold, design: .rounded))
                                            .monospacedDigit()
                                            .foregroundStyle(secondaryForeground)
                                            .lineLimit(1)
                                            .minimumScaleFactor(0.7)
                                    }
                                }
                            }
                        }
                        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
                        .padding(10)
                        .background(
                            cardBackground(
                                tone: model.hasBlockingApprovalAlert
                                    ? .amber
                                    : (model.ciBadge.isFailure ? .red : .neutral)
                            )
                        )
                    }
                }
            }
        }
        .padding(policy.isStandByFullBleed ? 2 : 4)
    }

    // MARK: Shared StandBy Subcomponents

    private func ciBadgePill(_ badge: StandByCIBadgeState, compact: Bool) -> some View {
        let tint = color(for: badge.tone)
        let policy = model.renderPolicy
        return HStack(spacing: 4) {
            Image(systemName: badge.systemImage)
                .font(.system(size: compact ? 10 : 11, weight: .bold))
            Text(badge.shortLabel)
                .font(.system(size: compact ? 10 : 11, weight: .heavy, design: .rounded))
                .monospacedDigit()
                .lineLimit(1)
                .minimumScaleFactor(0.75)
        }
        .foregroundStyle(tint)
        .padding(.horizontal, compact ? 6 : 8)
        .padding(.vertical, compact ? 2 : 3)
        .background(
            Capsule()
                .fill(policy.usesTransparentCardFill ? Color.clear : tint.opacity(0.18))
                .overlay(
                    Capsule()
                        .stroke(tint.opacity(policy.borderStrokeOpacity), lineWidth: 1.25)
                )
        )
        .widgetAccentable(badge.isFailure || badge.isPass)
    }

    private func cardBackground(tone: StandByColorTone) -> some View {
        let policy = model.renderPolicy
        let strokeColor = color(for: tone)
        return RoundedRectangle(cornerRadius: 14, style: .continuous)
            .fill(
                policy.usesTransparentCardFill
                    ? Color.clear
                    : Color.white.opacity(policy.cardFillOpacity)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .stroke(strokeColor.opacity(policy.borderStrokeOpacity), lineWidth: 1.25)
            )
    }

    @ViewBuilder
    private var compactRefreshButton: some View {
        #if canImport(AppIntents)
        let policy = model.renderPolicy
        Button(intent: RefreshPocketAgentSummaryIntent()) {
            Image(systemName: "arrow.clockwise")
                .font(.system(size: 11, weight: .bold))
                .foregroundStyle(primaryForeground)
                .frame(width: 24, height: 24)
                .background(
                    Circle()
                        .fill(policy.usesTransparentCardFill ? Color.clear : Color.white.opacity(0.16))
                        .overlay(
                            Circle()
                                .stroke(primaryForeground.opacity(policy.borderStrokeOpacity), lineWidth: 1)
                        )
                )
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Refresh PocketAgent StandBy monitor")
        #endif
    }
}
#endif
