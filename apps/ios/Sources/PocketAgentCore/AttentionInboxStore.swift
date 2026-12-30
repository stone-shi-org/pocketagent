import Combine
import Foundation

/// Strictly memory-only observable store driving PA-357's 120 Hz native SwiftUI
/// Attention & Triage Inbox (`AttentionInboxView`).
///
/// Security & privacy invariants:
/// - **Memory-only**: never persists approvals, CI failures, due reviews, or
///   digest items to disk, `UserDefaults`, App Group, or Keychain.
/// - **Immediate wipe**: cleared on App Lock, logout (`setAuthenticated(false)`),
///   server switch, and server delete, with a monotonic `stateGeneration` counter
///   discarding any stale in-flight async responses.
/// - **Never auto-approve**: `resolveApproval(...)` requires explicit human action
///   (`explicitUserAction: true`), never schedules any timer or timeout decay into
///   Allow, and is strictly denied whenever App Lock is active.
@MainActor
public final class AttentionInboxStore: ObservableObject {
    @Published public private(set) var approvals: [AttentionApprovalItem] = []
    @Published public private(set) var browserHelps: [AttentionBrowserHelpItem] = []
    @Published public private(set) var ciFailures: [AttentionCIFailureItem] = []
    @Published public private(set) var dueReviews: [AttentionDueReviewItem] = []
    @Published public private(set) var digest: AttentionDigestDocument?
    @Published public private(set) var isLoading = false
    @Published public private(set) var errorMessage: String?
    @Published public private(set) var partialWarnings: [String] = []
    @Published public private(set) var lastRefreshedAt: Date?
    @Published public private(set) var isLocked = false
    @Published public private(set) var isAuthenticated = true
    @Published public private(set) var inFlightApprovalIDs: Set<String> = []
    @Published public private(set) var inFlightDigestLines: Set<Int> = []
    @Published public private(set) var inFlightDismissCIIDs: Set<String> = []
    @Published public private(set) var isClearingAllCIFailures = false

    private let service: AttentionInboxService
    private var stateGeneration: UInt64 = 0
    private var activeRefreshToken: UInt64 = 0
    private var mutationVersion: UInt64 = 0

    public init(service: AttentionInboxService) {
        self.service = service
    }

    public var totalBadgeCount: Int {
        guard !isLocked else { return 0 }
        return approvals.count + browserHelps.count + ciFailures.count + dueReviews.count + (digest?.uncheckedCount ?? 0)
    }

    public var isEmpty: Bool {
        approvals.isEmpty && browserHelps.isEmpty && ciFailures.isEmpty && dueReviews.isEmpty && (digest?.items.isEmpty ?? true)
    }

    // MARK: - Lifecycle & Privacy Wipes

    public func clearAll() {
        stateGeneration &+= 1
        activeRefreshToken &+= 1
        mutationVersion &+= 1
        approvals = []
        browserHelps = []
        ciFailures = []
        dueReviews = []
        digest = nil
        isLoading = false
        errorMessage = nil
        partialWarnings = []
        lastRefreshedAt = nil
        inFlightApprovalIDs = []
        inFlightDigestLines = []
        inFlightDismissCIIDs = []
        isClearingAllCIFailures = false
    }

    public func setLocked(_ locked: Bool) {
        let wasLocked = isLocked
        isLocked = locked
        if locked && !wasLocked {
            clearAll()
        } else if locked {
            clearAll()
        }
    }

    public func setAuthenticated(_ authenticated: Bool) {
        isAuthenticated = authenticated
        if !authenticated {
            clearAll()
        }
    }

    public func handleServerSwitched() {
        clearAll()
    }

    public func handleServerDeleted() {
        clearAll()
    }

    // MARK: - Refresh (Pull-to-Refresh & Initial Open)

    public func refresh(
        for profile: ServerProfile?,
        activeHostID: String? = nil,
        asOfDate: String? = nil,
        now: Date = Date()
    ) async {
        guard !isLocked, AppLockPolicy.allowsAttentionInboxPresentation(isLocked: isLocked) else {
            clearAll()
            return
        }
        guard let profile else {
            clearAll()
            return
        }

        let startGeneration = stateGeneration
        activeRefreshToken &+= 1
        let myRefreshToken = activeRefreshToken
        let startMutationVersion = mutationVersion
        isLoading = true
        errorMessage = nil

        let dateString = asOfDate ?? Self.formatLocalISODate(now)
        do {
            let snapshot = try await service.fetchSnapshot(
                profile: profile,
                activeHostID: activeHostID,
                asOfDate: dateString
            )
            // Post-await guard: never repopulate if locked, logged out, or switched mid-flight.
            guard !isLocked, stateGeneration == startGeneration else {
                return
            }
            if activeRefreshToken == myRefreshToken {
                isLoading = false
            }
            // Discard stale refresh snapshots superseded by a newer refresh or a
            // local triage mutation (e.g. approval resolved / CI sent / checkbox toggled)
            // so resolved approvals never briefly reappear.
            guard activeRefreshToken == myRefreshToken,
                  mutationVersion == startMutationVersion else {
                return
            }
            approvals = snapshot.approvals
            browserHelps = snapshot.browserHelps
            ciFailures = snapshot.ciFailures
            dueReviews = snapshot.dueReviews
            digest = snapshot.digest
            partialWarnings = snapshot.partialErrors
            lastRefreshedAt = now
            isAuthenticated = true
        } catch let error as HeadlessClientError where error == .signedOut {
            guard !isLocked, stateGeneration == startGeneration, activeRefreshToken == myRefreshToken else { return }
            clearAll()
            isAuthenticated = false
            errorMessage = "Sign in to load your Attention Inbox."
        } catch {
            guard !isLocked, stateGeneration == startGeneration, activeRefreshToken == myRefreshToken else { return }
            isLoading = false
            errorMessage = error.localizedDescription
        }
    }

    // MARK: - Pending Tool Approval Triage (Never Auto-Approves)

    /// Resolves a pending tool approval strictly in response to an explicit human
    /// swipe or button tap. Refuses automatically when locked, when `explicitUserAction`
    /// is false, or when the item is not in the live pending list.
    @discardableResult
    public func resolveApproval(
        itemID: String,
        decision: AttentionApprovalDecision,
        explicitUserAction: Bool,
        profile: ServerProfile?
    ) async -> AttentionApprovalActionOutcome {
        guard explicitUserAction else {
            return .requiresExplicitUserAction
        }
        let chromeAction: NativeChromeActionKind = (decision == .allow) ? .approvalAllow : .approvalDeny
        guard !isLocked, AppLockPolicy.allows(chromeAction: chromeAction, isLocked: isLocked) else {
            return .deniedWhileLocked
        }
        guard let profile else {
            return .failed("No active server configured.")
        }
        guard let item = approvals.first(where: { $0.id == itemID }) else {
            return .notPending
        }
        guard item.canSwipeDecide else {
            return .requiresInApp(route: item.route)
        }
        guard !inFlightApprovalIDs.contains(itemID) else {
            return .failed("Approval decision already in progress.")
        }

        let startGeneration = stateGeneration
        inFlightApprovalIDs.insert(itemID)
        defer { inFlightApprovalIDs.remove(itemID) }

        let outcome = await service.submitApprovalDecision(
            profile: profile,
            item: item,
            decision: decision
        )

        guard !isLocked, stateGeneration == startGeneration else {
            return .staleGeneration
        }

        switch outcome {
        case .resolved, .alreadyResolved:
            mutationVersion &+= 1
            approvals.removeAll { $0.id == itemID }
        case .needsReauth:
            errorMessage = "Sign in required to respond to approvals."
        case .requiresInApp, .failed, .deniedWhileLocked, .requiresExplicitUserAction, .notPending, .staleGeneration:
            break
        }

        return outcome
    }

    // MARK: - Failed CI Build Actions

    @discardableResult
    public func sendCIFailure(
        itemID: String,
        profile: ServerProfile?
    ) async -> AttentionCISendOutcome {
        guard !isLocked, AppLockPolicy.allowsAttentionInboxPresentation(isLocked: isLocked) else {
            return .deniedWhileLocked
        }
        guard let profile else {
            return .failed("No active server configured.")
        }
        guard let index = ciFailures.firstIndex(where: { $0.id == itemID }) else {
            return .notFound
        }
        if case .sending = ciFailures[index].sendState {
            return .failed("Already sending CI failure to agent.")
        }

        let item = ciFailures[index]
        let startGeneration = stateGeneration
        ciFailures[index].sendState = .sending

        let outcome = await service.sendCIFailureToAgent(profile: profile, item: item)

        guard !isLocked, stateGeneration == startGeneration else {
            return .staleGeneration
        }

        guard let currentIndex = ciFailures.firstIndex(where: { $0.id == itemID }) else {
            return outcome
        }

        switch outcome {
        case .sent(_, let delivery, let targetRoute):
            mutationVersion &+= 1
            ciFailures[currentIndex].sendState = .sent(delivery: delivery, targetRoute: targetRoute)
        case .notFound:
            mutationVersion &+= 1
            ciFailures.remove(at: currentIndex)
        case .needsReauth:
            ciFailures[currentIndex].sendState = .failed("Sign in required.")
        case .failed(let message):
            ciFailures[currentIndex].sendState = .failed(message)
        case .deniedWhileLocked, .staleGeneration:
            ciFailures[currentIndex].sendState = .idle
        }
        return outcome
    }

    /// Marks one failed CI build as seen (`POST /api/ci/agent-builds/seen` or
    /// `POST /api/hub/ci/agent-builds/seen`) and removes it from in-memory state once confirmed.
    @discardableResult
    public func dismissCIFailure(
        itemID: String,
        profile: ServerProfile?
    ) async -> AttentionCIMarkSeenOutcome {
        guard !isLocked, AppLockPolicy.allowsAttentionInboxPresentation(isLocked: isLocked) else {
            return .deniedWhileLocked
        }
        guard let profile else {
            return .failed("No active server configured.")
        }
        guard let item = ciFailures.first(where: { $0.id == itemID }) else {
            return .marked(markedCount: 0)
        }
        guard !isClearingAllCIFailures, !inFlightDismissCIIDs.contains(itemID) else {
            return .failed("CI dismiss already in progress.")
        }

        let startGeneration = stateGeneration
        inFlightDismissCIIDs.insert(itemID)
        defer { inFlightDismissCIIDs.remove(itemID) }

        let outcome = await service.markCIFailuresSeen(profile: profile, items: [item])

        guard !isLocked, stateGeneration == startGeneration else {
            return .staleGeneration
        }

        switch outcome {
        case .marked:
            mutationVersion &+= 1
            ciFailures.removeAll { $0.id == itemID }
        case .needsReauth:
            clearAll()
            isAuthenticated = false
            errorMessage = "Sign in required to dismiss CI builds."
        case .failed(let message):
            errorMessage = message
        case .deniedWhileLocked, .staleGeneration:
            break
        }
        return outcome
    }

    /// Marks all failed CI builds as seen (`POST /api[/hub]/ci/agent-builds/seen` with `{}`)
    /// and clears the in-memory failed CI list once confirmed.
    @discardableResult
    public func clearAllCIFailures(
        profile: ServerProfile?
    ) async -> AttentionCIMarkSeenOutcome {
        guard !isLocked, AppLockPolicy.allowsAttentionInboxPresentation(isLocked: isLocked) else {
            return .deniedWhileLocked
        }
        guard let profile else {
            return .failed("No active server configured.")
        }
        guard !ciFailures.isEmpty else {
            return .marked(markedCount: 0)
        }
        guard !isClearingAllCIFailures else {
            return .failed("Clearing CI builds is already in progress.")
        }

        let startGeneration = stateGeneration
        isClearingAllCIFailures = true
        defer {
            if stateGeneration == startGeneration {
                isClearingAllCIFailures = false
            }
        }

        let outcome = await service.markCIFailuresSeen(profile: profile, items: nil)

        guard !isLocked, stateGeneration == startGeneration else {
            return .staleGeneration
        }

        switch outcome {
        case .marked:
            mutationVersion &+= 1
            ciFailures = []
        case .needsReauth:
            clearAll()
            isAuthenticated = false
            errorMessage = "Sign in required to dismiss CI builds."
        case .failed(let message):
            errorMessage = message
        case .deniedWhileLocked, .staleGeneration:
            break
        }
        return outcome
    }

    // MARK: - Knowledge Studio Digest Checkbox Toggles

    @discardableResult
    public func toggleDigestCheckbox(
        line: Int,
        profile: ServerProfile?,
        activeHostID: String? = nil
    ) async -> AttentionDigestToggleOutcome {
        guard !isLocked, AppLockPolicy.allowsAttentionInboxPresentation(isLocked: isLocked) else {
            return .deniedWhileLocked
        }
        guard let profile else {
            return .failed("No active server configured.")
        }
        guard let currentDigest = digest,
              currentDigest.items.contains(where: { $0.line == line }) else {
            return .noActiveDigest
        }
        guard inFlightDigestLines.isEmpty else {
            return .failed("Another digest checkbox update is already in progress.")
        }

        let startGeneration = stateGeneration
        inFlightDigestLines.insert(line)
        defer { inFlightDigestLines.remove(line) }

        let outcome = await service.toggleDigestCheckbox(
            profile: profile,
            digest: currentDigest,
            line: line
        )

        guard !isLocked, stateGeneration == startGeneration else {
            return .staleGeneration
        }

        switch outcome {
        case .toggled(let updatedLine, let checked, let newVersion):
            mutationVersion &+= 1
            if var updated = digest {
                updated.version = newVersion
                if let idx = updated.items.firstIndex(where: { $0.line == updatedLine || $0.line == line }) {
                    updated.items[idx].checked = checked
                }
                digest = updated
            }
        case .conflictReloaded:
            await refresh(for: profile, activeHostID: activeHostID ?? currentDigest.hostID)
        case .needsReauth:
            errorMessage = "Sign in required to update digest checkboxes."
        case .failed(let message):
            errorMessage = message
        case .deniedWhileLocked, .noActiveDigest, .staleGeneration:
            break
        }

        return outcome
    }

    public func removeBrowserHelp(helpID: String?, browserID: String) {
        mutationVersion &+= 1
        browserHelps.removeAll { item in
            if let helpID, let itemHelpID = item.helpID {
                return itemHelpID == helpID
            }
            return item.browserID == browserID
        }
    }

    // MARK: - Helpers

    public static func formatLocalISODate(_ date: Date = Date(), calendar: Calendar = .current) -> String {
        let comps = calendar.dateComponents([.year, .month, .day], from: date)
        let y = comps.year ?? 1970
        let m = comps.month ?? 1
        let d = comps.day ?? 1
        return String(format: "%04d-%02d-%02d", y, m, d)
    }
}
