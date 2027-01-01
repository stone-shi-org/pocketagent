import Foundation

// MARK: - Shared RAM-Only Autocomplete Cache & Single-Flight Model Controller (PA-460)
//
// Security & privacy invariants:
// - Strictly memory-only: prompt history, project vocabulary, autocomplete settings,
//   and pending metrics live exclusively in RAM and wipe immediately on App Lock,
//   logout, server switch, or server delete.
// - Never issues `POST /api/complete` or `warmup: true` while `autocompleteModelId` is
//   unset or while App Lock is active.
// - Strictly single-flight per composer: every keystroke immediately cancels any
//   debounced timer and in-flight completion task.
// - Never logs prompt text, drafts, context, or completions.

/// Per-`(profileID, hostID)` RAM-only shared cache so sibling windows/tabs reuse loaded
/// prompt history, project vocabulary, and autocomplete settings without duplicate network
/// fetches, while remaining strictly wiped on App Lock, logout, server switch, or deletion.
@MainActor
public final class NativePromptAutocompleteSharedCache {
    public static let shared = NativePromptAutocompleteSharedCache()

    private struct HostKey: Hashable {
        let profileID: UUID
        let hostID: String
    }

    private struct ScopeKey: Hashable {
        let profileID: UUID
        let hostID: String
        let scopeCacheKey: String
    }

    private var historyByScope: [ScopeKey: [NativePromptHistoryEntry]] = [:]
    private var vocabularyByScope: [ScopeKey: NativePromptVocabularyResponse] = [:]
    private var settingsByHost: [HostKey: NativePlannerAutocompleteSettings] = [:]
    private var metricsCollectorsByHost: [HostKey: NativeAutocompleteMetricsCollector] = [:]

    public init() {}

    private static func normalizedHostID(_ hostID: String?) -> String {
        let trimmed = hostID?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return trimmed.isEmpty ? "local" : trimmed
    }

    // MARK: History

    public func history(
        profileID: UUID,
        hostID: String?,
        scopeCacheKey: String
    ) -> [NativePromptHistoryEntry]? {
        historyByScope[ScopeKey(
            profileID: profileID,
            hostID: Self.normalizedHostID(hostID),
            scopeCacheKey: scopeCacheKey
        )]
    }

    public func setHistory(
        _ entries: [NativePromptHistoryEntry],
        profileID: UUID,
        hostID: String?,
        scopeCacheKey: String
    ) {
        let bounded = entries.count > NativePromptHistoryScope.maxEntries
            ? Array(entries.prefix(NativePromptHistoryScope.maxEntries))
            : entries
        historyByScope[ScopeKey(
            profileID: profileID,
            hostID: Self.normalizedHostID(hostID),
            scopeCacheKey: scopeCacheKey
        )] = bounded
    }

    @discardableResult
    public func optimisticRecord(
        text: String,
        profileID: UUID,
        hostID: String?,
        scopeCacheKey: String,
        nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)
    ) -> [NativePromptHistoryEntry] {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let key = ScopeKey(
            profileID: profileID,
            hostID: Self.normalizedHostID(hostID),
            scopeCacheKey: scopeCacheKey
        )
        var current = historyByScope[key] ?? []
        guard !trimmed.isEmpty else { return current }

        let existing = current.first { $0.text == trimmed }
        let entry: NativePromptHistoryEntry
        if let existing {
            entry = NativePromptHistoryEntry(
                serverID: existing.serverID,
                text: trimmed,
                createdAtMs: existing.createdAtMs,
                lastUsedAtMs: nowMs,
                useCount: existing.useCount + 1
            )
        } else {
            entry = NativePromptHistoryEntry(
                serverID: nil,
                text: trimmed,
                createdAtMs: nowMs,
                lastUsedAtMs: nowMs,
                useCount: 1
            )
        }
        current.removeAll { $0.text == trimmed }
        current.insert(entry, at: 0)
        if current.count > NativePromptHistoryScope.maxEntries {
            current.removeLast(current.count - NativePromptHistoryScope.maxEntries)
        }
        historyByScope[key] = current
        return current
    }

    @discardableResult
    public func reconcileConfirmedEntry(
        _ confirmed: NativePromptHistoryEntry,
        profileID: UUID,
        hostID: String?,
        scopeCacheKey: String
    ) -> [NativePromptHistoryEntry] {
        let key = ScopeKey(
            profileID: profileID,
            hostID: Self.normalizedHostID(hostID),
            scopeCacheKey: scopeCacheKey
        )
        var current = historyByScope[key] ?? []
        if let idx = current.firstIndex(where: { $0.text == confirmed.text }) {
            current[idx] = confirmed
        } else {
            current.insert(confirmed, at: 0)
        }
        if current.count > NativePromptHistoryScope.maxEntries {
            current.removeLast(current.count - NativePromptHistoryScope.maxEntries)
        }
        historyByScope[key] = current
        return current
    }

    @discardableResult
    public func removeEntry(
        _ target: NativePromptHistoryEntry,
        profileID: UUID,
        hostID: String?,
        scopeCacheKey: String
    ) -> [NativePromptHistoryEntry] {
        let key = ScopeKey(
            profileID: profileID,
            hostID: Self.normalizedHostID(hostID),
            scopeCacheKey: scopeCacheKey
        )
        var current = historyByScope[key] ?? []
        current.removeAll { entry in
            if let targetID = target.serverID, let entryID = entry.serverID {
                return entryID == targetID
            }
            return entry.text == target.text
        }
        historyByScope[key] = current
        return current
    }

    // MARK: Project Vocabulary

    public func vocabulary(
        profileID: UUID,
        hostID: String?,
        scopeCacheKey: String
    ) -> NativePromptVocabularyResponse? {
        vocabularyByScope[ScopeKey(
            profileID: profileID,
            hostID: Self.normalizedHostID(hostID),
            scopeCacheKey: scopeCacheKey
        )]
    }

    public func setVocabulary(
        _ vocab: NativePromptVocabularyResponse,
        profileID: UUID,
        hostID: String?,
        scopeCacheKey: String
    ) {
        vocabularyByScope[ScopeKey(
            profileID: profileID,
            hostID: Self.normalizedHostID(hostID),
            scopeCacheKey: scopeCacheKey
        )] = vocab
    }

    // MARK: Planner Autocomplete Settings

    public func settings(
        profileID: UUID,
        hostID: String?
    ) -> NativePlannerAutocompleteSettings? {
        settingsByHost[HostKey(
            profileID: profileID,
            hostID: Self.normalizedHostID(hostID)
        )]
    }

    public func setSettings(
        _ settings: NativePlannerAutocompleteSettings,
        profileID: UUID,
        hostID: String?
    ) {
        settingsByHost[HostKey(
            profileID: profileID,
            hostID: Self.normalizedHostID(hostID)
        )] = settings
    }

    public func updateContextLevel(
        _ level: NativeAutocompleteContextLevel,
        profileID: UUID,
        hostID: String?
    ) {
        let key = HostKey(profileID: profileID, hostID: Self.normalizedHostID(hostID))
        let existing = settingsByHost[key] ?? .disabled
        if existing.autocompleteContextLevel != level {
            settingsByHost[key] = NativePlannerAutocompleteSettings(
                autocompleteModelID: existing.autocompleteModelID,
                autocompleteContextLevel: level,
                autocompleteLogText: existing.autocompleteLogText
            )
        }
    }

    // MARK: Metrics Collector

    public func metricsCollector(
        profileID: UUID,
        hostID: String?,
        isLockedProvider: @escaping () -> Bool,
        sender: @escaping NativeAutocompleteMetricsCollector.Sender
    ) -> NativeAutocompleteMetricsCollector {
        let key = HostKey(profileID: profileID, hostID: Self.normalizedHostID(hostID))
        if let existing = metricsCollectorsByHost[key] {
            existing.updateSender(sender)
            return existing
        }
        let created = NativeAutocompleteMetricsCollector(
            isLockedProvider: isLockedProvider,
            send: sender
        )
        metricsCollectorsByHost[key] = created
        return created
    }

    // MARK: Wipe / Lifecycle

    public func clearAll() {
        historyByScope.removeAll()
        vocabularyByScope.removeAll()
        settingsByHost.removeAll()
        for collector in metricsCollectorsByHost.values {
            collector.dispose()
        }
        metricsCollectorsByHost.removeAll()
    }

    public func clear(profileID: UUID) {
        historyByScope = historyByScope.filter { $0.key.profileID != profileID }
        vocabularyByScope = vocabularyByScope.filter { $0.key.profileID != profileID }
        settingsByHost = settingsByHost.filter { $0.key.profileID != profileID }
        for (key, collector) in metricsCollectorsByHost where key.profileID == profileID {
            collector.dispose()
            metricsCollectorsByHost.removeValue(forKey: key)
        }
    }
}

// MARK: - Single-Flight Cancellable Model Completion Controller (PA-244 / PA-247 / PA-460)

@MainActor
public final class NativeModelCompletionController {
    public static let defaultDebounceMs: Int64 = 300
    public static let warmupCooldownMs: Int64 = 30_000

    private enum RequestKind {
        case warmup
        case completion
    }

    private var activeTask: Task<Void, Never>?
    private var activeKind: RequestKind?
    private var seq: UInt64 = 0
    private var lastWarmupAtMs: Int64 = 0
    private var latestText: String = ""
    private let nowMs: () -> Int64

    public var hasInFlightRequest: Bool { activeTask != nil }

    public init(nowMs: @escaping () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000) }) {
        self.nowMs = nowMs
    }

    public func setLatestText(_ text: String) {
        latestText = text
    }

    public func resetSession() {
        lastWarmupAtMs = 0
        cancel(includeWarmup: true)
    }

    public func cancel(includeWarmup: Bool = false) {
        if activeTask != nil && (includeWarmup || activeKind != .warmup) {
            activeTask?.cancel()
            activeTask = nil
            activeKind = nil
        }
        seq &+= 1
    }

    @discardableResult
    public func triggerWarmup(
        enabled: Bool,
        disabled: Bool,
        isLocked: Bool,
        target: NativePromptHistoryScopeTarget?,
        lastAssistantReply: String?,
        recentUserPrompts: [String],
        touchedFiles: [String],
        contextLevel: NativeAutocompleteContextLevel,
        onContextLevel: @escaping @MainActor (NativeAutocompleteContextLevel) -> Void,
        completePrompt: @escaping @Sendable (NativePromptCompletionRequest) async throws -> NativePromptCompletionResponse
    ) -> Bool {
        guard enabled,
              !disabled,
              !isLocked,
              AppLockPolicy.allowsPromptAutocompleteNetworkActivity(isLocked: isLocked),
              activeTask == nil else {
            return false
        }
        let now = nowMs()
        guard now - lastWarmupAtMs >= Self.warmupCooldownMs else { return false }
        lastWarmupAtMs = now

        let isRich = contextLevel == .rich
        let request = NativePromptCompletionRequest(
            text: "",
            scope: target?.scope,
            sessionId: isRich ? target?.sessionID : nil,
            chatId: isRich ? target?.chatID : nil,
            projectPath: isRich ? target?.projectPath : nil,
            lastAssistantReply: lastAssistantReply,
            recentPrompts: nil,
            recentUserPrompts: isRich && !recentUserPrompts.isEmpty ? recentUserPrompts : nil,
            touchedFiles: isRich && !touchedFiles.isEmpty ? touchedFiles : nil,
            warmup: true,
            device: nil
        )

        let taskSeq = seq
        activeKind = .warmup
        let task = Task { [weak self] in
            defer {
                Task { @MainActor [weak self] in
                    guard let self, self.activeKind == .warmup else { return }
                    self.activeTask = nil
                    self.activeKind = nil
                }
            }
            guard !Task.isCancelled else { return }
            if let res = try? await completePrompt(request),
               !Task.isCancelled,
               let authoritative = res.contextLevel {
                await MainActor.run { [weak self] in
                    guard let self, self.seq == taskSeq || self.activeKind == .warmup else { return }
                    onContextLevel(authoritative)
                }
            }
        }
        activeTask = task
        return true
    }

    public func scheduleCompletion(
        text: String,
        debounceMs: Int64 = NativeModelCompletionController.defaultDebounceMs,
        isLockedProvider: @escaping @MainActor () -> Bool,
        target: NativePromptHistoryScopeTarget?,
        recentPrompts: [String],
        lastAssistantReply: String?,
        recentUserPrompts: [String],
        touchedFiles: [String],
        device: NativeAutocompleteDevice,
        contextLevel: NativeAutocompleteContextLevel,
        onContextLevel: @escaping @MainActor (NativeAutocompleteContextLevel) -> Void,
        completePrompt: @escaping @Sendable (NativePromptCompletionRequest) async throws -> NativePromptCompletionResponse,
        onResult: @escaping @MainActor (NativePendingModelCompletion) -> Void
    ) {
        // Cancel any lingering debounce, in-flight completion, or warm-up to uphold single-flight.
        cancel(includeWarmup: true)
        guard !isLockedProvider(),
              AppLockPolicy.allowsPromptAutocompleteNetworkActivity(isLocked: isLockedProvider()) else {
            return
        }

        let reqText = text
        let reqSeq = seq
        let isRich = contextLevel == .rich
        let delayNanos = UInt64(max(0, debounceMs)) * 1_000_000

        activeKind = .completion
        let task = Task { [weak self] in
            if delayNanos > 0 {
                try? await Task.sleep(nanoseconds: delayNanos)
            }
            guard !Task.isCancelled else { return }
            let stillEligible: Bool = await MainActor.run {
                guard let self,
                      self.seq == reqSeq,
                      self.latestText == reqText,
                      !isLockedProvider(),
                      AppLockPolicy.allowsPromptAutocompleteNetworkActivity(isLocked: isLockedProvider()) else {
                    return false
                }
                return true
            }
            guard stillEligible else { return }

            let request = NativePromptCompletionRequest(
                text: reqText,
                scope: target?.scope,
                sessionId: isRich ? target?.sessionID : nil,
                chatId: isRich ? target?.chatID : nil,
                projectPath: isRich ? target?.projectPath : nil,
                lastAssistantReply: lastAssistantReply,
                recentPrompts: recentPrompts.isEmpty ? nil : Array(recentPrompts.prefix(5)),
                recentUserPrompts: isRich && !recentUserPrompts.isEmpty ? recentUserPrompts : nil,
                touchedFiles: isRich && !touchedFiles.isEmpty ? touchedFiles : nil,
                warmup: nil,
                device: device
            )

            let response = try? await completePrompt(request)
            await MainActor.run { [weak self] in
                guard let self else { return }
                if self.seq == reqSeq {
                    self.activeTask = nil
                    self.activeKind = nil
                }
                guard !Task.isCancelled, !isLockedProvider() else { return }
                if let authoritative = response?.contextLevel {
                    onContextLevel(authoritative)
                }
                guard self.seq == reqSeq,
                      let response,
                      !response.completion.isEmpty else {
                    return
                }
                let candidate = NativePendingModelCompletion(
                    baseText: reqText,
                    remainder: response.completion,
                    requestID: response.requestID,
                    modelID: response.modelID,
                    wireMode: response.wireMode,
                    latencyMs: response.latencyMs,
                    contextLevel: response.contextLevel
                )
                guard NativeInlineCompletionResolver.resolveStillContinuingModelSuffix(
                    currentText: self.latestText,
                    candidate: candidate
                ) != nil else {
                    return
                }
                onResult(candidate)
            }
        }
        activeTask = task
    }
}
