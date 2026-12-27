package com.shifamily.pocketagent.security

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.webkit.WebChromeClient
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContract
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import com.shifamily.pocketagent.PocketAgentApplication
import com.shifamily.pocketagent.core.ExpectedExternalActivityKind

/**
 * Wrapper around an ActivityResultLauncher that automatically acquires and consumes a
 * single-use, time-limited [ExpectedExternalActivityKind] App Lock lease around the launch.
 */
@Stable
class AppLockAwareActivityLauncher<I>(
    private val kind: ExpectedExternalActivityKind,
    private val appLockManager: AppLockManager?,
    private val setPendingToken: (String?) -> Unit,
    private val invokeLaunch: (I) -> Unit,
) {
    /**
     * Launches the contract input. Returns `false` (without launching) if App Lock is already
     * engaged or if launching throws (always cleaning up the single-use lease on failure).
     */
    fun launch(input: I): Boolean {
        if (appLockManager?.isLocked == true) return false
        val token = appLockManager?.beginExpectedExternalActivity(kind)
        setPendingToken(token)
        return try {
            invokeLaunch(input)
            true
        } catch (_: Throwable) {
            setPendingToken(null)
            appLockManager?.consumeExpectedExternalActivity(token)
            false
        }
    }
}

/**
 * Remembers an ActivityResult launcher wired into [PocketAgentApplication.appLockManager]'s
 * single-use, time-limited expected-external-activity lease.
 */
@Composable
fun <I, O> rememberAppLockAwareLauncherForActivityResult(
    kind: ExpectedExternalActivityKind,
    contract: ActivityResultContract<I, O>,
    onResult: (O) -> Unit,
): AppLockAwareActivityLauncher<I> {
    val context = LocalContext.current
    val appLockManager = remember(context) {
        (context.applicationContext as? PocketAgentApplication)?.appLockManager
    }
    val latestOnResult by rememberUpdatedState(onResult)
    var pendingToken by remember { mutableStateOf<String?>(null) }

    val innerLauncher = rememberLauncherForActivityResult(contract = contract) { result ->
        val token = pendingToken
        pendingToken = null
        appLockManager?.consumeExpectedExternalActivity(token)
        latestOnResult(result)
    }

    DisposableEffect(appLockManager) {
        onDispose {
            val token = pendingToken
            pendingToken = null
            if (token != null) {
                appLockManager?.consumeExpectedExternalActivity(token)
            }
        }
    }

    return remember(kind, appLockManager, innerLauncher) {
        AppLockAwareActivityLauncher(
            kind = kind,
            appLockManager = appLockManager,
            setPendingToken = { pendingToken = it },
            invokeLaunch = { input -> innerLauncher.launch(input) },
        )
    }
}

/**
 * Activity-scoped launcher bridging Chromium `WebChromeClient.onShowFileChooser` with
 * single-use App Lock survival and multi-select URI parsing.
 */
@Stable
class WebViewFileChooserLauncher(
    private val launchIntent: (Intent, (Array<Uri>?) -> Unit) -> Boolean,
) {
    fun launch(intent: Intent, onResult: (Array<Uri>?) -> Unit): Boolean =
        launchIntent(intent, onResult)
}

@Composable
fun rememberWebViewFileChooserLauncher(
    isLockedProvider: () -> Boolean,
): WebViewFileChooserLauncher {
    val latestIsLocked by rememberUpdatedState(isLockedProvider)
    var pendingCallback by remember { mutableStateOf<((Array<Uri>?) -> Unit)?>(null) }

    val launcher = rememberAppLockAwareLauncherForActivityResult(
        kind = ExpectedExternalActivityKind.WEB_FILE_CHOOSER,
        contract = ActivityResultContracts.StartActivityForResult(),
    ) { activityResult ->
        val callback = pendingCallback
        pendingCallback = null
        if (callback == null) return@rememberAppLockAwareLauncherForActivityResult
        if (latestIsLocked()) {
            callback(null)
            return@rememberAppLockAwareLauncherForActivityResult
        }
        val uris = parseFileChooserActivityResult(activityResult.resultCode, activityResult.data)
        callback(uris)
    }

    DisposableEffect(Unit) {
        onDispose {
            val callback = pendingCallback
            pendingCallback = null
            callback?.invoke(null)
        }
    }

    return remember(launcher) {
        WebViewFileChooserLauncher { intent, onResult ->
            pendingCallback?.invoke(null)
            pendingCallback = onResult
            val started = launcher.launch(intent)
            if (!started) {
                pendingCallback = null
                onResult(null)
            }
            started
        }
    }
}

/**
 * Activity-scoped launcher bridging Chromium `WebChromeClient.onPermissionRequest` to
 * Android runtime permissions (`RECORD_AUDIO`, `CAMERA`) with single-use App Lock survival.
 */
@Stable
class WebViewMediaPermissionLauncher(
    private val launchRequest: (Array<String>, (Map<String, Boolean>) -> Unit) -> Boolean,
) {
    fun request(permissions: Array<String>, onResult: (Map<String, Boolean>) -> Unit): Boolean =
        launchRequest(permissions, onResult)
}

@Composable
fun rememberWebViewMediaPermissionLauncher(): WebViewMediaPermissionLauncher {
    var pendingCallback by remember { mutableStateOf<((Map<String, Boolean>) -> Unit)?>(null) }

    val launcher = rememberAppLockAwareLauncherForActivityResult(
        kind = ExpectedExternalActivityKind.WEB_PERMISSION_PROMPT,
        contract = ActivityResultContracts.RequestMultiplePermissions(),
    ) { results ->
        val callback = pendingCallback
        pendingCallback = null
        callback?.invoke(results)
    }

    DisposableEffect(Unit) {
        onDispose {
            val callback = pendingCallback
            pendingCallback = null
            callback?.invoke(emptyMap())
        }
    }

    return remember(launcher) {
        WebViewMediaPermissionLauncher { permissions, onResult ->
            pendingCallback?.invoke(emptyMap())
            pendingCallback = onResult
            val started = launcher.launch(permissions)
            if (!started) {
                pendingCallback = null
                onResult(emptyMap())
            }
            started
        }
    }
}

/** Extracts single- or multi-select content URIs from a file chooser `ActivityResult`. */
internal fun parseFileChooserActivityResult(resultCode: Int, data: Intent?): Array<Uri>? {
    if (resultCode != Activity.RESULT_OK || data == null) return null
    val clipData = data.clipData
    if (clipData != null && clipData.itemCount > 0) {
        val list = ArrayList<Uri>(clipData.itemCount)
        for (i in 0 until clipData.itemCount) {
            clipData.getItemAt(i)?.uri?.let { list.add(it) }
        }
        return if (list.isEmpty()) null else list.toTypedArray()
    }
    val single = data.data
    if (single != null) {
        return arrayOf(single)
    }
    return WebChromeClient.FileChooserParams.parseResult(resultCode, data)
        ?.takeIf { it.isNotEmpty() }
}
