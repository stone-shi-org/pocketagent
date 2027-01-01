package com.shifamily.pocketagent.ui.chrome

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Block
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.shifamily.pocketagent.core.HostColorBadgeInfo
import com.shifamily.pocketagent.core.HostColorTag
import com.shifamily.pocketagent.ui.theme.LocalPocketColors

/** Resolves a Compose [Color] for [HostColorTag] tuned for light or dark surfaces. */
fun HostColorTag.composeColor(isDarkSurface: Boolean = false): Color =
    Color(if (isDarkSurface) darkSurfaceArgb else lightArgb)

/**
 * High-contrast per-server / per-Hub-host safety color badge pill (`PA-410`, mirroring iOS `PA-397`).
 *
 * Shown on top bars, approval banners/cards, floating Bubbles, and terminal bars so operators
 * never approve a command on the wrong host (e.g., Red = Production, Green = Staging, Blue = Dev).
 */
@Composable
fun HostColorBadgePill(
    badge: HostColorBadgeInfo,
    isDarkSurface: Boolean = LocalPocketColors.current.isDark,
    compact: Boolean = false,
    modifier: Modifier = Modifier,
) {
    val accent = badge.tag.composeColor(isDarkSurface = isDarkSurface)
    val fill = accent.copy(alpha = if (isDarkSurface) 0.24f else 0.14f)
    val stroke = accent.copy(alpha = if (isDarkSurface) 0.52f else 0.38f)

    Surface(
        shape = CircleShape,
        color = fill,
        border = BorderStroke(0.75.dp, stroke),
        modifier = modifier
            .testTag("hostColorBadge.${badge.tag.wireValue}")
            .semantics {
                contentDescription = "${badge.tag.accessibilityLabel}: ${badge.label}"
            },
    ) {
        Row(
            modifier = Modifier.padding(
                horizontal = if (compact) 6.dp else 8.dp,
                vertical = if (compact) 2.dp else 3.dp,
            ),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(if (compact) 4.dp else 5.dp),
        ) {
            Box(
                modifier = Modifier
                    .size(if (compact) 6.dp else 7.dp)
                    .background(accent, CircleShape),
            )
            Text(
                text = badge.label,
                fontSize = if (compact) 10.sp else 11.sp,
                fontWeight = FontWeight.SemiBold,
                color = accent,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

/**
 * Inline selector for choosing an optional [HostColorTag] (None, Blue, Green, Amber, Red, Purple, Slate)
 * in `ServerOnboardingScreen` (Add/Edit Server) and Hub host settings.
 */
@Composable
fun HostColorTagPicker(
    selection: HostColorTag?,
    onSelect: (HostColorTag?) -> Unit,
    title: String = "Safety Color Tag (optional)",
    subtitle: String = "Shown on top bars, approvals, Bubbles, and terminals to distinguish hosts (e.g., Red for Prod, Green for Staging).",
    modifier: Modifier = Modifier,
) {
    Column(
        modifier = modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(
            text = title,
            style = MaterialTheme.typography.labelLarge,
            fontWeight = FontWeight.SemiBold,
            color = LocalPocketColors.current.Text,
        )
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            // "None" option
            val noneSelected = selection == null
            val colors = LocalPocketColors.current
            Surface(
                shape = RoundedCornerShape(10.dp),
                color = if (noneSelected) colors.Elevated else colors.Background,
                border = BorderStroke(
                    width = if (noneSelected) 1.5.dp else 1.dp,
                    color = if (noneSelected) colors.Accent else colors.BorderStrong,
                ),
                modifier = Modifier
                    .clip(RoundedCornerShape(10.dp))
                    .clickable(role = Role.RadioButton) { onSelect(null) }
                    .testTag("hostColorPicker.none")
                    .semantics {
                        selected = noneSelected
                        contentDescription = "No safety color tag"
                    },
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 10.dp, vertical = 7.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Block,
                        contentDescription = null,
                        tint = if (noneSelected) colors.Accent else colors.TextDim,
                        modifier = Modifier.size(14.dp),
                    )
                    Text(
                        text = "None",
                        style = MaterialTheme.typography.labelMedium,
                        fontWeight = if (noneSelected) FontWeight.SemiBold else FontWeight.Medium,
                        color = if (noneSelected) colors.Accent else colors.Text,
                    )
                }
            }

            for (tag in HostColorTag.entries) {
                val isSelected = selection == tag
                val accent = tag.composeColor(isDarkSurface = colors.isDark)
                Surface(
                    shape = RoundedCornerShape(10.dp),
                    color = if (isSelected) accent.copy(alpha = 0.16f) else colors.Background,
                    border = BorderStroke(
                        width = if (isSelected) 1.5.dp else 1.dp,
                        color = if (isSelected) accent else colors.BorderStrong,
                    ),
                    modifier = Modifier
                        .clip(RoundedCornerShape(10.dp))
                        .clickable(role = Role.RadioButton) { onSelect(tag) }
                        .testTag("hostColorPicker.${tag.wireValue}")
                        .semantics {
                            selected = isSelected
                            contentDescription = tag.accessibilityLabel
                        },
                ) {
                    Row(
                        modifier = Modifier.padding(horizontal = 10.dp, vertical = 7.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Box(
                            modifier = Modifier
                                .size(14.dp)
                                .background(accent, CircleShape)
                                .then(
                                    if (isSelected) {
                                        Modifier.border(1.5.dp, Color.White, CircleShape)
                                    } else {
                                        Modifier
                                    },
                                ),
                            contentAlignment = Alignment.Center,
                        ) {
                            if (isSelected) {
                                Icon(
                                    imageVector = Icons.Rounded.Check,
                                    contentDescription = null,
                                    tint = Color.White,
                                    modifier = Modifier.size(10.dp),
                                )
                            }
                        }
                        Text(
                            text = tag.displayName,
                            style = MaterialTheme.typography.labelMedium,
                            fontWeight = if (isSelected) FontWeight.SemiBold else FontWeight.Medium,
                            color = if (isSelected) accent else colors.Text,
                        )
                    }
                }
            }
        }
        if (subtitle.isNotBlank()) {
            Text(
                text = subtitle,
                style = MaterialTheme.typography.bodySmall,
                color = LocalPocketColors.current.TextDim,
            )
        }
    }
}

/**
 * Compact dialog for assigning or clearing a per-Hub-host [HostColorTag] override.
 */
@Composable
fun HostColorTagPickerDialog(
    hostLabel: String,
    currentTag: HostColorTag?,
    serverFallbackTag: HostColorTag?,
    onSelect: (HostColorTag?) -> Unit,
    onDismiss: () -> Unit,
) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = {
            Text(
                text = "Host Safety Color",
                style = MaterialTheme.typography.titleMedium,
                fontWeight = FontWeight.SemiBold,
            )
        },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text(
                    text = buildString {
                        append("Assign a color tag for \"$hostLabel\".")
                        if (serverFallbackTag != null) {
                            append(" Choosing None inherits the server's ${serverFallbackTag.displayName} tag.")
                        }
                    },
                    style = MaterialTheme.typography.bodySmall,
                    color = LocalPocketColors.current.TextDim,
                )
                HostColorTagPicker(
                    selection = currentTag,
                    onSelect = { chosen ->
                        onSelect(chosen)
                        onDismiss()
                    },
                    title = "Color Tag",
                    subtitle = "",
                )
            }
        },
        confirmButton = {
            TextButton(onClick = onDismiss) {
                Text("Close")
            }
        },
    )
}
