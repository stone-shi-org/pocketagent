#if canImport(UIKit)
import Foundation
import PocketAgentCore
import SwiftUI
import UIKit

/// Quiet, HIG-aligned Workspace Inspector **Info** tab for wide iPad (PA-445).
///
/// Mirrors `MacWorkspaceInspectorInfoView` (PA-434) and `landscape_inspector.png`
/// using the shared Foundation-only `WorkspaceInspectorInfoSnapshot` and
/// `WorkspaceInspectorInfoBuilder` rules from `PocketAgentCore`:
/// - Plain label-and-value rows under small section headings (`Session`, `Usage`,
///   `Notices`, `Document Workspace`, `Artifacts`, `Gemini Live`, `Background Tasks`,
///   `Changed Files`).
/// - Thin horizontal progress meters: gray below 80%, orange at/above 80%.
/// - System text styles (Dynamic Type), touch-sized (>= 44 pt) interactive rows,
///   zero hover-only controls (long-press menus and visible action buttons), and
///   clean adaptation to light, dark, Increase Contrast, Reduce Transparency, and
///   Reduce Motion.
/// - Strictly memory-only: persists nothing to disk or UserDefaults.
public struct IPadWorkspaceInspectorInfoView: View {
    public let snapshot: WorkspaceInspectorInfoSnapshot
    public let isLoading: Bool
    public let isLocked: Bool

    // Coding session agent-mode switching
    public let availableModes: [NativeAgentModeInfo]
    public let currentModeID: String?
    public let currentModeLabel: String?
    public let canChangeMode: Bool
    public let skipPermissionsEnabled: Bool

    // Action & busy flags
    public let isSchedulingRateLimitContinue: Bool
    public let rateLimitScheduledSuccess: Bool
    public let isCancellingWakeTimer: Bool
    public let isUpdatingDocWorkspace: Bool

    // Callbacks
    public let onPickAgentMode: ((String) -> Void)?
    public let onScheduleContinueAfterLimit: (() -> Void)?
    public let onInterruptBackgroundTasks: (() -> Void)?
    public let onCancelWakeTimer: (() -> Void)?
    public let onSelectTarget: ((FastPathTargetSelection) -> Void)?
    public let onOpenParentChat: ((String) -> Void)?
    public let onOpenFileInDiff: (String) -> Void
    public let onOpenFileInCodeReader: (String) -> Void
    public let onOpenArtifactsTab: () -> Void
    public let onOpenDocWorkspace: ((String, String) -> Void)?
    public let onAttachDocWorkspace: ((String?) -> Void)?
    public let onOpenVoiceMode: (() -> Void)?
    public let onOpenSharedBrowser: ((NativeChatSharedBrowserScope) -> Void)?
    public let onToast: (NativeToastPayload) -> Void

    @Environment(\.colorSchemeContrast) private var colorSchemeContrast
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    public init(
        snapshot: WorkspaceInspectorInfoSnapshot,
        isLoading: Bool,
        isLocked: Bool,
        availableModes: [NativeAgentModeInfo] = [],
        currentModeID: String? = nil,
        currentModeLabel: String? = nil,
        canChangeMode: Bool = false,
        skipPermissionsEnabled: Bool = false,
        isSchedulingRateLimitContinue: Bool = false,
        rateLimitScheduledSuccess: Bool = false,
        isCancellingWakeTimer: Bool = false,
        isUpdatingDocWorkspace: Bool = false,
        onPickAgentMode: ((String) -> Void)? = nil,
        onScheduleContinueAfterLimit: (() -> Void)? = nil,
        onInterruptBackgroundTasks: (() -> Void)? = nil,
        onCancelWakeTimer: (() -> Void)? = nil,
        onSelectTarget: ((FastPathTargetSelection) -> Void)? = nil,
        onOpenParentChat: ((String) -> Void)? = nil,
        onOpenFileInDiff: @escaping (String) -> Void,
        onOpenFileInCodeReader: @escaping (String) -> Void,
        onOpenArtifactsTab: @escaping () -> Void,
        onOpenDocWorkspace: ((String, String) -> Void)? = nil,
        onAttachDocWorkspace: ((String?) -> Void)? = nil,
        onOpenVoiceMode: (() -> Void)? = nil,
        onOpenSharedBrowser: ((NativeChatSharedBrowserScope) -> Void)? = nil,
        onToast: @escaping (NativeToastPayload) -> Void
    ) {
        self.snapshot = snapshot
        self.isLoading = isLoading
        self.isLocked = isLocked
        self.availableModes = availableModes
        self.currentModeID = currentModeID
        self.currentModeLabel = currentModeLabel
        self.canChangeMode = canChangeMode
        self.skipPermissionsEnabled = skipPermissionsEnabled
        self.isSchedulingRateLimitContinue = isSchedulingRateLimitContinue
        self.rateLimitScheduledSuccess = rateLimitScheduledSuccess
        self.isCancellingWakeTimer = isCancellingWakeTimer
        self.isUpdatingDocWorkspace = isUpdatingDocWorkspace
        self.onPickAgentMode = onPickAgentMode
        self.onScheduleContinueAfterLimit = onScheduleContinueAfterLimit
        self.onInterruptBackgroundTasks = onInterruptBackgroundTasks
        self.onCancelWakeTimer = onCancelWakeTimer
        self.onSelectTarget = onSelectTarget
        self.onOpenParentChat = onOpenParentChat
        self.onOpenFileInDiff = onOpenFileInDiff
        self.onOpenFileInCodeReader = onOpenFileInCodeReader
        self.onOpenArtifactsTab = onOpenArtifactsTab
        self.onOpenDocWorkspace = onOpenDocWorkspace
        self.onAttachDocWorkspace = onAttachDocWorkspace
        self.onOpenVoiceMode = onOpenVoiceMode
        self.onOpenSharedBrowser = onOpenSharedBrowser
        self.onToast = onToast
    }

    private var isIncreaseContrast: Bool {
        colorSchemeContrast == .increased
    }

    public var body: some View {
        Group {
            if isLocked {
                VStack(spacing: 10) {
                    Image(systemName: "lock.fill")
                        .font(.title2)
                        .foregroundStyle(.secondary)
                    Text("Locked")
                        .font(.headline)
                        .foregroundStyle(.primary)
                    Text("Unlock PocketAgent to inspect session details.")
                        .font(.callout)
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                }
                .padding(24)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if snapshot.kind == .empty {
                if isLoading {
                    VStack(spacing: 10) {
                        ProgressView()
                        Text("Loading session details…")
                            .font(.callout)
                            .foregroundStyle(.secondary)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    VStack(spacing: 10) {
                        Image(systemName: "info.circle")
                            .font(.title2)
                            .foregroundStyle(.secondary)
                        Text("No Session Selected")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(.primary)
                        Text("Open a coding session or Pocket Agent chat to inspect its details, usage, and files.")
                            .font(.callout)
                            .foregroundStyle(.secondary)
                            .multilineTextAlignment(.center)
                    }
                    .padding(24)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            } else {
                ScrollView {
                    VStack(alignment: .leading, spacing: 20) {
                        sessionSection

                        if !snapshot.standingNotices.isEmpty {
                            noticesSection
                        }

                        if snapshot.hasUsageSection {
                            usageSection
                        }

                        if snapshot.kind == .plannerChat {
                            documentWorkspaceSection
                            geminiLiveSection
                        }

                        if snapshot.kind == .plannerChat || snapshot.artifactsSupported || snapshot.artifactsCount > 0 {
                            artifactsSection
                        }

                        if !snapshot.backgroundTasks.isEmpty {
                            backgroundTasksSection
                        }

                        if !snapshot.changedFiles.isEmpty {
                            changedFilesSection
                        }
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 14)
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .accessibilityIdentifier("ipadInspector.infoTab")
            }
        }
        .background(Color(.systemBackground))
    }

    // MARK: - Session Section

    private var sessionSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            sectionHeading("Session")

            VStack(alignment: .leading, spacing: 8) {
                ForEach(snapshot.sessionRows) { row in
                    detailRow(row)
                }

                if snapshot.kind == .codingSession {
                    agentModeRow
                }

                if !snapshot.extraFolders.isEmpty {
                    extraFoldersRow
                }

                if snapshot.kind == .plannerChat, let parentChatID = snapshot.parentChatID {
                    HStack(alignment: .center, spacing: 8) {
                        Text("Parent chat")
                            .font(.callout)
                            .foregroundStyle(.secondary)
                        Spacer(minLength: 8)
                        Button {
                            guard !isLocked else { return }
                            HapticsManager.shared.trigger(.selection, isLocked: isLocked)
                            onOpenParentChat?(parentChatID)
                        } label: {
                            Text("Open parent chat")
                                .font(.callout)
                                .foregroundStyle(Color.accentColor)
                                .frame(minHeight: IPadWideLayoutPolicy.minTapTargetSize)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .disabled(isLocked || onOpenParentChat == nil)
                        .accessibilityIdentifier("ipadInspector.info.parentChatLink")
                    }
                }

                if let browser = snapshot.sharedBrowser {
                    HStack(alignment: .center, spacing: 8) {
                        Text("Browser")
                            .font(.callout)
                            .foregroundStyle(.secondary)
                        Spacer(minLength: 8)
                        Button {
                            guard !isLocked else { return }
                            HapticsManager.shared.trigger(.selection, isLocked: isLocked)
                            onOpenSharedBrowser?(browser)
                        } label: {
                            HStack(spacing: 6) {
                                if browser.isRunning {
                                    Circle()
                                        .fill(Color.accentColor)
                                        .frame(width: 7, height: 7)
                                }
                                Text(browser.isRunning ? "Running" : "Open")
                                    .font(.callout)
                                    .foregroundStyle(Color.accentColor)
                            }
                            .frame(minHeight: IPadWideLayoutPolicy.minTapTargetSize)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .disabled(isLocked || onOpenSharedBrowser == nil)
                        .accessibilityIdentifier("ipadInspector.info.sharedBrowserLink")
                    }
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("ipadInspector.info.sessionSection")
    }

    @ViewBuilder
    private var agentModeRow: some View {
        let modeText = currentModeLabel ?? currentModeID
        if !availableModes.isEmpty, let onPickAgentMode {
            let autoApproves = NativeDisclosureBuilder.isAutoApprovingAgentMode(currentModeID)
            let isPlan = currentModeID?.lowercased() == "plan"
            let valueTint: Color = autoApproves
                ? Color(.systemOrange)
                : (isPlan ? Color.accentColor : .primary)

            HStack(alignment: .center, spacing: 8) {
                Text("Mode")
                    .font(.callout)
                    .foregroundStyle(.secondary)
                Spacer(minLength: 8)
                Menu {
                    if skipPermissionsEnabled {
                        Text("Approvals are bypassed for this session")
                    }
                    ForEach(availableModes) { mode in
                        Button {
                            HapticsManager.shared.trigger(.selection, isLocked: isLocked)
                            onPickAgentMode(mode.id)
                        } label: {
                            if mode.id == currentModeID {
                                Label(mode.name, systemImage: "checkmark")
                            } else {
                                Text(mode.name)
                            }
                        }
                    }
                } label: {
                    HStack(spacing: 4) {
                        Text(modeText ?? "Default")
                            .font(.callout)
                            .foregroundStyle(valueTint)
                            .lineLimit(1)
                        Image(systemName: "chevron.up.chevron.down")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                    .frame(minHeight: IPadWideLayoutPolicy.minTapTargetSize)
                    .contentShape(Rectangle())
                }
                .disabled(!canChangeMode || isLocked)
                .opacity((!canChangeMode || isLocked) ? 0.55 : 1.0)
                .accessibilityLabel("Agent mode")
                .accessibilityValue(modeText ?? "Default")
                .accessibilityIdentifier("ipadInspector.info.modePicker")
            }
        } else if let modeText, !modeText.isEmpty {
            let autoApproves = NativeDisclosureBuilder.isAutoApprovingAgentMode(currentModeID)
            detailRow(WorkspaceInspectorDetailRow(
                id: "mode",
                label: "Mode",
                value: modeText,
                tone: autoApproves ? .warning : .primary
            ))
        }
    }

    private var extraFoldersRow: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text("Extra folders")
                    .font(.callout)
                    .foregroundStyle(.secondary)
                Spacer(minLength: 8)
                if snapshot.extraFolders.count == 1, let single = snapshot.extraFolders.first {
                    Text(folderDisplayName(single))
                        .font(.callout)
                        .foregroundStyle(.primary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                } else {
                    Text("\(snapshot.extraFolders.count)")
                        .font(.callout.monospacedDigit())
                        .foregroundStyle(.primary)
                }
            }
            if snapshot.extraFolders.count > 1 {
                VStack(alignment: .leading, spacing: 2) {
                    ForEach(snapshot.extraFolders, id: \.self) { dir in
                        Text(dir)
                            .font(.caption.monospaced())
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                            .truncationMode(.middle)
                            .textSelection(.enabled)
                    }
                }
            }
        }
        .accessibilityIdentifier("ipadInspector.info.extraFolders")
    }

    // MARK: - Standing Notices Section

    private var noticesSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            sectionHeading("Notices")

            VStack(alignment: .leading, spacing: 8) {
                ForEach(snapshot.standingNotices) { item in
                    let accent = noticeAccentColor(item.variant)
                    HStack(alignment: .top, spacing: 8) {
                        RoundedRectangle(cornerRadius: 1, style: .continuous)
                            .fill(accent)
                            .frame(width: 2)

                        VStack(alignment: .leading, spacing: 2) {
                            HStack(spacing: 5) {
                                Image(systemName: item.icon.sfSymbolName)
                                    .font(.caption)
                                    .foregroundStyle(accent)
                                Text(item.label)
                                    .font(.callout.weight(.medium))
                                    .foregroundStyle(item.variant == .info ? .primary : accent)
                            }
                            Text(item.detail)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                                .fixedSize(horizontal: false, vertical: true)
                                .textSelection(.enabled)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .accessibilityElement(children: .combine)
                    .accessibilityIdentifier("ipadInspector.info.notice.\(item.id)")
                }
            }
        }
        .accessibilityIdentifier("ipadInspector.info.noticesSection")
    }

    // MARK: - Usage Section

    private var usageSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            sectionHeading("Usage")

            VStack(alignment: .leading, spacing: 12) {
                if let contextMeter = snapshot.contextMeter {
                    meterRowView(contextMeter)
                }

                if !snapshot.providerLimitMeters.isEmpty {
                    ForEach(snapshot.providerLimitMeters) { meter in
                        meterRowView(meter)
                    }
                }

                if let rateLimit = snapshot.rateLimit {
                    rateLimitWarningRow(rateLimit)
                }

                if let costRow = snapshot.costRow {
                    detailRow(costRow)
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("ipadInspector.info.usageSection")
    }

    private func meterRowView(_ meter: WorkspaceInspectorMeterRow) -> some View {
        let isWarn = meter.tone == .warn
        let barColor: Color = isWarn
            ? Color(.systemOrange)
            : Color.secondary.opacity(isIncreaseContrast ? 0.88 : 0.65)
        let trackColor: Color = Color.primary.opacity(isIncreaseContrast ? 0.24 : 0.14)
        let valueColor: Color = isWarn ? Color(.systemOrange) : .primary

        return VStack(alignment: .leading, spacing: 5) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(meter.label)
                    .font(.callout)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .truncationMode(.tail)
                Spacer(minLength: 8)
                Text(meter.valueText)
                    .font(.callout.monospacedDigit())
                    .foregroundStyle(valueColor)
            }

            GeometryReader { geo in
                ZStack(alignment: .leading) {
                    Capsule()
                        .fill(trackColor)
                        .frame(height: 4)
                    if meter.fraction > 0 {
                        Capsule()
                            .fill(barColor)
                            .frame(
                                width: max(4, geo.size.width * CGFloat(meter.fraction)),
                                height: 4
                            )
                            .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: meter.fraction)
                    }
                }
            }
            .frame(height: 4)

            if let detail = meter.detail, !detail.isEmpty {
                Text(detail)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel(meter.label)
        .accessibilityValue([meter.valueText, meter.detail].compactMap { $0 }.joined(separator: ", "))
        .accessibilityIdentifier("ipadInspector.info.meter.\(meter.id)")
    }

    private func rateLimitWarningRow(_ limit: NativeRateLimitInfo) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 6) {
                Image(systemName: "clock.badge.exclamationmark")
                    .font(.caption)
                    .foregroundStyle(Color(.systemOrange))
                    .padding(.top, 2)
                Text(limit.detailText())
                    .font(.caption)
                    .foregroundStyle(Color(.systemOrange))
                    .fixedSize(horizontal: false, vertical: true)
            }

            if rateLimitScheduledSuccess {
                Label("Continuation scheduled", systemImage: "checkmark.circle")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            } else if let onScheduleContinueAfterLimit {
                Button {
                    HapticsManager.shared.trigger(.selection, isLocked: isLocked)
                    onScheduleContinueAfterLimit()
                } label: {
                    Text(isSchedulingRateLimitContinue ? "Scheduling…" : "Continue after limit reset")
                        .font(.callout.weight(.medium))
                        .frame(minHeight: IPadWideLayoutPolicy.minTapTargetSize)
                }
                .buttonStyle(.bordered)
                .disabled(isLocked || isSchedulingRateLimitContinue)
                .accessibilityIdentifier("ipadInspector.info.scheduleContinueButton")
            }
        }
        .accessibilityIdentifier("ipadInspector.info.rateLimitRow")
    }

    // MARK: - Document Workspace Section (Pocket Agent Chats)

    private var documentWorkspaceSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            sectionHeading("Document Workspace")

            VStack(alignment: .leading, spacing: 6) {
                HStack(alignment: .center, spacing: 8) {
                    Text("Workspace")
                        .font(.callout)
                        .foregroundStyle(.secondary)
                    Spacer(minLength: 8)

                    if let attached = snapshot.attachedDocWorkspace {
                        Button {
                            guard !isLocked else { return }
                            HapticsManager.shared.trigger(.selection, isLocked: isLocked)
                            onOpenDocWorkspace?(attached.id, attached.name)
                        } label: {
                            HStack(spacing: 4) {
                                Text(attached.name)
                                    .font(.callout)
                                    .foregroundStyle(Color.accentColor)
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                                if snapshot.attachedDocWorkspaceFileCount > 0 {
                                    Text("(\(snapshot.attachedDocWorkspaceFileCount))")
                                        .font(.caption.monospacedDigit())
                                        .foregroundStyle(.secondary)
                                }
                            }
                            .frame(minHeight: IPadWideLayoutPolicy.minTapTargetSize)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .disabled(isLocked || onOpenDocWorkspace == nil)
                        .accessibilityIdentifier("ipadInspector.info.attachedDocWorkspaceLink")
                    } else {
                        Text("None")
                            .font(.callout)
                            .foregroundStyle(.secondary)
                    }
                }

                if let attached = snapshot.attachedDocWorkspace, !attached.path.isEmpty {
                    Text(attached.path)
                        .font(.caption2.monospaced())
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }

                if let onAttachDocWorkspace {
                    HStack(spacing: 8) {
                        Menu {
                            if snapshot.docWorkspaces.isEmpty {
                                Text("No document workspaces yet")
                            } else {
                                ForEach(snapshot.docWorkspaces) { ws in
                                    let isCurrent = ws.id == snapshot.attachedDocWorkspace?.id
                                    Button {
                                        onAttachDocWorkspace(ws.id)
                                    } label: {
                                        if isCurrent {
                                            Label(
                                                ws.path.isEmpty ? ws.name : "\(ws.name) — \(ws.path)",
                                                systemImage: "checkmark"
                                            )
                                        } else {
                                            Text(ws.path.isEmpty ? ws.name : "\(ws.name) — \(ws.path)")
                                        }
                                    }
                                }
                            }

                            if snapshot.attachedDocWorkspace != nil {
                                Divider()
                                Button(role: .destructive) {
                                    onAttachDocWorkspace(nil)
                                } label: {
                                    Label("Detach Workspace", systemImage: "folder.badge.minus")
                                }
                            }
                        } label: {
                            Text(snapshot.attachedDocWorkspace != nil ? "Switch or Detach…" : "Attach Workspace…")
                                .font(.callout)
                                .foregroundStyle(Color.accentColor)
                                .frame(minHeight: IPadWideLayoutPolicy.minTapTargetSize)
                                .contentShape(Rectangle())
                        }
                        .disabled(isLocked || isUpdatingDocWorkspace)
                        .accessibilityIdentifier("ipadInspector.info.docWorkspaceMenu")

                        if isUpdatingDocWorkspace {
                            ProgressView()
                                .controlSize(.small)
                        }
                    }
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("ipadInspector.info.docWorkspaceSection")
    }

    // MARK: - Artifacts Section

    private var artifactsSection: some View {
        VStack(alignment: .leading, spacing: 6) {
            sectionHeading("Artifacts")

            HStack(alignment: .center, spacing: 8) {
                Text("Generated files")
                    .font(.callout)
                    .foregroundStyle(.secondary)
                Spacer(minLength: 8)
                Button {
                    guard !isLocked else { return }
                    HapticsManager.shared.trigger(.selection, isLocked: isLocked)
                    onOpenArtifactsTab()
                } label: {
                    Text(snapshot.artifactsCount > 0 ? "\(snapshot.artifactsCount) · View" : "View")
                        .font(.callout.monospacedDigit())
                        .foregroundStyle(Color.accentColor)
                        .frame(minHeight: IPadWideLayoutPolicy.minTapTargetSize)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(isLocked)
                .accessibilityIdentifier("ipadInspector.info.artifactsLink")
            }
        }
        .accessibilityIdentifier("ipadInspector.info.artifactsSection")
    }

    // MARK: - Gemini Live Section

    private var geminiLiveSection: some View {
        let gemini = snapshot.geminiLiveStatus
        return VStack(alignment: .leading, spacing: 8) {
            sectionHeading("Gemini Live")

            HStack(alignment: .center, spacing: 8) {
                Text("Live mode")
                    .font(.callout)
                    .foregroundStyle(.secondary)
                Spacer(minLength: 8)

                if gemini.isConfigured {
                    Button {
                        guard !isLocked else { return }
                        HapticsManager.shared.trigger(.selection, isLocked: isLocked)
                        onOpenVoiceMode?()
                    } label: {
                        Text("Start Live")
                            .font(.callout)
                            .foregroundStyle(Color.accentColor)
                            .frame(minHeight: IPadWideLayoutPolicy.minTapTargetSize)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(isLocked || onOpenVoiceMode == nil)
                    .accessibilityIdentifier("ipadInspector.info.geminiLiveStartButton")
                } else if gemini.selectedForAgent && !gemini.serverAvailable {
                    Text("Unavailable")
                        .font(.callout)
                        .foregroundStyle(Color(.systemOrange))
                } else {
                    Text("Off")
                        .font(.callout)
                        .foregroundStyle(.secondary)
                }
            }

            if gemini.selectedForAgent {
                HStack(alignment: .top, spacing: 6) {
                    Image(systemName: gemini.serverAvailable ? "info.circle" : "exclamationmark.triangle")
                        .font(.caption)
                        .foregroundStyle(gemini.serverAvailable ? .secondary : Color(.systemOrange))
                        .padding(.top, 2)
                    Text(gemini.disclosureText)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled)
                }
                .accessibilityIdentifier("ipadInspector.info.geminiLiveNotice")
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("ipadInspector.info.geminiLiveSection")
    }

    // MARK: - Background Tasks Section

    private var backgroundTasksSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .center, spacing: 8) {
                sectionHeading("Background Tasks")
                Spacer()
                if snapshot.hasActiveBackgroundTasks, let onInterruptBackgroundTasks {
                    Button(role: .destructive) {
                        HapticsManager.shared.trigger(.warning, isLocked: isLocked)
                        onInterruptBackgroundTasks()
                    } label: {
                        Text("Interrupt")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(Color(.systemRed))
                            .frame(minWidth: IPadWideLayoutPolicy.minTapTargetSize, minHeight: IPadWideLayoutPolicy.minTapTargetSize)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(isLocked)
                    .accessibilityIdentifier("ipadInspector.info.interruptTasksButton")
                }
            }

            let hasWakeTimer = snapshot.backgroundTasks.contains(where: \.isWakeTimer)
            if hasWakeTimer {
                TimelineView(.periodic(from: .now, by: 1.0)) { context in
                    backgroundTaskList(nowMs: Int64(context.date.timeIntervalSince1970 * 1000))
                }
            } else {
                backgroundTaskList(nowMs: Int64(Date().timeIntervalSince1970 * 1000))
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("ipadInspector.info.backgroundTasksSection")
    }

    private func backgroundTaskList(nowMs: Int64) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(snapshot.backgroundTasks) { item in
                backgroundTaskRow(item, nowMs: nowMs)
            }
        }
    }

    @ViewBuilder
    private func backgroundTaskRow(_ item: NativeChatBackgroundTaskItem, nowMs: Int64) -> some View {
        switch item {
        case .command(_, let command):
            HStack(alignment: .center, spacing: 6) {
                Circle()
                    .fill(Color.accentColor)
                    .frame(width: 6, height: 6)
                Text(command)
                    .font(.caption.monospaced())
                    .foregroundStyle(.primary)
                    .lineLimit(2)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Button {
                    guard !isLocked else { return }
                    UIPasteboard.general.string = command
                    HapticsManager.shared.trigger(.light, isLocked: isLocked)
                    onToast(NativeToastPayload(kind: .clipboard, message: "Copied command"))
                } label: {
                    Image(systemName: "doc.on.doc")
                        .font(.callout)
                        .foregroundStyle(.secondary)
                        .frame(
                            width: IPadWideLayoutPolicy.minTapTargetSize,
                            height: IPadWideLayoutPolicy.minTapTargetSize
                        )
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .pocketPointerEffect(.highlight, in: Circle())
                .disabled(isLocked)
                .accessibilityLabel("Copy background command")
            }

        case .wakeTimer(_, let dueAtMs, let delaySeconds):
            let remaining = dueAtMs - nowMs
            let countdown = NativeChatHeaderFormatter.formatWakeCountdown(remainingMs: remaining)
            HStack(alignment: .center, spacing: 8) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(remaining <= 0 ? "Waking soon…" : "Wakes in \(countdown)")
                        .font(.callout)
                        .foregroundStyle(.primary)
                    Text("\(delaySeconds)s check-back timer")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
                Spacer(minLength: 8)
                if let onCancelWakeTimer {
                    Button {
                        HapticsManager.shared.trigger(.light, isLocked: isLocked)
                        onCancelWakeTimer()
                    } label: {
                        Text(isCancellingWakeTimer ? "Cancelling…" : "Cancel")
                            .font(.callout)
                            .foregroundStyle(Color.accentColor)
                            .frame(minHeight: IPadWideLayoutPolicy.minTapTargetSize)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .pocketPointerEffect(.highlight, in: Capsule())
                    .disabled(isLocked || isCancellingWakeTimer)
                    .accessibilityIdentifier("ipadInspector.info.cancelWakeTimerButton")
                }
            }

        case .subagentSession(_, _, let title, let subtitle, let running, _, _, _, _),
             .subagentChat(_, _, let title, let subtitle, let running, _, _, _):
            Button {
                guard !isLocked, let target = item.nativeTarget else { return }
                HapticsManager.shared.trigger(.selection, isLocked: isLocked)
                onSelectTarget?(target)
            } label: {
                HStack(spacing: 8) {
                    Circle()
                        .fill(running ? Color.accentColor : Color.secondary.opacity(0.45))
                        .frame(width: 7, height: 7)
                    VStack(alignment: .leading, spacing: 1) {
                        Text(title)
                            .font(.callout)
                            .foregroundStyle(.primary)
                            .lineLimit(1)
                        if !subtitle.isEmpty {
                            Text(subtitle)
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                        }
                    }
                    Spacer(minLength: 6)
                    Image(systemName: "chevron.right")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
                .frame(minHeight: IPadWideLayoutPolicy.minTapTargetSize)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .pocketPointerEffect(.highlight, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .disabled(isLocked || onSelectTarget == nil)
        }
    }

    // MARK: - Changed Files Section

    private var changedFilesSection: some View {
        VStack(alignment: .leading, spacing: 6) {
            sectionHeading("Changed Files")

            VStack(alignment: .leading, spacing: 2) {
                ForEach(snapshot.changedFiles) { file in
                    changedFileRow(file)
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("ipadInspector.info.changedFilesSection")
    }

    private func changedFileRow(_ file: WorkspaceInspectorChangedFile) -> some View {
        HStack(spacing: 4) {
            Button {
                guard !isLocked else { return }
                HapticsManager.shared.trigger(.selection, isLocked: isLocked)
                if file.hasGitDiff {
                    onOpenFileInDiff(file.relativePath)
                } else {
                    onOpenFileInCodeReader(file.relativePath)
                }
            } label: {
                HStack(spacing: 6) {
                    Text(file.displayName)
                        .font(.callout)
                        .foregroundStyle(.primary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                    Spacer(minLength: 6)
                    if file.hasGitDiff && (file.additions > 0 || file.deletions > 0) {
                        HStack(spacing: 4) {
                            if file.additions > 0 {
                                Text("+\(file.additions)")
                                    .font(.caption.monospacedDigit())
                                    .foregroundStyle(Color(.systemGreen))
                            }
                            if file.deletions > 0 {
                                Text("-\(file.deletions)")
                                    .font(.caption.monospacedDigit())
                                    .foregroundStyle(Color(.systemRed))
                            }
                        }
                    }
                }
                .frame(minHeight: IPadWideLayoutPolicy.minTapTargetSize)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .pocketPointerEffect(.highlight, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .disabled(isLocked)

            Button {
                guard !isLocked else { return }
                HapticsManager.shared.trigger(.selection, isLocked: isLocked)
                onOpenFileInCodeReader(file.relativePath)
            } label: {
                Image(systemName: "doc.text")
                    .font(.callout)
                    .foregroundStyle(.secondary)
                    .frame(
                        width: IPadWideLayoutPolicy.minTapTargetSize,
                        height: IPadWideLayoutPolicy.minTapTargetSize
                    )
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .pocketPointerEffect(.highlight, in: Circle())
            .disabled(isLocked)
            .accessibilityLabel("Open \(file.displayName) in Code Reader")
        }
        .contextMenu {
            if file.hasGitDiff {
                Button {
                    onOpenFileInDiff(file.relativePath)
                } label: {
                    Label("Open in Changes", systemImage: "doc.text.magnifyingglass")
                }
            }
            Button {
                onOpenFileInCodeReader(file.relativePath)
            } label: {
                Label("Open in Code Reader", systemImage: "doc.text")
            }
        }
        .accessibilityIdentifier("ipadInspector.info.changedFile.\(file.displayName)")
    }

    // MARK: - Shared Row Primitives

    private func sectionHeading(_ title: String) -> some View {
        Text(title)
            .font(.caption.weight(.semibold))
            .foregroundStyle(.secondary)
            .accessibilityAddTraits(.isHeader)
    }

    private func detailRow(_ row: WorkspaceInspectorDetailRow) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            if dynamicTypeSize.isAccessibilitySize {
                Text(row.label)
                    .font(.callout)
                    .foregroundStyle(.secondary)
                Text(row.value)
                    .font(row.monospacedValue ? .callout.monospacedDigit() : .callout)
                    .foregroundStyle(valueColor(row.tone))
                    .textSelection(.enabled)
                if let detail = row.detail, !detail.isEmpty {
                    Text(detail)
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
            } else {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(row.label)
                        .font(.callout)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                    Spacer(minLength: 8)
                    Text(row.value)
                        .font(row.monospacedValue ? .callout.monospacedDigit() : .callout)
                        .foregroundStyle(valueColor(row.tone))
                        .lineLimit(1)
                        .truncationMode(.middle)
                        .textSelection(.enabled)
                }
                if let detail = row.detail, !detail.isEmpty {
                    HStack {
                        Spacer(minLength: 8)
                        Text(detail)
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                }
            }
        }
        .contextMenu {
            Button {
                guard !isLocked else { return }
                UIPasteboard.general.string = row.value
                HapticsManager.shared.trigger(.light, isLocked: isLocked)
                onToast(NativeToastPayload(kind: .clipboard, message: "Copied \(row.label)"))
            } label: {
                Label("Copy \(row.label)", systemImage: "doc.on.doc")
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel(row.label)
        .accessibilityValue([row.value, row.detail].compactMap { $0 }.joined(separator: ", "))
        .accessibilityIdentifier("ipadInspector.info.row.\(row.id)")
    }

    private func valueColor(_ tone: WorkspaceInspectorValueTone) -> Color {
        switch tone {
        case .primary: return .primary
        case .secondary: return .secondary
        case .accent: return Color.accentColor
        case .warning: return Color(.systemOrange)
        case .danger: return Color(.systemRed)
        }
    }

    private func noticeAccentColor(_ variant: NativeDisclosureVariant) -> Color {
        switch variant {
        case .danger, .warn: return Color(.systemOrange)
        case .info: return .secondary
        }
    }

    private func folderDisplayName(_ path: String) -> String {
        let trimmed = path.hasSuffix("/") ? String(path.dropLast()) : path
        return trimmed.split(separator: "/").last.map(String.init) ?? path
    }
}
#endif
