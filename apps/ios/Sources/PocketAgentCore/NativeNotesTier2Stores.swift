import Combine
import Foundation

// MARK: - PA-459 Strictly Memory-Only Tier 2 Stores (Translate, Knowledge, History, Settings, Vault Chat)

/// `@MainActor` store powering Fast AI Selection Translate (`POST .../translate` SSE).
///
/// Security & privacy invariants:
/// - **Strictly memory-only**: source text, surrounding note context, and streamed translations
///   live exclusively in RAM and are wiped immediately on dismiss, App Lock, logout, server
///   switch, URL edit, or server deletion.
/// - Cancels any in-flight SSE stream immediately on language change, retry, dismiss, or wipe.
/// - **Save as Remark** writes strictly via `NativeAnnotationsStore.createAnnotation` with
///   `baseVersion` and respects read-only `.invalid` sidecars.
@MainActor
public final class NativeNoteTranslateStore: ObservableObject {
    @Published public private(set) var vaultID: String?
    @Published public private(set) var hostID: String?
    @Published public private(set) var notePath: String?
    @Published public private(set) var sourceText: String = ""
    @Published public private(set) var context: NativeNoteTranslateContext?
    @Published public var targetLanguageCode: String
    @Published public private(set) var rawStreamOutput: String = ""
    @Published public private(set) var detectedLanguage: String?
    @Published public private(set) var translatedText: String = ""
    @Published public private(set) var isPendingHeader: Bool = false
    @Published public private(set) var isStreaming: Bool = false
    @Published public private(set) var modelName: String?
    @Published public private(set) var modelSlot: String?
    @Published public private(set) var errorMessage: String?
    @Published public private(set) var isSavingRemark: Bool = false
    @Published public private(set) var savedRemarkMessage: String?
    @Published public private(set) var isLocked: Bool = false

    public var onUnauthorized: (@MainActor () -> Void)?

    private let service: NativeNotesTier2Service
    private let preferences: NativeNoteTranslatePreferences
    private var streamTask: Task<Void, Never>?
    private var stateGeneration: UInt64 = 0

    public init(
        service: NativeNotesTier2Service,
        preferences: NativeNoteTranslatePreferences = .shared
    ) {
        self.service = service
        self.preferences = preferences
        self.targetLanguageCode = preferences.loadTargetLanguageCode()
    }

    public var canSaveAsRemark: Bool {
        !isLocked
            && !isSavingRemark
            && notePath != nil
            && !sourceText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !translatedText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    public func clearAll() {
        stateGeneration &+= 1
        streamTask?.cancel()
        streamTask = nil
        vaultID = nil
        hostID = nil
        notePath = nil
        sourceText = ""
        context = nil
        rawStreamOutput = ""
        detectedLanguage = nil
        translatedText = ""
        isPendingHeader = false
        isStreaming = false
        modelName = nil
        modelSlot = nil
        errorMessage = nil
        isSavingRemark = false
        savedRemarkMessage = nil
    }

    public func setLocked(_ locked: Bool) {
        isLocked = locked
        if locked {
            clearAll()
        }
    }

    public func handleLogout() { clearAll() }
    public func handleServerSwitched() { clearAll() }
    public func handleServerDeleted() { clearAll() }

    public func startTranslation(
        profile: ServerProfile?,
        vaultID: String,
        hostID: String?,
        notePath: String?,
        text: String,
        context: NativeNoteTranslateContext?,
        targetLanguageOverride: String? = nil
    ) {
        guard AppLockPolicy.allowsNativeNotesTranslate(isLocked: isLocked),
              let profile else {
            clearAll()
            return
        }
        let clipped = String(text.trimmingCharacters(in: .whitespacesAndNewlines).prefix(NativeTranslateCatalog.maxTextChars))
        guard !clipped.isEmpty else {
            errorMessage = "Select text to translate."
            return
        }

        if let override = targetLanguageOverride,
           let canonical = NativeTranslateCatalog.canonicalCode(for: override) {
            targetLanguageCode = canonical
            preferences.saveTargetLanguageCode(canonical)
        }

        stateGeneration &+= 1
        let capturedGen = stateGeneration
        streamTask?.cancel()

        self.vaultID = vaultID
        self.hostID = hostID
        self.notePath = notePath
        self.sourceText = clipped
        self.context = context
        self.rawStreamOutput = ""
        self.detectedLanguage = nil
        self.translatedText = ""
        self.isPendingHeader = true
        self.isStreaming = true
        self.modelName = nil
        self.modelSlot = nil
        self.errorMessage = nil
        self.savedRemarkMessage = nil

        let chosenLang = targetLanguageCode
        streamTask = Task { @MainActor [weak self] in
            guard let self else { return }
            let (eventStream, continuation) = AsyncStream<NativeNoteTranslateSSEEvent>.makeStream()
            let consumer = Task<String?, Never> { @MainActor [weak self] in
                var streamErr: String?
                for await event in eventStream {
                    guard let self, !self.isLocked, self.stateGeneration == capturedGen else { break }
                    switch event {
                    case .delta(let chunk):
                        self.rawStreamOutput += chunk
                        let parsed = NativeNoteTranslateParser.parseStreamOutput(self.rawStreamOutput)
                        self.detectedLanguage = parsed.detectedLanguage
                        self.translatedText = parsed.translation
                        self.isPendingHeader = parsed.pendingHeader
                    case .done(let model, let slot):
                        self.modelName = model.isEmpty ? nil : model
                        self.modelSlot = slot
                    case .error(let msg):
                        streamErr = msg
                        self.errorMessage = msg
                    }
                }
                return streamErr
            }

            do {
                try await self.service.streamTranslate(
                    profile: profile,
                    vaultID: vaultID,
                    hostID: hostID,
                    text: clipped,
                    targetLanguage: chosenLang,
                    context: context
                ) { event in
                    continuation.yield(event)
                }
                continuation.finish()
                let streamErr = await consumer.value
                guard !self.isLocked, self.stateGeneration == capturedGen else { return }
                self.isStreaming = false
                if let streamErr {
                    self.errorMessage = streamErr
                } else if self.translatedText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    && self.errorMessage == nil {
                    self.errorMessage = "Translation returned empty output."
                }
            } catch let err as NativeNotesError where err == .unauthorized {
                continuation.finish()
                _ = await consumer.value
                guard !self.isLocked, self.stateGeneration == capturedGen else { return }
                self.clearAll()
                self.onUnauthorized?()
            } catch {
                continuation.finish()
                _ = await consumer.value
                guard !self.isLocked, self.stateGeneration == capturedGen else { return }
                self.isStreaming = false
                if !Task.isCancelled {
                    self.errorMessage = error.localizedDescription
                }
            }
        }
    }

    public func changeTargetLanguage(_ code: String, profile: ServerProfile?) {
        guard let canonical = NativeTranslateCatalog.canonicalCode(for: code) else { return }
        targetLanguageCode = canonical
        preferences.saveTargetLanguageCode(canonical)
        guard !isLocked, let vaultID, !sourceText.isEmpty else { return }
        startTranslation(
            profile: profile,
            vaultID: vaultID,
            hostID: hostID,
            notePath: notePath,
            text: sourceText,
            context: context,
            targetLanguageOverride: canonical
        )
    }

    public func retry(profile: ServerProfile?) {
        guard !isLocked, let vaultID, !sourceText.isEmpty else { return }
        startTranslation(
            profile: profile,
            vaultID: vaultID,
            hostID: hostID,
            notePath: notePath,
            text: sourceText,
            context: context
        )
    }

    /// Saves the translated output as a personal `.remark` annotation on the active note
    /// through `NativeAnnotationsStore` (honoring `baseVersion` and `.invalid` read-only state).
    @discardableResult
    public func saveAsRemark(
        profile: ServerProfile?,
        document: NativeNoteDocument,
        annotationsStore: NativeAnnotationsStore
    ) async -> NativeAnnotationActionOutcome {
        guard AppLockPolicy.allowsNativeNotesTranslate(isLocked: isLocked),
              let profile else {
            return .deniedWhileLocked
        }
        guard !annotationsStore.isSidecarReadOnly else {
            let msg = annotationsStore.sidecarError ?? "Annotation sidecar is invalid and read-only."
            errorMessage = msg
            return .readOnlyInvalidSidecar(msg)
        }
        let body = translatedText.trimmingCharacters(in: .whitespacesAndNewlines)
        let quote = sourceText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !body.isEmpty, !quote.isEmpty else {
            return .failed("Translation is not ready to save.")
        }

        let capturedGen = stateGeneration
        isSavingRemark = true
        errorMessage = nil
        savedRemarkMessage = nil
        defer {
            if stateGeneration == capturedGen {
                isSavingRemark = false
            }
        }

        // Ensure annotationsStore is bound to this exact document before creating so baseVersion matches.
        if annotationsStore.vaultID != document.vaultID
            || annotationsStore.hostID != document.hostID
            || annotationsStore.notePath != document.path {
            await annotationsStore.load(
                profile: profile,
                vaultID: document.vaultID,
                path: document.path,
                hostID: document.hostID
            )
            guard !isLocked, stateGeneration == capturedGen else { return .deniedWhileLocked }
            if annotationsStore.isSidecarReadOnly {
                let msg = annotationsStore.sidecarError ?? "Annotation sidecar is invalid and read-only."
                errorMessage = msg
                return .readOnlyInvalidSidecar(msg)
            }
        }

        let anchor = NativeAnnotationsAskAIFormatter.anchorContext(for: quote, in: document.content)
        let targetLabel = NativeTranslateCatalog.resolveLabel(for: targetLanguageCode)
        let draft = NativeAnnotationDraft(
            kind: .remark,
            color: .blue,
            title: "Translation (\(targetLabel))",
            body: body,
            quoteExact: quote,
            quotePrefix: anchor.prefix,
            quoteSuffix: anchor.suffix,
            startOffset: anchor.startOffset,
            endOffset: anchor.endOffset
        )
        let outcome = await annotationsStore.createAnnotation(
            draft: draft,
            profile: profile
        )
        guard !isLocked, stateGeneration == capturedGen else { return .deniedWhileLocked }
        switch outcome {
        case .saved:
            savedRemarkMessage = "Saved as Remark."
        case .readOnlyInvalidSidecar(let msg),
             .versionConflict(let msg),
             .forbiddenPath(let msg),
             .failed(let msg):
            errorMessage = msg
        case .unauthorized:
            clearAll()
            onUnauthorized?()
        case .deniedWhileLocked:
            clearAll()
        case .deleted:
            break
        }
        return outcome
    }
}

/// `@MainActor` strictly memory-only store coordinating Knowledge Studio Lesson Header,
/// Vault Health, File Version History + Compare/Restore, Vault Settings cache, and Vault
/// Chat listing for a Notes browser instance (`PA-459`).
@MainActor
public final class NativeNotesTier2Store: ObservableObject {
    // Knowledge Studio Lesson Header
    @Published public private(set) var lessonContextVaultID: String?
    @Published public private(set) var lessonContextPath: String?
    @Published public private(set) var lessonContext: NativeLearningNoteContext?
    @Published public private(set) var isLoadingLessonContext: Bool = false
    @Published public private(set) var isUpdatingMastery: Bool = false
    @Published public private(set) var masteryConflictMessage: String?
    @Published public private(set) var masteryErrorMessage: String?

    // Vault Health
    @Published public private(set) var healthVaultID: String?
    @Published public private(set) var vaultHealth: NativeVaultHealthSnapshot?
    @Published public private(set) var isLoadingVaultHealth: Bool = false
    @Published public private(set) var vaultHealthError: String?

    // File Version History + Compare/Restore
    @Published public private(set) var versionsPath: String?
    @Published public private(set) var fileVersions: NativeDocFileVersionsSnapshot?
    @Published public private(set) var isLoadingVersions: Bool = false
    @Published public private(set) var versionsError: String?
    @Published public private(set) var activeVersionCompare: NativeDocVersionCompareSnapshot?
    @Published public private(set) var isLoadingCompare: Bool = false
    @Published public private(set) var isRestoringVersion: Bool = false
    @Published public private(set) var versionStatusMessage: String?

    // Vault Settings Cache (strictly memory-only)
    @Published public private(set) var settingsVaultID: String?
    @Published public private(set) var vaultDetail: NativeVaultSettingsDetail?
    @Published public private(set) var vaultConfig: NativeVaultConfigSnapshot?
    @Published public private(set) var isLoadingSettings: Bool = false
    @Published public private(set) var isSavingSettings: Bool = false
    @Published public private(set) var settingsStatusMessage: String?
    @Published public private(set) var settingsErrorMessage: String?

    // Embedded Vault Chats
    @Published public private(set) var chatsVaultID: String?
    @Published public private(set) var vaultChats: NativeVaultChatsSnapshot?
    @Published public private(set) var isLoadingVaultChats: Bool = false
    @Published public private(set) var isCreatingVaultChat: Bool = false
    @Published public private(set) var vaultChatsError: String?

    @Published public private(set) var isLocked: Bool = false

    public var onUnauthorized: (@MainActor () -> Void)?

    private let service: NativeNotesTier2Service
    private var stateGeneration: UInt64 = 0

    public init(service: NativeNotesTier2Service) {
        self.service = service
    }

    public func clearAll() {
        stateGeneration &+= 1
        lessonContextVaultID = nil
        lessonContextPath = nil
        lessonContext = nil
        isLoadingLessonContext = false
        isUpdatingMastery = false
        masteryConflictMessage = nil
        masteryErrorMessage = nil

        healthVaultID = nil
        vaultHealth = nil
        isLoadingVaultHealth = false
        vaultHealthError = nil

        clearVersionHistoryState()
        clearSettingsCache()

        chatsVaultID = nil
        vaultChats = nil
        isLoadingVaultChats = false
        isCreatingVaultChat = false
        vaultChatsError = nil
    }

    public func clearVersionHistoryState() {
        versionsPath = nil
        fileVersions = nil
        isLoadingVersions = false
        versionsError = nil
        activeVersionCompare = nil
        isLoadingCompare = false
        isRestoringVersion = false
        versionStatusMessage = nil
    }

    public func clearSettingsCache() {
        settingsVaultID = nil
        vaultDetail = nil
        vaultConfig = nil
        isLoadingSettings = false
        isSavingSettings = false
        settingsStatusMessage = nil
        settingsErrorMessage = nil
    }

    public func setLocked(_ locked: Bool) {
        isLocked = locked
        if locked {
            clearAll()
        }
    }

    public func handleLogout() { clearAll() }
    public func handleServerSwitched() { clearAll() }
    public func handleServerDeleted() { clearAll() }

    public func matchesLessonContext(vaultID: String, path: String) -> Bool {
        lessonContextVaultID == vaultID && lessonContextPath == path && lessonContext != nil
    }

    // MARK: - Knowledge Studio Lesson Context & L1-L4 Mastery

    public func loadLessonContext(
        profile: ServerProfile?,
        vaultID: String,
        hostID: String?,
        notePath: String,
        asOfDate: String = StudyCardScheduler.formatLocalISODate()
    ) async {
        guard AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked: isLocked),
              let profile,
              NativeNotesPathPolicy.isMarkdownPath(notePath) else {
            lessonContext = nil
            lessonContextVaultID = nil
            lessonContextPath = nil
            return
        }
        let startGen = stateGeneration
        isLoadingLessonContext = true
        masteryConflictMessage = nil
        masteryErrorMessage = nil
        defer {
            if stateGeneration == startGen { isLoadingLessonContext = false }
        }
        do {
            let ctx = try await service.fetchNoteLearningContext(
                profile: profile,
                vaultID: vaultID,
                hostID: hostID,
                notePath: notePath,
                asOfDate: asOfDate
            )
            guard !isLocked, stateGeneration == startGen else { return }
            lessonContextVaultID = vaultID
            lessonContextPath = notePath
            lessonContext = ctx
        } catch let err as NativeNotesError where err == .unauthorized {
            guard !isLocked, stateGeneration == startGen else { return }
            clearAll()
            onUnauthorized?()
        } catch {
            guard !isLocked, stateGeneration == startGen else { return }
            // Non-knowledge vaults cleanly have no lesson context; keep quiet unless explicit action.
            lessonContext = nil
        }
    }

    @discardableResult
    public func updateMastery(
        profile: ServerProfile?,
        vaultID: String,
        hostID: String?,
        notePath: String,
        mastery: Int,
        baseVersion: String?,
        asOfDate: String = StudyCardScheduler.formatLocalISODate()
    ) async -> NativeMasteryUpdateOutcome {
        guard AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked: isLocked),
              let profile else {
            return .deniedWhileLocked
        }
        let startGen = stateGeneration
        isUpdatingMastery = true
        masteryConflictMessage = nil
        masteryErrorMessage = nil
        defer {
            if stateGeneration == startGen { isUpdatingMastery = false }
        }

        let nextReview = NativeMasteryLevelMeta.suggestedNextReviewDate(mastery: mastery, asOfDate: asOfDate)
        let outcome = await service.updateNoteMastery(
            profile: profile,
            vaultID: vaultID,
            hostID: hostID,
            path: notePath,
            mastery: mastery,
            lastReviewed: asOfDate,
            nextReview: nextReview,
            baseVersion: baseVersion
        )
        guard !isLocked, stateGeneration == startGen else { return .deniedWhileLocked }

        switch outcome {
        case .updated(let res):
            if let current = lessonContext, lessonContextPath == notePath {
                lessonContext = NativeLearningNoteContext(
                    path: current.path,
                    title: current.title,
                    docType: current.docType,
                    track: current.track,
                    trackTitle: current.trackTitle,
                    order: current.order,
                    mastery: res.mastery,
                    lastReviewed: res.lastReviewed,
                    nextReview: res.nextReview,
                    due: false,
                    overdueDays: 0,
                    unlocked: current.unlocked,
                    prereqs: current.prereqs,
                    dependentLessons: current.dependentLessons,
                    referencingPages: current.referencingPages,
                    referencedLessons: current.referencedLessons
                )
            }
        case .versionConflict(_, _, let msg):
            masteryConflictMessage = msg
        case .unauthorized:
            clearAll()
            onUnauthorized?()
        case .deniedWhileLocked:
            clearAll()
        case .failed(let msg):
            masteryErrorMessage = msg
        }
        return outcome
    }

    // MARK: - Vault Health

    public func loadVaultHealth(
        profile: ServerProfile?,
        vaultID: String,
        hostID: String?,
        limit: Int = 100
    ) async {
        guard AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked: isLocked),
              let profile else {
            return
        }
        let startGen = stateGeneration
        isLoadingVaultHealth = true
        vaultHealthError = nil
        defer {
            if stateGeneration == startGen { isLoadingVaultHealth = false }
        }
        do {
            let snap = try await service.fetchVaultHealth(
                profile: profile,
                vaultID: vaultID,
                hostID: hostID,
                limit: limit
            )
            guard !isLocked, stateGeneration == startGen else { return }
            healthVaultID = vaultID
            vaultHealth = snap
        } catch let err as NativeNotesError where err == .unauthorized {
            guard !isLocked, stateGeneration == startGen else { return }
            clearAll()
            onUnauthorized?()
        } catch {
            guard !isLocked, stateGeneration == startGen else { return }
            vaultHealthError = error.localizedDescription
        }
    }

    // MARK: - File Version History & Compare / Restore

    public func loadFileVersions(
        profile: ServerProfile?,
        vaultID: String,
        hostID: String?,
        path: String
    ) async {
        guard AppLockPolicy.allowsNativeNotesVersionHistory(isLocked: isLocked),
              let profile else {
            return
        }
        let startGen = stateGeneration
        isLoadingVersions = true
        versionsError = nil
        versionStatusMessage = nil
        defer {
            if stateGeneration == startGen { isLoadingVersions = false }
        }
        do {
            let snap = try await service.listFileVersions(
                profile: profile,
                vaultID: vaultID,
                hostID: hostID,
                path: path
            )
            guard !isLocked, stateGeneration == startGen else { return }
            versionsPath = path
            fileVersions = snap
        } catch let err as NativeNotesError where err == .unauthorized {
            guard !isLocked, stateGeneration == startGen else { return }
            clearAll()
            onUnauthorized?()
        } catch {
            guard !isLocked, stateGeneration == startGen else { return }
            versionsError = error.localizedDescription
        }
    }

    @discardableResult
    public func compareVersion(
        profile: ServerProfile?,
        vaultID: String,
        hostID: String?,
        beforeVersionID: String?,
        afterVersionID: String
    ) async -> NativeDocVersionCompareSnapshot? {
        guard AppLockPolicy.allowsNativeNotesVersionHistory(isLocked: isLocked),
              let profile else {
            return nil
        }
        let startGen = stateGeneration
        isLoadingCompare = true
        versionsError = nil
        defer {
            if stateGeneration == startGen { isLoadingCompare = false }
        }
        do {
            let cmp = try await service.compareFileVersions(
                profile: profile,
                vaultID: vaultID,
                hostID: hostID,
                beforeVersionID: beforeVersionID,
                afterVersionID: afterVersionID
            )
            guard !isLocked, stateGeneration == startGen else { return nil }
            activeVersionCompare = cmp
            return cmp
        } catch let err as NativeNotesError where err == .unauthorized {
            guard !isLocked, stateGeneration == startGen else { return nil }
            clearAll()
            onUnauthorized?()
            return nil
        } catch {
            guard !isLocked, stateGeneration == startGen else { return nil }
            versionsError = error.localizedDescription
            return nil
        }
    }

    public func dismissActiveVersionCompare() {
        activeVersionCompare = nil
    }

    @discardableResult
    public func restoreVersion(
        profile: ServerProfile?,
        vaultID: String,
        hostID: String?,
        versionID: String,
        target: String = "version",
        explicitConfirmation: Bool
    ) async -> NativeDocRestoreVersionResult? {
        guard explicitConfirmation else {
            versionsError = "Explicit confirmation is required before restoring a version."
            return nil
        }
        guard AppLockPolicy.allowsNativeNotesVersionHistory(isLocked: isLocked),
              let profile else {
            return nil
        }
        let startGen = stateGeneration
        isRestoringVersion = true
        versionsError = nil
        versionStatusMessage = nil
        defer {
            if stateGeneration == startGen { isRestoringVersion = false }
        }
        do {
            let res = try await service.restoreFileVersion(
                profile: profile,
                vaultID: vaultID,
                hostID: hostID,
                versionID: versionID,
                target: target
            )
            guard !isLocked, stateGeneration == startGen else { return nil }
            versionStatusMessage = "Restored version cleanly."
            return res
        } catch let err as NativeNotesError where err == .unauthorized {
            guard !isLocked, stateGeneration == startGen else { return nil }
            clearAll()
            onUnauthorized?()
            return nil
        } catch {
            guard !isLocked, stateGeneration == startGen else { return nil }
            versionsError = error.localizedDescription
            return nil
        }
    }

    // MARK: - Vault Settings & Knowledge Config

    public func loadVaultSettings(
        profile: ServerProfile?,
        vaultID: String,
        hostID: String?
    ) async {
        guard AppLockPolicy.allowsNativeNotesVaultSettings(isLocked: isLocked),
              let profile else {
            return
        }
        let startGen = stateGeneration
        isLoadingSettings = true
        settingsErrorMessage = nil
        settingsStatusMessage = nil
        defer {
            if stateGeneration == startGen { isLoadingSettings = false }
        }
        do {
            async let detailTask = service.fetchVaultSettingsDetail(profile: profile, vaultID: vaultID, hostID: hostID)
            async let configTask = service.fetchVaultConfig(profile: profile, vaultID: vaultID, hostID: hostID)
            let (detail, config) = try await (detailTask, configTask)
            guard !isLocked, stateGeneration == startGen else { return }
            settingsVaultID = vaultID
            vaultDetail = detail
            vaultConfig = config
        } catch let err as NativeNotesError where err == .unauthorized {
            guard !isLocked, stateGeneration == startGen else { return }
            clearAll()
            onUnauthorized?()
        } catch {
            guard !isLocked, stateGeneration == startGen else { return }
            settingsErrorMessage = error.localizedDescription
        }
    }

    @discardableResult
    public func patchVaultSettings(
        profile: ServerProfile?,
        vaultID: String,
        hostID: String?,
        patch: NativeVaultSettingsPatch,
        explicitAutoApproveConfirmation: Bool = false,
        successMessage: String? = "Vault settings updated."
    ) async -> NativeVaultSettingsDetail? {
        if patch.autoApproveEdits == true && !explicitAutoApproveConfirmation {
            settingsErrorMessage = "Explicit confirmation is required before enabling auto-approve edits."
            return nil
        }
        guard AppLockPolicy.allowsNativeNotesVaultSettings(isLocked: isLocked),
              let profile else {
            return nil
        }
        let startGen = stateGeneration
        isSavingSettings = true
        settingsErrorMessage = nil
        settingsStatusMessage = nil
        defer {
            if stateGeneration == startGen { isSavingSettings = false }
        }
        do {
            let updated = try await service.patchVaultSettings(
                profile: profile,
                vaultID: vaultID,
                hostID: hostID,
                patch: patch
            )
            guard !isLocked, stateGeneration == startGen else { return nil }
            settingsVaultID = vaultID
            vaultDetail = updated
            settingsStatusMessage = successMessage
            return updated
        } catch let err as NativeNotesError where err == .unauthorized {
            guard !isLocked, stateGeneration == startGen else { return nil }
            clearAll()
            onUnauthorized?()
            return nil
        } catch {
            guard !isLocked, stateGeneration == startGen else { return nil }
            settingsErrorMessage = error.localizedDescription
            return nil
        }
    }

    @discardableResult
    public func patchKnowledgeConfig(
        profile: ServerProfile?,
        vaultID: String,
        hostID: String?,
        patch: NativeVaultKnowledgeConfigPatch
    ) async -> NativeVaultConfigSnapshot? {
        guard AppLockPolicy.allowsNativeNotesVaultSettings(isLocked: isLocked),
              let profile else {
            return nil
        }
        if vaultConfig?.readOnly == true {
            settingsErrorMessage = vaultConfig?.error ?? "Vault config is read-only."
            return nil
        }
        let startGen = stateGeneration
        isSavingSettings = true
        settingsErrorMessage = nil
        settingsStatusMessage = nil
        defer {
            if stateGeneration == startGen { isSavingSettings = false }
        }
        do {
            let updated = try await service.patchVaultKnowledgeConfig(
                profile: profile,
                vaultID: vaultID,
                hostID: hostID,
                baseVersion: vaultConfig?.version,
                patch: patch
            )
            guard !isLocked, stateGeneration == startGen else { return nil }
            settingsVaultID = vaultID
            vaultConfig = updated
            settingsStatusMessage = "Knowledge Studio settings saved."
            return updated
        } catch let err as NativeNotesError where err == .unauthorized {
            guard !isLocked, stateGeneration == startGen else { return nil }
            clearAll()
            onUnauthorized?()
            return nil
        } catch {
            guard !isLocked, stateGeneration == startGen else { return nil }
            settingsErrorMessage = error.localizedDescription
            return nil
        }
    }

    public func retryIndexing(profile: ServerProfile?, vaultID: String, hostID: String?) async {
        guard AppLockPolicy.allowsNativeNotesVaultSettings(isLocked: isLocked),
              let profile else { return }
        let startGen = stateGeneration
        isSavingSettings = true
        settingsErrorMessage = nil
        defer { if stateGeneration == startGen { isSavingSettings = false } }
        do {
            let updated = try await service.retryVaultIndexing(profile: profile, vaultID: vaultID, hostID: hostID)
            guard !isLocked, stateGeneration == startGen else { return }
            vaultDetail = updated
            settingsStatusMessage = "Resumed embedding indexing."
        } catch {
            guard !isLocked, stateGeneration == startGen else { return }
            settingsErrorMessage = error.localizedDescription
        }
    }

    public func rescanVault(profile: ServerProfile?, vaultID: String, hostID: String?) async {
        guard AppLockPolicy.allowsNativeNotesVaultSettings(isLocked: isLocked),
              let profile else { return }
        let startGen = stateGeneration
        isSavingSettings = true
        settingsErrorMessage = nil
        defer { if stateGeneration == startGen { isSavingSettings = false } }
        do {
            try await service.rescanVault(profile: profile, vaultID: vaultID, hostID: hostID)
            let fresh = try await service.fetchVaultSettingsDetail(profile: profile, vaultID: vaultID, hostID: hostID)
            guard !isLocked, stateGeneration == startGen else { return }
            vaultDetail = fresh
            settingsStatusMessage = "Vault rescan complete."
        } catch {
            guard !isLocked, stateGeneration == startGen else { return }
            settingsErrorMessage = error.localizedDescription
        }
    }

    // MARK: - Embedded Vault Chats

    public func loadVaultChats(
        profile: ServerProfile?,
        vaultID: String,
        hostID: String?
    ) async {
        guard AppLockPolicy.allowsNativeNotesVaultChat(isLocked: isLocked),
              let profile else {
            return
        }
        let startGen = stateGeneration
        isLoadingVaultChats = true
        vaultChatsError = nil
        defer {
            if stateGeneration == startGen { isLoadingVaultChats = false }
        }
        do {
            let snap = try await service.fetchVaultChats(profile: profile, vaultID: vaultID, hostID: hostID)
            guard !isLocked, stateGeneration == startGen else { return }
            chatsVaultID = vaultID
            vaultChats = snap
        } catch let err as NativeNotesError where err == .unauthorized {
            guard !isLocked, stateGeneration == startGen else { return }
            clearAll()
            onUnauthorized?()
        } catch {
            guard !isLocked, stateGeneration == startGen else { return }
            vaultChatsError = error.localizedDescription
        }
    }

    @discardableResult
    public func createVaultPlannerChat(
        profile: ServerProfile?,
        vaultID: String,
        hostID: String?
    ) async -> NativeVaultPlannerChatItem? {
        guard AppLockPolicy.allowsNativeNotesVaultChat(isLocked: isLocked),
              let profile else {
            return nil
        }
        let startGen = stateGeneration
        isCreatingVaultChat = true
        vaultChatsError = nil
        defer {
            if stateGeneration == startGen { isCreatingVaultChat = false }
        }
        do {
            let created = try await service.createVaultPlannerChat(profile: profile, vaultID: vaultID, hostID: hostID)
            guard !isLocked, stateGeneration == startGen else { return nil }
            await loadVaultChats(profile: profile, vaultID: vaultID, hostID: hostID)
            return created
        } catch let err as NativeNotesError where err == .unauthorized {
            guard !isLocked, stateGeneration == startGen else { return nil }
            clearAll()
            onUnauthorized?()
            return nil
        } catch {
            guard !isLocked, stateGeneration == startGen else { return nil }
            vaultChatsError = error.localizedDescription
            return nil
        }
    }

    /// Saves exported iPad PencilKit strokes for a PDF-backed `.ink.md` notebook page.
    @discardableResult
    public func saveDirectPdfNotebookPages(
        profile: ServerProfile?,
        vaultID: String,
        hostID: String?,
        notebookPath: String,
        pages: [NativePdfInkPageResult]
    ) async -> Int {
        guard AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked: isLocked),
              let profile,
              !pages.isEmpty else {
            return 0
        }
        var savedCount = 0
        for page in pages {
            if let _ = try? await service.saveNotebookPage(
                profile: profile,
                vaultID: vaultID,
                hostID: hostID,
                notebookPath: notebookPath,
                pageResult: page,
                existingStrokes: [],
                baseVersion: nil
            ) {
                savedCount += 1
            }
        }
        return savedCount
    }
}
