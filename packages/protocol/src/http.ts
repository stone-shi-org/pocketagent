import { z } from 'zod';
import {
  AdoptableTarget,
  AgentInfo,
  BrowseEntry,
  clampTitle,
  ConversationInfo,
  DiscoveredFolder,
  HostInfo,
  ProjectInfo,
  SessionInfo,
  WorkspaceEntry,
} from './session.js';
import { EffortLevel, PermissionDecision, SessionTransport } from './agent-events.js';
import { LIMITS } from './limits.js';
import { ProtocolRange } from './protocol-negotiation.js';
import { TranscriptWord, VoiceAudioUpload } from './voice-audio.js';
import { VoiceStreamTarget } from './voice-stream.js';
import { HostCapabilityTag } from './capabilities.js';
import { BrowserTreeEntry } from './browser.js';

export const LoginRequest = z.object({
  token: z.string().min(1).max(512),
});
export type LoginRequest = z.infer<typeof LoginRequest>;

export const LoginResponse = z.object({
  ok: z.literal(true),
  expiresAt: z.number().int(),
});
export type LoginResponse = z.infer<typeof LoginResponse>;

export const MeResponse = z.object({
  authenticated: z.boolean(),
  expiresAt: z.number().int().nullable(),
  /** PA-225: true when at least one passkey is registered for the request's hostname. */
  hasPasskeys: z.boolean().optional(),
  /** PA-225: true when passkeys exist, but none for the request's hostname. */
  hasPasskeysOtherHost: z.boolean().optional(),
});
export type MeResponse = z.infer<typeof MeResponse>;

/**
 * Session creation input.
 *
 * Note what is absent: no command, no args, no env, no shell string. The client
 * chooses an agent id from the server-side registry and a cwd that must resolve
 * inside a configured workspace root. That is the whole attack surface.
 */
export const CreateSessionRequest = z.object({
  agent: z.string().min(1).max(64),
  cwd: z.string().min(1).max(4096),
  cols: z.number().int().min(LIMITS.minCols).max(LIMITS.maxCols).default(80),
  rows: z.number().int().min(LIMITS.minRows).max(LIMITS.maxRows).default(24),
  title: z.string().transform(clampTitle).optional(),
  /** Defaults to the agent's preferred transport. */
  transport: SessionTransport.optional(),
  /** Resume a previous structured conversation by its agent session id. */
  resumeAgentSessionId: z.string().max(128).optional(),
  /**
   * When resuming, branch onto a new conversation id instead of appending to
   * the original transcript. Defaults to false so resuming continues the chat in-place.
   */
  forkSession: z.boolean().default(false),
  /** Attach to an existing tmux pane instead of starting a new process. */
  adoptTargetId: z.string().max(256).optional(),
  /**
   * Run this session with tool approvals bypassed instead of routed to the
   * browser (Claude Code's `--dangerously-skip-permissions` / the SDK's
   * `bypassPermissions` mode). Defaults to false: approval-on-every-call is
   * the whole point of PocketAgent, so this must be an explicit per-session
   * choice, never a silent default. Only agents that report
   * `supportsSkipPermissions` in `AgentInfo` honour it.
   */
  skipPermissions: z.boolean().default(false),
  /**
   * Model to start this session on (the Claude Agent SDK's model alias or
   * full id for `claude`; each other backend's own model id/value otherwise —
   * see `ModelInfo.value`). Optional: omitted means "whatever the agent's own
   * default is", same as before this field existed. Every structured backend
   * honours it (`claude`, `agy`, `opencode`, `codex`, `pi`) — see
   * `AgentInfo.defaultModel` for where the composer sources a value to
   * pre-fill this with, since nothing about model choice is knowable before a
   * session exists to ask.
   */
  model: z.string().min(1).max(200).optional(),
  /**
   * Effort level to start this session on. `null` explicitly means "the
   * model's own default" (distinct from omitting the field, which means "use
   * whatever was cached from a prior session, if anything" — see
   * `AgentInfo.defaultEffort`). Honoured by `claude`, `codex`, and `pi` — the
   * three backends with a genuine per-turn effort switch; `agy` and
   * `opencode` report `ModelInfo.supportsEffort: false` for every model (see
   * `normalizeAgyModelList`/`normalizeOpencodeModels`) and ignore this field.
   */
  effort: EffortLevel.nullable().optional(),
  /**
   * PA-184: initial operating mode for a structured session whose backend
   * supports modes (e.g. `agy acp`'s `default`, `plan`, `accept-edits`,
   * `auto`). Auto-approving modes (`auto`, `accept-edits`, or any mode outside
   * `default`/`plan`) are refused for MCP principals (`403`) and for unattended
   * triggers unless their own `skipPermissions` decision already covers it.
   */
  mode: z.string().min(1).max(64).optional(),
  /**
   * PA-169: attach the Hub's `/mcp` (list hosts, dispatch to one, wait) to
   * this session, so its agent can send work to other machines. Structured
   * Claude sessions only, on a host the Hub has offered it to
   * (`GET /api/fleet-mcp`). Off unless asked for, and disclosed on the
   * session for its whole life (`SessionInfo.fleetMcpAttached`). Never
   * honoured for a request an MCP client made — that is the loop guard.
   */
  attachFleetMcp: z.boolean().optional(),
  /**
   * PA-277: attach PocketAgent's in-memory loopback Browser MCP server
   * (`pocketagent-browser`) to this session, bound to this project's shared
   * PA-178 Chromium. Structured Claude-family sessions only, off by default,
   * disclosed for the session's whole life (`SessionInfo.browserMcpAttached`),
   * and refused for requests made by an MCP client.
   */
  attachBrowserMcp: z.boolean().optional(),
  /**
   * PA-278: attach PocketAgent's in-memory loopback Desktop MCP server
   * (`pocketagent-desktop`) to this session. Requires `desktopControlEnabled`
   * on this host and an available desktop helper. Structured Claude-family
   * sessions only, off by default, disclosed for the session's whole life
   * (`SessionInfo.desktopMcpAttached`), and refused for requests made by an
   * MCP client.
   */
  attachDesktopMcp: z.boolean().optional(),
  /**
   * PA-233: additional working directories passed to the Claude Agent SDK at
   * spawn time (`Options.additionalDirectories`). Every entry is canonicalized
   * and validated against configured workspace roots server-side via
   * `WorkspaceRegistry.resolveWorkspacePath`.
   */
  additionalDirectories: z.array(z.string().min(1).max(4096)).max(32).optional(),
});
export type CreateSessionRequest = z.infer<typeof CreateSessionRequest>;

/**
 * Create a git worktree for an existing project, on its own branch.
 *
 * A separate, explicit step from `CreateSessionRequest` rather than fields on
 * it: it mutates the filesystem (and the project's git state) where session
 * creation otherwise never does, so it gets its own audit point — the same
 * reasoning that keeps `POST /api/workspaces/add` separate from starting a
 * session. The resulting `cwd` is handed to `POST /api/sessions` afterward
 * like any other directory.
 *
 * `current` never reuses the branch already checked out in the project's main
 * worktree — git refuses to check the same branch out twice — so the server
 * mints a new branch name off its tip instead.
 */
export const CreateWorktreeRequest = z
  .object({
    /** The existing project directory to branch from. */
    cwd: z.string().min(1).max(4096),
    branchMode: z.enum(['new', 'current']),
    /** Required when `branchMode` is `"new"`; validated against git's own ref-name rules. */
    branchName: z.string().min(1).max(200).optional(),
  })
  .refine((v) => v.branchMode !== 'new' || !!v.branchName?.trim(), {
    message: 'branchName is required when creating a new branch.',
    path: ['branchName'],
  });
export type CreateWorktreeRequest = z.infer<typeof CreateWorktreeRequest>;

export const CreateWorktreeResponse = z.object({
  /** Canonical path of the new worktree; pass this as `cwd` to `POST /api/sessions`. */
  cwd: z.string(),
  /** The branch actually checked out there — may differ from a requested `branchName`. */
  branch: z.string(),
});
export type CreateWorktreeResponse = z.infer<typeof CreateWorktreeResponse>;

/**
 * PA-20 Phase 1 (push-to-talk): one buffered utterance, uploaded after the
 * mic button is released. `POST /api/sessions/:id/voice/transcribe` forwards
 * it to `live-stt`'s batch `whisper` endpoint and hands back plain text — the
 * browser then submits that text through the *same* prompt path any typed
 * message uses (`PromptBox`'s existing `onSend`), so there is no "voice
 * prompt" concept anywhere in the protocol. `:id` need not name a structured
 * session — push-to-talk works for any transport, unlike the later
 * live-listen/talk-back mode, which needs `text_delta`/`interrupt` and so is
 * structured-only.
 */
export const VoiceTranscribeRequest = z.object({
  audio: VoiceAudioUpload,
  /** PA-318: Optional STT target (`'note'` resolves `noteDictationSttModelId` -> `voiceSttModelId` -> legacy; default `'voice'`). */
  target: VoiceStreamTarget.optional(),
  /**
   * PA-318: Optional ISO-639-1 / BCP-47 language hint. When `target === 'note'`,
   * omitted (`undefined`) inherits `noteDictationLanguage`, while `''` forces
   * auto-detect.
   */
  language: z
    .string()
    .trim()
    .max(35)
    .regex(/^(?:[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{1,8})*)?$/, {
      message:
        'Language must be an ISO-639-1 / BCP-47 tag (e.g. "en", "en-US", "zh-CN") or empty for auto-detect.',
    })
    .optional(),
  /** PA-318: Optional short continuity hint (note title + recent dictated tail) for Whisper-compatible endpoints. Never logged or persisted. */
  prompt: z.string().max(500).optional(),
});
export type VoiceTranscribeRequest = z.infer<typeof VoiceTranscribeRequest>;

/**
 * PA-85: `words`/`durationSec` are the harness's evidence, and both are
 * optional for the reason `TranscriptWord`'s own comment gives — a live-stt
 * predating LS-7 reports no confidence, and the harness must read that as "no
 * signal" rather than "no confidence". `text` alone remains sufficient, which
 * is what keeps this change additive for every existing caller.
 *
 * `durationSec` is the *uploaded audio's* length as live-stt measured it, not
 * the voiced span — the browser already knows the latter from its own
 * endpointer. Both are kept because they disagree usefully: words-per-second
 * computed against the upload is what catches a hallucination, since filler
 * invented out of a fraction of a second of noise reports an implausible rate.
 */
export const VoiceTranscribeResponse = z.object({
  text: z.string(),
  words: z.array(TranscriptWord).optional(),
  durationSec: z.number().optional(),
});
export type VoiceTranscribeResponse = z.infer<typeof VoiceTranscribeResponse>;

/**
 * PA-81: Diagnostic STT test.
 * Transcribes an embedded sample audio to verify connectivity and model functionality.
 */
export const VoiceTestSttRequest = z.object({
  liveSttUrl: z.string().optional(),
  model: z.string().optional(),
});
export type VoiceTestSttRequest = z.infer<typeof VoiceTestSttRequest>;

export const VoiceTestSttResponse = z.object({
  ok: z.literal(true),
  transcript: z.string(),
  durationMs: z.number(),
});
export type VoiceTestSttResponse = z.infer<typeof VoiceTestSttResponse>;

/**
 * PA-81: Diagnostic TTS test.
 * Synthesizes test text to verify connectivity and model functionality.
 */
export const VoiceTestTtsRequest = z.object({
  liveSttUrl: z.string().optional(),
  model: z.string().optional(),
  text: z.string().max(1000).optional(),
});
export type VoiceTestTtsRequest = z.infer<typeof VoiceTestTtsRequest>;

export const VoiceTestTtsResponse = z.object({
  ok: z.literal(true),
  audio: z.string(),
  sampleRateHz: z.number().int().positive(),
  durationMs: z.number(),
});
export type VoiceTestTtsResponse = z.infer<typeof VoiceTestTtsResponse>;

/**
 * PA-81: Model catalog returned by `GET /api/voice/models` (mirrors `GET /v1/models`).
 */
export const VoiceModelInfo = z.object({
  id: z.string(),
  type: z.string(),
  default: z.boolean().optional(),
  sampleRate: z.number().optional(),
});
export type VoiceModelInfo = z.infer<typeof VoiceModelInfo>;

export const VoiceModelListResponse = z.object({
  models: z.array(VoiceModelInfo),
});
export type VoiceModelListResponse = z.infer<typeof VoiceModelListResponse>;

/**
 * Removes a linked git worktree and its local branch (three-dot menu, worktree
 * rows only). The server derives the branch name from the worktree's own
 * `HEAD` rather than trusting one from the client — see `WorktreeService.remove`.
 */
export const DeleteWorktreeRequest = z.object({
  /** The worktree's own directory (a `ProjectInfo.cwd` for a worktree row). */
  cwd: z.string().min(1).max(4096),
});
export type DeleteWorktreeRequest = z.infer<typeof DeleteWorktreeRequest>;

export const DeleteWorktreeResponse = z.object({
  ok: z.literal(true),
  /** The local branch that was deleted along with the worktree. */
  branch: z.string(),
  /** The main checkout this worktree belonged to — feeds a follow-up delete-remote-branch call. */
  mainCwd: z.string(),
  /** Present only when the deleted branch had a remote-tracking branch. */
  remote: z
    .object({
      remoteName: z.string(),
      /** Short branch name on the remote (e.g. "feature/x", not "origin/feature/x"). */
      remoteBranch: z.string(),
    })
    .nullable(),
});
export type DeleteWorktreeResponse = z.infer<typeof DeleteWorktreeResponse>;

/**
 * Follow-up call, only made if the user opts in after `DeleteWorktreeResponse.remote`
 * is non-null — the worktree and local branch are already gone by this point.
 */
export const DeleteRemoteBranchRequest = z.object({
  /** The main checkout (`DeleteWorktreeResponse.mainCwd`). */
  cwd: z.string().min(1).max(4096),
  remoteName: z.string().min(1).max(200),
  remoteBranch: z.string().min(1).max(200),
});
export type DeleteRemoteBranchRequest = z.infer<typeof DeleteRemoteBranchRequest>;

export const SessionListResponse = z.object({
  sessions: z.array(SessionInfo),
});
export type SessionListResponse = z.infer<typeof SessionListResponse>;

export const ConversationListResponse = z.object({
  conversations: z.array(ConversationInfo),
});
export type ConversationListResponse = z.infer<typeof ConversationListResponse>;

export const AdoptableListResponse = z.object({
  /** False when adoption has not been enabled in configuration. */
  enabled: z.boolean(),
  targets: z.array(AdoptableTarget),
});
export type AdoptableListResponse = z.infer<typeof AdoptableListResponse>;

/**
 * Start a brand-new named tmux session on the adoption socket (the same one
 * `GET /api/adoptable` lists), rather than attaching to one that already
 * exists. The name becomes the real tmux session name, so it is also what a
 * plain `tmux attach -t <name>` on that socket would use from a real
 * terminal — this is meant to be a two-way door, not a PocketAgent-only one.
 */
export const CreateAdoptableSessionRequest = z.object({
  name: z.string().min(1).max(64),
  /**
   * Working directory the new tmux session starts in. Optional and validated
   * the same way `CreateSessionRequest.cwd` is (must resolve inside a
   * configured workspace root) — omitted by the Shell dialog's free-form
   * "create" flow, which falls back to the first workspace root, but set by
   * a project row's "New tmux session" action so the session actually lands
   * in that project's own folder rather than an arbitrary one.
   */
  cwd: z.string().min(1).max(4096).optional(),
});
export type CreateAdoptableSessionRequest = z.infer<typeof CreateAdoptableSessionRequest>;

/**
 * Everything the home screen needs, in one round trip.
 *
 * Composed server-side rather than by the client joining three endpoints: the
 * merge of live sessions with on-disk conversations needs the workspace
 * registry and the transcript store, and a phone on a slow link should not pay
 * three round trips to render its first screen.
 */
export const ProjectListResponse = z.object({
  host: HostInfo,
  projects: z.array(ProjectInfo),
  /** PA-178: running browsers (and ones an agent waits on), for the tree. A person's session only. */
  browsers: z.array(BrowserTreeEntry).optional(),
});
export type ProjectListResponse = z.infer<typeof ProjectListResponse>;

/**
 * Remove one chat from the list.
 *
 * Both ids are optional but at least one is required: a chat can be a live
 * record, a transcript, or both, and removing it has to cover whichever exist.
 * Nothing on disk is deleted — a conversation is remembered as removed so a
 * later scan does not put it back.
 */
export const RemoveChatRequest = z
  .object({
    sessionId: z.string().max(128).optional(),
    conversationId: z.string().max(128).optional(),
  })
  .refine((v) => v.sessionId !== undefined || v.conversationId !== undefined, {
    message: 'Provide a sessionId, a conversationId, or both.',
  });
export type RemoveChatRequest = z.infer<typeof RemoveChatRequest>;

/** Directories are addressed by path; the server still validates containment. */
export const ProjectRequest = z.object({
  cwd: z.string().min(1).max(4096),
});
export type ProjectRequest = z.infer<typeof ProjectRequest>;

/** Add or forget a project folder. Any absolute directory on the host. */
export const WorkspaceRequest = z.object({
  path: z.string().min(1).max(4096),
  /**
   * Only consulted by `/api/workspaces/add`: create `path` (and any missing
   * parents) if it does not exist yet, instead of failing with `not_found`.
   * Lets the picker offer "new folder" without a separate mkdir endpoint —
   * creating and registering a project folder are still one deliberate act,
   * just one that no longer requires the folder to pre-exist.
   */
  create: z.boolean().optional(),
});
export type WorkspaceRequest = z.infer<typeof WorkspaceRequest>;

export const DiscoveredListResponse = z.object({
  folders: z.array(DiscoveredFolder),
});
export type DiscoveredListResponse = z.infer<typeof DiscoveredListResponse>;

export const BrowseResponse = z.object({
  /** Canonical path being listed. */
  path: z.string(),
  label: z.string(),
  /** Null at the filesystem root, where there is nowhere further up. */
  parent: z.string().nullable(),
  /** True when this directory is already a project. */
  added: z.boolean(),
  entries: z.array(BrowseEntry),
});
export type BrowseResponse = z.infer<typeof BrowseResponse>;

export const HostListResponse = z.object({
  /** The host serving this request, first. One entry until federation exists. */
  hosts: z.array(HostInfo).min(1),
});
export type HostListResponse = z.infer<typeof HostListResponse>;

export const AgentListResponse = z.object({
  agents: z.array(AgentInfo),
});
export type AgentListResponse = z.infer<typeof AgentListResponse>;

export const WorkspaceListResponse = z.object({
  workspaces: z.array(WorkspaceEntry),
});
export type WorkspaceListResponse = z.infer<typeof WorkspaceListResponse>;

/**
 * `GET /health` — the one unauthenticated read in the server.
 *
 * Load-bearing rather than decorative since PA-61: the handler's return type is
 * annotated with it, and `probeHost` in the browser parses responses through
 * it, because the Hub decides whether a backend is usable from this payload
 * alone. It sat here unused before that, which is how the adjacent
 * `ProjectListResponse` came to omit a field the route actually returns.
 *
 * Nothing sensitive may be added here. `version` and `protocol` are disclosure
 * enough to be a deliberate decision — an unauthenticated caller who can reach
 * the port learns the exact build, i.e. which known bugs apply — and they are
 * only here because a Hub has to read them *before* it can authenticate. A git
 * SHA, build host, Node version or config detail would be a further step and
 * belongs behind the cookie (`/api/hosts`, or the settings snapshot).
 */
export const HealthResponse = z.object({
  status: z.literal('ok'),
  /** Real semver from the build. See `resolveServerVersion` server-side. */
  version: z.string(),
  /** Wire-protocol versions this server accepts, for per-host negotiation. */
  protocol: ProtocolRange,
  uptimeSeconds: z.number(),
});
export type HealthResponse = z.infer<typeof HealthResponse>;

/**
 * Read-only facts fixed at boot, never database-backed: `HOST`/`PORT` are
 * needed to bind before a settings page is even reachable, `databasePath` is
 * needed to open the very database that would otherwise store it, and
 * `nodeEnv` is a deployment mode, not an app setting. Shown on the settings
 * page so it's obvious *why* these aren't editable there, instead of just
 * silently missing.
 */
export const FixedServerInfo = z.object({
  host: z.string(),
  port: z.number().int(),
  databasePath: z.string(),
  nodeEnv: z.enum(['development', 'production', 'test']),
  isNetworkExposed: z.boolean(),
  /** PA-228: true when `POCKETAGENT_CODE_SERVER_SOCKET` enables the auth-gated `/code/` proxy. */
  codeServerProxyEnabled: z.boolean().optional(),
  /** PA-289: true when `POCKETAGENT_HOLDER_SOCKET` was configured at boot. */
  holderSocketConfigured: z.boolean().optional(),
});
export type FixedServerInfo = z.infer<typeof FixedServerInfo>;

/**
 * Every other server setting, all database-backed (see
 * `apps/server/src/settings/fields.ts`): seeded once from the environment on
 * first boot, then persisted — `.env` is never consulted again. Some take
 * effect immediately; others were captured into another module's constructor
 * closure at boot and need a restart. `GET /api/settings` reports which via
 * `restartRequiredKeys`, not by omitting a value.
 *
 * `skipPermissionsEnabled` is the pre-existing server-wide switch to bypass
 * approvals for every session — a deliberate, dangerous override of the
 * per-session `CreateSessionRequest.skipPermissions` opt-in. Off by default;
 * see the "global skip-permissions switch" invariant in CLAUDE.md for what it
 * does and does not reach (a running terminal session's flag is fixed at
 * spawn). It is not one of `SETTINGS_FIELDS` — `SessionManager` owns its
 * storage and live propagation — but rides on this same resource because it
 * is, like the rest, a fact about the whole server rather than one session.
 */
export const RuntimeSettings = z.object({
  skipPermissionsEnabled: z.boolean(),
  /**
   * PA-171: let a webhook run that *another* server dispatched to this one
   * through the Hub start with approvals skipped here. Off by default; when
   * off, such a run follows this server's own gate (and the global switch
   * above), never the source webhook's `skipPermissions`. It lives on the
   * *target* because the source deciding would let one machine switch off
   * approvals on another. Like `skipPermissionsEnabled`, it is not one of
   * `SETTINGS_FIELDS` (nothing seeds it from `.env`), it is refused from any
   * MCP principal and from the planner's `update_settings`, and a session it
   * applied to says so on every visit. See the eighth override in CLAUDE.md.
   */
  webhookDispatchSkipApprovals: z.boolean(),
  logLevel: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']),
  /** Comma-separated origins, or `''` for the same-origin-only default. */
  allowedOrigins: z.string(),
  maxSessions: z.number().int().min(1).max(200),
  outputBufferBytes: z
    .number()
    .int()
    .min(16 * 1024)
    .max(64 * 1024 * 1024),
  sessionIdleTimeoutSeconds: z
    .number()
    .int()
    .min(0)
    .max(30 * 24 * 3600),
  /** PA-223: idle timeout (hours) for browser login sessions; active sessions slide forward on use. */
  sessionTtlHours: z.number().int().min(1).max(8760),
  /** PA-223: absolute lifetime cap (hours) from login even while active; 0 disables the cap. */
  sessionMaxLifetimeHours: z.number().int().min(0).max(87_600),
  cookieSecure: z.boolean(),
  trustProxy: z.boolean(),
  /** `''` hides the "Open in code-server" action. */
  codeServerUrl: z.string(),
  /** `''` disables voice input (PA-20) — the mic button and live-listen
   *  toggle are hidden. Base URL of live-stt's HTTP admin surface, e.g.
   *  `http://10.100.0.50:8000`. Live: takes effect on the next request, no
   *  restart — see `VoiceTtsService`'s own doc comment for why it's shaped
   *  as a getter rather than a boot-time value. */
  liveSttUrl: z.string(),
  /** Model name for STT (PA-81). Blank uses live-stt's configured default model. */
  liveSttModel: z.string(),
  /** Model name for TTS (PA-81). Blank uses live-stt's configured default model. */
  liveSttTtsModel: z.string(),
  /** PA-83 #1: live-listen turn-detection sensitivity, 1 (least) – 10 (most).
   *  Consumed entirely client-side by `vadOptionsForSensitivity`; 5
   *  reproduces the VAD's original hardcoded thresholds exactly. */
  voiceTurnSensitivity: z.number().int().min(1).max(10),
  /** PA-83 #1: trailing silence (ms) the live-listen VAD waits before
   *  ending a turn — the "how long before it thinks I'm done talking" knob. */
  voiceTurnSilenceMs: z.number().int().min(200).max(3000),
  /** PA-84: ask a voice-enabled turn for a `<speak>`-wrapped spoken summary.
   *  Off still strips code/paths/URLs from what is read aloud — see
   *  `Config.voiceSpokenSummaryEnabled` for why that half is unconditional. */
  voiceSpokenSummaryEnabled: z.boolean(),
  shell: z.string().min(1),
  claudeBin: z.string().min(1),
  agyBin: z.string().min(1),
  opencodeBin: z.string().min(1),
  codexBin: z.string().min(1),
  piBin: z.string().min(1),
  /**
   * PA-68: where `POST /api/agents/install` writes. Must be a directory
   * `agents/registry.ts` searches, or an install succeeds and stays invisible
   * — `GET /api/agents/installable` reports `prefixDetectable: false` rather
   * than letting the UI offer one that cannot work. In the container image
   * this is the mounted agent prefix, so an install survives a restart.
   */
  agentInstallPrefix: z.string().min(1),
  webDistPath: z.string().min(1),
  backend: z.enum(['direct', 'tmux']),
  tmuxBin: z.string().min(1),
  tmuxSocket: z.string().min(1),
  /** `''` disables tmux pane adoption. */
  adoptTmuxSocket: z.string(),
  /** `''` disables the systemd-slice wrapping. */
  tmuxSessionScopeSlice: z.string(),
  pushContact: z.string().min(1),
  /**
   * PA-137: landed attachments (and their extracted-text sidecars) older
   * than this many days are deleted from `.pocketagent/attachments/` and
   * Pocket Agent `artifacts/uploads/` by a daily sweep. `0` = never, the
   * default: a file may be the very input a running chat still needs. A file
   * a queued prompt still names is never swept.
   */
  attachmentRetentionDays: z.number().int().min(0).max(3650),
  /**
   * Default directory on this host where new and cloned Notes vaults are
   * created (e.g. `~/Notes`). Live: takes effect immediately for the next
   * vault created, with no restart.
   */
  notesVaultsDir: z.string().trim().min(1).max(2048),
  /**
   * PA-133: operator-declared free-text description and short slug tags
   * published in this backend's capability card (`GET /api/capabilities`).
   */
  hostDescription: z.string().max(2000),
  hostTags: z.array(HostCapabilityTag).max(32),
  /**
   * PA-199: automatically re-activate interrupted human-started turns (web UI
   * and Telegram) after a server restart or crash. On by default; split from
   * `durableTurnsUnattendedEnabled` so a laptop user can opt out of resuming
   * interactive sessions while keeping overnight webhook/cron/subagent recovery.
   */
  durableTurnsHumanEnabled: z.boolean(),
  /**
   * PA-199: automatically re-activate interrupted unattended turns (webhooks,
   * cron jobs, MCP-started runs, subagents) after a server restart or crash.
   * On by default.
   */
  durableTurnsUnattendedEnabled: z.boolean(),
  /**
   * PA-278: allow opt-in desktop control (screen capture, UI Automation, and
   * gated input) via the native desktop helper on Windows (PA-278) or macOS
   * (PA-279). Off by default; refused on unsupported platforms or when the
   * helper binary is not installed, and refused for MCP principals / planner
   * `update_settings`.
   */
  desktopControlEnabled: z.boolean(),
  /**
   * PA-289: "Keep agents running across restarts". Default on when a session
   * holder (`pa-holder`) is available; off causes new sessions to spawn
   * directly under PocketAgent even when a holder is present. Applies to new
   * sessions only (already-running sessions keep the mode they started with).
   * Refused for MCP principals and the planner's `update_settings` tool.
   */
  keepAgentsRunningAcrossRestarts: z.boolean(),
  /**
   * PA-292: "Upgrade holder automatically". Default on (`true`). On boot,
   * PocketAgent compares the shipped `pa-holder` binary version against the
   * running holder (`hello`) and upgrades in place via `execve` (keeping live
   * children), falling back to idle-restart when in-place upgrade is
   * unavailable. Refused for MCP principals and the planner's `update_settings` tool.
   */
  upgradeHolderAutomatically: z.boolean(),
});
export type RuntimeSettings = z.infer<typeof RuntimeSettings>;

export const UpdateSettingsRequest = RuntimeSettings.partial();
export type UpdateSettingsRequest = z.infer<typeof UpdateSettingsRequest>;

export const SettingsResponse = z.object({
  fixed: FixedServerInfo,
  settings: RuntimeSettings,
  /** `RuntimeSettings` keys that need a restart to take effect once changed. */
  restartRequiredKeys: z.array(z.string()),
});
export type SettingsResponse = z.infer<typeof SettingsResponse>;

export const UsageWindowInfo = z.object({
  label: z.string(),
  percentUsed: z.number().min(0).max(100),
  resetsAtLabel: z.string().nullable(),
  timezone: z.string().nullable(),
});
export type UsageWindowInfo = z.infer<typeof UsageWindowInfo>;

/**
 * One agent's own account/rate-limit usage — Claude's `/usage` slash command,
 * Codex's `account/rateLimits/read` RPC, and whatever a future agent adapter
 * adds. Each is polled locally and in the background by its own source under
 * `apps/server/src/usage/`, never fetched inside a request. `available:
 * false` covers every way a given agent's reading can fail (no binary, not
 * on a metered plan, a shape the parser does not recognise) with one field
 * the client can branch on instead of guessing from `error`, which is
 * diagnostic text only.
 */
export const AgentUsageInfo = z.object({
  /** Matches `AgentInfo.id`, e.g. `"claude"` or `"codex"`. */
  agent: z.string(),
  agentDisplayName: z.string(),
  available: z.boolean(),
  percentUsed: z.number().min(0).max(100).nullable(),
  /**
   * What the percentage is *of*, when the source distinguishes windows —
   * e.g. Codex's "7-day". Null for a source like Claude's `/usage` that only
   * ever reports one window and does not name it.
   */
  windowLabel: z.string().nullable(),
  /** Human phrasing, e.g. "Aug 13, 4:30pm" — deliberately not reparsed into a Date. */
  resetsAtLabel: z.string().nullable(),
  timezone: z.string().nullable(),
  /** All rate-limit windows reported by this agent (e.g. 5-hour and Weekly). */
  windows: z.array(UsageWindowInfo).optional(),
  /** When this snapshot was taken, not when the browser fetched it. */
  updatedAt: z.string(),
  error: z.string().nullable(),
});
export type AgentUsageInfo = z.infer<typeof AgentUsageInfo>;

export const UsageListResponse = z.object({
  usage: z.array(AgentUsageInfo),
});
export type UsageListResponse = z.infer<typeof UsageListResponse>;

/** PA-337: HTTP permission decision for a live structured coding session (e.g. lock-screen APNs Allow/Deny). */
export const ResolveSessionPermissionRequest = z.object({
  decision: PermissionDecision,
  message: z.string().max(2000).optional(),
});
export type ResolveSessionPermissionRequest = z.infer<typeof ResolveSessionPermissionRequest>;

export const ApiError = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
  }),
});
export type ApiError = z.infer<typeof ApiError>;
