#if os(macOS)
import AppKit
import Foundation
import PocketAgentCore
import SwiftUI

/// Native macOS sheet for crash-safe long-form Meeting & Lecture recording,
/// Notes auto-ingest configuration, and pending-recordings management (Retry /
/// Export Audio / Delete) (PA-425, mirrors iOS PA-363 `MeetingRecorderView`).
///
/// Security & privacy invariants:
/// - Strictly gated by `AppLockPolicy` (cannot be opened, started, exported, or
///   uploaded while App Lock is active; already-running recordings continue safely
///   in the background while locked without exposing transcript text).
/// - Audio segments live strictly in app-private storage (`0600`/`0700` POSIX permissions
///   + `isExcludedFromBackup = true`) and are deleted immediately on confirmed Notes save
///   or explicit user discard.
/// - Optional Pocket Agent follow-up is strictly opt-in and never auto-approves edits.
public struct MacMeetingRecorderView: View {
    @ObservedObject public var appState: MacAppState
    @ObservedObject public var recorder: MacLongFormAudioRecorder
    @ObservedObject private var audioCoordinator = MacAudioCoordinator.shared

    public let profile: ServerProfile?
    public let request: MacMeetingRecorderOpenRequest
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
    @State private var isLoadingMetadata = false

    @State private var confirmDiscardActive = false
    @State private var confirmDeleteSession: MeetingRecordingSession?
    @State private var exportStatusMessage: String?

    public init(
        appState: MacAppState,
        recorder: MacLongFormAudioRecorder = .shared,
        profile: ServerProfile?,
        request: MacMeetingRecorderOpenRequest = MacMeetingRecorderOpenRequest(),
        onDismiss: @escaping () -> Void
    ) {
        self.appState = appState
        self.recorder = recorder
        self.profile = profile
        self.request = request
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
        availableVaults.first(where: { $0.id == selectedVaultID })?.name ?? request.vaultName
    }

    public var body: some View {
        VStack(spacing: 0) {
            headerBar
            Divider()

            if appState.isLocked || !AppLockPolicy.allowsMeetingRecorderPresentation(isLocked: appState.isLocked) {
                VStack(spacing: 8) {
                    Image(systemName: "lock.fill")
                        .font(.title2)
                        .foregroundStyle(.secondary)
                    Text("Unlock PocketAgent to manage meeting recordings.")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                Form {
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
                .formStyle(.grouped)
            }
        }
        .frame(minWidth: 560, idealWidth: 620, minHeight: 540, idealHeight: 650)
        .onAppear {
            guard !appState.isLocked else {
                onDismiss()
                return
            }
            loadCachedDestinationMetadata()
            Task { @MainActor in
                await refreshLiveMetadata()
            }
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
        .onChange(of: appState.isLocked) { _, locked in
            if locked {
                confirmDiscardActive = false
                confirmDeleteSession = nil
                exportStatusMessage = nil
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
                get: { confirmDeleteSession != nil && !appState.isLocked },
                set: { if !$0 { confirmDeleteSession = nil } }
            )
        ) {
            Button("Cancel", role: .cancel) {
                confirmDeleteSession = nil
            }
            Button("Delete Audio", role: .destructive) {
                if let target = confirmDeleteSession {
                    recorder.discardPendingSession(id: target.id, isLocked: appState.isLocked)
                }
                confirmDeleteSession = nil
            }
        } message: {
            Text("All local audio segments for \"\(confirmDeleteSession?.title ?? "this recording")\" will be deleted immediately.")
        }
        .accessibilityIdentifier("macMeetingRecorder.sheet")
    }

    // MARK: - Header

    private var headerBar: some View {
        HStack(spacing: 10) {
            Image(systemName: recorder.isRecording ? "record.circle.fill" : "waveform.badge.mic")
                .font(.title3)
                .foregroundStyle(recorder.isRecording ? .red : .accentColor)

            VStack(alignment: .leading, spacing: 2) {
                Text("Meeting Recorder")
                    .font(.headline)
                HStack(spacing: 6) {
                    Label(
                        audioCoordinator.currentInputDeviceName ?? "Default Microphone",
                        systemImage: recorder.isRecording ? "mic.fill" : "mic"
                    )
                    .font(.caption)
                    .foregroundStyle(recorder.isRecording ? .red : .secondary)
                    .lineLimit(1)
                    if let profile {
                        Text("· \(profile.name)")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                }
            }

            Spacer()

            if isLoadingMetadata {
                ProgressView()
                    .controlSize(.small)
            }

            Button("Done", action: onDismiss)
                .keyboardShortcut(.escape, modifiers: [])
                .accessibilityIdentifier("macMeetingRecorder.doneButton")
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
    }

    // MARK: - Active Recorder Panel

    private var activeRecorderSection: some View {
        Section("Crash-Safe Audio Capture") {
            VStack(spacing: 12) {
                HStack {
                    statusPill
                    Spacer()
                    Text("Segment \(recorder.activeChunkIndex + 1) · 5m CAF chunks")
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(.secondary)
                }

                Text(recorder.formattedElapsedTotal)
                    .font(.system(size: 40, weight: .semibold, design: .monospaced))
                    .monospacedDigit()
                    .accessibilityIdentifier("macMeetingRecorder.elapsedTimer")

                waveformView
                    .frame(height: 36)

                if let active = recorder.activeSession {
                    Text(active.title)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                    if let currentProfileID = profile?.id, active.profileID != currentProfileID {
                        Text("Started on another server — stopping saves segments locally until you switch back.")
                            .font(.caption)
                            .foregroundStyle(.orange)
                            .multilineTextAlignment(.center)
                    }
                }

                controlButtonsRow

                if let exportMsg = exportStatusMessage {
                    Text(exportMsg)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                }

                if let status = recorder.lastStatusMessage {
                    Text(status)
                        .font(.caption)
                        .foregroundStyle(.green)
                        .multilineTextAlignment(.center)
                        .accessibilityIdentifier("macMeetingRecorder.statusMessage")
                }

                if let error = recorder.lastErrorMessage {
                    Text(error)
                        .font(.caption)
                        .foregroundStyle(.red)
                        .multilineTextAlignment(.center)
                        .accessibilityIdentifier("macMeetingRecorder.errorMessage")
                }
            }
            .padding(.vertical, 6)
        }
    }

    private var statusPill: some View {
        let (label, color): (String, Color) = {
            if recorder.isRecording {
                return ("Recording (Lock-Safe)", .red)
            }
            if recorder.isPausedByInterruption {
                return ("Paused — Mac Sleep", .orange)
            }
            if recorder.isPaused {
                return ("Paused", .orange)
            }
            return ("Ready · Max 120 min / 128 MB", .secondary)
        }()
        return HStack(spacing: 6) {
            Circle()
                .fill(color)
                .frame(width: 8, height: 8)
            Text(label)
                .font(.caption.weight(.semibold))
                .foregroundStyle(color)
        }
        .accessibilityIdentifier("macMeetingRecorder.statusPill")
    }

    private var waveformView: some View {
        HStack(alignment: .center, spacing: 3) {
            ForEach(Array(recorder.meterSamples.enumerated()), id: \.offset) { _, level in
                Capsule()
                    .fill(recorder.isRecording ? Color.red.opacity(0.85) : Color.secondary.opacity(0.28))
                    .frame(width: 6, height: max(5, CGFloat(level) * 34))
            }
        }
        .frame(maxWidth: .infinity)
        .accessibilityHidden(true)
    }

    private var controlButtonsRow: some View {
        HStack(spacing: 10) {
            if recorder.isRecording {
                Button {
                    recorder.pauseRecording()
                } label: {
                    Label("Pause", systemImage: "pause.fill")
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.bordered)
                .tint(.orange)
                .controlSize(.large)
                .accessibilityIdentifier("macMeetingRecorder.pauseButton")

                let activeMatchesCurrentServer = recorder.activeSession?.profileID == profile?.id
                Button {
                    Task { @MainActor in
                        await recorder.stopRecording(
                            profile: profile,
                            isLocked: appState.isLocked,
                            autoUpload: activeMatchesCurrentServer
                        )
                    }
                } label: {
                    Label(activeMatchesCurrentServer ? "Stop & Ingest" : "Stop & Save", systemImage: "stop.fill")
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.large)
                .accessibilityIdentifier("macMeetingRecorder.stopButton")
            } else if recorder.isPaused {
                Button {
                    recorder.resumeRecording(isLocked: appState.isLocked)
                } label: {
                    Label("Resume", systemImage: "mic.fill")
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .tint(.red)
                .controlSize(.large)
                .disabled(appState.isLocked)
                .accessibilityIdentifier("macMeetingRecorder.resumeButton")

                let activeMatchesCurrentServer = recorder.activeSession?.profileID == profile?.id
                Button {
                    Task { @MainActor in
                        await recorder.stopRecording(
                            profile: profile,
                            isLocked: appState.isLocked,
                            autoUpload: activeMatchesCurrentServer
                        )
                    }
                } label: {
                    Label(activeMatchesCurrentServer ? "Finish & Ingest" : "Finish & Save", systemImage: "checkmark.circle.fill")
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.bordered)
                .controlSize(.large)
                .accessibilityIdentifier("macMeetingRecorder.finishButton")

                Button(role: .destructive) {
                    confirmDiscardActive = true
                } label: {
                    Image(systemName: "trash")
                }
                .buttonStyle(.bordered)
                .controlSize(.large)
                .help("Discard active recording and delete audio")
                .accessibilityLabel("Discard recording")
                .accessibilityIdentifier("macMeetingRecorder.discardActiveButton")
            } else {
                Button {
                    Task { @MainActor in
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
                            isLocked: appState.isLocked
                        )
                    }
                } label: {
                    HStack(spacing: 8) {
                        if recorder.isRequestingPermission {
                            ProgressView().controlSize(.small)
                        } else {
                            Image(systemName: "record.circle.fill")
                        }
                        Text("Start Meeting Recording")
                            .fontWeight(.semibold)
                    }
                    .frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .tint(.red)
                .controlSize(.large)
                .disabled(appState.isLocked || profile == nil || recorder.isRequestingPermission)
                .accessibilityIdentifier("macMeetingRecorder.startButton")
            }
        }
    }

    // MARK: - Destination & Follow-Up Configuration

    private var configurationSection: some View {
        Section("Notes Auto-Ingest") {
            TextField("Title (e.g. Weekly Architecture Sync)", text: $titleText)
                .accessibilityIdentifier("macMeetingRecorder.titleField")

            Picker("Save Transcript To", selection: $destination) {
                ForEach(MeetingNotesDestination.allCases, id: \.self) { dest in
                    Label(dest.displayName, systemImage: dest.systemImage).tag(dest)
                }
            }
            .accessibilityIdentifier("macMeetingRecorder.destinationPicker")

            if profile?.kind == .hub && !hosts.isEmpty {
                Picker("Host", selection: Binding(
                    get: { selectedHostID ?? hosts.first?.id ?? "" },
                    set: { selectedHostID = $0.isEmpty ? nil : $0 }
                )) {
                    ForEach(hosts) { host in
                        Text(host.label).tag(host.id)
                    }
                }
                .accessibilityIdentifier("macMeetingRecorder.hostPicker")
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
                .accessibilityIdentifier("macMeetingRecorder.vaultPicker")
            } else {
                Text("No Notes vault loaded yet — recordings will stage safely and resolve your default vault on upload.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            Toggle(isOn: $triggerFollowUpAgent) {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Summarize & Extract Action Items")
                    Text("Starts a Pocket Agent turn on this vault after upload (never auto-approves edits).")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
            .accessibilityIdentifier("macMeetingRecorder.followUpToggle")

            if triggerFollowUpAgent {
                if !availableBots.isEmpty {
                    Picker("Pocket Agent", selection: $selectedBotWorkspaceID) {
                        Text("Default Pocket Agent").tag("")
                        ForEach(availableBots) { bot in
                            Text(bot.displayName).tag(bot.workspaceID)
                        }
                    }
                    .accessibilityIdentifier("macMeetingRecorder.agentPicker")
                }

                TextField("Follow-up prompt", text: $followUpPromptText, axis: .vertical)
                    .lineLimit(2...4)
                    .font(.caption)
                    .accessibilityIdentifier("macMeetingRecorder.followUpPromptField")
            }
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
                        Task { @MainActor in
                            await recorder.uploadAllPending(for: profile, isLocked: appState.isLocked)
                        }
                    }
                    .controlSize(.small)
                    .disabled(appState.isLocked)
                    .accessibilityIdentifier("macMeetingRecorder.uploadAllButton")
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
                        .lineLimit(1)
                    Text(
                        "\(MeetingTranscriptStitcher.formatHumanDuration(session.totalDurationSeconds)) · \(session.chunks.count) segment\(session.chunks.count == 1 ? "" : "s") · \(String(format: "%.1f", sizeMB)) MB"
                    )
                    .font(.caption)
                    .foregroundStyle(.secondary)
                }
                Spacer()
                Text(session.destination.displayName)
                    .font(.caption2.weight(.medium))
                    .padding(.horizontal, 7)
                    .padding(.vertical, 3)
                    .background(.quaternary, in: Capsule())
                    .foregroundStyle(.secondary)
            }

            if isUploading {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    if let progress {
                        Text("Transcribing segment \(min(progress.completed + 1, progress.total)) of \(progress.total)…")
                            .font(.caption)
                            .foregroundStyle(Color.accentColor)
                    } else {
                        Text("Uploading & ingesting transcript…")
                            .font(.caption)
                            .foregroundStyle(Color.accentColor)
                    }
                }
            } else if let error = session.lastError {
                Text(error)
                    .font(.caption)
                    .foregroundStyle(.red)
                    .lineLimit(3)
            } else if session.transcribedChunkCount > 0 {
                Text("\(session.transcribedChunkCount)/\(session.chunks.count) segments already transcribed — retry resumes from next segment.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            HStack(spacing: 8) {
                Button {
                    Task { @MainActor in
                        await recorder.uploadSession(
                            id: session.id,
                            profile: profile,
                            isLocked: appState.isLocked
                        )
                    }
                } label: {
                    Label("Retry Upload", systemImage: "arrow.up.circle.fill")
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
                .disabled(isUploading || appState.isLocked)
                .accessibilityIdentifier("macMeetingRecorder.retryButton.\(session.id.uuidString)")

                Button {
                    exportAudio(for: session)
                } label: {
                    Label("Export Audio…", systemImage: "square.and.arrow.up")
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(isUploading || appState.isLocked)
                .accessibilityIdentifier("macMeetingRecorder.exportButton.\(session.id.uuidString)")

                Spacer()

                Button(role: .destructive) {
                    confirmDeleteSession = session
                } label: {
                    Image(systemName: "trash")
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(isUploading || appState.isLocked)
                .help("Delete local audio segments")
                .accessibilityLabel("Delete \(session.title)")
                .accessibilityIdentifier("macMeetingRecorder.deleteButton.\(session.id.uuidString)")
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
                .font(.caption)
                .foregroundStyle(.secondary)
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
                        .lineLimit(1)
                    Text(
                        "\(MeetingTranscriptStitcher.formatHumanDuration(session.totalDurationSeconds)) · \(session.chunks.count) segment\(session.chunks.count == 1 ? "" : "s") · \(String(format: "%.1f", sizeMB)) MB"
                    )
                    .font(.caption)
                    .foregroundStyle(.secondary)
                }
                Spacer()
                Text(originLabel)
                    .font(.caption2.weight(.medium))
                    .padding(.horizontal, 7)
                    .padding(.vertical, 3)
                    .background(Color.orange.opacity(0.15), in: Capsule())
                    .foregroundStyle(.orange)
                    .lineLimit(1)
            }

            if let reason = session.detachedFromServerReason {
                Text(reason)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }

            HStack(spacing: 8) {
                Button {
                    exportAudio(for: session)
                } label: {
                    Label("Export Audio…", systemImage: "square.and.arrow.up")
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(appState.isLocked)
                .accessibilityIdentifier("macMeetingRecorder.detachedExportButton.\(session.id.uuidString)")

                Spacer()

                Button(role: .destructive) {
                    confirmDeleteSession = session
                } label: {
                    Label("Discard", systemImage: "trash")
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(appState.isLocked)
                .accessibilityIdentifier("macMeetingRecorder.detachedDeleteButton.\(session.id.uuidString)")
            }
        }
        .padding(.vertical, 4)
    }

    // MARK: - Privacy Footer

    private var privacyFooterSection: some View {
        Section {
            Text(
                "Audio segments are written sequentially in app-private storage with 0600/0700 POSIX permissions, excluded from Time Machine and iCloud backups, and deleted immediately once server upload is confirmed or when you discard a recording. Already-running recordings continue safely across App Lock and display sleep while re-checking App Lock before every upload step."
            )
            .font(.caption)
            .foregroundStyle(.secondary)
        }
    }

    // MARK: - Export Audio (macOS NSOpenPanel Folder Copy)

    private func exportAudio(for session: MeetingRecordingSession) {
        guard !appState.isLocked else { return }
        let urls = recorder.exportableChunkURLs(for: session.id, isLocked: appState.isLocked)
        guard !urls.isEmpty else {
            exportStatusMessage = "No local audio segments found to export."
            return
        }

        let panel = NSOpenPanel()
        panel.title = "Export Meeting Audio Segments"
        panel.message = "Choose a folder to copy \(urls.count) audio segment\(urls.count == 1 ? "" : "s") for \"\(session.title)\"."
        panel.prompt = "Export"
        panel.canChooseFiles = false
        panel.canChooseDirectories = true
        panel.canCreateDirectories = true
        panel.allowsMultipleSelection = false

        guard panel.runModal() == .OK, let destFolder = panel.url else { return }

        let safeBase = FilenameSanitizer.sanitize(session.title, fallback: "meeting")
        var exported: [URL] = []
        let fm = FileManager.default
        for (idx, src) in urls.enumerated() {
            let ext = src.pathExtension.isEmpty ? MeetingRecorderLimits.fileExtension : src.pathExtension
            let destName = urls.count == 1
                ? "\(safeBase).\(ext)"
                : "\(safeBase)-part-\(String(format: "%02d", idx + 1)).\(ext)"
            var destURL = destFolder.appendingPathComponent(destName, isDirectory: false)
            if fm.fileExists(atPath: destURL.path) {
                let suffix = String(UUID().uuidString.lowercased().prefix(6))
                destURL = destFolder.appendingPathComponent("\(safeBase)-\(idx + 1)-\(suffix).\(ext)", isDirectory: false)
            }
            do {
                try fm.copyItem(at: src, to: destURL)
                exported.append(destURL)
            } catch {
                exportStatusMessage = "Export failed: \(error.localizedDescription)"
                return
            }
        }
        if !exported.isEmpty {
            exportStatusMessage = "Exported \(exported.count) segment\(exported.count == 1 ? "" : "s") to \(destFolder.lastPathComponent)."
            NSWorkspace.shared.activateFileViewerSelecting(exported)
        }
    }

    // MARK: - Metadata Loading (Hints + Live Entity Refresh)

    private func loadCachedDestinationMetadata() {
        guard let profile else { return }
        let hints = appState.hintsStore.load(forProfileID: profile.id)
        let entitySnapshot = appState.entityCacheStore.load(forProfileID: profile.id)

        if profile.kind == .hub {
            if let entityHosts = entitySnapshot?.hosts, !entityHosts.isEmpty {
                hosts = entityHosts.map {
                    SharedHostHint(id: $0.id, label: $0.displayName, isDefault: $0.isDefault, enabled: true)
                }
            } else {
                hosts = hints?.hosts.filter(\.enabled) ?? []
            }
            selectedHostID = request.hostID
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
        if let reqVault = request.vaultID,
           vaultsForSelected.contains(where: { $0.id == reqVault }) {
            selectedVaultID = reqVault
        } else if let lastVault = hints?.lastVaultID,
                  vaultsForSelected.contains(where: { $0.id == lastVault }) {
            selectedVaultID = lastVault
        } else {
            selectedVaultID = vaultsForSelected.first?.id
        }

        selectedBotWorkspaceID = availableBots.first(where: \.isDefault)?.workspaceID ?? ""
    }

    private func refreshLiveMetadata() async {
        guard let profile, !appState.isLocked else { return }
        isLoadingMetadata = true
        defer { isLoadingMetadata = false }
        await appState.refreshCaptureHints(for: profile)
        await appState.refreshEntityCache(for: profile)
        guard !appState.isLocked else { return }
        loadCachedDestinationMetadata()
    }
}
#endif
