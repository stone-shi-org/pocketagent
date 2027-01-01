package com.shifamily.pocketagent.ui.notes

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Add
import androidx.compose.material.icons.rounded.AutoAwesome
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.Description
import androidx.compose.material.icons.rounded.FormatQuote
import androidx.compose.material.icons.rounded.KeyboardArrowDown
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.InputChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.shifamily.pocketagent.core.FastPathTargetSelection
import com.shifamily.pocketagent.core.HostColorTagResolver
import com.shifamily.pocketagent.core.NativeChatStore
import com.shifamily.pocketagent.core.NativeNotePromptContext
import com.shifamily.pocketagent.core.NativeNoteSelectionContext
import com.shifamily.pocketagent.core.NativeNotesPathPolicy
import com.shifamily.pocketagent.core.NativeNotesTier2Store
import com.shifamily.pocketagent.core.Origin
import com.shifamily.pocketagent.core.OriginGuard
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.ui.fastpath.ChatApprovalCallbacks
import com.shifamily.pocketagent.ui.fastpath.ChatComposerBar
import com.shifamily.pocketagent.ui.fastpath.ChatComposerCallbacks
import com.shifamily.pocketagent.ui.fastpath.ChatPendingApprovalsSection
import com.shifamily.pocketagent.ui.fastpath.ChatTranscriptCallbacks
import com.shifamily.pocketagent.ui.fastpath.ChatTranscriptList
import com.shifamily.pocketagent.ui.fastpath.ComposerModalRequest
import com.shifamily.pocketagent.ui.theme.LocalPocketColors
import kotlinx.coroutines.launch

/**
 * Collapsible Embedded Native Vault AI Chat drawer / side-panel (`PA-459`) reusing the
 * decomposed Android Chat UI ([ChatTranscriptList], [ChatPendingApprovalsSection],
 * [ChatComposerBar]).
 *
 * - Attaches **visible, dismissible** Current Note & Selected Passage context chips (NEVER hidden).
 * - Surfaces per-turn changed files inside the transcript with 1-tap navigation into Notes.
 * - Never auto-approves; inline approvals use fail-closed Allow with zero timers.
 * - Strictly memory-only; wipes immediately on App Lock, logout, server switch, URL edit, or close.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun NotesVaultChatDrawer(
    tier2Store: NativeNotesTier2Store,
    vaultChatStore: NativeChatStore,
    profile: ServerProfile,
    vaultId: String,
    vaultName: String,
    hostId: String?,
    activeNotePath: String?,
    includeNoteChip: Boolean,
    attachedSelection: NativeNoteSelectionContext?,
    prefillPrompt: String?,
    prefillNonce: Long,
    isLocked: Boolean,
    cookieHeaderProvider: ((Origin) -> String?)?,
    onToggleIncludeNoteChip: (Boolean) -> Unit,
    onClearSelectionChip: () -> Unit,
    onOpenFullWebView: (String) -> Unit,
    onOpenChangedNote: (String) -> Unit,
    onClose: () -> Unit,
    modifier: Modifier = Modifier,
) {
    if (isLocked) return

    val colors = LocalPocketColors.current
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val tier2State by tier2Store.state.collectAsState()
    val chatState by vaultChatStore.state.collectAsState()
    val listState = rememberLazyListState()

    var selectedTarget by remember(profile.id, vaultId, hostId) { mutableStateOf<FastPathTargetSelection?>(null) }
    var chatMenuExpanded by remember { mutableStateOf(false) }
    var lastConsumedPrefillNonce by remember(profile.id, vaultId, hostId) { mutableLongStateOf(0L) }
    var modalNonce by remember { mutableLongStateOf(0L) }
    var pendingModal by remember { mutableStateOf<ComposerModalRequest?>(null) }

    val originGuard = remember(profile.urlString) { OriginGuard.fromUrlString(profile.urlString) }
    val colorBadge = remember(profile, hostId) { HostColorTagResolver.resolveBadge(profile, hostId) }

    fun syncNoteContext() {
        val ctx = NativeNotePromptContext(
            notePath = activeNotePath,
            includeNotePath = includeNoteChip,
            selection = attachedSelection,
            includeSelection = attachedSelection != null,
        )
        vaultChatStore.activeNotePromptContext = if (!isLocked && ctx.hasAnyActiveChip) ctx else null
    }

    fun selectChatTarget(target: FastPathTargetSelection) {
        selectedTarget = target
        syncNoteContext()
        scope.launch {
            vaultChatStore.open(target = target, profile = profile)
        }
    }

    LaunchedEffect(activeNotePath, includeNoteChip, attachedSelection, isLocked) {
        syncNoteContext()
    }

    LaunchedEffect(prefillNonce, prefillPrompt, isLocked) {
        if (!isLocked && prefillNonce > 0L && prefillNonce != lastConsumedPrefillNonce && !prefillPrompt.isNullOrBlank()) {
            lastConsumedPrefillNonce = prefillNonce
            // Strictly pre-fill only — NEVER auto-send!
            vaultChatStore.updateDraftText(prefillPrompt)
        }
    }

    LaunchedEffect(profile.id, profile.urlString, vaultId, hostId, isLocked) {
        if (isLocked) {
            vaultChatStore.activeNotePromptContext = null
            vaultChatStore.clearAll()
            return@LaunchedEffect
        }
        vaultChatStore.onDidSendWithNoteContext = {
            onClearSelectionChip()
            vaultChatStore.activeNotePromptContext = NativeNotePromptContext(
                notePath = activeNotePath,
                includeNotePath = includeNoteChip,
                selection = null,
                includeSelection = false,
            ).takeIf { it.hasAnyActiveChip }
        }
        tier2Store.loadVaultChats(profile, vaultId, hostId)
        val chats = tier2Store.currentState.vaultChats
        if (selectedTarget == null && chats != null) {
            val initial = chats.plannerChats.firstOrNull()?.toFastPathTarget(hostId, vaultName)
                ?: chats.codingChats.firstOrNull()?.toFastPathTarget(hostId, vaultName)
            if (initial != null) {
                selectChatTarget(initial)
            }
        }
    }

    DisposableEffect(vaultChatStore) {
        onDispose {
            vaultChatStore.onDidSendWithNoteContext = null
            vaultChatStore.activeNotePromptContext = null
        }
    }

    Column(
        modifier = modifier
            .fillMaxSize()
            .background(colors.Background)
            .testTag("notesVaultChat.drawer"),
    ) {
        // ---- Drawer Header Bar ----
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = 52.dp)
                .background(colors.Elevated)
                .padding(horizontal = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Icon(Icons.Rounded.AutoAwesome, contentDescription = null, tint = colors.Accent, modifier = Modifier.size(18.dp))
            Box(modifier = Modifier.weight(1f)) {
                TextButton(
                    onClick = { chatMenuExpanded = true },
                    modifier = Modifier.heightIn(min = 48.dp),
                ) {
                    Text(
                        text = selectedTarget?.displayTitle ?: "Vault AI Chat",
                        style = MaterialTheme.typography.titleSmall,
                        fontWeight = FontWeight.SemiBold,
                        color = colors.Text,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Icon(Icons.Rounded.KeyboardArrowDown, contentDescription = "Switch vault chat", tint = colors.TextDim)
                }
                DropdownMenu(
                    expanded = chatMenuExpanded,
                    onDismissRequest = { chatMenuExpanded = false },
                ) {
                    val chats = tier2State.vaultChats
                    chats?.plannerChats.orEmpty().forEach { chat ->
                        DropdownMenuItem(
                            text = { Text(chat.title, maxLines = 1, overflow = TextOverflow.Ellipsis) },
                            onClick = {
                                chatMenuExpanded = false
                                selectChatTarget(chat.toFastPathTarget(hostId, vaultName))
                            },
                        )
                    }
                    chats?.codingChats.orEmpty().forEach { coding ->
                        coding.toFastPathTarget(hostId, vaultName)?.let { target ->
                            DropdownMenuItem(
                                text = { Text("${coding.title} (${coding.agentDisplayName})", maxLines = 1, overflow = TextOverflow.Ellipsis) },
                                onClick = {
                                    chatMenuExpanded = false
                                    selectChatTarget(target)
                                },
                            )
                        }
                    }
                    DropdownMenuItem(
                        text = { Text("+ New Vault Chat", color = colors.Accent, fontWeight = FontWeight.SemiBold) },
                        onClick = {
                            chatMenuExpanded = false
                            scope.launch {
                                val created = tier2Store.createVaultPlannerChat(profile, vaultId, hostId)
                                if (created != null) {
                                    selectChatTarget(created.toFastPathTarget(hostId, vaultName))
                                }
                            }
                        },
                    )
                }
            }

            IconButton(
                onClick = {
                    scope.launch {
                        val created = tier2Store.createVaultPlannerChat(profile, vaultId, hostId)
                        if (created != null) {
                            selectChatTarget(created.toFastPathTarget(hostId, vaultName))
                        }
                    }
                },
                enabled = !tier2State.isCreatingVaultChat,
                modifier = Modifier.size(48.dp),
            ) {
                if (tier2State.isCreatingVaultChat) {
                    CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp, color = colors.Accent)
                } else {
                    Icon(Icons.Rounded.Add, contentDescription = "New Vault Chat", tint = colors.Accent)
                }
            }

            IconButton(onClick = onClose, modifier = Modifier.size(48.dp)) {
                Icon(Icons.Rounded.Close, contentDescription = "Close Vault Chat", tint = colors.TextDim)
            }
        }
        HorizontalDivider(color = colors.Border)

        // ---- Visible, Dismissible Current-Note & Selected-Passage Context Chips (NEVER hidden) ----
        Surface(
            color = colors.Elevated.copy(alpha = 0.55f),
            modifier = Modifier
                .fillMaxWidth()
                .testTag("notesVaultChat.contextChipsBar"),
        ) {
            FlowRow(
                modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                if (!activeNotePath.isNullOrBlank()) {
                    InputChip(
                        selected = includeNoteChip,
                        onClick = { onToggleIncludeNoteChip(!includeNoteChip) },
                        label = {
                            Text(
                                text = NativeNotesPathPolicy.displayTitle(activeNotePath),
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        },
                        leadingIcon = { Icon(Icons.Rounded.Description, contentDescription = null, modifier = Modifier.size(16.dp)) },
                        trailingIcon = if (includeNoteChip) {
                            { Icon(Icons.Rounded.Close, contentDescription = "Detach note context", modifier = Modifier.size(16.dp)) }
                        } else null,
                        modifier = Modifier
                            .heightIn(min = 48.dp)
                            .testTag("notesVaultChat.noteContextChip"),
                    )
                }

                if (attachedSelection != null) {
                    InputChip(
                        selected = true,
                        onClick = onClearSelectionChip,
                        label = {
                            Text(
                                text = "“${attachedSelection.previewSnippet}”",
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        },
                        leadingIcon = { Icon(Icons.Rounded.FormatQuote, contentDescription = null, modifier = Modifier.size(16.dp)) },
                        trailingIcon = { Icon(Icons.Rounded.Close, contentDescription = "Remove passage chip", modifier = Modifier.size(16.dp)) },
                        modifier = Modifier
                            .heightIn(min = 48.dp)
                            .testTag("notesVaultChat.selectionContextChip"),
                    )
                }
            }
        }
        HorizontalDivider(color = colors.Border)

        val target = selectedTarget
        if (target == null) {
            Column(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth()
                    .padding(24.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.Center,
            ) {
                if (tier2State.isLoadingVaultChats) {
                    CircularProgressIndicator(color = colors.Accent)
                } else {
                    Text(
                        text = "Ask Vault AI about $vaultName",
                        style = MaterialTheme.typography.titleSmall,
                        fontWeight = FontWeight.SemiBold,
                        color = colors.Text,
                    )
                    Spacer(Modifier.size(8.dp))
                    Text(
                        text = "Attached note and selection chips above are always shown clearly when sent.",
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.TextDim,
                    )
                    Spacer(Modifier.size(14.dp))
                    Button(
                        onClick = {
                            scope.launch {
                                val created = tier2Store.createVaultPlannerChat(profile, vaultId, hostId)
                                if (created != null) {
                                    selectChatTarget(created.toFastPathTarget(hostId, vaultName))
                                }
                            }
                        },
                        enabled = !tier2State.isCreatingVaultChat,
                        colors = ButtonDefaults.buttonColors(containerColor = colors.Accent),
                        modifier = Modifier.heightIn(min = 48.dp),
                    ) {
                        Icon(Icons.Rounded.Add, contentDescription = null, modifier = Modifier.size(18.dp))
                        Spacer(Modifier.width(6.dp))
                        Text("Start Vault Chat")
                    }
                }
            }
        } else {
            val transcriptCallbacks = remember(profile, target, onOpenFullWebView, onOpenChangedNote) {
                ChatTranscriptCallbacks(
                    onCopyText = { label, text ->
                        val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                        cm?.setPrimaryClip(ClipData.newPlainText(label, text))
                    },
                    onOpenBrowserHelp = { _ -> onOpenFullWebView(target.fullWebHashRoute) },
                    onOpenFullWebView = onOpenFullWebView,
                    onOpenDiffForFile = { entry ->
                        NativeNotesPathPolicy.normalizeSafeVaultPath(entry.relPath)?.let(onOpenChangedNote)
                    },
                    onOpenImagePreview = {},
                    onRequestUndoTurn = { turnId, _ ->
                        scope.launch { vaultChatStore.undoPlannerTurn(turnId = turnId, confirm = false, profile = profile) }
                    },
                    onSelectSuggestion = { suggestion ->
                        // Strictly pre-fill without destroying a non-empty draft or auto-sending.
                        vaultChatStore.applyFollowUpSuggestion(suggestion)
                    },
                    onClearJumpHighlight = { vaultChatStore.clearJumpHighlight() },
                )
            }
            val approvalCallbacks = remember(profile, target, onOpenFullWebView) {
                ChatApprovalCallbacks(
                    onDecide = { id, choice ->
                        scope.launch {
                            vaultChatStore.resolveApproval(
                                approvalId = id,
                                choice = choice,
                                explicitUserAction = true,
                                profile = profile,
                            )
                        }
                    },
                    onSubmitQuestionAnswer = { id, answer ->
                        scope.launch {
                            vaultChatStore.submitQuestionAnswer(
                                approvalId = id,
                                answer = answer,
                                explicitUserAction = true,
                            )
                        }
                    },
                    onDeclineQuestion = { id, reason ->
                        scope.launch {
                            vaultChatStore.declineQuestion(
                                approvalId = id,
                                reason = reason,
                                explicitUserAction = true,
                            )
                        }
                    },
                    onOpenFullView = { onOpenFullWebView(target.fullWebHashRoute) },
                    onCopyText = { label, text ->
                        val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                        cm?.setPrimaryClip(ClipData.newPlainText(label, text))
                    },
                )
            }
            val composerCallbacks = remember(profile, target, onOpenFullWebView) {
                ChatComposerCallbacks(
                    onUpdateDraft = { vaultChatStore.updateDraftText(it) },
                    onSendOrSubmit = { scope.launch { vaultChatStore.sendDraft(profile) } },
                    onInterrupt = { scope.launch { vaultChatStore.interrupt(profile) } },
                    onRemoveAttachment = { vaultChatStore.removeAttachment(it) },
                    onOpenChooseFiles = {},
                    onOpenPhotoPicker = {},
                    onOpenCamera = {},
                    onOpenDocScanner = {},
                    onOpenLiveTextOcr = {},
                    onOpenVoiceMode = {},
                    onToggleDictation = {},
                    onStopDictation = {},
                    onSelectModel = { m -> scope.launch { vaultChatStore.setModel(m, profile) } },
                    onSelectEffort = { e -> scope.launch { vaultChatStore.setEffort(e, profile) } },
                    onToggleThinking = { scope.launch { vaultChatStore.toggleThinking(profile) } },
                    onSelectAgentMode = { m -> scope.launch { vaultChatStore.setAgentMode(m) } },
                    onScheduleContinueAfterLimit = { scope.launch { vaultChatStore.scheduleContinueAfterLimit(profile) } },
                    onStopSession = { scope.launch { vaultChatStore.stopActiveCodingSession(profile) } },
                    onOpenFullWebView = { onOpenFullWebView(target.fullWebHashRoute) },
                    onOpenInspector = null,
                    onClearError = { vaultChatStore.clearErrorMessage() },
                    onDismissDictationError = {},
                    onDismissRecoveredDraft = { vaultChatStore.dismissRecoveredDraftBanner() },
                    onDiscardRecoveredDraft = { vaultChatStore.discardCurrentDraft() },
                    onEditQueuedPrompt = { _ -> },
                    onMoveQueuedPrompt = { item, dir -> vaultChatStore.launchMoveQueuedPrompt(item.id, dir, profile) },
                    onForceQueuedPrompt = { item -> vaultChatStore.launchForceQueuedPrompt(item.id) },
                    onCancelQueuedPrompt = { item -> vaultChatStore.launchCancelQueuedPrompt(item.id, profile) },
                    onEnsureMentionFilesLoaded = { vaultChatStore.ensureMentionFilesLoaded(profile) },
                    onReportTerminalOnlyCommand = { _ -> },
                )
            }

            ChatTranscriptList(
                chatStore = vaultChatStore,
                uiState = chatState,
                target = target,
                profile = profile,
                colorBadge = colorBadge,
                originGuard = originGuard,
                cookieHeaderProvider = cookieHeaderProvider,
                isPhone = true,
                isLocked = isLocked,
                listState = listState,
                callbacks = transcriptCallbacks,
                modifier = Modifier.weight(1f),
            )

            ChatPendingApprovalsSection(
                approvals = chatState.pendingApprovals,
                colorBadge = colorBadge,
                isPlannerChat = target is FastPathTargetSelection.PlannerChat,
                inFlightIds = chatState.inFlightApprovalIds,
                isLocked = isLocked,
                callbacks = approvalCallbacks,
            )

            ChatComposerBar(
                chatStore = vaultChatStore,
                uiState = chatState,
                target = target,
                profile = profile,
                isLocked = isLocked,
                isDictationListening = false,
                isDictationOnDevice = true,
                dictationErrorMessage = null,
                usageProviders = emptyList(),
                modalRequestNonce = modalNonce,
                pendingModalRequest = pendingModal,
                onConsumedModalRequest = { pendingModal = null },
                callbacks = composerCallbacks,
            )
        }
    }
}
