package com.shifamily.pocketagent.ui.fastpath

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.Language
import androidx.compose.material.icons.rounded.Palette
import androidx.compose.material.icons.rounded.UnfoldMore
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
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
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.shifamily.pocketagent.core.FleetHostItem
import com.shifamily.pocketagent.core.HostColorTagResolver
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.ui.chrome.HostColorBadgePill
import com.shifamily.pocketagent.ui.theme.PocketColors

/**
 * Pinned Hub host switcher bar rendered near the top header of [NativeHomeScreen] (`PA-448`).
 *
 * - Visible whenever unlocked on a Hub deployment (`profile.kind == ServerKind.HUB`) with at least
 *   one host (`hosts.isNotEmpty()`).
 * - Displays online status dot, active host label, safety color badge, running agent count, and
 *   pending approval badge count across sibling hosts.
 * - Preserves >= 48 dp touch targets on both the trigger bar and every dropdown row, and hides /
 *   collapses immediately while App Lock is active.
 */
@Composable
internal fun HomeHostSwitcherBar(
    profile: ServerProfile,
    hosts: List<FleetHostItem>,
    selectedHostId: String?,
    isLocked: Boolean = false,
    onSelect: (String) -> Unit,
    onOpenFullWeb: (String) -> Unit,
    onEditColorTag: ((FleetHostItem) -> Unit)? = null,
    modifier: Modifier = Modifier,
) {
    if (isLocked || hosts.isEmpty()) return

    val activeHost = hosts.firstOrNull { it.id == selectedHostId }
        ?: hosts.firstOrNull { it.isDefault }
        ?: hosts.firstOrNull()
    val otherApprovals = hosts
        .filter { it.id != activeHost?.id }
        .sumOf { it.safePendingApprovalsCount }
    var expanded by remember { mutableStateOf(false) }

    LaunchedEffect(isLocked) {
        if (isLocked) expanded = false
    }

    val accessibilitySummary = buildString {
        append("Active Hub host: ")
        append(activeHost?.label ?: "Select Host")
        if (activeHost != null) {
            append(if (activeHost.online) ", online" else ", offline")
            if (activeHost.safeRunningCount > 0) {
                append(", ${activeHost.safeRunningCount} running")
            }
        }
        if (otherApprovals > 0) {
            append(", $otherApprovals pending approvals on other hosts")
        }
    }

    Box(modifier = modifier.fillMaxWidth()) {
        Surface(
            shape = RoundedCornerShape(12.dp),
            color = PocketColors.Elevated,
            border = BorderStroke(1.dp, PocketColors.Border),
            onClick = { if (!isLocked) expanded = true },
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = 48.dp)
                .testTag("fastpath.home.hostSwitcher")
                .semantics { contentDescription = accessibilitySummary },
        ) {
            Row(
                modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Box(
                    modifier = Modifier
                        .size(8.dp)
                        .background(
                            if (activeHost?.online == true) PocketColors.Ok else PocketColors.TextDim,
                            CircleShape,
                        ),
                )
                Row(
                    modifier = Modifier.weight(1f),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Text(
                        text = activeHost?.label ?: "Select Host",
                        style = MaterialTheme.typography.bodyMedium,
                        fontWeight = FontWeight.SemiBold,
                        color = PocketColors.Text,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false),
                    )
                    val activeBadge = activeHost?.let {
                        HostColorTagResolver.resolveBadge(
                            profile = profile,
                            hostId = it.id,
                            hostLabel = it.label,
                        )
                    }
                    if (activeBadge != null) {
                        HostColorBadgePill(
                            badge = activeBadge,
                            isDarkSurface = false,
                            compact = true,
                        )
                    }
                    val statusHint = when {
                        activeHost == null -> null
                        activeHost.safeRunningCount > 0 -> "· ${activeHost.safeRunningCount} running"
                        !activeHost.online -> "· Offline"
                        else -> null
                    }
                    if (statusHint != null) {
                        Text(
                            text = statusHint,
                            style = MaterialTheme.typography.labelSmall,
                            color = PocketColors.TextDim,
                            maxLines = 1,
                        )
                    }
                }
                if (otherApprovals > 0) {
                    Box(
                        modifier = Modifier
                            .clip(CircleShape)
                            .background(PocketColors.Warn)
                            .padding(horizontal = 6.dp, vertical = 1.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            text = otherApprovals.toString(),
                            style = MaterialTheme.typography.labelSmall,
                            fontWeight = FontWeight.Bold,
                            color = Color.White,
                        )
                    }
                }
                Icon(
                    imageVector = Icons.Rounded.UnfoldMore,
                    contentDescription = "Switch host",
                    tint = PocketColors.TextDim,
                    modifier = Modifier.size(18.dp),
                )
            }
        }

        DropdownMenu(
            expanded = expanded && !isLocked,
            onDismissRequest = { expanded = false },
            modifier = Modifier.fillMaxWidth(0.92f),
        ) {
            hosts.forEach { host ->
                val isSelected = host.id == activeHost?.id
                val metaParts = buildList {
                    if (host.isDefault) add("Default")
                    if (!host.online) add("Offline")
                    else if (host.safeRunningCount > 0) add("${host.safeRunningCount} running")
                }.joinToString(" · ")
                DropdownMenuItem(
                    enabled = host.enabled,
                    text = {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Box(
                                modifier = Modifier
                                    .size(7.dp)
                                    .background(
                                        if (host.online) PocketColors.Ok else PocketColors.TextDim,
                                        CircleShape,
                                    ),
                            )
                            Text(
                                text = host.label,
                                style = MaterialTheme.typography.bodyMedium,
                                fontWeight = if (isSelected) FontWeight.SemiBold else FontWeight.Normal,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            val rowBadge = HostColorTagResolver.resolveBadge(
                                profile = profile,
                                hostId = host.id,
                                hostLabel = host.label,
                            )
                            if (rowBadge != null) {
                                HostColorBadgePill(
                                    badge = rowBadge,
                                    isDarkSurface = false,
                                    compact = true,
                                )
                            }
                            if (metaParts.isNotEmpty()) {
                                Text(
                                    text = metaParts,
                                    style = MaterialTheme.typography.labelSmall,
                                    color = PocketColors.TextDim,
                                    maxLines = 1,
                                )
                            }
                        }
                    },
                    leadingIcon = {
                        if (isSelected) {
                            Icon(
                                imageVector = Icons.Rounded.Check,
                                contentDescription = "Selected host",
                                tint = PocketColors.Accent,
                                modifier = Modifier.size(16.dp),
                            )
                        } else {
                            Spacer(Modifier.size(16.dp))
                        }
                    },
                    trailingIcon = if (host.safePendingApprovalsCount > 0) {
                        {
                            Box(
                                modifier = Modifier
                                    .clip(CircleShape)
                                    .background(PocketColors.Warn)
                                    .padding(horizontal = 6.dp, vertical = 1.dp),
                            ) {
                                Text(
                                    text = host.safePendingApprovalsCount.toString(),
                                    style = MaterialTheme.typography.labelSmall,
                                    fontWeight = FontWeight.Bold,
                                    color = Color.White,
                                )
                            }
                        }
                    } else {
                        null
                    },
                    onClick = {
                        expanded = false
                        onSelect(host.id)
                    },
                    modifier = Modifier
                        .heightIn(min = 48.dp)
                        .testTag("fastpath.home.host.${host.id}"),
                )
            }
            if (activeHost != null) {
                HorizontalDivider(color = PocketColors.Border)
                DropdownMenuItem(
                    text = { Text("Open ${activeHost.label} in Web") },
                    leadingIcon = { Icon(Icons.Rounded.Language, contentDescription = null) },
                    onClick = {
                        expanded = false
                        onOpenFullWeb(activeHost.id)
                    },
                    modifier = Modifier.heightIn(min = 48.dp),
                )
                if (onEditColorTag != null) {
                    DropdownMenuItem(
                        text = { Text("Safety Color Tag") },
                        leadingIcon = { Icon(Icons.Rounded.Palette, contentDescription = null) },
                        onClick = {
                            expanded = false
                            onEditColorTag(activeHost)
                        },
                        modifier = Modifier
                            .heightIn(min = 48.dp)
                            .testTag("fastpath.home.hostColor.${activeHost.id}"),
                    )
                }
            }
        }
    }
}
