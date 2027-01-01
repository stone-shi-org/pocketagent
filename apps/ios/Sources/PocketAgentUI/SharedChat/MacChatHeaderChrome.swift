import Foundation
import PocketAgentCore
import SwiftUI

// MARK: - Always-Visible Labelled Toolbar Attention Item (PA-433)

/// Labelled toolbar button shown strictly while an attention-worthy condition is active:
/// - Auto-approve on terminal sessions (chat auto-approve / edits auto-approved live in the composer per PA-436)
/// - Desktop control attached (orange, text label)
/// - Provider notices (orange, text label)
/// - Live microphone or active/paused meeting recording (red / orange, text label)
///
/// Uses system text styles and semantic AppKit colors so light, dark, Increase Contrast,
/// Reduce Transparency, and Reduce Motion all render cleanly.
struct MacToolbarAttentionButton: View {
    let item: MacToolbarAttentionItem
    let standingNotices: [NativeDisclosureItem]
    let isDisabled: Bool
    let onActivateAudio: () -> Void
    let onOpenInspectorInfo: () -> Void

    @Environment(\.colorSchemeContrast) private var colorSchemeContrast
    @Environment(\.chatIsCompactWidth) private var isCompactWidth
    @State private var showingNoticePopover = false

    private var tint: Color {
        switch item.tone {
        case .orange: return ChatPlatformColors.systemOrange
        case .red: return ChatPlatformColors.systemRed
        }
    }

    private var isIncreaseContrast: Bool {
        colorSchemeContrast == .increased
    }

    var body: some View {
        Button {
            guard !isDisabled else { return }
            if item.kind.isStandingNotice {
                showingNoticePopover.toggle()
            } else {
                onActivateAudio()
            }
        } label: {
            HStack(spacing: 4) {
                Image(systemName: item.systemImage)
                    .font(.caption.weight(.semibold))
                Text(item.label)
                    .font(.callout.weight(.medium))
                    .lineLimit(1)
            }
            .foregroundStyle(tint)
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background(
                tint.opacity(isIncreaseContrast ? 0.20 : 0.12),
                in: Capsule()
            )
            .overlay(
                Capsule().stroke(
                    tint.opacity(isIncreaseContrast ? 0.72 : 0.34),
                    lineWidth: isIncreaseContrast ? 1.25 : 0.75
                )
            )
            .chatPlatformTouchTarget()
        }
        .buttonStyle(.plain)
        .disabled(isDisabled)
        .chatPlatformPopoverOrCompactSheet(
            isPresented: $showingNoticePopover,
            isCompactWidth: isCompactWidth,
            arrowEdge: .bottom
        ) {
            MacToolbarDisclosuresPopover(
                primaryItem: item,
                allNotices: standingNotices,
                isCompactSheet: isCompactWidth,
                onDismiss: {
                    showingNoticePopover = false
                },
                onOpenInspectorInfo: {
                    showingNoticePopover = false
                    onOpenInspectorInfo()
                }
            )
        }
        .onChange(of: isDisabled) { _, disabled in
            if disabled { showingNoticePopover = false }
        }
        .help(item.tooltip)
        .accessibilityLabel("\(item.label). \(item.detail)")
        .accessibilityIdentifier("macShell.attention.\(item.kind.rawValue)")
    }
}

/// Popover showing the full explanation for active standing notices when the user clicks
/// an orange toolbar notice button (Auto-approve, Edits auto-approved, Desktop control,
/// or Provider notice). Standing notices also live in the Inspector Info tab (PA-434).
struct MacToolbarDisclosuresPopover: View {
    let primaryItem: MacToolbarAttentionItem
    let allNotices: [NativeDisclosureItem]
    var isCompactSheet: Bool = false
    var onDismiss: (() -> Void)? = nil
    let onOpenInspectorInfo: () -> Void

    var body: some View {
        let notices = NativeDisclosureBuilder.sort(allNotices)
        Group {
            if isCompactSheet {
                VStack(alignment: .leading, spacing: 0) {
                    HStack(spacing: 8) {
                        Text(notices.count > 1 ? "Active Notices (\(notices.count))" : "Active Notice")
                            .font(.headline)
                        Spacer(minLength: 8)
                        Button("Open Info", action: onOpenInspectorInfo)
                            .chatPlatformLinkButtonStyle()
                            .font(.callout)
                            .chatPlatformTouchTarget()
                            .accessibilityIdentifier("macShell.disclosuresPopover.openInfo")
                        if let onDismiss {
                            Button("Done", action: onDismiss)
                                .font(.body.weight(.semibold))
                                .chatPlatformTouchTarget()
                        }
                    }
                    .padding(.horizontal, 16)
                    .padding(.top, 14)
                    .padding(.bottom, 10)

                    Divider()

                    ScrollView(.vertical) {
                        noticesListContent(notices: notices)
                            .padding(16)
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            } else {
                VStack(alignment: .leading, spacing: 10) {
                    HStack {
                        Text(notices.count > 1 ? "Active Notices (\(notices.count))" : "Active Notice")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.secondary)
                        Spacer()
                        Button {
                            onOpenInspectorInfo()
                        } label: {
                            Text("Open Info")
                                .chatPlatformTouchTarget()
                        }
                        .chatPlatformLinkButtonStyle()
                        .font(.caption)
                        .accessibilityIdentifier("macShell.disclosuresPopover.openInfo")
                    }

                    noticesListContent(notices: notices)
                }
                .padding(12)
                .frame(width: 340, alignment: .leading)
            }
        }
        .accessibilityIdentifier("macShell.disclosuresPopover")
    }

    @ViewBuilder
    private func noticesListContent(notices: [NativeDisclosureItem]) -> some View {
        if notices.isEmpty {
            noticeRow(
                icon: primaryItem.systemImage,
                label: primaryItem.label,
                detail: primaryItem.detail,
                tint: primaryItem.tone == .red ? ChatPlatformColors.systemRed : ChatPlatformColors.systemOrange
            )
        } else {
            VStack(alignment: .leading, spacing: 8) {
                ForEach(notices) { notice in
                    noticeRow(
                        icon: notice.icon.sfSymbolName,
                        label: notice.label,
                        detail: notice.detail,
                        tint: notice.variant == .info ? .secondary : ChatPlatformColors.systemOrange
                    )
                }
            }
        }
    }

    private func noticeRow(icon: String, label: String, detail: String, tint: Color) -> some View {
        HStack(alignment: .top, spacing: 8) {
            RoundedRectangle(cornerRadius: 1, style: .continuous)
                .fill(tint)
                .frame(width: 2.5)
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 5) {
                    Image(systemName: icon)
                        .font(.caption)
                        .foregroundStyle(tint)
                    Text(label)
                        .font(.callout.weight(.medium))
                        .foregroundStyle(tint == .secondary ? .primary : tint)
                }
                Text(detail)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

// MARK: - Single Status Line Above the Floating Chat Composer (PA-433 / PA-436)

/// One quiet line directly above the floating composer field, shown strictly while
/// an error, connection problem, resume, rate limit, usage warning (>= 80%), or
/// recovered unsent draft applies — always displaying the highest-priority notice first.
struct MacComposerStatusLineView: View {
    let status: MacComposerStatusLine
    let isSchedulingContinue: Bool
    let isDisabled: Bool
    let onScheduleContinue: () -> Void
    let onStop: (() -> Void)?
    let onOpenFullWeb: () -> Void
    let onDismissDictationError: () -> Void
    let onOpenInspectorInfo: (() -> Void)?
    let onClearRecoveredDraft: (() -> Void)?
    let onDismissRecoveredDraft: (() -> Void)?

    @Environment(\.chatIsCompactWidth) private var isCompactWidth

    init(
        status: MacComposerStatusLine,
        isSchedulingContinue: Bool,
        isDisabled: Bool,
        onScheduleContinue: @escaping () -> Void,
        onStop: (() -> Void)? = nil,
        onOpenFullWeb: @escaping () -> Void,
        onDismissDictationError: @escaping () -> Void,
        onOpenInspectorInfo: (() -> Void)? = nil,
        onClearRecoveredDraft: (() -> Void)? = nil,
        onDismissRecoveredDraft: (() -> Void)? = nil
    ) {
        self.status = status
        self.isSchedulingContinue = isSchedulingContinue
        self.isDisabled = isDisabled
        self.onScheduleContinue = onScheduleContinue
        self.onStop = onStop
        self.onOpenFullWeb = onOpenFullWeb
        self.onDismissDictationError = onDismissDictationError
        self.onOpenInspectorInfo = onOpenInspectorInfo
        self.onClearRecoveredDraft = onClearRecoveredDraft
        self.onDismissRecoveredDraft = onDismissRecoveredDraft
    }

    private var iconTint: Color {
        switch status.tone {
        case .orange: return ChatPlatformColors.systemOrange
        case .red: return ChatPlatformColors.systemRed
        case .secondary: return .secondary
        }
    }

    private var textColor: Color {
        switch status.tone {
        case .red: return ChatPlatformColors.systemRed
        case .orange: return .primary
        case .secondary: return .secondary
        }
    }

    var body: some View {
        HStack(spacing: 6) {
            if status.showProgress {
                ProgressView()
                    .controlSize(.mini)
            } else {
                Image(systemName: status.systemImage)
                    .font(.caption)
                    .foregroundStyle(iconTint)
            }

            Text(status.text)
                .font(.caption)
                .foregroundStyle(textColor)
                .lineLimit(isCompactWidth ? 2 : 1)
                .truncationMode(.tail)
                .help(status.text)

            Spacer(minLength: 6)

            if status.showsScheduleContinue {
                if status.isContinueScheduled {
                    Label("Scheduled", systemImage: "checkmark")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: true, vertical: false)
                } else {
                    Button {
                        onScheduleContinue()
                    } label: {
                        Text(isSchedulingContinue ? "Scheduling…" : (isCompactWidth ? "Auto-continue" : "Continue after reset"))
                            .chatPlatformTouchTarget()
                    }
                    .chatPlatformLinkButtonStyle()
                    .font(.caption)
                    .fixedSize(horizontal: true, vertical: false)
                    .layoutPriority(1)
                    .disabled(isDisabled || isSchedulingContinue)
                    .accessibilityIdentifier("macNativeChat.rateLimit.scheduleButton")
                }
            }

            if status.showsStopAction, let onStop {
                Button(role: .destructive, action: onStop) {
                    Text("Stop")
                        .chatPlatformTouchTarget()
                }
                .buttonStyle(.borderless)
                .font(.caption)
                .foregroundStyle(ChatPlatformColors.systemRed)
                .fixedSize(horizontal: true, vertical: false)
                .layoutPriority(1)
                .disabled(isDisabled)
                .accessibilityIdentifier("macNativeChat.statusLine.stopButton")
            }

            if status.showsOpenInspectorInfoAction, let onOpenInspectorInfo {
                Button(action: onOpenInspectorInfo) {
                    Text("Details")
                        .chatPlatformTouchTarget()
                }
                .chatPlatformLinkButtonStyle()
                .font(.caption)
                .fixedSize(horizontal: true, vertical: false)
                .layoutPriority(1)
                .disabled(isDisabled)
                .accessibilityIdentifier("macNativeChat.statusLine.infoButton")
            }

            if status.showsClearRecoveredDraftAction, let onClearRecoveredDraft {
                Button(action: onClearRecoveredDraft) {
                    Text("Clear")
                        .chatPlatformTouchTarget()
                }
                .buttonStyle(.borderless)
                .font(.caption)
                .foregroundStyle(ChatPlatformColors.systemRed)
                .fixedSize(horizontal: true, vertical: false)
                .layoutPriority(1)
                .disabled(isDisabled)
                .accessibilityIdentifier("macNativeChat.draftRecovered.clearButton")
            }

            if status.showsDismissRecoveredDraftAction, let onDismissRecoveredDraft {
                Button {
                    onDismissRecoveredDraft()
                } label: {
                    Image(systemName: "xmark")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .chatPlatformTouchTarget()
                }
                .buttonStyle(.plain)
                .fixedSize(horizontal: true, vertical: false)
                .layoutPriority(1)
                .disabled(isDisabled)
                .help("Dismiss notice")
                .accessibilityLabel("Dismiss recovered draft notice")
                .accessibilityIdentifier("macNativeChat.draftRecovered.dismissButton")
            }

            if status.showsDismissDictationError {
                Button(action: onDismissDictationError) {
                    Text("Dismiss")
                        .chatPlatformTouchTarget()
                }
                .buttonStyle(.borderless)
                .font(.caption)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: true, vertical: false)
                .layoutPriority(1)
                .accessibilityIdentifier("macNativeChat.statusLine.dismissButton")
            }

            if status.showsOpenFullWebAction {
                Button(action: onOpenFullWeb) {
                    Text(isCompactWidth ? "Full Web" : "Open Full Web")
                        .chatPlatformTouchTarget()
                }
                .chatPlatformLinkButtonStyle()
                .font(.caption)
                .fixedSize(horizontal: true, vertical: false)
                .layoutPriority(1)
                .disabled(isDisabled)
                .accessibilityIdentifier("macNativeChat.statusLine.fullWebButton")
            }
        }
        .padding(.horizontal, 6)
        .padding(.vertical, 2)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("macNativeChat.composerStatusLine.\(status.id)")
    }
}

// MARK: - Composer Always-Visible Approval Mode Indicator & Explanation Popover (PA-436)

/// Always-visible approval mode control inside the floating chat composer (PA-436).
/// Replaces the temporary toolbar Auto-approve / Edits auto-approved label on chat views.
///
/// - Normal: `"Ask first"` in calm secondary text with a shield icon.
/// - Active auto-approve / edits auto-approved: orange label with warning shield icon.
/// - Clicking opens an explanation popover (and explicit mode picker strictly where
///   live backend mode switching is already supported). Never introduces a new bypass toggle.
struct MacComposerApprovalModeButton: View {
    let presentation: MacComposerApprovalModePresentation
    let availableModes: [NativeAgentModeInfo]
    let isDisabled: Bool
    var externalOpenTrigger: UInt64 = 0
    let onPickAgentMode: ((String) -> Void)?
    let onOpenInspectorInfo: (() -> Void)?

    @Environment(\.colorSchemeContrast) private var colorSchemeContrast
    @Environment(\.chatIsCompactWidth) private var isCompactWidth
    @State private var showingPopover = false
    @State private var isHovered = false

    private var isIncreaseContrast: Bool {
        colorSchemeContrast == .increased
    }

    private var foregroundColor: Color {
        if presentation.isWarning {
            return ChatPlatformColors.systemOrange
        }
        return isHovered ? .primary : .secondary
    }

    private var hoverFill: Color {
        if presentation.isWarning {
            if isHovered {
                return ChatPlatformColors.systemOrange.opacity(isIncreaseContrast ? 0.22 : 0.14)
            }
            return isIncreaseContrast ? ChatPlatformColors.systemOrange.opacity(0.12) : .clear
        }
        return isHovered ? Color.primary.opacity(0.07) : .clear
    }

    var body: some View {
        Button {
            guard !isDisabled else { return }
            showingPopover.toggle()
        } label: {
            HStack(spacing: 4) {
                Image(systemName: presentation.systemImage)
                    .font(.caption.weight(presentation.isWarning ? .semibold : .regular))
                Text(presentation.label)
                    .font((isCompactWidth ? Font.subheadline : Font.callout).weight(presentation.isWarning ? .medium : .regular))
                    .lineLimit(1)
                    .fixedSize(horizontal: presentation.isWarning, vertical: false)
            }
            .foregroundStyle(foregroundColor)
            .padding(.horizontal, ChatPlatformCapabilities.isTouchPlatform ? (isCompactWidth ? 8 : 10) : 6)
            .padding(.vertical, ChatPlatformCapabilities.isTouchPlatform ? 8 : 3)
            .frame(minHeight: ChatPlatformCapabilities.isTouchPlatform ? 44 : nil)
            .background(
                hoverFill,
                in: RoundedRectangle(cornerRadius: 6, style: .continuous)
            )
            .overlay {
                if presentation.isWarning && isIncreaseContrast {
                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                        .stroke(ChatPlatformColors.systemOrange.opacity(0.70), lineWidth: 1)
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(isDisabled)
        .onHover { hovering in
            isHovered = hovering
        }
        .chatPlatformPopoverOrCompactSheet(
            isPresented: $showingPopover,
            isCompactWidth: isCompactWidth,
            arrowEdge: .top
        ) {
            MacComposerApprovalModePopover(
                presentation: presentation,
                availableModes: availableModes,
                isCompactSheet: isCompactWidth,
                onDismiss: {
                    showingPopover = false
                },
                onPickAgentMode: { modeID in
                    showingPopover = false
                    onPickAgentMode?(modeID)
                },
                onOpenInspectorInfo: onOpenInspectorInfo.map { openInfo in
                    {
                        showingPopover = false
                        openInfo()
                    }
                }
            )
        }
        .onChange(of: isDisabled) { _, disabled in
            if disabled { showingPopover = false }
        }
        .onChange(of: externalOpenTrigger) { _, newValue in
            if newValue > 0 && !isDisabled {
                showingPopover = true
            }
        }
        .help(presentation.explanation)
        .accessibilityLabel(presentation.accessibilityLabel)
        .accessibilityValue(presentation.accessibilityValue)
        .accessibilityHint(presentation.accessibilityHint)
        .accessibilityIdentifier("macNativeChat.approvalModeButton")
    }
}

struct MacComposerApprovalModePopover: View {
    let presentation: MacComposerApprovalModePresentation
    let availableModes: [NativeAgentModeInfo]
    var isCompactSheet: Bool = false
    var onDismiss: (() -> Void)? = nil
    let onPickAgentMode: ((String) -> Void)?
    let onOpenInspectorInfo: (() -> Void)?

    private var accentTint: Color {
        presentation.isWarning ? ChatPlatformColors.systemOrange : .primary
    }

    var body: some View {
        Group {
            if isCompactSheet {
                VStack(alignment: .leading, spacing: 0) {
                    HStack(alignment: .center, spacing: 8) {
                        Image(systemName: presentation.systemImage)
                            .font(.headline.weight(.semibold))
                            .foregroundStyle(presentation.isWarning ? ChatPlatformColors.systemOrange : Color.secondary)
                        Text(presentation.headline)
                            .font(.headline)
                            .foregroundStyle(accentTint)
                        Spacer(minLength: 8)
                        if let onDismiss {
                            Button("Done", action: onDismiss)
                                .font(.body.weight(.semibold))
                                .chatPlatformTouchTarget()
                                .accessibilityIdentifier("macNativeChat.approvalPopover.doneButton")
                        }
                    }
                    .padding(.horizontal, 16)
                    .padding(.top, 14)
                    .padding(.bottom, 10)

                    Divider()

                    ScrollView(.vertical) {
                        VStack(alignment: .leading, spacing: 12) {
                            approvalDetailsBody
                            if let onOpenInspectorInfo {
                                Divider()
                                Button(action: onOpenInspectorInfo) {
                                    Label("Open Session Info", systemImage: "info.circle")
                                        .font(.callout.weight(.medium))
                                        .frame(maxWidth: .infinity, alignment: .leading)
                                        .chatPlatformTouchTarget()
                                }
                                .chatPlatformLinkButtonStyle()
                                .accessibilityIdentifier("macNativeChat.approvalPopover.openInfo")
                            }
                        }
                        .padding(16)
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            } else {
                VStack(alignment: .leading, spacing: 10) {
                    HStack(alignment: .center, spacing: 6) {
                        Image(systemName: presentation.systemImage)
                            .font(.callout.weight(.semibold))
                            .foregroundStyle(presentation.isWarning ? ChatPlatformColors.systemOrange : Color.secondary)
                        Text(presentation.headline)
                            .font(.callout.weight(.semibold))
                            .foregroundStyle(accentTint)
                        Spacer(minLength: 8)
                        if let onOpenInspectorInfo {
                            Button(action: onOpenInspectorInfo) {
                                Text("Open Info")
                                    .chatPlatformTouchTarget()
                            }
                            .chatPlatformLinkButtonStyle()
                            .font(.caption)
                            .accessibilityIdentifier("macNativeChat.approvalPopover.openInfo")
                        }
                    }

                    approvalDetailsBody
                }
                .padding(12)
                .frame(width: 320, alignment: .leading)
            }
        }
        .accessibilityIdentifier("macNativeChat.approvalModePopover")
    }

    @ViewBuilder
    private var approvalDetailsBody: some View {
        Text(presentation.explanation)
            .font(isCompactSheet ? .callout : .caption)
            .foregroundStyle(.secondary)
            .fixedSize(horizontal: false, vertical: true)
            .textSelection(.enabled)

        if !presentation.additionalDetails.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
                ForEach(Array(presentation.additionalDetails.enumerated()), id: \.offset) { _, detail in
                    Text(detail)
                        .font(isCompactSheet ? .callout : .caption)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled)
                }
            }
        }

        if presentation.supportsModeSelection,
           !availableModes.isEmpty,
           let onPickAgentMode {
            Divider()

            VStack(alignment: .leading, spacing: 4) {
                Text("Agent Mode")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)

                ForEach(availableModes) { mode in
                    let isCurrent = mode.id == presentation.currentModeID
                    Button {
                        onPickAgentMode(mode.id)
                    } label: {
                        VStack(alignment: .leading, spacing: 2) {
                            HStack(spacing: 6) {
                                Text(mode.name)
                                    .font(.callout.weight(isCurrent ? .semibold : .regular))
                                    .foregroundStyle(.primary)
                                if mode.isAutoApproving {
                                    Text("Auto-approves")
                                        .font(.caption2.weight(.medium))
                                        .foregroundStyle(ChatPlatformColors.systemOrange)
                                }
                                Spacer(minLength: 8)
                                if isCurrent {
                                    Image(systemName: "checkmark")
                                        .font(.caption.weight(.semibold))
                                        .foregroundStyle(Color.accentColor)
                                }
                            }
                            if !mode.description.isEmpty {
                                Text(mode.description)
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                    .fixedSize(horizontal: false, vertical: true)
                                    .multilineTextAlignment(.leading)
                            }
                        }
                        .padding(.horizontal, 8)
                        .padding(.vertical, 5)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .chatPlatformTouchTarget()
                        .background(
                            isCurrent ? Color.primary.opacity(0.06) : Color.clear,
                            in: RoundedRectangle(cornerRadius: 6, style: .continuous)
                        )
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("macNativeChat.approvalPopover.mode.\(mode.id)")
                }
            }
        }
    }
}

// MARK: - Agent Mode Picker Popover (Used by MacWorkspaceInspectorInfoView, PA-434)

struct MacAgentModePopover: View {
    let modes: [NativeAgentModeInfo]
    let currentModeID: String?
    let skipPermissionsEnabled: Bool
    let onPick: (String) -> Void

    @Environment(\.chatIsCompactWidth) private var isCompactWidth

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("Agent Mode")
                .font(.caption.weight(.semibold))
                .foregroundStyle(.secondary)
                .padding(.horizontal, 6)

            if skipPermissionsEnabled {
                HStack(alignment: .top, spacing: 6) {
                    Image(systemName: "exclamationmark.shield.fill")
                        .font(.caption)
                        .foregroundStyle(ChatPlatformColors.systemOrange)
                        .padding(.top, 1)
                    Text(NativeDisclosureBuilder.skipPermissionsModeNote)
                        .font(.caption)
                        .foregroundStyle(.primary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .padding(8)
                .background(
                    ChatPlatformColors.systemOrange.opacity(0.10),
                    in: RoundedRectangle(cornerRadius: 7, style: .continuous)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 7, style: .continuous)
                        .stroke(ChatPlatformColors.systemOrange.opacity(0.30), lineWidth: 1)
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
                                    .font(.callout.weight(isCurrent ? .semibold : .medium))
                                    .foregroundStyle(.primary)
                                if mode.isAutoApproving {
                                    Text("Auto-approves")
                                        .font(.caption2.weight(.semibold))
                                        .foregroundStyle(ChatPlatformColors.systemOrange)
                                        .padding(.horizontal, 5)
                                        .padding(.vertical, 1)
                                        .background(ChatPlatformColors.systemOrange.opacity(0.14), in: Capsule())
                                }
                                Spacer(minLength: 8)
                                if isCurrent {
                                    Image(systemName: "checkmark")
                                        .font(.caption.weight(.bold))
                                        .foregroundStyle(Color.accentColor)
                                }
                            }
                            if !mode.description.isEmpty {
                                Text(mode.description)
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                    .fixedSize(horizontal: false, vertical: true)
                                    .multilineTextAlignment(.leading)
                            }
                        }
                        .padding(.horizontal, 8)
                        .padding(.vertical, 6)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .chatPlatformTouchTarget()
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
        .frame(width: isCompactWidth ? nil : 310, alignment: .leading)
        .frame(maxWidth: isCompactWidth ? .infinity : 310, alignment: .leading)
    }
}

// MARK: - Host Directory Picker Sheet for Pocket Agent Document Workspaces (Used by Inspector Info Tab)

struct MacDocWorkspaceFolderPickerSheet: View {
    let isLocked: Bool
    let onBrowse: (String?) async throws -> NativeBrowseDirectoryResponse
    let onPick: (String, Bool) -> Void
    let onCancel: () -> Void

    @Environment(\.chatIsCompactWidth) private var isCompactWidth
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
                        .foregroundStyle(ChatPlatformColors.systemRed)
                    Text(errorMessage)
                        .font(.caption)
                        .foregroundStyle(ChatPlatformColors.systemRed)
                }
                .padding(8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(ChatPlatformColors.systemRed.opacity(0.08), in: RoundedRectangle(cornerRadius: 7))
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
                        .font(.callout.monospaced())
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
                                .font(.body)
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
        .frame(
            width: isCompactWidth ? nil : 500,
            height: isCompactWidth ? nil : 420
        )
        .frame(
            maxWidth: isCompactWidth ? .infinity : nil,
            maxHeight: isCompactWidth ? .infinity : nil
        )
        .chatPlatformAdaptiveSheetDetents()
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
