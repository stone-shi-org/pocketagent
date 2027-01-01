package com.shifamily.pocketagent.ui.notes

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.School
import androidx.compose.material.icons.rounded.Style
import androidx.compose.material.icons.rounded.WarningAmber
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.shifamily.pocketagent.core.NativeLearningNoteContext
import com.shifamily.pocketagent.core.NativeMasteryLevelMeta
import com.shifamily.pocketagent.ui.theme.LocalPocketColors

/**
 * Knowledge Studio Lesson Header Strip rendered at the top of lesson notes and bridged wiki
 * notes (`GET .../learning/status`, `PATCH .../learning/mastery`):
 * - Current mastery badge (`L0`–`L4`), track badge, review-due status
 * - 1-tap `L1`–`L4` mastery picker (every touch target `>= 48dp`)
 * - Clickable prerequisite chips (`✓` mastered, `◐` in progress, `○` unseen)
 * - Clickable bridge / applied-in-wiki chips
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun NotesLessonHeaderStrip(
    context: NativeLearningNoteContext,
    isUpdatingMastery: Boolean,
    conflictMessage: String?,
    errorMessage: String?,
    isLocked: Boolean,
    isOnline: Boolean,
    onSelectMastery: (Int) -> Unit,
    onNavigateNote: (String) -> Unit,
    onStartStudy: (() -> Unit)?,
    modifier: Modifier = Modifier,
) {
    if (isLocked) return
    val colors = LocalPocketColors.current
    val currentMeta = NativeMasteryLevelMeta.meta(context.mastery)
    val masteryTint: Color = when (currentMeta.level) {
        0 -> colors.TextDim
        1, 2 -> colors.Accent
        else -> colors.Ok
    }

    Surface(
        shape = RoundedCornerShape(12.dp),
        color = colors.Elevated,
        border = BorderStroke(1.dp, colors.Border),
        modifier = modifier
            .fillMaxWidth()
            .testTag("notesLessonStrip.container"),
    ) {
        Column(
            modifier = Modifier.padding(12.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            // Top badges + optional Study trigger
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Surface(
                    shape = RoundedCornerShape(999.dp),
                    color = masteryTint.copy(alpha = 0.14f),
                    modifier = Modifier.testTag("notesLessonStrip.masteryBadge"),
                ) {
                    Row(
                        modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(5.dp),
                    ) {
                        Icon(Icons.Rounded.School, contentDescription = null, tint = masteryTint, modifier = Modifier.size(14.dp))
                        Text(
                            text = "${currentMeta.badge} · ${currentMeta.label}",
                            style = MaterialTheme.typography.labelMedium,
                            fontWeight = FontWeight.SemiBold,
                            color = masteryTint,
                        )
                    }
                }

                context.trackTitle?.takeIf { it.isNotBlank() }?.let { track ->
                    Text(
                        text = track,
                        style = MaterialTheme.typography.labelSmall,
                        color = colors.TextDim,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false),
                    )
                }

                if (context.due) {
                    Surface(
                        shape = RoundedCornerShape(999.dp),
                        color = colors.Warn.copy(alpha = 0.15f),
                    ) {
                        Text(
                            text = if (context.overdueDays > 0) "${context.overdueDays}d overdue" else "Review due",
                            style = MaterialTheme.typography.labelSmall,
                            fontWeight = FontWeight.SemiBold,
                            color = colors.Warn,
                            modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp),
                        )
                    }
                } else {
                    context.nextReview?.let { nr ->
                        Text("Next: $nr", style = MaterialTheme.typography.labelSmall, color = colors.TextDim)
                    }
                }

                Spacer(Modifier.weight(1f))

                if (onStartStudy != null && context.isLesson) {
                    OutlinedButton(
                        onClick = onStartStudy,
                        modifier = Modifier.heightIn(min = 48.dp),
                    ) {
                        Icon(Icons.Rounded.Style, contentDescription = null, modifier = Modifier.size(16.dp))
                        Spacer(Modifier.width(4.dp))
                        Text("Study", style = MaterialTheme.typography.labelMedium)
                    }
                }
            }

            // 1-tap L1-L4 Mastery Picker
            if (context.isLesson) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Text(
                        text = "Mastery:",
                        style = MaterialTheme.typography.labelSmall,
                        fontWeight = FontWeight.SemiBold,
                        color = colors.TextDim,
                    )
                    if (isUpdatingMastery) {
                        CircularProgressIndicator(modifier = Modifier.size(14.dp), strokeWidth = 2.dp, color = colors.Accent)
                    }
                }
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    NativeMasteryLevelMeta.pickerLevels.forEach { item ->
                        val selected = context.mastery == item.level
                        FilterChip(
                            selected = selected,
                            onClick = { onSelectMastery(item.level) },
                            enabled = !isLocked && isOnline && !isUpdatingMastery,
                            label = {
                                Text(
                                    text = "${item.badge} ${item.shortLabel}",
                                    style = MaterialTheme.typography.labelSmall,
                                    fontWeight = if (selected) FontWeight.Bold else FontWeight.Medium,
                                )
                            },
                            modifier = Modifier
                                .heightIn(min = 48.dp)
                                .testTag("notesLessonStrip.masteryL${item.level}"),
                        )
                    }
                }
            }

            // Clickable Prerequisites (`✓` / `◐` / `○`)
            if (context.prereqs.isNotEmpty()) {
                Text(
                    text = "Prerequisites",
                    style = MaterialTheme.typography.labelSmall,
                    fontWeight = FontWeight.SemiBold,
                    color = colors.TextDim,
                )
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    context.prereqs.forEach { prereq ->
                        val statusIcon = when {
                            prereq.met -> "✓"
                            (prereq.mastery ?: 0) > 0 -> "◐"
                            else -> "○"
                        }
                        val tint = if (prereq.met) colors.Ok else colors.Warn
                        val targetPath = prereq.resolvedPath
                        Surface(
                            shape = RoundedCornerShape(8.dp),
                            color = tint.copy(alpha = 0.12f),
                            border = BorderStroke(1.dp, tint.copy(alpha = 0.30f)),
                            modifier = Modifier
                                .heightIn(min = 48.dp)
                                .then(
                                    if (!targetPath.isNullOrBlank()) {
                                        Modifier.clickable { onNavigateNote(targetPath) }
                                    } else {
                                        Modifier
                                    },
                                ),
                        ) {
                            Row(
                                modifier = Modifier.padding(horizontal = 10.dp, vertical = 12.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(4.dp),
                            ) {
                                Text(statusIcon, color = tint, fontWeight = FontWeight.Bold, style = MaterialTheme.typography.labelMedium)
                                Text(
                                    text = prereq.title,
                                    style = MaterialTheme.typography.labelMedium,
                                    color = colors.Text,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }
                    }
                }
            }

            // Bridge links (referenced lessons & applied-in-wiki pages)
            if (context.referencedLessons.isNotEmpty()) {
                Text("Curriculum Lessons", style = MaterialTheme.typography.labelSmall, color = colors.TextDim)
                FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    context.referencedLessons.forEach { lesson ->
                        val targetPath = lesson.resolvedPath
                        Surface(
                            shape = RoundedCornerShape(8.dp),
                            color = colors.Accent.copy(alpha = 0.10f),
                            modifier = Modifier
                                .heightIn(min = 48.dp)
                                .then(if (!targetPath.isNullOrBlank()) Modifier.clickable { onNavigateNote(targetPath) } else Modifier),
                        ) {
                            Text(
                                text = lesson.title,
                                style = MaterialTheme.typography.labelMedium,
                                color = colors.Accent,
                                modifier = Modifier.padding(horizontal = 10.dp, vertical = 12.dp),
                            )
                        }
                    }
                }
            }

            if (context.referencingPages.isNotEmpty()) {
                Text("Applied in Wiki", style = MaterialTheme.typography.labelSmall, color = colors.TextDim)
                FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    context.referencingPages.take(6).forEach { page ->
                        Surface(
                            shape = RoundedCornerShape(8.dp),
                            color = colors.Background,
                            border = BorderStroke(1.dp, colors.Border),
                            modifier = Modifier
                                .heightIn(min = 48.dp)
                                .clickable { onNavigateNote(page.path) },
                        ) {
                            Text(
                                text = page.title,
                                style = MaterialTheme.typography.labelMedium,
                                color = colors.Text,
                                modifier = Modifier.padding(horizontal = 10.dp, vertical = 12.dp),
                            )
                        }
                    }
                }
            }

            if (!conflictMessage.isNullOrBlank()) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Icon(Icons.Rounded.WarningAmber, contentDescription = null, tint = colors.Warn, modifier = Modifier.size(16.dp))
                    Text(conflictMessage, style = MaterialTheme.typography.bodySmall, color = colors.Warn)
                }
            } else if (!errorMessage.isNullOrBlank()) {
                Text(errorMessage, style = MaterialTheme.typography.bodySmall, color = colors.Danger)
            }
        }
    }
}
