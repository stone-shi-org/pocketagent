import type { Config } from './config/index.js';
import type { BrowserService } from './browser/service.js';
import type { BrowserController } from './browser/controller.js';
import type { AuthService, AuthSession } from './auth/index.js';
import type {
  ClientErrorStore,
  DeviceApprovalStore,
  NativePushService,
  PasskeyService,
} from '@pocketagent/node-kit';
import type { HubCredentialIdentity, HubCredentialStore } from './auth/hub-credentials.js';
import type { SessionManager } from './sessions/manager.js';
import type { ServerLocalCommandRegistry } from './sessions/local-commands.js';
import type { WorkspaceRegistry } from './workspaces/index.js';
import type { AgentRegistry } from './agents/registry.js';
import type { AgentInstallService } from './agents/install.js';
import type { CustomClaudeProviderStore } from './agents/custom-providers-store.js';
import type { ProcessBackend } from './backends/index.js';
import type { Db } from './db/index.js';
import type { PushService } from './push/index.js';
import type { ConversationStore } from './conversations/index.js';
import type { AgyTranscriptStore } from './conversations/agy.js';
import type { CodexTranscriptStore } from './conversations/codex.js';
import type { PiTranscriptStore } from './conversations/pi.js';
import type { AdoptionService } from './adopt/index.js';
import type { ProjectService } from './projects/index.js';
import type { McpTokenStore, McpClientIdentity } from './auth/mcp-tokens.js';
import type { PageWatchClientIdentity, PageWatchTokenStore } from './auth/page-watch-tokens.js';
import type { PageWatchService } from './page-watch/service.js';
import type { FleetMcpAttachStore } from './mcp-server/fleet-attach.js';
import type { NotesMcpAttachRegistry } from './mcp-server/notes-attach.js';
import type { BrowserMcpAttachRegistry, BrowserMcpPrincipal } from './mcp-server/browser-attach.js';
import type { BrowserMcpServerService } from './mcp-server/browser-server.js';
import type { DesktopHelperService } from './desktop/service.js';
import type { HolderService } from './holder/index.js';
import type { DesktopMcpAttachRegistry, DesktopMcpPrincipal } from './mcp-server/desktop-attach.js';
import type { DesktopMcpServerService } from './mcp-server/desktop-server.js';
import type { WebhookRoutingStore } from './webhooks/routing-store.js';
import type { McpWorkService } from './mcp-server/work.js';
import type { McpServerService } from './mcp-server/server.js';
import type { UsageService } from './usage/index.js';
import type { WorktreeService } from './git/worktree.js';
import type { CronService } from './cron/index.js';
import type { DurableTurnsService } from './runs/durable-turns.js';
import type { WebhookService } from './webhooks/index.js';
import type { ReviewLoopService } from './webhooks/review-loop.js';
import type { EpicOrchestrationService } from './webhooks/epic-orchestration.js';
import type { PromptQueueService } from './sessions/prompt-queue.js';
import type { PlannerWorkspaceRegistry } from './planner/workspaces.js';
import type { PlannerChatService } from './planner/chats.js';
import type { PlannerMemoryService } from './planner/memory.js';
import type { McpRegistryService } from './planner/mcp/registry-service.js';
import type { SkillRegistryService } from './planner/skills.js';
import type { TelegramBotStore } from './telegram/bots-store.js';
import type { GeminiLiveService } from './planner/gemini-live.js';
import type { TelegramLinksStore } from './telegram/links-store.js';
import type { AdminService } from './admin/index.js';
import type { VoiceTtsService } from './voice/tts-service.js';
import type { VoiceStreamRouteOptions } from './routes/voice.js';
import type { AttachmentStaging } from './attachments/index.js';
import type { AttachmentRetentionService } from './attachments/retention.js';
import type { DocWorkspaceService } from './doc-workspaces/index.js';
import type { NotesVaultService } from './notes/vaults.js';
import type { NotesSyncService } from './notes/sync.js';
import type { NotesWorktreeService } from './notes/worktrees.js';
import type { NotesLinkIndexService } from './notes/link-index.js';
import type { NotesVaultConfigService } from './notes/vault-config.js';
import type { NotesKnowledgeScaffoldService } from './notes/knowledge-scaffold.js';
import type { NotesClipperService } from './notes/clipper.js';
import type { NotesFeedSecretStore } from './notes/feed-secrets.js';
import type { NotesFeedScoutService } from './notes/feed-scout.js';
import type { NotesImportTriageService } from './notes/import-triage.js';
import type { NotesImportClassifierService } from './notes/import-classifier.js';
import type { NotesImportMaterializerService } from './notes/import-materializer.js';
import type { NotesIconService } from './notes/icons.js';
import type { NotesTaskIndexService } from './notes/task-index.js';
import type { NotesCalendarService } from './notes/calendar.js';
import type { NoteAnnotationsService } from './notes/annotations.js';
import type { NotesInkNotebookService } from './notes/ink-notebooks.js';
import type { NotesInkRecognitionService } from './notes/ink-recognition.js';
import type { ClipartGenerateService } from './clipart/generate.js';
import type { ClipartService } from './clipart/index.js';
import type { ClipartRemoteService } from './clipart/remote-sources.js';
import type { CodeServerSocketRegistry } from './code-server/index.js';
import type { PromptHistoryStore } from './prompt-history/store.js';
import type { PromptAutocompleteService } from './prompt-history/autocomplete.js';
import type { NoteAutocompleteService } from './notes/autocomplete.js';
import type { AutocompleteMetricsStore } from './prompt-history/metrics-store.js';
import type { CiBuildWatchService } from './ci/index.js';
import type { TranscriptSearchService } from './transcript-search/index.js';
import type { ExecutableLookupOptions } from './agents/registry.js';
import type { HostProfileCapabilities } from './capabilities/host-profile.js';

export interface PocketContext {
  config: Config;
  auth: AuthService;
  /** PA-225: WebAuthn passkeys for browser login (public keys in `auth_passkeys`,
      single-use challenges in memory). */
  passkeys: PasskeyService;
  /** PA-224: In-memory short-lived device sign-in approval codes (gone on restart). */
  deviceAuth: DeviceApprovalStore;
  /** PA-63: hub credentials — the second credential class, checked by the same
      `onRequest` gate that checks a session cookie. */
  hubCredentials: HubCredentialStore;
  sessions: SessionManager;
  /** PA-69: is it safe to stop, and the seam through which we ask to. */
  admin: AdminService;
  cron: CronService;
  /** PA-199: durable turns & boot-time re-activation coordinator. */
  durableTurns: DurableTurnsService;
  webhooks: WebhookService;
  /** PA-198: single-ticket coding → review → rework orchestration service. */
  reviewLoops: ReviewLoopService;
  /** PA-200: epic orchestration service (dependency-ordered children + optional epic-wide review). */
  epicOrchestrations: EpicOrchestrationService;
  /** PA-20 Phase 3: sentence-chunked TTS for live-listen/talk-back mode —
      see `voice/tts-service.ts`'s doc comment. */
  voiceTts: VoiceTtsService;
  /** PA-11: a human's follow-up prompts waiting on a busy working tree. */
  promptQueue: PromptQueueService;
  /** PA-232: server-side registry of PocketAgent-handled local slash commands and terminal-only tables. */
  localCommands: ServerLocalCommandRegistry;
  /** PA-136: uploaded files waiting for the prompt that names them. */
  attachmentStaging: AttachmentStaging;
  /** PA-137: the landed-attachment retention sweep. */
  attachmentRetention: AttachmentRetentionService;
  workspaces: WorkspaceRegistry;
  /** PA-6 phase 1: the planner's own app-owned scratch/skills directories. */
  plannerWorkspaces: PlannerWorkspaceRegistry;
  /** Where a new planner workspace's directory is created on disk. */
  plannerWorkspacesRoot: string;
  /** PA-142: host-folder document workspaces and derived text store. */
  docWorkspaces: DocWorkspaceService;
  /** PA-188 (Notes 1): Obsidian-style Notes vaults (`WorkspaceRegistry` + `doc_workspaces` kind='notes'). */
  notesVaults: NotesVaultService;
  /** PA-190 (Notes 3): Per-vault git sync engine (commit / pull --rebase / push, conflicts). */
  notesSync: NotesSyncService;
  /** PA-190 (Notes 3): Opt-in vault reorganization worktrees and merge workflow. */
  notesWorktrees: NotesWorktreeService;
  /** PA-193 (Notes 6): Server-side content-addressed link/tag index and link-updating rename service. */
  notesLinks: NotesLinkIndexService;
  /** PA-203 (Notes v2): Dedicated `.pocketagent-notes/vault.json` config service & watcher. */
  notesVaultConfig: NotesVaultConfigService;
  /** PA-327 (Notes Knowledge Studio, Phase 1): Idempotent Knowledge Studio vault scaffolder. */
  notesKnowledgeScaffold: NotesKnowledgeScaffoldService;
  /** PA-330 (Notes Knowledge Studio, Phase 4): SSRF-safe URL & arXiv paper clipper into `raw/`. */
  notesClipper: NotesClipperService;
  /** PA-331 (Notes Knowledge Studio, Phase 5): Deterministic SSRF-safe feed scout engine (RSS, JSON Feed 1.1, HF, arXiv, HN). */
  notesFeedScout: NotesFeedScoutService;
  /** PA-340 (Knowledge Import, Phase 1): Encrypted per-source feed bearer auth store (`note_feed_source_secrets`). */
  notesFeedSecrets: NotesFeedSecretStore;
  /** PA-341 (Knowledge Import, Phase 2): Durable SQLite triage queue, dedup ledger, and resumable sync service. */
  notesImportTriage: NotesImportTriageService;
  /** PA-341 (Knowledge Import, Phase 2): Optional batched LLM pre-classifier for pending triage items. */
  notesImportClassifier: NotesImportClassifierService;
  /** PA-342 (Knowledge Import, Phase 3): Background batch vault materializer, image downloader & GitHub catalog service. */
  notesImportMaterializer: NotesImportMaterializerService;
  /** PA-205 (Notes v2): Iconize-compatible folder & file icon resolver and custom SVG store. */
  notesIcons: NotesIconService;
  /** PA-203 (Notes v2): Derived SQLite task index and single-line task splice mutations. */
  notesTasks: NotesTaskIndexService;
  /** PA-207 (Notes v2 5): Calendar views (daily/weekly/monthly/yearly) and Day Planner timeline service. */
  notesCalendar: NotesCalendarService;
  /** PA-281 (Notes Annotations 1/5): Personal sidecar annotation store & derived SQLite index. */
  noteAnnotations: NoteAnnotationsService;
  /** PA-296 (Epic PA-295, Ink Notebooks 1): PDF-backed ink notebook import and sparse per-page storage. */
  notesInkNotebooks: NotesInkNotebookService;
  /** PA-298 (Epic PA-295, Ink Notebooks 3): Opt-in per-vault handwriting recognition & Convert to text. */
  notesInkRecognition: NotesInkRecognitionService;
  /** PA-297 (Epic PA-295, Ink Notebooks 2): Host-wide shared clipart/sticker library under `<dataDir>/clipart/`. */
  clipart: ClipartService;
  /** PA-299 (Epic PA-295, Ink Notebooks 4): Closed-allowlist Iconify & Openclipart sticker downloader. */
  clipartRemote: ClipartRemoteService;
  /** PA-299 (Epic PA-295, Ink Notebooks 4): AI sticker generation via configured `image`-capable model. */
  clipartGenerate: ClipartGenerateService;
  /** PA-6 phase 2: planner chat CRUD and the turn loop. */
  plannerChats: PlannerChatService;
  /** PA-29: the memory system — see `planner/memory.ts`'s doc comment. */
  plannerMemory: PlannerMemoryService;
  /** PA-37: MCP registries — see `planner/mcp/registry-service.ts`'s doc comment. */
  mcpRegistry: McpRegistryService;
  /** PA-38: skills — see `planner/skills.ts`'s doc comment. */
  skills: SkillRegistryService;
  /** Where the global skills catalog lives on disk. */
  plannerSkillsRoot: string;
  /** PA-29: injected in tests so a route that builds its own ad hoc
      `PlannerLlmClient` (`POST /api/planner/settings/embeddings/test`) never
      makes a real network call either — the same fetch override
      `PlannerChatService`/`MemoryConsolidationService` already accept via
      their own constructors, just decorated here too since this one route
      builds a client directly rather than through either service. */
  plannerLlmFetch?: typeof fetch;
  agents: AgentRegistry;
  /** PA-68: on-demand agent CLI installation — see `agents/install.ts`. */
  agentInstall: AgentInstallService;
  /** PA-28: user-managed Claude Code provider variants, kept in sync with `agents`. */
  customClaudeProviders: CustomClaudeProviderStore;
  /** PA-53: Telegram bots (secret-backed rows) and their Telegram-id -> Pocket
      Agent pairings — see `telegram/bridge.ts`'s doc comment for how a chat
      turn is driven from an inbound message. */
  telegramBots: TelegramBotStore;
  telegramLinks: TelegramLinksStore;
  /** Injected in tests so a Telegram "Test" button's `getMe()` call
      (`routes/telegram.ts`) never makes a real network call — same reasoning
      as `plannerLlmFetch`. */
  telegramFetch?: typeof fetch;
  /** PA-96: the encrypted Gemini API key and ephemeral-token minting. */
  geminiLive: GeminiLiveService;
  db: Db;
  backend: ProcessBackend;
  push: PushService;
  /** PA-337: Native iOS/iPadOS APNs device registry and direct/relay sender. */
  nativePush: NativePushService;
  conversations: ConversationStore;
  agyTranscripts: AgyTranscriptStore;
  codexTranscripts: CodexTranscriptStore;
  piTranscripts: PiTranscriptStore;
  adoption: AdoptionService;
  projects: ProjectService;
  usage: UsageService;
  worktrees: WorktreeService;
  /** PA-118: the MCP server — its tokens, its work-starting half and its endpoint. */
  mcpTokens: McpTokenStore;
  mcpWork: McpWorkService;
  mcpServer: McpServerService;
  /** PA-169: the Hub's `/mcp`, as this host's sessions may attach it. */
  fleetMcp: FleetMcpAttachStore;
  /** PA-192 (Notes 5): in-memory session-scoped read-only Notes MCP tokens auto-attached to vault sessions. */
  notesMcpAttach: NotesMcpAttachRegistry;
  /** PA-277: in-memory session-scoped Browser MCP tokens (`pab_`) and dedicated loopback MCP server. */
  browserMcpAttach: BrowserMcpAttachRegistry;
  browserMcpServer: BrowserMcpServerService;
  /** PA-278: native desktop helper service, ephemeral `pad_` tokens, and dedicated loopback MCP server. */
  desktop: DesktopHelperService;
  /** PA-289: optional `pa-holder` session holder client/service (direct fallback when unset/unreachable). */
  holder: HolderService;
  desktopMcpAttach: DesktopMcpAttachRegistry;
  desktopMcpServer: DesktopMcpServerService;
  /** PA-171: where this host's webhooks dispatch remote runs, through the Hub. */
  webhookRouting: WebhookRoutingStore;
  /** PA-178: the shared browsers agents log in with, and the live viewer's source. */
  browsers: BrowserService;
  /** PA-277: first-class CDP controller over the shared browsers. */
  browserController: BrowserController;
  /** PA-215: `pax_` extension tokens and pairing codes. */
  pageWatchTokens: PageWatchTokenStore;
  /** PA-215: Page Watch sessions and question-extraction pipeline. */
  pageWatch: PageWatchService;
  /** PA-228: Live spliced `/code/*` WebSockets indexed by browser session id. */
  codeServerSockets: CodeServerSocketRegistry;
  /** PA-242: Server-side human prompt history for recall and inline autocomplete. */
  promptHistory: PromptHistoryStore;
  /** PA-244: Model-backed inline prompt continuation (`POST /api/complete`). */
  promptAutocomplete: PromptAutocompleteService;
  /** PA-311: Opt-in model-backed inline note continuation (`POST /api/notes/vaults/:id/complete`). */
  noteAutocomplete: NoteAutocompleteService;
  /** PA-246: Autocomplete daily metrics counters and bounded event log ring buffer. */
  autocompleteMetrics: AutocompleteMetricsStore;
  /** PA-259: Agent build watch — encrypted CI server connections, push detector, and Bamboo tracker. */
  ci: CiBuildWatchService;
  /** PA-321 (Epic PA-320): Derived FTS5 chat transcript search across coding agents & Pocket Agents. */
  transcriptSearch: TranscriptSearchService;
  /** Frontend crash & unhandled error logs collected from browser clients. */
  clientErrors: ClientErrorStore;
  /**
   * PA-275: Effective host platform and measured profile probe (injectable in
   * tests so Windows / missing-tmux hosts can be exercised on Linux CI).
   */
  hostPlatform: NodeJS.Platform;
  hostProfileLookupOpts?: ExecutableLookupOptions;
  findSystemdRunFn: () => string | null;
  getHostProfile: (tmuxBin?: string) => HostProfileCapabilities;
  /** PA-317: optional timing/limit overrides for `GET /api/voice/stream` (tests). */
  voiceStreamOptions?: VoiceStreamRouteOptions;
}

declare module 'fastify' {
  interface FastifyInstance {
    pocket: PocketContext;
  }

  interface FastifyRequest {
    /**
     * PA-70: set by `app.ts`'s single auth gate when a *hub credential*
     * authenticated this request, and left undefined for a cookie session.
     *
     * It exists so a mutation can name who made it. PA-63 deliberately kept
     * the gate the only thing that knows hub credentials exist, and this does
     * not weaken that: no route consults it to *decide* anything — a hub
     * credential is full-access exactly like a session, by that ticket's own
     * design — it is read only by audit lines, which is the one question a
     * route legitimately has about its caller.
     */
    hubPrincipal?: HubCredentialIdentity;
    /**
     * PA-118: set by the same gate when this request is an MCP client's — a
     * `pam_` token on the MCP endpoint, a hub credential on the MCP endpoint
     * (full scopes, labelled `hub:<label>`), or an MCP tool's own in-process
     * call to a route (`mcp-server/internal-api.ts`). Read by audit lines, and
     * by exactly one decision: an MCP principal may not manage MCP tokens.
     */
    mcpPrincipal?: McpClientIdentity;
    /**
     * PA-277: set by `app.ts`'s auth gate ONLY on loopback `BROWSER_MCP_SERVER_PATH`
     * (`/mcp/browser`) when authenticated by a session-scoped `pab_` token.
     */
    browserMcpPrincipal?: BrowserMcpPrincipal;
    /**
     * PA-278: set by `app.ts`'s auth gate ONLY on loopback `DESKTOP_MCP_SERVER_PATH`
     * (`/mcp/desktop`) when authenticated by a session-scoped `pad_` token.
     */
    desktopMcpPrincipal?: DesktopMcpPrincipal;
    /**
     * PA-223: set by `app.ts`'s auth gate (and by `GET /api/auth/me`) when a
     * valid browser cookie session authenticated this request. Read by the
     * `onSend` hook and `openSseStream` to re-issue `Set-Cookie` whenever
     * sliding expiry moved `expires_at`, and by cookie-only routes to avoid a
     * second SQLite lookup.
     */
    authSession?: AuthSession;
    /**
     * PA-215: set by `app.ts`'s single auth gate when a `pax_` Chrome extension
     * token authenticated a `/api/page-watch/*` request from the pinned
     * extension Origin.
     */
    pageWatchPrincipal?: PageWatchClientIdentity;
  }
}
