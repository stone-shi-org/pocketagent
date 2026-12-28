package com.shifamily.pocketagent.palette

import android.Manifest
import android.view.KeyEvent as AndroidKeyEvent
import androidx.activity.compose.BackHandler
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.OpenInNew
import androidx.compose.material.icons.rounded.AddCircleOutline
import androidx.compose.material.icons.rounded.AutoAwesome
import androidx.compose.material.icons.rounded.Bolt
import androidx.compose.material.icons.rounded.Book
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.Computer
import androidx.compose.material.icons.rounded.Description
import androidx.compose.material.icons.rounded.Dns
import androidx.compose.material.icons.rounded.Mic
import androidx.compose.material.icons.rounded.Search
import androidx.compose.material.icons.rounded.Stop
import androidx.compose.material.icons.rounded.Terminal
import androidx.compose.material.icons.rounded.VerifiedUser
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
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
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.shifamily.pocketagent.audio.AudioFocusManager
import com.shifamily.pocketagent.audio.OnDeviceSpeechRecognizer
import com.shifamily.pocketagent.core.AppSearchPaletteMapper
import com.shifamily.pocketagent.core.AppSearchSearchHit
import com.shifamily.pocketagent.core.CommandPaletteBuiltInAction
import com.shifamily.pocketagent.core.CommandPaletteItem
import com.shifamily.pocketagent.core.CommandPaletteItemKind
import com.shifamily.pocketagent.core.ExpectedExternalActivityKind
import com.shifamily.pocketagent.core.ExternalDisplayLayout
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.search.AppSearchIndexManager
import com.shifamily.pocketagent.security.rememberAppLockAwareLauncherForActivityResult
import com.shifamily.pocketagent.ui.theme.PocketColors
import com.shifamily.pocketagent.ui.theme.pocketHoverAndFocusRing

/**
 * Native Compose `Ctrl+K` / `Meta+K` Command Palette & Quick Search overlay (`PA-379` / `PA-376`).
 *
 * Searches strictly in memory across built-in quick actions, saved servers, and
 * web-synced hosts, sessions, notes, and Pocket Agents (titles and opaque `#/...`
 * routes only — zero note bodies, transcripts, or terminal logs), and — when the
 * opt-in **Index Titles for Quick Search** setting is enabled and unlocked — also
 * queries the app-private local-only Android AppSearch (`LocalStorage`) title index
 * via [AppSearchIndexManager.searchTitleHits].
 *
 * Supports hardware keyboard navigation:
 * - `↑` / `↓` to move selection
 * - `Enter` to open in the current window
 * - `Ctrl+Enter` / `Meta+Enter` to launch in an adjacent split-screen window on tablets & foldables
 * - `Esc` or `Ctrl+K` / `Meta+K` to dismiss
 */
@Composable
fun CommandPaletteDialog(
    paletteStore: CommandPaletteStore,
    activeProfile: ServerProfile?,
    allProfiles: List<ServerProfile>,
    isMultiWindowSupported: Boolean,
    hasOfflineNotes: Boolean,
    isLocked: Boolean,
    isDarkSurface: Boolean = false,
    windowWidthDp: Int = 600,
    windowHeightDp: Int = 800,
    audioFocusManager: AudioFocusManager? = null,
    appSearchIndexManager: AppSearchIndexManager? = null,
    onSelectItem: (item: CommandPaletteItem, openInNewWindow: Boolean) -> Unit,
    onHaptic: (NativeHapticStyle) -> Unit = {},
    onDismiss: () -> Unit,
) {
    val context = LocalContext.current
    val speechRecognizer = remember(context, audioFocusManager) {
        audioFocusManager?.let { OnDeviceSpeechRecognizer(context, it) }
    }

    if (isLocked) {
        LaunchedEffect(Unit) {
            speechRecognizer?.handleAppLock()
            onDismiss()
        }
        return
    }

    val storeRevision by paletteStore.revision.collectAsState()
    val appSearchUiState = appSearchIndexManager?.uiState?.collectAsState()
    val appSearchRevision = appSearchIndexManager?.revision?.collectAsState()
    val appSearchEnabled = appSearchUiState?.value?.isEnabled == true
    val appSearchRev = appSearchRevision?.value ?: 0
    var query by remember { mutableStateOf("") }
    var rawIndexedHits by remember { mutableStateOf<List<AppSearchSearchHit>>(emptyList()) }
    var selectedIndex by remember { mutableIntStateOf(0) }
    val listState = rememberLazyListState()
    val focusRequester = remember { FocusRequester() }

    val micPermissionLauncher = rememberAppLockAwareLauncherForActivityResult(
        kind = ExpectedExternalActivityKind.PERMISSION_PROMPT,
        contract = ActivityResultContracts.RequestPermission(),
    ) { granted ->
        val rec = speechRecognizer ?: return@rememberAppLockAwareLauncherForActivityResult
        if (granted && !isLocked) {
            rec.start(isLocked = false, allowCloudFallback = false)
        } else {
            rec.setPermissionDeniedError()
        }
    }

    DisposableEffect(speechRecognizer) {
        speechRecognizer?.onTranscriptChanged = { recognized, _ ->
            if (!isLocked) {
                query = recognized
            }
        }
        onDispose {
            speechRecognizer?.dispose()
        }
    }

    fun dismissPalette() {
        speechRecognizer?.cancel()
        onDismiss()
    }

    LaunchedEffect(
        appSearchIndexManager,
        appSearchEnabled,
        appSearchRev,
        query,
        isLocked,
    ) {
        if (appSearchIndexManager == null || !appSearchEnabled || isLocked) {
            rawIndexedHits = emptyList()
            return@LaunchedEffect
        }
        rawIndexedHits = appSearchIndexManager.searchTitleHits(
            query = query,
            serverId = null,
            isLocked = isLocked,
            limit = 25,
        )
    }

    val liveResults = remember(
        storeRevision,
        query,
        activeProfile?.id,
        allProfiles,
        isMultiWindowSupported,
        hasOfflineNotes,
        isLocked,
    ) {
        paletteStore.search(
            query = query,
            activeProfile = activeProfile,
            allProfiles = allProfiles,
            isMultiWindowSupported = isMultiWindowSupported,
            hasOfflineNotes = hasOfflineNotes,
            isLocked = isLocked,
        )
    }

    val indexedResults = remember(
        rawIndexedHits,
        appSearchEnabled,
        isLocked,
        activeProfile?.id,
        allProfiles,
        liveResults,
    ) {
        AppSearchPaletteMapper.toCommandPaletteItems(
            hits = rawIndexedHits,
            isEnabled = appSearchEnabled,
            isLocked = isLocked,
            activeServerId = activeProfile?.id,
            profiles = allProfiles,
            existingItems = liveResults,
            maxResults = 25,
        )
    }

    val results = remember(liveResults, indexedResults) {
        if (indexedResults.isEmpty()) liveResults else liveResults + indexedResults
    }

    val clampedSelectedIndex = if (results.isEmpty()) 0 else selectedIndex.coerceIn(0, results.lastIndex)
    val selectedItem = results.getOrNull(clampedSelectedIndex)

    fun moveSelection(delta: Int) {
        if (results.isEmpty()) return
        val count = results.size
        selectedIndex = (clampedSelectedIndex + delta + count) % count
        onHaptic(NativeHapticStyle.SELECTION)
    }

    fun activateSelected(openInNewWindow: Boolean) {
        if (isLocked) return
        val item = selectedItem ?: return
        speechRecognizer?.cancel()
        onHaptic(NativeHapticStyle.LIGHT)
        val shouldOpenAdjacent = openInNewWindow && isMultiWindowSupported && item.supportsOpenInNewWindow
        onSelectItem(item, shouldOpenAdjacent)
    }

    BackHandler(onBack = ::dismissPalette)

    LaunchedEffect(Unit) {
        paletteStore.requestResyncIfEmpty(activeProfile, isLocked = isLocked)
        try {
            focusRequester.requestFocus()
        } catch (_: Exception) {
        }
    }

    LaunchedEffect(query) {
        selectedIndex = 0
    }

    LaunchedEffect(clampedSelectedIndex, results.size, liveResults.size, indexedResults.size) {
        if (results.isNotEmpty() && clampedSelectedIndex in results.indices) {
            val lazyTargetIndex = if (indexedResults.isNotEmpty() && clampedSelectedIndex >= liveResults.size) {
                clampedSelectedIndex + 1 // Account for the "Indexed Titles (Local)" section header
            } else {
                clampedSelectedIndex
            }
            try {
                listState.animateScrollToItem(lazyTargetIndex)
            } catch (_: Exception) {
            }
        }
    }

    val paletteMetrics = remember(windowWidthDp, windowHeightDp, isMultiWindowSupported) {
        ExternalDisplayLayout.commandPaletteMetrics(
            windowWidthDp = windowWidthDp,
            windowHeightDp = windowHeightDp,
            isCompactWidth = !isMultiWindowSupported && windowWidthDp < ExternalDisplayLayout.COMPACT_WIDTH_DP,
        )
    }

    val cardBg = if (isDarkSurface) Color(0xF5151921) else PocketColors.Background
    val cardBorder = if (isDarkSurface) Color.White.copy(alpha = 0.14f) else PocketColors.BorderStrong
    val primaryFg = if (isDarkSurface) Color.White else PocketColors.Text
    val secondaryFg = if (isDarkSurface) Color.White.copy(alpha = 0.68f) else PocketColors.TextDim
    val elevatedBg = if (isDarkSurface) Color.White.copy(alpha = 0.08f) else PocketColors.Elevated
    val dividerColor = if (isDarkSurface) Color.White.copy(alpha = 0.12f) else PocketColors.Border

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(Color.Black.copy(alpha = if (isDarkSurface) 0.52f else 0.30f))
            .pointerInput(Unit) {
                detectTapGestures { dismissPalette() }
            }
            .statusBarsPadding()
            .navigationBarsPadding()
            .imePadding()
            .padding(
                horizontal = paletteMetrics.horizontalPaddingDp.dp,
                vertical = paletteMetrics.topPaddingDp.dp,
            )
            .onPreviewKeyEvent { keyEvent ->
                val native = keyEvent.nativeKeyEvent
                if (native.action != AndroidKeyEvent.ACTION_DOWN) return@onPreviewKeyEvent false
                when (native.keyCode) {
                    AndroidKeyEvent.KEYCODE_DPAD_UP -> {
                        moveSelection(-1)
                        true
                    }

                    AndroidKeyEvent.KEYCODE_DPAD_DOWN -> {
                        moveSelection(+1)
                        true
                    }

                    AndroidKeyEvent.KEYCODE_ESCAPE -> {
                        dismissPalette()
                        true
                    }

                    AndroidKeyEvent.KEYCODE_K -> {
                        if (native.isCtrlPressed || native.isMetaPressed) {
                            dismissPalette()
                            true
                        } else {
                            false
                        }
                    }

                    AndroidKeyEvent.KEYCODE_ENTER,
                    AndroidKeyEvent.KEYCODE_NUMPAD_ENTER,
                    -> {
                        val openAdjacent = native.isCtrlPressed || native.isMetaPressed
                        activateSelected(openInNewWindow = openAdjacent)
                        true
                    }

                    else -> false
                }
            }
            .testTag("commandPalette.container"),
        contentAlignment = Alignment.TopCenter,
    ) {
        Surface(
            modifier = Modifier
                .fillMaxWidth()
                .widthIn(max = paletteMetrics.maxWidthDp.dp)
                .pointerInput(Unit) {
                    detectTapGestures {}
                },
            shape = RoundedCornerShape(20.dp),
            color = cardBg,
            border = BorderStroke(1.dp, cardBorder),
            tonalElevation = 8.dp,
            shadowElevation = 18.dp,
        ) {
            Column(modifier = Modifier.fillMaxWidth()) {
                // Search header
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 14.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Search,
                        contentDescription = null,
                        tint = PocketColors.Accent,
                        modifier = Modifier.size(20.dp),
                    )
                    Box(
                        modifier = Modifier.weight(1f),
                        contentAlignment = Alignment.CenterStart,
                    ) {
                        if (query.isEmpty()) {
                            Text(
                                text = "Jump to host, session, note, agent, or action…",
                                style = MaterialTheme.typography.bodyLarge,
                                color = secondaryFg,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                        BasicTextField(
                            value = query,
                            onValueChange = { query = it },
                            singleLine = true,
                            textStyle = TextStyle(
                                color = primaryFg,
                                fontSize = 16.sp,
                                fontWeight = FontWeight.Normal,
                            ),
                            cursorBrush = SolidColor(PocketColors.Accent),
                            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Go),
                            keyboardActions = KeyboardActions(
                                onGo = { activateSelected(openInNewWindow = false) },
                            ),
                            modifier = Modifier
                                .fillMaxWidth()
                                .focusRequester(focusRequester)
                                .testTag("commandPalette.searchField"),
                        )
                    }

                    if (query.isNotEmpty()) {
                        IconButton(
                            onClick = { query = "" },
                            modifier = Modifier
                                .size(28.dp)
                                .testTag("commandPalette.clearButton"),
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.Close,
                                contentDescription = "Clear search",
                                tint = secondaryFg,
                                modifier = Modifier.size(16.dp),
                            )
                        }
                    }

                    if (speechRecognizer != null) {
                        IconButton(
                            onClick = {
                                if (!isLocked) {
                                    onHaptic(NativeHapticStyle.LIGHT)
                                    if (speechRecognizer.isListening) {
                                        speechRecognizer.stop()
                                    } else if (speechRecognizer.hasRecordAudioPermission()) {
                                        speechRecognizer.start(isLocked = false, allowCloudFallback = false)
                                    } else {
                                        micPermissionLauncher.launch(Manifest.permission.RECORD_AUDIO)
                                    }
                                }
                            },
                            enabled = !isLocked,
                            modifier = Modifier
                                .size(30.dp)
                                .testTag("commandPalette.voiceSearchButton")
                                .semantics {
                                    contentDescription = if (speechRecognizer.isListening) {
                                        "Stop voice search"
                                    } else {
                                        "On-device voice search"
                                    }
                                },
                        ) {
                            Icon(
                                imageVector = if (speechRecognizer.isListening) Icons.Rounded.Stop else Icons.Rounded.Mic,
                                contentDescription = null,
                                tint = if (speechRecognizer.isListening) PocketColors.Danger else PocketColors.Accent,
                                modifier = Modifier.size(18.dp),
                            )
                        }
                    }

                    Surface(
                        shape = RoundedCornerShape(6.dp),
                        color = elevatedBg,
                        modifier = Modifier
                            .clip(RoundedCornerShape(6.dp))
                            .pocketHoverAndFocusRing(
                                shape = RoundedCornerShape(6.dp),
                                isDarkSurface = isDarkSurface,
                            )
                            .clickable(role = Role.Button, onClick = ::dismissPalette)
                            .testTag("commandPalette.closeButton")
                            .semantics { contentDescription = "Close command palette" },
                    ) {
                        Text(
                            text = "Esc",
                            style = MaterialTheme.typography.labelSmall,
                            fontFamily = FontFamily.Monospace,
                            fontWeight = FontWeight.SemiBold,
                            color = secondaryFg,
                            modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
                        )
                    }
                }

                // Voice search active status / explicit cloud fallback disclosure / error
                if (speechRecognizer != null) {
                    if (speechRecognizer.isListening) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .background(PocketColors.Accent.copy(alpha = if (isDarkSurface) 0.16f else 0.08f))
                                .padding(horizontal = 16.dp, vertical = 8.dp)
                                .testTag("commandPalette.voiceSearchBanner"),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Box(
                                modifier = Modifier
                                    .size(8.dp)
                                    .background(PocketColors.Danger, CircleShape),
                            )
                            Text(
                                text = speechRecognizer.activeDisclosureBanner
                                    ?: "Listening on device…",
                                style = MaterialTheme.typography.labelMedium,
                                color = primaryFg,
                                modifier = Modifier.weight(1f),
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis,
                            )
                            Text(
                                text = "Stop",
                                style = MaterialTheme.typography.labelMedium,
                                fontWeight = FontWeight.SemiBold,
                                color = PocketColors.Danger,
                                modifier = Modifier
                                    .clip(RoundedCornerShape(6.dp))
                                    .clickable { speechRecognizer.stop() }
                                    .padding(horizontal = 6.dp, vertical = 2.dp)
                                    .testTag("commandPalette.voiceSearchStopButton"),
                            )
                        }
                    } else if (speechRecognizer.cloudDisclosureMessage != null) {
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .background(PocketColors.Warn.copy(alpha = if (isDarkSurface) 0.18f else 0.10f))
                                .padding(horizontal = 16.dp, vertical = 10.dp)
                                .testTag("commandPalette.cloudDisclosureBanner"),
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Text(
                                text = speechRecognizer.cloudDisclosureMessage.orEmpty(),
                                style = MaterialTheme.typography.bodySmall,
                                color = primaryFg,
                            )
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                OutlinedButton(
                                    onClick = { speechRecognizer.dismissCloudDisclosure() },
                                    shape = RoundedCornerShape(8.dp),
                                    contentPadding = PaddingValues(horizontal = 10.dp, vertical = 2.dp),
                                    modifier = Modifier.testTag("commandPalette.cloudCancelButton"),
                                ) {
                                    Text("Cancel", style = MaterialTheme.typography.labelSmall, color = primaryFg)
                                }
                                Button(
                                    onClick = {
                                        speechRecognizer.start(isLocked = false, allowCloudFallback = true)
                                    },
                                    shape = RoundedCornerShape(8.dp),
                                    colors = ButtonDefaults.buttonColors(
                                        containerColor = PocketColors.Accent,
                                        contentColor = PocketColors.OnAccent,
                                    ),
                                    contentPadding = PaddingValues(horizontal = 10.dp, vertical = 2.dp),
                                    modifier = Modifier.testTag("commandPalette.cloudConfirmButton"),
                                ) {
                                    Text("Use Cloud Speech", style = MaterialTheme.typography.labelSmall)
                                }
                            }
                        }
                    } else if (speechRecognizer.errorMessage != null) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .background(PocketColors.Danger.copy(alpha = 0.08f))
                                .padding(horizontal = 16.dp, vertical = 8.dp)
                                .testTag("commandPalette.voiceSearchError"),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(
                                text = speechRecognizer.errorMessage.orEmpty(),
                                style = MaterialTheme.typography.bodySmall,
                                color = PocketColors.Danger,
                            )
                        }
                    }
                }

                HorizontalDivider(color = dividerColor)

                // Results list
                if (results.isEmpty()) {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(vertical = 36.dp, horizontal = 20.dp)
                            .testTag("commandPalette.emptyState"),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Search,
                            contentDescription = null,
                            tint = secondaryFg,
                            modifier = Modifier.size(26.dp),
                        )
                        Text(
                            text = if (query.isBlank()) {
                                "No commands available yet."
                            } else {
                                "No matches for \"$query\""
                            },
                            style = MaterialTheme.typography.bodyMedium,
                            color = secondaryFg,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                } else {
                    LazyColumn(
                        state = listState,
                        contentPadding = PaddingValues(horizontal = 10.dp, vertical = 8.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                        modifier = Modifier
                            .fillMaxWidth()
                            .weight(1f, fill = false)
                            .heightIn(max = paletteMetrics.maxListHeightDp.dp),
                    ) {
                        itemsIndexed(liveResults, key = { _, item -> item.id }) { index, item ->
                            val isSelected = index == clampedSelectedIndex
                            CommandPaletteResultRow(
                                item = item,
                                index = index,
                                isSelected = isSelected,
                                isMultiWindowSupported = isMultiWindowSupported,
                                isDarkSurface = isDarkSurface,
                                primaryFg = primaryFg,
                                secondaryFg = secondaryFg,
                                elevatedBg = elevatedBg,
                                onSelect = {
                                    selectedIndex = index
                                    activateSelected(openInNewWindow = false)
                                },
                                onOpenInAdjacentWindow = {
                                    selectedIndex = index
                                    activateSelected(openInNewWindow = true)
                                },
                            )
                        }

                        if (indexedResults.isNotEmpty()) {
                            item(key = "appsearch_indexed_titles_header") {
                                Text(
                                    text = "INDEXED TITLES (LOCAL)",
                                    style = MaterialTheme.typography.labelSmall,
                                    fontWeight = FontWeight.SemiBold,
                                    color = secondaryFg,
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(
                                            start = 10.dp,
                                            end = 10.dp,
                                            top = if (liveResults.isNotEmpty()) 8.dp else 2.dp,
                                            bottom = 2.dp,
                                        )
                                        .testTag("commandPalette.indexedTitlesHeader"),
                                )
                            }

                            itemsIndexed(indexedResults, key = { _, item -> item.id }) { offset, item ->
                                val index = liveResults.size + offset
                                val isSelected = index == clampedSelectedIndex
                                CommandPaletteResultRow(
                                    item = item,
                                    index = index,
                                    isSelected = isSelected,
                                    isMultiWindowSupported = isMultiWindowSupported,
                                    isDarkSurface = isDarkSurface,
                                    primaryFg = primaryFg,
                                    secondaryFg = secondaryFg,
                                    elevatedBg = elevatedBg,
                                    onSelect = {
                                        selectedIndex = index
                                        activateSelected(openInNewWindow = false)
                                    },
                                    onOpenInAdjacentWindow = {
                                        selectedIndex = index
                                        activateSelected(openInNewWindow = true)
                                    },
                                )
                            }
                        }
                    }
                }

                HorizontalDivider(color = dividerColor)

                // Footer keycap hints
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    KeyHintChip("↑↓", "Navigate", secondaryFg, elevatedBg)
                    KeyHintChip("↵", "Open", secondaryFg, elevatedBg)
                    if (isMultiWindowSupported) {
                        val canOpenAdjacent = selectedItem?.supportsOpenInNewWindow == true
                        Row(
                            modifier = Modifier
                                .clip(RoundedCornerShape(8.dp))
                                .clickable(enabled = canOpenAdjacent) {
                                    activateSelected(openInNewWindow = true)
                                }
                                .padding(horizontal = 4.dp, vertical = 2.dp)
                                .testTag("commandPalette.openInNewWindowButton"),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            Text(
                                text = "Ctrl+↵",
                                style = MaterialTheme.typography.labelSmall,
                                fontFamily = FontFamily.Monospace,
                                fontWeight = FontWeight.SemiBold,
                                color = if (canOpenAdjacent) PocketColors.Accent else secondaryFg,
                            )
                            Text(
                                text = "New Window",
                                style = MaterialTheme.typography.labelSmall,
                                color = if (canOpenAdjacent) PocketColors.Accent else secondaryFg,
                            )
                        }
                    }
                    Spacer(modifier = Modifier.weight(1f))
                    Text(
                        text = "${results.size} ${if (results.size == 1) "item" else "items"}",
                        style = MaterialTheme.typography.labelSmall,
                        fontFamily = FontFamily.Monospace,
                        color = secondaryFg,
                    )
                }
            }
        }
    }
}

@Composable
private fun CommandPaletteResultRow(
    item: CommandPaletteItem,
    index: Int,
    isSelected: Boolean,
    isMultiWindowSupported: Boolean,
    isDarkSurface: Boolean,
    primaryFg: Color,
    secondaryFg: Color,
    elevatedBg: Color,
    onSelect: () -> Unit,
    onOpenInAdjacentWindow: () -> Unit,
) {
    val rowBg = if (isSelected) {
        PocketColors.Accent.copy(alpha = if (isDarkSurface) 0.26f else 0.12f)
    } else {
        Color.Transparent
    }

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .background(rowBg)
            .pocketHoverAndFocusRing(
                shape = RoundedCornerShape(12.dp),
                isDarkSurface = isDarkSurface,
            )
            .clickable(role = Role.Button, onClick = onSelect)
            .padding(horizontal = 10.dp, vertical = 8.dp)
            .testTag("commandPalette.row.$index")
            .semantics {
                selected = isSelected
            },
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Box(
            modifier = Modifier
                .size(32.dp)
                .clip(RoundedCornerShape(8.dp))
                .background(if (isSelected) PocketColors.Accent else elevatedBg),
            contentAlignment = Alignment.Center,
        ) {
            Icon(
                imageVector = paletteItemIcon(item),
                contentDescription = null,
                tint = if (isSelected) PocketColors.OnAccent else PocketColors.Accent,
                modifier = Modifier.size(16.dp),
            )
        }

        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(1.dp),
        ) {
            Text(
                text = item.title,
                style = MaterialTheme.typography.bodyMedium,
                fontWeight = if (isSelected) FontWeight.SemiBold else FontWeight.Medium,
                color = primaryFg,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            val subtitle = item.subtitle
            if (!subtitle.isNullOrBlank()) {
                Text(
                    text = subtitle,
                    style = MaterialTheme.typography.labelSmall,
                    color = secondaryFg,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }

        Surface(
            shape = CircleShape,
            color = if (isSelected) PocketColors.Accent.copy(alpha = 0.14f) else elevatedBg,
        ) {
            Text(
                text = item.kind.displayLabel,
                style = MaterialTheme.typography.labelSmall,
                fontWeight = FontWeight.SemiBold,
                color = if (isSelected) PocketColors.Accent else secondaryFg,
                modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp),
            )
        }

        if (isMultiWindowSupported && item.supportsOpenInNewWindow && isSelected) {
            IconButton(
                onClick = onOpenInAdjacentWindow,
                modifier = Modifier
                    .size(30.dp)
                    .background(PocketColors.Accent.copy(alpha = 0.12f), CircleShape)
                    .testTag("commandPalette.newWindowRowButton.$index")
                    .semantics { contentDescription = "Open ${item.title} in adjacent window" },
            ) {
                Icon(
                    imageVector = Icons.AutoMirrored.Rounded.OpenInNew,
                    contentDescription = null,
                    tint = PocketColors.Accent,
                    modifier = Modifier.size(15.dp),
                )
            }
        }
    }
}

@Composable
private fun KeyHintChip(
    keys: String,
    label: String,
    fg: Color,
    chipBg: Color,
) {
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Surface(shape = RoundedCornerShape(5.dp), color = chipBg) {
            Text(
                text = keys,
                style = MaterialTheme.typography.labelSmall,
                fontFamily = FontFamily.Monospace,
                fontWeight = FontWeight.SemiBold,
                color = fg,
                modifier = Modifier.padding(horizontal = 5.dp, vertical = 2.dp),
            )
        }
        Text(
            text = label,
            style = MaterialTheme.typography.labelSmall,
            color = fg,
        )
    }
}

private fun paletteItemIcon(item: CommandPaletteItem): ImageVector {
    when (item.builtInAction) {
        CommandPaletteBuiltInAction.GLOBAL_SEARCH -> return Icons.Rounded.Search
        CommandPaletteBuiltInAction.QUICK_CAPTURE -> return Icons.Rounded.AddCircleOutline
        CommandPaletteBuiltInAction.SWITCH_SERVER -> return Icons.Rounded.Dns
        CommandPaletteBuiltInAction.NEW_WINDOW -> return Icons.AutoMirrored.Rounded.OpenInNew
        CommandPaletteBuiltInAction.OPEN_APPROVALS -> return Icons.Rounded.VerifiedUser
        CommandPaletteBuiltInAction.OPEN_OFFLINE_READER -> return Icons.Rounded.Book
        null -> Unit
    }
    return when (item.kind) {
        CommandPaletteItemKind.SERVER -> Icons.Rounded.Dns
        CommandPaletteItemKind.HOST -> Icons.Rounded.Computer
        CommandPaletteItemKind.SESSION -> Icons.Rounded.Terminal
        CommandPaletteItemKind.NOTE -> Icons.Rounded.Description
        CommandPaletteItemKind.AGENT -> Icons.Rounded.AutoAwesome
        CommandPaletteItemKind.ACTION -> Icons.Rounded.Bolt
    }
}
