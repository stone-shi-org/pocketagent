package com.shifamily.pocketagent.ui.search

import android.text.format.DateUtils
import android.view.KeyEvent as AndroidKeyEvent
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
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.OpenInNew
import androidx.compose.material.icons.rounded.AutoAwesome
import androidx.compose.material.icons.rounded.Book
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.Code
import androidx.compose.material.icons.rounded.Description
import androidx.compose.material.icons.rounded.Draw
import androidx.compose.material.icons.rounded.FindInPage
import androidx.compose.material.icons.rounded.Folder
import androidx.compose.material.icons.rounded.Forum
import androidx.compose.material.icons.rounded.Info
import androidx.compose.material.icons.rounded.PictureAsPdf
import androidx.compose.material.icons.rounded.Search
import androidx.compose.material.icons.rounded.SwapVert
import androidx.compose.material.icons.rounded.Terminal
import androidx.compose.material.icons.rounded.WarningAmber
import androidx.compose.material.icons.rounded.WifiOff
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.VerticalDivider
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
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.shifamily.pocketagent.core.AppLockPolicy
import com.shifamily.pocketagent.core.FleetHostItem
import com.shifamily.pocketagent.core.GlobalSearchSnippetSegment
import com.shifamily.pocketagent.core.HostColorTagResolver
import com.shifamily.pocketagent.core.NativeGlobalSearchAgentFilter
import com.shifamily.pocketagent.core.NativeGlobalSearchDateWindow
import com.shifamily.pocketagent.core.NativeGlobalSearchHostIssue
import com.shifamily.pocketagent.core.NativeGlobalSearchNoteHit
import com.shifamily.pocketagent.core.NativeGlobalSearchScope
import com.shifamily.pocketagent.core.NativeGlobalSearchSort
import com.shifamily.pocketagent.core.NativeGlobalSearchStore
import com.shifamily.pocketagent.core.NativeGlobalSearchTranscriptHit
import com.shifamily.pocketagent.core.NativeGlobalSearchUiState
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.NativeTranscriptSearchState
import com.shifamily.pocketagent.core.ServerKind
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.core.WebViewHandoffReason
import com.shifamily.pocketagent.ui.chrome.HostColorBadgePill
import com.shifamily.pocketagent.ui.chrome.composeColor
import com.shifamily.pocketagent.ui.theme.LocalPocketColors
import com.shifamily.pocketagent.ui.theme.PocketColorPalette
import kotlinx.coroutines.launch

private data class HostFilterOption(
    val id: String,
    val label: String,
    val online: Boolean,
)

/**
 * Unified 120 Hz Native Global Search overlay across Fleet chat transcripts and
 * Notes vaults (`PA-411`, mirroring iOS `PA-399`).
 *
 * Privacy & resilience invariants:
 * - Queries and result snippets stay strictly in memory inside [NativeGlobalSearchStore]
 *   and are wiped immediately on dismiss, App Lock, logout, server switch, or deletion.
 * - Renders `<mark>…</mark>` match snippets strictly as plain Compose [AnnotatedString]
 *   runs (never raw HTML).
 * - Displays partial-host offline/unsupported Hub notices calmly without discarding
 *   healthy hosts' results.
 */
@Composable
fun NativeGlobalSearchScreen(
    searchStore: NativeGlobalSearchStore,
    profile: ServerProfile,
    isLocked: Boolean,
    knownHosts: List<FleetHostItem> = emptyList(),
    knownVaultNames: List<String> = emptyList(),
    onSelectTranscriptHit: (NativeGlobalSearchTranscriptHit) -> Unit,
    onSelectNoteHit: (NativeGlobalSearchNoteHit) -> Unit,
    onOpenFullWebView: (hashRoute: String, reason: WebViewHandoffReason) -> Unit,
    onDismiss: () -> Unit,
    onHaptic: (NativeHapticStyle) -> Unit = {},
    modifier: Modifier = Modifier,
) {
    val uiState by searchStore.state.collectAsState()
    val coroutineScope = rememberCoroutineScope()
    val focusRequester = remember { FocusRequester() }
    val effectiveLocked = isLocked ||
        uiState.isLocked ||
        !AppLockPolicy.allowsGlobalSearchPresentation(isLocked = isLocked)

    fun closeAndWipe() {
        searchStore.clearAll()
        onDismiss()
    }

    LaunchedEffect(effectiveLocked) {
        if (effectiveLocked) {
            closeAndWipe()
        }
    }

    DisposableEffect(Unit) {
        onDispose {
            searchStore.clearAll()
        }
    }

    if (effectiveLocked) return

    LaunchedEffect(profile.id) {
        searchStore.seedKnownVaultNames(knownVaultNames)
        runCatching { focusRequester.requestFocus() }
        if (searchStore.currentState.trimmedQuery.isNotEmpty()) {
            searchStore.searchImmediately(profile = profile)
        }
    }

    LaunchedEffect(profile.id, knownVaultNames) {
        if (knownVaultNames.isNotEmpty()) {
            searchStore.seedKnownVaultNames(knownVaultNames)
        }
    }

    LaunchedEffect(profile.id, uiState.selectedHostId) {
        searchStore.refreshTranscriptStatus(
            profile = profile,
            hostId = uiState.selectedHostId,
        )
    }

    BackHandler(enabled = true) {
        onHaptic(NativeHapticStyle.LIGHT)
        closeAndWipe()
    }

    val availableVaultNames = remember(knownVaultNames, uiState.discoveredVaultNames) {
        val seen = HashSet<String>()
        val combined = ArrayList<String>()
        for (raw in knownVaultNames + uiState.discoveredVaultNames) {
            val trimmed = raw.trim()
            if (trimmed.isNotEmpty() && seen.add(trimmed.lowercase())) {
                combined.add(trimmed)
            }
        }
        combined.sortedWith(String.CASE_INSENSITIVE_ORDER)
    }

    val hostFilterOptions = remember(knownHosts, uiState.transcriptHits, uiState.noteHits) {
        val byId = LinkedHashMap<String, HostFilterOption>()
        for (host in knownHosts) {
            byId[host.id] = HostFilterOption(id = host.id, label = host.label, online = host.online)
        }
        for (hit in uiState.transcriptHits) {
            val hid = hit.hostId?.takeIf { it.isNotBlank() } ?: continue
            if (hid !in byId) {
                byId[hid] = HostFilterOption(id = hid, label = hit.hostLabel ?: hid, online = true)
            }
        }
        for (hit in uiState.noteHits) {
            val hid = hit.hostId?.takeIf { it.isNotBlank() } ?: continue
            if (hid !in byId) {
                byId[hid] = HostFilterOption(id = hid, label = hit.hostLabel ?: hid, online = true)
            }
        }
        byId.values.sortedWith(compareBy(String.CASE_INSENSITIVE_ORDER) { it.label })
    }

    Surface(
        color = LocalPocketColors.current.Elevated,
        tonalElevation = 0.dp,
        modifier = modifier
            .fillMaxSize()
            .onPreviewKeyEvent { keyEvent ->
                val native = keyEvent.nativeKeyEvent
                if (native.action == AndroidKeyEvent.ACTION_DOWN &&
                    native.keyCode == AndroidKeyEvent.KEYCODE_ESCAPE
                ) {
                    closeAndWipe()
                    true
                } else {
                    false
                }
            }
            .testTag("globalSearch.sheet"),
    ) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .statusBarsPadding()
                .navigationBarsPadding()
                .imePadding(),
        ) {
            // ---- Top Bar ----
            Surface(color = LocalPocketColors.current.Background, tonalElevation = 0.dp) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 8.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    TextButton(
                        onClick = {
                            onHaptic(NativeHapticStyle.LIGHT)
                            closeAndWipe()
                        },
                        modifier = Modifier.testTag("globalSearch.closeButton"),
                    ) {
                        Text(
                            text = "Done",
                            color = LocalPocketColors.current.Accent,
                            fontWeight = FontWeight.SemiBold,
                        )
                    }

                    Text(
                        text = "Global Search",
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.SemiBold,
                        color = LocalPocketColors.current.Text,
                        textAlign = TextAlign.Center,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f),
                    )

                    if (uiState.currentOptions.hasActiveFilters) {
                        TextButton(
                            onClick = {
                                onHaptic(NativeHapticStyle.SELECTION)
                                searchStore.resetFilters(profile = profile)
                            },
                            modifier = Modifier.testTag("globalSearch.resetFiltersButton"),
                        ) {
                            Text(
                                text = "Reset",
                                color = LocalPocketColors.current.Accent,
                                style = MaterialTheme.typography.labelLarge,
                            )
                        }
                    } else {
                        Spacer(modifier = Modifier.width(64.dp))
                    }
                }
            }

            // ---- Search Input Bar ----
            GlobalSearchInputBar(
                query = uiState.query,
                isHub = profile.kind == ServerKind.HUB,
                isSearching = uiState.isSearching,
                focusRequester = focusRequester,
                onQueryChange = { next ->
                    searchStore.updateQuery(next, profile = profile)
                },
                onSubmit = {
                    coroutineScope.launch {
                        searchStore.searchImmediately(profile = profile)
                    }
                },
                onClear = {
                    searchStore.updateQuery("", profile = profile)
                },
            )

            HorizontalDivider(color = LocalPocketColors.current.Border)

            // ---- Structured Filter Chip Rows ----
            GlobalSearchFilterChipRows(
                profile = profile,
                uiState = uiState,
                hostOptions = hostFilterOptions,
                vaultNames = availableVaultNames,
                onSelectScope = { scope ->
                    onHaptic(NativeHapticStyle.SELECTION)
                    searchStore.setScope(scope, profile = profile)
                },
                onSelectDateWindow = { window ->
                    onHaptic(NativeHapticStyle.SELECTION)
                    searchStore.setDateWindow(window, profile = profile)
                },
                onSelectSort = { sort ->
                    onHaptic(NativeHapticStyle.SELECTION)
                    searchStore.setSort(sort, profile = profile)
                },
                onSelectHost = { hostId ->
                    onHaptic(NativeHapticStyle.SELECTION)
                    searchStore.setSelectedHostId(hostId, profile = profile)
                },
                onSelectAgent = { agent ->
                    onHaptic(NativeHapticStyle.SELECTION)
                    searchStore.setAgentFilter(agent, profile = profile)
                },
                onSelectVault = { vault ->
                    onHaptic(NativeHapticStyle.SELECTION)
                    searchStore.setVaultFilter(vault, profile = profile)
                },
            )

            HorizontalDivider(color = LocalPocketColors.current.Border)

            // ---- Grouped Results Scroll Area ----
            GlobalSearchResultsList(
                profile = profile,
                uiState = uiState,
                onRetry = {
                    coroutineScope.launch {
                        searchStore.searchImmediately(profile = profile)
                    }
                },
                onResetFilters = {
                    onHaptic(NativeHapticStyle.SELECTION)
                    searchStore.resetFilters(profile = profile)
                },
                onSelectTranscriptHit = { hit ->
                    onHaptic(NativeHapticStyle.LIGHT)
                    onSelectTranscriptHit(hit)
                },
                onSelectNoteHit = { hit ->
                    onHaptic(NativeHapticStyle.LIGHT)
                    onSelectNoteHit(hit)
                },
                onOpenFullWebView = { route, reason ->
                    onHaptic(NativeHapticStyle.LIGHT)
                    onOpenFullWebView(route, reason)
                },
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth(),
            )
        }
    }
}

@Composable
private fun GlobalSearchInputBar(
    query: String,
    isHub: Boolean,
    isSearching: Boolean,
    focusRequester: FocusRequester,
    onQueryChange: (String) -> Unit,
    onSubmit: () -> Unit,
    onClear: () -> Unit,
) {
    Surface(color = LocalPocketColors.current.Background, tonalElevation = 0.dp) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 14.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Icon(
                imageVector = Icons.Rounded.Search,
                contentDescription = null,
                tint = LocalPocketColors.current.Accent,
                modifier = Modifier.size(18.dp),
            )

            Box(
                modifier = Modifier.weight(1f),
                contentAlignment = Alignment.CenterStart,
            ) {
                if (query.isEmpty()) {
                    Text(
                        text = if (isHub) {
                            "Search Fleet transcripts & Notes vaults…"
                        } else {
                            "Search chat transcripts & Notes vaults…"
                        },
                        style = MaterialTheme.typography.bodyLarge,
                        color = LocalPocketColors.current.TextDim,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                BasicTextField(
                    value = query,
                    onValueChange = onQueryChange,
                    singleLine = true,
                    textStyle = TextStyle(
                        color = LocalPocketColors.current.Text,
                        fontSize = 16.sp,
                        fontWeight = FontWeight.Normal,
                    ),
                    cursorBrush = SolidColor(LocalPocketColors.current.Accent),
                    keyboardOptions = KeyboardOptions(
                        capitalization = KeyboardCapitalization.None,
                        autoCorrectEnabled = false,
                        imeAction = ImeAction.Search,
                    ),
                    keyboardActions = KeyboardActions(onSearch = { onSubmit() }),
                    modifier = Modifier
                        .fillMaxWidth()
                        .focusRequester(focusRequester)
                        .testTag("globalSearch.searchField"),
                )
            }

            if (isSearching) {
                CircularProgressIndicator(
                    strokeWidth = 2.dp,
                    color = LocalPocketColors.current.Accent,
                    modifier = Modifier
                        .size(16.dp)
                        .testTag("globalSearch.loadingSpinner"),
                )
            }

            if (query.isNotEmpty()) {
                IconButton(
                    onClick = onClear,
                    modifier = Modifier
                        .size(28.dp)
                        .testTag("globalSearch.clearButton"),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Close,
                        contentDescription = "Clear search",
                        tint = LocalPocketColors.current.TextDim,
                        modifier = Modifier.size(17.dp),
                    )
                }
            }
        }
    }
}

@Composable
private fun GlobalSearchFilterChipRows(
    profile: ServerProfile,
    uiState: NativeGlobalSearchUiState,
    hostOptions: List<HostFilterOption>,
    vaultNames: List<String>,
    onSelectScope: (NativeGlobalSearchScope) -> Unit,
    onSelectDateWindow: (NativeGlobalSearchDateWindow) -> Unit,
    onSelectSort: (NativeGlobalSearchSort) -> Unit,
    onSelectHost: (String?) -> Unit,
    onSelectAgent: (NativeGlobalSearchAgentFilter) -> Unit,
    onSelectVault: (String?) -> Unit,
) {
    var sortMenuExpanded by remember { mutableStateOf(false) }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(LocalPocketColors.current.Elevated)
            .padding(vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(7.dp),
    ) {
        // Row 1: Scope (All | Chats | Notes) + Date window + Sort
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState())
                .padding(horizontal = 14.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(7.dp),
        ) {
            for (scope in NativeGlobalSearchScope.entries) {
                SearchFilterChip(
                    title = scope.title,
                    isSelected = uiState.scope == scope,
                    tag = "globalSearch.scope.${scope.wireValue}",
                    onClick = { onSelectScope(scope) },
                )
            }

            if (uiState.scope.includesTranscripts) {
                VerticalDivider(
                    modifier = Modifier.height(18.dp),
                    color = LocalPocketColors.current.BorderStrong,
                )

                for (window in NativeGlobalSearchDateWindow.entries) {
                    SearchFilterChip(
                        title = window.title,
                        isSelected = uiState.dateWindow == window,
                        tint = LocalPocketColors.current.Text,
                        tag = "globalSearch.date.${window.wireValue}",
                        onClick = { onSelectDateWindow(window) },
                    )
                }

                VerticalDivider(
                    modifier = Modifier.height(18.dp),
                    color = LocalPocketColors.current.BorderStrong,
                )

                Box {
                    Surface(
                        shape = CircleShape,
                        color = LocalPocketColors.current.Background,
                        border = BorderStroke(0.75.dp, LocalPocketColors.current.BorderStrong),
                        modifier = Modifier
                            .clip(CircleShape)
                            .clickable(role = Role.DropdownList) { sortMenuExpanded = true }
                            .testTag("globalSearch.sortMenu"),
                    ) {
                        Row(
                            modifier = Modifier.padding(horizontal = 10.dp, vertical = 5.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.SwapVert,
                                contentDescription = null,
                                tint = LocalPocketColors.current.Text,
                                modifier = Modifier.size(13.dp),
                            )
                            Text(
                                text = uiState.sort.title,
                                fontSize = 12.sp,
                                fontWeight = FontWeight.Medium,
                                color = LocalPocketColors.current.Text,
                                maxLines = 1,
                            )
                        }
                    }

                    DropdownMenu(
                        expanded = sortMenuExpanded,
                        onDismissRequest = { sortMenuExpanded = false },
                    ) {
                        for (option in NativeGlobalSearchSort.entries) {
                            DropdownMenuItem(
                                text = { Text(option.title) },
                                trailingIcon = if (uiState.sort == option) {
                                    {
                                        Icon(
                                            imageVector = Icons.Rounded.Check,
                                            contentDescription = null,
                                            tint = LocalPocketColors.current.Accent,
                                            modifier = Modifier.size(16.dp),
                                        )
                                    }
                                } else {
                                    null
                                },
                                onClick = {
                                    sortMenuExpanded = false
                                    onSelectSort(option)
                                },
                            )
                        }
                    }
                }
            }
        }

        // Row 2 (Hub mode): Host filter chips with HostColorTag accents
        if (profile.kind == ServerKind.HUB && hostOptions.isNotEmpty()) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .horizontalScroll(rememberScrollState())
                    .padding(horizontal = 14.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(7.dp),
            ) {
                SearchFilterChip(
                    title = "All Hosts",
                    isSelected = uiState.selectedHostId == null,
                    tag = "globalSearch.host.all",
                    onClick = { onSelectHost(null) },
                )
                for (host in hostOptions) {
                    val colorTag = HostColorTagResolver.resolveTag(profile = profile, hostId = host.id)
                    val dotColor = colorTag?.composeColor(isDarkSurface = false)
                        ?: if (host.online) LocalPocketColors.current.Ok else LocalPocketColors.current.TextDim
                    SearchFilterChip(
                        title = host.label,
                        isSelected = uiState.selectedHostId == host.id,
                        leadingDotColor = dotColor,
                        tag = "globalSearch.host.${host.id}",
                        onClick = {
                            onSelectHost(if (uiState.selectedHostId == host.id) null else host.id)
                        },
                    )
                }
            }
        }

        // Row 3: Agent filter (when Chats included) & Vault filter (when Notes included)
        val showAgents = uiState.scope.includesTranscripts
        val vaults = if (uiState.scope.includesNotes) vaultNames else emptyList()
        if (showAgents || vaults.isNotEmpty()) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .horizontalScroll(rememberScrollState())
                    .padding(horizontal = 14.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(7.dp),
            ) {
                if (showAgents) {
                    for (agent in NativeGlobalSearchAgentFilter.entries) {
                        SearchFilterChip(
                            title = agent.title,
                            isSelected = uiState.agentFilter == agent,
                            tag = "globalSearch.agent.${agent.wireValue}",
                            onClick = { onSelectAgent(agent) },
                        )
                    }
                }

                if (showAgents && vaults.isNotEmpty()) {
                    VerticalDivider(
                        modifier = Modifier.height(18.dp),
                        color = LocalPocketColors.current.BorderStrong,
                    )
                }

                if (vaults.isNotEmpty()) {
                    SearchFilterChip(
                        title = "All Vaults",
                        isSelected = uiState.vaultFilter == null,
                        tag = "globalSearch.vault.all",
                        onClick = { onSelectVault(null) },
                    )
                    for (vaultName in vaults) {
                        SearchFilterChip(
                            title = vaultName,
                            isSelected = uiState.vaultFilter == vaultName,
                            leadingIcon = Icons.Rounded.Book,
                            tag = "globalSearch.vault.$vaultName",
                            onClick = {
                                onSelectVault(if (uiState.vaultFilter == vaultName) null else vaultName)
                            },
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun SearchFilterChip(
    title: String,
    isSelected: Boolean,
    tint: Color = LocalPocketColors.current.Accent,
    leadingDotColor: Color? = null,
    leadingIcon: ImageVector? = null,
    tag: String,
    onClick: () -> Unit,
) {
    Surface(
        shape = CircleShape,
        color = if (isSelected) tint.copy(alpha = 0.13f) else LocalPocketColors.current.Background,
        border = BorderStroke(
            width = if (isSelected) 1.15.dp else 0.75.dp,
            color = if (isSelected) tint else LocalPocketColors.current.BorderStrong,
        ),
        modifier = Modifier
            .clip(CircleShape)
            .clickable(role = Role.Checkbox, onClick = onClick)
            .testTag(tag)
            .semantics {
                selected = isSelected
                contentDescription = title
            },
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 10.dp, vertical = 5.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(5.dp),
        ) {
            if (leadingDotColor != null) {
                Box(
                    modifier = Modifier
                        .size(7.dp)
                        .background(leadingDotColor, CircleShape),
                )
            } else if (leadingIcon != null) {
                Icon(
                    imageVector = leadingIcon,
                    contentDescription = null,
                    tint = if (isSelected) tint else LocalPocketColors.current.TextDim,
                    modifier = Modifier.size(12.dp),
                )
            }
            Text(
                text = title,
                fontSize = 12.sp,
                fontWeight = if (isSelected) FontWeight.SemiBold else FontWeight.Medium,
                color = if (isSelected) tint else LocalPocketColors.current.Text,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
private fun GlobalSearchResultsList(
    profile: ServerProfile,
    uiState: NativeGlobalSearchUiState,
    onRetry: () -> Unit,
    onResetFilters: () -> Unit,
    onSelectTranscriptHit: (NativeGlobalSearchTranscriptHit) -> Unit,
    onSelectNoteHit: (NativeGlobalSearchNoteHit) -> Unit,
    onOpenFullWebView: (hashRoute: String, reason: WebViewHandoffReason) -> Unit,
    modifier: Modifier = Modifier,
) {
    LazyColumn(
        modifier = modifier.testTag("globalSearch.resultsScroll"),
        contentPadding = PaddingValues(horizontal = 14.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        // Status & degraded banners
        val transcriptStatus = uiState.transcriptStatus
        val statusNotice = transcriptStatus?.compactStatusNotice
        if (!statusNotice.isNullOrEmpty() && uiState.scope.includesTranscripts) {
            item(key = "banner.transcriptStatus") {
                val isDegraded = transcriptStatus.state == NativeTranscriptSearchState.DEGRADED
                SearchInfoBanner(
                    icon = if (isDegraded) Icons.Rounded.WarningAmber else Icons.Rounded.Info,
                    tint = if (isDegraded) LocalPocketColors.current.Warn else LocalPocketColors.current.Accent,
                    message = statusNotice,
                    tag = "globalSearch.transcriptStatusBanner",
                )
            }
        }

        val txDegraded = uiState.transcriptDegradedReason?.takeIf { it.isNotBlank() }
        if (txDegraded != null && statusNotice.isNullOrEmpty() && uiState.scope.includesTranscripts) {
            item(key = "banner.transcriptDegraded") {
                SearchInfoBanner(
                    icon = Icons.Rounded.WarningAmber,
                    tint = LocalPocketColors.current.Warn,
                    message = "Chat search degraded to keyword mode: $txDegraded",
                    tag = "globalSearch.transcriptDegradedBanner",
                )
            }
        }

        val notesDegraded = uiState.notesDegradedReason?.takeIf { it.isNotBlank() }
        if (notesDegraded != null && uiState.scope.includesNotes) {
            item(key = "banner.notesDegraded") {
                SearchInfoBanner(
                    icon = Icons.Rounded.WarningAmber,
                    tint = LocalPocketColors.current.Warn,
                    message = "Notes search degraded to keyword mode: $notesDegraded",
                    tag = "globalSearch.notesDegradedBanner",
                )
            }
        }

        if (uiState.hostErrorIssues.isNotEmpty() ||
            uiState.hostUnsupportedIssues.isNotEmpty() ||
            uiState.sourceWarnings.isNotEmpty()
        ) {
            item(key = "banner.partialWarnings") {
                PartialWarningBanner(
                    errorIssues = uiState.hostErrorIssues,
                    unsupportedIssues = uiState.hostUnsupportedIssues,
                    sourceWarnings = uiState.sourceWarnings,
                )
            }
        }

        // Body states
        val errorMessage = uiState.errorMessage
        when {
            uiState.trimmedQuery.isEmpty() -> {
                item(key = "state.initial") {
                    InitialPromptCard(
                        isHub = profile.kind == ServerKind.HUB,
                        sourceCount = uiState.transcriptStatus?.sourceCount ?: 0,
                        chunkCount = uiState.transcriptStatus?.chunkCount ?: 0,
                    )
                }
            }

            errorMessage != null && !uiState.hasAnyResults -> {
                item(key = "state.error") {
                    SearchErrorCard(message = errorMessage, onRetry = onRetry)
                }
            }

            uiState.isSearching && !uiState.hasAnyResults -> {
                item(key = "state.loading") {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(vertical = 42.dp),
                        horizontalArrangement = Arrangement.spacedBy(10.dp, Alignment.CenterHorizontally),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        CircularProgressIndicator(
                            strokeWidth = 2.dp,
                            color = LocalPocketColors.current.Accent,
                            modifier = Modifier.size(18.dp),
                        )
                        Text(
                            text = "Searching transcripts and notes…",
                            style = MaterialTheme.typography.bodyMedium,
                            color = LocalPocketColors.current.TextDim,
                        )
                    }
                }
            }

            uiState.hasExecutedSearch && !uiState.hasAnyResults -> {
                item(key = "state.empty") {
                    EmptyResultsCard(
                        query = uiState.trimmedQuery,
                        hasActiveFilters = uiState.currentOptions.hasActiveFilters,
                        onResetFilters = onResetFilters,
                    )
                }
            }

            else -> {
                if (uiState.scope.includesTranscripts && uiState.transcriptHits.isNotEmpty()) {
                    item(key = "header.transcripts") {
                        SearchSectionHeader(
                            title = "Chat Transcripts",
                            count = uiState.transcriptHits.size,
                            icon = Icons.Rounded.Forum,
                            tag = "globalSearch.transcriptsSectionHeader",
                        )
                    }
                    items(
                        items = uiState.transcriptHits,
                        key = { it.id },
                    ) { hit ->
                        TranscriptResultCard(
                            profile = profile,
                            hit = hit,
                            query = uiState.trimmedQuery,
                            onSelect = { onSelectTranscriptHit(hit) },
                            onOpenFullWebView = {
                                onOpenFullWebView(hit.fullWebHashRoute(), WebViewHandoffReason.FULL_WEB_VIEW)
                            },
                        )
                    }
                }

                if (uiState.scope.includesNotes && uiState.noteHits.isNotEmpty()) {
                    item(key = "header.notes") {
                        if (uiState.scope.includesTranscripts && uiState.transcriptHits.isNotEmpty()) {
                            Spacer(modifier = Modifier.height(4.dp))
                        }
                        SearchSectionHeader(
                            title = "Notes Vaults",
                            count = uiState.noteHits.size,
                            icon = Icons.Rounded.FindInPage,
                            tag = "globalSearch.notesSectionHeader",
                        )
                    }
                    itemsIndexed(
                        items = uiState.noteHits,
                        key = { _, hit -> hit.id },
                    ) { _, hit ->
                        NoteResultCard(
                            profile = profile,
                            hit = hit,
                            query = uiState.trimmedQuery,
                            onSelect = { onSelectNoteHit(hit) },
                            onOpenFullEditor = {
                                onOpenFullWebView(hit.fullWebHashRoute(), WebViewHandoffReason.NOTES)
                            },
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun SearchInfoBanner(
    icon: ImageVector,
    tint: Color,
    message: String,
    tag: String,
) {
    Surface(
        shape = RoundedCornerShape(12.dp),
        color = tint.copy(alpha = 0.09f),
        modifier = Modifier
            .fillMaxWidth()
            .testTag(tag),
    ) {
        Row(
            modifier = Modifier.padding(10.dp),
            verticalAlignment = Alignment.Top,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Icon(
                imageVector = icon,
                contentDescription = null,
                tint = tint,
                modifier = Modifier
                    .padding(top = 1.dp)
                    .size(15.dp),
            )
            Text(
                text = message,
                style = MaterialTheme.typography.bodySmall,
                color = LocalPocketColors.current.Text,
            )
        }
    }
}

@Composable
private fun PartialWarningBanner(
    errorIssues: List<NativeGlobalSearchHostIssue>,
    unsupportedIssues: List<NativeGlobalSearchHostIssue>,
    sourceWarnings: List<String>,
) {
    Surface(
        shape = RoundedCornerShape(12.dp),
        color = LocalPocketColors.current.Warn.copy(alpha = 0.09f),
        border = BorderStroke(0.75.dp, LocalPocketColors.current.Warn.copy(alpha = 0.28f)),
        modifier = Modifier
            .fillMaxWidth()
            .testTag("globalSearch.partialWarningBanner"),
    ) {
        Column(
            modifier = Modifier.padding(10.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            for (issue in errorIssues) {
                Row(
                    verticalAlignment = Alignment.Top,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.WifiOff,
                        contentDescription = null,
                        tint = LocalPocketColors.current.Warn,
                        modifier = Modifier
                            .padding(top = 1.dp)
                            .size(14.dp),
                    )
                    val sourceLabel = if (issue.source == NativeGlobalSearchHostIssue.Source.TRANSCRIPTS) {
                        "Chats"
                    } else {
                        "Notes"
                    }
                    Text(
                        text = "${issue.effectiveHostLabel} ($sourceLabel): ${issue.message}",
                        style = MaterialTheme.typography.bodySmall,
                        color = LocalPocketColors.current.Text,
                    )
                }
            }
            for (issue in unsupportedIssues) {
                Row(
                    verticalAlignment = Alignment.Top,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Info,
                        contentDescription = null,
                        tint = LocalPocketColors.current.TextDim,
                        modifier = Modifier
                            .padding(top = 1.dp)
                            .size(14.dp),
                    )
                    Text(
                        text = "${issue.effectiveHostLabel}: ${issue.message}",
                        style = MaterialTheme.typography.bodySmall,
                        color = LocalPocketColors.current.TextDim,
                    )
                }
            }
            for (warning in sourceWarnings) {
                Row(
                    verticalAlignment = Alignment.Top,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.WarningAmber,
                        contentDescription = null,
                        tint = LocalPocketColors.current.Warn,
                        modifier = Modifier
                            .padding(top = 1.dp)
                            .size(14.dp),
                    )
                    Text(
                        text = warning,
                        style = MaterialTheme.typography.bodySmall,
                        color = LocalPocketColors.current.Text,
                    )
                }
            }
        }
    }
}

@Composable
private fun SearchSectionHeader(
    title: String,
    count: Int,
    icon: ImageVector,
    tag: String,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 2.dp, vertical = 2.dp)
            .testTag(tag),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Icon(
            imageVector = icon,
            contentDescription = null,
            tint = LocalPocketColors.current.Accent,
            modifier = Modifier.size(15.dp),
        )
        Text(
            text = title,
            style = MaterialTheme.typography.labelLarge,
            fontWeight = FontWeight.SemiBold,
            color = LocalPocketColors.current.Text,
        )
        Surface(
            shape = CircleShape,
            color = LocalPocketColors.current.Background,
        ) {
            Text(
                text = count.toString(),
                fontSize = 11.sp,
                fontWeight = FontWeight.SemiBold,
                color = LocalPocketColors.current.TextDim,
                modifier = Modifier.padding(horizontal = 6.dp, vertical = 1.dp),
            )
        }
    }
}

@Composable
private fun TranscriptResultCard(
    profile: ServerProfile,
    hit: NativeGlobalSearchTranscriptHit,
    query: String,
    onSelect: () -> Unit,
    onOpenFullWebView: () -> Unit,
) {
    val colorBadge = remember(profile, hit.hostId, hit.hostLabel) {
        HostColorTagResolver.resolveBadge(
            profile = profile,
            hostId = hit.hostId,
            hostLabel = hit.hostLabel,
        )
    }
    val colors = LocalPocketColors.current
    val snippetAnnotated = remember(hit.snippet, query, colors) {
        buildHighlightedSnippet(hit.snippetSegments(query), colors)
    }
    val relativeTime = remember(hit.effectiveTimestampMs) {
        formatRelativeTimestamp(hit.effectiveTimestampMs)
    }

    Surface(
        shape = RoundedCornerShape(14.dp),
        color = LocalPocketColors.current.Background,
        border = BorderStroke(0.75.dp, LocalPocketColors.current.Border),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(
            modifier = Modifier.padding(12.dp),
            verticalArrangement = Arrangement.spacedBy(7.dp),
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(8.dp))
                    .clickable(role = Role.Button, onClick = onSelect)
                    .testTag("globalSearch.transcriptRow.${hit.sourceKey}"),
                verticalArrangement = Arrangement.spacedBy(5.dp),
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Icon(
                        imageVector = if (hit.isPlannerChat) Icons.Rounded.AutoAwesome else Icons.Rounded.Code,
                        contentDescription = null,
                        tint = if (hit.isPlannerChat) LocalPocketColors.current.Accent else LocalPocketColors.current.Ok,
                        modifier = Modifier.size(14.dp),
                    )
                    Text(
                        text = if (hit.isPlannerChat) {
                            "Pocket Agent"
                        } else {
                            hit.agentDisplayName.ifBlank { hit.agent }
                        },
                        fontSize = 11.sp,
                        fontWeight = FontWeight.SemiBold,
                        color = LocalPocketColors.current.TextDim,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    if (hit.isLive) {
                        Surface(
                            shape = CircleShape,
                            color = LocalPocketColors.current.Ok.copy(alpha = 0.12f),
                        ) {
                            Text(
                                text = "Live",
                                fontSize = 10.sp,
                                fontWeight = FontWeight.SemiBold,
                                color = LocalPocketColors.current.Ok,
                                modifier = Modifier.padding(horizontal = 5.dp, vertical = 1.dp),
                            )
                        }
                    }
                    val txHostLabel = hit.hostLabel?.takeIf { it.isNotBlank() }
                    if (colorBadge != null) {
                        HostColorBadgePill(badge = colorBadge, compact = true)
                    } else if (txHostLabel != null) {
                        NeutralHostPill(label = txHostLabel)
                    }
                    Spacer(modifier = Modifier.weight(1f))
                    if (relativeTime != null) {
                        Text(
                            text = relativeTime,
                            fontSize = 11.sp,
                            color = LocalPocketColors.current.TextDim,
                            maxLines = 1,
                        )
                    }
                }

                Text(
                    text = hit.displayTitle,
                    style = MaterialTheme.typography.titleSmall,
                    fontWeight = FontWeight.SemiBold,
                    color = LocalPocketColors.current.Text,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )

                if (snippetAnnotated.isNotEmpty()) {
                    Text(
                        text = snippetAnnotated,
                        style = MaterialTheme.typography.bodySmall,
                        lineHeight = 18.sp,
                        maxLines = 4,
                        overflow = TextOverflow.Ellipsis,
                    )
                }

                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Row(
                        modifier = Modifier.weight(1f),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        val workspace = hit.workspaceLabel?.takeIf { it.isNotBlank() }
                            ?: hit.plannerWorkspaceName?.takeIf { it.isNotBlank() }
                        if (workspace != null) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(3.dp),
                                modifier = Modifier.weight(1f, fill = false),
                            ) {
                                Icon(
                                    imageVector = if (hit.isPlannerChat) Icons.Rounded.Folder else Icons.Rounded.Terminal,
                                    contentDescription = null,
                                    tint = LocalPocketColors.current.TextDim,
                                    modifier = Modifier.size(12.dp),
                                )
                                Text(
                                    text = workspace,
                                    fontSize = 11.sp,
                                    color = LocalPocketColors.current.TextDim,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }
                        val branch = hit.gitBranch?.takeIf { it.isNotBlank() }
                        if (branch != null) {
                            Text(
                                text = branch,
                                fontSize = 11.sp,
                                fontFamily = FontFamily.Monospace,
                                color = LocalPocketColors.current.TextDim,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                    val matchBadge = hit.matchType.badgeLabel
                    if (matchBadge != null) {
                        MatchTypePill(label = matchBadge)
                    }
                    if (hit.additionalMatches > 0) {
                        Text(
                            text = "+${hit.additionalMatches} more",
                            fontSize = 11.sp,
                            fontWeight = FontWeight.Medium,
                            color = LocalPocketColors.current.TextDim,
                            maxLines = 1,
                        )
                    }
                }
            }

            HorizontalDivider(color = LocalPocketColors.current.Border.copy(alpha = 0.7f))

            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = "Turn ${hit.turnIndex + 1}",
                    fontSize = 11.sp,
                    color = LocalPocketColors.current.TextDim,
                )
                Spacer(modifier = Modifier.weight(1f))
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                    modifier = Modifier
                        .clip(RoundedCornerShape(6.dp))
                        .clickable(role = Role.Button, onClick = onOpenFullWebView)
                        .padding(horizontal = 4.dp, vertical = 2.dp)
                        .testTag("globalSearch.transcriptFullWeb.${hit.sourceKey}"),
                ) {
                    Icon(
                        imageVector = Icons.AutoMirrored.Rounded.OpenInNew,
                        contentDescription = null,
                        tint = LocalPocketColors.current.Accent,
                        modifier = Modifier.size(13.dp),
                    )
                    Text(
                        text = "Full Web View",
                        fontSize = 11.sp,
                        fontWeight = FontWeight.SemiBold,
                        color = LocalPocketColors.current.Accent,
                    )
                }
            }
        }
    }
}

@Composable
private fun NoteResultCard(
    profile: ServerProfile,
    hit: NativeGlobalSearchNoteHit,
    query: String,
    onSelect: () -> Unit,
    onOpenFullEditor: () -> Unit,
) {
    val colorBadge = remember(profile, hit.hostId, hit.hostLabel) {
        HostColorTagResolver.resolveBadge(
            profile = profile,
            hostId = hit.hostId,
            hostLabel = hit.hostLabel,
        )
    }
    val colors = LocalPocketColors.current
    val snippetAnnotated = remember(hit.snippet, query, colors) {
        buildHighlightedSnippet(hit.snippetSegments(query), colors)
    }

    Surface(
        shape = RoundedCornerShape(14.dp),
        color = LocalPocketColors.current.Background,
        border = BorderStroke(0.75.dp, LocalPocketColors.current.Border),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(
            modifier = Modifier.padding(12.dp),
            verticalArrangement = Arrangement.spacedBy(7.dp),
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(8.dp))
                    .clickable(role = Role.Button, onClick = onSelect)
                    .testTag("globalSearch.noteRow.${hit.vaultId}.${hit.path}"),
                verticalArrangement = Arrangement.spacedBy(5.dp),
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Row(
                        modifier = Modifier.weight(1f),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Icon(
                            imageVector = when (hit.kind.lowercase()) {
                                "ink" -> Icons.Rounded.Draw
                                "pdf" -> Icons.Rounded.PictureAsPdf
                                else -> Icons.Rounded.Description
                            },
                            contentDescription = null,
                            tint = LocalPocketColors.current.Accent,
                            modifier = Modifier.size(14.dp),
                        )
                        Text(
                            text = hit.vaultName,
                            fontSize = 11.sp,
                            fontWeight = FontWeight.SemiBold,
                            color = LocalPocketColors.current.TextDim,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f, fill = false),
                        )
                        val noteHostLabel = hit.hostLabel?.takeIf { it.isNotBlank() }
                        if (colorBadge != null) {
                            HostColorBadgePill(badge = colorBadge, compact = true)
                        } else if (noteHostLabel != null) {
                            NeutralHostPill(label = noteHostLabel)
                        }
                    }
                    val matchBadge = hit.matchTypeBadgeLabel
                    if (matchBadge != null) {
                        MatchTypePill(label = matchBadge)
                    }
                }

                Text(
                    text = hit.displayTitle,
                    style = MaterialTheme.typography.titleSmall,
                    fontWeight = FontWeight.SemiBold,
                    color = LocalPocketColors.current.Text,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )

                if (snippetAnnotated.isNotEmpty()) {
                    Text(
                        text = snippetAnnotated,
                        style = MaterialTheme.typography.bodySmall,
                        lineHeight = 18.sp,
                        maxLines = 4,
                        overflow = TextOverflow.Ellipsis,
                    )
                }

                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Text(
                        text = hit.path,
                        fontSize = 11.sp,
                        fontFamily = FontFamily.Monospace,
                        color = LocalPocketColors.current.TextDim,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false),
                    )
                    val inkMatch = hit.inkMatch
                    if (hit.location.isNotBlank()) {
                        Text(
                            text = "· ${hit.location}",
                            fontSize = 11.sp,
                            color = LocalPocketColors.current.TextDim,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    } else if (inkMatch != null) {
                        Text(
                            text = "· Page ${inkMatch.page}",
                            fontSize = 11.sp,
                            color = LocalPocketColors.current.TextDim,
                            maxLines = 1,
                        )
                    }
                }
            }

            HorizontalDivider(color = LocalPocketColors.current.Border.copy(alpha = 0.7f))

            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = hit.kind.replaceFirstChar { it.uppercase() },
                    fontSize = 11.sp,
                    color = LocalPocketColors.current.TextDim,
                )
                Spacer(modifier = Modifier.weight(1f))
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                    modifier = Modifier
                        .clip(RoundedCornerShape(6.dp))
                        .clickable(role = Role.Button, onClick = onOpenFullEditor)
                        .padding(horizontal = 4.dp, vertical = 2.dp)
                        .testTag("globalSearch.noteFullEditor.${hit.vaultId}.${hit.path}"),
                ) {
                    Icon(
                        imageVector = Icons.AutoMirrored.Rounded.OpenInNew,
                        contentDescription = null,
                        tint = LocalPocketColors.current.Accent,
                        modifier = Modifier.size(13.dp),
                    )
                    Text(
                        text = "Full Editor",
                        fontSize = 11.sp,
                        fontWeight = FontWeight.SemiBold,
                        color = LocalPocketColors.current.Accent,
                    )
                }
            }
        }
    }
}

@Composable
private fun NeutralHostPill(label: String) {
    Surface(
        shape = CircleShape,
        color = LocalPocketColors.current.Elevated,
        border = BorderStroke(0.5.dp, LocalPocketColors.current.BorderStrong),
    ) {
        Text(
            text = label,
            fontSize = 10.sp,
            fontWeight = FontWeight.SemiBold,
            color = LocalPocketColors.current.TextDim,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp),
        )
    }
}

@Composable
private fun MatchTypePill(label: String) {
    Surface(
        shape = CircleShape,
        color = LocalPocketColors.current.Accent.copy(alpha = 0.10f),
    ) {
        Text(
            text = label,
            fontSize = 10.sp,
            fontWeight = FontWeight.Medium,
            color = LocalPocketColors.current.Accent,
            maxLines = 1,
            modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp),
        )
    }
}

@Composable
private fun InitialPromptCard(
    isHub: Boolean,
    sourceCount: Int,
    chunkCount: Int,
) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 44.dp)
            .testTag("globalSearch.initialState"),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Icon(
            imageVector = Icons.Rounded.Search,
            contentDescription = null,
            tint = LocalPocketColors.current.Accent,
            modifier = Modifier.size(36.dp),
        )
        Text(
            text = "Search All Transcripts & Notes",
            style = MaterialTheme.typography.titleMedium,
            fontWeight = FontWeight.SemiBold,
            color = LocalPocketColors.current.Text,
            textAlign = TextAlign.Center,
        )
        Text(
            text = "Find any historical Claude, Codex, Gemini, or Pocket Agent turn alongside Notes vault content across your ${if (isHub) "Fleet" else "host"}. Queries stay strictly in memory.",
            style = MaterialTheme.typography.bodySmall,
            color = LocalPocketColors.current.TextDim,
            textAlign = TextAlign.Center,
            modifier = Modifier.widthIn(max = 360.dp),
        )
        if (sourceCount > 0) {
            Text(
                text = "$sourceCount indexed chats · $chunkCount turns",
                fontSize = 11.sp,
                color = LocalPocketColors.current.TextDim,
            )
        }
    }
}

@Composable
private fun EmptyResultsCard(
    query: String,
    hasActiveFilters: Boolean,
    onResetFilters: () -> Unit,
) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 42.dp)
            .testTag("globalSearch.emptyState"),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Icon(
            imageVector = Icons.Rounded.Search,
            contentDescription = null,
            tint = LocalPocketColors.current.TextDim,
            modifier = Modifier.size(28.dp),
        )
        Text(
            text = "No matches for \"$query\"",
            style = MaterialTheme.typography.titleSmall,
            fontWeight = FontWeight.SemiBold,
            color = LocalPocketColors.current.Text,
            textAlign = TextAlign.Center,
        )
        if (hasActiveFilters) {
            OutlinedButton(onClick = onResetFilters) {
                Text("Clear Filters")
            }
        }
    }
}

@Composable
private fun SearchErrorCard(
    message: String,
    onRetry: () -> Unit,
) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 36.dp)
            .testTag("globalSearch.errorState"),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Icon(
            imageVector = Icons.Rounded.WarningAmber,
            contentDescription = null,
            tint = LocalPocketColors.current.Warn,
            modifier = Modifier.size(28.dp),
        )
        Text(
            text = message,
            style = MaterialTheme.typography.bodyMedium,
            color = LocalPocketColors.current.Text,
            textAlign = TextAlign.Center,
        )
        OutlinedButton(onClick = onRetry) {
            Text("Retry")
        }
    }
}

private fun buildHighlightedSnippet(
    segments: List<GlobalSearchSnippetSegment>,
    colors: PocketColorPalette,
): AnnotatedString =
    buildAnnotatedString {
        for (segment in segments) {
            val style = if (segment.isHighlighted) {
                SpanStyle(
                    fontWeight = FontWeight.SemiBold,
                    color = colors.Accent,
                    background = colors.Accent.copy(alpha = if (colors.isDark) 0.22f else 0.10f),
                )
            } else {
                SpanStyle(color = colors.TextDim)
            }
            pushStyle(style)
            append(segment.text)
            pop()
        }
    }

private fun formatRelativeTimestamp(timestampMs: Long): String? {
    if (timestampMs <= 0L) return null
    val now = System.currentTimeMillis()
    return DateUtils.getRelativeTimeSpanString(
        timestampMs,
        now,
        DateUtils.MINUTE_IN_MILLIS,
        DateUtils.FORMAT_ABBREV_RELATIVE,
    )?.toString()
}
