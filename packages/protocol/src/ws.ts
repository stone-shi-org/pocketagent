import { z } from 'zod';
import { SessionInfo, SessionStatus } from './session.js';
import {
  AgentEvent,
  AgentReplayPayload,
  AskUserQuestionAnswer,
  EffortLevel,
  PermissionDecision,
} from './agent-events.js';
import { PromptImage } from './prompt-image.js';
import { AttachmentIdList } from './prompt-attachment.js';
import { LIMITS } from './limits.js';
import type { ProtocolRange } from './protocol-negotiation.js';

/**
 * Wire protocol version *this* build speaks. The client sends it as a query
 * parameter on the WebSocket URL, and the server accepts it if it falls in
 * `SERVER_PROTOCOL_RANGE`, closing with `PROTOCOL_MISMATCH` if it does not.
 * Bump on any breaking frame change, and add a line below saying what broke —
 * `PROTOCOL_MIN_SUPPORTED` cites this list as the reason it stays narrow.
 *
 * v2 added `epoch` to attach/session so a client cannot resume a sequence
 * number that belonged to a previous run of the output stream.
 * v3 added structured sessions: agent events, prompts, permission decisions
 * and interrupt, alongside the existing raw-terminal frames.
 * v4 added the `session_ended` error code, for attaching to a session this
 * process no longer holds. An older client would drop the frame as invalid and
 * sit on "connecting" forever, so it has to renegotiate rather than guess.
 * v5 added `commands_available`/`command_output` agent events, for a slash-
 * command picker on structured sessions.
 * v6 added the `model` client message and `models_available`/`model_changed`
 * agent events, for a model picker on structured sessions.
 * v7 added the `effort` client message and `effort_changed` agent event, plus
 * `ModelInfo.resolvedModel`/`supportsEffort`/`supportedEffortLevels`, for an
 * effort-level picker alongside the model picker.
 * v8 added the optional `image` field on `PromptMessage` and `UserPromptEvent`,
 * for attaching a screenshot to a prompt.
 * v9 added the `resized` server message, so a size change the browser did not
 * ask for (an adopted pane following tmux's live shared window) reaches the
 * client instead of silently desynchronising its grid.
 * v10 added the `rate_limit` agent event. Older bundles do not know that
 * discriminant and would otherwise silently discard the session overlay
 * signal while continuing on the same socket.
 * v11 added the live session/list-row copy of that rate-limit signal. An
 * older bundle would otherwise keep its old project-list shape after deploy.
 * v12 added OpenCode as a rate-limit provider. Older bundles reject the new
 * enum value, so they must reconnect rather than drop the overlay event.
 * v13 added Codex as a rate-limit provider for the same reason.
 * v14 added the `terminated` error code (PA-40), for a live session stopped
 * from a different tab/view. Same "unknown enum value fails the whole
 * message's schema" reason as v12/v13 — an older bundle must reconnect
 * rather than silently drop the push telling it to close.
 * v15 added `watch_conversation`/`unwatch_conversation` and the
 * `chat_removed` push (PA-40 round 3): a finished chat opened read-only in
 * `ChatPreviewPage` has no session to `attach` to at all, so it had no way
 * to learn its chat was removed from the list elsewhere — `attach`'s own
 * "closed elsewhere" fan-out (v14 and the `not_found`/`terminated` codes
 * before it) only ever reaches a tab that attached to a *session*.
 * v16 added the `voice_mode` client message and the `voice_mode_changed`/
 * `tts_audio` server messages (PA-20 Phases 2-3). An older bundle doesn't
 * know `tts_audio` and would otherwise silently discard talk-back audio
 * while continuing on the same socket — same reasoning as v10's
 * `rate_limit` event.
 * v17 added the optional `attachments` field on `PromptMessage` and
 * `UserPromptEvent` (PA-136), for non-image files uploaded first through
 * `POST /api/attachments`. The bump runs the other way from v10–v16: an old
 * *server* would not fail the frame, Zod would silently strip the unknown
 * key, and the prompt would go out with its files missing and nobody told.
 * A v17 bundle therefore must not reach a v16 server, which the range check
 * guarantees; a v16 bundle never sends the field, so the floor stays put.
 * v18 added the `mode` client message and the `modes_available`/`mode_changed`/
 * `context_usage` agent events (PA-184), for live per-session agent mode
 * switching and live context-window telemetry on structured sessions. `agy`
 * emits `modes_available` and `context_usage` automatically on startup and
 * during turns (including inside `AttachedMessage.agentReplay`), so an older
 * bundle's `ServerMessage.safeParse()` would reject the whole `attached` frame
 * and hang on connecting; `PROTOCOL_MIN_SUPPORTED` therefore moves to 18 too.
 * v19 added optional `source`, `availability`, and `availabilityReason` fields
 * on `SlashCommandInfo` (PA-230), for slash-picker source badges, sorting, and
 * greyed-out `'terminal-only'` entries. An older v18 bundle would strip
 * `availability` via Zod's default object parsing and let a user pick and send
 * a `'terminal-only'` command as if it worked; `PROTOCOL_MIN_SUPPORTED` moves
 * to 19 alongside `PROTOCOL_VERSION` so stale bundles reload first.
 * v20 added the `local_command` client message (PA-232), for executing
 * PocketAgent-handled ("local") slash commands on the server without going
 * through `PromptQueueService` or sending a `user_prompt` to the model. A v19
 * server rejects the new `local_command` discriminant with `bad_message`, and
 * a v19 bundle lacks the client-side local-command intercept; `PROTOCOL_MIN_SUPPORTED`
 * moves to 20 alongside `PROTOCOL_VERSION` so stale bundles reload first.
 * v21 added the `prompt_suggestion` agent event (PA-239) for predicted
 * follow-up prompt ghost text after turn completion. An older v20 bundle's
 * `ServerMessage.safeParse()` would reject `agent_event` or `AttachedMessage.agentReplay`
 * frames containing `prompt_suggestion`, so `PROTOCOL_MIN_SUPPORTED` moves to 21
 * alongside `PROTOCOL_VERSION`.
 */
export const PROTOCOL_VERSION = 21;

/**
 * Oldest version the server still accepts on `/api/ws` (PA-61).
 *
 * Equal to `PROTOCOL_VERSION` today, so the handshake is exactly as strict as
 * the equality check it replaced — a deliberate starting point, not an
 * oversight. **Lowering this is a per-version decision, and the history above
 * is the argument it has to beat.** Read v10 through v15: every one of those
 * bumps exists *specifically* to force an older bundle to reconnect, because
 * an unknown enum value or message discriminant fails the whole frame's Zod
 * schema rather than being ignored, so an old client silently drops a push it
 * cannot parse. A wide range here would reintroduce precisely those bugs,
 * one per version it spans.
 *
 * So the floor may only move to a version `v` once every bump strictly after
 * `v` is additive *and* ignorable — meaning a client on `v` still parses every
 * frame the server can now send, rather than merely tolerating the new field
 * when it happens to be absent. What PA-61 buys is the *mechanism* to say
 * that: the range is reported on `/health`, negotiated per host, and a host
 * outside it is one unusable row rather than a dead app.
 */
export const PROTOCOL_MIN_SUPPORTED = 21;

/**
 * What this server reports on `/health` and `HostInfo.protocol`.
 *
 * Derived from the two constants above so a bump cannot update the handshake
 * and forget the advertisement — they would then disagree, and a client would
 * be told it is compatible right up until the socket closed on it.
 */
export const SERVER_PROTOCOL_RANGE: ProtocolRange = {
  min: PROTOCOL_MIN_SUPPORTED,
  max: PROTOCOL_VERSION,
};

/**
 * True when `version` is one this server will accept on the socket.
 *
 * Shared with the handshake rather than reimplemented there, and it guards the
 * non-numeric case on purpose: the query parameter is a string from the wire,
 * and `Number('abc')` is `NaN`, which compares `false` against both bounds.
 * The equality check this replaced rejected that by accident; a naive range
 * comparison would have started accepting it.
 */
export function isSupportedProtocolVersion(version: number): boolean {
  if (!Number.isInteger(version)) return false;
  return version >= PROTOCOL_MIN_SUPPORTED && version <= PROTOCOL_VERSION;
}

/**
 * WebSocket close codes the server uses for conditions the client must not
 * just retry through. Shared here (rather than kept private to the server)
 * so `TerminalConnection`'s `onclose` can tell "the server will say this
 * again forever" (a version skew after a redeploy) apart from an ordinary
 * transient drop, which *is* worth retrying — without duplicating the numbers
 * on both sides where they could quietly drift apart.
 */
export const WsCloseCode = {
  PROTOCOL_MISMATCH: 4001,
  UNAUTHORIZED: 4003,
  FLOOD: 4008,
  BACKPRESSURE: 4009,
} as const;

const SessionId = z.string().min(1).max(64);

/** A conversation/transcript id, as recorded in `hidden_chats` and `ChatSummary.conversationId`. */
const ConversationId = z.string().min(1).max(128);

/** Signals a browser is permitted to deliver. Deliberately not the full set. */
export const AllowedSignal = z.enum(['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT', 'SIGKILL']);
export type AllowedSignal = z.infer<typeof AllowedSignal>;

// ---------------------------------------------------------------------------
// Client -> Server
// ---------------------------------------------------------------------------

export const AttachMessage = z.object({
  type: z.literal('attach'),
  sessionId: SessionId,
  /**
   * Last sequence number the client already rendered. The server replays
   * everything strictly after it. Omit (or use 0) for a fresh attach.
   */
  afterSeq: z.number().int().nonnegative().optional(),
  /**
   * Epoch the `afterSeq` belongs to, as reported by a previous `attached`.
   * A mismatch means the stream restarted underneath the client (the server
   * was restarted and re-adopted the session), so the server resynchronises
   * from scratch instead of splicing onto a screen from the old stream.
   */
  epoch: z.string().max(64).optional(),
  cols: z.number().int().min(LIMITS.minCols).max(LIMITS.maxCols).optional(),
  rows: z.number().int().min(LIMITS.minRows).max(LIMITS.maxRows).optional(),
  /**
   * True for a background "just watching" attach (e.g. a fleet-overview
   * card) that should still receive replay and live frames but must not
   * count as a real viewer — omitting this, or `false`, keeps today's
   * behaviour. Without it, every open fleet card would inflate
   * `SessionInfo.attachedClients` and the "N viewer(s)" count an adopted
   * pane's own owner sees, for a client that never actually looked at the
   * session in any way a human would call "attached".
   */
  peek: z.boolean().optional(),
  /**
   * See `ResizeMessage.force`'s doc comment — applies identically to the
   * `cols`/`rows` carried here, which a reconnect resends on every `attach`.
   */
  force: z.boolean().optional(),
});

export const DetachMessage = z.object({
  type: z.literal('detach'),
  sessionId: SessionId,
});

/**
 * Watch one conversation for removal (PA-40 round 3).
 *
 * `ChatPreviewPage` has no session to `attach` to — it reads a finished
 * chat's transcript once, over plain HTTP, and otherwise has no live
 * process to observe. Without this it had no way to learn that the same
 * chat's "Remove from list" was clicked (which never touches a session at
 * all when the record has no `sessionId` left, or touches one this tab
 * never attached to) and stayed open forever showing a chat the sidebar no
 * longer lists. Deliberately not folded into `attach`: that message's whole
 * shape — replay, epoch, buffers — is about a session's output stream, and
 * a plain "tell me if this goes away" has none of that.
 */
export const WatchConversationMessage = z.object({
  type: z.literal('watch_conversation'),
  conversationId: ConversationId,
});

/** Stop watching. Sent on unmount, mirroring `detach`. */
export const UnwatchConversationMessage = z.object({
  type: z.literal('unwatch_conversation'),
  conversationId: ConversationId,
});

export const InputMessage = z.object({
  type: z.literal('input'),
  sessionId: SessionId,
  data: z.string().max(LIMITS.maxInputChars),
});

export const ResizeMessage = z.object({
  type: z.literal('resize'),
  sessionId: SessionId,
  cols: z.number().int().min(LIMITS.minCols).max(LIMITS.maxCols),
  rows: z.number().int().min(LIMITS.minRows).max(LIMITS.maxRows),
  /**
   * Explicit opt-in to resize a pane this client did not start — an adopted
   * tmux pane, shared with whatever real terminal (or other client) is also
   * attached to it. tmux sizes a shared window to its most recently active
   * client, so an unwanted resize here does not stay local: it reaches every
   * other client of that pane, including someone's actual desktop terminal.
   * The server refuses `cols`/`rows` against an adopted session unless this
   * is `true`, rather than trusting every caller to have already decided not
   * to send one — a browser tab's own local re-fit (font metrics settling,
   * a container resize mid-layout, ...) must never reach a pane it does not
   * own. Ignored for a session that is not adopted, where there is nothing
   * to protect and this stays `false`/omitted.
   */
  force: z.boolean().optional(),
});

export const SignalMessage = z.object({
  type: z.literal('signal'),
  sessionId: SessionId,
  signal: AllowedSignal,
});

export const PingMessage = z.object({
  type: z.literal('ping'),
});

// ---- Structured sessions --------------------------------------------------

/**
 * Send a user turn to a structured session.
 *
 * Distinct from `input`: `input` is raw bytes for a PTY, whereas this is a
 * complete conversational turn. A structured session has no keyboard.
 *
 * `text` may be empty when `image` is present — an image-only send is a
 * valid turn. `ClientMessage` is a `z.discriminatedUnion`, which requires a
 * plain object schema per arm, so "text or image, not neither" is validated
 * at the call site (`ws/index.ts`) rather than with a `.refine()` here.
 */
export const PromptMessage = z.object({
  type: z.literal('prompt'),
  sessionId: SessionId,
  text: z.string().max(LIMITS.maxInputChars),
  image: PromptImage.optional(),
  /** PA-136: ids from `POST /api/attachments`, landed into the session's cwd
      when this prompt is handled. */
  attachments: AttachmentIdList.optional(),
});

/** Answer a pending `permission_request`. */
export const PermissionMessage = z.object({
  type: z.literal('permission'),
  sessionId: SessionId,
  requestId: z.string().min(1).max(128),
  decision: PermissionDecision,
  /** Shown to the agent when denying, so it can adjust rather than guess. */
  message: z.string().max(2000).optional(),
  /**
   * The chosen answer, for an `AskUserQuestion` call. Required in practice for
   * that tool's `allow` to mean anything — a bare allow with no answer leaves
   * the SDK executing the tool with nothing to report back, which reads to the
   * agent as a failed call rather than a real answer.
   */
  answer: AskUserQuestionAnswer.optional(),
});

/** Stop the current turn at the next safe point. */
export const InterruptMessage = z.object({
  type: z.literal('interrupt'),
  sessionId: SessionId,
});

/**
 * Switch the model a structured session uses, effective on its next prompt —
 * see `ModelChangedEvent`'s doc comment for why "effective" is not "now".
 */
export const SetModelMessage = z.object({
  type: z.literal('model'),
  sessionId: SessionId,
  model: z.string().min(1).max(200),
});

/**
 * Switch the effort level a structured session's model uses, effective on its
 * next prompt — same caveat as `SetModelMessage`. `null` resets to the
 * model's own default rather than pinning a specific level.
 */
export const SetEffortMessage = z.object({
  type: z.literal('effort'),
  sessionId: SessionId,
  effort: EffortLevel.nullable(),
});

/**
 * Switch the operating mode a structured session uses (e.g. `agy acp`'s
 * `default`, `accept-edits`, `auto`, `plan`) live with no process respawn
 * (PA-184).
 */
export const SetModeMessage = z.object({
  type: z.literal('mode'),
  sessionId: SessionId,
  mode: z.string().min(1).max(64),
});

/**
 * Take a queued prompt out of the queue, or send it regardless.
 *
 * `force` is the deliberate escape hatch: the queue exists to stop two agents
 * sharing a tree, but a human who knows the other run is harmless must be able
 * to say so, and an override they can see beats one they cannot. It is the only
 * way to jump a *tree* — "run next" on a webhook row merely reorders waiters.
 */
export const ResolveQueuedPromptMessage = z.object({
  type: z.literal('queued_prompt'),
  sessionId: SessionId,
  promptId: z.string().min(1).max(128),
  action: z.enum(['cancel', 'force']),
});

/**
 * PA-83 #3/#4: silence the agent's talk-back for the remainder of the
 * current turn, without touching the turn itself — the server-side
 * distinction from `InterruptMessage` above is that this never calls
 * `session.interrupt()`. Sent either by a spoken "skip" command (a
 * `voice-commands.ts` match, live-listen mode) or the composer's dedicated
 * "stop speaking" button, both of which want "I heard enough, stop talking"
 * without also cancelling whatever the agent is still doing.
 */
export const StopSpeechMessage = z.object({
  type: z.literal('stop_speech'),
  sessionId: SessionId,
});

/**
 * Toggle live-listen/talk-back mode for a structured session (PA-20 Phase 2).
 * Off by default and never implied by anything else — the toggle is the only
 * way this turns on, and the server rejects it outright when live-stt is not
 * configured (`RuntimeSettings.liveSttUrl === ''`, editable from Settings)
 * or the session is not structured, the same gating
 * `SetModelMessage`/`SetEffortMessage` apply.
 */
export const VoiceModeMessage = z.object({
  type: z.literal('voice_mode'),
  sessionId: SessionId,
  enabled: z.boolean(),
});

/**
 * Execute a PocketAgent-handled ("local") slash command on the server for a
 * live structured session (PA-232).
 *
 * Distinct from `prompt`: bypasses `PromptQueueService` and never sends a
 * `user_prompt` or starts a model turn — the server resolves it through its
 * local command registry (SDK control call, RPC, or session introspection) and
 * emits `command_output` (or `notice`) on the session's event stream.
 */
export const LocalCommandMessage = z.object({
  type: z.literal('local_command'),
  sessionId: SessionId,
  /** Canonical command name (or alias), without a leading `/`. */
  name: z.string().min(1).max(128),
  /** Trimmed argument text after the command name, or empty string. */
  args: z.string().max(LIMITS.maxInputChars).default(''),
});
export type LocalCommandMessage = z.infer<typeof LocalCommandMessage>;

export const ClientMessage = z.discriminatedUnion('type', [
  AttachMessage,
  DetachMessage,
  WatchConversationMessage,
  UnwatchConversationMessage,
  InputMessage,
  ResizeMessage,
  SignalMessage,
  PingMessage,
  PromptMessage,
  LocalCommandMessage,
  PermissionMessage,
  InterruptMessage,
  StopSpeechMessage,
  ResolveQueuedPromptMessage,
  SetModelMessage,
  SetEffortMessage,
  SetModeMessage,
  VoiceModeMessage,
]);
export type ClientMessage = z.infer<typeof ClientMessage>;

// ---------------------------------------------------------------------------
// Server -> Client
// ---------------------------------------------------------------------------

/**
 * Buffered output delivered in response to `attach`.
 *
 * `truncated` means the requested `afterSeq` had already been evicted from the
 * ring buffer, so `data` is not contiguous with what the client last rendered.
 * The client MUST clear its terminal before writing `data` in that case,
 * otherwise a partial ANSI stream corrupts the screen.
 */
export const ReplayPayload = z.object({
  data: z.string(),
  fromSeq: z.number().int().nonnegative(),
  toSeq: z.number().int().nonnegative(),
  truncated: z.boolean(),
});
export type ReplayPayload = z.infer<typeof ReplayPayload>;

export const AttachedMessage = z.object({
  type: z.literal('attached'),
  session: SessionInfo,
  /** Terminal transport replay. Empty for structured sessions. */
  replay: ReplayPayload,
  /** Structured transport replay. Absent for terminal sessions. */
  agentReplay: AgentReplayPayload.optional(),
  /** Approvals still awaiting an answer, so a reconnecting phone sees them. */
  pendingPermissions: z.array(AgentEvent).optional(),
});

/** One normalized agent event, live. */
export const AgentEventMessage = z.object({
  type: z.literal('agent_event'),
  sessionId: SessionId,
  seq: z.number().int().positive(),
  event: AgentEvent,
});

export const OutputMessage = z.object({
  type: z.literal('output'),
  sessionId: SessionId,
  seq: z.number().int().nonnegative(),
  data: z.string(),
});

export const StatusMessage = z.object({
  type: z.literal('status'),
  sessionId: SessionId,
  status: SessionStatus,
  session: SessionInfo.optional(),
});

export const ExitMessage = z.object({
  type: z.literal('exit'),
  sessionId: SessionId,
  exitCode: z.number().int().nullable(),
  exitSignal: z.number().int().nullable(),
});

export const ErrorCode = z.enum([
  'bad_message',
  'unauthorized',
  'not_found',
  /** Known to the database, but its process belonged to a previous server. */
  'session_ended',
  /**
   * PA-40: a *different* tab/view just explicitly stopped this session
   * (`SessionManager.terminate()`). Deliberately not `not_found` — the
   * record survives and is still resumable, unlike a forgotten session — so
   * a client can tell "this is gone" from "someone just closed the one you
   * were looking at" and react differently if it ever needs to.
   */
  'terminated',
  'not_attached',
  'session_not_running',
  'rate_limited',
  'too_large',
  'internal',
]);
export type ErrorCode = z.infer<typeof ErrorCode>;

export const ErrorMessage = z.object({
  type: z.literal('error'),
  code: ErrorCode,
  message: z.string(),
  sessionId: SessionId.optional(),
});

/**
 * The conversation a `watch_conversation` was watching just got removed from
 * the list (`POST /api/chats/remove`, a project's "Clear finished", or a
 * worktree delete that forgets its chats). Not folded into `ErrorMessage`:
 * that shape's `sessionId` and its whole "attach"-scoped error codes
 * (`not_found`/`terminated`/...) are about a session, and this fires for a
 * conversation that may never have had one attached in this connection at
 * all — a dedicated message keeps the two from being conflated later.
 */
export const ChatRemovedMessage = z.object({
  type: z.literal('chat_removed'),
  conversationId: ConversationId,
});

/** Optional, advisory-only terminal state hints. Never used to auto-approve. */
export const TerminalHintKind = z.enum([
  'working',
  'waiting_for_input',
  'possible_approval_prompt',
  'idle',
]);
export type TerminalHintKind = z.infer<typeof TerminalHintKind>;

export const HintMessage = z.object({
  type: z.literal('hint'),
  sessionId: SessionId,
  hints: z.array(TerminalHintKind),
});

/**
 * The session's grid changed without this client having asked for it.
 *
 * In practice only an adopted session ever sends one. Its size is deliberately
 * not the browser's to choose (`mayResize` in `ws/index.ts`), so the client
 * mirrors the pane's real grid at attach time instead of fitting the viewport
 * — but tmux's `window-size=latest` lets *another* client change that shared
 * window at any moment, and `SessionManager`'s adopted-size reconciliation
 * then follows it by resizing the real PTY. Without this frame that resize is
 * invisible to the browser, which keeps rendering the grid it mirrored on
 * attach: tmux's absolute cursor addressing lands on the wrong cells, its
 * status line settles short of the last row, and the rows below never get
 * cleared. That is the "same prompt duplicated down the screen" corruption,
 * and it persists for the life of the attachment because nothing else
 * re-sends the size.
 *
 * `cols`/`rows` are `nonnegative`, matching `SessionInfo` — see the note there
 * on structured sessions having no character grid.
 */
export const ResizedMessage = z.object({
  type: z.literal('resized'),
  sessionId: SessionId,
  cols: z.number().int().nonnegative(),
  rows: z.number().int().nonnegative(),
});

/**
 * A prompt this client sent is waiting for the working tree to come free.
 *
 * The message is *not* lost and *not* silently dropped — it is persisted and
 * will be delivered when whatever is mid-turn in the same directory finishes.
 * Sent instead of the prompt being handed to the agent, so the composer can
 * say so; without this frame a typed message would simply appear to vanish,
 * which is the one outcome this feature must never produce.
 */
export const PromptQueuedMessage = z.object({
  type: z.literal('prompt_queued'),
  sessionId: SessionId,
  /** Opaque id, echoed back by `cancel_prompt` / `force_prompt`. */
  promptId: z.string(),
  /** 1-based place in line for this working tree. */
  position: z.number().int().positive(),
  /** The directory being waited on, for the "who is blocking me" line. */
  treeRoot: z.string(),
  /** PA-199 (R3-1): true while waiting for the session itself to finish boot re-activation. */
  waitingForResume: z.boolean().optional(),
  /** PA-199 (Round 5 B1 / Round 8 S1): non-null when automatic boot re-activation failed; prompt stays kept for "Continue in chat" or cancel. */
  failedReason: z.string().nullable().optional(),
  /** PA-199 (Round 8 S1): kept prompt text, sent only when `failedReason` is set so "Continue in chat" can hand it into the existing continue-a-finished-chat flow. */
  text: z.string().optional(),
});

/** A queued prompt has been handed to the agent, or taken out of the queue. */
export const PromptReleasedMessage = z.object({
  type: z.literal('prompt_released'),
  sessionId: SessionId,
  promptId: z.string(),
  reason: z.enum(['sent', 'cancelled']),
});

export const PongMessage = z.object({
  type: z.literal('pong'),
});

/** Echoes the new state back, including to every other tab attached to the
 *  same session — the toggle and the persistent "mic is live" indicator must
 *  never disagree across tabs, or read across a reconnect. */
export const VoiceModeChangedMessage = z.object({
  type: z.literal('voice_mode_changed'),
  sessionId: SessionId,
  enabled: z.boolean(),
});

/**
 * One chunk of synthesized speech for the agent's reply (PA-20 Phase 3),
 * sentence-chunked as the reply streams rather than waiting for it to
 * finish — see the PA-20 implementation plan's D5/D6 for why this carries a
 * plain PCM payload from one non-streaming `live-stt` call per sentence,
 * not `live-stt`'s own `stream: true` mode (which multiplexes independently
 * re-encoded files per sentence over one chunked-transfer response — not
 * what this frame carries).
 *
 * Never replayed on reconnect, unlike `agent_event`: stale audio for a reply
 * already finished (or superseded) on screen is not worth resurrecting, so
 * this bypasses `EventBuffer`/`seq` entirely and is pushed the same direct
 * way `resized`/`hint` already are.
 */
export const TtsAudioMessage = z.object({
  type: z.literal('tts_audio'),
  sessionId: SessionId,
  /** Correlates chunks to the reply they belong to, so a chunk already
   *  mid-flight when the turn is interrupted can be told apart from one
   *  belonging to whatever the user says next. */
  turnId: z.string(),
  sentenceSeq: z.number().int().nonnegative(),
  /** Base64 raw PCM16 mono at `sampleRateHz`. Empty on the final `done` chunk. */
  data: z.string(),
  sampleRateHz: z.number().int().positive(),
  /** True on the last chunk for this `turnId` — no more will follow. */
  done: z.boolean(),
});

export const ServerMessage = z.discriminatedUnion('type', [
  AttachedMessage,
  OutputMessage,
  AgentEventMessage,
  StatusMessage,
  ExitMessage,
  ErrorMessage,
  ChatRemovedMessage,
  HintMessage,
  ResizedMessage,
  PromptQueuedMessage,
  PromptReleasedMessage,
  PongMessage,
  VoiceModeChangedMessage,
  TtsAudioMessage,
]);
export type ServerMessage = z.infer<typeof ServerMessage>;

/** Parse an untrusted client frame. Returns null instead of throwing. */
export function parseClientMessage(raw: unknown): ClientMessage | null {
  const result = ClientMessage.safeParse(raw);
  return result.success ? result.data : null;
}
