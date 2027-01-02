package com.shifamily.pocketagent.core

// ---- Unified 4-State Status Dot Model (PA-463 / PA-165) ----

/**
 * Semantic color tone for a chat or session status indicator dot matching the Web UI
 * (`packages/protocol/src/chat-status.ts`, `ChatStatusDot.tsx`, `styles.css`).
 */
enum class NativeChatStatusDotTone(val wireValue: String) {
    ORANGE("orange"),
    BLUE("blue"),
    GREEN("green"),
    YELLOW("yellow"),
}

/**
 * Unified 4-state status dot model matching `packages/protocol/src/chat-status.ts`
 * (`chatDotState` / `plannerChatDotState`) across Android Phone, Foldable, and Tablet.
 *
 * Precedence order (highest wins):
 * 1. [APPROVAL] — orange (`warn`), pulsing (`0.9s` / `900ms` cycle)
 * 2. [RUNNING] — blue (`accent`), pulsing (`1.2s` / `1200ms` cycle)
 * 3. [UNREAD] — green (`ok`), pulsing (`1.6s` / `1600ms` cycle)
 * 4. [IDLE] — yellow (`idle`, `#D9A300`), steady (live coding session / shell only)
 * 5. [NONE] — no dot (finished / offline / read non-busy Pocket Agent chat)
 */
enum class NativeChatStatusDotState(
    val wireValue: String,
    val priority: Int,
    val tone: NativeChatStatusDotTone?,
    val pulseDurationMillis: Int?,
    val accessibilityLabel: String?,
) {
    NONE(
        wireValue = "none",
        priority = 0,
        tone = null,
        pulseDurationMillis = null,
        accessibilityLabel = null,
    ),
    IDLE(
        wireValue = "idle",
        priority = 1,
        tone = NativeChatStatusDotTone.YELLOW,
        pulseDurationMillis = null,
        accessibilityLabel = "Live, idle",
    ),
    UNREAD(
        wireValue = "unread",
        priority = 2,
        tone = NativeChatStatusDotTone.GREEN,
        pulseDurationMillis = 1600,
        accessibilityLabel = "Unread reply",
    ),
    RUNNING(
        wireValue = "running",
        priority = 3,
        tone = NativeChatStatusDotTone.BLUE,
        pulseDurationMillis = 1200,
        accessibilityLabel = "Running",
    ),
    APPROVAL(
        wireValue = "approval",
        priority = 4,
        tone = NativeChatStatusDotTone.ORANGE,
        pulseDurationMillis = 900,
        accessibilityLabel = "Waiting for approval",
    );

    val isVisible: Boolean
        get() = this != NONE

    /** True for the three active/attention states; [IDLE] and [NONE] stay steady. */
    val isPulsing: Boolean
        get() = pulseDurationMillis != null

    val pulseDurationSeconds: Double?
        get() = pulseDurationMillis?.let { it / 1000.0 }

    companion object {
        /** Returns the higher-priority state of [a] and [b]. */
        fun higherPriority(
            a: NativeChatStatusDotState,
            b: NativeChatStatusDotState,
        ): NativeChatStatusDotState = if (a.priority >= b.priority) a else b

        /** Returns the highest-priority state across [states] ([NONE] if empty). */
        fun highestPriority(
            states: Iterable<NativeChatStatusDotState>,
        ): NativeChatStatusDotState {
            var best = NONE
            for (state in states) {
                if (state.priority > best.priority) {
                    best = state
                    if (best == APPROVAL) return best
                }
            }
            return best
        }

        /** Mirrors `chatDotState` in `packages/protocol/src/chat-status.ts` for coding sessions & shells. */
        fun chatDotState(
            live: Boolean,
            isBusy: Boolean,
            awaitingApproval: Boolean = false,
            unread: Boolean = false,
        ): NativeChatStatusDotState {
            if (!live) return NONE
            if (awaitingApproval) return APPROVAL
            if (isBusy) return RUNNING
            if (unread) return UNREAD
            return IDLE
        }

        /**
         * Mirrors `plannerChatDotState` in `packages/protocol/src/chat-status.ts` for Pocket Agent chats.
         * A Pocket Agent chat has no process, so it never enters [IDLE].
         */
        fun plannerChatDotState(
            isBusy: Boolean,
            awaitingApproval: Boolean = false,
            unread: Boolean = false,
            hasPendingWakeTimer: Boolean = false,
            pendingSubagentsCount: Int = 0,
        ): NativeChatStatusDotState {
            if (awaitingApproval) return APPROVAL
            if (isBusy || hasPendingWakeTimer || pendingSubagentsCount > 0) return RUNNING
            if (unread) return UNREAD
            return NONE
        }

        /** Resolves a dot state directly from explicit attention booleans. */
        fun resolve(
            needsYou: Boolean,
            isRunning: Boolean,
            isUnread: Boolean,
            isLiveIdle: Boolean = false,
        ): NativeChatStatusDotState = when {
            needsYou -> APPROVAL
            isRunning -> RUNNING
            isUnread -> UNREAD
            isLiveIdle -> IDLE
            else -> NONE
        }

        /** Resolves the 4-state dot for a coding session or shell row. */
        fun forSession(
            session: FleetSessionItem,
            hasPendingApprovalOverride: Boolean = false,
        ): NativeChatStatusDotState = chatDotState(
            live = session.isLive,
            isBusy = session.isBusy,
            awaitingApproval = session.effectiveAwaitingApproval || hasPendingApprovalOverride,
            unread = session.unread,
        )

        /** Resolves the 4-state dot for a project chat reference row. */
        fun forProjectChat(ref: FleetProjectChatRef): NativeChatStatusDotState = chatDotState(
            live = ref.isLive,
            isBusy = ref.isBusy,
            awaitingApproval = ref.awaitingApproval,
            unread = ref.unread,
        )

        /** Resolves the 4-state dot for a Pocket Agent chat row. */
        fun forPlannerChat(
            chat: FleetPlannerChatItem,
            hasPendingApprovalOverride: Boolean = false,
        ): NativeChatStatusDotState = plannerChatDotState(
            isBusy = chat.isBusy,
            awaitingApproval = chat.awaitingApproval || hasPendingApprovalOverride,
            unread = chat.unread,
            hasPendingWakeTimer = chat.hasPendingWakeTimer,
            pendingSubagentsCount = chat.pendingSubagentsCount,
        )

        /**
         * Rolls up the highest-priority dot across a collapsed project folder and its
         * nested worktrees (`approval > running > unread > idle`). Expanded folders return [NONE].
         */
        fun forCollapsedProject(
            project: FleetProjectItem,
            sessions: List<FleetSessionItem>,
            isExpanded: Boolean,
            awaitingApproval: Boolean = false,
        ): NativeChatStatusDotState {
            if (isExpanded) return NONE
            val subtree = TabletSidebarModel.collapsedFolderDotState(project, sessions)
            return if (awaitingApproval) higherPriority(APPROVAL, subtree) else subtree
        }

        /**
         * Rolls up the highest-priority dot across a collapsed Scheduled Pocket Agents folder
         * (`approval > running > unread`). Expanded folders return [NONE].
         */
        fun forCollapsedScheduledFolder(
            partition: FleetPlannerChatPartition,
            isExpanded: Boolean,
            pendingApprovalChatIds: Set<String> = emptySet(),
        ): NativeChatStatusDotState {
            if (isExpanded) return NONE
            return highestPriority(
                partition.scheduled.map { chat ->
                    forPlannerChat(
                        chat = chat,
                        hasPendingApprovalOverride = chat.chatId in pendingApprovalChatIds,
                    )
                },
            )
        }
    }
}
