package com.shifamily.pocketagent.ui.fastpath

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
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
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.HelpOutline
import androidx.compose.material.icons.rounded.Build
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.CheckBox
import androidx.compose.material.icons.rounded.CheckBoxOutlineBlank
import androidx.compose.material.icons.rounded.ContentCopy
import androidx.compose.material.icons.rounded.RadioButtonChecked
import androidx.compose.material.icons.rounded.RadioButtonUnchecked
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.shifamily.pocketagent.core.HostColorBadgeInfo
import com.shifamily.pocketagent.core.NativeChatApprovalChoice
import com.shifamily.pocketagent.core.NativeChatApprovalRequest
import com.shifamily.pocketagent.core.NativeChatCopyFormatter
import com.shifamily.pocketagent.core.NativeChatQuestionAnswer
import com.shifamily.pocketagent.core.NativeChatQuestionItem
import com.shifamily.pocketagent.ui.chrome.HostColorBadgePill
import com.shifamily.pocketagent.ui.theme.PocketColors
import com.shifamily.pocketagent.ui.theme.LocalPocketColors
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** Stable callback holder keeping approval card lambdas compact (DEX VerifyError hygiene). */
@Immutable
data class ChatApprovalCallbacks(
    val onDecide: (approvalId: String, choice: NativeChatApprovalChoice) -> Unit,
    val onSubmitQuestionAnswer: (approvalId: String, answer: NativeChatQuestionAnswer) -> Unit,
    val onDeclineQuestion: (approvalId: String, reason: String?) -> Unit,
    val onOpenFullView: () -> Unit,
    val onCopyText: (label: String, text: String) -> Unit,
)

/**
 * Explicit-only pending approval tray (`PA-450`).
 *
 * Security invariants:
 * - Never auto-approves; zero expiration timers.
 * - `Allow` / `Allow Session` / `Allow Workspace` are strictly disabled whenever
 *   `approval.isInputTruncated` or `!approval.isInputLoaded` or `approval.effectiveHasQuestions`.
 * - Interactive `AskUserQuestion` forms require explicit human Submit or Decline.
 */
@Composable
fun ChatPendingApprovalsSection(
    approvals: List<NativeChatApprovalRequest>,
    colorBadge: HostColorBadgeInfo?,
    isPlannerChat: Boolean,
    inFlightIds: Set<String>,
    isLocked: Boolean,
    callbacks: ChatApprovalCallbacks,
    modifier: Modifier = Modifier,
) {
    if (approvals.isEmpty() || isLocked) return

    Box(
        modifier = modifier
            .fillMaxWidth()
            .background(LocalPocketColors.current.Elevated)
            .padding(horizontal = 12.dp, vertical = 8.dp),
        contentAlignment = Alignment.Center,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .widthIn(max = 680.dp)
                .heightIn(max = 380.dp)
                .verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            approvals.forEach { approval ->
                ChatInlineApprovalCard(
                    approval = approval,
                    colorBadge = colorBadge,
                    isPlannerChat = isPlannerChat,
                    isBusy = approval.id in inFlightIds,
                    callbacks = callbacks,
                )
            }
        }
    }
}

@Composable
private fun ChatInlineApprovalCard(
    approval: NativeChatApprovalRequest,
    colorBadge: HostColorBadgeInfo?,
    isPlannerChat: Boolean,
    isBusy: Boolean,
    callbacks: ChatApprovalCallbacks,
) {
    val isQuestionForm = approval.questions.isNotEmpty()
    Surface(
        shape = RoundedCornerShape(14.dp),
        color = LocalPocketColors.current.Background,
        border = BorderStroke(1.dp, LocalPocketColors.current.BorderStrong),
        shadowElevation = 2.dp,
        modifier = Modifier
            .fillMaxWidth()
            .testTag("fastpath.chat.approvalCard.${approval.id}"),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            ApprovalCardHeader(
                approval = approval,
                isQuestionForm = isQuestionForm,
                colorBadge = colorBadge,
            )

            if (isQuestionForm) {
                ChatQuestionApprovalForm(
                    approval = approval,
                    isBusy = isBusy,
                    onSubmit = { answer -> callbacks.onSubmitQuestionAnswer(approval.id, answer) },
                    onDecline = { reason -> callbacks.onDeclineQuestion(approval.id, reason) },
                )
            } else {
                ChatToolApprovalBody(
                    approval = approval,
                    isPlannerChat = isPlannerChat,
                    isBusy = isBusy,
                    callbacks = callbacks,
                )
            }
        }
    }
}

@Composable
private fun ApprovalCardHeader(
    approval: NativeChatApprovalRequest,
    isQuestionForm: Boolean,
    colorBadge: HostColorBadgeInfo?,
) {
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Surface(
            shape = RoundedCornerShape(8.dp),
            color = if (isQuestionForm) LocalPocketColors.current.Accent.copy(alpha = 0.10f) else LocalPocketColors.current.Elevated,
            border = BorderStroke(1.dp, LocalPocketColors.current.Border),
            modifier = Modifier.size(32.dp),
        ) {
            Box(contentAlignment = Alignment.Center) {
                Icon(
                    imageVector = if (isQuestionForm) Icons.AutoMirrored.Rounded.HelpOutline else Icons.Rounded.Build,
                    contentDescription = null,
                    tint = if (isQuestionForm) LocalPocketColors.current.Accent else LocalPocketColors.current.Text,
                    modifier = Modifier.size(18.dp),
                )
            }
        }
        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Text(
                    text = if (isQuestionForm) {
                        approval.displayName?.takeIf { it.isNotBlank() } ?: "Agent Question"
                    } else {
                        approval.displayName ?: approval.toolName
                    },
                    style = MaterialTheme.typography.titleSmall,
                    fontWeight = FontWeight.SemiBold,
                    color = LocalPocketColors.current.Text,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f, fill = false),
                )
                if (colorBadge != null) {
                    HostColorBadgePill(
                        badge = colorBadge,
                        isDarkSurface = false,
                        compact = true,
                    )
                }
            }
            if (approval.title.isNotBlank() && !isQuestionForm) {
                Text(
                    text = approval.title,
                    style = MaterialTheme.typography.bodySmall,
                    color = LocalPocketColors.current.TextDim,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ChatToolApprovalBody(
    approval: NativeChatApprovalRequest,
    isPlannerChat: Boolean,
    isBusy: Boolean,
    callbacks: ChatApprovalCallbacks,
) {
    val scope = rememberCoroutineScope()
    var copiedCommand by remember(approval.id) { mutableStateOf(false) }

    val approvalFilePath = approval.filePath
    if (!approvalFilePath.isNullOrBlank()) {
        Text(
            text = approvalFilePath,
            style = MaterialTheme.typography.labelSmall,
            fontFamily = FontFamily.Monospace,
            color = LocalPocketColors.current.TextDim,
        )
    }

    val approvalReason = approval.reason
    if (!approvalReason.isNullOrBlank()) {
        Text(
            text = approvalReason,
            style = MaterialTheme.typography.bodySmall,
            color = LocalPocketColors.current.Text,
        )
    }

    val approvalSummary = approval.inputSummary
    if (!approvalSummary.isNullOrBlank()) {
        Surface(
            shape = RoundedCornerShape(10.dp),
            color = LocalPocketColors.current.Elevated,
            border = BorderStroke(1.dp, LocalPocketColors.current.Border),
            modifier = Modifier.fillMaxWidth(),
        ) {
            Column(modifier = Modifier.fillMaxWidth()) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(start = 10.dp, end = 4.dp, top = 2.dp, bottom = 2.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text(
                        text = if (approval.isInputTruncated) "Preview (truncated)" else "Command / Input",
                        style = MaterialTheme.typography.labelSmall,
                        color = LocalPocketColors.current.TextDim,
                        fontWeight = FontWeight.Medium,
                    )
                    TextButton(
                        onClick = {
                            callbacks.onCopyText(
                                NativeChatCopyFormatter.approvalInputLabel(approval.isInputTruncated),
                                approvalSummary,
                            )
                            copiedCommand = true
                            scope.launch {
                                delay(1_500L)
                                copiedCommand = false
                            }
                        },
                        contentPadding = PaddingValues(horizontal = 10.dp, vertical = 6.dp),
                        modifier = Modifier
                            .heightIn(min = 48.dp)
                            .testTag("fastpath.chat.approval.copy.${approval.id}"),
                    ) {
                        Icon(
                            imageVector = if (copiedCommand) Icons.Rounded.Check else Icons.Rounded.ContentCopy,
                            contentDescription = null,
                            tint = if (copiedCommand) LocalPocketColors.current.Ok else LocalPocketColors.current.TextDim,
                            modifier = Modifier.size(15.dp),
                        )
                        Spacer(Modifier.width(4.dp))
                        Text(
                            text = if (copiedCommand) {
                                "Copied"
                            } else {
                                NativeChatCopyFormatter.approvalInputLabel(approval.isInputTruncated)
                            },
                            style = MaterialTheme.typography.labelSmall,
                            color = if (copiedCommand) LocalPocketColors.current.Ok else LocalPocketColors.current.TextDim,
                        )
                    }
                }
                HorizontalDivider(color = LocalPocketColors.current.Border)
                SelectionContainer {
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(max = 180.dp)
                            .verticalScroll(rememberScrollState())
                            .horizontalScroll(rememberScrollState())
                            .padding(10.dp),
                    ) {
                        Text(
                            text = approvalSummary,
                            fontFamily = FontFamily.Monospace,
                            fontSize = 12.sp,
                            lineHeight = 17.sp,
                            color = LocalPocketColors.current.Text,
                        )
                    }
                }
            }
        }
    }

    // Fail-closed explanations whenever inline Allow is locked out.
    when {
        approval.effectiveHasQuestions -> {
            Text(
                text = "This prompt contains interactive questions. Open Full View to answer.",
                style = MaterialTheme.typography.labelSmall,
                color = LocalPocketColors.current.Warn,
            )
        }

        !approval.isInputLoaded -> {
            Text(
                text = "Full command details were not loaded. Allow is disabled — open Full View to inspect before allowing.",
                style = MaterialTheme.typography.labelSmall,
                color = LocalPocketColors.current.Warn,
                modifier = Modifier.testTag("fastpath.chat.approval.inputNotLoadedNotice.${approval.id}"),
            )
        }

        approval.isInputTruncated -> {
            val totalChars = approval.inputTotalChars
            val suffix = if (totalChars != null && totalChars > 0) " ($totalChars chars)" else ""
            Text(
                text = "Command input was truncated$suffix. Allow is disabled — open Full View to inspect before allowing.",
                style = MaterialTheme.typography.labelSmall,
                color = LocalPocketColors.current.Warn,
                modifier = Modifier.testTag("fastpath.chat.approval.truncatedNotice.${approval.id}"),
            )
        }
    }

    val allowEnabled = !isBusy && approval.allowsInlineApproval

    FlowRow(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        if (!approval.effectiveHasQuestions) {
            OutlinedButton(
                enabled = !isBusy,
                onClick = { callbacks.onDecide(approval.id, NativeChatApprovalChoice.DENY) },
                shape = RoundedCornerShape(10.dp),
                border = BorderStroke(1.dp, LocalPocketColors.current.Danger),
                modifier = Modifier
                    .heightIn(min = 48.dp)
                    .testTag("fastpath.chat.approval.deny.${approval.id}"),
            ) {
                Text("Deny", color = LocalPocketColors.current.Danger, fontWeight = FontWeight.SemiBold)
            }

            // Always render Allow so fail-closed disabled state is explicit and verifiable.
            Button(
                enabled = allowEnabled,
                onClick = { callbacks.onDecide(approval.id, NativeChatApprovalChoice.ALLOW_ONCE) },
                shape = RoundedCornerShape(10.dp),
                colors = ButtonDefaults.buttonColors(
                    containerColor = LocalPocketColors.current.Ok,
                    disabledContainerColor = LocalPocketColors.current.Border,
                    disabledContentColor = LocalPocketColors.current.TextDim,
                ),
                modifier = Modifier
                    .heightIn(min = 48.dp)
                    .testTag("fastpath.chat.approval.allow.${approval.id}"),
            ) {
                if (isBusy) {
                    CircularProgressIndicator(
                        color = Color.White,
                        strokeWidth = 2.dp,
                        modifier = Modifier.size(16.dp),
                    )
                } else {
                    Text(
                        text = "Allow",
                        color = if (allowEnabled) Color.White else LocalPocketColors.current.TextDim,
                        fontWeight = FontWeight.SemiBold,
                    )
                }
            }

            if (!isPlannerChat && approval.canAllowForSession && approval.allowsInlineApproval) {
                OutlinedButton(
                    enabled = allowEnabled,
                    onClick = { callbacks.onDecide(approval.id, NativeChatApprovalChoice.ALLOW_SESSION) },
                    shape = RoundedCornerShape(10.dp),
                    border = BorderStroke(1.dp, LocalPocketColors.current.Ok),
                    modifier = Modifier.heightIn(min = 48.dp),
                ) {
                    Text("Allow Session", color = LocalPocketColors.current.Ok)
                }
            }

            if (isPlannerChat && "workspace" in approval.rememberScopes && approval.allowsInlineApproval) {
                OutlinedButton(
                    enabled = allowEnabled,
                    onClick = { callbacks.onDecide(approval.id, NativeChatApprovalChoice.ALLOW_WORKSPACE) },
                    shape = RoundedCornerShape(10.dp),
                    border = BorderStroke(1.dp, LocalPocketColors.current.Ok),
                    modifier = Modifier.heightIn(min = 48.dp),
                ) {
                    Text("Allow Workspace", color = LocalPocketColors.current.Ok)
                }
            }
        }

        if (!approval.allowsInlineApproval) {
            Button(
                onClick = callbacks.onOpenFullView,
                shape = RoundedCornerShape(10.dp),
                colors = ButtonDefaults.buttonColors(containerColor = LocalPocketColors.current.Accent),
                modifier = Modifier
                    .heightIn(min = 48.dp)
                    .testTag("fastpath.chat.approval.fullView.${approval.id}"),
            ) {
                Text("Open Full View", color = Color.White, fontWeight = FontWeight.SemiBold)
            }
        }
    }
}

/**
 * Native inline `AskUserQuestion` form supporting single-select radio buttons, multi-select
 * checkboxes, per-question `"Other"` custom answer input, optional decline note, and explicit
 * Submit / Decline actions with zero timers.
 */
@Composable
private fun ChatQuestionApprovalForm(
    approval: NativeChatApprovalRequest,
    isBusy: Boolean,
    onSubmit: (NativeChatQuestionAnswer) -> Unit,
    onDecline: (String?) -> Unit,
) {
    val selectedByIndex = remember(approval.id) { mutableStateMapOf<Int, Set<String>>() }
    val otherTextByIndex = remember(approval.id) { mutableStateMapOf<Int, String>() }
    var declineNote by remember(approval.id) { mutableStateOf("") }

    val validatedAnswer = NativeChatQuestionAnswer.buildValidated(
        questions = approval.questions,
        selectedByIndex = selectedByIndex.mapValues { it.value.toList() },
        customTextByIndex = otherTextByIndex.toMap(),
    )

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .testTag("fastpath.chat.questionForm.${approval.id}"),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        approval.questions.forEachIndexed { qIdx, question ->
            QuestionItemSection(
                questionIndex = qIdx,
                question = question,
                selectedLabels = selectedByIndex[qIdx].orEmpty(),
                otherText = otherTextByIndex[qIdx].orEmpty(),
                enabled = !isBusy,
                onToggleOption = { label ->
                    val current = selectedByIndex[qIdx].orEmpty()
                    if (question.multiSelect) {
                        selectedByIndex[qIdx] = if (label in current) current - label else current + label
                    } else {
                        selectedByIndex[qIdx] = setOf(label)
                        // Clear custom "Other" text when switching to a fixed single-select choice.
                        otherTextByIndex[qIdx] = ""
                    }
                },
                onOtherTextChange = { updated ->
                    otherTextByIndex[qIdx] = updated
                    if (!question.multiSelect && updated.isNotBlank()) {
                        selectedByIndex[qIdx] = emptySet()
                    }
                },
            )
            if (qIdx + 1 < approval.questions.size) {
                HorizontalDivider(color = LocalPocketColors.current.Border)
            }
        }

        OutlinedTextField(
            value = declineNote,
            onValueChange = { declineNote = it },
            enabled = !isBusy,
            label = { Text("Optional note if declining") },
            singleLine = true,
            shape = RoundedCornerShape(10.dp),
            colors = OutlinedTextFieldDefaults.colors(
                focusedBorderColor = LocalPocketColors.current.Accent,
                unfocusedBorderColor = LocalPocketColors.current.BorderStrong,
            ),
            modifier = Modifier
                .fillMaxWidth()
                .testTag("fastpath.chat.questionForm.declineNote.${approval.id}"),
        )

        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            OutlinedButton(
                enabled = !isBusy,
                onClick = { onDecline(declineNote.trim().takeIf { it.isNotEmpty() }) },
                shape = RoundedCornerShape(10.dp),
                border = BorderStroke(1.dp, LocalPocketColors.current.Danger),
                modifier = Modifier
                    .heightIn(min = 48.dp)
                    .testTag("fastpath.chat.questionForm.decline.${approval.id}"),
            ) {
                Text("Decline", color = LocalPocketColors.current.Danger, fontWeight = FontWeight.SemiBold)
            }

            Button(
                enabled = !isBusy && validatedAnswer != null,
                onClick = {
                    if (validatedAnswer != null) {
                        onSubmit(validatedAnswer)
                    }
                },
                shape = RoundedCornerShape(10.dp),
                colors = ButtonDefaults.buttonColors(
                    containerColor = LocalPocketColors.current.Accent,
                    disabledContainerColor = LocalPocketColors.current.Border,
                    disabledContentColor = LocalPocketColors.current.TextDim,
                ),
                modifier = Modifier
                    .weight(1f)
                    .heightIn(min = 48.dp)
                    .testTag("fastpath.chat.questionForm.submit.${approval.id}"),
            ) {
                if (isBusy) {
                    CircularProgressIndicator(
                        color = Color.White,
                        strokeWidth = 2.dp,
                        modifier = Modifier.size(16.dp),
                    )
                } else {
                    Text(
                        text = if (approval.questions.size == 1) "Submit Answer" else "Submit Answers",
                        color = if (validatedAnswer != null) Color.White else LocalPocketColors.current.TextDim,
                        fontWeight = FontWeight.SemiBold,
                    )
                }
            }
        }
    }
}

@Composable
private fun QuestionItemSection(
    questionIndex: Int,
    question: NativeChatQuestionItem,
    selectedLabels: Set<String>,
    otherText: String,
    enabled: Boolean,
    onToggleOption: (String) -> Unit,
    onOtherTextChange: (String) -> Unit,
) {
    Column(
        modifier = Modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        if (question.header.isNotBlank()) {
            Surface(
                shape = RoundedCornerShape(6.dp),
                color = LocalPocketColors.current.Elevated,
            ) {
                Text(
                    text = question.header,
                    style = MaterialTheme.typography.labelSmall,
                    fontWeight = FontWeight.SemiBold,
                    color = LocalPocketColors.current.TextDim,
                    modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp),
                )
            }
        }
        Text(
            text = question.question,
            style = MaterialTheme.typography.bodyMedium,
            fontWeight = FontWeight.Medium,
            color = LocalPocketColors.current.Text,
        )
        if (question.multiSelect) {
            Text(
                text = "Select one or more options",
                style = MaterialTheme.typography.labelSmall,
                color = LocalPocketColors.current.TextDim,
            )
        }

        question.options.forEachIndexed { optIdx, option ->
            val selected = option.label in selectedLabels
            Surface(
                shape = RoundedCornerShape(10.dp),
                color = if (selected) LocalPocketColors.current.Accent.copy(alpha = 0.08f) else LocalPocketColors.current.Elevated,
                border = BorderStroke(
                    width = 1.dp,
                    color = if (selected) LocalPocketColors.current.Accent else LocalPocketColors.current.Border,
                ),
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 48.dp)
                    .clip(RoundedCornerShape(10.dp))
                    .clickable(
                        enabled = enabled,
                        role = if (question.multiSelect) Role.Checkbox else Role.RadioButton,
                    ) { onToggleOption(option.label) }
                    .testTag("fastpath.chat.questionOption.$questionIndex.$optIdx"),
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 12.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Icon(
                        imageVector = if (question.multiSelect) {
                            if (selected) Icons.Rounded.CheckBox else Icons.Rounded.CheckBoxOutlineBlank
                        } else {
                            if (selected) Icons.Rounded.RadioButtonChecked else Icons.Rounded.RadioButtonUnchecked
                        },
                        contentDescription = null,
                        tint = if (selected) LocalPocketColors.current.Accent else LocalPocketColors.current.TextDim,
                        modifier = Modifier.size(20.dp),
                    )
                    Column(modifier = Modifier.weight(1f)) {
                        Text(
                            text = option.label,
                            style = MaterialTheme.typography.bodyMedium,
                            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
                            color = LocalPocketColors.current.Text,
                        )
                        if (option.description.isNotBlank()) {
                            Text(
                                text = option.description,
                                style = MaterialTheme.typography.bodySmall,
                                color = LocalPocketColors.current.TextDim,
                            )
                        }
                    }
                }
            }
        }

        OutlinedTextField(
            value = otherText,
            onValueChange = onOtherTextChange,
            enabled = enabled,
            placeholder = { Text("Other (type a custom answer)…") },
            maxLines = 3,
            shape = RoundedCornerShape(10.dp),
            colors = OutlinedTextFieldDefaults.colors(
                focusedBorderColor = LocalPocketColors.current.Accent,
                unfocusedBorderColor = LocalPocketColors.current.BorderStrong,
            ),
            modifier = Modifier
                .fillMaxWidth()
                .testTag("fastpath.chat.questionOther.$questionIndex"),
        )
    }
}
