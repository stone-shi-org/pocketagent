package com.shifamily.pocketagent.ui.admin

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Dns
import androidx.compose.material.icons.rounded.VisibilityOff
import androidx.compose.material.icons.rounded.Warning
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.shifamily.pocketagent.core.AppLockPolicy
import com.shifamily.pocketagent.core.InspectedAgentDefaultModelItem
import com.shifamily.pocketagent.core.InspectedCustomClaudeProfileItem
import com.shifamily.pocketagent.core.InspectedLlmProviderItem
import com.shifamily.pocketagent.core.InspectedMcpServerItem
import com.shifamily.pocketagent.core.InspectedModelSummaryItem
import com.shifamily.pocketagent.core.McpServerHealthState
import com.shifamily.pocketagent.core.NativeFleetAdminStore
import com.shifamily.pocketagent.core.ProviderHealthStatus
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.ui.theme.PocketColors
import kotlinx.coroutines.launch

/**
 * Read-only Zero-Secret Providers, Models & MCP Health Inspector (PA-415, mirroring iOS PA-403).
 *
 * Displays configured LLM providers, custom Claude Code profiles, default models, and outbound
 * MCP server connection health (`connected` / `degraded` / `cooldown` / `disabled` / tool count).
 *
 * Security invariants:
 * - Strictly read-only: never fetches, displays, caches, copies, or logs API keys, bearer tokens,
 *   custom auth header values, or webhook secrets.
 * - Refuses access and wipes immediately while App Lock is active, on logout, or on server switch.
 */
@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
fun NativeProvidersHealthScreen(
    adminStore: NativeFleetAdminStore,
    profile: ServerProfile?,
    hostId: String?,
    isLocked: Boolean,
    modifier: Modifier = Modifier,
) {
    val uiState by adminStore.state.collectAsState()
    val coroutineScope = rememberCoroutineScope()

    Box(
        modifier = modifier
            .fillMaxSize()
            .testTag("providersHealth.container"),
        contentAlignment = Alignment.TopCenter,
    ) {
        when {
            isLocked || !AppLockPolicy.allowsProvidersHealthPresentation(isLocked = isLocked) -> {
                AdminLockedPlaceholder(
                    message = "Unlock PocketAgent to inspect providers and MCP server health.",
                    testTag = "providersHealth.lockedPlaceholder",
                )
            }

            NativeFleetAdminStore.requiresHostSelection(profile, hostId) -> {
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .padding(24.dp)
                        .testTag("providersHealth.hostRequired"),
                    contentAlignment = Alignment.Center,
                ) {
                    Column(
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Dns,
                            contentDescription = null,
                            tint = PocketColors.TextDim,
                            modifier = Modifier.size(32.dp),
                        )
                        Text(
                            text = "Select a Hub Host",
                            style = MaterialTheme.typography.titleMedium,
                            fontWeight = FontWeight.SemiBold,
                            color = PocketColors.Text,
                        )
                        Text(
                            text = "Choose a host above to inspect its LLM providers, default models, and outbound MCP server health.",
                            style = MaterialTheme.typography.bodySmall,
                            color = PocketColors.TextDim,
                            textAlign = TextAlign.Center,
                        )
                    }
                }
            }

            else -> {
                val snapshot = uiState.providersHealth
                PullToRefreshBox(
                    isRefreshing = uiState.isLoadingProviders,
                    onRefresh = {
                        if (!isLocked) {
                            coroutineScope.launch {
                                adminStore.refreshProvidersAndMcp(profile = profile, hostId = hostId)
                            }
                        }
                    },
                    modifier = Modifier.fillMaxSize(),
                ) {
                    Box(
                        modifier = Modifier.fillMaxSize(),
                        contentAlignment = Alignment.TopCenter,
                    ) {
                        LazyColumn(
                            modifier = Modifier
                                .fillMaxSize()
                                .widthIn(max = 840.dp)
                                .testTag("providersHealth.list"),
                            contentPadding = PaddingValues(16.dp),
                            verticalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            // Zero-Secret disclosure banner
                            item(key = "zeroSecretBanner") {
                                AdminCard(modifier = Modifier.testTag("providersHealth.zeroSecretBanner")) {
                                    Row(
                                        verticalAlignment = Alignment.Top,
                                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                                    ) {
                                        Icon(
                                            imageVector = Icons.Rounded.VisibilityOff,
                                            contentDescription = null,
                                            tint = PocketColors.Accent,
                                            modifier = Modifier.size(20.dp).padding(top = 2.dp),
                                        )
                                        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                            Text(
                                                text = "Zero-Secret Read-Only Inspector",
                                                style = MaterialTheme.typography.titleSmall,
                                                fontWeight = FontWeight.SemiBold,
                                                color = PocketColors.Text,
                                            )
                                            Text(
                                                text = "API keys, bearer tokens, custom auth headers, and webhook secrets are never fetched, displayed, cached, or logged.",
                                                style = MaterialTheme.typography.bodySmall,
                                                color = PocketColors.TextDim,
                                            )
                                        }
                                    }
                                }
                            }

                            val err = uiState.errorMessage
                            if (!err.isNullOrBlank()) {
                                item(key = "providersError") {
                                    AdminBanner(
                                        message = err,
                                        isError = true,
                                        testTag = "providersHealth.errorBanner",
                                    )
                                }
                            }

                            if (uiState.isLoadingProviders && snapshot == null) {
                                item(key = "loading") {
                                    AdminCard {
                                        Row(
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                                        ) {
                                            CircularProgressIndicator(
                                                modifier = Modifier.size(16.dp),
                                                strokeWidth = 2.dp,
                                                color = PocketColors.Accent,
                                            )
                                            Text(
                                                text = "Loading providers, models, and MCP health…",
                                                style = MaterialTheme.typography.bodyMedium,
                                                color = PocketColors.TextDim,
                                            )
                                        }
                                    }
                                }
                            } else if (snapshot == null) {
                                item(key = "promptLoad") {
                                    AdminCard {
                                        Column(
                                            modifier = Modifier.fillMaxWidth().padding(vertical = 8.dp),
                                            horizontalAlignment = Alignment.CenterHorizontally,
                                            verticalArrangement = Arrangement.spacedBy(8.dp),
                                        ) {
                                            Text(
                                                text = "Pull down to inspect providers, models, and MCP server health.",
                                                style = MaterialTheme.typography.bodySmall,
                                                color = PocketColors.TextDim,
                                                textAlign = TextAlign.Center,
                                            )
                                            OutlinedButton(
                                                onClick = {
                                                    coroutineScope.launch {
                                                        adminStore.refreshProvidersAndMcp(profile = profile, hostId = hostId)
                                                    }
                                                },
                                                modifier = Modifier.testTag("providersHealth.loadButton"),
                                            ) {
                                                Text("Load Inspector")
                                            }
                                        }
                                    }
                                }
                            } else {
                                // Partial warnings
                                if (snapshot.partialWarnings.isNotEmpty()) {
                                    item(key = "warningsHeader") { AdminSectionHeader("Warnings") }
                                    item(key = "warningsCard") {
                                        AdminCard {
                                            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                                snapshot.partialWarnings.forEach { warning ->
                                                    Row(
                                                        verticalAlignment = Alignment.Top,
                                                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                                                    ) {
                                                        Icon(
                                                            imageVector = Icons.Rounded.Warning,
                                                            contentDescription = null,
                                                            tint = PocketColors.Warn,
                                                            modifier = Modifier.size(16.dp).padding(top = 1.dp),
                                                        )
                                                        Text(
                                                            text = warning,
                                                            style = MaterialTheme.typography.bodySmall,
                                                            color = PocketColors.Text,
                                                        )
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }

                                // 1. Outbound MCP Servers
                                item(key = "mcpHeader") {
                                    AdminSectionHeader("Outbound MCP Servers (${snapshot.mcpServers.size})")
                                }
                                if (snapshot.mcpServers.isEmpty()) {
                                    item(key = "mcpEmpty") {
                                        AdminCard(modifier = Modifier.testTag("providersHealth.mcpEmpty")) {
                                            Text(
                                                text = "No outbound MCP servers configured on this host.",
                                                style = MaterialTheme.typography.bodySmall,
                                                color = PocketColors.TextDim,
                                            )
                                        }
                                    }
                                } else {
                                    items(
                                        items = snapshot.mcpServers,
                                        key = { "mcp-${it.id}" },
                                    ) { server ->
                                        McpServerHealthCard(server = server)
                                    }
                                }

                                // 2. LLM Providers
                                item(key = "providersHeader") {
                                    AdminSectionHeader("LLM Providers (${snapshot.providers.size})")
                                }
                                if (snapshot.providers.isEmpty()) {
                                    item(key = "providersEmpty") {
                                        AdminCard(modifier = Modifier.testTag("providersHealth.providersEmpty")) {
                                            Text(
                                                text = "No Pocket Agent LLM providers configured.",
                                                style = MaterialTheme.typography.bodySmall,
                                                color = PocketColors.TextDim,
                                            )
                                        }
                                    }
                                } else {
                                    items(
                                        items = snapshot.providers,
                                        key = { "provider-${it.id}" },
                                    ) { provider ->
                                        LlmProviderHealthCard(provider = provider)
                                    }
                                }
                                if (snapshot.encryptionAvailable == false) {
                                    item(key = "encWarning") {
                                        Text(
                                            text = "POCKETAGENT_SETTINGS_ENC_KEY is unset on this host; encrypted secrets cannot be updated.",
                                            style = MaterialTheme.typography.labelSmall,
                                            color = PocketColors.Warn,
                                            modifier = Modifier.padding(horizontal = 4.dp),
                                        )
                                    }
                                }

                                // 3. Custom Claude Profiles
                                item(key = "customClaudeHeader") {
                                    AdminSectionHeader("Custom Claude Profiles (${snapshot.customClaudeProfiles.size})")
                                }
                                if (snapshot.customClaudeProfiles.isEmpty()) {
                                    item(key = "customClaudeEmpty") {
                                        AdminCard {
                                            Text(
                                                text = "No custom Claude Code profiles configured.",
                                                style = MaterialTheme.typography.bodySmall,
                                                color = PocketColors.TextDim,
                                            )
                                        }
                                    }
                                } else {
                                    items(
                                        items = snapshot.customClaudeProfiles,
                                        key = { "custom-${it.id}" },
                                    ) { item ->
                                        CustomClaudeProfileCard(item = item)
                                    }
                                }

                                // 4. Default Models
                                item(key = "modelsHeader") {
                                    AdminSectionHeader("Default Models")
                                }
                                if (snapshot.agentDefaultModels.isEmpty() && snapshot.models.isEmpty()) {
                                    item(key = "modelsEmpty") {
                                        AdminCard {
                                            Text(
                                                text = "No default models reported on this host.",
                                                style = MaterialTheme.typography.bodySmall,
                                                color = PocketColors.TextDim,
                                            )
                                        }
                                    }
                                } else {
                                    items(
                                        items = snapshot.agentDefaultModels,
                                        key = { "agent-default-${it.agentId}" },
                                    ) { agent ->
                                        AgentDefaultModelCard(agent = agent)
                                    }
                                    items(
                                        items = snapshot.models,
                                        key = { "model-${it.id}" },
                                    ) { model ->
                                        PlannerModelCard(model = model)
                                    }
                                }

                                item(key = "bottomSpacer") { Spacer(Modifier.height(12.dp)) }
                            }
                        }
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun McpServerHealthCard(server: InspectedMcpServerItem) {
    val healthColor = mcpHealthColor(server.healthState)
    AdminCard(modifier = Modifier.testTag("providersHealth.mcp.${server.id}")) {
        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                AdminStatusDot(color = healthColor, sizeDp = 8)
                Text(
                    text = server.name,
                    style = MaterialTheme.typography.titleSmall,
                    fontWeight = FontWeight.SemiBold,
                    color = PocketColors.Text,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                AdminStatusPill(text = server.healthState.displayLabel, color = healthColor)
            }

            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                AdminStatusPill(
                    text = "${server.toolCount} tool${if (server.toolCount == 1) "" else "s"}",
                    color = PocketColors.Accent,
                )
                Text(
                    text = buildString {
                        if (server.transport.isNotEmpty()) append(server.transport).append(" · ")
                        append(server.authBadgeLabel)
                        if (!server.protocolEra.isNullOrEmpty()) append(" · ").append(server.protocolEra)
                    },
                    style = MaterialTheme.typography.labelSmall,
                    fontFamily = FontFamily.Monospace,
                    color = PocketColors.TextDim,
                    modifier = Modifier.align(Alignment.CenterVertically),
                )
            }

            if (server.url.isNotEmpty()) {
                Text(
                    text = server.url,
                    style = MaterialTheme.typography.labelSmall,
                    fontFamily = FontFamily.Monospace,
                    color = PocketColors.TextDim,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }

            val err = server.lastError
            if (!err.isNullOrEmpty()) {
                Text(
                    text = err,
                    style = MaterialTheme.typography.bodySmall,
                    color = PocketColors.Danger,
                    maxLines = 3,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun LlmProviderHealthCard(provider: InspectedLlmProviderItem) {
    AdminCard(modifier = Modifier.testTag("providersHealth.provider.${provider.id}")) {
        Column(verticalArrangement = Arrangement.spacedBy(5.dp)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(
                    text = provider.label,
                    style = MaterialTheme.typography.titleSmall,
                    fontWeight = FontWeight.SemiBold,
                    color = PocketColors.Text,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                AdminStatusPill(
                    text = provider.healthStatus.displayLabel,
                    color = providerHealthColor(provider.healthStatus),
                )
            }

            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                Text(
                    text = provider.kind,
                    style = MaterialTheme.typography.labelSmall,
                    fontFamily = FontFamily.Monospace,
                    color = PocketColors.TextDim,
                )
                Text("·", style = MaterialTheme.typography.labelSmall, color = PocketColors.TextDim)
                Text(
                    text = if (provider.hasApiKey) "Key stored (hidden)" else "No API key",
                    style = MaterialTheme.typography.labelSmall,
                    color = if (provider.keyUnreadable) PocketColors.Danger else PocketColors.TextDim,
                )
                if (provider.allowUnattended) {
                    Text("·", style = MaterialTheme.typography.labelSmall, color = PocketColors.TextDim)
                    Text(
                        text = "Unattended allowed",
                        style = MaterialTheme.typography.labelSmall,
                        fontWeight = FontWeight.Medium,
                        color = PocketColors.Warn,
                    )
                }
            }

            if (provider.baseUrl.isNotEmpty()) {
                Text(
                    text = provider.baseUrl,
                    style = MaterialTheme.typography.labelSmall,
                    fontFamily = FontFamily.Monospace,
                    color = PocketColors.TextDim,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }

            val err = provider.lastError
            if (!err.isNullOrEmpty()) {
                Text(
                    text = err,
                    style = MaterialTheme.typography.bodySmall,
                    color = PocketColors.Danger,
                    maxLines = 3,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
    }
}

@Composable
private fun CustomClaudeProfileCard(item: InspectedCustomClaudeProfileItem) {
    AdminCard(modifier = Modifier.testTag("providersHealth.customClaude.${item.id}")) {
        Column(verticalArrangement = Arrangement.spacedBy(5.dp)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(
                    text = item.name,
                    style = MaterialTheme.typography.titleSmall,
                    fontWeight = FontWeight.SemiBold,
                    color = PocketColors.Text,
                    modifier = Modifier.weight(1f),
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                AdminStatusPill(text = item.providerKind, color = PocketColors.Accent)
            }
            Text(
                text = buildString {
                    append("Default: ").append(item.defaultModel.ifEmpty { "—" })
                    if (!item.smallModel.isNullOrEmpty()) append(" · Small: ").append(item.smallModel)
                },
                style = MaterialTheme.typography.bodySmall,
                color = PocketColors.Text,
            )
            if (item.baseUrl.isNotEmpty()) {
                Text(
                    text = item.baseUrl,
                    style = MaterialTheme.typography.labelSmall,
                    fontFamily = FontFamily.Monospace,
                    color = PocketColors.TextDim,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(
                    text = "${item.models.size} model${if (item.models.size == 1) "" else "s"} · API key hidden",
                    style = MaterialTheme.typography.labelSmall,
                    color = PocketColors.TextDim,
                )
                if (item.allowUnattended) {
                    Text(
                        text = "· Unattended allowed",
                        style = MaterialTheme.typography.labelSmall,
                        fontWeight = FontWeight.Medium,
                        color = PocketColors.Warn,
                    )
                }
            }
        }
    }
}

@Composable
private fun AgentDefaultModelCard(agent: InspectedAgentDefaultModelItem) {
    AdminCard(modifier = Modifier.testTag("providersHealth.agentDefault.${agent.agentId}")) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(
                    text = agent.displayName,
                    style = MaterialTheme.typography.bodyMedium,
                    fontWeight = FontWeight.Medium,
                    color = PocketColors.Text,
                )
                Text(
                    text = agent.defaultModel ?: "Agent CLI default",
                    style = MaterialTheme.typography.labelSmall,
                    fontFamily = FontFamily.Monospace,
                    color = PocketColors.TextDim,
                )
            }
            AdminStatusPill(
                text = if (agent.available) "Installed" else "Missing",
                color = if (agent.available) PocketColors.Ok else PocketColors.TextDim,
            )
        }
    }
}

@Composable
private fun PlannerModelCard(model: InspectedModelSummaryItem) {
    AdminCard(modifier = Modifier.testTag("providersHealth.model.${model.id}")) {
        Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(
                    text = model.label,
                    style = MaterialTheme.typography.bodyMedium,
                    fontWeight = FontWeight.Medium,
                    color = PocketColors.Text,
                    modifier = Modifier.weight(1f),
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    text = model.capabilities.joinToString(", "),
                    style = MaterialTheme.typography.labelSmall,
                    fontFamily = FontFamily.Monospace,
                    color = PocketColors.TextDim,
                )
            }
            Text(
                text = model.modelId,
                style = MaterialTheme.typography.labelSmall,
                fontFamily = FontFamily.Monospace,
                color = PocketColors.TextDim,
            )
            if (model.defaultForAgents.isNotEmpty()) {
                Text(
                    text = "Default for: ${model.defaultForAgents.joinToString(", ")}",
                    style = MaterialTheme.typography.labelSmall,
                    fontWeight = FontWeight.Medium,
                    color = PocketColors.Accent,
                )
            }
        }
    }
}

private fun providerHealthColor(status: ProviderHealthStatus): Color = when (status) {
    ProviderHealthStatus.HEALTHY -> PocketColors.Ok
    ProviderHealthStatus.DEGRADED,
    ProviderHealthStatus.UNREADABLE_KEY,
    -> PocketColors.Danger
    ProviderHealthStatus.UNCONFIGURED -> PocketColors.TextDim
}

private fun mcpHealthColor(state: McpServerHealthState): Color = when (state) {
    McpServerHealthState.CONNECTED -> PocketColors.Ok
    McpServerHealthState.DEGRADED -> PocketColors.Danger
    McpServerHealthState.COOLDOWN -> PocketColors.Warn
    McpServerHealthState.DISABLED,
    McpServerHealthState.NEVER_CONNECTED,
    -> PocketColors.TextDim
}
