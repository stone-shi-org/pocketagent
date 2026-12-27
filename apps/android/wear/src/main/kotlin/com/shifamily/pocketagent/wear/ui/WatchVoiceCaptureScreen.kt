package com.shifamily.pocketagent.wear.ui

import android.app.Activity
import android.content.Intent
import android.speech.RecognizerIntent
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.Send
import androidx.compose.material.icons.rounded.CalendarToday
import androidx.compose.material.icons.rounded.CheckCircle
import androidx.compose.material.icons.rounded.DeleteOutline
import androidx.compose.material.icons.rounded.Inbox
import androidx.compose.material.icons.rounded.Mic
import androidx.compose.material.icons.rounded.Warning
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.wear.compose.foundation.lazy.ScalingLazyColumn
import androidx.wear.compose.foundation.lazy.rememberScalingLazyListState
import androidx.wear.compose.material.Card
import androidx.wear.compose.material.Chip
import androidx.wear.compose.material.ChipDefaults
import androidx.wear.compose.material.CircularProgressIndicator
import androidx.wear.compose.material.Icon
import androidx.wear.compose.material.ListHeader
import androidx.wear.compose.material.MaterialTheme
import androidx.wear.compose.material.PositionIndicator
import androidx.wear.compose.material.Scaffold
import androidx.wear.compose.material.Text
import androidx.wear.compose.material.TimeText
import androidx.wear.compose.material.Vignette
import androidx.wear.compose.material.VignettePosition
import com.shifamily.pocketagent.core.WatchCaptureDestination
import com.shifamily.pocketagent.core.WatchCompanionLimits
import com.shifamily.pocketagent.core.WatchCompanionState
import com.shifamily.pocketagent.core.WatchPrivacySanitizer
import com.shifamily.pocketagent.core.WatchVoiceCaptureResponse
import kotlinx.coroutines.launch

/**
 * Instant wrist voice capture using Wear OS native system dictation (`RecognizerIntent`),
 * sending a surrogate-safe, 2,000-code-point-bounded note over the Wearable Data Layer
 * into the phone's `OfflineCaptureQueueStore` (Daily Note or Inbox).
 */
@Composable
fun WatchVoiceCaptureScreen(
    state: WatchCompanionState,
    isSending: Boolean,
    onSendNote: suspend (String, WatchCaptureDestination) -> WatchVoiceCaptureResponse,
) {
    val listState = rememberScalingLazyListState()
    val scope = rememberCoroutineScope()
    val haptics = LocalHapticFeedback.current

    var destination by remember { mutableStateOf(WatchCaptureDestination.DAILY_NOTE) }
    var draftText by remember { mutableStateOf("") }
    var lastResponse by remember { mutableStateOf<WatchVoiceCaptureResponse?>(null) }
    var dictationUnavailable by remember { mutableStateOf(false) }

    val speechLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.StartActivityForResult(),
    ) { result ->
        if (result.resultCode == Activity.RESULT_OK) {
            val matches = result.data?.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS)
            val dictated = matches?.firstOrNull().orEmpty()
            if (dictated.isNotBlank()) {
                val combined = if (draftText.isBlank()) dictated else "$draftText $dictated"
                draftText = WatchPrivacySanitizer.truncateByCodePoints(
                    combined,
                    WatchCompanionLimits.MAX_VOICE_NOTE_CODE_POINTS,
                )
                lastResponse = null
            }
        }
    }

    val codePointCount = WatchPrivacySanitizer.codePointCount(draftText)
    val isRestricted = state.summary.reachability.isRestricted
    val canSend = !isSending &&
        !isRestricted &&
        WatchPrivacySanitizer.sanitizeVoiceNoteText(draftText) != null

    Scaffold(
        timeText = { TimeText() },
        vignette = { Vignette(vignettePosition = VignettePosition.TopAndBottom) },
        positionIndicator = { PositionIndicator(scalingLazyListState = listState) },
    ) {
        ScalingLazyColumn(
            modifier = Modifier.fillMaxSize(),
            state = listState,
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            item {
                ListHeader {
                    Text(
                        text = "Voice Note",
                        style = MaterialTheme.typography.title3,
                    )
                }
            }

            if (isRestricted) {
                item {
                    Text(
                        text = "Unlock PocketAgent on phone to capture notes.",
                        style = MaterialTheme.typography.caption2,
                        color = MaterialTheme.colors.onSurfaceVariant,
                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
                    )
                }
            } else {
                item {
                    val destIcon = when (destination) {
                        WatchCaptureDestination.DAILY_NOTE -> Icons.Rounded.CalendarToday
                        WatchCaptureDestination.INBOX_NOTE -> Icons.Rounded.Inbox
                    }
                    Chip(
                        modifier = Modifier.fillMaxWidth(),
                        onClick = {
                            destination = when (destination) {
                                WatchCaptureDestination.DAILY_NOTE -> WatchCaptureDestination.INBOX_NOTE
                                WatchCaptureDestination.INBOX_NOTE -> WatchCaptureDestination.DAILY_NOTE
                            }
                        },
                        label = { Text(destination.displayName, maxLines = 1) },
                        secondaryLabel = { Text("Tap to switch target", maxLines = 1) },
                        icon = {
                            Icon(
                                imageVector = destIcon,
                                contentDescription = null,
                                modifier = Modifier.size(20.dp),
                            )
                        },
                        colors = ChipDefaults.secondaryChipColors(),
                    )
                }

                item {
                    Chip(
                        modifier = Modifier.fillMaxWidth(),
                        enabled = !isSending,
                        onClick = {
                            dictationUnavailable = false
                            val speechIntent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
                                putExtra(
                                    RecognizerIntent.EXTRA_LANGUAGE_MODEL,
                                    RecognizerIntent.LANGUAGE_MODEL_FREE_FORM,
                                )
                                putExtra(RecognizerIntent.EXTRA_PROMPT, "Dictate a PocketAgent note")
                            }
                            try {
                                speechLauncher.launch(speechIntent)
                            } catch (_: Exception) {
                                dictationUnavailable = true
                            }
                        },
                        label = {
                            Text(
                                text = if (draftText.isEmpty()) "Dictate Note" else "Dictate More",
                                maxLines = 1,
                            )
                        },
                        icon = {
                            Icon(
                                imageVector = Icons.Rounded.Mic,
                                contentDescription = null,
                                modifier = Modifier.size(20.dp),
                            )
                        },
                        colors = ChipDefaults.primaryChipColors(),
                    )
                }

                if (dictationUnavailable) {
                    item {
                        Text(
                            text = "Voice dictation is unavailable on this watch.",
                            style = MaterialTheme.typography.caption3,
                            color = Color(0xFFF59E0B),
                            modifier = Modifier.padding(horizontal = 8.dp),
                        )
                    }
                }

                if (draftText.isNotEmpty()) {
                    item {
                        Card(
                            onClick = {},
                            enabled = false,
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                Text(
                                    text = draftText,
                                    style = MaterialTheme.typography.caption2,
                                    maxLines = 4,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                Text(
                                    text = "$codePointCount/${WatchCompanionLimits.MAX_VOICE_NOTE_CODE_POINTS}",
                                    style = MaterialTheme.typography.caption3,
                                    color = MaterialTheme.colors.onSurfaceVariant,
                                )
                            }
                        }
                    }

                    item {
                        Chip(
                            modifier = Modifier.fillMaxWidth(),
                            enabled = !isSending,
                            onClick = { draftText = "" },
                            label = { Text("Clear", maxLines = 1) },
                            icon = {
                                Icon(
                                    imageVector = Icons.Rounded.DeleteOutline,
                                    contentDescription = null,
                                    modifier = Modifier.size(18.dp),
                                )
                            },
                            colors = ChipDefaults.secondaryChipColors(),
                        )
                    }
                }

                val currentResponse = lastResponse
                if (currentResponse != null) {
                    item {
                        Card(
                            onClick = {},
                            enabled = false,
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Icon(
                                    imageVector = if (currentResponse.status.isSuccess) {
                                        Icons.Rounded.CheckCircle
                                    } else {
                                        Icons.Rounded.Warning
                                    },
                                    contentDescription = null,
                                    tint = if (currentResponse.status.isSuccess) {
                                        Color(0xFF22C55E)
                                    } else {
                                        Color(0xFFF59E0B)
                                    },
                                    modifier = Modifier.size(16.dp),
                                )
                                Text(
                                    text = currentResponse.message,
                                    style = MaterialTheme.typography.caption2,
                                )
                            }
                        }
                    }
                }

                item {
                    Chip(
                        modifier = Modifier.fillMaxWidth(),
                        enabled = canSend,
                        onClick = {
                            if (!canSend) return@Chip
                            val textToSend = draftText
                            val target = destination
                            scope.launch {
                                val result = onSendNote(textToSend, target)
                                lastResponse = result
                                haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                if (result.status.isSuccess) {
                                    draftText = ""
                                }
                            }
                        },
                        label = {
                            Text(
                                text = if (isSending) {
                                    "Saving…"
                                } else {
                                    "Save to ${destination.displayName}"
                                },
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        },
                        icon = {
                            if (isSending) {
                                CircularProgressIndicator(
                                    modifier = Modifier.size(18.dp),
                                    strokeWidth = 2.dp,
                                )
                            } else {
                                Icon(
                                    imageVector = Icons.AutoMirrored.Rounded.Send,
                                    contentDescription = null,
                                    modifier = Modifier.size(18.dp),
                                )
                            }
                        },
                        colors = ChipDefaults.primaryChipColors(),
                    )
                }
            }
        }
    }
}
