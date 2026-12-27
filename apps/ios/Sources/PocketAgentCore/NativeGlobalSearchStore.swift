import Combine
import Foundation

// MARK: - Strictly Memory-Only Unified Global Search Store (PA-399)

/// Observable `@MainActor` store powering `NativeGlobalSearchView` (iOS/iPadOS)
/// and `MacGlobalSearchView` (macOS) (`PA-399`).
///
/// Privacy & resilience invariants:
/// - **Strictly memory-only**: NEVER persists queries, filters, or result snippets
///   to `UserDefaults`, disk, App Group, Spotlight, or logs.
/// - **Immediate wipe**: `clearAll()` is invoked on dismiss, App Lock (`setLocked(true)`),
///   logout (`setAuthenticated(false)`), server switch, and server delete, bumping a
///   monotonic `stateGeneration` and cancelling all in-flight search & status tasks.
/// - **200 ms debounce + cancellation**: typing cancels any pending/in-flight search
///   and dispatches Transcripts and Notes searches in parallel after 200 ms.
/// - **Partial-host & partial-source resilience**: an offline/error/unsupported host
///   in Hub mode or a single failing search domain never discards healthy results.
@MainActor
public final class NativeGlobalSearchStore: ObservableObject {
    public static let defaultDebounceNanoseconds: UInt64 = 200_000_000

    // Query & structured filter chips (strictly memory-only)
    @Published public var query: String = ""
    @Published public var scope: NativeGlobalSearchScope = .all
    @Published public var selectedHostID: String? = nil
    @Published public var agentFilter: NativeGlobalSearchAgentFilter = .all
    @Published public var vaultFilter: String? = nil
    @Published public var dateWindow: NativeGlobalSearchDateWindow = .any
    @Published public var sort: NativeGlobalSearchSort = .relevance

    // Results & index health (strictly memory-only)
    @Published public private(set) var transcriptHits: [NativeGlobalSearchTranscriptHit] = []
    @Published public private(set) var noteHits: [NativeGlobalSearchNoteHit] = []
    @Published public private(set) var transcriptStatus: NativeTranscriptSearchStatus? = nil
    @Published public private(set) var transcriptMode: NativeTranscriptSearchExecutionMode? = nil
    @Published public private(set) var transcriptDegradedReason: String? = nil
    @Published public private(set) var notesDegradedReason: String? = nil
    @Published public private(set) var hostIssues: [NativeGlobalSearchHostIssue] = []
    @Published public private(set) var sourceWarnings: [String] = []
    @Published public private(set) var discoveredVaultNames: [String] = []

    // Request lifecycle
    @Published public private(set) var isSearching: Bool = false
    @Published public private(set) var hasExecutedSearch: Bool = false
    @Published public private(set) var errorMessage: String? = nil
    @Published public private(set) var requiresWebLogin: Bool = false
    @Published public private(set) var isLocked: Bool = false

    public var onUnauthorized: (@MainActor () -> Void)?

    private let service: NativeGlobalSearchService
    private let debounceNanoseconds: UInt64
    private var stateGeneration: UInt64 = 0
    private var searchGeneration: UInt64 = 0
    private var searchTask: Task<Void, Never>?
    private var statusTask: Task<Void, Never>?

    public init(
        service: NativeGlobalSearchService,
        debounceNanoseconds: UInt64 = NativeGlobalSearchStore.defaultDebounceNanoseconds
    ) {
        self.service = service
        self.debounceNanoseconds = debounceNanoseconds
    }

    deinit {
        searchTask?.cancel()
        statusTask?.cancel()
    }

    public var currentOptions: NativeGlobalSearchQueryOptions {
        NativeGlobalSearchQueryOptions(
            scope: scope,
            hostID: selectedHostID,
            agentFilter: agentFilter,
            vaultFilter: vaultFilter,
            dateWindow: dateWindow,
            sort: sort
        )
    }

    public var trimmedQuery: String {
        query.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    public var totalHitCount: Int {
        transcriptHits.count + noteHits.count
    }

    public var hasAnyResults: Bool {
        !transcriptHits.isEmpty || !noteHits.isEmpty
    }

    /// Deduplicated, sorted list of offline/error host notices (never hides healthy hits).
    public var hostErrorIssues: [NativeGlobalSearchHostIssue] {
        hostIssues.filter { $0.kind == .error }
    }

    /// Deduplicated, sorted list of older unsupported host notices.
    public var hostUnsupportedIssues: [NativeGlobalSearchHostIssue] {
        hostIssues.filter { $0.kind == .unsupported }
    }

    // MARK: - Filter Mutations

    public func resetFilters(profile: ServerProfile?) {
        guard !isLocked else { return }
        scope = .all
        selectedHostID = nil
        agentFilter = .all
        vaultFilter = nil
        dateWindow = .any
        sort = .relevance
        if !trimmedQuery.isEmpty, let profile {
            Task { @MainActor in
                await searchImmediately(profile: profile)
            }
        }
    }

    /// Seeds known vault labels strictly in memory (e.g. from `NativeHomeStore.vaults`)
    /// so the Vault filter chip row is populated before the first search completes.
    public func seedKnownVaultNames(_ names: [String]) {
        guard !isLocked else { return }
        mergeDiscoveredVaultNames(names)
    }

    // MARK: - Lifecycle & Strictly Memory-Only Wipes

    public func clearAll() {
        stateGeneration &+= 1
        searchGeneration &+= 1
        searchTask?.cancel()
        searchTask = nil
        statusTask?.cancel()
        statusTask = nil

        query = ""
        scope = .all
        selectedHostID = nil
        agentFilter = .all
        vaultFilter = nil
        dateWindow = .any
        sort = .relevance

        transcriptHits = []
        noteHits = []
        transcriptStatus = nil
        transcriptMode = nil
        transcriptDegradedReason = nil
        notesDegradedReason = nil
        hostIssues = []
        sourceWarnings = []
        discoveredVaultNames = []
        isSearching = false
        hasExecutedSearch = false
        errorMessage = nil
        requiresWebLogin = false
    }

    public func setLocked(_ locked: Bool) {
        isLocked = locked
        if locked {
            clearAll()
        }
    }

    public func setAuthenticated(_ authenticated: Bool) {
        if !authenticated {
            clearAll()
            requiresWebLogin = true
        } else {
            requiresWebLogin = false
        }
    }

    public func handleServerSwitched() {
        clearAll()
    }

    public func handleServerDeleted() {
        clearAll()
    }

    // MARK: - Transcript Index Status

    public func refreshTranscriptStatus(
        profile: ServerProfile?,
        hostID: String? = nil
    ) async {
        guard AppLockPolicy.allowsGlobalSearchPresentation(isLocked: isLocked),
              AppLockPolicy.allowsGlobalSearchNetworkActivity(isLocked: isLocked),
              let profile else {
            if isLocked { clearAll() }
            return
        }

        // In Hub mode, status is per-host via `/h/<hostId>/api/transcripts/search/status`.
        let effectiveHostID: String?
        if profile.kind == .hub {
            effectiveHostID = hostID ?? selectedHostID
            guard let effectiveHostID, !effectiveHostID.isEmpty else {
                transcriptStatus = nil
                return
            }
        } else {
            effectiveHostID = nil
        }

        statusTask?.cancel()
        let capturedStateGen = stateGeneration
        let service = self.service

        let task = Task { @MainActor [weak self] in
            do {
                let status = try await service.fetchTranscriptStatus(
                    profile: profile,
                    hostID: effectiveHostID
                )
                guard !Task.isCancelled,
                      let self,
                      !self.isLocked,
                      self.stateGeneration == capturedStateGen else {
                    return
                }
                self.transcriptStatus = status
            } catch let err as NativeGlobalSearchError where err == .unauthorized {
                guard let self, !self.isLocked, self.stateGeneration == capturedStateGen else { return }
                self.clearAll()
                self.requiresWebLogin = true
                self.onUnauthorized?()
            } catch {
                // Status probe is purely informational; ignore 404 / transient errors cleanly.
            }
        }
        statusTask = task
        await task.value
    }

    // MARK: - Debounced & Immediate Parallel Search

    /// Schedules a 200 ms debounced unified search, cancelling any previous pending
    /// or in-flight search immediately.
    public func scheduleSearch(profile: ServerProfile?) {
        guard AppLockPolicy.allowsGlobalSearchPresentation(isLocked: isLocked),
              AppLockPolicy.allowsGlobalSearchNetworkActivity(isLocked: isLocked) else {
            clearAll()
            return
        }

        searchTask?.cancel()
        searchTask = nil
        searchGeneration &+= 1
        let capturedSearchGen = searchGeneration
        let capturedStateGen = stateGeneration

        let q = trimmedQuery
        guard !q.isEmpty, let profile else {
            clearResultsOnly()
            return
        }

        let options = currentOptions
        let delay = debounceNanoseconds
        isSearching = true
        errorMessage = nil

        searchTask = Task { @MainActor [weak self] in
            if delay > 0 {
                try? await Task.sleep(nanoseconds: delay)
            }
            guard !Task.isCancelled,
                  let self,
                  !self.isLocked,
                  self.stateGeneration == capturedStateGen,
                  self.searchGeneration == capturedSearchGen else {
                return
            }
            await self.performParallelSearch(
                profile: profile,
                query: q,
                options: options,
                stateGen: capturedStateGen,
                searchGen: capturedSearchGen
            )
        }
    }

    /// Cancels any pending debounce timer and executes the unified search immediately.
    public func searchImmediately(profile: ServerProfile?) async {
        guard AppLockPolicy.allowsGlobalSearchPresentation(isLocked: isLocked),
              AppLockPolicy.allowsGlobalSearchNetworkActivity(isLocked: isLocked) else {
            clearAll()
            return
        }

        searchTask?.cancel()
        searchTask = nil
        searchGeneration &+= 1
        let capturedSearchGen = searchGeneration
        let capturedStateGen = stateGeneration

        let q = trimmedQuery
        guard !q.isEmpty, let profile else {
            clearResultsOnly()
            return
        }

        let options = currentOptions
        isSearching = true
        errorMessage = nil

        let task = Task { @MainActor [weak self] in
            guard let self else { return }
            await self.performParallelSearch(
                profile: profile,
                query: q,
                options: options,
                stateGen: capturedStateGen,
                searchGen: capturedSearchGen
            )
        }
        searchTask = task
        await task.value
    }

    private func clearResultsOnly() {
        transcriptHits = []
        noteHits = []
        transcriptMode = nil
        transcriptDegradedReason = nil
        notesDegradedReason = nil
        hostIssues = []
        sourceWarnings = []
        isSearching = false
        hasExecutedSearch = false
        errorMessage = nil
    }

    private func performParallelSearch(
        profile: ServerProfile,
        query: String,
        options: NativeGlobalSearchQueryOptions,
        stateGen: UInt64,
        searchGen: UInt64
    ) async {
        let service = self.service
        let runTranscripts = options.scope.includesTranscripts
        let runNotes = options.scope.includesNotes

        async let transcriptsOutcome = Self.fetchTranscriptsIfNeeded(
            enabled: runTranscripts,
            service: service,
            profile: profile,
            query: query,
            options: options
        )

        async let notesOutcome = Self.fetchNotesIfNeeded(
            enabled: runNotes,
            service: service,
            profile: profile,
            query: query,
            options: options
        )

        let (txResult, notesResult) = await (transcriptsOutcome, notesOutcome)

        guard !Task.isCancelled,
              !isLocked,
              AppLockPolicy.allowsGlobalSearchPresentation(isLocked: isLocked),
              stateGeneration == stateGen,
              searchGeneration == searchGen else {
            return
        }

        // Check if either branch returned cancellation (ignore stale results).
        if Self.isCancellation(txResult) || Self.isCancellation(notesResult) {
            return
        }

        // Check for 401 unauthorized across either branch -> wipe immediately.
        if Self.isUnauthorized(txResult) || Self.isUnauthorized(notesResult) {
            clearAll()
            requiresWebLogin = true
            errorMessage = NativeGlobalSearchError.unauthorized.errorDescription
            onUnauthorized?()
            return
        }

        var nextTranscriptHits: [NativeGlobalSearchTranscriptHit] = []
        var nextNoteHits: [NativeGlobalSearchNoteHit] = []
        var nextHostIssues: [NativeGlobalSearchHostIssue] = []
        var nextWarnings: [String] = []
        var nextTxMode: NativeTranscriptSearchExecutionMode? = nil
        var nextTxDegraded: String? = nil
        var nextNotesDegraded: String? = nil
        var succeededBranches = 0
        var failedMessages: [String] = []

        if let txResult {
            switch txResult {
            case .success(let response):
                succeededBranches += 1
                nextTranscriptHits = response.hits
                nextTxMode = response.mode
                nextTxDegraded = response.degradedReason
                if let status = response.status {
                    transcriptStatus = status
                }
                nextHostIssues.append(contentsOf: response.hostIssues)
            case .failure(let error):
                let msg = error.localizedDescription
                failedMessages.append(msg)
                nextWarnings.append("Chat search unavailable: \(msg)")
            }
        }

        if let notesResult {
            switch notesResult {
            case .success(let response):
                succeededBranches += 1
                nextNoteHits = response.hits
                nextNotesDegraded = response.degradedReason
                nextHostIssues.append(contentsOf: response.hostIssues)
                mergeDiscoveredVaultNames(response.vaultNamesSearched)
                mergeDiscoveredVaultNames(response.hits.map(\.vaultName))
            case .failure(let error):
                let msg = error.localizedDescription
                failedMessages.append(msg)
                nextWarnings.append("Notes search unavailable: \(msg)")
            }
        }

        transcriptHits = nextTranscriptHits
        noteHits = nextNoteHits
        transcriptMode = nextTxMode
        transcriptDegradedReason = nextTxDegraded
        notesDegradedReason = nextNotesDegraded
        hostIssues = deduplicateHostIssues(nextHostIssues)
        isSearching = false
        hasExecutedSearch = true

        if succeededBranches == 0 && !failedMessages.isEmpty {
            errorMessage = failedMessages.first
            sourceWarnings = []
        } else {
            errorMessage = nil
            sourceWarnings = nextWarnings
        }
    }

    private func mergeDiscoveredVaultNames(_ names: [String]) {
        var existingLower = Set(discoveredVaultNames.map { $0.lowercased() })
        var updated = discoveredVaultNames
        for raw in names {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { continue }
            if existingLower.insert(trimmed.lowercased()).inserted {
                updated.append(trimmed)
            }
        }
        updated.sort { $0.localizedCaseInsensitiveCompare($1) == .orderedAscending }
        if updated != discoveredVaultNames {
            discoveredVaultNames = updated
        }
    }

    private func deduplicateHostIssues(
        _ issues: [NativeGlobalSearchHostIssue]
    ) -> [NativeGlobalSearchHostIssue] {
        var seen = Set<String>()
        var out: [NativeGlobalSearchHostIssue] = []
        for issue in issues {
            if seen.insert(issue.id).inserted {
                out.append(issue)
            }
        }
        out.sort { lhs, rhs in
            if lhs.kind != rhs.kind {
                return lhs.kind == .error
            }
            if lhs.hostLabel != rhs.hostLabel {
                return lhs.hostLabel.localizedCaseInsensitiveCompare(rhs.hostLabel) == .orderedAscending
            }
            return lhs.source.rawValue < rhs.source.rawValue
        }
        return out
    }

    private nonisolated static func fetchTranscriptsIfNeeded(
        enabled: Bool,
        service: NativeGlobalSearchService,
        profile: ServerProfile,
        query: String,
        options: NativeGlobalSearchQueryOptions
    ) async -> Result<NativeGlobalSearchTranscriptResponse, Error>? {
        guard enabled else { return nil }
        do {
            return .success(try await service.searchTranscripts(profile: profile, query: query, options: options))
        } catch {
            return .failure(error)
        }
    }

    private nonisolated static func fetchNotesIfNeeded(
        enabled: Bool,
        service: NativeGlobalSearchService,
        profile: ServerProfile,
        query: String,
        options: NativeGlobalSearchQueryOptions
    ) async -> Result<NativeGlobalSearchNotesResponse, Error>? {
        guard enabled else { return nil }
        do {
            return .success(try await service.searchNotes(profile: profile, query: query, options: options))
        } catch {
            return .failure(error)
        }
    }

    private nonisolated static func isCancellation<T>(_ result: Result<T, Error>?) -> Bool {
        guard case .failure(let error) = result else { return false }
        if error is CancellationError { return true }
        if let urlErr = error as? URLError, urlErr.code == .cancelled { return true }
        return false
    }

    private nonisolated static func isUnauthorized<T>(_ result: Result<T, Error>?) -> Bool {
        guard case .failure(let error) = result else { return false }
        return (error as? NativeGlobalSearchError) == .unauthorized
    }
}
