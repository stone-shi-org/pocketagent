import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ANTHROPIC_PROVIDER_DEFAULTS,
  ANTIGRAVITY_OAUTH_PROVIDER_DISCLOSURE,
  CLAUDE_OAUTH_PROVIDER_DISCLOSURE,
  CODEX_OAUTH_PROVIDER_DISCLOSURE,
  DEEPSEEK_PROVIDER_DEFAULTS,
  GEMINI_PROVIDER_DEFAULTS,
  IDEOGRAM_PROVIDER_DEFAULTS,
  OPENAI_PROVIDER_DEFAULTS,
  OPENCODE_GO_PROVIDER_DEFAULTS,
  OPENCODE_ZEN_PROVIDER_DEFAULTS,
  PLANNER_MODEL_CAPABILITIES,
  defaultEndpointsForProviderKind,
  effectivePlannerModelCapabilities,
  effectiveSttStreamingMode,
  isAudioProviderKind,
  isFixedEndpointProviderKind,
  isImageProviderKind,
  isSubscriptionProviderKind,
  parseTemplatePayload,
  plannerModelHasCapability,
  resolveLiveSttGrpcTarget,
  type AutocompleteContextLevel,
  type AutocompleteDetectionReason,
  type AutocompleteEffectiveMode,
  type AutocompleteRequestType,
  type AutocompleteStatsResponse,
  type AutocompleteStatsRow,
  type AutocompleteSurfaceFilter,
  type ClaudeOAuthAuthorizeResponse,
  type ClaudeProviderTemplatePayload,
  type ClaudeProviderUsageResponse,
  type CodexDeviceCodeStartResponse,
  type DiscoverPlannerModelsResponse,
  type DiscoveredPlannerModel,
  type GeminiLiveSettingsDto,
  type NoteAutocompleteMode,
  type NoteDictationCleanupMode,
  type PlannerModel,
  type PlannerModelCapability,
  type PlannerProvider,
  type PlannerProviderEndpoint,
  type PlannerProviderKind,
  type PlannerProviderTemplatePayload,
  type PlannerSettingsDto,
  type ProvidersAndModelsExportData,
  type SettingsResponse,
  type SttStreamingMode,
  type TestPlannerEmbeddingResponse,
  type TestPlannerModelResponse,
  type UpdateGeminiLiveSettingsRequest,
  type UpdatePlannerModelRequest,
  type UpdateSettingsRequest,
} from '@pocketagent/protocol';
import { ApiError, type ApiClient } from '../api/client.js';
import { ConfirmDialog } from '../components/ConfirmDialog.js';
import { Icon } from '../components/Icon.js';
import { TopbarDisclosureBadge } from '../components/TopbarDisclosureBadge.js';
import { useHostApi, useHostEndpoint } from '../hosts/HostContext.js';
import {
  setCachedAutocompleteContextLevel,
  setCachedAutocompleteLogText,
  setCachedAutocompleteModelId,
  setCachedNoteAutocompleteContextLevel,
  setCachedNoteAutocompleteMode,
  setCachedNoteDictationCleanupMode,
} from '../agent/prompt-autocomplete.js';
import { flushAutocompleteMetrics } from '../agent/autocomplete-metrics.js';
import { unlockAudioContext } from '../audio/audio-context.js';
import {
  playTestModelAudio,
  type TestAudioPlaybackHandle,
} from '../agent/feature-availability.js';
import {
  exportClaudeProviderPayload,
  exportPlannerProviderPayload,
} from '../agent/hub-template-export.js';
import { exportToJsonFile } from '../agent/json-transfer.js';
import { useJsonImport } from '../hooks/useJsonImport.js';
import { ProvidersImporter, describeImportReport } from '../agent/providers-import.js';
import {
  PROVIDER_FILTER_OPTIONS,
  PROVIDER_KIND_GROUPS,
  defaultCapabilitiesForNewModel,
  inferAudioRoleFromModelId,
  isSinglePurposeProviderKind,
  providerKindDefaults,
  providerKindRequiresBaseUrl,
  providerMatchesFilter,
  type AudioModelRole,
  type ProviderFilterCategory,
} from '../components/ProviderCatalogHelpers.js';
import {
  EmbeddingsUsageSection,
  GeminiLiveUsageSection,
  HandwritingModelUsageSection,
  ImageGenerationUsageSection,
  STT_STREAMING_MODE_LABELS,
  TitleModelUsageSection,
  VoiceUsageSection,
  embeddingModelDisclosure,
  geminiLiveModelDisclosure,
  handwritingModelDisclosure,
  stickerImageModelDisclosure,
  titleModelDisclosure,
} from '../components/ProviderUsageSections.js';

export {
  PROVIDER_FILTER_OPTIONS,
  PROVIDER_KIND_GROUPS,
  defaultCapabilitiesForNewModel,
  inferAudioRoleFromModelId,
  isSinglePurposeProviderKind,
  providerKindDefaults,
  providerKindRequiresBaseUrl,
  providerMatchesFilter,
  type AudioModelRole,
  type ProviderFilterCategory,
  EmbeddingsUsageSection,
  GeminiLiveUsageSection,
  HandwritingModelUsageSection,
  ImageGenerationUsageSection,
  STT_STREAMING_MODE_LABELS,
  TitleModelUsageSection,
  VoiceUsageSection,
  embeddingModelDisclosure,
  geminiLiveModelDisclosure,
  handwritingModelDisclosure,
  stickerImageModelDisclosure,
  titleModelDisclosure,
};

type RuntimeSettings = SettingsResponse['settings'];

const DEBOUNCE_MS = 500;

const CAPABILITY_LABELS: Readonly<Record<PlannerModelCapability, string>> = {
  chat: 'Chat',
  image: 'Image',
  embedding: 'Embedding',
  live: 'Live',
  stt: 'STT',
  tts: 'TTS',
};

const ANTIGRAVITY_SUGGESTED_MODELS: readonly string[] = [
  'auto',
  'gemini-3.7-flash-high',
  'fable-5.1-high',
  'fable-5.1-low',
  'opus-5.5-thinking',
  'gemini-3.1-pro-high',
  'gemini-3.1-pro-low',
  'gemini-3-flash',
  'claude-sonnet-4-6',
  'claude-opus-4-6-thinking',
  'gpt-oss-120b-medium',
];

interface Props {
  onApiError: (error: unknown) => void;
  /** Present only on the phone route or tab strip close action. */
  onBack?: () => void;
  /** True while this tab is visible on desktop; transitions false -> true flush & refresh autocomplete metrics. */
  active?: boolean;
}

/**
 * PA-132 / PA-148: "Providers and Models" settings page — consolidates the
 * Pocket Agent LLM providers and per-provider model catalogs, embeddings,
 * the self-hosted TTS/STT voice pipeline settings, and Gemini Live
 * configuration in one place.
 */
export function ProvidersAndModelsPage({ onApiError, onBack, active = true }: Props): JSX.Element {
  const api = useHostApi();
  const hostEndpoint = useHostEndpoint();
  const hostId = hostEndpoint.id;
  const [providers, setProviders] = useState<PlannerProvider[] | null>(null);
  const [hasLocalAgyAuth, setHasLocalAgyAuth] = useState(false);
  const [models, setModels] = useState<PlannerModel[] | null>(null);
  const [plannerSettings, setPlannerSettings] = useState<PlannerSettingsDto | null>(null);
  const [runtimeData, setRuntimeData] = useState<SettingsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [pendingRuntime, setPendingRuntime] = useState<Set<string>>(new Set());
  const debounceTimers = useRef<Record<string, ReturnType<typeof setTimeout>>>({});

  // Provider catalog filter & add-provider state
  const [providerFilter, setProviderFilter] = useState<ProviderFilterCategory>('all');
  const [addingProvider, setAddingProvider] = useState(false);
  const [newProviderKind, setNewProviderKind] = useState<PlannerProviderKind>('openai-compatible');
  const [newProviderLabel, setNewProviderLabel] = useState('');
  const [newProviderBaseUrl, setNewProviderBaseUrl] = useState('');
  const [newProviderGrpcUrl, setNewProviderGrpcUrl] = useState('');
  const [newProviderApiKey, setNewProviderApiKey] = useState('');
  const [newProviderEndpoints, setNewProviderEndpoints] = useState<PlannerProviderEndpoint[]>([
    'openai',
  ]);
  const [newProviderSetupToken, setNewProviderSetupToken] = useState('');
  const [newProviderCodexAuthMode, setNewProviderCodexAuthMode] = useState<'device-code' | 'cli-readonly'>('device-code');
  const [newProviderAntigravityAuthMode, setNewProviderAntigravityAuthMode] = useState<'cli-import' | 'oauth'>('cli-import');
  const [confirmingDeleteProvider, setConfirmingDeleteProvider] = useState<PlannerProvider | null>(null);
  const [confirmingDeleteAllForProvider, setConfirmingDeleteAllForProvider] = useState<PlannerProvider | null>(null);
  const [testResults, setTestResults] = useState<Record<string, TestPlannerModelResponse | 'testing'>>({});
  const [testingProviderId, setTestingProviderId] = useState<string | null>(null);
  const [playingModelId, setPlayingModelId] = useState<string | null>(null);
  const activeAudioHandleRef = useRef<TestAudioPlaybackHandle | null>(null);
  const [probingAutocomplete, setProbingAutocomplete] = useState(false);
  const autocompleteProbeAbortRef = useRef<AbortController | null>(null);
  const autocompleteProbeSeqRef = useRef(0);
  const [draggingProviderId, setDraggingProviderId] = useState<string | null>(null);
  const [dragOverProviderId, setDragOverProviderId] = useState<string | null>(null);
  // PA-246 / PA-313: Autocomplete 7-day metrics, surface filter & event log actions
  const [autocompleteStats, setAutocompleteStats] = useState<AutocompleteStatsResponse | null>(null);
  const [autocompleteSurface, setAutocompleteSurface] = useState<AutocompleteSurfaceFilter>('all');
  const autocompleteSurfaceRef = useRef<AutocompleteSurfaceFilter>('all');
  const autocompleteStatsSeqRef = useRef(0);
  const [downloadingAutocompleteEvents, setDownloadingAutocompleteEvents] = useState(false);
  const [confirmingClearAutocompleteMetrics, setConfirmingClearAutocompleteMetrics] = useState(false);
  const [clearingAutocompleteMetrics, setClearingAutocompleteMetrics] = useState(false);

  // Embeddings test & Gemini Live usage state (PA-307)
  const [testingEmbeddings, setTestingEmbeddings] = useState(false);
  const [embeddingTestResult, setEmbeddingTestResult] = useState<TestPlannerEmbeddingResponse | null>(null);
  const [geminiLiveSettings, setGeminiLiveSettings] = useState<GeminiLiveSettingsDto | null>(null);

  const load = useCallback(async () => {
    try {
      // Flush any buffered client autocomplete metrics before reading the 7-day table.
      await flushAutocompleteMetrics(hostId).catch(() => false);
      const statsSeq = ++autocompleteStatsSeqRef.current;
      const [pr, mo, se, rt, acStats, liveSettings] = await Promise.all([
        api.listPlannerProviders(),
        api.listPlannerModels(),
        api.getPlannerSettings(),
        api.getSettings(),
        api.getAutocompleteStats(7, autocompleteSurfaceRef.current).catch(() => null),
        api.getGeminiLiveSettings().catch(() => null),
      ]);
      setProviders(pr.providers);
      setHasLocalAgyAuth(Boolean(pr.hasLocalAgyAuth));
      setModels(mo.models);
      setPlannerSettings(se);
      setCachedAutocompleteModelId(hostId, se.autocompleteModelId ?? null);
      setCachedAutocompleteLogText(hostId, Boolean(se.autocompleteLogText));
      setCachedAutocompleteContextLevel(hostId, se.autocompleteContextLevel ?? 'basic');
      setCachedNoteAutocompleteMode(hostId, se.noteAutocompleteMode ?? 'off');
      setCachedNoteAutocompleteContextLevel(hostId, se.noteAutocompleteContextLevel ?? 'basic');
      setCachedNoteDictationCleanupMode(hostId, se.noteDictationCleanupMode ?? 'off');
      if (autocompleteStatsSeqRef.current === statsSeq) {
        setAutocompleteStats(acStats);
      }
      setGeminiLiveSettings(liveSettings);
      setEmbeddingTestResult(null);
      setRuntimeData(rt);
      setError(null);
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not load Providers and Models settings.');
    }
  }, [api, hostId, onApiError]);

  useEffect(() => {
    void load();
  }, [load]);

  // PA-246 / PA-247: On Desktop, the Providers & Models utility tab stays mounted
  // across tab switches, so flush buffered client metrics and refresh the 7-day
  // table whenever the tab becomes active again.
  const prevActiveRef = useRef(active);
  useEffect(() => {
    const wasActive = prevActiveRef.current;
    prevActiveRef.current = active;
    if (!wasActive && active) {
      let cancelled = false;
      void (async () => {
        await flushAutocompleteMetrics(hostId).catch(() => false);
        const statsSeq = ++autocompleteStatsSeqRef.current;
        const fresh = await api.getAutocompleteStats(7, autocompleteSurfaceRef.current).catch(() => null);
        if (!cancelled && fresh && autocompleteStatsSeqRef.current === statsSeq) {
          setAutocompleteStats(fresh);
        }
      })();
      return () => {
        cancelled = true;
      };
    }
    return undefined;
  }, [active, api, hostId]);

  useEffect(() => {
    return () => {
      activeAudioHandleRef.current?.stop();
    };
  }, []);

  useEffect(() => {
    const timers = debounceTimers.current;
    return () => {
      for (const t of Object.values(timers)) clearTimeout(t);
      autocompleteProbeAbortRef.current?.abort();
    };
  }, []);

  const withBusy = useCallback(
    async (action: () => Promise<unknown>) => {
      setBusy(true);
      try {
        await action();
        await load();
      } catch (err) {
        onApiError(err);
        setError(err instanceof ApiError ? err.message : 'That did not work.');
      } finally {
        setBusy(false);
      }
    },
    [load, onApiError],
  );

  const saveRuntime = useCallback(
    async (patch: UpdateSettingsRequest, keys: string[]) => {
      setPendingRuntime((prev) => new Set([...prev, ...keys]));
      try {
        const res = await api.updateSettings(patch);
        setRuntimeData(res);
        setError(null);
      } catch (err) {
        onApiError(err);
        setError(err instanceof ApiError ? err.message : 'Could not save.');
        void load();
      } finally {
        setPendingRuntime((prev) => {
          const next = new Set(prev);
          for (const k of keys) next.delete(k);
          return next;
        });
      }
    },
    [api, onApiError, load],
  );

  const saveRuntimeNow = useCallback(
    (key: keyof UpdateSettingsRequest, value: unknown) => {
      setRuntimeData((prev) =>
        prev ? ({ ...prev, settings: { ...prev.settings, [key]: value } as RuntimeSettings }) : prev,
      );
      void saveRuntime({ [key]: value } as UpdateSettingsRequest, [key]);
    },
    [saveRuntime],
  );

  const saveRuntimeDebounced = useCallback(
    (key: keyof UpdateSettingsRequest, value: unknown) => {
      setRuntimeData((prev) =>
        prev ? ({ ...prev, settings: { ...prev.settings, [key]: value } as RuntimeSettings }) : prev,
      );
      const timers = debounceTimers.current;
      const existing = timers[key as string];
      if (existing) clearTimeout(existing);
      timers[key as string] = setTimeout(() => {
        void saveRuntime({ [key]: value } as UpdateSettingsRequest, [key]);
      }, DEBOUNCE_MS);
    },
    [saveRuntime],
  );

  const stopTestAudio = useCallback((): void => {
    activeAudioHandleRef.current?.stop();
    activeAudioHandleRef.current = null;
    setPlayingModelId(null);
  }, []);

  const playModelTestAudio = useCallback((modelId: string, result: TestPlannerModelResponse): void => {
    if (!result.audioBase64) return;
    activeAudioHandleRef.current?.stop();
    activeAudioHandleRef.current = playTestModelAudio(result, (playing) => {
      setPlayingModelId((current) => (playing ? modelId : current === modelId ? null : current));
    });
  }, []);

  const handleSelectNewProviderKind = (nextKind: PlannerProviderKind): void => {
    const prevDefaults = providerKindDefaults(newProviderKind);
    const nextDefaults = providerKindDefaults(nextKind);
    setNewProviderKind(nextKind);
    setNewProviderEndpoints(defaultEndpointsForProviderKind(nextKind));
    if (!newProviderLabel.trim() || newProviderLabel.trim() === prevDefaults.label) {
      setNewProviderLabel(nextDefaults.label);
    }
    if (!newProviderBaseUrl.trim() || newProviderBaseUrl.trim() === prevDefaults.baseUrl) {
      setNewProviderBaseUrl(nextDefaults.baseUrl);
    }
    if (nextKind !== 'live-stt') {
      setNewProviderGrpcUrl('');
    }
    if (nextKind === 'antigravity-oauth') {
      setNewProviderAntigravityAuthMode(hasLocalAgyAuth ? 'cli-import' : 'oauth');
    }
  };

  const createProvider = (): void => {
    const label = newProviderLabel.trim();
    const baseUrl = newProviderBaseUrl.trim();
    const grpcUrl = newProviderGrpcUrl.trim();
    const apiKey = newProviderApiKey.trim();
    const setupToken = newProviderSetupToken.trim();
    if (!label) {
      setError('Provider label is required.');
      return;
    }
    if (providerKindRequiresBaseUrl(newProviderKind) && !baseUrl) {
      setError(`Base URL is required for ${newProviderKind} providers.`);
      return;
    }
    void withBusy(async () => {
      if (newProviderKind === 'claude-oauth') {
        await api.createPlannerProvider({
          label,
          kind: 'claude-oauth',
          ...(baseUrl.length > 0 ? { baseUrl } : {}),
          ...(setupToken.length > 0 ? { setupToken } : {}),
        });
      } else if (newProviderKind === 'codex-oauth') {
        await api.createPlannerProvider({
          label,
          kind: 'codex-oauth',
          authMode: newProviderCodexAuthMode,
          ...(baseUrl.length > 0 ? { baseUrl } : {}),
        });
      } else if (newProviderKind === 'antigravity-oauth') {
        await api.createPlannerProvider({
          label,
          kind: 'antigravity-oauth',
          authMode: hasLocalAgyAuth ? newProviderAntigravityAuthMode : 'oauth',
          ...(baseUrl.length > 0 ? { baseUrl } : {}),
        });
      } else if (isFixedEndpointProviderKind(newProviderKind)) {
        await api.createPlannerProvider({
          label,
          kind: newProviderKind,
          ...(baseUrl.length > 0 ? { baseUrl } : {}),
          ...(newProviderKind === 'live-stt' && grpcUrl.length > 0 ? { grpcUrl } : {}),
          ...(apiKey.length > 0 ? { apiKey } : {}),
        });
      } else {
        await api.createPlannerProvider({
          label,
          kind: newProviderKind,
          ...(baseUrl.length > 0 ? { baseUrl } : {}),
          ...(apiKey.length > 0 ? { apiKey } : {}),
          endpoints: newProviderEndpoints.length > 0
            ? newProviderEndpoints
            : defaultEndpointsForProviderKind(newProviderKind),
        });
      }
      setNewProviderLabel('');
      setNewProviderBaseUrl('');
      setNewProviderGrpcUrl('');
      setNewProviderApiKey('');
      setNewProviderEndpoints(['openai']);
      setNewProviderSetupToken('');
      setNewProviderCodexAuthMode('device-code');
      setNewProviderAntigravityAuthMode(hasLocalAgyAuth ? 'cli-import' : 'oauth');
      setNewProviderKind('openai-compatible');
      setAddingProvider(false);
    });
  };

  const confirmDeleteProvider = (): void => {
    const target = confirmingDeleteProvider;
    if (!target) return;
    setConfirmingDeleteProvider(null);
    void withBusy(async () => {
      await api.deletePlannerProvider(target.id);
    });
  };

  /** PA-307: unified Embeddings model assignment (`embeddingModelRowId`). */
  const saveEmbeddingModelRow = (value: string): void => {
    setEmbeddingTestResult(null);
    void withBusy(() => api.updatePlannerSettings({ embeddingModelRowId: value || null }));
  };

  /** PA-307: Voice input (STT) model assignment (`voiceSttModelId`). */
  const saveVoiceSttModel = (value: string): void => {
    void withBusy(() => api.updatePlannerSettings({ voiceSttModelId: value || null }));
  };

  /** PA-316: Notes dictation STT model assignment (`noteDictationSttModelId`; null inherits `voiceSttModelId`). */
  const saveNoteDictationSttModel = (value: string): void => {
    void withBusy(() =>
      api.updatePlannerSettings(buildNoteDictationSettingsPatch({ modelId: value })),
    );
  };

  /** PA-316: Default language hint for Notes dictation (`noteDictationLanguage`; '' = auto-detect). */
  const saveNoteDictationLanguage = (value: string): void => {
    void withBusy(() =>
      api.updatePlannerSettings(buildNoteDictationSettingsPatch({ language: value })),
    );
  };

  /** PA-319: Host-level opt-in LLM cleanup mode for Notes dictation (`'off' | 'on-stop' | 'live'`). */
  const saveNoteDictationCleanupMode = (mode: NoteDictationCleanupMode): void => {
    void withBusy(async () => {
      const updated = await api.updatePlannerSettings(
        buildNoteDictationSettingsPatch({ cleanupMode: mode }),
      );
      setCachedNoteDictationCleanupMode(hostId, updated.noteDictationCleanupMode ?? mode);
      return updated;
    });
  };

  /** PA-307: Voice talk-back (TTS) model assignment (`voiceTtsModelId`). */
  const saveVoiceTtsModel = (value: string): void => {
    void withBusy(() => api.updatePlannerSettings({ voiceTtsModelId: value || null }));
  };

  /** PA-307: Realtime Voice (Gemini Live) model assignment (`geminiLiveModelId`). */
  const saveGeminiLiveModel = (value: string): void => {
    void withBusy(() => api.updatePlannerSettings({ geminiLiveModelId: value || null }));
  };

  /** PA-307: Gemini Live behavior knobs (prebuilt voice name & idle auto-off). */
  const saveGeminiLiveSettings = (patch: UpdateGeminiLiveSettingsRequest): void => {
    void withBusy(async () => {
      const updated = await api.updateGeminiLiveSettings(patch);
      setGeminiLiveSettings(updated);
    });
  };

  /** PA-165: see `PlannerSettingsDto.titleModelId`. Saved on change, like
      the other one-control settings here. */
  const saveTitleModel = (value: string): void => {
    void withBusy(() => api.updatePlannerSettings({ titleModelId: value || null }));
  };

  /** PA-298: see `PlannerSettingsDto.handwritingModelId`. Must be an image-capable chat model. */
  const saveHandwritingModel = (value: string): void => {
    void withBusy(() => api.updatePlannerSettings({ handwritingModelId: value || null }));
  };

  /** PA-299: see `PlannerSettingsDto.stickerImageModelId`. Must have the `image` capability. */
  const saveStickerImageModel = (value: string): void => {
    void withBusy(() => api.updatePlannerSettings({ stickerImageModelId: value || null }));
  };

  const runAutocompleteProbe = useCallback(async () => {
    autocompleteProbeAbortRef.current?.abort();
    const ac = new AbortController();
    autocompleteProbeAbortRef.current = ac;
    const seq = ++autocompleteProbeSeqRef.current;
    setProbingAutocomplete(true);
    try {
      await api.completePrompt({ text: '', warmup: true }, ac.signal);
      if (ac.signal.aborted || seq !== autocompleteProbeSeqRef.current) return;
      const refreshed = await api.getPlannerSettings();
      if (ac.signal.aborted || seq !== autocompleteProbeSeqRef.current) return;
      setPlannerSettings(refreshed);
    } catch {
      // Probe failures degrade silently on the server.
    } finally {
      if (seq === autocompleteProbeSeqRef.current) {
        setProbingAutocomplete(false);
      }
      if (autocompleteProbeAbortRef.current === ac) {
        autocompleteProbeAbortRef.current = null;
      }
    }
  }, [api]);

  /** PA-244 / PA-245: see `PlannerSettingsDto.autocompleteModelId`. Saved on
      change; resets `autocompleteRequestType` to `'auto'` on the server and
      probes the endpoint once so the card shows the detected wire mode. */
  const saveAutocompleteModel = (value: string): void => {
    const next = value || null;
    autocompleteProbeAbortRef.current?.abort();
    autocompleteProbeSeqRef.current += 1;
    setProbingAutocomplete(false);
    let shouldProbe = false;
    void withBusy(async () => {
      const updated = await api.updatePlannerSettings({ autocompleteModelId: next });
      setCachedAutocompleteModelId(hostId, updated.autocompleteModelId ?? null);
      shouldProbe = Boolean(
        updated.autocompleteModelId &&
          (updated.autocompleteRequestType ?? 'auto') === 'auto' &&
          !updated.autocompleteEffectiveMode,
      );
    }).then(() => {
      if (shouldProbe) {
        void runAutocompleteProbe();
      }
    });
  };

  /** PA-245: see `PlannerSettingsDto.autocompleteRequestType`. Explicit Plain
      and Chat choices are honoured with no probing; switching back to Auto
      probes once only if no cached detection exists yet. */
  const saveAutocompleteRequestType = (value: AutocompleteRequestType): void => {
    autocompleteProbeAbortRef.current?.abort();
    autocompleteProbeSeqRef.current += 1;
    setProbingAutocomplete(false);
    let shouldProbe = false;
    void withBusy(async () => {
      const updated = await api.updatePlannerSettings({ autocompleteRequestType: value });
      shouldProbe = Boolean(
        updated.autocompleteModelId && value === 'auto' && !updated.autocompleteEffectiveMode,
      );
    }).then(() => {
      if (shouldProbe) {
        void runAutocompleteProbe();
      }
    });
  };

  /** PA-246: opt-in debug text logging in SQLite `autocomplete_events`. */
  const saveAutocompleteLogText = (enabled: boolean): void => {
    void withBusy(async () => {
      const updated = await api.updatePlannerSettings({ autocompleteLogText: enabled });
      setCachedAutocompleteLogText(hostId, Boolean(updated.autocompleteLogText));
    });
  };

  /** PA-247: basic vs rich context sent to the autocomplete model. */
  const saveAutocompleteContextLevel = (value: AutocompleteContextLevel): void => {
    void withBusy(async () => {
      const updated = await api.updatePlannerSettings({ autocompleteContextLevel: value });
      setCachedAutocompleteContextLevel(hostId, updated.autocompleteContextLevel ?? 'basic');
    });
  };

  /** PA-311: host-level opt-in mode for model-backed inline note autocomplete. */
  const saveNoteAutocompleteMode = (value: NoteAutocompleteMode): void => {
    void withBusy(async () => {
      const updated = await api.updatePlannerSettings({ noteAutocompleteMode: value });
      setCachedNoteAutocompleteMode(hostId, updated.noteAutocompleteMode ?? 'off');
    });
  };

  /** PA-312: host-level server-authoritative context level for inline note autocomplete. */
  const saveNoteAutocompleteContextLevel = (value: AutocompleteContextLevel): void => {
    void withBusy(async () => {
      const updated = await api.updatePlannerSettings({ noteAutocompleteContextLevel: value });
      setCachedNoteAutocompleteContextLevel(
        hostId,
        updated.noteAutocompleteContextLevel ?? 'basic',
      );
    });
  };

  /** PA-313: switch the autocomplete metrics surface filter and reload stats. */
  const changeAutocompleteSurface = (next: AutocompleteSurfaceFilter): void => {
    if (next === autocompleteSurfaceRef.current) return;
    autocompleteSurfaceRef.current = next;
    setAutocompleteSurface(next);
    const statsSeq = ++autocompleteStatsSeqRef.current;
    void (async () => {
      try {
        await flushAutocompleteMetrics(hostId).catch(() => false);
        const fresh = await api.getAutocompleteStats(7, next);
        if (autocompleteStatsSeqRef.current === statsSeq) {
          setAutocompleteStats(fresh);
        }
      } catch (err) {
        if (autocompleteStatsSeqRef.current === statsSeq) {
          onApiError(err);
        }
      }
    })();
  };

  /** PA-246 / PA-313: download the bounded autocomplete event log as JSONL. */
  const downloadAutocompleteEvents = (): void => {
    setDownloadingAutocompleteEvents(true);
    setError(null);
    const surface = autocompleteSurfaceRef.current;
    void (async () => {
      try {
        await flushAutocompleteMetrics(hostId).catch(() => false);
        const ndjson = await api.downloadAutocompleteEvents(
          surface !== 'all' ? { surface } : undefined,
        );
        const blob = new Blob([ndjson], { type: 'application/x-ndjson;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download =
          surface === 'all' ? 'autocomplete-events.jsonl' : `autocomplete-events-${surface}.jsonl`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
      } catch (err) {
        onApiError(err);
        setError(err instanceof ApiError ? err.message : 'Could not download autocomplete event log.');
      } finally {
        setDownloadingAutocompleteEvents(false);
      }
    })();
  };

  /** PA-246: clear both daily counters and bounded event log (including any stored text). */
  const confirmClearAutocompleteMetrics = (): void => {
    setConfirmingClearAutocompleteMetrics(false);
    setClearingAutocompleteMetrics(true);
    setError(null);
    void (async () => {
      try {
        await Promise.all([api.clearAutocompleteMetrics(), api.clearAutocompleteEvents()]);
        const statsSeq = ++autocompleteStatsSeqRef.current;
        const refreshed = await api
          .getAutocompleteStats(7, autocompleteSurfaceRef.current)
          .catch(() => null);
        if (autocompleteStatsSeqRef.current === statsSeq) {
          setAutocompleteStats(refreshed);
        }
      } catch (err) {
        onApiError(err);
        setError(err instanceof ApiError ? err.message : 'Could not clear autocomplete metrics.');
      } finally {
        setClearingAutocompleteMetrics(false);
      }
    })();
  };

  const testEmbeddings = (): void => {
    setTestingEmbeddings(true);
    setEmbeddingTestResult(null);
    void (async () => {
      try {
        const result = await api.testPlannerEmbeddings();
        setEmbeddingTestResult(result);
      } catch (err) {
        onApiError(err);
        setEmbeddingTestResult({
          ok: false,
          message: err instanceof ApiError ? err.message : 'Test failed.',
          dims: 0,
          latencyMs: 0,
        });
      } finally {
        setTestingEmbeddings(false);
      }
    })();
  };

  const setModelLimit = (id: string, patch: UpdatePlannerModelRequest): void => {
    void withBusy(async () => {
      await api.updatePlannerModel(id, patch);
      await load();
    });
  };

  const removeModel = (id: string): void => {
    void withBusy(() => api.deletePlannerModel(id));
  };

  const confirmDeleteAllModels = (): void => {
    const target = confirmingDeleteAllForProvider;
    setConfirmingDeleteAllForProvider(null);
    if (!target) return;
    void withBusy(async () => {
      await api.deleteAllPlannerModels(target.id);
      setTestResults({});
    });
  };

  const runModelTest = async (id: string, opts?: { autoPlayAudio?: boolean }): Promise<void> => {
    const autoPlayAudio = opts?.autoPlayAudio ?? true;
    const targetModel = (models ?? []).find((m) => m.id === id);
    if (autoPlayAudio && targetModel && plannerModelHasCapability(targetModel, 'tts')) {
      void unlockAudioContext();
    }
    setTestResults((prev) => ({ ...prev, [id]: 'testing' }));
    try {
      const result = await api.testPlannerModel(id);
      setTestResults((prev) => ({ ...prev, [id]: result }));
      if (result.ok) {
        setPlannerSettings((prev) =>
          prev && prev.autocompleteModelId === id
            ? { ...prev, autocompleteModelLatencyMs: result.latencyMs }
            : prev,
        );
        if (autoPlayAudio && result.audioBase64) {
          playModelTestAudio(id, result);
        }
      }
    } catch (err) {
      onApiError(err);
      setTestResults((prev) => ({
        ...prev,
        [id]: {
          ok: false,
          message: err instanceof ApiError ? err.message : 'Test failed.',
          latencyMs: 0,
        },
      }));
    }
  };

  const testModel = (id: string): void => {
    void runModelTest(id, { autoPlayAudio: true });
  };

  const testAllProviderModels = (providerId: string, providerModels: PlannerModel[]): void => {
    if (providerModels.length === 0) return;
    setTestingProviderId(providerId);
    void Promise.all(providerModels.map((m) => runModelTest(m.id, { autoPlayAudio: false }))).finally(() =>
      setTestingProviderId(null),
    );
  };

  const handleReorderProviders = useCallback(
    (orderedIds: string[]) => {
      const currentProviders = providers ?? [];
      const map = new Map(currentProviders.map((p) => [p.id, p]));
      const next: PlannerProvider[] = [];
      for (const id of orderedIds) {
        const p = map.get(id);
        if (p) next.push(p);
      }
      for (const p of currentProviders) {
        if (!orderedIds.includes(p.id)) next.push(p);
      }
      setProviders(next);

      void (async () => {
        try {
          await api.reorderPlannerProviders(orderedIds);
        } catch (err) {
          onApiError(err);
          setError(err instanceof ApiError ? err.message : 'Could not reorder providers.');
          await load();
        }
      })();
    },
    [api, providers, onApiError, load],
  );

  const handleMoveProvider = useCallback(
    (providerId: string, direction: 'up' | 'down') => {
      const currentProviders = providers ?? [];
      const idx = currentProviders.findIndex((p) => p.id === providerId);
      if (idx === -1) return;
      const targetIdx = direction === 'up' ? idx - 1 : idx + 1;
      if (targetIdx < 0 || targetIdx >= currentProviders.length) return;
      const next = [...currentProviders];
      const [moved] = next.splice(idx, 1);
      if (!moved) return;
      next.splice(targetIdx, 0, moved);
      handleReorderProviders(next.map((p) => p.id));
    },
    [providers, handleReorderProviders],
  );

  const handleReorderModels = useCallback(
    (providerId: string, orderedModelIds: string[]) => {
      const currentModels = models ?? [];
      const providerModels = currentModels.filter(
        (m) =>
          m.providerId === providerId ||
          (!m.providerId && (providers ?? [])[0]?.id === providerId),
      );
      const providerModelMap = new Map(providerModels.map((m) => [m.id, m]));
      const reorderedForProvider: PlannerModel[] = [];
      for (const id of orderedModelIds) {
        const m = providerModelMap.get(id);
        if (m) reorderedForProvider.push(m);
      }
      for (const m of providerModels) {
        if (!orderedModelIds.includes(m.id)) reorderedForProvider.push(m);
      }

      let idx = 0;
      const nextModels: PlannerModel[] = currentModels.map((m) => {
        if (
          m.providerId === providerId ||
          (!m.providerId && (providers ?? [])[0]?.id === providerId)
        ) {
          const replacement = reorderedForProvider[idx++];
          return replacement ?? m;
        }
        return m;
      });
      setModels(nextModels);

      void (async () => {
        try {
          await api.reorderPlannerProviderModels(providerId, orderedModelIds);
        } catch (err) {
          onApiError(err);
          setError(err instanceof ApiError ? err.message : 'Could not reorder models.');
          await load();
        }
      })();
    },
    [api, models, providers, onApiError, load],
  );

  const [importSuccess, setImportSuccess] = useState<string | null>(null);
  const [exportingAll, setExportingAll] = useState(false);

  const handleExportProvider = (provider: PlannerProvider): void => {
    try {
      const payload = exportPlannerProviderPayload(provider, models ?? [], {
        allowSubscription: true,
      });
      exportToJsonFile('planner-provider', payload, provider.label);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not export provider.');
    }
  };

  const handleExportAll = async (): Promise<void> => {
    try {
      setExportingAll(true);
      setError(null);
      const [customClaudeRes, geminiLiveRes] = await Promise.all([
        api.listCustomClaudeProviders().catch(() => null),
        api.getGeminiLiveSettings().catch(() => null),
      ]);

      const currentProviders = providers ?? [];
      const currentModels = models ?? [];

      const exportedProviders: PlannerProviderTemplatePayload[] = currentProviders.map((p) =>
        exportPlannerProviderPayload(p, currentModels, { allowSubscription: true }),
      );

      const providerLabelById = new Map(currentProviders.map((p) => [p.id, p.label]));
      const usageRefFor = (rowId: string | null | undefined) => {
        if (!rowId) return undefined;
        const model = currentModels.find((m) => m.id === rowId);
        if (!model) return undefined;
        const providerLabel = providerLabelById.get(model.providerId);
        return {
          ...(providerLabel ? { providerLabel } : {}),
          modelId: model.modelId,
        };
      };
      const usageEntries = plannerSettings
        ? {
            ...(usageRefFor(plannerSettings.embeddingModelRowId)
              ? { embedding: usageRefFor(plannerSettings.embeddingModelRowId) }
              : {}),
            ...(usageRefFor(plannerSettings.voiceSttModelId)
              ? { voiceStt: usageRefFor(plannerSettings.voiceSttModelId) }
              : {}),
            ...(usageRefFor(plannerSettings.voiceTtsModelId)
              ? { voiceTts: usageRefFor(plannerSettings.voiceTtsModelId) }
              : {}),
            ...(usageRefFor(plannerSettings.geminiLiveModelId)
              ? { geminiLive: usageRefFor(plannerSettings.geminiLiveModelId) }
              : {}),
            ...(usageRefFor(plannerSettings.titleModelId)
              ? { title: usageRefFor(plannerSettings.titleModelId) }
              : {}),
            ...(usageRefFor(plannerSettings.handwritingModelId)
              ? { handwriting: usageRefFor(plannerSettings.handwritingModelId) }
              : {}),
            ...(usageRefFor(plannerSettings.stickerImageModelId)
              ? { stickerImage: usageRefFor(plannerSettings.stickerImageModelId) }
              : {}),
            ...(usageRefFor(plannerSettings.autocompleteModelId)
              ? { autocomplete: usageRefFor(plannerSettings.autocompleteModelId) }
              : {}),
          }
        : {};
      const usageData = Object.keys(usageEntries).length > 0 ? usageEntries : undefined;

      const embeddingsData =
        !usageData?.embedding && (plannerSettings?.embeddingBaseUrl || plannerSettings?.embeddingModelId)
          ? {
              baseUrl: plannerSettings.embeddingBaseUrl || null,
              modelId: plannerSettings.embeddingModelId || null,
            }
          : undefined;

      const voiceData = runtimeSettings
        ? {
            ...(!usageData?.voiceStt && !usageData?.voiceTts
              ? {
                  liveSttUrl: runtimeSettings.liveSttUrl || undefined,
                  liveSttModel: runtimeSettings.liveSttModel || undefined,
                  liveSttTtsModel: runtimeSettings.liveSttTtsModel || undefined,
                }
              : {}),
            voiceTurnSensitivity: runtimeSettings.voiceTurnSensitivity,
            voiceTurnSilenceMs: runtimeSettings.voiceTurnSilenceMs,
            voiceSpokenSummaryEnabled: runtimeSettings.voiceSpokenSummaryEnabled,
          }
        : undefined;

      const codeAgentsData = (customClaudeRes?.providers ?? []).map(exportClaudeProviderPayload);

      const geminiLiveData = geminiLiveRes
        ? {
            model: geminiLiveRes.model,
            voice: geminiLiveRes.voice,
            idleMinutes: geminiLiveRes.idleMinutes,
          }
        : undefined;

      const payload: ProvidersAndModelsExportData = {
        providers: exportedProviders,
        ...(usageData ? { usage: usageData } : {}),
        ...(embeddingsData ? { embeddings: embeddingsData } : {}),
        ...(voiceData ? { voice: voiceData } : {}),
        codeAgents: codeAgentsData,
        ...(geminiLiveData ? { geminiLive: geminiLiveData } : {}),
      };

      exportToJsonFile('providers-and-models', payload, 'providers-and-models');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not export providers and models.');
    } finally {
      setExportingAll(false);
    }
  };

  const { trigger: triggerImportProvider, fileInputProps: providerFileInputProps } =
    useJsonImport<unknown>({
      expectedKind: 'providers-and-models',
      onSuccess: async ({ envelope, data: rawData }) => {
        try {
          setError(null);
          setImportSuccess(null);
          setBusy(true);

          let importedEmbeddings = false;
          let importedVoice = false;
          let importedGeminiLive = false;

          const [providersRes, modelsRes, customRes] = await Promise.all([
            api.listPlannerProviders(),
            api.listPlannerModels(),
            api.listCustomClaudeProviders().catch(() => null),
          ]);
          const importer = new ProvidersImporter(
            api,
            providersRes.providers ?? [],
            modelsRes.models ?? [],
            customRes?.providers ?? [],
          );
          // The optional sections are independent of the provider list: one that fails is a
          // warning, not a reason to throw away what already landed.
          const attempt = async (what: string, fn: () => Promise<void>): Promise<boolean> => {
            try {
              await fn();
              return true;
            } catch (err) {
              importer.report.warnings.push(`${what}: ${err instanceof Error ? err.message : String(err)}`);
              return false;
            }
          };

          if (envelope.kind === 'providers-and-models') {
            const bundle = rawData as ProvidersAndModelsExportData;

            // 1. Providers and models, then code agents (which hang off a provider).
            for (const prov of bundle.providers ?? []) await importer.importProvider(prov);

            // 1b. PA-306: Usage assignments (resolved against imported/existing catalog rows).
            if (bundle.usage) {
              const usage = bundle.usage;
              const usagePatch: Record<string, string | null> = {};
              const mapUsage = (
                ref: { providerLabel?: string; modelId: string } | null | undefined,
                field: string,
              ) => {
                if (ref === undefined) return;
                if (ref === null) {
                  usagePatch[field] = null;
                  return;
                }
                const rowId = importer.findModelRowId(ref);
                if (rowId) {
                  usagePatch[field] = rowId;
                } else {
                  importer.report.warnings.push(
                    `Usage (${field}): model "${ref.modelId}" was not found after import.`,
                  );
                }
              };
              mapUsage(usage.embedding, 'embeddingModelRowId');
              mapUsage(usage.voiceStt, 'voiceSttModelId');
              mapUsage(usage.voiceTts, 'voiceTtsModelId');
              mapUsage(usage.geminiLive, 'geminiLiveModelId');
              mapUsage(usage.title, 'titleModelId');
              mapUsage(usage.handwriting, 'handwritingModelId');
              mapUsage(usage.stickerImage, 'stickerImageModelId');
              mapUsage(usage.autocomplete, 'autocompleteModelId');
              if (Object.keys(usagePatch).length > 0) {
                const appliedUsage = await attempt('Usage assignments', async () => {
                  await api.updatePlannerSettings(usagePatch);
                });
                if (appliedUsage) {
                  if ('embeddingModelRowId' in usagePatch) importedEmbeddings = true;
                  if ('voiceSttModelId' in usagePatch || 'voiceTtsModelId' in usagePatch) {
                    importedVoice = true;
                  }
                  if ('geminiLiveModelId' in usagePatch) importedGeminiLive = true;
                }
              }
            }

            // 2. Legacy Embeddings fallback (for older exports without `usage.embedding`)
            if (
              !bundle.usage?.embedding &&
              bundle.embeddings &&
              (bundle.embeddings.baseUrl || bundle.embeddings.modelId)
            ) {
              const embeddings = bundle.embeddings;
              importedEmbeddings = await attempt('Embeddings', async () => {
                await api.updatePlannerSettings({
                  embeddingBaseUrl: embeddings.baseUrl ?? undefined,
                  embeddingModelId: embeddings.modelId ?? undefined,
                });
              });
            }

            // 3. Voice (TTS / STT & tuning)
            if (bundle.voice) {
              const voice = bundle.voice;
              const voicePatch: Record<string, unknown> = {
                ...(!bundle.usage?.voiceStt && !bundle.usage?.voiceTts && voice.liveSttUrl !== undefined
                  ? { liveSttUrl: voice.liveSttUrl }
                  : {}),
                ...(!bundle.usage?.voiceStt && voice.liveSttModel !== undefined
                  ? { liveSttModel: voice.liveSttModel }
                  : {}),
                ...(!bundle.usage?.voiceTts && voice.liveSttTtsModel !== undefined
                  ? { liveSttTtsModel: voice.liveSttTtsModel }
                  : {}),
                ...(voice.voiceTurnSensitivity !== undefined ? { voiceTurnSensitivity: voice.voiceTurnSensitivity } : {}),
                ...(voice.voiceTurnSilenceMs !== undefined ? { voiceTurnSilenceMs: voice.voiceTurnSilenceMs } : {}),
                ...(voice.voiceSpokenSummaryEnabled !== undefined ? { voiceSpokenSummaryEnabled: voice.voiceSpokenSummaryEnabled } : {}),
              };
              if (Object.keys(voicePatch).length > 0) {
                importedVoice = await attempt('Voice', async () => {
                  await api.updateSettings(voicePatch);
                });
              }
            }

            // 4. Code agents (Custom Claude providers)
            for (const agent of bundle.codeAgents ?? []) await importer.importCodeAgent(agent);

            // 5. Gemini Live
            const live = bundle.geminiLive;
            if (live && (live.model || live.voice !== undefined || live.idleMinutes !== undefined)) {
              importedGeminiLive = await attempt('Gemini Live', async () => {
                await api.updateGeminiLiveSettings({
                  ...(!bundle.usage?.geminiLive && live.model ? { model: live.model } : {}),
                  ...(live.voice !== undefined ? { voice: live.voice } : {}),
                  ...(live.idleMinutes !== undefined ? { idleMinutes: live.idleMinutes } : {}),
                });
              });
            }
          } else if (envelope.kind === 'planner-provider') {
            const list = Array.isArray(rawData)
              ? (rawData as PlannerProviderTemplatePayload[])
              : [rawData as PlannerProviderTemplatePayload];
            for (const prov of list) await importer.importProvider(prov);
          } else if (envelope.kind === 'planner-endpoint') {
            const parsed = parseTemplatePayload(
              'planner-endpoint',
              rawData,
              envelope.name || 'Default',
            );
            if (parsed.ok && parsed.value.kind === 'planner-provider') {
              await importer.importProvider(parsed.value.payload);
            }
          } else if (envelope.kind === 'claude-provider') {
            await importer.importCodeAgent(rawData as ClaudeProviderTemplatePayload);
          }

          await load();
          const extras: string[] = [];
          if (importedEmbeddings) extras.push('embeddings');
          if (importedVoice) extras.push('TTS/STT');
          if (importedGeminiLive) extras.push('Gemini Live');
          const { warnings } = importer.report;
          const created = importer.report.providersCreated + importer.report.codeAgentsCreated;
          const note = created > 0 ? ' API keys are never exported — enter them on any new provider.' : '';
          setImportSuccess(`${describeImportReport(importer.report, extras)}${note}`);
          if (warnings.length > 0) {
            setError(`${warnings.length} item(s) could not be imported: ${warnings.join(' · ')}`);
          }
        } catch (err) {
          setError(err instanceof ApiError ? err.message : 'Could not import provider settings.');
        } finally {
          setBusy(false);
        }
      },
      onError: (err) => {
        setError(err);
        setImportSuccess(null);
      },
    });

  const runtimeBusy = (key: string): boolean => pendingRuntime.has(key);
  const runtimeSettings = runtimeData?.settings;

  const providersWithModels = (providers ?? []).map((provider, idx) => ({
    provider,
    providerModels: (models ?? []).filter(
      (m) => m.providerId === provider.id || (!m.providerId && idx === 0),
    ),
  }));
  const filteredProviders = providersWithModels.filter(({ provider, providerModels }) =>
    providerMatchesFilter(provider, providerModels, providerFilter),
  );

  return (
    <div className="planner-page">
      <input {...providerFileInputProps} />
      <div className="planner-head">
        <div>
          <h2>Providers and Models</h2>
          <p className="planner-sub">
            Manage your provider credentials and model catalog on the left, then assign models to
            each feature on the right.
          </p>
        </div>
        <div className="planner-head-actions">
          <button
            type="button"
            className="planner-btn icon-only"
            disabled={exportingAll || busy || (providers !== null && providers.length === 0)}
            onClick={() => void handleExportAll()}
            title="Export all providers, models, embeddings, voice, and code agents to JSON"
            aria-label="Export all providers, models, embeddings, voice, and code agents to JSON"
          >
            <Icon name="download" size={16} />
          </button>
          <button
            type="button"
            className="planner-btn icon-only"
            disabled={busy}
            onClick={triggerImportProvider}
            title="Import providers and models from JSON"
            aria-label="Import providers and models from JSON"
          >
            <Icon name="upload" size={16} />
          </button>
          {onBack && (
            <button type="button" className="planner-btn" onClick={onBack}>
              Close
            </button>
          )}
        </div>
      </div>

      {error && (
        <div className="error-box" role="alert">
          {error}
        </div>
      )}
      {importSuccess && (
        <div className="success-box" role="status">
          {importSuccess}
        </div>
      )}

      <div className="planner-grid">
        <div className="planner-col" data-testid="providers-catalog-column">
          <div className="planner-section">
            <div className="planner-section-header">
              <h3>Providers &amp; Models Catalog</h3>
              <div className="planner-section-actions">
                <button
                  type="button"
                  className="planner-btn"
                  disabled={busy}
                  onClick={() => setAddingProvider((v) => !v)}
                >
                  <Icon name="plus" size={14} /> {addingProvider ? 'Cancel' : 'Add provider'}
                </button>
              </div>
            </div>
            <p className="planner-row-meta" style={{ marginBottom: 10 }}>
              Add official APIs (OpenAI, Anthropic, Gemini), compatible gateways, subscriptions, or
              dedicated audio and image servers. Each provider owns its encrypted credential and
              model catalog.
            </p>

            {(addingProvider || (providers !== null && providers.length === 0)) && (
              <AddProviderForm
                kind={newProviderKind}
                label={newProviderLabel}
                baseUrl={newProviderBaseUrl}
                grpcUrl={newProviderGrpcUrl}
                apiKey={newProviderApiKey}
                endpoints={newProviderEndpoints}
                setupToken={newProviderSetupToken}
                codexAuthMode={newProviderCodexAuthMode}
                antigravityAuthMode={newProviderAntigravityAuthMode}
                hasLocalAgyAuth={hasLocalAgyAuth}
                busy={busy}
                onChangeKind={handleSelectNewProviderKind}
                onChangeLabel={setNewProviderLabel}
                onChangeBaseUrl={setNewProviderBaseUrl}
                onChangeGrpcUrl={setNewProviderGrpcUrl}
                onChangeApiKey={setNewProviderApiKey}
                onChangeEndpoints={setNewProviderEndpoints}
                onChangeSetupToken={setNewProviderSetupToken}
                onChangeCodexAuthMode={setNewProviderCodexAuthMode}
                onChangeAntigravityAuthMode={setNewProviderAntigravityAuthMode}
                onSubmit={createProvider}
              />
            )}

            {providers !== null && providers.length > 1 && (
              <ProviderFilterPills
                providers={providersWithModels}
                activeFilter={providerFilter}
                onChange={setProviderFilter}
              />
            )}
          </div>

          {providers !== null && providers.length > 0 && filteredProviders.length === 0 && (
            <div className="planner-section" data-testid="provider-filter-empty">
              <p className="planner-row-meta" style={{ marginBottom: 8 }}>
                No providers match the selected filter.
              </p>
              <button
                type="button"
                className="planner-btn"
                onClick={() => setProviderFilter('all')}
              >
                Show all providers
              </button>
            </div>
          )}

          {filteredProviders.map(({ provider, providerModels }) => (
            <PlannerProviderSection
              key={provider.id}
              api={api}
              provider={provider}
              hasLocalAgyAuth={hasLocalAgyAuth}
              models={providerModels}
              busy={busy}
              testingAll={testingProviderId === provider.id}
              testResults={testResults}
              playingModelId={playingModelId}
              isDragging={draggingProviderId === provider.id}
              isDragOver={dragOverProviderId === provider.id}
              onDragStartProvider={(e) => {
                e.dataTransfer.setData('text/plain', provider.id);
                e.dataTransfer.setData('application/x-pocketagent-provider-id', provider.id);
                e.dataTransfer.effectAllowed = 'move';
                setDraggingProviderId(provider.id);
              }}
              onDragOverProvider={(e) => {
                if (Array.from(e.dataTransfer.types).includes('application/x-pocketagent-provider-id')) {
                  e.preventDefault();
                  e.dataTransfer.dropEffect = 'move';
                  if (dragOverProviderId !== provider.id) {
                    setDragOverProviderId(provider.id);
                  }
                }
              }}
              onDragLeaveProvider={() => {
                if (dragOverProviderId === provider.id) {
                  setDragOverProviderId(null);
                }
              }}
              onDropProvider={(e) => {
                e.preventDefault();
                const sourceProviderId = e.dataTransfer.getData('application/x-pocketagent-provider-id');
                setDraggingProviderId(null);
                setDragOverProviderId(null);
                if (!sourceProviderId || sourceProviderId === provider.id) return;
                const currentProviders = providers ?? [];
                const sourceIdx = currentProviders.findIndex((p) => p.id === sourceProviderId);
                const targetIdx = currentProviders.findIndex((p) => p.id === provider.id);
                if (sourceIdx === -1 || targetIdx === -1) return;
                const next = [...currentProviders];
                const [moved] = next.splice(sourceIdx, 1);
                if (!moved) return;
                next.splice(targetIdx, 0, moved);
                handleReorderProviders(next.map((p) => p.id));
              }}
              onDragEndProvider={() => {
                setDraggingProviderId(null);
                setDragOverProviderId(null);
              }}
              onMoveProviderUp={() => handleMoveProvider(provider.id, 'up')}
              onMoveProviderDown={() => handleMoveProvider(provider.id, 'down')}
              onReorderModels={handleReorderModels}
              onSaveProvider={(patch) =>
                withBusy(() => api.updatePlannerProvider(provider.id, patch))
              }
              onReload={load}
              onDeleteProvider={() => setConfirmingDeleteProvider(provider)}
              onExportProvider={() => handleExportProvider(provider)}
              onDiscoverModels={() => api.discoverPlannerProviderModels(provider.id)}
              onAddModel={(input) =>
                withBusy(() =>
                  api.createPlannerModel({
                    providerId: provider.id,
                    modelId: input.modelId,
                    label: input.label,
                    supportsEffort: input.supportsEffort,
                    ...(input.capabilities !== undefined ? { capabilities: input.capabilities } : {}),
                    ...(input.contextWindow !== undefined ? { contextWindow: input.contextWindow } : {}),
                    ...(input.maxOutputTokens !== undefined
                      ? { maxOutputTokens: input.maxOutputTokens }
                      : {}),
                    ...(input.sampleRateHz !== undefined ? { sampleRateHz: input.sampleRateHz } : {}),
                    ...(input.sttStreamingMode !== undefined
                      ? { sttStreamingMode: input.sttStreamingMode }
                      : {}),
                    ...(input.sttHasEou !== undefined ? { sttHasEou: input.sttHasEou } : {}),
                    ...(input.sttHasPunctuation !== undefined
                      ? { sttHasPunctuation: input.sttHasPunctuation }
                      : {}),
                    ...(input.sttMultilingual !== undefined
                      ? { sttMultilingual: input.sttMultilingual }
                      : {}),
                  }),
                )
              }
              onSetModelLimit={setModelLimit}
              onRemoveModel={removeModel}
              onDeleteAllModels={() => setConfirmingDeleteAllForProvider(provider)}
              onTestModel={testModel}
              onTestAllModels={() => testAllProviderModels(provider.id, providerModels)}
              onPlayTestAudio={playModelTestAudio}
              onStopTestAudio={stopTestAudio}
              onApiError={onApiError}
              onError={setError}
            />
          ))}
        </div>

        <div className="planner-col" data-testid="feature-usage-column">
          <div className="planner-usage-group" data-testid="usage-group-text-chat">
            <h4 className="planner-usage-group-title">Text &amp; Chat</h4>
            <TitleModelUsageSection
              titleModelId={plannerSettings?.titleModelId ?? null}
              models={models}
              providers={providers}
              disabled={busy || !plannerSettings}
              onChange={saveTitleModel}
            />

            <AutocompleteModelSection
              autocompleteModelId={plannerSettings?.autocompleteModelId ?? null}
              requestType={plannerSettings?.autocompleteRequestType ?? 'auto'}
              contextLevel={plannerSettings?.autocompleteContextLevel ?? 'basic'}
              noteAutocompleteMode={plannerSettings?.noteAutocompleteMode ?? 'off'}
              noteAutocompleteContextLevel={plannerSettings?.noteAutocompleteContextLevel ?? 'basic'}
              effectiveMode={plannerSettings?.autocompleteEffectiveMode ?? null}
              detectionReason={plannerSettings?.autocompleteDetectionReason ?? null}
              probing={probingAutocomplete}
              latencyMs={resolveAutocompleteModelLatencyMs(
                plannerSettings?.autocompleteModelId ?? null,
                plannerSettings?.autocompleteModelLatencyMs ?? null,
                testResults,
              )}
              logText={Boolean(plannerSettings?.autocompleteLogText)}
              stats={autocompleteStats}
              surfaceFilter={autocompleteSurface}
              downloadingEvents={downloadingAutocompleteEvents}
              clearingMetrics={clearingAutocompleteMetrics}
              models={models}
              providers={providers}
              disabled={busy || !plannerSettings}
              onChange={saveAutocompleteModel}
              onChangeRequestType={saveAutocompleteRequestType}
              onChangeContextLevel={saveAutocompleteContextLevel}
              onChangeNoteAutocompleteMode={saveNoteAutocompleteMode}
              onChangeNoteAutocompleteContextLevel={saveNoteAutocompleteContextLevel}
              onChangeSurfaceFilter={changeAutocompleteSurface}
              onToggleLogText={saveAutocompleteLogText}
              onDownloadEvents={downloadAutocompleteEvents}
              onClearMetrics={() => setConfirmingClearAutocompleteMetrics(true)}
            />

            <HandwritingModelUsageSection
              handwritingModelId={plannerSettings?.handwritingModelId ?? null}
              models={models}
              providers={providers}
              disabled={busy || !plannerSettings}
              onChange={saveHandwritingModel}
            />
          </div>

          <div className="planner-usage-group" data-testid="usage-group-image">
            <h4 className="planner-usage-group-title">Image</h4>
            <ImageGenerationUsageSection
              stickerImageModelId={plannerSettings?.stickerImageModelId ?? null}
              models={models}
              providers={providers}
              disabled={busy || !plannerSettings}
              onChange={saveStickerImageModel}
            />
          </div>

          <div className="planner-usage-group" data-testid="usage-group-embeddings">
            <h4 className="planner-usage-group-title">Embeddings</h4>
            <EmbeddingsUsageSection
              embeddingModelRowId={plannerSettings?.embeddingModelRowId ?? null}
              legacyBaseUrl={plannerSettings?.embeddingBaseUrl ?? null}
              legacyModelId={plannerSettings?.embeddingModelId ?? null}
              models={models}
              providers={providers}
              disabled={busy || !plannerSettings}
              testing={testingEmbeddings}
              testResult={embeddingTestResult}
              onChange={saveEmbeddingModelRow}
              onTest={testEmbeddings}
            />
          </div>

          <div className="planner-usage-group" data-testid="usage-group-voice">
            <h4 className="planner-usage-group-title">Voice &amp; Realtime</h4>
            <VoiceUsageSection
              voiceSttModelId={plannerSettings?.voiceSttModelId ?? null}
              voiceTtsModelId={plannerSettings?.voiceTtsModelId ?? null}
              noteDictationSttModelId={plannerSettings?.noteDictationSttModelId ?? null}
              noteDictationLanguage={plannerSettings?.noteDictationLanguage ?? ''}
              noteDictationCleanupMode={plannerSettings?.noteDictationCleanupMode ?? 'off'}
              titleModelId={plannerSettings?.titleModelId ?? null}
              models={models}
              providers={providers}
              runtimeSettings={runtimeSettings}
              disabled={busy || !plannerSettings}
              runtimeBusy={runtimeBusy}
              onChangeStt={saveVoiceSttModel}
              onChangeTts={saveVoiceTtsModel}
              onChangeNoteDictationStt={saveNoteDictationSttModel}
              onChangeNoteDictationLanguage={saveNoteDictationLanguage}
              onChangeNoteDictationCleanupMode={saveNoteDictationCleanupMode}
              onSaveRuntimeDebounced={saveRuntimeDebounced}
              onSaveRuntimeNow={saveRuntimeNow}
            />

            <GeminiLiveUsageSection
              geminiLiveModelId={plannerSettings?.geminiLiveModelId ?? null}
              geminiLiveSettings={geminiLiveSettings}
              models={models}
              providers={providers}
              disabled={busy || !plannerSettings}
              onChangeModel={saveGeminiLiveModel}
              onSaveLiveSettings={saveGeminiLiveSettings}
            />
          </div>
        </div>
      </div>

      {confirmingDeleteProvider && (
        <ConfirmDialog
          title={`Delete provider "${confirmingDeleteProvider.label}"?`}
          body="Deleting a provider also deletes all models attached to it."
          confirmLabel={busy ? 'Deleting…' : 'Delete provider'}
          busy={busy}
          onConfirm={confirmDeleteProvider}
          onCancel={() => setConfirmingDeleteProvider(null)}
        />
      )}

      {confirmingDeleteAllForProvider && (
        <ConfirmDialog
          title={`Delete all models for "${confirmingDeleteAllForProvider.label}"?`}
          body="This only empties this provider's model catalog. Chats and agents keep whatever model reference they already had."
          confirmLabel={busy ? 'Deleting…' : 'Delete all'}
          busy={busy}
          onConfirm={confirmDeleteAllModels}
          onCancel={() => setConfirmingDeleteAllForProvider(null)}
        />
      )}

      {confirmingClearAutocompleteMetrics && (
        <ConfirmDialog
          title="Clear autocomplete metrics?"
          body="Deletes all daily autocomplete counters and the local event log (including any recorded prompt or suggestion text) on this host."
          confirmLabel={clearingAutocompleteMetrics ? 'Clearing…' : 'Clear'}
          busy={clearingAutocompleteMetrics}
          onConfirm={confirmClearAutocompleteMetrics}
          onCancel={() => setConfirmingClearAutocompleteMetrics(false)}
        />
      )}
    </div>
  );
}

export interface AddProviderFormProps {
  kind: PlannerProviderKind;
  label: string;
  baseUrl: string;
  grpcUrl?: string;
  apiKey: string;
  endpoints: PlannerProviderEndpoint[];
  setupToken: string;
  codexAuthMode: 'device-code' | 'cli-readonly';
  antigravityAuthMode: 'cli-import' | 'oauth';
  hasLocalAgyAuth: boolean;
  busy: boolean;
  onChangeKind: (kind: PlannerProviderKind) => void;
  onChangeLabel: (label: string) => void;
  onChangeBaseUrl: (baseUrl: string) => void;
  onChangeGrpcUrl?: (grpcUrl: string) => void;
  onChangeApiKey: (apiKey: string) => void;
  onChangeEndpoints: (endpoints: PlannerProviderEndpoint[]) => void;
  onChangeSetupToken: (token: string) => void;
  onChangeCodexAuthMode: (mode: 'device-code' | 'cli-readonly') => void;
  onChangeAntigravityAuthMode: (mode: 'cli-import' | 'oauth') => void;
  onSubmit: () => void;
}

/**
 * PA-307: Categorized Add Provider form with per-kind tailored fields.
 * Single-purpose and official fixed-endpoint kinds hide OpenAI/Anthropic
 * wire-protocol checkboxes.
 */
export function AddProviderForm({
  kind,
  label,
  baseUrl,
  grpcUrl = '',
  apiKey,
  endpoints,
  setupToken,
  codexAuthMode,
  antigravityAuthMode,
  hasLocalAgyAuth,
  busy,
  onChangeKind,
  onChangeLabel,
  onChangeBaseUrl,
  onChangeGrpcUrl,
  onChangeApiKey,
  onChangeEndpoints,
  onChangeSetupToken,
  onChangeCodexAuthMode,
  onChangeAntigravityAuthMode,
  onSubmit,
}: AddProviderFormProps): JSX.Element {
  const defaults = providerKindDefaults(kind);
  const showEndpointToggles = !isSubscriptionProviderKind(kind) && !isFixedEndpointProviderKind(kind);
  const requiresBaseUrl = providerKindRequiresBaseUrl(kind);
  const disclosure =
    kind === 'claude-oauth'
      ? CLAUDE_OAUTH_PROVIDER_DISCLOSURE
      : kind === 'codex-oauth'
        ? CODEX_OAUTH_PROVIDER_DISCLOSURE
        : kind === 'antigravity-oauth'
          ? ANTIGRAVITY_OAUTH_PROVIDER_DISCLOSURE
          : null;

  const baseUrlPlaceholder =
    kind === 'openai-compatible' && endpoints.includes('anthropic') && !endpoints.includes('openai')
      ? 'https://api.anthropic.com'
      : defaults.baseUrlPlaceholder;

  return (
    <div className="planner-provider-add-form" data-testid="add-provider-form" style={{ marginBottom: 16 }}>
      <div className="planner-section-header" style={{ marginBottom: 8 }}>
        <h4>New provider</h4>
        {disclosure && (
          <TopbarDisclosureBadge
            variant="warn"
            icon="info"
            label="Subscription"
            tooltip={disclosure}
            keepLabel
          />
        )}
      </div>

      <div className="planner-field">
        <label htmlFor="new-provider-kind">Kind</label>
        <select
          id="new-provider-kind"
          value={kind}
          disabled={busy}
          onChange={(e) => onChangeKind(e.target.value as PlannerProviderKind)}
        >
          {PROVIDER_KIND_GROUPS.map((group) => (
            <optgroup key={group.label} label={group.label}>
              {group.options.map((opt) => (
                <option key={opt.kind} value={opt.kind}>
                  {opt.label}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
        {defaults.helperText && <span className="planner-row-meta">{defaults.helperText}</span>}
      </div>

      <div className="planner-field" style={{ marginTop: 8 }}>
        <label htmlFor="new-provider-label">Label</label>
        <input
          id="new-provider-label"
          type="text"
          placeholder={defaults.labelPlaceholder}
          value={label}
          disabled={busy}
          onChange={(e) => onChangeLabel(e.target.value)}
        />
      </div>

      {kind === 'claude-oauth' ? (
        <div className="planner-field" style={{ marginTop: 8 }}>
          <label htmlFor="new-provider-setup-token">
            Setup token from <code>claude setup-token</code> (recommended, optional on create)
          </label>
          <input
            id="new-provider-setup-token"
            type="password"
            autoComplete="off"
            placeholder="Paste token from claude setup-token (validated live before saving, or leave blank to use OAuth)"
            value={setupToken}
            disabled={busy}
            onChange={(e) => onChangeSetupToken(e.target.value)}
          />
          <span className="planner-row-meta">
            Run <code>claude setup-token</code> in a terminal to mint an inference-only token
            (~1 year, no refresh token, no conflict with the <code>claude</code> CLI&apos;s own
            login). Or leave blank and sign in via OAuth after creating the provider.
          </span>
        </div>
      ) : kind === 'codex-oauth' ? (
        <div className="planner-field" style={{ marginTop: 8 }}>
          <label htmlFor="new-provider-codex-auth-mode">Credential source</label>
          <select
            id="new-provider-codex-auth-mode"
            value={codexAuthMode}
            disabled={busy}
            onChange={(e) => onChangeCodexAuthMode(e.target.value as 'device-code' | 'cli-readonly')}
          >
            <option value="device-code">
              Device-code login (sign in at auth.openai.com/codex/device after creating)
            </option>
            <option value="cli-readonly">
              Read ~/.codex/auth.json read-only (re-read on every request, never modified)
            </option>
          </select>
          <span className="planner-row-meta">
            Device-code login stores encrypted credentials in PocketAgent and rotates refresh
            tokens automatically (~5 minutes before expiry). Read-only CLI mode reads{' '}
            <code>~/.codex/auth.json</code> on every request without ever writing or refreshing
            that file.
          </span>
        </div>
      ) : kind === 'antigravity-oauth' ? (
        <div className="planner-field" style={{ marginTop: 8 }}>
          <label htmlFor="new-provider-antigravity-auth-mode">Credential source</label>
          <select
            id="new-provider-antigravity-auth-mode"
            value={hasLocalAgyAuth ? antigravityAuthMode : 'oauth'}
            disabled={busy}
            onChange={(e) => onChangeAntigravityAuthMode(e.target.value as 'cli-import' | 'oauth')}
          >
            {hasLocalAgyAuth && (
              <option value="cli-import">
                Use the signed-in Antigravity CLI (~/.gemini/antigravity-cli/antigravity-oauth-token)
              </option>
            )}
            <option value="oauth">
              Sign in with Google OAuth (paste loopback redirect URL after creating)
            </option>
          </select>
          <span className="planner-row-meta">
            {hasLocalAgyAuth
              ? 'Reuses the signed-in agy CLI refresh token on this host (strictly read-only — never modifies the CLI token file) and refreshes PocketAgent’s own encrypted access token.'
              : 'No local ~/.gemini/antigravity-cli/antigravity-oauth-token found on this host — sign in with Google OAuth after creating the provider.'}
          </span>
        </div>
      ) : (
        <>
          <div className="planner-field" style={{ marginTop: 8 }}>
            <label htmlFor="new-provider-base-url">
              Base URL{requiresBaseUrl ? '' : ' (optional override)'}
            </label>
            <input
              id="new-provider-base-url"
              type="text"
              placeholder={baseUrlPlaceholder}
              value={baseUrl}
              disabled={busy}
              onChange={(e) => onChangeBaseUrl(e.target.value)}
            />
          </div>

          {kind === 'live-stt' && (
            <div className="planner-field" style={{ marginTop: 8 }}>
              <label htmlFor="new-provider-grpc-url">gRPC address</label>
              <input
                id="new-provider-grpc-url"
                data-testid="new-provider-grpc-url"
                type="text"
                placeholder="e.g. 127.0.0.1:50051 — leave blank to derive from URL"
                value={grpcUrl}
                disabled={busy}
                onChange={(e) => onChangeGrpcUrl?.(e.target.value)}
              />
              {(() => {
                const target = resolveLiveSttGrpcTarget(baseUrl, grpcUrl);
                if (!target) return null;
                return (
                  <span className="planner-row-meta">
                    Effective gRPC target: <code>{target.address}</code> ·{' '}
                    {target.useTls ? 'TLS' : 'plaintext'} (use <code>grpcs://</code> for TLS or{' '}
                    <code>grpc://</code> for plaintext)
                  </span>
                );
              })()}
            </div>
          )}

          {showEndpointToggles && (
            <div className="planner-field" style={{ marginTop: 8 }}>
              <label>Endpoints</label>
              <div className="planner-inline" style={{ gap: 16, flexWrap: 'wrap' }}>
                <label className="planner-inline-checkbox">
                  <input
                    type="checkbox"
                    checked={endpoints.includes('openai')}
                    disabled={busy}
                    onChange={(e) => {
                      const checked = e.target.checked;
                      const next: PlannerProviderEndpoint[] = checked
                        ? endpoints.includes('openai')
                          ? endpoints
                          : ['openai', ...endpoints]
                        : endpoints.filter((ep) => ep !== 'openai');
                      if (next.length > 0) onChangeEndpoints(next);
                    }}
                  />
                  <span>OpenAI (<code>/v1/chat/completions</code>)</span>
                </label>
                <label className="planner-inline-checkbox">
                  <input
                    type="checkbox"
                    checked={endpoints.includes('anthropic')}
                    disabled={busy}
                    onChange={(e) => {
                      const checked = e.target.checked;
                      const next: PlannerProviderEndpoint[] = checked
                        ? endpoints.includes('anthropic')
                          ? endpoints
                          : [...endpoints, 'anthropic']
                        : endpoints.filter((ep) => ep !== 'anthropic');
                      if (next.length > 0) onChangeEndpoints(next);
                    }}
                  />
                  <span>Anthropic (<code>/v1/messages</code>)</span>
                </label>
              </div>
              <span className="planner-row-meta">
                Pocket Agent uses OpenAI unless only Anthropic is checked. Providers with Anthropic
                checked are also selectable in Custom Claude.
              </span>
            </div>
          )}

          <div className="planner-field" style={{ marginTop: 8 }}>
            <label htmlFor="new-provider-api-key">{defaults.apiKeyLabel}</label>
            <input
              id="new-provider-api-key"
              type="password"
              autoComplete="off"
              placeholder={defaults.apiKeyPlaceholder}
              value={apiKey}
              disabled={busy}
              onChange={(e) => onChangeApiKey(e.target.value)}
            />
          </div>
        </>
      )}

      <div className="planner-inline" style={{ marginTop: 10 }}>
        <button
          type="button"
          className="planner-btn"
          disabled={busy || !label.trim() || (requiresBaseUrl && !baseUrl.trim())}
          onClick={onSubmit}
        >
          Create provider
        </button>
      </div>
    </div>
  );
}

export function ProviderFilterPills({
  providers,
  activeFilter,
  onChange,
}: {
  providers: readonly { provider: PlannerProvider; providerModels: readonly PlannerModel[] }[];
  activeFilter: ProviderFilterCategory;
  onChange: (filter: ProviderFilterCategory) => void;
}): JSX.Element {
  return (
    <div
      className="planner-filter-pills"
      role="group"
      aria-label="Filter providers by category"
      data-testid="provider-filter-pills"
    >
      {PROVIDER_FILTER_OPTIONS.map((opt) => {
        const count = providers.filter(({ provider, providerModels }) =>
          providerMatchesFilter(provider, providerModels, opt.id),
        ).length;
        return (
          <button
            key={opt.id}
            type="button"
            className={`planner-filter-pill${activeFilter === opt.id ? ' active' : ''}`}
            aria-pressed={activeFilter === opt.id}
            data-filter={opt.id}
            onClick={() => onChange(opt.id)}
          >
            <span>{opt.label}</span>
            <span className="planner-filter-pill-count">{count}</span>
          </button>
        );
      })}
    </div>
  );
}

export interface PlannerProviderSectionProps {
  api: ApiClient;
  provider: PlannerProvider;
  hasLocalAgyAuth: boolean;
  models: PlannerModel[];
  busy: boolean;
  testingAll: boolean;
  testResults: Record<string, TestPlannerModelResponse | 'testing'>;
  playingModelId?: string | null;
  initialExpanded?: boolean;
  initialModelsExpanded?: boolean;
  isDragging?: boolean;
  isDragOver?: boolean;
  onDragStartProvider?: (e: React.DragEvent) => void;
  onDragOverProvider?: (e: React.DragEvent) => void;
  onDragLeaveProvider?: (e: React.DragEvent) => void;
  onDropProvider?: (e: React.DragEvent) => void;
  onDragEndProvider?: (e: React.DragEvent) => void;
  onMoveProviderUp?: () => void;
  onMoveProviderDown?: () => void;
  onReorderModels?: (providerId: string, orderedModelIds: string[]) => void;
  onSaveProvider: (patch: {
    label?: string;
    baseUrl?: string;
    grpcUrl?: string | null;
    apiKey?: string;
    endpoints?: PlannerProviderEndpoint[];
    setupToken?: string;
    authMode?: 'device-code' | 'cli-readonly' | 'cli-import' | 'oauth';
    clearApiKey?: boolean;
    allowUnattended?: boolean;
  }) => void;
  onReload: () => Promise<void>;
  onDeleteProvider: () => void;
  onExportProvider: () => void;
  onDiscoverModels: () => Promise<DiscoverPlannerModelsResponse>;
  onAddModel: (input: {
    modelId: string;
    label: string;
    supportsEffort: boolean;
    capabilities?: PlannerModelCapability[] | null;
    contextWindow?: number | null;
    maxOutputTokens?: number | null;
    sampleRateHz?: number | null;
    sttStreamingMode?: SttStreamingMode | null;
    sttHasEou?: boolean | null;
    sttHasPunctuation?: boolean | null;
    sttMultilingual?: boolean | null;
  }) => void;
  onSetModelLimit: (id: string, patch: UpdatePlannerModelRequest) => void;
  onRemoveModel: (id: string) => void;
  onDeleteAllModels: () => void;
  onTestModel: (id: string) => void;
  onTestAllModels: () => void;
  onPlayTestAudio?: (modelId: string, result: TestPlannerModelResponse) => void;
  onStopTestAudio?: () => void;
  onApiError: (error: unknown) => void;
  onError: (message: string | null) => void;
}

export function PlannerProviderSection({
  api,
  provider,
  hasLocalAgyAuth,
  models,
  busy,
  testingAll,
  testResults,
  playingModelId = null,
  initialExpanded = true,
  initialModelsExpanded = true,
  isDragging = false,
  isDragOver = false,
  onDragStartProvider,
  onDragOverProvider,
  onDragLeaveProvider,
  onDropProvider,
  onDragEndProvider,
  onMoveProviderUp,
  onMoveProviderDown,
  onReorderModels,
  onSaveProvider,
  onReload,
  onDeleteProvider,
  onExportProvider,
  onDiscoverModels,
  onAddModel,
  onSetModelLimit,
  onRemoveModel,
  onDeleteAllModels,
  onTestModel,
  onTestAllModels,
  onPlayTestAudio,
  onStopTestAudio,
  onApiError,
  onError,
}: PlannerProviderSectionProps): JSX.Element {
  const sectionRef = useRef<HTMLDivElement | null>(null);
  const [draggingModelId, setDraggingModelId] = useState<string | null>(null);
  const [dragOverModelId, setDragOverModelId] = useState<string | null>(null);

  const handleMoveModel = (modelId: string, direction: 'up' | 'down') => {
    const idx = models.findIndex((m) => m.id === modelId);
    if (idx === -1) return;
    const targetIdx = direction === 'up' ? idx - 1 : idx + 1;
    if (targetIdx < 0 || targetIdx >= models.length) return;
    const next = [...models];
    const [moved] = next.splice(idx, 1);
    if (!moved) return;
    next.splice(targetIdx, 0, moved);
    onReorderModels?.(provider.id, next.map((m) => m.id));
  };
  const isClaudeOAuth = provider.kind === 'claude-oauth';
  const isCodexOAuth = provider.kind === 'codex-oauth';
  const isAntigravityOAuth = provider.kind === 'antigravity-oauth';
  const isSubscriptionOAuth = isClaudeOAuth || isCodexOAuth || isAntigravityOAuth;
  const isFixedEndpoint = isFixedEndpointProviderKind(provider.kind);
  const isSinglePurpose = isSinglePurposeProviderKind(provider.kind);
  const isAudioProvider = isAudioProviderKind(provider.kind);
  const kindDefaults = providerKindDefaults(provider.kind);
  const [providerExpanded, setProviderExpanded] = useState(initialExpanded);
  const [modelsExpanded, setModelsExpanded] = useState(initialModelsExpanded);
  const [labelInput, setLabelInput] = useState(provider.label);
  const [baseUrlInput, setBaseUrlInput] = useState(provider.baseUrl);
  const [grpcUrlInput, setGrpcUrlInput] = useState(provider.grpcUrl ?? '');
  const [discoveredGrpcPort, setDiscoveredGrpcPort] = useState<number | null>(null);
  const [discoveredGrpcAddress, setDiscoveredGrpcAddress] = useState<string | null>(null);
  const [endpointsInput, setEndpointsInput] = useState<PlannerProviderEndpoint[]>(
    provider.endpoints?.length
      ? provider.endpoints
      : defaultEndpointsForProviderKind(provider.kind),
  );
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [setupTokenInput, setSetupTokenInput] = useState('');
  const [oauthAuthorize, setOauthAuthorize] = useState<ClaudeOAuthAuthorizeResponse | null>(null);
  const [oauthCodeInput, setOauthCodeInput] = useState('');
  const [oauthBusy, setOauthBusy] = useState(false);
  const [importingAgyCli, setImportingAgyCli] = useState(false);
  const [codexDeviceSession, setCodexDeviceSession] = useState<{
    deviceAuthId: string;
    userCode: string;
    verificationUri: string;
    intervalSec: number;
    mode: 'server' | 'browser';
    fallbackReason: string | null;
  } | null>(null);
  const [codexDeviceBusy, setCodexDeviceBusy] = useState(false);
  const codexPollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const codexPollCancelledRef = useRef(false);
  const [usage, setUsage] = useState<ClaudeProviderUsageResponse | null>(null);
  const [loadingUsage, setLoadingUsage] = useState(false);
  const [newModelId, setNewModelId] = useState('');
  const [newModelLabel, setNewModelLabel] = useState('');
  const [newModelSupportsEffort, setNewModelSupportsEffort] = useState(!isSinglePurpose);
  const [newModelAudioRole, setNewModelAudioRole] = useState<AudioModelRole>('stt');
  const [selectedDiscovered, setSelectedDiscovered] = useState<DiscoveredPlannerModel | null>(null);
  const [suggestionsOpen, setSuggestionsOpen] = useState(true);
  const newModelLabelInputRef = useRef<HTMLInputElement | null>(null);
  const [discovering, setDiscovering] = useState(false);
  const [discoverMessage, setDiscoverMessage] = useState<string | null>(null);
  const [discoveredModels, setDiscoveredModels] = useState<DiscoveredPlannerModel[]>(() => {
    if (isAntigravityOAuth) return ANTIGRAVITY_SUGGESTED_MODELS.map((id) => ({ id }));
    if (provider.kind === 'openai') {
      return OPENAI_PROVIDER_DEFAULTS.models.map((m) => ({
        id: m.id,
        displayName: m.label,
        capabilities: [...m.capabilities],
      }));
    }
    if (provider.kind === 'ideogram') {
      return IDEOGRAM_PROVIDER_DEFAULTS.models.map((m) => ({
        id: m.id,
        displayName: m.label,
        capabilities: [...m.capabilities],
      }));
    }
    if (provider.kind === 'anthropic') {
      return ANTHROPIC_PROVIDER_DEFAULTS.models.map((m) => ({
        id: m.id,
        displayName: m.label,
        capabilities: [...m.capabilities],
      }));
    }
    if (provider.kind === 'gemini') {
      return GEMINI_PROVIDER_DEFAULTS.models.map((m) => ({
        id: m.id,
        displayName: m.label,
        capabilities: [...m.capabilities],
      }));
    }
    if (provider.kind === 'deepseek') {
      return DEEPSEEK_PROVIDER_DEFAULTS.models.map((m) => ({ id: m.id, displayName: m.label }));
    }
    if (provider.kind === 'opencode-zen') {
      return OPENCODE_ZEN_PROVIDER_DEFAULTS.models.map((m) => ({ id: m.id, displayName: m.label }));
    }
    if (provider.kind === 'opencode-go') {
      return OPENCODE_GO_PROVIDER_DEFAULTS.models.map((m) => ({ id: m.id, displayName: m.label }));
    }
    return [];
  });

  useEffect(() => {
    setLabelInput(provider.label);
    setBaseUrlInput(provider.baseUrl);
    setGrpcUrlInput(provider.grpcUrl ?? '');
    setEndpointsInput(
      provider.endpoints?.length
        ? provider.endpoints
        : defaultEndpointsForProviderKind(provider.kind),
    );
  }, [provider.label, provider.baseUrl, provider.grpcUrl, provider.endpoints, provider.kind]);

  useEffect(() => {
    return () => {
      codexPollCancelledRef.current = true;
      if (codexPollTimerRef.current) clearTimeout(codexPollTimerRef.current);
    };
  }, []);

  const stopCodexDevicePolling = (): void => {
    codexPollCancelledRef.current = true;
    if (codexPollTimerRef.current) {
      clearTimeout(codexPollTimerRef.current);
      codexPollTimerRef.current = null;
    }
    setCodexDeviceSession(null);
    setCodexDeviceBusy(false);
  };

  const saveProvider = (): void => {
    const built = buildPlannerProviderSavePatch({
      kind: provider.kind,
      label: labelInput,
      baseUrl: baseUrlInput,
      grpcUrl: grpcUrlInput,
      apiKey: apiKeyInput,
      setupToken: setupTokenInput,
      endpoints: endpointsInput,
    });
    if (!built.ok) {
      onError(built.error);
      return;
    }
    onSaveProvider(built.patch);
    setApiKeyInput('');
    setSetupTokenInput('');
  };

  const toggleEndpoint = (endpoint: PlannerProviderEndpoint, checked: boolean): void => {
    const next: PlannerProviderEndpoint[] = checked
      ? endpointsInput.includes(endpoint)
        ? endpointsInput
        : endpoint === 'openai'
          ? ['openai', ...endpointsInput]
          : [...endpointsInput, 'anthropic']
      : endpointsInput.filter((ep) => ep !== endpoint);
    if (next.length === 0) return;
    setEndpointsInput(next);
    onSaveProvider({ endpoints: next });
  };

  const clearApiKey = (): void => {
    stopCodexDevicePolling();
    onSaveProvider({ clearApiKey: true });
    setApiKeyInput('');
    setSetupTokenInput('');
    setUsage(null);
  };

  const toggleAllowUnattended = (next: boolean): void => {
    onSaveProvider({ allowUnattended: next });
  };

  const startOAuth = (): void => {
    setOauthBusy(true);
    onError(null);
    void (async () => {
      try {
        const res = await api.authorizeClaudePlannerProvider(provider.id);
        setOauthAuthorize(res);
        setOauthCodeInput('');
        window.open(res.authorizeUrl, '_blank', 'noopener,noreferrer');
      } catch (err) {
        onApiError(err);
        onError(
          err instanceof ApiError
            ? err.message
            : `Could not start ${isAntigravityOAuth ? 'Google' : 'Claude'} OAuth sign-in.`,
        );
      } finally {
        setOauthBusy(false);
      }
    })();
  };

  const completeOAuth = (): void => {
    if (!oauthAuthorize || !oauthCodeInput.trim()) return;
    setOauthBusy(true);
    onError(null);
    void (async () => {
      try {
        await api.exchangeClaudePlannerProvider(provider.id, {
          state: oauthAuthorize.state,
          code: oauthCodeInput.trim(),
        });
        setOauthAuthorize(null);
        setOauthCodeInput('');
        await onReload();
      } catch (err) {
        onApiError(err);
        onError(
          err instanceof ApiError
            ? err.message
            : `Could not complete ${isAntigravityOAuth ? 'Google' : 'Claude'} OAuth sign-in.`,
        );
      } finally {
        setOauthBusy(false);
      }
    })();
  };

  const importLocalAgyCli = (): void => {
    setImportingAgyCli(true);
    onError(null);
    void (async () => {
      try {
        await api.importAntigravityPlannerProviderCli(provider.id);
        setOauthAuthorize(null);
        await onReload();
      } catch (err) {
        onApiError(err);
        onError(
          err instanceof ApiError
            ? err.message
            : 'Could not import the local Antigravity CLI login.',
        );
      } finally {
        setImportingAgyCli(false);
      }
    })();
  };

  const startCodexDeviceLogin = (): void => {
    stopCodexDevicePolling();
    codexPollCancelledRef.current = false;
    setCodexDeviceBusy(true);
    onError(null);
    void (async () => {
      try {
        const startRes: CodexDeviceCodeStartResponse = await api.startCodexPlannerProviderDeviceFlow(
          provider.id,
        );
        let deviceAuthId = startRes.deviceAuthId ?? '';
        let userCode = startRes.userCode ?? '';
        let intervalSec = startRes.intervalSec || 5;
        const verificationUri = startRes.verificationUri;
        let mode: 'server' | 'browser' = startRes.mode;

        if (mode === 'browser' || !deviceAuthId || !userCode) {
          mode = 'browser';
          const browserRes = await fetch('https://auth.openai.com/api/accounts/deviceauth/usercode', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({ client_id: startRes.clientId }),
          });
          if (!browserRes.ok) {
            throw new Error(`Browser device-code request failed (${browserRes.status}).`);
          }
          const browserData = (await browserRes.json()) as {
            device_auth_id?: string;
            user_code?: string;
            usercode?: string;
            interval?: string | number;
          };
          deviceAuthId = browserData.device_auth_id ?? '';
          userCode = browserData.user_code ?? browserData.usercode ?? '';
          const parsedInt = Number.parseInt(String(browserData.interval ?? '5'), 10);
          if (Number.isFinite(parsedInt) && parsedInt > 0) intervalSec = parsedInt;
          if (!deviceAuthId || !userCode) {
            throw new Error('auth.openai.com did not return a device_auth_id and user_code.');
          }
        }

        if (codexPollCancelledRef.current) return;
        setCodexDeviceSession({
          deviceAuthId,
          userCode,
          verificationUri,
          intervalSec,
          mode,
          fallbackReason: startRes.fallbackReason ?? null,
        });
        window.open(verificationUri, '_blank', 'noopener,noreferrer');

        const pollOnce = async (): Promise<void> => {
          if (codexPollCancelledRef.current) return;
          try {
            if (mode === 'server') {
              const pollRes = await api.pollCodexPlannerProviderDeviceFlow(provider.id, {
                deviceAuthId,
                userCode,
              });
              if (codexPollCancelledRef.current) return;
              if (pollRes.status === 'completed') {
                stopCodexDevicePolling();
                await onReload();
                return;
              }
            } else {
              const tokenPoll = await fetch('https://auth.openai.com/api/accounts/deviceauth/token', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                body: JSON.stringify({ device_auth_id: deviceAuthId, user_code: userCode }),
              });
              if (codexPollCancelledRef.current) return;
              if (tokenPoll.ok) {
                const pollJson = (await tokenPoll.json()) as {
                  authorization_code?: string;
                  code_verifier?: string;
                };
                if (pollJson.authorization_code && pollJson.code_verifier) {
                  await api.completeCodexPlannerProviderDeviceFlow(provider.id, {
                    authorizationCode: pollJson.authorization_code,
                    codeVerifier: pollJson.code_verifier,
                  });
                  stopCodexDevicePolling();
                  await onReload();
                  return;
                }
              } else if (tokenPoll.status !== 403 && tokenPoll.status !== 404) {
                throw new Error(`Device-code polling failed (${tokenPoll.status}).`);
              }
            }
          } catch (pollErr) {
            if (codexPollCancelledRef.current) return;
            stopCodexDevicePolling();
            onApiError(pollErr);
            onError(
              pollErr instanceof ApiError
                ? pollErr.message
                : pollErr instanceof Error
                  ? pollErr.message
                  : 'Codex device-code sign-in failed.',
            );
            return;
          }
          if (!codexPollCancelledRef.current) {
            codexPollTimerRef.current = setTimeout(() => {
              void pollOnce();
            }, intervalSec * 1000);
          }
        };

        codexPollTimerRef.current = setTimeout(() => {
          void pollOnce();
        }, intervalSec * 1000);
      } catch (err) {
        stopCodexDevicePolling();
        onApiError(err);
        onError(
          err instanceof ApiError
            ? err.message
            : err instanceof Error
              ? err.message
              : 'Could not start Codex device-code sign-in.',
        );
      } finally {
        setCodexDeviceBusy(false);
      }
    })();
  };

  const loadUsage = (): void => {
    setLoadingUsage(true);
    void (async () => {
      try {
        const res = await api.getClaudePlannerProviderUsage(provider.id);
        setUsage(res);
      } catch (err) {
        onApiError(err);
        onError(err instanceof ApiError ? err.message : 'Could not read subscription usage.');
      } finally {
        setLoadingUsage(false);
      }
    })();
  };

  const addModel = (): void => {
    const trimmedId = newModelId.trim();
    const trimmedLabel = newModelLabel.trim() || trimmedId;
    if (!trimmedId) return;
    const matched =
      (selectedDiscovered && selectedDiscovered.id === trimmedId ? selectedDiscovered : null) ??
      discoveredModels.find((m) => m.id === trimmedId) ??
      null;
    const clampTokenLimit = (v: number | undefined): number | undefined =>
      v !== undefined && Number.isInteger(v) && v >= 1024 && v <= 10_000_000 ? v : undefined;
    const ctx = isSinglePurpose ? undefined : clampTokenLimit(matched?.contextWindow);
    const maxOut = isSinglePurpose ? undefined : clampTokenLimit(matched?.maxOutputTokens);
    const resolvedCapabilities =
      matched?.capabilities !== undefined
        ? matched.capabilities
        : defaultCapabilitiesForNewModel(
            provider.kind,
            trimmedId,
            isAudioProvider ? newModelAudioRole : undefined,
          );
    onAddModel({
      modelId: trimmedId,
      label: trimmedLabel,
      supportsEffort: isSinglePurpose ? false : newModelSupportsEffort,
      ...(resolvedCapabilities !== undefined ? { capabilities: resolvedCapabilities } : {}),
      ...(ctx !== undefined ? { contextWindow: ctx } : {}),
      ...(maxOut !== undefined ? { maxOutputTokens: maxOut } : {}),
      ...(matched?.sampleRateHz !== undefined ? { sampleRateHz: matched.sampleRateHz } : {}),
      ...(matched?.sttStreamingMode !== undefined
        ? { sttStreamingMode: matched.sttStreamingMode }
        : {}),
      ...(matched?.sttHasEou !== undefined ? { sttHasEou: matched.sttHasEou } : {}),
      ...(matched?.sttHasPunctuation !== undefined
        ? { sttHasPunctuation: matched.sttHasPunctuation }
        : {}),
      ...(matched?.sttMultilingual !== undefined
        ? { sttMultilingual: matched.sttMultilingual }
        : {}),
    });
    setNewModelId('');
    setNewModelLabel('');
    setNewModelSupportsEffort(!isSinglePurpose);
    setSelectedDiscovered(null);
    setSuggestionsOpen(false);
  };

  const discoverModels = (): void => {
    setDiscovering(true);
    setDiscoverMessage(null);
    void (async () => {
      try {
        const res = await onDiscoverModels();
        const nextModels: DiscoveredPlannerModel[] =
          res.models && res.models.length > 0
            ? res.models
            : res.modelIds.map((id) => ({ id }));
        setDiscoveredModels(nextModels);
        if (provider.kind === 'live-stt') {
          setDiscoveredGrpcPort(res.discoveredGrpcPort ?? null);
          setDiscoveredGrpcAddress(res.discoveredGrpcAddress ?? null);
        }
        setSuggestionsOpen(true);
        const grpcSuffix =
          provider.kind === 'live-stt' && res.discoveredGrpcAddress
            ? ` (gRPC: ${res.discoveredGrpcAddress})`
            : '';
        setDiscoverMessage(
          nextModels.length > 0
            ? `${nextModels.length} model${nextModels.length === 1 ? '' : 's'} available${grpcSuffix} — start typing an id below to pick one.`
            : `The endpoint listed no models.${grpcSuffix}`,
        );
      } catch (err) {
        onApiError(err);
        onError(err instanceof ApiError ? err.message : 'Could not query models from the endpoint.');
      } finally {
        setDiscovering(false);
      }
    })();
  };

  const selectDiscoveredModel = (item: DiscoveredPlannerModel): void => {
    setNewModelId(item.id);
    if (!newModelLabel.trim() && item.displayName) {
      setNewModelLabel(item.displayName);
    }
    if (isAudioProvider && item.capabilities) {
      const hasStt = item.capabilities.includes('stt');
      const hasTts = item.capabilities.includes('tts');
      if (hasStt && hasTts) setNewModelAudioRole('both');
      else if (hasTts) setNewModelAudioRole('tts');
      else if (hasStt) setNewModelAudioRole('stt');
    }
    setSelectedDiscovered(item);
    setSuggestionsOpen(false);
    newModelLabelInputRef.current?.focus();
  };

  const configuredModelIds = new Set(models.map((m) => m.modelId));
  const modelSuggestions = computeDiscoveredModelSuggestions(
    discoveredModels,
    configuredModelIds,
    newModelId,
    suggestionsOpen,
  );

  const statusSummary = provider.keyUnreadable
    ? 'Credential unreadable'
    : isClaudeOAuth
      ? provider.authMode === 'setup-token'
        ? 'Signed in via setup-token'
        : provider.authMode === 'oauth'
          ? 'Signed in via OAuth'
          : provider.hasApiKey
            ? 'Credential configured'
            : 'Not signed in'
      : isCodexOAuth
        ? provider.authMode === 'cli-readonly'
          ? provider.hasApiKey
            ? 'Reading ~/.codex/auth.json'
            : 'Token missing or expired'
          : provider.authMode === 'device-code' && provider.hasApiKey
            ? 'Signed in via device-code'
            : 'Not signed in'
        : isAntigravityOAuth
          ? provider.authMode === 'cli-import' && provider.hasApiKey
            ? 'Using signed-in Antigravity CLI'
            : provider.authMode === 'oauth' && provider.hasApiKey
              ? 'Signed in via Google OAuth'
              : 'Not signed in'
          : `${provider.baseUrl ? 'Endpoint configured' : 'Endpoint not configured'} · ${
              provider.hasApiKey ? 'API key set' : 'No API key'
            }`;

  return (
    <div
      ref={sectionRef}
      className={`planner-section${isDragging ? ' is-dragging' : ''}${isDragOver ? ' drag-over' : ''}`}
      data-provider-id={provider.id}
      onDragOver={onDragOverProvider}
      onDragLeave={onDragLeaveProvider}
      onDrop={onDropProvider}
    >
      <div className="planner-section-header">
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4, minWidth: 0, flexWrap: 'wrap' }}>
          <span
            className="planner-drag-handle"
            role="button"
            tabIndex={0}
            aria-label={`Drag to reorder provider ${provider.label}`}
            title="Drag to reorder"
            draggable={!busy}
            onDragStart={(e) => {
              if (sectionRef.current && e.dataTransfer.setDragImage) {
                e.dataTransfer.setDragImage(sectionRef.current, 20, 20);
              }
              onDragStartProvider?.(e);
            }}
            onDragEnd={onDragEndProvider}
            onKeyDown={(e) => {
              if (e.key === 'ArrowUp') {
                e.preventDefault();
                onMoveProviderUp?.();
              } else if (e.key === 'ArrowDown') {
                e.preventDefault();
                onMoveProviderDown?.();
              }
            }}
          >
            <Icon name="grip" size={14} />
          </span>
          <button
            type="button"
            className="planner-collapsible-toggle"
            onClick={() => setProviderExpanded((v) => !v)}
            aria-expanded={providerExpanded}
            aria-label={`${providerExpanded ? 'Collapse' : 'Expand'} provider ${provider.label}`}
          >
            <Icon name={providerExpanded ? 'chevron-down' : 'chevron-right'} size={14} />
            <h3>
              {provider.label}{' '}
              <span className="planner-row-meta" style={{ fontWeight: 400 }}>
                ({provider.kind})
              </span>
            </h3>
            <span className="planner-row-meta">
              · {models.length} model{models.length === 1 ? '' : 's'}
              {!providerExpanded ? ` · ${statusSummary}` : ''}
            </span>
          </button>
        </div>
        <div className="planner-section-actions">
          {provider.providerDisclosure && (
            <TopbarDisclosureBadge
              variant="warn"
              icon="info"
              label="Subscription"
              tooltip={provider.providerDisclosure}
              keepLabel
            />
          )}
          {!isSubscriptionOAuth && (
            <button
              type="button"
              className="planner-btn icon-only"
              disabled={busy || !provider.baseUrl}
              onClick={onExportProvider}
              title={`Export "${provider.label}" provider and models to JSON`}
              aria-label={`Export "${provider.label}" provider and models to JSON`}
            >
              <Icon name="download" size={14} />
            </button>
          )}
          <button
            type="button"
            className="planner-btn danger"
            disabled={busy}
            onClick={onDeleteProvider}
            aria-label={`Delete provider ${provider.label}`}
          >
            <Icon name="trash" size={14} /> Delete provider
          </button>
        </div>
      </div>

      {providerExpanded && (
        <div className="planner-provider-body" style={{ marginTop: 10 }}>
      {provider.keyUnreadable && (
        <div className="error-box" role="alert" style={{ marginBottom: 10 }}>
          The stored credential for this provider cannot be decrypted with the current{' '}
          <code>POCKETAGENT_SETTINGS_ENC_KEY</code>. Enter a new credential below and save to replace it.
        </div>
      )}
      {provider.lastError && (
        <p className="planner-test-fail" style={{ marginBottom: 8 }}>
          Last error: {provider.lastError}
        </p>
      )}

      <div className="planner-field">
        <label htmlFor={`provider-label-${provider.id}`}>Label</label>
        <input
          id={`provider-label-${provider.id}`}
          type="text"
          placeholder="Default"
          value={labelInput}
          disabled={busy}
          onChange={(e) => setLabelInput(e.target.value)}
        />
      </div>

      {isClaudeOAuth ? (
        <>
          <div className="planner-field" style={{ marginTop: 8 }}>
            <label htmlFor={`provider-setup-token-${provider.id}`}>
              Setup token from <code>claude setup-token</code> (recommended, write-only)
            </label>
            <input
              id={`provider-setup-token-${provider.id}`}
              type="password"
              autoComplete="off"
              placeholder={
                provider.hasApiKey
                  ? '••••••••  (leave blank to keep current credential)'
                  : 'Paste token from claude setup-token…'
              }
              value={setupTokenInput}
              disabled={busy}
              onChange={(e) => setSetupTokenInput(e.target.value)}
            />
            <span className="planner-row-meta">
              Paste a token from <code>claude setup-token</code> (~1 year,
              inference-only, no refresh token — never conflicts with the <code>claude</code> CLI&apos;s own
              login). Validated with one live request before saving.
            </span>
          </div>

          <div className="planner-inline" style={{ marginTop: 8, flexWrap: 'wrap', gap: 8 }}>
            <button type="button" className="planner-btn" disabled={busy} onClick={saveProvider}>
              {setupTokenInput.trim() ? 'Verify & save setup token' : 'Save provider'}
            </button>
            <button
              type="button"
              className="planner-btn"
              disabled={busy || oauthBusy}
              onClick={startOAuth}
            >
              {oauthBusy && !oauthAuthorize ? 'Starting OAuth…' : 'Sign in with OAuth (copy-paste)'}
            </button>
            {provider.hasApiKey && (
              <>
                <button
                  type="button"
                  className="planner-btn"
                  disabled={busy || loadingUsage}
                  onClick={loadUsage}
                >
                  {loadingUsage ? 'Checking usage…' : 'Check 5h / 7d usage'}
                </button>
                <button type="button" className="planner-btn danger" disabled={busy} onClick={clearApiKey}>
                  Sign out
                </button>
              </>
            )}
            <span className="planner-row-meta">
              {provider.keyUnreadable
                ? 'Credential unreadable'
                : provider.authMode === 'setup-token'
                  ? 'Signed in via setup-token'
                  : provider.authMode === 'oauth'
                    ? `Signed in via OAuth${provider.accountEmail ? ` · ${provider.accountEmail}` : ''}${
                        provider.organizationName ? ` (${provider.organizationName})` : ''
                      }${provider.rateLimitTier ? ` · ${provider.rateLimitTier}` : ''}`
                    : provider.hasApiKey
                      ? 'Credential configured'
                      : 'Not signed in'}
            </span>
          </div>

          {oauthAuthorize && (
            <div className="planner-provider-add-form" style={{ marginTop: 10 }}>
              <p className="planner-row-meta" style={{ marginBottom: 6 }}>
                1. Authorize in the browser tab that opened (or{' '}
                <a href={oauthAuthorize.authorizeUrl} target="_blank" rel="noreferrer">
                  open authorization link
                </a>
                ).
                <br />
                2. Copy the <code>code#state</code> shown on the callback page and paste it below:
              </p>
              <div className="planner-inline" style={{ gap: 8 }}>
                <input
                  type="text"
                  placeholder="Paste code#state from callback page"
                  value={oauthCodeInput}
                  disabled={oauthBusy}
                  onChange={(e) => setOauthCodeInput(e.target.value)}
                />
                <button
                  type="button"
                  className="planner-btn"
                  disabled={oauthBusy || !oauthCodeInput.trim()}
                  onClick={completeOAuth}
                >
                  {oauthBusy ? 'Exchanging…' : 'Complete sign-in'}
                </button>
                <button
                  type="button"
                  className="planner-btn"
                  disabled={oauthBusy}
                  onClick={() => {
                    setOauthAuthorize(null);
                    setOauthCodeInput('');
                  }}
                >
                  Cancel
                </button>
              </div>
            </div>
          )}

          {usage && (
            <div className="planner-row-meta" style={{ marginTop: 8 }}>
              {usage.available && usage.windows.length > 0 ? (
                <span>
                  {usage.windows.map((w, idx) => (
                    <span key={w.label}>
                      {idx > 0 ? ' · ' : ''}
                      {w.label}: {Math.round(w.percentUsed)}% used
                      {w.resetsAt
                        ? ` (resets ${new Date(w.resetsAt).toLocaleString()})`
                        : ''}
                    </span>
                  ))}
                </span>
              ) : (
                <span>
                  Usage windows unavailable:{' '}
                  {usage.error ?? 'Not supported for this token.'}
                </span>
              )}
            </div>
          )}

          <div style={{ marginTop: 10 }}>
            <label className="planner-inline-checkbox">
              <input
                type="checkbox"
                checked={provider.allowUnattended}
                disabled={busy}
                onChange={(e) => toggleAllowUnattended(e.target.checked)}
              />
              <span>
                Allow unattended runs (scheduled jobs, inbound webhooks, and MCP-started chats)
              </span>
            </label>
          </div>
        </>
      ) : isCodexOAuth ? (
        <>
          <div className="planner-inline" style={{ marginTop: 8, flexWrap: 'wrap', gap: 8 }}>
            <button type="button" className="planner-btn" disabled={busy} onClick={saveProvider}>
              Save provider
            </button>
            <button
              type="button"
              className="planner-btn"
              disabled={busy || codexDeviceBusy}
              onClick={startCodexDeviceLogin}
            >
              {codexDeviceBusy
                ? 'Starting device login…'
                : codexDeviceSession
                  ? 'Restart device-code login'
                  : 'Sign in with device code'}
            </button>
            <button
              type="button"
              className="planner-btn"
              disabled={busy}
              onClick={() =>
                onSaveProvider({
                  authMode: provider.authMode === 'cli-readonly' ? 'device-code' : 'cli-readonly',
                })
              }
            >
              {provider.authMode === 'cli-readonly'
                ? 'Switch to device-code mode'
                : 'Use ~/.codex/auth.json (read-only)'}
            </button>
            {provider.hasApiKey && (
              <>
                <button
                  type="button"
                  className="planner-btn"
                  disabled={busy || loadingUsage}
                  onClick={loadUsage}
                >
                  {loadingUsage ? 'Checking usage…' : 'Check 5h / 7d usage'}
                </button>
                <button type="button" className="planner-btn danger" disabled={busy} onClick={clearApiKey}>
                  Sign out
                </button>
              </>
            )}
            <span className="planner-row-meta">
              {provider.keyUnreadable
                ? 'Credential unreadable'
                : provider.authMode === 'cli-readonly'
                  ? `Reading ~/.codex/auth.json (read-only)${
                      provider.accountEmail
                        ? ` · ${provider.accountEmail}`
                        : provider.accountId
                          ? ` · ${provider.accountId}`
                          : ''
                    }${provider.planType ? ` · ${provider.planType}` : ''}${
                      provider.hasApiKey ? '' : ' · token missing or expired (run codex once to refresh)'
                    }`
                  : provider.authMode === 'device-code' && provider.hasApiKey
                    ? `Signed in via device-code${
                        provider.accountEmail
                          ? ` · ${provider.accountEmail}`
                          : provider.accountId
                            ? ` · ${provider.accountId}`
                            : ''
                      }${provider.organizationName ? ` (${provider.organizationName})` : ''}${
                        provider.planType ? ` · ${provider.planType}` : ''
                      }`
                    : 'Not signed in'}
            </span>
          </div>

          {codexDeviceSession && (
            <div className="planner-provider-add-form" style={{ marginTop: 10 }}>
              {codexDeviceSession.fallbackReason && (
                <p className="planner-row-meta" style={{ marginBottom: 6 }}>
                  {codexDeviceSession.fallbackReason}
                </p>
              )}
              <p className="planner-row-meta" style={{ marginBottom: 6 }}>
                1. Open{' '}
                <a href={codexDeviceSession.verificationUri} target="_blank" rel="noreferrer">
                  {codexDeviceSession.verificationUri}
                </a>{' '}
                and enter this device code:
              </p>
              <div className="planner-inline" style={{ gap: 8, alignItems: 'center' }}>
                <code style={{ fontSize: 16, fontWeight: 600, letterSpacing: '0.08em' }}>
                  {codexDeviceSession.userCode}
                </code>
                <button
                  type="button"
                  className="planner-btn"
                  onClick={() => void navigator.clipboard?.writeText(codexDeviceSession.userCode)}
                >
                  Copy code
                </button>
                <button type="button" className="planner-btn" onClick={stopCodexDevicePolling}>
                  Cancel
                </button>
                <span className="planner-row-meta">
                  Waiting for authorization (polling every {codexDeviceSession.intervalSec}s)…
                </span>
              </div>
            </div>
          )}

          {usage && (
            <div className="planner-row-meta" style={{ marginTop: 8 }}>
              {usage.available && usage.windows.length > 0 ? (
                <span>
                  {usage.windows.map((w, idx) => (
                    <span key={w.label}>
                      {idx > 0 ? ' · ' : ''}
                      {w.label}: {Math.round(w.percentUsed)}% used
                      {w.resetsAt
                        ? ` (resets ${new Date(w.resetsAt).toLocaleString()})`
                        : ''}
                    </span>
                  ))}
                </span>
              ) : (
                <span>
                  Usage windows unavailable:{' '}
                  {usage.error ?? 'Not supported for this token.'}
                </span>
              )}
            </div>
          )}

          <div style={{ marginTop: 10 }}>
            <label className="planner-inline-checkbox">
              <input
                type="checkbox"
                checked={provider.allowUnattended}
                disabled={busy}
                onChange={(e) => toggleAllowUnattended(e.target.checked)}
              />
              <span>
                Allow unattended runs (scheduled jobs, inbound webhooks, and MCP-started chats)
              </span>
            </label>
          </div>
        </>
      ) : isAntigravityOAuth ? (
        <>
          <div className="planner-inline" style={{ marginTop: 8, flexWrap: 'wrap', gap: 8 }}>
            <button type="button" className="planner-btn" disabled={busy} onClick={saveProvider}>
              Save provider
            </button>
            {hasLocalAgyAuth && (
              <button
                type="button"
                className="planner-btn"
                disabled={busy || importingAgyCli}
                onClick={importLocalAgyCli}
              >
                {importingAgyCli
                  ? 'Importing agy CLI login…'
                  : 'Use the signed-in Antigravity CLI'}
              </button>
            )}
            <button
              type="button"
              className="planner-btn"
              disabled={busy || oauthBusy}
              onClick={startOAuth}
            >
              {oauthBusy && !oauthAuthorize
                ? 'Starting Google OAuth…'
                : 'Sign in with Google OAuth (copy-paste)'}
            </button>
            {provider.hasApiKey && (
              <>
                <button
                  type="button"
                  className="planner-btn"
                  disabled={busy || loadingUsage}
                  onClick={loadUsage}
                >
                  {loadingUsage ? 'Checking quota…' : 'Check quota'}
                </button>
                <button type="button" className="planner-btn danger" disabled={busy} onClick={clearApiKey}>
                  Sign out
                </button>
              </>
            )}
            <span className="planner-row-meta">
              {provider.keyUnreadable
                ? 'Credential unreadable'
                : provider.authMode === 'cli-import' && provider.hasApiKey
                  ? `Using signed-in Antigravity CLI${
                      provider.accountEmail ? ` · ${provider.accountEmail}` : ''
                    }${provider.accountId ? ` (${provider.accountId})` : ''}${
                      provider.planType ? ` · ${provider.planType}` : ''
                    }`
                  : provider.authMode === 'oauth' && provider.hasApiKey
                    ? `Signed in via Google OAuth${
                        provider.accountEmail ? ` · ${provider.accountEmail}` : ''
                      }${provider.accountId ? ` (${provider.accountId})` : ''}${
                        provider.planType ? ` · ${provider.planType}` : ''
                      }`
                    : 'Not signed in'}
            </span>
          </div>

          {oauthAuthorize && (
            <div className="planner-provider-add-form" style={{ marginTop: 10 }}>
              <p className="planner-row-meta" style={{ marginBottom: 6 }}>
                1. Authorize in the Google sign-in tab that opened (or{' '}
                <a href={oauthAuthorize.authorizeUrl} target="_blank" rel="noreferrer">
                  open authorization link
                </a>
                ).
                <br />
                2. After consenting, Google redirects to <code>http://127.0.0.1:.../oauth-callback?code=...&amp;state=...</code>. Copy that full redirect URL from your browser&apos;s address bar and paste it below:
              </p>
              <div className="planner-inline" style={{ gap: 8 }}>
                <input
                  type="text"
                  placeholder="Paste full http://127.0.0.1:.../oauth-callback?code=...&state=... URL"
                  value={oauthCodeInput}
                  disabled={oauthBusy}
                  onChange={(e) => setOauthCodeInput(e.target.value)}
                />
                <button
                  type="button"
                  className="planner-btn"
                  disabled={oauthBusy || !oauthCodeInput.trim()}
                  onClick={completeOAuth}
                >
                  {oauthBusy ? 'Exchanging…' : 'Complete sign-in'}
                </button>
                <button
                  type="button"
                  className="planner-btn"
                  disabled={oauthBusy}
                  onClick={() => {
                    setOauthAuthorize(null);
                    setOauthCodeInput('');
                  }}
                >
                  Cancel
                </button>
              </div>
            </div>
          )}

          {usage && (
            <div className="planner-row-meta" style={{ marginTop: 8 }}>
              {usage.available && usage.windows.length > 0 ? (
                <span>
                  {usage.windows.map((w, idx) => (
                    <span key={w.label}>
                      {idx > 0 ? ' · ' : ''}
                      {w.label}: {Math.round(w.percentUsed)}% used
                      {w.resetsAt
                        ? ` (resets ${new Date(w.resetsAt).toLocaleString()})`
                        : ''}
                    </span>
                  ))}
                </span>
              ) : (
                <span>
                  Quota windows unavailable:{' '}
                  {usage.error ?? 'Not supported for this token.'}
                </span>
              )}
            </div>
          )}

          <div style={{ marginTop: 10 }}>
            <label className="planner-inline-checkbox">
              <input
                type="checkbox"
                checked={provider.allowUnattended}
                disabled={busy}
                onChange={(e) => toggleAllowUnattended(e.target.checked)}
              />
              <span>
                Allow unattended runs (scheduled jobs, inbound webhooks, and MCP-started chats)
              </span>
            </label>
          </div>
        </>
      ) : (
        <>
          <div className="planner-field" style={{ marginTop: 8 }}>
            <label htmlFor={`provider-base-url-${provider.id}`}>Base URL</label>
            <input
              id={`provider-base-url-${provider.id}`}
              type="text"
              placeholder={
                provider.kind === 'openai-compatible' &&
                endpointsInput.includes('anthropic') &&
                !endpointsInput.includes('openai')
                  ? 'https://api.anthropic.com'
                  : kindDefaults.baseUrlPlaceholder
              }
              value={baseUrlInput}
              disabled={busy}
              onChange={(e) => setBaseUrlInput(e.target.value)}
            />
          </div>

          {provider.kind === 'live-stt' && (
            <div className="planner-field" style={{ marginTop: 8 }}>
              <label htmlFor={`provider-grpc-url-${provider.id}`}>gRPC address</label>
              <input
                id={`provider-grpc-url-${provider.id}`}
                data-testid={`provider-grpc-url-${provider.id}`}
                type="text"
                placeholder="e.g. 127.0.0.1:50051 — leave blank to derive from URL"
                value={grpcUrlInput}
                disabled={busy}
                onChange={(e) => setGrpcUrlInput(e.target.value)}
              />
              {(() => {
                const resolvedTarget = resolveLiveSttGrpcTarget(
                  baseUrlInput || provider.baseUrl,
                  grpcUrlInput,
                  discoveredGrpcPort,
                );
                const effectiveAddr = resolvedTarget?.address ?? discoveredGrpcAddress;
                if (!effectiveAddr) return null;
                const transportLabel = resolvedTarget?.useTls ? 'TLS' : 'plaintext';
                return (
                  <span
                    className="planner-row-meta"
                    data-testid={`provider-effective-grpc-${provider.id}`}
                  >
                    Effective gRPC target: <code>{effectiveAddr}</code> · {transportLabel}
                    {!grpcUrlInput.trim() && discoveredGrpcPort !== null
                      ? ` (discovered port ${discoveredGrpcPort})`
                      : !grpcUrlInput.trim()
                        ? ' (derived from URL)'
                        : ''}
                    {' — '}use <code>grpcs://</code> for TLS or <code>grpc://</code> for plaintext
                    {!grpcUrlInput.trim() &&
                      discoveredGrpcPort !== null &&
                      discoveredGrpcAddress && (
                        <>
                          {' '}
                          <button
                            type="button"
                            className="planner-btn"
                            style={{ padding: '1px 6px', fontSize: 11 }}
                            disabled={busy}
                            onClick={() => setGrpcUrlInput(discoveredGrpcAddress)}
                          >
                            Use discovered
                          </button>
                        </>
                      )}
                  </span>
                );
              })()}
            </div>
          )}

          {!isFixedEndpoint && (
            <div className="planner-field" style={{ marginTop: 8 }}>
              <label>Endpoints</label>
              <div className="planner-inline" style={{ gap: 16, flexWrap: 'wrap' }}>
                <label className="planner-inline-checkbox">
                  <input
                    type="checkbox"
                    checked={endpointsInput.includes('openai')}
                    disabled={busy}
                    onChange={(e) => toggleEndpoint('openai', e.target.checked)}
                  />
                  <span>OpenAI (<code>/v1/chat/completions</code>)</span>
                </label>
                <label className="planner-inline-checkbox">
                  <input
                    type="checkbox"
                    checked={endpointsInput.includes('anthropic')}
                    disabled={busy}
                    onChange={(e) => toggleEndpoint('anthropic', e.target.checked)}
                  />
                  <span>Anthropic (<code>/v1/messages</code>)</span>
                </label>
              </div>
              <span className="planner-row-meta">
                Pocket Agent uses OpenAI unless only Anthropic is checked. Providers with Anthropic
                checked are also selectable in Custom Claude.
              </span>
            </div>
          )}

          <div className="planner-field" style={{ marginTop: 8 }}>
            <label htmlFor={`provider-api-key-${provider.id}`}>{kindDefaults.apiKeyLabel}</label>
            <input
              id={`provider-api-key-${provider.id}`}
              type="password"
              autoComplete="off"
              placeholder={
                provider.hasApiKey
                  ? '••••••••  (leave blank to keep)'
                  : kindDefaults.apiKeyPlaceholder
              }
              value={apiKeyInput}
              disabled={busy}
              onChange={(e) => setApiKeyInput(e.target.value)}
            />
          </div>

          <div className="planner-inline" style={{ marginTop: 8 }}>
            <button type="button" className="planner-btn" disabled={busy} onClick={saveProvider}>
              Save provider
            </button>
            {provider.hasApiKey && (
              <button type="button" className="planner-btn" disabled={busy} onClick={clearApiKey}>
                Clear key
              </button>
            )}
            <span className="planner-row-meta">
              {provider.baseUrl ? 'Endpoint configured' : 'Endpoint not configured'} ·{' '}
              {provider.keyUnreadable
                ? 'Key unreadable'
                : provider.hasApiKey
                  ? 'API key set'
                  : 'No API key'}
            </span>
          </div>
        </>
      )}

      <div className="planner-provider-models">
        <div className="planner-section-header">
          <button
            type="button"
            className="planner-collapsible-toggle"
            onClick={() => setModelsExpanded((v) => !v)}
            aria-expanded={modelsExpanded}
            aria-label={`${modelsExpanded ? 'Collapse' : 'Expand'} models for ${provider.label}`}
          >
            <Icon name={modelsExpanded ? 'chevron-down' : 'chevron-right'} size={14} />
            <h4>
              Models{' '}
              <span className="planner-row-meta" style={{ fontWeight: 400 }}>
                ({models.length})
              </span>
            </h4>
          </button>
          <div className="planner-section-actions">
            <button
              type="button"
              className="planner-btn"
              disabled={discovering || (isSubscriptionOAuth ? !provider.hasApiKey : !provider.baseUrl)}
              onClick={() => {
                setModelsExpanded(true);
                discoverModels();
              }}
              title={
                isClaudeOAuth
                  ? provider.hasApiKey
                    ? undefined
                    : 'Sign in with a setup token or OAuth first.'
                  : isCodexOAuth
                    ? provider.hasApiKey
                      ? undefined
                      : 'Sign in with device code or enable ~/.codex/auth.json read-only mode first.'
                    : isAntigravityOAuth
                      ? provider.hasApiKey
                        ? undefined
                        : 'Use the signed-in Antigravity CLI or sign in with Google OAuth first.'
                      : provider.baseUrl
                        ? undefined
                        : 'Save a base URL on this provider first.'
              }
            >
              {discovering ? 'Querying…' : 'Query models'}
            </button>
            <button
              type="button"
              className="planner-btn"
              disabled={testingAll || models.length === 0}
              onClick={onTestAllModels}
            >
              {testingAll ? 'Testing…' : 'Test all'}
            </button>
            <button
              type="button"
              className="planner-btn danger"
              disabled={busy || models.length === 0}
              onClick={onDeleteAllModels}
            >
              Delete all
            </button>
          </div>
        </div>

        {modelsExpanded && (
          <div style={{ marginTop: 8 }}>
            {discoverMessage && <p className="planner-row-meta">{discoverMessage}</p>}
            {models.length === 0 && (
              <p className="planner-row-meta">
                No models configured for this provider yet — query the endpoint above, then pick from
                the suggestions as you type an id below.
              </p>
            )}

            {models.map((m) => {
              const rowTestResult = testResults[m.id];
              return (
                <PlannerModelRow
                  key={m.id}
                  model={m}
                  providerKind={provider.kind}
                  isCodexOAuth={isCodexOAuth}
                  busy={busy}
                  testingAll={testingAll}
                  testResult={rowTestResult}
                  playingAudio={playingModelId === m.id}
                  isDragging={draggingModelId === m.id}
                  isDragOver={dragOverModelId === m.id}
                  onDragStartModel={(e) => {
                    e.dataTransfer.setData('text/plain', m.id);
                    e.dataTransfer.setData('application/x-pocketagent-model-id', m.id);
                    e.dataTransfer.setData('application/x-pocketagent-model-provider-id', provider.id);
                    e.dataTransfer.effectAllowed = 'move';
                    setDraggingModelId(m.id);
                  }}
                  onDragOverModel={(e) => {
                    if (Array.from(e.dataTransfer.types).includes('application/x-pocketagent-model-id')) {
                      e.preventDefault();
                      e.dataTransfer.dropEffect = 'move';
                      if (dragOverModelId !== m.id) {
                        setDragOverModelId(m.id);
                      }
                    }
                  }}
                  onDragLeaveModel={() => {
                    if (dragOverModelId === m.id) {
                      setDragOverModelId(null);
                    }
                  }}
                  onDropModel={(e) => {
                    e.preventDefault();
                    const sourceModelId = e.dataTransfer.getData('application/x-pocketagent-model-id');
                    const sourceProviderId = e.dataTransfer.getData('application/x-pocketagent-model-provider-id');
                    setDraggingModelId(null);
                    setDragOverModelId(null);

                    if (sourceProviderId !== provider.id || !sourceModelId || sourceModelId === m.id) {
                      return;
                    }

                    const sourceIdx = models.findIndex((item) => item.id === sourceModelId);
                    const targetIdx = models.findIndex((item) => item.id === m.id);
                    if (sourceIdx === -1 || targetIdx === -1) return;

                    const next = [...models];
                    const [moved] = next.splice(sourceIdx, 1);
                    if (!moved) return;
                    next.splice(targetIdx, 0, moved);
                    onReorderModels?.(provider.id, next.map((item) => item.id));
                  }}
                  onDragEndModel={() => {
                    setDraggingModelId(null);
                    setDragOverModelId(null);
                  }}
                  onMoveModelUp={() => handleMoveModel(m.id, 'up')}
                  onMoveModelDown={() => handleMoveModel(m.id, 'down')}
                  onSave={(patch) => onSetModelLimit(m.id, patch)}
                  onTest={() => onTestModel(m.id)}
                  onPlayTestAudio={
                    rowTestResult && rowTestResult !== 'testing' && rowTestResult.audioBase64
                      ? () => onPlayTestAudio?.(m.id, rowTestResult)
                      : undefined
                  }
                  onStopTestAudio={onStopTestAudio}
                  onRemove={() => onRemoveModel(m.id)}
                  onError={onError}
                />
              );
            })}

            <div className="planner-inline" style={{ marginTop: 10 }}>
              <input
                type="text"
                placeholder={kindDefaults.modelIdPlaceholder}
                value={newModelId}
                onChange={(e) => {
                  const nextVal = e.target.value;
                  setNewModelId(nextVal);
                  if (selectedDiscovered && selectedDiscovered.id !== nextVal.trim()) {
                    setSelectedDiscovered(null);
                  }
                  if (isAudioProvider) {
                    const inferred = inferAudioRoleFromModelId(nextVal);
                    if (inferred) setNewModelAudioRole(inferred);
                  }
                  setSuggestionsOpen(true);
                }}
                onFocus={() => setSuggestionsOpen(true)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') addModel();
                }}
              />
              <input
                ref={newModelLabelInputRef}
                type="text"
                placeholder="Label, e.g. Fast"
                value={newModelLabel}
                onChange={(e) => setNewModelLabel(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') addModel();
                }}
              />
              {isAudioProvider ? (
                <select
                  className="planner-audio-role-select"
                  aria-label="Audio capability"
                  value={newModelAudioRole}
                  disabled={busy}
                  onChange={(e) => setNewModelAudioRole(e.target.value as AudioModelRole)}
                >
                  <option value="stt">STT (Speech-to-Text)</option>
                  <option value="tts">TTS (Text-to-Speech)</option>
                  <option value="both">STT + TTS</option>
                </select>
              ) : isImageProviderKind(provider.kind) ? null : (
                <label
                  className="planner-inline-checkbox"
                  title="Allow configuring reasoning effort for this model"
                >
                  <input
                    type="checkbox"
                    checked={newModelSupportsEffort}
                    onChange={(e) => setNewModelSupportsEffort(e.target.checked)}
                  />
                  <span>Reasoning effort</span>
                </label>
              )}
              <button type="button" className="planner-btn" disabled={busy} onClick={addModel}>
                <Icon name="plus" size={14} /> Add
              </button>
            </div>

            {selectedDiscovered && (
              <p className="planner-row-meta" style={{ marginTop: 6 }}>
                Pre-filled from discovery:
                {selectedDiscovered.capabilities && selectedDiscovered.capabilities.length > 0
                  ? ` ${selectedDiscovered.capabilities.map((c) => CAPABILITY_LABELS[c]).join(', ')}`
                  : ''}
                {!isSinglePurpose && selectedDiscovered.contextWindow
                  ? ` · ${selectedDiscovered.contextWindow.toLocaleString()} ctx`
                  : ''}
                {!isSinglePurpose && selectedDiscovered.maxOutputTokens
                  ? ` · ${selectedDiscovered.maxOutputTokens.toLocaleString()} max out`
                  : ''}
                {selectedDiscovered.sampleRateHz
                  ? ` · ${selectedDiscovered.sampleRateHz.toLocaleString()} Hz`
                  : ''}
                {selectedDiscovered.sttStreamingMode
                  ? ` · ${STT_STREAMING_MODE_LABELS[selectedDiscovered.sttStreamingMode]}`
                  : ''}
                {selectedDiscovered.sttHasPunctuation === false ? ' · No punctuation' : ''}
                {selectedDiscovered.sttMultilingual === true ? ' · Multilingual' : ''}
              </p>
            )}

            {modelSuggestions.length > 0 && (
              <div className="planner-suggestions" role="listbox" aria-label="Matching models">
                {modelSuggestions.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    role="option"
                    aria-selected={false}
                    className="planner-suggestion"
                    disabled={busy}
                    onClick={() => selectDiscoveredModel(item)}
                  >
                    <span>{item.id}</span>
                    {((item.capabilities && item.capabilities.length > 0) ||
                      item.sttStreamingMode) && (
                      <span className="planner-model-caps">
                        {item.capabilities?.map((cap) => (
                          <span key={cap} className="planner-cap-badge" data-capability={cap}>
                            {CAPABILITY_LABELS[cap]}
                          </span>
                        ))}
                        {item.sttStreamingMode && (
                          <span
                            className="planner-stt-badge"
                            data-stt-transport={item.sttStreamingMode}
                          >
                            {STT_STREAMING_MODE_LABELS[item.sttStreamingMode]}
                          </span>
                        )}
                      </span>
                    )}
                  </button>
                ))}
              </div>
            )}
            {newModelId.trim().length > 0 && discoveredModels.length === 0 && (
              <p className="planner-row-meta" style={{ marginTop: 6 }}>
                Query the endpoint above to get suggestions, or type a full id and a label and press Add.
              </p>
            )}
          </div>
        )}
      </div>
        </div>
      )}
    </div>
  );
}

export interface PlannerModelRowProps {
  model: PlannerModel;
  providerKind?: PlannerProviderKind;
  isCodexOAuth?: boolean;
  busy: boolean;
  testingAll?: boolean;
  testResult?: TestPlannerModelResponse | 'testing';
  playingAudio?: boolean;
  initialEditing?: boolean;
  isDragging?: boolean;
  isDragOver?: boolean;
  onDragStartModel?: (e: React.DragEvent) => void;
  onDragOverModel?: (e: React.DragEvent) => void;
  onDragLeaveModel?: (e: React.DragEvent) => void;
  onDropModel?: (e: React.DragEvent) => void;
  onDragEndModel?: (e: React.DragEvent) => void;
  onMoveModelUp?: () => void;
  onMoveModelDown?: () => void;
  onSave: (patch: UpdatePlannerModelRequest) => void;
  onTest: () => void;
  onPlayTestAudio?: () => void;
  onStopTestAudio?: () => void;
  onRemove: () => void;
  onError?: (message: string | null) => void;
}

/**
 * PA-152 / PA-307: compact one-line model row showing the model display name,
 * model id, capability badges, inline test status (with audio playback for TTS
 * results), and Edit / Test / Remove actions. Clicking Edit expands a detail
 * form tailored to the owning provider kind.
 */
export function PlannerModelRow({
  model,
  providerKind,
  isCodexOAuth = false,
  busy,
  testingAll = false,
  testResult,
  playingAudio = false,
  initialEditing = false,
  isDragging = false,
  isDragOver = false,
  onDragStartModel,
  onDragOverModel,
  onDragLeaveModel,
  onDropModel,
  onDragEndModel,
  onMoveModelUp,
  onMoveModelDown,
  onSave,
  onTest,
  onPlayTestAudio,
  onStopTestAudio,
  onRemove,
  onError,
}: PlannerModelRowProps): JSX.Element {
  const rowRef = useRef<HTMLDivElement | null>(null);
  const isSinglePurpose = isSinglePurposeProviderKind(providerKind);
  const isAudioProvider = isAudioProviderKind(providerKind);
  const [editing, setEditing] = useState(initialEditing);
  const [labelDraft, setLabelDraft] = useState(model.label);
  const [supportsEffortDraft, setSupportsEffortDraft] = useState(model.supportsEffort !== false);
  const [contextWindowDraft, setContextWindowDraft] = useState(
    model.contextWindow != null ? String(model.contextWindow) : '',
  );
  const [maxOutputTokensDraft, setMaxOutputTokensDraft] = useState(
    model.maxOutputTokens != null ? String(model.maxOutputTokens) : '',
  );
  const [promptCachingDraft, setPromptCachingDraft] = useState<'auto' | 'on' | 'off'>(
    model.promptCaching == null ? 'auto' : model.promptCaching ? 'on' : 'off',
  );
  const [supportsImagesDraft, setSupportsImagesDraft] = useState<'auto' | 'on' | 'off'>(
    model.supportsImages == null ? 'auto' : model.supportsImages ? 'on' : 'off',
  );
  const [supportsPdfDraft, setSupportsPdfDraft] = useState<'on' | 'off'>(
    model.supportsPdf === true ? 'on' : 'off',
  );
  const [inputPriceDraft, setInputPriceDraft] = useState(
    model.inputPricePerMTok != null ? String(model.inputPricePerMTok) : '',
  );
  const [outputPriceDraft, setOutputPriceDraft] = useState(
    model.outputPricePerMTok != null ? String(model.outputPricePerMTok) : '',
  );
  const [cacheReadPriceDraft, setCacheReadPriceDraft] = useState(
    model.cacheReadPricePerMTok != null ? String(model.cacheReadPricePerMTok) : '',
  );
  const [cacheWritePriceDraft, setCacheWritePriceDraft] = useState(
    model.cacheWritePricePerMTok != null ? String(model.cacheWritePricePerMTok) : '',
  );
  const [sampleRateDraft, setSampleRateDraft] = useState(
    model.sampleRateHz != null ? String(model.sampleRateHz) : '',
  );
  const [sttStreamingModeDraft, setSttStreamingModeDraft] = useState<SttStreamingMode>(() =>
    effectiveSttStreamingMode(model.sttStreamingMode),
  );
  const [capabilitiesDraft, setCapabilitiesDraft] = useState<PlannerModelCapability[]>(() => [
    ...effectivePlannerModelCapabilities(model.capabilities),
  ]);

  const resetDrafts = useCallback(() => {
    setLabelDraft(model.label);
    setSupportsEffortDraft(model.supportsEffort !== false);
    setContextWindowDraft(model.contextWindow != null ? String(model.contextWindow) : '');
    setMaxOutputTokensDraft(model.maxOutputTokens != null ? String(model.maxOutputTokens) : '');
    setPromptCachingDraft(model.promptCaching == null ? 'auto' : model.promptCaching ? 'on' : 'off');
    setSupportsImagesDraft(model.supportsImages == null ? 'auto' : model.supportsImages ? 'on' : 'off');
    setSupportsPdfDraft(model.supportsPdf === true ? 'on' : 'off');
    setInputPriceDraft(model.inputPricePerMTok != null ? String(model.inputPricePerMTok) : '');
    setOutputPriceDraft(model.outputPricePerMTok != null ? String(model.outputPricePerMTok) : '');
    setCacheReadPriceDraft(model.cacheReadPricePerMTok != null ? String(model.cacheReadPricePerMTok) : '');
    setCacheWritePriceDraft(model.cacheWritePricePerMTok != null ? String(model.cacheWritePricePerMTok) : '');
    setSampleRateDraft(model.sampleRateHz != null ? String(model.sampleRateHz) : '');
    setSttStreamingModeDraft(effectiveSttStreamingMode(model.sttStreamingMode));
    setCapabilitiesDraft([...effectivePlannerModelCapabilities(model.capabilities)]);
  }, [model]);

  useEffect(() => {
    if (!editing) {
      resetDrafts();
    }
  }, [editing, resetDrafts]);

  const openEdit = (): void => {
    resetDrafts();
    setEditing(true);
  };

  const cancelEdit = (): void => {
    resetDrafts();
    setEditing(false);
  };

  const saveEdit = (): void => {
    const trimmedLabel = labelDraft.trim();
    if (!trimmedLabel || trimmedLabel.length > 128) {
      onError?.('Model name must be between 1 and 128 characters.');
      return;
    }

    const parseTokenLimit = (
      raw: string,
      fieldName: string,
    ): { ok: true; value: number | null } | { ok: false; error: string } => {
      const trimmed = raw.trim();
      if (!trimmed) return { ok: true, value: null };
      const parsed = Number(trimmed);
      if (!Number.isInteger(parsed) || parsed < 1024 || parsed > 10_000_000) {
        return {
          ok: false,
          error: `${fieldName} must be an integer between 1024 and 10,000,000.`,
        };
      }
      return { ok: true, value: parsed };
    };

    const parsePrice = (
      raw: string,
      fieldName: string,
    ): { ok: true; value: number | null } | { ok: false; error: string } => {
      const trimmed = raw.trim();
      if (!trimmed) return { ok: true, value: null };
      const parsed = Number(trimmed);
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 10_000) {
        return {
          ok: false,
          error: `${fieldName} must be between 0 and 10,000.`,
        };
      }
      return { ok: true, value: parsed };
    };

    const showSampleRate =
      isAudioProvider || capabilitiesDraft.includes('stt') || capabilitiesDraft.includes('tts');
    let sampleRateValue: number | null | undefined = undefined;
    if (showSampleRate) {
      const trimmedRate = sampleRateDraft.trim();
      if (!trimmedRate) {
        sampleRateValue = null;
      } else {
        const parsedRate = Number(trimmedRate);
        if (!Number.isInteger(parsedRate) || parsedRate < 8000 || parsedRate > 384_000) {
          onError?.('Sample rate must be an integer between 8000 and 384,000 Hz.');
          return;
        }
        sampleRateValue = parsedRate;
      }
    }

    const hasSttDraft = capabilitiesDraft.includes('stt');

    if (isSinglePurpose) {
      onError?.(null);
      setEditing(false);
      onSave(
        buildSttAwareModelPatch(
          {
            label: trimmedLabel,
            supportsEffort: false,
            capabilities: PLANNER_MODEL_CAPABILITIES.filter((cap) => capabilitiesDraft.includes(cap)),
            ...(sampleRateValue !== undefined ? { sampleRateHz: sampleRateValue } : {}),
          },
          hasSttDraft ? sttStreamingModeDraft : undefined,
        ),
      );
      return;
    }

    const ctxRes = parseTokenLimit(contextWindowDraft, 'Context window');
    if (!ctxRes.ok) {
      onError?.(ctxRes.error);
      return;
    }
    const maxOutRes = isCodexOAuth
      ? { ok: true as const, value: model.maxOutputTokens ?? null }
      : parseTokenLimit(maxOutputTokensDraft, 'Max output tokens');
    if (!maxOutRes.ok) {
      onError?.(maxOutRes.error);
      return;
    }
    const inPriceRes = parsePrice(inputPriceDraft, 'Input price');
    if (!inPriceRes.ok) {
      onError?.(inPriceRes.error);
      return;
    }
    const outPriceRes = parsePrice(outputPriceDraft, 'Output price');
    if (!outPriceRes.ok) {
      onError?.(outPriceRes.error);
      return;
    }
    const cacheReadRes = parsePrice(cacheReadPriceDraft, 'Cache read price');
    if (!cacheReadRes.ok) {
      onError?.(cacheReadRes.error);
      return;
    }
    const cacheWriteRes = parsePrice(cacheWritePriceDraft, 'Cache write price');
    if (!cacheWriteRes.ok) {
      onError?.(cacheWriteRes.error);
      return;
    }

    onError?.(null);
    setEditing(false);
    onSave(
      buildSttAwareModelPatch(
        {
          label: trimmedLabel,
          supportsEffort: supportsEffortDraft,
          contextWindow: ctxRes.value,
          ...(!isCodexOAuth ? { maxOutputTokens: maxOutRes.value } : {}),
          promptCaching: promptCachingDraft === 'auto' ? null : promptCachingDraft === 'on',
          supportsImages: supportsImagesDraft === 'auto' ? null : supportsImagesDraft === 'on',
          supportsPdf: supportsPdfDraft === 'on' ? true : model.supportsPdf == null ? null : false,
          inputPricePerMTok: inPriceRes.value,
          outputPricePerMTok: outPriceRes.value,
          cacheReadPricePerMTok: cacheReadRes.value,
          cacheWritePricePerMTok: cacheWriteRes.value,
          capabilities: PLANNER_MODEL_CAPABILITIES.filter((cap) => capabilitiesDraft.includes(cap)),
          ...(sampleRateValue !== undefined ? { sampleRateHz: sampleRateValue } : {}),
        },
        hasSttDraft ? sttStreamingModeDraft : undefined,
      ),
    );
  };

  const effectiveCapabilities = effectivePlannerModelCapabilities(model.capabilities);
  const hasSttCapability = effectiveCapabilities.includes('stt');
  const effectiveSttMode = effectiveSttStreamingMode(model.sttStreamingMode);

  return (
    <div
      ref={rowRef}
      className={`planner-model-item${isDragging ? ' is-dragging' : ''}${isDragOver ? ' drag-over' : ''}`}
      data-model-id={model.id}
      onDragOver={onDragOverModel}
      onDragLeave={onDragLeaveModel}
      onDrop={onDropModel}
    >
      <div className="planner-model-row">
        <span className="planner-model-summary">
          <span
            className="planner-drag-handle"
            role="button"
            tabIndex={0}
            aria-label={`Drag to reorder model ${model.label}`}
            title="Drag to reorder"
            draggable={!busy}
            onDragStart={(e) => {
              if (rowRef.current && e.dataTransfer.setDragImage) {
                e.dataTransfer.setDragImage(rowRef.current, 20, 20);
              }
              onDragStartModel?.(e);
            }}
            onDragEnd={onDragEndModel}
            onKeyDown={(e) => {
              if (e.key === 'ArrowUp') {
                e.preventDefault();
                onMoveModelUp?.();
              } else if (e.key === 'ArrowDown') {
                e.preventDefault();
                onMoveModelDown?.();
              }
            }}
          >
            <Icon name="grip" size={14} />
          </span>
          <span className="planner-model-name">{model.label}</span>{' '}
          <span className="planner-row-meta">({model.modelId})</span>
          {effectiveCapabilities.length > 0 && (
            <span className="planner-model-caps">
              {effectiveCapabilities.map((cap) => (
                <span key={cap} className="planner-cap-badge" data-capability={cap}>
                  {CAPABILITY_LABELS[cap]}
                </span>
              ))}
            </span>
          )}
          {hasSttCapability && (
            <span className="planner-stt-meta-badges" data-testid={`stt-meta-badges-${model.id}`}>
              <span
                className="planner-stt-badge"
                data-stt-transport={effectiveSttMode}
                data-testid={`stt-transport-badge-${model.id}`}
              >
                {STT_STREAMING_MODE_LABELS[effectiveSttMode]}
              </span>
              {model.sttHasPunctuation === false && (
                <span
                  className="planner-stt-badge planner-stt-badge--hint"
                  data-stt-hint="no-punctuation"
                >
                  No punctuation
                </span>
              )}
              {model.sttMultilingual === true && (
                <span
                  className="planner-stt-badge planner-stt-badge--hint"
                  data-stt-hint="multilingual"
                >
                  Multilingual
                </span>
              )}
            </span>
          )}
          {testResult === 'testing' && <span className="planner-row-meta"> — testing…</span>}
          {testResult && testResult !== 'testing' && (
            <>
              <span className={testResult.ok ? 'planner-test-ok' : 'planner-test-fail'}>
                {' '}
                — {testResult.ok ? `OK (${testResult.latencyMs}ms)` : 'Failed'}: {testResult.message}
              </span>
              {testResult.grpcReachable !== undefined && (
                <span
                  className={testResult.grpcReachable ? 'planner-test-ok' : 'planner-test-fail'}
                  data-testid={`stt-grpc-probe-${model.id}`}
                >
                  {' '}
                  · {testResult.grpcMessage ?? (testResult.grpcReachable ? 'gRPC reachable' : 'gRPC unreachable')}
                </span>
              )}
              {testResult.ok && testResult.audioBase64 && (
                <button
                  type="button"
                  className={`planner-tts-play-btn${playingAudio ? ' active' : ''}`}
                  data-testid={`play-tts-audio-${model.id}`}
                  aria-label={
                    playingAudio
                      ? `Stop audio preview for ${model.label}`
                      : `Play audio preview for ${model.label}`
                  }
                  onClick={() => (playingAudio ? onStopTestAudio?.() : onPlayTestAudio?.())}
                >
                  <Icon name={playingAudio ? 'stop' : 'play'} size={12} />
                  <span>{playingAudio ? 'Stop' : 'Play audio'}</span>
                </button>
              )}
            </>
          )}
        </span>
        <div className="planner-row-actions">
          <button
            type="button"
            className={`planner-btn${editing ? ' active' : ''}`}
            disabled={busy}
            onClick={() => (editing ? cancelEdit() : openEdit())}
            aria-expanded={editing}
            aria-label={`Edit ${model.label}`}
            title={`Edit ${model.label}`}
          >
            <Icon name="edit" size={14} /> Edit
          </button>
          <button
            type="button"
            className="planner-btn"
            disabled={testResult === 'testing' || testingAll}
            onClick={onTest}
          >
            Test
          </button>
          <button
            type="button"
            className="planner-btn danger"
            disabled={busy}
            onClick={onRemove}
            aria-label={`Remove ${model.label}`}
            title={`Remove ${model.label}`}
          >
            <Icon name="trash" size={14} />
          </button>
        </div>
      </div>

      {editing && (
        <div className="planner-model-detail" role="region" aria-label={`Edit ${model.label} details`}>
          <div className="planner-model-detail-grid">
            <label className="planner-model-limit">
              <span>Name</span>
              <input
                type="text"
                className="planner-model-name-input"
                aria-label={`Model name for ${model.modelId}`}
                value={labelDraft}
                maxLength={128}
                disabled={busy}
                onChange={(e) => setLabelDraft(e.target.value)}
              />
            </label>
            {!isSinglePurpose && (
              <>
                <label
                  className="planner-inline-checkbox"
                  title="Allow configuring reasoning effort for this model"
                >
                  <input
                    type="checkbox"
                    checked={supportsEffortDraft}
                    disabled={busy}
                    onChange={(e) => setSupportsEffortDraft(e.target.checked)}
                  />
                  <span>Reasoning effort</span>
                </label>
                <label
                  className="planner-model-limit"
                  title="Context window in tokens. Empty = worked out from the model name (128k if unknown)."
                >
                  <span>Context</span>
                  <input
                    type="number"
                    min={1024}
                    step={1024}
                    placeholder="auto"
                    value={contextWindowDraft}
                    disabled={busy}
                    onChange={(e) => setContextWindowDraft(e.target.value)}
                  />
                </label>
                {!isCodexOAuth && (
                  <label
                    className="planner-model-limit"
                    title="Output limit in tokens, sent as max_tokens. Empty = not sent."
                  >
                    <span>Max out</span>
                    <input
                      type="number"
                      min={1024}
                      step={1024}
                      placeholder="auto"
                      value={maxOutputTokensDraft}
                      disabled={busy}
                      onChange={(e) => setMaxOutputTokensDraft(e.target.value)}
                    />
                  </label>
                )}
                <label
                  className="planner-model-limit"
                  title="Prompt caching: send Anthropic cache_control markers. Auto = on for Claude models only, since strict OpenAI-compatible servers reject the field. Cached token counts are shown whenever the provider reports them, whatever this says."
                >
                  <span>Cache</span>
                  <select
                    value={promptCachingDraft}
                    disabled={busy}
                    onChange={(e) => setPromptCachingDraft(e.target.value as 'auto' | 'on' | 'off')}
                  >
                    <option value="auto">Auto</option>
                    <option value="on">On</option>
                    <option value="off">Off</option>
                  </select>
                </label>
                <label
                  className="planner-model-limit"
                  title="Whether this model can read attached images. Auto = yes, unless it is a known text-only model. When off, each image is replaced by a short note in what the model is sent; the chat keeps the image."
                >
                  <span>Images</span>
                  <select
                    value={supportsImagesDraft}
                    disabled={busy}
                    onChange={(e) => setSupportsImagesDraft(e.target.value as 'auto' | 'on' | 'off')}
                  >
                    <option value="auto">Auto</option>
                    <option value="on">On</option>
                    <option value="off">Off</option>
                  </select>
                </label>
                <label
                  className="planner-model-limit"
                  title="Whether to send an attached PDF itself (as an OpenAI file part) beside its extracted text. Off by default: most OpenAI-compatible servers reject PDF input. If the server refuses one, the turn continues with the text only."
                >
                  <span>PDFs</span>
                  <select
                    value={supportsPdfDraft}
                    disabled={busy}
                    onChange={(e) => setSupportsPdfDraft(e.target.value as 'on' | 'off')}
                  >
                    <option value="on">On</option>
                    <option value="off">Off</option>
                  </select>
                </label>
              </>
            )}
            {(isAudioProvider ||
              capabilitiesDraft.includes('stt') ||
              capabilitiesDraft.includes('tts')) && (
              <label
                className="planner-model-limit"
                title="Optional audio sample rate in Hz (e.g. 24000 for Kokoro/OpenAI PCM, 22050 for Piper)."
              >
                <span>Sample rate (Hz)</span>
                <input
                  type="number"
                  min={8000}
                  max={384000}
                  step={50}
                  placeholder="auto"
                  aria-label={`Sample rate in Hz for ${model.modelId}`}
                  value={sampleRateDraft}
                  disabled={busy}
                  onChange={(e) => setSampleRateDraft(e.target.value)}
                />
              </label>
            )}
            {capabilitiesDraft.includes('stt') && (
              <label
                className="planner-model-limit"
                title="Transport used for speech-to-text: Batch HTTP (/v1/audio/transcriptions), live-stt gRPC streaming, or OpenAI-compatible Realtime WebSocket (/v1/realtime)."
              >
                <span>STT transport</span>
                <select
                  aria-label={`STT transport for ${model.modelId}`}
                  data-testid={`stt-transport-select-${model.id}`}
                  value={sttStreamingModeDraft}
                  disabled={busy}
                  onChange={(e) => setSttStreamingModeDraft(e.target.value as SttStreamingMode)}
                >
                  <option value="batch">Batch</option>
                  <option value="live_stt_grpc">Streaming (gRPC)</option>
                  <option value="openai_realtime">Realtime (WS)</option>
                </select>
              </label>
            )}
          </div>

          <div
            className="planner-model-capabilities-row"
            role="group"
            aria-label={`Capabilities for ${model.modelId}`}
          >
            <span className="planner-row-meta">Capabilities:</span>
            {PLANNER_MODEL_CAPABILITIES.map((cap) => (
              <label key={cap} className="planner-inline-checkbox">
                <input
                  type="checkbox"
                  checked={capabilitiesDraft.includes(cap)}
                  disabled={busy}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    setCapabilitiesDraft((prev) =>
                      checked
                        ? prev.includes(cap)
                          ? prev
                          : [...prev, cap]
                        : prev.filter((c) => c !== cap),
                    );
                  }}
                />
                <span>{CAPABILITY_LABELS[cap]}</span>
              </label>
            ))}
          </div>

          {!isSinglePurpose && (
            <div
              className="planner-model-prices"
              title="USD per million tokens, used to show each turn's cost. Optional — with no input and output price a turn shows no cost. An empty cache price is charged at the input price. A cost the provider reports itself is used instead."
            >
              <label className="planner-model-limit">
                <span>$ in</span>
                <input
                  type="number"
                  min={0}
                  step="any"
                  placeholder="—"
                  value={inputPriceDraft}
                  disabled={busy}
                  onChange={(e) => setInputPriceDraft(e.target.value)}
                />
              </label>
              <label className="planner-model-limit">
                <span>out</span>
                <input
                  type="number"
                  min={0}
                  step="any"
                  placeholder="—"
                  value={outputPriceDraft}
                  disabled={busy}
                  onChange={(e) => setOutputPriceDraft(e.target.value)}
                />
              </label>
              <label className="planner-model-limit">
                <span>cache read</span>
                <input
                  type="number"
                  min={0}
                  step="any"
                  placeholder="—"
                  value={cacheReadPriceDraft}
                  disabled={busy}
                  onChange={(e) => setCacheReadPriceDraft(e.target.value)}
                />
              </label>
              <label className="planner-model-limit">
                <span>cache write</span>
                <input
                  type="number"
                  min={0}
                  step="any"
                  placeholder="—"
                  value={cacheWritePriceDraft}
                  disabled={busy}
                  onChange={(e) => setCacheWritePriceDraft(e.target.value)}
                />
              </label>
              <span className="planner-row-meta">per 1M tokens</span>
            </div>
          )}

          <div className="planner-inline planner-model-detail-actions">
            <button
              type="button"
              className="planner-btn"
              disabled={busy || !labelDraft.trim()}
              onClick={saveEdit}
            >
              Save
            </button>
            <button type="button" className="planner-btn" disabled={busy} onClick={cancelEdit}>
              Cancel
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * PA-316: Builds the validated `PATCH /api/planner/providers/:id` payload from
 * the provider editor inputs, including `grpcUrl` normalization for `live-stt`.
 */
export function buildPlannerProviderSavePatch(input: {
  kind: PlannerProviderKind;
  label: string;
  baseUrl: string;
  grpcUrl?: string;
  apiKey?: string;
  setupToken?: string;
  endpoints?: PlannerProviderEndpoint[];
}):
  | {
      ok: true;
      patch: {
        label: string;
        baseUrl?: string;
        grpcUrl?: string | null;
        apiKey?: string;
        endpoints?: PlannerProviderEndpoint[];
        setupToken?: string;
      };
    }
  | { ok: false; error: string } {
  const isSubscriptionOAuth = isSubscriptionProviderKind(input.kind);
  const isFixedEndpoint = isFixedEndpointProviderKind(input.kind);
  const trimmedLabel = input.label.trim();
  const trimmedBaseUrl = input.baseUrl.trim();
  const trimmedKey = (input.apiKey ?? '').trim();
  const trimmedSetupToken = (input.setupToken ?? '').trim();
  if (!trimmedLabel || (!isSubscriptionOAuth && !trimmedBaseUrl)) {
    return {
      ok: false,
      error: isSubscriptionOAuth
        ? 'Provider label is required.'
        : 'Provider label and base URL are required.',
    };
  }
  const endpoints = input.endpoints ?? [];
  return {
    ok: true,
    patch: {
      label: trimmedLabel,
      ...(trimmedBaseUrl.length > 0 ? { baseUrl: trimmedBaseUrl } : {}),
      ...(input.kind === 'live-stt' ? { grpcUrl: (input.grpcUrl ?? '').trim() || null } : {}),
      ...(!isSubscriptionOAuth && trimmedKey.length > 0 ? { apiKey: trimmedKey } : {}),
      ...(!isSubscriptionOAuth && !isFixedEndpoint && endpoints.length > 0 ? { endpoints } : {}),
      ...(input.kind === 'claude-oauth' && trimmedSetupToken.length > 0
        ? { setupToken: trimmedSetupToken }
        : {}),
    },
  };
}

/**
 * PA-316: Attaches `sttStreamingMode` to a model update payload when the edited
 * model carries the `stt` capability.
 */
export function buildSttAwareModelPatch(
  base: UpdatePlannerModelRequest,
  sttStreamingMode?: SttStreamingMode,
): UpdatePlannerModelRequest {
  return sttStreamingMode !== undefined ? { ...base, sttStreamingMode } : base;
}

/**
 * PA-316 / PA-319: Normalizes Note dictation Settings PATCH payloads (`''` -> `null` for
 * `noteDictationSttModelId` so it inherits `voiceSttModelId`; trimmed string for
 * `noteDictationLanguage` where `''` means auto-detect; explicit `'off' | 'on-stop' | 'live'`
 * for `noteDictationCleanupMode`).
 */
export function buildNoteDictationSettingsPatch(input: {
  modelId?: string;
  language?: string;
  cleanupMode?: NoteDictationCleanupMode;
}): {
  noteDictationSttModelId?: string | null;
  noteDictationLanguage?: string;
  noteDictationCleanupMode?: NoteDictationCleanupMode;
} {
  return {
    ...(input.modelId !== undefined
      ? { noteDictationSttModelId: input.modelId.trim() || null }
      : {}),
    ...(input.language !== undefined ? { noteDictationLanguage: input.language.trim() } : {}),
    ...(input.cleanupMode !== undefined ? { noteDictationCleanupMode: input.cleanupMode } : {}),
  };
}

/**
 * PA-129: type-ahead matches for whatever is typed in the model-id field.
 * Selecting a suggestion fills the model-id input (and closes the list via
 * `suggestionsOpen = false`) so the user can enter a friendly label before
 * clicking Add, instead of immediately creating the model with `label = id`.
 */
export function computeModelSuggestions(
  discoveredIds: readonly string[],
  configuredModelIds: ReadonlySet<string>,
  typedInput: string,
  suggestionsOpen = true,
): string[] {
  if (!suggestionsOpen) return [];
  const typedModelId = typedInput.trim().toLowerCase();
  if (typedModelId.length === 0) return [];
  return discoveredIds
    .filter((id) => !configuredModelIds.has(id) && id.toLowerCase().includes(typedModelId))
    .slice(0, 12);
}

/**
 * PA-253: Enriched type-ahead matches carrying discovered capability tags and
 * token limits alongside each model id.
 */
export function computeDiscoveredModelSuggestions(
  discoveredModels: readonly DiscoveredPlannerModel[],
  configuredModelIds: ReadonlySet<string>,
  typedInput: string,
  suggestionsOpen = true,
): DiscoveredPlannerModel[] {
  if (!suggestionsOpen) return [];
  const typedModelId = typedInput.trim().toLowerCase();
  if (typedModelId.length === 0) return [];
  return discoveredModels
    .filter(
      (m) =>
        !configuredModelIds.has(m.id) &&
        (m.id.toLowerCase().includes(typedModelId) ||
          (m.displayName?.toLowerCase().includes(typedModelId) ?? false)),
    )
    .slice(0, 12);
}

/**
 * PA-129: a model row's display label, with an inline edit toggle so a typo
 * or nickname tweak does not require deleting and re-creating the model.
 */
export function ModelLabelEditor({
  label,
  modelId,
  disabled,
  initialEditing = false,
  onSave,
}: {
  label: string;
  modelId: string;
  disabled: boolean;
  initialEditing?: boolean;
  onSave: (label: string) => void;
}): JSX.Element {
  const [editing, setEditing] = useState(initialEditing);
  const [text, setText] = useState(label);

  useEffect(() => {
    if (!editing) {
      setText(label);
    }
  }, [label, editing]);

  const startEditing = (): void => {
    setText(label);
    setEditing(true);
  };

  const commit = (): void => {
    setEditing(false);
    const trimmed = text.trim();
    if (!trimmed || trimmed.length > 128 || trimmed === label) {
      setText(label);
      return;
    }
    onSave(trimmed);
  };

  const cancel = (): void => {
    setText(label);
    setEditing(false);
  };

  if (editing) {
    return (
      <input
        type="text"
        autoFocus
        className="planner-model-label-input"
        aria-label={`Edit label for ${modelId}`}
        value={text}
        maxLength={128}
        disabled={disabled}
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            (e.target as HTMLInputElement).blur();
          }
          if (e.key === 'Escape') {
            e.preventDefault();
            cancel();
          }
        }}
      />
    );
  }

  return (
    <>
      <span>{label}</span>
      <button
        type="button"
        className="planner-model-label-edit"
        disabled={disabled}
        onClick={startEditing}
        aria-label={`Edit label for ${label}`}
        title="Edit label"
      >
        <Icon name="edit" size={13} />
      </button>
    </>
  );
}

/**
 * PA-244: picks the freshest measured latency for the autocomplete model card —
 * an in-page Test result takes precedence over the persisted value from the
 * server (`Test` button or prompt-box focus warm-up).
 */
export function resolveAutocompleteModelLatencyMs(
  autocompleteModelId: string | null,
  persistedLatencyMs: number | null | undefined,
  testResults: Record<string, 'testing' | TestPlannerModelResponse>,
): number | null {
  if (!autocompleteModelId) return null;
  const recent = testResults[autocompleteModelId];
  if (recent && recent !== 'testing' && recent.ok) {
    return recent.latencyMs;
  }
  return typeof persistedLatencyMs === 'number' && Number.isFinite(persistedLatencyMs)
    ? persistedLatencyMs
    : null;
}

/**
 * PA-244 / PA-247: privacy disclosure for the configured autocomplete model —
 * names the provider and its base URL and states explicitly what context is
 * sent there for `basic` vs `rich` mode.
 */
export function autocompleteModelDisclosure(
  autocompleteModelId: string | null,
  models: PlannerModel[] | null,
  providers: PlannerProvider[] | null,
  contextLevel: AutocompleteContextLevel = 'basic',
): string | null {
  if (!autocompleteModelId) return null;
  const model = models?.find((m) => m.id === autocompleteModelId);
  if (!model) {
    return 'This model is no longer in the catalog, so prompt autocomplete uses local history and prediction only.';
  }
  const provider = providers?.find((p) => p.id === model.providerId);
  const target = provider
    ? `${provider.label}${provider.baseUrl ? ` (${provider.baseUrl})` : ''}`
    : 'this provider';
  if (contextLevel === 'rich') {
    return `Rich context sends file names (project vocabulary and files touched in the last turn), git branches, Jira keys, frequent and recent prompts, this chat's last two user prompts, the last assistant reply, and your current draft to ${target} for inline completion. Raw tool output, attachments, and note content are never sent.`;
  }
  return `Drafts and recent prompt context are sent to ${target} for inline completion.`;
}

/**
 * PA-245: Human-readable status line showing the active autocomplete wire mode
 * and why it was chosen (e.g. "Using: Chat. This endpoint converts plain
 * completions to chat.").
 */
export function autocompleteModeSummary(opts: {
  autocompleteModelId: string | null;
  requestType: AutocompleteRequestType;
  effectiveMode: AutocompleteEffectiveMode | null;
  detectionReason: AutocompleteDetectionReason | null;
  probing?: boolean;
  isGeminiProvider?: boolean;
}): string | null {
  if (!opts.autocompleteModelId) return null;
  if (opts.effectiveMode === 'gemini' || opts.isGeminiProvider) {
    return 'Using: Gemini generateContent.';
  }
  if (opts.probing && opts.requestType === 'auto') {
    return 'Detecting request type…';
  }
  if (opts.requestType === 'completions') {
    return 'Using: Plain completion. Selected manually (no fallback to chat).';
  }
  if (opts.requestType === 'chat') {
    return 'Using: Chat. Selected manually.';
  }
  if (opts.effectiveMode === 'completions') {
    return 'Using: Plain completion. This endpoint supports direct text completions.';
  }
  if (opts.effectiveMode === 'chat') {
    if (opts.detectionReason === 'unsupported_endpoint') {
      return 'Using: Chat. This endpoint does not support plain completions.';
    }
    if (opts.detectionReason === 'unrecognized_response') {
      return 'Using: Chat. This endpoint answered a plain completion in a format PocketAgent does not recognise. If this is llama.cpp, the provider base URL probably needs a /v1 suffix.';
    }
    if (opts.detectionReason === 'rewritten_to_chat' || opts.detectionReason === 'assistant_reply') {
      return 'Using: Chat. This endpoint converts plain completions to chat.';
    }
    return 'Using: Chat.';
  }
  return 'Using: Auto (not yet detected — probes on selection or prompt focus).';
}

/** PA-246: Human-readable primary/secondary labels for one stats table row. */
export function autocompleteSourceLabel(row: AutocompleteStatsRow): {
  primary: string;
  secondary: string | null;
} {
  switch (row.source) {
    case 'suggestion':
      return { primary: 'Agent suggestion', secondary: null };
    case 'history':
      return { primary: 'History', secondary: null };
    case 'ngram':
      return { primary: 'N-gram', secondary: null };
    case 'vocabulary':
      return { primary: 'Vocabulary', secondary: null };
    case 'dictionary':
      return { primary: 'Dictionary', secondary: null };
    case 'model': {
      const primary =
        row.modelLabel ??
        (row.modelId ? `Deleted model (${row.modelId.slice(0, 8)})` : 'Model (unconfigured)');
      const wireLabel =
        row.wireMode === 'completions'
          ? 'Plain'
          : row.wireMode === 'chat-completions'
            ? 'Chat'
            : row.wireMode === 'gemini'
              ? 'Gemini'
              : null;
      const parts = [row.providerLabel, wireLabel, row.contextLevel].filter(
        (v): v is string => Boolean(v),
      );
      return { primary, secondary: parts.length > 0 ? parts.join(' · ') : null };
    }
  }
}

export function formatMetricPercent(rate: number | null): string {
  if (rate === null || !Number.isFinite(rate)) return '—';
  return `${Math.round(rate * 100)}%`;
}

export function formatRequestEmptyErrorRate(req: AutocompleteStatsRow['requests']): string {
  if (req.total === 0 || (req.emptyRate === null && req.errorRate === null)) return '—';
  return `${formatMetricPercent(req.emptyRate)} / ${formatMetricPercent(req.errorRate)}`;
}

export function formatLatencyP50P95(p50: number | null, p95: number | null): string {
  if (p50 === null || p95 === null) return '—';
  return `${p50} / ${p95} ms`;
}

/** PA-308: Formats a non-negative token count compactly (e.g. `142k`, `3.8k`, `1.2M`). */
export function formatCompactTokenCount(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return '0';
  if (count < 1_000) return String(Math.round(count));
  if (count < 10_000) {
    const k = count / 1_000;
    return k >= 9.95 ? '10k' : `${k.toFixed(1).replace(/\.0$/, '')}k`;
  }
  if (count < 999_500) return `${Math.round(count / 1_000)}k`;
  if (count < 10_000_000) {
    const m = count / 1_000_000;
    return m >= 9.95 ? '10M' : `${m.toFixed(1).replace(/\.0$/, '')}M`;
  }
  if (count < 999_500_000) return `${Math.round(count / 1_000_000)}M`;
  return `${(count / 1_000_000_000).toFixed(1).replace(/\.0$/, '')}B`;
}

/** PA-308: Formats an optional estimated USD cost; returns `null` when unpriced. */
export function formatEstimatedCostUsd(costUsd: number | null): string | null {
  if (costUsd === null || !Number.isFinite(costUsd) || costUsd < 0) return null;
  if (costUsd > 0 && costUsd < 0.0001) return '<$0.0001';
  return `$${costUsd.toFixed(4)}`;
}

/** PA-308: Compact `in / out` token cell; renders `—` for local sources or omitted usage. */
export function formatTokenInOut(
  promptTokens: number,
  completionTokens: number,
  usageRequests: number,
  source?: AutocompleteStatsRow['source'],
): string {
  if ((source !== undefined && source !== 'model') || usageRequests <= 0) return '—';
  return `${formatCompactTokenCount(promptTokens)} / ${formatCompactTokenCount(completionTokens)}`;
}

/** PA-308: Builds the native tooltip breakdown for the `Tokens (in / out)` column. */
export function formatTokenBreakdownTooltip(opts: {
  promptTokens: number;
  completionTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  usageRequests: number;
  warmup: number;
  estimatedCostUsd: number | null;
  source?: AutocompleteStatsRow['source'];
  partialCost?: boolean;
}): string | undefined {
  if (opts.source !== undefined && opts.source !== 'model') return undefined;
  if (opts.usageRequests <= 0) {
    if (opts.warmup > 0) {
      return `No token usage reported by upstream · Warmup/probe: ${opts.warmup.toLocaleString()}`;
    }
    return undefined;
  }
  const cacheHitPct =
    opts.promptTokens > 0
      ? Math.round((Math.min(opts.cacheReadTokens, opts.promptTokens) / opts.promptTokens) * 100)
      : 0;
  const avgIn = Math.round(opts.promptTokens / opts.usageRequests);
  const avgOut = Math.round(opts.completionTokens / opts.usageRequests);
  const cachePart =
    opts.cacheWriteTokens > 0
      ? `Cached input: ${opts.cacheReadTokens.toLocaleString()} (${cacheHitPct}% hit), cache write: ${opts.cacheWriteTokens.toLocaleString()}`
      : `Cached input: ${opts.cacheReadTokens.toLocaleString()} (${cacheHitPct}% hit)`;
  const parts = [
    `Prompt: ${opts.promptTokens.toLocaleString()}, Generated: ${opts.completionTokens.toLocaleString()}`,
    cachePart,
    `Avg/req: ${avgIn.toLocaleString()} in / ${avgOut.toLocaleString()} out (${opts.usageRequests.toLocaleString()} calls)`,
    `Warmup/probe: ${opts.warmup.toLocaleString()}`,
  ];
  const costLabel = formatEstimatedCostUsd(opts.estimatedCostUsd);
  if (costLabel !== null) {
    parts.push(`${opts.partialCost ? 'Est. cost (priced models)' : 'Est. cost'}: ${costLabel}`);
  }
  return parts.join(' · ');
}

/** PA-313: Surface filter options for the Autocomplete metrics table. */
export const AUTOCOMPLETE_SURFACE_OPTIONS: ReadonlyArray<{
  id: AutocompleteSurfaceFilter;
  label: string;
}> = [
  { id: 'all', label: 'All' },
  { id: 'prompt', label: 'Prompt' },
  { id: 'note', label: 'Notes' },
];

/**
 * PA-313: Ensures rendered rows and `totals` match `surfaceFilter` both when
 * the server returned a filtered response and when given an unfiltered snapshot
 * (e.g. while switching filters in flight or in component tests).
 */
export function filterAutocompleteStats(
  stats: AutocompleteStatsResponse | null,
  surfaceFilter: AutocompleteSurfaceFilter,
): AutocompleteStatsResponse | null {
  if (stats === null || surfaceFilter === 'all') return stats;
  if (stats.rows.every((row) => row.surface === surfaceFilter)) return stats;
  const rows = stats.rows.filter((row) => row.surface === surfaceFilter);
  const totals: AutocompleteStatsResponse['totals'] = {
    shown: 0,
    acceptedFull: 0,
    acceptedPartial: 0,
    acceptedChars: 0,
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
  };
  for (const row of rows) {
    totals.shown += row.shown;
    totals.acceptedFull += row.acceptedFull;
    totals.acceptedPartial += row.acceptedPartial;
    totals.acceptedChars += row.acceptedChars;
    totals.dismissed += row.dismissed;
    totals.typedThrough += row.typedThrough;
    totals.typedThroughChars += row.typedThroughChars;
    totals.diverged += row.diverged;
    totals.promptTokens += row.promptTokens;
    totals.completionTokens += row.completionTokens;
    totals.cacheReadTokens += row.cacheReadTokens;
    totals.cacheWriteTokens += row.cacheWriteTokens;
    totals.usageRequests += row.usageRequests;
    if (row.estimatedCostUsd !== null) {
      totals.estimatedCostUsd = (totals.estimatedCostUsd ?? 0) + row.estimatedCostUsd;
    }
  }
  return { ...stats, rows, totals };
}

/**
 * PA-244 / PA-245 / PA-246 / PA-313: "Autocomplete model" settings card, modelled on
 * PA-165's "Chat titles" card right above it. Exported for direct unit testing
 * of picker filtering, request type selector, effective-mode status, privacy/
 * base-URL disclosure, latency rendering, 7-day metrics table, event log
 * download/clear controls, and the opt-in `autocompleteLogText` switch.
 */
export function AutocompleteModelSection({
  autocompleteModelId,
  requestType = 'auto',
  contextLevel = 'basic',
  noteAutocompleteMode = 'off',
  noteAutocompleteContextLevel = 'basic',
  effectiveMode = null,
  detectionReason = null,
  probing = false,
  latencyMs,
  logText = false,
  stats = null,
  surfaceFilter = 'all',
  downloadingEvents = false,
  clearingMetrics = false,
  models,
  providers,
  disabled,
  onChange,
  onChangeRequestType,
  onChangeContextLevel,
  onChangeNoteAutocompleteMode,
  onChangeNoteAutocompleteContextLevel,
  onChangeSurfaceFilter,
  onToggleLogText,
  onDownloadEvents,
  onClearMetrics,
}: {
  autocompleteModelId: string | null;
  requestType?: AutocompleteRequestType;
  contextLevel?: AutocompleteContextLevel;
  noteAutocompleteMode?: NoteAutocompleteMode;
  noteAutocompleteContextLevel?: AutocompleteContextLevel;
  effectiveMode?: AutocompleteEffectiveMode | null;
  detectionReason?: AutocompleteDetectionReason | null;
  probing?: boolean;
  latencyMs: number | null;
  logText?: boolean;
  stats?: AutocompleteStatsResponse | null;
  surfaceFilter?: AutocompleteSurfaceFilter;
  downloadingEvents?: boolean;
  clearingMetrics?: boolean;
  models: PlannerModel[] | null;
  providers: PlannerProvider[] | null;
  disabled: boolean;
  onChange: (value: string) => void;
  onChangeRequestType?: (value: AutocompleteRequestType) => void;
  onChangeContextLevel?: (value: AutocompleteContextLevel) => void;
  onChangeNoteAutocompleteMode?: (value: NoteAutocompleteMode) => void;
  onChangeNoteAutocompleteContextLevel?: (value: AutocompleteContextLevel) => void;
  onChangeSurfaceFilter?: (surface: AutocompleteSurfaceFilter) => void;
  onToggleLogText?: (enabled: boolean) => void;
  onDownloadEvents?: () => void;
  onClearMetrics?: () => void;
}): JSX.Element {
  const eligibleProviders = (providers ?? []).filter((p) => !isSubscriptionProviderKind(p.kind));
  const eligibleChatModelCount = eligibleProviders.reduce((sum, provider) => {
    const count = (models ?? []).filter(
      (m) => m.providerId === provider.id && plannerModelHasCapability(m, 'chat'),
    ).length;
    return sum + count;
  }, 0);
  const selectedModel = autocompleteModelId
    ? ((models ?? []).find((m) => m.id === autocompleteModelId) ?? null)
    : null;
  const selectedProvider = selectedModel
    ? ((providers ?? []).find((p) => p.id === selectedModel.providerId) ?? null)
    : null;
  const isGeminiSelected = selectedProvider?.kind === 'gemini' || effectiveMode === 'gemini';
  const disclosure = autocompleteModelDisclosure(autocompleteModelId, models, providers, contextLevel);
  const modeSummary = autocompleteModeSummary({
    autocompleteModelId,
    requestType,
    effectiveMode,
    detectionReason,
    probing,
    isGeminiProvider: selectedProvider?.kind === 'gemini',
  });
  const displayStats = filterAutocompleteStats(stats, surfaceFilter);
  const hasStatsRows = (displayStats?.rows.length ?? 0) > 0;
  const hasEvents = (displayStats?.eventCount ?? 0) > 0;

  return (
    <div className="planner-section">
      <h3>Autocomplete model</h3>
      <p className="planner-row-meta" style={{ marginBottom: 10 }}>
        When local prompt history and word prediction have nothing to show, this model suggests a
        short inline continuation (3–8 words) after a brief typing pause. Non-reasoning models are
        recommended (e.g. OmniRoute&apos;s <code>ds/deepseek-flash-none</code> or{' '}
        <code>gemini-2.5-flash-lite</code>), as reasoning models can spend the short token budget
        before answering. Subscription OAuth providers are excluded; through OmniRoute, avoid its{' '}
        <code>agy/</code>, <code>antigravity/</code>, <code>cc/</code>, <code>claude/</code>, and{' '}
        <code>gweb/</code> routes for the same terms-of-service reason.
      </p>
      <div className="planner-field-row">
        <div className="planner-field">
          <label htmlFor="planner-autocomplete-model">Autocomplete model</label>
          <select
            id="planner-autocomplete-model"
            value={autocompleteModelId ?? ''}
            disabled={disabled}
            onChange={(e) => onChange(e.target.value)}
          >
            <option value="">Disabled (local history &amp; prediction only)</option>
            {eligibleProviders.map((provider) => {
              const providerModels = (models ?? []).filter(
                (m) =>
                  m.providerId === provider.id &&
                  (plannerModelHasCapability(m, 'chat') || m.id === autocompleteModelId),
              );
              if (providerModels.length === 0) return null;
              return (
                <optgroup
                  key={provider.id}
                  label={provider.baseUrl ? `${provider.label} — ${provider.baseUrl}` : provider.label}
                >
                  {providerModels.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.label}
                    </option>
                  ))}
                </optgroup>
              );
            })}
          </select>
        </div>
        <div className="planner-field">
          <label htmlFor="planner-autocomplete-request-type">Request type</label>
          <select
            id="planner-autocomplete-request-type"
            value={requestType}
            disabled={disabled || !autocompleteModelId || isGeminiSelected}
            title={
              isGeminiSelected
                ? 'Native Gemini providers always use generateContent; Request type applies only to OpenAI-compatible endpoints.'
                : undefined
            }
            onChange={(e) => onChangeRequestType?.(e.target.value as AutocompleteRequestType)}
          >
            <option value="auto">Auto</option>
            <option value="completions">Plain completion</option>
            <option value="chat">Chat</option>
          </select>
        </div>
        <div className="planner-field">
          <label htmlFor="planner-autocomplete-context-level">Context</label>
          <select
            id="planner-autocomplete-context-level"
            value={contextLevel}
            disabled={disabled || !autocompleteModelId}
            onChange={(e) => onChangeContextLevel?.(e.target.value as AutocompleteContextLevel)}
          >
            <option value="basic">Basic</option>
            <option value="rich">Rich</option>
          </select>
        </div>
        {onChangeNoteAutocompleteMode && (
          <div className="planner-field">
            <label htmlFor="planner-note-autocomplete-mode">Notes inline</label>
            <select
              id="planner-note-autocomplete-mode"
              data-testid="planner-note-autocomplete-mode"
              value={noteAutocompleteMode}
              disabled={disabled || !autocompleteModelId}
              onChange={(e) =>
                onChangeNoteAutocompleteMode(e.target.value as NoteAutocompleteMode)
              }
            >
              <option value="off">Off (local only)</option>
              <option value="manual">Manual (Alt+\)</option>
              <option value="auto">Auto (after pause)</option>
            </select>
          </div>
        )}
        {onChangeNoteAutocompleteContextLevel && (
          <div className="planner-field">
            <label htmlFor="planner-note-autocomplete-context-level">Notes context</label>
            <select
              id="planner-note-autocomplete-context-level"
              data-testid="planner-note-autocomplete-context-level"
              value={noteAutocompleteContextLevel}
              disabled={disabled || !autocompleteModelId}
              onChange={(e) =>
                onChangeNoteAutocompleteContextLevel(e.target.value as AutocompleteContextLevel)
              }
            >
              <option value="basic">Basic</option>
              <option value="rich">Rich</option>
            </select>
          </div>
        )}
      </div>
      {models !== null && eligibleChatModelCount === 0 && (
        <p className="planner-usage-empty-hint" data-testid="autocomplete-model-empty-hint">
          No eligible <code>chat</code> models yet — add a non-subscription provider with a{' '}
          <code>chat</code> model on the left.
        </p>
      )}
      {modeSummary && (
        <p className="planner-row-meta" data-testid="autocomplete-mode-status" style={{ marginTop: 8 }}>
          {modeSummary}
          {isGeminiSelected
            ? ' Request type is not applicable to native Gemini providers.'
            : ''}
        </p>
      )}
      {isGeminiSelected && (
        <p
          className="planner-row-meta"
          data-testid="autocomplete-gemini-disclosure"
          style={{ marginTop: 6 }}
        >
          Note: Google AI Studio free-tier API keys carry stricter RPM/RPD limits and different
          data-usage terms than billed API keys.
        </p>
      )}
      {disclosure && (
        <p className="planner-row-meta" data-testid="autocomplete-model-disclosure" style={{ marginTop: 6 }}>
          {disclosure}
        </p>
      )}
      {autocompleteModelId && (
        <p className="planner-row-meta" data-testid="autocomplete-model-latency" style={{ marginTop: 6 }}>
          {latencyMs !== null
            ? `Last measured latency: ${latencyMs} ms`
            : 'Last measured latency: not yet measured (click Test on this model or focus a prompt box).'}
        </p>
      )}

      <div className="autocomplete-metrics-block" data-testid="autocomplete-metrics-section">
        <div className="planner-section-header autocomplete-metrics-header">
          <div className="autocomplete-metrics-heading">
            <h4>Metrics (last {displayStats?.days ?? 7} days)</h4>
            <div
              className="planner-filter-pills autocomplete-surface-filter"
              role="group"
              aria-label="Filter autocomplete metrics by surface"
              data-testid="autocomplete-surface-filter"
            >
              {AUTOCOMPLETE_SURFACE_OPTIONS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  className={`planner-filter-pill${surfaceFilter === opt.id ? ' active' : ''}`}
                  aria-pressed={surfaceFilter === opt.id}
                  data-surface={opt.id}
                  onClick={() => onChangeSurfaceFilter?.(opt.id)}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
          <div className="planner-section-actions">
            <button
              type="button"
              className="secondary small"
              data-testid="autocomplete-download-events"
              disabled={disabled || downloadingEvents || (displayStats !== null && !hasEvents)}
              title={hasEvents ? `Download ${displayStats?.eventCount ?? 0} logged events as JSONL` : 'No events recorded yet'}
              onClick={() => onDownloadEvents?.()}
            >
              <Icon name="download" size={14} />
              <span>{downloadingEvents ? 'Downloading…' : 'Download event log'}</span>
            </button>
            <button
              type="button"
              className="danger small"
              data-testid="autocomplete-clear-metrics"
              disabled={disabled || clearingMetrics || (displayStats !== null && !hasStatsRows && !hasEvents)}
              onClick={() => onClearMetrics?.()}
            >
              {clearingMetrics ? 'Clearing…' : 'Clear metrics'}
            </button>
          </div>
        </div>

        {displayStats === null ? (
          <p className="planner-row-meta">Loading autocomplete metrics…</p>
        ) : !hasStatsRows ? (
          <p className="planner-row-meta" data-testid="autocomplete-metrics-empty">
            No{surfaceFilter === 'prompt' ? ' prompt' : surfaceFilter === 'note' ? ' notes' : ''}{' '}
            autocomplete activity recorded in the last {displayStats.days} days.
          </p>
        ) : (
          <div className="autocomplete-metrics-table-wrap">
            <table className="autocomplete-metrics-table" data-testid="autocomplete-metrics-table">
              <thead>
                <tr>
                  <th>Source / Model</th>
                  <th className="num">Shown</th>
                  <th className="num">Accepted</th>
                  <th className="num">Typed-through</th>
                  <th className="num">Dismissed</th>
                  <th className="num">Empty / Error</th>
                  <th className="num">Latency p50 / p95</th>
                  <th className="num">Tokens (in / out)</th>
                </tr>
              </thead>
              <tbody>
                {displayStats.rows.map((row) => {
                  const label = autocompleteSourceLabel(row);
                  const rowKey = `${row.surface}|${row.source}|${row.modelId ?? ''}|${row.wireMode ?? ''}|${row.contextLevel}`;
                  const reqBreakdown =
                    row.requests.total > 0 || row.requests.warmup > 0
                      ? `Requests: ${row.requests.total} (answered ${row.requests.answered}, empty ${row.requests.empty}, filtered ${row.requests.filtered}, error ${row.requests.error}, timeout ${row.requests.timeout}, skipped ${row.requests.skipped}${row.requests.warmup > 0 ? `, warmup ${row.requests.warmup}` : ''})`
                      : undefined;
                  const tokenBreakdown = formatTokenBreakdownTooltip({
                    promptTokens: row.promptTokens,
                    completionTokens: row.completionTokens,
                    cacheReadTokens: row.cacheReadTokens,
                    cacheWriteTokens: row.cacheWriteTokens,
                    usageRequests: row.usageRequests,
                    warmup: row.requests.warmup,
                    estimatedCostUsd: row.estimatedCostUsd,
                    source: row.source,
                  });
                  return (
                    <tr
                      key={rowKey}
                      data-surface={row.surface}
                      data-source={row.source}
                      data-model-id={row.modelId ?? ''}
                      data-context-level={row.contextLevel}
                    >
                      <td>
                        <div className="autocomplete-metrics-source-name">
                          <span>{label.primary}</span>
                          {surfaceFilter === 'all' && (
                            <span
                              className="autocomplete-surface-badge"
                              data-testid="autocomplete-surface-badge"
                              data-surface={row.surface}
                            >
                              {row.surface === 'note' ? 'Notes' : 'Prompt'}
                            </span>
                          )}
                        </div>
                        {label.secondary && (
                          <div className="autocomplete-metrics-source-meta">{label.secondary}</div>
                        )}
                      </td>
                      <td className="num">{row.shown.toLocaleString()}</td>
                      <td
                        className="num"
                        title={`Full: ${row.acceptedFull}, Partial: ${row.acceptedPartial}, Chars: ${row.acceptedChars}`}
                      >
                        {formatMetricPercent(row.acceptedRate)}
                      </td>
                      <td
                        className="num"
                        title={`Typed-through: ${row.typedThrough} (${row.typedThroughChars} chars)`}
                      >
                        {formatMetricPercent(row.typedThroughRate)}
                      </td>
                      <td className="num" title={`Dismissed: ${row.dismissed}, Diverged: ${row.diverged}`}>
                        {formatMetricPercent(row.dismissedRate)}
                      </td>
                      <td className="num" title={reqBreakdown}>
                        {formatRequestEmptyErrorRate(row.requests)}
                      </td>
                      <td className="num">
                        {formatLatencyP50P95(row.latencyP50Ms, row.latencyP95Ms)}
                      </td>
                      <td className="num autocomplete-metrics-tokens" title={tokenBreakdown}>
                        {formatTokenInOut(
                          row.promptTokens,
                          row.completionTokens,
                          row.usageRequests,
                          row.source,
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
              <tfoot>
                {(() => {
                  const t = displayStats.totals;
                  const aggReq = displayStats.rows.reduce(
                    (acc, r) => {
                      acc.total += r.requests.total;
                      acc.answered += r.requests.answered;
                      acc.empty += r.requests.empty;
                      acc.filtered += r.requests.filtered;
                      acc.error += r.requests.error;
                      acc.timeout += r.requests.timeout;
                      acc.skipped += r.requests.skipped;
                      acc.warmup += r.requests.warmup;
                      return acc;
                    },
                    {
                      total: 0,
                      answered: 0,
                      empty: 0,
                      filtered: 0,
                      error: 0,
                      timeout: 0,
                      skipped: 0,
                      warmup: 0,
                    },
                  );
                  const aggAttempted =
                    aggReq.answered + aggReq.empty + aggReq.filtered + aggReq.error + aggReq.timeout;
                  const totalRequests: AutocompleteStatsRow['requests'] = {
                    ...aggReq,
                    emptyRate: aggAttempted > 0 ? (aggReq.empty + aggReq.filtered) / aggAttempted : null,
                    errorRate: aggAttempted > 0 ? (aggReq.error + aggReq.timeout) / aggAttempted : null,
                    emptyOrErrorRate:
                      aggAttempted > 0
                        ? (aggReq.empty + aggReq.filtered + aggReq.error + aggReq.timeout) / aggAttempted
                        : null,
                  };
                  const totalReqBreakdown =
                    totalRequests.total > 0 || totalRequests.warmup > 0
                      ? `Requests: ${totalRequests.total} (answered ${totalRequests.answered}, empty ${totalRequests.empty}, filtered ${totalRequests.filtered}, error ${totalRequests.error}, timeout ${totalRequests.timeout}, skipped ${totalRequests.skipped}${totalRequests.warmup > 0 ? `, warmup ${totalRequests.warmup}` : ''})`
                      : undefined;
                  const hasUnpricedModelUsage = displayStats.rows.some(
                    (r) => r.source === 'model' && r.usageRequests > 0 && r.estimatedCostUsd === null,
                  );
                  const totalCostLabel = formatEstimatedCostUsd(t.estimatedCostUsd);
                  const totalTokenBreakdown = formatTokenBreakdownTooltip({
                    promptTokens: t.promptTokens,
                    completionTokens: t.completionTokens,
                    cacheReadTokens: t.cacheReadTokens,
                    cacheWriteTokens: t.cacheWriteTokens,
                    usageRequests: t.usageRequests,
                    warmup: totalRequests.warmup,
                    estimatedCostUsd: t.estimatedCostUsd,
                    partialCost: totalCostLabel !== null && hasUnpricedModelUsage,
                  });
                  return (
                    <tr data-testid="autocomplete-metrics-totals">
                      <td>Total</td>
                      <td className="num">{t.shown.toLocaleString()}</td>
                      <td
                        className="num"
                        title={`Full: ${t.acceptedFull}, Partial: ${t.acceptedPartial}, Chars: ${t.acceptedChars}`}
                      >
                        {formatMetricPercent(
                          t.shown > 0 ? Math.min(1, (t.acceptedFull + t.acceptedPartial) / t.shown) : null,
                        )}
                      </td>
                      <td
                        className="num"
                        title={`Typed-through: ${t.typedThrough} (${t.typedThroughChars} chars)`}
                      >
                        {formatMetricPercent(
                          t.shown > 0 ? Math.min(1, t.typedThrough / t.shown) : null,
                        )}
                      </td>
                      <td className="num" title={`Dismissed: ${t.dismissed}, Diverged: ${t.diverged}`}>
                        {formatMetricPercent(t.shown > 0 ? Math.min(1, t.dismissed / t.shown) : null)}
                      </td>
                      <td className="num" title={totalReqBreakdown}>
                        {formatRequestEmptyErrorRate(totalRequests)}
                      </td>
                      <td className="num">—</td>
                      <td className="num autocomplete-metrics-tokens" title={totalTokenBreakdown}>
                        <div>
                          {formatTokenInOut(t.promptTokens, t.completionTokens, t.usageRequests)}
                        </div>
                        {totalCostLabel !== null && (
                          <div
                            className="autocomplete-metrics-source-meta"
                            data-testid="autocomplete-metrics-total-cost"
                          >
                            {totalCostLabel}
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })()}
              </tfoot>
            </table>
          </div>
        )}

        <div className="autocomplete-log-text-row">
          <div className="settings-row-main">
            <div className="settings-row-info">
              <label className="settings-row-label" htmlFor="planner-autocomplete-log-text">
                Include prompt &amp; suggestion text in event log
              </label>
              <p className="planner-row-meta" data-testid="autocomplete-log-text-disclosure">
                Off by default: only counters, lengths, and timings are stored. Enabling this stores
                typed drafts and suggested completions in the local SQLite event log (never in server
                logs) for debugging. Turning it off stops recording text for new events without
                deleting old rows — use Clear metrics to remove them.
              </p>
            </div>
            <div className="settings-row-control">
              <label className="switch">
                <input
                  id="planner-autocomplete-log-text"
                  data-testid="autocomplete-log-text-toggle"
                  type="checkbox"
                  checked={logText}
                  disabled={disabled}
                  onChange={(e) => onToggleLogText?.(e.target.checked)}
                />
                <span className="switch-track" />
              </label>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
