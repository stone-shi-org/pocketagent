#if os(macOS)
import AppKit
import Foundation
import PocketAgentCore
import SwiftUI

// MARK: - Bottom Sidebar Usage Line (Option 1, PA-435)

/// Always-visible quiet usage line pinned to the bottom of the macOS sidebar (PA-435).
///
/// - Below 80%: provider name, percent, and a thin gray bar.
/// - Shows the provider of the open chat and whichever of its limits is fullest;
///   with no chat open (or when the open chat's provider doesn't report usage),
///   shows the fullest reporting provider.
/// - From 80% (`WorkspaceInspectorInfoBuilder.meterWarningThresholdPercent`):
///   turns orange and shows the reset time, staying consistent with
///   `MacToolbarModel.buildComposerStatusLine`'s `.usageWarning` notice.
/// - Click opens `MacUsageDetailPopover` with every provider, all limits & reset
///   times, and today's cost.
/// - Hidden completely when App Lock is active or when no provider reports usage.
/// - Strictly memory-only: dismisses and relies on `NativeUsageStore` wipes on
///   App Lock, logout, server switch, or deletion.
public struct MacUsageView: View {
    @ObservedObject var appState: MacAppState
    @ObservedObject var usageStore: NativeUsageStore

    public let profile: ServerProfile
    public let selectedHostID: String?
    public let openChatHostID: String?
    public let openChatAgentID: String?
    public let openChatModelID: String?
    public let knownHosts: [FleetHostItem]
    public let observedSessionSpend: NativeUsageSpendBreakdown?

    @Environment(\.colorSchemeContrast) private var colorSchemeContrast
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @State private var isPopoverPresented = false

    public init(
        appState: MacAppState,
        usageStore: NativeUsageStore,
        profile: ServerProfile,
        selectedHostID: String? = nil,
        openChatHostID: String? = nil,
        openChatAgentID: String? = nil,
        openChatModelID: String? = nil,
        knownHosts: [FleetHostItem] = [],
        observedSessionSpend: NativeUsageSpendBreakdown? = nil
    ) {
        self.appState = appState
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
            if !appState.isLocked && !usageStore.renderableProviders.isEmpty {
                TimelineView(.periodic(from: .now, by: 30.0)) { context in
                    if let line = MacSidebarUsageLineBuilder.build(
                        isLocked: appState.isLocked,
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

    private func usageLineButton(_ line: MacSidebarUsageLine) -> some View {
        let isWarn = line.isWarning
        let textColor: Color = isWarn ? Color(nsColor: .systemOrange) : .secondary
        let barColor: Color = isWarn
            ? Color(nsColor: .systemOrange)
            : Color.secondary.opacity(isIncreaseContrast ? 0.85 : 0.55)
        let trackColor: Color = Color.primary.opacity(isIncreaseContrast ? 0.22 : 0.11)

        return VStack(spacing: 0) {
            Divider()

            Button {
                guard AppLockPolicy.allowsUsagePresentation(isLocked: appState.isLocked) else { return }
                isPopoverPresented.toggle()
            } label: {
                VStack(alignment: .leading, spacing: 5) {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Text(line.providerDisplayName)
                            .font(.caption)
                            .foregroundStyle(textColor)
                            .lineLimit(1)
                            .truncationMode(.tail)
                        Spacer(minLength: 6)
                        Text("\(line.roundedPercent)%")
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(textColor)
                            .lineLimit(1)
                            .fixedSize()
                    }

                    GeometryReader { geo in
                        ZStack(alignment: .leading) {
                            Capsule()
                                .fill(trackColor)
                                .frame(height: 3.5)
                            if line.fraction > 0 {
                                Capsule()
                                    .fill(barColor)
                                    .frame(
                                        width: max(3, geo.size.width * CGFloat(line.fraction)),
                                        height: 3.5
                                    )
                                    .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: line.fraction)
                            }
                        }
                    }
                    .frame(height: 3.5)

                    if isWarn, let resetText = line.resetText, !resetText.isEmpty {
                        Text(resetText)
                            .font(.caption2)
                            .foregroundStyle(Color(nsColor: .systemOrange))
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .help(line.tooltip)
            .accessibilityElement(children: .combine)
            .accessibilityLabel(line.accessibilityLabel)
            .accessibilityHint("Click to inspect all providers, limits, reset times, and today's cost")
            .accessibilityIdentifier("macUsage.sidebarLine")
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
        }
    }
}

// MARK: - Usage & Today's Cost Detail Popover

/// Quiet HIG-aligned popover listing every provider, all of its limits and reset
/// times (thin gray meters turning orange from 80%), and Today's Cost.
/// Strictly memory-only.
public struct MacUsageDetailPopover: View {
    @ObservedObject var appState: MacAppState
    @ObservedObject var usageStore: NativeUsageStore

    public let profile: ServerProfile
    public let knownHosts: [FleetHostItem]
    public let observedSessionSpend: NativeUsageSpendBreakdown?
    public let onDismiss: () -> Void

    @Environment(\.colorSchemeContrast) private var colorSchemeContrast
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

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
            HStack(spacing: 8) {
                Text("Usage")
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
                        .font(.callout)
                        .foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ScrollView {
                    VStack(alignment: .leading, spacing: 16) {
                        if usageStore.isLoading && usageStore.providers.isEmpty {
                            HStack(spacing: 8) {
                                ProgressView().controlSize(.small)
                                Text("Fetching provider usage…")
                                    .font(.callout)
                                    .foregroundStyle(.secondary)
                            }
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 28)
                        } else if usageStore.providers.isEmpty {
                            emptyUsageView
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
                                                        MacHostColorBadgePill(badge: badge, compact: true)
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
                                .foregroundStyle(Color(nsColor: .systemOrange))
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
                    .padding(14)
                }
            }
        }
        .frame(width: 340, height: 420)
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

    // MARK: - Provider Section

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
        .accessibilityIdentifier("macUsage.popover.provider.\(provider.provider.rawValue)")
    }

    private func windowMeterRow(_ window: NativeUsageWindow, now: Date) -> some View {
        let tone = WorkspaceInspectorInfoBuilder.meterTone(percent: window.percentUsed)
        let isWarn = tone == .warn
        let barColor: Color = isWarn
            ? Color(nsColor: .systemOrange)
            : Color.secondary.opacity(isIncreaseContrast ? 0.85 : 0.60)
        let trackColor: Color = Color.primary.opacity(isIncreaseContrast ? 0.22 : 0.11)
        let valueColor: Color = isWarn ? Color(nsColor: .systemOrange) : .primary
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
                        .frame(height: 3.5)
                    if window.percentUsed > 0 {
                        Capsule()
                            .fill(barColor)
                            .frame(
                                width: max(3, geo.size.width * CGFloat(window.percentUsed / 100.0)),
                                height: 3.5
                            )
                            .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: window.percentUsed)
                    }
                }
            }
            .frame(height: 3.5)

            if let resetDetail, !resetDetail.isEmpty {
                Text(resetDetail)
                    .font(.caption2)
                    .foregroundStyle(isWarn ? Color(nsColor: .systemOrange) : .secondary)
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

    // MARK: - Today's Cost Section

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
        .accessibilityIdentifier("macUsage.popover.spendSection")
    }

    private func spendDetailLine(title: String?, breakdown: NativeUsageSpendBreakdown) -> some View {
        let costText = breakdown.spendUsd.flatMap(MacSidebarUsageLineBuilder.formatUsd)
        let budgetText = breakdown.budgetUsd.flatMap(MacSidebarUsageLineBuilder.formatUsd)
        let tokenText = MacSidebarUsageLineBuilder.formatTokens(breakdown)
        let primaryValue: String = {
            if let costText, let budgetText {
                return "\(costText) / \(budgetText)"
            }
            if let costText {
                return costText
            }
            if let budgetText {
                return "Budget \(budgetText)"
            }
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

    private var emptyUsageView: some View {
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
    }
}
#endif
