package com.shifamily.pocketagent.core

// ---- Unified One-Row Tablet Toolbar & Always-Visible Status Models (PA-452, mirrors MacToolbarModel.swift) ----

/** Active content surface hosted inside `TabletWideShellScreen`. */
enum class TabletToolbarSurfaceKind(val wireValue: String) {
    CODING_SESSION("codingSession"),
    PLANNER_CHAT("plannerChat"),
    CONVERSATION("conversation"),
    TERMINAL("terminal"),
    NOTES("notes"),
    DOC_WORKSPACE("docWorkspace"),
    MISSION_CONTROL("missionControl"),
    HOME("home"),
    FULL_WEB("fullWeb"),
    ONBOARDING("onboarding"),
}

/**
 * Resolved title & subtitle for the unified one-row tablet toolbar.
 *
 * Invariants:
 * - While unlocked, `title` is the active chat/terminal/note/view title and `subtitle` is
 *   project and branch (or workspace/vault context) — never `"PocketAgent"`.
 * - While App Lock is active (`isLocked == true`), strictly redacts to `"PocketAgent"` with
 *   a `null` subtitle.
 */
data class TabletToolbarTitlePresentation(
    val title: String,
    val subtitle: String? = null,
    val tooltip: String? = null,
) {
    val windowTitlePayload: WindowTitlePayload
        get() = WindowTitlePayload(title = title, subtitle = subtitle)

    companion object {
        val LOCKED_REDACTED = TabletToolbarTitlePresentation(
            title = WindowTitlePayload.DEFAULT.title,
            subtitle = null,
            tooltip = null,
        )
    }
}

/** Semantic accent tone for always-visible labelled toolbar notices. */
enum class TabletToolbarAttentionTone(val wireValue: String) {
    ORANGE("orange"),
    RED("red"),
}

/** Category of an always-visible labelled toolbar notice (shown strictly while active). */
enum class TabletToolbarAttentionKind(val wireValue: String) {
    AUTO_APPROVE("autoApprove"),
    EDITS_AUTO_APPROVED("editsAutoApproved"),
    DESKTOP_CONTROL("desktopControl"),
    PROVIDER_NOTICE("providerNotice"),
    LIVE_VOICE_MIC("liveVoiceMic"),
    MEETING_RECORDING("meetingRecording"),
    MEETING_RECORDING_PAUSED("meetingRecordingPaused");

    val isStandingNotice: Boolean
        get() = when (this) {
            AUTO_APPROVE, EDITS_AUTO_APPROVED, DESKTOP_CONTROL, PROVIDER_NOTICE -> true
            LIVE_VOICE_MIC, MEETING_RECORDING, MEETING_RECORDING_PAUSED -> false
        }

    val isLiveAudio: Boolean
        get() = !isStandingNotice
}

/** One always-visible labelled toolbar item rendered strictly while active. */
data class TabletToolbarAttentionItem(
    val id: String,
    val kind: TabletToolbarAttentionKind,
    val label: String,
    val tone: TabletToolbarAttentionTone,
    val detail: String,
    val tooltip: String = detail,
)

/** Action availability snapshot powering the unified toolbar and its More menu. */
data class TabletToolbarCapabilities(
    val surface: TabletToolbarSurfaceKind,
    val diffRequest: DiffViewerOpenRequest? = null,
    val fileBrowserRequest: FileBrowserOpenRequest? = null,
    val artifactsRequest: DiffViewerOpenRequest? = null,
    val artifactsCount: Int = 0,
    val canStopSession: Boolean = false,
    val stopSessionLabel: String = "Stop Session…",
    val canOpenFullWeb: Boolean = false,
    val canReturnToNativeHome: Boolean = false,
    val sharedBrowser: NativeChatSharedBrowserScope? = null,
    val parentChatId: String? = null,
) {
    val safeArtifactsCount: Int = maxOf(0, artifactsCount)
    val canShowDiff: Boolean get() = diffRequest != null
    val canBrowseFiles: Boolean get() = fileBrowserRequest != null
    val canShowArtifacts: Boolean get() = artifactsRequest != null

    companion object {
        val LOCKED = TabletToolbarCapabilities(surface = TabletToolbarSurfaceKind.ONBOARDING)
    }
}

/**
 * Pure-JVM title, standing-notice, and capability resolver for `TabletWideToolbar` (`PA-452`).
 */
object TabletToolbarModel {
    private const val DEFAULT_APP_TITLE: String = "PocketAgent"

    fun resolveSurface(
        hasActiveProfile: Boolean,
        isShowingNativeFastPath: Boolean,
        isShowingMissionControl: Boolean,
        selectedTarget: FastPathTargetSelection?,
    ): TabletToolbarSurfaceKind {
        if (!hasActiveProfile) return TabletToolbarSurfaceKind.ONBOARDING
        if (!isShowingNativeFastPath) return TabletToolbarSurfaceKind.FULL_WEB
        if (isShowingMissionControl) return TabletToolbarSurfaceKind.MISSION_CONTROL
        return when (selectedTarget) {
            null -> TabletToolbarSurfaceKind.HOME
            is FastPathTargetSelection.CodingSession -> TabletToolbarSurfaceKind.CODING_SESSION
            is FastPathTargetSelection.PlannerChat -> TabletToolbarSurfaceKind.PLANNER_CHAT
            is FastPathTargetSelection.Conversation -> TabletToolbarSurfaceKind.CONVERSATION
            is FastPathTargetSelection.TerminalSession -> TabletToolbarSurfaceKind.TERMINAL
            is FastPathTargetSelection.NotesVault -> TabletToolbarSurfaceKind.NOTES
            is FastPathTargetSelection.DocWorkspace -> TabletToolbarSurfaceKind.DOC_WORKSPACE
        }
    }

    fun resolveTitle(
        isLocked: Boolean,
        hasActiveProfile: Boolean,
        profileName: String?,
        profileHost: String?,
        selectedHostLabel: String?,
        isHub: Boolean,
        isShowingNativeFastPath: Boolean,
        isShowingMissionControl: Boolean,
        selectedTarget: FastPathTargetSelection?,
        sessionMetadata: NativeChatSessionMetadata? = null,
        plannerMetadata: NativeChatPlannerMetadata? = null,
        attachedDocWorkspace: NativeChatAttachedDocWorkspace? = null,
        terminalSessionId: String? = null,
        terminalTitle: String? = null,
        activeNoteVaultId: String? = null,
        activeNoteHostId: String? = null,
        activeNoteTitle: String? = null,
        activeVaultName: String? = null,
        activeVaultGitBranch: String? = null,
        activeDocWorkspaceId: String? = null,
        activeDocWorkspaceName: String? = null,
        activeDocWorkspaceFolder: String? = null,
        projects: List<FleetProjectItem> = emptyList(),
        webWindowTitle: WindowTitlePayload? = null,
        webHandoffReason: WebViewHandoffReason? = null,
    ): TabletToolbarTitlePresentation {
        if (isLocked) return TabletToolbarTitlePresentation.LOCKED_REDACTED

        val surface = resolveSurface(
            hasActiveProfile = hasActiveProfile,
            isShowingNativeFastPath = isShowingNativeFastPath,
            isShowingMissionControl = isShowingMissionControl,
            selectedTarget = selectedTarget,
        )

        return when (surface) {
            TabletToolbarSurfaceKind.ONBOARDING ->
                TabletToolbarTitlePresentation(title = "Connect Server", subtitle = null)

            TabletToolbarSurfaceKind.FULL_WEB -> normalizeWebWindowTitle(
                payload = webWindowTitle,
                profileName = profileName,
                profileHost = profileHost,
                handoffReason = webHandoffReason,
                isLocked = false,
            )

            TabletToolbarSurfaceKind.MISSION_CONTROL -> {
                val subtitle = (if (isHub) nonEmpty(selectedHostLabel) else null)
                    ?: scrubAppName(profileName)
                    ?: nonEmpty(profileHost)
                TabletToolbarTitlePresentation(title = "Mission Control", subtitle = subtitle)
            }

            TabletToolbarSurfaceKind.HOME -> {
                val title = scrubAppName(profileName) ?: nonEmpty(profileHost) ?: "Home"
                val candidateSub = if (isHub) nonEmpty(selectedHostLabel) else nonEmpty(profileHost)
                val subtitle = candidateSub?.takeUnless { it.equals(title, ignoreCase = true) }
                TabletToolbarTitlePresentation(title = title, subtitle = subtitle)
            }

            TabletToolbarSurfaceKind.CODING_SESSION -> {
                val target = selectedTarget as? FastPathTargetSelection.CodingSession
                    ?: return TabletToolbarTitlePresentation(title = "Session", subtitle = null)
                val matchingMeta = sessionMetadata?.takeIf { it.id == target.sessionId }
                val title = scrubAppName(matchingMeta?.title)
                    ?: scrubAppName(target.displayTitle)
                    ?: scrubAppName(target.agentDisplayName)
                    ?: "Session"
                val (projectName, branchName) = resolveProjectAndBranch(
                    cwd = nonEmpty(matchingMeta?.cwd) ?: nonEmpty(target.cwd),
                    workspaceLabel = matchingMeta?.workspaceLabel,
                    sessionMetadata = matchingMeta,
                    projects = projects,
                )
                val subtitle = formatProjectBranchSubtitle(
                    projectName = projectName,
                    branchName = branchName,
                    fallback = nonEmpty(matchingMeta?.agentDisplayName) ?: nonEmpty(target.agentDisplayName),
                )
                val tooltip = NativeChatHeaderFormatter.formatTitleTooltip(
                    title = title,
                    workspaceLabel = matchingMeta?.workspaceLabel ?: projectName,
                    cwd = matchingMeta?.cwd ?: target.cwd,
                )
                TabletToolbarTitlePresentation(
                    title = title,
                    subtitle = subtitle,
                    tooltip = nonEmpty(tooltip),
                )
            }

            TabletToolbarSurfaceKind.CONVERSATION -> {
                val target = selectedTarget as? FastPathTargetSelection.Conversation
                    ?: return TabletToolbarTitlePresentation(title = "Transcript", subtitle = null)
                val title = scrubAppName(target.displayTitle)
                    ?: scrubAppName(target.agentDisplayName)
                    ?: "Transcript"
                val (projectName, branchName) = resolveProjectAndBranch(
                    cwd = nonEmpty(target.cwd),
                    workspaceLabel = null,
                    sessionMetadata = null,
                    projects = projects,
                )
                val subtitle = formatProjectBranchSubtitle(
                    projectName = projectName,
                    branchName = branchName,
                    fallback = nonEmpty(target.agentDisplayName),
                )
                TabletToolbarTitlePresentation(
                    title = title,
                    subtitle = subtitle,
                    tooltip = nonEmpty(target.cwd),
                )
            }

            TabletToolbarSurfaceKind.PLANNER_CHAT -> {
                val target = selectedTarget as? FastPathTargetSelection.PlannerChat
                    ?: return TabletToolbarTitlePresentation(title = "Pocket Agent", subtitle = null)
                val matchingMeta = plannerMetadata?.takeIf { it.id == target.chatId }
                val title = scrubAppName(matchingMeta?.title)
                    ?: scrubAppName(target.displayTitle)
                    ?: "Pocket Agent"
                val wsName = nonEmpty(matchingMeta?.workspaceName)
                    ?: nonEmpty(target.workspaceName)
                    ?: "Pocket Agent"
                val docName = nonEmpty(attachedDocWorkspace?.name) ?: nonEmpty(matchingMeta?.docWorkspaceName)
                val subtitle = if (docName != null && !docName.equals(wsName, ignoreCase = true)) {
                    "$wsName · $docName"
                } else {
                    wsName
                }
                val tooltip = NativeChatHeaderFormatter.formatTitleTooltip(
                    title = title,
                    workspaceLabel = wsName,
                    cwd = attachedDocWorkspace?.path,
                )
                TabletToolbarTitlePresentation(
                    title = title,
                    subtitle = subtitle,
                    tooltip = nonEmpty(tooltip),
                )
            }

            TabletToolbarSurfaceKind.TERMINAL -> {
                val target = selectedTarget as? FastPathTargetSelection.TerminalSession
                    ?: return TabletToolbarTitlePresentation(title = "Terminal", subtitle = null)
                val liveTitle = if (terminalSessionId == target.sessionId) scrubAppName(terminalTitle) else null
                val title = liveTitle
                    ?: scrubAppName(target.displayTitle)
                    ?: scrubAppName(target.agentDisplayName)
                    ?: "Terminal"
                val (projectName, branchName) = resolveProjectAndBranch(
                    cwd = nonEmpty(target.cwd),
                    workspaceLabel = null,
                    sessionMetadata = null,
                    projects = projects,
                )
                val subtitle = formatProjectBranchSubtitle(
                    projectName = projectName,
                    branchName = branchName,
                    fallback = "Terminal",
                )
                TabletToolbarTitlePresentation(
                    title = title,
                    subtitle = subtitle,
                    tooltip = nonEmpty(target.cwd),
                )
            }

            TabletToolbarSurfaceKind.NOTES -> {
                val target = selectedTarget as? FastPathTargetSelection.NotesVault
                    ?: return TabletToolbarTitlePresentation(title = "Notes", subtitle = null)
                val vaultLabel = scrubAppName(activeVaultName) ?: scrubAppName(target.name) ?: "Notes"
                val noteMatchesVault = (activeNoteVaultId == null || activeNoteVaultId == target.vaultId) &&
                    (activeNoteHostId == target.hostId || activeNoteVaultId == null)
                val cleanNoteTitle = if (noteMatchesVault) scrubAppName(activeNoteTitle) else null
                if (cleanNoteTitle != null) {
                    val subtitle = joinNonEmpty(listOf(vaultLabel, nonEmpty(activeVaultGitBranch)))
                    TabletToolbarTitlePresentation(title = cleanNoteTitle, subtitle = subtitle)
                } else {
                    val branch = nonEmpty(activeVaultGitBranch)
                    val subtitle = branch ?: if (vaultLabel.equals("Notes", ignoreCase = true)) null else "Notes"
                    TabletToolbarTitlePresentation(title = vaultLabel, subtitle = subtitle)
                }
            }

            TabletToolbarSurfaceKind.DOC_WORKSPACE -> {
                val target = selectedTarget as? FastPathTargetSelection.DocWorkspace
                    ?: return TabletToolbarTitlePresentation(title = "Documents", subtitle = null)
                val matchesActive = activeDocWorkspaceId == null || activeDocWorkspaceId == target.workspaceId
                val name = if (matchesActive) {
                    scrubAppName(activeDocWorkspaceName) ?: scrubAppName(target.name) ?: "Documents"
                } else {
                    scrubAppName(target.name) ?: "Documents"
                }
                val folder = if (matchesActive) nonEmpty(activeDocWorkspaceFolder) else null
                TabletToolbarTitlePresentation(
                    title = name,
                    subtitle = folder ?: "Document Workspace",
                )
            }
        }
    }

    fun normalizeWebWindowTitle(
        payload: WindowTitlePayload?,
        profileName: String?,
        profileHost: String?,
        handoffReason: WebViewHandoffReason?,
        isLocked: Boolean,
    ): TabletToolbarTitlePresentation {
        if (isLocked) return TabletToolbarTitlePresentation.LOCKED_REDACTED
        val safeProfile = scrubAppName(profileName)
        val safeHost = nonEmpty(profileHost)

        if (payload != null) {
            val cleanTitle = scrubAppName(payload.title)
            val cleanSub = scrubAppName(payload.subtitle)
            if (cleanTitle != null) {
                val subtitle = cleanSub?.takeUnless { it.equals(cleanTitle, ignoreCase = true) }
                return TabletToolbarTitlePresentation(title = cleanTitle, subtitle = subtitle)
            }
            if (cleanSub != null) {
                val fallbackSub = safeProfile?.takeUnless { it.equals(cleanSub, ignoreCase = true) }
                return TabletToolbarTitlePresentation(title = cleanSub, subtitle = fallbackSub)
            }
        }

        val title = safeProfile ?: safeHost ?: "Home"
        val reasonLabel = when (handoffReason) {
            null, WebViewHandoffReason.FAST_PATH_DISABLED, WebViewHandoffReason.ROUTE -> safeHost
            WebViewHandoffReason.AUTH_REQUIRED -> "Sign In"
            WebViewHandoffReason.TERMINAL -> "Web Terminal"
            WebViewHandoffReason.NOTES -> "Notes"
            WebViewHandoffReason.FULL_WEB_VIEW -> "Full Web"
            WebViewHandoffReason.COMPOSE -> "New Session"
        }
        val subtitle = when {
            reasonLabel != null && !reasonLabel.equals(title, ignoreCase = true) -> reasonLabel
            safeHost != null && !safeHost.equals(title, ignoreCase = true) -> safeHost
            else -> null
        }
        return TabletToolbarTitlePresentation(title = title, subtitle = subtitle)
    }

    fun resolveProjectAndBranch(
        cwd: String?,
        workspaceLabel: String?,
        sessionMetadata: NativeChatSessionMetadata?,
        projects: List<FleetProjectItem>,
    ): Pair<String?, String?> {
        if (sessionMetadata != null) {
            val git = NativeChatHeaderFormatter.resolveGitContext(session = sessionMetadata, projects = projects)
            if (git != null) {
                val project = nonEmpty(git.projectName)
                    ?: nonEmpty(workspaceLabel)
                    ?: lastPathComponent(nonEmpty(sessionMetadata.cwd) ?: cwd)
                val branch = nonEmpty(git.gitBranch) ?: nonEmpty(git.branchDisplayLabel)
                return project to branch
            }
        }

        val cleanCwd = nonEmpty(cwd)
        if (cleanCwd != null && projects.isNotEmpty()) {
            val normCwd = normalizePath(cleanCwd)
            val matched = matchProject(normCwd, projects)
            if (matched != null) {
                val project = nonEmpty(matched.first.name) ?: lastPathComponent(cleanCwd)
                val branch = nonEmpty(matched.second.gitBranch)
                return project to branch
            }
        }

        val project = nonEmpty(workspaceLabel) ?: lastPathComponent(cwd)
        val branch = nonEmpty(sessionMetadata?.gitBranch)
        return project to branch
    }

    /**
     * Builds the ordered list of always-visible labelled toolbar notices:
     * - Coding sessions: `Desktop control`, `Provider notice` (chat `Auto-approve` &
     *   `Edits auto-approved` live visibly inside `ChatComposerBar`'s `ComposerApprovalMode`).
     * - Terminal sessions: `Auto-approve` (terminals have no chat composer).
     * - All surfaces: live mic / dictation / voice memo and meeting recording / paused.
     *
     * Returns empty when locked or when nothing needs attention.
     */
    fun buildAttentionItems(
        isLocked: Boolean,
        surface: TabletToolbarSurfaceKind,
        selectedTarget: FastPathTargetSelection?,
        sessionMetadata: NativeChatSessionMetadata? = null,
        effectiveModeId: String? = null,
        currentModeLabel: String? = null,
        terminalSessionId: String? = null,
        terminalSkipPermissionsEnabled: Boolean = false,
        hasActiveWebVoiceLease: Boolean = false,
        activeMicOwner: AudioMicOwnerKind? = null,
        isMeetingRecording: Boolean = false,
        isMeetingRecordingPaused: Boolean = false,
        meetingElapsedText: String? = null,
    ): List<TabletToolbarAttentionItem> {
        if (isLocked) return emptyList()

        val items = mutableListOf<TabletToolbarAttentionItem>()

        when (surface) {
            TabletToolbarSurfaceKind.CODING_SESSION -> {
                val target = selectedTarget as? FastPathTargetSelection.CodingSession
                if (target != null) {
                    val matchingMeta = sessionMetadata?.takeIf { it.id == target.sessionId }
                    val modeId = if (matchingMeta != null) effectiveModeId else null
                    val modeLabel = if (matchingMeta != null) currentModeLabel else null
                    val disclosures = NativeDisclosureBuilder.buildCodingSessionDisclosures(
                        session = matchingMeta,
                        currentModeId = modeId,
                        currentModeLabel = modeLabel,
                        fallbackSkipPermissions = target.skipPermissionsEnabled,
                        fallbackAgentDisplayName = target.agentDisplayName,
                    )
                    for (notice in disclosures) {
                        when (notice.id) {
                            "desktop-mcp" -> items.add(
                                TabletToolbarAttentionItem(
                                    id = "toolbar.desktopControl",
                                    kind = TabletToolbarAttentionKind.DESKTOP_CONTROL,
                                    label = "Desktop control",
                                    tone = TabletToolbarAttentionTone.ORANGE,
                                    detail = notice.detail,
                                ),
                            )

                            "provider-disclosure" -> items.add(
                                TabletToolbarAttentionItem(
                                    id = "toolbar.providerNotice",
                                    kind = TabletToolbarAttentionKind.PROVIDER_NOTICE,
                                    label = "Provider notice",
                                    tone = TabletToolbarAttentionTone.ORANGE,
                                    detail = notice.detail,
                                ),
                            )
                        }
                    }
                }
            }

            TabletToolbarSurfaceKind.TERMINAL -> {
                val target = selectedTarget as? FastPathTargetSelection.TerminalSession
                if (target != null) {
                    val skipActive = if (terminalSessionId == target.sessionId) {
                        terminalSkipPermissionsEnabled
                    } else {
                        target.skipPermissionsEnabled
                    }
                    if (skipActive) {
                        items.add(
                            TabletToolbarAttentionItem(
                                id = "toolbar.autoApprove",
                                kind = TabletToolbarAttentionKind.AUTO_APPROVE,
                                label = "Auto-approve",
                                tone = TabletToolbarAttentionTone.ORANGE,
                                detail = "Approvals are bypassed for this terminal session — commands run unattended.",
                            ),
                        )
                    }
                }
            }

            else -> Unit
        }

        if (isMeetingRecording) {
            val elapsed = nonEmpty(meetingElapsedText)
            val label = if (elapsed != null) "Recording $elapsed" else "Recording"
            items.add(
                TabletToolbarAttentionItem(
                    id = "toolbar.meetingRecording",
                    kind = TabletToolbarAttentionKind.MEETING_RECORDING,
                    label = label,
                    tone = TabletToolbarAttentionTone.RED,
                    detail = "Meeting Recorder is actively capturing audio. Tap to open Meeting Recorder.",
                ),
            )
        } else if (isMeetingRecordingPaused) {
            val elapsed = nonEmpty(meetingElapsedText)
            val label = if (elapsed != null) "Paused $elapsed" else "Paused"
            items.add(
                TabletToolbarAttentionItem(
                    id = "toolbar.meetingRecordingPaused",
                    kind = TabletToolbarAttentionKind.MEETING_RECORDING_PAUSED,
                    label = label,
                    tone = TabletToolbarAttentionTone.ORANGE,
                    detail = "Meeting recording is paused. Tap to open Meeting Recorder.",
                ),
            )
        }

        when {
            hasActiveWebVoiceLease || activeMicOwner == AudioMicOwnerKind.WEB_VOICE -> items.add(
                TabletToolbarAttentionItem(
                    id = "toolbar.liveVoiceMic",
                    kind = TabletToolbarAttentionKind.LIVE_VOICE_MIC,
                    label = "Mic Live",
                    tone = TabletToolbarAttentionTone.RED,
                    detail = "Voice Mode microphone is active. Tap to open Voice Mode.",
                ),
            )

            activeMicOwner == AudioMicOwnerKind.ON_DEVICE_DICTATION -> items.add(
                TabletToolbarAttentionItem(
                    id = "toolbar.dictationMic",
                    kind = TabletToolbarAttentionKind.LIVE_VOICE_MIC,
                    label = "Dictating",
                    tone = TabletToolbarAttentionTone.RED,
                    detail = "Dictation microphone is currently listening.",
                ),
            )

            activeMicOwner == AudioMicOwnerKind.VOICE_MEMO -> items.add(
                TabletToolbarAttentionItem(
                    id = "toolbar.voiceMemoMic",
                    kind = TabletToolbarAttentionKind.LIVE_VOICE_MIC,
                    label = "Recording Memo",
                    tone = TabletToolbarAttentionTone.RED,
                    detail = "Voice memo microphone is actively recording.",
                ),
            )
        }

        return items
    }

    fun resolveCapabilities(
        isLocked: Boolean,
        hasActiveProfile: Boolean,
        isFastPathEnabled: Boolean,
        isShowingNativeFastPath: Boolean,
        canReturnToNativeHome: Boolean,
        isShowingMissionControl: Boolean,
        selectedTarget: FastPathTargetSelection?,
        currentWebUrl: String? = null,
        allowedOrigin: Origin? = null,
        sessionMetadata: NativeChatSessionMetadata? = null,
        sessionIsLive: Boolean = false,
        plannerMetadata: NativeChatPlannerMetadata? = null,
        sharedBrowser: NativeChatSharedBrowserScope? = null,
        artifactsSupported: Boolean = false,
        artifactsTotalCount: Int = 0,
        primaryArtifactCount: Int = 0,
        terminalSessionId: String? = null,
        terminalIsAlive: Boolean = false,
        terminalAdopted: Boolean = false,
    ): TabletToolbarCapabilities {
        if (isLocked || !hasActiveProfile) return TabletToolbarCapabilities.LOCKED

        val surface = resolveSurface(
            hasActiveProfile = hasActiveProfile,
            isShowingNativeFastPath = isShowingNativeFastPath,
            isShowingMissionControl = isShowingMissionControl,
            selectedTarget = selectedTarget,
        )

        val diffReq: DiffViewerOpenRequest? = if (isShowingNativeFastPath) {
            selectedTarget?.diffViewerRequest
        } else {
            val hash = currentWebUrl?.let { DeepLinkRouter.extractHashRoute(it, allowedOrigin = allowedOrigin) }
            SessionRouteExtractor.extractDiffRequestFromHash(hash)
        }

        val fileReq: FileBrowserOpenRequest? = if (isShowingNativeFastPath) {
            when (selectedTarget) {
                is FastPathTargetSelection.CodingSession ->
                    if (NativeChromeValidator.isValidOpaqueId(selectedTarget.sessionId)) {
                        FileBrowserOpenRequest.forSession(
                            sessionId = selectedTarget.sessionId,
                            hostId = selectedTarget.hostId,
                            title = selectedTarget.displayTitle,
                            cwd = sessionMetadata?.takeIf { it.id == selectedTarget.sessionId }?.cwd
                                ?.ifBlank { selectedTarget.cwd } ?: selectedTarget.cwd,
                            transport = DiffViewerSessionTransport.STRUCTURED,
                        )
                    } else {
                        null
                    }

                is FastPathTargetSelection.TerminalSession ->
                    if (NativeChromeValidator.isValidOpaqueId(selectedTarget.sessionId)) {
                        FileBrowserOpenRequest.forSession(
                            sessionId = selectedTarget.sessionId,
                            hostId = selectedTarget.hostId,
                            title = selectedTarget.displayTitle,
                            cwd = selectedTarget.cwd,
                            transport = DiffViewerSessionTransport.TERMINAL,
                        )
                    } else {
                        null
                    }

                else -> null
            }
        } else {
            val parsed = FileBrowserRouteParser.parseSessionFromUrl(currentWebUrl)
            parsed?.let {
                FileBrowserOpenRequest.forSession(
                    sessionId = it.sessionId,
                    hostId = it.hostId,
                    title = "Workspace Files",
                    transport = DiffViewerSessionTransport.STRUCTURED,
                )
            }
        }

        val (artifactsReq, artifactsCount) = when (surface) {
            TabletToolbarSurfaceKind.CODING_SESSION -> {
                if (diffReq != null &&
                    (artifactsSupported || artifactsTotalCount > 0 || diffReq.kind == DiffViewerTargetKind.SESSION)
                ) {
                    val req = diffReq.copy(initialTab = DiffViewerTab.ARTIFACTS)
                    val count = if (primaryArtifactCount > 0) primaryArtifactCount else artifactsTotalCount
                    req to count
                } else {
                    null to 0
                }
            }

            TabletToolbarSurfaceKind.PLANNER_CHAT -> {
                if (diffReq != null) {
                    diffReq.copy(kind = DiffViewerTargetKind.PLANNER_CHAT, initialTab = DiffViewerTab.ARTIFACTS) to
                        artifactsTotalCount
                } else {
                    null to 0
                }
            }

            TabletToolbarSurfaceKind.FULL_WEB -> {
                if (diffReq != null) {
                    diffReq.copy(initialTab = DiffViewerTab.ARTIFACTS) to 0
                } else {
                    null to 0
                }
            }

            else -> null to 0
        }

        val (canStop, stopLabel) = when (surface) {
            TabletToolbarSurfaceKind.CODING_SESSION -> {
                val target = selectedTarget as? FastPathTargetSelection.CodingSession
                val live = if (target != null) {
                    if (sessionMetadata?.id == target.sessionId) {
                        sessionIsLive || sessionMetadata.resuming
                    } else {
                        target.isLive
                    }
                } else {
                    false
                }
                live to "Stop Session…"
            }

            TabletToolbarSurfaceKind.TERMINAL -> {
                val target = selectedTarget as? FastPathTargetSelection.TerminalSession
                val matches = target != null && terminalSessionId == target.sessionId
                val live = if (target != null) {
                    if (matches) terminalIsAlive else target.isLive
                } else {
                    false
                }
                val isAdopted = if (target != null) {
                    if (matches) (terminalAdopted || target.adopted) else target.adopted
                } else {
                    terminalAdopted
                }
                live to if (isAdopted) "Detach…" else "Stop Terminal…"
            }

            else -> false to "Stop Session…"
        }

        val (activeSharedBrowser, activeParentChatId) = when (surface) {
            TabletToolbarSurfaceKind.CODING_SESSION -> {
                val target = selectedTarget as? FastPathTargetSelection.CodingSession
                val browser = if (target != null && sessionMetadata?.id == target.sessionId) sharedBrowser else null
                browser to null
            }

            TabletToolbarSurfaceKind.PLANNER_CHAT -> {
                val target = selectedTarget as? FastPathTargetSelection.PlannerChat
                if (target != null && plannerMetadata?.id == target.chatId) {
                    sharedBrowser to nonEmpty(plannerMetadata.parentChatId)
                } else {
                    null to null
                }
            }

            else -> null to null
        }

        return TabletToolbarCapabilities(
            surface = surface,
            diffRequest = diffReq,
            fileBrowserRequest = fileReq,
            artifactsRequest = artifactsReq,
            artifactsCount = maxOf(0, artifactsCount),
            canStopSession = canStop,
            stopSessionLabel = stopLabel,
            canOpenFullWeb = isShowingNativeFastPath,
            canReturnToNativeHome = isFastPathEnabled && !isShowingNativeFastPath && canReturnToNativeHome,
            sharedBrowser = activeSharedBrowser,
            parentChatId = activeParentChatId,
        )
    }

    private fun formatProjectBranchSubtitle(
        projectName: String?,
        branchName: String?,
        fallback: String?,
    ): String? = joinNonEmpty(listOf(projectName, branchName)) ?: nonEmpty(fallback)

    private fun joinNonEmpty(parts: List<String?>): String? {
        val unique = mutableListOf<String>()
        for (raw in parts) {
            val clean = nonEmpty(raw) ?: continue
            if (unique.none { it.equals(clean, ignoreCase = true) }) {
                unique.add(clean)
            }
        }
        return if (unique.isEmpty()) null else unique.joinToString(" · ")
    }

    private fun scrubAppName(raw: String?): String? {
        val clean = nonEmpty(raw) ?: return null
        if (clean.equals(DEFAULT_APP_TITLE, ignoreCase = true)) return null
        return clean
    }

    private fun nonEmpty(raw: String?): String? = raw?.trim()?.takeIf { it.isNotEmpty() }

    private fun lastPathComponent(raw: String?): String? {
        val clean = nonEmpty(raw) ?: return null
        val normalized = normalizePath(clean)
        if (normalized == "/") return "/"
        return normalized.substringAfterLast('/').takeIf { it.isNotEmpty() }
    }

    private fun normalizePath(p: String): String {
        val unified = p.replace('\\', '/')
        return if (unified.length > 1) unified.trimEnd('/').ifEmpty { "/" } else unified
    }

    private fun matchProject(
        normCwd: String,
        projects: List<FleetProjectItem>,
    ): Pair<FleetProjectItem, FleetProjectItem>? {
        for (project in projects) {
            for (wt in project.worktrees) {
                if (normalizePath(wt.cwd) == normCwd) return project to wt
            }
            if (normalizePath(project.cwd) == normCwd) return project to project
        }
        var bestOwner: FleetProjectItem? = null
        var bestEntry: FleetProjectItem? = null
        var bestLength = -1
        for (project in projects) {
            for (wt in project.worktrees) {
                val wtNorm = normalizePath(wt.cwd)
                if (isDescendantPath(wtNorm, normCwd) && wtNorm.length > bestLength) {
                    bestOwner = project
                    bestEntry = wt
                    bestLength = wtNorm.length
                }
            }
            val projNorm = normalizePath(project.cwd)
            if (isDescendantPath(projNorm, normCwd) && projNorm.length > bestLength) {
                bestOwner = project
                bestEntry = project
                bestLength = projNorm.length
            }
        }
        return if (bestOwner != null && bestEntry != null) bestOwner to bestEntry else null
    }

    private fun isDescendantPath(parent: String, child: String): Boolean {
        if (parent.isEmpty() || child.isEmpty()) return false
        if (parent == "/") return child.startsWith("/")
        return child.startsWith("$parent/")
    }
}
