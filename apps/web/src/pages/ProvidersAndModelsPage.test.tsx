import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  ANTIGRAVITY_OAUTH_PROVIDER_DISCLOSURE,
  CLAUDE_OAUTH_PROVIDER_DISCLOSURE,
  CODEX_OAUTH_PROVIDER_DISCLOSURE,
  type AutocompleteStatsResponse,
  type PlannerModel,
  type PlannerProvider,
} from '@pocketagent/protocol';
import { api, type ApiClient } from '../api/client.js';
import { exportPlannerProviderPayload } from '../agent/hub-template-export.js';
import { ProvidersImporter } from '../agent/providers-import.js';
import {
  AddProviderForm,
  AutocompleteModelSection,
  EmbeddingsUsageSection,
  GeminiLiveUsageSection,
  HandwritingModelUsageSection,
  ImageGenerationUsageSection,
  ModelLabelEditor,
  PlannerModelRow,
  PlannerProviderSection,
  ProviderFilterPills,
  ProvidersAndModelsPage,
  STT_STREAMING_MODE_LABELS,
  TitleModelUsageSection,
  VoiceUsageSection,
  autocompleteModeSummary,
  autocompleteModelDisclosure,
  autocompleteSourceLabel,
  buildNoteDictationSettingsPatch,
  buildPlannerProviderSavePatch,
  buildSttAwareModelPatch,
  computeDiscoveredModelSuggestions,
  computeModelSuggestions,
  defaultCapabilitiesForNewModel,
  filterAutocompleteStats,
  formatCompactTokenCount,
  formatEstimatedCostUsd,
  formatTokenBreakdownTooltip,
  formatTokenInOut,
  inferAudioRoleFromModelId,
  providerKindRequiresBaseUrl,
  providerMatchesFilter,
  resolveAutocompleteModelLatencyMs,
} from './ProvidersAndModelsPage.js';

const sampleProvider: PlannerProvider = {
  id: 'prov-1',
  label: 'OpenRouter',
  kind: 'openai-compatible',
  baseUrl: 'https://openrouter.ai/api/v1',
  hasApiKey: true,
  keyUnreadable: false,
  allowUnattended: false,
  sortOrder: 0,
  createdAt: 1_000,
  lastTestedAt: null,
  lastError: null,
};

const sampleModel: PlannerModel = {
  id: 'mod-1',
  providerId: 'prov-1',
  modelId: 'anthropic/claude-sonnet-4-6',
  label: 'Claude Sonnet 4.6',
  supportsEffort: true,
  defaultEffort: null,
  contextWindow: 200_000,
  maxOutputTokens: 16_384,
  promptCaching: true,
  inputPricePerMTok: 3,
  outputPricePerMTok: 15,
  cacheReadPricePerMTok: 0.3,
  cacheWritePricePerMTok: 3.75,
  supportsImages: true,
  supportsPdf: true,
  sortOrder: 0,
  createdAt: 1_000,
};

describe('ProvidersAndModelsPage (PA-132, PA-148, PA-152)', () => {
  it('renders Providers & Models Catalog on the left and grouped Feature Usage Assignments on the right with zero duplicate URL/key/text-model inputs', () => {
    const html = renderToStaticMarkup(
      <ProvidersAndModelsPage onApiError={vi.fn()} onBack={vi.fn()} />,
    );

    expect(html).toContain('<h2>Providers and Models</h2>');
    expect(html).toContain('<h3>Providers &amp; Models Catalog</h3>');
    expect(html).toContain('data-testid="providers-catalog-column"');
    expect(html).toContain('data-testid="feature-usage-column"');
    expect(html).toContain('Text &amp; Chat');
    expect(html).toContain('<h3>Chat titles</h3>');
    expect(html).toContain('<h3>Autocomplete model</h3>');
    expect(html).toContain('<h3>Handwriting recognition</h3>');
    expect(html).toContain('<h3>Image generation &amp; editing (Stickers, generate_image, edit_image)</h3>');
    expect(html).toContain('<h3>Embeddings</h3>');
    expect(html).toContain('Voice &amp; Realtime');
    expect(html).toContain('<h3>Voice Input &amp; Talk-Back</h3>');
    expect(html).toContain('<h3>Realtime Voice (Gemini Live)</h3>');
    expect(html).toContain('title="Export all providers, models, embeddings, voice, and code agents to JSON"');
    expect(html).toContain('title="Import providers and models from JSON"');

    // Acceptance criterion: zero raw URLs, API key fields, or free-text model ID inputs in the Usage Assignments column
    const usageColStart = html.indexOf('data-testid="feature-usage-column"');
    expect(usageColStart).toBeGreaterThan(-1);
    const usageHtml = html.slice(usageColStart);
    expect(usageHtml).not.toContain('type="password"');
    expect(usageHtml).not.toContain('planner-embedding-base-url');
    expect(usageHtml).not.toContain('planner-embedding-api-key');
    expect(usageHtml).not.toContain('planner-embedding-model-id');
    expect(usageHtml).not.toContain('Live STT URL');
    expect(usageHtml).not.toContain('planner-gemini-api-key');
    expect(usageHtml).not.toContain('planner-gemini-model');
  });

  it('exposes ModelLabelEditor and computeModelSuggestions', () => {
    const html = renderToStaticMarkup(
      <ModelLabelEditor
        label="Sonnet"
        modelId="claude-3-5-sonnet"
        disabled={false}
        onSave={vi.fn()}
      />,
    );
    expect(html).toContain('<span>Sonnet</span>');
    expect(
      computeModelSuggestions(['gpt-4o', 'gpt-4o-mini'], new Set(['gpt-4o']), 'gpt', true),
    ).toEqual(['gpt-4o-mini']);
  });

  it('renders a compact one-line model row by default and expands details with Save/Cancel when editing (PA-152)', () => {
    const compactHtml = renderToStaticMarkup(
      <PlannerModelRow
        model={sampleModel}
        busy={false}
        onSave={vi.fn()}
        onTest={vi.fn()}
        onRemove={vi.fn()}
      />,
    );

    expect(compactHtml).toContain('Claude Sonnet 4.6');
    expect(compactHtml).toContain('(anthropic/claude-sonnet-4-6)');
    expect(compactHtml).toContain('aria-label="Edit Claude Sonnet 4.6"');
    expect(compactHtml).not.toContain('planner-model-detail');
    expect(compactHtml).not.toContain('per 1M tokens');
    expect(compactHtml).not.toContain('>Save<');
    expect(compactHtml).not.toContain('>Cancel<');

    const editingHtml = renderToStaticMarkup(
      <PlannerModelRow
        model={sampleModel}
        busy={false}
        initialEditing={true}
        onSave={vi.fn()}
        onTest={vi.fn()}
        onRemove={vi.fn()}
      />,
    );

    expect(editingHtml).toContain('planner-model-detail');
    expect(editingHtml).toContain('aria-label="Model name for anthropic/claude-sonnet-4-6"');
    expect(editingHtml).toContain('value="200000"');
    expect(editingHtml).toContain('value="16384"');
    expect(editingHtml).toContain('per 1M tokens');
    expect(editingHtml).toContain('>Save<');
    expect(editingHtml).toContain('>Cancel<');
  });

  it('supports collapsing both the provider section and its models section (PA-152)', () => {
    const stubApi = {} as ApiClient;
    const baseProps = {
      api: stubApi,
      provider: sampleProvider,
      hasLocalAgyAuth: false,
      models: [sampleModel],
      busy: false,
      testingAll: false,
      testResults: {},
      onSaveProvider: vi.fn(),
      onReload: vi.fn(async () => {}),
      onDeleteProvider: vi.fn(),
      onExportProvider: vi.fn(),
      onDiscoverModels: vi.fn(async () => ({ modelIds: [] })),
      onAddModel: vi.fn(),
      onSetModelLimit: vi.fn(),
      onRemoveModel: vi.fn(),
      onDeleteAllModels: vi.fn(),
      onTestModel: vi.fn(),
      onTestAllModels: vi.fn(),
      onApiError: vi.fn(),
      onError: vi.fn(),
    };

    const expandedHtml = renderToStaticMarkup(<PlannerProviderSection {...baseProps} />);
    expect(expandedHtml).toContain('aria-label="Collapse provider OpenRouter"');
    expect(expandedHtml).toContain('aria-label="Collapse models for OpenRouter"');
    expect(expandedHtml).toContain('Claude Sonnet 4.6');

    const modelsCollapsedHtml = renderToStaticMarkup(
      <PlannerProviderSection {...baseProps} initialModelsExpanded={false} />,
    );
    expect(modelsCollapsedHtml).toContain('aria-label="Expand models for OpenRouter"');
    expect(modelsCollapsedHtml).toContain('>Base URL<');
    expect(modelsCollapsedHtml).toContain('/v1/chat/completions');
    expect(modelsCollapsedHtml).toContain('/v1/messages');
    expect(modelsCollapsedHtml).not.toContain('Claude Sonnet 4.6');

    const providerCollapsedHtml = renderToStaticMarkup(
      <PlannerProviderSection {...baseProps} initialExpanded={false} />,
    );
    expect(providerCollapsedHtml).toContain('aria-label="Expand provider OpenRouter"');
    expect(providerCollapsedHtml).toContain('1 model · Endpoint configured · API key set');
    expect(providerCollapsedHtml).not.toContain('>Base URL<');
    expect(providerCollapsedHtml).not.toContain('Claude Sonnet 4.6');
  });

  it('renders drag handles and supports is-dragging and drag-over states for providers and models (PA-158)', () => {
    const stubApi = {} as ApiClient;
    const baseProps = {
      api: stubApi,
      provider: sampleProvider,
      hasLocalAgyAuth: false,
      models: [sampleModel],
      busy: false,
      testingAll: false,
      testResults: {},
      onSaveProvider: vi.fn(),
      onReload: vi.fn(async () => {}),
      onDeleteProvider: vi.fn(),
      onExportProvider: vi.fn(),
      onDiscoverModels: vi.fn(async () => ({ modelIds: [] })),
      onAddModel: vi.fn(),
      onSetModelLimit: vi.fn(),
      onRemoveModel: vi.fn(),
      onDeleteAllModels: vi.fn(),
      onTestModel: vi.fn(),
      onTestAllModels: vi.fn(),
      onApiError: vi.fn(),
      onError: vi.fn(),
    };

    const defaultHtml = renderToStaticMarkup(<PlannerProviderSection {...baseProps} />);
    expect(defaultHtml).toContain('aria-label="Drag to reorder provider OpenRouter"');
    expect(defaultHtml).toContain('aria-label="Drag to reorder model Claude Sonnet 4.6"');
    expect(defaultHtml).toContain('planner-drag-handle');
    expect(defaultHtml).not.toContain('is-dragging');
    expect(defaultHtml).not.toContain('drag-over');

    const draggingProviderHtml = renderToStaticMarkup(
      <PlannerProviderSection {...baseProps} isDragging={true} />,
    );
    expect(draggingProviderHtml).toContain('planner-section is-dragging');

    const dragOverProviderHtml = renderToStaticMarkup(
      <PlannerProviderSection {...baseProps} isDragOver={true} />,
    );
    expect(dragOverProviderHtml).toContain('planner-section drag-over');

    const modelRowDraggingHtml = renderToStaticMarkup(
      <PlannerModelRow
        model={sampleModel}
        busy={false}
        isDragging={true}
        onSave={vi.fn()}
        onTest={vi.fn()}
        onRemove={vi.fn()}
      />,
    );
    expect(modelRowDraggingHtml).toContain('planner-model-item is-dragging');

    const modelRowDragOverHtml = renderToStaticMarkup(
      <PlannerModelRow
        model={sampleModel}
        busy={false}
        isDragOver={true}
        onSave={vi.fn()}
        onTest={vi.fn()}
        onRemove={vi.fn()}
      />,
    );
    expect(modelRowDragOverHtml).toContain('planner-model-item drag-over');
  });

  it('PA-244: renders AutocompleteModelSection excluding subscription providers, with base URL privacy disclosure and latency', () => {
    const subProviders: PlannerProvider[] = [
      {
        ...sampleProvider,
        id: 'prov-claude-sub',
        label: 'Claude Sub',
        kind: 'claude-oauth',
        baseUrl: 'https://api.anthropic.com',
      },
      {
        ...sampleProvider,
        id: 'prov-codex-sub',
        label: 'Codex Sub',
        kind: 'codex-oauth',
        baseUrl: 'https://chatgpt.com/backend-api',
      },
      {
        ...sampleProvider,
        id: 'prov-agy-sub',
        label: 'Antigravity Sub',
        kind: 'antigravity-oauth',
        baseUrl: 'https://cloudcode-pa.googleapis.com',
      },
    ];
    const omniProvider: PlannerProvider = {
      ...sampleProvider,
      id: 'prov-omni',
      label: 'OmniRoute',
      kind: 'openai-compatible',
      baseUrl: 'http://omniroute.local/v1',
    };
    const omniModel: PlannerModel = {
      ...sampleModel,
      id: 'mod-qwen',
      providerId: 'prov-omni',
      modelId: 'llamacpp/qwen2.5-0.5b',
      label: 'Qwen 2.5 0.5B',
    };
    const subModels: PlannerModel[] = subProviders.map((p, idx) => ({
      ...sampleModel,
      id: `mod-sub-${idx}`,
      providerId: p.id,
      modelId: `sub-model-${idx}`,
      label: `Sub Model ${idx}`,
    }));

    const allProviders = [omniProvider, ...subProviders];
    const allModels = [omniModel, ...subModels];

    // Disabled state: no disclosure, no latency row, subscription providers excluded from picker
    const disabledHtml = renderToStaticMarkup(
      <AutocompleteModelSection
        autocompleteModelId={null}
        latencyMs={null}
        models={allModels}
        providers={allProviders}
        disabled={false}
        onChange={vi.fn()}
      />,
    );
    expect(disabledHtml).toContain('Qwen 2.5 0.5B');
    expect(disabledHtml).toContain('OmniRoute — http://omniroute.local/v1');
    expect(disabledHtml).not.toContain('Sub Model 0');
    expect(disabledHtml).not.toContain('Sub Model 1');
    expect(disabledHtml).not.toContain('Sub Model 2');
    expect(disabledHtml).not.toContain('autocomplete-model-disclosure');
    expect(disabledHtml).not.toContain('autocomplete-model-latency');

    // Configured state: disclosure shows base URL + drafts/context wording, plus measured latency
    const configuredHtml = renderToStaticMarkup(
      <AutocompleteModelSection
        autocompleteModelId="mod-qwen"
        latencyMs={118}
        models={allModels}
        providers={allProviders}
        disabled={false}
        onChange={vi.fn()}
      />,
    );
    expect(configuredHtml).toContain('autocomplete-model-disclosure');
    expect(configuredHtml).toContain('http://omniroute.local/v1');
    expect(configuredHtml).toMatch(/Drafts and recent prompt context are sent to OmniRoute/i);
    expect(configuredHtml).toContain('Last measured latency: 118 ms');

    // PA-311 / PA-312: optional Notes inline mode and context selectors rendered when callbacks provided
    const withNotesHtml = renderToStaticMarkup(
      <AutocompleteModelSection
        autocompleteModelId="mod-qwen"
        noteAutocompleteMode="manual"
        noteAutocompleteContextLevel="rich"
        latencyMs={118}
        models={allModels}
        providers={allProviders}
        disabled={false}
        onChange={vi.fn()}
        onChangeNoteAutocompleteMode={vi.fn()}
        onChangeNoteAutocompleteContextLevel={vi.fn()}
      />,
    );
    expect(withNotesHtml).toContain('data-testid="planner-note-autocomplete-mode"');
    expect(withNotesHtml).toContain('Manual (Alt+\\)');
    expect(withNotesHtml).toContain('data-testid="planner-note-autocomplete-context-level"');
    expect(withNotesHtml).toContain('Notes context');

    // Pure helper checks
    expect(autocompleteModelDisclosure('mod-qwen', allModels, allProviders)).toContain(
      'http://omniroute.local/v1',
    );
    expect(
      resolveAutocompleteModelLatencyMs('mod-qwen', 180, {
        'mod-qwen': { ok: true, message: 'ok', latencyMs: 95 },
      }),
    ).toBe(95);
    expect(resolveAutocompleteModelLatencyMs('mod-qwen', 180, {})).toBe(180);
    expect(resolveAutocompleteModelLatencyMs(null, 180, {})).toBeNull();
  });

  it('PA-245: renders Request type selector, effective-mode reason, non-reasoning tip, and OmniRoute route guidance', () => {
    const omniProvider: PlannerProvider = {
      ...sampleProvider,
      id: 'prov-omni',
      label: 'OmniRoute',
      kind: 'openai-compatible',
      baseUrl: 'https://omniroute.local/v1',
    };
    const omniModel: PlannerModel = {
      ...sampleModel,
      id: 'mod-ds',
      providerId: 'prov-omni',
      modelId: 'ds/deepseek-flash-none',
      label: 'DeepSeek Flash (none)',
    };

    // Disabled state: Request type selector is rendered next to the picker and disabled; no status line
    const disabledHtml = renderToStaticMarkup(
      <AutocompleteModelSection
        autocompleteModelId={null}
        requestType="auto"
        effectiveMode={null}
        detectionReason={null}
        latencyMs={null}
        models={[omniModel]}
        providers={[omniProvider]}
        disabled={false}
        onChange={vi.fn()}
        onChangeRequestType={vi.fn()}
      />,
    );
    expect(disabledHtml).toContain('id="planner-autocomplete-request-type"');
    expect(disabledHtml).toContain('>Auto<');
    expect(disabledHtml).toContain('>Plain completion<');
    expect(disabledHtml).toContain('>Chat<');
    expect(disabledHtml).toContain('ds/deepseek-flash-none');
    expect(disabledHtml).toContain('agy/');
    expect(disabledHtml).toContain('antigravity/');
    expect(disabledHtml).toContain('cc/');
    expect(disabledHtml).toContain('claude/');
    expect(disabledHtml).toContain('gweb/');
    expect(disabledHtml).not.toContain('autocomplete-mode-status');

    // Configured with Auto -> Chat (rewritten_to_chat)
    const omniAutoHtml = renderToStaticMarkup(
      <AutocompleteModelSection
        autocompleteModelId="mod-ds"
        requestType="auto"
        effectiveMode="chat"
        detectionReason="rewritten_to_chat"
        latencyMs={245}
        models={[omniModel]}
        providers={[omniProvider]}
        disabled={false}
        onChange={vi.fn()}
        onChangeRequestType={vi.fn()}
      />,
    );
    expect(omniAutoHtml).toContain('autocomplete-mode-status');
    expect(omniAutoHtml).toContain('Using: Chat. This endpoint converts plain completions to chat.');

    // Pure helper checks for every detection reason and manual mode
    expect(
      autocompleteModeSummary({
        autocompleteModelId: 'mod-ds',
        requestType: 'auto',
        effectiveMode: 'chat',
        detectionReason: 'unsupported_endpoint',
      }),
    ).toBe('Using: Chat. This endpoint does not support plain completions.');
    expect(
      autocompleteModeSummary({
        autocompleteModelId: 'mod-ds',
        requestType: 'auto',
        effectiveMode: 'chat',
        detectionReason: 'unrecognized_response',
      }),
    ).toContain('base URL probably needs a /v1 suffix');
    expect(
      autocompleteModeSummary({
        autocompleteModelId: 'mod-ds',
        requestType: 'auto',
        effectiveMode: 'chat',
        detectionReason: 'assistant_reply',
      }),
    ).toBe('Using: Chat. This endpoint converts plain completions to chat.');
    expect(
      autocompleteModeSummary({
        autocompleteModelId: 'mod-ds',
        requestType: 'auto',
        effectiveMode: 'completions',
        detectionReason: 'probe_plain',
      }),
    ).toBe('Using: Plain completion. This endpoint supports direct text completions.');
    expect(
      autocompleteModeSummary({
        autocompleteModelId: 'mod-ds',
        requestType: 'completions',
        effectiveMode: 'completions',
        detectionReason: 'manual',
      }),
    ).toBe('Using: Plain completion. Selected manually (no fallback to chat).');
    expect(
      autocompleteModeSummary({
        autocompleteModelId: 'mod-ds',
        requestType: 'chat',
        effectiveMode: 'chat',
        detectionReason: 'manual',
      }),
    ).toBe('Using: Chat. Selected manually.');
    expect(
      autocompleteModeSummary({
        autocompleteModelId: 'mod-ds',
        requestType: 'auto',
        effectiveMode: null,
        detectionReason: null,
        probing: true,
      }),
    ).toBe('Detecting request type…');
    expect(
      autocompleteModeSummary({
        autocompleteModelId: null,
        requestType: 'auto',
        effectiveMode: null,
        detectionReason: null,
      }),
    ).toBeNull();
  });

  it('PA-246: renders 7-day autocomplete metrics table, Download/Clear buttons, and autocompleteLogText switch with disclosure', () => {
    const statsHtml = renderToStaticMarkup(
      <AutocompleteModelSection
        autocompleteModelId="mod-ds"
        requestType="auto"
        effectiveMode="chat"
        detectionReason="rewritten_to_chat"
        latencyMs={140}
        logText={false}
        stats={{
          days: 7,
          sinceDay: '2026-12-03',
          untilDay: '2026-12-09',
          eventCount: 15,
          totals: {
            shown: 14,
            acceptedFull: 6,
            acceptedPartial: 2,
            acceptedChars: 180,
            dismissed: 2,
            typedThrough: 3,
            typedThroughChars: 42,
            diverged: 1,
            promptTokens: 142_000,
            completionTokens: 3_800,
            cacheReadTokens: 85_200,
            cacheWriteTokens: 1_000,
            usageRequests: 10,
            estimatedCostUsd: 0.0142,
          },
          rows: [
            {
              surface: 'prompt',
              source: 'history',
              modelId: null,
              modelLabel: null,
              providerLabel: null,
              wireMode: null,
              contextLevel: 'basic',
              shown: 10,
              acceptedFull: 5,
              acceptedPartial: 1,
              acceptedChars: 140,
              dismissed: 1,
              typedThrough: 2,
              typedThroughChars: 30,
              diverged: 1,
              acceptedRate: 0.6,
              typedThroughRate: 0.2,
              dismissedRate: 0.1,
              requests: {
                total: 0,
                answered: 0,
                empty: 0,
                filtered: 0,
                error: 0,
                timeout: 0,
                skipped: 0,
                warmup: 0,
                emptyRate: null,
                errorRate: null,
                emptyOrErrorRate: null,
              },
              latencyP50Ms: null,
              latencyP95Ms: null,
              promptTokens: 0,
              completionTokens: 0,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              usageRequests: 0,
              estimatedCostUsd: null,
            },
            {
              surface: 'prompt',
              source: 'model',
              modelId: 'mod-ds',
              modelLabel: 'DeepSeek Flash (none)',
              providerLabel: 'OmniRoute',
              wireMode: 'chat-completions',
              contextLevel: 'basic',
              shown: 4,
              acceptedFull: 1,
              acceptedPartial: 1,
              acceptedChars: 40,
              dismissed: 1,
              typedThrough: 1,
              typedThroughChars: 12,
              diverged: 0,
              acceptedRate: 0.5,
              typedThroughRate: 0.25,
              dismissedRate: 0.25,
              requests: {
                total: 10,
                answered: 7,
                empty: 1,
                filtered: 1,
                error: 1,
                timeout: 0,
                skipped: 0,
                warmup: 2,
                emptyRate: 0.2,
                errorRate: 0.1,
                emptyOrErrorRate: 0.3,
              },
              latencyP50Ms: 125,
              latencyP95Ms: 410,
              promptTokens: 142_000,
              completionTokens: 3_800,
              cacheReadTokens: 85_200,
              cacheWriteTokens: 1_000,
              usageRequests: 10,
              estimatedCostUsd: 0.0142,
            },
          ],
        }}
        models={[
          {
            ...sampleModel,
            id: 'mod-ds',
            providerId: 'prov-omni',
            modelId: 'ds/deepseek-flash-none',
            label: 'DeepSeek Flash (none)',
          },
        ]}
        providers={[
          {
            ...sampleProvider,
            id: 'prov-omni',
            label: 'OmniRoute',
            kind: 'openai-compatible',
            baseUrl: 'https://omniroute.local/v1',
          },
        ]}
        disabled={false}
        onChange={vi.fn()}
        onChangeRequestType={vi.fn()}
        onToggleLogText={vi.fn()}
        onDownloadEvents={vi.fn()}
        onClearMetrics={vi.fn()}
      />,
    );

    expect(statsHtml).toContain('autocomplete-metrics-table');
    expect(statsHtml).toContain('Metrics (last 7 days)');
    expect(statsHtml).toContain('History');
    expect(statsHtml).toContain('60%');
    expect(statsHtml).toContain('20%');
    expect(statsHtml).toContain('10%');
    expect(statsHtml).toContain('DeepSeek Flash (none)');
    expect(statsHtml).toContain('OmniRoute · Chat · basic');
    expect(statsHtml).toContain('20% / 10%');
    expect(statsHtml).toContain('125 / 410 ms');
    expect(statsHtml).toContain('Download event log');
    expect(statsHtml).toContain('Clear metrics');
    expect(statsHtml).toContain('autocomplete-log-text-toggle');
    expect(statsHtml).toContain('autocomplete-log-text-disclosure');
    expect(statsHtml).toContain('never in server logs');
    expect(statsHtml).toContain('Tokens (in / out)');
    expect(statsHtml).toContain('142k / 3.8k');
    expect(statsHtml).toContain('autocomplete-metrics-totals');
    expect(statsHtml).toContain('$0.0142');
  });

  it('PA-308: formats Tokens (in / out) column, placeholders, tooltips, and totals footer row (with and without cost)', () => {
    expect(formatCompactTokenCount(0)).toBe('0');
    expect(formatCompactTokenCount(512)).toBe('512');
    expect(formatCompactTokenCount(1_000)).toBe('1k');
    expect(formatCompactTokenCount(3_800)).toBe('3.8k');
    expect(formatCompactTokenCount(9_950)).toBe('10k');
    expect(formatCompactTokenCount(142_000)).toBe('142k');
    expect(formatCompactTokenCount(999_500)).toBe('1M');
    expect(formatCompactTokenCount(1_250_000)).toBe('1.3M');

    expect(formatEstimatedCostUsd(null)).toBeNull();
    expect(formatEstimatedCostUsd(0)).toBe('$0.0000');
    expect(formatEstimatedCostUsd(0.00002)).toBe('<$0.0001');
    expect(formatEstimatedCostUsd(0.0142)).toBe('$0.0142');

    expect(formatTokenInOut(142_000, 3_800, 10, 'model')).toBe('142k / 3.8k');
    expect(formatTokenInOut(0, 0, 1, 'model')).toBe('0 / 0');
    expect(formatTokenInOut(0, 0, 0, 'model')).toBe('—');
    expect(formatTokenInOut(100, 20, 5, 'history')).toBe('—');

    expect(
      formatTokenBreakdownTooltip({
        promptTokens: 100,
        completionTokens: 20,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        usageRequests: 1,
        warmup: 0,
        estimatedCostUsd: null,
        source: 'history',
      }),
    ).toBeUndefined();
    expect(
      formatTokenBreakdownTooltip({
        promptTokens: 0,
        completionTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        usageRequests: 0,
        warmup: 0,
        estimatedCostUsd: null,
        source: 'model',
      }),
    ).toBeUndefined();
    expect(
      formatTokenBreakdownTooltip({
        promptTokens: 142_000,
        completionTokens: 3_800,
        cacheReadTokens: 85_200,
        cacheWriteTokens: 1_000,
        usageRequests: 100,
        warmup: 4,
        estimatedCostUsd: 0.0142,
        source: 'model',
      }),
    ).toBe(
      'Prompt: 142,000, Generated: 3,800 · Cached input: 85,200 (60% hit), cache write: 1,000 · Avg/req: 1,420 in / 38 out (100 calls) · Warmup/probe: 4 · Est. cost: $0.0142',
    );
    const partialTooltip = formatTokenBreakdownTooltip({
      promptTokens: 10_000,
      completionTokens: 500,
      cacheReadTokens: 2_000,
      cacheWriteTokens: 0,
      usageRequests: 5,
      warmup: 1,
      estimatedCostUsd: 0.005,
      partialCost: true,
    });
    expect(partialTooltip).toContain('Est. cost (priced models): $0.0050');
    expect(partialTooltip).not.toContain('cache write');

    // Render table with: local source, priced model with usage, unpriced model without usage
    const htmlWithCost = renderToStaticMarkup(
      <AutocompleteModelSection
        autocompleteModelId="mod-1"
        latencyMs={90}
        models={[]}
        providers={[]}
        stats={{
          days: 7,
          sinceDay: '2026-12-12',
          untilDay: '2026-12-18',
          eventCount: 2,
          totals: {
            shown: 10,
            acceptedFull: 5,
            acceptedPartial: 0,
            acceptedChars: 50,
            dismissed: 2,
            typedThrough: 1,
            typedThroughChars: 5,
            diverged: 0,
            promptTokens: 142_000,
            completionTokens: 3_800,
            cacheReadTokens: 71_000,
            cacheWriteTokens: 0,
            usageRequests: 10,
            estimatedCostUsd: 0.0123,
          },
          rows: [
            {
              surface: 'prompt',
              source: 'history',
              modelId: null,
              modelLabel: null,
              providerLabel: null,
              wireMode: null,
              contextLevel: 'basic',
              shown: 5,
              acceptedFull: 3,
              acceptedPartial: 0,
              acceptedChars: 30,
              dismissed: 1,
              typedThrough: 0,
              typedThroughChars: 0,
              diverged: 0,
              acceptedRate: 0.6,
              typedThroughRate: 0,
              dismissedRate: 0.2,
              requests: {
                total: 0,
                answered: 0,
                empty: 0,
                filtered: 0,
                error: 0,
                timeout: 0,
                skipped: 0,
                warmup: 0,
                emptyRate: null,
                errorRate: null,
                emptyOrErrorRate: null,
              },
              latencyP50Ms: null,
              latencyP95Ms: null,
              promptTokens: 0,
              completionTokens: 0,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              usageRequests: 0,
              estimatedCostUsd: null,
            },
            {
              surface: 'prompt',
              source: 'model',
              modelId: 'mod-1',
              modelLabel: 'Priced Model',
              providerLabel: 'Cloud',
              wireMode: 'chat-completions',
              contextLevel: 'basic',
              shown: 5,
              acceptedFull: 2,
              acceptedPartial: 0,
              acceptedChars: 20,
              dismissed: 1,
              typedThrough: 1,
              typedThroughChars: 5,
              diverged: 0,
              acceptedRate: 0.4,
              typedThroughRate: 0.2,
              dismissedRate: 0.2,
              requests: {
                total: 10,
                answered: 8,
                empty: 1,
                filtered: 0,
                error: 1,
                timeout: 0,
                skipped: 0,
                warmup: 3,
                emptyRate: 0.1,
                errorRate: 0.1,
                emptyOrErrorRate: 0.2,
              },
              latencyP50Ms: 100,
              latencyP95Ms: 200,
              promptTokens: 142_000,
              completionTokens: 3_800,
              cacheReadTokens: 71_000,
              cacheWriteTokens: 0,
              usageRequests: 10,
              estimatedCostUsd: 0.0123,
            },
            {
              surface: 'prompt',
              source: 'model',
              modelId: 'mod-2',
              modelLabel: 'No-Usage Model',
              providerLabel: 'Local',
              wireMode: 'completions',
              contextLevel: 'basic',
              shown: 0,
              acceptedFull: 0,
              acceptedPartial: 0,
              acceptedChars: 0,
              dismissed: 0,
              typedThrough: 0,
              typedThroughChars: 0,
              diverged: 0,
              acceptedRate: null,
              typedThroughRate: null,
              dismissedRate: null,
              requests: {
                total: 2,
                answered: 2,
                empty: 0,
                filtered: 0,
                error: 0,
                timeout: 0,
                skipped: 0,
                warmup: 0,
                emptyRate: 0,
                errorRate: 0,
                emptyOrErrorRate: 0,
              },
              latencyP50Ms: 50,
              latencyP95Ms: 60,
              promptTokens: 0,
              completionTokens: 0,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              usageRequests: 0,
              estimatedCostUsd: null,
            },
          ],
        }}
        disabled={false}
        onChange={vi.fn()}
      />,
    );
    expect(htmlWithCost).toMatch(/data-source="history"[\s\S]*?autocomplete-metrics-tokens">—<\/td>/);
    expect(htmlWithCost).toMatch(/data-model-id="mod-2"[\s\S]*?autocomplete-metrics-tokens">—<\/td>/);
    expect(htmlWithCost).toContain('142k / 3.8k');
    expect(htmlWithCost).toContain('Cached input: 71,000 (50% hit)');
    expect(htmlWithCost).toContain('Avg/req: 14,200 in / 380 out (10 calls)');
    expect(htmlWithCost).toContain('Warmup/probe: 3');
    expect(htmlWithCost).toContain('Est. cost: $0.0123');
    expect(htmlWithCost).toMatch(/data-testid="autocomplete-metrics-totals"[\s\S]*?Total[\s\S]*?142k \/ 3\.8k[\s\S]*?autocomplete-metrics-total-cost">\$0\.0123</);

    // Unpriced / no-usage totals footer omits cost sub-line (never a fake $0.00) and renders —
    const htmlNoUsage = renderToStaticMarkup(
      <AutocompleteModelSection
        autocompleteModelId={null}
        latencyMs={null}
        models={[]}
        providers={[]}
        stats={{
          days: 7,
          sinceDay: '2026-12-12',
          untilDay: '2026-12-18',
          eventCount: 0,
          totals: {
            shown: 2,
            acceptedFull: 1,
            acceptedPartial: 0,
            acceptedChars: 10,
            dismissed: 0,
            typedThrough: 0,
            typedThroughChars: 0,
            diverged: 0,
            promptTokens: 0,
            completionTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            usageRequests: 0,
            estimatedCostUsd: null,
          },
          rows: [
            {
              surface: 'prompt',
              source: 'history',
              modelId: null,
              modelLabel: null,
              providerLabel: null,
              wireMode: null,
              contextLevel: 'basic',
              shown: 2,
              acceptedFull: 1,
              acceptedPartial: 0,
              acceptedChars: 10,
              dismissed: 0,
              typedThrough: 0,
              typedThroughChars: 0,
              diverged: 0,
              acceptedRate: 0.5,
              typedThroughRate: 0,
              dismissedRate: 0,
              requests: {
                total: 0,
                answered: 0,
                empty: 0,
                filtered: 0,
                error: 0,
                timeout: 0,
                skipped: 0,
                warmup: 0,
                emptyRate: null,
                errorRate: null,
                emptyOrErrorRate: null,
              },
              latencyP50Ms: null,
              latencyP95Ms: null,
              promptTokens: 0,
              completionTokens: 0,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              usageRequests: 0,
              estimatedCostUsd: null,
            },
          ],
        }}
        disabled={false}
        onChange={vi.fn()}
      />,
    );
    expect(htmlNoUsage).not.toContain('autocomplete-metrics-total-cost');
    expect(htmlNoUsage).not.toContain('$0');
    expect(htmlNoUsage).toMatch(/data-testid="autocomplete-metrics-totals"[\s\S]*?autocomplete-metrics-tokens"><div>—<\/div><\/td>/);
  });

  it('PA-313: switches cleanly between All, Prompt, and Notes with surface badges (only on All) and updated totals/tokens', () => {
    const emptyReq = {
      total: 0,
      answered: 0,
      empty: 0,
      filtered: 0,
      error: 0,
      timeout: 0,
      skipped: 0,
      warmup: 0,
      emptyRate: null,
      errorRate: null,
      emptyOrErrorRate: null,
    };
    const combinedStats = {
      days: 7,
      sinceDay: '2026-12-12',
      untilDay: '2026-12-18',
      eventCount: 9,
      totals: {
        shown: 16,
        acceptedFull: 8,
        acceptedPartial: 2,
        acceptedChars: 200,
        dismissed: 3,
        typedThrough: 2,
        typedThroughChars: 30,
        diverged: 1,
        promptTokens: 30_000,
        completionTokens: 1_500,
        cacheReadTokens: 15_000,
        cacheWriteTokens: 0,
        usageRequests: 8,
        estimatedCostUsd: 0.009,
      },
      rows: [
        {
          surface: 'prompt' as const,
          source: 'model' as const,
          modelId: 'mod-shared',
          modelLabel: 'Shared Flash',
          providerLabel: 'Cloud',
          wireMode: 'chat-completions' as const,
          contextLevel: 'basic' as const,
          shown: 10,
          acceptedFull: 5,
          acceptedPartial: 1,
          acceptedChars: 120,
          dismissed: 2,
          typedThrough: 1,
          typedThroughChars: 15,
          diverged: 1,
          acceptedRate: 0.6,
          typedThroughRate: 0.1,
          dismissedRate: 0.2,
          requests: { ...emptyReq, total: 5, answered: 5, emptyRate: 0, errorRate: 0, emptyOrErrorRate: 0 },
          latencyP50Ms: 110,
          latencyP95Ms: 220,
          promptTokens: 10_000,
          completionTokens: 500,
          cacheReadTokens: 4_000,
          cacheWriteTokens: 0,
          usageRequests: 5,
          estimatedCostUsd: 0.003,
        },
        {
          surface: 'note' as const,
          source: 'model' as const,
          modelId: 'mod-shared',
          modelLabel: 'Shared Flash',
          providerLabel: 'Cloud',
          wireMode: 'chat-completions' as const,
          contextLevel: 'basic' as const,
          shown: 6,
          acceptedFull: 3,
          acceptedPartial: 1,
          acceptedChars: 80,
          dismissed: 1,
          typedThrough: 1,
          typedThroughChars: 15,
          diverged: 0,
          acceptedRate: 4 / 6,
          typedThroughRate: 1 / 6,
          dismissedRate: 1 / 6,
          requests: { ...emptyReq, total: 3, answered: 3, warmup: 1, emptyRate: 0, errorRate: 0, emptyOrErrorRate: 0 },
          latencyP50Ms: 160,
          latencyP95Ms: 310,
          promptTokens: 20_000,
          completionTokens: 1_000,
          cacheReadTokens: 11_000,
          cacheWriteTokens: 0,
          usageRequests: 3,
          estimatedCostUsd: 0.006,
        },
      ],
    };

    expect(filterAutocompleteStats(null, 'note')).toBeNull();
    expect(filterAutocompleteStats(combinedStats, 'all')).toBe(combinedStats);
    const noteOnly = filterAutocompleteStats(combinedStats, 'note')!;
    expect(noteOnly.rows).toHaveLength(1);
    expect(noteOnly.totals).toMatchObject({
      shown: 6,
      promptTokens: 20_000,
      completionTokens: 1_000,
      cacheReadTokens: 11_000,
      usageRequests: 3,
    });
    expect(noteOnly.totals.estimatedCostUsd).toBeCloseTo(0.006, 6);

    const renderFor = (
      surfaceFilter: 'all' | 'prompt' | 'note',
      stats: AutocompleteStatsResponse = combinedStats,
    ) =>
      renderToStaticMarkup(
        <AutocompleteModelSection
          autocompleteModelId="mod-shared"
          latencyMs={120}
          models={[]}
          providers={[]}
          stats={stats}
          surfaceFilter={surfaceFilter}
          disabled={false}
          onChange={vi.fn()}
          onChangeSurfaceFilter={vi.fn()}
        />,
      );

    // All: both rows present, surface badges rendered, combined totals shown.
    const htmlAll = renderFor('all');
    expect(htmlAll).toContain('data-testid="autocomplete-surface-filter"');
    expect(htmlAll).toMatch(/aria-pressed="true"[^>]*data-surface="all"/);
    expect(htmlAll).toContain('data-testid="autocomplete-surface-badge" data-surface="prompt">Prompt<');
    expect(htmlAll).toContain('data-testid="autocomplete-surface-badge" data-surface="note">Notes<');
    expect(htmlAll).toMatch(
      /data-testid="autocomplete-metrics-totals"[\s\S]*?<td class="num">16<\/td>[\s\S]*?30k \/ 1\.5k[\s\S]*?\$0\.0090/,
    );

    // Prompt: only prompt row, no surface badge, prompt-only totals.
    const htmlPrompt = renderFor('prompt');
    expect(htmlPrompt).toMatch(/aria-pressed="true"[^>]*data-surface="prompt"/);
    expect(htmlPrompt).not.toContain('data-testid="autocomplete-surface-badge"');
    expect(htmlPrompt).toContain('<tr data-surface="prompt"');
    expect(htmlPrompt).not.toContain('<tr data-surface="note"');
    expect(htmlPrompt).toMatch(
      /data-testid="autocomplete-metrics-totals"[\s\S]*?<td class="num">10<\/td>[\s\S]*?10k \/ 500[\s\S]*?\$0\.0030/,
    );

    // Notes: only note row, no surface badge, note-only totals.
    const htmlNote = renderFor('note');
    expect(htmlNote).toMatch(/aria-pressed="true"[^>]*data-surface="note"/);
    expect(htmlNote).not.toContain('data-testid="autocomplete-surface-badge"');
    expect(htmlNote).toContain('<tr data-surface="note"');
    expect(htmlNote).not.toContain('<tr data-surface="prompt"');
    expect(htmlNote).toMatch(
      /data-testid="autocomplete-metrics-totals"[\s\S]*?<td class="num">6<\/td>[\s\S]*?20k \/ 1k[\s\S]*?\$0\.0060/,
    );

    // Notes filter with only prompt data renders surface-specific empty state.
    const promptOnlyStats = filterAutocompleteStats(combinedStats, 'prompt')!;
    const htmlEmptyNote = renderFor('note', promptOnlyStats);
    expect(htmlEmptyNote).toContain('data-testid="autocomplete-metrics-empty"');
    expect(htmlEmptyNote).toContain('No notes autocomplete activity recorded in the last 7 days.');
    expect(htmlEmptyNote).not.toContain('data-testid="autocomplete-metrics-totals"');
  });

  it('PA-247: renders Context selector (Basic / Rich) and updates disclosure for rich context', () => {
    const localProvider: PlannerProvider = {
      ...sampleProvider,
      id: 'prov-llama',
      label: 'Local llama.cpp',
      kind: 'openai-compatible',
      baseUrl: 'http://10.100.0.50:4038/v1',
    };
    const localModel: PlannerModel = {
      ...sampleModel,
      id: 'mod-qwen',
      providerId: 'prov-llama',
      modelId: 'qwen2.5-0.5b',
      label: 'Qwen 2.5 0.5B',
    };

    const basicHtml = renderToStaticMarkup(
      <AutocompleteModelSection
        autocompleteModelId="mod-qwen"
        requestType="auto"
        contextLevel="basic"
        effectiveMode="completions"
        detectionReason="probe_plain"
        latencyMs={55}
        models={[localModel]}
        providers={[localProvider]}
        disabled={false}
        onChange={vi.fn()}
        onChangeRequestType={vi.fn()}
        onChangeContextLevel={vi.fn()}
      />,
    );
    expect(basicHtml).toContain('id="planner-autocomplete-context-level"');
    expect(basicHtml).toContain('>Basic<');
    expect(basicHtml).toContain('>Rich<');
    expect(basicHtml).toContain(
      'Drafts and recent prompt context are sent to Local llama.cpp (http://10.100.0.50:4038/v1) for inline completion.',
    );

    const richHtml = renderToStaticMarkup(
      <AutocompleteModelSection
        autocompleteModelId="mod-qwen"
        requestType="auto"
        contextLevel="rich"
        effectiveMode="completions"
        detectionReason="probe_plain"
        latencyMs={68}
        models={[localModel]}
        providers={[localProvider]}
        disabled={false}
        onChange={vi.fn()}
        onChangeRequestType={vi.fn()}
        onChangeContextLevel={vi.fn()}
      />,
    );
    expect(richHtml).toContain('http://10.100.0.50:4038/v1');
    expect(richHtml).toContain('file names');
    expect(richHtml).toContain('recent prompts');
    expect(richHtml).toContain('last assistant reply');
    expect(richHtml).toContain('Raw tool output, attachments, and note content are never sent.');
    expect(
      autocompleteModelDisclosure('mod-qwen', [localModel], [localProvider], 'rich'),
    ).toContain('http://10.100.0.50:4038/v1');
  });

  it('PA-253: renders Gemini provider without OpenAI/Anthropic endpoints, shows capability badges/checkboxes on all providers, and supports Gemini autocomplete UI & metrics', () => {
    const geminiProvider: PlannerProvider = {
      ...sampleProvider,
      id: 'prov-gemini',
      label: 'Gemini (Google AI Studio)',
      kind: 'gemini',
      baseUrl: 'https://generativelanguage.googleapis.com',
      hasApiKey: false,
    };
    const geminiChatModel: PlannerModel = {
      ...sampleModel,
      id: 'mod-gem-chat',
      providerId: 'prov-gemini',
      modelId: 'gemini-2.5-flash-lite',
      label: 'Gemini 2.5 Flash-Lite',
      capabilities: ['chat'],
    };
    const geminiEmbedModel: PlannerModel = {
      ...sampleModel,
      id: 'mod-gem-embed',
      providerId: 'prov-gemini',
      modelId: 'gemini-embedding-001',
      label: 'Gemini Embedding 001',
      capabilities: ['embedding'],
    };
    const geminiLiveModel: PlannerModel = {
      ...sampleModel,
      id: 'mod-gem-live',
      providerId: 'prov-gemini',
      modelId: 'gemini-2.5-flash-native-audio-preview',
      label: 'Gemini Live Audio',
      capabilities: ['live'],
    };
    const legacyOmniModel: PlannerModel = {
      ...sampleModel,
      id: 'mod-omni-legacy',
      providerId: 'prov-1',
      modelId: 'ds/deepseek-flash-none',
      label: 'DeepSeek Flash',
      capabilities: null,
    };

    // 1. Gemini provider section hides OpenAI/Anthropic endpoints and uses Gemini placeholders
    const stubApi = {} as ApiClient;
    const geminiSectionHtml = renderToStaticMarkup(
      <PlannerProviderSection
        api={stubApi}
        provider={geminiProvider}
        hasLocalAgyAuth={false}
        models={[geminiChatModel, geminiEmbedModel]}
        busy={false}
        testingAll={false}
        testResults={{}}
        onSaveProvider={vi.fn()}
        onReload={vi.fn(async () => {})}
        onDeleteProvider={vi.fn()}
        onExportProvider={vi.fn()}
        onDiscoverModels={vi.fn(async () => ({ modelIds: [] }))}
        onAddModel={vi.fn()}
        onSetModelLimit={vi.fn()}
        onRemoveModel={vi.fn()}
        onDeleteAllModels={vi.fn()}
        onTestModel={vi.fn()}
        onTestAllModels={vi.fn()}
        onApiError={vi.fn()}
        onError={vi.fn()}
      />,
    );
    expect(geminiSectionHtml).toContain('https://generativelanguage.googleapis.com');
    expect(geminiSectionHtml).toContain('placeholder="AIza…"');
    expect(geminiSectionHtml).not.toContain('/v1/chat/completions');
    expect(geminiSectionHtml).not.toContain('/v1/messages');
    expect(geminiSectionHtml).toContain('data-capability="chat"');
    expect(geminiSectionHtml).toContain('data-capability="embedding"');

    // 2. PlannerModelRow shows default Chat badge for legacy null capabilities and all 5 checkboxes on Edit (e.g. OmniRoute)
    const legacyRowCompact = renderToStaticMarkup(
      <PlannerModelRow
        model={legacyOmniModel}
        busy={false}
        onSave={vi.fn()}
        onTest={vi.fn()}
        onRemove={vi.fn()}
      />,
    );
    expect(legacyRowCompact).toContain('data-capability="chat"');
    expect(legacyRowCompact).toContain('>Chat<');

    const legacyRowEdit = renderToStaticMarkup(
      <PlannerModelRow
        model={legacyOmniModel}
        busy={false}
        initialEditing={true}
        onSave={vi.fn()}
        onTest={vi.fn()}
        onRemove={vi.fn()}
      />,
    );
    expect(legacyRowEdit).toContain('aria-label="Capabilities for ds/deepseek-flash-none"');
    expect(legacyRowEdit).toContain('>Chat<');
    expect(legacyRowEdit).toContain('>Embedding<');
    expect(legacyRowEdit).toContain('>Live<');
    expect(legacyRowEdit).toContain('>Image<');
    expect(legacyRowEdit).toContain('>STT<');
    expect(legacyRowEdit).toContain('>TTS<');

    // 3. computeDiscoveredModelSuggestions preserves capability tags and matches id/displayName
    const suggestions = computeDiscoveredModelSuggestions(
      [
        { id: 'gemini-2.5-flash-lite', displayName: 'Gemini 2.5 Flash-Lite', capabilities: ['chat'] },
        { id: 'gemini-embedding-001', displayName: 'Gemini Embedding 001', capabilities: ['embedding'] },
      ],
      new Set(['gemini-2.5-flash-lite']),
      'embed',
      true,
    );
    expect(suggestions).toEqual([
      { id: 'gemini-embedding-001', displayName: 'Gemini Embedding 001', capabilities: ['embedding'] },
    ]);

    // 4. AutocompleteModelSection excludes non-chat models, shows Gemini status & free-tier note, disables Request type, and renders Gemini wireMode in metrics table
    const acHtml = renderToStaticMarkup(
      <AutocompleteModelSection
        autocompleteModelId="mod-gem-chat"
        requestType="auto"
        contextLevel="basic"
        effectiveMode="gemini"
        detectionReason={null}
        latencyMs={92}
        models={[geminiChatModel, geminiEmbedModel, geminiLiveModel, legacyOmniModel]}
        providers={[geminiProvider, sampleProvider]}
        stats={{
          days: 7,
          sinceDay: '2026-12-03',
          untilDay: '2026-12-09',
          eventCount: 5,
          totals: {
            shown: 4,
            acceptedFull: 3,
            acceptedPartial: 0,
            acceptedChars: 90,
            dismissed: 1,
            typedThrough: 0,
            typedThroughChars: 0,
            diverged: 0,
            promptTokens: 0,
            completionTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            usageRequests: 0,
            estimatedCostUsd: null,
          },
          rows: [
            {
              surface: 'prompt',
              source: 'model',
              modelId: 'mod-gem-chat',
              modelLabel: 'Gemini 2.5 Flash-Lite',
              providerLabel: 'Gemini (Google AI Studio)',
              wireMode: 'gemini',
              contextLevel: 'basic',
              shown: 4,
              acceptedFull: 3,
              acceptedPartial: 0,
              acceptedChars: 90,
              dismissed: 1,
              typedThrough: 0,
              typedThroughChars: 0,
              diverged: 0,
              acceptedRate: 0.75,
              typedThroughRate: 0,
              dismissedRate: 0.25,
              requests: {
                total: 5,
                answered: 4,
                empty: 1,
                filtered: 0,
                error: 0,
                timeout: 0,
                skipped: 0,
                warmup: 0,
                emptyRate: 0.2,
                errorRate: 0,
                emptyOrErrorRate: 0.2,
              },
              latencyP50Ms: 92,
              latencyP95Ms: 160,
              promptTokens: 0,
              completionTokens: 0,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              usageRequests: 0,
              estimatedCostUsd: null,
            },
          ],
        }}
        disabled={false}
        onChange={vi.fn()}
        onChangeRequestType={vi.fn()}
        onChangeContextLevel={vi.fn()}
      />,
    );
    expect(acHtml).toContain('Gemini 2.5 Flash-Lite');
    expect(acHtml).toContain('DeepSeek Flash');
    expect(acHtml).not.toContain('Gemini Embedding 001');
    expect(acHtml).not.toContain('Gemini Live Audio');
    expect(acHtml).toContain('Using: Gemini generateContent.');
    expect(acHtml).toMatch(/id="planner-autocomplete-request-type"[^>]*disabled/);
    expect(acHtml).toContain('autocomplete-gemini-disclosure');
    expect(acHtml).toContain('free-tier');
    expect(acHtml).toContain('Gemini (Google AI Studio) · Gemini · basic');

    expect(
      autocompleteModeSummary({
        autocompleteModelId: 'mod-gem-chat',
        requestType: 'auto',
        effectiveMode: 'gemini',
        detectionReason: null,
      }),
    ).toBe('Using: Gemini generateContent.');

    expect(
      autocompleteSourceLabel({
        surface: 'prompt',
        source: 'model',
        modelId: 'mod-gem-chat',
        modelLabel: 'Gemini 2.5 Flash-Lite',
        providerLabel: 'Gemini (Google AI Studio)',
        wireMode: 'gemini',
        contextLevel: 'rich',
        shown: 1,
        acceptedFull: 1,
        acceptedPartial: 0,
        acceptedChars: 20,
        dismissed: 0,
        typedThrough: 0,
        typedThroughChars: 0,
        diverged: 0,
        acceptedRate: 1,
        typedThroughRate: 0,
        dismissedRate: 0,
        requests: {
          total: 1,
          answered: 1,
          empty: 0,
          filtered: 0,
          error: 0,
          timeout: 0,
          skipped: 0,
          warmup: 0,
          emptyRate: 0,
          errorRate: 0,
          emptyOrErrorRate: 0,
        },
        latencyP50Ms: 80,
        latencyP95Ms: 80,
        promptTokens: 0,
        completionTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        usageRequests: 0,
        estimatedCostUsd: null,
      }),
    ).toEqual({
      primary: 'Gemini 2.5 Flash-Lite',
      secondary: 'Gemini (Google AI Studio) · Gemini · rich',
    });
  });

  it('renders a compact Subscription badge with tooltip instead of a big warn-callout for Claude, Codex, and Antigravity OAuth providers', () => {
    const stubApi = {} as ApiClient;
    const cases: Array<{
      kind: PlannerProvider['kind'];
      label: string;
      disclosure: string;
    }> = [
      {
        kind: 'claude-oauth',
        label: 'Claude Subscription',
        disclosure: CLAUDE_OAUTH_PROVIDER_DISCLOSURE,
      },
      {
        kind: 'codex-oauth',
        label: 'Codex Subscription',
        disclosure: CODEX_OAUTH_PROVIDER_DISCLOSURE,
      },
      {
        kind: 'antigravity-oauth',
        label: 'Antigravity Subscription',
        disclosure: ANTIGRAVITY_OAUTH_PROVIDER_DISCLOSURE,
      },
    ];

    for (const c of cases) {
      const html = renderToStaticMarkup(
        <PlannerProviderSection
          api={stubApi}
          provider={{
            ...sampleProvider,
            id: `prov-${c.kind}`,
            label: c.label,
            kind: c.kind,
            providerDisclosure: c.disclosure,
          }}
          hasLocalAgyAuth={false}
          models={[]}
          busy={false}
          testingAll={false}
          testResults={{}}
          onSaveProvider={vi.fn()}
          onReload={vi.fn(async () => {})}
          onDeleteProvider={vi.fn()}
          onExportProvider={vi.fn()}
          onDiscoverModels={vi.fn(async () => ({ modelIds: [] }))}
          onAddModel={vi.fn()}
          onSetModelLimit={vi.fn()}
          onRemoveModel={vi.fn()}
          onDeleteAllModels={vi.fn()}
          onTestModel={vi.fn()}
          onTestAllModels={vi.fn()}
          onApiError={vi.fn()}
          onError={vi.fn()}
        />,
      );

      expect(html).not.toContain('warn-callout');
      expect(html).toContain('topbar-badge--warn');
      expect(html).toContain('topbar-badge--keep-label');
      expect(html).toContain('>Subscription<');
      expect(html).toContain('role="tooltip"');
      expect(html).toContain(c.disclosure.replace(/'/g, '&#x27;'));
    }

    const apiKeyHtml = renderToStaticMarkup(
      <PlannerProviderSection
        api={stubApi}
        provider={{ ...sampleProvider, providerDisclosure: null }}
        hasLocalAgyAuth={false}
        models={[]}
        busy={false}
        testingAll={false}
        testResults={{}}
        onSaveProvider={vi.fn()}
        onReload={vi.fn(async () => {})}
        onDeleteProvider={vi.fn()}
        onExportProvider={vi.fn()}
        onDiscoverModels={vi.fn(async () => ({ modelIds: [] }))}
        onAddModel={vi.fn()}
        onSetModelLimit={vi.fn()}
        onRemoveModel={vi.fn()}
        onDeleteAllModels={vi.fn()}
        onTestModel={vi.fn()}
        onTestAllModels={vi.fn()}
        onApiError={vi.fn()}
        onError={vi.fn()}
      />,
    );
    expect(apiKeyHtml).not.toContain('topbar-badge--warn');
    expect(apiKeyHtml).not.toContain('warn-callout');
  });

  it('PA-307: AddProviderForm organizes all 13 kinds into optgroups and tailors fields per kind', () => {
    const baseFormProps = {
      label: 'Test Provider',
      baseUrl: '',
      apiKey: '',
      endpoints: ['openai' as const],
      setupToken: '',
      codexAuthMode: 'device-code' as const,
      antigravityAuthMode: 'oauth' as const,
      hasLocalAgyAuth: false,
      busy: false,
      onChangeKind: vi.fn(),
      onChangeLabel: vi.fn(),
      onChangeBaseUrl: vi.fn(),
      onChangeApiKey: vi.fn(),
      onChangeEndpoints: vi.fn(),
      onChangeSetupToken: vi.fn(),
      onChangeCodexAuthMode: vi.fn(),
      onChangeAntigravityAuthMode: vi.fn(),
      onSubmit: vi.fn(),
    };

    // Compatible API shows all 5 optgroups and OpenAI/Anthropic endpoints checkboxes
    const compatHtml = renderToStaticMarkup(
      <AddProviderForm {...baseFormProps} kind="openai-compatible" />,
    );
    expect(compatHtml).toContain('<optgroup label="Official APIs">');
    expect(compatHtml).toContain('<optgroup label="Compatible &amp; Preset APIs">');
    expect(compatHtml).toContain('<optgroup label="Subscriptions">');
    expect(compatHtml).toContain('<optgroup label="Audio &amp; Voice">');
    expect(compatHtml).toContain('<optgroup label="Image">');
    expect(compatHtml).toContain('value="openai"');
    expect(compatHtml).toContain('value="anthropic"');
    expect(compatHtml).toContain('value="gemini"');
    expect(compatHtml).toContain('value="live-stt"');
    expect(compatHtml).toContain('value="audio-openai"');
    expect(compatHtml).toContain('value="image-openai"');
    expect(compatHtml).toContain('/v1/chat/completions');
    expect(compatHtml).toContain('/v1/messages');
    // Missing required baseUrl disables Create provider
    expect(compatHtml).toMatch(/<button[^>]*disabled=""[^>]*>Create provider<\/button>/);

    // Official APIs (openai, anthropic, gemini) hide endpoints and allow create with default base URL
    for (const officialKind of ['openai', 'anthropic', 'gemini'] as const) {
      const html = renderToStaticMarkup(
        <AddProviderForm {...baseFormProps} kind={officialKind} />,
      );
      expect(html).not.toContain('/v1/chat/completions');
      expect(html).not.toContain('/v1/messages');
      expect(html).toContain('Base URL (optional override)');
      expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*>Create provider<\/button>/);
    }

    // Single-purpose providers (live-stt, audio-openai, image-openai) hide endpoints and require baseUrl
    for (const spKind of ['live-stt', 'audio-openai', 'image-openai'] as const) {
      const emptyUrlHtml = renderToStaticMarkup(
        <AddProviderForm {...baseFormProps} kind={spKind} baseUrl="" />,
      );
      expect(emptyUrlHtml).not.toContain('/v1/chat/completions');
      expect(emptyUrlHtml).not.toContain('/v1/messages');
      expect(emptyUrlHtml).toMatch(/<button[^>]*disabled=""[^>]*>Create provider<\/button>/);
      expect(providerKindRequiresBaseUrl(spKind)).toBe(true);

      const withUrlHtml = renderToStaticMarkup(
        <AddProviderForm {...baseFormProps} kind={spKind} baseUrl="http://127.0.0.1:8000" />,
      );
      expect(withUrlHtml).not.toMatch(/<button[^>]*disabled=""[^>]*>Create provider<\/button>/);
    }
  });

  it('PA-307: filters providers cleanly across All, LLM, Image, Voice, and Subscriptions pills', () => {
    const geminiProv: PlannerProvider = {
      ...sampleProvider,
      id: 'p-gem',
      label: 'Gemini',
      kind: 'gemini',
      baseUrl: 'https://generativelanguage.googleapis.com',
    };
    const liveSttProv: PlannerProvider = {
      ...sampleProvider,
      id: 'p-stt',
      label: 'Live-STT',
      kind: 'live-stt',
      baseUrl: 'http://10.0.0.5:8000',
    };
    const imageProv: PlannerProvider = {
      ...sampleProvider,
      id: 'p-img',
      label: 'FLUX Local',
      kind: 'image-openai',
      baseUrl: 'http://10.0.0.6:7860/v1',
    };
    const claudeSubProv: PlannerProvider = {
      ...sampleProvider,
      id: 'p-sub',
      label: 'Claude Sub',
      kind: 'claude-oauth',
      baseUrl: 'https://api.anthropic.com',
    };

    const gemModels: PlannerModel[] = [
      { ...sampleModel, id: 'gm1', providerId: 'p-gem', modelId: 'gemini-2.5-flash', capabilities: ['chat'] },
      { ...sampleModel, id: 'gm2', providerId: 'p-gem', modelId: 'imagen-3', capabilities: ['image'] },
      { ...sampleModel, id: 'gm3', providerId: 'p-gem', modelId: 'gemini-live', capabilities: ['live'] },
    ];
    const sttModels: PlannerModel[] = [
      { ...sampleModel, id: 'sm1', providerId: 'p-stt', modelId: 'whisper-v3', capabilities: ['stt'] },
    ];
    const imgModels: PlannerModel[] = [
      { ...sampleModel, id: 'im1', providerId: 'p-img', modelId: 'flux-dev', capabilities: ['image'] },
    ];
    const subModels: PlannerModel[] = [
      { ...sampleModel, id: 'cm1', providerId: 'p-sub', modelId: 'claude-sonnet-4-6', capabilities: ['chat'] },
    ];

    expect(providerMatchesFilter(geminiProv, gemModels, 'llm')).toBe(true);
    expect(providerMatchesFilter(geminiProv, gemModels, 'image')).toBe(true);
    expect(providerMatchesFilter(geminiProv, gemModels, 'voice')).toBe(true);
    expect(providerMatchesFilter(geminiProv, gemModels, 'subscriptions')).toBe(false);

    expect(providerMatchesFilter(liveSttProv, sttModels, 'voice')).toBe(true);
    expect(providerMatchesFilter(liveSttProv, sttModels, 'llm')).toBe(false);
    expect(providerMatchesFilter(liveSttProv, sttModels, 'image')).toBe(false);

    expect(providerMatchesFilter(imageProv, imgModels, 'image')).toBe(true);
    expect(providerMatchesFilter(imageProv, imgModels, 'llm')).toBe(false);

    expect(providerMatchesFilter(claudeSubProv, subModels, 'subscriptions')).toBe(true);
    expect(providerMatchesFilter(claudeSubProv, subModels, 'llm')).toBe(false);

    const pillsHtml = renderToStaticMarkup(
      <ProviderFilterPills
        providers={[
          { provider: geminiProv, providerModels: gemModels },
          { provider: liveSttProv, providerModels: sttModels },
          { provider: imageProv, providerModels: imgModels },
          { provider: claudeSubProv, providerModels: subModels },
        ]}
        activeFilter="voice"
        onChange={vi.fn()}
      />,
    );
    expect(pillsHtml).toContain('data-testid="provider-filter-pills"');
    expect(pillsHtml).toContain('>All<');
    expect(pillsHtml).toContain('>LLM<');
    expect(pillsHtml).toContain('>Image<');
    expect(pillsHtml).toContain('>Voice<');
    expect(pillsHtml).toContain('>Subscriptions<');
    expect(pillsHtml).toContain('class="planner-filter-pill active" aria-pressed="true" data-filter="voice"');
  });

  it('PA-307: tailors single-purpose provider cards and model edit forms (hides LLM fields, defaults capabilities, exposes sampleRateHz)', () => {
    const stubApi = {} as ApiClient;
    const liveSttProv: PlannerProvider = {
      ...sampleProvider,
      id: 'p-live-stt',
      label: 'Local Live-STT',
      kind: 'live-stt',
      baseUrl: 'http://10.0.0.5:8000',
      hasApiKey: false,
    };
    const imageProv: PlannerProvider = {
      ...sampleProvider,
      id: 'p-img',
      label: 'Local Image Server',
      kind: 'image-openai',
      baseUrl: 'http://10.0.0.6:7860/v1',
      hasApiKey: false,
    };
    const ttsModel: PlannerModel = {
      ...sampleModel,
      id: 'm-kokoro',
      providerId: 'p-live-stt',
      modelId: 'kokoro-82m-v1',
      label: 'Kokoro TTS',
      capabilities: ['tts'],
      sampleRateHz: 24000,
    };
    const imgModel: PlannerModel = {
      ...sampleModel,
      id: 'm-flux',
      providerId: 'p-img',
      modelId: 'flux-dev',
      label: 'FLUX Dev',
      capabilities: ['image'],
    };

    const sttSectionHtml = renderToStaticMarkup(
      <PlannerProviderSection
        api={stubApi}
        provider={liveSttProv}
        hasLocalAgyAuth={false}
        models={[ttsModel]}
        busy={false}
        testingAll={false}
        testResults={{}}
        onSaveProvider={vi.fn()}
        onReload={vi.fn(async () => {})}
        onDeleteProvider={vi.fn()}
        onExportProvider={vi.fn()}
        onDiscoverModels={vi.fn(async () => ({ modelIds: [] }))}
        onAddModel={vi.fn()}
        onSetModelLimit={vi.fn()}
        onRemoveModel={vi.fn()}
        onDeleteAllModels={vi.fn()}
        onTestModel={vi.fn()}
        onTestAllModels={vi.fn()}
        onApiError={vi.fn()}
        onError={vi.fn()}
      />,
    );
    expect(sttSectionHtml).not.toContain('/v1/chat/completions');
    expect(sttSectionHtml).not.toContain('/v1/messages');
    expect(sttSectionHtml).not.toContain('Reasoning effort');
    expect(sttSectionHtml).toContain('aria-label="Audio capability"');
    expect(sttSectionHtml).toContain('STT (Speech-to-Text)');
    expect(sttSectionHtml).toContain('TTS (Text-to-Speech)');

    const imgSectionHtml = renderToStaticMarkup(
      <PlannerProviderSection
        api={stubApi}
        provider={imageProv}
        hasLocalAgyAuth={false}
        models={[imgModel]}
        busy={false}
        testingAll={false}
        testResults={{}}
        onSaveProvider={vi.fn()}
        onReload={vi.fn(async () => {})}
        onDeleteProvider={vi.fn()}
        onExportProvider={vi.fn()}
        onDiscoverModels={vi.fn(async () => ({ modelIds: [] }))}
        onAddModel={vi.fn()}
        onSetModelLimit={vi.fn()}
        onRemoveModel={vi.fn()}
        onDeleteAllModels={vi.fn()}
        onTestModel={vi.fn()}
        onTestAllModels={vi.fn()}
        onApiError={vi.fn()}
        onError={vi.fn()}
      />,
    );
    expect(imgSectionHtml).not.toContain('/v1/chat/completions');
    expect(imgSectionHtml).not.toContain('Reasoning effort');
    expect(imgSectionHtml).not.toContain('Audio capability');

    // Editing a single-purpose TTS model hides LLM-only fields and shows Sample rate (Hz)
    const ttsEditHtml = renderToStaticMarkup(
      <PlannerModelRow
        model={ttsModel}
        providerKind="live-stt"
        busy={false}
        initialEditing={true}
        onSave={vi.fn()}
        onTest={vi.fn()}
        onRemove={vi.fn()}
      />,
    );
    expect(ttsEditHtml).not.toContain('Reasoning effort');
    expect(ttsEditHtml).not.toContain('per 1M tokens');
    expect(ttsEditHtml).not.toContain('>Context<');
    expect(ttsEditHtml).toContain('Sample rate (Hz)');
    expect(ttsEditHtml).toContain('value="24000"');
    expect(ttsEditHtml).toContain('>STT<');
    expect(ttsEditHtml).toContain('>TTS<');

    // Editing an image-openai model hides LLM-only fields and Sample rate
    const imgEditHtml = renderToStaticMarkup(
      <PlannerModelRow
        model={imgModel}
        providerKind="image-openai"
        busy={false}
        initialEditing={true}
        onSave={vi.fn()}
        onTest={vi.fn()}
        onRemove={vi.fn()}
      />,
    );
    expect(imgEditHtml).not.toContain('Reasoning effort');
    expect(imgEditHtml).not.toContain('per 1M tokens');
    expect(imgEditHtml).not.toContain('Sample rate (Hz)');
    expect(imgEditHtml).toContain('>Image<');

    // Default capability helpers for manual adds
    expect(defaultCapabilitiesForNewModel('image-openai', 'flux-dev')).toEqual(['image']);
    expect(defaultCapabilitiesForNewModel('live-stt', 'kokoro-82m-v1')).toEqual(['tts']);
    expect(defaultCapabilitiesForNewModel('live-stt', 'whisper-large-v3')).toEqual(['stt']);
    expect(defaultCapabilitiesForNewModel('audio-openai', 'custom-model', 'both')).toEqual(['stt', 'tts']);
    expect(inferAudioRoleFromModelId('parakeet_realtime_eou_120m')).toBe('stt');
    expect(inferAudioRoleFromModelId('piper-en-us')).toBe('tts');
  });

  it('PA-307: enforces capability filtering and empty-state guidance across every Feature Usage picker', () => {
    const geminiProv: PlannerProvider = {
      ...sampleProvider,
      id: 'p-gem',
      label: 'Gemini (Google AI Studio)',
      kind: 'gemini',
      baseUrl: 'https://generativelanguage.googleapis.com',
      hasApiKey: true,
    };
    const openaiProv: PlannerProvider = {
      ...sampleProvider,
      id: 'p-oai',
      label: 'OpenAI',
      kind: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      hasApiKey: true,
    };
    const liveSttProv: PlannerProvider = {
      ...sampleProvider,
      id: 'p-live-stt',
      label: 'Local Live-STT',
      kind: 'live-stt',
      baseUrl: 'http://10.0.0.5:8000',
      hasApiKey: false,
    };
    const audioOpenAiProv: PlannerProvider = {
      ...sampleProvider,
      id: 'p-audio-oai',
      label: 'Audio Gateway',
      kind: 'audio-openai',
      baseUrl: 'http://10.0.0.6:8000/v1',
      hasApiKey: true,
    };
    const allProviders = [geminiProv, openaiProv, liveSttProv, audioOpenAiProv];

    const chatVisionModel: PlannerModel = {
      ...sampleModel,
      id: 'm-chat-vision',
      providerId: 'p-gem',
      modelId: 'gemini-2.5-flash',
      label: 'Gemini 2.5 Flash',
      capabilities: ['chat'],
      supportsImages: true,
    };
    const chatTextOnlyModel: PlannerModel = {
      ...sampleModel,
      id: 'm-chat-text',
      providerId: 'p-oai',
      modelId: 'deepseek-chat',
      label: 'DeepSeek Text Only',
      capabilities: ['chat'],
      supportsImages: false,
    };
    const imageModel: PlannerModel = {
      ...sampleModel,
      id: 'm-image',
      providerId: 'p-gem',
      modelId: 'imagen-3.0',
      label: 'Imagen 3',
      capabilities: ['image'],
    };
    const embGemModel: PlannerModel = {
      ...sampleModel,
      id: 'm-emb-gem',
      providerId: 'p-gem',
      modelId: 'gemini-embedding-001',
      label: 'Gemini Embedding',
      capabilities: ['embedding'],
    };
    const embOaiModel: PlannerModel = {
      ...sampleModel,
      id: 'm-emb-oai',
      providerId: 'p-oai',
      modelId: 'text-embedding-3-small',
      label: 'OpenAI Embedding',
      capabilities: ['embedding'],
    };
    const sttLiveModel: PlannerModel = {
      ...sampleModel,
      id: 'm-stt-live',
      providerId: 'p-live-stt',
      modelId: 'realtime_eou_120m-v1',
      label: 'Live-STT EOU',
      capabilities: ['stt'],
    };
    const sttOaiModel: PlannerModel = {
      ...sampleModel,
      id: 'm-stt-oai',
      providerId: 'p-audio-oai',
      modelId: 'whisper-1',
      label: 'Whisper Audio Gateway',
      capabilities: ['stt'],
    };
    const ttsLiveModel: PlannerModel = {
      ...sampleModel,
      id: 'm-tts-live',
      providerId: 'p-live-stt',
      modelId: 'kokoro-82m-v1',
      label: 'Kokoro TTS',
      capabilities: ['tts'],
    };
    const liveGemModel: PlannerModel = {
      ...sampleModel,
      id: 'm-live-gem',
      providerId: 'p-gem',
      modelId: 'gemini-2.5-flash-native-audio-preview',
      label: 'Gemini Live Native',
      capabilities: ['live'],
    };
    const liveNonGemModel: PlannerModel = {
      ...sampleModel,
      id: 'm-live-oai',
      providerId: 'p-oai',
      modelId: 'gpt-4o-realtime-preview',
      label: 'OpenAI Realtime',
      capabilities: ['live'],
    };
    const allModels = [
      chatVisionModel,
      chatTextOnlyModel,
      imageModel,
      embGemModel,
      embOaiModel,
      sttLiveModel,
      sttOaiModel,
      ttsLiveModel,
      liveGemModel,
      liveNonGemModel,
    ];

    // 1. Chat titles -> only chat models
    const titleHtml = renderToStaticMarkup(
      <TitleModelUsageSection
        titleModelId={null}
        models={allModels}
        providers={allProviders}
        disabled={false}
        onChange={vi.fn()}
      />,
    );
    expect(titleHtml).toContain('Gemini 2.5 Flash');
    expect(titleHtml).toContain('DeepSeek Text Only');
    expect(titleHtml).not.toContain('Imagen 3');
    expect(titleHtml).not.toContain('Gemini Embedding');
    expect(titleHtml).not.toContain('Live-STT EOU');
    expect(titleHtml).not.toContain('Kokoro TTS');
    expect(titleHtml).not.toContain('Gemini Live Native');

    // 2. Handwriting -> chat + vision only
    const hwHtml = renderToStaticMarkup(
      <HandwritingModelUsageSection
        handwritingModelId={null}
        models={allModels}
        providers={allProviders}
        disabled={false}
        onChange={vi.fn()}
      />,
    );
    expect(hwHtml).toContain('Gemini 2.5 Flash');
    expect(hwHtml).not.toContain('DeepSeek Text Only');
    expect(hwHtml).not.toContain('Imagen 3');

    // 3. Image generation -> image only
    const imgHtml = renderToStaticMarkup(
      <ImageGenerationUsageSection
        stickerImageModelId={null}
        models={allModels}
        providers={allProviders}
        disabled={false}
        onChange={vi.fn()}
      />,
    );
    expect(imgHtml).toContain('Imagen 3');
    expect(imgHtml).not.toContain('Gemini 2.5 Flash');
    expect(imgHtml).not.toContain('Gemini Embedding');

    // 4. Embeddings -> embedding only, grouped by provider (Gemini + OpenAI)
    const embHtml = renderToStaticMarkup(
      <EmbeddingsUsageSection
        embeddingModelRowId="m-emb-gem"
        models={allModels}
        providers={allProviders}
        disabled={false}
        onChange={vi.fn()}
        onTest={vi.fn()}
      />,
    );
    expect(embHtml).toContain('Gemini Embedding');
    expect(embHtml).toContain('OpenAI Embedding');
    expect(embHtml).not.toContain('Gemini 2.5 Flash');
    expect(embHtml).not.toContain('Imagen 3');
    expect(embHtml).toContain('Shared across Pocket Agent Memory and Notes / Document workspaces');
    expect(embHtml).not.toContain('type="password"');

    // Empty-state guidance for Embeddings
    const embEmptyHtml = renderToStaticMarkup(
      <EmbeddingsUsageSection
        embeddingModelRowId={null}
        models={[chatVisionModel]}
        providers={allProviders}
        disabled={false}
        onChange={vi.fn()}
      />,
    );
    expect(embEmptyHtml).toContain('data-testid="embedding-model-empty-hint"');
    expect(embEmptyHtml).toContain('embedding');
    expect(embEmptyHtml).toContain('add one under a provider on the left');

    // 5. Voice Input & Talk-Back -> STT picker only stt, TTS picker only tts, live-stt indicator
    const baseRuntimeSettings = {
      liveSttUrl: '',
      liveSttModel: '',
      liveSttTtsModel: '',
      voiceTurnSensitivity: 5,
      voiceTurnSilenceMs: 1200,
      voiceSpokenSummaryEnabled: true,
    } as Parameters<typeof VoiceUsageSection>[0]['runtimeSettings'];

    const voiceLiveSttHtml = renderToStaticMarkup(
      <VoiceUsageSection
        voiceSttModelId="m-stt-live"
        voiceTtsModelId="m-tts-live"
        models={allModels}
        providers={allProviders}
        runtimeSettings={baseRuntimeSettings}
        disabled={false}
        runtimeBusy={() => false}
        onChangeStt={vi.fn()}
        onChangeTts={vi.fn()}
        onSaveRuntimeDebounced={vi.fn()}
        onSaveRuntimeNow={vi.fn()}
      />,
    );
    expect(voiceLiveSttHtml).toContain('Live-STT EOU');
    expect(voiceLiveSttHtml).toContain('Whisper Audio Gateway');
    expect(voiceLiveSttHtml).toContain('Kokoro TTS');
    expect(voiceLiveSttHtml).not.toContain('Gemini 2.5 Flash');
    expect(voiceLiveSttHtml).toContain('data-testid="voice-live-stt-indicator"');
    expect(voiceLiveSttHtml).toContain('word-confidence filtering enabled');
    expect(voiceLiveSttHtml).toContain('Live-listen sensitivity');
    expect(voiceLiveSttHtml).toContain('Spoken summary for talk-back');

    // Switching STT to audio-openai replaces live-stt indicator with standard transcription note
    const voiceAudioOaiHtml = renderToStaticMarkup(
      <VoiceUsageSection
        voiceSttModelId="m-stt-oai"
        voiceTtsModelId={null}
        models={allModels}
        providers={allProviders}
        runtimeSettings={baseRuntimeSettings}
        disabled={false}
        runtimeBusy={() => false}
        onChangeStt={vi.fn()}
        onChangeTts={vi.fn()}
        onSaveRuntimeDebounced={vi.fn()}
        onSaveRuntimeNow={vi.fn()}
      />,
    );
    expect(voiceAudioOaiHtml).not.toContain('data-testid="voice-live-stt-indicator"');
    expect(voiceAudioOaiHtml).toContain('data-testid="voice-stt-provider-note"');

    // Empty-state guidance for Voice STT & TTS
    const voiceEmptyHtml = renderToStaticMarkup(
      <VoiceUsageSection
        voiceSttModelId={null}
        voiceTtsModelId={null}
        models={[chatVisionModel]}
        providers={allProviders}
        runtimeSettings={baseRuntimeSettings}
        disabled={false}
        runtimeBusy={() => false}
        onChangeStt={vi.fn()}
        onChangeTts={vi.fn()}
        onSaveRuntimeDebounced={vi.fn()}
        onSaveRuntimeNow={vi.fn()}
      />,
    );
    expect(voiceEmptyHtml).toContain('data-testid="voice-stt-empty-hint"');
    expect(voiceEmptyHtml).toContain('data-testid="voice-tts-empty-hint"');

    // 6. Realtime Voice (Gemini Live) -> ONLY live models on gemini providers
    const liveHtml = renderToStaticMarkup(
      <GeminiLiveUsageSection
        geminiLiveModelId="m-live-gem"
        geminiLiveSettings={{
          encryptionAvailable: true,
          hasApiKey: true,
          keyUnreadable: false,
          available: true,
          model: 'gemini-2.5-flash-native-audio-preview',
          voice: 'Puck',
          idleMinutes: 5,
        }}
        models={allModels}
        providers={allProviders}
        disabled={false}
        onChangeModel={vi.fn()}
        onSaveLiveSettings={vi.fn()}
      />,
    );
    expect(liveHtml).toContain('Gemini Live Native');
    expect(liveHtml).not.toContain('OpenAI Realtime');
    expect(liveHtml).not.toContain('Gemini 2.5 Flash');
    expect(liveHtml).toContain('Ready via Gemini (Google AI Studio)');
    expect(liveHtml).toContain('value="Puck"');
    expect(liveHtml).toContain('value="5"');
    expect(liveHtml).not.toContain('type="password"');

    // Empty-state guidance when no live models exist on a gemini provider
    const liveEmptyHtml = renderToStaticMarkup(
      <GeminiLiveUsageSection
        geminiLiveModelId={null}
        geminiLiveSettings={null}
        models={[liveNonGemModel, chatVisionModel]}
        providers={allProviders}
        disabled={false}
        onChangeModel={vi.fn()}
        onSaveLiveSettings={vi.fn()}
      />,
    );
    expect(liveEmptyHtml).toContain('data-testid="gemini-live-empty-hint"');
    expect(liveEmptyHtml).toContain('Gemini (Google AI Studio)');
  });

  it('PA-307: renders inline Play audio / Stop controls on PlannerModelRow when a TTS test returns audioBase64', () => {
    const ttsModel: PlannerModel = {
      ...sampleModel,
      id: 'm-tts-1',
      modelId: 'kokoro-82m-v1',
      label: 'Kokoro TTS',
      capabilities: ['tts'],
    };

    const withAudioHtml = renderToStaticMarkup(
      <PlannerModelRow
        model={ttsModel}
        providerKind="live-stt"
        busy={false}
        testResult={{
          ok: true,
          message: 'Synthesized test speech (1.4s, 24000 Hz PCM, 67 KB).',
          latencyMs: 120,
          audioBase64: 'AAAA',
          sampleRateHz: 24000,
          audioMimeType: 'audio/pcm',
        }}
        playingAudio={false}
        onSave={vi.fn()}
        onTest={vi.fn()}
        onPlayTestAudio={vi.fn()}
        onStopTestAudio={vi.fn()}
        onRemove={vi.fn()}
      />,
    );
    expect(withAudioHtml).toContain('data-testid="play-tts-audio-m-tts-1"');
    expect(withAudioHtml).toContain('>Play audio<');

    const playingHtml = renderToStaticMarkup(
      <PlannerModelRow
        model={ttsModel}
        providerKind="live-stt"
        busy={false}
        testResult={{
          ok: true,
          message: 'Synthesized test speech (1.4s, 24000 Hz PCM, 67 KB).',
          latencyMs: 120,
          audioBase64: 'AAAA',
          sampleRateHz: 24000,
          audioMimeType: 'audio/pcm',
        }}
        playingAudio={true}
        onSave={vi.fn()}
        onTest={vi.fn()}
        onPlayTestAudio={vi.fn()}
        onStopTestAudio={vi.fn()}
        onRemove={vi.fn()}
      />,
    );
    expect(playingHtml).toContain('planner-tts-play-btn active');
    expect(playingHtml).toContain('>Stop<');

    // Non-audio test result has no Play audio button
    const noAudioHtml = renderToStaticMarkup(
      <PlannerModelRow
        model={sampleModel}
        busy={false}
        testResult={{ ok: true, message: 'OK', latencyMs: 85 }}
        onSave={vi.fn()}
        onTest={vi.fn()}
        onRemove={vi.fn()}
      />,
    );
    expect(noAudioHtml).not.toContain('play-tts-audio');
  });

  it('PA-316: renders STT transport & capability hint badges, gRPC probe indicator, and sttStreamingMode editor on STT model rows', () => {
    const eouSttModel: PlannerModel = {
      ...sampleModel,
      id: 'm-eou',
      providerId: 'p-live',
      modelId: 'realtime_eou_120m-v1',
      label: 'Parakeet EOU',
      capabilities: ['stt'],
      sttStreamingMode: 'live_stt_grpc',
      sttHasEou: true,
      sttHasPunctuation: false,
      sttMultilingual: false,
    };
    const nemotronSttModel: PlannerModel = {
      ...sampleModel,
      id: 'm-nemotron',
      providerId: 'p-live',
      modelId: 'nemotron-3.5-asr-streaming-0.6b',
      label: 'Nemotron Streaming',
      capabilities: ['stt'],
      sttStreamingMode: 'live_stt_grpc',
      sttHasEou: false,
      sttHasPunctuation: true,
      sttMultilingual: true,
    };
    const realtimeSttModel: PlannerModel = {
      ...sampleModel,
      id: 'm-lfm',
      providerId: 'p-oai',
      modelId: 'lfm2.5-audio-1.5b-realtime',
      label: 'LFM Realtime Audio',
      capabilities: ['stt'],
      sttStreamingMode: 'openai_realtime',
    };
    const batchSttModel: PlannerModel = {
      ...sampleModel,
      id: 'm-whisper',
      providerId: 'p-live',
      modelId: 'whisper-large-v3-turbo',
      label: 'Whisper Turbo',
      capabilities: ['stt'],
      sttStreamingMode: null,
      sttMultilingual: true,
    };
    const ttsOnlyModel: PlannerModel = {
      ...sampleModel,
      id: 'm-kokoro',
      providerId: 'p-live',
      modelId: 'kokoro-82m-v1',
      label: 'Kokoro TTS',
      capabilities: ['tts'],
    };

    expect(STT_STREAMING_MODE_LABELS).toEqual({
      live_stt_grpc: 'Streaming (gRPC)',
      openai_realtime: 'Realtime (WS)',
      batch: 'Batch',
    });

    const eouHtml = renderToStaticMarkup(
      <PlannerModelRow
        model={eouSttModel}
        providerKind="live-stt"
        busy={false}
        testResult={{
          ok: true,
          message: 'Transcribed: "hello"',
          latencyMs: 55,
          grpcReachable: true,
          grpcAddress: '127.0.0.1:50051',
          grpcMessage: 'gRPC reachable at 127.0.0.1:50051',
        }}
        onSave={vi.fn()}
        onTest={vi.fn()}
        onRemove={vi.fn()}
      />,
    );
    expect(eouHtml).toContain('data-testid="stt-transport-badge-m-eou"');
    expect(eouHtml).toContain('data-stt-transport="live_stt_grpc"');
    expect(eouHtml).toContain('>Streaming (gRPC)<');
    expect(eouHtml).toContain('>No punctuation<');
    expect(eouHtml).not.toContain('>Multilingual<');
    expect(eouHtml).toContain('data-testid="stt-grpc-probe-m-eou"');
    expect(eouHtml).toContain('gRPC reachable at 127.0.0.1:50051');

    const nemotronHtml = renderToStaticMarkup(
      <PlannerModelRow
        model={nemotronSttModel}
        providerKind="live-stt"
        busy={false}
        onSave={vi.fn()}
        onTest={vi.fn()}
        onRemove={vi.fn()}
      />,
    );
    expect(nemotronHtml).toContain('>Streaming (gRPC)<');
    expect(nemotronHtml).toContain('>Multilingual<');
    expect(nemotronHtml).not.toContain('>No punctuation<');

    const realtimeHtml = renderToStaticMarkup(
      <PlannerModelRow
        model={realtimeSttModel}
        providerKind="openai-compatible"
        busy={false}
        initialEditing={true}
        onSave={vi.fn()}
        onTest={vi.fn()}
        onRemove={vi.fn()}
      />,
    );
    expect(realtimeHtml).toContain('data-stt-transport="openai_realtime"');
    expect(realtimeHtml).toContain('>Realtime (WS)<');
    expect(realtimeHtml).toContain('data-testid="stt-transport-select-m-lfm"');
    expect(realtimeHtml).toContain('<option value="openai_realtime" selected="">Realtime (WS)</option>');

    const batchHtml = renderToStaticMarkup(
      <PlannerModelRow
        model={batchSttModel}
        providerKind="live-stt"
        busy={false}
        initialEditing={true}
        onSave={vi.fn()}
        onTest={vi.fn()}
        onRemove={vi.fn()}
      />,
    );
    expect(batchHtml).toContain('data-stt-transport="batch"');
    expect(batchHtml).toContain('>Batch<');
    expect(batchHtml).toContain('>Multilingual<');
    expect(batchHtml).toContain('data-testid="stt-transport-select-m-whisper"');

    // TTS-only models must not show STT transport badges or STT transport select
    const ttsHtml = renderToStaticMarkup(
      <PlannerModelRow
        model={ttsOnlyModel}
        providerKind="live-stt"
        busy={false}
        initialEditing={true}
        onSave={vi.fn()}
        onTest={vi.fn()}
        onRemove={vi.fn()}
      />,
    );
    expect(ttsHtml).not.toContain('stt-transport-badge');
    expect(ttsHtml).not.toContain('stt-transport-select');

    // Editing sttStreamingMode produces the expected PATCH payload for both single-purpose & openai-compatible models
    const patchedLfm = buildSttAwareModelPatch(
      { label: 'LFM Realtime Audio', capabilities: ['stt'] },
      'openai_realtime',
    );
    expect(patchedLfm).toEqual({
      label: 'LFM Realtime Audio',
      capabilities: ['stt'],
      sttStreamingMode: 'openai_realtime',
    });
  });

  it('PA-316: exposes optional gRPC address field on live-stt create/edit forms and saves grpcUrl patches', () => {
    const stubApi = {} as ApiClient;
    const onChangeGrpcUrl = vi.fn();

    // Create form shows gRPC address input for live-stt with exact placeholder & derived preview
    const liveAddProps = {
      kind: 'live-stt' as const,
      label: 'Local Live-STT',
      baseUrl: 'http://10.0.0.5:8000',
      grpcUrl: '',
      apiKey: '',
      endpoints: ['openai' as const],
      setupToken: '',
      codexAuthMode: 'device-code' as const,
      antigravityAuthMode: 'oauth' as const,
      hasLocalAgyAuth: false,
      busy: false,
      onChangeKind: vi.fn(),
      onChangeLabel: vi.fn(),
      onChangeBaseUrl: vi.fn(),
      onChangeGrpcUrl,
      onChangeApiKey: vi.fn(),
      onChangeEndpoints: vi.fn(),
      onChangeSetupToken: vi.fn(),
      onChangeCodexAuthMode: vi.fn(),
      onChangeAntigravityAuthMode: vi.fn(),
      onSubmit: vi.fn(),
    };
    const liveAddHtml = renderToStaticMarkup(<AddProviderForm {...liveAddProps} />);
    expect(liveAddHtml).toContain('data-testid="new-provider-grpc-url"');
    expect(liveAddHtml).toContain('e.g. 127.0.0.1:50051 — leave blank to derive from URL');
    expect(liveAddHtml).toContain('Effective gRPC target: <code>10.0.0.5:50051</code>');
    expect(liveAddHtml).toContain('plaintext');
    expect(liveAddHtml).toContain('grpcs://');

    // Create form shows TLS transport when baseUrl is https:// or grpcUrl is grpcs://
    const liveHttpsAddHtml = renderToStaticMarkup(
      <AddProviderForm {...liveAddProps} baseUrl="https://stt.example.com" grpcUrl="" />,
    );
    expect(liveHttpsAddHtml).toContain('Effective gRPC target: <code>stt.example.com:50051</code>');
    expect(liveHttpsAddHtml).toContain('· TLS');

    const liveGrpcsAddHtml = renderToStaticMarkup(
      <AddProviderForm {...liveAddProps} grpcUrl="grpcs://stt.example.com:50055" />,
    );
    expect(liveGrpcsAddHtml).toContain('Effective gRPC target: <code>stt.example.com:50055</code>');
    expect(liveGrpcsAddHtml).toContain('· TLS');

    // Non-live-stt create form hides gRPC address
    const oaiAddHtml = renderToStaticMarkup(
      <AddProviderForm {...liveAddProps} kind="openai-compatible" />,
    );
    expect(oaiAddHtml).not.toContain('new-provider-grpc-url');

    // Edit form shows gRPC address input + effective gRPC target for live-stt
    const liveProvider: PlannerProvider = {
      ...sampleProvider,
      id: 'p-live-1',
      label: 'GPU Live-STT',
      kind: 'live-stt',
      baseUrl: 'http://gpu.lan:8000',
      grpcUrl: '10.0.0.9:50055',
      hasApiKey: false,
    };
    const editHtml = renderToStaticMarkup(
      <PlannerProviderSection
        api={stubApi}
        provider={liveProvider}
        hasLocalAgyAuth={false}
        models={[]}
        busy={false}
        testingAll={false}
        testResults={{}}
        onSaveProvider={vi.fn()}
        onReload={vi.fn(async () => {})}
        onDeleteProvider={vi.fn()}
        onExportProvider={vi.fn()}
        onDiscoverModels={vi.fn(async () => ({ modelIds: [] }))}
        onAddModel={vi.fn()}
        onSetModelLimit={vi.fn()}
        onRemoveModel={vi.fn()}
        onDeleteAllModels={vi.fn()}
        onTestModel={vi.fn()}
        onTestAllModels={vi.fn()}
        onApiError={vi.fn()}
        onError={vi.fn()}
      />,
    );
    expect(editHtml).toContain('data-testid="provider-grpc-url-p-live-1"');
    expect(editHtml).toContain('value="10.0.0.9:50055"');
    expect(editHtml).toContain('Effective gRPC target: <code>10.0.0.9:50055</code>');

    // Save patch builder normalizes grpcUrl (trimmed value vs null when cleared) and omits for non-live-stt
    expect(
      buildPlannerProviderSavePatch({
        kind: 'live-stt',
        label: 'GPU Live-STT',
        baseUrl: 'http://gpu.lan:8000',
        grpcUrl: '  10.0.0.9:50060  ',
      }),
    ).toEqual({
      ok: true,
      patch: {
        label: 'GPU Live-STT',
        baseUrl: 'http://gpu.lan:8000',
        grpcUrl: '10.0.0.9:50060',
      },
    });
    expect(
      buildPlannerProviderSavePatch({
        kind: 'live-stt',
        label: 'GPU Live-STT',
        baseUrl: 'http://gpu.lan:8000',
        grpcUrl: '   ',
      }),
    ).toEqual({
      ok: true,
      patch: {
        label: 'GPU Live-STT',
        baseUrl: 'http://gpu.lan:8000',
        grpcUrl: null,
      },
    });
    expect(
      buildPlannerProviderSavePatch({
        kind: 'openai-compatible',
        label: 'Gateway',
        baseUrl: 'http://127.0.0.1:9000/v1',
        grpcUrl: '10.0.0.9:50060',
      }),
    ).toEqual({
      ok: true,
      patch: {
        label: 'Gateway',
        baseUrl: 'http://127.0.0.1:9000/v1',
      },
    });
  });

  it('PA-316: renders Note dictation model & language controls with active transport display and saves via API', async () => {
    const liveProv: PlannerProvider = {
      ...sampleProvider,
      id: 'p-live',
      label: 'Local Live-STT',
      kind: 'live-stt',
      baseUrl: 'http://127.0.0.1:8000',
      grpcUrl: '127.0.0.1:50052',
      hasApiKey: false,
    };
    const oaiProv: PlannerProvider = {
      ...sampleProvider,
      id: 'p-oai',
      label: 'Realtime Gateway',
      kind: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:9000/v1',
      hasApiKey: true,
    };
    const eouModel: PlannerModel = {
      ...sampleModel,
      id: 'm-eou',
      providerId: 'p-live',
      modelId: 'realtime_eou_120m-v1',
      label: 'Parakeet EOU',
      capabilities: ['stt'],
      sttStreamingMode: 'live_stt_grpc',
      sttHasEou: true,
      sttHasPunctuation: false,
      sttMultilingual: false,
    };
    const realtimeModel: PlannerModel = {
      ...sampleModel,
      id: 'm-lfm',
      providerId: 'p-oai',
      modelId: 'lfm2.5-audio-1.5b-realtime',
      label: 'LFM Realtime',
      capabilities: ['stt'],
      sttStreamingMode: 'openai_realtime',
      sttMultilingual: true,
    };
    const chatModel: PlannerModel = {
      ...sampleModel,
      id: 'm-chat',
      providerId: 'p-oai',
      modelId: 'gpt-4o',
      label: 'GPT-4o',
      capabilities: ['chat'],
    };
    const baseRuntimeSettings = {
      liveSttUrl: '',
      liveSttModel: '',
      liveSttTtsModel: '',
      voiceTurnSensitivity: 5,
      voiceTurnSilenceMs: 1200,
      voiceSpokenSummaryEnabled: true,
    } as Parameters<typeof VoiceUsageSection>[0]['runtimeSettings'];

    // 1. Inherited mode (noteDictationSttModelId === null -> inherits voiceSttModelId)
    const inheritedHtml = renderToStaticMarkup(
      <VoiceUsageSection
        voiceSttModelId="m-eou"
        voiceTtsModelId={null}
        noteDictationSttModelId={null}
        noteDictationLanguage="en-US"
        models={[eouModel, realtimeModel, chatModel]}
        providers={[liveProv, oaiProv]}
        runtimeSettings={baseRuntimeSettings}
        disabled={false}
        runtimeBusy={() => false}
        onChangeStt={vi.fn()}
        onChangeTts={vi.fn()}
        onChangeNoteDictationStt={vi.fn()}
        onChangeNoteDictationLanguage={vi.fn()}
        onSaveRuntimeDebounced={vi.fn()}
        onSaveRuntimeNow={vi.fn()}
      />,
    );
    expect(inheritedHtml).toContain('data-testid="planner-note-dictation-stt-model"');
    expect(inheritedHtml).toContain('Same as Voice STT (Parakeet EOU)');
    expect(inheritedHtml).toContain('LFM Realtime (Realtime (WS))');
    expect(inheritedHtml).not.toContain('GPT-4o');
    expect(inheritedHtml).toContain('data-testid="note-dictation-transport-indicator"');
    expect(inheritedHtml).toContain('>Streaming (gRPC)<');
    expect(inheritedHtml).toContain('<code>127.0.0.1:50052</code>');
    expect(inheritedHtml).toContain('inherited from Voice STT');
    expect(inheritedHtml).toContain('No punctuation');
    expect(inheritedHtml).toContain('EOU turn detection');
    expect(inheritedHtml).toContain('data-testid="planner-note-dictation-language"');
    expect(inheritedHtml).toContain('value="en-US"');

    // 2. Explicit Note dictation override (openai_realtime)
    const explicitHtml = renderToStaticMarkup(
      <VoiceUsageSection
        voiceSttModelId="m-eou"
        voiceTtsModelId={null}
        noteDictationSttModelId="m-lfm"
        noteDictationLanguage=""
        models={[eouModel, realtimeModel, chatModel]}
        providers={[liveProv, oaiProv]}
        runtimeSettings={baseRuntimeSettings}
        disabled={false}
        runtimeBusy={() => false}
        onChangeStt={vi.fn()}
        onChangeTts={vi.fn()}
        onChangeNoteDictationStt={vi.fn()}
        onChangeNoteDictationLanguage={vi.fn()}
        onSaveRuntimeDebounced={vi.fn()}
        onSaveRuntimeNow={vi.fn()}
      />,
    );
    expect(explicitHtml).toContain('>Realtime (WS)<');
    expect(explicitHtml).toContain('(/v1/realtime WebSocket)');
    expect(explicitHtml).toContain('Multilingual');
    expect(explicitHtml).not.toContain('inherited from Voice STT');

    // 3. Patch builders & API wire requests for grpcUrl, sttStreamingMode, noteDictationSttModelId, noteDictationLanguage
    expect(buildNoteDictationSettingsPatch({ modelId: 'm-lfm' })).toEqual({
      noteDictationSttModelId: 'm-lfm',
    });
    expect(buildNoteDictationSettingsPatch({ modelId: '' })).toEqual({
      noteDictationSttModelId: null,
    });
    expect(buildNoteDictationSettingsPatch({ language: '  zh-CN  ' })).toEqual({
      noteDictationLanguage: 'zh-CN',
    });

    const recordedCalls: Array<{ url: string; method: string; body: unknown }> = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      recordedCalls.push({
        url,
        method: init?.method ?? 'GET',
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    try {
      await api.updatePlannerProvider('p-live', { grpcUrl: '10.0.0.9:50055' });
      await api.updatePlannerModel('m-lfm', { sttStreamingMode: 'openai_realtime' });
      await api.updatePlannerSettings(buildNoteDictationSettingsPatch({ modelId: 'm-lfm' }));
      await api.updatePlannerSettings(buildNoteDictationSettingsPatch({ language: 'ja' }));
    } finally {
      globalThis.fetch = originalFetch;
    }

    expect(recordedCalls).toEqual([
      {
        url: '/api/planner/providers/p-live',
        method: 'PATCH',
        body: { grpcUrl: '10.0.0.9:50055' },
      },
      {
        url: '/api/planner/models/m-lfm',
        method: 'PATCH',
        body: { sttStreamingMode: 'openai_realtime' },
      },
      {
        url: '/api/planner/settings',
        method: 'PATCH',
        body: { noteDictationSttModelId: 'm-lfm' },
      },
      {
        url: '/api/planner/settings',
        method: 'PATCH',
        body: { noteDictationLanguage: 'ja' },
      },
    ]);

    // 4. Export & import round-trip preserves grpcUrl and STT metadata
    const exported = exportPlannerProviderPayload(liveProv, [eouModel]);
    expect(exported.grpcUrl).toBe('127.0.0.1:50052');
    expect(exported.models[0]).toMatchObject({
      modelId: 'realtime_eou_120m-v1',
      sttStreamingMode: 'live_stt_grpc',
      sttHasEou: true,
      sttHasPunctuation: false,
      sttMultilingual: false,
    });

    const createdProviders: unknown[] = [];
    const createdModels: unknown[] = [];
    const importer = new ProvidersImporter(
      {
        async createPlannerProvider(body) {
          createdProviders.push(body);
          return { ...liveProv, id: 'p-new', grpcUrl: body.grpcUrl ?? null };
        },
        async updatePlannerProvider(id, body) {
          return { ...liveProv, id, grpcUrl: body.grpcUrl ?? null };
        },
        async createPlannerModel(body) {
          createdModels.push(body);
          return { ...eouModel, id: 'm-new', providerId: body.providerId ?? 'p-new' };
        },
        async updatePlannerModel(id) {
          return { ...eouModel, id };
        },
        async createCustomClaudeProvider() {
          throw new Error('unused');
        },
        async updateCustomClaudeProvider() {
          throw new Error('unused');
        },
      },
      [],
      [],
      [],
    );
    await importer.importProvider(exported);
    expect(createdProviders[0]).toMatchObject({ grpcUrl: '127.0.0.1:50052' });
    expect(createdModels[0]).toMatchObject({
      modelId: 'realtime_eou_120m-v1',
      sttStreamingMode: 'live_stt_grpc',
      sttHasEou: true,
      sttHasPunctuation: false,
      sttMultilingual: false,
    });
  });

  it('PA-319: renders Note dictation LLM cleanup selector (default off), privacy disclosure, and persists cleanupMode patches', () => {
    const oaiProv: PlannerProvider = {
      ...sampleProvider,
      id: 'p-oai',
      label: 'OpenAI Gateway',
      kind: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:9000/v1',
      hasApiKey: true,
    };
    const fastChatModel: PlannerModel = {
      ...sampleModel,
      id: 'm-fast',
      providerId: 'p-oai',
      modelId: 'gpt-4o-mini',
      label: 'GPT-4o Mini',
      capabilities: ['chat'],
    };
    const baseRuntimeSettings = {
      liveSttUrl: '',
      liveSttModel: '',
      liveSttTtsModel: '',
      voiceTurnSensitivity: 5,
      voiceTurnSilenceMs: 1200,
      voiceSpokenSummaryEnabled: true,
    } as Parameters<typeof VoiceUsageSection>[0]['runtimeSettings'];

    const offHtml = renderToStaticMarkup(
      <VoiceUsageSection
        voiceSttModelId={null}
        voiceTtsModelId={null}
        noteDictationCleanupMode="off"
        titleModelId={fastChatModel.id}
        models={[fastChatModel]}
        providers={[oaiProv]}
        runtimeSettings={baseRuntimeSettings}
        disabled={false}
        runtimeBusy={() => false}
        onChangeStt={vi.fn()}
        onChangeTts={vi.fn()}
        onChangeNoteDictationCleanupMode={vi.fn()}
        onSaveRuntimeDebounced={vi.fn()}
        onSaveRuntimeNow={vi.fn()}
      />,
    );
    expect(offHtml).toContain('data-testid="planner-note-dictation-cleanup-mode"');
    expect(offHtml).toContain('<option value="off" selected="">');
    expect(offHtml).toContain('Off by default so local speech-to-text never silently sends private notes');

    const liveHtml = renderToStaticMarkup(
      <VoiceUsageSection
        voiceSttModelId={null}
        voiceTtsModelId={null}
        noteDictationCleanupMode="live"
        titleModelId={fastChatModel.id}
        models={[fastChatModel]}
        providers={[oaiProv]}
        runtimeSettings={baseRuntimeSettings}
        disabled={false}
        runtimeBusy={() => false}
        onChangeStt={vi.fn()}
        onChangeTts={vi.fn()}
        onChangeNoteDictationCleanupMode={vi.fn()}
        onSaveRuntimeDebounced={vi.fn()}
        onSaveRuntimeNow={vi.fn()}
      />,
    );
    expect(liveHtml).toContain('<option value="live" selected="">');
    expect(liveHtml).toContain('GPT-4o Mini');
    expect(liveHtml).toContain('OpenAI Gateway (http://127.0.0.1:9000/v1)');
    expect(liveHtml).toContain('never logged');

    expect(buildNoteDictationSettingsPatch({ cleanupMode: 'on-stop' })).toEqual({
      noteDictationCleanupMode: 'on-stop',
    });
    expect(buildNoteDictationSettingsPatch({ cleanupMode: 'live' })).toEqual({
      noteDictationCleanupMode: 'live',
    });
  });
});

