import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
} from 'react';
import {
  LIMITS,
  type NoteCaptureResponse,
  type NoteCaptureTarget,
  type NoteVaultInfo,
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
  createCaptureId,
  loadCapturePref,
  mergeDictatedText,
  resolveCaptureDestinationPreview,
  resolveInitialCaptureVault,
  saveCapturePref,
} from '../notes/capture-pref.js';
import { AttachButton } from './AttachButton.js';
import { PendingFileChips } from './FileChips.js';
import { Icon } from './Icon.js';
import { MicButton, type MicButtonHandle } from './MicButton.js';
import { MicPicker } from './MicPicker.js';
import { formatElapsed } from './PromptBox.js';

const CAPTURE_WAVE_BARS = [0.3, 0.55, 0.8, 1.0, 0.85, 0.6, 0.4, 0.75, 0.95, 0.65, 0.45, 0.3];

interface Props {
  vaults: NoteVaultInfo[];
  /** Optional explicit vault pre-selection (e.g. from a vault's three-dot menu). */
  initialVaultId?: string | null;
  onClose: () => void;
  onCaptured: (result: NoteCaptureResponse) => void;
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
  onClose,
  onCaptured,
  onApiError,
}: Props): JSX.Element {
  const api = useHostApi();
  const endpoint = useHostEndpoint();
  const hostId = endpoint.id;

  const initialPref = useMemo(() => loadCapturePref(hostId), [hostId]);
  const [vaultId, setVaultId] = useState<string>(() =>
    resolveInitialCaptureVault(vaults, initialPref.vaultId, initialVaultId),
  );
  const [target, setTarget] = useState<NoteCaptureTarget>(() => initialPref.target ?? 'daily');
  const [title, setTitle] = useState('');
  const [text, setText] = useState('');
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

  // Query runtime settings to gate the push-to-talk mic button on `liveSttUrl`,
  // matching `AgentPane` and `PlannerChatPane`.
  useEffect(() => {
    let cancelled = false;
    api
      .getSettings()
      .then((res) => {
        if (!cancelled) setVoiceEnabled(res.settings.liveSttUrl !== '');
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

  const destinationPreview = useMemo(
    () => resolveCaptureDestinationPreview(selectedVault, target, title, new Date(previewNow)),
    [selectedVault, target, title, previewNow],
  );

  const fileBlock = filesBlockSend(pendingFiles);
  const readyIds = readyAttachmentIds(pendingFiles);
  const readyIdsKey = readyIds.join(',');
  // Keep the exact same client `captureId` when retrying an unchanged draft
  // (e.g. after a network timeout or 503 lock wait), and rotate it whenever the
  // user edits the draft content, destination, or attachments.
  const draftFingerprint = `${selectedVault?.id ?? ''}\0${target}\0${target === 'inbox' ? title.trim() : ''}\0${text}\0${readyIdsKey}`;
  if (draftFingerprintRef.current !== '' && draftFingerprintRef.current !== draftFingerprint) {
    captureIdRef.current = createCaptureId();
  }
  draftFingerprintRef.current = draftFingerprint;
  const hasContent = text.trim().length > 0 || readyIds.length > 0;
  const destinationBlocked = destinationPreview !== null && !destinationPreview.ok;
  const canSubmit =
    Boolean(selectedVault) &&
    !destinationBlocked &&
    hasContent &&
    fileBlock === null &&
    !submitting &&
    !isRecording &&
    !isTranscribing &&
    text.length <= LIMITS.maxInputChars;

  const handleVaultChange = (nextVaultId: string): void => {
    setVaultId(nextVaultId);
    saveCapturePref(hostId, { vaultId: nextVaultId, target });
    setError(null);
  };

  const handleTargetChange = (nextTarget: NoteCaptureTarget): void => {
    setTarget(nextTarget);
    saveCapturePref(hostId, { vaultId, target: nextTarget });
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
    if (files.length === 0) return;
    event.preventDefault();
    uploadFiles(files);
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

  const handleSubmit = async (): Promise<void> => {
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
      setError('Type a note, dictate speech, or attach a photo/file first.');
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
        ...(readyIds.length > 0 ? { attachmentIds: readyIds } : {}),
        ...(timeZone ? { timeZone } : {}),
        timezoneOffsetMinutes,
      });
      saveCapturePref(hostId, { vaultId: selectedVault.id, target });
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

  const imagePreviews = pendingFiles.filter((f) => Boolean(previewUrls[f.localId]));

  return (
    <div
      className="sheet-backdrop"
      onClick={() => {
        if (!submitting && !isRecording) onClose();
      }}
      role="presentation"
    >
      <div
        className={`sheet notes-capture-sheet${dragActive ? ' drag-active' : ''}`}
        onClick={(e) => e.stopPropagation()}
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
          </div>

          {destinationPreview && destinationPreview.ok && (
            <div className="notes-capture-dest" title={destinationPreview.path}>
              <Icon name="file" size={13} />
              <span className="notes-capture-dest-path">
                {target === 'daily'
                  ? `Append to ${destinationPreview.path}`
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
              : 'Capture a new note into inbox…'
          }
          aria-label="Quick capture note text"
          rows={5}
          autoFocus
          disabled={submitting}
        />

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

        {error && (
          <div className="error-box notes-capture-error" role="alert">
            {error}
          </div>
        )}

        <div className="notes-capture-footer">
          <div className="notes-capture-tools">
            <AttachButton
              anyFile
              onFiles={uploadFiles}
              disabled={submitting || isRecording || isTranscribing}
            />
            {voiceEnabled && (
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
              {submitting ? 'Capturing…' : 'Capture'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
