package com.shifamily.pocketagent.core

import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.longOrNull
import java.util.UUID

// ---- Native Prompt Queue & Per-Session Draft Models (PA-410, Strictly In-Memory) ----

/**
 * Identifies a single chat/session scope for strictly in-memory draft recovery
 * and queued follow-up prompt management.
 */
data class NativePromptSessionKey(
    val profileId: String,
    val targetId: String,
)

/**
 * Unsent composer draft held strictly in memory while unlocked.
 * Never written to disk, SharedPreferences, AppSearch, backups, or logs.
 */
data class NativePromptDraft(
    val text: String,
    val updatedAtEpochMs: Long = System.currentTimeMillis(),
)

/**
 * Wire mirror of `QueuedPromptSummary` (`packages/protocol/src/agent-events.ts`)
 * returned by Pocket Agent `POST /api/planner/chats/:id/queue`, `GET /api/planner/chats/:id`,
 * and SSE `prompt_queue` events.
 */
data class NativeQueuedPromptSummary(
    val id: String,
    val text: String,
    val hasImage: Boolean = false,
    val attachmentNames: List<String> = emptyList(),
    val createdAtMs: Long = 0L,
) {
    val hasMediaAttachments: Boolean
        get() = hasImage || attachmentNames.isNotEmpty()

    companion object {
        fun parse(obj: JsonObject): NativeQueuedPromptSummary? {
            val id = (obj["id"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
                ?.takeIf { it.isNotEmpty() } ?: return null
            val text = (obj["text"] as? JsonPrimitive)?.contentOrNull.orEmpty()
            val hasImage = (obj["hasImage"] as? JsonPrimitive)?.booleanOrNull ?: false
            val attachmentNames = (obj["attachmentNames"] as? JsonArray)
                ?.mapNotNull { (it as? JsonPrimitive)?.takeIf { p -> p.isString }?.contentOrNull }
                .orEmpty()
            val createdAtMs = (obj["createdAt"] as? JsonPrimitive)?.longOrNull ?: 0L
            return NativeQueuedPromptSummary(
                id = id,
                text = text,
                hasImage = hasImage,
                attachmentNames = attachmentNames,
                createdAtMs = createdAtMs,
            )
        }
    }
}

/** Backing queue layer for an entry displayed above the composer in `NativeChatScreen`. */
sealed class NativeQueuedPromptOrigin {
    /** Queued on the server in `planner_prompt_queue` (`POST/DELETE /api/planner/chats/:id/queue`). */
    data object PlannerServer : NativeQueuedPromptOrigin()

    /**
     * Parked on the server in `session_prompt_queue` via `PromptQueueService`
     * (`prompt_queued` WS frame, `queued_prompt` cancel/force, `DELETE /api/sessions/:id/queued-prompts/:promptId`).
     */
    data class SessionServer(
        val treeRoot: String,
        val waitingForResume: Boolean = false,
        val failedReason: String? = null,
    ) : NativeQueuedPromptOrigin()

    /**
     * Staged strictly in memory while a structured coding session is mid-turn so the
     * operator can edit/reorder/cancel before sending through `PromptQueueService`
     * (WS `prompt` frame, human origin) when the turn finishes.
     */
    data object SessionLocalFollowUp : NativeQueuedPromptOrigin()
}

/** One queued follow-up prompt displayed above the composer in `NativeChatScreen`. */
data class NativeQueuedPromptItem(
    val id: String,
    val text: String,
    val position: Int,
    val hasImage: Boolean = false,
    val attachmentNames: List<String> = emptyList(),
    val createdAtMs: Long = 0L,
    val origin: NativeQueuedPromptOrigin,
) {
    val safePosition: Int = maxOf(1, position)

    val hasMediaAttachments: Boolean
        get() = hasImage || attachmentNames.isNotEmpty()

    /**
     * Editing cancels & re-queues text-only server prompts (so attachment-bearing server
     * prompts disable edit to prevent losing uploaded files) and edits local follow-ups
     * directly in memory.
     */
    val canEdit: Boolean
        get() = when (origin) {
            NativeQueuedPromptOrigin.PlannerServer -> !hasMediaAttachments
            is NativeQueuedPromptOrigin.SessionServer ->
                !hasMediaAttachments && !origin.waitingForResume && origin.failedReason == null && text.isNotEmpty()

            NativeQueuedPromptOrigin.SessionLocalFollowUp -> true
        }

    /** Reordering is available for text-only planner prompts and local follow-up items. */
    val canReorder: Boolean
        get() = when (origin) {
            NativeQueuedPromptOrigin.PlannerServer -> !hasMediaAttachments
            is NativeQueuedPromptOrigin.SessionServer -> false
            NativeQueuedPromptOrigin.SessionLocalFollowUp -> true
        }

    /** Explicit "Send anyway" override for directory-blocked `PromptQueueService` rows. */
    val canForceSend: Boolean
        get() = origin is NativeQueuedPromptOrigin.SessionServer &&
            !origin.waitingForResume &&
            origin.failedReason == null
}

enum class NativePromptQueueMoveDirection {
    UP,
    DOWN,
}

sealed class NativePromptQueueError(val userMessage: String) : IllegalStateException(userMessage) {
    data object AppLocked : NativePromptQueueError("Unlock PocketAgent to manage queued prompts.")
    data object EmptyPrompt : NativePromptQueueError("Queued prompt cannot be empty.")
    data object ItemNotFound : NativePromptQueueError("That queued prompt is no longer waiting.")
    data class MutationUnsupported(val reason: String) : NativePromptQueueError(reason)
    data object Busy : NativePromptQueueError("Wait for the current queue update to finish.")
}

/** Strictly in-memory snapshot published by [NativePromptQueueStore]. */
data class NativePromptQueueSnapshot(
    val draftsBySession: Map<NativePromptSessionKey, NativePromptDraft> = emptyMap(),
    val stagedAttachmentsBySession: Map<NativePromptSessionKey, List<NativeChatComposerAttachment>> = emptyMap(),
    val uploadedAttachmentIdsBySession: Map<NativePromptSessionKey, List<String>> = emptyMap(),
    val queuesBySession: Map<NativePromptSessionKey, List<NativeQueuedPromptItem>> = emptyMap(),
    val isLocked: Boolean = false,
    val isMutatingQueue: Boolean = false,
    val lastQueueError: String? = null,
)

/**
 * Manages per-session unsent prompt drafts and mid-turn queued follow-up prompts
 * strictly in memory (PA-410, mirrors iOS PA-397 including Round 1 & Round 2 reworks).
 *
 * Security & privacy invariants:
 * - **Memory-only**: zero disk, SharedPreferences, AppSearch, backup, or log persistence.
 * - **Immediate wipe with reason preservation**: `setLocked(true)`, `setAuthenticated(false)`,
 *   `handleServerSwitched()`, `handleServerDeleted()`, and `clearAll()` immediately erase
 *   every draft and queued item and bump `stateGeneration` so in-flight mutations cannot
 *   repopulate wiped state. Follow-on `clearAll()` calls while locked preserve `APP_LOCK`
 *   wipe reason so an in-flight server-side rewrite can finish best-effort server restore
 *   without retaining ANY local prompt text, while logout/server-switch/delete always clear
 *   with `OTHER` so they never restore onto a logged-out or switched server.
 * - **Human-prompt invariants**: every server queue write goes strictly through existing
 *   human prompt-queue endpoints (`POST/DELETE /api/planner/chats/:id/queue`, WS `prompt` /
 *   `queued_prompt` -> `PromptQueueService`, `DELETE /api/sessions/:id/queued-prompts/:promptId`).
 */
class NativePromptQueueStore(
    initialLocked: Boolean = false,
    private val clockMs: () -> Long = { System.currentTimeMillis() },
) {
    companion object {
        const val MAX_STORED_DRAFT_SESSIONS: Int = 32
        const val MAX_LOCAL_FOLLOW_UPS_PER_SESSION: Int = 10
    }

    private enum class WipeReason {
        NONE,
        APP_LOCK,
        OTHER,
    }

    private val lock = Any()
    private val _state = MutableStateFlow(NativePromptQueueSnapshot(isLocked = initialLocked))
    val state: StateFlow<NativePromptQueueSnapshot> = _state.asStateFlow()

    @Volatile
    var stateGeneration: Long = 0L
        private set

    private var lastWipeReason: WipeReason = if (initialLocked) WipeReason.APP_LOCK else WipeReason.NONE

    val isLocked: Boolean
        get() = _state.value.isLocked

    val isMutatingQueue: Boolean
        get() = _state.value.isMutatingQueue

    val lastQueueError: String?
        get() = _state.value.lastQueueError

    val draftCount: Int
        get() = synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked) 0 else cur.draftsBySession.size
        }

    // ---- Lifecycle & Immediate Memory-Only Wipes ----

    fun clearAll() = synchronized(lock) {
        val cur = _state.value
        val preservedReason = if (cur.isLocked && lastWipeReason == WipeReason.APP_LOCK) {
            WipeReason.APP_LOCK
        } else {
            WipeReason.OTHER
        }
        clearStateLocked(reason = preservedReason, locked = cur.isLocked)
    }

    fun setLocked(locked: Boolean) = synchronized(lock) {
        if (locked) {
            clearStateLocked(reason = WipeReason.APP_LOCK, locked = true)
        } else {
            _state.value = _state.value.copy(isLocked = false)
        }
    }

    fun setAuthenticated(authenticated: Boolean) = synchronized(lock) {
        if (!authenticated) {
            clearStateLocked(reason = WipeReason.OTHER, locked = _state.value.isLocked)
        }
    }

    fun handleServerSwitched() = synchronized(lock) {
        clearStateLocked(reason = WipeReason.OTHER, locked = _state.value.isLocked)
    }

    fun handleServerDeleted() = synchronized(lock) {
        clearStateLocked(reason = WipeReason.OTHER, locked = _state.value.isLocked)
    }

    private fun clearStateLocked(reason: WipeReason, locked: Boolean) {
        lastWipeReason = reason
        stateGeneration += 1L
        _state.value = NativePromptQueueSnapshot(
            draftsBySession = emptyMap(),
            stagedAttachmentsBySession = emptyMap(),
            uploadedAttachmentIdsBySession = emptyMap(),
            queuesBySession = emptyMap(),
            isLocked = locked,
            isMutatingQueue = false,
            lastQueueError = null,
        )
    }

    // ---- Per-Session In-Memory Draft Recovery ----

    fun saveDraft(
        rawText: String,
        key: NativePromptSessionKey,
        nowEpochMs: Long = clockMs(),
    ) = synchronized(lock) {
        val cur = _state.value
        if (!AppLockPolicy.allowsPromptQueueMutation(isLocked = cur.isLocked)) return@synchronized
        val nextDrafts = cur.draftsBySession.toMutableMap()
        if (rawText.trim().isEmpty()) {
            nextDrafts.remove(key)
        } else {
            nextDrafts[key] = NativePromptDraft(text = rawText, updatedAtEpochMs = nowEpochMs)
            if (nextDrafts.size > MAX_STORED_DRAFT_SESSIONS) {
                val oldestKeys = nextDrafts.entries
                    .sortedBy { it.value.updatedAtEpochMs }
                    .take(nextDrafts.size - MAX_STORED_DRAFT_SESSIONS)
                    .map { it.key }
                for (oldKey in oldestKeys) {
                    nextDrafts.remove(oldKey)
                }
            }
        }
        _state.value = cur.copy(draftsBySession = nextDrafts)
    }

    fun draft(key: NativePromptSessionKey): String = synchronized(lock) {
        val cur = _state.value
        if (cur.isLocked) "" else cur.draftsBySession[key]?.text.orEmpty()
    }

    fun hasDraft(key: NativePromptSessionKey): Boolean = synchronized(lock) {
        val cur = _state.value
        !cur.isLocked && key in cur.draftsBySession
    }

    fun clearDraft(key: NativePromptSessionKey) = synchronized(lock) {
        val cur = _state.value
        if (key !in cur.draftsBySession) return@synchronized
        _state.value = cur.copy(draftsBySession = cur.draftsBySession - key)
    }

    // ---- Per-Session In-Memory Staged Attachments & Pre-Uploaded Attachment IDs (PA-453) ----

    fun saveStagedAttachments(
        attachments: List<NativeChatComposerAttachment>,
        key: NativePromptSessionKey,
    ) = synchronized(lock) {
        val cur = _state.value
        if (!AppLockPolicy.allowsPromptQueueMutation(isLocked = cur.isLocked)) return@synchronized
        val next = cur.stagedAttachmentsBySession.toMutableMap()
        if (attachments.isEmpty()) {
            next.remove(key)
        } else {
            next[key] = attachments.take(SharePayloadExtractor.MAX_ATTACHMENTS)
            if (next.size > MAX_STORED_DRAFT_SESSIONS) {
                next.keys.firstOrNull { it != key }?.let { next.remove(it) }
            }
        }
        _state.value = cur.copy(stagedAttachmentsBySession = next)
    }

    fun stagedAttachments(key: NativePromptSessionKey): List<NativeChatComposerAttachment> = synchronized(lock) {
        val cur = _state.value
        if (cur.isLocked) emptyList() else cur.stagedAttachmentsBySession[key].orEmpty()
    }

    fun clearStagedAttachments(key: NativePromptSessionKey) = synchronized(lock) {
        val cur = _state.value
        if (key !in cur.stagedAttachmentsBySession) return@synchronized
        _state.value = cur.copy(stagedAttachmentsBySession = cur.stagedAttachmentsBySession - key)
    }

    fun saveUploadedAttachmentIds(
        ids: List<String>,
        key: NativePromptSessionKey,
    ) = synchronized(lock) {
        val cur = _state.value
        if (!AppLockPolicy.allowsPromptQueueMutation(isLocked = cur.isLocked)) return@synchronized
        val cleaned = ids.map { it.trim() }.filter { it.isNotEmpty() }.distinct()
        val next = cur.uploadedAttachmentIdsBySession.toMutableMap()
        if (cleaned.isEmpty()) {
            next.remove(key)
        } else {
            next[key] = cleaned
            if (next.size > MAX_STORED_DRAFT_SESSIONS) {
                next.keys.firstOrNull { it != key }?.let { next.remove(it) }
            }
        }
        _state.value = cur.copy(uploadedAttachmentIdsBySession = next)
    }

    fun uploadedAttachmentIds(key: NativePromptSessionKey): List<String> = synchronized(lock) {
        val cur = _state.value
        if (cur.isLocked) emptyList() else cur.uploadedAttachmentIdsBySession[key].orEmpty()
    }

    fun clearUploadedAttachmentIds(key: NativePromptSessionKey) = synchronized(lock) {
        val cur = _state.value
        if (key !in cur.uploadedAttachmentIdsBySession) return@synchronized
        _state.value = cur.copy(uploadedAttachmentIdsBySession = cur.uploadedAttachmentIdsBySession - key)
    }

    /**
     * Returns all target IDs currently holding non-empty drafts, staged attachments,
     * pre-uploaded attachment IDs, or queued prompts in memory (empty while locked).
     */
    fun protectedTargetIds(): Set<String> = synchronized(lock) {
        val cur = _state.value
        if (cur.isLocked) return@synchronized emptySet()
        val ids = LinkedHashSet<String>()
        for ((k, draft) in cur.draftsBySession) {
            if (draft.text.trim().isNotEmpty()) ids.add(k.targetId)
        }
        for ((k, staged) in cur.stagedAttachmentsBySession) {
            if (staged.isNotEmpty()) ids.add(k.targetId)
        }
        for ((k, uploaded) in cur.uploadedAttachmentIdsBySession) {
            if (uploaded.isNotEmpty()) ids.add(k.targetId)
        }
        for ((k, queue) in cur.queuesBySession) {
            if (queue.isNotEmpty()) ids.add(k.targetId)
        }
        ids
    }

    // ---- Queue Inspection ----

    fun queuedPrompts(key: NativePromptSessionKey): List<NativeQueuedPromptItem> = synchronized(lock) {
        val cur = _state.value
        if (cur.isLocked) emptyList() else cur.queuesBySession[key].orEmpty()
    }

    fun queuedCount(key: NativePromptSessionKey): Int = queuedPrompts(key).size

    // ---- Planner Server Queue Sync (`PromptQueue` SSE & `POST /queue`) ----

    fun applyPlannerQueueSnapshot(
        summaries: List<NativeQueuedPromptSummary>,
        key: NativePromptSessionKey,
    ) = synchronized(lock) {
        val cur = _state.value
        if (cur.isLocked) return@synchronized
        val nextQueues = cur.queuesBySession.toMutableMap()
        if (summaries.isEmpty()) {
            nextQueues.remove(key)
        } else {
            nextQueues[key] = summaries.mapIndexed { idx, summary ->
                NativeQueuedPromptItem(
                    id = summary.id,
                    text = summary.text,
                    position = idx + 1,
                    hasImage = summary.hasImage,
                    attachmentNames = summary.attachmentNames,
                    createdAtMs = summary.createdAtMs,
                    origin = NativeQueuedPromptOrigin.PlannerServer,
                )
            }
        }
        _state.value = cur.copy(queuesBySession = nextQueues)
    }

    // ---- Coding Session Server Queue Sync (`PromptQueueService` WS Frames) ----

    fun applySessionPromptQueued(
        promptId: String,
        position: Int,
        treeRoot: String,
        text: String?,
        waitingForResume: Boolean = false,
        failedReason: String? = null,
        key: NativePromptSessionKey,
    ) = synchronized(lock) {
        val cur = _state.value
        if (cur.isLocked || promptId.isEmpty()) return@synchronized
        val current = cur.queuesBySession[key].orEmpty().toMutableList()
        val existingIdx = current.indexOfFirst { it.id == promptId }
        val resolvedText = text ?: existingIdx.takeIf { it >= 0 }?.let { current[it].text }.orEmpty()
        val item = NativeQueuedPromptItem(
            id = promptId,
            text = resolvedText,
            position = maxOf(1, position),
            createdAtMs = clockMs(),
            origin = NativeQueuedPromptOrigin.SessionServer(
                treeRoot = treeRoot,
                waitingForResume = waitingForResume,
                failedReason = failedReason,
            ),
        )
        if (existingIdx >= 0) {
            current[existingIdx] = item
        } else {
            current.add(item)
        }
        val nextQueues = cur.queuesBySession.toMutableMap()
        nextQueues[key] = renumber(current)
        _state.value = cur.copy(queuesBySession = nextQueues)
    }

    fun applySessionPromptReleased(
        promptId: String,
        key: NativePromptSessionKey,
    ) = synchronized(lock) {
        val cur = _state.value
        if (cur.isLocked) return@synchronized
        val existing = cur.queuesBySession[key] ?: return@synchronized
        val remaining = existing.filterNot { it.id == promptId }
        val nextQueues = cur.queuesBySession.toMutableMap()
        if (remaining.isEmpty()) {
            nextQueues.remove(key)
        } else {
            nextQueues[key] = renumber(remaining)
        }
        _state.value = cur.copy(queuesBySession = nextQueues)
    }

    // ---- Coding Session Mid-Turn Local Follow-Up Queue (Memory-Only -> `PromptQueueService`) ----

    @Throws(NativePromptQueueError::class)
    fun enqueueSessionLocalFollowUp(
        rawText: String,
        key: NativePromptSessionKey,
        id: String = "local-${UUID.randomUUID()}",
    ): NativeQueuedPromptItem = synchronized(lock) {
        val cur = _state.value
        if (!AppLockPolicy.allowsPromptQueueMutation(isLocked = cur.isLocked)) {
            throw NativePromptQueueError.AppLocked
        }
        val trimmed = rawText.trim()
        if (trimmed.isEmpty()) {
            throw NativePromptQueueError.EmptyPrompt
        }
        val current = cur.queuesBySession[key].orEmpty().toMutableList()
        val localCount = current.count { it.origin == NativeQueuedPromptOrigin.SessionLocalFollowUp }
        if (localCount >= MAX_LOCAL_FOLLOW_UPS_PER_SESSION) {
            throw NativePromptQueueError.MutationUnsupported(
                "At most $MAX_LOCAL_FOLLOW_UPS_PER_SESSION follow-up prompts can be queued per session.",
            )
        }
        val item = NativeQueuedPromptItem(
            id = id,
            text = trimmed,
            position = current.size + 1,
            createdAtMs = clockMs(),
            origin = NativeQueuedPromptOrigin.SessionLocalFollowUp,
        )
        current.add(item)
        val renumbered = renumber(current)
        val nextQueues = cur.queuesBySession.toMutableMap()
        nextQueues[key] = renumbered
        _state.value = cur.copy(queuesBySession = nextQueues)
        renumbered.last()
    }

    fun takeNextLocalFollowUp(key: NativePromptSessionKey): NativeQueuedPromptItem? =
        takeNextLocalFollowUpWithIndex(key)?.first

    /**
     * Removes and returns the earliest mid-turn local follow-up prompt together with its
     * original index so callers can restore it to its exact original slot if sending fails.
     */
    fun takeNextLocalFollowUpWithIndex(
        key: NativePromptSessionKey,
    ): Pair<NativeQueuedPromptItem, Int>? = synchronized(lock) {
        val cur = _state.value
        if (!AppLockPolicy.allowsPromptQueueMutation(isLocked = cur.isLocked)) {
            return@synchronized null
        }
        val existing = cur.queuesBySession[key] ?: return@synchronized null
        val idx = existing.indexOfFirst { it.origin == NativeQueuedPromptOrigin.SessionLocalFollowUp }
        if (idx < 0) return@synchronized null
        val mutable = existing.toMutableList()
        val next = mutable.removeAt(idx)
        val nextQueues = cur.queuesBySession.toMutableMap()
        if (mutable.isEmpty()) {
            nextQueues.remove(key)
        } else {
            nextQueues[key] = renumber(mutable)
        }
        _state.value = cur.copy(queuesBySession = nextQueues)
        next to idx
    }

    /**
     * Restores a previously popped local follow-up prompt back to its original position
     * (ahead of any subsequent local follow-ups) after a failed send. Strictly ignored
     * when locked so zero prompt text is retained after App Lock.
     */
    fun restoreLocalFollowUp(
        item: NativeQueuedPromptItem,
        originalIndex: Int,
        key: NativePromptSessionKey,
    ) = synchronized(lock) {
        val cur = _state.value
        if (!AppLockPolicy.allowsPromptQueueMutation(isLocked = cur.isLocked) ||
            item.origin != NativeQueuedPromptOrigin.SessionLocalFollowUp
        ) {
            return@synchronized
        }
        val current = cur.queuesBySession[key].orEmpty().toMutableList()
        if (current.any { it.id == item.id }) return@synchronized
        val clampedOriginal = originalIndex.coerceIn(0, current.size)
        val firstLocalIdx = current.indexOfFirst { it.origin == NativeQueuedPromptOrigin.SessionLocalFollowUp }
        val insertIndex = if (firstLocalIdx >= 0) minOf(clampedOriginal, firstLocalIdx) else clampedOriginal
        current.add(insertIndex, item)
        val nextQueues = cur.queuesBySession.toMutableMap()
        nextQueues[key] = renumber(current)
        _state.value = cur.copy(queuesBySession = nextQueues)
    }

    // ---- Edit, Reorder & Cancel Operations ----

    fun canMove(
        itemId: String,
        direction: NativePromptQueueMoveDirection,
        key: NativePromptSessionKey,
    ): Boolean = synchronized(lock) {
        val cur = _state.value
        if (cur.isLocked || cur.isMutatingQueue) return@synchronized false
        val items = cur.queuesBySession[key].orEmpty()
        val idx = items.indexOfFirst { it.id == itemId }
        if (idx < 0) return@synchronized false
        val dest = if (direction == NativePromptQueueMoveDirection.UP) idx - 1 else idx + 1
        if (dest !in items.indices) return@synchronized false
        if (!items[idx].canReorder || !items[dest].canReorder) return@synchronized false
        if (items[idx].origin != items[dest].origin) return@synchronized false
        if (items[idx].origin == NativeQueuedPromptOrigin.PlannerServer) {
            val start = minOf(idx, dest)
            for (tailIdx in start until items.size) {
                if (items[tailIdx].hasMediaAttachments) return@synchronized false
            }
        }
        true
    }

    @Throws(NativePromptQueueError::class)
    suspend fun editQueuedPrompt(
        itemId: String,
        newText: String,
        key: NativePromptSessionKey,
        cancelServerPrompt: (suspend (String) -> Unit)? = null,
        enqueueServerPrompt: (suspend (String) -> List<NativeQueuedPromptSummary>)? = null,
    ) {
        val trimmed = newText.trim()
        val (items, idx, capturedGen) = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsPromptQueueMutation(isLocked = cur.isLocked)) {
                throw NativePromptQueueError.AppLocked
            }
            if (trimmed.isEmpty()) {
                throw NativePromptQueueError.EmptyPrompt
            }
            if (cur.isMutatingQueue) {
                throw NativePromptQueueError.Busy
            }
            val currentItems = cur.queuesBySession[key] ?: throw NativePromptQueueError.ItemNotFound
            val foundIdx = currentItems.indexOfFirst { it.id == itemId }
            if (foundIdx < 0) throw NativePromptQueueError.ItemNotFound
            if (!currentItems[foundIdx].canEdit) {
                throw NativePromptQueueError.MutationUnsupported(
                    "Prompts with file/image attachments cannot be edited in place. Cancel and re-send instead.",
                )
            }
            _state.value = cur.copy(lastQueueError = null)
            Triple(currentItems, foundIdx, stateGeneration)
        }

        val item = items[idx]
        when (item.origin) {
            NativeQueuedPromptOrigin.SessionLocalFollowUp -> synchronized(lock) {
                if (isLocked || stateGeneration != capturedGen) return@synchronized
                val cur = _state.value
                val mutable = cur.queuesBySession[key].orEmpty().toMutableList()
                val liveIdx = mutable.indexOfFirst { it.id == itemId }
                if (liveIdx >= 0) {
                    mutable[liveIdx] = mutable[liveIdx].copy(text = trimmed)
                    val nextQueues = cur.queuesBySession.toMutableMap()
                    nextQueues[key] = renumber(mutable)
                    _state.value = cur.copy(queuesBySession = nextQueues)
                }
            }

            NativeQueuedPromptOrigin.PlannerServer -> {
                if (cancelServerPrompt == null || enqueueServerPrompt == null) {
                    throw NativePromptQueueError.MutationUnsupported("Server queue actions are unavailable.")
                }
                for (tailIdx in idx until items.size) {
                    if (items[tailIdx].hasMediaAttachments) {
                        throw NativePromptQueueError.MutationUnsupported(
                            "Cannot edit ahead of a queued prompt with attachments. Cancel and re-send instead.",
                        )
                    }
                }
                val suffix = items.subList(idx, items.size)
                val desiredSuffixTexts = suffix.mapIndexed { offset, entry ->
                    if (offset == 0) trimmed else entry.text
                }
                rewritePlannerServerSuffix(
                    originalItems = items,
                    startIndex = idx,
                    desiredSuffixTexts = desiredSuffixTexts,
                    key = key,
                    capturedGen = capturedGen,
                    cancelServerPrompt = cancelServerPrompt,
                    enqueueServerPrompt = enqueueServerPrompt,
                )
            }

            is NativeQueuedPromptOrigin.SessionServer -> {
                if (cancelServerPrompt == null || enqueueServerPrompt == null) {
                    throw NativePromptQueueError.MutationUnsupported("Session queue edit is unavailable.")
                }
                currentCoroutineContext().ensureActive()
                // Run the entire cancel -> re-queue -> restore transaction under NonCancellable
                // so leaving the chat or locking the app cannot abort mid-flight and strand a
                // deleted server prompt without restoring or completing it.
                withContext(NonCancellable) {
                    setMutatingLocked(true, capturedGen)
                    try {
                        if (isWipedOrStale(capturedGen)) return@withContext
                        cancelServerPrompt(item.id)
                        if (isWipedOrStale(capturedGen)) {
                            if (shouldRestoreServerOnAppLock()) {
                                runCatching { enqueueServerPrompt(item.text) }
                            }
                            return@withContext
                        }
                        applySessionPromptReleased(promptId = item.id, key = key)
                        try {
                            enqueueServerPrompt(trimmed)
                        } catch (err: Throwable) {
                            if (isWipedOrStale(capturedGen)) {
                                if (shouldRestoreServerOnAppLock()) {
                                    runCatching { enqueueServerPrompt(item.text) }
                                }
                                return@withContext
                            }
                            try {
                                enqueueServerPrompt(item.text)
                            } catch (_: Throwable) {
                                if (!isWipedOrStale(capturedGen)) {
                                    preserveUnrestoredTextsAsDraft(listOf(trimmed), key)
                                }
                            }
                            if (!isWipedOrStale(capturedGen)) {
                                setQueueError(err.message ?: "Failed to update queued prompt.")
                            }
                            throw err
                        }
                    } finally {
                        setMutatingLocked(false, capturedGen)
                    }
                }
            }
        }
    }

    @Throws(NativePromptQueueError::class)
    suspend fun moveQueuedPrompt(
        itemId: String,
        direction: NativePromptQueueMoveDirection,
        key: NativePromptSessionKey,
        cancelServerPrompt: (suspend (String) -> Unit)? = null,
        enqueueServerPrompt: (suspend (String) -> List<NativeQueuedPromptSummary>)? = null,
    ) {
        val (items, idx, dest, capturedGen) = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsPromptQueueMutation(isLocked = cur.isLocked)) {
                throw NativePromptQueueError.AppLocked
            }
            if (cur.isMutatingQueue) {
                throw NativePromptQueueError.Busy
            }
            val currentItems = cur.queuesBySession[key] ?: throw NativePromptQueueError.ItemNotFound
            val foundIdx = currentItems.indexOfFirst { it.id == itemId }
            if (foundIdx < 0) throw NativePromptQueueError.ItemNotFound
            if (!canMove(itemId = itemId, direction = direction, key = key)) {
                throw NativePromptQueueError.MutationUnsupported("That queued prompt cannot be moved.")
            }
            val targetIdx = if (direction == NativePromptQueueMoveDirection.UP) foundIdx - 1 else foundIdx + 1
            _state.value = cur.copy(lastQueueError = null)
            MoveSnapshot(currentItems, foundIdx, targetIdx, stateGeneration)
        }

        when (items[idx].origin) {
            NativeQueuedPromptOrigin.SessionLocalFollowUp -> synchronized(lock) {
                if (isLocked || stateGeneration != capturedGen) return@synchronized
                val cur = _state.value
                val mutable = cur.queuesBySession[key].orEmpty().toMutableList()
                if (idx in mutable.indices && dest in mutable.indices) {
                    val tmp = mutable[idx]
                    mutable[idx] = mutable[dest]
                    mutable[dest] = tmp
                    val nextQueues = cur.queuesBySession.toMutableMap()
                    nextQueues[key] = renumber(mutable)
                    _state.value = cur.copy(queuesBySession = nextQueues)
                }
            }

            NativeQueuedPromptOrigin.PlannerServer -> {
                if (cancelServerPrompt == null || enqueueServerPrompt == null) {
                    throw NativePromptQueueError.MutationUnsupported("Server queue actions are unavailable.")
                }
                val start = minOf(idx, dest)
                val reordered = items.toMutableList()
                val tmp = reordered[idx]
                reordered[idx] = reordered[dest]
                reordered[dest] = tmp
                val desiredSuffixTexts = reordered.subList(start, reordered.size).map { it.text }
                rewritePlannerServerSuffix(
                    originalItems = items,
                    startIndex = start,
                    desiredSuffixTexts = desiredSuffixTexts,
                    key = key,
                    capturedGen = capturedGen,
                    cancelServerPrompt = cancelServerPrompt,
                    enqueueServerPrompt = enqueueServerPrompt,
                )
            }

            is NativeQueuedPromptOrigin.SessionServer -> {
                throw NativePromptQueueError.MutationUnsupported(
                    "Directory-queued coding session prompts follow server FIFO order.",
                )
            }
        }
    }

    @Throws(NativePromptQueueError::class)
    suspend fun cancelQueuedPrompt(
        itemId: String,
        key: NativePromptSessionKey,
        cancelServerPrompt: (suspend (String) -> Unit)? = null,
    ) {
        val (item, capturedGen) = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsPromptQueueMutation(isLocked = cur.isLocked)) {
                throw NativePromptQueueError.AppLocked
            }
            if (cur.isMutatingQueue) {
                throw NativePromptQueueError.Busy
            }
            val currentItems = cur.queuesBySession[key] ?: throw NativePromptQueueError.ItemNotFound
            val found = currentItems.firstOrNull { it.id == itemId } ?: throw NativePromptQueueError.ItemNotFound
            _state.value = cur.copy(lastQueueError = null)
            found to stateGeneration
        }

        when (item.origin) {
            NativeQueuedPromptOrigin.SessionLocalFollowUp -> synchronized(lock) {
                if (isLocked || stateGeneration != capturedGen) return@synchronized
                val cur = _state.value
                val remaining = cur.queuesBySession[key].orEmpty().filterNot { it.id == itemId }
                val nextQueues = cur.queuesBySession.toMutableMap()
                if (remaining.isEmpty()) {
                    nextQueues.remove(key)
                } else {
                    nextQueues[key] = renumber(remaining)
                }
                _state.value = cur.copy(queuesBySession = nextQueues)
            }

            NativeQueuedPromptOrigin.PlannerServer,
            is NativeQueuedPromptOrigin.SessionServer,
            -> {
                if (cancelServerPrompt == null) {
                    throw NativePromptQueueError.MutationUnsupported("Server cancel action is unavailable.")
                }
                currentCoroutineContext().ensureActive()
                withContext(NonCancellable) {
                    setMutatingLocked(true, capturedGen)
                    try {
                        if (isWipedOrStale(capturedGen)) return@withContext
                        cancelServerPrompt(item.id)
                        if (isWipedOrStale(capturedGen)) return@withContext
                        applySessionPromptReleased(promptId = item.id, key = key)
                    } finally {
                        setMutatingLocked(false, capturedGen)
                    }
                }
            }
        }
    }

    fun setQueueError(message: String?) = synchronized(lock) {
        val cur = _state.value
        if (cur.isLocked) return@synchronized
        _state.value = cur.copy(lastQueueError = message)
    }

    private suspend fun rewritePlannerServerSuffix(
        originalItems: List<NativeQueuedPromptItem>,
        startIndex: Int,
        desiredSuffixTexts: List<String>,
        key: NativePromptSessionKey,
        capturedGen: Long,
        cancelServerPrompt: suspend (String) -> Unit,
        enqueueServerPrompt: suspend (String) -> List<NativeQueuedPromptSummary>,
    ) {
        currentCoroutineContext().ensureActive()
        // Shield the entire cancel -> re-queue -> restore transaction from caller cancellation
        // (e.g., navigating away from NativeChatScreen or App Lock disposing the screen) so
        // in-flight deletes finish and either complete cleanly or restore on the server.
        withContext(NonCancellable) {
            setMutatingLocked(true, capturedGen)
            try {
                if (isWipedOrStale(capturedGen)) return@withContext
                val originalSuffix = originalItems.subList(startIndex, originalItems.size)
                val cancelledEntries = ArrayList<NativeQueuedPromptItem>()

                // Cancel tail-to-head so rolling back `cancelledEntries.reversed()` restores FIFO order.
                for (entry in originalSuffix.asReversed()) {
                    if (isWipedOrStale(capturedGen)) {
                        if (shouldRestoreServerOnAppLock() && cancelledEntries.isNotEmpty()) {
                            bestEffortServerRestoreWhileLocked(
                                cancelledEntries.asReversed().map { it.text },
                                enqueueServerPrompt,
                            )
                        }
                        return@withContext
                    }
                    try {
                        cancelServerPrompt(entry.id)
                        cancelledEntries.add(entry)
                    } catch (cancelError: Throwable) {
                        if (isWipedOrStale(capturedGen)) {
                            if (shouldRestoreServerOnAppLock() && cancelledEntries.isNotEmpty()) {
                                bestEffortServerRestoreWhileLocked(
                                    cancelledEntries.asReversed().map { it.text },
                                    enqueueServerPrompt,
                                )
                            }
                            return@withContext
                        }
                        val toRestore = cancelledEntries.asReversed().map { it.text }
                        val cancelledIds = cancelledEntries.map { it.id }.toSet()
                        rollbackOrPreserveDraft(
                            textsToRestore = toRestore,
                            fallbackRemainingItems = originalItems.filterNot { it.id in cancelledIds },
                            key = key,
                            capturedGen = capturedGen,
                            enqueueServerPrompt = enqueueServerPrompt,
                        )
                        if (!isWipedOrStale(capturedGen)) {
                            setQueueError(cancelError.message ?: "Failed to update queued prompt.")
                        }
                        throw cancelError
                    }
                }

                var latestSnapshot: List<NativeQueuedPromptSummary>? = null
                var enqueuedCount = 0

                for ((idx, text) in desiredSuffixTexts.withIndex()) {
                    if (isWipedOrStale(capturedGen)) {
                        if (shouldRestoreServerOnAppLock()) {
                            val serverRestoreTexts = if (enqueuedCount == 0) {
                                originalSuffix.map { it.text }
                            } else {
                                desiredSuffixTexts.subList(enqueuedCount, desiredSuffixTexts.size)
                            }
                            bestEffortServerRestoreWhileLocked(serverRestoreTexts, enqueueServerPrompt)
                        }
                        return@withContext
                    }
                    try {
                        latestSnapshot = enqueueServerPrompt(text)
                        enqueuedCount = idx + 1
                    } catch (enqueueError: Throwable) {
                        if (isWipedOrStale(capturedGen)) {
                            if (shouldRestoreServerOnAppLock()) {
                                val serverRestoreTexts = if (enqueuedCount == 0) {
                                    originalSuffix.map { it.text }
                                } else {
                                    desiredSuffixTexts.subList(enqueuedCount, desiredSuffixTexts.size)
                                }
                                bestEffortServerRestoreWhileLocked(serverRestoreTexts, enqueueServerPrompt)
                            }
                            return@withContext
                        }
                        val textsToRestore = if (enqueuedCount == 0) {
                            originalSuffix.map { it.text }
                        } else {
                            desiredSuffixTexts.subList(enqueuedCount, desiredSuffixTexts.size)
                        }
                        val fallbackItems = if (latestSnapshot != null) {
                            latestSnapshot.mapIndexed { offset, summary ->
                                NativeQueuedPromptItem(
                                    id = summary.id,
                                    text = summary.text,
                                    position = offset + 1,
                                    hasImage = summary.hasImage,
                                    attachmentNames = summary.attachmentNames,
                                    createdAtMs = summary.createdAtMs,
                                    origin = NativeQueuedPromptOrigin.PlannerServer,
                                )
                            }
                        } else {
                            originalItems.subList(0, startIndex)
                        }
                        rollbackOrPreserveDraft(
                            textsToRestore = textsToRestore,
                            fallbackRemainingItems = fallbackItems,
                            key = key,
                            capturedGen = capturedGen,
                            enqueueServerPrompt = enqueueServerPrompt,
                        )
                        if (!isWipedOrStale(capturedGen)) {
                            setQueueError(enqueueError.message ?: "Failed to re-queue prompt.")
                        }
                        throw enqueueError
                    }
                }

                if (isWipedOrStale(capturedGen)) return@withContext
                if (latestSnapshot != null) {
                    applyPlannerQueueSnapshot(latestSnapshot, key)
                }
            } finally {
                setMutatingLocked(false, capturedGen)
            }
        }
    }

    private suspend fun bestEffortServerRestoreWhileLocked(
        texts: List<String>,
        enqueueServerPrompt: suspend (String) -> List<NativeQueuedPromptSummary>,
    ) {
        // Never write into draftsBySession, queuesBySession, or lastQueueError so
        // zero prompt text is retained in local memory after App Lock.
        for (text in texts) {
            runCatching { enqueueServerPrompt(text) }
        }
    }

    private suspend fun rollbackOrPreserveDraft(
        textsToRestore: List<String>,
        fallbackRemainingItems: List<NativeQueuedPromptItem>,
        key: NativePromptSessionKey,
        capturedGen: Long,
        enqueueServerPrompt: suspend (String) -> List<NativeQueuedPromptSummary>,
    ) {
        var restoredSnapshot: List<NativeQueuedPromptSummary>? = null
        val unrestoredTexts = ArrayList<String>()

        for ((idx, text) in textsToRestore.withIndex()) {
            if (isWipedOrStale(capturedGen)) {
                if (shouldRestoreServerOnAppLock()) {
                    bestEffortServerRestoreWhileLocked(
                        textsToRestore.subList(idx, textsToRestore.size),
                        enqueueServerPrompt,
                    )
                }
                return
            }
            try {
                restoredSnapshot = enqueueServerPrompt(text)
            } catch (_: Throwable) {
                unrestoredTexts.add(text)
            }
        }

        if (isWipedOrStale(capturedGen)) return
        if (restoredSnapshot != null) {
            applyPlannerQueueSnapshot(restoredSnapshot, key)
        } else {
            synchronized(lock) {
                if (isLocked || stateGeneration != capturedGen) return@synchronized
                val cur = _state.value
                val nextQueues = cur.queuesBySession.toMutableMap()
                if (fallbackRemainingItems.isEmpty()) {
                    nextQueues.remove(key)
                } else {
                    nextQueues[key] = renumber(fallbackRemainingItems)
                }
                _state.value = cur.copy(queuesBySession = nextQueues)
            }
        }
        if (unrestoredTexts.isNotEmpty()) {
            preserveUnrestoredTextsAsDraft(unrestoredTexts, key)
        }
    }

    private fun preserveUnrestoredTextsAsDraft(
        texts: List<String>,
        key: NativePromptSessionKey,
    ) = synchronized(lock) {
        val cur = _state.value
        if (!AppLockPolicy.allowsPromptQueueMutation(isLocked = cur.isLocked)) return@synchronized
        val nonEmpty = texts.map { it.trim() }.filter { it.isNotEmpty() }
        if (nonEmpty.isEmpty()) return@synchronized
        val recovered = nonEmpty.joinToString("\n\n")
        val existing = cur.draftsBySession[key]?.text?.trim().orEmpty()
        val combined = when {
            existing.isEmpty() -> recovered
            existing == recovered -> existing
            else -> "$existing\n\n$recovered"
        }
        saveDraft(combined, key)
    }

    private fun setMutatingLocked(mutating: Boolean, capturedGen: Long) = synchronized(lock) {
        if (stateGeneration == capturedGen) {
            _state.value = _state.value.copy(isMutatingQueue = mutating)
        }
    }

    private fun isWipedOrStale(capturedGen: Long): Boolean = synchronized(lock) {
        _state.value.isLocked || stateGeneration != capturedGen
    }

    private fun shouldRestoreServerOnAppLock(): Boolean = synchronized(lock) {
        lastWipeReason == WipeReason.APP_LOCK
    }

    private fun renumber(items: List<NativeQueuedPromptItem>): List<NativeQueuedPromptItem> =
        items.mapIndexed { idx, item -> item.copy(position = idx + 1) }

    private data class MoveSnapshot(
        val items: List<NativeQueuedPromptItem>,
        val idx: Int,
        val dest: Int,
        val generation: Long,
    )
}
