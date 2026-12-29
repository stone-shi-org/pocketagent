import type {
  BrowserInfo,
  BrowserListResponse,
  BrowserScopeResponse,
  BrowserSuggestResponse,
  BrowserTreeEntry,
  AdoptableTarget,
  AgentCommandsResponse,
  AgentBuildsListResponse,
  AgentEvent,
  CiConnectionListResponse,
  CiConnectionSummary,
  CreateCiConnectionRequest,
  MarkAgentBuildsSeenResponse,
  SendCiFailureRequest,
  SendCiFailureResponse,
  TestCiConnectionResponse,
  UpdateCiConnectionRequest,
  AgentUsageInfo,
  BrowseEntry,
  CreateWorktreeRequest,
  CreateWorktreeResponse,
  DeleteRemoteBranchRequest,
  DeleteWorktreeResponse,
  DiscoveredFolder,
  DrainStateResponse,
  RestartAcceptedResponse,
  ReturnToConsoleResponse,
  StopAllHeldAgentsResponse,
  AgentInfo,
  AgentInstallEvent,
  InstallAgentTarget,
  InstallableAgentId,
  InstallableAgentListResponse,
  ConversationInfo,
  CreateCronJobRequest,
  CronJob,
  CronJobRun,
  EffortLevel,
  HealthResponse,
  HostInfo,
  UpdateCronJobRequest,
  HubCredentialListResponse,
  CreateMcpClientTokenRequest,
  CreateMcpClientTokenResponse,
  McpClientTokenListResponse,
  BrowserContextSseEvent,
  BrowserContextStatusResponse,
  CreatePageWatchPairingCodeRequest,
  CreatePageWatchPairingCodeResponse,
  PageWatchTokenListResponse,
  FleetMcpAttachState,
  WebhookRoutingState,
  MeResponse,
  LoginResponse,
  PasskeyListResponse,
  PasskeyLoginStartRequest,
  PasskeyLoginStartResponse,
  PasskeyLoginVerifyRequest,
  PasskeyRegisterStartRequest,
  PasskeyRegisterStartResponse,
  PasskeyRegisterVerifyRequest,
  PasskeyRegisterVerifyResponse,
  UpdatePasskeyRequest,
  UpdatePasskeyResponse,
  DeletePasskeyResponse,
  DeviceAuthStartResponse,
  DeviceAuthPollRequest,
  DeviceAuthPollResponse,
  DeviceAuthLookupRequest,
  DeviceAuthLookupResponse,
  DeviceAuthApproveRequest,
  DeviceAuthApproveResponse,
  DeviceAuthDenyRequest,
  DeviceAuthDenyResponse,
  AuthSessionListResponse,
  RevokeAuthSessionResponse,
  ProjectInfo,
  PromptHistoryListResponse,
  PromptHistoryScopesResponse,
  PromptVocabularyResponse,
  RecordPromptHistoryRequest,
  RecordPromptHistoryResponse,
  DeletePromptHistoryResponse,
  PromptCompletionRequest,
  PromptCompletionResponse,
  NoteCompletionRequest,
  NoteCompletionResponse,
  NoteDictationCleanupRequest,
  NoteDictationCleanupResponse,
  AutocompleteMetricsBatchRequest,
  AutocompleteMetricsBatchResponse,
  AutocompleteStatsResponse,
  AutocompleteSurfaceFilter,
  ClearAutocompleteMetricsResponse,
  ConvertInkToTextRequest,
  ConvertInkToTextResponse,
  InkNotebookPageRecognitionResponse,
  InkRecognitionStatusResponse,
  PushStatusResponse,
  ContinueQueuedPromptRequest,
  ContinueQueuedPromptResponse,
  SessionArtifactsResponse,
  SessionDiffResponse,
  SessionInfo,
  SettingsResponse,
  ShellSessionSummary,
  UpdateSettingsRequest,
  CreateCustomClaudeProviderRequest,
  CustomClaudeProviderListResponse,
  CustomClaudeProviderSummary,
  UpdateCustomClaudeProviderRequest,
  CreateMcpRegistryRequest,
  McpRegistryListResponse,
  McpRegistrySummary,
  PlannerAgentMcpRegistriesResponse,
  SetPlannerAgentMcpRegistryRequest,
  TestMcpRegistryResponse,
  UpdateMcpRegistryRequest,
  CreateWebhookRequest,
  UpdateWebhookRequest,
  Webhook,
  WebhookCreatedResponse,
  WebhookDelivery,
  WebhookDeliveryCounts,
  WebhookDeliveryDetail,
  WebhookHistoryResponse,
  WebhookPreviewResponse,
  WebhookRouteCacheEntry,
  WebhookRouteDetectResponse,
  WebhookSecretResponse,
  WorkspaceEntry,
  PlannerWorkspace,
  PlannerWorkspaceListResponse,
  PlannerProvider,
  PlannerProviderListResponse,
  CreatePlannerProviderRequest,
  UpdatePlannerProviderRequest,
  ReorderPlannerProvidersRequest,
  ClaudeOAuthAuthorizeResponse,
  ClaudeOAuthExchangeRequest,
  ClaudeProviderUsageResponse,
  CodexDeviceCodeExchangeRequest,
  CodexDeviceCodePollRequest,
  CodexDeviceCodePollResponse,
  CodexDeviceCodeStartResponse,
  PlannerModel,
  PlannerModelListResponse,
  CreatePlannerModelRequest,
  UpdatePlannerModelRequest,
  ReorderPlannerModelsRequest,
  DiscoverPlannerModelsResponse,
  TestPlannerModelResponse,
  PlannerEmbeddingApiKeyRevealResponse,
  PlannerSettingsDto,
  GeminiLiveSettingsDto,
  GeminiLiveTokenRequest,
  GeminiLiveTokenResponse,
  GeminiLiveToolCall,
  GeminiLiveToolCallsResponse,
  GeminiLiveTranscriptRequest,
  UpdateGeminiLiveSettingsRequest,
  TestPlannerEmbeddingResponse,
  TestPlannerUrlFetchResponse,
  TestPlannerWebSearchResponse,
  UpdatePlannerSettingsRequest,
  PlannerArtifactsResponse,
  DeletePlannerArtifactResponse,
  PlannerChat,
  PlannerChatListResponse,
  CreatePlannerChatRequest,
  UpdatePlannerChatRequest,
  DeleteAllPlannerChatsResponse,
  InterruptPlannerChatResponse,
  QueuePlannerPromptRequest,
  UploadAttachmentResponse,
  QueuePlannerPromptResponse,
  CompactPlannerChatResponse,
  PlannerChatHistoryResponse,
  PlannerChatSubagentsResponse,
  PlannerContextPreviewResponse,
  PlannerSendMessageRequest,
  PlannerToolApprovalChoice,
  PlannerToolListResponse,
  PlannerToolApprovalListResponse,
  PlannerToolApprovalRow,
  SetPlannerToolApprovalRequest,
  PlannerAgentToolsResponse,
  SetPlannerAgentToolRequest,
  SetPlannerToolEnabledRequest,
  UpdatePlannerWorkspaceRequest,
  PlannerMemory,
  PlannerMemoryListResponse,
  PlannerMemoryOrigin,
  PlannerMemoryTier,
  CreatePlannerMemoryRequest,
  UpdatePlannerMemoryRequest,
  PlannerSkillListResponse,
  PlannerSkillDetailResponse,
  PlannerSkillInfo,
  RegisterPlannerSkillRequest,
  ExportPlannerSkillRequest,
  ExportPlannerSkillResponse,
  SetPlannerSkillEnabledRequest,
  PlannerAgentSkillsResponse,
  SetPlannerAgentSkillRequest,
  DiscoverablePlannerSkillsResponse,
  TelegramBotListResponse,
  TelegramBotSummary,
  CreateTelegramBotRequest,
  UpdateTelegramBotRequest,
  TelegramBotTestResult,
  TelegramLink,
  TelegramLinkListResponse,
  CreateTelegramLinkRequest,
  UpdateTelegramLinkRequest,
  VoiceTranscribeRequest,
  VoiceTranscribeResponse,
  VoiceTestSttRequest,
  VoiceTestSttResponse,
  VoiceTestTtsRequest,
  VoiceTestTtsResponse,
  VoiceModelListResponse,
  DocWorkspace,
  DocWorkspaceListResponse,
  CreateDocWorkspaceRequest,
  UpdateDocWorkspaceRequest,
  DocFileEntry,
  DocWorkspaceFilesResponse,
  DocFileMkdirRequest,
  DocFileRenameRequest,
  DocFilePreviewResponse,
  DocFileVersionsResponse,
  DocVersionCompareResponse,
  DocRestoreVersionRequest,
  DocRestoreVersionResponse,
  DocTrashListResponse,
  DocTrashPurgeResponse,
  DocTrashRestoreRequest,
  DocFileKind,
  DocWorkspaceSearchResponse,
  UndoTurnRequest,
  UndoTurnResponse,
  ChatReadKind,
  MarkChatReadRequest,
  RestoreTrashedChatRequest,
  RestoreTrashedChatResponse,
  SetChatPinRequest,
  SetChatPinResponse,
  TrashedChatListResponse,
  NoteVaultInfo,
  CalendarRangeResponse,
  OpenPeriodicNoteRequest,
  OpenPeriodicNoteResponse,
  CreateDayPlannerBlockRequest,
  CreateDayPlannerBlockResponse,
  UpdateDayPlannerBlockRequest,
  UpdateDayPlannerBlockResponse,
  NoteVaultListResponse,
  NoteVaultEvent,
  CreateVaultRequest,
  UpdateVaultRequest,
  NoteVaultTreeResponse,
  NoteVaultChatsResponse,
  NotesSearchRequest,
  NotesSearchResponse,
  TranscriptSearchReindexMode,
  TranscriptSearchReindexResponse,
  TranscriptSearchRequest,
  TranscriptSearchResponse,
  TranscriptSearchStatus,
  NoteBacklinksResponse,
  NoteLocalLinksResponse,
  VaultTagsResponse,
  VaultIndexNotesResponse,
  NoteRenamePreviewRequest,
  NoteRenamePreviewResponse,
  BatchUpdateNoteAnnotationsRequest,
  CreateNoteAnnotationRequest,
  DeleteNoteAnnotationRequest,
  NoteAnnotationDeleteResponse,
  NoteAnnotationKind,
  NoteAnnotationMutationResponse,
  NoteAnnotationsAllResponse,
  NoteAnnotationsBatchMutationResponse,
  NoteAnnotationsListResponse,
  CreateInkNotebookFromPdfRequest,
  CreateInkNotebookRequest,
  InkNotebookCreateResponse,
  InkNotebookPageReadResponse,
  InkNotebookPagesListResponse,
  ManagePaperNotebookPagesRequest,
  ManagePaperNotebookPagesResponse,
  ManagePdfNotebookPagesRequest,
  ManagePdfNotebookPagesResponse,
  ToggleNotebookFlagRequest,
  ToggleNotebookFlagResponse,
  SaveInkNotebookPageRequest,
  SaveInkNotebookPageResponse,
  DetectNotebookDatesRequest,
  DetectNotebookDatesResponse,
  InkNotebookPageDate,
  UpdateNotebookDatesRequest,
  NotebookLayoutResponse,
  NotebookDailyCrossLinksResponse,
  ClipartListQuery,
  ClipartListResponse,
  ClipartSticker,
  UpdateClipartStickerRequest,
  ClipartPrefsUpdateRequest,
  ClipartImportResponse,
  DownloadRemoteStickerRequest,
  DownloadRemoteStickerResponse,
  GenerateStickerRequest,
  GenerateStickerResponse,
  RemoteStickerSearchResponse,
  RemoteStickerSource,
  StickerGenerateStatusResponse,
  StageStickerInVaultResponse,
  ListHolidaysResponse,
  NoteTranslateRequest,
  NoteTranslateSseEvent,
  UpdateNoteAnnotationRequest,
  NoteRenameRequest,
  NoteRenameResponse,
  NoteRenamePartialRollbackDetail,
  UndoVaultChangeRequest,
  UndoVaultChangeResponse,
  NoteAttachmentUploadResponse,
  ClipUrlRequest,
  ClipUrlResponse,
  ScaffoldKnowledgeVaultRequest,
  ScaffoldKnowledgeVaultResponse,
  VaultHealthQuery,
  VaultHealthResponse,
  VaultLearningStatusQuery,
  VaultLearningStatusResponse,
  UpdateNoteMasteryRequest,
  UpdateNoteMasteryResponse,
  FetchVaultFeedsRequest,
  FetchVaultFeedsResponse,
  MarkVaultFeedsSeenRequest,
  MarkVaultFeedsSeenResponse,
  TestVaultFeedRequest,
  TestVaultFeedResponse,
  VaultFeedSourcesResponse,
  SetVaultFeedSourceSecretRequest,
  SetVaultFeedSourceSecretResponse,
  DeleteVaultFeedSourceSecretResponse,
  SyncVaultImportsRequest,
  SyncVaultImportsResponse,
  VaultImportSyncMode,
  PushVaultImportsRequest,
  PushVaultImportsResponse,
  ListVaultImportsQuery,
  ListVaultImportsResponse,
  BatchUpdateVaultImportsRequest,
  BatchUpdateVaultImportsResponse,
  ClassifyVaultImportsRequest,
  ClassifyVaultImportsResponse,
  MaterializeVaultImportsRequest,
  MaterializeVaultImportsResponse,
  VaultImportJobProgressResponse,
  NoteCaptureRequest,
  NoteCaptureResponse,
  VaultKanbanBoardsResponse,
  NoteDocumentResponse,
  CreateNoteRequest,
  SetNotePinRequest,
  SetNotePinResponse,
  SetNoteStarRequest,
  SetNoteStarResponse,
  SaveNoteRequest,
  RescanVaultResponse,
  SaveNoteResponse,
  NoteVersionConflictDetail,
  VaultSyncStatus,
  TriggerVaultSyncResponse,
  VaultSyncConflictsResponse,
  ResolveVaultSyncConflictsRequest,
  VaultWorktreesResponse,
  VaultWorktreeInfo,
  CreateVaultWorktreeRequest,
  VaultWorktreeDiffResponse,
  MergeVaultWorktreeRequest,
  MergeVaultWorktreeResponse,
  DiscardVaultWorktreeRequest,
  VaultConfigResponse,
  PatchVaultConfigRequest,
  VaultIconsResponse,
  VaultIconCatalogResponse,
  VaultIconSvgBatchRequest,
  VaultIconSvgBatchResponse,
  UploadCustomIconRequest,
  UploadCustomIconResponse,
  SetNoteFileIconRequest,
  SetNoteFileIconResponse,
  NoteTasksQueryResponse,
  ToggleNoteTaskRequest,
  ToggleNoteTaskResponse,
  UpdateNoteTaskRequest,
  UpdateNoteTaskResponse,
  ClientErrorDevice,
  ClientErrorKind,
  ClientErrorListResponse,
  ClearClientErrorsResponse,
} from '@pocketagent/protocol';
import { AgentStatusSummary } from '@pocketagent/protocol';
import { DEFAULT_HOST, hostUrl, type HostEndpoint } from './host.js';
import { nativeBridge } from '../native-bridge.js';

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
    readonly blockers?: DrainStateResponse['blockers'],
    readonly conflict?: NoteVersionConflictDetail,
    readonly partialRename?: NoteRenamePartialRollbackDetail,
  ) {
    super(message);
    this.name = 'ApiError';
  }

  get isUnauthorized(): boolean {
    return this.status === 401;
  }
}

async function requestAt<T>(
  endpoint: HostEndpoint,
  path: string,
  init?: RequestInit,
): Promise<T> {
  const response = await fetch(hostUrl(endpoint, path), {
    // Cookies are HttpOnly; the browser attaches them. No token ever lives in JS.
    credentials: 'same-origin',
    headers: init?.body ? { 'content-type': 'application/json' } : {},
    ...init,
  });

  if (response.status === 204) return undefined as T;

  const text = await response.text();
  let body: unknown;
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    throw new ApiError(`Unexpected response from server (${response.status}).`, response.status, 'bad_response');
  }

  if (!response.ok) {
    const parsed = body as {
      error?: {
        code?: string;
        message?: string;
        conflict?: NoteVersionConflictDetail;
        changeId?: string;
        partiallyApplied?: boolean;
        fromPath?: string;
        toPath?: string;
        isDir?: boolean;
        rolledBackPaths?: string[];
        skippedRollbackConflicts?: NoteRenamePartialRollbackDetail['skippedRollbackConflicts'];
        rollbackError?: string | null;
        causeCode?: string;
        causeMessage?: string;
      };
      blockers?: DrainStateResponse['blockers'];
    };
    const err = parsed.error;
    const partialRename: NoteRenamePartialRollbackDetail | undefined =
      err?.code === 'rename_partial_rollback' &&
      err.partiallyApplied === true &&
      typeof err.changeId === 'string' &&
      typeof err.fromPath === 'string' &&
      typeof err.toPath === 'string'
        ? {
            changeId: err.changeId,
            partiallyApplied: true,
            fromPath: err.fromPath,
            toPath: err.toPath,
            isDir: Boolean(err.isDir),
            rolledBackPaths: Array.isArray(err.rolledBackPaths) ? err.rolledBackPaths : [],
            skippedRollbackConflicts: Array.isArray(err.skippedRollbackConflicts)
              ? err.skippedRollbackConflicts
              : [],
            rollbackError: err.rollbackError ?? null,
            causeCode: err.causeCode ?? 'rename_failed',
            causeMessage: err.causeMessage ?? err.message ?? '',
            ...(err.conflict ? { conflict: err.conflict } : {}),
          }
        : undefined;
    throw new ApiError(
      err?.message ?? `Request failed (${response.status}).`,
      response.status,
      err?.code ?? 'unknown',
      Array.isArray(parsed.blockers) ? parsed.blockers : undefined,
      err?.conflict,
      partialRename,
    );
  }

  return body as T;
}

/**
 * POSTs `body` and reads the response as a stream of `AgentEvent`s — one
 * `data: <json>\n\n` frame per event, matching `streamPlannerEvents` on the
 * server (`routes/planner.ts`). Not built on `request()` above: that helper
 * awaits the *whole* body as one JSON value, which is exactly what a
 * streamed turn cannot do — events have to reach `onEvent` as they arrive,
 * not once the connection closes. `EventSource` was not an option either: it
 * only ever issues a `GET`, and sending a message needs a body.
 *
 * A non-2xx response is assumed to be the same JSON error shape `request()`
 * handles, since a precondition failure (chat not found, no LLM configured)
 * is answered *before* the route ever switches into streaming mode — see
 * `streamPlannerEvents`'s own doc comment server-side.
 */
async function streamSseAt<T>(
  endpoint: HostEndpoint,
  path: string,
  body: unknown,
  onEvent: (event: T) => void,
  signal?: AbortSignal,
): Promise<void> {
  let response: Response;
  try {
    response = await fetch(hostUrl(endpoint, path), {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      ...(signal ? { signal } : {}),
    });
  } catch (err) {
    if (signal?.aborted || (err as Error)?.name === 'AbortError') return;
    throw err;
  }

  if (!response.ok) {
    const text = await response.text();
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      throw new ApiError(`Unexpected response from server (${response.status}).`, response.status, 'bad_response');
    }
    const err = (parsed as { error?: { code?: string; message?: string } }).error;
    throw new ApiError(
      err?.message ?? `Request failed (${response.status}).`,
      response.status,
      err?.code ?? 'unknown',
    );
  }

  const reader = response.body?.getReader();
  if (!reader) return;
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.indexOf('\n\n');
      while (boundary >= 0) {
        const frame = buffer.slice(0, boundary).trim();
        buffer = buffer.slice(boundary + 2);
        if (frame.length > 0) {
          const jsonText = frame.startsWith('data:') ? frame.slice(5).trim() : frame;
          try {
            onEvent(JSON.parse(jsonText) as T);
          } catch {
            // A malformed frame is dropped rather than aborting the rest of
            // the stream — the turn already in flight server-side keeps going
            // either way.
          }
        }
        boundary = buffer.indexOf('\n\n');
      }
    }
  } catch (err) {
    if (signal?.aborted || (err as Error)?.name === 'AbortError') return;
    throw err;
  }
}

/**
 * PA-189 (Notes 2): `GET` counterpart to `streamSseAt` for long-lived
 * vault event streams (`/api/notes/vaults/:id/events`). Uses `fetch` rather
 * than `EventSource` so non-2xx responses (such as `401` auth expiry or `404`)
 * surface as structured `ApiError`s and `AbortSignal` teardown is immediate.
 */
async function streamGetSseAt<T>(
  endpoint: HostEndpoint,
  path: string,
  onEvent: (event: T) => void,
  signal?: AbortSignal,
): Promise<void> {
  let response: Response;
  try {
    response = await fetch(hostUrl(endpoint, path), {
      method: 'GET',
      credentials: 'same-origin',
      headers: { accept: 'text/event-stream' },
      ...(signal ? { signal } : {}),
    });
  } catch (err) {
    if (signal?.aborted || (err as Error)?.name === 'AbortError') return;
    throw err;
  }

  if (!response.ok) {
    const text = await response.text();
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      throw new ApiError(`Unexpected response from server (${response.status}).`, response.status, 'bad_response');
    }
    const err = (parsed as { error?: { code?: string; message?: string } }).error;
    throw new ApiError(
      err?.message ?? `Request failed (${response.status}).`,
      response.status,
      err?.code ?? 'unknown',
    );
  }

  const reader = response.body?.getReader();
  if (!reader) return;
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.indexOf('\n\n');
      while (boundary >= 0) {
        const frame = buffer.slice(0, boundary).trim();
        buffer = buffer.slice(boundary + 2);
        if (frame.length > 0 && !frame.startsWith(':')) {
          const jsonText = frame.startsWith('data:') ? frame.slice(5).trim() : frame;
          try {
            onEvent(JSON.parse(jsonText) as T);
          } catch {
            // Drop malformed or comment-only frames without aborting the stream.
          }
        }
        boundary = buffer.indexOf('\n\n');
      }
    }
  } catch (err) {
    if (signal?.aborted || (err as Error)?.name === 'AbortError') return;
    throw err;
  }
}

/**
 * An API client bound to one host.
 *
 * `request`/`streamPlannerEvents` are per-endpoint closures so that every
 * method below stays written as `request('/api/...')` — the host is applied
 * underneath them rather than being passed at all 131 call sites, which is
 * also what keeps this a refactor rather than a rewrite of the 40 modules
 * that import `api`.
 */
export type TranscriptSearchInput = Pick<TranscriptSearchRequest, 'query'> &
  Partial<Omit<TranscriptSearchRequest, 'query'>>;

export interface HistoryWindowQuery {
  aroundEventId?: string;
  aroundTurnIndex?: number;
  all?: boolean;
  maxEvents?: number;
}

function historyWindowQueryString(opts?: HistoryWindowQuery): string {
  if (!opts) return '';
  const params = new URLSearchParams();
  if (opts.aroundEventId && opts.aroundEventId.trim().length > 0) {
    params.set('aroundEventId', opts.aroundEventId.trim());
  }
  if (
    opts.aroundTurnIndex !== undefined &&
    Number.isInteger(opts.aroundTurnIndex) &&
    opts.aroundTurnIndex >= 0
  ) {
    params.set('aroundTurnIndex', String(opts.aroundTurnIndex));
  }
  if (opts.all) {
    params.set('all', '1');
  }
  if (
    opts.maxEvents !== undefined &&
    Number.isInteger(opts.maxEvents) &&
    opts.maxEvents > 0
  ) {
    params.set('maxEvents', String(opts.maxEvents));
  }
  const qs = params.toString();
  return qs ? `?${qs}` : '';
}

export function createApiClient(endpoint: HostEndpoint) {
  const request = <T,>(path: string, init?: RequestInit): Promise<T> =>
    requestAt<T>(endpoint, path, init);
  const streamPlannerEvents = (
    path: string,
    body: unknown,
    onEvent: (event: AgentEvent) => void,
    signal?: AbortSignal,
  ): Promise<void> => streamSseAt<AgentEvent>(endpoint, path, body, onEvent, signal);

  return {
    login: (token: string) =>
      request<{ ok: true; expiresAt: number }>('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ token }),
      }),

    logout: () => request<{ ok: true }>('/api/auth/logout', { method: 'POST' }),

    me: () => request<MeResponse>('/api/auth/me'),

    /**
     * PA-225: WebAuthn passkeys for the origin the browser signs into (standalone
     * backend or Hub). Passkey management requires a real browser cookie session;
     * login start/verify are unauthenticated and rate-limited like `login`.
     */
    listPasskeys: () => request<PasskeyListResponse>('/api/auth/passkeys'),

    startPasskeyRegistration: (body: PasskeyRegisterStartRequest) =>
      request<PasskeyRegisterStartResponse>('/api/auth/passkeys/register/start', {
        method: 'POST',
        body: JSON.stringify(body),
      }),

    verifyPasskeyRegistration: (body: PasskeyRegisterVerifyRequest) =>
      request<PasskeyRegisterVerifyResponse>('/api/auth/passkeys/register/verify', {
        method: 'POST',
        body: JSON.stringify(body),
      }),

    renamePasskey: (id: string, body: UpdatePasskeyRequest) =>
      request<UpdatePasskeyResponse>(`/api/auth/passkeys/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify(body),
      }),

    deletePasskey: (id: string) =>
      request<DeletePasskeyResponse>(`/api/auth/passkeys/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      }),

    startPasskeyLogin: (body: PasskeyLoginStartRequest = {}) =>
      request<PasskeyLoginStartResponse>('/api/auth/passkeys/login/start', {
        method: 'POST',
        body: JSON.stringify(body),
      }),

    verifyPasskeyLogin: (body: PasskeyLoginVerifyRequest) =>
      request<LoginResponse>('/api/auth/passkeys/login/verify', {
        method: 'POST',
        body: JSON.stringify(body),
      }),

    /**
     * PA-224: Device approval ("sign in with another device") and active login
     * sessions for the origin the browser signs into (standalone backend or Hub).
     */
    startDeviceLogin: () =>
      request<DeviceAuthStartResponse>('/api/auth/device/start', {
        method: 'POST',
        body: '{}',
      }),

    pollDeviceLogin: (body: DeviceAuthPollRequest) =>
      request<DeviceAuthPollResponse>('/api/auth/device/poll', {
        method: 'POST',
        body: JSON.stringify(body),
      }),

    lookupDeviceLogin: (body: DeviceAuthLookupRequest) =>
      request<DeviceAuthLookupResponse>('/api/auth/device/lookup', {
        method: 'POST',
        body: JSON.stringify(body),
      }),

    approveDeviceLogin: (body: DeviceAuthApproveRequest) =>
      request<DeviceAuthApproveResponse>('/api/auth/device/approve', {
        method: 'POST',
        body: JSON.stringify(body),
      }),

    denyDeviceLogin: (body: DeviceAuthDenyRequest) =>
      request<DeviceAuthDenyResponse>('/api/auth/device/deny', {
        method: 'POST',
        body: JSON.stringify(body),
      }),

    listAuthSessions: () => request<AuthSessionListResponse>('/api/auth/sessions'),

    revokeAuthSession: (id: string) =>
      request<RevokeAuthSessionResponse>(`/api/auth/sessions/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      }),

    listClientErrors: (opts?: {
      limit?: number;
      device?: ClientErrorDevice;
      kind?: ClientErrorKind;
    }) => {
      const params = new URLSearchParams();
      if (opts?.limit !== undefined) params.set('limit', String(opts.limit));
      if (opts?.device) params.set('device', opts.device);
      if (opts?.kind) params.set('kind', opts.kind);
      const qs = params.toString();
      return request<ClientErrorListResponse>(`/api/client-errors${qs ? `?${qs}` : ''}`);
    },

    clearClientErrors: () =>
      request<ClearClientErrorsResponse>('/api/client-errors', {
        method: 'DELETE',
      }),

    /**
     * PA-63: bound hubs, and revoking one.
     *
     * There is deliberately no `bindHub` here. Binding is the *Hub's* own act,
     * authenticated with the master token an operator pastes into the Hub
     * once — a browser minting one would mean this app holding the master
     * token again, which is the thing the feature removes. So the backend UI
     * gets exactly the two halves the ticket asks for: visibility, and
     * revocation.
     */
    listHubs: () => request<HubCredentialListResponse>('/api/auth/hubs'),

    revokeHub: (id: string) =>
      request<{ ok: true }>(`/api/auth/hubs/${encodeURIComponent(id)}`, { method: 'DELETE' }),

    /**
     * PA-118: MCP client tokens — what lets another agent call this server's
     * `/mcp`. Minted here (a cookie session is required), shown once, revoked
     * here; the server keeps only a digest, so there is no reveal.
     */
    listMcpTokens: () => request<McpClientTokenListResponse>('/api/mcp/tokens'),

    /** PA-169: whether this host's sessions can attach the Hub's `/mcp`. */
    getFleetMcp: () => request<FleetMcpAttachState>('/api/fleet-mcp'),

    /**
     * PA-171: whether this host's webhooks may name another host in a mapping
     * row, and which hosts. Written only by a Hub; read here for the editor.
     */
    getWebhookRouting: () => request<WebhookRoutingState>('/api/webhook-routing'),

    createMcpToken: (body: CreateMcpClientTokenRequest) =>
      request<CreateMcpClientTokenResponse>('/api/mcp/tokens', {
        method: 'POST',
        body: JSON.stringify(body),
      }),

    revokeMcpToken: (id: string) =>
      request<void>(`/api/mcp/tokens/${encodeURIComponent(id)}`, { method: 'DELETE' }),

    /** PA-215: Page Watch Chrome extension pairing & `pax_` tokens. */
    listPageWatchTokens: () => request<PageWatchTokenListResponse>('/api/auth/page-watch/tokens'),

    createPageWatchPairingCode: (body: CreatePageWatchPairingCodeRequest) =>
      request<CreatePageWatchPairingCodeResponse>('/api/auth/page-watch/pair-code', {
        method: 'POST',
        body: JSON.stringify(body),
      }),

    revokePageWatchToken: (id: string) =>
      request<void>(`/api/auth/page-watch/tokens/${encodeURIComponent(id)}`, { method: 'DELETE' }),

    /** Browser Context & Audio Bridge: live CoderPad status, audio transcript stats, detected questions, SSE stream. */
    getBrowserContextStatus: () => request<BrowserContextStatusResponse>('/api/browser-context/status'),

    subscribeBrowserContextEvents: (
      onEvent: (event: BrowserContextSseEvent) => void,
      signal?: AbortSignal,
    ) => streamGetSseAt<BrowserContextSseEvent>(endpoint, '/api/browser-context/events', onEvent, signal),

    dismissBrowserContextQuestion: (id: string) =>
      request<void>(`/api/browser-context/questions/${encodeURIComponent(id)}/dismiss`, {
        method: 'POST',
      }),

    clearBrowserContext: () =>
      request<void>('/api/browser-context/clear', { method: 'POST' }),

    listSessions: () => request<{ sessions: SessionInfo[] }>('/api/sessions'),

    /** PA-250/PA-252: counts-only agent status summary for this backend (`GET /api/agents/summary`). */
    getAgentSummary: async (signal?: AbortSignal): Promise<AgentStatusSummary> => {
      const raw = await request<unknown>('/api/agents/summary', signal ? { signal } : undefined);
      const parsed = AgentStatusSummary.safeParse(raw);
      if (!parsed.success) {
        throw new ApiError('The server returned an unexpected agent summary response.', 502, 'bad_response');
      }
      return parsed.data;
    },

    /** Everything the home screen draws, in one round trip. */
    listProjects: (includeHidden = false) =>
      request<{ host: HostInfo; projects: ProjectInfo[]; shells: ShellSessionSummary[]; browsers?: BrowserTreeEntry[] }>(
        `/api/projects${includeHidden ? '?includeHidden=1' : ''}`,
      ),

    /**
     * Forget every finished shell session (PA-25). No body: the "Shell"
     * category is not a directory, so there is no cwd to name — see
     * `ProjectService.shells`.
     */
    clearFinishedShells: () =>
      request<{ ok: true; removedSessions: number; removedConversations: number }>(
        '/api/shells/clear-finished',
        { method: 'POST' },
      ),

    /**
     * PA-165: "this chat is on screen now" — clears its unread dot on every
     * device. See `useMarkChatRead`.
     */
    markChatRead: (kind: ChatReadKind, id: string) =>
      request<void>('/api/chats/read', {
        method: 'POST',
        body: JSON.stringify({ kind, id } satisfies MarkChatReadRequest),
      }),

    /** Pins or unpins a left-tree item (session, conversation, planner chat, or note vault). */
    setChatPin: (body: SetChatPinRequest) =>
      request<SetChatPinResponse>('/api/chats/pin', {
        method: 'POST',
        body: JSON.stringify(body),
      }),

    /** Drops a chat from the list. Never deletes a transcript. */
    removeChat: (ids: { sessionId?: string; conversationId?: string }) =>
      request<{ ok: true }>('/api/chats/remove', {
        method: 'POST',
        body: JSON.stringify(ids),
      }),

    /** Lists deleted Pocket Agent and removed coding-agent chats for this host. */
    listTrashedChats: () => request<TrashedChatListResponse>('/api/chats/trash'),

    /** Restores a deleted Pocket Agent or removed coding-agent chat from the recycle bin. */
    restoreTrashedChat: (body: RestoreTrashedChatRequest) =>
      request<RestoreTrashedChatResponse>('/api/chats/trash/restore', {
        method: 'POST',
        body: JSON.stringify(body),
      }),

    clearFinished: (cwd: string) =>
      request<{ ok: true; removedSessions: number; removedConversations: number }>(
        '/api/projects/clear-finished',
        { method: 'POST', body: JSON.stringify({ cwd }) },
      ),

    hideProject: (cwd: string) =>
      request<{ ok: true }>('/api/projects/hide', {
        method: 'POST',
        body: JSON.stringify({ cwd }),
      }),

    unhideProject: (cwd: string) =>
      request<{ ok: true }>('/api/projects/unhide', {
        method: 'POST',
        body: JSON.stringify({ cwd }),
      }),

    listHosts: () => request<{ hosts: HostInfo[] }>('/api/hosts'),

    /**
     * What restarting this host would cost, right now (PA-69).
     *
     * Read-only and safe to poll: the whole reason it exists is that the POST
     * below cannot be used to *look*, since on a host with nothing running it
     * would restart the server instead of answering a question.
     */
    getDrainState: () => request<DrainStateResponse>('/api/admin/drain-state'),

    /**
     * Ask this host to drain and exit so its supervisor restarts it.
     *
     * Throws `ApiError` rather than swallowing it, the same way
     * `deleteWorktree` does and for the same reason: the caller branches on
     * the code. `drain_blocked` (409) means work is in flight and the UI
     * re-reads `getDrainState` for the list — `ApiError` deliberately carries
     * only a code and a message, so the blockers in the 409 body are for a
     * `curl` caller rather than for us. `restart_unsupported` (501) means this
     * process has no supervisor and will not exit.
     *
     * There is deliberately no parameter naming a version, image or artifact,
     * and there must never be one: the update source is fixed at deploy time.
     * `force` is the only input, and it means "interrupt work that is still
     * running", the same override `force` has on a queued prompt.
     */
    restartServer: (force: boolean) =>
      request<RestartAcceptedResponse>('/api/admin/restart', {
        method: 'POST',
        body: JSON.stringify({ force }),
      }),

    /**
     * PA-273: Reattach a disconnected Windows RDP session to the physical
     * console via the fixed `PocketAgentToConsole` SYSTEM scheduled task.
     */
    returnToConsole: () =>
      request<ReturnToConsoleResponse>('/api/admin/return-to-console', {
        method: 'POST',
        body: '{}',
      }),

    /**
     * PA-289: Stop all processes currently held by `pa-holder` on this host,
     * leaving direct PocketAgent sessions untouched.
     */
    stopAllHeldAgents: () =>
      request<StopAllHeldAgentsResponse>('/api/admin/holder/stop-all', {
        method: 'POST',
        body: '{}',
      }),

    /**
     * Unauthenticated version check (PA-61).
     *
     * Reachable before login — which is the point: `probeHost` calls it to
     * decide whether a host is usable at all, and a host too old to talk to is
     * not worth presenting a credential to. Callers must treat a rejection as
     * "unreachable" rather than "incompatible"; `probeHost` is where that
     * distinction is made.
     */
    health: () => request<HealthResponse>('/health'),

    getSession: (id: string) => request<SessionInfo>(`/api/sessions/${encodeURIComponent(id)}`),

    /** PA-348: Resolves a pending coding-agent tool approval over HTTP (reuses PA-337 route). */
    resolveSessionPermission: (
      id: string,
      requestId: string,
      decision: 'allow' | 'deny',
      message?: string,
    ) =>
      request<{ ok: true }>(
        `/api/sessions/${encodeURIComponent(id)}/permissions/${encodeURIComponent(requestId)}`,
        {
          method: 'POST',
          body: JSON.stringify(message ? { decision, message } : { decision }),
        },
      ),

    scheduleContinueAfterLimit: (id: string) =>
      request<{ scheduledFor: number }>(
        `/api/sessions/${encodeURIComponent(id)}/continue-after-limit`,
        { method: 'POST' },
      ),

    /** PA-20 Phase 1: transcribes one buffered push-to-talk utterance. Does
        not submit a prompt itself — the caller (`PromptBox`) sends the
        returned text through the same path a typed message already uses. */
    transcribeVoice: (id: string, audio: VoiceTranscribeRequest['audio']) =>
      request<VoiceTranscribeResponse>(`/api/sessions/${encodeURIComponent(id)}/voice/transcribe`, {
        method: 'POST',
        body: JSON.stringify({ audio }),
      }),

    /** PA-195 / PA-318: sessionless transcription for Notes Quick Capture and Notes batch-VAD dictation. */
    transcribeVoiceStandalone: (
      audio: VoiceTranscribeRequest['audio'],
      opts?: Pick<VoiceTranscribeRequest, 'target' | 'language' | 'prompt'>,
    ) =>
      request<VoiceTranscribeResponse>('/api/voice/transcribe', {
        method: 'POST',
        body: JSON.stringify({
          audio,
          ...(opts?.target !== undefined ? { target: opts.target } : {}),
          ...(opts?.language !== undefined ? { language: opts.language } : {}),
          ...(opts?.prompt !== undefined ? { prompt: opts.prompt } : {}),
        }),
      }),

    /** PA-81: lists available ASR and TTS models from the live-stt service. */
    listVoiceModels: () =>
      request<VoiceModelListResponse>('/api/voice/models'),

    /** PA-81: tests STT using an embedded test audio sample. */
    testVoiceStt: (payload?: VoiceTestSttRequest) =>
      request<VoiceTestSttResponse>('/api/voice/test-stt', {
        method: 'POST',
        body: JSON.stringify(payload ?? {}),
      }),

    /** PA-81: tests TTS and returns synthesized speech audio. */
    testVoiceTts: (payload?: VoiceTestTtsRequest) =>
      request<VoiceTestTtsResponse>('/api/voice/test-tts', {
        method: 'POST',
        body: JSON.stringify(payload ?? {}),
      }),

    createSession: (input: {
      agent: string;
      cwd: string;
      cols: number;
      rows: number;
      title?: string;
      transport?: 'terminal' | 'structured';
      /** Resume a conversation from the agent's own session store. */
      resumeAgentSessionId?: string;
      /** Branch instead of appending. Defaults to false server-side. */
      forkSession?: boolean;
      /** Attach to an existing tmux pane, by opaque id from /api/adoptable. */
      adoptTargetId?: string;
      /** Explicit opt-in to bypass approvals. Defaults to false server-side. */
      skipPermissions?: boolean;
      /** Omit to fall back to the per-agent cached default — see `AgentInfo.defaultModel`. */
      model?: string;
      /** `null` pins the model's own default; omit to fall back to the cache. */
      effort?: EffortLevel | null;
      /** PA-184 / PA-233: initial operating/permission mode for supported agents. */
      mode?: string;
      /** PA-233: additional working directories for Claude structured sessions. */
      additionalDirectories?: string[];
    }) =>
      request<SessionInfo>('/api/sessions', {
        method: 'POST',
        body: JSON.stringify(input),
      }),

    /** PA-233: validate a directory for `/add-dir` against workspace roots before restarting. */
    validateSessionDir: (sessionId: string, dirPath: string) =>
      request<{ path: string; alreadyAttached: boolean; currentDirs: string[] }>(
        `/api/sessions/${encodeURIComponent(sessionId)}/validate-dir`,
        {
          method: 'POST',
          body: JSON.stringify({ path: dirPath }),
        },
      ),

    deleteSession: (id: string) =>
      request<SessionInfo>(`/api/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' }),

    /** PA-199 (Round 9 R9-1 / R9-2): server-side "Continue in chat" handoff for a kept prompt row. */
    continueQueuedPrompt: (
      sessionId: string,
      promptId: string,
      input: ContinueQueuedPromptRequest = {},
    ) =>
      request<ContinueQueuedPromptResponse>(
        `/api/sessions/${encodeURIComponent(sessionId)}/queued-prompts/${encodeURIComponent(promptId)}/continue`,
        {
          method: 'POST',
          body: JSON.stringify(input),
        },
      ),

    /** Messages of the conversation this session resumed, if it resumed one. */
    sessionHistory: (id: string, opts?: HistoryWindowQuery) =>
      request<{ conversationId?: string; events: AgentEvent[] }>(
        `/api/sessions/${encodeURIComponent(id)}/history${historyWindowQueryString(opts)}`,
      ),

    /** Host-scoped URL for an image file referenced inside a coding session transcript. */
    sessionFileUrl: (id: string, filePath: string, download = false) =>
      hostUrl(
        endpoint,
        `/api/sessions/${encodeURIComponent(id)}/file?path=${encodeURIComponent(filePath)}${download ? '&download=1' : ''}`,
      ),

    /** PA-236: Export a live pi session via `export_html` into `.pocketagent/attachments/`. */
    exportSessionHtml: (id: string, filename?: string) =>
      request<{ filename: string; relPath: string; size: number }>(
        `/api/sessions/${encodeURIComponent(id)}/export`,
        {
          method: 'POST',
          body: JSON.stringify(filename?.trim() ? { filename: filename.trim() } : {}),
        },
      ),

    /** PA-236: Host-scoped download URL for an exported HTML file in `.pocketagent/attachments/`. */
    sessionAttachmentFileUrl: (id: string, filename: string) =>
      hostUrl(
        endpoint,
        `/api/sessions/${encodeURIComponent(id)}/attachments/file?name=${encodeURIComponent(filename)}`,
      ),

    /** List agent-owned artifacts for a coding session (e.g. `agy` brain directory). */
    listSessionArtifacts: (id: string) =>
      request<SessionArtifactsResponse>(`/api/sessions/${encodeURIComponent(id)}/artifacts`),

    /** Read-only workspace-contained git status & diff for a coding session (PA-362). */
    getSessionDiff: (id: string, maxChars?: number) => {
      const qs =
        typeof maxChars === 'number' && Number.isFinite(maxChars)
          ? `?maxChars=${encodeURIComponent(String(Math.trunc(maxChars)))}`
          : '';
      return request<SessionDiffResponse>(`/api/sessions/${encodeURIComponent(id)}/diff${qs}`);
    },

    /** Host-scoped URL for an artifact file inside a coding session's artifact directory. */
    sessionArtifactFileUrl: (id: string, name: string, download = false) =>
      hostUrl(
        endpoint,
        `/api/sessions/${encodeURIComponent(id)}/artifacts/file?name=${encodeURIComponent(name)}${download ? '&download=1' : ''}`,
      ),

    /** Fetch an artifact file's text body for inline Markdown/code preview. */
    readSessionArtifactText: async (id: string, name: string, signal?: AbortSignal): Promise<string> => {
      const url = hostUrl(
        endpoint,
        `/api/sessions/${encodeURIComponent(id)}/artifacts/file?name=${encodeURIComponent(name)}`,
      );
      const res = await fetch(url, { credentials: 'include', signal });
      if (!res.ok) {
        let message = `Request failed (${res.status})`;
        try {
          const errBody = (await res.json()) as { error?: { message?: string } };
          if (errBody?.error?.message) message = errBody.error.message;
        } catch {
          // Non-JSON error body; keep status message.
        }
        throw new ApiError(message, res.status, 'artifact_read_failed');
      }
      return res.text();
    },

    /** `create: true` makes a not-yet-existing folder no longer an error — see `WorkspaceRequest`. */
    addWorkspace: (path: string, opts?: { create?: boolean }) =>
      request<{ ok: true; path: string; label: string }>('/api/workspaces/add', {
        method: 'POST',
        body: JSON.stringify({ path, ...(opts?.create ? { create: true } : {}) }),
      }),

    removeWorkspace: (path: string) =>
      request<{ ok: boolean }>('/api/workspaces/remove', {
        method: 'POST',
        body: JSON.stringify({ path }),
      }),

    listDiscovered: () => request<{ folders: DiscoveredFolder[] }>('/api/discovered'),

    /** Subdirectories of `path` on the host; defaults to the home directory. */
    browse: (path?: string) =>
      request<{
        path: string;
        label: string;
        parent: string | null;
        added: boolean;
        entries: BrowseEntry[];
      }>(`/api/browse${path ? `?path=${encodeURIComponent(path)}` : ''}`),

    listWorkspaces: () => request<{ workspaces: WorkspaceEntry[] }>('/api/workspaces'),

    /** Creates a new git worktree for a project; the returned `cwd` feeds `createSession`. */
    createWorktree: (body: CreateWorktreeRequest) =>
      request<CreateWorktreeResponse>('/api/projects/worktree', {
        method: 'POST',
        body: JSON.stringify(body),
      }),

    /**
     * Deletes a linked git worktree and its local branch. Throws `ApiError` on
     * rejection (`dirty`, `unmerged`, `worktree_busy`, ...) rather than
     * swallowing it — the three-dot menu's delete flow branches on the error
     * code to show the right dialog.
     */
    deleteWorktree: (cwd: string) =>
      request<DeleteWorktreeResponse>('/api/projects/worktree/delete', {
        method: 'POST',
        body: JSON.stringify({ cwd }),
      }),

    /** Follow-up to `deleteWorktree`, only called if the user opts in after its `remote` is non-null. */
    deleteRemoteBranch: (body: DeleteRemoteBranchRequest) =>
      request<{ ok: true }>('/api/projects/worktree/delete-remote', {
        method: 'POST',
        body: JSON.stringify(body),
      }),

    listAgents: () => request<{ agents: AgentInfo[] }>('/api/agents'),

    /**
     * PA-231: read-only cached slash-command list for an agent (optionally
     * scoped to `cwd`). Never spawns a CLI on the server; used by
     * `ChatPreviewPane` and composers before a live session emits
     * `commands_available`.
     */
    getAgentCommands: (agentId: string, cwd?: string) => {
      const qs = cwd ? `?cwd=${encodeURIComponent(cwd)}` : '';
      return request<AgentCommandsResponse>(
        `/api/agents/${encodeURIComponent(agentId)}/commands${qs}`,
      );
    },

    /**
     * PA-50: Settings' "Coding Agents" section's "Refresh" button — re-runs
     * every structured agent's own model discovery, with no session created,
     * and answers with the same shape `listAgents` does.
     */
    refreshAgents: () => request<{ agents: AgentInfo[] }>('/api/agents/refresh', { method: 'POST' }),

    // ---- On-demand agent installation (PA-68) ---------------------------------

    /**
     * The server-declared catalog of installable agents. Read-only
     * disclosure: the ids it returns are the *only* values `installAgent`
     * accepts, and each entry's installer URL (`source`) is shown so an
     * operator can see what they are agreeing to run.
     */
    listInstallableAgents: () =>
      request<InstallableAgentListResponse>('/api/agents/installable'),

    /**
     * Install, update, or remove the leftover install-prefix copy of one
     * catalogued agent (`target`, PA-104), streaming the output as it arrives.
     *
     * Takes an `InstallableAgentId`, never a package name — the type is the
     * client-side half of the server's `z.enum`, so "the browser never
     * supplies an executable or argv" is visible here rather than only
     * enforced on arrival.
     *
     * `afterSeq` resumes a view of an install already in flight: re-calling
     * this for an agent whose install is still running attaches to it and
     * replays the log from that point rather than starting a second one. The
     * returned promise settles when the stream ends, which is *not*
     * necessarily when the install ends — abandoning the stream leaves the
     * install running server-side, deliberately.
     */
    installAgent: (
      id: InstallableAgentId,
      onEvent: (event: AgentInstallEvent) => void,
      afterSeq = 0,
      target?: InstallAgentTarget,
    ) =>
      streamSseAt<AgentInstallEvent>(
        endpoint,
        `/api/agents/install?afterSeq=${afterSeq}`,
        target ? { id, target } : { id },
        onEvent,
      ),

    // ---- Custom Claude providers (PA-28) ---------------------------------------
    //
    // No `reveal` method, deliberately: there is no such route. The API key is
    // write-only — an edit re-enters it, or leaves it blank to keep the stored
    // one — so nothing here can ever put a third-party credential into the
    // browser.

    listCustomClaudeProviders: () =>
      request<CustomClaudeProviderListResponse>('/api/custom-claude-providers'),

    createCustomClaudeProvider: (body: CreateCustomClaudeProviderRequest) =>
      request<CustomClaudeProviderSummary>('/api/custom-claude-providers', {
        method: 'POST',
        body: JSON.stringify(body),
      }),

    updateCustomClaudeProvider: (id: string, body: UpdateCustomClaudeProviderRequest) =>
      request<CustomClaudeProviderSummary>(`/api/custom-claude-providers/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify(body),
      }),

    deleteCustomClaudeProvider: (id: string) =>
      request<void>(`/api/custom-claude-providers/${encodeURIComponent(id)}`, { method: 'DELETE' }),

    // ---- MCP registries (PA-37) -------------------------------------------
    //
    // No `reveal` method either, same reasoning as a custom Claude provider's
    // API key — a bearer token or header value is write-only.

    listMcpRegistries: () => request<McpRegistryListResponse>('/api/mcp-registries'),

    createMcpRegistry: (body: CreateMcpRegistryRequest) =>
      request<McpRegistrySummary>('/api/mcp-registries', { method: 'POST', body: JSON.stringify(body) }),

    updateMcpRegistry: (id: string, body: UpdateMcpRegistryRequest) =>
      request<McpRegistrySummary>(`/api/mcp-registries/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify(body),
      }),

    deleteMcpRegistry: (id: string) =>
      request<void>(`/api/mcp-registries/${encodeURIComponent(id)}`, { method: 'DELETE' }),

    testMcpRegistry: (id: string) =>
      request<TestMcpRegistryResponse>(`/api/mcp-registries/${encodeURIComponent(id)}/test`, { method: 'POST' }),

    refreshMcpRegistryTools: (id: string) =>
      request<TestMcpRegistryResponse>(`/api/mcp-registries/${encodeURIComponent(id)}/refresh-tools`, {
        method: 'POST',
      }),

    // PA-37 follow-up round two: one agent's own per-registry MCP subset —
    // same shape as listPlannerAgentSkills/setPlannerAgentSkill below.
    listPlannerAgentMcpRegistries: (workspaceId: string) =>
      request<PlannerAgentMcpRegistriesResponse>(
        `/api/planner/workspaces/${encodeURIComponent(workspaceId)}/mcp-registries`,
      ),

    setPlannerAgentMcpRegistry: (workspaceId: string, body: SetPlannerAgentMcpRegistryRequest) =>
      request<PlannerAgentMcpRegistriesResponse>(
        `/api/planner/workspaces/${encodeURIComponent(workspaceId)}/mcp-registries`,
        { method: 'POST', body: JSON.stringify(body) },
      ),

    // ---- Telegram bots & pairings (PA-53) ----------------------------------
    //
    // No `reveal` method for a bot's token, same reasoning as a custom Claude
    // provider's API key — write-only, re-enter to change, blank keeps the
    // stored one.

    listTelegramBots: () => request<TelegramBotListResponse>('/api/telegram/bots'),

    createTelegramBot: (body: CreateTelegramBotRequest) =>
      request<TelegramBotSummary>('/api/telegram/bots', { method: 'POST', body: JSON.stringify(body) }),

    updateTelegramBot: (id: string, body: UpdateTelegramBotRequest) =>
      request<TelegramBotSummary>(`/api/telegram/bots/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify(body),
      }),

    deleteTelegramBot: (id: string) =>
      request<void>(`/api/telegram/bots/${encodeURIComponent(id)}`, { method: 'DELETE' }),

    testTelegramBot: (id: string) =>
      request<TelegramBotTestResult>(`/api/telegram/bots/${encodeURIComponent(id)}/test`, { method: 'POST' }),

    testTelegramBotToken: (botToken: string) =>
      request<TelegramBotTestResult>('/api/telegram/bots/test-token', {
        method: 'POST',
        body: JSON.stringify({ botToken }),
      }),

    listTelegramLinks: (botId: string) =>
      request<TelegramLinkListResponse>(`/api/telegram/bots/${encodeURIComponent(botId)}/links`),

    createTelegramLink: (botId: string, body: CreateTelegramLinkRequest) =>
      request<TelegramLink>(`/api/telegram/bots/${encodeURIComponent(botId)}/links`, {
        method: 'POST',
        body: JSON.stringify(body),
      }),

    updateTelegramLink: (botId: string, chatId: string, body: UpdateTelegramLinkRequest) =>
      request<TelegramLink>(
        `/api/telegram/bots/${encodeURIComponent(botId)}/links/${encodeURIComponent(chatId)}`,
        { method: 'PATCH', body: JSON.stringify(body) },
      ),

    deleteTelegramLink: (botId: string, chatId: string) =>
      request<void>(
        `/api/telegram/bots/${encodeURIComponent(botId)}/links/${encodeURIComponent(chatId)}`,
        { method: 'DELETE' },
      ),

    listConversations: () =>
      request<{ conversations: ConversationInfo[] }>('/api/conversations'),

    /**
     * A conversation's own messages, read from its transcript directly — no
     * session has to exist for this. Powers the read-only preview a finished
     * chat opens into before anything is resumed.
     */
    conversationHistory: (id: string, opts?: HistoryWindowQuery) =>
      request<{ conversation: ConversationInfo; events: AgentEvent[] }>(
        `/api/conversations/${encodeURIComponent(id)}/history${historyWindowQueryString(opts)}`,
      ),

    /** Host-scoped URL for an image file referenced inside a saved conversation preview. */
    conversationFileUrl: (id: string, filePath: string, download = false) =>
      hostUrl(
        endpoint,
        `/api/conversations/${encodeURIComponent(id)}/file?path=${encodeURIComponent(filePath)}${download ? '&download=1' : ''}`,
      ),

    listAdoptable: (all = false) =>
      request<{ enabled: boolean; targets: AdoptableTarget[] }>(
        all ? '/api/adoptable?all=1' : '/api/adoptable',
      ),

    /**
     * Start a brand-new named tmux session on the adoption socket. `cwd`
     * defaults server-side to the first workspace root when omitted; pass it
     * explicitly to land the session in a particular project's own folder.
     */
    createAdoptableSession: (name: string, cwd?: string) =>
      request<AdoptableTarget>('/api/adoptable', {
        method: 'POST',
        body: JSON.stringify(cwd !== undefined ? { name, cwd } : { name }),
      }),

    pushPublicKey: () => request<{ publicKey: string | null }>('/api/push/key'),

    pushStatus: () => request<PushStatusResponse>('/api/push/status'),

    pushSubscribe: (subscription: Record<string, unknown>) =>
      request<{ ok: true }>('/api/push/subscribe', {
        method: 'POST',
        body: JSON.stringify({ subscription }),
      }),

    pushUnsubscribe: (endpoint: string) =>
      request<{ ok: true }>('/api/push/unsubscribe', {
        method: 'POST',
        body: JSON.stringify({ endpoint }),
      }),

    pushTest: () => request<{ sent: number; pruned: number }>('/api/push/test', { method: 'POST' }),

    /**
     * Every server setting: database-backed, seeded once from `.env` on first
     * boot, never re-read from it after — see CLAUDE.md and
     * `apps/server/src/settings/`. `fixed` is read-only (host/port/db path/
     * env), `restartRequiredKeys` flags which `settings` keys need a restart to
     * take effect once changed.
     */
    getSettings: () => request<SettingsResponse>('/api/settings'),

    updateSettings: (patch: UpdateSettingsRequest) =>
      request<SettingsResponse>('/api/settings', {
        method: 'PATCH',
        body: JSON.stringify(patch),
      }),

    /** Rate-limit usage for every agent that reports its own, for the status area next to `HostChip`. */
    getUsage: () => request<{ usage: AgentUsageInfo[] }>('/api/usage'),

    // ---- Scheduled jobs -------------------------------------------------------

    listCronJobs: () => request<{ jobs: CronJob[] }>('/api/cron/jobs'),

    getCronJob: (id: string) => request<CronJob>(`/api/cron/jobs/${encodeURIComponent(id)}`),

    createCronJob: (body: CreateCronJobRequest) =>
      request<CronJob>('/api/cron/jobs', { method: 'POST', body: JSON.stringify(body) }),

    updateCronJob: (id: string, patch: UpdateCronJobRequest) =>
      request<CronJob>(`/api/cron/jobs/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify(patch),
      }),

    deleteCronJob: (id: string) =>
      request<{ ok: true; runsKept: number }>(`/api/cron/jobs/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      }),

    /**
     * Fire a job by hand. Resolves once the session exists — so the returned run
     * already carries `sessionId` to navigate to — but not once the turn is done.
     */
    runCronJobNow: (id: string) =>
      request<CronJobRun>(`/api/cron/jobs/${encodeURIComponent(id)}/run`, { method: 'POST' }),

    listCronRuns: (id: string) =>
      request<{ runs: CronJobRun[] }>(`/api/cron/jobs/${encodeURIComponent(id)}/runs`),

    clearCronRuns: (id: string) =>
      request<{ ok: true; removed: number }>(`/api/cron/jobs/${encodeURIComponent(id)}/runs`, {
        method: 'DELETE',
      }),

    // ---- Inbound webhooks -----------------------------------------------------

    listWebhooks: () => request<{ webhooks: Webhook[] }>('/api/webhooks'),

    /** Every webhook's call history in one feed, including unmatched hits. */
    listWebhookHistory: (opts: { includeNoise?: boolean } = {}) =>
      request<WebhookHistoryResponse>(
        `/api/webhooks/history${opts.includeNoise === false ? '?noise=false' : ''}`,
      ),

    getWebhook: (id: string) => request<Webhook>(`/api/webhooks/${encodeURIComponent(id)}`),

    /** The only response that ever carries the secret, besides an explicit reveal. */
    createWebhook: (body: CreateWebhookRequest) =>
      request<WebhookCreatedResponse>('/api/webhooks', {
        method: 'POST',
        body: JSON.stringify(body),
      }),

    updateWebhook: (id: string, patch: UpdateWebhookRequest) =>
      request<Webhook>(`/api/webhooks/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify(patch),
      }),

    deleteWebhook: (id: string) =>
      request<{ ok: true; deliveriesKept: number }>(`/api/webhooks/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      }),

    listWebhookDeliveries: (id: string, opts: { includeNoise?: boolean } = {}) =>
      request<{ deliveries: WebhookDelivery[]; counts: WebhookDeliveryCounts }>(
        `/api/webhooks/${encodeURIComponent(id)}/deliveries${
          opts.includeNoise === false ? '?noise=false' : ''
        }`,
      ),

    getWebhookDelivery: (id: string, deliveryId: string) =>
      request<WebhookDeliveryDetail>(
        `/api/webhooks/${encodeURIComponent(id)}/deliveries/${encodeURIComponent(deliveryId)}`,
      ),

    /**
     * Act on a delivery waiting for a working tree (PA-11).
     *
     * `front` reorders waiters; it deliberately cannot start one while another
     * agent holds the directory — that is the corruption the queue prevents.
     */
    resolveQueuedDelivery: (id: string, deliveryId: string, action: 'cancel' | 'front') =>
      request<{ ok: true }>(
        `/api/webhooks/${encodeURIComponent(id)}/deliveries/${encodeURIComponent(deliveryId)}/queue`,
        { method: 'POST', body: JSON.stringify({ action }) },
      ),

    /**
     * PA-125: re-run a failed/throttled/skipped delivery's stored payload as a
     * new delivery. The answer describes the new one; the original is untouched.
     */
    retryWebhookDelivery: (id: string, deliveryId: string) =>
      request<{
        deliveryId: string | null;
        status: string;
        sessionId: string | null;
        plannerChatId?: string | null;
        reason: string | null;
      }>(
        `/api/webhooks/${encodeURIComponent(id)}/deliveries/${encodeURIComponent(deliveryId)}/retry`,
        { method: 'POST' },
      ),

    clearWebhookDeliveries: (id: string) =>
      request<{ ok: true; removed: number }>(
        `/api/webhooks/${encodeURIComponent(id)}/deliveries`,
        { method: 'DELETE' },
      ),

    /**
     * POST, not GET, on purpose: the Origin check in `app.ts` only runs on
     * non-GET/HEAD methods, so a GET here would be CSRF-reachable and cacheable.
     */
    revealWebhookSecret: (id: string) =>
      request<WebhookSecretResponse>(`/api/webhooks/${encodeURIComponent(id)}/secret/reveal`, {
        method: 'POST',
      }),

    rotateWebhookSecret: (id: string) =>
      request<WebhookSecretResponse>(`/api/webhooks/${encodeURIComponent(id)}/secret/rotate`, {
        method: 'POST',
      }),

    /** Runs a payload through the real pipeline with auth skipped. */
    sendTestDelivery: (id: string, payload?: string) =>
      request<{
        deliveryId: string | null;
        status: string;
        sessionId: string | null;
        /** PA-10: set instead of `sessionId` when the webhook's agent is a Pocket Agent. */
        plannerChatId?: string | null;
        reason: string | null;
      }>(
        `/api/webhooks/${encodeURIComponent(id)}/test`,
        { method: 'POST', body: JSON.stringify(payload !== undefined ? { payload } : {}) },
      ),

    /** Renders server-side so the editor never re-implements the renderer. */
    previewWebhookPrompt: (id: string, body: { payload?: string; promptTemplate?: string }) =>
      request<WebhookPreviewResponse>(`/api/webhooks/${encodeURIComponent(id)}/preview`, {
        method: 'POST',
        body: JSON.stringify(body),
      }),

    /** PA-170: re-detect project/plan → workspace route mappings. */
    detectWebhookRoutes: (id: string) =>
      request<WebhookRouteDetectResponse>(`/api/webhooks/${encodeURIComponent(id)}/routes/detect`, {
        method: 'POST',
      }),

    /** PA-170: accept a route suggestion, writing an explicit mapping row. */
    acceptWebhookRoute: (id: string, routeKey: string, body: { cwd?: string } = {}) =>
      routeKey.includes('/')
        ? request<{ webhook: Webhook; entry: WebhookRouteCacheEntry | null }>(
            `/api/webhooks/${encodeURIComponent(id)}/routes/accept`,
            {
              method: 'POST',
              body: JSON.stringify({ ...body, routeKey }),
            },
          )
        : request<{ webhook: Webhook; entry: WebhookRouteCacheEntry | null }>(
            `/api/webhooks/${encodeURIComponent(id)}/routes/${encodeURIComponent(routeKey)}/accept`,
            {
              method: 'POST',
              body: JSON.stringify(body),
            },
          ),

    /** PA-170: dismiss a route suggestion. */
    dismissWebhookRoute: (id: string, routeKey: string) =>
      routeKey.includes('/')
        ? request<{ webhook: Webhook; entry: WebhookRouteCacheEntry }>(
            `/api/webhooks/${encodeURIComponent(id)}/routes/dismiss`,
            {
              method: 'POST',
              body: JSON.stringify({ routeKey }),
            },
          )
        : request<{ webhook: Webhook; entry: WebhookRouteCacheEntry }>(
            `/api/webhooks/${encodeURIComponent(id)}/routes/${encodeURIComponent(routeKey)}/dismiss`,
            { method: 'POST' },
          ),

    // ---- Planner (PA-6) ---------------------------------------------------------

    listPlannerWorkspaces: () =>
      request<PlannerWorkspaceListResponse>('/api/planner/workspaces'),

    createPlannerWorkspace: (name: string, opts?: { path?: string; createPath?: boolean }) =>
      request<PlannerWorkspace>('/api/planner/workspaces', {
        method: 'POST',
        body: JSON.stringify({ name, ...opts }),
      }),

    renamePlannerWorkspace: (id: string, name: string) =>
      request<PlannerWorkspace>(`/api/planner/workspaces/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ name }),
      }),

    updatePlannerWorkspace: (id: string, patch: UpdatePlannerWorkspaceRequest) =>
      request<PlannerWorkspace>(`/api/planner/workspaces/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify(patch),
      }),

    deletePlannerWorkspace: (id: string) =>
      request<void>(`/api/planner/workspaces/${encodeURIComponent(id)}`, { method: 'DELETE' }),

    listPlannerAgentTools: (workspaceId: string) =>
      request<PlannerAgentToolsResponse>(`/api/planner/workspaces/${encodeURIComponent(workspaceId)}/tools`),

    setPlannerAgentTool: (workspaceId: string, body: SetPlannerAgentToolRequest) =>
      request<PlannerAgentToolsResponse>(`/api/planner/workspaces/${encodeURIComponent(workspaceId)}/tools`, {
        method: 'POST',
        body: JSON.stringify(body),
      }),

    // ---- Skills (PA-38) ----------------------------------------------------

    listPlannerAgentSkills: (workspaceId: string) =>
      request<PlannerAgentSkillsResponse>(`/api/planner/workspaces/${encodeURIComponent(workspaceId)}/skills`),

    setPlannerAgentSkill: (workspaceId: string, body: SetPlannerAgentSkillRequest) =>
      request<PlannerAgentSkillsResponse>(`/api/planner/workspaces/${encodeURIComponent(workspaceId)}/skills`, {
        method: 'POST',
        body: JSON.stringify(body),
      }),

    // ---- Planner providers (PA-148) -------------------------------------------
    //
    // No `reveal` method, deliberately: a provider's API key is write-only,
    // encrypted at rest with `secret-box`. Editing leaves `apiKey` blank to
    // keep the stored key, or sets `clearApiKey: true` to wipe it.

    listPlannerProviders: () =>
      request<PlannerProviderListResponse>('/api/planner/providers'),

    reorderPlannerProviders: (providerIds: string[]) =>
      request<PlannerProviderListResponse>('/api/planner/providers/order', {
        method: 'PUT',
        body: JSON.stringify({ providerIds } satisfies ReorderPlannerProvidersRequest),
      }),

    createPlannerProvider: (body: CreatePlannerProviderRequest) =>
      request<PlannerProvider>('/api/planner/providers', {
        method: 'POST',
        body: JSON.stringify(body),
      }),

    updatePlannerProvider: (id: string, body: UpdatePlannerProviderRequest) =>
      request<PlannerProvider>(`/api/planner/providers/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify(body),
      }),

    deletePlannerProvider: (id: string) =>
      request<void>(`/api/planner/providers/${encodeURIComponent(id)}`, { method: 'DELETE' }),

    discoverPlannerProviderModels: (id: string) =>
      request<DiscoverPlannerModelsResponse>(
        `/api/planner/providers/${encodeURIComponent(id)}/models/discover`,
      ),

    authorizeClaudePlannerProvider: (id: string) =>
      request<ClaudeOAuthAuthorizeResponse>(
        `/api/planner/providers/${encodeURIComponent(id)}/oauth/authorize`,
        { method: 'POST' },
      ),

    exchangeClaudePlannerProvider: (id: string, body: ClaudeOAuthExchangeRequest) =>
      request<PlannerProvider>(
        `/api/planner/providers/${encodeURIComponent(id)}/oauth/exchange`,
        { method: 'POST', body: JSON.stringify(body) },
      ),

    getClaudePlannerProviderUsage: (id: string) =>
      request<ClaudeProviderUsageResponse>(
        `/api/planner/providers/${encodeURIComponent(id)}/usage`,
      ),

    startCodexPlannerProviderDeviceFlow: (id: string) =>
      request<CodexDeviceCodeStartResponse>(
        `/api/planner/providers/${encodeURIComponent(id)}/codex/device/start`,
        { method: 'POST' },
      ),

    pollCodexPlannerProviderDeviceFlow: (id: string, body: CodexDeviceCodePollRequest) =>
      request<CodexDeviceCodePollResponse>(
        `/api/planner/providers/${encodeURIComponent(id)}/codex/device/poll`,
        { method: 'POST', body: JSON.stringify(body) },
      ),

    completeCodexPlannerProviderDeviceFlow: (id: string, body: CodexDeviceCodeExchangeRequest) =>
      request<PlannerProvider>(
        `/api/planner/providers/${encodeURIComponent(id)}/codex/device/complete`,
        { method: 'POST', body: JSON.stringify(body) },
      ),

    importAntigravityPlannerProviderCli: (id: string) =>
      request<PlannerProvider>(
        `/api/planner/providers/${encodeURIComponent(id)}/antigravity/import-cli`,
        { method: 'POST' },
      ),

    listPlannerModels: (providerId?: string) =>
      request<PlannerModelListResponse>(
        providerId
          ? `/api/planner/models?providerId=${encodeURIComponent(providerId)}`
          : '/api/planner/models',
      ),

    reorderPlannerProviderModels: (providerId: string, modelIds: string[]) =>
      request<PlannerModelListResponse>(
        `/api/planner/providers/${encodeURIComponent(providerId)}/models/order`,
        {
          method: 'PUT',
          body: JSON.stringify({ modelIds } satisfies ReorderPlannerModelsRequest),
        },
      ),

    createPlannerModel: (body: CreatePlannerModelRequest) =>
      request<PlannerModel>('/api/planner/models', { method: 'POST', body: JSON.stringify(body) }),

    updatePlannerModel: (id: string, body: UpdatePlannerModelRequest) =>
      request<PlannerModel>(`/api/planner/models/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify(body),
      }),

    deletePlannerModel: (id: string) =>
      request<void>(`/api/planner/models/${encodeURIComponent(id)}`, { method: 'DELETE' }),

    deleteAllPlannerModels: (providerId?: string) =>
      request<void>(
        providerId
          ? `/api/planner/models?providerId=${encodeURIComponent(providerId)}`
          : '/api/planner/models',
        { method: 'DELETE' },
      ),

    discoverPlannerModels: () => request<DiscoverPlannerModelsResponse>('/api/planner/models/discover'),

    testPlannerModel: (id: string) =>
      request<TestPlannerModelResponse>(`/api/planner/models/${encodeURIComponent(id)}/test`, { method: 'POST' }),

    getPlannerSettings: () => request<PlannerSettingsDto>('/api/planner/settings'),

    updatePlannerSettings: (patch: UpdatePlannerSettingsRequest) =>
      request<PlannerSettingsDto>('/api/planner/settings', {
        method: 'PATCH',
        body: JSON.stringify(patch),
      }),

    /** PA-96: Gemini Live settings. Never carries the key back. */
    getGeminiLiveSettings: () => request<GeminiLiveSettingsDto>('/api/planner/gemini-live'),

    updateGeminiLiveSettings: (patch: UpdateGeminiLiveSettingsRequest) =>
      request<GeminiLiveSettingsDto>('/api/planner/gemini-live', {
        method: 'PATCH',
        body: JSON.stringify(patch),
      }),

    /** PA-96: a single-use, constraint-locked Gemini token for this chat. */
    mintGeminiLiveToken: (chatId: string, body: GeminiLiveTokenRequest = {}) =>
      request<GeminiLiveTokenResponse>(`/api/planner/chats/${encodeURIComponent(chatId)}/live/token`, {
        method: 'POST',
        body: JSON.stringify(body),
      }),

    /** PA-96: the tool bridge — the server's gate decides, never the page. */
    runGeminiLiveToolCalls: (chatId: string, calls: GeminiLiveToolCall[]) =>
      request<GeminiLiveToolCallsResponse>(`/api/planner/chats/${encodeURIComponent(chatId)}/live/tool-calls`, {
        method: 'POST',
        body: JSON.stringify({ calls }),
      }),

    recordGeminiLiveTranscript: (chatId: string, body: GeminiLiveTranscriptRequest) =>
      request<void>(`/api/planner/chats/${encodeURIComponent(chatId)}/live/transcript`, {
        method: 'POST',
        body: JSON.stringify(body),
      }),

    endGeminiLive: (chatId: string) =>
      request<void>(`/api/planner/chats/${encodeURIComponent(chatId)}/live/end`, { method: 'POST' }),

    /** The embedding provider's own key reveal — see `PlannerSettingsDto.embeddingBaseUrl`'s doc comment. */
    revealPlannerEmbeddingApiKey: () =>
      request<PlannerEmbeddingApiKeyRevealResponse>('/api/planner/settings/embedding-api-key/reveal', {
        method: 'POST',
      }),

    testPlannerEmbeddings: () =>
      request<TestPlannerEmbeddingResponse>('/api/planner/settings/embeddings/test', { method: 'POST' }),

    /** PA-31: runs one canned search through the configured `web_search` provider. */
    testPlannerWebSearch: () =>
      request<TestPlannerWebSearchResponse>('/api/planner/settings/web-search/test', { method: 'POST' }),

    /** `url_fetch`'s own connection test — fetches a fixed, stable target
        server-side; see the route's own doc comment for why. */
    testPlannerUrlFetch: () =>
      request<TestPlannerUrlFetchResponse>('/api/planner/settings/url-fetch/test', { method: 'POST' }),

    listPlannerChats: (workspaceId?: string) =>
      request<PlannerChatListResponse>(
        `/api/planner/chats${workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : ''}`,
      ),

    getPlannerChat: (id: string) =>
      request<PlannerChat>(`/api/planner/chats/${encodeURIComponent(id)}`),

    createPlannerChat: (body: CreatePlannerChatRequest) =>
      request<PlannerChat>('/api/planner/chats', { method: 'POST', body: JSON.stringify(body) }),

    updatePlannerChat: (id: string, patch: UpdatePlannerChatRequest) =>
      request<PlannerChat>(`/api/planner/chats/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify(patch),
      }),

    deletePlannerChat: (id: string) =>
      request<void>(`/api/planner/chats/${encodeURIComponent(id)}`, { method: 'DELETE' }),

    /** PA-35: bulk counterpart, for the "..." menu's "Clear N finished chats". */
    deleteAllPlannerChats: (workspaceId: string) =>
      request<DeleteAllPlannerChatsResponse>(
        `/api/planner/workspaces/${encodeURIComponent(workspaceId)}/chats`,
        { method: 'DELETE' },
      ),

    plannerChatHistory: (id: string) =>
      request<PlannerChatHistoryResponse>(`/api/planner/chats/${encodeURIComponent(id)}/history`),

    listPlannerChatSubagents: (id: string) =>
      request<PlannerChatSubagentsResponse>(`/api/planner/chats/${encodeURIComponent(id)}/subagents`),

    clearPlannerChatHistory: (id: string) =>
      request<void>(`/api/planner/chats/${encodeURIComponent(id)}/history`, { method: 'DELETE' }),

    /**
     * Streams one turn's `AgentEvent`s as they happen — see
     * `PlannerChatHistoryResponse`'s doc comment (protocol package) for what
     * that does and does not mean — calling `onEvent` for each, in order.
     * Resolves once the turn either finishes (`turn_complete`) or pauses on a
     * mutating tool call with no remembered decision (`permission_request`
     * with no matching `permission_resolved` yet).
     */
    sendPlannerMessage: (
      id: string,
      body: PlannerSendMessageRequest,
      onEvent: (event: AgentEvent) => void,
      signal?: AbortSignal,
    ) =>
      streamPlannerEvents(`/api/planner/chats/${encodeURIComponent(id)}/messages`, body, onEvent, signal),

    /**
     * PA-99: Interrupts an in-flight planner turn or dismisses a pending approval.
     */
    /** PA-121: `/compact` — summarize the chat's history now. */
    compactPlannerChat: (id: string, focus: string | null) =>
      request<CompactPlannerChatResponse>(`/api/planner/chats/${encodeURIComponent(id)}/compact`, {
        method: 'POST',
        body: JSON.stringify({ focus }),
      }),

    /**
     * PA-136: uploads one file as its own raw bytes, before the prompt that
     * names it is sent. Answers an id to put in that prompt's `attachments`;
     * nothing lands in a working tree until then. The type header is the
     * file's own, never JSON — the route streams the body rather than parsing it.
     */
    uploadAttachment: (file: File, signal?: AbortSignal) =>
      request<UploadAttachmentResponse>(`/api/attachments?name=${encodeURIComponent(file.name || 'file')}`, {
        method: 'POST',
        body: file,
        headers: { 'content-type': file.type || 'application/octet-stream' },
        ...(signal ? { signal } : {}),
      }),

    /** PA-122: a message for a busy chat, delivered after its current step. */
    queuePlannerPrompt: (id: string, body: QueuePlannerPromptRequest) =>
      request<QueuePlannerPromptResponse>(`/api/planner/chats/${encodeURIComponent(id)}/queue`, {
        method: 'POST',
        body: JSON.stringify(body),
      }),

    cancelQueuedPlannerPrompt: (id: string, promptId: string) =>
      request<void>(
        `/api/planner/chats/${encodeURIComponent(id)}/queue/${encodeURIComponent(promptId)}`,
        { method: 'DELETE' },
      ),

    interruptPlannerChat: (id: string) =>
      request<InterruptPlannerChatResponse>(`/api/planner/chats/${encodeURIComponent(id)}/interrupt`, {
        method: 'POST',
      }),

    /**
     * Subscribes to live SSE events for a planner chat (e.g. background turns
     * triggered by subagent completions). Returns an unsubscribe function.
     */
    subscribePlannerChatEvents: (
      id: string,
      onEvent: (event: AgentEvent) => void,
      onError?: (err: unknown) => void,
    ): (() => void) => {
      let disposed = false;
      let isFatal = false;
      let activeController: AbortController | null = null;
      let reconnectTimeout: ReturnType<typeof setTimeout> | null = null;

      let retryAttempt = 0;
      const MAX_RETRIES = 10;
      const INITIAL_DELAY_MS = 1000;
      const MAX_DELAY_MS = 30000;

      const clearRetry = (): void => {
        if (reconnectTimeout) {
          clearTimeout(reconnectTimeout);
          reconnectTimeout = null;
        }
      };

      const connect = async () => {
        if (disposed || isFatal) return;
        clearRetry();
        activeController?.abort();
        const attemptController = new AbortController();
        activeController = attemptController;
        try {
          // hostUrl, not a bare relative path (PA-60): this stream has to
          // come from the host whose chat is on screen, not from whichever
          // host served the bundle.
          const response = await fetch(
            hostUrl(endpoint, `/api/planner/chats/${encodeURIComponent(id)}/events`),
            {
              method: 'GET',
              credentials: 'same-origin',
              headers: { accept: 'text/event-stream' },
              signal: attemptController.signal,
            },
          );
          if (!response.ok) {
            if (response.status === 401 || response.status === 403 || response.status === 404 || response.status === 400 || response.status === 410) {
              isFatal = true;
            }
            throw new ApiError(`Failed to subscribe to chat events (${response.status})`, response.status, 'bad_response');
          }
          retryAttempt = 0;
          const reader = response.body?.getReader();
          if (!reader) return;
          const decoder = new TextDecoder();
          let buffer = '';
          while (!disposed && !attemptController.signal.aborted) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let boundary = buffer.indexOf('\n\n');
            while (boundary >= 0) {
              const frame = buffer.slice(0, boundary).trim();
              buffer = buffer.slice(boundary + 2);
              if (frame.length > 0 && !frame.startsWith(':')) {
                const jsonText = frame.startsWith('data:') ? frame.slice(5).trim() : frame;
                try {
                  onEvent(JSON.parse(jsonText) as AgentEvent);
                } catch {
                  // Ignore malformed frame
                }
              }
              boundary = buffer.indexOf('\n\n');
            }
          }
        } catch (err: unknown) {
          if (disposed || attemptController.signal.aborted) return;
          onError?.(err);
        } finally {
          if (!disposed && !isFatal && !attemptController.signal.aborted) {
            retryAttempt++;
            if (retryAttempt <= MAX_RETRIES) {
              const delay = Math.min(INITIAL_DELAY_MS * Math.pow(2, retryAttempt - 1), MAX_DELAY_MS);
              reconnectTimeout = setTimeout(() => {
                reconnectTimeout = null;
                void connect();
              }, delay);
            }
          }
        }
      };

      // PA-350: On native iOS/iPadOS network recovery/switch, immediately reset
      // backoff and re-establish any stale SSE connection.
      const unsubNetworkChange = nativeBridge.onNetworkChange((detail) => {
        if (disposed || isFatal || !detail.online) return;
        retryAttempt = 0;
        void connect();
      });

      void connect();

      return () => {
        disposed = true;
        unsubNetworkChange();
        clearRetry();
        activeController?.abort();
      };
    },

    // ---- PA-178: the shared browsers ------------------------------------
    listBrowsers: () => request<BrowserListResponse>('/api/browsers'),

    /** Which shared browser a coding session or a Pocket Agent chat uses (null when none can exist). */
    browserScope: (q: { sessionId: string } | { plannerChatId: string }) =>
      request<BrowserScopeResponse>(
        `/api/browsers/scope?${'sessionId' in q ? `sessionId=${encodeURIComponent(q.sessionId)}` : `plannerChatId=${encodeURIComponent(q.plannerChatId)}`}`,
      ),

    /** Address-bar suggestions from the browser's own history. */
    browserSuggest: (id: string, q: string) =>
      request<BrowserSuggestResponse>(`/api/browsers/${encodeURIComponent(id)}/suggest?q=${encodeURIComponent(q)}`),

    startBrowser: (id: string) =>
      request<BrowserInfo>(`/api/browsers/${encodeURIComponent(id)}/start`, { method: 'POST' }),

    stopBrowser: (id: string) =>
      request<BrowserInfo>(`/api/browsers/${encodeURIComponent(id)}/stop`, { method: 'POST' }),

    /** Deletes the profile — every login in it. The caller confirms first. */
    clearBrowserData: (id: string) =>
      request<BrowserInfo>(`/api/browsers/${encodeURIComponent(id)}/clear-data`, { method: 'POST' }),

    /** Done / Cancel from the viewer; the server drives the rest of the turn. */
    answerBrowserHelp: (browserId: string, helpId: string, outcome: 'done' | 'cancel') =>
      request<{ ok: true; chatId: string }>(
        `/api/browsers/${encodeURIComponent(browserId)}/help/${encodeURIComponent(helpId)}`,
        { method: 'POST', body: JSON.stringify({ outcome }) },
      ),

    /** Done / Cancel from the chat's own card, streamed like an approval. */
    resolvePlannerBrowserHelp: (
      id: string,
      helpId: string,
      outcome: 'done' | 'cancel',
      onEvent: (event: AgentEvent) => void,
    ) =>
      streamPlannerEvents(
        `/api/planner/chats/${encodeURIComponent(id)}/browser-help/${encodeURIComponent(helpId)}`,
        { outcome },
        onEvent,
      ),

    /** Resolves a turn paused on an unanswered `permission_request`. */
    resolvePlannerApproval: (
      id: string,
      approvalId: string,
      decision: PlannerToolApprovalChoice,
      onEvent: (event: AgentEvent) => void,
      selectedPlacementIndices?: number[],
    ) =>
      streamPlannerEvents(
        `/api/planner/chats/${encodeURIComponent(id)}/approvals/${encodeURIComponent(approvalId)}`,
        selectedPlacementIndices ? { decision, selectedPlacementIndices } : { decision },
        onEvent,
      ),

    /** PA-29: a read-only preview of the memory ranking and rolling-window
        trimming the *next* turn in this chat would apply — never triggers a
        turn itself. */
    plannerContextPreview: (id: string) =>
      request<PlannerContextPreviewResponse>(`/api/planner/chats/${encodeURIComponent(id)}/context-preview`),

    listPlannerTools: () => request<PlannerToolListResponse>('/api/planner/tools'),

    setPlannerToolEnabled: (name: string, body: SetPlannerToolEnabledRequest) =>
      request<PlannerToolListResponse>(`/api/planner/tools/${encodeURIComponent(name)}`, {
        method: 'PATCH',
        body: JSON.stringify(body),
      }),

    listPlannerSkills: () => request<PlannerSkillListResponse>('/api/planner/skills'),

    getPlannerSkill: (id: string) =>
      request<PlannerSkillDetailResponse>(`/api/planner/skills/${encodeURIComponent(id)}`),

    registerPlannerSkill: (body: RegisterPlannerSkillRequest) =>
      request<PlannerSkillInfo>('/api/planner/skills', { method: 'POST', body: JSON.stringify(body) }),

    deletePlannerSkill: (id: string) =>
      request<void>(`/api/planner/skills/${encodeURIComponent(id)}`, { method: 'DELETE' }),

    refreshPlannerSkills: () => request<PlannerSkillListResponse>('/api/planner/skills/refresh', { method: 'POST' }),

    setPlannerSkillEnabledGlobally: (id: string, body: SetPlannerSkillEnabledRequest) =>
      request<PlannerSkillListResponse>(`/api/planner/skills/${encodeURIComponent(id)}/global-enabled`, {
        method: 'PATCH',
        body: JSON.stringify(body),
      }),

    promotePlannerSkill: (id: string) =>
      request<PlannerSkillInfo>(`/api/planner/skills/${encodeURIComponent(id)}/promote`, { method: 'POST' }),

    /** PA-55: copy a catalog skill into a project's coding-agent skill
        directories. A 409 (`skill_exists`) means nothing was written. */
    exportPlannerSkill: (id: string, body: ExportPlannerSkillRequest) =>
      request<ExportPlannerSkillResponse>(`/api/planner/skills/${encodeURIComponent(id)}/export`, {
        method: 'POST',
        body: JSON.stringify(body),
      }),

    listDiscoverablePlannerSkills: () =>
      request<DiscoverablePlannerSkillsResponse>('/api/planner/skills/discoverable'),

    listPlannerToolApprovals: () =>
      request<PlannerToolApprovalListResponse>('/api/planner/tool-approvals'),

    setPlannerToolApproval: (body: SetPlannerToolApprovalRequest) =>
      request<PlannerToolApprovalRow>('/api/planner/tool-approvals', {
        method: 'POST',
        body: JSON.stringify(body),
      }),

    deletePlannerToolApproval: (id: string) =>
      request<void>(`/api/planner/tool-approvals/${encodeURIComponent(id)}`, { method: 'DELETE' }),

    /** PA-29 phase 4: one agent's own memories, optionally narrowed to a tier and/or origin. */
    listPlannerMemories: (workspaceId: string, tier?: PlannerMemoryTier, origin?: PlannerMemoryOrigin) => {
      const qs = new URLSearchParams();
      if (tier) qs.set('tier', tier);
      if (origin) qs.set('origin', origin);
      const suffix = qs.size > 0 ? `?${qs.toString()}` : '';
      return request<PlannerMemoryListResponse>(
        `/api/planner/workspaces/${encodeURIComponent(workspaceId)}/memories${suffix}`,
      );
    },

    createPlannerMemory: (workspaceId: string, body: CreatePlannerMemoryRequest) =>
      request<PlannerMemory>(`/api/planner/workspaces/${encodeURIComponent(workspaceId)}/memories`, {
        method: 'POST',
        body: JSON.stringify(body),
      }),

    updatePlannerMemory: (id: string, patch: UpdatePlannerMemoryRequest) =>
      request<PlannerMemory>(`/api/planner/memories/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify(patch),
      }),

    deletePlannerMemory: (id: string) =>
      request<void>(`/api/planner/memories/${encodeURIComponent(id)}`, { method: 'DELETE' }),

    clearPlannerMemories: (workspaceId: string, origin: PlannerMemoryOrigin, tier?: PlannerMemoryTier) => {
      const qs = new URLSearchParams({ origin });
      if (tier) qs.set('tier', tier);
      return request<{ deleted: number }>(
        `/api/planner/workspaces/${encodeURIComponent(workspaceId)}/memories?${qs.toString()}`,
        { method: 'DELETE' },
      );
    },

    /** PA-128: Workspace artifacts generated by the planner agent. */
    listPlannerArtifacts: (workspaceId: string) =>
      request<PlannerArtifactsResponse>(`/api/planner/workspaces/${encodeURIComponent(workspaceId)}/artifacts`),

    listPlannerChatArtifacts: (chatId: string) =>
      request<PlannerArtifactsResponse>(`/api/planner/chats/${encodeURIComponent(chatId)}/artifacts`),

    deletePlannerArtifact: (workspaceId: string, name: string) =>
      request<DeletePlannerArtifactResponse>(
        `/api/planner/workspaces/${encodeURIComponent(workspaceId)}/artifacts/file?name=${encodeURIComponent(name)}`,
        { method: 'DELETE' },
      ),

    deletePlannerChatArtifact: (chatId: string, name: string) =>
      request<DeletePlannerArtifactResponse>(
        `/api/planner/chats/${encodeURIComponent(chatId)}/artifacts/file?name=${encodeURIComponent(name)}`,
        { method: 'DELETE' },
      ),

    deleteAllPlannerArtifacts: (workspaceId: string) =>
      request<DeletePlannerArtifactResponse>(`/api/planner/workspaces/${encodeURIComponent(workspaceId)}/artifacts`, {
        method: 'DELETE',
      }),

    deleteAllPlannerChatArtifacts: (chatId: string) =>
      request<DeletePlannerArtifactResponse>(`/api/planner/chats/${encodeURIComponent(chatId)}/artifacts`, {
        method: 'DELETE',
      }),

    plannerArtifactFileUrl: (workspaceId: string, name: string, download = false) =>
      hostUrl(
        endpoint,
        `/api/planner/workspaces/${encodeURIComponent(workspaceId)}/artifacts/file?name=${encodeURIComponent(name)}${download ? '&download=1' : ''}`,
      ),

    plannerChatArtifactFileUrl: (chatId: string, name: string, download = false) =>
      hostUrl(
        endpoint,
        `/api/planner/chats/${encodeURIComponent(chatId)}/artifacts/file?name=${encodeURIComponent(name)}${download ? '&download=1' : ''}`,
      ),

    // ---- Document Workspaces (PA-142) ---------------------------------------

    listDocWorkspaces: () =>
      request<DocWorkspaceListResponse>('/api/doc-workspaces'),

    getDocWorkspace: (id: string) =>
      request<DocWorkspace>(`/api/doc-workspaces/${encodeURIComponent(id)}`),

    createDocWorkspace: (body: CreateDocWorkspaceRequest) =>
      request<DocWorkspace>('/api/doc-workspaces', {
        method: 'POST',
        body: JSON.stringify(body),
      }),

    updateDocWorkspace: (id: string, patch: UpdateDocWorkspaceRequest) =>
      request<DocWorkspace>(`/api/doc-workspaces/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify(patch),
      }),

    deleteDocWorkspace: (id: string) =>
      request<void>(`/api/doc-workspaces/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      }),

    listDocWorkspaceFiles: (id: string) =>
      request<DocWorkspaceFilesResponse>(`/api/doc-workspaces/${encodeURIComponent(id)}/files`),

    mkdirDocWorkspaceFile: (id: string, body: DocFileMkdirRequest) =>
      request<{ ok: true; path: string }>(`/api/doc-workspaces/${encodeURIComponent(id)}/files/mkdir`, {
        method: 'POST',
        body: JSON.stringify(body),
      }),

    renameDocWorkspaceFile: (id: string, body: DocFileRenameRequest) =>
      request<{ ok: true; fromPath: string; toPath: string }>(
        `/api/doc-workspaces/${encodeURIComponent(id)}/files/rename`,
        {
          method: 'POST',
          body: JSON.stringify(body),
        },
      ),

    deleteDocWorkspaceFile: (id: string, filePath: string, baseVersion?: string) =>
      request<{ ok: true; path: string }>(
        `/api/doc-workspaces/${encodeURIComponent(id)}/files?path=${encodeURIComponent(filePath)}${baseVersion ? `&baseVersion=${encodeURIComponent(baseVersion)}` : ''}`,
        { method: 'DELETE' },
      ),

    listDocFileVersions: (id: string, filePath: string) =>
      request<DocFileVersionsResponse>(
        `/api/doc-workspaces/${encodeURIComponent(id)}/files/versions?path=${encodeURIComponent(filePath)}`,
      ),

    docFileVersionDownloadUrl: (
      id: string,
      versionId: string,
      opts?: { inline?: boolean; target?: 'version' | 'previous' },
    ) => {
      const qs = new URLSearchParams();
      if (opts?.inline) qs.set('inline', '1');
      if (opts?.target) qs.set('target', opts.target);
      const q = qs.toString();
      return hostUrl(
        endpoint,
        `/api/doc-workspaces/${encodeURIComponent(id)}/versions/${encodeURIComponent(versionId)}/download${q ? `?${q}` : ''}`,
      );
    },

    compareDocFileVersions: (id: string, beforeVersionId: string, afterVersionId: string) =>
      request<DocVersionCompareResponse>(
        `/api/doc-workspaces/${encodeURIComponent(id)}/versions/compare?before=${encodeURIComponent(beforeVersionId)}&after=${encodeURIComponent(afterVersionId)}`,
      ),

    restoreDocFileVersion: (id: string, versionId: string, body?: DocRestoreVersionRequest) =>
      request<DocRestoreVersionResponse>(
        `/api/doc-workspaces/${encodeURIComponent(id)}/versions/${encodeURIComponent(versionId)}/restore`,
        {
          method: 'POST',
          body: JSON.stringify(body ?? {}),
        },
      ),

    listDocWorkspaceTrash: (id: string) =>
      request<DocTrashListResponse>(
        `/api/doc-workspaces/${encodeURIComponent(id)}/trash`,
      ),

    restoreDocWorkspaceTrash: (id: string, versionId: string, body?: DocTrashRestoreRequest) =>
      request<DocRestoreVersionResponse>(
        `/api/doc-workspaces/${encodeURIComponent(id)}/trash/${encodeURIComponent(versionId)}/restore`,
        {
          method: 'POST',
          body: JSON.stringify(body ?? {}),
        },
      ),

    deleteDocWorkspaceTrashItem: (id: string, versionId: string) =>
      request<DocTrashPurgeResponse>(
        `/api/doc-workspaces/${encodeURIComponent(id)}/trash/${encodeURIComponent(versionId)}`,
        {
          method: 'DELETE',
        },
      ),

    emptyDocWorkspaceTrash: (id: string) =>
      request<DocTrashPurgeResponse>(
        `/api/doc-workspaces/${encodeURIComponent(id)}/trash`,
        {
          method: 'DELETE',
        },
      ),

    undoPlannerTurn: (chatId: string, turnId: string, body?: UndoTurnRequest) =>
      request<UndoTurnResponse>(
        `/api/planner/chats/${encodeURIComponent(chatId)}/turns/${encodeURIComponent(turnId)}/undo`,
        {
          method: 'POST',
          body: JSON.stringify(body ?? {}),
        },
      ),

    previewDocWorkspaceFile: (id: string, filePath: string) =>
      request<DocFilePreviewResponse>(
        `/api/doc-workspaces/${encodeURIComponent(id)}/files/preview?path=${encodeURIComponent(filePath)}`,
      ),

    searchDocWorkspace: (
      id: string,
      params: { q: string; path?: string; kind?: DocFileKind; limit?: number },
    ) => {
      const qs = new URLSearchParams();
      qs.set('q', params.q);
      if (params.path) qs.set('path', params.path);
      if (params.kind) qs.set('kind', params.kind);
      if (params.limit !== undefined) qs.set('limit', String(params.limit));
      return request<DocWorkspaceSearchResponse>(
        `/api/doc-workspaces/${encodeURIComponent(id)}/search?${qs.toString()}`,
      );
    },

    createDocWorkspaceBrief: (id: string, content?: string) =>
      request<{ path: string; content: string; created: boolean }>(
        `/api/doc-workspaces/${encodeURIComponent(id)}/brief`,
        {
          method: 'POST',
          body: JSON.stringify(content !== undefined ? { content } : {}),
        },
      ),

    uploadDocWorkspaceFile: (id: string, file: File, opts?: { dir?: string; name?: string; signal?: AbortSignal }) => {
      const qs = new URLSearchParams();
      if (opts?.dir) qs.set('dir', opts.dir);
      qs.set('name', opts?.name || file.name || 'file');
      return request<DocFileEntry>(
        `/api/doc-workspaces/${encodeURIComponent(id)}/files/upload?${qs.toString()}`,
        {
          method: 'POST',
          body: file,
          headers: { 'content-type': file.type || 'application/octet-stream' },
          ...(opts?.signal ? { signal: opts.signal } : {}),
        },
      );
    },

    docWorkspaceFileDownloadUrl: (id: string, filePath: string, inline = false) =>
      hostUrl(
        endpoint,
        `/api/doc-workspaces/${encodeURIComponent(id)}/files/download?path=${encodeURIComponent(filePath)}${inline ? '&inline=1' : ''}`,
      ),

    docWorkspaceZipUrl: (id: string, dirPath = '') =>
      hostUrl(
        endpoint,
        `/api/doc-workspaces/${encodeURIComponent(id)}/files/zip${dirPath ? `?path=${encodeURIComponent(dirPath)}` : ''}`,
      ),

    // ---- PA-188: Notes Vaults -----------------------------------------------

    listVaults: () => request<NoteVaultListResponse>('/api/notes/vaults'),

    getVault: (id: string) => request<NoteVaultInfo>(`/api/notes/vaults/${encodeURIComponent(id)}`),

    createVault: (input: CreateVaultRequest) =>
      request<NoteVaultInfo>('/api/notes/vaults', {
        method: 'POST',
        body: JSON.stringify(input),
      }),

    updateVault: (id: string, patch: UpdateVaultRequest) =>
      request<NoteVaultInfo>(`/api/notes/vaults/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify(patch),
      }),

    removeVault: (id: string) =>
      request<void>(`/api/notes/vaults/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      }),

    getVaultTree: (id: string) =>
      request<NoteVaultTreeResponse>(`/api/notes/vaults/${encodeURIComponent(id)}/tree`),

    setNotePin: (id: string, body: SetNotePinRequest) =>
      request<SetNotePinResponse>(`/api/notes/vaults/${encodeURIComponent(id)}/pin`, {
        method: 'POST',
        body: JSON.stringify(body),
      }),

    setNoteStar: (id: string, body: SetNoteStarRequest) =>
      request<SetNoteStarResponse>(`/api/notes/vaults/${encodeURIComponent(id)}/star`, {
        method: 'POST',
        body: JSON.stringify(body),
      }),

    /** PA-191 (Notes 4): structured coding-agent sessions + Pocket Agent chats for this vault. */
    listVaultChats: (id: string) =>
      request<NoteVaultChatsResponse>(`/api/notes/vaults/${encodeURIComponent(id)}/chats`),

    /** PA-192 (Notes 5): search across all Notes vaults or a named subset (read-only). */
    searchNotes: (body: NotesSearchRequest) =>
      request<NotesSearchResponse>('/api/notes/search', {
        method: 'POST',
        body: JSON.stringify(body),
      }),

    readNote: (id: string, notePath: string) =>
      request<NoteDocumentResponse>(
        `/api/notes/vaults/${encodeURIComponent(id)}/note?path=${encodeURIComponent(notePath)}`,
      ),

    createNote: (id: string, input: CreateNoteRequest) =>
      request<NoteDocumentResponse>(`/api/notes/vaults/${encodeURIComponent(id)}/note`, {
        method: 'POST',
        body: JSON.stringify(input),
      }),

    saveNote: (id: string, input: SaveNoteRequest, opts?: { keepalive?: boolean }) =>
      request<SaveNoteResponse>(`/api/notes/vaults/${encodeURIComponent(id)}/note`, {
        method: 'PUT',
        body: JSON.stringify(input),
        ...(opts?.keepalive ? { keepalive: true } : {}),
      }),

    /** PA-189: Stream live file/tree/watcher events for a notes vault. */
    subscribeVaultEvents: (
      id: string,
      onEvent: (event: NoteVaultEvent) => void,
      signal?: AbortSignal,
    ): Promise<void> =>
      streamGetSseAt<NoteVaultEvent>(
        endpoint,
        `/api/notes/vaults/${encodeURIComponent(id)}/events`,
        onEvent,
        signal,
      ),

    /** PA-189: Trigger an immediate rescan and retry live watching if degraded. */
    rescanVault: (id: string) =>
      request<RescanVaultResponse>(`/api/notes/vaults/${encodeURIComponent(id)}/rescan`, {
        method: 'POST',
      }),

    /** Clear any degraded embedding error and resume background semantic indexing for a vault. */
    retryVaultIndexing: (id: string) =>
      request<NoteVaultInfo>(`/api/notes/vaults/${encodeURIComponent(id)}/index/retry`, {
        method: 'POST',
        body: '{}',
      }),

    /** PA-190: Read fresh git sync status (refreshes local ahead/behind/dirty). */
    getVaultSyncStatus: (id: string) =>
      request<VaultSyncStatus>(`/api/notes/vaults/${encodeURIComponent(id)}/sync`),

    /** PA-190: Manual "Sync now" trigger for a notes vault. */
    syncVaultNow: (id: string) =>
      request<TriggerVaultSyncResponse>(`/api/notes/vaults/${encodeURIComponent(id)}/sync`, {
        method: 'POST',
      }),

    /** PA-190: Inspect both sides of every conflicted file after a paused rebase conflict. */
    getVaultSyncConflicts: (id: string) =>
      request<VaultSyncConflictsResponse>(
        `/api/notes/vaults/${encodeURIComponent(id)}/sync/conflicts`,
      ),

    /** PA-190: Complete conflict resolution with explicit per-file choices. */
    resolveVaultSyncConflicts: (id: string, body: ResolveVaultSyncConflictsRequest) =>
      request<TriggerVaultSyncResponse>(
        `/api/notes/vaults/${encodeURIComponent(id)}/sync/conflicts/resolve`,
        {
          method: 'POST',
          body: JSON.stringify(body),
        },
      ),

    /** PA-190: List linked `.worktrees/*` reorganization branches for a notes vault. */
    listVaultWorktrees: (id: string) =>
      request<VaultWorktreesResponse>(`/api/notes/vaults/${encodeURIComponent(id)}/worktrees`),

    /** PA-190: Create an opt-in `.worktrees/<branch>` checkout for a large vault change. */
    createVaultWorktree: (id: string, body: CreateVaultWorktreeRequest) =>
      request<VaultWorktreeInfo>(`/api/notes/vaults/${encodeURIComponent(id)}/worktrees`, {
        method: 'POST',
        body: JSON.stringify(body),
      }),

    /** PA-190: Preview commits and unified diff for a vault worktree before merge. */
    getVaultWorktreeDiff: (id: string, branch: string) =>
      request<VaultWorktreeDiffResponse>(
        `/api/notes/vaults/${encodeURIComponent(id)}/worktrees/diff?branch=${encodeURIComponent(branch)}`,
      ),

    /** PA-190: Merge a vault worktree into main and sync to remote. */
    mergeVaultWorktree: (id: string, body: MergeVaultWorktreeRequest) =>
      request<MergeVaultWorktreeResponse>(
        `/api/notes/vaults/${encodeURIComponent(id)}/worktrees/merge`,
        {
          method: 'POST',
          body: JSON.stringify(body),
        },
      ),

    /** PA-190: Discard an unwanted vault worktree and its local branch. */
    discardVaultWorktree: (id: string, body: DiscardVaultWorktreeRequest) =>
      request<void>(`/api/notes/vaults/${encodeURIComponent(id)}/worktrees/discard`, {
        method: 'POST',
        body: JSON.stringify(body),
      }),

    /** PA-193 (Notes 6): Linked backlinks and unlinked mentions for a note in a vault. */
    getVaultBacklinks: (
      id: string,
      notePath: string,
      opts?: { includeUnlinked?: boolean; limit?: number },
    ) => {
      const qs = new URLSearchParams({ path: notePath });
      if (opts?.includeUnlinked === false) qs.set('includeUnlinked', 'false');
      if (opts?.limit !== undefined) qs.set('limit', String(opts.limit));
      return request<NoteBacklinksResponse>(
        `/api/notes/vaults/${encodeURIComponent(id)}/backlinks?${qs.toString()}`,
      );
    },

    /** PA-211 (Notes v2 9): Local link graph neighborhood (incoming & outgoing links) for a note. */
    getVaultLocalLinks: (id: string, notePath: string, opts?: { limit?: number }) => {
      const qs = new URLSearchParams({ path: notePath });
      if (opts?.limit !== undefined) qs.set('limit', String(opts.limit));
      return request<NoteLocalLinksResponse>(
        `/api/notes/vaults/${encodeURIComponent(id)}/links?${qs.toString()}`,
      );
    },

    /** PA-193 (Notes 6): Nested tag counts for a vault, optionally filtered to one tag's matching paths. */
    getVaultTags: (id: string, tag?: string) => {
      const qs = tag ? `?tag=${encodeURIComponent(tag)}` : '';
      return request<VaultTagsResponse>(`/api/notes/vaults/${encodeURIComponent(id)}/tags${qs}`);
    },

    /** PA-193 (Notes 6): Indexed note titles, aliases, tags, and paths for the Quick Switcher. */
    listVaultIndexNotes: (id: string) =>
      request<VaultIndexNotesResponse>(`/api/notes/vaults/${encodeURIComponent(id)}/index/notes`),

    /** PA-203 (Notes v2): Read `.pocketagent-notes/vault.json` config and version compatibility status. */
    getVaultConfig: (id: string) =>
      request<VaultConfigResponse>(`/api/notes/vaults/${encodeURIComponent(id)}/config`),

    /** PA-203 (Notes v2): Keyed patch to `.pocketagent-notes/vault.json` with optimistic-concurrency `baseVersion`. */
    patchVaultConfig: (id: string, body: PatchVaultConfigRequest) =>
      request<VaultConfigResponse>(`/api/notes/vaults/${encodeURIComponent(id)}/config`, {
        method: 'PATCH',
        body: JSON.stringify(body),
      }),

    /** PA-205 (Notes v2 3): Resolved icons map, discovered Iconize packs, custom SVGs, and preloaded data URLs. */
    getVaultIcons: (id: string) =>
      request<VaultIconsResponse>(`/api/notes/vaults/${encodeURIComponent(id)}/icons`),

    /** PA-205 (Notes v2 3): Search vault Iconize packs and custom SVGs for the icon picker. */
    searchVaultIconCatalog: (id: string, opts?: { q?: string; pack?: string; limit?: number }) => {
      const qs = new URLSearchParams();
      if (opts?.q) qs.set('q', opts.q);
      if (opts?.pack) qs.set('pack', opts.pack);
      if (opts?.limit !== undefined) qs.set('limit', String(opts.limit));
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      return request<VaultIconCatalogResponse>(
        `/api/notes/vaults/${encodeURIComponent(id)}/icons/catalog${suffix}`,
      );
    },

    /** PA-205 (Notes v2 3): Batch fetch sanitized SVG data URLs for picker previews or un-preloaded icons. */
    getVaultIconSvgBatch: (id: string, body: VaultIconSvgBatchRequest) =>
      request<VaultIconSvgBatchResponse>(`/api/notes/vaults/${encodeURIComponent(id)}/icons/svg-batch`, {
        method: 'POST',
        body: JSON.stringify(body),
      }),

    /** PA-205 (Notes v2 3): Upload a custom SVG icon to `.pocketagent-notes/icons/<name>.svg`. */
    uploadVaultCustomIcon: (id: string, body: UploadCustomIconRequest) =>
      request<UploadCustomIconResponse>(`/api/notes/vaults/${encodeURIComponent(id)}/icons/custom`, {
        method: 'POST',
        body: JSON.stringify(body),
      }),

    /** PA-205 (Notes v2 3): Delete an uploaded custom SVG icon. */
    deleteVaultCustomIcon: (id: string, name: string) =>
      request<void>(`/api/notes/vaults/${encodeURIComponent(id)}/icons/custom/${encodeURIComponent(name)}`, {
        method: 'DELETE',
      }),

    /** PA-205 (Notes v2 3): Set or remove an icon on a note/file (frontmatter splice for Markdown, vault.json for non-md). */
    setVaultFileIcon: (id: string, body: SetNoteFileIconRequest) =>
      request<SetNoteFileIconResponse>(`/api/notes/vaults/${encodeURIComponent(id)}/icons/file`, {
        method: 'PUT',
        body: JSON.stringify(body),
      }),

    /** PA-203 (Notes v2): Query indexed Markdown tasks using Tasks plugin query syntax. */
    queryVaultTasks: (id: string, query = '', limit?: number) => {
      const qs = new URLSearchParams();
      if (query) qs.set('query', query);
      if (limit !== undefined) qs.set('limit', String(limit));
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      return request<NoteTasksQueryResponse>(
        `/api/notes/vaults/${encodeURIComponent(id)}/tasks${suffix}`,
      );
    },

    /** PA-203 (Notes v2): Toggle a single Markdown task line with `baseVersion` (handling completion date & recurrence). */
    toggleVaultTask: (id: string, body: ToggleNoteTaskRequest) =>
      request<ToggleNoteTaskResponse>(`/api/notes/vaults/${encodeURIComponent(id)}/tasks/toggle`, {
        method: 'POST',
        body: JSON.stringify(body),
      }),

    /** PA-203 (Notes v2): Update fields/text/status on a single Markdown task line with `baseVersion`. */
    updateVaultTask: (id: string, body: UpdateNoteTaskRequest) =>
      request<UpdateNoteTaskResponse>(`/api/notes/vaults/${encodeURIComponent(id)}/tasks/update`, {
        method: 'POST',
        body: JSON.stringify(body),
      }),

    /** PA-282 (Notes Annotations 2/5): List annotations and sidecar version/state for one note. */
    listNoteAnnotations: (id: string, notePath: string, signal?: AbortSignal) =>
      request<NoteAnnotationsListResponse>(
        `/api/notes/vaults/${encodeURIComponent(id)}/annotations?path=${encodeURIComponent(notePath)}`,
        signal ? { signal } : undefined,
      ),

    /** PA-282 (Notes Annotations 2/5): List vault-wide annotation index rows. */
    listAllVaultAnnotations: (id: string, opts?: { kind?: NoteAnnotationKind; limit?: number }) => {
      const qs = new URLSearchParams({ all: '1' });
      if (opts?.kind) qs.set('kind', opts.kind);
      if (opts?.limit !== undefined) qs.set('limit', String(opts.limit));
      return request<NoteAnnotationsAllResponse>(
        `/api/notes/vaults/${encodeURIComponent(id)}/annotations?${qs.toString()}`,
      );
    },

    /** PA-282 (Notes Annotations 2/5): Create an annotation on a note with optimistic concurrency `baseVersion`. */
    createNoteAnnotation: (
      id: string,
      body: CreateNoteAnnotationRequest,
      opts?: { keepalive?: boolean },
    ) =>
      request<NoteAnnotationMutationResponse>(
        `/api/notes/vaults/${encodeURIComponent(id)}/annotations`,
        {
          method: 'POST',
          body: JSON.stringify(body),
          ...(opts?.keepalive ? { keepalive: true } : {}),
        },
      ),

    /** PA-282 (Notes Annotations 2/5): Update an annotation (fields or re-attached anchor) with `baseVersion`. */
    updateNoteAnnotation: (
      id: string,
      annId: string,
      body: UpdateNoteAnnotationRequest,
      opts?: { keepalive?: boolean },
    ) =>
      request<NoteAnnotationMutationResponse>(
        `/api/notes/vaults/${encodeURIComponent(id)}/annotations/${encodeURIComponent(annId)}`,
        {
          method: 'PATCH',
          body: JSON.stringify(body),
          ...(opts?.keepalive ? { keepalive: true } : {}),
        },
      ),

    /** PA-283 (Notes Annotations 3/5): Batch-refresh annotation anchors after editor save with `baseVersion`. */
    batchUpdateNoteAnnotations: (id: string, body: BatchUpdateNoteAnnotationsRequest) =>
      request<NoteAnnotationsBatchMutationResponse>(
        `/api/notes/vaults/${encodeURIComponent(id)}/annotations`,
        {
          method: 'PATCH',
          body: JSON.stringify(body),
        },
      ),

    /** PA-282 (Notes Annotations 2/5): Soft-delete (tombstone) an annotation with `baseVersion`. */
    deleteNoteAnnotation: (id: string, annId: string, body: DeleteNoteAnnotationRequest) =>
      request<NoteAnnotationDeleteResponse>(
        `/api/notes/vaults/${encodeURIComponent(id)}/annotations/${encodeURIComponent(annId)}`,
        {
          method: 'DELETE',
          body: JSON.stringify(body),
        },
      ),

    /** PA-296 (Ink Notebooks 1): Import a local PDF into a vault as a new `<name>.ink.md` notebook. */
    importInkNotebookPdf: (
      id: string,
      file: File | Blob,
      opts: { name: string; dir?: string; pdfName?: string; signal?: AbortSignal },
    ) => {
      const qs = new URLSearchParams({ name: opts.name });
      if (opts.dir) qs.set('dir', opts.dir);
      const pdfName = opts.pdfName ?? (file instanceof File ? file.name : undefined);
      if (pdfName) qs.set('pdfName', pdfName);
      return request<InkNotebookCreateResponse>(
        `/api/notes/vaults/${encodeURIComponent(id)}/notebooks/import-pdf?${qs.toString()}`,
        {
          method: 'POST',
          body: file,
          headers: { 'content-type': 'application/pdf' },
          ...(opts.signal ? { signal: opts.signal } : {}),
        },
      );
    },

    /** PA-296 (Ink Notebooks 1): Create a new `<name>.ink.md` notebook backed by an existing vault PDF. */
    createInkNotebookFromPdf: (id: string, body: CreateInkNotebookFromPdfRequest) =>
      request<InkNotebookCreateResponse>(
        `/api/notes/vaults/${encodeURIComponent(id)}/notebooks`,
        {
          method: 'POST',
          body: JSON.stringify(body),
        },
      ),

    /** PA-300 (Ink Notebooks 5): Create a PDF, generated planner, or blank/paper ink notebook. */
    createInkNotebook: (id: string, body: CreateInkNotebookRequest) =>
      request<InkNotebookCreateResponse>(
        `/api/notes/vaults/${encodeURIComponent(id)}/notebooks`,
        {
          method: 'POST',
          body: JSON.stringify(body),
        },
      ),

    /** PA-300 (Ink Notebooks 5): Add, duplicate, delete, reorder, or change template on paper notebook pages. */
    managePaperNotebookPages: (id: string, body: ManagePaperNotebookPagesRequest) =>
      request<ManagePaperNotebookPagesResponse>(
        `/api/notes/vaults/${encodeURIComponent(id)}/notebooks/manage-pages`,
        {
          method: 'POST',
          body: JSON.stringify(body),
        },
      ),

    /** Hide or restore pages in a PDF-backed ink notebook view without modifying the underlying PDF. */
    managePdfNotebookPages: (id: string, body: ManagePdfNotebookPagesRequest) =>
      request<ManagePdfNotebookPagesResponse>(
        `/api/notes/vaults/${encodeURIComponent(id)}/notebooks/manage-pdf-pages`,
        {
          method: 'POST',
          body: JSON.stringify(body),
        },
      ),

    /** Bookmark / flag or unflag a page in an ink notebook. */
    setInkNotebookPageFlagged: (id: string, body: ToggleNotebookFlagRequest) =>
      request<ToggleNotebookFlagResponse>(
        `/api/notes/vaults/${encodeURIComponent(id)}/notebooks/flag-page`,
        {
          method: 'POST',
          body: JSON.stringify(body),
        },
      ),

    /** PA-296 / PA-300: List written-on sparse page files (`page-NNNN.json`, `<dateKey>.json`, `p_<id>.json`) for a notebook. */
    listInkNotebookPages: (id: string, notebookPath: string, signal?: AbortSignal) =>
      request<InkNotebookPagesListResponse>(
        `/api/notes/vaults/${encodeURIComponent(id)}/notebooks/pages?path=${encodeURIComponent(notebookPath)}`,
        signal ? { signal } : undefined,
      ),

    /** PA-296 / PA-300: Read a single notebook page (by 1-based page number or `pageKey`) or sparse empty state. */
    readInkNotebookPage: (
      id: string,
      notebookPath: string,
      page: number,
      signalOrOpts?: AbortSignal | { pageKey?: string; signal?: AbortSignal },
    ) => {
      const pageKey =
        signalOrOpts && !(signalOrOpts instanceof AbortSignal) ? signalOrOpts.pageKey : undefined;
      const signal =
        signalOrOpts instanceof AbortSignal ? signalOrOpts : signalOrOpts?.signal;
      const qs = new URLSearchParams({ path: notebookPath, page: String(page) });
      if (pageKey) qs.set('pageKey', pageKey);
      return request<InkNotebookPageReadResponse>(
        `/api/notes/vaults/${encodeURIComponent(id)}/notebooks/page?${qs.toString()}`,
        signal ? { signal } : undefined,
      );
    },

    /** PA-296 (Ink Notebooks 1): Save a single notebook page (`page-NNNN.json`) with optimistic `baseVersion`. */
    saveInkNotebookPage: (
      id: string,
      body: SaveInkNotebookPageRequest,
      opts?: { keepalive?: boolean },
    ) =>
      request<SaveInkNotebookPageResponse>(
        `/api/notes/vaults/${encodeURIComponent(id)}/notebooks/page`,
        {
          method: 'PUT',
          body: JSON.stringify(body),
          ...(opts?.keepalive ? { keepalive: true } : {}),
        },
      ),

    /** PA-297 (Ink Notebooks 2): Detect planner dates (page labels / text / link graph / manual rule). */
    detectInkNotebookDates: (id: string, body: DetectNotebookDatesRequest) =>
      request<DetectNotebookDatesResponse>(
        `/api/notes/vaults/${encodeURIComponent(id)}/notebooks/detect-dates`,
        { method: 'POST', body: JSON.stringify(body) },
      ),

    /** PA-297 (Ink Notebooks 2): Update/confirm notebook page date mapping or region overrides. */
    updateInkNotebookDates: (id: string, body: UpdateNotebookDatesRequest) =>
      request<{
        ok: true;
        notebookPath: string;
        version: string;
        pageDates: Record<string, InkNotebookPageDate>;
        datesConfirmed: boolean;
      }>(`/api/notes/vaults/${encodeURIComponent(id)}/notebooks/dates`, {
        method: 'PATCH',
        body: JSON.stringify(body),
      }),

    /** PA-297 / PA-300: Fetch derived or native layout regions for a notebook page or date. */
    getInkNotebookLayout: (
      id: string,
      notebookPath: string,
      opts?: { page?: number; pageKey?: string; date?: string; view?: string; signal?: AbortSignal },
    ) => {
      const qs = new URLSearchParams({ path: notebookPath });
      if (opts?.page !== undefined) qs.set('page', String(opts.page));
      if (opts?.pageKey) qs.set('pageKey', opts.pageKey);
      if (opts?.date) qs.set('date', opts.date);
      if (opts?.view) qs.set('view', opts.view);
      return request<NotebookLayoutResponse>(
        `/api/notes/vaults/${encodeURIComponent(id)}/notebooks/layout?${qs.toString()}`,
        opts?.signal ? { signal: opts.signal } : undefined,
      );
    },

    /** PA-297 (Ink Notebooks 2): Resolve cross-links between daily note and planner pages for a date. */
    getInkNotebookDailyLinks: (id: string, date?: string, signal?: AbortSignal) => {
      const qs = new URLSearchParams();
      if (date) qs.set('date', date);
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (tz) qs.set('timeZone', tz);
      qs.set('timezoneOffsetMinutes', String(-new Date().getTimezoneOffset()));
      return request<NotebookDailyCrossLinksResponse>(
        `/api/notes/vaults/${encodeURIComponent(id)}/notebooks/daily-links?${qs.toString()}`,
        signal ? { signal: signal } : undefined,
      );
    },

    /** PA-298 (Ink Notebooks 3): Per-vault handwriting recognition status & model/provider disclosure. */
    getInkRecognitionStatus: (id: string, signal?: AbortSignal) =>
      request<InkRecognitionStatusResponse>(
        `/api/notes/vaults/${encodeURIComponent(id)}/notebooks/recognition-status`,
        signal ? { signal } : undefined,
      ),

    /** PA-298 / PA-300: Read cached recognized ink groups for one notebook page. */
    getInkNotebookPageRecognition: (
      id: string,
      notebookPath: string,
      page: number,
      signalOrOpts?: AbortSignal | { pageKey?: string; signal?: AbortSignal },
    ) => {
      const pageKey =
        signalOrOpts && !(signalOrOpts instanceof AbortSignal) ? signalOrOpts.pageKey : undefined;
      const signal =
        signalOrOpts instanceof AbortSignal ? signalOrOpts : signalOrOpts?.signal;
      const qs = new URLSearchParams({ path: notebookPath, page: String(page) });
      if (pageKey) qs.set('pageKey', pageKey);
      return request<InkNotebookPageRecognitionResponse>(
        `/api/notes/vaults/${encodeURIComponent(id)}/notebooks/recognition?${qs.toString()}`,
        signal ? { signal } : undefined,
      );
    },

    /** PA-298 / PA-300: Trigger recognition for one page or backfill all notebooks in a vault. */
    recognizeInkNotebook: (
      id: string,
      body: { path: string; page: number; pageKey?: string } | { backfill: true },
    ) =>
      request<{
        ok: boolean;
        queued?: number;
        totalGroups?: number;
        recognizedFromModel?: number;
        fromCacheCount?: number;
      }>(`/api/notes/vaults/${encodeURIComponent(id)}/notebooks/recognize`, {
        method: 'POST',
        body: JSON.stringify(body),
      }),

    /** PA-298 (Ink Notebooks 3): Lasso → Convert to text (uses cache or vision model if enabled on vault). */
    convertInkToText: (id: string, body: ConvertInkToTextRequest) =>
      request<ConvertInkToTextResponse>(
        `/api/notes/vaults/${encodeURIComponent(id)}/notebooks/convert-to-text`,
        {
          method: 'POST',
          body: JSON.stringify(body),
        },
      ),

    /** PA-297 (Ink Notebooks 2): Host-wide sticker / clipart library list & URL helper. */
    listClipart: (query?: Partial<ClipartListQuery>, signal?: AbortSignal) => {
      const qs = new URLSearchParams();
      if (query?.q) qs.set('q', query.q);
      if (query?.occasion) qs.set('occasion', query.occasion);
      if (query?.category) qs.set('category', query.category);
      if (query?.pack) qs.set('pack', query.pack);
      if (query?.limit !== undefined) qs.set('limit', String(query.limit));
      const suffix = qs.toString();
      return request<ClipartListResponse>(
        suffix ? `/api/clipart?${suffix}` : '/api/clipart',
        signal ? { signal } : undefined,
      );
    },

    clipartFileUrl: (stickerId: string): string =>
      hostUrl(endpoint, `/api/clipart/${encodeURIComponent(stickerId)}/file`),

    /** PA-299: Closed-allowlist remote sticker search (Iconify / Openclipart, free licenses only). */
    searchRemoteClipart: (
      params: { source: RemoteStickerSource; q: string; limit?: number; prefix?: string },
      signal?: AbortSignal,
    ) => {
      const qs = new URLSearchParams({ source: params.source, q: params.q });
      if (params.limit) qs.set('limit', String(params.limit));
      if (params.prefix) qs.set('prefix', params.prefix);
      return request<RemoteStickerSearchResponse>(
        `/api/clipart/remote/search?${qs.toString()}`,
        signal ? { signal } : undefined,
      );
    },

    clipartRemotePreviewUrl: (
      params:
        | { source: 'iconify'; prefix: string; name: string }
        | { source: 'openclipart'; id: string },
    ): string => {
      const qs = new URLSearchParams({ source: params.source });
      if (params.source === 'iconify') {
        qs.set('prefix', params.prefix);
        qs.set('name', params.name);
      } else {
        qs.set('id', params.id);
      }
      return hostUrl(endpoint, `/api/clipart/remote/preview?${qs.toString()}`);
    },

    downloadRemoteClipart: (body: DownloadRemoteStickerRequest) =>
      request<DownloadRemoteStickerResponse>('/api/clipart/remote/download', {
        method: 'POST',
        body: JSON.stringify(body),
      }),

    getStickerGenerateStatus: (signal?: AbortSignal) =>
      request<StickerGenerateStatusResponse>(
        '/api/clipart/generate/status',
        signal ? { signal } : undefined,
      ),

    generateClipartSticker: (body: GenerateStickerRequest) =>
      request<GenerateStickerResponse>('/api/clipart/generate', {
        method: 'POST',
        body: JSON.stringify(body),
      }),

    getClipartNotice: () => request<{ content: string }>('/api/clipart/notice'),

    updateClipartSticker: (stickerId: string, patch: UpdateClipartStickerRequest) =>
      request<{ sticker: ClipartSticker }>(`/api/clipart/${encodeURIComponent(stickerId)}`, {
        method: 'PATCH',
        body: JSON.stringify(patch),
      }),

    deleteClipartSticker: (stickerId: string) =>
      request<{ ok: true }>(`/api/clipart/${encodeURIComponent(stickerId)}`, {
        method: 'DELETE',
      }),

    updateClipartPrefs: (body: ClipartPrefsUpdateRequest) =>
      request<{ recentIds: string[]; favoriteIds: string[] }>('/api/clipart/prefs', {
        method: 'POST',
        body: JSON.stringify(body),
      }),

    autoTagClipartSticker: (stickerId: string) =>
      request<{ sticker: ClipartSticker; modelUsed: string }>(
        `/api/clipart/${encodeURIComponent(stickerId)}/auto-tag`,
        { method: 'POST', body: JSON.stringify({}) },
      ),

    importClipartRaw: (
      file: File | Blob,
      opts: { fileName: string; pack?: string; license?: string; attribution?: string; autoTag?: boolean },
    ) => {
      const qs = new URLSearchParams({ fileName: opts.fileName });
      if (opts.pack) qs.set('pack', opts.pack);
      if (opts.license) qs.set('license', opts.license);
      if (opts.attribution) qs.set('attribution', opts.attribution);
      if (opts.autoTag) qs.set('autoTag', 'true');
      return request<ClipartImportResponse>(`/api/clipart/import-raw?${qs.toString()}`, {
        method: 'POST',
        body: file,
        headers: { 'content-type': 'application/octet-stream' },
      });
    },

    importClipartZip: (
      file: File | Blob,
      opts?: { pack?: string; license?: string; attribution?: string; autoTag?: boolean },
    ) => {
      const qs = new URLSearchParams();
      if (opts?.pack) qs.set('pack', opts.pack);
      if (opts?.license) qs.set('license', opts.license);
      if (opts?.attribution) qs.set('attribution', opts.attribution);
      if (opts?.autoTag) qs.set('autoTag', 'true');
      const suffix = qs.toString();
      return request<ClipartImportResponse>(
        suffix ? `/api/clipart/import-zip?${suffix}` : '/api/clipart/import-zip',
        {
          method: 'POST',
          body: file,
          headers: { 'content-type': 'application/zip' },
        },
      );
    },

    importClipartPdf: (
      file: File | Blob,
      opts?: { pack?: string; license?: string; attribution?: string; autoTag?: boolean; maxPages?: number; maxImages?: number },
    ) => {
      const qs = new URLSearchParams();
      if (opts?.pack) qs.set('pack', opts.pack);
      if (opts?.license) qs.set('license', opts.license);
      if (opts?.attribution) qs.set('attribution', opts.attribution);
      if (opts?.autoTag) qs.set('autoTag', 'true');
      if (opts?.maxPages) qs.set('maxPages', String(opts.maxPages));
      if (opts?.maxImages) qs.set('maxImages', String(opts.maxImages));
      const suffix = qs.toString();
      return request<ClipartImportResponse>(
        suffix ? `/api/clipart/import-pdf?${suffix}` : '/api/clipart/import-pdf',
        {
          method: 'POST',
          body: file,
          headers: { 'content-type': 'application/pdf' },
        },
      );
    },

    stageClipartInVault: (vaultId: string, stickerId: string, embedWidth?: number) =>
      request<StageStickerInVaultResponse>(
        `/api/notes/vaults/${encodeURIComponent(vaultId)}/clipart/stage`,
        {
          method: 'POST',
          body: JSON.stringify({ stickerId, ...(embedWidth ? { embedWidth } : {}) }),
        },
      ),

    getVaultHolidays: (
      vaultId: string,
      opts?: { year?: number; regions?: string[]; includeObservances?: boolean; signal?: AbortSignal },
    ) => {
      const qs = new URLSearchParams();
      if (opts?.year !== undefined) qs.set('year', String(opts.year));
      if (opts?.regions?.length) qs.set('regions', opts.regions.join(','));
      if (opts?.includeObservances !== undefined) {
        qs.set('includeObservances', String(opts.includeObservances));
      }
      const suffix = qs.toString();
      return request<ListHolidaysResponse>(
        `/api/notes/vaults/${encodeURIComponent(vaultId)}/holidays${suffix ? `?${suffix}` : ''}`,
        opts?.signal ? { signal: opts.signal } : undefined,
      );
    },

    /** PA-286 (Notes Annotations 6/6): Stream context-aware Fast AI translation for a note selection. */
    translateNoteSelection: (
      id: string,
      body: NoteTranslateRequest,
      onEvent: (event: NoteTranslateSseEvent) => void,
      signal?: AbortSignal,
    ): Promise<void> =>
      streamSseAt<NoteTranslateSseEvent>(
        endpoint,
        `/api/notes/vaults/${encodeURIComponent(id)}/translate`,
        body,
        onEvent,
        signal,
      ),

    /** PA-193 (Notes 6): Preview inbound link rewrites before confirming a rename or move. */
    previewVaultRename: (id: string, body: NoteRenamePreviewRequest) =>
      request<NoteRenamePreviewResponse>(
        `/api/notes/vaults/${encodeURIComponent(id)}/rename/preview`,
        {
          method: 'POST',
          body: JSON.stringify(body),
        },
      ),

    /** PA-193 (Notes 6): Rename or move a note/folder and rewrite inbound links as one versioned change. */
    renameVaultEntry: (id: string, body: NoteRenameRequest) =>
      request<NoteRenameResponse>(`/api/notes/vaults/${encodeURIComponent(id)}/rename`, {
        method: 'POST',
        body: JSON.stringify(body),
      }),

    /** PA-193 (Notes 6): Undo a single versioned vault rename/link-update batch. */
    undoVaultChange: (id: string, changeId: string, body?: UndoVaultChangeRequest) =>
      request<UndoVaultChangeResponse>(
        `/api/notes/vaults/${encodeURIComponent(id)}/changes/${encodeURIComponent(changeId)}/undo`,
        {
          method: 'POST',
          body: JSON.stringify(body ?? {}),
        },
      ),

    /**
     * PA-194 (Notes 7): Upload a pasted/dropped image into the vault's
     * `.obsidian/app.json` attachment folder through server-side attachment
     * landing rules.
     */
    uploadNoteAttachment: (
      id: string,
      file: File,
      opts?: { notePath?: string; name?: string; signal?: AbortSignal },
    ) => {
      const qs = new URLSearchParams();
      qs.set('name', opts?.name || file.name || 'pasted-image.png');
      if (opts?.notePath) qs.set('notePath', opts.notePath);
      return request<NoteAttachmentUploadResponse>(
        `/api/notes/vaults/${encodeURIComponent(id)}/attachments?${qs.toString()}`,
        {
          method: 'POST',
          body: file,
          headers: { 'content-type': file.type || 'application/octet-stream' },
          ...(opts?.signal ? { signal: opts.signal } : {}),
        },
      );
    },

    /**
     * PA-195 (Notes 8) & PA-206: Quick capture to today's Obsidian daily note,
     * a new note in `doc_workspaces.inbox_dir`, or a quick task in a Kanban
     * board lane / daily note heading.
     */
    captureNote: (id: string, body: NoteCaptureRequest) =>
      request<NoteCaptureResponse>(`/api/notes/vaults/${encodeURIComponent(id)}/capture`, {
        method: 'POST',
        body: JSON.stringify(body),
      }),

    /**
     * PA-330 (Notes Knowledge Studio, Phase 4): SSRF-safe URL & arXiv paper
     * clipper landing clean, deduplicated Markdown with YAML frontmatter into `raw/`.
     */
    clipUrl: (id: string, body: ClipUrlRequest) =>
      request<ClipUrlResponse>(`/api/notes/vaults/${encodeURIComponent(id)}/clip`, {
        method: 'POST',
        body: JSON.stringify(body),
      }),

    /**
     * PA-327 / PA-332 (Notes Knowledge Studio): Idempotent starter folder &
     * roadmap scaffolder (`POST /api/notes/vaults/:id/knowledge/scaffold`).
     */
    scaffoldKnowledgeVault: (id: string, body?: Partial<ScaffoldKnowledgeVaultRequest>) =>
      request<ScaffoldKnowledgeVaultResponse>(
        `/api/notes/vaults/${encodeURIComponent(id)}/knowledge/scaffold`,
        {
          method: 'POST',
          body: JSON.stringify(body ?? {}),
        },
      ),

    /**
     * PA-329 / PA-332 (Notes Knowledge Studio): Derived SQLite vault health
     * diagnostics (`GET /api/notes/vaults/:id/health`).
     */
    getVaultHealth: (id: string, params?: VaultHealthQuery, signal?: AbortSignal) => {
      const qs = new URLSearchParams();
      if (params?.prefix) qs.set('prefix', params.prefix);
      if (params?.staleDays !== undefined) qs.set('staleDays', String(params.staleDays));
      if (params?.limit !== undefined) qs.set('limit', String(params.limit));
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      return request<VaultHealthResponse>(
        `/api/notes/vaults/${encodeURIComponent(id)}/health${suffix}`,
        signal ? { signal } : undefined,
      );
    },

    /**
     * PA-329 / PA-332 (Notes Knowledge Studio): Derived learning progress,
     * due reviews, unlocked next lessons, and optional `noteContext`
     * (`GET /api/notes/vaults/:id/learning/status`).
     */
    getVaultLearningStatus: (
      id: string,
      params?: VaultLearningStatusQuery,
      signal?: AbortSignal,
    ) => {
      const qs = new URLSearchParams();
      if (params?.path) qs.set('path', params.path);
      if (params?.asOf) qs.set('asOf', params.asOf);
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      return request<VaultLearningStatusResponse>(
        `/api/notes/vaults/${encodeURIComponent(id)}/learning/status${suffix}`,
        signal ? { signal } : undefined,
      );
    },

    /**
     * PA-329 / PA-332 (Notes Knowledge Studio): Surgical YAML frontmatter
     * mastery & review-date update (`PATCH /api/notes/vaults/:id/learning/mastery`).
     */
    updateNoteMastery: (id: string, body: UpdateNoteMasteryRequest) =>
      request<UpdateNoteMasteryResponse>(
        `/api/notes/vaults/${encodeURIComponent(id)}/learning/mastery`,
        {
          method: 'PATCH',
          body: JSON.stringify(body),
        },
      ),

    /**
     * PA-331 / PA-332 (Notes Knowledge Studio): Deterministic SSRF-safe feed
     * scout over configured `knowledge.sources` (`POST /api/notes/vaults/:id/feeds/fetch`).
     */
    fetchVaultFeeds: (id: string, body?: FetchVaultFeedsRequest) =>
      request<FetchVaultFeedsResponse>(
        `/api/notes/vaults/${encodeURIComponent(id)}/feeds/fetch`,
        {
          method: 'POST',
          body: JSON.stringify(body ?? {}),
        },
      ),

    /**
     * PA-331 / PA-332 (Notes Knowledge Studio): Preview up to 5 items from a
     * candidate feed source without touching `note_feed_seen` (`POST /api/notes/vaults/:id/feeds/test`).
     */
    testVaultFeed: (id: string, body: TestVaultFeedRequest) =>
      request<TestVaultFeedResponse>(
        `/api/notes/vaults/${encodeURIComponent(id)}/feeds/test`,
        {
          method: 'POST',
          body: JSON.stringify(body),
        },
      ),

    /**
     * PA-332 (Notes Knowledge Studio): Explicitly mark saved digest feed items
     * as seen in `note_feed_seen` (`POST /api/notes/vaults/:id/feeds/mark-seen`).
     */
    markVaultFeedsSeen: (id: string, body: MarkVaultFeedsSeenRequest) =>
      request<MarkVaultFeedsSeenResponse>(
        `/api/notes/vaults/${encodeURIComponent(id)}/feeds/mark-seen`,
        {
          method: 'POST',
          body: JSON.stringify(body),
        },
      ),

    /**
     * PA-340 (Knowledge Import, Phase 1): Lists configured feed sources with
     * boolean `hasAuthToken` summary and encryption availability (never reveals
     * secret bytes).
     */
    listVaultFeedSources: (id: string, signal?: AbortSignal) =>
      request<VaultFeedSourcesResponse>(
        `/api/notes/vaults/${encodeURIComponent(id)}/feeds/sources`,
        signal ? { signal } : undefined,
      ),

    /**
     * PA-340 (Knowledge Import, Phase 1): Write-only encrypted bearer token
     * save/rotate for a configured feed source.
     */
    setVaultFeedSourceSecret: (
      id: string,
      sourceId: string,
      body: SetVaultFeedSourceSecretRequest,
    ) =>
      request<SetVaultFeedSourceSecretResponse>(
        `/api/notes/vaults/${encodeURIComponent(id)}/feeds/sources/${encodeURIComponent(sourceId)}/secret`,
        {
          method: 'PUT',
          body: JSON.stringify(body),
        },
      ),

    /**
     * PA-340 (Knowledge Import, Phase 1): Clears any stored encrypted bearer
     * token for a configured feed source.
     */
    deleteVaultFeedSourceSecret: (id: string, sourceId: string) =>
      request<DeleteVaultFeedSourceSecretResponse>(
        `/api/notes/vaults/${encodeURIComponent(id)}/feeds/sources/${encodeURIComponent(sourceId)}/secret`,
        {
          method: 'DELETE',
        },
      ),

    /**
     * PA-341 (Knowledge Import, Phase 2): Incremental or resumable backfill
     * sync from a configured `json_feed` or `rss` source into the SQLite triage queue.
     */
    syncVaultImports: (
      id: string,
      body: Omit<SyncVaultImportsRequest, 'mode'> & { mode?: VaultImportSyncMode },
    ) =>
      request<SyncVaultImportsResponse>(
        `/api/notes/vaults/${encodeURIComponent(id)}/imports/sync`,
        {
          method: 'POST',
          body: JSON.stringify(body),
        },
      ),

    /**
     * PA-341 (Knowledge Import, Phase 2): Generic normalized JSON Feed 1.1
     * push ingest into the SQLite triage queue.
     */
    pushVaultImports: (id: string, body: PushVaultImportsRequest) =>
      request<PushVaultImportsResponse>(
        `/api/notes/vaults/${encodeURIComponent(id)}/imports/push`,
        {
          method: 'POST',
          body: JSON.stringify(body),
        },
      ),

    /**
     * PA-341 (Knowledge Import, Phase 2): Paginated triage queue query with
     * filters and vault-wide facets + source sync cursors.
     */
    listVaultImports: (id: string, query?: ListVaultImportsQuery, signal?: AbortSignal) => {
      const qs = new URLSearchParams();
      if (query?.status) qs.set('status', query.status);
      if (query?.sourceId) qs.set('sourceId', query.sourceId);
      if (query?.collection) qs.set('collection', query.collection);
      if (query?.category) qs.set('category', query.category);
      if (query?.itemType) qs.set('itemType', query.itemType);
      if (query?.q) qs.set('q', query.q);
      if (query?.limit !== undefined) qs.set('limit', String(query.limit));
      if (query?.offset !== undefined) qs.set('offset', String(query.offset));
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      return request<ListVaultImportsResponse>(
        `/api/notes/vaults/${encodeURIComponent(id)}/imports${suffix}`,
        signal ? { signal } : undefined,
      );
    },

    /**
     * PA-341 (Knowledge Import, Phase 2): Bulk status / category update by
     * explicit item IDs or filtered selection.
     */
    batchUpdateVaultImports: (id: string, body: BatchUpdateVaultImportsRequest) =>
      request<BatchUpdateVaultImportsResponse>(
        `/api/notes/vaults/${encodeURIComponent(id)}/imports/batch`,
        {
          method: 'PATCH',
          body: JSON.stringify(body),
        },
      ),

    /**
     * PA-341 (Knowledge Import, Phase 2): Optional batched LLM pre-classifier
     * over pending triage items.
     */
    classifyVaultImports: (id: string, body?: Partial<ClassifyVaultImportsRequest>) =>
      request<ClassifyVaultImportsResponse>(
        `/api/notes/vaults/${encodeURIComponent(id)}/imports/classify`,
        {
          method: 'POST',
          body: JSON.stringify(body ?? {}),
        },
      ),

    /**
     * PA-342 (Knowledge Import, Phase 3): Starts an asynchronous background
     * materialization job for approved triage items.
     */
    materializeVaultImports: (id: string, body?: Partial<MaterializeVaultImportsRequest>) =>
      request<MaterializeVaultImportsResponse>(
        `/api/notes/vaults/${encodeURIComponent(id)}/imports/materialize`,
        {
          method: 'POST',
          body: JSON.stringify(body ?? {}),
        },
      ),

    /**
     * PA-342 (Knowledge Import, Phase 3): Polls live progress for a vault
     * materialization job.
     */
    getVaultImportJob: (id: string, jobId: string, signal?: AbortSignal) =>
      request<VaultImportJobProgressResponse>(
        `/api/notes/vaults/${encodeURIComponent(id)}/imports/jobs/${encodeURIComponent(jobId)}`,
        signal ? { signal } : undefined,
      ),

    /** PA-206 (Notes v2 4): Lists Kanban boards and their lanes in a vault. */
    listKanbanBoards: (id: string) =>
      request<VaultKanbanBoardsResponse>(
        `/api/notes/vaults/${encodeURIComponent(id)}/kanban/boards`,
      ),

    /** PA-207 (Notes v2 5): Fetches calendar range data (daily/weekly notes, tasks, optional Day Planner blocks). */
    getVaultCalendar: (
      id: string,
      params: {
        from: string;
        to: string;
        includeBlocks?: boolean;
        includeTasks?: boolean;
        timeZone?: string;
        timezoneOffsetMinutes?: number;
      },
    ) => {
      const qs = new URLSearchParams();
      qs.set('from', params.from);
      qs.set('to', params.to);
      if (params.includeBlocks !== undefined) qs.set('includeBlocks', String(params.includeBlocks));
      if (params.includeTasks !== undefined) qs.set('includeTasks', String(params.includeTasks));
      if (params.timeZone) qs.set('timeZone', params.timeZone);
      if (params.timezoneOffsetMinutes !== undefined) {
        qs.set('timezoneOffsetMinutes', String(params.timezoneOffsetMinutes));
      }
      return request<CalendarRangeResponse>(
        `/api/notes/vaults/${encodeURIComponent(id)}/calendar?${qs.toString()}`,
      );
    },

    /** PA-207 (Notes v2 5): Opens or creates (from template) a daily/weekly/monthly/yearly periodic note. */
    openPeriodicNote: (id: string, body: OpenPeriodicNoteRequest) =>
      request<OpenPeriodicNoteResponse>(
        `/api/notes/vaults/${encodeURIComponent(id)}/calendar/periodic-note`,
        {
          method: 'POST',
          body: JSON.stringify(body),
        },
      ),

    /** PA-207 (Notes v2 5): Creates a Day Planner time block under the planner heading (creating daily note if needed). */
    createDayPlannerBlock: (id: string, body: CreateDayPlannerBlockRequest) =>
      request<CreateDayPlannerBlockResponse>(
        `/api/notes/vaults/${encodeURIComponent(id)}/calendar/blocks`,
        {
          method: 'POST',
          body: JSON.stringify(body),
        },
      ),

    /** PA-207 (Notes v2 5): Updates a Day Planner time block's time range or checkbox in place with `baseVersion`. */
    updateDayPlannerBlock: (id: string, body: UpdateDayPlannerBlockRequest) =>
      request<UpdateDayPlannerBlockResponse>(
        `/api/notes/vaults/${encodeURIComponent(id)}/calendar/blocks`,
        {
          method: 'PATCH',
          body: JSON.stringify(body),
        },
      ),

    /** PA-242: Fetches human prompt history for a validated scope (newest first). */
    getPromptHistory: (params: {
      scope?: string;
      sessionId?: string;
      chatId?: string;
      projectPath?: string;
    }) => {
      const qs = new URLSearchParams();
      if (params.scope !== undefined) qs.set('scope', params.scope);
      if (params.sessionId !== undefined) qs.set('sessionId', params.sessionId);
      if (params.chatId !== undefined) qs.set('chatId', params.chatId);
      if (params.projectPath !== undefined) qs.set('projectPath', params.projectPath);
      return request<PromptHistoryListResponse>(`/api/prompt-history?${qs.toString()}`);
    },

    /** PA-242: Fetches prompt history counts per scope (never includes prompt text). */
    getPromptHistoryScopes: () => request<PromptHistoryScopesResponse>('/api/prompt-history/scopes'),

    /** PA-243: Fetches project files & git branches once on session/project load for local word completion. */
    getPromptVocabulary: (params: { sessionId?: string; projectPath?: string }) => {
      const qs = new URLSearchParams();
      if (params.sessionId !== undefined) qs.set('sessionId', params.sessionId);
      if (params.projectPath !== undefined) qs.set('projectPath', params.projectPath);
      return request<PromptVocabularyResponse>(`/api/prompt-history/vocabulary?${qs.toString()}`);
    },

    /** PA-242: Records one human-submitted prompt or a one-time localStorage migration batch. */
    recordPromptHistory: (body: RecordPromptHistoryRequest) =>
      request<RecordPromptHistoryResponse>('/api/prompt-history', {
        method: 'POST',
        body: JSON.stringify(body),
      }),

    /** PA-242: Deletes a single prompt history entry by id. */
    deletePromptHistoryEntry: (id: number) =>
      request<DeletePromptHistoryResponse>(`/api/prompt-history/${encodeURIComponent(String(id))}`, {
        method: 'DELETE',
      }),

    /** PA-242: Clears prompt history for one validated scope or `'all'`. */
    clearPromptHistory: (params: {
      scope?: string;
      sessionId?: string;
      chatId?: string;
      projectPath?: string;
    }) => {
      const qs = new URLSearchParams();
      if (params.scope !== undefined) qs.set('scope', params.scope);
      if (params.sessionId !== undefined) qs.set('sessionId', params.sessionId);
      if (params.chatId !== undefined) qs.set('chatId', params.chatId);
      if (params.projectPath !== undefined) qs.set('projectPath', params.projectPath);
      return request<DeletePromptHistoryResponse>(`/api/prompt-history?${qs.toString()}`, {
        method: 'DELETE',
      });
    },

    /** PA-244: Model-backed inline prompt continuation (cancellable via AbortSignal). */
    completePrompt: (body: PromptCompletionRequest, signal?: AbortSignal) =>
      request<PromptCompletionResponse>('/api/complete', {
        method: 'POST',
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
      }),

    /** PA-311: Opt-in model-backed inline note continuation (cancellable via AbortSignal). */
    completeNote: (vaultId: string, body: NoteCompletionRequest, signal?: AbortSignal) =>
      request<NoteCompletionResponse>(
        `/api/notes/vaults/${encodeURIComponent(vaultId)}/complete`,
        {
          method: 'POST',
          body: JSON.stringify(body),
          ...(signal ? { signal } : {}),
        },
      ),

    /** PA-319: Opt-in LLM error cleanup for dictated note spans (cancellable via AbortSignal). */
    cleanupNoteDictation: (
      vaultId: string,
      body: NoteDictationCleanupRequest,
      signal?: AbortSignal,
    ) =>
      request<NoteDictationCleanupResponse>(
        `/api/notes/vaults/${encodeURIComponent(vaultId)}/dictation/cleanup`,
        {
          method: 'POST',
          body: JSON.stringify(body),
          ...(signal ? { signal } : {}),
        },
      ),

    /** PA-246: Fire-and-forget async autocomplete metrics batch upload. */
    postAutocompleteMetrics: (
      body: AutocompleteMetricsBatchRequest,
      opts?: { keepalive?: boolean },
    ) =>
      request<AutocompleteMetricsBatchResponse>('/api/autocomplete/metrics', {
        method: 'POST',
        body: JSON.stringify(body),
        ...(opts?.keepalive ? { keepalive: true } : {}),
      }),

    /** PA-246 / PA-313: Daily aggregated autocomplete stats for Settings -> Providers and Models. */
    getAutocompleteStats: (days = 7, surface?: AutocompleteSurfaceFilter) => {
      const qs = new URLSearchParams({ days: String(days) });
      if (surface && surface !== 'all') qs.set('surface', surface);
      return request<AutocompleteStatsResponse>(`/api/autocomplete/stats?${qs.toString()}`);
    },

    /** PA-246 / PA-313: Download bounded autocomplete event log as JSONL. */
    downloadAutocompleteEvents: async (opts?: {
      since?: number;
      limit?: number;
      surface?: AutocompleteSurfaceFilter;
    }): Promise<string> => {
      const qs = new URLSearchParams();
      if (opts?.since !== undefined) qs.set('since', String(opts.since));
      if (opts?.limit !== undefined) qs.set('limit', String(opts.limit));
      if (opts?.surface && opts.surface !== 'all') qs.set('surface', opts.surface);
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      const response = await fetch(hostUrl(endpoint, `/api/autocomplete/events${suffix}`), {
        credentials: 'same-origin',
      });
      if (!response.ok) {
        const text = await response.text().catch(() => '');
        let message = `Request failed (${response.status}).`;
        let code = 'request_failed';
        try {
          const parsed = text
            ? (JSON.parse(text) as { error?: { code?: string; message?: string } })
            : {};
          if (parsed.error?.message) message = parsed.error.message;
          if (parsed.error?.code) code = parsed.error.code;
        } catch {
          /* non-JSON error body */
        }
        throw new ApiError(message, response.status, code);
      }
      return response.text();
    },

    /** PA-246: Clear daily autocomplete metrics counters. */
    clearAutocompleteMetrics: () =>
      request<ClearAutocompleteMetricsResponse>('/api/autocomplete/metrics', {
        method: 'DELETE',
      }),

    /** PA-246: Clear bounded autocomplete event log. */
    clearAutocompleteEvents: () =>
      request<ClearAutocompleteMetricsResponse>('/api/autocomplete/events', {
        method: 'DELETE',
      }),

    /** PA-259: List configured CI server connections (tokens are never returned). */
    listCiConnections: () => request<CiConnectionListResponse>('/api/ci/connections'),

    /** PA-259: Create a CI server connection (token encrypted at rest). */
    createCiConnection: (body: CreateCiConnectionRequest) =>
      request<CiConnectionSummary>('/api/ci/connections', {
        method: 'POST',
        body: JSON.stringify(body),
      }),

    /** PA-259: Update a CI server connection (blank/omitted token keeps existing). */
    updateCiConnection: (id: string, body: UpdateCiConnectionRequest) =>
      request<CiConnectionSummary>(`/api/ci/connections/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify(body),
      }),

    /** PA-259: Delete a CI server connection. */
    deleteCiConnection: (id: string) =>
      request<void>(`/api/ci/connections/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      }),

    /** PA-259: Test connectivity and credentials of a saved CI server connection. */
    testCiConnection: (id: string) =>
      request<TestCiConnectionResponse>(`/api/ci/connections/${encodeURIComponent(id)}/test`, {
        method: 'POST',
      }),

    /** PA-259: List active and recent agent-push CI build watches on this host. */
    listCiAgentBuilds: (signal?: AbortSignal) =>
      request<AgentBuildsListResponse>('/api/ci/agent-builds', signal ? { signal } : {}),

    /** PA-259: Mark finished CI build watches as seen server-side across devices. */
    markCiAgentBuildsSeen: (ids?: string[]) =>
      request<MarkAgentBuildsSeenResponse>('/api/ci/agent-builds/seen', {
        method: 'POST',
        body: JSON.stringify(ids !== undefined ? { ids } : {}),
      }),

    /** PA-262: Fetch a failed CI build's log tail and send it as a fenced user prompt to the pushing chat. */
    sendCiBuildFailure: (watchId: string, body?: SendCiFailureRequest) =>
      request<SendCiFailureResponse>(
        `/api/ci/agent-builds/${encodeURIComponent(watchId)}/send-failure`,
        {
          method: 'POST',
          body: JSON.stringify(body ?? {}),
        },
      ),

    /** PA-323 (Epic PA-320): Search across coding-agent and Pocket Agent chat transcripts. */
    searchTranscripts: (body: TranscriptSearchInput, signal?: AbortSignal) =>
      request<TranscriptSearchResponse>('/api/transcripts/search', {
        method: 'POST',
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
      }),

    /** PA-323 (Epic PA-320): Current transcript search index status, backfill & degradation state. */
    getTranscriptSearchStatus: (signal?: AbortSignal) =>
      request<TranscriptSearchStatus>('/api/transcripts/search/status', signal ? { signal } : {}),

    /** PA-323 (Epic PA-320): Trigger an incremental, full, or Codex/Opencode backfill reindex. */
    reindexTranscripts: (mode: TranscriptSearchReindexMode = 'incremental', signal?: AbortSignal) =>
      request<TranscriptSearchReindexResponse>('/api/transcripts/search/reindex', {
        method: 'POST',
        body: JSON.stringify({ mode }),
        ...(signal ? { signal } : {}),
      }),
  };
}

/** The shape every host's client has. */
export type ApiClient = ReturnType<typeof createApiClient>;

/**
 * The default host's client.
 *
 * Kept as a module singleton with the exact name and shape it had before
 * PA-60, so every existing `api.foo()` call site is untouched; a second host
 * gets its own client from `createApiClient` instead.
 */
export const api = createApiClient(DEFAULT_HOST);
