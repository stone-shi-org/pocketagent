#if os(macOS)
import AppKit
import Foundation
import PocketAgentCore
import SwiftUI

// MARK: - Grouped Disclosure Pill & Expandable Drawer (PA-431, mirrors TopbarDisclosureBadge.tsx)

struct MacDisclosurePillButton: View {
    let items: [NativeDisclosureItem]
    let isOpen: Bool
    let isCompact: Bool
    let isDisabled: Bool
    let onToggle: () -> Void

    @State private var isHovered = false

    var body: some View {
        if let summary = NativeDisclosureBuilder.pillSummary(for: items) {
            let tint = severityColor(summary.primary.variant)
            Button(action: onToggle) {
                HStack(spacing: isCompact ? 3 : 4) {
                    Image(systemName: summary.primary.icon.sfSymbolName)
                        .font(.system(size: 11, weight: .semibold))

                    if isCompact {
                        Text(summary.compactCountText)
                            .font(.system(size: 10.5, weight: .bold).monospacedDigit())
                    } else {
                        Text(summary.primary.label)
                            .font(.system(size: 11, weight: .semibold))
                            .lineLimit(1)

                        if summary.extraCount > 0 {
                            Text("+\(summary.extraCount)")
                                .font(.system(size: 10, weight: .bold).monospacedDigit())
                                .padding(.horizontal, 4)
                                .padding(.vertical, 1)
                                .background(tint.opacity(0.14), in: Capsule())
                        }
                    }

                    Image(systemName: "chevron.down")
                        .font(.system(size: 9, weight: .bold))
                        .rotationEffect(.degrees(isOpen ? 180 : 0))
                        .opacity(isOpen ? 1.0 : 0.72)
                }
                .foregroundStyle(tint)
                .padding(.horizontal, isCompact ? 6 : 8)
                .frame(height: 24)
                .background(
                    tint.opacity((isOpen || isHovered) ? 0.18 : 0.11),
                    in: Capsule()
                )
                .overlay(
                    Capsule().stroke(
                        tint.opacity((isOpen || isHovered) ? 0.50 : 0.30),
                        lineWidth: 1
                    )
                )
            }
            .buttonStyle(.plain)
            .disabled(isDisabled)
            .onHover { isHovered = $0 }
            .help(summary.hoverTooltip)
            .accessibilityLabel(summary.accessibilitySummary)
            .accessibilityValue(isOpen ? "Expanded" : "Collapsed")
            .accessibilityIdentifier("macNativeChat.disclosurePill")
        }
    }

    private func severityColor(_ variant: NativeDisclosureVariant) -> Color {
        switch variant {
        case .danger: return Color(nsColor: .systemRed)
        case .warn: return Color(nsColor: .systemOrange)
        case .info: return Color.accentColor
        }
    }
}

struct MacDisclosureDrawer: View {
    let items: [NativeDisclosureItem]
    let enableEscapeDismiss: Bool
    let onClose: () -> Void

    init(
        items: [NativeDisclosureItem],
        enableEscapeDismiss: Bool = true,
        onClose: @escaping () -> Void
    ) {
        self.items = items
        self.enableEscapeDismiss = enableEscapeDismiss
        self.onClose = onClose
    }

    var body: some View {
        let sorted = NativeDisclosureBuilder.sort(items)
        if !sorted.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 8) {
                    Text(sorted.count == 1 ? "ACTIVE NOTICE" : "ACTIVE NOTICES (\(sorted.count))")
                        .font(.system(size: 10.5, weight: .semibold))
                        .tracking(0.4)
                        .foregroundStyle(.secondary)
                    Spacer()
                    Button(action: onClose) {
                        Image(systemName: "xmark")
                            .font(.system(size: 10.5, weight: .semibold))
                            .foregroundStyle(.secondary)
                            .frame(width: 22, height: 22)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .optionalEscapeShortcut(enableEscapeDismiss)
                    .help("Close notices (Esc)")
                    .accessibilityLabel("Close notices")
                    .accessibilityIdentifier("macNativeChat.disclosureDrawer.close")
                }

                VStack(alignment: .leading, spacing: 6) {
                    ForEach(sorted) { item in
                        let tint = severityColor(item.variant)
                        HStack(alignment: .top, spacing: 0) {
                            Rectangle()
                                .fill(tint)
                                .frame(width: 3)

                            VStack(alignment: .leading, spacing: 4) {
                                HStack(spacing: 5) {
                                    Image(systemName: item.icon.sfSymbolName)
                                        .font(.system(size: 11, weight: .semibold))
                                    Text(item.label)
                                        .font(.system(size: 11.5, weight: .semibold))
                                }
                                .foregroundStyle(tint)
                                .padding(.horizontal, 7)
                                .padding(.vertical, 2)
                                .background(tint.opacity(0.12), in: Capsule())

                                Text(item.detail)
                                    .font(.system(size: 12))
                                    .foregroundStyle(.primary)
                                    .fixedSize(horizontal: false, vertical: true)
                                    .textSelection(.enabled)
                            }
                            .padding(.horizontal, 10)
                            .padding(.vertical, 7)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        }
                        .background(Color(nsColor: .textBackgroundColor))
                        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .stroke(Color.primary.opacity(0.10), lineWidth: 1)
                        )
                        .accessibilityIdentifier("macNativeChat.disclosureItem.\(item.id)")
                    }
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 8)
            .background(Color(nsColor: .controlBackgroundColor))
            .overlay(alignment: .bottom) {
                Divider()
            }
            .accessibilityIdentifier("macNativeChat.disclosureDrawer")
        }
    }

    private func severityColor(_ variant: NativeDisclosureVariant) -> Color {
        switch variant {
        case .danger: return Color(nsColor: .systemRed)
        case .warn: return Color(nsColor: .systemOrange)
        case .info: return Color.accentColor
        }
    }
}

// MARK: - Topbar Connection & Session Status Badges (mirrors StatusBadge.tsx)

struct MacConnectionStatusBadges: View {
    let connection: NativeChatConnectionBadgeState
    let status: NativeChatSessionStatusBadge

    var body: some View {
        VStack(alignment: .trailing, spacing: 2) {
            badgePill(
                text: connection.label,
                tint: connectionTint,
                showDot: true
            )
            .accessibilityIdentifier("macNativeChat.connectionBadge")

            badgePill(
                text: status.label,
                tint: statusTint,
                showDot: false
            )
            .accessibilityIdentifier("macNativeChat.statusBadge")
        }
        .fixedSize()
    }

    private var connectionTint: Color {
        switch connection {
        case .connected: return .green
        case .connecting: return .secondary
        case .reconnecting: return .orange
        case .disconnected: return .red
        }
    }

    private var statusTint: Color {
        switch status {
        case .running: return Color.accentColor
        case .idle: return .green
        case .starting: return .secondary
        case .resuming: return .orange
        case .exited, .killed, .interrupted: return .secondary
        case .error: return .red
        }
    }

    private func badgePill(text: String, tint: Color, showDot: Bool) -> some View {
        HStack(spacing: 4) {
            if showDot {
                Circle()
                    .fill(tint)
                    .frame(width: 5.5, height: 5.5)
            }
            Text(text)
                .font(.system(size: 10, weight: .semibold))
                .lineLimit(1)
        }
        .foregroundStyle(tint)
        .padding(.horizontal, 6)
        .padding(.vertical, 1.5)
        .background(tint.opacity(0.11), in: Capsule())
        .overlay(Capsule().stroke(tint.opacity(0.24), lineWidth: 0.75))
    }
}

// MARK: - Rich Header Subtitle (mirrors SessionHeaderSubtitle.tsx)

struct MacSessionHeaderSubtitle: View {
    let target: FastPathTargetSelection
    let session: NativeChatSessionMetadata?
    let planner: NativeChatPlannerMetadata?
    let git: NativeChatGitContext?
    let modelLabel: String?
    let isReconnecting: Bool

    var body: some View {
        HStack(spacing: 6) {
            if isReconnecting {
                Text("Reconnecting…")
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(.orange)
                    .lineLimit(1)
            } else {
                agentLabelView

                if let git {
                    gitBadgeView(git)
                } else if let workspaceText = fallbackWorkspaceLabel {
                    Text(workspaceText)
                        .font(.system(size: 11.5))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                        .help(session?.cwd.isEmpty == false ? session!.cwd : workspaceText)
                }

                if let modelLabel, !modelLabel.isEmpty {
                    Text(modelLabel)
                        .font(.system(size: 10.5, weight: .medium))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1.5)
                        .background(Color.primary.opacity(0.06), in: Capsule())
                        .overlay(Capsule().stroke(Color.primary.opacity(0.10), lineWidth: 0.75))
                        .help("Model: \(modelLabel)")
                        .accessibilityIdentifier("macNativeChat.headerModelBadge")
                }
            }
        }
    }

    @ViewBuilder
    private var agentLabelView: some View {
        switch target {
        case .plannerChat(_, _, _, let fallbackWorkspace, _):
            let wsName = planner?.workspaceName ?? fallbackWorkspace ?? "Pocket Agent"
            HStack(spacing: 4) {
                Image(systemName: "sparkles")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(Color.accentColor)
                Text(wsName)
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
            .help("Pocket Agent: \(wsName)")

        case .codingSession(_, _, _, let fallbackAgent, _, _, _),
             .conversation(_, _, _, let fallbackAgent, _):
            let agentName = (session?.agentDisplayName.isEmpty == false ? session!.agentDisplayName : fallbackAgent)
            HStack(spacing: 4) {
                Image(systemName: "cpu")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(agentTint(session?.agent))
                Text(agentName)
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
            .help(agentName)

        case .notesVault, .docWorkspace, .terminalSession:
            Text(target.subtitle)
                .font(.system(size: 11.5))
                .foregroundStyle(.secondary)
                .lineLimit(1)
        }
    }

    private var fallbackWorkspaceLabel: String? {
        guard !target.isPlannerChat else { return nil }
        if let label = session?.workspaceLabel, !label.isEmpty {
            return label
        }
        if let cwd = session?.cwd, !cwd.isEmpty {
            return (cwd as NSString).lastPathComponent
        }
        if case .codingSession(_, _, _, _, let cwd, _, _) = target, let cwd, !cwd.isEmpty {
            return (cwd as NSString).lastPathComponent
        }
        if case .conversation(_, _, _, _, let cwd) = target, let cwd, !cwd.isEmpty {
            return (cwd as NSString).lastPathComponent
        }
        return nil
    }

    private func gitBadgeView(_ git: NativeChatGitContext) -> some View {
        let tooltip: String
        if let session {
            tooltip = NativeChatHeaderFormatter.formatGitTooltip(session: session, git: git)
        } else {
            tooltip = git.branchDisplayLabel
        }
        return HStack(spacing: 4) {
            Image(systemName: "arrow.triangle.branch")
                .font(.system(size: 10, weight: .semibold))
                .foregroundStyle(.secondary)

            Text(git.showWorktree ? "\(git.branchDisplayLabel) · \(git.worktreeName ?? "")" : git.branchDisplayLabel)
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(.primary)
                .lineLimit(1)
                .truncationMode(.middle)

            if let status = git.gitStatus {
                Circle()
                    .fill(gitStatusColor(status))
                    .frame(width: 6, height: 6)
                    .accessibilityLabel(git.gitStatusLabel ?? status)
            }
        }
        .padding(.horizontal, 6)
        .padding(.vertical, 1.5)
        .background(Color.primary.opacity(0.055), in: Capsule())
        .overlay(Capsule().stroke(Color.primary.opacity(0.10), lineWidth: 0.75))
        .help(tooltip)
        .accessibilityIdentifier("macNativeChat.headerGitBadge")
    }

    private func gitStatusColor(_ status: String) -> Color {
        switch status {
        case "clean": return .green
        case "unpushed": return .orange
        case "dirty": return .red
        default: return .secondary
        }
    }

    private func agentTint(_ agent: String?) -> Color {
        switch (agent ?? "").lowercased() {
        case let a where a.hasPrefix("claude"): return Color.orange
        case "agy", "gemini": return Color.blue
        case "codex": return Color.green
        case "opencode": return Color.purple
        default: return Color.accentColor
        }
    }
}

// MARK: - Agent Mode Picker Popover (mirrors AgentModePicker.tsx)

struct MacAgentModePopover: View {
    let modes: [NativeAgentModeInfo]
    let currentModeID: String?
    let skipPermissionsEnabled: Bool
    let onPick: (String) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("Agent Mode")
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(.secondary)
                .padding(.horizontal, 6)

            if skipPermissionsEnabled {
                HStack(alignment: .top, spacing: 6) {
                    Image(systemName: "exclamationmark.shield.fill")
                        .font(.system(size: 11.5))
                        .foregroundStyle(.red)
                        .padding(.top, 1)
                    Text(NativeDisclosureBuilder.skipPermissionsModeNote)
                        .font(.system(size: 11))
                        .foregroundStyle(.primary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .padding(8)
                .background(Color.red.opacity(0.09), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 7, style: .continuous)
                        .stroke(Color.red.opacity(0.25), lineWidth: 1)
                )
            }

            VStack(alignment: .leading, spacing: 2) {
                ForEach(modes) { mode in
                    let isCurrent = mode.id == currentModeID
                    Button {
                        onPick(mode.id)
                    } label: {
                        VStack(alignment: .leading, spacing: 2) {
                            HStack(spacing: 6) {
                                Text(mode.name)
                                    .font(.system(size: 12.5, weight: isCurrent ? .semibold : .medium))
                                    .foregroundStyle(.primary)
                                if mode.isAutoApproving {
                                    Text("Auto-approves")
                                        .font(.system(size: 10, weight: .semibold))
                                        .foregroundStyle(.red)
                                        .padding(.horizontal, 5)
                                        .padding(.vertical, 1)
                                        .background(Color.red.opacity(0.12), in: Capsule())
                                }
                                Spacer(minLength: 8)
                                if isCurrent {
                                    Image(systemName: "checkmark")
                                        .font(.system(size: 11, weight: .bold))
                                        .foregroundStyle(Color.accentColor)
                                }
                            }
                            if !mode.description.isEmpty {
                                Text(mode.description)
                                    .font(.system(size: 11))
                                    .foregroundStyle(.secondary)
                                    .fixedSize(horizontal: false, vertical: true)
                                    .multilineTextAlignment(.leading)
                            }
                        }
                        .padding(.horizontal, 8)
                        .padding(.vertical, 6)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(
                            isCurrent ? Color.accentColor.opacity(0.10) : Color.clear,
                            in: RoundedRectangle(cornerRadius: 7, style: .continuous)
                        )
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("macNativeChat.modeOption.\(mode.id)")
                }
            }
        }
        .padding(10)
        .frame(width: 310)
    }
}

// MARK: - Background Tasks Pill & Expandable Drawer (mirrors BackgroundTasksBar.tsx)

struct MacBackgroundTasksPill: View {
    let items: [NativeChatBackgroundTaskItem]
    let isOpen: Bool
    let isDisabled: Bool
    let onToggle: () -> Void
    let onTimerElapsed: (() -> Void)?

    @State private var lastElapsedDueAtMs: Int64?

    private var hasWakeTimer: Bool {
        items.contains(where: \.isWakeTimer)
    }

    var body: some View {
        if !items.isEmpty {
            if hasWakeTimer {
                TimelineView(.periodic(from: .now, by: 1.0)) { context in
                    let nowMs = Int64(context.date.timeIntervalSince1970 * 1000)
                    pillButton(nowMs: nowMs)
                        .onChange(of: nowMs / 1000) { _, _ in
                            checkWakeElapsed(nowMs: nowMs)
                        }
                }
            } else {
                pillButton(nowMs: Int64(Date().timeIntervalSince1970 * 1000))
            }
        }
    }

    private func pillButton(nowMs: Int64) -> some View {
        let summary = NativeChatHeaderFormatter.describeBackgroundTasks(items, nowMs: nowMs)
        let isActive = summary.activeCount > 0
        let onlyTimer = items.count == 1 && items[0].isWakeTimer
        let tint: Color = isActive ? Color(nsColor: .systemOrange) : .secondary

        return Button(action: onToggle) {
            HStack(spacing: 5) {
                if isActive {
                    if onlyTimer {
                        Image(systemName: "clock")
                            .font(.system(size: 10.5, weight: .semibold))
                    } else {
                        Circle()
                            .fill(tint)
                            .frame(width: 6.5, height: 6.5)
                    }
                } else {
                    Image(systemName: "person.2")
                        .font(.system(size: 10.5, weight: .semibold))
                }

                Text(summary.label)
                    .font(.system(size: 11, weight: isActive ? .semibold : .medium))
                    .lineLimit(1)

                if let preview = summary.preview, !preview.isEmpty {
                    Text(preview)
                        .font(.system(size: 10.5, design: .monospaced))
                        .foregroundStyle(tint.opacity(0.85))
                        .lineLimit(1)
                        .truncationMode(.tail)
                        .frame(maxWidth: 160, alignment: .leading)
                }

                Image(systemName: "chevron.down")
                    .font(.system(size: 9, weight: .bold))
                    .rotationEffect(.degrees(isOpen ? 180 : 0))
                    .opacity(0.75)
            }
            .foregroundStyle(isActive ? tint : .primary)
            .padding(.horizontal, 8)
            .frame(height: 24)
            .background(
                isActive
                    ? tint.opacity(isOpen ? 0.20 : 0.12)
                    : Color.primary.opacity(isOpen ? 0.10 : 0.05),
                in: Capsule()
            )
            .overlay(
                Capsule().stroke(
                    isActive
                        ? tint.opacity(isOpen ? 0.50 : 0.34)
                        : Color.primary.opacity(0.14),
                    lineWidth: 1
                )
            )
        }
        .buttonStyle(.plain)
        .disabled(isDisabled)
        .help(summary.preview.map { "\(summary.label): \($0)" } ?? summary.label)
        .accessibilityIdentifier("macNativeChat.backgroundTasksPill")
    }

    private func checkWakeElapsed(nowMs: Int64) {
        for item in items {
            if case .wakeTimer(_, let dueAtMs, _) = item,
               nowMs >= dueAtMs + 1500,
               lastElapsedDueAtMs != dueAtMs {
                lastElapsedDueAtMs = dueAtMs
                onTimerElapsed?()
            }
        }
    }
}

struct MacBackgroundTasksDrawer: View {
    let items: [NativeChatBackgroundTaskItem]
    let busyNote: String?
    let isLocked: Bool
    let isCancellingTimer: Bool
    let enableEscapeDismiss: Bool
    let onInterrupt: (() -> Void)?
    let onCancelWakeTimer: (() -> Void)?
    let onOpenTarget: ((FastPathTargetSelection) -> Void)?
    let onToast: (NativeToastPayload) -> Void
    let onClose: () -> Void

    init(
        items: [NativeChatBackgroundTaskItem],
        busyNote: String?,
        isLocked: Bool,
        isCancellingTimer: Bool,
        enableEscapeDismiss: Bool = true,
        onInterrupt: (() -> Void)?,
        onCancelWakeTimer: (() -> Void)?,
        onOpenTarget: ((FastPathTargetSelection) -> Void)?,
        onToast: @escaping (NativeToastPayload) -> Void,
        onClose: @escaping () -> Void
    ) {
        self.items = items
        self.busyNote = busyNote
        self.isLocked = isLocked
        self.isCancellingTimer = isCancellingTimer
        self.enableEscapeDismiss = enableEscapeDismiss
        self.onInterrupt = onInterrupt
        self.onCancelWakeTimer = onCancelWakeTimer
        self.onOpenTarget = onOpenTarget
        self.onToast = onToast
        self.onClose = onClose
    }

    private var hasWakeTimer: Bool {
        items.contains(where: \.isWakeTimer)
    }

    var body: some View {
        if !items.isEmpty {
            if hasWakeTimer {
                TimelineView(.periodic(from: .now, by: 1.0)) { context in
                    drawerContent(nowMs: Int64(context.date.timeIntervalSince1970 * 1000))
                }
            } else {
                drawerContent(nowMs: Int64(Date().timeIntervalSince1970 * 1000))
            }
        }
    }

    private func drawerContent(nowMs: Int64) -> some View {
        let activeCount = items.filter(\.isRunning).count
        let heading = activeCount > 0
            ? "Background tasks · \(activeCount) running"
            : "Subagents (\(items.count))"

        return VStack(alignment: .leading, spacing: 7) {
            HStack(spacing: 8) {
                HStack(spacing: 6) {
                    Text(heading)
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(.primary)
                    if let busyNote, activeCount > 0 {
                        Text("· \(busyNote)")
                            .font(.system(size: 11))
                            .foregroundStyle(.secondary)
                    }
                }
                Spacer()
                if let onInterrupt, activeCount > 0 {
                    Button(action: onInterrupt) {
                        Label("Interrupt", systemImage: "stop.fill")
                            .font(.system(size: 11, weight: .semibold))
                    }
                    .buttonStyle(.bordered)
                    .tint(.red)
                    .controlSize(.mini)
                    .disabled(isLocked)
                    .accessibilityIdentifier("macNativeChat.backgroundTasks.interrupt")
                }
                Button(action: onClose) {
                    Image(systemName: "xmark")
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(.secondary)
                        .frame(width: 22, height: 22)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .optionalEscapeShortcut(enableEscapeDismiss)
                .help("Hide background tasks (Esc)")
                .accessibilityIdentifier("macNativeChat.backgroundTasks.close")
            }

            VStack(alignment: .leading, spacing: 6) {
                ForEach(items) { item in
                    rowView(for: item, nowMs: nowMs)
                }
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(Color(nsColor: .controlBackgroundColor))
        .overlay(alignment: .bottom) {
            Divider()
        }
        .accessibilityIdentifier("macNativeChat.backgroundTasksDrawer")
    }

    @ViewBuilder
    private func rowView(for item: NativeChatBackgroundTaskItem, nowMs: Int64) -> some View {
        switch item {
        case .command(_, let command):
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    Image(systemName: "terminal")
                        .font(.system(size: 11))
                        .foregroundStyle(.secondary)
                    Text("Running command")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(.secondary)
                    Spacer()
                    Button {
                        guard !isLocked else { return }
                        NSPasteboard.general.clearContents()
                        NSPasteboard.general.setString(command, forType: .string)
                        onToast(NativeToastPayload(kind: .clipboard, message: "Copied command"))
                    } label: {
                        Label("Copy", systemImage: "doc.on.doc")
                            .font(.system(size: 10.5, weight: .medium))
                    }
                    .buttonStyle(.borderless)
                    .disabled(isLocked)
                }
                Text(command)
                    .font(.system(size: 11.5, design: .monospaced))
                    .foregroundStyle(.primary)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
            }
            .padding(8)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color(nsColor: .textBackgroundColor), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                    .stroke(Color.primary.opacity(0.10), lineWidth: 1)
            )

        case .wakeTimer(_, let dueAtMs, let delaySeconds):
            let remaining = dueAtMs - nowMs
            let countdown = NativeChatHeaderFormatter.formatWakeCountdown(remainingMs: remaining)
            HStack(spacing: 10) {
                Image(systemName: "clock")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(.orange)
                VStack(alignment: .leading, spacing: 1) {
                    Text(remaining <= 0 ? "Wake timer firing…" : "Wakes in \(countdown)")
                        .font(.system(size: 12, weight: .semibold))
                    Text("Scheduled \(delaySeconds)s check-back timer")
                        .font(.system(size: 11))
                        .foregroundStyle(.secondary)
                }
                Spacer()
                if let onCancelWakeTimer {
                    Button(isCancellingTimer ? "Cancelling…" : "Cancel") {
                        onCancelWakeTimer()
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.mini)
                    .disabled(isLocked || isCancellingTimer)
                    .accessibilityIdentifier("macNativeChat.backgroundTasks.cancelTimer")
                }
            }
            .padding(8)
            .background(Color(nsColor: .textBackgroundColor), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                    .stroke(Color.orange.opacity(0.28), lineWidth: 1)
            )

        case .subagentSession(_, _, let title, let subtitle, let running, _, _, _, _),
             .subagentChat(_, _, let title, let subtitle, let running, _, _, _):
            Button {
                guard !isLocked, let target = item.nativeTarget else { return }
                onOpenTarget?(target)
            } label: {
                HStack(spacing: 8) {
                    Circle()
                        .fill(running ? Color.green : Color.secondary.opacity(0.45))
                        .frame(width: 7, height: 7)
                    VStack(alignment: .leading, spacing: 1) {
                        Text(title)
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(.primary)
                            .lineLimit(1)
                        Text(subtitle)
                            .font(.system(size: 11))
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                    Spacer()
                    Image(systemName: "chevron.right")
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(.secondary)
                }
                .padding(.horizontal, 9)
                .padding(.vertical, 6)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(isLocked)
            .background(Color(nsColor: .textBackgroundColor), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                    .stroke(running ? Color.green.opacity(0.30) : Color.primary.opacity(0.10), lineWidth: 1)
            )
        }
    }
}

// MARK: - Rate-Limit Overlay Banner (mirrors RateLimitOverlay in AgentPane.tsx)

struct MacRateLimitBanner: View {
    let limit: NativeRateLimitInfo
    let isScheduling: Bool
    let scheduledSuccess: Bool
    let isDisabled: Bool
    let onScheduleContinue: () -> Void

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: "clock.badge.exclamationmark")
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(.orange)

            Text(limit.detailText())
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(.primary)
                .lineLimit(2)

            Spacer(minLength: 8)

            if scheduledSuccess {
                Label("Continuation scheduled", systemImage: "checkmark.circle.fill")
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(.green)
            } else {
                Button(action: onScheduleContinue) {
                    if isScheduling {
                        HStack(spacing: 5) {
                            ProgressView()
                                .controlSize(.mini)
                            Text("Scheduling…")
                        }
                    } else {
                        Text("Continue after limit reset")
                    }
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(isDisabled || isScheduling)
                .accessibilityIdentifier("macNativeChat.rateLimit.scheduleButton")
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 7)
        .background(Color.orange.opacity(0.11))
        .overlay(alignment: .bottom) {
            Divider()
        }
        .accessibilityIdentifier("macNativeChat.rateLimitBanner")
    }
}

// MARK: - Touched Files Inline List (mirrors .file-list in AgentPane.tsx)

struct MacTouchedFilesDrawer: View {
    let files: [String]
    let sessionCwd: String?
    let isDisabled: Bool
    let enableEscapeDismiss: Bool
    let onOpenCodeReader: (String) -> Void
    let onOpenDiff: (String) -> Void
    let onClose: () -> Void

    init(
        files: [String],
        sessionCwd: String?,
        isDisabled: Bool,
        enableEscapeDismiss: Bool = true,
        onOpenCodeReader: @escaping (String) -> Void,
        onOpenDiff: @escaping (String) -> Void,
        onClose: @escaping () -> Void
    ) {
        self.files = files
        self.sessionCwd = sessionCwd
        self.isDisabled = isDisabled
        self.enableEscapeDismiss = enableEscapeDismiss
        self.onOpenCodeReader = onOpenCodeReader
        self.onOpenDiff = onOpenDiff
        self.onClose = onClose
    }

    var body: some View {
        if !files.isEmpty {
            VStack(alignment: .leading, spacing: 5) {
                HStack {
                    Text("TOUCHED FILES (\(files.count))")
                        .font(.system(size: 10.5, weight: .semibold))
                        .tracking(0.4)
                        .foregroundStyle(.secondary)
                    Spacer()
                    Button(action: onClose) {
                        Image(systemName: "xmark")
                            .font(.system(size: 10.5, weight: .semibold))
                            .foregroundStyle(.secondary)
                            .frame(width: 22, height: 22)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .optionalEscapeShortcut(enableEscapeDismiss)
                    .help("Close touched files list (Esc)")
                }

                ScrollView {
                    VStack(alignment: .leading, spacing: 3) {
                        ForEach(files, id: \.self) { file in
                            let relative = NativeChatHeaderFormatter.relativeFilePath(file, sessionCwd: sessionCwd)
                            HStack(spacing: 6) {
                                Button {
                                    guard !isDisabled else { return }
                                    onOpenCodeReader(relative ?? file)
                                } label: {
                                    HStack(spacing: 6) {
                                        Image(systemName: "doc.text")
                                            .font(.system(size: 11))
                                            .foregroundStyle(.secondary)
                                        Text(relative ?? file)
                                            .font(.system(size: 11.5, design: .monospaced))
                                            .foregroundStyle(.primary)
                                            .lineLimit(1)
                                            .truncationMode(.middle)
                                        Spacer(minLength: 4)
                                    }
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .disabled(isDisabled)
                                .help("Open \(file) in Code Reader")

                                Button {
                                    guard !isDisabled else { return }
                                    onOpenDiff(relative ?? file)
                                } label: {
                                    Text("Diff")
                                        .font(.system(size: 10.5, weight: .medium))
                                }
                                .buttonStyle(.bordered)
                                .controlSize(.mini)
                                .disabled(isDisabled)
                                .help("View Git Diff for \(relative ?? file)")
                            }
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(
                                Color(nsColor: .textBackgroundColor),
                                in: RoundedRectangle(cornerRadius: 6, style: .continuous)
                            )
                        }
                    }
                }
                .frame(maxHeight: 150)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 8)
            .background(Color(nsColor: .controlBackgroundColor))
            .overlay(alignment: .bottom) {
                Divider()
            }
            .accessibilityIdentifier("macNativeChat.touchedFilesList")
        }
    }
}

// MARK: - Host Directory Picker Sheet for Pocket Agent Document Workspaces

struct MacDocWorkspaceFolderPickerSheet: View {
    let isLocked: Bool
    let onBrowse: (String?) async throws -> NativeBrowseDirectoryResponse
    let onPick: (String, Bool) -> Void
    let onCancel: () -> Void

    @State private var current: NativeBrowseDirectoryResponse?
    @State private var isLoading = true
    @State private var errorMessage: String?
    @State private var newFolderName = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    Text("New Document Workspace Folder")
                        .font(.headline)
                    Text("Pick an existing directory on the host or create a new folder to attach to this Pocket Agent chat.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                Spacer()
                Button("Cancel", action: onCancel)
                    .keyboardShortcut(.escape, modifiers: [])
            }

            if let errorMessage {
                HStack(spacing: 6) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .foregroundStyle(.red)
                    Text(errorMessage)
                        .font(.caption)
                        .foregroundStyle(.red)
                }
                .padding(8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Color.red.opacity(0.08), in: RoundedRectangle(cornerRadius: 7))
            }

            if isLoading && current == nil {
                HStack(spacing: 8) {
                    ProgressView()
                        .controlSize(.small)
                    Text("Loading directories…")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, minHeight: 220, alignment: .center)
            } else if let current {
                HStack(spacing: 8) {
                    Button {
                        if let parent = current.parent {
                            Task { await loadDirectory(parent) }
                        }
                    } label: {
                        Image(systemName: "chevron.left")
                    }
                    .disabled(current.parent == nil || isLoading || isLocked)
                    .help("Up one level")

                    Text(current.label)
                        .font(.system(size: 12.5, weight: .medium, design: .monospaced))
                        .lineLimit(1)
                        .truncationMode(.middle)
                        .help(current.path)

                    Spacer()

                    Button("Use This Folder") {
                        onPick(current.path, false)
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    .disabled(isLocked)
                }

                HStack(spacing: 8) {
                    TextField("New folder in \(current.label)", text: $newFolderName)
                        .textFieldStyle(.roundedBorder)
                        .disabled(isLocked)
                        .onSubmit {
                            submitNewFolder(in: current)
                        }
                    Button("Create & Attach") {
                        submitNewFolder(in: current)
                    }
                    .disabled(
                        isLocked
                            || newFolderName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                            || newFolderName.contains("/")
                            || newFolderName.contains("\\")
                    )
                }

                List(current.entries) { entry in
                    Button {
                        Task { await loadDirectory(entry.path) }
                    } label: {
                        HStack(spacing: 8) {
                            Image(systemName: "folder")
                                .foregroundStyle(Color.accentColor)
                            Text(entry.name)
                                .font(.system(size: 13))
                                .foregroundStyle(.primary)
                            Spacer()
                            Image(systemName: "chevron.right")
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(isLocked)
                }
                .listStyle(.inset)
                .frame(minHeight: 220)
            }
        }
        .padding(16)
        .frame(width: 500, height: 420)
        .task {
            await loadDirectory(nil)
        }
        .onChange(of: isLocked) { _, locked in
            if locked { onCancel() }
        }
    }

    private func loadDirectory(_ path: String?) async {
        guard !isLocked else { return }
        isLoading = true
        errorMessage = nil
        do {
            current = try await onBrowse(path)
        } catch {
            errorMessage = error.localizedDescription
        }
        isLoading = false
    }

    private func submitNewFolder(in dir: NativeBrowseDirectoryResponse) {
        let trimmed = newFolderName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !trimmed.contains("/"), !trimmed.contains("\\"), !isLocked else { return }
        let base = dir.path.hasSuffix("/") ? String(dir.path.dropLast()) : dir.path
        let joined = base.isEmpty ? "/\(trimmed)" : "\(base)/\(trimmed)"
        onPick(joined, true)
    }
}

private extension View {
    @ViewBuilder
    func optionalEscapeShortcut(_ enabled: Bool) -> some View {
        if enabled {
            self.keyboardShortcut(.escape, modifiers: [])
        } else {
            self
        }
    }
}
#endif
