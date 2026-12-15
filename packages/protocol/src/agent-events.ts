import { z } from 'zod';
import { PromptImage } from './prompt-image.js';
import { PromptAttachment } from './prompt-attachment.js';
import { PageBlock, PageDeltaSource, PageWatchSpeaker } from './page-watch.js';
import { NoteSelectionAnchor } from './note-annotations.js';

/**
 * Normalized agent events.
 *
 * The Claude Agent SDK emits ~40 message types, most of which are internal
 * bookkeeping. Rather than leaking that surface to the browser — and coupling
 * the UI to a specific agent's schema — the server normalizes everything into
 * the small union below. A future Codex or Gemini structured adapter produces
 * the same events, so the UI is written once.
 */

export const ToolStatus = z.enum(['pending', 'running', 'ok', 'error', 'denied']);
export type ToolStatus = z.infer<typeof ToolStatus>;

/** Session-level facts learned when the agent starts. */
export const SessionStartedEvent = z.object({
  kind: z.literal('session_started'),
  /** The agent's own conversation id, used to resume after a restart. */
  agentSessionId: z.string().nullable(),
  model: z.string().nullable(),
  cwd: z.string(),
  tools: z.array(z.string()),
  permissionMode: z.string().nullable(),
});

/** A completed block of assistant prose. Rendered as markdown. */
export const TextEvent = z.object({
  kind: z.literal('text'),
  id: z.string(),
  text: z.string(),
  /**
   * PA-121: text a Pocket Agent turn wrote on its way to calling tools ("Let
   * me check the config first…"), as opposed to its answer. Persisted so the
   * model and a human reopening the chat can both see it, and marked so the
   * surfaces that relay only a turn's *answer* — Telegram, an MCP client's
   * `wait_for_turn` — can leave it out. Absent means an ordinary reply, which
   * is every structured-session text event and every older transcript.
   */
  interim: z.boolean().optional(),
});

/** Incremental text for the block with the same id, when partials are on. */
export const TextDeltaEvent = z.object({
  kind: z.literal('text_delta'),
  id: z.string(),
  text: z.string(),
});

/** Reasoning. Collapsed by default in the UI — never shown inline as prose. */
export const ThinkingEvent = z.object({
  kind: z.literal('thinking'),
  id: z.string(),
  text: z.string(),
  /**
   * PA-150: OpenAI Responses API encrypted reasoning item (`reasoning.encrypted_content`
   * and item `id`) carried forward between round trips of a tool loop so the
   * model retains its reasoning state across tool calls and approval pauses.
   */
  encryptedContent: z.string().optional(),
  reasoningItemId: z.string().optional(),
});

/** Incremental thinking for the block with the same id, when partials are on. */
export const ThinkingDeltaEvent = z.object({
  kind: z.literal('thinking_delta'),
  id: z.string(),
  text: z.string(),
});
export type ThinkingDeltaEvent = z.infer<typeof ThinkingDeltaEvent>;

export const ToolUseEvent = z.object({
  kind: z.literal('tool_use'),
  id: z.string(),
  name: z.string(),
  /** Raw tool input. The UI special-cases a few known shapes (Edit, Write…). */
  input: z.record(z.unknown()),
  /** Best-effort one-line summary, e.g. `Read hello.txt`. */
  summary: z.string(),
  /** Absolute path this call touches, when there is one. */
  filePath: z.string().nullable(),
  /**
   * PA-151: Gemini / Antigravity `thoughtSignature` returned on a `functionCall`
   * part, persisted so multi-turn transcripts and post-approval resumptions can
   * replay it on subsequent turns.
   */
  thoughtSignature: z.string().optional(),
});

export const ToolResultEvent = z.object({
  kind: z.literal('tool_result'),
  id: z.string(),
  toolUseId: z.string(),
  /** Truncated for transport; the UI shows a "truncated" marker. */
  content: z.string(),
  truncated: z.boolean(),
  isError: z.boolean(),
  /** An image the tool produced for the model to look at — a Pocket Agent's
      `read_file` on a PNG, say. Stored inline like `UserPromptEvent.image`.
      Optional, so an older bundle simply ignores it. */
  image: PromptImage.optional(),
});

/**
 * One question and its choices, as the SDK's built-in `AskUserQuestion` tool
 * asks it. Mirrors that tool's own input schema (`sdk-tools.d.ts`) rather than
 * inventing a shape, since the answer has to be handed straight back as that
 * tool's `updatedInput` — see `AskUserQuestionAnswer` below.
 */
export const AskUserQuestionOption = z.object({
  label: z.string(),
  description: z.string(),
  preview: z.string().optional(),
});
export type AskUserQuestionOption = z.infer<typeof AskUserQuestionOption>;

export const AskUserQuestionItem = z.object({
  question: z.string(),
  header: z.string(),
  options: z.array(AskUserQuestionOption),
  multiSelect: z.boolean(),
});
export type AskUserQuestionItem = z.infer<typeof AskUserQuestionItem>;

/**
 * A human's answer to an `AskUserQuestion` call.
 *
 * `answers` is keyed by each question's own `question` text — the same
 * convention the SDK's `AskUserQuestionOutput` uses — with multi-select
 * values comma-joined. `response` is free text used instead of, or alongside,
 * picking an option ("Other").
 */
export const AskUserQuestionAnswer = z.object({
  answers: z.record(z.string()),
  response: z.string().max(4000).optional(),
});
export type AskUserQuestionAnswer = z.infer<typeof AskUserQuestionAnswer>;

/**
 * The agent wants to do something that needs a human decision.
 *
 * `title` is the sentence the SDK itself renders (e.g. "Claude wants to edit
 * app.ts"), so the phone shows the same wording the terminal would.
 */
export const PermissionRequestEvent = z.object({
  kind: z.literal('permission_request'),
  id: z.string(),
  toolName: z.string(),
  input: z.record(z.unknown()),
  title: z.string(),
  displayName: z.string().nullable(),
  filePath: z.string().nullable(),
  reason: z.string().nullable(),
  /** True when the SDK offered rules that would stop it asking again. */
  canAllowForSession: z.boolean(),
  /**
   * Parsed `AskUserQuestion` input, when `toolName` is that tool and the
   * input actually matches its schema. Null for every other tool call, and
   * also null (rather than throwing) if the SDK ever changes that shape out
   * from under us — the UI falls back to a generic approval in that case
   * instead of crashing on an unrecognized payload.
   */
  questions: z.array(AskUserQuestionItem).nullable(),
  /**
   * PA-134, Pocket Agent only: which "remember" scopes the approval card may
   * offer. Absent means both (every approval before PA-134). A tool scoped to
   * a target (`MCP_APPROVAL_SCOPE_ARG_META_KEY`) offers `workspace` only, so
   * no approval can become fleet-wide; one whose target could not be read
   * offers neither, leaving "allow once". The server enforces the same list.
   */
  rememberScopes: z.array(z.enum(['workspace', 'global'])).optional(),
});

export const PermissionDecision = z.enum(['allow', 'allow_session', 'deny']);
export type PermissionDecision = z.infer<typeof PermissionDecision>;

export const PermissionResolvedEvent = z.object({
  kind: z.literal('permission_resolved'),
  id: z.string(),
  decision: PermissionDecision,
  message: z.string().nullable(),
});

/** PA-143: Summary of a workspace file changed during a Pocket Agent turn. */
export const DocTurnChangedFile = z.object({
  workspaceId: z.string(),
  relPath: z.string(),
  summary: z.string(),
  tombstone: z.boolean().optional(),
  fromRelPath: z.string().nullable().optional(),
  versionId: z.string().optional(),
  action: z.enum(['created', 'modified', 'moved', 'deleted']).optional(),
});
export type DocTurnChangedFile = z.infer<typeof DocTurnChangedFile>;

/** End of an agent turn: the session is idle and awaiting the next prompt. */
export const TurnCompleteEvent = z.object({
  kind: z.literal('turn_complete'),
  stopReason: z.string().nullable(),
  isError: z.boolean(),
  numTurns: z.number().int().nullable(),
  durationMs: z.number().int().nullable(),
  costUsd: z.number().nullable(),
  inputTokens: z.number().int().nullable(),
  outputTokens: z.number().int().nullable(),
  /**
   * PA-122: how many of `inputTokens` the provider read from, and wrote to,
   * its prompt cache over the turn. Optional, and only Pocket Agent turns
   * set them; absent or `null` means the provider reported nothing about
   * caching, which a footer must not render as "0 cached".
   */
  cacheReadTokens: z.number().int().nullable().optional(),
  cacheWriteTokens: z.number().int().nullable().optional(),
  /**
   * Wall-clock epoch ms at which the turn finished, for a footer to render a
   * timestamp in the viewer's own timezone (`new Date(x).toLocaleTimeString()`
   * already does that with no timezone math needed). Optional rather than
   * required: only Pocket Agent chats populate it so far (`planner/chats.ts`'s
   * `finishTurn`) — a structured session's own `normalize.ts` does not, so an
   * older persisted transcript or a structured-session turn simply renders
   * without the timestamp bit rather than failing to parse.
   */
  completedAt: z.number().int().optional(),
  /**
   * Optional follow-up question suggestions generated at turn completion.
   */
  suggestions: z.array(z.string()).optional(),
  /** PA-143: Turn id (matching the initiating `user_prompt.id`) for per-turn undo. */
  turnId: z.string().optional(),
  /** PA-143: Workspace files changed during this turn, for "Changed N files · Undo this turn". */
  changedFiles: z.array(DocTurnChangedFile).optional(),
  /** PA-143: Whether this turn's workspace changes have been undone. */
  undone: z.boolean().optional(),
});

/**
 * PA-240: Follow-up prompt suggestions generated asynchronously after a Planner
 * turn completes (`turn_complete`), so suggestion generation never delays turn
 * settling or blocks the composer. Attached to the matching turn by `turnId`.
 */
export const TurnSuggestionsEvent = z.object({
  kind: z.literal('turn_suggestions'),
  turnId: z.string(),
  suggestions: z.array(z.string()),
});
export type TurnSuggestionsEvent = z.infer<typeof TurnSuggestionsEvent>;

/** Anything worth surfacing that is not part of the conversation proper. */
export const NoticeEvent = z.object({
  kind: z.literal('notice'),
  level: z.enum(['info', 'warn', 'error']),
  text: z.string(),
});

/**
 * The provider refused a turn because the account's usage allowance is
 * exhausted. This is deliberately separate from a generic error notice: the
 * browser can keep a small, actionable session overlay visible even after the
 * failed turn itself has finished.
 */
export const RateLimitEvent = z.object({
  kind: z.literal('rate_limit'),
  provider: z.enum(['claude', 'agy', 'opencode', 'codex']),
  /** Epoch milliseconds when known directly from the provider. */
  resetsAt: z.number().int().nullable(),
  /** Provider-specific window, such as Claude's `five_hour`, when supplied. */
  limitType: z.string().nullable(),
  /** A fallback from the cached usage endpoint when no timestamp is available. */
  resetsAtLabel: z.string().nullable(),
});

/** Echo of what the user sent, so replay reconstructs the whole transcript. */
export const UserPromptEvent = z.object({
  kind: z.literal('user_prompt'),
  id: z.string(),
  text: z.string(),
  /** Present when the turn attached a screenshot — see `PromptImage`. */
  image: PromptImage.optional(),
  /** PA-136: non-image files the turn attached, as they landed. Metadata
      only — the bytes are on disk at `path`, never in a transcript. */
  attachments: z.array(PromptAttachment).optional(),
  /** PA-284: planner-only selection anchor provenance captured when a user
      prompt was sent with Read-mode selection context. Never sent to the LLM;
      powers the "Annotate" button on assistant replies across reloads. */
  selectionAnchor: NoteSelectionAnchor.optional(),
});

/**
 * Origin of a slash command, used by the `/` picker to group built-ins first
 * and show a source label per row (PA-230).
 */
export const SlashCommandSource = z.enum([
  'builtin',
  'pocketagent',
  'custom',
  'skill',
  'plugin',
  'mcp',
]);
export type SlashCommandSource = z.infer<typeof SlashCommandSource>;

/**
 * Whether a slash command can run in the current structured session or only in
 * the terminal transport (PA-230). Omitted means `'available'`.
 */
export const SlashCommandAvailability = z.enum(['available', 'terminal-only']);
export type SlashCommandAvailability = z.infer<typeof SlashCommandAvailability>;

/**
 * One slash command an agent currently supports, as the Claude Agent SDK's own
 * `SlashCommand` type shapes it (built-ins, `.claude/commands/`, skills,
 * plugin commands) — mirrored rather than invented so a picker can show
 * exactly what typing `/` at a real prompt would offer.
 */
export const SlashCommandInfo = z.object({
  name: z.string(),
  description: z.string(),
  /** e.g. "<file>". Empty string when the command takes no argument. */
  argumentHint: z.string(),
  /** Other names that resolve to this same command (e.g. `/cost` for `/usage`). */
  aliases: z.array(z.string()),
  /** Where the command comes from, filled by each normalizer (PA-230). */
  source: SlashCommandSource.optional(),
  /** Whether the command can run here or only in the terminal transport (PA-230). */
  availability: SlashCommandAvailability.optional(),
  /** Optional explanation shown beside greyed-out `'terminal-only'` entries (PA-230). */
  availabilityReason: z.string().optional(),
});
export type SlashCommandInfo = z.infer<typeof SlashCommandInfo>;

/**
 * The full set of commands usable right now. REPLACE semantics, not a merge —
 * mirrors the SDK's own `commands_changed` push, which resends the whole list
 * rather than a delta (skills can be discovered *and* retracted mid-session).
 */
export const CommandsAvailableEvent = z.object({
  kind: z.literal('commands_available'),
  commands: z.array(SlashCommandInfo),
});

/**
 * Output from a command that resolved locally, without a model turn (e.g.
 * Claude's `/usage`, `/voice`). There is no reliable `commandName` to attach —
 * the SDK's own `local_command_output` message does not carry one — so this
 * renders as its own transcript item rather than guessing which command it
 * came from.
 */
export const CommandOutputEvent = z.object({
  kind: z.literal('command_output'),
  id: z.string(),
  text: z.string(),
});

/**
 * How much thinking/reasoning a model applies.
 *
 * Deliberately a free-form non-empty string, not a fixed enum: five
 * structured backends now report effort levels, and their vocabularies do
 * not agree — Claude's Agent SDK uses `'low'|'medium'|'high'|'xhigh'|'max'`,
 * codex's app-server adds `'ultra'`, agy's `--effort` flag only recognizes
 * three of those, and pi adds `'off'`/`'minimal'` on top (confirmed live
 * against each installed CLI). A fixed union would reject a real value from
 * whichever backend defined it last; a per-model `ModelInfo.supportedEffortLevels`
 * (below) is what actually constrains the picker, not this type.
 */
export const EffortLevel = z.string().min(1);
export type EffortLevel = z.infer<typeof EffortLevel>;

/**
 * One model an agent can be switched to.
 *
 * Modeled on the Claude Agent SDK's own `ModelInfo` — mirrored rather than
 * invented so a picker offers exactly what a backend's own catalog reports,
 * the same discipline as `SlashCommandInfo` above — and reused verbatim by
 * every other structured backend that has since gained a model-picker
 * feature: `value` is whatever *that* backend's own switch call expects back
 * (codex's `id`, agy's model id, pi's composite `provider/id`), not a shape
 * shared across backends.
 */
export const ModelInfo = z.object({
  value: z.string(),
  /**
   * The canonical wire model id `value` resolves to (e.g. `'sonnet'` →
   * `'claude-sonnet-5'`). Claude's `session_started.model` reports the
   * *resolved* id, not the alias, so matching it back to a row in this list —
   * to show that row's curated `displayName` instead of the raw wire id — has
   * to check this field too, not just `value`. Other backends leave it unset.
   */
  resolvedModel: z.string().optional(),
  displayName: z.string(),
  description: z.string(),
  /** PA-148: optional group heading (e.g. provider label for Pocket Agent models). */
  group: z.string().optional(),
  /** Whether this model accepts an explicit effort level at all. */
  supportsEffort: z.boolean(),
  /** The effort levels this specific model accepts, when `supportsEffort` is true. */
  supportedEffortLevels: z.array(EffortLevel),
  /** True for dedicated `image`-only models in Pocket Agent (direct prompt-to-image, no chat/tool loop). */
  imageOnly: z.boolean().optional(),
});
export type ModelInfo = z.infer<typeof ModelInfo>;

/**
 * Normalise a model name or alias for use in a Jira issue label (e.g. `model:<slug>`).
 *
 * Jira labels forbid spaces and special characters. This mirrors `pocketAgentLabelSlug`'s
 * lowercase-and-hyphen rule so `GPT-OSS 120B (Medium)` becomes `gpt-oss-120b-medium`.
 */
export function modelLabelSlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * Split a model label candidate or model name into lowercase alphanumeric tokens.
 */
export function modelLabelTokens(name: string): string[] {
  return name
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 0);
}

/**
 * The full set of models usable right now. REPLACE semantics, matching
 * `CommandsAvailableEvent` — fetched once at startup today, but nothing rules
 * out a future push if a backend ever reports a mid-session change.
 */
export const ModelsAvailableEvent = z.object({
  kind: z.literal('models_available'),
  models: z.array(ModelInfo),
});
export type ModelsAvailableEvent = z.infer<typeof ModelsAvailableEvent>;

/**
 * The active model changed because the user switched it from the composer.
 * Effective on the *next* prompt: the SDK's `setModel` only changes what a
 * subsequent turn requests, never one already streaming, so this must not be
 * read as "the current turn is now running on this model."
 */
export const ModelChangedEvent = z.object({
  kind: z.literal('model_changed'),
  model: z.string(),
});
export type ModelChangedEvent = z.infer<typeof ModelChangedEvent>;

/**
 * The effort level changed because the user picked one from the composer.
 * `null` means "cleared back to the model's own default" — same effective-on-
 * next-prompt caveat as `ModelChangedEvent`, since it rides the same
 * mid-session settings call.
 */
export const EffortChangedEvent = z.object({
  kind: z.literal('effort_changed'),
  effort: EffortLevel.nullable(),
});
export type EffortChangedEvent = z.infer<typeof EffortChangedEvent>;

/**
 * One operating mode an agent can switch between mid-session (e.g. agy's ACP
 * `default`, `accept-edits`, `auto`, `plan`). Modeled after `ModelInfo` so the
 * browser renders whatever choices the backend itself advertises.
 */
export const AgentModeInfo = z.object({
  id: z.string().min(1),
  name: z.string(),
  description: z.string(),
});
export type AgentModeInfo = z.infer<typeof AgentModeInfo>;

/**
 * Modes known not to escalate tool auto-approval beyond the host's base policy
 * (confirmed live against `agy acp` v1.5.14: `default` follows `settings.json`,
 * `plan` shifts agy into read-only planning; `accept-edits` overrides
 * `toolPermission: "strict"` to auto-approve in-workspace edits, and `auto`
 * auto-approves edits and workspace commands under unset/`request-review`; and
 * against Claude Agent SDK `PermissionMode`: `default` asks, `plan` is
 * read-only, `dontAsk` denies anything not pre-approved without prompting,
 * while `acceptEdits`, `auto`, and `bypassPermissions` escalate approval).
 *
 * Fails closed: any non-empty mode outside this set (`auto`, `accept-edits`,
 * `acceptEdits`, `bypassPermissions`, or any unknown future mode) is treated as
 * auto-approving so server enforcement, SQLite persistence, and browser
 * disclosure share one rule.
 */
export const SAFE_AGENT_MODES: ReadonlySet<string> = new Set(['default', 'plan', 'dontask']);

export function isAutoApprovingAgentMode(mode: string | null | undefined): boolean {
  if (!mode) return false;
  const normalized = mode.trim().toLowerCase();
  if (!normalized) return false;
  return !SAFE_AGENT_MODES.has(normalized);
}

/**
 * Full list of operating modes usable right now (REPLACE semantics, matching
 * `ModelsAvailableEvent` and `CommandsAvailableEvent`).
 */
export const ModesAvailableEvent = z.object({
  kind: z.literal('modes_available'),
  modes: z.array(AgentModeInfo),
});
export type ModesAvailableEvent = z.infer<typeof ModesAvailableEvent>;

/**
 * The session's active operating mode changed — either because the user picked
 * one from the UI (`SetModeMessage`) or because the agent pushed an update on
 * its own (e.g. ACP `current_mode_update`).
 */
export const ModeChangedEvent = z.object({
  kind: z.literal('mode_changed'),
  mode: z.string().min(1),
});
export type ModeChangedEvent = z.infer<typeof ModeChangedEvent>;

/**
 * Live context-window occupancy for a structured session (PA-184).
 *
 * Provider-agnostic by design: emitted from `agy acp`'s `usage_update` today,
 * and shaped so Claude Agent SDK, Codex, and other structured backends can feed
 * the same session context meter without protocol or UI changes.
 */
export const ContextUsageEvent = z.object({
  kind: z.literal('context_usage'),
  /** Tokens currently occupying the context window. */
  usedTokens: z.number().int().nonnegative(),
  /** Total context window capacity in tokens. */
  contextWindow: z.number().int().positive(),
});
export type ContextUsageEvent = z.infer<typeof ContextUsageEvent>;

/**
 * The agent's own context was reset — most commonly `/clear`, but the SDK's
 * own doc comment on `SDKConversationResetMessage` also lists plan-mode exit
 * and other fresh-session flows as triggers. `newConversationId` is the id a
 * resume must use going forward: the SDK starts a new conversation at the
 * same moment this fires, so `SessionStartedEvent.agentSessionId` from the
 * original start is no longer the right id to resume against.
 */
export const ConversationResetEvent = z.object({
  kind: z.literal('conversation_reset'),
  newConversationId: z.string(),
});
export type ConversationResetEvent = z.infer<typeof ConversationResetEvent>;

/**
 * PA-239: A single predicted follow-up prompt emitted after turn completion
 * (Claude Code `prompt_suggestion`, Codex `thread/prediction/updated`),
 * shown as muted ghost text inside `PromptBox` rather than auto-sent chips.
 */
export const PromptSuggestionEvent = z.object({
  kind: z.literal('prompt_suggestion'),
  suggestion: z.string(),
});
export type PromptSuggestionEvent = z.infer<typeof PromptSuggestionEvent>;

export type SessionStartedEvent = z.infer<typeof SessionStartedEvent>;
export type TextEvent = z.infer<typeof TextEvent>;
export type TextDeltaEvent = z.infer<typeof TextDeltaEvent>;
export type ThinkingEvent = z.infer<typeof ThinkingEvent>;
export type ToolUseEvent = z.infer<typeof ToolUseEvent>;
export type ToolResultEvent = z.infer<typeof ToolResultEvent>;
export type PermissionRequestEvent = z.infer<typeof PermissionRequestEvent>;
export type PermissionResolvedEvent = z.infer<typeof PermissionResolvedEvent>;
export type TurnCompleteEvent = z.infer<typeof TurnCompleteEvent>;
export type NoticeEvent = z.infer<typeof NoticeEvent>;
export type RateLimitEvent = z.infer<typeof RateLimitEvent>;
export type UserPromptEvent = z.infer<typeof UserPromptEvent>;
export type CommandsAvailableEvent = z.infer<typeof CommandsAvailableEvent>;
export type CommandOutputEvent = z.infer<typeof CommandOutputEvent>;

export const TtsAudioEvent = z.object({
  kind: z.literal('tts_audio'),
  id: z.string(),
  chunk: z.object({
    data: z.string(),
    sampleRateHz: z.number().int().positive(),
  }),
});
export type TtsAudioEvent = z.infer<typeof TtsAudioEvent>;

/**
 * PA-121: a Pocket Agent chat's older history was summarized to fit the
 * model's context window. Appended to the chat's transcript, which is never
 * rewritten: every earlier event is still there and still renders. What
 * changes is what later turns *send* — this `summary`, then the events from
 * `firstKeptEventId` on (`planner/compaction.ts`, `projectContext`).
 *
 * Planner-only. A structured session never emits it, so it never reaches a
 * WebSocket frame and needs no `PROTOCOL_VERSION` bump; it travels in a
 * Pocket Agent chat's history response and SSE stream, which an older bundle
 * reads with the transcript reducer, whose `default` ignores a kind it does
 * not know.
 */
export const ContextCompactionEvent = z.object({
  kind: z.literal('context_compaction'),
  id: z.string(),
  summary: z.string(),
  /** The first event kept verbatim after the summary; `null` when the
      summary covers everything that existed. */
  firstKeptEventId: z.string().nullable(),
  /** Estimated context size before and after, in tokens. */
  tokensBefore: z.number().int(),
  tokensAfter: z.number().int(),
  reason: z.enum(['threshold', 'overflow', 'manual']),
});
export type ContextCompactionEvent = z.infer<typeof ContextCompactionEvent>;

/**
 * PA-122: one message a person sent to a Pocket Agent chat while it was busy,
 * waiting to be delivered — after the current tool batch, or as the next turn.
 * The text only; an attached image is carried by the queue row, not here.
 */
export const QueuedPromptSummary = z.object({
  id: z.string(),
  text: z.string(),
  hasImage: z.boolean(),
  /** PA-136: names of the files the message carries, for the queue's row. */
  attachmentNames: z.array(z.string()).optional(),
  createdAt: z.number().int(),
});
export type QueuedPromptSummary = z.infer<typeof QueuedPromptSummary>;

/**
 * PA-122: the chat's whole prompt queue, sent to its observers whenever the
 * queue changes. A snapshot rather than added/removed deltas, so a client
 * that missed one frame is corrected by the next. Planner-only and never
 * persisted: a delivered message is in the transcript as its own
 * `user_prompt`, and the queue itself lives in `planner_prompt_queue`. Like
 * `context_compaction`, no structured session emits it, so it never reaches a
 * WebSocket frame.
 */
export const PromptQueueEvent = z.object({
  kind: z.literal('prompt_queue'),
  prompts: z.array(QueuedPromptSummary),
});
export type PromptQueueEvent = z.infer<typeof PromptQueueEvent>;

/**
 * PA-178: a Pocket Agent asked a person to operate its shared browser — a
 * login, an MFA prompt, a CAPTCHA (`request_browser_help`). The turn is parked
 * exactly like an approval, with no timeout, until a human presses Done or
 * Cancel in the viewer or the chat. `browserId` names the viewer
 * (`#/browser/<browserId>`); `reason` is the model's own sentence and is shown
 * as text, never rendered as markup.
 *
 * Planner-only, like `context_compaction`: no structured session emits it, so
 * it never reaches a `/api/ws` frame and needs no `PROTOCOL_VERSION` bump, and
 * an older bundle's reducer ignores the kind.
 */
export const BrowserHelpRequestEvent = z.object({
  kind: z.literal('browser_help_request'),
  id: z.string(),
  toolUseId: z.string(),
  browserId: z.string(),
  reason: z.string(),
  url: z.string().nullable(),
});
export type BrowserHelpRequestEvent = z.infer<typeof BrowserHelpRequestEvent>;

/** PA-178: the human answered a `browser_help_request`. */
export const BrowserHelpResolvedEvent = z.object({
  kind: z.literal('browser_help_resolved'),
  id: z.string(),
  outcome: z.enum(['done', 'cancel']),
});
export type BrowserHelpResolvedEvent = z.infer<typeof BrowserHelpResolvedEvent>;

/**
 * PA-215 (Page Watch): a watched browser tab emitted a DOM or speech delta into
 * a Pocket Agent watch chat. Rendered in the transcript as a collapsible "page
 * changed" card and skipped by `eventsToLlmMessages` so raw unfenced page text
 * never enters an LLM prompt without `sanitizeUntrustedText` + nonce fencing.
 *
 * Planner-only, like `context_compaction` and `browser_help_request`: no
 * structured session emits it, so it never reaches a `/api/ws` frame and needs
 * no `PROTOCOL_VERSION` bump.
 */
export const PageDeltaEvent = z.object({
  kind: z.literal('page_delta'),
  id: z.string(),
  source: PageDeltaSource,
  speaker: PageWatchSpeaker.optional(),
  tabId: z.number().int().nonnegative(),
  url: z.string().max(4096),
  title: z.string().max(512).optional(),
  regionLabel: z.string().max(128).optional(),
  seq: z.number().int().nonnegative().optional(),
  capturedAt: z.number().int().nonnegative().optional(),
  added: z.array(PageBlock).default([]),
  updated: z.array(PageBlock).default([]),
  removedKeys: z.array(z.string().min(1).max(256)).default([]),
  text: z.string().max(32_768).optional(),
});
export type PageDeltaEvent = z.infer<typeof PageDeltaEvent>;

export const AgentEvent = z.discriminatedUnion('kind', [
  SessionStartedEvent,
  TextEvent,
  TextDeltaEvent,
  ThinkingEvent,
  ThinkingDeltaEvent,
  ToolUseEvent,
  ToolResultEvent,
  PermissionRequestEvent,
  PermissionResolvedEvent,
  TurnCompleteEvent,
  TurnSuggestionsEvent,
  NoticeEvent,
  RateLimitEvent,
  UserPromptEvent,
  CommandsAvailableEvent,
  CommandOutputEvent,
  ModelsAvailableEvent,
  ModelChangedEvent,
  EffortChangedEvent,
  ModesAvailableEvent,
  ModeChangedEvent,
  ContextUsageEvent,
  ConversationResetEvent,
  PromptSuggestionEvent,
  TtsAudioEvent,
  ContextCompactionEvent,
  PromptQueueEvent,
  BrowserHelpRequestEvent,
  BrowserHelpResolvedEvent,
  PageDeltaEvent,
]);
export type AgentEvent = z.infer<typeof AgentEvent>;

/** An event plus its position in the session's event stream. */
export const SequencedAgentEvent = z.object({
  seq: z.number().int().positive(),
  event: AgentEvent,
});
export type SequencedAgentEvent = z.infer<typeof SequencedAgentEvent>;

/** Replay payload for structured sessions; mirrors the terminal ReplayPayload. */
export const AgentReplayPayload = z.object({
  events: z.array(SequencedAgentEvent),
  fromSeq: z.number().int().nonnegative(),
  toSeq: z.number().int().nonnegative(),
  truncated: z.boolean(),
});
export type AgentReplayPayload = z.infer<typeof AgentReplayPayload>;

/** How a session is driven: a raw terminal, or a structured event stream. */
export const SessionTransport = z.enum(['terminal', 'structured']);
export type SessionTransport = z.infer<typeof SessionTransport>;

/**
 * Claude Code CLI hardcodes `var DM = "Prompt is too long"` and prepends
 * `${DM} · automatic compaction failed: ` to any API or runtime error encountered
 * during context compaction. When the error is an API rejection (such as an
 * unsupported vision request on a text-only combo/model, rate limit, or server error),
 * "Prompt is too long" is misleading and confuses users into thinking their prompt
 * exceeded token limits.
 *
 * Strips the misleading prefix so the real compaction / API failure is clear:
 * e.g. "Prompt is too long · automatic compaction failed: API Error: 400 ..." ->
 *      "Automatic compaction failed: API Error: 400 ..."
 * or if no compaction prefix followed:
 * e.g. "Prompt is too long · API Error: 400 ..." ->
 *      "API Error: 400 ..."
 */
export function cleanCompactionErrorMessage(text: string): string {
  return text.replace(
    /^Prompt is too long\s*[·\u00b7\u2022\u22c5\u2219\-*:]\s*(?:((?:(?:automatic|reactive|partial)\s+)?compaction failed):\s*)?/i,
    (_match, compactionPrefix: string | undefined) => {
      if (compactionPrefix) {
        const normalized = compactionPrefix.trim();
        return `${normalized.charAt(0).toUpperCase() + normalized.slice(1)}: `;
      }
      return '';
    },
  );
}

