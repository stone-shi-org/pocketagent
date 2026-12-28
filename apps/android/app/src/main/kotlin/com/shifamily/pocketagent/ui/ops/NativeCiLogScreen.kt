package com.shifamily.pocketagent.ui.ops

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.OpenInNew
import androidx.compose.material.icons.automirrored.rounded.Send
import androidx.compose.material.icons.automirrored.rounded.WrapText
import androidx.compose.material.icons.rounded.CheckCircle
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.ContentCopy
import androidx.compose.material.icons.rounded.ErrorOutline
import androidx.compose.material.icons.rounded.Lock
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.Search
import androidx.compose.material.icons.rounded.WarningAmber
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.shifamily.pocketagent.core.AppLockPolicy
import com.shifamily.pocketagent.core.CiLogLineSeverity
import com.shifamily.pocketagent.core.CiLogSendFailureState
import com.shifamily.pocketagent.core.CiLogViewerRequest
import com.shifamily.pocketagent.core.HostColorBadgeInfo
import com.shifamily.pocketagent.core.NativeCiLogStore
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.OpsCiBuildState
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.ui.chrome.HostColorBadgePill
import com.shifamily.pocketagent.ui.theme.PocketColors
import kotlinx.coroutines.launch

private val LogGutterBg = Color(0xFF10151D)
private val LogErrorBg = Color(0x38E02D23)
private val LogErrorText = Color(0xFFFFA198)
private val LogWarnBg = Color(0x2EB26A00)
private val LogWarnText = Color(0xFFFFD166)
private val LogSelectedBg = Color(0xFF1E3A5F)
private val LogDimText = Color(0xFF8B949E)

/**
 * Native 120 Hz Jetpack Compose CI Build Log Viewer (PA-408, mirroring iOS PA-395).
 *
 * - Consumes `GET [/h/<hostId>]/api/ci/agent-builds/:id/logs`.
 * - Searchable log stream with **Jump to Error** chip, line-targeted **Copy Excerpt**,
 *   and 1-tap explicit **Send Failure to Agent** (`POST .../send-failure`).
 * - Strictly memory-only; wiped immediately on dismiss, App Lock, logout, or server switch.
 */
@Composable
fun NativeCiLogScreen(
    ciLogStore: NativeCiLogStore,
    profile: ServerProfile?,
    request: CiLogViewerRequest,
    isLocked: Boolean,
    colorBadge: HostColorBadgeInfo? = null,
    onOpenRoute: (String) -> Unit,
    onRequestSignIn: (() -> Unit)? = null,
    onHaptic: (NativeHapticStyle) -> Unit = {},
    onDismiss: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val uiState by ciLogStore.state.collectAsState()
    val listState = rememberLazyListState()

    var wrapLines by remember { mutableStateOf(false) }
    var selectedLineNumber by remember(request.id) { mutableStateOf<Int?>(null) }
    var copyBanner by remember(request.id) { mutableStateOf<String?>(null) }

    fun cleanupAndDismiss() {
        ciLogStore.clearAll()
        onDismiss()
    }

    BackHandler(enabled = true) {
        cleanupAndDismiss()
    }

    LaunchedEffect(isLocked) {
        if (isLocked) {
            ciLogStore.setLocked(true)
            cleanupAndDismiss()
        }
    }

    LaunchedEffect(request.id, profile?.id) {
        if (!AppLockPolicy.allowsCiLogViewerPresentation(isLocked = isLocked)) {
            cleanupAndDismiss()
            return@LaunchedEffect
        }
        ciLogStore.load(profile = profile, request = request)
    }

    DisposableEffect(request.id) {
        onDispose {
            ciLogStore.clearAll()
        }
    }

    fun copyExcerpt() {
        val excerpt = ciLogStore.copyableExcerpt(aroundLine = selectedLineNumber)
        if (excerpt.isEmpty()) return
        try {
            val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
            cm?.setPrimaryClip(ClipData.newPlainText("CI log excerpt", excerpt))
            onHaptic(NativeHapticStyle.LIGHT)
            copyBanner = "Copied log excerpt to clipboard."
        } catch (_: Exception) {
        }
    }

    val displayedLines = remember(uiState.lines, uiState.searchQuery, uiState.isLocked) {
        uiState.filteredLines
    }
    val effectiveState = uiState.response?.buildState ?: request.state

    Surface(
        color = PocketColors.Elevated,
        modifier = modifier
            .fillMaxSize()
            .statusBarsPadding()
            .navigationBarsPadding()
            .testTag("ciLog.sheet"),
    ) {
        if (isLocked) {
            Box(modifier = Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                Column(
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Lock,
                        contentDescription = null,
                        tint = PocketColors.TextDim,
                        modifier = Modifier.size(32.dp),
                    )
                    Text(
                        text = "Unlock PocketAgent to view CI build logs.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = PocketColors.TextDim,
                    )
                }
            }
        } else {
            Column(modifier = Modifier.fillMaxSize()) {
                // Header
                Surface(color = PocketColors.Background) {
                    Column {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 8.dp, vertical = 6.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            IconButton(
                                onClick = {
                                    if (!isLocked && !uiState.isLoading) {
                                        onHaptic(NativeHapticStyle.LIGHT)
                                        scope.launch {
                                            ciLogStore.load(profile = profile, request = request)
                                        }
                                    }
                                },
                                enabled = !isLocked && !uiState.isLoading,
                                modifier = Modifier.testTag("ciLog.refreshButton"),
                            ) {
                                if (uiState.isLoading) {
                                    CircularProgressIndicator(
                                        modifier = Modifier.size(18.dp),
                                        strokeWidth = 2.dp,
                                        color = PocketColors.Accent,
                                    )
                                } else {
                                    Icon(
                                        imageVector = Icons.Rounded.Refresh,
                                        contentDescription = "Refresh CI logs",
                                        tint = PocketColors.Text,
                                    )
                                }
                            }

                            Column(modifier = Modifier.weight(1f)) {
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                ) {
                                    Text(
                                        text = "${request.repoName} · ${request.branch}",
                                        style = MaterialTheme.typography.titleSmall,
                                        fontWeight = FontWeight.SemiBold,
                                        color = PocketColors.Text,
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
                                val meta = buildList {
                                    (uiState.response?.buildKey ?: request.buildKey)?.let { add(it) }
                                    uiState.response?.let { resp ->
                                        add("${resp.lineCount} lines")
                                        if (resp.truncated) add("truncated")
                                    }
                                }.joinToString(" · ")
                                if (meta.isNotEmpty()) {
                                    Text(
                                        text = meta,
                                        style = MaterialTheme.typography.labelSmall,
                                        fontFamily = FontFamily.Monospace,
                                        color = PocketColors.TextDim,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                            }

                            IconButton(
                                onClick = {
                                    wrapLines = !wrapLines
                                    onHaptic(NativeHapticStyle.SELECTION)
                                },
                                modifier = Modifier.testTag("ciLog.wrapToggle"),
                            ) {
                                Icon(
                                    imageVector = Icons.AutoMirrored.Rounded.WrapText,
                                    contentDescription = if (wrapLines) "Disable line wrap" else "Enable line wrap",
                                    tint = if (wrapLines) PocketColors.Accent else PocketColors.TextDim,
                                )
                            }

                            IconButton(
                                onClick = { copyExcerpt() },
                                enabled = uiState.lines.isNotEmpty(),
                                modifier = Modifier.testTag("ciLog.copyExcerptButton"),
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.ContentCopy,
                                    contentDescription = "Copy log excerpt",
                                    tint = if (uiState.lines.isNotEmpty()) PocketColors.Text else PocketColors.TextDim,
                                )
                            }

                            TextButton(
                                onClick = { cleanupAndDismiss() },
                                modifier = Modifier.testTag("ciLog.doneButton"),
                            ) {
                                Text(
                                    text = "Done",
                                    fontWeight = FontWeight.SemiBold,
                                    color = PocketColors.Accent,
                                )
                            }
                        }

                        // Status & jobs chips + Search bar + Jump-to-error chip
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .horizontalScroll(rememberScrollState())
                                .padding(horizontal = 12.dp, vertical = 2.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            CiStatePill(state = effectiveState)
                            if (uiState.errorLineNumbers.isNotEmpty()) {
                                val count = uiState.errorLineNumbers.size
                                Surface(
                                    shape = CircleShape,
                                    color = PocketColors.Danger.copy(alpha = 0.14f),
                                    border = BorderStroke(0.75.dp, PocketColors.Danger.copy(alpha = 0.45f)),
                                    modifier = Modifier
                                        .clip(CircleShape)
                                        .clickable {
                                            val target = ciLogStore.jumpToNextError() ?: return@clickable
                                            onHaptic(NativeHapticStyle.SELECTION)
                                            if (uiState.searchQuery.isNotBlank()) {
                                                ciLogStore.updateSearchQuery("")
                                            }
                                            selectedLineNumber = target
                                            val idx = (target - 1).coerceIn(0, maxOf(0, uiState.lines.lastIndex))
                                            scope.launch { listState.animateScrollToItem(idx) }
                                        }
                                        .testTag("ciLog.jumpToErrorChip")
                                        .semantics { contentDescription = "Jump to next error line" },
                                ) {
                                    Row(
                                        modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                                    ) {
                                        Icon(
                                            imageVector = Icons.Rounded.ErrorOutline,
                                            contentDescription = null,
                                            tint = PocketColors.Danger,
                                            modifier = Modifier.size(13.dp),
                                        )
                                        Text(
                                            text = "Jump to error ($count)",
                                            style = MaterialTheme.typography.labelSmall,
                                            fontWeight = FontWeight.SemiBold,
                                            color = PocketColors.Danger,
                                        )
                                    }
                                }
                            }
                            uiState.response?.jobs?.forEach { job ->
                                Text(
                                    text = job,
                                    style = MaterialTheme.typography.labelSmall,
                                    fontFamily = FontFamily.Monospace,
                                    color = PocketColors.TextDim,
                                    modifier = Modifier
                                        .background(PocketColors.Elevated, RoundedCornerShape(6.dp))
                                        .padding(horizontal = 7.dp, vertical = 3.dp),
                                )
                            }
                        }

                        OutlinedTextField(
                            value = uiState.searchQuery,
                            onValueChange = { ciLogStore.updateSearchQuery(it) },
                            singleLine = true,
                            placeholder = {
                                Text(
                                    text = "Filter log lines…",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = PocketColors.TextDim,
                                )
                            },
                            leadingIcon = {
                                Icon(
                                    imageVector = Icons.Rounded.Search,
                                    contentDescription = null,
                                    tint = PocketColors.TextDim,
                                    modifier = Modifier.size(18.dp),
                                )
                            },
                            trailingIcon = {
                                if (uiState.searchQuery.isNotEmpty()) {
                                    IconButton(onClick = { ciLogStore.updateSearchQuery("") }) {
                                        Icon(
                                            imageVector = Icons.Rounded.Close,
                                            contentDescription = "Clear filter",
                                            tint = PocketColors.TextDim,
                                            modifier = Modifier.size(18.dp),
                                        )
                                    }
                                }
                            },
                            shape = RoundedCornerShape(12.dp),
                            colors = OutlinedTextFieldDefaults.colors(
                                focusedContainerColor = PocketColors.Elevated,
                                unfocusedContainerColor = PocketColors.Elevated,
                                focusedBorderColor = PocketColors.Accent,
                                unfocusedBorderColor = PocketColors.Border,
                            ),
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 12.dp, vertical = 6.dp)
                                .testTag("ciLog.searchField"),
                        )
                    }
                }
                HorizontalDivider(color = PocketColors.Border)

                copyBanner?.let { banner ->
                    Surface(
                        color = PocketColors.Accent.copy(alpha = 0.12f),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Row(
                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(
                                text = banner,
                                style = MaterialTheme.typography.labelMedium,
                                color = PocketColors.Accent,
                                modifier = Modifier.weight(1f),
                            )
                            IconButton(
                                onClick = { copyBanner = null },
                                modifier = Modifier.size(22.dp),
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.Close,
                                    contentDescription = "Dismiss",
                                    tint = PocketColors.TextDim,
                                    modifier = Modifier.size(14.dp),
                                )
                            }
                        }
                    }
                }

                // Log stream body
                Box(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxWidth()
                        .background(PocketColors.Console),
                ) {
                    val err = uiState.errorMessage
                    when {
                        uiState.isLoading && uiState.lines.isEmpty() -> {
                            CircularProgressIndicator(
                                color = PocketColors.Accent,
                                modifier = Modifier.align(Alignment.Center),
                            )
                        }

                        err != null -> {
                            Column(
                                modifier = Modifier
                                    .align(Alignment.Center)
                                    .padding(24.dp),
                                horizontalAlignment = Alignment.CenterHorizontally,
                                verticalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.WarningAmber,
                                    contentDescription = null,
                                    tint = LogWarnText,
                                    modifier = Modifier.size(28.dp),
                                )
                                Text(
                                    text = err,
                                    style = MaterialTheme.typography.bodyMedium,
                                    color = PocketColors.ConsoleText,
                                    textAlign = TextAlign.Center,
                                )
                                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    if (uiState.requiresWebLogin && onRequestSignIn != null) {
                                        Button(onClick = onRequestSignIn) { Text("Sign In") }
                                    }
                                    OutlinedButton(onClick = {
                                        scope.launch { ciLogStore.load(profile = profile, request = request) }
                                    }) {
                                        Text("Retry", color = PocketColors.ConsoleText)
                                    }
                                }
                            }
                        }

                        displayedLines.isEmpty() -> {
                            Text(
                                text = if (uiState.searchQuery.isNotBlank()) {
                                    "No log lines match \"${uiState.searchQuery.trim()}\"."
                                } else {
                                    "No log output available for this build."
                                },
                                fontFamily = FontFamily.Monospace,
                                fontSize = 13.sp,
                                color = LogDimText,
                                modifier = Modifier.align(Alignment.Center).padding(24.dp),
                            )
                        }

                        else -> {
                            val gutterDigits = remember(uiState.lines.size) {
                                maxOf(3, uiState.lines.size.toString().length)
                            }
                            val gutterWidth = remember(gutterDigits) { (gutterDigits * 9 + 14).dp }
                            val hScroll = rememberScrollState()
                            LazyColumn(
                                state = listState,
                                modifier = Modifier
                                    .fillMaxSize()
                                    .then(if (!wrapLines) Modifier.horizontalScroll(hScroll) else Modifier)
                                    .testTag("ciLog.lines"),
                                contentPadding = PaddingValues(vertical = 8.dp),
                            ) {
                                items(displayedLines, key = { it.lineNumber }) { line ->
                                    val isSelected = selectedLineNumber == line.lineNumber
                                    val rowBg = when {
                                        isSelected -> LogSelectedBg
                                        line.severity == CiLogLineSeverity.ERROR -> LogErrorBg
                                        line.severity == CiLogLineSeverity.WARNING -> LogWarnBg
                                        else -> Color.Transparent
                                    }
                                    val textColor = when (line.severity) {
                                        CiLogLineSeverity.ERROR -> LogErrorText
                                        CiLogLineSeverity.WARNING -> LogWarnText
                                        CiLogLineSeverity.NORMAL -> PocketColors.ConsoleText
                                    }
                                    Row(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .background(rowBg)
                                            .clickable {
                                                selectedLineNumber = if (isSelected) null else line.lineNumber
                                                onHaptic(NativeHapticStyle.SELECTION)
                                            }
                                            .padding(end = 14.dp)
                                            .testTag("ciLog.line.${line.lineNumber}"),
                                        verticalAlignment = Alignment.Top,
                                    ) {
                                        Text(
                                            text = line.lineNumber.toString(),
                                            fontSize = 11.5.sp,
                                            lineHeight = 18.sp,
                                            fontFamily = FontFamily.Monospace,
                                            color = if (isSelected) PocketColors.ConsoleText else LogDimText,
                                            textAlign = TextAlign.End,
                                            modifier = Modifier
                                                .width(gutterWidth)
                                                .background(if (isSelected) LogSelectedBg else LogGutterBg)
                                                .padding(horizontal = 8.dp, vertical = 1.dp),
                                        )
                                        Text(
                                            text = line.text.ifEmpty { " " },
                                            fontSize = 12.sp,
                                            lineHeight = 18.sp,
                                            fontFamily = FontFamily.Monospace,
                                            color = textColor,
                                            softWrap = wrapLines,
                                            maxLines = if (wrapLines) Int.MAX_VALUE else 1,
                                            modifier = Modifier.padding(start = 10.dp, top = 1.dp, bottom = 1.dp),
                                        )
                                    }
                                }
                            }
                        }
                    }
                }

                // Bottom action bar
                HorizontalDivider(color = PocketColors.Border)
                Surface(color = PocketColors.Background, modifier = Modifier.fillMaxWidth()) {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 12.dp, vertical = 10.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        val sendState = uiState.sendState
                        if (sendState is CiLogSendFailureState.Failed) {
                            Text(
                                text = sendState.message,
                                style = MaterialTheme.typography.labelSmall,
                                color = PocketColors.Danger,
                            )
                        }
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            when (sendState) {
                                is CiLogSendFailureState.Sent -> {
                                    Button(
                                        onClick = {
                                            onHaptic(NativeHapticStyle.LIGHT)
                                            cleanupAndDismiss()
                                            onOpenRoute(sendState.targetRoute)
                                        },
                                        shape = RoundedCornerShape(10.dp),
                                        colors = ButtonDefaults.buttonColors(containerColor = PocketColors.Ok),
                                        modifier = Modifier
                                            .weight(1f)
                                            .height(40.dp)
                                            .testTag("ciLog.sentOpenButton"),
                                    ) {
                                        Icon(
                                            imageVector = Icons.Rounded.CheckCircle,
                                            contentDescription = null,
                                            tint = Color.White,
                                            modifier = Modifier.size(16.dp),
                                        )
                                        Spacer(Modifier.width(6.dp))
                                        Text(
                                            text = if (sendState.delivery == "queued") "Queued · Open" else "Sent · Open",
                                            fontWeight = FontWeight.SemiBold,
                                            color = Color.White,
                                        )
                                    }
                                }

                                else -> {
                                    Button(
                                        onClick = {
                                            if (AppLockPolicy.allowsOpsMutation(isLocked = isLocked)) {
                                                onHaptic(NativeHapticStyle.MEDIUM)
                                                scope.launch {
                                                    ciLogStore.sendFailureToAgent(
                                                        profile = profile,
                                                        request = request,
                                                        explicitUserAction = true,
                                                    )
                                                }
                                            }
                                        },
                                        enabled = !isLocked && sendState !is CiLogSendFailureState.Sending,
                                        shape = RoundedCornerShape(10.dp),
                                        colors = ButtonDefaults.buttonColors(containerColor = PocketColors.Accent),
                                        modifier = Modifier
                                            .weight(1f)
                                            .height(40.dp)
                                            .testTag("ciLog.sendFailureButton"),
                                    ) {
                                        if (sendState is CiLogSendFailureState.Sending) {
                                            CircularProgressIndicator(
                                                modifier = Modifier.size(16.dp),
                                                strokeWidth = 2.dp,
                                                color = Color.White,
                                            )
                                            Spacer(Modifier.width(8.dp))
                                            Text("Sending…", color = Color.White, fontWeight = FontWeight.SemiBold)
                                        } else {
                                            Icon(
                                                imageVector = Icons.AutoMirrored.Rounded.Send,
                                                contentDescription = null,
                                                tint = Color.White,
                                                modifier = Modifier.size(15.dp),
                                            )
                                            Spacer(Modifier.width(6.dp))
                                            Text(
                                                text = "Send Failure to Agent",
                                                fontWeight = FontWeight.SemiBold,
                                                color = Color.White,
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis,
                                            )
                                        }
                                    }
                                }
                            }

                            OutlinedButton(
                                onClick = {
                                    onHaptic(NativeHapticStyle.LIGHT)
                                    cleanupAndDismiss()
                                    onOpenRoute(request.chatRoute)
                                },
                                enabled = !isLocked,
                                shape = RoundedCornerShape(10.dp),
                                border = BorderStroke(1.dp, PocketColors.BorderStrong),
                                modifier = Modifier
                                    .height(40.dp)
                                    .testTag("ciLog.openSessionButton"),
                            ) {
                                Icon(
                                    imageVector = Icons.AutoMirrored.Rounded.OpenInNew,
                                    contentDescription = null,
                                    tint = PocketColors.Text,
                                    modifier = Modifier.size(15.dp),
                                )
                                Spacer(Modifier.width(5.dp))
                                Text("Session", color = PocketColors.Text, fontWeight = FontWeight.Medium)
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
internal fun CiStatePill(state: OpsCiBuildState) {
    val color = when (state) {
        OpsCiBuildState.PASSED -> PocketColors.Ok
        OpsCiBuildState.FAILED -> PocketColors.Danger
        OpsCiBuildState.RUNNING, OpsCiBuildState.QUEUED, OpsCiBuildState.WAITING -> PocketColors.Accent
        OpsCiBuildState.CANCELLED -> PocketColors.Warn
        OpsCiBuildState.NO_BUILD, OpsCiBuildState.UNKNOWN -> PocketColors.TextDim
    }
    Text(
        text = state.displayLabel,
        style = MaterialTheme.typography.labelSmall,
        fontWeight = FontWeight.SemiBold,
        color = color,
        modifier = Modifier
            .background(color.copy(alpha = 0.14f), CircleShape)
            .padding(horizontal = 9.dp, vertical = 3.dp),
    )
}
