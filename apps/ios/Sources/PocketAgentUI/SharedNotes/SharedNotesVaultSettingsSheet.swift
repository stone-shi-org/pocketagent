import Foundation
import PocketAgentCore
import SwiftUI

// MARK: - Vault Settings Sheet (General, Embeddings, Sync, Knowledge — PA-459)

/// Cross-platform Vault Settings sheet backed by `GET/PATCH .../vaults/:id` and
/// `GET/PATCH .../config`.
///
/// Safety invariants:
/// - **Never silently enables auto-approve**: the `autoApproveEdits` toggle is clearly
///   badged in **orange**, carries a permanent standing disclosure, and requires an
///   explicit confirmation alert before turning ON.
/// - **Embeddings disclosure**: switching index mode to `embeddings` requires explicit
///   confirmation because note chunks are sent to the configured embedding provider.
/// - **Read-only `.pocketagent-notes/vault.json`**: strictly disables Knowledge writes
///   when `vaultConfig.readOnly == true` (malformed or newer schema version).
/// - **Strictly memory-only cache**: clears immediately on dismiss, App Lock, logout,
///   server switch, URL edit, or server deletion.
public struct SharedNotesVaultSettingsSheet: View {
    @ObservedObject public var tier2Store: NativeNotesTier2Store
    @ObservedObject public var notesStore: NativeNotesBrowserStore
    public let profile: ServerProfile
    public let vaultID: String
    public let vaultName: String
    public let hostID: String?
    public let isLocked: Bool
    public let onDismiss: () -> Void

    @State private var nameDraft: String = ""
    @State private var inboxDraft: String = ""
    @State private var staleDaysDraft: String = "90"
    @State private var foldersDraft = NativeVaultKnowledgeFolders.defaults
    @State private var hydratedDrafts = false

    @State private var confirmingEnableAutoApprove = false
    @State private var confirmingEnableEmbeddings = false

    private static let syncIntervalOptions: [(seconds: Int, label: String)] = [
        (0, "Manual only"),
        (60, "Every 1 min"),
        (300, "Every 5 min"),
        (900, "Every 15 min"),
        (3600, "Every 1 hour"),
    ]

    public init(
        tier2Store: NativeNotesTier2Store,
        notesStore: NativeNotesBrowserStore,
        profile: ServerProfile,
        vaultID: String,
        vaultName: String,
        hostID: String?,
        isLocked: Bool,
        onDismiss: @escaping () -> Void
    ) {
        self.tier2Store = tier2Store
        self.notesStore = notesStore
        self.profile = profile
        self.vaultID = vaultID
        self.vaultName = vaultName
        self.hostID = hostID
        self.isLocked = isLocked
        self.onDismiss = onDismiss
    }

    private var minTouch: CGFloat { NotesPlatform.isMac ? 28 : 44 }

    public var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
                Image(systemName: "gearshape.fill")
                    .foregroundStyle(NotesPlatformColor.accent)
                VStack(alignment: .leading, spacing: 2) {
                    Text("Vault Settings")
                        .font(.headline)
                        .foregroundStyle(NotesPlatformColor.text)
                    Text(tier2Store.vaultDetail?.name ?? vaultName)
                        .font(.caption)
                        .foregroundStyle(NotesPlatformColor.textDim)
                }
                Spacer()
                Button {
                    tier2Store.clearSettingsCache()
                    onDismiss()
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .font(.title3)
                        .foregroundStyle(NotesPlatformColor.textDim)
                        .frame(minWidth: minTouch, minHeight: minTouch)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Close vault settings")
            }

            if let err = tier2Store.settingsErrorMessage {
                SharedNotesBannerCard(
                    icon: "exclamationmark.circle.fill",
                    tint: NotesPlatformColor.danger,
                    message: err,
                    identifier: "\(NotesPlatform.accessibilityPrefix).settings.error"
                )
            } else if let status = tier2Store.settingsStatusMessage {
                SharedNotesBannerCard(
                    icon: "checkmark.circle.fill",
                    tint: NotesPlatformColor.ok,
                    message: status,
                    identifier: "\(NotesPlatform.accessibilityPrefix).settings.status"
                )
            }

            if tier2Store.isLoadingSettings && tier2Store.vaultDetail == nil {
                VStack(spacing: 10) {
                    ProgressView()
                    Text("Loading vault settings…")
                        .font(.subheadline)
                        .foregroundStyle(NotesPlatformColor.textDim)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ScrollView {
                    VStack(alignment: .leading, spacing: 16) {
                        if let detail = tier2Store.vaultDetail {
                            generalSection(detail)
                            embeddingsSection(detail)
                            syncSection(detail)
                        }
                        if let config = tier2Store.vaultConfig {
                            knowledgeSection(config)
                        }
                    }
                    .padding(.bottom, 12)
                }
            }
        }
        .padding(16)
        .frame(minWidth: NotesPlatform.isMac ? 500 : nil, minHeight: NotesPlatform.isMac ? 480 : nil)
        .background(NotesPlatformColor.background)
        .task {
            if !isLocked {
                await tier2Store.loadVaultSettings(profile: profile, vaultID: vaultID, hostID: hostID)
                hydrateDrafts()
            }
        }
        .onChange(of: tier2Store.vaultDetail) { _, _ in
            if !hydratedDrafts { hydrateDrafts() }
        }
        .onDisappear {
            tier2Store.clearSettingsCache()
        }
        .onChange(of: isLocked) { _, locked in
            if locked {
                tier2Store.clearSettingsCache()
                onDismiss()
            }
        }
        .alert("Enable Auto-Approve Edits?", isPresented: $confirmingEnableAutoApprove) {
            Button("Enable Auto-Approve", role: .destructive) {
                Task {
                    await tier2Store.patchVaultSettings(
                        profile: profile,
                        vaultID: vaultID,
                        hostID: hostID,
                        patch: NativeVaultSettingsPatch(autoApproveEdits: true),
                        explicitAutoApproveConfirmation: true,
                        successMessage: "Auto-approve edits enabled for this vault."
                    )
                }
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Enabling Auto-Approve lets Vault AI agents edit Markdown files inside this vault without asking per-edit approval. Destructive shell commands still require approval.")
        }
        .alert("Enable Semantic Embeddings?", isPresented: $confirmingEnableEmbeddings) {
            Button("Enable Embeddings") {
                Task {
                    await tier2Store.patchVaultSettings(
                        profile: profile,
                        vaultID: vaultID,
                        hostID: hostID,
                        patch: NativeVaultSettingsPatch(indexMode: .embeddings),
                        successMessage: "Semantic embeddings enabled."
                    )
                }
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Semantic Embeddings sends note text chunks to your server's configured embedding model provider for vector search.")
        }
        .accessibilityIdentifier("\(NotesPlatform.accessibilityPrefix).vaultSettingsSheet")
    }

    private func hydrateDrafts() {
        if let detail = tier2Store.vaultDetail {
            nameDraft = detail.name
            inboxDraft = detail.inboxDir
        }
        if let config = tier2Store.vaultConfig {
            staleDaysDraft = "\(config.knowledgeStaleDays)"
            foldersDraft = config.knowledgeFolders
        }
        hydratedDrafts = tier2Store.vaultDetail != nil || tier2Store.vaultConfig != nil
    }

    private func sectionCard<Content: View>(
        title: String,
        icon: String,
        @ViewBuilder content: () -> Content
    ) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                Image(systemName: icon)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(NotesPlatformColor.accent)
                Text(title)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(NotesPlatformColor.text)
            }
            content()
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(NotesPlatformColor.elevated, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    }

    // MARK: - 1. General (with Orange-Badged Auto-Approve Toggle)

    private func generalSection(_ detail: NativeVaultSettingsDetail) -> some View {
        sectionCard(title: "General", icon: "folder.badge.gearshape") {
            VStack(alignment: .leading, spacing: 8) {
                Text("Vault Name")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(NotesPlatformColor.textDim)
                HStack(spacing: 8) {
                    TextField("Vault label", text: $nameDraft)
                        .textFieldStyle(.roundedBorder)
                    Button("Save") {
                        let trimmed = nameDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                        guard !trimmed.isEmpty else { return }
                        Task {
                            await tier2Store.patchVaultSettings(
                                profile: profile,
                                vaultID: vaultID,
                                hostID: hostID,
                                patch: NativeVaultSettingsPatch(name: trimmed),
                                successMessage: "Vault label updated."
                            )
                        }
                    }
                    .buttonStyle(.bordered)
                    .disabled(tier2Store.isSavingSettings || nameDraft.trimmingCharacters(in: .whitespacesAndNewlines) == detail.name)
                    .frame(minHeight: minTouch)
                }

                Text("Inbox Folder")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(NotesPlatformColor.textDim)
                HStack(spacing: 8) {
                    TextField("Inbox", text: $inboxDraft)
                        .textFieldStyle(.roundedBorder)
                        .notesNoAutocapitalization()
                    Button("Save") {
                        let trimmed = inboxDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                        guard !trimmed.isEmpty else { return }
                        Task {
                            await tier2Store.patchVaultSettings(
                                profile: profile,
                                vaultID: vaultID,
                                hostID: hostID,
                                patch: NativeVaultSettingsPatch(inboxDir: trimmed),
                                successMessage: "Inbox folder updated."
                            )
                        }
                    }
                    .buttonStyle(.bordered)
                    .disabled(tier2Store.isSavingSettings || inboxDraft.trimmingCharacters(in: .whitespacesAndNewlines) == detail.inboxDir)
                    .frame(minHeight: minTouch)
                }

                Divider()

                // Auto-Approve toggle — strictly badged in ORANGE, never silently enabled!
                VStack(alignment: .leading, spacing: 6) {
                    HStack(spacing: 8) {
                        HStack(spacing: 4) {
                            Image(systemName: "exclamationmark.shield.fill")
                                .font(.caption)
                            Text("Auto-approve")
                                .font(.caption2.weight(.bold))
                        }
                        .foregroundStyle(Color.orange)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(Color.orange.opacity(0.16), in: Capsule())
                        .accessibilityIdentifier("\(NotesPlatform.accessibilityPrefix).settings.autoApproveOrangeBadge")

                        Toggle("Auto-approve vault edits", isOn: Binding(
                            get: { detail.autoApproveEdits },
                            set: { nextValue in
                                if nextValue {
                                    confirmingEnableAutoApprove = true
                                } else {
                                    Task {
                                        await tier2Store.patchVaultSettings(
                                            profile: profile,
                                            vaultID: vaultID,
                                            hostID: hostID,
                                            patch: NativeVaultSettingsPatch(autoApproveEdits: false),
                                            successMessage: "Auto-approve edits disabled."
                                        )
                                    }
                                }
                            }
                        ))
                        .tint(.orange)
                        .disabled(tier2Store.isSavingSettings || isLocked)
                        .accessibilityIdentifier("\(NotesPlatform.accessibilityPrefix).settings.autoApproveToggle")
                    }
                    Text(detail.autoApproveEdits
                         ? "Active: Vault AI agents can write Markdown files in this vault without per-edit approval prompts."
                         : "Off (recommended): Every agent edit inside this vault requires explicit approval.")
                        .font(.caption2)
                        .foregroundStyle(detail.autoApproveEdits ? Color.orange : NotesPlatformColor.textDim)
                }
                .padding(8)
                .background(
                    (detail.autoApproveEdits ? Color.orange.opacity(0.10) : NotesPlatformColor.background),
                    in: RoundedRectangle(cornerRadius: 8, style: .continuous)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .stroke(Color.orange.opacity(detail.autoApproveEdits ? 0.55 : 0.25), lineWidth: 1)
                )
            }
        }
    }

    // MARK: - 2. Embeddings & Search Indexing

    private func embeddingsSection(_ detail: NativeVaultSettingsDetail) -> some View {
        sectionCard(title: "Embeddings & Search Index", icon: "magnifyingglass.circle") {
            VStack(alignment: .leading, spacing: 8) {
                Picker("Search index mode", selection: Binding(
                    get: { detail.indexMode },
                    set: { next in
                        guard next != detail.indexMode else { return }
                        if next == .embeddings {
                            confirmingEnableEmbeddings = true
                        } else {
                            Task {
                                await tier2Store.patchVaultSettings(
                                    profile: profile,
                                    vaultID: vaultID,
                                    hostID: hostID,
                                    patch: NativeVaultSettingsPatch(indexMode: next),
                                    successMessage: "Index mode updated to \(next.label)."
                                )
                            }
                        }
                    }
                )) {
                    ForEach(NativeVaultIndexMode.allCases) { mode in
                        Text(mode.label).tag(mode)
                    }
                }
                .pickerStyle(.segmented)
                .disabled(tier2Store.isSavingSettings || isLocked)

                if let st = detail.indexStatus {
                    Text("Status: \(st.state) · \(st.embeddedCount)/\(st.totalChunks) chunks embedded\(st.pendingEmbeddings > 0 ? " (\(st.pendingEmbeddings) pending)" : "")")
                        .font(.caption)
                        .foregroundStyle(NotesPlatformColor.textDim)
                    if let err = st.lastError, !err.isEmpty {
                        Text(err)
                            .font(.caption2)
                            .foregroundStyle(NotesPlatformColor.danger)
                    }
                }

                HStack(spacing: 8) {
                    if detail.indexMode == .embeddings {
                        Button("Retry Indexing") {
                            Task {
                                await tier2Store.retryIndexing(profile: profile, vaultID: vaultID, hostID: hostID)
                            }
                        }
                        .buttonStyle(.bordered)
                        .disabled(tier2Store.isSavingSettings || isLocked)
                        .frame(minHeight: minTouch)
                    }
                    Button("Rescan Vault") {
                        Task {
                            await tier2Store.rescanVault(profile: profile, vaultID: vaultID, hostID: hostID)
                        }
                    }
                    .buttonStyle(.bordered)
                    .disabled(tier2Store.isSavingSettings || isLocked)
                    .frame(minHeight: minTouch)
                }
            }
        }
    }

    // MARK: - 3. Git Sync

    private func syncSection(_ detail: NativeVaultSettingsDetail) -> some View {
        sectionCard(title: "Git Sync", icon: "arrow.triangle.2.circlepath") {
            VStack(alignment: .leading, spacing: 8) {
                if !detail.isGitRepo {
                    Text("This vault directory is not a Git repository.")
                        .font(.caption)
                        .foregroundStyle(NotesPlatformColor.textDim)
                } else {
                    if let branch = detail.gitBranch {
                        Text("Branch: \(branch)")
                            .font(.caption.monospaced())
                            .foregroundStyle(NotesPlatformColor.textDim)
                    }
                    let isPaused = detail.syncStatus?.paused ?? false
                    Toggle("Pause automatic Git sync", isOn: Binding(
                        get: { isPaused },
                        set: { next in
                            Task {
                                await tier2Store.patchVaultSettings(
                                    profile: profile,
                                    vaultID: vaultID,
                                    hostID: hostID,
                                    patch: NativeVaultSettingsPatch(syncPaused: next),
                                    successMessage: next ? "Git sync paused." : "Git sync resumed."
                                )
                            }
                        }
                    ))
                    .disabled(tier2Store.isSavingSettings || isLocked)

                    let interval = detail.syncStatus?.intervalSeconds ?? 0
                    HStack {
                        Text("Sync Interval")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(NotesPlatformColor.textDim)
                        Spacer()
                        Picker("Sync Interval", selection: Binding(
                            get: { interval },
                            set: { next in
                                Task {
                                    await tier2Store.patchVaultSettings(
                                        profile: profile,
                                        vaultID: vaultID,
                                        hostID: hostID,
                                        patch: NativeVaultSettingsPatch(syncIntervalSeconds: next),
                                        successMessage: "Sync interval updated."
                                    )
                                }
                            }
                        )) {
                            ForEach(Self.syncIntervalOptions, id: \.seconds) { opt in
                                Text(opt.label).tag(opt.seconds)
                            }
                        }
                        .labelsHidden()
                        .disabled(tier2Store.isSavingSettings || isLocked)
                    }

                    Button {
                        Task {
                            _ = await notesStore.triggerSyncNow(profile: profile, isOnline: true)
                            await tier2Store.loadVaultSettings(profile: profile, vaultID: vaultID, hostID: hostID)
                        }
                    } label: {
                        Label("Sync Now", systemImage: "arrow.triangle.2.circlepath")
                            .frame(minHeight: minTouch)
                    }
                    .buttonStyle(.bordered)
                    .disabled(tier2Store.isSavingSettings || notesStore.isSyncingVault || isLocked)
                }
            }
        }
    }

    // MARK: - 4. Knowledge Studio Config (`vault.json`)

    private func knowledgeSection(_ config: NativeVaultConfigSnapshot) -> some View {
        sectionCard(title: "Knowledge Studio", icon: "graduationcap") {
            VStack(alignment: .leading, spacing: 8) {
                if config.readOnly {
                    SharedNotesBannerCard(
                        icon: "lock.doc",
                        tint: NotesPlatformColor.warn,
                        message: config.error ?? "vault.json is read-only (malformed or requires a newer app version).",
                        identifier: "\(NotesPlatform.accessibilityPrefix).settings.configReadOnly"
                    )
                }

                Toggle("Enable Knowledge Studio", isOn: Binding(
                    get: { config.knowledgeEnabled },
                    set: { next in
                        Task {
                            await tier2Store.patchKnowledgeConfig(
                                profile: profile,
                                vaultID: vaultID,
                                hostID: hostID,
                                patch: NativeVaultKnowledgeConfigPatch(enabled: next)
                            )
                        }
                    }
                ))
                .disabled(config.readOnly || tier2Store.isSavingSettings || isLocked)

                HStack(spacing: 8) {
                    Text("Stale threshold (days)")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(NotesPlatformColor.textDim)
                    Spacer()
                    TextField("90", text: $staleDaysDraft)
                        .textFieldStyle(.roundedBorder)
                        .frame(width: 74)
                        .disabled(config.readOnly)
                }

                folderField("Raw sources", text: $foldersDraft.raw, readOnly: config.readOnly)
                folderField("Wiki pages", text: $foldersDraft.wiki, readOnly: config.readOnly)
                folderField("Curriculum", text: $foldersDraft.curriculum, readOnly: config.readOnly)
                folderField("Digest inbox", text: $foldersDraft.inbox, readOnly: config.readOnly)
                folderField("Labs", text: $foldersDraft.labs, readOnly: config.readOnly)

                Button {
                    let days = Int(staleDaysDraft.trimmingCharacters(in: .whitespacesAndNewlines)) ?? config.knowledgeStaleDays
                    Task {
                        await tier2Store.patchKnowledgeConfig(
                            profile: profile,
                            vaultID: vaultID,
                            hostID: hostID,
                            patch: NativeVaultKnowledgeConfigPatch(
                                staleDays: max(7, min(3650, days)),
                                folders: foldersDraft
                            )
                        )
                    }
                } label: {
                    Label("Save Knowledge Config", systemImage: "checkmark")
                        .frame(minHeight: minTouch)
                }
                .buttonStyle(.borderedProminent)
                .disabled(config.readOnly || tier2Store.isSavingSettings || isLocked)
                .accessibilityIdentifier("\(NotesPlatform.accessibilityPrefix).settings.saveKnowledgeButton")
            }
        }
    }

    private func folderField(_ label: String, text: Binding<String>, readOnly: Bool) -> some View {
        HStack(spacing: 8) {
            Text(label)
                .font(.caption)
                .foregroundStyle(NotesPlatformColor.textDim)
                .frame(width: 96, alignment: .leading)
            TextField(label, text: text)
                .textFieldStyle(.roundedBorder)
                .notesNoAutocapitalization()
                .disabled(readOnly)
        }
    }
}
