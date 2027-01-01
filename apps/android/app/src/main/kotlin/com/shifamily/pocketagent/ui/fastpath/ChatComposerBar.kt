package com.shifamily.pocketagent.ui.fastpath

import android.content.pm.PackageManager
import android.view.KeyCharacterMap
import android.view.KeyEvent as AndroidKeyEvent
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowForward
import androidx.compose.material.icons.automirrored.rounded.InsertDriveFile
import androidx.compose.material.icons.automirrored.rounded.Send
import androidx.compose.material.icons.rounded.Add
import androidx.compose.material.icons.rounded.ArrowDownward
import androidx.compose.material.icons.rounded.ArrowUpward
import androidx.compose.material.icons.rounded.AttachFile
import androidx.compose.material.icons.rounded.CameraAlt
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.DeleteOutline
import androidx.compose.material.icons.rounded.DocumentScanner
import androidx.compose.material.icons.rounded.Edit
import androidx.compose.material.icons.rounded.FolderOpen
import androidx.compose.material.icons.rounded.GraphicEq
import androidx.compose.material.icons.rounded.History
import androidx.compose.material.icons.rounded.Info
import androidx.compose.material.icons.rounded.Mic
import androidx.compose.material.icons.rounded.PhotoLibrary
import androidx.compose.material.icons.rounded.Search
import androidx.compose.material.icons.rounded.Shield
import androidx.compose.material.icons.rounded.Stop
import androidx.compose.material.icons.rounded.TextFields
import androidx.compose.material.icons.rounded.Tune
import androidx.compose.material.icons.rounded.VerifiedUser
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.isAltPressed
import androidx.compose.ui.input.key.isCtrlPressed
import androidx.compose.ui.input.key.isMetaPressed
import androidx.compose.ui.input.key.isShiftPressed
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.OffsetMapping
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.input.TransformedText
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import com.shifamily.pocketagent.core.AppLockPolicy
import com.shifamily.pocketagent.core.ComposerApprovalMode
import com.shifamily.pocketagent.core.ComposerStatusLine
import com.shifamily.pocketagent.core.ComposerStatusTone
import com.shifamily.pocketagent.core.FastPathTargetSelection
import com.shifamily.pocketagent.core.NativeAgentModeInfo
import com.shifamily.pocketagent.core.NativeAutocompleteDevice
import com.shifamily.pocketagent.core.NativeAutocompleteSource
import com.shifamily.pocketagent.core.NativeChatHeaderFormatter
import com.shifamily.pocketagent.core.NativeChatModelInfo
import com.shifamily.pocketagent.core.NativeChatPromptHistoryNavigator
import com.shifamily.pocketagent.core.NativeChatStore
import com.shifamily.pocketagent.core.NativeChatUiState
import com.shifamily.pocketagent.core.NativeFileMentionEngine
import com.shifamily.pocketagent.core.NativeFrecencyScorer
import com.shifamily.pocketagent.core.NativeInlineCompletion
import com.shifamily.pocketagent.core.NativeInlineCompletionCaret
import com.shifamily.pocketagent.core.NativeInlineCompletionKey
import com.shifamily.pocketagent.core.NativeInlineCompletionKeyAction
import com.shifamily.pocketagent.core.NativeInlineCompletionKeyEvent
import com.shifamily.pocketagent.core.NativeInlineCompletionResolver
import com.shifamily.pocketagent.core.NativePromptHistoryEntry
import com.shifamily.pocketagent.core.NativePromptQueueMoveDirection
import com.shifamily.pocketagent.core.NativeQueuedPromptItem
import com.shifamily.pocketagent.core.NativeQueuedPromptOrigin
import com.shifamily.pocketagent.core.NativeSlashCommandEngine
import com.shifamily.pocketagent.core.NativeSlashCommandInfo
import com.shifamily.pocketagent.core.NativeUsageProviderSnapshot
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.fastpath.SharedPreferencesWordCompletionPreferenceStore
import com.shifamily.pocketagent.fastpath.WordCompletionPreferenceBus
import com.shifamily.pocketagent.ui.theme.PocketColors
import com.shifamily.pocketagent.ui.theme.LocalPocketColors

/** Stable callback holder for [ChatComposerBar] to prevent bloated Compose lambdas (DEX VerifyError hygiene). */
@Immutable
data class ChatComposerCallbacks(
    val onUpdateDraft: (String) -> Unit,
    val onSendOrSubmit: () -> Unit,
    val onInterrupt: () -> Unit,
    val onRemoveAttachment: (String) -> Unit,
    val onOpenChooseFiles: (() -> Unit)?,
    val onOpenPhotoPicker: (() -> Unit)?,
    val onOpenCamera: (() -> Unit)?,
    val onOpenDocScanner: (() -> Unit)?,
    val onOpenLiveTextOcr: (() -> Unit)?,
    val onOpenVoiceMode: (() -> Unit)?,
    val onToggleDictation: (() -> Unit)?,
    val onStopDictation: () -> Unit,
    val onSelectModel: (String) -> Unit,
    val onSelectEffort: (String?) -> Unit,
    val onToggleThinking: () -> Unit,
    val onSelectAgentMode: (String) -> Unit,
    val onScheduleContinueAfterLimit: () -> Unit,
    val onStopSession: () -> Unit,
    val onOpenFullWebView: () -> Unit,
    val onOpenInspector: (() -> Unit)?,
    val onClearError: () -> Unit,
    val onDismissDictationError: () -> Unit,
    val onDismissRecoveredDraft: () -> Unit,
    val onDiscardRecoveredDraft: () -> Unit,
    val onEditQueuedPrompt: ((NativeQueuedPromptItem) -> Unit)?,
    val onMoveQueuedPrompt: (NativeQueuedPromptItem, NativePromptQueueMoveDirection) -> Unit,
    val onForceQueuedPrompt: (NativeQueuedPromptItem) -> Unit,
    val onCancelQueuedPrompt: (NativeQueuedPromptItem) -> Unit,
    val onEnsureMentionFilesLoaded: () -> Unit,
    val onReportTerminalOnlyCommand: (String) -> Unit,
)

/** External picker opening triggers invoked by slash commands (`/model`, `/mode`, `/permissions`). */
enum class ComposerModalRequest {
    MODEL_PICKER,
    MODE_PICKER,
}

private val COMPOSER_MAX_WIDTH = 680.dp

/**
 * Floating M3 chat composer with priority status line, `/` slash command & `@` file mention
 * pickers (touch + IME-safe keyboard nav), always-visible Approval Mode chip + live Agent Mode
 * picker, Model / Thinking / dynamic Effort picker, `+` attach menu (including `Choose Files...`),
 * hardware Return / Shift+Return / software Return handling, prompt history navigation, and
 * in-place resume support (`PA-450`).
 */
@Composable
fun ChatComposerBar(
    chatStore: NativeChatStore,
    uiState: NativeChatUiState,
    target: FastPathTargetSelection,
    profile: ServerProfile,
    isLocked: Boolean,
    isDictationListening: Boolean,
    isDictationOnDevice: Boolean,
    dictationErrorMessage: String?,
    usageProviders: List<NativeUsageProviderSnapshot>,
    modalRequestNonce: Long,
    pendingModalRequest: ComposerModalRequest?,
    onConsumedModalRequest: () -> Unit,
    callbacks: ChatComposerCallbacks,
    modifier: Modifier = Modifier,
) {
    if (isLocked) return

    var showAttachMenu by remember { mutableStateOf(false) }
    var showApprovalMenu by remember { mutableStateOf(false) }
    var showModelPickerDialog by remember { mutableStateOf(false) }
    var showHistoryPickerSheet by remember(target.id) { mutableStateOf(false) }
    var pickerDismissedForText by remember(target.id) { mutableStateOf<String?>(null) }
    var highlightedPickerIndex by remember(target.id) { mutableIntStateOf(0) }
    val historyNavigator = remember(target.id) { NativeChatPromptHistoryNavigator() }

    val context = LocalContext.current
    val configuration = LocalConfiguration.current
    val wordCompletionPrefs = remember(context) { SharedPreferencesWordCompletionPreferenceStore(context) }
    val busWordCompletion by WordCompletionPreferenceBus.enabledFlow.collectAsState()
    val wordCompletionEnabled = busWordCompletion ?: remember(wordCompletionPrefs) {
        wordCompletionPrefs.loadEnabled()
    }
    val autocompleteDevice = remember(context, configuration.smallestScreenWidthDp) {
        val isPc = context.packageManager.hasSystemFeature(PackageManager.FEATURE_PC)
        when {
            isPc -> NativeAutocompleteDevice.DESKTOP
            configuration.smallestScreenWidthDp >= 600 -> NativeAutocompleteDevice.TABLET
            else -> NativeAutocompleteDevice.PHONE
        }
    }

    LaunchedEffect(chatStore, autocompleteDevice, wordCompletionEnabled) {
        chatStore.configureAutocomplete(
            device = autocompleteDevice,
            wordCompletionEnabled = wordCompletionEnabled,
        )
    }

    // TextFieldValue tracks IME composition cleanly so hardware keys never hijack active composition.
    var textFieldValue by remember(target.id) {
        mutableStateOf(
            TextFieldValue(
                text = uiState.draftText,
                selection = TextRange(uiState.draftText.length),
            ),
        )
    }

    LaunchedEffect(uiState.draftText) {
        if (textFieldValue.text != uiState.draftText) {
            textFieldValue = TextFieldValue(
                text = uiState.draftText,
                selection = TextRange(uiState.draftText.length),
            )
            historyNavigator.handleDraftDidChange(uiState.draftText, uiState.sentPromptHistory)
        }
    }

    LaunchedEffect(modalRequestNonce, pendingModalRequest) {
        when (pendingModalRequest) {
            ComposerModalRequest.MODEL_PICKER -> {
                showModelPickerDialog = true
                onConsumedModalRequest()
            }
            ComposerModalRequest.MODE_PICKER -> {
                showApprovalMenu = true
                onConsumedModalRequest()
            }
            null -> Unit
        }
    }

    val cannotResumeReason = remember(uiState.resumeState) {
        (uiState.resumeState as? com.shifamily.pocketagent.core.NativeChatResumeState.CannotResume)?.reason
    }

    val statusLine = remember(
        isLocked,
        target,
        uiState.sessionIsLive,
        uiState.connectionBadgeState,
        uiState.isReconnecting,
        uiState.isBootResuming,
        uiState.resumeState,
        uiState.effectiveRateLimit,
        uiState.rateLimitScheduledSuccess,
        uiState.errorMessage,
        dictationErrorMessage,
        uiState.contextUsage,
        usageProviders,
        profile,
        uiState.effectiveAgentId,
        uiState.draftRecoveredBanner,
        cannotResumeReason,
    ) {
        ComposerStatusLine.build(
            isLocked = isLocked,
            isCodingSession = target is FastPathTargetSelection.CodingSession,
            isPlannerChat = target is FastPathTargetSelection.PlannerChat,
            sessionIsLive = uiState.sessionIsLive,
            connectionState = uiState.connectionBadgeState,
            isReconnecting = uiState.isReconnecting,
            isResuming = uiState.isBootResuming,
            resumingReason = (uiState.resumeState as? com.shifamily.pocketagent.core.NativeChatResumeState.BootResuming)?.reason,
            rateLimit = uiState.effectiveRateLimit,
            rateLimitScheduledSuccess = uiState.rateLimitScheduledSuccess,
            chatErrorMessage = uiState.errorMessage,
            dictationErrorMessage = dictationErrorMessage,
            contextUsage = uiState.contextUsage,
            usageProviders = usageProviders,
            isHub = profile.kind == com.shifamily.pocketagent.core.ServerKind.HUB,
            selectedHostId = target.hostId,
            activeAgentId = uiState.effectiveAgentId,
            hasRecoveredDraft = uiState.draftRecoveredBanner,
            cannotResumeReason = cannotResumeReason,
        )
    }

    val approvalMode = remember(
        isLocked,
        target,
        uiState.sessionMetadata,
        uiState.effectiveModeId,
        uiState.currentModeInfo,
        uiState.plannerMetadata,
        uiState.attachedDocWorkspace,
        uiState.sessionIsLive,
        uiState.connectionBadgeState,
        uiState.availableModes,
    ) {
        ComposerApprovalMode.resolve(
            isLocked = isLocked,
            target = target,
            sessionMetadata = uiState.sessionMetadata,
            effectiveModeId = uiState.effectiveModeId,
            currentModeLabel = uiState.currentModeInfo?.name,
            plannerMetadata = uiState.plannerMetadata,
            attachedDocWorkspace = uiState.attachedDocWorkspace,
            sessionIsLive = uiState.sessionIsLive,
            connectionState = uiState.connectionBadgeState,
            availableModes = uiState.availableModes,
        )
    }

    // Slash command and @ file mention autocomplete state
    val slashResolution = uiState.effectiveSlashCommandsResolution
    val rawSlashFragment = if (uiState.showsComposer) NativeSlashCommandEngine.slashFragment(uiState.draftText) else null
    val slashMatches = remember(rawSlashFragment, slashResolution.commands) {
        if (rawSlashFragment != null) {
            NativeSlashCommandEngine.filterCommands(slashResolution.commands, rawSlashFragment, max = 12)
        } else {
            emptyList()
        }
    }
    val rawMentionFragment = if (uiState.showsComposer && rawSlashFragment == null) {
        NativeFileMentionEngine.mentionFragment(uiState.draftText)
    } else {
        null
    }
    val mentionMatches = remember(rawMentionFragment, uiState.mentionableWorkspaceFiles) {
        if (rawMentionFragment != null) {
            NativeFileMentionEngine.filterWorkspaceFiles(uiState.mentionableWorkspaceFiles, rawMentionFragment)
        } else {
            emptyList()
        }
    }

    val isPickerDismissed = pickerDismissedForText == uiState.draftText
    val showSlashPicker = !isPickerDismissed && rawSlashFragment != null && slashMatches.isNotEmpty()
    val showMentionPicker = !isPickerDismissed && !showSlashPicker && rawMentionFragment != null &&
        (mentionMatches.isNotEmpty() || uiState.isLoadingMentionFiles)

    LaunchedEffect(rawMentionFragment) {
        if (rawMentionFragment != null) {
            callbacks.onEnsureMentionFilesLoaded()
        }
    }

    LaunchedEffect(rawSlashFragment, rawMentionFragment, slashMatches.size, mentionMatches.size) {
        highlightedPickerIndex = 0
    }

    val composerInputEnabled = !uiState.isResumingSession && cannotResumeReason == null

    LaunchedEffect(
        textFieldValue.selection,
        textFieldValue.composition,
        composerInputEnabled,
        showSlashPicker,
        showMentionPicker,
        showHistoryPickerSheet,
        isDictationListening,
    ) {
        chatStore.updateAutocompleteComposerContext(
            caret = NativeInlineCompletionCaret(
                selectionStart = textFieldValue.selection.min,
                selectionEnd = textFieldValue.selection.max,
            ),
            isComposing = textFieldValue.composition != null,
            disabled = !composerInputEnabled,
            slashPickerOpen = showSlashPicker,
            mentionPickerOpen = showMentionPicker,
            historyPickerOpen = showHistoryPickerSheet,
            isVoiceRecording = isDictationListening,
            isTranscribing = false,
        )
    }

    fun handleInlineCompletionAction(action: NativeInlineCompletionKeyAction): Boolean {
        if (isLocked) return false
        return when (action) {
            NativeInlineCompletionKeyAction.ACCEPT_ALL -> chatStore.acceptInlineCompletionFull()
            NativeInlineCompletionKeyAction.ACCEPT_WORD -> chatStore.acceptInlineCompletionNextWord()
            NativeInlineCompletionKeyAction.DISMISS -> chatStore.dismissInlineCompletion()
        }
    }

    fun applySlashCommandPick(cmd: NativeSlashCommandInfo) {
        if (cmd.isTerminalOnly) {
            callbacks.onReportTerminalOnlyCommand(cmd.unavailableReasonText)
            return
        }
        val picked = NativeSlashCommandEngine.pickText(cmd) ?: return
        pickerDismissedForText = null
        callbacks.onUpdateDraft(picked)
    }

    fun applyFileMentionPick(filePath: String) {
        val updated = NativeFileMentionEngine.applyMentionPick(uiState.draftText, filePath)
        pickerDismissedForText = null
        callbacks.onUpdateDraft(updated)
    }

    Box(
        modifier = modifier
            .fillMaxWidth()
            .background(LocalPocketColors.current.Background),
        contentAlignment = Alignment.Center,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .widthIn(max = COMPOSER_MAX_WIDTH)
                .padding(horizontal = 10.dp, vertical = 6.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            // ---- 1. Floating `/` Slash Command or `@` File Mention Picker ----
            if (showSlashPicker) {
                SlashCommandPickerCard(
                    commands = slashMatches,
                    highlightedIndex = highlightedPickerIndex.coerceIn(0, (slashMatches.size - 1).coerceAtLeast(0)),
                    staleNotice = slashResolution.staleNotice,
                    agentId = uiState.effectiveAgentId,
                    isPlannerChat = target.isPlannerChat,
                    onPick = ::applySlashCommandPick,
                )
            } else if (showMentionPicker) {
                FileMentionPickerCard(
                    files = mentionMatches,
                    highlightedIndex = highlightedPickerIndex.coerceIn(0, (mentionMatches.size - 1).coerceAtLeast(0)),
                    isLoading = uiState.isLoadingMentionFiles,
                    onPick = ::applyFileMentionPick,
                )
            }

            // ---- 2. Single Highest-Priority Status Line Above Composer ----
            if (statusLine != null) {
                ComposerStatusLineBar(
                    statusLine = statusLine,
                    isSchedulingContinue = uiState.isSchedulingRateLimitContinue,
                    isStoppingSession = uiState.isStoppingSession,
                    callbacks = callbacks,
                )
            }

            // ---- 3. Floating M3 Composer Card (enabled for live + in-place resume) ----
            if (uiState.showsComposer) {
                Surface(
                    color = LocalPocketColors.current.Background,
                    shadowElevation = 3.dp,
                    border = BorderStroke(1.dp, LocalPocketColors.current.BorderStrong),
                    shape = RoundedCornerShape(18.dp),
                    modifier = Modifier
                        .fillMaxWidth()
                        .testTag("fastpath.chat.composer"),
                ) {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 10.dp, vertical = 8.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        // Queued prompts tray
                        if (uiState.queuedPrompts.isNotEmpty()) {
                            ChatPromptQueueTray(
                                items = uiState.queuedPrompts,
                                isMutating = uiState.isMutatingQueue,
                                canMoveUp = { item ->
                                    chatStore.canMoveQueuedPrompt(item.id, NativePromptQueueMoveDirection.UP)
                                },
                                canMoveDown = { item ->
                                    chatStore.canMoveQueuedPrompt(item.id, NativePromptQueueMoveDirection.DOWN)
                                },
                                onMoveUp = { item -> callbacks.onMoveQueuedPrompt(item, NativePromptQueueMoveDirection.UP) },
                                onMoveDown = { item -> callbacks.onMoveQueuedPrompt(item, NativePromptQueueMoveDirection.DOWN) },
                                onEdit = callbacks.onEditQueuedPrompt,
                                onForceSend = callbacks.onForceQueuedPrompt,
                                onCancel = callbacks.onCancelQueuedPrompt,
                            )
                        } else if (uiState.queuedPromptCount > 0) {
                            Text(
                                text = "${uiState.queuedPromptCount} prompt${if (uiState.queuedPromptCount == 1) "" else "s"} queued",
                                style = MaterialTheme.typography.labelSmall,
                                color = LocalPocketColors.current.Accent,
                                fontWeight = FontWeight.Medium,
                                modifier = Modifier.padding(horizontal = 6.dp),
                            )
                        }

                        // Staged attachment chips
                        if (uiState.stagedAttachments.isNotEmpty()) {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .horizontalScroll(rememberScrollState()),
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                uiState.stagedAttachments.forEach { att ->
                                    Surface(
                                        shape = RoundedCornerShape(10.dp),
                                        color = LocalPocketColors.current.Elevated,
                                        border = BorderStroke(1.dp, LocalPocketColors.current.Border),
                                    ) {
                                        Row(
                                            modifier = Modifier.padding(start = 8.dp, end = 2.dp),
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                                        ) {
                                            Icon(
                                                imageVector = Icons.Rounded.AttachFile,
                                                contentDescription = null,
                                                tint = LocalPocketColors.current.Accent,
                                                modifier = Modifier.size(14.dp),
                                            )
                                            Text(
                                                text = att.safeFileName,
                                                style = MaterialTheme.typography.labelSmall,
                                                color = LocalPocketColors.current.Text,
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis,
                                                modifier = Modifier.widthIn(max = 150.dp),
                                            )
                                            IconButton(
                                                onClick = { callbacks.onRemoveAttachment(att.id) },
                                                modifier = Modifier.size(48.dp),
                                            ) {
                                                Icon(
                                                    imageVector = Icons.Rounded.Close,
                                                    contentDescription = "Remove ${att.safeFileName}",
                                                    tint = LocalPocketColors.current.TextDim,
                                                    modifier = Modifier.size(16.dp),
                                                )
                                            }
                                        }
                                    }
                                }
                            }
                        }

                        // Active dictation listening strip
                        if (isDictationListening) {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clip(RoundedCornerShape(10.dp))
                                    .background(LocalPocketColors.current.Accent.copy(alpha = 0.08f))
                                    .padding(horizontal = 10.dp, vertical = 4.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.SpaceBetween,
                            ) {
                                Text(
                                    text = if (isDictationOnDevice) {
                                        "Listening (On-Device)…"
                                    } else {
                                        "Listening (Cloud Speech)…"
                                    },
                                    style = MaterialTheme.typography.labelSmall,
                                    color = LocalPocketColors.current.Accent,
                                    fontWeight = FontWeight.Medium,
                                )
                                TextButton(
                                    onClick = callbacks.onStopDictation,
                                    modifier = Modifier.heightIn(min = 48.dp),
                                ) {
                                    Text("Done", style = MaterialTheme.typography.labelSmall)
                                }
                            }
                        }

                        // Inline ghost-text touch accept chip (phone, foldable, and tablet touch typing, PA-460)
                        val activeCompletion = uiState.inlineCompletion
                        if (activeCompletion != null && composerInputEnabled && !isLocked && !showHistoryPickerSheet) {
                            InlineCompletionTouchChipBar(
                                completion = activeCompletion,
                                currentTextIsEmpty = textFieldValue.text.isEmpty(),
                                onAcceptFull = { handleInlineCompletionAction(NativeInlineCompletionKeyAction.ACCEPT_ALL) },
                                onAcceptWord = { handleInlineCompletionAction(NativeInlineCompletionKeyAction.ACCEPT_WORD) },
                                onDismiss = { handleInlineCompletionAction(NativeInlineCompletionKeyAction.DISMISS) },
                            )
                        }

                        // Multi-line composer text input with inline ghost-text VisualTransformation,
                        // IME composition guard & hardware key handling (PA-460)
                        val composerPlaceholder = when {
                            uiState.isResumingSession -> "Resuming session…"
                            uiState.canResumeInComposer && target is FastPathTargetSelection.Conversation ->
                                "Continue conversation…"
                            uiState.canResumeInComposer -> "Continue session…"
                            uiState.isStreaming -> "Queue follow-up prompt…"
                            else -> "Message ${target.displayTitle}…"
                        }
                        val ghostColor = LocalPocketColors.current.TextDim.copy(alpha = 0.55f)
                        val showInlineGhost = activeCompletion != null &&
                            textFieldValue.composition == null &&
                            textFieldValue.selection.collapsed &&
                            textFieldValue.selection.end == textFieldValue.text.length &&
                            composerInputEnabled &&
                            !isLocked &&
                            !showHistoryPickerSheet
                        val ghostRemainder = if (showInlineGhost) {
                            activeCompletion.displayRemainder
                        } else {
                            ""
                        }
                        val inlineGhostTransformation = remember(
                            ghostRemainder,
                            ghostColor,
                        ) {
                            if (ghostRemainder.isNotEmpty()) {
                                InlineGhostVisualTransformation(
                                    displayRemainder = ghostRemainder,
                                    ghostColor = ghostColor,
                                )
                            } else {
                                VisualTransformation.None
                            }
                        }

                        OutlinedTextField(
                            value = textFieldValue,
                            onValueChange = { updated ->
                                textFieldValue = updated
                                if (updated.text != uiState.draftText) {
                                    pickerDismissedForText = null
                                    showHistoryPickerSheet = false
                                    callbacks.onUpdateDraft(updated.text)
                                    historyNavigator.handleDraftDidChange(updated.text, uiState.sentPromptHistory)
                                }
                            },
                            enabled = composerInputEnabled,
                            visualTransformation = inlineGhostTransformation,
                            placeholder = if (showInlineGhost && textFieldValue.text.isEmpty()) {
                                null
                            } else {
                                {
                                    Text(
                                        text = composerPlaceholder,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                            },
                            maxLines = 6,
                            keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences),
                            shape = RoundedCornerShape(12.dp),
                            colors = OutlinedTextFieldDefaults.colors(
                                focusedBorderColor = LocalPocketColors.current.Accent,
                                unfocusedBorderColor = LocalPocketColors.current.Border,
                                focusedContainerColor = LocalPocketColors.current.Elevated.copy(alpha = 0.35f),
                                unfocusedContainerColor = LocalPocketColors.current.Elevated.copy(alpha = 0.35f),
                            ),
                            modifier = Modifier
                                .fillMaxWidth()
                                .onFocusChanged { focusState ->
                                    if (focusState.isFocused && !isLocked) {
                                        chatStore.handleComposerFocusGained(profile)
                                    }
                                }
                                .onPreviewKeyEvent { keyEvent ->
                                    if (keyEvent.type != KeyEventType.KeyDown) return@onPreviewKeyEvent false
                                    // IME guard: NEVER intercept keys while an IME composition span is active!
                                    if (textFieldValue.composition != null) return@onPreviewKeyEvent false

                                    val nativeEvent = keyEvent.nativeKeyEvent
                                    val isHardwareKey =
                                        nativeEvent.deviceId != KeyCharacterMap.VIRTUAL_KEYBOARD &&
                                            (nativeEvent.flags and AndroidKeyEvent.FLAG_SOFT_KEYBOARD) == 0

                                    // 1. Picker keyboard navigation
                                    if (showSlashPicker || showMentionPicker) {
                                        val count = if (showSlashPicker) slashMatches.size else mentionMatches.size
                                        when (keyEvent.key) {
                                            Key.DirectionUp -> {
                                                if (count > 0) {
                                                    highlightedPickerIndex =
                                                        if (highlightedPickerIndex <= 0) count - 1 else highlightedPickerIndex - 1
                                                }
                                                return@onPreviewKeyEvent true
                                            }
                                            Key.DirectionDown -> {
                                                if (count > 0) {
                                                    highlightedPickerIndex = (highlightedPickerIndex + 1) % count
                                                }
                                                return@onPreviewKeyEvent true
                                            }
                                            Key.Escape -> {
                                                pickerDismissedForText = uiState.draftText
                                                return@onPreviewKeyEvent true
                                            }
                                            Key.Tab, Key.Enter, Key.NumPadEnter -> {
                                                if (count > 0 && !keyEvent.isShiftPressed) {
                                                    val idx = highlightedPickerIndex.coerceIn(0, count - 1)
                                                    if (showSlashPicker) {
                                                        applySlashCommandPick(slashMatches[idx])
                                                    } else {
                                                        applyFileMentionPick(mentionMatches[idx])
                                                    }
                                                    return@onPreviewKeyEvent true
                                                }
                                            }
                                        }
                                    }

                                    // 2. Inline ghost-text hardware keyboard bindings (`Tab`, `Ctrl/Alt+→`, empty-box `→`, `Esc`, PA-460)
                                    val currentCompletion = uiState.inlineCompletion
                                    if (isHardwareKey && currentCompletion != null && !showHistoryPickerSheet) {
                                        val mappedKey = when (keyEvent.key) {
                                            Key.Tab -> NativeInlineCompletionKey.TAB
                                            Key.DirectionRight -> NativeInlineCompletionKey.ARROW_RIGHT
                                            Key.Escape -> NativeInlineCompletionKey.ESCAPE
                                            else -> NativeInlineCompletionKey.OTHER
                                        }
                                        if (mappedKey != NativeInlineCompletionKey.OTHER) {
                                            val action = NativeInlineCompletionResolver.resolveKeyAction(
                                                event = NativeInlineCompletionKeyEvent(
                                                    key = mappedKey,
                                                    shift = keyEvent.isShiftPressed,
                                                    ctrl = keyEvent.isCtrlPressed,
                                                    alt = keyEvent.isAltPressed,
                                                    meta = keyEvent.isMetaPressed,
                                                ),
                                                text = uiState.draftText,
                                                completion = currentCompletion,
                                                pickerOpen = showSlashPicker,
                                                mentionOpen = showMentionPicker,
                                                historyPickerOpen = showHistoryPickerSheet,
                                                inHistoryRecall = historyNavigator.index != null,
                                            )
                                            if (action != null && handleInlineCompletionAction(action)) {
                                                return@onPreviewKeyEvent true
                                            }
                                        }
                                    }

                                    // 3. Hardware Return sends; Shift+Return inserts newline; software IME Return inserts newline.
                                    if ((keyEvent.key == Key.Enter || keyEvent.key == Key.NumPadEnter) && isHardwareKey) {
                                        if (keyEvent.isShiftPressed) {
                                            return@onPreviewKeyEvent false
                                        }
                                        if (uiState.canSendCurrentDraft || uiState.draftText.trim().startsWith("/")) {
                                            callbacks.onSendOrSubmit()
                                            return@onPreviewKeyEvent true
                                        }
                                        return@onPreviewKeyEvent false
                                    }

                                    // 4. Hardware Up/Down prompt history navigation when pickers are closed.
                                    if (isHardwareKey && !uiState.draftText.contains('\n')) {
                                        if (keyEvent.key == Key.DirectionUp) {
                                            val step = historyNavigator.stepPrevious(
                                                currentDraft = uiState.draftText,
                                                history = uiState.sentPromptHistory,
                                            )
                                            if (step.consumed) {
                                                step.nextDraft?.let { callbacks.onUpdateDraft(it) }
                                                return@onPreviewKeyEvent true
                                            }
                                        } else if (keyEvent.key == Key.DirectionDown) {
                                            val step = historyNavigator.stepNext(history = uiState.sentPromptHistory)
                                            if (step.consumed) {
                                                step.nextDraft?.let { callbacks.onUpdateDraft(it) }
                                                return@onPreviewKeyEvent true
                                            }
                                        }
                                    }

                                    false
                                }
                                .testTag("fastpath.chat.composerInput"),
                        )

                        // Bottom action bar: +, Approval Mode, Model/Effort, spacer, Dictate, Send/Stop
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            Row(
                                modifier = Modifier
                                    .weight(1f)
                                    .horizontalScroll(rememberScrollState()),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                // '+' Attach menu including only supported actions (hidden if none supported)
                                val hasAnyAttachAction = callbacks.onOpenChooseFiles != null ||
                                    callbacks.onOpenPhotoPicker != null ||
                                    callbacks.onOpenCamera != null ||
                                    callbacks.onOpenDocScanner != null ||
                                    callbacks.onOpenLiveTextOcr != null ||
                                    callbacks.onOpenVoiceMode != null
                                if (hasAnyAttachAction) {
                                    Box {
                                        IconButton(
                                            onClick = { showAttachMenu = true },
                                            enabled = composerInputEnabled,
                                            modifier = Modifier
                                                .size(48.dp)
                                                .testTag("fastpath.chat.attachButton"),
                                        ) {
                                            Icon(
                                                imageVector = Icons.Rounded.Add,
                                                contentDescription = "Attach file, photo, or scan",
                                                tint = LocalPocketColors.current.Text,
                                            )
                                        }
                                        DropdownMenu(
                                            expanded = showAttachMenu,
                                            onDismissRequest = { showAttachMenu = false },
                                        ) {
                                            callbacks.onOpenChooseFiles?.let { onChoose ->
                                                DropdownMenuItem(
                                                    leadingIcon = { Icon(Icons.Rounded.FolderOpen, contentDescription = null) },
                                                    text = { Text("Choose Files…") },
                                                    onClick = {
                                                        showAttachMenu = false
                                                        onChoose()
                                                    },
                                                    modifier = Modifier.testTag("fastpath.chat.attach.chooseFiles"),
                                                )
                                            }
                                            callbacks.onOpenPhotoPicker?.let { onPhoto ->
                                                DropdownMenuItem(
                                                    leadingIcon = { Icon(Icons.Rounded.PhotoLibrary, contentDescription = null) },
                                                    text = { Text("Photo Library") },
                                                    onClick = {
                                                        showAttachMenu = false
                                                        onPhoto()
                                                    },
                                                )
                                            }
                                            callbacks.onOpenCamera?.let { onCamera ->
                                                DropdownMenuItem(
                                                    leadingIcon = { Icon(Icons.Rounded.CameraAlt, contentDescription = null) },
                                                    text = { Text("Camera Photo") },
                                                    onClick = {
                                                        showAttachMenu = false
                                                        onCamera()
                                                    },
                                                )
                                            }
                                            callbacks.onOpenDocScanner?.let { onScan ->
                                                DropdownMenuItem(
                                                    leadingIcon = { Icon(Icons.Rounded.DocumentScanner, contentDescription = null) },
                                                    text = { Text("Scan Document (ML Kit)") },
                                                    onClick = {
                                                        showAttachMenu = false
                                                        onScan()
                                                    },
                                                )
                                            }
                                            callbacks.onOpenLiveTextOcr?.let { onOcr ->
                                                DropdownMenuItem(
                                                    leadingIcon = { Icon(Icons.Rounded.TextFields, contentDescription = null) },
                                                    text = { Text("Live Text OCR") },
                                                    onClick = {
                                                        showAttachMenu = false
                                                        onOcr()
                                                    },
                                                )
                                            }
                                            callbacks.onOpenVoiceMode?.let { onVoice ->
                                                DropdownMenuItem(
                                                    leadingIcon = { Icon(Icons.Rounded.GraphicEq, contentDescription = null) },
                                                    text = { Text("Voice Mode") },
                                                    onClick = {
                                                        showAttachMenu = false
                                                        onVoice()
                                                    },
                                                )
                                            }
                                        }
                                    }
                                }

                                // Recent prompts picker button (PA-460, synced cross-device `/api/prompt-history`)
                                if (uiState.promptHistoryEntries.isNotEmpty() &&
                                    AppLockPolicy.allowsPromptHistoryPickerPresentation(isLocked)
                                ) {
                                    IconButton(
                                        onClick = { showHistoryPickerSheet = true },
                                        enabled = composerInputEnabled,
                                        modifier = Modifier
                                            .size(48.dp)
                                            .testTag("fastpath.chat.recentPromptsButton"),
                                    ) {
                                        Icon(
                                            imageVector = Icons.Rounded.History,
                                            contentDescription = "Recent prompts",
                                            tint = LocalPocketColors.current.TextDim,
                                        )
                                    }
                                }

                                // Always-visible Approval Mode chip + live Agent Mode picker
                                if (approvalMode != null) {
                                    ComposerApprovalModeChip(
                                        approvalMode = approvalMode,
                                        availableModes = uiState.availableModes,
                                        expanded = showApprovalMenu,
                                        onToggleExpanded = { showApprovalMenu = !showApprovalMenu },
                                        onDismiss = { showApprovalMenu = false },
                                        onSelectAgentMode = { modeId ->
                                            showApprovalMenu = false
                                            callbacks.onSelectAgentMode(modeId)
                                        },
                                    )
                                }

                                // Model / Effort / Thinking picker chip
                                val hasModelControls = uiState.effectiveModels.isNotEmpty() ||
                                    uiState.supportsEffortControl ||
                                    !uiState.resolvedModelLabel.isNullOrBlank()
                                if (hasModelControls) {
                                    val modelLabel = NativeChatHeaderFormatter.compactModelAndEffortLabel(
                                        modelLabel = uiState.resolvedModelLabel,
                                        supportsEffort = uiState.supportsEffortControl,
                                        effort = uiState.effectiveEffort,
                                        thinkingEnabled = uiState.effectiveThinkingEnabled,
                                    )
                                    Surface(
                                        shape = RoundedCornerShape(10.dp),
                                        color = LocalPocketColors.current.Elevated,
                                        border = BorderStroke(1.dp, LocalPocketColors.current.Border),
                                        modifier = Modifier
                                            .heightIn(min = 48.dp)
                                            .clip(RoundedCornerShape(10.dp))
                                            .clickable(role = Role.Button) { showModelPickerDialog = true }
                                            .testTag("fastpath.chat.modelPickerChip"),
                                    ) {
                                        Row(
                                            modifier = Modifier.padding(horizontal = 10.dp, vertical = 8.dp),
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(5.dp),
                                        ) {
                                            Icon(
                                                imageVector = Icons.Rounded.Tune,
                                                contentDescription = null,
                                                tint = LocalPocketColors.current.TextDim,
                                                modifier = Modifier.size(15.dp),
                                            )
                                            Text(
                                                text = modelLabel,
                                                style = MaterialTheme.typography.labelSmall,
                                                fontWeight = FontWeight.Medium,
                                                color = LocalPocketColors.current.Text,
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis,
                                                modifier = Modifier.widthIn(max = 170.dp),
                                            )
                                        }
                                    }
                                }
                            }

                            // Dictation mic button (48dp; hidden when unsupported in embedded surface)
                            callbacks.onToggleDictation?.let { onToggleDictation ->
                                IconButton(
                                    onClick = onToggleDictation,
                                    enabled = composerInputEnabled,
                                    modifier = Modifier
                                        .size(48.dp)
                                        .testTag("fastpath.chat.dictateButton"),
                                ) {
                                    Icon(
                                        imageVector = if (isDictationListening) Icons.Rounded.Stop else Icons.Rounded.Mic,
                                        contentDescription = if (isDictationListening) "Stop dictation" else "Dictate",
                                        tint = if (isDictationListening) LocalPocketColors.current.Danger else LocalPocketColors.current.TextDim,
                                    )
                                }
                            }

                            // Send or Interrupt button (48dp)
                            val canTriggerSlash = uiState.draftText.trim().startsWith("/") && composerInputEnabled
                            val sendEnabled = uiState.canSendCurrentDraft || canTriggerSlash
                            if (uiState.isStreaming && !sendEnabled) {
                                IconButton(
                                    onClick = callbacks.onInterrupt,
                                    modifier = Modifier
                                        .size(48.dp)
                                        .testTag("fastpath.chat.stopButton"),
                                ) {
                                    Box(
                                        modifier = Modifier
                                            .size(38.dp)
                                            .clip(CircleShape)
                                            .background(LocalPocketColors.current.Danger),
                                        contentAlignment = Alignment.Center,
                                    ) {
                                        Icon(
                                            imageVector = Icons.Rounded.Stop,
                                            contentDescription = "Interrupt turn",
                                            tint = Color.White,
                                            modifier = Modifier.size(20.dp),
                                        )
                                    }
                                }
                            } else {
                                IconButton(
                                    enabled = sendEnabled,
                                    onClick = callbacks.onSendOrSubmit,
                                    modifier = Modifier
                                        .size(48.dp)
                                        .testTag("fastpath.chat.sendButton"),
                                ) {
                                    Box(
                                        modifier = Modifier
                                            .size(38.dp)
                                            .clip(CircleShape)
                                            .background(if (sendEnabled) LocalPocketColors.current.Accent else LocalPocketColors.current.Border),
                                        contentAlignment = Alignment.Center,
                                    ) {
                                        if (uiState.isSending || uiState.isResumingSession) {
                                            CircularProgressIndicator(
                                                color = Color.White,
                                                strokeWidth = 2.dp,
                                                modifier = Modifier.size(18.dp),
                                            )
                                        } else {
                                            Icon(
                                                imageVector = Icons.AutoMirrored.Rounded.Send,
                                                contentDescription = "Send message",
                                                tint = if (sendEnabled) Color.White else LocalPocketColors.current.TextDim,
                                                modifier = Modifier.size(18.dp),
                                            )
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    if (showModelPickerDialog) {
        ModelEffortPickerDialog(
            models = uiState.effectiveModels,
            currentModel = uiState.currentModelInfo,
            currentModelId = uiState.effectiveModelId,
            currentEffort = uiState.effectiveEffort,
            thinkingEnabled = uiState.effectiveThinkingEnabled,
            isPlannerChat = target.isPlannerChat,
            onSelectModel = { value -> callbacks.onSelectModel(value) },
            onSelectEffort = { effort -> callbacks.onSelectEffort(effort) },
            onToggleThinking = callbacks.onToggleThinking,
            onDismiss = { showModelPickerDialog = false },
        )
    }

    if (showHistoryPickerSheet && !isLocked && AppLockPolicy.allowsPromptHistoryPickerPresentation(isLocked)) {
        RecentPromptsPickerSheet(
            entries = uiState.promptHistoryEntries,
            onSelectEntry = { entry ->
                showHistoryPickerSheet = false
                historyNavigator.reset()
                callbacks.onUpdateDraft(entry.text)
            },
            onDeleteEntry = { entry ->
                chatStore.deletePromptHistoryEntry(entry, profile)
            },
            onDismiss = { showHistoryPickerSheet = false },
        )
    }
}

@Composable
private fun ComposerStatusLineBar(
    statusLine: ComposerStatusLine,
    isSchedulingContinue: Boolean,
    isStoppingSession: Boolean,
    callbacks: ChatComposerCallbacks,
) {
    val accentColor = when (statusLine.tone) {
        ComposerStatusTone.RED -> LocalPocketColors.current.Danger
        ComposerStatusTone.ORANGE -> LocalPocketColors.current.Warn
        ComposerStatusTone.SECONDARY -> LocalPocketColors.current.TextDim
    }
    val containerColor = when (statusLine.tone) {
        ComposerStatusTone.RED -> LocalPocketColors.current.Danger.copy(alpha = 0.08f)
        ComposerStatusTone.ORANGE -> LocalPocketColors.current.Warn.copy(alpha = 0.10f)
        ComposerStatusTone.SECONDARY -> LocalPocketColors.current.Elevated
    }
    val borderColor = when (statusLine.tone) {
        ComposerStatusTone.RED -> LocalPocketColors.current.Danger.copy(alpha = 0.30f)
        ComposerStatusTone.ORANGE -> LocalPocketColors.current.Warn.copy(alpha = 0.32f)
        ComposerStatusTone.SECONDARY -> LocalPocketColors.current.Border
    }

    Surface(
        shape = RoundedCornerShape(12.dp),
        color = containerColor,
        border = BorderStroke(1.dp, borderColor),
        modifier = Modifier
            .fillMaxWidth()
            .testTag("fastpath.chat.statusLine.${statusLine.id}"),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(start = 12.dp, end = 6.dp, top = 4.dp, bottom = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            if (statusLine.showProgress) {
                CircularProgressIndicator(
                    color = accentColor,
                    strokeWidth = 1.8.dp,
                    modifier = Modifier.size(14.dp),
                )
            } else {
                Icon(
                    imageVector = Icons.Rounded.Info,
                    contentDescription = null,
                    tint = accentColor,
                    modifier = Modifier.size(16.dp),
                )
            }
            Text(
                text = statusLine.text,
                style = MaterialTheme.typography.labelSmall,
                color = if (statusLine.tone == ComposerStatusTone.SECONDARY) LocalPocketColors.current.Text else accentColor,
                fontWeight = FontWeight.Medium,
                modifier = Modifier.weight(1f),
            )
            if (statusLine.showsScheduleContinue) {
                TextButton(
                    enabled = !statusLine.isContinueScheduled && !isSchedulingContinue,
                    onClick = callbacks.onScheduleContinueAfterLimit,
                    modifier = Modifier
                        .heightIn(min = 48.dp)
                        .testTag("fastpath.chat.statusLine.scheduleContinue"),
                ) {
                    Text(
                        text = when {
                            statusLine.isContinueScheduled -> "Scheduled"
                            isSchedulingContinue -> "Scheduling…"
                            else -> "Continue after reset"
                        },
                        style = MaterialTheme.typography.labelSmall,
                        fontWeight = FontWeight.SemiBold,
                        color = if (statusLine.isContinueScheduled) LocalPocketColors.current.Ok else LocalPocketColors.current.Accent,
                    )
                }
            }
            if (statusLine.showsStopAction) {
                TextButton(
                    enabled = !isStoppingSession,
                    onClick = callbacks.onStopSession,
                    modifier = Modifier.heightIn(min = 48.dp),
                ) {
                    Text(
                        text = if (isStoppingSession) "Stopping…" else "Stop",
                        style = MaterialTheme.typography.labelSmall,
                        color = LocalPocketColors.current.Danger,
                    )
                }
            }
            if (statusLine.showsOpenInspectorInfoAction && callbacks.onOpenInspector != null) {
                TextButton(
                    onClick = callbacks.onOpenInspector,
                    modifier = Modifier.heightIn(min = 48.dp),
                ) {
                    Text("Details", style = MaterialTheme.typography.labelSmall, color = LocalPocketColors.current.Accent)
                }
            }
            if (statusLine.showsClearRecoveredDraftAction) {
                TextButton(
                    onClick = callbacks.onDiscardRecoveredDraft,
                    modifier = Modifier
                        .heightIn(min = 48.dp)
                        .testTag("fastpath.chat.draftDiscardButton"),
                ) {
                    Text("Discard", style = MaterialTheme.typography.labelSmall, color = LocalPocketColors.current.Danger)
                }
            }
            if (statusLine.showsDismissRecoveredDraftAction) {
                TextButton(
                    onClick = callbacks.onDismissRecoveredDraft,
                    modifier = Modifier
                        .heightIn(min = 48.dp)
                        .testTag("fastpath.chat.draftKeepButton"),
                ) {
                    Text("Keep", style = MaterialTheme.typography.labelSmall, color = LocalPocketColors.current.Accent)
                }
            }
            if (statusLine.showsOpenFullWebAction) {
                TextButton(
                    onClick = callbacks.onOpenFullWebView,
                    modifier = Modifier.heightIn(min = 48.dp),
                ) {
                    Text("Full View", style = MaterialTheme.typography.labelSmall, color = LocalPocketColors.current.Accent)
                }
            }
            if (statusLine.showsDismissDictationError) {
                TextButton(
                    onClick = callbacks.onDismissDictationError,
                    modifier = Modifier.heightIn(min = 48.dp),
                ) {
                    Text("Dismiss", style = MaterialTheme.typography.labelSmall, color = LocalPocketColors.current.TextDim)
                }
            } else if (statusLine.id == "error.chat") {
                IconButton(
                    onClick = callbacks.onClearError,
                    modifier = Modifier.size(48.dp),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Close,
                        contentDescription = "Dismiss error",
                        tint = LocalPocketColors.current.TextDim,
                        modifier = Modifier.size(16.dp),
                    )
                }
            }
        }
    }
}

@Composable
private fun ComposerApprovalModeChip(
    approvalMode: ComposerApprovalMode,
    availableModes: List<NativeAgentModeInfo>,
    expanded: Boolean,
    onToggleExpanded: () -> Unit,
    onDismiss: () -> Unit,
    onSelectAgentMode: (String) -> Unit,
) {
    val bg = if (approvalMode.isWarning) LocalPocketColors.current.Warn.copy(alpha = 0.14f) else LocalPocketColors.current.Elevated
    val border = if (approvalMode.isWarning) LocalPocketColors.current.Warn.copy(alpha = 0.45f) else LocalPocketColors.current.Border
    val fg = if (approvalMode.isWarning) LocalPocketColors.current.Warn else LocalPocketColors.current.Text

    Box {
        Surface(
            shape = RoundedCornerShape(10.dp),
            color = bg,
            border = BorderStroke(1.dp, border),
            modifier = Modifier
                .heightIn(min = 48.dp)
                .clip(RoundedCornerShape(10.dp))
                .clickable(role = Role.Button, onClick = onToggleExpanded)
                .semantics {
                    contentDescription = "${approvalMode.accessibilityLabel}: ${approvalMode.accessibilityValue}"
                }
                .testTag("fastpath.chat.approvalModeChip"),
        ) {
            Row(
                modifier = Modifier.padding(horizontal = 10.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(5.dp),
            ) {
                Icon(
                    imageVector = if (approvalMode.isWarning) Icons.Rounded.Shield else Icons.Rounded.VerifiedUser,
                    contentDescription = null,
                    tint = fg,
                    modifier = Modifier.size(15.dp),
                )
                Text(
                    text = approvalMode.label,
                    style = MaterialTheme.typography.labelSmall,
                    fontWeight = if (approvalMode.isWarning) FontWeight.SemiBold else FontWeight.Medium,
                    color = fg,
                    maxLines = 1,
                )
            }
        }

        DropdownMenu(
            expanded = expanded,
            onDismissRequest = onDismiss,
            modifier = Modifier.widthIn(min = 240.dp, max = 320.dp),
        ) {
            Column(
                modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Text(
                    text = approvalMode.headline,
                    style = MaterialTheme.typography.labelLarge,
                    fontWeight = FontWeight.SemiBold,
                    color = if (approvalMode.isWarning) LocalPocketColors.current.Warn else LocalPocketColors.current.Text,
                )
                Text(
                    text = approvalMode.explanation,
                    style = MaterialTheme.typography.bodySmall,
                    color = LocalPocketColors.current.TextDim,
                )
                approvalMode.additionalDetails.forEach { detail ->
                    Text(
                        text = detail,
                        style = MaterialTheme.typography.labelSmall,
                        color = LocalPocketColors.current.TextDim,
                    )
                }
            }

            if (approvalMode.supportsModeSelection && availableModes.isNotEmpty()) {
                HorizontalDivider(color = LocalPocketColors.current.Border)
                Text(
                    text = "Agent Mode",
                    style = MaterialTheme.typography.labelSmall,
                    fontWeight = FontWeight.SemiBold,
                    color = LocalPocketColors.current.TextDim,
                    modifier = Modifier.padding(horizontal = 14.dp, vertical = 6.dp),
                )
                availableModes.forEach { mode ->
                    val selected = mode.id == approvalMode.currentModeId
                    DropdownMenuItem(
                        text = {
                            Column {
                                Text(
                                    text = mode.name,
                                    fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
                                    color = LocalPocketColors.current.Text,
                                )
                                if (mode.description.isNotBlank()) {
                                    Text(
                                        text = mode.description,
                                        style = MaterialTheme.typography.labelSmall,
                                        color = LocalPocketColors.current.TextDim,
                                        maxLines = 2,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                            }
                        },
                        trailingIcon = if (selected) {
                            { Icon(Icons.Rounded.Check, contentDescription = "Selected", tint = LocalPocketColors.current.Accent) }
                        } else {
                            null
                        },
                        onClick = { onSelectAgentMode(mode.id) },
                        modifier = Modifier
                            .heightIn(min = 48.dp)
                            .testTag("fastpath.chat.agentMode.${mode.id}"),
                    )
                }
            }
        }
    }
}

@Composable
private fun SlashCommandPickerCard(
    commands: List<NativeSlashCommandInfo>,
    highlightedIndex: Int,
    staleNotice: String?,
    agentId: String?,
    isPlannerChat: Boolean,
    onPick: (NativeSlashCommandInfo) -> Unit,
) {
    Surface(
        shape = RoundedCornerShape(14.dp),
        color = LocalPocketColors.current.Background,
        border = BorderStroke(1.dp, LocalPocketColors.current.BorderStrong),
        shadowElevation = 4.dp,
        modifier = Modifier
            .fillMaxWidth()
            .testTag("fastpath.chat.slashPicker"),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(max = 260.dp)
                .verticalScroll(rememberScrollState()),
        ) {
            if (!staleNotice.isNullOrBlank()) {
                Text(
                    text = staleNotice,
                    style = MaterialTheme.typography.labelSmall,
                    color = LocalPocketColors.current.TextDim,
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(LocalPocketColors.current.Elevated)
                        .padding(horizontal = 12.dp, vertical = 6.dp),
                )
                HorizontalDivider(color = LocalPocketColors.current.Border)
            }
            commands.forEachIndexed { idx, cmd ->
                val isHighlighted = idx == highlightedIndex
                val isFullWebOnly = NativeSlashCommandEngine.isFullWebOnlyCommand(
                    command = cmd,
                    agentId = agentId,
                    isPlannerChat = isPlannerChat,
                )
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 48.dp)
                        .background(
                            if (isHighlighted && !cmd.isTerminalOnly) {
                                LocalPocketColors.current.Accent.copy(alpha = 0.08f)
                            } else {
                                Color.Transparent
                            },
                        )
                        .clickable(role = Role.Button) { onPick(cmd) }
                        .padding(horizontal = 12.dp, vertical = 8.dp)
                        .testTag("fastpath.chat.slashItem.${cmd.name}"),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Column(modifier = Modifier.weight(1f)) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            Text(
                                text = "/${cmd.name}",
                                style = MaterialTheme.typography.labelMedium,
                                fontFamily = FontFamily.Monospace,
                                fontWeight = FontWeight.SemiBold,
                                color = if (cmd.isTerminalOnly) LocalPocketColors.current.TextDim else LocalPocketColors.current.Text,
                            )
                            if (cmd.argumentHint.isNotBlank()) {
                                Text(
                                    text = cmd.argumentHint,
                                    style = MaterialTheme.typography.labelSmall,
                                    fontFamily = FontFamily.Monospace,
                                    color = LocalPocketColors.current.TextDim,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }
                        val subtext = if (cmd.isTerminalOnly) cmd.unavailableReasonText else cmd.description
                        if (subtext.isNotBlank()) {
                            Text(
                                text = subtext,
                                style = MaterialTheme.typography.bodySmall,
                                color = LocalPocketColors.current.TextDim,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                    when {
                        cmd.isTerminalOnly -> PickerBadge("Terminal only")
                        isFullWebOnly -> PickerBadge("Full Web")
                        cmd.source != null -> PickerBadge(cmd.source!!.displayLabel)
                    }
                }
                if (idx + 1 < commands.size) {
                    HorizontalDivider(color = LocalPocketColors.current.Border)
                }
            }
        }
    }
}

@Composable
private fun FileMentionPickerCard(
    files: List<String>,
    highlightedIndex: Int,
    isLoading: Boolean,
    onPick: (String) -> Unit,
) {
    Surface(
        shape = RoundedCornerShape(14.dp),
        color = LocalPocketColors.current.Background,
        border = BorderStroke(1.dp, LocalPocketColors.current.BorderStrong),
        shadowElevation = 4.dp,
        modifier = Modifier
            .fillMaxWidth()
            .testTag("fastpath.chat.mentionPicker"),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(max = 240.dp)
                .verticalScroll(rememberScrollState()),
        ) {
            if (isLoading && files.isEmpty()) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(14.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    CircularProgressIndicator(
                        color = LocalPocketColors.current.Accent,
                        strokeWidth = 2.dp,
                        modifier = Modifier.size(16.dp),
                    )
                    Text(
                        text = "Loading workspace files…",
                        style = MaterialTheme.typography.labelMedium,
                        color = LocalPocketColors.current.TextDim,
                    )
                }
            } else {
                files.forEachIndexed { idx, filePath ->
                    val isHighlighted = idx == highlightedIndex
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(min = 48.dp)
                            .background(
                                if (isHighlighted) LocalPocketColors.current.Accent.copy(alpha = 0.08f) else Color.Transparent,
                            )
                            .clickable(role = Role.Button) { onPick(filePath) }
                            .padding(horizontal = 12.dp, vertical = 10.dp)
                            .testTag("fastpath.chat.mentionItem.$idx"),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Icon(
                            imageVector = Icons.AutoMirrored.Rounded.InsertDriveFile,
                            contentDescription = null,
                            tint = LocalPocketColors.current.TextDim,
                            modifier = Modifier.size(16.dp),
                        )
                        Text(
                            text = filePath,
                            style = MaterialTheme.typography.bodySmall,
                            fontFamily = FontFamily.Monospace,
                            color = LocalPocketColors.current.Text,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f),
                        )
                    }
                    if (idx + 1 < files.size) {
                        HorizontalDivider(color = LocalPocketColors.current.Border)
                    }
                }
            }
        }
    }
}

@Composable
private fun PickerBadge(label: String) {
    Surface(
        shape = RoundedCornerShape(6.dp),
        color = LocalPocketColors.current.Elevated,
        border = BorderStroke(1.dp, LocalPocketColors.current.Border),
    ) {
        Text(
            text = label,
            style = MaterialTheme.typography.labelSmall,
            color = LocalPocketColors.current.TextDim,
            modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp),
        )
    }
}

/** Modal dialog for choosing Model, Thinking toggle, and dynamic free-form Effort levels. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ModelEffortPickerDialog(
    models: List<NativeChatModelInfo>,
    currentModel: NativeChatModelInfo?,
    currentModelId: String?,
    currentEffort: String?,
    thinkingEnabled: Boolean,
    isPlannerChat: Boolean,
    onSelectModel: (String) -> Unit,
    onSelectEffort: (String?) -> Unit,
    onToggleThinking: () -> Unit,
    onDismiss: () -> Unit,
) {
    val supportedEfforts = currentModel?.supportedEffortLevels.orEmpty()
    val supportsEffort = currentModel?.supportsEffort == true
    val showThinkingToggle = isPlannerChat || supportedEfforts.any { it.equals("off", ignoreCase = true) }

    Dialog(onDismissRequest = onDismiss) {
        Surface(
            shape = RoundedCornerShape(20.dp),
            color = LocalPocketColors.current.Background,
            border = BorderStroke(1.dp, LocalPocketColors.current.BorderStrong),
            shadowElevation = 6.dp,
            modifier = Modifier
                .fillMaxWidth()
                .widthIn(max = 460.dp)
                .testTag("fastpath.chat.modelPickerDialog"),
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = 540.dp),
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(start = 18.dp, end = 6.dp, top = 8.dp, bottom = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text(
                        text = "Model & Reasoning",
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.SemiBold,
                        color = LocalPocketColors.current.Text,
                    )
                    IconButton(
                        onClick = onDismiss,
                        modifier = Modifier.size(48.dp),
                    ) {
                        Icon(Icons.Rounded.Close, contentDescription = "Close", tint = LocalPocketColors.current.TextDim)
                    }
                }
                HorizontalDivider(color = LocalPocketColors.current.Border)

                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .verticalScroll(rememberScrollState())
                        .padding(16.dp),
                    verticalArrangement = Arrangement.spacedBy(14.dp),
                ) {
                    if (showThinkingToggle) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .heightIn(min = 48.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Column(modifier = Modifier.weight(1f)) {
                                Text(
                                    text = "Thinking",
                                    style = MaterialTheme.typography.bodyMedium,
                                    fontWeight = FontWeight.Medium,
                                    color = LocalPocketColors.current.Text,
                                )
                                Text(
                                    text = "Allow extended reasoning before answering",
                                    style = MaterialTheme.typography.labelSmall,
                                    color = LocalPocketColors.current.TextDim,
                                )
                            }
                            Switch(
                                checked = thinkingEnabled,
                                onCheckedChange = { onToggleThinking() },
                                modifier = Modifier.testTag("fastpath.chat.thinkingSwitch"),
                            )
                        }
                    }

                    if (supportsEffort && supportedEfforts.isNotEmpty()) {
                        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            Text(
                                text = "Reasoning Effort",
                                style = MaterialTheme.typography.labelMedium,
                                fontWeight = FontWeight.SemiBold,
                                color = LocalPocketColors.current.TextDim,
                            )
                            FlowRow(
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                                verticalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                EffortOptionChip(
                                    label = "Default",
                                    selected = currentEffort.isNullOrBlank(),
                                    onClick = { onSelectEffort(null) },
                                )
                                supportedEfforts.forEach { level ->
                                    EffortOptionChip(
                                        label = NativeChatHeaderFormatter.effortLabel(level),
                                        selected = currentEffort.equals(level, ignoreCase = true),
                                        onClick = { onSelectEffort(level) },
                                    )
                                }
                            }
                        }
                    }

                    if (models.isNotEmpty()) {
                        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            Text(
                                text = "Model",
                                style = MaterialTheme.typography.labelMedium,
                                fontWeight = FontWeight.SemiBold,
                                color = LocalPocketColors.current.TextDim,
                            )
                            val grouped = remember(models) {
                                models.groupBy { it.group?.takeIf { g -> g.isNotBlank() } ?: "" }
                            }
                            val showProviderHeaders = grouped.keys.count { it.isNotEmpty() } > 1
                            for ((provider, groupModels) in grouped) {
                                if (showProviderHeaders && provider.isNotEmpty()) {
                                    Text(
                                        text = provider,
                                        style = MaterialTheme.typography.labelSmall,
                                        fontWeight = FontWeight.SemiBold,
                                        color = LocalPocketColors.current.TextDim,
                                        modifier = Modifier.padding(top = 6.dp),
                                    )
                                }
                                for (model in groupModels) {
                                    val selected = model.value == currentModel?.value ||
                                        model.value == currentModelId
                                    Surface(
                                        shape = RoundedCornerShape(10.dp),
                                        color = if (selected) {
                                            LocalPocketColors.current.Accent.copy(alpha = 0.08f)
                                        } else {
                                            LocalPocketColors.current.Elevated
                                        },
                                        border = BorderStroke(
                                            1.dp,
                                            if (selected) LocalPocketColors.current.Accent else LocalPocketColors.current.Border,
                                        ),
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .heightIn(min = 48.dp)
                                            .clip(RoundedCornerShape(10.dp))
                                            .clickable(role = Role.RadioButton) {
                                                onSelectModel(model.value)
                                                onDismiss()
                                            }
                                            .testTag("fastpath.chat.modelOption.${model.value}"),
                                    ) {
                                        Row(
                                            modifier = Modifier
                                                .fillMaxWidth()
                                                .padding(horizontal = 12.dp, vertical = 10.dp),
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                                        ) {
                                            Column(modifier = Modifier.weight(1f)) {
                                                Text(
                                                    text = model.displayName,
                                                    style = MaterialTheme.typography.bodyMedium,
                                                    fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
                                                    color = LocalPocketColors.current.Text,
                                                )
                                                if (model.description.isNotBlank()) {
                                                    Text(
                                                        text = model.description,
                                                        style = MaterialTheme.typography.labelSmall,
                                                        color = LocalPocketColors.current.TextDim,
                                                        maxLines = 2,
                                                        overflow = TextOverflow.Ellipsis,
                                                    )
                                                }
                                            }
                                            if (selected) {
                                                Icon(
                                                    imageVector = Icons.Rounded.Check,
                                                    contentDescription = "Selected",
                                                    tint = LocalPocketColors.current.Accent,
                                                    modifier = Modifier.size(18.dp),
                                                )
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun EffortOptionChip(
    label: String,
    selected: Boolean,
    onClick: () -> Unit,
) {
    Surface(
        shape = RoundedCornerShape(10.dp),
        color = if (selected) LocalPocketColors.current.Accent.copy(alpha = 0.12f) else LocalPocketColors.current.Elevated,
        border = BorderStroke(1.dp, if (selected) LocalPocketColors.current.Accent else LocalPocketColors.current.Border),
        modifier = Modifier
            .heightIn(min = 48.dp)
            .clip(RoundedCornerShape(10.dp))
            .clickable(role = Role.RadioButton, onClick = onClick),
    ) {
        Box(
            modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
            contentAlignment = Alignment.Center,
        ) {
            Text(
                text = label,
                style = MaterialTheme.typography.labelMedium,
                fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
                color = if (selected) LocalPocketColors.current.Accent else LocalPocketColors.current.Text,
            )
        }
    }
}

@Composable
private fun ChatPromptQueueTray(
    items: List<NativeQueuedPromptItem>,
    isMutating: Boolean,
    canMoveUp: (NativeQueuedPromptItem) -> Boolean,
    canMoveDown: (NativeQueuedPromptItem) -> Boolean,
    onMoveUp: (NativeQueuedPromptItem) -> Unit,
    onMoveDown: (NativeQueuedPromptItem) -> Unit,
    onEdit: ((NativeQueuedPromptItem) -> Unit)?,
    onForceSend: (NativeQueuedPromptItem) -> Unit,
    onCancel: (NativeQueuedPromptItem) -> Unit,
) {
    Surface(
        shape = RoundedCornerShape(12.dp),
        color = LocalPocketColors.current.Elevated,
        border = BorderStroke(1.dp, LocalPocketColors.current.Border),
        modifier = Modifier
            .fillMaxWidth()
            .testTag("fastpath.chat.promptQueueTray"),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 10.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    text = "Queued Prompts (${items.size})",
                    style = MaterialTheme.typography.labelSmall,
                    fontWeight = FontWeight.SemiBold,
                    color = LocalPocketColors.current.Accent,
                )
                if (isMutating) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(12.dp),
                        strokeWidth = 1.6.dp,
                        color = LocalPocketColors.current.Accent,
                    )
                }
            }
            items.forEach { item ->
                Surface(
                    shape = RoundedCornerShape(10.dp),
                    color = LocalPocketColors.current.Background,
                    border = BorderStroke(0.75.dp, LocalPocketColors.current.Border),
                    modifier = Modifier
                        .fillMaxWidth()
                        .testTag("fastpath.chat.queuedItem.${item.id}"),
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(start = 10.dp, end = 2.dp, top = 2.dp, bottom = 2.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(2.dp),
                    ) {
                        Text(
                            text = "#${item.position}",
                            style = MaterialTheme.typography.labelSmall,
                            fontFamily = FontFamily.Monospace,
                            fontWeight = FontWeight.Bold,
                            color = LocalPocketColors.current.Accent,
                        )
                        Spacer(Modifier.width(4.dp))
                        Column(
                            modifier = Modifier.weight(1f),
                            verticalArrangement = Arrangement.spacedBy(1.dp),
                        ) {
                            val displayText = item.text.ifBlank {
                                val origin = item.origin
                                if (origin is NativeQueuedPromptOrigin.SessionServer && origin.waitingForResume) {
                                    "Waiting for session resume"
                                } else {
                                    "Queued prompt"
                                }
                            }
                            Text(
                                text = displayText,
                                style = MaterialTheme.typography.bodySmall,
                                color = if (item.text.isBlank()) LocalPocketColors.current.TextDim else LocalPocketColors.current.Text,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis,
                            )
                            val badgeLabel = when (item.origin) {
                                NativeQueuedPromptOrigin.PlannerServer -> "Queued on server"
                                is NativeQueuedPromptOrigin.SessionServer -> "Queued in session"
                                NativeQueuedPromptOrigin.SessionLocalFollowUp -> "Queued follow-up"
                            }
                            Text(
                                text = badgeLabel,
                                style = MaterialTheme.typography.labelSmall,
                                fontSize = 10.sp,
                                color = LocalPocketColors.current.TextDim,
                            )
                        }
                        if (canMoveUp(item)) {
                            IconButton(
                                onClick = { onMoveUp(item) },
                                enabled = !isMutating,
                                modifier = Modifier
                                    .size(48.dp)
                                    .testTag("fastpath.chat.queueUp.${item.id}"),
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.ArrowUpward,
                                    contentDescription = "Move queued prompt up",
                                    tint = LocalPocketColors.current.TextDim,
                                    modifier = Modifier.size(18.dp),
                                )
                            }
                        }
                        if (canMoveDown(item)) {
                            IconButton(
                                onClick = { onMoveDown(item) },
                                enabled = !isMutating,
                                modifier = Modifier
                                    .size(48.dp)
                                    .testTag("fastpath.chat.queueDown.${item.id}"),
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.ArrowDownward,
                                    contentDescription = "Move queued prompt down",
                                    tint = LocalPocketColors.current.TextDim,
                                    modifier = Modifier.size(18.dp),
                                )
                            }
                        }
                        if (item.canEdit && onEdit != null) {
                            IconButton(
                                onClick = { onEdit(item) },
                                enabled = !isMutating,
                                modifier = Modifier
                                    .size(48.dp)
                                    .testTag("fastpath.chat.queueEdit.${item.id}"),
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.Edit,
                                    contentDescription = "Edit queued prompt",
                                    tint = LocalPocketColors.current.TextDim,
                                    modifier = Modifier.size(18.dp),
                                )
                            }
                        }
                        if (item.canForceSend) {
                            IconButton(
                                onClick = { onForceSend(item) },
                                enabled = !isMutating,
                                modifier = Modifier
                                    .size(48.dp)
                                    .testTag("fastpath.chat.queueForce.${item.id}"),
                            ) {
                                Icon(
                                    imageVector = Icons.AutoMirrored.Rounded.Send,
                                    contentDescription = "Send queued prompt now",
                                    tint = LocalPocketColors.current.Accent,
                                    modifier = Modifier.size(18.dp),
                                )
                            }
                        }
                        IconButton(
                            onClick = { onCancel(item) },
                            enabled = !isMutating,
                            modifier = Modifier
                                .size(48.dp)
                                .testTag("fastpath.chat.queueCancel.${item.id}"),
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.Close,
                                contentDescription = "Cancel queued prompt",
                                tint = LocalPocketColors.current.Danger,
                                modifier = Modifier.size(18.dp),
                            )
                        }
                    }
                }
            }
        }
    }
}

// ---- Inline Ghost Text VisualTransformation, Touch Accept Chip & Recent Prompts Sheet (PA-460) ----

/**
 * Appends muted inline ghost remainder inside Compose [OutlinedTextField] without mutating
 * the underlying [TextFieldValue] text or disrupting IME composition.
 */
internal class InlineGhostVisualTransformation(
    private val displayRemainder: String,
    private val ghostColor: Color,
) : VisualTransformation {
    override fun filter(text: AnnotatedString): TransformedText {
        val originalLength = text.length
        val transformed = buildAnnotatedString {
            append(text)
            withStyle(SpanStyle(color = ghostColor)) {
                append(displayRemainder)
            }
        }
        val mapping = object : OffsetMapping {
            override fun originalToTransformed(offset: Int): Int =
                offset.coerceIn(0, originalLength)

            override fun transformedToOriginal(offset: Int): Int =
                offset.coerceIn(0, originalLength)
        }
        return TransformedText(transformed, mapping)
    }
}

@Composable
private fun InlineCompletionTouchChipBar(
    completion: NativeInlineCompletion,
    currentTextIsEmpty: Boolean,
    onAcceptFull: () -> Unit,
    onAcceptWord: () -> Unit,
    onDismiss: () -> Unit,
) {
    val nextWord = remember(completion.remainder) {
        NativeInlineCompletionResolver.extractNextWord(completion.remainder)
    }
    val hasMultipleWords = nextWord.isNotEmpty() && nextWord != completion.remainder
    val preview = completion.displayRemainder.trim()
    val acceptLabel = if (currentTextIsEmpty && completion.source == NativeAutocompleteSource.SUGGESTION) {
        if (preview.isEmpty()) "Use suggestion" else "Use: $preview"
    } else {
        if (preview.isEmpty()) "Accept" else "Use $preview"
    }

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .testTag("fastpath.chat.inlineCompletionBar"),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Surface(
            shape = RoundedCornerShape(999.dp),
            color = LocalPocketColors.current.Accent.copy(alpha = 0.12f),
            border = BorderStroke(1.dp, LocalPocketColors.current.Accent.copy(alpha = 0.35f)),
            modifier = Modifier
                .weight(1f, fill = false)
                .heightIn(min = 38.dp)
                .clip(RoundedCornerShape(999.dp))
                .pointerInput(completion.fullText) {
                    var dragTotalX = 0f
                    detectHorizontalDragGestures(
                        onDragStart = { dragTotalX = 0f },
                        onHorizontalDrag = { _, dragAmount -> dragTotalX += dragAmount },
                        onDragEnd = {
                            if (dragTotalX > 48f) onAcceptFull()
                        },
                    )
                }
                .clickable(role = Role.Button, onClick = onAcceptFull)
                .testTag("fastpath.chat.inlineCompletion.acceptFull"),
        ) {
            Row(
                modifier = Modifier.padding(horizontal = 12.dp, vertical = 7.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Icon(
                    imageVector = Icons.AutoMirrored.Rounded.ArrowForward,
                    contentDescription = null,
                    tint = LocalPocketColors.current.Accent,
                    modifier = Modifier.size(15.dp),
                )
                Text(
                    text = acceptLabel,
                    style = MaterialTheme.typography.labelMedium,
                    fontWeight = FontWeight.Medium,
                    color = LocalPocketColors.current.Text,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }

        if (hasMultipleWords) {
            Surface(
                shape = RoundedCornerShape(999.dp),
                color = LocalPocketColors.current.Elevated,
                border = BorderStroke(1.dp, LocalPocketColors.current.Border),
                modifier = Modifier
                    .heightIn(min = 38.dp)
                    .clip(RoundedCornerShape(999.dp))
                    .clickable(role = Role.Button, onClick = onAcceptWord)
                    .testTag("fastpath.chat.inlineCompletion.acceptWord"),
            ) {
                Box(
                    modifier = Modifier.padding(horizontal = 10.dp, vertical = 7.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        text = "+ Word",
                        style = MaterialTheme.typography.labelSmall,
                        fontWeight = FontWeight.Medium,
                        color = LocalPocketColors.current.TextDim,
                    )
                }
            }
        }

        Spacer(modifier = Modifier.weight(1f, fill = true))

        IconButton(
            onClick = onDismiss,
            modifier = Modifier
                .size(40.dp)
                .testTag("fastpath.chat.inlineCompletion.dismiss"),
        ) {
            Icon(
                imageVector = Icons.Rounded.Close,
                contentDescription = "Dismiss completion",
                tint = LocalPocketColors.current.TextDim,
                modifier = Modifier.size(16.dp),
            )
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun RecentPromptsPickerSheet(
    entries: List<NativePromptHistoryEntry>,
    onSelectEntry: (NativePromptHistoryEntry) -> Unit,
    onDeleteEntry: (NativePromptHistoryEntry) -> Unit,
    onDismiss: () -> Unit,
) {
    var query by remember { mutableStateOf("") }
    val filtered = remember(entries, query) {
        NativeFrecencyScorer.filterRecentPrompts(entries, query)
    }
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = sheetState,
        containerColor = LocalPocketColors.current.Background,
        modifier = Modifier.testTag("fastpath.chat.recentPromptsSheet"),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp)
                .padding(bottom = 24.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    text = "Recent prompts",
                    style = MaterialTheme.typography.titleMedium,
                    fontWeight = FontWeight.SemiBold,
                    color = LocalPocketColors.current.Text,
                )
                TextButton(
                    onClick = onDismiss,
                    modifier = Modifier.heightIn(min = 48.dp),
                ) {
                    Text("Done")
                }
            }

            OutlinedTextField(
                value = query,
                onValueChange = { query = it },
                singleLine = true,
                placeholder = { Text("Filter recent prompts…") },
                leadingIcon = {
                    Icon(
                        imageVector = Icons.Rounded.Search,
                        contentDescription = null,
                        tint = LocalPocketColors.current.TextDim,
                    )
                },
                trailingIcon = if (query.isNotEmpty()) {
                    {
                        IconButton(onClick = { query = "" }) {
                            Icon(
                                imageVector = Icons.Rounded.Close,
                                contentDescription = "Clear filter",
                                tint = LocalPocketColors.current.TextDim,
                            )
                        }
                    }
                } else {
                    null
                },
                shape = RoundedCornerShape(12.dp),
                modifier = Modifier
                    .fillMaxWidth()
                    .testTag("fastpath.chat.recentPrompts.searchInput"),
            )

            if (filtered.isEmpty()) {
                Text(
                    text = if (entries.isEmpty()) "No recent prompts yet" else "No matching prompts",
                    style = MaterialTheme.typography.bodyMedium,
                    color = LocalPocketColors.current.TextDim,
                    modifier = Modifier.padding(vertical = 20.dp),
                )
            } else {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(max = 380.dp)
                        .verticalScroll(rememberScrollState()),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    filtered.forEach { entry ->
                        Surface(
                            shape = RoundedCornerShape(10.dp),
                            color = LocalPocketColors.current.Elevated.copy(alpha = 0.5f),
                            border = BorderStroke(1.dp, LocalPocketColors.current.Border),
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Column(
                                    modifier = Modifier
                                        .weight(1f)
                                        .clickable(role = Role.Button) { onSelectEntry(entry) }
                                        .padding(horizontal = 12.dp, vertical = 10.dp),
                                    verticalArrangement = Arrangement.spacedBy(2.dp),
                                ) {
                                    Text(
                                        text = entry.text,
                                        style = MaterialTheme.typography.bodyMedium,
                                        color = LocalPocketColors.current.Text,
                                        maxLines = 2,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    if (entry.useCount > 1) {
                                        Text(
                                            text = "Used ${entry.useCount}×",
                                            style = MaterialTheme.typography.labelSmall,
                                            color = LocalPocketColors.current.TextDim,
                                        )
                                    }
                                }
                                IconButton(
                                    onClick = { onDeleteEntry(entry) },
                                    modifier = Modifier
                                        .size(48.dp)
                                        .testTag("fastpath.chat.recentPrompts.delete.${entry.stableId}"),
                                ) {
                                    Icon(
                                        imageVector = Icons.Rounded.DeleteOutline,
                                        contentDescription = "Remove prompt from history",
                                        tint = LocalPocketColors.current.TextDim,
                                        modifier = Modifier.size(18.dp),
                                    )
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}
