package com.shifamily.pocketagent.ui.screens

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.shifamily.pocketagent.cache.WebCacheManager
import com.shifamily.pocketagent.core.BridgeMessage
import com.shifamily.pocketagent.core.DeviceLayoutProfile
import com.shifamily.pocketagent.core.NativeInkCancelReason
import com.shifamily.pocketagent.core.NativeInkRequest
import com.shifamily.pocketagent.core.NativeInkResultPayload
import com.shifamily.pocketagent.core.PocketAgentDeepLink
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.ink.NativeInkSheet
import com.shifamily.pocketagent.ui.theme.PocketColors
import com.shifamily.pocketagent.webview.PocketWebViewController
import com.shifamily.pocketagent.webview.PocketWebViewHost
import com.shifamily.pocketagent.webview.WebShellState

/**
 * Dismissible in-app WebView overlay used on compact phones / closed foldables when
 * `URLRoutingPolicy` classifies a same-origin breakout, `/code/`, or raw artifact URL
 * as `PresentInAppSheet` (preserving Chromium cookies and the main shell underneath).
 */
@Composable
fun InAppWebSheet(
    profile: ServerProfile,
    targetUrl: String,
    layoutProfile: DeviceLayoutProfile,
    webCacheManager: WebCacheManager? = null,
    supportsNativeInk: Boolean = false,
    isLockedProvider: () -> Boolean,
    onDownloadRequest: (url: String, userAgent: String, contentDisposition: String, mimeType: String) -> Unit,
    onBridgeMessage: (BridgeMessage) -> Unit,
    onDeepLink: (PocketAgentDeepLink) -> Unit,
    onDismiss: () -> Unit,
) {
    val context = LocalContext.current
    val sheetState = remember(targetUrl) { WebShellState() }
    val latestSupportsNativeInk by rememberUpdatedState(supportsNativeInk)
    var reloadToken by remember(targetUrl) { mutableIntStateOf(0) }
    var activeInkRequest by remember(targetUrl) { mutableStateOf<NativeInkRequest?>(null) }
    var sheetControllerRef by remember(targetUrl) { mutableStateOf<PocketWebViewController?>(null) }

    val sheetController = remember(profile.id, targetUrl) {
        PocketWebViewController(
            context = context,
            shellState = sheetState,
            isLockedProvider = isLockedProvider,
            webCacheManager = webCacheManager,
            initialUrlOverride = targetUrl,
            onDidFinishLoad = { _, _ -> },
            onBridgeMessage = { message ->
                if (message is BridgeMessage.OpenNativeInkSheet) {
                    val req = message.request
                    when {
                        isLockedProvider() -> {
                            sheetControllerRef?.dispatchNativeInkResult(
                                NativeInkResultPayload.cancelled(req.requestId, NativeInkCancelReason.DISMISSED),
                            )
                        }

                        !latestSupportsNativeInk -> {
                            sheetControllerRef?.dispatchNativeInkResult(
                                NativeInkResultPayload.cancelled(req.requestId, NativeInkCancelReason.UNAVAILABLE),
                            )
                        }

                        activeInkRequest != null -> {
                            sheetControllerRef?.dispatchNativeInkResult(
                                NativeInkResultPayload.cancelled(req.requestId, NativeInkCancelReason.BUSY),
                            )
                        }

                        else -> {
                            activeInkRequest = req
                        }
                    }
                } else {
                    onBridgeMessage(message)
                }
            },
            onDeepLink = onDeepLink,
            onNewWindowUrl = { _ -> },
            onDownloadRequest = onDownloadRequest,
            onVisitedUrl = { _, _ -> },
        )
    }

    DisposableEffect(sheetController) {
        sheetControllerRef = sheetController
        onDispose {
            sheetControllerRef = null
            activeInkRequest = null
            sheetController.destroy()
        }
    }

    BackHandler(enabled = activeInkRequest == null) {
        if (!sheetController.goBackIfPossible()) {
            onDismiss()
        }
    }

    Surface(
        modifier = Modifier
            .fillMaxSize()
            .background(PocketColors.Background)
            .statusBarsPadding()
            .navigationBarsPadding()
            .imePadding()
            .testTag("inAppWebSheet"),
        color = PocketColors.Background,
    ) {
        Column(modifier = Modifier.fillMaxSize()) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(44.dp)
                    .padding(horizontal = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                    modifier = Modifier.weight(1f),
                ) {
                    IconButton(
                        onClick = onDismiss,
                        modifier = Modifier.testTag("inAppWebSheet.closeButton"),
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Close,
                            contentDescription = "Close",
                            tint = PocketColors.Text,
                            modifier = Modifier.size(20.dp),
                        )
                    }
                    Text(
                        text = profile.name,
                        style = MaterialTheme.typography.titleSmall,
                        fontWeight = FontWeight.SemiBold,
                        color = PocketColors.Text,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                IconButton(
                    onClick = { reloadToken += 1 },
                    modifier = Modifier.testTag("inAppWebSheet.reloadButton"),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Refresh,
                        contentDescription = "Reload",
                        tint = PocketColors.TextDim,
                        modifier = Modifier.size(20.dp),
                    )
                }
            }
            HorizontalDivider(color = PocketColors.Border)
            Box(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth(),
            ) {
                PocketWebViewHost(
                    controller = sheetController,
                    profile = profile,
                    layoutProfile = layoutProfile,
                    reloadToken = reloadToken,
                    supportsNativeInk = supportsNativeInk,
                    modifier = Modifier.fillMaxSize(),
                )
                if (sheetState.isLoading) {
                    LinearProgressIndicator(
                        progress = { sheetState.estimatedProgress.coerceIn(0.08f, 1f) },
                        color = PocketColors.Accent,
                        trackColor = Color.Transparent,
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(2.dp)
                            .align(Alignment.TopCenter),
                    )
                }
                val inkRequest = activeInkRequest
                if (inkRequest != null && !isLockedProvider()) {
                    NativeInkSheet(
                        request = inkRequest,
                        onDone = { result ->
                            if (activeInkRequest?.requestId == inkRequest.requestId) {
                                activeInkRequest = null
                                sheetController.dispatchNativeInkResult(result)
                            }
                        },
                        onCancel = { reason ->
                            if (activeInkRequest?.requestId == inkRequest.requestId) {
                                activeInkRequest = null
                                sheetController.dispatchNativeInkResult(
                                    NativeInkResultPayload.cancelled(inkRequest.requestId, reason),
                                )
                            }
                        },
                    )
                }
            }
        }
    }
}
