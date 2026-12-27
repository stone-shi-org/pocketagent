package com.shifamily.pocketagent.ui.handoff

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.ContentCopy
import androidx.compose.material.icons.rounded.QrCode2
import androidx.compose.material.icons.rounded.VerifiedUser
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.shifamily.pocketagent.core.HostColorBadgeInfo
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.QRCodeMatrix
import com.shifamily.pocketagent.core.RouteHandoffQRPayload
import com.shifamily.pocketagent.ui.chrome.HostColorBadgePill
import com.shifamily.pocketagent.ui.theme.PocketColors
import kotlinx.coroutines.delay
import kotlin.math.floor

/**
 * Cross-device zero-secret Route Handoff QR modal dialog (`PA-410`, wire-compatible with iOS `PA-397`).
 *
 * Renders a crisp scannable `pocketagent://handoff?url=<origin>&route=<#/...>` QR code using
 * pure-Kotlin [QRCodeMatrix] so operators can hand off their active chat, terminal, diff, or
 * server view seamlessly across Android, iPhone, iPad, and Mac.
 *
 * Security invariants:
 * - Zero secrets encoded (origin + opaque `#/...` route only; no cookies, tokens, or prompts).
 * - Immediately dismisses whenever [isLocked] becomes `true`.
 */
@Composable
fun RouteHandoffQRDialog(
    payload: RouteHandoffQRPayload,
    serverName: String,
    colorBadge: HostColorBadgeInfo? = null,
    isLocked: Boolean,
    onHaptic: (NativeHapticStyle) -> Unit = {},
    onDismiss: () -> Unit,
) {
    LaunchedEffect(isLocked) {
        if (isLocked) {
            onDismiss()
        }
    }
    if (isLocked) return

    val context = LocalContext.current
    var copied by remember(payload.uriString) { mutableStateOf(false) }
    val qrMatrix = remember(payload.uriString) {
        try {
            QRCodeMatrix.encode(payload.uriString)
        } catch (_: Exception) {
            null
        }
    }

    LaunchedEffect(copied) {
        if (copied) {
            delay(1_800L)
            copied = false
        }
    }

    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false),
    ) {
        Surface(
            shape = RoundedCornerShape(22.dp),
            color = PocketColors.Background,
            contentColor = PocketColors.Text,
            border = BorderStroke(1.dp, PocketColors.Border),
            shadowElevation = 10.dp,
            modifier = Modifier
                .padding(horizontal = 20.dp, vertical = 24.dp)
                .widthIn(max = 420.dp)
                .fillMaxWidth()
                .testTag("routeHandoffQr.dialog"),
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState())
                    .padding(18.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                // Header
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
                            imageVector = Icons.Rounded.QrCode2,
                            contentDescription = null,
                            tint = PocketColors.Accent,
                            modifier = Modifier.size(22.dp),
                        )
                        Column(modifier = Modifier.weight(1f)) {
                            Text(
                                text = "Share View as QR",
                                style = MaterialTheme.typography.titleMedium,
                                fontWeight = FontWeight.SemiBold,
                                color = PocketColors.Text,
                            )
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Text(
                                    text = serverName,
                                    style = MaterialTheme.typography.labelSmall,
                                    color = PocketColors.TextDim,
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
                        }
                    }
                    IconButton(
                        onClick = onDismiss,
                        modifier = Modifier.testTag("routeHandoffQr.closeButton"),
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Close,
                            contentDescription = "Close QR handoff",
                            tint = PocketColors.TextDim,
                        )
                    }
                }

                // Zero-secrets trust pill
                Surface(
                    shape = CircleShape,
                    color = PocketColors.Ok.copy(alpha = 0.12f),
                    border = BorderStroke(0.75.dp, PocketColors.Ok.copy(alpha = 0.35f)),
                    modifier = Modifier.testTag("routeHandoffQr.zeroSecretsBadge"),
                ) {
                    Row(
                        modifier = Modifier.padding(horizontal = 10.dp, vertical = 5.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.VerifiedUser,
                            contentDescription = null,
                            tint = PocketColors.Ok,
                            modifier = Modifier.size(14.dp),
                        )
                        Text(
                            text = "Zero secrets encoded · Origin + opaque route only",
                            style = MaterialTheme.typography.labelSmall,
                            fontWeight = FontWeight.SemiBold,
                            color = PocketColors.Ok,
                        )
                    }
                }

                // Crisp QR Canvas on guaranteed high-contrast white card
                if (qrMatrix != null) {
                    Surface(
                        shape = RoundedCornerShape(16.dp),
                        color = Color.White,
                        border = BorderStroke(1.dp, PocketColors.Border),
                        modifier = Modifier
                            .widthIn(max = 260.dp)
                            .fillMaxWidth()
                            .aspectRatio(1f)
                            .testTag("routeHandoffQr.matrix"),
                    ) {
                        QRCodeMatrixCanvas(
                            matrix = qrMatrix,
                            modifier = Modifier
                                .fillMaxWidth()
                                .aspectRatio(1f),
                        )
                    }
                } else {
                    Surface(
                        shape = RoundedCornerShape(14.dp),
                        color = PocketColors.Danger.copy(alpha = 0.08f),
                        border = BorderStroke(1.dp, PocketColors.Danger.copy(alpha = 0.30f)),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text(
                            text = "This route is too long to encode into a QR code. Copy the handoff link instead.",
                            style = MaterialTheme.typography.bodySmall,
                            color = PocketColors.Danger,
                            textAlign = TextAlign.Center,
                            modifier = Modifier.padding(14.dp),
                        )
                    }
                }

                // Metadata card: Server Origin + Opaque Route
                Surface(
                    shape = RoundedCornerShape(12.dp),
                    color = PocketColors.Elevated,
                    border = BorderStroke(1.dp, PocketColors.Border),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(12.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Text(
                            text = "SERVER ORIGIN",
                            style = MaterialTheme.typography.labelSmall,
                            fontWeight = FontWeight.SemiBold,
                            color = PocketColors.TextDim,
                        )
                        Text(
                            text = payload.normalizedOriginString,
                            style = MaterialTheme.typography.bodySmall,
                            fontFamily = FontFamily.Monospace,
                            color = PocketColors.Text,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.testTag("routeHandoffQr.originText"),
                        )
                        HorizontalDivider(color = PocketColors.Border)
                        Text(
                            text = "OPAQUE ROUTE",
                            style = MaterialTheme.typography.labelSmall,
                            fontWeight = FontWeight.SemiBold,
                            color = PocketColors.TextDim,
                        )
                        Text(
                            text = payload.hashRoute,
                            style = MaterialTheme.typography.bodySmall,
                            fontFamily = FontFamily.Monospace,
                            color = PocketColors.Text,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.testTag("routeHandoffQr.routeText"),
                        )
                    }
                }

                Text(
                    text = "Scan with the Camera app on another Android phone/tablet, iPhone, iPad, or Mac to jump straight to this view using that device's own sign-in session.",
                    style = MaterialTheme.typography.bodySmall,
                    color = PocketColors.TextDim,
                    textAlign = TextAlign.Center,
                )

                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    OutlinedButton(
                        onClick = {
                            val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                            cm?.setPrimaryClip(
                                ClipData.newPlainText("PocketAgent Route Handoff", payload.uriString),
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
                            .testTag("routeHandoffQr.copyButton"),
                    ) {
                        Icon(
                            imageVector = if (copied) Icons.Rounded.Check else Icons.Rounded.ContentCopy,
                            contentDescription = null,
                            tint = if (copied) PocketColors.Ok else PocketColors.Text,
                            modifier = Modifier.size(16.dp),
                        )
                        Spacer(modifier = Modifier.width(6.dp))
                        Text(
                            text = if (copied) "Copied Link" else "Copy Link",
                            color = if (copied) PocketColors.Ok else PocketColors.Text,
                            fontWeight = FontWeight.Medium,
                        )
                    }

                    OutlinedButton(
                        onClick = onDismiss,
                        shape = RoundedCornerShape(10.dp),
                        border = BorderStroke(1.dp, PocketColors.Accent),
                        modifier = Modifier
                            .height(42.dp)
                            .testTag("routeHandoffQr.doneButton"),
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
    }
}

@Composable
private fun QRCodeMatrixCanvas(
    matrix: QRCodeMatrix,
    modifier: Modifier = Modifier,
    quietZoneModules: Int = 4,
) {
    Canvas(
        modifier = modifier.background(Color.White),
    ) {
        val totalModules = matrix.size + quietZoneModules * 2
        if (totalModules <= 0) return@Canvas
        val minSide = minOf(size.width, size.height)
        val cellPx = floor(minSide / totalModules).coerceAtLeast(1f)
        val qrTotalPx = cellPx * totalModules
        val offsetX = floor((size.width - qrTotalPx) / 2f)
        val offsetY = floor((size.height - qrTotalPx) / 2f)

        drawRect(color = Color.White, topLeft = Offset.Zero, size = size)

        for (y in 0 until matrix.size) {
            for (x in 0 until matrix.size) {
                if (matrix.isDark(x, y)) {
                    drawRect(
                        color = Color.Black,
                        topLeft = Offset(
                            x = offsetX + (x + quietZoneModules) * cellPx,
                            y = offsetY + (y + quietZoneModules) * cellPx,
                        ),
                        size = Size(cellPx, cellPx),
                    )
                }
            }
        }
    }
}
