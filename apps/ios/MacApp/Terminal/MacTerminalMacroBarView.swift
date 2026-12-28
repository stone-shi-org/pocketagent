#if os(macOS)
import PocketAgentCore
import SwiftUI

/// Compact horizontally scrollable native macOS command macro strip displayed below
/// `MacNativeTerminalView` and `MacCompactTerminalView` (PA-420, mirrors iOS PA-362).
///
/// Reuses Foundation-only `TerminalMacroStore` (non-secret local commands only).
/// Obeys `AppLockPolicy.allowsTerminalMacroDispatch` and never logs terminal bytes.
public struct MacTerminalMacroBarView: View {
    @ObservedObject public var macroStore: TerminalMacroStore
    public let isLocked: Bool
    public let isDisabled: Bool
    public let compact: Bool
    public let onTriggerMacro: (TerminalMacro) -> Void
    public let onSendInterrupt: () -> Void
    public let onSendEscape: () -> Void
    public let onClearScrollback: () -> Void
    public let onOpenEditor: () -> Void

    public init(
        macroStore: TerminalMacroStore = .shared,
        isLocked: Bool,
        isDisabled: Bool,
        compact: Bool = false,
        onTriggerMacro: @escaping (TerminalMacro) -> Void,
        onSendInterrupt: @escaping () -> Void,
        onSendEscape: @escaping () -> Void,
        onClearScrollback: @escaping () -> Void,
        onOpenEditor: @escaping () -> Void
    ) {
        self.macroStore = macroStore
        self.isLocked = isLocked
        self.isDisabled = isDisabled
        self.compact = compact
        self.onTriggerMacro = onTriggerMacro
        self.onSendInterrupt = onSendInterrupt
        self.onSendEscape = onSendEscape
        self.onClearScrollback = onClearScrollback
        self.onOpenEditor = onOpenEditor
    }

    public var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: compact ? 4 : 6) {
                quickKeyPill("^C", help: "Send Interrupt (⌃C)", action: onSendInterrupt)
                    .disabled(isLocked || isDisabled)
                    .accessibilityIdentifier("macTerminal.macroBar.ctrlC")

                quickKeyPill("Esc", help: "Send Escape", action: onSendEscape)
                    .disabled(isLocked || isDisabled)
                    .accessibilityIdentifier("macTerminal.macroBar.esc")

                Rectangle()
                    .fill(Color.white.opacity(0.18))
                    .frame(width: 1, height: compact ? 14 : 16)
                    .padding(.horizontal, 1)

                ForEach(macroStore.macros) { macro in
                    Button {
                        guard AppLockPolicy.allowsTerminalMacroDispatch(isLocked: isLocked),
                              AppLockPolicy.allowsNativeTerminalInput(isLocked: isLocked) else {
                            return
                        }
                        onTriggerMacro(macro)
                    } label: {
                        HStack(spacing: 3) {
                            Text(macro.label)
                                .font(.system(size: compact ? 10.5 : 11.5, weight: .medium, design: .monospaced))
                                .lineLimit(1)
                            if macro.sendEnter {
                                Image(systemName: "return")
                                    .font(.system(size: 8.5, weight: .semibold))
                                    .opacity(0.62)
                            }
                        }
                        .foregroundStyle(Color.white.opacity(isDisabled ? 0.42 : 0.94))
                        .padding(.horizontal, compact ? 7 : 9)
                        .padding(.vertical, compact ? 3.5 : 4.5)
                        .background(Color.white.opacity(0.10), in: Capsule())
                        .overlay(
                            Capsule().stroke(Color.white.opacity(0.16), lineWidth: 0.5)
                        )
                    }
                    .buttonStyle(.plain)
                    .disabled(isLocked || isDisabled)
                    .help(macro.sendEnter ? "Run \"\(macro.label)\" and press Enter" : "Send \"\(macro.label)\"")
                    .accessibilityLabel("Run macro \(macro.label)")
                    .accessibilityIdentifier("macTerminal.macroBar.macro.\(macro.id)")
                }

                Rectangle()
                    .fill(Color.white.opacity(0.18))
                    .frame(width: 1, height: compact ? 14 : 16)
                    .padding(.horizontal, 1)

                Button {
                    guard !isLocked else { return }
                    onClearScrollback()
                } label: {
                    HStack(spacing: 3) {
                        Image(systemName: "trash")
                            .font(.system(size: compact ? 9.5 : 10, weight: .semibold))
                        if !compact {
                            Text("Clear")
                                .font(.system(size: 11, weight: .medium))
                        }
                    }
                    .foregroundStyle(Color.white.opacity(0.76))
                    .padding(.horizontal, compact ? 7 : 8)
                    .padding(.vertical, compact ? 3.5 : 4.5)
                    .background(Color.white.opacity(0.07), in: Capsule())
                }
                .buttonStyle(.plain)
                .disabled(isLocked)
                .help("Clear scrollback and visible screen (⇧⌘K)")
                .accessibilityIdentifier("macTerminal.macroBar.clear")

                Button {
                    guard AppLockPolicy.allows(.modalPresentation, isLocked: isLocked) else { return }
                    onOpenEditor()
                } label: {
                    HStack(spacing: 3) {
                        Image(systemName: "slider.horizontal.3")
                            .font(.system(size: compact ? 9.5 : 10.5, weight: .semibold))
                        Text(compact ? "Macros" : "Edit…")
                            .font(.system(size: compact ? 10.5 : 11, weight: .semibold))
                    }
                    .foregroundStyle(Color.white.opacity(0.84))
                    .padding(.horizontal, compact ? 7 : 9)
                    .padding(.vertical, compact ? 3.5 : 4.5)
                    .background(Color.white.opacity(0.09), in: Capsule())
                    .overlay(
                        Capsule().stroke(Color.white.opacity(0.14), lineWidth: 0.5)
                    )
                }
                .buttonStyle(.plain)
                .disabled(isLocked)
                .help("Edit custom terminal macros")
                .accessibilityLabel("Edit terminal macros")
                .accessibilityIdentifier("macTerminal.macroBar.edit")
            }
            .padding(.horizontal, compact ? 8 : 10)
            .padding(.vertical, compact ? 4 : 5)
        }
        .frame(height: compact ? 30 : 34)
        .background(MacTerminalTheme.surfaceElevated.opacity(0.96))
        .overlay(alignment: .top) {
            Rectangle()
                .fill(MacTerminalTheme.border)
                .frame(height: 0.5)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("macTerminal.macroBar")
    }

    private func quickKeyPill(_ title: String, help: String, action: @escaping () -> Void) -> some View {
        let pillFont: Font = .system(size: compact ? 10.5 : 11.0, weight: .semibold, design: .monospaced)
        return Button {
            guard AppLockPolicy.allowsNativeTerminalInput(isLocked: isLocked) else { return }
            action()
        } label: {
            Text(title)
                .padding(.horizontal, compact ? 6.5 : 8)
                .padding(.vertical, compact ? 3.5 : 4.5)
                .font(pillFont)
                .foregroundStyle(Color.white.opacity(isDisabled ? 0.38 : 0.92))
                .background(Color.white.opacity(0.13), in: RoundedRectangle(cornerRadius: 5, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 5, style: .continuous)
                        .stroke(Color.white.opacity(0.16), lineWidth: 0.5)
                )
        }
        .buttonStyle(.plain)
        .help(help)
    }
}

/// Native macOS sheet for adding, editing, reordering, and deleting local non-secret
/// terminal command macros backed by `TerminalMacroStore`.
public struct MacTerminalMacroEditorSheet: View {
    @ObservedObject var appState: MacAppState
    @ObservedObject public var macroStore: TerminalMacroStore
    public let onDismiss: () -> Void

    @State private var editingTarget: MacroFormMode?
    @State private var confirmingReset = false

    private enum MacroFormMode: Identifiable {
        case add
        case edit(TerminalMacro)

        var id: String {
            switch self {
            case .add: return "add"
            case .edit(let macro): return macro.id
            }
        }
    }

    public init(
        appState: MacAppState,
        macroStore: TerminalMacroStore = .shared,
        onDismiss: @escaping () -> Void
    ) {
        self.appState = appState
        self.macroStore = macroStore
        self.onDismiss = onDismiss
    }

    public var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Terminal Macros")
                        .font(.headline)
                    Text("\(macroStore.macros.count) / \(TerminalMacroLimits.maxMacros) · Non-secret local commands only")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                Spacer()
                Button {
                    editingTarget = .add
                } label: {
                    Label("Add Macro", systemImage: "plus")
                }
                .controlSize(.small)
                .disabled(appState.isLocked || macroStore.macros.count >= TerminalMacroLimits.maxMacros)
                .accessibilityIdentifier("macTerminalMacroEditor.addButton")
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
            .background(Color(nsColor: .controlBackgroundColor))

            Divider()

            if macroStore.macros.isEmpty {
                VStack(spacing: 8) {
                    Image(systemName: "command")
                        .font(.title2)
                        .foregroundStyle(.secondary)
                    Text("No macros configured")
                        .font(.subheadline.weight(.semibold))
                    Text("Click Add Macro to save a frequently used shell command or control sequence.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .padding(24)
            } else {
                List {
                    ForEach(Array(macroStore.macros.enumerated()), id: \.element.id) { index, macro in
                        HStack(spacing: 10) {
                            Image(systemName: "line.3.horizontal")
                                .font(.caption)
                                .foregroundStyle(.tertiary)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(macro.label)
                                    .font(.subheadline.weight(.semibold))
                                Text(TerminalMacroValidator.formatEscapeNotation(macro.sequence))
                                    .font(.caption.monospaced())
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                            }
                            Spacer()
                            if macro.sendEnter {
                                Text("⏎")
                                    .font(.caption2.weight(.semibold))
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 2)
                                    .background(Color.secondary.opacity(0.14), in: Capsule())
                                    .foregroundStyle(.secondary)
                            }
                            Button {
                                macroStore.move(fromOffsets: IndexSet(integer: index), toOffset: index - 1)
                            } label: {
                                Image(systemName: "chevron.up")
                                    .font(.caption2)
                            }
                            .buttonStyle(.borderless)
                            .disabled(index == 0)
                            .help("Move up")

                            Button {
                                macroStore.move(fromOffsets: IndexSet(integer: index), toOffset: index + 2)
                            } label: {
                                Image(systemName: "chevron.down")
                                    .font(.caption2)
                            }
                            .buttonStyle(.borderless)
                            .disabled(index >= macroStore.macros.count - 1)
                            .help("Move down")

                            Button("Edit") {
                                editingTarget = .edit(macro)
                            }
                            .controlSize(.mini)

                            Button(role: .destructive) {
                                macroStore.delete(id: macro.id)
                            } label: {
                                Image(systemName: "trash")
                                    .font(.caption)
                            }
                            .buttonStyle(.borderless)
                            .help("Delete macro")
                        }
                        .padding(.vertical, 3)
                        .accessibilityIdentifier("macTerminalMacroEditor.row.\(macro.id)")
                    }
                    .onMove { source, destination in
                        macroStore.move(fromOffsets: source, toOffset: destination)
                    }
                }
                .listStyle(.inset)
            }

            Divider()

            HStack(spacing: 10) {
                Button(role: .destructive) {
                    confirmingReset = true
                } label: {
                    Label("Reset Defaults", systemImage: "arrow.counterclockwise")
                }
                .controlSize(.small)
                .disabled(appState.isLocked)
                .accessibilityIdentifier("macTerminalMacroEditor.resetButton")

                Spacer()

                Text("Drag rows to reorder. Never store tokens, API keys, or passwords.")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)

                Spacer()

                Button("Done", action: onDismiss)
                    .keyboardShortcut(.escape, modifiers: [])
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    .accessibilityIdentifier("macTerminalMacroEditor.doneButton")
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
            .background(Color(nsColor: .controlBackgroundColor))
        }
        .frame(width: 560, height: 420)
        .sheet(item: $editingTarget) { mode in
            MacTerminalMacroFormSheet(
                existing: {
                    if case .edit(let macro) = mode { return macro }
                    return nil
                }(),
                onSave: { label, sequence, sendEnter in
                    switch mode {
                    case .add:
                        _ = try macroStore.add(label: label, sequence: sequence, sendEnter: sendEnter)
                    case .edit(let existing):
                        _ = try macroStore.update(id: existing.id, label: label, sequence: sequence, sendEnter: sendEnter)
                    }
                    editingTarget = nil
                },
                onCancel: {
                    editingTarget = nil
                }
            )
        }
        .confirmationDialog(
            "Reset macros to defaults?",
            isPresented: $confirmingReset,
            titleVisibility: .visible
        ) {
            Button("Reset Defaults", role: .destructive) {
                macroStore.resetToDefaults()
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Replaces your custom macros with git status, git diff, tmux ls, Ctrl+B [, and Ctrl+C.")
        }
        .onChange(of: appState.isLocked) { _, locked in
            if locked {
                editingTarget = nil
                confirmingReset = false
                onDismiss()
            }
        }
        .onChange(of: appState.memoryWipeSequence) { _, _ in
            if appState.isLocked {
                editingTarget = nil
                confirmingReset = false
                onDismiss()
            }
        }
        .accessibilityIdentifier("macTerminalMacroEditor.sheet")
    }
}

private struct MacTerminalMacroFormSheet: View {
    let existing: TerminalMacro?
    let onSave: (String, String, Bool) throws -> Void
    let onCancel: () -> Void

    @State private var label: String
    @State private var sequenceNotation: String
    @State private var sendEnter: Bool
    @State private var validationError: String?

    init(
        existing: TerminalMacro?,
        onSave: @escaping (String, String, Bool) throws -> Void,
        onCancel: @escaping () -> Void
    ) {
        self.existing = existing
        self.onSave = onSave
        self.onCancel = onCancel
        _label = State(initialValue: existing?.label ?? "")
        _sequenceNotation = State(
            initialValue: existing.map { TerminalMacroValidator.formatEscapeNotation($0.sequence) } ?? ""
        )
        _sendEnter = State(initialValue: existing?.sendEnter ?? true)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text(existing == nil ? "New Terminal Macro" : "Edit Terminal Macro")
                .font(.headline)

            Form {
                TextField("Label", text: $label, prompt: Text("e.g. git status"))
                    .autocorrectionDisabled()
                    .accessibilityIdentifier("macTerminalMacroEditor.labelField")

                TextField("Command or escape sequence", text: $sequenceNotation, prompt: Text("e.g. git status or \\x02["))
                    .font(.system(.body, design: .monospaced))
                    .autocorrectionDisabled()
                    .accessibilityIdentifier("macTerminalMacroEditor.sequenceField")

                Toggle("Send Enter (⏎) after command", isOn: $sendEnter)
                    .accessibilityIdentifier("macTerminalMacroEditor.sendEnterToggle")
            }
            .formStyle(.grouped)
            .scrollDisabled(true)
            .frame(height: 155)

            VStack(alignment: .leading, spacing: 6) {
                Text("Insert Control Sequence")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
                HStack(spacing: 6) {
                    escapeChip("Ctrl+B", token: "\\x02")
                    escapeChip("Ctrl+C", token: "\\x03")
                    escapeChip("Ctrl+D", token: "\\x04")
                    escapeChip("Esc", token: "\\x1b")
                    escapeChip("Tab", token: "\\t")
                }
                Text("Supports \\x02, \\x03, \\x1b, \\e, \\t, \\r, \\n, and \\\\. Secret-like tokens, cookies, and keys are rejected.")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }

            if let validationError {
                Label(validationError, systemImage: "exclamationmark.triangle.fill")
                    .font(.caption)
                    .foregroundStyle(.red)
                    .accessibilityIdentifier("macTerminalMacroEditor.validationError")
            }

            HStack {
                Spacer()
                Button("Cancel", action: onCancel)
                    .keyboardShortcut(.escape, modifiers: [])
                Button("Save") {
                    let decoded = TerminalMacroValidator.decodeEscapeNotation(sequenceNotation)
                    do {
                        try onSave(label, decoded, sendEnter)
                        validationError = nil
                    } catch {
                        validationError = error.localizedDescription
                    }
                }
                .keyboardShortcut(.defaultAction)
                .buttonStyle(.borderedProminent)
                .accessibilityIdentifier("macTerminalMacroEditor.saveButton")
            }
        }
        .padding(18)
        .frame(width: 460)
    }

    private func escapeChip(_ title: String, token: String) -> some View {
        Button(title) {
            sequenceNotation.append(token)
        }
        .font(.caption.monospaced().weight(.medium))
        .controlSize(.small)
        .buttonStyle(.bordered)
    }
}
#endif
