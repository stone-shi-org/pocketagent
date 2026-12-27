#if canImport(UIKit)
import PocketAgentCore
import SwiftUI

// MARK: - 120 Hz Circular Quota Ring Gauge (Matching Web `UsageBar.tsx`)

/// Crisp, high-contrast SwiftUI concentric circular quota ring matching web Home
/// screen rings (`UsageBar.tsx`: 2-ring 5h/weekly for Claude & Codex, 4-ring model
/// tier gauge for Antigravity CLI).
public struct NativeUsageRingGauge: View {
    public let snapshot: NativeUsageProviderSnapshot
    public var diameter: CGFloat

    public init(snapshot: NativeUsageProviderSnapshot, diameter: CGFloat = 44) {
        self.snapshot = snapshot
        self.diameter = diameter
    }

    public var body: some View {
        let scale = diameter / 44.0
        let specs = snapshot.ringSpecs
        ZStack {
            ForEach(specs) { spec in
                let ringDiameter = CGFloat(spec.radius44 * 2.0) * scale
                let lineWidth = max(1.5, CGFloat(spec.strokeWidth44) * scale)

                Circle()
                    .stroke(PocketTheme.border, lineWidth: lineWidth)
                    .frame(width: ringDiameter, height: ringDiameter)

                if spec.fractionUsed > 0 {
                    Circle()
                        .trim(from: 0, to: CGFloat(spec.fractionUsed))
                        .stroke(
                            Self.strokeColor(for: spec.severity),
                            style: StrokeStyle(lineWidth: lineWidth, lineCap: .round)
                        )
                        .rotationEffect(.degrees(-90))
                        .frame(width: ringDiameter, height: ringDiameter)
                        .animation(.spring(response: 0.36, dampingFraction: 0.85), value: spec.fractionUsed)
                }
            }

            Text(snapshot.abbreviation)
                .font(
                    .system(
                        size: (snapshot.isDenseFourRing ? 9.5 : 11.0) * scale,
                        weight: .bold,
                        design: .rounded
                    )
                )
                .foregroundStyle(Self.labelColor(for: snapshot.worstSeverity))
        }
        .frame(width: diameter, height: diameter)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(accessibilitySummary)
        .accessibilityIdentifier("usage.ring.\(snapshot.provider.rawValue)")
    }

    private var accessibilitySummary: String {
        let windowsText = snapshot.ringSpecs.map { spec in
            let name = spec.window.label.isEmpty ? "Quota" : spec.window.label
            return "\(name) \(spec.window.roundedPercentUsed)% used"
        }.joined(separator: ", ")
        let hostPrefix = snapshot.hostLabel.map { "\($0), " } ?? ""
        return "\(hostPrefix)\(snapshot.displayName): \(windowsText)"
    }

    public static func strokeColor(for severity: NativeUsageSeverity) -> Color {
        switch severity {
        case .ok: return PocketTheme.accent
        case .warn: return PocketTheme.warn
        case .danger: return PocketTheme.danger
        }
    }

    public static func labelColor(for severity: NativeUsageSeverity) -> Color {
        switch severity {
        case .ok: return PocketTheme.text
        case .warn: return PocketTheme.warn
        case .danger: return PocketTheme.danger
        }
    }
}

// MARK: - Compact Summary Card Embedded in `NativeHomeView` Header

/// High-contrast light-mode summary card displaying circular quota rings inside
/// `NativeHomeView` with 1-tap expansion to `NativeUsageDetailSheet`.
public struct NativeUsageSummaryCard: View {
    public let providers: [NativeUsageProviderSnapshot]
    public let hostLabel: String?
    public let isLoading: Bool
    public let onTapExpand: () -> Void

    public init(
        providers: [NativeUsageProviderSnapshot],
        hostLabel: String? = nil,
        isLoading: Bool = false,
        onTapExpand: @escaping () -> Void
    ) {
        self.providers = providers
        self.hostLabel = hostLabel
        self.isLoading = isLoading
        self.onTapExpand = onTapExpand
    }

    public var body: some View {
        Button(action: onTapExpand) {
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 6) {
                    Image(systemName: "gauge.with.dots.needle.67percent")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(PocketTheme.accent)
                    Text("Usage & Quotas")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(PocketTheme.text)
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    if let hostLabel, !hostLabel.isEmpty {
                        Text(hostLabel)
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(PocketTheme.textDim)
                            .lineLimit(1)
                    } else if let worst = providers.map(\.worstPercentUsed).max() {
                        Text("Peak \(Int(worst.rounded()))%")
                            .font(.caption2.weight(.medium).monospacedDigit())
                            .foregroundStyle(PocketTheme.textDim)
                            .lineLimit(1)
                            .fixedSize(horizontal: true, vertical: false)
                    }
                    Image(systemName: "chevron.right")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(PocketTheme.textDim)
                }

                if providers.isEmpty && isLoading {
                    HStack {
                        Spacer()
                        ProgressView()
                            .controlSize(.small)
                        Spacer()
                    }
                    .padding(.vertical, 6)
                } else {
                    HStack(spacing: 12) {
                        ForEach(providers.prefix(4)) { snapshot in
                            VStack(spacing: 4) {
                                NativeUsageRingGauge(snapshot: snapshot, diameter: 42)
                                Text("\(Int(snapshot.worstPercentUsed.rounded()))%")
                                    .font(.system(size: 11, weight: .semibold, design: .rounded).monospacedDigit())
                                    .foregroundStyle(NativeUsageRingGauge.labelColor(for: snapshot.worstSeverity))
                                    .lineLimit(1)
                                    .fixedSize(horizontal: true, vertical: false)
                            }
                            .frame(maxWidth: .infinity)
                        }
                    }
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .background(PocketTheme.background, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .stroke(PocketTheme.border, lineWidth: 1)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
        .accessibilityLabel("Usage and Quotas summary. Tap to inspect per-provider windows and resets.")
        .accessibilityIdentifier("nativeHome.usageSummaryCard")
    }
}

// MARK: - Tap-to-Expand Usage & Quota Detail Sheet

/// Full detail sheet displaying per-provider concentric rings, all rate-limit
/// windows, live reset countdowns, and spend/token breakdown (strictly memory-only,
/// wiped immediately on App Lock, logout, server switch, or deletion).
public struct NativeUsageDetailSheet: View {
    @ObservedObject public var usageStore: NativeUsageStore
    @ObservedObject public var appLock: AppLockManager

    public let profile: ServerProfile
    public let knownHosts: [FleetHostItem]
    public let observedSessionSpend: NativeUsageSpendBreakdown?
    public let onDismiss: () -> Void

    public init(
        usageStore: NativeUsageStore,
        appLock: AppLockManager,
        profile: ServerProfile,
        knownHosts: [FleetHostItem] = [],
        observedSessionSpend: NativeUsageSpendBreakdown? = nil,
        onDismiss: @escaping () -> Void
    ) {
        self.usageStore = usageStore
        self.appLock = appLock
        self.profile = profile
        self.knownHosts = knownHosts
        self.observedSessionSpend = observedSessionSpend
        self.onDismiss = onDismiss
    }

    private var groupedByHost: [(hostKey: String, hostLabel: String?, hostID: String?, providers: [NativeUsageProviderSnapshot])] {
        let all = usageStore.providers
        if profile.kind != .hub {
            return all.isEmpty ? [] : [("local", nil, nil, all)]
        }
        var order: [String] = []
        var map: [String: (label: String?, hostID: String?, items: [NativeUsageProviderSnapshot])] = [:]
        for item in all {
            let key = item.hostID ?? "local"
            if map[key] == nil {
                order.append(key)
                map[key] = (item.hostLabel ?? item.hostID, item.hostID, [])
            }
            map[key]?.items.append(item)
        }
        return order.compactMap { key in
            guard let entry = map[key] else { return nil }
            return (key, entry.label, entry.hostID, entry.items)
        }
    }

    public var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    if usageStore.isLoading && usageStore.providers.isEmpty {
                        HStack(spacing: 10) {
                            ProgressView()
                            Text("Fetching provider quotas…")
                                .font(.subheadline)
                                .foregroundStyle(PocketTheme.textDim)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 40)
                    } else if usageStore.providers.isEmpty {
                        emptyUsageCard
                    } else {
                        TimelineView(.periodic(from: .now, by: 30.0)) { context in
                            VStack(alignment: .leading, spacing: 16) {
                                ForEach(groupedByHost, id: \.hostKey) { group in
                                    VStack(alignment: .leading, spacing: 10) {
                                        if let hostLabel = group.hostLabel, !hostLabel.isEmpty {
                                            HStack(spacing: 6) {
                                                if let badge = HostColorTagResolver.resolveBadge(
                                                    for: profile,
                                                    hostID: group.hostID,
                                                    hostLabel: hostLabel
                                                ) {
                                                    HostColorBadgePill(badge: badge, compact: true)
                                                } else {
                                                    Text(hostLabel)
                                                        .font(.caption.weight(.bold))
                                                        .foregroundStyle(PocketTheme.textDim)
                                                }
                                                Spacer()
                                            }
                                            .padding(.horizontal, 4)
                                        }

                                        ForEach(group.providers) { provider in
                                            providerDetailCard(provider, now: context.date)
                                        }
                                    }
                                }
                            }
                        }
                    }

                    spendBreakdownSection

                    if !usageStore.partialWarnings.isEmpty {
                        VStack(alignment: .leading, spacing: 4) {
                            ForEach(usageStore.partialWarnings, id: \.self) { warning in
                                Label(warning, systemImage: "info.circle")
                                    .font(.caption2)
                                    .foregroundStyle(PocketTheme.textDim)
                            }
                        }
                        .padding(.horizontal, 4)
                    }
                }
                .padding(14)
            }
            .background(PocketTheme.elevated)
            .refreshable {
                guard !appLock.isLocked else { return }
                HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                await usageStore.refresh(for: profile, knownHosts: knownHosts)
            }
            .navigationTitle("Usage & Quotas")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button {
                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                        Task {
                            await usageStore.refresh(for: profile, knownHosts: knownHosts)
                        }
                    } label: {
                        Image(systemName: "arrow.clockwise")
                    }
                    .disabled(usageStore.isLoading)
                    .accessibilityLabel("Refresh Usage")
                    .accessibilityIdentifier("usageDetail.refreshButton")
                }

                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") {
                        onDismiss()
                    }
                    .fontWeight(.semibold)
                    .accessibilityIdentifier("usageDetail.doneButton")
                }
            }
        }
        .tint(PocketTheme.accent)
        .preferredColorScheme(.light)
        .accessibilityIdentifier("usageDetail.sheet")
        .task(id: profile.id) {
            guard AppLockPolicy.allowsUsagePresentation(isLocked: appLock.isLocked) else {
                usageStore.clearAll()
                onDismiss()
                return
            }
            if !usageStore.hasLoadedOnce {
                await usageStore.refresh(for: profile, knownHosts: knownHosts)
            }
        }
        .onChange(of: appLock.isLocked) { _, locked in
            if locked {
                usageStore.clearAll()
                onDismiss()
            }
        }
    }

    // MARK: - Provider Detail Card

    private func providerDetailCard(_ provider: NativeUsageProviderSnapshot, now: Date) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 12) {
                if provider.isRenderable {
                    NativeUsageRingGauge(snapshot: provider, diameter: 54)
                } else {
                    ZStack {
                        Circle()
                            .stroke(PocketTheme.border, lineWidth: 3)
                            .frame(width: 48, height: 48)
                        Text(provider.abbreviation)
                            .font(.caption.weight(.bold))
                            .foregroundStyle(PocketTheme.textDim)
                    }
                }

                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                        Text(provider.displayName)
                            .font(.headline)
                            .foregroundStyle(PocketTheme.text)
                        if provider.isRenderable {
                            Text("\(Int(provider.worstPercentUsed.rounded()))% peak")
                                .font(.caption2.weight(.semibold).monospacedDigit())
                                .foregroundStyle(NativeUsageRingGauge.labelColor(for: provider.worstSeverity))
                                .padding(.horizontal, 7)
                                .padding(.vertical, 2)
                                .background(
                                    NativeUsageRingGauge.strokeColor(for: provider.worstSeverity).opacity(0.12),
                                    in: Capsule()
                                )
                        } else {
                            Text("Unavailable")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(PocketTheme.textDim)
                                .padding(.horizontal, 7)
                                .padding(.vertical, 2)
                                .background(PocketTheme.elevated, in: Capsule())
                        }
                    }

                    if let host = provider.hostLabel, !host.isEmpty {
                        Text("Host: \(host)")
                            .font(.caption)
                            .foregroundStyle(PocketTheme.textDim)
                    } else if let err = provider.error, !provider.available {
                        Text(err)
                            .font(.caption)
                            .foregroundStyle(PocketTheme.textDim)
                            .lineLimit(3)
                    }
                }

                Spacer()
            }

            if provider.isRenderable {
                VStack(spacing: 10) {
                    ForEach(provider.effectiveWindows) { window in
                        windowRow(window, now: now)
                    }
                }

                if let spend = provider.spend, spend.hasAnyMetric {
                    Divider()
                    spendMetricsRow(title: "Provider Billing & Tokens", breakdown: spend)
                }
            }
        }
        .padding(14)
        .background(PocketTheme.background, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .stroke(PocketTheme.border, lineWidth: 1)
        )
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("usageDetail.provider.\(provider.provider.rawValue)")
    }

    private func windowRow(_ window: NativeUsageWindow, now: Date) -> some View {
        let color = NativeUsageRingGauge.strokeColor(for: window.severity)
        let countdown = NativeUsageGaugeLayout.formatResetCountdown(for: window, now: now)

        return VStack(alignment: .leading, spacing: 5) {
            HStack(alignment: .firstTextBaseline) {
                Text(window.label.isEmpty ? "Quota Window" : window.label)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(PocketTheme.text)
                Spacer(minLength: 6)
                Text("\(window.roundedPercentUsed)% used")
                    .font(.caption.weight(.bold).monospacedDigit())
                    .foregroundStyle(color)
                Text("(\(Int(window.percentRemaining.rounded()))% left)")
                    .font(.caption2.monospacedDigit())
                    .foregroundStyle(PocketTheme.textDim)
            }

            GeometryReader { geo in
                ZStack(alignment: .leading) {
                    Capsule()
                        .fill(PocketTheme.border)
                        .frame(height: 7)
                    Capsule()
                        .fill(color)
                        .frame(width: max(0, geo.size.width * CGFloat(window.percentUsed / 100.0)), height: 7)
                }
            }
            .frame(height: 7)

            HStack(spacing: 5) {
                if let countdown {
                    HStack(spacing: 3) {
                        Image(systemName: "clock")
                            .font(.system(size: 10, weight: .semibold))
                        Text("Resets \(countdown)")
                            .font(.caption2.weight(.medium))
                            .lineLimit(1)
                            .fixedSize(horizontal: true, vertical: false)
                    }
                    .foregroundStyle(PocketTheme.accent)
                }
                if let resetLabel = window.resetsAtLabel, !resetLabel.isEmpty {
                    Text(countdown != nil ? "(\(resetLabel))" : "Resets \(resetLabel)")
                        .font(.caption2)
                        .foregroundStyle(PocketTheme.textDim)
                        .lineLimit(1)
                        .truncationMode(.tail)
                }
                Spacer(minLength: 4)
                if let tz = window.timezone, !tz.isEmpty {
                    Text(tz)
                        .font(.caption2)
                        .foregroundStyle(PocketTheme.textDim)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
            }

            if let spend = window.spend, spend.hasAnyMetric {
                spendMetricsRow(title: nil, breakdown: spend)
            }
        }
    }

    // MARK: - Spend & Token Breakdown Section

    private var aggregatedProviderSpend: NativeUsageSpendBreakdown? {
        var totalSpend = 0.0
        var hasSpend = false
        var totalBudget = 0.0
        var hasBudget = false
        var totalTokens = 0
        var hasTokens = false
        var totalIn = 0
        var hasIn = false
        var totalOut = 0
        var hasOut = false

        for provider in usageStore.providers {
            if let s = provider.spend {
                if let usd = s.spendUsd { totalSpend += usd; hasSpend = true }
                if let budget = s.budgetUsd { totalBudget += budget; hasBudget = true }
                if let tok = s.totalTokens { totalTokens += tok; hasTokens = true }
                if let inp = s.inputTokens { totalIn += inp; hasIn = true }
                if let out = s.outputTokens { totalOut += out; hasOut = true }
            }
        }
        guard hasSpend || hasBudget || hasTokens || hasIn || hasOut else { return nil }
        return NativeUsageSpendBreakdown(
            spendUsd: hasSpend ? totalSpend : nil,
            budgetUsd: hasBudget ? totalBudget : nil,
            totalTokens: hasTokens ? totalTokens : nil,
            inputTokens: hasIn ? totalIn : nil,
            outputTokens: hasOut ? totalOut : nil
        )
    }

    private var spendBreakdownSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Image(systemName: "chart.bar.doc.horizontal")
                    .font(.subheadline)
                    .foregroundStyle(PocketTheme.accent)
                Text("Spend & Token Breakdown")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(PocketTheme.text)
            }

            if let providerSpend = aggregatedProviderSpend {
                spendMetricsRow(title: "Reported by Providers", breakdown: providerSpend)
            }

            if let sessionSpend = observedSessionSpend, sessionSpend.hasAnyMetric {
                spendMetricsRow(title: "Active Native Chat Session (In-Memory)", breakdown: sessionSpend)
            }

            if aggregatedProviderSpend == nil && observedSessionSpend == nil {
                Text("Connected CLI providers report percentage rate-limit windows rather than live USD/token billing totals. Active Native Chat turn costs and token counts appear here automatically during a session.")
                    .font(.caption)
                    .foregroundStyle(PocketTheme.textDim)
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(PocketTheme.background, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .stroke(PocketTheme.border, lineWidth: 1)
        )
        .accessibilityIdentifier("usageDetail.spendSection")
    }

    private func spendMetricsRow(title: String?, breakdown: NativeUsageSpendBreakdown) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            if let title {
                Text(title)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(PocketTheme.textDim)
            }
            HStack(spacing: 12) {
                if let spendUsd = breakdown.spendUsd {
                    metricChip(
                        label: "Spend",
                        value: String(format: "$%.4f", spendUsd)
                    )
                }
                if let budgetUsd = breakdown.budgetUsd {
                    metricChip(
                        label: "Budget",
                        value: String(format: "$%.2f", budgetUsd)
                    )
                }
                if let total = breakdown.totalTokens {
                    metricChip(
                        label: "Tokens",
                        value: Self.formatTokenCount(total)
                    )
                } else {
                    if let inp = breakdown.inputTokens {
                        metricChip(label: "In", value: Self.formatTokenCount(inp))
                    }
                    if let out = breakdown.outputTokens {
                        metricChip(label: "Out", value: Self.formatTokenCount(out))
                    }
                }
            }
        }
    }

    private func metricChip(label: String, value: String) -> some View {
        VStack(alignment: .leading, spacing: 1) {
            Text(label)
                .font(.caption2)
                .foregroundStyle(PocketTheme.textDim)
            Text(value)
                .font(.caption.weight(.bold).monospacedDigit())
                .foregroundStyle(PocketTheme.text)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(PocketTheme.elevated, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
    }

    private var emptyUsageCard: some View {
        VStack(spacing: 10) {
            Image(systemName: "gauge.with.dots.needle.0percent")
                .font(.title2)
                .foregroundStyle(PocketTheme.textDim)
            Text("No provider quota readings available yet.")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(PocketTheme.text)
            Text("Claude, Codex, and Antigravity CLI report rate-limit rings once authenticated on the host.")
                .font(.caption)
                .foregroundStyle(PocketTheme.textDim)
                .multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 32)
        .padding(.horizontal, 16)
        .background(PocketTheme.background, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .stroke(PocketTheme.border, lineWidth: 1)
        )
        .accessibilityIdentifier("usageDetail.emptyState")
    }

    private static func formatTokenCount(_ count: Int) -> String {
        if count >= 1_000_000 {
            return String(format: "%.1fM", Double(count) / 1_000_000.0)
        }
        if count >= 1_000 {
            return String(format: "%.1fk", Double(count) / 1_000.0)
        }
        return "\(count)"
    }
}
#endif
