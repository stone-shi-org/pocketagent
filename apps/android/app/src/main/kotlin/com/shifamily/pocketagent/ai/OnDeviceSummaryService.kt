package com.shifamily.pocketagent.ai

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.SharedPreferences
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.AutoAwesome
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.ContentCopy
import androidx.compose.material.icons.rounded.ErrorOutline
import androidx.compose.material.icons.rounded.PhoneAndroid
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.google.mlkit.genai.common.FeatureStatus
import com.google.mlkit.genai.summarization.Summarization
import com.google.mlkit.genai.summarization.SummarizationRequest
import com.google.mlkit.genai.summarization.Summarizer
import com.google.mlkit.genai.summarization.SummarizerOptions
import com.shifamily.pocketagent.core.HostColorBadgeInfo
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.OnDeviceSummaryAvailability
import com.shifamily.pocketagent.core.OnDeviceSummaryConfig
import com.shifamily.pocketagent.core.OnDeviceSummaryGateOutcome
import com.shifamily.pocketagent.core.OnDeviceSummaryKind
import com.shifamily.pocketagent.core.OnDeviceSummaryPolicy
import com.shifamily.pocketagent.core.OnDeviceSummaryPreferenceBackend
import com.shifamily.pocketagent.core.OnDeviceSummaryPreferenceStore
import com.shifamily.pocketagent.core.OnDeviceSummaryResult
import com.shifamily.pocketagent.core.PreparedSummaryInput
import com.shifamily.pocketagent.ui.chrome.HostColorBadgePill
import com.shifamily.pocketagent.ui.theme.PocketColors
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.guava.await
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * Backup-excluded SharedPreferences backend storing strictly the single opt-in boolean
 * (`default = false`) for On-Device Summaries (`PA-410`). Zero summaries, prompts, or text
 * are ever written to disk.
 */
class SharedPreferencesOnDeviceSummaryBackend(
    context: Context,
) : OnDeviceSummaryPreferenceBackend {
    private val prefs: SharedPreferences = context.applicationContext.getSharedPreferences(
        OnDeviceSummaryConfig.PREFS_FILE_NAME,
        Context.MODE_PRIVATE,
    )

    override fun loadEnabled(): Boolean =
        prefs.getBoolean(OnDeviceSummaryConfig.PREF_KEY_ENABLED, false)

    override fun saveEnabled(enabled: Boolean) {
        prefs.edit().putBoolean(OnDeviceSummaryConfig.PREF_KEY_ENABLED, enabled).apply()
    }
}

/**
 * Strictly on-device summarization engine abstraction (`PA-410`).
 * Never uses cloud APIs; returns [OnDeviceSummaryAvailability.UnsupportedDevice] on devices
 * or emulators without Android AICore / ML Kit GenAI Summarization support.
 */
interface OnDeviceSummarizerEngine {
    suspend fun checkAvailability(): OnDeviceSummaryAvailability
    suspend fun summarize(prepared: PreparedSummaryInput): String
}

/**
 * Android AICore / ML Kit GenAI Summarization engine (`com.google.mlkit:genai-summarization`).
 *
 * Strictly on-device with zero silent cloud fallback:
 * - Probes [Summarizer.checkFeatureStatus] to detect whether Gemini Nano / AICore is available.
 * - On emulators or older/unsupported hardware, cleanly reports
 *   [OnDeviceSummaryAvailability.UnsupportedDevice] so the settings toggle & actions stay hidden.
 * - Never auto-downloads huge models silently in the background; reports [ModelUnavailable] when
 *   not ready on device.
 */
class MlKitGenAiSummarizerEngine(
    context: Context,
) : OnDeviceSummarizerEngine {
    private val appContext = context.applicationContext

    private fun buildOptions(kind: OnDeviceSummaryKind): SummarizerOptions {
        val inputType = when (kind) {
            OnDeviceSummaryKind.VOICE_NOTE -> SummarizerOptions.InputType.CONVERSATION
            OnDeviceSummaryKind.TERMINAL_ERROR_LOG,
            OnDeviceSummaryKind.GIT_DIFF,
            -> SummarizerOptions.InputType.ARTICLE
        }
        return SummarizerOptions.builder(appContext)
            .setInputType(inputType)
            .setOutputType(SummarizerOptions.OutputType.THREE_BULLETS)
            .setLanguage(SummarizerOptions.Language.ENGLISH)
            .build()
    }

    override suspend fun checkAvailability(): OnDeviceSummaryAvailability = withContext(Dispatchers.IO) {
        var client: Summarizer? = null
        try {
            client = Summarization.getClient(buildOptions(OnDeviceSummaryKind.GIT_DIFF))
            when (client.checkFeatureStatus().await()) {
                FeatureStatus.AVAILABLE -> OnDeviceSummaryAvailability.Available
                FeatureStatus.DOWNLOADABLE -> OnDeviceSummaryAvailability.Downloadable
                FeatureStatus.DOWNLOADING -> OnDeviceSummaryAvailability.Downloading
                else -> OnDeviceSummaryAvailability.UnsupportedDevice
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (_: Throwable) {
            // Devices/emulators without Android AICore or ML Kit GenAI runtime gracefully hide the feature.
            OnDeviceSummaryAvailability.UnsupportedDevice
        } finally {
            try {
                client?.close()
            } catch (_: Throwable) {
            }
        }
    }

    override suspend fun summarize(prepared: PreparedSummaryInput): String = withContext(Dispatchers.IO) {
        var client: Summarizer? = null
        try {
            client = Summarization.getClient(buildOptions(prepared.kind))
            val status = client.checkFeatureStatus().await()
            if (status != FeatureStatus.AVAILABLE) {
                throw IllegalStateException(
                    "On-device summarization is unavailable on this device right now (zero cloud fallback).",
                )
            }
            val request = SummarizationRequest.builder(prepared.formattedTextForSummarizer).build()
            val response = client.runInference(request).await()
            val summary = response.summary.trim()
            if (summary.isEmpty()) {
                throw IllegalStateException("On-device model returned an empty summary.")
            }
            summary
        } finally {
            try {
                client?.close()
            } catch (_: Throwable) {
            }
        }
    }
}

/** Strictly memory-only UI state for [OnDeviceSummaryManager]. */
data class OnDeviceSummaryUiState(
    val availability: OnDeviceSummaryAvailability = OnDeviceSummaryAvailability.UnsupportedDevice,
    val isEnabled: Boolean = false,
    val isLocked: Boolean = false,
    val isSummarizing: Boolean = false,
    val activeKind: OnDeviceSummaryKind? = null,
    val activeSourceTitle: String? = null,
    val result: OnDeviceSummaryResult? = null,
    val errorMessage: String? = null,
) {
    /** Toggle in `ServerSwitcherSheet` is hidden on unsupported devices/emulators. */
    val shouldShowSettingsToggle: Boolean
        get() = OnDeviceSummaryPolicy.shouldShowSettingsToggle(availability)

    /** 1-tap Summarize buttons are shown only when supported, opted in, and unlocked. */
    fun shouldShowAction(isLockedOverride: Boolean = isLocked): Boolean =
        OnDeviceSummaryPolicy.shouldShowSummarizeAction(
            isEnabled = isEnabled,
            isLocked = isLockedOverride,
            availability = availability,
        )
}

/**
 * Process-scoped strictly memory-only coordinator for opt-in On-Device AI Summaries (`PA-410`).
 *
 * Security invariants:
 * - Default-OFF preference persisted only as a single boolean in backup-excluded prefs.
 * - Zero silent cloud fallback: strictly on-device AICore / ML Kit GenAI Summarization.
 * - Strictly RAM-only summary output; wiped immediately on App Lock, logout, server switch,
 *   server delete, toggle OFF, or sheet dismissal.
 * - Strictly read-only: never auto-sends prompts, never executes commands, never modifies notes.
 */
class OnDeviceSummaryManager(
    context: Context,
    private val engine: OnDeviceSummarizerEngine = MlKitGenAiSummarizerEngine(context),
    private val preferenceStore: OnDeviceSummaryPreferenceStore = OnDeviceSummaryPreferenceStore(
        SharedPreferencesOnDeviceSummaryBackend(context),
    ),
    initialLocked: Boolean = false,
    private val scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate),
) {
    private val _uiState = MutableStateFlow(
        OnDeviceSummaryUiState(
            availability = OnDeviceSummaryAvailability.UnsupportedDevice,
            isEnabled = preferenceStore.isEnabled,
            isLocked = initialLocked,
        ),
    )
    val uiState: StateFlow<OnDeviceSummaryUiState> = _uiState.asStateFlow()

    val current: OnDeviceSummaryUiState
        get() = _uiState.value

    private var activeJob: Job? = null
    private var generation: Long = 0L

    init {
        refreshAvailability()
    }

    fun refreshAvailability() {
        scope.launch {
            val probed = try {
                engine.checkAvailability()
            } catch (_: Throwable) {
                OnDeviceSummaryAvailability.UnsupportedDevice
            }
            _uiState.value = _uiState.value.copy(availability = probed)
        }
    }

    fun setEnabled(enabled: Boolean, isLocked: Boolean): Boolean {
        val written = preferenceStore.setEnabled(enabled, isLocked = isLocked)
        if (!written) return false
        if (!enabled) {
            clearAll()
        }
        _uiState.value = _uiState.value.copy(isEnabled = preferenceStore.isEnabled)
        return true
    }

    fun setLocked(locked: Boolean) {
        if (locked) {
            cancelAndClearMemoryOnly(nextLocked = true)
        } else {
            _uiState.value = _uiState.value.copy(isLocked = false)
            refreshAvailability()
        }
    }

    fun clearAll() {
        cancelAndClearMemoryOnly(nextLocked = _uiState.value.isLocked)
    }

    fun summarize(
        rawText: String,
        kind: OnDeviceSummaryKind,
        sourceTitle: String,
        isLocked: Boolean,
    ) {
        val currentAvailability = _uiState.value.availability
        when (
            val gate = OnDeviceSummaryPolicy.evaluate(
                isEnabled = preferenceStore.isEnabled,
                isLocked = isLocked,
                availability = currentAvailability,
                inputText = rawText,
            )
        ) {
            OnDeviceSummaryGateOutcome.DENIED_APP_LOCKED -> {
                cancelAndClearMemoryOnly(nextLocked = true)
                return
            }

            OnDeviceSummaryGateOutcome.DENIED_TOGGLE_OFF,
            OnDeviceSummaryGateOutcome.DENIED_MODEL_UNAVAILABLE,
            OnDeviceSummaryGateOutcome.DENIED_EMPTY_INPUT,
            -> {
                activeJob?.cancel()
                activeJob = null
                generation += 1L
                _uiState.value = _uiState.value.copy(
                    isLocked = false,
                    isSummarizing = false,
                    activeKind = kind,
                    activeSourceTitle = sourceTitle,
                    result = null,
                    errorMessage = gate.userMessage ?: "On-device summarization is unavailable.",
                )
                return
            }

            OnDeviceSummaryGateOutcome.ALLOWED -> {
                activeJob?.cancel()
                generation += 1L
                val runGen = generation
                val prepared = OnDeviceSummaryPolicy.prepareInput(rawText, kind)
                _uiState.value = _uiState.value.copy(
                    isLocked = false,
                    isSummarizing = true,
                    activeKind = kind,
                    activeSourceTitle = sourceTitle,
                    result = null,
                    errorMessage = null,
                )
                activeJob = scope.launch {
                    try {
                        val rawSummary = engine.summarize(prepared)
                        val clamped = OnDeviceSummaryPolicy.sanitizeSummaryOutput(rawSummary)
                        if (runGen != generation || _uiState.value.isLocked || !preferenceStore.isEnabled) {
                            return@launch
                        }
                        if (clamped.isEmpty()) {
                            _uiState.value = _uiState.value.copy(
                                isSummarizing = false,
                                result = null,
                                errorMessage = "On-device model returned an empty summary.",
                            )
                        } else {
                            _uiState.value = _uiState.value.copy(
                                isSummarizing = false,
                                result = OnDeviceSummaryResult(
                                    kind = kind,
                                    sourceTitle = sourceTitle,
                                    summaryText = clamped,
                                    inputCharCount = prepared.originalCharCount,
                                    wasInputTruncated = prepared.wasTruncated,
                                    generatedAtEpochMs = System.currentTimeMillis(),
                                ),
                                errorMessage = null,
                            )
                        }
                    } catch (ce: CancellationException) {
                        throw ce
                    } catch (t: Throwable) {
                        if (runGen != generation || _uiState.value.isLocked) {
                            return@launch
                        }
                        _uiState.value = _uiState.value.copy(
                            isSummarizing = false,
                            result = null,
                            errorMessage = t.message?.take(200)
                                ?: "On-device summarization failed (zero cloud fallback).",
                        )
                    }
                }
            }
        }
    }

    private fun cancelAndClearMemoryOnly(nextLocked: Boolean) {
        activeJob?.cancel()
        activeJob = null
        generation += 1L
        _uiState.value = _uiState.value.copy(
            isLocked = nextLocked,
            isSummarizing = false,
            activeKind = null,
            activeSourceTitle = null,
            result = null,
            errorMessage = null,
        )
    }
}

/**
 * Read-only Material 3 modal sheet displaying strictly memory-only on-device summary output.
 * Wipes immediately on dismiss or App Lock; never auto-sends or executes actions.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun OnDeviceSummarySheet(
    manager: OnDeviceSummaryManager,
    colorBadge: HostColorBadgeInfo? = null,
    isLocked: Boolean,
    onHaptic: (NativeHapticStyle) -> Unit = {},
    onDismiss: () -> Unit,
) {
    val uiState by manager.uiState.collectAsState()
    val context = LocalContext.current
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    var copied by remember(uiState.result?.generatedAtEpochMs) { mutableStateOf(false) }

    LaunchedEffect(isLocked) {
        if (isLocked) {
            manager.clearAll()
            onDismiss()
        }
    }

    DisposableEffect(Unit) {
        onDispose {
            manager.clearAll()
        }
    }

    LaunchedEffect(copied) {
        if (copied) {
            delay(1_800L)
            copied = false
        }
    }

    if (isLocked) return

    ModalBottomSheet(
        onDismissRequest = {
            manager.clearAll()
            onDismiss()
        },
        sheetState = sheetState,
        containerColor = PocketColors.Background,
        contentColor = PocketColors.Text,
        modifier = Modifier.testTag("onDeviceSummary.sheet"),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp)
                .padding(bottom = 24.dp)
                .navigationBarsPadding(),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    modifier = Modifier.weight(1f),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.AutoAwesome,
                        contentDescription = null,
                        tint = PocketColors.Accent,
                        modifier = Modifier.size(20.dp),
                    )
                    Column(modifier = Modifier.weight(1f)) {
                        Text(
                            text = uiState.activeKind?.displayTitle ?: "On-Device Summary",
                            style = MaterialTheme.typography.titleMedium,
                            fontWeight = FontWeight.SemiBold,
                            color = PocketColors.Text,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            uiState.activeSourceTitle?.takeIf { it.isNotBlank() }?.let { title ->
                                Text(
                                    text = title,
                                    style = MaterialTheme.typography.labelSmall,
                                    color = PocketColors.TextDim,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.weight(1f, fill = false),
                                )
                            }
                            if (colorBadge != null) {
                                HostColorBadgePill(
                                    badge = colorBadge,
                                    isDarkSurface = false,
                                    compact = true,
                                )
                            }
                        }
                    }
                }
                IconButton(
                    onClick = {
                        manager.clearAll()
                        onDismiss()
                    },
                    modifier = Modifier.testTag("onDeviceSummary.closeButton"),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Close,
                        contentDescription = "Close summary",
                        tint = PocketColors.TextDim,
                    )
                }
            }

            // Strictly on-device / zero-cloud badge
            Surface(
                shape = CircleShape,
                color = PocketColors.Accent.copy(alpha = 0.12f),
                border = BorderStroke(0.75.dp, PocketColors.Accent.copy(alpha = 0.32f)),
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 10.dp, vertical = 5.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.PhoneAndroid,
                        contentDescription = null,
                        tint = PocketColors.Accent,
                        modifier = Modifier.size(14.dp),
                    )
                    Text(
                        text = "Strictly on-device · Zero cloud · Read-only RAM",
                        style = MaterialTheme.typography.labelSmall,
                        fontWeight = FontWeight.SemiBold,
                        color = PocketColors.Accent,
                    )
                }
            }

            HorizontalDivider(color = PocketColors.Border)

            when {
                uiState.isSummarizing -> {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(vertical = 24.dp),
                        horizontalArrangement = Arrangement.Center,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        CircularProgressIndicator(
                            modifier = Modifier.size(20.dp),
                            strokeWidth = 2.dp,
                            color = PocketColors.Accent,
                        )
                        Spacer(modifier = Modifier.width(10.dp))
                        Text(
                            text = "Summarizing locally on device…",
                            style = MaterialTheme.typography.bodyMedium,
                            color = PocketColors.TextDim,
                        )
                    }
                }

                uiState.errorMessage != null -> {
                    Surface(
                        shape = RoundedCornerShape(12.dp),
                        color = PocketColors.Danger.copy(alpha = 0.08f),
                        border = BorderStroke(1.dp, PocketColors.Danger.copy(alpha = 0.30f)),
                        modifier = Modifier
                            .fillMaxWidth()
                            .testTag("onDeviceSummary.errorBanner"),
                    ) {
                        Row(
                            modifier = Modifier.padding(12.dp),
                            verticalAlignment = Alignment.Top,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.ErrorOutline,
                                contentDescription = null,
                                tint = PocketColors.Danger,
                                modifier = Modifier.size(18.dp),
                            )
                            Text(
                                text = uiState.errorMessage.orEmpty(),
                                style = MaterialTheme.typography.bodySmall,
                                color = PocketColors.Danger,
                            )
                        }
                    }
                }

                uiState.result != null -> {
                    val summary = uiState.result!!
                    Surface(
                        shape = RoundedCornerShape(14.dp),
                        color = PocketColors.Elevated,
                        border = BorderStroke(1.dp, PocketColors.Border),
                        modifier = Modifier
                            .fillMaxWidth()
                            .testTag("onDeviceSummary.resultCard"),
                    ) {
                        SelectionContainer {
                            Text(
                                text = summary.summaryText,
                                style = MaterialTheme.typography.bodyMedium,
                                color = PocketColors.Text,
                                modifier = Modifier.padding(14.dp),
                            )
                        }
                    }
                    if (summary.wasInputTruncated) {
                        Text(
                            text = "Input was trimmed locally to fit the on-device model context window.",
                            style = MaterialTheme.typography.labelSmall,
                            color = PocketColors.TextDim,
                        )
                    }
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        OutlinedButton(
                            onClick = {
                                val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                                cm?.setPrimaryClip(
                                    ClipData.newPlainText("PocketAgent On-Device Summary", summary.summaryText),
                                )
                                copied = true
                                onHaptic(NativeHapticStyle.LIGHT)
                            },
                            shape = RoundedCornerShape(10.dp),
                            border = BorderStroke(
                                1.dp,
                                if (copied) PocketColors.Ok else PocketColors.BorderStrong,
                            ),
                            modifier = Modifier
                                .weight(1f)
                                .height(42.dp)
                                .testTag("onDeviceSummary.copyButton"),
                        ) {
                            Icon(
                                imageVector = if (copied) Icons.Rounded.Check else Icons.Rounded.ContentCopy,
                                contentDescription = null,
                                tint = if (copied) PocketColors.Ok else PocketColors.Text,
                                modifier = Modifier.size(16.dp),
                            )
                            Spacer(modifier = Modifier.width(6.dp))
                            Text(
                                text = if (copied) "Summary Copied" else "Copy Summary",
                                color = if (copied) PocketColors.Ok else PocketColors.Text,
                                fontWeight = FontWeight.Medium,
                            )
                        }
                        OutlinedButton(
                            onClick = {
                                manager.clearAll()
                                onDismiss()
                            },
                            shape = RoundedCornerShape(10.dp),
                            border = BorderStroke(1.dp, PocketColors.Accent),
                            modifier = Modifier
                                .height(42.dp)
                                .testTag("onDeviceSummary.doneButton"),
                        ) {
                            Text(
                                text = "Done",
                                color = PocketColors.Accent,
                                fontWeight = FontWeight.SemiBold,
                            )
                        }
                    }
                }
            }

            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(PocketColors.Elevated, RoundedCornerShape(10.dp))
                    .padding(10.dp),
            ) {
                Text(
                    text = "This summary stays strictly in RAM and is wiped automatically when closed or when App Lock engages. It never sends prompts or executes actions.",
                    style = MaterialTheme.typography.labelSmall,
                    color = PocketColors.TextDim,
                )
            }
        }
    }
}
