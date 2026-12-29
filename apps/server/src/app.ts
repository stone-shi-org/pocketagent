import fs from 'node:fs';
import type { IncomingMessage } from 'node:http';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import zlib from 'node:zlib';
import Fastify, {
  LogController,
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
} from 'fastify';
import compress from '@fastify/compress';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import { AgentInstallService, type InstallRunner, type ScriptFetcher } from './agents/install.js';
import { adminRoutes } from './routes/admin.js';
import { agentInstallRoutes } from './routes/agent-install.js';
import { agentSummaryRoutes } from './routes/agent-summary.js';
import { ciRoutes } from './routes/ci.js';
import { CiBuildWatchService } from './ci/index.js';
import {
  TranscriptSearchService,
  type TranscriptSearchServiceOptions,
} from './transcript-search/index.js';
import { transcriptSearchRoutes } from './routes/transcript-search.js';
import websocket from '@fastify/websocket';
import fastifyStatic from '@fastify/static';
import {
  AUTH_COOKIE_NAME,
  BROWSER_MCP_SERVER_PATH,
  DESKTOP_MCP_SERVER_PATH,
  LIMITS,
  MCP_SCOPES,
  MCP_SERVER_API_ALIAS,
  MCP_SERVER_PATH,
  PAGE_WATCH_TOKEN_SCHEME_PREFIX,
  SERVER_PROTOCOL_RANGE,
} from '@pocketagent/protocol';
import { ensureDataDirReady, type Config } from './config/index.js';
import { AuthService, bearerTokenFrom, isOriginAllowed } from './auth/index.js';
import {
  CACHE_CONTROL_NO_STORE,
  ClientErrorStore,
  DeviceApprovalStore,
  HTTP_COMPRESS_ENCODINGS,
  HTTP_COMPRESS_THRESHOLD_BYTES,
  authCookieOptions,
  cookieMaxAgeSeconds,
  errorCodeOf,
  hasSetCookieForName,
  isCompressibleContentType,
  isTopLevelNavigation,
  sessionIdPrefix,
  sessionPublicId,
  shouldBypassCompressionForRoute,
  shouldDefaultNoStorePath,
  staticAssetCacheControl,
  type NativePushServiceOptions,
} from '@pocketagent/node-kit';
import {
  CODE_SERVER_MOUNT_PATH,
  CODE_SERVER_MOUNT_PREFIX,
  CodeServerSocketRegistry,
  isCodeServerPath,
  proxyCodeServerHttp,
  refuseCodeServerUpgrade,
  resolveClientIp,
  resolveClientProto,
  spliceCodeServerWebSocket,
  stripCodeServerPrefix,
} from './code-server/index.js';
import { createServerPasskeyService } from './auth/passkeys.js';
import { HubCredentialStore } from './auth/hub-credentials.js';
import { McpTokenStore, type McpClientIdentity } from './auth/mcp-tokens.js';
import { PageWatchTokenStore } from './auth/page-watch-tokens.js';
import { InternalApiClient } from './mcp-server/internal-api.js';
import { McpWorkService } from './mcp-server/work.js';
import { McpServerService } from './mcp-server/server.js';
import { mcpServerRoutes } from './routes/mcp-server.js';
import { fleetMcpRoutes } from './routes/fleet-mcp.js';
import { FleetMcpAttachStore } from './mcp-server/fleet-attach.js';
import { NotesMcpAttachRegistry } from './mcp-server/notes-attach.js';
import { BrowserMcpAttachRegistry } from './mcp-server/browser-attach.js';
import { BrowserMcpServerService } from './mcp-server/browser-server.js';
import { isDirectLoopbackRequest } from './mcp-server/loopback.js';
import { BrowserController } from './browser/controller.js';
import { DesktopHelperService, type DesktopHelperServiceOptions } from './desktop/service.js';
import { DesktopMcpAttachRegistry } from './mcp-server/desktop-attach.js';
import { DesktopMcpServerService } from './mcp-server/desktop-server.js';
import { WebhookRoutingStore } from './webhooks/routing-store.js';
import { HubDispatchClient } from './runs/hub-dispatch.js';
import { RemoteRunExecutor, type RemoteRunExecutorOptions } from './runs/remote.js';
import { webhookRoutingRoutes } from './routes/webhook-routing.js';
import {
  deleteWorkspace,
  insertWorkspace,
  openDatabase,
  pruneNoteFeedSeen,
  purgeExpiredAuthSessions,
  readSessionMcpTokens,
  readSetting,
  readWorkspaces,
  writeSetting,
  type Db,
} from './db/index.js';
import { WorkspaceRegistry, createWorkspaceStore } from './workspaces/index.js';
import { applyRuntimeSettings } from './settings/index.js';
import {
  createDefaultRegistry,
  resolveExecutable,
  setAgentInstallPrefixSource,
  type ExecutableLookupOptions,
} from './agents/registry.js';
import { findSystemdRun } from './backends/systemd-scope.js';
import { detectHostProfile } from './capabilities/host-profile.js';
import type { AgentAdapter } from './agents/types.js';
import { CustomClaudeProviderStore } from './agents/custom-providers-store.js';
import { createBackend, DirectPtyBackend } from './backends/index.js';
import { BROWSER_CDP_ENV, SessionManager } from './sessions/manager.js';
import { createServerLocalCommandRegistry } from './sessions/local-commands.js';
import { buildChildEnv } from './sessions/env.js';
import { PushService } from './push/index.js';
import {
  createServerNativePush,
  wireServerLiveActivityLifecycle,
  wireServerNativePush,
} from './push/native.js';
import { wireBrowserHelpPush, wirePlannerApprovalPush } from './push/planner-approvals.js';
import { ConversationStore } from './conversations/index.js';
import { AgyTranscriptStore } from './conversations/agy.js';
import { CodexTranscriptStore } from './conversations/codex.js';
import { PiTranscriptStore } from './conversations/pi.js';
import { AdoptionService } from './adopt/index.js';
import { ProjectService } from './projects/index.js';
import { WorktreeService } from './git/worktree.js';
import {
  UsageService,
  createClaudeUsageSource,
  createCodexUsageSource,
  createAgyUsageSource,
} from './usage/index.js';
import { CronService } from './cron/index.js';
import { DurableTurnsService } from './runs/durable-turns.js';
import {
  createVoiceProviderClient,
  migrateLegacyVoiceSettings,
  resolveVoiceTtsTarget,
} from './voice/voice-provider-client.js';
import { VoiceTtsService } from './voice/tts-service.js';
import { authRoutes } from './routes/auth.js';
import { cronRoutes } from './routes/cron.js';
import { customClaudeProviderRoutes } from './routes/custom-claude-providers.js';
import { pushRoutes } from './routes/push.js';
import { sessionRoutes } from './routes/sessions.js';
import { settingsRoutes } from './routes/settings.js';
import { usageRoutes } from './routes/usage.js';
import { voiceRoutes, type VoiceStreamRouteOptions } from './routes/voice.js';
import { browserRoutes } from './routes/browser.js';
import { BrowserService, type BrowserServiceOptions } from './browser/service.js';
import { worktreeRoutes } from './routes/worktrees.js';
import { webhookRoutes } from './routes/webhooks.js';
import { plannerRoutes } from './routes/planner.js';
import { docWorkspaceRoutes } from './routes/doc-workspaces.js';
import { mcpRegistryRoutes } from './routes/mcp-registries.js';
import { telegramRoutes } from './routes/telegram.js';
import { capabilitiesRoutes } from './routes/capabilities.js';
import { ensureHardwareProbed } from './capabilities/hardware.js';
import { chatReadRoutes } from './routes/chat-read.js';
import { chatTrashRoutes } from './routes/chat-trash.js';
import { promptHistoryRoutes } from './routes/prompt-history.js';
import { autocompleteMetricsRoutes } from './routes/autocomplete-metrics.js';
import { clientErrorsRoutes } from './routes/client-errors.js';
import { PromptHistoryStore } from './prompt-history/store.js';
import { AutocompleteTransport } from './prompt-history/autocomplete-transport.js';
import { PromptAutocompleteService } from './prompt-history/autocomplete.js';
import { NoteAutocompleteService } from './notes/autocomplete.js';
import { NoteRichContextProvider } from './notes/rich-context.js';
import { AutocompleteMetricsStore } from './prompt-history/metrics-store.js';
import { AdminService } from './admin/index.js';
import { HolderService, type HolderServiceOptions } from './holder/index.js';
import { GeminiLiveService, migrateLegacyGeminiLiveSettings } from './planner/gemini-live.js';
import {
  createEmbeddingClient,
  migrateLegacyEmbeddingSettings,
  resolveEmbeddingTarget,
} from './planner/embeddings.js';
import { TelegramBotStore } from './telegram/bots-store.js';
import { TelegramLinksStore } from './telegram/links-store.js';
import { TelegramBridge } from './telegram/bridge.js';
import { TelegramPollerService } from './telegram/poller.js';
import { websocketRoutes } from './ws/index.js';
import { WebhookService } from './webhooks/index.js';
import { ReviewLoopService } from './webhooks/review-loop.js';
import { EpicOrchestrationService } from './webhooks/epic-orchestration.js';
import { PlannerWorkspaceRegistry } from './planner/workspaces.js';
import {
  createPlannerWorkspaceStore,
  migrateLegacyPlannerSettings,
} from './planner/store.js';
import { PlannerChatService } from './planner/chats.js';
import { DocWorkspaceService, type DocWorkspaceServiceOptions } from './doc-workspaces/index.js';
import { NotesVaultService, type NotesVaultServiceOptions } from './notes/vaults.js';
import { NotesSyncService } from './notes/sync.js';
import { NotesWorktreeService } from './notes/worktrees.js';
import { NotesLinkIndexService } from './notes/link-index.js';
import { NotesVaultConfigService } from './notes/vault-config.js';
import { NotesKnowledgeScaffoldService } from './notes/knowledge-scaffold.js';
import { NotesClipperService, type NotesClipperServiceOptions } from './notes/clipper.js';
import { NotesFeedSecretStore } from './notes/feed-secrets.js';
import { NotesFeedScoutService, type NotesFeedScoutServiceOptions } from './notes/feed-scout.js';
import {
  NotesImportTriageService,
  type NotesImportTriageServiceOptions,
} from './notes/import-triage.js';
import {
  NotesImportClassifierService,
  type NotesImportClassifierServiceOptions,
} from './notes/import-classifier.js';
import {
  NotesImportMaterializerService,
  type NotesImportMaterializerServiceOptions,
} from './notes/import-materializer.js';
import { NotesIconService } from './notes/icons.js';
import { NotesTaskIndexService } from './notes/task-index.js';
import { NotesCalendarService } from './notes/calendar.js';
import { NoteAnnotationsService } from './notes/annotations.js';
import { NotesInkNotebookService } from './notes/ink-notebooks.js';
import { NotesInkRecognitionService } from './notes/ink-recognition.js';
import { notesRoutes } from './routes/notes.js';
import { ClipartGenerateService } from './clipart/generate.js';
import { ClipartService } from './clipart/index.js';
import { ClipartRemoteService, type ClipartRemoteServiceOptions } from './clipart/remote-sources.js';
import { clipartRoutes } from './routes/clipart.js';
import type { HealthResponse, QueuedRunSummary } from '@pocketagent/protocol';
import { PlannerMemoryService } from './planner/memory.js';
import { SkillRegistryService, resolvePlannerSkillsRoot, seedDefaultSkills } from './planner/skills.js';
import { PageWatchService } from './page-watch/service.js';
import { pageWatchRoutes } from './routes/page-watch.js';
import { McpRegistryService } from './planner/mcp/registry-service.js';
import { MemoryConsolidationService } from './planner/memory-consolidation.js';
import type { PocketContext } from './types.js';
import { PromptQueueService } from './sessions/prompt-queue.js';
import { AttachmentStaging } from './attachments/index.js';
import { AttachmentRetentionService } from './attachments/retention.js';
import { attachmentRoutes } from './routes/attachments.js';
import { VERSION, VERSION_WARNING } from './version.js';
import { APP_CSP, ARTIFACT_CSP, PDF_PREVIEW_CSP, SVG_ICON_CSP } from './security-headers.js';

/**
 * Re-exported so `server.ts` and every existing importer keep their one import
 * site; the resolution itself lives in `version.ts` because it reads the
 * filesystem and raw `process.env`, neither of which belongs in the app
 * builder. See `resolveServerVersion` for why it is not part of `Config`.
 */
export { VERSION };


/**
 * Fields scrubbed from every log line.
 *
 * Exported so a test can assert the exact spelling. Bracket-with-quotes syntax
 * is mandatory for any path containing a dash — pino's dotted form silently
 * matches nothing, which is the worst possible failure mode for a redaction
 * rule. `req.body` is redacted wholesale rather than per-field because a webhook
 * payload is untrusted text of unbounded size and is never worth writing to a
 * log at any level.
 */
export const REDACT_PATHS: readonly string[] = [
  'req.headers.cookie',
  'req.headers.authorization',
  'req.body.token',
  'req.headers["x-hub-signature"]',
  'req.headers["x-hub-signature-256"]',
  'req.body',
];

/**
 * Routes reachable without a session cookie. Everything else is closed.
 *
 * This list is the static half of the unauthenticated surface and its value is
 * that it is *exhaustive* — `grep PUBLIC_API_PATHS` plus `grep '/api/hooks/'`
 * (the dynamic half, below) must together enumerate everything reachable
 * without a credential this server issued. Six of the entries do their own
 * authentication inside the handler instead: `login` and `hub-bind` (PA-63)
 * take the master token in the body, `passkeys/login/start` and
 * `passkeys/login/verify` (PA-225) perform WebAuthn challenge-response login,
 * and `device/start` and `device/poll` (PA-224) initiate and redeem device
 * approval requests using a 256-bit device secret; all six rate-limit and run
 * the same in-handler Origin check the gate below would have applied.
 *
 * It stays an **exact-string Set**. That is its safety property: turning it
 * into a prefix set is how `/api/auth/logout`, `/api/auth/passkeys/register/*`,
 * or `/api/auth/device/approve` accidentally becomes public.
 */
const PUBLIC_API_PATHS = new Set([
  '/health',
  '/api/auth/login',
  '/api/auth/me',
  '/api/auth/hub-bind',
  '/api/auth/passkeys/login/start',
  '/api/auth/passkeys/login/verify',
  '/api/auth/device/start',
  '/api/auth/device/poll',
]);

/**
 * The one *dynamic* unauthenticated surface: inbound webhook deliveries.
 *
 * `PUBLIC_API_PATHS` stays an exact-string Set — that is its safety property,
 * and turning it into a prefix set is how `/api/auth/logout` accidentally
 * becomes public. A slug cannot be enumerated in advance, so it gets this
 * narrowly-scoped predicate instead.
 *
 * Deliberately its own flat namespace rather than a prefix under
 * `/api/webhooks/`: the management routes live there, and an exemption that has
 * to tell a slug apart from an `:id` (and from `:id/deliveries`) is one bad
 * `startsWith` away from opening `DELETE /api/webhooks/:id` to the internet.
 * Nothing but the delivery route may ever be mounted under `/api/hooks/`, and
 * `grep '/api/hooks/'` must therefore enumerate the whole unauthenticated
 * surface.
 */
const WEBHOOK_DELIVERY_PREFIX = '/api/hooks/';

/**
 * PA-215: extension-facing Page Watch API prefix. Every path here enforces the
 * pinned Chrome extension Origin (`chrome-extension://<POCKETAGENT_EXTENSION_ID>`)
 * and accepts ONLY `pax_` bearer tokens (except `pair/exchange`, which redeems
 * a short-lived one-time pairing code under the same pinned Origin gate).
 */
const PAGE_WATCH_API_PREFIX = '/api/page-watch/';
const PAGE_WATCH_PAIR_EXCHANGE_PATH = '/api/page-watch/pair/exchange';

function isWebhookDelivery(url: string, method: string): boolean {
  // Method-gated, so `GET /api/hooks/foo` still meets the cookie gate and 401s
  // rather than reaching a handler unauthenticated.
  if (method !== 'POST') return false;
  if (!url.startsWith(WEBHOOK_DELIVERY_PREFIX)) return false;
  const slug = url.slice(WEBHOOK_DELIVERY_PREFIX.length);
  // Exactly one non-empty segment: no sub-paths, nothing to smuggle.
  return slug.length > 0 && !slug.includes('/');
}

export interface BuildAppOptions {
  config: Config;
  /** PA-178: injected in tests — a fake Chromium launcher, or no executable at all. */
  browserOptions?: Partial<Omit<BrowserServiceOptions, 'workspaces' | 'plannerWorkspaces'>>;
  /** PA-278: injected in tests — fake stdio desktop helper spawn command / platform override. */
  desktopOptions?: Partial<Omit<DesktopHelperServiceOptions, 'isEnabled'>>;
  /** Injected in tests so each run gets an isolated database. */
  db?: Db;
  /** Injected in tests to point at a fixture directory instead of a real `~/.claude/projects`. */
  conversationsProjectsDir?: string;
  /** Injected in tests to point at a fixture directory instead of a real `~/.gemini`. */
  agyTranscripts?: AgyTranscriptStore;
  /** Injected in tests to point at a fixture directory instead of a real `~/.codex`. */
  codexTranscripts?: CodexTranscriptStore;
  /** Injected in tests to point at a fixture directory instead of a real `~/.pi`. */
  piTranscripts?: PiTranscriptStore;
  /** PA-321: enable background transcript search sweep & Codex/Opencode backfill workers (default true outside test). */
  enableTranscriptSearchWorkers?: boolean;
  /** PA-321: injectable test seams for `TranscriptSearchService`. */
  transcriptSearchOptions?: Partial<
    Pick<
      TranscriptSearchServiceOptions,
      | 'bootSweepDelayMs'
      | 'periodicSweepIntervalMs'
      | 'backfillThrottleMs'
      | 'maxBackfillPerPass'
      | 'isAgentBinaryAvailable'
      | 'codexHistory'
      | 'opencodeHistory'
      | 'now'
    >
  >;
  /**
   * Injected in tests so each run gets an isolated directory instead of the
   * real `<REPO_ROOT>/data/planner-workspaces` — a test builds its `Config`
   * without setting `POCKETAGENT_DATA_DIR`, so `config.dataDir` is the real
   * checkout's, and without this override every test run would create real
   * directories on the host next to the real database.
   */
  plannerWorkspacesRoot?: string;
  /** Same reasoning as `plannerWorkspacesRoot`, one layer up: the global
      skills root defaults to a real `<REPO_ROOT>/data/planner-skills`, so a
      test that registers or deletes a skill needs an isolated directory too. */
  plannerSkillsRoot?: string;
  /** PA-136: same reasoning again — uploads stage under `<dataDir>/attachment-staging`
      by default, which for a test is the real checkout's data directory. */
  attachmentStagingDir?: string;
  /** PA-142: isolated directory for derived document text in tests. */
  docWorkspacesRoot?: string;
  /** PA-142: disable background fs.watch/sweep in tests unless requested. */
  enableDocWorkspaceWatchers?: boolean;
  /** PA-189: watcher timing and `fs.watch` injection seam for tests. */
  docWorkspaceWatcherOptions?: DocWorkspaceServiceOptions['watcherOptions'];
  /** PA-190: enable background Notes vault git sync interval loop (default true). */
  enableNotesSync?: boolean;
  /** PA-190: Notes git sync interval sweep tick in ms (test seam). */
  notesSyncSweepTickMs?: number;
  /** PA-190: extra env overrides for Notes git subprocesses (test seam). */
  notesSyncGitEnv?: Record<string, string>;
  /** PA-195: override bounded pre-pull / post-capture sync wait timeouts (test seam). */
  notesVaultOptions?: Pick<NotesVaultServiceOptions, 'captureSyncWaitMs' | 'capturePrePullWaitMs'>;
  /** PA-330: optional test seams for URL/arXiv clipper (fetch, DNS, Firecrawl, pdftotext, clock). */
  notesClipperOptions?: Partial<
    Pick<
      NotesClipperServiceOptions,
      | 'safeFetchImpl'
      | 'dnsLookup'
      | 'firecrawlFetchImpl'
      | 'getUrlFetchConfig'
      | 'pdftotextBin'
      | 'pdftotextRunner'
      | 'pdftotextTimeoutMs'
      | 'fetchTimeoutMs'
      | 'syncWaitMs'
      | 'now'
    >
  >;
  /** PA-331: optional test seams for feed scout (safeFetch, DNS, timeout, concurrency, clock). */
  notesFeedScoutOptions?: Partial<
    Pick<
      NotesFeedScoutServiceOptions,
      'safeFetchImpl' | 'dnsLookup' | 'fetchTimeoutMs' | 'maxConcurrency' | 'now'
    >
  >;
  /** PA-341: optional test seams for import triage queue (clock, watermark). */
  notesImportTriageOptions?: Partial<
    Pick<NotesImportTriageServiceOptions, 'now' | 'incrementalWatermark'>
  >;
  /** PA-341: optional test seams for batched import pre-classifier (clock, batch timeout). */
  notesImportClassifierOptions?: Partial<
    Pick<NotesImportClassifierServiceOptions, 'now' | 'batchTimeoutMs'>
  >;
  /** PA-342: optional test seams for batch import materializer (safeFetch, GitHub fetch, DNS, limits, clock). */
  notesImportMaterializerOptions?: Partial<
    Pick<
      NotesImportMaterializerServiceOptions,
      | 'safeFetchImpl'
      | 'githubSafeFetchImpl'
      | 'dnsLookup'
      | 'mediaConcurrency'
      | 'mediaMaxBytes'
      | 'mediaMaxImagesPerNote'
      | 'mediaTimeoutMs'
      | 'githubApiTimeoutMs'
      | 'githubEnrichEnabled'
      | 'syncWaitMs'
      | 'now'
    >
  >;
  /** PA-299: optional loopback test/demo overrides for Iconify/Openclipart & image generation fetch. */
  clipartRemoteOptions?: Partial<Omit<ClipartRemoteServiceOptions, 'clipart'>>;
  clipartGenerateFetch?: typeof fetch;
  /** PA-137: tests drive the retention sweep by hand. */
  disableAttachmentRetention?: boolean;
  /** PA-137: tests shorten the Telegram album window. */
  telegramAlbumWindowMs?: number;
  /** PA-199: spacing (ms) between boot re-activations; tests default this to 0. */
  durableTurnSpacingMs?: number;
  /** Injected in tests so a planner chat turn never makes a real network call. */
  plannerLlmFetch?: typeof fetch;
  /** PA-298: Optional override for ink recognition debounce delay in ms (tests/demos). */
  inkRecognitionDebounceMs?: number;
  /** PA-298: Optional test seam to intercept handwriting recognition vision model batches. */
  inkRecognitionBatchOverride?: ConstructorParameters<typeof NotesInkRecognitionService>[0]['recognizeBatchOverride'];
  /**
   * PA-171: injected in tests — the fetch the Hub dispatch client uses, and the
   * remote wait loop's timings (a real run polls every 10 s).
   */
  hubDispatchFetch?: typeof fetch;
  remoteRunTimings?: Pick<RemoteRunExecutorOptions, 'pollMs' | 'approvalPollMs' | 'maxBackoffMs' | 'maxRejections'>;
  /**
   * PA-165: model-written titles for new Pocket Agent chats. On unless set to
   * false; the test harness turns it off so a scripted fake LLM is not sent a
   * request it did not script (a test that wants it turns it back on).
   */
  plannerAiTitles?: boolean;
  /**
   * PA-240: follow-up prompt suggestions generated after interactive Pocket
   * Agent turns. On unless set to false; off in the test harness by default
   * for the same reason as `plannerAiTitles`.
   */
  plannerFollowUpSuggestions?: boolean;
  /** PA-259: injected in tests so CI server tests and Bamboo polls never hit real networks. */
  ciFetch?: typeof fetch;
  /** PA-259: enable background reflog push detector and 10 s CI poll loop (default true). */
  enableCiWatch?: boolean;
  /** PA-275: injectable host platform & executable lookup for lite-host unit tests. */
  hostPlatform?: NodeJS.Platform;
  hostProfileLookupOpts?: ExecutableLookupOptions;
  findSystemdRunFn?: () => string | null;
  /** PA-289 / PA-290 / PA-292: injectable overrides for the session holder service. */
  holderOptions?: Partial<
    Pick<
      HolderServiceOptions,
      | 'supportedEngines'
      | 'probeTimeoutMs'
      | 'orphanGraceMs'
      | 'shippedBinPath'
      | 'shippedVersionOverride'
      | 'installedBinPath'
      | 'idlePollIntervalMs'
      | 'reconnectTimeoutMs'
      | 'idleRestartHolder'
      | 'serverVersion'
    >
  >;
  /**
   * Where log lines go, instead of the configured transport.
   *
   * Injected in tests for the one thing that cannot be asserted any other way:
   * PA-70 requires that a configuration change made by a Hub is *logged*, and
   * an audit trail is deliberately not state — putting it in a table would
   * make it something a compromised Hub could also rewrite. So the only
   * observable is the log line, and the test helper's `LOG_LEVEL: 'silent'`
   * plus the `pino/file` transport (a worker thread writing to fd 1) leaves
   * nothing to read. Passing a stream also raises the level to `info`, since a
   * silent logger would emit nothing into it — and `info` rather than `warn`
   * because `auditConfigChange` deliberately logs an operator's own change at
   * the quieter level (see its doc comment), and a test has to be able to read
   * both halves of that split.
   */
  loggerStream?: NodeJS.WritableStream;
  /**
   * Extra agent adapters, registered after the defaults.
   *
   * Injected in tests, which otherwise have exactly one adapter whose binary
   * is reliably present on a CI box — `shell`. That was serviceable until
   * PA-25 gave shell sessions their own home-screen category: a `shell`
   * session is no longer a chat in a project folder, so a test that needs one
   * (project grouping, hide, clear-finished) has to name an agent that is not
   * a shell even though the process behind it still is `/bin/bash`.
   */
  extraAgents?: AgentAdapter[];
  /**
   * Environment the PA-28 one-time legacy-provider import reads, defaulting to
   * `process.env`.
   *
   * Injected as `{}` by the test helper for the same reason
   * `plannerWorkspacesRoot` is overridden there: `config/index.ts` calls
   * `dotenv.config()` at module load, so this checkout's real `.env` is in
   * `process.env` by the time any test runs — and a developer who happens to
   * have `POCKETAGENT_DEEPSEEK_API_KEY` set would otherwise find a provider
   * imported into every test app's roster.
   */
  legacyProviderEnv?: NodeJS.ProcessEnv;
  serveStatic?: boolean;
  /** Injected in tests so a Telegram poll loop never makes a real network
      call — the same reasoning `plannerLlmFetch` is injected for. In
      practice this never fires in a test unless the test itself creates a
      `telegram_bots` row, since an empty bot list polls nothing. */
  telegramFetch?: typeof fetch;
  /** PA-96: injected in tests so minting a Gemini Live token never makes a
      real network call. */
  geminiFetch?: typeof fetch;
  /**
   * PA-68: injected so a test never runs a real `npm install`. The same
   * injection seam `plannerLlmFetch`/`telegramFetch` use, and for a sharper
   * version of the same reason — this one would fetch and execute a package
   * from the public registry.
   */
  agentInstallRunner?: InstallRunner;
  /**
   * PA-104: injected so a test never downloads an official installer script.
   * Paired with `agentInstallRunner` — the runner is what would execute it.
   */
  agentInstallFetchScript?: ScriptFetcher;
  /** PA-274: override platform on `AgentInstallService` in tests (no real network/install). */
  agentInstallPlatform?: NodeJS.Platform;
  /** Injected in tests to make the poller's reconcile tick fast enough to
      assert against without a real 10s wait. */
  telegramReconcileIntervalMs?: number;
  /** PA-225: override WebAuthn challenge TTL in tests to verify expiry without waiting. */
  passkeyChallengeTtlMs?: number;
  /** PA-224: override device approval TTL/cap/poll cadence in tests. */
  deviceAuthTtlMs?: number;
  deviceAuthMaxPending?: number;
  deviceAuthPollIntervalMs?: number;
  /** PA-223: override AuthService clock / write-throttle interval in tests. */
  authClock?: () => number;
  sessionTouchIntervalMs?: number;
  /**
   * PA-228: periodic interval (ms) for sweeping expired browser sessions so
   * live `/code/*` WebSockets close on idle TTL or absolute lifetime cap even
   * without HTTP activity. Defaults to 30_000 ms; `0` disables in unit tests
   * that don't need background ticks.
   */
  sessionExpirySweepIntervalMs?: number;
  /** PA-317: optional timing/limit overrides for `GET /api/voice/stream` in tests. */
  voiceStreamOptions?: VoiceStreamRouteOptions;
  /** PA-337: injectable APNs transport, relay fetch, PEM key, and clock for tests. */
  nativePushOptions?: Omit<NativePushServiceOptions, 'logger'>;
}

export interface BuiltApp {
  app: FastifyInstance;
  context: PocketContext;
}

export async function buildApp(options: BuildAppOptions): Promise<BuiltApp> {
  // `config` starts as whatever `.env` produced. The database has to open
  // first — `databasePath` itself can never live in it — but everything else
  // in `SETTINGS_FIELDS` is then seeded-once-and-overlaid *before* anything
  // else in this function reads a field off `config`, including Fastify's own
  // `logger.level`/`trustProxy` options below: those are boot-only (Fastify
  // can't be reconfigured after construction), so they must already reflect
  // whatever is persisted as of this boot, not the raw env value.
  let config = options.config;

  // Only close a database we opened. An injected one belongs to the caller,
  // which is what lets a test restart the app against the same data.
  const ownsDb = options.db === undefined;
  if (ownsDb && config.databasePath !== ':memory:') {
    ensureDataDirReady(config);
  }
  const db = options.db ?? openDatabase(config.databasePath);

  // From here on `.env` is no longer consulted for anything in `SETTINGS_FIELDS`
  // — first boot seeds these rows from `config`, every later boot (and every
  // `PATCH /api/settings`) reads/writes only the database.
  config = applyRuntimeSettings(db, config);
  purgeExpiredAuthSessions(db, (options.authClock ?? Date.now)(), config.sessionMaxLifetimeMs);

  const app = Fastify({
    logger: {
      level: options.loggerStream ? 'info' : config.logLevel,
      // Terminal traffic is never logged. Only lifecycle events are.
      redact: {
        paths: [...REDACT_PATHS],
        censor: '[redacted]',
      },
      // The redact list above applies either way, which is the point of
      // putting the test seam here rather than around it: a test reading the
      // audit trail reads it through the same censor production does.
      ...(options.loggerStream
        ? { stream: options.loggerStream }
        : {
            transport: config.isProduction
              ? undefined
              : { target: 'pino/file', options: { destination: 1 } },
          }),
    },
    trustProxy: config.trustProxy,
    bodyLimit: 1024 * 1024,
    // Per-request access logs are off: they add little for a single-user tool,
    // and every terminal WebSocket would write a line naming a session the user
    // may not want on disk. Lifecycle events are logged explicitly instead.
    logController: new LogController({ disableRequestLogging: true }),
  });

  if (resolveExecutable(config.shell) === null) {
    app.log.warn(
      { shell: config.shell },
      `Configured shell (${config.shell}) was not found or is not executable; ` +
        `terminal shell sessions and planner shell commands will fail until shell is updated in Settings.`,
    );
  }

  const auth = new AuthService(db, config.authToken, () => config.sessionTtlMs, {
    maxLifetimeMs: () => config.sessionMaxLifetimeMs,
    ...(options.authClock ? { now: options.authClock } : {}),
    ...(options.sessionTouchIntervalMs === undefined
      ? {}
      : { touchIntervalMs: options.sessionTouchIntervalMs }),
  });
  // PA-228: Live spliced `/code/*` WebSockets tracked by browser session id.
  // Revoking a session (Settings → Active login sessions), logging out, or
  // passing idle TTL / absolute lifetime cap tears down that session's open
  // code-server sockets.
  const codeServerSockets = new CodeServerSocketRegistry();
  const promptHistory = new PromptHistoryStore(db);
  const autocompleteMetrics = new AutocompleteMetricsStore(db);
  const clientErrors = new ClientErrorStore(db);
  // PA-246: prune expired autocomplete metrics (90d) and events (14d / 20k rows) at boot.
  let lastAutocompletePruneAt = (options.authClock ?? Date.now)();
  autocompleteMetrics.prune(lastAutocompletePruneAt);
  const autocompleteTransport = new AutocompleteTransport({
    db,
    encKey: config.settingsEncKey,
    ...(options.plannerLlmFetch ? { fetchImpl: options.plannerLlmFetch } : {}),
    logger: app.log,
  });
  const promptAutocomplete = new PromptAutocompleteService({
    db,
    encKey: config.settingsEncKey,
    ...(options.plannerLlmFetch ? { fetchImpl: options.plannerLlmFetch } : {}),
    logger: app.log,
    metrics: autocompleteMetrics,
    transport: autocompleteTransport,
  });
  const noteAutocomplete = new NoteAutocompleteService(
    autocompleteTransport,
    null,
    autocompleteMetrics,
  );
  auth.onSessionRevoked((sessionId) => {
    codeServerSockets.closeSession(sessionId);
  });
  auth.onAllSessionsRevoked(() => {
    codeServerSockets.closeAll();
  });
  const sessionExpirySweepMs = options.sessionExpirySweepIntervalMs ?? 30_000;
  let sessionExpirySweepTimer: NodeJS.Timeout | null = null;
  const stopSessionExpirySweep = (): void => {
    if (sessionExpirySweepTimer !== null) {
      clearInterval(sessionExpirySweepTimer);
      sessionExpirySweepTimer = null;
    }
  };
  if (sessionExpirySweepMs > 0) {
    sessionExpirySweepTimer = setInterval(() => {
      try {
        if (!db.open) {
          stopSessionExpirySweep();
          return;
        }
        auth.purgeExpired();
        // PA-246: periodic retention sweep for autocomplete metrics (90d) and
        // events (14d / 20k rows), throttled to once per hour.
        const nowMs = (options.authClock ?? Date.now)();
        if (nowMs - lastAutocompletePruneAt >= 60 * 60 * 1000) {
          lastAutocompletePruneAt = nowMs;
          autocompleteMetrics.prune(nowMs);
          pruneNoteFeedSeen(db, nowMs);
        }
      } catch (err) {
        app.log.warn({ errCode: errorCodeOf(err) }, 'session expiry sweep failed');
      }
    }, sessionExpirySweepMs);
    sessionExpirySweepTimer.unref();
  }
  // PA-225: WebAuthn passkeys (`auth_passkeys` + single-use in-memory challenges).
  const passkeys = createServerPasskeyService(
    db,
    options.passkeyChallengeTtlMs === undefined
      ? undefined
      : { challengeTtlMs: options.passkeyChallengeTtlMs },
  );
  // PA-224: In-memory short-lived device sign-in approval codes (gone on restart).
  const deviceAuth = new DeviceApprovalStore({
    ...(options.deviceAuthTtlMs === undefined ? {} : { ttlMs: options.deviceAuthTtlMs }),
    ...(options.deviceAuthMaxPending === undefined ? {} : { maxPending: options.deviceAuthMaxPending }),
    ...(options.deviceAuthPollIntervalMs === undefined
      ? {}
      : { pollIntervalMs: options.deviceAuthPollIntervalMs }),
  });
  // PA-63: the second credential class. See `auth/hub-credentials.ts`.
  const hubCredentials = new HubCredentialStore(db);
  // PA-238: revoking a bound Hub credential (`DELETE /api/auth/hubs/:id`) also
  // immediately closes any live Hub-proxied `/code/*` WebSockets using it.
  hubCredentials.onCredentialRevoked((credentialId) => {
    codeServerSockets.closeSession(`hub:${credentialId}`);
  });
  // PA-118: the third credential class. See `auth/mcp-tokens.ts`.
  const mcpTokens = new McpTokenStore(db);
  // PA-215: the fourth credential class (`pax_`). See `auth/page-watch-tokens.ts`.
  const pageWatchTokens = new PageWatchTokenStore(db);
  // PA-169: the Hub's `/mcp` for sessions started with "attach Fleet MCP".
  const fleetMcp = new FleetMcpAttachStore({ db, encKey: config.settingsEncKey, logger: app.log });
  // PA-192 (Notes 5) / PA-290: session-scoped read-only Notes MCP tokens (one-way sha256 persisted for held reattach).
  const notesMcpAttach = new NotesMcpAttachRegistry(db);
  // PA-277 / PA-290: session-scoped Browser MCP tokens (`pab_`, one-way sha256 persisted for held reattach).
  const browserMcpAttach = new BrowserMcpAttachRegistry(db);
  // PA-278 / PA-290: session-scoped Desktop MCP tokens (`pad_`, one-way sha256 persisted for held reattach).
  const desktopMcpAttach = new DesktopMcpAttachRegistry(db);
  // PA-171: the Hub token this host's webhooks dispatch remote runs with.
  const webhookRouting = new WebhookRoutingStore({ db, encKey: config.settingsEncKey, logger: app.log });
  const remoteRuns = new RemoteRunExecutor({
    client: new HubDispatchClient({
      credential: () => webhookRouting.credential(),
      version: VERSION,
      ...(options.hubDispatchFetch ? { fetchImpl: options.hubDispatchFetch } : {}),
    }),
    ...(options.remoteRunTimings ?? {}),
    logger: app.log,
  });
  const workspaces = new WorkspaceRegistry(
    config.workspaceRoots,
    createWorkspaceStore({
      read: (key) => readSetting(db, key),
      write: (key, value) => writeSetting(db, key, value),
      list: () => readWorkspaces(db),
      insert: (path) => insertWorkspace(db, path),
      delete: (path) => deleteWorkspace(db, path),
    }),
  );
  // A bad build stamp is cosmetic, so `resolveServerVersion` falls back rather
  // than throwing — but it must not do so silently, or a CI mistake ships a
  // fleet of hosts all reporting the checkout's version and drift detection
  // quietly stops working.
  if (VERSION_WARNING !== null) app.log.warn(VERSION_WARNING);

  // PA-62: say which data root was opened, every boot. Before the root was
  // configurable it was impossible to point a scratch server at the real
  // database; now it is only *unlikely*, and this line is what turns a
  // mispointed `POCKETAGENT_DATA_DIR` into something observable rather than a
  // demo script quietly writing into the deployment's state. Logged whether or
  // not the variable is set, since "which database am I using" is the question
  // being answered and the default is as worth stating as an override.
  app.log.info({ dataDir: config.dataDir }, 'data root');

  if (workspaces.getRoots().length === 0) {
    app.log.warn(
      'No project folders yet. Add one from the app, or set ' +
        'POCKETAGENT_WORKSPACE_ROOTS to seed the list on a fresh database.',
    );
  }

  // PA-6 phase 1: the planner's own app-owned scratch/skills directories,
  // siblings of `pocketagent.db` inside the data root rather than a user-picked
  // folder. Naming `config.dataDir` (PA-62) rather than hardcoding `REPO_ROOT`
  // is what makes `POCKETAGENT_DATA_DIR` move all of this mutable state onto one
  // volume together, and the test override above is what keeps a test run from
  // creating real directories next to the real database.
  const plannerWorkspacesRoot =
    options.plannerWorkspacesRoot ?? path.join(config.dataDir, 'planner-workspaces');
  const plannerWorkspaces = new PlannerWorkspaceRegistry(createPlannerWorkspaceStore(db));
  await plannerWorkspaces.ensureDefaultWorkspace(plannerWorkspacesRoot);
  // PA-178: the shared browsers agents log in with. Built before the planner,
  // whose `browser_endpoint`/`request_browser_help` tools use it, and before
  // the session manager, whose children get a running browser's endpoint.
  const browsers = new BrowserService({
    dataDir: config.dataDir,
    workspaces,
    plannerWorkspaces,
    logger: app.log,
    idleMs: (config.browserIdleMinutes ?? 15) * 60_000,
    ...options.browserOptions,
  });
  // PA-277: shared CDP controller for Pocket Agent tools and coding-agent Browser MCP.
  const browserController = new BrowserController(browsers);
  // PA-278: native desktop helper lifecycle manager (off by default, lazy start).
  const desktop = new DesktopHelperService({
    platform: options.hostPlatform ?? process.platform,
    configuredBin: config.desktopHelperBin ?? null,
    isEnabled: () => config.desktopControlEnabled,
    logger: app.log,
    ...options.desktopOptions,
  });
  // PA-289 / PA-292: optional `pa-holder` session holder client/service. Unset
  // or unreachable falls back cleanly to direct spawn without failing boot.
  // Automatic in-place upgrade runs BEFORE `sessions.reattachHeldSessions()`
  // so PA reattaches straight to the upgraded holder (keeping live children).
  setAgentInstallPrefixSource(() => [config.agentInstallPrefix]);
  const holder = new HolderService({
    socketPath: config.holderSocket ?? null,
    isEnabled: () => config.keepAgentsRunningAcrossRestarts,
    isAutoUpgradeEnabled: () => config.upgradeHolderAutomatically,
    db,
    ...(config.holderShippedBin ? { shippedBinPath: config.holderShippedBin } : {}),
    logger: app.log,
    ...options.holderOptions,
  });
  await holder.probe();
  await holder.maybeAutoUpgradeOnBoot();

  const agents = createDefaultRegistry({
    shell: config.shell,
    claudeBin: config.claudeBin,
    agyBin: config.agyBin,
    opencodeBin: config.opencodeBin,
    codexBin: config.codexBin,
    piBin: config.piBin,
    resolveExecutable: (bin) =>
      holder.isAvailable() ? holder.resolveExecutable(bin) : resolveExecutable(bin),
  });
  for (const adapter of options.extraAgents ?? []) agents.register(adapter);
  if (holder.isAvailable()) {
    await holder.refreshRunnerExecutables([...agents.allBins(), 'npm']);
  }

  // PA-28: user-managed Claude Code provider variants, replacing the two that
  // used to be built here from `config.claudeProviders`. Constructing the store
  // hydrates every stored row into `agents` above, so the roster is complete
  // before anything else in this function reads it; each later mutation
  // re-registers synchronously inside its own request.
  const customClaudeProviders = new CustomClaudeProviderStore({
    db,
    registry: agents,
    encKey: config.settingsEncKey,
    logger: app.log,
  });
  // Reads `POCKETAGENT_DEEPSEEK_*` / `POCKETAGENT_OMNIROUTE_*` from raw
  // `process.env` exactly once, ever — deliberately not through `Config`, since
  // they are no longer configuration. See the method's own doc comment.
  customClaudeProviders.migrateLegacyEnvProviders(options.legacyProviderEnv ?? process.env);
  // PA-148: migrates `planner_llm_base_url` / `planner_llm_api_key` into the
  // `default` row in `planner_providers`, deferring the key encryption if
  // `POCKETAGENT_SETTINGS_ENC_KEY` is not yet set (PA-28 deferral rule).
  migrateLegacyPlannerSettings(db, config.settingsEncKey, app.log);
  // PA-306: zero-downtime boot migrations for legacy Embeddings, Gemini Live,
  // and Live-STT settings into the Provider + Model catalog & usage pointers.
  migrateLegacyEmbeddingSettings(db, config.settingsEncKey, app.log);
  migrateLegacyGeminiLiveSettings(db, config.settingsEncKey, app.log);
  migrateLegacyVoiceSettings(db, config, app.log);

  const backend = createBackend({
    id: config.backend,
    tmuxBin: config.tmuxBin,
    tmuxSocket: config.tmuxSocket,
    // The tmux server is long-lived and inherits whatever we hand it, so it
    // must never see the master token.
    serverEnv: buildChildEnv({ cwd: config.workspaceRoots[0] ?? process.cwd() }),
    logger: app.log,
    ...(config.tmuxSessionScopeSlice !== null ? { tmuxSessionScopeSlice: config.tmuxSessionScopeSlice } : {}),
  });

  const backendStatus = await backend.checkAvailable();
  if (!backendStatus.available) {
    throw new Error(
      `Process backend "${backend.id}" is unavailable: ${backendStatus.reason ?? 'unknown reason'}`,
    );
  }

  const push = new PushService(db, app.log);
  push.init(config.pushContact);
  const nativePush = createServerNativePush(db, config.apns, {
    logger: app.log,
    androidPush: config.androidPush ?? null,
    ...(options.nativePushOptions ?? {}),
  });
  auth.onSessionRevoked((sessionId) => {
    nativePush.unregisterBySession(sessionPublicId(sessionId));
  });
  auth.onAllSessionsRevoked(() => {
    nativePush.unregisterAll();
  });

  const childEnv = buildChildEnv({ cwd: config.workspaceRoots[0] ?? process.cwd() });
  const conversations = new ConversationStore({
    workspaces,
    ...(options.conversationsProjectsDir ? { projectsDir: options.conversationsProjectsDir } : {}),
  });
  const agyTranscripts = options.agyTranscripts ?? new AgyTranscriptStore();
  const codexTranscripts = options.codexTranscripts ?? new CodexTranscriptStore();
  const piTranscripts = options.piTranscripts ?? new PiTranscriptStore();
  const adoption = new AdoptionService({
    socket: config.adoptTmuxSocket,
    bin: config.tmuxBin,
    workspaces,
    env: childEnv,
    logger: app.log,
    ...(config.tmuxSessionScopeSlice !== null ? { sessionScopeSlice: config.tmuxSessionScopeSlice } : {}),
  });
  if (adoption.isEnabled()) {
    app.log.warn(
      { socket: config.adoptTmuxSocket },
      'tmux adoption is enabled: panes on that socket whose cwd is inside a ' +
        'workspace root can be attached from the browser',
    );
  }

  /**
   * Assigned once the two queue producers exist, below.
   *
   * A forward reference rather than reordering service construction: the getter
   * is called per request, never at construction, and `ProjectService` is built
   * before `WebhookService` because plenty of things between the two need it.
   */
  let queuedWork: () => Map<string, QueuedRunSummary[]> = () => new Map();

  const hostPlatform = options.hostPlatform ?? process.platform;
  const hostProfileLookupOpts = options.hostProfileLookupOpts;
  const findSystemdRunFn = options.findSystemdRunFn ?? findSystemdRun;
  const getHostProfile = (tmuxBinOverride?: string) =>
    detectHostProfile({
      platform: hostPlatform,
      tmuxBin: tmuxBinOverride ?? config.tmuxBin,
      lookupOpts: hostProfileLookupOpts,
      findSystemdRunFn,
    });

  const projects = new ProjectService({
    workspaces,
    conversations,
    db,
    version: VERSION,
    // PA-228: when the built-in `/code/` SSO proxy is configured via
    // `POCKETAGENT_CODE_SERVER_SOCKET`, always advertise `/code/` so the UI
    // opens the auth-gated proxy rather than any stale external URL.
    getCodeServerBaseUrl: () =>
      config.codeServerTarget !== null ? CODE_SERVER_MOUNT_PREFIX : config.codeServerBaseUrl,
    getQueuedWork: () => queuedWork(),
    // `sessions` is constructed below and needs nothing from this service, so
    // a closure is the only order that works; it is only ever called
    // per-request, long after both exist.
    getRunningSessions: () => sessions.runningCount(),
    // PA-188: keep Notes vaults out of the home Projects list.
    getNoteVaultPaths: () => notesVaults.getVaultPaths(),
    getHostProfile: () => getHostProfile(),
    getDesktopControl: () => desktop.cachedStatus(),
    getHolderStatus: () => holder.getStatus(sessions.sessionModeCounts()),
    platform: hostPlatform,
  });
  const worktrees = new WorktreeService({ workspaces });

  const localCommands = createServerLocalCommandRegistry();

  const sessions = new SessionManager({
    db,
    agents,
    workspaces,
    backend,
    directBackend: new DirectPtyBackend({ logger: app.log }),
    localCommands,
    push,
    // Read live off the mutated `config` object so `PATCH /api/settings`
    // takes effect immediately (matching `SETTINGS_FIELDS`'s `live: true`
    // contract for `maxSessions`, `outputBufferBytes`, and
    // `sessionIdleTimeoutSeconds`).
    get maxSessions() {
      return config.maxSessions;
    },
    get outputBufferBytes() {
      return config.outputBufferBytes;
    },
    get idleTimeoutSeconds() {
      return config.sessionIdleTimeoutSeconds;
    },
    logger: app.log,
    adoption,
    globalSkipPermissionsDefault: config.globalSkipPermissionsDefault,
    titleFor: (cwd, agentSessionId) => conversations.titleFor(cwd, agentSessionId),
    agyTitleFor: (agentSessionId) => agyTranscripts.titleFor(agentSessionId),
    codexTitleFor: (agentSessionId) => codexTranscripts.titleFor(agentSessionId),
    fleetMcp: () => fleetMcp.credential(),
    voiceSpokenSummaryEnabled: () => config.voiceSpokenSummaryEnabled,
    holder,
    holderTerminals: config.holderTerminals === true,
  });
  if (sessions.getGlobalSkipPermissions()) {
    app.log.warn(
      'global skip-permissions switch is ON: every session bypasses approval instead of asking',
    );
  }

  // PA-29 / PA-306: the memory system. Constructed before `plannerChats`
  // because that service's turn loop (rolling-window fold, pre-turn ranking)
  // and its `memory_save`/`memory_search` tools both need it. Resolves the
  // unified embedding target live on every save/search so switching models
  // (including native Gemini `gemini-embedding-001`) takes effect immediately.
  const plannerMemory = new PlannerMemoryService({
    db,
    resolveEmbed: () => {
      const target = resolveEmbeddingTarget(db, config.settingsEncKey);
      if (!target) return null;
      return {
        client: createEmbeddingClient(target, {
          ...(options.plannerLlmFetch ? { fetchImpl: options.plannerLlmFetch } : {}),
        }),
        modelId: target.modelId,
      };
    },
    logger: app.log,
  });

  // PA-37: MCP registries. Constructed before `plannerChats` for the same
  // reason `plannerMemory` is — the turn loop's tool catalog
  // (`list_mcp_tools`/`call_mcp_tool`) needs it.
  const mcpRegistry = new McpRegistryService({ db, encKey: config.settingsEncKey, logger: app.log });

  // PA-38: skills. Same construction-order reason as `mcpRegistry` — the
  // turn loop's tool catalog (`list_skills`/`use_skill`) needs it. The root
  // is a sibling of `data/planner-workspaces`, derived from
  // `config.databasePath`'s directory for the same reason
  // `plannerWorkspacesRoot` is, just above.
  const plannerSkillsRoot = options.plannerSkillsRoot ?? resolvePlannerSkillsRoot(config.dataDir);
  const skills = new SkillRegistryService({ db, plannerWorkspaces, workspaces, skillsRoot: plannerSkillsRoot, logger: app.log });
  // PA-38 round 2: the bundled `skill-creator` meta-skill, seeded once — see
  // that function's own doc comment for why this must run after the service
  // above (so `skillsRoot` already exists) and why it is flag- rather than
  // directory-emptiness-gated.
  await seedDefaultSkills({ skills, skillsRoot: plannerSkillsRoot, db, logger: app.log });

  // PA-53: Telegram bots and their Telegram-id -> Pocket Agent pairings.
  // Constructed before `plannerChats` for the same reason `mcpRegistry`/
  // `skills` are — `send_telegram_message`'s tool `execute` (via
  // `PlannerChatService.executeTool`) needs both stores.
  const telegramBots = new TelegramBotStore({ db, encKey: config.settingsEncKey, logger: app.log });
  const telegramLinks = new TelegramLinksStore(db);
  // PA-96: the Gemini API key (secret-box, so it needs the same encryption
  // key the provider and bot stores do) and the ephemeral-token minting.
  const geminiLive = new GeminiLiveService({
    db,
    encKey: config.settingsEncKey,
    logger: app.log,
    ...(options.geminiFetch ? { fetchImpl: options.geminiFetch } : {}),
  });

  const docWorkspacesRoot =
    options.docWorkspacesRoot ??
    (options.plannerWorkspacesRoot
      ? path.join(path.dirname(options.plannerWorkspacesRoot), 'doc-workspaces')
      : path.join(config.dataDir, 'doc-workspaces'));
  const docWorkspaces = new DocWorkspaceService({
    db,
    dataDir: config.dataDir,
    derivedRootDir: docWorkspacesRoot,
    logger: app.log,
    enableWatchers: options.enableDocWorkspaceWatchers ?? true,
    ...(options.docWorkspaceWatcherOptions ? { watcherOptions: options.docWorkspaceWatcherOptions } : {}),
    ...(options.plannerLlmFetch ? { llmFetch: options.plannerLlmFetch } : {}),
    ...(config.settingsEncKey ? { settingsEncKey: config.settingsEncKey } : {}),
  });

  const notesVaults = new NotesVaultService({
    db,
    workspaces,
    docWorkspaces,
    dataDir: config.dataDir,
    defaultVaultsDir: () => config.notesVaultsDir,
    logger: app.log,
    ...(options.notesVaultOptions ?? {}),
  });

  // PA-193 (Notes 6): Per-vault content-addressed link & tag index, subscribed
  // to Notes 2 `docWorkspaces.onWorkspaceEvents` and threaded into `plannerChats`.
  const notesLinks = new NotesLinkIndexService({
    db,
    docWorkspaces,
    logger: app.log,
  });
  // PA-312 (Notes inline autocomplete, Phase 3): Pinned single-vault cross-note
  // context provider (consulted strictly when `noteAutocompleteContextLevel` is `'rich'`).
  const noteRichContext = new NoteRichContextProvider({
    db,
    docWorkspaces,
    notesLinks,
  });
  noteAutocomplete.attachRichContext(noteRichContext);

  // PA-203 (Notes v2): Dedicated `.pocketagent-notes/vault.json` config service
  // and derived SQLite task index.
  const notesVaultConfig = new NotesVaultConfigService({
    docWorkspaces,
    logger: app.log,
  });
  // PA-340 (Knowledge Import, Phase 1): Encrypted per-source feed bearer auth store.
  const notesFeedSecrets = new NotesFeedSecretStore({
    db,
    docWorkspaces,
    notesVaultConfig,
    encKey: config.settingsEncKey,
    logger: app.log,
  });
  notesVaultConfig.attachFeedSecretStore(notesFeedSecrets);
  const notesKnowledgeScaffold = new NotesKnowledgeScaffoldService({
    docWorkspaces,
    notesVaultConfig,
    logger: app.log,
  });
  const notesClipper = new NotesClipperService({
    db,
    docWorkspaces,
    notesVaultConfig,
    logger: app.log,
    ...(options.notesClipperOptions ?? {}),
  });
  const notesFeedScout = new NotesFeedScoutService({
    db,
    docWorkspaces,
    notesVaultConfig,
    feedSecrets: notesFeedSecrets,
    trustedOrigins: config.trustedFeedOrigins,
    logger: app.log,
    ...(options.notesFeedScoutOptions ?? {}),
  });
  // PA-341 (Knowledge Import, Phase 2): Durable SQLite triage queue & resumable sync.
  const notesImportTriage = new NotesImportTriageService({
    db,
    docWorkspaces,
    notesVaultConfig,
    notesFeedScout,
    logger: app.log,
    ...(options.notesImportTriageOptions ?? {}),
  });
  notesVaultConfig.onKnowledgeSourcesChanged((vaultId, prevSources, nextSources) => {
    notesImportTriage.resetCursorsForChangedSources(vaultId, prevSources, nextSources);
  });
  // PA-342 (Knowledge Import, Phase 3): Background batch vault materializer.
  const notesImportMaterializer = new NotesImportMaterializerService({
    db,
    docWorkspaces,
    notesVaultConfig,
    notesImportTriage,
    notesLinks,
    feedSecrets: notesFeedSecrets,
    trustedOrigins: config.trustedFeedOrigins,
    logger: app.log,
    ...(options.notesImportMaterializerOptions ?? {}),
  });
  notesLinks.attachVaultConfigService(notesVaultConfig);
  const notesIcons = new NotesIconService({
    docWorkspaces,
    notesLinks,
    notesVaultConfig,
    logger: app.log,
  });
  notesVaults.attachIconService(notesIcons);
  notesVaults.attachVaultConfigService(notesVaultConfig);
  const notesTasks = new NotesTaskIndexService({
    db,
    docWorkspaces,
    logger: app.log,
  });
  const notesCalendar = new NotesCalendarService({
    docWorkspaces,
    notesTasks,
    notesVaultConfig,
    logger: app.log,
  });
  // PA-281 (Notes Annotations 1/5): Vault sidecar annotations store + derived index.
  const noteAnnotations = new NoteAnnotationsService({
    db,
    docWorkspaces,
    workspaces,
    logger: app.log,
  });
  // PA-296 (Epic PA-295, Ink Notebooks 1): PDF-backed ink notebooks & sparse page storage.
  const notesInkNotebooks = new NotesInkNotebookService({
    docWorkspaces,
    workspaces,
    dataDir: options.docWorkspacesRoot ?? config.dataDir,
    logger: app.log,
  });

  const envInkRecDebounce = Number(process.env.POCKETAGENT_INK_RECOGNITION_DEBOUNCE_MS);
  const resolvedInkRecDebounceMs =
    options.inkRecognitionDebounceMs !== undefined
      ? options.inkRecognitionDebounceMs
      : Number.isFinite(envInkRecDebounce) && envInkRecDebounce >= 50 && envInkRecDebounce <= 60_000
        ? Math.trunc(envInkRecDebounce)
        : undefined;
  // PA-298 (Epic PA-295, Ink Notebooks 3): Per-vault opt-in handwriting recognition.
  const notesInkRecognition = new NotesInkRecognitionService({
    db,
    dataDir: options.docWorkspacesRoot ?? config.dataDir,
    docWorkspaces,
    notesInkNotebooks,
    logger: app.log,
    ...(resolvedInkRecDebounceMs !== undefined ? { debounceMs: resolvedInkRecDebounceMs } : {}),
    ...(options.inkRecognitionBatchOverride
      ? { recognizeBatchOverride: options.inkRecognitionBatchOverride }
      : {}),
  });
  notesInkNotebooks.attachRecognitionService(notesInkRecognition);
  notesVaults.attachHandwritingRecognitionListener((vaultId, enabled, prevEnabled) => {
    if (enabled && !prevEnabled) {
      notesInkRecognition.scheduleVaultBackfill(vaultId);
    } else if (!enabled) {
      notesInkRecognition.cancelVaultJobs(vaultId);
    }
  });

  // PA-297 (Epic PA-295, Ink Notebooks 2): Host-wide sticker & clipart library.
  const clipart = new ClipartService({
    dataDir: options.docWorkspacesRoot ?? config.dataDir,
    docWorkspaces,
    logger: app.log,
  });

  // PA-299 (Epic PA-295, Ink Notebooks 4): Closed-allowlist Iconify/Openclipart
  // downloader & AI sticker generation via separately configured `image` model.
  const clipartRemote = new ClipartRemoteService({
    clipart,
    iconifyBaseUrl:
      options.clipartRemoteOptions?.iconifyBaseUrl ??
      process.env.POCKETAGENT_CLIPART_ICONIFY_TEST_BASE_URL ??
      null,
    openclipartBaseUrl:
      options.clipartRemoteOptions?.openclipartBaseUrl ??
      process.env.POCKETAGENT_CLIPART_OPENCLIPART_TEST_BASE_URL ??
      null,
    fetchImpl: options.clipartRemoteOptions?.fetchImpl,
  });

  const clipartGenerate = new ClipartGenerateService({
    db,
    clipart,
    settingsEncKey: config.settingsEncKey,
    fetchImpl: options.clipartGenerateFetch ?? options.plannerLlmFetch,
  });

  const plannerChats = new PlannerChatService({
    db,
    browsers,
    browserController,
    desktop,
    // PA-56: `read_settings`/`update_settings`/`update_custom_claude_provider`
    // — `config` is mutated in place by `writeSettingsField`, and
    // `customClaudeProviders` is constructed above (line ~275), well before
    // this, so it threads through the constructor like everything else here.
    // `webhooks`/`cron` cannot — see `attachRunServices` below.
    config,
    aiTitles: options.plannerAiTitles ?? true,
    followUpSuggestions: options.plannerFollowUpSuggestions ?? true,
    customClaudeProviders,
    workspaces,
    plannerWorkspaces,
    docWorkspaces,
    notesLinks,
    notesTasks,
    noteAnnotations,
    notesInkNotebooks,
    notesVaultConfig,
    notesFeedScout,
    clipart,
    clipartGenerate,
    sessions,
    worktrees,
    historyDeps: { sessions, conversations, agyTranscripts, piTranscripts },
    shell: config.shell,
    memory: plannerMemory,
    mcpRegistry,
    skills,
    // PA-44: `list_subagents`' coding-agent half reads this same registry.
    agents,
    // PA-53: `send_telegram_message`'s tool `execute` needs both.
    telegramBots,
    telegramLinks,
    logger: app.log,
    ...(options.plannerLlmFetch ? { llmFetch: options.plannerLlmFetch } : {}),
    ...(options.telegramFetch ? { telegramFetch: options.telegramFetch } : {}),
  });

  // Enable Vector (SVG) sticker generation fallback via any configured chat model.
  clipartGenerate.attachPlannerChats(plannerChats);

  // PA-341 (Knowledge Import, Phase 2): Optional batched LLM pre-classifier.
  const notesImportClassifier = new NotesImportClassifierService({
    db,
    docWorkspaces,
    notesVaultConfig,
    plannerChats,
    logger: app.log,
    ...(options.notesImportClassifierOptions ?? {}),
  });

  // PA-53: the Telegram bridge and its background long-poll loop. Constructed
  // after `plannerChats` (which it drives, the same way `RunExecutor` does
  // for a webhook's Pocket Agent runs) and `mcpRegistry` (its `/mcp` slash
  // command reads it). Started explicitly below alongside `cron.init()`/
  // `webhooks.init()`, and stopped in the same `onClose` hook.
  // PA-136: uploads wait here, outside every working tree, until the prompt
  // naming them is sent. Emptied at boot: nothing staged survives a restart.
  const attachmentStaging = new AttachmentStaging({
    dir: options.attachmentStagingDir ?? path.join(config.dataDir, 'attachment-staging'),
  });
  attachmentStaging.init();
  // PA-137: off unless Settings set `attachmentRetentionDays`; read per sweep.
  const attachmentRetention = new AttachmentRetentionService({
    db,
    retentionDays: () => config.attachmentRetentionDays,
    plannerRoots: () => plannerWorkspaces.list().map((w) => w.path),
    logger: app.log,
  });
  if (!options.disableAttachmentRetention) attachmentRetention.init();

  // PA-137: a document or photo sent to a paired bot is staged under the
  // bot's own principal and landed exactly like a web upload.
  const telegramBridge = new TelegramBridge({
    links: telegramLinks,
    bots: telegramBots,
    plannerChats,
    mcpRegistry,
    attachmentStaging,
    ...(options.telegramFetch ? { fetchImpl: options.telegramFetch } : {}),
    ...(options.telegramAlbumWindowMs !== undefined ? { albumWindowMs: options.telegramAlbumWindowMs } : {}),
    logger: app.log,
  });
  const telegramPoller = new TelegramPollerService({
    bots: telegramBots,
    bridge: telegramBridge,
    logger: app.log,
    ...(options.telegramFetch ? { fetchImpl: options.telegramFetch } : {}),
    ...(options.telegramReconcileIntervalMs !== undefined
      ? { reconcileIntervalMs: options.telegramReconcileIntervalMs }
      : {}),
  });

  const usage = new UsageService([
    createClaudeUsageSource({
      claudeBin: config.claudeBin,
      logger: app.log,
    }),
    // Reuses the same shared `codex app-server` process a real Codex session
    // would talk to (starting it on first use) rather than spawning a second
    // one just for usage — see `SessionManager.getCodexServerForUsage`.
    createCodexUsageSource({
      getServer: () => sessions.getCodexServerForUsage(),
      logger: app.log,
    }),
    createAgyUsageSource({
      agyBin: config.agyBin,
      logger: app.log,
    }),
  ]);

  // PA-68. Constructed here rather than lazily in the route because it owns
  // in-flight install jobs: a service rebuilt per request could not attach a
  // second stream to an install already running. `installPrefix` is a closure
  // over the live config so the setting applies to the next install without a
  // restart, which is what `live: true` in `settings/fields.ts` promises.
  // PA-104: `resolveExecutable` searches the install prefix *last* and must
  // know the live one to demote it from wherever PATH put it — see
  // `installPrefixBinDirs`. A closure over the live config for the same
  // no-restart reason as `installPrefix` below.
  const agentInstall = new AgentInstallService({
    db,
    agents,
    installPrefix: () => config.agentInstallPrefix,
    ...(options.agentInstallRunner ? { runner: options.agentInstallRunner } : {}),
    ...(options.agentInstallFetchScript ? { fetchScript: options.agentInstallFetchScript } : {}),
    ...(options.agentInstallPlatform ? { platform: options.agentInstallPlatform } : {}),
    holder,
    logger: app.log,
  });

  const cron = new CronService({
    db,
    sessions,
    workspaces,
    worktrees,
    agents,
    plannerWorkspaces,
    plannerChats,
    docWorkspaces,
    logger: app.log,
  });

  // PA-29 phase 3: the "dream" pass. Constructed after `plannerMemory` (which
  // it drives) and `plannerWorkspaces` (which it reads), started explicitly
  // below alongside `cron.init()`/`webhooks.init()` rather than folded into
  // either — it has its own workspace-scoped due-check and no run history of
  // its own for a route to read, so nothing in `PocketContext` needs it yet.
  const memoryConsolidation = new MemoryConsolidationService({
    db,
    plannerWorkspaces,
    memory: plannerMemory,
    encKey: config.settingsEncKey,
    logger: app.log,
    ...(options.plannerLlmFetch ? { llmFetch: options.plannerLlmFetch } : {}),
  });

  // PA-198: single-ticket review-loop orchestration ledger & lifecycle hooks.
  const reviewLoops = new ReviewLoopService({
    db,
    sessions,
    workspaces,
    agents,
    customClaudeProviders,
    plannerWorkspaces,
    plannerChats,
    mcpRegistry,
    push,
    usage,
    logger: app.log,
  });
  plannerChats.attachReviewLoopService(reviewLoops);

  // PA-200: epic orchestration ledger & lifecycle hooks.
  const epicOrchestrations = new EpicOrchestrationService({
    db,
    sessions,
    workspaces,
    agents,
    customClaudeProviders,
    plannerWorkspaces,
    plannerChats,
    mcpRegistry,
    push,
    usage,
    logger: app.log,
  });
  plannerChats.attachEpicOrchestrationService(epicOrchestrations);

  const webhooks = new WebhookService({
    db,
    sessions,
    workspaces,
    worktrees,
    agents,
    // PA-10: a webhook's agent may be a Pocket Agent. `plannerChats` is
    // constructed above precisely so this ordering works.
    plannerWorkspaces,
    plannerChats,
    // So a Jira label can also name a custom Claude provider by a slug of its
    // display name (`agent:custom-<slug>`) — constructed above, same reason.
    customClaudeProviders,
    // Shared with interactive sessions: the service carves a reservation out of
    // this so a Jira delivery storm can never take the user's last slots.
    maxSessions: config.maxSessions,
    webhookRouting,
    remoteRuns,
    reviewLoops,
    epicOrchestrations,
    logger: app.log,
  });

  // PA-56: `read_settings`/`update_webhook`/`update_cron_job` (planner tools)
  // need `webhooks`/`cron`, but both are constructed after `plannerChats` —
  // see `PlannerChatService`'s own `runServices` doc comment for why this
  // could not instead go through the constructor. Called once, synchronously,
  // before the server accepts its first request.
  plannerChats.attachRunServices({ webhooks, cron });

  // Browser Context & Audio Bridge service (CoderPad snapshots + live audio transcript/question detection).
  const pageWatch = new PageWatchService({
    db,
    config,
    pageWatchTokens,
    plannerChats,
    logger: app.log,
  });
  plannerChats.attachPageWatchService(pageWatch);

  // PA-20 Phase 3 / PA-306: one instance, shared across every session — reads
  // `sessions.isVoiceModeEnabled` and resolves the assigned `voiceTtsModelId`
  // (falling back to legacy `liveSttUrl`) live on every turn/sentence so both
  // `live-stt` and OpenAI-compatible audio providers work without restart.
  const voiceTts = new VoiceTtsService(
    () => {
      const target = resolveVoiceTtsTarget(db, config.settingsEncKey, config);
      return target ? createVoiceProviderClient(target) : null;
    },
    (sessionId) => sessions.isVoiceModeEnabled(sessionId),
    app.log,
  );
  sessions.setVoiceTts(voiceTts);

  // PA-11: one queue, shared. A webhook delivery, a scheduled run and a human's
  // own prompt all contend for the same working trees, so they have to be
  // ordered against each other rather than each keeping a private queue.

  const promptQueue = new PromptQueueService({
    db,
    sessions,
    queue: webhooks.runQueue,
    logger: app.log,
  });

  // PA-190 (Notes 3): per-vault git sync engine and opt-in worktree merge service.
  // Constructed after `plannerChats` and `webhooks` so it shares `webhooks.runQueue`
  // and derives live turn occupancy from both `sessions` and `plannerChats`.
  const notesSync = new NotesSyncService({
    db,
    workspaces,
    docWorkspaces,
    sessions,
    plannerChats,
    runQueue: webhooks.runQueue,
    enableInterval: options.enableNotesSync ?? true,
    ...(options.notesSyncSweepTickMs !== undefined ? { sweepTickMs: options.notesSyncSweepTickMs } : {}),
    ...(options.notesSyncGitEnv ? { gitEnvOverrides: options.notesSyncGitEnv } : {}),
    onGitChanged: (vaultRealPath) => notesVaults.invalidateGitStatus(vaultRealPath),
    onAnnotationsSynced: (vaultId) => noteAnnotations.reconcileVault(vaultId, { emitEvents: true }),
    logger: app.log,
  });
  const notesWorktrees = new NotesWorktreeService({
    docWorkspaces,
    worktrees,
    sync: notesSync,
    sessions,
    onGitChanged: (vaultRealPath) => notesVaults.invalidateGitStatus(vaultRealPath),
  });
  notesVaults.attachSyncServices(notesSync, notesWorktrees);
  notesVaults.attachChatServices({ projects, sessions, plannerChats });
  notesLinks.attachSyncService(notesSync);
  notesVaultConfig.attachSyncService(notesSync);
  notesKnowledgeScaffold.attachSyncService(notesSync);
  notesClipper.attachSyncService(notesSync);
  notesImportMaterializer.attachSyncService(notesSync);
  notesIcons.attachSyncService(notesSync);
  notesTasks.attachSyncService(notesSync);
  notesCalendar.attachSyncService(notesSync);
  noteAnnotations.attachSyncService(notesSync);
  notesInkNotebooks.attachSyncService(notesSync);
  notesInkRecognition.attachPlannerChats(plannerChats);
  clipart.attachSyncService(notesSync);
  plannerChats.attachVaultWriteLock((vaultId, fn) => notesSync.withVaultWriteLock(vaultId, fn));

  queuedWork = (): Map<string, QueuedRunSummary[]> => {
    const merged = new Map<string, QueuedRunSummary[]>();
    for (const source of [webhooks.queuedByTree(), promptQueue.queuedByTree()]) {
      for (const [tree, items] of source) {
        merged.set(tree, [...(merged.get(tree) ?? []), ...items]);
      }
    }
    // One line per tree, in the order the work will actually run.
    for (const [, items] of merged) items.sort((a, b) => a.position - b.position);
    return merged;
  };

  // PA-69: drain/restart. Constructed after `sessions` and `plannerChats`
  // because it reads live work from both; the *act* of exiting is a hook
  // `server.ts` installs afterwards, so a test app can never exit the runner.
  const admin = new AdminService({ sessions, plannerChats, logger: app.log });

  // PA-118: the MCP server. Constructed last because it composes nearly
  // everything above; `internalApi` is attached to `app` once it is complete.
  const internalApi = new InternalApiClient();
  const mcpWork = new McpWorkService({
    db,
    sessions,
    agents,
    workspaces,
    worktrees,
    promptQueue,
    plannerChats,
    historyDeps: { sessions, conversations, agyTranscripts, piTranscripts },
    maxSessions: config.maxSessions,
    attachmentStaging,
    logger: app.log,
  });

  // PA-199: durable turns coordinator — restores interrupted active turns in
  // place under a boot gate, plus persistent subagent mailbox/watches/timers.
  const durableTurns = new DurableTurnsService({
    db,
    config,
    sessions,
    promptQueue,
    agents,
    workspaces,
    plannerChats,
    webhooks,
    reviewLoops,
    epicOrchestrations,
    cron,
    mcpWork,
    telegramBridge,
    push,
    ...(options.durableTurnSpacingMs !== undefined
      ? { spacingMs: options.durableTurnSpacingMs }
      : {}),
    logger: app.log,
  });
  sessions.setResumingProvider((id) => durableTurns.sessionResumingInfo(id));
  sessions.setConversationResumingChecker((convId) =>
    durableTurns.resumingSessionForConversation(convId),
  );
  sessions.setHasResumingSessionInProvider((cwd) => durableTurns.hasResumingSessionIn(cwd));
  sessions.setCancelResumingHandler((id, reason) =>
    durableTurns.cancelResuming('session', id, reason),
  );
  sessions.setBeforeReactivateHook((id) => webhooks.runQueue.releaseById(id));
  promptQueue.setBootGateGuards({
    isSessionResuming: (id) => durableTurns.isSessionResuming(id),
    reservedTreeRoots: () => durableTurns.reservedTreeRoots(),
    resumingTreeRootFor: (id) => durableTurns.resumingTreeRootFor(id),
  });
  webhooks.setPendingReactivationChecker((id) => durableTurns.isDeliveryPendingReactivation(id));
  webhooks.setPendingTreeRootsProvider(() => durableTurns.reservedTreeRoots());
  webhooks.setSessionResumingChecker((id) => durableTurns.resumingSessionFor(id));
  reviewLoops.setSessionResumingChecker((id) => durableTurns.isResuming('session', id));
  epicOrchestrations.setSessionResumingChecker((id) => durableTurns.isResuming('session', id));
  cron.setPendingReactivationChecker((id) => durableTurns.isCronRunPendingReactivation(id));
  plannerChats.setPendingReactivationChecker((id) => durableTurns.isResuming('planner_chat', id));
  plannerChats.setCancelResumingHandler((id, reason, opts) =>
    durableTurns.cancelResuming('planner_chat', id, reason, opts),
  );
  plannerChats.setSessionBootGateHooks({
    resumingSessionFor: (id) => durableTurns.resumingSessionFor(id),
  });
  mcpWork.setBootGateChecker({
    isSessionResuming: (id) => durableTurns.isResuming('session', id),
    isChatResuming: (id) => durableTurns.isResuming('planner_chat', id),
    resumingSessionFor: (id) => durableTurns.resumingSessionFor(id),
    cancelResuming: (kind, id, reason) => durableTurns.cancelResuming(kind, id, reason),
  });

  // PA-178: a coding session started while its project's browser runs gets
  // that browser's loopback endpoint (and nothing when it does not).
  sessions.setSessionEnvProvider((cwd): Record<string, string> => {
    const cdpUrl = browsers.cdpUrlIfRunning(browsers.scopeForCwd(cwd));
    return cdpUrl ? { [BROWSER_CDP_ENV]: cdpUrl } : {};
  });

  // PA-259 / PA-260: Agent build watch (CI server connections, 15 s reflog
  // PushDetector, 10 s Bamboo + Forgejo Actions BuildTracker, Web Push on finish).
  const ci = new CiBuildWatchService({
    db,
    encKey: config.settingsEncKey,
    workspaces,
    docWorkspaces,
    sessions,
    promptQueue,
    plannerChats,
    push,
    onWatchStateChange: (event) => {
      const phaseMap = {
        waiting: 'queued',
        queued: 'queued',
        running: 'running',
        passed: 'passed',
        failed: 'failed',
        cancelled: 'cancelled',
        'no-build': 'no_build',
      } as const;
      push.emitLiveActivity({
        activityKind: 'ci',
        targetId: event.watchId,
        phase: phaseMap[event.nextState],
        pendingApprovals: 0,
        progressPct: event.progressPct,
        startedAtMs: event.startedAt,
      });
    },
    resumingSessionFor: (id) => {
      const info = durableTurns.resumingSessionFor(id);
      return info ? { sessionId: id, cwd: info.cwd } : null;
    },
    resumingSessionForConversation: (convId) => {
      const ref = durableTurns.resumingSessionForConversation(convId);
      if (!ref) return null;
      const info = durableTurns.resumingSessionFor(ref.sessionId);
      return info ? { sessionId: ref.sessionId, cwd: info.cwd } : null;
    },
    ...(options.ciFetch ? { fetchImpl: options.ciFetch } : {}),
    enableBackgroundPolling: options.enableCiWatch ?? true,
    logger: app.log,
  });

  // PA-260: Optional speed-up — authenticated inbound `forgejo-actions` webhook
  // deliveries nudge BuildTracker to re-poll matching Forgejo watches right away
  // (nudge only; Forgejo REST polling stays the sole source of truth).
  webhooks.setForgejoActionsBuildNudge(({ repoFullName, sha }) => {
    void ci.tracker.nudgeForgejo(repoFullName, sha);
  });

  // PA-301: Wire internal-only CI push-session lookup & best-effort failing log
  // fetcher into WebhookService (keeping POST /api/ci/agent-builds/:id/send-failure
  // strictly human-only and refused from MCP principals per PA-262).
  webhooks.setCiPushRoutingCallbacks({
    findForgejoWatchBySha: (sha, opts) => ci.tracker.findLatestByForgejoSha(sha, opts),
    findBambooWatchByBuildKey: (buildKey, opts) =>
      ci.tracker.findLatestByBambooBuildKey(buildKey, opts),
    nudgeBambooBuild: (buildResultKey, opts) => ci.tracker.nudgeBambooBuild(buildResultKey, opts),
    getWatchById: (watchId) => ci.tracker.get(watchId),
    updateWatchSessionId: (watchId, sessionId) => ci.tracker.updateSessionId(watchId, sessionId),
    fetchFailureLogsForWebhook: (params) => ci.fetchFailureLogsForWebhook(params),
  });

  localCommands.attachServices({ sessions, workspaces, usage });

  // PA-321 (Epic PA-320): Derived FTS5 chat transcript search across coding
  // agents (claude, agy, pi, codex, opencode) and Pocket Agents (planner).
  const transcriptSearch = new TranscriptSearchService({
    db,
    workspaces,
    agents,
    sessions,
    conversations,
    agyTranscripts,
    codexTranscripts,
    piTranscripts,
    plannerWorkspaces,
    plannerChats,
    settingsEncKey: config.settingsEncKey,
    ...(options.plannerLlmFetch ? { llmFetch: options.plannerLlmFetch } : {}),
    logger: app.log,
    enableBackgroundWorkers:
      options.enableTranscriptSearchWorkers ?? config.nodeEnv !== 'test',
    ...options.transcriptSearchOptions,
  });
  transcriptSearch.start();
  plannerChats.attachTranscriptSearchService(transcriptSearch);

  const context: PocketContext = {
    config,
    browsers,
    auth,
    passkeys,
    deviceAuth,
    hubCredentials,
    sessions,
    admin,
    cron,
    durableTurns,
    webhooks,
    reviewLoops,
    epicOrchestrations,
    voiceTts,
    promptQueue,
    localCommands,
    attachmentStaging,
    attachmentRetention,
    workspaces,
    plannerWorkspaces,
    plannerWorkspacesRoot,
    docWorkspaces,
    notesVaults,
    notesSync,
    notesWorktrees,
    notesLinks,
    notesVaultConfig,
    notesKnowledgeScaffold,
    notesClipper,
    notesFeedScout,
    notesFeedSecrets,
    notesImportTriage,
    notesImportClassifier,
    notesImportMaterializer,
    notesIcons,
    notesTasks,
    notesCalendar,
    noteAnnotations,
    notesInkNotebooks,
    notesInkRecognition,
    clipart,
    clipartRemote,
    clipartGenerate,
    plannerChats,
    plannerMemory,
    mcpRegistry,
    skills,
    plannerSkillsRoot,
    ...(options.plannerLlmFetch ? { plannerLlmFetch: options.plannerLlmFetch } : {}),
    agents,
    agentInstall,
    customClaudeProviders,
    telegramBots,
    telegramLinks,
    ...(options.telegramFetch ? { telegramFetch: options.telegramFetch } : {}),
    geminiLive,
    db,
    backend,
    push,
    nativePush,
    conversations,
    agyTranscripts,
    codexTranscripts,
    piTranscripts,
    adoption,
    projects,
    usage,
    worktrees,
    mcpTokens,
    mcpWork,
    fleetMcp,
    notesMcpAttach,
    browserMcpAttach,
    browserController,
    desktop,
    holder,
    desktopMcpAttach,
    webhookRouting,
    pageWatchTokens,
    pageWatch,
    codeServerSockets,
    promptHistory,
    promptAutocomplete,
    noteAutocomplete,
    autocompleteMetrics,
    ci,
    transcriptSearch,
    clientErrors,
    hostPlatform,
    ...(hostProfileLookupOpts !== undefined ? { hostProfileLookupOpts } : {}),
    findSystemdRunFn,
    getHostProfile,
    ...(options.voiceStreamOptions ? { voiceStreamOptions: options.voiceStreamOptions } : {}),
    // Replaced just below, once the context it reads from exists.
    mcpServer: null as unknown as McpServerService,
    browserMcpServer: null as unknown as BrowserMcpServerService,
    desktopMcpServer: null as unknown as DesktopMcpServerService,
  };
  context.mcpServer = new McpServerService({
    deps: { pocket: context, work: mcpWork, api: internalApi },
    version: VERSION,
    resolve: (id) => resolveMcpPrincipal(id),
    logger: app.log,
  });
  context.browserMcpServer = new BrowserMcpServerService({
    controller: browserController,
    version: VERSION,
    resolve: (id) => browserMcpAttach.get(id),
    logger: app.log,
  });
  context.desktopMcpServer = new DesktopMcpServerService({
    desktop,
    version: VERSION,
    resolve: (id) => desktopMcpAttach.get(id),
    logger: app.log,
  });

  // PA-192 (Notes 5): auto-attach in-memory read-only Notes search MCP to
  // structured Claude-family sessions started inside any Notes vault (or one of
  // its opt-in worktrees), and revoke immediately on session exit.
  sessions.setNotesMcpProvider(
    (sessionId, cwd) => {
      const vault = notesVaults.findVaultForCwd(cwd);
      if (!vault) return null;
      const issued = notesMcpAttach.issue(sessionId, vault.name);
      return { url: resolveLocalMcpUrl(app, config), token: issued.token };
    },
    (sessionId) => {
      const principalId = notesMcpAttach.revokeSession(sessionId);
      if (principalId) void context.mcpServer.revoke(principalId);
    },
  );

  // PA-277: attach in-memory loopback Browser MCP (`pab_`) to opt-in
  // structured Claude-family sessions, bound strictly to the session's project
  // browser scope, and revoke immediately on session exit.
  sessions.setBrowserMcpProvider(
    (sessionId, cwd) => {
      const avail = browsers.available();
      if (!avail.available) {
        return { unavailableReason: avail.reason ?? 'No Chromium is available on this host.' };
      }
      const browserId = browsers.scopeForCwd(cwd);
      if (!browserId) {
        return { unavailableReason: 'No shared browser scope exists for this project folder.' };
      }
      const label = browsers.describe(browserId)?.label ?? browserId;
      const issued = browserMcpAttach.issue(sessionId, browserId, label);
      return { url: resolveLocalMcpUrl(app, config, BROWSER_MCP_SERVER_PATH), token: issued.token };
    },
    (sessionId) => {
      const principalId = browserMcpAttach.revokeSession(sessionId);
      if (principalId) void context.browserMcpServer.revoke(principalId);
    },
  );

  // PA-278: attach in-memory loopback Desktop MCP (`pad_`) to opt-in
  // structured Claude-family sessions when desktop control is enabled and
  // installed, and revoke + release the helper lease immediately on exit.
  sessions.setDesktopMcpProvider(
    (sessionId, cwd) => {
      const unavailableReason = desktop.attachUnavailableReason();
      if (unavailableReason !== null) {
        return { unavailableReason };
      }
      const label = workspaces.labelFor(cwd);
      const issued = desktopMcpAttach.issue(sessionId, label);
      desktop.acquireSession(sessionId);
      return { url: resolveLocalMcpUrl(app, config, DESKTOP_MCP_SERVER_PATH), token: issued.token };
    },
    (sessionId) => {
      const principalId = desktopMcpAttach.revokeSession(sessionId);
      if (principalId) void context.desktopMcpServer.revoke(principalId);
      desktop.releaseSession(sessionId);
    },
  );
  // PA-290: re-hydrate persisted hashed per-session MCP tokens on boot when a
  // held Claude session reattaches so Notes, Browser, and Desktop MCP servers
  // keep working seamlessly across PocketAgent restarts.
  sessions.setMcpTokenRestoreProvider((sessionId) => {
    const rows = readSessionMcpTokens(db, sessionId);
    let notesMcpAttached = false;
    let browserMcpAttached = false;
    let desktopMcpAttached = false;
    for (const row of rows) {
      if (row.kind === 'notes' && notesMcpAttach.restoreFromRow(row)) {
        notesMcpAttached = true;
      } else if (row.kind === 'browser' && browserMcpAttach.restoreFromRow(row)) {
        browserMcpAttached = true;
      } else if (row.kind === 'desktop' && desktopMcpAttach.restoreFromRow(row)) {
        desktop.acquireSession(sessionId);
        desktopMcpAttached = true;
      }
    }
    return { notesMcpAttached, browserMcpAttached, desktopMcpAttached };
  });
  app.decorate('pocket', context);
  internalApi.attach(app);
  // PA-134: an approval in a chat an MCP client started reaches a human by push.
  const unwirePlannerPush = wirePlannerApprovalPush(db, plannerChats, push);
  app.addHook('onClose', async () => unwirePlannerPush());
  // PA-178: a browser handoff reaches a human by push, deep-linked to the viewer.
  const unwireBrowserHelpPush = wireBrowserHelpPush(plannerChats, push);
  app.addHook('onClose', async () => unwireBrowserHelpPush());
  // PA-337 / PA-338: fan out push events to registered native iOS/iPadOS APNs devices
  // and emit Live Activity lifecycle updates independently of notification rules.
  const unwireNativePush = wireServerNativePush(push, nativePush);
  const unwireLiveActivityLifecycle = wireServerLiveActivityLifecycle({
    sessions,
    plannerChats,
    push,
  });
  app.addHook('onClose', async () => {
    unwireLiveActivityLifecycle();
    unwireNativePush();
    nativePush.close();
  });

  /**
   * An MCP session's principal, re-read by id. A hub credential reaching the
   * MCP endpoint is resolved through the hub store so revoking it there ends
   * its MCP sessions too.
   */
  function resolveMcpPrincipal(id: string): McpClientIdentity | null {
    const client = mcpTokens.get(id);
    if (client) return client;
    const notesSession = notesMcpAttach.get(id);
    if (notesSession) return notesSession;
    const hub = hubCredentials.list().find((h) => h.id === id);
    return hub ? hubAsMcpPrincipal(hub) : null;
  }

  // PA-174: compute static hardware facts and run the initial cached `nvidia-smi`
  // VRAM probe once at boot so `GET /api/capabilities` never spawns a subprocess.
  await ensureHardwareProbed();

  const { interrupted, recovered } = await sessions.init();
  if (recovered > 0) app.log.info({ recovered }, 'reattached to sessions from a previous run');
  if (interrupted > 0) {
    app.log.info({ interrupted }, 'marked sessions interrupted after restart');
  }

  // PA-199: inspect interrupted active turns BEFORE cron/webhooks mark stale
  // rows failed, so resumable trigger rows stay open and re-attach at boot.
  const bootPlan = await durableTurns.prepareBoot();

  // After `sessions.init()`: this reconciles cron run rows against an
  // already-reconciled session table, and its first tick can create a session.
  await cron.init({ keepRunIds: bootPlan.keepRunIds });

  // Same ordering reason as cron's: this reconciles delivery rows against an
  // already-reconciled session table. Deferring `queue.init()` until
  // `durableTurns.startBootRecovery()` lets interrupted active turns reclaim
  // their working trees ahead of queued deliveries/prompts.
  webhooks.init({ keepDeliveryIds: bootPlan.keepDeliveryIds, deferQueueInit: true });

  // PA-190: wire live turn-completion / idle hooks and start interval sync sweep.
  notesSync.init();

  // PA-259: seed remote-tracking reflog offsets and resume polling any persisted in-flight CI watches.
  await ci.start();

  // No reconciliation needed at boot — a due workspace is simply discovered
  // on the first tick, whenever the server last shut down.
  memoryConsolidation.start();

  // PA-53: no session/delivery-row reconciliation needed at boot, unlike
  // cron/webhooks — a bot's `polling_offset` already picks up exactly where
  // the last run left off, and an enabled bot is simply discovered on the
  // first reconcile tick.
  await telegramPoller.init();

  // PA-199 / PA-122: restore persistent subagent watches and `check_back_in`
  // timers, re-activate interrupted turns (spaced & admission-checked), start
  // the shared RunQueue, drain unclaimed mailboxes, and deliver any queued
  // Pocket Agent prompts left behind by a restart.
  await durableTurns.startBootRecovery();

  await app.register(cookie);
  await app.register(rateLimit, {
    global: false,
    max: 300,
    timeWindow: '1 minute',
  });
  await app.register(websocket, {
    options: { maxPayload: LIMITS.maxMessageBytes },
  });

  // PA-346: Exclude SSE streams, WebSockets, `/code/*` reverse-proxy pipes,
  // and MCP endpoints before `@fastify/compress` binds its `onRoute` hooks.
  app.addHook('onRoute', (routeOptions) => {
    if (shouldBypassCompressionForRoute(routeOptions.url, { websocket: routeOptions.websocket })) {
      routeOptions.compress = false;
    }
  });
  await app.register(compress, {
    globalCompression: true,
    globalDecompression: false,
    encodings: [...HTTP_COMPRESS_ENCODINGS],
    threshold: HTTP_COMPRESS_THRESHOLD_BYTES,
    customTypes: isCompressibleContentType,
    brotliOptions: {
      params: {
        [zlib.constants.BROTLI_PARAM_QUALITY]: 4,
      },
    },
  });

  // ---- Security headers -----------------------------------------------------
  const pinnedExtensionOrigin = config.extensionId ? `chrome-extension://${config.extensionId}` : null;
  app.addHook('onSend', async (request, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    const existingCsp = reply.getHeader('Content-Security-Policy');
    if (reply.getHeader('X-Frame-Options') !== 'SAMEORIGIN') {
      reply.header('X-Frame-Options', 'DENY');
    }
    reply.header('Referrer-Policy', 'no-referrer');
    // Expose CORS header ONLY on `/api/page-watch/*` for the single pinned
    // extension Origin so extension fetches succeed without opening any other
    // route or origin.
    const reqPath = request.url.split('?')[0] ?? '';
    if (
      pinnedExtensionOrigin !== null &&
      reqPath.startsWith(PAGE_WATCH_API_PREFIX) &&
      request.headers.origin === pinnedExtensionOrigin
    ) {
      reply.header('Access-Control-Allow-Origin', pinnedExtensionOrigin);
      reply.header('Vary', 'Origin');
    }
    // An inline artifact carries its own sandboxed policy (`ARTIFACT_CSP`),
    // an inline workspace PDF preview carries `PDF_PREVIEW_CSP`, and a vault
    // icon SVG carries `SVG_ICON_CSP` (PA-205); anything else gets the app's.
    // Matched on the exact value, so no route can loosen the app policy by
    // setting a header of its own.
    if (
      existingCsp !== ARTIFACT_CSP &&
      existingCsp !== PDF_PREVIEW_CSP &&
      existingCsp !== SVG_ICON_CSP
    ) {
      reply.header('Content-Security-Policy', APP_CSP);
    }
    // PA-346: Keep dynamic API, code-server, health, `/` and `/sw.js` responses
    // strictly `no-store` unless the route opted into an explicit Cache-Control.
    if (
      shouldDefaultNoStorePath(reqPath) &&
      reply.getHeader('cache-control') === undefined &&
      reply.raw.getHeader('cache-control') === undefined
    ) {
      reply.header('Cache-Control', CACHE_CONTROL_NO_STORE);
    }
    // PA-223: re-issue the auth cookie whenever sliding expiry updated the DB
    // row, so the browser's cookie deadline tracks the database. Skipped when
    // the route already emitted a Set-Cookie for this cookie (login, logout,
    // or self-revoke).
    if (
      request.authSession?.extended &&
      !hasSetCookieForName(reply.getHeader('set-cookie'), AUTH_COOKIE_NAME)
    ) {
      reply.setCookie(AUTH_COOKIE_NAME, request.authSession.id, {
        ...authCookieOptions(config.cookieSecure),
        maxAge: cookieMaxAgeSeconds(request.authSession.expiresAt, auth.now()),
      });
    }
    return payload;
  });

  // ---- Authentication -------------------------------------------------------
  app.addHook('onRequest', async (request, reply) => {
    const url = request.url.split('?')[0] ?? '';

    // PA-118: the MCP endpoint is the one authenticated path outside `/api/`,
    // named by **exact match** rather than a prefix — `/mcp/x` and `/mcpx` are
    // still the SPA shell.
    const isMcpEndpoint = url === MCP_SERVER_PATH || url === MCP_SERVER_API_ALIAS;
    // PA-277: loopback-only, session-scoped Browser MCP endpoint (`/mcp/browser`),
    // named by exact match and strictly isolated from `/mcp` and `/api/*`.
    const isBrowserMcpEndpoint = url === BROWSER_MCP_SERVER_PATH;
    // PA-278: loopback-only, session-scoped Desktop MCP endpoint (`/mcp/desktop`),
    // named by exact match and strictly isolated from `/mcp` and `/api/*`.
    const isDesktopMcpEndpoint = url === DESKTOP_MCP_SERVER_PATH;
    // PA-228: `/code` and `/code/*` proxy local code-server behind PocketAgent's
    // browser cookie gate. Named explicitly on boundary match (`/code` or
    // `/code/*`, plus single-decoded equivalents) so `/codex` and `/codefoo`
    // stay on the public SPA shell while nothing under `/code/` can ever slip
    // past the early return below.
    const isCodeEndpoint = isCodeServerPath(url);

    // PA-118: an MCP tool calling a route in-process. Only `app.inject()` can
    // produce one — see `InternalApiClient.principalFor` for the two
    // independent reasons a network request carrying the header gets nothing.
    // PA-228: refuse in-process MCP principals on `/code/*` — no MCP client or
    // tool may ever obtain an IDE session.
    const internal = internalApi.principalFor(request);
    if (internal !== null) {
      request.mcpPrincipal = internal;
      if (isCodeEndpoint) {
        return reply.code(403).send({
          error: {
            code: 'cookie_session_required',
            message: 'code-server requires an authenticated browser cookie session.',
          },
        });
      }
      if (isBrowserMcpEndpoint) {
        return reply.code(403).send({
          error: {
            code: 'forbidden',
            message: 'Browser MCP is restricted to local opt-in coding-agent sessions.',
          },
        });
      }
      if (isDesktopMcpEndpoint) {
        return reply.code(403).send({
          error: {
            code: 'forbidden',
            message: 'Desktop MCP is restricted to local opt-in coding-agent sessions.',
          },
        });
      }
      return;
    }

    // Static assets and the SPA shell are public; they contain no secrets and
    // the login screen has to be reachable.
    // LOAD-BEARING: every authenticated path outside `/api/` (`/mcp`, `/mcp/browser`, `/mcp/desktop`, `/code/`)
    // MUST be listed here, or it skips the gate entirely and becomes public.
    if (
      !url.startsWith('/api/') &&
      url !== '/health' &&
      !isMcpEndpoint &&
      !isBrowserMcpEndpoint &&
      !isDesktopMcpEndpoint &&
      !isCodeEndpoint
    ) {
      return;
    }

    if (PUBLIC_API_PATHS.has(url)) return;

    // Inbound webhook deliveries authenticate themselves, by HMAC over the raw
    // body, inside the handler.
    //
    // This must sit *above* the Origin check as well as the cookie check, and
    // that is not an oversight to be tidied up later: a Jira Data Center webhook
    // sends neither an Origin nor a cookie. The Origin gate exists to stop a
    // *browser* being used as a confused deputy, which is irrelevant to a
    // server-to-server POST whose authenticity comes from a signature over the
    // payload instead. Re-adding either check here rejects every real delivery.
    if (isWebhookDelivery(url, request.method)) return;

    // PA-215: `/api/page-watch/*` is exclusively for the pinned Chrome
    // extension (`chrome-extension://<POCKETAGENT_EXTENSION_ID>`). Both Origin
    // and credential checks are closed here so no other origin or token class
    // reaches Page Watch routes, and `pax_` tokens are rejected with 401 on
    // every route outside `/api/page-watch/*`.
    if (url.startsWith(PAGE_WATCH_API_PREFIX)) {
      if (pinnedExtensionOrigin === null) {
        return reply.code(403).send({
          error: {
            code: 'extension_not_configured',
            message: 'POCKETAGENT_EXTENSION_ID is not configured on this server.',
          },
        });
      }
      const origin = request.headers.origin;
      const isReadMethod = request.method === 'GET' || request.method === 'HEAD';
      // Chrome MV3 omits `Origin` on `GET` requests to hosts covered by
      // `host_permissions` (standard Fetch bypass), while ALWAYS sending
      // `Origin: chrome-extension://<id>` on state-changing requests and whenever
      // CORS applies. Require exact pinned extension Origin on every non-GET/HEAD
      // request, and reject any non-matching Origin on GET/HEAD too.
      if (origin !== undefined ? origin !== pinnedExtensionOrigin : !isReadMethod) {
        return reply.code(403).send({
          error: {
            code: 'forbidden_origin',
            message: 'Origin must match the pinned Chrome extension.',
          },
        });
      }
      if (request.method === 'OPTIONS') {
        return reply
          .code(204)
          .header('Access-Control-Allow-Origin', pinnedExtensionOrigin)
          .header('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS')
          .header('Access-Control-Allow-Headers', 'authorization, content-type')
          .header('Access-Control-Max-Age', '600')
          .header('Vary', 'Origin')
          .send();
      }
      if (url === PAGE_WATCH_PAIR_EXCHANGE_PATH && request.method === 'POST') {
        return;
      }
      const bearer = bearerTokenFrom(request.headers.authorization);
      const client = pageWatchTokens.validate(bearer, request.ip);
      if (client !== null) {
        request.pageWatchPrincipal = client;
        return;
      }
      return reply
        .code(401)
        .header('www-authenticate', 'Bearer realm="pocketagent-page-watch"')
        .send({
          error: {
            code: 'unauthorized',
            message: 'A Page Watch extension token is required (Authorization: Bearer pax_…).',
          },
        });
    }

    // PA-215: a `pax_` token presented on any route outside `/api/page-watch/*`
    // is ALWAYS a 401 (never accepted by `/mcp`, `/api/*`, or alongside cookies).
    const presentedBearer = bearerTokenFrom(request.headers.authorization);
    if (presentedBearer?.startsWith(PAGE_WATCH_TOKEN_SCHEME_PREFIX)) {
      return reply.code(401).send({
        error: {
          code: 'unauthorized',
          message: 'Page Watch extension tokens are accepted only on /api/page-watch/*.',
        },
      });
    }

    // CSRF: SameSite=Strict already blocks cross-site cookie sends, but browsers
    // vary. An explicit Origin check on state-changing verbs closes the gap.
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      if (!isOriginAllowed(request.headers.origin, config.allowedOrigins, request.headers.host)) {
        return reply
          .code(403)
          .send({ error: { code: 'forbidden_origin', message: 'Origin not allowed.' } });
      }
    }

    // PA-118: the MCP endpoint takes a bearer credential and nothing else — an
    // MCP client token (scoped), or a hub credential (full scopes, since it is
    // already full-access). Not a cookie: no MCP client holds one, and an
    // ambient credential on an endpoint that starts agents is a CSRF surface
    // for nothing. Conversely a `pam_` token is accepted *only* here; on any
    // other route it falls through to the 401 below, or every MCP token would
    // also be a full REST credential and its scopes would mean nothing.
    if (isBrowserMcpEndpoint) {
      if (!isDirectLoopbackRequest(request)) {
        return reply.code(403).send({
          error: {
            code: 'forbidden',
            message: 'Browser MCP is only reachable from direct loopback (127.0.0.1 / ::1) with no proxy headers.',
          },
        });
      }
      const bearer = bearerTokenFrom(request.headers.authorization);
      const browserSession = browserMcpAttach.validate(bearer);
      if (browserSession !== null) {
        request.browserMcpPrincipal = browserSession;
        return;
      }
      return reply
        .code(401)
        .header('www-authenticate', 'Bearer realm="pocketagent-browser-mcp"')
        .send({
          error: {
            code: 'unauthorized',
            message: 'A session-scoped Browser MCP token (Authorization: Bearer pab_…) is required.',
          },
        });
    }

    if (isDesktopMcpEndpoint) {
      if (!isDirectLoopbackRequest(request)) {
        return reply.code(403).send({
          error: {
            code: 'forbidden',
            message: 'Desktop MCP is only reachable from direct loopback (127.0.0.1 / ::1) with no proxy headers.',
          },
        });
      }
      const bearer = bearerTokenFrom(request.headers.authorization);
      const desktopSession = desktopMcpAttach.validate(bearer);
      if (desktopSession !== null) {
        request.desktopMcpPrincipal = desktopSession;
        return;
      }
      return reply
        .code(401)
        .header('www-authenticate', 'Bearer realm="pocketagent-desktop-mcp"')
        .send({
          error: {
            code: 'unauthorized',
            message: 'A session-scoped Desktop MCP token (Authorization: Bearer pad_…) is required.',
          },
        });
    }

    if (isMcpEndpoint) {
      const bearer = bearerTokenFrom(request.headers.authorization);
      const client = mcpTokens.validate(bearer, request.ip);
      if (client !== null) {
        request.mcpPrincipal = client;
        return;
      }
      // PA-192: ephemeral session-scoped read-only Notes search token (`pan_…`),
      // accepted ONLY on `/mcp` and `/api/mcp`, never on REST routes.
      const notesSession = notesMcpAttach.validate(bearer);
      if (notesSession !== null) {
        request.mcpPrincipal = notesSession;
        return;
      }
      const viaHub = hubCredentials.validate(bearer, request.ip);
      if (viaHub !== null) {
        request.hubPrincipal = viaHub;
        request.mcpPrincipal = hubAsMcpPrincipal(viaHub);
        return;
      }
      return reply
        .code(401)
        .header('www-authenticate', 'Bearer realm="pocketagent-mcp"')
        .send({ error: { code: 'unauthorized', message: 'An MCP client token is required (Authorization: Bearer pam_…).' } });
    }

    const skipSlide =
      request.headers.upgrade?.toLowerCase() === 'websocket' || url === '/api/auth/logout';
    const cookieSession = auth.validateSession(
      request.cookies[AUTH_COOKIE_NAME],
      undefined,
      skipSlide ? { slide: false } : undefined,
    );
    if (cookieSession) {
      request.authSession = cookieSession;
      return;
    }

    // PA-63 / PA-238: a bound Hub presents a scoped `pah_` bearer credential
    // instead of a browser cookie, and this is the *only* place that has to
    // know it exists — covering `/api/*`, `/api/ws`, and (since PA-238) `/code/*`
    // when the operator opted in via boot-time `POCKETAGENT_CODE_SERVER_SOCKET`.
    // Every other bearer class (`pam_`/`phm_`/`pan_` MCP tokens, `pax_` Page
    // Watch tokens, master token as Bearer) and `InternalApiClient` remain
    // refused everywhere under `/code/*`.
    //
    // It sits below the Origin check on purpose. A Hub is not a browser and
    // sends no Origin, which `isOriginAllowed` already permits, so the CSRF
    // gate costs it nothing; what the ordering buys is that a *browser* holding
    // a stolen hub token still cannot be driven cross-site.
    //
    // The master token is deliberately not accepted here. It authenticates
    // `login` and `hub-bind` and nothing else: honouring it as a bearer would
    // recreate exactly the permanent, unrevocable root credential this feature
    // exists to stop a Hub from having to hold.
    //
    // PA-70: the identity is *kept* rather than discarded, because the ticket
    // requires every provisioning action to be logged on both sides and the
    // backend's log is the more important of the two — it is the only record
    // that survives a compromise of the Hub that wrote it. This is the one
    // place a principal is resolved, so `hubPrincipal` being set means exactly
    // "a hub credential authenticated this request"; a cookie session leaves it
    // undefined, which is what lets an audit line distinguish the two without
    // any route learning a second auth path.
    const hub = hubCredentials.validate(bearerTokenFrom(request.headers.authorization), request.ip);
    if (hub !== null) {
      request.hubPrincipal = hub;
      return;
    }

    // PA-228: unauthenticated top-level browser navigations to `/code/*`
    // redirect to `/` so the operator sees PocketAgent's login screen; all
    // other unauthenticated requests (subresources, fetch, rejected bearers)
    // receive `401`, and code-server is never dialed.
    if (isCodeEndpoint && isTopLevelNavigation(request)) {
      return reply.header('cache-control', 'no-store').redirect('/', 302);
    }

    return reply
      .code(401)
      .send({ error: { code: 'unauthorized', message: 'Authentication required.' } });
  });

  // ---- Routes ---------------------------------------------------------------
  const startedAt = Date.now();
  /**
   * The only unauthenticated *read* in the server (`PUBLIC_API_PATHS`), and
   * deliberately still so: a Hub has to decide whether a backend is usable
   * before it can present a credential to it.
   *
   * The return type is annotated rather than inferred so `HealthResponse` is
   * actually load-bearing — the schema sat unused for long enough that its
   * neighbour `ProjectListResponse` silently drifted from the route it
   * describes, and the Hub is about to start parsing this one for real.
   *
   * `protocol` is what makes per-host negotiation possible (PA-61): a client
   * reads it and decides for itself, since the server cannot know which bundle
   * is asking. Nothing sensitive may be added here — see the schema's comment.
   */
  app.get('/health', async (): Promise<HealthResponse> => ({
    status: 'ok' as const,
    version: VERSION,
    protocol: SERVER_PROTOCOL_RANGE,
    uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
  }));

  await app.register(authRoutes);
  await app.register(mcpServerRoutes);
  await app.register(fleetMcpRoutes);
  await app.register(webhookRoutingRoutes);
  await app.register(sessionRoutes);
  await app.register(chatReadRoutes);
  await app.register(chatTrashRoutes);
  await app.register(promptHistoryRoutes);
  await app.register(autocompleteMetricsRoutes);
  await app.register(clientErrorsRoutes);
  await app.register(attachmentRoutes);
  await app.register(agentInstallRoutes);
  await app.register(agentSummaryRoutes);
  await app.register(ciRoutes);
  await app.register(adminRoutes);
  await app.register(worktreeRoutes);
  await app.register(cronRoutes);
  await app.register(customClaudeProviderRoutes);
  await app.register(webhookRoutes);
  await app.register(plannerRoutes);
  await app.register(docWorkspaceRoutes);
  await app.register(notesRoutes);
  await app.register(transcriptSearchRoutes);
  await app.register(clipartRoutes);
  await app.register(mcpRegistryRoutes);
  await app.register(telegramRoutes);
  await app.register(settingsRoutes);
  await app.register(capabilitiesRoutes);
  await app.register(pushRoutes);
  await app.register(usageRoutes);
  await app.register(voiceRoutes);
  await app.register(browserRoutes);
  await app.register(pageWatchRoutes);
  await app.register(websocketRoutes);

  // ---- code-server reverse proxy (PA-228) -----------------------------------
  // Mounted in its own encapsulated plugin scope so removing content-type
  // parsers (streaming raw request bodies byte-for-byte to code-server) leaves
  // every sibling `/api/*` route parsing JSON identically to before.
  await app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', (_request, payload, done) => {
      done(null, payload);
    });

    const handleCodeProxy = async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
      // Defense-in-depth re-assertion of the `onRequest` gate (PA-228 + PA-238):
      // never dial code-server unless a real browser cookie session OR a bound
      // Hub credential (`pah_`) is attached, and no MCP or Page Watch principal
      // is present.
      if (
        (!request.authSession && !request.hubPrincipal) ||
        request.mcpPrincipal ||
        request.pageWatchPrincipal
      ) {
        return void reply
          .code(401)
          .send({ error: { code: 'unauthorized', message: 'Authentication required.' } });
      }

      const target = config.codeServerTarget;
      if (target === null) {
        return void reply.code(503).send({
          error: {
            code: 'code_server_not_configured',
            message: 'code-server proxy is not configured on this host (set POCKETAGENT_CODE_SERVER_SOCKET).',
          },
        });
      }

      const upstreamPath = stripCodeServerPrefix(request.url);
      if (upstreamPath === null) {
        return void reply.code(400).send({
          error: { code: 'bad_request', message: 'Invalid code-server path.' },
        });
      }

      const setCookieHeader = request.authSession?.extended
        ? app.serializeCookie(AUTH_COOKIE_NAME, request.authSession.id, {
            ...authCookieOptions(config.cookieSecure),
            maxAge: cookieMaxAgeSeconds(request.authSession.expiresAt, auth.now()),
          })
        : undefined;

      await proxyCodeServerHttp(request, reply, {
        target,
        upstreamPath,
        viaHub: request.hubPrincipal !== undefined,
        trustProxy: config.trustProxy,
        ...(setCookieHeader === undefined ? {} : { setCookieHeader }),
      });
    };

    scope.all(CODE_SERVER_MOUNT_PATH, async (request, reply) => {
      if (
        (!request.authSession && !request.hubPrincipal) ||
        request.mcpPrincipal ||
        request.pageWatchPrincipal
      ) {
        return reply
          .code(401)
          .send({ error: { code: 'unauthorized', message: 'Authentication required.' } });
      }
      if (config.codeServerTarget === null) {
        return reply.code(503).send({
          error: {
            code: 'code_server_not_configured',
            message: 'code-server proxy is not configured on this host (set POCKETAGENT_CODE_SERVER_SOCKET).',
          },
        });
      }
      if (request.method === 'GET' || request.method === 'HEAD') {
        const queryAt = request.url.indexOf('?');
        const query = queryAt === -1 ? '' : request.url.slice(queryAt);
        // code-server serves relative assets (`./static/...`), so normalize
        // bare `/code` to `/code/` while preserving query params (`?folder=...`).
        return reply
          .header('cache-control', 'no-store')
          .redirect(`${CODE_SERVER_MOUNT_PREFIX}${query}`, 302);
      }
      await handleCodeProxy(request, reply);
      return reply;
    });

    scope.all(`${CODE_SERVER_MOUNT_PREFIX}*`, handleCodeProxy);
  });

  // ---- Raw WebSocket upgrade dispatcher for `/code/*` (PA-228) --------------
  // Intercept `app.server`'s `upgrade` event so `/code/*` upgrades splice at
  // the raw socket level without ever entering `@fastify/websocket` or `ws`
  // (preserving "editor/terminal traffic is never parsed, buffered, or logged"
  // by construction), while every other upgrade (`/api/ws`) delegates untouched
  // to `@fastify/websocket`'s registered listener.
  const fastifyWsUpgradeListeners = app.server.rawListeners('upgrade').slice();
  app.server.removeAllListeners('upgrade');
  const onServerUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer): void => {
    const rawUrl = request.url ?? '/';
    if (isCodeServerPath(rawUrl)) {
      // Node's `http.Server` removes its default socket `'error'` listener when
      // emitting `'upgrade'`. Attach a defensive handler immediately so a
      // client TCP reset (`ECONNRESET`/`EPIPE`) during refusal or handshake
      // validation can never become an uncaught exception.
      const onPreSpliceError = (): void => {
        socket.destroy();
      };
      socket.on('error', onPreSpliceError);

      const presentedBearer = bearerTokenFrom(request.headers.authorization);
      if (presentedBearer?.startsWith(PAGE_WATCH_TOKEN_SCHEME_PREFIX)) {
        refuseCodeServerUpgrade(socket, 401, 'Unauthorized');
        return;
      }
      const cookies = app.parseCookie(request.headers.cookie ?? '');
      // PA-223: WebSocket upgrades cannot emit `Set-Cookie`, so validate with
      // sliding disabled to keep the DB deadline and browser cookie in sync.
      const session = auth.validateSession(cookies[AUTH_COOKIE_NAME], undefined, { slide: false });
      // PA-238: also accept a valid bound Hub credential (`pah_`) while still
      // refusing `pam_`/`phm_`/`pan_`/`pax_`/master bearer tokens.
      const hub =
        session === null
          ? hubCredentials.validate(presentedBearer, resolveClientIp(request, config.trustProxy))
          : null;
      if (!session && !hub) {
        refuseCodeServerUpgrade(socket, 401, 'Unauthorized');
        return;
      }
      // CORS does not cover WebSockets: enforce the same Origin check as HTTP
      // mutations before dialing code-server. (Hub strips `Origin`, so bound
      // Hub upgrades pass while cross-site browsers are refused.)
      if (!isOriginAllowed(request.headers.origin, config.allowedOrigins, request.headers.host)) {
        refuseCodeServerUpgrade(socket, 403, 'Forbidden');
        return;
      }
      const target = config.codeServerTarget;
      if (target === null) {
        refuseCodeServerUpgrade(socket, 503, 'Service Unavailable');
        return;
      }
      const upstreamPath = stripCodeServerPrefix(rawUrl);
      if (upstreamPath === null) {
        refuseCodeServerUpgrade(socket, 400, 'Bad Request');
        return;
      }
      const trustProxy = config.trustProxy || hub !== null;
      spliceCodeServerWebSocket(request, socket, head, {
        target,
        upstreamPath,
        sessionId: session ? session.id : `hub:${hub!.id}`,
        sessionIdPrefix: session ? sessionIdPrefix(session.id) : `hub:${hub!.id.slice(0, 8)}`,
        clientIp: resolveClientIp(request, trustProxy),
        clientProto: resolveClientProto(request, trustProxy),
        sockets: codeServerSockets,
        log: app.log,
      });
      socket.off('error', onPreSpliceError);
      return;
    }
    for (const listener of fastifyWsUpgradeListeners) {
      (listener as (req: IncomingMessage, sock: Duplex, headBuf: Buffer) => void).call(
        app.server,
        request,
        socket,
        head,
      );
    }
  };
  app.server.on('upgrade', onServerUpgrade);

  // ---- Static frontend ------------------------------------------------------
  const shouldServeStatic = options.serveStatic ?? fs.existsSync(config.webDistPath);
  if (shouldServeStatic && fs.existsSync(config.webDistPath)) {
    const staticRoot = path.resolve(config.webDistPath);
    await app.register(fastifyStatic, {
      root: staticRoot,
      index: false,
      // Disable `@fastify/static`'s default `public, max-age=0` so `setHeaders`
      // governs Cache-Control per asset class without being overwritten.
      cacheControl: false,
      setHeaders: (res, filePath) => {
        res.setHeader('Cache-Control', staticAssetCacheControl(staticRoot, filePath));
      },
    });

    // Read once: index.html cannot change while the process is running.
    const indexHtml = fs.readFileSync(path.join(config.webDistPath, 'index.html'));
    const sendIndex = (reply: FastifyReply): FastifyReply =>
      reply.type('text/html; charset=utf-8').header('cache-control', 'no-store').send(indexHtml);

    // `index: false` above makes @fastify/static answer 403 for a directory, so
    // the SPA shell is served explicitly rather than by directory listing.
    app.get('/', async (_request, reply) => sendIndex(reply));

    // Deep links such as /#/s/abc are client-routed; anything that is not an
    // API or `/code` path falls back to the shell.
    app.setNotFoundHandler(async (request, reply) => {
      if (
        request.url.startsWith('/api/') ||
        isCodeServerPath(request.url) ||
        request.url.startsWith('/assets/') ||
        request.url.startsWith('/excalidraw-assets/') ||
        request.url.startsWith('/icon-packs/') ||
        request.url.startsWith('/pdfjs-assets/')
      ) {
        return reply.code(404).send({ error: { code: 'not_found', message: 'Not found.' } });
      }
      return sendIndex(reply);
    });
  } else {
    app.setNotFoundHandler(async (request, reply) => {
      if (request.url.startsWith('/api/') || isCodeServerPath(request.url)) {
        return reply.code(404).send({ error: { code: 'not_found', message: 'Not found.' } });
      }
      return reply
        .code(404)
        .type('text/plain')
        .send(
          'The web UI has not been built.\n\n' +
            'Run `pnpm build` for a single-process deployment, or `pnpm dev` and use the Vite dev server.\n',
        );
    });
  }

  // `preClose`, not `onClose`: Fastify calls the underlying `http.Server
  // .close()` internally, and that call does not resolve while a connection
  // is open and non-idle — a live SSE stream (`push.ts`) or an attached
  // browser WebSocket (`ws/index.ts`) both qualify, and each closes its own
  // kind here via its own `preClose` hook. `closeAllConnections?.()` is the
  // backstop for everything else (plain keep-alive HTTP), and it has to run
  // before that same internal close too, for the identical reason — sitting
  // in `onClose` (its original spot) meant it never got a turn to run, since
  // `onClose` hooks only fire *after* `server.close()` has already resolved.
  app.addHook('preClose', async () => {
    // PA-228: stop the periodic expiry sweep, detach the raw upgrade
    // dispatcher, and close every live spliced code-server WebSocket so
    // `http.Server.close()` resolves immediately.
    stopSessionExpirySweep();
    app.server.removeListener('upgrade', onServerUpgrade);
    codeServerSockets.closeAll();
    // PA-118: an open MCP notification stream is a non-idle connection, so it
    // is closed here for the same reason the SSE and WebSocket kinds are.
    notesMcpAttach.clearAll();
    browserMcpAttach.clearAll();
    desktopMcpAttach.clearAll();
    browserController.clearAll();
    await context.mcpServer.closeAll();
    await context.browserMcpServer.closeAll();
    await context.desktopMcpServer.closeAll();
    await desktop.closeAll();
    app.server.closeAllConnections?.();
  });

  app.addHook('onClose', async () => {
    stopSessionExpirySweep();
    // PA-199: stop non-turn background services first while live coding
    // sessions and Pocket Agent turns are still allowed to finish naturally
    // and settle normally. Only turns still active at the synchronous cut-off
    // point below are preserved in `active_turns` for boot re-activation
    // (parity between graceful restart and SIGKILL).
    durableTurns.stop();
    noteRichContext.close();
    notesLinks.close();
    notesTasks.close();
    notesVaultConfig.close();
    notesInkRecognition.close();
    notesIcons.close();
    noteAnnotations.close();
    await notesImportMaterializer.stop();
    await notesSync.stop();
    docWorkspaces.close();
    usage.stop();
    attachmentStaging.stop();
    attachmentRetention.stop();
    memoryConsolidation.stop();
    telegramPoller.stop();
    telegramBridge.stop();
    pageWatch.stop();
    ci.stop();
    transcriptSearch.stop();
    holder.stop();

    // PA-199 (Round 4 §3): synchronous cutoff point — snapshot active turns and
    // stop scheduling/accepting new triggers BEFORE closing shared browsers so
    // no new trigger can start while Chromium closes, while keeping in-flight
    // watchers attached so any turn that completes cleanly without error during
    // `browsers.shutdown()` leaves the preserved set and settles normally.
    // Turns that error as Chromium closes or remain active when `terminate()` /
    // `abort()` runs stay preserved.
    const preserveHuman = config.durableTurnsHumanEnabled;
    const preserveUnattended = config.durableTurnsUnattendedEnabled;
    plannerChats.beginShutdown({ preserveHuman, preserveUnattended });
    sessions.beginShutdown({ preserveHuman, preserveUnattended });
    cron.beginShutdown();
    webhooks.beginShutdown();
    // PA-178: `Browser.close`, not a signal — a SIGTERM loses a login made
    // in the last ~30 s (see `BrowserService.stop`). Kept before
    // `sessions.shutdown()` so Chromium flushes cookies before the up-to-4 s
    // session teardown wait.
    await browsers.shutdown();
    // Detach (or abandon, when durable turns is off) remaining watchers right
    // before terminating active sessions and aborting active Pocket Agent turns.
    cron.stop({ preserveInFlight: preserveUnattended });
    webhooks.stop({ preserveInFlight: preserveUnattended });
    await Promise.all([plannerChats.shutdown(), sessions.shutdown()]);
    if (ownsDb) db.close();
  });

  return { app, context };
}

/** PA-118: a hub credential on the MCP endpoint, as an MCP principal. */
function hubAsMcpPrincipal(hub: { id: string; label: string }): McpClientIdentity {
  return { id: hub.id, label: `hub:${hub.label}`, scopes: MCP_SCOPES, mintedByHubId: hub.id };
}

/**
 * PA-192 (Notes 5): Resolves the loopback/local HTTP URL for this server's own
 * `/mcp` endpoint so an auto-attached local Claude session can reach it whether
 * the server is bound to loopback, `0.0.0.0`, `::`, or an ephemeral test port.
 */
function resolveLocalMcpUrl(
  app: FastifyInstance,
  config: Config,
  endpointPath: string = MCP_SERVER_PATH,
): string {
  const addr = app.server.address();
  const formatHost = (raw: string): string => {
    if (!raw || raw === '0.0.0.0') return '127.0.0.1';
    if (raw === '::') return '[::1]';
    if (raw.includes(':') && !raw.startsWith('[')) return `[${raw}]`;
    return raw;
  };
  if (addr && typeof addr === 'object' && addr.port > 0) {
    return `http://${formatHost(addr.address)}:${addr.port}${endpointPath}`;
  }
  return `http://${formatHost(config.host)}:${config.port}${endpointPath}`;
}
