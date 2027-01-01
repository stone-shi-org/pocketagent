package com.shifamily.pocketagent.core

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

// ---- PA-459 Strictly Memory-Only Android Tier 2 Stores ----

data class NativeNoteTranslateUiState(
    val vaultId: String? = null,
    val hostId: String? = null,
    val notePath: String? = null,
    val sourceText: String = "",
    val context: NativeNoteTranslateContext? = null,
    val targetLanguageCode: String = NativeTranslateCatalog.DEFAULT_TARGET_CODE,
    val rawStreamOutput: String = "",
    val detectedLanguage: String? = null,
    val translatedText: String = "",
    val isPendingHeader: Boolean = false,
    val isStreaming: Boolean = false,
    val modelName: String? = null,
    val modelSlot: String? = null,
    val errorMessage: String? = null,
    val isSavingRemark: Boolean = false,
    val savedRemarkMessage: String? = null,
    val isLocked: Boolean = false,
) {
    val canSaveAsRemark: Boolean
        get() = !isLocked &&
            !isSavingRemark &&
            notePath != null &&
            sourceText.trim().isNotEmpty() &&
            translatedText.trim().isNotEmpty()
}

/**
 * Strictly memory-only store driving Fast AI Selection Translate (`POST .../translate` SSE).
 *
 * Wipes all source text, surrounding note context, and streamed translations immediately on
 * dismiss, App Lock, logout, server switch, URL edit, or server deletion.
 */
class NativeNoteTranslateStore(
    private val service: NativeNotesTier2Service,
    private val loadPreferredLanguage: () -> String? = { null },
    private val savePreferredLanguage: (String) -> Unit = {},
    initialLocked: Boolean = false,
) {
    private val lock = Any()
    private val initialLang = NativeTranslateCatalog.canonicalCode(loadPreferredLanguage())
        ?: NativeTranslateCatalog.DEFAULT_TARGET_CODE
    private val _state = MutableStateFlow(
        NativeNoteTranslateUiState(targetLanguageCode = initialLang, isLocked = initialLocked),
    )
    val state: StateFlow<NativeNoteTranslateUiState> = _state.asStateFlow()
    val currentState: NativeNoteTranslateUiState get() = _state.value

    @Volatile
    var onUnauthorized: (() -> Unit)? = null

    private var streamJob: Job? = null
    private var stateGeneration: Long = 0L

    fun clearAll() = synchronized(lock) { clearLocked(_state.value.isLocked) }

    fun setLocked(locked: Boolean) = synchronized(lock) {
        if (locked) {
            clearLocked(locked = true)
        } else {
            _state.value = _state.value.copy(isLocked = false)
        }
    }

    fun handleLogout() = clearAll()
    fun handleServerSwitched() = clearAll()
    fun handleServerDeleted() = clearAll()

    fun startTranslation(
        scope: CoroutineScope,
        profile: ServerProfile?,
        vaultId: String,
        hostId: String?,
        notePath: String?,
        text: String,
        context: NativeNoteTranslateContext?,
        targetLanguageOverride: String? = null,
    ) {
        val clipped = text.trim().take(NativeTranslateCatalog.MAX_TEXT_CHARS)
        val (capturedGen, chosenLang) = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsNativeNotesTranslate(isLocked = cur.isLocked) || profile == null) {
                clearLocked(cur.isLocked)
                return
            }
            if (clipped.isEmpty()) {
                _state.value = cur.copy(errorMessage = "Select text to translate.")
                return
            }
            val nextLang = targetLanguageOverride
                ?.let { NativeTranslateCatalog.canonicalCode(it) }
                ?: cur.targetLanguageCode
            if (targetLanguageOverride != null) {
                savePreferredLanguage(nextLang)
            }
            stateGeneration += 1L
            streamJob?.cancel()
            _state.value = cur.copy(
                vaultId = vaultId,
                hostId = hostId,
                notePath = notePath,
                sourceText = clipped,
                context = context,
                targetLanguageCode = nextLang,
                rawStreamOutput = "",
                detectedLanguage = null,
                translatedText = "",
                isPendingHeader = true,
                isStreaming = true,
                modelName = null,
                modelSlot = null,
                errorMessage = null,
                savedRemarkMessage = null,
            )
            stateGeneration to nextLang
        }

        val job = scope.launch {
            var streamErr: String? = null
            try {
                service.streamTranslate(
                    profile = profile!!,
                    vaultId = vaultId,
                    hostId = hostId,
                    text = clipped,
                    targetLanguage = chosenLang,
                    context = context,
                    onEvent = { ev ->
                        synchronized(lock) {
                            val cur = _state.value
                            if (cur.isLocked || stateGeneration != capturedGen) return@synchronized
                            when (ev) {
                                is NativeNoteTranslateSseEvent.Delta -> {
                                    val nextRaw = cur.rawStreamOutput + ev.text
                                    val parsed = NativeNoteTranslateParser.parseStreamOutput(nextRaw)
                                    _state.value = cur.copy(
                                        rawStreamOutput = nextRaw,
                                        detectedLanguage = parsed.detectedLanguage,
                                        translatedText = parsed.translation,
                                        isPendingHeader = parsed.pendingHeader,
                                    )
                                }
                                is NativeNoteTranslateSseEvent.Done -> {
                                    _state.value = cur.copy(
                                        modelName = ev.model.ifBlank { null },
                                        modelSlot = ev.slot,
                                    )
                                }
                                is NativeNoteTranslateSseEvent.Error -> {
                                    streamErr = ev.message
                                    _state.value = cur.copy(errorMessage = ev.message)
                                }
                            }
                        }
                    },
                )
                synchronized(lock) {
                    val cur = _state.value
                    if (cur.isLocked || stateGeneration != capturedGen) return@synchronized
                    val finalErr = streamErr ?: if (cur.translatedText.trim().isEmpty() && cur.errorMessage == null) {
                        "Translation returned empty output."
                    } else {
                        cur.errorMessage
                    }
                    _state.value = cur.copy(isStreaming = false, errorMessage = finalErr)
                }
            } catch (ce: CancellationException) {
                throw ce
            } catch (err: NativeNotesError) {
                if (err == NativeNotesError.Unauthorized) {
                    val notify = synchronized(lock) {
                        if (_state.value.isLocked || stateGeneration != capturedGen) false
                        else {
                            clearLocked(_state.value.isLocked)
                            true
                        }
                    }
                    if (notify) onUnauthorized?.invoke()
                } else {
                    synchronized(lock) {
                        val cur = _state.value
                        if (!cur.isLocked && stateGeneration == capturedGen) {
                            _state.value = cur.copy(isStreaming = false, errorMessage = err.userMessage)
                        }
                    }
                }
            } catch (err: Exception) {
                synchronized(lock) {
                    val cur = _state.value
                    if (!cur.isLocked && stateGeneration == capturedGen) {
                        _state.value = cur.copy(
                            isStreaming = false,
                            errorMessage = err.message ?: "Translation failed.",
                        )
                    }
                }
            }
        }
        synchronized(lock) {
            if (stateGeneration == capturedGen) {
                streamJob = job
            } else {
                job.cancel()
            }
        }
    }

    fun changeTargetLanguage(scope: CoroutineScope, code: String, profile: ServerProfile?) {
        val canonical = NativeTranslateCatalog.canonicalCode(code) ?: return
        savePreferredLanguage(canonical)
        val snap = synchronized(lock) {
            val cur = _state.value
            _state.value = cur.copy(targetLanguageCode = canonical)
            cur
        }
        val vId = snap.vaultId ?: return
        if (!snap.isLocked && snap.sourceText.isNotEmpty()) {
            startTranslation(
                scope = scope,
                profile = profile,
                vaultId = vId,
                hostId = snap.hostId,
                notePath = snap.notePath,
                text = snap.sourceText,
                context = snap.context,
                targetLanguageOverride = canonical,
            )
        }
    }

    fun retry(scope: CoroutineScope, profile: ServerProfile?) {
        val snap = currentState
        val vId = snap.vaultId ?: return
        if (!snap.isLocked && snap.sourceText.isNotEmpty()) {
            startTranslation(
                scope = scope,
                profile = profile,
                vaultId = vId,
                hostId = snap.hostId,
                notePath = snap.notePath,
                text = snap.sourceText,
                context = snap.context,
            )
        }
    }

    /**
     * Saves translated text as a personal `REMARK` annotation via [NativeAnnotationsStore]
     * (honoring `baseVersion` optimistic concurrency and `.invalid` read-only sidecars).
     */
    suspend fun saveAsRemark(
        profile: ServerProfile?,
        document: NativeNoteDocument,
        annotationsStore: NativeAnnotationsStore,
    ): NativeAnnotationActionOutcome {
        val (capturedGen, quote, body, targetLang) = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsNativeNotesTranslate(isLocked = cur.isLocked) || profile == null) {
                return NativeAnnotationActionOutcome.DeniedWhileLocked
            }
            val q = cur.sourceText.trim()
            val b = cur.translatedText.trim()
            if (q.isEmpty() || b.isEmpty()) {
                return NativeAnnotationActionOutcome.Failed("Translation is not ready to save.")
            }
            _state.value = cur.copy(isSavingRemark = true, errorMessage = null, savedRemarkMessage = null)
            Quad(stateGeneration, q, b, cur.targetLanguageCode)
        }

        if (annotationsStore.currentState.isSidecarReadOnly) {
            val msg = annotationsStore.currentState.sidecarError ?: "Annotation sidecar is invalid and read-only."
            synchronized(lock) {
                if (stateGeneration == capturedGen) {
                    _state.value = _state.value.copy(isSavingRemark = false, errorMessage = msg)
                }
            }
            return NativeAnnotationActionOutcome.ReadOnlyInvalidSidecar(msg)
        }

        if (!annotationsStore.currentState.matches(document.vaultId, document.hostId, document.path)) {
            annotationsStore.load(profile, document.vaultId, document.path, document.hostId)
            val stillValid = synchronized(lock) { !_state.value.isLocked && stateGeneration == capturedGen }
            if (!stillValid) return NativeAnnotationActionOutcome.DeniedWhileLocked
            if (annotationsStore.currentState.isSidecarReadOnly) {
                val msg = annotationsStore.currentState.sidecarError ?: "Annotation sidecar is invalid and read-only."
                synchronized(lock) {
                    if (stateGeneration == capturedGen) {
                        _state.value = _state.value.copy(isSavingRemark = false, errorMessage = msg)
                    }
                }
                return NativeAnnotationActionOutcome.ReadOnlyInvalidSidecar(msg)
            }
        }

        val anchor = NativeAnnotationsAskAIFormatter.anchorContext(quote, document.content)
        val label = NativeTranslateCatalog.resolveLabel(targetLang)
        val draft = NativeAnnotationDraft(
            kind = NativeNoteAnnotationKind.REMARK,
            color = NativeNoteAnnotationColor.BLUE,
            title = "Translation ($label)",
            body = body,
            quoteExact = quote,
            quotePrefix = anchor.prefix,
            quoteSuffix = anchor.suffix,
            startOffset = anchor.startOffset,
            endOffset = anchor.endOffset,
        )
        val outcome = annotationsStore.createAnnotation(draft, profile)
        val notifyUnauth = synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked || stateGeneration != capturedGen) return NativeAnnotationActionOutcome.DeniedWhileLocked
            when (outcome) {
                is NativeAnnotationActionOutcome.Saved -> {
                    _state.value = cur.copy(isSavingRemark = false, savedRemarkMessage = "Saved as Remark.")
                    false
                }
                is NativeAnnotationActionOutcome.ReadOnlyInvalidSidecar -> {
                    _state.value = cur.copy(isSavingRemark = false, errorMessage = outcome.message)
                    false
                }
                is NativeAnnotationActionOutcome.VersionConflict -> {
                    _state.value = cur.copy(isSavingRemark = false, errorMessage = outcome.message)
                    false
                }
                is NativeAnnotationActionOutcome.ForbiddenPath -> {
                    _state.value = cur.copy(isSavingRemark = false, errorMessage = NativeNotesError.ForbiddenPath(outcome.path).userMessage)
                    false
                }
                is NativeAnnotationActionOutcome.Failed -> {
                    _state.value = cur.copy(isSavingRemark = false, errorMessage = outcome.message)
                    false
                }
                NativeAnnotationActionOutcome.Unauthorized -> {
                    clearLocked(cur.isLocked)
                    true
                }
                NativeAnnotationActionOutcome.DeniedWhileLocked -> {
                    clearLocked(cur.isLocked)
                    false
                }
                is NativeAnnotationActionOutcome.Deleted -> {
                    _state.value = cur.copy(isSavingRemark = false)
                    false
                }
            }
        }
        if (notifyUnauth) onUnauthorized?.invoke()
        return outcome
    }

    private fun clearLocked(locked: Boolean) {
        stateGeneration += 1L
        streamJob?.cancel()
        streamJob = null
        _state.value = NativeNoteTranslateUiState(
            targetLanguageCode = _state.value.targetLanguageCode,
            isLocked = locked,
        )
    }

    private data class Quad(val gen: Long, val quote: String, val body: String, val lang: String)
}

// ---- Unified Tier 2 Store (Knowledge Studio, Vault Health, Version History, Settings, Vault Chats) ----

data class NativeNotesTier2UiState(
    // Lesson Header
    val lessonContextVaultId: String? = null,
    val lessonContextPath: String? = null,
    val lessonContext: NativeLearningNoteContext? = null,
    val isLoadingLessonContext: Boolean = false,
    val isUpdatingMastery: Boolean = false,
    val masteryConflictMessage: String? = null,
    val masteryErrorMessage: String? = null,
    // Vault Health
    val healthVaultId: String? = null,
    val vaultHealth: NativeVaultHealthSnapshot? = null,
    val isLoadingVaultHealth: Boolean = false,
    val vaultHealthError: String? = null,
    // File Version History
    val versionsPath: String? = null,
    val fileVersions: NativeDocFileVersionsSnapshot? = null,
    val isLoadingVersions: Boolean = false,
    val versionsError: String? = null,
    val activeVersionCompare: NativeDocVersionCompareSnapshot? = null,
    val isLoadingCompare: Boolean = false,
    val isRestoringVersion: Boolean = false,
    val versionStatusMessage: String? = null,
    // Vault Settings Cache (memory-only)
    val settingsVaultId: String? = null,
    val vaultDetail: NativeVaultSettingsDetail? = null,
    val vaultConfig: NativeVaultConfigSnapshot? = null,
    val isLoadingSettings: Boolean = false,
    val isSavingSettings: Boolean = false,
    val settingsStatusMessage: String? = null,
    val settingsErrorMessage: String? = null,
    // Embedded Vault Chats
    val chatsVaultId: String? = null,
    val vaultChats: NativeVaultChatsSnapshot? = null,
    val isLoadingVaultChats: Boolean = false,
    val isCreatingVaultChat: Boolean = false,
    val vaultChatsError: String? = null,
    val isLocked: Boolean = false,
) {
    fun matchesLessonContext(vaultId: String, path: String): Boolean =
        lessonContextVaultId == vaultId && lessonContextPath == path && lessonContext != null
}

class NativeNotesTier2Store(
    private val service: NativeNotesTier2Service,
    initialLocked: Boolean = false,
) {
    private val lock = Any()
    private val _state = MutableStateFlow(NativeNotesTier2UiState(isLocked = initialLocked))
    val state: StateFlow<NativeNotesTier2UiState> = _state.asStateFlow()
    val currentState: NativeNotesTier2UiState get() = _state.value

    @Volatile
    var onUnauthorized: (() -> Unit)? = null

    private var stateGeneration: Long = 0L

    fun clearAll() = synchronized(lock) {
        stateGeneration += 1L
        _state.value = NativeNotesTier2UiState(isLocked = _state.value.isLocked)
    }

    fun clearVersionHistoryState() = synchronized(lock) {
        _state.value = _state.value.copy(
            versionsPath = null,
            fileVersions = null,
            isLoadingVersions = false,
            versionsError = null,
            activeVersionCompare = null,
            isLoadingCompare = false,
            isRestoringVersion = false,
            versionStatusMessage = null,
        )
    }

    fun clearSettingsCache() = synchronized(lock) {
        _state.value = _state.value.copy(
            settingsVaultId = null,
            vaultDetail = null,
            vaultConfig = null,
            isLoadingSettings = false,
            isSavingSettings = false,
            settingsStatusMessage = null,
            settingsErrorMessage = null,
        )
    }

    fun dismissActiveVersionCompare() = synchronized(lock) {
        _state.value = _state.value.copy(activeVersionCompare = null)
    }

    fun setLocked(locked: Boolean) = synchronized(lock) {
        if (locked) {
            stateGeneration += 1L
            _state.value = NativeNotesTier2UiState(isLocked = true)
        } else {
            _state.value = _state.value.copy(isLocked = false)
        }
    }

    fun handleLogout() = clearAll()
    fun handleServerSwitched() = clearAll()
    fun handleServerDeleted() = clearAll()

    // ---- Knowledge Studio Lesson Context & L1-L4 Mastery ----

    suspend fun loadLessonContext(
        profile: ServerProfile?,
        vaultId: String,
        hostId: String?,
        notePath: String,
        asOfDate: String = StudyCardScheduler.formatLocalIsoDate(),
    ) {
        val startGen = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked = cur.isLocked) ||
                profile == null ||
                !NativeNotesPathPolicy.isMarkdownPath(notePath)
            ) {
                _state.value = cur.copy(
                    lessonContextVaultId = null,
                    lessonContextPath = null,
                    lessonContext = null,
                    isLoadingLessonContext = false,
                )
                return
            }
            _state.value = cur.copy(
                isLoadingLessonContext = true,
                masteryConflictMessage = null,
                masteryErrorMessage = null,
            )
            stateGeneration
        }
        try {
            val ctx = service.fetchNoteLearningContext(profile!!, vaultId, hostId, notePath, asOfDate)
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != startGen) return
                _state.value = cur.copy(
                    lessonContextVaultId = vaultId,
                    lessonContextPath = notePath,
                    lessonContext = ctx,
                    isLoadingLessonContext = false,
                )
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeNotesError) {
            if (err == NativeNotesError.Unauthorized) {
                val notify = synchronized(lock) {
                    if (_state.value.isLocked || stateGeneration != startGen) false
                    else {
                        stateGeneration += 1L
                        _state.value = NativeNotesTier2UiState(isLocked = _state.value.isLocked)
                        true
                    }
                }
                if (notify) onUnauthorized?.invoke()
            } else {
                synchronized(lock) {
                    val cur = _state.value
                    if (!cur.isLocked && stateGeneration == startGen) {
                        _state.value = cur.copy(lessonContext = null, isLoadingLessonContext = false)
                    }
                }
            }
        } catch (_: Exception) {
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked && stateGeneration == startGen) {
                    _state.value = cur.copy(lessonContext = null, isLoadingLessonContext = false)
                }
            }
        }
    }

    suspend fun updateMastery(
        profile: ServerProfile?,
        vaultId: String,
        hostId: String?,
        notePath: String,
        mastery: Int,
        baseVersion: String?,
        asOfDate: String = StudyCardScheduler.formatLocalIsoDate(),
    ): NativeMasteryUpdateOutcome {
        val startGen = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked = cur.isLocked) || profile == null) {
                return NativeMasteryUpdateOutcome.DeniedWhileLocked
            }
            _state.value = cur.copy(
                isUpdatingMastery = true,
                masteryConflictMessage = null,
                masteryErrorMessage = null,
            )
            stateGeneration
        }
        val nextReview = NativeMasteryLevelMeta.suggestedNextReviewDate(mastery, asOfDate)
        val outcome = service.updateNoteMastery(
            profile = profile!!,
            vaultId = vaultId,
            hostId = hostId,
            path = notePath,
            mastery = mastery,
            lastReviewed = asOfDate,
            nextReview = nextReview,
            baseVersion = baseVersion,
        )
        val notifyUnauth = synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked || stateGeneration != startGen) return NativeMasteryUpdateOutcome.DeniedWhileLocked
            when (outcome) {
                is NativeMasteryUpdateOutcome.Updated -> {
                    val updatedCtx = cur.lessonContext?.takeIf { cur.lessonContextPath == notePath }?.copy(
                        mastery = outcome.result.mastery,
                        lastReviewed = outcome.result.lastReviewed,
                        nextReview = outcome.result.nextReview,
                        due = false,
                        overdueDays = 0,
                    )
                    _state.value = cur.copy(isUpdatingMastery = false, lessonContext = updatedCtx ?: cur.lessonContext)
                    false
                }
                is NativeMasteryUpdateOutcome.VersionConflict -> {
                    _state.value = cur.copy(isUpdatingMastery = false, masteryConflictMessage = outcome.message)
                    false
                }
                NativeMasteryUpdateOutcome.Unauthorized -> {
                    stateGeneration += 1L
                    _state.value = NativeNotesTier2UiState(isLocked = cur.isLocked)
                    true
                }
                NativeMasteryUpdateOutcome.DeniedWhileLocked -> {
                    stateGeneration += 1L
                    _state.value = NativeNotesTier2UiState(isLocked = cur.isLocked)
                    false
                }
                is NativeMasteryUpdateOutcome.Failed -> {
                    _state.value = cur.copy(isUpdatingMastery = false, masteryErrorMessage = outcome.message)
                    false
                }
            }
        }
        if (notifyUnauth) onUnauthorized?.invoke()
        return outcome
    }

    // ---- Vault Health ----

    suspend fun loadVaultHealth(
        profile: ServerProfile?,
        vaultId: String,
        hostId: String?,
        limit: Int = 100,
    ) {
        val startGen = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked = cur.isLocked) || profile == null) return
            _state.value = cur.copy(isLoadingVaultHealth = true, vaultHealthError = null)
            stateGeneration
        }
        try {
            val snap = service.fetchVaultHealth(profile!!, vaultId, hostId, limit)
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != startGen) return
                _state.value = cur.copy(
                    healthVaultId = vaultId,
                    vaultHealth = snap,
                    isLoadingVaultHealth = false,
                )
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeNotesError) {
            handleError(err, startGen) { cur, msg -> cur.copy(isLoadingVaultHealth = false, vaultHealthError = msg) }
        } catch (err: Exception) {
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked && stateGeneration == startGen) {
                    _state.value = cur.copy(isLoadingVaultHealth = false, vaultHealthError = err.message ?: "Failed to load vault health.")
                }
            }
        }
    }

    // ---- File Version History & Compare / Restore ----

    suspend fun loadFileVersions(
        profile: ServerProfile?,
        vaultId: String,
        hostId: String?,
        path: String,
    ) {
        val startGen = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsNativeNotesVersionHistory(isLocked = cur.isLocked) || profile == null) return
            _state.value = cur.copy(isLoadingVersions = true, versionsError = null, versionStatusMessage = null)
            stateGeneration
        }
        try {
            val snap = service.listFileVersions(profile!!, vaultId, hostId, path)
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != startGen) return
                _state.value = cur.copy(versionsPath = path, fileVersions = snap, isLoadingVersions = false)
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeNotesError) {
            handleError(err, startGen) { cur, msg -> cur.copy(isLoadingVersions = false, versionsError = msg) }
        } catch (err: Exception) {
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked && stateGeneration == startGen) {
                    _state.value = cur.copy(isLoadingVersions = false, versionsError = err.message ?: "Failed to load versions.")
                }
            }
        }
    }

    suspend fun compareVersion(
        profile: ServerProfile?,
        vaultId: String,
        hostId: String?,
        beforeVersionId: String?,
        afterVersionId: String,
    ): NativeDocVersionCompareSnapshot? {
        val startGen = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsNativeNotesVersionHistory(isLocked = cur.isLocked) || profile == null) return null
            _state.value = cur.copy(isLoadingCompare = true, versionsError = null)
            stateGeneration
        }
        return try {
            val cmp = service.compareFileVersions(profile!!, vaultId, hostId, beforeVersionId, afterVersionId)
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != startGen) return null
                _state.value = cur.copy(activeVersionCompare = cmp, isLoadingCompare = false)
            }
            cmp
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeNotesError) {
            handleError(err, startGen) { cur, msg -> cur.copy(isLoadingCompare = false, versionsError = msg) }
            null
        } catch (err: Exception) {
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked && stateGeneration == startGen) {
                    _state.value = cur.copy(isLoadingCompare = false, versionsError = err.message ?: "Compare failed.")
                }
            }
            null
        }
    }

    suspend fun restoreVersion(
        profile: ServerProfile?,
        vaultId: String,
        hostId: String?,
        versionId: String,
        target: String = "version",
        explicitConfirmation: Boolean,
    ): NativeDocRestoreVersionResult? {
        if (!explicitConfirmation) {
            synchronized(lock) {
                _state.value = _state.value.copy(
                    versionsError = "Explicit confirmation is required before restoring a version.",
                )
            }
            return null
        }
        val startGen = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsNativeNotesVersionHistory(isLocked = cur.isLocked) || profile == null) return null
            _state.value = cur.copy(isRestoringVersion = true, versionsError = null, versionStatusMessage = null)
            stateGeneration
        }
        return try {
            val res = service.restoreFileVersion(profile!!, vaultId, hostId, versionId, target)
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != startGen) return null
                _state.value = cur.copy(isRestoringVersion = false, versionStatusMessage = "Restored version cleanly.")
            }
            res
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeNotesError) {
            handleError(err, startGen) { cur, msg -> cur.copy(isRestoringVersion = false, versionsError = msg) }
            null
        } catch (err: Exception) {
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked && stateGeneration == startGen) {
                    _state.value = cur.copy(isRestoringVersion = false, versionsError = err.message ?: "Restore failed.")
                }
            }
            null
        }
    }

    // ---- Vault Settings & Knowledge Config ----

    suspend fun loadVaultSettings(
        profile: ServerProfile?,
        vaultId: String,
        hostId: String?,
    ) {
        val startGen = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsNativeNotesVaultSettings(isLocked = cur.isLocked) || profile == null) return
            _state.value = cur.copy(isLoadingSettings = true, settingsErrorMessage = null, settingsStatusMessage = null)
            stateGeneration
        }
        try {
            val (detail, config) = coroutineScope {
                val d = async { service.fetchVaultSettingsDetail(profile!!, vaultId, hostId) }
                val c = async { service.fetchVaultConfig(profile!!, vaultId, hostId) }
                d.await() to c.await()
            }
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != startGen) return
                _state.value = cur.copy(
                    settingsVaultId = vaultId,
                    vaultDetail = detail,
                    vaultConfig = config,
                    isLoadingSettings = false,
                )
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeNotesError) {
            handleError(err, startGen) { cur, msg -> cur.copy(isLoadingSettings = false, settingsErrorMessage = msg) }
        } catch (err: Exception) {
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked && stateGeneration == startGen) {
                    _state.value = cur.copy(isLoadingSettings = false, settingsErrorMessage = err.message ?: "Failed to load settings.")
                }
            }
        }
    }

    suspend fun patchVaultSettings(
        profile: ServerProfile?,
        vaultId: String,
        hostId: String?,
        patch: NativeVaultSettingsPatch,
        explicitAutoApproveConfirmation: Boolean = false,
        successMessage: String? = "Vault settings updated.",
    ): NativeVaultSettingsDetail? {
        if (patch.autoApproveEdits == true && !explicitAutoApproveConfirmation) {
            synchronized(lock) {
                _state.value = _state.value.copy(
                    settingsErrorMessage = "Explicit confirmation is required before enabling auto-approve edits.",
                )
            }
            return null
        }
        val startGen = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsNativeNotesVaultSettings(isLocked = cur.isLocked) || profile == null) return null
            _state.value = cur.copy(isSavingSettings = true, settingsErrorMessage = null, settingsStatusMessage = null)
            stateGeneration
        }
        return try {
            val updated = service.patchVaultSettings(profile!!, vaultId, hostId, patch)
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != startGen) return null
                _state.value = cur.copy(
                    settingsVaultId = vaultId,
                    vaultDetail = updated,
                    isSavingSettings = false,
                    settingsStatusMessage = successMessage,
                )
            }
            updated
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeNotesError) {
            handleError(err, startGen) { cur, msg -> cur.copy(isSavingSettings = false, settingsErrorMessage = msg) }
            null
        } catch (err: Exception) {
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked && stateGeneration == startGen) {
                    _state.value = cur.copy(isSavingSettings = false, settingsErrorMessage = err.message ?: "Save failed.")
                }
            }
            null
        }
    }

    suspend fun patchKnowledgeConfig(
        profile: ServerProfile?,
        vaultId: String,
        hostId: String?,
        patch: NativeVaultKnowledgeConfigPatch,
    ): NativeVaultConfigSnapshot? {
        val (startGen, baseVersion) = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsNativeNotesVaultSettings(isLocked = cur.isLocked) || profile == null) return null
            if (cur.vaultConfig?.readOnly == true) {
                _state.value = cur.copy(settingsErrorMessage = cur.vaultConfig.error ?: "Vault config is read-only.")
                return null
            }
            _state.value = cur.copy(isSavingSettings = true, settingsErrorMessage = null, settingsStatusMessage = null)
            stateGeneration to cur.vaultConfig?.version
        }
        return try {
            val updated = service.patchVaultKnowledgeConfig(profile!!, vaultId, hostId, baseVersion, patch)
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != startGen) return null
                _state.value = cur.copy(
                    settingsVaultId = vaultId,
                    vaultConfig = updated,
                    isSavingSettings = false,
                    settingsStatusMessage = "Knowledge Studio settings saved.",
                )
            }
            updated
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeNotesError) {
            handleError(err, startGen) { cur, msg -> cur.copy(isSavingSettings = false, settingsErrorMessage = msg) }
            null
        } catch (err: Exception) {
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked && stateGeneration == startGen) {
                    _state.value = cur.copy(isSavingSettings = false, settingsErrorMessage = err.message ?: "Save failed.")
                }
            }
            null
        }
    }

    suspend fun retryIndexing(profile: ServerProfile?, vaultId: String, hostId: String?) {
        val startGen = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsNativeNotesVaultSettings(isLocked = cur.isLocked) || profile == null) return
            _state.value = cur.copy(isSavingSettings = true, settingsErrorMessage = null)
            stateGeneration
        }
        try {
            val updated = service.retryVaultIndexing(profile!!, vaultId, hostId)
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked && stateGeneration == startGen) {
                    _state.value = cur.copy(vaultDetail = updated, isSavingSettings = false, settingsStatusMessage = "Resumed embedding indexing.")
                }
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: Exception) {
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked && stateGeneration == startGen) {
                    _state.value = cur.copy(isSavingSettings = false, settingsErrorMessage = err.message ?: "Retry failed.")
                }
            }
        }
    }

    suspend fun rescanVault(profile: ServerProfile?, vaultId: String, hostId: String?) {
        val startGen = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsNativeNotesVaultSettings(isLocked = cur.isLocked) || profile == null) return
            _state.value = cur.copy(isSavingSettings = true, settingsErrorMessage = null)
            stateGeneration
        }
        try {
            service.rescanVault(profile!!, vaultId, hostId)
            val fresh = service.fetchVaultSettingsDetail(profile, vaultId, hostId)
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked && stateGeneration == startGen) {
                    _state.value = cur.copy(vaultDetail = fresh, isSavingSettings = false, settingsStatusMessage = "Vault rescan complete.")
                }
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: Exception) {
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked && stateGeneration == startGen) {
                    _state.value = cur.copy(isSavingSettings = false, settingsErrorMessage = err.message ?: "Rescan failed.")
                }
            }
        }
    }

    // ---- Embedded Vault Chats ----

    suspend fun loadVaultChats(
        profile: ServerProfile?,
        vaultId: String,
        hostId: String?,
    ) {
        val startGen = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsNativeNotesVaultChat(isLocked = cur.isLocked) || profile == null) return
            _state.value = cur.copy(isLoadingVaultChats = true, vaultChatsError = null)
            stateGeneration
        }
        try {
            val snap = service.fetchVaultChats(profile!!, vaultId, hostId)
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != startGen) return
                _state.value = cur.copy(chatsVaultId = vaultId, vaultChats = snap, isLoadingVaultChats = false)
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeNotesError) {
            handleError(err, startGen) { cur, msg -> cur.copy(isLoadingVaultChats = false, vaultChatsError = msg) }
        } catch (err: Exception) {
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked && stateGeneration == startGen) {
                    _state.value = cur.copy(isLoadingVaultChats = false, vaultChatsError = err.message ?: "Failed to load vault chats.")
                }
            }
        }
    }

    suspend fun createVaultPlannerChat(
        profile: ServerProfile?,
        vaultId: String,
        hostId: String?,
    ): NativeVaultPlannerChatItem? {
        val startGen = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsNativeNotesVaultChat(isLocked = cur.isLocked) || profile == null) return null
            _state.value = cur.copy(isCreatingVaultChat = true, vaultChatsError = null)
            stateGeneration
        }
        return try {
            val created = service.createVaultPlannerChat(profile!!, vaultId, hostId)
            val stillValid = synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != startGen) false
                else {
                    _state.value = cur.copy(isCreatingVaultChat = false)
                    true
                }
            }
            if (!stillValid) return null
            loadVaultChats(profile, vaultId, hostId)
            created
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeNotesError) {
            handleError(err, startGen) { cur, msg -> cur.copy(isCreatingVaultChat = false, vaultChatsError = msg) }
            null
        } catch (err: Exception) {
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked && stateGeneration == startGen) {
                    _state.value = cur.copy(isCreatingVaultChat = false, vaultChatsError = err.message ?: "Failed to create chat.")
                }
            }
            null
        }
    }

    private fun handleError(
        err: NativeNotesError,
        startGen: Long,
        onNonAuthError: (NativeNotesTier2UiState, String) -> NativeNotesTier2UiState,
    ) {
        if (err == NativeNotesError.Unauthorized) {
            val notify = synchronized(lock) {
                if (_state.value.isLocked || stateGeneration != startGen) false
                else {
                    stateGeneration += 1L
                    _state.value = NativeNotesTier2UiState(isLocked = _state.value.isLocked)
                    true
                }
            }
            if (notify) onUnauthorized?.invoke()
        } else {
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked && stateGeneration == startGen) {
                    _state.value = onNonAuthError(cur, err.userMessage)
                }
            }
        }
    }
}
