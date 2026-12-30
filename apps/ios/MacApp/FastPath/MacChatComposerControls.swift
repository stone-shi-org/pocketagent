#if os(macOS)
import AppKit
import Foundation
import PocketAgentCore
import SwiftUI

// MARK: - Composer Model & Effort Picker (One Quiet Control, PA-439 Part 2)

/// Single quiet composer control placed directly next to the approval mode button
/// showing the active model and (when supported) effort/thinking setting.
///
/// Design invariants:
/// - No new composer row; sits on the existing bottom control bar next to approval mode.
/// - Effort values are read strictly from `currentModelInfo.supportedEffortLevels` (free-form
///   strings that differ per agent; never hard-coded).
/// - Effort and Thinking controls are hidden when the selected model does not support effort.
/// - Coding sessions state explicitly that changes apply to the next prompt.
struct MacComposerModelButton: View {
    let models: [NativeChatModelInfo]
    let currentModel: NativeChatModelInfo?
    let currentModelID: String?
    let supportsEffort: Bool
    let currentEffort: String?
    let thinkingEnabled: Bool
    let isPlannerChat: Bool
    let isCodingSessionOrConversation: Bool
    let isDisabled: Bool
    var externalOpenTrigger: UInt64 = 0
    let onSelectModel: (String) -> Void
    let onSelectEffort: (String?) -> Void
    let onToggleThinking: () -> Void

    @Environment(\.colorSchemeContrast) private var colorSchemeContrast
    @State private var showingPopover = false
    @State private var isHovered = false

    private var isIncreaseContrast: Bool {
        colorSchemeContrast == .increased
    }

    private var resolvedModelLabel: String? {
        NativeChatHeaderFormatter.modelDisplayName(models: models, modelID: currentModelID)
    }

    private var buttonLabel: String {
        NativeChatHeaderFormatter.compactModelAndEffortLabel(
            modelLabel: resolvedModelLabel,
            supportsEffort: supportsEffort,
            effort: currentEffort,
            thinkingEnabled: thinkingEnabled
        )
    }

    private var hasAnyChoices: Bool {
        !models.isEmpty || supportsEffort
    }

    var body: some View {
        Button {
            guard !isDisabled, hasAnyChoices else { return }
            showingPopover.toggle()
        } label: {
            HStack(spacing: 4) {
                Text(buttonLabel)
                    .font(.callout)
                    .lineLimit(1)
                    .truncationMode(.tail)
                if hasAnyChoices {
                    Image(systemName: "chevron.up.chevron.down")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
            }
            .foregroundStyle(isHovered ? .primary : .secondary)
            .padding(.horizontal, 6)
            .padding(.vertical, 3)
            .background(
                isHovered ? Color.primary.opacity(0.07) : Color.clear,
                in: RoundedRectangle(cornerRadius: 6, style: .continuous)
            )
            .overlay {
                if isIncreaseContrast && isHovered {
                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                        .stroke(Color(nsColor: .separatorColor).opacity(0.75), lineWidth: 1)
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(isDisabled || !hasAnyChoices)
        .onHover { hovering in
            isHovered = hovering
        }
        .popover(isPresented: $showingPopover, arrowEdge: .top) {
            MacComposerModelPopover(
                models: models,
                currentModel: currentModel,
                currentModelID: currentModelID,
                supportsEffort: supportsEffort,
                currentEffort: currentEffort,
                thinkingEnabled: thinkingEnabled,
                isPlannerChat: isPlannerChat,
                isCodingSessionOrConversation: isCodingSessionOrConversation,
                onSelectModel: { modelValue in
                    onSelectModel(modelValue)
                    if !supportsEffort {
                        showingPopover = false
                    }
                },
                onSelectEffort: { effort in
                    onSelectEffort(effort)
                },
                onToggleThinking: {
                    onToggleThinking()
                }
            )
        }
        .onChange(of: isDisabled) { _, disabled in
            if disabled { showingPopover = false }
        }
        .onChange(of: externalOpenTrigger) { _, newValue in
            if newValue > 0 && !isDisabled && hasAnyChoices {
                showingPopover = true
            }
        }
        .help(
            isCodingSessionOrConversation
                ? "Switch model or effort (applies to the next prompt)"
                : "Switch Pocket Agent model or thinking effort"
        )
        .accessibilityLabel("Model and effort")
        .accessibilityValue(buttonLabel)
        .accessibilityIdentifier("macNativeChat.modelPickerButton")
    }
}

private struct MacComposerModelPopover: View {
    let models: [NativeChatModelInfo]
    let currentModel: NativeChatModelInfo?
    let currentModelID: String?
    let supportsEffort: Bool
    let currentEffort: String?
    let thinkingEnabled: Bool
    let isPlannerChat: Bool
    let isCodingSessionOrConversation: Bool
    let onSelectModel: (String) -> Void
    let onSelectEffort: (String?) -> Void
    let onToggleThinking: () -> Void

    private struct ModelSection: Identifiable {
        let id: String
        let title: String?
        let items: [NativeChatModelInfo]
    }

    private var groupedSections: [ModelSection] {
        var order: [String] = []
        var byKey: [String: (title: String?, items: [NativeChatModelInfo])] = [:]
        for model in models {
            let groupTitle = model.group?.trimmingCharacters(in: .whitespacesAndNewlines)
            let key = (groupTitle?.isEmpty == false) ? groupTitle! : ""
            if byKey[key] == nil {
                order.append(key)
                byKey[key] = (title: key.isEmpty ? nil : key, items: [])
            }
            byKey[key]?.items.append(model)
        }
        return order.compactMap { key in
            guard let bucket = byKey[key] else { return nil }
            return ModelSection(id: key.isEmpty ? "__ungrouped" : key, title: bucket.title, items: bucket.items)
        }
    }

    private var effortLevels: [String] {
        currentModel?.supportedEffortLevels ?? []
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                Text("Model")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
                if isCodingSessionOrConversation {
                    Text("Changes apply to the next prompt.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }

            if !models.isEmpty {
                ScrollView(.vertical) {
                    VStack(alignment: .leading, spacing: 8) {
                        ForEach(groupedSections) { section in
                            VStack(alignment: .leading, spacing: 2) {
                                if let title = section.title {
                                    Text(title)
                                        .font(.caption2.weight(.semibold))
                                        .foregroundStyle(.secondary)
                                        .padding(.horizontal, 8)
                                        .padding(.top, 2)
                                }
                                ForEach(section.items) { model in
                                    modelRow(model)
                                }
                            }
                        }
                    }
                }
                .frame(maxHeight: 240)
            }

            if supportsEffort {
                Divider()

                VStack(alignment: .leading, spacing: 8) {
                    if isPlannerChat || effortLevels.contains(where: { $0.lowercased() == "off" }) {
                        Toggle(
                            "Thinking",
                            isOn: Binding(
                                get: { thinkingEnabled },
                                set: { _ in onToggleThinking() }
                            )
                        )
                        .toggleStyle(.switch)
                        .controlSize(.small)
                        .font(.callout)
                        .accessibilityIdentifier("macNativeChat.modelPopover.thinkingToggle")
                    }

                    if !effortLevels.isEmpty {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Effort")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(.secondary)
                                .padding(.horizontal, 8)

                            effortRow(
                                label: "Default",
                                levelValue: nil,
                                isSelected: currentEffort == nil && thinkingEnabled
                            )

                            ForEach(effortLevels.filter { $0.lowercased() != "off" }, id: \.self) { level in
                                effortRow(
                                    label: NativeChatHeaderFormatter.effortLabel(level),
                                    levelValue: level,
                                    isSelected: thinkingEnabled && currentEffort == level
                                )
                            }
                        }
                    }
                }
            }
        }
        .padding(12)
        .frame(width: 320, alignment: .leading)
        .accessibilityIdentifier("macNativeChat.modelPopover")
    }

    private func modelRow(_ model: NativeChatModelInfo) -> some View {
        let isSelected = (currentModel?.value == model.value)
            || (currentModelID != nil && (model.value == currentModelID || model.resolvedModel == currentModelID))
        return Button {
            onSelectModel(model.value)
        } label: {
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(model.displayName)
                        .font(.callout.weight(isSelected ? .semibold : .regular))
                        .foregroundStyle(.primary)
                        .lineLimit(1)
                    if model.imageOnly {
                        Text("Image")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                    Spacer(minLength: 6)
                    if isSelected {
                        Image(systemName: "checkmark")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(Color.accentColor)
                    }
                }
                if !model.description.isEmpty {
                    Text(model.description)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)
                }
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 5)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                isSelected ? Color.primary.opacity(0.06) : Color.clear,
                in: RoundedRectangle(cornerRadius: 6, style: .continuous)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("macNativeChat.modelOption.\(model.value)")
    }

    private func effortRow(label: String, levelValue: String?, isSelected: Bool) -> some View {
        Button {
            onSelectEffort(levelValue)
        } label: {
            HStack(spacing: 6) {
                Text(label)
                    .font(.callout.weight(isSelected ? .semibold : .regular))
                    .foregroundStyle(.primary)
                Spacer(minLength: 6)
                if isSelected {
                    Image(systemName: "checkmark")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(Color.accentColor)
                }
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                isSelected ? Color.primary.opacity(0.06) : Color.clear,
                in: RoundedRectangle(cornerRadius: 6, style: .continuous)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("macNativeChat.effortOption.\(levelValue ?? "default")")
    }
}

// MARK: - Slash Command Picker Popover (PA-439 Part 4)

/// Floating command list rendered directly above the composer when typing `/` at the start.
/// Shows name, argument hint, description, source, Full-Web-only cue, and dimmed terminal-only
/// commands with their reason. Supports arrow keys, Return, Tab, Escape, and mouse selection.
struct MacSlashCommandPickerView: View {
    let commands: [NativeSlashCommandInfo]
    let selectedIndex: Int
    let staleNotice: String?
    let agentID: String?
    let isPlannerChat: Bool
    let onSelectIndex: (Int) -> Void
    let onPickCommand: (NativeSlashCommandInfo) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

    private var isIncreaseContrast: Bool {
        colorSchemeContrast == .increased
    }

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 12, style: .continuous)
        VStack(alignment: .leading, spacing: 0) {
            if let staleNotice, !staleNotice.isEmpty {
                HStack(spacing: 6) {
                    Image(systemName: "clock.arrow.circlepath")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                    Text(staleNotice)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                Divider()
            }

            ScrollViewReader { proxy in
                ScrollView(.vertical) {
                    LazyVStack(alignment: .leading, spacing: 2) {
                        ForEach(Array(commands.enumerated()), id: \.element.id) { index, cmd in
                            slashCommandRow(cmd, index: index, isSelected: index == selectedIndex)
                                .id(cmd.id)
                        }
                    }
                    .padding(6)
                }
                .frame(maxHeight: 240)
                .onChange(of: selectedIndex) { _, newIdx in
                    guard newIdx >= 0, newIdx < commands.count else { return }
                    proxy.scrollTo(commands[newIdx].id)
                }
            }
        }
        .background {
            if reduceTransparency {
                shape.fill(Color(nsColor: .controlBackgroundColor))
            } else {
                shape.fill(.regularMaterial)
            }
        }
        .overlay(
            shape.stroke(
                Color(nsColor: .separatorColor).opacity(isIncreaseContrast ? 0.90 : 0.60),
                lineWidth: isIncreaseContrast ? 1.25 : 0.75
            )
        )
        .shadow(
            color: .black.opacity(colorScheme == .dark ? 0.30 : 0.10),
            radius: 10,
            x: 0,
            y: 4
        )
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("macNativeChat.slashCommandPicker")
    }

    private func slashCommandRow(
        _ cmd: NativeSlashCommandInfo,
        index: Int,
        isSelected: Bool
    ) -> some View {
        let isTerminalOnly = cmd.isTerminalOnly
        let isFullWebOnly = !isTerminalOnly && NativeSlashCommandEngine.isFullWebOnlyCommand(
            cmd,
            agentID: agentID,
            isPlannerChat: isPlannerChat
        )

        return Button {
            guard !isTerminalOnly else { return }
            onPickCommand(cmd)
        } label: {
            VStack(alignment: .leading, spacing: 2) {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text("/\(cmd.name)")
                        .font(.callout.monospaced().weight(.medium))
                        .foregroundStyle(isTerminalOnly ? .secondary : .primary)
                        .lineLimit(1)

                    if !cmd.argumentHint.isEmpty {
                        Text(cmd.argumentHint)
                            .font(.caption.monospaced())
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }

                    Spacer(minLength: 6)

                    if isFullWebOnly {
                        Text("Full Web only")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }

                    if let source = cmd.source {
                        Text(source.displayLabel)
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                }

                if isTerminalOnly {
                    Text(cmd.unavailableReasonText)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .truncationMode(.tail)
                } else if !cmd.description.isEmpty {
                    Text(cmd.description)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)
                }
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 6)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                (!isTerminalOnly && isSelected)
                    ? Color.accentColor.opacity(colorScheme == .dark ? 0.22 : 0.14)
                    : Color.clear,
                in: RoundedRectangle(cornerRadius: 7, style: .continuous)
            )
            .opacity(isTerminalOnly ? 0.55 : 1.0)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(isTerminalOnly)
        .onHover { hovering in
            if hovering && !isTerminalOnly {
                onSelectIndex(index)
            }
        }
        .accessibilityLabel(
            isTerminalOnly
                ? "/\(cmd.name), unavailable: \(cmd.unavailableReasonText)"
                : "/\(cmd.name)\(cmd.description.isEmpty ? "" : ", \(cmd.description)")"
        )
        .accessibilityIdentifier("macNativeChat.slashOption.\(cmd.name)")
    }
}

// MARK: - Composer Keyboard Event Monitor (Slash Picker & Prompt History, Swift 6 Safe)

/// Zero-layout `NSViewRepresentable` that intercepts key-down events strictly while its
/// hosting window is key, no sheet is attached, App Lock is inactive, and no CJK IME
/// composition (`hasMarkedText()`) is in progress.
///
/// Swift 6 concurrency safety: `NSEvent` is non-`Sendable`, so only a `Bool` (`consumed`)
/// ever crosses out of `MainActor.assumeIsolated`.
struct MacComposerKeyEventMonitor: NSViewRepresentable {
    let isLocked: Bool
    let isComposerFocused: Bool
    let isSlashPickerOpen: Bool
    let isMentionPickerOpen: Bool
    let onSlashKey: @MainActor (SlashKeyAction) -> Bool
    let onMentionKey: @MainActor (SlashKeyAction) -> Bool
    let onHistoryKey: @MainActor (HistoryKeyAction) -> Bool

    enum SlashKeyAction {
        case moveUp
        case moveDown
        case confirm
        case dismiss
    }

    enum HistoryKeyAction {
        case previous
        case next
    }

    func makeCoordinator() -> Coordinator {
        Coordinator(parent: self)
    }

    func makeNSView(context: Context) -> ObserverNSView {
        let view = ObserverNSView()
        let coordinator = context.coordinator
        view.onWindowChanged = { [weak coordinator] window in
            coordinator?.attach(to: window)
        }
        return view
    }

    func updateNSView(_ nsView: ObserverNSView, context: Context) {
        context.coordinator.parent = self
        if let window = nsView.window {
            context.coordinator.attach(to: window)
        }
    }

    static func dismantleNSView(_ nsView: ObserverNSView, coordinator: Coordinator) {
        nsView.onWindowChanged = nil
        coordinator.detach()
    }

    @MainActor
    final class ObserverNSView: NSView {
        var onWindowChanged: (@MainActor (NSWindow?) -> Void)?

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            onWindowChanged?(window)
        }
    }

    @MainActor
    final class Coordinator {
        var parent: MacComposerKeyEventMonitor
        private weak var attachedWindow: NSWindow?
        nonisolated(unsafe) private var keyMonitor: Any?

        init(parent: MacComposerKeyEventMonitor) {
            self.parent = parent
        }

        deinit {
            if let monitor = keyMonitor {
                NSEvent.removeMonitor(monitor)
            }
        }

        func attach(to window: NSWindow?) {
            guard attachedWindow !== window else { return }
            detach()
            guard let window else { return }
            attachedWindow = window
            keyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
                let consumed = MainActor.assumeIsolated { () -> Bool in
                    self?.handleKeyDown(
                        keyCode: event.keyCode,
                        modifiers: event.modifierFlags
                    ) ?? false
                }
                return consumed ? nil : event
            }
        }

        func detach() {
            if let monitor = keyMonitor {
                NSEvent.removeMonitor(monitor)
                keyMonitor = nil
            }
            attachedWindow = nil
        }

        private func handleKeyDown(keyCode: UInt16, modifiers: NSEvent.ModifierFlags) -> Bool {
            guard parent.isComposerFocused,
                  !parent.isLocked,
                  let win = attachedWindow,
                  win.isKeyWindow,
                  win.attachedSheet == nil else {
                return false
            }

            // Act strictly while the composer's own text input holds focus and is not
            // composing CJK / dead-key IME marked text (never hijack sidebar search or
            // approval question text fields).
            guard let textView = win.firstResponder as? NSTextView else {
                return false
            }
            if textView.hasMarkedText() {
                return false
            }

            let relevantMods = modifiers.intersection([.command, .control, .option, .shift])
            if !relevantMods.isEmpty {
                return false
            }

            if parent.isSlashPickerOpen {
                switch keyCode {
                case 126: // Up arrow
                    return parent.onSlashKey(.moveUp)
                case 125: // Down arrow
                    return parent.onSlashKey(.moveDown)
                case 36, 76, 48: // Return, Keypad Enter, Tab
                    return parent.onSlashKey(.confirm)
                case 53: // Escape
                    return parent.onSlashKey(.dismiss)
                default:
                    return false
                }
            }

            if parent.isMentionPickerOpen {
                switch keyCode {
                case 126: // Up arrow
                    return parent.onMentionKey(.moveUp)
                case 125: // Down arrow
                    return parent.onMentionKey(.moveDown)
                case 36, 76, 48: // Return, Keypad Enter, Tab
                    return parent.onMentionKey(.confirm)
                case 53: // Escape
                    return parent.onMentionKey(.dismiss)
                default:
                    return false
                }
            }

            // Prompt history (Up/Down) strictly when text is single-line or empty and cursor is at boundary.
            if keyCode == 126 || keyCode == 125 {
                let currentText = textView.string
                if currentText.contains("\n") {
                    return false
                }
                return parent.onHistoryKey(keyCode == 126 ? .previous : .next)
            }
            return false
        }
    }
}

// MARK: - Native Multiple-Choice Question Form (`AskUserQuestion`, Part 6)

/// Native macOS form for an agent's `AskUserQuestion` permission prompt.
/// Zero timers, never auto-answers; requires an explicit human click on Submit or Decline.
struct MacQuestionApprovalFormView: View {
    let approval: NativeChatApprovalRequest
    let isBusy: Bool
    let isLocked: Bool
    let onSubmit: (NativeChatQuestionAnswer) -> Void
    let onDecline: (String?) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast
    @State private var selectedByIndex: [Int: [String]] = [:]
    @State private var customTextByIndex: [Int: String] = [:]
    @State private var declineNote: String = ""

    private var isIncreaseContrast: Bool {
        colorSchemeContrast == .increased
    }

    private var validatedAnswer: NativeChatQuestionAnswer? {
        NativeChatQuestionAnswer.buildValidated(
            questions: approval.questions,
            selectedByIndex: selectedByIndex,
            customTextByIndex: customTextByIndex
        )
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(Array(approval.questions.enumerated()), id: \.offset) { qIdx, item in
                questionBlock(index: qIdx, item: item)
            }

            TextField("Optional note if declining…", text: $declineNote)
                .textFieldStyle(.roundedBorder)
                .font(.callout)
                .disabled(isBusy || isLocked)
                .accessibilityIdentifier("macNativeChat.question.declineNote.\(approval.id)")

            HStack(spacing: 8) {
                Button(approval.questions.count > 1 ? "Submit Answers" : "Submit Answer") {
                    guard let answer = validatedAnswer, !isBusy, !isLocked else { return }
                    onSubmit(answer)
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.regular)
                .disabled(validatedAnswer == nil || isBusy || isLocked)
                .accessibilityIdentifier("macNativeChat.question.submit.\(approval.id)")

                Button("Decline") {
                    guard !isBusy, !isLocked else { return }
                    let trimmed = declineNote.trimmingCharacters(in: .whitespacesAndNewlines)
                    onDecline(trimmed.isEmpty ? nil : trimmed)
                }
                .buttonStyle(.bordered)
                .controlSize(.regular)
                .disabled(isBusy || isLocked)
                .accessibilityIdentifier("macNativeChat.question.decline.\(approval.id)")

                Spacer(minLength: 0)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("macNativeChat.questionForm.\(approval.id)")
    }

    private func questionBlock(index qIdx: Int, item: NativeChatQuestionItem) -> some View {
        let selected = selectedByIndex[qIdx] ?? []
        let customBinding = Binding<String>(
            get: { customTextByIndex[qIdx] ?? "" },
            set: { newValue in
                customTextByIndex[qIdx] = newValue
                if !newValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !item.multiSelect {
                    selectedByIndex[qIdx] = []
                }
            }
        )

        return VStack(alignment: .leading, spacing: 6) {
            if !item.header.isEmpty {
                Text(item.header)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
            }
            Text(item.question)
                .font(.callout.weight(.medium))
                .foregroundStyle(.primary)
                .fixedSize(horizontal: false, vertical: true)

            VStack(alignment: .leading, spacing: 4) {
                ForEach(item.options) { opt in
                    let isPicked = selected.contains(opt.label)
                    Button {
                        toggleOption(questionIndex: qIdx, label: opt.label, multiSelect: item.multiSelect)
                    } label: {
                        HStack(alignment: .top, spacing: 8) {
                            Image(systemName: optionSymbol(isPicked: isPicked, multiSelect: item.multiSelect))
                                .font(.callout)
                                .foregroundStyle(isPicked ? Color.accentColor : Color.secondary)
                                .padding(.top, 1)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(opt.label)
                                    .font(.callout.weight(isPicked ? .semibold : .regular))
                                    .foregroundStyle(.primary)
                                if !opt.description.isEmpty {
                                    Text(opt.description)
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                        .fixedSize(horizontal: false, vertical: true)
                                        .multilineTextAlignment(.leading)
                                }
                            }
                            Spacer(minLength: 0)
                        }
                        .padding(.horizontal, 8)
                        .padding(.vertical, 6)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(
                            isPicked
                                ? Color.accentColor.opacity(colorScheme == .dark ? 0.18 : 0.10)
                                : Color.primary.opacity(colorScheme == .dark ? 0.04 : 0.025),
                            in: RoundedRectangle(cornerRadius: 8, style: .continuous)
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .stroke(
                                    isPicked
                                        ? Color.accentColor.opacity(0.65)
                                        : Color(nsColor: .separatorColor).opacity(isIncreaseContrast ? 0.80 : 0.45),
                                    lineWidth: isPicked || isIncreaseContrast ? 1.0 : 0.75
                                )
                        )
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(isBusy || isLocked)
                }
            }

            TextField("Other (type a custom answer)…", text: customBinding)
                .textFieldStyle(.roundedBorder)
                .font(.callout)
                .disabled(isBusy || isLocked)
        }
    }

    private func toggleOption(questionIndex: Int, label: String, multiSelect: Bool) {
        var current = selectedByIndex[questionIndex] ?? []
        if multiSelect {
            if let idx = current.firstIndex(of: label) {
                current.remove(at: idx)
            } else {
                current.append(label)
            }
            selectedByIndex[questionIndex] = current
        } else {
            selectedByIndex[questionIndex] = [label]
            customTextByIndex[questionIndex] = ""
        }
    }

    private func optionSymbol(isPicked: Bool, multiSelect: Bool) -> String {
        if multiSelect {
            return isPicked ? "checkmark.square.fill" : "square"
        }
        return isPicked ? "largecircle.fill.circle" : "circle"
    }
}

// MARK: - Compaction Summary, Command Output & Follow-Up Suggestions (Part 6)

/// Collapsible compaction divider showing the token reduction and revealing the preserved
/// compaction summary text on click (PA-439 Part 6).
struct MacCompactionSummaryRow: View {
    let detail: NativeChatCompactionDetail
    let isLocked: Bool
    let onCopy: (String, String) -> Void

    @State private var isExpanded = false

    private var hasSummary: Bool {
        !detail.summary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                Rectangle()
                    .fill(Color(nsColor: .separatorColor).opacity(0.6))
                    .frame(height: 0.75)
                    .frame(maxWidth: 28)

                if hasSummary {
                    Button {
                        isExpanded.toggle()
                    } label: {
                        HStack(spacing: 5) {
                            Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(.secondary)
                            Text(detail.headlineText)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                } else {
                    Text(detail.headlineText)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }

                Rectangle()
                    .fill(Color(nsColor: .separatorColor).opacity(0.6))
                    .frame(height: 0.75)
            }

            if isExpanded && hasSummary {
                VStack(alignment: .leading, spacing: 6) {
                    HStack {
                        Text("Compaction summary")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.secondary)
                        Spacer()
                        Button("Copy") {
                            onCopy(detail.summary, "Copied compaction summary")
                        }
                        .buttonStyle(.borderless)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .disabled(isLocked)
                    }
                    ScrollView(.vertical) {
                        Text(detail.summary)
                            .font(.callout)
                            .foregroundStyle(.secondary)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .frame(maxHeight: 220)
                }
                .padding(10)
                .background(
                    Color.primary.opacity(0.04),
                    in: RoundedRectangle(cornerRadius: 8, style: .continuous)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .stroke(Color(nsColor: .separatorColor).opacity(0.45), lineWidth: 0.75)
                )
            }
        }
        .padding(.vertical, 4)
    }
}

/// Monospaced block for slash-command output (`command_output` event, PA-439 Part 6).
struct MacCommandOutputRow: View {
    let text: String
    let isLocked: Bool
    let onCopy: (String, String) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast

    private var isIncreaseContrast: Bool {
        colorSchemeContrast == .increased
    }

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 8, style: .continuous)
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Label("Command output", systemImage: "terminal")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                Spacer()
                Button("Copy") {
                    onCopy(text, "Copied command output")
                }
                .buttonStyle(.borderless)
                .font(.caption)
                .foregroundStyle(.secondary)
                .disabled(isLocked)
            }
            ScrollView(.vertical) {
                Text(text)
                    .font(.callout.monospaced())
                    .foregroundStyle(.primary)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .frame(maxHeight: 260)
        }
        .padding(10)
        .background(
            Color.primary.opacity(colorScheme == .dark ? 0.065 : 0.04),
            in: shape
        )
        .overlay(
            shape.stroke(
                Color(nsColor: .separatorColor).opacity(isIncreaseContrast ? 0.85 : 0.45),
                lineWidth: isIncreaseContrast ? 1.0 : 0.75
            )
        )
        .padding(.vertical, 2)
    }
}

/// Quiet clickable follow-up suggestions rendered after a completed turn (`turn_suggestions` /
/// `prompt_suggestion`, PA-439 Part 6).
struct MacTurnSuggestionsRow: View {
    let suggestions: [String]
    let isDisabled: Bool
    let onPick: (String) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast

    private var isIncreaseContrast: Bool {
        colorSchemeContrast == .increased
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("Suggested follow-ups")
                .font(.caption)
                .foregroundStyle(.secondary)
            VStack(alignment: .leading, spacing: 4) {
                ForEach(Array(suggestions.prefix(4).enumerated()), id: \.offset) { _, suggestion in
                    Button {
                        guard !isDisabled else { return }
                        onPick(suggestion)
                    } label: {
                        HStack(spacing: 6) {
                            Image(systemName: "arrow.turn.down.right")
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                            Text(suggestion)
                                .font(.callout)
                                .foregroundStyle(.primary)
                                .lineLimit(2)
                                .multilineTextAlignment(.leading)
                            Spacer(minLength: 0)
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(
                            Color.primary.opacity(colorScheme == .dark ? 0.055 : 0.035),
                            in: RoundedRectangle(cornerRadius: 8, style: .continuous)
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .stroke(
                                    Color(nsColor: .separatorColor).opacity(isIncreaseContrast ? 0.80 : 0.45),
                                    lineWidth: isIncreaseContrast ? 1.0 : 0.75
                                )
                        )
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(isDisabled)
                }
            }
        }
        .padding(.top, 8)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("macNativeChat.turnSuggestions")
    }
}
#endif
