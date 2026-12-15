import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  ANTIGRAVITY_OAUTH_PROVIDER_DISCLOSURE,
  CLAUDE_OAUTH_PROVIDER_DISCLOSURE,
  CODEX_OAUTH_PROVIDER_DISCLOSURE,
  type PlannerModel,
  type PlannerProvider,
} from '@pocketagent/protocol';
import type { ApiClient } from '../api/client.js';
import {
  AutocompleteModelSection,
  autocompleteModeSummary,
  autocompleteModelDisclosure,
  autocompleteSourceLabel,
  computeDiscoveredModelSuggestions,
  computeModelSuggestions,
  ModelLabelEditor,
  PlannerModelRow,
  PlannerProviderSection,
  ProvidersAndModelsPage,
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
  it('renders LLM providers, Embeddings, TTS / STT, and Gemini Live sections under one settings page', () => {
    const html = renderToStaticMarkup(
      <ProvidersAndModelsPage onApiError={vi.fn()} onBack={vi.fn()} />,
    );

    expect(html).toContain('<h2>Providers and Models</h2>');
    expect(html).toContain('<h3>Pocket Agent Providers</h3>');
    expect(html).toContain('<h3>Autocomplete model</h3>');
    expect(html).toContain('<h3>Embeddings</h3>');
    expect(html).toContain('<h3>TTS / STT</h3>');
    expect(html).toContain('<h3>Gemini Live</h3>');
    expect(html).toContain('title="Export all providers, models, embeddings, voice, and code agents to JSON"');
    expect(html).toContain('title="Import providers and models from JSON"');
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
          },
          rows: [
            {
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
                emptyRate: null,
                errorRate: null,
                emptyOrErrorRate: null,
              },
              latencyP50Ms: null,
              latencyP95Ms: null,
            },
            {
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
                emptyRate: 0.2,
                errorRate: 0.1,
                emptyOrErrorRate: 0.3,
              },
              latencyP50Ms: 125,
              latencyP95Ms: 410,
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
          },
          rows: [
            {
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
                emptyRate: 0.2,
                errorRate: 0,
                emptyOrErrorRate: 0.2,
              },
              latencyP50Ms: 92,
              latencyP95Ms: 160,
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
          emptyRate: 0,
          errorRate: 0,
          emptyOrErrorRate: 0,
        },
        latencyP50Ms: 80,
        latencyP95Ms: 80,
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
});

