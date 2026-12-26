package com.shifamily.pocketagent

import android.content.Intent
import android.os.Bundle
import android.view.WindowManager
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.appcompat.app.AppCompatActivity
import androidx.compose.runtime.mutableStateOf
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import com.shifamily.pocketagent.core.AppLockPolicy
import com.shifamily.pocketagent.core.PocketAgentDeepLink
import com.shifamily.pocketagent.ui.screens.RootShellScreen
import com.shifamily.pocketagent.ui.theme.PocketAgentTheme
import com.shifamily.pocketagent.webview.PocketWebViewController
import kotlinx.coroutines.launch

/**
 * Single-activity universal shell for Android Phones, Foldables, and Tablets.
 *
 * Extends [AppCompatActivity] (`FragmentActivity`) so `BiometricPrompt` works reliably.
 * Applies `WindowManager.LayoutParams.FLAG_SECURE` whenever App Lock is active (and
 * proactively on user-leave when App Lock is enabled) so screenshots and Recents thumbnails
 * never leak session content.
 */
class MainActivity : AppCompatActivity() {

    private val pendingDeepLink = mutableStateOf<PocketAgentDeepLink?>(null)
    private var webViewController: PocketWebViewController? = null

    private val app: PocketAgentApplication
        get() = application as PocketAgentApplication

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)

        applyFlagSecure(app.appLockManager.uiState.value.shouldSetFlagSecure)
        handleIncomingIntent(intent)

        lifecycleScope.launch {
            repeatOnLifecycle(Lifecycle.State.STARTED) {
                app.appLockManager.uiState.collect { state ->
                    applyFlagSecure(state.shouldSetFlagSecure)
                }
            }
        }

        setContent {
            PocketAgentTheme {
                RootShellScreen(
                    activity = this,
                    store = app.serverStore,
                    appLockManager = app.appLockManager,
                    incomingDeepLink = pendingDeepLink.value,
                    onDeepLinkConsumed = { pendingDeepLink.value = null },
                    onControllerReady = { controller -> webViewController = controller },
                )
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIncomingIntent(intent)
    }

    override fun onResume() {
        super.onResume()
        app.appLockManager.refreshAvailability()
        applyFlagSecure(app.appLockManager.uiState.value.shouldSetFlagSecure)
        webViewController?.onResume()
    }

    override fun onUserLeaveHint() {
        super.onUserLeaveHint()
        // Protect the OS Recents snapshot captured right as the user leaves when App Lock is enabled.
        if (AppLockPolicy.shouldLockOnBackground(app.appLockManager.isEnabled)) {
            applyFlagSecure(true)
        }
    }

    override fun onPause() {
        webViewController?.onPause()
        super.onPause()
    }

    override fun onStop() {
        webViewController?.flushCookies()
        super.onStop()
    }

    private fun handleIncomingIntent(intent: Intent?) {
        val dataUri = intent?.dataString ?: return
        val parsed = PocketAgentDeepLink.parse(dataUri) ?: return
        pendingDeepLink.value = parsed
    }

    private fun applyFlagSecure(secure: Boolean) {
        if (secure) {
            window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        } else {
            window.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
        }
    }
}
