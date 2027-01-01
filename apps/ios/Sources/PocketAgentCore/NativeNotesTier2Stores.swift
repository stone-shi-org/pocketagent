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
    /// - Keeps pending unsaved sessions keyed per `(serverID, hostID, vaultID, pdfPath, notebookPath)`
    ///   in the window-lived `pendingPdfStore`, so saving PDF B never clears PDF A, two notebooks
    ///   backed by the same PDF never cross-contaminate, and failures occurring after leaving the
    ///   Notes view remain recorded when returning.
    /// - Snapshots per-page revisions at save start and reconciles against that snapshot (never
    ///   against the merged upload payload), so re-editing a pending page cleanly removes it on
    ///   success or retains the newest edit on failure while still preserving genuine concurrent writes.
    /// - When a standalone `.pdf` previously failed before its companion notebook existed (`notebookPath == nil`),
    ///   adopts that unresolved standalone session once the verified companion resolves (only for
    ///   standalone launches or `notebookPath == nil`, never into an unrelated notebook).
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
        adoptUnresolvedStandalone: Bool = false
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

        let initialKey = NativePendingPdfSessionKey(
            serverID: profile.id,
            hostID: hostID,
            vaultID: vaultID,
            pdfPath: pdfPath,
            notebookPath: notebookPath
        )
        let nilStandaloneKey = NativePendingPdfSessionKey(
            serverID: profile.id,
            hostID: hostID,
            vaultID: vaultID,
            pdfPath: pdfPath,
            notebookPath: nil
        )
        let shouldAdoptNil = (initialKey.notebookPath == nil) || adoptUnresolvedStandalone

        // Snapshot retained state AT SAVE START (before any network call) so reconciliation
        // distinguishes our own re-edit from a genuine concurrent write while in flight.
        let initialBaseline = pendingPdfStore.snapshot(for: initialKey)
        let adoptedNilBaseline: NativePendingPdfSessionSnapshot? =
            (shouldAdoptNil && initialKey != nilStandaloneKey && pendingPdfStore.session(for: nilStandaloneKey) != nil)
            ? pendingPdfStore.snapshot(for: nilStandaloneKey)
            : nil

        var preMergedPages = Array(initialBaseline.pagesByNumber.values)
        var preMergedHighlights = initialBaseline.highlightActions
        if let nilSnap = adoptedNilBaseline {
            preMergedPages = NativePendingPdfUnsavedSession.mergePages(
                existing: preMergedPages,
                incoming: Array(nilSnap.pagesByNumber.values)
            )
            preMergedHighlights = NativePendingPdfUnsavedSession.mergeHighlightActions(
                existing: preMergedHighlights,
                incoming: nilSnap.highlightActions
            )
        }
        var mergedPages = NativePendingPdfUnsavedSession.mergePages(
            existing: preMergedPages,
            incoming: pages
        )
        var mergedHighlights = NativePendingPdfUnsavedSession.mergeHighlightActions(
            existing: preMergedHighlights,
            incoming: actionableHighlight.map { [$0] } ?? []
        )

        guard !mergedPages.isEmpty || !mergedHighlights.isEmpty else {
            return NativeDirectPdfSaveReport(
                notebookPath: initialKey.notebookPath,
                createdCompanion: false,
                savedPages: [],
                failedPages: [],
                savedHighlightAnnotation: false,
                highlightError: nil
            )
        }

        guard let startSecurityGen = pendingPdfStore.beginSaving(key: initialKey) else {
            return NativeDirectPdfSaveReport(
                notebookPath: initialKey.notebookPath,
                createdCompanion: false,
                savedPages: [],
                failedPages: mergedPages.map {
                    NativeDirectPdfPageFailure(page: $0.page, message: "Unlock PocketAgent to save PDF ink.", pageResult: $0)
                },
                savedHighlightAnnotation: false,
                highlightError: !mergedHighlights.isEmpty ? "Unlock PocketAgent to save annotation." : nil
            )
        }
        var activeSavingKeys: [NativePendingPdfSessionKey] = [initialKey]
        defer {
            for k in activeSavingKeys {
                pendingPdfStore.endSaving(key: k, securityGeneration: startSecurityGen)
            }
        }

        var resolvedNotebookPath = initialKey.notebookPath
        var createdCompanion = false
        if resolvedNotebookPath == nil {
            do {
                let ensured = try await ensureVerifiedStandalonePdfCompanion(
                    profile: profile,
                    vaultID: vaultID,
                    hostID: hostID,
                    pdfPath: initialKey.pdfPath,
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
                let failures = mergedPages.map {
                    NativeDirectPdfPageFailure(page: $0.page, message: msg, pageResult: $0)
                }
                let failedHighlights = mergedHighlights.map { ($0, msg) }
                pendingPdfStore.recordSaveOutcome(
                    key: initialKey,
                    baseline: initialBaseline,
                    adoptedNilBaseline: nil,
                    savedPages: [],
                    failedPages: failures,
                    savedHighlights: [],
                    failedHighlights: failedHighlights,
                    securityGeneration: startSecurityGen
                )
                return NativeDirectPdfSaveReport(
                    notebookPath: nil,
                    createdCompanion: false,
                    savedPages: [],
                    failedPages: failures,
                    savedHighlightAnnotation: false,
                    highlightError: !mergedHighlights.isEmpty ? msg : nil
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

        let targetKey = NativePendingPdfSessionKey(
            serverID: profile.id,
            hostID: hostID,
            vaultID: vaultID,
            pdfPath: pdfPath,
            notebookPath: targetNotebook
        )
        let targetBaseline: NativePendingPdfSessionSnapshot
        let effectiveAdoptedNilBaseline: NativePendingPdfSessionSnapshot?
        if targetKey == initialKey {
            targetBaseline = initialBaseline
            effectiveAdoptedNilBaseline = adoptedNilBaseline
        } else {
            // Standalone `nil` session resolved to `targetKey` (`targetNotebook`).
            // Snapshot `targetKey` (in case it already had retained pages for that exact notebook)
            // and merge so neither `targetKey`'s nor `nilStandaloneKey`'s pages are lost.
            if pendingPdfStore.beginSaving(key: targetKey) != nil {
                activeSavingKeys.append(targetKey)
            }
            targetBaseline = pendingPdfStore.snapshot(for: targetKey)
            effectiveAdoptedNilBaseline = initialBaseline
            if !targetBaseline.pagesByNumber.isEmpty {
                mergedPages = NativePendingPdfUnsavedSession.mergePages(
                    existing: Array(targetBaseline.pagesByNumber.values),
                    incoming: mergedPages
                )
            }
            if !targetBaseline.highlightActions.isEmpty {
                mergedHighlights = NativePendingPdfUnsavedSession.mergeHighlightActions(
                    existing: targetBaseline.highlightActions,
                    incoming: mergedHighlights
                )
            }
        }

        var savedPages: [Int] = []
        var failedPages: [NativeDirectPdfPageFailure] = []

        for pageResult in mergedPages {
            guard !isEffectivelyLocked, pendingPdfStore.securityGeneration == startSecurityGen else { break }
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
                failedPages.append(NativeDirectPdfPageFailure(
                    page: pageResult.page,
                    message: lastErrorMessage,
                    pageResult: pageResult
                ))
            }
        }

        var savedHighlights: [NativePdfInkActionPayload] = []
        var failedHighlights: [(action: NativePdfInkActionPayload, message: String)] = []
        for action in mergedHighlights {
            guard !isEffectivelyLocked, pendingPdfStore.securityGeneration == startSecurityGen else { break }
            do {
                _ = try await service.savePdfHighlightAnnotation(
                    profile: profile,
                    vaultID: vaultID,
                    hostID: hostID,
                    notePath: targetNotebook,
                    action: action
                )
                savedHighlights.append(action)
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
                    savedHighlightAnnotation: !savedHighlights.isEmpty,
                    highlightError: nil
                )
            } catch {
                failedHighlights.append((action: action, message: error.localizedDescription))
            }
        }

        let firstHighlightErr = failedHighlights.first?.message
        guard !isEffectivelyLocked, pendingPdfStore.securityGeneration == startSecurityGen else {
            return NativeDirectPdfSaveReport(
                notebookPath: targetNotebook,
                createdCompanion: createdCompanion,
                savedPages: savedPages,
                failedPages: failedPages,
                savedHighlightAnnotation: !savedHighlights.isEmpty,
                highlightError: firstHighlightErr
            )
        }

        pendingPdfStore.recordSaveOutcome(
            key: targetKey,
            baseline: targetBaseline,
            adoptedNilBaseline: effectiveAdoptedNilBaseline,
            savedPages: Set(savedPages),
            failedPages: failedPages,
            savedHighlights: savedHighlights,
            failedHighlights: failedHighlights,
            securityGeneration: startSecurityGen
        )

        return NativeDirectPdfSaveReport(
            notebookPath: targetNotebook,
            createdCompanion: createdCompanion,
            savedPages: savedPages,
            failedPages: failedPages,
            savedHighlightAnnotation: !savedHighlights.isEmpty,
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
            adoptUnresolvedStandalone: pending.notebookPath == nil
        )
    }

    public func discardPendingUnsavedPdfSession(key: NativePendingPdfSessionKey) {
        pendingPdfStore.discard(key: key)
    }

    public func discardAllPendingUnsavedPdfSessions() {
        pendingPdfStore.clearAll()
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

    public init(
        serverID: UUID,
        hostID: String?,
        vaultID: String,
        pdfPath: String,
        notebookPath: String? = nil
    ) {
        self.serverID = serverID
        let trimmedHost = hostID?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.hostID = (trimmedHost?.isEmpty == false) ? trimmedHost : nil
        self.vaultID = vaultID.trimmingCharacters(in: .whitespacesAndNewlines)
        self.pdfPath = NativeNotesPathPolicy.normalizeSafeVaultPath(pdfPath)
            ?? pdfPath.trimmingCharacters(in: .whitespacesAndNewlines)
        if let rawNotebook = notebookPath?.trimmingCharacters(in: .whitespacesAndNewlines),
           !rawNotebook.isEmpty {
            self.notebookPath = NativeNotesPathPolicy.normalizeSafeVaultPath(rawNotebook) ?? rawNotebook
        } else {
            self.notebookPath = nil
        }
    }
}

public struct NativePendingPdfSessionSnapshot: Equatable, Sendable {
    public let key: NativePendingPdfSessionKey
    public let pagesByNumber: [Int: NativePdfInkPageResult]
    public let pageRevisions: [Int: UInt64]
    public let highlightActions: [NativePdfInkActionPayload]
    public let discardGeneration: UInt64

    public init(
        key: NativePendingPdfSessionKey,
        pagesByNumber: [Int: NativePdfInkPageResult],
        pageRevisions: [Int: UInt64],
        highlightActions: [NativePdfInkActionPayload],
        discardGeneration: UInt64
    ) {
        self.key = key
        self.pagesByNumber = pagesByNumber
        self.pageRevisions = pageRevisions
        self.highlightActions = highlightActions
        self.discardGeneration = discardGeneration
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
    public let unsavedPages: [NativePdfInkPageResult]
    public let unsavedHighlightActions: [NativePdfInkActionPayload]
    public var unsavedHighlightAction: NativePdfInkActionPayload? { unsavedHighlightActions.first }
    public let errorSummary: String
    public let updatedAt: Date

    public init(
        key: NativePendingPdfSessionKey,
        unsavedPages: [NativePdfInkPageResult],
        unsavedHighlightActions: [NativePdfInkActionPayload],
        errorSummary: String,
        updatedAt: Date = Date()
    ) {
        self.key = key
        self.unsavedPages = unsavedPages.sorted { $0.page < $1.page }
        self.unsavedHighlightActions = unsavedHighlightActions
        self.errorSummary = errorSummary
        self.updatedAt = updatedAt
    }

    public var seedPagesForReopen: [NativePdfInkPageSeed] {
        unsavedPages.map {
            NativePdfInkPageSeed(
                page: $0.page,
                widthPt: $0.widthPt,
                heightPt: $0.heightPt,
                strokes: $0.strokes
            )
        }
    }

    /// Merges a newer edit on the same page on top of a previously-retained unsaved page.
    /// Keeps the user's latest `incoming.strokes`, unions `deletedStrokeIds` (excluding any
    /// stroke ID still present in `incoming.strokes`), and stays additive-safe by computing
    /// `seedComplete = existing.seedComplete && incoming.seedComplete`.
    public static func mergePageResult(
        existing: NativePdfInkPageResult,
        incoming: NativePdfInkPageResult
    ) -> NativePdfInkPageResult {
        let incomingStrokeIDs = Set(incoming.strokes.map(\.id))
        var mergedDeletes = Set(existing.deletedStrokeIds)
        mergedDeletes.formUnion(incoming.deletedStrokeIds)
        mergedDeletes.subtract(incomingStrokeIDs)
        return NativePdfInkPageResult(
            page: incoming.page,
            widthPt: incoming.widthPt,
            heightPt: incoming.heightPt,
            rotationDegrees: incoming.rotationDegrees,
            truncated: existing.truncated || incoming.truncated,
            seedComplete: existing.seedComplete && incoming.seedComplete,
            strokes: incoming.strokes,
            deletedStrokeIds: mergedDeletes.sorted()
        )
    }

    /// Merges previously-retained unsaved pages with newly exported pages for the same notebook,
    /// preserving untouched pending pages and merging same-page edits conservatively.
    public static func mergePages(
        existing: [NativePdfInkPageResult],
        incoming: [NativePdfInkPageResult]
    ) -> [NativePdfInkPageResult] {
        var byPage: [Int: NativePdfInkPageResult] = [:]
        for page in existing {
            byPage[page.page] = page
        }
        for page in incoming {
            if let prev = byPage[page.page] {
                byPage[page.page] = mergePageResult(existing: prev, incoming: page)
            } else {
                byPage[page.page] = page
            }
        }
        return byPage.values.sorted { $0.page < $1.page }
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

/// Strictly memory-only window-lived store retaining unsaved direct iPad PDF ink pages
/// and Pencil Pro **Highlight → Annotate** actions keyed by
/// `(serverID, hostID, vaultID, pdfPath, notebookPath)`.
///
/// Owned by `MacSessionTabStore` (mirroring `NativePromptQueueStore`) so retained unsaved
/// ink and in-flight failures survive `NativeNotesBrowserView` destruction/recreation when
/// switching tabs or navigating back to Home, while wiping atomically on App Lock, logout,
/// server switch, URL edit, and server deletion.
@MainActor
public final class NativePendingPdfInkSessionStore: ObservableObject {
    @Published public private(set) var sessionsByKey: [NativePendingPdfSessionKey: NativePendingPdfUnsavedSession] = [:]
    @Published public private(set) var savingKeys: Set<NativePendingPdfSessionKey> = []
    @Published public private(set) var isLocked: Bool = false

    public private(set) var securityGeneration: UInt64 = 0
    public var onUnauthorized: (@MainActor () -> Void)?

    private var nextPageRevision: UInt64 = 0
    private var pageRevisionsByKey: [NativePendingPdfSessionKey: [Int: UInt64]] = [:]
    private var discardGenerationByKey: [NativePendingPdfSessionKey: UInt64] = [:]

    public init() {}

    public var isEmpty: Bool {
        sessionsByKey.isEmpty
    }

    public var isSavingAny: Bool {
        !savingKeys.isEmpty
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
        !isLocked && savingKeys.contains(key)
    }

    public func isSavingAny(serverID: UUID, hostID: String?, vaultID: String) -> Bool {
        guard !isLocked else { return false }
        let normalizedHost = normalizeHostID(hostID)
        let trimmedVault = vaultID.trimmingCharacters(in: .whitespacesAndNewlines)
        return savingKeys.contains {
            $0.serverID == serverID && $0.hostID == normalizedHost && $0.vaultID == trimmedVault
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

    /// Returns merged reopen seed pages for opening a PDF target:
    /// - For an explicit `.ink.md` notebook (`adoptUnresolvedStandalone == false`), ONLY
    ///   returns seeds from that exact `notebookPath` (never from another notebook backed by
    ///   the same PDF and never from an unresolved standalone `nil` session).
    /// - For a standalone `.pdf` launch (`adoptUnresolvedStandalone == true`), returns seeds
    ///   from `notebookPath` (if resolved) plus any unresolved standalone (`notebookPath == nil`)
    ///   session for that PDF, never crossing into any other notebook.
    public func seedPagesForOpen(
        serverID: UUID,
        hostID: String?,
        vaultID: String,
        pdfPath: String,
        notebookPath: String?,
        adoptUnresolvedStandalone: Bool
    ) -> [NativePdfInkPageSeed] {
        guard !isLocked else { return [] }
        let exactKey = NativePendingPdfSessionKey(
            serverID: serverID,
            hostID: hostID,
            vaultID: vaultID,
            pdfPath: pdfPath,
            notebookPath: notebookPath
        )
        var pages = sessionsByKey[exactKey]?.unsavedPages ?? []
        if adoptUnresolvedStandalone && exactKey.notebookPath != nil {
            let nilKey = NativePendingPdfSessionKey(
                serverID: serverID,
                hostID: hostID,
                vaultID: vaultID,
                pdfPath: pdfPath,
                notebookPath: nil
            )
            if let nilSession = sessionsByKey[nilKey] {
                pages = NativePendingPdfUnsavedSession.mergePages(
                    existing: pages,
                    incoming: nilSession.unsavedPages
                )
            }
        }
        return pages.map {
            NativePdfInkPageSeed(
                page: $0.page,
                widthPt: $0.widthPt,
                heightPt: $0.heightPt,
                strokes: $0.strokes
            )
        }
    }

    public func hasPendingSessionForOpen(
        serverID: UUID,
        hostID: String?,
        vaultID: String,
        pdfPath: String,
        notebookPath: String?,
        adoptUnresolvedStandalone: Bool
    ) -> Bool {
        guard !isLocked else { return false }
        let exactKey = NativePendingPdfSessionKey(
            serverID: serverID,
            hostID: hostID,
            vaultID: vaultID,
            pdfPath: pdfPath,
            notebookPath: notebookPath
        )
        if sessionsByKey[exactKey] != nil {
            return true
        }
        if adoptUnresolvedStandalone && exactKey.notebookPath != nil {
            let nilKey = NativePendingPdfSessionKey(
                serverID: serverID,
                hostID: hostID,
                vaultID: vaultID,
                pdfPath: pdfPath,
                notebookPath: nil
            )
            return sessionsByKey[nilKey] != nil
        }
        return false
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

    public func snapshot(for key: NativePendingPdfSessionKey) -> NativePendingPdfSessionSnapshot {
        guard !isLocked else {
            return NativePendingPdfSessionSnapshot(
                key: key,
                pagesByNumber: [:],
                pageRevisions: [:],
                highlightActions: [],
                discardGeneration: discardGenerationByKey[key] ?? 0
            )
        }
        let existing = sessionsByKey[key]
        let pages = Dictionary(uniqueKeysWithValues: (existing?.unsavedPages ?? []).map { ($0.page, $0) })
        let revs = pageRevisionsByKey[key] ?? [:]
        return NativePendingPdfSessionSnapshot(
            key: key,
            pagesByNumber: pages,
            pageRevisions: revs,
            highlightActions: existing?.unsavedHighlightActions ?? [],
            discardGeneration: discardGenerationByKey[key] ?? 0
        )
    }

    public func beginSaving(key: NativePendingPdfSessionKey) -> UInt64? {
        guard !isLocked else { return nil }
        savingKeys.insert(key)
        return securityGeneration
    }

    public func endSaving(key: NativePendingPdfSessionKey, securityGeneration startSecurityGen: UInt64) {
        guard securityGeneration == startSecurityGen else { return }
        savingKeys.remove(key)
    }

    public func recordSaveOutcome(
        key: NativePendingPdfSessionKey,
        baseline: NativePendingPdfSessionSnapshot,
        adoptedNilBaseline: NativePendingPdfSessionSnapshot? = nil,
        savedPages: Set<Int>,
        failedPages: [NativeDirectPdfPageFailure],
        savedHighlights: [NativePdfInkActionPayload],
        failedHighlights: [(action: NativePdfInkActionPayload, message: String)],
        securityGeneration startSecurityGen: UInt64
    ) {
        guard !isLocked, securityGeneration == startSecurityGen else { return }

        let currentDiscardGen = discardGenerationByKey[key] ?? 0
        let wasDiscardedDuringSave = currentDiscardGen != baseline.discardGeneration

        if let nilSnap = adoptedNilBaseline, nilSnap.key != key {
            reconcileAdoptedNilKey(nilSnap: nilSnap)
        }

        guard !wasDiscardedDuringSave else { return }

        let current = sessionsByKey[key]
        var pageMap: [Int: NativePdfInkPageResult] = [:]
        if let current {
            for p in current.unsavedPages {
                pageMap[p.page] = p
            }
        }
        var revMap: [Int: UInt64] = pageRevisionsByKey[key] ?? [:]

        // Compare current store revision against `baseline.pageRevisions` (NOT against the
        // merged upload payload!) so re-editing a pending page is never mistaken for a
        // concurrent write:
        // - Unchanged since save start (`revMap[page] == baseline.pageRevisions[page]`):
        //   remove on success; store `failure.pageResult` (newest edit) on failure.
        // - Changed concurrently while save was in flight: preserve the concurrent newer edit.
        for savedPageNum in savedPages {
            if revMap[savedPageNum] == baseline.pageRevisions[savedPageNum] {
                pageMap.removeValue(forKey: savedPageNum)
                revMap.removeValue(forKey: savedPageNum)
            }
        }
        for failure in failedPages {
            if revMap[failure.page] == baseline.pageRevisions[failure.page] {
                pageMap[failure.page] = failure.pageResult
            } else if let concurrentNewer = pageMap[failure.page] {
                pageMap[failure.page] = NativePendingPdfUnsavedSession.mergePageResult(
                    existing: failure.pageResult,
                    incoming: concurrentNewer
                )
            } else {
                pageMap[failure.page] = failure.pageResult
            }
            nextPageRevision &+= 1
            revMap[failure.page] = nextPageRevision
        }

        var remainingHighlights = current?.unsavedHighlightActions ?? []
        for savedAction in savedHighlights {
            if let idx = remainingHighlights.firstIndex(of: savedAction) {
                remainingHighlights.remove(at: idx)
            }
        }
        for (failedAction, _) in failedHighlights {
            if !remainingHighlights.contains(failedAction) {
                remainingHighlights.append(failedAction)
            }
        }

        let remainingPages = pageMap.values.sorted { $0.page < $1.page }
        if remainingPages.isEmpty && remainingHighlights.isEmpty {
            sessionsByKey.removeValue(forKey: key)
            pageRevisionsByKey.removeValue(forKey: key)
            return
        }

        var parts: [String] = []
        if !failedPages.isEmpty {
            let pageList = failedPages.map { "p.\($0.page)" }.joined(separator: ", ")
            parts.append("Failed to save \(pageList): \(failedPages[0].message)")
        } else if !remainingPages.isEmpty {
            let pageList = remainingPages.map { "p.\($0.page)" }.joined(separator: ", ")
            parts.append("Unsaved ink remains on \(pageList).")
        }
        if !failedHighlights.isEmpty {
            parts.append("Highlight annotation failed: \(failedHighlights[0].message)")
        } else if !remainingHighlights.isEmpty {
            parts.append("Unsaved highlight annotation remains.")
        }
        let summary = parts.isEmpty
            ? (current?.errorSummary ?? "Unsaved PDF annotations remain.")
            : parts.joined(separator: " ")

        pageRevisionsByKey[key] = revMap
        sessionsByKey[key] = NativePendingPdfUnsavedSession(
            key: key,
            unsavedPages: remainingPages,
            unsavedHighlightActions: remainingHighlights,
            errorSummary: summary,
            updatedAt: Date()
        )
    }

    private func reconcileAdoptedNilKey(nilSnap: NativePendingPdfSessionSnapshot) {
        let nilKey = nilSnap.key
        guard let currentNil = sessionsByKey[nilKey] else { return }
        var nilPageMap = Dictionary(uniqueKeysWithValues: currentNil.unsavedPages.map { ($0.page, $0) })
        var nilRevMap = pageRevisionsByKey[nilKey] ?? [:]
        for (pageNum, baseRev) in nilSnap.pageRevisions {
            if nilRevMap[pageNum] == baseRev {
                nilPageMap.removeValue(forKey: pageNum)
                nilRevMap.removeValue(forKey: pageNum)
            }
        }
        var nilHighlights = currentNil.unsavedHighlightActions
        for adopted in nilSnap.highlightActions {
            if let idx = nilHighlights.firstIndex(of: adopted) {
                nilHighlights.remove(at: idx)
            }
        }
        let remaining = nilPageMap.values.sorted { $0.page < $1.page }
        if remaining.isEmpty && nilHighlights.isEmpty {
            sessionsByKey.removeValue(forKey: nilKey)
            pageRevisionsByKey.removeValue(forKey: nilKey)
        } else {
            pageRevisionsByKey[nilKey] = nilRevMap
            sessionsByKey[nilKey] = NativePendingPdfUnsavedSession(
                key: nilKey,
                unsavedPages: remaining,
                unsavedHighlightActions: nilHighlights,
                errorSummary: currentNil.errorSummary,
                updatedAt: Date()
            )
        }
    }

    public func discard(key: NativePendingPdfSessionKey) {
        sessionsByKey.removeValue(forKey: key)
        pageRevisionsByKey.removeValue(forKey: key)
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
        savingKeys.removeAll()
        pageRevisionsByKey.removeAll()
        discardGenerationByKey.removeAll()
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
