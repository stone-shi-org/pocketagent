#if canImport(UIKit)
import Foundation
import PocketAgentCore
import SwiftUI
import UIKit

// MARK: - Fixed Bottom Sidebar Usage Line (PA-443)

/// Always-visible quiet usage line pinned to the bottom of the wide iPad sidebar.
///
/// Mirrors `MacUsageView` (`PA-435`) via `MacSidebarUsageLineBuilder`:
/// - Below 80%: provider name, percent, and a thin gray bar.
/// - From 80%: turns orange and shows the reset time.
/// - Fixed at the bottom so the sidebar list scrolls behind it.
/// - Tapping opens a popover showing all providers, limits, reset times, and today's cost.
/// - Hidden completely under App Lock or when no provider reports usage.
public struct IPadSidebarUsageFooterView: View {
    @ObservedObject public var appLock: AppLockManager
    @ObservedObject public var usageStore: NativeUsageStore

    public let profile: ServerProfile
    public let selectedHostID: String?
    public let openChatHostID: String?
    public let openChatAgentID: String?
    public let openChatModelID: String?
    public let knownHosts: [FleetHostItem]
    public let observedSessionSpend: NativeUsageSpendBreakdown?

    @Environment(\.colorSchemeContrast) private var colorSchemeContrast
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

    @State private var isPopoverPresented = false

    public init(
        appLock: AppLockManager,
        usageStore: NativeUsageStore,
        profile: ServerProfile,
        selectedHostID: String? = nil,
        openChatHostID: String? = nil,
        openChatAgentID: String? = nil,
        openChatModelID: String? = nil,
        knownHosts: [FleetHostItem] = [],
        observedSessionSpend: NativeUsageSpendBreakdown? = nil
    ) {
        self.appLock = appLock
        self.usageStore = usageStore
        self.profile = profile
        self.selectedHostID = selectedHostID
        self.openChatHostID = openChatHostID
        self.openChatAgentID = openChatAgentID
        self.openChatModelID = openChatModelID
        self.knownHosts = knownHosts
        self.observedSessionSpend = observedSessionSpend
    }

    private var isIncreaseContrast: Bool {
        colorSchemeContrast == .increased
    }

    public var body: some View {
        Group {
            if !appLock.isLocked && !usageStore.renderableProviders.isEmpty {
                TimelineView(.periodic(from: .now, by: 30.0)) { context in
                    if let line = MacSidebarUsageLineBuilder.build(
                        isLocked: appLock.isLocked,
                        providers: usageStore.providers,
                        isHub: profile.kind == .hub,
                        selectedHostID: selectedHostID,
                        openChatHostID: openChatHostID,
                        openChatAgentID: openChatAgentID,
                        openChatModelID: openChatModelID,
                        now: context.date
                    ) {
                        usageLineButton(line)
                    }
                }
            }
        }
        .onChange(of: appLock.isLocked) { _, locked in
            if locked { isPopoverPresented = false }
        }
        .onChange(of: profile.id) { _, _ in
            isPopoverPresented = false
        }
    }

    private func usageLineButton(_ line: MacSidebarUsageLine) -> some View {
        let isWarn = line.isWarning
        let textColor: Color = isWarn ? Color(.systemOrange) : Color(.secondaryLabel)
        let barColor: Color = isWarn
            ? Color(.systemOrange)
            : Color(.secondaryLabel).opacity(isIncreaseContrast ? 0.85 : 0.55)
        let trackColor: Color = Color(.label).opacity(isIncreaseContrast ? 0.22 : 0.12)

        return VStack(spacing: 0) {
            Divider()

            Button {
                guard AppLockPolicy.allowsUsagePresentation(isLocked: appLock.isLocked) else { return }
                HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                isPopoverPresented.toggle()
            } label: {
                VStack(alignment: .leading, spacing: 6) {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text(line.providerDisplayName)
                            .font(.footnote)
                            .foregroundStyle(textColor)
                            .lineLimit(1)
                            .truncationMode(.tail)
                        Spacer(minLength: 6)
                        Text("\(line.roundedPercent)%")
                            .font(.footnote.monospacedDigit())
                            .foregroundStyle(textColor)
                            .lineLimit(1)
                            .fixedSize()
                    }

                    GeometryReader { geo in
                        ZStack(alignment: .leading) {
                            Capsule()
                                .fill(trackColor)
                                .frame(height: 4)
                            if line.fraction > 0 {
                                Capsule()
                                    .fill(barColor)
                                    .frame(
                                        width: max(4, geo.size.width * CGFloat(line.fraction)),
                                        height: 4
                                    )
                                    .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: line.fraction)
                            }
                        }
                    }
                    .frame(height: 4)

                    if isWarn, let resetText = line.resetText, !resetText.isEmpty {
                        Text(resetText)
                            .font(.caption2)
                            .foregroundStyle(Color(.systemOrange))
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }
                }
                .padding(.horizontal, 14)
                .padding(.top, 10)
                .padding(.bottom, 14)
                .frame(minHeight: IPadWideLayoutPolicy.minTapTargetSize)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .pocketPointerEffect(.highlight, in: Rectangle())
            .accessibilityElement(children: .combine)
            .accessibilityLabel(line.accessibilityLabel)
            .accessibilityHint("Tap to inspect all providers, limits, reset times, and today's cost")
            .accessibilityIdentifier("ipadWide.sidebar.usageLine")
            .popover(isPresented: $isPopoverPresented, arrowEdge: .bottom) {
                IPadUsageDetailPopover(
                    appLock: appLock,
                    usageStore: usageStore,
                    profile: profile,
                    knownHosts: knownHosts,
                    observedSessionSpend: observedSessionSpend,
                    onDismiss: { isPopoverPresented = false }
                )
            }
        }
        .background {
            if reduceTransparency {
                Color(.secondarySystemBackground)
            } else {
                Rectangle().fill(.bar)
            }
        }
    }
}

// MARK: - Adaptive Light/Dark Usage Detail Popover

/// Quiet HIG-aligned popover showing every provider, all rate-limit windows & reset
/// countdowns (turning orange from 80%), and Today's Cost. Strictly memory-only.
public struct IPadUsageDetailPopover: View {
    @ObservedObject public var appLock: AppLockManager
    @ObservedObject public var usageStore: NativeUsageStore

    public let profile: ServerProfile
    public let knownHosts: [FleetHostItem]
    public let observedSessionSpend: NativeUsageSpendBreakdown?
    public let onDismiss: () -> Void

    @Environment(\.colorSchemeContrast) private var colorSchemeContrast
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    public init(
        appLock: AppLockManager,
        usageStore: NativeUsageStore,
        profile: ServerProfile,
        knownHosts: [FleetHostItem] = [],
        observedSessionSpend: NativeUsageSpendBreakdown? = nil,
        onDismiss: @escaping () -> Void
    ) {
        self.appLock = appLock
        self.usageStore = usageStore
        self.profile = profile
        self.knownHosts = knownHosts
        self.observedSessionSpend = observedSessionSpend
        self.onDismiss = onDismiss
    }

    private var isIncreaseContrast: Bool {
        colorSchemeContrast == .increased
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
            HStack(spacing: 10) {
                Text("Usage")
                    .font(.headline)
                    .foregroundStyle(.primary)
                Spacer()
                Button {
                    guard !appLock.isLocked else { return }
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    Task {
                        await usageStore.refresh(for: profile, knownHosts: knownHosts)
                    }
                } label: {
                    Group {
                        if usageStore.isLoading {
                            ProgressView()
                        } else {
                            Image(systemName: "arrow.clockwise")
                                .font(.body.weight(.medium))
                        }
                    }
                    .frame(
                        width: IPadWideLayoutPolicy.minTapTargetSize,
                        height: IPadWideLayoutPolicy.minTapTargetSize
                    )
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .foregroundStyle(.primary)
                .pocketPointerEffect(.highlight, in: Circle())
                .disabled(appLock.isLocked || usageStore.isLoading)
                .accessibilityLabel("Refresh Usage")
                .accessibilityIdentifier("ipadWide.usagePopover.refreshButton")

                Button("Done", action: onDismiss)
                    .font(.body.weight(.semibold))
                    .frame(minHeight: IPadWideLayoutPolicy.minTapTargetSize)
                    .pocketPointerEffect(.highlight, in: Capsule())
                    .accessibilityIdentifier("ipadWide.usagePopover.doneButton")
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 6)

            Divider()

            if appLock.isLocked {
                VStack(spacing: 10) {
                    Image(systemName: "lock.fill")
                        .font(.title2)
                        .foregroundStyle(.secondary)
                    Text("Unlock PocketAgent to view usage.")
                        .font(.callout)
                        .foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ScrollView {
                    VStack(alignment: .leading, spacing: 16) {
                        if usageStore.isLoading && usageStore.providers.isEmpty {
                            HStack(spacing: 8) {
                                ProgressView()
                                Text("Fetching provider usage…")
                                    .font(.callout)
                                    .foregroundStyle(.secondary)
                            }
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 28)
                        } else if usageStore.providers.isEmpty {
                            VStack(spacing: 8) {
                                Text("No provider usage reported.")
                                    .font(.subheadline.weight(.semibold))
                                Text("Claude, Codex, Gemini, and Antigravity CLI report limits once authenticated on the host.")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                    .multilineTextAlignment(.center)
                            }
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 20)
                        } else {
                            TimelineView(.periodic(from: .now, by: 30.0)) { context in
                                VStack(alignment: .leading, spacing: 16) {
                                    ForEach(groupedByHost, id: \.hostKey) { group in
                                        VStack(alignment: .leading, spacing: 12) {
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
                                                            .font(.caption.weight(.semibold))
                                                            .foregroundStyle(.secondary)
                                                    }
                                                    Spacer()
                                                }
                                            }

                                            ForEach(group.providers) { provider in
                                                providerSection(provider, now: context.date)
                                            }
                                        }
                                    }
                                }
                            }
                        }

                        Divider()

                        todaysCostSection

                        if let err = usageStore.errorMessage, !err.isEmpty, usageStore.providers.isEmpty {
                            Label(err, systemImage: "exclamationmark.triangle")
                                .font(.caption)
                                .foregroundStyle(Color(.systemOrange))
                        }

                        if !usageStore.partialWarnings.isEmpty {
                            VStack(alignment: .leading, spacing: 4) {
                                ForEach(usageStore.partialWarnings, id: \.self) { warning in
                                    Label(warning, systemImage: "info.circle")
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                }
                            }
                        }
                    }
                    .padding(16)
                }
            }
        }
        .background(Color(.systemBackground))
        .frame(minWidth: 340, idealWidth: 380, maxWidth: 460, minHeight: 380, idealHeight: 440, maxHeight: 560)
        .accessibilityIdentifier("ipadWide.usagePopover")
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

    private func providerSection(_ provider: NativeUsageProviderSnapshot, now: Date) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(provider.displayName)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(.primary)
                Spacer(minLength: 8)
                if !provider.isRenderable {
                    Text("Unavailable")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }

            if provider.isRenderable {
                VStack(alignment: .leading, spacing: 10) {
                    ForEach(provider.effectiveWindows) { window in
                        windowMeterRow(window, now: now)
                    }
                }

                if let spend = provider.spend, spend.hasAnyMetric {
                    spendDetailLine(title: "Billing", breakdown: spend)
                }
            } else if let err = provider.error, !err.isEmpty {
                Text(err)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("ipadWide.usagePopover.provider.\(provider.provider.rawValue)")
    }

    private func windowMeterRow(_ window: NativeUsageWindow, now: Date) -> some View {
        let tone = WorkspaceInspectorInfoBuilder.meterTone(percent: window.percentUsed)
        let isWarn = tone == .warn
        let barColor: Color = isWarn
            ? Color(.systemOrange)
            : Color(.secondaryLabel).opacity(isIncreaseContrast ? 0.85 : 0.60)
        let trackColor: Color = Color(.label).opacity(isIncreaseContrast ? 0.22 : 0.12)
        let valueColor: Color = isWarn ? Color(.systemOrange) : .primary
        let resetDetail = WorkspaceInspectorInfoBuilder.formatResetDetail(for: window, now: now)
        let windowTitle = window.label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? "Limit"
            : window.label

        return VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(windowTitle)
                    .font(.callout)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .truncationMode(.tail)
                Spacer(minLength: 8)
                Text("\(window.roundedPercentUsed)%")
                    .font(.callout.monospacedDigit())
                    .foregroundStyle(valueColor)
            }

            GeometryReader { geo in
                ZStack(alignment: .leading) {
                    Capsule()
                        .fill(trackColor)
                        .frame(height: 4)
                    if window.percentUsed > 0 {
                        Capsule()
                            .fill(barColor)
                            .frame(
                                width: max(4, geo.size.width * CGFloat(window.percentUsed / 100.0)),
                                height: 4
                            )
                            .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: window.percentUsed)
                    }
                }
            }
            .frame(height: 4)

            if let resetDetail, !resetDetail.isEmpty {
                Text(resetDetail)
                    .font(.caption2)
                    .foregroundStyle(isWarn ? Color(.systemOrange) : .secondary)
                    .lineLimit(2)
            }

            if let spend = window.spend, spend.hasAnyMetric {
                spendDetailLine(title: nil, breakdown: spend)
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel(windowTitle)
        .accessibilityValue([
            "\(window.roundedPercentUsed)% used",
            resetDetail,
        ].compactMap { $0 }.joined(separator: ", "))
    }

    private var todaysCostSection: some View {
        let summary = MacSidebarUsageLineBuilder.buildCostSummary(
            providers: usageStore.providers,
            observedSessionSpend: observedSessionSpend
        )

        return VStack(alignment: .leading, spacing: 8) {
            Text("Today's Cost")
                .font(.caption.weight(.semibold))
                .foregroundStyle(.secondary)

            if let providerSpend = summary.providerSpend {
                spendDetailLine(title: "Providers", breakdown: providerSpend)
            }

            if let sessionSpend = summary.sessionSpend {
                spendDetailLine(title: "Open chat", breakdown: sessionSpend)
            }

            if !summary.hasAnyData {
                Text("No cost reported yet. Connected CLI providers report rate-limit windows; active chat costs appear here as turns complete.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityIdentifier("ipadWide.usagePopover.spendSection")
    }

    private func spendDetailLine(title: String?, breakdown: NativeUsageSpendBreakdown) -> some View {
        let costText = breakdown.spendUsd.flatMap(MacSidebarUsageLineBuilder.formatUsd)
        let budgetText = breakdown.budgetUsd.flatMap(MacSidebarUsageLineBuilder.formatUsd)
        let tokenText = MacSidebarUsageLineBuilder.formatTokens(breakdown)
        let primaryValue: String = {
            if let costText, let budgetText {
                return "\(costText) / \(budgetText)"
            }
            if let costText { return costText }
            if let budgetText { return "Budget \(budgetText)" }
            return tokenText ?? "—"
        }()

        return VStack(alignment: .leading, spacing: 2) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                if let title {
                    Text(title)
                        .font(.callout)
                        .foregroundStyle(.secondary)
                }
                Spacer(minLength: 8)
                Text(primaryValue)
                    .font(.callout.monospacedDigit())
                    .foregroundStyle(.primary)
            }
            if costText != nil, let tokenText {
                HStack {
                    Spacer()
                    Text(tokenText)
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(.secondary)
                }
            }
        }
    }
}
#endif
