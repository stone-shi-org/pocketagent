import Foundation

// MARK: - macOS Workspace Inspector Info Tab Models & Pure Logic (PA-434)

/// Visual severity tone for a thin horizontal inspector meter.
/// Gray below 80%, orange at or above 80% ("close to a limit").
public enum WorkspaceInspectorMeterTone: String, Equatable, Hashable, Sendable {
    case neutral
    case warn
}

/// Visual tone for a plain label/value row inside the Inspector Info tab.
public enum WorkspaceInspectorValueTone: String, Equatable, Hashable, Sendable {
    case primary
    case secondary
    case accent
    case warning
    case danger
}

/// High-level target category currently summarized by the Inspector Info tab.
public enum WorkspaceInspectorInfoKind: String, Equatable, Hashable, Sendable {
    case codingSession
    case plannerChat
    case empty
}

/// One plain label-and-value row under a small heading in the Inspector Info tab.
public struct WorkspaceInspectorDetailRow: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let label: String
    public let value: String
    public let detail: String?
    public let tooltip: String?
    public let tone: WorkspaceInspectorValueTone
    public let monospacedValue: Bool

    public init(
        id: String,
        label: String,
        value: String,
        detail: String? = nil,
        tooltip: String? = nil,
        tone: WorkspaceInspectorValueTone = .primary,
        monospacedValue: Bool = false
    ) {
        self.id = id
        self.label = label
        self.value = value
        self.detail = detail
        self.tooltip = tooltip
        self.tone = tone
        self.monospacedValue = monospacedValue
    }
}

/// One thin horizontal progress meter row (context occupancy or provider quota window).
public struct WorkspaceInspectorMeterRow: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let label: String
    public let valueText: String
    public let fraction: Double
    public let percent: Int
    public let tone: WorkspaceInspectorMeterTone
    public let detail: String?
    public let tooltip: String?

    public init(
        id: String,
        label: String,
        valueText: String,
        fraction: Double,
        percent: Int,
        tone: WorkspaceInspectorMeterTone,
        detail: String? = nil,
        tooltip: String? = nil
    ) {
        self.id = id
        self.label = label
        self.valueText = valueText
        self.fraction = fraction.isFinite ? min(1.0, max(0.0, fraction)) : 0.0
        self.percent = min(100, max(0, percent))
        self.tone = tone
        self.detail = detail
        self.tooltip = tooltip
    }
}

/// One changed or touched file row inside the Inspector Info tab, clickable to
/// open in the Changes (diff) tab or Files (code reader) tab.
public struct WorkspaceInspectorChangedFile: Identifiable, Equatable, Hashable, Sendable {
    public var id: String { relativePath }
    public let relativePath: String
    public let displayName: String
    public let directoryHint: String?
    public let additions: Int
    public let deletions: Int
    public let hasGitDiff: Bool
    public let status: String

    public init(
        relativePath: String,
        displayName: String,
        directoryHint: String? = nil,
        additions: Int = 0,
        deletions: Int = 0,
        hasGitDiff: Bool = true,
        status: String = "M"
    ) {
        self.relativePath = relativePath
        self.displayName = displayName
        self.directoryHint = directoryHint
        self.additions = max(0, additions)
        self.deletions = max(0, deletions)
        self.hasGitDiff = hasGitDiff
        self.status = status
    }
}

/// Complete, strictly in-memory presentation snapshot for the macOS Inspector Info tab.
public struct WorkspaceInspectorInfoSnapshot: Equatable, Sendable {
    public let kind: WorkspaceInspectorInfoKind
    public let sessionRows: [WorkspaceInspectorDetailRow]
    public let extraFolders: [String]
    public let standingNotices: [NativeDisclosureItem]
    public let contextMeter: WorkspaceInspectorMeterRow?
    public let providerLimitMeters: [WorkspaceInspectorMeterRow]
    public let rateLimit: NativeRateLimitInfo?
    public let costRow: WorkspaceInspectorDetailRow?
    public let backgroundTasks: [NativeChatBackgroundTaskItem]
    public let changedFiles: [WorkspaceInspectorChangedFile]

    // Pocket Agent chat-specific context
    public let attachedDocWorkspace: NativeChatAttachedDocWorkspace?
    public let attachedDocWorkspaceFileCount: Int
    public let docWorkspaces: [NativeChatAttachedDocWorkspace]
    public let artifactsCount: Int
    public let primaryArtifactsCount: Int
    public let artifactsSupported: Bool
    public let geminiLiveStatus: NativeChatGeminiLiveStatus
    public let parentChatID: String?
    public let sharedBrowser: NativeChatSharedBrowserScope?

    public init(
        kind: WorkspaceInspectorInfoKind,
        sessionRows: [WorkspaceInspectorDetailRow] = [],
        extraFolders: [String] = [],
        standingNotices: [NativeDisclosureItem] = [],
        contextMeter: WorkspaceInspectorMeterRow? = nil,
        providerLimitMeters: [WorkspaceInspectorMeterRow] = [],
        rateLimit: NativeRateLimitInfo? = nil,
        costRow: WorkspaceInspectorDetailRow? = nil,
        backgroundTasks: [NativeChatBackgroundTaskItem] = [],
        changedFiles: [WorkspaceInspectorChangedFile] = [],
        attachedDocWorkspace: NativeChatAttachedDocWorkspace? = nil,
        attachedDocWorkspaceFileCount: Int = 0,
        docWorkspaces: [NativeChatAttachedDocWorkspace] = [],
        artifactsCount: Int = 0,
        primaryArtifactsCount: Int = 0,
        artifactsSupported: Bool = false,
        geminiLiveStatus: NativeChatGeminiLiveStatus = .default,
        parentChatID: String? = nil,
        sharedBrowser: NativeChatSharedBrowserScope? = nil
    ) {
        self.kind = kind
        self.sessionRows = sessionRows
        self.extraFolders = extraFolders
        self.standingNotices = standingNotices
        self.contextMeter = contextMeter
        self.providerLimitMeters = providerLimitMeters
        self.rateLimit = rateLimit
        self.costRow = costRow
        self.backgroundTasks = backgroundTasks
        self.changedFiles = changedFiles
        self.attachedDocWorkspace = attachedDocWorkspace
        self.attachedDocWorkspaceFileCount = max(0, attachedDocWorkspaceFileCount)
        self.docWorkspaces = docWorkspaces
        self.artifactsCount = max(0, artifactsCount)
        self.primaryArtifactsCount = max(0, primaryArtifactsCount)
        self.artifactsSupported = artifactsSupported
        self.geminiLiveStatus = geminiLiveStatus
        self.parentChatID = parentChatID
        self.sharedBrowser = sharedBrowser
    }

    public var hasUsageSection: Bool {
        contextMeter != nil
            || !providerLimitMeters.isEmpty
            || rateLimit != nil
            || costRow != nil
    }

    public var hasActiveBackgroundTasks: Bool {
        backgroundTasks.contains(where: \.isRunning)
    }

    public static let empty = WorkspaceInspectorInfoSnapshot(kind: .empty)
}

/// Pure Foundation-only formatting and grouping helpers for the macOS Inspector Info tab (PA-434).
public enum WorkspaceInspectorInfoBuilder {
    /// Threshold at which thin gray inspector meters switch to orange ("close to a limit").
    public static let meterWarningThresholdPercent: Double = 80.0

    /// Classifies a percentage for thin inspector meters: gray below 80%, orange from 80%.
    public static func meterTone(percent: Double) -> WorkspaceInspectorMeterTone {
        guard percent.isFinite else { return .neutral }
        return percent >= meterWarningThresholdPercent ? .warn : .neutral
    }

    /// Formats context-window occupancy into a thin meter row (`38%` / `<1%`, orange from 80%).
    public static func buildContextMeterRow(
        _ usage: NativeContextUsage
    ) -> WorkspaceInspectorMeterRow {
        let presentation = NativeChatHeaderFormatter.formatContextUsage(usage)
        let ratio: Double
        if usage.contextWindow > 0 {
            ratio = min(1.0, max(0.0, Double(usage.usedTokens) / Double(usage.contextWindow)))
        } else {
            ratio = 0.0
        }
        let valueText = (usage.usedTokens > 0 && presentation.percent == 0)
            ? "<1%"
            : "\(presentation.percent)%"
        let tokenDetail = formatTokenPair(used: usage.usedTokens, total: usage.contextWindow)
        return WorkspaceInspectorMeterRow(
            id: "context",
            label: "Context",
            valueText: valueText,
            fraction: ratio,
            percent: presentation.percent,
            tone: meterTone(percent: Double(presentation.percent)),
            detail: tokenDetail,
            tooltip: presentation.detail
        )
    }

    /// Formats provider rate-limit quota windows for the current host (prioritizing the active
    /// session's provider when known) into thin meter rows with reset times.
    public static func buildProviderLimitRows(
        providers: [NativeUsageProviderSnapshot],
        isHub: Bool,
        selectedHostID: String?,
        activeAgentID: String?,
        now: Date = Date()
    ) -> [WorkspaceInspectorMeterRow] {
        let scoped: [NativeUsageProviderSnapshot]
        if isHub, let selectedHostID, !selectedHostID.isEmpty {
            scoped = providers.filter { $0.isRenderable && $0.hostID == selectedHostID }
        } else {
            scoped = providers.filter(\.isRenderable)
        }
        guard !scoped.isEmpty else { return [] }

        let activeProviderKind = activeAgentID.flatMap(NativeUsageProviderKind.from(rawAgentID:))
        let ordered = scoped.sorted { lhs, rhs in
            let lMatch = activeProviderKind != nil && lhs.provider == activeProviderKind
            let rMatch = activeProviderKind != nil && rhs.provider == activeProviderKind
            if lMatch != rMatch { return lMatch }
            return lhs.displayName.localizedCaseInsensitiveCompare(rhs.displayName) == .orderedAscending
        }

        let includeProviderPrefix = ordered.count > 1
        var rows: [WorkspaceInspectorMeterRow] = []

        for provider in ordered {
            for (idx, window) in provider.effectiveWindows.enumerated() {
                let rawWindowLabel = window.label.trimmingCharacters(in: .whitespacesAndNewlines)
                let baseLabel = rawWindowLabel.isEmpty ? "Limit" : formatWindowLabel(rawWindowLabel)
                let displayLabel: String
                if includeProviderPrefix,
                   !baseLabel.localizedCaseInsensitiveContains(provider.displayName) {
                    displayLabel = "\(provider.displayName) · \(baseLabel)"
                } else {
                    displayLabel = baseLabel
                }

                let resetDetail = formatResetDetail(for: window, now: now)
                let percent = window.roundedPercentUsed
                let tooltipParts = [
                    "\(provider.displayName) \(baseLabel): \(percent)% used (\(Int(window.percentRemaining.rounded()))% left)",
                    resetDetail,
                ].compactMap { $0 }

                rows.append(WorkspaceInspectorMeterRow(
                    id: "limit:\(provider.id):\(idx):\(window.id)",
                    label: displayLabel,
                    valueText: "\(percent)%",
                    fraction: window.percentUsed / 100.0,
                    percent: percent,
                    tone: meterTone(percent: window.percentUsed),
                    detail: resetDetail,
                    tooltip: tooltipParts.joined(separator: " · ")
                ))
            }
        }
        return rows
    }

    /// Formats a clean reset time string combining live countdown and verbatim label when available.
    public static func formatResetDetail(
        for window: NativeUsageWindow,
        now: Date = Date()
    ) -> String? {
        let countdown = NativeUsageGaugeLayout.formatResetCountdown(for: window, now: now)
        let rawLabel = nonEmpty(window.resetsAtLabel)
        if let countdown, let rawLabel {
            if rawLabel.localizedCaseInsensitiveContains(countdown) {
                return "Resets \(rawLabel)"
            }
            return "Resets \(countdown) (\(rawLabel))"
        }
        if let countdown {
            return "Resets \(countdown)"
        }
        if let rawLabel {
            return "Resets \(rawLabel)"
        }
        return nil
    }

    /// Formats observed session spend/tokens into a concise Cost row (e.g. `"$1.42"` or `"$0.0042"`).
    public static func buildCostRow(
        spend: NativeUsageSpendBreakdown?
    ) -> WorkspaceInspectorDetailRow? {
        guard let spend, spend.hasAnyMetric else { return nil }
        let costText: String?
        if let usd = spend.spendUsd, usd.isFinite, usd > 0 {
            if usd >= 0.01 {
                costText = String(format: "$%.2f", usd)
            } else {
                costText = String(format: "$%.4f", usd)
            }
        } else {
            costText = nil
        }

        let tokenSummary = formatTokenSummary(spend: spend)

        if let costText {
            return WorkspaceInspectorDetailRow(
                id: "cost",
                label: "Cost",
                value: costText,
                detail: tokenSummary,
                tooltip: tokenSummary.map { "\(costText) · \($0)" } ?? costText,
                tone: .primary,
                monospacedValue: true
            )
        }
        if let tokenSummary {
            return WorkspaceInspectorDetailRow(
                id: "cost",
                label: "Tokens",
                value: tokenSummary,
                detail: nil,
                tooltip: tokenSummary,
                tone: .primary,
                monospacedValue: true
            )
        }
        return nil
    }

    /// Resolves the concise Approvals value row (`Ask first`, `Auto-approve`, `Edits auto-approved`).
    public static func buildCodingApprovalsRow(
        session: NativeChatSessionMetadata?,
        currentModeID: String?,
        currentModeLabel: String?,
        fallbackSkipPermissions: Bool = false
    ) -> WorkspaceInspectorDetailRow {
        let skipPermissions = session?.skipPermissionsEnabled ?? fallbackSkipPermissions
        let modeAutoApproves = NativeDisclosureBuilder.isAutoApprovingAgentMode(currentModeID)

        if skipPermissions {
            return WorkspaceInspectorDetailRow(
                id: "approvals",
                label: "Approvals",
                value: "Auto-approve",
                detail: "Bypassed for this session",
                tooltip: "Approvals are bypassed for this session — tool calls run unattended.",
                tone: .warning
            )
        }
        if modeAutoApproves {
            let modeTitle = nonEmpty(currentModeLabel) ?? nonEmpty(currentModeID) ?? "Auto"
            return WorkspaceInspectorDetailRow(
                id: "approvals",
                label: "Approvals",
                value: "Auto-approve · \(modeTitle)",
                detail: nil,
                tooltip: "Current agent mode (\(modeTitle)) auto-approves matching tool calls without asking.",
                tone: .warning
            )
        }
        if let approvalDisclosure = nonEmpty(session?.approvalDisclosure) {
            return WorkspaceInspectorDetailRow(
                id: "approvals",
                label: "Approvals",
                value: "Edits auto-approved",
                detail: nil,
                tooltip: approvalDisclosure,
                tone: .warning
            )
        }
        return WorkspaceInspectorDetailRow(
            id: "approvals",
            label: "Approvals",
            value: "Ask first",
            detail: nil,
            tooltip: "Tool calls wait for explicit human approval.",
            tone: .primary
        )
    }

    /// Resolves the concise Approvals value row for a Pocket Agent chat.
    public static func buildPlannerApprovalsRow(
        chat: NativeChatPlannerMetadata?,
        attachedDocWorkspace: NativeChatAttachedDocWorkspace?,
        fallbackSkipToolApprovals: Bool = false
    ) -> WorkspaceInspectorDetailRow {
        let skipApprovals = chat?.skipToolApprovalsEnabled ?? fallbackSkipToolApprovals
        if skipApprovals {
            return WorkspaceInspectorDetailRow(
                id: "approvals",
                label: "Approvals",
                value: "Auto-approve",
                detail: "Bypassed for this chat",
                tooltip: "Tool approvals are bypassed in this chat.",
                tone: .warning
            )
        }
        let workspaceAutoApprove: Bool = {
            if let ws = attachedDocWorkspace {
                return ws.autoApproveEdits && ws.versionStoreAvailable
            }
            return chat?.docWorkspaceAutoApproveEdits == true
        }()
        if workspaceAutoApprove {
            return WorkspaceInspectorDetailRow(
                id: "approvals",
                label: "Approvals",
                value: "Edits auto-approved",
                detail: nil,
                tooltip: "Workspace file, notebook, and annotation edits are auto-approved with automatic version snapshots.",
                tone: .warning
            )
        }
        return WorkspaceInspectorDetailRow(
            id: "approvals",
            label: "Approvals",
            value: "Ask first",
            detail: nil,
            tooltip: "Tool calls wait for explicit human approval.",
            tone: .primary
        )
    }

    /// Resolves the "Kept alive" row from session durability / holder metadata.
    public static func buildKeptAliveRow(
        session: NativeChatSessionMetadata
    ) -> WorkspaceInspectorDetailRow? {
        guard let holder = NativeChatHeaderFormatter.describeHolderMode(session: session) else {
            return nil
        }
        switch holder.mode {
        case .held:
            return WorkspaceInspectorDetailRow(
                id: "kept-alive",
                label: "Kept alive",
                value: "pa-holder",
                detail: "Survives restarts",
                tooltip: holder.tooltip,
                tone: .primary
            )
        case .tmux:
            return WorkspaceInspectorDetailRow(
                id: "kept-alive",
                label: "Kept alive",
                value: "tmux",
                detail: "Survives restarts",
                tooltip: holder.tooltip,
                tone: .primary
            )
        case .direct:
            return WorkspaceInspectorDetailRow(
                id: "kept-alive",
                label: "Kept alive",
                value: "Direct",
                detail: "Stops on restart",
                tooltip: holder.tooltip,
                tone: .secondary
            )
        }
    }

    /// Merges live Git diff files and session touched files into deduplicated changed-file
    /// rows with clean basenames (disambiguated when two files share a filename).
    public static func buildChangedFiles(
        diffFiles: [GitDiffFile],
        touchedFiles: [String],
        sessionCwd: String?
    ) -> [WorkspaceInspectorChangedFile] {
        struct RawEntry {
            let relativePath: String
            let additions: Int
            let deletions: Int
            let hasGitDiff: Bool
            let status: String
        }

        var entries: [RawEntry] = []
        var seen: Set<String> = []

        for file in diffFiles {
            let path = normalizeRelativeDisplayPath(file.newPath)
            guard !path.isEmpty, seen.insert(path).inserted else { continue }
            entries.append(RawEntry(
                relativePath: path,
                additions: file.additions,
                deletions: file.deletions,
                hasGitDiff: true,
                status: file.kind.badgeText
            ))
        }

        for raw in touchedFiles {
            let rel = NativeChatHeaderFormatter.relativeFilePath(raw, sessionCwd: sessionCwd)
                ?? normalizeRelativeDisplayPath(raw)
            guard !rel.isEmpty, seen.insert(rel).inserted else { continue }
            entries.append(RawEntry(
                relativePath: rel,
                additions: 0,
                deletions: 0,
                hasGitDiff: false,
                status: "T"
            ))
        }

        // Count basenames so collisions get disambiguated with their parent folder.
        var basenameCounts: [String: Int] = [:]
        for entry in entries {
            let base = basename(of: entry.relativePath)
            basenameCounts[base, default: 0] += 1
        }

        return entries.map { entry in
            let base = basename(of: entry.relativePath)
            let parent = parentDirectory(of: entry.relativePath)
            let displayName: String
            if (basenameCounts[base] ?? 0) > 1, let parent, !parent.isEmpty {
                let immediateParent = basename(of: parent)
                displayName = immediateParent.isEmpty ? entry.relativePath : "\(immediateParent)/\(base)"
            } else {
                displayName = base.isEmpty ? entry.relativePath : base
            }
            return WorkspaceInspectorChangedFile(
                relativePath: entry.relativePath,
                displayName: displayName,
                directoryHint: parent,
                additions: entry.additions,
                deletions: entry.deletions,
                hasGitDiff: entry.hasGitDiff,
                status: entry.status
            )
        }
    }

    /// Normalizes and deduplicates extra workspace directories while preserving order.
    public static func sanitizeExtraFolders(_ directories: [String]) -> [String] {
        var result: [String] = []
        var seen: Set<String> = []
        for raw in directories {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty, seen.insert(trimmed).inserted else { continue }
            result.append(trimmed)
        }
        return result
    }

    /// Builds a complete Info tab snapshot for a coding session.
    public static func buildCodingSessionSnapshot(
        profile: ServerProfile,
        hostLabel: String?,
        selectedHostID: String?,
        session: NativeChatSessionMetadata?,
        fallbackSessionItem: FleetSessionItem?,
        projects: [FleetProjectItem],
        availableModels: [NativeChatModelInfo],
        activeModelID: String?,
        currentModeID: String?,
        currentModeLabel: String?,
        contextUsage: NativeContextUsage?,
        usageProviders: [NativeUsageProviderSnapshot],
        rateLimit: NativeRateLimitInfo?,
        observedSpend: NativeUsageSpendBreakdown?,
        backgroundTasks: [NativeChatBackgroundTaskItem],
        diffFiles: [GitDiffFile],
        touchedFiles: [String],
        artifactsCount: Int,
        primaryArtifactsCount: Int,
        artifactsSupported: Bool,
        sharedBrowser: NativeChatSharedBrowserScope?,
        sessionStatusLabel: String?,
        now: Date = Date()
    ) -> WorkspaceInspectorInfoSnapshot {
        var rows: [WorkspaceInspectorDetailRow] = []

        // Agent
        let agentName = nonEmpty(session?.agentDisplayName)
            ?? nonEmpty(fallbackSessionItem?.agentDisplayName)
            ?? nonEmpty(session?.agent)
            ?? nonEmpty(fallbackSessionItem?.agent)
        if let agentName {
            rows.append(WorkspaceInspectorDetailRow(
                id: "agent",
                label: "Agent",
                value: agentName
            ))
        }

        // Model
        let resolvedModel = NativeChatHeaderFormatter.modelDisplayName(
            models: availableModels,
            modelID: activeModelID ?? session?.model
        )
        if let resolvedModel = nonEmpty(resolvedModel) {
            rows.append(WorkspaceInspectorDetailRow(
                id: "model",
                label: "Model",
                value: resolvedModel
            ))
        }

        // Host
        let resolvedHost = nonEmpty(hostLabel) ?? nonEmpty(profile.name)
        if let resolvedHost {
            rows.append(WorkspaceInspectorDetailRow(
                id: "host",
                label: "Host",
                value: resolvedHost
            ))
        }

        // Branch (+ worktree / git status)
        if let git = NativeChatHeaderFormatter.resolveGitContext(session: session, projects: projects) {
            let branchValue = git.showWorktree
                ? "\(git.branchDisplayLabel) · \(git.worktreeName ?? "")"
                : git.branchDisplayLabel
            let shortCommit = git.gitCommit.map { String($0.prefix(7)) }
            let detailParts = [shortCommit, git.gitStatusLabel].compactMap { nonEmpty($0) }
            let tooltip = session.map { NativeChatHeaderFormatter.formatGitTooltip(session: $0, git: git) }
                ?? branchValue
            rows.append(WorkspaceInspectorDetailRow(
                id: "branch",
                label: "Branch",
                value: branchValue,
                detail: detailParts.isEmpty ? nil : detailParts.joined(separator: " · "),
                tooltip: tooltip
            ))
        } else if let workspaceText = nonEmpty(session?.workspaceLabel) ?? nonEmpty(fallbackSessionItem?.cwd).map(basename(of:)) {
            rows.append(WorkspaceInspectorDetailRow(
                id: "workspace",
                label: "Folder",
                value: workspaceText,
                tooltip: nonEmpty(session?.cwd) ?? nonEmpty(fallbackSessionItem?.cwd)
            ))
        }

        // Approvals
        let fallbackSkip = fallbackSessionItem?.skipPermissionsEnabled ?? false
        rows.append(buildCodingApprovalsRow(
            session: session,
            currentModeID: currentModeID,
            currentModeLabel: currentModeLabel,
            fallbackSkipPermissions: fallbackSkip
        ))

        // Kept alive (durability / holder mode)
        if let session, let keptAlive = buildKeptAliveRow(session: session) {
            rows.append(keptAlive)
        }

        // Status (when provided)
        if let statusLabel = nonEmpty(sessionStatusLabel) {
            rows.append(WorkspaceInspectorDetailRow(
                id: "status",
                label: "Status",
                value: statusLabel,
                tone: statusLabel == "Error" ? .danger : (statusLabel == "Running" ? .accent : .secondary)
            ))
        }

        let extraFolders = sanitizeExtraFolders(session?.additionalDirectories ?? [])
        let disclosures = NativeDisclosureBuilder.buildCodingSessionDisclosures(
            session: session,
            currentModeID: currentModeID,
            currentModeLabel: currentModeLabel,
            fallbackSkipPermissions: fallbackSkip,
            fallbackAgentDisplayName: agentName
        )

        let contextMeter = contextUsage.map(buildContextMeterRow(_:))
        let limitMeters = buildProviderLimitRows(
            providers: usageProviders,
            isHub: profile.kind == .hub,
            selectedHostID: selectedHostID,
            activeAgentID: session?.agent ?? fallbackSessionItem?.agent,
            now: now
        )
        let costRow = buildCostRow(spend: observedSpend)
        let changedFiles = buildChangedFiles(
            diffFiles: diffFiles,
            touchedFiles: touchedFiles,
            sessionCwd: nonEmpty(session?.cwd) ?? nonEmpty(fallbackSessionItem?.cwd)
        )

        return WorkspaceInspectorInfoSnapshot(
            kind: .codingSession,
            sessionRows: rows,
            extraFolders: extraFolders,
            standingNotices: disclosures,
            contextMeter: contextMeter,
            providerLimitMeters: limitMeters,
            rateLimit: rateLimit,
            costRow: costRow,
            backgroundTasks: backgroundTasks,
            changedFiles: changedFiles,
            artifactsCount: artifactsCount,
            primaryArtifactsCount: primaryArtifactsCount,
            artifactsSupported: artifactsSupported,
            sharedBrowser: sharedBrowser
        )
    }

    /// Builds a complete Info tab snapshot for a Pocket Agent chat.
    public static func buildPlannerChatSnapshot(
        profile: ServerProfile,
        hostLabel: String?,
        selectedHostID: String?,
        planner: NativeChatPlannerMetadata?,
        fallbackPlannerItem: FleetPlannerChatItem?,
        availableModels: [NativeChatModelInfo],
        activeModelID: String?,
        attachedDocWorkspace: NativeChatAttachedDocWorkspace?,
        attachedDocWorkspaceFileCount: Int,
        docWorkspaces: [NativeChatAttachedDocWorkspace],
        artifactsCount: Int,
        geminiLiveStatus: NativeChatGeminiLiveStatus,
        contextUsage: NativeContextUsage?,
        usageProviders: [NativeUsageProviderSnapshot],
        observedSpend: NativeUsageSpendBreakdown?,
        backgroundTasks: [NativeChatBackgroundTaskItem],
        sharedBrowser: NativeChatSharedBrowserScope?,
        sessionStatusLabel: String?,
        now: Date = Date()
    ) -> WorkspaceInspectorInfoSnapshot {
        var rows: [WorkspaceInspectorDetailRow] = []

        // Agent (Pocket Agent workspace name)
        let agentName = nonEmpty(planner?.workspaceName)
            ?? nonEmpty(fallbackPlannerItem?.workspaceName)
            ?? "Pocket Agent"
        rows.append(WorkspaceInspectorDetailRow(
            id: "agent",
            label: "Agent",
            value: agentName
        ))

        // Model
        let resolvedModel = NativeChatHeaderFormatter.modelDisplayName(
            models: availableModels,
            modelID: activeModelID ?? planner?.lastModelId ?? fallbackPlannerItem?.lastModelID
        )
        if let resolvedModel = nonEmpty(resolvedModel) {
            rows.append(WorkspaceInspectorDetailRow(
                id: "model",
                label: "Model",
                value: resolvedModel
            ))
        }

        // Host
        let resolvedHost = nonEmpty(hostLabel) ?? nonEmpty(profile.name)
        if let resolvedHost {
            rows.append(WorkspaceInspectorDetailRow(
                id: "host",
                label: "Host",
                value: resolvedHost
            ))
        }

        // Approvals
        let fallbackSkip = fallbackPlannerItem?.skipToolApprovalsEnabled ?? false
        rows.append(buildPlannerApprovalsRow(
            chat: planner,
            attachedDocWorkspace: attachedDocWorkspace,
            fallbackSkipToolApprovals: fallbackSkip
        ))

        // Status
        if let statusLabel = nonEmpty(sessionStatusLabel) {
            rows.append(WorkspaceInspectorDetailRow(
                id: "status",
                label: "Status",
                value: statusLabel,
                tone: statusLabel == "Error" ? .danger : (statusLabel == "Running" ? .accent : .secondary)
            ))
        }

        // Standing notices (Gemini Live notice is rendered in its dedicated Gemini Live section below)
        let disclosures = NativeDisclosureBuilder.buildPlannerChatDisclosures(
            chat: planner,
            attachedDocWorkspace: attachedDocWorkspace,
            fallbackSkipToolApprovals: fallbackSkip,
            geminiLiveStatus: geminiLiveStatus,
            includeGeminiLiveInPill: false
        )

        let contextMeter = contextUsage.map(buildContextMeterRow(_:))
        let limitMeters = buildProviderLimitRows(
            providers: usageProviders,
            isHub: profile.kind == .hub,
            selectedHostID: selectedHostID,
            activeAgentID: nil,
            now: now
        )
        let costRow = buildCostRow(spend: observedSpend)
        let parentChatID = nonEmpty(planner?.parentChatId) ?? nonEmpty(fallbackPlannerItem?.parentChatID)

        return WorkspaceInspectorInfoSnapshot(
            kind: .plannerChat,
            sessionRows: rows,
            standingNotices: disclosures,
            contextMeter: contextMeter,
            providerLimitMeters: limitMeters,
            costRow: costRow,
            backgroundTasks: backgroundTasks,
            attachedDocWorkspace: attachedDocWorkspace,
            attachedDocWorkspaceFileCount: attachedDocWorkspaceFileCount,
            docWorkspaces: docWorkspaces,
            artifactsCount: artifactsCount,
            primaryArtifactsCount: artifactsCount,
            artifactsSupported: true,
            geminiLiveStatus: geminiLiveStatus,
            parentChatID: parentChatID,
            sharedBrowser: sharedBrowser
        )
    }

    // MARK: - Private Formatting Helpers

    private static func formatWindowLabel(_ raw: String) -> String {
        let lower = raw.lowercased()
        if lower == "5h" || lower == "5-hour" || lower == "5 hour" || lower == "5 hours" {
            return "5-hour limit"
        }
        if lower == "weekly" || lower == "7d" || lower == "7-day" || lower == "7 days" {
            return "Weekly limit"
        }
        return raw
    }

    private static func formatTokenPair(used: Int, total: Int) -> String {
        let formatter = NumberFormatter()
        formatter.locale = Locale(identifier: "en_US")
        formatter.numberStyle = .decimal
        let usedText = formatter.string(from: NSNumber(value: used)) ?? "\(used)"
        let totalText = formatter.string(from: NSNumber(value: total)) ?? "\(total)"
        return "\(usedText) / \(totalText) tokens"
    }

    private static func formatTokenSummary(spend: NativeUsageSpendBreakdown) -> String? {
        if let total = spend.totalTokens, total > 0 {
            return "\(formatCompactTokenCount(total)) tokens"
        }
        let inp = spend.inputTokens ?? 0
        let out = spend.outputTokens ?? 0
        if inp > 0 || out > 0 {
            return "\(formatCompactTokenCount(inp + out)) tokens"
        }
        return nil
    }

    public static func formatCompactTokenCount(_ count: Int) -> String {
        if count >= 1_000_000 {
            return String(format: "%.1fM", Double(count) / 1_000_000.0)
        }
        if count >= 1_000 {
            return String(format: "%.1fk", Double(count) / 1_000.0)
        }
        return "\(max(0, count))"
    }

    private static func normalizeRelativeDisplayPath(_ raw: String) -> String {
        let unified = raw
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "\\", with: "/")
        if unified.hasPrefix("./") {
            return String(unified.dropFirst(2))
        }
        return unified
    }

    private static func basename(of path: String) -> String {
        let trimmed = path.hasSuffix("/") ? String(path.dropLast()) : path
        return trimmed.split(separator: "/").last.map(String.init) ?? trimmed
    }

    private static func parentDirectory(of path: String) -> String? {
        let trimmed = path.hasSuffix("/") ? String(path.dropLast()) : path
        guard let slashIdx = trimmed.lastIndex(of: "/") else { return nil }
        let parent = String(trimmed[..<slashIdx])
        return parent.isEmpty ? nil : parent
    }

    private static func nonEmpty(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty else {
            return nil
        }
        return trimmed
    }
}
