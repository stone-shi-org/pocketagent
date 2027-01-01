import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  clearActiveWindowContextTitle,
  reportActiveWindowContextTitle,
} from '../agent/window-title.js';
import {
  consumePendingPlannerChatVoiceStart,
  isNativeApp,
  nativeBridge,
  subscribePlannerChatVoiceStart,
} from '../native-bridge.js';
import type {
  AgentBuildWatch,
  AgentEvent,
  CoderPadStatusSummary,
  DetectedBrowserQuestion,
  DocFileEntry,
  DocWorkspace,
  DocWorkspaceExtractionProgress,
  EffortLevel,
  ModelInfo,
  NoteAnnotation,
  NoteSelectionAnchor,
  PlannerChat,
  PlannerContextPreviewResponse,
  PlannerLiveProvider,
  PlannerModel,
  PlannerProvider,
  PlannerToolApprovalChoice,
  PromptImage,
  QueuedPromptSummary,
  SendCiFailureResponse,
  SessionInfo,
  SlashCommandInfo,
  PlannerArtifact,
  UndoTurnConflict,
} from '@pocketagent/protocol';
import {
  appendNoteContextToPrompt,
  DEFAULT_PLANNER_STARTER_PROMPTS,
  effectivePlannerStarterPrompts,
  isPlannerChatActive,
  isPlannerChatWaiting,
  parseNoteContextBlock,
  plannerModelHasCapability,
  plannerModelSupportsImages,
  type PlannerStarterPrompt,
} from '@pocketagent/protocol';
import { ApiError } from '../api/client.js';
import { Icon } from './Icon.js';
import { ConfirmDialog } from './ConfirmDialog.js';
import {
  DisclosureDrawer,
  DisclosurePillButton,
  type DisclosureItem,
} from './TopbarDisclosureBadge.js';
import {
  BackgroundTasksDrawer,
  BackgroundTasksPill,
  type BackgroundTaskItem,
} from './BackgroundTasksBar.js';
import { MemoTranscript, type TranscriptJumpTarget } from './Transcript.js';
import { PinnedNotesPane } from './PinnedNotesPane.js';
import {
  MemoPromptBox,
  type PendingInlineImageAttachment,
  type PendingQuestionPrompt,
} from './PromptBox.js';
import {
  buildDetectedQuestionAnswerPrompt,
  useBrowserContext,
} from '../hooks/useBrowserContext.js';
import { WorkspacePanel } from './WorkspacePanel.js';
import { PlannerDirectoryPicker } from './PlannerDirectoryPicker.js';
import { plannerPromptHistoryKey } from '../agent/prompt-history.js';
import { isGeminiLiveAvailable, isVoiceInputAvailable } from '../agent/feature-availability.js';
import {
  extractJiraKeys,
  extractTranscriptVocabulary,
  type VocabularySources,
} from '../agent/inline-completion.js';
import {
  extractConversationTailForAutocomplete,
  extractLastAssistantReply,
  setCachedAutocompleteContextLevel,
  setCachedAutocompleteLogText,
  setCachedAutocompleteModelId,
  setCachedNoteAutocompleteContextLevel,
  setCachedNoteAutocompleteMode,
} from '../agent/prompt-autocomplete.js';
import {
  DEFAULT_PINNED_NOTES_HEIGHT,
  derivePinnedNoteTitle,
  loadPinnedChatNote,
  pinnedNotesStorageKey,
  savePinnedChatNote,
  type PinnedChatNote,
} from '../agent/pinned-notes-pref.js';
import { toPlannerModelInfos } from '../agent/planner-models.js';
import { applyEvent, applyEvents, emptyTranscript, markTurnUndone, type TranscriptItem, type TranscriptState } from '../agent/transcript.js';
import { useAgentTurnLiveActivity } from '../agent/live-activity.js';
import {
  buildApprovalBannerUrl,
  clearMountedPendingApproval,
  registerNativeVoiceSession,
  reportActiveVoicePhase,
  reportActiveVoicePlaybackLevel,
  reportMountedPendingApproval,
  type NativeVoiceRegistration,
} from '../agent/native-chrome.js';
import { useHostApi, useHostEndpoint, useHubHostId } from '../hosts/HostContext.js';
import { latestBuildForPlannerChat, useCiBuilds } from '../hosts/useCiBuilds.js';
import { CiBuildFailureBanner } from './CiBuildFailureBanner.js';
import { BrowserButton, useBrowserScope, useOpenBrowser } from './BrowserButton.js';
import { useMarkChatRead } from '../agent/chat-read.js';
import { LiveListenController } from '../audio/live-listen.js';
import { TtsPlaybackQueue } from '../audio/playback.js';
import { unlockAudioContext } from '../audio/audio-context.js';
import { vadOptionsForSensitivity, type VadOptions } from '../audio/vad.js';
import { isSkipCommand } from '../audio/voice-commands.js';
import { judgeUtterance } from '../audio/utterance-harness.js';
import { MIC_CHANGE_EVENT } from '../audio/devices.js';
import { voiceOwners, type VoiceOwnerHandle } from '../audio/voice-owner.js';
import { GeminiLiveController, type GeminiLiveState } from '../audio/gemini-live.js';
import { getGeminiLivePref, setGeminiLivePref } from '../agent/voice-prefs.js';
import { ArtifactHrefContext, AttachmentHrefContext, QuickLookMarkupContext } from './FileChips.js';
import {
  describeQuickLookError,
  inferQuickLookMimeType,
  quickLookResultToFile,
  supportsQuickLookMarkup,
} from '../agent/quick-look.js';
import { DocRedlineView } from './DocRedlineView.js';
import { diffFromToolInput, diffLines, lockWarningFromToolInput, redlineFromToolInput } from '../agent/diff.js';
import {
  buildEffectiveNotePromptContext,
  buildEffectiveSelectionAnchor,
  type ActiveNoteContext,
} from '../notes/note-context.js';
import type { ChangedFileDiffTarget } from '../notes/turn-changed-files.js';
import { AskAiAnnotatePopover } from './annotations/AskAiAnnotatePopover.js';
import {
  annotationPreviewFromToolInput,
  NoteAnnotationApprovalPreview,
} from './annotations/NoteAnnotationApprovalPreview.js';
import {
  imageEditPreviewFromToolInput,
  ImageEditApprovalPreview,
  imageGeneratePreviewFromToolInput,
  ImageGenerateApprovalPreview,
  notebookPlacementPreviewFromToolInput,
  NotebookPlacementApprovalPreview,
  stickerGeneratePreviewFromToolInput,
  StickerGenerateApprovalPreview,
} from './NotebookPlacementApprovalPreview.js';
import {
  resolveAnnotatedJumpAction,
  type ResolvedTurnSelectionAnchor,
} from './annotations/ask-ai-helpers.js';
import type { AnchoredRect } from './annotations/helpers.js';




const PLANNER_SLASH_COMMANDS: SlashCommandInfo[] = [
  {
    name: 'clear',
    description: 'Clear the conversation history',
    argumentHint: '',
    aliases: ['reset'],
    source: 'pocketagent',
  },
  {
    name: 'context',
    description: 'Preview context window and memory candidates',
    argumentHint: '',
    aliases: [],
    source: 'pocketagent',
  },
  {
    // PA-121: summarize the history now rather than when the context fills.
    name: 'compact',
    description: 'Summarize the conversation so far to free up context',
    argumentHint: '[what to focus on]',
    aliases: [],
    source: 'pocketagent',
  },
  {
    name: 'mcp',
    description: 'List available MCP servers and tools',
    argumentHint: '',
    aliases: [],
    source: 'pocketagent',
  },
  {
    name: 'add',
    description: 'Add photo or file from this device',
    argumentHint: '<file/photo>',
    aliases: ['attach', 'photo', 'file'],
    source: 'pocketagent',
  },
];

export interface PlannerChatPaneProps {
  chatId: string;
  active?: boolean;
  /** PA-323: Optional jump-to-turn target when opened from Chat Transcript Search. */
  jumpTarget?: TranscriptJumpTarget | null;
  onBack: () => void;
  onOpenSession?: (sessionId: string) => void;
  onOpenPlannerChat?: (chatId: string) => void;
  onApiError: (error: unknown) => void;
  /** PA-191: compact embedded layout for the Notes vault side panel. */
  embedded?: boolean;
  /** PA-191: when embedded in a Notes vault, hides workspace switcher/detach controls. */
  lockedDocWorkspaceId?: string;
  /** PA-191: live vault auto-approve & version-store state for immediate standing disclosure. */
  vaultInfo?: { name: string; autoApproveEdits: boolean; versionStoreAvailable: boolean };
  /** PA-191: called when freshly fetched workspace state updates auto-approve or version-store status. */
  onDocWorkspaceSynced?: (info: { autoApproveEdits: boolean; versionStoreAvailable: boolean }) => void;
  /** PA-191: live vault file paths for `@note` mention autocomplete. */
  vaultFiles?: readonly string[];
  /** PA-191: live IDE-style current-note and selection context chips. */
  noteContext?: ActiveNoteContext | null;
  onDismissNoteChip?: () => void;
  onDismissSelectionChip?: () => void;
  onRestoreNoteChip?: () => void;
  /** PA-191: notified when a prompt is sent so one-shot note selection chips clear. */
  onPromptSent?: () => void;
  /** PA-285: exported ink PNG to attach as inline image (PA-136 path). */
  pendingInlineImage?: PendingInlineImageAttachment | null;
  onConsumePendingInlineImage?: (seq: number) => void;
  /** Live CoderPad.io context & detected spoken question chips (passed by NotesVaultPage when embedded). */
  coderpadContext?: CoderPadStatusSummary | null;
  detectedQuestions?: readonly DetectedBrowserQuestion[];
  onAnswerDetectedQuestion?: (question: DetectedBrowserQuestion) => void;
  onDismissDetectedQuestion?: (questionId: string) => void;
  pendingQuestionPrompt?: PendingQuestionPrompt | null;
  onConsumePendingQuestionPrompt?: (seq: number) => void;
  /** Optional override for empty-chat starter prompt chips. */
  starterPrompts?: readonly { label: string; prompt: string }[];
  onOpenChangedFileNote?: (relPath: string) => void;
  onOpenChangedFileDiff?: (target: ChangedFileDiffTarget) => void;
  /** PA-284: Notes vault Ask AI → Annotate bridge. */
  activeVaultId?: string | null;
  activeNotePath?: string | null;
  onAnnotationsChanged?: () => void;
  onFocusAnnotation?: (ann: NoteAnnotation) => void;
  onOpenNoteWithHeading?: (relPath: string, heading?: string | null) => void;
  onUndoTurnCompleted?: () => void;
  onTurnComplete?: () => void;
  onStatusChange?: (info: {
    busy: boolean;
    waiting?: boolean;
    awaitingApproval: boolean;
    title: string | null;
  }) => void;
}

/**
 * `PlannerModel` (this feature's own catalog row) as the `ModelInfo` shape
 * `PromptBox`'s model picker already knows how to render — the same picker a
 * structured session's composer uses, not a second implementation. The
 * planner has no notion of "effort" (that is a Claude Agent SDK concept —
 * see `EffortLevel`'s own doc comment) and no per-model description of its
 * own, so those fields are filled with the same "not applicable" values a
 * backend that has no such concept already uses elsewhere in this union —
 * `description: ''` is falsy, so `PromptBox` simply renders no second line
 * for it, same as any other backend with nothing to say there.
 */
/**
 * The PA-96 disclosure, shown from the ⓘ beside the Gemini Live toggle
 * (PA-131) rather than as a standing banner.
 */
const GEMINI_LIVE_DISCLOSURE =
  'Live mode in this chat uses Gemini Live. While it is on, your voice, this conversation and tool results (such as files it reads and session output) are sent to Google. Gemini bills audio for as long as the mic is open.';
const GEMINI_LIVE_UNAVAILABLE =
  'This agent is set to use Gemini Live for live mode, but no usable Gemini Live model and API key are configured on this server, so live mode is unavailable here. Assign a live model on a Gemini provider in Providers and Models.';

function toModelInfos(models: PlannerModel[], providers: PlannerProvider[] = []): ModelInfo[] {
  return toPlannerModelInfos(models, providers, { includeImageModels: true });
}

interface EventKeyInfo {
  key: string;
  ephemeral: boolean;
}

const EPHEMERAL_DEDUPE_WINDOW_MS = 5000;
const MAX_TRACKED_DELTA_IDS = 500;

export type PlannerStreamSource = 'active' | 'observer';

export interface PlannerEventDeduper {
  seenPermanentKeys: Set<string>;
  seenEphemeralKeys: Map<string, number>;
  /**
   * Block IDs (`text_delta` / `thinking_delta`) already observed on an active
   * stream (`POST /messages`, approval, or browser-help), so a lagging observer
   * SSE stream cannot replay those deltas after the active stream closes.
   */
  activeDeltaIds: Set<string>;
}

export function createPlannerEventDeduper(): PlannerEventDeduper {
  return {
    seenPermanentKeys: new Set(),
    seenEphemeralKeys: new Map(),
    activeDeltaIds: new Set(),
  };
}

function isDeltaEvent(
  event: AgentEvent,
): event is Extract<AgentEvent, { kind: 'text_delta' | 'thinking_delta' }> {
  return event.kind === 'text_delta' || event.kind === 'thinking_delta';
}

function isPlannerEventSeen(deduper: PlannerEventDeduper, info: EventKeyInfo): boolean {
  if (!info.ephemeral) {
    return deduper.seenPermanentKeys.has(info.key);
  }
  const lastSeen = deduper.seenEphemeralKeys.get(info.key);
  if (lastSeen === undefined) return false;
  return Date.now() - lastSeen < EPHEMERAL_DEDUPE_WINDOW_MS;
}

function markPlannerEventSeen(deduper: PlannerEventDeduper, info: EventKeyInfo): void {
  if (!info.ephemeral) {
    deduper.seenPermanentKeys.add(info.key);
  } else {
    deduper.seenEphemeralKeys.set(info.key, Date.now());
  }
}

/**
 * Fold one live event into a Pocket Agent transcript.
 *
 * Pocket Agent turns always emit `user_prompt` (setting `busy: true`) before
 * any `text_delta` / `thinking_delta`, and `turn_complete` clears `busy`.
 * Rejecting delta chunks while idle prevents a lagging observer stream or a
 * history-overlap replay from leaving a stuck `streaming: true` block below
 * `TurnFooter` and its follow-up chips.
 */
export function applyPlannerStreamEvent(
  state: TranscriptState,
  event: AgentEvent,
): TranscriptState {
  if (isDeltaEvent(event) && !state.busy) {
    return state;
  }
  return applyEvent(state, event);
}

/**
 * Gate and record one incoming live stream event before buffering/folding.
 * Returns `false` when an observer delta belongs to an in-flight or already
 * active-streamed block.
 */
export function acceptPlannerStreamDelta(
  deduper: PlannerEventDeduper,
  event: AgentEvent,
  source: PlannerStreamSource,
  activeStreamCount: number,
): boolean {
  if (!isDeltaEvent(event)) return true;
  if (source === 'active') {
    if (deduper.activeDeltaIds.size >= MAX_TRACKED_DELTA_IDS) {
      deduper.activeDeltaIds.clear();
    }
    deduper.activeDeltaIds.add(event.id);
    return true;
  }
  return activeStreamCount === 0 && !deduper.activeDeltaIds.has(event.id);
}

/**
 * Rebuild a Pocket Agent transcript from fetched history plus any SSE/active
 * events buffered while the history request was in flight.
 */
export function foldPlannerHistoryAndBuffer(
  deduper: PlannerEventDeduper,
  historyEvents: AgentEvent[],
  bufferedEvents: AgentEvent[],
): TranscriptState {
  deduper.seenPermanentKeys.clear();
  deduper.seenEphemeralKeys.clear();
  for (const ev of historyEvents) {
    const k = eventKey(ev);
    if (k) markPlannerEventSeen(deduper, k);
  }
  let baseTranscript = applyEvents(emptyTranscript(), historyEvents);

  // Any delta in `bufferedEvents` that precedes a `text` / `thinking` /
  // `turn_complete` already present in `historyEvents` belongs to a finalized
  // block/turn and must be skipped, since the matching terminal event in the
  // buffer will be deduplicated away.
  let lastSeenTextOrTurnIdx = -1;
  let lastSeenThinkingOrTurnIdx = -1;
  for (let i = 0; i < bufferedEvents.length; i++) {
    const ev = bufferedEvents[i]!;
    if (ev.kind !== 'text' && ev.kind !== 'thinking' && ev.kind !== 'turn_complete') continue;
    const k = eventKey(ev);
    if (!k || !isPlannerEventSeen(deduper, k)) continue;
    if (ev.kind === 'text' || ev.kind === 'turn_complete') {
      lastSeenTextOrTurnIdx = i;
    }
    if (ev.kind === 'thinking' || ev.kind === 'turn_complete') {
      lastSeenThinkingOrTurnIdx = i;
    }
  }

  for (let i = 0; i < bufferedEvents.length; i++) {
    const ev = bufferedEvents[i]!;
    if (ev.kind === 'text_delta' && i < lastSeenTextOrTurnIdx) continue;
    if (ev.kind === 'thinking_delta' && i < lastSeenThinkingOrTurnIdx) continue;
    const k = eventKey(ev);
    if (k) {
      if (isPlannerEventSeen(deduper, k)) continue;
      markPlannerEventSeen(deduper, k);
    }
    baseTranscript = applyPlannerStreamEvent(baseTranscript, ev);
  }
  return baseTranscript;
}

/**
 * PA-76: generates a deduplication key for agent events when both the POST
 * stream (active turn) and GET SSE stream (observer) deliver events for the
 * same chat. Streaming deltas and TTS audio have no permanent identity and are
 * gated separately by `acceptPlannerStreamDelta` / `applyPlannerStreamEvent`.
 *
 * Events with permanent IDs use permanent deduplication; un-id'd events
 * (notices, rate limits, model/effort changes) use ephemeral deduplication
 * with a short time-window so identical events across different turns are
 * not swallowed (R3).
 */
export function eventKey(event: AgentEvent): EventKeyInfo | null {
  if (event.kind === 'text_delta' || event.kind === 'thinking_delta' || event.kind === 'tts_audio') {
    return null;
  }
  if ('id' in event && typeof event.id === 'string' && event.id) {
    return { key: `${event.kind}:${event.id}`, ephemeral: false };
  }
  if (event.kind === 'turn_complete') {
    return {
      key: `turn_complete:${event.completedAt ?? `${event.durationMs}_${event.inputTokens}_${event.outputTokens}`}`,
      ephemeral: false,
    };
  }
  if (event.kind === 'turn_suggestions') {
    return { key: `turn_suggestions:${event.turnId}`, ephemeral: false };
  }
  if (event.kind === 'notice') {
    return { key: `notice:${event.level}:${event.text}`, ephemeral: true };
  }
  if (event.kind === 'rate_limit') {
    return { key: `rate_limit:${event.provider}:${event.resetsAt ?? ''}:${event.limitType ?? ''}`, ephemeral: true };
  }
  if (event.kind === 'session_started') {
    return { key: `session_started:${event.agentSessionId ?? ''}:${event.model ?? ''}`, ephemeral: true };
  }
  if (event.kind === 'model_changed') {
    return { key: `model_changed:${event.model}`, ephemeral: true };
  }
  if (event.kind === 'effort_changed') {
    return { key: `effort_changed:${event.effort}`, ephemeral: true };
  }
  if (event.kind === 'thinking') {
    return { key: `thinking:${event.id}`, ephemeral: false };
  }
  if (event.kind === 'commands_available') {
    return { key: `commands_available:${event.commands.map((c) => c.name).join(',')}`, ephemeral: true };
  }
  return null;
}

const INLINE_EXTENSIONS = new Set([
  '.html',
  '.htm',
  '.txt',
  '.text',
  '.md',
  '.markdown',
  '.json',
  '.csv',
  '.pdf',
  '.svg',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
]);

function isViewableInline(filename: string): boolean {
  const dot = filename.lastIndexOf('.');
  if (dot === -1) return false;
  return INLINE_EXTENSIONS.has(filename.slice(dot).toLowerCase());
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatArtifactDate(timestamp: number | string): string {
  try {
    const d = new Date(timestamp);
    return d.toLocaleDateString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return String(timestamp);
  }
}

/**
 * PA-6: one Pocket Agent chat, rendered as an exact mirror of a structured
 * session's own chat UI — literally the same `Transcript`/`PromptBox`
 * components, fed the same `AgentEvent` union through the same `applyEvent`
 * reducer, because the turn is now streamed rather than request/response.
 *
 * `api.sendPlannerMessage`/`resolvePlannerApproval` read a
 * `text/event-stream` response and call `onStreamEvent` for each event as it
 * arrives — a tool call's bar appears the moment the model decides to make
 * it, fills in with its result once that finishes, and the final reply
 * arrives token-by-token as `text_delta` events (parsed live from the
 * upstream provider's own SSE stream — see `llm-client.ts`'s doc comment)
 * before a final `text` event closes it out. The same `applyEvent` reducer a
 * structured session already uses handles both, so this needed no reducer
 * changes of its own. Only the completed `text` event is persisted
 * server-side — `text_delta` is transport, not history — so reopening this
 * chat replays the finished reply as one block rather than re-streaming it;
 * a tool call from three turns ago still renders as a real, expandable
 * `ToolCard`.
 *
 * The approval card below is this page's own, deliberately plain stand-in
 * for `ApprovalSheet` — driven by the exact same `TranscriptState.pending`
 * the real sheet reads, just with its own four choices (once / remember for
 * this workspace / remember globally / deny) instead of `ApprovalSheet`'s
 * two, since `PermissionDecision` has no workspace/global concept of its
 * own. A full drag/minimize `ApprovalSheet` mirror is future scope.
 */
export interface AutoApproveWorkspaceSummary {
  name: string;
  autoApproveEdits: boolean;
  versionStoreAvailable: boolean;
}

/**
 * PA-191: Guards workspace-fetch commits against stale in-flight requests that
 * started before a newer local `autoApproveEdits` toggle, so an older response
 * can never revert the banner from enabled back to hidden.
 */
export function shouldApplyWorkspaceFetch(
  fetchStartedGen: number,
  currentMutationGen: number,
): boolean {
  return fetchStartedGen === currentMutationGen;
}

/**
 * PA-143 / PA-191: Resolves the workspace metadata used for the standing
 * "Auto-approve edits is enabled" disclosure. Always prefers the freshly
 * fetched `attachedDocWorkspace` over page-load `vaultInfo` so turning
 * auto-approve on from a full-page chat or another device surfaces the
 * mandatory warning immediately; `vaultInfo` is only a placeholder while the
 * initial workspace fetch is still in flight.
 */
export function resolveEffectiveAutoApproveWorkspace(
  attachedDocWorkspace: Pick<DocWorkspace, 'name' | 'autoApproveEdits' | 'versionStoreAvailable'> | null,
  vaultInfo: AutoApproveWorkspaceSummary | null | undefined,
  lockedDocWorkspaceId: string | undefined,
  attachedDocWorkspaceId: string | null,
): AutoApproveWorkspaceSummary | null {
  if (attachedDocWorkspace) {
    return {
      name: attachedDocWorkspace.name,
      autoApproveEdits: attachedDocWorkspace.autoApproveEdits,
      versionStoreAvailable: attachedDocWorkspace.versionStoreAvailable !== false,
    };
  }
  if (
    vaultInfo &&
    lockedDocWorkspaceId &&
    (!attachedDocWorkspaceId || attachedDocWorkspaceId === lockedDocWorkspaceId)
  ) {
    return {
      name: vaultInfo.name,
      autoApproveEdits: vaultInfo.autoApproveEdits,
      versionStoreAvailable: vaultInfo.versionStoreAvailable,
    };
  }
  return null;
}

export function PlannerChatPane({
  chatId,
  active = true,
  jumpTarget = null,
  onBack,
  onOpenSession,
  onOpenPlannerChat,
  onApiError,
  embedded = false,
  lockedDocWorkspaceId,
  vaultInfo,
  onDocWorkspaceSynced,
  vaultFiles,
  noteContext = null,
  onDismissNoteChip,
  onDismissSelectionChip,
  onRestoreNoteChip,
  onPromptSent,
  pendingInlineImage = null,
  onConsumePendingInlineImage,
  coderpadContext = null,
  detectedQuestions,
  onAnswerDetectedQuestion,
  onDismissDetectedQuestion,
  pendingQuestionPrompt = null,
  onConsumePendingQuestionPrompt,
  starterPrompts: starterPromptsOverride,
  onOpenChangedFileNote,
  onOpenChangedFileDiff,
  activeVaultId = null,
  activeNotePath = null,
  onAnnotationsChanged,
  onFocusAnnotation,
  onOpenNoteWithHeading,
  onUndoTurnCompleted,
  onTurnComplete,
  onStatusChange,
}: PlannerChatPaneProps): JSX.Element {
  const api = useHostApi();
  const endpoint = useHostEndpoint();
  const hubHostId = useHubHostId();
  // PA-165: a turn that finishes while this chat is on screen has been read.
  const [turnsFinished, setTurnsFinished] = useState(0);
  useMarkChatRead('planner', chatId, { active, turnSignal: turnsFinished });
  const [chat, setChat] = useState<PlannerChat | null>(null);
  const [models, setModels] = useState<PlannerModel[]>([]);
  const ciBuilds = useCiBuilds({
    endpoint,
    enabled: active && !embedded,
    onApiError,
  });
  const standaloneBrowserContext = useBrowserContext({
    enabled: active && !embedded,
    onApiError,
  });
  const [standalonePendingQuestion, setStandalonePendingQuestion] =
    useState<PendingQuestionPrompt | null>(null);
  const standaloneQuestionSeqRef = useRef(0);

  const handleStandaloneAnswerQuestion = useCallback(
    (question: DetectedBrowserQuestion) => {
      standaloneQuestionSeqRef.current += 1;
      setStandalonePendingQuestion({
        seq: standaloneQuestionSeqRef.current,
        questionId: question.id,
        prompt: buildDetectedQuestionAnswerPrompt(question, {
          hasOpenNote: Boolean(noteContext?.notePath && noteContext.includeNotePath),
          coderpad: standaloneBrowserContext.coderpad,
        }),
      });
      void standaloneBrowserContext.dismissQuestion(question.id);
    },
    [noteContext, standaloneBrowserContext],
  );

  useEffect(() => {
    if (embedded || !active) return;
    const req = standaloneBrowserContext.pendingAnswerRequest;
    if (!req) return;
    standaloneBrowserContext.consumePendingAnswerRequest(req.seq);
    handleStandaloneAnswerQuestion(req.question);
  }, [embedded, active, standaloneBrowserContext, handleStandaloneAnswerQuestion]);

  const effectiveCoderpadContext = embedded ? coderpadContext : standaloneBrowserContext.coderpad;
  const effectiveDetectedQuestions = embedded ? detectedQuestions : standaloneBrowserContext.questions;
  const effectiveOnAnswerQuestion = embedded
    ? onAnswerDetectedQuestion
    : handleStandaloneAnswerQuestion;
  const effectiveOnDismissQuestion = embedded
    ? onDismissDetectedQuestion
    : (id: string) => {
        void standaloneBrowserContext.dismissQuestion(id);
      };
  const effectivePendingQuestionPrompt = embedded
    ? pendingQuestionPrompt
    : standalonePendingQuestion;
  const effectiveOnConsumePendingQuestion = embedded
    ? onConsumePendingQuestionPrompt
    : (seq: number) => {
        setStandalonePendingQuestion((prev) => (prev && prev.seq === seq ? null : prev));
      };
  const latestCiBuild = useMemo(
    () => latestBuildForPlannerChat(ciBuilds.items, chatId),
    [ciBuilds.items, chatId],
  );
  const [sendingCiFailure, setSendingCiFailure] = useState(false);
  const [ciFailureResult, setCiFailureResult] = useState<SendCiFailureResponse | null>(null);
  const [ciFailureError, setCiFailureError] = useState<string | null>(null);
  useEffect(() => {
    setCiFailureResult(null);
    setCiFailureError(null);
  }, [chatId, latestCiBuild?.id]);
  const handleSendCiFailure = useCallback(
    (watch: AgentBuildWatch) => {
      if (sendingCiFailure) return;
      setSendingCiFailure(true);
      setCiFailureResult(null);
      setCiFailureError(null);
      void api
        .sendCiBuildFailure(watch.id)
        .then((res) => {
          setCiFailureResult(res);
          void ciBuilds.refresh();
        })
        .catch((err) => {
          onApiError(err);
          setCiFailureError(
            err instanceof ApiError ? err.message : 'Could not send CI failure to agent.',
          );
        })
        .finally(() => {
          setSendingCiFailure(false);
        });
    },
    [api, ciBuilds, onApiError, sendingCiFailure],
  );
  const [providers, setProviders] = useState<PlannerProvider[]>([]);
  // PA-122: messages sent while the chat was busy, not yet delivered.
  const [queued, setQueued] = useState<QueuedPromptSummary[]>([]);
  const [transcript, setTranscript] = useState<TranscriptState | null>(null);
  const [subagents, setSubagents] = useState<SessionInfo[]>([]);
  const [plannerSubagents, setPlannerSubagents] = useState<PlannerChat[]>([]);
  const [showDisclosures, setShowDisclosures] = useState(false);
  const [showBackgroundTasks, setShowBackgroundTasks] = useState(false);
  const [cancellingTimer, setCancellingTimer] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [deselectedPlacements, setDeselectedPlacements] = useState<{
    approvalId: string;
    indices: Set<number>;
  } | null>(null);
  // PA-284: Ask AI → Annotate popover & per-reply annotated tracking.
  const [annotatePopover, setAnnotatePopover] = useState<{
    itemKey: string;
    body: string;
    resolved: ResolvedTurnSelectionAnchor;
    anchorRect: AnchoredRect;
  } | null>(null);
  const [annotatedByItemKey, setAnnotatedByItemKey] = useState<
    Record<string, { annotation: NoteAnnotation; anchor: NoteSelectionAnchor }>
  >({});
  useEffect(() => {
    setAnnotatePopover(null);
    setAnnotatedByItemKey({});
  }, [chatId]);
  // PA-128: Workspace artifacts side panel state
  const [artifactsOpen, setArtifactsOpen] = useState(false);
  const [artifacts, setArtifacts] = useState<PlannerArtifact[]>([]);
  const [artifactsLoading, setArtifactsLoading] = useState(false);
  const [artifactsError, setArtifactsError] = useState<string | null>(null);
  const [pendingDeleteArtifact, setPendingDeleteArtifact] = useState<PlannerArtifact | null>(null);
  const [confirmCleanAll, setConfirmCleanAll] = useState(false);
  const [deletingArtifact, setDeletingArtifact] = useState(false);
  const [voiceEnabled, setVoiceEnabled] = useState(false);
  const [voiceSettingsLoaded, setVoiceSettingsLoaded] = useState(false);
  const [liveSettingsLoadedForChatId, setLiveSettingsLoadedForChatId] = useState<string | null>(null);
  const [geminiLiveActive, setGeminiLiveActive] = useState(false);
  const [pipelineLiveActive, setPipelineLiveActive] = useState(false);
  const [micLevel, setMicLevel] = useState(0);
  const [liveListenError, setLiveListenError] = useState<string | null>(null);
  const [liveListenNotice, setLiveListenNotice] = useState<string | null>(null);
  const [reviewText, setReviewText] = useState<{ items: { text: string; seq: number }[] } | null>(null);
  const [isSpeaking, setIsSpeaking] = useState(false);
  // PA-96: this chat's agent's live-stream provider, and whether Gemini Live
  // is usable on this server (a key is stored and decrypts).
  const [liveProvider, setLiveProvider] = useState<PlannerLiveProvider>('pipeline');
  const [geminiAvailable, setGeminiAvailable] = useState(false);
  const [geminiState, setGeminiState] = useState<GeminiLiveState>('stopped');
  const [geminiHeard, setGeminiHeard] = useState('');
  const [geminiSaid, setGeminiSaid] = useState('');
  const geminiRef = useRef<GeminiLiveController | null>(null);

  const reviewSeqRef = useRef(0);
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showLiveListenNotice = useCallback((notice: string) => {
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
    setLiveListenNotice(notice);
    noticeTimerRef.current = setTimeout(() => {
      setLiveListenNotice(null);
      noticeTimerRef.current = null;
    }, 4000);
  }, []);

  const vadOptionsRef = useRef<VadOptions | undefined>(undefined);
  const ttsQueueRef = useRef<TtsPlaybackQueue | null>(null);
  const pipelineVoiceHudRef = useRef<NativeVoiceRegistration | null>(null);
  const sendAbortControllerRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      sendAbortControllerRef.current?.abort();
      sendAbortControllerRef.current = null;
    };
  }, []);

  useEffect(() => {
    const queue = new TtsPlaybackQueue(
      (playing) => {
        setIsSpeaking(playing);
        reportActiveVoicePhase(playing ? 'speaking' : 'listening');
      },
      undefined,
      (level) => reportActiveVoicePlaybackLevel(level),
    );
    ttsQueueRef.current = queue;
    return () => {
      queue.stop();
      ttsQueueRef.current = null;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    void Promise.all([
      api.getSettings(),
      api.getPlannerSettings().catch(() => null),
    ])
      .then(([res, plannerSettings]) => {
        if (cancelled) return;
        setVoiceEnabled(isVoiceInputAvailable(plannerSettings, res.settings));
        vadOptionsRef.current = vadOptionsForSensitivity(
          res.settings.voiceTurnSensitivity,
          res.settings.voiceTurnSilenceMs,
        );
        setVoiceSettingsLoaded(true);
      })
      .catch(() => {
        if (!cancelled) setVoiceSettingsLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, [api]);
  // PA-96: which live-stream implementation this chat's agent uses. Re-read
  // whenever the chat (and so possibly its agent) changes; a failure leaves
  // the default pipeline, which is what every agent had before this existed.
  const chatWorkspaceId = chat?.workspaceId ?? null;
  const loadedChatId = chat?.id ?? null;
  const [agentDefaultModelId, setAgentDefaultModelId] = useState<string | null>(null);
  // Starter chips: this agent's own list, else the global one (Settings →
  // Pocket Agent). Fetched beside the agent; a failure leaves the defaults.
  const [starterPrompts, setStarterPrompts] =
    useState<readonly PlannerStarterPrompt[]>(DEFAULT_PLANNER_STARTER_PROMPTS);
  useEffect(() => {
    let cancelled = false;
    setLiveSettingsLoadedForChatId(null);
    void Promise.all([
      api.listPlannerWorkspaces(),
      api.getGeminiLiveSettings(),
      api.getPlannerSettings().catch(() => null),
    ])
      .then(([{ workspaces }, gemini, plannerSettings]) => {
        if (cancelled) return;
        const agent = workspaces.find((w) => w.id === chatWorkspaceId);
        setLiveProvider(agent?.liveProvider ?? 'pipeline');
        setAgentDefaultModelId(agent?.defaultModelId ?? null);
        setGeminiAvailable(isGeminiLiveAvailable(gemini, plannerSettings));
        setStarterPrompts(effectivePlannerStarterPrompts(agent?.starterPrompts, plannerSettings?.starterPrompts));
        if (plannerSettings) {
          setCachedAutocompleteModelId(endpoint.id, plannerSettings.autocompleteModelId ?? null);
          setCachedAutocompleteLogText(endpoint.id, Boolean(plannerSettings.autocompleteLogText));
          setCachedAutocompleteContextLevel(
            endpoint.id,
            plannerSettings.autocompleteContextLevel ?? 'basic',
          );
          setCachedNoteAutocompleteMode(endpoint.id, plannerSettings.noteAutocompleteMode ?? 'off');
          setCachedNoteAutocompleteContextLevel(
            endpoint.id,
            plannerSettings.noteAutocompleteContextLevel ?? 'basic',
          );
        }
        if (loadedChatId === chatId) {
          setLiveSettingsLoadedForChatId(chatId);
        }
      })
      .catch(() => {
        if (!cancelled && loadedChatId === chatId) {
          setLiveSettingsLoadedForChatId(chatId);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [api, chatWorkspaceId, loadedChatId, chatId, endpoint.id]);
  const geminiSelected = liveProvider === 'gemini-live';
  const [geminiInfoOpen, setGeminiInfoOpen] = useState(false);
  const geminiInfoRef = useRef<HTMLSpanElement | null>(null);
  // A tap anywhere outside the ⓘ closes its popover, the way a tooltip does.
  useEffect(() => {
    if (!geminiInfoOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (!geminiInfoRef.current?.contains(e.target as Node)) setGeminiInfoOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [geminiInfoOpen]);
  /** Live mode on this page means Gemini Live, not the live-stt pipeline. */
  const geminiMode = geminiSelected && geminiAvailable;
  const geminiLive = geminiMode && geminiLiveActive;
  const isGeminiConfigured = geminiAvailable && geminiSelected;

  // PA-98: Restore saved Gemini Live preference if configured for this chat
  const restoredPrefRef = useRef(false);
  useEffect(() => {
    if (restoredPrefRef.current) return;
    if (geminiAvailable !== false && liveProvider !== null) {
      restoredPrefRef.current = true;
      if (geminiSelected && geminiAvailable && getGeminiLivePref(chatId)) {
        setGeminiLiveActive(true);
      }
    }
  }, [geminiAvailable, liveProvider, geminiSelected, chatId]);

  const eventDeduperRef = useRef<PlannerEventDeduper>(createPlannerEventDeduper());
  const chatMainRef = useRef<HTMLDivElement | null>(null);
  const [pinnedNote, setPinnedNote] = useState<PinnedChatNote | null>(() => loadPinnedChatNote(chatId));

  useEffect(() => {
    setPinnedNote(loadPinnedChatNote(chatId));
  }, [chatId]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const targetKey = pinnedNotesStorageKey(chatId);
    const onStorage = (e: StorageEvent): void => {
      if (e.key === targetKey || e.key === null) {
        setPinnedNote(loadPinnedChatNote(chatId));
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [chatId]);

  const updatePinnedNote = useCallback(
    (updater: (prev: PinnedChatNote | null) => PinnedChatNote | null) => {
      setPinnedNote((prev) => {
        const next = updater(prev);
        savePinnedChatNote(chatId, next);
        return next;
      });
    },
    [chatId],
  );

  const handleTogglePinNotes = useCallback(
    ({ key, markdown }: { key: string; markdown: string }) => {
      updatePinnedNote((prev) => {
        if (prev?.messageKey === key) return null;
        return {
          messageKey: key,
          title: derivePinnedNoteTitle(markdown),
          markdown,
          collapsed: false,
          heightPx: prev?.heightPx ?? DEFAULT_PINNED_NOTES_HEIGHT,
          updatedAt: Date.now(),
        };
      });
    },
    [updatePinnedNote],
  );

  const handleTogglePinnedNotesCollapse = useCallback(() => {
    updatePinnedNote((prev) => (prev ? { ...prev, collapsed: !prev.collapsed, updatedAt: Date.now() } : null));
  }, [updatePinnedNote]);

  const handleResizePinnedNotes = useCallback(
    (heightPx: number) => {
      updatePinnedNote((prev) => (prev ? { ...prev, heightPx, updatedAt: Date.now() } : null));
    },
    [updatePinnedNote],
  );

  const handleUnpinNotes = useCallback(() => {
    updatePinnedNote(() => null);
  }, [updatePinnedNote]);
  const liveEventsBuffer = useRef<AgentEvent[]>([]);
  const loadingRef = useRef(false);

  useEffect(() => {
    eventDeduperRef.current.activeDeltaIds.clear();
  }, [chatId]);
  const [isDocumentVisible, setIsDocumentVisible] = useState(() =>
    typeof document !== 'undefined' ? document.visibilityState !== 'hidden' : true,
  );

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onVisibilityChange = () => {
      setIsDocumentVisible(document.visibilityState !== 'hidden');
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, []);

  const shouldStream = active && isDocumentVisible;
  // PA-191 / PA-263: Coordinate mic & TTS ownership across panes and windows
  // sharing `chatId` so standalone full-page tabs keep playing in-flight TTS
  // across tab switches while hidden embedded panels and duplicate copies stay
  // silent and never double-capture the mic.
  const voiceOwnerRef = useRef<VoiceOwnerHandle | null>(null);
  const voiceOwnedRef = useRef(!embedded || active);
  const [voiceOwned, setVoiceOwned] = useState(() => !embedded || active);
  useEffect(() => {
    const handle = voiceOwners.register(
      `planner:${chatId}`,
      { active, embedded },
      () => {
        const owned = handle.ownsVoice();
        voiceOwnedRef.current = owned;
        setVoiceOwned(owned);
        if (!owned) ttsQueueRef.current?.stop();
      },
    );
    voiceOwnerRef.current = handle;
    const initialOwned = handle.ownsVoice();
    voiceOwnedRef.current = initialOwned;
    setVoiceOwned(initialOwned);
    if (!initialOwned) ttsQueueRef.current?.stop();
    return () => {
      handle.release();
      if (voiceOwnerRef.current === handle) voiceOwnerRef.current = null;
      voiceOwnedRef.current = false;
      setVoiceOwned(false);
    };
  }, [chatId]);

  useEffect(() => {
    const handle = voiceOwnerRef.current;
    if (!handle) {
      const fallbackOwned = !embedded || active;
      voiceOwnedRef.current = fallbackOwned;
      setVoiceOwned(fallbackOwned);
      if (!fallbackOwned) ttsQueueRef.current?.stop();
      return;
    }
    handle.update({ active, embedded });
    const owned = handle.ownsVoice();
    voiceOwnedRef.current = owned;
    setVoiceOwned(owned);
    if (!owned) ttsQueueRef.current?.stop();
  }, [active, embedded]);
  // PA-36: this page had no "gone" detection at all before — a deleted chat
  // silently rendered as `chat === null` / "Untitled chat" with an empty
  // transcript, same failure shape `ChatPreviewPage`'s own `missing` state
  // exists to catch for a coding-agent conversation. `plannerChatHistory`
  // 404s once the chat's DB row is gone (`PlannerChatService.history` calls
  // `requireChat`), which is the reliable signal — `listPlannerChats()`
  // returns every chat with no pagination, so a chat missing from it is
  // never just "aged out of a poll window" the way a project conversation
  // can be.
  const [missing, setMissing] = useState(false);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleInput, setTitleInput] = useState('');
  const [contextPreview, setContextPreview] = useState<PlannerContextPreviewResponse | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewLoading, setPreviewLoading] = useState(false);
  // PA-59: which system-prompt sections are expanded past their one-line
  // collapsed view — a plain `Set` keyed by section id, mirroring `ToolCard`'s
  // own per-item `open` convention but for several independent rows in one
  // panel rather than one row's own single toggle.
  const [expandedSections, setExpandedSections] = useState<Set<string>>(() => new Set());
  const toggleSection = useCallback((id: string) => {
    setExpandedSections((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const refreshSubagents = useCallback(async () => {
    try {
      const { subagents: list, plannerChats: pList } = await api.listPlannerChatSubagents(chatId);
      setSubagents(list);
      setPlannerSubagents(pList ?? []);
    } catch {
      // ignore
    }
  }, [api, chatId]);

  const refreshChatMeta = useCallback(async () => {
    try {
      const latest = await api.getPlannerChat(chatId);
      setChat(latest);
    } catch {
      // ignore
    }
  }, [api, chatId]);

  const handleCancelWakeTimer = useCallback(() => {
    setCancellingTimer(true);
    void (async () => {
      try {
        await api.interruptPlannerChat(chatId);
        setChat((prev) => (prev ? { ...prev, pendingWakeTimer: null } : prev));
        await refreshChatMeta();
      } catch (err) {
        onApiError(err);
      } finally {
        setCancellingTimer(false);
      }
    })();
  }, [api, chatId, onApiError, refreshChatMeta]);

  const [docWorkspaces, setDocWorkspaces] = useState<DocWorkspace[]>([]);
  const [docWorkspaceEntries, setDocWorkspaceEntries] = useState<DocFileEntry[]>([]);
  const [docWorkspaceProgress, setDocWorkspaceProgress] = useState<DocWorkspaceExtractionProgress>({
    total: 0,
    completed: 0,
    extracting: 0,
    failed: 0,
    scanned: 0,
  });
  const [docWorkspaceLoading, setDocWorkspaceLoading] = useState(false);
  const [docWorkspaceError, setDocWorkspaceError] = useState<string | null>(null);
  const [workspacePanelOpen, setWorkspacePanelOpen] = useState(false);
  const [workspaceMenuOpen, setWorkspaceMenuOpen] = useState(false);
  const [workspacePickerOpen, setWorkspacePickerOpen] = useState(false);
  const workspaceMenuRef = useRef<HTMLDivElement>(null);

  const attachedDocWorkspaceId = chat?.docWorkspaceId ?? null;
  const attachedDocWorkspace = useMemo(
    () =>
      attachedDocWorkspaceId
        ? docWorkspaces.find((w) => w.id === attachedDocWorkspaceId) ?? null
        : null,
    [docWorkspaces, attachedDocWorkspaceId],
  );

  // PA-191: Monotonic generation bumped on every local auto-approve toggle so
  // an in-flight workspace fetch started before that toggle is ignored instead
  // of reverting the standing auto-approve disclosure back to stale `false`.
  const localMutationGenRef = useRef(0);

  const refreshDocWorkspaces = useCallback(async () => {
    const reqGen = localMutationGenRef.current;
    try {
      const res = await api.listDocWorkspaces();
      if (!shouldApplyWorkspaceFetch(reqGen, localMutationGenRef.current)) return;
      setDocWorkspaces(res.workspaces);
    } catch {
      // ignore
    }
  }, [api]);

  const refreshDocWorkspaceFiles = useCallback(async () => {
    if (!attachedDocWorkspaceId) {
      setDocWorkspaceEntries([]);
      setDocWorkspaceProgress({ total: 0, completed: 0, extracting: 0, failed: 0, scanned: 0 });
      return;
    }
    const reqGen = localMutationGenRef.current;
    setDocWorkspaceLoading(true);
    setDocWorkspaceError(null);
    try {
      const res = await api.listDocWorkspaceFiles(attachedDocWorkspaceId);
      setDocWorkspaceEntries(res.entries);
      setDocWorkspaceProgress(res.progress);
      if (shouldApplyWorkspaceFetch(reqGen, localMutationGenRef.current)) {
        setDocWorkspaces((prev) => {
          const exists = prev.some((w) => w.id === res.workspace.id);
          return exists ? prev.map((w) => (w.id === res.workspace.id ? res.workspace : w)) : [...prev, res.workspace];
        });
      }
    } catch (err) {
      setDocWorkspaceError(err instanceof Error ? err.message : String(err));
    } finally {
      setDocWorkspaceLoading(false);
    }
  }, [api, attachedDocWorkspaceId]);

  useEffect(() => {
    void refreshDocWorkspaces();
  }, [refreshDocWorkspaces]);

  useEffect(() => {
    void refreshDocWorkspaceFiles();
  }, [refreshDocWorkspaceFiles]);

  // PA-191: Sync local vault auto-approve toggles from `NotesVaultPage` into
  // `docWorkspaces` immediately and bump `localMutationGenRef` so any older
  // in-flight fetch cannot overwrite the new local toggle.
  const prevVaultAutoApproveRef = useRef<{ autoApproveEdits: boolean; versionStoreAvailable: boolean } | null>(null);
  useEffect(() => {
    if (!lockedDocWorkspaceId || !vaultInfo) return;
    const prev = prevVaultAutoApproveRef.current;
    prevVaultAutoApproveRef.current = {
      autoApproveEdits: vaultInfo.autoApproveEdits,
      versionStoreAvailable: vaultInfo.versionStoreAvailable,
    };
    if (!prev) return;
    if (
      prev.autoApproveEdits === vaultInfo.autoApproveEdits &&
      prev.versionStoreAvailable === vaultInfo.versionStoreAvailable
    ) {
      return;
    }
    localMutationGenRef.current += 1;
    setDocWorkspaces((list) => {
      const existing = list.find((w) => w.id === lockedDocWorkspaceId);
      if (
        !existing ||
        (existing.autoApproveEdits === vaultInfo.autoApproveEdits &&
          (existing.versionStoreAvailable !== false) === vaultInfo.versionStoreAvailable)
      ) {
        return list;
      }
      return list.map((w) =>
        w.id === lockedDocWorkspaceId
          ? {
              ...w,
              autoApproveEdits: vaultInfo.autoApproveEdits,
              versionStoreAvailable: vaultInfo.versionStoreAvailable,
            }
          : w,
      );
    });
  }, [lockedDocWorkspaceId, vaultInfo?.autoApproveEdits, vaultInfo?.versionStoreAvailable]);

  // PA-191: Propagate fresher server workspace flags back up to `NotesVaultPage`
  // when auto-approve was changed from a full-page chat or another device.
  const onDocWorkspaceSyncedRef = useRef(onDocWorkspaceSynced);
  onDocWorkspaceSyncedRef.current = onDocWorkspaceSynced;
  useEffect(() => {
    if (!lockedDocWorkspaceId || !attachedDocWorkspace || attachedDocWorkspace.id !== lockedDocWorkspaceId) return;
    const freshAuto = attachedDocWorkspace.autoApproveEdits;
    const freshVersionStore = attachedDocWorkspace.versionStoreAvailable !== false;
    if (
      vaultInfo &&
      vaultInfo.autoApproveEdits === freshAuto &&
      vaultInfo.versionStoreAvailable === freshVersionStore
    ) {
      return;
    }
    onDocWorkspaceSyncedRef.current?.({
      autoApproveEdits: freshAuto,
      versionStoreAvailable: freshVersionStore,
    });
  }, [
    lockedDocWorkspaceId,
    attachedDocWorkspace?.id,
    attachedDocWorkspace?.autoApproveEdits,
    attachedDocWorkspace?.versionStoreAvailable,
    vaultInfo?.autoApproveEdits,
    vaultInfo?.versionStoreAvailable,
  ]);

  // Poll while background document extraction is active
  useEffect(() => {
    if (!attachedDocWorkspaceId || docWorkspaceProgress.extracting === 0) return;
    const timer = setInterval(() => {
      void refreshDocWorkspaceFiles();
    }, 2500);
    return () => clearInterval(timer);
  }, [attachedDocWorkspaceId, docWorkspaceProgress.extracting, refreshDocWorkspaceFiles]);

  useEffect(() => {
    if (!workspaceMenuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (!workspaceMenuRef.current?.contains(e.target as Node)) setWorkspaceMenuOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [workspaceMenuOpen]);

  const handleAttachWorkspace = useCallback(
    async (nextWorkspaceId: string | null) => {
      setWorkspaceMenuOpen(false);
      try {
        const updated = await api.updatePlannerChat(chatId, { docWorkspaceId: nextWorkspaceId });
        setChat(updated);
        if (nextWorkspaceId) {
          setArtifactsOpen(false);
          setWorkspacePanelOpen(true);
        } else {
          setWorkspacePanelOpen(false);
        }
      } catch (err) {
        onApiError(err);
        setError(err instanceof ApiError ? err.message : 'Could not update chat workspace.');
      }
    },
    [api, chatId, onApiError],
  );

  const handleCreateAndAttachWorkspace = useCallback(
    async (pickedPath: string, opts?: { create?: boolean }) => {
      setWorkspacePickerOpen(false);
      try {
        const created = await api.createDocWorkspace({
          path: pickedPath,
          ...(opts?.create ? { createPath: true } : {}),
        });
        setDocWorkspaces((prev) => [...prev, created]);
        const updated = await api.updatePlannerChat(chatId, { docWorkspaceId: created.id });
        setChat(updated);
        setArtifactsOpen(false);
        setWorkspacePanelOpen(true);
      } catch (err) {
        onApiError(err);
        setError(err instanceof ApiError ? err.message : 'Could not create document workspace.');
      }
    },
    [api, chatId, onApiError],
  );

  const handleUseInChat = useCallback((relPath: string) => {
    const seq = ++reviewSeqRef.current;
    setReviewText((prev) => ({
      items: [...(prev?.items ?? []), { text: `@${relPath}`, seq }],
    }));
  }, []);

  const [workspaceCompareTarget, setWorkspaceCompareTarget] = useState<{
    relPath: string;
    versionId?: string;
    seq: number;
  } | null>(null);
  const compareTargetSeqRef = useRef(0);
  const handleOpenChangedFileCompare = useCallback(
    (file: { workspaceId?: string; relPath: string; versionId?: string } | string, versionId?: string) => {
      const rPath = typeof file === 'string' ? file : file.relPath;
      const vId = typeof file === 'string' ? versionId : file.versionId;
      setArtifactsOpen(false);
      setWorkspacePanelOpen(true);
      const seq = ++compareTargetSeqRef.current;
      setWorkspaceCompareTarget({ relPath: rPath, versionId: vId, seq });
    },
    [],
  );

  const [undoingTurnId, setUndoingTurnId] = useState<string | null>(null);
  const [pendingUndoConflict, setPendingUndoConflict] = useState<{
    turnId: string;
    conflicts: UndoTurnConflict[];
  } | null>(null);

  const handleUndoTurn = useCallback(
    async (turnId: string, confirm = false) => {
      setUndoingTurnId(turnId);
      setError(null);
      try {
        const res = await api.undoPlannerTurn(chatId, turnId, confirm ? { confirm: true } : {});
        await refreshDocWorkspaceFiles();
        if (!res.ok && res.skippedConflicts.length > 0 && !confirm) {
          setPendingUndoConflict({ turnId, conflicts: res.skippedConflicts });
          return;
        }
        setPendingUndoConflict(null);
        setTranscript((prev) => (prev ? markTurnUndone(prev, turnId) : prev));
        onUndoTurnCompleted?.();
      } catch (err) {
        onApiError(err);
        setError(err instanceof ApiError ? err.message : 'Could not undo turn.');
      } finally {
        setUndoingTurnId(null);
      }
    },
    [api, chatId, onApiError, refreshDocWorkspaceFiles, onUndoTurnCompleted],
  );

  const workspaceFilePaths = useMemo(() => {
    if (vaultFiles && vaultFiles.length > 0) return vaultFiles;
    return docWorkspaceEntries.filter((e) => !e.isDir).map((e) => e.path);
  }, [vaultFiles, docWorkspaceEntries]);

  // Freeze autocomplete vocabulary/tail extraction while streaming so every
  // token doesn't re-run regex extraction and rebuild PromptBox's completion
  // vocabulary; refreshes as soon as the turn settles.
  const settledItemsRef = useRef<{ chatId: string; items: TranscriptItem[] }>({
    chatId,
    items: transcript?.items ?? [],
  });
  const plannerStreaming = (chat?.busy ?? false) || (transcript?.busy ?? false);
  const currentTranscriptItems = transcript?.items ?? [];
  if (
    settledItemsRef.current.chatId !== chatId ||
    !plannerStreaming ||
    (settledItemsRef.current.items.length === 0 && currentTranscriptItems.length > 0)
  ) {
    settledItemsRef.current = { chatId, items: currentTranscriptItems };
  }
  const settledTranscriptItems = settledItemsRef.current.items;

  const vocabularySources = useMemo<Omit<VocabularySources, 'commands'>>(() => {
    const extracted = extractTranscriptVocabulary(
      settledTranscriptItems,
      transcript?.files ?? [],
      null,
    );
    const titleJira = chat?.title ? extractJiraKeys(chat.title) : [];
    return {
      sessionFiles: extracted.files,
      symbols: extracted.symbols,
      branches: extracted.branches,
      jiraKeys: [...titleJira, ...extracted.jiraKeys],
    };
  }, [settledTranscriptItems, transcript?.files, chat?.title]);

  const lastAssistantReply = useMemo(
    () => extractLastAssistantReply(settledTranscriptItems),
    [settledTranscriptItems],
  );
  const autocompleteTail = useMemo(
    () => extractConversationTailForAutocomplete(settledTranscriptItems),
    [settledTranscriptItems],
  );
  useEffect(() => {
    if (!active || embedded || !chat?.title) return;
    const scopeKey = `planner:${chatId}`;
    reportActiveWindowContextTitle({
      scopeKey,
      title: chat.title,
    });
    return () => {
      clearActiveWindowContextTitle(scopeKey);
    };
  }, [active, embedded, chatId, chat?.title]);
  const autocompleteTarget = useMemo(() => ({ chatId }), [chatId]);

  const refreshArtifacts = useCallback(async () => {
    setArtifactsLoading(true);
    setArtifactsError(null);
    try {
      const res = await api.listPlannerChatArtifacts(chatId);
      setArtifacts(res.artifacts);
    } catch (err) {
      setArtifactsError(err instanceof Error ? err.message : String(err));
    } finally {
      setArtifactsLoading(false);
    }
  }, [api, chatId]);

  useEffect(() => {
    if (artifactsOpen) {
      void refreshArtifacts();
    }
  }, [artifactsOpen, refreshArtifacts]);

  // Pre-fetch artifacts count for badge even when panel is closed, and re-fetch
  // whenever the chat's attached document workspace changes (PA-157).
  useEffect(() => {
    let cancelled = false;
    void api
      .listPlannerChatArtifacts(chatId)
      .then((res) => {
        if (!cancelled) setArtifacts(res.artifacts);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [api, chatId, attachedDocWorkspaceId]);

  const toggleArtifacts = useCallback(() => {
    setArtifactsOpen((prev) => {
      if (!prev) setWorkspacePanelOpen(false);
      return !prev;
    });
  }, []);

  const toggleWorkspacePanel = useCallback(() => {
    setWorkspacePanelOpen((prev) => {
      if (!prev) setArtifactsOpen(false);
      return !prev;
    });
  }, []);

  const handleOpenArtifact = useCallback(
    (artifact: PlannerArtifact) => {
      const inline = isViewableInline(artifact.name);
      const url = api.plannerChatArtifactFileUrl(chatId, artifact.name, !inline);
      window.open(url, '_blank', 'noopener,noreferrer');
    },
    [api, chatId],
  );

  const promptAttachFilesRef = useRef<((files: readonly File[]) => void) | null>(null);
  const handleQuickLookAnnotatedFile = useCallback((file: File) => {
    promptAttachFilesRef.current?.([file]);
  }, []);

  const handleQuickLookArtifact = useCallback(
    (artifact: PlannerArtifact) => {
      if (!nativeBridge.capabilities.quickLook) return;
      const mimeType = inferQuickLookMimeType(artifact.name);
      if (!mimeType) return;
      const url = api.plannerChatArtifactFileUrl(chatId, artifact.name, false);
      void nativeBridge
        .openQuickLook({
          url,
          filename: artifact.name,
          mimeType,
          allowMarkup: supportsQuickLookMarkup(mimeType),
        })
        .then((result) => {
          if (result.status === 'done') {
            const annotated = quickLookResultToFile(result);
            if (annotated) {
              promptAttachFilesRef.current?.([annotated]);
              setArtifactsOpen(false);
            }
          } else {
            const errMsg = describeQuickLookError(result);
            if (errMsg) setArtifactsError(errMsg);
          }
        });
    },
    [api, chatId],
  );

  const handleDownloadArtifact = useCallback(
    (artifact: PlannerArtifact) => {
      const url = api.plannerChatArtifactFileUrl(chatId, artifact.name, true);
      const a = document.createElement('a');
      a.href = url;
      a.download = artifact.name;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
    },
    [api, chatId],
  );

  const handleDeleteArtifact = useCallback(async () => {
    if (!pendingDeleteArtifact) return;
    setDeletingArtifact(true);
    try {
      await api.deletePlannerChatArtifact(chatId, pendingDeleteArtifact.name);
      setPendingDeleteArtifact(null);
      await refreshArtifacts();
    } catch (err) {
      setArtifactsError(err instanceof Error ? err.message : String(err));
    } finally {
      setDeletingArtifact(false);
    }
  }, [api, chatId, pendingDeleteArtifact, refreshArtifacts]);

  const handleCleanAllArtifacts = useCallback(async () => {
    setDeletingArtifact(true);
    try {
      await api.deleteAllPlannerChatArtifacts(chatId);
      setConfirmCleanAll(false);
      await refreshArtifacts();
    } catch (err) {
      setArtifactsError(err instanceof Error ? err.message : String(err));
    } finally {
      setDeletingArtifact(false);
    }
  }, [api, chatId, refreshArtifacts]);

  const removeCodingSubagent = useCallback(
    async (subagent: SessionInfo, e: React.MouseEvent): Promise<void> => {
      e.preventDefault();
      e.stopPropagation();
      try {
        setSubagents((prev) => prev.filter((s) => s.id !== subagent.id));
        await api.removeChat({ sessionId: subagent.id, conversationId: subagent.agentSessionId ?? undefined });
        if (subagent.status === 'running' || subagent.status === 'starting') {
          await api.deleteSession(subagent.id).catch(() => {});
        }
      } catch (err) {
        onApiError(err);
      } finally {
        void refreshSubagents();
      }
    },
    [api, onApiError, refreshSubagents],
  );

  const removePlannerSubagent = useCallback(
    async (subChatId: string, e: React.MouseEvent): Promise<void> => {
      e.preventDefault();
      e.stopPropagation();
      try {
        setPlannerSubagents((prev) => prev.filter((c) => c.id !== subChatId));
        await api.deletePlannerChat(subChatId);
      } catch (err) {
        onApiError(err);
      } finally {
        void refreshSubagents();
      }
    },
    [api, onApiError, refreshSubagents],
  );

  const load = useCallback(async () => {
    loadingRef.current = true;
    liveEventsBuffer.current = [];
    try {
      const [{ chats }, { models: modelList }, { providers: providerList }, { events }, subagentData] =
        await Promise.all([
          api.listPlannerChats(),
          api.listPlannerModels(),
          api.listPlannerProviders().catch(() => ({ providers: [] as PlannerProvider[] })),
          api.plannerChatHistory(chatId),
          api.listPlannerChatSubagents(chatId).catch(() => ({ subagents: [], plannerChats: [] })),
        ]);
      let found = chats.find((c) => c.id === chatId) ?? null;
      if (!found) {
        try {
          found = await api.getPlannerChat(chatId);
        } catch {
          // not found
        }
      }
      setChat(found);
      setMissing(found === null);
      setModels(modelList);
      setProviders(providerList);
      setQueued(found?.queuedPrompts ?? []);
      // PA-76: Replay any live events that arrived via SSE while the history fetch was in flight
      const inFlight = liveEventsBuffer.current;
      liveEventsBuffer.current = [];
      const baseTranscript = foldPlannerHistoryAndBuffer(eventDeduperRef.current, events, inFlight);
      setTranscript(baseTranscript);
      setSubagents(subagentData.subagents ?? []);
      setPlannerSubagents(subagentData.plannerChats ?? []);
      setError(null);
    } catch (err) {
      onApiError(err);
      if (err instanceof ApiError && err.status === 404) {
        setMissing(true);
      } else {
        setError(err instanceof ApiError ? err.message : 'Could not load this chat.');
      }
    } finally {
      loadingRef.current = false;
      liveEventsBuffer.current = [];
    }
  }, [chatId, onApiError]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!shouldStream) return;
    const timer = setInterval(() => {
      void refreshSubagents();
      void refreshChatMeta();
    }, 5000);
    return () => clearInterval(timer);
  }, [shouldStream, refreshSubagents, refreshChatMeta]);

  // PA-36: closes this tab (desktop) or navigates back to the Pocket Agent
  // list (phone) as soon as the chat is confirmed gone — same auto-close
  // `SessionRoute`/`ChatPreviewPage` fire for a deleted session/conversation.
  // No manual click required, which is the fix for a tab restored from
  // `open-tabs-pref` after the owning chat was deleted.
  useEffect(() => {
    if (missing) onBack();
  }, [missing, onBack]);

  const changeModel = (modelId: string): void => {
    if (!modelId) return;
    void (async () => {
      try {
        const updated = await api.updatePlannerChat(chatId, { modelId });
        setChat(updated);
      } catch (err) {
        onApiError(err);
        setError(err instanceof ApiError ? err.message : 'Could not change the model.');
      }
    })();
  };

  const changeEffort = (effort: EffortLevel | null): void => {
    void (async () => {
      try {
        const updated = await api.updatePlannerChat(chatId, {
          effort,
          ...(effort !== null && effort !== 'off' ? { thinking: true } : {}),
        });
        setChat(updated);
      } catch (err) {
        onApiError(err);
        setError(err instanceof ApiError ? err.message : 'Could not change effort.');
      }
    })();
  };

  const toggleThinking = (): void => {
    const nextThinking = chat?.thinkingEnabled === false ? true : false;
    void (async () => {
      try {
        const updated = await api.updatePlannerChat(chatId, { thinking: nextThinking });
        setChat(updated);
      } catch (err) {
        onApiError(err);
        setError(err instanceof ApiError ? err.message : 'Could not toggle thinking.');
      }
    })();
  };

  const startEditingTitle = (): void => {
    setTitleInput(chat?.title ?? '');
    setEditingTitle(true);
  };

  /** Empty input clears the title back to "Untitled chat" rather than being
      rejected — the same "empty string means unset" convention this app's
      other nullable-text settings use, and it's a deliberate way back out of
      a bad auto-generated title if the user doesn't want to type a new one. */
  const saveTitle = (): void => {
    setEditingTitle(false);
    const trimmed = titleInput.trim();
    if (trimmed === (chat?.title ?? '')) return;
    void (async () => {
      try {
        const updated = await api.updatePlannerChat(chatId, { title: trimmed || null });
        setChat(updated);
      } catch (err) {
        onApiError(err);
        setError(err instanceof ApiError ? err.message : 'Could not rename this chat.');
      }
    })();
  };

  const onTurnCompleteRef = useRef(onTurnComplete);
  useEffect(() => {
    onTurnCompleteRef.current = onTurnComplete;
  }, [onTurnComplete]);

  /** PA-215: count of active POST/approval/browser-help streams owned by THIS
      tab, so observer `text_delta`/`thinking_delta` frames are skipped while
      this tab is already reading the active turn stream directly (preventing
      doubled tokens), and applied live whenever an external trigger (Page
      Watch, Telegram, cron, another tab) drives the turn. */
  const activeStreamCountRef = useRef(0);

  /** Folds one streamed event into the live transcript — same reducer a
      structured session's WebSocket events go through. */
  const handleStreamEvent = useCallback(
    (event: AgentEvent, source: PlannerStreamSource): void => {
      if (
        !acceptPlannerStreamDelta(
          eventDeduperRef.current,
          event,
          source,
          activeStreamCountRef.current,
        )
      ) {
        return;
      }
      if (event.kind === 'tts_audio') {
        if (voiceOwnedRef.current) {
          ttsQueueRef.current?.enqueue(event.chunk.data, event.chunk.sampleRateHz);
        }
        return;
      }
      // PA-122: a snapshot of the queue, not part of the transcript.
      if (event.kind === 'prompt_queue') {
        setQueued(event.prompts);
        return;
      }
      // PA-96: a call Gemini made was parked on approval and a human just
      // decided it. The resolution stream and the observer stream both carry
      // this event; the controller relays it once and ignores the repeat.
      if (event.kind === 'tool_result') {
        geminiRef.current?.relayApprovalOutcome(event.toolUseId, event.content, event.isError);
      }
      if (loadingRef.current) {
        liveEventsBuffer.current.push(event);
      }
      const key = eventKey(event);
      if (key) {
        if (isPlannerEventSeen(eventDeduperRef.current, key)) return;
        markPlannerEventSeen(eventDeduperRef.current, key);
      }
      setTranscript((prev) => applyPlannerStreamEvent(prev ?? emptyTranscript(), event));
      if (event.kind === 'user_prompt') {
        setChat((prev) => (prev ? { ...prev, busy: true } : null));
      } else if (event.kind === 'permission_request') {
        nativeBridge.haptic('warning');
        pipelineVoiceHudRef.current?.reportTurnEvent('pending-approval');
        nativeBridge.announceStatusCue({
          kind: 'approval-needed',
          ...(endpoint.id !== 'local' ? { hostLabel: endpoint.id } : {}),
        });
      } else if (event.kind === 'turn_complete') {
        nativeBridge.haptic('success');
        pipelineVoiceHudRef.current?.reportTurnEvent('turn-complete');
        if (
          pipelineVoiceHudRef.current &&
          !ttsQueueRef.current?.isPlaying() &&
          !ttsQueueRef.current?.isPaused()
        ) {
          pipelineVoiceHudRef.current.reportPhase('listening');
        }
        nativeBridge.announceStatusCue({
          kind: 'agent-finished',
          ...(endpoint.id !== 'local' ? { hostLabel: endpoint.id } : {}),
        });
        setSending(false);
        setTurnsFinished((n) => n + 1);
        setChat((prev) => (prev ? { ...prev, busy: false } : null));
        onTurnCompleteRef.current?.();
        void refreshSubagents();
        void refreshArtifacts();
        void refreshDocWorkspaceFiles();
        void (async () => {
          try {
            const { chats } = await api.listPlannerChats();
            const found = chats.find((c) => c.id === chatId);
            if (found) setChat(found);
          } catch {
            // ignore
          }
        })();
      }
    },
    [chatId, refreshSubagents, refreshArtifacts, refreshDocWorkspaceFiles],
  );

  const onActiveStreamEvent = useCallback(
    (event: AgentEvent): void => handleStreamEvent(event, 'active'),
    [handleStreamEvent],
  );

  const onObserverStreamEvent = useCallback(
    (event: AgentEvent): void => handleStreamEvent(event, 'observer'),
    [handleStreamEvent],
  );

  useEffect(() => {
    if (!shouldStream) return;
    const unsubscribe = api.subscribePlannerChatEvents(chatId, onObserverStreamEvent);
    return () => {
      unsubscribe();
    };
  }, [chatId, shouldStream, onObserverStreamEvent]);

  // PA-76 + PA-191: Refetch chat, transcript, and attached doc workspace state
  // when the tab or vault panel becomes active/visible again so standing
  // disclosures (like auto-approve edits) reflect any changes made elsewhere.
  const wasStreaming = useRef(shouldStream);
  useEffect(() => {
    if (shouldStream && !wasStreaming.current) {
      void load();
      void refreshDocWorkspaces();
      void refreshDocWorkspaceFiles();
    }
    wasStreaming.current = shouldStream;
  }, [shouldStream, load, refreshDocWorkspaces, refreshDocWorkspaceFiles]);

  const pending = transcript?.pending[0] ?? null;
  // PA-178: this chat's shared browser, and any request for a person to use it.
  const browserHelp = transcript?.browserHelp[0] ?? null;
  const sharedBrowser = useBrowserScope({ plannerChatId: chatId }, browserHelp?.id ?? null);
  const openBrowser = useOpenBrowser();

  /** PA-136: files are uploaded as soon as they are attached. */
  const uploadFile = useCallback(
    (file: File, signal: AbortSignal) => api.uploadAttachment(file, signal),
    [api],
  );
  /** An upload lands under the workspace's `artifacts/`, or in the attached
      document workspace's inbox directory. */
  const attachmentHref = useCallback(
    (relPath: string): string | null => {
      if (relPath.startsWith('artifacts/')) {
        return api.plannerChatArtifactFileUrl(chatId, relPath.slice('artifacts/'.length), true);
      }
      if (attachedDocWorkspaceId) {
        return api.docWorkspaceFileDownloadUrl(attachedDocWorkspaceId, relPath, false);
      }
      return null;
    },
    [api, chatId, attachedDocWorkspaceId],
  );

  /** An `artifact:<name>` reference in a reply: opened inline (not as a
      download) so an image can be an `<img>` and anything else opens in a tab.
      The route resolves the name against this chat's artifact folders —
      including a document workspace's `outputs/` — and re-checks containment. */
  const artifactHref = useCallback(
    (name: string): string | null => api.plannerChatArtifactFileUrl(chatId, name, false),
    [api, chatId],
  );

  // PA-122: resolve the active model so we can warn about image support.
  const effectiveModelRef = chat?.lastModelId ?? agentDefaultModelId;
  const selectedModel =
    (effectiveModelRef
      ? models.find((m) => m.id === effectiveModelRef || m.modelId === effectiveModelRef)
      : undefined) ??
    models.find((m) => plannerModelHasCapability(m, 'chat')) ??
    models[0] ??
    null;
  const isDirectImageSelected = Boolean(
    selectedModel &&
      plannerModelHasCapability(selectedModel, 'image') &&
      !plannerModelHasCapability(selectedModel, 'chat'),
  );
  const imageNote =
    selectedModel &&
    !isDirectImageSelected &&
    !plannerModelSupportsImages(selectedModel.modelId, selectedModel.supportsImages)
      ? `${selectedModel.label} cannot read images — it will see a note instead. Pick a vision model to have it look.`
      : null;
  const isChatBusy = sending || (chat?.busy ?? false) || (transcript?.busy ?? false);
  const isChatWaiting = Boolean(chat && isPlannerChatWaiting(chat));

  useEffect(() => {
    onStatusChange?.({
      busy: isChatBusy,
      waiting: isChatWaiting,
      awaitingApproval: (transcript?.pending.length ?? 0) > 0,
      title: chat?.title ?? null,
    });
  }, [onStatusChange, isChatBusy, isChatWaiting, transcript?.pending.length, chat?.title]);

  useAgentTurnLiveActivity({
    kind: 'planner',
    targetId: chatId,
    hostId: hubHostId,
    busy: isChatBusy,
    awaitingApproval: (transcript?.pending.length ?? 0) > 0,
    pendingApprovals: transcript?.pending.length ?? 0,
  });

  // PA-348: Report pending approvals from background Pocket Agent tabs to the
  // native glass approval banner immediately.
  useEffect(() => {
    const reportedIds: string[] = [];
    const pending = transcript?.pending ?? [];
    if (!active && pending.length > 0) {
      const hostSegment = hubHostId ?? (endpoint.id !== 'local' ? endpoint.id : undefined);
      const url = buildApprovalBannerUrl('pocket', chatId, hostSegment);
      for (const req of pending) {
        reportedIds.push(req.id);
        reportMountedPendingApproval({
          approvalId: req.id,
          sessionId: chatId,
          ...(hostSegment ? { hostId: hostSegment } : {}),
          agentKind: 'pocket',
          url,
        });
      }
    }
    return () => {
      for (const id of reportedIds) {
        clearMountedPendingApproval(id);
      }
    };
  }, [active, transcript?.pending, chatId, hubHostId, endpoint.id]);

  const effectiveAutoApproveWorkspace = resolveEffectiveAutoApproveWorkspace(
    attachedDocWorkspace,
    vaultInfo,
    lockedDocWorkspaceId,
    attachedDocWorkspaceId,
  );
  // PA-99: PromptBox manages its own busy state (swapping send into stop).
  // PA-122: no longer disabled while an approval is pending — a message typed
  // then is queued behind the approval, which still waits for its own answer.
  const disabled = false;

  /** PA-122: a message for a busy chat goes into its queue, and is read by
      the agent after its current step (or as the next turn). */
  const queueMessage = (
    content: string,
    image?: PromptImage,
    attachments?: string[],
    selectionAnchor?: NoteSelectionAnchor | null,
  ): boolean => {
    setError(null);
    void (async () => {
      try {
        const res = await api.queuePlannerPrompt(chatId, {
          content,
          image,
          ...(attachments && attachments.length > 0 ? { attachments } : {}),
          voiceMode: pipelineLiveActive,
          ...(selectionAnchor ? { selectionAnchor } : {}),
        });
        setQueued(res.queuedPrompts);
      } catch (err) {
        onApiError(err);
        setError(err instanceof ApiError ? err.message : 'Could not queue your message. It was not sent.');
      }
    })();
    return true;
  };

  const cancelQueued = (promptId: string): void => {
    setQueued((prev) => prev.filter((q) => q.id !== promptId));
    void (async () => {
      try {
        await api.cancelQueuedPlannerPrompt(chatId, promptId);
      } catch (err) {
        onApiError(err);
        // Most likely delivered a moment ago; the next snapshot is the truth.
        if (!(err instanceof ApiError && err.status === 404)) {
          setError(err instanceof ApiError ? err.message : 'Could not cancel that message.');
        }
      }
    })();
  };

  /** `PromptBox.onSend` is synchronous by contract (see its own props doc):
      a `true` return clears the composer immediately, matching how a real
      session's prompt clears on submit rather than waiting for a reply. */
  const handleSend = (content: string, image?: PromptImage, attachments?: string[]): boolean => {
    const trimmed = content.trim();
    const files = attachments ?? [];
    // A message carrying anything is a message, never a slash command.
    const hasMedia = !!image || files.length > 0;
    // PA-96: one model drives the chat at a time — while Gemini Live is on, a
    // typed message is Gemini's to answer, and the server records it in the
    // transcript as if it had been heard.
    if (geminiLive) {
      if (pending !== null || !trimmed) return false;
      if (image) {
        setError('Images cannot be sent while Gemini Live is on. Turn live mode off to attach one.');
        return false;
      }
      if (files.length > 0) {
        setError('Files cannot be sent while Gemini Live is on. Turn live mode off to attach one.');
        return false;
      }
      if (!trimmed.startsWith('/')) {
        if (!geminiRef.current?.sendText(trimmed)) {
          setError('Gemini Live is still connecting. Try again in a moment.');
          return false;
        }
        return true;
      }
    }
    if (!trimmed && !hasMedia) return false;
    // PA-284: Capture selection anchor provenance whenever this prompt carries
    // selection note-context (never sent to the LLM; persisted on `user_prompt`).
    const effectiveSelectionAnchor =
      parseNoteContextBlock(trimmed).noteContext?.selection
        ? buildEffectiveSelectionAnchor(noteContext)
        : null;
    if (isChatBusy || pending !== null) {
      // Slash commands act on the chat now; they are not messages to queue.
      if (!hasMedia && trimmed.startsWith('/')) return false;
      return queueMessage(trimmed, image, files, effectiveSelectionAnchor);
    }

    // Handle slash commands without sending to LLM:
    if (!hasMedia && (trimmed === '/clear' || trimmed === '/reset')) {
      void (async () => {
        try {
          await api.clearPlannerChatHistory(chatId);
          eventDeduperRef.current.seenPermanentKeys.clear();
          eventDeduperRef.current.seenEphemeralKeys.clear();
          eventDeduperRef.current.activeDeltaIds.clear();
          setTranscript({
            ...emptyTranscript(),
            items: [
              {
                type: 'notice',
                key: `reset_${Date.now()}`,
                level: 'info',
                text: 'Conversation cleared.',
              },
            ],
          });
          setPreviewOpen(false);
          setContextPreview(null);
        } catch (err) {
          onApiError(err);
          setError(err instanceof ApiError ? err.message : 'Could not clear conversation history.');
        }
      })();
      return true;
    }

    if (!hasMedia && trimmed === '/context') {
      togglePreview();
      return true;
    }

    // PA-121: `/compact [focus]`. One LLM call; the divider it produces comes
    // back with the reloaded history.
    if (!hasMedia && (trimmed === '/compact' || trimmed.startsWith('/compact '))) {
      const focus = trimmed.slice('/compact'.length).trim();
      const note = (text: string, level: 'info' | 'warn'): void =>
        setTranscript((prev) => ({
          ...(prev ?? emptyTranscript()),
          items: [...(prev ?? emptyTranscript()).items, { type: 'notice', key: `compact_${Date.now()}`, level, text }],
        }));
      note('Summarizing the conversation…', 'info');
      void (async () => {
        try {
          const result = await api.compactPlannerChat(chatId, focus || null);
          await load();
          if (!result.compacted) note(result.message, 'warn');
          setContextPreview(null);
        } catch (err) {
          onApiError(err);
          setError(err instanceof ApiError ? err.message : 'Could not compact the conversation.');
        }
      })();
      return true;
    }

    if (!hasMedia && trimmed === '/mcp') {
      void (async () => {
        try {
          const regList = await api.listMcpRegistries();
          let text = '';
          if (regList.registries.length === 0) {
            text = 'No MCP registries are currently configured. Add one in Settings → MCP Registries.';
          } else {
            text =
              'Available MCP Registries:\n\n' +
              regList.registries
                .map((r) => {
                  const status = r.lastError
                    ? `[Error: ${r.lastError}]`
                    : r.enabled
                      ? '[Enabled]'
                      : '[Disabled]';
                  return `• ${r.name} (${r.url}) ${status} — ${r.toolCount} tool${r.toolCount === 1 ? '' : 's'}`;
                })
                .join('\n');
          }
          setTranscript((prev) =>
            applyEvent(prev ?? emptyTranscript(), {
              kind: 'command_output',
              id: crypto.randomUUID(),
              text,
            }),
          );
        } catch (err) {
          onApiError(err);
          setError(err instanceof ApiError ? err.message : 'Could not load MCP registries.');
        }
      })();
      return true;
    }

    setSending(true);
    setError(null);
    // The server auto-titles an untitled chat from its first prompt (see
    // `PlannerChatService.sendMessage`'s doc comment) — the turn's own
    // streamed events don't carry the chat row itself, so this is the one
    // spot that needs to notice "this was the first message" and re-fetch
    // afterward for the new title to show up without a manual reload.
    const wasUntitled = chat?.title == null;
    const controller = new AbortController();
    sendAbortControllerRef.current = controller;
    void (async () => {
      activeStreamCountRef.current += 1;
      try {
        ttsQueueRef.current?.arm();
        await api.sendPlannerMessage(
          chatId,
          {
            content: trimmed,
            image,
            ...(files.length > 0 ? { attachments: files } : {}),
            voiceMode: pipelineLiveActive,
            effort: chat?.lastEffort ?? undefined,
            thinking: chat?.thinkingEnabled !== false,
            ...(effectiveSelectionAnchor ? { selectionAnchor: effectiveSelectionAnchor } : {}),
          },
          onActiveStreamEvent,
          controller.signal,
        );
        if (wasUntitled) {
          try {
            const updated = await api.getPlannerChat(chatId);
            setChat(updated);
          } catch {
            const { chats } = await api.listPlannerChats();
            setChat((prev) => chats.find((c) => c.id === chatId) ?? prev);
          }
        }
      } catch (err) {
        if (controller.signal.aborted || (err as Error)?.name === 'AbortError') return;
        // PA-122: a turn began on the server first (a subagent waking the
        // chat, say) — queue the message behind it instead of losing it.
        if (err instanceof ApiError && err.code === 'busy') {
          queueMessage(trimmed, image, files, effectiveSelectionAnchor);
          return;
        }
        onApiError(err);
        setError(
          err instanceof ApiError
            ? err.message
            : 'Could not reach Pocket Agent. Your message was not sent.',
        );
      } finally {
        activeStreamCountRef.current = Math.max(0, activeStreamCountRef.current - 1);
        if (sendAbortControllerRef.current === controller) {
          sendAbortControllerRef.current = null;
        }
        setSending(false);
        if (
          pipelineVoiceHudRef.current &&
          !ttsQueueRef.current?.isPlaying() &&
          !ttsQueueRef.current?.isPaused()
        ) {
          pipelineVoiceHudRef.current.reportPhase('listening');
        }
        void refreshSubagents();
        void refreshArtifacts();
        void refreshChatMeta();
      }
    })();
    return true;
  };

  const handleSendRef = useRef(handleSend);
  useEffect(() => {
    handleSendRef.current = handleSend;
  }, [handleSend]);

  const handleToggleGeminiLive = useCallback(
    (enabled: boolean) => {
      if (!enabled) {
        ttsQueueRef.current?.stop();
        geminiRef.current?.stopSpeaking();
      } else {
        // Inside the click, so iOS lets the playback context start.
        void unlockAudioContext();
        // PA-318: Starting Gemini Live yields any active Notes dictation session.
        voiceOwners.preemptExclusive();
        if (geminiMode) GeminiLiveController.prime();
        // PA-98: Turn off self-made pipeline if user switches to Gemini Live
        setPipelineLiveActive(false);
      }
      setGeminiLiveActive(enabled);
      if (geminiSelected && geminiAvailable) {
        setGeminiLivePref(enabled, chatId);
      }
    },
    [geminiMode, geminiSelected, geminiAvailable, chatId],
  );

  const handleTogglePipelineLive = useCallback(
    (enabled: boolean) => {
      if (!enabled) {
        ttsQueueRef.current?.stop();
      } else {
        // Inside the click, so iOS lets the playback context start.
        void unlockAudioContext();
        // PA-318: Starting live-listen yields any active Notes dictation session.
        voiceOwners.preemptExclusive();
        // PA-98: Turn off Gemini Live if user switches to self-made pipeline
        setGeminiLiveActive(false);
        if (geminiSelected && geminiAvailable) {
          setGeminiLivePref(false, chatId);
        }
      }
      setPipelineLiveActive(enabled);
    },
    [geminiSelected, geminiAvailable, chatId],
  );

  const handleStopSpeaking = useCallback(() => {
    ttsQueueRef.current?.stop();
    geminiRef.current?.stopSpeaking();
  }, []);

  // PA-353: Start or offer voice entry when opened via `pocketagent://voice`
  // (Control Center / Lock Screen Voice Assist control, deferred until unlock).
  // Strict no-op in regular browsers.
  useEffect(() => {
    if (!isNativeApp() || embedded || active === false) return;
    if (!voiceSettingsLoaded || liveSettingsLoadedForChatId !== chatId) return;

    const tryStartVoice = (): void => {
      if (!consumePendingPlannerChatVoiceStart(chatId)) return;
      if (isGeminiConfigured) {
        if (!geminiLiveActive) {
          handleToggleGeminiLive(true);
        }
      } else if (voiceEnabled) {
        if (!pipelineLiveActive) {
          handleTogglePipelineLive(true);
        }
      } else {
        showLiveListenNotice(
          'Voice mode is not configured yet. Configure Voice or Gemini Live in Providers & Models.',
        );
      }
    };

    tryStartVoice();
    return subscribePlannerChatVoiceStart((targetChatId) => {
      if (targetChatId === chatId) tryStartVoice();
    });
  }, [
    embedded,
    active,
    chatId,
    voiceSettingsLoaded,
    liveSettingsLoadedForChatId,
    isGeminiConfigured,
    geminiLiveActive,
    voiceEnabled,
    pipelineLiveActive,
    handleToggleGeminiLive,
    handleTogglePipelineLive,
    showLiveListenNotice,
  ]);

  const handleInterrupt = useCallback(() => {
    sendAbortControllerRef.current?.abort();
    sendAbortControllerRef.current = null;
    ttsQueueRef.current?.stop();
    void api.interruptPlannerChat(chatId).catch((err) => {
      onApiError(err);
    });
    setSending(false);
  }, [api, chatId, onApiError]);

  const [micVersion, setMicVersion] = useState(0);
  useEffect(() => {
    const onMicChange = (): void => setMicVersion((v) => v + 1);
    if (typeof window !== 'undefined') {
      window.addEventListener(MIC_CHANGE_EVENT, onMicChange);
    }
    return () => {
      if (typeof window !== 'undefined') {
        window.removeEventListener(MIC_CHANGE_EVENT, onMicChange);
      }
    };
  }, []);

  // PA-96: Gemini Live replaces the whole pipeline below for an agent set to
  // it — no VAD, no utterance harness, no live-stt, no `<speak>` talk-back.
  useEffect(() => {
    if (!geminiLive || !shouldStream || !voiceOwned) return;
    let cancelled = false;
    let voiceHud: NativeVoiceRegistration | null = null;
    let liveTurnSeq = 1;
    let speakingNow = false;
    const currentTurnId = (): string => `gl_${chatId.slice(0, 12)}_${liveTurnSeq}`;

    const controller = new GeminiLiveController({
      chatId,
      api,
      onState: (state) => {
        if (cancelled) return;
        setGeminiState(state);
        if (state === 'connecting') voiceHud?.reportPhase('connecting');
        else if (state === 'reconnecting') voiceHud?.reportPhase('reconnecting');
        else if (state === 'live') voiceHud?.reportPhase(speakingNow ? 'speaking' : 'listening');
        else voiceHud?.reportPhase('idle');
      },
      onHeard: (text) => {
        if (cancelled) return;
        setGeminiHeard(text);
        if (text.trim()) {
          voiceHud?.reportCaption({
            role: 'user',
            text,
            isFinal: false,
            turnId: currentTurnId(),
          });
        }
      },
      onSaid: (text) => {
        if (cancelled) return;
        setGeminiSaid(text);
        if (text.trim()) {
          voiceHud?.reportCaption({
            role: 'assistant',
            text,
            isFinal: false,
            turnId: currentTurnId(),
          });
        }
      },
      onLevel: (level) => {
        if (!cancelled) {
          setMicLevel(level);
          voiceHud?.reportLevel(level);
        }
      },
      onPlaybackLevel: (level) => {
        if (!cancelled) {
          voiceHud?.reportPlaybackLevel(level);
        }
      },
      onSpeaking: (speaking) => {
        if (cancelled) return;
        speakingNow = speaking;
        setIsSpeaking(speaking);
        voiceHud?.reportPhase(speaking ? 'speaking' : 'listening');
      },
      onTurnComplete: () => {
        if (cancelled) return;
        voiceHud?.reportTurnEvent('turn-complete');
        liveTurnSeq += 1;
      },
      onError: (message) => {
        if (cancelled) return;
        // A dead socket turns the mic indicator off (PA-83) rather than
        // leaving it looking like it is listening to nothing.
        setLiveListenError(message);
        setGeminiLiveActive(false);
      },
      onNotice: (message) => {
        if (cancelled) return;
        showLiveListenNotice(message);
        if (message.startsWith('Gemini Live turned off')) setGeminiLiveActive(false);
      },
    });
    geminiRef.current = controller;
    voiceHud = registerNativeVoiceSession({
      mode: 'gemini-live',
      getMuted: () => controller.isMuted,
      setMuted: (muted) => controller.setMuted(muted),
      stop: () => setGeminiLiveActive(false),
      interrupt: () => controller.stopSpeaking(),
    });
    setLiveListenError(null);
    controller.start().catch((err: unknown) => {
      if (cancelled) return;
      voiceHud?.unregister();
      voiceHud = null;
      setLiveListenError(err instanceof Error ? err.message : 'Could not start Gemini Live.');
      setGeminiLiveActive(false);
    });
    return () => {
      cancelled = true;
      voiceHud?.unregister();
      voiceHud = null;
      if (geminiRef.current === controller) geminiRef.current = null;
      void controller.stop();
      setGeminiState('stopped');
      setGeminiHeard('');
      setGeminiSaid('');
      setMicLevel(0);
      setIsSpeaking(false);
    };
  }, [geminiLive, shouldStream, voiceOwned, chatId, api, showLiveListenNotice, micVersion]);

  useEffect(() => {
    if (!pipelineLiveActive || !shouldStream || !voiceOwned) {
      if (!geminiLive) setMicLevel(0);
      return;
    }

    let controller: LiveListenController | null = null;
    let voiceHud: NativeVoiceRegistration | null = null;
    let cancelled = false;

    const start = async () => {
      ttsQueueRef.current?.arm();
      const ctrl = new LiveListenController({
        vad: vadOptionsRef.current,
        onUtterance: (utterance) => {
          if (!utterance.audioBase64) {
            ttsQueueRef.current?.resume();
            return;
          }
          void (async () => {
            try {
              const { text, words, durationSec } = await api.transcribeVoice(chatId, {
                data: utterance.audioBase64,
                durationMs: utterance.durationMs,
              });
              const trimmed = text.trim();
              if (!trimmed) {
                ttsQueueRef.current?.resume();
                return;
              }
              if (isSkipCommand(trimmed)) {
                ttsQueueRef.current?.stop();
                return;
              }
              const judgement = judgeUtterance({
                text,
                ...(words ? { words } : {}),
                ...(durationSec !== undefined ? { durationSec } : {}),
                durationMs: utterance.durationMs,
                ...(utterance.voicedMs !== undefined ? { voicedMs: utterance.voicedMs } : {}),
              });
              if (judgement.verdict === 'drop') {
                ttsQueueRef.current?.resume();
                showLiveListenNotice(`Ignored — ${judgement.reason}`);
                return;
              }
              if (judgement.verdict === 'review') {
                if (ttsQueueRef.current?.isPaused() || ttsQueueRef.current?.isPlaying()) {
                  ttsQueueRef.current?.stop();
                }
                const seq = reviewSeqRef.current++;
                setReviewText((prev) => ({ items: [...(prev?.items ?? []), { text: trimmed, seq }] }));
                showLiveListenNotice(`Parked for review — ${judgement.reason}`);
                return;
              }
              if (ttsQueueRef.current?.isPaused() || ttsQueueRef.current?.isPlaying()) {
                ttsQueueRef.current?.stop();
              }
              voiceHud?.reportCaption({ role: 'user', text: trimmed, isFinal: true });
              voiceHud?.reportPhase('thinking');
              handleSendRef.current(text);
            } catch (err) {
              ttsQueueRef.current?.resume();
              setLiveListenError(
                err instanceof Error ? err.message : 'Could not transcribe that recording.',
              );
            }
          })();
        },
        onSpeechStart: () => {
          voiceHud?.reportTurnEvent('speech-start');
          voiceHud?.reportPhase('listening');
          if (!ttsQueueRef.current?.isPlaying()) return;
          ttsQueueRef.current?.pause();
        },
        onSpeechDiscarded: () => {
          ttsQueueRef.current?.resume();
          showLiveListenNotice('Ignored — too short or not sustained');
        },
        onLevel: (level) => {
          setMicLevel(level);
          voiceHud?.reportLevel(level);
        },
        onError: (message) => {
          if (pipelineVoiceHudRef.current === voiceHud) {
            pipelineVoiceHudRef.current = null;
          }
          voiceHud?.unregister();
          voiceHud = null;
          setLiveListenError(message);
          setPipelineLiveActive(false);
          setMicLevel(0);
          ttsQueueRef.current?.stop();
        },
      });

      try {
        await ctrl.start();
        if (cancelled) {
          await ctrl.stop();
          return;
        }
        controller = ctrl;
        voiceHud = registerNativeVoiceSession({
          mode: 'live-listen',
          getMuted: () => ctrl.isMuted,
          setMuted: (muted) => ctrl.setMuted(muted),
          stop: () => setPipelineLiveActive(false),
          interrupt: () => ttsQueueRef.current?.stop(),
        });
        pipelineVoiceHudRef.current = voiceHud;
        setLiveListenError(null);
      } catch (err) {
        if (!cancelled) {
          if (pipelineVoiceHudRef.current === voiceHud) {
            pipelineVoiceHudRef.current = null;
          }
          voiceHud?.unregister();
          voiceHud = null;
          setLiveListenError(err instanceof Error ? err.message : 'Could not start live listening.');
          setPipelineLiveActive(false);
        }
      }
    };

    void start();

    return () => {
      cancelled = true;
      if (pipelineVoiceHudRef.current === voiceHud) {
        pipelineVoiceHudRef.current = null;
      }
      voiceHud?.unregister();
      voiceHud = null;
      if (controller) {
        void controller.stop();
        controller = null;
      }
      if (!geminiLive) setMicLevel(0);
    };
  }, [pipelineLiveActive, shouldStream, voiceOwned, geminiLive, chatId, api, showLiveListenNotice, micVersion]);

  const answerBrowserHelp = (outcome: 'done' | 'cancel'): void => {
    const help = transcript?.browserHelp[0];
    if (!help || sending) return;
    setSending(true);
    setError(null);
    void (async () => {
      activeStreamCountRef.current += 1;
      try {
        await api.resolvePlannerBrowserHelp(chatId, help.id, outcome, onActiveStreamEvent);
      } catch (err) {
        // Already answered elsewhere (the viewer, another tab) or lost to a
        // restart: either way nothing is waiting any more.
        if (err instanceof ApiError && err.status === 404) {
          setTranscript((t) => (t ? { ...t, browserHelp: t.browserHelp.filter((h) => h.id !== help.id) } : t));
        } else {
          onApiError(err);
          setError(err instanceof ApiError ? err.message : 'Could not record that answer.');
        }
      } finally {
        activeStreamCountRef.current = Math.max(0, activeStreamCountRef.current - 1);
        setSending(false);
      }
    })();
  };

  const decide = (decision: PlannerToolApprovalChoice): void => {
    const pending = transcript?.pending[0];
    if (!pending || sending) return;
    nativeBridge.haptic('medium');
    setSending(true);
    setError(null);
    void (async () => {
      activeStreamCountRef.current += 1;
      try {
        // PA-96: see `GeminiLiveController.flushSpeech` — keeps what Gemini
        // said while waiting ahead of the result in the transcript.
        if (geminiRef.current?.hasParkedCalls()) await geminiRef.current.flushSpeech();
        const nbPreview = notebookPlacementPreviewFromToolInput(pending.toolName, pending.input);
        let selectedIndices: number[] | undefined;
        if (nbPreview && nbPreview.kind === 'place_stickers' && decision !== 'deny') {
          const deselectedSet =
            deselectedPlacements && deselectedPlacements.approvalId === pending.id
              ? deselectedPlacements.indices
              : null;
          selectedIndices = nbPreview.placements
            .map((p) => p.index)
            .filter((idx) => !deselectedSet?.has(idx));
        }
        await api.resolvePlannerApproval(
          chatId,
          pending.id,
          decision,
          onActiveStreamEvent,
          selectedIndices,
        );
      } catch (err) {
        onApiError(err);
        setError(err instanceof ApiError ? err.message : 'Could not record that decision.');
      } finally {
        activeStreamCountRef.current = Math.max(0, activeStreamCountRef.current - 1);
        setSending(false);
        if (
          pipelineVoiceHudRef.current &&
          !ttsQueueRef.current?.isPlaying() &&
          !ttsQueueRef.current?.isPaused()
        ) {
          pipelineVoiceHudRef.current.reportPhase('listening');
        }
        void refreshSubagents();
        void refreshArtifacts();
      }
    })();
  };

  /**
   * PA-29: fetches the read-only "what would the next turn see" preview —
   * which memories rank highest for this conversation right now and how
   * much of the transcript is in-window vs. already folded into memory —
   * without starting a turn or touching anything server-side. Toggles the
   * panel closed again on a second click without a re-fetch; opening it
   * again always re-fetches, since the ranking is only ever as fresh as the
   * conversation was when this was last clicked.
   */
  const togglePreview = (): void => {
    if (previewOpen) {
      setPreviewOpen(false);
      return;
    }
    setPreviewOpen(true);
    setPreviewLoading(true);
    void (async () => {
      try {
        const response = await api.plannerContextPreview(chatId);
        setContextPreview(response);
      } catch (err) {
        onApiError(err);
        setError(err instanceof ApiError ? err.message : 'Could not load the context preview.');
      } finally {
        setPreviewLoading(false);
      }
    })();
  };

  // PA-10 + PA-143: consolidate standing approval disclosures into the same
  // compact header pill + below-header drawer coding sessions use, keeping them
  // persistently visible on every visit without spending vertical chat height.
  const disclosures = useMemo<DisclosureItem[]>(() => {
    const items: DisclosureItem[] = [];
    if (chat?.skipToolApprovalsEnabled === true) {
      items.push({
        id: 'skip-tool-approvals',
        variant: 'danger',
        icon: 'shield',
        label: 'Auto-approve',
        detail:
          'Tool approvals are bypassed in this chat. It was started by a trigger configured to skip them, so its file and command tools run without asking.',
      });
    }
    if (
      effectiveAutoApproveWorkspace?.autoApproveEdits === true &&
      effectiveAutoApproveWorkspace.versionStoreAvailable
    ) {
      items.push({
        id: 'workspace-auto-approve-edits',
        variant: 'warn',
        icon: 'info',
        label: 'Edits auto-approved',
        detail: `Auto-approve edits is enabled for workspace ${effectiveAutoApproveWorkspace.name}. File, notebook, annotation, sticker, and image tools inside this workspace run without asking (file, notebook, and annotation changes save automatic version snapshots for undo; sticker and image generation may incur provider API cost). Shell commands, MCP tools, settings, and paths outside this workspace still require approval.`,
      });
    }
    return items;
  }, [
    chat?.skipToolApprovalsEnabled,
    effectiveAutoApproveWorkspace?.autoApproveEdits,
    effectiveAutoApproveWorkspace?.versionStoreAvailable,
    effectiveAutoApproveWorkspace?.name,
  ]);

  const backgroundTasks = useMemo<BackgroundTaskItem[]>(() => {
    const items: BackgroundTaskItem[] = [];
    if (chat?.pendingWakeTimer) {
      items.push({
        kind: 'wake_timer',
        id: `timer-${chat.pendingWakeTimer.dueAt}`,
        dueAt: chat.pendingWakeTimer.dueAt,
        delaySeconds: chat.pendingWakeTimer.delaySeconds,
        onCancel: handleCancelWakeTimer,
        cancelling: cancellingTimer,
      });
    }

    const sortedCoding = [...subagents].sort((a, b) => {
      const aLive = a.status === 'running' || a.status === 'starting' ? 0 : 1;
      const bLive = b.status === 'running' || b.status === 'starting' ? 0 : 1;
      return aLive - bLive;
    });
    for (const subagent of sortedCoding) {
      const running = subagent.status === 'running' || subagent.status === 'starting';
      items.push({
        kind: 'subagent_session',
        id: `sub-session-${subagent.id}`,
        title: subagent.title,
        subtitle: subagent.workspaceLabel || subagent.cwd,
        href: `#/s/${encodeURIComponent(subagent.id)}`,
        running,
        onOpen: () => {
          if (onOpenSession) onOpenSession(subagent.id);
          else window.location.hash = `#/s/${encodeURIComponent(subagent.id)}`;
        },
        onRemove: (e) => void removeCodingSubagent(subagent, e),
      });
    }

    const sortedPlanner = [...plannerSubagents].sort(
      (a, b) => (isPlannerChatActive(a) ? 0 : 1) - (isPlannerChatActive(b) ? 0 : 1),
    );
    for (const subChat of sortedPlanner) {
      items.push({
        kind: 'subagent_chat',
        id: `sub-chat-${subChat.id}`,
        title: subChat.title ?? 'Untitled chat',
        subtitle: `Pocket Agent · ${subChat.workspaceName}`,
        href: `#/planner/${encodeURIComponent(subChat.id)}`,
        running: isPlannerChatActive(subChat),
        onOpen: () => {
          if (onOpenPlannerChat) onOpenPlannerChat(subChat.id);
          else window.location.hash = `#/planner/${encodeURIComponent(subChat.id)}`;
        },
        onRemove: (e) => void removePlannerSubagent(subChat.id, e),
      });
    }

    return items;
  }, [
    chat?.pendingWakeTimer,
    handleCancelWakeTimer,
    cancellingTimer,
    subagents,
    plannerSubagents,
    onOpenSession,
    onOpenPlannerChat,
    removeCodingSubagent,
    removePlannerSubagent,
  ]);

  useEffect(() => {
    setShowDisclosures(false);
    setShowBackgroundTasks(false);
  }, [chatId]);

  useEffect(() => {
    if (disclosures.length === 0) setShowDisclosures(false);
  }, [disclosures.length]);

  useEffect(() => {
    if (backgroundTasks.length === 0) setShowBackgroundTasks(false);
  }, [backgroundTasks.length]);

  const disclosuresDrawerId = `planner-disclosures-${chatId}`;
  const backgroundDrawerId = `planner-bg-tasks-${chatId}`;

  const promptModels = useMemo(() => toModelInfos(models, providers), [models, providers]);
  const stableHandleSend = useCallback(
    (content: string, image?: PromptImage, attachments?: string[]) =>
      handleSendRef.current(content, image, attachments),
    [],
  );
  const handleTranscribeVoice = useCallback(
    (audio: { data: string; durationMs: number }) =>
      api.transcribeVoice(chatId, audio).then((res) => res.text),
    [api, chatId],
  );
  const changeModelRef = useRef(changeModel);
  changeModelRef.current = changeModel;
  const stableChangeModel = useCallback((modelId: string) => changeModelRef.current(modelId), []);
  const changeEffortRef = useRef(changeEffort);
  changeEffortRef.current = changeEffort;
  const stableChangeEffort = useCallback(
    (effort: EffortLevel | null) => changeEffortRef.current(effort),
    [],
  );
  const toggleThinkingRef = useRef(toggleThinking);
  toggleThinkingRef.current = toggleThinking;
  const stableToggleThinking = useCallback(() => toggleThinkingRef.current(), []);
  const handleSelectPromptRef = useRef<(text: string) => void>(() => {});
  handleSelectPromptRef.current = (text: string) => {
    const outgoing = appendNoteContextToPrompt(text, buildEffectiveNotePromptContext(noteContext), PLANNER_SLASH_COMMANDS);
    if (handleSend(outgoing) && outgoing !== text) onPromptSent?.();
  };
  const handleSelectPrompt = useCallback((text: string) => handleSelectPromptRef.current(text), []);
  const handleUndoTurnRef = useRef<(turnId: string) => void>(() => {});
  handleUndoTurnRef.current = (turnId: string) => {
    void handleUndoTurn(turnId, false);
  };
  const stableHandleUndoTurn = useCallback((turnId: string) => handleUndoTurnRef.current(turnId), []);
  const handleAnnotateReply = useCallback(
    ({
      itemKey,
      text,
      resolved,
      anchorRect,
    }: {
      itemKey: string;
      text: string;
      resolved: ResolvedTurnSelectionAnchor;
      anchorRect: AnchoredRect;
    }) => {
      setAnnotatePopover({ itemKey, body: text, resolved, anchorRect });
    },
    [],
  );
  const handleClickAnnotatedReplyRef = useRef<
    (entry: { annotation: NoteAnnotation; anchor: NoteSelectionAnchor }) => void
  >(() => {});
  handleClickAnnotatedReplyRef.current = ({ annotation, anchor }) => {
    const action = resolveAnnotatedJumpAction({
      annotation,
      anchor,
      activeVaultId: activeVaultId ?? lockedDocWorkspaceId ?? chat?.docWorkspaceId ?? null,
      activeNotePath: activeNotePath ?? noteContext?.notePath ?? null,
    });
    if (action.type === 'focus') {
      onFocusAnnotation?.(action.annotation);
    } else if (onOpenNoteWithHeading) {
      onOpenNoteWithHeading(action.notePath, action.headingAnchor);
    } else {
      onOpenChangedFileNote?.(action.notePath);
    }
  };
  const handleClickAnnotatedReply = useCallback(
    (entry: { annotation: NoteAnnotation; anchor: NoteSelectionAnchor }) =>
      handleClickAnnotatedReplyRef.current(entry),
    [],
  );

  return (
    <div className={embedded ? 'planner-chat-page planner-chat-pane--embedded' : 'planner-chat-page'}>
      <div className={embedded ? 'planner-chat-header planner-chat-header--embedded' : 'planner-chat-header'}>
        {!embedded && (
          <button type="button" className="planner-btn" onClick={onBack} aria-label="Back">
            <Icon name="chevron-left" size={16} />
          </button>
        )}
        {editingTitle ? (
          <input
            autoFocus
            className="planner-chat-title-input"
            value={titleInput}
            placeholder="Untitled chat"
            onChange={(e) => setTitleInput(e.target.value)}
            onBlur={saveTitle}
            onKeyDown={(e) => {
              if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
              if (e.key === 'Escape') setEditingTitle(false);
            }}
          />
        ) : (
          <>
            <span className="planner-chat-title">{chat?.title ?? 'Untitled chat'}</span>
            <button type="button" className="planner-btn" onClick={startEditingTitle} aria-label="Rename chat">
              <Icon name="edit" size={14} />
            </button>
            <DisclosurePillButton
              items={disclosures}
              open={showDisclosures}
              onToggle={() => setShowDisclosures((v) => !v)}
              drawerId={disclosuresDrawerId}
            />
            {sharedBrowser && <BrowserButton browser={sharedBrowser} />}
            {!lockedDocWorkspaceId && (
            <div className="doc-workspace-header-control" ref={workspaceMenuRef}>
              {attachedDocWorkspace ? (
                <button
                  type="button"
                  className={`planner-btn planner-artifacts-toggle${workspacePanelOpen ? ' active' : ''}`}
                  onClick={toggleWorkspacePanel}
                  aria-label={workspacePanelOpen ? 'Close workspace panel' : 'Open workspace panel'}
                  title={`Workspace: ${attachedDocWorkspace.name} (${attachedDocWorkspace.path})`}
                >
                  <Icon name="folder" size={14} />
                  <span>{attachedDocWorkspace.name}</span>
                  {workspaceFilePaths.length > 0 && (
                    <span className="planner-artifacts-count">{workspaceFilePaths.length}</span>
                  )}
                </button>
              ) : null}
              <button
                type="button"
                className={`planner-btn${workspaceMenuOpen ? ' active' : ''}`}
                onClick={() => {
                  void refreshDocWorkspaces();
                  setWorkspaceMenuOpen((v) => !v);
                }}
                aria-label={attachedDocWorkspace ? 'Switch or detach workspace' : 'Attach workspace'}
                title={attachedDocWorkspace ? 'Switch or detach workspace' : 'Attach a document workspace folder'}
              >
                <Icon name="folder" size={14} />
                {!attachedDocWorkspace && <span>Workspace</span>}
                <Icon name="chevron-down" size={12} />
              </button>
              {workspaceMenuOpen && (
                <div className="model-picker doc-workspace-menu" role="menu" aria-label="Document workspaces">
                  {docWorkspaces.map((dw) => {
                    const isCurrent = dw.id === attachedDocWorkspaceId;
                    return (
                      <button
                        key={dw.id}
                        type="button"
                        role="menuitem"
                        className={isCurrent ? 'active' : ''}
                        onClick={() => void handleAttachWorkspace(dw.id)}
                      >
                        <span className="model-row">
                          <span className="model-name">{dw.name}</span>
                          {isCurrent && <Icon name="check" size={14} />}
                        </span>
                        <span className="model-desc">{dw.path}</span>
                      </button>
                    );
                  })}
                  <div className="model-picker-divider" role="separator" />
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setWorkspaceMenuOpen(false);
                      setWorkspacePickerOpen(true);
                    }}
                  >
                    <span className="model-name">+ New workspace folder…</span>
                  </button>
                  {attachedDocWorkspaceId && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => void handleAttachWorkspace(null)}
                    >
                      <span className="model-name">Detach workspace</span>
                    </button>
                  )}
                </div>
              )}
            </div>
            )}
            <button
              type="button"
              className={`planner-btn planner-artifacts-toggle${artifactsOpen ? ' active' : ''}`}
              onClick={toggleArtifacts}
              aria-label={artifactsOpen ? 'Close artifacts side panel' : 'Open artifacts side panel'}
              title="Artifacts generated in this workspace"
            >
              <Icon name="file" size={14} />
              <span>Artifacts</span>
              {artifacts.length > 0 && (
                <span className="planner-artifacts-count">{artifacts.length}</span>
              )}
            </button>
            <button
              type="button"
              className={`planner-btn gemini-live-toggle${geminiLive ? ' active' : ''}${!isGeminiConfigured ? ' disabled' : ''}`}
              disabled={!isGeminiConfigured}
              onClick={() => handleToggleGeminiLive(!geminiLiveActive)}
              aria-label={
                !geminiAvailable
                  ? 'Gemini Live is not configured (requires API key in Settings)'
                  : !geminiSelected
                    ? 'Gemini Live is not configured for this agent'
                    : geminiLive
                      ? 'Turn off Gemini Live'
                      : 'Turn on Gemini Live'
              }
              title={
                !geminiAvailable
                  ? 'Gemini Live is not configured on this server (assign a Gemini Live model in Providers and Models)'
                  : !geminiSelected
                    ? 'Gemini Live is not enabled for this agent (select Gemini Live in agent settings)'
                    : geminiLive
                      ? 'Gemini Live is active (listening) — click to turn off'
                      : 'Gemini Live is configured — click to enable hands-free live mode'
              }
            >
              <Icon name="live-listen" size={14} />
              <span>Gemini Live</span>
              {geminiLive && <span className="live-listen-dot" aria-hidden="true" />}
            </button>
            {geminiSelected && (
              // PA-96 disclosure, on every visit to a chat whose agent uses
              // Gemini Live. Since PA-131 it is a standing ⓘ beside the toggle
              // rather than a banner: the text is one hover (desktop) or one tap
              // (a phone has no hover) away, and the button itself is always
              // there, which is what "on every visit" asks of it. Warning-coloured
              // when live mode is unavailable, so a disabled toggle never reads
              // as a broken one.
              <span className={`gemini-info${geminiInfoOpen ? ' open' : ''}`} ref={geminiInfoRef}>
                <button
                  type="button"
                  className={`planner-btn gemini-info-btn${geminiAvailable ? '' : ' warn'}`}
                  onClick={() => setGeminiInfoOpen((v) => !v)}
                  aria-expanded={geminiInfoOpen}
                  aria-describedby="gemini-live-disclosure"
                  aria-label="About Gemini Live in this chat"
                >
                  <Icon name="info" size={15} />
                </button>
                <span id="gemini-live-disclosure" className="gemini-info-pop" role="tooltip">
                  {geminiAvailable ? GEMINI_LIVE_DISCLOSURE : GEMINI_LIVE_UNAVAILABLE}
                </span>
              </span>
            )}
          </>
        )}
      </div>

      <div className="planner-chat-body">
        <div className="planner-chat-main" ref={chatMainRef}>
          <DisclosureDrawer
            id={disclosuresDrawerId}
            items={disclosures}
            open={showDisclosures}
            onClose={() => setShowDisclosures(false)}
          />

          <div className="agent-strip">
            <BackgroundTasksPill
              items={backgroundTasks}
              open={showBackgroundTasks}
              onToggle={() => setShowBackgroundTasks((v) => !v)}
              drawerId={backgroundDrawerId}
              onTimerElapsed={() => void refreshChatMeta()}
            />
          </div>

          <BackgroundTasksDrawer
            id={backgroundDrawerId}
            items={backgroundTasks}
            open={showBackgroundTasks}
            onClose={() => setShowBackgroundTasks(false)}
            onTimerElapsed={() => void refreshChatMeta()}
          />

          {chat?.parentChatId && (
        <div className="planner-parent-chat-banner" role="status">
          <Icon name="agent-generic" size={13} />
          <span>Spawned as a subagent by</span>
          <button
            type="button"
            className="planner-parent-chat-link"
            onClick={() => {
              if (onOpenPlannerChat) onOpenPlannerChat(chat.parentChatId!);
              else window.location.hash = `#/planner/${encodeURIComponent(chat.parentChatId!)}`;
            }}
          >
            parent chat
          </button>
        </div>
      )}

      {geminiLive && (
        <div className="planner-gemini-strip" role="status" aria-live="polite">
          <div className="planner-gemini-strip-state">
            Gemini Live ·{' '}
            {geminiState === 'live'
              ? 'listening'
              : geminiState === 'reconnecting'
                ? 'reconnecting…'
                : geminiState === 'connecting'
                  ? 'connecting…'
                  : 'off'}
          </div>
          {geminiHeard && (
            <p className="planner-gemini-strip-line">
              <span className="planner-gemini-strip-who">You</span> {geminiHeard}
            </p>
          )}
          {geminiSaid && (
            <p className="planner-gemini-strip-line">
              <span className="planner-gemini-strip-who">Gemini</span> {geminiSaid}
            </p>
          )}
        </div>
      )}

      {error && (
        <div className="error-box" role="alert">
          {error}
        </div>
      )}

      <CiBuildFailureBanner
        watch={latestCiBuild}
        sending={sendingCiFailure}
        result={ciFailureResult}
        error={ciFailureError}
        onSendFailure={handleSendCiFailure}
        onDismissResult={() => setCiFailureResult(null)}
        onDismissError={() => setCiFailureError(null)}
      />

      {pinnedNote && (
        <ArtifactHrefContext.Provider value={artifactHref}>
          <PinnedNotesPane
            note={pinnedNote}
            containerRef={chatMainRef}
            onToggleCollapse={handleTogglePinnedNotesCollapse}
            onResize={handleResizePinnedNotes}
            onUnpin={handleUnpinNotes}
          />
        </ArtifactHrefContext.Provider>
      )}

      {transcript === null ? (
        <div className="spinner">Loading…</div>
      ) : (
        <AttachmentHrefContext.Provider value={attachmentHref}>
          <ArtifactHrefContext.Provider value={artifactHref}>
            <QuickLookMarkupContext.Provider value={handleQuickLookAnnotatedFile}>
              <MemoTranscript
              state={transcript}
              jumpTarget={jumpTarget}
              busy={isChatBusy}
              starterPrompts={starterPromptsOverride ?? starterPrompts}
              onSelectPrompt={handleSelectPrompt}
              onUndoTurn={stableHandleUndoTurn}
              undoingTurnId={undoingTurnId}
              onOpenChangedFileCompare={
                !onOpenChangedFileNote && !onOpenChangedFileDiff && attachedDocWorkspace
                  ? handleOpenChangedFileCompare
                  : undefined
              }
              onOpenChangedFileNote={onOpenChangedFileNote}
              onOpenChangedFileDiff={onOpenChangedFileDiff}
              pinnedNoteKey={pinnedNote?.messageKey ?? null}
              onPinNotes={handleTogglePinNotes}
              activeVaultId={activeVaultId ?? lockedDocWorkspaceId ?? chat?.docWorkspaceId ?? null}
              activeNotePath={activeNotePath ?? noteContext?.notePath ?? null}
              annotatedByItemKey={annotatedByItemKey}
              onAnnotateReply={
                activeVaultId || lockedDocWorkspaceId || chat?.docWorkspaceId
                  ? handleAnnotateReply
                  : undefined
              }
              onClickAnnotatedReply={handleClickAnnotatedReply}
            />
            </QuickLookMarkupContext.Provider>
          </ArtifactHrefContext.Provider>
        </AttachmentHrefContext.Provider>
      )}

      {browserHelp && (
        <div className="planner-approval-card browser-help-card" role="alertdialog" aria-label="The agent needs you in its browser">
          <p className="planner-approval-title">The agent needs you in its browser</p>
          {/* The model's own sentence, as text. */}
          <p className="browser-help-reason">{browserHelp.reason}</p>
          <div className="planner-approval-actions">
            <button type="button" className="primary" onClick={() => openBrowser(browserHelp.browserId)}>
              Open browser
            </button>
            <button type="button" disabled={sending} onClick={() => answerBrowserHelp('done')}>
              Done
            </button>
            <button type="button" disabled={sending} onClick={() => answerBrowserHelp('cancel')}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {pending && (() => {
        const approvalRedline = redlineFromToolInput(pending.toolName, pending.input);
        const approvalAnnotation = approvalRedline
          ? null
          : annotationPreviewFromToolInput(pending.toolName, pending.input);
        const approvalNotebook =
          approvalRedline || approvalAnnotation
            ? null
            : notebookPlacementPreviewFromToolInput(pending.toolName, pending.input);
        const approvalStickerGenerate =
          approvalRedline || approvalAnnotation || approvalNotebook
            ? null
            : stickerGeneratePreviewFromToolInput(pending.toolName, pending.input);
        const approvalImageGenerate =
          approvalRedline || approvalAnnotation || approvalNotebook || approvalStickerGenerate
            ? null
            : imageGeneratePreviewFromToolInput(pending.toolName, pending.input);
        const approvalImageEdit =
          approvalRedline ||
          approvalAnnotation ||
          approvalNotebook ||
          approvalStickerGenerate ||
          approvalImageGenerate
            ? null
            : imageEditPreviewFromToolInput(pending.toolName, pending.input);
        const approvalDiff =
          approvalRedline ||
          approvalAnnotation ||
          approvalNotebook ||
          approvalStickerGenerate ||
          approvalImageGenerate ||
          approvalImageEdit
            ? null
            : diffFromToolInput(pending.toolName, pending.input);
        const diffLinesList = approvalDiff ? diffLines(approvalDiff.before, approvalDiff.after) : null;
        const approvalWarning = pending.reason ?? lockWarningFromToolInput(pending.input);
        const activeDeselectedSet =
          deselectedPlacements && deselectedPlacements.approvalId === pending.id
            ? deselectedPlacements.indices
            : null;
        const selectedNotebookIndices = approvalNotebook
          ? new Set(
              approvalNotebook.placements
                .map((p) => p.index)
                .filter((idx) => !activeDeselectedSet?.has(idx)),
            )
          : undefined;
        const cleanInput =
          pending.input && typeof pending.input === 'object' && !Array.isArray(pending.input)
            ? Object.fromEntries(
                Object.entries(pending.input as Record<string, unknown>).filter(([k]) => !k.startsWith('_')),
              )
            : pending.input;
        return (
          <div className="planner-approval-card" role="alertdialog" aria-label="Tool approval">
            <p className="planner-approval-title">
              This agent wants to run <code>{pending.displayName ?? pending.toolName}</code>
              {pending.filePath ? (
                <>
                  {' '}on <code>{pending.filePath}</code>
                </>
              ) : null}
            </p>
            {approvalWarning && (
              <div className="planner-approval-warning" role="status">
                {approvalWarning}
              </div>
            )}
            {approvalRedline && approvalRedline.length > 0 ? (
              <DocRedlineView blocks={approvalRedline} />
            ) : approvalAnnotation ? (
              <NoteAnnotationApprovalPreview preview={approvalAnnotation} />
            ) : approvalNotebook ? (
              <NotebookPlacementApprovalPreview
                preview={approvalNotebook}
                selectedIndices={selectedNotebookIndices}
                onToggleIndex={(idx) => {
                  setDeselectedPlacements((prev) => {
                    const nextSet = new Set(
                      prev && prev.approvalId === pending.id ? prev.indices : [],
                    );
                    if (nextSet.has(idx)) nextSet.delete(idx);
                    else nextSet.add(idx);
                    return { approvalId: pending.id, indices: nextSet };
                  });
                }}
              />
            ) : approvalStickerGenerate ? (
              <StickerGenerateApprovalPreview preview={approvalStickerGenerate} />
            ) : approvalImageGenerate ? (
              <ImageGenerateApprovalPreview preview={approvalImageGenerate} />
            ) : approvalImageEdit ? (
              <ImageEditApprovalPreview preview={approvalImageEdit} />
            ) : diffLinesList && diffLinesList.length > 0 ? (
              <div className="approval-diff diff">
                {diffLinesList.map((l, idx) => (
                  <div key={idx} className={`diff-line ${l.op}`}>
                    <span className="gutter">{l.op === 'add' ? '+' : l.op === 'remove' ? '−' : ' '}</span>
                    <span className="code">{l.text || ' '}</span>
                  </div>
                ))}
              </div>
            ) : null}
            {!approvalAnnotation && !approvalNotebook && (
              <pre className="planner-approval-args">{JSON.stringify(cleanInput, null, 2)}</pre>
            )}
            <div className="planner-approval-actions">
              <button type="button" className="planner-btn" disabled={sending} onClick={() => decide('allow_once')}>
                Allow once
              </button>
              {/* PA-134: a target-scoped tool (a Hub dispatch) may be remembered
                  for this agent and that host only, never globally; the server
                  refuses the same choices this hides. Absent means both. */}
              {(pending.rememberScopes ?? ['workspace', 'global']).includes('workspace') && (
                <button
                  type="button"
                  className="planner-btn"
                  disabled={sending}
                  onClick={() => decide('allow_workspace')}
                >
                  {pending.rememberScopes ? 'Allow for this agent and target' : 'Allow for this workspace'}
                </button>
              )}
              {(pending.rememberScopes ?? ['workspace', 'global']).includes('global') && (
                <button type="button" className="planner-btn" disabled={sending} onClick={() => decide('allow_global')}>
                  Allow globally
                </button>
              )}
              <button type="button" className="planner-btn danger" disabled={sending} onClick={() => decide('deny')}>
                Deny
              </button>
            </div>
          </div>
        );
      })()}

      {previewOpen && (
        <div className="planner-context-preview">
          <div className="planner-context-preview-header">
            <span className="planner-context-preview-heading">
              <span className="planner-context-preview-title">Context Preview</span>
              {contextPreview && (
                <span className="planner-context-preview-total">~{contextPreview.totalTokens} tokens total</span>
              )}
            </span>
            <button
              type="button"
              className="planner-context-preview-close"
              onClick={() => setPreviewOpen(false)}
              aria-label="Close context preview"
            >
              <Icon name="close" size={14} />
            </button>
          </div>
          {previewLoading ? (
            <div className="spinner">Loading…</div>
          ) : contextPreview ? (
            <>
              {contextPreview.systemPrompt.length > 0 && (
                <div className="planner-context-preview-group">
                  <p className="planner-context-preview-group-title">System prompt</p>
                  <ul className="planner-context-preview-sections">
                    {contextPreview.systemPrompt.map((section) => {
                      const expanded = expandedSections.has(section.id);
                      const firstLine = section.text.split('\n').find((line) => line.trim().length > 0) ?? section.text;
                      return (
                        <li key={section.id} className="planner-context-preview-section">
                          <button
                            type="button"
                            className="planner-context-preview-section-head"
                            onClick={() => toggleSection(section.id)}
                            aria-expanded={expanded}
                          >
                            <span className="chev" aria-hidden="true">
                              {expanded ? '▾' : '▸'}
                            </span>
                            <span className="planner-context-preview-section-label">{section.label}</span>
                            <span className="planner-context-preview-section-tokens">~{section.tokens} tokens</span>
                          </button>
                          {expanded ? (
                            <pre className="planner-context-preview-section-text expanded">{section.text}</pre>
                          ) : (
                            <p className="planner-context-preview-section-text">{firstLine}</p>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )}

              <div className="planner-context-preview-group">
                <p className="planner-context-preview-group-title">Conversation history</p>
                {contextPreview.budget?.compactionEnabled ? (
                  // PA-121: a token budget rather than a turn count.
                  <p className="planner-context-preview-window">
                    {contextPreview.window.inWindowMessages} of{' '}
                    {contextPreview.window.inWindowMessages + contextPreview.window.foldedMessages} transcript
                    messages are in context (~{contextPreview.window.tokens.toLocaleString()} tokens)
                    {contextPreview.budget.compactions > 0
                      ? ` — the rest is covered by a summary (compacted ${contextPreview.budget.compactions} time${
                          contextPreview.budget.compactions === 1 ? '' : 's'
                        })`
                      : ''}
                    .
                  </p>
                ) : (
                  <p className="planner-context-preview-window">
                    {contextPreview.window.inWindowMessages} of{' '}
                    {contextPreview.window.inWindowMessages + contextPreview.window.foldedMessages} transcript
                    messages are in context (window: last {contextPreview.window.windowLimit} turns, ~
                    {contextPreview.window.tokens} tokens)
                    {contextPreview.window.foldedMessages > 0 &&
                      ` — ${contextPreview.window.foldedMessages} older ones were folded into memory`}
                    .
                  </p>
                )}
                {contextPreview.budget && (
                  <p className="planner-context-preview-window">
                    About {contextPreview.totalTokens.toLocaleString()} of{' '}
                    {contextPreview.budget.contextWindow.toLocaleString()} tokens used
                    {contextPreview.budget.modelId ? ` (${contextPreview.budget.modelId}` : ' ('}
                    {contextPreview.budget.contextWindowSource === 'model'
                      ? ')'
                      : contextPreview.budget.contextWindowSource === 'known'
                        ? '; window assumed from the model name — set it under Providers and Models → Models)'
                        : '; window unknown, assumed — set it under Providers and Models → Models)'}
                    .{' '}
                    {contextPreview.budget.compactionEnabled
                      ? `Compacts automatically at about ${contextPreview.budget.thresholdTokens.toLocaleString()}; /compact does it now.`
                      : 'Automatic compaction is off.'}
                    {contextPreview.budget.spentUsd != null &&
                      ` Turns in this chat have cost about $${contextPreview.budget.spentUsd.toFixed(4)} (from the model prices in Providers and Models, or the provider's own figure).`}
                  </p>
                )}
              </div>

              <div className="planner-context-preview-group">
                <p className="planner-context-preview-group-title">Memory</p>
                {!contextPreview.memoryEnabled ? (
                  <p className="planner-context-preview-empty">Memory is turned off for this agent.</p>
                ) : (
                  <>
                    {contextPreview.memoryOriginFilter === 'user' && (
                      <p className="planner-context-preview-window">
                        Automated chat: only saved user memories are recalled; automatic memories are excluded.
                      </p>
                    )}
                    {contextPreview.candidates.length === 0 ? (
                      <p className="planner-context-preview-empty">No saved memories matched this conversation.</p>
                    ) : (
                      <ul className="planner-context-preview-list">
                        {contextPreview.candidates.map((c) => {
                          const isUser = (c.memory.origin ?? 'auto') === 'user';
                          return (
                            <li
                              key={c.memory.id}
                              className={`planner-context-preview-item${c.selected ? ' selected' : ''}`}
                            >
                              <span className="planner-context-preview-score">{c.score.toFixed(2)}</span>
                              <span
                                className={`settings-badge ${isUser ? 'badge-ok' : 'badge-neutral'}`}
                                style={{ flex: 'none' }}
                              >
                                {isUser ? 'Saved' : 'Auto'}
                              </span>
                              <span className="planner-context-preview-content">{c.memory.content}</span>
                              <span className="planner-context-preview-tokens">~{c.tokens} tokens</span>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </>
                )}
              </div>

              <div className="planner-context-preview-group">
                <p className="planner-context-preview-group-title">Tools</p>
                <p className="planner-context-preview-window">
                  {contextPreview.tools.enabledCount} tool{contextPreview.tools.enabledCount === 1 ? '' : 's'} enabled,
                  ~{contextPreview.tools.tokens} tokens of schema
                  {contextPreview.tools.mcpActive && ' — MCP active'}
                  {contextPreview.tools.skillsActive && ' — skills active'}.
                </p>
              </div>
            </>
          ) : null}
        </div>
      )}

      {queued.length > 0 && !geminiLive && (
        <div className="planner-queue" aria-live="polite">
          <p className="planner-queue-title">
            <Icon name="queue" size={14} />
            {pending !== null
              ? 'Waiting for your answer to the approval above, then sent:'
              : isChatBusy
                ? 'Sent after the current step:'
                : 'Sending…'}
          </p>
          {queued.map((q) => (
            <div key={q.id} className="planner-queue-item">
              <span className="planner-queue-text">
                {q.hasImage && <span className="planner-queue-image">image</span>}
                {q.attachmentNames?.map((name) => (
                  <span key={name} className="planner-queue-image">{name}</span>
                ))}
                {q.text}
              </span>
              <button
                type="button"
                className="planner-queue-cancel"
                onClick={() => cancelQueued(q.id)}
                aria-label="Cancel this queued message"
                title="Cancel — it will not be sent"
              >
                <Icon name="close" size={13} />
              </button>
            </div>
          ))}
        </div>
      )}

      <MemoPromptBox
        key={`planner_${chatId}`}
        sessionId={`planner_${chatId}`}
        active={active}
        historyKey={plannerPromptHistoryKey()}
        onSend={stableHandleSend}
        disabled={disabled}
        supportsImageAttachment={true}
        attachmentNote={imageNote}
        onUploadFile={uploadFile}
        attachFilesRef={promptAttachFilesRef}
        workspaceFiles={workspaceFilePaths}
        vocabularySources={vocabularySources}
        lastAssistantReply={lastAssistantReply}
        autocompleteTarget={autocompleteTarget}
        recentUserPrompts={autocompleteTail.recentUserPrompts}
        touchedFiles={autocompleteTail.touchedFiles}
        noteContext={noteContext}
        onDismissNoteChip={onDismissNoteChip}
        onDismissSelectionChip={onDismissSelectionChip}
        onRestoreNoteChip={onRestoreNoteChip}
        onPromptSent={onPromptSent}
        pendingInlineImage={pendingInlineImage}
        onConsumePendingInlineImage={onConsumePendingInlineImage}
        coderpadContext={effectiveCoderpadContext}
        detectedQuestions={effectiveDetectedQuestions}
        onAnswerDetectedQuestion={effectiveOnAnswerQuestion}
        onDismissDetectedQuestion={effectiveOnDismissQuestion}
        pendingQuestionPrompt={effectivePendingQuestionPrompt}
        onConsumePendingQuestionPrompt={effectiveOnConsumePendingQuestion}
        supportsVoiceInput={voiceEnabled}
        onTranscribeVoice={voiceEnabled ? handleTranscribeVoice : undefined}
        // PA-98: Both Gemini Live (in header) and self-made live stream (in PromptBox)
        // are available so the user can pick whichever live experience they want.
        supportsLiveListen={voiceEnabled}
        liveListenActive={pipelineLiveActive}
        onSetLiveListen={handleTogglePipelineLive}
        micLevel={micLevel}
        liveListenError={liveListenError}
        liveListenNotice={liveListenNotice}
        reviewText={reviewText}
        isSpeaking={isSpeaking}
        onStopSpeaking={handleStopSpeaking}
        commands={PLANNER_SLASH_COMMANDS}
        models={promptModels}
        currentModel={chat?.lastModelId ?? agentDefaultModelId ?? selectedModel?.id ?? null}
        onSetModel={stableChangeModel}
        effort={chat?.lastEffort ?? null}
        onSetEffort={isDirectImageSelected ? undefined : stableChangeEffort}
        thinking={chat?.thinkingEnabled !== false}
        onToggleThinking={isDirectImageSelected ? undefined : stableToggleThinking}
        busy={geminiLive ? false : isChatBusy}
        queueWhileBusy={!geminiLive}
        onInterrupt={handleInterrupt}
      />
        </div>

        {workspacePanelOpen && attachedDocWorkspace && (
          <WorkspacePanel
            workspace={attachedDocWorkspace}
            entries={docWorkspaceEntries}
            progress={docWorkspaceProgress}
            loading={docWorkspaceLoading}
            error={docWorkspaceError}
            onRefresh={() => void refreshDocWorkspaceFiles()}
            onClose={() => setWorkspacePanelOpen(false)}
            onUseInChat={handleUseInChat}
            onWorkspaceUpdated={(updated) => {
              setDocWorkspaces((prev) => prev.map((w) => (w.id === updated.id ? updated : w)));
            }}
            compareTarget={workspaceCompareTarget}
          />
        )}

        {artifactsOpen && (
          <>
            <div
              className="planner-artifacts-backdrop"
              onClick={() => setArtifactsOpen(false)}
              aria-hidden="true"
            />
            <aside className="planner-artifacts-panel" aria-label="Workspace artifacts side panel">
            <div className="planner-artifacts-header">
              <div className="planner-artifacts-title">
                <Icon name="file" size={15} />
                <span>Artifacts</span>
                <span className="planner-artifacts-badge">{artifacts.length}</span>
              </div>
              <div className="planner-artifacts-actions">
                {artifacts.length > 0 && (
                  <button
                    type="button"
                    className="planner-artifact-btn danger"
                    onClick={() => setConfirmCleanAll(true)}
                    disabled={artifactsLoading || deletingArtifact}
                    aria-label="Clean all artifacts"
                    title="Clean all artifacts"
                  >
                    <Icon name="trash" size={14} />
                  </button>
                )}
                <button
                  type="button"
                  className="planner-artifact-btn"
                  onClick={() => void refreshArtifacts()}
                  disabled={artifactsLoading}
                  aria-label="Refresh artifacts list"
                  title="Refresh artifacts"
                >
                  <Icon name="rotate" size={14} />
                </button>
                <button
                  type="button"
                  className="planner-artifact-btn"
                  onClick={() => setArtifactsOpen(false)}
                  aria-label="Close artifacts panel"
                  title="Close panel"
                >
                  <Icon name="close" size={14} />
                </button>
              </div>
            </div>

            {artifactsError && (
              <div className="planner-artifacts-error" role="alert">
                {artifactsError}
              </div>
            )}

            {artifactsLoading && artifacts.length === 0 ? (
              <div className="planner-artifacts-loading">Loading artifacts…</div>
            ) : artifacts.length === 0 ? (
              <div className="planner-artifacts-empty">
                <Icon name="folder" size={32} />
                <p className="planner-artifacts-empty-title">No artifacts yet</p>
                <p className="planner-artifacts-empty-desc">
                  Files and plans created by the agent in <code>artifacts/</code> will appear here.
                </p>
              </div>
            ) : (
              <ul className="planner-artifacts-list">
                {artifacts.map((artifact) => {
                  const inline = isViewableInline(artifact.name);
                  return (
                    <li key={artifact.name} className="planner-artifact-item">
                      <button
                        type="button"
                        className="planner-artifact-main"
                        onClick={() => handleOpenArtifact(artifact)}
                        title={inline ? `Open ${artifact.name} in new tab` : `Download ${artifact.name}`}
                      >
                        <span className="planner-artifact-icon">
                          <Icon name={inline ? 'file' : 'download'} size={15} />
                        </span>
                        <span className="planner-artifact-info">
                          <span className="planner-artifact-name">{artifact.name}</span>
                          <span className="planner-artifact-meta">
                            {formatFileSize(artifact.size)} · {formatArtifactDate(artifact.modifiedAt)}
                          </span>
                        </span>
                      </button>
                      <div className="planner-artifact-item-actions">
                        {nativeBridge.capabilities.quickLook && inferQuickLookMimeType(artifact.name) && (
                          <button
                            type="button"
                            className="planner-artifact-btn"
                            onClick={() => handleQuickLookArtifact(artifact)}
                            aria-label={`Open ${artifact.name} in Quick Look`}
                            title="Open in Quick Look & Markup"
                          >
                            <Icon name="eye" size={14} />
                          </button>
                        )}
                        <button
                          type="button"
                          className="planner-artifact-btn"
                          onClick={() => handleDownloadArtifact(artifact)}
                          aria-label={`Download ${artifact.name}`}
                          title="Download file"
                        >
                          <Icon name="download" size={14} />
                        </button>
                        <button
                          type="button"
                          className="planner-artifact-btn danger"
                          onClick={() => setPendingDeleteArtifact(artifact)}
                          aria-label={`Delete ${artifact.name}`}
                          title="Delete file"
                        >
                          <Icon name="trash" size={14} />
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </aside>
        </>
      )}
    </div>

      {workspacePickerOpen && (
        <PlannerDirectoryPicker
          onPick={(selectedPath, opts) => void handleCreateAndAttachWorkspace(selectedPath, opts)}
          onClose={() => setWorkspacePickerOpen(false)}
          onApiError={onApiError}
        />
      )}

      {pendingDeleteArtifact && (
        <ConfirmDialog
          title="Delete artifact?"
          body={`Are you sure you want to delete "${pendingDeleteArtifact.name}"? This cannot be undone.`}
          confirmLabel={deletingArtifact ? 'Deleting…' : 'Delete'}
          danger={true}
          busy={deletingArtifact}
          onConfirm={() => void handleDeleteArtifact()}
          onCancel={() => setPendingDeleteArtifact(null)}
        />
      )}

      {annotatePopover && (
        <AskAiAnnotatePopover
          api={api}
          anchor={annotatePopover.resolved.anchor}
          isFollowUp={annotatePopover.resolved.isFollowUp}
          initialBody={annotatePopover.body}
          chatId={chatId}
          aiModel={selectedModel?.modelId ?? chat?.lastModelId ?? null}
          anchorRect={annotatePopover.anchorRect}
          onAnnotationsChanged={onAnnotationsChanged}
          onSaved={(annotation) => {
            const targetKey = annotatePopover.itemKey;
            const targetAnchor = annotatePopover.resolved.anchor;
            setAnnotatedByItemKey((prev) => ({
              ...prev,
              [targetKey]: { annotation, anchor: targetAnchor },
            }));
            setAnnotatePopover(null);
          }}
          onClose={() => setAnnotatePopover(null)}
        />
      )}

      {confirmCleanAll && (
        <ConfirmDialog
          title="Clean all artifacts?"
          body={`Are you sure you want to delete all ${artifacts.length} artifact${artifacts.length === 1 ? '' : 's'} in this workspace? This cannot be undone.`}
          confirmLabel={deletingArtifact ? 'Cleaning…' : 'Clean all'}
          danger={true}
          busy={deletingArtifact}
          onConfirm={() => void handleCleanAllArtifacts()}
          onCancel={() => setConfirmCleanAll(false)}
        />
      )}

      {pendingUndoConflict && (
        <ConfirmDialog
          title="Files changed since this turn"
          body={`The following file(s) were modified after this turn and were skipped:\n${pendingUndoConflict.conflicts
            .map((c) => `• ${c.reason}`)
            .join('\n')}\n\nOverwrite them with their pre-turn versions anyway?`}
          confirmLabel={undoingTurnId ? 'Overwriting…' : 'Overwrite anyway'}
          danger={true}
          busy={Boolean(undoingTurnId)}
          onConfirm={() => void handleUndoTurn(pendingUndoConflict.turnId, true)}
          onCancel={() => setPendingUndoConflict(null)}
        />
      )}
    </div>
  );
}
