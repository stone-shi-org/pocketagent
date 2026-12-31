package com.shifamily.pocketagent.ui.screens

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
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
import androidx.compose.material.icons.rounded.AddCircleOutline
import androidx.compose.material.icons.rounded.Book
import androidx.compose.material.icons.rounded.Dns
import androidx.compose.material.icons.rounded.GppMaybe
import androidx.compose.material.icons.rounded.Info
import androidx.compose.material.icons.rounded.Radar
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.Schedule
import androidx.compose.material.icons.rounded.Settings
import androidx.compose.material.icons.rounded.WarningAmber
import androidx.compose.material.icons.rounded.WifiOff
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import com.shifamily.pocketagent.core.HealthProbeErrorKind
import com.shifamily.pocketagent.core.HealthProbeFailure
import com.shifamily.pocketagent.ui.theme.PocketColors

/** Friendly offline, unreachable, or TLS error overlay with Retry & Switch Server actions. */
@Composable
fun ConnectionBanner(
    failure: HealthProbeFailure,
    serverName: String,
    serverUrl: String,
    onRetry: () -> Unit,
    onSwitchServer: () -> Unit,
    onRequestLocalNetworkPermission: (() -> Unit)? = null,
    onOpenAppSettings: (() -> Unit)? = null,
    onQuickCapture: (() -> Unit)? = null,
    onOpenOfflineReader: (() -> Unit)? = null,
    offlineNotesCount: Int = 0,
    modifier: Modifier = Modifier,
) {
    val icon = when (failure.kind) {
        HealthProbeErrorKind.Offline -> Icons.Rounded.WifiOff
        HealthProbeErrorKind.LocalNetworkPermission -> Icons.Rounded.Radar
        HealthProbeErrorKind.TlsError,
        HealthProbeErrorKind.CrossOriginRedirect,
        -> Icons.Rounded.GppMaybe

        HealthProbeErrorKind.Timeout -> Icons.Rounded.Schedule
        else -> Icons.Rounded.WarningAmber
    }
    val iconTint = when (failure.kind) {
        HealthProbeErrorKind.TlsError,
        HealthProbeErrorKind.CrossOriginRedirect,
        is HealthProbeErrorKind.HttpStatus,
        -> PocketColors.Danger

        HealthProbeErrorKind.LocalNetworkPermission -> PocketColors.Accent
        else -> PocketColors.Warn
    }

    Box(
        modifier = modifier
            .fillMaxSize()
            .background(PocketColors.Elevated)
            .testTag("connection.banner"),
        contentAlignment = Alignment.Center,
    ) {
        Column(
            modifier = Modifier
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp, vertical = 32.dp)
                .widthIn(max = 440.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            Surface(
                shape = RoundedCornerShape(18.dp),
                color = PocketColors.Background,
                border = BorderStroke(1.dp, PocketColors.Border),
                shadowElevation = 4.dp,
            ) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(24.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(16.dp),
                ) {
                    Box(
                        modifier = Modifier
                            .size(60.dp)
                            .background(iconTint.copy(alpha = 0.12f), CircleShape),
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(
                            imageVector = icon,
                            contentDescription = null,
                            tint = iconTint,
                            modifier = Modifier.size(28.dp),
                        )
                    }

                    Column(
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Text(
                            text = failure.title,
                            style = MaterialTheme.typography.titleLarge,
                            fontWeight = FontWeight.SemiBold,
                            color = PocketColors.Text,
                            textAlign = TextAlign.Center,
                            modifier = Modifier.testTag("connection.errorTitle"),
                        )
                        Text(
                            text = failure.message,
                            style = MaterialTheme.typography.bodyMedium,
                            color = PocketColors.TextDim,
                            textAlign = TextAlign.Center,
                        )
                    }

                    Surface(
                        modifier = Modifier.fillMaxWidth(),
                        shape = RoundedCornerShape(10.dp),
                        color = PocketColors.Elevated,
                        border = BorderStroke(1.dp, PocketColors.Border),
                    ) {
                        Column(
                            modifier = Modifier.padding(12.dp),
                            verticalArrangement = Arrangement.spacedBy(2.dp),
                        ) {
                            Text(
                                text = serverName,
                                style = MaterialTheme.typography.labelLarge,
                                fontWeight = FontWeight.SemiBold,
                                color = PocketColors.Text,
                            )
                            Text(
                                text = serverUrl,
                                style = MaterialTheme.typography.bodySmall,
                                fontFamily = FontFamily.Monospace,
                                color = PocketColors.TextDim,
                            )
                        }
                    }

                    val guidance = failure.guidance
                    if (!guidance.isNullOrBlank()) {
                        Surface(
                            modifier = Modifier.fillMaxWidth(),
                            shape = RoundedCornerShape(10.dp),
                            color = PocketColors.Warn.copy(alpha = 0.08f),
                        ) {
                            Row(
                                modifier = Modifier.padding(12.dp),
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                                verticalAlignment = Alignment.Top,
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.Info,
                                    contentDescription = null,
                                    tint = PocketColors.Warn,
                                    modifier = Modifier.size(18.dp),
                                )
                                Text(
                                    text = guidance,
                                    style = MaterialTheme.typography.bodySmall,
                                    color = PocketColors.Text,
                                )
                            }
                        }
                    }

                    Column(
                        modifier = Modifier.fillMaxWidth(),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        if (onRequestLocalNetworkPermission != null) {
                            Button(
                                onClick = onRequestLocalNetworkPermission,
                                shape = RoundedCornerShape(12.dp),
                                colors = ButtonDefaults.buttonColors(
                                    containerColor = PocketColors.Accent,
                                    contentColor = PocketColors.OnAccent,
                                ),
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .height(48.dp)
                                    .testTag("connection.allowLocalNetworkButton"),
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.Radar,
                                    contentDescription = null,
                                    modifier = Modifier.size(18.dp),
                                )
                                Spacer(modifier = Modifier.width(8.dp))
                                Text("Allow Local Network Access", fontWeight = FontWeight.SemiBold)
                            }
                        }

                        if (onOpenAppSettings != null &&
                            failure.kind == HealthProbeErrorKind.LocalNetworkPermission
                        ) {
                            OutlinedButton(
                                onClick = onOpenAppSettings,
                                shape = RoundedCornerShape(12.dp),
                                border = BorderStroke(1.dp, PocketColors.BorderStrong),
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .height(48.dp)
                                    .testTag("connection.openAppSettingsButton"),
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.Settings,
                                    contentDescription = null,
                                    tint = PocketColors.Text,
                                    modifier = Modifier.size(18.dp),
                                )
                                Spacer(modifier = Modifier.width(8.dp))
                                Text("Open App Settings", color = PocketColors.Text, fontWeight = FontWeight.Medium)
                            }
                        }

                        Button(
                            onClick = onRetry,
                            shape = RoundedCornerShape(12.dp),
                            colors = ButtonDefaults.buttonColors(
                                containerColor = if (onRequestLocalNetworkPermission == null) {
                                    PocketColors.Accent
                                } else {
                                    PocketColors.Elevated
                                },
                                contentColor = if (onRequestLocalNetworkPermission == null) {
                                    PocketColors.OnAccent
                                } else {
                                    PocketColors.Text
                                },
                            ),
                            modifier = Modifier
                                .fillMaxWidth()
                                .height(48.dp)
                                .testTag("connection.retryButton"),
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.Refresh,
                                contentDescription = null,
                                modifier = Modifier.size(18.dp),
                            )
                            Spacer(modifier = Modifier.width(8.dp))
                            Text("Retry", fontWeight = FontWeight.SemiBold)
                        }

                        if (onOpenOfflineReader != null) {
                            OutlinedButton(
                                onClick = onOpenOfflineReader,
                                shape = RoundedCornerShape(12.dp),
                                border = BorderStroke(1.dp, PocketColors.Accent.copy(alpha = 0.55f)),
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .height(48.dp)
                                    .testTag("connection.offlineReaderButton"),
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.Book,
                                    contentDescription = null,
                                    tint = PocketColors.Accent,
                                    modifier = Modifier.size(18.dp),
                                )
                                Spacer(modifier = Modifier.width(8.dp))
                                Text(
                                    text = if (offlineNotesCount > 0) {
                                        "Open Offline Reader ($offlineNotesCount)"
                                    } else {
                                        "Open Offline Reader"
                                    },
                                    color = PocketColors.Accent,
                                    fontWeight = FontWeight.SemiBold,
                                )
                            }
                        }

                        if (onQuickCapture != null) {
                            OutlinedButton(
                                onClick = onQuickCapture,
                                shape = RoundedCornerShape(12.dp),
                                border = BorderStroke(1.dp, PocketColors.Accent.copy(alpha = 0.55f)),
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .height(48.dp)
                                    .testTag("connection.quickCaptureButton"),
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.AddCircleOutline,
                                    contentDescription = null,
                                    tint = PocketColors.Accent,
                                    modifier = Modifier.size(18.dp),
                                )
                                Spacer(modifier = Modifier.width(8.dp))
                                Text(
                                    text = "Quick Capture (Offline)",
                                    color = PocketColors.Accent,
                                    fontWeight = FontWeight.SemiBold,
                                )
                            }
                        }

                        OutlinedButton(
                            onClick = onSwitchServer,
                            shape = RoundedCornerShape(12.dp),
                            border = BorderStroke(1.dp, PocketColors.BorderStrong),
                            modifier = Modifier
                                .fillMaxWidth()
                                .height(48.dp)
                                .testTag("connection.switchServerButton"),
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.Dns,
                                contentDescription = null,
                                tint = PocketColors.Text,
                                modifier = Modifier.size(18.dp),
                            )
                            Spacer(modifier = Modifier.width(8.dp))
                            Text("Switch Server", color = PocketColors.Text, fontWeight = FontWeight.Medium)
                        }
                    }
                }
            }
        }
    }
}
