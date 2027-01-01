package com.shifamily.pocketagent.core

import java.text.NumberFormat
import java.time.ZoneId
import java.util.Locale
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

// ---- Workspace Inspector Info Tab Models & Pure Formatting Logic (PA-453, mirrors WorkspaceInspectorInfo.swift) ----

/**
 * Visual severity tone for a thin horizontal inspector meter:
 * neutral/gray below 80%, orange at or above 80% ("close to a limit").
 */
enum class WorkspaceInspectorMeterTone(val wireValue: String) {
    NEUTRAL("neutral"),
    WARN("warn"),
}

/** Visual tone for a plain label/value row inside the Inspector Info tab. */
enum class WorkspaceInspectorValueTone(val wireValue: String) {
    PRIMARY("primary"),
    SECONDARY("secondary"),
    ACCENT("accent"),
    WARNING("warning"),
    DANGER("danger"),
}

/** High-level target category currently summarized by the Inspector Info tab. */
enum class WorkspaceInspectorInfoKind(val wireValue: String) {
    CODING_SESSION("codingSession"),
    PLANNER_CHAT("plannerChat"),
    EMPTY("empty"),
}

/** One plain label-and-value row under a small section heading in the Inspector Info tab. */
data class WorkspaceInspectorDetailRow(
    val id: String,
    val label: String,
    val value: String,
    val detail: String? = null,
    val tooltip: String? = null,
    val tone: WorkspaceInspectorValueTone = WorkspaceInspectorValueTone.PRIMARY,
    val monospacedValue: Boolean = false,
)

/** One thin horizontal progress meter row (context occupancy or provider quota window). */
data class WorkspaceInspectorMeterRow(
    val id: String,
    val label: String,
    val valueText: String,
    val fraction: Double,
    val percent: Int,
    val tone: WorkspaceInspectorMeterTone,
    val detail: String? = null,
    val tooltip: String? = null,
) {
    val clampedFraction: Float =
        if (fraction.isFinite()) min(1.0, max(0.0, fraction)).toFloat() else 0f

    val clampedPercent: Int = min(100, max(0, percent))
}

/**
 * One changed or touched file row inside the Inspector Info tab, clickable to open
 * in the Changes (Diff) tab or Files (Code Reader) tab.
 */
data class WorkspaceInspectorChangedFile(
    val relativePath: String,
    val displayName: String,
    val directoryHint: String? = null,
    val additions: Int = 0,
    val deletions: Int = 0,
    val hasGitDiff: Boolean = true,
    val status: String = "M",
) {
    val id: String get() = relativePath
    val safeAdditions: Int get() = max(0, additions)
    val safeDeletions: Int get() = max(0, deletions)
}

/** Complete, strictly in-memory presentation snapshot for the Inspector Info tab (`PA-453`). */
data class WorkspaceInspectorInfoSnapshot(
    val kind: WorkspaceInspectorInfoKind,
    val sessionRows: List<WorkspaceInspectorDetailRow> = emptyList(),
    val extraFolders: List<String> = emptyList(),
    val standingNotices: List<NativeDisclosureItem> = emptyList(),
    val contextMeter: WorkspaceInspectorMeterRow? = null,
    val providerLimitMeters: List<WorkspaceInspectorMeterRow> = emptyList(),
    val rateLimit: NativeRateLimitInfo? = null,
    val costRow: WorkspaceInspectorDetailRow? = null,
    val backgroundTasks: List<NativeChatBackgroundTaskItem> = emptyList(),
    val changedFiles: List<WorkspaceInspectorChangedFile> = emptyList(),
    // Pocket Agent chat-specific context
    val attachedDocWorkspace: NativeChatAttachedDocWorkspace? = null,
    val attachedDocWorkspaceFileCount: Int = 0,
    val docWorkspaces: List<NativeChatAttachedDocWorkspace> = emptyList(),
    val artifactsCount: Int = 0,
    val primaryArtifactsCount: Int = 0,
    val artifactsSupported: Boolean = false,
    val geminiLiveStatus: NativeChatGeminiLiveStatus = NativeChatGeminiLiveStatus.DEFAULT,
    val parentChatId: String? = null,
    val sharedBrowser: NativeChatSharedBrowserScope? = null,
) {
    val safeAttachedDocWorkspaceFileCount: Int get() = max(0, attachedDocWorkspaceFileCount)
    val safeArtifactsCount: Int get() = max(0, artifactsCount)
    val safePrimaryArtifactsCount: Int get() = max(0, primaryArtifactsCount)

    val hasUsageSection: Boolean
        get() = contextMeter != null ||
            providerLimitMeters.isNotEmpty() ||
            rateLimit != null ||
            costRow != null

    val hasActiveBackgroundTasks: Boolean
        get() = backgroundTasks.any { it.isRunning }

    companion object {
        val EMPTY = WorkspaceInspectorInfoSnapshot(kind = WorkspaceInspectorInfoKind.EMPTY)
    }
}

/** Pure-JVM formatting and snapshot builder for the Inspector Info tab (`PA-453`). */
object WorkspaceInspectorInfoBuilder {
    /** Threshold at which thin gray inspector meters switch to orange ("close to a limit"). */
    const val METER_WARNING_THRESHOLD_PERCENT: Double = 80.0

    /** Classifies a percentage for thin inspector meters: gray below 80%, orange from 80%. */
    fun meterTone(percent: Double): WorkspaceInspectorMeterTone {
        if (!percent.isFinite()) return WorkspaceInspectorMeterTone.NEUTRAL
        return if (percent >= METER_WARNING_THRESHOLD_PERCENT) {
            WorkspaceInspectorMeterTone.WARN
        } else {
            WorkspaceInspectorMeterTone.NEUTRAL
        }
    }

    /** Formats context-window occupancy into a thin meter row (`38%` / `<1%`, orange at >= 80%). */
    fun buildContextMeterRow(usage: NativeContextUsage): WorkspaceInspectorMeterRow {
        val presentation = NativeChatHeaderFormatter.formatContextUsage(usage)
        val ratio = if (usage.safeContextWindow > 0) {
            min(1.0, max(0.0, usage.safeUsedTokens.toDouble() / usage.safeContextWindow.toDouble()))
        } else {
            0.0
        }
        val valueText = if (usage.safeUsedTokens > 0 && presentation.percent == 0) {
            "<1%"
        } else {
            "${presentation.percent}%"
        }
        val tokenDetail = formatTokenPair(used = usage.safeUsedTokens, total = usage.safeContextWindow)
        return WorkspaceInspectorMeterRow(
            id = "context",
            label = "Context",
            valueText = valueText,
            fraction = ratio,
            percent = presentation.percent,
            tone = meterTone(presentation.percent.toDouble()),
            detail = tokenDetail,
            tooltip = presentation.detail,
        )
    }

    /**
     * Formats provider rate-limit quota windows for the current host (prioritizing the active
     * session's provider when known) into thin meter rows with reset times.
     */
    fun buildProviderLimitRows(
        providers: List<NativeUsageProviderSnapshot>,
        isHub: Boolean,
        selectedHostId: String?,
        activeAgentId: String?,
        nowMs: Long = System.currentTimeMillis(),
        defaultZone: ZoneId = ZoneId.systemDefault(),
    ): List<WorkspaceInspectorMeterRow> {
        val scoped = if (isHub && !selectedHostId.isNullOrBlank()) {
            providers.filter { it.isRenderable && it.hostId == selectedHostId }
        } else {
            providers.filter { it.isRenderable }
        }
        if (scoped.isEmpty()) return emptyList()

        val activeProviderKind = NativeUsageProviderKind.fromRawAgentId(activeAgentId)
        val ordered = scoped.sortedWith { lhs, rhs ->
            val lMatch = activeProviderKind != null && lhs.provider == activeProviderKind
            val rMatch = activeProviderKind != null && rhs.provider == activeProviderKind
            when {
                lMatch != rMatch -> if (lMatch) -1 else 1
                else -> lhs.resolvedDisplayName.compareTo(rhs.resolvedDisplayName, ignoreCase = true)
            }
        }

        val includeProviderPrefix = ordered.size > 1
        val rows = ArrayList<WorkspaceInspectorMeterRow>()

        for (provider in ordered) {
            for ((idx, window) in provider.effectiveWindows.withIndex()) {
                val rawLabel = window.label.trim()
                val baseLabel = if (rawLabel.isEmpty()) "Limit" else formatWindowLabel(rawLabel)
                val displayLabel = if (includeProviderPrefix &&
                    !baseLabel.contains(provider.resolvedDisplayName, ignoreCase = true)
                ) {
                    "${provider.resolvedDisplayName} · $baseLabel"
                } else {
                    baseLabel
                }

                val resetDetail = formatResetDetail(window, nowMs = nowMs, defaultZone = defaultZone)
                val percent = window.roundedPercentUsed
                val tooltipParts = listOfNotNull(
                    "${provider.resolvedDisplayName} $baseLabel: $percent% used (${window.percentRemaining.roundToInt()}% left)",
                    resetDetail,
                )

                rows.add(
                    WorkspaceInspectorMeterRow(
                        id = "limit:${provider.id}:$idx:${window.id}",
                        label = displayLabel,
                        valueText = "$percent%",
                        fraction = window.clampedPercentUsed / 100.0,
                        percent = percent,
                        tone = meterTone(window.clampedPercentUsed),
                        detail = resetDetail,
                        tooltip = tooltipParts.joinToString(" · "),
                    ),
                )
            }
        }
        return rows
    }

    /** Formats a clean reset time string combining live countdown and verbatim label when available. */
    fun formatResetDetail(
        window: NativeUsageWindow,
        nowMs: Long = System.currentTimeMillis(),
        defaultZone: ZoneId = ZoneId.systemDefault(),
    ): String? {
        val countdown = NativeUsageGaugeLayout.formatResetCountdown(window, nowMs = nowMs, defaultZone = defaultZone)
        val rawLabel = nonEmpty(window.resetsAtLabel)
        return when {
            countdown != null && rawLabel != null -> {
                if (rawLabel.contains(countdown, ignoreCase = true)) {
                    "Resets $rawLabel"
                } else {
                    "Resets $countdown ($rawLabel)"
                }
            }
            countdown != null -> "Resets $countdown"
            rawLabel != null -> "Resets $rawLabel"
            else -> null
        }
    }

    /** Formats observed session spend/tokens into a concise Cost row (e.g. `"$1.42"` or `"$0.0042"`). */
    fun buildCostRow(spend: NativeUsageSpendBreakdown?): WorkspaceInspectorDetailRow? {
        if (spend == null || !spend.hasAnyMetric) return null
        val usd = spend.spendUsd?.takeIf { it.isFinite() && it > 0.0 }
        val costText = when {
            usd == null -> null
            usd >= 0.01 -> String.format(Locale.US, "$%.2f", usd)
            else -> String.format(Locale.US, "$%.4f", usd)
        }
        val tokenSummary = formatTokenSummary(spend)

        if (costText != null) {
            return WorkspaceInspectorDetailRow(
                id = "cost",
                label = "Cost",
                value = costText,
                detail = tokenSummary,
                tooltip = if (tokenSummary != null) "$costText · $tokenSummary" else costText,
                tone = WorkspaceInspectorValueTone.PRIMARY,
                monospacedValue = true,
            )
        }
        if (tokenSummary != null) {
            return WorkspaceInspectorDetailRow(
                id = "cost",
                label = "Tokens",
                value = tokenSummary,
                detail = null,
                tooltip = tokenSummary,
                tone = WorkspaceInspectorValueTone.PRIMARY,
                monospacedValue = true,
            )
        }
        return null
    }

    /** Resolves the concise Approvals value row (`Ask first`, `Auto-approve`, `Edits auto-approved`). */
    fun buildCodingApprovalsRow(
        session: NativeChatSessionMetadata?,
        currentModeId: String?,
        currentModeLabel: String?,
        fallbackSkipPermissions: Boolean = false,
    ): WorkspaceInspectorDetailRow {
        val skipPermissions = session?.skipPermissionsEnabled ?: fallbackSkipPermissions
        val modeAutoApproves = NativeDisclosureBuilder.isAutoApprovingAgentMode(currentModeId)

        if (skipPermissions) {
            return WorkspaceInspectorDetailRow(
                id = "approvals",
                label = "Approvals",
                value = "Auto-approve",
                detail = "Bypassed for this session",
                tooltip = "Approvals are bypassed for this session — tool calls run unattended.",
                tone = WorkspaceInspectorValueTone.WARNING,
            )
        }
        if (modeAutoApproves) {
            val modeTitle = nonEmpty(currentModeLabel) ?: nonEmpty(currentModeId) ?: "Auto"
            return WorkspaceInspectorDetailRow(
                id = "approvals",
                label = "Approvals",
                value = "Auto-approve · $modeTitle",
                detail = null,
                tooltip = "Current agent mode ($modeTitle) auto-approves matching tool calls without asking.",
                tone = WorkspaceInspectorValueTone.WARNING,
            )
        }
        val approvalDisclosure = nonEmpty(session?.approvalDisclosure)
        if (approvalDisclosure != null) {
            return WorkspaceInspectorDetailRow(
                id = "approvals",
                label = "Approvals",
                value = "Edits auto-approved",
                detail = null,
                tooltip = approvalDisclosure,
                tone = WorkspaceInspectorValueTone.WARNING,
            )
        }
        return WorkspaceInspectorDetailRow(
            id = "approvals",
            label = "Approvals",
            value = "Ask first",
            detail = null,
            tooltip = "Tool calls wait for explicit human approval.",
            tone = WorkspaceInspectorValueTone.PRIMARY,
        )
    }

    /** Resolves the concise Approvals value row for a Pocket Agent chat. */
    fun buildPlannerApprovalsRow(
        chat: NativeChatPlannerMetadata?,
        attachedDocWorkspace: NativeChatAttachedDocWorkspace?,
        fallbackSkipToolApprovals: Boolean = false,
    ): WorkspaceInspectorDetailRow {
        val skipApprovals = chat?.skipToolApprovalsEnabled ?: fallbackSkipToolApprovals
        if (skipApprovals) {
            return WorkspaceInspectorDetailRow(
                id = "approvals",
                label = "Approvals",
                value = "Auto-approve",
                detail = "Bypassed for this chat",
                tooltip = "Tool approvals are bypassed in this chat.",
                tone = WorkspaceInspectorValueTone.WARNING,
            )
        }
        val workspaceAutoApprove = if (attachedDocWorkspace != null) {
            attachedDocWorkspace.autoApproveEdits && attachedDocWorkspace.versionStoreAvailable
        } else {
            chat?.docWorkspaceAutoApproveEdits == true
        }
        if (workspaceAutoApprove) {
            return WorkspaceInspectorDetailRow(
                id = "approvals",
                label = "Approvals",
                value = "Edits auto-approved",
                detail = null,
                tooltip = "Workspace file, notebook, and annotation edits are auto-approved with automatic version snapshots.",
                tone = WorkspaceInspectorValueTone.WARNING,
            )
        }
        return WorkspaceInspectorDetailRow(
            id = "approvals",
            label = "Approvals",
            value = "Ask first",
            detail = null,
            tooltip = "Tool calls wait for explicit human approval.",
            tone = WorkspaceInspectorValueTone.PRIMARY,
        )
    }

    /** Resolves the "Kept alive" row from session durability / holder metadata. */
    fun buildKeptAliveRow(session: NativeChatSessionMetadata): WorkspaceInspectorDetailRow? {
        val holder = NativeChatHeaderFormatter.describeHolderMode(session) ?: return null
        return when (holder.mode) {
            NativeSessionHolderMode.HELD -> WorkspaceInspectorDetailRow(
                id = "kept-alive",
                label = "Kept alive",
                value = "pa-holder",
                detail = "Survives restarts",
                tooltip = holder.tooltip,
                tone = WorkspaceInspectorValueTone.PRIMARY,
            )
            NativeSessionHolderMode.TMUX -> WorkspaceInspectorDetailRow(
                id = "kept-alive",
                label = "Kept alive",
                value = "tmux",
                detail = "Survives restarts",
                tooltip = holder.tooltip,
                tone = WorkspaceInspectorValueTone.PRIMARY,
            )
            NativeSessionHolderMode.DIRECT -> WorkspaceInspectorDetailRow(
                id = "kept-alive",
                label = "Kept alive",
                value = "Direct",
                detail = "Stops on restart",
                tooltip = holder.tooltip,
                tone = WorkspaceInspectorValueTone.SECONDARY,
            )
        }
    }

    /**
     * Merges live Git diff files and session touched files into deduplicated changed-file
     * rows with clean basenames (disambiguated with parent folder when two files share a name).
     */
    fun buildChangedFiles(
        diffFiles: List<GitDiffFile>,
        touchedFiles: List<String>,
        sessionCwd: String?,
    ): List<WorkspaceInspectorChangedFile> {
        data class RawEntry(
            val relativePath: String,
            val additions: Int,
            val deletions: Int,
            val hasGitDiff: Boolean,
            val status: String,
        )

        val entries = ArrayList<RawEntry>()
        val seen = HashSet<String>()

        for (file in diffFiles) {
            val path = normalizeRelativeDisplayPath(file.newPath)
            if (path.isEmpty() || !seen.add(path)) continue
            entries.add(
                RawEntry(
                    relativePath = path,
                    additions = file.additions,
                    deletions = file.deletions,
                    hasGitDiff = true,
                    status = file.kind.badgeText,
                ),
            )
        }

        for (raw in touchedFiles) {
            val rel = NativeChatHeaderFormatter.relativeFilePath(raw, sessionCwd)
                ?: normalizeRelativeDisplayPath(raw)
            if (rel.isEmpty() || !seen.add(rel)) continue
            entries.add(
                RawEntry(
                    relativePath = rel,
                    additions = 0,
                    deletions = 0,
                    hasGitDiff = false,
                    status = "T",
                ),
            )
        }

        val basenameCounts = HashMap<String, Int>()
        for (entry in entries) {
            val base = basename(entry.relativePath)
            basenameCounts[base] = (basenameCounts[base] ?: 0) + 1
        }

        return entries.map { entry ->
            val base = basename(entry.relativePath)
            val parent = parentDirectory(entry.relativePath)
            val displayName = if ((basenameCounts[base] ?: 0) > 1 && !parent.isNullOrEmpty()) {
                val immediateParent = basename(parent)
                if (immediateParent.isEmpty()) entry.relativePath else "$immediateParent/$base"
            } else {
                base.ifEmpty { entry.relativePath }
            }
            WorkspaceInspectorChangedFile(
                relativePath = entry.relativePath,
                displayName = displayName,
                directoryHint = parent,
                additions = entry.additions,
                deletions = entry.deletions,
                hasGitDiff = entry.hasGitDiff,
                status = entry.status,
            )
        }
    }

    /** Normalizes and deduplicates extra workspace directories while preserving order. */
    fun sanitizeExtraFolders(directories: List<String>): List<String> {
        val result = ArrayList<String>()
        val seen = HashSet<String>()
        for (raw in directories) {
            val trimmed = raw.trim()
            if (trimmed.isEmpty() || !seen.add(trimmed)) continue
            result.add(trimmed)
        }
        return result
    }

    /** Builds a complete Info tab snapshot for a coding session, terminal, or conversation. */
    fun buildCodingSessionSnapshot(
        profile: ServerProfile,
        hostLabel: String?,
        selectedHostId: String?,
        session: NativeChatSessionMetadata?,
        fallbackSessionItem: FleetSessionItem?,
        projects: List<FleetProjectItem>,
        availableModels: List<NativeChatModelInfo>,
        activeModelId: String?,
        currentModeId: String?,
        currentModeLabel: String?,
        contextUsage: NativeContextUsage?,
        usageProviders: List<NativeUsageProviderSnapshot>,
        rateLimit: NativeRateLimitInfo?,
        observedSpend: NativeUsageSpendBreakdown?,
        backgroundTasks: List<NativeChatBackgroundTaskItem>,
        diffFiles: List<GitDiffFile>,
        touchedFiles: List<String>,
        artifactsCount: Int,
        primaryArtifactsCount: Int,
        artifactsSupported: Boolean,
        sharedBrowser: NativeChatSharedBrowserScope?,
        sessionStatusLabel: String?,
        nowMs: Long = System.currentTimeMillis(),
        defaultZone: ZoneId = ZoneId.systemDefault(),
    ): WorkspaceInspectorInfoSnapshot {
        val rows = ArrayList<WorkspaceInspectorDetailRow>()

        val agentName = nonEmpty(session?.agentDisplayName)
            ?: nonEmpty(fallbackSessionItem?.agentDisplayName)
            ?: nonEmpty(session?.agent)
            ?: nonEmpty(fallbackSessionItem?.agent)
        if (agentName != null) {
            rows.add(
                WorkspaceInspectorDetailRow(
                    id = "agent",
                    label = "Agent",
                    value = agentName,
                ),
            )
        }

        val resolvedModel = nonEmpty(
            NativeChatHeaderFormatter.modelDisplayName(
                models = availableModels,
                modelId = activeModelId ?: session?.model,
            ),
        )
        if (resolvedModel != null) {
            rows.add(
                WorkspaceInspectorDetailRow(
                    id = "model",
                    label = "Model",
                    value = resolvedModel,
                ),
            )
        }

        val resolvedHost = nonEmpty(hostLabel) ?: nonEmpty(profile.name)
        if (resolvedHost != null) {
            rows.add(
                WorkspaceInspectorDetailRow(
                    id = "host",
                    label = "Host",
                    value = resolvedHost,
                ),
            )
        }

        val git = NativeChatHeaderFormatter.resolveGitContext(session = session, projects = projects)
        if (git != null) {
            val branchValue = if (git.showWorktree) {
                "${git.branchDisplayLabel} · ${git.worktreeName.orEmpty()}"
            } else {
                git.branchDisplayLabel
            }
            val shortCommit = git.gitCommit?.take(7)
            val detailParts = listOfNotNull(nonEmpty(shortCommit), nonEmpty(git.gitStatusLabel))
            val tooltip = session?.let { NativeChatHeaderFormatter.formatGitTooltip(session = it, git = git) }
                ?: branchValue
            rows.add(
                WorkspaceInspectorDetailRow(
                    id = "branch",
                    label = "Branch",
                    value = branchValue,
                    detail = detailParts.takeIf { it.isNotEmpty() }?.joinToString(" · "),
                    tooltip = tooltip,
                ),
            )
        } else {
            val workspaceText = nonEmpty(session?.workspaceLabel)
                ?: nonEmpty(fallbackSessionItem?.cwd)?.let(::basename)
            if (workspaceText != null) {
                rows.add(
                    WorkspaceInspectorDetailRow(
                        id = "workspace",
                        label = "Folder",
                        value = workspaceText,
                        tooltip = nonEmpty(session?.cwd) ?: nonEmpty(fallbackSessionItem?.cwd),
                    ),
                )
            }
        }

        val fallbackSkip = fallbackSessionItem?.skipPermissionsEnabled ?: false
        rows.add(
            buildCodingApprovalsRow(
                session = session,
                currentModeId = currentModeId,
                currentModeLabel = currentModeLabel,
                fallbackSkipPermissions = fallbackSkip,
            ),
        )

        if (session != null) {
            buildKeptAliveRow(session)?.let(rows::add)
        }

        val statusLabel = nonEmpty(sessionStatusLabel)
        if (statusLabel != null) {
            val tone = when (statusLabel) {
                "Error" -> WorkspaceInspectorValueTone.DANGER
                "Running" -> WorkspaceInspectorValueTone.ACCENT
                else -> WorkspaceInspectorValueTone.SECONDARY
            }
            rows.add(
                WorkspaceInspectorDetailRow(
                    id = "status",
                    label = "Status",
                    value = statusLabel,
                    tone = tone,
                ),
            )
        }

        val extraFolders = sanitizeExtraFolders(session?.additionalDirectories.orEmpty())
        val disclosures = NativeDisclosureBuilder.buildCodingSessionDisclosures(
            session = session,
            currentModeId = currentModeId,
            currentModeLabel = currentModeLabel,
            fallbackSkipPermissions = fallbackSkip,
            fallbackAgentDisplayName = agentName,
        )

        val contextMeter = contextUsage?.let(::buildContextMeterRow)
        val limitMeters = buildProviderLimitRows(
            providers = usageProviders,
            isHub = profile.kind == ServerKind.HUB,
            selectedHostId = selectedHostId,
            activeAgentId = session?.agent ?: fallbackSessionItem?.agent,
            nowMs = nowMs,
            defaultZone = defaultZone,
        )
        val costRow = buildCostRow(observedSpend)
        val changedFiles = buildChangedFiles(
            diffFiles = diffFiles,
            touchedFiles = touchedFiles,
            sessionCwd = nonEmpty(session?.cwd) ?: nonEmpty(fallbackSessionItem?.cwd),
        )

        return WorkspaceInspectorInfoSnapshot(
            kind = WorkspaceInspectorInfoKind.CODING_SESSION,
            sessionRows = rows,
            extraFolders = extraFolders,
            standingNotices = disclosures,
            contextMeter = contextMeter,
            providerLimitMeters = limitMeters,
            rateLimit = rateLimit,
            costRow = costRow,
            backgroundTasks = backgroundTasks,
            changedFiles = changedFiles,
            artifactsCount = artifactsCount,
            primaryArtifactsCount = primaryArtifactsCount,
            artifactsSupported = artifactsSupported,
            sharedBrowser = sharedBrowser,
        )
    }

    /** Builds a complete Info tab snapshot for a Pocket Agent chat. */
    fun buildPlannerChatSnapshot(
        profile: ServerProfile,
        hostLabel: String?,
        selectedHostId: String?,
        planner: NativeChatPlannerMetadata?,
        fallbackPlannerItem: FleetPlannerChatItem?,
        availableModels: List<NativeChatModelInfo>,
        activeModelId: String?,
        attachedDocWorkspace: NativeChatAttachedDocWorkspace?,
        attachedDocWorkspaceFileCount: Int,
        docWorkspaces: List<NativeChatAttachedDocWorkspace>,
        artifactsCount: Int,
        geminiLiveStatus: NativeChatGeminiLiveStatus,
        contextUsage: NativeContextUsage?,
        usageProviders: List<NativeUsageProviderSnapshot>,
        observedSpend: NativeUsageSpendBreakdown?,
        backgroundTasks: List<NativeChatBackgroundTaskItem>,
        sharedBrowser: NativeChatSharedBrowserScope?,
        sessionStatusLabel: String?,
        nowMs: Long = System.currentTimeMillis(),
        defaultZone: ZoneId = ZoneId.systemDefault(),
    ): WorkspaceInspectorInfoSnapshot {
        val rows = ArrayList<WorkspaceInspectorDetailRow>()

        val agentName = nonEmpty(planner?.workspaceName)
            ?: nonEmpty(fallbackPlannerItem?.workspaceName)
            ?: "Pocket Agent"
        rows.add(
            WorkspaceInspectorDetailRow(
                id = "agent",
                label = "Agent",
                value = agentName,
            ),
        )

        val resolvedModel = nonEmpty(
            NativeChatHeaderFormatter.modelDisplayName(
                models = availableModels,
                modelId = activeModelId ?: planner?.lastModelId ?: fallbackPlannerItem?.lastModelId,
            ),
        )
        if (resolvedModel != null) {
            rows.add(
                WorkspaceInspectorDetailRow(
                    id = "model",
                    label = "Model",
                    value = resolvedModel,
                ),
            )
        }

        val resolvedHost = nonEmpty(hostLabel) ?: nonEmpty(profile.name)
        if (resolvedHost != null) {
            rows.add(
                WorkspaceInspectorDetailRow(
                    id = "host",
                    label = "Host",
                    value = resolvedHost,
                ),
            )
        }

        val fallbackSkip = fallbackPlannerItem?.skipToolApprovalsEnabled ?: false
        rows.add(
            buildPlannerApprovalsRow(
                chat = planner,
                attachedDocWorkspace = attachedDocWorkspace,
                fallbackSkipToolApprovals = fallbackSkip,
            ),
        )

        val statusLabel = nonEmpty(sessionStatusLabel)
        if (statusLabel != null) {
            val tone = when (statusLabel) {
                "Error" -> WorkspaceInspectorValueTone.DANGER
                "Running" -> WorkspaceInspectorValueTone.ACCENT
                else -> WorkspaceInspectorValueTone.SECONDARY
            }
            rows.add(
                WorkspaceInspectorDetailRow(
                    id = "status",
                    label = "Status",
                    value = statusLabel,
                    tone = tone,
                ),
            )
        }

        // Gemini Live notice renders inside its dedicated Gemini Live section below.
        val disclosures = NativeDisclosureBuilder.buildPlannerChatDisclosures(
            chat = planner,
            attachedDocWorkspace = attachedDocWorkspace,
            fallbackSkipToolApprovals = fallbackSkip,
            geminiLiveStatus = geminiLiveStatus,
            includeGeminiLiveInPill = false,
        )

        val contextMeter = contextUsage?.let(::buildContextMeterRow)
        val limitMeters = buildProviderLimitRows(
            providers = usageProviders,
            isHub = profile.kind == ServerKind.HUB,
            selectedHostId = selectedHostId,
            activeAgentId = null,
            nowMs = nowMs,
            defaultZone = defaultZone,
        )
        val costRow = buildCostRow(observedSpend)
        val parentChatId = nonEmpty(planner?.parentChatId) ?: nonEmpty(fallbackPlannerItem?.parentChatId)

        return WorkspaceInspectorInfoSnapshot(
            kind = WorkspaceInspectorInfoKind.PLANNER_CHAT,
            sessionRows = rows,
            standingNotices = disclosures,
            contextMeter = contextMeter,
            providerLimitMeters = limitMeters,
            costRow = costRow,
            backgroundTasks = backgroundTasks,
            attachedDocWorkspace = attachedDocWorkspace,
            attachedDocWorkspaceFileCount = max(0, attachedDocWorkspaceFileCount),
            docWorkspaces = docWorkspaces,
            artifactsCount = max(0, artifactsCount),
            primaryArtifactsCount = max(0, artifactsCount),
            artifactsSupported = true,
            geminiLiveStatus = geminiLiveStatus,
            parentChatId = parentChatId,
            sharedBrowser = sharedBrowser,
        )
    }

    fun formatCompactTokenCount(count: Long): String {
        val safe = max(0L, count)
        return when {
            safe >= 1_000_000L -> String.format(Locale.US, "%.1fM", safe / 1_000_000.0)
            safe >= 1_000L -> String.format(Locale.US, "%.1fk", safe / 1_000.0)
            else -> safe.toString()
        }
    }

    private fun formatWindowLabel(raw: String): String = when (raw.lowercase(Locale.US)) {
        "5h", "5-hour", "5 hour", "5 hours" -> "5-hour limit"
        "weekly", "7d", "7-day", "7 days" -> "Weekly limit"
        else -> raw
    }

    private fun formatTokenPair(used: Int, total: Int): String {
        val nf = NumberFormat.getIntegerInstance(Locale.US)
        return "${nf.format(max(0, used))} / ${nf.format(max(0, total))} tokens"
    }

    private fun formatTokenSummary(spend: NativeUsageSpendBreakdown): String? {
        val total = spend.totalTokens?.takeIf { it > 0L }
        if (total != null) return "${formatCompactTokenCount(total)} tokens"
        val inp = spend.inputTokens?.takeIf { it > 0L } ?: 0L
        val out = spend.outputTokens?.takeIf { it > 0L } ?: 0L
        if (inp > 0L || out > 0L) return "${formatCompactTokenCount(inp + out)} tokens"
        return null
    }

    private fun normalizeRelativeDisplayPath(raw: String): String {
        val unified = raw.trim().replace('\\', '/')
        return if (unified.startsWith("./")) unified.substring(2) else unified
    }

    private fun basename(path: String): String {
        val trimmed = if (path.endsWith("/")) path.dropLast(1) else path
        return trimmed.substringAfterLast('/')
    }

    private fun parentDirectory(path: String): String? {
        val trimmed = if (path.endsWith("/")) path.dropLast(1) else path
        val slashIdx = trimmed.lastIndexOf('/')
        if (slashIdx <= 0) return null
        return trimmed.substring(0, slashIdx).takeIf { it.isNotEmpty() }
    }

    private fun nonEmpty(raw: String?): String? = raw?.trim()?.takeIf { it.isNotEmpty() }
}
