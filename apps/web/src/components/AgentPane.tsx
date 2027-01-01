import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AgentBuildWatch,
  AgentModeInfo,
  AskUserQuestionAnswer,
  CoderPadStatusSummary,
  ConversationInfo,
  DetectedBrowserQuestion,
  EffortLevel,
  NoteAnnotation,
  NoteSelectionAnchor,
  PermissionDecision,
  PermissionRequestEvent,
  ProjectInfo,
  PromptImage,
  AgentInfo,
  SendCiFailureResponse,
  SessionArtifact,
  SessionInfo,
  SessionStatus,
} from '@pocketagent/protocol';
import {
  appendNoteContextToPrompt,
  canonicalSlashCommandAgent,
  clampTitle,
  isAutoApprovingAgentMode,
  isTerminalStatus,
  parseNoteContextBlock,
  usesClaudeTranscripts,
} from '@pocketagent/protocol';
import { ApiError } from '../api/client.js';
import { TerminalConnection, type ConnectionState } from '../api/ws-client.js';
import {
  clearActiveWindowContextTitle,
  reportActiveWindowContextTitle,
} from '../agent/window-title.js';
import {
  applyEvent,
  applyEvents,
  emptyTranscript,
  formatContextUsage,
  resolveCurrentMode,
  resolveCurrentModel,
  type TranscriptItem,
  type TranscriptState,
} from '../agent/transcript.js';
import { resolveEffectiveSlashCommands, useCachedAgentCommands } from '../agent/cached-commands.js';
import { describeSessionHolderMode } from '../agent/session-holder-mode.js';
import { resolveResumeModelState } from '../agent/resume-model.js';
import { isVoiceInputAvailable } from '../agent/feature-availability.js';
import {
  buildEffectiveNotePromptContext,
  buildEffectiveSelectionAnchor,
  type ActiveNoteContext,
} from '../notes/note-context.js';
import type { ChangedFileDiffTarget } from '../notes/turn-changed-files.js';
import type { TurnNode } from '../agent/transcript.js';
import { AskAiAnnotatePopover } from './annotations/AskAiAnnotatePopover.js';
import {
  resolveAnnotatedJumpAction,
  type ResolvedTurnSelectionAnchor,
} from './annotations/ask-ai-helpers.js';
import type { AnchoredRect } from './annotations/helpers.js';
import { MemoTranscript, type TranscriptJumpTarget } from './Transcript.js';
import { QuickLookMarkupContext, SessionImageHrefContext } from './FileChips.js';
import { SessionArtifactsPanel } from './SessionArtifactsPanel.js';
import { SessionDiffDialog } from './SessionDiffDialog.js';
import { matchSessionArtifact } from '../agent/session-artifacts-command.js';
import {
  defaultLocalCommandRegistry,
  type AgentLocalCommandContext,
} from '../agent/local-commands.js';
import {
  buildExportFilename,
  downloadMarkdownFile,
  formatTranscriptMarkdown,
} from '../agent/transcript-export.js';
import { copyText } from '../agent/clipboard.js';
import { ApprovalSheet } from './ApprovalSheet.js';
import { ConfirmDialog } from './ConfirmDialog.js';
import {
  MemoPromptBox,
  type PendingInlineImageAttachment,
  type PendingQuestionPrompt,
} from './PromptBox.js';
import { codePromptHistoryKey } from '../agent/prompt-history.js';
import {
  extractJiraKeys,
  extractTranscriptVocabulary,
  type VocabularySources,
} from '../agent/inline-completion.js';
import {
  getCachedProjectVocabulary,
  loadProjectVocabulary,
} from '../agent/prompt-vocabulary-cache.js';
import {
  extractConversationTailForAutocomplete,
  extractLastAssistantReply,
} from '../agent/prompt-autocomplete.js';
import { PickerSheet, type SelectorOption } from './SelectorRow.js';
import { ConnectionBadge, StatusBadge } from './StatusBadge.js';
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
import { Icon } from './Icon.js';
import { AgentModePicker, type ModePopoverAnchorRect } from './AgentModePicker.js';
import {
  mergeSessionGitMeta,
  resolveSessionGitContext,
  SessionHeaderSubtitle,
} from './SessionHeaderSubtitle.js';
import { useMediaQuery } from '../hooks/useMediaQuery.js';
import { nativeBridge } from '../native-bridge.js';
import { notifyApproval, notifyTurnComplete, ensureNotificationPermission } from '../agent/notifications.js';
import { takePendingPrompt, setPendingPrompt } from '../agent/pending-prompt.js';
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
import { latestBuildForSession, useCiBuilds } from '../hosts/useCiBuilds.js';
import { CiBuildFailureBanner } from './CiBuildFailureBanner.js';
import { BrowserButton, useBrowserScope } from './BrowserButton.js';
import { useMarkChatRead } from '../agent/chat-read.js';
import { LiveListenController } from '../audio/live-listen.js';
import { TtsPlaybackQueue } from '../audio/playback.js';
import { unlockAudioContext } from '../audio/audio-context.js';
import { vadOptionsForSensitivity, type VadOptions } from '../audio/vad.js';
import { isSkipCommand } from '../audio/voice-commands.js';
import { judgeUtterance } from '../audio/utterance-harness.js';
import { MIC_CHANGE_EVENT } from '../audio/devices.js';
import { voiceOwners, type VoiceOwnerHandle } from '../audio/voice-owner.js';
import {
  dismissTruncationNotice,
  truncationNoticeKey,
  wasTruncationNoticeDismissed,
} from '../agent/truncation-notice-pref.js';


/**
 * PA-85: how long a harness notice stays on screen. Long enough to read a
 * short sentence, short enough that it is gone before the next utterance —
 * this is an explanation of something already handled, not a state the user
 * has to dismiss.
 */
const LIVE_LISTEN_NOTICE_MS = 4000;
const TRUNCATION_NOTICE = 'Older messages were dropped from the server buffer.';

export interface AgentPaneProps {
  sessionId: string;
  onBack: () => void;
  onApiError: (error: unknown) => void;
  /** Navigates to a newly created session — see `resumeAndSend` below. */
  onResumed: (sessionId: string) => void;
  /**
   * PA-165: false while this page sits in a hidden desktop tab or collapsed
   * vault side panel, so it does not mark the session read prematurely.
   */
  active?: boolean;
  /** PA-323: Optional jump-to-turn target when opened from Chat Transcript Search. */
  jumpTarget?: TranscriptJumpTarget | null;
  /** PA-191: compact embedded layout for the Notes vault side panel. */
  embedded?: boolean;
  /** PA-314: Desktop host project slice from `useHostFleet` (zero extra network requests). */
  projects?: readonly ProjectInfo[] | null;
  /** Optional `SessionInfo` already fetched by `SessionRoute` (also used by SSR tests). */
  initialSession?: SessionInfo;
  /** @internal Test-only seed for advertised agent modes (PA-314 SSR tests). */
  initialModes?: AgentModeInfo[];
  /** @internal Test-only initial open state for the mode picker (PA-314 SSR tests). */
  initialPickingMode?: boolean;
  /** PA-191: vault file paths for `@note` mention autocomplete. */
  workspaceFiles?: readonly string[];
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
  /** Live CoderPad.io context & detected spoken question chips. */
  coderpadContext?: CoderPadStatusSummary | null;
  detectedQuestions?: readonly DetectedBrowserQuestion[];
  onAnswerDetectedQuestion?: (question: DetectedBrowserQuestion) => void;
  onDismissDetectedQuestion?: (questionId: string) => void;
  pendingQuestionPrompt?: PendingQuestionPrompt | null;
  onConsumePendingQuestionPrompt?: (seq: number) => void;
  /** PA-191: vault root path to derive per-turn changed-file chips. */
  vaultRootPath?: string;
  onOpenChangedFileNote?: (relPath: string) => void;
  onOpenChangedFileDiff?: (target: ChangedFileDiffTarget) => void;
  /** PA-284: Notes vault Ask AI → Annotate bridge (live coding session only). */
  activeVaultId?: string | null;
  activeNotePath?: string | null;
  onAnnotationsChanged?: () => void;
  onFocusAnnotation?: (ann: NoteAnnotation) => void;
  onOpenNoteWithHeading?: (relPath: string, heading?: string | null) => void;
  /** Optional override for empty-chat starter prompt chips. */
  starterPrompts?: readonly { label: string; prompt: string }[];
  /** Called whenever a turn completes (e.g. so the vault panel refreshes chat list or fallback-syncs). */
  onTurnComplete?: () => void;
  /** Reports live status/busy/approval/title back to an embedding container. */
  onStatusChange?: (info: {
    status: SessionStatus;
    busy: boolean;
    awaitingApproval: boolean;
    title: string | null;
  }) => void;
}

const CODING_STARTER_PROMPTS = [
  { label: 'Explain the architecture', prompt: 'Explain the architecture of this repo' },
  { label: 'Run the tests', prompt: 'Run the test suite and check for failures' },
  { label: 'Find TODOs', prompt: 'Find TODOs and code quality issues' },
];

/**
 * PA-191: Live-listen mic capture runs only in the pane that currently owns
 * voice for this session (`voiceOwners`). Standalone full-page desktop tabs
 * keep ownership when switching tabs (unchanged from pre-PA-191 behaviour),
 * inactive embedded vault panels never capture, and when two copies of the
 * same session are mounted simultaneously strictly one captures.
 */
export function shouldCaptureAgentVoice(voiceOwned: boolean, serverVoiceModeEnabled: boolean): boolean {
  return voiceOwned && serverVoiceModeEnabled;
}

/**
 * PA-191: TTS talk-back playback runs only in the pane that currently owns
 * voice for this session so two mounted copies never speak a reply twice while
 * standalone full-page desktop tabs continue speaking across tab switches.
 */
export function shouldPlayAgentTts(voiceOwned: boolean): boolean {
  return voiceOwned;
}

/**
 * Shared structured coding-agent chat pane used by both the full-page
 * `AgentPage` route and the Notes vault side panel (`VaultChatPanel`, PA-191).
 */
export function AgentPane({
  sessionId,
  onBack,
  onApiError,
  onResumed,
  active = true,
  jumpTarget = null,
  embedded = false,
  projects,
  initialSession,
  initialModes,
  initialPickingMode = false,
  workspaceFiles,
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
  vaultRootPath,
  onOpenChangedFileNote,
  onOpenChangedFileDiff,
  activeVaultId = null,
  activeNotePath = null,
  onAnnotationsChanged,
  onFocusAnnotation,
  onOpenNoteWithHeading,
  starterPrompts = CODING_STARTER_PROMPTS,
  onTurnComplete,
  onStatusChange,
}: AgentPaneProps): JSX.Element {
  const api = useHostApi();
  // PA-165: bumped on every finished turn, so a turn that ends while this page
  // is on screen is marked read — see `useMarkChatRead`.
  const [turnsFinished, setTurnsFinished] = useState(0);
  useMarkChatRead('session', sessionId, { active, turnSignal: turnsFinished });
  // PA-178: the project's shared browser. A coding agent has no handoff tool —
  // it says in its reply that it needs a person, and this is where they go.
  const sharedBrowser = useBrowserScope({ sessionId }, turnsFinished);
  const endpoint = useHostEndpoint();
  const hubHostId = useHubHostId();
  const connRef = useRef<TerminalConnection | null>(null);
  // PA-284: Coding-agent transcripts are owned by the agent CLI on disk, so
  // selection anchors are tracked in tab state keyed by the sent prompt for
  // the live session only (documented limitation).
  const [liveAnchorsByPrompt, setLiveAnchorsByPrompt] = useState<Record<string, NoteSelectionAnchor>>({});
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
    setLiveAnchorsByPrompt({});
    setAnnotatePopover(null);
    setAnnotatedByItemKey({});
  }, [sessionId]);

  const recordLiveSelectionAnchor = useCallback(
    (outgoingPrompt: string) => {
      const parsed = parseNoteContextBlock(outgoingPrompt);
      if (!parsed.noteContext?.selection) return;
      const anchor = buildEffectiveSelectionAnchor(noteContext);
      if (!anchor) return;
      const key = outgoingPrompt.trim();
      const cleanKey = parsed.text.trim();
      setLiveAnchorsByPrompt((prev) => ({
        ...prev,
        ...(key ? { [key]: anchor } : {}),
        ...(cleanKey ? { [cleanKey]: anchor } : {}),
      }));
    },
    [noteContext],
  );

  const getLiveTurnSelectionAnchor = useCallback(
    (turn: TurnNode): NoteSelectionAnchor | null => {
      const prompt = turn.prompt;
      if (!prompt) return null;
      const rawKey = (prompt.rawText ?? '').trim();
      if (rawKey && liveAnchorsByPrompt[rawKey]) return liveAnchorsByPrompt[rawKey]!;
      const textKey = (prompt.text ?? '').trim();
      if (textKey && liveAnchorsByPrompt[textKey]) return liveAnchorsByPrompt[textKey]!;
      return null;
    },
    [liveAnchorsByPrompt],
  );
  /**
   * PA-40: set just before this tab's own `terminate()` fires its request,
   * not after it resolves — the server's `terminated` push can arrive over
   * the WS connection before the HTTP response does, and this has to be in
   * place by then. Lets this tab tell "I'm the one who just stopped this" (stay
   * open, show the resume prompt below, same as before this fix) apart from
   * "a *different* tab/view stopped it" (close, per the ticket). Read once
   * and cleared, so a *second*, later stop from elsewhere is not mistaken for
   * an echo of this one.
   */
  const stoppedHereRef = useRef(false);
  const coarsePointer = useMediaQuery('(pointer: coarse)');
  const [transcript, setTranscript] = useState<TranscriptState>(() =>
    initialModes && initialModes.length > 0
      ? { ...emptyTranscript(), modes: initialModes }
      : emptyTranscript(),
  );
  const [session, setSession] = useState<SessionInfo | null>(() =>
    initialSession && initialSession.id === sessionId ? initialSession : null,
  );
  useEffect(() => {
    if (!active || embedded || !session?.title) return;
    const scopeKey = `session:${sessionId}`;
    reportActiveWindowContextTitle({
      scopeKey,
      title: session.title,
      subtitle: session.workspaceLabel ?? null,
    });
    return () => {
      clearActiveWindowContextTitle(scopeKey);
    };
  }, [active, embedded, sessionId, session?.title, session?.workspaceLabel]);
  const [status, setStatus] = useState<SessionStatus>(() =>
    initialSession && initialSession.id === sessionId ? initialSession.status : 'starting',
  );
  const ciBuilds = useCiBuilds({
    endpoint,
    enabled: active && !embedded,
    onApiError,
  });
  const latestCiBuild = useMemo(
    () => latestBuildForSession(ciBuilds.items, sessionId, session?.agentSessionId ?? null),
    [ciBuilds.items, sessionId, session?.agentSessionId],
  );
  const [sendingCiFailure, setSendingCiFailure] = useState(false);
  const [ciFailureResult, setCiFailureResult] = useState<SendCiFailureResponse | null>(null);
  const [ciFailureError, setCiFailureError] = useState<string | null>(null);
  useEffect(() => {
    setCiFailureResult(null);
    setCiFailureError(null);
  }, [sessionId, latestCiBuild?.id]);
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
          if (res.resumed && res.sessionId && res.sessionId !== sessionId) {
            onResumed(res.sessionId);
          }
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
    [api, ciBuilds, onApiError, onResumed, sendingCiFailure, sessionId],
  );
  const [connection, setConnection] = useState<ConnectionState>('connecting');
  const [fatal, setFatal] = useState<string | null>(null);
  // PA-36: narrower than `fatal` on purpose — `fatal` also covers a stale
  // bundle after a protocol-version mismatch (see `TerminalConnection`'s
  // `onFatal`), which must *not* auto-close the tab (reloading fixes it;
  // closing does not, and every other open tab has the same problem). Only
  // "the session itself is gone" — a 404 or a `not_found` error frame —
  // should trigger the auto-close below.
  const [missing, setMissing] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const truncatedFromSeqRef = useRef<number | null>(null);
  const [deciding, setDeciding] = useState(false);
  const [showFiles, setShowFiles] = useState(false);
  const [showDisclosures, setShowDisclosures] = useState(false);
  const [showBackgroundTasks, setShowBackgroundTasks] = useState(false);
  const [artifactsSupported, setArtifactsSupported] = useState(false);
  const [artifacts, setArtifacts] = useState<SessionArtifact[]>([]);
  const [artifactsOpen, setArtifactsOpen] = useState(false);
  const [diffOpen, setDiffOpen] = useState(false);
  const [artifactsLoading, setArtifactsLoading] = useState(false);
  const [artifactsError, setArtifactsError] = useState<string | null>(null);
  const [selectedArtifactName, setSelectedArtifactName] = useState<string | null>(null);
  const [resuming, setResuming] = useState(false);
  const resumingRef = useRef(false);
  /**
   * Agent to resume this conversation *as*, when the user picked one that is
   * not the agent it ran on before (PA-19). Null means "keep whatever it was",
   * which is the behaviour that existed before this control did.
   */
  const [resumeAgent, setResumeAgent] = useState<string | null>(null);
  /** Local prompt-bar model/effort overrides chosen while a stopped session is waiting to resume. */
  const [resumeModel, setResumeModel] = useState<string | null>(null);
  const [resumeEffort, setResumeEffort] = useState<EffortLevel | null | undefined>(undefined);
  const [agents, setAgents] = useState<AgentInfo[]>([]);
  /** PA-20: whether the server has `POCKETAGENT_LIVE_STT_URL` configured at
      all — gates the mic button. Fetched once per page mount rather than
      threaded down from a higher-level app state, since nothing above this
      page currently fetches `/api/settings` at all. */
  const [voiceEnabled, setVoiceEnabled] = useState(false);
  /** PA-20 Phase 2: mirrors `SessionInfo.voiceModeEnabled`/`voice_mode_changed` —
      the *actual* server-side state, not merely "did I click the toggle,"
      so a reconnect or a second tab never shows a stale indicator. */
  const [liveListenActive, setLiveListenActive] = useState(false);
  const [micLevel, setMicLevel] = useState(0);
  const [liveListenError, setLiveListenError] = useState<string | null>(null);
  /** PA-83 #4: mirrors `TtsPlaybackQueue`'s own playing/not-playing state, so
   *  the composer can offer a dedicated "stop speaking" control distinct
   *  from `onInterrupt` (which stops the agent's *turn*, not just its
   *  already-generated audio — see `handleStopSpeaking` below). */
  const [isSpeaking, setIsSpeaking] = useState(false);
  /** Set from the connection effect, read from `handleStopSpeaking` outside
   *  it — same "closure var + ref bridges an effect-scoped instance to an
   *  event handler defined outside the effect" pattern `connRef` already
   *  uses for the connection itself. */
  const ttsQueueRef = useRef<TtsPlaybackQueue | null>(null);
  /** PA-83 #1: the live-listen sensitivity/silence-duration settings,
   *  fetched once alongside `voiceEnabled` below and read fresh by
   *  `syncLiveListen` every time it actually constructs a
   *  `LiveListenController` — a ref rather than state so a settings fetch
   *  that resolves after this session's connection effect has already run
   *  is still picked up on the *next* live-listen start, with no need to
   *  recreate that effect (which would tear down and reopen the socket). */
  const vadOptionsRef = useRef<Partial<VadOptions>>({});
  /**
   * PA-85: utterances the harness judged borderline — parked in the composer
   * instead of being sent or discarded.
   *
   * A list with monotonic `seq`s rather than one slot, because `PromptBox`
   * consumes it as a high-water mark: that is what makes the handoff
   * idempotent across a remount (a desktop tab switch, or the layout
   * boundary swapping the whole shell) while still delivering two parks that
   * resolve in the same React batch. Accumulating here is cheap — a parked
   * utterance is a short string, and the list only grows while someone is
   * ignoring the composer.
   */
  const [reviewText, setReviewText] = useState<{ items: { text: string; seq: number }[] } | null>(null);
  const reviewSeqRef = useRef(0);
  /**
   * PA-85: a transient, non-error explanation of something the harness just
   * did — "Ignored — filler only (\"oh\")". Deliberately separate from
   * `liveListenError`, which means the mic is broken and stays up until
   * something fixes it; this is informational and clears itself.
   *
   * It exists because a *silent* rejection is the worst failure this feature
   * can have: with no feedback the user concludes the microphone is dead and
   * repeats themselves louder, which is exactly the experience the harness
   * was supposed to improve.
   */
  const [liveListenNotice, setLiveListenNotice] = useState<string | null>(null);
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  function showLiveListenNotice(message: string): void {
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
    setLiveListenNotice(message);
    noticeTimerRef.current = setTimeout(() => setLiveListenNotice(null), LIVE_LISTEN_NOTICE_MS);
  }
  const [pickingAgent, setPickingAgent] = useState(false);
  const [pickingMode, setPickingMode] = useState(initialPickingMode);
  const [modeAnchorRect, setModeAnchorRect] = useState<ModePopoverAnchorRect | null>(null);
  const modeChipRef = useRef<HTMLButtonElement | null>(null);
  /** PA-235: `/models` model picker sheet state. */
  const [pickingModel, setPickingModel] = useState(false);
  const [modelPickerOptions, setModelPickerOptions] = useState<SelectorOption[]>([]);
  /** PA-235: `/share` publication-disclosure confirmation state. */
  const [confirmingShare, setConfirmingShare] = useState(false);
  /** PA-236: latest pi `/export` HTML file offered for download. */
  const [latestExport, setLatestExport] = useState<{
    filename: string;
    url: string;
    relPath: string;
  } | null>(null);
  /** PA-233/PA-234/PA-235: `/resume` & `/sessions` conversation/session picker state. */
  const [pickingResumeConversation, setPickingResumeConversation] = useState(false);
  const [resumeOptions, setResumeOptions] = useState<
    Array<
      | {
          readonly kind: 'claude_conversation';
          readonly id: string;
          readonly label: string;
          readonly detail: string;
          readonly conversation: ConversationInfo;
        }
      | {
          readonly kind: 'agent_session';
          readonly id: string;
          readonly label: string;
          readonly detail: string;
          readonly session: SessionInfo;
        }
    >
  >([]);
  /** PA-234: monotonic draft replacement pushed by `/mention [query]` -> `@[query]`. */
  const [replaceDraft, setReplaceDraft] = useState<{ text: string; seq: number } | null>(null);
  /** PA-233: `/add-dir` spawn-time restart confirmation state. */
  const [pendingAddDir, setPendingAddDir] = useState<{
    path: string;
    nextDirs: string[];
  } | null>(null);
  const [restartingAddDir, setRestartingAddDir] = useState(false);
  const [confirmingStop, setConfirmingStop] = useState(false);
  const [stopping, setStopping] = useState(false);
  /** Prior conversation, kept apart from the live transcript on purpose: a
      replay frame replaces the live one wholesale and would otherwise wipe it. */
  const [history, setHistory] = useState<TranscriptItem[]>([]);
  const [projectVocab, setProjectVocab] = useState<{ files: string[]; branches: string[] }>(() => ({
    files: [],
    branches: [],
  }));

  useEffect(() => {
    const cwd = session?.cwd;
    if (!cwd) {
      setProjectVocab({ files: [], branches: [] });
      return;
    }
    const cached = getCachedProjectVocabulary(endpoint.id, cwd);
    setProjectVocab(cached);
    let cancelled = false;
    void loadProjectVocabulary(api, endpoint.id, cwd, { sessionId }).then((loaded) => {
      if (!cancelled) setProjectVocab(loaded);
    });
    return () => {
      cancelled = true;
    };
  }, [api, endpoint.id, session?.cwd, sessionId]);

  // Freeze autocomplete vocabulary/tail extraction while the agent is actively
  // streaming so every token doesn't re-run regex extraction and rebuild
  // PromptBox's completion vocabulary; refreshes as soon as the turn settles.
  const settledItemsRef = useRef<{ sessionId: string; items: TranscriptItem[] }>({
    sessionId,
    items: transcript.items,
  });
  if (
    settledItemsRef.current.sessionId !== sessionId ||
    !transcript.busy ||
    (settledItemsRef.current.items.length === 0 && transcript.items.length > 0)
  ) {
    settledItemsRef.current = { sessionId, items: transcript.items };
  }
  const settledTranscriptItems = settledItemsRef.current.items;

  const vocabularySources = useMemo<Omit<VocabularySources, 'commands'>>(() => {
    const allItems = history.length > 0 ? [...history, ...settledTranscriptItems] : settledTranscriptItems;
    const extracted = extractTranscriptVocabulary(allItems, transcript.files, session?.cwd);
    const titleJira = session?.title ? extractJiraKeys(session.title) : [];
    return {
      projectFiles: projectVocab.files,
      sessionFiles: extracted.files,
      symbols: extracted.symbols,
      branches: [...projectVocab.branches, ...extracted.branches],
      jiraKeys: [...titleJira, ...extracted.jiraKeys],
    };
  }, [history, settledTranscriptItems, transcript.files, session?.cwd, session?.title, projectVocab]);
  const lastAssistantReply = useMemo(() => {
    const allItems = history.length > 0 ? [...history, ...settledTranscriptItems] : settledTranscriptItems;
    return extractLastAssistantReply(allItems);
  }, [history, settledTranscriptItems]);
  const autocompleteTail = useMemo(() => {
    const allItems = history.length > 0 ? [...history, ...settledTranscriptItems] : settledTranscriptItems;
    return extractConversationTailForAutocomplete(allItems, session?.cwd);
  }, [history, settledTranscriptItems, session?.cwd]);
  const autocompleteTarget = useMemo(
    () => ({
      sessionId,
      ...(session?.cwd ? { projectPath: session.cwd } : {}),
    }),
    [sessionId, session?.cwd],
  );
  /**
   * Prompts of ours parked on a busy working tree (PA-11), oldest first.
   *
   * A list rather than one slot: nothing stops someone sending twice while the
   * tree is busy, and a single slot would hide the first message behind the
   * second — leaving it undeliverable *and* uncancellable, since the only place
   * a queued prompt can be cancelled is here.
   *
   * Replayed on attach as well as pushed live, so reconnecting mid-wait shows
   * the same thing rather than an apparently empty composer.
   */
  const [queuedPrompts, setQueuedPrompts] = useState<
    {
      promptId: string;
      position: number;
      treeRoot: string;
      waitingForResume?: boolean;
      failedReason?: string | null;
      text?: string;
    }[]
  >([]);

  const onTurnCompleteRef = useRef(onTurnComplete);
  useEffect(() => {
    onTurnCompleteRef.current = onTurnComplete;
  }, [onTurnComplete]);

  // PA-191: coordinate voice & TTS ownership across panes sharing `sessionId`
  // without reconnecting the WebSocket on tab switch or panel collapse.
  const voiceOwnerRef = useRef<VoiceOwnerHandle | null>(null);
  const voiceOwnedRef = useRef(!embedded || active);
  const reconcileActiveVoiceRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    const handle = voiceOwners.register(
      `session:${sessionId}`,
      { active, embedded },
      () => {
        voiceOwnedRef.current = handle.ownsVoice();
        reconcileActiveVoiceRef.current?.();
      },
    );
    voiceOwnerRef.current = handle;
    voiceOwnedRef.current = handle.ownsVoice();
    reconcileActiveVoiceRef.current?.();
    return () => {
      handle.release();
      if (voiceOwnerRef.current === handle) voiceOwnerRef.current = null;
      voiceOwnedRef.current = false;
    };
  }, [sessionId]);

  useEffect(() => {
    const handle = voiceOwnerRef.current;
    if (!handle) {
      voiceOwnedRef.current = !embedded || active;
      reconcileActiveVoiceRef.current?.();
      return;
    }
    handle.update({ active, embedded });
    voiceOwnedRef.current = handle.ownsVoice();
    reconcileActiveVoiceRef.current?.();
  }, [active, embedded]);

  useEffect(() => {
    onStatusChange?.({
      status,
      busy: transcript.busy,
      awaitingApproval: transcript.pending.length > 0,
      title: session?.title ?? null,
    });
  }, [onStatusChange, status, transcript.busy, transcript.pending.length, session?.title]);

  useAgentTurnLiveActivity({
    kind: 'session',
    targetId: sessionId,
    hostId: hubHostId,
    busy: transcript.busy,
    awaitingApproval: transcript.pending.length > 0,
    pendingApprovals: transcript.pending.length,
    startedAtMs: session?.busySince ?? null,
  });

  // PA-348: Report actionable pending approvals from background tabs so the
  // native floating glass approval banner appears immediately over Notes/Ink/other sessions.
  useEffect(() => {
    const reportedIds: string[] = [];
    if (!active) {
      const hostSegment = hubHostId ?? (endpoint.id !== 'local' ? endpoint.id : undefined);
      const url = buildApprovalBannerUrl('coding', sessionId, hostSegment);
      for (const req of transcript.pending) {
        if (req.questions !== null) continue;
        reportedIds.push(req.id);
        reportMountedPendingApproval({
          approvalId: req.id,
          sessionId,
          ...(hostSegment ? { hostId: hostSegment } : {}),
          agentKind: 'coding',
          url,
        });
      }
    }
    return () => {
      for (const id of reportedIds) {
        clearMountedPendingApproval(id);
      }
    };
  }, [active, transcript.pending, sessionId, hubHostId, endpoint.id]);

  useEffect(() => {
    // Reset live state when switching sessionId in place so a contiguous replay
    // for the new session never folds onto the previous session's transcript.
    setTranscript(emptyTranscript());
    setNotice(null);
    setQueuedPrompts([]);
    resumingRef.current = false;
    setResuming(false);
    setResumeAgent(null);
    setResumeModel(null);
    setResumeEffort(undefined);
    setReviewText(null);
    setReplaceDraft(null);
    truncatedFromSeqRef.current = null;

    // Plain closure variable, not a ref: every handler below is recreated
    // together whenever this effect re-runs (on `sessionId` change), so they
    // always see the latest write here without the staleness a `session`
    // state read would have inside this same closure.
    let latestTitle: string | null = null;

    // PA-20 Phases 2-4: one `TtsPlaybackQueue` for this connection's whole
    // lifetime (created eagerly — it needs no mic permission, so there is no
    // reason to defer it) and a `LiveListenController` created/destroyed as
    // the session's live-listen toggle actually flips. Both live in this
    // effect's closure, not component state: neither needs to trigger a
    // re-render on their own, and they must be torn down in lockstep with
    // this same connection on cleanup.
    const ttsQueue = new TtsPlaybackQueue(
      (playing) => {
        setIsSpeaking(playing);
        reportActiveVoicePhase(playing ? 'speaking' : 'listening');
      },
      undefined,
      (level) => reportActiveVoicePlaybackLevel(level),
    );
    ttsQueueRef.current = ttsQueue;
    let liveListen: LiveListenController | null = null;
    let liveListenVoiceHud: NativeVoiceRegistration | null = null;
    let liveListenStarting = false;
    // The most recently requested local capture state, kept separate from
    // `liveListen` itself (which only reflects a *committed* controller) —
    // `start()` can take a few hundred ms (the mic permission prompt), and a
    // `voice_mode_changed(false)` or tab-hide landing during that window must
    // not be lost just because there was nothing yet to stop.
    let desiredLiveListen = false;
    // The server's authoritative voice-mode toggle for this session, separate
    // from `desiredLiveListen` (which is gated on `activeRef.current`).
    let serverVoiceModeEnabled = false;

    /**
     * Reconciles the real `LiveListenController` (a live mic stream) with
     * `shouldCaptureAgentVoice(active, serverVoiceModeEnabled)`. Called whenever
     * server voice state arrives (`onAttached`, `onStatus`, `onVoiceModeChanged`)
     * AND whenever `active` flips (tab switch / side-panel collapse).
     *
     * When stopping locally because this pane became hidden (`notifyServerStop:
     * false`), we silence local mic + audio WITHOUT sending `stop_speech` to
     * the server so another active copy of the same session keeps voice intact.
     */
    async function syncLiveListen(
      shouldBeOn: boolean,
      opts: { notifyServerStop?: boolean } = {},
    ): Promise<void> {
      desiredLiveListen = shouldBeOn;
      // PA-83: the speaker is decided here, *before* the two convergence
      // guards below — those are about whether the mic controller already
      // matches the requested state, and both of them return early in
      // exactly the cases that still need the talk-back silenced (a start
      // still in flight, or a controller that never came up because the
      // mic failed). Switching the stream off means nothing is talking,
      // full stop; switching it on re-arms a queue an earlier stop muted.
      if (shouldBeOn) {
        ttsQueue.arm();
        void unlockAudioContext();
      } else {
        ttsQueue.stop();
      }
      // A start already in flight will re-check `desiredLiveListen` itself
      // the moment it settles (see the `finally` block below) — calling in
      // again here would race it rather than help it.
      if (liveListenStarting) return;
      if (shouldBeOn === (liveListen !== null)) return;

      if (!shouldBeOn) {
        const controller = liveListen;
        liveListen = null;
        liveListenVoiceHud?.unregister();
        liveListenVoiceHud = null;
        setMicLevel(0);
        // The local queue is already muted above; notify the server half only
        // when voice mode itself turned off, not when merely hiding this pane.
        if (opts.notifyServerStop !== false) {
          conn.sendStopSpeech();
        }
        await controller?.stop();
        return;
      }

      liveListenStarting = true;
      const controller = new LiveListenController({
        vad: vadOptionsRef.current,
        onUtterance: (utterance) => {
          if (!utterance.audioBase64) {
            // Nothing was captured, so nothing can clear a barge-in pause —
            // do it here or the talk-back stays silent forever.
            ttsQueue.resume();
            return;
          }
          void (async () => {
            try {
              const { text, words, durationSec } = await api.transcribeVoice(sessionId, {
                data: utterance.audioBase64,
                durationMs: utterance.durationMs,
              });
              const trimmed = text.trim();
              if (!trimmed) {
                ttsQueue.resume();
                return;
              }
              // PA-83 #3: an embedded "skip" (and its few short variants)
              // controls the talk-back only — it must never be forwarded to
              // the agent as a prompt, unlike every other transcribed
              // utterance. Both calls matter, and for different reasons:
              // `ttsQueue.stop()` silences (and durably mutes) this tab,
              // covering the sentences already synthesized and in flight
              // toward it, while `sendStopSpeech()` stops the server's pump
              // producing the rest of them at all — which is what keeps a
              // long reply from spending the whole TTS budget on audio
              // nobody will hear.
              if (isSkipCommand(trimmed)) {
                ttsQueue.stop();
                conn.sendStopSpeech();
                return;
              }

              // PA-85: the harness, and the one place its three verdicts are
              // acted on. Each also resolves the barge-in pause `onSpeechStart`
              // opened, in a different direction — which is the whole reason
              // the interrupt was deferred to here instead of being sent the
              // instant energy was detected.
              const judgement = judgeUtterance({
                text,
                ...(words ? { words } : {}),
                ...(durationSec !== undefined ? { durationSec } : {}),
                durationMs: utterance.durationMs,
                ...(utterance.voicedMs !== undefined ? { voicedMs: utterance.voicedMs } : {}),
              });

              if (judgement.verdict === 'drop') {
                // Junk. Undo the pause and keep reading — a cough must not
                // cost the user the rest of the reply. Never silent, though:
                // a rejection the user cannot see is indistinguishable from a
                // dead microphone, which is why this notice exists.
                ttsQueue.resume();
                showLiveListenNotice(`Ignored — ${judgement.reason}`);
                return;
              }

              if (judgement.verdict === 'review') {
                // Neither sent nor discarded. If this interrupted the
                // talk-back, the human clearly engaged, so stop it — but do
                // *not* interrupt the turn, since no prompt is being sent and
                // killing it would destroy work for nothing. Guarded so an
                // utterance that interrupted nothing does not leave the queue
                // durably muted for no reason.
                if (ttsQueue.isPaused() || ttsQueue.isPlaying()) {
                  ttsQueue.stop();
                  conn.sendStopSpeech();
                }
                const seq = reviewSeqRef.current++;
                setReviewText((prev) => ({ items: [...(prev?.items ?? []), { text: trimmed, seq }] }));
                showLiveListenNotice(`Parked for review — ${judgement.reason}`);
                return;
              }

              // A real command. *Now* the barge-in is a genuine interruption,
              // so commit it: stop the talk-back durably and end the turn the
              // new prompt is replacing.
              if (ttsQueue.isPaused() || ttsQueue.isPlaying()) {
                ttsQueue.stop();
                conn.sendInterrupt();
              }
              handleSendRef.current(text);
            } catch (err) {
              // A failed transcription is not evidence about the utterance,
              // so the pause is undone rather than committed — the reply
              // carries on and the error is surfaced.
              ttsQueue.resume();
              setLiveListenError(
                err instanceof Error ? err.message : 'Could not transcribe that recording.',
              );
            }
          })();
        },
        /**
         * Barge-in (Phase 4), made two-stage by PA-85.
         *
         * This fires on a raw RMS threshold crossing, with no transcript
         * involved — so before PA-85 it sent `interrupt` and *destroyed a
         * turn in flight* on any cough or keyboard knock loud enough to trip
         * the VAD. That was strictly worse than the filler-prompt problem the
         * ticket was actually about, and a harness that only filtered the
         * prompt path would have left it untouched.
         *
         * So the fast, reversible half happens here (pause playback, which is
         * what makes barge-in feel responsive) and the irreversible half — the
         * `interrupt` — waits for the harness's verdict in `onUtterance`
         * above. A real command commits it; junk undoes it.
         */
        onSpeechStart: () => {
          liveListenVoiceHud?.reportTurnEvent('speech-start');
          liveListenVoiceHud?.reportPhase('listening');
          if (!ttsQueue.isPlaying()) return;
          ttsQueue.pause();
        },
        // The VAD rejected that run, so no utterance is coming and nothing
        // else will ever resolve the pause above. Undoing it here is what
        // keeps a discarded cough from silencing the rest of the reply.
        //
        // It also reports itself, for the same reason every harness verdict
        // does: this is a rejection, it is the one the Tier 1 gate made *more*
        // frequent, and a rejection nobody can see is how a working
        // microphone comes to look broken.
        onSpeechDiscarded: () => {
          ttsQueue.resume();
          showLiveListenNotice('Ignored — too short or not sustained');
        },
        onLevel: (level) => {
          setMicLevel(level);
          liveListenVoiceHud?.reportLevel(level);
        },
        onError: (message) => {
          setLiveListenError(message);
          liveListen = null;
          liveListenVoiceHud?.unregister();
          liveListenVoiceHud = null;
          desiredLiveListen = false;
          setMicLevel(0);
          // The capture died, possibly mid-utterance and therefore possibly
          // mid barge-in pause. No further frames will arrive, so neither
          // `onSpeechDiscarded` nor `onUtterance` can resolve it. Recovery
          // would otherwise depend on `sendVoiceMode(false)` round-tripping
          // back through the socket — which is exactly what may also be down
          // when capture dies. Stop locally and unconditionally.
          ttsQueue.stop();
          // The capture died out from under the toggle — tell the server so
          // `SessionInfo.voiceModeEnabled` (and every other tab's indicator)
          // stops claiming the mic is live when it demonstrably is not.
          conn.sendVoiceMode(false);
        },
      });
      try {
        await controller.start();
        if (!desiredLiveListen) {
          // Toggled off again while the permission prompt was still
          // pending — honor the *latest* request rather than the one that
          // kicked off this call.
          await controller.stop();
          return;
        }
        liveListen = controller;
        liveListenVoiceHud?.unregister();
        liveListenVoiceHud = registerNativeVoiceSession({
          mode: 'live-listen',
          getMuted: () => controller.isMuted,
          setMuted: (muted) => controller.setMuted(muted),
          stop: () => {
            conn.sendVoiceMode(false);
            void syncLiveListen(false);
          },
          interrupt: () => ttsQueue.stop(),
        });
        setLiveListenError(null);
      } catch (err) {
        setLiveListenError(err instanceof Error ? err.message : 'Could not start live listening.');
        // Without this, the `finally` block's own convergence check would
        // see `desiredLiveListen` still `true` against a `liveListen` that
        // never got set and immediately retry — an infinite loop on any
        // permanent failure (e.g. an unsupported browser), not just a
        // transient one.
        desiredLiveListen = false;
        conn.sendVoiceMode(false);
      } finally {
        liveListenStarting = false;
        // Converges any request that arrived mid-start (a no-op if nothing
        // changed — `syncLiveListen` itself checks that first).
        if (desiredLiveListen !== (liveListen !== null)) {
          void syncLiveListen(desiredLiveListen, { notifyServerStop: !serverVoiceModeEnabled });
        }
      }
    }

    reconcileActiveVoiceRef.current = () => {
      const wantCapture = shouldCaptureAgentVoice(voiceOwnedRef.current, serverVoiceModeEnabled);
      void syncLiveListen(wantCapture, { notifyServerStop: false });
      if (!shouldPlayAgentTts(voiceOwnedRef.current)) {
        ttsQueue.stop();
      }
    };

    const conn = new TerminalConnection({
      // The socket is bound to *this pane's* host, not to whichever host the
      // sidebar is currently showing (PA-67) — that is what lets a session on
      // one machine keep streaming while you browse another.
      endpoint,
      handlers: {
        onConnectionState: setConnection,
        onAttached: (info) => {
          latestTitle = info.title;
          setSession((prev) => mergeSessionGitMeta(prev, info));
          setStatus(info.status);
          setFatal(null);
          setMissing(false);
          serverVoiceModeEnabled = info.voiceModeEnabled;
          setLiveListenActive(info.voiceModeEnabled);
          void syncLiveListen(shouldCaptureAgentVoice(voiceOwnedRef.current, info.voiceModeEnabled), {
            notifyServerStop: !info.voiceModeEnabled,
          });
        },
        onStatus: (next, info) => {
          setStatus(next);
          // PA-83: a session ending for *any* reason — this tab's own Stop
          // button, another tab's, an idle timeout — must hard-stop talk
          // back here too; the server-side fix (`SessionManager.terminate`
          // now cancelling voice immediately) only covers *new* synthesis,
          // not audio already sent to (or mid-flight toward) this tab.
          if (isTerminalStatus(next)) ttsQueue.stop();
          if (info) {
            latestTitle = info.title;
            setSession((prev) => mergeSessionGitMeta(prev, info));
            serverVoiceModeEnabled = info.voiceModeEnabled;
            setLiveListenActive(info.voiceModeEnabled);
            void syncLiveListen(shouldCaptureAgentVoice(voiceOwnedRef.current, info.voiceModeEnabled), {
              notifyServerStop: !info.voiceModeEnabled,
            });
          }
        },
        // PA-20 Phase 2: broadcast to every tab attached to this session,
        // including the one that toggled it — see `VoiceTtsService.notifyModeChanged`'s
        // doc comment on the server side for why this is the single source
        // of truth rather than the toggle click optimistically flipping
        // local state.
        onVoiceModeChanged: (enabled) => {
          serverVoiceModeEnabled = enabled;
          setLiveListenActive(enabled);
          void syncLiveListen(shouldCaptureAgentVoice(voiceOwnedRef.current, enabled), {
            notifyServerStop: !enabled,
          });
        },
        // PA-20 Phase 3: one sentence's synthesized reply audio. `data` is
        // empty on the pure end-of-turn marker — `TtsPlaybackQueue.enqueue`
        // already no-ops on that, so nothing needs filtering here.
        onTtsAudio: (chunk) => {
          if (!shouldPlayAgentTts(voiceOwnedRef.current)) return;
          ttsQueue.enqueue(chunk.data, chunk.sampleRateHz);
        },
        onAgentEvent: (event) => {
          setTranscript((prev) => applyEvent(prev, event));
          // PA-83: a new turn is the one thing that lets the talk-back speak
          // again after a stop — the same rule, and the same trigger,
          // `VoiceTtsService.mutedUntilNextTurn` uses on the server. Without
          // it the local queue would stay muted for the rest of the session
          // once anything ever stopped it.
          if (event.kind === 'user_prompt' && shouldPlayAgentTts(voiceOwnedRef.current)) ttsQueue.arm();
          if (event.kind === 'rate_limit' && event.resetsAt === null) {
            // agy reports the exhaustion in its turn stream but puts the reset
            // schedule in `/usage`; use the already-cached endpoint rather
            // than parsing an unstable provider error sentence.
            void api.getUsage().then(({ usage }) => {
              const agentUsage = usage.find((entry) => entry.agent === event.provider);
              const windows = agentUsage?.windows ?? [];
              const exhausted = windows.find((window) => window.percentUsed >= 100);
              const resetLabel = exhausted?.resetsAtLabel ?? null;
              if (exhausted && resetLabel) {
                setTranscript((prev) =>
                  applyEvent(prev, { ...event, resetsAtLabel: resetLabel }),
                );
              } else if (windows.length > 0 && windows.every((w) => w.percentUsed < 100)) {
                // If usage data confirms no window is exhausted, clear the transient limit state.
                setTranscript((prev) => (prev.rateLimit ? { ...prev, rateLimit: null } : prev));
              }
            }).catch(() => {
              // The initial limit signal is still useful even if usage cannot
              // be refreshed (e.g. the agent binary disappeared mid-session).
            });
          }
          if (event.kind === 'permission_request') {
            nativeBridge.haptic('warning');
            liveListenVoiceHud?.reportTurnEvent('pending-approval');
            nativeBridge.announceStatusCue({
              kind: 'approval-needed',
              ...(endpoint.id !== 'local' ? { hostLabel: endpoint.id } : {}),
            });
            // Only fires when the tab is hidden; the sheet is enough otherwise.
            void notifyApproval(event.title, sessionId, endpoint.id);
          }
          if (event.kind === 'turn_complete') {
            nativeBridge.haptic('success');
            liveListenVoiceHud?.reportTurnEvent('turn-complete');
            nativeBridge.announceStatusCue({
              kind: 'agent-finished',
              ...(endpoint.id !== 'local' ? { hostLabel: endpoint.id } : {}),
            });
            setTurnsFinished((n) => n + 1);
            onTurnCompleteRef.current?.();
            // Same tab-hidden gate as the approval alert above; a fully
            // detached client is covered by the server's own push instead.
            void notifyTurnComplete(latestTitle ?? 'Session', sessionId, endpoint.id);
          }
        },
        onAgentReplay: (events, truncated, fromSeq) => {
          // A contiguous reconnect delivers only the missed suffix after
          // `afterSeq`; only reset to empty when the server evicted older
          // events (or the stream epoch changed).
          setTranscript((prev) => applyEvents(truncated ? emptyTranscript() : prev, events));
          if (truncated) {
            truncatedFromSeqRef.current = fromSeq;
            if (!wasTruncationNoticeDismissed(truncationNoticeKey(endpoint.id, sessionId), fromSeq)) {
              setNotice(TRUNCATION_NOTICE);
            }
          }
        },
        onPendingPermissions: (requests) => {
          setTranscript((prev) => mergePending(prev, requests));
        },
        // PA-11. A prompt held back because another agent is mid-turn in the
        // same working tree. Surfaced as its own banner rather than folded into
        // `setNotice`, because it is not a notice — it is a state with two
        // actions, and it must not be dismissible into invisibility.
        onPromptQueued: (promptId, position, treeRoot, waitingForResume, failedReason, text) => {
          setQueuedPrompts((prev) => [
            // Replayed on every attach, so the same id can arrive twice.
            ...prev.filter((p) => p.promptId !== promptId),
            {
              promptId,
              position,
              treeRoot,
              ...(waitingForResume ? { waitingForResume: true } : {}),
              ...(failedReason ? { failedReason } : {}),
              ...(text !== undefined ? { text } : {}),
            },
          ]);
        },
        onPromptReleased: (promptId) => {
          setQueuedPrompts((prev) => prev.filter((p) => p.promptId !== promptId));
        },
        onExit: () => {
          setStatus((prev) => (isTerminalStatus(prev) ? prev : 'exited'));
          // PA-83: see the identical call in `onStatus` above — belt and
          // suspenders, since not every backend/path is guaranteed to push
          // a `status` frame on its way out.
          ttsQueue.stop();
        },
        onError: (code, message) => {
          // PA-83: both codes mean "this session is gone" — including for a
          // *different* tab/view than the one that stopped it (PA-40's own
          // fan-out), which has no other signal telling it to stop talking.
          if (code === 'not_found' || code === 'terminated') ttsQueue.stop();
          if (code === 'not_found') {
            setFatal(message);
            setMissing(true);
          } else if (code === 'terminated') {
            if (stoppedHereRef.current) {
              // This tab's own Stop button caused this; ignore the echo and
              // let the ordinary `exit` event drive the resume prompt below.
              stoppedHereRef.current = false;
            } else {
              setFatal(message);
              setMissing(true);
            }
          } else setNotice(message);
        },

        // Only the message is rendered; `FatalClose`'s `hostId` matters to the
        // host list, not to a page already scoped to one session's host.
        onFatal: (f) => setFatal(f.message),
      },
    });
    connRef.current = conn;
    conn.open(sessionId);
    void ensureNotificationPermission();

    const onMicChange = (): void => {
      if (desiredLiveListen && liveListen && voiceOwnedRef.current) {
        void syncLiveListen(false, { notifyServerStop: false }).then(() => {
          if (shouldCaptureAgentVoice(voiceOwnedRef.current, serverVoiceModeEnabled)) {
            return syncLiveListen(true);
          }
          return undefined;
        });
      }
    };
    if (typeof window !== 'undefined') {
      window.addEventListener(MIC_CHANGE_EVENT, onMicChange);
    }

    return () => {
      reconcileActiveVoiceRef.current = null;
      if (typeof window !== 'undefined') {
        window.removeEventListener(MIC_CHANGE_EVENT, onMicChange);
      }
      conn.close();
      connRef.current = null;
      liveListenVoiceHud?.unregister();
      liveListenVoiceHud = null;
      // Tear down in the same order they were created — the mic (if live)
      // first, so a leftover `LiveListenController` never keeps a stream
      // open after this tab has navigated away from the session.
      void liveListen?.stop();
      ttsQueue.stop();
      ttsQueueRef.current = null;
      setLiveListenActive(false);
      setMicLevel(0);
      setIsSpeaking(false);
    };
  }, [sessionId]);

  const initialSessionRef = useRef(initialSession);
  initialSessionRef.current = initialSession;
  useEffect(() => {
    const seed = initialSessionRef.current;
    if (seed && seed.id === sessionId) return;
    let cancelled = false;
    api
      .getSession(sessionId)
      .then((info) => {
        if (cancelled) return;
        setSession(info);
        setStatus(info.status);
      })
      .catch((err) => {
        if (cancelled) return;
        onApiError(err);
        if (err instanceof ApiError && err.status === 404) {
          setFatal('This session no longer exists.');
          setMissing(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, api, onApiError]);

  // PA-314: On mobile / standalone (no desktop fleet `projects` prop supplied),
  // refresh single-session metadata after each completed turn so the header's
  // git branch/status badge stays fresh without polling `/api/projects`.
  const hasParentProjects = projects !== undefined;
  useEffect(() => {
    if (hasParentProjects || embedded || turnsFinished === 0) return;
    let cancelled = false;
    api
      .getSession(sessionId)
      .then((info) => {
        if (cancelled) return;
        setSession(info);
        setStatus(info.status);
      })
      .catch(() => {
        /* non-fatal: keep last known git metadata */
      });
    return () => {
      cancelled = true;
    };
  }, [api, sessionId, hasParentProjects, embedded, turnsFinished]);

  // PA-85: a pending notice timer must not outlive the page — it would fire
  // `setLiveListenNotice` on an unmounted component.
  useEffect(
    () => () => {
      if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
    },
    [],
  );

  // PA-36: closes this tab (desktop) or navigates back to the list (phone)
  // as soon as the session is confirmed gone — the fix for a tab restored
  // from `open-tabs-pref` after a restart that names a session id nobody
  // ever clicks away from. The "no longer exists" notice below still shows
  // for the one frame before this effect runs.
  useEffect(() => {
    if (missing) onBack();
  }, [missing, onBack]);

  /**
   * Backstory for a resumed conversation.
   *
   * The agent keeps the history internally but never re-emits it, so without
   * this a resumed chat opens blank and looks like it lost everything. Prepended
   * rather than merged: these events happened before anything on this socket,
   * and they are the only ones that can be out of order with the live stream.
   */
  const jumpEventId = jumpTarget?.eventId;
  const jumpTurnIndex = jumpTarget?.turnIndex;

  useEffect(() => {
    let cancelled = false;
    setHistory([]);
    const historyOpts =
      jumpEventId || jumpTurnIndex !== undefined
        ? {
            ...(jumpEventId ? { aroundEventId: jumpEventId } : {}),
            ...(jumpTurnIndex !== undefined ? { aroundTurnIndex: jumpTurnIndex } : {}),
          }
        : undefined;
    api
      .sessionHistory(sessionId, historyOpts)
      .then(({ events }) => {
        if (cancelled || events.length === 0) return;
        setHistory(applyEvents(emptyTranscript(), events).items);
      })
      .catch(() => {
        /* history is a nicety; a session without it still works */
      });
    return () => {
      cancelled = true;
    };
  }, [api, sessionId, jumpEventId, jumpTurnIndex]);

  const sessionImageHref = useCallback(
    (filePath: string) => api.sessionFileUrl(sessionId, filePath),
    [api, sessionId],
  );

  const sessionArtifactUrl = useCallback(
    (name: string, download = false) => api.sessionArtifactFileUrl(sessionId, name, download),
    [api, sessionId],
  );

  const promptAttachFilesRef = useRef<((files: readonly File[]) => void) | null>(null);
  const handleQuickLookAnnotatedFile = useCallback((file: File) => {
    promptAttachFilesRef.current?.([file]);
  }, []);

  const readSessionArtifactText = useCallback(
    (name: string, signal?: AbortSignal) => api.readSessionArtifactText(sessionId, name, signal),
    [api, sessionId],
  );

  const refreshArtifacts = useCallback(async (): Promise<SessionArtifact[]> => {
    setArtifactsLoading(true);
    setArtifactsError(null);
    try {
      const res = await api.listSessionArtifacts(sessionId);
      setArtifactsSupported(res.supported);
      setArtifacts(res.artifacts);
      return res.artifacts;
    } catch (err) {
      setArtifactsError(err instanceof Error ? err.message : 'Could not load artifacts.');
      return [];
    } finally {
      setArtifactsLoading(false);
    }
  }, [api, sessionId]);

  // Reset and load session artifacts on session switch, conversation id discovery,
  // or after each finished turn so newly rendered plans/images show up immediately.
  useEffect(() => {
    setArtifactsOpen(false);
    setSelectedArtifactName(null);
    setArtifacts([]);
    setArtifactsSupported(false);
    setArtifactsError(null);
    setLatestExport(null);
  }, [sessionId]);

  useEffect(() => {
    let cancelled = false;
    void api
      .listSessionArtifacts(sessionId)
      .then((res) => {
        if (cancelled) return;
        setArtifactsSupported(res.supported);
        setArtifacts(res.artifacts);
      })
      .catch(() => {
        // Non-fatal: older servers without /artifacts simply hide the panel button.
      });
    return () => {
      cancelled = true;
    };
  }, [api, sessionId, session?.agentSessionId, turnsFinished]);

  useEffect(() => {
    setDiffOpen(false);
  }, [sessionId]);

  useEffect(() => {
    if (artifactsOpen) {
      void refreshArtifacts();
    }
  }, [artifactsOpen, refreshArtifacts]);

  const sendPrompt = useCallback((text: string, image?: PromptImage, attachments?: string[]): boolean => {
    return connRef.current?.sendPrompt(text, image, attachments) ?? false;
  }, []);

  const sendLocalCommand = useCallback((name: string, args: string): boolean => {
    return connRef.current?.sendLocalCommand(name, args) ?? false;
  }, []);

  const openArtifacts = useCallback(
    (query: string): void => {
      setArtifactsOpen(true);
      if (query) {
        const immediate = matchSessionArtifact(artifacts, query);
        if (immediate) {
          setSelectedArtifactName(immediate.name);
        } else {
          void refreshArtifacts().then((fresh) => {
            const matched = matchSessionArtifact(fresh, query);
            setSelectedArtifactName(matched ? matched.name : null);
          });
        }
      } else {
        setSelectedArtifactName(null);
      }
    },
    [artifacts, refreshArtifacts],
  );

  /** PA-136: a file is uploaded the moment it is attached; the prompt sends its id. */
  const uploadFile = useCallback(
    (file: File, signal: AbortSignal) => api.uploadAttachment(file, signal),
    [api],
  );

  const setMode = useCallback((mode: string) => {
    connRef.current?.sendMode(mode);
  }, []);

  const decide = useCallback(
    (decision: PermissionDecision, message?: string, answer?: AskUserQuestionAnswer) => {
      const request = transcript.pending[0];
      if (!request) return;
      setDeciding(true);
      connRef.current?.sendPermission(request.id, decision, message, answer);
      // Optimistically clear so the sheet closes immediately on a slow link;
      // the authoritative permission_resolved event follows.
      setTranscript((prev) => ({ ...prev, pending: prev.pending.slice(1) }));
      setTimeout(() => setDeciding(false), 250);
    },
    [transcript.pending],
  );

  const terminate = useCallback(async () => {
    setStopping(true);
    stoppedHereRef.current = true;
    // PA-83: silence any in-progress talk-back the instant termination is
    // requested, rather than waiting for the DELETE round trip and then
    // whatever server/status push eventually follows it. The server side
    // (`SessionManager.terminate` now calling `voiceTts.cancel` immediately,
    // not just on the session's eventual `'exit'`) stops *new* synthesis;
    // this stops audio already sent to (or mid-flight toward) this tab.
    ttsQueueRef.current?.stop();
    connRef.current?.sendStopSpeech();
    try {
      await api.deleteSession(sessionId);
    } catch (err) {
      stoppedHereRef.current = false;
      onApiError(err);
    } finally {
      setStopping(false);
      setConfirmingStop(false);
    }
  }, [sessionId, onApiError]);

  const alive = !isTerminalStatus(status);
  const bootResuming = !alive && session?.resuming === true;
  // A stopped/exited session has no process left to send to, but the agent's
  // own conversation survives it — same fact `ProjectList.open` relies on to
  // resume a finished chat from the home screen. Continuing here does the
  // same thing: start a fresh session bound to that conversation and hand it
  // the prompt, rather than leaving the box disabled forever just because
  // *this* session ended. `forkSession: false` matches every other resume
  // path so this does not pile up duplicate chats.
  const canResume = !alive && !bootResuming && !!session?.agentSessionId;
  const effectiveModelState = useMemo(
    () =>
      resolveResumeModelState({
        alive,
        canResume,
        sessionAgent: session?.agent ?? null,
        resumeAgent,
        resumeModelOverride: resumeModel,
        resumeEffortOverride: resumeEffort,
        agents,
        transcriptModels: transcript.models,
        transcriptModel: transcript.model,
        transcriptEffort: transcript.effort,
      }),
    [
      alive,
      canResume,
      session?.agent,
      resumeAgent,
      resumeModel,
      resumeEffort,
      agents,
      transcript.models,
      transcript.model,
      transcript.effort,
    ],
  );
  const effectiveModels = effectiveModelState.models;
  const effectiveModel = effectiveModelState.model;
  const effectiveEffort = effectiveModelState.effort;

  const setModel = useCallback(
    (model: string) => {
      if (!alive && canResume) {
        setResumeModel(model);
        return;
      }
      connRef.current?.sendModel(model);
    },
    [alive, canResume],
  );

  const setEffort = useCallback(
    (effort: EffortLevel | null) => {
      if (!alive && canResume) {
        setResumeEffort(effort);
        return;
      }
      connRef.current?.sendEffort(effort);
    },
    [alive, canResume],
  );

  const resumeAndSend = useCallback(
    (text: string, image?: PromptImage, attachments?: string[]): Promise<boolean> => {
      if (!session?.agentSessionId || resuming || resumingRef.current) return Promise.resolve(false);
      resumingRef.current = true;
      setResuming(true);
      return continueFinishedSession({
        api,
        session,
        resumeAgent,
        model: effectiveModelState.resumeModelForRequest ?? null,
        effort: effectiveModelState.resumeEffortForRequest,
        text,
        image,
        attachments,
        onResumed,
      })
        .then(() => true)
        .catch((err) => {
          onApiError(err);
          setNotice(err instanceof ApiError ? err.message : 'Could not continue this chat.');
          resumingRef.current = false;
          setResuming(false);
          return false;
        });
    },
    [
      api,
      session,
      resuming,
      resumeAgent,
      onApiError,
      onResumed,
      effectiveModelState.resumeModelForRequest,
      effectiveModelState.resumeEffortForRequest,
    ],
  );

  /**
   * PA-199 (Round 9 R9-1 / R9-2 / R9-N1): hand a kept prompt (after automatic
   * boot re-activation failed) over on the server. Routes to any live holder
   * of the conversation or creates a new continuation session, re-keying the
   * kept row onto the target so it remains persisted until delivery is
   * confirmed even if this tab reloads or closes.
   */
  const continueKeptPrompt = useCallback(
    (promptId: string): Promise<boolean> => {
      if (!canResume || !session?.agentSessionId || resuming) return Promise.resolve(false);
      setResuming(true);
      return api
        .continueQueuedPrompt(sessionId, promptId, {
          ...(resumeAgent ? { agent: resumeAgent } : {}),
          ...(effectiveModelState.resumeModelForRequest
            ? { model: effectiveModelState.resumeModelForRequest }
            : {}),
          ...(effectiveModelState.resumeEffortForRequest !== undefined
            ? { effort: effectiveModelState.resumeEffortForRequest }
            : {}),
        })
        .then((res) => {
          onResumed(res.session.id);
          return true;
        })
        .catch((err) => {
          onApiError(err);
          setNotice(err instanceof ApiError ? err.message : 'Could not continue this chat.');
          setResuming(false);
          return false;
        });
    },
    [
      api,
      canResume,
      session,
      sessionId,
      resuming,
      resumeAgent,
      onApiError,
      onResumed,
      effectiveModelState.resumeModelForRequest,
      effectiveModelState.resumeEffortForRequest,
    ],
  );

  // PA-231: fill the `/` picker from the server's read-only cache while a new
  // session has not yet emitted `commands_available`, when viewing an exited
  // session after reload/restart, or when switching "Continue as" to a
  // different agent. Replaced immediately once the live session emits its own
  // `commands_available`.
  const switchingResumeAgent = effectiveModelState.switchingResumeAgent;
  const targetCommandsAgent = !alive && canResume ? (resumeAgent ?? session?.agent ?? null) : (session?.agent ?? null);
  const needCachedCommands = Boolean(
    session && session.transport === 'structured' && (!transcript.commandsLive || switchingResumeAgent),
  );
  const cachedCommands = useCachedAgentCommands(
    api,
    targetCommandsAgent,
    session?.cwd ?? null,
    needCachedCommands,
  );
  const resolvedSlashCommands = useMemo(
    () =>
      resolveEffectiveSlashCommands({
        liveCommands: transcript.commands,
        commandsLive: transcript.commandsLive,
        sessionAlive: alive || bootResuming,
        switchingResumeAgent,
        cached: cachedCommands,
      }),
    [transcript.commands, transcript.commandsLive, alive, bootResuming, switchingResumeAgent, cachedCommands],
  );
  const openModePickerUi = useCallback(() => {
    const rect = modeChipRef.current?.getBoundingClientRect();
    setModeAnchorRect(rect ? { left: rect.left, bottom: rect.bottom, width: rect.width } : null);
    setPickingMode(true);
  }, []);

  const toggleModePickerUi = useCallback(() => {
    if (pickingMode) {
      setPickingMode(false);
      return;
    }
    openModePickerUi();
  }, [pickingMode, openModePickerUi]);

  const openModePicker = useCallback(
    (query = ''): boolean => {
      if (!alive || transcript.modes.length === 0) return false;
      const needle = query.trim().toLowerCase();
      if (needle) {
        const exact = transcript.modes.find(
          (m) => m.id.toLowerCase() === needle || m.name.toLowerCase() === needle,
        );
        if (exact) {
          setMode(exact.id);
          return true;
        }
        return false;
      }
      openModePickerUi();
      return true;
    },
    [alive, openModePickerUi, setMode, transcript.modes],
  );

  const openModelPicker = useCallback(
    (query: string): boolean => {
      if (!alive && !canResume) {
        setNotice('Start or resume the session before switching models.');
        return false;
      }
      if (effectiveModels.length === 0) {
        setNotice('No models are available for this session yet.');
        return false;
      }
      const trimmed = query.trim();
      const needle = trimmed.toLowerCase();
      if (needle) {
        const exact = effectiveModels.find(
          (m) => m.value.toLowerCase() === needle || m.displayName.toLowerCase() === needle,
        );
        if (exact) {
          setModel(exact.value);
          return true;
        }
      }
      const filtered = needle
        ? effectiveModels.filter(
            (m) =>
              m.value.toLowerCase().includes(needle) ||
              m.displayName.toLowerCase().includes(needle) ||
              m.description.toLowerCase().includes(needle) ||
              (m.group?.toLowerCase().includes(needle) ?? false),
          )
        : effectiveModels;
      if (filtered.length === 0) {
        setNotice(`No models matching "${trimmed}".`);
        return true;
      }
      setModelPickerOptions(
        filtered.map((m) => ({
          value: m.value,
          label: m.displayName,
          detail: m.group ? `${m.group} · ${m.value}` : m.description || m.value,
        })),
      );
      setPickingModel(true);
      return true;
    },
    [alive, canResume, setModel, effectiveModels],
  );

  const requestShareSession = useCallback((): boolean => {
    setConfirmingShare(true);
    return true;
  }, []);

  const resumePickedConversation = useCallback(
    async (picked: ConversationInfo): Promise<void> => {
      if (picked.id === session?.agentSessionId) {
        setNotice('Already viewing this conversation.');
        return;
      }
      setResuming(true);
      try {
        const created = await api.createSession({
          agent: session?.agent && usesClaudeTranscripts(session.agent) ? session.agent : 'claude',
          cwd: picked.cwd,
          cols: 80,
          rows: 24,
          transport: 'structured',
          resumeAgentSessionId: picked.id,
          forkSession: false,
          title: clampTitle(picked.title),
        });
        onResumed(created.id);
      } catch (err) {
        onApiError(err);
        setNotice(err instanceof ApiError ? err.message : 'Could not resume conversation.');
        setResuming(false);
      }
    },
    [api, onApiError, onResumed, session?.agent, session?.agentSessionId],
  );

  const resumePickedAgentSession = useCallback(
    async (picked: SessionInfo): Promise<void> => {
      if (picked.id === sessionId || (picked.agentSessionId && picked.agentSessionId === session?.agentSessionId)) {
        setNotice('Already viewing this session.');
        return;
      }
      if (!isTerminalStatus(picked.status)) {
        onResumed(picked.id);
        return;
      }
      if (!picked.agentSessionId) {
        setNotice(`This ${picked.agentDisplayName || picked.agent} session has no resumable conversation id.`);
        return;
      }
      setResuming(true);
      try {
        const created = await api.createSession({
          agent: picked.agent,
          cwd: picked.cwd,
          cols: 80,
          rows: 24,
          transport: 'structured',
          resumeAgentSessionId: picked.agentSessionId,
          forkSession: false,
          title: clampTitle(picked.title),
        });
        onResumed(created.id);
      } catch (err) {
        onApiError(err);
        setNotice(
          err instanceof ApiError
            ? err.message
            : `Could not resume ${picked.agentDisplayName || picked.agent} session.`,
        );
        setResuming(false);
      }
    },
    [api, onApiError, onResumed, session?.agentSessionId, sessionId],
  );

  const startNewSession = useCallback(
    async (titleArg: string): Promise<boolean> => {
      if (!session) {
        setNotice('Session metadata is still loading.');
        return false;
      }
      setResuming(true);
      try {
        const created = await api.createSession({
          agent: session.agent,
          cwd: session.cwd,
          cols: 80,
          rows: 24,
          transport: 'structured',
          ...(titleArg.trim() ? { title: clampTitle(titleArg.trim()) } : {}),
          ...(transcript.model ? { model: transcript.model } : {}),
          ...(transcript.effort !== null ? { effort: transcript.effort } : {}),
          ...(session.skipPermissionsEnabled ? { skipPermissions: true } : {}),
        });
        onResumed(created.id);
        return true;
      } catch (err) {
        onApiError(err);
        setNotice(err instanceof ApiError ? err.message : 'Could not start a new session.');
        setResuming(false);
        return false;
      }
    },
    [api, onApiError, onResumed, session, transcript.effort, transcript.model],
  );

  const forkCurrentSession = useCallback(
    async (titleArg: string): Promise<boolean> => {
      if (!session) {
        setNotice('Session metadata is still loading.');
        return false;
      }
      const conversationId = transcript.agentSessionId ?? session.agentSessionId;
      if (!conversationId) {
        setNotice('This session does not have a resumable thread id to fork yet.');
        return false;
      }
      setResuming(true);
      try {
        const created = await api.createSession({
          agent: session.agent,
          cwd: session.cwd,
          cols: 80,
          rows: 24,
          transport: 'structured',
          resumeAgentSessionId: conversationId,
          forkSession: true,
          title: clampTitle(titleArg.trim() || `${session.title} (fork)`),
          ...(transcript.model ? { model: transcript.model } : {}),
          ...(transcript.effort !== null ? { effort: transcript.effort } : {}),
          ...(session.skipPermissionsEnabled ? { skipPermissions: true } : {}),
        });
        onResumed(created.id);
        return true;
      } catch (err) {
        onApiError(err);
        setNotice(err instanceof ApiError ? err.message : 'Could not fork this session.');
        setResuming(false);
        return false;
      }
    },
    [api, onApiError, onResumed, session, transcript.agentSessionId, transcript.effort, transcript.model],
  );

  const openMentionPicker = useCallback((query: string): boolean => {
    const trimmed = query.trim();
    setReplaceDraft((prev) => ({
      text: trimmed ? `@${trimmed}` : '@',
      seq: (prev?.seq ?? 0) + 1,
    }));
    return false;
  }, []);

  const openResumePicker = useCallback(
    async (query: string): Promise<boolean> => {
      const needle = query.trim().toLowerCase();
      try {
        const agentFamily = canonicalSlashCommandAgent(targetCommandsAgent);
        if (agentFamily === 'codex' || agentFamily === 'opencode' || agentFamily === 'agy') {
          const agentLabel =
            agentFamily === 'codex' ? 'Codex' : agentFamily === 'opencode' ? 'opencode' : 'agy';
          const res = await api.listSessions();
          const candidates = res.sessions.filter(
            (s) =>
              s.agent === agentFamily &&
              s.id !== sessionId &&
              (!isTerminalStatus(s.status) || Boolean(s.agentSessionId)),
          );
          // Deduplicate by agent conversation id, preferring live sessions then newest activity.
          const deduped = new Map<string, SessionInfo>();
          for (const s of candidates) {
            const key = s.agentSessionId || s.id;
            const existing = deduped.get(key);
            if (!existing) {
              deduped.set(key, s);
              continue;
            }
            const sLive = !isTerminalStatus(s.status);
            const eLive = !isTerminalStatus(existing.status);
            if (sLive !== eLive) {
              if (sLive) deduped.set(key, s);
              continue;
            }
            const sTs = s.lastActivityAt ?? s.createdAt;
            const eTs = existing.lastActivityAt ?? existing.createdAt;
            if (sTs > eTs) deduped.set(key, s);
          }
          const allSessions = [...deduped.values()];
          const filtered = needle
            ? allSessions.filter(
                (s) =>
                  s.title.toLowerCase().includes(needle) ||
                  s.id.toLowerCase().includes(needle) ||
                  (s.agentSessionId?.toLowerCase().includes(needle) ?? false) ||
                  s.workspaceLabel.toLowerCase().includes(needle) ||
                  s.cwd.toLowerCase().includes(needle),
              )
            : allSessions;
          if (filtered.length === 0) {
            setNotice(
              needle
                ? `No saved ${agentLabel} sessions matching "${query.trim()}".`
                : `No other saved ${agentLabel} sessions found.`,
            );
            return true;
          }
          const exact = needle
            ? filtered.find(
                (s) =>
                  s.id.toLowerCase() === needle ||
                  (s.agentSessionId?.toLowerCase() === needle),
              )
            : undefined;
          if (exact) {
            await resumePickedAgentSession(exact);
            return true;
          }
          const sorted = [...filtered].sort((a, b) => {
            const aSame = session?.cwd && a.cwd === session.cwd ? 1 : 0;
            const bSame = session?.cwd && b.cwd === session.cwd ? 1 : 0;
            if (aSame !== bSame) return bSame - aSame;
            return (b.lastActivityAt ?? b.createdAt) - (a.lastActivityAt ?? a.createdAt);
          });
          setResumeOptions(
            sorted.map((s) => ({
              kind: 'agent_session',
              id: s.id,
              label: s.title || s.id,
              detail: `${s.workspaceLabel} · ${isTerminalStatus(s.status) ? 'saved' : s.status}`,
              session: s,
            })),
          );
          setPickingResumeConversation(true);
          return true;
        }

        const res = await api.listConversations();
        const filtered = needle
          ? res.conversations.filter(
              (c) =>
                c.title.toLowerCase().includes(needle) ||
                (c.lastPrompt?.toLowerCase().includes(needle) ?? false) ||
                c.id.toLowerCase().includes(needle) ||
                c.workspaceLabel.toLowerCase().includes(needle),
            )
          : res.conversations;
        if (filtered.length === 0) {
          setNotice(
            needle
              ? `No saved Claude conversations matching "${query.trim()}".`
              : 'No saved Claude conversations found inside your workspace roots.',
          );
          return true;
        }
        const exactById = needle ? filtered.find((c) => c.id.toLowerCase() === needle) : undefined;
        if (exactById) {
          await resumePickedConversation(exactById);
          return true;
        }
        const sorted = [...filtered].sort((a, b) => {
          const aSame = session?.cwd && a.cwd === session.cwd ? 1 : 0;
          const bSame = session?.cwd && b.cwd === session.cwd ? 1 : 0;
          if (aSame !== bSame) return bSame - aSame;
          return b.updatedAt - a.updatedAt;
        });
        setResumeOptions(
          sorted.map((c) => ({
            kind: 'claude_conversation',
            id: c.id,
            label: c.title || c.lastPrompt || c.id,
            detail: `${c.workspaceLabel}${c.gitBranch ? ` · ${c.gitBranch}` : ''} · ${c.messageCount} msgs`,
            conversation: c,
          })),
        );
        setPickingResumeConversation(true);
        return true;
      } catch (err) {
        onApiError(err);
        setNotice(err instanceof ApiError ? err.message : 'Could not load saved conversations.');
        return false;
      }
    },
    [
      api,
      onApiError,
      resumePickedAgentSession,
      resumePickedConversation,
      session?.cwd,
      sessionId,
      targetCommandsAgent,
    ],
  );

  const exportTranscript = useCallback(
    (filenameArg: string): boolean => {
      const title = session?.title ?? sessionId;
      const content = formatTranscriptMarkdown({
        title,
        agentDisplayName: session?.agentDisplayName ?? 'Claude Code',
        workspaceLabel: session?.workspaceLabel ?? null,
        sessionId,
        agentSessionId: transcript.agentSessionId ?? session?.agentSessionId ?? null,
        history,
        items: transcript.items,
      });
      const filename = buildExportFilename(filenameArg, title);
      downloadMarkdownFile(filename, content);
      setNotice(`Exported transcript as ${filename}.`);
      return true;
    },
    [
      history,
      session?.agentDisplayName,
      session?.agentSessionId,
      session?.title,
      session?.workspaceLabel,
      sessionId,
      transcript.agentSessionId,
      transcript.items,
    ],
  );

  const exportPiHtml = useCallback(
    async (filenameArg: string): Promise<boolean> => {
      try {
        const result = await api.exportSessionHtml(sessionId, filenameArg);
        const url = api.sessionAttachmentFileUrl(sessionId, result.filename);
        setLatestExport({ filename: result.filename, url, relPath: result.relPath });
        if (typeof document !== 'undefined') {
          const a = document.createElement('a');
          a.href = url;
          a.download = result.filename;
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
        }
        return true;
      } catch (err) {
        onApiError(err);
        setNotice(err instanceof ApiError ? err.message : 'Could not export pi session HTML.');
        return false;
      }
    },
    [api, onApiError, sessionId],
  );

  const copyLastReply = useCallback(async (): Promise<boolean> => {
    const allItems = [...history, ...transcript.items];
    let lastText: string | null = null;
    for (let i = allItems.length - 1; i >= 0; i--) {
      const item = allItems[i];
      if (item && item.type === 'text' && item.role === 'assistant' && item.text.trim().length > 0) {
        lastText = item.text;
        break;
      }
    }
    if (!lastText) {
      setNotice('No assistant reply to copy yet.');
      return true;
    }
    const ok = await copyText(lastText);
    setNotice(ok ? 'Copied last assistant reply to clipboard.' : 'Could not copy to clipboard.');
    return true;
  }, [history, transcript.items]);

  const requestAddDir = useCallback(
    async (dirArg: string): Promise<boolean> => {
      try {
        const result = await api.validateSessionDir(sessionId, dirArg);
        if (result.alreadyAttached) {
          setNotice(`Directory is already accessible in this session: ${result.path}`);
          return true;
        }
        setPendingAddDir({
          path: result.path,
          nextDirs: [...result.currentDirs, result.path],
        });
        return true;
      } catch (err) {
        onApiError(err);
        setNotice(err instanceof ApiError ? err.message : 'Directory could not be validated.');
        return false;
      }
    },
    [api, onApiError, sessionId],
  );

  const confirmRestartWithDir = useCallback(async (): Promise<void> => {
    if (!pendingAddDir || !session || restartingAddDir) return;
    setRestartingAddDir(true);
    try {
      const wasAlive = !isTerminalStatus(status);
      if (wasAlive) {
        stoppedHereRef.current = true;
        ttsQueueRef.current?.stop();
        connRef.current?.sendStopSpeech();
        await api.deleteSession(sessionId);
      }
      const conversationId = transcript.agentSessionId ?? session.agentSessionId ?? undefined;
      const currentMode = transcript.mode ?? session.agentMode ?? undefined;
      const created = await api.createSession({
        agent: session.agent,
        cwd: session.cwd,
        cols: 80,
        rows: 24,
        transport: 'structured',
        ...(conversationId ? { resumeAgentSessionId: conversationId, forkSession: false } : {}),
        title: clampTitle(session.title),
        ...(transcript.model ? { model: transcript.model } : {}),
        ...(transcript.effort !== null ? { effort: transcript.effort } : {}),
        ...(currentMode && currentMode !== 'bypassPermissions' ? { mode: currentMode } : {}),
        ...(session.skipPermissionsEnabled && currentMode === 'bypassPermissions'
          ? { skipPermissions: true }
          : {}),
        additionalDirectories: pendingAddDir.nextDirs,
      });
      setPendingAddDir(null);
      onResumed(created.id);
    } catch (err) {
      stoppedHereRef.current = false;
      onApiError(err);
      setNotice(err instanceof ApiError ? err.message : 'Could not restart session with directory.');
    } finally {
      setRestartingAddDir(false);
    }
  }, [
    api,
    onApiError,
    onResumed,
    pendingAddDir,
    restartingAddDir,
    session,
    sessionId,
    status,
    transcript.agentSessionId,
    transcript.effort,
    transcript.mode,
    transcript.model,
  ]);

  const localCommandContextBase = useMemo<AgentLocalCommandContext>(
    () => ({
      agentId: targetCommandsAgent,
      sessionAlive: alive,
      bootResuming,
      artifactsSupported,
      artifacts,
      openArtifacts,
      openModePicker,
      openModelPicker,
      openResumePicker,
      requestShareSession,
      startNewSession,
      forkCurrentSession,
      openMentionPicker,
      exportTranscript,
      exportPiHtml,
      copyLastReply,
      requestAddDir,
      sendLocalCommand,
      notify: setNotice,
    }),
    [
      targetCommandsAgent,
      alive,
      bootResuming,
      artifactsSupported,
      artifacts,
      openArtifacts,
      openModePicker,
      openModelPicker,
      openResumePicker,
      requestShareSession,
      startNewSession,
      forkCurrentSession,
      openMentionPicker,
      exportTranscript,
      exportPiHtml,
      copyLastReply,
      requestAddDir,
      sendLocalCommand,
    ],
  );
  // PA-232: merge PocketAgent-handled local commands (e.g. `/artifact`,
  // labelled `source: 'pocketagent'`, agent's slot wins on dedupe) and
  // per-agent `'terminal-only'` entries into the agent's command list.
  const effectiveCommands = useMemo(
    () =>
      defaultLocalCommandRegistry.mergeCommands(
        resolvedSlashCommands.commands,
        targetCommandsAgent,
        localCommandContextBase,
      ),
    [resolvedSlashCommands.commands, targetCommandsAgent, localCommandContextBase],
  );

  const handleSend = useCallback(
    (text: string, image?: PromptImage, attachments?: string[]): boolean | Promise<boolean> => {
      // PA-232: intercept PocketAgent-handled local slash commands BEFORE
      // sending or queueing a prompt so they never reach the model or produce
      // a `user_prompt` (browser actions like `/artifact` run locally;
      // server-side actions go over WS `local_command`).
      const intercepted = defaultLocalCommandRegistry.tryIntercept(text, targetCommandsAgent, {
        ...localCommandContextBase,
        hasAttachments: Boolean(image || (attachments && attachments.length > 0)),
        effectiveCommands,
      });
      if (intercepted.handled) {
        return intercepted.accepted;
      }
      recordLiveSelectionAnchor(text);
      return alive || bootResuming
        ? sendPrompt(text, image, attachments)
        : resumeAndSend(text, image, attachments);
    },
    [
      alive,
      bootResuming,
      sendPrompt,
      resumeAndSend,
      targetCommandsAgent,
      localCommandContextBase,
      effectiveCommands,
      recordLiveSelectionAnchor,
    ],
  );

  /**
   * PA-20 Phase 2: the connection `useEffect` below only re-runs on
   * `sessionId` change, so a closure captured there would otherwise keep
   * calling whatever `handleSend` was at that render — stale the moment
   * `alive`/`sendPrompt`/`resumeAndSend` change without a new session. A
   * ref kept in sync on every render sidesteps that without re-running the
   * (expensive: opens a new socket) connection effect just to pick up a
   * callback identity change.
   */
  const handleSendRef = useRef(handleSend);
  useEffect(() => {
    handleSendRef.current = handleSend;
  }, [handleSend]);

  /**
   * PA-20 Phase 2: sends the toggle and nothing else — `liveListenActive`
   * only ever changes in response to the server's own `voice_mode_changed`
   * echo (`onVoiceModeChanged` in the connection effect above), never
   * optimistically here. That is deliberate: if the server refuses (not
   * configured, session not structured), there is nothing to revert,
   * because nothing was ever set.
   */
  const handleSetLiveListen = useCallback((enabled: boolean) => {
    // PA-83: silence on the click itself, not on the server's echo coming
    // back through `onVoiceModeChanged` -> `syncLiveListen`. The echo does
    // arrive and does the same thing, but "switch the stream off" has to be
    // instant to feel like a stop at all, and the round trip is exactly
    // long enough for another sentence to start playing.
    if (!enabled) {
      ttsQueueRef.current?.stop();
      connRef.current?.sendStopSpeech();
    } else {
      void unlockAudioContext();
      // PA-318: Starting agent live-listen yields any active Notes dictation session.
      voiceOwners.preemptExclusive();
    }
    connRef.current?.sendVoiceMode(enabled);
  }, []);

  /**
   * PA-83 #4: silences the agent's talk-back only. Deliberately *not*
   * `connRef.current?.sendInterrupt()` — that stops the turn itself
   * (`session.interrupt()` server-side) and is what the busy/stop button in
   * `PromptBox` already does; this button exists specifically for someone
   * who is happy with the reply and just does not want to keep listening to
   * it read aloud. Both calls are needed, same reasoning as the "skip"
   * voice command above: the local stop mutes this tab (including the
   * sentences already in flight toward it), and `sendStopSpeech()` stops
   * the server's pump from synthesizing the rest of the reply at all.
   */
  const handleStopSpeaking = useCallback(() => {
    ttsQueueRef.current?.stop();
    connRef.current?.sendStopSpeech();
  }, []);

  /**
   * The agent roster, fetched only once this chat can actually be resumed.
   *
   * Deliberately not fetched on mount: for a live session there is nothing to
   * choose — the process is already running as some agent — so this would be a
   * request per chat opened, for a control that is not on screen.
   */
  // PA-20 / PA-307: check voice STT availability from `PlannerSettingsDto.voiceSttModelId`
  // (falling back to legacy `RuntimeSettings.liveSttUrl` on older backends) and load
  // live-listen VAD knobs once per mount.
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
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [api]);

  useEffect(() => {
    if (!canResume) return;
    let cancelled = false;
    void api
      .listAgents()
      .then((res) => {
        if (!cancelled) setAgents(res.agents);
      })
      .catch(() => {
        // Non-fatal by design: without the roster the "Continue with…" control
        // simply does not render and resuming keeps its original agent, which
        // is exactly the pre-PA-19 behaviour. Not worth a notice for a control
        // the user has not tried to use yet.
      });
    return () => {
      cancelled = true;
    };
  }, [api, canResume, sessionId]);

  /**
   * Agents that could continue *this* conversation.
   *
   * Restricted to the Claude-transcript family, and only when the session
   * itself is in it. `resumeAgentSessionId` is agent-namespaced — offering
   * `opencode` here would create a session handing a Claude transcript id to
   * an agent that has never heard of it, which fails at best and silently
   * starts an empty chat at worst.
   */
  const resumeAgentOptions = useMemo<SelectorOption[]>(() => {
    if (!session || !usesClaudeTranscripts(session.agent)) return [];
    return agents
      .filter((a) => usesClaudeTranscripts(a.id) && a.transports.includes('structured'))
      .map((a) => ({
        value: a.id,
        label: a.displayName,
        detail: a.id === session.agent ? 'the agent this chat already ran on' : a.description,
        disabled: !a.available,
      }));
  }, [agents, session]);

  const resumeAgentLabel =
    agents.find((a) => a.id === (resumeAgent ?? session?.agent))?.displayName ??
    session?.agentDisplayName ??
    null;

  const inputDisabled = alive || bootResuming ? connection !== 'connected' : !canResume || resuming;
  const pending = transcript.pending[0] ?? null;

  // A prompt typed on the composer is delivered once the socket is up. Taking
  // it is destructive — it can only be read once — so this waits until there is
  // somewhere to actually send it.
  useEffect(() => {
    if (inputDisabled || connRef.current?.getState() !== 'connected') return;
    const queued = takePendingPrompt(sessionId);
    if (queued) sendPrompt(queued.text, queued.image, queued.attachments);
  }, [inputDisabled, sessionId, sendPrompt]);

  const currentModelInfo = useMemo(
    () => resolveCurrentModel(effectiveModels, effectiveModel),
    [effectiveModels, effectiveModel],
  );
  const modelLabel =
    currentModelInfo?.displayName ?? (switchingResumeAgent ? null : (session?.model ?? null));
  const gitContext = useMemo(
    () => (embedded ? null : resolveSessionGitContext(session, projects)),
    [embedded, session, projects],
  );
  const titleTooltip = session
    ? gitContext === null && !embedded && session.workspaceLabel
      ? `${session.title} · ${session.workspaceLabel}`
      : session.title
    : undefined;
  const supportsEffort = Boolean(currentModelInfo?.supportsEffort);
  const thinkingEnabled = effectiveEffort !== 'off';
  const toggleThinking = useCallback(() => {
    setEffort(effectiveEffort === 'off' ? null : 'off');
  }, [effectiveEffort, setEffort]);

  const costLabel = useMemo(
    () => (transcript.totalCostUsd > 0 ? `$${transcript.totalCostUsd.toFixed(3)}` : null),
    [transcript.totalCostUsd],
  );

  const effectiveMode = transcript.mode ?? session?.agentMode ?? null;
  const currentModeInfo = useMemo(
    () => resolveCurrentMode(transcript.modes, effectiveMode),
    [transcript.modes, effectiveMode],
  );
  const currentModeId = currentModeInfo?.id ?? effectiveMode;
  const currentModeLabel = currentModeInfo?.name ?? effectiveMode;
  const modeAutoApproves = isAutoApprovingAgentMode(currentModeId);
  const contextUsageView = useMemo(
    () => (transcript.contextUsage ? formatContextUsage(transcript.contextUsage) : null),
    [transcript.contextUsage],
  );

  const agentNameForTooltip = session?.agentDisplayName ?? 'The agent';
  const autoApproveTooltip = modeAutoApproves
    ? currentModeId === 'auto'
      ? `Mode: Auto — ${agentNameForTooltip} auto-approves file edits and safe commands without asking. Any session-wide skip-permissions or host settings bypass also remains active.`
      : currentModeId === 'accept-edits' || currentModeId === 'acceptEdits'
        ? `Mode: Accept edits — ${agentNameForTooltip} auto-approves file edits in the workspace without asking. Any session-wide skip-permissions or host settings bypass also remains active.`
        : currentModeId === 'bypassPermissions'
          ? `Mode: Bypass permissions — ${agentNameForTooltip} bypasses all tool approval checks without asking.`
          : `Mode: ${currentModeLabel ?? currentModeId} — this mode may auto-approve tool calls without asking.`
    : 'Approvals are bypassed for this session — tool calls run unattended.';

  // Standing disclosures consolidated into one compact header pill + below-header
  // drawer so multiple active notices stay visibly distinct on every visit
  // without crowding mobile, split, or embedded title bars.
  const disclosures = useMemo<DisclosureItem[]>(() => {
    const items: DisclosureItem[] = [];
    if (session?.skipPermissionsEnabled || modeAutoApproves) {
      items.push({
        id: 'auto-approve',
        variant: 'danger',
        icon: 'shield',
        label: modeAutoApproves && currentModeLabel ? `Auto-approve · ${currentModeLabel}` : 'Auto-approve',
        detail: autoApproveTooltip,
      });
    }
    if (session?.approvalDisclosure) {
      items.push({
        id: 'approval-disclosure',
        variant: 'warn',
        icon: 'info',
        label: 'Edits auto-approved',
        detail: session.approvalDisclosure,
      });
    }
    if (session?.providerDisclosure) {
      items.push({
        id: 'provider-disclosure',
        variant: 'warn',
        icon: 'info',
        label: 'Notice',
        detail: session.providerDisclosure,
      });
    }
    if (session?.fleetMcpAttached) {
      items.push({
        id: 'fleet-mcp',
        variant: 'warn',
        icon: 'hub',
        label: 'Fleet MCP',
        detail:
          'Fleet MCP is attached: this session’s agent can list the Hub’s hosts and start work on them. Approvals on those hosts still wait for a person there.',
      });
    }
    if (session?.notesMcpAttached) {
      items.push({
        id: 'notes-mcp',
        variant: 'info',
        icon: 'search',
        label: 'Notes search',
        detail:
          "Notes search MCP is attached (read-only): this session can list vaults, search across all Notes vaults, and read notes via PocketAgent's /mcp. No MCP write tool is exposed; file edits still go through this agent's approval-gated tools.",
      });
    }
    if (session?.browserMcpAttached) {
      items.push({
        id: 'browser-mcp',
        variant: 'warn',
        icon: 'globe',
        label: 'Browser MCP',
        detail:
          "Browser MCP is attached (loopback, session-scoped): this session can inspect and drive this project's shared Chromium browser. Password fields are refused; logins stay in the shared profile.",
      });
    }
    if (session?.desktopMcpAttached) {
      items.push({
        id: 'desktop-mcp',
        variant: 'warn',
        icon: 'laptop',
        label: 'Desktop MCP',
        detail:
          'Desktop MCP is attached (loopback, session-scoped): this session can capture the screen, inspect UI Automation, and send approval-gated input on this host. Password fields are refused; UAC prompts and elevated windows require a person at the machine.',
      });
    }
    return items;
  }, [
    session?.skipPermissionsEnabled,
    session?.approvalDisclosure,
    session?.providerDisclosure,
    session?.fleetMcpAttached,
    session?.notesMcpAttached,
    session?.browserMcpAttached,
    session?.desktopMcpAttached,
    modeAutoApproves,
    currentModeLabel,
    autoApproveTooltip,
  ]);

  const holderModeBadge = useMemo(
    () => (session ? describeSessionHolderMode(session) : null),
    [session],
  );

  const backgroundTasks = useMemo<BackgroundTaskItem[]>(() => {
    if (!alive || !session?.backgroundCommands || session.backgroundCommands.length === 0) return [];
    return session.backgroundCommands.map((command, idx) => ({
      kind: 'command',
      id: `bg-cmd-${idx}-${command.slice(0, 24)}`,
      command,
    }));
  }, [alive, session?.backgroundCommands]);

  useEffect(() => {
    setShowDisclosures(false);
    setShowBackgroundTasks(false);
  }, [sessionId]);

  useEffect(() => {
    if (disclosures.length === 0) setShowDisclosures(false);
  }, [disclosures.length]);

  useEffect(() => {
    if (backgroundTasks.length === 0) setShowBackgroundTasks(false);
  }, [backgroundTasks.length]);

  const primaryArtifactCount = useMemo(
    () => artifacts.filter((a) => !a.scratch).length,
    [artifacts],
  );
  const showArtifactsUi = artifactsSupported || artifacts.length > 0;

  const disclosuresDrawerId = `agent-disclosures-${sessionId}`;
  const backgroundDrawerId = `agent-bg-tasks-${sessionId}`;

  const handleTranscribeVoice = useCallback(
    (audio: { data: string; durationMs: number }) =>
      api.transcribeVoice(sessionId, audio).then((res) => res.text),
    [api, sessionId],
  );
  const handleInterrupt = useCallback(() => {
    connRef.current?.sendInterrupt();
  }, []);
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
      activeVaultId,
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
  const handleSelectPromptRef = useRef<(text: string) => void>(() => {});
  handleSelectPromptRef.current = (text: string) => {
    const outgoing = appendNoteContextToPrompt(text, buildEffectiveNotePromptContext(noteContext), effectiveCommands);
    const contextApplied = outgoing !== text;
    recordLiveSelectionAnchor(outgoing);
    if (alive || bootResuming) {
      if (sendPrompt(outgoing) && contextApplied) onPromptSent?.();
    } else {
      void resumeAndSend(outgoing).then((ok) => {
        if (ok && contextApplied) onPromptSent?.();
      });
    }
  };
  const handleSelectPrompt = useCallback((text: string) => handleSelectPromptRef.current(text), []);

  return (
    <div className={embedded ? 'terminal-page agent-page agent-pane--embedded' : 'terminal-page agent-page'}>
      <header className={embedded ? 'topbar agent-pane-topbar--embedded' : 'topbar'}>
        {!embedded && (
          <button type="button" className="round-btn" onClick={onBack} aria-label="Back to sessions">
            <Icon name="chevron-left" size={20} />
          </button>
        )}
        <div className="title">
          <strong title={titleTooltip}>{session?.title ?? sessionId}</strong>
          <SessionHeaderSubtitle
            session={session}
            git={gitContext}
            modelLabel={modelLabel}
            embedded={embedded}
          />
        </div>
        <DisclosurePillButton
          items={disclosures}
          open={showDisclosures}
          onToggle={() => setShowDisclosures((v) => !v)}
          drawerId={disclosuresDrawerId}
        />
        <div className="row" style={{ flexDirection: 'column', alignItems: 'flex-end', gap: 4 }}>
          <ConnectionBadge state={connection} />
          <StatusBadge status={status} />
        </div>
        {sharedBrowser && <BrowserButton browser={sharedBrowser} className="icon-btn" />}
        {(alive || bootResuming) && (
          <button type="button" className="danger icon-btn" onClick={() => setConfirmingStop(true)}>
            Stop
          </button>
        )}
      </header>

      <DisclosureDrawer
        id={disclosuresDrawerId}
        items={disclosures}
        open={showDisclosures}
        onClose={() => setShowDisclosures(false)}
      />

      <div className="agent-strip">
        {holderModeBadge && (
          <span
            className={`chip session-mode-chip session-mode-chip--${holderModeBadge.mode}`}
            title={holderModeBadge.tooltip}
            aria-label={`Session durability: ${holderModeBadge.label}. ${holderModeBadge.tooltip}`}
            data-testid="session-holder-mode"
            data-holder-mode={holderModeBadge.mode}
          >
            <span className="session-mode-dot" aria-hidden="true" />
            <span>{holderModeBadge.label}</span>
          </span>
        )}
        {session?.desktopMcpAttached && (
          <span
            className="chip mode-header-chip mode-header-chip--warn"
            role="status"
            title="Desktop MCP is attached — this agent can capture the screen and send approval-gated input on this host."
          >
            <Icon name="laptop" size={13} />
            <span>Desktop control</span>
          </span>
        )}
        <BackgroundTasksPill
          items={backgroundTasks}
          open={showBackgroundTasks}
          onToggle={() => setShowBackgroundTasks((v) => !v)}
          drawerId={backgroundDrawerId}
        />
        {alive && transcript.modes.length > 0 && (
          <button
            ref={modeChipRef}
            type="button"
            className={`chip mode-header-chip${modeAutoApproves ? ' mode-header-chip--warn' : currentModeId === 'plan' ? ' mode-header-chip--plan' : ''}`}
            onClick={toggleModePickerUi}
            disabled={connection !== 'connected'}
            aria-haspopup="listbox"
            aria-expanded={pickingMode}
            aria-label={`Agent mode: ${currentModeLabel ?? 'Default'}. Switch mode.`}
          >
            <span>Mode: {currentModeLabel ?? 'Default'}</span>
            <Icon name="chevron-down" size={12} />
          </button>
        )}
        {contextUsageView && (
          <span
            className={`chip context-meter-chip context-meter-chip--${contextUsageView.level}`}
            title={contextUsageView.detail}
            aria-label={contextUsageView.detail}
          >
            <span className="context-meter-track" aria-hidden="true">
              <span className="context-meter-fill" style={{ width: `${contextUsageView.percent}%` }} />
            </span>
            <span>{contextUsageView.label}</span>
          </span>
        )}
        {transcript.files.length > 0 && (
          <button type="button" className="chip" onClick={() => setShowFiles((v) => !v)}>
            {transcript.files.length} file{transcript.files.length === 1 ? '' : 's'} touched
          </button>
        )}
        <button
          type="button"
          className={`chip session-diff-chip${diffOpen ? ' active' : ''}`}
          onClick={() => {
            if (nativeBridge.capabilities.diffViewer) {
              nativeBridge.haptic('light');
              nativeBridge.openDiffViewer({
                sessionId,
                ...(hubHostId ? { hostId: hubHostId } : {}),
                kind: 'session',
                transport: 'structured',
              });
            } else {
              setDiffOpen((v) => !v);
            }
          }}
          aria-expanded={!nativeBridge.capabilities.diffViewer ? diffOpen : undefined}
          aria-label={
            nativeBridge.capabilities.diffViewer
              ? 'Open native Git Diff and artifact reviewer'
              : diffOpen
                ? 'Close Git Diff dialog'
                : 'Open Git Diff dialog'
          }
          title={
            nativeBridge.capabilities.diffViewer
              ? 'Review Git Diff & session artifacts'
              : 'Review working-tree Git Diff'
          }
        >
          <Icon name="code" size={13} />
          <span>Diff</span>
        </button>
        {showArtifactsUi && (
          <button
            type="button"
            className={`chip session-artifacts-chip${artifactsOpen ? ' active' : ''}`}
            onClick={() => setArtifactsOpen((v) => !v)}
            aria-expanded={artifactsOpen}
            aria-label={artifactsOpen ? 'Close session artifacts panel' : 'Open session artifacts panel'}
            title="View session artifacts (/artifact)"
          >
            <Icon name="file" size={13} />
            <span>Artifacts</span>
            {primaryArtifactCount > 0 && (
              <span className="planner-artifacts-count">{primaryArtifactCount}</span>
            )}
          </button>
        )}
        {session?.additionalDirectories && session.additionalDirectories.length > 0 && (
          <span
            className="chip muted"
            title={`Additional directories:\n${session.additionalDirectories.join('\n')}`}
          >
            +{session.additionalDirectories.length} dir
            {session.additionalDirectories.length === 1 ? '' : 's'}
          </span>
        )}
        {costLabel && <span className="chip muted">{costLabel}</span>}
      </div>

      <BackgroundTasksDrawer
        id={backgroundDrawerId}
        items={backgroundTasks}
        open={showBackgroundTasks}
        onClose={() => setShowBackgroundTasks(false)}
        busyNote="Session stays busy until finished"
        onInterrupt={() => connRef.current?.sendInterrupt()}
      />

      <div className="planner-chat-body">
      <div className="planner-chat-main">
      {transcript.rateLimit && (
        <RateLimitOverlay limit={transcript.rateLimit} sessionId={sessionId} onApiError={onApiError} />
      )}

      {showFiles && transcript.files.length > 0 && (
        <ul className="file-list">
          {transcript.files.map((file) => (
            <li key={file} title={file}>
              {file}
            </li>
          ))}
        </ul>
      )}

      {fatal && <div className="notice">{fatal}</div>}
      {bootResuming && (
        <div className="notice notice--queued" role="status">
          <span>{session?.resumingReason ?? 'Resuming after a server restart…'}</span>
          <span className="notice-actions">
            <button
              type="button"
              className="link-btn"
              onClick={() => connRef.current?.sendInterrupt()}
            >
              Stop
            </button>
          </span>
        </div>
      )}
      {!fatal && latestExport && (
        <div className="notice notice--queued" role="status">
          <span>
            Exported HTML transcript: <code>{latestExport.relPath}</code>
          </span>
          <span className="notice-actions">
            <a
              className="link-btn"
              href={latestExport.url}
              download={latestExport.filename}
            >
              Download
            </a>
            <button
              type="button"
              className="link-btn"
              onClick={() => setLatestExport(null)}
            >
              Dismiss
            </button>
          </span>
        </div>
      )}
      {!fatal && notice && (
        <div
          className="notice"
          onClick={() => {
            if (notice === TRUNCATION_NOTICE && truncatedFromSeqRef.current !== null) {
              dismissTruncationNotice(
                truncationNoticeKey(endpoint.id, sessionId),
                truncatedFromSeqRef.current,
              );
            }
            setNotice(null);
          }}
          role="status"
        >
          {notice} <span style={{ opacity: 0.7 }}>(tap to dismiss)</span>
        </div>
      )}
      {!fatal && connection === 'reconnecting' && (
        <div className="notice" role="status">
          Reconnecting… the agent keeps working.
        </div>
      )}
      {/* Not dismissible, unlike `notice`: the message is real and undelivered,
          so the only ways out are the two buttons. "Send anyway" is the single
          override of the directory queue in the app — offered because a human
          who knows the other run is harmless must be able to say so, and an
          override they can see beats one they cannot. */}
      {queuedPrompts.map((parked) => (
        <div key={parked.promptId} className="notice notice--queued" role="status">
          <span>
            {parked.failedReason ? (
              canResume ? (
                <>
                  Automatic resume failed ({parked.failedReason}). Your message was kept — continue
                  in chat, or cancel.
                </>
              ) : (
                <>
                  Automatic resume failed ({parked.failedReason}). Your message was kept — cancel to
                  dismiss.
                </>
              )
            ) : parked.waitingForResume ? (
              <>
                Waiting for the session to resume in <code>{parked.treeRoot}</code>. Your message
                will be sent once it resumes.
              </>
            ) : (
              <>
                Waiting for another agent working in <code>{parked.treeRoot}</code>
                {parked.position > 1 ? ` · position ${parked.position}` : ''}. Your message will be
                sent as soon as it finishes.
              </>
            )}
          </span>
          <span className="notice-actions">
            {parked.failedReason ? (
              canResume && (
                <button
                  type="button"
                  className="link-btn"
                  disabled={resuming}
                  onClick={() => void continueKeptPrompt(parked.promptId)}
                >
                  Continue in chat
                </button>
              )
            ) : (
              !parked.waitingForResume && (
                <button
                  type="button"
                  className="link-btn"
                  onClick={() => connRef.current?.sendQueuedPromptAction(parked.promptId, 'force')}
                >
                  Send anyway
                </button>
              )
            )}
            <button
              type="button"
              className="link-btn"
              onClick={() => connRef.current?.sendQueuedPromptAction(parked.promptId, 'cancel')}
            >
              Cancel
            </button>
          </span>
        </div>
      ))}

      {!fatal && (
        <CiBuildFailureBanner
          watch={latestCiBuild}
          sending={sendingCiFailure}
          result={ciFailureResult}
          error={ciFailureError}
          onSendFailure={handleSendCiFailure}
          onDismissResult={() => setCiFailureResult(null)}
          onDismissError={() => setCiFailureError(null)}
        />
      )}

      <SessionImageHrefContext.Provider value={sessionImageHref}>
        <QuickLookMarkupContext.Provider
          value={session?.transport === 'structured' ? handleQuickLookAnnotatedFile : null}
        >
        <MemoTranscript
          state={transcript}
          history={history}
          jumpTarget={jumpTarget}
          starterPrompts={starterPrompts}
          vaultRootPath={vaultRootPath}
          sessionCwd={session?.cwd ?? undefined}
          onOpenChangedFileNote={onOpenChangedFileNote}
          onOpenChangedFileDiff={onOpenChangedFileDiff}
          activeVaultId={activeVaultId}
          activeNotePath={activeNotePath ?? noteContext?.notePath ?? null}
          getLiveTurnSelectionAnchor={activeVaultId ? getLiveTurnSelectionAnchor : undefined}
          annotatedByItemKey={annotatedByItemKey}
          onAnnotateReply={activeVaultId ? handleAnnotateReply : undefined}
          onClickAnnotatedReply={handleClickAnnotatedReply}
          onSelectPrompt={handleSelectPrompt}
        />
        </QuickLookMarkupContext.Provider>
      </SessionImageHrefContext.Provider>

      {annotatePopover && (
        <AskAiAnnotatePopover
          api={api}
          anchor={annotatePopover.resolved.anchor}
          isFollowUp={annotatePopover.resolved.isFollowUp}
          initialBody={annotatePopover.body}
          chatId={sessionId}
          aiModel={transcript.model ?? session?.model ?? null}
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

      {pending && (
        <ApprovalSheet
          key={pending.id}
          request={pending}
          queued={transcript.pending.length - 1}
          onDecide={decide}
          disabled={deciding || connection !== 'connected'}
        />
      )}

      {/* An explicit action, deliberately not a hidden gesture: switching the
          provider a conversation continues on is a real decision (it sends the
          repository to a third party), so it gets a visible row stating what
          the next message will run as. Only rendered when there is genuinely a
          choice — one option means the alternatives are not configured, and a
          picker with a single entry is noise. */}
      {canResume && resumeAgentOptions.length > 1 && (
        <div className="resume-as-row">
          <span className="resume-as-label">
            Continue as <strong>{resumeAgentLabel}</strong>
          </span>
          <button
            type="button"
            className="link-btn"
            onClick={() => setPickingAgent(true)}
            disabled={resuming}
          >
            Change
          </button>
        </div>
      )}

      {pickingAgent && (
        <PickerSheet
          title="Continue this chat with"
          value={resumeAgent ?? session?.agent ?? null}
          options={resumeAgentOptions}
          onPick={(value) => {
            // Only records the choice. Nothing starts until a prompt is
            // actually sent, matching every other resume path in the app —
            // picking an agent must not spawn a process on its own.
            // Reset stopped-session model/effort overrides so the prompt bar
            // refreshes to the newly chosen agent's catalog and default model.
            setResumeAgent(value);
            setResumeModel(null);
            setResumeEffort(undefined);
            setPickingAgent(false);
          }}
          onCancel={() => setPickingAgent(false)}
        />
      )}

      {pickingMode && transcript.modes.length > 0 && (
        <AgentModePicker
          modes={transcript.modes}
          currentModeId={currentModeId}
          skipPermissionsEnabled={Boolean(session?.skipPermissionsEnabled)}
          anchorRect={modeAnchorRect}
          coarsePointer={coarsePointer}
          triggerRef={modeChipRef}
          onPick={(value) => {
            setMode(value);
            setPickingMode(false);
          }}
          onCancel={() => setPickingMode(false)}
        />
      )}

      {pickingModel && modelPickerOptions.length > 0 && (
        <PickerSheet
          title="Choose model"
          value={effectiveModel ?? null}
          options={modelPickerOptions}
          onPick={(value) => {
            setModel(value);
            setPickingModel(false);
          }}
          onCancel={() => setPickingModel(false)}
        />
      )}

      {pickingResumeConversation && resumeOptions.length > 0 && (
        <PickerSheet
          title="Resume conversation"
          value={session?.agentSessionId ?? sessionId}
          options={resumeOptions.map((opt) => ({
            value: opt.id,
            label: opt.label,
            detail: opt.detail,
          }))}
          onPick={(id) => {
            setPickingResumeConversation(false);
            const picked = resumeOptions.find((opt) => opt.id === id);
            if (!picked) return;
            if (picked.kind === 'agent_session') {
              void resumePickedAgentSession(picked.session);
            } else {
              void resumePickedConversation(picked.conversation);
            }
          }}
          onCancel={() => setPickingResumeConversation(false)}
        />
      )}

      <MemoPromptBox
        key={sessionId}
        sessionId={sessionId}
        active={active}
        historyKey={session?.cwd ? codePromptHistoryKey(session.cwd) : undefined}
        onSend={handleSend}
        disabled={inputDisabled}
        supportsImageAttachment={session?.transport === 'structured'}
        onUploadFile={session?.transport === 'structured' ? uploadFile : undefined}
        attachFilesRef={session?.transport === 'structured' ? promptAttachFilesRef : undefined}
        workspaceFiles={workspaceFiles}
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
        coderpadContext={coderpadContext}
        detectedQuestions={detectedQuestions}
        onAnswerDetectedQuestion={onAnswerDetectedQuestion}
        onDismissDetectedQuestion={onDismissDetectedQuestion}
        pendingQuestionPrompt={pendingQuestionPrompt}
        onConsumePendingQuestionPrompt={onConsumePendingQuestionPrompt}
        supportsVoiceInput={voiceEnabled}
        onTranscribeVoice={voiceEnabled ? handleTranscribeVoice : undefined}
        supportsLiveListen={voiceEnabled && session?.transport === 'structured'}
        liveListenActive={liveListenActive}
        onSetLiveListen={handleSetLiveListen}
        micLevel={micLevel}
        liveListenError={liveListenError}
        liveListenNotice={liveListenNotice}
        reviewText={reviewText}
        isSpeaking={isSpeaking}
        onStopSpeaking={handleStopSpeaking}
        commands={effectiveCommands}
        commandsStale={resolvedSlashCommands.stale}
        commandsStaleNotice={resolvedSlashCommands.staleNotice}
        skillMentionPrefix={canonicalSlashCommandAgent(targetCommandsAgent) === 'codex' ? '$' : '/'}
        replaceDraft={replaceDraft}
        models={effectiveModels}
        currentModel={effectiveModel}
        onSetModel={setModel}
        effort={effectiveEffort}
        onSetEffort={setEffort}
        thinking={supportsEffort ? thinkingEnabled : undefined}
        onToggleThinking={supportsEffort ? toggleThinking : undefined}
        busy={transcript.busy}
        promptSuggestion={transcript.promptSuggestion}
        onInterrupt={handleInterrupt}
      />
      </div>
      {artifactsOpen && (
        <SessionArtifactsPanel
          artifacts={artifacts}
          loading={artifactsLoading}
          error={artifactsError}
          selectedName={selectedArtifactName}
          onSelect={setSelectedArtifactName}
          onRefresh={() => void refreshArtifacts()}
          onClose={() => setArtifactsOpen(false)}
          artifactUrlFor={sessionArtifactUrl}
          readArtifactText={readSessionArtifactText}
          sessionImageHref={sessionImageHref}
          onQuickLookAnnotatedFile={
            session?.transport === 'structured' ? handleQuickLookAnnotatedFile : undefined
          }
        />
      )}
      </div>

      {diffOpen && !nativeBridge.capabilities.diffViewer && (
        <SessionDiffDialog sessionId={sessionId} onClose={() => setDiffOpen(false)} />
      )}

      {pendingAddDir && (
        <ConfirmDialog
          title="Restart session with additional directory?"
          body={`Claude Code only accepts additional directories at launch time. Restart this session with "${pendingAddDir.path}" attached? Your conversation will resume automatically.`}
          confirmLabel={restartingAddDir ? 'Restarting…' : 'Restart with this directory'}
          danger={false}
          busy={restartingAddDir}
          onConfirm={() => void confirmRestartWithDir()}
          onCancel={() => setPendingAddDir(null)}
        />
      )}

      {confirmingShare && (
        <ConfirmDialog
          title="Publish and share this session?"
          body="Sharing publishes this OpenCode session transcript to OpenCode’s share service and creates a link that anyone with the URL can view. Continue?"
          confirmLabel="Publish & share"
          danger={false}
          onConfirm={() => {
            setConfirmingShare(false);
            sendLocalCommand('share', '');
          }}
          onCancel={() => setConfirmingShare(false)}
        />
      )}

      {confirmingStop && (
        <ConfirmDialog
          title="Terminate this session?"
          body="The agent will be stopped."
          confirmLabel={stopping ? 'Stopping…' : 'Terminate'}
          busy={stopping}
          onConfirm={() => void terminate()}
          onCancel={() => setConfirmingStop(false)}
        />
      )}
    </div>
  );
}

function RateLimitOverlay({
  limit,
  sessionId,
  onApiError,
}: {
  limit: NonNullable<TranscriptState['rateLimit']>;
  sessionId: string;
  onApiError: (error: unknown) => void;
}): JSX.Element {
  const api = useHostApi();
  const [open, setOpen] = useState(false);
  const [scheduling, setScheduling] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const reset = limit.resetsAt
    ? new Date(limit.resetsAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
    : limit.resetsAtLabel;
  const detail = reset ? `Usage limit reached. Resets ${reset}.` : 'Usage limit reached. Reset time is unavailable.';
  useEffect(() => {
    const dismiss = (event: PointerEvent): void => {
      if (!ref.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, []);

  const schedule = async (): Promise<void> => {
    setScheduling(true);
    setError(null);
    try {
      await api.scheduleContinueAfterLimit(sessionId);
      setOpen(false);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not schedule continuation.');
      onApiError(err);
    } finally {
      setScheduling(false);
    }
  };
  return (
    <div className="rate-limit-overlay" role="status" ref={ref}>
      <button
        type="button"
        className={open ? 'rate-limit-icon open' : 'rate-limit-icon'}
        aria-label={detail}
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <Icon name="clock" size={18} />
        <span className="rate-limit-tooltip" role="tooltip">{detail}</span>
      </button>
      {open && (
        <span className="limit-continuation-menu" role="menu">
          <button type="button" role="menuitem" disabled={scheduling} onClick={() => void schedule()}>
            {scheduling ? 'Scheduling…' : 'Continue after limit reset'}
          </button>
          {error && <span role="alert">{error}</span>}
        </span>
      )}
    </div>
  );
}

/** Re-add approvals reported at attach that we have not already seen. */
function mergePending(
  state: TranscriptState,
  requests: PermissionRequestEvent[],
): TranscriptState {
  const known = new Set(state.pending.map((p) => p.id));
  const extra = requests.filter((r) => !known.has(r.id));
  if (extra.length === 0) return state;
  return { ...state, pending: [...state.pending, ...extra] };
}

/**
 * Continue a finished session by creating a new structured session bound to
 * its `agentSessionId` (with its `title` clamped to at most 128 chars) and
 * queueing the typed prompt for delivery as soon as the new session connects.
 */
export async function continueFinishedSession(opts: {
  api: Pick<ReturnType<typeof useHostApi>, 'createSession'>;
  session: Pick<SessionInfo, 'agent' | 'cwd' | 'agentSessionId' | 'title' | 'skipPermissionsEnabled'>;
  resumeAgent?: string | null;
  model?: string | null;
  effort?: EffortLevel | null;
  text: string;
  image?: PromptImage;
  attachments?: string[];
  onResumed: (createdId: string) => void;
}): Promise<SessionInfo> {
  const created = await opts.api.createSession({
    // The whole server contract for "continue this conversation on a
    // different provider" is this one field. `resumeAgentSessionId` is
    // agent-namespaced, so the picker only ever offers agents in the
    // same namespace (see `resumeAgentOptions`) — anything else would
    // hand an id to an agent that cannot read it.
    agent: opts.resumeAgent ?? opts.session.agent,
    cwd: opts.session.cwd,
    cols: 80,
    rows: 24,
    transport: 'structured',
    resumeAgentSessionId: opts.session.agentSessionId!,
    forkSession: false,
    title: clampTitle(opts.session.title),
    skipPermissions: opts.session.skipPermissionsEnabled,
    model: opts.model ?? undefined,
    effort: opts.effort !== undefined ? opts.effort : undefined,
  });
  setPendingPrompt(created.id, opts.text, opts.image, opts.attachments);
  opts.onResumed(created.id);
  return created;
}
