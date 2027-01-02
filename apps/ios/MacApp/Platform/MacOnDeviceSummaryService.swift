#if os(macOS)
import AppKit
import Combine
import Foundation
import PocketAgentCore
import SwiftUI
#if canImport(FoundationModels)
import FoundationModels
#endif

/// Opt-in strictly on-device Apple Intelligence summarization coordinator for macOS 26+
/// (`#if canImport(FoundationModels)`, `@available(macOS 26, *)`, PA-426, mirrors iOS PA-397).
///
/// Privacy & security invariants:
/// - **Default OFF**: strictly disabled until explicitly enabled in `MacPreferencesView`.
/// - **Compiles cleanly on macOS 14 SDKs**: all `FoundationModels` types are doubly guarded
///   by `#if canImport(FoundationModels)` and `if #available(macOS 26, *)`.
/// - **Memory-only, lock-gated, read-only**: zero tools (never auto-sends or executes
///   actions), zero cloud transmission, zero disk/UserDefaults/Spotlight persistence of
///   inputs or outputs, and immediate wipe on App Lock, dismiss, logout, server switch,
///   server deletion, or toggle OFF.
@MainActor
public final class MacOnDeviceSummaryManager: ObservableObject {
    public static let shared = MacOnDeviceSummaryManager()

    @Published public private(set) var isEnabled: Bool
    @Published public private(set) var availability: OnDeviceSummaryAvailability
    @Published public private(set) var isGenerating: Bool = false
    @Published public private(set) var activeResult: OnDeviceSummaryResult?
    @Published public private(set) var activeSourceTitle: String = ""
    @Published public private(set) var activeKind: OnDeviceSummaryKind = .terminalErrorLog
    @Published public private(set) var errorMessage: String?

    private let preferences: OnDeviceSummaryPreferenceStore
    private var generationTask: Task<Void, Never>?
    private var stateGeneration: UInt64 = 0

    public init(preferences: OnDeviceSummaryPreferenceStore = OnDeviceSummaryPreferenceStore()) {
        self.preferences = preferences
        self.isEnabled = preferences.isEnabled
        self.availability = Self.probeRuntimeAvailability()
    }

    public var shouldShowSettingsToggle: Bool {
        OnDeviceSummaryPolicy.shouldShowSettingsToggle(availability: availability)
    }

    public func shouldShowAction(isLocked: Bool) -> Bool {
        OnDeviceSummaryPolicy.shouldShowSummarizeAction(
            isEnabled: isEnabled,
            isLocked: isLocked,
            availability: availability
        )
    }

    public var availabilitySummaryText: String {
        switch availability {
        case .available:
            return isEnabled ? "On (macOS 26 Apple Intelligence)" : "Off (Available on this Mac)"
        case .unsupportedOS:
            return "Unavailable (Requires macOS 26)"
        case .frameworkUnavailable:
            return "Unavailable (Built without macOS 26 SDK)"
        case .modelUnavailable:
            return "Unavailable (Apple Intelligence disabled or unsupported)"
        }
    }

    public func refreshAvailability() {
        availability = Self.probeRuntimeAvailability()
    }

    public func setEnabled(_ enabled: Bool, isLocked: Bool) {
        guard !isLocked || !enabled else { return }
        if !enabled {
            _ = preferences.setEnabled(false, isLocked: false)
            isEnabled = false
            clearAll()
            return
        }
        if preferences.setEnabled(true, isLocked: isLocked) {
            isEnabled = preferences.isEnabled
        }
    }

    public func setLocked(_ locked: Bool) {
        if locked {
            clearAll()
        }
    }

    public func clearAll() {
        stateGeneration &+= 1
        generationTask?.cancel()
        generationTask = nil
        isGenerating = false
        activeResult = nil
        activeSourceTitle = ""
        errorMessage = nil
    }

    /// Runs strictly on-device summarization in RAM. Returns `true` if started, `false` if gated.
    @discardableResult
    public func summarize(
        rawText: String,
        kind: OnDeviceSummaryKind,
        sourceTitle: String,
        isLocked: Bool
    ) -> Bool {
        refreshAvailability()
        let gate = OnDeviceSummaryPolicy.evaluate(
            isEnabled: isEnabled,
            isLocked: isLocked,
            availability: availability,
            inputText: rawText
        )
        guard gate.isAllowed else {
            errorMessage = gate.userMessage
            return false
        }

        let prepared = OnDeviceSummaryPolicy.prepareInput(rawText, kind: kind)
        stateGeneration &+= 1
        let capturedGen = stateGeneration
        generationTask?.cancel()

        activeKind = kind
        activeSourceTitle = sourceTitle
        activeResult = nil
        errorMessage = nil
        isGenerating = true

        generationTask = Task { @MainActor [weak self] in
            guard let self else { return }
            do {
                let rawSummary = try await Self.runOnDeviceModel(
                    instructions: kind.systemInstructions,
                    prompt: prepared.userPrompt
                )
                guard !Task.isCancelled, self.stateGeneration == capturedGen else { return }
                let clean = OnDeviceSummaryPolicy.sanitizeSummaryOutput(rawSummary)
                guard !clean.isEmpty else {
                    self.isGenerating = false
                    self.errorMessage = "On-device model returned an empty summary."
                    return
                }
                self.activeResult = OnDeviceSummaryResult(
                    kind: kind,
                    sourceTitle: sourceTitle,
                    summaryText: clean,
                    inputCharCount: prepared.originalCharCount,
                    wasInputTruncated: prepared.wasTruncated
                )
                self.isGenerating = false
            } catch is CancellationError {
                if self.stateGeneration == capturedGen {
                    self.isGenerating = false
                }
            } catch {
                guard !Task.isCancelled, self.stateGeneration == capturedGen else { return }
                self.isGenerating = false
                self.errorMessage = "On-device summary failed: \(error.localizedDescription)"
            }
        }
        return true
    }

    public static func probeRuntimeAvailability() -> OnDeviceSummaryAvailability {
        #if canImport(FoundationModels)
        if #available(macOS 26, *) {
            let model = SystemLanguageModel.default
            if model.isAvailable {
                return .available
            }
            return .modelUnavailable(reason: String(describing: model.availability))
        }
        return .unsupportedOS
        #else
        return .frameworkUnavailable
        #endif
    }

    private static func runOnDeviceModel(
        instructions: String,
        prompt: String
    ) async throws -> String {
        #if canImport(FoundationModels)
        if #available(macOS 26, *) {
            let model = SystemLanguageModel.default
            guard model.isAvailable else {
                throw MacOnDeviceSummaryExecutionError.modelUnavailable
            }
            // Strictly read-only session with zero tools: never executes actions or sends requests.
            let session = LanguageModelSession(model: model, instructions: instructions)
            let response = try await session.respond(to: prompt)
            return response.content
        }
        throw MacOnDeviceSummaryExecutionError.unsupportedOS
        #else
        throw MacOnDeviceSummaryExecutionError.unsupportedOS
        #endif
    }
}

private enum MacOnDeviceSummaryExecutionError: Error, LocalizedError {
    case unsupportedOS
    case modelUnavailable

    var errorDescription: String? {
        switch self {
        case .unsupportedOS:
            return "Requires macOS 26 with Apple Intelligence."
        case .modelUnavailable:
            return "Apple Intelligence on-device model is currently unavailable."
        }
    }
}

/// Strictly memory-only read-only macOS sheet displaying an on-device Apple Intelligence summary.
/// Never auto-sends or runs actions; wipes immediately on dismiss, lock, logout, or server switch.
public struct MacOnDeviceSummarySheet: View {
    @ObservedObject public var appState: MacAppState
    @ObservedObject public var manager: MacOnDeviceSummaryManager
    public let onDismiss: () -> Void

    @State private var copied = false

    public init(
        appState: MacAppState,
        manager: MacOnDeviceSummaryManager = .shared,
        onDismiss: @escaping () -> Void
    ) {
        self.appState = appState
        self.manager = manager
        self.onDismiss = onDismiss
    }

    public var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Image(systemName: "sparkles")
                    .font(.title3)
                    .foregroundStyle(Color.accentColor)
                VStack(alignment: .leading, spacing: 2) {
                    Text(manager.activeKind.displayTitle)
                        .font(.headline)
                    if !manager.activeSourceTitle.isEmpty {
                        Text(manager.activeSourceTitle)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                }
                Spacer()
                Text("On-Device")
                    .font(.caption2.weight(.semibold))
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(Color.accentColor.opacity(0.14), in: Capsule())
                    .foregroundStyle(Color.accentColor)

                Button("Done") {
                    manager.clearAll()
                    onDismiss()
                }
                .keyboardShortcut(.escape, modifiers: [])
                .accessibilityIdentifier("macOnDeviceSummary.doneButton")
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
            .background(Color(nsColor: .controlBackgroundColor))

            Divider()

            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    if appState.isLocked {
                        VStack(spacing: 10) {
                            Image(systemName: "lock.fill")
                                .font(.title)
                                .foregroundStyle(.secondary)
                            Text("Unlock PocketAgent to view on-device summaries.")
                                .font(.subheadline)
                                .foregroundStyle(.secondary)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 48)
                    } else if manager.isGenerating {
                        VStack(spacing: 12) {
                            ProgressView()
                            Text("Summarizing strictly on device…")
                                .font(.subheadline.weight(.medium))
                            Text("Zero data leaves this Mac.")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 48)
                    } else if let error = manager.errorMessage {
                        HStack(alignment: .top, spacing: 10) {
                            Image(systemName: "exclamationmark.triangle.fill")
                                .foregroundStyle(.red)
                            Text(error)
                                .font(.subheadline)
                        }
                        .padding(12)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(Color.red.opacity(0.08), in: RoundedRectangle(cornerRadius: 10))
                    } else if let result = manager.activeResult {
                        VStack(alignment: .leading, spacing: 10) {
                            if result.wasInputTruncated {
                                Text("Summarized from bounded excerpt of \(result.inputCharCount) characters.")
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                            }
                            SharedNoteMarkdownView(
                                markdown: result.summaryText,
                                isInteractiveCheckboxesEnabled: false,
                                isLocked: appState.isLocked
                            )
                            .frame(maxWidth: .infinity, alignment: .leading)
                        }
                        .padding(14)
                        .background(Color(nsColor: .textBackgroundColor), in: RoundedRectangle(cornerRadius: 10))
                        .overlay(
                            RoundedRectangle(cornerRadius: 10)
                                .stroke(Color(nsColor: .separatorColor), lineWidth: 1)
                        )

                        HStack {
                            Button {
                                guard !appState.isLocked else { return }
                                NSPasteboard.general.clearContents()
                                NSPasteboard.general.setString(result.summaryText, forType: .string)
                                copied = true
                                Task { @MainActor in
                                    try? await Task.sleep(for: .seconds(1.5))
                                    copied = false
                                }
                            } label: {
                                Label(
                                    copied ? "Summary Copied" : "Copy Summary",
                                    systemImage: copied ? "checkmark" : "doc.on.doc"
                                )
                            }
                            .buttonStyle(.borderedProminent)
                            .tint(copied ? .green : .accentColor)
                            .accessibilityIdentifier("macOnDeviceSummary.copyButton")
                            Spacer()
                        }
                    }

                    Text("Generated strictly on device with Apple Intelligence. Held in memory only and cleared immediately when closed, locked, or logged out. Read-only — never sends prompts or executes commands.")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
                .padding(16)
            }
        }
        .frame(minWidth: 500, idealWidth: 580, minHeight: 340, idealHeight: 440)
        .accessibilityIdentifier("macOnDeviceSummary.sheet")
        .onChange(of: appState.isLocked) { _, locked in
            if locked {
                manager.clearAll()
                onDismiss()
            }
        }
        .onChange(of: appState.memoryWipeSequence) { _, _ in
            manager.clearAll()
            if appState.isLocked {
                onDismiss()
            }
        }
        .onDisappear {
            manager.clearAll()
        }
    }
}
#endif
