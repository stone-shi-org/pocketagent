import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type RefObject,
} from 'react';
import type { ApiClient } from '../api/client.js';
import type { HostEndpoint } from '../api/host.js';
import { unlockAudioContext } from '../audio/audio-context.js';
import { useAudioInputDevices } from '../audio/devices.js';
import {
  NoteDictationController,
  resolveNoteDictationConfig,
  transportLabelForMode,
  type NoteDictationOptions,
  type NoteDictationStatus,
  type NoteDictationTransportLabel,
  type ResolvedNoteDictationConfig,
} from '../audio/note-dictation.js';
import {
  voiceOwners,
  type VoiceOwnerHandle,
  type VoiceOwnershipRegistry,
} from '../audio/voice-owner.js';
import type { CodeMirrorNoteEditorHandle } from '../components/CodeMirrorNoteEditor.js';
import type { NoteToolbarDictationProps } from '../components/NoteContentToolbar.js';
import { mergeDictatedText } from './capture-pref.js';
import type { OutlineHeading } from './outline.js';

/**
 * PA-318 (Epic PA-315 Phase 2): Lifecycle coordinator & React hook wiring
 * `NoteDictationController`, `CodeMirrorNoteEditor` (`cm-dictation.ts`),
 * `NoteContentToolbar`, and `voice-owner.ts` inside `NotesVaultPage`.
 */

export interface ReadModeDictationTarget {
  /** Character offset in LF-normalized document coordinates (matches CM6 `doc` offsets). */
  offset: number;
  /** 1-based line number containing `offset` for smooth scroll restoration. */
  lineNumber: number;
}

function lineNumberAtNormalizedOffset(normalized: string, offset: number): number {
  let line = 1;
  const limit = Math.max(0, Math.min(offset, normalized.length));
  for (let i = 0; i < limit; i++) {
    if (normalized.charCodeAt(i) === 10) line++;
  }
  return line;
}

/**
 * Computes the insertion offset when clicking **Dictate** from Read mode:
 * - If `activeHeadingId` matches an outline heading, targets the end of that
 *   heading's section (right before the next heading, trimming trailing blank
 *   lines so dictation lands cleanly under the active heading).
 * - Otherwise targets the end of the note.
 */
export function resolveReadModeDictationAnchor(
  content: string,
  headings: readonly OutlineHeading[],
  activeHeadingId: string | null,
): ReadModeDictationTarget {
  const normalized = content.replace(/\r\n?/g, '\n');
  if (normalized.length === 0) {
    return { offset: 0, lineNumber: 1 };
  }

  if (activeHeadingId && headings.length > 0) {
    const idx = headings.findIndex((h) => h.id === activeHeadingId);
    if (idx >= 0) {
      const heading = headings[idx]!;
      const nextHeading = headings[idx + 1];
      if (!nextHeading) {
        return {
          offset: normalized.length,
          lineNumber: lineNumberAtNormalizedOffset(normalized, normalized.length),
        };
      }

      // Locate `nextHeading.lineNumber` in LF-normalized text so CRLF notes map cleanly.
      let line = 1;
      let nextHeadingStart = normalized.length;
      let currentHeadingLineEnd = normalized.length;
      for (let i = 0; i < normalized.length; i++) {
        if (line === heading.lineNumber && normalized.charCodeAt(i) === 10) {
          currentHeadingLineEnd = i;
        }
        if (normalized.charCodeAt(i) === 10) {
          line++;
          if (line === nextHeading.lineNumber) {
            nextHeadingStart = i + 1;
            break;
          }
        }
      }

      // Trim trailing blank lines before the next heading so new speech lands
      // at the end of the active heading's prose rather than glued to the next heading.
      let sectionEnd = nextHeadingStart;
      while (sectionEnd > currentHeadingLineEnd && normalized.charCodeAt(sectionEnd - 1) === 10) {
        sectionEnd--;
      }
      const offset = Math.max(currentHeadingLineEnd, Math.min(sectionEnd, normalized.length));
      return {
        offset,
        lineNumber: lineNumberAtNormalizedOffset(normalized, offset),
      };
    }
  }

  return {
    offset: normalized.length,
    lineNumber: lineNumberAtNormalizedOffset(normalized, normalized.length),
  };
}

export interface NoteDictationControllerLike {
  readonly mode: ResolvedNoteDictationConfig['mode'];
  start(): Promise<void>;
  stop(): Promise<void>;
}

export interface NoteDictationUiSnapshot {
  active: boolean;
  status: NoteDictationStatus;
  level: number;
  activeModelLabel: string;
  activeTransportLabel: NoteDictationTransportLabel;
  warning: string | null;
  error: string | null;
}

export interface NoteDictationHostContext {
  endpoint: HostEndpoint;
  vaultId: string;
  notePath: string | null;
  noteName: string;
  isEditable: boolean;
  isDesktop: boolean;
  mode: 'read' | 'live' | 'source';
  isSplitActive: boolean;
  config: ResolvedNoteDictationConfig;
  language: string;
  selectedMicId: string;
  getDraft: () => string;
  outlineHeadings: readonly OutlineHeading[];
  activeHeadingId: string | null;
  getEditor: () => Pick<
    CodeMirrorNoteEditorHandle,
    | 'startDictation'
    | 'stopDictation'
    | 'appendDictationDelta'
    | 'appendDictationCommit'
    | 'setDictationPartial'
    | 'getDictationContextTail'
  > | null;
  getTextarea: () => Pick<HTMLTextAreaElement, 'selectionEnd'> | null;
  transcribeBatch: NonNullable<NoteDictationOptions['transcribeBatch']>;
  onDraftChange: (nextContent: string) => void;
  onSwitchToLiveMode: (target: ReadModeDictationTarget) => void;
}

export interface NoteDictationSessionManagerOptions {
  getContext: () => NoteDictationHostContext;
  onUiChange: (snapshot: NoteDictationUiSnapshot) => void;
  createController?: (opts: NoteDictationOptions) => NoteDictationControllerLike;
  voiceRegistry?: VoiceOwnershipRegistry;
  unlockAudio?: () => Promise<boolean>;
}

/**
 * Pure, DOM-free lifecycle coordinator backing `useNoteDictation`.
 * Owns the active `NoteDictationController`, exclusive `voice-owner.ts`
 * registration, Read -> Live deferred start, note-switch guard, and clean
 * final-flush teardown so every lifecycle invariant is directly unit-testable.
 */
export class NoteDictationSessionManager {
  private controller: NoteDictationControllerLike | null = null;
  private voiceOwner: VoiceOwnerHandle | null = null;
  private sessionSeq = 0;
  private pendingStart: { notePath: string; anchor: number } | null = null;
  private textareaAnchor = 0;
  private disposed = false;
  private ui: NoteDictationUiSnapshot = {
    active: false,
    status: 'stopped',
    level: 0,
    activeModelLabel: '',
    activeTransportLabel: 'VAD',
    warning: null,
    error: null,
  };

  private readonly voiceRegistry: VoiceOwnershipRegistry;
  private readonly unlockAudio: () => Promise<boolean>;

  constructor(private readonly opts: NoteDictationSessionManagerOptions) {
    this.voiceRegistry = opts.voiceRegistry ?? voiceOwners;
    this.unlockAudio = opts.unlockAudio ?? unlockAudioContext;
  }

  getSnapshot(): NoteDictationUiSnapshot {
    return this.ui;
  }

  isActive(): boolean {
    return this.controller !== null || this.pendingStart !== null;
  }

  private updateUi(patch: Partial<NoteDictationUiSnapshot>): void {
    const next: NoteDictationUiSnapshot = { ...this.ui, ...patch };
    if (
      next.active === this.ui.active &&
      next.status === this.ui.status &&
      next.level === this.ui.level &&
      next.activeModelLabel === this.ui.activeModelLabel &&
      next.activeTransportLabel === this.ui.activeTransportLabel &&
      next.warning === this.ui.warning &&
      next.error === this.ui.error
    ) {
      return;
    }
    this.ui = next;
    if (!this.disposed) {
      this.opts.onUiChange(next);
    }
  }

  private releaseVoiceOwnership(): void {
    const handle = this.voiceOwner;
    if (!handle) return;
    this.voiceOwner = null;
    handle.release();
  }

  dismissNotice(): void {
    this.updateUi({ warning: null, error: null });
  }

  toggle(): void {
    const cur = this.opts.getContext();
    if (!cur.config.available || !cur.isEditable || !cur.notePath) return;
    if (this.controller || this.pendingStart) {
      void this.stop();
      return;
    }

    // Unlock shared AudioContext synchronously inside the click gesture (iOS/WebKit).
    void this.unlockAudio();

    if (cur.mode === 'read' && !cur.isSplitActive) {
      const target = resolveReadModeDictationAnchor(
        cur.getDraft(),
        cur.outlineHeadings,
        cur.activeHeadingId,
      );
      this.pendingStart = { notePath: cur.notePath, anchor: target.offset };
      cur.onSwitchToLiveMode(target);
      return;
    }

    void this.startNow();
  }

  notifyEditorReady(mountedNotePath: string): void {
    const pending = this.pendingStart;
    if (!pending || pending.notePath !== mountedNotePath) return;
    this.pendingStart = null;
    void this.startNow(pending.anchor);
  }

  flushPendingStartIfEditorMounted(): void {
    const cur = this.opts.getContext();
    const pending = this.pendingStart;
    if (!pending || pending.notePath !== cur.notePath) return;
    const inEditMode = cur.isSplitActive || cur.mode !== 'read';
    if (!inEditMode) return;
    if (cur.isDesktop && !cur.getEditor()) return;
    this.pendingStart = null;
    void this.startNow(pending.anchor);
  }

  async restartWithDevice(deviceId: string): Promise<void> {
    if (!this.controller) return;
    await this.stop();
    if (!this.disposed) {
      await this.startNow(undefined, deviceId);
    }
  }

  async stop(): Promise<void> {
    this.pendingStart = null;
    const controller = this.controller;
    if (!controller) {
      this.releaseVoiceOwnership();
      this.opts.getContext().getEditor()?.stopDictation();
      this.updateUi({ active: false, status: 'stopped', level: 0 });
      return;
    }

    this.updateUi({ status: 'stopping' });
    try {
      await controller.stop();
    } finally {
      if (this.controller === controller) {
        this.controller = null;
      }
      this.opts.getContext().getEditor()?.stopDictation();
      this.releaseVoiceOwnership();
      this.updateUi({ active: false, status: 'stopped', level: 0 });
    }
  }

  /** Called when the active note path or vault changes (stops active capture & clears notices). */
  onNoteOrVaultChanged(): void {
    this.pendingStart = null;
    if (this.controller) {
      void this.stop();
    } else {
      this.releaseVoiceOwnership();
    }
    this.updateUi({ warning: null, error: null });
  }

  /** Clean teardown on unmount or pagehide. */
  dispose(): void {
    this.disposed = true;
    this.pendingStart = null;
    if (this.controller) {
      void this.stop();
    } else {
      this.releaseVoiceOwnership();
    }
  }

  private insertIntoPlainTextarea(kind: 'delta' | 'commit', text: string): void {
    const cur = this.opts.getContext();
    const draft = cur.getDraft();
    const anchor = Math.max(0, Math.min(this.textareaAnchor, draft.length));
    const before = draft.slice(0, anchor);
    const after = draft.slice(anchor);
    const insert =
      kind === 'delta'
        ? text
        : (() => {
            const prevChar = before.length > 0 ? before[before.length - 1]! : '';
            return mergeDictatedText(prevChar, text).slice(prevChar.length);
          })();
    if (!insert) return;
    const next = `${before}${insert}${after}`;
    this.textareaAnchor = anchor + insert.length;
    cur.onDraftChange(next);
  }

  async startNow(explicitAnchor?: number, deviceOverride?: string): Promise<void> {
    if (this.disposed) return;
    const cur = this.opts.getContext();
    if (!cur.config.available || !cur.isEditable || !cur.notePath) return;
    if (this.controller) return;

    const startedNotePath = cur.notePath;
    const startedVaultId = cur.vaultId;
    const sessionSeq = ++this.sessionSeq;

    const editor = cur.getEditor();
    if (cur.isDesktop && editor) {
      editor.startDictation(explicitAnchor);
    } else {
      const ta = cur.getTextarea();
      const draftLen = cur.getDraft().length;
      const fallbackAnchor = explicitAnchor ?? ta?.selectionEnd ?? draftLen;
      this.textareaAnchor = Math.max(0, Math.min(fallbackAnchor, draftLen));
    }

    // Claim exclusive mic ownership so any active AgentPane / VaultChatPanel
    // live-listen session yields/pauses immediately (and vice versa).
    this.releaseVoiceOwnership();
    const ownerKey = `note-dictation:${cur.endpoint.id}:${startedVaultId}`;
    const ownerHandle = this.voiceRegistry.register(
      ownerKey,
      { active: true, embedded: false, exclusive: true },
      () => {
        if (this.voiceOwner !== ownerHandle) return;
        if (!ownerHandle.ownsVoice()) {
          void this.stop();
        }
      },
    );
    this.voiceOwner = ownerHandle;

    this.updateUi({
      warning: null,
      error: null,
      active: true,
      status: 'connecting',
      level: 0,
      activeModelLabel: cur.config.modelLabel,
      activeTransportLabel: cur.config.transportLabel,
    });

    const isCurrentSession = (): boolean => {
      if (this.disposed || this.sessionSeq !== sessionSeq) return false;
      const latest = this.opts.getContext();
      return latest.notePath === startedNotePath && latest.vaultId === startedVaultId;
    };

    const controllerOpts: NoteDictationOptions = {
      mode: cur.config.mode,
      endpoint: cur.endpoint,
      ...(cur.config.modelRowId ? { modelId: cur.config.modelRowId } : {}),
      ...(cur.config.multilingual ? { language: cur.language } : {}),
      ...(deviceOverride !== undefined
        ? { deviceId: deviceOverride }
        : cur.selectedMicId
          ? { deviceId: cur.selectedMicId }
          : {}),
      transcribeBatch: (audio, batchOpts) =>
        this.opts.getContext().transcribeBatch(audio, batchOpts),
      noteTitle: cur.noteName,
      getContextTail: () => {
        const latest = this.opts.getContext();
        const activeEditor = latest.getEditor();
        if (latest.isDesktop && activeEditor) {
          return activeEditor.getDictationContextTail(200);
        }
        const draft = latest.getDraft();
        const end = Math.max(0, Math.min(this.textareaAnchor, draft.length));
        return draft.slice(Math.max(0, end - 200), end);
      },
      onInfo: (info) => {
        if (!isCurrentSession()) return;
        this.updateUi({
          activeTransportLabel: transportLabelForMode(info.mode),
          ...(info.model && info.model.trim().length > 0 && !cur.config.modelLabel
            ? { activeModelLabel: info.model.trim() }
            : {}),
        });
      },
      onDelta: (text) => {
        if (!isCurrentSession()) return;
        const latest = this.opts.getContext();
        const activeEditor = latest.getEditor();
        if (latest.isDesktop && activeEditor) {
          activeEditor.appendDictationDelta(text);
        } else {
          this.insertIntoPlainTextarea('delta', text);
        }
      },
      onPartial: (text) => {
        if (!isCurrentSession()) return;
        const latest = this.opts.getContext();
        const activeEditor = latest.getEditor();
        if (latest.isDesktop && activeEditor) {
          activeEditor.setDictationPartial(text);
        }
      },
      onCommit: (text) => {
        if (!isCurrentSession()) return;
        const latest = this.opts.getContext();
        const activeEditor = latest.getEditor();
        if (latest.isDesktop && activeEditor) {
          activeEditor.appendDictationCommit(text);
        } else {
          this.insertIntoPlainTextarea('commit', text);
        }
      },
      onStatus: (nextStatus) => {
        if (!isCurrentSession()) return;
        this.updateUi({ status: nextStatus });
      },
      onLevel: (nextLevel) => {
        if (!isCurrentSession()) return;
        this.updateUi({ level: nextLevel });
      },
      onWarning: (message) => {
        if (!isCurrentSession()) return;
        this.updateUi({ warning: message });
      },
      onError: (message) => {
        if (this.disposed || this.sessionSeq !== sessionSeq) return;
        this.updateUi({ error: message });
      },
      onEnded: () => {
        if (this.controller === controller) {
          this.controller = null;
        }
        const latest = this.opts.getContext();
        if (latest.notePath === startedNotePath) {
          latest.getEditor()?.stopDictation();
        }
        if (this.voiceOwner === ownerHandle) {
          this.releaseVoiceOwnership();
        }
        if (!this.disposed && this.sessionSeq === sessionSeq) {
          this.updateUi({ active: false, status: 'stopped', level: 0 });
        }
      },
    };

    const controller = this.opts.createController
      ? this.opts.createController(controllerOpts)
      : new NoteDictationController(controllerOpts);
    this.controller = controller;

    try {
      await controller.start();
    } catch (err) {
      if (this.controller === controller) {
        this.controller = null;
      }
      this.opts.getContext().getEditor()?.stopDictation();
      if (this.voiceOwner === ownerHandle) {
        this.releaseVoiceOwnership();
      }
      if (!this.disposed && this.sessionSeq === sessionSeq) {
        this.updateUi({
          active: false,
          status: 'stopped',
          level: 0,
          error: err instanceof Error ? err.message : 'Could not start dictation.',
        });
      }
    }
  }
}

export interface UseNoteDictationParams {
  api: ApiClient;
  endpoint: HostEndpoint;
  vaultId: string;
  notePath: string | null;
  noteName: string;
  isEditable: boolean;
  isDesktop: boolean;
  mode: 'read' | 'live' | 'source';
  isSplitActive: boolean;
  draftRef: MutableRefObject<string>;
  outlineHeadings: readonly OutlineHeading[];
  activeHeadingId: string | null;
  cmEditorRef: RefObject<CodeMirrorNoteEditorHandle | null>;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  onDraftChange: (nextContent: string) => void;
  onSwitchToLiveMode: (target: ReadModeDictationTarget) => void;
  createController?: (opts: NoteDictationOptions) => NoteDictationControllerLike;
  voiceRegistry?: VoiceOwnershipRegistry;
}

export interface UseNoteDictationResult {
  toolbarProps: NoteToolbarDictationProps;
  active: boolean;
  /** Cleanly stops dictation (with final flush). Safe to call when idle. */
  stopDictation: () => Promise<void>;
  /** Called by `CodeMirrorNoteEditor` when its view finishes mounting for `notePath`. */
  notifyEditorReady: (mountedNotePath: string) => void;
}

const UNAVAILABLE_CONFIG: ResolvedNoteDictationConfig = {
  available: false,
  modelRowId: null,
  modelLabel: '',
  upstreamModelId: null,
  mode: 'batch',
  transportLabel: 'VAD',
  multilingual: false,
  hasPunctuation: null,
  defaultLanguage: '',
};

export function useNoteDictation(params: UseNoteDictationParams): UseNoteDictationResult {
  const {
    api,
    endpoint,
    vaultId,
    notePath,
    noteName,
    isEditable,
    isDesktop,
    mode,
    isSplitActive,
    draftRef,
    outlineHeadings,
    activeHeadingId,
    cmEditorRef,
    textareaRef,
    onDraftChange,
    onSwitchToLiveMode,
    createController,
    voiceRegistry = voiceOwners,
  } = params;

  const [config, setConfig] = useState<ResolvedNoteDictationConfig>(UNAVAILABLE_CONFIG);
  const [language, setLanguage] = useState('');
  const [ui, setUi] = useState<NoteDictationUiSnapshot>({
    active: false,
    status: 'stopped',
    level: 0,
    activeModelLabel: '',
    activeTransportLabel: 'VAD',
    warning: null,
    error: null,
  });

  const {
    devices: micDevices,
    selectedDeviceId: selectedMicId,
    selectDevice: selectMic,
    refresh: refreshMics,
  } = useAudioInputDevices();

  const contextRef = useRef<NoteDictationHostContext>({
    endpoint,
    vaultId,
    notePath,
    noteName,
    isEditable,
    isDesktop,
    mode,
    isSplitActive,
    config,
    language,
    selectedMicId,
    getDraft: () => draftRef.current,
    outlineHeadings,
    activeHeadingId,
    getEditor: () => cmEditorRef.current,
    getTextarea: () => textareaRef.current,
    transcribeBatch: (audio, opts) => api.transcribeVoiceStandalone(audio, opts),
    onDraftChange,
    onSwitchToLiveMode,
  });
  contextRef.current = {
    endpoint,
    vaultId,
    notePath,
    noteName,
    isEditable,
    isDesktop,
    mode,
    isSplitActive,
    config,
    language,
    selectedMicId,
    getDraft: () => draftRef.current,
    outlineHeadings,
    activeHeadingId,
    getEditor: () => cmEditorRef.current,
    getTextarea: () => textareaRef.current,
    transcribeBatch: (audio, opts) => api.transcribeVoiceStandalone(audio, opts),
    onDraftChange,
    onSwitchToLiveMode,
  };

  const managerRef = useRef<NoteDictationSessionManager | null>(null);
  if (managerRef.current === null) {
    managerRef.current = new NoteDictationSessionManager({
      getContext: () => contextRef.current,
      onUiChange: setUi,
      ...(createController ? { createController } : {}),
      voiceRegistry,
    });
  }

  // Load effective note-dictation STT configuration from existing PA-316 settings DTO + model catalog.
  useEffect(() => {
    let cancelled = false;
    Promise.all([
      api.getPlannerSettings().catch(() => null),
      api
        .listPlannerModels()
        .then((res) => res.models)
        .catch(() => null),
      api
        .getSettings()
        .then((res) => res.settings)
        .catch(() => null),
    ])
      .then(([plannerSettings, models, runtimeSettings]) => {
        if (cancelled) return;
        const resolved = resolveNoteDictationConfig(plannerSettings, models, runtimeSettings);
        setConfig(resolved);
        setLanguage(resolved.defaultLanguage);
      })
      .catch(() => {
        if (!cancelled) setConfig(UNAVAILABLE_CONFIG);
      });
    return () => {
      cancelled = true;
    };
  }, [api]);

  const stopDictation = useCallback(async (): Promise<void> => {
    await managerRef.current?.stop();
  }, []);

  const notifyEditorReady = useCallback((mountedNotePath: string) => {
    managerRef.current?.notifyEditorReady(mountedNotePath);
  }, []);

  useEffect(() => {
    managerRef.current?.flushPendingStartIfEditorMounted();
  }, [mode, isSplitActive, isDesktop, notePath]);

  const handleToggle = useCallback(() => {
    managerRef.current?.toggle();
  }, []);

  const handleSelectMic = useCallback(
    (deviceId: string) => {
      selectMic(deviceId);
      void managerRef.current?.restartWithDevice(deviceId);
    },
    [selectMic],
  );

  const handleDismissNotice = useCallback(() => {
    managerRef.current?.dismissNotice();
  }, []);

  // Stop & clear notices when switching notes, closing the tab, or switching vaults.
  const prevScopeRef = useRef<{ vaultId: string; notePath: string | null }>({
    vaultId,
    notePath,
  });
  useEffect(() => {
    const prev = prevScopeRef.current;
    if (prev.vaultId !== vaultId || prev.notePath !== notePath) {
      prevScopeRef.current = { vaultId, notePath };
      managerRef.current?.onNoteOrVaultChanged();
    }
  }, [vaultId, notePath]);

  // Ensure teardown on pagehide / component unmount.
  useEffect(() => {
    const onPageHide = (): void => {
      void managerRef.current?.stop();
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', onPageHide);
    }
    return () => {
      if (typeof window !== 'undefined') {
        window.removeEventListener('pagehide', onPageHide);
      }
      managerRef.current?.dispose();
    };
  }, []);

  const toolbarProps = useMemo<NoteToolbarDictationProps>(
    () => ({
      available: Boolean(config.available && isEditable && notePath),
      active: ui.active,
      status: ui.status,
      level: ui.level,
      modelLabel: ui.active ? ui.activeModelLabel || config.modelLabel : config.modelLabel,
      transportLabel: ui.active ? ui.activeTransportLabel : config.transportLabel,
      multilingual: config.multilingual,
      language,
      onChangeLanguage: (nextLang) => {
        if (!ui.active) setLanguage(nextLang);
      },
      onToggle: handleToggle,
      micDevices,
      selectedMicId,
      onSelectMic: handleSelectMic,
      onRefreshMics: () => {
        void refreshMics();
      },
      warning: ui.warning,
      error: ui.error,
      onDismissNotice: handleDismissNotice,
    }),
    [
      config,
      isEditable,
      notePath,
      ui,
      language,
      handleToggle,
      micDevices,
      selectedMicId,
      handleSelectMic,
      refreshMics,
      handleDismissNotice,
    ],
  );

  return {
    toolbarProps,
    active: ui.active,
    stopDictation,
    notifyEditorReady,
  };
}
