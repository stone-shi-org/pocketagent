package com.shifamily.pocketagent.ui.docs

import android.content.Context
import android.content.Intent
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
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.automirrored.rounded.OpenInNew
import androidx.compose.material.icons.rounded.ChevronRight
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.Description
import androidx.compose.material.icons.rounded.ErrorOutline
import androidx.compose.material.icons.rounded.Folder
import androidx.compose.material.icons.rounded.FolderOpen
import androidx.compose.material.icons.rounded.Image
import androidx.compose.material.icons.rounded.PictureAsPdf
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.Search
import androidx.compose.material.icons.rounded.Share
import androidx.compose.material.icons.rounded.Slideshow
import androidx.compose.material.icons.rounded.TableChart
import androidx.compose.material.icons.rounded.Visibility
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.PrimaryScrollableTabRow
import androidx.compose.material3.Surface
import androidx.compose.material3.Tab
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.core.content.FileProvider
import com.shifamily.pocketagent.BuildConfig
import com.shifamily.pocketagent.PocketAgentApplication
import com.shifamily.pocketagent.core.AppLockPolicy
import com.shifamily.pocketagent.core.NativeDocFileEntry
import com.shifamily.pocketagent.core.NativeDocFileKind
import com.shifamily.pocketagent.core.NativeDocFilePreview
import com.shifamily.pocketagent.core.NativeDocSearchHit
import com.shifamily.pocketagent.core.NativeDocWorkspacePathPolicy
import com.shifamily.pocketagent.core.NativeDocWorkspacesMarkupExportHelper
import com.shifamily.pocketagent.core.NativeDocWorkspacesRequestBuilder
import com.shifamily.pocketagent.core.NativeDocWorkspacesStore
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.NativeNotesPathPolicy
import com.shifamily.pocketagent.core.Origin
import com.shifamily.pocketagent.core.OriginGuard
import com.shifamily.pocketagent.core.QuickLookRequest
import com.shifamily.pocketagent.core.QuickLookTempStaging
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.core.StagedQuickLookFile
import com.shifamily.pocketagent.ui.notes.NotesStatusBanner
import com.shifamily.pocketagent.ui.theme.PocketColors
import com.shifamily.pocketagent.ui.theme.LocalPocketColors
import com.shifamily.pocketagent.viewer.NativeArtifactViewerScreen
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File

/**
 * Native Document Workspaces Browser (`PA-414`, mirroring iOS PA-402).
 *
 * Supports fast folder browsing with breadcrumbs, instant local filename filtering + debounced
 * full-text search, inline extracted text/spreadsheet preview (`GET .../files/preview`), and
 * 1-tap preview of PDFs, Office docs, spreadsheets, images, and text files in
 * [NativeArtifactViewerScreen] (Jetpack Ink markup / `FileProvider` share) backed by
 * [QuickLookTempStaging] with per-preview temp-dir wipe on dismiss and App Lock.
 */
@Composable
fun NativeDocWorkspacesScreen(
    store: NativeDocWorkspacesStore,
    profile: ServerProfile,
    workspaceId: String,
    workspaceName: String,
    hostId: String? = null,
    showBackButton: Boolean = false,
    isLocked: Boolean,
    quickLookTempStaging: QuickLookTempStaging,
    cookieHeaderProvider: (Origin) -> String?,
    onBack: (() -> Unit)? = null,
    embeddedInWideShell: Boolean = false,
    refreshToken: Int = 0,
    onHaptic: (NativeHapticStyle) -> Unit = {},
    modifier: Modifier = Modifier,
) {
    if (isLocked) return

    val uiState by store.state.collectAsState()
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val latestIsLocked by rememberUpdatedState(isLocked)
    var activeViewerRequest by remember(profile.id, workspaceId, hostId) {
        mutableStateOf<QuickLookRequest?>(null)
    }
    var stagedMarkupExport by remember(profile.id, workspaceId, hostId) {
        mutableStateOf<Pair<StagedQuickLookFile, String>?>(null)
    }

    fun clearStagedMarkupExport() {
        val current = stagedMarkupExport
        stagedMarkupExport = null
        if (current != null) {
            quickLookTempStaging.cleanup(current.first.previewDir)
        }
    }

    LaunchedEffect(store, profile.id, workspaceId, hostId, isLocked) {
        if (!isLocked) {
            store.openWorkspace(
                profile = profile,
                workspaceId = workspaceId,
                workspaceName = workspaceName,
                hostId = hostId,
            )
        }
    }

    LaunchedEffect(refreshToken) {
        if (refreshToken > 0 && !isLocked) {
            store.openWorkspace(
                profile = profile,
                workspaceId = workspaceId,
                workspaceName = workspaceName,
                hostId = hostId,
            )
        }
    }

    LaunchedEffect(isLocked) {
        if (isLocked) {
            activeViewerRequest = null
            clearStagedMarkupExport()
            store.dismissInlinePreview()
        }
    }

    DisposableEffect(store, profile.id, workspaceId, hostId) {
        onDispose {
            clearStagedMarkupExport()
        }
    }

    fun openInArtifactViewer(path: String) {
        if (!AppLockPolicy.allowsDocWorkspacesPresentation(isLocked = isLocked)) return
        onHaptic(NativeHapticStyle.LIGHT)
        val req = NativeDocWorkspacesRequestBuilder.buildQuickLookRequest(
            baseUrlString = profile.urlString,
            hostId = hostId,
            workspaceId = workspaceId,
            path = path,
        )
        if (req != null) {
            activeViewerRequest = req
        } else {
            scope.launch { store.loadInlinePreview(profile, path) }
        }
    }

    fun handleEntryTap(entry: NativeDocFileEntry) {
        if (entry.isDir) {
            onHaptic(NativeHapticStyle.SELECTION)
            store.navigateToFolder(entry.path)
            return
        }
        if (entry.supportsQuickLook) {
            openInArtifactViewer(entry.path)
        } else {
            onHaptic(NativeHapticStyle.LIGHT)
            scope.launch { store.loadInlinePreview(profile, entry.path) }
        }
    }

    BackHandler(enabled = activeViewerRequest == null && (uiState.currentFolderPath.isNotEmpty() || onBack != null)) {
        if (uiState.currentFolderPath.isNotEmpty()) {
            store.navigateUp()
        } else {
            onBack?.invoke()
        }
    }

    val title = uiState.activeWorkspace?.name?.ifBlank { workspaceName } ?: workspaceName

    Box(
        modifier = modifier
            .fillMaxSize()
            .background(LocalPocketColors.current.Background)
            .testTag("docWorkspaces.screen"),
    ) {
        Column(modifier = Modifier.fillMaxSize()) {
            // ---- Top Bar (hidden inside wide tablet shell unified toolbar) ----
            if (!embeddedInWideShell) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(52.dp)
                        .background(LocalPocketColors.current.Background)
                        .padding(horizontal = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    if (showBackButton || uiState.currentFolderPath.isNotEmpty()) {
                        IconButton(
                            onClick = {
                                if (uiState.currentFolderPath.isNotEmpty()) store.navigateUp() else onBack?.invoke()
                            },
                            modifier = Modifier.testTag("docWorkspaces.backButton"),
                        ) {
                            Icon(Icons.AutoMirrored.Rounded.ArrowBack, contentDescription = "Back", tint = LocalPocketColors.current.Text)
                        }
                    }
                    Icon(Icons.Rounded.FolderOpen, contentDescription = null, tint = LocalPocketColors.current.Accent, modifier = Modifier.size(20.dp))
                    Spacer(Modifier.width(4.dp))
                    Column(modifier = Modifier.weight(1f)) {
                        Text(
                            text = title,
                            style = MaterialTheme.typography.titleSmall,
                            fontWeight = FontWeight.SemiBold,
                            color = LocalPocketColors.current.Text,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        if (!hostId.isNullOrBlank()) {
                            Text(
                                text = hostId,
                                style = MaterialTheme.typography.labelSmall,
                                color = LocalPocketColors.current.TextDim,
                                maxLines = 1,
                            )
                        }
                    }
                    IconButton(
                        onClick = {
                            onHaptic(NativeHapticStyle.LIGHT)
                            scope.launch { store.openWorkspace(profile, workspaceId, workspaceName, hostId) }
                        },
                        enabled = !uiState.isLoadingFiles,
                        modifier = Modifier.testTag("docWorkspaces.refreshButton"),
                    ) {
                        Icon(Icons.Rounded.Refresh, contentDescription = "Refresh files", tint = LocalPocketColors.current.TextDim)
                    }
                }
                HorizontalDivider(color = LocalPocketColors.current.Border)
            }

            // ---- Search Bar ----
            OutlinedTextField(
                value = uiState.searchQuery,
                onValueChange = { q ->
                    store.updateSearchQuery(q)
                    store.scheduleSearch(profile, coroutineScope = scope)
                },
                placeholder = { Text("Search files & contents…", style = MaterialTheme.typography.bodySmall) },
                leadingIcon = { Icon(Icons.Rounded.Search, contentDescription = null, modifier = Modifier.size(18.dp)) },
                trailingIcon = {
                    if (uiState.isSearching) {
                        CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp)
                    } else if (uiState.searchQuery.isNotEmpty()) {
                        IconButton(onClick = {
                            store.updateSearchQuery("")
                            store.scheduleSearch(profile, coroutineScope = scope)
                        }) {
                            Icon(Icons.Rounded.Close, contentDescription = "Clear search", modifier = Modifier.size(16.dp))
                        }
                    }
                },
                singleLine = true,
                textStyle = MaterialTheme.typography.bodySmall,
                shape = RoundedCornerShape(10.dp),
                colors = OutlinedTextFieldDefaults.colors(
                    focusedBorderColor = LocalPocketColors.current.Accent,
                    unfocusedBorderColor = LocalPocketColors.current.Border,
                ),
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 12.dp, vertical = 8.dp)
                    .testTag("docWorkspaces.searchField"),
            )

            // ---- Breadcrumbs ----
            if (uiState.searchQuery.isBlank() && uiState.breadcrumbSegments.isNotEmpty()) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState())
                        .padding(horizontal = 12.dp, vertical = 2.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    TextButton(
                        onClick = { store.navigateToFolder("") },
                        contentPadding = PaddingValues(horizontal = 6.dp, vertical = 2.dp),
                    ) {
                        Text(title, style = MaterialTheme.typography.labelSmall, color = LocalPocketColors.current.Accent)
                    }
                    uiState.breadcrumbSegments.forEachIndexed { idx, crumb ->
                        Icon(Icons.Rounded.ChevronRight, contentDescription = null, tint = LocalPocketColors.current.TextDim, modifier = Modifier.size(14.dp))
                        val isLast = idx == uiState.breadcrumbSegments.lastIndex
                        TextButton(
                            onClick = { if (!isLast) store.navigateToFolder(crumb.path) },
                            contentPadding = PaddingValues(horizontal = 6.dp, vertical = 2.dp),
                        ) {
                            Text(
                                text = crumb.label,
                                style = MaterialTheme.typography.labelSmall,
                                fontWeight = if (isLast) FontWeight.SemiBold else FontWeight.Normal,
                                color = if (isLast) LocalPocketColors.current.Text else LocalPocketColors.current.Accent,
                            )
                        }
                    }
                }
                HorizontalDivider(color = LocalPocketColors.current.Border)
            }

            if (uiState.errorMessage != null) {
                NotesStatusBanner(
                    icon = Icons.Rounded.ErrorOutline,
                    tint = LocalPocketColors.current.Danger,
                    background = LocalPocketColors.current.Danger.copy(alpha = 0.10f),
                    text = uiState.errorMessage!!,
                    onDismiss = { store.dismissError() },
                )
            }

            // ---- File List or Search Results ----
            Box(modifier = Modifier.weight(1f).fillMaxWidth()) {
                when {
                    uiState.isLoadingFiles && uiState.allEntries.isEmpty() -> {
                        Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                            CircularProgressIndicator(color = LocalPocketColors.current.Accent)
                        }
                    }

                    uiState.searchQuery.isNotBlank() -> {
                        val localMatches = uiState.localFilenameMatches
                        val remoteHits = uiState.searchHits
                        if (localMatches.isEmpty() && remoteHits.isEmpty() && !uiState.isSearching) {
                            Box(Modifier.fillMaxSize().padding(24.dp), contentAlignment = Alignment.Center) {
                                Text("No matching documents.", style = MaterialTheme.typography.bodySmall, color = LocalPocketColors.current.TextDim)
                            }
                        } else {
                            LazyColumn(
                                contentPadding = PaddingValues(12.dp),
                                verticalArrangement = Arrangement.spacedBy(6.dp),
                                modifier = Modifier.fillMaxSize(),
                            ) {
                                items(localMatches, key = { "local:${it.id}" }) { entry ->
                                    DocFileRow(
                                        entry = entry,
                                        subtitleOverride = entry.parentFolderPath.takeIf { it.isNotBlank() },
                                        onTap = { handleEntryTap(entry) },
                                        onQuickExtractPreview = if (!entry.isDir) {
                                            { scope.launch { store.loadInlinePreview(profile, entry.path) } }
                                        } else {
                                            null
                                        },
                                    )
                                }
                                items(remoteHits, key = { "hit:${it.id}" }) { hit ->
                                    DocSearchHitRow(
                                        hit = hit,
                                        onTap = { openInArtifactViewer(hit.path) },
                                    )
                                }
                            }
                        }
                    }

                    else -> {
                        val entries = uiState.currentFolderEntries
                        if (entries.isEmpty()) {
                            Box(Modifier.fillMaxSize().padding(24.dp), contentAlignment = Alignment.Center) {
                                Text("This folder is empty.", style = MaterialTheme.typography.bodySmall, color = LocalPocketColors.current.TextDim)
                            }
                        } else {
                            LazyColumn(
                                contentPadding = PaddingValues(12.dp),
                                verticalArrangement = Arrangement.spacedBy(6.dp),
                                modifier = Modifier.fillMaxSize(),
                            ) {
                                items(entries, key = { it.id }) { entry ->
                                    DocFileRow(
                                        entry = entry,
                                        onTap = { handleEntryTap(entry) },
                                        onQuickExtractPreview = if (!entry.isDir && NativeDocWorkspacePathPolicy.isOfficeDocument(entry.path)) {
                                            { scope.launch { store.loadInlinePreview(profile, entry.path) } }
                                        } else {
                                            null
                                        },
                                    )
                                }
                            }
                        }
                    }
                }
            }
        }

        // ---- Inline Extracted Text / Spreadsheet Preview Sheet ----
        uiState.activeInlinePreview?.let { preview ->
            DocInlinePreviewSheet(
                preview = preview,
                canOpenInViewer = NativeDocWorkspacePathPolicy.supportsQuickLook(preview.path),
                onOpenInViewer = {
                    store.dismissInlinePreview()
                    openInArtifactViewer(preview.path)
                },
                onDismiss = { store.dismissInlinePreview() },
            )
        }

        // ---- Native Artifact Viewer Overlay (Jetpack Ink Markup + FileProvider Share + Temp-Dir Wipe) ----
        val viewerReq = activeViewerRequest
        val originGuard = remember(profile.urlString) { OriginGuard.fromUrlString(profile.urlString) }
        if (viewerReq != null && originGuard != null && !isLocked) {
            NativeArtifactViewerScreen(
                request = viewerReq,
                originGuard = originGuard,
                staging = quickLookTempStaging,
                cookieHeaderProvider = cookieHeaderProvider,
                isLocked = isLocked,
                onResult = { payload ->
                    activeViewerRequest = null
                    if (!latestIsLocked && payload.status == "done" && payload.annotated) {
                        scope.launch {
                            val staged = withContext(Dispatchers.IO) {
                                NativeDocWorkspacesMarkupExportHelper.stageMarkedUpExport(
                                    payload = payload,
                                    staging = quickLookTempStaging,
                                )
                            }
                            if (staged != null) {
                                if (latestIsLocked) {
                                    quickLookTempStaging.cleanup(staged.first.previewDir)
                                } else {
                                    clearStagedMarkupExport()
                                    stagedMarkupExport = staged
                                    onHaptic(NativeHapticStyle.SUCCESS)
                                }
                            }
                        }
                    }
                },
                modifier = Modifier.fillMaxSize(),
            )
        }

        // ---- Temporary Export / Share Dialog for Marked-Up Document Copy (Never Writes Into Workspace) ----
        val markupExport = stagedMarkupExport
        if (markupExport != null && !isLocked) {
            val (stagedFile, exportMime) = markupExport
            AlertDialog(
                onDismissRequest = { clearStagedMarkupExport() },
                title = { Text("Marked-up copy ready", fontWeight = FontWeight.SemiBold) },
                text = {
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text(
                            text = "${stagedFile.file.name} (${formatDocBytes(stagedFile.file.length().toInt())})",
                            style = MaterialTheme.typography.bodyMedium,
                            fontWeight = FontWeight.Medium,
                            color = LocalPocketColors.current.Text,
                        )
                        Text(
                            text = "Share or open this temporary copy in another app. The original file in the Document Workspace is untouched, and this temporary copy is wiped when you tap Done or lock the app.",
                            style = MaterialTheme.typography.bodySmall,
                            color = LocalPocketColors.current.TextDim,
                        )
                        Row(
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            modifier = Modifier.padding(top = 4.dp),
                        ) {
                            Button(
                                onClick = {
                                    if (!latestIsLocked) {
                                        onHaptic(NativeHapticStyle.LIGHT)
                                        shareDocMarkupFile(context, stagedFile.file, exportMime)
                                    }
                                },
                                shape = RoundedCornerShape(8.dp),
                                colors = ButtonDefaults.buttonColors(
                                    containerColor = LocalPocketColors.current.Accent,
                                    contentColor = Color.White,
                                ),
                                modifier = Modifier.testTag("docWorkspaces.markupExport.shareButton"),
                            ) {
                                Icon(Icons.Rounded.Share, contentDescription = null, modifier = Modifier.size(16.dp))
                                Spacer(Modifier.width(6.dp))
                                Text("Share")
                            }
                            OutlinedButton(
                                onClick = {
                                    if (!latestIsLocked) {
                                        onHaptic(NativeHapticStyle.LIGHT)
                                        openDocMarkupFileWith(context, stagedFile.file, exportMime)
                                    }
                                },
                                shape = RoundedCornerShape(8.dp),
                                modifier = Modifier.testTag("docWorkspaces.markupExport.openWithButton"),
                            ) {
                                Icon(Icons.AutoMirrored.Rounded.OpenInNew, contentDescription = null, modifier = Modifier.size(16.dp))
                                Spacer(Modifier.width(6.dp))
                                Text("Open With")
                            }
                        }
                    }
                },
                confirmButton = {
                    TextButton(
                        onClick = { clearStagedMarkupExport() },
                        modifier = Modifier.testTag("docWorkspaces.markupExport.doneButton"),
                    ) {
                        Text("Done")
                    }
                },
            )
        }
    }
}

@Composable
private fun DocFileRow(
    entry: NativeDocFileEntry,
    subtitleOverride: String? = null,
    onTap: () -> Unit,
    onQuickExtractPreview: (() -> Unit)? = null,
) {
    val (icon, tint) = docEntryIconAndTint(entry)
    Surface(
        shape = RoundedCornerShape(10.dp),
        color = LocalPocketColors.current.Background,
        border = BorderStroke(1.dp, LocalPocketColors.current.Border),
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .clickable(onClick = onTap)
            .testTag("docWorkspaces.entry.${entry.path}"),
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Icon(icon, contentDescription = null, tint = tint, modifier = Modifier.size(22.dp))
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    text = entry.name,
                    style = MaterialTheme.typography.bodyMedium,
                    fontWeight = if (entry.isDir) FontWeight.SemiBold else FontWeight.Medium,
                    color = LocalPocketColors.current.Text,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                val meta = if (entry.isDir) {
                    "Folder"
                } else {
                    val parts = ArrayList<String>()
                    subtitleOverride?.let { parts.add(it) }
                    parts.add(formatDocBytes(entry.size))
                    val pages = entry.totalPages ?: entry.pages
                    if (pages != null && pages > 0) parts.add("$pages pg")
                    parts.joinToString(" · ")
                }
                Text(
                    text = meta,
                    style = MaterialTheme.typography.labelSmall,
                    color = LocalPocketColors.current.TextDim,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            if (onQuickExtractPreview != null) {
                IconButton(onClick = onQuickExtractPreview, modifier = Modifier.size(32.dp)) {
                    Icon(Icons.Rounded.Visibility, contentDescription = "Extracted preview", tint = LocalPocketColors.current.Accent, modifier = Modifier.size(18.dp))
                }
            }
            if (entry.isDir) {
                Icon(Icons.Rounded.ChevronRight, contentDescription = null, tint = LocalPocketColors.current.TextDim, modifier = Modifier.size(18.dp))
            }
        }
    }
}

@Composable
private fun DocSearchHitRow(hit: NativeDocSearchHit, onTap: () -> Unit) {
    Surface(
        shape = RoundedCornerShape(10.dp),
        color = LocalPocketColors.current.Elevated.copy(alpha = 0.6f),
        border = BorderStroke(1.dp, LocalPocketColors.current.Border),
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .clickable(onClick = onTap)
            .testTag("docWorkspaces.hit.${hit.path}"),
    ) {
        Column(modifier = Modifier.padding(10.dp), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(
                    text = hit.fileName,
                    style = MaterialTheme.typography.bodySmall,
                    fontWeight = FontWeight.SemiBold,
                    color = LocalPocketColors.current.Text,
                    modifier = Modifier.weight(1f),
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (hit.location.isNotBlank()) {
                    Text(hit.location, style = MaterialTheme.typography.labelSmall, color = LocalPocketColors.current.Accent)
                }
            }
            if (hit.snippet.isNotBlank()) {
                Text(
                    text = hit.snippet,
                    style = MaterialTheme.typography.labelSmall,
                    color = LocalPocketColors.current.Text.copy(alpha = 0.85f),
                    maxLines = 3,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun DocInlinePreviewSheet(
    preview: NativeDocFilePreview,
    canOpenInViewer: Boolean,
    onOpenInViewer: () -> Unit,
    onDismiss: () -> Unit,
) {
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    var selectedSheetIndex by remember(preview.path) { mutableIntStateOf(0) }

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = sheetState,
        containerColor = LocalPocketColors.current.Background,
        modifier = Modifier.testTag("docWorkspaces.inlinePreview"),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(max = 560.dp)
                .padding(horizontal = 16.dp, vertical = 4.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(
                    text = preview.name,
                    style = MaterialTheme.typography.titleSmall,
                    fontWeight = FontWeight.Bold,
                    color = LocalPocketColors.current.Text,
                    modifier = Modifier.weight(1f),
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (canOpenInViewer) {
                    Button(
                        onClick = onOpenInViewer,
                        shape = RoundedCornerShape(8.dp),
                        colors = ButtonDefaults.buttonColors(containerColor = LocalPocketColors.current.Accent, contentColor = Color.White),
                        contentPadding = PaddingValues(horizontal = 10.dp, vertical = 4.dp),
                    ) {
                        Icon(Icons.AutoMirrored.Rounded.OpenInNew, contentDescription = null, modifier = Modifier.size(15.dp))
                        Spacer(Modifier.width(4.dp))
                        Text("Open / Share", style = MaterialTheme.typography.labelSmall)
                    }
                }
            }

            val extractError = preview.extractError
            if (extractError != null) {
                Text(extractError, style = MaterialTheme.typography.bodySmall, color = LocalPocketColors.current.Danger)
            } else if (preview.sheets.isNotEmpty()) {
                val safeIdx = selectedSheetIndex.coerceIn(0, preview.sheets.lastIndex)
                if (preview.sheets.size > 1) {
                    PrimaryScrollableTabRow(selectedTabIndex = safeIdx, edgePadding = 0.dp) {
                        preview.sheets.forEachIndexed { idx, s ->
                            Tab(selected = idx == safeIdx, onClick = { selectedSheetIndex = idx }, text = { Text(s.name) })
                        }
                    }
                }
                val sheet = preview.sheets[safeIdx]
                Column(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState())
                        .verticalScroll(rememberScrollState()),
                ) {
                    sheet.rows.take(100).forEachIndexed { rIdx, row ->
                        Row(
                            modifier = Modifier
                                .background(if (rIdx == 0) LocalPocketColors.current.Elevated else LocalPocketColors.current.Background)
                                .padding(vertical = 4.dp),
                        ) {
                            row.take(20).forEach { cell ->
                                Text(
                                    text = cell,
                                    style = MaterialTheme.typography.labelSmall.copy(
                                        fontWeight = if (rIdx == 0) FontWeight.SemiBold else FontWeight.Normal,
                                    ),
                                    color = LocalPocketColors.current.Text,
                                    modifier = Modifier.width(120.dp).padding(horizontal = 6.dp),
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }
                        HorizontalDivider(color = LocalPocketColors.current.Border)
                    }
                }
            } else {
                SelectionContainer {
                    Text(
                        text = preview.text.orEmpty().ifBlank { "No text preview available." },
                        style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
                        color = LocalPocketColors.current.Text,
                        modifier = Modifier
                            .weight(1f)
                            .fillMaxWidth()
                            .verticalScroll(rememberScrollState())
                            .padding(bottom = 20.dp),
                    )
                }
            }
        }
    }
}

@Composable
private fun docEntryIconAndTint(entry: NativeDocFileEntry): Pair<ImageVector, Color> {
    val colors = LocalPocketColors.current
    if (entry.isDir) return Icons.Rounded.Folder to colors.Warn
    if (NativeNotesPathPolicy.isImagePath(entry.path)) return Icons.Rounded.Image to colors.Ok
    return when (entry.kind) {
        NativeDocFileKind.PDF -> Icons.Rounded.PictureAsPdf to colors.Danger
        NativeDocFileKind.XLSX -> Icons.Rounded.TableChart to colors.Ok
        NativeDocFileKind.PPTX -> Icons.Rounded.Slideshow to colors.Warn
        NativeDocFileKind.DOCX -> Icons.Rounded.Description to colors.Accent
        NativeDocFileKind.TEXT, NativeDocFileKind.OTHER -> Icons.Rounded.Description to colors.TextDim
    }
}

private fun formatDocBytes(bytes: Int): String = when {
    bytes < 1024 -> "$bytes B"
    bytes < 1024 * 1024 -> "${bytes / 1024} KB"
    else -> String.format(java.util.Locale.US, "%.1f MB", bytes / (1024.0 * 1024.0))
}

private fun shareDocMarkupFile(context: Context, file: File, mimeType: String) {
    try {
        (context.applicationContext as? PocketAgentApplication)
            ?.appLockManager
            ?.markOneShotExternalActivityLaunched()
        val uri = FileProvider.getUriForFile(context, "${BuildConfig.APPLICATION_ID}.fileprovider", file)
        val shareIntent = Intent(Intent.ACTION_SEND).apply {
            type = mimeType
            putExtra(Intent.EXTRA_STREAM, uri)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        val chooser = Intent.createChooser(shareIntent, file.name).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        context.startActivity(chooser)
    } catch (_: Exception) {
    }
}

private fun openDocMarkupFileWith(context: Context, file: File, mimeType: String) {
    try {
        (context.applicationContext as? PocketAgentApplication)
            ?.appLockManager
            ?.markOneShotExternalActivityLaunched()
        val uri = FileProvider.getUriForFile(context, "${BuildConfig.APPLICATION_ID}.fileprovider", file)
        val viewIntent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, mimeType)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        context.startActivity(Intent.createChooser(viewIntent, "Open with").apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        })
    } catch (_: Exception) {
    }
}
