#if canImport(UIKit)
import PocketAgentCore
import SwiftUI

/// Read-only Zero-Secret Providers, Models & MCP Health Inspector (PA-403).
///
/// Displays configured LLM providers, custom Claude Code profiles, default models,
/// and outbound MCP server connection health (`connected` / `degraded` / `cooldown`
/// / `disabled` / tool count).
///
/// Security invariants:
/// - Strictly read-only: never fetches, displays, caches, copies, or logs API keys,
///   bearer tokens, custom auth header values, or webhook secrets.
/// - Refuses access and wipes immediately while App Lock is active, on logout, or
///   on server switch.
public struct NativeProvidersHealthView: View {
    @ObservedObject public var adminStore: NativeFleetAdminStore
    @ObservedObject public var appLock: AppLockManager
    public let profile: ServerProfile?
    public let hostID: String?

    public init(
        adminStore: NativeFleetAdminStore,
        appLock: AppLockManager,
        profile: ServerProfile?,
        hostID: String?
    ) {
        self.adminStore = adminStore
        self.appLock = appLock
        self.profile = profile
        self.hostID = hostID
    }

    public var body: some View {
        Group {
            if appLock.isLocked || !AppLockPolicy.allowsProvidersHealthPresentation(isLocked: appLock.isLocked) {
                lockedPlaceholder
            } else if NativeFleetAdminStore.requiresHostSelection(for: profile, hostID: hostID) {
                hostRequiredPlaceholder
            } else {
                inspectorList
            }
        }
        .accessibilityIdentifier("providersHealth.container")
    }

    private var lockedPlaceholder: some View {
        VStack(spacing: 12) {
            Image(systemName: "lock.fill")
                .font(.system(size: 32, weight: .semibold))
                .foregroundStyle(PocketTheme.textDim)
            Text("Unlock PocketAgent to inspect providers and MCP server health.")
                .font(.subheadline)
                .foregroundStyle(PocketTheme.textDim)
                .multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .padding(24)
        .accessibilityIdentifier("providersHealth.lockedPlaceholder")
    }

    private var hostRequiredPlaceholder: some View {
        VStack(spacing: 10) {
            Image(systemName: "server.rack")
                .font(.system(size: 30))
                .foregroundStyle(PocketTheme.textDim)
            Text("Select a Hub Host")
                .font(.headline)
                .foregroundStyle(PocketTheme.text)
            Text("Choose a host above to inspect its LLM providers, default models, and outbound MCP server health.")
                .font(.caption)
                .foregroundStyle(PocketTheme.textDim)
                .multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .padding(24)
        .accessibilityIdentifier("providersHealth.hostRequired")
    }

    private var inspectorList: some View {
        List {
            // Zero-Secret disclosure banner
            Section {
                HStack(alignment: .top, spacing: 10) {
                    Image(systemName: "eye.slash.fill")
                        .foregroundStyle(PocketTheme.accent)
                        .padding(.top, 2)
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Zero-Secret Read-Only Inspector")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(PocketTheme.text)
                        Text("API keys, bearer tokens, custom auth headers, and webhook secrets are never fetched, displayed, cached, or logged.")
                            .font(.caption)
                            .foregroundStyle(PocketTheme.textDim)
                    }
                }
            }
            .accessibilityIdentifier("providersHealth.zeroSecretBanner")

            if adminStore.isLoadingProviders && adminStore.providersHealth == nil {
                Section {
                    HStack(spacing: 10) {
                        ProgressView().controlSize(.small)
                        Text("Loading providers, models, and MCP health…")
                            .font(.subheadline)
                            .foregroundStyle(PocketTheme.textDim)
                    }
                    .padding(.vertical, 6)
                }
            } else if let snapshot = adminStore.providersHealth {
                if !snapshot.partialWarnings.isEmpty {
                    Section("Warnings") {
                        ForEach(snapshot.partialWarnings, id: \.self) { warning in
                            HStack(alignment: .top, spacing: 8) {
                                Image(systemName: "exclamationmark.triangle.fill")
                                    .font(.caption)
                                    .foregroundStyle(PocketTheme.warn)
                                    .padding(.top, 2)
                                Text(warning)
                                    .font(.caption)
                                    .foregroundStyle(PocketTheme.text)
                            }
                        }
                    }
                }

                // 1. Outbound MCP Servers
                mcpServersSection(snapshot.mcpServers)

                // 2. LLM Providers
                llmProvidersSection(snapshot.providers, encryptionAvailable: snapshot.encryptionAvailable)

                // 3. Custom Claude Profiles
                customClaudeSection(snapshot.customClaudeProfiles)

                // 4. Default Models (Coding Agents & Pocket Agents)
                defaultModelsSection(
                    agentDefaults: snapshot.agentDefaultModels,
                    plannerModels: snapshot.models
                )
            } else {
                Section {
                    VStack(spacing: 8) {
                        Text("Pull down to inspect providers, models, and MCP server health.")
                            .font(.footnote)
                            .foregroundStyle(PocketTheme.textDim)
                        Button("Load Inspector") {
                            Task {
                                await adminStore.refreshProvidersAndMCP(profile: profile, hostID: hostID)
                            }
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 8)
                }
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .refreshable {
            guard !appLock.isLocked else { return }
            await adminStore.refreshProvidersAndMCP(profile: profile, hostID: hostID)
        }
        .accessibilityIdentifier("providersHealth.list")
    }

    // MARK: - Outbound MCP Servers

    private func mcpServersSection(_ servers: [InspectedMCPServerItem]) -> some View {
        Section {
            if servers.isEmpty {
                Text("No outbound MCP servers configured on this host.")
                    .font(.caption)
                    .foregroundStyle(PocketTheme.textDim)
                    .accessibilityIdentifier("providersHealth.mcpEmpty")
            } else {
                ForEach(servers) { server in
                    VStack(alignment: .leading, spacing: 6) {
                        HStack(alignment: .center, spacing: 8) {
                            Circle()
                                .fill(mcpHealthColor(server.healthState))
                                .frame(width: 8, height: 8)
                            Text(server.name)
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(PocketTheme.text)
                            Spacer()
                            statusBadge(
                                text: server.healthState.displayLabel,
                                color: mcpHealthColor(server.healthState)
                            )
                        }

                        HStack(spacing: 8) {
                            statusBadge(
                                text: "\(server.toolCount) tool\(server.toolCount == 1 ? "" : "s")",
                                color: PocketTheme.accent
                            )
                            Text(server.transport)
                                .font(.caption2.monospaced())
                                .foregroundStyle(PocketTheme.textDim)
                            Text("· \(server.authBadgeLabel)")
                                .font(.caption2)
                                .foregroundStyle(PocketTheme.textDim)
                            if let era = server.protocolEra {
                                Text("· \(era)")
                                    .font(.caption2.monospaced())
                                    .foregroundStyle(PocketTheme.textDim)
                            }
                        }

                        if !server.url.isEmpty {
                            Text(server.url)
                                .font(.caption2.monospaced())
                                .foregroundStyle(PocketTheme.textDim)
                                .lineLimit(2)
                        }

                        if let err = server.lastError, !err.isEmpty {
                            Text(err)
                                .font(.caption)
                                .foregroundStyle(PocketTheme.danger)
                                .lineLimit(3)
                        }
                    }
                    .padding(.vertical, 3)
                    .accessibilityIdentifier("providersHealth.mcp.\(server.id)")
                }
            }
        } header: {
            Text("Outbound MCP Servers (\(servers.count))")
        }
        .accessibilityIdentifier("providersHealth.mcpSection")
    }

    // MARK: - LLM Providers

    private func llmProvidersSection(
        _ providers: [InspectedLLMProviderItem],
        encryptionAvailable: Bool?
    ) -> some View {
        Section {
            if providers.isEmpty {
                Text("No Pocket Agent LLM providers configured.")
                    .font(.caption)
                    .foregroundStyle(PocketTheme.textDim)
                    .accessibilityIdentifier("providersHealth.providersEmpty")
            } else {
                ForEach(providers) { provider in
                    VStack(alignment: .leading, spacing: 5) {
                        HStack(alignment: .center, spacing: 8) {
                            Text(provider.label)
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(PocketTheme.text)
                            Spacer()
                            statusBadge(
                                text: provider.healthStatus.displayLabel,
                                color: providerHealthColor(provider.healthStatus)
                            )
                        }

                        HStack(spacing: 6) {
                            Text(provider.kind)
                                .font(.caption2.monospaced())
                                .foregroundStyle(PocketTheme.textDim)
                            Text("·")
                                .font(.caption2)
                                .foregroundStyle(PocketTheme.textDim)
                            Text(provider.hasApiKey ? "Key stored (hidden)" : "No API key")
                                .font(.caption2)
                                .foregroundStyle(provider.keyUnreadable ? PocketTheme.danger : PocketTheme.textDim)
                            if provider.allowUnattended {
                                Text("· Unattended allowed")
                                    .font(.caption2.weight(.medium))
                                    .foregroundStyle(PocketTheme.warn)
                            }
                        }

                        if !provider.baseUrl.isEmpty {
                            Text(provider.baseUrl)
                                .font(.caption2.monospaced())
                                .foregroundStyle(PocketTheme.textDim)
                                .lineLimit(2)
                        }

                        if let err = provider.lastError, !err.isEmpty {
                            Text(err)
                                .font(.caption)
                                .foregroundStyle(PocketTheme.danger)
                                .lineLimit(3)
                        }
                    }
                    .padding(.vertical, 3)
                    .accessibilityIdentifier("providersHealth.provider.\(provider.id)")
                }
            }
        } header: {
            Text("LLM Providers (\(providers.count))")
        } footer: {
            if encryptionAvailable == false {
                Text("POCKETAGENT_SETTINGS_ENC_KEY is unset on this host; encrypted secrets cannot be updated.")
            }
        }
        .accessibilityIdentifier("providersHealth.providersSection")
    }

    // MARK: - Custom Claude Profiles

    private func customClaudeSection(_ profiles: [InspectedCustomClaudeProfileItem]) -> some View {
        Section {
            if profiles.isEmpty {
                Text("No custom Claude Code profiles configured.")
                    .font(.caption)
                    .foregroundStyle(PocketTheme.textDim)
            } else {
                ForEach(profiles) { item in
                    VStack(alignment: .leading, spacing: 5) {
                        HStack {
                            Text(item.name)
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(PocketTheme.text)
                            Spacer()
                            statusBadge(
                                text: item.providerKind,
                                color: PocketTheme.accent
                            )
                        }
                        Text("Default: \(item.defaultModel)\(item.smallModel.map { " · Small: \($0)" } ?? "")")
                            .font(.caption)
                            .foregroundStyle(PocketTheme.text)
                        if !item.baseUrl.isEmpty {
                            Text(item.baseUrl)
                                .font(.caption2.monospaced())
                                .foregroundStyle(PocketTheme.textDim)
                                .lineLimit(2)
                        }
                        HStack(spacing: 8) {
                            Text("\(item.models.count) model\(item.models.count == 1 ? "" : "s")")
                                .font(.caption2)
                                .foregroundStyle(PocketTheme.textDim)
                            Text("· API key hidden")
                                .font(.caption2)
                                .foregroundStyle(PocketTheme.textDim)
                            if item.allowUnattended {
                                Text("· Unattended allowed")
                                    .font(.caption2.weight(.medium))
                                    .foregroundStyle(PocketTheme.warn)
                            }
                        }
                    }
                    .padding(.vertical, 3)
                    .accessibilityIdentifier("providersHealth.customClaude.\(item.id)")
                }
            }
        } header: {
            Text("Custom Claude Profiles (\(profiles.count))")
        }
        .accessibilityIdentifier("providersHealth.customClaudeSection")
    }

    // MARK: - Default Models

    private func defaultModelsSection(
        agentDefaults: [InspectedAgentDefaultModelItem],
        plannerModels: [InspectedModelSummaryItem]
    ) -> some View {
        Section {
            if agentDefaults.isEmpty && plannerModels.isEmpty {
                Text("No default models reported on this host.")
                    .font(.caption)
                    .foregroundStyle(PocketTheme.textDim)
            } else {
                ForEach(agentDefaults) { agent in
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(agent.displayName)
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(PocketTheme.text)
                            Text(agent.defaultModel ?? "Agent CLI default")
                                .font(.caption.monospaced())
                                .foregroundStyle(PocketTheme.textDim)
                        }
                        Spacer()
                        statusBadge(
                            text: agent.available ? "Installed" : "Missing",
                            color: agent.available ? PocketTheme.ok : PocketTheme.textDim
                        )
                    }
                    .accessibilityIdentifier("providersHealth.agentDefault.\(agent.agentID)")
                }

                ForEach(plannerModels) { model in
                    VStack(alignment: .leading, spacing: 3) {
                        HStack {
                            Text(model.label)
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(PocketTheme.text)
                            Spacer()
                            Text(model.capabilities.joined(separator: ", "))
                                .font(.caption2.monospaced())
                                .foregroundStyle(PocketTheme.textDim)
                        }
                        Text(model.modelId)
                            .font(.caption2.monospaced())
                            .foregroundStyle(PocketTheme.textDim)
                        if !model.defaultForAgents.isEmpty {
                            Text("Default for: \(model.defaultForAgents.joined(separator: ", "))")
                                .font(.caption2.weight(.medium))
                                .foregroundStyle(PocketTheme.accent)
                        }
                    }
                    .padding(.vertical, 2)
                    .accessibilityIdentifier("providersHealth.model.\(model.id)")
                }
            }
        } header: {
            Text("Default Models")
        }
        .accessibilityIdentifier("providersHealth.modelsSection")
    }

    // MARK: - Helpers

    private func statusBadge(text: String, color: Color) -> some View {
        Text(text)
            .font(.caption2.weight(.semibold))
            .foregroundStyle(color)
            .padding(.horizontal, 7)
            .padding(.vertical, 2.5)
            .background(color.opacity(0.14), in: Capsule())
    }

    private func providerHealthColor(_ status: ProviderHealthStatus) -> Color {
        switch status {
        case .healthy: return PocketTheme.ok
        case .degraded, .unreadableKey: return PocketTheme.danger
        case .unconfigured: return PocketTheme.textDim
        }
    }

    private func mcpHealthColor(_ state: MCPServerHealthState) -> Color {
        switch state {
        case .connected: return PocketTheme.ok
        case .degraded: return PocketTheme.danger
        case .cooldown: return PocketTheme.warn
        case .disabled, .neverConnected: return PocketTheme.textDim
        }
    }
}
#endif
