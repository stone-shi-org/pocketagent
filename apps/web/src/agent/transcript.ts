import {
  cleanCompactionErrorMessage,
  displayNameForLandedPath,
  parseAttachedFileNotes,
  parseNoteContextBlock,
  splitTrailingAttachedImageNotes,
  stripSpokenSummaryInstruction,
} from '@pocketagent/protocol';
import type {
  AgentEvent,
  AgentModeInfo,
  BrowserHelpRequestEvent,
  DocTurnChangedFile,
  EffortLevel,
  ModelInfo,
  NotePromptContext,
  NoteSelectionAnchor,
  PageBlock,
  PageDeltaSource,
  PageWatchSpeaker,
  PermissionRequestEvent,
  PromptAttachment,
  PromptImage,
  RateLimitEvent,
  SlashCommandInfo,
} from '@pocketagent/protocol';

/**
 * A renderable conversation, folded down from the raw event stream.
 *
 * The event stream is append-only and fine-grained (a tool call and its result
 * arrive as two separate events, possibly far apart). The UI wants the opposite:
 * one card per tool call that fills in when the result lands. This reducer owns
 * that join so the components stay dumb.
 */

export interface ToolItem {
  type: 'tool';
  key: string;
  toolUseId: string;
  name: string;
  summary: string;
  filePath: string | null;
  input: Record<string, unknown>;
  /** Filled in when the matching tool_result arrives. */
  result: string | null;
  resultTruncated: boolean;
  isError: boolean;
  /** An image the tool returned for the model to look at (a Pocket Agent's
      `read_file` on a screenshot) — shown so a person sees what it saw. */
  resultImage?: PromptImage;
  /** Set while an approval for this call is outstanding. */
  awaitingApproval: boolean;
  denied: boolean;
}

export interface TextItem {
  type: 'text';
  key: string;
  role: 'assistant' | 'user';
  text: string;
  /** True while deltas are still arriving for this block. */
  streaming: boolean;
  /** Set on a user turn that attached a screenshot. Never set for `assistant`. */
  image?: PromptImage;
  /** PA-136: files the user turn attached. `size`/`mediaType` are known only
      when the event carried metadata (a Pocket Agent), not when the chip was
      read back out of a coding agent's prompt text. */
  files?: PromptFileChip[];
  /** PA-191: visible trailing note/selection context parsed from user prompt text. */
  noteContext?: NotePromptContext;
  /** PA-191: verbatim prompt text including the trailing note-context block so
      expanding the turn header or copying always shows the exact text sent. */
  rawText?: string;
  /** PA-284: planner-only Read-mode selection anchor provenance persisted on `user_prompt`. */
  selectionAnchor?: NoteSelectionAnchor;
}

export interface PromptFileChip {
  name: string;
  path: string;
  size?: number;
  mediaType?: string;
  /** PA-137: what the server read out of a document when it landed (Pocket Agent only). */
  extractedChars?: number;
  truncated?: boolean;
  extractError?: string;
}

/**
 * PA-136: a user turn's text and file chips. A Pocket Agent's event carries the
 * files as metadata beside the text it was typed with. A coding agent's
 * carries them only as `[Attached file saved to: …]` lines in the text,
 * because that text is what the agent was sent and what its own transcript
 * replays. Parsing the lines back out gives one rendering for a live turn, a
 * queued re-send and a reload alike.
 */
export function userPromptView(event: { text: string; attachments?: PromptAttachment[] | undefined }): {
  text: string;
  rawText?: string;
  files: PromptFileChip[];
  noteContext?: NotePromptContext;
} {
  const shown = stripSpokenSummaryInstruction(event.text);
  if (event.attachments && event.attachments.length > 0) {
    const parsedNote = parseNoteContextBlock(shown);
    return {
      text: parsedNote.text,
      ...(parsedNote.noteContext ? { rawText: shown, noteContext: parsedNote.noteContext } : {}),
      files: event.attachments.map((a) => ({ ...a })),
    };
  }
  const parsedFiles = parseAttachedFileNotes(shown);
  // PA-191: on coding-agent prompts with an inline image, `ws/index.ts` appends
  // `[Attached image saved to: …]` after the client's trailing note-context
  // block. Peel any trailing image notes before parsing note context, then keep
  // them in the displayed text (matching non-note inline-image prompts).
  const splitImages = splitTrailingAttachedImageNotes(parsedFiles.text);
  const parsedNote = parseNoteContextBlock(splitImages.text);
  const finalText =
    parsedNote.noteContext && splitImages.imageNotes.length > 0
      ? parsedNote.text
        ? `${parsedNote.text}\n\n${splitImages.imageNotes.join('\n')}`
        : splitImages.imageNotes.join('\n')
      : parsedNote.noteContext
        ? parsedNote.text
        : parsedFiles.text;
  return {
    text: finalText,
    ...(parsedNote.noteContext ? { rawText: parsedFiles.text, noteContext: parsedNote.noteContext } : {}),
    files: parsedFiles.paths.map((p) => ({ name: displayNameForLandedPath(p), path: p })),
  };
}

export interface ThinkingItem {
  type: 'thinking';
  key: string;
  text: string;
  streaming?: boolean;
}

export interface NoticeItem {
  type: 'notice';
  key: string;
  level: 'info' | 'warn' | 'error';
  text: string;
}

export interface TurnItem {
  type: 'turn';
  key: string;
  stopReason: string | null;
  isError: boolean;
  costUsd: number | null;
  durationMs: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  /** PA-122: how much of `inputTokens` came from the provider's prompt
      cache; `null` when it never said (Pocket Agent turns only). */
  cacheReadTokens: number | null;
  /** Epoch ms the turn finished, for a footer to render a local-timezone
      timestamp. `null` for a backend that doesn't set it (see
      `TurnCompleteEvent.completedAt`'s own doc comment). */
  completedAt: number | null;
  /** Follow-up suggestions generated at turn completion. */
  suggestions?: string[];
  /** PA-143: turn identifier when the turn mutated document workspace files. */
  turnId?: string;
  /** PA-143: workspace files modified during this turn. */
  changedFiles?: DocTurnChangedFile[];
  /** PA-143: whether this turn's workspace file changes have been undone. */
  undone?: boolean;
}

/**
 * PA-121: a Pocket Agent chat's older history was summarized to fit the
 * model's context window. Rendered as a divider that expands to the summary:
 * everything above it is still shown, but from here on the model sees the
 * summary in its place.
 */
export interface CompactionItem {
  type: 'compaction';
  key: string;
  summary: string;
  tokensBefore: number;
  tokensAfter: number;
  reason: 'threshold' | 'overflow' | 'manual';
}

/** Output from a slash command that resolved locally, without a model turn. */
export interface CommandOutputItem {
  type: 'command_output';
  key: string;
  text: string;
}

/**
 * PA-215: a Page Watch delta received from a watched browser tab. Rendered as
 * a collapsible "Page changed" card in the transcript.
 */
export interface PageDeltaItem {
  type: 'page_delta';
  key: string;
  source: PageDeltaSource;
  speaker?: PageWatchSpeaker;
  tabId: number;
  url: string;
  title?: string;
  regionLabel?: string;
  capturedAt?: number;
  added: PageBlock[];
  updated: PageBlock[];
  removedKeys: string[];
  text?: string;
}

export type TranscriptItem =
  | TextItem
  | ThinkingItem
  | ToolItem
  | NoticeItem
  | TurnItem
  | CommandOutputItem
  | CompactionItem
  | PageDeltaItem;

export interface ContextUsageState {
  usedTokens: number;
  contextWindow: number;
}

export interface TranscriptState {
  items: TranscriptItem[];
  /** Approvals still awaiting an answer, oldest first. */
  pending: PermissionRequestEvent[];
  /** Distinct files this session has touched, in first-seen order. */
  files: string[];
  model: string | null;
  agentSessionId: string | null;
  /** Working directory reported by the agent on `session_started`, if any. */
  cwd: string | null;
  /** True between a user prompt and the matching turn_complete. */
  busy: boolean;
  totalCostUsd: number;
  /** Slash commands this agent currently supports, for the `/` picker. Empty
      for an agent that never reports any — the composer just has no picker. */
  commands: SlashCommandInfo[];
  /**
   * PA-231: true once this session has emitted at least one `commands_available`
   * event (even an empty list). Distinguishes "live session has not reported its
   * commands yet — safe to show cached commands marked stale" from "live session
   * explicitly reported its current list".
   */
  commandsLive: boolean;
  /** Models this agent can be switched to, for the model picker. Empty for an
      agent that never reports any — the composer just has no picker. */
  models: ModelInfo[];
  /**
   * The effort level the user picked from the composer, or null for "the
   * model's own default". There is no way to read the *actual* starting
   * effort back from the SDK (see `EffortChangedEvent`'s doc comment), so
   * null also covers "never changed it" — the picker shows that as "Default"
   * rather than guessing a specific level.
   */
  effort: EffortLevel | null;
  /** Operating modes this agent advertises (`modes_available`). Empty when unsupported. */
  modes: AgentModeInfo[];
  /** Active operating mode id (`mode_changed`), or null until reported. */
  mode: string | null;
  /** Latest live context-window occupancy (`context_usage`), or null when unreported. */
  contextUsage: ContextUsageState | null;
  /** The latest provider limit refusal for this structured session. */
  rateLimit: RateLimitEvent | null;
  /**
   * PA-178: a Pocket Agent's open requests for a person to operate its
   * browser, oldest first. Cleared by its answer, or by the turn ending (a
   * restart loses a parked turn, and a turn that ended waits for nobody).
   */
  browserHelp: BrowserHelpRequestEvent[];
  /**
   * PA-239: single predicted follow-up prompt emitted after turn completion
   * (`prompt_suggestion`), shown as ghost text in `PromptBox` until typed
   * over, submitted, or superseded by a new turn or conversation reset.
   */
  promptSuggestion: string | null;
}

export function emptyTranscript(): TranscriptState {
  return {
    items: [],
    pending: [],
    files: [],
    model: null,
    agentSessionId: null,
    cwd: null,
    busy: false,
    totalCostUsd: 0,
    effort: null,
    modes: [],
    mode: null,
    contextUsage: null,
    commands: [],
    commandsLive: false,
    models: [],
    rateLimit: null,
    browserHelp: [],
    promptSuggestion: null,
  };
}

/**
 * Fold one event into the transcript, returning a new state.
 *
 * Pure and total: an event that does not apply returns the state unchanged, so
 * replaying the whole buffer reproduces exactly the same view as having been
 * connected the entire time.
 */
export function applyEvent(state: TranscriptState, event: AgentEvent): TranscriptState {
  switch (event.kind) {
    case 'session_started': {
      // Claude Code emits `init` (normalized here to `session_started`) at the
      // start of EVERY prompt turn, reporting the wire model id (e.g.
      // `'claude-opus-5[1m]'`). If `state.model` is already set to an alias that
      // maps to this wire model (e.g. user selected `'opus[1m]'`), preserve
      // the user's alias rather than replacing it with the raw wire id.
      let model = state.model;
      if (event.model) {
        const currentMatchesWire =
          state.model &&
          (state.model === event.model ||
            state.models.some((m) => m.value === state.model && m.resolvedModel === event.model));
        if (!currentMatchesWire) {
          model = event.model;
        }
      }
      return {
        ...state,
        model,
        agentSessionId: event.agentSessionId,
        cwd: event.cwd || state.cwd,
      };
    }

    case 'user_prompt': {
      const view = userPromptView(event);
      return {
        ...state,
        busy: true,
        rateLimit: null,
        promptSuggestion: null,
        items: [
          ...state.items,
          {
            type: 'text',
            key: `u_${event.id}`,
            role: 'user',
            // PA-84: a voice-enabled turn carries `SPOKEN_SUMMARY_INSTRUCTION`
            // appended by the server; the chat shows what the human typed, not
            // the plumbing. Stripped here rather than at render because a
            // `user_prompt` always arrives whole — unlike an assistant reply,
            // there is no partially-streamed state to corrupt — so every
            // consumer (the turn header, "Copy prompt", the fleet preview)
            // gets it right for free.
            text: view.text,
            streaming: false,
            image: event.image,
            ...(view.files.length > 0 ? { files: view.files } : {}),
            ...(view.noteContext ? { noteContext: view.noteContext } : {}),
            ...(view.rawText !== undefined ? { rawText: view.rawText } : {}),
            ...(event.selectionAnchor ? { selectionAnchor: event.selectionAnchor } : {}),
          },
        ],
      };
    }

    case 'text': {
      // A completed block supersedes the streaming preview that preceded it.
      //
      // The two cannot be matched by id: partial deltas are keyed by content
      // block *index*, which restarts at 0 for every assistant message, while
      // the completed block carries the message id. Dropping any outstanding
      // preview is both simpler and correct — a completed block always ends
      // whatever was streaming.
      const item: TextItem = {
        type: 'text',
        key: `t_${event.id}`,
        role: 'assistant',
        text: cleanCompactionErrorMessage(event.text),
        streaming: false,
      };
      return {
        ...state,
        ...(state.promptSuggestion !== null ? { promptSuggestion: null } : {}),
        items: [...dropStreaming(state.items), item],
      };
    }

    case 'text_delta': {
      const key = `stream_${event.id}`;
      const index = state.items.findIndex((i) => i.key === key);
      if (index >= 0) {
        const prev = state.items[index] as TextItem;
        const items = [...state.items];
        items[index] = { ...prev, text: prev.text + event.text };
        return {
          ...state,
          ...(state.promptSuggestion !== null ? { promptSuggestion: null } : {}),
          items,
        };
      }
      return {
        ...state,
        ...(state.promptSuggestion !== null ? { promptSuggestion: null } : {}),
        items: [
          ...state.items,
          { type: 'text', key, role: 'assistant', text: event.text, streaming: true },
        ],
      };
    }

    case 'thinking': {
      const item: ThinkingItem = {
        type: 'thinking',
        key: `k_${event.id}`,
        text: event.text,
        streaming: false,
      };
      return {
        ...state,
        ...(state.promptSuggestion !== null ? { promptSuggestion: null } : {}),
        items: [...dropStreamingThinking(state.items), item],
      };
    }

    case 'thinking_delta': {
      const key = `stream_thinking_${event.id}`;
      const index = state.items.findIndex((i) => i.key === key);
      if (index >= 0) {
        const prev = state.items[index] as ThinkingItem;
        const items = [...state.items];
        items[index] = { ...prev, text: prev.text + event.text };
        return {
          ...state,
          ...(state.promptSuggestion !== null ? { promptSuggestion: null } : {}),
          items,
        };
      }
      return {
        ...state,
        ...(state.promptSuggestion !== null ? { promptSuggestion: null } : {}),
        items: [
          ...state.items,
          { type: 'thinking', key, text: event.text, streaming: true },
        ],
      };
    }

    case 'tool_use': {
      const files = event.filePath && !state.files.includes(event.filePath)
        ? [...state.files, event.filePath]
        : state.files;
      // A repeated id updates the card it already opened rather than adding a
      // second one (and a duplicate React key): Codex's `imageGeneration` is
      // reported with its `tool_use` on completion, since `item/started` is
      // not guaranteed for it.
      const existing = state.items.findIndex((i) => i.type === 'tool' && i.toolUseId === event.id);
      if (existing >= 0) {
        const items = [...state.items];
        items[existing] = {
          ...(items[existing] as ToolItem),
          summary: event.summary,
          filePath: event.filePath,
          input: event.input,
        };
        return { ...state, files, items };
      }
      return {
        ...state,
        ...(state.promptSuggestion !== null ? { promptSuggestion: null } : {}),
        files,
        items: [
          ...state.items,
          {
            type: 'tool',
            key: `x_${event.id}`,
            toolUseId: event.id,
            name: event.name,
            summary: event.summary,
            filePath: event.filePath,
            input: event.input,
            result: null,
            resultTruncated: false,
            isError: false,
            awaitingApproval: false,
            denied: false,
          },
        ],
      };
    }

    case 'tool_result': {
      const index = state.items.findIndex(
        (i) => i.type === 'tool' && i.toolUseId === event.toolUseId,
      );
      if (index < 0) return state;
      const prev = state.items[index] as ToolItem;
      const items = [...state.items];
      items[index] = {
        ...prev,
        result: event.content,
        resultTruncated: event.truncated,
        isError: event.isError,
        awaitingApproval: false,
        ...(event.image ? { resultImage: event.image } : {}),
      };
      return { ...state, items };
    }

    case 'permission_request': {
      // Mark the tool card so it visibly blocks, rather than looking hung.
      const items = state.items.map((i) =>
        i.type === 'tool' && i.result === null && i.name === event.toolName
          ? { ...i, awaitingApproval: true }
          : i,
      );
      return { ...state, items, pending: [...state.pending, event] };
    }

    case 'permission_resolved': {
      const pending = state.pending.filter((p) => p.id !== event.id);
      const items = state.items.map((i) =>
        i.type === 'tool' && i.awaitingApproval
          ? { ...i, awaitingApproval: false, denied: event.decision === 'deny' }
          : i,
      );
      return { ...state, pending, items };
    }

    case 'browser_help_request':
      return state.browserHelp.some((h) => h.id === event.id)
        ? state
        : { ...state, browserHelp: [...state.browserHelp, event] };

    case 'browser_help_resolved':
      return { ...state, browserHelp: state.browserHelp.filter((h) => h.id !== event.id) };

    case 'turn_complete':
      return {
        ...state,
        busy: false,
        browserHelp: [],
        totalCostUsd: state.totalCostUsd + (event.costUsd ?? 0),
        items: [
          // A turn that ends without a completed text block (interrupted, or
          // error) must not leave a half-written preview behind.
          ...dropStreaming(state.items),
          {
            type: 'turn',
            key: `r_${state.items.length}`,
            stopReason: event.stopReason,
            isError: event.isError,
            costUsd: event.costUsd,
            durationMs: event.durationMs,
            inputTokens: event.inputTokens,
            outputTokens: event.outputTokens,
            cacheReadTokens: event.cacheReadTokens ?? null,
            completedAt: event.completedAt ?? null,
            suggestions: event.suggestions,
            ...(event.turnId ? { turnId: event.turnId } : {}),
            ...(event.changedFiles && event.changedFiles.length > 0
              ? { changedFiles: event.changedFiles }
              : {}),
            ...(event.undone ? { undone: event.undone } : {}),
          },
        ],
      };

    case 'turn_suggestions': {
      if (event.suggestions.length === 0) return state;
      let matchIndex = -1;
      for (let i = state.items.length - 1; i >= 0; i--) {
        const item = state.items[i]!;
        if (item.type === 'turn' && item.turnId === event.turnId) {
          matchIndex = i;
          break;
        }
      }
      if (matchIndex === -1) return state;
      const items = state.items.slice();
      const target = items[matchIndex] as TurnItem;
      items[matchIndex] = { ...target, suggestions: event.suggestions };
      return { ...state, items };
    }

    case 'notice':
      return {
        ...state,
        items: [
          ...state.items,
          { type: 'notice', key: `n_${state.items.length}`, level: event.level, text: event.text },
        ],
      };

    case 'rate_limit':
      return { ...state, rateLimit: event };

    case 'context_compaction':
      return {
        ...state,
        items: [
          ...state.items,
          {
            type: 'compaction',
            key: `cc_${event.id}`,
            summary: event.summary,
            tokensBefore: event.tokensBefore,
            tokensAfter: event.tokensAfter,
            reason: event.reason,
          },
        ],
      };

    case 'page_delta':
      return {
        ...state,
        items: [
          ...state.items,
          {
            type: 'page_delta',
            key: `pd_${event.id}`,
            source: event.source,
            ...(event.speaker ? { speaker: event.speaker } : {}),
            tabId: event.tabId,
            url: event.url,
            ...(event.title ? { title: event.title } : {}),
            ...(event.regionLabel ? { regionLabel: event.regionLabel } : {}),
            ...(event.capturedAt !== undefined ? { capturedAt: event.capturedAt } : {}),
            added: event.added,
            updated: event.updated,
            removedKeys: event.removedKeys,
            ...(event.text ? { text: event.text } : {}),
          },
        ],
      };

    // REPLACE semantics, per the SDK's own `commands_changed` doc comment —
    // this is the full current list, not a delta, whether it arrived from
    // that push or from the initial `supportedCommands()` fetch.
    case 'commands_available':
      return { ...state, commands: event.commands, commandsLive: true };

    case 'command_output':
      return {
        ...state,
        items: [...state.items, { type: 'command_output', key: `co_${event.id}`, text: event.text }],
      };

    // REPLACE semantics, matching `commands_available` — the full current
    // list of choices, not a delta.
    case 'models_available':
      return { ...state, models: event.models };

    // Confirms a switch the user made from the composer. See the event's own
    // doc comment: this is the model the *next* prompt uses, not the one
    // already in flight.
    case 'model_changed':
      return { ...state, model: event.model };

    // Same caveat as model_changed: the *next* prompt's effort, not this
    // turn's. Switching models does not itself reset this — the SDK has no
    // way to tell us the new model silently downgraded an unsupported level,
    // so the composer keeps showing what the user last picked.
    case 'effort_changed':
      return { ...state, effort: event.effort };

    case 'modes_available':
      return { ...state, modes: event.modes };

    case 'mode_changed':
      return { ...state, mode: event.mode };

    case 'context_usage':
      return {
        ...state,
        contextUsage: { usedTokens: event.usedTokens, contextWindow: event.contextWindow },
      };

    case 'prompt_suggestion': {
      const suggestion = event.suggestion.trim();
      if (!suggestion) return state;
      return { ...state, promptSuggestion: suggestion };
    }

    // `/clear` and the SDK's other conversation-reset triggers: the whole
    // point is that history is gone, so this rebuilds from empty rather than
    // filtering `items` — but model/commands/effort/modes are session-level facts,
    // not conversation history, and survive. `agentSessionId` moves to the
    // new conversation id, matching what `StructuredSession` now resumes
    // against (see structured-session.ts's own `conversation_reset` handler).
    case 'conversation_reset':
      return {
        ...emptyTranscript(),
        model: state.model,
        agentSessionId: event.newConversationId,
        cwd: state.cwd,
        commands: state.commands,
        commandsLive: state.commandsLive,
        models: state.models,
        effort: state.effort,
        modes: state.modes,
        mode: state.mode,
        rateLimit: state.rateLimit,
        items: [{ type: 'notice', key: `reset_${event.newConversationId}`, level: 'info', text: 'Conversation cleared.' }],
      };

    default:
      return state;
  }
}

/**
 * Matches a requested model string against a backend's catalog of `ModelInfo`
 * entries.
 *
 * Matching precedence:
 * 1. Exact match on `value` (e.g. `'opus[1m]'`, `'sonnet'`, or `'default'`).
 * 2. Match on `resolvedModel`, preferring concrete non-default models over
 *    a `'default'` alias. Claude Agent SDK's `supportedModels()` lists both
 *    `value: 'default'` and `value: 'opus[1m]'` with the exact same
 *    `resolvedModel: 'claude-opus-5[1m]'`. When matching a canonical wire id,
 *    we resolve to the concrete model choice rather than collapsing back to
 *    the `'default'` placeholder.
 * 3. Fall back to any `resolvedModel` match (including `'default'` if no concrete
 *    entry matched).
 */
export function findMatchingModel(models: ModelInfo[], model: string | null): ModelInfo | null {
  if (!model) return null;
  const exact = models.find((m) => m.value === model);
  if (exact) return exact;

  const nonDefault = models.find((m) => m.value !== 'default' && m.resolvedModel === model);
  if (nonDefault) return nonDefault;

  return models.find((m) => m.resolvedModel === model) ?? null;
}

/**
 * Human label for a model id: the curated `displayName` from `models` when
 * the id matches an entry (by `value` or the resolved wire id — see
 * `ModelInfo.resolvedModel`'s doc comment for why both are checked), falling
 * back to the id itself with any leading "claude" vendor prefix stripped.
 * `AgentPage`'s header already says "Claude Code"; repeating "claude" in the
 * model name right next to it is just noise.
 */
export function modelDisplayName(models: ModelInfo[], model: string | null): string | null {
  if (!model) return null;
  const match = findMatchingModel(models, model);
  if (match) return match.displayName;
  return model.replace(/^claude[\s-]+/i, '');
}

/**
 * The `ModelInfo` entry a session is actually on, falling back to the first
 * entry in `models` when nothing is confirmed yet.
 *
 * `model` is only ever set here by a `session_started`/`model_changed` event
 * (see `applyEvent` above), and not every backend's `session_started` carries
 * one — agy's `init` line has no model field at all (`normalizeAgyInit`'s doc
 * comment), so a fresh agy session has `model: null` until the user explicitly
 * switches. Without this fallback the model picker highlighted nothing as
 * current and the title bar showed no model at all, even though the session
 * is really running `models[0]` (agy's own default, first in the list it
 * reports). Every caller that needs "the current model" — the picker's
 * highlighted row, its chip label, the title bar — should go through this
 * rather than re-deriving the fallback ad hoc.
 */
export function resolveCurrentModel(models: ModelInfo[], model: string | null): ModelInfo | null {
  if (model) {
    const match = findMatchingModel(models, model);
    if (match) return match;
  }
  return models[0] ?? null;
}

/** Resolve the active `AgentModeInfo` entry, falling back to the first advertised mode. */
export function resolveCurrentMode(modes: AgentModeInfo[], mode: string | null): AgentModeInfo | null {
  if (mode) {
    const exact = modes.find((m) => m.id === mode);
    if (exact) return exact;
  }
  return modes[0] ?? null;
}

/** Format context-window occupancy for the session header meter (`62% of context`). */
export function formatContextUsage(usage: ContextUsageState): {
  percent: number;
  label: string;
  detail: string;
  level: 'normal' | 'warn' | 'danger';
} {
  const ratio = usage.contextWindow > 0 ? usage.usedTokens / usage.contextWindow : 0;
  const percent = Math.min(100, Math.max(0, Math.round(ratio * 100)));
  const label =
    usage.usedTokens > 0 && percent === 0 ? '<1% of context' : `${percent}% of context`;
  const level = percent >= 90 ? 'danger' : percent >= 75 ? 'warn' : 'normal';
  const detail = `${usage.usedTokens.toLocaleString('en-US')} / ${usage.contextWindow.toLocaleString('en-US')} tokens (${label})`;
  return { percent, label, detail, level };
}

export function applyEvents(state: TranscriptState, events: AgentEvent[]): TranscriptState {
  return events.reduce(applyEvent, state);
}

export function markTurnUndone(state: TranscriptState, turnId: string): TranscriptState {
  return {
    ...state,
    items: state.items.map((item) =>
      item.type === 'turn' && item.turnId === turnId ? { ...item, undone: true } : item,
    ),
  };
}

/**
 * A turn: a user prompt (the node) and everything the agent produced in
 * response, up to the next prompt (the leaves). Purely a rendering grouping —
 * `TranscriptState.items` stays the flat, order-preserving source of truth so
 * the streaming/mutate-by-id logic in `applyEvent` above never has to think
 * about turn boundaries.
 */
export interface TurnNode {
  key: string;
  /** Null only for the leading turn: items that arrived before any prompt
      (e.g. a `notice` from session_started). Nothing sticky renders for it. */
  prompt: TextItem | null;
  leaves: TranscriptItem[];
}

/** Group a flat item list into turns. One `O(n)` pass; see Transcript.tsx for
    why re-running this on every render is cheap enough not to warrant
    maintaining it incrementally inside the reducer instead. */
export function groupIntoTurns(items: TranscriptItem[]): TurnNode[] {
  const turns: TurnNode[] = [];
  let current: TurnNode = { key: 'leading', prompt: null, leaves: [] };
  for (const item of items) {
    if (item.type === 'text' && item.role === 'user') {
      turns.push(current);
      current = { key: item.key, prompt: item, leaves: [] };
    } else {
      current.leaves.push(item);
    }
  }
  turns.push(current);
  return turns.filter((turn) => turn.prompt !== null || turn.leaves.length > 0);
}

/** Remove any in-progress streaming preview. */
function dropStreaming(items: TranscriptItem[]): TranscriptItem[] {
  return items.filter((i) => !('streaming' in i && i.streaming));
}

function dropStreamingThinking(items: TranscriptItem[]): TranscriptItem[] {
  return items.filter((i) => !(i.type === 'thinking' && i.streaming));
}
