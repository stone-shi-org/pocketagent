package com.shifamily.pocketagent.wear.ui

import android.net.Uri
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.graphics.Color
import androidx.navigation.NavType
import androidx.navigation.navArgument
import androidx.wear.compose.material.Colors
import androidx.wear.compose.material.MaterialTheme
import androidx.wear.compose.navigation.SwipeDismissableNavHost
import androidx.wear.compose.navigation.composable
import androidx.wear.compose.navigation.rememberSwipeDismissableNavController
import com.shifamily.pocketagent.wear.PocketAgentWearApplication
import com.shifamily.pocketagent.wear.datalayer.WatchSessionManager

/**
 * Pure Compose for Wear OS 4 companion activity (zero WebView, zero credentials).
 *
 * Navigation routes:
 * - `status` -> [WatchStatusScreen]
 * - `approval/{approvalId}` -> [WatchApprovalDetailScreen] (explicit Allow / Deny confirmation)
 * - `voice` -> [WatchVoiceCaptureScreen] (bounded wrist dictation -> phone OfflineCaptureQueueStore)
 */
class WatchMainActivity : ComponentActivity() {

    private val sessionManager: WatchSessionManager
        get() = (application as PocketAgentWearApplication).sessionManager

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContent {
            PocketAgentWearTheme {
                PocketAgentWearNavApp(sessionManager = sessionManager)
            }
        }
    }

    override fun onResume() {
        super.onResume()
        sessionManager.requestRefresh()
    }
}

private val WearDarkColors = Colors(
    primary = Color(0xFF60A5FA),
    primaryVariant = Color(0xFF3B82F6),
    secondary = Color(0xFFF59E0B),
    secondaryVariant = Color(0xFFD97706),
    error = Color(0xFFEF4444),
    onPrimary = Color(0xFF0B0E13),
    onSecondary = Color(0xFF0B0E13),
    onError = Color(0xFFFFFFFF),
    background = Color(0xFF000000),
    surface = Color(0xFF18181B),
    onBackground = Color(0xFFFFFFFF),
    onSurface = Color(0xFFF4F4F5),
    onSurfaceVariant = Color(0xFFA1A1AA),
)

@Composable
fun PocketAgentWearTheme(content: @Composable () -> Unit) {
    MaterialTheme(
        colors = WearDarkColors,
        content = content,
    )
}

@Composable
private fun PocketAgentWearNavApp(sessionManager: WatchSessionManager) {
    val navController = rememberSwipeDismissableNavController()
    val companionState by sessionManager.state.collectAsState()
    val isRefreshing by sessionManager.isRefreshing.collectAsState()
    val isSendingVoiceNote by sessionManager.isSendingVoiceNote.collectAsState()

    SwipeDismissableNavHost(
        navController = navController,
        startDestination = ROUTE_STATUS,
    ) {
        composable(ROUTE_STATUS) {
            WatchStatusScreen(
                state = companionState,
                isRefreshing = isRefreshing,
                onOpenVoiceCapture = {
                    navController.navigate(ROUTE_VOICE)
                },
                onOpenApproval = { approvalId ->
                    navController.navigate("approval/${Uri.encode(approvalId)}")
                },
                onRefresh = {
                    sessionManager.requestRefresh()
                },
            )
        }

        composable(
            route = ROUTE_APPROVAL_DETAIL,
            arguments = listOf(navArgument(ARG_APPROVAL_ID) { type = NavType.StringType }),
        ) { backStackEntry ->
            val encodedId = backStackEntry.arguments?.getString(ARG_APPROVAL_ID).orEmpty()
            val approvalId = Uri.decode(encodedId)
            val card = companionState.summary.pendingApprovals.firstOrNull { it.approvalId == approvalId }
            WatchApprovalDetailScreen(
                approvalId = approvalId,
                card = card,
                state = companionState,
                onSubmitDecision = { id, decision ->
                    sessionManager.submitApprovalDecision(id, decision)
                },
            )
        }

        composable(ROUTE_VOICE) {
            WatchVoiceCaptureScreen(
                state = companionState,
                isSending = isSendingVoiceNote,
                onSendNote = { text, destination ->
                    sessionManager.sendVoiceCapture(text, destination)
                },
            )
        }
    }
}

private const val ROUTE_STATUS = "status"
private const val ROUTE_VOICE = "voice"
private const val ARG_APPROVAL_ID = "approvalId"
private const val ROUTE_APPROVAL_DETAIL = "approval/{$ARG_APPROVAL_ID}"
