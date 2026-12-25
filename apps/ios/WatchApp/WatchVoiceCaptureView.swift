import PocketAgentWatchCore
import SwiftUI

/// Instant wrist voice capture using watchOS native dictation (`TextField`),
/// sending a surrogate-safe, code-point-bounded note over `WatchConnectivity`
/// into the iPhone's `OfflineCaptureQueueStore` (Daily Note or Inbox).
struct WatchVoiceCaptureView: View {
    @ObservedObject var sessionManager: WatchSessionManager

    @State private var destination: WatchCaptureDestination = .dailyNote
    @State private var draftText: String = ""
    @State private var lastResponse: WatchVoiceCaptureResponse?

    private var codePointCount: Int {
        WatchPrivacySanitizer.codePointCount(draftText)
    }

    private var canSend: Bool {
        !sessionManager.isSendingVoiceNote
            && !sessionManager.state.summary.reachability.isRestricted
            && WatchPrivacySanitizer.sanitizeVoiceNoteText(draftText) != nil
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 10) {
                Picker("Destination", selection: $destination) {
                    ForEach(WatchCaptureDestination.allCases) { target in
                        Text(target.displayName).tag(target)
                    }
                }
                .accessibilityIdentifier("watch.voiceCapture.destinationPicker")

                // On watchOS 10+, SwiftUI `TextField` invokes system voice dictation,
                // Scribble, and quick keyboard directly without deprecated WatchKit APIs.
                TextField("Dictate a note…", text: $draftText)
                    .onChange(of: draftText) { _, updated in
                        if WatchPrivacySanitizer.codePointCount(updated) > WatchCompanionLimits.maxVoiceNoteCodePoints {
                            draftText = WatchPrivacySanitizer.truncateByCodePoints(
                                updated,
                                maxCodePoints: WatchCompanionLimits.maxVoiceNoteCodePoints
                            )
                        }
                    }
                    .accessibilityIdentifier("watch.voiceCapture.textField")

                HStack {
                    Text("\(codePointCount)/\(WatchCompanionLimits.maxVoiceNoteCodePoints)")
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(.secondary)
                    Spacer()
                    if !draftText.isEmpty {
                        Button("Clear") {
                            draftText = ""
                        }
                        .font(.caption2)
                        .buttonStyle(.plain)
                        .foregroundStyle(.secondary)
                    }
                }

                if let lastResponse {
                    HStack(spacing: 6) {
                        Image(systemName: lastResponse.status.isSuccess ? "checkmark.circle.fill" : "exclamationmark.triangle.fill")
                            .foregroundStyle(lastResponse.status.isSuccess ? .green : .orange)
                        Text(lastResponse.message)
                            .font(.caption2)
                    }
                    .padding(6)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Color.secondary.opacity(0.18), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                }

                Button {
                    submit()
                } label: {
                    if sessionManager.isSendingVoiceNote {
                        ProgressView()
                            .frame(maxWidth: .infinity)
                    } else {
                        Label("Save to \(destination.displayName)", systemImage: destination.systemImage)
                            .frame(maxWidth: .infinity)
                    }
                }
                .buttonStyle(.borderedProminent)
                .disabled(!canSend)
                .accessibilityIdentifier("watch.voiceCapture.sendButton")
            }
            .padding(.horizontal, 4)
        }
        .navigationTitle("Voice Note")
    }

    private func submit() {
        guard canSend else { return }
        let noteToSend = draftText
        let target = destination
        Task {
            let result = await sessionManager.sendVoiceCapture(
                rawText: noteToSend,
                destination: target
            )
            lastResponse = result
            if result.status.isSuccess {
                draftText = ""
            }
        }
    }
}
