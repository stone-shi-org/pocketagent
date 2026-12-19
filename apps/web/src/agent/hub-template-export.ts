import {
  ANTHROPIC_PROVIDER_DEFAULTS,
  GEMINI_PROVIDER_DEFAULTS,
  IDEOGRAM_PROVIDER_DEFAULTS,
  OPENAI_PROVIDER_DEFAULTS,
  isApiKeyProviderKind,
  isFixedEndpointProviderKind,
  parseTemplatePayload,
  type ClaudeProviderTemplatePayload,
  type CustomClaudeProviderSummary,
  type HubTemplateKind,
  type HubTemplatePayload,
  type McpRegistrySummary,
  type McpRegistryTemplatePayload,
  type PlannerAgentToolInfo,
  type PlannerModel,
  type PlannerProvider,
  type PlannerProviderTemplateModel,
  type PlannerProviderTemplatePayload,
  type PlannerProviderUsageAssignments,
  type PlannerSettingsDto,
  type PlannerWorkspace,
  type PocketAgentTemplatePayload,
  type SkillTemplatePayload,
} from '@pocketagent/protocol';
import type { ApiClient } from '../api/client.js';

/**
 * PA-109: helpers to export host-side configurations into Hub template payloads.
 *
 * Each function below transforms a backend DTO into the clean, secret-free
 * template payload schema defined in `@pocketagent/protocol` (PA-70).
 */

export function exportPocketAgentPayload(
  workspace: PlannerWorkspace,
  tools: PlannerAgentToolInfo[],
): PocketAgentTemplatePayload {
  return {
    name: workspace.name,
    defaultModelId: workspace.defaultModelId ?? null,
    identityPrompt: workspace.identityPrompt ?? null,
    memoryEnabled: workspace.memoryEnabled,
    mcpEnabled: workspace.mcpEnabled,
    disabledTools: tools.filter((t) => !t.enabled).map((t) => t.name),
  };
}

export function exportMcpRegistryPayload(
  registry: McpRegistrySummary,
): McpRegistryTemplatePayload {
  return {
    name: registry.name,
    transport: registry.transport,
    url: registry.url,
    authKind: registry.authKind,
    headerName: registry.headerName ?? null,
    description: registry.description ?? null,
    enabled: registry.enabled,
  };
}

export function exportClaudeProviderPayload(
  provider: CustomClaudeProviderSummary,
): ClaudeProviderTemplatePayload {
  return {
    name: provider.name,
    ...(provider.providerId ? { providerId: provider.providerId } : {}),
    providerKind: provider.providerKind,
    baseUrl: provider.baseUrl,
    models: provider.models,
    defaultModel: provider.defaultModel,
    smallModel: provider.smallModel ?? null,
    allowUnattended: provider.allowUnattended,
    supportsEffort: provider.supportsEffort,
  };
}

export function exportSkillPayload(
  skill: { slug: string; name: string; description: string; body: string },
): SkillTemplatePayload {
  return {
    slug: skill.slug,
    name: skill.name,
    description: skill.description,
    body: skill.body,
  };
}

export function exportPlannerModelToTemplate(m: PlannerModel): PlannerProviderTemplateModel {
  return {
    modelId: m.modelId,
    label: m.label,
    ...(m.supportsEffort !== undefined ? { supportsEffort: m.supportsEffort } : {}),
    ...(m.defaultEffort !== undefined ? { defaultEffort: m.defaultEffort } : {}),
    ...(m.contextWindow !== undefined ? { contextWindow: m.contextWindow } : {}),
    ...(m.maxOutputTokens !== undefined ? { maxOutputTokens: m.maxOutputTokens } : {}),
    ...(m.promptCaching !== undefined ? { promptCaching: m.promptCaching } : {}),
    ...(m.inputPricePerMTok !== undefined ? { inputPricePerMTok: m.inputPricePerMTok } : {}),
    ...(m.outputPricePerMTok !== undefined ? { outputPricePerMTok: m.outputPricePerMTok } : {}),
    ...(m.cacheReadPricePerMTok !== undefined
      ? { cacheReadPricePerMTok: m.cacheReadPricePerMTok }
      : {}),
    ...(m.cacheWritePricePerMTok !== undefined
      ? { cacheWritePricePerMTok: m.cacheWritePricePerMTok }
      : {}),
    ...(m.supportsImages !== undefined ? { supportsImages: m.supportsImages } : {}),
    ...(m.supportsPdf !== undefined ? { supportsPdf: m.supportsPdf } : {}),
    ...(m.capabilities !== undefined ? { capabilities: m.capabilities } : {}),
    ...(m.sampleRateHz !== undefined ? { sampleRateHz: m.sampleRateHz } : {}),
    ...(m.sttStreamingMode !== undefined ? { sttStreamingMode: m.sttStreamingMode } : {}),
    ...(m.sttHasEou !== undefined ? { sttHasEou: m.sttHasEou } : {}),
    ...(m.sttHasPunctuation !== undefined ? { sttHasPunctuation: m.sttHasPunctuation } : {}),
    ...(m.sttMultilingual !== undefined ? { sttMultilingual: m.sttMultilingual } : {}),
  };
}

export function exportPlannerProviderPayload(
  provider: Pick<PlannerProvider, 'id' | 'label' | 'kind' | 'baseUrl' | 'allowUnattended'> & {
    endpoints?: PlannerProvider['endpoints'];
    grpcUrl?: PlannerProvider['grpcUrl'];
  },
  models: PlannerModel[],
  options?: {
    allowSubscription?: boolean;
    plannerSettings?: Pick<
      PlannerSettingsDto,
      | 'embeddingModelRowId'
      | 'voiceSttModelId'
      | 'voiceTtsModelId'
      | 'geminiLiveModelId'
      | 'titleModelId'
      | 'handwritingModelId'
      | 'stickerImageModelId'
      | 'autocompleteModelId'
    > | null;
  },
): PlannerProviderTemplatePayload {
  if (!options?.allowSubscription && !isApiKeyProviderKind(provider.kind)) {
    throw new Error(
      `Provider "${provider.label}" is a subscription provider (${provider.kind}) and cannot be exported as a Hub template.`,
    );
  }
  const baseUrl =
    provider.baseUrl ||
    (provider.kind === 'openai'
      ? OPENAI_PROVIDER_DEFAULTS.baseUrl
      : provider.kind === 'anthropic'
        ? ANTHROPIC_PROVIDER_DEFAULTS.baseUrl
        : provider.kind === 'gemini'
          ? GEMINI_PROVIDER_DEFAULTS.baseUrl
          : provider.kind === 'ideogram'
            ? IDEOGRAM_PROVIDER_DEFAULTS.baseUrl
            : provider.kind === 'claude-oauth'
            ? 'https://api.anthropic.com'
            : provider.kind === 'codex-oauth'
              ? 'https://chatgpt.com/backend-api'
              : provider.kind === 'antigravity-oauth'
                ? 'https://autopush-cloudaicompanion.sandbox.googleapis.com'
                : '');
  if (!baseUrl) {
    throw new Error(`Provider "${provider.label}" has no baseUrl configured.`);
  }
  const providerModels = models.filter(
    (m) => m.providerId === undefined || m.providerId === provider.id,
  );
  const usageAssignments: PlannerProviderUsageAssignments = {};
  if (options?.plannerSettings) {
    const byRowId = new Map(providerModels.map((m) => [m.id, m.modelId]));
    const assign = (
      rowId: string | null | undefined,
      key: keyof PlannerProviderUsageAssignments,
    ) => {
      if (!rowId) return;
      const upstreamId = byRowId.get(rowId);
      if (upstreamId) usageAssignments[key] = upstreamId;
    };
    assign(options.plannerSettings.embeddingModelRowId, 'embeddingModelId');
    assign(options.plannerSettings.voiceSttModelId, 'voiceSttModelId');
    assign(options.plannerSettings.voiceTtsModelId, 'voiceTtsModelId');
    assign(options.plannerSettings.geminiLiveModelId, 'geminiLiveModelId');
    assign(options.plannerSettings.titleModelId, 'titleModelId');
    assign(options.plannerSettings.handwritingModelId, 'handwritingModelId');
    assign(options.plannerSettings.stickerImageModelId, 'stickerImageModelId');
    assign(options.plannerSettings.autocompleteModelId, 'autocompleteModelId');
  }
  return {
    label: provider.label,
    kind: provider.kind,
    baseUrl,
    ...(provider.grpcUrl ? { grpcUrl: provider.grpcUrl } : {}),
    allowUnattended: provider.allowUnattended,
    ...(provider.endpoints !== undefined && !isFixedEndpointProviderKind(provider.kind)
      ? { endpoints: provider.endpoints }
      : {}),
    models: providerModels.map(exportPlannerModelToTemplate),
    ...(Object.keys(usageAssignments).length > 0 ? { usageAssignments } : {}),
  };
}

export interface ExportableItem {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
}

/**
 * Discovers what candidates exist on a host for a given template kind.
 */
export async function listHostExportableItems(
  client: ApiClient,
  kind: HubTemplateKind,
): Promise<ExportableItem[]> {
  switch (kind) {
    case 'pocket-agent': {
      const res = await client.listPlannerWorkspaces();
      return (res.workspaces ?? []).map((w) => ({
        id: w.id,
        label: w.name,
      }));
    }
    case 'mcp-registry': {
      const res = await client.listMcpRegistries();
      return (res.registries ?? []).map((r) => ({
        id: r.id,
        label: r.name,
        description: r.description ?? undefined,
      }));
    }
    case 'claude-provider': {
      const res = await client.listCustomClaudeProviders();
      return (res.providers ?? []).map((p) => ({
        id: p.id,
        label: p.name,
        description: p.baseUrl,
      }));
    }
    case 'skill': {
      const res = await client.listPlannerSkills();
      const globals = (res.skills ?? []).filter(
        (s) => s.source === 'global' || s.id.startsWith('global:'),
      );
      return globals.map((s) => ({
        id: s.id,
        label: s.name,
        description: s.description,
      }));
    }
    case 'planner-provider': {
      const res = await client.listPlannerProviders();
      return (res.providers ?? [])
        .filter(
          (p) =>
            isApiKeyProviderKind(p.kind ?? 'openai-compatible') && p.baseUrl.trim().length > 0,
        )
        .map((p) => ({
          id: p.id,
          label: p.label,
          description: p.baseUrl,
        }));
    }
  }
}

export interface HostExportDraft {
  readonly defaultName: string;
  readonly defaultDescription: string;
  readonly payload: HubTemplatePayload['payload'];
}

/**
 * Fetches the full resource from the host and returns a verified template payload
 * and default template name/description.
 */
export async function fetchHostExportDraft(
  client: ApiClient,
  kind: HubTemplateKind,
  itemId: string | null,
  hostLabel: string,
): Promise<HostExportDraft> {
  switch (kind) {
    case 'pocket-agent': {
      const workspacesRes = await client.listPlannerWorkspaces();
      const workspace = (workspacesRes.workspaces ?? []).find((w) => w.id === itemId);
      if (!workspace) {
        throw new Error(`Pocket Agent workspace not found: ${itemId}`);
      }
      const toolsRes = await client.listPlannerAgentTools(workspace.id);
      const payload = exportPocketAgentPayload(workspace, toolsRes.tools ?? []);
      const parsed = parseTemplatePayload(kind, payload);
      if (!parsed.ok) throw new Error(parsed.message);
      return {
        defaultName: workspace.name,
        defaultDescription: `Exported from ${hostLabel}`,
        payload: parsed.value.payload,
      };
    }
    case 'mcp-registry': {
      const registriesRes = await client.listMcpRegistries();
      const registry = (registriesRes.registries ?? []).find(
        (r) => r.id === itemId || r.name === itemId,
      );
      if (!registry) {
        throw new Error(`MCP registry not found: ${itemId}`);
      }
      const payload = exportMcpRegistryPayload(registry);
      const parsed = parseTemplatePayload(kind, payload);
      if (!parsed.ok) throw new Error(parsed.message);
      return {
        defaultName: registry.name,
        defaultDescription: registry.description || `Exported from ${hostLabel}`,
        payload: parsed.value.payload,
      };
    }
    case 'claude-provider': {
      const providersRes = await client.listCustomClaudeProviders();
      const provider = (providersRes.providers ?? []).find(
        (p) => p.id === itemId || p.name === itemId,
      );
      if (!provider) {
        throw new Error(`Claude provider not found: ${itemId}`);
      }
      const payload = exportClaudeProviderPayload(provider);
      const parsed = parseTemplatePayload(kind, payload);
      if (!parsed.ok) throw new Error(parsed.message);
      return {
        defaultName: provider.name,
        defaultDescription: `Exported from ${hostLabel}`,
        payload: parsed.value.payload,
      };
    }
    case 'skill': {
      if (!itemId) throw new Error('A skill id is required');
      const skill = await client.getPlannerSkill(itemId);
      const payload = exportSkillPayload(skill);
      const parsed = parseTemplatePayload(kind, payload);
      if (!parsed.ok) throw new Error(parsed.message);
      return {
        defaultName: skill.name,
        defaultDescription: skill.description || `Exported from ${hostLabel}`,
        payload: parsed.value.payload,
      };
    }
    case 'planner-provider': {
      const providersRes = await client.listPlannerProviders();
      const list = providersRes.providers ?? [];
      const provider = itemId
        ? list.find((p) => p.id === itemId || p.label === itemId)
        : list[0];
      if (!provider) {
        throw new Error(`Pocket Agent provider not found: ${itemId ?? 'default'}`);
      }
      const [modelsRes, plannerSettings] = await Promise.all([
        client.listPlannerModels(provider.id),
        typeof client.getPlannerSettings === 'function'
          ? client.getPlannerSettings().catch(() => null)
          : Promise.resolve(null),
      ]);
      const payload = exportPlannerProviderPayload(provider, modelsRes.models ?? [], {
        plannerSettings,
      });
      const parsed = parseTemplatePayload(kind, payload, provider.label);
      if (!parsed.ok) throw new Error(parsed.message);
      return {
        defaultName: provider.label,
        defaultDescription: `Exported from ${hostLabel}`,
        payload: parsed.value.payload,
      };
    }
  }
}

/**
 * Fetches export drafts for all items of a given template kind on a host.
 */
export async function fetchAllHostExportDrafts(
  client: ApiClient,
  kind: HubTemplateKind,
  hostLabel: string,
): Promise<HostExportDraft[]> {
  const items = await listHostExportableItems(client, kind);
  const drafts: HostExportDraft[] = [];
  for (const item of items) {
    const draft = await fetchHostExportDraft(client, kind, item.id, hostLabel);
    drafts.push(draft);
  }
  return drafts;
}

