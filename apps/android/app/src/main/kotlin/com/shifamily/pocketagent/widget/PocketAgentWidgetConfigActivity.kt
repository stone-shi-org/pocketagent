package com.shifamily.pocketagent.widget

import android.app.Activity
import android.appwidget.AppWidgetManager
import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Block
import androidx.compose.material.icons.rounded.CalendarToday
import androidx.compose.material.icons.rounded.Draw
import androidx.compose.material.icons.rounded.VerifiedUser
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.shifamily.pocketagent.PocketAgentApplication
import com.shifamily.pocketagent.core.WidgetPinnedShortcut
import com.shifamily.pocketagent.ui.theme.PocketAgentTheme
import com.shifamily.pocketagent.ui.theme.PocketColors
import kotlinx.coroutines.launch

/**
 * Android AppWidget configuration Activity (`ACTION_APPWIDGET_CONFIGURE`, `reconfigurable`)
 * allowing the user to pick ONE optional read/open Pinned Shortcut from [WidgetPinnedShortcut]
 * for a PocketAgent Glance widget instance (PA-380).
 *
 * Security & privacy invariants:
 * - Strict closed read/open enum only (`None`, `Open Approvals`, `Open Daily Note`,
 *   `Open Ink Notebook`) — NEVER exposes Approve, Deny, or mutating actions.
 * - Displays zero server secrets, counts, prompts, commands, or note text.
 */
class PocketAgentWidgetConfigActivity : ComponentActivity() {

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)

        // Default to RESULT_CANCELED so backing out aborts widget placement cleanly.
        setResult(Activity.RESULT_CANCELED)

        val appWidgetId = intent?.getIntExtra(
            AppWidgetManager.EXTRA_APPWIDGET_ID,
            AppWidgetManager.INVALID_APPWIDGET_ID,
        ) ?: AppWidgetManager.INVALID_APPWIDGET_ID

        if (appWidgetId == AppWidgetManager.INVALID_APPWIDGET_ID) {
            finish()
            return
        }

        val app = application as PocketAgentApplication
        val initialSelection = app.widgetCoordinator.getPinnedShortcut(appWidgetId)

        setContent {
            PocketAgentTheme {
                WidgetConfigurationScreen(
                    initialShortcut = initialSelection,
                    onCancel = {
                        setResult(Activity.RESULT_CANCELED)
                        finish()
                    },
                    onSave = { selected ->
                        app.widgetCoordinator.setPinnedShortcut(appWidgetId, selected)
                        val resultValue = Intent().putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, appWidgetId)
                        setResult(Activity.RESULT_OK, resultValue)
                        finish()
                    },
                )
            }
        }
    }
}

@Composable
internal fun WidgetConfigurationScreen(
    initialShortcut: WidgetPinnedShortcut,
    onCancel: () -> Unit,
    onSave: suspend (WidgetPinnedShortcut) -> Unit,
) {
    var selected by remember(initialShortcut) { mutableStateOf(initialShortcut) }
    var saving by remember { mutableStateOf(false) }
    val coroutineScope = rememberCoroutineScope()

    Scaffold(
        containerColor = PocketColors.Background,
        modifier = Modifier
            .fillMaxSize()
            .statusBarsPadding()
            .navigationBarsPadding(),
        bottomBar = {
            Surface(
                color = PocketColors.Background,
                shadowElevation = 2.dp,
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 20.dp, vertical = 14.dp),
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    OutlinedButton(
                        onClick = onCancel,
                        enabled = !saving,
                        modifier = Modifier
                            .weight(1f)
                            .testTag("widgetConfig.cancelButton"),
                    ) {
                        Text("Cancel")
                    }
                    Button(
                        onClick = {
                            if (saving) return@Button
                            saving = true
                            coroutineScope.launch {
                                try {
                                    onSave(selected)
                                } finally {
                                    saving = false
                                }
                            }
                        },
                        enabled = !saving,
                        colors = ButtonDefaults.buttonColors(containerColor = PocketColors.Accent),
                        modifier = Modifier
                            .weight(1f)
                            .testTag("widgetConfig.saveButton"),
                    ) {
                        Text(if (saving) "Saving…" else "Save Widget")
                    }
                }
            }
        },
    ) { innerPadding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding)
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp, vertical = 20.dp),
        ) {
            Text(
                text = "Configure PocketAgent Widget",
                style = MaterialTheme.typography.headlineSmall,
                fontWeight = FontWeight.Bold,
                color = PocketColors.Text,
            )
            Spacer(modifier = Modifier.height(6.dp))
            Text(
                text = "Choose an optional pinned read-only shortcut to show alongside Quick Capture.",
                style = MaterialTheme.typography.bodyMedium,
                color = PocketColors.TextDim,
            )

            Spacer(modifier = Modifier.height(20.dp))

            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                for (shortcut in WidgetPinnedShortcut.entries) {
                    val isSelected = selected == shortcut
                    ShortcutOptionCard(
                        shortcut = shortcut,
                        selected = isSelected,
                        onSelect = { selected = shortcut },
                    )
                }
            }

            Spacer(modifier = Modifier.height(18.dp))

            Surface(
                color = PocketColors.Elevated,
                shape = RoundedCornerShape(12.dp),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Text(
                    text = "Widgets display counts only, redact counts behind a Locked badge when App Lock is active, and never approve or deny actions without opening PocketAgent.",
                    style = MaterialTheme.typography.bodySmall,
                    color = PocketColors.TextDim,
                    modifier = Modifier.padding(14.dp),
                )
            }
        }
    }
}

@Composable
private fun ShortcutOptionCard(
    shortcut: WidgetPinnedShortcut,
    selected: Boolean,
    onSelect: () -> Unit,
) {
    val icon: ImageVector = when (shortcut) {
        WidgetPinnedShortcut.NONE -> Icons.Rounded.Block
        WidgetPinnedShortcut.OPEN_APPROVALS -> Icons.Rounded.VerifiedUser
        WidgetPinnedShortcut.OPEN_DAILY_NOTE -> Icons.Rounded.CalendarToday
        WidgetPinnedShortcut.OPEN_INK_NOTEBOOK -> Icons.Rounded.Draw
    }

    Surface(
        shape = RoundedCornerShape(14.dp),
        color = if (selected) PocketColors.Accent.copy(alpha = 0.08f) else PocketColors.Elevated,
        border = BorderStroke(
            width = if (selected) 1.5.dp else 1.dp,
            color = if (selected) PocketColors.Accent else PocketColors.Border,
        ),
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onSelect)
            .testTag("widgetConfig.option.${shortcut.wireName}"),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 14.dp, vertical = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Icon(
                imageVector = icon,
                contentDescription = null,
                tint = if (selected) PocketColors.Accent else PocketColors.TextDim,
                modifier = Modifier.size(22.dp),
            )
            Spacer(modifier = Modifier.width(12.dp))
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    text = shortcut.displayTitle,
                    style = MaterialTheme.typography.titleSmall,
                    fontWeight = FontWeight.SemiBold,
                    color = PocketColors.Text,
                )
                Text(
                    text = shortcut.description,
                    style = MaterialTheme.typography.bodySmall,
                    color = PocketColors.TextDim,
                )
            }
            RadioButton(
                selected = selected,
                onClick = onSelect,
            )
        }
    }
}
