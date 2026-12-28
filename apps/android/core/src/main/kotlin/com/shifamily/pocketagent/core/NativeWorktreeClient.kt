package com.shifamily.pocketagent.core

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.io.IOException
import java.util.Locale
import java.util.UUID
import kotlin.math.max

// ---- Native Git Worktree Manager Models, Client & Store (PA-413, mirroring iOS PA-401) ----

sealed class NativeWorktreeError(val userMessage: String) : IOException(userMessage) {
    data object AppLocked : NativeWorktreeError("Unlock PocketAgent to manage git worktrees.")
    data object NotConfigured : NativeWorktreeError("No PocketAgent server is configured.")
    data object Unauthorized : NativeWorktreeError("Sign in required to manage git worktrees.")
    data object CrossOriginRedirectRefused :
        NativeWorktreeError("Refused an unexpected cross-origin redirect from the server.")

    data class InvalidRequest(val detail: String) :
        NativeWorktreeError(detail.ifBlank { "Invalid worktree request." })

    data class BranchExists(val detail: String) :
        NativeWorktreeError(detail.ifBlank { "A branch with that name already exists." })

    data class WorktreeBusy(val detail: String) :
        NativeWorktreeError(detail.ifBlank { "Stop live sessions running in this worktree before deleting it." })

    data class WorktreeHasPinned(val detail: String) :
        NativeWorktreeError(detail.ifBlank { "Unpin items in this worktree before deleting it." })

    data class WorktreeDirty(val detail: String) :
        NativeWorktreeError(detail.ifBlank { "Worktree has uncommitted changes. Commit or discard them first." })

    data class WorktreeUnmerged(val detail: String) :
        NativeWorktreeError(detail.ifBlank { "Branch has unmerged commits. Merge or delete it manually first." })

    data class NotAWorktree(val detail: String) :
        NativeWorktreeError(detail.ifBlank { "Only linked git worktrees can be deleted here." })

    data class NotAGitRepo(val detail: String) :
        NativeWorktreeError(detail.ifBlank { "Selected directory is not a git repository." })

    data class StaleTarget(val detail: String) :
        NativeWorktreeError(detail.ifBlank { "Worktree state changed. Refresh and confirm again." })

    data class ServerError(val statusCode: Int, val code: String? = null, val detail: String = "") :
        NativeWorktreeError(detail.ifBlank { "Server returned HTTP $statusCode." })

    data class NetworkError(val detail: String = "") :
        NativeWorktreeError(detail.ifBlank { "Could not reach your PocketAgent server." })

    data class DecodingError(val detail: String = "") :
        NativeWorktreeError(detail.ifBlank { "Unexpected server response format." })
}

/** Working-tree git status surfaced per repository / linked worktree row. */
enum class WorktreeGitStatus(val wireValue: String, val displayLabel: String) {
    CLEAN("clean", "Clean"),
    DIRTY("dirty", "Dirty"),
    UNPUSHED("unpushed", "Unpushed"),
    UNKNOWN("unknown", "Unknown");

    companion object {
        fun fromWire(raw: String?): WorktreeGitStatus = when (raw?.trim()?.lowercase(Locale.US)) {
            "clean" -> CLEAN
            "dirty" -> DIRTY
            "unpushed" -> UNPUSHED
            else -> UNKNOWN
        }
    }
}

/**
 * Live or mid-turn session occupying a working tree, respecting PocketAgent's
 * one-agent-per-working-tree invariant.
 */
data class WorktreeOccupantInfo(
    val id: String,
    val sessionId: String? = null,
    val title: String,
    val agentDisplayName: String,
    val isLive: Boolean,
    val isBusy: Boolean = false,
    val isSubagent: Boolean = false,
    val awaitingApproval: Boolean = false,
    val isPinned: Boolean = false,
    val transport: FleetSessionTransport? = null,
)

/** Represents either the main repository checkout or a linked `.worktrees/<name>` worktree. */
data class WorktreeEntryItem(
    val cwd: String,
    val name: String,
    val workspaceLabel: String,
    val mainRepoCwd: String,
    val hostId: String? = null,
    val isMainCheckout: Boolean,
    val gitBranch: String? = null,
    val gitCommit: String? = null,
    val gitStatus: WorktreeGitStatus = WorktreeGitStatus.UNKNOWN,
    val aheadCount: Int? = null,
    val behindCount: Int? = null,
    val dirtyFileCount: Int? = null,
    val isDeletedOnDisk: Boolean = false,
    val liveOccupants: List<WorktreeOccupantInfo> = emptyList(),
    val queuedCount: Int = 0,
    val hasPinnedItems: Boolean = false,
) {
    val id: String = "${hostId ?: "local"}:$cwd"
    val safeQueuedCount: Int = max(0, queuedCount)

    val isDirty: Boolean
        get() = gitStatus == WorktreeGitStatus.DIRTY || (dirtyFileCount ?: 0) > 0

    val isOccupied: Boolean
        get() = liveOccupants.isNotEmpty()

    val hasBusyAgent: Boolean
        get() = liveOccupants.any { it.isBusy }

    val displayBranchName: String
        get() = gitBranch?.trim()?.ifEmpty { null } ?: "(detached HEAD)"

    /** Formatted ahead/behind summary strictly when numeric counts are reported (never duplicates `Unpushed`). */
    val aheadBehindLabel: String?
        get() {
            val parts = ArrayList<String>(2)
            if (aheadCount != null && aheadCount > 0) parts.add("↑$aheadCount")
            if (behindCount != null && behindCount > 0) parts.add("↓$behindCount")
            return if (parts.isNotEmpty()) parts.joinToString(" ") else null
        }

    /** Deletion eligibility respecting main-checkout safety, live occupancy, and pins. */
    val canDeleteLocally: Boolean
        get() = !isMainCheckout && !isOccupied && !hasPinnedItems

    val deleteBlockedReason: String?
        get() = when {
            isMainCheckout -> "Main checkout cannot be deleted as a worktree."
            isOccupied -> "Occupied by ${liveOccupants.size} live session${if (liveOccupants.size == 1) "" else "s"}. Stop active sessions first."
            hasPinnedItems -> "Unpin items in this worktree before deleting it."
            else -> null
        }

    /** Explicit destructive warning text rendered inside the local worktree deletion confirmation dialog. */
    val destructiveDeleteConfirmationMessage: String
        get() {
            val lines = ArrayList<String>(3)
            lines.add("Removes linked worktree at $workspaceLabel and deletes local branch \"$displayBranchName\".")
            if (isDirty) {
                if (dirtyFileCount != null && dirtyFileCount > 0) {
                    lines.add("WARNING: This worktree has $dirtyFileCount uncommitted change(s). Uncommitted changes block deletion on the server until committed or discarded.")
                } else {
                    lines.add("WARNING: This worktree has uncommitted changes (dirty working tree). Commit or discard changes before deleting.")
                }
            }
            val ab = aheadBehindLabel
            if (ab != null) {
                lines.add("Branch status: $ab. Unmerged commits are refused by safe git branch deletion.")
            } else if (gitStatus == WorktreeGitStatus.UNPUSHED) {
                lines.add("Branch has unpushed commits. Unmerged commits are refused by safe git branch deletion.")
            }
            return lines.joinToString("\n\n")
        }
}

/** A git repository workspace grouping its main checkout and all linked worktrees. */
data class WorktreeRepositoryGroup(
    val mainCheckout: WorktreeEntryItem,
    val worktrees: List<WorktreeEntryItem>,
) {
    val id: String = mainCheckout.id

    val allEntries: List<WorktreeEntryItem>
        get() = listOf(mainCheckout) + worktrees

    val totalLiveOccupants: Int
        get() = allEntries.sumOf { it.liveOccupants.size }
}

/** Snapshot loaded from `GET [/h/<hostId>]/api/workspaces` + `GET [/h/<hostId>]/api/projects`. */
data class WorktreeInventorySnapshot(
    val hostId: String?,
    val repositories: List<WorktreeRepositoryGroup>,
    val loadedAtEpochMs: Long = System.currentTimeMillis(),
)

/** Validated `POST [/h/<hostId>]/api/projects/worktree` body. */
data class ValidatedWorktreeCreateRequest(
    val cwd: String,
    val branchMode: String,
    val branchName: String? = null,
) {
    fun toJsonString(): String = Json.encodeToString(
        buildJsonObject {
            put("cwd", cwd)
            put("branchMode", branchMode)
            branchName?.let { put("branchName", it) }
        },
    )
}

/** Validated `POST [/h/<hostId>]/api/projects/worktree/delete` body. */
data class ValidatedWorktreeDeleteRequest(
    val cwd: String,
) {
    fun toJsonString(): String = Json.encodeToString(
        buildJsonObject {
            put("cwd", cwd)
        },
    )
}

/** Validated `POST [/h/<hostId>]/api/projects/worktree/delete-remote` body. */
data class ValidatedDeleteRemoteBranchRequest(
    val cwd: String,
    val remoteName: String,
    val remoteBranch: String,
) {
    fun toJsonString(): String = Json.encodeToString(
        buildJsonObject {
            put("cwd", cwd)
            put("remoteName", remoteName)
            put("remoteBranch", remoteBranch)
        },
    )
}

/** Created worktree response (`201`). */
@Serializable
data class WorktreeCreateResult(
    val cwd: String,
    val branch: String,
)

/**
 * Remote-tracking branch metadata returned by `POST /api/projects/worktree/delete`
 * when a follow-up explicit remote deletion prompt may be offered to the user.
 */
@Serializable
data class WorktreeRemoteBranchRef(
    val remoteName: String,
    val remoteBranch: String,
) {
    val qualifiedDisplayName: String
        get() = "$remoteName/$remoteBranch"
}

/** Decoded response from `POST /api/projects/worktree/delete`. */
@Serializable
data class WorktreeDeleteResult(
    val ok: Boolean = true,
    val branch: String,
    val mainCwd: String,
    val remote: WorktreeRemoteBranchRef? = null,
)

/**
 * Pending follow-up prompt offered strictly AFTER local worktree deletion succeeds and the
 * server returns a non-null `remote` ref. Never auto-confirmed; bound to `(profileId, hostId)`.
 */
data class PendingRemoteBranchDeletionOffer(
    val id: String = UUID.randomUUID().toString(),
    val profileId: String,
    val hostId: String?,
    val mainCwd: String,
    val localBranch: String,
    val remote: WorktreeRemoteBranchRef,
)

/** Result of creating a worktree and optionally launching a session inside it in one flow. */
data class WorktreeCreateAndLaunchResult(
    val worktree: WorktreeCreateResult,
    val launchedSession: NativeSessionLaunchResult? = null,
)

/**
 * Strictly in-memory retry target recorded when `POST /api/projects/worktree` succeeded
 * but the follow-up `POST /api/sessions` launch failed, so retrying launches directly into
 * the already-created worktree instead of failing with `branch_exists`.
 */
data class PendingWorktreeLaunchRetry(
    val profileId: String,
    val hostId: String?,
    val projectCwd: String,
    val worktree: WorktreeCreateResult,
)

/** Request to open `NativeWorktreeManagerScreen`. */
data class WorktreeManagerOpenRequest(
    val id: String = UUID.randomUUID().toString(),
    val hostId: String? = null,
    val focusedProjectCwd: String? = null,
)

// ---- Strict Request Validator ----

object WorktreeRequestValidator {
    const val MAX_PATH_LENGTH: Int = 4096
    const val MAX_BRANCH_NAME_LENGTH: Int = 200
    const val MAX_REMOTE_NAME_LENGTH: Int = 200
    private val FORBIDDEN_BRANCH_CHARS = setOf('~', '^', ':', '?', '*', '[', '\\')

    private fun hasControlOrNul(value: String): Boolean =
        value.any { ch -> ch == '\u0000' || Character.isISOControl(ch) }

    /** Validates a `POST /api/projects/worktree` payload before any network call. */
    @Throws(NativeWorktreeError::class)
    fun validateCreate(
        cwd: String,
        branchMode: NativeLaunchBranchMode,
        branchName: String?,
    ): ValidatedWorktreeCreateRequest {
        val trimmedCwd = cwd.trim()
        if (trimmedCwd.isEmpty() ||
            trimmedCwd.length > MAX_PATH_LENGTH ||
            hasControlOrNul(trimmedCwd)
        ) {
            throw NativeWorktreeError.InvalidRequest("Choose a valid git repository path.")
        }

        return when (branchMode) {
            NativeLaunchBranchMode.CURRENT -> ValidatedWorktreeCreateRequest(
                cwd = trimmedCwd,
                branchMode = NativeLaunchBranchMode.CURRENT.wireValue,
                branchName = null,
            )

            NativeLaunchBranchMode.NEW -> {
                val trimmedBranch = branchName.orEmpty().trim()
                validateGitBranchName(trimmedBranch)
                ValidatedWorktreeCreateRequest(
                    cwd = trimmedCwd,
                    branchMode = NativeLaunchBranchMode.NEW.wireValue,
                    branchName = trimmedBranch,
                )
            }
        }
    }

    /** Validates a branch name against git's `check-ref-format` rules. */
    @Throws(NativeWorktreeError::class)
    fun validateGitBranchName(raw: String) {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) {
            throw NativeWorktreeError.InvalidRequest("Enter a branch name.")
        }
        if (trimmed.length > MAX_BRANCH_NAME_LENGTH) {
            throw NativeWorktreeError.InvalidRequest(
                "Branch name must be $MAX_BRANCH_NAME_LENGTH characters or fewer.",
            )
        }
        val invalid = trimmed == "@" ||
            trimmed == "HEAD" ||
            trimmed.startsWith("-") ||
            trimmed.startsWith("/") ||
            trimmed.endsWith("/") ||
            trimmed.startsWith(".") ||
            trimmed.endsWith(".") ||
            trimmed.endsWith(".lock") ||
            trimmed.contains("..") ||
            trimmed.contains("//") ||
            trimmed.contains("@{") ||
            trimmed.contains("/.") ||
            trimmed.contains(".lock/") ||
            trimmed.any { it.isWhitespace() || Character.isISOControl(it) || it in FORBIDDEN_BRANCH_CHARS }
        if (invalid) {
            throw NativeWorktreeError.InvalidRequest(
                "Invalid git branch name. Avoid spaces, '..', '~', '^', ':', '?', '*', '[', '\\', leading '-', or trailing '.lock'.",
            )
        }
    }

    /**
     * Validates local worktree deletion before sending `POST /api/projects/worktree/delete`.
     * Requires explicit confirmation matching the exact target branch name and refuses main
     * checkouts, occupied working trees, or pinned items.
     */
    @Throws(NativeWorktreeError::class)
    fun validateDelete(
        entry: WorktreeEntryItem,
        confirmedBranchName: String,
    ): ValidatedWorktreeDeleteRequest {
        if (entry.isMainCheckout) {
            throw NativeWorktreeError.NotAWorktree("Main repository checkout cannot be deleted as a worktree.")
        }
        if (entry.isOccupied) {
            throw NativeWorktreeError.WorktreeBusy("Stop sessions running in this worktree before deleting it.")
        }
        if (entry.hasPinnedItems) {
            throw NativeWorktreeError.WorktreeHasPinned("Unpin items in this worktree before deleting it.")
        }
        val expectedBranch = entry.displayBranchName
        if (confirmedBranchName.trim() != expectedBranch) {
            throw NativeWorktreeError.InvalidRequest(
                "Explicit confirmation for branch \"$expectedBranch\" is required before deleting this worktree.",
            )
        }
        val trimmedCwd = entry.cwd.trim()
        if (trimmedCwd.isEmpty() ||
            trimmedCwd.length > MAX_PATH_LENGTH ||
            hasControlOrNul(trimmedCwd)
        ) {
            throw NativeWorktreeError.InvalidRequest("Invalid worktree path.")
        }
        return ValidatedWorktreeDeleteRequest(cwd = trimmedCwd)
    }

    /** Validates follow-up remote branch deletion (`POST /api/projects/worktree/delete-remote`). */
    @Throws(NativeWorktreeError::class)
    fun validateDeleteRemote(
        mainCwd: String,
        remote: WorktreeRemoteBranchRef,
        confirmedQualifiedName: String,
    ): ValidatedDeleteRemoteBranchRequest {
        val trimmedCwd = mainCwd.trim()
        val trimmedRemote = remote.remoteName.trim()
        val trimmedBranch = remote.remoteBranch.trim()
        if (trimmedCwd.isEmpty() ||
            trimmedCwd.length > MAX_PATH_LENGTH ||
            hasControlOrNul(trimmedCwd)
        ) {
            throw NativeWorktreeError.InvalidRequest("Invalid main repository path.")
        }
        val invalidRemote = trimmedRemote.isEmpty() ||
            trimmedRemote.length > MAX_REMOTE_NAME_LENGTH ||
            trimmedRemote.contains("/") ||
            trimmedRemote.startsWith("-") ||
            trimmedRemote.any { it.isWhitespace() || Character.isISOControl(it) }
        if (invalidRemote) {
            throw NativeWorktreeError.InvalidRequest("Invalid remote name.")
        }
        validateGitBranchName(trimmedBranch)
        if (confirmedQualifiedName.trim() != remote.qualifiedDisplayName) {
            throw NativeWorktreeError.InvalidRequest(
                "Explicit confirmation for remote branch \"${remote.qualifiedDisplayName}\" is required.",
            )
        }
        return ValidatedDeleteRemoteBranchRequest(
            cwd = trimmedCwd,
            remoteName = trimmedRemote,
            remoteBranch = trimmedBranch,
        )
    }
}

// ---- Pure Request Builders (Origin-Scoped & Hub `/h/<hostId>/` Prefixed) ----

object NativeWorktreeRequestBuilder {
    fun workspacesRequest(
        baseUrlString: String,
        hostId: String?,
        cookieHeader: String,
    ): HttpRequest? {
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        return makeGet(baseUrlString, "$prefix/api/workspaces", cookieHeader)
    }

    fun projectsRequest(
        baseUrlString: String,
        hostId: String?,
        cookieHeader: String,
    ): HttpRequest? {
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        return makeGet(baseUrlString, "$prefix/api/projects", cookieHeader)
    }

    fun createWorktreeRequest(
        baseUrlString: String,
        hostId: String?,
        payload: ValidatedWorktreeCreateRequest,
        cookieHeader: String,
    ): HttpRequest? {
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        return makeJsonPost(baseUrlString, "$prefix/api/projects/worktree", payload.toJsonString(), cookieHeader)
    }

    fun deleteWorktreeRequest(
        baseUrlString: String,
        hostId: String?,
        payload: ValidatedWorktreeDeleteRequest,
        cookieHeader: String,
    ): HttpRequest? {
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        return makeJsonPost(baseUrlString, "$prefix/api/projects/worktree/delete", payload.toJsonString(), cookieHeader)
    }

    fun deleteRemoteBranchRequest(
        baseUrlString: String,
        hostId: String?,
        payload: ValidatedDeleteRemoteBranchRequest,
        cookieHeader: String,
    ): HttpRequest? {
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        return makeJsonPost(
            baseUrlString,
            "$prefix/api/projects/worktree/delete-remote",
            payload.toJsonString(),
            cookieHeader,
        )
    }

    private fun makeGet(baseUrlString: String, path: String, cookieHeader: String): HttpRequest? {
        val normalized = try {
            ServerURLNormalizer.normalize(baseUrlString)
        } catch (_: Exception) {
            return null
        }
        val guard = OriginGuard.fromUrlString(normalized) ?: return null
        val fullUrl = "$normalized$path"
        if (!guard.isAllowed(fullUrl, isMainFrame = true)) return null
        return HttpRequest(
            url = fullUrl,
            method = "GET",
            headers = mapOf(
                "Accept" to "application/json",
                "Cookie" to cookieHeader,
            ),
        )
    }

    private fun makeJsonPost(
        baseUrlString: String,
        path: String,
        bodyJson: String,
        cookieHeader: String,
    ): HttpRequest? {
        val normalized = try {
            ServerURLNormalizer.normalize(baseUrlString)
        } catch (_: Exception) {
            return null
        }
        val guard = OriginGuard.fromUrlString(normalized) ?: return null
        val origin = Origin.fromUrlString(normalized) ?: return null
        val fullUrl = "$normalized$path"
        if (!guard.isAllowed(fullUrl, isMainFrame = true)) return null
        return HttpRequest(
            url = fullUrl,
            method = "POST",
            headers = mapOf(
                "Content-Type" to "application/json; charset=utf-8",
                "Accept" to "application/json",
                "Origin" to origin.serialized,
                "Cookie" to cookieHeader,
            ),
            body = bodyJson.toByteArray(Charsets.UTF_8),
        )
    }
}

// ---- Service Contract & Authenticated Client ----

interface NativeWorktreeService {
    suspend fun fetchInventory(
        profile: ServerProfile,
        hostId: String?,
    ): WorktreeInventorySnapshot

    suspend fun createWorktree(
        profile: ServerProfile,
        hostId: String?,
        request: ValidatedWorktreeCreateRequest,
    ): WorktreeCreateResult

    suspend fun deleteWorktree(
        profile: ServerProfile,
        hostId: String?,
        request: ValidatedWorktreeDeleteRequest,
    ): WorktreeDeleteResult

    suspend fun deleteRemoteBranch(
        profile: ServerProfile,
        hostId: String?,
        request: ValidatedDeleteRemoteBranchRequest,
    )
}

@Serializable
private data class WorktreeWorkspacesResponseDto(
    val workspaces: List<EntryDto>,
) {
    @Serializable
    data class EntryDto(
        val path: String,
        val name: String,
        val isRoot: Boolean? = null,
        val isGitRepo: Boolean? = null,
    )
}

@Serializable
private data class WorktreeProjectsResponseDto(
    val projects: List<ProjectDto>,
) {
    @Serializable
    data class ChatDto(
        val id: String,
        val sessionId: String? = null,
        val title: String? = null,
        val agent: String? = null,
        val agentDisplayName: String? = null,
        val transport: String? = null,
        val live: Boolean? = null,
        val busySince: Double? = null,
        val awaitingApproval: Boolean? = null,
        val pinned: Boolean? = null,
    )

    @Serializable
    data class QueuedDto(
        val id: String? = null,
    )

    @Serializable
    data class ProjectDto(
        val cwd: String,
        val name: String,
        val workspaceLabel: String? = null,
        val isGitRepo: Boolean? = null,
        val gitBranch: String? = null,
        val gitStatus: String? = null,
        val gitCommit: String? = null,
        val gitAhead: Int? = null,
        val gitBehind: Int? = null,
        val dirtyFilesCount: Int? = null,
        val hidden: Boolean? = null,
        val isDeleted: Boolean? = null,
        val chats: List<ChatDto>? = null,
        val subagents: List<ChatDto>? = null,
        val queued: List<QueuedDto>? = null,
        val worktrees: List<ProjectDto>? = null,
    )
}

@Serializable
private data class WorktreeErrorEnvelopeDto(
    val error: ErrorBody? = null,
) {
    @Serializable
    data class ErrorBody(
        val code: String? = null,
        val message: String? = null,
    )
}

/**
 * Origin-scoped, cookie-authenticated Git Worktree Manager client backed by existing
 * `/api/workspaces`, `/api/projects`, and `/api/projects/worktree*` endpoints via
 * [OriginGuard] + [SameOriginRedirectPolicy] (`PA-413`, mirroring iOS PA-401).
 */
class NativeWorktreeClient(
    private val transport: HeadlessHttpTransport,
    private val cookieHeaderProvider: (Origin) -> String?,
    private val clockMs: () -> Long = { System.currentTimeMillis() },
) : NativeWorktreeService {

    override suspend fun fetchInventory(
        profile: ServerProfile,
        hostId: String?,
    ): WorktreeInventorySnapshot = coroutineScope {
        val (normalized, originGuard, cookieHeader) = authenticatedContext(profile)
        val normalizedHost = hostId?.trim()?.ifEmpty { null }

        val workspacesDeferred = async {
            fetchRequired<WorktreeWorkspacesResponseDto>(
                request = NativeWorktreeRequestBuilder.workspacesRequest(normalized, normalizedHost, cookieHeader),
                originGuard = originGuard,
                label = "workspaces list",
            )
        }
        val projectsDeferred = async {
            fetchRequired<WorktreeProjectsResponseDto>(
                request = NativeWorktreeRequestBuilder.projectsRequest(normalized, normalizedHost, cookieHeader),
                originGuard = originGuard,
                label = "git projects list",
            )
        }

        val workspacesDto = workspacesDeferred.await()
        val projectsDto = projectsDeferred.await()

        WorktreeInventorySnapshot(
            hostId = normalizedHost,
            repositories = buildRepositoryGroups(
                workspaces = workspacesDto.workspaces,
                projects = projectsDto.projects,
                hostId = normalizedHost,
            ),
            loadedAtEpochMs = clockMs(),
        )
    }

    override suspend fun createWorktree(
        profile: ServerProfile,
        hostId: String?,
        request: ValidatedWorktreeCreateRequest,
    ): WorktreeCreateResult {
        val (normalized, originGuard, cookieHeader) = authenticatedContext(profile)
        val req = NativeWorktreeRequestBuilder.createWorktreeRequest(
            normalized,
            hostId?.trim()?.ifEmpty { null },
            request,
            cookieHeader,
        ) ?: throw NativeWorktreeError.NotConfigured
        val resp = perform(req, originGuard)
        return try {
            json.decodeFromString(WorktreeCreateResult.serializer(), resp.body.toString(Charsets.UTF_8))
        } catch (_: Exception) {
            throw NativeWorktreeError.DecodingError("Could not decode created worktree response.")
        }
    }

    override suspend fun deleteWorktree(
        profile: ServerProfile,
        hostId: String?,
        request: ValidatedWorktreeDeleteRequest,
    ): WorktreeDeleteResult {
        val (normalized, originGuard, cookieHeader) = authenticatedContext(profile)
        val req = NativeWorktreeRequestBuilder.deleteWorktreeRequest(
            normalized,
            hostId?.trim()?.ifEmpty { null },
            request,
            cookieHeader,
        ) ?: throw NativeWorktreeError.NotConfigured
        val resp = perform(req, originGuard)
        return try {
            json.decodeFromString(WorktreeDeleteResult.serializer(), resp.body.toString(Charsets.UTF_8))
        } catch (_: Exception) {
            throw NativeWorktreeError.DecodingError("Could not decode worktree delete response.")
        }
    }

    override suspend fun deleteRemoteBranch(
        profile: ServerProfile,
        hostId: String?,
        request: ValidatedDeleteRemoteBranchRequest,
    ) {
        val (normalized, originGuard, cookieHeader) = authenticatedContext(profile)
        val req = NativeWorktreeRequestBuilder.deleteRemoteBranchRequest(
            normalized,
            hostId?.trim()?.ifEmpty { null },
            request,
            cookieHeader,
        ) ?: throw NativeWorktreeError.NotConfigured
        perform(req, originGuard)
    }

    private fun authenticatedContext(profile: ServerProfile): Triple<String, OriginGuard, String> {
        val normalized = try {
            ServerURLNormalizer.normalize(profile.urlString)
        } catch (_: Exception) {
            throw NativeWorktreeError.NotConfigured
        }
        val originGuard = OriginGuard.fromUrlString(normalized) ?: throw NativeWorktreeError.NotConfigured
        val cookieHeader = cookieHeaderProvider(originGuard.allowedOrigin)?.trim()
        if (cookieHeader.isNullOrEmpty()) {
            throw NativeWorktreeError.Unauthorized
        }
        return Triple(normalized, originGuard, cookieHeader)
    }

    private suspend inline fun <reified T> fetchRequired(
        request: HttpRequest?,
        originGuard: OriginGuard,
        label: String,
    ): T {
        if (request == null) throw NativeWorktreeError.NotConfigured
        val resp = perform(request, originGuard)
        return try {
            json.decodeFromString<T>(resp.body.toString(Charsets.UTF_8))
        } catch (_: Exception) {
            throw NativeWorktreeError.DecodingError("Could not decode $label from the server.")
        }
    }

    private suspend fun perform(request: HttpRequest, originGuard: OriginGuard): HttpResponse {
        val resp = try {
            transport.execute(request, originGuard)
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: HeadlessClientError) {
            throw when (err) {
                HeadlessClientError.CrossOriginRedirectRefused -> NativeWorktreeError.CrossOriginRedirectRefused
                HeadlessClientError.SignedOut -> NativeWorktreeError.Unauthorized
                else -> NativeWorktreeError.NetworkError(err.userMessage)
            }
        } catch (_: SameOriginRedirectException) {
            throw NativeWorktreeError.CrossOriginRedirectRefused
        } catch (err: Exception) {
            throw NativeWorktreeError.NetworkError(err.message.orEmpty())
        }

        if (resp.statusCode in 300..399) {
            val location = resp.headers.entries
                .firstOrNull { it.key.equals("location", ignoreCase = true) }
                ?.value
            if (!location.isNullOrBlank() && !originGuard.isAllowed(location, isMainFrame = true)) {
                throw NativeWorktreeError.CrossOriginRedirectRefused
            }
            throw NativeWorktreeError.NetworkError("Unexpected redirect (HTTP ${resp.statusCode}).")
        }
        if (resp.statusCode == 401) {
            throw NativeWorktreeError.Unauthorized
        }
        if (resp.statusCode !in 200..299) {
            val envelope = try {
                json.decodeFromString(
                    WorktreeErrorEnvelopeDto.serializer(),
                    resp.body.toString(Charsets.UTF_8),
                )
            } catch (_: Exception) {
                null
            }
            val code = envelope?.error?.code
            val message = envelope?.error?.message.orEmpty()
            throw mapServerError(resp.statusCode, code, message)
        }
        return resp
    }

    companion object {
        private val json = Json {
            ignoreUnknownKeys = true
            isLenient = true
            explicitNulls = false
        }

        fun mapServerError(
            statusCode: Int,
            code: String?,
            message: String,
        ): NativeWorktreeError = when (code) {
            "branch_exists", "already_exists" -> NativeWorktreeError.BranchExists(message)
            "worktree_busy" -> NativeWorktreeError.WorktreeBusy(message)
            "worktree_has_pinned" -> NativeWorktreeError.WorktreeHasPinned(message)
            "dirty" -> NativeWorktreeError.WorktreeDirty(message)
            "unmerged" -> NativeWorktreeError.WorktreeUnmerged(message)
            "not_a_worktree" -> NativeWorktreeError.NotAWorktree(message)
            "not_a_repo" -> NativeWorktreeError.NotAGitRepo(message)
            "invalid_branch", "bad_request" -> NativeWorktreeError.InvalidRequest(message)
            else -> NativeWorktreeError.ServerError(statusCode, code, message)
        }

        private fun buildRepositoryGroups(
            workspaces: List<WorktreeWorkspacesResponseDto.EntryDto>,
            projects: List<WorktreeProjectsResponseDto.ProjectDto>,
            hostId: String?,
        ): List<WorktreeRepositoryGroup> {
            val groups = ArrayList<WorktreeRepositoryGroup>()
            val seenMainCwds = HashSet<String>()

            for (project in projects) {
                if (project.hidden == true) continue
                val workspaceSaysGit = workspaces.any { it.path == project.cwd && it.isGitRepo == true }
                val isGit = (project.isGitRepo == true) || workspaceSaysGit || !project.worktrees.isNullOrEmpty()
                if (!isGit || !seenMainCwds.add(project.cwd)) continue

                val mainEntry = mapEntry(project, mainRepoCwd = project.cwd, hostId = hostId, isMainCheckout = true)
                val linked = project.worktrees.orEmpty()
                    .filter { it.hidden != true }
                    .map { mapEntry(it, mainRepoCwd = project.cwd, hostId = hostId, isMainCheckout = false) }
                    .sortedWith { lhs, rhs ->
                        if (lhs.isOccupied != rhs.isOccupied) {
                            if (lhs.isOccupied) -1 else 1
                        } else {
                            lhs.displayBranchName.compareTo(rhs.displayBranchName, ignoreCase = true)
                        }
                    }
                groups.add(WorktreeRepositoryGroup(mainCheckout = mainEntry, worktrees = linked))
            }

            for (ws in workspaces) {
                if (ws.isGitRepo != true || !seenMainCwds.add(ws.path)) continue
                val mainEntry = WorktreeEntryItem(
                    cwd = ws.path,
                    name = ws.name,
                    workspaceLabel = ws.name,
                    mainRepoCwd = ws.path,
                    hostId = hostId,
                    isMainCheckout = true,
                    gitBranch = null,
                    gitCommit = null,
                    gitStatus = WorktreeGitStatus.UNKNOWN,
                )
                groups.add(WorktreeRepositoryGroup(mainCheckout = mainEntry, worktrees = emptyList()))
            }

            return groups.sortedWith { lhs, rhs ->
                if (lhs.worktrees.isEmpty() != rhs.worktrees.isEmpty()) {
                    if (lhs.worktrees.isNotEmpty()) -1 else 1
                } else {
                    lhs.mainCheckout.name.compareTo(rhs.mainCheckout.name, ignoreCase = true)
                }
            }
        }

        private fun mapEntry(
            dto: WorktreeProjectsResponseDto.ProjectDto,
            mainRepoCwd: String,
            hostId: String?,
            isMainCheckout: Boolean,
        ): WorktreeEntryItem {
            val allChats = dto.chats.orEmpty().map { it to false } + dto.subagents.orEmpty().map { it to true }
            val occupants = ArrayList<WorktreeOccupantInfo>()
            var hasPinned = false

            for ((chat, isSubagent) in allChats) {
                if (chat.pinned == true) hasPinned = true
                if (chat.live == true || chat.busySince != null) {
                    occupants.add(
                        WorktreeOccupantInfo(
                            id = "${if (isSubagent) "sub:" else "chat:"}${chat.id}",
                            sessionId = chat.sessionId,
                            title = chat.title ?: chat.agentDisplayName ?: chat.agent ?: "Session",
                            agentDisplayName = chat.agentDisplayName ?: chat.agent ?: "Agent",
                            isLive = chat.live == true,
                            isBusy = chat.busySince != null,
                            isSubagent = isSubagent,
                            awaitingApproval = chat.awaitingApproval == true,
                            isPinned = chat.pinned == true,
                            transport = FleetSessionTransport.fromWire(chat.transport),
                        ),
                    )
                }
            }

            return WorktreeEntryItem(
                cwd = dto.cwd,
                name = dto.name,
                workspaceLabel = dto.workspaceLabel?.ifBlank { null } ?: dto.name,
                mainRepoCwd = mainRepoCwd,
                hostId = hostId,
                isMainCheckout = isMainCheckout,
                gitBranch = dto.gitBranch,
                gitCommit = dto.gitCommit,
                gitStatus = WorktreeGitStatus.fromWire(dto.gitStatus),
                aheadCount = dto.gitAhead,
                behindCount = dto.gitBehind,
                dirtyFileCount = dto.dirtyFilesCount,
                isDeletedOnDisk = dto.isDeleted == true,
                liveOccupants = occupants,
                queuedCount = dto.queued?.size ?: 0,
                hasPinnedItems = hasPinned,
            )
        }
    }
}

// ---- Strictly In-Memory Store ----

/** Immutable UI state published by [NativeWorktreeManagerStore]. */
data class NativeWorktreeManagerUiState(
    val hosts: List<FleetHostItem> = emptyList(),
    val selectedHostId: String? = null,
    val repositories: List<WorktreeRepositoryGroup> = emptyList(),
    val availableAgents: List<NativeLaunchAgentOption> = emptyList(),
    val isLoading: Boolean = false,
    val isMutating: Boolean = false,
    val errorMessage: String? = null,
    val statusMessage: String? = null,
    val requiresWebLogin: Boolean = false,
    val entryPendingDeleteConfirmation: WorktreeEntryItem? = null,
    val pendingRemoteBranchOffer: PendingRemoteBranchDeletionOffer? = null,
    val pendingLaunchRetry: PendingWorktreeLaunchRetry? = null,
    val isLocked: Boolean = false,
    val isAuthenticated: Boolean = true,
) {
    val enabledHubHosts: List<FleetHostItem>
        get() = hosts.filter { it.enabled }

    val selectedHostSummary: FleetHostItem?
        get() = selectedHostId?.let { id -> hosts.firstOrNull { it.id == id } }
}

/**
 * Thread-safe, strictly memory-only store powering `NativeWorktreeManagerScreen` (`PA-413`).
 *
 * Security & safety invariants:
 * - Never persists repository lists, branches, errors, or pending deletions to disk.
 * - Immediately wipes all state on App Lock, logout, server switch, or server deletion.
 * - Local and remote deletions require explicit confirmation matching the exact branch /
 *   `<remote>/<branch>` name; remote branches are NEVER auto-deleted.
 * - Stale-delete guards capture `(generation, profileId, hostId)` and verify target freshness
 *   before/after suspension so late responses from a previous server/host or after lock/logout
 *   are strictly discarded (never surfacing a stray remote-branch delete offer).
 * - One-flow create-and-launch strictly keeps `skipPermissions = false`.
 */
class NativeWorktreeManagerStore(
    private val service: NativeWorktreeService,
    private val launcherService: NativeSessionLauncherService? = null,
    initialLocked: Boolean = false,
) {
    private val lock = Any()
    private var isLocked: Boolean = initialLocked
    private var isAuthenticated: Boolean = true
    private var generation: Long = 0L
    private var activeScopeProfileId: String? = null
    private var activeScopeHostId: String? = null
    private var deleteConfirmationGeneration: Long = -1L

    /**
     * Strictly in-memory overlay for freshly created sessionless worktrees that
     * `GET /api/projects` does not yet list until a session runs in them.
     */
    private val createdWorktreesOverlay = LinkedHashMap<String, WorktreeEntryItem>()

    @Volatile
    var onUnauthorized: (() -> Unit)? = null

    private val _state = MutableStateFlow(
        NativeWorktreeManagerUiState(isLocked = initialLocked, isAuthenticated = true),
    )
    val state: StateFlow<NativeWorktreeManagerUiState> = _state.asStateFlow()

    val currentState: NativeWorktreeManagerUiState
        get() = _state.value

    fun setLocked(locked: Boolean) {
        synchronized(lock) {
            isLocked = locked
            if (locked) {
                clearAllLocked()
            } else {
                _state.value = _state.value.copy(isLocked = false)
            }
        }
    }

    fun setAuthenticated(authenticated: Boolean) {
        synchronized(lock) {
            isAuthenticated = authenticated
            if (!authenticated) {
                clearAllLocked()
            } else {
                _state.value = _state.value.copy(isAuthenticated = true)
            }
        }
    }

    fun handleServerSwitched() = clearAll()

    fun handleServerDeleted() = clearAll()

    fun clearAll() {
        synchronized(lock) { clearAllLocked() }
    }

    private fun clearAllLocked() {
        generation += 1L
        activeScopeProfileId = null
        activeScopeHostId = null
        deleteConfirmationGeneration = -1L
        createdWorktreesOverlay.clear()
        _state.value = NativeWorktreeManagerUiState(
            isLocked = isLocked,
            isAuthenticated = isAuthenticated,
        )
    }

    suspend fun switchHost(toHostId: String, profile: ServerProfile) {
        val targetHost = toHostId.trim().ifEmpty { return }
        val knownHosts = synchronized(lock) {
            if (!AppLockPolicy.allowsWorktreeManagerPresentation(isLocked = isLocked) ||
                !AppLockPolicy.allowsWorktreeNetworkActivity(isLocked = isLocked) ||
                !isAuthenticated
            ) {
                clearAllLocked()
                return
            }
            if (targetHost == _state.value.selectedHostId && activeScopeProfileId == profile.id) {
                return
            }
            generation += 1L
            activeScopeProfileId = profile.id
            activeScopeHostId = targetHost
            deleteConfirmationGeneration = -1L
            createdWorktreesOverlay.clear()
            val prevHosts = _state.value.hosts
            _state.value = NativeWorktreeManagerUiState(
                hosts = prevHosts,
                selectedHostId = targetHost,
                isLocked = isLocked,
                isAuthenticated = isAuthenticated,
            )
            prevHosts
        }
        refresh(profile = profile, hostId = targetHost, knownHosts = knownHosts)
    }

    suspend fun refresh(
        profile: ServerProfile,
        hostId: String?,
        knownHosts: List<FleetHostItem> = emptyList(),
    ) {
        val requestedHost: String?
        val capturedGen: Long
        val seedHosts: List<FleetHostItem>

        synchronized(lock) {
            if (!AppLockPolicy.allowsWorktreeManagerPresentation(isLocked = isLocked) ||
                !AppLockPolicy.allowsWorktreeNetworkActivity(isLocked = isLocked) ||
                !isAuthenticated
            ) {
                clearAllLocked()
                return
            }
            val normHost = hostId?.trim()?.ifEmpty { null }
            requestedHost = if (profile.kind == ServerKind.HUB) {
                normHost ?: _state.value.selectedHostId
            } else {
                null
            }
            val scopeChanged = activeScopeProfileId != profile.id || activeScopeHostId != requestedHost
            generation += 1L
            capturedGen = generation
            activeScopeProfileId = profile.id
            activeScopeHostId = requestedHost
            if (scopeChanged) {
                deleteConfirmationGeneration = -1L
                createdWorktreesOverlay.clear()
            }
            val cur = _state.value
            val mergedHosts = if (cur.hosts.isEmpty() && knownHosts.isNotEmpty()) knownHosts else cur.hosts
            seedHosts = if (knownHosts.isNotEmpty()) knownHosts else mergedHosts
            _state.value = cur.copy(
                hosts = mergedHosts,
                selectedHostId = requestedHost,
                repositories = if (scopeChanged) emptyList() else cur.repositories,
                entryPendingDeleteConfirmation = if (scopeChanged) null else cur.entryPendingDeleteConfirmation,
                pendingRemoteBranchOffer = if (scopeChanged) null else cur.pendingRemoteBranchOffer,
                pendingLaunchRetry = if (scopeChanged) null else cur.pendingLaunchRetry,
                isLoading = true,
                errorMessage = null,
                requiresWebLogin = false,
            )
        }

        var resolvedHostId = requestedHost
        if (launcherService != null) {
            val launchOptions = try {
                launcherService.fetchLaunchOptions(
                    profile = profile,
                    hostId = requestedHost,
                    knownHosts = seedHosts,
                )
            } catch (ce: CancellationException) {
                throw ce
            } catch (_: Exception) {
                null
            }

            synchronized(lock) {
                if (generation != capturedGen || isLocked || !isAuthenticated ||
                    activeScopeProfileId != profile.id
                ) {
                    return
                }
                val cur = _state.value
                if (launchOptions != null) {
                    val nextHosts = launchOptions.hosts.ifEmpty { cur.hosts }
                    resolvedHostId = if (profile.kind == ServerKind.HUB) {
                        launchOptions.selectedHostId ?: resolvedHostId ?: pickDefaultHubHostId(nextHosts)
                    } else {
                        null
                    }
                    activeScopeHostId = resolvedHostId
                    _state.value = cur.copy(
                        hosts = nextHosts,
                        selectedHostId = resolvedHostId,
                        availableAgents = launchOptions.agents,
                    )
                } else if (profile.kind == ServerKind.HUB && resolvedHostId == null) {
                    resolvedHostId = pickDefaultHubHostId(seedHosts)
                    activeScopeHostId = resolvedHostId
                    _state.value = cur.copy(selectedHostId = resolvedHostId)
                }
            }
        } else if (profile.kind == ServerKind.HUB) {
            synchronized(lock) {
                if (generation != capturedGen || isLocked || !isAuthenticated ||
                    activeScopeProfileId != profile.id
                ) {
                    return
                }
                if (resolvedHostId == null) {
                    resolvedHostId = pickDefaultHubHostId(seedHosts)
                }
                activeScopeHostId = resolvedHostId
                _state.value = _state.value.copy(selectedHostId = resolvedHostId)
            }
        }

        if (profile.kind == ServerKind.HUB && resolvedHostId == null) {
            synchronized(lock) {
                if (generation == capturedGen) {
                    _state.value = _state.value.copy(
                        repositories = emptyList(),
                        isLoading = false,
                        errorMessage = "No enabled Hub host is available for git worktrees.",
                    )
                }
            }
            return
        }

        try {
            val snapshot = service.fetchInventory(profile = profile, hostId = resolvedHostId)
            synchronized(lock) {
                if (generation != capturedGen || isLocked || !isAuthenticated ||
                    activeScopeProfileId != profile.id ||
                    activeScopeHostId != resolvedHostId
                ) {
                    return
                }
                val merged = mergeCreatedOverlayLocked(snapshot.repositories, resolvedHostId)
                val cur = _state.value
                // If a delete confirmation dialog is open, dismiss it if its target disappeared,
                // became blocked, changed branch, or changed dirty state since confirmation opened.
                val pending = cur.entryPendingDeleteConfirmation
                val updatedPending = if (pending != null) {
                    val fresh = findEntry(merged, pending.cwd)
                    if (fresh != null &&
                        fresh.canDeleteLocally &&
                        fresh.displayBranchName == pending.displayBranchName &&
                        fresh.isDirty == pending.isDirty &&
                        fresh.dirtyFileCount == pending.dirtyFileCount
                    ) {
                        deleteConfirmationGeneration = generation
                        fresh
                    } else {
                        deleteConfirmationGeneration = -1L
                        null
                    }
                } else {
                    null
                }
                _state.value = cur.copy(
                    repositories = merged,
                    isLoading = false,
                    entryPendingDeleteConfirmation = updatedPending,
                )
            }
        } catch (ce: CancellationException) {
            synchronized(lock) {
                if (generation == capturedGen) {
                    _state.value = _state.value.copy(isLoading = false)
                }
            }
            throw ce
        } catch (err: NativeWorktreeError) {
            var notifyUnauth = false
            synchronized(lock) {
                if (generation != capturedGen || isLocked || !isAuthenticated ||
                    activeScopeProfileId != profile.id
                ) {
                    return
                }
                notifyUnauth = err == NativeWorktreeError.Unauthorized
                _state.value = _state.value.copy(
                    isLoading = false,
                    requiresWebLogin = notifyUnauth,
                    errorMessage = err.userMessage,
                )
            }
            if (notifyUnauth) onUnauthorized?.invoke()
        } catch (err: Exception) {
            synchronized(lock) {
                if (generation != capturedGen || isLocked || !isAuthenticated ||
                    activeScopeProfileId != profile.id
                ) {
                    return
                }
                _state.value = _state.value.copy(
                    isLoading = false,
                    errorMessage = err.message?.ifBlank { null } ?: "Could not load git worktrees.",
                )
            }
        }
    }

    fun clearPendingLaunchRetry() {
        synchronized(lock) {
            if (_state.value.pendingLaunchRetry != null) {
                _state.value = _state.value.copy(pendingLaunchRetry = null)
            }
        }
    }

    /**
     * Launches a coding session directly into an already-created worktree (from [PendingWorktreeLaunchRetry])
     * without re-calling `POST /api/projects/worktree`. Strictly keeps `skipPermissions = false`.
     */
    suspend fun retryLaunchInCreatedWorktree(
        profile: ServerProfile,
        hostId: String?,
        worktree: WorktreeCreateResult,
        launchAgent: NativeLaunchAgentOption,
        launchTransport: FleetSessionTransport? = null,
    ): WorktreeCreateAndLaunchResult? {
        val launcher = launcherService
        if (launcher == null) {
            synchronized(lock) {
                _state.value = _state.value.copy(isMutating = false)
            }
            return null
        }
        val effectiveHostId: String?
        val capturedGen: Long
        val knownHosts: List<FleetHostItem>

        synchronized(lock) {
            if (!AppLockPolicy.allowsWorktreeMutation(isLocked = isLocked) || !isAuthenticated) {
                clearAllLocked()
                return null
            }
            val normHost = hostId?.trim()?.ifEmpty { null }
            effectiveHostId = if (profile.kind == ServerKind.HUB) {
                normHost ?: _state.value.selectedHostId
            } else {
                null
            }
            if (activeScopeProfileId != null &&
                (activeScopeProfileId != profile.id || activeScopeHostId != effectiveHostId)
            ) {
                _state.value = _state.value.copy(
                    pendingLaunchRetry = null,
                    errorMessage = "Active server or host changed. Refresh and try again.",
                )
                return null
            }
            if (activeScopeProfileId == null) {
                activeScopeProfileId = profile.id
                activeScopeHostId = effectiveHostId
            }
            capturedGen = generation
            knownHosts = _state.value.hosts
            _state.value = _state.value.copy(
                isMutating = true,
                errorMessage = null,
                statusMessage = null,
            )
        }

        return try {
            val effectiveTransport = launchTransport ?: launchAgent.defaultTransport
            val draft = NativeCodingSessionLaunchDraft(
                hostId = effectiveHostId,
                agent = launchAgent.id,
                cwd = worktree.cwd,
                transport = effectiveTransport,
                skipPermissions = false,
                worktreeMode = NativeLaunchWorktreeMode.MAIN,
            )
            val launched = launcher.launchCodingSession(
                profile = profile,
                draft = draft,
                agentOption = launchAgent,
            )
            val accepted = synchronized(lock) {
                if (generation != capturedGen || isLocked || !isAuthenticated ||
                    activeScopeProfileId != profile.id ||
                    activeScopeHostId != effectiveHostId
                ) {
                    false
                } else {
                    _state.value = _state.value.copy(
                        isMutating = false,
                        pendingLaunchRetry = null,
                        statusMessage = "Started session in worktree \"${worktree.branch}\".",
                    )
                    true
                }
            }
            if (!accepted) return null
            refresh(profile = profile, hostId = effectiveHostId, knownHosts = knownHosts)
            WorktreeCreateAndLaunchResult(worktree = worktree, launchedSession = launched)
        } catch (ce: CancellationException) {
            synchronized(lock) {
                if (generation == capturedGen) {
                    _state.value = _state.value.copy(isMutating = false)
                }
            }
            throw ce
        } catch (err: Exception) {
            var notifyUnauth = false
            synchronized(lock) {
                if (generation != capturedGen || isLocked || !isAuthenticated ||
                    activeScopeProfileId != profile.id ||
                    activeScopeHostId != effectiveHostId
                ) {
                    return null
                }
                notifyUnauth = err == NativeSessionLauncherError.Unauthorized || err == NativeWorktreeError.Unauthorized
                val msg = (err as? NativeSessionLauncherError)?.userMessage
                    ?: (err as? NativeWorktreeError)?.userMessage
                    ?: err.message?.ifBlank { null }
                    ?: "Could not start session."
                _state.value = _state.value.copy(
                    isMutating = false,
                    requiresWebLogin = notifyUnauth,
                    errorMessage = "Worktree \"${worktree.branch}\" already exists, but launching failed: $msg",
                )
            }
            if (notifyUnauth) onUnauthorized?.invoke()
            null
        }
    }

    /**
     * Creates a new branch/worktree and optionally launches a coding session inside it in one flow.
     * Strictly defaults `skipPermissions` to `false` (never quietly enabled).
     *
     * If a matching [PendingWorktreeLaunchRetry] already exists for this repo/branch (because a
     * prior attempt created the worktree but session launch failed), retries launch-only instead
     * of hitting `branch_exists`.
     */
    suspend fun createWorktree(
        profile: ServerProfile,
        hostId: String?,
        projectCwd: String,
        branchMode: NativeLaunchBranchMode,
        branchName: String?,
        launchAgent: NativeLaunchAgentOption? = null,
        launchTransport: FleetSessionTransport? = null,
    ): WorktreeCreateAndLaunchResult? {
        val validated = try {
            WorktreeRequestValidator.validateCreate(projectCwd, branchMode, branchName)
        } catch (err: NativeWorktreeError) {
            synchronized(lock) {
                if (!isLocked && isAuthenticated) {
                    _state.value = _state.value.copy(errorMessage = err.userMessage)
                }
            }
            return null
        }

        val effectiveHostId: String?
        val capturedGen: Long
        val knownHosts: List<FleetHostItem>
        var existingWorktreeForRetry: WorktreeCreateResult? = null

        synchronized(lock) {
            if (!AppLockPolicy.allowsWorktreeMutation(isLocked = isLocked) || !isAuthenticated) {
                clearAllLocked()
                return null
            }
            val normHost = hostId?.trim()?.ifEmpty { null }
            effectiveHostId = if (profile.kind == ServerKind.HUB) {
                normHost ?: _state.value.selectedHostId
            } else {
                null
            }
            if (profile.kind == ServerKind.HUB && effectiveHostId == null) {
                _state.value = _state.value.copy(
                    errorMessage = "Select a target Hub host before creating a worktree.",
                )
                return null
            }
            if (activeScopeProfileId == null) {
                activeScopeProfileId = profile.id
                activeScopeHostId = effectiveHostId
            } else if (activeScopeProfileId != profile.id || activeScopeHostId != effectiveHostId) {
                _state.value = _state.value.copy(
                    errorMessage = "Active server or host changed. Refresh and try again.",
                )
                return null
            }
            val retry = _state.value.pendingLaunchRetry
            if (retry != null &&
                launchAgent != null &&
                launcherService != null &&
                retry.profileId == profile.id &&
                retry.hostId == effectiveHostId &&
                retry.projectCwd == validated.cwd &&
                (branchMode == NativeLaunchBranchMode.CURRENT || retry.worktree.branch == validated.branchName)
            ) {
                existingWorktreeForRetry = retry.worktree
            }
            capturedGen = generation
            knownHosts = _state.value.hosts
            _state.value = _state.value.copy(
                isMutating = true,
                errorMessage = null,
                statusMessage = null,
            )
        }

        existingWorktreeForRetry?.let { alreadyCreated ->
            if (launchAgent != null) {
                return retryLaunchInCreatedWorktree(
                    profile = profile,
                    hostId = effectiveHostId,
                    worktree = alreadyCreated,
                    launchAgent = launchAgent,
                    launchTransport = launchTransport,
                )
            }
        }

        var createdWorktree: WorktreeCreateResult? = null
        return try {
            val created = service.createWorktree(
                profile = profile,
                hostId = effectiveHostId,
                request = validated,
            )
            createdWorktree = created
            val stillCurrent = synchronized(lock) {
                if (generation != capturedGen || isLocked || !isAuthenticated ||
                    activeScopeProfileId != profile.id ||
                    activeScopeHostId != effectiveHostId
                ) {
                    false
                } else {
                    val createdName = created.cwd.trimEnd('/').substringAfterLast('/').ifEmpty { created.branch }
                    createdWorktreesOverlay[created.cwd] = WorktreeEntryItem(
                        cwd = created.cwd,
                        name = createdName,
                        workspaceLabel = created.cwd,
                        mainRepoCwd = validated.cwd,
                        hostId = effectiveHostId,
                        isMainCheckout = false,
                        gitBranch = created.branch,
                        gitStatus = WorktreeGitStatus.CLEAN,
                    )
                    // Surface the newly created worktree in the inventory immediately even if launch fails next.
                    val merged = mergeCreatedOverlayLocked(_state.value.repositories, effectiveHostId)
                    _state.value = _state.value.copy(
                        repositories = merged,
                        pendingLaunchRetry = null,
                    )
                    true
                }
            }
            if (!stillCurrent) return null

            var launchedSession: NativeSessionLaunchResult? = null
            if (launchAgent != null && launcherService != null) {
                val effectiveTransport = launchTransport ?: launchAgent.defaultTransport
                val draft = NativeCodingSessionLaunchDraft(
                    hostId = effectiveHostId,
                    agent = launchAgent.id,
                    cwd = created.cwd,
                    transport = effectiveTransport,
                    skipPermissions = false,
                    worktreeMode = NativeLaunchWorktreeMode.MAIN,
                )
                launchedSession = launcherService.launchCodingSession(
                    profile = profile,
                    draft = draft,
                    agentOption = launchAgent,
                )
                val postLaunchCurrent = synchronized(lock) {
                    generation == capturedGen && !isLocked && isAuthenticated &&
                        activeScopeProfileId == profile.id &&
                        activeScopeHostId == effectiveHostId
                }
                if (!postLaunchCurrent) return null
            }

            synchronized(lock) {
                if (generation != capturedGen || isLocked || !isAuthenticated) return null
                _state.value = _state.value.copy(
                    isMutating = false,
                    pendingLaunchRetry = null,
                    statusMessage = if (launchedSession != null) {
                        "Created worktree \"${created.branch}\" and started session."
                    } else {
                        "Created worktree \"${created.branch}\"."
                    },
                )
            }
            refresh(profile = profile, hostId = effectiveHostId, knownHosts = knownHosts)
            WorktreeCreateAndLaunchResult(worktree = created, launchedSession = launchedSession)
        } catch (ce: CancellationException) {
            synchronized(lock) {
                if (generation == capturedGen) {
                    _state.value = _state.value.copy(isMutating = false)
                }
            }
            throw ce
        } catch (err: NativeWorktreeError) {
            var notifyUnauth = false
            synchronized(lock) {
                if (generation != capturedGen || isLocked || !isAuthenticated ||
                    activeScopeProfileId != profile.id ||
                    activeScopeHostId != effectiveHostId
                ) {
                    return null
                }
                notifyUnauth = err == NativeWorktreeError.Unauthorized
                _state.value = _state.value.copy(
                    isMutating = false,
                    requiresWebLogin = notifyUnauth,
                    errorMessage = err.userMessage,
                )
            }
            if (notifyUnauth) onUnauthorized?.invoke()
            null
        } catch (err: Exception) {
            var notifyUnauth = false
            synchronized(lock) {
                if (generation != capturedGen || isLocked || !isAuthenticated ||
                    activeScopeProfileId != profile.id ||
                    activeScopeHostId != effectiveHostId
                ) {
                    return null
                }
                notifyUnauth = err == NativeSessionLauncherError.Unauthorized
                val detail = (err as? NativeSessionLauncherError)?.userMessage
                    ?: err.message?.ifBlank { null }
                    ?: "Could not start session."
                val created = createdWorktree
                if (created != null) {
                    _state.value = _state.value.copy(
                        isMutating = false,
                        requiresWebLogin = notifyUnauth,
                        pendingLaunchRetry = PendingWorktreeLaunchRetry(
                            profileId = profile.id,
                            hostId = effectiveHostId,
                            projectCwd = validated.cwd,
                            worktree = created,
                        ),
                        errorMessage = "Worktree \"${created.branch}\" was created, but starting the session failed: $detail Tap \"Retry Launch\" to launch without recreating it.",
                    )
                } else {
                    _state.value = _state.value.copy(
                        isMutating = false,
                        requiresWebLogin = notifyUnauth,
                        errorMessage = detail,
                    )
                }
            }
            if (notifyUnauth) onUnauthorized?.invoke()
            null
        }
    }

    fun requestDeleteConfirmation(entry: WorktreeEntryItem) {
        synchronized(lock) {
            if (!AppLockPolicy.allowsWorktreeMutation(isLocked = isLocked) || !isAuthenticated) {
                clearAllLocked()
                return
            }
            val blocked = entry.deleteBlockedReason
            if (blocked != null) {
                _state.value = _state.value.copy(errorMessage = blocked)
                return
            }
            val cur = _state.value
            val normEntryHost = entry.hostId?.trim()?.ifEmpty { null }
            if (activeScopeHostId != null && normEntryHost != null && activeScopeHostId != normEntryHost) {
                _state.value = cur.copy(
                    errorMessage = "That worktree belongs to another host. Refresh before deleting.",
                )
                return
            }
            val fresh = findEntry(cur.repositories, entry.cwd)
            val target = if (fresh != null) {
                if (fresh.deleteBlockedReason != null) {
                    _state.value = cur.copy(errorMessage = fresh.deleteBlockedReason)
                    return
                }
                if (fresh.displayBranchName != entry.displayBranchName) {
                    _state.value = cur.copy(
                        errorMessage = "Worktree branch changed from \"${entry.displayBranchName}\" to \"${fresh.displayBranchName}\". Refresh and confirm again.",
                    )
                    return
                }
                fresh
            } else {
                entry
            }
            deleteConfirmationGeneration = generation
            _state.value = cur.copy(
                errorMessage = null,
                entryPendingDeleteConfirmation = target,
            )
        }
    }

    fun cancelDeleteConfirmation() {
        synchronized(lock) {
            deleteConfirmationGeneration = -1L
            _state.value = _state.value.copy(entryPendingDeleteConfirmation = null)
        }
    }

    /**
     * Executes local worktree deletion ONLY after explicit confirmation matching the exact branch
     * name. If the server returns a non-null `remote` ref, surfaces a separate explicit follow-up
     * offer (`pendingRemoteBranchOffer`) instead of auto-deleting.
     *
     * Stale-delete guards:
     * - Refuses stale confirmation dialogs opened under an older server/host/generation.
     * - Refuses entries whose live occupancy, pin state, or branch changed in the latest snapshot.
     * - Discards any late response (including `remote` offers!) arriving after a server switch,
     *   host switch, refresh generation bump, logout, or App Lock.
     */
    suspend fun confirmDeleteWorktree(
        entry: WorktreeEntryItem,
        confirmedBranchName: String,
        profile: ServerProfile,
        hostId: String?,
    ): Boolean {
        val effectiveHostId: String?
        val capturedGen: Long
        val knownHosts: List<FleetHostItem>

        val validated: ValidatedWorktreeDeleteRequest = synchronized(lock) {
            if (!AppLockPolicy.allowsWorktreeMutation(isLocked = isLocked) || !isAuthenticated) {
                clearAllLocked()
                return false
            }
            val cur = _state.value
            val confirmGen = deleteConfirmationGeneration
            deleteConfirmationGeneration = -1L
            _state.value = cur.copy(entryPendingDeleteConfirmation = null)

            if (confirmGen >= 0L && confirmGen != generation) {
                _state.value = _state.value.copy(
                    errorMessage = NativeWorktreeError.StaleTarget(
                        "Worktree list updated since the dialog opened. Confirm again to delete.",
                    ).userMessage,
                )
                return false
            }

            effectiveHostId = if (profile.kind == ServerKind.HUB) {
                hostId?.trim()?.ifEmpty { null }
                    ?: entry.hostId?.trim()?.ifEmpty { null }
                    ?: cur.selectedHostId
            } else {
                null
            }
            if (activeScopeProfileId != null && activeScopeProfileId != profile.id) {
                _state.value = _state.value.copy(
                    errorMessage = "Active server changed. Refresh and confirm again.",
                )
                return false
            }
            if (activeScopeProfileId != null && activeScopeHostId != effectiveHostId) {
                _state.value = _state.value.copy(
                    errorMessage = "Active Hub host changed. Refresh and confirm again.",
                )
                return false
            }

            val fresh = findEntry(cur.repositories, entry.cwd)
            if (cur.repositories.isNotEmpty() && fresh == null) {
                _state.value = _state.value.copy(
                    errorMessage = NativeWorktreeError.StaleTarget(
                        "Worktree is no longer present in the latest list. Refresh before deleting.",
                    ).userMessage,
                )
                return false
            }
            val entryToValidate = fresh ?: entry
            if (fresh != null && fresh.displayBranchName != entry.displayBranchName) {
                _state.value = _state.value.copy(
                    errorMessage = NativeWorktreeError.StaleTarget(
                        "Worktree branch changed to \"${fresh.displayBranchName}\". Confirm again.",
                    ).userMessage,
                )
                return false
            }

            if (fresh != null && fresh.isDirty && !entry.isDirty) {
                _state.value = _state.value.copy(
                    errorMessage = NativeWorktreeError.StaleTarget(
                        "Worktree now has uncommitted changes. Refresh and confirm again.",
                    ).userMessage,
                )
                return false
            }

            val parsed = try {
                WorktreeRequestValidator.validateDelete(entryToValidate, confirmedBranchName)
            } catch (err: NativeWorktreeError) {
                _state.value = _state.value.copy(errorMessage = err.userMessage)
                return false
            }

            if (activeScopeProfileId == null) {
                activeScopeProfileId = profile.id
                activeScopeHostId = effectiveHostId
            }
            capturedGen = generation
            knownHosts = cur.hosts
            _state.value = _state.value.copy(
                isMutating = true,
                errorMessage = null,
                statusMessage = null,
            )
            parsed
        }

        return try {
            val result = service.deleteWorktree(
                profile = profile,
                hostId = effectiveHostId,
                request = validated,
            )
            val accepted = synchronized(lock) {
                if (generation != capturedGen || isLocked || !isAuthenticated ||
                    activeScopeProfileId != profile.id ||
                    activeScopeHostId != effectiveHostId
                ) {
                    false
                } else {
                    createdWorktreesOverlay.remove(entry.cwd)
                    val offer = result.remote?.let { remote ->
                        PendingRemoteBranchDeletionOffer(
                            profileId = profile.id,
                            hostId = effectiveHostId,
                            mainCwd = result.mainCwd,
                            localBranch = result.branch,
                            remote = remote,
                        )
                    }
                    _state.value = _state.value.copy(
                        isMutating = false,
                        statusMessage = "Deleted local worktree and branch \"${result.branch}\".",
                        pendingRemoteBranchOffer = offer,
                    )
                    true
                }
            }
            if (!accepted) return false
            refresh(profile = profile, hostId = effectiveHostId, knownHosts = knownHosts)
            true
        } catch (ce: CancellationException) {
            synchronized(lock) {
                if (generation == capturedGen) {
                    _state.value = _state.value.copy(isMutating = false)
                }
            }
            throw ce
        } catch (err: NativeWorktreeError) {
            var notifyUnauth = false
            synchronized(lock) {
                if (generation != capturedGen || isLocked || !isAuthenticated ||
                    activeScopeProfileId != profile.id ||
                    activeScopeHostId != effectiveHostId
                ) {
                    return false
                }
                notifyUnauth = err == NativeWorktreeError.Unauthorized
                _state.value = _state.value.copy(
                    isMutating = false,
                    requiresWebLogin = notifyUnauth,
                    errorMessage = err.userMessage,
                )
            }
            if (notifyUnauth) onUnauthorized?.invoke()
            false
        } catch (err: Exception) {
            synchronized(lock) {
                if (generation != capturedGen || isLocked || !isAuthenticated ||
                    activeScopeProfileId != profile.id ||
                    activeScopeHostId != effectiveHostId
                ) {
                    return false
                }
                _state.value = _state.value.copy(
                    isMutating = false,
                    errorMessage = err.message?.ifBlank { null } ?: "Could not delete worktree.",
                )
            }
            false
        }
    }

    fun dismissRemoteBranchOffer() {
        synchronized(lock) {
            _state.value = _state.value.copy(pendingRemoteBranchOffer = null)
        }
    }

    /**
     * Executes follow-up remote branch deletion ONLY after explicit destructive confirmation
     * matching `<remoteName>/<remoteBranch>` and verifying the offer belongs to the active
     * `(profileId, hostId)` scope.
     */
    suspend fun confirmDeleteRemoteBranch(
        offer: PendingRemoteBranchDeletionOffer,
        confirmedQualifiedName: String,
        profile: ServerProfile,
    ): Boolean {
        val capturedGen: Long
        val validated: ValidatedDeleteRemoteBranchRequest = synchronized(lock) {
            if (!AppLockPolicy.allowsWorktreeMutation(isLocked = isLocked) || !isAuthenticated) {
                clearAllLocked()
                return false
            }
            val cur = _state.value
            _state.value = cur.copy(pendingRemoteBranchOffer = null)

            if (offer.profileId != profile.id ||
                (activeScopeProfileId != null && activeScopeProfileId != profile.id) ||
                (activeScopeProfileId != null && activeScopeHostId != offer.hostId)
            ) {
                _state.value = _state.value.copy(
                    errorMessage = "Remote branch deletion offer expired because the server or host changed.",
                )
                return false
            }

            val parsed = try {
                WorktreeRequestValidator.validateDeleteRemote(
                    mainCwd = offer.mainCwd,
                    remote = offer.remote,
                    confirmedQualifiedName = confirmedQualifiedName,
                )
            } catch (err: NativeWorktreeError) {
                _state.value = _state.value.copy(errorMessage = err.userMessage)
                return false
            }

            if (activeScopeProfileId == null) {
                activeScopeProfileId = profile.id
                activeScopeHostId = offer.hostId
            }
            capturedGen = generation
            _state.value = _state.value.copy(
                isMutating = true,
                errorMessage = null,
            )
            parsed
        }

        return try {
            service.deleteRemoteBranch(
                profile = profile,
                hostId = offer.hostId,
                request = validated,
            )
            synchronized(lock) {
                if (generation != capturedGen || isLocked || !isAuthenticated ||
                    activeScopeProfileId != profile.id ||
                    activeScopeHostId != offer.hostId
                ) {
                    return false
                }
                _state.value = _state.value.copy(
                    isMutating = false,
                    statusMessage = "Deleted remote branch \"${offer.remote.qualifiedDisplayName}\".",
                )
                true
            }
        } catch (ce: CancellationException) {
            synchronized(lock) {
                if (generation == capturedGen) {
                    _state.value = _state.value.copy(isMutating = false)
                }
            }
            throw ce
        } catch (err: NativeWorktreeError) {
            var notifyUnauth = false
            synchronized(lock) {
                if (generation != capturedGen || isLocked || !isAuthenticated ||
                    activeScopeProfileId != profile.id ||
                    activeScopeHostId != offer.hostId
                ) {
                    return false
                }
                notifyUnauth = err == NativeWorktreeError.Unauthorized
                _state.value = _state.value.copy(
                    isMutating = false,
                    requiresWebLogin = notifyUnauth,
                    errorMessage = err.userMessage,
                )
            }
            if (notifyUnauth) onUnauthorized?.invoke()
            false
        } catch (err: Exception) {
            synchronized(lock) {
                if (generation != capturedGen || isLocked || !isAuthenticated ||
                    activeScopeProfileId != profile.id ||
                    activeScopeHostId != offer.hostId
                ) {
                    return false
                }
                _state.value = _state.value.copy(
                    isMutating = false,
                    errorMessage = err.message?.ifBlank { null } ?: "Could not delete remote branch.",
                )
            }
            false
        }
    }

    private fun mergeCreatedOverlayLocked(
        groups: List<WorktreeRepositoryGroup>,
        hostId: String?,
    ): List<WorktreeRepositoryGroup> {
        if (createdWorktreesOverlay.isEmpty()) return groups
        for (group in groups) {
            for (wt in group.worktrees) {
                createdWorktreesOverlay.remove(wt.cwd)
            }
        }
        if (createdWorktreesOverlay.isEmpty()) return groups
        return groups.map { group ->
            val extras = createdWorktreesOverlay.values.filter {
                it.mainRepoCwd == group.mainCheckout.cwd && it.hostId == hostId
            }
            if (extras.isEmpty()) {
                group
            } else {
                val merged = (group.worktrees + extras).sortedWith { lhs, rhs ->
                    if (lhs.isOccupied != rhs.isOccupied) {
                        if (lhs.isOccupied) -1 else 1
                    } else {
                        lhs.displayBranchName.compareTo(rhs.displayBranchName, ignoreCase = true)
                    }
                }
                WorktreeRepositoryGroup(mainCheckout = group.mainCheckout, worktrees = merged)
            }
        }
    }

    companion object {
        private fun pickDefaultHubHostId(hosts: List<FleetHostItem>): String? {
            val enabled = hosts.filter { it.enabled }
            return (enabled.firstOrNull { it.isDefault && it.online }
                ?: enabled.firstOrNull { it.online }
                ?: enabled.firstOrNull())?.id
        }

        private fun findEntry(
            groups: List<WorktreeRepositoryGroup>,
            cwd: String,
        ): WorktreeEntryItem? {
            for (group in groups) {
                if (group.mainCheckout.cwd == cwd) return group.mainCheckout
                group.worktrees.firstOrNull { it.cwd == cwd }?.let { return it }
            }
            return null
        }
    }
}
