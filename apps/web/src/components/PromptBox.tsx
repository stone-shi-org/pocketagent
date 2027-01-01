import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  type MutableRefObject,
} from 'react';
import {
  appendNoteContextToPrompt,
  isNoContextSlashCommand,
  LIMITS,
  type AutocompleteContextLevel,
  type CoderPadStatusSummary,
  type DetectedBrowserQuestion,
  type EffortLevel,
  type ModelInfo,
  type PromptImage,
  type SlashCommandInfo,
  type SlashCommandSource,
  type UploadAttachmentResponse,
} from '@pocketagent/protocol';
import { readImageFile } from '../agent/image-attachment.js';
import { buildWordDictionary, countPersonalWords, extractDictionaryToken } from '../agent/dictionary.js';
import { getLoadedEnglishWords, loadEnglishWords } from '../agent/dictionary-loader.js';
import {
  readWordCompletionEnabled,
  subscribeWordCompletionEnabled,
} from '../agent/word-completion-pref.js';
import {
  fileAttachProblem,
  filesBlockSend,
  filesFromDataTransfer,
  readyAttachmentIds,
  routeAttachment,
  type PendingFile,
} from '../agent/file-attachment.js';
import { buildEffectiveNotePromptContext, type ActiveNoteContext } from '../notes/note-context.js';
import { CoderPadContextChip, PendingFileChips, PendingNoteContextChips } from './FileChips.js';
import { DetectedQuestionChips } from './DetectedQuestionChips.js';
import { resolveCurrentModel } from '../agent/transcript.js';
import { getVoiceDirectSendPref } from '../agent/voice-prefs.js';
import type { RecordedUtterance } from '../audio/capture.js';
import { unlockAudioContext } from '../audio/audio-context.js';
import { AttachButton } from './AttachButton.js';
import { Icon } from './Icon.js';
import { MicButton, type MicButtonHandle } from './MicButton.js';
import { useAudioInputDevices } from '../audio/devices.js';
import { MicPicker } from './MicPicker.js';
import {
  getCachedPromptHistoryItems,
  recordPromptHistoryEntry,
  removePromptHistoryEntry,
  serverScopeFromHistoryKey,
  subscribePromptHistoryCleared,
  syncPromptHistoryScope,
  type PromptHistoryItem,
} from '../agent/prompt-history.js';
import {
  buildCompletionVocabulary,
  buildNgramTable,
  extractBranchNames,
  extractJiraKeys,
  extractNextWord,
  resolveInlineCompletion,
  resolveInlineCompletionKeyAction,
  type InlineCompletion,
  type VocabularySources,
} from '../agent/inline-completion.js';
import {
  getCachedAutocompleteContextLevel,
  getCachedAutocompleteLogText,
  getCachedAutocompleteModelId,
  loadAutocompleteModelId,
  MODEL_COMPLETION_DEBOUNCE_MS,
  ModelCompletionController,
  resolveStillContinuingModelSuffix,
  setCachedAutocompleteContextLevel,
  subscribeAutocompleteContextLevelChanged,
  subscribeAutocompleteModelChanged,
  type PendingModelCompletion,
} from '../agent/prompt-autocomplete.js';
import {
  AutocompleteImpressionTracker,
  getAutocompleteMetricsCollector,
} from '../agent/autocomplete-metrics.js';
import { useHostApi, useHostEndpoint } from '../hosts/HostContext.js';
import { useMediaQuery } from '../hooks/useMediaQuery.js';
import {
  describeDocumentScanError,
  documentScanResultToFiles,
} from '../agent/document-scanner.js';
import {
  describeLiveTextScanError,
  extractLiveTextScanText,
  mergeLiveTextIntoDraft,
} from '../agent/live-text-scanner.js';
import {
  extractNativeDropTexts,
  extractNativeDropUrls,
  mergeNativeDropIntoDraft,
  nativeDropItemsToFiles,
} from '../agent/native-drop.js';
import {
  consumePendingDiffAskAgent,
  nativeBridge,
  subscribeDiffAskAgent,
} from '../native-bridge.js';

export {
  extractNextWord,
  resolveInlineCompletion,
  resolveInlineCompletionKeyAction,
  type InlineCompletion,
};


const WAVE_BAR_PROFILES = [
  0.25, 0.35, 0.45, 0.6, 0.75, 0.85, 0.95, 1.0, 0.95, 0.85, 0.75, 0.6, 0.45, 0.35,
  0.3, 0.4, 0.55, 0.7, 0.85, 0.95, 1.0, 0.9, 0.8, 0.65, 0.5, 0.35, 0.25, 0.2,
];

export function formatElapsed(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}:${s < 10 ? '0' : ''}${s}`;
}

/**
 * Friendlier names for the effort levels the Claude Agent SDK defines.
 * `EffortLevel` itself is a free-form string (other backends use different
 * vocabularies — codex adds `'ultra'`, pi adds `'off'`/`'minimal'` — see the
 * protocol type's own doc comment), so anything not in this table falls back
 * to a plain capitalized rendering in `effortLabel` below rather than
 * guessing a nicer name for a word this composer has never seen.
 */
const KNOWN_EFFORT_LABELS: Partial<Record<EffortLevel, string>> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
  off: 'Off',
};

/** Exported for `ComposerPage`, which shows the same effort picker pre-session. */
export function effortLabel(level: EffortLevel): string {
  return KNOWN_EFFORT_LABELS[level] ?? level.charAt(0).toUpperCase() + level.slice(1);
}

const DRAFT_KEY_PREFIX = 'pocketagent:draft:';
const DRAFT_WRITE_DEBOUNCE_MS = 150;
const EMPTY_HISTORY_ITEMS: readonly PromptHistoryItem[] = [];
const MAX_HEIGHT = 160;

function readDraftFromStorage(storageKey: string): string {
  try {
    return sessionStorage.getItem(storageKey) ?? '';
  } catch {
    return '';
  }
}

function writeDraftToStorage(storageKey: string, value: string): void {
  try {
    if (value) sessionStorage.setItem(storageKey, value);
    else sessionStorage.removeItem(storageKey);
  } catch {
    /* private browsing */
  }
}

function removeDraftFromStorage(storageKey: string): void {
  try {
    sessionStorage.removeItem(storageKey);
  } catch {
    /* private browsing */
  }
}
/** Cap `@mention` file suggestions so a large vault stays compact. */
const MAX_MENTION_RESULTS = 8;

/**
 * Default explanation rendered beneath greyed-out `'terminal-only'` slash
 * commands when the backend did not supply a custom reason (PA-230).
 */
export const DEFAULT_TERMINAL_ONLY_REASON = 'Only in the terminal transport';

/**
 * Default notice shown at the top of the `/` picker when displaying a
 * server-cached command list before a live session's own `commands_available`
 * arrives (PA-231).
 */
export const DEFAULT_STALE_COMMANDS_NOTICE = 'Cached from last session — may change once live';

const SLASH_COMMAND_SOURCE_ORDER: Record<SlashCommandSource, number> = {
  builtin: 0,
  pocketagent: 1,
  custom: 2,
  skill: 3,
  plugin: 4,
  mcp: 5,
};
const UNKNOWN_SOURCE_ORDER = 6;

export function slashCommandSourceLabel(source: SlashCommandSource | undefined): string | null {
  switch (source) {
    case 'builtin':
      return 'built-in';
    case 'pocketagent':
      return 'PocketAgent';
    case 'custom':
      return 'custom';
    case 'skill':
      return 'skill';
    case 'plugin':
      return 'plugin';
    case 'mcp':
      return 'MCP';
    default:
      return null;
  }
}

export function isTerminalOnlySlashCommand(command: SlashCommandInfo): boolean {
  return command.availability === 'terminal-only';
}

export function slashCommandUnavailableReason(command: SlashCommandInfo): string {
  const reason = command.availabilityReason?.trim();
  if (!reason) return DEFAULT_TERMINAL_ONLY_REASON;
  if (/terminal transport/i.test(reason)) return reason;
  return `${DEFAULT_TERMINAL_ONLY_REASON} — ${reason}`;
}

/**
 * Text inserted into the composer when a slash picker row is chosen, or `null`
 * when the row is `'terminal-only'` and picking it must be a no-op (PA-230).
 *
 * PA-234: `/mention` transitions straight into `@` file-mention autocomplete,
 * and agents that invoke skills via `$skill` mentions (Codex) pass
 * `skillPrefix: '$'` so picking a skill row inserts `$<name> `.
 */
export function slashCommandPickText(
  command: SlashCommandInfo,
  opts?: { readonly skillPrefix?: '/' | '$' },
): string | null {
  if (isTerminalOnlySlashCommand(command)) return null;
  if (command.name.toLowerCase() === 'mention') return '@';
  if (command.source === 'skill' && opts?.skillPrefix === '$') {
    return `$${command.name} `;
  }
  return `/${command.name} `;
}

/**
 * Merges a prefill prompt into an existing composer draft without overwriting
 * text the user has already typed (PA-332).
 */
export function mergePrefillDraft(existingDraft: string, rawPrompt: string): string {
  if (existingDraft.trim().length === 0) return rawPrompt;
  if (existingDraft.includes(rawPrompt)) return existingDraft;
  return `${existingDraft.trimEnd()}\n\n${rawPrompt}`;
}

interface Props {
  sessionId: string;
  /**
   * Returns false (or a promise resolving to false) when the socket is down or
   * session resume fails, so the draft (and any attached image/files) is kept
   * rather than cleared. `image` is only ever set for a structured Claude Agent
   * SDK session — see `readImageFile`'s caller here for the only place one gets
   * attached.
   */
  onSend: (text: string, image?: PromptImage, attachments?: string[]) => boolean | Promise<boolean>;
  disabled: boolean;
  /**
   * PA-136: uploads one non-image file (`POST /api/attachments`) and resolves
   * with its id, which `onSend` then carries in `attachments`. Its presence is
   * what turns on files: the picker takes any type and several at once, and
   * paste and drag-and-drop take files too. The caller owns the request, for
   * the same reason `onTranscribeVoice` is a prop — this component never
   * talks to the API itself.
   */
  onUploadFile?: (file: File, signal: AbortSignal) => Promise<UploadAttachmentResponse>;
  /**
   * Shows the attach button (file picker + paste-an-image). Only the Claude
   * Agent SDK backend's `prompt()` actually understands an image content
   * block — `ws/index.ts` rejects one from any other backend outright — so
   * this defaults to hidden rather than showing an affordance that would
   * just error for every other agent and for terminal sessions.
   */
  supportsImageAttachment?: boolean;
  /**
   * PA-122: a line shown under an attached image's preview — the Pocket Agent
   * page uses it to say the selected model cannot read images, before the
   * message is sent rather than after. Sending still goes through: the image
   * is kept in the chat and reaches the model once a vision model is chosen.
   */
  attachmentNote?: string | null;
  /**
   * Shows the push-to-talk mic button (PA-20 Phase 1 / PA-307). Gated on the
   * server having a Voice STT model assigned (`PlannerSettingsDto.voiceSttModelId`,
   * falling back to legacy `RuntimeSettings.liveSttUrl !== ''` on older backends)
   * — unlike `supportsImageAttachment`, this is not backend-specific: any
   * transport can submit a transcribed prompt, since it goes through the same
   * `onSend` a typed message already uses. Requires `onTranscribeVoice` to
   * actually do anything; the two are separate props (rather than inferring one
   * from the other) so a caller that supports voice but has no session yet
   * (nothing to transcribe *into*) can pass neither, the same "undefined means
   * omit the affordance" convention `commands`/`models` already use.
   */
  supportsVoiceInput?: boolean;
  /**
   * Sends one recorded utterance to `POST /api/sessions/:id/voice/transcribe`
   * and resolves with the transcript. `PromptBox` itself never calls the API
   * client directly — same separation `onSend`/`onSetModel` already keep —
   * so the caller (`AgentPage`) owns the actual network call and can decide
   * how to surface a mid-flight auth/connectivity failure consistently with
   * everything else it already handles.
   */
  onTranscribeVoice?: (audio: { data: string; durationMs: number }) => Promise<string>;
  /**
   * Shows the live-listen toggle (PA-20 Phase 2) — the "no button, the app
   * just listens" mode. Unlike `supportsVoiceInput`, this genuinely is
   * structured-only: barge-in needs `interrupt` and talk-back needs
   * `text_delta`, neither of which a terminal session has. Off by default,
   * every session, every time — this mode removes push-to-talk's implicit
   * privacy guarantee (mic can't be listening unless a finger is down), so
   * nothing about it may ever default to on.
   */
  supportsLiveListen?: boolean;
  /**
   * The session's *actual* current live-listen state — mirrors
   * `SessionInfo.voiceModeEnabled`/the `voice_mode_changed` push, not local
   * component state, so two tabs open on the same chat and a page reload
   * never show a stale toggle. `AgentPage` owns starting/stopping the real
   * `LiveListenController` and sending the `voice_mode` WS message; this
   * component only reflects the result, the same read-only relationship
   * `currentModel` already has to the model picker.
   */
  liveListenActive?: boolean;
  /** Flips the toggle. `AgentPage` decides whether to actually honor it
   *  (e.g. a mic-permission denial keeps the toggle off and reports why via
   *  `onVoiceError` below). */
  onSetLiveListen?: (enabled: boolean) => void;
  /** Live RMS energy while listening, for the ticket's one "listening" UI
   *  affordance — an audio-level meter, deliberately not live captions or
   *  word-by-word partials. `undefined`/`0` while not actively capturing. */
  micLevel?: number;
  /** A live-listen-specific failure (mic revoked mid-session, browser
   *  unsupported), reported by `AgentPage` since that's what owns the
   *  actual `LiveListenController` instance and can observe it async —
   *  same naming convention `attachError` uses for a message prop, not a
   *  callback, despite the neighboring `onX` callback props. */
  liveListenError?: string | null;
  /**
   * PA-85: a transient, informational message about what the utterance
   * harness just did — "Ignored — filler only (\"oh\")", "Parked for review
   * — low confidence (0.41)". Rendered distinctly from `liveListenError`,
   * because this is a normal outcome being disclosed rather than a fault: a
   * rejection nobody can see reads as a dead microphone.
   */
  liveListenNotice?: string | null;
  /**
   * PA-85: an utterance the harness parked instead of sending. Appended to
   * whatever is already in the box on every change of `seq`, reusing PA-82's
   * review-before-send affordance rather than inventing a second one.
   *
   * A monotonic-`seq` list rather than one slot, and consumed as a
   * high-water mark: the same borderline utterance said twice is appended
   * twice (the alternative silently swallows a repeat, which is precisely
   * what someone does when they think they were not heard), while a remount
   * re-appends nothing and two parks arriving in one render batch both land.
   */
  reviewText?: { items: { text: string; seq: number }[] } | null;
  /**
   * PA-83 #4: mirrors `TtsPlaybackQueue.isPlaying()` — true while the
   * agent's spoken reply is actually being read aloud. Swaps the
   * "Listening…" indicator for a "Speaking…" one with its own stop control
   * (see `onStopSpeaking`); the two never show at once, since barge-in
   * (speech detected while this is true) silences playback before the
   * endpointer would otherwise report speech.
   */
  isSpeaking?: boolean;
  /** Silences the talk-back only — distinct from `onInterrupt`, which stops
   *  the agent's whole turn. Only meaningful (and only rendered) while
   *  `isSpeaking`. */
  onStopSpeaking?: () => void;
  /**
   * Slash commands this agent currently supports, for the `/` picker.
   * Undefined/empty just means no picker — the box still sends whatever text
   * is typed, so an agent-agnostic caller (e.g. TerminalPage) can omit this
   * entirely rather than pass an empty array on purpose.
   */
  commands?: SlashCommandInfo[];
  /**
   * PA-231: true when `commands` came from the server's last-known cache
   * (finished chat or starting session) rather than a live session's own
   * `commands_available` event. Renders a subtle non-selectable notice at the
   * top of the `/` picker until the live list replaces it.
   */
  commandsStale?: boolean;
  /** Optional custom stale-cache notice text when `commandsStale` is true. */
  commandsStaleNotice?: string;
  /**
   * PA-234: prefix inserted when choosing a `source: 'skill'` row from the `/`
   * picker (`'$'` for Codex `$skill` mentions, `'/'` by default).
   */
  skillMentionPrefix?: '/' | '$';
  /**
   * PA-234: monotonic replacement draft pushed by browser-side local commands
   * such as `/mention [query]` -> `@[query]`. Consumed via a high-water mark
   * so re-renders never re-overwrite user edits.
   */
  replaceDraft?: { text: string; seq: number } | null;
  /**
   * Models this agent can be switched to, for the model picker next to the
   * send button. Undefined/empty hides the picker entirely — same convention
   * as `commands` above, since not every agent backend reports any (only the
   * Claude Agent SDK does today).
   */
  models?: ModelInfo[];
  /** The model this session is currently using, if known yet. */
  currentModel?: string | null;
  /**
   * Switch the session's model. Effective on the *next* prompt sent, not the
   * one already streaming — the picker just fires the request; it does not
   * wait for a round trip before closing.
   */
  onSetModel?: (model: string) => void;
  /**
   * The effort level the user last picked, or null for "the model's own
   * default" — see `TranscriptState.effort`'s doc comment for why there is no
   * third "the model's actual starting level" state to show instead.
   */
  effort?: EffortLevel | null;
  /** Switch effort level. Same next-prompt timing as `onSetModel`. */
  onSetEffort?: (effort: EffortLevel | null) => void;
  /**
   * PA-113: Whether reasoning/thinking is enabled.
   */
  thinking?: boolean;
  /**
   * PA-113: Toggle reasoning/thinking on or off.
   */
  onToggleThinking?: () => void;
  /**
   * True while the agent is generating a turn. Swaps the send button into a
   * stop button (see `onInterrupt`) instead of showing a separate control
   * elsewhere — undefined/false is indistinguishable from "not generating",
   * same optional-prop convention as `models`/`commands` above, so callers
   * that never report this (TerminalPage, ChatPreviewPage) just keep the
   * plain send button.
   */
  busy?: boolean;
  /**
   * PA-239: single predicted follow-up prompt shown as muted ghost text when
   * the composer is empty (`Tab`/`ArrowRight` on desktop, tap-to-fill on touch).
   */
  promptSuggestion?: string | null;
  /** Stops the in-flight turn. Only meaningful (and only rendered) while `busy`. */
  onInterrupt?: () => void;
  /**
   * PA-122: while `busy`, also offer Send — beside Stop, not instead of it —
   * because this surface queues a message sent mid-turn (the Pocket Agent
   * chat delivers it after the current step). Callers whose agent cannot
   * take a message mid-turn leave it off and keep the plain Stop button.
   */
  queueWhileBusy?: boolean;
  /**
   * Scoped prompt history storage key (PA-119).
   * - Planner agent passes `plannerPromptHistoryKey()` (global).
   * - Code agent passes `codePromptHistoryKey(session.cwd)` (per-workspace).
   * When provided, previous commands are loaded from and saved to localStorage.
   */
  historyKey?: string;
  /**
   * PA-142: relative file paths in the attached document workspace for `@path`
   * mention autocomplete in the composer.
   */
  workspaceFiles?: readonly string[];
  /**
   * PA-243: preloaded session/project vocabulary (project files, transcript
   * files & symbols, branches, Jira keys) for zero-network mid-word completion.
   */
  vocabularySources?: Omit<VocabularySources, 'commands'>;
  /**
   * PA-244: truncated last assistant reply in this conversation, sent as
   * context to `POST /api/complete` when an autocomplete model is configured.
   */
  lastAssistantReply?: string | null;
  /**
   * PA-247: server target identifiers (`sessionId`, `chatId`, `projectPath`)
   * forwarded in `rich` autocomplete mode so the server can read project
   * vocabulary and authoritative conversation tail directly.
   */
  autocompleteTarget?: {
    sessionId?: string;
    chatId?: string;
    projectPath?: string;
  };
  /**
   * PA-247: fallback last 2 user prompts of this chat (stripped of attachments
   * and note content) for `rich` autocomplete when the server buffer is empty.
   */
  recentUserPrompts?: readonly string[];
  /**
   * PA-247: fallback file names touched in the last turn (from tool-call
   * inputs only, never raw tool output) for `rich` autocomplete.
   */
  touchedFiles?: readonly string[];
  /**
   * PA-244: optional override for whether an autocomplete model is configured
   * on this host (mainly for deterministic unit tests). When omitted, reads
   * and subscribes to the host's cached `plannerSettings.autocompleteModelId`.
   */
  autocompleteModelEnabled?: boolean;
  /**
   * PA-247: optional override for `autocompleteContextLevel` (mainly for unit
   * tests). When omitted, reads and subscribes to the host's cached setting.
   */
  autocompleteContextLevel?: AutocompleteContextLevel;
  /** PA-244: optional override for the typing-pause debounce (defaults to 300ms). */
  autocompleteDebounceMs?: number;
  /**
   * PA-191 (Notes 4): visible IDE-style current-note and selection context chips.
   * Appended to the outgoing prompt text on send — never hidden, and never
   * enables sending an empty prompt on its own.
   */
  noteContext?: ActiveNoteContext | null;
  onDismissNoteChip?: () => void;
  onDismissSelectionChip?: () => void;
  onRestoreNoteChip?: () => void;
  /**
   * PA-191: invoked once a prompt has actually been accepted/sent (e.g. so
   * `NotesVaultPage` clears one-shot selection context and never silently
   * re-sends an earlier selection on subsequent turns).
   */
  onPromptSent?: () => void;
  /**
   * PA-285: one-shot inline image exported from DiagramInkOverlay or
   * SketchCalloutCard to attach via the PA-136 inline image path (`readImageFile`).
   */
  pendingInlineImage?: PendingInlineImageAttachment | null;
  onConsumePendingInlineImage?: (seq: number) => void;
  /** PA-351: Imperative ref letting chat panes drop annotated Quick Look files into the composer. */
  attachFilesRef?: MutableRefObject<((files: readonly File[]) => void) | null>;
  /** PA-352: False when hosted inside a hidden desktop tab so native drops target only the active chat. */
  active?: boolean;
  /** Live CoderPad.io context summary shown as a read-only chip above the composer. */
  coderpadContext?: CoderPadStatusSummary | null;
  /** Spoken questions detected by the browser extension, shown as one-click chips. */
  detectedQuestions?: readonly DetectedBrowserQuestion[];
  onAnswerDetectedQuestion?: (question: DetectedBrowserQuestion) => void;
  onDismissDetectedQuestion?: (questionId: string) => void;
  /** One-shot auto-send prompt triggered by clicking a detected question chip. */
  pendingQuestionPrompt?: PendingQuestionPrompt | null;
  onConsumePendingQuestionPrompt?: (seq: number) => void;
  /** @internal Test-only initial voice recording state (PA-138). */
  initialVoiceRecording?: boolean;
  /** @internal Test-only initial voice RMS level (PA-138). */
  initialVoiceLevel?: number;
  /** @internal Test-only initial voice transcribing state (PA-138). */
  initialTranscribing?: boolean;
}

export interface PendingInlineImageAttachment {
  seq: number;
  file: File;
  promptHint?: string;
}

export interface PendingQuestionPrompt {
  seq: number;
  questionId: string;
  prompt: string;
  /**
   * `'send'` (default, PA-215/CoderPad): immediately submits the prompt.
   * `'prefill'` (PA-332 Knowledge Studio quick actions): populates the draft and
   * focuses the composer so the human can review or edit before sending.
   */
  mode?: 'send' | 'prefill';
  /**
   * PA-332: Optional routing constraint honored by `VaultChatPanel` so worktree
   * lint prompts open a structured coding-agent session in the lint worktree
   * (`cwd`) instead of a Pocket Agent chat on the main vault.
   */
  targetKind?: 'pocket' | 'coding';
  targetCwd?: string;
}

/**
 * Only matches when `/` starts the *whole* box with no space yet — the
 * common case of typing a command as the first thing in an empty composer.
 * Deliberately not cursor-aware (this is a plain controlled textarea, not a
 * PTY): a `/` typed mid-sentence is just a slash, not a trigger.
 */
const SLASH_TRIGGER = /^\/(\S*)$/;

/** The fragment after the leading `/`, or null when `text` isn't a trigger. */
export function slashFragment(text: string): string | null {
  return SLASH_TRIGGER.exec(text)?.[1] ?? null;
}

function slashMatchRank(command: SlashCommandInfo, needle: string): 0 | 1 | null {
  if (!needle) return 0;
  const nameLower = command.name.toLowerCase();
  if (nameLower.startsWith(needle) || command.aliases.some((a) => a.toLowerCase().startsWith(needle))) {
    return 0;
  }
  if (nameLower.includes(needle) || command.aliases.some((a) => a.toLowerCase().includes(needle))) {
    return 1;
  }
  return null;
}

/**
 * Filter and sort slash commands for the `/` picker (PA-230):
 * - Matching: prefix on name/alias first, then substring.
 * - Availability: runnable commands ahead of `'terminal-only'` entries so the
 *   default Enter target is runnable whenever one exists.
 * - Group order: built-in -> PocketAgent -> custom -> skill -> plugin -> MCP,
 *   alphabetical within each group.
 * - No hard cap by default (the picker scrolls); callers may still pass `max`.
 *
 * Exported pure so the matching and ordering rules are tested without
 * rendering the component — same pattern as `ctrlSequence` in MobileKeyBar.tsx.
 */
export function filterSlashCommands(
  commands: readonly SlashCommandInfo[],
  fragment: string,
  max?: number,
): SlashCommandInfo[] {
  const needle = fragment.toLowerCase();
  const matched: Array<{ command: SlashCommandInfo; matchRank: 0 | 1 }> = [];
  for (const command of commands) {
    const matchRank = slashMatchRank(command, needle);
    if (matchRank !== null) matched.push({ command, matchRank });
  }
  matched.sort((a, b) => {
    if (a.matchRank !== b.matchRank) return a.matchRank - b.matchRank;
    const availA = isTerminalOnlySlashCommand(a.command) ? 1 : 0;
    const availB = isTerminalOnlySlashCommand(b.command) ? 1 : 0;
    if (availA !== availB) return availA - availB;
    const groupA = a.command.source ? SLASH_COMMAND_SOURCE_ORDER[a.command.source] : UNKNOWN_SOURCE_ORDER;
    const groupB = b.command.source ? SLASH_COMMAND_SOURCE_ORDER[b.command.source] : UNKNOWN_SOURCE_ORDER;
    if (groupA !== groupB) return groupA - groupB;
    const lowerCmp = a.command.name.toLowerCase().localeCompare(b.command.name.toLowerCase());
    if (lowerCmp !== 0) return lowerCmp;
    return a.command.name.localeCompare(b.command.name);
  });
  const sorted = matched.map((entry) => entry.command);
  return max === undefined ? sorted : sorted.slice(0, max);
}

const MENTION_TRIGGER = /(?:^|\s)@"?([^\s@"]*)$/;

/** PA-142: trailing `@<fragment>` in the composer, or `null` when not mentioning a file. */
export function mentionFragment(text: string): string | null {
  return MENTION_TRIGGER.exec(text)?.[1] ?? null;
}

/**
 * PA-191: formats a picked `@note` mention for insertion into the prompt box.
 * Paths without whitespace stay bare (`@Projects/Roadmap.md `); Obsidian note
 * names containing spaces are quoted (`@"Meeting Notes/Q4 Plan.md" `) so the
 * path boundary stays unambiguous.
 */
export function formatMentionInsertion(filePath: string): string {
  return /\s/.test(filePath) ? `@"${filePath}" ` : `@${filePath} `;
}

/**
 * PA-191: replaces the trailing `@<fragment>` mention in `composerText` with a
 * formatted workspace file mention. Exported pure so `@note` autocomplete
 * wiring is directly testable.
 */
export function applyMentionPick(composerText: string, filePath: string): string {
  const formatted = formatMentionInsertion(filePath);
  return composerText.replace(/(^|\s)@"?[^\s@"]*$/, (_match, lead: string) => `${lead}${formatted}`);
}

/**
 * PA-191: builds the exact outgoing prompt string handed to `onSend`, combining
 * the user's typed text with any non-dismissed note/selection context chips and
 * enforcing `maxInputChars`. Kept pure so both `PromptBox` and tests exercise
 * the exact same submission rule.
 */
export function composeOutgoingPrompt(
  typedText: string,
  noteContext: ActiveNoteContext | null | undefined,
  maxInputChars = LIMITS.maxInputChars,
  advertisedCommands?: readonly SlashCommandInfo[],
): { outgoing: string; contextApplied: boolean; tooLong: boolean } {
  const effective = buildEffectiveNotePromptContext(noteContext);
  const outgoing = appendNoteContextToPrompt(typedText, effective, advertisedCommands);
  return {
    outgoing,
    contextApplied: outgoing !== typedText,
    tooLong: outgoing.length > maxInputChars,
  };
}

/** PA-142: matches workspace file paths against `@<fragment>`. */
export function filterWorkspaceFiles(
  files: readonly string[],
  fragment: string,
  max = MAX_MENTION_RESULTS,
): string[] {
  const needle = fragment.toLowerCase();
  if (!needle) return files.slice(0, max);
  const starts: string[] = [];
  const contains: string[] = [];
  for (const file of files) {
    const lower = file.toLowerCase();
    const base = lower.slice(lower.lastIndexOf('/') + 1);
    if (lower.startsWith(needle) || base.startsWith(needle)) {
      starts.push(file);
    } else if (lower.includes(needle)) {
      contains.push(file);
    }
  }
  return [...starts, ...contains].slice(0, max);
}

export interface PromptHistoryOption {
  text: string;
  index: number;
}

/**
 * Returns saved prompts newest-first, optionally filtered by a case-insensitive
 * substring query, while preserving each entry's index in the underlying
 * oldest-first `history` array so arrow-key recall stays aligned.
 */
export function filterPromptHistory(
  history: readonly string[],
  query: string,
): PromptHistoryOption[] {
  const needle = query.trim().toLowerCase();
  const result: PromptHistoryOption[] = [];
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const entry = history[i];
    if (entry !== undefined && (!needle || entry.toLowerCase().includes(needle))) {
      result.push({ text: entry, index: i });
    }
  }
  return result;
}

/**
 * Whether an `Enter` keydown in the prompt textarea should submit instead of
 * inserting a newline.
 *
 * Desktop/fine-pointer browsers follow the usual chat convention (`Enter`
 * sends, `Shift+Enter` inserts a newline). Touch devices (`pointer: coarse`,
 * e.g. iPhone/iPad software keyboards) have no modifier `Shift+Enter`, so plain
 * `Enter` inserts a newline and the user taps Send (or uses `Cmd/Ctrl+Enter`
 * when a hardware keyboard is attached).
 */
export function shouldSubmitOnEnter(
  event: { key: string; shiftKey: boolean; metaKey?: boolean; ctrlKey?: boolean },
  coarsePointer: boolean,
): boolean {
  if (event.key !== 'Enter') return false;
  if (event.shiftKey) return false;
  if (coarsePointer) return Boolean(event.metaKey || event.ctrlKey);
  return true;
}

export function resolveActivePromptSuggestion(ctx: {
  promptSuggestion: string | null | undefined;
  text: string;
  suggestionDismissed: boolean;
  disabled: boolean;
  busy: boolean;
  isVoiceRecording: boolean;
  isTranscribing: boolean;
}): string | null {
  if (
    ctx.disabled ||
    ctx.busy ||
    ctx.isVoiceRecording ||
    ctx.isTranscribing ||
    ctx.text !== '' ||
    ctx.suggestionDismissed
  ) {
    return null;
  }
  const trimmed = ctx.promptSuggestion?.trim() ?? '';
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * PA-239: Whether a keydown in the prompt textarea should accept the current
 * ghost-text follow-up suggestion (`Tab` or `ArrowRight` at start when empty).
 */
export function shouldAcceptPromptSuggestion(
  event: {
    key: string;
    shiftKey?: boolean;
    ctrlKey?: boolean;
    metaKey?: boolean;
    altKey?: boolean;
  },
  ctx: {
    text: string;
    activeSuggestion: string | null;
    pickerOpen: boolean;
    mentionOpen: boolean;
    selectionStart?: number | null;
    selectionEnd?: number | null;
  },
): boolean {
  if (!ctx.activeSuggestion || ctx.text !== '' || ctx.pickerOpen || ctx.mentionOpen) {
    return false;
  }
  if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) {
    return false;
  }
  if (event.key === 'Tab') return true;
  if (event.key === 'ArrowRight') {
    return (
      ctx.selectionStart == null ||
      (ctx.selectionStart === 0 && (ctx.selectionEnd ?? 0) === 0)
    );
  }
  return false;
}

/**
 * A plain textarea that composes a prompt and sends it followed by Enter.
 *
 * Composing a paragraph directly in xterm on a phone is miserable: no
 * autocorrect, no cursor dragging, and a stray Enter submits half a thought.
 * The draft survives reconnects — and reloads — via sessionStorage, so a dropped
 * tunnel never costs you the text you just typed.
 */
export function PromptBox({
  sessionId,
  onSend,
  disabled,
  onUploadFile,
  supportsImageAttachment = false,
  attachmentNote = null,
  supportsVoiceInput = false,
  onTranscribeVoice,
  supportsLiveListen = false,
  liveListenActive = false,
  onSetLiveListen,
  micLevel = 0,
  liveListenError = null,
  liveListenNotice = null,
  reviewText = null,
  isSpeaking = false,
  onStopSpeaking,
  commands = [],
  commandsStale = false,
  commandsStaleNotice,
  skillMentionPrefix = '/',
  replaceDraft = null,
  models = [],
  currentModel = null,
  onSetModel,
  effort = null,
  onSetEffort,
  thinking = true,
  onToggleThinking,
  busy = false,
  promptSuggestion = null,
  queueWhileBusy = false,
  onInterrupt,
  historyKey,
  workspaceFiles = [],
  vocabularySources,
  lastAssistantReply = null,
  autocompleteTarget,
  recentUserPrompts,
  touchedFiles,
  autocompleteModelEnabled,
  autocompleteContextLevel,
  autocompleteDebounceMs = MODEL_COMPLETION_DEBOUNCE_MS,
  noteContext = null,
  onDismissNoteChip,
  onDismissSelectionChip,
  onRestoreNoteChip,
  onPromptSent,
  pendingInlineImage = null,
  onConsumePendingInlineImage,
  attachFilesRef,
  active = true,
  coderpadContext = null,
  detectedQuestions,
  onAnswerDetectedQuestion,
  onDismissDetectedQuestion,
  pendingQuestionPrompt = null,
  onConsumePendingQuestionPrompt,
  initialVoiceRecording = false,
  initialVoiceLevel = 0,
  initialTranscribing = false,
}: Props): JSX.Element {
  const hostApi = useHostApi();
  const hostEndpoint = useHostEndpoint();
  const hostId = hostEndpoint.id;

  const key = DRAFT_KEY_PREFIX + sessionId;
  const keyRef = useRef(key);
  keyRef.current = key;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const [draft, setDraft] = useState<{ key: string; text: string }>(() => ({
    key,
    text: readDraftFromStorage(key),
  }));
  // Derive `text` strictly for the active `sessionId` so an in-place
  // `sessionId` change never flashes or persists the previous session's draft
  // under the new session's key.
  const text = draft.key === key ? draft.text : readDraftFromStorage(key);
  const setText = useCallback(
    (next: string | ((prev: string) => string), targetKey: string = keyRef.current): void => {
      setDraft((prev) => {
        if (targetKey !== keyRef.current) return prev;
        const base = prev.key === targetKey ? prev.text : readDraftFromStorage(targetKey);
        const resolved = typeof next === 'function' ? next(base) : next;
        return { key: targetKey, text: resolved };
      });
    },
    [],
  );
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  const sendTokenRef = useRef(0);
  const effectiveDisabled = disabled || sending;
  const ref = useRef<HTMLTextAreaElement>(null);
  const ghostRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // PA-242: history items stored newest-first (matching server response).
  const [historyItems, setHistoryItems] = useState<PromptHistoryItem[]>(() =>
    historyKey ? getCachedPromptHistoryItems(hostId, historyKey) : [],
  );
  // PA-243: n-gram table built from scope history on load and rebuilt cheaply on each send.
  const ngramTable = useMemo(() => buildNgramTable(historyItems), [historyItems]);
  // Stable frecency reference timestamp per history update (zero clock work per keystroke).
  const frecencyNowMs = useMemo(() => {
    void historyItems;
    return Date.now();
  }, [historyItems]);
  // PA-243: mid-word completion vocabulary indexed once when session/project/history sources change.
  const completionVocabulary = useMemo(() => {
    const historyJiraKeys: string[] = [];
    const historyBranches: string[] = [];
    for (const item of historyItems) {
      for (const key of extractJiraKeys(item.text)) historyJiraKeys.push(key);
      for (const branch of extractBranchNames(item.text)) historyBranches.push(branch);
    }
    const mergedProjectFiles =
      vocabularySources?.projectFiles && vocabularySources.projectFiles.length > 0
        ? workspaceFiles.length > 0
          ? [...workspaceFiles, ...vocabularySources.projectFiles]
          : vocabularySources.projectFiles
        : workspaceFiles;
    const mergedJiraKeys =
      vocabularySources?.jiraKeys && vocabularySources.jiraKeys.length > 0
        ? [...vocabularySources.jiraKeys, ...historyJiraKeys]
        : historyJiraKeys;
    const mergedBranches =
      vocabularySources?.branches && vocabularySources.branches.length > 0
        ? [...vocabularySources.branches, ...historyBranches]
        : historyBranches;
    return buildCompletionVocabulary({
      projectFiles: mergedProjectFiles,
      sessionFiles: vocabularySources?.sessionFiles,
      symbols: vocabularySources?.symbols,
      branches: mergedBranches,
      jiraKeys: mergedJiraKeys,
      commands,
    });
  }, [workspaceFiles, vocabularySources, commands, historyItems]);
  // PA-254: English word completion. The word list is a lazily loaded chunk,
  // requested the first time a 3+ letter word is typed with the feature on.
  const wordCompletionOn = useSyncExternalStore(
    subscribeWordCompletionEnabled,
    readWordCompletionEnabled,
    () => true,
  );
  const [englishWords, setEnglishWords] = useState<readonly string[] | null>(() =>
    getLoadedEnglishWords(),
  );
  const wantsEnglishWords = wordCompletionOn && !disabled && extractDictionaryToken(text) !== '';
  useEffect(() => {
    if (!wantsEnglishWords || englishWords !== null) return;
    let live = true;
    loadEnglishWords().then(
      (words) => {
        if (live) setEnglishWords(words);
      },
      () => {
        /* chunk failed to load: no dictionary ghost until the next attempt */
      },
    );
    return () => {
      live = false;
    };
  }, [wantsEnglishWords, englishWords]);
  const wordDictionary = useMemo(
    () =>
      wordCompletionOn && englishWords !== null
        ? buildWordDictionary(englishWords, countPersonalWords(historyItems.map((i) => i.text)))
        : null,
    [wordCompletionOn, englishWords, historyItems],
  );
  const historyEntries = useMemo(
    () => [...historyItems].reverse().map((item) => item.text),
    [historyItems],
  );
  const sentHistoryRef = useRef<string[]>(historyEntries);
  sentHistoryRef.current = historyEntries;
  const historyIndexRef = useRef<number>(-1);
  const draftBeforeHistoryRef = useRef<string>('');
  const [historyPickerOpen, setHistoryPickerOpen] = useState(false);
  const [historyQuery, setHistoryQuery] = useState('');
  const historyPickerRef = useRef<HTMLDivElement>(null);
  const historyBtnRef = useRef<HTMLButtonElement>(null);

  const [isComposing, setIsComposing] = useState(false);
  const [caret, setCaret] = useState<{ start: number; end: number } | null>(null);
  const updateCaret = useCallback((start: number, end: number): void => {
    setCaret((prev) => (prev && prev.start === start && prev.end === end ? prev : { start, end }));
  }, []);
  // Esc dismisses the current inline completion until the text changes.
  const [completionDismissedForText, setCompletionDismissedForText] = useState<string | null>(null);
  const suppressDismissResetRef = useRef(false);

  // PA-244 / PA-247: model-backed continuation state (strictly at most one request in flight).
  const [cachedAutocompleteEnabled, setCachedAutocompleteEnabled] = useState<boolean>(() =>
    autocompleteModelEnabled !== undefined
      ? autocompleteModelEnabled
      : Boolean(getCachedAutocompleteModelId(hostId)),
  );
  const [cachedContextLevel, setCachedContextLevel] = useState<AutocompleteContextLevel>(() =>
    autocompleteContextLevel !== undefined
      ? autocompleteContextLevel
      : getCachedAutocompleteContextLevel(hostId),
  );
  const effectiveAutocompleteEnabled =
    autocompleteModelEnabled !== undefined ? autocompleteModelEnabled : cachedAutocompleteEnabled;
  const effectiveContextLevel: AutocompleteContextLevel =
    autocompleteContextLevel !== undefined ? autocompleteContextLevel : cachedContextLevel;
  const [modelCompletion, setModelCompletion] = useState<PendingModelCompletion | null>(null);
  const modelControllerRef = useRef<ModelCompletionController | null>(null);
  if (modelControllerRef.current === null) {
    modelControllerRef.current = new ModelCompletionController();
  }
  modelControllerRef.current.setLatestText(text);
  const historyItemsRef = useRef(historyItems);
  historyItemsRef.current = historyItems;

  useEffect(() => {
    if (autocompleteModelEnabled !== undefined && autocompleteContextLevel !== undefined) return;
    if (autocompleteModelEnabled === undefined) {
      setCachedAutocompleteEnabled(Boolean(getCachedAutocompleteModelId(hostId)));
    }
    if (autocompleteContextLevel === undefined) {
      setCachedContextLevel(getCachedAutocompleteContextLevel(hostId));
    }
    const unsubscribeModel = subscribeAutocompleteModelChanged((changedHostId, modelId) => {
      if (changedHostId === hostId && autocompleteModelEnabled === undefined) {
        setCachedAutocompleteEnabled(Boolean(modelId));
      }
    });
    const unsubscribeContext = subscribeAutocompleteContextLevelChanged((changedHostId, level) => {
      if (changedHostId === hostId && autocompleteContextLevel === undefined) {
        setCachedContextLevel(level);
      }
    });
    let cancelled = false;
    void loadAutocompleteModelId(hostApi, hostId).then((modelId) => {
      if (!cancelled) {
        if (autocompleteModelEnabled === undefined) {
          setCachedAutocompleteEnabled(Boolean(modelId));
        }
        if (autocompleteContextLevel === undefined) {
          setCachedContextLevel(getCachedAutocompleteContextLevel(hostId));
        }
      }
    });
    return () => {
      cancelled = true;
      unsubscribeModel();
      unsubscribeContext();
    };
  }, [autocompleteModelEnabled, autocompleteContextLevel, hostApi, hostId]);

  useEffect(() => {
    const controller = modelControllerRef.current;
    controller?.resetSession();
    setModelCompletion(null);
    return () => {
      controller?.cancel({ includeWarmup: true });
    };
  }, [sessionId]);

  useEffect(() => {
    const cached = historyKey ? getCachedPromptHistoryItems(hostId, historyKey) : [];
    setHistoryItems(cached);
    historyIndexRef.current = -1;
    draftBeforeHistoryRef.current = '';
    setHistoryPickerOpen(false);
    setHistoryQuery('');
    if (!historyKey) return;
    let cancelled = false;
    void syncPromptHistoryScope(hostApi, hostId, historyKey).then((loaded) => {
      if (!cancelled) {
        setHistoryItems(loaded);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [hostApi, hostId, historyKey]);

  useEffect(() => {
    if (!historyKey) return;
    const expectedScope = serverScopeFromHistoryKey(historyKey);
    return subscribePromptHistoryCleared((clearedHostId, clearedScope) => {
      if (clearedHostId !== hostId) return;
      if (clearedScope === 'all' || (expectedScope !== null && clearedScope === expectedScope)) {
        setHistoryItems([]);
        historyIndexRef.current = -1;
        setHistoryPickerOpen(false);
        setHistoryQuery('');
      }
    });
  }, [hostId, historyKey]);
  // Not persisted to sessionStorage like `text` — an attached image surviving
  // a reload but pointing at nothing the user can see again would be worse
  // than just losing the draft, since there would be no way to tell it was
  // still going to be sent.
  const [attachedImage, setAttachedImage] = useState<PromptImage | null>(null);
  const attachedImageRef = useRef<PromptImage | null>(attachedImage);
  attachedImageRef.current = attachedImage;
  const [attachError, setAttachError] = useState<string | null>(null);
  const lastConsumedInlineImageSeqRef = useRef<number>(0);
  const textRefForPendingImage = useRef(text);
  textRefForPendingImage.current = text;
  const onConsumePendingInlineImageRef = useRef(onConsumePendingInlineImage);
  onConsumePendingInlineImageRef.current = onConsumePendingInlineImage;
  const lastConsumedQuestionSeqRef = useRef<number>(0);
  const onSendForQuestionRef = useRef(onSend);
  onSendForQuestionRef.current = onSend;
  const onPromptSentForQuestionRef = useRef(onPromptSent);
  onPromptSentForQuestionRef.current = onPromptSent;
  const onConsumePendingQuestionPromptRef = useRef(onConsumePendingQuestionPrompt);
  onConsumePendingQuestionPromptRef.current = onConsumePendingQuestionPrompt;
  const noteContextForQuestionRef = useRef(noteContext);
  noteContextForQuestionRef.current = noteContext;
  const commandsForQuestionRef = useRef(commands);
  commandsForQuestionRef.current = commands;

  useEffect(() => {
    if (!pendingQuestionPrompt) return;
    const promptMode = pendingQuestionPrompt.mode ?? 'send';
    if (promptMode !== 'prefill' && disabled) return;
    if (pendingQuestionPrompt.seq === lastConsumedQuestionSeqRef.current) return;
    lastConsumedQuestionSeqRef.current = pendingQuestionPrompt.seq;

    const seq = pendingQuestionPrompt.seq;
    const rawPrompt = pendingQuestionPrompt.prompt;
    onConsumePendingQuestionPromptRef.current?.(seq);
    if (promptMode === 'prefill') {
      setText(mergePrefillDraft(textRefForPendingImage.current, rawPrompt));
      requestAnimationFrame(() => ref.current?.focus());
      return;
    }
    const composed = composeOutgoingPrompt(
      rawPrompt,
      noteContextForQuestionRef.current,
      LIMITS.maxInputChars,
      commandsForQuestionRef.current,
    );
    const sentKey = keyRef.current;
    void Promise.resolve(onSendForQuestionRef.current(composed.outgoing)).then((sent) => {
      if (sent) {
        if (composed.contextApplied) onPromptSentForQuestionRef.current?.();
      } else if (keyRef.current === sentKey && textRefForPendingImage.current.trim() === '') {
        setText(rawPrompt, sentKey);
      }
    });
  }, [pendingQuestionPrompt, disabled, setText]);

  useEffect(() => {
    if (!pendingInlineImage) return;
    if (!supportsImageAttachment) return;
    if (pendingInlineImage.seq === lastConsumedInlineImageSeqRef.current) return;
    lastConsumedInlineImageSeqRef.current = pendingInlineImage.seq;

    const targetKey = keyRef.current;
    let cancelled = false;
    void readImageFile(pendingInlineImage.file)
      .then((img) => {
        if (cancelled) return;
        setAttachedImage(img);
        setAttachError(null);
        if (
          pendingInlineImage.promptHint &&
          keyRef.current === targetKey &&
          textRefForPendingImage.current.trim() === ''
        ) {
          setText(pendingInlineImage.promptHint, targetKey);
        }
        onConsumePendingInlineImageRef.current?.(pendingInlineImage.seq);
        requestAnimationFrame(() => ref.current?.focus());
      })
      .catch((err) => {
        if (cancelled) return;
        setAttachError(err instanceof Error ? err.message : 'Could not attach image.');
        onConsumePendingInlineImageRef.current?.(pendingInlineImage.seq);
      });
    return () => {
      cancelled = true;
    };
  }, [pendingInlineImage, supportsImageAttachment, setText]);
  // PA-136: files, uploaded as soon as they are attached so Send is not a
  // long wait. Not persisted either, for the same reason as the image.
  const [pendingFiles, setPendingFiles] = useState<PendingFile[]>([]);
  const pendingFilesRef = useRef<PendingFile[]>([]);
  pendingFilesRef.current = pendingFiles;
  const uploadControllers = useRef(new Map<string, AbortController>());
  const [dragActive, setDragActive] = useState(false);
  const [scanningDocument, setScanningDocument] = useState(false);
  const [scanningLiveText, setScanningLiveText] = useState(false);
  const supportsFiles = onUploadFile !== undefined;
  const canAttach = supportsImageAttachment || supportsFiles;
  const canScanDocument = canAttach && nativeBridge.capabilities.documentScanner === true;
  const canScanLiveText = nativeBridge.capabilities.liveTextScanner === true;
  const fileBlock = filesBlockSend(pendingFiles);
  const hasAttachment = attachedImage !== null || pendingFiles.length > 0;
  // PA-191: hide pending note-context chips whenever the typed text invokes a
  // control slash command (either in the cross-agent built-in table or a bare
  // invocation of a command advertised by this session) so the UI never shows
  // a chip that `appendNoteContextToPrompt` omits.
  const noteContextSuppressed = isNoContextSlashCommand(text, commands);
  const hasNoteContextUi =
    !noteContextSuppressed &&
    Boolean(
      noteContext &&
        ((noteContext.notePath && (noteContext.includeNotePath || Boolean(onRestoreNoteChip))) ||
          (noteContext.includeSelection && noteContext.selection && noteContext.selection.text.length > 0) ||
          Boolean(noteContext.notebookPage && noteContext.includeNotePath)),
    );
  const hasCoderPadChip = Boolean(coderpadContext?.connected);
  const hasDetectedQuestionsUi = Boolean(
    detectedQuestions &&
      detectedQuestions.length > 0 &&
      onAnswerDetectedQuestion &&
      onDismissDetectedQuestion,
  );
  const hasContextOrQuestionUi = hasNoteContextUi || hasCoderPadChip || hasDetectedQuestionsUi;

  // An upload still running when the composer goes away has nobody to hand
  // its id to.
  useEffect(() => {
    const controllers = uploadControllers.current;
    return () => {
      for (const controller of controllers.values()) controller.abort();
      controllers.clear();
    };
  }, []);
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const [isVoiceRecording, setIsVoiceRecording] = useState(initialVoiceRecording);
  const isVoiceRecordingRef = useRef(initialVoiceRecording);
  isVoiceRecordingRef.current = isVoiceRecording;
  const handleVoiceRecordingChange = useCallback((next: boolean) => {
    if (isVoiceRecordingRef.current !== next) {
      isVoiceRecordingRef.current = next;
      nativeBridge.haptic('light');
    }
    setIsVoiceRecording(next);
  }, []);
  const [voiceLevel, setVoiceLevel] = useState(initialVoiceLevel);
  const [isOverDiscard, setIsOverDiscard] = useState(false);
  const [isTranscribing, setIsTranscribing] = useState(initialTranscribing);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const micButtonRef = useRef<MicButtonHandle>(null);
  const { devices: audioDevices, selectedDeviceId: selectedMicDeviceId, selectDevice: selectAudioDevice } =
    useAudioInputDevices();
  const [micPickerOpen, setMicPickerOpen] = useState(false);

  const currentMicLabel = useMemo(() => {
    if (!selectedMicDeviceId) return 'Default';
    const found = audioDevices.find((d) => d.deviceId === selectedMicDeviceId);
    return found ? found.label : 'Microphone';
  }, [selectedMicDeviceId, audioDevices]);

  /** Highest `reviewText` seq already appended — see the effect below. */
  const consumedReviewSeqRef = useRef(0);
  /** Highest `replaceDraft` seq already applied (PA-234 `/mention`). */
  const consumedReplaceDraftSeqRef = useRef(0);


  /**
   * PA-85: append utterances the harness parked for review.
   *
   * Deliberately does *not* focus the textarea, unlike
   * `handleVoiceRecorded`'s own review path: that one follows a deliberate
   * tap on the mic, whereas this one can fire at any moment in a hands-free
   * session, and popping the on-screen keyboard unasked is exactly the wrong
   * thing to do to someone who is not holding the phone.
   *
   * Two things this cannot do, both learned the hard way. It cannot key off
   * `seq` alone: `AgentPage` never clears `reviewText`, so a remount — a
   * desktop tab switch, or crossing the 900px/`pointer: fine` boundary that
   * swaps the whole shell — would re-run the effect with the same `seq` and
   * append the same utterance twice. And it cannot treat `seq` as a *signal*
   * to append one item: two parks resolving in one React batch collapse into
   * a single effect run carrying only the later `seq`, silently losing the
   * first — the exact failure the counter was supposed to prevent.
   *
   * So `seq` is a **high-water mark**: the effect appends every id above the
   * last one it consumed, and the ref survives re-render while the parked
   * items themselves are held by `AgentPage`. Nothing is lost and nothing is
   * duplicated, which is the whole promise of "parked, not dropped".
   */
  useEffect(() => {
    if (!reviewText) return;
    const pending = reviewText.items.filter((item) => item.seq > consumedReviewSeqRef.current);
    if (pending.length === 0) return;
    consumedReviewSeqRef.current = pending[pending.length - 1]!.seq;
    const incoming = pending
      .map((item) => item.text.trim())
      .filter(Boolean)
      .join(' ');
    if (!incoming) return;
    setText((prev) => (prev.trim() ? `${prev.trim()} ${incoming}` : incoming));
  }, [reviewText]);

  useEffect(() => {
    if (!replaceDraft || replaceDraft.seq <= consumedReplaceDraftSeqRef.current) return;
    consumedReplaceDraftSeqRef.current = replaceDraft.seq;
    setText(replaceDraft.text);
    setDismissed(false);
    setTimeout(() => {
      const el = ref.current;
      if (!el) return;
      el.focus();
      const len = el.value.length;
      el.setSelectionRange(len, len);
    }, 0);
  }, [replaceDraft]);

  useEffect(() => {
    if (!isVoiceRecording) {
      setElapsedSeconds(0);
      return;
    }
    const timer = setInterval(() => {
      setElapsedSeconds((s) => s + 1);
    }, 1000);
    return () => clearInterval(timer);
  }, [isVoiceRecording]);

  const [selected, setSelected] = useState(0);
  const coarsePointer = useMediaQuery('(pointer: coarse)');
  const autocompleteDevice = coarsePointer ? 'phone' : 'desktop';

  // PA-246: per-PromptBox impression tracker wired to the host's async batched collector.
  const metricsCollector = useMemo(
    () => getAutocompleteMetricsCollector(hostId, hostApi),
    [hostApi, hostId],
  );
  const impressionTrackerRef = useRef<AutocompleteImpressionTracker | null>(null);
  const hostIdRef = useRef(hostId);
  hostIdRef.current = hostId;
  useEffect(() => {
    const tracker = new AutocompleteImpressionTracker({
      collector: metricsCollector,
      getIncludeText: () => getCachedAutocompleteLogText(hostIdRef.current),
    });
    impressionTrackerRef.current = tracker;
    metricsCollector.registerTracker(tracker);
    return () => {
      metricsCollector.unregisterTracker(tracker);
      if (impressionTrackerRef.current === tracker) {
        impressionTrackerRef.current = null;
      }
    };
  }, [metricsCollector]);
  // One entry per currently-rendered picker row, so the active one can be
  // scrolled into view on arrow-key navigation — `.slash-picker` scrolls
  // (`max-height` + `overflow-y: auto`) but the browser has no reason to
  // follow a *keyboard* selection change on its own the way it would a
  // mouse click; without this, arrow-down past the visible rows moves
  // `selected` (and the `active` class) right off screen with nothing
  // showing which command Enter would actually pick.
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);
  // Escape hides the picker without touching the text underneath it; typing
  // again (any change at all) un-dismisses it, same as a normal autocomplete.
  const [dismissed, setDismissed] = useState(false);
  // PA-239 / PA-242: Follow-up suggestion stays active across keystrokes while
  // the typed text remains a prefix of it; cleared only on explicit Esc, full
  // accept, or prompt submission.
  const [suggestionDismissed, setSuggestionDismissed] = useState(false);
  useEffect(() => {
    setSuggestionDismissed(false);
    setCompletionDismissedForText(null);
  }, [sessionId, promptSuggestion]);
  // The model picker is an independent toggle (a click, not a text trigger),
  // so it gets its own open flag rather than piggybacking on `dismissed`.
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  // Referenced by the outside-click dismissal below — a click on the chip
  // itself must not count as "outside" (the chip's own onClick already
  // toggles the picker; treating it as outside too would close it and then
  // immediately reopen it, a no-op that looks like the picker is stuck).
  const modelPickerRef = useRef<HTMLDivElement>(null);
  const modelChipRef = useRef<HTMLButtonElement>(null);

  const lastPersistedDraftRef = useRef<{ key: string; text: string }>({
    key,
    text: draft.text,
  });
  const draftWriteTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingDraftWriteRef = useRef<{ key: string; text: string } | null>(null);

  const flushPendingDraftWrite = useCallback((): void => {
    if (draftWriteTimerRef.current !== null) {
      clearTimeout(draftWriteTimerRef.current);
      draftWriteTimerRef.current = null;
    }
    const pending = pendingDraftWriteRef.current;
    if (!pending) return;
    pendingDraftWriteRef.current = null;
    writeDraftToStorage(pending.key, pending.text);
    lastPersistedDraftRef.current = pending;
  }, []);

  useEffect(() => {
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('pagehide', flushPendingDraftWrite);
      return () => {
        window.removeEventListener('pagehide', flushPendingDraftWrite);
        flushPendingDraftWrite();
      };
    }
    return () => {
      flushPendingDraftWrite();
    };
  }, [flushPendingDraftWrite]);

  useEffect(() => {
    if (draft.key !== key) {
      // Flush any debounced write belonging to the previous session before
      // switching to the new session's storage slot.
      if (pendingDraftWriteRef.current && pendingDraftWriteRef.current.key !== key) {
        flushPendingDraftWrite();
      }
      // `sessionId` changed while this PromptBox stayed mounted (e.g. navigating
      // to a newly resumed session before an unmount). Load the new session's
      // own draft and never write the previous session's text under `key`.
      const stored = readDraftFromStorage(key);
      lastPersistedDraftRef.current = { key, text: stored };
      setDraft({ key, text: stored });
      setCaret(null);
      setDismissed(false);
      setCompletionDismissedForText(null);
      setHistoryPickerOpen(false);
      setHistoryQuery('');
      historyIndexRef.current = -1;
      draftBeforeHistoryRef.current = '';
      setAttachedImage(null);
      setPendingFiles([]);
      for (const controller of uploadControllers.current.values()) controller.abort();
      uploadControllers.current.clear();
      setAttachError(null);
      sendingRef.current = false;
      sendTokenRef.current += 1;
      setSending(false);
      return;
    }
    if (
      lastPersistedDraftRef.current.key === key &&
      lastPersistedDraftRef.current.text === draft.text
    ) {
      return;
    }
    pendingDraftWriteRef.current = { key, text: draft.text };
    if (draftWriteTimerRef.current !== null) {
      clearTimeout(draftWriteTimerRef.current);
    }
    draftWriteTimerRef.current = setTimeout(flushPendingDraftWrite, DRAFT_WRITE_DEBOUNCE_MS);
  }, [key, draft.key, draft.text, flushPendingDraftWrite]);

  const fragment = slashFragment(text);
  const filtered = useMemo(
    () => (fragment === null || commands.length === 0 ? [] : filterSlashCommands(commands, fragment)),
    [commands, fragment],
  );
  const pickerOpen = !dismissed && filtered.length > 0;

  const mFrag = mentionFragment(text);
  const filteredMentions = useMemo(
    () => (mFrag === null || workspaceFiles.length === 0 ? [] : filterWorkspaceFiles(workspaceFiles, mFrag)),
    [workspaceFiles, mFrag],
  );
  const mentionOpen = !dismissed && !pickerOpen && filteredMentions.length > 0;
  const activePickerLen = pickerOpen ? filtered.length : mentionOpen ? filteredMentions.length : 0;

  const historyPickerVisible =
    historyPickerOpen &&
    !pickerOpen &&
    !mentionOpen &&
    !disabled &&
    !isVoiceRecording &&
    !isTranscribing &&
    historyEntries.length > 0;

  const caretStart = caret?.start ?? null;
  const caretEnd = caret?.end ?? null;
  const completionDismissed = completionDismissedForText === text;

  const localInlineCompletion = useMemo(
    () =>
      resolveInlineCompletion(
        text,
        caretStart !== null && caretEnd !== null
          ? { selectionStart: caretStart, selectionEnd: caretEnd }
          : null,
        historyItems,
        promptSuggestion,
        {
          busy,
          disabled,
          isComposing,
          pickerOpen,
          mentionOpen,
          historyPickerOpen: historyPickerVisible,
          isVoiceRecording,
          isTranscribing,
          dismissed: completionDismissed,
          suggestionDismissed,
          ngramTable,
          vocabulary: completionVocabulary,
          wordDictionary,
          now: frecencyNowMs,
        },
      ),
    [
      text,
      caretStart,
      caretEnd,
      historyItems,
      promptSuggestion,
      busy,
      disabled,
      isComposing,
      pickerOpen,
      mentionOpen,
      historyPickerVisible,
      isVoiceRecording,
      isTranscribing,
      completionDismissed,
      suggestionDismissed,
      ngramTable,
      completionVocabulary,
      wordDictionary,
      frecencyNowMs,
    ],
  );

  const inlineCompletion = useMemo(() => {
    if (localInlineCompletion !== null) return localInlineCompletion;
    if (modelCompletion === null) return null;
    return resolveInlineCompletion(
      text,
      caretStart !== null && caretEnd !== null
        ? { selectionStart: caretStart, selectionEnd: caretEnd }
        : null,
      EMPTY_HISTORY_ITEMS,
      null,
      {
        busy,
        disabled,
        isComposing,
        pickerOpen,
        mentionOpen,
        historyPickerOpen: historyPickerVisible,
        isVoiceRecording,
        isTranscribing,
        dismissed: completionDismissed,
        suggestionDismissed: true,
        modelCompletion,
      },
    );
  }, [
    localInlineCompletion,
    modelCompletion,
    text,
    caretStart,
    caretEnd,
    busy,
    disabled,
    isComposing,
    pickerOpen,
    mentionOpen,
    historyPickerVisible,
    isVoiceRecording,
    isTranscribing,
    completionDismissed,
  ]);

  // PA-244: debounced async model continuation when phases 1-2 have nothing to show.
  useEffect(() => {
    const controller = modelControllerRef.current!;
    controller.cancel({ includeWarmup: !effectiveAutocompleteEnabled || disabled });

    if (!effectiveAutocompleteEnabled) {
      setModelCompletion((prev) => (prev !== null ? null : prev));
      return;
    }

    // If a phase 1-2 ghost is already showing, never call the model or replace it.
    if (localInlineCompletion !== null) {
      return;
    }

    // Drop any previous model completion that no longer continues `text`.
    const stillValid = resolveStillContinuingModelSuffix(text, modelCompletion);
    if (modelCompletion !== null && stillValid === null) {
      setModelCompletion(null);
    }

    if (
      disabled ||
      isComposing ||
      pickerOpen ||
      mentionOpen ||
      historyPickerVisible ||
      isVoiceRecording ||
      isTranscribing ||
      completionDismissedForText === text
    ) {
      return;
    }

    // Caret must be collapsed at the very end of `text`.
    if (caretStart !== null && caretEnd !== null && (caretStart !== text.length || caretEnd !== text.length)) {
      return;
    }

    // Require at least 2 non-whitespace chars and do not trigger on trailing newline.
    if (text.trim().length < 2 || /[\r\n]$/.test(text)) {
      return;
    }

    // Already displaying a valid model continuation that still matches `text`.
    if (stillValid !== null) {
      return;
    }

    const scope = historyKey ? serverScopeFromHistoryKey(historyKey) : null;
    const recentPrompts =
      scope === null
        ? historyItemsRef.current
            .slice(0, 5)
            .reverse()
            .map((item) => item.text)
        : undefined;

    controller.scheduleCompletion({
      text,
      debounceMs: autocompleteDebounceMs,
      scope,
      ...(autocompleteTarget?.sessionId ? { sessionId: autocompleteTarget.sessionId } : {}),
      ...(autocompleteTarget?.chatId ? { chatId: autocompleteTarget.chatId } : {}),
      ...(autocompleteTarget?.projectPath ? { projectPath: autocompleteTarget.projectPath } : {}),
      recentPrompts,
      lastAssistantReply,
      ...(recentUserPrompts && recentUserPrompts.length > 0 ? { recentUserPrompts } : {}),
      ...(touchedFiles && touchedFiles.length > 0 ? { touchedFiles } : {}),
      device: autocompleteDevice,
      contextLevel: effectiveContextLevel,
      onContextLevel: (level) => setCachedAutocompleteContextLevel(hostIdRef.current, level),
      completePrompt: hostApi.completePrompt,
      onResult: (candidate) => setModelCompletion(candidate),
    });

    return () => {
      controller.cancel();
    };
  }, [
    text,
    caretStart,
    caretEnd,
    localInlineCompletion,
    modelCompletion,
    effectiveAutocompleteEnabled,
    effectiveContextLevel,
    disabled,
    isComposing,
    pickerOpen,
    mentionOpen,
    historyPickerVisible,
    isVoiceRecording,
    isTranscribing,
    completionDismissedForText,
    historyKey,
    autocompleteTarget?.sessionId,
    autocompleteTarget?.chatId,
    autocompleteTarget?.projectPath,
    lastAssistantReply,
    recentUserPrompts,
    touchedFiles,
    autocompleteDevice,
    hostApi,
    autocompleteDebounceMs,
  ]);

  // PA-246 / PA-247: Observe active inline completion transitions (zero network work per keystroke).
  // For `source === 'model'`, trust the authoritative `contextLevel` echoed by the server response
  // (defaulting to `'basic'` when absent) rather than a potentially stale per-tab setting cache.
  const activeMetricContextLevel: AutocompleteContextLevel =
    inlineCompletion?.source === 'model'
      ? (inlineCompletion.contextLevel ?? 'basic')
      : 'basic';
  useEffect(() => {
    impressionTrackerRef.current?.observe({
      text,
      completion: inlineCompletion,
      device: autocompleteDevice,
      contextLevel: activeMetricContextLevel,
    });
  }, [text, inlineCompletion, autocompleteDevice, activeMetricContextLevel]);

  // Grow with content up to MAX_HEIGHT and keep the ghost mirror layer's
  // height, inner width (accounting for scrollbar), and scrollTop in lockstep
  // without forcing `'auto'` collapse reflows on ordinary single-line typing.
  const hasInlineCompletion = inlineCompletion !== null;
  const lastMeasuredKeyRef = useRef<string>(key);
  const lastTextareaTextRef = useRef<string>('');
  const lastTextareaHeightRef = useRef<number | null>(null);
  const lastTextareaOverflowRef = useRef<string>('');
  const baseTextareaHeightRef = useRef<number | null>(null);
  const lastGhostElRef = useRef<HTMLDivElement | null>(null);
  const lastGhostPadRef = useRef<number | null>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (lastMeasuredKeyRef.current !== key) {
      lastMeasuredKeyRef.current = key;
      lastTextareaHeightRef.current = null;
      lastTextareaOverflowRef.current = '';
      lastGhostElRef.current = null;
      lastGhostPadRef.current = null;
    }
    const prevText = lastTextareaTextRef.current;
    lastTextareaTextRef.current = text;
    const isAppend = prevText.length > 0 && text.startsWith(prevText);
    let heightPx = lastTextareaHeightRef.current;
    let overflowY = lastTextareaOverflowRef.current;
    let heightChanged = false;

    const ghost = ghostRef.current;
    if (heightPx === null) {
      if (ghost) ghost.style.height = '0px';
      el.style.height = 'auto';
      const contentHeight = el.scrollHeight;
      heightPx = Math.min(contentHeight, MAX_HEIGHT);
      overflowY = contentHeight > MAX_HEIGHT ? 'auto' : 'hidden';
      if (text.length === 0) {
        baseTextareaHeightRef.current = heightPx;
      }
      el.style.height = `${heightPx}px`;
      el.style.overflowY = overflowY;
      heightChanged = true;
    } else if (isAppend) {
      const contentHeight = el.scrollHeight;
      if (contentHeight > heightPx) {
        const nextHeightPx = Math.min(contentHeight, MAX_HEIGHT);
        const nextOverflow = contentHeight > MAX_HEIGHT ? 'auto' : 'hidden';
        if (nextHeightPx !== heightPx) {
          heightPx = nextHeightPx;
          el.style.height = `${heightPx}px`;
          heightChanged = true;
        }
        if (nextOverflow !== overflowY) {
          overflowY = nextOverflow;
          el.style.overflowY = overflowY;
          heightChanged = true;
        }
      }
    } else {
      const atSingleLine =
        baseTextareaHeightRef.current !== null &&
        heightPx <= baseTextareaHeightRef.current &&
        overflowY === 'hidden';
      if (!atSingleLine || el.scrollHeight > heightPx) {
        if (ghost) ghost.style.height = '0px';
        el.style.height = 'auto';
        const contentHeight = el.scrollHeight;
        const nextHeightPx = Math.min(contentHeight, MAX_HEIGHT);
        const nextOverflow = contentHeight > MAX_HEIGHT ? 'auto' : 'hidden';
        if (text.length === 0) {
          baseTextareaHeightRef.current = nextHeightPx;
        }
        heightChanged = nextHeightPx !== heightPx || nextOverflow !== overflowY;
        heightPx = nextHeightPx;
        overflowY = nextOverflow;
        el.style.height = `${heightPx}px`;
        el.style.overflowY = overflowY;
      }
    }

    lastTextareaHeightRef.current = heightPx;
    lastTextareaOverflowRef.current = overflowY;

    if (ghost) {
      const ghostMounted = ghost !== lastGhostElRef.current;
      if (ghostMounted || heightChanged || ghost.style.height === '0px') {
        ghost.style.height = `${heightPx}px`;
        const padRight = overflowY === 'auto' ? Math.max(0, el.offsetWidth - el.clientWidth) : 0;
        if (ghostMounted || padRight !== lastGhostPadRef.current) {
          ghost.style.paddingRight = `${padRight}px`;
          lastGhostPadRef.current = padRight;
        }
        ghost.scrollTop = el.scrollTop;
        lastGhostElRef.current = ghost;
      } else if (overflowY === 'auto') {
        ghost.scrollTop = el.scrollTop;
      }
    } else {
      lastGhostElRef.current = null;
      lastGhostPadRef.current = null;
    }
  }, [text, hasInlineCompletion, key]);

  // Re-clamp rather than reset to 0 on every keystroke — arrow-key selection
  // survives the list narrowing as long as the index is still in range.
  useEffect(() => {
    setSelected((prev) => Math.min(prev, Math.max(activePickerLen - 1, 0)));
  }, [activePickerLen]);

  // `block: 'nearest'` scrolls the minimum amount needed to bring the row
  // fully into `.slash-picker`'s own scroll area — never yanks the whole
  // page, and does nothing at all once the row is already visible.
  useEffect(() => {
    itemRefs.current.length = activePickerLen;
    itemRefs.current[selected]?.scrollIntoView?.({ block: 'nearest' });
  }, [selected, activePickerLen, pickerOpen, mentionOpen]);

  // Dismiss the model picker on Escape or a click/tap outside it. It used to
  // rely on the chip's own blur for this (a stale comment on the `onMouseDown`
  // handlers below still claims that), but no blur handler ever existed, so
  // the popover stayed open until an option was picked or the chip was
  // clicked again. A document-level listener, not a blur handler, is also
  // what makes Escape work regardless of which element currently has focus
  // (the chip button, a picker row, or nothing) — the textarea's own
  // `onKeyDown` only ever saw Escape while the textarea itself was focused.
  useEffect(() => {
    if (!modelPickerOpen && !historyPickerOpen) return;
    function onKeyDown(event: globalThis.KeyboardEvent): void {
      if (event.key === 'Escape') {
        setModelPickerOpen(false);
        setHistoryPickerOpen(false);
      }
    }
    function onPointerDown(event: PointerEvent): void {
      const target = event.target as Node;
      if (
        modelPickerOpen &&
        !modelPickerRef.current?.contains(target) &&
        !modelChipRef.current?.contains(target)
      ) {
        setModelPickerOpen(false);
      }
      if (
        historyPickerOpen &&
        !historyPickerRef.current?.contains(target) &&
        !historyBtnRef.current?.contains(target)
      ) {
        setHistoryPickerOpen(false);
      }
    }
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onPointerDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', onPointerDown);
    };
  }, [modelPickerOpen, historyPickerOpen]);

  useEffect(() => {
    if (disabled || isVoiceRecording || isTranscribing) {
      setHistoryPickerOpen(false);
    }
  }, [disabled, isVoiceRecording, isTranscribing]);

  /** What `onSend` is handed for the files: ready ids, or nothing. */
  function sendableIds(): string[] | undefined {
    const ids = readyAttachmentIds(pendingFiles);
    return ids.length > 0 ? ids : undefined;
  }

  function clearAttachments(): void {
    setAttachedImage(null);
    setPendingFiles([]);
    uploadControllers.current.clear();
  }

  function recordSentAndClear(
    sentText: string,
    contextApplied: boolean,
    sentKey: string,
  ): void {
    // Cancel any debounced write for this sent key, remove persisted storage,
    // and clear input state first, scoped to the exact session key that
    // originated the send, so a late async completion after resuming into a new
    // session never leaves stale draft text behind.
    if (pendingDraftWriteRef.current?.key === sentKey) {
      if (draftWriteTimerRef.current !== null) {
        clearTimeout(draftWriteTimerRef.current);
        draftWriteTimerRef.current = null;
      }
      pendingDraftWriteRef.current = null;
    }
    if (lastPersistedDraftRef.current.key === sentKey) {
      lastPersistedDraftRef.current = { key: sentKey, text: '' };
    }
    removeDraftFromStorage(sentKey);
    if (mountedRef.current) {
      setDraft((prev) => (prev.key === sentKey ? { key: sentKey, text: '' } : prev));
      if (keyRef.current === sentKey) {
        updateCaret(0, 0);
        setCompletionDismissedForText(null);
        setSuggestionDismissed(true);
        setHistoryPickerOpen(false);
        setHistoryQuery('');
        modelControllerRef.current?.cancel({ includeWarmup: true });
        setModelCompletion(null);
        clearAttachments();
      }
    }
    impressionTrackerRef.current?.recordSend(sentText);
    if (sentText.trim()) {
      const trimmed = sentText.trim();
      if (historyKey) {
        const nextItems = recordPromptHistoryEntry(hostApi, hostId, historyKey, trimmed, {
          onSynced: (updated) => {
            if (mountedRef.current) setHistoryItems(updated);
          },
        });
        if (mountedRef.current) setHistoryItems(nextItems);
      } else if (mountedRef.current) {
        setHistoryItems((prev) => [
          { id: null, text: trimmed, lastUsedAt: Date.now(), useCount: 1 },
          ...prev.filter((item) => item.text !== trimmed),
        ]);
      }
      historyIndexRef.current = -1;
      draftBeforeHistoryRef.current = '';
    }
    // Only consume one-shot note selection when note context was actually
    // attached to the outgoing prompt (e.g. sending `/compact` preserves the
    // user's selection chip for their next real prompt).
    if (contextApplied) {
      onPromptSent?.();
    }
  }

  function send(): void {
    const value = text;
    if (
      sendingRef.current ||
      (value.length === 0 && !hasAttachment) ||
      disabled ||
      value.length > LIMITS.maxInputChars
    ) {
      return;
    }
    if (fileBlock !== null) {
      setAttachError(
        fileBlock === 'uploading'
          ? 'Still uploading — it will be ready to send in a moment.'
          : 'A file failed to upload. Remove it, or attach it again, before sending.',
      );
      return;
    }
    const composed = composeOutgoingPrompt(value, noteContext, LIMITS.maxInputChars, commands);
    if (composed.tooLong) {
      setAttachError(
        `Prompt plus attached note context exceeds the ${LIMITS.maxInputChars.toLocaleString()} character limit. Remove the selection chip or shorten the prompt.`,
      );
      return;
    }
    setAttachError(null);
    void unlockAudioContext();
    const sentKey = key;
    const sent = onSend(composed.outgoing, attachedImage ?? undefined, sendableIds());
    if (typeof sent === 'boolean') {
      if (sent) {
        nativeBridge.haptic('medium');
        recordSentAndClear(value, composed.contextApplied, sentKey);
      }
    } else {
      nativeBridge.haptic('medium');
      const token = ++sendTokenRef.current;
      sendingRef.current = true;
      setSending(true);
      void sent
        .then(
          (ok) => {
            if (ok) recordSentAndClear(value, composed.contextApplied, sentKey);
          },
          () => {
            /* Caller surfaces the send failure; keep draft intact for retry. */
          },
        )
        .finally(() => {
          if (sendTokenRef.current === token) {
            sendingRef.current = false;
            if (mountedRef.current) setSending(false);
          }
        });
    }
  }

  /**
   * Shared by the attach button's picker, paste and drag-and-drop. Each file
   * goes inline (the first supported image, exactly as before PA-136) or is
   * uploaded as a file. One at a time, so "is there already an inline image"
   * is answered by the previous file rather than a stale render.
   */
  async function attachAll(files: readonly File[]): Promise<void> {
    setAttachError(null);
    let hasInlineImage = attachedImage !== null;
    for (const file of files) {
      const route = routeAttachment(file, { hasInlineImage, supportsFiles });
      if (route === null) {
        setAttachError('Only JPEG, PNG, GIF or WebP images can be attached here.');
        continue;
      }
      if (route === 'inline-image') {
        try {
          setAttachedImage(await readImageFile(file));
          hasInlineImage = true;
          continue;
        } catch (err) {
          // An image this browser cannot shrink or decode still has a home
          // when files are supported: it goes up as a file instead.
          if (!supportsFiles) {
            setAttachError(err instanceof Error ? err.message : 'Could not attach that image.');
            continue;
          }
        }
      }
      uploadFile(file);
    }
  }

  function uploadFile(file: File): void {
    if (!onUploadFile) return;
    const problem = fileAttachProblem(file, pendingFilesRef.current.length);
    if (problem) {
      setAttachError(problem);
      return;
    }
    const localId = `f_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const entry: PendingFile = {
      localId,
      name: file.name || 'file',
      size: file.size,
      mediaType: file.type || 'application/octet-stream',
      state: 'uploading',
    };
    pendingFilesRef.current = [...pendingFilesRef.current, entry];
    setPendingFiles(pendingFilesRef.current);
    const controller = new AbortController();
    uploadControllers.current.set(localId, controller);
    const update = (patch: Partial<PendingFile>): void =>
      setPendingFiles((prev) => prev.map((f) => (f.localId === localId ? { ...f, ...patch } : f)));
    onUploadFile(file, controller.signal).then(
      (res) => {
        if (controller.signal.aborted) return;
        uploadControllers.current.delete(localId);
        update({ state: 'ready', attachmentId: res.attachmentId, name: res.name });
      },
      (err: unknown) => {
        if (controller.signal.aborted) return;
        uploadControllers.current.delete(localId);
        const message = err instanceof Error ? err.message : 'Upload failed.';
        update({ state: 'error', error: message });
        setAttachError(`Could not upload “${entry.name}”: ${message}`);
      },
    );
  }

  function removeFile(localId: string): void {
    uploadControllers.current.get(localId)?.abort();
    uploadControllers.current.delete(localId);
    setPendingFiles((prev) => prev.filter((f) => f.localId !== localId));
    setAttachError(null);
  }

  function attach(file: File): void {
    void attachAll([file]);
  }

  const attachAllRef = useRef(attachAll);
  attachAllRef.current = attachAll;
  useEffect(() => {
    if (!attachFilesRef) return;
    attachFilesRef.current = (files: readonly File[]) => {
      void attachAllRef.current(files);
    };
    return () => {
      attachFilesRef.current = null;
    };
  }, [attachFilesRef]);

  // PA-352: Accept native iPad Split-View drag-and-drop (`pocketagent:native-drop`)
  // on the active Chat composer — attaching dropped images/PDFs or inserting
  // dropped URLs/text into the active draft. Strict no-op in regular browsers.
  useEffect(() => {
    if (!active || effectiveDisabled || !nativeBridge.capabilities.nativeDrop) return;
    return nativeBridge.onNativeDrop((detail, event) => {
      if (event.defaultPrevented) return;
      const files = nativeDropItemsToFiles(detail.items);
      const urls = extractNativeDropUrls(detail.items);
      const texts = extractNativeDropTexts(detail.items);

      let handled = false;
      if (files.length > 0 && canAttach) {
        void attachAllRef.current(files);
        handled = true;
      }
      if (urls.length > 0 || texts.length > 0) {
        setText((prev) => mergeNativeDropIntoDraft(prev, { urls, texts }));
        handled = true;
        ref.current?.focus();
      }
      if (handled) {
        event.preventDefault();
      }
    });
  }, [active, effectiveDisabled, canAttach, setText]);

  // PA-362: Pre-fill the composer draft when the user taps "Ask Agent about this line"
  // inside `NativeDiffViewerView` (`pocketagent:native-diff-ask-agent`).
  // Strictly pre-fills the draft and focuses the textarea — NEVER auto-sends.
  useEffect(() => {
    if (!active || !nativeBridge.capabilities.diffViewer) return;
    const applyAskAgent = (promptText: string): void => {
      setText((prev) => mergePrefillDraft(prev, promptText));
      requestAnimationFrame(() => ref.current?.focus());
    };
    const pending = consumePendingDiffAskAgent(sessionId);
    if (pending) {
      applyAskAgent(pending.promptText);
    }
    return subscribeDiffAskAgent((detail) => {
      const expectedKey =
        detail.kind === 'planner' ? `planner_${detail.sessionId}` : detail.sessionId;
      if (sessionId !== detail.sessionId && sessionId !== expectedKey) return;
      const consumed = consumePendingDiffAskAgent(sessionId);
      applyAskAgent((consumed ?? detail).promptText);
    });
  }, [active, sessionId, setText]);

  async function handleScanDocument(): Promise<void> {
    if (!canScanDocument || scanningDocument || disabled || isVoiceRecording || isTranscribing) {
      return;
    }
    setScanningDocument(true);
    try {
      const result = await nativeBridge.openDocumentScanner(
        supportsFiles ? { outputFormat: 'pdf' } : { outputFormat: 'jpeg', maxPages: 1 },
      );
      if (!mountedRef.current) return;
      if (result.status !== 'done') {
        const msg = describeDocumentScanError(result);
        if (msg) setAttachError(msg);
        return;
      }
      const files = documentScanResultToFiles(result);
      if (files.length === 0) {
        setAttachError('Could not read scanned document.');
        return;
      }
      await attachAll(files);
    } finally {
      if (mountedRef.current) setScanningDocument(false);
    }
  }

  async function handleScanLiveText(): Promise<void> {
    if (!canScanLiveText || scanningLiveText || disabled || isVoiceRecording || isTranscribing) {
      return;
    }
    setScanningLiveText(true);
    try {
      const result = await nativeBridge.openLiveTextScanner({ mode: 'all' });
      if (!mountedRef.current) return;
      if (result.status !== 'done') {
        const msg = describeLiveTextScanError(result);
        if (msg) setAttachError(msg);
        return;
      }
      const extracted = extractLiveTextScanText(result);
      if (!extracted) return;
      setAttachError(null);
      setText((prev) => mergeLiveTextIntoDraft(prev, extracted));
      nativeBridge.haptic('success');
      ref.current?.focus();
    } finally {
      if (mountedRef.current) setScanningLiveText(false);
    }
  }

  function onDragOver(event: DragEvent<HTMLDivElement>): void {
    if (!canAttach || disabled || !Array.from(event.dataTransfer.types).includes('Files')) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    if (!dragActive) setDragActive(true);
  }

  function onDragLeave(event: DragEvent<HTMLDivElement>): void {
    // Leaving for one of this element's own children is not leaving.
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    setDragActive(false);
  }

  function onDrop(event: DragEvent<HTMLDivElement>): void {
    if (!canAttach || disabled) return;
    const files = filesFromDataTransfer(event.dataTransfer);
    setDragActive(false);
    if (files.length === 0) return;
    event.preventDefault();
    void attachAll(files);
  }

  /**
   * The mic button's release/finish handler (PA-20, enhanced in PA-82): transcribe,
   * then either insert the text into the prompt box for review (default) or send
   * immediately if the direct-send setting is enabled.
   */
  async function handleVoiceRecorded(utterance: RecordedUtterance): Promise<void> {
    if (!onTranscribeVoice) return;
    setVoiceError(null);
    if (!utterance.audioBase64) {
      setVoiceError("Didn't catch that — speak while the mic is active.");
      return;
    }
    setIsTranscribing(true);
    let transcriptText: string;
    try {
      transcriptText = await onTranscribeVoice({ data: utterance.audioBase64, durationMs: utterance.durationMs });
    } catch (err) {
      setVoiceError(err instanceof Error ? err.message : 'Could not transcribe that recording.');
      return;
    } finally {
      setIsTranscribing(false);
    }
    const trimmed = transcriptText.trim();
    if (!trimmed) {
      setVoiceError("Didn't catch that — try again.");
      return;
    }
    const sentKey = keyRef.current;
    if (getVoiceDirectSendPref()) {
      void unlockAudioContext();
      const currentText = textRefForPendingImage.current;
      const fullText = currentText.trim() ? `${currentText.trim()} ${trimmed}` : trimmed;
      const currentFiles = pendingFilesRef.current;
      if (filesBlockSend(currentFiles) !== null || sendingRef.current) {
        // Never send past a file still uploading/failed or an in-flight send:
        // park the transcript in the box instead, where Send will pick it up.
        setText(fullText, sentKey);
        return;
      }
      const composed = composeOutgoingPrompt(
        fullText,
        noteContextForQuestionRef.current,
        LIMITS.maxInputChars,
        commandsForQuestionRef.current,
      );
      if (composed.tooLong) {
        setAttachError(
          `Prompt plus attached note context exceeds the ${LIMITS.maxInputChars.toLocaleString()} character limit. Remove the selection chip or shorten the prompt.`,
        );
        setText(fullText, sentKey);
        return;
      }
      const readyIds = readyAttachmentIds(currentFiles);
      const sendResult = onSendForQuestionRef.current(
        composed.outgoing,
        attachedImageRef.current ?? undefined,
        readyIds.length > 0 ? readyIds : undefined,
      );
      if (typeof sendResult === 'boolean') {
        if (sendResult) {
          nativeBridge.haptic('medium');
          recordSentAndClear(fullText, composed.contextApplied, sentKey);
        } else {
          setText(fullText, sentKey);
        }
      } else {
        nativeBridge.haptic('medium');
        const token = ++sendTokenRef.current;
        sendingRef.current = true;
        setSending(true);
        let ok = false;
        try {
          ok = await sendResult;
        } catch {
          ok = false;
        } finally {
          if (sendTokenRef.current === token) {
            sendingRef.current = false;
            if (mountedRef.current) setSending(false);
          }
        }
        if (ok) {
          recordSentAndClear(fullText, composed.contextApplied, sentKey);
        } else {
          setText(fullText, sentKey);
        }
      }
    } else {
      setText((prev) => (prev.trim() ? `${prev.trim()} ${trimmed}` : trimmed), sentKey);
      setTimeout(() => {
        ref.current?.focus();
        if (ref.current) {
          const len = ref.current.value.length;
          ref.current.setSelectionRange(len, len);
        }
      }, 50);
    }
  }

  function onPaste(event: ClipboardEvent<HTMLTextAreaElement>): void {
    if (supportsFiles) {
      // PA-136: any file on the clipboard (a copied PDF in Finder, say), not
      // just an image. A plain text paste carries none and is left alone.
      const files = filesFromDataTransfer(event.clipboardData);
      if (files.length === 0) return;
      event.preventDefault();
      void attachAll(files);
      return;
    }
    const item = Array.from(event.clipboardData.items).find((i) => i.type.startsWith('image/'));
    if (!item) return; // an ordinary text paste — let the browser handle it
    const file = item.getAsFile();
    if (!file) return;
    // A pasted image is not also text, so nothing here competes with a normal
    // paste — but prevent it anyway in case the OS also puts a filename or a
    // data URL on the clipboard as a text fallback.
    event.preventDefault();
    attach(file);
  }

  function pick(command: SlashCommandInfo): void {
    const inserted = slashCommandPickText(command, { skillPrefix: skillMentionPrefix });
    if (inserted === null) return;
    if (command.name === 'add' && canAttach) {
      setText('');
      setDismissed(true);
      fileInputRef.current?.click();
      return;
    }
    setText(inserted);
    setDismissed(false);
    ref.current?.focus();
  }

  function pickMention(filePath: string): void {
    setText((prev) => applyMentionPick(prev, filePath));
    setDismissed(false);
    ref.current?.focus();
  }

  function pickModel(model: ModelInfo): void {
    onSetModel?.(model.value);
    setModelPickerOpen(false);
  }

  function pickEffort(level: EffortLevel | null): void {
    onSetEffort?.(level);
    setModelPickerOpen(false);
  }

  /**
   * Inserts a completion suffix (`remainder` or next word) using
   * `execCommand('insertText')` so the browser's native Ctrl+Z undo stack
   * reverses an accept in one step, falling back to controlled state update
   * when `execCommand` is unavailable.
   */
  function insertCompletionChunk(chunk: string, isFullAccept: boolean, isPartial = false): void {
    if (!inlineCompletion || !chunk) return;
    impressionTrackerRef.current?.recordAccept({
      completion: inlineCompletion,
      text,
      acceptedChunk: chunk,
      partial: isPartial,
      device: autocompleteDevice,
      contextLevel: activeMetricContextLevel,
    });
    if (isFullAccept) {
      if (inlineCompletion.source === 'suggestion') {
        setSuggestionDismissed(true);
      }
      setDismissed(true);
    }
    setCompletionDismissedForText(null);
    setModelPickerOpen(false);
    setHistoryPickerOpen(false);
    historyIndexRef.current = -1;

    const el = ref.current;
    if (el) {
      el.focus();
      const len = el.value.length;
      el.setSelectionRange(len, len);
      let inserted = false;
      try {
        if (typeof document !== 'undefined' && typeof document.execCommand === 'function') {
          suppressDismissResetRef.current = isFullAccept;
          inserted = document.execCommand('insertText', false, chunk);
          if (!inserted) suppressDismissResetRef.current = false;
        }
      } catch {
        suppressDismissResetRef.current = false;
        inserted = false;
      }
      if (inserted) {
        // React's onChange fires synchronously during execCommand('insertText');
        // sync caret explicitly in case the browser deferred selection update.
        const nextLen = el.value.length;
        updateCaret(nextLen, nextLen);
        return;
      }
    }

    const nextValue = text + chunk;
    setText(nextValue);
    updateCaret(nextValue.length, nextValue.length);
    setTimeout(() => {
      if (ref.current) {
        ref.current.focus();
        const len = ref.current.value.length;
        ref.current.setSelectionRange(len, len);
      }
    }, 0);
  }

  function toggleHistoryPicker(): void {
    setModelPickerOpen(false);
    setMicPickerOpen(false);
    setHistoryPickerOpen((wasOpen) => {
      const next = !wasOpen;
      if (next) {
        setDismissed(true);
        // Refresh from server on open so prompts sent on another device or tab
        // sharing this scope appear immediately without waiting for a remount.
        if (historyKey) {
          void syncPromptHistoryScope(hostApi, hostId, historyKey).then((loaded) => {
            setHistoryItems(loaded);
          });
        }
        setHistoryQuery('');
      }
      return next;
    });
  }

  function deleteHistoryEntry(option: PromptHistoryOption): void {
    const newestIdx = historyItems.length - 1 - option.index;
    const target = historyItems[newestIdx];
    if (!target) return;
    const next = historyKey
      ? removePromptHistoryEntry(hostApi, hostId, historyKey, target)
      : historyItems.filter((_, idx) => idx !== newestIdx);
    setHistoryItems(next);
    historyIndexRef.current = -1;
    if (next.length === 0) {
      setHistoryPickerOpen(false);
      setHistoryQuery('');
    }
  }

  function pickHistoryEntry(option: PromptHistoryOption): void {
    if (historyIndexRef.current === -1) {
      draftBeforeHistoryRef.current = text;
    }
    historyIndexRef.current = option.index;
    setText(option.text);
    updateCaret(option.text.length, option.text.length);
    setCompletionDismissedForText(null);
    // Keep slash/mention autocomplete closed when recalling an entry like `/compact`.
    setDismissed(true);
    setHistoryPickerOpen(false);
    setHistoryQuery('');
    setTimeout(() => {
      if (ref.current) {
        ref.current.focus();
        const len = ref.current.value.length;
        ref.current.setSelectionRange(len, len);
      }
    }, 0);
  }

  // The model this session is actually on — or, once the list has caught up
  // with `session_started`/`models_available` but no explicit selection has
  // been confirmed yet (agy never reports one in `init` — see
  // `resolveCurrentModel`'s doc comment), the first available choice. Both
  // the chip's own label and the picker's highlighted row read from this, so
  // they never disagree about what "current" means.
  const currentModelInfo = resolveCurrentModel(models, currentModel);
  const currentModelLabel = currentModelInfo?.displayName ?? null;
  const effortLevels = currentModelInfo?.supportsEffort ? currentModelInfo.supportedEffortLevels : [];
  // The slash picker is text-triggered and spans the full width; showing both
  // at once would overlap it, so a `/` in progress wins.
  const modelPickerVisible = modelPickerOpen && !pickerOpen && !mentionOpen && models.length > 0;
  const filteredHistory = useMemo(
    () => (historyPickerOpen ? filterPromptHistory(historyEntries, historyQuery) : []),
    [historyPickerOpen, historyEntries, historyQuery],
  );

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>): void {
    // Guard against IME composition: Enter/Tab during IME conversion must not
    // send prompt or trigger slash command picker selection.
    if (event.nativeEvent.isComposing || event.keyCode === 229) {
      return;
    }

    if (pickerOpen) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        setSelected((i) => (i + 1) % filtered.length);
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        setSelected((i) => (i - 1 + filtered.length) % filtered.length);
        return;
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        const chosen = filtered[selected] ?? filtered[0];
        if (chosen && !isTerminalOnlySlashCommand(chosen)) pick(chosen);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        setDismissed(true);
        return;
      }
    } else if (mentionOpen) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        setSelected((i) => (i + 1) % filteredMentions.length);
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        setSelected((i) => (i - 1 + filteredMentions.length) % filteredMentions.length);
        return;
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        const chosen = filteredMentions[selected] ?? filteredMentions[0];
        if (chosen) pickMention(chosen);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        setDismissed(true);
        return;
      }
    } else {
      const completionAction = resolveInlineCompletionKeyAction(event, {
        text,
        completion: inlineCompletion,
        pickerOpen,
        mentionOpen,
        historyPickerOpen: historyPickerVisible,
        inHistoryRecall: historyIndexRef.current >= 0,
      });
      if (completionAction === 'accept_all' && inlineCompletion) {
        event.preventDefault();
        insertCompletionChunk(inlineCompletion.remainder, true, false);
        return;
      }
      if (completionAction === 'accept_word' && inlineCompletion) {
        event.preventDefault();
        const word = extractNextWord(inlineCompletion.remainder);
        if (word) {
          insertCompletionChunk(word, word === inlineCompletion.remainder, true);
        }
        return;
      }
      if (completionAction === 'dismiss' && inlineCompletion) {
        event.preventDefault();
        impressionTrackerRef.current?.recordDismiss({
          completion: inlineCompletion,
          text,
          device: autocompleteDevice,
          contextLevel: activeMetricContextLevel,
        });
        setCompletionDismissedForText(text);
        if (inlineCompletion.source === 'suggestion') {
          setSuggestionDismissed(true);
        }
        return;
      }
      // Prompt history recall when slash picker is closed
      if (event.key === 'ArrowUp') {
        const isAtStart =
          ref.current === null ||
          (ref.current.selectionStart === 0 && ref.current.selectionEnd === 0);
        const inHistory = historyIndexRef.current !== -1;
        if ((isAtStart || inHistory) && sentHistoryRef.current.length > 0) {
          event.preventDefault();
          if (historyIndexRef.current === -1) {
            draftBeforeHistoryRef.current = text;
            historyIndexRef.current = sentHistoryRef.current.length - 1;
          } else if (historyIndexRef.current > 0) {
            historyIndexRef.current -= 1;
          }
          const recalled = sentHistoryRef.current[historyIndexRef.current];
          if (recalled !== undefined) {
            setText(recalled);
            updateCaret(recalled.length, recalled.length);
            setTimeout(() => {
              if (ref.current) {
                const len = ref.current.value.length;
                ref.current.setSelectionRange(len, len);
              }
            }, 0);
          }
          return;
        }
      }
      if (event.key === 'ArrowDown') {
        if (historyIndexRef.current >= 0) {
          event.preventDefault();
          if (historyIndexRef.current < sentHistoryRef.current.length - 1) {
            historyIndexRef.current += 1;
            const recalled = sentHistoryRef.current[historyIndexRef.current];
            if (recalled !== undefined) {
              setText(recalled);
              updateCaret(recalled.length, recalled.length);
              setTimeout(() => {
                if (ref.current) {
                  const len = ref.current.value.length;
                  ref.current.setSelectionRange(len, len);
                }
              }, 0);
            }
          } else {
            historyIndexRef.current = -1;
            setText(draftBeforeHistoryRef.current);
            updateCaret(
              draftBeforeHistoryRef.current.length,
              draftBeforeHistoryRef.current.length,
            );
            setTimeout(() => {
              if (ref.current) {
                const len = ref.current.value.length;
                ref.current.setSelectionRange(len, len);
              }
            }, 0);
          }
          return;
        }
      }
      if (event.key === 'Escape' && historyIndexRef.current >= 0) {
        event.preventDefault();
        historyIndexRef.current = -1;
        setText(draftBeforeHistoryRef.current);
        return;
      }
    }

    // Model-picker Escape is handled by the document-level listener above —
    // it needs to work regardless of focus, not just while the textarea has
    // it, so it isn't duplicated here.

    // Desktop (`pointer: fine`): Enter sends; Shift+Enter is a newline — matches
    // the usual chat-app default. Touch (`pointer: coarse`): Enter inserts a
    // newline since soft keyboards have no modifier Shift+Enter; Send button or
    // Cmd/Ctrl+Enter sends.
    if (shouldSubmitOnEnter(event, coarsePointer)) {
      event.preventDefault();
      send();
    }
  }

  return (
    <div
      className={`${isVoiceRecording ? 'promptbar recording' : isTranscribing ? 'promptbar transcribing' : 'promptbar'}${dragActive ? ' drag-active' : ''}`}
      onDragOver={canAttach ? onDragOver : undefined}
      onDragLeave={canAttach ? onDragLeave : undefined}
      onDrop={canAttach ? onDrop : undefined}
    >
      {micPickerOpen && (
        <MicPicker
          devices={audioDevices}
          selectedDeviceId={selectedMicDeviceId}
          onSelect={(id) => {
            selectAudioDevice(id);
          }}
          onClose={() => setMicPickerOpen(false)}
        />
      )}
      {historyPickerVisible && (
        <div className="history-picker" role="listbox" aria-label="Recent prompts" ref={historyPickerRef}>
          <div className="history-picker-header">
            <span className="history-picker-title">Recent prompts</span>
            {historyEntries.length > 5 && (
              <input
                type="search"
                className="history-picker-search"
                value={historyQuery}
                onChange={(e) => setHistoryQuery(e.target.value)}
                placeholder="Filter…"
                aria-label="Filter recent prompts"
              />
            )}
          </div>
          {filteredHistory.length === 0 ? (
            <div className="history-picker-empty">No matching prompts</div>
          ) : (
            filteredHistory.map((entry) => {
              const isCurrent = historyIndexRef.current === entry.index && text === entry.text;
              return (
                <div key={`${entry.index}:${entry.text}`} className="history-picker-row">
                  <button
                    type="button"
                    role="option"
                    aria-selected={isCurrent}
                    className={`history-picker-item${isCurrent ? ' active' : ''}`}
                    onMouseDown={(e) => {
                      // Prevent textarea blur on tap; onClick disambiguates touch scroll vs tap.
                      e.preventDefault();
                    }}
                    onClick={() => pickHistoryEntry(entry)}
                  >
                    <span className="history-picker-text">{entry.text}</span>
                  </button>
                  <button
                    type="button"
                    className="history-picker-delete"
                    aria-label="Remove prompt from history"
                    title="Remove from history"
                    onMouseDown={(e) => {
                      e.preventDefault();
                    }}
                    onClick={(e) => {
                      e.stopPropagation();
                      deleteHistoryEntry(entry);
                    }}
                  >
                    <Icon name="close" size={13} />
                  </button>
                </div>
              );
            })
          )}
        </div>
      )}
      {modelPickerVisible && (
        <div className="model-picker" role="listbox" aria-label="Models" ref={modelPickerRef}>
          {models.map((model, idx) => {
            const isCurrent = model.value === currentModelInfo?.value;
            const showGroupHeader = Boolean(model.group && model.group !== models[idx - 1]?.group);
            return (
              <Fragment key={model.value}>
                {showGroupHeader && (
                  <div className="model-picker-divider" role="separator">
                    {model.group}
                  </div>
                )}
                <button
                  type="button"
                  role="option"
                  aria-selected={isCurrent}
                  className={isCurrent ? 'active' : ''}
                  onMouseDown={(e) => {
                    // mousedown (not click) so this fires before the document-level
                    // pointerdown-based outside-click dismissal above resolves —
                    // both see the same press, but picking a row this way and
                    // being dismissed as "outside" would otherwise race.
                    e.preventDefault();
                    pickModel(model);
                  }}
                >
                  <span className="model-row">
                    <span className="model-name-group">
                      <span className="model-name">{model.displayName}</span>
                      {model.imageOnly && <span className="model-kind-badge">Image</span>}
                    </span>
                    {/* The `.active` background alone reads as "hovered" at a
                        glance on a phone, where there is no hover state to
                        contrast it against — a checkmark is the one indicator
                        that survives on a static screenshot too. */}
                    {isCurrent && <Icon name="check" size={14} />}
                  </span>
                  {model.description && <span className="model-desc">{model.description}</span>}
                </button>
              </Fragment>
            );
          })}
          {effortLevels.length > 0 && (
            <>
              <div className="model-picker-divider" role="separator">
                Effort
              </div>
              <button
                type="button"
                role="option"
                aria-selected={effort === null}
                className={effort === null ? 'active' : ''}
                onMouseDown={(e) => {
                  e.preventDefault();
                  pickEffort(null);
                }}
              >
                <span className="model-name">Default</span>
              </button>
              {effortLevels.map((level) => (
                <button
                  key={level}
                  type="button"
                  role="option"
                  aria-selected={effort === level}
                  className={effort === level ? 'active' : ''}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    pickEffort(level);
                  }}
                >
                  <span className="model-name">{effortLabel(level)}</span>
                </button>
              ))}
            </>
          )}
        </div>
      )}
      {pickerOpen && (
        <div
          className={commandsStale ? 'slash-picker slash-picker--stale' : 'slash-picker'}
          role="listbox"
          aria-label="Slash commands"
          data-stale={commandsStale ? 'true' : undefined}
        >
          {commandsStale && (
            <div className="slash-picker-stale" role="presentation">
              {commandsStaleNotice ?? DEFAULT_STALE_COMMANDS_NOTICE}
            </div>
          )}
          {filtered.map((command, index) => {
            const isTerminalOnly = isTerminalOnlySlashCommand(command);
            const sourceLabel = slashCommandSourceLabel(command.source);
            const rowClasses = [
              index === selected ? 'active' : '',
              isTerminalOnly ? 'terminal-only' : '',
            ]
              .filter(Boolean)
              .join(' ');
            return (
              <button
                key={`${command.name}:${command.source ?? ''}`}
                ref={(el) => {
                  itemRefs.current[index] = el;
                }}
                type="button"
                role="option"
                aria-selected={index === selected && !isTerminalOnly}
                aria-disabled={isTerminalOnly || undefined}
                className={rowClasses}
                onMouseDown={(e) => {
                  // mousedown (not click) so this fires before the textarea's own
                  // blur, otherwise the picker vanishes before the tap registers.
                  e.preventDefault();
                  if (!isTerminalOnly) pick(command);
                }}
              >
                <span className="cmd-header">
                  <span className="cmd-name">
                    /{command.name}
                    {command.argumentHint && <span className="cmd-hint">{command.argumentHint}</span>}
                  </span>
                  {sourceLabel && (
                    <span className={`cmd-source cmd-source-${command.source}`}>{sourceLabel}</span>
                  )}
                </span>
                {command.description && <span className="cmd-desc">{command.description}</span>}
                {isTerminalOnly && (
                  <span className="cmd-unavailable">{slashCommandUnavailableReason(command)}</span>
                )}
              </button>
            );
          })}
        </div>
      )}
      {mentionOpen && (
        <div className="slash-picker mention-picker" role="listbox" aria-label="Workspace files">
          {filteredMentions.map((filePath, index) => (
            <button
              key={filePath}
              ref={(el) => {
                itemRefs.current[index] = el;
              }}
              type="button"
              role="option"
              aria-selected={index === selected}
              className={index === selected ? 'active' : ''}
              onMouseDown={(e) => {
                e.preventDefault();
                pickMention(filePath);
              }}
            >
              <span className="cmd-name">@{filePath}</span>
            </button>
          ))}
        </div>
      )}
      {!pickerOpen && !mentionOpen && !isVoiceRecording && (hasAttachment || hasContextOrQuestionUi || attachError || voiceError || liveListenError) && (
        // One stack above the bar, so detected questions, note/CoderPad context
        // chips, file chips and an image preview (or an error) sit one above the
        // other instead of on top of each other.
        <div className="attach-stack">
          {hasDetectedQuestionsUi && detectedQuestions && onAnswerDetectedQuestion && onDismissDetectedQuestion && (
            <DetectedQuestionChips
              questions={detectedQuestions}
              coderpad={coderpadContext}
              hasOpenNote={Boolean(noteContext?.notePath && noteContext.includeNotePath)}
              variant="inline"
              onAnswer={onAnswerDetectedQuestion}
              onDismiss={onDismissDetectedQuestion}
            />
          )}
          {(hasNoteContextUi || hasCoderPadChip) && (
            <div className="composer-context-chips-row">
              {noteContext && hasNoteContextUi && (
                <PendingNoteContextChips
                  context={noteContext}
                  onDismissNote={onDismissNoteChip}
                  onDismissSelection={onDismissSelectionChip}
                  onRestoreNote={onRestoreNoteChip}
                />
              )}
              {hasCoderPadChip && coderpadContext && (
                <CoderPadContextChip coderpad={coderpadContext} />
              )}
            </div>
          )}
          {pendingFiles.length > 0 && <PendingFileChips files={pendingFiles} onRemove={removeFile} />}
          {(attachedImage || attachError || voiceError || liveListenError) && (
            <div className="attach-preview">
              {attachedImage ? (
                <>
                  <img
                    src={`data:${attachedImage.mediaType};base64,${attachedImage.data}`}
                    alt="Attached"
                  />
                  <button
                    type="button"
                    className="attach-remove"
                    onClick={() => setAttachedImage(null)}
                    aria-label="Remove attached image"
                  >
                    <Icon name="close" size={13} />
                  </button>
                  {attachmentNote && <span className="attach-note">{attachmentNote}</span>}
                  {/* PA-136: an image no longer hides a file error behind it. */}
                  {attachError && <span className="attach-error">{attachError}</span>}
                </>
              ) : (
                <span className="attach-error">{attachError ?? voiceError ?? liveListenError}</span>
              )}
            </div>
          )}
        </div>
      )}
      {!isVoiceRecording && !isTranscribing && (
        <div className="promptbar-input-row">
          <div className="promptbar-input-wrap">
            {inlineCompletion && (
              <div
                ref={ghostRef}
                className="prompt-ghost"
                aria-hidden="true"
                data-testid="prompt-ghost"
                data-source={inlineCompletion.source}
              >
                {text.length > 0 && <span className="prompt-ghost-typed">{text}</span>}
                <span className="prompt-ghost-remainder">{inlineCompletion.displayRemainder}</span>
              </div>
            )}
            <textarea
              ref={ref}
              value={text}
              readOnly={sending}
              onFocus={() => {
                // PA-244: warm up the autocomplete model & KV cache on focus,
                // strictly gated on `autocompleteModelId` being configured and
                // at most one request in flight per prompt box.
                const scope = historyKey ? serverScopeFromHistoryKey(historyKey) : null;
                modelControllerRef.current?.triggerWarmup({
                  enabled: effectiveAutocompleteEnabled,
                  disabled,
                  scope,
                  ...(autocompleteTarget?.sessionId ? { sessionId: autocompleteTarget.sessionId } : {}),
                  ...(autocompleteTarget?.chatId ? { chatId: autocompleteTarget.chatId } : {}),
                  ...(autocompleteTarget?.projectPath ? { projectPath: autocompleteTarget.projectPath } : {}),
                  lastAssistantReply,
                  ...(recentUserPrompts && recentUserPrompts.length > 0 ? { recentUserPrompts } : {}),
                  ...(touchedFiles && touchedFiles.length > 0 ? { touchedFiles } : {}),
                  contextLevel: effectiveContextLevel,
                  onContextLevel: (level) => setCachedAutocompleteContextLevel(hostIdRef.current, level),
                  completePrompt: hostApi.completePrompt,
                });
              }}
              onChange={(e) => {
                // Immediately abort any in-flight model completion on the next keystroke.
                modelControllerRef.current?.cancel();
                const nextVal = e.target.value;
                setText(nextVal);
                updateCaret(
                  e.target.selectionStart ?? nextVal.length,
                  e.target.selectionEnd ?? nextVal.length,
                );
                if (suppressDismissResetRef.current) {
                  suppressDismissResetRef.current = false;
                } else {
                  setDismissed(false);
                }
                setCompletionDismissedForText(null);
                setModelPickerOpen(false);
                setHistoryPickerOpen(false);
                historyIndexRef.current = -1;
              }}
              onSelect={(e) => {
                updateCaret(
                  e.currentTarget.selectionStart ?? 0,
                  e.currentTarget.selectionEnd ?? 0,
                );
              }}
              onKeyUp={(e) => {
                updateCaret(
                  e.currentTarget.selectionStart ?? 0,
                  e.currentTarget.selectionEnd ?? 0,
                );
              }}
              onMouseUp={(e) => {
                updateCaret(
                  e.currentTarget.selectionStart ?? 0,
                  e.currentTarget.selectionEnd ?? 0,
                );
              }}
              onScroll={(e) => {
                if (ghostRef.current) {
                  ghostRef.current.scrollTop = e.currentTarget.scrollTop;
                }
              }}
              onCompositionStart={() => setIsComposing(true)}
              onCompositionEnd={(e) => {
                setIsComposing(false);
                updateCaret(
                  e.currentTarget.selectionStart ?? e.currentTarget.value.length,
                  e.currentTarget.selectionEnd ?? e.currentTarget.value.length,
                );
              }}
              onKeyDown={onKeyDown}
              onPaste={canAttach ? onPaste : undefined}
              placeholder={
                inlineCompletion && text.length === 0
                  ? ''
                  : currentModelInfo?.imageOnly
                    ? attachedImage
                      ? 'Describe edits to this image…'
                      : 'Describe an image to generate…'
                    : 'Type a prompt…'
              }
              rows={1}
              aria-label="Prompt"
              enterKeyHint={coarsePointer ? 'enter' : 'send'}
            />
          </div>
          {inlineCompletion && coarsePointer && (
            <button
              type="button"
              className="prompt-suggestion-accept"
              onMouseDown={(e) => {
                // Keep textarea focus / virtual keyboard alive when tapping.
                e.preventDefault();
              }}
              onClick={() => insertCompletionChunk(inlineCompletion.remainder, true)}
              aria-label={
                text.length === 0 && inlineCompletion.source === 'suggestion'
                  ? `Use suggested prompt: ${inlineCompletion.fullText}`
                  : `Use completion: ${inlineCompletion.displayRemainder}`
              }
              title={`Fill: ${inlineCompletion.displayRemainder}`}
            >
              <Icon name="arrow-right" size={13} />
              <span className="prompt-suggestion-accept-label">
                {text.length > 0
                  ? `Use ${inlineCompletion.displayRemainder.trimStart()}`
                  : 'Use'}
              </span>
            </button>
          )}
        </div>
      )}
      <div className="promptbar-tools-row">
        <div className="promptbar-tools-left">
          {/* PA-91 & PA-138: keep the attach trigger and mic control group
              mounted at the exact same React tree path while recording or
              transcribing so MicButton never unmounts (which would cancel the
              active PushToTalkRecorder, clear micButtonRef, and lose pointer
              capture) and never jumps under the user's held finger. */}
          {canAttach && (
            <AttachButton
              inputRef={fileInputRef}
              onFiles={(files) => void attachAll(files)}
              anyFile={supportsFiles}
              disabled={disabled || isVoiceRecording || isTranscribing || scanningDocument || scanningLiveText}
              {...(canScanDocument
                ? {
                    onScanDocument: () => void handleScanDocument(),
                    scanDocumentDetail: supportsFiles
                      ? 'Scan paper or whiteboard as PDF'
                      : 'Scan paper or whiteboard as photo',
                  }
                : {})}
              {...(canScanLiveText
                ? {
                    onScanLiveText: () => void handleScanLiveText(),
                    scanLiveTextDetail: 'Extract text, stack traces, or QR codes',
                  }
                : {})}
            />
          )}
          {!canAttach && canScanLiveText && !isVoiceRecording && !isTranscribing && (
            <button
              type="button"
              className="attach-btn"
              data-testid="prompt-live-text-button"
              aria-label="Scan Live Text"
              title="Scan Live Text"
              disabled={disabled || scanningLiveText}
              onClick={() => void handleScanLiveText()}
            >
              <Icon name="live-text" size={17} />
            </button>
          )}
          {!isVoiceRecording && !isTranscribing && supportsLiveListen && onSetLiveListen && liveListenActive && (
            <div className="live-listen-indicator" role="status" aria-live="polite">
              <button
                type="button"
                className="live-listen-btn active"
                onClick={() => onSetLiveListen(false)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setMicPickerOpen((v) => !v);
                }}
                disabled={disabled}
                aria-pressed={true}
                aria-label="Turn off live listening"
                title="Turn off live listening"
              >
                <Icon name="live-listen" size={17} />
              </button>
              {isSpeaking ? (
                <>
                  <span className="live-listen-status">Speaking…</span>
                  {onStopSpeaking && (
                    <button
                      type="button"
                      className="live-listen-stop-btn"
                      onClick={onStopSpeaking}
                      aria-label="Stop speaking"
                      title="Stop speaking"
                    >
                      <Icon name="stop" size={13} />
                      <span>Stop</span>
                    </button>
                  )}
                </>
              ) : (
                <>
                  <span className="live-listen-status">Listening…</span>
                  <span className="live-listen-meter" aria-hidden="true">
                    <span
                      className="live-listen-meter-fill"
                      style={{ transform: `scaleX(${Math.min(1, micLevel * 8)})` }}
                    />
                  </span>
                  <button
                    type="button"
                    className="live-listen-mic-btn"
                    onClick={() => setMicPickerOpen((v) => !v)}
                    title={`Microphone: ${currentMicLabel}. Click to switch.`}
                    aria-label={`Microphone: ${currentMicLabel}. Click to switch.`}
                  >
                    <Icon name="mic" size={12} />
                    <span className="live-listen-mic-name">{currentMicLabel}</span>
                    <Icon name="chevron-down" size={10} />
                  </button>
                </>
              )}
              {liveListenNotice && <span className="live-listen-notice">{liveListenNotice}</span>}
            </div>
          )}
          {supportsVoiceInput && onTranscribeVoice && !liveListenActive && (
            <div className="mic-control-group">
              <MicButton
                key="mic-btn"
                ref={micButtonRef}
                onRecorded={(utterance) => void handleVoiceRecorded(utterance)}
                onError={setVoiceError}
                onRecordingChange={handleVoiceRecordingChange}
                onLevel={setVoiceLevel}
                onOverDiscardChange={setIsOverDiscard}
                disabled={disabled || isTranscribing}
                deviceId={selectedMicDeviceId}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setMicPickerOpen((v) => !v);
                }}
              />
              <button
                type="button"
                className="mic-select-btn"
                onClick={() => setMicPickerOpen((v) => !v)}
                disabled={disabled || isVoiceRecording || isTranscribing}
                aria-label={`Microphone: ${currentMicLabel}. Choose microphone.`}
                title={`Microphone: ${currentMicLabel}. Choose microphone.`}
              >
                <Icon name="chevron-down" size={10} />
              </button>
            </div>
          )}
          {!isVoiceRecording && !isTranscribing && supportsLiveListen && onSetLiveListen && !liveListenActive && (
            <button
              type="button"
              className="live-listen-btn"
              onClick={() => onSetLiveListen(true)}
              onContextMenu={(e) => {
                e.preventDefault();
                setMicPickerOpen((v) => !v);
              }}
              disabled={disabled}
              aria-pressed={false}
              aria-label="Turn on live listening (hands-free)"
            >
              <Icon name="live-listen" size={19} />
            </button>
          )}
          {!isVoiceRecording && !isTranscribing && historyEntries.length > 0 && (
            <button
              ref={historyBtnRef}
              type="button"
              className={`history-btn${historyPickerOpen ? ' active' : ''}`}
              onMouseDown={(e) => {
                // Keep textarea focus / virtual keyboard alive when tapping the history button.
                e.preventDefault();
              }}
              onClick={toggleHistoryPicker}
              disabled={disabled}
              aria-haspopup="listbox"
              aria-expanded={historyPickerVisible}
              aria-label="Recent prompts"
              title="Recent prompts (or press Up arrow at start of input)"
            >
              <Icon name="clock" size={17} />
            </button>
          )}
        </div>
        {isVoiceRecording ? (
          <div className="promptbar-recording" role="status" aria-label="Recording audio">
            <span className="promptbar-recording-time">{formatElapsed(elapsedSeconds)}</span>
            <div
              className="promptbar-wave"
              aria-hidden="true"
              title="Click to finish recording"
              onClick={() => void micButtonRef.current?.stop()}
            >
              {WAVE_BAR_PROFILES.map((profile, index) => (
                <span
                  key={index}
                  className="promptbar-wave-bar"
                  style={{
                    transform: `scaleY(${Math.min(1, Math.max(0.14, (voiceLevel * 7 + 0.12) * profile))})`,
                  }}
                />
              ))}
            </div>
            <button
              type="button"
              className={isOverDiscard ? 'voice-discard-btn hovered' : 'voice-discard-btn'}
              onClick={() => void micButtonRef.current?.cancel()}
              aria-label="Cancel recording (discard)"
              title="Cancel recording (discard)"
            >
              <Icon name="stop" size={15} />
            </button>
          </div>
        ) : isTranscribing ? (
          <div className="promptbar-transcribing" role="status" aria-live="polite">
            <span className="live-listen-dot" aria-hidden="true" />
            <span>Transcribing voice…</span>
          </div>
        ) : (
          <div className="promptbar-tools-right">
            {models.length > 0 && (
              <button
                type="button"
                className={`model-chip${currentModelInfo?.imageOnly ? ' image-mode' : ''}`}
                onClick={() => {
                  setHistoryPickerOpen(false);
                  setModelPickerOpen((v) => !v);
                }}
                disabled={disabled}
                aria-haspopup="listbox"
                aria-expanded={modelPickerOpen}
                aria-label={`Model: ${currentModelLabel ?? 'unknown'}. Choose a different model.`}
                ref={modelChipRef}
              >
                {currentModelInfo?.imageOnly && <Icon name="image" size={13} />}
                <span>{currentModelLabel ?? '…'}</span>
                <Icon name="chevron-down" size={14} />
              </button>
            )}
            {onToggleThinking && (
              <button
                type="button"
                className={`thinking-chip${thinking === false ? ' off' : ' on'}`}
                onClick={onToggleThinking}
                disabled={disabled}
                aria-pressed={thinking !== false}
                aria-label={thinking === false ? 'Thinking is off. Click to turn thinking on.' : 'Thinking is on. Click to turn thinking off.'}
                title={thinking === false ? 'Thinking: Off (click to turn on)' : `Thinking: On${effort ? ` (${effortLabel(effort)})` : ''} (click to turn off)`}
              >
                <Icon name="brain" size={14} />
                <span>{thinking === false ? 'Think Off' : effort ? effortLabel(effort) : 'Think On'}</span>
              </button>
            )}
            {text.length > 500 && (
              <span
                className={`char-counter${text.length > LIMITS.maxInputChars ? ' limit-exceeded' : text.length > LIMITS.maxInputChars * 0.9 ? ' limit-warning' : ''}`}
                aria-label={`${text.length} of ${LIMITS.maxInputChars} characters`}
              >
                {text.length > LIMITS.maxInputChars
                  ? `${(text.length - LIMITS.maxInputChars).toLocaleString()} over limit`
                  : `${text.length.toLocaleString()} / ${LIMITS.maxInputChars.toLocaleString()}`}
              </span>
            )}
            {busy && queueWhileBusy && (text.trim().length > 0 || hasAttachment) && (
              <button
                type="button"
                className="primary queue"
                onClick={send}
                disabled={effectiveDisabled || text.length > LIMITS.maxInputChars || fileBlock !== null}
                aria-label="Send after the current step"
                title="Send after the current step — the agent reads it before its next move"
              >
                <Icon name="arrow-up" size={18} />
              </button>
            )}
            <button
              type="button"
              className={busy ? 'primary stop' : 'primary'}
              onClick={busy ? onInterrupt : send}
              disabled={
                busy
                  ? disabled
                  : effectiveDisabled ||
                    (text.length === 0 && !hasAttachment) ||
                    text.length > LIMITS.maxInputChars ||
                    fileBlock !== null
              }
              aria-label={busy ? 'Stop generating' : 'Send prompt'}
            >
              <Icon name={busy ? 'stop' : 'arrow-up'} size={busy ? 16 : 18} />
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

/** Memoized wrapper so unrelated parent re-renders don't re-run PromptBox hooks/effects. */
export const MemoPromptBox = memo(PromptBox);
