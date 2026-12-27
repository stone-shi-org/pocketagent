#if canImport(UIKit)
import PocketAgentCore
import SwiftUI
import UIKit

/// Native SwiftUI sheet for crash-safe long-form Meeting & Lecture recording,
/// Notes auto-ingest configuration, and pending-recordings management (Retry /
/// Export Audio / Delete).
///
/// Strictly gated by `AppLockPolicy` (cannot be viewed, started, exported, or
/// uploaded while App Lock is active; an already-running background recording
/// stays active safely until unlocked/stopped without leaking transcript text).
public struct MeetingRecorderView: View {
    @ObservedObject public var recorder: LongFormAudioRecorder
    @ObservedObject public var appLock: AppLockManager
    @ObservedObject private var summaryManager = OnDeviceSummaryManager.shared
    public let profile: ServerProfile?
    public let initialHostID: String?
    public let onDismiss: () -> Void

    @State private var titleText: String = ""
    @State private var destination: MeetingNotesDestination = .inboxNote
    @State private var hosts: [SharedHostHint] = []
    @State private var selectedHostID: String?
    @State private var vaultsByHost: [String: [SharedVaultHint]] = [:]
    @State private var selectedVaultID: String?
    @State private var botsByHost: [String: [CachedBotEntityRecord]] = [:]
    @State private var triggerFollowUpAgent: Bool = false
    @State private var selectedBotWorkspaceID: String = ""
    @State private var followUpPromptText: String = MeetingRecorderLimits.defaultFollowUpPrompt

    @State private var confirmDiscardActive = false
    @State private var confirmDeleteSession: MeetingRecordingSession?
    @State private var exportItemURLs: [URL]?
    @State private var showingSummarySheet = false

    public init(
        recorder: LongFormAudioRecorder = .shared,
        appLock: AppLockManager,
        profile: ServerProfile?,
        initialHostID: String? = nil,
        onDismiss: @escaping () -> Void
    ) {
        self.recorder = recorder
        self.appLock = appLock
        self.profile = profile
        self.initialHostID = initialHostID
        self.onDismiss = onDismiss
    }

    private var availableVaults: [SharedVaultHint] {
        let key = selectedHostID ?? SharedCaptureHints.defaultHostKey
        return vaultsByHost[key] ?? []
    }

    private var availableBots: [CachedBotEntityRecord] {
        let key = selectedHostID ?? SharedCaptureHints.defaultHostKey
        return botsByHost[key] ?? []
    }

    private var pendingSessions: [MeetingRecordingSession] {
        recorder.sessions(forProfileID: profile?.id)
    }

    private var detachedSessions: [MeetingRecordingSession] {
        recorder.detachedSessions()
    }

    private var selectedVaultName: String? {
        availableVaults.first(where: { $0.id == selectedVaultID })?.name
    }

    public var body: some View {
        NavigationStack {
            List {
                activeRecorderSection
                if !recorder.isRecording && !recorder.isPaused {
                    configurationSection
                }
                if !pendingSessions.isEmpty {
                    pendingRecordingsSection
                }
                if !detachedSessions.isEmpty {
                    detachedRecordingsSection
                }
                privacyFooterSection
            }
            .listStyle(.insetGrouped)
            .scrollContentBackground(.hidden)
            .background(PocketTheme.elevated)
            .navigationTitle("Meeting Recorder")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done", action: onDismiss)
                        .fontWeight(.semibold)
                        .accessibilityIdentifier("meetingRecorder.doneButton")
                }
            }
            .onAppear {
                loadDestinationMetadata()
            }
            .onChange(of: selectedHostID) { _, _ in
                if let first = availableVaults.first?.id,
                   !availableVaults.contains(where: { $0.id == selectedVaultID }) {
                    selectedVaultID = first
                }
                if !availableBots.contains(where: { $0.workspaceID == selectedBotWorkspaceID }) {
                    selectedBotWorkspaceID = availableBots.first(where: \.isDefault)?.workspaceID ?? ""
                }
            }
            .onChange(of: appLock.isLocked) { _, locked in
                if locked {
                    exportItemURLs = nil
                    showingSummarySheet = false
                    summaryManager.clearAll()
                    onDismiss()
                }
            }
            .alert("Discard active recording?", isPresented: $confirmDiscardActive) {
                Button("Cancel", role: .cancel) {}
                Button("Discard & Delete Audio", role: .destructive) {
                    recorder.discardActiveRecording()
                }
            } message: {
                Text("This stops recording and permanently deletes all locally staged audio segments for this session.")
            }
            .alert(
                "Delete staged recording?",
                isPresented: Binding(
                    get: { confirmDeleteSession != nil },
                    set: { if !$0 { confirmDeleteSession = nil } }
                )
            ) {
                Button("Cancel", role: .cancel) {
                    confirmDeleteSession = nil
                }
                Button("Delete Audio", role: .destructive) {
                    if let target = confirmDeleteSession {
                        recorder.discardPendingSession(id: target.id, isLocked: appLock.isLocked)
                    }
                    confirmDeleteSession = nil
                }
            } message: {
                Text("All local audio segments for \"\(confirmDeleteSession?.title ?? "this recording")\" will be deleted immediately.")
            }
            .sheet(
                isPresented: Binding(
                    get: { exportItemURLs != nil && !appLock.isLocked },
                    set: { if !$0 { exportItemURLs = nil } }
                )
            ) {
                if let urls = exportItemURLs {
                    MeetingAudioExportSheet(urls: urls)
                }
            }
            .sheet(
                isPresented: Binding(
                    get: { showingSummarySheet && !appLock.isLocked },
                    set: { showingSummarySheet = appLock.isLocked ? false : $0 }
                )
            ) {
                OnDeviceSummarySheet(
                    manager: summaryManager,
                    appLock: appLock,
                    onDismiss: {
                        showingSummarySheet = false
                    }
                )
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
            }
        }
    }

    // MARK: - Active Recorder Panel

    private var activeRecorderSection: some View {
        Section {
            VStack(spacing: 14) {
                HStack {
                    statusPill
                    Spacer()
                    Text("Segment \(recorder.activeChunkIndex + 1) · 5m chunks")
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(PocketTheme.textDim)
                }

                Text(recorder.formattedElapsedTotal)
                    .font(.system(size: 42, weight: .semibold, design: .monospaced))
                    .foregroundStyle(PocketTheme.text)
                    .monospacedDigit()
                    .accessibilityIdentifier("meetingRecorder.elapsedTimer")

                waveformView
                    .frame(height: 36)

                if let active = recorder.activeSession {
                    Text(active.title)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(PocketTheme.textDim)
                        .lineLimit(1)
                    if let currentProfileID = profile?.id, active.profileID != currentProfileID {
                        Text("Started on another server — stopping saves segments locally until you switch back.")
                            .font(.caption)
                            .foregroundStyle(PocketTheme.warn)
                            .multilineTextAlignment(.center)
                    }
                }

                controlButtonsRow

                if let status = recorder.lastStatusMessage {
                    Text(status)
                        .font(.caption)
                        .foregroundStyle(PocketTheme.ok)
                        .multilineTextAlignment(.center)
                        .accessibilityIdentifier("meetingRecorder.statusMessage")
                }

                if let error = recorder.lastErrorMessage {
                    Text(error)
                        .font(.caption)
                        .foregroundStyle(PocketTheme.danger)
                        .multilineTextAlignment(.center)
                        .accessibilityIdentifier("meetingRecorder.errorMessage")
                }
            }
            .padding(.vertical, 8)
        } header: {
            Text("Background Audio Capture")
        }
    }

    private var statusPill: some View {
        let (label, color): (String, Color) = {
            if recorder.isRecording {
                return ("Recording (Background Safe)", PocketTheme.danger)
            }
            if recorder.isPausedByInterruption {
                return ("Paused — Phone Call", PocketTheme.warn)
            }
            if recorder.isPaused {
                return ("Paused", PocketTheme.warn)
            }
            return ("Ready · Max 120 min", PocketTheme.textDim)
        }()
        return HStack(spacing: 6) {
            Circle()
                .fill(color)
                .frame(width: 8, height: 8)
            Text(label)
                .font(.caption.weight(.semibold))
                .foregroundStyle(color)
        }
        .accessibilityIdentifier("meetingRecorder.statusPill")
    }

    private var waveformView: some View {
        HStack(alignment: .center, spacing: 3) {
            ForEach(Array(recorder.meterSamples.enumerated()), id: \.offset) { _, level in
                Capsule()
                    .fill(recorder.isRecording ? PocketTheme.danger.opacity(0.85) : PocketTheme.borderStrong)
                    .frame(width: 5, height: max(5, CGFloat(level) * 34))
            }
        }
        .frame(maxWidth: .infinity)
        .accessibilityHidden(true)
    }

    private var controlButtonsRow: some View {
        HStack(spacing: 12) {
            if recorder.isRecording {
                Button {
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    recorder.pauseRecording()
                } label: {
                    Label("Pause", systemImage: "pause.fill")
                        .font(.subheadline.weight(.semibold))
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 10)
                }
                .buttonStyle(.bordered)
                .tint(PocketTheme.warn)
                .accessibilityIdentifier("meetingRecorder.pauseButton")

                let activeMatchesCurrentServer = recorder.activeSession?.profileID == profile?.id
                Button {
                    HapticsManager.shared.trigger(.medium, isLocked: appLock.isLocked)
                    Task {
                        await recorder.stopRecording(
                            profile: profile,
                            isLocked: appLock.isLocked,
                            autoUpload: activeMatchesCurrentServer
                        )
                    }
                } label: {
                    Label(activeMatchesCurrentServer ? "Stop & Ingest" : "Stop & Save", systemImage: "stop.fill")
                        .font(.subheadline.weight(.semibold))
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 10)
                }
                .buttonStyle(.borderedProminent)
                .tint(PocketTheme.accent)
                .accessibilityIdentifier("meetingRecorder.stopButton")
            } else if recorder.isPaused {
                Button {
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    recorder.resumeRecording(isLocked: appLock.isLocked)
                } label: {
                    Label("Resume", systemImage: "mic.fill")
                        .font(.subheadline.weight(.semibold))
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 10)
                }
                .buttonStyle(.borderedProminent)
                .tint(PocketTheme.danger)
                .disabled(appLock.isLocked)
                .accessibilityIdentifier("meetingRecorder.resumeButton")

                let activeMatchesCurrentServer = recorder.activeSession?.profileID == profile?.id
                Button {
                    HapticsManager.shared.trigger(.medium, isLocked: appLock.isLocked)
                    Task {
                        await recorder.stopRecording(
                            profile: profile,
                            isLocked: appLock.isLocked,
                            autoUpload: activeMatchesCurrentServer
                        )
                    }
                } label: {
                    Label(activeMatchesCurrentServer ? "Finish" : "Finish & Save", systemImage: "checkmark.circle.fill")
                        .font(.subheadline.weight(.semibold))
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 10)
                }
                .buttonStyle(.bordered)
                .tint(PocketTheme.accent)
                .accessibilityIdentifier("meetingRecorder.finishButton")

                Button(role: .destructive) {
                    confirmDiscardActive = true
                } label: {
                    Image(systemName: "trash")
                        .padding(.vertical, 10)
                        .padding(.horizontal, 6)
                }
                .buttonStyle(.bordered)
                .accessibilityLabel("Discard recording")
                .accessibilityIdentifier("meetingRecorder.discardActiveButton")
            } else {
                Button {
                    HapticsManager.shared.trigger(.medium, isLocked: appLock.isLocked)
                    Task {
                        await recorder.startRecording(
                            profile: profile,
                            hostID: selectedHostID,
                            vaultID: selectedVaultID,
                            vaultName: selectedVaultName,
                            title: titleText,
                            destination: destination,
                            triggerFollowUpAgent: triggerFollowUpAgent,
                            followUpWorkspaceID: selectedBotWorkspaceID.isEmpty ? nil : selectedBotWorkspaceID,
                            followUpPrompt: followUpPromptText,
                            isLocked: appLock.isLocked
                        )
                    }
                } label: {
                    HStack(spacing: 8) {
                        if recorder.isRequestingPermission {
                            ProgressView().controlSize(.small).tint(.white)
                        } else {
                            Image(systemName: "record.circle.fill")
                        }
                        Text("Start Meeting Recording")
                            .font(.body.weight(.semibold))
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 12)
                }
                .buttonStyle(.borderedProminent)
                .tint(PocketTheme.danger)
                .disabled(appLock.isLocked || profile == nil || recorder.isRequestingPermission)
                .accessibilityIdentifier("meetingRecorder.startButton")
            }
        }
    }

    // MARK: - Destination & Follow-Up Configuration

    private var configurationSection: some View {
        Section {
            TextField("Title (e.g. Weekly Architecture Sync)", text: $titleText)
                .textInputAutocapitalization(.sentences)
                .accessibilityIdentifier("meetingRecorder.titleField")

            Picker("Save Transcript To", selection: $destination) {
                ForEach(MeetingNotesDestination.allCases, id: \.self) { dest in
                    Label(dest.displayName, systemImage: dest.systemImage).tag(dest)
                }
            }
            .accessibilityIdentifier("meetingRecorder.destinationPicker")

            if profile?.kind == .hub && !hosts.isEmpty {
                Picker("Host", selection: Binding(
                    get: { selectedHostID ?? hosts.first?.id ?? "" },
                    set: { selectedHostID = $0.isEmpty ? nil : $0 }
                )) {
                    ForEach(hosts) { host in
                        Text(host.label).tag(host.id)
                    }
                }
                .accessibilityIdentifier("meetingRecorder.hostPicker")
            }

            if !availableVaults.isEmpty {
                Picker("Notes Vault", selection: Binding(
                    get: { selectedVaultID ?? availableVaults.first?.id ?? "" },
                    set: { selectedVaultID = $0.isEmpty ? nil : $0 }
                )) {
                    ForEach(availableVaults) { vault in
                        Text(vault.name).tag(vault.id)
                    }
                }
                .accessibilityIdentifier("meetingRecorder.vaultPicker")
            } else {
                Text("No cached Notes vault yet — open PocketAgent while online to load your vaults.")
                    .font(.caption)
                    .foregroundStyle(PocketTheme.textDim)
            }

            Toggle(isOn: $triggerFollowUpAgent) {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Summarize & Extract Action Items")
                        .foregroundStyle(PocketTheme.text)
                    Text("Starts a Pocket Agent turn on this vault after upload (never auto-approves edits).")
                        .font(.caption)
                        .foregroundStyle(PocketTheme.textDim)
                }
            }
            .tint(PocketTheme.accent)
            .accessibilityIdentifier("meetingRecorder.followUpToggle")

            if triggerFollowUpAgent {
                if !availableBots.isEmpty {
                    Picker("Pocket Agent", selection: $selectedBotWorkspaceID) {
                        Text("Default Pocket Agent").tag("")
                        ForEach(availableBots) { bot in
                            Text(bot.displayName).tag(bot.workspaceID)
                        }
                    }
                    .accessibilityIdentifier("meetingRecorder.agentPicker")
                }

                TextField("Follow-up prompt", text: $followUpPromptText, axis: .vertical)
                    .lineLimit(2...4)
                    .font(.caption)
                    .accessibilityIdentifier("meetingRecorder.followUpPromptField")
            }
        } header: {
            Text("Notes Auto-Ingest")
        }
    }

    // MARK: - Pending & Failed Recordings

    private var pendingRecordingsSection: some View {
        Section {
            ForEach(pendingSessions) { session in
                pendingSessionRow(session)
            }
        } header: {
            HStack {
                Text("Pending Recordings (\(pendingSessions.count))")
                Spacer()
                if pendingSessions.count > 1 && recorder.uploadingSessionIDs.isEmpty {
                    Button("Upload All") {
                        Task {
                            await recorder.uploadAllPending(for: profile, isLocked: appLock.isLocked)
                        }
                    }
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(PocketTheme.accent)
                    .disabled(appLock.isLocked)
                    .accessibilityIdentifier("meetingRecorder.uploadAllButton")
                }
            }
        }
    }

    private func pendingSessionRow(_ session: MeetingRecordingSession) -> some View {
        let isUploading = recorder.uploadingSessionIDs.contains(session.id)
        let progress = recorder.uploadProgressBySession[session.id]
        let sizeMB = Double(session.totalByteCount) / (1024.0 * 1024.0)

        return VStack(alignment: .leading, spacing: 8) {
            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    Text(session.title)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(PocketTheme.text)
                        .lineLimit(1)

                    Text(
                        "\(MeetingTranscriptStitcher.formatHumanDuration(session.totalDurationSeconds)) · \(session.chunks.count) segment\(session.chunks.count == 1 ? "" : "s") · \(String(format: "%.1f", sizeMB)) MB"
                    )
                    .font(.caption)
                    .foregroundStyle(PocketTheme.textDim)
                }
                Spacer()
                Text(session.destination.displayName)
                    .font(.caption2.weight(.medium))
                    .padding(.horizontal, 7)
                    .padding(.vertical, 3)
                    .background(PocketTheme.background, in: Capsule())
                    .foregroundStyle(PocketTheme.textDim)
            }

            if isUploading {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    if let progress {
                        Text("Transcribing segment \(min(progress.completed + 1, progress.total)) of \(progress.total)…")
                            .font(.caption)
                            .foregroundStyle(PocketTheme.accent)
                    } else {
                        Text("Uploading & ingesting transcript…")
                            .font(.caption)
                            .foregroundStyle(PocketTheme.accent)
                    }
                }
            } else if let error = session.lastError {
                Text(error)
                    .font(.caption)
                    .foregroundStyle(PocketTheme.danger)
                    .lineLimit(3)
            } else if session.transcribedChunkCount > 0 {
                Text("\(session.transcribedChunkCount)/\(session.chunks.count) segments already transcribed — retry resumes from next segment.")
                    .font(.caption)
                    .foregroundStyle(PocketTheme.textDim)
            }

            HStack(spacing: 10) {
                Button {
                    Task {
                        await recorder.uploadSession(
                            id: session.id,
                            profile: profile,
                            isLocked: appLock.isLocked
                        )
                    }
                } label: {
                    Label("Retry", systemImage: "arrow.up.circle.fill")
                        .font(.caption.weight(.semibold))
                }
                .buttonStyle(.borderedProminent)
                .tint(PocketTheme.accent)
                .disabled(isUploading || appLock.isLocked)
                .accessibilityIdentifier("meetingRecorder.retryButton.\(session.id.uuidString)")

                Button {
                    let urls = recorder.exportableChunkURLs(for: session.id, isLocked: appLock.isLocked)
                    if !urls.isEmpty {
                        exportItemURLs = urls
                    }
                } label: {
                    Label("Export Audio", systemImage: "square.and.arrow.up")
                        .font(.caption.weight(.semibold))
                }
                .buttonStyle(.bordered)
                .disabled(isUploading || appLock.isLocked)
                .accessibilityIdentifier("meetingRecorder.exportButton.\(session.id.uuidString)")

                let stitchedLocalTranscript = session.chunks
                    .compactMap { $0.transcriptText?.trimmingCharacters(in: .whitespacesAndNewlines) }
                    .filter { !$0.isEmpty }
                    .joined(separator: "\n\n")
                if summaryManager.shouldShowAction(isLocked: appLock.isLocked),
                   stitchedLocalTranscript.count >= OnDeviceSummaryConfig.minInputChars {
                    Button {
                        guard summaryManager.summarize(
                            rawText: stitchedLocalTranscript,
                            kind: .voiceNote,
                            sourceTitle: session.title,
                            isLocked: appLock.isLocked
                        ) else { return }
                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                        showingSummarySheet = true
                    } label: {
                        Label("Summarize", systemImage: "sparkles")
                            .font(.caption.weight(.semibold))
                    }
                    .buttonStyle(.bordered)
                    .tint(PocketTheme.accent)
                    .disabled(isUploading || appLock.isLocked)
                    .accessibilityIdentifier("meetingRecorder.summarizeButton.\(session.id.uuidString)")
                }

                Spacer()

                Button(role: .destructive) {
                    confirmDeleteSession = session
                } label: {
                    Image(systemName: "trash")
                        .font(.caption)
                }
                .buttonStyle(.bordered)
                .disabled(isUploading || appLock.isLocked)
                .accessibilityLabel("Delete \(session.title)")
                .accessibilityIdentifier("meetingRecorder.deleteButton.\(session.id.uuidString)")
            }
        }
        .padding(.vertical, 4)
    }

    // MARK: - Detached Recordings (Previous / Removed Servers)

    private var detachedRecordingsSection: some View {
        Section {
            ForEach(detachedSessions) { session in
                detachedSessionRow(session)
            }
        } header: {
            Text("Previous Server Recordings (\(detachedSessions.count))")
        } footer: {
            Text("These recordings belong to a removed server or a server whose URL origin changed. They are never uploaded to a different server — export the audio or delete explicitly.")
        }
    }

    private func detachedSessionRow(_ session: MeetingRecordingSession) -> some View {
        let sizeMB = Double(session.totalByteCount) / (1024.0 * 1024.0)
        let originLabel = session.serverLabel ?? session.originSerialized ?? "Previous server"

        return VStack(alignment: .leading, spacing: 8) {
            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    Text(session.title)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(PocketTheme.text)
                        .lineLimit(1)

                    Text(
                        "\(MeetingTranscriptStitcher.formatHumanDuration(session.totalDurationSeconds)) · \(session.chunks.count) segment\(session.chunks.count == 1 ? "" : "s") · \(String(format: "%.1f", sizeMB)) MB"
                    )
                    .font(.caption)
                    .foregroundStyle(PocketTheme.textDim)
                }
                Spacer()
                Text(originLabel)
                    .font(.caption2.weight(.medium))
                    .padding(.horizontal, 7)
                    .padding(.vertical, 3)
                    .background(PocketTheme.warn.opacity(0.15), in: Capsule())
                    .foregroundStyle(PocketTheme.warn)
                    .lineLimit(1)
            }

            if let reason = session.detachedFromServerReason {
                Text(reason)
                    .font(.caption)
                    .foregroundStyle(PocketTheme.textDim)
                    .fixedSize(horizontal: false, vertical: true)
            }

            HStack(spacing: 10) {
                Button {
                    let urls = recorder.exportableChunkURLs(for: session.id, isLocked: appLock.isLocked)
                    if !urls.isEmpty {
                        exportItemURLs = urls
                    }
                } label: {
                    Label("Export Audio", systemImage: "square.and.arrow.up")
                        .font(.caption.weight(.semibold))
                }
                .buttonStyle(.bordered)
                .disabled(appLock.isLocked)
                .accessibilityIdentifier("meetingRecorder.detachedExportButton.\(session.id.uuidString)")

                Spacer()

                Button(role: .destructive) {
                    confirmDeleteSession = session
                } label: {
                    Label("Discard", systemImage: "trash")
                        .font(.caption.weight(.semibold))
                }
                .buttonStyle(.bordered)
                .disabled(appLock.isLocked)
                .accessibilityIdentifier("meetingRecorder.detachedDeleteButton.\(session.id.uuidString)")
            }
        }
        .padding(.vertical, 4)
    }

    // MARK: - Privacy Disclosure

    private var privacyFooterSection: some View {
        Section {
            Text(
                "Audio segments are written sequentially in app-private storage with iOS Data Protection (completeUnlessOpen), excluded from iCloud backup and Spotlight, and deleted immediately once server upload is confirmed or when you delete a recording."
            )
            .font(.caption)
            .foregroundStyle(PocketTheme.textDim)
        }
    }

    // MARK: - Metadata Loading

    private func loadDestinationMetadata() {
        guard let profile else { return }
        let coordinator = SharedContainerCoordinator.shared
        let hints = coordinator.hintsStore.load(forProfileID: profile.id)
        let entitySnapshot = coordinator.entityCacheStore.load(forProfileID: profile.id)

        if profile.kind == .hub {
            if let entityHosts = entitySnapshot?.hosts, !entityHosts.isEmpty {
                hosts = entityHosts.map {
                    SharedHostHint(id: $0.id, label: $0.displayName, isDefault: $0.isDefault, enabled: true)
                }
            } else {
                hosts = hints?.hosts.filter(\.enabled) ?? []
            }
            selectedHostID = initialHostID
                ?? hints?.lastHostID
                ?? hosts.first(where: \.isDefault)?.id
                ?? hosts.first?.id
        } else {
            hosts = []
            selectedHostID = nil
        }

        var vaultMap = hints?.vaultsByHost ?? [:]
        if let cachedVaults = entitySnapshot?.vaults, !cachedVaults.isEmpty {
            let grouped = Dictionary(grouping: cachedVaults) { $0.hostID ?? SharedCaptureHints.defaultHostKey }
            for (key, records) in grouped {
                vaultMap[key] = records.map { SharedVaultHint(id: $0.vaultID, name: $0.displayName) }
            }
        }
        vaultsByHost = vaultMap

        if let cachedBots = entitySnapshot?.bots {
            botsByHost = Dictionary(grouping: cachedBots) { $0.hostID ?? SharedCaptureHints.defaultHostKey }
        } else {
            botsByHost = [:]
        }

        let vaultsForSelected = availableVaults
        if let lastVault = hints?.lastVaultID,
           vaultsForSelected.contains(where: { $0.id == lastVault }) {
            selectedVaultID = lastVault
        } else {
            selectedVaultID = vaultsForSelected.first?.id
        }

        selectedBotWorkspaceID = availableBots.first(where: \.isDefault)?.workspaceID ?? ""
    }
}

/// Presents `UIActivityViewController` to export local audio chunks (`.caf` / legacy `.m4a`) on iPhone & iPad.
private struct MeetingAudioExportSheet: UIViewControllerRepresentable {
    let urls: [URL]

    func makeUIViewController(context: Context) -> UIActivityViewController {
        let controller = UIActivityViewController(activityItems: urls, applicationActivities: nil)
        return controller
    }

    func updateUIViewController(_ uiViewController: UIActivityViewController, context: Context) {}
}
#endif
