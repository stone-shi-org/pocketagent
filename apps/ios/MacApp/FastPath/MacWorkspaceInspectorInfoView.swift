#if os(macOS)
import AppKit
import Foundation
import PocketAgentCore
import SwiftUI

/// Calm, HIG-aligned macOS Workspace Inspector **Info** tab (PA-434).
///
/// Gives session details, usage meters, background tasks, changed files, standing
/// notices, and Pocket Agent workspace / Gemini Live / parent-chat controls a quiet
/// home using plain label-and-value rows under small headings, system text styles,
/// and thin gray meters that turn orange from 80%.
///
/// Strictly memory-only: receives its snapshot and action callbacks from
/// `MacWorkspaceInspectorView` and persists nothing to disk or UserDefaults.
struct MacWorkspaceInspectorInfoView: View {
    let snapshot: WorkspaceInspectorInfoSnapshot
    let isLoading: Bool
    let isLocked: Bool

    // Coding session agent-mode switching
    let availableModes: [NativeAgentModeInfo]
    let currentModeID: String?
    let currentModeLabel: String?
    let canChangeMode: Bool
    let skipPermissionsEnabled: Bool

    // Action & busy flags
    let isSchedulingRateLimitContinue: Bool
    let rateLimitScheduledSuccess: Bool
    let isCancellingWakeTimer: Bool
    let isUpdatingDocWorkspace: Bool

    // Callbacks
    let onPickAgentMode: ((String) -> Void)?
    let onScheduleContinueAfterLimit: (() -> Void)?
    let onInterruptBackgroundTasks: (() -> Void)?
    let onCancelWakeTimer: (() -> Void)?
    let onSelectTarget: ((FastPathTargetSelection) -> Void)?
    let onOpenParentChat: ((String) -> Void)?
    let onOpenFileInDiff: (String) -> Void
    let onOpenFileInCodeReader: (String) -> Void
    let onOpenArtifactsTab: () -> Void
    let onOpenDocWorkspace: ((String, String) -> Void)?
    let onAttachDocWorkspace: ((String?) -> Void)?
    let onBrowseHostDirectory: ((String?) async throws -> NativeBrowseDirectoryResponse)?
    let onCreateAndAttachDocWorkspace: ((String, Bool) -> Void)?
    let onOpenVoiceMode: (() -> Void)?
    let onOpenSharedBrowser: ((NativeChatSharedBrowserScope) -> Void)?
    let onToast: (NativeToastPayload) -> Void

    @Environment(\.colorSchemeContrast) private var colorSchemeContrast
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @State private var showingModePopover = false
    @State private var showingDocWorkspacePickerSheet = false
    @State private var hoveredFilePath: String?

    private var isIncreaseContrast: Bool {
        colorSchemeContrast == .increased
    }

    var body: some View {
        Group {
            if snapshot.kind == .empty {
                if isLoading {
                    VStack(spacing: 8) {
                        ProgressView()
                            .controlSize(.small)
                        Text("Loading session details…")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    VStack(spacing: 8) {
                        Image(systemName: "info.circle")
                            .font(.title2)
                            .foregroundStyle(.secondary)
                        Text("No Session Selected")
                            .font(.subheadline.weight(.semibold))
                        Text("Open a coding session or Pocket Agent chat to inspect its details, usage, and files.")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .multilineTextAlignment(.center)
                    }
                    .padding(20)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            } else {
                ScrollView {
                    VStack(alignment: .leading, spacing: 18) {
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
                    .padding(.horizontal, 14)
                    .padding(.vertical, 12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .accessibilityIdentifier("macInspector.infoTab")
            }
        }
        .sheet(isPresented: $showingDocWorkspacePickerSheet) {
            if let onBrowseHostDirectory, let onCreateAndAttachDocWorkspace {
                MacDocWorkspaceFolderPickerSheet(
                    isLocked: isLocked,
                    onBrowse: onBrowseHostDirectory,
                    onPick: { pickedPath, shouldCreate in
                        showingDocWorkspacePickerSheet = false
                        onCreateAndAttachDocWorkspace(pickedPath, shouldCreate)
                    },
                    onCancel: {
                        showingDocWorkspacePickerSheet = false
                    }
                )
            }
        }
        .onChange(of: isLocked) { _, locked in
            if locked {
                showingModePopover = false
                showingDocWorkspacePickerSheet = false
            }
        }
    }

    // MARK: - Session Section

    private var sessionSection: some View {
        VStack(alignment: .leading, spacing: 7) {
            sectionHeading("Session")

            VStack(alignment: .leading, spacing: 6) {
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
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text("Parent chat")
                            .font(.callout)
                            .foregroundStyle(.secondary)
                        Spacer(minLength: 8)
                        Button("Open parent chat") {
                            guard !isLocked else { return }
                            onOpenParentChat?(parentChatID)
                        }
                        .buttonStyle(.link)
                        .font(.callout)
                        .disabled(isLocked || onOpenParentChat == nil)
                        .accessibilityIdentifier("macInspector.info.parentChatLink")
                    }
                }

                if let browser = snapshot.sharedBrowser {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text("Browser")
                            .font(.callout)
                            .foregroundStyle(.secondary)
                        Spacer(minLength: 8)
                        Button {
                            guard !isLocked else { return }
                            onOpenSharedBrowser?(browser)
                        } label: {
                            HStack(spacing: 5) {
                                if browser.isRunning {
                                    Circle()
                                        .fill(Color.accentColor)
                                        .frame(width: 6, height: 6)
                                }
                                Text(browser.isRunning ? "Running" : "Open")
                                    .font(.callout)
                            }
                        }
                        .buttonStyle(.link)
                        .disabled(isLocked || onOpenSharedBrowser == nil)
                        .help(browser.tooltip)
                        .accessibilityIdentifier("macInspector.info.sharedBrowserLink")
                    }
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("macInspector.info.sessionSection")
    }

    @ViewBuilder
    private var agentModeRow: some View {
        let modeText = currentModeLabel ?? currentModeID
        if !availableModes.isEmpty, let onPickAgentMode {
            let autoApproves = NativeDisclosureBuilder.isAutoApprovingAgentMode(currentModeID)
            let isPlan = currentModeID?.lowercased() == "plan"
            let valueTint: Color = autoApproves
                ? Color(nsColor: .systemOrange)
                : (isPlan ? Color.accentColor : .primary)

            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text("Mode")
                    .font(.callout)
                    .foregroundStyle(.secondary)
                Spacer(minLength: 8)
                Button {
                    showingModePopover.toggle()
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
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(!canChangeMode || isLocked)
                .opacity((!canChangeMode || isLocked) ? 0.55 : 1.0)
                .popover(isPresented: $showingModePopover, arrowEdge: .leading) {
                    MacAgentModePopover(
                        modes: availableModes,
                        currentModeID: currentModeID,
                        skipPermissionsEnabled: skipPermissionsEnabled,
                        onPick: { pickedModeID in
                            showingModePopover = false
                            onPickAgentMode(pickedModeID)
                        }
                    )
                }
                .help(canChangeMode ? "Click to change agent mode" : "Agent mode can only be changed while connected")
                .accessibilityLabel("Agent mode")
                .accessibilityValue(modeText ?? "Default")
                .accessibilityIdentifier("macInspector.info.modePicker")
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
                        .help(single)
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
                            .help(dir)
                            .textSelection(.enabled)
                    }
                }
            }
        }
        .accessibilityIdentifier("macInspector.info.extraFolders")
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
                    .accessibilityIdentifier("macInspector.info.notice.\(item.id)")
                }
            }
        }
        .accessibilityIdentifier("macInspector.info.noticesSection")
    }

    // MARK: - Usage Section

    private var usageSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            sectionHeading("Usage")

            VStack(alignment: .leading, spacing: 10) {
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
        .accessibilityIdentifier("macInspector.info.usageSection")
    }

    private func meterRowView(_ meter: WorkspaceInspectorMeterRow) -> some View {
        let isWarn = meter.tone == .warn
        let barColor: Color = isWarn
            ? Color(nsColor: .systemOrange)
            : Color.secondary.opacity(isIncreaseContrast ? 0.85 : 0.60)
        let trackColor: Color = Color.primary.opacity(isIncreaseContrast ? 0.22 : 0.11)
        let valueColor: Color = isWarn ? Color(nsColor: .systemOrange) : .primary

        return VStack(alignment: .leading, spacing: 4) {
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
                        .frame(height: 3.5)
                    if meter.fraction > 0 {
                        Capsule()
                            .fill(barColor)
                            .frame(
                                width: max(3, geo.size.width * CGFloat(meter.fraction)),
                                height: 3.5
                            )
                            .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: meter.fraction)
                    }
                }
            }
            .frame(height: 3.5)

            if let detail = meter.detail, !detail.isEmpty {
                Text(detail)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
            }
        }
        .help(meter.tooltip ?? "\(meter.label): \(meter.valueText)")
        .accessibilityElement(children: .combine)
        .accessibilityLabel(meter.label)
        .accessibilityValue([meter.valueText, meter.detail].compactMap { $0 }.joined(separator: ", "))
        .accessibilityIdentifier("macInspector.info.meter.\(meter.id)")
    }

    private func rateLimitWarningRow(_ limit: NativeRateLimitInfo) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .top, spacing: 6) {
                Image(systemName: "clock.badge.exclamationmark")
                    .font(.caption)
                    .foregroundStyle(Color(nsColor: .systemOrange))
                    .padding(.top, 1)
                Text(limit.detailText())
                    .font(.caption)
                    .foregroundStyle(Color(nsColor: .systemOrange))
                    .fixedSize(horizontal: false, vertical: true)
            }

            if rateLimitScheduledSuccess {
                Label("Continuation scheduled", systemImage: "checkmark.circle")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            } else if let onScheduleContinueAfterLimit {
                Button(isSchedulingRateLimitContinue ? "Scheduling…" : "Continue after limit reset") {
                    onScheduleContinueAfterLimit()
                }
                .controlSize(.small)
                .disabled(isLocked || isSchedulingRateLimitContinue)
                .accessibilityIdentifier("macInspector.info.scheduleContinueButton")
            }
        }
        .accessibilityIdentifier("macInspector.info.rateLimitRow")
    }

    // MARK: - Pocket Agent Document Workspace Section

    private var documentWorkspaceSection: some View {
        VStack(alignment: .leading, spacing: 7) {
            sectionHeading("Document Workspace")

            VStack(alignment: .leading, spacing: 6) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text("Workspace")
                        .font(.callout)
                        .foregroundStyle(.secondary)
                    Spacer(minLength: 8)

                    if let attached = snapshot.attachedDocWorkspace {
                        Button {
                            guard !isLocked else { return }
                            onOpenDocWorkspace?(attached.id, attached.name)
                        } label: {
                            HStack(spacing: 4) {
                                Text(attached.name)
                                    .font(.callout)
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                                if snapshot.attachedDocWorkspaceFileCount > 0 {
                                    Text("(\(snapshot.attachedDocWorkspaceFileCount))")
                                        .font(.caption.monospacedDigit())
                                        .foregroundStyle(.secondary)
                                }
                            }
                        }
                        .buttonStyle(.link)
                        .disabled(isLocked || onOpenDocWorkspace == nil)
                        .help(attached.path.isEmpty ? attached.name : "\(attached.name) — \(attached.path)")
                        .accessibilityIdentifier("macInspector.info.attachedDocWorkspaceLink")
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
                        .help(attached.path)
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

                            if onBrowseHostDirectory != nil && onCreateAndAttachDocWorkspace != nil {
                                Divider()
                                Button {
                                    showingDocWorkspacePickerSheet = true
                                } label: {
                                    Label("New Workspace Folder…", systemImage: "folder.badge.plus")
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
                                .font(.caption)
                        }
                        .controlSize(.small)
                        .disabled(isLocked || isUpdatingDocWorkspace)
                        .accessibilityIdentifier("macInspector.info.docWorkspaceMenu")

                        if isUpdatingDocWorkspace {
                            ProgressView()
                                .controlSize(.mini)
                        }
                    }
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("macInspector.info.docWorkspaceSection")
    }

    // MARK: - Artifacts Section

    private var artifactsSection: some View {
        VStack(alignment: .leading, spacing: 7) {
            sectionHeading("Artifacts")

            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text("Generated files")
                    .font(.callout)
                    .foregroundStyle(.secondary)
                Spacer(minLength: 8)
                Button {
                    guard !isLocked else { return }
                    onOpenArtifactsTab()
                } label: {
                    Text(snapshot.artifactsCount > 0 ? "\(snapshot.artifactsCount) · View" : "View")
                        .font(.callout.monospacedDigit())
                }
                .buttonStyle(.link)
                .disabled(isLocked)
                .accessibilityIdentifier("macInspector.info.artifactsLink")
            }
        }
        .accessibilityIdentifier("macInspector.info.artifactsSection")
    }

    // MARK: - Gemini Live Section (Pocket Agent Chats)

    private var geminiLiveSection: some View {
        let gemini = snapshot.geminiLiveStatus
        return VStack(alignment: .leading, spacing: 7) {
            sectionHeading("Gemini Live")

            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text("Live mode")
                    .font(.callout)
                    .foregroundStyle(.secondary)
                Spacer(minLength: 8)

                if gemini.isConfigured {
                    Button("Start Live") {
                        guard !isLocked else { return }
                        onOpenVoiceMode?()
                    }
                    .buttonStyle(.link)
                    .font(.callout)
                    .disabled(isLocked || onOpenVoiceMode == nil)
                    .help(gemini.toggleTooltip(isActive: false))
                    .accessibilityIdentifier("macInspector.info.geminiLiveStartButton")
                } else if gemini.selectedForAgent && !gemini.serverAvailable {
                    Text("Unavailable")
                        .font(.callout)
                        .foregroundStyle(Color(nsColor: .systemOrange))
                        .help(gemini.toggleTooltip(isActive: false))
                } else {
                    Text("Off")
                        .font(.callout)
                        .foregroundStyle(.secondary)
                        .help(gemini.toggleTooltip(isActive: false))
                }
            }

            if gemini.selectedForAgent {
                HStack(alignment: .top, spacing: 6) {
                    Image(systemName: gemini.serverAvailable ? "info.circle" : "exclamationmark.triangle")
                        .font(.caption)
                        .foregroundStyle(gemini.serverAvailable ? .secondary : Color(nsColor: .systemOrange))
                        .padding(.top, 1)
                    Text(gemini.disclosureText)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled)
                }
                .accessibilityIdentifier("macInspector.info.geminiLiveNotice")
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("macInspector.info.geminiLiveSection")
    }

    // MARK: - Background Tasks Section

    private var backgroundTasksSection: some View {
        VStack(alignment: .leading, spacing: 7) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                sectionHeading("Background Tasks")
                Spacer()
                if snapshot.hasActiveBackgroundTasks, let onInterruptBackgroundTasks {
                    Button("Interrupt", role: .destructive) {
                        onInterruptBackgroundTasks()
                    }
                    .buttonStyle(.borderless)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(Color(nsColor: .systemRed))
                    .disabled(isLocked)
                    .accessibilityIdentifier("macInspector.info.interruptTasksButton")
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
        .accessibilityIdentifier("macInspector.info.backgroundTasksSection")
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
            HStack(alignment: .top, spacing: 6) {
                Circle()
                    .fill(Color.accentColor)
                    .frame(width: 6, height: 6)
                    .padding(.top, 5)
                Text(command)
                    .font(.caption.monospaced())
                    .foregroundStyle(.primary)
                    .lineLimit(2)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Button {
                    guard !isLocked else { return }
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(command, forType: .string)
                    onToast(NativeToastPayload(kind: .clipboard, message: "Copied command"))
                } label: {
                    Image(systemName: "doc.on.doc")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                .buttonStyle(.borderless)
                .disabled(isLocked)
                .help("Copy command")
                .accessibilityLabel("Copy background command")
            }

        case .wakeTimer(_, let dueAtMs, let delaySeconds):
            let remaining = dueAtMs - nowMs
            let countdown = NativeChatHeaderFormatter.formatWakeCountdown(remainingMs: remaining)
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                VStack(alignment: .leading, spacing: 1) {
                    Text(remaining <= 0 ? "Waking soon…" : "Wakes in \(countdown)")
                        .font(.callout)
                        .foregroundStyle(.primary)
                    Text("\(delaySeconds)s check-back timer")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
                Spacer(minLength: 8)
                if let onCancelWakeTimer {
                    Button(isCancellingWakeTimer ? "Cancelling…" : "Cancel") {
                        onCancelWakeTimer()
                    }
                    .buttonStyle(.link)
                    .font(.caption)
                    .disabled(isLocked || isCancellingWakeTimer)
                    .accessibilityIdentifier("macInspector.info.cancelWakeTimerButton")
                }
            }

        case .subagentSession(_, _, let title, let subtitle, let running, _, _, _, _),
             .subagentChat(_, _, let title, let subtitle, let running, _, _, _):
            Button {
                guard !isLocked, let target = item.nativeTarget else { return }
                onSelectTarget?(target)
            } label: {
                HStack(spacing: 6) {
                    Circle()
                        .fill(running ? Color.accentColor : Color.secondary.opacity(0.45))
                        .frame(width: 6, height: 6)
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
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(isLocked || onSelectTarget == nil)
        }
    }

    // MARK: - Changed Files Section

    private var changedFilesSection: some View {
        VStack(alignment: .leading, spacing: 7) {
            sectionHeading("Changed Files")

            VStack(alignment: .leading, spacing: 4) {
                ForEach(snapshot.changedFiles) { file in
                    changedFileRow(file)
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("macInspector.info.changedFilesSection")
    }

    private func changedFileRow(_ file: WorkspaceInspectorChangedFile) -> some View {
        let isHovered = hoveredFilePath == file.relativePath
        return HStack(spacing: 6) {
            Button {
                guard !isLocked else { return }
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
                                    .foregroundStyle(Color(nsColor: .systemGreen))
                            }
                            if file.deletions > 0 {
                                Text("-\(file.deletions)")
                                    .font(.caption.monospacedDigit())
                                    .foregroundStyle(Color(nsColor: .systemRed))
                            }
                        }
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(isLocked)
            .help(file.hasGitDiff ? "Open \(file.relativePath) in Changes" : "Open \(file.relativePath) in Code Reader")

            if isHovered || !file.hasGitDiff {
                Button {
                    guard !isLocked else { return }
                    onOpenFileInCodeReader(file.relativePath)
                } label: {
                    Image(systemName: "doc.text")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                .buttonStyle(.borderless)
                .disabled(isLocked)
                .help("Open \(file.relativePath) in Code Reader")
                .accessibilityLabel("Open \(file.displayName) in Code Reader")
            }
        }
        .padding(.vertical, 2)
        .padding(.horizontal, 4)
        .background(
            isHovered ? Color.primary.opacity(0.05) : Color.clear,
            in: RoundedRectangle(cornerRadius: 4, style: .continuous)
        )
        .onHover { hovering in
            hoveredFilePath = hovering ? file.relativePath : (hoveredFilePath == file.relativePath ? nil : hoveredFilePath)
        }
        .contextMenu {
            if file.hasGitDiff {
                Button("Open in Changes") {
                    onOpenFileInDiff(file.relativePath)
                }
            }
            Button("Open in Code Reader") {
                onOpenFileInCodeReader(file.relativePath)
            }
        }
        .accessibilityIdentifier("macInspector.info.changedFile.\(file.displayName)")
    }

    // MARK: - Shared Row Primitives

    private func sectionHeading(_ title: String) -> some View {
        Text(title)
            .font(.caption.weight(.semibold))
            .foregroundStyle(.secondary)
    }

    private func detailRow(_ row: WorkspaceInspectorDetailRow) -> some View {
        VStack(alignment: .leading, spacing: 1) {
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
        .help(row.tooltip ?? "\(row.label): \(row.value)")
        .accessibilityElement(children: .combine)
        .accessibilityLabel(row.label)
        .accessibilityValue([row.value, row.detail].compactMap { $0 }.joined(separator: ", "))
        .accessibilityIdentifier("macInspector.info.row.\(row.id)")
    }

    private func valueColor(_ tone: WorkspaceInspectorValueTone) -> Color {
        switch tone {
        case .primary: return .primary
        case .secondary: return .secondary
        case .accent: return Color.accentColor
        case .warning: return Color(nsColor: .systemOrange)
        case .danger: return Color(nsColor: .systemRed)
        }
    }

    private func noticeAccentColor(_ variant: NativeDisclosureVariant) -> Color {
        switch variant {
        case .danger, .warn: return Color(nsColor: .systemOrange)
        case .info: return .secondary
        }
    }

    private func folderDisplayName(_ path: String) -> String {
        let trimmed = path.hasSuffix("/") ? String(path.dropLast()) : path
        return trimmed.split(separator: "/").last.map(String.init) ?? path
    }
}
#endif
