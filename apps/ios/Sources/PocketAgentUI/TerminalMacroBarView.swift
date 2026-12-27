#if canImport(UIKit)
import PocketAgentCore
import SwiftUI

/// Compact horizontally scrollable native command macro & Touch Trackpad strip
/// displayed alongside `MobileKeyBar` strictly on PTY terminal routes (PA-362).
///
/// Never persists terminal output; dispatches non-secret macro bytes strictly
/// via origin-scoped `pocketagent:native-key` and obeys `AppLockPolicy`.
public struct TerminalMacroBarView: View {
    @ObservedObject public var macroStore: TerminalMacroStore
    @ObservedObject private var summaryManager = OnDeviceSummaryManager.shared
    public let colorBadge: HostColorBadgeInfo?
    public let isTrackpadEnabled: Bool
    public let trackpadMode: TerminalTrackpadScrollMode
    public let isLocked: Bool
    public let onToggleTrackpad: () -> Void
    public let onToggleTrackpadMode: () -> Void
    public let onTriggerMacro: (TerminalMacro) -> Void
    public let onOpenEditor: () -> Void
    public let onOpenFileBrowser: (() -> Void)?
    public let onSummarizeTerminalLog: (() -> Void)?

    public init(
        macroStore: TerminalMacroStore,
        colorBadge: HostColorBadgeInfo? = nil,
        isTrackpadEnabled: Bool,
        trackpadMode: TerminalTrackpadScrollMode,
        isLocked: Bool,
        onToggleTrackpad: @escaping () -> Void,
        onToggleTrackpadMode: @escaping () -> Void,
        onTriggerMacro: @escaping (TerminalMacro) -> Void,
        onOpenEditor: @escaping () -> Void,
        onOpenFileBrowser: (() -> Void)? = nil,
        onSummarizeTerminalLog: (() -> Void)? = nil
    ) {
        self.macroStore = macroStore
        self.colorBadge = colorBadge
        self.isTrackpadEnabled = isTrackpadEnabled
        self.trackpadMode = trackpadMode
        self.isLocked = isLocked
        self.onToggleTrackpad = onToggleTrackpad
        self.onToggleTrackpadMode = onToggleTrackpadMode
        self.onTriggerMacro = onTriggerMacro
        self.onOpenEditor = onOpenEditor
        self.onOpenFileBrowser = onOpenFileBrowser
        self.onSummarizeTerminalLog = onSummarizeTerminalLog
    }

    public var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                if let colorBadge {
                    HostColorBadgePill(
                        badge: colorBadge,
                        isDarkSurface: true,
                        compact: true
                    )
                    .accessibilityIdentifier("terminalMacroBar.hostColorBadge")
                }

                Button {
                    guard AppLockPolicy.allowsTerminalTrackpad(isLocked: isLocked) else { return }
                    HapticsManager.shared.trigger(.selection, isLocked: isLocked)
                    onToggleTrackpad()
                } label: {
                    HStack(spacing: 5) {
                        Image(systemName: isTrackpadEnabled ? "hand.draw.fill" : "hand.draw")
                            .font(.system(size: 11, weight: .semibold))
                        Text(isTrackpadEnabled ? "Trackpad ON" : "Trackpad")
                            .font(.system(size: 12, weight: .semibold))
                    }
                    .foregroundStyle(isTrackpadEnabled ? Color.white : Color.white.opacity(0.9))
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(
                        isTrackpadEnabled
                            ? PocketTheme.accent
                            : Color.white.opacity(0.14),
                        in: Capsule()
                    )
                }
                .buttonStyle(.plain)
                .disabled(isLocked)
                .pocketPointerEffect(.highlight, in: Capsule())
                .accessibilityLabel(isTrackpadEnabled ? "Disable touch trackpad mode" : "Enable touch trackpad mode")
                .accessibilityIdentifier("terminalMacroBar.trackpadToggle")

                if isTrackpadEnabled {
                    Button {
                        guard AppLockPolicy.allowsTerminalTrackpad(isLocked: isLocked) else { return }
                        HapticsManager.shared.trigger(.selection, isLocked: isLocked)
                        onToggleTrackpadMode()
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: trackpadMode == .arrows ? "arrow.up.and.down.and.arrow.left.and.right" : "arrow.up.arrow.down")
                                .font(.system(size: 10, weight: .semibold))
                            Text(trackpadMode.shortLabel)
                                .font(.system(size: 11, weight: .semibold))
                        }
                        .foregroundStyle(Color.white)
                        .padding(.horizontal, 9)
                        .padding(.vertical, 6)
                        .background(PocketTheme.accent.opacity(0.35), in: Capsule())
                        .overlay(
                            Capsule().stroke(PocketTheme.accent.opacity(0.85), lineWidth: 0.75)
                        )
                    }
                    .buttonStyle(.plain)
                    .disabled(isLocked)
                    .pocketPointerEffect(.highlight, in: Capsule())
                    .accessibilityLabel("Trackpad mode: \(trackpadMode.shortLabel). Tap to switch.")
                    .accessibilityIdentifier("terminalMacroBar.trackpadModeToggle")
                }

                Rectangle()
                    .fill(Color.white.opacity(0.2))
                    .frame(width: 1, height: 18)
                    .padding(.horizontal, 2)

                ForEach(macroStore.macros) { macro in
                    Button {
                        guard AppLockPolicy.allowsTerminalMacroDispatch(isLocked: isLocked) else { return }
                        HapticsManager.shared.trigger(.light, isLocked: isLocked)
                        onTriggerMacro(macro)
                    } label: {
                        HStack(spacing: 4) {
                            Text(macro.label)
                                .font(.system(size: 12, weight: .medium, design: .monospaced))
                                .lineLimit(1)
                            if macro.sendEnter {
                                Image(systemName: "return")
                                    .font(.system(size: 9, weight: .semibold))
                                    .opacity(0.65)
                            }
                        }
                        .foregroundStyle(Color.white.opacity(0.95))
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(Color.white.opacity(0.11), in: Capsule())
                        .overlay(
                            Capsule().stroke(Color.white.opacity(0.16), lineWidth: 0.5)
                        )
                    }
                    .buttonStyle(.plain)
                    .disabled(isLocked)
                    .pocketPointerEffect(.highlight, in: Capsule())
                    .accessibilityLabel("Run macro \(macro.label)")
                    .accessibilityIdentifier("terminalMacroBar.macro.\(macro.id)")
                }

                if let onOpenFileBrowser {
                    Button {
                        guard AppLockPolicy.allowsFileBrowserPresentation(isLocked: isLocked) else { return }
                        HapticsManager.shared.trigger(.light, isLocked: isLocked)
                        onOpenFileBrowser()
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "folder")
                                .font(.system(size: 11, weight: .semibold))
                            Text("Files")
                                .font(.system(size: 11, weight: .semibold))
                        }
                        .foregroundStyle(Color.white.opacity(0.92))
                        .padding(.horizontal, 9)
                        .padding(.vertical, 6)
                        .background(Color.white.opacity(0.12), in: Capsule())
                        .overlay(
                            Capsule().stroke(Color.white.opacity(0.18), lineWidth: 0.5)
                        )
                    }
                    .buttonStyle(.plain)
                    .disabled(isLocked)
                    .pocketPointerEffect(.highlight, in: Capsule())
                    .accessibilityLabel("Browse workspace files")
                    .accessibilityIdentifier("terminalMacroBar.filesButton")
                }

                if let onSummarizeTerminalLog,
                   summaryManager.shouldShowAction(isLocked: isLocked) {
                    Button {
                        guard AppLockPolicy.allowsOnDeviceSummary(isLocked: isLocked) else { return }
                        HapticsManager.shared.trigger(.light, isLocked: isLocked)
                        onSummarizeTerminalLog()
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "sparkles")
                                .font(.system(size: 11, weight: .semibold))
                            Text("Summarize")
                                .font(.system(size: 11, weight: .semibold))
                        }
                        .foregroundStyle(Color.white.opacity(0.92))
                        .padding(.horizontal, 9)
                        .padding(.vertical, 6)
                        .background(PocketTheme.accent.opacity(0.28), in: Capsule())
                        .overlay(
                            Capsule().stroke(PocketTheme.accent.opacity(0.6), lineWidth: 0.5)
                        )
                    }
                    .buttonStyle(.plain)
                    .disabled(isLocked)
                    .pocketPointerEffect(.highlight, in: Capsule())
                    .accessibilityLabel("Summarize terminal error log on device")
                    .accessibilityIdentifier("terminalMacroBar.summarizeLogButton")
                }

                Button {
                    guard AppLockPolicy.allows(.modalPresentation, isLocked: isLocked) else { return }
                    HapticsManager.shared.trigger(.light, isLocked: isLocked)
                    onOpenEditor()
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "slider.horizontal.3")
                            .font(.system(size: 11, weight: .semibold))
                        Text("Edit")
                            .font(.system(size: 11, weight: .semibold))
                    }
                    .foregroundStyle(Color.white.opacity(0.82))
                    .padding(.horizontal, 9)
                    .padding(.vertical, 6)
                    .background(Color.white.opacity(0.08), in: Capsule())
                }
                .buttonStyle(.plain)
                .disabled(isLocked)
                .pocketPointerEffect(.highlight, in: Capsule())
                .accessibilityLabel("Edit terminal macros")
                .accessibilityIdentifier("terminalMacroBar.editButton")
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
        }
        .frame(height: 38)
        .background(Color(red: 0x0B / 255.0, green: 0x0E / 255.0, blue: 0x13 / 255.0).opacity(0.94))
        .overlay(alignment: .top) {
            Rectangle()
                .fill(Color.white.opacity(0.12))
                .frame(height: 0.5)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("terminalMacroBar.strip")
    }
}

/// SwiftUI sheet for adding, editing, reordering, and deleting local non-secret
/// terminal command macros (PA-362).
public struct TerminalMacroEditorSheet: View {
    @ObservedObject public var macroStore: TerminalMacroStore
    @ObservedObject public var appLock: AppLockManager
    public let onDismiss: () -> Void

    @State private var editMode: EditMode = .inactive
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
        macroStore: TerminalMacroStore,
        appLock: AppLockManager,
        onDismiss: @escaping () -> Void
    ) {
        self.macroStore = macroStore
        self.appLock = appLock
        self.onDismiss = onDismiss
    }

    public var body: some View {
        NavigationStack {
            List {
                Section {
                    if macroStore.macros.isEmpty {
                        Text("No macros configured. Tap + to add a command or reset defaults.")
                            .font(.footnote)
                            .foregroundStyle(PocketTheme.textDim)
                            .padding(.vertical, 6)
                    } else {
                        ForEach(macroStore.macros) { macro in
                            Button {
                                editingTarget = .edit(macro)
                            } label: {
                                HStack(spacing: 10) {
                                    VStack(alignment: .leading, spacing: 3) {
                                        Text(macro.label)
                                            .font(.subheadline.weight(.semibold))
                                            .foregroundStyle(PocketTheme.text)
                                        Text(TerminalMacroValidator.formatEscapeNotation(macro.sequence))
                                            .font(.caption.monospaced())
                                            .foregroundStyle(PocketTheme.textDim)
                                            .lineLimit(1)
                                    }
                                    Spacer()
                                    if macro.sendEnter {
                                        Text("⏎")
                                            .font(.caption.weight(.semibold))
                                            .padding(.horizontal, 6)
                                            .padding(.vertical, 2)
                                            .background(PocketTheme.elevated, in: Capsule())
                                            .foregroundStyle(PocketTheme.textDim)
                                    }
                                    Image(systemName: "chevron.right")
                                        .font(.caption2.weight(.semibold))
                                        .foregroundStyle(PocketTheme.textDim)
                                }
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("terminalMacroEditor.row.\(macro.id)")
                        }
                        .onMove { source, destination in
                            macroStore.move(fromOffsets: source, toOffset: destination)
                        }
                        .onDelete { offsets in
                            macroStore.delete(atOffsets: offsets)
                        }
                    }
                } header: {
                    Text("Terminal Macros (\(macroStore.macros.count)/\(TerminalMacroLimits.maxMacros))")
                } footer: {
                    Text("Stored locally on this device. Save non-secret commands and key sequences only — never store tokens, API keys, or passwords.")
                }

                Section {
                    Button(role: .destructive) {
                        confirmingReset = true
                    } label: {
                        Label("Reset to Default Macros", systemImage: "arrow.counterclockwise")
                    }
                    .accessibilityIdentifier("terminalMacroEditor.resetButton")
                }
            }
            .listStyle(.insetGrouped)
            .scrollContentBackground(.hidden)
            .background(PocketTheme.elevated.ignoresSafeArea())
            .environment(\.editMode, $editMode)
            .navigationTitle("Edit Macros")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button(editMode == .active ? "Done Reordering" : "Reorder") {
                        editMode = editMode == .active ? .inactive : .active
                    }
                    .disabled(macroStore.macros.isEmpty)
                    .accessibilityIdentifier("terminalMacroEditor.reorderButton")
                }
                ToolbarItemGroup(placement: .topBarTrailing) {
                    Button {
                        editingTarget = .add
                    } label: {
                        Image(systemName: "plus")
                    }
                    .disabled(macroStore.macros.count >= TerminalMacroLimits.maxMacros)
                    .accessibilityLabel("Add Macro")
                    .accessibilityIdentifier("terminalMacroEditor.addButton")

                    Button("Done", action: onDismiss)
                        .fontWeight(.semibold)
                        .accessibilityIdentifier("terminalMacroEditor.doneButton")
                }
            }
            .sheet(item: $editingTarget) { mode in
                TerminalMacroFormView(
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
        }
        .preferredColorScheme(.light)
        .accessibilityIdentifier("terminalMacroEditor.sheet")
        .onChange(of: appLock.isLocked) { _, locked in
            if locked {
                editingTarget = nil
                onDismiss()
            }
        }
    }
}

private struct TerminalMacroFormView: View {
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
        NavigationStack {
            Form {
                Section("Macro Details") {
                    TextField("Label (e.g. git status)", text: $label)
                        .autocorrectionDisabled()
                        .textInputAutocapitalization(.never)
                        .accessibilityIdentifier("terminalMacroEditor.labelField")

                    TextField("Command or escape sequence", text: $sequenceNotation)
                        .font(.system(.body, design: .monospaced))
                        .autocorrectionDisabled()
                        .textInputAutocapitalization(.never)
                        .accessibilityIdentifier("terminalMacroEditor.sequenceField")

                    Toggle("Send Enter (⏎)", isOn: $sendEnter)
                        .accessibilityIdentifier("terminalMacroEditor.sendEnterToggle")
                }

                Section {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 8) {
                            escapeChip("Ctrl+B", token: "\\x02")
                            escapeChip("Ctrl+C", token: "\\x03")
                            escapeChip("Ctrl+D", token: "\\x04")
                            escapeChip("Esc", token: "\\x1b")
                            escapeChip("Tab", token: "\\t")
                        }
                        .padding(.vertical, 2)
                    }
                } header: {
                    Text("Insert Control Sequence")
                } footer: {
                    Text("Supports escape notation like \\x02[ (Ctrl+B [), \\x03 (Ctrl+C), \\x1b (Esc), \\t, and \\r. Non-secret commands only.")
                }

                if let validationError {
                    Section {
                        Text(validationError)
                            .font(.footnote)
                            .foregroundStyle(PocketTheme.danger)
                            .accessibilityIdentifier("terminalMacroEditor.validationError")
                    }
                }
            }
            .navigationTitle(existing == nil ? "New Macro" : "Edit Macro")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel", action: onCancel)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") {
                        let decoded = TerminalMacroValidator.decodeEscapeNotation(sequenceNotation)
                        do {
                            try onSave(label, decoded, sendEnter)
                            validationError = nil
                        } catch {
                            validationError = error.localizedDescription
                        }
                    }
                    .fontWeight(.semibold)
                    .accessibilityIdentifier("terminalMacroEditor.saveButton")
                }
            }
        }
        .preferredColorScheme(.light)
    }

    private func escapeChip(_ title: String, token: String) -> some View {
        Button(title) {
            sequenceNotation.append(token)
        }
        .font(.caption.monospaced().weight(.medium))
        .buttonStyle(.bordered)
        .controlSize(.small)
    }
}
#endif
