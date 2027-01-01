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

    // Direct iPad PDF + Ink Persistence (strictly memory-only; owned by a window-lived
    // `NativePendingPdfInkSessionStore` so retained sessions survive view/tab teardown
    // while wiping atomically on App Lock, logout, server switch, URL edit, and server delete).
    public let pendingPdfStore: NativePendingPdfInkSessionStore

    public var isSavingDirectPdfInk: Bool {
        pendingPdfStore.isSavingAny
    }

    public var pendingUnsavedPdfSessions: [NativePendingPdfUnsavedSession] {
        pendingPdfStore.allSessions
    }

    public func pendingUnsavedPdfSession(
        for key: NativePendingPdfSessionKey
    ) -> NativePendingPdfUnsavedSession? {
        pendingPdfStore.session(for: key)
    }

    public func pendingUnsavedPdfSession(
        serverID: UUID,
        hostID: String?,
        vaultID: String,
        pdfPath: String,
        notebookPath: String? = nil
    ) -> NativePendingPdfUnsavedSession? {
        pendingPdfStore.session(
            serverID: serverID,
            hostID: hostID,
            vaultID: vaultID,
            pdfPath: pdfPath,
            notebookPath: notebookPath
        )
    }

    public func pendingUnsavedPdfSessions(
        serverID: UUID,
        hostID: String?,
        vaultID: String
    ) -> [NativePendingPdfUnsavedSession] {
        pendingPdfStore.sessions(serverID: serverID, hostID: hostID, vaultID: vaultID)
    }

    @Published public private(set) var isLocked: Bool = false

    public var onUnauthorized: (@MainActor () -> Void)?

    private let service: NativeNotesTier2Service
    private var stateGeneration: UInt64 = 0
    private var pendingPdfCancellable: AnyCancellable?

    private var isEffectivelyLocked: Bool {
        isLocked || pendingPdfStore.isLocked
    }

    public init(
        service: NativeNotesTier2Service,
        pendingPdfStore: NativePendingPdfInkSessionStore = NativePendingPdfInkSessionStore()
    ) {
        self.service = service
        self.pendingPdfStore = pendingPdfStore
        self.isLocked = pendingPdfStore.isLocked
        self.pendingPdfCancellable = pendingPdfStore.objectWillChange.sink { [weak self] _ in
            self?.objectWillChange.send()
        }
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
        pendingPdfStore.clearAll()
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
        pendingPdfStore.setLocked(locked)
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

    /// Locates an existing verified `.ink.md` companion notebook backed by `pdfPath`
    /// without mutating the vault.
    public func findVerifiedStandalonePdfCompanion(
        profile: ServerProfile?,
        vaultID: String,
        hostID: String?,
        pdfPath: String,
        entries: [NativeVaultTreeEntry]
    ) async -> (verifiedNotebookPath: String?, occupiedPathsLower: Set<String>) {
        guard AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked: isEffectivelyLocked),
              let profile,
              let spec = NativeDirectPdfCompanionResolver.resolveSpec(pdfPath: pdfPath) else {
            return (nil, [])
        }
        let candidates = NativeDirectPdfCompanionResolver.existingCandidatePaths(
            pdfPath: spec.cleanPdfPath,
            entries: entries
        )
        var occupied = Set<String>()
        for candidate in candidates {
            guard !isEffectivelyLocked else { return (nil, occupied) }
            do {
                let note = try await service.readNoteContent(
                    profile: profile,
                    vaultID: vaultID,
                    hostID: hostID,
                    path: candidate
                )
                let actualPath = NativeNotesPathPolicy.normalizeSafeVaultPath(note.path) ?? candidate
                if let manifest = NativeInkNotebookManifestParser.parsePdfManifest(
                    markdown: note.content,
                    notebookPath: actualPath
                ), manifest.pdfRelPath == spec.cleanPdfPath {
                    return (actualPath, occupied)
                }
                occupied.insert(candidate.lowercased())
                occupied.insert(actualPath.lowercased())
            } catch let err as NativeNotesError where err == .unauthorized {
                clearAll()
                (onUnauthorized ?? pendingPdfStore.onUnauthorized)?()
                return (nil, occupied)
            } catch let err as NativeNotesError {
                if case .serverError(let code, _) = err, code == 404 {
                    continue
                }
                occupied.insert(candidate.lowercased())
            } catch {
                occupied.insert(candidate.lowercased())
            }
        }
        return (nil, occupied)
    }

    /// Finds or creates a verified companion `.ink.md` notebook for a standalone vault `.pdf`.
    public func ensureVerifiedStandalonePdfCompanion(
        profile: ServerProfile?,
        vaultID: String,
        hostID: String?,
        pdfPath: String,
        entries: [NativeVaultTreeEntry]
    ) async throws -> (notebookPath: String, created: Bool) {
        guard AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked: isEffectivelyLocked),
              let profile else {
            throw NativeNotesError.unauthorized
        }
        guard let spec = NativeDirectPdfCompanionResolver.resolveSpec(pdfPath: pdfPath) else {
            throw NativeNotesError.forbiddenPath(pdfPath)
        }
        let lookup = await findVerifiedStandalonePdfCompanion(
            profile: profile,
            vaultID: vaultID,
            hostID: hostID,
            pdfPath: spec.cleanPdfPath,
            entries: entries
        )
        if let existing = lookup.verifiedNotebookPath {
            return (existing, false)
        }
        var occupied = lookup.occupiedPathsLower
        for attempt in 1...NativeDirectPdfCompanionResolver.maxCompanionAttempts {
            guard !isEffectivelyLocked else { throw NativeNotesError.unauthorized }
            let title = NativeDirectPdfCompanionResolver.buildSuffixedTitle(
                baseTitle: spec.baseTitle,
                attempt: attempt
            )
            let planned = NativeDirectPdfCompanionResolver.plannedNotebookPath(dir: spec.dir, title: title)
            if occupied.contains(planned.lowercased()) { continue }
            do {
                let createdPath = try await service.createPdfCompanionNotebook(
                    profile: profile,
                    vaultID: vaultID,
                    hostID: hostID,
                    name: title,
                    dir: spec.dir.isEmpty ? nil : spec.dir,
                    existingPdfPath: spec.cleanPdfPath
                )
                return (createdPath, true)
            } catch let err as NativeNotesError {
                if case .versionConflict = err {
                    if let note = try? await service.readNoteContent(
                        profile: profile,
                        vaultID: vaultID,
                        hostID: hostID,
                        path: planned
                    ) {
                        let actualPath = NativeNotesPathPolicy.normalizeSafeVaultPath(note.path) ?? planned
                        if let manifest = NativeInkNotebookManifestParser.parsePdfManifest(
                            markdown: note.content,
                            notebookPath: actualPath
                        ), manifest.pdfRelPath == spec.cleanPdfPath {
                            return (actualPath, false)
                        }
                    }
                    occupied.insert(planned.lowercased())
                    continue
                }
                throw err
            }
        }
        throw NativeNotesError.serverError(
            statusCode: 409,
            message: "Could not create a unique companion notebook for \"\(spec.cleanPdfPath)\"."
        )
    }

    /// Persists exported iPad PencilKit strokes AND/OR a Pencil Pro **Highlight → Annotate**
    /// action for a PDF-backed `.ink.md` notebook or standalone vault `.pdf`.
    ///
    /// Design:
    /// - **Serialized FIFO save queue per PDF target scope** `(serverID, hostID, vaultID, pdfPath)`:
    ///   overlapping saves execute strictly in submission order, never racing on companion
    ///   creation, page versions, or highlight posts. Saving state is reference-counted so
    ///   Retry/Discard remain disabled until the entire queue for that target drains.
    /// - **Per-page monotonic `editSequence` as the single source of truth**: every incoming
    ///   edit receives a monotonic sequence number at submission time. Retained pages merge in
    ///   ascending `editSequence` order; an incoming export replaces a retained page's strokes
    ///   ONLY when the canvas was seeded from that exact `editSequence` (`seededPageSequences`),
    ///   otherwise merging additively by stroke ID so unseeded edits or older unresolved
    ///   sessions never discard newer ink.
    /// - **Notebook isolation**: sessions are keyed by `(serverID, hostID, vaultID, pdfPath, notebookPath)`.
    ///   Two notebooks backed by the same PDF never cross-seed or merge into each other.
    ///   Standalone launches remember their verified companion path so a transient lookup failure
    ///   still recovers and seeds the standalone companion's retained strokes.
    /// - **Idempotent highlights**: posted highlight fingerprints prevent duplicate `POST /annotations`.
    @discardableResult
    public func saveDirectPdfSessionResult(
        profile: ServerProfile?,
        vaultID: String,
        hostID: String?,
        pdfPath: String,
        notebookPath: String?,
        entries: [NativeVaultTreeEntry],
        pages: [NativePdfInkPageResult],
        highlightAction: NativePdfInkActionPayload? = nil,
        adoptUnresolvedStandalone: Bool = false,
        seededPageSequences: [Int: UInt64] = [:]
    ) async -> NativeDirectPdfSaveReport {
        let actionableHighlight = (highlightAction?.kind == .highlightAnnotate) ? highlightAction : nil
        guard AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked: isEffectivelyLocked),
              let profile else {
            return NativeDirectPdfSaveReport(
                notebookPath: notebookPath,
                createdCompanion: false,
                savedPages: [],
                failedPages: pages.map {
                    NativeDirectPdfPageFailure(page: $0.page, message: "Unlock PocketAgent to save PDF ink.", pageResult: $0)
                },
                savedHighlightAnnotation: false,
                highlightError: actionableHighlight != nil ? "Unlock PocketAgent to save annotation." : nil
            )
        }

        let scope = NativePendingPdfTargetScope(
            serverID: profile.id,
            hostID: hostID,
            vaultID: vaultID,
            pdfPath: pdfPath
        )
        let initialKey = NativePendingPdfSessionKey(scope: scope, notebookPath: notebookPath)
        let nilStandaloneKey = NativePendingPdfSessionKey(scope: scope, notebookPath: nil)
        let shouldAdoptNil = (initialKey.notebookPath == nil) || adoptUnresolvedStandalone

        // Fast no-op check ONLY when nothing is incoming, nothing is retained, and no save is
        // already queued/running for this scope.
        let hasPendingNow = pendingPdfStore.hasPendingSessionForOpen(
            serverID: profile.id,
            hostID: hostID,
            vaultID: vaultID,
            pdfPath: pdfPath,
            notebookPath: initialKey.notebookPath,
            adoptUnresolvedStandalone: shouldAdoptNil
        )
        if pages.isEmpty && actionableHighlight == nil && !hasPendingNow && !pendingPdfStore.isSaving(scope: scope) {
            return NativeDirectPdfSaveReport(
                notebookPath: initialKey.notebookPath,
                createdCompanion: false,
                savedPages: [],
                failedPages: [],
                savedHighlightAnnotation: false,
                highlightError: nil
            )
        }

        // Capture monotonic edit sequence and discard generations AT SUBMISSION TIME
        // (before waiting in the FIFO queue) so merge order always equals edit order.
        let submissionEditSeq = pendingPdfStore.allocateEditSequence()
        let submissionInitialDiscardGen = pendingPdfStore.discardGeneration(for: initialKey)
        let submissionNilDiscardGen = pendingPdfStore.discardGeneration(for: nilStandaloneKey)

        guard let startSecurityGen = await pendingPdfStore.acquireSaveSlot(scope: scope, key: initialKey) else {
            return NativeDirectPdfSaveReport(
                notebookPath: initialKey.notebookPath,
                createdCompanion: false,
                savedPages: [],
                failedPages: pages.map {
                    NativeDirectPdfPageFailure(page: $0.page, message: "Unlock PocketAgent to save PDF ink.", pageResult: $0)
                },
                savedHighlightAnnotation: false,
                highlightError: actionableHighlight != nil ? "Unlock PocketAgent to save annotation." : nil
            )
        }
        var trackedSavingKeys: [NativePendingPdfSessionKey] = [initialKey]
        defer {
            pendingPdfStore.releaseSaveSlot(
                scope: scope,
                keys: trackedSavingKeys,
                securityGeneration: startSecurityGen
            )
        }

        // Re-check security & discard boundaries after waiting in the queue.
        guard !isEffectivelyLocked, pendingPdfStore.securityGeneration == startSecurityGen else {
            return NativeDirectPdfSaveReport(
                notebookPath: initialKey.notebookPath,
                createdCompanion: false,
                savedPages: [],
                failedPages: [],
                savedHighlightAnnotation: false,
                highlightError: nil
            )
        }
        if pendingPdfStore.discardGeneration(for: initialKey) != submissionInitialDiscardGen {
            return NativeDirectPdfSaveReport(
                notebookPath: initialKey.notebookPath,
                createdCompanion: false,
                savedPages: [],
                failedPages: [],
                savedHighlightAnnotation: false,
                highlightError: nil
            )
        }

        // Resolve target companion notebook if this is a standalone launch with nil notebookPath.
        var resolvedNotebookPath = initialKey.notebookPath
        var createdCompanion = false
        if resolvedNotebookPath == nil {
            do {
                let ensured = try await ensureVerifiedStandalonePdfCompanion(
                    profile: profile,
                    vaultID: vaultID,
                    hostID: hostID,
                    pdfPath: scope.pdfPath,
                    entries: entries
                )
                guard !isEffectivelyLocked, pendingPdfStore.securityGeneration == startSecurityGen else {
                    return NativeDirectPdfSaveReport(
                        notebookPath: nil,
                        createdCompanion: false,
                        savedPages: [],
                        failedPages: [],
                        savedHighlightAnnotation: false,
                        highlightError: nil
                    )
                }
                resolvedNotebookPath = ensured.notebookPath
                createdCompanion = ensured.created
            } catch let err as NativeNotesError where err == .unauthorized {
                if pendingPdfStore.securityGeneration == startSecurityGen {
                    clearAll()
                    (onUnauthorized ?? pendingPdfStore.onUnauthorized)?()
                }
                return NativeDirectPdfSaveReport(
                    notebookPath: nil,
                    createdCompanion: false,
                    savedPages: [],
                    failedPages: [],
                    savedHighlightAnnotation: false,
                    highlightError: nil
                )
            } catch {
                guard !isEffectivelyLocked, pendingPdfStore.securityGeneration == startSecurityGen else {
                    return NativeDirectPdfSaveReport(
                        notebookPath: nil,
                        createdCompanion: false,
                        savedPages: [],
                        failedPages: [],
                        savedHighlightAnnotation: false,
                        highlightError: nil
                    )
                }
                let msg = error.localizedDescription
                let existingNil = (pendingPdfStore.discardGeneration(for: nilStandaloneKey) == submissionNilDiscardGen)
                    ? pendingPdfStore.session(for: nilStandaloneKey)
                    : nil
                let mergedNilPages = Self.mergeIncomingPages(
                    retained: existingNil?.retainedPages ?? [],
                    incoming: pages,
                    incomingSequence: submissionEditSeq,
                    seededPageSequences: seededPageSequences
                )
                let mergedNilHighlights = NativePendingPdfUnsavedSession.mergeHighlightActions(
                    existing: existingNil?.unsavedHighlightActions ?? [],
                    incoming: actionableHighlight.map { [$0] } ?? []
                )
                let failures = mergedNilPages.map {
                    NativeDirectPdfPageFailure(page: $0.page, message: msg, pageResult: $0.pageResult)
                }
                let failedHighlights = mergedNilHighlights.map { ($0, msg) }
                pendingPdfStore.commitSerializedOutcome(
                    key: nilStandaloneKey,
                    adoptedNilKey: nil,
                    failedPages: mergedNilPages.map { ($0, msg) },
                    failedHighlights: failedHighlights,
                    isStandaloneCompanion: true,
                    expectedDiscardGeneration: submissionNilDiscardGen,
                    securityGeneration: startSecurityGen
                )
                return NativeDirectPdfSaveReport(
                    notebookPath: nil,
                    createdCompanion: false,
                    savedPages: [],
                    failedPages: failures,
                    savedHighlightAnnotation: false,
                    highlightError: !mergedNilHighlights.isEmpty ? msg : nil
                )
            }
        }

        guard let targetNotebook = resolvedNotebookPath else {
            return NativeDirectPdfSaveReport(
                notebookPath: nil,
                createdCompanion: false,
                savedPages: [],
                failedPages: [],
                savedHighlightAnnotation: false,
                highlightError: nil
            )
        }

        if shouldAdoptNil {
            pendingPdfStore.recordStandaloneCompanion(
                targetNotebook,
                for: scope,
                securityGeneration: startSecurityGen
            )
        }

        let targetKey = NativePendingPdfSessionKey(scope: scope, notebookPath: targetNotebook)
        if targetKey != initialKey {
            pendingPdfStore.addTrackedSavingKey(targetKey, securityGeneration: startSecurityGen)
            trackedSavingKeys.append(targetKey)
        }
        let targetDiscardGen = (targetKey == initialKey)
            ? submissionInitialDiscardGen
            : pendingPdfStore.discardGeneration(for: targetKey)

        // Read freshly-settled retained state NOW (after any earlier queued save has finished!)
        // and merge in monotonic `editSequence` order.
        let retainedTargetSession = pendingPdfStore.session(for: targetKey)
        let retainedNilSession: NativePendingPdfUnsavedSession? =
            (shouldAdoptNil
                && targetKey != nilStandaloneKey
                && pendingPdfStore.discardGeneration(for: nilStandaloneKey) == submissionNilDiscardGen)
            ? pendingPdfStore.session(for: nilStandaloneKey)
            : nil

        // 1. Merge retainedTarget + retainedNil strictly by ascending editSequence (unseeded additive merge
        //    so an older unresolved standalone session can NEVER overwrite newer notebook ink!).
        let combinedRetainedPages = Self.mergeRetainedPageLists(
            retainedTargetSession?.retainedPages ?? [],
            retainedNilSession?.retainedPages ?? []
        )
        // 2. Fold incoming pages on top using `seededPageSequences` to distinguish seeded re-edits
        //    (which may intentionally erase strokes) from unseeded edits (which merge additively!).
        let workPages = Self.mergeIncomingPages(
            retained: combinedRetainedPages,
            incoming: pages,
            incomingSequence: submissionEditSeq,
            seededPageSequences: seededPageSequences
        )
        let workHighlights = NativePendingPdfUnsavedSession.mergeHighlightActions(
            existing: NativePendingPdfUnsavedSession.mergeHighlightActions(
                existing: retainedTargetSession?.unsavedHighlightActions ?? [],
                incoming: retainedNilSession?.unsavedHighlightActions ?? []
            ),
            incoming: actionableHighlight.map { [$0] } ?? []
        )

        guard !workPages.isEmpty || !workHighlights.isEmpty else {
            return NativeDirectPdfSaveReport(
                notebookPath: targetNotebook,
                createdCompanion: createdCompanion,
                savedPages: [],
                failedPages: [],
                savedHighlightAnnotation: false,
                highlightError: nil
            )
        }

        var savedPages: [Int] = []
        var failedRetainedPages: [(retained: NativePendingPdfRetainedPage, message: String)] = []

        for retainedPage in workPages {
            guard !isEffectivelyLocked, pendingPdfStore.securityGeneration == startSecurityGen else { break }
            let pageResult = retainedPage.pageResult
            var savedThisPage = false
            var lastErrorMessage = "Failed to save page \(pageResult.page)."

            for attempt in 0..<2 {
                do {
                    let remote = try await service.fetchNotebookPage(
                        profile: profile,
                        vaultID: vaultID,
                        hostID: hostID,
                        notebookPath: targetNotebook,
                        page: pageResult.page
                    )
                    guard !isEffectivelyLocked, pendingPdfStore.securityGeneration == startSecurityGen else { break }
                    if remote.isReadOnlyInvalid {
                        lastErrorMessage = remote.error ?? "Page \(pageResult.page) ink file is invalid on server and read-only."
                        break
                    }
                    _ = try await service.saveNotebookPage(
                        profile: profile,
                        vaultID: vaultID,
                        hostID: hostID,
                        notebookPath: targetNotebook,
                        pageResult: pageResult,
                        existingStrokes: remote.strokes,
                        existingTombstones: remote.tombstones,
                        preservedExtrasJSON: remote.preservedExtrasJSON,
                        baseVersion: remote.version
                    )
                    savedThisPage = true
                    break
                } catch let err as NativeNotesError where err == .unauthorized {
                    if pendingPdfStore.securityGeneration == startSecurityGen {
                        clearAll()
                        (onUnauthorized ?? pendingPdfStore.onUnauthorized)?()
                    }
                    return NativeDirectPdfSaveReport(
                        notebookPath: targetNotebook,
                        createdCompanion: createdCompanion,
                        savedPages: savedPages,
                        failedPages: [],
                        savedHighlightAnnotation: false,
                        highlightError: nil
                    )
                } catch let err as NativeNotesError {
                    if case .versionConflict(_, _, let msg) = err {
                        lastErrorMessage = msg
                        if attempt == 0 {
                            continue
                        }
                    } else {
                        lastErrorMessage = err.errorDescription ?? lastErrorMessage
                    }
                    break
                } catch {
                    lastErrorMessage = error.localizedDescription
                    break
                }
            }

            if savedThisPage {
                savedPages.append(pageResult.page)
            } else {
                failedRetainedPages.append((retained: retainedPage, message: lastErrorMessage))
            }
        }

        var savedHighlightsCount = 0
        var failedHighlights: [(action: NativePdfInkActionPayload, message: String)] = []
        for action in workHighlights {
            guard !isEffectivelyLocked, pendingPdfStore.securityGeneration == startSecurityGen else { break }
            // Idempotency: never double-post an already-succeeded highlight action.
            if pendingPdfStore.hasPostedHighlight(action, for: targetKey) {
                savedHighlightsCount += 1
                continue
            }
            do {
                _ = try await service.savePdfHighlightAnnotation(
                    profile: profile,
                    vaultID: vaultID,
                    hostID: hostID,
                    notePath: targetNotebook,
                    action: action
                )
                pendingPdfStore.markHighlightPosted(
                    action,
                    for: targetKey,
                    securityGeneration: startSecurityGen
                )
                savedHighlightsCount += 1
            } catch let err as NativeNotesError where err == .unauthorized {
                if pendingPdfStore.securityGeneration == startSecurityGen {
                    clearAll()
                    (onUnauthorized ?? pendingPdfStore.onUnauthorized)?()
                }
                return NativeDirectPdfSaveReport(
                    notebookPath: targetNotebook,
                    createdCompanion: createdCompanion,
                    savedPages: savedPages,
                    failedPages: [],
                    savedHighlightAnnotation: savedHighlightsCount > 0,
                    highlightError: nil
                )
            } catch {
                failedHighlights.append((action: action, message: error.localizedDescription))
            }
        }

        let failedPages = failedRetainedPages.map {
            NativeDirectPdfPageFailure(
                page: $0.retained.page,
                message: $0.message,
                pageResult: $0.retained.pageResult
            )
        }
        let firstHighlightErr = failedHighlights.first?.message

        guard !isEffectivelyLocked, pendingPdfStore.securityGeneration == startSecurityGen else {
            return NativeDirectPdfSaveReport(
                notebookPath: targetNotebook,
                createdCompanion: createdCompanion,
                savedPages: savedPages,
                failedPages: failedPages,
                savedHighlightAnnotation: savedHighlightsCount > 0,
                highlightError: firstHighlightErr
            )
        }

        pendingPdfStore.commitSerializedOutcome(
            key: targetKey,
            adoptedNilKey: (retainedNilSession != nil) ? nilStandaloneKey : nil,
            failedPages: failedRetainedPages,
            failedHighlights: failedHighlights,
            isStandaloneCompanion: shouldAdoptNil || (retainedTargetSession?.isStandaloneCompanion == true),
            expectedDiscardGeneration: targetDiscardGen,
            securityGeneration: startSecurityGen
        )

        return NativeDirectPdfSaveReport(
            notebookPath: targetNotebook,
            createdCompanion: createdCompanion,
            savedPages: savedPages,
            failedPages: failedPages,
            savedHighlightAnnotation: savedHighlightsCount > 0,
            highlightError: firstHighlightErr
        )
    }

    @discardableResult
    public func retryPendingUnsavedPdfSession(
        key: NativePendingPdfSessionKey,
        profile: ServerProfile?,
        entries: [NativeVaultTreeEntry]
    ) async -> NativeDirectPdfSaveReport? {
        guard let profile,
              let pending = pendingPdfStore.session(for: key),
              pending.serverID == profile.id else {
            return nil
        }
        return await saveDirectPdfSessionResult(
            profile: profile,
            vaultID: pending.vaultID,
            hostID: pending.hostID,
            pdfPath: pending.pdfPath,
            notebookPath: pending.notebookPath,
            entries: entries,
            pages: [],
            highlightAction: nil,
            adoptUnresolvedStandalone: pending.notebookPath == nil || pending.isStandaloneCompanion
        )
    }

    public func discardPendingUnsavedPdfSession(key: NativePendingPdfSessionKey) {
        pendingPdfStore.discard(key: key)
    }

    public func discardAllPendingUnsavedPdfSessions() {
        pendingPdfStore.clearAll()
    }

    private static func mergeRetainedPageLists(
        _ first: [NativePendingPdfRetainedPage],
        _ second: [NativePendingPdfRetainedPage]
    ) -> [NativePendingPdfRetainedPage] {
        var byPage: [Int: NativePendingPdfRetainedPage] = [:]
        for item in first {
            byPage[item.page] = item
        }
        for item in second {
            if let existing = byPage[item.page] {
                byPage[item.page] = NativePendingPdfRetainedPage.merge(
                    lhs: existing,
                    rhs: item,
                    newerWasSeededFromOlder: false
                )
            } else {
                byPage[item.page] = item
            }
        }
        return byPage.values.sorted { $0.page < $1.page }
    }

    private static func mergeIncomingPages(
        retained: [NativePendingPdfRetainedPage],
        incoming: [NativePdfInkPageResult],
        incomingSequence: UInt64,
        seededPageSequences: [Int: UInt64]
    ) -> [NativePendingPdfRetainedPage] {
        var byPage: [Int: NativePendingPdfRetainedPage] = [:]
        for item in retained {
            byPage[item.page] = item
        }
        for pageResult in incoming {
            let incomingItem = NativePendingPdfRetainedPage(
                pageResult: pageResult,
                editSequence: incomingSequence
            )
            if let existing = byPage[pageResult.page] {
                let wasSeededFromExisting = (seededPageSequences[pageResult.page] == existing.editSequence)
                byPage[pageResult.page] = NativePendingPdfRetainedPage.merge(
                    lhs: existing,
                    rhs: incomingItem,
                    newerWasSeededFromOlder: wasSeededFromExisting
                )
            } else {
                byPage[pageResult.page] = incomingItem
            }
        }
        return byPage.values.sorted { $0.page < $1.page }
    }
}

/// Serialization and standalone-companion scope for a single vault PDF file.
public struct NativePendingPdfTargetScope: Hashable, Equatable, Sendable {
    public let serverID: UUID
    public let hostID: String?
    public let vaultID: String
    public let pdfPath: String

    public init(
        serverID: UUID,
        hostID: String?,
        vaultID: String,
        pdfPath: String
    ) {
        self.serverID = serverID
        let trimmedHost = hostID?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.hostID = (trimmedHost?.isEmpty == false) ? trimmedHost : nil
        self.vaultID = vaultID.trimmingCharacters(in: .whitespacesAndNewlines)
        self.pdfPath = NativeNotesPathPolicy.normalizeSafeVaultPath(pdfPath)
            ?? pdfPath.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

public struct NativePendingPdfSessionKey: Hashable, Equatable, Sendable {
    public let serverID: UUID
    public let hostID: String?
    public let vaultID: String
    public let pdfPath: String
    /// Normalized companion `.ink.md` path, or `nil` ONLY when a standalone `.pdf` save
    /// failed before its companion notebook could be resolved/created.
    public let notebookPath: String?

    public var targetScope: NativePendingPdfTargetScope {
        NativePendingPdfTargetScope(
            serverID: serverID,
            hostID: hostID,
            vaultID: vaultID,
            pdfPath: pdfPath
        )
    }

    public init(
        scope: NativePendingPdfTargetScope,
        notebookPath: String? = nil
    ) {
        self.serverID = scope.serverID
        self.hostID = scope.hostID
        self.vaultID = scope.vaultID
        self.pdfPath = scope.pdfPath
        if let rawNotebook = notebookPath?.trimmingCharacters(in: .whitespacesAndNewlines),
           !rawNotebook.isEmpty {
            self.notebookPath = NativeNotesPathPolicy.normalizeSafeVaultPath(rawNotebook) ?? rawNotebook
        } else {
            self.notebookPath = nil
        }
    }

    public init(
        serverID: UUID,
        hostID: String?,
        vaultID: String,
        pdfPath: String,
        notebookPath: String? = nil
    ) {
        let scope = NativePendingPdfTargetScope(
            serverID: serverID,
            hostID: hostID,
            vaultID: vaultID,
            pdfPath: pdfPath
        )
        self.init(scope: scope, notebookPath: notebookPath)
    }
}

/// Retained unsaved page paired with its strictly monotonic submission `editSequence`.
public struct NativePendingPdfRetainedPage: Equatable, Sendable {
    public let pageResult: NativePdfInkPageResult
    public let editSequence: UInt64

    public var page: Int { pageResult.page }

    public init(pageResult: NativePdfInkPageResult, editSequence: UInt64) {
        self.pageResult = pageResult
        self.editSequence = editSequence
    }

    /// Single source of truth for merging two versions of the same page.
    ///
    /// Always orders `(older, newer)` by `editSequence`.
    /// - When `newerWasSeededFromOlder == true`: `newer` was edited directly on top of `older`'s
    ///   canvas, so `newer.pageResult.strokes` supersedes `older` while unioning `deletedStrokeIds`.
    /// - When `newerWasSeededFromOlder == false`: `newer` was NOT seeded from `older` (e.g.
    ///   companion lookup failed or an older unresolved standalone session is being combined with
    ///   newer notebook ink). Strokes are merged **additively** by stroke ID (preserving all
    ///   distinct strokes from `older` not explicitly erased by `newer`, with `newer` winning on
    ///   matching stroke IDs) so neither edit can silently wipe out the other.
    public static func merge(
        lhs: NativePendingPdfRetainedPage,
        rhs: NativePendingPdfRetainedPage,
        newerWasSeededFromOlder: Bool
    ) -> NativePendingPdfRetainedPage {
        let (older, newer): (NativePendingPdfRetainedPage, NativePendingPdfRetainedPage) =
            (lhs.editSequence <= rhs.editSequence) ? (lhs, rhs) : (rhs, lhs)

        let combinedStrokes: [NativePdfInkStroke]
        if newerWasSeededFromOlder {
            combinedStrokes = newer.pageResult.strokes
        } else {
            let newerExplicitDeletes = Set(newer.pageResult.deletedStrokeIds)
            var indexByID: [String: Int] = [:]
            var ordered: [NativePdfInkStroke] = []
            for stroke in older.pageResult.strokes where !newerExplicitDeletes.contains(stroke.id) {
                if let idx = indexByID[stroke.id] {
                    ordered[idx] = stroke
                } else {
                    indexByID[stroke.id] = ordered.count
                    ordered.append(stroke)
                }
            }
            for stroke in newer.pageResult.strokes {
                if let idx = indexByID[stroke.id] {
                    ordered[idx] = stroke
                } else {
                    indexByID[stroke.id] = ordered.count
                    ordered.append(stroke)
                }
            }
            combinedStrokes = ordered
        }

        let combinedStrokeIDs = Set(combinedStrokes.map(\.id))
        var mergedDeletes = Set(older.pageResult.deletedStrokeIds)
        mergedDeletes.formUnion(newer.pageResult.deletedStrokeIds)
        mergedDeletes.subtract(combinedStrokeIDs)

        let mergedResult = NativePdfInkPageResult(
            page: newer.pageResult.page,
            widthPt: newer.pageResult.widthPt,
            heightPt: newer.pageResult.heightPt,
            rotationDegrees: newer.pageResult.rotationDegrees,
            truncated: older.pageResult.truncated || newer.pageResult.truncated,
            seedComplete: older.pageResult.seedComplete && newer.pageResult.seedComplete,
            strokes: combinedStrokes,
            deletedStrokeIds: mergedDeletes.sorted()
        )
        return NativePendingPdfRetainedPage(
            pageResult: mergedResult,
            editSequence: newer.editSequence
        )
    }
}

/// Resolved launch context returned by `NativePendingPdfInkSessionStore.openContext(...)`
/// so `NativeNotesBrowserView` always seeds the exact right pages and records the exact
/// retained `editSequence` per page that was shown on screen.
public struct NativePendingPdfOpenContext: Equatable, Sendable {
    public let notebookPath: String?
    public let seedPages: [NativePdfInkPageSeed]
    public let seededPageSequences: [Int: UInt64]
    public let hasPendingSession: Bool
    public let adoptUnresolvedStandalone: Bool

    public init(
        notebookPath: String?,
        seedPages: [NativePdfInkPageSeed],
        seededPageSequences: [Int: UInt64],
        hasPendingSession: Bool,
        adoptUnresolvedStandalone: Bool
    ) {
        self.notebookPath = notebookPath
        self.seedPages = seedPages
        self.seededPageSequences = seededPageSequences
        self.hasPendingSession = hasPendingSession
        self.adoptUnresolvedStandalone = adoptUnresolvedStandalone
    }
}

public struct NativeDirectPdfPageFailure: Equatable, Sendable {
    public let page: Int
    public let message: String
    public let pageResult: NativePdfInkPageResult

    public init(page: Int, message: String, pageResult: NativePdfInkPageResult) {
        self.page = page
        self.message = message
        self.pageResult = pageResult
    }
}

public struct NativePendingPdfUnsavedSession: Identifiable, Equatable, Sendable {
    public var id: NativePendingPdfSessionKey { key }
    public let key: NativePendingPdfSessionKey
    public var serverID: UUID { key.serverID }
    public var vaultID: String { key.vaultID }
    public var hostID: String? { key.hostID }
    public var pdfPath: String { key.pdfPath }
    public var notebookPath: String? { key.notebookPath }
    public let retainedPages: [NativePendingPdfRetainedPage]
    public var unsavedPages: [NativePdfInkPageResult] { retainedPages.map(\.pageResult) }
    public var pageSequenceMap: [Int: UInt64] {
        Dictionary(uniqueKeysWithValues: retainedPages.map { ($0.page, $0.editSequence) })
    }
    public let unsavedHighlightActions: [NativePdfInkActionPayload]
    public var unsavedHighlightAction: NativePdfInkActionPayload? { unsavedHighlightActions.first }
    public let isStandaloneCompanion: Bool
    public let errorSummary: String
    public let updatedAt: Date

    public init(
        key: NativePendingPdfSessionKey,
        retainedPages: [NativePendingPdfRetainedPage],
        unsavedHighlightActions: [NativePdfInkActionPayload],
        isStandaloneCompanion: Bool = false,
        errorSummary: String,
        updatedAt: Date = Date()
    ) {
        self.key = key
        self.retainedPages = retainedPages.sorted { $0.page < $1.page }
        self.unsavedHighlightActions = unsavedHighlightActions
        self.isStandaloneCompanion = isStandaloneCompanion
        self.errorSummary = errorSummary
        self.updatedAt = updatedAt
    }

    public var seedPagesForReopen: [NativePdfInkPageSeed] {
        retainedPages.map {
            NativePdfInkPageSeed(
                page: $0.pageResult.page,
                widthPt: $0.pageResult.widthPt,
                heightPt: $0.pageResult.heightPt,
                strokes: $0.pageResult.strokes
            )
        }
    }

    /// Backwards-compatible seeded same-page merge helper delegating to `NativePendingPdfRetainedPage.merge`.
    public static func mergePageResult(
        existing: NativePdfInkPageResult,
        incoming: NativePdfInkPageResult
    ) -> NativePdfInkPageResult {
        NativePendingPdfRetainedPage.merge(
            lhs: NativePendingPdfRetainedPage(pageResult: existing, editSequence: 1),
            rhs: NativePendingPdfRetainedPage(pageResult: incoming, editSequence: 2),
            newerWasSeededFromOlder: true
        ).pageResult
    }

    /// Merges previously-retained unsaved highlight actions with incoming actions while
    /// preserving chronological order and avoiding exact duplicates.
    public static func mergeHighlightActions(
        existing: [NativePdfInkActionPayload],
        incoming: [NativePdfInkActionPayload]
    ) -> [NativePdfInkActionPayload] {
        var merged: [NativePdfInkActionPayload] = []
        for action in existing where action.kind == .highlightAnnotate {
            if !merged.contains(action) {
                merged.append(action)
            }
        }
        for action in incoming where action.kind == .highlightAnnotate {
            if !merged.contains(action) {
                merged.append(action)
            }
        }
        return merged
    }
}

/// Lightweight fingerprint for highlight-action idempotency (excludes large `cropPngBase64`).
private struct NativePendingPdfHighlightFingerprint: Hashable, Sendable {
    let page: Int
    let createdAt: String
    let selectedText: String?
    let remark: String?
    let color: String?
    let regionNorm: NativeInkRect?

    init(action: NativePdfInkActionPayload) {
        self.page = action.page
        self.createdAt = action.createdAt
        self.selectedText = action.selectedText
        self.remark = action.remark
        self.color = action.color
        self.regionNorm = action.regionNorm
    }
}

/// Strictly memory-only window-lived store retaining unsaved direct iPad PDF ink pages
/// and Pencil Pro **Highlight → Annotate** actions keyed by
/// `(serverID, hostID, vaultID, pdfPath, notebookPath)`.
///
/// Architecture:
/// - **Serialized FIFO save queue per PDF target scope**: overlapping saves wait in submission
///   order and merge with whatever the previous save actually retained. Saving state is
///   reference-counted per key & scope so Retry/Discard never re-enable while a queued save
///   is still pending.
/// - **Monotonic per-page `editSequence`**: single source of truth for merge order across
///   normal edits, unseeded additive merges, and unresolved standalone (`nil`) adoption.
/// - **Standalone companion cache**: remembers each standalone `.pdf`'s verified companion path
///   so a transient companion lookup failure still seeds and targets the right companion.
/// - **Fail-closed security wipes**: App Lock, logout, server switch, URL edit, and server
///   deletion atomically wipe all sessions, queues, sequences, companion caches, posted
///   highlight fingerprints, and discard generations, and resume any waiting queue tasks with
///   `false` so stale in-flight completions never resurrect wiped strokes.
@MainActor
public final class NativePendingPdfInkSessionStore: ObservableObject {
    @Published public private(set) var sessionsByKey: [NativePendingPdfSessionKey: NativePendingPdfUnsavedSession] = [:]
    @Published public private(set) var savingCountByKey: [NativePendingPdfSessionKey: Int] = [:]
    @Published public private(set) var savingCountByScope: [NativePendingPdfTargetScope: Int] = [:]
    @Published public private(set) var isLocked: Bool = false

    public private(set) var securityGeneration: UInt64 = 0
    public var onUnauthorized: (@MainActor () -> Void)?

    private struct QueueWaiter {
        let continuation: CheckedContinuation<Bool, Never>
    }

    private var nextEditSequence: UInt64 = 0
    private var discardGenerationByKey: [NativePendingPdfSessionKey: UInt64] = [:]
    private var standaloneCompanionByPdfScope: [NativePendingPdfTargetScope: String] = [:]
    private var postedHighlightFingerprintsByKey: [NativePendingPdfSessionKey: Set<NativePendingPdfHighlightFingerprint>] = [:]
    private var activeQueueScopes: Set<NativePendingPdfTargetScope> = []
    private var queueWaitersByScope: [NativePendingPdfTargetScope: [QueueWaiter]] = [:]
    private var idleWaitersByScope: [NativePendingPdfTargetScope: [CheckedContinuation<Void, Never>]] = [:]

    public init() {}

    public var isEmpty: Bool {
        sessionsByKey.isEmpty
    }

    public var isSavingAny: Bool {
        !isLocked && savingCountByScope.values.contains(where: { $0 > 0 })
    }

    public var allSessions: [NativePendingPdfUnsavedSession] {
        guard !isLocked else { return [] }
        return sessionsByKey.values.sorted { lhs, rhs in
            if lhs.updatedAt != rhs.updatedAt {
                return lhs.updatedAt > rhs.updatedAt
            }
            if lhs.pdfPath != rhs.pdfPath {
                return lhs.pdfPath < rhs.pdfPath
            }
            return (lhs.notebookPath ?? "") < (rhs.notebookPath ?? "")
        }
    }

    public func isSaving(key: NativePendingPdfSessionKey) -> Bool {
        guard !isLocked else { return false }
        return (savingCountByKey[key] ?? 0) > 0 || (savingCountByScope[key.targetScope] ?? 0) > 0
    }

    public func isSaving(scope: NativePendingPdfTargetScope) -> Bool {
        !isLocked && (savingCountByScope[scope] ?? 0) > 0
    }

    public func isSaving(
        serverID: UUID,
        hostID: String?,
        vaultID: String,
        pdfPath: String
    ) -> Bool {
        let scope = NativePendingPdfTargetScope(
            serverID: serverID,
            hostID: hostID,
            vaultID: vaultID,
            pdfPath: pdfPath
        )
        return isSaving(scope: scope)
    }

    public func isSavingAny(serverID: UUID, hostID: String?, vaultID: String) -> Bool {
        guard !isLocked else { return false }
        let normalizedHost = normalizeHostID(hostID)
        let trimmedVault = vaultID.trimmingCharacters(in: .whitespacesAndNewlines)
        return savingCountByScope.contains { scope, count in
            count > 0
                && scope.serverID == serverID
                && scope.hostID == normalizedHost
                && scope.vaultID == trimmedVault
        }
    }

    public func session(for key: NativePendingPdfSessionKey) -> NativePendingPdfUnsavedSession? {
        guard !isLocked else { return nil }
        return sessionsByKey[key]
    }

    public func session(
        serverID: UUID,
        hostID: String?,
        vaultID: String,
        pdfPath: String,
        notebookPath: String? = nil
    ) -> NativePendingPdfUnsavedSession? {
        let key = NativePendingPdfSessionKey(
            serverID: serverID,
            hostID: hostID,
            vaultID: vaultID,
            pdfPath: pdfPath,
            notebookPath: notebookPath
        )
        return session(for: key)
    }

    public func sessions(
        serverID: UUID,
        hostID: String?,
        vaultID: String
    ) -> [NativePendingPdfUnsavedSession] {
        guard !isLocked else { return [] }
        let normalizedHost = normalizeHostID(hostID)
        let trimmedVault = vaultID.trimmingCharacters(in: .whitespacesAndNewlines)
        return allSessions.filter {
            $0.serverID == serverID && $0.hostID == normalizedHost && $0.vaultID == trimmedVault
        }
    }

    /// Resolves the exact companion notebook path, reopen seed pages, and `seededPageSequences`
    /// for opening a PDF target.
    ///
    /// - Explicit `.ink.md` launches (`isStandaloneLaunch == false`) only ever match their exact
    ///   `notebookPath` (never another notebook backed by the same PDF).
    /// - Standalone `.pdf` launches (`isStandaloneLaunch == true`) record a verified companion
    ///   when available, and when companion lookup fails (`verifiedNotebookPath == nil`) recover
    ///   this PDF's own standalone companion (cached or default companion candidate) without
    ///   ever crossing into unrelated notebooks backed by the same PDF.
    public func openContext(
        serverID: UUID,
        hostID: String?,
        vaultID: String,
        pdfPath: String,
        verifiedNotebookPath: String?,
        isStandaloneLaunch: Bool
    ) -> NativePendingPdfOpenContext {
        guard !isLocked else {
            return NativePendingPdfOpenContext(
                notebookPath: nil,
                seedPages: [],
                seededPageSequences: [:],
                hasPendingSession: false,
                adoptUnresolvedStandalone: false
            )
        }
        let scope = NativePendingPdfTargetScope(
            serverID: serverID,
            hostID: hostID,
            vaultID: vaultID,
            pdfPath: pdfPath
        )
        let normalizedVerified: String? = {
            guard let raw = verifiedNotebookPath?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !raw.isEmpty else { return nil }
            return NativeNotesPathPolicy.normalizeSafeVaultPath(raw) ?? raw
        }()

        if !isStandaloneLaunch {
            let exactKey = NativePendingPdfSessionKey(scope: scope, notebookPath: normalizedVerified)
            let session = sessionsByKey[exactKey]
            return NativePendingPdfOpenContext(
                notebookPath: exactKey.notebookPath,
                seedPages: session?.seedPagesForReopen ?? [],
                seededPageSequences: session?.pageSequenceMap ?? [:],
                hasPendingSession: session != nil,
                adoptUnresolvedStandalone: exactKey.notebookPath == nil
            )
        }

        // Standalone `.pdf` launch:
        let effectiveNotebook: String?
        if let verified = normalizedVerified {
            standaloneCompanionByPdfScope[scope] = verified
            effectiveNotebook = verified
        } else {
            effectiveNotebook = recoverStandaloneCompanionPath(for: scope)
        }

        let exactKey = NativePendingPdfSessionKey(scope: scope, notebookPath: effectiveNotebook)
        let exactSession = sessionsByKey[exactKey]
        let nilKey = NativePendingPdfSessionKey(scope: scope, notebookPath: nil)
        let nilSession = (exactKey != nilKey) ? sessionsByKey[nilKey] : nil

        var combinedByPage: [Int: NativePendingPdfRetainedPage] = [:]
        for item in exactSession?.retainedPages ?? [] {
            combinedByPage[item.page] = item
        }
        for item in nilSession?.retainedPages ?? [] {
            if let existing = combinedByPage[item.page] {
                combinedByPage[item.page] = NativePendingPdfRetainedPage.merge(
                    lhs: existing,
                    rhs: item,
                    newerWasSeededFromOlder: false
                )
            } else {
                combinedByPage[item.page] = item
            }
        }
        let sorted = combinedByPage.values.sorted { $0.page < $1.page }
        let seeds = sorted.map {
            NativePdfInkPageSeed(
                page: $0.pageResult.page,
                widthPt: $0.pageResult.widthPt,
                heightPt: $0.pageResult.heightPt,
                strokes: $0.pageResult.strokes
            )
        }
        let seqMap = Dictionary(uniqueKeysWithValues: sorted.map { ($0.page, $0.editSequence) })
        return NativePendingPdfOpenContext(
            notebookPath: effectiveNotebook,
            seedPages: seeds,
            seededPageSequences: seqMap,
            hasPendingSession: exactSession != nil || nilSession != nil,
            adoptUnresolvedStandalone: true
        )
    }

    /// Convenience helper returning reopen seed pages for opening a PDF target.
    public func seedPagesForOpen(
        serverID: UUID,
        hostID: String?,
        vaultID: String,
        pdfPath: String,
        notebookPath: String?,
        adoptUnresolvedStandalone: Bool
    ) -> [NativePdfInkPageSeed] {
        openContext(
            serverID: serverID,
            hostID: hostID,
            vaultID: vaultID,
            pdfPath: pdfPath,
            verifiedNotebookPath: notebookPath,
            isStandaloneLaunch: adoptUnresolvedStandalone
        ).seedPages
    }

    public func hasPendingSessionForOpen(
        serverID: UUID,
        hostID: String?,
        vaultID: String,
        pdfPath: String,
        notebookPath: String?,
        adoptUnresolvedStandalone: Bool
    ) -> Bool {
        openContext(
            serverID: serverID,
            hostID: hostID,
            vaultID: vaultID,
            pdfPath: pdfPath,
            verifiedNotebookPath: notebookPath,
            isStandaloneLaunch: adoptUnresolvedStandalone
        ).hasPendingSession
    }

    /// Waits until all queued/in-flight saves for `(serverID, hostID, vaultID, pdfPath)` have
    /// completed (or a security wipe interrupts the wait).
    public func waitForIdle(
        serverID: UUID,
        hostID: String?,
        vaultID: String,
        pdfPath: String
    ) async {
        let scope = NativePendingPdfTargetScope(
            serverID: serverID,
            hostID: hostID,
            vaultID: vaultID,
            pdfPath: pdfPath
        )
        guard !isLocked, activeQueueScopes.contains(scope) else { return }
        await withCheckedContinuation { continuation in
            idleWaitersByScope[scope, default: []].append(continuation)
        }
    }

    // MARK: - Serialized Save Queue & State Mutation

    public func allocateEditSequence() -> UInt64 {
        nextEditSequence &+= 1
        return nextEditSequence
    }

    public func discardGeneration(for key: NativePendingPdfSessionKey) -> UInt64 {
        discardGenerationByKey[key] ?? 0
    }

    public func recordStandaloneCompanion(
        _ notebookPath: String,
        for scope: NativePendingPdfTargetScope,
        securityGeneration startSecurityGen: UInt64
    ) {
        guard !isLocked, securityGeneration == startSecurityGen else { return }
        let normalized = NativeNotesPathPolicy.normalizeSafeVaultPath(notebookPath) ?? notebookPath
        standaloneCompanionByPdfScope[scope] = normalized
    }

    public func acquireSaveSlot(
        scope: NativePendingPdfTargetScope,
        key: NativePendingPdfSessionKey
    ) async -> UInt64? {
        guard !isLocked else { return nil }
        let capturedSecurityGen = securityGeneration
        savingCountByScope[scope, default: 0] += 1
        savingCountByKey[key, default: 0] += 1

        if !activeQueueScopes.contains(scope) {
            activeQueueScopes.insert(scope)
            return capturedSecurityGen
        }

        let granted = await withCheckedContinuation { continuation in
            queueWaitersByScope[scope, default: []].append(QueueWaiter(continuation: continuation))
        }
        guard granted, !isLocked, securityGeneration == capturedSecurityGen else {
            return nil
        }
        return capturedSecurityGen
    }

    public func addTrackedSavingKey(
        _ key: NativePendingPdfSessionKey,
        securityGeneration startSecurityGen: UInt64
    ) {
        guard !isLocked, securityGeneration == startSecurityGen else { return }
        savingCountByKey[key, default: 0] += 1
    }

    public func releaseSaveSlot(
        scope: NativePendingPdfTargetScope,
        keys: [NativePendingPdfSessionKey],
        securityGeneration startSecurityGen: UInt64
    ) {
        guard securityGeneration == startSecurityGen else { return }

        for key in keys {
            if let cur = savingCountByKey[key] {
                if cur <= 1 {
                    savingCountByKey.removeValue(forKey: key)
                } else {
                    savingCountByKey[key] = cur - 1
                }
            }
        }
        if let curScope = savingCountByScope[scope] {
            if curScope <= 1 {
                savingCountByScope.removeValue(forKey: scope)
            } else {
                savingCountByScope[scope] = curScope - 1
            }
        }

        if var waiters = queueWaitersByScope[scope], !waiters.isEmpty {
            let nextWaiter = waiters.removeFirst()
            if waiters.isEmpty {
                queueWaitersByScope.removeValue(forKey: scope)
            } else {
                queueWaitersByScope[scope] = waiters
            }
            nextWaiter.continuation.resume(returning: true)
        } else {
            activeQueueScopes.remove(scope)
            if let idleWaiters = idleWaitersByScope.removeValue(forKey: scope) {
                for cont in idleWaiters {
                    cont.resume()
                }
            }
        }
    }

    public func hasPostedHighlight(
        _ action: NativePdfInkActionPayload,
        for key: NativePendingPdfSessionKey
    ) -> Bool {
        guard !isLocked else { return false }
        return postedHighlightFingerprintsByKey[key]?.contains(NativePendingPdfHighlightFingerprint(action: action)) == true
    }

    public func markHighlightPosted(
        _ action: NativePdfInkActionPayload,
        for key: NativePendingPdfSessionKey,
        securityGeneration startSecurityGen: UInt64
    ) {
        guard !isLocked, securityGeneration == startSecurityGen else { return }
        postedHighlightFingerprintsByKey[key, default: []].insert(NativePendingPdfHighlightFingerprint(action: action))
    }

    /// Commits the exact outcome of a serialized save holding the exclusive queue slot for `key.targetScope`.
    public func commitSerializedOutcome(
        key: NativePendingPdfSessionKey,
        adoptedNilKey: NativePendingPdfSessionKey?,
        failedPages: [(retained: NativePendingPdfRetainedPage, message: String)],
        failedHighlights: [(action: NativePdfInkActionPayload, message: String)],
        isStandaloneCompanion: Bool,
        expectedDiscardGeneration: UInt64,
        securityGeneration startSecurityGen: UInt64
    ) {
        guard !isLocked, securityGeneration == startSecurityGen else { return }

        if let nilKey = adoptedNilKey, nilKey != key {
            sessionsByKey.removeValue(forKey: nilKey)
        }

        // If the user explicitly discarded `key` while this save was running, do not resurrect it.
        guard (discardGenerationByKey[key] ?? 0) == expectedDiscardGeneration else {
            return
        }

        if failedPages.isEmpty && failedHighlights.isEmpty {
            sessionsByKey.removeValue(forKey: key)
            return
        }

        var parts: [String] = []
        if !failedPages.isEmpty {
            let pageList = failedPages.map { "p.\($0.retained.page)" }.joined(separator: ", ")
            parts.append("Failed to save \(pageList): \(failedPages[0].message)")
        }
        if !failedHighlights.isEmpty {
            parts.append("Highlight annotation failed: \(failedHighlights[0].message)")
        }

        sessionsByKey[key] = NativePendingPdfUnsavedSession(
            key: key,
            retainedPages: failedPages.map(\.retained),
            unsavedHighlightActions: failedHighlights.map(\.action),
            isStandaloneCompanion: isStandaloneCompanion,
            errorSummary: parts.joined(separator: " "),
            updatedAt: Date()
        )
    }

    public func discard(key: NativePendingPdfSessionKey) {
        sessionsByKey.removeValue(forKey: key)
        discardGenerationByKey[key, default: 0] &+= 1
    }

    // MARK: - Fail-Closed Security Boundaries

    public func setLocked(_ locked: Bool) {
        isLocked = locked
        if locked {
            wipeAllInternal()
        }
    }

    public func setAuthenticated(_ authenticated: Bool) {
        if !authenticated {
            wipeAllInternal()
        }
    }

    public func handleServerSwitched() {
        wipeAllInternal()
    }

    public func handleServerURLChanged() {
        wipeAllInternal()
    }

    public func handleServerDeleted() {
        wipeAllInternal()
    }

    public func clearAll() {
        wipeAllInternal()
    }

    private func wipeAllInternal() {
        securityGeneration &+= 1
        sessionsByKey.removeAll()
        savingCountByKey.removeAll()
        savingCountByScope.removeAll()
        discardGenerationByKey.removeAll()
        standaloneCompanionByPdfScope.removeAll()
        postedHighlightFingerprintsByKey.removeAll()
        nextEditSequence = 0
        activeQueueScopes.removeAll()

        let pendingQueueWaiters = queueWaitersByScope.values.flatMap { $0 }
        queueWaitersByScope.removeAll()
        for waiter in pendingQueueWaiters {
            waiter.continuation.resume(returning: false)
        }

        let pendingIdleWaiters = idleWaitersByScope.values.flatMap { $0 }
        idleWaitersByScope.removeAll()
        for cont in pendingIdleWaiters {
            cont.resume()
        }
    }

    private func recoverStandaloneCompanionPath(for scope: NativePendingPdfTargetScope) -> String? {
        if let cached = standaloneCompanionByPdfScope[scope],
           sessionsByKey[NativePendingPdfSessionKey(scope: scope, notebookPath: cached)] != nil {
            return cached
        }
        let standaloneRetained = allSessions.filter {
            $0.key.targetScope == scope && $0.notebookPath != nil && $0.isStandaloneCompanion
        }
        if let matched = standaloneRetained.first?.notebookPath {
            return matched
        }
        if let spec = NativeDirectPdfCompanionResolver.resolveSpec(pdfPath: scope.pdfPath) {
            let defaultCompanion = NativeDirectPdfCompanionResolver.plannedNotebookPath(
                dir: spec.dir,
                title: spec.baseTitle
            ).lowercased()
            if let matched = allSessions.first(where: {
                $0.key.targetScope == scope && $0.notebookPath?.lowercased() == defaultCompanion
            })?.notebookPath {
                return matched
            }
        }
        return nil
    }

    private func normalizeHostID(_ hostID: String?) -> String? {
        let trimmed = hostID?.trimmingCharacters(in: .whitespacesAndNewlines)
        return (trimmed?.isEmpty == false) ? trimmed : nil
    }
}

public struct NativeDirectPdfSaveReport: Equatable, Sendable {
    public let notebookPath: String?
    public let createdCompanion: Bool
    public let savedPages: [Int]
    public let failedPages: [NativeDirectPdfPageFailure]
    public let savedHighlightAnnotation: Bool
    public let highlightError: String?

    public var hasFailures: Bool {
        !failedPages.isEmpty || highlightError != nil
    }
}

/// Snapshot captured before any `await` in a deferred iPad PDF launch path (`PA-459`).
public struct NativePdfLaunchToken: Equatable, Sendable {
    public let launchGeneration: UInt64
    public let securityGeneration: UInt64
    public let profileID: UUID
    public let profileURLString: String
    public let vaultID: String
    public let hostID: String?

    public init(
        launchGeneration: UInt64,
        securityGeneration: UInt64,
        profileID: UUID,
        profileURLString: String,
        vaultID: String,
        hostID: String?
    ) {
        self.launchGeneration = launchGeneration
        self.securityGeneration = securityGeneration
        self.profileID = profileID
        self.profileURLString = profileURLString
        self.vaultID = vaultID
        self.hostID = hostID
    }
}

/// Pure supersession guard ensuring a deferred iPad PDF launch (waiting on `waitForIdle`,
/// companion lookup, or notebook manifest read) never dismisses an already-open PDF canvas,
/// never runs a stale Full WebView fallback, and never presents a PDF from a previous
/// server/profile or pre-wipe context (`PA-459`).
public enum NativePdfLaunchGuard {
    public enum Decision: Equatable, Sendable {
        case proceed
        case blockedByAppLock
        case supersededBySecurityWipe
        case supersededByProfileOrScopeChange
        case supersededByNewerAction
        case blockedByActiveCanvas
    }

    public static func evaluate(
        captured: NativePdfLaunchToken,
        currentLaunchGeneration: UInt64,
        currentSecurityGeneration: UInt64,
        currentProfileID: UUID,
        currentProfileURLString: String,
        currentVaultID: String,
        currentHostID: String?,
        isLocked: Bool,
        hasActiveCanvas: Bool
    ) -> Decision {
        if isLocked {
            return .blockedByAppLock
        }
        if currentSecurityGeneration != captured.securityGeneration {
            return .supersededBySecurityWipe
        }
        if currentProfileID != captured.profileID
            || currentProfileURLString != captured.profileURLString
            || currentVaultID != captured.vaultID
            || currentHostID != captured.hostID {
            return .supersededByProfileOrScopeChange
        }
        if currentLaunchGeneration != captured.launchGeneration {
            return .supersededByNewerAction
        }
        if hasActiveCanvas {
            return .blockedByActiveCanvas
        }
        return .proceed
    }
}
