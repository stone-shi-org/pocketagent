import { z } from 'zod';
import {
  EffortLevel,
  ModelInfo,
  PermissionRequestEvent,
  RateLimitEvent,
  SessionTransport,
  SlashCommandInfo,
} from './agent-events.js';
import { AgentBinaryCopy, AgentSetupState } from './agent-install.js';
import { CronJobSummary } from './cron.js';
import { WebhookSummary } from './webhooks.js';
import { ProtocolRange } from './protocol-negotiation.js';
import { HostProfile, ProcessBackendId } from './capabilities.js';
import { HostCapabilityDesktopControl } from './desktop.js';

/**
 * Lifecycle of a server-owned PTY session.
 *
 * `interrupted` is distinct from `killed`/`exited`: it means the PocketAgent
 * server restarted underneath a running PTY, so the real process is gone but we
 * never observed its exit. We do not pretend otherwise.
 */
export const SessionStatus = z.enum([
  'starting',
  'running',
  'exited',
  'killed',
  'error',
  'interrupted',
]);
export type SessionStatus = z.infer<typeof SessionStatus>;

/** Statuses after which the PTY can never produce output again. */
export const TERMINAL_STATUSES: readonly SessionStatus[] = [
  'exited',
  'killed',
  'error',
  'interrupted',
];

export function isTerminalStatus(status: SessionStatus): boolean {
  return TERMINAL_STATUSES.includes(status);
}

/** Maximum UTF-16 code units stored for a session title across all creation/derived sources. */
export const MAX_SESSION_TITLE_CHARS = 128;

/**
 * Trim, collapse whitespace, and truncate to at most `max` UTF-16 code units
 * with a trailing ellipsis (`…`), stepping back if the cut would split a
 * UTF-16 surrogate pair in half.
 *
 * Accepts a non-number second argument so `z.string().transform(clampTitle)`
 * (where Zod passes `RefinementCtx` as the second parameter) uses the default
 * limit instead of treating the context object as `max`.
 */
export function clampTitle(s: string, max: unknown = MAX_SESSION_TITLE_CHARS): string {
  const limit = typeof max === 'number' ? max : MAX_SESSION_TITLE_CHARS;
  if (limit <= 0) return '';
  const normalized = s.trim().replace(/\s+/g, ' ');
  if (normalized.length <= limit) return normalized;
  if (limit === 1) return '…';
  let end = limit - 1;
  const prev = normalized.charCodeAt(end - 1);
  if (end > 0 && prev >= 0xd800 && prev <= 0xdbff) {
    end -= 1;
  }
  return `${normalized.slice(0, end)}…`;
}

/**
 * PA-290: Whether a structured session runs inside `pa-holder` (`held`,
 * survives PocketAgent restarts) or directly under PocketAgent (`direct`).
 */
export const SessionHolderMode = z.enum(['held', 'direct']);
export type SessionHolderMode = z.infer<typeof SessionHolderMode>;

/**
 * PA-290: Why a session is running in direct mode rather than held mode.
 * Recorded at spawn (or fallback) so the UI tooltip stays truthful even if
 * host settings change later while the session is still running.
 */
export const SessionHolderDirectReason = z.enum([
  'terminal_transport',
  'holder_not_configured',
  'holder_unreachable',
  'holder_incompatible',
  'setting_disabled',
  'engine_unsupported',
  'reattach_failed',
]);
export type SessionHolderDirectReason = z.infer<typeof SessionHolderDirectReason>;

/**
 * Working-tree/ahead-behind state for a project or worktree directory.
 *
 * `unpushed` covers both "no upstream configured" and "local commits ahead of
 * it" — both mean the same thing to someone glancing at a folder icon: this
 * work only exists on this machine. A repo that is only *behind* its upstream
 * (nothing local to lose) reports `clean`, since nothing here is unpushed;
 * that is a deliberate simplification, not an oversight — "needs a pull" is a
 * different concern from "has changes only I have".
 */
export const GitStatus = z.enum(['clean', 'unpushed', 'dirty']);
export type GitStatus = z.infer<typeof GitStatus>;

/** Session metadata as exposed to clients. Never includes env or resolved argv. */
export const SessionInfo = z.object({
  id: z.string(),
  title: z.string(),
  agent: z.string(),
  agentDisplayName: z.string(),
  cwd: z.string(),
  /** Workspace-root-relative label for display, e.g. `src/project`. */
  workspaceLabel: z.string(),
  status: SessionStatus,
  // Zero is meaningful, not missing: a structured session has no character
  // grid at all. Requiring a positive value here silently invalidated every
  // `attached` frame for structured sessions.
  cols: z.number().int().nonnegative(),
  rows: z.number().int().nonnegative(),
  pid: z.number().int().nullable(),
  exitCode: z.number().int().nullable(),
  exitSignal: z.number().int().nullable(),
  createdAt: z.number().int(),
  startedAt: z.number().int().nullable(),
  endedAt: z.number().int().nullable(),
  lastActivityAt: z.number().int().nullable(),
  /** Number of browser clients currently attached. */
  attachedClients: z.number().int().nonnegative(),
  /**
   * Identifies the current run of the output stream. Sequence numbers are only
   * comparable within one epoch; it changes when a session is re-adopted after
   * a server restart. Null for sessions that are only history.
   */
  epoch: z.string().nullable(),
  /** Which process backend owns this session. */
  backend: z.string(),
  /** Raw terminal, or normalized agent events. Drives which UI is shown. */
  transport: SessionTransport,
  /**
   * The agent's own conversation id. Structured sessions can be resumed from
   * this after a server restart, because the agent persists its own history.
   */
  agentSessionId: z.string().nullable(),
  /** True when this session can survive a PocketAgent restart. */
  durable: z.boolean(),
  /**
   * True when this session attached to a pane someone else started. The client
   * must not resize it — the grid is shared with whoever else is watching.
   */
  adopted: z.boolean(),
  /**
   * The stable id of the tmux pane this session adopted (`AdoptableTarget.id`),
   * null otherwise. Unlike `adopted`, this survives detaching: it is what lets
   * the home screen recognize that a fresh "Attach" in the Shell dialog is the
   * *same* pane as one already represented by a finished session row, so the
   * two collapse into a single chat instead of piling up a duplicate every
   * time you detach and reattach.
   */
  adoptTargetId: z.string().nullable(),
  /**
   * The tmux session name behind an adopted session, if known. Used to prompt
   * for recreation when re-attaching after a server/tmux restart.
   */
  adoptSessionName: z.string().nullable().optional(),
  /**
   * True when this session was started with approvals bypassed. Surfaced so
   * the UI can show it persistently while the session runs — the opt-in must
   * stay visible, not just be a fire-and-forget checkbox at creation time.
   */
  skipPermissionsEnabled: z.boolean(),
  /**
   * A standing disclosure about how this session actually runs, or null for
   * the ordinary case where the agent's name says everything.
   *
   * Today this is set only by the Claude Code third-party variants (PA-19),
   * where the session sends this directory's contents to a provider that is
   * not Anthropic and reports costs computed with the wrong price list.
   * Surfaced persistently rather than once at creation, for the same reason
   * `skipPermissionsEnabled` is: the fact is true for the session's whole
   * life, and someone opening a chat later did not see the creation notice.
   */
  providerDisclosure: z.string().nullable(),
  /**
   * A standing disclosure about this agent's approval/gating behaviour (e.g.,
   * `agy` auto-approving in-workspace file edits under default/request-review
   * policies), or null when every tool is gated normally. Kept separate from
   * `providerDisclosure` so "where your data goes" and "what gets auto-approved"
   * are not conflated in the UI or MCP catalog. Optional so older servers'
   * frames still parse; absent means null.
   */
  approvalDisclosure: z.string().nullable().optional(),
  /**
   * Titles of in-flight background commands keeping an otherwise-idle session
   * busy after its turn finished (e.g. `agy acp` background `run_command`).
   * Surfaced on the session page so a person can see what is holding the
   * working tree and interrupt it knowingly. Optional; absent or empty when
   * no background command is holding the session.
   */
  backgroundCommands: z.array(z.string()).optional(),
  /**
   * PA-169: true when this session was started with the Hub's `/mcp`
   * attached, so its agent can start work on other machines. Shown on every
   * visit, like `skipPermissionsEnabled`. Optional so an older server's frame
   * still parses; absent means false.
   */
  fleetMcpAttached: z.boolean().optional(),
  /**
   * PA-192 (Notes 5): true when this structured Claude-family session was
   * started inside a Notes vault and auto-attached to PocketAgent's read-only
   * Notes search MCP server (`pocketagent-notes`) in memory. Disclosed in the
   * session header on every visit; optional so older frames still parse.
   */
  notesMcpAttached: z.boolean().optional(),
  /**
   * PA-277: true when this structured Claude-family session was started with
   * the opt-in Browser MCP server (`pocketagent-browser`) attached in memory,
   * bound to this project's shared PA-178 Chromium. Disclosed in the session
   * header on every visit; optional so older frames still parse.
   */
  browserMcpAttached: z.boolean().optional(),
  /**
   * PA-278: true when this structured Claude-family session was started with
   * the opt-in Desktop MCP server (`pocketagent-desktop`) attached in memory,
   * giving the agent screen capture, UI Automation, and input control on this
   * host. Disclosed persistently in the session header; optional so older
   * frames still parse.
   */
  desktopMcpAttached: z.boolean().optional(),
  /**
   * PA-289: holder process id when this session is owned by `pa-holder`
   * (held mode, survives PocketAgent restarts), or `null` when spawned
   * directly under PocketAgent (direct mode). Recorded once on the session row
   * and read as the single source of truth by boot reconcile, drain blockers,
   * PA-199, and UI. Optional so older servers' frames still parse (absent = direct).
   */
  holderProcessId: z.string().nullable().optional(),
  /**
   * PA-290: explicit per-session mode (`'held'` when `holderProcessId` is set,
   * `'direct'` otherwise), exposed so the UI, Hub, and MCP `get_session` can
   * render the restart-survival indicator without guessing from host config.
   */
  holderMode: SessionHolderMode.optional(),
  /**
   * PA-290: why this session is running directly (`null` when held), surfaced
   * in the session header tooltip and MCP `get_session`.
   */
  holderDirectReason: SessionHolderDirectReason.nullable().optional(),
  /**
   * PA-20 Phase 2: true while this session's live-listen/talk-back mode is
   * on. Runtime-togglable (the `voice_mode` WS message), not creation-time
   * like `skipPermissionsEnabled` — a client turns it on/off per chat, so
   * this mirrors whatever the server's in-memory state actually is right
   * now rather than a value fixed at spawn. Resets to `false` on a server
   * restart (never persisted), which is the correct behavior for a mode
   * that must never come back on by itself. Surfaced persistently, same
   * "not just at the moment it was toggled" reasoning as
   * `skipPermissionsEnabled` — this mode removes push-to-talk's implicit
   * privacy guarantee, so a standing "mic is live" indicator has to reflect
   * the truth on every render, not just the toggle click.
   */
  voiceModeEnabled: z.boolean(),
  /**
   * True while the agent is mid-turn (structured backends) or the terminal
   * classifier's last hint included `working` (raw PTY). Advisory only, same
   * spirit as `TerminalHintKind` — a heuristic for a status dot, never a
   * signal anything is gated on.
   */
  busy: z.boolean(),
  /**
   * Epoch ms when `busy` last flipped false -> true; null while idle. Unlike
   * `lastActivityAt`, this does not move again until the current turn ends, so
   * it is a stable sort key while streaming — `lastActivityAt` ticks on every
   * chunk and made the project list reorder mid-stream, which is confusing
   * when two agents are running in different projects at once.
   */
  busySince: z.number().int().nullable(),
  /** The most recent provider usage refusal observed by this live session. */
  rateLimit: RateLimitEvent.nullable(),
  /**
   * PA-75: the Pocket Agent chat that spawned this session via
   * `start_subagent_session`, or null/undefined when started by a human or trigger.
   */
  plannerChatId: z.string().nullable().optional(),
  /**
   * PA-76: number of tool approvals currently pending a decision from a human.
   */
  pendingApprovalsCount: z.number().int().nonnegative().default(0),
  /**
   * PA-348: opaque ID of the first actionable pending tool approval (`questions === null`),
   * or null/absent when none is pending. Never includes commands, diffs, or prompts.
   */
  pendingApprovalId: z.string().nullable().optional(),
  /**
   * PA-165: epoch ms the session's most recent turn completed, or null when no
   * turn has completed since this server started (in memory only — a restart
   * forgets it, which reads as "nothing unread" rather than every session
   * lighting up). What `ChatSummary.unread` compares a read mark against.
   */
  lastTurnEndedAt: z.number().int().nullable().optional(),
  /**
   * PA-182: whether this live structured session finished a turn after anyone
   * last looked at it (`POST /api/chats/read`). Same rule as `ChatSummary.unread`,
   * exposed on `GET /api/sessions` so the Agents view shares the project tree's
   * exact status dot state (`chatDotState`). Optional so older backends remain valid.
   */
  unread: z.boolean().optional(),
  /**
   * PA-184: active operating mode for a live session whose backend advertises
   * modes (e.g. `agy acp`'s `default`, `plan`, `accept-edits`, `auto`, or
   * Claude's SDK `PermissionMode`), or `null`/absent otherwise. Surfaced on
   * `SessionInfo` so auto-approving modes stay disclosed persistently across
   * visits and reloads.
   */
  agentMode: z.string().nullable().optional(),
  /**
   * PA-233: additional working directories attached at spawn time for Claude
   * structured sessions (`Options.additionalDirectories`), all validated
   * against configured workspace roots. Optional so older frames still parse.
   */
  additionalDirectories: z.array(z.string()).optional(),
  /**
   * PA-182: human-readable label for the session's active model (e.g.
   * `Opus 4.6`, `Gemini 3 Pro (High)`), resolved from the live or cached
   * `ModelInfo` catalog with fallback to the wire model id. Null/absent for
   * terminal sessions or when no model has been reported yet.
   */
  model: z.string().nullable().optional(),
  /**
   * PA-199: true while this session is in the server's boot re-activation gate
   * (either launching in place or waiting for a free admission slot).
   */
  resuming: z.boolean().optional(),
  /** PA-199: short human-readable boot-gate status (e.g. waiting for a free session slot). */
  resumingReason: z.string().nullable().optional(),
  /**
   * PA-314: Optional git metadata for the session's working directory,
   * populated on `GET /api/sessions/:id` from the server's TTL-cached
   * `GitStatusTracker` so standalone/mobile session headers can render the git
   * badge without polling `/api/projects`. Optional so older servers and WS
   * `attached`/`status` frames remain backward-compatible.
   */
  gitBranch: z.string().nullable().optional(),
  gitStatus: GitStatus.nullable().optional(),
  gitCommit: z.string().nullable().optional(),
  worktreeName: z.string().nullable().optional(),
});
export type SessionInfo = z.infer<typeof SessionInfo>;

/**
 * PA-28: the namespace for a user-created Claude Code provider variant — the
 * same `claude` binary with an `ANTHROPIC_BASE_URL` and key the user configured
 * from Settings, stored in `custom_claude_providers` rather than compiled in.
 *
 * A reserved prefix in the *existing* agent id value space, for exactly the
 * reason `POCKET_AGENT_ID_PREFIX` (PA-10) gives for Pocket Agents: every reader
 * of `agent`/`AgentInfo.id` only has to learn one more string shape, not a new
 * discriminator field with an either/or invariant no type can express. The
 * prefix carries a `:` precisely *because* no `AgentRegistry` id can — registry
 * ids are bare lowercase words — so a collision is impossible rather than
 * merely unlikely, and a row written before this feature existed can never
 * accidentally parse as a custom provider.
 *
 * This replaced a hardcoded `CLAUDE_TRANSCRIPT_AGENT_IDS = ['claude',
 * 'claude-deepseek', 'claude-omniroute']` array. That array could not survive
 * the change: a custom provider's id is minted at runtime, so the set is not
 * enumerable at compile time. The prefix test is *not* the "silently capture an
 * unrelated future agent named `claude-something`" hazard that array's comment
 * warned about, because `custom-claude:` is a namespace nothing else may write
 * into — only `customClaudeProviderId` mints one.
 */
export const CUSTOM_CLAUDE_PROVIDER_ID_PREFIX = 'custom-claude:';

/** Build the agent id for a user-configured custom Claude provider. */
export function customClaudeProviderId(providerId: string): string {
  return `${CUSTOM_CLAUDE_PROVIDER_ID_PREFIX}${providerId}`;
}

/**
 * The provider row id inside a custom-provider agent id, or `null` when this is
 * an ordinary coding-agent id.
 *
 * Returns `null` for a bare `'custom-claude:'` with nothing after it too, so a
 * truncated or hand-edited value degrades to "not a custom provider" (and is
 * then rejected as an unknown agent) rather than to "some custom provider".
 */
export function parseCustomClaudeProviderId(agent: string): string | null {
  if (!agent.startsWith(CUSTOM_CLAUDE_PROVIDER_ID_PREFIX)) return null;
  const id = agent.slice(CUSTOM_CLAUDE_PROVIDER_ID_PREFIX.length);
  return id.length > 0 ? id : null;
}

/** Whether this agent id names a user-configured custom Claude provider. */
export function isCustomClaudeProviderId(agent: string): boolean {
  return parseCustomClaudeProviderId(agent) !== null;
}

/**
 * The token a Jira label uses to name a custom Claude provider:
 * `agent:custom-<slug>`.
 *
 * Same problem `POCKET_AGENT_LABEL_PREFIX` solves for Pocket Agents, for the
 * same reason: a provider's wire id (`custom-claude:<slug>-<hex>`) contains a
 * `:`, which ends `resolveLabelOverrides`' agent-label match at the first
 * separator, and the `-<hex>` suffix is not something anyone types from
 * memory anyway. So a label names a provider by a slug of its *display name*
 * instead, resolved against the live provider list at delivery time — "Claude
 * Code (DeepSeek)" becomes `agent:custom-claude-code-deepseek`.
 *
 * Deliberately not `POCKET_AGENT_LABEL_PREFIX` itself: the two namespaces
 * must stay distinguishable in a label the same way their wire ids already
 * are, or a provider and a Pocket Agent sharing a slug would collide.
 */
export const CUSTOM_PROVIDER_LABEL_PREFIX = 'custom-';

/** Same lowercase-and-hyphen rule as `pocketAgentLabelSlug`/`modelLabelSlug`. */
export function customProviderLabelSlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * Whether this agent reads and writes Claude Code's own on-disk transcripts,
 * and therefore shares one conversation namespace with every other such agent.
 *
 * `resumeAgentSessionId` is agent-namespaced and nothing converts between
 * namespaces: for `claude` it is an id under
 * `~/.claude/projects/<encoded-cwd>/<id>.jsonl`, while opencode's is a session
 * id inside `opencode serve`, codex's a thread id, and pi's its own file. A
 * provider variant is the one exception — it is the same binary with a
 * different `ANTHROPIC_BASE_URL`, and Claude Code derives the transcript path
 * from the cwd rather than from which API it talked to, so a conversation
 * started on Anthropic can be continued on DeepSeek and lands in the same file.
 *
 * This lives in the protocol, not in either app, for the same reason
 * `cron-expr.ts` and `webhook-template.ts` do: the server decides which agents
 * may resume a given conversation, and the browser decides which ones to offer
 * in the "Continue with…" picker and which finished chats have a transcript to
 * preview. Two copies of the rule would eventually disagree, and the visible
 * symptom would be a picker offering a resume that cannot work.
 */
export function usesClaudeTranscripts(agentId: string): boolean {
  return agentId === 'claude' || isCustomClaudeProviderId(agentId);
}

export const AgentInfo = z.object({
  id: z.string(),
  displayName: z.string(),
  description: z.string(),
  /** False when the underlying executable is not on PATH. */
  available: z.boolean(),
  /** Which transports this agent can be driven through. */
  transports: z.array(SessionTransport).min(1),
  /** Transport used when the client does not choose one. */
  defaultTransport: SessionTransport,
  /**
   * True when this agent has a real auto-approve mode to opt into
   * (`--dangerously-skip-permissions` / SDK `bypassPermissions`). Drives
   * whether the client offers the toggle at all — an agent with no such flag
   * has nothing for it to do.
   */
  supportsSkipPermissions: z.boolean(),
  /**
   * True when approvals are *always* bypassed for this agent — there is no
   * off state to offer. Distinct from `supportsSkipPermissions`, which implies
   * a per-session choice: this is for an agent whose only structured mode has
   * no synchronous approval channel at all (see `agy`'s headless CLI), so the
   * client must show a fixed notice instead of a toggle the user could
   * mistake for a real off switch.
   */
  forcesSkipPermissions: z.boolean(),
  /**
   * The model last observed running for this agent, across any past session —
   * not a user-configured default, but a self-updating cache written whenever
   * a live session reports its model (see `SessionManager.wire`). Null until
   * a session has actually run once. Lets a brand-new chat's composer
   * pre-select a model even though nothing about model choice is knowable
   * before a session exists.
   */
  defaultModel: z.string().nullable(),
  /** Same idea as `defaultModel`, for the effort level. See `EffortLevel`. */
  defaultEffort: EffortLevel.nullable(),
  /**
   * The model catalog last reported by a live session of this agent (the SDK's
   * `supportedModels()`, mirrored the same way `defaultModel` mirrors the
   * current model). Empty until a session has actually run once — there is no
   * way to enumerate an agent's models without one.
   */
  cachedModels: z.array(ModelInfo),
  /**
   * A catalog the adapter declares for itself, which wins over `cachedModels`
   * when non-empty. Only set for an agent that cannot enumerate its own models
   * honestly — a Claude Code variant pointed at a third-party endpoint reports
   * Anthropic's catalog no matter what `ANTHROPIC_BASE_URL` says, so asking it
   * yields models the provider would reject. Empty for everything else, which
   * keeps `cachedModels` the sole source exactly as before.
   */
  staticModels: z.array(ModelInfo),
  /**
   * A standing disclosure to show for every session of this agent, or null.
   * See `SessionInfo.providerDisclosure`.
   */
  providerDisclosure: z.string().nullable(),
  /**
   * A standing disclosure about this agent's approval/gating behaviour, or
   * null. See `SessionInfo.approvalDisclosure`.
   */
  approvalDisclosure: z.string().nullable().optional(),
  /**
   * When the last explicit "Refresh" (Settings' "Coding Agents" section,
   * `POST /api/agents/refresh`) ran for this agent — distinct from
   * `defaultModel`/`cachedModels` above, which also update silently every
   * time a *live* session happens to report what it ran with. Null until a
   * refresh has been explicitly requested at least once. See
   * `agent_defaults.last_refresh_at` in db/index.ts.
   */
  lastRefreshAt: z.number().nullable(),
  /** Whether that last refresh succeeded. Null alongside `lastRefreshAt`. */
  lastRefreshOk: z.boolean().nullable(),
  /** The error from that refresh, set only when `lastRefreshOk` is false. */
  lastRefreshError: z.string().nullable(),
  /**
   * PA-68: installed-and-authenticated state, which `available` alone cannot
   * express — see `AgentSetupState` for why there are four values and why
   * `unknown` is a real one.
   *
   * Derived fresh on every read from `available` plus the *cached* result of
   * the last authentication probe, never by probing inline: `available` is
   * already recomputed synchronously per request (six components fetch this
   * list on mount) and spawning a CLI there would turn a cheap list into N
   * subprocesses per page load. The probe runs on the explicit "Refresh"
   * action and immediately after an install, exactly like `lastRefreshAt`.
   */
  setupState: AgentSetupState,
  /**
   * Human-readable reason behind `setupState` — the probe's own words where it
   * has any ("Logged in using ChatGPT", "no credentials configured"), or why
   * the state is `unknown`. Null when there is nothing to add.
   */
  setupDetail: z.string().nullable(),
  /**
   * True when this agent's configured binary is an explicit path rather than a
   * bare name to resolve.
   *
   * `resolveExecutable` returns early for anything containing a separator and
   * never consults the install prefix, so on such a host an on-demand install
   * lands somewhere the server will not look — and the README actively tells
   * operators to set an absolute path as the fix for "executable not found".
   * The browser cannot work this out (it never sees `claudeBin`), so the
   * server says it and the setup dialog discloses it instead of offering an
   * install that would appear to do nothing.
   */
  binOverridden: z.boolean(),
  /** When an install of this agent was last attempted from the UI, or null. */
  lastInstallAt: z.number().nullable(),
  /** Whether that install succeeded. Null alongside `lastInstallAt`. */
  lastInstallOk: z.boolean().nullable(),
  /**
   * The real error from that install, set only when `lastInstallOk` is false.
   * The full log is deliberately not persisted (it is process output, which
   * this app never stores), but the failure has to survive a page reload or
   * "install failure surfaces the real error" would only hold while the stream
   * was open.
   */
  lastInstallError: z.string().nullable(),
  /**
   * PA-90: Installed CLI version reported by `<bin> --version`, e.g. "2.1.278".
   * Null when the agent is not installed, unparseable, or never probed yet.
   */
  installedVersion: z.string().nullable(),
  /**
   * PA-90: Latest available version, e.g. "2.1.280". Null when unknown or
   * never probed yet. Since PA-104 the npm registry is only a *version-number
   * source* here (these vendors publish the same numbers to npm and to their
   * own installers); nothing is ever installed from it for an official-script
   * agent.
   */
  latestVersion: z.string().nullable(),
  /**
   * PA-90: True when a newer version is known to be available.
   */
  hasUpdate: z.boolean(),
  /**
   * PA-104: the absolute path of the executable this server runs for this
   * agent, or null when none resolves. It is what `bash -lc 'command -v
   * <agent>'` should print for a human on the same host, and showing it is how
   * an operator checks that. Reported only for agents in the install catalog:
   * this list otherwise exposes no command line (the shell's, a variant's).
   */
  resolvedPath: z.string().nullable(),
  /**
   * PA-104: whether `resolvedPath` is the agent's official install (e.g. under
   * `~/.local/share/claude/versions/`) rather than some other copy. Null for
   * an agent with no official location to compare against (shell, variants,
   * not installed).
   */
  officialInstall: z.boolean().nullable(),
  /**
   * PA-104: every *other* executable of the same name on this host — the
   * copies that do not run. A leftover `~/.npm-global/bin/codex` is the bug
   * PA-104 fixes, so it is surfaced rather than silently outranked.
   */
  otherCopies: z.array(AgentBinaryCopy),
});
export type AgentInfo = z.infer<typeof AgentInfo>;

/**
 * PA-231: read-only cached slash-command list for an agent (and optionally a
 * specific working directory), served by `GET /api/agents/:id/commands?cwd=`.
 *
 * Populated write-through whenever a live structured session emits
 * `commands_available` so finished chats (`ChatPreviewPane`) and newly opened
 * composers get a `/` picker before a live session reports its own list —
 * without ever spawning the CLI on a GET.
 */
export const AgentCommandsResponse = z.object({
  agentId: z.string(),
  /** Working directory whose observation produced `commands`, or null when uncached. */
  cwd: z.string().nullable(),
  /**
   * True when `cwd` matched the requested directory exactly; false when no
   * `cwd` was supplied or the response fell back to the agent's most recently
   * observed list from another directory.
   */
  exactCwd: z.boolean(),
  /** Epoch ms when the cached list was last observed from a live session, or null. */
  updatedAt: z.number().nullable(),
  /** Last-known slash commands — possibly stale until replaced by a live session. */
  commands: z.array(SlashCommandInfo),
});
export type AgentCommandsResponse = z.infer<typeof AgentCommandsResponse>;

export const WorkspaceEntry = z.object({
  /** Absolute, canonicalized path. */
  path: z.string(),
  /** Display name (basename for children, full path for roots). */
  name: z.string(),
  /** True when this is a configured root rather than a discovered child. */
  isRoot: z.boolean(),
  /** True when the directory looks like a git repository. */
  isGitRepo: z.boolean(),
});
export type WorkspaceEntry = z.infer<typeof WorkspaceEntry>;

/**
 * A Claude Code conversation that already exists on disk and can be resumed.
 *
 * Discovered from the agent's own session store, so it survives the terminal
 * that created it. Only conversations inside a configured workspace root are
 * ever surfaced.
 */
export const ConversationInfo = z.object({
  /** The agent's session id — what gets passed as `resumeAgentSessionId`. */
  id: z.string(),
  cwd: z.string(),
  workspaceLabel: z.string(),
  title: z.string(),
  lastPrompt: z.string().nullable(),
  gitBranch: z.string().nullable(),
  updatedAt: z.number().int(),
  sizeBytes: z.number().int().nonnegative(),
  messageCount: z.number().int().nonnegative(),
  /** An agent process is running in this directory right now. */
  directoryBusy: z.boolean(),
  /** Newest transcript in a busy directory: most likely the live one. */
  probablyLive: z.boolean(),
});
export type ConversationInfo = z.infer<typeof ConversationInfo>;

/**
 * PA-292: Record of the most recent completed `pa-holder` upgrade.
 */
export const HolderLastUpgradeInfo = z.object({
  fromVersion: z.string(),
  toVersion: z.string(),
  processesKept: z.number().int().nonnegative(),
  method: z.enum(['in_place', 'idle_restart']),
  upgradedAt: z.number().int(),
});
export type HolderLastUpgradeInfo = z.infer<typeof HolderLastUpgradeInfo>;

/**
 * PA-292: Why a newer shipped `pa-holder` version has not yet been applied.
 */
export const HolderUpgradePendingState = z.enum([
  'pending_until_idle',
  'refused',
  'disabled',
  'failed',
]);
export type HolderUpgradePendingState = z.infer<typeof HolderUpgradePendingState>;

/**
 * PA-292: Automatic `pa-holder` upgrade status reported on `HostHolderStatus`
 * so Settings can show the last completed upgrade ("0.3 → 0.4, 12 processes kept")
 * or why an upgrade is pending ("holder upgrade pending until idle", etc.).
 */
export const HolderUpgradeStatus = z.object({
  /** Semver of the `pa-holder` binary shipped with this PocketAgent build, or null. */
  shippedVersion: z.string().nullable(),
  /** True when a newer shipped holder version is waiting to be applied. */
  pending: z.boolean(),
  /** Machine-readable reason when `pending` is true, or null. */
  pendingState: HolderUpgradePendingState.nullable(),
  /** Human-readable explanation when `pending` is true, or null. */
  pendingReason: z.string().nullable(),
  /** Most recent completed upgrade (persisted across restarts), or null. */
  lastUpgrade: HolderLastUpgradeInfo.nullable(),
});
export type HolderUpgradeStatus = z.infer<typeof HolderUpgradeStatus>;

/**
 * PA-289 / PA-292: Status of this host's `pa-holder` session holder daemon, reported on
 * `GET /api/hosts` (behind auth) and Settings — NEVER on unauthenticated `/health`.
 */
export const HostHolderStatus = z.object({
  /** True when `POCKETAGENT_HOLDER_SOCKET` was configured at boot. */
  configured: z.boolean(),
  /** True when the holder answered `hello` over its Unix socket. */
  reachable: z.boolean(),
  /** True when the holder's protocol range is compatible with this server. */
  compatible: z.boolean(),
  /** Holder binary semver, or null when unreachable. */
  version: z.string().nullable(),
  /** Holder wire-protocol version range, or null when unreachable. */
  protocol: ProtocolRange.nullable(),
  /** Number of live processes currently owned by the holder. */
  processCount: z.number().int().nonnegative(),
  /** Live PocketAgent sessions backed by the holder (`holder_process_id != null`). */
  heldSessions: z.number().int().nonnegative(),
  /** Live PocketAgent sessions running directly (`holder_process_id == null`). */
  directSessions: z.number().int().nonnegative(),
  /** PA-290: live holder processes with no matching session row, pending grace cleanup. */
  orphanCount: z.number().int().nonnegative().optional(),
  /** Human-readable reason when configured but unreachable or incompatible. */
  error: z.string().nullable().optional(),
  /** PA-292: Automatic holder upgrade status (last upgrade or pending reason). */
  upgrade: HolderUpgradeStatus.optional(),
  /** PA-293: True when the connected holder supports protocol v3 PTY mode. */
  supportsPty: z.boolean().optional(),
  /** PA-293: Container image version reported by the runner container (`--image-version`), or null outside Docker split. */
  runnerImageVersion: z.string().nullable().optional(),
  /** PA-293: Informational count of releases the runner container image is behind the server image (null when up to date or non-Docker). */
  runnerImageReleasesBehind: z.number().int().nonnegative().nullable().optional(),
});
export type HostHolderStatus = z.infer<typeof HostHolderStatus>;

/**
 * A machine that PocketAgent can run agents on.
 *
 * On a backend, GET /api/hosts answers with itself. When fronted by a Hub
 * (PA-66), multiple bound backends are registered and addressed under #/h/<hostId>/.
 * Anything that varies per machine belongs here rather than in a global response field.
 */
export const HostInfo = z.object({
  /** Stable across restarts; opaque to the client. */
  id: z.string(),
  /** What to show in the header, e.g. `workbench-01`. */
  name: z.string(),
  /**
   * Real semver of the build running on this host, e.g. `0.4.2`. Stamped by
   * the image build rather than written in source (PA-61) — a literal cannot
   * express a compatibility relationship, and every host reporting `0.1.0`
   * makes drift detection impossible.
   */
  version: z.string(),
  /**
   * Wire-protocol versions this host accepts (PA-61).
   *
   * Sits beside `version` rather than replacing it because the two answer
   * different questions and must be able to move independently: `version` is
   * build identity, for humans and drift detection, while this is the
   * machine-checkable compatibility gate. A patch release must not imply a
   * protocol change, and conflating them is how "can this bundle talk to that
   * host?" becomes unanswerable again.
   *
   * The host reports the *facts*; the client computes the verdict with
   * `negotiateProtocol`. A server has no way to know which bundle a browser is
   * running, so it must not be the one claiming compatibility.
   */
  protocol: ProtocolRange,
  /** False when a registered backend cannot currently be reached. */
  online: z.boolean(),
  /**
   * Sessions currently `starting` or `running` on this machine (PA-67).
   *
   * Here rather than behind a new counts route because it is exactly what this
   * object is for — "anything that varies per machine belongs here" — and
   * because of what reads it: the desktop host rail and the mobile host sheet
   * want "N running" for hosts whose *full* project list is deliberately not
   * being polled (a collapsed group costs one status request, not three data
   * ones). An in-memory count over `SessionManager.live`, so adding it to the
   * status tier costs nothing on either side.
   *
   * Optional, and that is load-bearing rather than lazy: with a Hub in front,
   * a response can come from a host built before this field existed, and the
   * browser does not validate responses (`request()` casts), so a field
   * declared required would be `undefined` at runtime while typechecking
   * clean. Absent means "this host does not report it", which the UI shows as
   * no count rather than as zero.
   */
  runningSessions: z.number().int().nonnegative().optional(),
  /**
   * Base URL of a code-server instance on this host (e.g. `https://host/code/`),
   * or null if none is configured. Null hides the "Open in code-server" action
   * in the client rather than the client guessing at a URL.
   */
  codeServerBaseUrl: z.string().nullable(),
  /**
   * PA-134: `process.platform` / `process.arch` of this backend, so a Fleet
   * agent can route Xcode work to the `darwin` host. The interim capability
   * signal until PA-133's capability cards exist. Optional for the same
   * reason `runningSessions` is: a host built before PA-134 does not send it.
   */
  platform: z.string().max(32).optional(),
  arch: z.string().max(32).optional(),
  /**
   * PA-275: Measured host profile and feature support (`profile`,
   * `profileReasons`, `processBackends`, `tmuxAdoption`, `systemdScope`).
   * All optional so older backends and Hubs treat absent fields as a legacy
   * full-feature host.
   */
  profile: HostProfile.optional(),
  profileReasons: z.array(z.string()).optional(),
  processBackends: z.array(ProcessBackendId).optional(),
  tmuxAdoption: z.boolean().optional(),
  systemdScope: z.boolean().optional(),
  /**
   * PA-278 / PA-279: Measured desktop control helper availability and status
   * (`ready`, `not-installed`, `disabled`, `secure-desktop`, `disconnected`, …).
   * Optional so older backends remain compatible.
   */
  desktopControl: HostCapabilityDesktopControl.optional(),
  /**
   * PA-289: Session holder daemon (`pa-holder`) reachability, version, protocol
   * range, process count, and live held vs direct session counts. Exposed on
   * authenticated `GET /api/hosts` / Settings only — never on `/health`.
   */
  holder: HostHolderStatus.optional(),
});
export type HostInfo = z.infer<typeof HostInfo>;

/**
 * One row in a project's chat list.
 *
 * Deliberately unifies two things the server tracks separately: a session that
 * is running now, and a conversation that only exists on disk. To the person
 * holding the phone they are the same thing — a chat they were having — and the
 * difference is a status, not a category.
 *
 * `sessionId` is set when there is a live session to open directly.
 * `conversationId` is set when there is a transcript to resume from. A chat can
 * have both: a running session that was itself resumed from a transcript.
 */
export const ChatSummary = z.object({
  /** Stable row key. The session id when live, else the conversation id. */
  id: z.string(),
  sessionId: z.string().nullable(),
  conversationId: z.string().nullable(),
  title: z.string(),
  /** Agent id, or null for a conversation whose session is long gone. */
  agent: z.string().nullable(),
  agentDisplayName: z.string(),
  transport: SessionTransport.nullable(),
  /** Null when this row is history rather than a session. */
  status: SessionStatus.nullable(),
  /** True when the session is still able to produce output. */
  live: z.boolean(),
  updatedAt: z.number().int(),
  messageCount: z.number().int().nonnegative().nullable(),
  /** An agent process is running in this directory, though maybe not this chat. */
  directoryBusy: z.boolean(),
  /** See `SessionInfo.busySince`. Null for a chat that is not this session. */
  busySince: z.number().int().nullable(),
  /**
   * See `SessionInfo.adoptTargetId`. Carried through to a finished chat so the
   * client can offer an in-place "Re-attach" action for a detached tmux pane
   * without having to reopen the Shell picker — the id is all `POST
   * /api/sessions` needs to resolve the same pane again.
   */
  adoptTargetId: z.string().nullable(),
  /** The tmux session name behind an adopted session, if known. */
  adoptSessionName: z.string().nullable().optional(),
  /**
   * Set when this chat was started by a scheduled job, so the row can carry a
   * clock badge instead of reading as something a human began.
   *
   * Keyed from the *conversation* id server-side rather than the session id:
   * `ProjectService.representativeSessions` collapses several session rows
   * that share one `agentSessionId` into a single chat, and a session-keyed
   * lookup loses the badge whenever the collapse picks a different row.
   */
  cronJobId: z.string().nullable(),
  /**
   * Set when this chat was started by an inbound webhook delivery, so the row
   * carries a webhook glyph rather than reading as something a human began.
   *
   * Keyed from the conversation id for the same `representativeSessions` reason
   * `cronJobId` is — and it matters more here: a webhook in `per-issue` mode
   * genuinely maps many deliveries onto one conversation, so this is a boolean
   * fact about the conversation, never a count.
   */
  webhookId: z.string().nullable(),
  /**
   * PA-75: set when this chat was started by a Pocket Agent chat via
   * `start_subagent_session`, so the row carries a subagent badge instead of
   * reading as a human chat. Keyed from the conversation id for the same
   * `representativeSessions` reason `cronJobId` and `webhookId` are. Tapping
   * navigates to `#/planner/<chatId>`.
   */
  plannerChatId: z.string().nullable(),
  /**
   * PA-118: the label of the MCP client that started this chat over `/mcp`,
   * so the row carries a badge instead of reading as something a human began.
   * Keyed from the conversation id server-side for the same
   * `representativeSessions` reason `cronJobId` is. Optional so every older
   * construction site stays valid; absent and null both mean "not MCP".
   */
  mcpClient: z.string().nullable().optional(),
  /** Carried from the representative live session for an actionable row badge. */
  rateLimit: RateLimitEvent.nullable(),
  /**
   * PA-165: the live session has a tool call parked on a human. Optional so
   * every older construction site (and an older backend's response) stays
   * valid; absent means no.
   */
  awaitingApproval: z.boolean().optional(),
  /**
   * PA-165: the live session's last turn finished after anyone last looked at
   * it (`POST /api/chats/read`). Structured sessions only — a terminal's
   * output never stops moving, so "finished" has no meaning there. See
   * `chatDotState`.
   */
  unread: z.boolean().optional(),
  /** PA-199: true while this session is in the boot re-activation gate. */
  resuming: z.boolean().optional(),
  /** PA-199: short human-readable boot-gate status (e.g. waiting for a free session slot). */
  resumingReason: z.string().nullable().optional(),
  /** True when the user pinned this chat/shell in the tree or desktop tab strip. */
  pinned: z.boolean().optional(),
});
export type ChatSummary = z.infer<typeof ChatSummary>;

/**
 * One shell session in the home screen's own "Shell" category (PA-25).
 *
 * A `ChatSummary` plus the two facts a chat row normally inherits from the
 * project card above it, and which a shell row has nowhere left to read.
 * Shell sessions used to be grouped under a synthetic `'virtual:shell'`
 * `ProjectInfo` — a folder-shaped row for something that is not a folder —
 * so the directory came for free from the card and the tmux-ness came for
 * free from "every chat in this card is adopted". Neither is true of a
 * top-level category holding *every* shell session, so both travel with the
 * row instead.
 *
 * The base is `ChatSummary` rather than a parallel shape so the client's
 * existing chat row — title, live dot, remove, re-attach — renders one of
 * these unchanged.
 */
export const ShellSessionSummary = ChatSummary.extend({
  /** The session's real working directory. Never a `virtual:` sentinel. */
  cwd: z.string(),
  /** `WorkspaceRegistry.labelFor(cwd)`: `~/src/project`, for the row's detail line. */
  cwdLabel: z.string(),
  /**
   * True when this session attached to a tmux pane someone else started, so
   * the row can say "adopted" and offer *detach* rather than *stop* — killing
   * an adopted session only ever ends our own tmux client.
   *
   * `adoptTargetId` is inherited from `ChatSummary` and is *not* the same
   * question: it survives detaching (it is what makes a re-attach collapse
   * into the same chat), so a finished adopted row has an id but is no longer
   * adopting anything.
   */
  adopted: z.boolean(),
});
export type ShellSessionSummary = z.infer<typeof ShellSessionSummary>;

/**
 * One piece of agent work waiting for a working tree to come free (PA-11).
 *
 * Listed on `ProjectInfo` beside `cronJobs` and `webhooks` rather than folded
 * into `chats`, and for a stronger reason than either: a queued item has no
 * transcript *yet* and may never get one — it is a decision that has been made
 * and not yet acted on. The client renders these as a synthetic "Queued" group
 * under the directory they are waiting on, which disappears by itself when the
 * array empties.
 */
export const QueuedRunSummary = z.object({
  /** Delivery id, or the queued-prompt id for a human's own follow-up. */
  id: z.string(),
  /** `webhook` for an inbound delivery, `prompt` for a queued human message. */
  kind: z.enum(['webhook', 'prompt']),
  /** What the row says: the issue/plan key, or the chat's title. */
  title: z.string(),
  /** Set for `kind: 'webhook'`, so the row can open the webhook's editor. */
  webhookId: z.string().nullable(),
  webhookName: z.string().nullable(),
  /** Set for `kind: 'prompt'`, so the row can open the chat that is waiting. */
  sessionId: z.string().nullable(),
  agent: z.string().nullable(),
  agentDisplayName: z.string(),
  /** 1-based place in line for this working tree. */
  position: z.number().int(),
  queuedAt: z.number().int(),
  /** Surfaced on every waiting row, never only at creation. */
  skipPermissionsEnabled: z.boolean(),
  /**
   * PA-27: for `kind: 'webhook'` on a `per-issue` conversation that already has
   * one, the conversation id this waiter will resume or follow up into once
   * the tree frees. The chat that conversation id names is already visible in
   * `ProjectInfo.chats`, so the server drops the waiter here rather than
   * rendering the same conversation twice — one live-looking chat row plus a
   * placeholder "Queued" row for the very same issue. `null` when the waiter
   * has no existing conversation to resume (a brand-new issue) or is a queued
   * human prompt, which already names its own session via `sessionId`.
   */
  resumesConversationId: z.string().nullable(),
  /** PA-199 (R3-1): true when a queued human prompt is waiting for its interrupted session to resume at boot. */
  waitingForResume: z.boolean().optional(),
  /** PA-199 (Round 5 B1 / Round 8 S1): set when automatic boot re-activation failed; prompt stays visible for Continue in chat or cancel. */
  failedReason: z.string().nullable().optional(),
});
export type QueuedRunSummary = z.infer<typeof QueuedRunSummary>;

/**
 * PA-199 (Round 9 R9-1 / R9-2): server-side "Continue in chat" handoff for a
 * kept prompt whose automatic boot re-activation failed. Re-keys the kept row
 * onto either an existing live holder of the conversation or a newly created
 * continuation session and delivers it through `PromptQueueService` so the row
 * remains persisted until delivery is confirmed.
 */
export const ContinueQueuedPromptRequest = z.object({
  agent: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  effort: EffortLevel.nullable().optional(),
});
export type ContinueQueuedPromptRequest = z.infer<typeof ContinueQueuedPromptRequest>;

export const ContinueQueuedPromptResponse = z.object({
  session: SessionInfo,
  delivered: z.enum(['sent', 'queued']),
  position: z.number().int().positive().optional(),
});
export type ContinueQueuedPromptResponse = z.infer<typeof ContinueQueuedPromptResponse>;

/**
 * A workspace directory, with everything that has happened in it.
 *
 * `worktrees` folds in any linked git worktree of this checkout that would
 * otherwise show up as an unrelated project of its own — `git worktree add`
 * is how you fork a *branch* of work you already have a card for, not a new
 * project, and a phone-sized list has no room for one row per branch. A
 * worktree entry is itself a full `ProjectInfo` (so the client can reuse the
 * same row/menu rendering), but its own `worktrees` is always empty: a linked
 * worktree's `.git` is a file, not a directory, so nothing can ever point
 * *into* it the way a worktree points at its main checkout — there is no
 * second level to represent.
 */
export interface ProjectInfo {
  /** Absolute canonical path; also the row key. */
  cwd: string;
  /** Basename, which is what reads well on a phone. */
  name: string;
  /** Root-relative path, for disambiguating two projects with one basename. */
  workspaceLabel: string;
  isGitRepo: boolean;
  gitBranch: string | null;
  /**
   * Working-tree/ahead-behind state, or null when `isGitRepo` is false.
   * Computed by actually spawning `git status` (unlike `gitBranch`, which is
   * a raw `.git/HEAD` read) and cached for a while server-side — see
   * `GitStatusTracker` — so it can lag a live change by up to that cache
   * window rather than always being exact.
   */
  gitStatus: GitStatus | null;
  /** Current commit hash (first 7 characters), or null when outside a repository or unknown. */
  gitCommit?: string | null;
  /** Excluded from the list unless explicitly asked for. */
  hidden: boolean;
  /**
   * True when this is a folder the user added, rather than a subdirectory that
   * merely happens to have had a session run in it. Only the former can be
   * removed; the latter can only be hidden.
   */
  isWorkspace: boolean;
  chats: ChatSummary[];
  /**
   * Scheduled jobs whose directory is this one.
   *
   * Listed separately from `chats` rather than folded in as a synthetic chat: a
   * job is a *spec*, not a conversation — it exists before it has ever run and
   * survives every run it starts — so it has no transcript and nothing to open
   * as one. Always empty for a worktree entry; a job's directory is the project
   * it was configured against, even when its runs happen in worktrees below it.
   */
  cronJobs: CronJobSummary[];
  /**
   * Inbound webhooks whose directory is this one.
   *
   * Listed beside `cronJobs` for the same reason, and a sharper version of it: a
   * webhook is a spec with no transcript, and "configured but never fired" is a
   * webhook's most likely steady state — a URL can be wrong, a secret mistyped,
   * a proxy misrouted. A surface that only appeared after the first delivery
   * would hide precisely the case that needs attention.
   */
  webhooks: WebhookSummary[];
  /**
   * Agent work waiting for *this* directory, in line order.
   *
   * Filed against the working tree that is actually blocked, so a queue behind
   * a component worktree appears under that worktree's row rather than under
   * the main checkout. Empty for the overwhelming majority of directories, and
   * the client draws nothing when it is empty.
   */
  queued: QueuedRunSummary[];
  /**
   * PA-75: coding-agent sessions started by a Pocket Agent chat in this
   * directory. Kept in a collapsible group under the project rather than mixed
   * into human chats, while still counted toward occupancy and contention.
   */
  subagents: ChatSummary[];
  worktrees: ProjectInfo[];
  /** True when this worktree or directory no longer exists on disk. */
  isDeleted?: boolean;
  /**
   * PA-178: the shared browser this directory's sessions use (its added
   * folder's), for the project menu's "Open browser". Absent for an MCP
   * principal, for a virtual project, and from an older host.
   */
  browserId?: string | null;
}
// `z.lazy` plus the explicit interface above is zod's documented pattern for a
// self-referencing schema — inference alone cannot see through the recursion.
export const ProjectInfo: z.ZodType<ProjectInfo> = z.lazy(() =>
  z.object({
    cwd: z.string(),
    name: z.string(),
    workspaceLabel: z.string(),
    isGitRepo: z.boolean(),
    gitBranch: z.string().nullable(),
    gitStatus: GitStatus.nullable(),
    gitCommit: z.string().nullable().optional(),
    hidden: z.boolean(),
    isWorkspace: z.boolean(),
    chats: z.array(ChatSummary),
    cronJobs: z.array(CronJobSummary),
    webhooks: z.array(WebhookSummary),
    queued: z.array(QueuedRunSummary),
    subagents: z.array(ChatSummary),
    worktrees: z.array(ProjectInfo),
    isDeleted: z.boolean().optional(),
    browserId: z.string().nullable().optional(),
  }),
);

/**
 * A folder found in an agent's own history.
 *
 * Suggested, never granted: appearing here means some agent has run in this
 * directory before, not that PocketAgent may use it.
 */
export const DiscoveredFolder = z.object({
  path: z.string(),
  /** Display form, e.g. `~/src/project`. */
  label: z.string(),
  /** Agent ids that have run here, e.g. `claude`, `codex`. */
  agents: z.array(z.string()),
  lastUsedAt: z.number().int(),
  sessions: z.number().int().nonnegative(),
});
export type DiscoveredFolder = z.infer<typeof DiscoveredFolder>;

/** One directory in the picker. */
export const BrowseEntry = z.object({
  path: z.string(),
  name: z.string(),
  isGitRepo: z.boolean(),
  /** Already a project, so the picker can say so instead of offering it twice. */
  added: z.boolean(),
});
export type BrowseEntry = z.infer<typeof BrowseEntry>;

/**
 * An existing tmux *session* that PocketAgent could attach to.
 *
 * Deliberately session-level only: PocketAgent does not enumerate, target, or
 * resize individual windows or panes within a session. Attaching runs a plain
 * `attach-session`, and whatever tmux would show a real terminal client —
 * splits, extra windows, the works — shows here unmodified. Window navigation
 * is native tmux (the user's own prefix key), shared with every other client
 * of the session exactly the way a second real terminal attaching to the same
 * session would be. This was a deliberate simplification: an earlier design
 * modeled individual panes and windows (per-pane targets, zoom-to-isolate-a-
 * pane, a tmux "session group" per attach so each window selection stayed
 * independent), and the machinery required to make that safe kept surfacing
 * new tmux-level edge cases — not worth it against just showing the session
 * as-is.
 *
 * Only populated when adoption is explicitly enabled, and only for sessions
 * whose (representative pane's) working directory is inside a configured
 * workspace root.
 */
export const AdoptableTarget = z.object({
  /** Opaque handle the client passes back; the server never trusts free text. */
  id: z.string(),
  socket: z.string(),
  sessionName: z.string(),
  /** The active window's active pane's own running command, for display. */
  command: z.string(),
  cwd: z.string(),
  workspaceLabel: z.string(),
  /** The active window's name, for display. */
  title: z.string(),
  cols: z.number().int().nonnegative(),
  rows: z.number().int().nonnegative(),
  /** True when another client is already attached — adopting will share size. */
  attachedClients: z.number().int().nonnegative(),
});
export type AdoptableTarget = z.infer<typeof AdoptableTarget>;

export const SessionArtifactKind = z.enum(['markdown', 'image', 'text', 'other']);
export type SessionArtifactKind = z.infer<typeof SessionArtifactKind>;

/**
 * One artifact file produced inside a coding agent's dedicated artifact
 * directory (e.g. `agy`'s `~/.gemini/antigravity-cli/brain/<conversationId>/`).
 */
export const SessionArtifact = z.object({
  /** Relative POSIX path inside the session's artifact directory. */
  name: z.string(),
  size: z.number().int().nonnegative(),
  modifiedAt: z.number().int(),
  kind: SessionArtifactKind,
  /** Optional summary from a companion `<name>.metadata.json` file. */
  summary: z.string().nullable().optional(),
  /** Optional `userFacing` flag from `<name>.metadata.json`. */
  userFacing: z.boolean().optional(),
  /** True for files living under `scratch/`. */
  scratch: z.boolean().optional(),
});
export type SessionArtifact = z.infer<typeof SessionArtifact>;

export const SessionArtifactsResponse = z.object({
  /** True when this session's agent exposes a dedicated artifact directory. */
  supported: z.boolean(),
  artifacts: z.array(SessionArtifact),
});
export type SessionArtifactsResponse = z.infer<typeof SessionArtifactsResponse>;

/** PA-362: Bounds for `GET /api/sessions/:id/diff?maxChars=`. */
export const SESSION_DIFF_MIN_MAX_CHARS = 500;
export const SESSION_DIFF_MAX_MAX_CHARS = 200_000;
export const SESSION_DIFF_DEFAULT_MAX_CHARS = 40_000;

export function clampSessionDiffMaxChars(value?: number): number {
  if (value === undefined || !Number.isFinite(value)) {
    return SESSION_DIFF_DEFAULT_MAX_CHARS;
  }
  const truncated = Math.trunc(value);
  return Math.max(SESSION_DIFF_MIN_MAX_CHARS, Math.min(SESSION_DIFF_MAX_MAX_CHARS, truncated));
}

export const SessionDiffFileStatus = z.enum([
  'modified',
  'added',
  'deleted',
  'renamed',
  'copied',
  'untracked',
  'unmerged',
  'typechanged',
  'unknown',
]);
export type SessionDiffFileStatus = z.infer<typeof SessionDiffFileStatus>;

export const SessionDiffFile = z.object({
  path: z.string(),
  oldPath: z.string().nullable().optional(),
  /** Two-character `git status --porcelain=v1` XY status code (e.g. `" M"`, `"A "`, `"??"`). */
  code: z.string(),
  status: SessionDiffFileStatus,
  staged: z.boolean(),
  unstaged: z.boolean(),
  additions: z.number().int().nonnegative().nullable().optional(),
  deletions: z.number().int().nonnegative().nullable().optional(),
  binary: z.boolean().optional(),
});
export type SessionDiffFile = z.infer<typeof SessionDiffFile>;

/**
 * PA-362: Read-only git status & unified diff snapshot for a coding session's
 * workspace-contained working directory (`GET /api/sessions/:id/diff`).
 */
export const SessionDiffResponse = z.object({
  cwd: z.string(),
  status: z.string(),
  files: z.array(SessionDiffFile),
  diff: z.string(),
  truncated: z.boolean(),
});
export type SessionDiffResponse = z.infer<typeof SessionDiffResponse>;

/**
 * PA-361: Read-only snapshot of pending tool permission requests on a live
 * structured coding session (`GET /api/sessions/:id/permissions`).
 * Allows native clients to inspect the full tool name and command/input
 * preview before enabling an inline Allow action.
 */
export const SessionPendingPermissionsResponse = z.object({
  permissions: z.array(PermissionRequestEvent),
});
export type SessionPendingPermissionsResponse = z.infer<typeof SessionPendingPermissionsResponse>;

/** PA-395: Bounds for read-only workspace directory listing & text file previews. */
export const WORKSPACE_FILES_DEFAULT_LIMIT = 500;
export const WORKSPACE_FILES_MAX_LIMIT = 2_000;
export const WORKSPACE_FILES_MAX_DEPTH = 8;
export const WORKSPACE_FILE_MIN_BYTES = 1_024;
export const WORKSPACE_FILE_MAX_BYTES = 256 * 1024;
export const WORKSPACE_FILE_DEFAULT_MAX_BYTES = WORKSPACE_FILE_MAX_BYTES;

export function clampWorkspaceFilesLimit(value?: number): number {
  if (value === undefined || !Number.isFinite(value)) {
    return WORKSPACE_FILES_DEFAULT_LIMIT;
  }
  const truncated = Math.trunc(value);
  return Math.max(1, Math.min(WORKSPACE_FILES_MAX_LIMIT, truncated));
}

export function clampWorkspaceFileMaxBytes(value?: number): number {
  if (value === undefined || !Number.isFinite(value)) {
    return WORKSPACE_FILE_DEFAULT_MAX_BYTES;
  }
  const truncated = Math.trunc(value);
  return Math.max(WORKSPACE_FILE_MIN_BYTES, Math.min(WORKSPACE_FILE_MAX_BYTES, truncated));
}

export const WorkspaceFileEntryKind = z.enum(['file', 'dir']);
export type WorkspaceFileEntryKind = z.infer<typeof WorkspaceFileEntryKind>;

export const WorkspaceFileEntry = z.object({
  /** POSIX-style relative path from the workspace/session root. */
  path: z.string().min(1),
  name: z.string().min(1),
  kind: WorkspaceFileEntryKind,
  size: z.number().int().nonnegative().nullable(),
  mtimeMs: z.number().int().nonnegative().nullable(),
  extension: z.string().nullable(),
});
export type WorkspaceFileEntry = z.infer<typeof WorkspaceFileEntry>;

/**
 * PA-395: Read-only directory listing for a workspace-contained session or
 * project folder (`GET /api/sessions/:id/files` and `GET /api/workspaces/files`).
 */
export const WorkspaceFileListResponse = z.object({
  cwd: z.string().min(1),
  /** Normalized POSIX relative directory path (`""` for workspace root). */
  path: z.string(),
  entries: z.array(WorkspaceFileEntry),
  truncated: z.boolean(),
});
export type WorkspaceFileListResponse = z.infer<typeof WorkspaceFileListResponse>;

/**
 * PA-395: Read-only bounded UTF-8 text preview (<= 256 KiB) for a
 * workspace-contained source file (`GET /api/sessions/:id/file?path=...`
 * and `GET /api/workspaces/file?cwd=...&path=...`).
 */
export const WorkspaceFilePreviewResponse = z.object({
  cwd: z.string().min(1),
  path: z.string().min(1),
  name: z.string().min(1),
  size: z.number().int().nonnegative(),
  language: z.string().nullable(),
  content: z.string(),
  truncated: z.boolean(),
  lineCount: z.number().int().nonnegative(),
  mtimeMs: z.number().int().nonnegative(),
});
export type WorkspaceFilePreviewResponse = z.infer<typeof WorkspaceFilePreviewResponse>;
