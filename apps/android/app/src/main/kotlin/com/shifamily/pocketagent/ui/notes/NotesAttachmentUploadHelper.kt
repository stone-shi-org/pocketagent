package com.shifamily.pocketagent.ui.notes

import android.Manifest
import android.app.Activity
import android.content.Context
import android.content.ContextWrapper
import android.content.pm.PackageManager
import android.net.Uri
import android.provider.OpenableColumns
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.draganddrop.dragAndDropTarget
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.AttachFile
import androidx.compose.material.icons.rounded.CameraAlt
import androidx.compose.material.icons.rounded.FolderOpen
import androidx.compose.material.icons.rounded.PhotoLibrary
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draganddrop.DragAndDropEvent
import androidx.compose.ui.draganddrop.DragAndDropTarget
import androidx.compose.ui.draganddrop.toAndroidDragEvent
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import com.shifamily.pocketagent.BuildConfig
import com.shifamily.pocketagent.core.ExpectedExternalActivityKind
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.NativeNotesAttachmentLimits
import com.shifamily.pocketagent.core.NativeNotesPathPolicy
import com.shifamily.pocketagent.core.sanitizeAttachmentFileName
import com.shifamily.pocketagent.security.rememberAppLockAwareLauncherForActivityResult
import com.shifamily.pocketagent.ui.theme.PocketColors
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.ByteArrayOutputStream
import java.io.File
import java.util.UUID

/** Strictly in-memory picked attachment payload ready to upload into a Notes vault. */
data class NotesPickedAttachment(
    val fileName: String,
    val mimeType: String,
    val bytes: ByteArray,
)

/**
 * Toolbar attachment picker button (`>= 48dp`) offering **Photos**, **Camera**, and **Files**
 * for Quick Editor (`PA-456`). Streams selected content strictly into RAM bounded by
 * [NativeNotesAttachmentLimits.MAX_ATTACHMENT_UPLOAD_BYTES] and wipes any transient camera
 * temp file immediately in `finally`, on cancel, on App Lock, and on dispose.
 */
@Composable
fun NotesEditorAttachMenuButton(
    isLocked: Boolean,
    isUploading: Boolean,
    enabled: Boolean,
    onPicked: (NotesPickedAttachment) -> Unit,
    onError: (String) -> Unit,
    onHaptic: (NativeHapticStyle) -> Unit = {},
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var menuExpanded by remember { mutableStateOf(false) }
    var pendingCameraFile by remember { mutableStateOf<File?>(null) }
    var pendingCameraAfterPermission by remember { mutableStateOf(false) }

    fun wipePendingCameraTemp() {
        val f = pendingCameraFile
        pendingCameraFile = null
        if (f != null) {
            runCatching { f.delete() }
        }
    }

    LaunchedEffect(isLocked) {
        if (isLocked) {
            menuExpanded = false
            wipePendingCameraTemp()
        }
    }

    DisposableEffect(Unit) {
        onDispose { wipePendingCameraTemp() }
    }

    val photoPickerLauncher = rememberAppLockAwareLauncherForActivityResult(
        kind = ExpectedExternalActivityKind.QUICK_CAPTURE_PHOTO_PICKER,
        contract = ActivityResultContracts.PickVisualMedia(),
    ) { uri ->
        if (uri != null && !isLocked) {
            scope.launch(Dispatchers.IO) {
                val loaded = readUriIntoNotesAttachment(context, uri, fallbackMime = "image/jpeg")
                withContext(Dispatchers.Main) {
                    if (loaded != null) {
                        onPicked(loaded)
                    } else {
                        onError("Could not read selected photo (or file exceeds 20 MB limit).")
                    }
                }
            }
        }
    }

    val filePickerLauncher = rememberAppLockAwareLauncherForActivityResult(
        kind = ExpectedExternalActivityKind.SAF_OPEN_DOCUMENT,
        contract = ActivityResultContracts.OpenDocument(),
    ) { uri ->
        if (uri != null && !isLocked) {
            scope.launch(Dispatchers.IO) {
                val loaded = readUriIntoNotesAttachment(context, uri, fallbackMime = "application/octet-stream")
                withContext(Dispatchers.Main) {
                    if (loaded != null) {
                        onPicked(loaded)
                    } else {
                        onError("Could not read selected file (or file exceeds 20 MB limit).")
                    }
                }
            }
        }
    }

    val cameraLauncher = rememberAppLockAwareLauncherForActivityResult(
        kind = ExpectedExternalActivityKind.QUICK_CAPTURE_CAMERA,
        contract = ActivityResultContracts.TakePicture(),
    ) { saved ->
        val file = pendingCameraFile
        if (saved && file != null && file.isFile && !isLocked) {
            scope.launch(Dispatchers.IO) {
                val bytes = try {
                    if (file.length() > NativeNotesAttachmentLimits.MAX_ATTACHMENT_UPLOAD_BYTES) {
                        ByteArray(0)
                    } else {
                        file.readBytes()
                    }
                } catch (_: Exception) {
                    null
                } finally {
                    runCatching { file.delete() }
                }
                pendingCameraFile = null
                withContext(Dispatchers.Main) {
                    if (bytes != null && bytes.isNotEmpty()) {
                        onPicked(
                            NotesPickedAttachment(
                                fileName = "camera-${System.currentTimeMillis()}.jpg",
                                mimeType = "image/jpeg",
                                bytes = bytes,
                            ),
                        )
                    } else {
                        onError("Could not read captured photo (or file exceeds 20 MB limit).")
                    }
                }
            }
        } else {
            wipePendingCameraTemp()
        }
    }

    fun launchCameraNow() {
        if (isLocked) return
        wipePendingCameraTemp()
        try {
            val dir = File(context.cacheDir, "fastpath-camera").apply { mkdirs() }
            val temp = File(dir, "note-capture-${UUID.randomUUID()}.jpg")
            pendingCameraFile = temp
            val uri = FileProvider.getUriForFile(context, "${BuildConfig.APPLICATION_ID}.fileprovider", temp)
            cameraLauncher.launch(uri)
        } catch (_: Exception) {
            wipePendingCameraTemp()
            onError("Could not launch camera. Try Photos or Files instead.")
        }
    }

    val cameraPermissionLauncher = rememberAppLockAwareLauncherForActivityResult(
        kind = ExpectedExternalActivityKind.PERMISSION_PROMPT,
        contract = ActivityResultContracts.RequestPermission(),
    ) { granted ->
        val launch = pendingCameraAfterPermission
        pendingCameraAfterPermission = false
        if (granted && launch && !isLocked) {
            launchCameraNow()
        } else if (!granted) {
            onError("Camera permission denied.")
        }
    }

    Box {
        IconButton(
            onClick = {
                onHaptic(NativeHapticStyle.LIGHT)
                menuExpanded = true
            },
            enabled = enabled && !isLocked && !isUploading,
            modifier = Modifier
                .size(48.dp)
                .testTag("noteEditor.tool.attach"),
        ) {
            if (isUploading) {
                CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp, color = PocketColors.Accent)
            } else {
                Icon(Icons.Rounded.AttachFile, contentDescription = "Attach image or file", tint = PocketColors.Accent)
            }
        }

        DropdownMenu(expanded = menuExpanded, onDismissRequest = { menuExpanded = false }) {
            DropdownMenuItem(
                text = { Text("Photos") },
                leadingIcon = { Icon(Icons.Rounded.PhotoLibrary, contentDescription = null) },
                onClick = {
                    menuExpanded = false
                    photoPickerLauncher.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly))
                },
            )
            DropdownMenuItem(
                text = { Text("Camera") },
                leadingIcon = { Icon(Icons.Rounded.CameraAlt, contentDescription = null) },
                onClick = {
                    menuExpanded = false
                    val hasCam = ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) ==
                        PackageManager.PERMISSION_GRANTED
                    if (hasCam) {
                        launchCameraNow()
                    } else {
                        pendingCameraAfterPermission = true
                        cameraPermissionLauncher.launch(Manifest.permission.CAMERA)
                    }
                },
            )
            DropdownMenuItem(
                text = { Text("Files") },
                leadingIcon = { Icon(Icons.Rounded.FolderOpen, contentDescription = null) },
                onClick = {
                    menuExpanded = false
                    filePickerLauncher.launch(arrayOf("*/*"))
                },
            )
        }
    }
}

/** Streams a content URI directly into RAM, strictly capping at 20 MiB without disk copies. */
fun readUriIntoNotesAttachment(
    context: Context,
    uri: Uri,
    fallbackMime: String,
): NotesPickedAttachment? {
    val resolver = context.contentResolver
    val mimeType = resolver.getType(uri)?.takeIf { it.isNotBlank() } ?: fallbackMime
    var rawName = "attachment-${System.currentTimeMillis()}"
    try {
        resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
            if (cursor.moveToFirst()) {
                val idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                if (idx >= 0) {
                    cursor.getString(idx)?.takeIf { it.isNotBlank() }?.let { rawName = it }
                }
            }
        }
    } catch (_: Exception) {
    }
    val bytes = try {
        resolver.openInputStream(uri)?.use { input ->
            val out = ByteArrayOutputStream()
            val buf = ByteArray(8192)
            var total = 0
            while (true) {
                val n = input.read(buf)
                if (n <= 0) break
                total += n
                if (total > NativeNotesAttachmentLimits.MAX_ATTACHMENT_UPLOAD_BYTES) return null
                out.write(buf, 0, n)
            }
            out.toByteArray()
        }
    } catch (_: Exception) {
        null
    } ?: return null
    if (bytes.isEmpty()) return null
    val fallbackExt = when {
        mimeType.contains("png") -> "png"
        mimeType.contains("jpeg") || mimeType.contains("jpg") -> "jpg"
        mimeType.contains("pdf") -> "pdf"
        else -> "bin"
    }
    val safeName = NativeNotesPathPolicy.sanitizeAttachmentFileName(rawName, fallbackExtension = fallbackExt)
    return NotesPickedAttachment(fileName = safeName, mimeType = mimeType, bytes = bytes)
}

/**
 * Adds drag-and-drop image/file attachment upload support to Quick Editor (`PA-456`).
 * Streams dropped content URIs directly into RAM (max 20 MiB) and releases
 * Android `DragAndDropPermissions` immediately in `finally`.
 */
@Composable
fun Modifier.notesEditorAttachmentDropTarget(
    enabled: Boolean,
    isLocked: Boolean,
    onPicked: (NotesPickedAttachment) -> Unit,
    onError: (String) -> Unit,
): Modifier {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val currentEnabled by rememberUpdatedState(enabled)
    val currentLocked by rememberUpdatedState(isLocked)
    val currentOnPicked by rememberUpdatedState(onPicked)
    val currentOnError by rememberUpdatedState(onError)

    val callback = remember(context, scope) {
        object : DragAndDropTarget {
            override fun onDrop(event: DragAndDropEvent): Boolean {
                if (!currentEnabled || currentLocked) return false
                val androidEvent = event.toAndroidDragEvent()
                val clipData = androidEvent.clipData ?: return false
                val uri = (0 until clipData.itemCount)
                    .firstNotNullOfOrNull { idx -> clipData.getItemAt(idx)?.uri }
                    ?: return false
                val activity = context.findHostingActivity()
                val permissions = runCatching { activity?.requestDragAndDropPermissions(androidEvent) }.getOrNull()
                scope.launch(Dispatchers.IO) {
                    val loaded = try {
                        readUriIntoNotesAttachment(context, uri, fallbackMime = "application/octet-stream")
                    } finally {
                        runCatching { permissions?.release() }
                    }
                    withContext(Dispatchers.Main) {
                        if (currentLocked) return@withContext
                        if (loaded != null) {
                            currentOnPicked(loaded)
                        } else {
                            currentOnError("Could not read dropped file (or file exceeds 20 MB limit).")
                        }
                    }
                }
                return true
            }
        }
    }

    return this.dragAndDropTarget(
        shouldStartDragAndDrop = { event ->
            val desc = event.toAndroidDragEvent().clipDescription
            currentEnabled && !currentLocked && (desc?.mimeTypeCount ?: 0) > 0
        },
        target = callback,
    )
}

private tailrec fun Context.findHostingActivity(): Activity? = when (this) {
    is Activity -> this
    is ContextWrapper -> baseContext.findHostingActivity()
    else -> null
}
