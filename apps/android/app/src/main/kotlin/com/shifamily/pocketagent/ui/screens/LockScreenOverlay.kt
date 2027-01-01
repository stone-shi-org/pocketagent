package com.shifamily.pocketagent.ui.screens

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Fingerprint
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.isTraversalGroup
import androidx.compose.ui.semantics.paneTitle
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import com.shifamily.pocketagent.security.AppLockUiState
import com.shifamily.pocketagent.ui.theme.LocalPocketColors
import com.shifamily.pocketagent.ui.theme.PocketAgentBrandMark

/**
 * Full-screen opaque shield shown while opt-in App Lock is active.
 *
 * Absorbs all pointer input and system Back presses; paired with
 * `WindowManager.LayoutParams.FLAG_SECURE` in [com.shifamily.pocketagent.MainActivity]
 * so screenshots and Recents thumbnails never leak content.
 */
@Composable
fun LockScreenOverlay(
    appLockState: AppLockUiState,
    onUnlockClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    // Prevent hardware/gesture Back from dismissing the lock screen.
    BackHandler(enabled = true) { }
    val colors = LocalPocketColors.current

    Box(
        modifier = modifier
            .fillMaxSize()
            .background(colors.Background)
            .clickable(
                interactionSource = remember { MutableInteractionSource() },
                indication = null,
                onClick = {},
            )
            .semantics {
                paneTitle = "PocketAgent Lock Screen"
                isTraversalGroup = true
            }
            .testTag("lock.screen"),
        contentAlignment = Alignment.Center,
    ) {
        Column(
            modifier = Modifier.padding(32.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(18.dp),
        ) {
            PocketAgentBrandMark(size = 68.dp)

            Column(
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Text(
                    text = "PocketAgent is Locked",
                    style = MaterialTheme.typography.headlineSmall,
                    fontWeight = FontWeight.SemiBold,
                    color = colors.Text,
                    textAlign = TextAlign.Center,
                )
                Text(
                    text = "Authenticate to view your servers and sessions.",
                    style = MaterialTheme.typography.bodyMedium,
                    color = colors.TextDim,
                    textAlign = TextAlign.Center,
                )
            }

            if (!appLockState.lastErrorMessage.isNullOrBlank()) {
                Text(
                    text = appLockState.lastErrorMessage,
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.Danger,
                    textAlign = TextAlign.Center,
                    modifier = Modifier
                        .padding(horizontal = 16.dp)
                        .testTag("lock.errorMessage"),
                )
            }

            Button(
                onClick = onUnlockClick,
                enabled = !appLockState.isAuthenticating,
                shape = RoundedCornerShape(12.dp),
                colors = ButtonDefaults.buttonColors(
                    containerColor = colors.Accent,
                    contentColor = colors.OnAccent,
                ),
                modifier = Modifier
                    .height(48.dp)
                    .testTag("lock.unlockButton"),
            ) {
                if (appLockState.isAuthenticating) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(18.dp),
                        strokeWidth = 2.dp,
                        color = colors.OnAccent,
                    )
                } else {
                    Icon(
                        imageVector = Icons.Rounded.Fingerprint,
                        contentDescription = null,
                        modifier = Modifier.size(20.dp),
                    )
                }
                Spacer(modifier = Modifier.width(8.dp))
                Text(
                    text = "Unlock",
                    fontWeight = FontWeight.SemiBold,
                )
            }
        }
    }
}
