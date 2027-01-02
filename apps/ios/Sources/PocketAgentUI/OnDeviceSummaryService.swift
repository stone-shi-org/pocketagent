#if canImport(UIKit)
import Combine
import Foundation
import PocketAgentCore
import SwiftUI
import UIKit
#if canImport(FoundationModels)
import FoundationModels
#endif

/// Strictly on-device Apple Intelligence summarization coordinator (`#if canImport(FoundationModels)`,
/// iOS 26 / macOS 26, PA-397).
///
/// Privacy & security invariants:
/// - **Opt-in, default OFF**: never executes unless explicitly enabled in `ServerSwitcherView`.
/// - **Graceful degradation**: hidden and strict no-op on OSes < iOS 26 / macOS 26 or devices/simulators
///   where `SystemLanguageModel.default.isAvailable == false`.
/// - **Zero cloud, memory-only, read-only**: runs strictly via Apple's on-device `SystemLanguageModel`
///   with zero tools (never auto-sends or triggers actions) and wipes all in-memory state immediately
///   on App Lock, logout, server switch, or sheet dismiss.
@MainActor
public final class OnDeviceSummaryManager: ObservableObject {
    public static let shared = OnDeviceSummaryManager()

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

    public func refreshAvailability() {
        availability = Self.probeRuntimeAvailability()
    }

    public func setEnabled(_ enabled: Bool, isLocked: Bool) {
        guard !isLocked else { return }
        if preferences.setEnabled(enabled, isLocked: isLocked) {
            isEnabled = preferences.isEnabled
            if !isEnabled {
                clearAll()
            }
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

    /// Runs strictly on-device summarization in memory. Returns `true` if started, `false` if gated.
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
        if #available(iOS 26, macOS 26, *) {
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
        if #available(iOS 26, macOS 26, *) {
            let model = SystemLanguageModel.default
            guard model.isAvailable else {
                throw OnDeviceSummaryExecutionError.modelUnavailable
            }
            // Strictly read-only session with zero tools: cannot execute actions or send requests.
            let session = LanguageModelSession(model: model, instructions: instructions)
            let response = try await session.respond(to: prompt)
            return response.content
        }
        throw OnDeviceSummaryExecutionError.unsupportedOS
        #else
        throw OnDeviceSummaryExecutionError.unsupportedOS
        #endif
    }
}

private enum OnDeviceSummaryExecutionError: Error, LocalizedError {
    case unsupportedOS
    case modelUnavailable

    var errorDescription: String? {
        switch self {
        case .unsupportedOS:
            return "Requires iOS 26 or macOS 26 with Apple Intelligence."
        case .modelUnavailable:
            return "Apple Intelligence on-device model is currently unavailable."
        }
    }
}

/// Strictly memory-only read-only sheet displaying an on-device Apple Intelligence summary.
/// Never auto-sends or executes actions; wipes immediately on dismiss or App Lock.
public struct OnDeviceSummarySheet: View {
    @ObservedObject public var manager: OnDeviceSummaryManager
    @ObservedObject public var appLock: AppLockManager
    public let onDismiss: () -> Void

    @State private var copied = false

    public init(
        manager: OnDeviceSummaryManager = .shared,
        appLock: AppLockManager,
        onDismiss: @escaping () -> Void
    ) {
        self.manager = manager
        self.appLock = appLock
        self.onDismiss = onDismiss
    }

    public var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    if appLock.isLocked {
                        VStack(spacing: 10) {
                            Image(systemName: "lock.fill")
                                .font(.title)
                                .foregroundStyle(PocketTheme.textDim)
                            Text("Unlock PocketAgent to view on-device summaries.")
                                .font(.subheadline)
                                .foregroundStyle(PocketTheme.textDim)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 48)
                    } else if manager.isGenerating {
                        VStack(spacing: 14) {
                            ProgressView()
                            Text("Summarizing strictly on device…")
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(PocketTheme.text)
                            Text("Zero data leaves this device.")
                                .font(.caption)
                                .foregroundStyle(PocketTheme.textDim)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 48)
                    } else if let error = manager.errorMessage {
                        HStack(alignment: .top, spacing: 10) {
                            Image(systemName: "exclamationmark.triangle.fill")
                                .foregroundStyle(PocketTheme.danger)
                            Text(error)
                                .font(.subheadline)
                                .foregroundStyle(PocketTheme.text)
                        }
                        .padding(14)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(PocketTheme.danger.opacity(0.08), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    } else if let result = manager.activeResult {
                        VStack(alignment: .leading, spacing: 10) {
                            HStack(spacing: 8) {
                                Image(systemName: "sparkles")
                                    .foregroundStyle(PocketTheme.accent)
                                Text(result.sourceTitle)
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(PocketTheme.text)
                                    .lineLimit(1)
                                Spacer()
                                Text("On-Device")
                                    .font(.caption2.weight(.semibold))
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 3)
                                    .background(PocketTheme.accent.opacity(0.12), in: Capsule())
                                    .foregroundStyle(PocketTheme.accent)
                            }

                            if result.wasInputTruncated {
                                Text("Summarized from bounded excerpt of \(result.inputCharCount) characters.")
                                    .font(.caption2)
                                    .foregroundStyle(PocketTheme.textDim)
                            }

                            Divider()

                            SharedNoteMarkdownView(
                                markdown: result.summaryText,
                                isInteractiveCheckboxesEnabled: false,
                                isLocked: appLock.isLocked
                            )
                            .frame(maxWidth: .infinity, alignment: .leading)
                        }
                        .padding(16)
                        .background(PocketTheme.background, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 16, style: .continuous)
                                .stroke(PocketTheme.border, lineWidth: 1)
                        )

                        Button {
                            guard !appLock.isLocked else { return }
                            UIPasteboard.general.string = result.summaryText
                            HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                            copied = true
                            Task {
                                try? await Task.sleep(nanoseconds: 1_500_000_000)
                                copied = false
                            }
                        } label: {
                            Label(copied ? "Summary Copied" : "Copy Summary", systemImage: copied ? "checkmark" : "doc.on.doc")
                                .font(.body.weight(.semibold))
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 10)
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(copied ? PocketTheme.ok : PocketTheme.accent)
                        .accessibilityIdentifier("onDeviceSummary.copyButton")
                    }

                    Text("Generated strictly on device with Apple Intelligence. Held in memory only and cleared immediately when closed or locked. Read-only — never sends prompts or runs commands.")
                        .font(.caption2)
                        .foregroundStyle(PocketTheme.textDim)
                }
                .padding(18)
            }
            .background(PocketTheme.elevated.ignoresSafeArea())
            .navigationTitle(manager.activeKind.displayTitle)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") {
                        manager.clearAll()
                        onDismiss()
                    }
                    .fontWeight(.semibold)
                    .accessibilityIdentifier("onDeviceSummary.doneButton")
                }
            }
        }
        .preferredColorScheme(.light)
        .accessibilityIdentifier("onDeviceSummary.sheet")
        .onChange(of: appLock.isLocked) { _, locked in
            if locked {
                manager.clearAll()
                onDismiss()
            }
        }
        .onDisappear {
            manager.clearAll()
        }
    }
}
#endif
