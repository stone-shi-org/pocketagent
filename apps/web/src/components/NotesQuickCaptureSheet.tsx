import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
} from 'react';
import { createPortal } from 'react-dom';
import {
  DEFAULT_QUICK_TASK_DAILY_HEADING,
  DEFAULT_VAULT_KNOWLEDGE_FOLDERS,
  formatQuickTaskChecklistLine,
  LIMITS,
  normalizeVaultKnowledgeConfig,
  type ClipUrlResponse,
  type ClipUrlSourceTier,
  type NoteCaptureResponse,
  type NoteCaptureTaskDestination,
  type NoteVaultInfo,
  type TaskPriority,
  type VaultConfigResponse,
  type VaultKanbanBoardSummary,
} from '@pocketagent/protocol';
import { ApiError } from '../api/client.js';
import {
  fileAttachProblem,
  filesBlockSend,
  filesFromDataTransfer,
  isInlineImageType,
  readyAttachmentIds,
  type PendingFile,
} from '../agent/file-attachment.js';
import type { RecordedUtterance } from '../audio/capture.js';
import { useAudioInputDevices } from '../audio/devices.js';
import { useHostApi, useHostEndpoint } from '../hosts/HostContext.js';
import {
  buildClipIngestPrompt,
  createCaptureId,
  detectSingleHttpUrl,
  formatClipExtractorLabel,
  loadCapturePref,
  mergeDictatedText,
  resolveCaptureDestinationPreview,
  resolveInitialCaptureVault,
  saveCapturePref,
  saveVaultQuickTaskPref,
  type QuickCaptureMode,
} from '../notes/capture-pref.js';
import {
  emitVaultNoteOpenIntent,
  emitVaultTreeChanged,
} from '../notes/vault-sidebar-bus.js';
import { AttachButton } from './AttachButton.js';
import { PendingFileChips } from './FileChips.js';
import { Icon } from './Icon.js';
import { MicButton, type MicButtonHandle } from './MicButton.js';
import { MicPicker } from './MicPicker.js';
import { formatElapsed } from './PromptBox.js';
import { isVoiceInputAvailable } from '../agent/feature-availability.js';
import {
  describeDocumentScanError,
  documentScanResultToFiles,
} from '../agent/document-scanner.js';
import {
  describeLiveTextScanError,
  extractLiveTextScanText,
  mergeLiveTextIntoDraft,
} from '../agent/live-text-scanner.js';
import { nativeBridge } from '../native-bridge.js';
import { formatNativeInkFilename, nativeInkResultToPngFile } from '../notes/native-ink.js';

const CAPTURE_WAVE_BARS = [0.3, 0.55, 0.8, 1.0, 0.85, 0.6, 0.4, 0.75, 0.95, 0.65, 0.45, 0.3];

interface Props {
  vaults: NoteVaultInfo[];
  /** Optional explicit vault pre-selection (e.g. from a vault's three-dot menu or board view). */
  initialVaultId?: string | null;
  /** PA-206 / PA-330: Optional initial capture target (e.g. `'task'` or `'clip'`). */
  initialTarget?: QuickCaptureMode;
  /** PA-206: Optional initial task destination (`'board'` or `'daily'`). */
  initialTaskDestination?: NoteCaptureTaskDestination;
  /** PA-206: Optional pre-selected Kanban board path. */
  initialBoardPath?: string | null;
  /** PA-206: Optional pre-selected Kanban lane title. */
  initialBoardLane?: string | null;
  /** PA-211: Optional pre-selected daily-note heading for task captures. */
  initialDailyHeading?: string | null;
  /** PA-352: Optional pre-filled clip URL from iPad Split-View native drag-and-drop. */
  initialClipUrl?: string | null;
  /** PA-352: Optional pre-filled text/note from iPad Split-View native drag-and-drop. */
  initialText?: string | null;
  /** PA-352: Optional files staged immediately on mount from iPad Split-View native drag-and-drop. */
  initialFiles?: readonly File[] | null;
  onClose: () => void;
  onCaptured: (result: NoteCaptureResponse) => void;
  /** PA-330: Notified after `POST /api/notes/vaults/:id/clip` completes. */
  onClipped?: (result: { vaultId: string; clip: ClipUrlResponse }) => void;
  /** PA-330: Opens the newly clipped (or deduplicated) note in the vault view. */
  onOpenNote?: (vaultId: string, path: string) => void;
  /** PA-330: Starts/opens a Pocket Agent chat to ingest the clipped note into the wiki. */
  onIngestInChat?: (vaultId: string, clip: ClipUrlResponse) => void | Promise<void>;
  onApiError: (error: unknown) => void;
}

/**
 * PA-195 (Notes 8): Phone-first Quick Capture sheet opened directly from the
 * Notes home on both phone (`ProjectsPage`) and desktop (`DesktopShell`)
 * without needing to open a vault first.
 *
 * - Vault picker remembers the last chosen vault per host (`capture-pref.ts`).
 * - Targets today's daily note (`.obsidian/daily-notes.json` format, folder &
 *   template; versioned timestamped append) or a new note in `inbox_dir`.
 * - Photos & files stage through PA-136 (`POST /api/attachments`) and only land
 *   into the selected vault's `.obsidian/app.json` attachment folder on submit,
 *   so switching vaults or dismissing leaves zero orphaned files on disk.
 * - Voice dictation reuses `<MicButton>` and `POST /api/voice/transcribe`.
 */
export function NotesQuickCaptureSheet({
  vaults,
  initialVaultId = null,
  initialTarget,
  initialTaskDestination,
  initialBoardPath = null,
  initialBoardLane = null,
  initialDailyHeading = null,
  initialClipUrl = null,
  initialText = null,
  initialFiles = null,
  onClose,
  onCaptured,
  onClipped,
  onOpenNote,
  onIngestInChat,
  onApiError,
}: Props): JSX.Element {
  const api = useHostApi();
  const endpoint = useHostEndpoint();
  const hostId = endpoint.id;

  const initialPref = useMemo(() => loadCapturePref(hostId), [hostId]);
  const [vaultId, setVaultId] = useState<string>(() =>
    resolveInitialCaptureVault(vaults, initialPref.vaultId, initialVaultId),
  );
  const [target, setTarget] = useState<QuickCaptureMode>(
    () => initialTarget ?? initialPref.target ?? 'daily',
  );
  const [title, setTitle] = useState('');
  const [text, setText] = useState(() => (initialTarget === 'clip' ? '' : (initialText ?? '')));
  const [nativeInkOpen, setNativeInkOpen] = useState(false);
  const [scanningDocument, setScanningDocument] = useState(false);
  const [scanningLiveText, setScanningLiveText] = useState(false);

  // PA-330: Clip URL -> raw/ state
  const [clipUrl, setClipUrl] = useState(() => initialClipUrl ?? '');
  const [clipSourceTier, setClipSourceTier] = useState<ClipUrlSourceTier>('primary');
  const [clipNote, setClipNote] = useState(() => (initialTarget === 'clip' ? (initialText ?? '') : ''));
  const [autoDetectedUrl, setAutoDetectedUrl] = useState<string | null>(null);
  const [clipResult, setClipResult] = useState<{ vaultId: string; clip: ClipUrlResponse } | null>(null);
  const [ingesting, setIngesting] = useState(false);
  const revertTargetRef = useRef<QuickCaptureMode>('daily');

  // PA-206: Quick Task state
  const [taskDestination, setTaskDestination] = useState<NoteCaptureTaskDestination>(() => {
    if (initialTaskDestination) return initialTaskDestination;
    if (initialBoardPath) return 'board';
    return initialPref.taskByVault?.[vaultId]?.destination ?? 'board';
  });
  const [boardPath, setBoardPath] = useState<string>(
    () => initialBoardPath ?? initialPref.taskByVault?.[vaultId]?.boardPath ?? '',
  );
  const [boardLane, setBoardLane] = useState<string>(
    () => initialBoardLane ?? initialPref.taskByVault?.[vaultId]?.boardLane ?? '',
  );
  const [dailyHeading, setDailyHeading] = useState<string>(
    () =>
      initialDailyHeading?.trim() ||
      initialPref.taskByVault?.[vaultId]?.dailyHeading ||
      DEFAULT_QUICK_TASK_DAILY_HEADING,
  );
  const [taskDue, setTaskDue] = useState<string>('');
  const [taskPriority, setTaskPriority] = useState<TaskPriority | ''>('');
  const [boards, setBoards] = useState<VaultKanbanBoardSummary[]>([]);
  const [loadingBoards, setLoadingBoards] = useState(false);
  const [vaultConfig, setVaultConfig] = useState<VaultConfigResponse | null>(null);
  const initialBoardAppliedRef = useRef(false);

  const [pendingFiles, setPendingFiles] = useState<PendingFile[]>([]);
  const [previewUrls, setPreviewUrls] = useState<Record<string, string>>({});
  const [dragActive, setDragActive] = useState(false);

  const [voiceEnabled, setVoiceEnabled] = useState(false);
  const [isRecording, setIsRecording] = useState(false);
  const [isTranscribing, setIsTranscribing] = useState(false);
  const [recordLevel, setRecordLevel] = useState(0);
  const [recordSeconds, setRecordSeconds] = useState(0);
  const [overDiscard, setOverDiscard] = useState(false);
  const [micPickerOpen, setMicPickerOpen] = useState(false);
  const { devices: micDevices, selectedDeviceId: selectedMicId, selectDevice: selectMic, refresh: refreshMics } =
    useAudioInputDevices();

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [previewNow, setPreviewNow] = useState<number>(() => Date.now());

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const micRef = useRef<MicButtonHandle>(null);
  const captureIdRef = useRef<string>(createCaptureId());
  const draftFingerprintRef = useRef<string>('');
  const pendingFilesRef = useRef<PendingFile[]>(pendingFiles);
  pendingFilesRef.current = pendingFiles;
  const uploadControllersRef = useRef<Map<string, AbortController>>(new Map());
  const previewUrlsRef = useRef<Record<string, string>>(previewUrls);
  previewUrlsRef.current = previewUrls;

  // Keep selected vault valid if the vault list refreshes underneath the sheet.
  useEffect(() => {
    if (vaults.length === 0) return;
    if (!vaults.some((v) => v.id === vaultId)) {
      setVaultId(resolveInitialCaptureVault(vaults, initialPref.vaultId, initialVaultId));
    }
  }, [vaults, vaultId, initialPref.vaultId, initialVaultId]);

  // PA-307: gate the push-to-talk mic button on `voiceSttModelId` (falling back
  // to legacy `liveSttUrl` on older backends), matching `AgentPane` and `PlannerChatPane`.
  useEffect(() => {
    let cancelled = false;
    Promise.all([api.getSettings(), api.getPlannerSettings().catch(() => null)])
      .then(([res, plannerSettings]) => {
        if (!cancelled) setVoiceEnabled(isVoiceInputAvailable(plannerSettings, res.settings));
      })
      .catch(() => {
        if (!cancelled) setVoiceEnabled(false);
      });
    return () => {
      cancelled = true;
    };
  }, [api]);

  // Abort any in-flight attachment uploads and release object URLs on unmount.
  useEffect(() => {
    const controllers = uploadControllersRef.current;
    return () => {
      for (const ctrl of controllers.values()) ctrl.abort();
      controllers.clear();
      for (const url of Object.values(previewUrlsRef.current)) {
        try {
          URL.revokeObjectURL(url);
        } catch {
          /* ignore */
        }
      }
    };
  }, []);

  // Recording elapsed timer.
  useEffect(() => {
    if (!isRecording) {
      setRecordSeconds(0);
      return;
    }
    const id = window.setInterval(() => setRecordSeconds((s) => s + 1), 1000);
    return () => window.clearInterval(id);
  }, [isRecording]);

  // Escape closes the sheet unless actively recording (Escape cancels recording first).
  useEffect(() => {
    const onKeyDown = (e: globalThis.KeyboardEvent): void => {
      if (e.key !== 'Escape') return;
      if (micPickerOpen) {
        setMicPickerOpen(false);
        return;
      }
      if (isRecording) {
        void micRef.current?.cancel();
        return;
      }
      if (!submitting) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isRecording, micPickerOpen, submitting, onClose]);

  // Keep the live destination preview fresh across midnight boundaries,
  // untitled inbox timestamps, and phone screen wake / tab resume events.
  useEffect(() => {
    const refreshClock = (): void => setPreviewNow(Date.now());
    const intervalMs = target === 'inbox' && title.trim().length === 0 ? 1_000 : 15_000;
    const id = window.setInterval(refreshClock, intervalMs);
    const onVisibility = (): void => {
      if (!document.hidden) refreshClock();
    };
    window.addEventListener('focus', refreshClock);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.clearInterval(id);
      window.removeEventListener('focus', refreshClock);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [target, title]);

  const selectedVault = useMemo(
    () => vaults.find((v) => v.id === vaultId) ?? vaults[0],
    [vaults, vaultId],
  );

  // PA-330: Load `vault.json` whenever the selected vault changes so `knowledge.folders.raw`
  // is ready for Clip URL destination previews without waiting for a tab switch.
  useEffect(() => {
    if (!selectedVault) {
      setVaultConfig(null);
      return;
    }
    let cancelled = false;
    api
      .getVaultConfig(selectedVault.id)
      .then((cfgRes) => {
        if (!cancelled) setVaultConfig(cfgRes);
      })
      .catch(() => {
        if (!cancelled) setVaultConfig(null);
      });
    return () => {
      cancelled = true;
    };
  }, [api, selectedVault]);

  // PA-206: Load Kanban boards + vault.json `quickTask` preferences whenever
  // the Task target is active for the selected vault.
  useEffect(() => {
    if (target !== 'task' || !selectedVault) return;
    let cancelled = false;
    setLoadingBoards(true);
    Promise.all([
      api.listKanbanBoards(selectedVault.id).catch(() => ({ vaultId: selectedVault.id, boards: [] })),
      api.getVaultConfig(selectedVault.id).catch(() => null),
    ])
      .then(([boardsRes, cfgRes]) => {
        if (cancelled) return;
        const nextBoards = boardsRes.boards;
        setBoards(nextBoards);
        setVaultConfig(cfgRes);

        const cfgQuick = cfgRes?.config.quickTask;
        const localQuick = loadCapturePref(hostId).taskByVault?.[selectedVault.id];
        const useInitial =
          !initialBoardAppliedRef.current &&
          Boolean(initialBoardPath || initialTaskDestination);
        initialBoardAppliedRef.current = true;

        const desiredDest: NoteCaptureTaskDestination =
          (useInitial ? initialTaskDestination : undefined) ??
          (useInitial && initialBoardPath ? 'board' : undefined) ??
          cfgQuick?.destination ??
          localQuick?.destination ??
          (nextBoards.length > 0 ? 'board' : 'daily');

        const desiredHeading =
          (useInitial && initialDailyHeading?.trim() ? initialDailyHeading.trim() : undefined) ||
          cfgQuick?.dailyHeading?.trim() ||
          localQuick?.dailyHeading?.trim() ||
          DEFAULT_QUICK_TASK_DAILY_HEADING;
        setDailyHeading(desiredHeading);

        const desiredBoardPath =
          (useInitial ? initialBoardPath : undefined) ??
          cfgQuick?.boardPath ??
          localQuick?.boardPath ??
          '';
        const matchedBoard =
          nextBoards.find((b) => b.path === desiredBoardPath) ?? nextBoards[0] ?? null;

        if (desiredDest === 'board' && matchedBoard) {
          setTaskDestination('board');
          setBoardPath(matchedBoard.path);
          const desiredLane =
            (useInitial ? initialBoardLane : undefined) ??
            cfgQuick?.boardLane ??
            localQuick?.boardLane ??
            '';
          const matchedLane =
            matchedBoard.lanes.find(
              (l) => l.title.trim().toLowerCase() === desiredLane.trim().toLowerCase(),
            ) ??
            matchedBoard.lanes.find((l) => !l.shouldMarkItemsComplete) ??
            matchedBoard.lanes[0];
          setBoardLane(matchedLane?.title ?? '');
        } else if (desiredDest === 'board' && nextBoards.length === 0) {
          // No boards in this vault yet — fall back to daily note heading gracefully
          // unless caller explicitly locked to an existing board path.
          setTaskDestination('daily');
          setBoardPath('');
          setBoardLane('');
        } else {
          setTaskDestination('daily');
          if (matchedBoard) {
            setBoardPath(matchedBoard.path);
            const firstLane =
              matchedBoard.lanes.find((l) => !l.shouldMarkItemsComplete) ?? matchedBoard.lanes[0];
            setBoardLane(firstLane?.title ?? '');
          } else {
            setBoardPath('');
            setBoardLane('');
          }
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingBoards(false);
      });
    return () => {
      cancelled = true;
    };
  }, [
    api,
    hostId,
    initialBoardLane,
    initialBoardPath,
    initialTaskDestination,
    selectedVault,
    target,
  ]);

  const selectedBoard = useMemo(
    () => boards.find((b) => b.path === boardPath) ?? null,
    [boards, boardPath],
  );

  const clipRawFolder = useMemo(
    () =>
      vaultConfig
        ? normalizeVaultKnowledgeConfig(vaultConfig.config.knowledge).folders.raw
        : DEFAULT_VAULT_KNOWLEDGE_FOLDERS.raw,
    [vaultConfig],
  );

  const detectedTextUrl = useMemo(
    () => (target === 'daily' || target === 'inbox' ? detectSingleHttpUrl(text) : null),
    [target, text],
  );

  const clipUrlValid = useMemo(() => detectSingleHttpUrl(clipUrl) !== null, [clipUrl]);

  const destinationPreview = useMemo(
    () =>
      resolveCaptureDestinationPreview(
        selectedVault,
        target,
        title,
        new Date(previewNow),
        target === 'task'
          ? {
              taskDestination,
              boardPath,
              boardLane,
              dailyHeading,
            }
          : undefined,
        clipRawFolder,
      ),
    [
      selectedVault,
      target,
      title,
      previewNow,
      taskDestination,
      boardPath,
      boardLane,
      dailyHeading,
      clipRawFolder,
    ],
  );

  const taskLinePreview = useMemo(() => {
    if (target !== 'task' || !text.trim()) return '';
    return formatQuickTaskChecklistLine({
      text,
      due: taskDue || undefined,
      priority: taskPriority || undefined,
    })[0] ?? '';
  }, [target, text, taskDue, taskPriority]);

  const fileBlock = filesBlockSend(pendingFiles);
  const readyIds = readyAttachmentIds(pendingFiles);
  const readyIdsKey = readyIds.join(',');
  // Keep the exact same client `captureId` when retrying an unchanged draft
  // (e.g. after a network timeout or 503 lock wait), and rotate it whenever the
  // user edits the draft content, destination, or attachments.
  const taskFingerprint =
    target === 'task'
      ? `${taskDestination}\0${boardPath}\0${boardLane}\0${dailyHeading.trim()}\0${taskDue}\0${taskPriority}`
      : '';
  const draftFingerprint = `${selectedVault?.id ?? ''}\0${target}\0${target === 'inbox' ? title.trim() : ''}\0${taskFingerprint}\0${text}\0${readyIdsKey}`;
  if (draftFingerprintRef.current !== '' && draftFingerprintRef.current !== draftFingerprint) {
    captureIdRef.current = createCaptureId();
  }
  draftFingerprintRef.current = draftFingerprint;
  const hasContent =
    target === 'clip'
      ? clipUrlValid
      : target === 'task'
        ? text.trim().length > 0
        : text.trim().length > 0 || readyIds.length > 0;
  const destinationBlocked = destinationPreview !== null && !destinationPreview.ok;
  const canSubmit =
    Boolean(selectedVault) &&
    !destinationBlocked &&
    hasContent &&
    (target === 'clip' || fileBlock === null) &&
    !submitting &&
    !isRecording &&
    !isTranscribing &&
    (target === 'clip' || text.length <= LIMITS.maxInputChars);

  const handleVaultChange = (nextVaultId: string): void => {
    setVaultId(nextVaultId);
    saveCapturePref(hostId, { vaultId: nextVaultId, target });
    setClipResult(null);
    setError(null);
  };

  const handleTargetChange = (nextTarget: QuickCaptureMode): void => {
    if (nextTarget !== target) nativeBridge.haptic('selection');
    setTarget(nextTarget);
    saveCapturePref(hostId, { vaultId, target: nextTarget });
    if (nextTarget !== 'clip') {
      setAutoDetectedUrl(null);
      setClipResult(null);
    }
    setError(null);
  };

  const switchToClipWithUrl = (detected: string, fromTarget: QuickCaptureMode): void => {
    revertTargetRef.current = fromTarget === 'clip' ? 'daily' : fromTarget;
    setTarget('clip');
    setClipUrl(detected);
    setAutoDetectedUrl(detected);
    setClipResult(null);
    setText('');
    setError(null);
  };

  const handleRevertAutoClip = (): void => {
    const restoreTarget = revertTargetRef.current === 'clip' ? 'daily' : revertTargetRef.current;
    const restoredUrl = clipUrl.trim() || autoDetectedUrl || '';
    setTarget(restoreTarget);
    if (restoredUrl) setText(restoredUrl);
    setAutoDetectedUrl(null);
    setClipResult(null);
    setError(null);
  };

  const handleBoardChange = (nextPath: string): void => {
    setBoardPath(nextPath);
    const nextBoard = boards.find((b) => b.path === nextPath);
    if (nextBoard) {
      const keepLane = nextBoard.lanes.find(
        (l) => l.title.trim().toLowerCase() === boardLane.trim().toLowerCase(),
      );
      const fallbackLane =
        nextBoard.lanes.find((l) => !l.shouldMarkItemsComplete) ?? nextBoard.lanes[0];
      setBoardLane(keepLane?.title ?? fallbackLane?.title ?? '');
    } else {
      setBoardLane('');
    }
    setError(null);
  };

  const uploadFiles = (files: readonly File[]): void => {
    setError(null);
    for (const file of files) {
      const problem = fileAttachProblem(file, pendingFilesRef.current.length);
      if (problem) {
        setError(problem);
        continue;
      }
      const localId = `cap_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
      const mediaType = file.type || 'application/octet-stream';
      const entry: PendingFile = {
        localId,
        name: file.name || 'attachment',
        size: file.size,
        mediaType,
        state: 'uploading',
      };
      pendingFilesRef.current = [...pendingFilesRef.current, entry];
      setPendingFiles(pendingFilesRef.current);

      if (isInlineImageType(mediaType) && typeof URL.createObjectURL === 'function') {
        try {
          const objectUrl = URL.createObjectURL(file);
          setPreviewUrls((prev) => ({ ...prev, [localId]: objectUrl }));
        } catch {
          /* preview thumbnail is optional */
        }
      }

      const controller = new AbortController();
      uploadControllersRef.current.set(localId, controller);
      const patchEntry = (patch: Partial<PendingFile>): void =>
        setPendingFiles((prev) => prev.map((item) => (item.localId === localId ? { ...item, ...patch } : item)));

      api.uploadAttachment(file, controller.signal).then(
        (res) => {
          if (controller.signal.aborted) return;
          uploadControllersRef.current.delete(localId);
          patchEntry({ state: 'ready', attachmentId: res.attachmentId, name: res.name });
        },
        (err: unknown) => {
          if (controller.signal.aborted) return;
          uploadControllersRef.current.delete(localId);
          onApiError(err);
          const message = err instanceof Error ? err.message : 'Upload failed.';
          patchEntry({ state: 'error', error: message });
          setError(`Could not upload “${entry.name}”: ${message}`);
        },
      );
    }
  };

  const uploadFilesRef = useRef<(files: readonly File[]) => void>(() => {});
  uploadFilesRef.current = uploadFiles;
  const initialFilesStagedRef = useRef(false);
  useEffect(() => {
    if (initialFilesStagedRef.current || !initialFiles || initialFiles.length === 0) return;
    initialFilesStagedRef.current = true;
    uploadFilesRef.current(initialFiles);
  }, [initialFiles]);

  const removeFile = (localId: string): void => {
    uploadControllersRef.current.get(localId)?.abort();
    uploadControllersRef.current.delete(localId);
    setPendingFiles((prev) => prev.filter((f) => f.localId !== localId));
    setPreviewUrls((prev) => {
      const url = prev[localId];
      if (!url) return prev;
      try {
        URL.revokeObjectURL(url);
      } catch {
        /* ignore */
      }
      const next = { ...prev };
      delete next[localId];
      return next;
    });
    setError(null);
  };

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>): void => {
    const files = filesFromDataTransfer(event.clipboardData);
    if (files.length > 0) {
      event.preventDefault();
      uploadFiles(files);
      return;
    }
    if (target !== 'daily' && target !== 'inbox') return;
    const pastedText = event.clipboardData?.getData('text/plain') ?? '';
    const detected = detectSingleHttpUrl(pastedText);
    if (!detected) return;
    const el = event.currentTarget;
    const replacesWholeText =
      text.trim().length === 0 ||
      (el.selectionStart === 0 && el.selectionEnd === text.length);
    if (replacesWholeText) {
      event.preventDefault();
      switchToClipWithUrl(detected, target);
    }
  };

  const handleDragOver = (event: DragEvent<HTMLDivElement>): void => {
    if (submitting || !Array.from(event.dataTransfer.types).includes('Files')) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    if (!dragActive) setDragActive(true);
  };

  const handleDragLeave = (event: DragEvent<HTMLDivElement>): void => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    setDragActive(false);
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>): void => {
    if (submitting) return;
    const files = filesFromDataTransfer(event.dataTransfer);
    setDragActive(false);
    if (files.length === 0) return;
    event.preventDefault();
    uploadFiles(files);
  };

  const handleVoiceRecorded = async (utterance: RecordedUtterance): Promise<void> => {
    setError(null);
    if (!utterance.audioBase64) {
      setError("Didn't catch that — speak while the mic is active.");
      return;
    }
    setIsTranscribing(true);
    try {
      const res = await api.transcribeVoiceStandalone({
        data: utterance.audioBase64,
        durationMs: utterance.durationMs,
      });
      const trimmed = res.text.trim();
      if (!trimmed) {
        setError("Didn't catch that — try again.");
        return;
      }
      setText((prev) => mergeDictatedText(prev, trimmed));
      textareaRef.current?.focus();
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not transcribe that recording.');
    } finally {
      setIsTranscribing(false);
    }
  };

  const handleClipSubmit = async (): Promise<void> => {
    if (!selectedVault || submitting) return;
    const trimmedUrl = clipUrl.trim();
    if (!detectSingleHttpUrl(trimmedUrl)) {
      setError('Enter a valid http:// or https:// URL to clip.');
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      const result = await api.clipUrl(selectedVault.id, {
        url: trimmedUrl,
        sourceTier: clipSourceTier,
        ...(clipNote.trim() ? { note: clipNote.trim() } : {}),
      });
      saveCapturePref(hostId, { vaultId: selectedVault.id, target: 'clip' });
      emitVaultTreeChanged({ hostId, vaultId: selectedVault.id });
      const payload = { vaultId: selectedVault.id, clip: result };
      nativeBridge.haptic('success');
      setClipResult(payload);
      onClipped?.(payload);
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not clip URL.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleOpenClippedNote = (): void => {
    if (!clipResult) return;
    emitVaultNoteOpenIntent({
      hostId,
      vaultId: clipResult.vaultId,
      path: clipResult.clip.path,
      mode: 'permanent',
    });
    onOpenNote?.(clipResult.vaultId, clipResult.clip.path);
    onClose();
  };

  const handleIngestClipInChat = async (): Promise<void> => {
    if (!clipResult || ingesting) return;
    setIngesting(true);
    setError(null);
    try {
      if (onIngestInChat) {
        await onIngestInChat(clipResult.vaultId, clipResult.clip);
      } else {
        const chat = await api.createPlannerChat({ docWorkspaceId: clipResult.vaultId });
        await api.queuePlannerPrompt(chat.id, {
          content: buildClipIngestPrompt(clipResult.clip),
        });
      }
      onClose();
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not start AI Chat for ingestion.');
    } finally {
      setIngesting(false);
    }
  };

  const handleSubmit = async (): Promise<void> => {
    if (target === 'clip') {
      await handleClipSubmit();
      return;
    }
    if (!selectedVault || submitting) return;
    if (destinationPreview && !destinationPreview.ok) {
      setError(destinationPreview.error);
      return;
    }
    if (fileBlock === 'uploading') {
      setError('Still uploading an attachment — wait a moment before capturing.');
      return;
    }
    if (fileBlock === 'error') {
      setError('An attachment failed to upload. Remove or re-attach it before capturing.');
      return;
    }
    if (!hasContent) {
      setError(
        target === 'task'
          ? 'Enter a task description first.'
          : 'Type a note, dictate speech, or attach a photo/file first.',
      );
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      let timeZone: string | undefined;
      try {
        timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
      } catch {
        timeZone = undefined;
      }
      const timezoneOffsetMinutes = -new Date().getTimezoneOffset();
      const result = await api.captureNote(selectedVault.id, {
        captureId: captureIdRef.current,
        target,
        text,
        ...(target === 'inbox' && title.trim() ? { title: title.trim() } : {}),
        ...(target === 'task'
          ? {
              taskDestination,
              ...(taskDestination === 'board' && boardPath ? { boardPath } : {}),
              ...(taskDestination === 'board' && boardLane ? { boardLane } : {}),
              ...(taskDestination === 'daily' && dailyHeading.trim()
                ? { dailyHeading: dailyHeading.trim() }
                : {}),
              ...(taskDue ? { due: taskDue } : {}),
              ...(taskPriority ? { priority: taskPriority } : {}),
            }
          : {}),
        ...(readyIds.length > 0 ? { attachmentIds: readyIds } : {}),
        ...(timeZone ? { timeZone } : {}),
        timezoneOffsetMinutes,
      });
      saveCapturePref(hostId, { vaultId: selectedVault.id, target });
      if (target === 'task') {
        const nextTaskPref = {
          destination: taskDestination,
          ...(boardPath ? { boardPath } : {}),
          ...(boardLane ? { boardLane } : {}),
          ...(dailyHeading.trim() ? { dailyHeading: dailyHeading.trim() } : {}),
        };
        saveVaultQuickTaskPref(hostId, selectedVault.id, nextTaskPref);
        // Remember per-vault Quick Task destination in `.pocketagent-notes/vault.json`
        // (best-effort so a read-only/conflicting vault.json never blocks capture).
        if (vaultConfig && !vaultConfig.readOnly && !vaultConfig.readOnlySections.includes('quickTask')) {
          const patchEntries: Record<string, unknown> = {
            destination: taskDestination,
          };
          if (taskDestination === 'board') {
            if (boardPath) patchEntries.boardPath = boardPath;
            if (boardLane) patchEntries.boardLane = boardLane;
          } else if (dailyHeading.trim()) {
            patchEntries.dailyHeading = dailyHeading.trim();
          }
          void api
            .patchVaultConfig(selectedVault.id, {
              baseVersion: vaultConfig.version,
              patch: { quickTask: patchEntries },
            })
            .catch(() => undefined);
        }
      }
      nativeBridge.haptic('success');
      onCaptured(result);
      onClose();
    } catch (err) {
      onApiError(err);
      setError(err instanceof ApiError ? err.message : 'Could not capture note.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleTextareaKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault();
      if (canSubmit) void handleSubmit();
    }
  };

  const handleClipInputKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault();
      if (canSubmit) void handleSubmit();
    }
  };

  const imagePreviews = pendingFiles.filter((f) => Boolean(previewUrls[f.localId]));

  const sheet = (
    <div
      className="sheet-backdrop"
      role="presentation"
    >
      <div
        className={`sheet notes-capture-sheet${dragActive ? ' drag-active' : ''}`}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        role="dialog"
        aria-modal="true"
        aria-label="Quick capture to Notes"
      >
        <div className="notes-capture-header">
          <div className="notes-capture-title-row">
            <Icon name="compose" size={18} />
            <h2>Quick capture</h2>
          </div>
          <button
            type="button"
            className="round-btn plain"
            onClick={() => {
              if (isRecording) void micRef.current?.cancel();
              onClose();
            }}
            aria-label="Close quick capture"
            disabled={submitting}
          >
            <Icon name="close" size={18} />
          </button>
        </div>

        <div className="notes-capture-controls">
          <label className="notes-capture-vault-field">
            <span className="notes-capture-label">Vault</span>
            <select
              className="notes-capture-vault-select"
              aria-label="Capture vault"
              value={selectedVault?.id ?? ''}
              onChange={(e) => handleVaultChange(e.target.value)}
              disabled={submitting || vaults.length === 0}
            >
              {vaults.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.name}
                </option>
              ))}
            </select>
          </label>

          <div className="mode-tabs notes-capture-target-tabs" role="tablist" aria-label="Capture target">
            <button
              type="button"
              role="tab"
              aria-selected={target === 'daily'}
              className={target === 'daily' ? 'active' : ''}
              onClick={() => handleTargetChange('daily')}
              disabled={submitting}
            >
              Today&apos;s daily note
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={target === 'inbox'}
              className={target === 'inbox' ? 'active' : ''}
              onClick={() => handleTargetChange('inbox')}
              disabled={submitting}
            >
              Inbox
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={target === 'clip'}
              className={target === 'clip' ? 'active' : ''}
              onClick={() => handleTargetChange('clip')}
              disabled={submitting}
            >
              Clip URL → {clipRawFolder}/
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={target === 'task'}
              className={target === 'task' ? 'active' : ''}
              onClick={() => handleTargetChange('task')}
              disabled={submitting}
            >
              Task
            </button>
          </div>

          {target === 'task' && (
            <div className="notes-capture-task-controls">
              <div className="notes-capture-task-dest-row">
                <div className="mode-tabs notes-capture-task-dest-tabs" role="radiogroup" aria-label="Task destination">
                  <button
                    type="button"
                    role="radio"
                    aria-checked={taskDestination === 'board'}
                    className={taskDestination === 'board' ? 'active' : ''}
                    onClick={() => {
                      if (taskDestination !== 'board') nativeBridge.haptic('selection');
                      setTaskDestination('board');
                      if (!boardPath && boards[0]) {
                        handleBoardChange(boards[0].path);
                      }
                      setError(null);
                    }}
                    disabled={submitting}
                  >
                    Kanban board
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={taskDestination === 'daily'}
                    className={taskDestination === 'daily' ? 'active' : ''}
                    onClick={() => {
                      if (taskDestination !== 'daily') nativeBridge.haptic('selection');
                      setTaskDestination('daily');
                      setError(null);
                    }}
                    disabled={submitting}
                  >
                    Daily note
                  </button>
                </div>
              </div>

              {taskDestination === 'board' ? (
                <div className="notes-capture-task-board-row">
                  <label className="notes-capture-field">
                    <span className="notes-capture-label">Board</span>
                    <select
                      className="notes-capture-select"
                      aria-label="Target Kanban board"
                      value={boardPath}
                      onChange={(e) => handleBoardChange(e.target.value)}
                      disabled={submitting || loadingBoards || boards.length === 0}
                    >
                      {boards.length === 0 ? (
                        <option value="">
                          {loadingBoards ? 'Loading boards…' : 'No Kanban boards in vault'}
                        </option>
                      ) : (
                        boards.map((b) => (
                          <option key={b.path} value={b.path}>
                            {b.title} ({b.path})
                          </option>
                        ))
                      )}
                    </select>
                  </label>
                  <label className="notes-capture-field">
                    <span className="notes-capture-label">Lane</span>
                    <select
                      className="notes-capture-select"
                      aria-label="Target Kanban lane"
                      value={boardLane}
                      onChange={(e) => setBoardLane(e.target.value)}
                      disabled={submitting || !selectedBoard || selectedBoard.lanes.length === 0}
                    >
                      {!selectedBoard || selectedBoard.lanes.length === 0 ? (
                        <option value="">No lanes</option>
                      ) : (
                        selectedBoard.lanes.map((lane) => (
                          <option key={`${lane.index}-${lane.title}`} value={lane.title}>
                            {lane.title}
                          </option>
                        ))
                      )}
                    </select>
                  </label>
                </div>
              ) : (
                <label className="notes-capture-field">
                  <span className="notes-capture-label">Heading</span>
                  <input
                    type="text"
                    className="notes-capture-title-input"
                    value={dailyHeading}
                    onChange={(e) => setDailyHeading(e.target.value)}
                    placeholder={DEFAULT_QUICK_TASK_DAILY_HEADING}
                    aria-label="Daily note task heading"
                    maxLength={200}
                    disabled={submitting}
                  />
                </label>
              )}

              <div className="notes-capture-task-meta-row">
                <label className="notes-capture-field">
                  <span className="notes-capture-label">Due date</span>
                  <input
                    type="date"
                    className="notes-capture-select"
                    aria-label="Task due date (optional)"
                    value={taskDue}
                    onChange={(e) => setTaskDue(e.target.value)}
                    disabled={submitting}
                  />
                </label>
                <label className="notes-capture-field">
                  <span className="notes-capture-label">Priority</span>
                  <select
                    className="notes-capture-select"
                    aria-label="Task priority (optional)"
                    value={taskPriority}
                    onChange={(e) => setTaskPriority(e.target.value as TaskPriority | '')}
                    disabled={submitting}
                  >
                    <option value="">None</option>
                    <option value="highest">Highest</option>
                    <option value="high">High</option>
                    <option value="medium">Medium</option>
                    <option value="low">Low</option>
                    <option value="lowest">Lowest</option>
                  </select>
                </label>
              </div>
            </div>
          )}

          {destinationPreview && destinationPreview.ok && (
            <div className="notes-capture-dest" title={destinationPreview.path}>
              <Icon name={target === 'clip' ? 'globe' : 'file'} size={13} />
              <span className="notes-capture-dest-path">
                {target === 'daily'
                  ? `Append to ${destinationPreview.path}`
                  : target === 'task'
                    ? `Add task to ${destinationPreview.path}`
                    : target === 'clip'
                      ? `Clip clean Markdown into ${destinationPreview.path}`
                      : `New note: ${destinationPreview.path}`}
              </span>
            </div>
          )}
          {destinationPreview && !destinationPreview.ok && (
            <div
              className="notes-capture-dest notes-capture-dest-error"
              role="status"
              title={destinationPreview.error}
            >
              <Icon name="info" size={13} />
              <span className="notes-capture-dest-error-text">{destinationPreview.error}</span>
            </div>
          )}
        </div>

        {target === 'clip' ? (
          clipResult ? (
            <div className="notes-capture-clip-result">
              <div
                className={`notes-capture-clip-toast${clipResult.clip.deduplicated ? ' is-dedup' : ' is-created'}`}
                role="status"
                aria-live="polite"
              >
                <Icon name={clipResult.clip.deduplicated ? 'info' : 'check'} size={16} />
                <div className="notes-capture-clip-toast-body">
                  <div className="notes-capture-clip-toast-heading">
                    {clipResult.clip.deduplicated
                      ? 'Already clipped — deduplicated to existing note'
                      : 'Clipped URL to vault'}
                  </div>
                  <div className="notes-capture-clip-toast-title">{clipResult.clip.title}</div>
                  <div className="notes-capture-clip-toast-meta">
                    <span className="notes-capture-clip-toast-path">{clipResult.clip.path}</span>
                    <span className="notes-capture-clip-badge">
                      {formatClipExtractorLabel(clipResult.clip.extractor)}
                    </span>
                    <span className="notes-capture-clip-badge">
                      {clipResult.clip.wordCount.toLocaleString()} words
                    </span>
                  </div>
                </div>
              </div>

              {error && (
                <div className="error-box notes-capture-error" role="alert">
                  {error}
                </div>
              )}

              <div className="notes-capture-clip-result-actions">
                <button
                  type="button"
                  className="primary"
                  onClick={handleOpenClippedNote}
                  disabled={ingesting}
                >
                  Open note
                </button>
                <button
                  type="button"
                  className="planner-btn"
                  onClick={() => void handleIngestClipInChat()}
                  disabled={ingesting}
                >
                  {ingesting ? 'Opening AI Chat…' : 'Ingest in AI Chat'}
                </button>
                <button
                  type="button"
                  className="planner-btn"
                  onClick={() => {
                    setClipResult(null);
                    setClipUrl('');
                    setClipNote('');
                    setAutoDetectedUrl(null);
                    setError(null);
                  }}
                  disabled={ingesting}
                >
                  Clip another
                </button>
                <span className="spacer" />
                <button
                  type="button"
                  className="planner-btn"
                  onClick={onClose}
                  disabled={ingesting}
                >
                  Done
                </button>
              </div>
            </div>
          ) : (
            <div className="notes-capture-clip-controls">
              {autoDetectedUrl && (
                <div className="notes-capture-url-pill" role="status">
                  <span className="notes-capture-url-pill-btn">
                    <Icon name="link" size={13} />
                    <span>Clip URL detected</span>
                  </span>
                  <button
                    type="button"
                    className="notes-capture-url-pill-revert"
                    onClick={handleRevertAutoClip}
                    disabled={submitting}
                  >
                    Keep as plain note
                  </button>
                </div>
              )}

              <input
                type="url"
                className="notes-capture-title-input"
                value={clipUrl}
                onChange={(e) => {
                  setClipUrl(e.target.value);
                  setError(null);
                }}
                onKeyDown={handleClipInputKeyDown}
                placeholder="https://arxiv.org/abs/... or engineering blog URL"
                aria-label="URL to clip"
                maxLength={2048}
                autoFocus
                disabled={submitting}
              />

              <div className="notes-capture-clip-authority-row">
                <span className="notes-capture-label">Authority</span>
                <div
                  className="mode-tabs notes-capture-clip-authority-tabs"
                  role="radiogroup"
                  aria-label="Source authority"
                >
                  <button
                    type="button"
                    role="radio"
                    aria-checked={clipSourceTier === 'primary'}
                    className={clipSourceTier === 'primary' ? 'active' : ''}
                    onClick={() => {
                      if (clipSourceTier !== 'primary') nativeBridge.haptic('selection');
                      setClipSourceTier('primary');
                    }}
                    disabled={submitting}
                  >
                    Primary
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={clipSourceTier === 'commentary'}
                    className={clipSourceTier === 'commentary' ? 'active' : ''}
                    onClick={() => {
                      if (clipSourceTier !== 'commentary') nativeBridge.haptic('selection');
                      setClipSourceTier('commentary');
                    }}
                    disabled={submitting}
                  >
                    Commentary
                  </button>
                </div>
              </div>

              <input
                type="text"
                className="notes-capture-title-input"
                value={clipNote}
                onChange={(e) => setClipNote(e.target.value)}
                onKeyDown={handleClipInputKeyDown}
                placeholder="Why I saved this (optional)"
                aria-label="Why I saved this (optional)"
                maxLength={2000}
                disabled={submitting}
              />
            </div>
          )
        ) : (
          <>
            {target === 'inbox' && (
              <input
                type="text"
                className="notes-capture-title-input"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="Title (optional — defaults to timestamp)"
                aria-label="Inbox note title (optional)"
                maxLength={120}
                disabled={submitting}
              />
            )}

            {detectedTextUrl && (
              <div className="notes-capture-url-pill" role="status">
                <button
                  type="button"
                  className="notes-capture-url-pill-btn"
                  onClick={() => switchToClipWithUrl(detectedTextUrl, target)}
                  disabled={submitting}
                >
                  <Icon name="link" size={13} />
                  <span>Clip URL detected — clip to {clipRawFolder}/</span>
                </button>
              </div>
            )}

            <textarea
              ref={textareaRef}
              className="notes-capture-textarea"
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={handleTextareaKeyDown}
              onPaste={handlePaste}
              placeholder={
                target === 'daily'
                  ? "Capture a thought for today's daily note…"
                  : target === 'task'
                    ? 'What needs to get done?'
                    : 'Capture a new note into inbox…'
              }
              aria-label={target === 'task' ? 'Quick task text' : 'Quick capture note text'}
              rows={target === 'task' ? 3 : 5}
              autoFocus
              disabled={submitting}
            />

            {taskLinePreview && (
              <div className="notes-capture-task-preview" title="Markdown checklist line to be written">
                <code>{taskLinePreview}</code>
              </div>
            )}

            {imagePreviews.length > 0 && (
              <div className="notes-capture-thumbs" aria-label="Attached photo previews">
                {imagePreviews.map((item) => (
                  <div key={item.localId} className="notes-capture-thumb">
                    <img src={previewUrls[item.localId]} alt={item.name} />
                    <button
                      type="button"
                      className="notes-capture-thumb-remove"
                      onClick={() => removeFile(item.localId)}
                      aria-label={`Remove ${item.name}`}
                      disabled={submitting}
                    >
                      <Icon name="close" size={12} />
                    </button>
                  </div>
                ))}
              </div>
            )}

            {pendingFiles.length > 0 && (
              <PendingFileChips files={pendingFiles} onRemove={removeFile} />
            )}

            {isRecording && (
              <div className="notes-capture-voice-bar" role="status" aria-live="polite">
                <button
                  type="button"
                  className={`voice-discard-btn${overDiscard ? ' active' : ''}`}
                  onClick={() => void micRef.current?.cancel()}
                  aria-label="Discard voice recording"
                  title="Discard recording"
                >
                  <Icon name="trash" size={15} />
                </button>
                <span className="notes-capture-voice-timer">{formatElapsed(recordSeconds)}</span>
                <span className="notes-capture-voice-wave" aria-hidden="true">
                  {CAPTURE_WAVE_BARS.map((profile, idx) => {
                    const height = Math.max(4, Math.round(4 + profile * Math.min(1, recordLevel * 3.5) * 16));
                    return <span key={idx} style={{ height: `${height}px` }} />;
                  })}
                </span>
                <span className="notes-capture-voice-hint">
                  {overDiscard ? 'Release to discard' : 'Tap mic to finish'}
                </span>
              </div>
            )}

            {isTranscribing && (
              <div className="notes-capture-status" role="status" aria-live="polite">
                Transcribing voice note…
              </div>
            )}
          </>
        )}

        {!clipResult && error && (
          <div className="error-box notes-capture-error" role="alert">
            {error}
          </div>
        )}

        {!clipResult && (
          <div className="notes-capture-footer">
            <div className="notes-capture-tools">
              {target !== 'clip' && (
                <AttachButton
                  anyFile
                  onFiles={uploadFiles}
                  disabled={submitting || isRecording || isTranscribing || nativeInkOpen || scanningDocument}
                />
              )}
              {target !== 'clip' && nativeBridge.capabilities.documentScanner && (
                <button
                  type="button"
                  className="attach-btn"
                  data-testid="notes-capture-scan-document"
                  aria-label="Scan Document"
                  title="Scan Document"
                  disabled={submitting || isRecording || isTranscribing || nativeInkOpen || scanningDocument || scanningLiveText}
                  onClick={() => {
                    if (scanningDocument) return;
                    setScanningDocument(true);
                    void nativeBridge
                      .openDocumentScanner({ outputFormat: 'pdf' })
                      .then((result) => {
                        if (result.status !== 'done') {
                          const msg = describeDocumentScanError(result);
                          if (msg) setError(msg);
                          return;
                        }
                        const files = documentScanResultToFiles(result);
                        if (files.length === 0) {
                          setError('Could not read scanned document.');
                          return;
                        }
                        uploadFiles(files);
                      })
                      .finally(() => setScanningDocument(false));
                  }}
                >
                  <Icon name="scan" size={16} />
                </button>
              )}
              {nativeBridge.capabilities.liveTextScanner && (
                <button
                  type="button"
                  className="attach-btn"
                  data-testid="notes-capture-live-text"
                  aria-label="Scan Live Text"
                  title="Scan Live Text"
                  disabled={submitting || isRecording || isTranscribing || nativeInkOpen || scanningDocument || scanningLiveText}
                  onClick={() => {
                    if (scanningLiveText) return;
                    setScanningLiveText(true);
                    void nativeBridge
                      .openLiveTextScanner({ mode: 'all' })
                      .then((result) => {
                        if (result.status !== 'done') {
                          const msg = describeLiveTextScanError(result);
                          if (msg) setError(msg);
                          return;
                        }
                        const extracted = extractLiveTextScanText(result);
                        if (!extracted) return;
                        setError(null);
                        if (target === 'clip') {
                          const singleUrl = detectSingleHttpUrl(extracted);
                          if (singleUrl) {
                            setClipUrl(singleUrl);
                          } else {
                            setClipNote((prev) => mergeLiveTextIntoDraft(prev, extracted));
                          }
                        } else {
                          setText((prev) => mergeLiveTextIntoDraft(prev, extracted));
                          textareaRef.current?.focus();
                        }
                        nativeBridge.haptic('success');
                      })
                      .finally(() => setScanningLiveText(false));
                  }}
                >
                  <Icon name="live-text" size={16} />
                </button>
              )}
              {target !== 'clip' && nativeBridge.capabilities.pencilKit && (
                <button
                  type="button"
                  className="attach-btn"
                  data-testid="notes-capture-native-ink"
                  aria-label={
                    nativeBridge.platform === 'android' || nativeBridge.platform === 'android-tablet'
                      ? 'Sketch with native Jetpack Ink'
                      : 'Sketch with native PencilKit'
                  }
                  title={
                    nativeBridge.platform === 'android' || nativeBridge.platform === 'android-tablet'
                      ? 'Sketch with native Jetpack Ink (experimental)'
                      : 'Sketch with native PencilKit (experimental)'
                  }
                  disabled={submitting || isRecording || isTranscribing || nativeInkOpen || scanningDocument}
                  onClick={() => {
                    if (nativeInkOpen) return;
                    setNativeInkOpen(true);
                    void nativeBridge
                      .openNativeInkSheet({
                        title: 'Quick Sketch',
                        includeVectorStrokes: false,
                        background: 'white',
                      })
                      .then((result) => {
                        if (result.status !== 'done') return;
                        const file = nativeInkResultToPngFile(
                          result,
                          formatNativeInkFilename('sketch', result.createdAt),
                        );
                        if (file) {
                          uploadFiles([file]);
                        }
                      })
                      .finally(() => setNativeInkOpen(false));
                  }}
                >
                  <Icon name="pen-tool" size={16} />
                </button>
              )}
              {target !== 'clip' && voiceEnabled && (
                <div className="notes-capture-mic-wrap">
                  <MicButton
                    ref={micRef}
                    onRecorded={(u) => void handleVoiceRecorded(u)}
                    onError={(msg) => setError(msg)}
                    onRecordingChange={setIsRecording}
                    onLevel={setRecordLevel}
                    onOverDiscardChange={setOverDiscard}
                    disabled={submitting || isTranscribing}
                    deviceId={selectedMicId || undefined}
                    onContextMenu={(e) => {
                      if (micDevices.length <= 1) return;
                      e.preventDefault();
                      void refreshMics();
                      setMicPickerOpen((v) => !v);
                    }}
                  />
                  {micPickerOpen && (
                    <MicPicker
                      devices={micDevices}
                      selectedDeviceId={selectedMicId}
                      onSelect={(id) => {
                        selectMic(id);
                        setMicPickerOpen(false);
                      }}
                      onClose={() => setMicPickerOpen(false)}
                    />
                  )}
                </div>
              )}
            </div>

            <div className="notes-capture-actions">
              <button
                type="button"
                className="planner-btn"
                onClick={() => {
                  if (isRecording) void micRef.current?.cancel();
                  onClose();
                }}
                disabled={submitting}
              >
                Cancel
              </button>
              <button
                type="button"
                className="primary notes-capture-submit"
                onClick={() => void handleSubmit()}
                disabled={!canSubmit}
              >
                {target === 'clip'
                  ? submitting
                    ? 'Clipping…'
                    : 'Clip URL'
                  : submitting
                    ? 'Capturing…'
                    : 'Capture'}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );

  return typeof document !== 'undefined' && document.body
    ? createPortal(sheet, document.body)
    : sheet;
}
