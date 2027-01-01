import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AgentBuildWatch,
  AgentInfo,
  CoderPadStatusSummary,
  ConversationInfo,
  DetectedBrowserQuestion,
  PromptImage,
  SendCiFailureResponse,
} from '@pocketagent/protocol';
import { clampTitle, mergeSlashCommandsForAgent, usesClaudeTranscripts } from '@pocketagent/protocol';
import { ApiError } from '../api/client.js';
import { applyEvents, emptyTranscript, type TranscriptItem } from '../agent/transcript.js';
import { resolveEffectiveSlashCommands, useCachedAgentCommands } from '../agent/cached-commands.js';
import type { ActiveNoteContext } from '../notes/note-context.js';
import type { ChangedFileDiffTarget } from '../notes/turn-changed-files.js';
import { MemoTranscript, type TranscriptJumpTarget } from './Transcript.js';
import { SessionImageHrefContext } from './FileChips.js';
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
import { Icon } from './Icon.js';
import { setPendingPrompt } from '../agent/pending-prompt.js';
import { ConversationWatchConnection } from '../api/ws-client.js';
import { useHostApi, useHostEndpoint } from '../hosts/HostContext.js';
import { latestBuildForSession, useCiBuilds } from '../hosts/useCiBuilds.js';
import { CiBuildFailureBanner } from './CiBuildFailureBanner.js';

export interface ChatPreviewPaneProps {
  conversationId: string;
  onBack: () => void;
  onApiError: (error: unknown) => void;
  /** Navigates to the session created once the first prompt actually starts one. */
  onStarted: (sessionId: string) => void;
  /** PA-323: Optional jump-to-turn target when opened from Chat Transcript Search. */
  jumpTarget?: TranscriptJumpTarget | null;
  /** PA-191: compact embedded layout for the Notes vault side panel. */
  embedded?: boolean;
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
  /** PA-191: known cwd for this conversation (e.g. a vault worktree) before metadata loads. */
  initialCwd?: string;
  onOpenChangedFileNote?: (relPath: string) => void;
  onOpenChangedFileDiff?: (target: ChangedFileDiffTarget) => void;
}

/**
 * Shared read-only disk-transcript preview pane that resumes into a live
 * structured session on first prompt — used by both `ChatPreviewPage` and the
 * Notes vault side panel (`VaultChatPanel`, PA-191).
 */
export function ChatPreviewPane({
  conversationId,
  onBack,
  onApiError,
  onStarted,
  jumpTarget = null,
  embedded = false,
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
  initialCwd,
  onOpenChangedFileNote,
  onOpenChangedFileDiff,
}: ChatPreviewPaneProps): JSX.Element {
  const api = useHostApi();
  const endpoint = useHostEndpoint();
  const [conversation, setConversation] = useState<ConversationInfo | null>(null);
  const [history, setHistory] = useState<TranscriptItem[]>([]);
  const [missing, setMissing] = useState(false);
  const [starting, setStarting] = useState(false);
  const startingRef = useRef(false);
  const [notice, setNotice] = useState<string | null>(null);
  /**
   * Which agent the first prompt should start this conversation as (PA-19).
   *
   * Defaults to stock `claude` for the reason `start` records below; a user can
   * point it at a third-party variant to keep working when Anthropic is rate
   * limiting them. Every option writes to the same transcript, so this changes
   * the provider, not the conversation.
   */
  const [agent, setAgent] = useState('claude');
  const [agents, setAgents] = useState<AgentInfo[]>([]);
  const [pickingAgent, setPickingAgent] = useState(false);

  const ciBuilds = useCiBuilds({
    endpoint,
    enabled: !embedded && !missing,
    onApiError,
  });
  const latestCiBuild = useMemo(
    () => latestBuildForSession(ciBuilds.items, null, conversationId),
    [ciBuilds.items, conversationId],
  );
  const [sendingCiFailure, setSendingCiFailure] = useState(false);
  const [ciFailureResult, setCiFailureResult] = useState<SendCiFailureResponse | null>(null);
  const [ciFailureError, setCiFailureError] = useState<string | null>(null);
  useEffect(() => {
    setCiFailureResult(null);
    setCiFailureError(null);
  }, [conversationId, latestCiBuild?.id]);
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
          if (res.sessionId) {
            onStarted(res.sessionId);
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
    [api, ciBuilds, onApiError, onStarted, sendingCiFailure],
  );

  const conversationImageHref = useCallback(
    (filePath: string) => api.conversationFileUrl(conversationId, filePath),
    [api, conversationId],
  );

  const jumpEventId = jumpTarget?.eventId;
  const jumpTurnIndex = jumpTarget?.turnIndex;

  useEffect(() => {
    let cancelled = false;
    setConversation(null);
    setHistory([]);
    setMissing(false);
    startingRef.current = false;
    setStarting(false);
    const historyOpts =
      jumpEventId || jumpTurnIndex !== undefined
        ? {
            ...(jumpEventId ? { aroundEventId: jumpEventId } : {}),
            ...(jumpTurnIndex !== undefined ? { aroundTurnIndex: jumpTurnIndex } : {}),
          }
        : undefined;
    api
      .conversationHistory(conversationId, historyOpts)
      .then(({ conversation: info, events }) => {
        if (cancelled) return;
        setConversation(info);
        if (events.length > 0) setHistory(applyEvents(emptyTranscript(), events).items);
      })
      .catch((err) => {
        if (cancelled) return;
        onApiError(err);
        setMissing(true);
      });
    return () => {
      cancelled = true;
    };
  }, [api, conversationId, jumpEventId, jumpTurnIndex, onApiError]);

  // PA-36: same auto-close as `SessionRoute`'s own effect — a conversation
  // found to be gone closes its own tab (desktop) or navigates back to the
  // list (phone) with no manual click needed. The "no longer available"
  // notice above still renders for the one frame before this effect runs.
  useEffect(() => {
    if (missing) onBack();
  }, [missing, onBack]);

  /**
   * PA-40 round 3: this page has no session to `attach` to, so the WS-based
   * "closed elsewhere" pushes `AgentPage`/`TerminalPage` already rely on
   * (round 1's `forget`, round 2's `terminate`) never reached it — clicking
   * the same sidebar row's own "Remove from list" left this tab open
   * forever, still showing a chat the list no longer has. `missing` is the
   * exact right signal to reuse: it already means "this conversation is
   * gone, close the tab" regardless of *why*, so a removal notification
   * just sets the same state the initial fetch's 404 does.
   */
  useEffect(() => {
    const watcher = new ConversationWatchConnection({
      endpoint,
      onRemoved: () => setMissing(true),
    });
    watcher.open(conversationId);
    return () => watcher.close();
  }, [conversationId, endpoint]);

  // Stable across renders so `Transcript` doesn't re-group turns on every one —
  // there is no live session here, so this transcript state never changes.
  const liveState = useMemo(() => emptyTranscript(), []);

  const uploadFile = useCallback(
    (file: File, signal: AbortSignal) => api.uploadAttachment(file, signal),
    [api],
  );

  const start = useCallback(
    (text: string, image?: PromptImage, attachments?: string[]): Promise<boolean> => {
      if (!conversation || starting || startingRef.current) return Promise.resolve(false);
      startingRef.current = true;
      setStarting(true);
      return api
        .createSession({
          // Every conversation this page can open came from `ConversationStore`,
          // which only discovers Claude Code transcripts — so this defaults to
          // `claude`, the same default `ProjectList.open` used for this exact
          // case. It is no longer *hardcoded* to it: the third-party variants
          // are the same binary writing the same transcripts, so any of them
          // can continue this conversation, which is the whole point of PA-19.
          agent,
          cwd: conversation.cwd,
          cols: 80,
          rows: 24,
          transport: 'structured',
          resumeAgentSessionId: conversationId,
          forkSession: false,
          title: clampTitle(conversation.title),
        })
        .then((created) => {
          setPendingPrompt(created.id, text, image, attachments);
          onStarted(created.id);
          return true;
        })
        .catch((err) => {
          onApiError(err);
          setNotice(err instanceof ApiError ? err.message : 'Could not continue this chat.');
          startingRef.current = false;
          setStarting(false);
          return false;
        });
    },
    [agent, conversation, conversationId, starting, onApiError, onStarted],
  );

  // Fetched unconditionally here, unlike `AgentPage`: this page exists only to
  // continue a finished conversation, so the control is always relevant.
  useEffect(() => {
    let cancelled = false;
    void api
      .listAgents()
      .then((res) => {
        if (!cancelled) setAgents(res.agents);
      })
      .catch(() => {
        // Non-fatal: without the roster the row does not render and the first
        // prompt starts stock `claude`, exactly as it did before PA-19.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const agentOptions = useMemo<SelectorOption[]>(
    () =>
      agents
        .filter((a) => usesClaudeTranscripts(a.id) && a.transports.includes('structured'))
        .map((a) => ({
          value: a.id,
          label: a.displayName,
          detail: a.description,
          disabled: !a.available,
        })),
    [agents],
  );
  const agentLabel = agents.find((a) => a.id === agent)?.displayName ?? 'Claude Code';
  const chosen = agents.find((a) => a.id === agent) ?? null;

  // PA-231: show the server's last-known slash-command list for this agent and
  // working directory while the chat is still finished, marked stale until a
  // resumed live session reports its own `commands_available`.
  const targetCwd = conversation?.cwd ?? initialCwd ?? null;
  const [projectVocab, setProjectVocab] = useState<{ files: string[]; branches: string[] }>(() =>
    targetCwd ? getCachedProjectVocabulary(endpoint.id, targetCwd) : { files: [], branches: [] },
  );

  useEffect(() => {
    if (!targetCwd) {
      setProjectVocab({ files: [], branches: [] });
      return;
    }
    setProjectVocab(getCachedProjectVocabulary(endpoint.id, targetCwd));
    let cancelled = false;
    void loadProjectVocabulary(api, endpoint.id, targetCwd, { projectPath: targetCwd }).then(
      (loaded) => {
        if (!cancelled) setProjectVocab(loaded);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [api, endpoint.id, targetCwd]);

  const vocabularySources = useMemo<Omit<VocabularySources, 'commands'>>(() => {
    const extracted = extractTranscriptVocabulary(history, [], targetCwd);
    const titleJira = conversation?.title ? extractJiraKeys(conversation.title) : [];
    const convBranch = conversation?.gitBranch ? [conversation.gitBranch] : [];
    return {
      projectFiles: projectVocab.files,
      sessionFiles: extracted.files,
      symbols: extracted.symbols,
      branches: [...convBranch, ...projectVocab.branches, ...extracted.branches],
      jiraKeys: [...titleJira, ...extracted.jiraKeys],
    };
  }, [history, targetCwd, conversation?.title, conversation?.gitBranch, projectVocab]);
  const lastAssistantReply = useMemo(() => extractLastAssistantReply(history), [history]);
  const autocompleteTail = useMemo(
    () => extractConversationTailForAutocomplete(history, targetCwd),
    [history, targetCwd],
  );
  const autocompleteTarget = useMemo(
    () => (targetCwd ? { projectPath: targetCwd } : undefined),
    [targetCwd],
  );
  const cachedCommands = useCachedAgentCommands(
    api,
    agent,
    targetCwd,
    !missing && (conversation !== null || Boolean(initialCwd)),
  );
  const slashCommands = useMemo(() => {
    const resolved = resolveEffectiveSlashCommands({
      liveCommands: [],
      commandsLive: false,
      sessionAlive: false,
      cached: cachedCommands,
    });
    return {
      ...resolved,
      commands: mergeSlashCommandsForAgent(resolved.commands, { agentId: agent }),
    };
  }, [cachedCommands, agent]);

  return (
    <div className={embedded ? 'terminal-page agent-page agent-pane--embedded' : 'terminal-page agent-page'}>
      <header className={embedded ? 'topbar agent-pane-topbar--embedded' : 'topbar'}>
        {!embedded && (
          <button type="button" className="round-btn" onClick={onBack} aria-label="Back to sessions">
            <Icon name="chevron-left" size={20} />
          </button>
        )}
        <div className="title">
          <strong>{conversation?.title ?? 'Loading…'}</strong>
          <span>{conversation ? (embedded ? 'Claude Code · saved transcript' : conversation.workspaceLabel) : ''}</span>
        </div>
      </header>

      {missing && (
        <div className="notice" role="status">
          This conversation is no longer available.
        </div>
      )}
      {!missing && notice && (
        <div className="notice" onClick={() => setNotice(null)} role="status">
          {notice} <span style={{ opacity: 0.7 }}>(tap to dismiss)</span>
        </div>
      )}

      {!missing && (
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

      <SessionImageHrefContext.Provider value={conversationImageHref}>
        <MemoTranscript
          state={liveState}
          history={history}
          jumpTarget={jumpTarget}
          vaultRootPath={vaultRootPath}
          sessionCwd={conversation?.cwd ?? initialCwd}
          onOpenChangedFileNote={onOpenChangedFileNote}
          onOpenChangedFileDiff={onOpenChangedFileDiff}
        />
      </SessionImageHrefContext.Provider>

      {/* The variant's standing disclosure, shown *before* the first prompt
          rather than only once a session exists — this is the moment the
          choice is actually being made, so it is the moment it has to be
          stated. `AgentPage` then repeats it for the life of the session. */}
      {chosen?.providerDisclosure && (
        <div className="provider-banner" role="status">
          {chosen.providerDisclosure}
        </div>
      )}
      {chosen?.approvalDisclosure && (
        <div className="approval-disclosure-banner" role="status">
          {chosen.approvalDisclosure}
        </div>
      )}

      {!missing && agentOptions.length > 1 && (
        <div className="resume-as-row">
          <span className="resume-as-label">
            Continue as <strong>{agentLabel}</strong>
          </span>
          <button
            type="button"
            className="link-btn"
            onClick={() => setPickingAgent(true)}
            disabled={starting}
          >
            Change
          </button>
        </div>
      )}

      {pickingAgent && (
        <PickerSheet
          title="Continue this chat with"
          value={agent}
          options={agentOptions}
          onPick={(value) => {
            setAgent(value);
            setPickingAgent(false);
          }}
          onCancel={() => setPickingAgent(false)}
        />
      )}

      {!missing && (
        <MemoPromptBox
          key={`conversation:${conversationId}`}
          sessionId={`conversation:${conversationId}`}
          historyKey={conversation ? codePromptHistoryKey(conversation.cwd) : undefined}
          onSend={start}
          disabled={!conversation || starting}
          commands={slashCommands.commands}
          commandsStale={slashCommands.stale}
          commandsStaleNotice={slashCommands.staleNotice}
          // Every conversation here came from `ConversationStore`, which only
          // discovers Claude Code transcripts — see the `agent: 'claude'`
          // comment in `start` above.
          supportsImageAttachment
          // PA-136: uploaded now, landed into the new session's cwd when the
          // handed-off prompt is sent.
          onUploadFile={uploadFile}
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
        />
      )}
    </div>
  );
}
