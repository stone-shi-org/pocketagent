#if os(macOS)
import AppKit
import Foundation
import PocketAgentCore
import SwiftUI

// MARK: - Concentric Circular Quota Ring Gauge (Matching Web `UsageBar.tsx`)

/// Concentric SwiftUI circular quota ring matching web `UsageBar.tsx` and iOS
/// `NativeUsageRingGauge` (2-ring 5h/weekly for Claude & Codex, 4-ring model
/// tier gauge for Antigravity CLI). Unknown providers are ignored cleanly by
/// `NativeUsageParser`.
public struct MacUsageRingGauge: View {
    public let snapshot: NativeUsageProviderSnapshot
    public var diameter: CGFloat

    public init(snapshot: NativeUsageProviderSnapshot, diameter: CGFloat = 38) {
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
                    .stroke(Color.secondary.opacity(0.22), lineWidth: lineWidth)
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
        .accessibilityIdentifier("macUsage.ring.\(snapshot.provider.rawValue)")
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
        case .ok: return Color.accentColor
        case .warn: return Color.orange
        case .danger: return Color.red
        }
    }

    public static func labelColor(for severity: NativeUsageSeverity) -> Color {
        switch severity {
        case .ok: return Color.primary
        case .warn: return Color.orange
        case .danger: return Color.red
        }
    }
}

// MARK: - Home Header Quota Rings + Expandable Detail Popover (PA-419)

/// Compact concentric SwiftUI quota ring summary card embedded in
/// `MacNativeHomeView`'s header, expanding into a detail popover showing all
/// windows, live reset countdowns, and spend/token breakdown.
///
/// Strictly memory-only: hides, dismisses the popover, and relies on
/// `NativeUsageStore` wipes on App Lock, logout, server switch, or deletion.
public struct MacUsageView: View {
    @ObservedObject var appState: MacAppState
    @ObservedObject var usageStore: NativeUsageStore

    public let profile: ServerProfile
    public let selectedHostID: String?
    public let hostLabel: String?
    public let knownHosts: [FleetHostItem]
    public let observedSessionSpend: NativeUsageSpendBreakdown?

    @State private var isPopoverPresented = false

    public init(
        appState: MacAppState,
        usageStore: NativeUsageStore,
        profile: ServerProfile,
        selectedHostID: String? = nil,
        hostLabel: String? = nil,
        knownHosts: [FleetHostItem] = [],
        observedSessionSpend: NativeUsageSpendBreakdown? = nil
    ) {
        self.appState = appState
        self.usageStore = usageStore
        self.profile = profile
        self.selectedHostID = selectedHostID
        self.hostLabel = hostLabel
        self.knownHosts = knownHosts
        self.observedSessionSpend = observedSessionSpend
    }

    private var visibleProviders: [NativeUsageProviderSnapshot] {
        usageStore.renderableProviders(forHostID: profile.kind == .hub ? selectedHostID : nil)
    }

    public var body: some View {
        let providers = visibleProviders
        if MacFastPathPolicy.shouldPresentUsageRings(
            renderableCount: providers.count,
            isLoading: usageStore.isLoading && !usageStore.hasLoadedOnce,
            isLocked: appState.isLocked
        ) {
            Button {
                guard AppLockPolicy.allowsUsagePresentation(isLocked: appState.isLocked) else { return }
                isPopoverPresented.toggle()
            } label: {
                VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 5) {
                        Image(systemName: "gauge.with.dots.needle.67percent")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(Color.accentColor)
                        Text("Usage & Quotas")
                            .font(.caption2.weight(.semibold))
                            .lineLimit(1)
                        Spacer(minLength: 4)
                        if let hostLabel, !hostLabel.isEmpty, profile.kind == .hub {
                            Text(hostLabel)
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                        } else if let worst = providers.map(\.worstPercentUsed).max() {
                            Text("Peak \(Int(worst.rounded()))%")
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                        }
                        Image(systemName: "chevron.right")
                            .font(.system(size: 9, weight: .semibold))
                            .foregroundStyle(.secondary)
                    }

                    if providers.isEmpty && usageStore.isLoading {
                        HStack(spacing: 6) {
                            ProgressView().controlSize(.mini)
                            Text("Loading quotas…")
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                        }
                        .frame(maxWidth: .infinity, alignment: .center)
                        .padding(.vertical, 4)
                    } else {
                        HStack(spacing: 8) {
                            ForEach(providers.prefix(4)) { snapshot in
                                VStack(spacing: 3) {
                                    MacUsageRingGauge(snapshot: snapshot, diameter: 36)
                                    Text("\(Int(snapshot.worstPercentUsed.rounded()))%")
                                        .font(.system(size: 10, weight: .semibold, design: .rounded).monospacedDigit())
                                        .foregroundStyle(MacUsageRingGauge.labelColor(for: snapshot.worstSeverity))
                                        .lineLimit(1)
                                }
                                .frame(maxWidth: .infinity)
                            }
                        }
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .stroke(Color(nsColor: .separatorColor), lineWidth: 0.75)
                )
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .help("Click to inspect quota windows, reset countdowns, and spend breakdown")
            .accessibilityElement(children: .combine)
            .accessibilityLabel("Usage and Quotas. Click to open detailed breakdown popover.")
            .accessibilityIdentifier("macUsage.summaryCard")
            .popover(isPresented: $isPopoverPresented, arrowEdge: .trailing) {
                MacUsageDetailPopover(
                    appState: appState,
                    usageStore: usageStore,
                    profile: profile,
                    knownHosts: knownHosts,
                    observedSessionSpend: observedSessionSpend,
                    onDismiss: { isPopoverPresented = false }
                )
            }
            .onChange(of: appState.isLocked) { _, locked in
                if locked { isPopoverPresented = false }
            }
            .onChange(of: appState.memoryWipeSequence) { _, _ in
                isPopoverPresented = false
            }
            .onChange(of: appState.authLogoutSequence) { _, _ in
                isPopoverPresented = false
            }
            .onChange(of: profile.id) { _, _ in
                isPopoverPresented = false
            }
        }
    }
}

// MARK: - Expandable Detail Popover

/// Popover listing per-provider concentric rings, all rate-limit windows, live
/// reset countdowns, and spend/token breakdown (strictly memory-only).
public struct MacUsageDetailPopover: View {
    @ObservedObject var appState: MacAppState
    @ObservedObject var usageStore: NativeUsageStore

    public let profile: ServerProfile
    public let knownHosts: [FleetHostItem]
    public let observedSessionSpend: NativeUsageSpendBreakdown?
    public let onDismiss: () -> Void

    public init(
        appState: MacAppState,
        usageStore: NativeUsageStore,
        profile: ServerProfile,
        knownHosts: [FleetHostItem] = [],
        observedSessionSpend: NativeUsageSpendBreakdown? = nil,
        onDismiss: @escaping () -> Void
    ) {
        self.appState = appState
        self.usageStore = usageStore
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
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                Label("Usage & Quotas", systemImage: "gauge.with.dots.needle.67percent")
                    .font(.headline)
                Spacer()
                Button {
                    guard !appState.isLocked else { return }
                    Task { @MainActor in
                        await usageStore.refresh(for: profile, knownHosts: knownHosts)
                    }
                } label: {
                    if usageStore.isLoading {
                        ProgressView().controlSize(.small)
                    } else {
                        Image(systemName: "arrow.clockwise")
                    }
                }
                .buttonStyle(.borderless)
                .disabled(appState.isLocked || usageStore.isLoading)
                .help("Refresh Usage")
                .accessibilityLabel("Refresh Usage")
                .accessibilityIdentifier("macUsage.popover.refreshButton")

                Button("Done", action: onDismiss)
                    .controlSize(.small)
                    .keyboardShortcut(.escape, modifiers: [])
                    .accessibilityIdentifier("macUsage.popover.doneButton")
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)

            Divider()

            if appState.isLocked {
                VStack(spacing: 8) {
                    Image(systemName: "lock.fill")
                        .font(.title2)
                        .foregroundStyle(.secondary)
                    Text("Unlock PocketAgent to view usage.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ScrollView {
                    VStack(alignment: .leading, spacing: 12) {
                        if usageStore.isLoading && usageStore.providers.isEmpty {
                            HStack(spacing: 8) {
                                ProgressView().controlSize(.small)
                                Text("Fetching provider quotas…")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 32)
                        } else if usageStore.providers.isEmpty {
                            emptyUsageCard
                        } else {
                            // Display-only 30s refresh clock for reset countdown labels.
                            TimelineView(.periodic(from: .now, by: 30.0)) { context in
                                VStack(alignment: .leading, spacing: 14) {
                                    ForEach(groupedByHost, id: \.hostKey) { group in
                                        VStack(alignment: .leading, spacing: 8) {
                                            if let hostLabel = group.hostLabel, !hostLabel.isEmpty {
                                                HStack(spacing: 6) {
                                                    if let badge = HostColorTagResolver.resolveBadge(
                                                        for: profile,
                                                        hostID: group.hostID,
                                                        hostLabel: hostLabel
                                                    ) {
                                                        MacHostColorBadgePill(badge: badge, compact: true)
                                                    } else {
                                                        Text(hostLabel)
                                                            .font(.caption.weight(.bold))
                                                            .foregroundStyle(.secondary)
                                                    }
                                                    Spacer()
                                                }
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

                        if let err = usageStore.errorMessage, !err.isEmpty, usageStore.providers.isEmpty {
                            Label(err, systemImage: "exclamationmark.triangle.fill")
                                .font(.caption2)
                                .foregroundStyle(.orange)
                        }

                        if !usageStore.partialWarnings.isEmpty {
                            VStack(alignment: .leading, spacing: 4) {
                                ForEach(usageStore.partialWarnings, id: \.self) { warning in
                                    Label(warning, systemImage: "info.circle")
                                        .font(.caption2)
                                        .foregroundStyle(.secondary)
                                }
                            }
                        }
                    }
                    .padding(12)
                }
            }
        }
        .frame(width: 390, height: 460)
        .accessibilityIdentifier("macUsage.popover")
        .task(id: profile.id) {
            guard AppLockPolicy.allowsUsagePresentation(isLocked: appState.isLocked) else {
                usageStore.clearAll()
                onDismiss()
                return
            }
            if !usageStore.hasLoadedOnce {
                await usageStore.refresh(for: profile, knownHosts: knownHosts)
            }
        }
        .onChange(of: appState.isLocked) { _, locked in
            if locked {
                usageStore.clearAll()
                onDismiss()
            }
        }
        .onChange(of: appState.memoryWipeSequence) { _, _ in
            if appState.isLocked {
                onDismiss()
            }
        }
    }

    // MARK: - Provider Detail Card

    private func providerDetailCard(_ provider: NativeUsageProviderSnapshot, now: Date) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 10) {
                if provider.isRenderable {
                    MacUsageRingGauge(snapshot: provider, diameter: 48)
                } else {
                    ZStack {
                        Circle()
                            .stroke(Color.secondary.opacity(0.25), lineWidth: 3)
                            .frame(width: 44, height: 44)
                        Text(provider.abbreviation)
                            .font(.caption.weight(.bold))
                            .foregroundStyle(.secondary)
                    }
                }

                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text(provider.displayName)
                            .font(.subheadline.weight(.semibold))
                        if provider.isRenderable {
                            Text("\(Int(provider.worstPercentUsed.rounded()))% peak")
                                .font(.caption2.weight(.semibold).monospacedDigit())
                                .foregroundStyle(MacUsageRingGauge.labelColor(for: provider.worstSeverity))
                                .padding(.horizontal, 6)
                                .padding(.vertical, 1.5)
                                .background(
                                    MacUsageRingGauge.strokeColor(for: provider.worstSeverity).opacity(0.12),
                                    in: Capsule()
                                )
                        } else {
                            Text("Unavailable")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(.secondary)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 1.5)
                                .background(Color.secondary.opacity(0.12), in: Capsule())
                        }
                    }

                    if let err = provider.error, !provider.available {
                        Text(err)
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                            .lineLimit(3)
                    }
                }
                Spacer()
            }

            if provider.isRenderable {
                VStack(spacing: 8) {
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
        .padding(11)
        .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .stroke(Color(nsColor: .separatorColor), lineWidth: 0.75)
        )
    }

    private func windowRow(_ window: NativeUsageWindow, now: Date) -> some View {
        let color = MacUsageRingGauge.strokeColor(for: window.severity)
        let countdown = NativeUsageGaugeLayout.formatResetCountdown(for: window, now: now)

        return VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline) {
                Text(window.label.isEmpty ? "Quota Window" : window.label)
                    .font(.caption.weight(.semibold))
                Spacer(minLength: 6)
                Text("\(window.roundedPercentUsed)% used")
                    .font(.caption2.weight(.bold).monospacedDigit())
                    .foregroundStyle(color)
                Text("(\(Int(window.percentRemaining.rounded()))% left)")
                    .font(.caption2.monospacedDigit())
                    .foregroundStyle(.secondary)
            }

            GeometryReader { geo in
                ZStack(alignment: .leading) {
                    Capsule()
                        .fill(Color.secondary.opacity(0.20))
                        .frame(height: 6)
                    Capsule()
                        .fill(color)
                        .frame(width: max(0, geo.size.width * CGFloat(window.percentUsed / 100.0)), height: 6)
                }
            }
            .frame(height: 6)

            HStack(spacing: 5) {
                if let countdown {
                    HStack(spacing: 3) {
                        Image(systemName: "clock")
                            .font(.system(size: 9, weight: .semibold))
                        Text("Resets \(countdown)")
                            .font(.caption2.weight(.medium))
                            .lineLimit(1)
                    }
                    .foregroundStyle(Color.accentColor)
                }
                if let resetLabel = window.resetsAtLabel, !resetLabel.isEmpty {
                    Text(countdown != nil ? "(\(resetLabel))" : "Resets \(resetLabel)")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
                Spacer(minLength: 4)
                if let tz = window.timezone, !tz.isEmpty {
                    Text(tz)
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
            }

            if let spend = window.spend, spend.hasAnyMetric {
                spendMetricsRow(title: nil, breakdown: spend)
            }
        }
    }

    // MARK: - Spend & Token Breakdown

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
        VStack(alignment: .leading, spacing: 6) {
            Label("Spend & Token Breakdown", systemImage: "chart.bar.doc.horizontal")
                .font(.caption.weight(.semibold))

            if let providerSpend = aggregatedProviderSpend {
                spendMetricsRow(title: "Reported by Providers", breakdown: providerSpend)
            }

            if let sessionSpend = observedSessionSpend, sessionSpend.hasAnyMetric {
                spendMetricsRow(title: "Active Native Chat Session (In-Memory)", breakdown: sessionSpend)
            }

            if aggregatedProviderSpend == nil && observedSessionSpend == nil {
                Text("Connected CLI providers report percentage rate-limit windows rather than live USD/token billing totals. Active Native Chat turn costs and token counts appear here automatically during a session.")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }
        }
        .padding(11)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .stroke(Color(nsColor: .separatorColor), lineWidth: 0.75)
        )
        .accessibilityIdentifier("macUsage.popover.spendSection")
    }

    private func spendMetricsRow(title: String?, breakdown: NativeUsageSpendBreakdown) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            if let title {
                Text(title)
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(.secondary)
            }
            HStack(spacing: 8) {
                if let spendUsd = breakdown.spendUsd {
                    metricChip(label: "Spend", value: String(format: "$%.4f", spendUsd))
                }
                if let budgetUsd = breakdown.budgetUsd {
                    metricChip(label: "Budget", value: String(format: "$%.2f", budgetUsd))
                }
                if let total = breakdown.totalTokens {
                    metricChip(label: "Tokens", value: Self.formatTokenCount(total))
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
                .foregroundStyle(.secondary)
            Text(value)
                .font(.caption.weight(.bold).monospacedDigit())
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 4)
        .background(Color(nsColor: .textBackgroundColor), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
    }

    private var emptyUsageCard: some View {
        VStack(spacing: 8) {
            Image(systemName: "gauge.with.dots.needle.0percent")
                .font(.title2)
                .foregroundStyle(.secondary)
            Text("No provider quota readings available yet.")
                .font(.subheadline.weight(.semibold))
            Text("Claude, Codex, and Antigravity CLI report rate-limit rings once authenticated on the host.")
                .font(.caption)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 24)
        .padding(.horizontal, 14)
        .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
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
